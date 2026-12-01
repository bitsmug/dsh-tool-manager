import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ToolPolicyRuntime } from '../dist/runtime.js';
import { buildSnapshot } from '../dist/snapshot.js';

// Opt in, as in dsh-legacy-integration.test.mjs; no profile or user files are used.
const root = process.env.DSH_INTEGRATION_ROOT;
test('real DSH scopes and agent registry distinguish preset and live catalog sources', { skip: !root }, async () => {
  assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, '0.2.0-rc.2');
  const load = name => import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { SystemPrompt }, { ToolRuntime }, { AgentRegistry }, { createScope }] = await Promise.all([
    load('cordis'), load('dsh-system-prompt'), load('dsh-tools'), load('dsh-agent'), load('dsh-scope'),
  ]);
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(AgentRegistry);
  const tools = ctx.get('tools');
  const agents = ctx.get('agents');
  const standingKey = {};
  const standing = createScope(ctx, standingKey);
  const agent = { id: 'catalog-integration', session: { id: 'catalog-integration', seq: 0, surface: { nodes: [] }, eventAt: () => undefined } };
  const local = createScope(ctx, agent, { parent: standingKey });
  agent.ctx = local.ctx;
  const definition = (name, description) => ({ name, description, parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) });
  standing.ctx.get('tools').register(definition('preset_tool', 'standing definition'));
  local.ctx.get('tools').register(definition('local_tool', 'agent-local definition'));
  // Construct the two real scope layers directly: the production preset registry
  // requires Loader and session projections, and the loop factory requires the
  // session/LLM stack. This adapter replaces only their composition bookkeeping;
  // all tool registrations, lookup, AgentRegistry events and disposal are real.
  const presets = {
    composedPreset: scoped => scoped === local.ctx ? 'standard' : undefined,
    compositionInventory: async () => [{ id: 'standard', isDefault: true }],
    acquireScope: async () => ({ key: standingKey, async [Symbol.asyncDispose]() {} }),
  };
  const runtime = new ToolPolicyRuntime(ctx, presets, { presets: {} });
  let detach;
  try {
    runtime.start();
    detach = agents.enter(agent, undefined);
    await agents.announce(agent, 'startup');
    assert.equal(agents.get(agent.id), agent);
    // The manager adds its own global discovery tool, which is not catalogued.
    const names = schemas => schemas.map(item => item.name).filter(name => name !== 'tool_list');
    assert.deepEqual(names(tools.schemas(standingKey)), ['preset_tool']);
    assert.deepEqual(names(tools.schemas(agent)), ['preset_tool', 'local_tool']);
    assert.deepEqual(names(runtime.liveSessionSchemasFor('standard')), ['preset_tool', 'local_tool']);
    const snapshot = await buildSnapshot(presets, tools, { presets: {} }, 0, 'in-memory', id => runtime.liveSessionSchemasFor(id), id => runtime.liveSessionCountFor(id));
    assert.equal(snapshot.presets[0].broken, undefined);
    assert.equal(snapshot.presets[0].liveSessionCount, 1);
    assert.deepEqual(snapshot.presets[0].tools.map(({ name, source }) => ({ name, source })), [
      { name: 'preset_tool', source: 'preset' },
      { name: 'local_tool', source: 'session' },
    ]);
    // Real tools/change after agent/created must refresh the catalog too.
    for (const name of ['late_one', 'late_two', 'late_three']) local.ctx.get('tools').register(definition(name, 'registered after creation'));
    await new Promise(resolve => setImmediate(resolve));
    const refreshed = await buildSnapshot(presets, tools, { presets: {} }, 0, 'in-memory', id => runtime.liveSessionSchemasFor(id));
    assert.deepEqual(refreshed.presets[0].tools.map(item => item.name), ['preset_tool', 'local_tool', 'late_one', 'late_two', 'late_three']);
    detach();
    detach = undefined;
    assert.equal(agents.get(agent.id), undefined);
    assert.deepEqual(runtime.liveSessionSchemasFor('standard'), []);
    assert.equal(runtime.liveSessionCountFor('standard'), 0);
    const after = await buildSnapshot(presets, tools, { presets: {} }, 0, 'in-memory', id => runtime.liveSessionSchemasFor(id));
    assert.deepEqual(after.presets[0].tools.map(({ name, source }) => ({ name, source })), [{ name: 'preset_tool', source: 'preset' }]);
  } finally {
    detach?.();
    await runtime.dispose();
    await local.dispose();
    await standing.dispose();
  }
});
