import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

/** Inject the `yaml` v2 module used by the host. Parsing never evaluates !!js. */
export interface YamlApi {
  parseDocument(source: string, options?: Record<string, unknown>): any;
  isMap(value: unknown): boolean;
  isSeq(value: unknown): boolean;
  isScalar(value: unknown): boolean;
  isAlias(value: unknown): boolean;
}
export interface PresetCreateDependencies {
  yaml: YamlApi;
  agentPresets: {
    readDocument(id: string): Promise<{ agentPreset: string; content: string; name?: string; description?: string }>;
    list(): Promise<readonly { id: string }[]>;
  };
  pluginManager: { installBundle(path: string): Promise<{ application: string; error?: unknown }> };
}
export interface PresetCreateInput {
  sourceId: string;
  id: string;
  name: string;
  description?: string;
  /** Existing, absolute, non-symlink directory for persistent bundle directories. */
  directory: string;
}
export type PresetCreateResult =
  | { ok: true; directory: string; application: 'applied' }
  | { ok: false; error: string; directory?: string; retained: boolean; application?: string; cleanupError?: string };

const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const packagePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const jsTag = 'tag:yaml.org,2002:js';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Validates the YAML AST, rejecting aliases, duplicate keys and non-Loader tags. */
function validateComposition(yaml: YamlApi, source: string): string {
  if (source.length > 2_000_000) throw new Error('Preset document too large');
  const doc = yaml.parseDocument(source, { uniqueKeys: true, strict: true, version: '1.2' });
  if (doc.errors.length) throw new Error(`Invalid preset YAML: ${doc.errors[0].message}`);
  // Unknown tag warnings are expected for !!js; all other warnings are rejected.
  if (doc.warnings.some((w: any) => !String(w.message).includes('Unresolved tag: tag:yaml.org,2002:js'))) throw new Error('Unsupported YAML warning');
  let count = 0;
  function walk(node: any, jsAllowed: boolean, depth: number): void {
    if (++count > 100000 || depth > 100) throw new Error('Preset document too complex');
    if (yaml.isAlias(node)) throw new Error('YAML aliases are not supported');
    if (!node) return;
    if (node.tag && !(node.tag === jsTag && jsAllowed && yaml.isScalar(node) && typeof node.value === 'string')) throw new Error('Unsupported YAML tag');
    if (yaml.isMap(node)) {
      for (const pair of node.items) {
        if (!yaml.isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.tag || pair.key.value === '<<') throw new Error('Invalid YAML mapping key');
        walk(pair.value, jsAllowed, depth + 1);
      }
    } else if (yaml.isSeq(node)) {
      for (const item of node.items) walk(item, jsAllowed, depth + 1);
    } else if (!yaml.isScalar(node)) throw new Error('Unsupported YAML node');
    else if (typeof node.value === 'string' && /^(?:\.\.?[\\/]|file:)/i.test(node.value.trim())) {
      throw new Error('Relative or file-based configuration paths cannot be safely copied');
    }
  }
  function rows(seq: any, depth: number): void {
    if (depth > 100 || !yaml.isSeq(seq) || seq.tag) throw new Error('Plugin list must be a YAML sequence');
    for (const row of seq.items) {
      if (!yaml.isMap(row) || row.tag) throw new Error('Plugin row must be a mapping');
      const fields = new Map<string, any>();
      for (const pair of row.items) {
        if (!yaml.isScalar(pair.key) || pair.key.tag || typeof pair.key.value !== 'string') throw new Error('Invalid plugin row key');
        const key = pair.key.value;
        if (!['id', 'name', 'group', 'config', 'disabled', 'inject', 'intercept', 'isolate'].includes(key) || fields.has(key)) throw new Error(`Unsupported plugin row field: ${key}`);
        fields.set(key, pair.value);
      }
      const name = fields.get('name');
      if (!yaml.isScalar(name) || name.tag || typeof name.value !== 'string' || (name.value !== 'cordis:group' && !packagePattern.test(name.value)) || name.value.length > 214) throw new Error('Unsafe plugin name');
      const group = fields.get('group');
      if (name.value === 'cordis:group') {
        if (!yaml.isScalar(group) || group.tag || group.value !== true) throw new Error('cordis:group requires group: true');
        rows(fields.get('config'), depth + 1);
      } else if (group) throw new Error('Only cordis:group supports group');
      for (const [key, value] of fields) {
        if (key === 'config' && name.value === 'cordis:group') continue;
        walk(value, key === 'config' || key === 'disabled', depth + 1);
      }
    }
  }
  rows(doc.contents, 0);
  const rendered = String(doc).trimEnd();
  // Document directives and explicit boundaries cannot be nested under plugins:.
  if (/^(?:%|---(?:\s|$)|\.\.\.(?:\s|$))/m.test(rendered)) throw new Error('YAML document directives or boundaries are not supported');
  return rendered;
}

/** Clone a preset into an independently owned persistent bundle. No services are discovered implicitly. */
export async function createPreset(deps: PresetCreateDependencies, input: PresetCreateInput): Promise<PresetCreateResult> {
  let directory: string | undefined;
  let installStarted = false;
  try {
    if (!idPattern.test(input.id) || input.id.length > 80 || !idPattern.test(input.sourceId) || input.sourceId.length > 80) throw new Error('Invalid preset ID');
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 500 || (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 10000))) throw new Error('Invalid preset metadata');
    if (!isAbsolute(input.directory) || resolve(input.directory) !== input.directory) throw new Error('Bundle directory must be a normalized absolute path');
    const root = await realpath(input.directory);
    if (root !== input.directory || !(await lstat(root)).isDirectory()) throw new Error('Bundle directory must exist and contain no symlinks');
    if ((await deps.agentPresets.list()).some(p => p.id === input.id)) throw new Error('Preset ID already exists');
    const source = await deps.agentPresets.readDocument(input.sourceId);
    if (source.agentPreset !== input.sourceId || typeof source.content !== 'string') throw new Error('Preset document identity mismatch');
    const plugins = validateComposition(deps.yaml, source.content);
    // JSON string literals are YAML scalars and cannot inject keys or rows.
    const patch = `- insert:\n    - id: ${JSON.stringify(`preset-${input.id}`)}\n      name: "@deepseek-ai/dsh-agent-preset"\n      config:\n        id: ${JSON.stringify(input.id)}\n        name: ${JSON.stringify(input.name)}\n${input.description === undefined ? '' : `        description: ${JSON.stringify(input.description)}\n`}        plugins:\n${plugins.split('\n').map(line => `          ${line}`).join('\n')}\n`;
    directory = await mkdtemp(join(root, `dsh-preset-${input.id}-`));
    const manifest = { name: `@local/dsh-preset-${input.id}`, version: '1.0.0', private: true, type: 'module', dsh: { bundle: { patch: './cordis.patch.yml' } } };
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await writeFile(join(directory, 'cordis.patch.yml'), patch, { flag: 'wx', mode: 0o600 });
    installStarted = true;
    const result = await deps.pluginManager.installBundle(directory);
    if (result.application !== 'applied' || result.error) return { ok: false, error: `Bundle installation not applied: ${result.application}${result.error ? ` (${errorText(result.error)})` : ''}`, application: result.application, directory, retained: true };
    return { ok: true, directory, application: 'applied' };
  } catch (error) {
    if (directory && !installStarted) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch (cleanupError) { return { ok: false, error: errorText(error), directory, retained: true, cleanupError: errorText(cleanupError) }; }
    }
    return { ok: false, error: errorText(error), ...(directory && installStarted ? { directory } : {}), retained: !!directory && installStarted };
  }
}
