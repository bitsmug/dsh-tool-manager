const HISTORY_KEY = Symbol.for("dsh-tool-manager.preset-registry-history");
/** How many re-attach attempts to remember for diagnostics. */
const ATTEMPT_LIMIT = 20;
function registryHistory() {
    const holder = globalThis;
    holder[HISTORY_KEY] ??= {};
    return holder[HISTORY_KEY];
}
/** The last registry instance this plugin saw, plus the one it replaced. */
export class PresetBindingRepair {
    options;
    reported = new Set();
    /** Refusals in the order they happened, for diagnostics(). */
    refused = [];
    /** Recent re-attach attempts, newest last, for diagnostics(). */
    attempts = [];
    constructor(options) {
        this.options = options;
    }
    /** Remember the instance DSH publishes, keeping the one it replaced. */
    observe(live) {
        if (live === undefined)
            return;
        const history = registryHistory();
        if (history.live === live)
            return;
        history.retired = history.live;
        history.live = live;
    }
    /**
     * The preset an Agent was last bound to, read from the binding itself.
     *
     * The Session projection is the authoritative answer for what an Agent
     * *should* run, but it belongs to one registry instance and is rebuilt lazily;
     * the binding that is about to be repaired still names the composition the
     * Agent actually lost, which is enough to restore it.
     * @param agent - the Agent to inspect.
     * @returns the preset id, when any instance still holds a binding for it.
     */
    boundPreset(agent) {
        const history = registryHistory();
        for (const candidate of [history.retired, history.live]) {
            const bindings = candidate?.bindings;
            if (bindings === undefined || typeof bindings.get !== "function")
                continue;
            const key = scopeKeyOf(agent.ctx, bindings);
            if (key === undefined)
                continue;
            const presetId = bindings.get(key)?.generation?.mount?.presetId;
            if (typeof presetId === "string")
                return presetId;
        }
        return undefined;
    }
    /** Record one attempt so a live Host can explain what it decided. */
    note(agent, presetId, outcome) {
        this.attempts.push({
            at: Date.now(),
            ...(agent.id === undefined ? {} : { id: agent.id }),
            ...(presetId === undefined ? {} : { preset: presetId }),
            outcome,
        });
        if (this.attempts.length > ATTEMPT_LIMIT)
            this.attempts.splice(0, this.attempts.length - ATTEMPT_LIMIT);
    }
    /**
     * Move one Agent's preset ancestry onto the live instance's revision.
     *
     * Mirrors `mount()`: `retain()` leases the revision, the re-linked binding
     * takes its own reference, and the lease is released afterwards. A revision
     * the live instance does not have throws (`agent-preset/not-found`,
     * `agent-preset/invalid`) and the caller decides what to report.
     * @param agent - the Agent to re-attach.
     * @param wanted - the preset its Session runs; read from the lost binding when
     *   the Session projection is not available on the replacement instance.
     * @returns whether the Agent now resolves that preset on the live instance.
     */
    async relink(agent, wanted) {
        const history = registryHistory();
        const live = history.live;
        const retired = history.retired;
        const presetId = wanted ?? this.boundPreset(agent);
        if (live === undefined) {
            this.note(agent, presetId, "no-live-instance");
            return false;
        }
        if (presetId === undefined) {
            this.note(agent, presetId, "no-preset-id");
            return false;
        }
        // Case A: the instance is the same, but the definition was re-registered
        // (`dsh-agent-preset` restarts whenever `agentPresets` is replaced). The
        // Agent still holds a binding here, so the registry's own bind() path can
        // rebind it; no handle from a dead instance is needed.
        const sameInstance = live.bindings !== undefined
            && scopeKeyOf(agent.ctx, live.bindings) !== undefined;
        if (sameInstance) {
            this.note(agent, presetId, "same-instance");
            return this.remount(live, agent, presetId);
        }
        // Case B: the instance was replaced. Only the retired instance still holds
        // the `ScopeParentBinding` this Agent needs, so it has to be reachable.
        if (retired === undefined || live === retired) {
            this.note(agent, presetId, "no-retired-instance");
            return false;
        }
        if (typeof live.retain !== "function" || typeof live.collect !== "function") {
            return this.refuse("no-retain", "the registry exposes no retain()/collect()");
        }
        const bindings = retired.bindings;
        if (bindings === undefined || typeof bindings.get !== "function") {
            return this.refuse("no-bindings", "the replaced registry exposes no bindings map");
        }
        const key = scopeKeyOf(agent.ctx, bindings);
        if (key === undefined) {
            return this.refuse(`no-key:${agent.id ?? "?"}`, `Agent ${agent.id ?? "<unknown>"} has no binding on the replaced registry instance`);
        }
        const binding = bindings.get(key);
        const parent = binding?.parent;
        if (typeof parent?.rebind !== "function") {
            return this.refuse(`no-rebind:${agent.id ?? "?"}`, `Agent ${agent.id ?? "<unknown>"}: the retained binding exposes no rebind()`);
        }
        const generation = await live.retain(presetId);
        try {
            // The re-linked binding holds its own reference, exactly as join() takes one.
            generation.users = (generation.users ?? 0) + 1;
            try {
                parent.rebind(generation.key);
            }
            catch (error) {
                generation.users -= 1;
                throw error;
            }
            this.adopt(live, bindings, agent, key, parent, generation);
            this.release(live, binding?.generation);
            emitToolsChange(live);
            const composed = typeof live.composedPreset === "function"
                ? live.composedPreset(agent.ctx)
                : generation.mount?.presetId;
            this.note(agent, presetId, composed === presetId ? "re-attached" : `composed=${String(composed)}`);
            return composed === presetId;
        }
        finally {
            // Drop the lease retain() took; the binding keeps its own reference.
            generation.users = (generation.users ?? 1) - 1;
            await live.collect(generation);
        }
    }
    /**
     * Re-mount an Agent on the instance that already knows it.
     *
     * `mount()` is the registry's own entry point: it leases the current revision
     * of `presetId`, and `bind()` sees the existing binding and calls `rebind()`
     * instead of `bindScopeParent()`. That is precisely the path a definition
     * re-registration needs, so the plugin never has to reimplement it.
     * @param live - the registry instance DSH currently publishes.
     * @param agent - the Agent to re-attach.
     * @param presetId - the preset its Session runs.
     * @returns whether the Agent now resolves that preset.
     */
    async remount(live, agent, presetId) {
        if (typeof live.mount !== "function") {
            return this.refuse("no-mount", "the registry exposes no mount() to re-attach a known Agent");
        }
        await live.mount(agent.ctx, presetId);
        const composed = typeof live.composedPreset === "function"
            ? live.composedPreset(agent.ctx)
            : presetId;
        return composed === presetId;
    }
    /** Publish the re-linked binding and release the revision when the Agent dies. */
    adopt(live, bindings, agent, key, parent, generation) {
        const next = { parent, generation };
        // Keep both maps consistent: future bind() calls on either instance rebind
        // instead of trying to join a key that already has a parent.
        bindings.set?.(key, next);
        live.bindings?.set?.(key, next);
        const release = () => {
            live.bindings?.delete?.(key);
            bindings.delete?.(key);
            generation.users = (generation.users ?? 1) - 1;
            void live.collect?.(generation);
        };
        // The registry wires the same release through the Agent's own effect; do it
        // here so the revision cannot outlive the Agent that joined it.
        try {
            agent.ctx.effect?.(() => release, "tool-manager.preset-relink");
        }
        catch {
            // A refused effect only costs a retained revision, never correctness.
        }
    }
    /** Drop the retired instance's reference to the revision it used to hold. */
    release(live, generation) {
        if (generation === undefined || typeof generation.users !== "number")
            return;
        generation.users -= 1;
        void live.collect?.(generation);
    }
    /** Snapshot what the repair can see, so a live Host can be diagnosed. */
    diagnostics() {
        const history = registryHistory();
        const live = history.live;
        const retired = history.retired;
        return {
            live: live !== undefined,
            retired: retired !== undefined && retired !== live,
            liveCapable: typeof live?.retain === "function" && typeof live?.collect === "function",
            retiredCapable: retired?.bindings !== undefined && typeof retired.bindings.get === "function",
            refusals: [...this.refused],
            attempts: [...this.attempts],
        };
    }
    refuse(key, reason) {
        if (!this.reported.has(key)) {
            this.reported.add(key);
            this.refused.push(`${key}: ${reason}`);
            this.options.warn(`tool-manager: cannot re-attach a Session to the reloaded agent preset registry: ${reason}.`);
        }
        return false;
    }
}
/**
 * Read the scope key `createScope()` tagged onto a context.
 *
 * The tag is a symbol-keyed property whose value is the key itself. It is not
 * necessarily an own property: `Context.extend()` returns a shadowed object when
 * the context has a use-site shadow, and the tag then lives on the prototype.
 * Walking the whole chain and probing each symbol value against the retired
 * instance's bindings map finds it without hardcoding the symbol's identity.
 */
function scopeKeyOf(ctx, bindings) {
    if (ctx === null || typeof ctx !== "object")
        return undefined;
    for (let cursor = ctx; cursor !== null; cursor = Object.getPrototypeOf(cursor)) {
        let keys;
        try {
            keys = Reflect.ownKeys(cursor);
        }
        catch {
            return undefined;
        }
        for (const symbol of keys) {
            if (typeof symbol !== "symbol")
                continue;
            let value;
            try {
                value = ctx[symbol];
            }
            catch {
                continue;
            }
            if (value === null || value === undefined)
                continue;
            if (typeof value !== "object" && typeof value !== "function")
                continue;
            let bound;
            try {
                bound = bindings.get(value);
            }
            catch {
                continue;
            }
            if (bound !== undefined)
                return value;
        }
    }
    return undefined;
}
/** Emit the invalidation the registry raises after any composition change. */
function emitToolsChange(live) {
    try {
        live.owner?.emit?.("tools/change");
    }
    catch {
        // Observers are best-effort; the next step resolves tools anyway.
    }
}
//# sourceMappingURL=preset-repair.js.map