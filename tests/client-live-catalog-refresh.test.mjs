import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  .replace('exports.apply = apply;', 'exports.testApi = { mergeLiveCatalog, groupOpenForQuery }; exports.apply = apply;');
let plugin;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (entry) => {
  plugin = entry.factory((name) => name === 'react' ? { createElement() {} } : {});
} } } });
const { mergeLiveCatalog, groupOpenForQuery } = plugin.testApi;

test('catalog merge preserves snapshot revision and every draft policy', () => {
  const a = { id: 'a', policy: { disabled: ['draft'], groups: [{ _key: 'x', patterns: ['x'] }] }, tools: [{ name: 'old' }], transport: 'native' };
  const b = { id: 'b', policy: { mode: 'mcp', groups: [] }, tools: [{ name: 'old-b' }] };
  const draft = { revision: 5, generation: { model: 'draft' }, presets: [a, b] };
  const updated = mergeLiveCatalog(draft, { revision: 99, generation: null, presets: [
    { id: 'a', policy: { disabled: [] }, tools: [{ name: 'new', source: 'session' }], liveSessionCount: 2, transport: 'ptc', constantTokens: 42 },
    { id: 'b', tools: [{ name: 'new-b' }] }, { id: 'new', tools: [] },
  ] });
  assert.equal(updated.revision, 5);
  assert.equal(updated.generation, draft.generation);
  assert.equal(updated.presets.length, 2);
  assert.equal(updated.presets[0].policy, a.policy);
  assert.equal(updated.presets[1].policy, b.policy);
  assert.equal(updated.presets[0].tools[0].name, 'new');
  assert.equal(updated.presets[0].liveSessionCount, 2);
  assert.equal(updated.presets[1].tools[0].name, 'new-b');
  assert.equal(updated.presets[0].transport, 'ptc');
  assert.equal(updated.presets[0].constantTokens, 42);
  assert.equal(a.tools[0].name, 'old');
});

test('partial failures and missing fields do not erase existing catalog', () => {
  const presets = [
    { id: 'a', tools: [{ name: 'a' }], policy: {}, transport: 'ptc', constantTokens: 12 },
    { id: 'b', tools: [{ name: 'b' }], policy: {} },
    { id: 'c', tools: [{ name: 'c' }], policy: {} },
    { id: 'd', tools: [{ name: 'd' }], policy: {} },
  ];
  const current = { revision: 1, presets };
  const result = mergeLiveCatalog(current, { presets: [
    { id: 'a', tools: [{ name: 'fresh' }], constantTokens: null },
    { id: 'b', broken: 'failed', tools: [] },
    { id: 'c', tools: [{ bad: true }] },
  ] });
  assert.equal(result.presets[0].tools[0].name, 'fresh');
  assert.equal(result.presets[0].constantTokens, 12);
  for (let i = 1; i < 4; i++) assert.equal(result.presets[i], presets[i]);
  assert.equal(mergeLiveCatalog(current, { presets: null }), current);
  assert.equal(mergeLiveCatalog(current, null), current);
  assert.equal(mergeLiveCatalog(current, { presets: [{ id: 'a', tools: [] }] }).presets[0].tools.length, 0);
});

test('search opens matching member groups without changing expansion state', () => {
  const expanded = {};
  const members = [{ name: 'session_tool', description: 'Useful capability' }];
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'session'), true);
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'capability'), true);
  assert.equal(groupOpenForQuery(expanded, 'g', members, 'other'), false);
  assert.equal(groupOpenForQuery(expanded, 'g', members, ''), false);
  assert.deepEqual(expanded, {});
  assert.equal(groupOpenForQuery({ g: true }, 'g', members, ''), true);
});
