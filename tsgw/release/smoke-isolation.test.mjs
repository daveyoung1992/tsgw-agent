import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSmokeEnvironment } from "./smoke-environment.mjs";

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), "tsgw-smoke-isolation-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("acceptance children have private HOME/agent/npm config and no inherited runtime or credentials", (t) => {
  const directory = fixture(t);
  const env = createSmokeEnvironment(directory, {
    PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    NODE_ENV: "production", NEXT_RUNTIME: "nodejs", PI_WEB: "1", NODE_OPTIONS: "--bad-hook",
    npm_config_registry: "https://private.invalid", npm_config_omit: "dev", NPM_TOKEN: "private",
    HTTPS_PROXY: "https://proxy.invalid", SSH_AUTH_SOCK: "/private/agent", OPENAI_API_KEY: "private",
    PI_CODING_AGENT_DIR: "/private/agent", SENTRY_AUTH_TOKEN: "private", AWS_SECRET_ACCESS_KEY: "private",
  });
  for (const key of ["NODE_ENV", "NEXT_RUNTIME", "PI_WEB", "NODE_OPTIONS", "npm_config_registry", "npm_config_omit",
    "NPM_TOKEN", "HTTPS_PROXY", "SSH_AUTH_SOCK", "OPENAI_API_KEY", "SENTRY_AUTH_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {
    assert.equal(env[key], undefined, key);
  }
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR", "PI_CODING_AGENT_DIR",
    "npm_config_cache", "npm_config_userconfig", "npm_config_globalconfig"]) assert.ok(env[key].startsWith(directory), key);
  assert.equal(readFileSync(env.npm_config_userconfig, "utf8"), "");
  assert.equal(execFileSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], { env, encoding: "utf8" }), env.HOME);
  const config = JSON.parse(execFileSync("npm", ["config", "list", "--json"], { cwd: directory, env, encoding: "utf8" }));
  assert.equal(config.cache, env.npm_config_cache);
  assert.equal(config.userconfig, env.npm_config_userconfig);
  assert.equal(config.globalconfig, env.npm_config_globalconfig);
  assert.equal(JSON.stringify(config["allow-scripts"] ?? []).includes("@opencode/cli"), false);
});
