import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../dist/index.js';

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'tm-recreate-'));
  const original = process.env.DSH_TOOL_MANAGER_CONFIG;
  const configPath = join(dir, 'config.json');
  process.env.DSH_TOOL_MANAGER_CONFIG = configPath;
  const oldPolicy = { disabled: ['old'], groups: [] };
  await writeFile(configPath, JSON.stringify({ presets: { copy: oldPolicy } }));
  const ids = ['standard'], routes = new Map(), disposers = [], agents = [];
  let bundles = [], source = '- name: test-plugin\n', installs = 0;
  const presets = {
    list: async () => ids.map(id => ({ id })),
    readDocument: async id => ({ agentPreset: id, content: source }),
    compositionInventory: async () => ids.map(id => ({ id, isDefault: id === 'standard' })),
    acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }),
    composedPreset: ctx => ctx.preset, mount: async () => {}, recompose: async () => {},
  };
  const tools = { schemas: () => [{ name: 'read', description: '', parameters: {} }], register: () => () => {}, restrict: () => () => {} };
  const manager = { listBundles: async () => bundles, async installBundle() { installs++; ids.push('copy'); return { application: 'applied' }; } };
  const webServer = { register(route) { routes.set(route.path, route.handler); } };
  const context = { get(name) { return ({ agentPresets: presets, tools, agents: { list: () => agents }, pluginManager: manager, webServer })[name]; }, on() { return () => {}; }, inject(_deps, fn) { fn(this); }, effect(fn) { disposers.push(fn()); } };
  const request = async () => {
    const payload = { baseId: 'standard', id: 'copy', name: 'Copy', policy: { disabled: ['read'], groups: [] }, expectedRevision: 0 };
    const req = Readable.from([JSON.stringify(payload)]); req.method = 'POST';
    return new Promise(resolve => routes.get('/tool-manager/api/create-preset')(req, { setHeader() {}, end(body) { resolve({ status: this.statusCode, body: JSON.parse(body) }); } }));
  };
  try {
    apply(context);
    await run({ request, agents, ids, config: async () => JSON.parse(await readFile(configPath, 'utf8')), oldPolicy, installs: () => installs, setBundles: value => { bundles = value; }, setSource: value => { source = value; } });
  } finally {
    for (const dispose of disposers) await dispose?.();
    if (original === undefined) delete process.env.DSH_TOOL_MANAGER_CONFIG; else process.env.DSH_TOOL_MANAGER_CONFIG = original;
    await rm(dir, { recursive: true, force: true });
  }
}

test('recreates a removed preset and replaces its orphan policy', async () => fixture(async f => {
  const result = await f.request();
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual((await f.config()).presets.copy.disabled, ['read']);
  assert.equal(f.installs(), 1);
}));

test('does not replace an orphan policy while an agent or bundle still uses the identity', async () => fixture(async f => {
  f.agents.push({ id: 'session', ctx: { preset: 'copy' } });
  assert.match((await f.request()).body.message, /会话/);
  f.agents.length = 0;
  f.setBundles([{ name: '@local/dsh-preset-copy', installed: true, rows: [] }]);
  assert.match((await f.request()).body.message, /bundle/);
  f.setBundles([{ name: 'other', enabled: true, rows: [{ rowId: 'preset-copy' }] }]);
  assert.match((await f.request()).body.message, /bundle/);
  assert.deepEqual((await f.config()).presets.copy, f.oldPolicy);
  assert.equal(f.installs(), 0);
}));

test('restores the orphan policy if validation fails before installation', async () => fixture(async f => {
  f.setSource('- name: ../unsafe\n');
  const result = await f.request();
  assert.equal(result.status, 400);
  assert.deepEqual((await f.config()).presets.copy, f.oldPolicy);
  assert.equal(f.installs(), 0);
}));

test('still rejects an existing preset', async () => fixture(async f => {
  f.ids.push('copy');
  assert.match((await f.request()).body.message, /已存在/);
  assert.deepEqual((await f.config()).presets.copy, f.oldPolicy);
  assert.equal(f.installs(), 0);
}));
