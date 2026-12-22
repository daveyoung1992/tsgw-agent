import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";

const require = createRequire(import.meta.url);
const { webpack } = require("next/dist/compiled/webpack/webpack");
const root = path.resolve(import.meta.dirname, "../..");
const endpoint = "/api/tsgw/cron";
const task = {
  id: "task/&", name: "API", projectId: "ops", revision: 7, enabled: true,
  executor: { kind: "probe", ref: "ping" }, schedule: { kind: "interval", seconds: 600 },
  policy: { recovery: false, repeatAfterSeconds: null }, notificationSessionId: "session/&",
  nextDueAt: 1800000000000, lastRun: { result: "error", reason: "check_failed", finishedAt: 1799999400000 },
};
const notice = { sessionId: "session/&", entryId: "entry/&", noticeSeq: 12 };
const projects = [{ id: "ops", cwd: "/ops", probes: ["ping"] }, { id: "site", cwd: "/site", probes: ["status"] }];

// Bundle the real browser entry with the project's React, without starting Next,
// the Router, an SDK session or a listener. All fixture requests stay in Playwright.
async function bundle(dir) {
  const entry = path.join(dir, "entry.js");
  const loader = path.join(dir, "loader.cjs");
  await writeFile(loader, `const ts = require(${JSON.stringify(require.resolve("typescript"))});
    module.exports = function(source) {
      if (this.resourcePath.endsWith('.css')) return 'export default new Proxy({}, {get: (_, k) => String(k)})';
      return ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX}}).outputText;
    };`);
  await writeFile(entry, `import {createElement} from 'react'; import {createRoot} from 'react-dom/client';
    import {CronPanelTrigger, useCronAvailability} from '@/tsgw/cron';
    const sessions = [ {id: 'session/&', cwd: '/ops', name: 'Ops'}, {id:'side', cwd:'/ops', relation:{kind:'side'}},
      {id:'child', cwd:'/ops', relation:{kind:'subagent'}}, {id:'new', cwd:'/ops', transient:true},
      {id:'other', cwd:'/site', name:'Site'}, {id:'fork',cwd:'/ops',relation:{kind:'fork'}} ];
    function Host() {
      const initial = useCronAvailability();
      return initial && createElement(CronPanelTrigger, {initial, sessions, onOpen(){},
        onSession(s, entry){ window.selection = [s.id, entry]; }});
    }
    const app = createRoot(document.getElementById('app'));
    app.render(createElement(Host)); window.dispose = () => app.unmount();`);
  const compiler = webpack({
    mode: "development", target: "web", devtool: false, cache: false, entry,
    output: { path: dir, filename: "fixture.js" },
    plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
    resolve: { alias: { "@": root }, modules: [path.join(root, "node_modules")], extensions: [".ts", ".tsx", ".js"] },
    module: { rules: [{ test: /\.(tsx?|css)$/, use: [loader] }] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(closeError => {
    if (error || closeError) reject(error || closeError);
    else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  })));
  return readFile(path.join(dir, "fixture.js"), "utf8");
}

async function fixture(t, browser, script, overrides = {}, status = 200) {
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true });
  page.setDefaultTimeout(4000);
  const errors = [], posts = [], gets = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  const state = { tasks: [task], projects, gaps: [], unread: [], pending: [], health: {}, ...overrides };
  const api = { status, post: () => ({ ok: true }), content: "<script>bad()</script>" };
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== "https://fixture.invalid") { errors.push(req.url()); return route.abort(); }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `<style>
      body{margin:0;font:14px system-ui;--bg:white;--bg-panel:#eee;--text:black;--border:gray;--accent:blue}
      header#bar{display:flex;height:44px}#app{display:contents}#bar>i{flex:0 0 44px}#bar>b{flex:1}
      </style><header id="bar"><i></i><i></i><div id="app"></div><i></i><i></i><b></b><i></i></header>` });
    if (url.pathname === endpoint && req.method() === "POST") {
      const body = req.postDataJSON();
      if (req.headers()["x-pi-cron"] !== "1" || req.headers()["origin"] !== url.origin ||
          req.headers()["content-type"] !== "application/json" || !/^[\da-f-]{36}$/.test(body.requestId) ||
          posts.some(p => p.requestId === body.requestId)) errors.push("Invalid write headers or request ID");
      posts.push(body);
      const json = await api.post(body);
      return route.fulfill({ json, status: json.error ? 409 : 200 });
    }
    gets.push(url);
    if (url.pathname === endpoint && url.search === "?action=list") return route.fulfill({ status: api.status, json: state });
    if (url.pathname === endpoint && url.searchParams.get("action") === "history" && url.searchParams.get("id") === task.id) {
      return route.fulfill({ json: { runs: [{ ...task.lastRun, reason: "history_only" }] } });
    }
    if (url.pathname === "/api/sessions/session%2F%26/context" && url.searchParams.get("tail") === "1") {
      return route.fulfill({ json: { context: { entryIds: [api.entry ?? url.searchParams.get("leafId")],
        messages: [{ role: "custom", display: true, customType: "router-cron-notice", content: api.content }] } } });
    }
    errors.push(req.url());
    return route.abort();
  });
  await page.clock.install();
  await page.goto("https://fixture.invalid");
  await page.addStyleTag({ path: path.join(import.meta.dirname, "Panel.module.css") });
  await page.evaluate(() => {
    let visible = true;
    Object.defineProperty(document, "visibilityState", { get: () => visible ? "visible" : "hidden" });
    window.show = value => { visible = value; document.dispatchEvent(new Event("visibilitychange")); };
  });
  const ready = page.waitForResponse(r => r.url().endsWith("?action=list"));
  await page.addScriptTag({ content: script });
  await ready;
  const btn = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const click = name => btn(name).click();
  const open = async () => { await click(/^定时任务/); await page.getByRole("dialog").waitFor(); };
  const fits = async () => assert.deepEqual(await page.evaluate(() => {
    const dialog = document.querySelector("dialog");
    return [document.documentElement, document.querySelector("#bar"), dialog, ...dialog.querySelectorAll("div, article, fieldset, form")]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName);
  }), []);
  return { page, btn, click, open, fits, state, api, posts, gets };
}

test("Cron panel in isolated Chromium", async t => {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (!executablePath) {
    try { await access(chromium.executablePath()); } catch { t.skip("Chromium is not installed"); return; }
  }
  const dir = await mkdtemp(path.join(tmpdir(), "cron-panel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = await bundle(dir);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const mount = (t, ...args) => fixture(t, browser, script, ...args);

  await t.test("unconfigured instances keep the existing toolbar and stop after discovery", async t => {
    const { page, gets, posts } = await mount(t, {}, 503);
    await page.clock.fastForward(90000);
    await page.evaluate(() => { window.show(false); window.show(true); window.dispatchEvent(new Event("online")); });
    assert.equal(await page.locator("#app > *").count(), 0);
    assert.equal(gets.length, 1);
    assert.equal(posts.length, 0);
  });

  await t.test("narrow draft, authorized probes, preview and direct create payload", async t => {
    const { page, btn, click, open, fits, posts, api } = await mount(t, { tasks: [] });
    api.post = body => body.action === "preview" ? { result: "unhealthy", reason: "http_503" } : { ok: true };
    await open();
    await click("新建");
    const field = label => page.getByLabel(label, { exact: false });
    await field("任务名称").fill("监控");
    assert.deepEqual(await field("通知会话").locator("option").evaluateAll(items => items.map(i => i.value)), ["", notice.sessionId, "fork"]);
    await field("通知会话").selectOption("fork");
    await field("授权项目").selectOption("site");
    assert.equal(await field("通知会话").inputValue(), "");
    assert.equal(await field("授权检查").inputValue(), "status");
    await field("通知会话").selectOption("other");
    await field("恢复时通知").check();
    await field("持续异常提醒").fill("120");
    await fits();
    await page.evaluate(() => document.documentElement.style.setProperty("--app-viewport-height", "315px"));
    await field("持续异常提醒").focus();
    await btn(/预览/).scrollIntoViewIfNeeded();
    const bounds = await btn(/预览/).boundingBox();
    assert.ok(bounds.height >= 44 && bounds.y + bounds.height <= 315);
    await page.evaluate(() => document.documentElement.style.removeProperty("--app-viewport-height"));
    await click(/预览/);
    await page.getByText(/http_503/).waitFor();
    assert.equal(posts.length, 1);
    await click("创建并启用");
    await page.getByText("暂无任务").waitFor();
    for (const [i, action] of ["preview", "create"].entries()) {
      assert.deepEqual(posts[i], { action, requestId: posts[i].requestId, name: "监控", projectId: "site",
        schedule: { kind: "interval", seconds: 600 }, executor: { kind: "probe", ref: "status" },
        binding: { mode: "session", sessionId: "other" }, policy: { recovery: true, repeatAfterSeconds: 120 } });
    }
    await page.setViewportSize({ width: 1024, height: 768 });
    await fits();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  });

  await t.test("history, task actions, explicit rebind, revision conflicts and delete confirmation", async t => {
    const { page, click, open, fits, state, api, posts } = await mount(t);
    await open();
    await click("详情");
    await page.getByText(/history_only/).waitFor();
    await fits();
    await click("删除"); // Playwright dismisses unhandled confirms.
    assert.equal(posts.length, 0);
    page.on("dialog", d => d.accept());
    await page.getByLabel("通知会话").selectOption("fork");
    await click("改绑");
    await click("立即检查");
    await click("暂停");
    await click("删除");
    await click("编辑");
    await page.getByLabel("任务名称").fill("new title");
    state.tasks = [{ ...task, revision: 8, enabled: false }];
    await page.clock.fastForward(8500);
    api.post = () => ({ error: "revision conflict" });
    await click("保存");
    await page.getByText(/revision conflict/).waitFor();
    assert.equal(await page.getByLabel("任务名称").inputValue(), "new title");
    assert.deepEqual(posts.map(p => p.action), ["rebind", "runNow", "pause", "remove", "update"]);
    assert.ok(posts.every(p => p.id === task.id && p.revision === 7));
    assert.deepEqual(posts[0].binding, { mode: "session", sessionId: "fork" });
    assert.equal("binding" in posts.at(-1), false);
    await click("取消");
    await click("恢复");
    await page.getByText(/revision conflict/).waitFor();
    assert.equal(posts.at(-1).revision, 8);
  });

  await t.test("exact notice body, visibility, sequence fence and session navigation", async t => {
    const { page, click, btn, open, fits, state, api, posts, gets } = await mount(t, { unread: [notice] });
    await open();
    await click("通知 1");
    assert.ok(gets.every(url => url.pathname === endpoint));
    api.entry = "unrelated";
    await click("查看通知");
    await page.getByText(/无法读取原通知/).waitFor();
    assert.equal(await btn("确认已读").count(), 0);
    await click("收起通知");
    api.entry = undefined;
    api.content += "a".repeat(4000);
    await click("查看通知");
    await page.getByText(/bad\(\)/).waitFor();
    assert.equal(gets.at(-1).searchParams.get("leafId"), notice.entryId);
    await fits();
    assert.ok(await btn("确认已读").isDisabled());
    await page.evaluate(() => window.show(false));
    await btn("确认已读").scrollIntoViewIfNeeded();
    await page.clock.fastForward(32000);
    assert.equal(posts.length, 0);
    assert.ok(await btn("确认已读").isDisabled());
    state.unread = [notice, { ...notice, noticeSeq: 13, entryId: "new" }];
    await page.evaluate(() => window.show(true));
    await btn("通知 2").waitFor();
    await click("确认已读");
    assert.deepEqual(posts.map(p => [p.action, p.sessionId, p.seenSeq]), [["markSeen", notice.sessionId, 12]]);
    await page.getByRole("link").first().click();
    assert.deepEqual(await page.evaluate(() => window.selection), [notice.sessionId, notice.entryId]);
    assert.equal(posts.length, 1);
  });

  await t.test("a delayed write cannot be submitted twice and a hidden page stops polling", async t => {
    const { page, open, btn, api, posts, gets } = await mount(t);
    await open();
    const { promise, resolve: release } = Promise.withResolvers();
    api.post = () => promise;
    const sent = page.waitForRequest(r => r.method() === "POST");
    await btn("暂停").evaluate(button => { button.click(); button.click(); });
    await sent;
    await page.getByText("正在处理…").waitFor();
    assert.ok(await btn("暂停").isDisabled());
    release({ ok: true });
    await page.getByText("正在处理…").waitFor({ state: "hidden" });
    assert.equal(posts.length, 1);
    await page.evaluate(() => window.show(false));
    const count = gets.length;
    await page.clock.fastForward(60000);
    assert.equal(gets.length, count);
  });

  await t.test("maintenance, unknown deliveries, gaps and background refresh", async t => {
    const pending = { taskId: task.id, deliveryId: "d1", state: "unknown", content: "check" };
    const { page, open, btn, click, gets, state, posts, api } = await mount(t, { health: { maintenance: "upgrade" },
      pending: [pending, { ...pending, deliveryId: "d2", state: "pending" }], gaps: [{ taskId: task.id, dueAt: task.nextDueAt, id: "g" }] });
    await open();
    await click("通知 3");
    assert.ok(await btn("确认缺口").isDisabled());
    assert.equal(await btn("重试投递").count(), 1);
    state.health = {};
    await page.clock.fastForward(8500);
    await click("确认缺口");
    page.on("dialog", d => d.accept());
    await page.getByLabel("处理说明").first().fill("核对后关闭");
    await btn("关闭本次投递").first().click();
    await page.getByLabel("处理说明").last().fill("已修复");
    await click("重试投递");
    await page.getByText("正在处理…").waitFor({ state: "hidden" });
    assert.equal(posts[0].gapId, "g");
    assert.deepEqual(posts.slice(1).map(p => [p.action, p.deliveryId, p.decision, p.reason, p.revision]), [
      ["resolveDelivery", "d1", "close", "核对后关闭", 7], ["resolveDelivery", "d2", "retry", "已修复", 7],
    ]);
    api.status = 503;
    await click("刷新");
    await page.getByRole("alert").waitFor();
    assert.ok(await btn("确认缺口").isDisabled());
    await click("关闭");
    await page.locator('button[aria-haspopup="dialog"][aria-expanded="false"]').waitFor();
    api.status = 200;
    state.unread = [notice];
    await page.clock.fastForward(31000);
    await btn(/4 条待处理/).waitFor();
    await page.evaluate(() => window.dispose());
    const count = gets.length;
    await page.clock.fastForward(60000);
    assert.equal(gets.length, count);
  });
});
