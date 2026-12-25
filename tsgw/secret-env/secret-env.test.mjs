import assert from "node:assert/strict";
import test from "node:test";
import { withoutPrivateWebEnv } from "./index.ts";

const names = ["PI_WEB_PASSWORD", "PI_WEB_SESSION_SECRET", "PI_WEB_OIDC_CLIENT_SECRET", "PI_WEB_HEALTH_SOCKET"];

test("helper processes inherit ordinary settings without changing the host environment", () => {
  const ordinary = { PATH: "/usr/bin", PI_WEB_OIDC_CLIENT_ID: "public-id", PI_WEB_SESSION_SECRET_HINT: "hint", PORT: "30141" };
  const base = Object.freeze({ ...ordinary, ...Object.fromEntries(names.map((name) => [name, "fixture"])) });
  assert.deepEqual(withoutPrivateWebEnv(base, "linux"), ordinary);
  assert.deepEqual(withoutPrivateWebEnv(base, "win32"), ordinary);
});

test("only Windows folds environment key casing", () => {
  const base = Object.fromEntries(names.map((name) => [name.toLowerCase(), "fixture"]));
  assert.deepEqual(withoutPrivateWebEnv(base, "linux"), base);
  assert.deepEqual(withoutPrivateWebEnv(base, "win32"), {});
});
