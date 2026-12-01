import { constants, watch } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";
/** Maximum UTF-8 file size, including the YAML document. */
export const WORKSPACE_POLICY_MAX_BYTES = 256 * 1024;
const filename = ".dsh-tools.yml";
function fail(message) { throw new Error(message); }
function object(value, context) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return fail(`${context} must be a mapping`);
    return value;
}
function keys(value, allowed, context) {
    for (const key of Object.keys(value))
        if (!allowed.includes(key))
            fail(`Unknown ${context} key: ${key}`);
}
function strings(value, context) {
    if (!Array.isArray(value) || value.some((s) => typeof s !== "string" || !s.trim()))
        return fail(`${context} must be an array of nonempty strings`);
    return value;
}
function parse(source) {
    const doc = parseDocument(source, { uniqueKeys: true, strict: true, version: "1.2" });
    if (doc.errors.length || doc.warnings.length)
        fail(`Invalid YAML: ${[...doc.errors, ...doc.warnings].map(e => e.message).join("; ")}`);
    let count = 0;
    function walk(node, depth) {
        if (++count > 100000 || depth > 100)
            fail("YAML is too complex");
        if (isAlias(node))
            fail("YAML aliases are forbidden");
        if (!node || typeof node !== "object")
            fail("Invalid YAML node");
        if ("tag" in node && node.tag)
            fail("YAML tags are forbidden");
        if (isMap(node))
            for (const pair of node.items) {
                if (!isScalar(pair.key) || pair.key.tag || typeof pair.key.value !== "string" || pair.key.value === "<<")
                    fail("Invalid YAML key");
                walk(pair.key, depth + 1);
                walk(pair.value, depth + 1);
            }
        else if (isSeq(node))
            for (const item of node.items)
                walk(item, depth + 1);
        else if (!isScalar(node))
            fail("Invalid YAML node");
    }
    walk(doc.contents, 0);
    const top = object(doc.toJS({ maxAliasCount: 0 }), "document");
    keys(top, ["presets"], "document");
    const presets = object(top.presets, "presets");
    const result = new Map();
    for (const [id, raw] of Object.entries(presets)) {
        if (!id.trim())
            fail("Preset id must not be empty");
        const p = object(raw, `preset ${id}`);
        keys(p, ["disabled", "groups", "mode", "keepAfterCompaction"], "preset");
        const out = {};
        if ("disabled" in p)
            out.disabled = strings(p.disabled, "disabled");
        if ("mode" in p) {
            if (p.mode !== "groups" && p.mode !== "mcp")
                fail("Invalid mode");
            out.mode = p.mode;
        }
        if ("keepAfterCompaction" in p) {
            if (p.keepAfterCompaction !== null && (typeof p.keepAfterCompaction !== "number" || !Number.isSafeInteger(p.keepAfterCompaction) || p.keepAfterCompaction < 0))
                fail("Invalid keepAfterCompaction");
            out.keepAfterCompaction = p.keepAfterCompaction;
        }
        if ("groups" in p) {
            if (!Array.isArray(p.groups))
                fail("groups must be an array");
            const seen = new Set();
            out.groups = p.groups.map((rawGroup) => {
                const g = object(rawGroup, "group");
                keys(g, ["name", "description", "patterns", "loading", "disabled"], "group");
                if (typeof g.name !== "string" || !g.name.trim())
                    fail("Invalid group name");
                const name = g.name;
                const key = name.trim().toLowerCase();
                if (seen.has(key))
                    fail("Duplicate group name");
                seen.add(key);
                const group = { name, patterns: strings(g.patterns, "patterns") };
                if ("description" in g) {
                    if (typeof g.description !== "string")
                        fail("Invalid group description");
                    group.description = g.description;
                }
                if ("loading" in g) {
                    if (g.loading !== "always" && g.loading !== "ondemand" && g.loading !== "off")
                        fail("Invalid group loading");
                    group.loading = g.loading;
                }
                if ("disabled" in g)
                    group.disabled = strings(g.disabled, "group disabled");
                return group;
            });
        }
        result.set(id, out);
    }
    return result;
}
/** Read-only workspace overrides. Call prepare before an agent step; policyFor is synchronous. */
export class WorkspacePolicyStore {
    options;
    entries = new Map();
    disposed = false;
    constructor(options = {}) {
        this.options = options;
    }
    report(error, root) {
        try {
            this.options.report?.(error instanceof Error ? error : new Error(String(error)), root);
        }
        catch { /* observers cannot break reload */ }
    }
    /** Prepare or refresh a root. Empty roots never touch the filesystem. */
    async prepare(root) {
        if (!root || !root.trim() || this.disposed)
            return;
        if (!isAbsolute(root)) {
            this.report(new Error("Workspace root must be absolute"), root);
            return;
        }
        const key = resolve(root);
        let entry = this.entries.get(key);
        if (!entry) {
            entry = { root: key, snapshot: new Map(), revision: 0 };
            this.entries.set(key, entry);
        }
        if (!entry.watcher)
            this.watch(entry);
        await this.reload(entry);
    }
    policyFor(root, presetId, base) {
        if (!root || !root.trim() || !isAbsolute(root) || !presetId || this.disposed)
            return base;
        const override = this.entries.get(resolve(root))?.snapshot.get(presetId);
        if (!override)
            return base;
        // Never expose the cached arrays to callers.
        const { keepAfterCompaction, ...fields } = override;
        const result = { ...base, ...fields, ...(override.disabled ? { disabled: [...override.disabled] } : {}), ...(override.groups ? { groups: override.groups.map(g => ({ ...g, patterns: [...g.patterns], ...(g.disabled ? { disabled: [...g.disabled] } : {}) })) } : {}) };
        if (keepAfterCompaction === null)
            delete result.keepAfterCompaction;
        else if (keepAfterCompaction !== undefined)
            result.keepAfterCompaction = keepAfterCompaction;
        return result;
    }
    watch(entry) {
        try {
            const watcher = watch(entry.root, (_event, name) => {
                if (name && name.toString() !== filename)
                    return;
                void this.reload(entry);
            });
            entry.watcher = watcher;
            watcher.on("error", error => { if (entry.watcher === watcher)
                entry.watcher = undefined; watcher.close(); this.report(error, entry.root); });
        }
        catch (error) {
            this.report(error, entry.root);
        }
    }
    reload(entry) {
        if (this.disposed || this.entries.get(entry.root) !== entry)
            return Promise.resolve();
        entry.revision++;
        if (entry.running)
            return entry.running;
        entry.running = (async () => {
            let revision;
            do {
                revision = entry.revision;
                try {
                    const snapshot = await this.read(entry.root);
                    if (this.disposed || this.entries.get(entry.root) !== entry || revision !== entry.revision)
                        continue;
                    const before = JSON.stringify([...entry.snapshot]);
                    entry.snapshot = snapshot;
                    if (before !== JSON.stringify([...snapshot])) {
                        try {
                            this.options.onChange?.(entry.root);
                        }
                        catch (error) {
                            this.report(error, entry.root);
                        }
                    }
                }
                catch (error) {
                    if (!this.disposed && revision === entry.revision)
                        this.report(error, entry.root);
                }
            } while (!this.disposed && revision !== entry.revision);
        })().finally(() => { entry.running = undefined; });
        return entry.running;
    }
    async read(root) {
        const path = join(root, filename);
        let handle;
        let stat;
        try {
            stat = await lstat(path);
        }
        catch (error) {
            if (error.code === "ENOENT")
                return new Map();
            throw error;
        }
        try {
            if (!stat.isFile() || stat.isSymbolicLink())
                fail("Workspace policy must be a regular file, not a symlink");
            handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
            const actual = await handle.stat();
            if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino)
                fail("Workspace policy changed while opening");
            // On platforms without O_NOFOLLOW, reject a redirected final path as well.
            if (await realpath(path) !== join(await realpath(root), filename))
                fail("Workspace policy symlink is forbidden");
            if (actual.size > WORKSPACE_POLICY_MAX_BYTES)
                fail("Workspace policy exceeds size limit");
            const buffer = Buffer.alloc(WORKSPACE_POLICY_MAX_BYTES + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
                if (!bytesRead)
                    break;
                length += bytesRead;
            }
            if (length > WORKSPACE_POLICY_MAX_BYTES)
                fail("Workspace policy exceeds size limit");
            return parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
        }
        finally {
            await handle?.close();
        }
    }
    release(root) {
        const key = resolve(root);
        const entry = this.entries.get(key);
        if (!entry)
            return;
        this.entries.delete(key);
        entry.watcher?.close();
    }
    dispose() {
        this.disposed = true;
        for (const entry of this.entries.values())
            entry.watcher?.close();
        this.entries.clear();
    }
}
export function createWorkspacePolicyStore(options) {
    return new WorkspacePolicyStore(options);
}
//# sourceMappingURL=workspace-policy.js.map