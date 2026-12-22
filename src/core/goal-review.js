import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const REVIEW_WORKFLOW = 'plan-review-loop';
const MAX_EVENTS = 128;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !!value.trim();
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

// Optional update_goal.review. The host persists planReview separately from the
// existing manual-acceptance candidate (goal.review).
export const reviewSchema = {
  type: 'object',
  description: 'Record a full plan review or a subsequent revision. Keep the same target and kind. After a revision changes the version, submit a fresh review.',
  properties: {
    action: { type: 'string', enum: ['review', 'revise'] },
    kind: { type: 'string', enum: ['file', 'text'] },
    target: { type: 'string', minLength: 1, maxLength: 4000, description: 'Plan file path, or a stable label for a plan in the conversation.' },
    version: { type: 'string', minLength: 1, maxLength: 128, description: 'SHA-256 of the exact file bytes (kind=file), or a stable revision identifier (kind=text).' },
    findings: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Number of remaining valid findings after a full review. Required for review, omitted for revise.' },
    evidence: { type: 'string', minLength: 1, maxLength: 1200, description: 'Independent reviewer session, scope and confirmed findings with evidence, or the changes made to address findings.' },
  },
  required: ['action', 'kind', 'target', 'version', 'evidence'],
  additionalProperties: false,
};

function validateTarget(kind, target) {
  if (!['file', 'text'].includes(kind) || !text(target, 4000) || target !== target.trim() || target.includes('\0'))
    throw Error('审核对象需要有效的 kind 和固定 target。');
}

function validateEvent(kind, event, previous) {
  if (
    !record(event) ||
    Object.keys(event).some((key) => !['action', 'version', 'findings', 'evidence'].includes(key)) ||
    !['review', 'revise'].includes(event.action) ||
    !text(event.version, 128) || event.version !== event.version.trim() ||
    (kind === 'file' && !sha256.test(event.version)) ||
    !text(event.evidence, 1200) ||
    (event.action === 'review' ? !count(event.findings) : Object.hasOwn(event, 'findings'))
  ) throw Error('审核记录需要有效的动作、版本、证据，以及审核时的有效发现数。');

  if (!previous && event.action !== 'review') throw Error('请先记录基线的完整审核。');
  if (event.action === 'revise') {
    if (event.version === previous.version) throw Error('修订必须提交变更后的新版本。');
  } else if (previous) {
    if (event.version !== previous.version) throw Error('版本已变更，请先记录修订再复审。');
    if (previous.action === 'review' && event.findings < previous.findings)
      throw Error('已有有效发现，须记录新版本修订后再复审。');
  }
}

// Validate the persisted journal without reopening artifacts. Historical goals
// may predate this field, and completed historical snapshots remain readable.
export function validateReview(g) {
  const state = g.planReview;
  if (state == null) return;
  if (
    g.workflow !== REVIEW_WORKFLOW || !record(state) ||
    Object.keys(state).some((key) => !['contentRevision', 'kind', 'target', 'history'].includes(key)) ||
    state.contentRevision !== g.contentRevision ||
    !Array.isArray(state.history) || !state.history.length || state.history.length > MAX_EVENTS
  ) throw Error('方案审核状态异常。');
  validateTarget(state.kind, state.target);
  if (state.kind === 'file' && !isAbsolute(state.target)) throw Error('审核文件路径异常。');
  let previous;
  for (const event of state.history) {
    validateEvent(state.kind, event, previous);
    previous = event;
  }
  if (g.status === 'complete' && (previous.action !== 'review' || previous.findings !== 0))
    throw Error('方案最新版本尚未通过零发现审核。');
}

function filePath(target, ctx) {
  if (!isAbsolute(target) && !ctx?.cwd) throw Error('相对审核路径需要当前工作目录。');
  return resolve(ctx?.cwd ?? '/', target);
}

function checkFile(target, version) {
  let fd;
  try {
    // Do not read a FIFO or device. Bind the digest to the opened regular file,
    // and detect a replacement or modification during hashing.
    fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) return '审核对象不是普通文件。';
    const tooLarge = '审核文件超过 16 MiB，请将待审方案保存为独立文件。';
    if (before.size > BigInt(MAX_FILE_BYTES)) return tooLarge;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, MAX_FILE_BYTES - total + 1), null);
      if (!bytes) break;
      total += bytes;
      if (total > MAX_FILE_BYTES) return tooLarge;
      hash.update(buffer.subarray(0, bytes));
    }
    const digest = hash.digest('hex');
    const after = statSync(target, { bigint: true });
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some((key) => before[key] !== after[key]))
      return '审核文件在核对期间发生变化，请重新核对版本。';
    return digest === version ? '' : '审核文件当前 SHA-256 与记录版本不一致，请记录修订并复审。';
  } catch {
    return '无法读取审核文件，请核对路径与当前版本。';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Return a patch for an update_goal input. Omitting review leaves the journal
 * untouched. The caller must merge it atomically with other progress fields.
 * A file revision is checked at recording time and again at completion.
 */
export function reviewPatch(g, input, ctx) {
  const value = input?.review;
  if (value === undefined) return {};
  if (g.workflow !== REVIEW_WORKFLOW) throw Error('仅方案审核循环可提交 review 记录。');
  if (g.status !== 'active') throw Error('仅运行中的目标可更新审核记录。');
  if (!record(value) || Object.keys(value).some((key) => !Object.hasOwn(reviewSchema.properties, key)))
    throw Error('review 参数无效。');
  validateReview(g);
  const { kind, target, ...event } = value;
  validateTarget(kind, target);
  const normalized = kind === 'file' ? filePath(target, ctx) : target;
  const state = g.planReview ?? { contentRevision: g.contentRevision, kind, target: normalized, history: [] };
  if (state.kind !== kind || state.target !== normalized) throw Error('审核对象已改变，请保留原对象或更新 Goal。');
  const previous = state.history.at(-1);
  validateEvent(kind, event, previous);
  if (kind === 'file') {
    const reason = checkFile(normalized, event.version);
    if (reason) throw Error(reason);
  }
  if (state.history.length >= MAX_EVENTS) throw Error('审核记录达到容量上限，请核对 Goal。');
  return { planReview: { ...state, history: [...state.history, { ...event, evidence: event.evidence.trim() }] } };
}

/** Completion gate. Call before admitting completion and at settlement (and
 * again for manual acceptance). Non-plan workflows are unaffected.
 */
export function reviewBarrier(g, ctx) {
  if (g.workflow !== REVIEW_WORKFLOW) return '';
  try {
    validateReview(g);
  } catch (error) {
    return error.message;
  }
  const state = g.planReview;
  if (!state) return '缺少方案审核记录，请用 update_goal.review 记录当前版本的完整审核。';
  const latest = state.history.at(-1);
  if (latest.action !== 'review') return '方案已修订，请对最新版本复审并记录有效发现数。';
  if (latest.findings !== 0) return `最新版本仍有 ${latest.findings} 项有效发现，请修订后复审，需用户决定时可阻塞。`;
  return state.kind === 'file' ? checkFile(state.target, latest.version) : '';
}
