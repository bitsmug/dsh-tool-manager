import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PromptToolAffinity, resetPromptAffinity } from '../dist/prompt-affinity.js';

// The fixture module is read from disk by the ownership recovery, exactly the
// way it reads a mounted plugin entry's module source.
const selfUrl = pathToFileURL(fileURLToPath(import.meta.url)).href;

function fakeTools() {
  const proto = {
    register() { return () => {}; },
    include() { return () => {}; },
  };
  return { proto, service: Object.create(proto) };
}

function fakePrompt() {
  const prompt = Object.create({ section() { return () => {}; } });
  prompt.layers = { global: { sections: new Map([['tool:demo', new Set()]]) } };
  return prompt;
}

function fiberWith(owner) {
  return { entry: owner === undefined ? { options: {} } : { options: { name: owner } } };
}

test('the live registration fiber decides the owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  affinity.install(fakePrompt(), service);
  service.ctx = { fiber: fiberWith('plugin:demo') };
  service.register({ name: 'demo_tool' });
  assert.equal(affinity.ownerOf('demo_tool'), 'plugin:demo');
  assert.deepEqual(affinity.report(['demo_tool', 'ghost']), {
    coverage: { owned: 1, total: 2 },
    owners: [{ owner: 'plugin:demo', tools: ['demo_tool'] }],
    unowned: [{ name: 'ghost', reason: 'no-registration' }],
  });
});

test('a tool registered on an included registry belongs to the includer', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  affinity.install(fakePrompt(), service);
  const registry = { register() { return () => {}; } };
  service.ctx = { fiber: fiberWith('plugin:registry-provider') };
  service.include(registry);
  registry.register({ name: 'registry_tool' });
  assert.equal(affinity.ownerOf('registry_tool'), 'plugin:registry-provider');
});

test('an anonymous fiber is a named leftover, not a guessed owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  affinity.install(fakePrompt(), service);
  service.ctx = { fiber: fiberWith(undefined) };
  service.register({ name: 'anonymous_tool' });
  assert.equal(affinity.ownerOf('anonymous_tool'), undefined);
  assert.deepEqual(affinity.resolveOwner('anonymous_tool'), { reason: 'anonymous-fiber' });
});

test('MCP tool names carry their server as the owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  assert.equal(affinity.ownerOf('mcp__github__create_issue'), 'mcp:github');
  assert.equal(affinity.ownerOf('mcp__v2ex__get_topics'), 'mcp:v2ex');
  assert.equal(affinity.ownerOf('read_mcp_resource'), 'mcp-resources');
});

test('a tool declared only in the entry module still gets its owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  service.getAll = () => [{ name: 'fixture_tool' }];
  const entry = {
    options: { name: './fixtures/owner-module.mjs' },
    parent: { tree: { ctx: { baseUrl: selfUrl } } },
  };
  const fiber = { entry, runtime: { callback: function apply() {} } };
  const registry = { values: () => [{ fibers: [fiber] }] };
  affinity.install(fakePrompt(), service, registry);
  assert.equal(affinity.ownerOf('fixture_tool'), './fixtures/owner-module.mjs',
    'module-declared tools must be remembered after the module scan, not before it');
});

test('a tool declared deeper in the entry import graph still gets its owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  service.getAll = () => [{ name: 'graph_tool' }];
  const entry = {
    options: { name: './fixtures/pkg/index.js' },
    parent: { tree: { ctx: { baseUrl: selfUrl } } },
  };
  const fiber = { entry, runtime: { callback: function apply() {} } };
  const registry = { values: () => [{ fibers: [fiber] }] };
  affinity.install(fakePrompt(), service, registry);
  assert.equal(affinity.ownerOf('graph_tool'), './fixtures/pkg/index.js',
    'an entry that only re-exports apply() must be followed through its relative imports');
});

test('a comment that only names a tool cannot claim it', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  service.getAll = () => [{ name: 'shared_tool' }];
  const entry = {
    options: { name: './fixtures/comment-fixture.js' },
    parent: { tree: { ctx: { baseUrl: selfUrl } } },
  };
  const fiber = { entry, runtime: { callback: function apply() {} } };
  const registry = { values: () => [{ fibers: [fiber] }] };
  affinity.install(fakePrompt(), service, registry);
  assert.equal(affinity.ownerOf('shared_tool'), undefined,
    'a doc example inside a comment is not a declaration');
});

test('a strict declaration outranks a loose literal regardless of scan order', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  service.getAll = () => [{ name: 'shared_tool' }];
  const makeFiber = (name) => ({
    entry: { options: { name }, parent: { tree: { ctx: { baseUrl: selfUrl } } } },
    runtime: { callback: function apply() {} },
  });
  // The loose (comment) group is scanned first on purpose.
  const registry = {
    values: () => [
      { fibers: [makeFiber('./fixtures/comment-fixture.js')] },
      { fibers: [makeFiber('./fixtures/strict-fixture.js')] },
    ],
  };
  affinity.install(fakePrompt(), service, registry);
  assert.equal(affinity.ownerOf('shared_tool'), './fixtures/strict-fixture.js');
});

test('a tool whose name came from row config inherits its guidance section owner', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  affinity.install(fakePrompt(), service);
  service.ctx = { fiber: fiberWith('@deepseek-ai/dsh-tool-subagent') };
  service.register({ name: 'subagent' });
  // "subagent_fork" is built from row config and has no literal in any source.
  const sections = new Map([
    ['subagent', 'tool:subagent'],
    ['subagent_fork', 'tool:subagent'],
  ]);
  const report = affinity.report(['subagent', 'subagent_fork'], sections);
  assert.deepEqual(report.coverage, { owned: 2, total: 2 });
  assert.deepEqual(report.owners, [{
    owner: '@deepseek-ai/dsh-tool-subagent',
    tools: ['subagent', 'subagent_fork'],
  }]);
});

test('a section shared by two providers does not absorb its unresolved tool', () => {
  resetPromptAffinity();
  const affinity = PromptToolAffinity.shared();
  const { service } = fakeTools();
  affinity.install(fakePrompt(), service);
  service.ctx = { fiber: fiberWith('plugin:one') };
  service.register({ name: 'one_tool' });
  const other = Object.create(Object.getPrototypeOf(service));
  other.ctx = { fiber: fiberWith('plugin:two') };
  other.register({ name: 'two_tool' });
  const sections = new Map([
    ['one_tool', 'tool:mixed'],
    ['two_tool', 'tool:mixed'],
    ['mystery_tool', 'tool:mixed'],
  ]);
  const report = affinity.report(['one_tool', 'two_tool', 'mystery_tool'], sections);
  assert.deepEqual(report.unowned, [{ name: 'mystery_tool', reason: 'no-registration' }]);
});
