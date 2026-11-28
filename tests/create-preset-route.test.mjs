import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../dist/index.js';

test('create route persists policy before installation and publishes a preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-route-'));
  const original = process.env.DSH_TOOL_MANAGER_CONFIG;
  process.env.DSH_TOOL_MANAGER_CONFIG = join(dir, 'config.json');
  const routes = new Map();
  const ids = ['standard'];
  const disposers = [];
  const presets = {
    list: async () => ids.map(id => ({ id })),
    readDocument: async id => ({ agentPreset: id, content: '- name: test-plugin\n' }),
    compositionInventory: async () => ids.map(id => ({ id, isDefault: id === 'standard' })),
    acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }),
    composedPreset: () => undefined,
    mount: async () => {}, recompose: async () => {},
  };
  const tools = { schemas: () => [{ name: 'read', description: '', parameters: {} }], register: () => () => {}, restrict: () => () => {} };
  const manager = { async installBundle() {
    const saved = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(saved.presets.copy.disabled, ['read']);
    ids.push('copy');
    return { application: 'applied' };
  } };
  const webServer = { register(route) { routes.set(route.path, route.handler); } };
  const context = {
    get(name) { return ({ agentPresets: presets, tools, agents: { list: () => [] }, pluginManager: manager, webServer })[name]; },
    on() { return () => {}; },
    inject(_deps, fn) { fn(this); },
    effect(fn) { disposers.push(fn()); },
  };
  try {
    apply(context);
    const payload = { baseId: 'standard', id: 'copy', name: 'Copy', policy: { disabled: ['read'], groups: [] }, expectedRevision: 0 };
    const req = Readable.from([JSON.stringify(payload)]); req.method = 'POST';
    const response = await new Promise(resolve => routes.get('/tool-manager/api/create-preset')(req, { setHeader() {}, end(body) { resolve({ status: this.statusCode, body: JSON.parse(body) }); } }));
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.deepEqual(response.body.snapshot.presets.find(p => p.id === 'copy').policy.disabled, ['read']);
  } finally {
    for (const dispose of disposers) await dispose?.();
    if (original === undefined) delete process.env.DSH_TOOL_MANAGER_CONFIG; else process.env.DSH_TOOL_MANAGER_CONFIG = original;
    await rm(dir, { recursive: true, force: true });
  }
});
