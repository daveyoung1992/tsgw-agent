import { recordedExit, returnedFailure } from '../../src/core/goal-v3-lifecycle.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('terminal failure needs a returned error, never an exception or signal', () => {
  for (const code of [1, 2, 37, 127, 128, 137, 143, 255, 0, -1, null, undefined]) {
    const expected = code > 0 && code < 128;
    const result = { isError: true, structuredContent: { exit_code: code } };
    assert.equal(returnedFailure('bash', result), expected);
    assert.equal(returnedFailure('bash', { ...result, terminate: true }), false);
    assert.equal(returnedFailure('bash', { ...result, isError: undefined }), false);
  }
  const failure = text => ({ isError: true, content: [{ type: 'text', text }] });
  assert.equal(returnedFailure('plugin', failure('invalid request')), true);
  assert.equal(returnedFailure('plugin', failure('operation timed out')), false);
  assert.equal(returnedFailure('plugin', { isError: true }), false);
  assert.equal(returnedFailure('update_goal', { isError: true }), false);
});

test('historical exits need the original Bash footer, not a thrown error or incomplete output', () => {
  const m = { role: 'toolResult', toolName: 'bash', isError: true, durationMs: 15,
    content: [{ type: 'text', text: '100 records\n\nCommand exited with code 1' }] };
  assert.ok(recordedExit(m));
  for (const patch of [{ role: 'user' }, { toolName: 'write' }, { isError: false },
    { durationMs: undefined }, { details: {} }, { content: [] }, ...['Command exited with code 137',
      'Command exited with code 1\nCommand timed out', 'aborted'].map(text => ({ content: [{ type: 'text', text }] }))])
    assert.equal(recordedExit({ ...m, ...patch }), false);
});
