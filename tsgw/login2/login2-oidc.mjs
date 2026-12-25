import assert from "node:assert/strict";
import { startPiAccess, waitPiAccessReady } from "./login2-start.mjs";

export async function runRecoveryChecks(browser, base) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const next = "/debug?session=a%26b#events";
  try {
    // Mount the real layout without starting any sessions or dashboard polling.
    await page.goto(`${base}/login2`);
    for (const transport of ["fetch", "xhr", "sse"]) {
      await waitPiAccessReady(page);
      await page.evaluate(({ next, transport }) => {
        history.replaceState(null, "", next);
        const url = "/api/agent/expired/events";
        if (transport === "sse") new EventSource(url);
        else if (transport === "xhr") {
          const request = new XMLHttpRequest();
          request.open("GET", url);
          request.send();
        } else void fetch(new Request(url));
      }, { next, transport });
      await page.waitForURL(url => url.pathname === "/login2" && url.searchParams.get("next") === next);
    }
  } finally {
    await context.close();
  }
}

// Simulate the public provider contract only. No external issuer, account or password needed.
export async function runOidcChecks(browser, base) {
  const context = await browser.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const state = { enabled: true, authenticated: false, passwordEnabled: false, oidcEnabled: true, oidcDisplayName: "Example ID" };
  const next = "/debug?session=a%26b#events";
  const query = new URLSearchParams({ next });
  const posts = [];
  const logins = [];
  await page.route("**/api/web-auth", route => {
    if (route.request().method() !== "GET") posts.push(route.request().method());
    return route.fulfill({ json: state });
  });
  await page.route("**/api/web-auth/oidc?*", route => {
    logins.push([route.request().method(), new URL(route.request().url()).searchParams.get("next")]);
    return route.fulfill({ status: 302, headers: { location: "/login2?error=oidc" } });
  });
  const oidc = page.getByRole("button", { name: /Example ID/ });
  try {
    for (const path of ["/login", "/login2"]) {
      await page.goto(`${base}${path}?${query}`);
      if (path === "/login2") await startPiAccess(page);
      await oidc.waitFor();
      assert.equal(await page.locator("input, button[type=submit]").count(), 0);
      assert.equal(await page.locator('audio[src$="pi-password.mp3"]').count(), 0);
      await oidc.click();
      await page.waitForURL(`${base}/login2?error=oidc`);
      await page.getByRole("alert").filter({ hasText: /登录失败/ }).waitFor();
      await startPiAccess(page);
      await oidc.waitFor();
      assert.ok(await page.locator("#pi-access-error").textContent());
    }
    assert.deepEqual(logins, [["GET", next], ["GET", next]]);
    state.authenticated = true;
    await page.goto(`${base}/login2`);
    await startPiAccess(page);
    await page.locator("[data-pi-existing-session]").waitFor();
    state.authenticated = false;
    await page.locator("button[type=submit]").click();
    await oidc.waitFor();
    assert.equal(await page.locator("input").count(), 0);
    assert.doesNotMatch(await page.locator("#pi-access-error").textContent(), /密码|令牌/);
    state.passwordEnabled = true;
    for (const path of ["/login", "/login2"]) {
      await page.goto(`${base}${path}?next=%2F%2Fevil.example&error=oidc`);
      if (path === "/login2") await startPiAccess(page);
      await page.locator("input[type=password]").waitFor();
      if (path === "/login2") {
        for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 820 }]) {
          await page.setViewportSize(viewport);
          await oidc.scrollIntoViewIfNeeded();
          assert.ok(await oidc.evaluate(button => {
            const action = button.getBoundingClientRect();
            const error = document.querySelector("#pi-access-error").getBoundingClientRect();
            const log = document.querySelector('[role="status"]').getBoundingClientRect();
            return action.bottom <= error.top && (!log.height || log.top > error.bottom);
          }), `OIDC action and error must stay clear of the footer at ${viewport.width}×${viewport.height}`);
        }
      }
      await oidc.click();
      await page.waitForURL(`${base}/login2?error=oidc`);
    }
    assert.deepEqual(logins.slice(2), [["GET", "/"], ["GET", "/"]]);
    assert.deepEqual(posts, []);
  } finally {
    await context.close();
  }
}
