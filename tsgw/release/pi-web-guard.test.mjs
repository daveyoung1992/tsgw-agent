import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { load } from 'js-yaml';
import { checkArchive, guard } from './pi-web-guard.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const bridge = 'pi-web.goal-control.v1';
const pkg = '@youngwawapro/tsgw-agent';
const repo = 'daveyoung1992/tsgw-agent';
const version = '0.1.0-dev.2.1.g0123456789ab';

const workspace = '/home/runner/work/tsgw-agent/tsgw-agent';
function sample(t, buildDir = workspace, { repoRoot = buildDir, loader = buildDir + '/loader.cjs', mismatch = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-npm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'package'));
  mkdirSync(join(dir, 'pkg'));
  const filename = 'youngwawapro-tsgw-agent-' + version + '.tgz';
  const manifest = {
    name: pkg, version, license: 'MIT', dependencies: {},
    repository: { url: 'git+https://github.com/' + repo + '.git' },
    bin: { 'tsgw-agent': 'bin/pi-web.js' },
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
  };
  writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'package', 'server.js'), bridge);
  mkdirSync(join(dir, 'package', '.next'));
  const info = JSON.stringify({ appDir: buildDir, config: { repoRoot, outputFileTracingRoot: buildDir,
    turbopack: { root: buildDir, rules: { '*.js': { loaders: [{ loader }] } } } } });
  writeFileSync(join(dir, 'package', '.next', 'required-server-files.json'), info);
  writeFileSync(join(dir, 'package', '.next', 'required-server-files.js'),
    'self.__SERVER_FILES_MANIFEST=' + (mismatch ? '{}' : info));
  const path = join(dir, 'pkg', filename);
  execFileSync('tar', ['-czf', path, 'package'], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(join(dir, 'pkg', 'SHA256SUMS'), digest + '  ' + filename + '\n');
  writeFileSync(join(dir, 'pkg', 'release.json'), JSON.stringify({ filename, tag: 'next', version }));
  return {
    RUNNER_TEMP: dir, VERSION: version, EXPECTED_DIGEST: digest, GITHUB_REPOSITORY: repo,
    GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_WORKSPACE: workspace,
    GITHUB_REF: 'refs/heads/tsgw', GITHUB_SHA: '0123456789ab' + '0'.repeat(28),
    GITHUB_RUN_NUMBER: '2', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_dispatch',
  };
}

const noNetwork = () => assert.fail('unexpected registry request');
function registry(status, doc) {
  return async (url) => {
    assert.equal(url, 'https://registry.npmjs.org/' + pkg.replace('/', '%2f'));
    return { status, json: () => doc };
  };
}

test('scoped release inspects the archive before smoke and uses only its reviewed digest', () => {
  const raw = read('../../.github/workflows/pi-web-npm.yml');
  const wf = load(raw);
  assert.equal(wf.on.workflow_dispatch.inputs.mode.default, 'check');
  assert.doesNotMatch(raw, /CAT_|SENTRY_|AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)|cat-upload|s3:\/\//i);
  assert.doesNotMatch(JSON.stringify(wf.jobs.build), /secrets\.|id-token/);
  const chain = ['npm run build', "-name '*.map' -delete", 'release/pack.mjs', 'pi-web-guard.mjs check',
    'release/smoke.mjs', 'sha256sum', 'actions/upload-artifact'];
  let pos = -1;
  for (const start of chain) {
    assert.ok(raw.indexOf(start) > pos, start);
    pos = raw.indexOf(start);
  }
  const mark = "contains(github.event.head_commit.message, '[npm-check]')";
  const request = "(github.event_name == 'push' && !github.event.forced && github.event.head_commit.message == 'release: publish scoped Web preview [npm-next]')";
  for (const job of [wf.jobs.build, wf.jobs.release]) {
    assert.ok(job.if.includes(request));
    assert.ok(job.if.includes('github.triggering_actor == github.repository_owner'));
    assert.ok(job.if.includes("github.ref == 'refs/heads/tsgw'"));
  }
  assert.ok(wf.jobs.build.if.includes(mark));
  assert.ok(wf.jobs.release.if.includes('!' + mark));
  assert.ok(wf.jobs.build.if.includes('github.actor == github.repository_owner'));
  assert.equal(wf.jobs.release.environment, 'npm');
  assert.equal(wf.jobs.release.permissions['id-token'], 'write');
  assert.equal(wf.jobs.release.env.EXPECTED_DIGEST, '${{ needs.build.outputs.digest }}');
  for (const job of Object.values(wf.jobs)) for (const step of job.steps) {
    if (step.uses) assert.match(step.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
    if (step.run && process.platform !== 'win32') execFileSync('bash', ['-n'], { input: step.run });
    if (JSON.stringify(step).includes('secrets.')) {
      assert.match(step.if, /inputs.mode == 'stage'/);
      assert.match(step.run, /npm stage publish/);
    }
  }
  const patch = read('pi-web-npm.patch');
  assert.doesNotMatch(patch, /cat-monitoring|cat-config|sentry|cat\.tossp\.com/i);
  assert.deepEqual([...patch.matchAll(/^--- a\/(.+)$/gm)].map(([, name]) => name).sort(), [
    'README.md', 'package-lock.json', 'package.json', 'tsgw/release/pack.mjs',
    'tsgw/release/smoke.mjs', 'tsgw/release/version.mjs',
  ]);
});

test('scoped package blocks dormant telemetry, a retired route, private paths and missing controls', () => {
  for (const value of ['dsn:"",tunnel:"https://cat.tossp.com/e"', '/api/cat-config', 'tsgw.agent_tracing',
    '/Users/' + 'fixture/Code', 'SENTRY_AUTH_TOKEN', 'package/tsgw/cat-monitoring/next-config.mjs']) {
    assert.throws(() => checkArchive(gzipSync(bridge + value)), /Refusing archive/);
  }
  assert.throws(() => checkArchive(gzipSync('unrelated build')), /Goal bridge/);
  const manifest = JSON.parse(read('../../package.json'));
  assert.ok(manifest.devDependencies['@sentry/nextjs']);
  assert.equal(manifest.dependencies['@sentry/nextjs'], undefined);
  const lock = JSON.parse(read('../../package-lock.json'));
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name.includes('node_modules/@sentry/')) assert.equal(entry.dev, true, name);
  }
});

test('staging accepts only the original CI archive, correct identity and confirmed absence', async (t) => {
  const env = sample(t);
  assert.equal((await guard('check', env, noNetwork)).digest, env.EXPECTED_DIGEST);
  await guard('stage', env, registry(404));
  for (const status of [200, 403, 429, 503]) await assert.rejects(guard('stage', env, registry(status)), /Only initialize/);
  for (const change of [{ GITHUB_REPOSITORY: 'other/fixture' }, { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_SHA: 'a'.repeat(40) }, { GITHUB_RUN_ATTEMPT: '2' }, { EXPECTED_DIGEST: '0'.repeat(64) },
    { GITHUB_EVENT_NAME: 'push' }]) {
    await assert.rejects(guard('stage', { ...env, ...change }, noNetwork), { code: 'ERR_ASSERTION' });
  }
});

test('the local check cannot promote local build roots to staging or trusted publishing', async (t) => {
  const local = sample(t, '/tmp/local-build');
  await guard('check', { ...local, GITHUB_ACTIONS: undefined }, noNetwork);
  for (const mode of ['check', 'stage', 'publish', 'verify']) {
    await assert.rejects(guard(mode, local, noNetwork), /unexpected build directory/);
  }
  const env = sample(t);
  for (const change of [{ GITHUB_ACTIONS: undefined }, { RUNNER_ENVIRONMENT: 'self-hosted' }, { GITHUB_WORKSPACE: '/tmp/other' }]) {
    await assert.rejects(guard('stage', { ...env, ...change }, noNetwork), /hosted clean checkout/);
  }
});

test('both Next manifests, repository root and loader paths must describe the same hosted build', async (t) => {
  for (const change of [{ repoRoot: '/tmp/checkout' }, { mismatch: true }, { loader: '/tmp/loader.cjs' },
    { loader: workspace + '-other/loader.cjs' }, { loader: workspace + '/../loader.cjs' }]) {
    await assert.rejects(guard('stage', sample(t, workspace, change), noNetwork), /build directory|manifests disagree|loader path/);
  }
});

test('only the initial attempt can publish and lost publish responses still allow read-only verification', () => {
  const { jobs: { release, verify } } = load(read('../../.github/workflows/pi-web-npm.yml'));
  assert.match(release.if, /github\.run_attempt == '1' &&/);
  assert.equal(release.outputs.publish_attempted, '${{ steps.publish.outputs.attempted }}');
  const publish = release.steps.find(step => step.id === 'publish');
  assert.equal(publish.if, "env.MODE == 'publish'");
  assert.ok(publish.run.includes(`echo 'attempted=true' >> "$GITHUB_OUTPUT"`));
  assert.ok(publish.run.indexOf('attempted=true') < publish.run.indexOf('npm publish'));
  assert.match(publish.run, /npm publish .* --tag next /);
  assert.doesNotMatch(publish.run, /npm stage publish|secrets\./);
  assert.ok(!release.steps.some(step => step.run?.includes('pi-web-guard.mjs verify')));
  assert.deepEqual(verify.needs, ['build', 'release']);
  assert.equal(verify.if, "${{ !cancelled() && needs.release.outputs.publish_attempted == 'true' }}");
  assert.deepEqual(verify.permissions, { contents: 'read' });
  assert.equal(verify.environment, undefined);
  assert.equal(verify.env.VERSION, release.env.VERSION);
  assert.equal(verify.env.EXPECTED_DIGEST, release.env.EXPECTED_DIGEST);
  const download = job => job.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.deepEqual(download(verify), download(release));
  assert.deepEqual(verify.steps.filter(step => step.run).map(step => step.run), ['node tsgw/release/pi-web-guard.mjs verify']);
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|id-token|_TOKEN|npm publish/);
});

test('read-only retries cover a 372 second processing delay, including a rerun of just verify', async t => {
  const env = { ...sample(t), GITHUB_RUN_ATTEMPT: '2' };
  const original = await guard('check', { ...env, GITHUB_RUN_ATTEMPT: '1' }, noNetwork);
  const old = '0.1.0-dev.1.1.g1234567890ab';
  let elapsed = 0;
  const fetchRegistry = async (url, options) => {
    assert.equal(options.method, 'GET');
    const tag = elapsed < 372_000 ? old : version;
    const versions = { [old]: {} };
    if (elapsed >= 360_000) versions[version] = { dist: { integrity: original.integrity } };
    return registry(200, { name: pkg, maintainers: [{ name: 'youngwawapro' }], 'dist-tags': { next: tag }, versions })(url);
  };
  const result = await guard('verify', env, fetchRegistry, async ms => { elapsed += ms; });
  assert.equal(elapsed, 390_000);
  assert.equal(result.digest, original.digest);
  const changed = { ...env, VERSION: version.replace('.2.1.g', '.2.2.g') };
  for (const mode of ['stage', 'publish', 'verify']) {
    await assert.rejects(guard(mode, changed, noNetwork), { code: 'ERR_ASSERTION' });
  }
  await assert.rejects(guard('verify', { ...env, EXPECTED_DIGEST: 'f'.repeat(64) }, noNetwork), { code: 'ERR_ASSERTION' });
});

test('verify tolerates transient reads but never ignores an integrity mismatch or a newer channel', async t => {
  const env = sample(t);
  const { integrity } = await guard('check', env, noNetwork);
  const doc = (next, versions) => ({ name: pkg, maintainers: [{ name: 'youngwawapro' }], 'dist-tags': { next }, versions });
  const retry = [new TypeError('fetch failed'), new DOMException('timeout', 'TimeoutError'), 404, 429, 503];
  let waits = 0;
  await guard('verify', env, async url => {
    const event = retry.shift();
    if (event instanceof Error) throw event;
    if (event) return registry(event)(url);
    if (waits === 5) return registry(200, doc(version, {}))(url);
    if (waits === 6) return registry(200, { ...doc(version, {}), 'dist-tags': undefined })(url);
    return registry(200, doc(version, { [version]: { dist: { integrity } } }))(url);
  }, async () => { waits++; });
  assert.equal(waits, 7);
  const mustNotWait = () => assert.fail('unsafe or unnecessary retry');
  const wrong = doc('0.1.0-dev.1.1.g1234567890ab', { [version]: { dist: { integrity: 'wrong' } } });
  await assert.rejects(guard('verify', env, registry(200, wrong), mustNotWait), /integrity differs/);
  await assert.rejects(guard('verify', env, registry(200, doc('0.1.0-dev.8.1.g1234567890ab', {})), mustNotWait), /already moved/);
  await assert.rejects(guard('verify', env, registry(403), mustNotWait), /Cannot verify/);
  await assert.rejects(guard('publish', env, registry(503), mustNotWait), /Cannot verify/);
});

test('verification timeout stays bounded and never changes the package', async t => {
  let polls = 0, waited = 0;
  await assert.rejects(guard('verify', sample(t), async (url, opts) => {
    assert.equal(opts.method, 'GET');
    polls++;
    return registry(404)(url);
  }, async ms => { waited += ms; }), /unconfirmed.*only the verify job/);
  assert.equal(polls, 41);
  assert.equal(waited, 20 * 60 * 1000);
});

test('trusted publishing needs a prior approved preview and validates registry integrity', async (t) => {
  const env = sample(t);
  const { integrity } = await guard('check', env, noNetwork);
  const doc = (tag) => ({ name: pkg, maintainers: [{ name: 'youngwawapro' }],
    'dist-tags': { next: tag }, versions: { [tag]: { dist: { integrity } } } });
  const prev = doc('0.1.0-dev.1.2.g1234567890ab');
  await guard('publish', env, registry(200, prev));
  for (const record of [doc(version), doc('0.0.0-stage'), doc('0.1.0-dev.3.1.g1234567890ab'),
    { ...prev, maintainers: [] }, { ...prev, 'dist-tags': {} }]) {
    await assert.rejects(guard('publish', env, registry(200, record)), { code: 'ERR_ASSERTION' });
  }
  await guard('verify', env, registry(200, doc(version)));
  const mismatch = doc(version);
  mismatch.versions[version].dist.integrity = 'mismatch';
  await assert.rejects(guard('verify', env, registry(200, mismatch)), /integrity differs/);
});
