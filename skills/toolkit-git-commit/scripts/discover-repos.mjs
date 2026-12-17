#!/usr/bin/env node
// Derived from pi-tsgw 3.8.1 (MIT, see THIRD_PARTY_NOTICES.md).
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

function git(path, args, env, allowDetached = false) {
  const result = spawnSync('git', [
    '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', path, ...args,
  ], {
    env, encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error?.code === 'ENOENT') throw new Error('找不到 Git，请检查 PATH。');
  if (!result.error && result.status === 0) return result.stdout;
  if (allowDetached && !result.error && result.status === 1) return null;
  const reason = result.error?.code ?? result.signal ?? result.status;
  throw new Error(`Git ${args[0]} 检查失败（${reason}）：${JSON.stringify(path)}`);
}

export function discoverRepositories(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  if (!statSync(root).isDirectory()) throw new Error('目标必须是目录。');
  // Inspect each worktree's own index, regardless of repo overrides in the caller's shell.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  const children = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== '.git')
    .map(entry => join(root, entry.name))
    .sort();
  const repositories = [];
  for (const candidate of [root, ...children]) {
    // Worktrees and submodules use a regular .git file. Never follow a symlink marker.
    const marker = lstatSync(join(candidate, '.git'), { throwIfNoEntry: false });
    if (!marker?.isDirectory() && !marker?.isFile()) continue;
    const top = git(candidate, ['rev-parse', '--show-toplevel'], env).replace(/\n$/, '');
    const path = realpathSync(top);
    if (path !== candidate) throw new Error(`Git 工作区根目录与候选不符：${JSON.stringify(candidate)}`);
    const staged = git(path, [
      'diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--ignore-submodules=dirty', '--',
    ], env);
    if (!staged) continue;
    const stagedFiles = staged.split('\0').length - 1;
    const symbolicRef = git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env, true);
    const branch = symbolicRef?.trim() ?? `detached:${git(path, ['rev-parse', '--short', 'HEAD'], env).trim()}`;
    repositories.push({ name: basename(path), path, stagedFiles, branch });
  }
  return { repositories };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({ options: { json: { type: 'boolean' } }, allowPositionals: true });
    if (positionals.length !== 1) throw new Error('用法：node discover-repos.mjs [--json] <project-root>');
    const result = discoverRepositories(positionals[0]);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else if (result.repositories.length === 0) console.log('未发现有暂存变更的仓库。');
    else for (const { path, branch, stagedFiles } of result.repositories) {
      console.log(`${JSON.stringify(path)}（${JSON.stringify(branch)}，${stagedFiles} 个暂存文件）`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
