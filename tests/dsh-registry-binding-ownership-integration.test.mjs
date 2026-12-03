import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.DSH_INTEGRATION_ROOT;
const historyKey = Symbol.for('dsh-tool-manager.preset-registry-history');

test('real registries distinguish a globally visible mount from binding ownership', { skip: !root, timeout: 30000 }, async () => {
  const load = name => import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const dist = process.env.DSH_TOOL_MANAGER_DIST || fileURLToPath(new URL('../dist/', import.meta.url));
  const [{ Context }, { default: Loader, Group }, { AgentLoop }, { AgentRegistry },
    { ToolRuntime }, { SystemPrompt }, { SessionStore }, { SessionProjectionRegistry },
    { default: JsonlPersistence }, { AgentPresetRegistry }, { scopeOf, scopeParentOf },
    { registryOwnsAgentBinding }, { ToolPolicyRuntime }] = await Promise.all([
    load('cordis'), load('cordis-plugin-loader'), load('dsh-agent-loop'), load('dsh-agent'),
    load('dsh-tools'), load('dsh-system-prompt'), load('dsh-session'), load('dsh-session-projection'),
    load('dsh-session-persistence-jsonl'), load('dsh-agent-preset-registry'), load('dsh-scope'),
    import(pathToFileURL(join(dist, 'preset-repair.js')).href), import(pathToFileURL(join(dist, 'runtime.js')).href),
  ]);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-binding-ownership-'));
  const previousHistory = globalThis[historyKey];
  delete globalThis[historyKey];
  const contexts = [];
  const disposers = [];
  let handle, runtime;
  try {
    // Independent Cordis roots isolate the services while sharing DSH's scope
    // ancestry and live mount tables, as concurrent registry instances do.
    async function makeHost(withAgent) {
      const ctx = new Context();
      contexts.push(ctx);
      ctx.baseUrl = pathToFileURL(`${root}/`).href;
      const plugins = [[Loader], [SessionProjectionRegistry]];
      if (withAgent) plugins.push([SystemPrompt], [ToolRuntime], [AgentRegistry], [SessionStore],
        [JsonlPersistence, { root: dir, compression: 'none' }]);
      for (const [plugin, config] of plugins) await ctx.plugin(plugin, config);
      ctx.get('loader').builtins.group = Group;
      if (withAgent) {
        ctx.provide('llm', { prepareCall() { throw Error('unexpected model call'); }, stream() { throw Error('unexpected model call'); } });
        await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
      }
      await ctx.plugin(AgentPresetRegistry, { default: 'standard' });
      const presets = ctx.get('agentPresets');
      assert.ok(presets instanceof AgentPresetRegistry);
      disposers.push(await presets.register({ id: 'standard', plugins: [] }));
      assert.equal((await presets.resolve('standard')).broken, undefined);
      return { ctx, presets };
    }

    const a = await makeHost(true);
    handle = await a.ctx.get('agents').create({ sessionId: 'ownership-test', meta: { agentPreset: 'standard' },
      setup: async agentCtx => { await a.presets.mount(agentCtx, 'standard'); } });
    const agent = handle.agent;
    const key = scopeOf(agent.ctx);
    assert.ok(key, 'real Agent carries a real DSH scope');
    const oldParent = scopeParentOf(key);
    assert.ok(oldParent);
    assert.equal(a.presets.composedPreset(agent.ctx), 'standard');
    assert.equal(registryOwnsAgentBinding(a.presets, agent), true);
    let active = a.presets;
    runtime = new ToolPolicyRuntime(a.ctx, () => active, { presets:{} });
    runtime.start();

    const b = await makeHost(false);
    assert.notEqual(a.presets.bindings, b.presets.bindings);
    assert.equal(scopeParentOf(key), oldParent, 'A’s mount is still attached');
    assert.equal(b.presets.composedPreset(agent.ctx), 'standard', 'mount lookup is process-wide, not registry ownership');
    assert.equal(registryOwnsAgentBinding(b.presets, agent), false);

    active = b.presets;
    await runtime.onPreStep({ agent }, () => ({ kind:'enter', messages:[] }));
    assert.notEqual(scopeParentOf(key), oldParent, 'pre-step repair moved scope ancestry to B’s revision');
    assert.equal(registryOwnsAgentBinding(b.presets, agent), true);
    assert.equal(b.presets.composedPreset(agent.ctx), 'standard');
    assert.equal(runtime.repairDiagnostics().attempts.at(-1)?.outcome, 're-attached');
  } finally {
    try {
      await handle?.dispose();
      await runtime?.dispose();
      for (const dispose of disposers.reverse()) await dispose();
      for (const ctx of contexts.reverse()) await ctx.fiber.dispose();
    } finally {
      if (previousHistory === undefined) delete globalThis[historyKey];
      else globalThis[historyKey] = previousHistory;
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// This file can use a temporary TypeScript output directory during isolated builds.
// With no integration root, the DSH packages and integration fixture are never loaded.
