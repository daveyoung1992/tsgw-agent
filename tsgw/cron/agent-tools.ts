import { execFile } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { isSecretName, looksLikeSecretValue, maskUrl } from "../../lib/mcp-secrets";

/** Router enforces the configured Notion registration and autoApproveWrites.
 * A read returns the MCP XML text (escaped comment bodies). The host must throw
 * on an MCP error, honor abort and never retry a write.
 */
export type NotionMcpHost = (tool: "notion-get-comments" | "notion-create-comment", args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

export interface AgentToolsInput {
  cwd: string;
  runId: string;
  executor: { kind: "agent"; prompt: string; githubRepo?: string; notionPages?: string[]; allowReplies?: boolean };
  checkpoint?: string;
  actions: string[];
  /** Synchronously and durably claim the key, throwing on failure or duplicate. */
  reserve: (key: string) => void;
  notion?: NotionMcpHost;
}

const PAGE_SIZE = 20;
const NOTION_LIMIT = 100;
const TIMEOUT = 30_000;
const MASK = "[redacted]";
const number = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const page = Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 }));
const commentKind = Type.Union([Type.Literal("conversation"), Type.Literal("review")]);
const replyBody = Type.String({ minLength: 1, maxLength: 8000 });
const pageIdSchema = Type.String({ minLength: 1, maxLength: 36 });
type CommentKind = Static<typeof commentKind>;
type GithubTarget = { number: number; kind: CommentKind; commentId: number; authorId: number };
type NotionTarget = { pageId: string; commentId: string };

class ToolError extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ToolError("Invalid upstream response");
  return value as Record<string, unknown>;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function uuid(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return;
  return value.replaceAll("-", "").toLowerCase().replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

function configuredPage(value: string): string {
  const id = uuid(value);
  if (!id) throw new ToolError("Invalid configured Notion page ID");
  return id;
}

function configuredRepo(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(value) || /\/(?:\.|\.\.)$/.test(value)) {
    throw new ToolError("Invalid configured GitHub repository");
  }
  return value.toLowerCase();
}

/** Only projected fields enter the model context. Scrub credentials before truncation. */
function createRedactor() {
  const secrets = Object.entries(process.env)
    .filter(([name, value]) => isSecretName(name) && value && value.length >= 4)
    .map(([, value]) => value!).sort((a, b) => b.length - a.length);
  return (value: string) => {
    let text = value;
    for (const secret of secrets) text = text.replaceAll(secret, MASK);
    return text
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, MASK)
      .replace(/\b(?:Bearer|Basic)\s+[^\s"'`,;]+/gi, MASK)
      .replace(/https?:\/\/[^\s<>"'`]+/gi, url => maskUrl(url).value)
      .replace(/([\w.-]+)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/g,
        (match, name: string) => isSecretName(name) ? `${name}=${MASK}` : match)
      .replace(/[A-Za-z0-9_~+/.=-]{16,}/g, word => looksLikeSecretValue(word) && !uuid(word) ? MASK : word)
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  };
}

/** Fixed GitHub REST endpoints, argv only, no shell, no raw diagnostics or retries. */
function gh(cwd: string, endpoint: string, signal: AbortSignal, body?: string): Promise<unknown> {
  signal.throwIfAborted();
  const env = {} as NodeJS.ProcessEnv;
  for (const name of ["HOME", "PATH", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "XDG_CONFIG_HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_PAGER: "", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" });
  const args = ["api", "--hostname", "github.com", "--method", body === undefined ? "GET" : "POST", endpoint];
  if (body !== undefined) args.push("--input", "-");
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { cwd, env, signal, timeout: TIMEOUT, maxBuffer: 4 * 1024 * 1024,
      shell: false, killSignal: "SIGKILL", encoding: "utf8", windowsHide: true }, (error, stdout) => {
      if (error || signal.aborted) return reject(new ToolError("GitHub request failed"));
      if (body !== undefined) return resolve(undefined);
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new ToolError("Invalid GitHub response")); }
    });
    child.stdin?.on("error", () => { /* execFile reports process failure */ });
    child.stdin?.end(body === undefined ? undefined : JSON.stringify({ body }));
  });
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ToolError("Invalid upstream list");
  return value;
}

type XmlNode = { name: string; attrs: Record<string, string>; parts: (XmlNode | string)[] };
const children = (node: XmlNode) => node.parts.filter((part): part is XmlNode => typeof part !== "string");
const directText = (node: XmlNode) => node.parts.filter(part => typeof part === "string").join("");

/** Parse a bounded XML document without DTDs, external entities or permissive recovery.
 * Only literal structural nodes can confer authority. Decode escaped text after
 * tokenization, so a comment containing &lt;comment ...&gt; stays text forever.
 */
function parseXml(source: string): XmlNode {
  const invalid = () => new ToolError("Invalid Notion discussion XML");
  if (source.length > 512_000) throw invalid();
  const xml = source.trim().replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>/i, "").trim();
  const decode = (value: string) => value.replace(/&(?:([^;\s<&]+);)?/g, (_match, entity: string | undefined) => {
    switch (entity) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
    }
    if (!entity || !/^#(?:[0-9]+|x[0-9a-f]+)$/i.test(entity)) throw invalid();
    const code = entity[1].toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (!(code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff))) throw invalid();
    return String.fromCodePoint(code);
  });
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  const tokens = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w.-]*)\s*>|<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/gy;
  const attributes = /\s+([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
  let offset = 0;
  while (offset < xml.length) {
    const token = tokens.exec(xml);
    if (!token) throw invalid();
    offset = tokens.lastIndex;
    const parent = stack.at(-1);
    if (token[1] !== undefined) {
      if (!parent) throw invalid();
      parent.parts.push(token[1]);
    } else if (token[2]) {
      if (stack.pop()?.name !== token[2]) throw invalid();
    } else if (token[3]) {
      const attrs: Record<string, string> = Object.create(null);
      for (const [, name, quoted, single] of token[4].matchAll(attributes)) {
        if (Object.hasOwn(attrs, name)) throw invalid();
        attrs[name] = decode(quoted ?? single);
      }
      const node: XmlNode = { name: token[3], attrs, parts: [] };
      if (parent) parent.parts.push(node);
      else if (root) throw invalid();
      else root = node;
      if (!token[5]) stack.push(node);
      if (stack.length > 12) throw invalid();
    } else {
      if (parent) parent.parts.push(decode(token[6]));
      else if (token[6].trim()) throw invalid();
    }
  }
  if (!root || stack.length) throw invalid();
  return root;
}

function commentBody(node: XmlNode): string {
  return node.parts.map(part => {
    if (typeof part === "string") return part;
    if (part.name === "br" && !part.parts.length && !Object.keys(part.attrs).length) return "\n";
    if (part.name === "code" && !children(part).length && !Object.keys(part.attrs).length) return directText(part);
    throw new ToolError("Unrecognized Notion comment body markup");
  }).join("");
}

function checkedCount(value: string | undefined): number {
  if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) throw new ToolError("Invalid Notion discussion count");
  return Number(value);
}

/** Validate the observed Notion XML structure. The discussion URI binds every
 * comment to its requested page. Notion marks its own comments by-you="true";
 * the marker may be omitted for another user. Verified user URLs are required.
 * Comment text (including escaped tags and inline code) grants no authority.
 */
function notionComments(xml: string, pageId: string) {
  const root = parseXml(xml);
  if (root.name !== "discussions" || directText(root).trim()) throw new ToolError("Unrecognized Notion discussion XML");
  const discussions = children(root);
  if (!discussions.length && !Object.keys(root.attrs).length) return { comments: [], truncated: false };
  const shown = checkedCount(root.attrs["shown-count"]), total = checkedCount(root.attrs["total-count"]);
  if (shown !== discussions.length || total < shown) throw new ToolError("Notion discussion count mismatch");
  const seen = new Set<string>();
  let truncated = total > shown;
  const comments = discussions.flatMap(discussion => {
    if (discussion.name !== "discussion" || directText(discussion).trim()) throw new ToolError("Invalid Notion discussion structure");
    const uri = discussion.attrs.id?.match(/^discussion:\/\/([^/]+)\/([^/]+)\/([^/]+)$/);
    const discussionId = uuid(uri?.[3]);
    if (!uri || uuid(uri[1]) !== pageId || !uuid(uri[2]) || !discussionId) throw new ToolError("Notion discussion page mismatch");
    const entries = children(discussion);
    const count = checkedCount(discussion.attrs["comment-count"]), total = checkedCount(discussion.attrs["total-comment-count"]);
    if (count !== entries.length || total < count) throw new ToolError("Notion discussion comment count mismatch");
    truncated ||= total > count || !!(discussion.attrs["next-cursor"] && discussion.attrs["next-cursor"] !== "null");
    return entries.map(comment => {
      if (comment.name !== "comment") throw new ToolError("Invalid Notion comment structure");
      const commentId = uuid(comment.attrs.id);
      if (!commentId || seen.has(commentId)) throw new ToolError("Invalid or duplicate Notion comment ID");
      seen.add(commentId);
      const body = commentBody(comment);
      const byYou = comment.attrs["by-you"];
      const authorId = uuid(comment.attrs["user-url"]?.match(/^user:\/\/([^/]+)(?:\/.*)?$/)?.[1]);
      const own = byYou === "true" ? true : byYou === "false" || byYou === undefined ? false : null;
      return { commentId, discussionId, createdAt: comment.attrs.datetime, body, byYou: own,
        replyable: own === false && !!authorId && !!comment.attrs.url && !!comment.attrs.datetime };
    });
  });
  return { comments, truncated };
}

export function createAgentTools(input: AgentToolsInput, signal: AbortSignal): ToolDefinition[] {
  const { cwd, executor, notion, reserve, actions } = input;
  const repo = executor.githubRepo === undefined ? undefined : configuredRepo(executor.githubRepo);
  const pages = new Set((executor.notionPages ?? []).map(configuredPage));
  if (pages.size && !notion) throw new ToolError("Configured Notion pages require a Notion MCP host");
  const allowReplies = executor.allowReplies === true;
  const tools: ToolDefinition[] = [];
  const attempted = new Set<string>();
  const githubTargets = new Map<string, GithubTarget>();
  const notionTargets = new Map<string, NotionTarget>();
  const redact = createRedactor();
  const text = (value: unknown, limit = 8000) => typeof value === "string" ? redact(value).slice(0, limit) : "";
  const author = (value: unknown) => value && typeof value === "object" ? text(record(value).login, 100) : "";

  function tool<T extends TSchema>(name: string, description: string, parameters: T,
    execute: (params: Static<T>, active: AbortSignal) => Promise<unknown>, readOnly = true) {
    // Validate again here since SDK definitions may also be executed by a plain host.
    const definition: ToolDefinition<T> = {
      name, label: name, description, parameters, exposure: "direct",
      annotations: { readOnlyHint: readOnly, openWorldHint: true },
      async execute(_id, params, toolSignal) {
        const active = AbortSignal.any([signal, ...(toolSignal ? [toolSignal] : []), AbortSignal.timeout(TIMEOUT)]);
        try {
          active.throwIfAborted();
          if (!Value.Check(parameters, params)) throw new ToolError("Invalid tool arguments");
          const value = await execute(params, active);
          active.throwIfAborted();
          return { content: [{ type: "text", text: JSON.stringify(value) }], details: {} };
        } catch (error) {
          if (active.aborted) throw new Error("Agent tool cancelled or timed out");
          throw new Error(error instanceof ToolError ? error.message : "Agent tool request failed");
        }
      },
    };
    // Pi's ToolDefinition array erases the individual parameter schema types.
    tools.push(definition as ToolDefinition);
  }

  function assertUnused(key: string) {
    if (attempted.has(key) || actions.includes(key)) throw new ToolError("Reply already reserved; do not retry");
  }

  async function send(key: string, body: string, active: AbortSignal, write: (body: string) => Promise<unknown>) {
    active.throwIfAborted();
    if (!body.trim() || redact(body) !== body) throw new ToolError("Reply is empty or contains sensitive material");
    assertUnused(key);
    attempted.add(key);
    try {
      const result: unknown = reserve(key);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Asynchronous reservation");
      }
    } catch { throw new ToolError("Reply reservation failed; no send attempted"); }
    active.throwIfAborted();
    try { await write(body); }
    catch { throw new ToolError("Reply outcome uncertain; action remains reserved; do not retry"); }
    return { replied: true, actionKey: key };
  }

  if (repo) {
    const root = `/repos/${repo}`;
    const get = (path: string, active: AbortSignal) => gh(cwd, root + path, active);
    const listParams = Type.Object({ page }, { additionalProperties: false });
    const itemParams = Type.Object({ number }, { additionalProperties: false });
    const projectItem = (raw: unknown, detail = false) => {
      const row = record(raw);
      if (!positiveId(row.number)) throw new ToolError("Invalid GitHub item");
      return { number: row.number, title: text(row.title, 500), state: text(row.state, 30),
        author: author(row.user), updatedAt: text(row.updated_at, 40),
        ...(detail ? { body: text(row.body) } : {}) };
    };
    for (const [kind, path] of [["pull_requests", "pulls"], ["issues", "issues"]] as const) {
      tool(`github_list_${kind}`, `List ${kind.replaceAll("_", " ")} in ${repo}, most recently updated first. Page starts at 1.`, listParams,
        async ({ page = 1 }, active) => {
          const rows = array(await get(`/${path}?state=all&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`, active));
          const items = rows.slice(0, PAGE_SIZE).filter(row => path === "pulls" || !record(row).pull_request).map(row => projectItem(row));
          return { items, nextPage: rows.length >= PAGE_SIZE && page < 1000 ? page + 1 : null };
        });
      tool(`github_get_${kind === "issues" ? "issue" : "pull_request"}`, `Read one ${kind === "issues" ? "issue" : "pull request"} in ${repo}.`, itemParams,
        async ({ number }, active) => {
          const row = record(await get(`/${path}/${number}`, active));
          if (row.number !== number || (path === "issues" && row.pull_request)) throw new ToolError("GitHub item does not match requested target");
          return projectItem(row, true);
        });
    }
    const commentKey = (kind: CommentKind, number: number, id: number) => `github:${repo}:${kind}:${number}:${id}`;
    tool("github_list_comments", `Read comments in ${repo}. conversation = issue or PR conversation; review = PR inline review comments. Read before replying.`,
      Type.Object({ number, kind: commentKind, page }, { additionalProperties: false }), async ({ number, kind, page = 1 }, active) => {
        const path = kind === "conversation" ? `/issues/${number}/comments` : `/pulls/${number}/comments`;
        const rows = array(await get(`${path}?per_page=${PAGE_SIZE}&page=${page}`, active));
        const expectedUrl = `https://api.github.com${root}/${kind === "conversation" ? "issues" : "pulls"}/${number}`;
        const targets: GithubTarget[] = [];
        const comments = rows.slice(0, PAGE_SIZE).map(raw => {
          const row = record(raw);
          if (!positiveId(row.id)) throw new ToolError("Invalid GitHub comment ID");
          const url = kind === "conversation" ? row.issue_url : row.pull_request_url;
          if (typeof url !== "string" || url.toLowerCase() !== expectedUrl) throw new ToolError("GitHub comment target mismatch");
          const user = row.user && typeof row.user === "object" ? record(row.user) : {};
          // GitHub accepts native inline replies only to top-level review comments.
          if (positiveId(user.id) && (kind === "conversation" || row.in_reply_to_id == null)) {
            targets.push({ number, kind, commentId: row.id, authorId: user.id });
          }
          return { commentId: row.id, author: author(row.user), body: text(row.body), createdAt: text(row.created_at, 40),
            ...(positiveId(row.in_reply_to_id) ? { inReplyTo: row.in_reply_to_id } : {}) };
        });
        active.throwIfAborted();
        for (const target of targets) githubTargets.set(commentKey(kind, number, target.commentId), target);
        return { comments, nextPage: rows.length >= PAGE_SIZE && page < 1000 ? page + 1 : null };
      });
    if (allowReplies) tool("github_reply", "Reply once to a specific previously read comment by another user. For conversation comments the reply includes a link to that comment; for inline review threads GitHub requires the top-level comment ID. Never retry a reserved action.",
      Type.Object({ number, kind: commentKind, commentId: number, body: replyBody }, { additionalProperties: false }),
      async ({ number, kind, commentId, body }, active) => {
        const key = commentKey(kind, number, commentId);
        const target = githubTargets.get(key);
        if (!target) throw new ToolError("Read this specific comment before replying");
        assertUnused(key);
        const self = record(await gh(cwd, "/user", active));
        if (!positiveId(self.id) || self.id === target.authorId) throw new ToolError("Cannot verify a comment by another user");
        const path = kind === "review" ? `/pulls/${number}/comments/${commentId}/replies` : `/issues/${number}/comments`;
        return send(key, body, active, message => gh(cwd, root + path, active,
          kind === "review" ? message : `In reply to https://github.com/${repo}/issues/${number}#issuecomment-${commentId}\n\n${message}`));
      }, false);
  }

  if (pages.size && notion) {
    const notionKey = (pageId: string, commentId: string) => `notion:${pageId}:${commentId}`;
    const allowedPage = (value: string) => {
      const id = uuid(value);
      if (!id || !pages.has(id)) throw new ToolError("Notion page outside task scope");
      return id;
    };
    tool("notion_list_discussions", `Read discussions for one configured Notion page. Allowed page IDs: ${[...pages].join(", ")}. Read a comment before replying.`,
      Type.Object({ pageId: pageIdSchema }, { additionalProperties: false }), async ({ pageId }, active) => {
        const id = allowedPage(pageId);
        // A new read invalidates previous authorization, including when the response fails.
        for (const [key, target] of notionTargets) if (target.pageId === id) notionTargets.delete(key);
        const result = await notion("notion-get-comments", { page_id: id }, active);
        if (typeof result !== "string") throw new ToolError("Notion host must return discussion XML");
        const { comments: rows, truncated } = notionComments(result, id);
        const comments = rows.slice(0, NOTION_LIMIT).map(row => ({ ...row, body: text(row.body), createdAt: text(row.createdAt, 40) }));
        active.throwIfAborted();
        for (const row of comments) if (row.replyable) {
          notionTargets.set(notionKey(id, row.commentId), { pageId: id, commentId: row.commentId });
        }
        return { pageId: id, comments, truncated: truncated || rows.length > NOTION_LIMIT };
      });
    if (allowReplies) tool("notion_reply", "Reply once to a specific previously read comment by another user. Never retry a reserved action.",
      Type.Object({ pageId: pageIdSchema, commentId: pageIdSchema, body: replyBody }, { additionalProperties: false }),
      async ({ pageId, commentId, body }, active) => {
        const id = allowedPage(pageId), comment = uuid(commentId);
        if (!comment) throw new ToolError("Invalid Notion comment ID");
        const key = notionKey(id, comment);
        const target = notionTargets.get(key);
        if (!target) throw new ToolError("Read this specific comment by another user before replying");
        return send(key, body, active, async message => {
          const result = await notion("notion-create-comment", { page_id: id, reply_to_comment_id: target.commentId,
            rich_text: message.match(/[\s\S]{1,2000}/gu)!.map(content => ({ type: "text", text: { content } })) }, active);
          if (result && typeof result === "object" && (result as { isError?: unknown }).isError === true) throw new ToolError("Notion reply failed");
        });
      }, false);
  }
  return tools;
}
