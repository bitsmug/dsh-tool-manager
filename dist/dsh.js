/** Structural DSH faces used by this plugin. No @deepseek-ai runtime imports. */
/**
 * Read one Preset-service source: a fixed instance, or the live one.
 * @param source - the instance or resolver a consumer was given.
 * @returns the service, or `undefined` while DSH has none provided.
 */
export function resolvePresets(source) {
    return typeof source === "function" ? source() : source;
}
/**
 * The preset a Session runs, according to the Session log.
 *
 * Answers even when the live registry holds no binding for the Agent: the log
 * records the preset the Session started in (and every selection since), while
 * bindings belong to the instance that composed the Agent.
 * @param presets - the live registry.
 * @param agent - the Agent whose Session to read.
 * @returns the preset id, or `undefined` when the Host cannot tell.
 */
export function presetForAgent(presets, agent) {
    const read = presets.presetForSession;
    if (typeof read !== "function")
        return undefined;
    try {
        const declared = read.call(presets, agent.session);
        return typeof declared === "string" && declared !== "" ? declared : undefined;
    }
    catch {
        return undefined;
    }
}
export function asRecord(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return undefined;
    return value;
}
/** Read through one preset's revision lease and always release it. */
export async function readPresetScope(presets, id, read) {
    const lease = await presets.acquireScope(id);
    try {
        return read(lease.key);
    }
    finally {
        await lease[Symbol.asyncDispose]();
    }
}
/** Read one preset's standing schemas and always release the revision lease. */
export function schemasForPreset(presets, tools, id) {
    return readPresetScope(presets, id, (scope) => tools.schemas(scope));
}
//# sourceMappingURL=dsh.js.map