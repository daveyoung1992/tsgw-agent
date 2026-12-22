import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CURRENT_SESSION_VERSION, getAgentDir, parseSessionEntries, SessionManager,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { allowFileRoot } from "../../lib/allowed-roots";
import { cacheSessionPath, invalidateSessionListCache, invalidateSessionManagerCache } from "../../lib/session-reader";
import { SIDE_META_TYPE } from "../../lib/side-session";
import { SUBAGENT_META_TYPE } from "../../lib/subagents";
import { SESSION_ID_PATTERN } from "../../lib/session-ui-state-shared";

export type TargetResolution = { status: "found"; file: string } | { status: "not_found" | "indeterminate" };
export type DirectoryIdentity = { path: string; dev: string; ino: string };
export interface TargetLookupOptions {
  /** The host must coordinate lookup and rebinding with all live/opening/closing owners. */
  hasOwner?: (sessionId: string) => boolean | Promise<boolean>;
  /** Optional previously persisted identity of the trusted instance session root. */
  rootIdentity?: DirectoryIdentity;
}
export interface TargetIntent {
  version: 1;
  taskId: string;
  generation: number;
  sessionId: string;
  cwd: string;
  relativeFile: string;
  root: DirectoryIdentity;
  project: DirectoryIdentity;
  content: string;
}

export const CRON_TARGET_META_TYPE = "router-cron-target";
const observedRoots = new Map<string, DirectoryIdentity>();
const MAX_HEADER_BYTES = 1024 * 1024; // SDK's bounded header scan limit.
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function sameIdentity(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function directory(path: string): Promise<DirectoryIdentity> {
  requireEvidence(isAbsolute(path), "Expected an absolute directory path");
  const real = await fs.realpath(path);
  const stat = await fs.stat(real, { bigint: true });
  requireEvidence(stat.isDirectory(), "Expected a directory");
  await fs.access(real, constants.R_OK | constants.X_OK);
  return { path: real, dev: String(stat.dev), ino: String(stat.ino) };
}

/** Capture at trusted host startup and persist with instance state to detect replacement across restarts. */
export async function captureTargetRoot(expected?: DirectoryIdentity): Promise<DirectoryIdentity> {
  const path = resolve(getAgentDir(), "sessions");
  const root = await directory(path);
  const previous = observedRoots.get(path);
  requireEvidence(!previous || sameIdentity(previous, root), "Session root identity changed");
  requireEvidence(!expected || sameIdentity(expected, root), "Session root differs from persisted identity");
  observedRoots.set(path, root);
  return root;
}

async function validateLocation(cwd: string, root: DirectoryIdentity, project: DirectoryIdentity): Promise<void> {
  requireEvidence(sameIdentity(project, await directory(cwd)), "Project directory identity changed");
  await captureTargetRoot(root);
}

function headerFrom(line: string): SessionHeader {
  const header = JSON.parse(line) as SessionHeader;
  requireEvidence(header?.type === "session" && typeof header.id === "string" && SESSION_ID_PATTERN.test(header.id)
    && typeof header.cwd === "string" && isAbsolute(header.cwd) && Number.isFinite(Date.parse(header.timestamp))
    && (header.version === undefined || (Number.isInteger(header.version) && header.version >= 1 && header.version <= CURRENT_SESSION_VERSION)),
  "Invalid session header");
  return header;
}

async function readHeader(handle: Awaited<ReturnType<typeof fs.open>>): Promise<SessionHeader> {
  const buffer = Buffer.alloc(4096);
  const chunks: Buffer[] = [];
  let position = 0;
  while (position < MAX_HEADER_BYTES) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, MAX_HEADER_BYTES - position), position);
    if (!bytesRead) return headerFrom(Buffer.concat(chunks).toString("utf8"));
    const bytes = buffer.subarray(0, bytesRead);
    const newline = bytes.indexOf(10);
    chunks.push(Buffer.from(newline < 0 ? bytes : bytes.subarray(0, newline)));
    if (newline >= 0) return headerFrom(Buffer.concat(chunks).toString("utf8"));
    position += bytesRead;
  }
  throw new Error("Session header exceeds scan limit");
}

/** SDK parsing is intentionally tolerant. Require every physical JSONL record to survive parsing. */
function parseComplete(content: string) {
  const lines = content.split("\n").filter(line => line.trim());
  const header = headerFrom(lines[0] ?? "");
  const entries = parseSessionEntries(content);
  requireEvidence(entries.length === lines.length && entries.slice(1).every(entry => entry && typeof entry.type === "string" && entry.type !== "session"),
    "Incomplete or invalid session records");
  if ((header.version ?? 1) >= 2) {
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
      if (entry.type === "session") throw new Error("Unexpected session header");
      requireEvidence(typeof entry.id === "string" && entry.id && !ids.has(entry.id)
        && (entry.parentId === null || typeof entry.parentId === "string"), "Invalid session entry identity");
      ids.add(entry.id);
    }
  }
  const manager = SessionManager.inMemory(header.cwd, undefined, entries);
  requireEvidence(manager.getSessionId() === header.id, "SDK session identity mismatch");
  requireEvidence(!manager.getEntries().some(entry => entry.type === "custom" &&
    (entry.customType === SIDE_META_TYPE || entry.customType === SUBAGENT_META_TYPE)), "Target is not an ordinary session");
  return manager;
}

/** Match SDK listAll's root/project-directory layout, but propagate every discovery error. */
async function scan(root: DirectoryIdentity, id: string, assertAbsent?: () => Promise<void>): Promise<{ file: string; content: string } | undefined> {
  const directories = new Map<string, BigIntStats>();
  const files = new Map<string, BigIntStats>();
  const list = async (path: string) => {
    const before = await fs.lstat(path, { bigint: true });
    requireEvidence(before.isDirectory(), "Untrusted session directory");
    if (path === root.path) {
      requireEvidence(String(before.dev) === root.dev && String(before.ino) === root.ino, "Session root changed before scan");
    }
    await fs.access(path, constants.R_OK | constants.X_OK);
    directories.set(path, before);
    return fs.readdir(path, { withFileTypes: true });
  };
  let match: { file: string; content: string } | undefined;
  for (const folder of await list(root.path)) {
    // The SDK follows directory symlinks. Their contents are not trusted by this adapter.
    requireEvidence(!folder.isSymbolicLink(), "Symbolic link in session root");
    if (!folder.isDirectory()) continue;
    const path = join(root.path, folder.name);
    for (const entry of await list(path)) {
      if (!entry.name.endsWith(".jsonl")) continue;
      const file = join(path, entry.name);
      const before = await fs.lstat(file, { bigint: true });
      requireEvidence(before.isFile(), "Untrusted session file");
      files.set(file, before);
      const handle = await fs.open(file, readFlags);
      try {
        requireEvidence(unchanged(before, await handle.stat({ bigint: true })), "Session file changed on open");
        const header = await readHeader(handle);
        if (header.id === id) {
          requireEvidence(!match, "Duplicate session ID");
          const content = await handle.readFile("utf8"); // Header reads were positional.
          match = { file, content };
        }
        requireEvidence(unchanged(before, await handle.stat({ bigint: true })) && unchanged(before, await fs.lstat(file, { bigint: true })),
          "Session file changed during scan");
      } finally {
        await handle.close();
      }
    }
  }
  // Owner checks may yield to the event loop. Revalidate the scan after them.
  if (!match) await assertAbsent?.();
  for (const [file, before] of files) {
    requireEvidence(unchanged(before, await fs.lstat(file, { bigint: true })), "Session file changed during scan");
  }
  for (const [path, before] of directories) {
    requireEvidence(unchanged(before, await fs.lstat(path, { bigint: true })), "Session directory changed during scan");
  }
  return match;
}

/** Caller supplies authorization and holds the owner/binding coordination boundary through rebinding. */
export async function resolveTarget(id: string, cwd: string, options: TargetLookupOptions = {}): Promise<TargetResolution> {
  try {
    requireEvidence(typeof id === "string" && SESSION_ID_PATTERN.test(id), "Invalid session ID");
    const ownerBefore = await options.hasOwner?.(id);
    const project = await directory(cwd);
    const root = await captureTargetRoot(options.rootIdentity);
    const match = await scan(root, id, async () => {
      requireEvidence(!ownerBefore && !await options.hasOwner?.(id), "Session still has an owner");
    });
    if (match) {
      const manager = parseComplete(match.content);
      requireEvidence(manager.getSessionId() === id && sameIdentity(project, await directory(manager.getHeader()!.cwd)), "Target project mismatch");
      await validateLocation(cwd, root, project);
      cacheSessionPath(id, match.file);
      return { status: "found", file: match.file };
    }
    await validateLocation(cwd, root, project);
    return { status: "not_found" };
  } catch {
    return { status: "indeterminate" };
  }
}

/** The instance's trusted sessions root must already exist. No session is published here. */
export async function prepareTarget(cwd: string, title: string, taskId: string, generation: number): Promise<TargetIntent> {
  requireEvidence(typeof title === "string" && title.trim() && typeof taskId === "string" && taskId.trim()
    && Number.isSafeInteger(generation) && generation >= 0, "Invalid target creation arguments");
  const project = await directory(cwd);
  const root = await captureTargetRoot();
  const manager = SessionManager.create(project.path);
  manager.appendSessionInfo(title);
  const sessionId = manager.getSessionId();
  manager.appendCustomEntry(CRON_TARGET_META_TYPE, { taskId, generation, sessionId });
  const header = manager.getHeader();
  const file = manager.getSessionFile();
  requireEvidence(header && file, "SDK did not prepare a session file");
  const relativeFile = relative(resolve(getAgentDir(), "sessions"), file);
  const content = [header, ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n";
  await validateLocation(cwd, root, project);
  return { version: 1, taskId, generation, sessionId, cwd: project.path, relativeFile, root, project, content };
}

/** An intent is the durable creation authority. Validate it before making any filesystem changes. */
async function validateIntent(intent: TargetIntent): Promise<string> {
  requireEvidence(intent.version === 1 && typeof intent.taskId === "string" && intent.taskId.trim()
    && Number.isSafeInteger(intent.generation) && intent.generation >= 0
    && typeof intent.sessionId === "string" && SESSION_ID_PATTERN.test(intent.sessionId)
    && typeof intent.content === "string" && intent.content.endsWith("\n"), "Invalid target intent");
  await validateLocation(intent.cwd, intent.root, intent.project);
  requireEvidence(intent.cwd === intent.project.path, "Invalid intent project");
  const manager = parseComplete(intent.content);
  const header = manager.getHeader()!;
  const entries = manager.getEntries();
  const marker = entries[1];
  const data = marker?.type === "custom" ? marker.data as Record<string, unknown> : undefined;
  requireEvidence(header.version === CURRENT_SESSION_VERSION && header.id === intent.sessionId && header.cwd === intent.cwd && !header.parentSession
    && entries.length === 2 && entries[0].type === "session_info" && !!entries[0].name?.trim()
    && marker?.type === "custom" && marker.customType === CRON_TARGET_META_TYPE && data?.taskId === intent.taskId
    && data?.generation === intent.generation && data?.sessionId === intent.sessionId, "Invalid intent session content");
  const sdkDir = SessionManager.create(intent.cwd, undefined, { id: intent.sessionId }).getSessionDir();
  const expected = join(relative(resolve(getAgentDir(), "sessions"), sdkDir), `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
  requireEvidence(intent.relativeFile === expected && expected.split(sep).length === 2 && !expected.startsWith(`..${sep}`), "Invalid intent file path");
  return join(intent.root.path, expected);
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Call only after saving the intent, under the task/binding coordination boundary. Safe to retry the same intent. */
export async function publishTarget(intent: TargetIntent): Promise<{ sessionId: string; file: string }> {
  const file = await validateIntent(intent);
  const parent = dirname(file);
  const prefix = `.${basename(file)}.cron-`;
  let match = await scan(intent.root, intent.sessionId);
  if (!match) {
    // Only the SDK's project subdirectory may be created; a missing root is an error.
    try { await fs.mkdir(parent, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const parentIdentity = await directory(parent);
    requireEvidence(parentIdentity.path === parent, "Untrusted target directory");
    await syncDirectory(intent.root.path);
    await validateLocation(intent.cwd, intent.root, intent.project);
    const temp = join(parent, `${prefix}${randomUUID()}.tmp`);
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      await handle.writeFile(intent.content, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    requireEvidence(await fs.readFile(temp, "utf8") === intent.content, "Incomplete temporary target");
    await validateLocation(intent.cwd, intent.root, intent.project);
    requireEvidence(sameIdentity(parentIdentity, await directory(parent)), "Target directory changed");
    try { await fs.link(temp, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    // Never confirm an unsynced directory entry, including a retry after a lost reply.
    await syncDirectory(parent);
    match = await scan(intent.root, intent.sessionId);
  }
  requireEvidence(match?.file === file && match.content.startsWith(intent.content) && match.content.endsWith("\n"), "Target publication conflicts with saved intent");
  const verified = parseComplete(match.content);
  requireEvidence(verified.getSessionId() === intent.sessionId && verified.getHeader()!.cwd === intent.cwd, "Published target identity mismatch");
  await validateLocation(intent.cwd, intent.root, intent.project);
  await syncDirectory(parent);
  await syncDirectory(intent.root.path);
  // A crash can leave a partial or linked temporary file. Its name is reserved to this intent.
  for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".tmp")) {
      try { await fs.unlink(join(parent, entry.name)); }
      catch (error) { if (!missing(error)) throw error; }
    }
  }
  await syncDirectory(parent);
  // Reopen the durable file and validate using the SDK's read-only in-memory manager.
  // SessionManager.open can initialize a concurrently emptied file or migrate old content.
  const handle = await fs.open(file, readFlags);
  try {
    const before = await handle.stat({ bigint: true });
    requireEvidence(before.isFile(), "Published target is not a regular file");
    const content = await handle.readFile("utf8");
    requireEvidence(content.startsWith(intent.content) && content.endsWith("\n"), "Published target changed");
    const reopened = parseComplete(content);
    requireEvidence(reopened.getSessionId() === intent.sessionId && reopened.getHeader()?.cwd === intent.cwd
      && reopened.getEntries().some(entry => entry.type === "custom" && entry.customType === CRON_TARGET_META_TYPE), "SDK could not reopen published target");
    requireEvidence(unchanged(before, await handle.stat({ bigint: true })) && unchanged(before, await fs.lstat(file, { bigint: true })), "Published target changed during verification");
  } finally { await handle.close(); }
  await validateLocation(intent.cwd, intent.root, intent.project);
  allowFileRoot(intent.cwd);
  cacheSessionPath(intent.sessionId, file);
  invalidateSessionManagerCache(file);
  invalidateSessionListCache();
  return { sessionId: intent.sessionId, file };
}
