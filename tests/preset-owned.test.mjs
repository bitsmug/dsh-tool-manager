import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as yaml from 'yaml';
import { createPreset } from '../dist/preset-create.js';
import { listOwnedPresets } from '../dist/preset-owned.js';

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'owned-test-'));
  const bundles = [];
  const deps = { yaml, pluginManager: { async listBundles() { return bundles; }, async installBundle() { return { application: 'applied' }; } }, agentPresets: { async list() { return []; }, async readDocument(id) { return { agentPreset: id, content: '- name: example\n  config: { expression: !!js "globalThis.executed = true" }' }; } } };
  const result = await createPreset(deps, { directory: root, sourceId: 'base', id: 'my-preset', name: 'Test' });
  assert.equal(result.ok, true);
  bundles.push({ name: '@local/dsh-preset-my-preset', installed: true, removable: true, rows: [{ rowId: 'preset-my-preset', moduleName: '@deepseek-ai/dsh-agent-preset' }], overrides: [] });
  try { await fn({ root, dir: result.directory, deps, bundles }); } finally { await rm(root, { recursive: true, force: true }); }
}
const expected = [{ id: 'my-preset', packageName: '@local/dsh-preset-my-preset' }];
test('recognizes legacy create artifacts and never evaluates expressions', async () => fixture(async ({ root, deps }) => {
  delete globalThis.executed;
  assert.deepEqual(await listOwnedPresets(deps, root), expected);
  assert.equal(globalThis.executed, undefined);
}));
test('requires unambiguous installed removable manager identity', async () => fixture(async ({ root, deps, bundles }) => {
  const original = bundles[0];
  for (const changes of [{ installed: false }, { removable: false }, { name: '@local/dsh-preset-../x' }, { rows: [] }, { rows: [...original.rows, ...original.rows] }, { rows: [{ rowId: 'preset-my-preset', moduleName: 'other' }] }, { overrides: ['other'] }, { error: {} }]) {
    bundles[0] = { ...original, ...changes };
    assert.deepEqual(await listOwnedPresets(deps, root), [], JSON.stringify(changes));
  }
  bundles[0] = original; bundles.push(original);
  assert.deepEqual(await listOwnedPresets(deps, root), []);
  deps.pluginManager.listBundles = async () => { throw Error('unavailable'); };
  assert.deepEqual(await listOwnedPresets(deps, root), []);
}));
test('rejects altered manifest, patch, aliases, tags and duplicate keys', async () => fixture(async ({ root, dir, deps }) => {
  const manifestPath = join(dir, 'package.json'), patchPath = join(dir, 'cordis.patch.yml');
  const manifest = await readFile(manifestPath, 'utf8'), patch = await readFile(patchPath, 'utf8');
  for (const bad of [manifest.replace('my-preset', 'other'), manifest.replace('./cordis.patch.yml', '../cordis.patch.yml'), '{']) {
    await writeFile(manifestPath, bad); assert.deepEqual(await listOwnedPresets(deps, root), []);
  }
  await writeFile(manifestPath, manifest);
  for (const bad of [patch.replace('preset-my-preset', 'preset-other'), patch.replace('id: "my-preset"', 'id: "other"'), patch + '\n- insert: []\n', patch.replace('!!js', '!evil'), patch.replace('plugins:', 'plugins: &a').replace('name: example', 'name: example\n            config: *a'), patch.replace('name: "Test"', 'name: "Test"\n        name: duplicate')]) {
    await writeFile(patchPath, bad); assert.deepEqual(await listOwnedPresets(deps, root), [], bad);
  }
}));
test('rejects symlink roots, directories and files', async () => fixture(async ({ root, dir, deps }) => {
  const linkRoot = join(root, 'root-link'); await symlink(root, linkRoot);
  assert.deepEqual(await listOwnedPresets(deps, linkRoot), []);
  assert.deepEqual(await listOwnedPresets(deps, join(root, '..')), []);
  const patch = join(dir, 'cordis.patch.yml'), saved = join(root, 'saved');
  await rename(patch, saved); await symlink(saved, patch);
  assert.deepEqual(await listOwnedPresets(deps, root), []);
  await rm(patch); await rename(saved, patch);
  const moved = join(root, 'moved'); await rename(dir, moved); await symlink(moved, dir);
  assert.deepEqual(await listOwnedPresets(deps, root), []);
}));
