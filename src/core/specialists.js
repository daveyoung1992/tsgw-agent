import { lstatSync } from 'node:fs';
import { join, parse, sep } from 'node:path';

export const specialistNames = Object.freeze([
  'toolkit-web-research',
  'toolkit-browser-check',
  'toolkit-media',
  'toolkit-model-check',
  'toolkit-java',
  'toolkit-frontend',
  'toolkit-database',
  'toolkit-containers',
  'toolkit-testing',
]);

const markersBySkill = [
  ['toolkit-java', ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']],
  ['toolkit-frontend', [
    'index.html', 'angular.json', 'vue.config.js',
    'vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cjs', 'vite.config.cts',
    'next.config.js', 'next.config.mjs', 'next.config.ts',
    'nuxt.config.js', 'nuxt.config.ts', 'svelte.config.js',
    'astro.config.js', 'astro.config.mjs', 'astro.config.ts',
  ]],
  ['toolkit-database', [
    'schema.sql', 'schema.prisma', 'prisma.config.ts', 'prisma.config.js',
    'alembic.ini', 'flyway.conf', 'liquibase.properties', 'diesel.toml',
    'drizzle.config.ts', 'drizzle.config.js',
  ]],
  ['toolkit-containers', [
    'Dockerfile', 'Containerfile', 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml',
  ]],
];

function stat(path) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function projectRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd) return undefined;
  const { root } = parse(cwd);
  let directory = root || process.cwd();
  const separator = sep === '\\' ? /[/\\]/ : '/';
  // Check each component before join can normalize away a symlink followed by '..'.
  for (const component of cwd.slice(root.length).split(separator)) {
    if (!component) continue;
    directory = join(directory, component);
    if (!stat(directory)?.isDirectory()) return undefined;
  }
  return directory;
}

// The caller decides whether the workspace is trusted and whether discovery is enabled.
export function detectSpecialists(cwd) {
  const directory = projectRoot(cwd);
  if (!directory) return [];
  return markersBySkill
    .filter(([, markers]) => markers.some(marker => stat(join(directory, marker))?.isFile()))
    .map(([name]) => name);
}
