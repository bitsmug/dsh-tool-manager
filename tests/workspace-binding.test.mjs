import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspacePolicyBinding } from '../dist/workspace-binding.js';

const base = { disabled: [], groups: [] };
test('resolves direct membership per agent, not cwd or preset', async () => {
  const refs = [{ path: '/ws/one', sessionIds: ['a', 'b'] }, { path: '/ws/two', sessionIds: ['c'] }];
  const calls = [], released = [];
  const store = { prepare: async root => calls.push(root), policyFor: (root, preset, value) => ({ ...value, resolved: [root, preset] }), release: root => released.push(root), dispose() {} };
  const binding = new WorkspacePolicyBinding({ get: name => name === 'workspaceRegistry' ? { list: () => refs } : undefined }, store, () => {});
  const agent = (id, cwd) => ({ id, session: { header: { id, cwd } } });
  const a = agent('a', '/ws/one'), b = agent('b', '/ws/one'), c = agent('c', '/ws/two'), none = agent('x', '/ws/one');
  await Promise.all([a, b, c, none].map(x => binding.prepare(x)));
  assert.deepEqual(binding.policy(a, 'standard', base).resolved, ['/ws/one', 'standard']);
  assert.deepEqual(binding.policy(b, 'ptc', base).resolved, ['/ws/one', 'ptc']);
  assert.deepEqual(binding.policy(c, 'standard', base).resolved, ['/ws/two', 'standard']);
  assert.equal(binding.workspaceOf(none), undefined);
  binding.release(a); assert.deepEqual(released, []);
  binding.release(b); assert.deepEqual(released, ['/ws/one']);
  assert.deepEqual(calls.sort(), ['/ws/one', '/ws/one', '/ws/two']);
  binding.dispose();
});

test('inherits subagent workspace only when its cwd matches the registered ancestor', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-parent-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  let traces = 0;
  const registry = { list: () => [{ path: dir, sessionIds: ['parent'] }] };
  const query = { traceSession: async () => (traces++, { complete: true, ancestors: [{ header: { id: 'parent' } }] }) };
  const store = { prepare: async () => {}, policyFor: (_r, _p, value) => value, release() {}, dispose() {} };
  const binding = new WorkspacePolicyBinding({ get: name => name === 'workspaceRegistry' ? registry : name === 'sessionQuery' ? query : undefined }, store, () => {});
  const agent = { id: 'child', session: { header: { id: 'child', cwd: dir, origin: 'subagent', parentSession: 'parent' } } };
  assert.equal(await binding.prepare(agent), true);
  assert.equal(binding.workspaceOf(agent), dir);
  assert.equal(await binding.prepare(agent), false);
  assert.equal(traces, 1, 'immutable lineage is reused, while workspace membership is reread');
  agent.session.header.cwd = tmpdir();
  await binding.prepare(agent);
  assert.equal(binding.workspaceOf(agent), undefined);
  binding.dispose();
});

test('a disposed agent cannot be rebound by a pending ancestry query', async () => {
  let finish;
  const query = { traceSession: () => new Promise(resolve => { finish = resolve; }) };
  const registry = { list: () => [{ path: '/test', sessionIds: ['parent'] }] };
  const store = { prepare: async () => {}, policyFor: (_r, _p, value) => value, release() {}, dispose() {} };
  const binding = new WorkspacePolicyBinding({ get: name => name === 'workspaceRegistry' ? registry : name === 'sessionQuery' ? query : undefined }, store, () => {});
  const agent = { id: 'child', session: { header: { id: 'child', cwd: '/test', origin: 'subagent' } } };
  const pending = binding.prepare(agent);
  binding.release(agent);
  finish({ complete: true, ancestors: [] });
  await pending;
  assert.equal(binding.workspaceOf(agent), undefined);
  binding.dispose();
});
