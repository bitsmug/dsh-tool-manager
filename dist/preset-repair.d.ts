/**
 * Re-attach live Agents to the registry instance that replaced the one they
 * were composed against.
 *
 * DSH replaces the whole `agent-preset-registry` service when the Loader
 * restarts that node, and `dsh-scope` refuses to bind a scope key twice
 * (`bindScopeParent()` throws for a key that already has a parent). The
 * replacement instance therefore cannot `join()` an Agent composed by the
 * retired one: `composedPreset()` answers `undefined`, the preset's standing
 * composition was disposed with the old fiber, and the Session silently runs
 * on whatever the root bundle provides.
 *
 * The re-link capability does exist — it is the `ScopeParentBinding` handle
 * `bindScopeParent()` returned to the instance that bound the Agent, and its
 * `rebind()` re-links an already-bound key by design. That handle lives in the
 * registry's per-instance `bindings` WeakMap, and nothing public exposes the
 * Agent's scope key, but both are plain data this plugin can still reach:
 *
 * - the retired instance stays alive while a reference exists, and its
 *   `bindings` map still holds the handle it took for each live Agent;
 * - the key is the `Symbol("dsh.scope")`-tagged own property `createScope()`
 *   defined on the Agent's context, and a `WeakMap.get()` probe identifies it
 *   without depending on the symbol's identity.
 *
 * Replaying the registry's own `bind()`/`join()` bookkeeping against the live
 * instance then restores the Agent without a restart. Everything here is
 * feature-detected: a DSH that renames or privatizes these fields gets a
 * refused repair and one warning, never a throw.
 */
import type { AgentLike, AgentPresetsLike } from "./dsh.js";
/** One re-attach attempt, recorded so a live Host can explain itself. */
export interface RepairAttempt {
    at: number;
    id?: string;
    preset?: string;
    /** How it ended: `re-attached`, `same-instance`, or why it gave up. */
    outcome: string;
}
/** What one live Agent resolves, for `GET /tool-manager/api/repair`. */
export interface RepairAgentDiagnostics {
    id?: string;
    /** The preset the live instance reports for this Agent, if any. */
    composed?: string;
    /** The preset its Session log declares. */
    declared?: string;
    /** The preset this plugin last used for it. */
    preset?: string;
    /** How many tools its baseline snapshot holds. */
    baseline?: number;
}
/** What the repair can see right now, for `GET /tool-manager/api/repair`. */
export interface RepairDiagnostics {
    /** Whether a live registry instance is known. */
    live: boolean;
    /** Whether the instance it replaced is still reachable for its handles. */
    retired: boolean;
    /** Whether the live instance exposes the internals the repair needs. */
    liveCapable: boolean;
    /** Whether the retired instance still exposes its bindings map. */
    retiredCapable: boolean;
    /** Why a repair was refused, newest last; empty when nothing was refused. */
    refusals: readonly string[];
    /** The most recent re-attach attempts, newest last. */
    attempts: readonly RepairAttempt[];
}
export interface PresetRepairOptions {
    /** Report a refusal or failure once per reason, so a broken host stays quiet. */
    warn: (message: string) => void;
}
/** The last registry instance this plugin saw, plus the one it replaced. */
export declare class PresetBindingRepair {
    private readonly options;
    private readonly reported;
    /** Refusals in the order they happened, for diagnostics(). */
    private readonly refused;
    /** Recent re-attach attempts, newest last, for diagnostics(). */
    private readonly attempts;
    constructor(options: PresetRepairOptions);
    /** Remember the instance DSH publishes, keeping the one it replaced. */
    observe(live: AgentPresetsLike | undefined): void;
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
    boundPreset(agent: AgentLike): string | undefined;
    /** Record one attempt so a live Host can explain what it decided. */
    private note;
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
    relink(agent: AgentLike, wanted: string | undefined): Promise<boolean>;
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
    private remount;
    /** Publish the re-linked binding and release the revision when the Agent dies. */
    private adopt;
    /** Drop the retired instance's reference to the revision it used to hold. */
    private release;
    /** Snapshot what the repair can see, so a live Host can be diagnosed. */
    diagnostics(): RepairDiagnostics;
    private refuse;
}
//# sourceMappingURL=preset-repair.d.ts.map