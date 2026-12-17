// Release job uses only Node built-ins. Never load code from the downloaded artifact.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const name = '@youngwawapro/tsgw-agent';
const repo = 'daveyoung1992/tsgw-agent';
const registry = 'https://registry.npmjs.org/';
const url = registry + name.replace('/', '%2f');
const channel = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.([1-9]\d*)\.([1-9]\d*)\.g[a-f0-9]{12}$/;

function checkIdentity(e) {
  const metadata = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const baseline = (path) => JSON.parse(execFileSync('git', ['show', 'HEAD:' + path], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  const pkg = metadata('package.json');
  const before = baseline('package.json');
  assert.equal(e.GITHUB_REPOSITORY, repo);
  assert.equal(e.GITHUB_REF, 'refs/heads/tsgw');
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, [before.version + '-dev', e.GITHUB_RUN_NUMBER, e.GITHUB_RUN_ATTEMPT, 'g' + e.GITHUB_SHA.slice(0, 12)].join('.'));
  assert.equal(pkg.repository.url, 'git+https://github.com/' + repo + '.git');
  assert.equal(pkg.homepage, 'https://github.com/' + repo + '#readme');
  assert.equal(pkg.bugs.url, 'https://github.com/' + repo + '/issues');
  const version = pkg.version;
  for (const k of ['name', 'version', 'description', 'repository', 'homepage', 'bugs']) {
    delete pkg[k];
    delete before[k];
  }
  assert.deepEqual(pkg, before);
  const lock = baseline('package-lock.json');
  for (const root of [lock, lock.packages['']]) Object.assign(root, { name, version });
  assert.deepEqual(metadata('package-lock.json'), lock);
}

// Scan tar headers and contents before running an installed copy or granting a release.
// Preserve the exact compressed bytes for the digest. Report only the category on a hit.
export function checkArchive(bytes) {
  const raw = gunzipSync(bytes, { maxOutputLength: 192 * 1024 * 1024 }).toString('latin1');
  const checks = [
    ['upstream telemetry', /cat\.tossp\.com|1\.13\.102\.6\b|tsgw\.agent_tracing|SENTRY_AUTH_TOKEN|tsgw\/cat-monitoring\//i],
    ['retired configuration route', /\/api\/cat-config\b/i],
    ['local profile path', /\/Users\/[^/\s"'<>]+\/|[A-Za-z]:\\+Users\\+[^\\\s"'<>]+\\+|\/home\/[^/\s"'<>]+\/(?:\.config|\.local|\.ssh|Works|Services)\//],
    ['private key or access token', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:github_pat_|npm_|gh[pousr]_)[a-zA-Z0-9_-]{30,}/],
  ];
  for (const [category, pattern] of checks) {
    if (pattern.test(raw)) throw new Error('Refusing archive containing ' + category);
  }
  assert.ok(raw.includes('pi-web.goal-control.v1'), 'Goal bridge missing from the packed build');
}

// Next retains the build root in server manifests and client-reference identifiers.
// Never rewrite the identifiers or publish a tarball from a developer checkout.
function checkBuildLocation(tarball, e) {
  const expected = '/home/runner/work/tsgw-agent/tsgw-agent';
  if (e.GITHUB_ACTIONS !== 'true' || e.RUNNER_ENVIRONMENT !== 'github-hosted' || e.GITHUB_WORKSPACE !== expected) {
    throw new Error('Publishing requires the hosted clean checkout');
  }
  const manifest = (suffix) => execFileSync('tar', ['-xzOf', tarball, 'package/.next/required-server-files.' + suffix], { encoding: 'utf8' });
  const json = manifest('json');
  if (manifest('js') !== 'self.__SERVER_FILES_MANIFEST=' + json) {
    throw new Error('Next server manifests disagree');
  }
  const { appDir, config } = JSON.parse(json);
  const roots = [appDir, config?.repoRoot, config?.outputFileTracingRoot, config?.turbopack?.root];
  if (roots.some((dir) => dir !== expected)) {
    throw new Error('Refusing an archive with an unexpected build directory');
  }
  // Check path-bearing loader rules, including nested rules and object-form loaders.
  function checkRule(field) {
    if (typeof field === 'string') {
      if ((field.startsWith('/') && !field.startsWith(expected + '/')) ||
          field.includes('\\') || field.split('/').includes('..')) {
        throw new Error('Unexpected build loader path');
      }
    } else if (field && typeof field === 'object') {
      for (const value of Object.values(field)) checkRule(value);
    }
  }
  checkRule(config.turbopack.rules);
}

function checkArtifact(mode, e) {
  assert.ok(['check', 'stage', 'publish', 'verify'].includes(mode));
  assert.equal(e.GITHUB_REPOSITORY, repo);
  assert.equal(e.GITHUB_REF, 'refs/heads/tsgw');
  assert.match(e.GITHUB_SHA, /^[a-f0-9]{40}$/);
  assert.match(e.VERSION, channel);
  assert.equal(e.VERSION.split('-dev.')[1], `${e.GITHUB_RUN_NUMBER}.${e.GITHUB_RUN_ATTEMPT}.g${e.GITHUB_SHA.slice(0, 12)}`);
  if (mode === 'stage' && e.GITHUB_EVENT_NAME === 'push') {
    // Bound to this one owner-initiated bootstrap, in the npm environment.
    const before = '4a63139646a8befe44ab764014ffbeb86a94ac64';
    assert.equal(e.GITHUB_REPOSITORY_ID, '1498652897');
    assert.equal(e.GITHUB_ACTOR, 'daveyoung1992');
    assert.equal(e.GITHUB_TRIGGERING_ACTOR, e.GITHUB_ACTOR);
    assert.equal(e.GITHUB_RUN_ATTEMPT, '1');
    const payload = JSON.parse(readFileSync(e.GITHUB_EVENT_PATH, 'utf8'));
    assert.equal(payload.before, before);
    assert.equal(payload.after, e.GITHUB_SHA);
    assert.equal(payload.forced, false);
    assert.equal(payload.head_commit.message.trim(), 'ci(npm): stage the first scoped preview [npm-bootstrap]');
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    assert.equal(git('rev-list', '-1', '--parents', 'HEAD'), e.GITHUB_SHA + ' ' + before);
    assert.deepEqual(git('diff', '--name-only', before, e.GITHUB_SHA).split('\n'), [
      '.github/workflows/pi-web-npm.yml', 'tsgw/release/pi-web-guard.mjs',
    ]);
  } else if (mode === 'stage') assert.equal(e.GITHUB_EVENT_NAME, 'workflow_dispatch');
  const dir = resolve(e.RUNNER_TEMP, 'pkg');
  const filename = `youngwawapro-tsgw-agent-${e.VERSION}.tgz`;
  const tarball = join(dir, filename);
  const files = ['SHA256SUMS', 'release.json', filename];
  assert.deepEqual(readdirSync(dir).sort(), files.sort());
  for (const file of files) assert.ok(lstatSync(join(dir, file)).isFile());
  const bytes = readFileSync(tarball);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (mode !== 'check') assert.equal(digest, e.EXPECTED_DIGEST);
  assert.equal(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'), `${digest}  ${filename}\n`);
  const metadata = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
  assert.equal(metadata.filename, filename);
  assert.equal(metadata.tag, 'next');
  assert.equal(metadata.version, e.VERSION);
  checkArchive(bytes);
  if (mode !== 'check' || e.GITHUB_ACTIONS === 'true') checkBuildLocation(tarball, e);
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }));
  assert.ok(Object.keys(manifest.dependencies).every((id) => !id.startsWith('@sentry/')), 'Unexpected runtime monitoring dependency');
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, e.VERSION);
  assert.equal(manifest.repository.url, `git+https://github.com/${repo}.git`);
  assert.deepEqual(manifest.bin, { 'tsgw-agent': 'bin/pi-web.js' });
  assert.deepEqual(manifest.publishConfig, { access: 'public', registry });
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.private, undefined);
  return { digest, tarball, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
}

function isNewer(next, current) {
  const a = next.match(channel);
  const b = current.match(channel);
  assert.ok(a && b, 'Unrecognized preview version');
  for (let i = 1; i <= 5; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i]);
  }
  return false;
}

export async function guard(mode, env, request = fetch) {
  const artifact = checkArtifact(mode, env);
  if (mode === 'check') return artifact;
  for (let attempt = 1; ; attempt++) {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(12000), headers: { 'cache-control': 'no-cache' } });
    if (mode === 'stage') {
      assert.equal(response.status, 404, 'Only initialize an absent public package');
      return artifact;
    }
    assert.equal(response.status, 200, 'Cannot verify the existing npm package');
    const doc = await response.json();
    assert.equal(doc.name, name);
    assert.ok(doc.maintainers.some((user) => user.name === 'youngwawapro'));
    const current = doc['dist-tags'].next;
    if (mode === 'publish') {
      assert.equal(doc.versions[env.VERSION], undefined, 'Version already exists');
      assert.ok(doc.versions[current] && isNewer(env.VERSION, current), 'Refusing to move next backwards or publish before approval');
      return artifact;
    }
    if (current === env.VERSION) {
      assert.equal(doc.versions[current]?.dist?.integrity, artifact.integrity, 'Registry integrity differs');
      return artifact;
    }
    assert.ok(attempt < 12, 'npm publication unconfirmed. Check the registry before any retry.');
    await delay(5000);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === 'identity') {
    checkIdentity(process.env);
    process.exit(0);
  }
  const { digest, tarball } = await guard(process.argv[2], process.env);
  appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\ntarball=${tarball}\n`);
  console.log(`${name}@${process.env.VERSION} · next · sha256 ${digest}`);
}
