import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolPolicyRuntime } from "../dist/runtime.js";
import { createPresetCatalog, visiblePresetToolNames, assertNoEmptyGroups } from "../dist/index.js";
import { buildSnapshot } from "../dist/snapshot.js";
import { TOOL_MANAGER_PROBE_SESSION_ID, TOOL_MANAGER_ROOT_PROBE_SESSION_ID } from "../dist/types.js";

const schema = (name, description = name) => ({ name, description, parameters: { type: "object" } });

function setup() {
  const handlers = new Map();
  const makeRegistry = () => ({ composedPreset: ctx => ctx.preset, async compositionInventory() { return [{ id:'standard', isDefault:true }]; }, async acquireScope() { return { key:{}, async [Symbol.asyncDispose]() {} }; } });
  let registry = makeRegistry();
  const hostTools = { schemas: () => [], register: () => () => {} };
  const context = {
    get: key => key === "tools" ? hostTools : key === "agents" ? { list: () => [] } : undefined,
    on: (event, callback) => handlers.set(event, callback),
  };
  // A new tracing wrapper on every read must not be mistaken for a reload.
  const source = () => new Proxy(registry, { get: (target, key) => key === Symbol.for("cordis.original") ? target : target[key] });
  const runtime = new ToolPolicyRuntime(context, source, { presets: {} });
  runtime.start();
  return {
    runtime,
    source,
    change() { handlers.get('tools/change')(); },
    replaceRegistry() { registry = makeRegistry(); },
    add(id, schemas, preset = "standard") {
      const tools = { schemas: () => schemas, restrict: () => () => {} };
      const agent = { id, ctx: { preset, get: key => key === "tools" ? tools : undefined, on: () => () => {} } };
      handlers.get("agent/created")({ agent });
      const close = () => handlers.get("agent/disposed")({ agent });
      close.agent = agent;
      return close;
    },
  };
}

test("recent snapshots are newest first, isolated, replaced by id and bounded to five", async () => {
  const { runtime, add } = setup();
  const original = schema("one", "old");
  add("one", [schema("shared", "old"), original])();
  original.description = "mutated";
  add("two", [schema("shared", "new"), schema("two")])();
  assert.deepEqual(runtime.recentSessionSchemasFor("standard").map(s => [s.name, s.description]), [["shared", "new"], ["two", "two"], ["one", "old"]]);
  const result = runtime.recentSessionSchemasFor("standard");
  result[0].parameters.type = "mutated";
  assert.equal(runtime.recentSessionSchemasFor("standard")[0].parameters.type, "object");
  add("one", [schema("replacement")])();
  assert.deepEqual(runtime.recentSessionSchemasFor("standard").map(s => s.name), ["replacement", "shared", "two"]);
  for (let i = 3; i <= 6; i++) add(String(i), [schema(`tool${i}`)])();
  assert.deepEqual(runtime.recentSessionSchemasFor("standard").map(s => s.name), ["tool6", "tool5", "tool4", "tool3", "replacement"]);
  assert.deepEqual(runtime.liveSessionSchemasFor("standard"), []);
  await runtime.dispose();
});

test("TTL is enforced on read, probes excluded, and actual registry replacement clears snapshots", async () => {
  const realNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const { runtime, add, replaceRegistry } = setup();
    add(TOOL_MANAGER_PROBE_SESSION_ID, [schema("probe")])();
    add(TOOL_MANAGER_ROOT_PROBE_SESSION_ID, [schema("root_probe")])();
    add("first", [schema("first")])();
    now += 1000;
    add("second", [schema("second")])();
    now += 24 * 60 * 60 * 1000 - 1000;
    assert.deepEqual(runtime.recentSessionSchemasFor("standard").map(s => s.name), ["second"]);
    replaceRegistry();
    assert.deepEqual(runtime.recentSessionSchemasFor("standard"), []);
    assert.equal(runtime.recentSessionTruncatedFor("standard"), false);
    await runtime.dispose();
  } finally { Date.now = realNow; }
});

test("registry replacement cannot reintroduce a retired Session baseline on disposal", async () => {
  const { runtime, add, replaceRegistry } = setup();
  const close = add('old-session', [schema('old-only')]);
  replaceRegistry();
  assert.deepEqual(runtime.recentSessionSchemasFor('standard'), []);
  close();
  assert.deepEqual(runtime.recentSessionSchemasFor('standard'), []);
  await runtime.dispose();
});

test("a live Session whose registry binding is lost cannot suppress cold probing", async () => {
  const { runtime, add, change, replaceRegistry, source } = setup();
  const tools = [schema('old-tool')];
  const close = add('orphaned', tools, 'standard');
  replaceRegistry();
  source().composedPreset = () => undefined;
  tools.splice(0);
  change();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.liveSessionCountFor('standard'), 1, 'the live Session still exists');
  assert.equal(runtime.catalogSessionCountFor('standard'), 0);
  let calls = 0;
  const catalog = createPresetCatalog({ presets:source, defaultPreset:{ensure:async()=>{}}, observed:id=>runtime.liveSessionSchemasFor(id), liveCount:id=>runtime.catalogSessionCountFor(id), probe:{inspectCatalog:async()=>{ calls++; return [schema('probe-tool')]; }} });
  await catalog.ensure('standard');
  assert.equal(calls, 1);
  assert.ok(catalog.schemasFor('standard').some(item => item.name === 'probe-tool'));
  close();
  await runtime.dispose();
});

test("disposal captures tools registered before the queued baseline refresh", async () => {
  const { runtime, add, change } = setup();
  const tools = [schema('initial')];
  const close = add('user-session', tools);
  tools.push(schema('late'));
  change();
  close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.recentSessionSchemasFor('standard').map(item => item.name), ['initial', 'late']);
  await runtime.dispose();
});

test("a live preset switch does not expose the old baseline before refresh", async () => {
  const { runtime, add, change } = setup();
  const tools = [schema('only_A')];
  const close = add('live-switcher', tools, 'A');
  close.agent.ctx.preset = 'B';
  tools.splice(0, 1, schema('only_B'));
  change();
  assert.deepEqual(runtime.liveSessionSchemasFor('B'), []);
  assert.equal(runtime.liveSessionCountFor('B'), 1);
  assert.equal(runtime.catalogSessionCountFor('B'), 0, 'unsettled baseline does not suppress a cold probe');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.liveSessionSchemasFor('B').map(item => item.name), ['only_B']);
  assert.equal(runtime.liveSessionCountFor('B'), 1);
  close();
  await runtime.dispose();
});

test("a real pre-step confirms an unchanged tool surface after a preset switch", async () => {
  const { runtime, add, change } = setup();
  const tools = [schema('shared_workspace_tool')];
  const close = add('shared-switcher', tools, 'A');
  close.agent.ctx.preset = 'B';
  change();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.liveSessionSchemasFor('B'), []);
  await runtime.onPreStep({agent:close.agent}, () => ({kind:'enter',messages:[]}));
  assert.deepEqual(runtime.liveSessionSchemasFor('B').map(item => item.name), ['shared_workspace_tool']);
  assert.equal(runtime.liveSessionCountFor('B'), 1);
  close();
  await runtime.dispose();
});

test("preset metadata changes before scoped tools settle without relabelling the old baseline", async () => {
  const { runtime, add, change } = setup();
  const tools = [schema('only_A')];
  const close = add('slow-switcher', tools, 'A');
  close.agent.ctx.preset = 'B';
  change();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.liveSessionSchemasFor('B'), []);
  assert.equal(runtime.liveSessionCountFor('B'), 1);
  assert.equal(runtime.catalogSessionCountFor('B'), 0);
  tools.splice(0, 1, schema('only_B'));
  close();
  assert.deepEqual(runtime.recentSessionSchemasFor('B').map(item => item.name), ['only_B']);
  await runtime.dispose();
});

test("a preset switch before refresh never attributes the old baseline to the new preset", async () => {
  const { runtime, add, change } = setup();
  const tools = [schema('only_A')];
  const close = add('switcher', tools, 'A');
  close.agent.ctx.preset = 'B';
  tools.splice(0, 1, schema('only_B'));
  change(); close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.recentSessionSchemasFor('B').map(item => item.name), ['only_B']);
  assert.deepEqual(runtime.recentSessionSchemasFor('A'), []);
  await runtime.dispose();
});

test("a closed Session remains configurable as a clearly historical tool when probing is unavailable", async () => {
  const { runtime, add, source } = setup();
  add('recent-session', [schema('team_task_create'), schema('read')])();
  const tools = { schemas: () => [schema('read')] };
  const catalog = createPresetCatalog({
    presets: source, defaultPreset: { ensure: async () => {} }, probe: { inspectCatalog: async () => undefined },
    liveCount: id => runtime.catalogSessionCountFor(id), observed: id => runtime.liveSessionSchemasFor(id),
    recent: id => runtime.recentSessionSchemasFor(id), recentTruncated: id => runtime.recentSessionTruncatedFor(id),
  });
  await catalog.ensure('standard');
  const snapshot = await buildSnapshot(source(), tools, { presets: {} }, 0, 'memory', catalog.liveSchemasFor, id => runtime.liveSessionCountFor(id), catalog.probeSchemasFor, catalog.probeStatusFor, catalog.recentSchemasFor, catalog.recentTruncatedFor);
  assert.equal(snapshot.presets[0].catalogProbeStatus, 'unavailable');
  assert.equal(snapshot.presets[0].tools.find(item => item.name === 'team_task_create')?.source, 'recent');
  assert.equal(snapshot.presets[0].tools.find(item => item.name === 'read')?.source, 'preset');
  assert.equal(snapshot.presets[0].recentSessionTruncated, false);
  const settings = { presets: { standard: { disabled: [], groups: [{ name: 'Team', patterns: ['team_task_create'] }] } } };
  await assert.doesNotReject(() => assertNoEmptyGroups(source(), tools, settings, undefined, id => visiblePresetToolNames(source(), tools, catalog, id)));
  await runtime.dispose();
});

test("snapshot limits count and UTF-8 bytes and reports omissions", async () => {
  const { runtime, add } = setup();
  add("many", Array.from({ length: 513 }, (_, i) => schema(`n${i}`)))();
  assert.equal(runtime.recentSessionSchemasFor("standard").length, 512);
  assert.equal(runtime.recentSessionTruncatedFor("standard"), true);
  add("many", [schema("huge", "界".repeat(100000)), schema("small")])();
  assert.deepEqual(runtime.recentSessionSchemasFor("standard").map(s => s.name), ["small"]);
  assert.equal(runtime.recentSessionTruncatedFor("standard"), true);
  add("many", [schema("complete")])();
  assert.equal(runtime.recentSessionTruncatedFor("standard"), false);
  await runtime.dispose();
});
