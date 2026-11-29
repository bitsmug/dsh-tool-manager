import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ToolPolicyRuntime } from '../dist/runtime.js';

// Opt in with the absolute installation directory of DSH 0.2.0-rc.2. The
// ordinary suite remains usable without any globally installed Harness.
const root = process.env.DSH_INTEGRATION_ROOT;
test('DSH 0.2.0-rc.2 real tools: native and PTC projections retain callable MCP tools', { skip: !root }, async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.version, '0.2.0-rc.2');
  const load = path => import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', path, 'lib', 'index.js')).href);
  const [{ Context }, { SystemPrompt }, { ToolRuntime }] = await Promise.all([
    load('cordis'), load('dsh-system-prompt'), load('dsh-tools'),
  ]);
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  const tools = ctx.get('tools');
  assert.equal(typeof tools.resolve, 'undefined');
  const definition = name => ({ name, description: name, parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) });
  for (const name of ['read', 'calendar', 'secret']) tools.register(definition(name));
  let assembly, guard;
  const scoped = { schemas: scope => tools.schemas(scope), guard: fn => (guard = fn, () => {}), restrict: () => () => {} };
  const agent = { id: 'legacy-integration', ctx: { get: name => name === 'tools' ? scoped : undefined, on: (name, fn) => (name === 'system-prompt/assemble' && (assembly = fn), () => {}) } };
  const host = { get: name => name === 'tools' ? tools : name === 'agents' ? { list: () => [agent] } : undefined, on: () => {} };
  const runtime = new ToolPolicyRuntime(host, { composedPreset: () => 'standard' }, { presets: { standard: { mode: 'mcp', disabled: ['secret'], groups: [{ name: 'Calendar', patterns: ['calendar'] }] } } });
  runtime.start();
  try {
    const result = await assembly({}, async () => ({ sections: [], tools: tools.schemas(agent) }));
    assert.deepEqual(result.tools.map(item => item.name), ['read', 'tool_find']);
    assert.deepEqual(tools.sdkSchemas(agent).map(item => item.name), ['read', 'tool_find']);
    assert.ok(tools.get('calendar', agent));
    assert.ok(tools.schemas(agent).some(item => item.name === 'calendar'), 'PTC bindings retain grouped tools');
    assert.equal(guard({ name: 'calendar' }), undefined);
    assert.match(guard({ name: 'secret' }), /disabled/);
  } finally {
    await runtime.dispose();
  }
  assert.ok(tools.sdkSchemas(agent).some(item => item.name === 'calendar'));
});
