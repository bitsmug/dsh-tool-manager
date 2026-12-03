import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PresetSchemaProbe } from '../dist/index.js';
import { TOOL_MANAGER_ROOT_PROBE_SESSION_ID as id } from '../dist/types.js';

const install = process.env.DSH_INTEGRATION_ROOT;

test('root probe uses the real Agent factory and survives JSONL restoration', { skip: !install }, async () => {
  const load = name => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { AgentLoop }, { SessionStore }, { AgentRegistry }, { ToolRuntime },
    { SystemPrompt }, { SessionProjectionRegistry }, { default: JsonlPersistence },
    { TeamService }, teamTools] = await Promise.all([
    load('cordis'), load('dsh-agent-loop'), load('dsh-session'), load('dsh-agent'),
    load('dsh-tools'), load('dsh-system-prompt'), load('dsh-session-projection'),
    load('dsh-session-persistence-jsonl'), load('dsh-experimental-agent-team'),
    load('dsh-experimental-tool-agent-team'),
  ]);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-root-probe-'));
  const ctx = new Context();
  const plugins = [];
  let probe;
  try {
    for (const [plugin, config] of [
      [SystemPrompt], [ToolRuntime], [AgentRegistry], [SessionStore],
      [SessionProjectionRegistry], [JsonlPersistence, { root: dir, compression: 'none' }],
    ]) plugins.push(await ctx.plugin(plugin, config));
    ctx.provide('llm', { prepareCall() { throw new Error('unexpected model call'); }, stream() { throw new Error('unexpected model call'); } });
    // Team's spawn dependency is never called: no team operations or model turns run.
    ctx.provide('subagents', {});
    plugins.push(await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }));
    plugins.push(await ctx.plugin(TeamService));
    plugins.push(await ctx.plugin(teamTools));
    const agents = ctx.get('agents');
    const sessions = ctx.get('sessions');
    const persistence = ctx.get('sessionPersistence');
    const teams = ctx.get('agentTeams');
    const events = [];
    ctx.on('agent/created', ({ agent, source }) => events.push(['created', agent.id, source]));
    ctx.on('agent/disposed', ({ agent }) => events.push(['disposed', agent.id]));
    let mounted;
    const calls = [];
    const presets = {
      composedPreset: () => mounted,
      async mount(_ctx, preset) { mounted = preset; calls.push(['mount', preset]); },
      async recompose(_ctx, preset) { mounted = preset; calls.push(['recompose', preset]); },
    };
    const makeProbe = () => new PresetSchemaProbe(ctx, presets, { sessionId: id, root: true });
    const checkHeader = header => {
      assert.equal(header.id, id);
      assert.equal(header.cwd, undefined);
      assert.equal(header.origin, undefined);
      assert.equal(header.parentSession, undefined);
      assert.notEqual(header.isSeeded, true);
    };
    assert.equal(id, 'tool-manager-root-probe-internal-v1');
    assert.equal(await persistence.stat(id), undefined);
    probe = makeProbe();
    const schemas = await probe.inspectCatalog('minimal');
    assert.ok(schemas.some(schema => schema.name === 'list_agents'));
    const first = agents.get(id);
    assert.ok(first);
    checkHeader(first.session.header);
    assert.equal(sessions.get(id), first.session);
    assert.deepEqual(agents.roots(), [first]);
    assert.equal(teams.tryMembership(first)?.role, 'lead');
    assert.equal(teams.tryMembership(first)?.root, first);
    assert.ok(!ctx.get('tools').schemas().some(schema => schema.name === 'list_agents'));
    await probe.inspectCatalog('other');
    assert.equal(agents.get(id), first, 'preset switch reuses the same live Agent');
    assert.deepEqual(calls, [['mount', 'minimal'], ['recompose', 'other']]);
    // Empty sessions are lazy in JSONL; flush while its writer is still owned.
    await persistence.flush();
    await probe.dispose();
    probe = undefined;
    assert.equal(agents.get(id), undefined);
    assert.equal(sessions.get(id), undefined);
    assert.deepEqual(agents.roots(), []);
    const stored = await persistence.stat(id);
    assert.ok(stored, 'flushing the real JSONL writer materializes the session');
    checkHeader(stored.header);
    const location = persistence.locate(stored.header);
    const raw = await readFile(location.path, 'utf8');
    assert.ok(raw.trim().length > 0, 'JSONL artifact exists under the temporary root');
    mounted = undefined;
    probe = makeProbe();
    const restoredSchemas = await probe.inspectCatalog('minimal');
    assert.ok(restoredSchemas.some(schema => schema.name === 'list_agents'));
    const restored = agents.get(id);
    assert.ok(restored);
    assert.notEqual(restored, first);
    checkHeader(restored.session.header);
    assert.deepEqual(restored.session.header, stored.header);
    assert.deepEqual(agents.roots(), [restored]);
    assert.equal(teams.tryMembership(restored)?.role, 'lead');
    await probe.dispose();
    probe = undefined;
    assert.equal(agents.get(id), undefined);
    assert.equal(sessions.get(id), undefined);
    assert.deepEqual(events, [
      ['created', id, 'startup'], ['disposed', id],
      ['created', id, 'resume'], ['disposed', id],
    ]);
    checkHeader((await persistence.stat(id)).header);
  } finally {
    await probe?.dispose();
    for (const plugin of plugins.reverse()) await plugin.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('real Agent factory permits one fixed memory-only root probe without persistence', { skip: !install }, async () => {
  const load = name => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href);
  const [{ Context }, { AgentLoop }, { SessionStore }, { AgentRegistry }, { ToolRuntime }, { SystemPrompt }, { SessionProjectionRegistry }] = await Promise.all([
    load('cordis'), load('dsh-agent-loop'), load('dsh-session'), load('dsh-agent'), load('dsh-tools'), load('dsh-system-prompt'), load('dsh-session-projection'),
  ]);
  const ctx = new Context();
  const plugins = [];
  let probe;
  try {
    for (const plugin of [SystemPrompt, ToolRuntime, AgentRegistry, SessionStore, SessionProjectionRegistry]) plugins.push(await ctx.plugin(plugin));
    ctx.provide('llm', { prepareCall() { throw Error('unexpected model call'); }, stream() { throw Error('unexpected model call'); } });
    plugins.push(await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }));
    assert.equal(ctx.get('sessionPersistence'), undefined);
    ctx.on('agent/created', ({ agent }) => {
      agent.ctx.get('tools').register({ name:'root_only', description:'root_only', parameters:{type:'object'}, output:{schema:{type:'object'},render:()=>[]}, execute:async()=>({}) });
    });
    let mounted;
    const presets = { composedPreset: () => mounted, async mount(_ctx, preset) { mounted = preset; }, async recompose(_ctx, preset) { mounted = preset; } };
    probe = new PresetSchemaProbe(ctx, presets, { sessionId: id, root: true });
    const first = await probe.inspectCatalog('minimal');
    assert.ok(first.some(item => item.name === 'root_only'));
    const agent = ctx.get('agents').get(id);
    assert.ok(agent);
    assert.deepEqual(ctx.get('agents').roots(), [agent]);
    assert.ok((await probe.inspectCatalog('ptc')).some(item => item.name === 'root_only'));
    assert.equal(ctx.get('agents').get(id), agent, 'repeated inspection reuses the same live Agent');
    await probe.dispose(); probe = undefined;
    assert.equal(ctx.get('agents').get(id), undefined);
    assert.equal(ctx.get('sessions').get(id), undefined);
  } finally {
    await probe?.dispose();
    for (const plugin of plugins.reverse()) await plugin.dispose();
  }
});
