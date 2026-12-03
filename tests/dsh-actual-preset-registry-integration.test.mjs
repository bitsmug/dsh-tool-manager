import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DefaultPresetMount, PresetSchemaProbe, createPresetCatalog } from '../dist/index.js';
import { ToolPolicyRuntime } from '../dist/runtime.js';
import { buildSnapshot } from '../dist/snapshot.js';
import { TOOL_MANAGER_ROOT_PROBE_SESSION_ID as id } from '../dist/types.js';

const root = process.env.DSH_INTEGRATION_ROOT;

test('real preset registry and Agent factory discover Team tools for two cold presets', { skip: !root, timeout: 30000 }, async () => {
  const load = name => import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { default: Loader, Group }, { AgentLoop }, { SessionStore },
    { AgentRegistry }, { ToolRuntime }, { SystemPrompt }, { SessionProjectionRegistry },
    { default: JsonlPersistence }, { AgentPresetRegistry }, { SubagentRuntime }, { TeamService }, teamTools] = await Promise.all([
    load('cordis'), load('cordis-plugin-loader'), load('dsh-agent-loop'),
    load('dsh-session'), load('dsh-agent'), load('dsh-tools'), load('dsh-system-prompt'),
    load('dsh-session-projection'), load('dsh-session-persistence-jsonl'),
    load('dsh-agent-preset-registry'), load('dsh-subagent'), load('dsh-experimental-agent-team'), load('dsh-experimental-tool-agent-team'),
  ]);
  // Synthetic preset declarations keep the test isolated from host-specific
  // tools, while mounting and switching still use the real preset registry.
  const definitions = ['minimal', 'ptc'].map(name => ({ id: name, plugins: [] }));
  const dir = await mkdtemp(join(tmpdir(), 'dsh-actual-preset-'));
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(`${root}/`).href;
  const plugins = [];
  const unregister = [];
  let probe, runtime, user;
  try {
    for (const [plugin, config] of [
      [Loader], [SystemPrompt], [ToolRuntime], [AgentRegistry], [SessionStore],
      [SessionProjectionRegistry], [JsonlPersistence, { root: dir, compression: 'none' }],
    ]) plugins.push(await ctx.plugin(plugin, config));
    ctx.get('loader').builtins.group = Group;
    ctx.provide('llm', { prepareCall() { throw new Error('unexpected model call'); }, stream() { throw new Error('unexpected model call'); } });
    plugins.push(await ctx.plugin(SubagentRuntime));
    const { default: ModelSelectionSettings } = await import(pathToFileURL(join(root, 'node_modules/@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js')).href);
    plugins.push(await ctx.plugin(ModelSelectionSettings));
    plugins.push(await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }));
    plugins.push(await ctx.plugin(TeamService));
    plugins.push(await ctx.plugin(teamTools));
    plugins.push(await ctx.plugin(AgentPresetRegistry, { default: 'minimal' }));
    const presets = ctx.get('agentPresets');
    const source = () => ctx.get('agentPresets');
    assert.ok(presets instanceof AgentPresetRegistry, 'must use the actual registry');
    assert.notEqual(source(), source(), 'real Cordis supplies fresh traced proxies');
    for (const definition of definitions) unregister.push(await presets.register(definition));
    const inventory = await presets.compositionInventory();
    assert.deepEqual(inventory.map(item => item.id).sort(), ['minimal', 'ptc']);
    assert.ok(inventory.every(item => !item.broken), JSON.stringify(inventory));
    probe = new PresetSchemaProbe(ctx, source, { sessionId: id, root: true });
    const defaultPreset = new DefaultPresetMount(source, message => { throw Error(message); });
    runtime = new ToolPolicyRuntime(ctx, source, { presets: {} });
    runtime.start();
    const catalog = createPresetCatalog({ defaultPreset, presets: source, probe,
      observed: preset => runtime.liveSessionSchemasFor(preset), liveCount: preset => runtime.catalogSessionCountFor(preset),
      recent: preset => runtime.recentSessionSchemasFor(preset), recentTruncated: preset => runtime.recentSessionTruncatedFor(preset) });
    await catalog.ensureAll();
    for (const name of ['minimal', 'ptc']) {
      assert.equal(catalog.probeStatusFor(name), 'ok');
      const names = new Set(catalog.probeSchemasFor(name).map(schema => schema.name));
      for (const expected of ['spawn_teammate','send_message','list_agents','wait_agent','interrupt_agent','team_task_create','team_task_list','team_task_get','team_task_update']) {
        assert.ok(names.has(expected), `${name}: actual Team tool ${expected} missing`);
      }
    }
    const first = ctx.get('agents').get(id);
    assert.ok(first, 'probe agent was actually published');
    await catalog.ensureAll();
    assert.equal(ctx.get('agents').get(id), first, 'same service instance must not restart the probe');
    user = await ctx.get('agents').create({ sessionId: 'real-user-test-session', meta:{agentPreset:'minimal'}, setup: async agentCtx => {
      await source().mount(agentCtx, 'minimal');
      agentCtx.get('tools').register({ name:'workspace_only_tool', description:'Only in a real session', parameters:{type:'object'}, output:{schema:{type:'object'},render:()=>[]}, execute:async()=>({}) });
    } });
    assert.ok(runtime.liveSessionSchemasFor('minimal').some(tool => tool.name === 'workspace_only_tool'));
    await catalog.ensure('minimal');
    await user.dispose(); user = undefined;
    assert.ok(runtime.recentSessionSchemasFor('minimal').some(tool => tool.name === 'workspace_only_tool'));
    await catalog.ensure('minimal');
    const snapshot = await buildSnapshot(source(), ctx.get('tools'), { presets:{} }, 1, 'isolated', catalog.liveSchemasFor, preset => runtime.liveSessionCountFor(preset), catalog.probeSchemasFor, catalog.probeStatusFor, catalog.recentSchemasFor, catalog.recentTruncatedFor);
    const view = snapshot.presets.find(preset => preset.id === 'minimal');
    assert.equal(view.catalogProbeStatus, 'ok');
    assert.equal(view.tools.find(tool => tool.name === 'workspace_only_tool')?.source, 'recent');
    assert.ok(view.tools.some(tool => tool.name === 'list_agents'));
  } finally {
    await user?.dispose();
    await probe?.dispose();
    await runtime?.dispose();
    for (const dispose of unregister.reverse()) await dispose();
    for (const plugin of plugins.reverse()) await plugin.dispose();
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
