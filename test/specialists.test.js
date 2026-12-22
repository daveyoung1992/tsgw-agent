import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { detectSpecialists, specialistNames } from '../src/core/specialists.js';

function sandbox(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pi-toolkit-specialists-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const examples = [
  ['toolkit-java', ['pom.xml', 'build.gradle.kts']],
  ['toolkit-frontend', ['vite.config.ts', 'angular.json']],
  ['toolkit-database', ['schema.sql', 'alembic.ini']],
  ['toolkit-containers', ['Dockerfile', 'compose.yaml', 'docker-compose.yml']],
];

function writeMarker(dir, name) {
  writeFileSync(join(dir, name), 'invalid manifest: marker contents are irrelevant');
}

test('exports the nine full names with matching Skill metadata', () => {
  assert.deepEqual(specialistNames, [
    'toolkit-web-research', 'toolkit-browser-check', 'toolkit-media', 'toolkit-model-check',
    'toolkit-java', 'toolkit-frontend', 'toolkit-database', 'toolkit-containers', 'toolkit-testing',
  ]);
  for (const name of specialistNames) {
    const skill = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    assert.ok(skill.startsWith(`---\nname: ${name}\ndescription: `), name);
  }
});

for (const [skill, names] of examples) {
  for (const name of names) {
    test(`${name} detects only ${skill}`, t => {
      const cwd = sandbox(t);
      writeMarker(cwd, name);
      assert.deepEqual(detectSpecialists(cwd), [skill]);
    });
  }
}

test('returns each matching stack once, in stable order', t => {
  const cwd = sandbox(t);
  for (const [, names] of examples.toReversed()) {
    for (const name of names) writeMarker(cwd, name);
  }
  const expected = examples.map(([skill]) => skill);
  assert.deepEqual(detectSpecialists(cwd), expected);
  assert.deepEqual(detectSpecialists(relative(process.cwd(), cwd)), expected);
});

test('ignores generic manifests, markers in other directories, and missing or non-directory roots', t => {
  const cwd = sandbox(t);
  const project = join(cwd, 'project');
  const nested = join(project, 'nested');
  mkdirSync(nested, { recursive: true });
  for (const name of ['package.json', 'go.mod', 'README.md']) writeMarker(project, name);
  for (const [, [marker]] of examples) {
    writeMarker(cwd, marker);
    writeMarker(nested, marker);
  }
  assert.deepEqual(detectSpecialists(project), []);
  assert.deepEqual(detectSpecialists(join(project, 'absent')), []);
  assert.deepEqual(detectSpecialists(join(project, 'README.md')), []);
});

test('ignores directories and symlinks at marker paths', t => {
  const cwd = sandbox(t);
  writeMarker(cwd, 'target');
  for (const [, [marker, alternative]] of examples) {
    mkdirSync(join(cwd, marker));
    symlinkSync('target', join(cwd, alternative), 'file');
  }
  symlinkSync('missing', join(cwd, 'docker-compose.yml'), 'file');
  assert.deepEqual(detectSpecialists(cwd), []);
});

test('does not follow links in the workspace path', t => {
  const cwd = sandbox(t);
  const target = join(cwd, 'target');
  const nested = join(target, 'nested');
  mkdirSync(nested, { recursive: true });
  writeMarker(cwd, 'Dockerfile');
  writeMarker(target, 'pom.xml');
  writeMarker(nested, 'schema.sql');
  const link = join(cwd, 'link');
  symlinkSync(target, link, 'dir');
  assert.deepEqual(detectSpecialists(link), []);
  assert.deepEqual(detectSpecialists(join(link, 'nested')), []);
  assert.deepEqual(detectSpecialists(`${link}${sep}..`), []);
});
