import type { AgentPresetsLike, AgentPresetsSource, ContextLike, LlmRuntimeLike, ToolRuntimeLike, ToolSchemaLike } from "./dsh.js";
import { type ModelCatalogView, type ToolManagerSettings } from "./types.js";
export declare const name = "dsh-tool-manager";
export declare const inject: string[];
/**
 * A single live probe prevents one persistent Session per request or Preset.
 * Preset switches are serialized because `recompose()` mutates this Agent's
 * scope parent before its scoped tool catalog is read.
 */
export declare class PresetSchemaProbe {
    private readonly context;
    private readonly presets;
    private handle?;
    private initialization?;
    private queue;
    private disposed;
    /** The registry instance this probe's Agent is bound to. */
    private boundTo?;
    constructor(context: ContextLike, presets: AgentPresetsSource);
    inspect(presetId: string): Promise<ToolSchemaLike[]>;
    private inspectSerial;
    /**
     * Rebuild the probe Agent when DSH replaced the registry underneath it.
     *
     * The probe Session's scope parent names a generation of the retired
     * instance, which the new one does not know: `recompose()` there would leave
     * the Agent on a composition no live registry owns. Composing a fresh Agent
     * against the new instance is what re-binds it.
     */
    private rebind;
    private ensure;
    private initialize;
    dispose(): Promise<void>;
}
/**
 * The session-default preset's standing composition, composed before any other
 * preset this plugin mounts.
 *
 * `agentPresets` keeps ONE permanent standing composition per preset, and each
 * composition reconciles its own per-Agent tool registrations on every
 * `tools/change`. A blank Session is always composed from the deployment's
 * default preset and only then re-linked to the preset the mode picker names,
 * so that single switch dispatches one `tools/change` at which listeners run in
 * composition-mount order: the preset mounted FIRST disposes its per-Agent
 * registrations before the preset mounted SECOND claims the same tool names.
 *
 * Presets that install per-Agent tools — `modelSelectionSettings: true` on
 * `@deepseek-ai/dsh-tool-subagent` registers `subagent` and
 * `list_subagent_models` into the Agent's OWN scope layer — therefore lose
 * those tools on a default→preset switch whenever a non-default preset was
 * mounted first: a Session resumed in it, or this plugin's own catalog probe.
 * The tools stay missing for that Agent until it is rebuilt.
 *
 * Composing the default at plugin start pins the order to `[default, …]` for
 * the whole Host run, which is the order such a switch needs; every preset this
 * plugin mounts afterwards goes through {@link ensure} first. A failed attempt
 * is a warning, never a blocked catalog: the probe still answers from whatever
 * presets it can compose, and the next call retries.
 */
export declare class DefaultPresetMount {
    private readonly presets;
    private readonly warn;
    private attempt?;
    private readyOn?;
    constructor(presets: AgentPresetsSource, warn: (message: string) => void);
    /**
     * Resolve once the default preset's standing composition exists, once its
     * composing attempt settled, or immediately when it already did.
     */
    ensure(): Promise<void>;
    private compose;
}
/** Current live-session additions to the direct preset-scope catalog. */
export interface PresetCatalog {
    schemasFor(presetId: string): ToolSchemaLike[];
    /** Compose the default before a consumer acquires a preset scope. */
    ensure(presetId: string): Promise<void>;
    ensureAll(): Promise<void>;
}
export interface PresetCatalogOptions {
    defaultPreset: DefaultPresetMount;
    /** Current, unmasked baselines of real live Agents of one Preset. */
    observed: (presetId: string) => readonly ToolSchemaLike[];
}
/**
 * Build the per-Preset catalog readers shared by the snapshot and save paths.
 *
 * Standing registrations are read directly under a Preset revision lease.
 * This catalog adds only currently live Sessions; no probe or historical
 * observation is treated as evidence that a tool is currently available.
 */
export declare function createPresetCatalog(options: PresetCatalogOptions): PresetCatalog;
export declare function apply(ctx: unknown): void;
/**
 * Every tool name the page can show for one Preset: the standing composition
 * unioned with currently live Agent-scoped registrations. Historical probes
 * are not part of the catalog.
 *
 * Returns `undefined` if the standing composition cannot be read: unchanged
 * saved groups may be kept, but new or modified groups cannot be validated.
 */
export declare function visiblePresetToolNames(presets: AgentPresetsLike, tools: ToolRuntimeLike, catalog: Pick<PresetCatalog, "schemasFor" | "ensure">, presetId: string): Promise<string[] | undefined>;
export declare function assertNoEmptyGroups(presets: AgentPresetsLike, tools: ToolRuntimeLike, settings: ToolManagerSettings, 
/** Composes the session default before this call mounts any other preset. */
composeDefaultFirst?: () => Promise<void>, 
/**
 * Reads the tool names one Preset can actually expose. Callers that have a
 * merged catalog must pass it: a standing-only read misses the tools plugins
 * register into each Agent's own scope, which the page lists and the runtime
 * happily opens. `undefined` permits only unchanged saved groups.
 */
toolNamesFor?: (presetId: string) => Promise<string[] | undefined> | string[] | undefined, baseline?: ToolManagerSettings): Promise<void>;
/**
 * The models the settings page may offer for AI generation.
 *
 * Same projection DSH's own model selector uses: every registered route, the
 * models it advertises, and each model's own reasoning efforts. A route whose
 * catalog cannot be read is reported as a failure instead of being dropped, and
 * a model whose exact metadata cannot be resolved keeps its name without
 * efforts — a provider outage must not empty the whole picker.
 * @param llm - the live `llm` service.
 * @returns provider groups in registration order, plus per-provider failures.
 */
export declare function readModelCatalog(llm: LlmRuntimeLike): Promise<ModelCatalogView>;
export { TOOL_MANAGER_PROBE_SESSION_ID } from "./types.js";
export { CompositionWatch, isBlankSession } from "./composition-watch.js";
export type { CompositionWatchOptions } from "./composition-watch.js";
export type * from "./types.js";
//# sourceMappingURL=index.d.ts.map