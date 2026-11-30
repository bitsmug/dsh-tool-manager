import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { apply } from '../dist/index.js';

test('save preserves unchanged missing groups and unlisted preset policies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-save-missing-'));
  const original = process.env.DSH_TOOL_MANAGER_CONFIG;
  const configPath = join(dir, 'tool-manager.json');
  process.env.DSH_TOOL_MANAGER_CONFIG = configPath;
  const old = { disabled: [], groups: [{ name: 'Schedule', patterns: ['schedule_create'] }] };
  const hiddenPreset = { disabled: ['old_tool'], groups: [] };
  await writeFile(configPath, JSON.stringify({ presets: { standard: old, absent: hiddenPreset } }));
  const routes = new Map(), disposers = [];
  const presets = {
    compositionInventory: async () => [{ id: 'standard', isDefault: true }],
    acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }),
    composedPreset: () => undefined,
  };
  const names = ['read'];
  const tools = { schemas: () => names.map(name => ({ name, description: '', parameters: {} })), register: () => () => {}, restrict: () => () => {} };
  const webServer = { register(route) { routes.set(route.path, route.handler); return () => {}; } };
  const context = { get(name) { return ({ agentPresets: presets, tools, agents: { list: () => [] }, webServer })[name]; }, on() { return () => {}; }, inject(_deps, fn) { fn(this); }, effect(fn) { disposers.push(fn()); } };
  const request = async (settings, revision) => {
    const req = Readable.from([JSON.stringify({ settings, expectedRevision: revision })]); req.method = 'POST';
    return new Promise(resolve => routes.get('/tool-manager/api/save')(req, { setHeader() {}, end(body) { resolve({ status: this.statusCode, body: JSON.parse(body) }); } }));
  };
  try {
    apply(context);
    const next = { presets: { standard: { ...old, disabled: ['read'] } } };
    const response = await request(next, 0);
    assert.equal(response.status, 200, JSON.stringify(response));
    const stored = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(stored.presets.standard, next.presets.standard);
    assert.deepEqual(stored.presets.absent, hiddenPreset);
    const changed = { presets: { standard: { ...next.presets.standard, groups: [{ ...old.groups[0], description: 'new description' }] } } };
    const rejected = await request(changed, 1);
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.message, /empty tool groups/);
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), stored);
    names.push('schedule_create');
    const restored = await request(changed, 1);
    assert.equal(restored.status, 200, JSON.stringify(restored));
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).presets.standard.groups[0].description, 'new description');
  } finally {
    for (const dispose of disposers) await dispose?.();
    if (original === undefined) delete process.env.DSH_TOOL_MANAGER_CONFIG; else process.env.DSH_TOOL_MANAGER_CONFIG = original;
    await rm(dir, { recursive: true, force: true });
  }
});
