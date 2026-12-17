import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const workflowText = readFileSync(new URL("../../.github/workflows/tsgw-npm.yml", import.meta.url), "utf8");
const workflow = load(workflowText);
const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

test("preview and stable releases share a build with no CAT or S3 credentials", () => {
  assert.deepEqual(workflow.on, { push: { branches: ["tsgw"], tags: ["v*"] } });
  assert.match(workflow.jobs.build.if, /github\.ref == 'refs\/heads\/tsgw'/);
  assert.match(workflow.jobs.build.if, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.doesNotMatch(workflowText, /CAT_|SENTRY_|AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)|cat-upload|s3:\/\//i);
  assert.equal(workflow.jobs.publish.needs, "build");
  assert.equal(workflow.jobs.publish.environment, "npm");
  assert.equal(workflow.jobs.publish.permissions["id-token"], "write");
});

test("both channels strip generated maps before packing the npm artifact", (t) => {
  const { steps } = workflow.jobs.build;
  const build = steps.findIndex(({ run }) => run === "npm run build");
  const strip = steps.findIndex(({ name }) => name === "Remove source maps before packing");
  const pack = steps.findIndex(({ run }) => run?.startsWith("node tsgw/release/pack.mjs "));
  const smoke = steps.findIndex(({ run }) => run?.startsWith("node tsgw/release/smoke.mjs "));
  assert.ok(build >= 0 && build < strip && strip < pack && pack < smoke);
  assert.equal(steps[strip].if, undefined);

  const root = mkdtempSync(join(tmpdir(), "tsgw-release-maps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".next/static"), { recursive: true });
  for (const file of ["app.js", "app.js.map", "app.css.map"]) writeFileSync(join(root, ".next/static", file), "");
  execFileSync("bash", ["-e", "-c", steps[strip].run], { cwd: root });
  assert.ok(existsSync(join(root, ".next/static/app.js")));
  assert.equal(existsSync(join(root, ".next/static/app.js.map")), false);
  assert.equal(existsSync(join(root, ".next/static/app.css.map")), false);
});

test("legacy CAT build settings leave Next and the Safari webpack loader intact", () => {
  const configUrl = new URL("../../next.config.ts", import.meta.url);
  const probe = `
    import assert from "node:assert/strict";
    import config from ${JSON.stringify(configUrl.href)};
    assert.equal(config.env.NEXT_PUBLIC_APP_VERSION, ${JSON.stringify(manifest.version)});
    assert.equal(config.env._sentryRelease, undefined);
    assert.notEqual(config.productionBrowserSourceMaps, true);
    for (const devtool of [false, "source-map", "eval-source-map"]) {
      const webpack = { devtool, module: { rules: [] }, plugins: [] };
      const out = config.webpack(webpack, { dev: devtool === "eval-source-map", isServer: false });
      assert.equal(out.devtool, devtool);
      assert.deepEqual(out.plugins, []);
      assert.ok(out.module.rules.some(({ test, loader }) =>
        test.test("node_modules/mdast-util-gfm-autolink-literal/lib/index.js") &&
        loader.endsWith("gfm-autolink-email-loader.cjs")));
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-"], {
    input: probe,
    env: { ...process.env, CAT_DEFER_UPLOAD: "1", SENTRY_RELEASE: "legacy-release", SENTRY_AUTH_TOKEN: "fixture" },
    timeout: 10_000,
  });
});
