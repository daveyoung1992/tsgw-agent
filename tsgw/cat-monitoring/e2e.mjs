import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

assert.ok(process.env.E2E_BASE_URL, "Set E2E_BASE_URL to an existing local test server");
const base = new URL(process.env.E2E_BASE_URL);
const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const telemetry = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/cat-config" || url.hostname === "cat.tossp.com" || /\/envelope\/?$/.test(url.pathname)) {
      telemetry.push(url.href);
      return route.abort();
    }
    return url.origin === base.origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const response = await page.goto(new URL("/login", base).href);
  assert.ok(response?.ok(), "Login page responds successfully");
  const errorSeen = page.waitForEvent("pageerror", {
    predicate: (error) => error.message === "local browser telemetry probe",
  });
  await page.evaluate(() => {
    setTimeout(() => { throw new Error("local browser telemetry probe"); }, 0);
  });
  await errorSeen;
  await delay(1000);
  assert.deepEqual(telemetry, []);
  console.log("Browser exception observed locally with zero CAT config or envelope requests");
} finally {
  await browser.close();
}
