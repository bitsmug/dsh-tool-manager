import type { AgentLike, AgentPresetsSource, ContextLike, ToolSchemaLike } from "./dsh.js";
import { type RepairAgentDiagnostics, type RepairDiagnostics } from "./preset-repair.js";
import type { UserNoticeInput } from "./notices.js";
import { PromptToolAffinity } from "./prompt-affinity.js";
import { type PresetToolPolicy, type ToolManagerSettings } from "./types.js";
export interface WorkspacePolicyProvider {
    /** Re-evaluate Session membership and load its workspace config before a step. */
    prepare(agent: AgentLike): Promise<boolean>;
    policy(agent: AgentLike, presetId: string | undefined, base: PresetToolPolicy): PresetToolPolicy;
    workspaceOf(agent: AgentLike): string | undefined;
    release(agent: AgentLike): void;
}
export declare class ToolPolicyRuntime {
    private readonly ctx;
    /** The live registry, or a resolver: DSH replaces the instance on reload. */
    private readonly presets;
    /** The reader's inbox: what the model cannot fix and the person must see. */
    private readonly onUserNotice?;
    /** Called when a repair succeeds, so its transient notice can be withdrawn. */
    private readonly onBindingHealed?;
    /**
     * Registration-identity view of prompt sections and their tool families.
     * Defaults to the process-wide instance so a plugin reload keeps what was
     * learned before it. Tests pass a fresh instance with a reset store.
     */
    private readonly affinity;
    private settings;
    private readonly states;
    private readonly observedSchemas;
    /** Re-attaches Sessions to a registry instance that replaced their own. */
    private readonly repairs;
    /** Sessions whose re-attach already failed once, so the log stays readable. */
    private readonly healFailures;
    private mutating;
    private refreshQueued;
    private discoveryDisposer?;
    /** The MCP-style proxy pair, registered only while some preset uses mcp mode. */
    private mcpDisposers;
    private mcpRegistered;
    /**
     * Whether `system-prompt/assemble` still owns the tool declarations.
     * DSH < 0.2.2 hands over a PromptAssembly (declarations included);
     * DSH >= 0.2.2 hands over a PromptPresentation and re-attaches the
     * provider's declarations after the waterfall. Undefined until the first
     * assembly with something to hide is observed.
     */
    private declarationFiltering;
    /** Names `restrict()` refused because they are not global tools. */
    private readonly unrestrictable;
    private warnedUnrestrictable;
    /**
     * Whether this Host filters the per-step admitted set.
     * DSH >= 0.2.2 derives declarations, PTC bindings, and execution lookup from
     * `tools.resolve()`, which is the only seam that can hide a registration made
     * in the Agent's own scope. `undefined` on older Hosts (no `resolve`).
     */
    private stepFilter;
    private restoreStepFilter?;
    private restoreSchemasBridge?;
    private restoreLegacySdkFilter?;
    private restoreWorkspaceAssembly?;
    /** The registry instance the observed schemas belong to. */
    private presetsInstance?;
    private workspacePolicies?;
    private readonly workspaceInitializations;
    constructor(ctx: ContextLike, 
    /** The live registry, or a resolver: DSH replaces the instance on reload. */
    presets: AgentPresetsSource, initial: ToolManagerSettings, 
    /** The reader's inbox: what the model cannot fix and the person must see. */
    onUserNotice?: ((notice: UserNoticeInput) => void) | undefined, 
    /** Called when a repair succeeds, so its transient notice can be withdrawn. */
    onBindingHealed?: ((sessionId: string | undefined, presetId: string | undefined) => void) | undefined, 
    /**
     * Registration-identity view of prompt sections and their tool families.
     * Defaults to the process-wide instance so a plugin reload keeps what was
     * learned before it. Tests pass a fresh instance with a reset store.
     */
    affinity?: PromptToolAffinity);
    setWorkspacePolicies(provider: WorkspacePolicyProvider): void;
    /** Reconcile only after the workspace loader has committed a complete file. */
    workspaceChanged(root: string): void;
    private invalidateChangedWorkspacePolicy;
    /** Public diagnostic view uses the exact same per-Agent policy as execution. */
    effectivePolicy(agent: AgentLike): PresetToolPolicy;
    private prepareWorkspace;
    start(): void;
    update(next: ToolManagerSettings): void;
    private install;
    private uninstall;
    private presetId;
    /** The preset a Session runs, per the Session log, when the live registry has no binding. */
    private declaredPreset;
    /** Whether the live registry lost this Agent's preset binding to a reload. */
    private lostBinding;
    /**
     * Drop observations taken through a registry instance DSH has replaced.
     *
     * A preset id identifies a composition of ONE registry instance. After a
     * reload the same id is a different composition, so schemas observed under
     * the retired instance would describe tools no live preset owns.
     */
    private retain;
    private policy;
    private hostTools;
    private inheritedSchemas;
    private observe;
    observeSchemas(presetId: string, schemasToAdd: readonly ToolSchemaLike[]): void;
    observedSchemasFor(presetId: string): ToolSchemaLike[];
    /** Number of tracked live Sessions contributing to one Preset's catalog. */
    liveSessionCountFor(presetId: string): number;
    /** Current, unmasked baselines of real live Sessions, never historical probes. */
    liveSessionSchemasFor(presetId: string): ToolSchemaLike[];
    private installLocalPolicy;
    private queueBaselineRefresh;
    private refreshAllBaselines;
    /**
     * Adopt names the live inherited surface gained since the snapshot.
     *
     * The baseline is a snapshot, and a snapshot can miss a registration that
     * lands outside a `tools/change` edge: a plugin installed while the runtime
     * was still starting, a standing Preset re-mounting, or a composition reload
     * that re-registers tools without emitting a change. A stale baseline makes a
     * saved on-demand group resolve to zero tools, so the group silently drops
     * out of the catalog and its tools stay visible — the "the group only works
     * after restarting DSH" report. One live `schemas(agent)` read per step is a
     * map walk and keeps the policy, the catalog and the step on one tool set.
     *
     * The visible surface is read first: this Agent's own restriction only ever
     * removes names, so a name it shows that the snapshot lacks is proof of a new
     * registration. Only then is the restriction lifted for a full read — adopting
     * the restricted view would drop every grouped tool from the snapshot and
     * `reconcile()` would then un-hide them. A surface that merely shrank can be
     * the transient gap of a composition swap, which the debounced `tools/change`
     * refresh in `refreshAllBaselines()` settles.
     * @param state - the Agent whose baseline may have drifted.
     * @returns whether the baseline changed.
     */
    private syncBaseline;
    /** Refresh the baseline of the Agent a `tools.resolve()` call belongs to. */
    private syncStepBaseline;
    private openGroup;
    /**
     * React to one Session event.
     *
     * Only a completed compaction matters here, and only to get ahead of the
     * tool-set resolution that always runs before `agent/pre-step`. The pre-step
     * call still applies the policy (and publishes the reset catalog), so a lost
     * event cannot strand the state; the cursor makes the second call idle.
     * @param session - the Session that appended the event.
     * @param event - the appended event.
     */
    private onSessionEvent;
    /** The live state whose Agent owns one Session. */
    private stateForSession;
    /**
     * Apply the compaction policy for the Agent a `tools.resolve()` call belongs
     * to, before the host snapshots that step's tool set.
     * @param context - the scope passed to `tools.resolve()`.
     */
    private applyCompactionPolicyFor;
    /**
     * Re-derive the opened groups once a compaction has landed.
     *
     * Compaction rewrites the model-visible surface, so the `tool_list` results
     * that justified older openings may no longer be in the transcript the model
     * reads. When the Preset asks for a limit, keeping every group ever opened
     * would spend context on tools the compacted history no longer mentions; the
     * groups touched since the previous compaction stay open and the rest fall
     * back to on-demand, where `tool_list` can reopen them.
     *
     * The new set comes from replaying the whole log, not from patching the live
     * one, so a prune and the restore after a restart always agree. Only events
     * appended since the last scan are walked to find the trigger, and a full
     * replay then runs once per completed compaction.
     * @param state - the Agent whose exposure set may need narrowing.
     */
    private applyCompactionPolicy;
    private onPreStep;
    /**
     * Re-attach this Session to a registry instance that replaced its own.
     *
     * A registry reload disposes the standing composition the Agent's scope
     * points at, so the Session silently drops to root-bundle tools. Re-linking
     * the Agent's ancestry to the live instance's revision restores them before
     * this step resolves its tool set, which is the only point where it can
     * happen without rebuilding the Agent (and therefore without a restart).
     * @param state - the Agent whose preset binding may have been retired.
     */
    /** What the registry re-attach can see, for the diagnostic endpoint. */
    repairDiagnostics(): RepairDiagnostics & {
        agents: RepairAgentDiagnostics[];
    };
    /** One row per live Agent: what it resolves now, and what it should resolve. */
    private diagnoseAgents;
    private healBinding;
    /**
     * Tell the person that a Session lost its tools and cannot get them back.
     *
     * `healBinding` runs first and is the preferred outcome; this is the residual
     * case (the handles died with the replaced instance, or the preset no longer
     * exists). Then only a rebuilt Agent helps, and the reader is the one who has
     * to act, so the notice goes to the banner — never into the transcript: a
     * model-side reminder cannot restore a tool set and is easy to miss.
     */
    private reportLostBinding;
    /**
     * Register `tool_list` on the host/global tools layer, not per agent.
     *
     * PTC prompt assembly projects inherited (global + preset-standing) tools
     * into the SDK. A scope-local registration on `agent.ctx` is visible to
     * `schemas(agent)` after the fact, but is easy to lose at `agent/created`
     * and is the wrong layer for the generated SDK. `skill` works in PTC
     * because the preset standing scope inherits it; `tool_list` must do the
     * same. Presets without active (non-empty) on-demand groups hide it with `restrict()`.
     */
    private registerDiscovery;
    /**
     * Register or drop the MCP-style proxy pair.
     *
     * The pair only exists while at least one preset runs mcp mode: a groups-only
     * install must keep its inherited surface byte-for-byte unchanged. Returns
     * whether the registration state changed, so the caller can re-snapshot every
     * live baseline.
     */
    private syncMcpTools;
    /**
     * Return every member of one on-demand group.
     *
     * Group-only on purpose: the catalog the model already reads lists each
     * group's name and description, so a second keyword path would only add a
     * slower way to reach the same tools.
     */
    private mcpFind;
    private discoveryDefinition;
    /**
     * Hide the policy's names from every per-step tool set.
     *
     * DSH 0.2.2 builds each step's admitted set from `tools.resolve()`, then
     * derives the model-facing declarations, the PTC bindings, and execution
     * lookup from it. Unlike `restrict()`, that set is NOT exempting the Agent's
     * own registrations, so this is the only seam able to hide a tool another
     * plugin registered into `agent.ctx` — the exact behaviour the prompt
     * waterfall provided before 0.2.2.
     *
     * The seam is a method on the shared `ToolsService` prototype, so one patch
     * covers the host service and every Agent-scoped derivation of it. Every
     * failure path returns the untouched set: a wrong guess here must degrade to
     * "visible but still blocked by the guard", never to a broken step.
     */
    private installStepFilter;
    /**
     * Give a PTC program a binding for every reachable tool, not just the declared
     * ones.
     *
     * PTC instantiates each program's `tools` namespace from
     * `tools.schemas(agent, toolSet)`, while the SDK text it shows the model comes
     * from `tools.definitions(agent, toolSet)`. Both walk the same step view, so a
     * grouped tool has no binding and `await tools.name()` dies as a TypeError
     * before the guarded pipeline ever sees it. Answering `schemas()` from the
     * projected set's second face splits the two: the SDK keeps the always-on
     * roster, and every grouped tool keeps a binding validated against its real
     * schema and logged under its real name.
     *
     * Native tool calling does not read `schemas()` for dispatch — it resolves
     * through `tools.executable()` and the map's `get()` — so it keeps the
     * declared-only answer and the MCP token saving is unchanged.
     */
    private installSchemasBridge;
    /** Load the workspace before Host providers render schemas and the PTC SDK. */
    private installWorkspaceAssembly;
    /**
     * Older Hosts render the PTC SDK from sdkSchemas(scope) rather than the
     * step-set projection. Filter this presentation only; execution continues
     * through the untouched registry and its guards.
     */
    private installLegacySdkFilter;
    /** Remove this Agent's hidden names from one resolved step set. */
    private filterStepToolSet;
    private reconcile;
    private applyDeny;
    /**
     * Remember names `restrict()` refused because they are not global tools.
     *
     * These are registrations owned by the Agent's own scope (delegation and
     * scheduled-task tools are the common ones). DSH < 0.2.2 still hid them by
     * filtering the prompt assembly; DSH >= 0.2.2 cannot, so the call guard is
     * the only remaining enforcement and the model keeps seeing the name.
     */
    private noteUnrestrictable;
    /** Explain the remaining limitation once, and only when it actually bites. */
    private warnUnrestrictable;
    private warn;
    dispose(): Promise<void>;
}
//# sourceMappingURL=runtime.d.ts.map