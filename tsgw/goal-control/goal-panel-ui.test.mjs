import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const sessionId = "goal fixture & session";
const initial = {
  id: "goal-1", revision: 1, status: "active", objective: "Implement the goal panel and verify its behavior",
  reason: "", progress: "Verify the responsive layout", result: "", elapsedMs: 83_000,
  items: [
    { id: "first", title: "Connect the goal data", done: true, percent: 100 },
    { id: "second", title: "Validate the interactions", done: false, percent: 42.5 },
    { id: "third", title: "Collect evidence", done: false, percent: null },
  ],
  percent: 42.5, inputTokens: 142_300, outputTokens: 42_300, children: 2,
};

// Compile the actual UI, I18n provider and client hook into a disposable browser
// bundle. No Next build, development server, session directory or real API.
async function bundleFixture(directory) {
  const loader = path.join(directory, "loader.cjs");
  const entry = path.join(directory, "entry.js");
  await writeFile(loader, `const ts = require(${JSON.stringify(require.resolve("typescript"))});
    module.exports = function(source) {
      if (this.resourcePath.endsWith('.css')) return 'export default new Proxy({}, {get: (_, key) => String(key)})';
      return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    };`);
  await writeFile(entry, `import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { I18nProvider } from ${JSON.stringify(path.join(root, "hooks/useI18n.tsx"))};
    import { GoalPanel } from ${JSON.stringify(path.join(root, "tsgw/goal-control/GoalPanel.tsx"))};
    import { receiveGoalPanel } from ${JSON.stringify(path.join(root, "tsgw/goal-control/useGoalPanel.ts"))};
    const root = createRoot(document.getElementById('root'));
    const streams = new Map();
    window.goalFixture.sample = (sessionId, goal) => {
      if (!streams.has(sessionId)) streams.set(sessionId, {});
      receiveGoalPanel(sessionId, streams.get(sessionId), { type: 'goal_panel', binding: 'fixture-binding', goal });
    };
    window.goalFixture.deliver = goalId => { window.goalFixture.deliveredGoalId = goalId; };
    window.goalFixture.select = sessionId => root.render(React.createElement(I18nProvider, null,
      React.createElement(GoalPanel, { sessionId, key: sessionId, deliveredGoalId: window.goalFixture.deliveredGoalId })));`);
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

async function fixture(browser, bundle, css, { width = 1280, locale = "en", dark = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width <= 640 });
  const errors = [];
  const outgoing = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => { outgoing.push(route.request().url()); return route.abort(); });
  await page.clock.install();
  await page.setContent(`<style>${css}\n*{box-sizing:border-box} body{margin:0;font:14px Arial,sans-serif;background:var(--bg);color:var(--text)} #chat{padding:0 16px;width:100%;max-width:852px;margin:auto} #composer{width:100%;height:70px;font:inherit}</style><main id="chat"><div id="root"></div><textarea id="composer" aria-label="Composer"></textarea></main>`);
  await page.evaluate(({ locale, dark }) => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.classList.toggle("dark", dark);
    Object.defineProperty(window, "localStorage", { value: { getItem: () => locale, setItem() {} }, configurable: true });
    const fixture = window.goalFixture = { calls: [], pending: [] };
    window.fetch = (url, options) => {
      if (!String(url).startsWith("/api/agent/") || options?.method !== "POST") throw new Error("Unexpected request");
      fixture.calls.push({ url, command: JSON.parse(options.body) });
      return new Promise(resolve => fixture.pending.push(resolve));
    };
    fixture.respond = (status, error) => fixture.pending.shift()(new Response(JSON.stringify(error ? { error } : { success: true, data: null }), {
      status, headers: { "Content-Type": "application/json" },
    }));
  }, { locale, dark });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(id => window.goalFixture.select(id), sessionId);
  return { page, errors, outgoing };
}

const sample = (page, goal, id = sessionId) => page.evaluate(({ goal, id }) => window.goalFixture.sample(id, goal), { goal, id });
const respond = (page, status = 200, error) => page.evaluate(({ status, error }) => window.goalFixture.respond(status, error), { status, error });
const calls = page => page.evaluate(() => window.goalFixture.calls);
const seconds = text => text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
const timerText = page => page.getByRole("timer").textContent();

async function checkCommand(page, verb, revision, objective) {
  await page.waitForFunction(() => window.goalFixture.pending.length === 1);
  const command = { type: "goal_action", binding: "fixture-binding", id: initial.id, revision, verb };
  if (objective !== undefined) command.objective = objective;
  assert.deepEqual((await calls(page)).at(-1), { url: `/api/agent/${encodeURIComponent(sessionId)}`, command });
}

async function checkFits(page) {
  const boxes = await page.evaluate(() => {
    const panel = document.querySelector(".panel");
    const outer = panel.getBoundingClientRect();
    const composer = document.querySelector("#composer").getBoundingClientRect();
    return {
      aligned: Math.abs(outer.left - composer.left) < 1 && Math.abs(outer.right - composer.right) < 1,
      withinViewport: outer.left >= 0 && outer.right <= innerWidth,
      noOverflow: panel.scrollWidth <= panel.clientWidth && [...panel.querySelectorAll(".header,.summary,.details")].every(el => el.scrollWidth <= el.clientWidth + 1),
      controlsFit: [...panel.querySelectorAll(".action,.toggle")].every(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= outer.left && rect.right <= outer.right;
      }),
    };
  });
  assert.deepEqual(boxes, { aligned: true, withinViewport: true, noOverflow: true, controlsFit: true });
}

test("Goal panel browser interactions with isolated snapshots and command responses", { timeout: 90_000 }, async t => {
  let browser;
  try {
    browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
  } catch (error) {
    if (/executable doesn't exist|distribution .* is not found/i.test(String(error))) {
      t.skip("Playwright Chromium or installed Chrome is required");
      return;
    }
    throw error;
  }
  const directory = await mkdtemp(path.join(tmpdir(), "goal-panel-ui-"));
  try {
    const bundle = await bundleFixture(directory);
    const globals = await readFile(path.join(root, "app/globals.css"), "utf8");
    const themes = globals.slice(globals.indexOf(":root,\n[data-theme=\"light\"]"), globals.indexOf('[data-theme="mist"]'));
    const css = themes + await readFile(new URL("./GoalPanel.module.css", import.meta.url), "utf8");

    await t.test("desktop: fixed summary, live clock, details, all actions, errors and completion", async () => {
      const { page, errors, outgoing } = await fixture(browser, bundle, css);
      try {
        const panel = page.getByRole("region", { name: "Goal", exact: true });
        assert.equal(await panel.count(), 0);
        await sample(page, initial);
        await panel.waitFor();
        assert.equal(await panel.locator(".details").isVisible(), false);
        const collapsedHeight = (await panel.boundingBox()).height;
        assert.equal(await panel.getByRole("progressbar", { name: "Overall progress" }).getAttribute("aria-valuenow"), "42.5");
        const before = seconds(await timerText(page));
        await page.clock.fastForward(2_500);
        const after = seconds(await timerText(page));
        assert.ok(after >= before + 2, `active timer advanced from ${before} to ${after}`);
        assert.equal((await panel.boundingBox()).height, collapsedHeight);
        await checkFits(page);

        await panel.getByRole("button", { name: "Expand goal details" }).click();
        await panel.getByText(initial.progress, { exact: true }).waitFor();
        assert.equal(await panel.getByRole("progressbar", { name: "Validate the interactions" }).getAttribute("aria-valuenow"), "42.5");
        assert.equal(await panel.getByRole("progressbar", { name: "Collect evidence" }).getAttribute("aria-valuenow"), null);
        await panel.getByText("1/3 Done").waitFor();
        for (const value of ["142,300", "42,300", "2"]) await panel.getByText(value, { exact: true }).waitFor();
        await panel.getByRole("button", { name: "Collapse goal details" }).press("Space");
        assert.equal((await panel.boundingBox()).height, collapsedHeight);

        await panel.getByRole("button", { name: "Pause goal" }).click();
        await checkCommand(page, "pause", 1);
        for (const button of ["Pause goal", "Edit goal", "Clear goal"]) assert.ok(await panel.getByRole("button", { name: button }).isDisabled());
        const paused = { ...initial, revision: 2, status: "paused", reason: "Waiting for an explicit review", elapsedMs: 86_000 };
        await sample(page, paused);
        await respond(page);
        await panel.getByRole("button", { name: "Resume goal" }).waitFor();
        await panel.getByText(paused.reason, { exact: true }).filter({ visible: true }).waitFor();
        assert.equal((await panel.boundingBox()).height, collapsedHeight);
        assert.equal(await timerText(page), "00:01:26");
        await page.clock.fastForward(8_000);
        assert.equal(await timerText(page), "00:01:26");

        await panel.getByRole("button", { name: "Resume goal" }).click();
        await checkCommand(page, "resume", 2);
        await respond(page, 409, "Review is still required");
        await panel.getByRole("alert").getByText("Review is still required").waitFor();
        await panel.getByRole("button", { name: "Resume goal" }).click();
        await checkCommand(page, "resume", 2);
        await sample(page, { ...initial, revision: 3, elapsedMs: 86_000 });
        await respond(page);
        await panel.getByRole("button", { name: "Pause goal" }).waitFor();
        assert.equal(await panel.getByRole("alert").count(), 0);
        await page.clock.fastForward(2_000);
        assert.ok(seconds(await timerText(page)) >= 88);

        await panel.getByRole("button", { name: "Edit goal" }).click();
        const editor = panel.getByRole("textbox", { name: "Objective" });
        await editor.waitFor();
        assert.equal(await editor.inputValue(), initial.objective);
        await editor.fill("   ");
        assert.ok(await panel.getByRole("button", { name: "Save" }).isDisabled());
        await panel.getByRole("button", { name: "Cancel" }).click();
        assert.equal((await calls(page)).length, 3);
        await panel.getByRole("button", { name: "Edit goal" }).click();
        const revised = "Verify the final report\nInclude the mobile checks";
        await editor.fill(` ${revised} `);
        await panel.getByRole("button", { name: "Save" }).click();
        await checkCommand(page, "update", 3, revised);
        await respond(page, 409, "Revision conflict");
        await panel.getByRole("alert").getByText("Revision conflict").waitFor();
        assert.equal(await editor.inputValue(), ` ${revised} `);
        await panel.getByRole("button", { name: "Save" }).click();
        await checkCommand(page, "update", 3, revised);
        await sample(page, { ...paused, revision: 4, objective: revised });
        await respond(page);
        await editor.waitFor({ state: "detached" });
        await panel.getByRole("button", { name: "Collapse goal details" }).click();

        const completed = { ...initial, revision: 5, objective: revised, status: "complete", percent: 100, result: "All checks passed.\nEvidence: <script>literal text</script>", elapsedMs: 101_000 };
        await sample(page, completed);
        await panel.getByRole("button", { name: "View goal result" }).waitFor();
        assert.equal(await panel.getByRole("button", { name: "Pause goal" }).count(), 0);
        assert.equal(await panel.getByRole("button", { name: "Resume goal" }).count(), 0);
        assert.equal(await panel.getByRole("button", { name: "Edit goal" }).count(), 0);
        assert.equal((await panel.boundingBox()).height, collapsedHeight);
        assert.equal(await timerText(page), "00:01:41");
        await page.clock.fastForward(5_000);
        assert.equal(await timerText(page), "00:01:41");
        await panel.getByRole("button", { name: "View goal result" }).click();
        await panel.getByText(completed.result, { exact: true }).waitFor();
        assert.equal(await panel.locator("script").count(), 0);

        page.once("dialog", dialog => dialog.dismiss());
        await panel.getByRole("button", { name: "Clear goal" }).click();
        assert.equal((await calls(page)).length, 5);
        page.once("dialog", dialog => dialog.accept());
        await panel.getByRole("button", { name: "Clear goal" }).click();
        await checkCommand(page, "clear", 5);
        await sample(page, null);
        await respond(page);
        await panel.waitFor({ state: "detached" });
        assert.equal(await page.locator("#composer").inputValue(), "");
        assert.deepEqual(errors, []);
        assert.deepEqual(outgoing, []);

        await sample(page, completed);
        await page.evaluate(goalId => window.goalFixture.deliver(goalId), completed.id);
        await page.evaluate(id => window.goalFixture.select(id), sessionId);
        await panel.waitFor({ state: "detached" });
      } finally {
        await page.close();
      }
    });

    for (const [width, locale, dark] of [[320, "en", true], [375, "zh-CN", true], [375, "zh-TW", false]]) {
      await t.test(`${width}px ${locale} ${dark ? "dark" : "light"}: long text, localized controls and session changes`, async () => {
        const { page, errors, outgoing } = await fixture(browser, bundle, css, { width, locale, dark });
        try {
          const labels = locale === "en" ? { goal: "Goal", resume: "Resume goal", edit: "Edit goal", clear: "Clear goal", expand: "Expand goal details", overall: "Overall progress", reason: "Reason" }
            : locale === "zh-CN" ? { goal: "目标", resume: "恢复目标", edit: "编辑目标", clear: "清除目标", expand: "展开目标详情", overall: "总进度", reason: "原因" }
              : { goal: "目標", resume: "恢復目標", edit: "編輯目標", clear: "清除目標", expand: "展開目標詳情", overall: "總進度", reason: "原因" };
          const long = { ...initial, status: "budget_limited", objective: "超长目标".repeat(100), reason: "Budget reached — " + "waiting for review ".repeat(50), elapsedMs: 3_600_000, percent: null, inputTokens: null, outputTokens: 0, children: 0 };
          await sample(page, long);
          const panel = page.getByRole("region", { name: labels.goal, exact: true });
          await panel.waitFor();
          const height = (await panel.boundingBox()).height;
          assert.equal(height, 90, "two 44px rows and the card border");
          await checkFits(page);
          assert.equal(await panel.getByRole("progressbar", { name: labels.overall }).getAttribute("aria-valuenow"), null);
          assert.equal(await panel.getByRole("button", { name: labels.expand }).getAttribute("title"), long.reason);
          assert.equal(await panel.locator(".reason").textContent(), long.reason);
          for (const name of [labels.resume, labels.edit, labels.clear]) {
            const box = await panel.getByRole("button", { name }).boundingBox();
            assert.ok(box.width >= 44 && box.height >= 44, `${name} is a 44px touch target`);
          }
          const colors = await panel.evaluate(el => ({ background: getComputedStyle(el).backgroundColor, text: getComputedStyle(el).color }));
          assert.deepEqual(colors, dark ? { background: "rgb(26, 26, 26)", text: "rgb(232, 232, 232)" } : { background: "rgb(255, 255, 255)", text: "rgb(26, 26, 26)" });
          await panel.getByRole("button", { name: labels.expand }).tap();
          await panel.getByText(labels.reason, { exact: true }).waitFor();
          await checkFits(page);
          const details = await panel.locator(".details").evaluate(el => ({ height: el.clientHeight, scroll: el.scrollHeight }));
          assert.ok(details.scroll > details.height && details.height <= 260, "expanded content scrolls within a bounded panel");
          assert.deepEqual(await panel.locator(".metrics dd").allTextContents(), ["—", "0", "0"]);
          await panel.getByRole("button", { name: labels.resume }).tap();
          await checkCommand(page, "resume", 1);
          await sample(page, { ...long, revision: 2 });
          await respond(page, 409, "Budget renewal required");
          await panel.getByRole("alert").getByText("Budget renewal required").waitFor();
          await page.evaluate(() => window.goalFixture.select("other-session"));
          await panel.waitFor({ state: "detached" });
          await sample(page, { ...initial, id: "other-goal", status: "blocked", reason: "Waiting for access" }, "other-session");
          await panel.waitFor();
          assert.equal((await panel.boundingBox()).height, height);
          assert.equal(await panel.locator(".details").isVisible(), false);
          assert.equal(await panel.locator(".reason").textContent(), "Waiting for access");
          assert.equal(await panel.getByRole("alert").count(), 0);
          assert.equal((await calls(page)).length, 1);
          assert.deepEqual(errors, []);
          assert.deepEqual(outgoing, []);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});
