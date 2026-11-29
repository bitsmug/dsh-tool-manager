import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorkspacePolicyBinding } from '../dist/workspace-binding.js';
import { WorkspacePolicyStore } from '../dist/workspace-policy.js';
import { ToolPolicyRuntime } from '../dist/runtime.js';

const install = process.env.DSH_INTEGRATION_ROOT;
test('real DSH 0.2.0-rc.2 assembles SDK after late workspace attachment', { skip: !install }, async t => {
  assert.equal(JSON.parse(await readFile(join(install, 'package.json'), 'utf8')).version, '0.2.0-rc.2');
  const load = path => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', path, 'lib', 'index.js')).href);
  const [{ Context }, { SystemPrompt }, { ToolRuntime }] = await Promise.all([load('cordis'), load('dsh-system-prompt'), load('dsh-tools')]);
  const ctx = new Context(); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime);
  const tools = ctx.get('tools'), prompt = ctx.get('systemPrompt');
  const def = name => ({ name, description: name, parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) });
  for (const name of ['read', 'danger']) tools.register(def(name));
  prompt.section({ name: 'test:workspace-sdk', order: 0, text: context => tools.sdkSchemas(context.scope).map(item => item.name).join(',') });
  const root = await mkdtemp(join(tmpdir(), 'tm-real-workspace-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '.dsh-tools.yml'), 'presets: {standard: {disabled: [danger]}}');
  let guard;
  const agent = { id: 'session', session: { header: { id: 'session', cwd: root }, seq: 0, surface: { nodes: [] }, eventAt: () => undefined }, ctx: { get(name) { if (name !== 'tools') return undefined; return { schemas: scope => tools.schemas(scope), guard: fn => (guard = fn, () => {}), restrict: () => () => {} }; }, on: () => () => {} } };
  let attached = false;
  const registry = { list: () => [{ path: root, sessionIds: attached ? ['session'] : [] }] };
  const host = { get: name => name === 'agents' ? { list: () => [agent] } : name === 'workspaceRegistry' ? registry : ctx.get(name), on: () => {} };
  const runtime = new ToolPolicyRuntime(host, { composedPreset: () => 'standard' }, { presets: { standard: { disabled: [], groups: [] } } });
  const store = new WorkspacePolicyStore({ onChange: path => runtime.workspaceChanged(path) });
  const binding = new WorkspacePolicyBinding(host, store, message => { throw Error(message); });
  runtime.setWorkspacePolicies(binding); runtime.start();
  try {
    // The workspace controller attaches after agent/created. The first prompt
    // must still apply the file before Host providers render the PTC SDK.
    attached = true;
    const assembly = await prompt.assemble({ scope: agent });
    const sdk = assembly.sections.find(section => section.name === 'test:workspace-sdk');
    assert.ok(sdk);
    assert.ok(sdk.text.includes('read'));
    assert.ok(!sdk.text.includes('danger'));
    assert.match(guard({ name: 'danger' }), /disabled/);
  } finally { await runtime.dispose(); binding.dispose(); }
});
