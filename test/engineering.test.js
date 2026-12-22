import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  readFileSync, readdirSync, statSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const skills = ['toolkit-git-commit', 'toolkit-github', 'toolkit-go', 'toolkit-design-docs', 'toolkit-gitlab'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function filesIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesIn(path);
    assert.ok(entry.isFile(), `Expected a portable regular file: ${path}`);
    return [path];
  });
}

test('engineering skills have matching Pi names and all local resources resolve inside their skill', () => {
  for (const name of skills) {
    const directory = join(root, 'skills', name);
    const entry = readFileSync(join(directory, 'SKILL.md'), 'utf8');
    const [delimiter, frontmatter] = entry.split('---\n', 3);
    assert.equal(delimiter, '');
    assert.ok(frontmatter);
    assert.equal(frontmatter.match(/^name: (.+)$/m)?.[1], name);
    assert.ok(frontmatter.match(/^description: .+$/m), name);
    for (const file of filesIn(directory)) {
      assert.match(file, /\.(?:md|mjs)$/);
      if (!file.endsWith('.md')) continue;
      for (const [, href] of readFileSync(file, 'utf8').matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
        if (/^https:\/\//.test(href) || href.startsWith('#')) continue;
        const target = resolve(dirname(file), decodeURIComponent(href.split('#')[0]));
        assert.ok(target.startsWith(directory + sep), `Link leaves skill: ${file} ${href}`);
        assert.ok(statSync(target).isFile(), `Invalid link: ${file} ${href}`);
      }
    }
  }
});

test('notices contain the original MIT license and SHA-256 for every shipped skill file', () => {
  const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const license = notices.match(/^```text\n([\s\S]*?)^```$/m)?.[1];
  assert.ok(license);
  assert.equal(sha256(license), '0e42c3c60c68337792e0704283a530ef0c3887a47f5d745469807b6c777fa51b');
  const hashes = new Map([...notices.matchAll(/\| `(skills\/toolkit-[^`]+)` \| `([a-f0-9]{64})` \|/g)]
    .map(([, path, hash]) => [path, hash]));
  const paths = skills.flatMap(skill => filesIn(join(root, 'skills', skill)));
  assert.equal(hashes.size, paths.length);
  for (const path of paths) assert.equal(hashes.get(relative(root, path)), sha256(readFileSync(path)), path);
});
