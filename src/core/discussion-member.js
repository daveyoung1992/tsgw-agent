// Pi Web resumes the child's *current* model. The parent tool receipt does not carry
// that value. Check the one child we started before reuse and before attributing work.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const limit = 16 * 1024 * 1024;
const allowed = new Set(['read', 'grep', 'find', 'ls']);
const childId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// The native child is always created with SessionManager.create(parent.cwd) and
// the default directory, even when the parent's session directory is customized.
// Never search other projects or open the session (which could migrate or write it).
function record(agentDir, cwd, id) {
  const key = resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-');
  const root = join(agentDir, 'sessions');
  const dir = join(root, `--${key}--`);
  if (![agentDir, root, dir].every(d => lstatSync(d).isDirectory())) return;
  const files = readdirSync(dir).filter(file => file.endsWith(`_${id}.jsonl`));
  if (files.length !== 1) return;
  const fd = openSync(join(dir, files[0]), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) return;
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size === stat.size) return new TextDecoder('utf-8', { fatal:true }).decode(bytes.subarray(0, size));
  } finally { closeSync(fd); }
}

export function memberMatches(agentDir, ctx, member, completedAt) {
  try {
    if (!childId.test(member.child) || !member.initialCall) return false;
    const parent = ctx.sessionManager;
    const data = record(agentDir, ctx.cwd, member.child);
    if (!data) return false;
    let header, meta, previous = null, route, level, lastResult;
    for (const line of data.split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (!header) {
        if (e.type !== 'session' || e.id !== member.child || e.cwd !== ctx.cwd ||
            !e.parentSession || e.parentSession !== parent.getSessionFile()) return false;
        header = e;
        continue;
      }
      // Forked or edited children may have a different active history. Do not guess.
      if (!e.id || e.parentId !== previous) return false;
      previous = e.id;
      if (e.type === 'custom' && e.customType === 'pi-web:subagent') {
        if (meta) return false;
        meta = e.data;
        const scope = meta.resourceSnapshot;
        if (meta.parentSessionId !== parent.getSessionId() || meta.parentSessionPath !== header.parentSession ||
            meta.parentToolCallId !== member.initialCall || meta.profile !== member.role ||
            !Array.isArray(scope?.tools) || !scope.tools.every(t => allowed.has(t)) || scope.loadSkills ||
            scope.loadExtensions || scope.codemode || scope.mcp || scope.allExtensionTools) return false;
      }
      if (e.type === 'model_change') route = `${e.provider}/${e.modelId}`;
      if (e.type === 'thinking_level_change') level = e.thinkingLevel;
      if (e.type === 'message' && e.message?.role === 'assistant') {
        if (`${e.message.provider}/${e.message.model}:${level}` !== member.model) return false;
      }
      if (route && level && `${route}:${level}` !== member.model) return false;
      if (e.type === 'custom' && e.customType === 'pi-web:subagent-result') lastResult = e.data;
    }
    if (!meta || !route || !level || `${route}:${level}` !== member.model) return false;
    return !completedAt || (lastResult?.status === 'completed' && lastResult.completedAt === completedAt);
  } catch { return false; }
}
