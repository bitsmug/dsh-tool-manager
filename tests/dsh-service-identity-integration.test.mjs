import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createPresetCatalog, DefaultPresetMount, PresetSchemaProbe } from '../dist/index.js';
import { serviceIdentity } from '../dist/dsh.js';

const install = process.env.DSH_INTEGRATION_ROOT;
test('real Cordis service proxies keep probe/cache identity stable until provider replacement', { skip: !install }, async () => {
  const { Context, Service } = await import(pathToFileURL(`${install}/node_modules/@deepseek-ai/cordis/lib/index.js`).href);
  const root = new Context();
  let creates = 0, disposes = 0, mounts = 0;
  const schema = name => ({ name, description: name, parameters: {} });
  class Registry extends Service {
    constructor(ctx) { super(ctx, 'agentPresets'); this.preset = undefined; }
    async compositionInventory() { return [{ id: 'minimal', isDefault: true }, { id: 'ptc', isDefault: false }]; }
    async acquireScope() { mounts++; return { key: {}, async [Symbol.asyncDispose]() {} }; }
    async mount(_ctx, preset) { this.preset = preset; }
    async recompose(_ctx, preset) { this.preset = preset; }
    composedPreset() { return this.preset; }
  }
  const fakeAgent = { id:'tool-manager-root-probe-internal-v1', ctx:{ get:()=>({ schemas:()=>[schema('team_task_list')] }) } };
  root.provide('agents', { list:()=>[], async create(options) { creates++; await options.setup(fakeAgent.ctx, fakeAgent); return { agent:fakeAgent, async dispose() { disposes++; } }; }, async resume() { throw Error('unexpected resume'); } });
  root.provide('sessionPersistence', { stat:async()=>undefined });
  let provider = await root.plugin(Registry);
  const getPresets = () => root.get('agentPresets');
  const mount = new DefaultPresetMount(getPresets, error => { throw Error(error); });
  const probe = new PresetSchemaProbe(root, getPresets, { sessionId:fakeAgent.id, root:true });
  const catalog = createPresetCatalog({ presets:getPresets, defaultPreset:mount, probe, liveCount:()=>0, observed:()=>[] });
  try {
    const first = getPresets(), another = getPresets();
    assert.notEqual(first, another, 'real Cordis get produces fresh traced wrappers');
    assert.equal(serviceIdentity(first), serviceIdentity(another));
    await catalog.ensureAll();
    assert.equal(catalog.probeStatusFor('minimal'), 'ok');
    assert.equal(catalog.probeStatusFor('ptc'), 'ok');
    assert.deepEqual(catalog.probeSchemasFor('minimal').map(s=>s.name), ['team_task_list']);
    assert.equal(creates, 1, 'both presets share the fixed probe Agent');
    assert.equal(disposes, 0, 'different wrappers do not trigger a rebind');
    assert.equal(mounts, 1, 'default preset is prepared once per real service');
    await catalog.ensureAll();
    assert.equal(creates, 1);
    assert.equal(mounts, 1);
    await provider.dispose();
    provider = await root.plugin(Registry);
    assert.notEqual(serviceIdentity(first), serviceIdentity(getPresets()));
    assert.deepEqual(catalog.probeSchemasFor('minimal'), [], 'provider replacement drops old observations');
    await catalog.ensureAll();
    assert.equal(creates, 2, 'a real replacement rebinds the probe');
    assert.equal(disposes, 1);
    assert.equal(catalog.probeStatusFor('minimal'), 'ok');
    assert.equal(mounts, 2);
  } finally { await probe.dispose(); await provider.dispose(); }
});
