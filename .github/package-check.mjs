import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, appendFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const mode = process.argv[2];
const env = process.env;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const name = '@youngwawapro/pi-agent-router';
const version = pkg.version;
const registry = 'https://registry.npmjs.org/';
assert.equal(pkg.name, name);
assert.match(version, /^(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)$/);
assert.equal(pkg.repository.url, 'git+https://github.com/daveyoung1992/tsgw-agent.git');
assert.deepEqual(pkg.publishConfig, { access: 'public', registry });
assert.deepEqual(pkg.pi.extensions, ['./index.js']);
assert(!pkg.scripts && !pkg.private && !pkg.dependencies && !pkg.optionalDependencies);
assert.equal(env.GITHUB_REF, 'refs/heads/pi-router');
assert.equal(env.GITHUB_REPOSITORY, 'daveyoung1992/tsgw-agent');
assert.ok(['check', 'publish', 'verify'].includes(mode));
const dir = join(env.RUNNER_TEMP,'packed');
const filename = 'youngwawapro-pi-agent-router-' + version + '.tgz';
const tarball = join(dir, filename);
assert.deepEqual(readdirSync(dir), [filename]);
assert(lstatSync(tarball).isFile());
const archive = readFileSync(tarball);
const digest = createHash('sha256').update(archive).digest('hex');
const list = execFileSync('tar', ['-tzf', tarball], {encoding:'utf8'}).trim().split('\n').sort();
assert.deepEqual(list, pkg.files.map(f=>'package/'+f).sort());
for (const f of pkg.files) {
  assert(/^(README[.]md|THIRD_PARTY_NOTICES[.]md|package[.]json|index[.]js|(src|profiles|skills)\/[a-zA-Z0-9._/-]+)$/.test(f) && !f.split('/').includes('..'));
  assert(lstatSync(f).isFile());
  const actual = execFileSync('tar', ['-xzOf', tarball, 'package/'+f]);
  assert(actual.equals(readFileSync(f)), 'Packed content mismatch');
  if (f.startsWith('src/')) assert(!/https?:\/\/(?!localhost|127[.]0[.]0[.]1)|\/Users\/|\/home\/|[a-zA-Z0-9_-]{34}_[a-zA-Z0-9_-]{34}/.test(actual.toString()), 'Unexpected runtime configuration');
}
async function readRegistry() {
  const response = await fetch(registry + name.replace('/', '%2f'), {
    redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'cache-control': 'no-cache' },
  });
  assert.equal(response.status, 200, 'Registry response unavailable');
  const metadata = await response.json();
  assert.equal(metadata.name, name);
  assert(metadata.maintainers.some(person => person.name === 'youngwawapro'));
  return metadata;
}

if (mode !== 'check') assert.equal(env.EXPECTED_DIGEST, digest);
if (mode === 'publish') {
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1');
  const npm = await readRegistry();
  assert(!npm.versions[version], 'This version already exists');
  const current = npm['dist-tags'].next;
  assert(npm.versions[current] && /^\d+[.]\d+[.]\d+$/.test(current));
  const a = version.split('.').map(BigInt), b = current.split('.').map(BigInt);
  const first = a.findIndex((n, i) => n !== b[i]);
  assert(first >= 0 && a[first] > b[first], 'Refusing a rollback');
}
if (mode === 'verify') {
  assert.equal(env.VERSION, version);
  const sri = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  for (let attempt = 1; attempt <= 40; attempt++) {
    const npm = await readRegistry();
    const item = npm.versions[version];
    if (item) {
      assert.equal(item.dist.integrity, sri, 'Registry archive differs from the original artifact');
      assert.equal(item.dist.tarball, registry + name + '/-/pi-agent-router-' + version + '.tgz');
      assert.equal(item._npmUser?.trustedPublisher?.id, 'github', 'Expected an OIDC publication');
      if (npm['dist-tags']?.next === version) break;
    }
    if (attempt === 40) throw Error('Publication unconfirmed. Check npm and rerun only verify.');
    await new Promise(resolve => setTimeout(resolve, 30_000));
  }
}
appendFileSync(env.GITHUB_OUTPUT, 'digest='+digest+'\ntarball='+tarball+'\nversion='+version+'\n');
console.log(name+'@'+version+' sha256 '+digest);
