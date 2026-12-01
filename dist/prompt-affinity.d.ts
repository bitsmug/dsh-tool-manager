/**
 * Which tools a `tool:*` prompt section introduces, learned from registration.
 *
 * DSH's prompt sections carry no "this section describes these tools"
 * metadata (`PromptSection` is name/order/text/interpolate/complete), and
 * `ToolDefinition` has no owner or source field. The structural signal is
 * registration identity: a Cordis service method runs with `this.ctx` bound to
 * the *calling* context, so `systemPrompt.section()` and `tools.register()` can
 * both name the plugin fiber that made the call.
 *
 * Most registrations happen after this plugin starts on a profile, and are
 * recorded directly by the method wrappers below. The built-in
 * `preset-standard` definition, however, lives in the web-app bundle and may
 * be mounted before the profile bundle that contains this plugin, or may be
 * composed by DSH after the profile plugin starts. Sections that already exist
 * when the observer is installed are recovered immediately; when the Preset's
 * scoped layers appear later, the first prompt assembly re-runs the recovery.
 * For both paths this module reads the live Cordis fiber registry: each fiber
 * retains the plugin callback whose source declares its section names and tool
 * definitions, and the fiber's effect sequence records the exact order in
 * which it called `systemPrompt.section()` and `tools.register()`. Matching
 * those two ordered lists recovers exact ownership without inspecting prompt
 * text or guessing a package-to-tool table.
 *
 * The store lives on `globalThis` because DSH reloads a plugin node by
 * re-applying it on the same Fiber: a fresh module instance must keep the
 * registrations learned before the reload. Prototype wrappers are installed
 * once per prototype and only observe; they delegate every call unchanged.
 */
/** The tool family a prompt section introduces, when its author is known. */
export interface PromptToolFamily {
    /** Whether a registering fiber was observed for this section name. */
    readonly owned: boolean;
    /** Every tool name those fibers registered, across the process. */
    readonly tools: readonly string[];
}
/**
 * Registration-identity view of prompt sections and tool families.
 *
 * One instance is enough per process; {@link PromptToolAffinity.shared}
 * returns it. Instances are stateless themselves — every observation is kept
 * in the process-wide store so a plugin reload cannot lose it.
 */
export declare class PromptToolAffinity {
    /** The process-wide instance shared by every plugin reload. */
    static shared(): PromptToolAffinity;
    /**
     * Start observing section and tool registrations, then recover sections
     * that were already mounted before this plugin loaded.
     *
     * @param systemPrompt - the live `systemPrompt` service, or `undefined`.
     * @param tools - the live global `tools` service, or `undefined`.
     * @param registry - the live Cordis registry, or `undefined`.
     */
    install(systemPrompt: unknown, tools: unknown, registry?: unknown): void;
    /**
     * Recover ownership for sections that were registered before `install()`.
     *
     * This is intentionally structural: it uses the live fiber's callback source
     * and effect order, not the prompt section's prose. A section is learned only
     * when both its declaration and its tool definitions are found in the same
     * plugin callback (or in the same entry's module when a helper is involved).
     */
    learnExisting(registry: unknown, systemPrompt: unknown, tools: unknown): void;
    /**
     * Recover sections that were mounted after the initial {@link install}, as
     * happens when DSH composes the default Preset after this profile plugin
     * starts. A lookup runs during prompt assembly, at which point the Preset's
     * scoped layers exist; only rerun the scan when the layer names changed.
     */
    private ensureLearnedForCurrentLayers;
    /**
     * The tools registered by the fibers that registered `sectionName`, plus any
     * exact tool family recovered from that section's pre-mounted plugin.
     *
     * @param sectionName - full prompt-section name, e.g. `tool:jobs`.
     * @returns `owned: false` when no registering fiber or tool declaration was
     *   observed, which the caller must treat as "not a tool family" rather than
     *   "empty family".
     */
    lookup(sectionName: string): PromptToolFamily;
}
/**
 * Clear the process-wide store. Intended for tests that need a clean process.
 */
export declare function resetPromptAffinity(): void;
//# sourceMappingURL=prompt-affinity.d.ts.map