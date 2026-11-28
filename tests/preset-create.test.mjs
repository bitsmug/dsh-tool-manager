import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'yaml';
import { createPreset } from '../dist/preset-create.js';
const source = `- id: test\n  name: '@scope/plugin'\n  config:\n    expression: !!js "ctx.get('service')"\n- id: group\n  name: cordis:group\n  group: true\n  config:\n    - name: plugin-two\n`;
async function fixture(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'preset-create-test-'));
  const calls = [];
  const deps = { yaml, agentPresets: { async list() { return [{ id: 'old' }]; }, async readDocument(id) { return { agentPreset: id, content: source }; } }, pluginManager: { async installBundle(path) { calls.push(path); return { application: 'applied' }; } } };
  try { await fn({ directory, calls, deps, input: { directory, sourceId: 'old', id: 'new', name: 'Hello\n  injected: true', description: 'quoted: value' } }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
test('clones safely, preserves js and quotes metadata', async () => fixture(async ({ deps, input, calls }) => {
  const result = await createPreset(deps, input);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(calls, [result.directory]);
  const patch = await readFile(join(result.directory, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /!!js/);
  const doc = yaml.parseDocument(patch);
  assert.equal(doc.errors.length, 0);
  const config = doc.getIn([0, 'insert', 0, 'config']);
  assert.equal(config.get('name'), input.name);
  assert.equal(config.get('description'), input.description);
  assert.equal(config.get('plugins').items[0].get('config').get('expression', true).tag, 'tag:yaml.org,2002:js');
  const manifest = JSON.parse(await readFile(join(result.directory, 'package.json'), 'utf8'));
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
}));
test('rejects unsafe names, aliases, tags, fields and duplicate keys without installation', async () => fixture(async ({ deps, input, calls, directory }) => {
  for (const content of [
    '- name: ../evil', '- name: /tmp/evil', '- name: cordis:include\n  config: {path: x}',
    '- name: foo\n  config: &x {x: 1}\n- name: bar\n  config: *x',
    '- name: foo\n  config: !evil value', '- name: foo\n  name: bar',
    '- name: foo\n  config: {path: ./relative}', '- name: foo\n  config: {path: "file:local"}',
    '- name: foo\n  extra: x', '- name: foo\n  config: {<<: x}',
    '- name: cordis:group\n  group: true\n  config: [{name: ../evil}]',
  ]) {
    deps.agentPresets.readDocument = async id => ({ agentPreset: id, content });
    const result = await createPreset(deps, input);
    assert.equal(result.ok, false, content);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await readdir(directory), []);
}));
test('validates IDs, existing identities and symlink directories', async () => fixture(async ({ deps, input, directory, calls }) => {
  for (const id of ['../bad', 'A', 'bad--id', 'old', 'x\ny']) assert.equal((await createPreset(deps, { ...input, id })).ok, false);
  const link = join(directory, 'link');
  await symlink(directory, link);
  assert.equal((await createPreset(deps, { ...input, directory: link })).ok, false);
  assert.deepEqual(calls, []);
}));
test('retains bundle on failed, deferred, or uncertain installation', async () => fixture(async ({ deps, input }) => {
  for (const application of ['failed', 'restart-required', 'overridden', 'cancelled']) {
    deps.pluginManager.installBundle = async () => ({ application });
    const result = await createPreset(deps, input);
    assert.equal(result.ok, false);
    assert.equal(result.retained, true);
    assert.equal(result.application, application);
    assert.ok(await readFile(join(result.directory, 'package.json')));
  }
  deps.pluginManager.installBundle = async () => { throw Error('uncertain'); };
  const result = await createPreset(deps, input);
  assert.equal(result.ok, false);
  assert.equal(result.retained, true);
}));
