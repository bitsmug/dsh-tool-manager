import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const jsTag = 'tag:yaml.org,2002:js';
async function readRegular(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 2_000_000)
            throw new Error('Invalid file');
        const text = await file.readFile('utf8');
        if (Buffer.byteLength(text) > 2_000_000)
            throw new Error('File too large');
        return text;
    }
    finally {
        await file.close();
    }
}
function validPatch(yaml, source, id) {
    const doc = yaml.parseDocument(source, { uniqueKeys: true, strict: true, version: '1.2' });
    if (doc.errors.length || doc.warnings.some((w) => !String(w.message).includes('Unresolved tag: tag:yaml.org,2002:js')))
        return false;
    let count = 0;
    function walk(node, inPlugins, depth) {
        if (++count > 100000 || depth > 100 || yaml.isAlias(node))
            throw new Error('Unsafe YAML');
        if (!node)
            return;
        if (node.tag && !(inPlugins && node.tag === jsTag && yaml.isScalar(node) && typeof node.value === 'string'))
            throw new Error('Unsafe tag');
        if (yaml.isMap(node))
            for (const pair of node.items) {
                if (!yaml.isScalar(pair.key) || pair.key.tag || typeof pair.key.value !== 'string' || pair.key.value === '<<')
                    throw new Error('Unsafe key');
                walk(pair.value, inPlugins, depth + 1);
            }
        else if (yaml.isSeq(node))
            for (const item of node.items)
                walk(item, inPlugins, depth + 1);
        else if (!yaml.isScalar(node))
            throw new Error('Unsafe node');
    }
    const keys = (node, allowed, required) => {
        if (!yaml.isMap(node) || node.tag)
            return false;
        const names = node.items.map((p) => p.key?.value);
        return names.every((x) => typeof x === 'string' && allowed.includes(x)) && required.every(x => names.includes(x));
    };
    const seq = doc.contents;
    if (!yaml.isSeq(seq) || seq.tag || seq.items.length !== 1)
        return false;
    const patch = seq.items[0];
    if (!keys(patch, ['insert'], ['insert']))
        return false;
    const insert = patch.get('insert', true);
    if (!yaml.isSeq(insert) || insert.tag || insert.items.length !== 1)
        return false;
    const row = insert.items[0];
    if (!keys(row, ['id', 'name', 'config'], ['id', 'name', 'config']) || row.get('id') !== `preset-${id}` || row.get('name') !== '@deepseek-ai/dsh-agent-preset')
        return false;
    const config = row.get('config', true);
    if (!keys(config, ['id', 'name', 'description', 'plugins'], ['id', 'name', 'plugins']) || config.get('id') !== id || typeof config.get('name') !== 'string' || !config.get('name').trim() || (config.has('description') && typeof config.get('description') !== 'string'))
        return false;
    const plugins = config.get('plugins', true);
    if (!yaml.isSeq(plugins) || plugins.tag)
        return false;
    // Validate the complete tree with !!js permitted only inside the plugin list.
    for (const pair of config.items)
        walk(pair.value, pair.key.value === 'plugins', 0);
    for (const node of [patch, row, config])
        for (const pair of node.items)
            if (!yaml.isScalar(pair.key) || pair.key.tag || typeof pair.key.value !== 'string')
                return false;
    walk(patch.get('insert', true).items[0].get('id', true), false, 0);
    walk(row.get('name', true), false, 0);
    return true;
}
/** Return only identities corroborated by both the manager and a matching local creation artifact.
 * This is evidence of creation, not cryptographic proof; no local files are removed.
 */
export async function listOwnedPresets(deps, root) {
    try {
        if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root || await realpath(root) !== root || !(await lstat(root)).isDirectory())
            return [];
        const bundles = await deps.pluginManager.listBundles();
        if (!Array.isArray(bundles))
            return [];
        const entries = await readdir(root, { withFileTypes: true });
        const results = [];
        for (const bundle of bundles) {
            try {
                const prefix = '@local/dsh-preset-';
                if (typeof bundle.name !== 'string' || !bundle.name.startsWith(prefix))
                    continue;
                const id = bundle.name.slice(prefix.length);
                if (id.length > 80 || !idPattern.test(id) || bundle.installed !== true || bundle.removable !== true || bundle.error || !Array.isArray(bundle.rows) || bundle.rows.length !== 1 || bundle.rows[0]?.rowId !== `preset-${id}` || bundle.rows[0]?.moduleName !== '@deepseek-ai/dsh-agent-preset' || (bundle.overrides && bundle.overrides.length))
                    continue;
                // Duplicate manager entries are ambiguous even if one appears valid.
                if (bundles.filter(b => b?.name === bundle.name).length !== 1)
                    continue;
                const dirPrefix = `dsh-preset-${id}-`;
                for (const entry of entries) {
                    if (!entry.isDirectory() || !entry.name.startsWith(dirPrefix) || !/^[A-Za-z0-9]{6}$/.test(entry.name.slice(dirPrefix.length)))
                        continue;
                    try {
                        const dir = join(root, entry.name);
                        if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory())
                            continue;
                        const manifestSource = await readRegular(join(dir, 'package.json'));
                        // JSON.parse alone accepts duplicate keys, including conflicting identity fields.
                        const manifestDoc = deps.yaml.parseDocument(manifestSource, { uniqueKeys: true, strict: true, version: '1.2' });
                        if (manifestDoc.errors.length || manifestDoc.warnings.length)
                            continue;
                        const manifest = JSON.parse(manifestSource);
                        if (!manifest || Array.isArray(manifest) || Object.keys(manifest).sort().join(',') !== 'dsh,name,private,type,version' || manifest.name !== bundle.name || manifest.version !== '1.0.0' || manifest.private !== true || manifest.type !== 'module' || JSON.stringify(manifest.dsh) !== JSON.stringify({ bundle: { patch: './cordis.patch.yml' } }))
                            continue;
                        if (!validPatch(deps.yaml, await readRegular(join(dir, 'cordis.patch.yml')), id))
                            continue;
                        results.push({ id, packageName: bundle.name });
                        break;
                    }
                    catch { /* Ignore unreadable or malformed candidates. */ }
                }
            }
            catch { /* Ignore malformed bundle records. */ }
        }
        return results.sort((a, b) => a.id.localeCompare(b.id));
    }
    catch {
        return [];
    }
}
//# sourceMappingURL=preset-owned.js.map