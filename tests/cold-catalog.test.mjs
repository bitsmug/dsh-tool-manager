import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPresetCatalog, visiblePresetToolNames, assertNoEmptyGroups } from '../dist/index.js';
import { buildSnapshot } from '../dist/snapshot.js';

const schema = (name, description = name) => ({ name, description, parameters: {} });
function fixture() {
  let clock = 0, count = 0, live = [], owner;
  const calls = [];
  const lists = { minimal: [schema('team_task_create')], ptc: [schema('list_agents')] };
  const makeRegistry = () => ({ compositionInventory: async () => [{ id: 'minimal', isDefault: true }, { id: 'ptc', isDefault: false }], acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }) });
  owner = makeRegistry();
  const tools = { schemas: () => [schema('read')] };
  const probe = { async inspectCatalog(id) { calls.push(id); return lists[id]; } };
  const catalog = createPresetCatalog({ presets: () => owner, defaultPreset: { ensure: async () => {} }, probe, observed: () => live, liveCount: () => count, now: () => clock, cacheMs: 100 });
  return { catalog, tools, probe, lists, calls, get presets() { return owner; }, replace() { owner = makeRegistry(); }, advance() { clock += 101; }, useLive(tools) { count = tools ? 1 : 0; live = tools || []; } };
}

describe('cold preset root-probe catalog', () => {
  it('lists cold scoped tools with probe provenance and validates the same names', async () => {
    const h = fixture();
    await h.catalog.ensureAll();
    assert.deepEqual(h.calls, ['minimal', 'ptc']);
    const snapshot = await buildSnapshot(h.presets, h.tools, { presets: {} }, 0, 'memory', h.catalog.liveSchemasFor, () => 0, h.catalog.probeSchemasFor, h.catalog.probeStatusFor);
    assert.deepEqual(snapshot.presets.map(p => p.catalogProbeStatus), ['ok', 'ok']);
    assert.equal(snapshot.presets[0].tools.find(t => t.name === 'read').source, 'preset');
    assert.equal(snapshot.presets[0].tools.find(t => t.name === 'team_task_create').source, 'probe');
    assert.equal(snapshot.presets[1].tools.find(t => t.name === 'list_agents').source, 'probe');
    const settings = { presets: { minimal: { disabled: [], groups: [{ name: 'Team', patterns: ['team_task_create'] }] } } };
    await assert.doesNotReject(() => assertNoEmptyGroups(h.presets, h.tools, settings, undefined, id => visiblePresetToolNames(h.presets, h.tools, h.catalog, id)));
  });

  it('reuses bounded cache then replaces obsolete observations instead of accumulating them', async () => {
    const h = fixture();
    await h.catalog.ensure('minimal'); await h.catalog.ensure('minimal');
    assert.deepEqual(h.calls, ['minimal']);
    h.lists.minimal = [schema('new_tool')]; h.advance();
    await h.catalog.ensure('minimal');
    assert.deepEqual(h.catalog.probeSchemasFor('minimal').map(t => t.name), ['new_tool']);
    h.replace();
    assert.deepEqual(h.catalog.probeSchemasFor('minimal'), [], 'old registry observations are never shown');
    await h.catalog.ensure('minimal');
    assert.deepEqual(h.calls, ['minimal', 'minimal', 'minimal']);
  });

  it('invalidates a preset cache when its composition changes in the same registry', async () => {
    const h = fixture(); await h.catalog.ensure('minimal');
    h.lists.minimal = [schema('updated')];
    h.presets.compositionInventory = async () => [{ id: 'minimal', isDefault: true, rows: [{ moduleName: 'updated-plugin' }] }];
    await h.catalog.ensure('minimal');
    assert.deepEqual(h.calls, ['minimal', 'minimal']);
    assert.deepEqual(h.catalog.probeSchemasFor('minimal').map(t => t.name), ['updated']);
  });

  it('prefers current real sessions and refreshes the probe after they leave', async () => {
    const h = fixture();
    await h.catalog.ensure('minimal');
    h.useLive([schema('real_session')]); await h.catalog.ensure('minimal');
    assert.deepEqual(h.catalog.schemasFor('minimal').map(t => t.name), ['real_session']);
    assert.equal(h.catalog.probeStatusFor('minimal'), undefined);
    h.useLive(null); h.lists.minimal = [schema('after_exit')];
    await h.catalog.ensure('minimal');
    assert.deepEqual(h.catalog.schemasFor('minimal').map(t => t.name), ['after_exit']);
  });

  it('reports unavailable and failed probes without reusing a successful old catalog', async () => {
    const h = fixture(); await h.catalog.ensure('minimal');
    h.advance(); h.lists.minimal = undefined;
    await h.catalog.ensure('minimal');
    assert.equal(h.catalog.probeStatusFor('minimal'), 'unavailable');
    assert.match(h.catalog.probeErrorFor('minimal'), /Agent 或工具服务/);
    assert.deepEqual(h.catalog.probeSchemasFor('minimal'), []);
    h.advance(); h.probe.inspectCatalog = async () => { throw Error('probe failed'); };
    await h.catalog.ensure('minimal');
    assert.equal(h.catalog.probeStatusFor('minimal'), 'failed');
    assert.equal(h.catalog.probeErrorFor('minimal'), 'probe failed');
    const snapshot = await buildSnapshot(h.presets, h.tools, { presets:{} }, 0, 'memory', h.catalog.liveSchemasFor, () => 0, h.catalog.probeSchemasFor, h.catalog.probeStatusFor, undefined, undefined, h.catalog.probeErrorFor);
    assert.equal(snapshot.presets[0].catalogProbeError, 'probe failed');
    assert.deepEqual(h.catalog.probeSchemasFor('minimal'), []);
  });

  it('fails promptly on a stalled probe without indefinitely queuing more work', async () => {
    const owner = { compositionInventory: async () => [{ id: 'minimal' }] };
    let complete, calls = 0;
    const hold = new Promise(resolve => { complete = resolve; });
    const catalog = createPresetCatalog({ presets: owner, defaultPreset: { ensure: async () => {} }, observed: () => [], liveCount: () => 0, cacheMs: 0, probeTimeoutMs: 15, probe: { inspectCatalog: () => { calls++; return hold; } } });
    await catalog.ensure('minimal');
    assert.equal(calls, 1);
    await catalog.ensure('minimal');
    assert.equal(calls, 1, 'a timed-out operation prevents accumulating more probe requests');
    complete([schema('late')]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(catalog.probeSchemasFor('minimal'), [], 'a late result cannot enter the cache');
  });

  it('ignores an in-flight result from a replaced registry', async () => {
    const h = fixture(); let complete;
    h.probe.inspectCatalog = () => new Promise(resolve => { complete = resolve; });
    const pending = h.catalog.ensure('minimal');
    await new Promise(resolve => setImmediate(resolve));
    h.replace(); complete([schema('retired_tool')]); await pending;
    assert.deepEqual(h.catalog.probeSchemasFor('minimal'), []);
  });
});
