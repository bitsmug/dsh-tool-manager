import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PresetSchemaProbe, createPresetCatalog, visiblePresetToolNames, assertNoEmptyGroups } from '../dist/index.js';
import { buildSnapshot } from '../dist/snapshot.js';
import { ToolPolicyRuntime } from '../dist/runtime.js';
import { TOOL_MANAGER_ROOT_PROBE_SESSION_ID } from '../dist/types.js';

// Opt-in isolated runtime: no profile, network, tool execution, or disk-backed sessions.
const root = process.env.DSH_INTEGRATION_ROOT;
test('cold probe is a registry root and Team lead with scoped Team schemas', { skip: !root }, async () => {
  assert.equal(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, '0.2.0-rc.2');
  const load = name => import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { SystemPrompt }, { ToolRuntime }, { AgentRegistry }, { createScope }, { TeamService }, teamTools] = await Promise.all([
    load('cordis'), load('dsh-system-prompt'), load('dsh-tools'), load('dsh-agent'), load('dsh-scope'),
    load('dsh-experimental-agent-team'), load('dsh-experimental-tool-agent-team'),
  ]);
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(AgentRegistry);
  // TeamService's unrelated journal/recovery dependencies are inert in-memory stubs.
  ctx.provide('sessions', {});
  ctx.provide('sessionPersistence', { stat: async () => undefined });
  ctx.provide('subagents', {});
  ctx.provide('sessionProjections', { register: () => () => {}, stateOf: () => ({ members: [], messages: [], tasks: [] }) });
  await ctx.plugin(TeamService);
  await ctx.plugin(teamTools);
  const agents = ctx.get('agents');
  const tools = ctx.get('tools');
  const teams = ctx.get('agentTeams');
  const seen = [];
  ctx.on('agent/created', ({ agent }) => { seen.push(agent.id); });
  let agent;
  let scoped;
  let detach;
  let request;
  let mounted;
  const presets = {
    composedPreset: () => mounted,
    compositionInventory: async () => [{ id: 'minimal', isDefault: true }, { id: 'ptc', isDefault: false }],
    acquireScope: async () => ({ key: {}, async [Symbol.asyncDispose]() {} }),
    mount: async (_ctx, id) => { mounted = id; },
    recompose: async (_ctx, id) => { mounted = id; },
  };
  // Substitute only agent factory/persistence and preset composition. Registry,
  // scope, Team membership, Team tool plugin and tool schema lookup are real.
  const facade = {
    get(name) {
      if (name === 'sessionPersistence') return ctx.get(name);
      if (name !== 'agents') return ctx.get(name);
      return {
        list: () => agents.list(),
        async create(req) {
          request = req;
          agent = { id: req.sessionId, session: {
            id: req.sessionId, header: { id: req.sessionId, meta: req.meta },
            inheritedEventCount: 0, snapshotEvents: () => [], seq: 0,
            surface: { nodes: [] }, eventAt: () => undefined,
          } };
          scoped = createScope(ctx, agent);
          // The real factory supplies an injected Agent context; expose only the
          // two injected service properties needed by the Team tool plugin.
          agent.ctx = new Proxy(scoped.ctx, { get(target, key, receiver) {
            if (key === 'systemPrompt' || key === 'tools') return target.get(key);
            return Reflect.get(target, key, receiver);
          } });
          await req.setup(agent.ctx, agent);
          detach = agents.enter(agent, undefined);
          await agents.announce(agent, 'startup');
          return { agent, async dispose() { detach(); detach = undefined; await scoped.dispose(); } };
        },
        async resume() { throw new Error('unexpected resume'); },
      };
    },
  };
  const probe = new PresetSchemaProbe(facade, presets, { sessionId: TOOL_MANAGER_ROOT_PROBE_SESSION_ID, root: true });
  const runtime = new ToolPolicyRuntime(ctx, presets, { presets: { minimal: { disabled: ['list_agents'], groups: [] } } });
  runtime.start();
  try {
    assert.deepEqual(agents.list(), []);
    assert.deepEqual(agents.roots(), []);
    const schemas = await probe.inspect('minimal');
    assert.equal(request.sessionId, TOOL_MANAGER_ROOT_PROBE_SESSION_ID);
    assert.equal(request.sessionId, 'tool-manager-root-probe-internal-v1');
    assert.deepEqual(request.meta, { agentPreset: 'minimal' });
    assert.equal(request.parentAgent, undefined);
    assert.deepEqual(seen, [TOOL_MANAGER_ROOT_PROBE_SESSION_ID]);
    assert.deepEqual(agents.roots(), [agent]);
    assert.equal(runtime.liveSessionCountFor('minimal'), 0, 'the probe is not reported as a user session');
    const membership = teams.tryMembership(agent);
    assert.equal(membership?.root, agent);
    assert.equal(membership?.role, 'lead');
    assert.equal(membership?.id, TOOL_MANAGER_ROOT_PROBE_SESSION_ID);
    const names = schemas.map(schema => schema.name);
    for (const name of ['spawn_teammate', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) {
      assert.ok(names.includes(name), `missing ${name}; probe schemas: ${names.join(', ')}`);
    }
    assert.ok(!tools.schemas().some(schema => schema.name === 'list_agents'), 'Team tools are scoped, not standing');
    assert.ok(tools.schemas(agent).some(schema => schema.name === 'list_agents'));
    const catalog = createPresetCatalog({ defaultPreset: { ensure: async () => {} }, presets, probe, liveCount: () => 0, observed: () => [] });
    await catalog.ensureAll();
    const snapshot = await buildSnapshot(presets, tools, { presets: {} }, 0, 'memory', catalog.liveSchemasFor, () => 0, catalog.probeSchemasFor, catalog.probeStatusFor);
    for (const entry of snapshot.presets) {
      assert.equal(entry.catalogProbeStatus, 'ok');
      assert.equal(entry.tools.find(item => item.name === 'list_agents')?.source, 'probe');
    }
    assert.deepEqual(snapshot.presets.map(item => item.id), ['minimal', 'ptc']);
    assert.equal(agents.list().length, 1, 'one fixed Agent is reused rather than one per request');
    const settings = { presets: { minimal: { disabled: [], groups: [{ name: 'Team', patterns: ['list_agents'] }] } } };
    await assert.doesNotReject(() => assertNoEmptyGroups(presets, tools, settings, undefined, id => visiblePresetToolNames(presets, tools, catalog, id)));
  } finally {
    await probe.dispose();
    await runtime.dispose();
    if (detach) {
      detach();
      await scoped.dispose();
    }
    assert.deepEqual(agents.list(), []);
  }
});
