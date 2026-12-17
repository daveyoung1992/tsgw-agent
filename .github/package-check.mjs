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
assert.ok(['check', 'publish', 'stage'].includes(mode));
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
if (mode !== 'check') {
  assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
  assert.equal(env.EXPECTED_DIGEST, digest);
  const response = await fetch(registry+name.replace('/','%2f'),{redirect:'error',signal:AbortSignal.timeout(15000),headers:{'cache-control':'no-cache'}});
  if (mode === 'stage') {
    // Before approval the packument can return 404 while the placeholder is visible.
    assert.equal(version, '0.13.2');
    assert([200,404].includes(response.status));
    const placeholder = await fetch(registry+name+'/latest',{redirect:'error',signal:AbortSignal.timeout(15000)});
    assert.equal(placeholder.status,200);
    const metadata = await placeholder.json();
    assert.equal(metadata.name,name);
    assert.equal(metadata.version,'0.0.0-stage');
    assert(metadata.maintainers.some(person=>person.name==='youngwawapro'));
    if (response.status===200) {
      const npm = await response.json();
      assert.equal(npm.name,name);
      assert.deepEqual(Object.keys(npm.versions),['0.0.0-stage']);
      assert(!npm['dist-tags'].next);
    }
  } else {
    assert.equal(response.status,200);
    const npm = await response.json();
    assert.equal(npm.name,name);
    assert(npm.maintainers.some(person=>person.name==='youngwawapro'));
    assert(!npm.versions[version]);
    const current = npm['dist-tags'].next;
    assert(npm.versions[current] && /^\d+[.]\d+[.]\d+$/.test(current));
    const a = version.split('.').map(BigInt), b = current.split('.').map(BigInt);
    const first = a.findIndex((n,i)=>n!==b[i]);
    assert(first>=0 && a[first]>b[first],'Refusing a rollback');
  }
}
appendFileSync(env.GITHUB_OUTPUT, 'digest='+digest+'\ntarball='+tarball+'\nversion='+version+'\n');
console.log(name+'@'+version+' sha256 '+digest);
