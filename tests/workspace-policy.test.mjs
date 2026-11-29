import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const moduleUrl = process.env.WORKSPACE_POLICY_MODULE ? pathToFileURL(process.env.WORKSPACE_POLICY_MODULE).href : new URL('../dist/workspace-policy.js', import.meta.url).href;
const { WorkspacePolicyStore, WORKSPACE_POLICY_MAX_BYTES } = await import(moduleUrl);
const base = { disabled: ['base'], groups: [{ name: 'base', patterns: ['x'] }], mode: 'mcp', keepAfterCompaction: 3 };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-policy-'));
  const errors = [], changes = [];
  const store = new WorkspacePolicyStore({ report: (e) => errors.push(e), onChange: (r) => changes.push(r) });
  t.after(async () => { store.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, file: join(root, '.dsh-tools.yml'), errors, changes, store };
}
const get = (store, root) => store.policyFor(root, 'p', base);
async function until(fn) {
  const deadline = Date.now() + 4000;
  while (!fn()) { if (Date.now() > deadline) throw new Error('watch event timeout'); await new Promise(r => setTimeout(r, 20)); }
}

test('inheritance, replacement, clear, and snapshots cannot be mutated', async t => {
  const { root, file, store } = await fixture(t);
  await store.prepare(root);
  assert.equal(get(store, root), base);
  await writeFile(file, 'presets:\n  p:\n    disabled: []\n    mode: groups\n    groups:\n      - name: new\n        patterns: ["a*"]\n        loading: always\n');
  await store.prepare(root);
  const p = get(store, root);
  assert.deepEqual(p, { disabled: [], mode: 'groups', keepAfterCompaction: 3, groups: [{ name: 'new', patterns: ['a*'], loading: 'always' }] });
  p.groups[0].patterns.push('pollution');
  assert.deepEqual(get(store, root).groups[0].patterns, ['a*']);
  await writeFile(file, 'presets: {p: {groups: []}}');
  await store.prepare(root);
  assert.deepEqual(get(store, root), { ...base, groups: [] });
  await writeFile(file, 'presets: {p: {keepAfterCompaction: null}}');
  await store.prepare(root);
  assert.deepEqual(get(store, root), { disabled: ['base'], groups: base.groups, mode: 'mcp' });
  assert.equal(store.policyFor(null, 'p', base), base);
});

test('strict validation keeps last good snapshot and reports failures', async t => {
  const { root, file, store, errors } = await fixture(t);
  const invalid = [
    '', 'presets: {p: {disabled: [1]}}', 'presets: {p: {unknown: true}}',
    'presets: {p: {mode: bad}}', 'presets: {p: {keepAfterCompaction: -1}}',
    'presets: {p: {groups: [{name: a, patterns: [], extra: 1}]}}',
    'presets: {p: {disabled: &a [x], groups: *a}}',
    'presets: {p: {mode: !!js "process.exit()"}}',
    'presets: {p: {mode: groups, mode: mcp}}',
    'presets: {p: {disabled: null}}', 'presets: {}\n---\npresets: {}',
    'x'.repeat(WORKSPACE_POLICY_MAX_BYTES + 1),
  ];
  await writeFile(file, invalid[0]); await store.prepare(root);
  assert.equal(get(store, root), base);
  assert.ok(errors.length);
  await writeFile(file, 'presets: {p: {disabled: [good]}}'); await store.prepare(root);
  for (const source of invalid) {
    const before = errors.length;
    await writeFile(file, source); await store.prepare(root);
    assert.deepEqual(get(store, root).disabled, ['good']);
    assert.ok(errors.length > before, source.slice(0, 100));
  }
});

test('directory watcher detects atomic replace, removal and creation', async t => {
  const { root, file, store, changes } = await fixture(t);
  await store.prepare(root);
  const temp = join(root, 'new');
  await writeFile(temp, 'presets: {p: {disabled: [one]}}'); await rename(temp, file);
  await until(() => get(store, root).disabled[0] === 'one');
  await writeFile(temp, 'presets: {p: {disabled: [two]}}'); await rename(temp, file);
  await until(() => get(store, root).disabled[0] === 'two');
  await rm(file); await until(() => get(store, root) === base);
  assert.ok(changes.length >= 3);
});

test('symlink is rejected; absent workspace safely falls back and retries', async t => {
  const { root, file, store, errors } = await fixture(t);
  await writeFile(join(root, 'target'), 'presets: {p: {disabled: [bad]}}');
  try { await symlink(join(root, 'target'), file); } catch (e) { if (['EPERM', 'EACCES'].includes(e.code)) return t.skip('symlinks unavailable'); throw e; }
  await store.prepare(root);
  assert.equal(get(store, root), base); assert.ok(errors.length);
  const missing = join(root, 'missing'); await store.prepare(missing);
  assert.equal(get(store, missing), base);
});

test('concurrent preparations converge and dispose stops notifications', async t => {
  const { root, file, store, changes } = await fixture(t);
  await writeFile(file, 'presets: {p: {disabled: [yes]}}');
  await Promise.all(Array.from({ length: 20 }, () => store.prepare(root)));
  assert.deepEqual(get(store, root).disabled, ['yes']);
  store.dispose(); const count = changes.length;
  await writeFile(file, 'presets: {p: {disabled: [no]}}');
  await store.prepare(root);
  assert.equal(get(store, root), base); assert.equal(changes.length, count);
});
