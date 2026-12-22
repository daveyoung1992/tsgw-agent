import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createJiti } from 'jiti';
const { reserveWriter } = await createJiti(import.meta.url).import('./writer.ts');
if (process.argv[2] === 'witness') {
  const release = reserveWriter(process.argv[3]);
  process.send('waiting');
  process.on('message', () => {
    release();
    process.send('done');
  });
} else
  test('a second process cannot start before a late SDK write drains or its process dies', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cron-owner-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const crash of [false, true]) {
      const child = fork(new URL(import.meta.url), ['witness', dir], {
        env: { PATH: process.env.PATH },
        execArgv: [],
      });
      try {
        await once(child, 'message');
        assert.throws(() => reserveWriter(dir), /still active/);
        if (!crash) {
          child.send('drained');
          await once(child, 'message');
          const release = reserveWriter(dir);
          assert.throws(() => reserveWriter(dir), /still active/);
          release();
        }
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      reserveWriter(dir)();
    }
  });
