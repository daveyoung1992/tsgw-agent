// P0 group 2: pure state transitions plus an isolated browser/HTTP prototype.
// CRON_NOTICES_E2E=1 node --test tsgw/cron/notices.test.mjs
// Only synthetic receipts and transcripts are used. The fixture does not load
// Pi Web, Router, the SDK, real agent directories, or provider credentials.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createNoticeSnapshot, listNotices, markSeen, updateNoticeSnapshot } from "./notices.ts";

const user = "fixture-user";
const first = { deliveryId: "delivery-1", sessionId: "archived-session", entryId: "old-branch-entry" };
const second = { deliveryId: "delivery-2", sessionId: first.sessionId, entryId: "later-entry" };
const other = { deliveryId: "delivery-3", sessionId: "other-session", entryId: first.entryId };
const roundTrip = (snapshot) => JSON.parse(JSON.stringify(snapshot));
const sequences = (snapshot, userId = user) => listNotices(snapshot, userId).map((notice) => notice.noticeSeq);

function unitTests() {
  test("confirmed receipts allocate monotonic instance sequences, including after JSON reload", () => {
    const empty = createNoticeSnapshot();
    const one = updateNoticeSnapshot(empty, first);
    const two = updateNoticeSnapshot(roundTrip(one), other);
    const three = updateNoticeSnapshot(two, second);
    assert.deepEqual(empty, createNoticeSnapshot());
    assert.deepEqual(one.notices, [{ ...first, noticeSeq: 1 }]);
    assert.deepEqual(listNotices(three, user), [
      { ...first, noticeSeq: 1 }, { ...other, noticeSeq: 2 }, { ...second, noticeSeq: 3 },
    ]);
    assert.equal(three.lastNoticeSeq, 3);
  });

  test("duplicate delivery receipts stay idempotent before and after acknowledgment/restart", () => {
    const one = updateNoticeSnapshot(createNoticeSnapshot(), first);
    assert.equal(updateNoticeSnapshot(one, { ...first }), one);
    const read = roundTrip(markSeen(one, user, first.sessionId, 1));
    assert.equal(updateNoticeSnapshot(read, first), read);
    assert.deepEqual(sequences(read), []);
    assert.throws(() => updateNoticeSnapshot(read, { ...first, sessionId: other.sessionId }), /Conflicting/);
    assert.throws(() => updateNoticeSnapshot(read, { ...first, entryId: second.entryId }), /Conflicting/);
    assert.throws(() => updateNoticeSnapshot(read, { ...first, deliveryId: second.deliveryId }), /another delivery/);
    assert.deepEqual(sequences(read, "another-user"), [1]);
  });

  test("late acknowledgments only cover the observed prefix for that user and session", () => {
    const one = updateNoticeSnapshot(createNoticeSnapshot(), first);
    const two = updateNoticeSnapshot(one, other);
    const three = updateNoticeSnapshot(two, second);
    const delayed = markSeen(three, user, first.sessionId, 1);
    assert.deepEqual(sequences(delayed), [2, 3]);
    assert.deepEqual(sequences(delayed, "another-user"), [1, 2, 3]);
    const newer = markSeen(delayed, user, first.sessionId, 3);
    assert.equal(markSeen(newer, user, first.sessionId, 1), newer);
    assert.equal(markSeen(newer, user, first.sessionId, 3), newer);
    assert.deepEqual(sequences(newer), [2]);
    assert.deepEqual(sequences(three), [1, 2, 3]);
    assert.deepEqual(sequences(roundTrip(newer)), [2]);
  });

  test("invalid, future and cross-session acknowledgments cannot advance the watermark", () => {
    const snapshot = updateNoticeSnapshot(updateNoticeSnapshot(createNoticeSnapshot(), first), other);
    for (const seq of [0, -1, 1.5, 2, 3, NaN, Infinity, "1", Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => markSeen(snapshot, user, first.sessionId, seq), RangeError);
    }
    assert.throws(() => markSeen(snapshot, user, "missing-session", 1), RangeError);
    assert.throws(() => markSeen(snapshot, "", first.sessionId, 1), TypeError);
    assert.throws(() => updateNoticeSnapshot(snapshot, { ...second, entryId: "" }), TypeError);
    assert.deepEqual(sequences(snapshot), [1, 2]);
    assert.deepEqual(snapshot.seen, []);
  });
}

// The fixture owns separate files for confirmed transcript entries and the
// notice snapshot. Its IPC input represents a synthetic abnormal check whose
// notification has been persisted. It uses one writer and atomic replacement.
function persist(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

function html(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function locatorUrl(notice) {
  return `/session?${new URLSearchParams({ session: notice.sessionId, entry: notice.entryId })}#${encodeURIComponent(notice.entryId)}`;
}

async function serveFixture(directory, port) {
  const snapshotFile = join(directory, "notices.json");
  const entriesFile = join(directory, "entries.json");
  let snapshot = existsSync(snapshotFile) ? JSON.parse(readFileSync(snapshotFile, "utf8")) : createNoticeSnapshot();
  let entries = existsSync(entriesFile) ? JSON.parse(readFileSync(entriesFile, "utf8")) : [];
  const logins = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const page = (body) => {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; form-action 'self'; base-uri 'none'",
      });
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Cron P0 fixture</title><h1>Cron P0 fixture</h1>${body}</html>`);
    };
    const redirect = (location, headers = {}) => {
      response.writeHead(303, { Location: location, ...headers });
      response.end();
    };
    const form = async () => {
      let body = "";
      for await (const chunk of request) body += chunk;
      return new URLSearchParams(body);
    };
    if (request.method === "POST" && url.pathname === "/login") {
      const fields = await form();
      if (fields.get("user") === user && fields.get("password") === "fixture-password") {
        const token = randomUUID();
        logins.add(token);
        redirect("/", { "Set-Cookie": `fixture=${token}; HttpOnly; SameSite=Strict; Path=/` });
      } else { response.writeHead(403); response.end(); }
      return;
    }
    const token = request.headers.cookie?.match(/(?:^|; )fixture=([^;]+)/)?.[1];
    if (!logins.has(token)) {
      if (request.method === "GET" && url.pathname === "/") {
        page('<form method="post" action="/login"><label>User <input name="user"></label><label>Password <input name="password" type="password"></label><button>Login</button></form>');
      } else { response.writeHead(401); response.end(); }
      return;
    }
    if (request.method === "POST" && url.pathname === "/seen") {
      const fields = await form();
      try {
        const next = markSeen(snapshot, user, fields.get("sessionId"), Number(fields.get("noticeSeq")));
        if (next !== snapshot) persist(snapshotFile, next);
        snapshot = next;
        redirect("/");
      } catch {
        response.writeHead(400); response.end();
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      const unread = listNotices(snapshot, user);
      page(`<p>Signed in as ${html(user)}</p><p id="count">Unread: ${unread.length}</p><nav aria-label="Global notices"><ul>${unread.map((notice) =>
        `<li><a href="${html(locatorUrl(notice))}">${html(notice.deliveryId)} · ${html(notice.sessionId)} / ${html(notice.entryId)}</a></li>`).join("")}</ul></nav>`);
      return;
    }
    if (request.method === "GET" && url.pathname === "/session") {
      const sessionId = url.searchParams.get("session");
      const entryId = url.searchParams.get("entry");
      const entry = entries.find((item) => item.sessionId === sessionId && item.entryId === entryId);
      if (entry) {
        const notice = listNotices(snapshot, user).find((item) => item.sessionId === sessionId && item.entryId === entryId);
        page(`<a href="/">Global notices</a><h2>${html(sessionId)}</h2><article id="${html(entryId)}">${html(entry.text)}</article>${notice ?
          `<form method="post" action="/seen"><input type="hidden" name="sessionId" value="${html(sessionId)}"><input type="hidden" name="noticeSeq" value="${notice.noticeSeq}"><button>Seen through ${notice.noticeSeq}</button></form>` : ""}`);
        return;
      }
    }
    response.writeHead(404); response.end();
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  process.send({ port: server.address().port, pid: process.pid });
  process.on("message", ({ receipt, text }) => {
    const next = updateNoticeSnapshot(snapshot, receipt);
    if (next !== snapshot) {
      entries = [...entries, { ...receipt, text }];
      persist(entriesFile, entries);
      persist(snapshotFile, next);
      snapshot = next;
    }
    process.send({ noticeSeq: snapshot.lastNoticeSeq, entries: entries.length });
  });
}

async function browserTest(t) {
  const { chromium } = await import("playwright");
  const directory = mkdtempSync(join(tmpdir(), "cron-notices-p0-"));
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: "en_US.UTF-8" };
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = process.env.CRON_NOTICE_CHROME_EXECUTABLE ?? (existsSync(macChrome) ? macChrome : chromium.executablePath());
  let server, browser;
  const releaseAck = Promise.withResolvers();
  const blockedAck = Promise.withResolvers();
  const external = [];
  async function stopServer() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
  }
  t.after(async () => {
    releaseAck.resolve();
    try { await browser?.close(); } finally { await stopServer(); }
    t.diagnostic(`Synthetic fixture evidence: ${directory}`);
  });
  async function startServer(port = 0) {
    server = fork(fileURLToPath(import.meta.url), ["--fixture-server", directory, String(port)], {
      execArgv: ["--experimental-strip-types"], env, stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const [ready] = await once(server, "message");
    return ready;
  }
  async function deliver(receipt, text) {
    const reply = once(server, "message");
    server.send({ receipt, text });
    return (await reply)[0];
  }
  const before = await startServer();
  const base = `http://127.0.0.1:${before.port}`;
  browser = await chromium.launch({ executablePath, env, args: [
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
  t.diagnostic(`Chrome ${browser.version()} on ${base}`);
  async function device(viewport) {
    const context = await browser.newContext({ viewport, serviceWorkers: "block" });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === base) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    return context;
  }
  async function login(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(base);
    await page.getByLabel("User", { exact: true }).fill(user);
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Login" }).click();
    await page.getByText(`Signed in as ${user}`).waitFor();
    return page;
  }
  async function unread(page, count) {
    await page.getByText(`Unread: ${count}`, { exact: true }).waitFor();
    assert.equal(await page.getByRole("navigation", { name: "Global notices" }).getByRole("link").count(), count);
  }
  async function locate(page, receipt, text) {
    await page.getByRole("link", { name: new RegExp(`^${receipt.deliveryId} ·`) }).click();
    const location = new URL(page.url());
    assert.equal(location.searchParams.get("session"), receipt.sessionId);
    assert.equal(location.searchParams.get("entry"), receipt.entryId);
    assert.equal(location.hash, `#${receipt.entryId}`);
    const card = page.locator(`article[id="${receipt.entryId}"]`);
    await card.waitFor({ state: "visible" });
    assert.equal(await card.innerText(), text);
  }

  const oldDevice = await device({ width: 1000, height: 700 });
  const originalPage = await login(oldDevice);
  await unread(originalPage, 0);
  await originalPage.close();
  assert.equal(browser.contexts().flatMap((context) => context.pages()).length, 0);
  assert.deepEqual(await deliver(first, "Synthetic anomaly: first check returned 503"), { noticeSeq: 1, entries: 1 });
  assert.equal(browser.contexts().flatMap((context) => context.pages()).length, 0);
  await stopServer();
  const restarted = await startServer(before.port);
  assert.notEqual(restarted.pid, before.pid);
  t.diagnostic(`All pages closed before first delivery; HTTP process restarted ${before.pid} -> ${restarted.pid}`);

  const newDevice = await device({ width: 390, height: 844 });
  assert.deepEqual(await newDevice.cookies(), []);
  const freshPage = await login(newDevice);
  await unread(freshPage, 1);
  await freshPage.screenshot({ path: join(directory, "01-relogin-unread.png") });
  await locate(freshPage, first, "Synthetic anomaly: first check returned 503");
  await freshPage.screenshot({ path: join(directory, "02-original-entry.png") });
  await freshPage.goto(base);
  await unread(freshPage, 1); // Opening the session alone writes no read.

  const oldPage = await login(oldDevice);
  await locate(oldPage, first, "Synthetic anomaly: first check returned 503");
  await oldPage.route(`${base}/seen`, async (route) => {
    blockedAck.resolve(new URLSearchParams(route.request().postData()).get("noticeSeq"));
    await releaseAck.promise;
    await route.continue();
  });
  const click = oldPage.getByRole("button", { name: "Seen through 1" }).click();
  assert.equal(await blockedAck.promise, "1");
  assert.deepEqual(await deliver(second, "Synthetic anomaly: later check returned 503"), { noticeSeq: 2, entries: 2 });
  await freshPage.reload();
  await unread(freshPage, 2);
  releaseAck.resolve();
  await click;
  await unread(oldPage, 1);
  await freshPage.reload();
  await unread(freshPage, 1);
  assert.equal(await freshPage.getByRole("link", { name: /delivery-1/ }).count(), 0);
  await freshPage.screenshot({ path: join(directory, "03-late-ack-new-unread.png") });
  await locate(freshPage, second, "Synthetic anomaly: later check returned 503");
  await freshPage.getByRole("button", { name: "Seen through 2" }).click();
  await unread(freshPage, 0);
  assert.deepEqual(await deliver(first, "Duplicate receipt"), { noticeSeq: 2, entries: 2 });
  assert.deepEqual(await deliver(second, "Duplicate receipt"), { noticeSeq: 2, entries: 2 });
  await oldPage.reload();
  await unread(oldPage, 0);
  const final = JSON.parse(readFileSync(join(directory, "notices.json"), "utf8"));
  assert.deepEqual(final.seen, [{ userId: user, sessionId: first.sessionId, seenSeq: 2 }]);
  assert.deepEqual(final.notices, [{ ...first, noticeSeq: 1 }, { ...second, noticeSeq: 2 }]);
  assert.deepEqual(external, []);
  t.diagnostic("Independent login located the old branch entry; delayed ack(1) left seq 2 unread; ack(2) and duplicate receipts preserved exactly two entries.");
}

if (process.argv[2] === "--fixture-server") {
  await serveFixture(process.argv[3], Number(process.argv[4]));
} else {
  unitTests();
  test("P0 group 2: offline receipt, process restart, independent login and delayed browser acknowledgment", {
    skip: process.env.CRON_NOTICES_E2E !== "1" && "Set CRON_NOTICES_E2E=1 to run local Chrome/Playwright",
    timeout: 60_000,
  }, browserTest);
}
