import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import manifest from "../../package.json" with { type: "json" };

const PACKAGE_NAME = manifest.name;
const OFFICIAL = `https://registry.npmjs.org/${PACKAGE_NAME}`;
const MIRROR = `https://registry.npmmirror.com/${PACKAGE_NAME}`;
const SYNC = `https://registry-direct.npmmirror.com/-/package/${PACKAGE_NAME}/syncs`;
const POLL_INTERVAL_MS = 30_000;

export async function verifyMirror({ version, tag, request = fetch, wait = delay }) {
  if (!version || (tag !== "next" && tag !== "latest")) throw new Error("Expected a release version and next or latest tag");

  const read = (url) => readRegistry(url, version, tag, request);
  const official = await poll(() => read(OFFICIAL), (state) => state.tag === version && !!state.integrity, 31, wait);
  if (!official.ready) return { status: "official-unverified", detail: official.state.detail };

  const { integrity } = official.state;
  const matches = (state) => state.tag === version && state.integrity === integrity;
  // The mirror may follow the npm change stream before an explicit sync finishes.
  const initial = await poll(() => read(MIRROR), matches, 3, wait);
  if (initial.ready) return { status: "verified", detail: "Already current" };
  if (!initial.state.readable) return { status: "mirror-unverified", detail: initial.state.detail };

  const current = await read(OFFICIAL);
  if (!matches(current)) return { status: "official-unverified", detail: current.detail };

  // Even if the request times out, a task could have been queued. Read back without resubmitting.
  const sync = await requestSync(request);
  const result = await poll(() => read(MIRROR), matches, 11, wait);
  return {
    status: result.ready ? "verified" : "mirror-unverified",
    detail: result.ready ? sync.detail : `${result.state.detail}. ${sync.detail}`,
    taskId: sync.taskId,
  };
}

async function poll(read, matches, attempts, wait) {
  let state;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await wait(POLL_INTERVAL_MS);
    state = await read();
    if (matches(state)) return { ready: true, state };
  }
  return { ready: false, state };
}

async function readRegistry(url, version, tag, request) {
  try {
    const response = await request(url, {
      headers: { Accept: "application/vnd.npm.install-v1+json", "Cache-Control": "no-cache" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return { readable: response.status === 404, detail: `Registry returned HTTP ${response.status}` };
    const data = await response.json();
    const taggedVersion = data["dist-tags"]?.[tag];
    const integrity = data.versions?.[version]?.dist?.integrity;
    return {
      readable: true,
      tag: taggedVersion,
      integrity: typeof integrity === "string" ? integrity : undefined,
      detail: `${tag}=${taggedVersion ?? "missing"}, ${version} integrity=${integrity ?? "missing"}`,
    };
  } catch (error) {
    return { readable: false, detail: `Registry read failed (${error.message})` };
  }
}

async function requestSync(request) {
  try {
    const response = await request(SYNC, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const task = await response.json();
    if (task?.ok !== true || typeof task.id !== "string" || !task.id || task.state === "error") {
      throw new Error("mirror did not accept a sync task");
    }
    return { taskId: task.id, detail: `Sync requested (${task.id})` };
  } catch (error) {
    return { detail: `Sync acceptance unconfirmed (${error.message})` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { VERSION, DIST_TAG, GITHUB_STEP_SUMMARY } = process.env;
  const result = await verifyMirror({ version: VERSION, tag: DIST_TAG });
  const message = `${PACKAGE_NAME}@${VERSION} (${DIST_TAG}): ${result.status}. ${result.detail}`;
  console.log(result.status === "verified" ? message : `::warning::${message}`);
  if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, `### npmmirror\n\n${message}\n`);
}
