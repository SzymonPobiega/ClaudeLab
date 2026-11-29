import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHook } from '../src/hooks.js';

const now = new Date('2026-11-28T12:00:00Z');

test('UserPromptSubmit marks the session working and clears attention', () => {
  const { patch, events } = applyHook({ status: 'idle', needsAttention: true }, { hook_event_name: 'UserPromptSubmit', prompt: 'fix the bug', cl_branch: 'claude/x' }, now);
  assert.equal(patch.status, 'working');
  assert.equal(patch.needsAttention, false);
  assert.equal(patch.lastPrompt, 'fix the bug');
  assert.equal(patch.branch, 'claude/x');
  assert.equal(patch.workingSince, now.toISOString());
  assert.deepEqual(events, []);
});

test('Stop sets idle, needs attention, last message and reports duration', () => {
  const s = { status: 'working', workingSince: '2026-11-28T11:58:00Z' };
  const { patch, events } = applyHook(s, { hook_event_name: 'Stop', cl_last_message: 'Done. Opened PR.' }, now);
  assert.equal(patch.status, 'idle');
  assert.equal(patch.needsAttention, true);
  assert.equal(patch.lastMessage, 'Done. Opened PR.');
  assert.deepEqual(events, [{ type: 'turn_finished', data: { message: 'Done. Opened PR.', seconds: 120 } }]);
});

test('Notification sets waiting and emits needs_input', () => {
  const { patch, events } = applyHook({}, { hook_event_name: 'Notification', message: 'Claude is waiting for your input' }, now);
  assert.equal(patch.status, 'waiting');
  assert.equal(patch.needsAttention, true);
  assert.equal(events[0].type, 'needs_input');
});

test('PostToolUse with gh pr create records new PR URLs once', () => {
  const p = {
    hook_event_name: 'PostToolUse', tool_name: 'Bash',
    tool_input: JSON.stringify({ command: 'gh pr create --fill --draft' }),
    tool_response: '{"stdout":"https://github.com/Particular/NServiceBus/pull/7001\\n"}',
  };
  const first = applyHook({ prs: [] }, p, now);
  assert.deepEqual(first.patch.prs, ['https://github.com/Particular/NServiceBus/pull/7001']);
  assert.deepEqual(first.events, [{ type: 'pr_opened', data: { url: 'https://github.com/Particular/NServiceBus/pull/7001' } }]);
  const again = applyHook({ prs: first.patch.prs }, p, now);
  assert.equal(again.patch.prs, undefined);
  assert.deepEqual(again.events, []);
});

test('PostToolUse without gh pr create is ignored', () => {
  const { patch, events } = applyHook({}, { hook_event_name: 'PostToolUse', tool_input: { command: 'echo https://github.com/a/b/pull/1' }, tool_response: 'https://github.com/a/b/pull/1' }, now);
  assert.equal(patch.prs, undefined);
  assert.deepEqual(events, []);
});

test('PreToolUse summarizes the tool and only resets workingSince when not already working', () => {
  const a = applyHook({ status: 'idle' }, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: '{"command":"dotnet test"}' }, now);
  assert.equal(a.patch.lastTool, 'Bash: dotnet test');
  assert.equal(a.patch.workingSince, now.toISOString());
  const b = applyHook({ status: 'working', workingSince: 'x' }, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/workspace/a.cs' } }, now);
  assert.equal(b.patch.lastTool, 'Read: /workspace/a.cs');
  assert.equal(b.patch.workingSince, undefined);
});

test('SessionEnd marks exited', () => {
  const { patch, events } = applyHook({}, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, now);
  assert.equal(patch.status, 'exited');
  assert.equal(events[0].type, 'session_ended');
});

test('StopFailure marks error, needs attention and carries the error text', () => {
  const { patch, events } = applyHook({ status: 'working' }, { hook_event_name: 'StopFailure', cl_last_message: 'API Error: 401 Invalid bearer token' }, now);
  assert.equal(patch.status, 'error');
  assert.equal(patch.needsAttention, true);
  assert.equal(patch.lastMessage, 'API Error: 401 Invalid bearer token');
  assert.equal(events[0].type, 'turn_failed');
});

test('Notification after a finished turn does not emit a second needs_input', () => {
  const { patch, events } = applyHook({ status: 'idle', needsAttention: true }, { hook_event_name: 'Notification', message: 'Claude is waiting for your input' }, now);
  assert.equal(patch.status, 'waiting');
  assert.deepEqual(events, []);
});
