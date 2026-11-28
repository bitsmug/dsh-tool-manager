import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as yaml from 'yaml';
import { apply } from '../dist/index.js';
import { createPreset } from '../dist/preset-create.js';

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'tm-delete-'));
  const old = process.env.DSH_TOOL_MANAGER_CONFIG;
  process.env.DSH_TOOL_MANAGER_CONFIG = join(dir, 'config.json');
  await writeFile(join(dir, 'config.json'), JSON.stringify({ presets: { copy: { disabled: ['read'], groups: [] } } }));
  const root = join(dir, 'tool-manager-presets'); await mkdir(root);
  const seed = await createPreset({ yaml, agentPresets: { list: async () => [], readDocument: async id => ({ agentPreset: id, content: '- name: test-plugin\n' }) }, pluginManager: { installBundle: async () => ({ application: 'applied' }) } }, { directory: root, sourceId: 'standard', id: 'copy', name: 'Copy' });
  assert.equal(seed.ok, true);
  const routes = new Map(), disposers = [];
  const ids = ['standard', 'copy'];
  const live = [];
  let removes = 0, application = 'applied', isDefault = false, foreign = false;
  const bundle = { name: '@local/dsh-preset-copy', installed: true, removable: true, rows: [{ rowId: 'preset-copy', moduleName: '@deepseek-ai/dsh-agent-preset' }], overrides: [] };
  const presets = {
    compositionInventory: async () => ids.map(id => ({ id, isDefault: id === (isDefault ? 'copy' : 'standard') })),
    acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }),
    composedPreset: ctx => ctx.preset,
    mount: async () => {}, recompose: async () => {},
  };
  const tools = { schemas: () => [{ name: 'read', description: '', parameters: {} }], register: () => () => {}, restrict: () => () => {} };
  const manager = { listBundles: async () => foreign ? [] : [bundle], async removeBundle(name) { removes++; assert.equal(name, bundle.name); if (application === 'applied') ids.splice(ids.indexOf('copy'), 1); return { application }; } };
  const webServer = { register(route) { routes.set(route.path, route.handler); } };
  const context = { get(name) { return ({ agentPresets: presets, tools, agents: { list: () => live }, pluginManager: manager, webServer })[name]; }, on() { return () => {}; }, inject(_deps, fn) { fn(this); }, effect(fn) { disposers.push(fn()); } };
  async function request(path, data, method = 'POST') {
    const req = Readable.from(data ? [JSON.stringify(data)] : []); req.method = method;
    return new Promise(resolve => routes.get('/tool-manager/api/' + path)(req, { setHeader() {}, end(body) { resolve({ status: this.statusCode, body: JSON.parse(body) }); } }));
  }
  try {
    apply(context);
    await run({ request, live, config: () => readFile(join(dir, 'config.json'), 'utf8').then(JSON.parse), removes: () => removes, setApplication: v => { application = v; }, setDefault: v => { isDefault = v; }, setForeign: v => { foreign = v; }, bundlePath: seed.directory });
  } finally {
    for (const dispose of disposers) await dispose?.();
    if (old === undefined) delete process.env.DSH_TOOL_MANAGER_CONFIG; else process.env.DSH_TOOL_MANAGER_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  }
}

test('deletes only owned preset and removes its policy after applied', async () => fixture(async f => {
  const snapshot = await f.request('snapshot', undefined, 'GET');
  assert.equal(snapshot.body.presets.find(p => p.id === 'copy').managedByToolManager, true);
  assert.equal(snapshot.body.presets.find(p => p.id === 'standard').managedByToolManager, false);
  const result = await f.request('delete-preset', { id: 'copy', expectedRevision: 0 });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.body.application, 'applied');
  assert.equal(result.body.snapshot.presets.some(p => p.id === 'copy'), false);
  assert.equal(Object.hasOwn((await f.config()).presets, 'copy'), false);
  assert.equal(f.removes(), 1);
  assert.ok(await readFile(join(f.bundlePath, 'package.json')));
}));

test('rejects defaults, unowned, live sessions, and stale revision', async () => fixture(async f => {
  f.setDefault(true); assert.equal((await f.request('delete-preset', { id: 'copy', expectedRevision: 0 })).status, 400); f.setDefault(false);
  f.setForeign(true); assert.equal((await f.request('delete-preset', { id: 'copy', expectedRevision: 0 })).status, 400); f.setForeign(false);
  f.live.push({ id: 'live', ctx: { preset: 'copy' } }); assert.equal((await f.request('delete-preset', { id: 'copy', expectedRevision: 0 })).status, 400); f.live.length = 0;
  assert.equal((await f.request('delete-preset', { id: 'copy', expectedRevision: 999 })).status, 400);
  assert.equal(f.removes(), 0);
  assert.ok((await f.config()).presets.copy);
}));

test('keeps policy when removal needs restart or fails', async () => fixture(async f => {
  f.setApplication('restart-required');
  const deferred = await f.request('delete-preset', { id: 'copy', expectedRevision: 0 });
  assert.equal(deferred.status, 200, JSON.stringify(deferred));
  assert.equal(deferred.body.application, 'restart-required');
  assert.ok((await f.config()).presets.copy);
  f.setApplication('failed');
  assert.equal((await f.request('delete-preset', { id: 'copy', expectedRevision: 0 })).status, 400);
  assert.ok((await f.config()).presets.copy);
}));
