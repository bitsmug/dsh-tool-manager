import { estimateToolTokens } from "./stats.js";
/**
 * Price a preset's tools the way its transport puts them in front of the model.
 *
 * @param runtime - the Host tools service.
 * @param scope - a preset scope key from `acquireScope`.
 * @returns the PTC text model, or `undefined` for a native (JSON tool-calling)
 * preset or a Host that exposes neither definitions nor an SDK renderer.
 */
export function measurePresetTokens(runtime, scope) {
    const definitions = readDefinitions(runtime, scope);
    if (definitions.length === 0)
        return undefined;
    const executor = readExecutor(runtime, scope);
    if (executor === undefined || typeof executor.renderSdk !== "function")
        return undefined;
    // The priced model depends on the definitions alone, and the page asks for
    // every preset on every load. Keep it while the definitions still render the
    // same text: the scope key is a fresh object per lease, so it cannot be the
    // cache key, and re-pricing a 128-tool roster costs about 0.8s.
    const signature = sdkSignature(definitions);
    const priced = cacheFor(executor);
    const cached = priced.get(signature);
    if (cached !== undefined) {
        // Refresh the recency of a hit so the limit below drops a stale roster.
        priced.delete(signature);
        priced.set(signature, cached);
        return cached;
    }
    try {
        const model = priceSdkText(executor, definitions);
        priced.set(signature, model);
        if (priced.size > MODEL_CACHE_LIMIT) {
            const oldest = priced.keys().next();
            if (!oldest.done)
                priced.delete(oldest.value);
        }
        return model;
    }
    catch {
        // A renderer that fails must not cost the reader its whole catalog: fall back
        // to the JSON projection, which is what the Host would send without PTC.
        return undefined;
    }
}
function readDefinitions(runtime, scope) {
    if (typeof runtime.definitions !== "function")
        return [];
    try {
        const definitions = runtime.definitions(scope);
        if (!Array.isArray(definitions))
            return [];
        return definitions
            .filter((definition) => {
            const record = definition;
            // Only the name is required: a tool registered without a description
            // still renders (as an undocumented member), so dropping it here would
            // quietly shrink the roster and mix two pricing bases.
            return typeof record?.name === "string";
        })
            .map((definition) => ({
            name: definition.name,
            description: typeof definition.description === "string" ? definition.description : "",
            parameters: definition.parameters ?? {},
            // The SDK renderer reads `output.schema`; a tool registered without one
            // renders as `unknown`, which is exactly what the model would read.
            output: definition.output ?? {},
        }));
    }
    catch {
        return [];
    }
}
function readExecutor(runtime, scope) {
    if (typeof runtime.selectExecutor !== "function")
        return undefined;
    try {
        return runtime.selectExecutor(scope);
    }
    catch {
        return undefined;
    }
}
function priceSdkText(executor, definitions) {
    const cache = new Map();
    const renderTokens = (subset) => {
        const key = subset.map((definition) => definition.name).join("\u0000");
        let tokens = cache.get(key);
        if (tokens === undefined) {
            tokens = Math.ceil(executor.renderSdk(subset).length / 4);
            cache.set(key, tokens);
        }
        return tokens;
    };
    const transportTokens = fixedTokens(executor, definitions);
    const totalTokens = renderTokens(definitions) + transportTokens;
    // One tool's own block, not the whole roster re-rendered without it: the
    // renderer writes a 128-tool roster in 0.8s, so the leave-one-out loop was
    // what made the page slow, and the two agree to within two tokens per tool.
    const scaffold = renderTokens([]);
    const marginal = new Map();
    for (const definition of definitions) {
        marginal.set(definition.name, Math.max(0, renderTokens([definition]) - scaffold));
    }
    return {
        transport: "ptc",
        totalTokens,
        marginal: (name) => marginal.get(name),
    };
}
/**
 * Priced models per renderer, keyed by the text its definitions render.
 *
 * The renderer is the Host's registered executor, so it outlives a request and
 * prices the same text for the same definitions; a roster that changes gets a
 * new signature and is priced again. The cap keeps a few revisions' worth of
 * rosters, which is what the page walks through while the user edits presets.
 */
const modelCache = new WeakMap();
const MODEL_CACHE_LIMIT = 4;
function cacheFor(executor) {
    let priced = modelCache.get(executor);
    if (priced === undefined) {
        priced = new Map();
        modelCache.set(executor, priced);
    }
    return priced;
}
/** Everything the renderer can read, in one string: same signature, same text. */
function sdkSignature(definitions) {
    return definitions
        .map((definition) => [definition.name, definition.description, JSON.stringify(definition.parameters), JSON.stringify(definition.output ?? null)].join("\u0001"))
        .join("\u0002");
}
/**
 * Tokens a PTC request pays before any tool is declared: the `run_code`
 * schema in the request's `tools` array plus the executor's own instruction
 * sections. Both come from the Host, so this stays right when it rewords them.
 */
function fixedTokens(executor, definitions) {
    let tokens = 0;
    const transport = executor.describe?.(definitions)?.schemas?.[0];
    if (transport)
        tokens += estimateToolTokens(transport);
    for (const section of executor.sections ?? []) {
        if (typeof section?.text === "string")
            tokens += Math.ceil(section.text.length / 4);
    }
    return tokens;
}
//# sourceMappingURL=transport.js.map