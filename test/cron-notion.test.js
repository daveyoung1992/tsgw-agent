import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cronNotion } from '../src/core/mcp.js';

test('Cron uses only registered comment tools, no interactive OAuth or retry of uncertain writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-sdk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = join(dir, 'dist/extensions/mcp');
  mkdirSync(mock, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@earendil-works/pi-coding-agent', type: 'module' }),
  );
  writeFileSync(
    join(mock, 'runtime.js'),
    `
    export class McpOAuthCredentialStore {}
    export function createDefaultTransport() {}
    export function signInMcpServer() { throw Error('interactive login forbidden'); }
    export class McpServerConnection {
      tools=[{name:'notion-get-comments'},{name:'notion-create-comment'}];
      getClient(){return this;}
      async callTool(name,args,{signal}) {
        signal.throwIfAborted();args.called++;
        if(name==='notion-create-comment')throw Error('lost receipt');
        return {content:[{type:'text',text:'<discussions/>'}]};
      }
      async close() {}
    }
  `,
  );
  const file = join(dir, 'pi-toolkit-mcp.json');
  const config = {
    adapter: 'notion',
    enabled: true,
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    tools: { 'notion-get-comments': 'codemode', 'notion-create-comment': 'codemode' },
  };
  const save = () =>
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, services: { notion: config } }), { mode: 0o600 });
  save();
  const args = { called: 0 };
  const call = (name, signal = new AbortController().signal) => cronNotion(dir, () => dir, name, args, signal);
  assert.equal(await call('notion-get-comments'), '<discussions/>');
  await assert.rejects(call('notion-create-comment'), /denied/);
  await assert.rejects(call('notion-get-comments', AbortSignal.abort()));
  assert.equal(args.called, 1);
  config.autoApproveWrites = true;
  save();
  await assert.rejects(call('notion-create-comment'), /lost receipt/);
  await assert.rejects(call('notion-update-page'));
  assert.equal(args.called, 2);
  config.enabled = false;
  save();
  await assert.rejects(call('notion-get-comments'));
  config.enabled = true;
  save();
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { notion: {} } }));
  await assert.rejects(call('notion-get-comments'), /conflict/);
  assert.equal(args.called, 2);
});
