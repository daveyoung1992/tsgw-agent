import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
import { chromium } from "playwright";

registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith(".module.css")) return nextLoad(url, context);
  return { format: "module", shortCircuit: true, source: "export default new Proxy({}, { get: (_, key) => String(key) });" };
} });
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("../../hooks/useI18n.tsx");
const { WakeupPanelTrigger, WakeupRow } = await jiti.import("./ui.tsx");
const { mergeWakeupRows, wakeupCounts, wakeupStatusText, wakeupText } = await jiti.import("./ui-view.ts");
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const task = (id = "wakeup-1", patch = {}) => ({
  wakeupId: id, sourceSessionId: "source & ?", targetSessionId: "target/中文", summary: `Handoff ${id}`,
  cwd: "/fixture/project", scheduledAt: "2026-11-16T03:00:00Z", createdAt: "2026-11-16T02:00:00Z",
  updatedAt: "2026-11-16T02:00:00Z", status: "pending", armed: true, ...patch,
});
const result = (items = [], patch = {}) => ({ items, nextCursor: null, health: { state: "ready", isOwner: true }, ...patch });

test("the closed entry is available before any wakeup data loads", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(WakeupPanelTrigger, {
    open: false, onToggle() {}, onClose() {}, panelHost: null,
  })));
  assert.match(html, /<button [^>]*aria-expanded="false"[^>]*aria-label="Wakeups"/);
});

test("counts describe observable activity and unknown outcomes without inventing task success", () => {
  const statuses = ["pending", "dispatching", "submitted", "received", "run_settled", "run_aborted", "delivery_failed", "cancelled", "unknown", "closed"];
  assert.deepEqual(wakeupCounts(statuses.map((status, i) => task(String(i), { status }))), { active: 4, unknown: 1 });
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const labels = statuses.map(status => wakeupStatusText(locale, status));
    assert.equal(new Set(labels).size, statuses.length);
    assert.ok(labels.every(Boolean));
    assert.notEqual(wakeupStatusText(locale, "received"), wakeupStatusText(locale, "submitted"));
    assert.notEqual(wakeupStatusText(locale, "received"), wakeupStatusText(locale, "run_settled"));
    assert.ok(wakeupText(locale, "semantics"));
  }
});

test("refresh drops deleted rows while paging appends older records without reordering", () => {
  const before = [task("a"), task("b"), task("older")];
  const incoming = [task("new"), task("b", { status: "received" }), task("a", { status: "run_settled" })];
  const merged = mergeWakeupRows(before, incoming);
  assert.deepEqual(merged.map(item => item.wakeupId), ["a", "b", "new"]);
  assert.deepEqual(mergeWakeupRows(before, incoming, true).map(item => item.wakeupId), ["a", "b", "older", "new"]);
  assert.deepEqual(mergeWakeupRows(before, []), []);
  assert.equal(merged[0].status, "run_settled");
  assert.equal(merged[1].status, "received");
  assert.deepEqual(mergeWakeupRows(merged, incoming), merged);
  assert.equal(before[0].status, "pending");
  assert.deepEqual(mergeWakeupRows([], [task("overlap"), task("overlap", { status: "received" })]), [task("overlap", { status: "received" })]);
});

for (const locale of ["en", "zh-CN", "zh-TW"]) test(`real React row renders safe summary, project, time, links and unsaved/armed facts (${locale})`, () => {
  const html = renderToStaticMarkup(React.createElement(WakeupRow, { locale, item: task("safe", {
    summary: '<script>alert("summary")</script>', armed: false, unsaved: true, message: "SECRET BODY NOT FOR LIST",
  }) }));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("/fixture/project"));
  assert.ok(html.includes('dateTime="2026-11-16T03:00:00Z"'));
  assert.ok(html.includes('?session=source%20%26%20%3F'));
  assert.ok(html.includes('?session=target%2F%E4%B8%AD%E6%96%87'));
  assert.ok(html.includes(wakeupText(locale, "unarmed")));
  assert.ok(html.includes(wakeupText(locale, "unsaved")));
  assert.ok(!html.includes("SECRET BODY NOT FOR LIST"));
  assert.ok(!html.includes(wakeupText(locale, "armed")));
});

test("only saved terminal rows offer cleanup, and unavailable ownership disables it", () => {
  for (const status of ["pending", "dispatching", "submitted", "received", "unknown", "run_settled", "run_aborted", "delivery_failed", "cancelled", "closed"]) {
    const html = renderToStaticMarkup(React.createElement(WakeupRow, { locale: "en", item: task(status, { status }), onClear() {}, clearDisabled: true }));
    const eligible = ["run_settled", "run_aborted", "delivery_failed", "cancelled", "closed"].includes(status);
    assert.equal(html.includes('disabled=""'), eligible);
  }
  const unsaved = renderToStaticMarkup(React.createElement(WakeupRow, { locale: "en", item: task("unsaved", { status: "run_settled", unsaved: true }), onClear() {} }));
  assert.ok(!unsaved.includes("<button"));
});

/** Bundle only the actual client component and its existing dependencies, without a Next build/server. */
async function bundleFixture(directory) {
  const entry = path.join(directory, "entry.js");
  const loader = path.join(directory, "loader.cjs");
  await writeFile(loader, `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=function(source){
    if(this.resourcePath.endsWith('.css'))return 'export default new Proxy({}, {get:(_,key)=>String(key)})';
    return ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  };`);
  await writeFile(entry, `import React, {useState, useCallback, useEffect} from 'react'; import {createRoot} from 'react-dom/client';
    import {I18nProvider} from ${JSON.stringify(path.join(root, "hooks/useI18n.tsx"))};
    import {WakeupPanelTrigger} from ${JSON.stringify(path.join(root, "tsgw/wakeups/ui.tsx"))};
    function Host(props) {
      const [activeTopPanel, setActiveTopPanel] = useState(null);
      const [panelHost, setPanelHost] = useState(null);
      const close = useCallback(()=>setActiveTopPanel(panel=>panel==='wakeups'?null:panel),[]);
      useEffect(()=>setActiveTopPanel(null),[props.sessionId]);
      return React.createElement(React.Fragment,null,
        React.createElement(WakeupPanelTrigger,{...props,open:activeTopPanel==='wakeups',panelHost,onClose:close,
          onToggle:()=>setActiveTopPanel(panel=>panel==='wakeups'?null:'wakeups')}),
        React.createElement('button',{id:'agents',onClick:()=>setActiveTopPanel(panel=>panel==='agents'?null:'agents')},'Agents'),
        activeTopPanel && React.createElement('div',{id:'top-panel',style:{position:'fixed',top:44,left:0,width:'100%',zIndex:500}},
          activeTopPanel==='wakeups'?React.createElement('div',{ref:setPanelHost}):React.createElement('section',{'aria-label':'Agents',role:'region'},'Agent status')));
    }
    const root=createRoot(document.getElementById('root'));
    window.renderWakeups=props=>root.render(React.createElement(I18nProvider,null,React.createElement(Host,props)));
    window.unmountWakeups=()=>root.unmount();`);
  const { webpack } = require("next/dist/compiled/webpack/webpack");
  const compiler = webpack({
    mode: "development", devtool: false, cache: false, target: "web", entry,
    output: { path: directory, filename: "client.js" },
    resolve: { extensions: [".ts", ".tsx", ".js"], alias: { "@": root }, modules: [path.join(root, "node_modules")] },
    module: { rules: [{ test: /\.(tsx?|css)$/, use: [loader] }] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(closeError => {
    if (error || closeError) reject(error || closeError);
    else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  })));
  return readFile(path.join(directory, "client.js"), "utf8");
}

async function fixture(browser, bundle, css, { locale = "en", width = 1024, first = result([task()]) } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  // No request may leave the fixture, even if an implementation regresses.
  await page.route("**/*", route => route.abort());
  await page.clock.install();
  await page.setContent(`<style>:root{--bg:white;--bg-panel:#f5f5f5;--bg-hover:#eee;--border:#ccc;--text:#222;--text-muted:#555;--accent:#245bce}body{font:14px Arial;margin:8px}button{font:inherit}${css}</style><div id="root" style="display:flex;height:44px;align-items:stretch"></div><button id="outside" style="position:fixed;bottom:8px;left:8px">Outside</button>`);
  await page.evaluate(({ locale, first }) => {
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    window.setFixtureVisibility = value => { visibility = value; document.dispatchEvent(new Event("visibilitychange")); };
    // The real provider reads localStorage; about:blank may deny it, so provide the existing storage API in memory.
    Object.defineProperty(window, "localStorage", { value: { getItem: () => locale, setItem() {} }, configurable: true });
    window.wakeupFixture = { requests: [], first, pages: {}, details: {}, fail: false, hold: false, pending: [] };
    window.EventSource = class { constructor() { throw new Error("Unexpected event stream"); } };
    window.fetch = async (input, options) => {
      const f = window.wakeupFixture;
      const url = new URL(input, "https://fixture.invalid");
      f.requests.push({ path: url.pathname, query: url.search, method: options?.method, signal: options?.signal });
      if (options?.method === "DELETE" && url.pathname.startsWith("/api/tsgw/wakeups/")) {
        if (f.clearFail) return new Response("Unavailable", { status: 503 });
        if (f.clearHold) await new Promise(resolve => { f.pendingClear = resolve; });
        const id = decodeURIComponent(url.pathname.split("/")[4]);
        for (const page of [f.first, ...Object.values(f.pages)]) page.items = page.items.filter(item => item.wakeupId !== id);
        delete f.details[id];
        return new Response(JSON.stringify({ wakeupId: id }), { status: 200 });
      }
      if (options?.method !== "GET" || !url.pathname.startsWith("/api/tsgw/wakeups")) throw new Error("Unexpected request");
      if (f.hold) return new Promise(resolve => f.pending.push({ resolve, signal: options.signal })); // Deliberately allows stale replies after abort.
      if (f.fail) return new Response("Unavailable", { status: 503 });
      const detailId = url.pathname.split("/")[4];
      const body = detailId ? f.details[decodeURIComponent(detailId)] : (f.pages[url.searchParams.get("cursor")] || f.first);
      return new Response(JSON.stringify(body || { items: [], nextCursor: null, health: { state: "ready", isOwner: true } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
  }, { locale, first });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => window.renderWakeups({ sessionId: "fixture-session" }));
  await page.locator(".trigger").waitFor();
  return page;
}
const requestCount = page => page.evaluate(() => window.wakeupFixture.requests.length);
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));

// Optional in npm test: environments without Chromium still run all React/projection tests above.
test("isolated browser exercises the production component with no real sessions", async t => {
  try { await access(chromium.executablePath()); } catch { t.skip("Chromium is not installed"); return; }
  const directory = await mkdtemp(path.join(tmpdir(), "wakeup-ui-"));
  let browser;
  try {
    const bundle = await bundleFixture(directory);
    const css = await readFile(new URL("./ui.module.css", import.meta.url), "utf8");
    browser = await chromium.launch({ headless: true });
    await t.test("compact entry keeps all controls inside the 320px host toolbar", async () => {
      const page = await fixture(browser, bundle, css, { width: 320 });
      try {
        await page.evaluate(() => {
          const root = document.getElementById("root");
          const toolbar = document.createElement("div");
          toolbar.style.cssText = "display:flex;align-items:center;width:100%;height:44px";
          root.replaceWith(toolbar);
          const sidebar = document.createElement("button");
          sidebar.textContent = "Sidebar";
          sidebar.style.cssText = "width:44px;flex:0 0 44px;padding:0";
          toolbar.append(sidebar, root);
          root.style.display = "contents";
          document.getElementById("agents").style.cssText = "width:44px;flex:0 0 44px;padding:0";
          const controls = document.createElement("div");
          controls.style.cssText = "display:flex;flex:1;min-width:0;height:100%";
          for (const name of ["More", "Stats", "Files"]) {
            const button = document.createElement("button");
            button.textContent = name;
            button.style.cssText = "width:44px;flex:0 0 44px;padding:0";
            controls.append(button);
          }
          toolbar.append(controls);
          window.renderWakeups({ sessionId: "fixture-session", compact: true });
        });
        const trigger = page.locator("button[data-compact=true]");
        await trigger.waitFor();
        assert.equal(await trigger.getAttribute("aria-label"), "Wakeups");
        assert.equal(await trigger.locator(".triggerLabel").isVisible(), false);
        assert.ok(await page.getByRole("button", { name: "Files", exact: true }).evaluate(node => node.getBoundingClientRect().right <= innerWidth));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await trigger.click();
        await page.getByRole("region", { name: "Wakeups · 1 · 1 active", exact: true }).waitFor();
      } finally { await page.close(); }
    });
    await t.test("global cleanup persists through refresh, ignores stale reads and retains unconfirmed records", async () => {
      const done = task("done", { status: "run_settled", sourceSessionId: "unrelated-source", targetSessionId: "unrelated-target" });
      const initial = [task("active"), done, task("unknown", { status: "unknown" }), task("failed", { status: "delivery_failed" }), task("cancelled", { status: "cancelled" }), task("aborted", { status: "run_aborted" }), task("unsaved", { status: "run_settled", unsaved: true })];
      const page = await fixture(browser, bundle, css, { first: result(initial) });
      try {
        await page.locator(".trigger").click();
        await page.locator('[data-wakeup-id="done"]').waitFor();
        assert.equal(await page.getByRole("button", { name: "Clear", exact: true }).count(), 4);
        assert.ok((await page.evaluate(() => window.wakeupFixture.requests)).every(request => !new URLSearchParams(request.query).has("session_id")));
        await page.evaluate(() => { window.wakeupFixture.hold = true; });
        await page.clock.runFor(2500);
        await page.waitForFunction(() => window.wakeupFixture.pending.length === 1);
        await page.evaluate(() => { window.wakeupFixture.hold = false; window.wakeupFixture.clearHold = true; });
        await page.locator('[data-wakeup-id="done"]').getByRole("button", { name: "Clear", exact: true }).click();
        await page.getByRole("button", { name: "Clearing…", exact: true }).waitFor();
        await page.evaluate(() => window.renderWakeups({ sessionId: "fixture-session", refreshKey: 1 }));
        await page.evaluate(() => { window.wakeupFixture.clearHold = false; window.wakeupFixture.pendingClear(); });
        await page.waitForFunction(() => !document.querySelector('[data-wakeup-id="done"]'));
        assert.equal(await page.evaluate(() => window.wakeupFixture.pending[0].signal.aborted), true);
        await page.evaluate(old => window.wakeupFixture.pending[0].resolve(new Response(JSON.stringify(old))), result(initial));
        await settle(page);
        await page.clock.runFor(2500);
        assert.equal(await page.locator('[data-wakeup-id="done"]').count(), 0);
        await page.evaluate(() => { window.wakeupFixture.clearFail = true; });
        const failed = page.locator('[data-wakeup-id="failed"]');
        await failed.getByRole("button", { name: "Clear", exact: true }).click();
        await page.getByText(/Could not confirm cleanup/).waitFor();
        assert.equal(await failed.count(), 1);
        await page.evaluate(() => { window.wakeupFixture.first.items = window.wakeupFixture.first.items.filter(item => item.wakeupId !== "aborted"); });
        await page.clock.runFor(2500);
        await page.waitForFunction(() => !document.querySelector('[data-wakeup-id="aborted"]'));
        assert.equal(await page.locator('[data-wakeup-id="active"]').count(), 1);
        assert.equal(await page.locator('[data-wakeup-id="unknown"]').count(), 1);
        const requests = await page.evaluate(() => window.wakeupFixture.requests);
        assert.equal(requests.filter(request => request.method === "DELETE").length, 2);
        assert.ok(requests.every(request => request.path.startsWith("/api/tsgw/wakeups")));
      } finally { await page.close(); }
    });
    await t.test("host panels are mutually exclusive and the quantity/status remain visible when collapsed", async () => {
      const page = await fixture(browser, bundle, css, { first: result([task("unknown", { status: "unknown" }), task("done", { status: "run_settled" })], { nextCursor: "older" }) });
      try {
        const trigger = page.locator(".trigger");
        await trigger.click();
        await page.getByRole("region", { name: "Wakeups · 2+ · 1 to verify !", exact: true }).waitFor();
        await trigger.click();
        assert.equal(await page.getByRole("region").count(), 0);
        assert.equal(await trigger.getAttribute("aria-label"), "Wakeups · 2+ · 1 to verify !");
        assert.equal(await trigger.locator(".badge").textContent(), "2+!");
        await trigger.click();
        await page.locator("#agents").click();
        await page.getByRole("region", { name: "Agents", exact: true }).waitFor();
        assert.equal(await page.getByRole("region", { name: /^Wakeups/ }).count(), 0);
        const closed = await requestCount(page);
        await page.clock.runFor(10000);
        assert.equal(await requestCount(page), closed);
        await trigger.click();
        await page.getByRole("region", { name: /^Wakeups/ }).waitFor();
        assert.equal(await page.getByRole("region", { name: "Agents", exact: true }).count(), 0);
        assert.equal(await page.locator("dialog").count(), 0);
      } finally { await page.close(); }
    });
    await t.test("empty entry discovers work from another session on reopen and shows storage warnings", async () => {
      const page = await fixture(browser, bundle, css, { first: result() });
      try {
        const trigger = page.locator(".trigger");
        await page.clock.runFor(10000);
        assert.equal(await requestCount(page), 0);
        await trigger.press("Enter");
        await page.getByRole("region", { name: "Wakeups · 0", exact: true }).getByText("No wakeups.").waitFor();
        await page.keyboard.press("Escape");
        assert.equal(await requestCount(page), 1);
        await page.evaluate(first => {
          window.wakeupFixture.first = first;
          window.renderWakeups({ sessionId: "fixture-session", refreshKey: 1 });
        }, result([task("other", { sourceSessionId: "another-session" })], { health: { state: "storage_error", isOwner: true, reason: "fixture disk failure" } }));
        await page.clock.runFor(10000);
        assert.equal(await requestCount(page), 1);
        await trigger.press("Space");
        const panel = page.getByRole("region", { name: /^Wakeups/ });
        await panel.getByText("Handoff other", { exact: true }).waitFor();
        assert.equal(await requestCount(page), 2);
        await panel.getByText(/Storage unavailable/).waitFor();
        assert.equal(await trigger.getAttribute("data-alert"), "true");
        const diagnostics = panel.getByText("fixture disk failure", { exact: true });
        assert.equal(await diagnostics.isVisible(), false);
        await panel.getByText("Storage details", { exact: true }).click();
        await diagnostics.waitFor();
      } finally { await page.close(); }
    });
    await t.test("polls only while open and visible; Escape restores focus and outside click keeps its target", async () => {
      const page = await fixture(browser, bundle, css);
      try {
        const trigger = page.getByRole("button", { name: /Wakeups/ });
        await trigger.click();
        await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).waitFor();
        await page.evaluate(() => { window.hostEscapes = 0; window.addEventListener("keydown", e => { if (e.key === "Escape") window.hostEscapes++; }); });
        const opened = await requestCount(page);
        await page.clock.runFor(2500);
        await page.waitForFunction(count => window.wakeupFixture.requests.length === count + 1, opened);
        await page.evaluate(() => { window.wakeupFixture.hold = true; });
        await page.clock.runFor(2500);
        await page.waitForFunction(() => window.wakeupFixture.pending.length === 1);
        await page.evaluate(() => {
          window.setFixtureVisibility("hidden");
          window.wakeupFixture.hold = false;
          window.renderWakeups({ sessionId: "fixture-session", refreshKey: 1 });
        });
        assert.equal(await page.evaluate(() => window.wakeupFixture.pending[0].signal.aborted), true);
        const hidden = await requestCount(page);
        await page.clock.runFor(10000);
        assert.equal(await requestCount(page), hidden);
        await page.evaluate(() => window.setFixtureVisibility("visible"));
        await page.waitForFunction(count => window.wakeupFixture.requests.length === count + 1, hidden);
        await page.keyboard.press("Escape");
        assert.equal(await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).count(), 0);
        assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
        assert.equal(await page.evaluate(() => window.hostEscapes), 0);
        const closed = await requestCount(page);
        await page.clock.runFor(10000);
        assert.equal(await requestCount(page), closed);
        await trigger.click();
        await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).waitFor();
        await page.locator("#outside").click();
        assert.equal(await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).count(), 0);
        assert.equal(await page.locator("#outside").evaluate(node => node === document.activeElement), true);
        assert.ok((await page.evaluate(() => window.wakeupFixture.requests.map(r => r.method))).every(method => method === "GET"));
      } finally { await page.close(); }
    });
    await t.test("details are lazy, safe and abort on collapse; paging and refresh preserve reading position", async () => {
      const items = Array.from({ length: 7 }, (_, i) => task(`row-${i}`, { createdAt: new Date(Date.UTC(2026, 10, 16, 2) - i * 1000).toISOString() }));
      const page = await fixture(browser, bundle, css, { first: result(items, { nextCursor: "page & 2" }) });
      try {
        await page.evaluate(({ next, detail }) => {
          window.wakeupFixture.pages["page & 2"] = next;
          window.wakeupFixture.details["row-0"] = detail;
        }, { next: result([task("older", { createdAt: "2026-11-15T02:00:00Z" })]), detail: result([task("row-0", { message: '<img src=x onerror="alert(1)">\nFull handoff' })]) });
        await page.getByRole("button", { name: /Wakeups/ }).click();
        await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).waitFor();
        assert.equal(await page.locator(".message").count(), 0);
        assert.ok((await page.evaluate(() => window.wakeupFixture.requests)).every(r => r.path === "/api/tsgw/wakeups"));
        await page.locator(".row").first().locator("summary").click();
        await page.locator(".message").waitFor();
        assert.equal(await page.locator(".message img").count(), 0);
        assert.ok((await page.locator(".message").innerText()).includes("Full handoff"));
        await page.getByRole("button", { name: "Show more", exact: true }).click();
        await page.locator('[data-wakeup-id="older"]').waitFor();
        assert.ok(await page.evaluate(() => window.wakeupFixture.requests.some(r => new URLSearchParams(r.query).get("cursor") === "page & 2")));
        await page.locator(".body").evaluate(node => { node.scrollTop = 350; });
        const scroll = await page.locator(".body").evaluate(node => node.scrollTop);
        await page.evaluate(() => { window.wakeupFixture.first.items.reverse(); window.wakeupFixture.first.items[0].status = "received"; });
        const before = await requestCount(page);
        await page.clock.runFor(2500);
        await page.waitForFunction(count => window.wakeupFixture.requests.length >= count + 2, before);
        await settle(page);
        assert.deepEqual(await page.locator(".row").evaluateAll(rows => rows.map(row => row.dataset.wakeupId)), [...items.map(item => item.wakeupId), "older"]);
        assert.equal(await page.locator(".body").evaluate(node => node.scrollTop), scroll);
        assert.equal(await page.locator(".row").first().locator("details").getAttribute("open"), "");
        await page.locator(".row").first().locator("summary").click();
        await page.evaluate(() => { window.wakeupFixture.hold = true; });
        await page.locator(".row").first().locator("summary").click();
        await page.waitForFunction(() => window.wakeupFixture.pending.length > 0);
        await page.locator(".row").first().locator("summary").click();
        await page.waitForFunction(() => window.wakeupFixture.pending[0].signal.aborted);
      } finally { await page.close(); }
    });
    await t.test("new records crossing a page boundary keep the oldest loaded row and its open details", async () => {
      const rows = Array.from({ length: 50 }, (_, i) => task(`page-${i}`, { createdAt: new Date(Date.UTC(2026, 10, 16) - i * 1000).toISOString() }));
      const page = await fixture(browser, bundle, css, { first: result(rows) });
      try {
        await page.evaluate(value => { window.wakeupFixture.details["page-49"] = value; }, result([{ ...rows[49], message: "Keep this detail open" }]));
        await page.locator(".trigger").click();
        const oldest = page.locator('[data-wakeup-id="page-49"]');
        await oldest.locator("summary").click();
        await oldest.getByText("Keep this detail open").waitFor();
        const scroll = await page.locator(".body").evaluate(node => node.scrollTop);
        await page.evaluate(({ first, next }) => {
          window.wakeupFixture.first = first;
          window.wakeupFixture.pages["page-48"] = next;
        }, { first: result([task("newest", { createdAt: "2026-11-16T01:00:00Z" }), ...rows.slice(0, 49)], { nextCursor: "page-48" }), next: result([rows[49]]) });
        await page.clock.runFor(2500);
        await page.locator('[data-wakeup-id="newest"]').waitFor();
        assert.equal(await oldest.count(), 1);
        assert.equal(await oldest.locator("details").getAttribute("open"), "");
        assert.equal(await oldest.getByText("Keep this detail open").count(), 1);
        assert.equal(await page.locator(".body").evaluate(node => node.scrollTop), scroll);
        assert.equal(await page.evaluate(() => window.wakeupFixture.requests.filter(request => request.path.endsWith("/page-49")).length), 1);
      } finally { await page.close(); }
    });
    await t.test("expanded evidence follows list refresh and rows link only to their sessions", async () => {
      const locale = "zh-CN";
      const page = await fixture(browser, bundle, css, { locale, first: result([
        task("facts"), task("self", { sourceSessionId: "target/中文", responseEntryIds: ["self-response"] }),
      ]) });
      try {
        await page.evaluate(detail => {
          window.wakeupFixture.details.facts = detail;
        }, result([task("facts", { message: "Immutable handoff" })]));
        await page.locator(".trigger").click();
        const crossSession = page.locator('[data-wakeup-id="facts"]');
        const sameSession = page.locator('[data-wakeup-id="self"]');
        await sameSession.getByText(wakeupText(locale, "continueInSameSession"), { exact: true }).waitFor();
        assert.equal(await sameSession.getByRole("link").count(), 1);
        assert.equal(await sameSession.getByRole("link", { name: wakeupText(locale, "sameSession"), exact: true }).getAttribute("href"), "?session=target%2F%E4%B8%AD%E6%96%87");
        await crossSession.locator("summary").click();
        await crossSession.getByText("Immutable handoff", { exact: true }).waitFor();
        const detail = crossSession.locator(".detail");
        assert.equal(await detail.getByText(wakeupText(locale, "received"), { exact: true }).count(), 0);
        await page.evaluate(() => Object.assign(window.wakeupFixture.first.items[0], {
          status: "run_settled", receivedAt: "2026-11-16T03:00:00Z", settledAt: "2026-11-16T03:01:00Z",
          updatedAt: "2026-11-16T03:01:00Z", responseEntryIds: ["response-1", "response-2"],
        }));
        await page.clock.runFor(2500);
        await detail.getByText(wakeupText(locale, "received"), { exact: true }).waitFor();
        await detail.getByText(wakeupText(locale, "settled"), { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.wakeupFixture.requests.filter(request => request.path.endsWith("/facts")).length), 1);
        assert.equal(await crossSession.getByRole("link").count(), 2);
        assert.equal(await crossSession.getByRole("link", { name: wakeupText(locale, "source"), exact: true }).getAttribute("href"), "?session=source%20%26%20%3F");
        assert.equal(await crossSession.getByRole("link", { name: wakeupText(locale, "target"), exact: true }).getAttribute("href"), "?session=target%2F%E4%B8%AD%E6%96%87");
      } finally { await page.close(); }
    });
    await t.test("ignores stale refresh replies and keeps global rows when the selected session changes", async () => {
      const page = await fixture(browser, bundle, css);
      try {
        await page.getByRole("button", { name: /Wakeups/ }).waitFor();
        await page.evaluate(() => { window.wakeupFixture.hold = true; window.renderWakeups({ sessionId: "fixture-session", refreshKey: 1 }); });
        await page.locator(".trigger").click();
        await page.waitForFunction(() => window.wakeupFixture.pending.length === 1);
        await page.evaluate(() => {
          window.wakeupFixture.hold = false;
          window.wakeupFixture.first.items[0].summary = "New refresh";
          window.renderWakeups({ sessionId: "fixture-session", refreshKey: 2 });
        });
        await page.waitForFunction(() => window.wakeupFixture.pending[0].signal.aborted);
        await page.getByText("New refresh", { exact: true }).waitFor();
        await page.evaluate(old => window.wakeupFixture.pending[0].resolve(new Response(JSON.stringify(old))), result([task("stale", { summary: "STALE MUST NOT LAND" })]));
        await settle(page);
        assert.equal(await page.getByText("STALE MUST NOT LAND").count(), 0);
        await page.evaluate(() => { window.wakeupFixture.fail = true; });
        await page.clock.runFor(2500);
        await page.getByText(/Could not refresh wakeups/).waitFor();
        assert.equal(await page.getByText("New refresh", { exact: true }).count(), 1);
        await page.evaluate(() => { window.wakeupFixture.hold = true; window.wakeupFixture.fail = false; });
        await page.clock.runFor(2500);
        await page.waitForFunction(() => window.wakeupFixture.pending.length === 2);
        await page.evaluate(() => { window.wakeupFixture.hold = false; window.wakeupFixture.first = { items: [], nextCursor: null, health: { state: "ready", isOwner: true } }; window.renderWakeups({ sessionId: "new-session", refreshKey: 2 }); });
        await page.waitForFunction(() => window.wakeupFixture.pending[1].signal.aborted);
        await page.evaluate(old => window.wakeupFixture.pending[1].resolve(new Response(JSON.stringify(old))), result([task("old-session")]));
        await settle(page);
        assert.equal(await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).count(), 0);
        assert.equal(await page.locator(".trigger").count(), 1);
        await page.locator(".trigger").click();
        await page.getByText("No wakeups.", { exact: true }).waitFor();
        await page.keyboard.press("Escape");
        assert.equal(await page.locator(".trigger").getAttribute("aria-expanded"), "false");
      } finally { await page.close(); }
    });
    await t.test("English and both Chinese locales fit phone/tablet panels and let keyboard focus leave", async () => {
      for (const locale of ["en", "zh-CN", "zh-TW"]) for (const width of [320, 390, 768]) {
        const page = await fixture(browser, bundle, css, { locale, width, first: result([task("long", { summary: "Long <handoff> ".repeat(10), cwd: "/" + "long-project/".repeat(20), armed: false, unsaved: true, status: "pending" })]) });
        try {
          await page.getByRole("button", { name: new RegExp(wakeupText(locale, "title")) }).click();
          await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).waitFor();
          // The region mounts before the asynchronous list. Measure the populated panel.
          await page.locator(".panel").getByText(wakeupText(locale, "unsaved"), { exact: true }).waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${locale}/${width}: page overflow`);
          assert.equal(await page.locator(".body").evaluate(node => node.scrollWidth > node.clientWidth), false, `${locale}/${width}: panel overflow`);
          assert.equal(await page.getByRole("button", { name: wakeupText(locale, "close"), exact: true }).evaluate(node => node === document.activeElement), true);
          await page.keyboard.press("Shift+Tab");
          assert.equal(await page.locator(".panel").evaluate(node => node.contains(document.activeElement)), false);
          await page.getByRole("button", { name: wakeupText(locale, "close"), exact: true }).focus();
          assert.ok((await page.locator(".panel").innerText()).includes(wakeupText(locale, "unsaved")));
          assert.ok((await page.locator(".panel").innerText()).includes(wakeupText(locale, "unarmed")));
          await page.keyboard.press("Escape");
          assert.equal(await page.getByRole("region", { name: /^Wakeups|^唤醒|^喚醒/ }).count(), 0);
        } finally { await page.close(); }
      }
    });
  } finally {
    await browser?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
