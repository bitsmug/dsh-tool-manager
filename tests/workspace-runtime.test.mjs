import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspacePolicyStore } from '../dist/workspace-policy.js';
import { WorkspacePolicyBinding } from '../dist/workspace-binding.js';
import { ToolPolicyRuntime } from '../dist/runtime.js';

async function setup(t, { includeP = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tm-workspaces-'));
  const a = join(dir, 'a'), b = join(dir, 'b'); await mkdir(a); await mkdir(b);
  const file = join(a, '.dsh-tools.yml');
  await writeFile(file, `presets:\n  standard:\n    disabled: [danger]\n    groups:\n      - name: web\n        patterns: [web]\n  ptc:\n    mode: mcp\n    groups:\n      - name: browser\n        patterns: [web]\n`);
  await writeFile(join(b, '.dsh-tools.yml'), 'presets: {standard: {disabled: [read]}}\n');
  const registered = new Map();
  for (const name of ['read', 'web', 'danger', 'extra']) registered.set(name, { name, description: name, parameters: {} });
  const tools = { schemas: () => [...registered.values()], sdkSchemas: () => [...registered.values()], register(def) { registered.set(def.name, def); return () => registered.delete(def.name); }, restrict() { return () => {}; } };
  function agent(id, preset, root) {
    const entry = { id, session: { header: { id, cwd: root }, seq: 0, surface: { nodes: [] }, eventAt: () => undefined }, preset };
    let guard;
    const scoped = { schemas: () => tools.schemas(entry), guard: fn => (guard = fn, () => {}), restrict: () => () => {} };
    entry.ctx = { get: name => name === 'tools' ? scoped : undefined, on: () => () => {} };
    entry.guard = name => guard({ name });
    return entry;
  }
  const s = agent('s', 'standard', a), p = agent('p', 'ptc', a), other = agent('other', 'standard', b), unowned = agent('unowned', 'standard', a);
  const agents = includeP ? [s, p, other, unowned] : [s, other, unowned];
  const workspaces = [{ path: a, sessionIds: ['s', 'p'] }, { path: b, sessionIds: ['other'] }];
  const prompt = { async assemble({ scope }) { return { sdk: tools.sdkSchemas(scope).map(x => x.name) }; } };
  const ctx = { get(name) { return ({ tools, systemPrompt: prompt, agents: { list: () => agents }, workspaceRegistry: { list: () => workspaces } })[name]; }, on() { return () => {}; } };
  const presets = { composedPreset: c => agents.find(agent => agent.ctx === c)?.preset };
  const settings = { presets: { standard: { disabled: ['extra'], groups: [] }, ptc: { disabled: ['danger'], groups: [] } } };
  const runtime = new ToolPolicyRuntime(ctx, presets, settings);
  let observed;
  const errors = [];
  const store = new WorkspacePolicyStore({ report: e => errors.push(e), onChange(root) { runtime.workspaceChanged(root); observed?.(root); } });
  const binding = new WorkspacePolicyBinding(ctx, store, message => errors.push(new Error(message)));
  runtime.setWorkspacePolicies(binding); runtime.start();
  t.after(async () => { await runtime.dispose(); binding.dispose(); await rm(dir, { recursive: true, force: true }); });
  return { a, b, file, s, p, other, unowned, agents, workspaces, prompt, runtime, store, registered, errors, changed() { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('watcher timeout')), 3000); observed = root => { if (root !== a) return; clearTimeout(timer); observed = undefined; resolve(); }; }); } };
}

test('workspace + preset resolve independently before PTC SDK assembly', async t => {
  const f = await setup(t);
  const standard = await f.prompt.assemble({ scope: f.s });
  const ptc = await f.prompt.assemble({ scope: f.p });
  const other = await f.prompt.assemble({ scope: f.other });
  const unowned = await f.prompt.assemble({ scope: f.unowned });
  assert.deepEqual(f.runtime.effectivePolicy(f.s).disabled, ['danger']);
  assert.deepEqual(f.runtime.effectivePolicy(f.p).disabled, ['danger'], 'omitted field inherits this preset, not the other preset');
  assert.equal(f.runtime.effectivePolicy(f.p).mode, 'mcp');
  assert.deepEqual(f.runtime.effectivePolicy(f.other).disabled, ['read']);
  assert.deepEqual(f.runtime.effectivePolicy(f.unowned).disabled, ['extra'], 'cwd alone does not establish workspace membership');
  assert.ok(!standard.sdk.includes('danger') && !standard.sdk.includes('web'));
  assert.ok(!ptc.sdk.includes('web') && ptc.sdk.includes('tool_find'));
  assert.ok(!other.sdk.includes('read') && other.sdk.includes('danger'));
  assert.ok(!unowned.sdk.includes('extra') && unowned.sdk.includes('danger'));
  // 0.2.3：未声明的名字核心直接 UNKNOWN_TOOL，所以 mcp 模式改用 restrict + tool_find，
  // guard 在这里给的是"先去 tool_find 读组"的文案，而不是放行。
  assert.match(f.p.guard('web'), /call tool_find/, 'MCP grouped tools are hidden until tool_find reads them');
  assert.match(f.s.guard('web'), /not open/);
  assert.ok(f.registered.has('tool_find'), 'workspace MCP mode registers the discovery tool');
});

test('attaching to a workspace without overrides preserves already opened groups', async t => {
  const f = await setup(t);
  f.runtime.update({ presets: { standard: { disabled: [], groups: [{ name: 'Web', patterns: ['web'] }] }, ptc: { disabled: [], groups: [] } } });
  await f.prompt.assemble({ scope: f.unowned });
  await f.registered.get('tool_list').execute({ group: 'Web' }, { agent: f.unowned });
  assert.equal(f.unowned.guard('web'), undefined);
  const empty = join(f.b, 'empty'); await mkdir(empty);
  f.unowned.session.header.cwd = empty;
  f.workspaces.push({ path: empty, sessionIds: ['unowned'] });
  await f.prompt.assemble({ scope: f.unowned });
  assert.equal(f.unowned.guard('web'), undefined);
});

test('a preset switch in the same workspace activates its workspace-only MCP mode', async t => {
  const f = await setup(t, { includeP: false });
  await f.prompt.assemble({ scope: f.s });
  assert.equal(f.registered.has('tool_find'), false);
  f.s.preset = 'ptc';
  const switched = await f.prompt.assemble({ scope: f.s });
  assert.equal(f.registered.has('tool_find'), true);
  assert.ok(switched.sdk.includes('tool_find'));
  assert.equal(f.runtime.effectivePolicy(f.s).mode, 'mcp');
});

test('an edit affecting one preset does not reset another preset in the same workspace', async t => {
  const f = await setup(t);
  await Promise.all([f.prompt.assemble({ scope: f.s }), f.prompt.assemble({ scope: f.p })]);
  await writeFile(f.file, 'presets: {standard: {disabled: [danger]}, ptc: {mode: groups, groups: [{name: browser, patterns: [web]}]}}');
  await f.store.prepare(f.a);
  await f.registered.get('tool_list').execute({ group: 'browser' }, { agent: f.p });
  assert.equal(f.p.guard('web'), undefined);
  await writeFile(f.file, 'presets: {standard: {disabled: [read]}, ptc: {mode: groups, groups: [{name: browser, patterns: [web]}]}}');
  await f.store.prepare(f.a);
  assert.equal(f.p.guard('web'), undefined, 'another preset edit must not close this session’s group');
  assert.match(f.s.guard('read'), /disabled/);
  await writeFile(f.file, 'presets: {standard: {disabled: [read]}, ptc: {mode: groups, keepAfterCompaction: 1, groups: [{name: browser, patterns: [web]}]}}');
  await f.store.prepare(f.a);
  assert.equal(f.p.guard('web'), undefined, 'a compaction limit does not immediately close an open group');
});

test('atomic file changes reclose altered groups and stay isolated by workspace and preset', async t => {
  const f = await setup(t);
  await Promise.all([f.prompt.assemble({ scope: f.s }), f.prompt.assemble({ scope: f.p }), f.prompt.assemble({ scope: f.other })]);
  await f.registered.get('tool_list').execute({ group: 'web' }, { agent: f.s });
  assert.equal(f.s.guard('web'), undefined);
  const next = f.changed();
  const temp = join(f.a, 'replacement');
  await writeFile(temp, 'presets:\n  standard:\n    disabled: []\n    groups:\n      - name: web\n        patterns: [extra]\n  ptc:\n    mode: mcp\n    groups:\n      - name: browser\n        patterns: [web]\n');
  await rename(temp, f.file); await next;
  assert.match(f.s.guard('extra'), /not open/, 'same name in changed workspace rules must not stay open');
  assert.equal(f.s.guard('danger'), undefined, 'empty array clears preset disabled list');
  assert.match(f.other.guard('read'), /disabled/, 'other workspace is unchanged');
  assert.match(f.p.guard('web'), /call tool_find/, 'other preset keeps mcp semantics (hide until found)');
  await writeFile(f.file, 'presets: {standard: {disabled: [');
  await f.store.prepare(f.a);
  assert.deepEqual(f.runtime.effectivePolicy(f.s).disabled, [], 'invalid YAML keeps last good configuration');
  assert.ok(f.errors.length > 0);
  const removed = f.changed();
  await rm(f.file); await removed;
  assert.deepEqual(f.runtime.effectivePolicy(f.s).disabled, ['extra'], 'deleting file falls back to the preset');
  assert.equal(f.runtime.effectivePolicy(f.p).mode, undefined);
  assert.equal(f.registered.has('tool_find'), false, 'the last workspace MCP registration is removed');
});
