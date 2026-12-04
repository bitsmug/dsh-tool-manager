import type {
  AgentLike,
  AgentPresetsLike,
  AgentPresetsSource,
  ContextLike,
  ToolRuntimeLike,
  ToolSchemaLike,
} from "./dsh.js";
import { presetForAgent, readSchemas, resolvePresets, serviceIdentity } from "./dsh.js";
import {
  applyCatalogDecision,
  catalogEntriesFromGroups,
  catalogHistory,
  isEnterDecision,
} from "./catalog.js";
import { restoredExposureNames } from "./exposure-history.js";
import {
  applyMcpNoticeDecision,
  createMcpToolDefinitions,
  mcpNoticeHistory,
  groupLookup,
  type McpGroupLookupResult,
} from "./mcp-mode.js";
import { PresetBindingRepair, registryOwnsAgentBinding, type RepairAgentDiagnostics, type RepairDiagnostics } from "./preset-repair.js";
import type { UserNoticeInput } from "./notices.js";
import { PromptToolAffinity } from "./prompt-affinity.js";
import {
  asRecord,
  denyNames,
  findGroup,
  groupOpenKey,
  subGroupFor,
  subGroupOpenKey,
  groupForTool,
  isMcpMode,
  matchesAnyPattern,
  mcpGroupedNames,
  mcpGroups,
  parseKnownRestrictable,
  policyFor,
  resolveOnDemandGroups,
  sameNames,
} from "./policy.js";
import {
  DISCOVERY_TOOL_NAME,
  MCP_FIND_TOOL_NAME,
  PTC_TRANSPORT_NAME,
  isToolManagerProbeSession,
  type PresetToolPolicy,
  type ToolListResult,
  type ToolManagerSettings,
} from "./types.js";

export interface WorkspacePolicyProvider {
  /** Re-evaluate Session membership and load its workspace config before a step. */
  prepare(agent: AgentLike): Promise<boolean>;
  policy(agent: AgentLike, presetId: string | undefined, base: PresetToolPolicy): PresetToolPolicy;
  workspaceOf(agent: AgentLike): string | undefined;
  release(agent: AgentLike): void;
}

interface AgentState {
  readonly agent: AgentLike;
  /**
   * Last preset this Agent was observed on.
   *
   * DSH binds an Agent to a revision of the registry instance that composed it.
   * When that instance is reloaded the new one holds no such binding and
   * reports no preset for the Agent, which would read as "no policy" — every
   * tool the user disabled would come back. The remembered id keeps the policy
   * the Session was actually running under in force.
   */
  preset?: string;
  /** Whether the lost registry binding was already explained to this Session. */
  bindingNotice?: boolean;
  baseline: string[];
  baselineSchemas: ToolSchemaLike[];
  /** The preset the baseline came from, separate from later mode switches. */
  baselinePreset?: string;
  /** Registry identity that actually owns the Agent's current binding. */
  baselineOwner?: AgentPresetsLike;
  restriction?: () => void;
  guard?: () => void;
  assemblyFilter?: () => void;
  readonly exposures: Set<string>;
  /** Event position the exposure fold has already consumed. */
  exposureScanSeq: number;
  /** Whether the next catalog publication must explain a compaction reset. */
  catalogReset?: boolean;
  /** Last applied effective policy, used to isolate workspace invalidations. */
  workspacePolicySignature?: string;
  workspaceReset?: boolean;
}

const RECENT_SESSION_LIMIT = 5;
const RECENT_SCHEMA_LIMIT = 512;
const RECENT_BYTES_LIMIT = 256 * 1024;
const RECENT_TTL_MS = 24 * 60 * 60 * 1000;

interface RecentSessionSnapshot {
  id: string;
  at: number;
  schemas: ToolSchemaLike[];
  truncated: boolean;
}

export class ToolPolicyRuntime {
  private settings: ToolManagerSettings;
  private readonly states = new Map<AgentLike, AgentState>();
  private readonly observedSchemas = new Map<string, Map<string, ToolSchemaLike>>();
  private readonly recentSessions = new Map<string, RecentSessionSnapshot[]>();
  /** Re-attaches Sessions to a registry instance that replaced their own. */
  private readonly repairs: PresetBindingRepair;
  /** Sessions whose re-attach already failed once, so the log stays readable. */
  private readonly healFailures = new Set<string>();
  private mutating = false;
  private refreshQueued = false;
  private discoveryDisposer?: () => void;
  /** The MCP-style proxy pair, registered only while some preset uses mcp mode. */
  private mcpDisposers: Array<() => void> = [];
  private mcpRegistered = false;
  /**
   * Whether `system-prompt/assemble` still owns the tool declarations.
   * DSH < 0.2.2 hands over a PromptAssembly (declarations included);
   * DSH >= 0.2.2 hands over a PromptPresentation and re-attaches the
   * provider's declarations after the waterfall. Undefined until the first
   * assembly with something to hide is observed.
   */
  private declarationFiltering: boolean | undefined;
  /** Names `restrict()` refused because they are not global tools. */
  private readonly unrestrictable = new Set<string>();
  private warnedUnrestrictable = false;
  /**
   * Whether this Host filters the per-step admitted set.
   * DSH >= 0.2.2 derives declarations, PTC bindings, and execution lookup from
   * `tools.resolve()`, which is the only seam that can hide a registration made
   * in the Agent's own scope. `undefined` on older Hosts (no `resolve`).
   */
  private stepFilter: "installed" | "failed" | undefined;
  private restoreStepFilter?: () => void;
  private restoreSchemasBridge?: () => void;
  private restoreLegacySdkFilter?: () => void;
  private restoreWorkspaceAssembly?: () => void;
  /** The registry instance the observed schemas belong to. */
  private presetsInstance?: unknown;
  private workspacePolicies?: WorkspacePolicyProvider;
  private readonly workspaceInitializations = new Map<AgentLike, Promise<void>>();

  constructor(
    private readonly ctx: ContextLike,
    /** The live registry, or a resolver: DSH replaces the instance on reload. */
    private readonly presets: AgentPresetsSource,
    initial: ToolManagerSettings,
    /** The reader's inbox: what the model cannot fix and the person must see. */
    private readonly onUserNotice?: (notice: UserNoticeInput) => void,
    /** Called when a repair succeeds, so its transient notice can be withdrawn. */
    private readonly onBindingHealed?: (sessionId: string | undefined, presetId: string | undefined) => void,
    /**
     * Registration-identity view of prompt sections and their tool families.
     * Defaults to the process-wide instance so a plugin reload keeps what was
     * learned before it. Tests pass a fresh instance with a reset store.
     */
    private readonly affinity: PromptToolAffinity = PromptToolAffinity.shared(),
  ) {
    this.settings = initial;
    this.repairs = new PresetBindingRepair({ warn: (message) => this.warn(message) });
  }

  setWorkspacePolicies(provider: WorkspacePolicyProvider): void {
    this.workspacePolicies = provider;
  }

  /** Reconcile only after the workspace loader has committed a complete file. */
  workspaceChanged(root: string): void {
    for (const state of this.states.values()) {
      if (this.workspacePolicies?.workspaceOf(state.agent) === root) this.invalidateChangedWorkspacePolicy(state);
    }
    this.update(this.settings);
  }

  private invalidateChangedWorkspacePolicy(state: AgentState): boolean {
    const signature = workspacePolicySignature(this.policy(state.agent));
    const changed = state.workspacePolicySignature !== undefined && signature !== state.workspacePolicySignature;
    if (changed && state.exposures.size > 0) {
      state.exposures.clear();
      state.workspaceReset = true;
    }
    state.workspacePolicySignature = signature;
    return changed;
  }

  /** Public diagnostic view uses the exact same per-Agent policy as execution. */
  effectivePolicy(agent: AgentLike): PresetToolPolicy {
    return this.policy(agent);
  }

  private async prepareWorkspace(agent: AgentLike): Promise<void> {
    const provider = this.workspacePolicies;
    if (!provider || isToolManagerProbeSession(agent.id)) return;
    let pending = this.workspaceInitializations.get(agent);
    if (pending) {
      // A registry attach can happen while an earlier agent-created lookup is
      // in flight. Recheck after it settles instead of trusting that old view.
      await pending;
      if (this.states.has(agent)) await this.prepareWorkspace(agent);
      return;
    }
    if (!pending) {
      pending = provider.prepare(agent).then((rootChanged) => {
        const state = this.states.get(agent);
        if (!state) return;
        // Also re-check when a blank Session changes preset while remaining in
        // the same workspace: workspace-only MCP registrations may have changed.
        const policyChanged = this.invalidateChangedWorkspacePolicy(state);
        if (rootChanged || policyChanged) this.update(this.settings);
      }).catch((error) => {
        this.warn(`tool-manager: workspace policy initialization failed: ${errorMessage(error)}`);
      }).finally(() => this.workspaceInitializations.delete(agent));
      this.workspaceInitializations.set(agent, pending);
    }
    await pending;
  }

  start(): void {
    // Observe future section/tool registrations, and recover exact ownership
    // for the preset sections already mounted before this profile plugin.
    this.affinity.install(
      this.ctx.get("systemPrompt"),
      this.ctx.get("tools"),
      (this.ctx as ContextLike & { registry?: unknown }).registry,
    );
    this.registerDiscovery();
    this.syncMcpTools();
    this.installStepFilter();
    this.installSchemasBridge();
    this.installLegacySdkFilter();
    this.installWorkspaceAssembly();
    const agents = this.ctx.get<{ list(): AgentLike[] }>("agents");
    for (const agent of agents?.list() ?? []) {
      this.install(agent);
      void this.prepareWorkspace(agent);
    }

    this.ctx.on("agent/created", async (...args: unknown[]) => {
      const payload = asCreated(args[0]);
      if (payload) {
        this.install(payload.agent);
        await this.prepareWorkspace(payload.agent);
      }
    });
    this.ctx.on("agent/disposed", (...args: unknown[]) => {
      const payload = asCreated(args[0]);
      if (payload) this.uninstall(payload.agent);
    });
    this.ctx.on("tools/change", () => this.queueBaselineRefresh());
    this.ctx.on("agent/pre-step", (...args: unknown[]) => this.onPreStep(args[0], args[1]));
    // Compaction is not a step: `tools.resolve()` runs before `agent/pre-step`,
    // so the first request after `/compact` would otherwise be built from the
    // pre-compaction tool set. Narrowing the moment `compaction/end` lands puts
    // the new set in place before the next resolve.
    this.ctx.on("session/event", (...args: unknown[]) => this.onSessionEvent(args[0], args[1]));
  }

  update(next: ToolManagerSettings): void {
    this.settings = next;
    // Registering or dropping the discovery tool changes the inherited surface,
    // so every live baseline has to be re-snapshotted before the next step.
    const mcpChanged = this.syncMcpTools();
    for (const state of this.states.values()) {
      // Groups can be edited at any time, so the exposure set is re-derived on
      // every update instead of being trusted from the previous policy:
      //  - group mode stores group names, and a renamed or deleted group must go;
      //  - mcp mode stores nothing today, but the set is cleared so a switch back
      //    to group mode never inherits stale names from an earlier policy.
      // A new `keepAfterCompaction` limit deliberately does not close anything
      // here: it is read at the next completed compaction, and by the restore
      // replay, so lowering it never yanks an answer out of an open turn.
      const policy = this.policy(state.agent);
      state.workspacePolicySignature = workspacePolicySignature(policy);
      if (isMcpMode(policy)) {
        state.exposures.clear();
        continue;
      }
      const known = new Set(
        resolveOnDemandGroups(policy, state.baseline).map((group) => group.name.toLowerCase()),
      );
      for (const name of [...state.exposures]) {
        if (!known.has(name.toLowerCase())) state.exposures.delete(name);
      }
    }
    if (mcpChanged) this.refreshAllBaselines();
    for (const state of this.states.values()) this.reconcile(state);
  }

  private install(agent: AgentLike): void {
    // The internal probes are measurement instruments, not user Sessions.
    // Installing local restrictions on them hides the very tools being catalogued.
    if (isToolManagerProbeSession(agent.id)) return;
    if (this.states.has(agent)) return;
    if (!agent.ctx.get("tools")) return;

    const baselineSchemas = this.inheritedSchemas(agent);
    const baseline = baselineSchemas.map((schema) => schema.name);
    const policy = this.policy(agent);
    const exposures = new Set<string>();
    if (!isMcpMode(policy)) {
      const groups = resolveOnDemandGroups(policy, baseline);
      const restored = restoredExposureNames(agent.session, {
        groups,
        keepAfterCompaction: policy.keepAfterCompaction,
      });
      for (const name of restored) {
        const group = findGroup(groups, name);
        if (group) exposures.add(group.name);
      }
    }
    const state: AgentState = {
      agent,
      baseline,
      baselineSchemas,
      baselinePreset: this.presetId(agent),
      baselineOwner: this.boundRegistryIdentity(agent),
      exposures,
      exposureScanSeq: agent.session?.seq ?? 0,
      workspacePolicySignature: workspacePolicySignature(policy),
    };
    this.states.set(agent, state);
    this.observe(state);
    this.installLocalPolicy(state);
    this.reconcile(state);
  }

  private uninstall(agent: AgentLike): void {
    this.workspacePolicies?.release(agent);
    const state = this.states.get(agent);
    if (!state) return;
    this.mutating = true;
    try {
      state.restriction?.();
      state.restriction = undefined;
      // A tools/change refresh may still be queued. Read the unmasked scope
      // once before the Agent disappears, preserving the last stable baseline
      // as well in case teardown has already removed scoped registrations.
      let current: ToolSchemaLike[] | undefined;
      try { if (agent.ctx.get("tools")) current = this.inheritedSchemas(agent); } catch { /* use the last stable baseline */ }
      const preset = this.presetId(agent) ?? this.repairs.boundPreset(agent);
      const samePreset = preset !== undefined && preset === state.baselinePreset;
      const latest = new Map((samePreset ? state.baselineSchemas : []).map((schema) => [schema.name, schema]));
      for (const schema of current ?? []) latest.set(schema.name, schema);
      // Never attribute an older preset's baseline to a newly selected preset.
      if (samePreset || current) this.snapshotRecentSession(state, preset, [...latest.values()], this.refreshQueued && !current);
      state.guard?.();
      state.assemblyFilter?.();
    } finally {
      this.states.delete(agent);
      this.mutating = false;
    }
    if (this.syncMcpTools()) this.refreshAllBaselines();
  }

  /** Identify the registry actually bound to this Agent, not merely the latest provider. */
  private boundRegistryIdentity(agent: AgentLike): AgentPresetsLike | undefined {
    const presets = resolvePresets(this.presets);
    if (!presets) return undefined;
    try {
      const owned = registryOwnsAgentBinding(presets, agent);
      if (owned === false) return undefined;
      return presets.composedPreset(agent.ctx) === undefined ? undefined : serviceIdentity(presets);
    } catch { return undefined; }
  }

  private presetId(agent: AgentLike): string | undefined {
    const presets = resolvePresets(this.presets);
    if (presets !== undefined) {
      this.retain(presets);
      this.repairs.observe(presets);
      const live = presets.composedPreset(agent.ctx);
      if (live !== undefined) {
        const state = this.states.get(agent);
        if (state) state.preset = live;
        return live;
      }
      // DSH binds a Session's preset composition when its Agent is created, and
      // `dsh-scope` refuses to re-link a key that already has a parent. A
      // reloaded registry therefore cannot answer for Agents composed by the
      // instance it replaced; the Session log still names the preset those
      // Sessions run, and their policy has to keep applying to it.
      const declared = this.declaredPreset(presets, agent);
      if (declared !== undefined) {
        const state = this.states.get(agent);
        if (state) state.preset = declared;
        return declared;
      }
    }
    // No live instance at all: keep the preset this Agent was last seen on
    // rather than dropping its policy.
    return this.states.get(agent)?.preset ?? this.repairs.boundPreset(agent);
  }

  /** The preset a Session runs, per the Session log, when the live registry has no binding. */
  private declaredPreset(presets: AgentPresetsLike, agent: AgentLike): string | undefined {
    return presetForAgent(presets, agent);
  }

  /** Whether the live registry lost this Agent's preset binding to a reload. */
  private lostBinding(state: AgentState): boolean {
    const presets = resolvePresets(this.presets);
    if (presets === undefined) return false;
    const owned = registryOwnsAgentBinding(presets, state.agent);
    if (owned === true || (owned === undefined && presets.composedPreset(state.agent.ctx) !== undefined)) return false;
    // The Session projection belongs to the instance that was replaced and is
    // rebuilt lazily, so on the first step after a reload it can still be empty.
    // The binding the Agent lost names the preset either way.
    return this.declaredPreset(presets, state.agent) !== undefined
      || state.preset !== undefined
      || this.repairs.boundPreset(state.agent) !== undefined;
  }

  /**
   * Drop observations taken through a registry instance DSH has replaced.
   *
   * A preset id identifies a composition of ONE registry instance. After a
   * reload the same id is a different composition, so schemas observed under
   * the retired instance would describe tools no live preset owns.
   */
  private retain(presets: AgentPresetsLike): void {
    const identity = serviceIdentity(presets);
    if (this.presetsInstance === identity) return;
    this.presetsInstance = identity;
    this.observedSchemas.clear();
    this.recentSessions.clear();
  }

  private policy(agent: AgentLike): PresetToolPolicy {
    const presetId = this.presetId(agent);
    const base = policyFor(this.settings, presetId);
    return this.workspacePolicies?.policy(agent, presetId, base) ?? base;
  }

  private hostTools(): ToolRuntimeLike | undefined {
    return this.ctx.get<ToolRuntimeLike>("tools");
  }

  private inheritedSchemas(agent: AgentLike): ToolSchemaLike[] {
    const scopedTools = agent.ctx.get<ToolRuntimeLike>("tools");
    if (!scopedTools) return [];
    return this.agentSchemas(scopedTools, agent);
  }

  /**
   * Read one Agent's tool surface.
   *
   * `getAll(agent)` answers through the root that Agent selects: a native root
   * lists every tool it sees, a PTC root only `run_code`. DSH 0.2.3 exposes no
   * API for a PTC root's bindings, so such a Session cannot be enumerated at all;
   * report what the root does list and let the caller flag the catalog as
   * incomplete instead of silently claiming "no tools".
   */
  private agentSchemas(scopedTools: ToolRuntimeLike, agent: AgentLike): ToolSchemaLike[] {
    const scoped = readSchemas(scopedTools, agent);
    if (!isPtcOnlySurface(scoped)) return scoped;
    const host = this.hostTools();
    const unscoped = host === undefined || host === scopedTools ? [] : readSchemas(host);
    const withoutTransport = unscoped.filter((schema) => schema.name !== PTC_TRANSPORT_NAME);
    return withoutTransport.length > 0 ? withoutTransport : scoped;
  }

  private observe(state: AgentState): void {
    const presetId = this.presetId(state.agent);
    if (!presetId || isToolManagerProbeSession(state.agent.id)) return;
    this.observeSchemas(presetId, state.baselineSchemas);
  }

  observeSchemas(presetId: string, schemasToAdd: readonly ToolSchemaLike[]): void {
    let schemas = this.observedSchemas.get(presetId);
    if (!schemas) {
      schemas = new Map();
      this.observedSchemas.set(presetId, schemas);
    }
    for (const schema of schemasToAdd) schemas.set(schema.name, schema);
  }

  observedSchemasFor(presetId: string): ToolSchemaLike[] {
    return [...(this.observedSchemas.get(presetId)?.values() ?? [])];
  }

  private pruneRecentSessions(): void {
    const now = Date.now();
    for (const [preset, snapshots] of this.recentSessions) {
      const fresh = snapshots.filter((snapshot) => now - snapshot.at < RECENT_TTL_MS);
      if (fresh.length) this.recentSessions.set(preset, fresh);
      else this.recentSessions.delete(preset);
    }
  }

  private snapshotRecentSession(state: AgentState, preset: string | undefined, captured: readonly ToolSchemaLike[], incomplete: boolean): void {
    const id = state.agent.id;
    if (!id || !preset || isToolManagerProbeSession(id)) return;
    const presets = resolvePresets(this.presets);
    if (!presets || !state.baselineOwner || state.baselineOwner !== serviceIdentity(presets)) return;
    this.pruneRecentSessions();
    const schemas: ToolSchemaLike[] = [];
    let bytes = 2; // JSON array brackets
    let truncated = incomplete;
    for (const schema of captured) {
      if (schemas.length >= RECENT_SCHEMA_LIMIT) { truncated = true; break; }
      try {
        const json = JSON.stringify(schema);
        if (json === undefined) { truncated = true; continue; }
        const size = Buffer.byteLength(json, "utf8") + (schemas.length ? 1 : 0);
        if (bytes + size > RECENT_BYTES_LIMIT) { truncated = true; continue; }
        schemas.push(JSON.parse(json) as ToolSchemaLike);
        bytes += size;
      } catch {
        truncated = true;
      }
    }
    const snapshots = (this.recentSessions.get(preset) ?? []).filter((item) => item.id !== id);
    snapshots.unshift({ id, at: Date.now(), schemas, truncated });
    this.recentSessions.set(preset, snapshots.slice(0, RECENT_SESSION_LIMIT));
  }

  private recentSnapshotsFor(presetId: string): RecentSessionSnapshot[] {
    const presets = resolvePresets(this.presets);
    if (presets !== undefined) this.retain(presets);
    this.pruneRecentSessions();
    return this.recentSessions.get(presetId) ?? [];
  }

  /** Historical schemas only: never substitute these for a live Agent baseline. */
  recentSessionSchemasFor(presetId: string): ToolSchemaLike[] {
    const schemas = new Map<string, ToolSchemaLike>();
    for (const snapshot of this.recentSnapshotsFor(presetId)) {
      for (const schema of snapshot.schemas) {
        if (!schemas.has(schema.name)) schemas.set(schema.name, schema);
      }
    }
    return JSON.parse(JSON.stringify([...schemas.values()])) as ToolSchemaLike[];
  }

  /** Whether a retained snapshot may be incomplete or exceeded a cache limit. */
  recentSessionTruncatedFor(presetId: string): boolean {
    return this.recentSnapshotsFor(presetId).some((snapshot) => snapshot.truncated);
  }

  /** Number of tracked real live Sessions, including ones awaiting repair. */
  liveSessionCountFor(presetId: string): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (isToolManagerProbeSession(state.agent.id)) continue;
      if ((this.presetId(state.agent) ?? this.repairs.boundPreset(state.agent)) === presetId) count++;
    }
    return count;
  }

  /** Only a settled, bound live baseline can replace an independent probe. */
  catalogSessionCountFor(presetId: string): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (isToolManagerProbeSession(state.agent.id)) continue;
      const actualPreset = this.presetId(state.agent) ?? this.repairs.boundPreset(state.agent);
      if (actualPreset === presetId && state.baselinePreset === actualPreset && !this.lostBinding(state)) count++;
    }
    return count;
  }

  /** Current, unmasked baselines of real live Sessions, never historical probes. */
  liveSessionSchemasFor(presetId: string): ToolSchemaLike[] {
    const schemas = new Map<string, ToolSchemaLike>();
    for (const state of this.states.values()) {
      // The current registry can lose a live Agent's composition binding after
      // a reload. Use the same session/last-binding fallback as policy, so the
      // settings catalog does not drop a session that is still running it.
      if (isToolManagerProbeSession(state.agent.id)) continue;
      const actualPreset = this.presetId(state.agent) ?? this.repairs.boundPreset(state.agent);
      if (actualPreset !== presetId || state.baselinePreset !== actualPreset) continue;
      for (const schema of state.baselineSchemas) {
        // Same-named registrations may differ by Session. Keep the first live
        // observation instead of presenting a historical definition as current.
        if (!schemas.has(schema.name)) schemas.set(schema.name, schema);
      }
    }
    return [...schemas.values()];
  }

  private installLocalPolicy(state: AgentState): void {
    const scopedTools = state.agent.ctx.get<ToolRuntimeLike>("tools");
    state.guard = scopedTools?.guard?.((execution) => {
      const policy = this.policy(state.agent);
      const hidden = denyNames(policy, state.baseline, state.exposures);
      if (!hidden.includes(execution.name)) return undefined;
      if (policy.disabled.includes(execution.name)) {
        return `tool ${JSON.stringify(execution.name)} is disabled by the tool-manager policy for this Agent preset`;
      }
      const group = groupForTool(policy, state.baseline, execution.name);
      if (group?.loading === "off") {
        return `tool ${JSON.stringify(execution.name)} belongs to group ${JSON.stringify(group.name)} which is off`;
      }
      if (group?.disabled.includes(execution.name)) {
        return `tool ${JSON.stringify(execution.name)} is disabled inside group ${JSON.stringify(group.name)}`;
      }
      if (group && group.loading === "ondemand") {
        const open = new Set([...state.exposures].map((name) => name.toLowerCase()));
        // 0.2.3 removed "declared but not callable": an mcp-mode member is opened
        // by `tool_find` (per tool), a groups-mode group by `tool_list` (per group).
        const opened = isMcpMode(policy)
          ? open.has(execution.name.toLowerCase())
          : open.has(group.name.toLowerCase());
        if (!opened) {
          return isMcpMode(policy)
            ? `tool ${JSON.stringify(execution.name)} belongs to on-demand group ${JSON.stringify(group.name)}; call ${MCP_FIND_TOOL_NAME} with ${JSON.stringify({ group: group.name })} before calling it (DSH 0.2.3 cannot call an undeclared tool)`
            : `tool ${JSON.stringify(execution.name)} belongs to on-demand group ${JSON.stringify(group.name)} which is not open; call ${DISCOVERY_TOOL_NAME} with ${JSON.stringify({ group: group.name })} first`;
        }
      }
      return `tool ${JSON.stringify(execution.name)} is unavailable under the tool-manager policy for this Agent preset`;
    });
    state.assemblyFilter = state.agent.ctx.on("system-prompt/assemble", async (...args: unknown[]) => {
      // Older Hosts assemble before agent/pre-step; membership and overrides
      // must be ready before the model's declarations are finalized.
      await this.prepareWorkspace(state.agent);
      const next = args.at(-1);
      if (typeof next !== "function") return args[0];
      const assembly = await (next as () => Promise<unknown>)();
      if (!isPromptPresentation(assembly)) return assembly;
      const policy = this.policy(state.agent);
      const hidden = new Set(denyNames(policy, state.baseline, state.exposures));
      const folded = foldedGroups(policy, state.exposures);
      if (hidden.size === 0 && folded.length === 0 && policy.disabled.length === 0) return assembly;
      // DSH < 0.2.2: the waterfall receives a PromptAssembly and the returned
      // tool list is authoritative, so hiding declarations here works.
      // DSH >= 0.2.2: it receives a PromptPresentation (sections/contexts/
      // variables) and the provider's declarations are re-attached AFTER the
      // waterfall, so only section text can still be filtered. The guard keeps
      // blocking the call itself either way.
      if (Array.isArray(assembly.tools)) {
        this.declarationFiltering = true;
      } else {
        this.declarationFiltering = false;
        this.warnUnrestrictable();
      }
      const sections = assembly.sections.filter((section) => (
        !sectionHidden(
          section as PromptSectionLike,
          state.baseline,
          policy,
          folded,
          hidden,
          this.affinity,
        )
      ));
      const filtered: PromptPresentationLike = { ...assembly, sections };
      if (Array.isArray(assembly.tools)) {
        // Before 0.2.2 there is no per-step resolve() view. MCP-mode group
        // members must stay callable in the registry but be omitted from the
        // model-facing declarations, just as the newer step projection does.
        const declarationsHidden = isMcpMode(policy) && this.stepFilter !== "installed"
          ? new Set([...hidden, ...mcpGroupedNames(policy, state.baseline)])
          : hidden;
        filtered.tools = assembly.tools.filter((schema) => !declarationsHidden.has(schema.name));
      }
      return filtered;
    }) as (() => void) | undefined;
  }

  private queueBaselineRefresh(): void {
    if (this.mutating || this.refreshQueued) return;
    this.refreshQueued = true;
    // Tool registry changes can be emitted before asynchronous scoped plugin
    // disposal/installation has settled (notably model-selectable subagent
    // tools during Preset recomposition). Refresh on the next event-loop turn
    // so the baseline is never snapshotted from that transient gap.
    setImmediate(() => {
      this.refreshQueued = false;
      this.refreshAllBaselines();
    });
  }

  private refreshAllBaselines(): void {
    this.mutating = true;
    try {
      for (const state of this.states.values()) {
        state.restriction?.();
        state.restriction = undefined;
        const nextSchemas = this.inheritedSchemas(state.agent);
        const next = nextSchemas.map((schema) => schema.name);
        const nextPreset = this.presetId(state.agent);
        // Recomposition can publish the new preset before per-Agent tool
        // registrations have changed. Do not relabel an unchanged old baseline.
        if (state.baselinePreset && nextPreset && state.baselinePreset !== nextPreset && sameNames(state.baseline, next)) continue;
        state.baselineSchemas = nextSchemas;
        state.baselineOwner = this.boundRegistryIdentity(state.agent) ?? state.baselineOwner;
        if (!sameNames(state.baseline, next)) state.baseline = next;
        this.observe(state);
        state.baselinePreset = this.presetId(state.agent);
      }
    } finally {
      this.mutating = false;
    }
    for (const state of this.states.values()) this.reconcile(state);
  }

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
  private syncBaseline(state: AgentState, force = false): boolean {
    const scopedTools = state.agent.ctx.get<ToolRuntimeLike>("tools");
    // A missing service is a reload window, not an empty tool set.
    if (!scopedTools) return false;
    let nextSchemas: ToolSchemaLike[];
    try {
      const known = new Set(state.baseline);
      // 0.2.3: getAll(agent) already reflects our restriction, so the visible
      // read is the "did anything new appear" probe; lifting ours and reading
      // again is the full surface (exactly the pre-0.2.3 two-phase read).
      if (!force && this.agentSchemas(scopedTools, state.agent).every((schema) => known.has(schema.name))) return false;
      this.mutating = true;
      try {
        state.restriction?.();
        state.restriction = undefined;
        nextSchemas = this.agentSchemas(scopedTools, state.agent);
      } finally {
        this.mutating = false;
      }
    } catch {
      // A refresh must never break the step; the guard still enforces the policy.
      return false;
    }
    state.baseline = nextSchemas.map((schema) => schema.name);
    state.baselineSchemas = nextSchemas;
    state.baselineOwner = this.boundRegistryIdentity(state.agent) ?? state.baselineOwner;
    this.observe(state);
    state.baselinePreset = this.presetId(state.agent);
    this.reconcile(state);
    return true;
  }

  /** Refresh the baseline of the Agent a `tools.resolve()` call belongs to. */
  private syncStepBaseline(context: unknown): void {
    try {
      const agent = asCreated(context)?.agent;
      if (!agent) return;
      const state = this.states.get(agent);
      if (!state) return;
      this.syncBaseline(state);
    } catch {
      // A refresh must never break the step; the guard still enforces the policy.
    }
  }

  private openGroup(
    agent: AgentLike,
    requestedGroup: string | undefined,
    requestedSubGroup?: string | undefined,
  ): ToolListResult {
    const state = this.states.get(agent);
    if (!state) throw new Error("tool manager is not attached to this Agent");
    // `tool_list` is the last chance to see a group whose tools appeared after
    // this Agent's snapshot; resolve it against the live surface, not the old one.
    this.syncBaseline(state);
    const groups = resolveOnDemandGroups(this.policy(agent), state.baseline);
    const known = groups.map((item) => item.name).join(", ") || "(none)";
    if (requestedGroup === undefined || requestedGroup.trim() === "") {
      throw new Error(`group is required; known groups: ${known}`);
    }
    const group = findGroup(groups, requestedGroup);
    if (!group) {
      throw new Error(`unknown tool group ${JSON.stringify(requestedGroup)}; known groups: ${known}`);
    }
    if (requestedSubGroup !== undefined && requestedSubGroup.trim() !== "") {
      const sub = group.subGroups?.find((item) => item.name.toLowerCase() === requestedSubGroup.trim().toLowerCase());
      if (sub === undefined) {
        const names = (group.subGroups ?? []).map((item) => item.name).join(", ") || "(none)";
        throw new Error(`unknown sub-group ${JSON.stringify(requestedSubGroup)} in ${JSON.stringify(group.name)}; known sub-groups: ${names}`);
      }
      // Opening one sub-group exposes exactly its own members.
      state.exposures.add(subGroupOpenKey(group.name, sub.name));
      this.reconcile(state);
      return {
        name: group.name,
        subGroup: sub.name,
        ...(group.description ? { description: group.description } : {}),
        tools: sub.tools,
      };
    }
    state.exposures.add(groupOpenKey(group.name));
    this.reconcile(state);
    return {
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      tools: group.tools,
    };
  }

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
  private onSessionEvent(session: unknown, event: unknown): void {
    if (asRecord(event)?.type !== "compaction/end") return;
    if (asRecord(asRecord(event)?.data)?.error !== undefined) return;
    const state = this.stateForSession(session);
    if (state) this.applyCompactionPolicy(state);
  }

  /** The live state whose Agent owns one Session. */
  private stateForSession(session: unknown): AgentState | undefined {
    const record = asRecord(session);
    const id = typeof record?.id === "string" ? record.id : undefined;
    for (const state of this.states.values()) {
      if (state.agent.session === session) return state;
      if (id !== undefined && state.agent.id === id) return state;
    }
    return undefined;
  }

  /**
   * Apply the compaction policy for the Agent a `tools.resolve()` call belongs
   * to, before the host snapshots that step's tool set.
   * @param context - the scope passed to `tools.resolve()`.
   */
  private applyCompactionPolicyFor(context: unknown): void {
    const agent = asCreated(context)?.agent;
    if (!agent) return;
    const state = this.states.get(agent);
    if (state) this.applyCompactionPolicy(state);
  }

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
  private applyCompactionPolicy(state: AgentState): void {
    const session = state.agent.session;
    if (!session) return;
    const policy = this.policy(state.agent);
    if (isMcpMode(policy)) {
      state.exposureScanSeq = session.seq;
      return;
    }
    let compacted = false;
    for (let seq = Math.min(state.exposureScanSeq, session.seq); seq < session.seq; seq += 1) {
      const event = session.eventAt(seq);
      if (event?.type !== "compaction/end") continue;
      // A failed attempt closes its bracket with the failure; the transcript was
      // not replaced, so nothing was forgotten and nothing may be closed.
      if (asRecord(event.data)?.error !== undefined) continue;
      compacted = true;
      break;
    }
    state.exposureScanSeq = session.seq;
    const limit = policy.keepAfterCompaction;
    if (!compacted || limit === undefined) return;
    const groups = resolveOnDemandGroups(policy, state.baseline);
    const folded = restoredExposureNames(session, { groups, keepAfterCompaction: limit });
    const next = new Set<string>();
    for (const name of folded) {
      const group = findGroup(groups, name);
      if (group) next.add(group.name);
    }
    const closed = [...state.exposures].filter((name) => !next.has(name));
    state.exposures.clear();
    for (const name of next) state.exposures.add(name);
    if (closed.length === 0) return;
    // The catalog itself did not change, but the model must know that reopened
    // names were reset rather than remembered as still available.
    state.catalogReset = true;
    this.reconcile(state);
  }

  private async onPreStep(payload: unknown, next: unknown): Promise<unknown> {
    const subject = asCreated(payload)?.agent;
    if (subject) await this.prepareWorkspace(subject);
    const decision = typeof next === "function"
      ? await (next as () => Promise<unknown>)()
      : payload;
    if (!isEnterDecision(decision)) return decision;
    const agent = asCreated(payload)?.agent;
    if (!agent) return decision;
    if (!this.states.has(agent)) this.install(agent);
    const state = this.states.get(agent);
    if (!state) return decision;
    await this.healBinding(state);
    // Nothing is appended to the step: a lost tool set is the reader's problem
    // to act on, and the reader is reached through the notice banner instead of
    // through the transcript.
    this.reportLostBinding(state);
    // Refresh before the catalog decision: a tool registered after this Agent's
    // snapshot would otherwise leave its on-demand group empty here, and the
    // model would never learn the group exists.
    const actualPreset = this.presetId(agent);
    const switched = actualPreset !== undefined && state.baselinePreset !== actualPreset && !this.lostBinding(state);
    this.syncBaseline(state, switched);
    // Also before the catalog decision, so a reset can be explained in the very
    // message that republishes the catalog.
    this.applyCompactionPolicy(state);
    const policy = this.policy(agent);
    if (isMcpMode(policy)) {
      return applyMcpNoticeDecision(decision, {
        mode: "mcp",
        groups: mcpGroups(policy, state.baseline).map((group) => ({
          name: group.name,
          ...(group.description ? { description: group.description } : {}),
        })),
      }, mcpNoticeHistory(agent));
    }
    const groups = resolveOnDemandGroups(policy, state.baseline);
    const history = catalogHistory(agent);
    if (state.catalogReset || state.workspaceReset) {
      history.reset = true;
      if (state.workspaceReset) history.resetReason = "workspace";
      state.catalogReset = false;
      state.workspaceReset = false;
    }
    const withCatalog = applyCatalogDecision(
      decision,
      catalogEntriesFromGroups(groups),
      history,
    );
    // A Session that used to run mcp mode keeps that notice in its history; the
    // group catalog alone would not contradict it.
    return applyMcpNoticeDecision(
      withCatalog,
      { mode: "groups" },
      mcpNoticeHistory(agent),
    );
  }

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
  repairDiagnostics(): RepairDiagnostics & { agents: RepairAgentDiagnostics[] } {
    const presets = resolvePresets(this.presets);
    if (presets !== undefined) this.repairs.observe(presets);
    return { ...this.repairs.diagnostics(), agents: this.diagnoseAgents(presets) };
  }

  /** One row per live Agent: what it resolves now, and what it should resolve. */
  private diagnoseAgents(presets: AgentPresetsLike | undefined): RepairAgentDiagnostics[] {
    const agents = this.ctx.get<{ list(): AgentLike[] }>("agents");
    const rows: RepairAgentDiagnostics[] = [];
    for (const agent of agents?.list() ?? []) {
      const state = this.states.get(agent);
      let composed: string | undefined;
      let declared: string | undefined;
      try {
        composed = presets?.composedPreset(agent.ctx);
      } catch {
        composed = undefined;
      }
      if (presets !== undefined) declared = this.declaredPreset(presets, agent);
      rows.push({
        ...(agent.id === undefined ? {} : { id: agent.id }),
        ...(composed === undefined ? {} : { composed }),
        ...(declared === undefined ? {} : { declared }),
        ...(state?.preset === undefined ? {} : { preset: state.preset }),
        ...(state === undefined ? {} : { baseline: state.baseline.length }),
      });
    }
    return rows;
  }

  private async healBinding(state: AgentState): Promise<void> {
    const presets = resolvePresets(this.presets);
    if (presets === undefined) return;
    this.repairs.observe(presets);
    const owned = registryOwnsAgentBinding(presets, state.agent);
    if (owned === true || (owned === undefined && presets.composedPreset(state.agent.ctx) !== undefined)) return;
    const presetId = this.declaredPreset(presets, state.agent) ?? state.preset ?? this.repairs.boundPreset(state.agent);
    let repaired = false;
    for (let attempt = 0; attempt < RELINK_ATTEMPTS && !repaired; attempt += 1) {
      try {
        repaired = await withTimeout(this.repairs.relink(state.agent, presetId), RELINK_TIMEOUT_MS);
      } catch (error) {
        // A replacement instance registers its definitions asynchronously, so the
        // first attempt after a reload can miss the preset. Give it a moment and
        // try again in this same step, so the tool set never has to disappear.
        const transient = /not-found|not ready|not registered/i.test(errorMessage(error));
        if (transient && attempt + 1 < RELINK_ATTEMPTS) {
          await sleep(RELINK_RETRY_MS);
          continue;
        }
        // Retry on later steps too, but say so once: a warning per step would
        // bury the log.
        const key = `${state.agent.id ?? "?"}|${presetId}`;
        if (!this.healFailures.has(key)) {
          this.healFailures.add(key);
          this.warn(
            `tool-manager: could not re-attach Session ${state.agent.id ?? "<unknown>"} to preset ${JSON.stringify(presetId)}: ${errorMessage(error)}`,
          );
        }
        return;
      }
    }
    if (!repaired) return;
    const restored = presetId ?? this.repairs.boundPreset(state.agent);
    if (restored !== undefined) state.preset = restored;
    state.bindingNotice = undefined;
    this.healFailures.delete(`${state.agent.id ?? "?"}|${presetId}`);
    this.onBindingHealed?.(state.agent.id, restored);
    this.warn(
      `tool-manager: re-attached Session ${state.agent.id ?? "<unknown>"} to preset ${JSON.stringify(presetId)} after the agent preset registry was reloaded`,
    );
    // The Session's tool set just grew back: re-snapshot it so policy, groups
    // and the on-demand catalog describe the restored composition.
    this.refreshAllBaselines();
  }

  /**
   * Tell the person that a Session lost its tools and cannot get them back.
   *
   * `healBinding` runs first and is the preferred outcome; this is the residual
   * case (the handles died with the replaced instance, or the preset no longer
   * exists). Then only a rebuilt Agent helps, and the reader is the one who has
   * to act, so the notice goes to the banner — never into the transcript: a
   * model-side reminder cannot restore a tool set and is easy to miss.
   */
  private reportLostBinding(state: AgentState): void {
    if (state.bindingNotice === true) return;
    if (!this.lostBinding(state)) return;
    const presets = resolvePresets(this.presets);
    const presetId = (presets === undefined ? undefined : this.declaredPreset(presets, state.agent))
      ?? state.preset
      ?? this.repairs.boundPreset(state.agent);
    state.bindingNotice = true;
    const sessionId = state.agent.id;
    this.onUserNotice?.({
      kind: "failed",
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(presetId === undefined ? {} : { presetId }),
      message:
        `会话「${sessionId ?? "未知"}」在 agent preset 注册表重载后丢失了 preset ${presetId ?? "（未知）"} 提供的工具，` +
        "插件没能自动重新挂载（旧注册表的绑定句柄已随实例销毁，或该 preset 已不存在）。" +
        "需要重启 DSH（托盘图标 →「退出 DeepSeek Harness」→ 重新打开）才能恢复这些工具；切换会话无效。",
    });
  }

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
  private registerDiscovery(): void {
    const tools = this.hostTools();
    if (!tools) return;
    this.mutating = true;
    try {
      this.discoveryDisposer?.();
      this.discoveryDisposer = tools.register(this.discoveryDefinition());
    } catch (error) {
      this.discoveryDisposer = undefined;
      this.warn(`tool-manager failed to register ${DISCOVERY_TOOL_NAME}: ${errorMessage(error)}`);
    } finally {
      this.mutating = false;
    }
  }

  /**
   * Register or drop the MCP-style proxy pair.
   *
   * The pair only exists while at least one preset runs mcp mode: a groups-only
   * install must keep its inherited surface byte-for-byte unchanged. Returns
   * whether the registration state changed, so the caller can re-snapshot every
   * live baseline.
   */
  private syncMcpTools(): boolean {
    const needed = Object.values(this.settings.presets).some((policy) => isMcpMode(policy))
      || [...this.states.values()].some((state) => isMcpMode(this.policy(state.agent)));
    if (needed === this.mcpRegistered) return false;
    const tools = this.hostTools();
    if (!tools) return false;
    this.mutating = true;
    try {
      if (!needed) {
        for (const dispose of this.mcpDisposers.splice(0)) dispose();
        this.mcpRegistered = false;
        return true;
      }
      const definitions = createMcpToolDefinitions({
        find: (agent, args) => this.mcpFind(agent, args),
      });
      const disposers: Array<() => void> = [];
      try {
        for (const definition of definitions) disposers.push(tools.register(definition));
      } catch (error) {
        for (const dispose of disposers.splice(0)) dispose();
        this.warn(
          `tool-manager failed to register ${MCP_FIND_TOOL_NAME}: ${errorMessage(error)}`,
        );
        return false;
      }
      this.mcpDisposers = disposers;
      this.mcpRegistered = true;
      return true;
    } finally {
      this.mutating = false;
    }
  }

  /**
   * Return every member of one on-demand group.
   *
   * Group-only on purpose: the catalog the model already reads lists each
   * group's name and description, so a second keyword path would only add a
   * slower way to reach the same tools.
   */
  private mcpFind(agent: AgentLike | undefined, args: unknown): McpGroupLookupResult {
    if (!agent) throw new Error(`${MCP_FIND_TOOL_NAME} requires a calling agent`);
    const state = this.states.get(agent);
    if (!state) throw new Error("tool manager is not attached to this Agent");
    // Same reason as tool_list: adopt tools that appeared after the snapshot.
    this.syncBaseline(state);
    const policy = this.policy(agent);
    const groups = mcpGroups(policy, state.baseline);
    const record = asRecord(args) ?? {};
    const requested = typeof record.group === "string" ? record.group.trim() : "";
    const known = groups.map((item) => item.name).join(", ") || "(none)";
    if (!requested) {
      throw new Error(`group is required; known groups: ${known}`);
    }
    const group = groups.find((item) => item.name.toLowerCase() === requested.toLowerCase());
    if (!group) {
      throw new Error(`unknown tool group ${JSON.stringify(requested)}; known groups: ${known}`);
    }
    const members = new Set(group.tools);
    // 0.2.3: an undeclared name cannot be called at all, so reading a group's
    // schema must also declare it — record the members and re-apply the policy
    // (the next step captures them, exactly like `tool_list` opening a group).
    let changed = false;
    for (const name of group.tools) {
      if (state.exposures.has(name) || state.exposures.has(name.toLowerCase())) continue;
      state.exposures.add(name);
      changed = true;
    }
    if (changed) this.reconcile(state);
    return groupLookup(
      { name: group.name, ...(group.description ? { description: group.description } : {}) },
      state.baselineSchemas.filter((schema) => members.has(schema.name)),
    );
  }

  private discoveryDefinition(): unknown {    return {
      name: DISCOVERY_TOOL_NAME,
      description:
        "Open one on-demand tool group (or one sub-group inside it) by exact name from this session's tool-group catalog. Every tool it exposes becomes available for the rest of this session.",
      parameters: {
        type: "object",
        properties: {
          group: {
            type: "string",
            description: "Exact group name from this session's tool-group catalog.",
          },
          sub_group: {
            type: "string",
            description: "Optional exact sub-group name listed under that group; omit to open the whole group.",
          },
        },
        required: ["group"],
      },
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args: unknown, value: unknown) => [
          { type: "text", text: JSON.stringify(value, null, 2) },
        ],
      },
      execute: async (
        args: { group?: string; sub_group?: string },
        exec?: { agent?: AgentLike },
      ) => {
        const agent = exec?.agent;
        if (!agent) throw new Error("tool_list requires a calling agent");
        return this.openGroup(agent, args.group, args.sub_group);
      },
    };
  }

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
  private installStepFilter(): void {
    const tools = this.hostTools();
    if (!tools) return;
    const owner = methodOwner(tools, "resolve");
    if (!owner) return;
    const current = owner.resolve;
    if (typeof current !== "function") return;
    if ((current as PatchedMethod)[STEP_FILTER_MARK]) {
      this.stepFilter = "installed";
      return;
    }
    const runtime = this;
    const patched = (async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      // Before the host resolves the set: a tool registered after this Agent's
      // snapshot must join its on-demand group now, or the group stays empty and
      // the tool stays admitted for this step. A compaction that landed since
      // the last step narrows the opened groups in the same window.
      const agent = asCreated(args[0])?.agent;
      if (agent) await runtime.prepareWorkspace(agent);
      runtime.applyCompactionPolicyFor(args[0]);
      runtime.syncStepBaseline(args[0]);
      const set = await (current as (...inputs: unknown[]) => Promise<unknown>).apply(this, args);
      return runtime.filterStepToolSet(args[0], set);
    }) as PatchedMethod;
    patched[STEP_FILTER_MARK] = true;
    try {
      owner.resolve = patched;
      this.restoreStepFilter = () => {
        owner.resolve = current;
      };
      this.stepFilter = "installed";
    } catch (error) {
      this.stepFilter = "failed";
      this.warn(
        `tool-manager could not filter the per-step tool set (${errorMessage(error)}); tools registered in the Agent's own scope stay visible to the model`,
      );
    }
  }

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
  private installSchemasBridge(): void {
    const tools = this.hostTools();
    if (!tools) return;
    const owner = methodOwner(tools, "schemas");
    if (!owner) return;
    const current = owner.schemas;
    if (typeof current !== "function") return;
    if ((current as PatchedMethod)[SCHEMAS_BRIDGE_MARK]) return;
    const original = current as (...inputs: unknown[]) => unknown;
    const bridge = function (this: unknown, ...args: unknown[]): unknown {
      const projected = args[1] as ReachableStepToolSet | undefined;
      const reach = projected?.[MCP_REACH_MARK];
      if (typeof reach !== "function" || !isPtcScope(this, args[0])) {
        return original.apply(this, args);
      }
      try {
        // Delegate the projection itself: the binding then carries the host's
        // own schema (real parameters, real output), not a re-derivation of it.
        const reachable = reach.call(projected, args[0]);
        const everything: StepToolSetLike = { dispose: () => {}, view: () => reachable };
        return original.call(this, args[0], everything);
      } catch {
        return original.apply(this, args);
      }
    } as PatchedMethod;
    bridge[SCHEMAS_BRIDGE_MARK] = true;
    try {
      owner.schemas = bridge;
      this.restoreSchemasBridge = () => {
        owner.schemas = current;
      };
    } catch (error) {
      this.warn(
        `tool-manager could not bridge PTC tool bindings (${errorMessage(error)}); grouped tools stay unbindable inside run_code`,
      );
    }
  }

  /** Load the workspace before Host providers render schemas and the PTC SDK. */
  private installWorkspaceAssembly(): void {
    if (!this.workspacePolicies) return;
    const service = this.ctx.get("systemPrompt");
    if (!service || typeof service !== "object") return;
    const owner = methodOwner(service, "assemble");
    const current = owner?.assemble;
    if (!owner || typeof current !== "function" || (current as PatchedMethod)[WORKSPACE_ASSEMBLY_MARK]) return;
    const runtime = this;
    const patched = (async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const input = asRecord(args[0]);
      const agent = (input?.scope ?? input?.agent) as AgentLike | undefined;
      if (agent && runtime.states.has(agent)) await runtime.prepareWorkspace(agent);
      return (current as (...inputs: unknown[]) => Promise<unknown>).apply(this, args);
    }) as PatchedMethod;
    patched[WORKSPACE_ASSEMBLY_MARK] = true;
    try {
      owner.assemble = patched;
      this.restoreWorkspaceAssembly = () => { if (owner.assemble === patched) owner.assemble = current; };
    } catch (error) {
      this.warn(`tool-manager: cannot prepare workspace before prompt assembly: ${errorMessage(error)}`);
    }
  }

  /**
   * Older Hosts render the PTC SDK from sdkSchemas(scope) rather than the
   * step-set projection. Filter this presentation only; execution continues
   * through the untouched registry and its guards.
   */
  private installLegacySdkFilter(): void {
    if (this.stepFilter === "installed") return;
    const tools = this.hostTools();
    if (!tools) return;
    const owner = methodOwner(tools, "sdkSchemas");
    const current = owner?.sdkSchemas;
    if (!owner || typeof current !== "function" || (current as SyncPatchedMethod)[LEGACY_SDK_MARK]) return;
    const runtime = this;
    const patched = function (this: unknown, ...args: unknown[]): unknown {
      const schemas = (current as (...inputs: unknown[]) => unknown).apply(this, args);
      if (!Array.isArray(schemas)) return schemas;
      try {
        const state = runtime.states.get(args[0] as AgentLike);
        if (!state) return schemas;
        const policy = runtime.policy(state.agent);
        const hidden = new Set(denyNames(policy, state.baseline, state.exposures));
        if (isMcpMode(policy)) for (const name of mcpGroupedNames(policy, state.baseline)) hidden.add(name);
        return schemas.filter((schema: unknown) => !schema || typeof schema !== "object" || !hidden.has((schema as { name: string }).name));
      } catch {
        return schemas;
      }
    } as SyncPatchedMethod;
    patched[LEGACY_SDK_MARK] = true;
    try {
      owner.sdkSchemas = patched;
      this.restoreLegacySdkFilter = () => { if (owner.sdkSchemas === patched) owner.sdkSchemas = current; };
    } catch (error) {
      this.warn(`tool-manager could not filter legacy PTC SDK declarations (${errorMessage(error)})`);
    }
  }

  /** Remove this Agent's hidden names from one resolved step set. */
  private filterStepToolSet(context: unknown, set: unknown): unknown {
    try {
      const agent = asCreated(context)?.agent;
      if (!agent) return set;
      const state = this.states.get(agent);
      if (!state) return set;
      if (!isStepToolSet(set)) return set;
      const policy = this.policy(agent);
      if (isMcpMode(policy)) {
        const hidden = new Set(denyNames(policy, state.baseline, state.exposures));
        const grouped = new Set(mcpGroupedNames(policy, state.baseline));
        return hidden.size === 0 && grouped.size === 0
          ? set
          : projectMcpStepToolSet(set, hidden, grouped);
      }
      const hidden = denyNames(policy, state.baseline, state.exposures);
      if (hidden.length === 0) return set;
      return filterStepToolSet(set, new Set(hidden));
    } catch {
      return set;
    }
  }

  private reconcile(state: AgentState): void {
    const policy = this.policy(state.agent);
    // DSH 0.2.3 removed the per-step projection (`tools.resolve`): the model's
    // declarations ARE `getAll(agent)`, so restricting is the only way to hide a
    // name — and it must happen in both modes. `tool_find` re-opens the names it
    // reports, which is how mcp mode keeps its token saving.
    const deny = denyNames(
      policy,
      state.baseline,
      state.exposures,
    );
    this.mutating = true;
    try {
      state.restriction?.();
      state.restriction = undefined;
      if (deny.length === 0) return;
      state.restriction = this.applyDeny(state.agent, deny);
    } finally {
      this.mutating = false;
    }
  }

  private applyDeny(agent: AgentLike, deny: string[]): (() => void) | undefined {
    const scopedTools = agent.ctx.get<ToolRuntimeLike>("tools");
    if (!scopedTools) return undefined;
    try {
      return scopedTools.restrict({ deny });
    } catch (error) {
      const known = parseKnownRestrictable(error);
      if (!known) {
        this.warn(`tool-manager restrict failed: ${errorMessage(error)}`);
        return undefined;
      }
      const next = deny.filter((name) => known.has(name));
      const unrestrictable = deny.filter((name) => !known.has(name));
      if (unrestrictable.length > 0) this.noteUnrestrictable(unrestrictable);
      if (next.length === 0) return undefined;
      try {
        return scopedTools.restrict({ deny: next });
      } catch (retryError) {
        this.warn(`tool-manager restrict retry failed: ${errorMessage(retryError)}`);
        return undefined;
      }
    }
  }

  /**
   * Remember names `restrict()` refused because they are not global tools.
   *
   * These are registrations owned by the Agent's own scope (delegation and
   * scheduled-task tools are the common ones). DSH < 0.2.2 still hid them by
   * filtering the prompt assembly; DSH >= 0.2.2 cannot, so the call guard is
   * the only remaining enforcement and the model keeps seeing the name.
   */
  private noteUnrestrictable(names: readonly string[]): void {
    for (const name of names) this.unrestrictable.add(name);
    this.warnUnrestrictable();
  }

  /** Explain the remaining limitation once, and only when it actually bites. */
  private warnUnrestrictable(): void {
    if (this.declarationFiltering !== false || this.warnedUnrestrictable) return;
    // The per-step filter already removes these names from everything the
    // model sees, so there is nothing to report.
    if (this.stepFilter === "installed") return;
    if (this.unrestrictable.size === 0) return;
    this.warnedUnrestrictable = true;
    const names = [...this.unrestrictable].sort();
    this.warn(
      `tool-manager: this DSH builds the system prompt without tool declarations, so ${names.length} Agent-scoped tool(s) — ${names.join(", ")} — stay visible to the model even when disabled or assigned to an on-demand group. Calls are still blocked by the tool-manager guard; only tools registered outside the Agent's own scope can be hidden from the prompt.`,
    );
  }

  private warn(message: string): void {
    const logger = this.ctx.get<{ warn?(format: unknown, ...rest: unknown[]): void }>("logger");
    logger?.warn?.(message);
  }

  async dispose(): Promise<void> {
    this.restoreStepFilter?.();
    this.restoreStepFilter = undefined;
    this.restoreSchemasBridge?.();
    this.restoreSchemasBridge = undefined;
    this.restoreLegacySdkFilter?.();
    this.restoreLegacySdkFilter = undefined;
    this.restoreWorkspaceAssembly?.();
    this.restoreWorkspaceAssembly = undefined;
    for (const agent of [...this.states.keys()]) this.uninstall(agent);
    this.mutating = true;
    try {
      this.discoveryDisposer?.();
      this.discoveryDisposer = undefined;
      for (const dispose of this.mcpDisposers.splice(0)) dispose();
      this.mcpRegistered = false;
    } finally {
      this.mutating = false;
    }
  }
}

/** Wait `ms` without holding the event loop open. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Settle `work` within `ms`, rejecting rather than stalling a model step. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
/** Compaction retention changes take effect at compaction, not by closing a group immediately. */
function workspacePolicySignature(policy: PresetToolPolicy): string {
  return JSON.stringify([policy.mode ?? "groups", policy.disabled, policy.groups]);
}

function asCreated(value: unknown): { agent: AgentLike } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const agent = (value as { agent?: AgentLike }).agent;
  if (!agent || typeof agent !== "object" || !("ctx" in agent)) return undefined;
  return { agent };
}

/** How long a pre-step waits for a registry re-link before giving up. */
const RELINK_TIMEOUT_MS = 3000;

/** How many times one step tries to re-attach before it defers to the next. */
const RELINK_ATTEMPTS = 3;

/** Pause between attempts: enough for a replacement to finish registering. */
const RELINK_RETRY_MS = 60;

/** Cross-reload marker: two wrappers must never stack on one Host. */
const STEP_FILTER_MARK = Symbol.for("dsh-tool-manager.step-filter");

/** Cross-reload marker for the PTC binding bridge over `tools.schemas()`. */
const SCHEMAS_BRIDGE_MARK = Symbol.for("dsh-tool-manager.schemas-bridge");
const LEGACY_SDK_MARK = Symbol.for("dsh-tool-manager.legacy-sdk-filter");
const WORKSPACE_ASSEMBLY_MARK = Symbol.for("dsh-tool-manager.workspace-assembly");
type SyncPatchedMethod = ((this: unknown, ...args: unknown[]) => unknown) & Record<symbol, unknown>;

type PatchedMethod = ((this: unknown, ...args: unknown[]) => Promise<unknown>) & Record<symbol, unknown>;

/** One step's admitted registrations, as `tools.resolve()` returns it. */
interface StepToolSetLike {
  dispose(): void;
  view(scope?: unknown): ReadonlyMap<string, unknown>;
}

function isStepToolSet(value: unknown): value is StepToolSetLike {
  if (value === null || typeof value !== "object") return false;
  const record = value as { view?: unknown; dispose?: unknown };
  return typeof record.view === "function" && typeof record.dispose === "function";
}

/**
 * Re-project one step set into the MCP shape.
 *
 * Hidden names are dropped, grouped names are declared nowhere but stay
 * executable through the map's `get()`, and the set carries a second face for
 * the PTC binding loop (see {@link MCP_REACH_MARK}).
 */
function projectMcpStepToolSet(
  set: StepToolSetLike,
  hidden: ReadonlySet<string>,
  grouped: ReadonlySet<string>,
): StepToolSetLike {
  // The set carries a second face for the PTC binding loop: `view()` is the
  // declaration (grouped tools absent), while this marked accessor is
  // everything the step may still execute. `ToolsService.schemas()` is patched
  // to read the accessor on a PTC scope, so a program keeps a binding for every
  // grouped tool although the generated SDK never mentions it.
  const projected: ReachableStepToolSet = {
    dispose: () => set.dispose(),
    view: (scope?: unknown) => projectStepView(set.view(scope), hidden, grouped),
    [MCP_REACH_MARK]: (scope?: unknown) => {
      const reachable = new Map<string, unknown>();
      for (const [name, definition] of set.view(scope)) {
        if (!hidden.has(name)) reachable.set(name, definition);
      }
      return reachable;
    },
  };
  return projected;
}

/**
 * Marker for a projected step set: `(scope) => every executable definition`.
 *
 * Registered on `Symbol.for`, like {@link STEP_FILTER_MARK}, so a reload that
 * re-installs the wrapper recognizes the shape a previous wrapper produced.
 */
const MCP_REACH_MARK = Symbol.for("dsh-tool-manager.reach-step-set");

interface ReachableStepToolSet extends StepToolSetLike {
  [MCP_REACH_MARK]?: (scope?: unknown) => ReadonlyMap<string, unknown>;
}

/**
 * Whether this scope's selected executor renders a generated SDK instead of
 * JSON schemas. Read by shape: the PTC executor is the one with `renderSdk`,
 * exactly as the catalog prices it, so no host import is needed.
 */
function isPtcScope(tools: unknown, scope: unknown): boolean {
  const select = (tools as { selectExecutor?: unknown } | undefined)?.selectExecutor;
  if (typeof select !== "function") return false;
  try {
    const executor = (select as (input: unknown) => unknown).call(tools, scope) as
      | { renderSdk?: unknown }
      | undefined;
    return typeof executor?.renderSdk === "function";
  } catch {
    // No executor in this scope: not PTC, and the caller keeps the original.
    return false;
  }
}

/**
 * Project one step view: drop hidden names, keep grouped names reachable by key.
 *
 * DSH reads the model-facing declarations by iterating this map and resolves a
 * dispatch with `get(name)`. A grouped tool therefore disappears from the
 * declaration list while staying directly callable — the same split the group
 * mode needs, minus the on-demand switch.
 */
function projectStepView(
  view: ReadonlyMap<string, unknown>,
  hidden: ReadonlySet<string>,
  grouped: ReadonlySet<string>,
): ReadonlyMap<string, unknown> {
  const declared = new Map<string, unknown>();
  for (const [name, definition] of view) {
    if (hidden.has(name) || grouped.has(name)) continue;
    declared.set(name, definition);
  }
  return new ReachableView(declared, view, hidden);
}

/**
 * Declarations plus reachable-but-undeclared definitions.
 *
 * Iteration and `size` describe what the model may see; `get`, `has` and the
 * registry lookup also answer for a name that a group currently stands in for.
 */
class ReachableView implements ReadonlyMap<string, unknown> {
  constructor(
    private readonly declared: Map<string, unknown>,
    private readonly all: ReadonlyMap<string, unknown>,
    private readonly hidden: ReadonlySet<string>,
  ) {}

  get size(): number { return this.declared.size; }
  get [Symbol.toStringTag](): string { return "ReachableView"; }

  get(name: string): unknown {
    if (this.hidden.has(name)) return undefined;
    return this.declared.get(name) ?? this.all.get(name);
  }

  has(name: string): boolean {
    if (this.hidden.has(name)) return false;
    return this.declared.has(name) || this.all.has(name);
  }

  keys(): MapIterator<string> { return this.declared.keys(); }
  values(): MapIterator<unknown> { return this.declared.values(); }
  entries(): MapIterator<[string, unknown]> { return this.declared.entries(); }
  forEach(callback: (value: unknown, key: string, map: ReadonlyMap<string, unknown>) => void): void {
    for (const [key, value] of this.declared) callback(value, key, this);
  }
  [Symbol.iterator](): MapIterator<[string, unknown]> { return this.declared.entries(); }
}

function filterStepToolSet(set: StepToolSetLike, hidden: ReadonlySet<string>): StepToolSetLike {
  return {
    dispose: () => set.dispose(),
    view(scope?: unknown) {
      const view = set.view(scope);
      const kept = new Map<string, unknown>();
      for (const [name, definition] of view) {
        if (!hidden.has(name)) kept.set(name, definition);
      }
      return kept;
    },
  };
}

/**
 * The object in `value`'s prototype chain that owns `name`.
 *
 * Services in Cordis derive per-context instances with `Object.create(service)`,
 * so the owning prototype is the single place a patch reaches every Agent.
 */
function methodOwner(value: unknown, name: string): Record<string, unknown> | undefined {
  let owner = value as object | null;
  while (owner !== null && owner !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(owner, name)) return owner as Record<string, unknown>;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return undefined;
}

/**
 * Whether a scope's root is a PTC registry, which lists only its program entry.
 *
 * A PTC root binds its tools inside programs; DSH exposes no API for those
 * bindings, so an empty-or-run_code-only surface is the whole enumerable view.
 */
function isPtcOnlySurface(schemas: readonly ToolSchemaLike[]): boolean {
  return schemas.length === 1 && schemas[0]?.name === PTC_TRANSPORT_NAME;
}

/**
 * One assembly as the waterfall receives it.
 *
 * `tools` is present on DSH < 0.2.2 (`PromptAssembly`) and absent from
 * 0.2.2 onward (`PromptPresentation`), where the tool registry re-attaches the
 * declarations after the waterfall. Everything else (sections, contexts,
 * variables) survives both shapes.
 */
interface PromptPresentationLike {
  sections: Array<{ name: string; [key: string]: unknown }>;
  tools?: ToolSchemaLike[];
  [key: string]: unknown;
}

function isPromptPresentation(value: unknown): value is PromptPresentationLike {
  if (value === null || typeof value !== "object") return false;
  const record = value as { sections?: unknown };
  return Array.isArray(record.sections);
}

/**
 * Shared MCP resource tools published by `@deepseek-ai/dsh-mcp-resources`.
 *
 * The package advertises all three in one `mcp-resource-servers` section, so
 * the section is stale only once the whole family is hidden.
 */
const MCP_RESOURCE_TOOLS = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
] as const;

/** One assembled prompt section, identified by its registry name. */
interface PromptSectionLike {
  name: string;
  [key: string]: unknown;
}

/** The tool family a prompt section belongs to. */
interface SectionOwnership {
  readonly names: readonly string[];
}

/**
 * Whether a prompt section exists only to advertise tools that are all hidden.
 *
 * A section that only advertises tools is dead weight once every one of them is
 * hidden: the model reads an instruction it cannot follow, because the
 * declaration and the call are both gone. DSH prompt sections carry no
 * "this section describes these tools" metadata, so ownership comes from:
 * - `tool:<tool>` — a section named after the one tool it introduces;
 * - `tool:<family>` — a section whose name is a capability family
 *   (`tool:jobs`, `tool:goal`, `tool:pty`, …). Its members are the tools
 *   declared and registered by the same plugin entry; sections mounted before
 *   this plugin started recover that ownership from the entry's live Cordis
 *   fiber callbacks and module declarations, not from prompt prose;
 * - `mcp:<server>` — `@deepseek-ai/dsh-mcp-client` instructions for one server,
 *   covering every `mcp__<server>__*` tool it registered;
 * - `mcp-resource-servers` — `@deepseek-ai/dsh-mcp-resources` hint for the
 *   shared resource tools above.
 *
 * Membership is read from the baseline *and* from the preset policy. A child
 * Agent can start with a tool surface already narrowed by an upstream
 * `tools.restrict()`, so its baseline may not name a single member of a folded
 * group even though the section is still emitted globally (issue #3).
 *
 * @param section - assembled prompt section (identified by name).
 * @param baseline - every tool name this Agent inherited.
 * @param policy - the preset policy for this Agent.
 * @param folded - the policy's groups that are not open in this session.
 * @param hidden - names already denied by `denyNames()` for this Agent.
 * @param affinity - plugin-declaration lookup for family-named sections.
 * @returns whether the section must be dropped from the prompt.
 */
function sectionHidden(
  section: PromptSectionLike,
  baseline: readonly string[],
  policy: PresetToolPolicy,
  folded: readonly PresetToolPolicy["groups"][number][],
  hidden: ReadonlySet<string>,
  affinity?: PromptToolAffinity,
): boolean {
  const owners = sectionToolOwners(section, baseline, policy, affinity);
  // Not a tool section: persona, plan policy, delegation rules, and every other
  // prose contribution is never filtered by this plugin.
  if (owners === undefined) return false;
  if (owners.names.length === 0) {
    // A namespace section whose tools this Agent never inherited. Only a folded
    // pattern that spells out this very namespace proves it stale.
    const prefix = mcpServerPrefix(section.name);
    return prefix !== undefined && folded.some((group) => (
      group.patterns.some((pattern) => pattern.startsWith(prefix) && pattern.length > prefix.length)
    ));
  }
  if (!owners.names.every((tool) => hidden.has(tool) || policyHides(policy, folded, tool))) return false;
  return true;
}

/**
 * The tools a prompt section exists to introduce.
 *
 * @param section - assembled prompt section (identified by name).
 * @param registeredNames - every tool name in the Agent's baseline.
 * @param policy - the preset policy, whose literal names count as members.
 * @param affinity - plugin-declaration lookup for `tool:<family>` sections.
 * @returns the owned tool names (possibly empty when the family is known only
 *   by a wildcard pattern), or `undefined` when the section is not owned by a
 *   tool family and must always be kept.
 */
function sectionToolOwners(
  section: PromptSectionLike,
  registeredNames: readonly string[],
  policy: PresetToolPolicy,
  affinity?: PromptToolAffinity,
): SectionOwnership | undefined {
  const name = section.name;
  if (name === "mcp-resource-servers") return { names: MCP_RESOURCE_TOOLS };
  const prefix = mcpServerPrefix(name);
  if (prefix !== undefined) {
    const members = new Set(registeredNames.filter((tool) => tool.startsWith(prefix)));
    for (const declared of declaredToolNames(policy)) {
      if (declared.startsWith(prefix)) members.add(declared);
    }
    return { names: [...members] };
  }
  if (!name.startsWith("tool:")) return undefined;
  const label = name.slice("tool:".length);
  const known = new Set([...registeredNames, ...declaredToolNames(policy)]);
  // A real tool name always wins: `tool:<tool>` describes exactly that tool.
  if (known.has(label)) return { names: [label] };
  const family = affinity?.lookup(name);
  if (family !== undefined && family.owned && family.tools.length > 0) {
    return { names: family.tools };
  }
  // Unknown family: keep today's behavior, where the policy's own literal and
  // wildcard declarations still decide whether the label is folded.
  return { names: [label] };
}

/** The `mcp__<server>__` tool-name prefix an `mcp:<server>` section covers. */
function mcpServerPrefix(sectionName: string): string | undefined {
  if (!sectionName.startsWith("mcp:")) return undefined;
  const server = sectionName.slice("mcp:".length);
  return server ? `mcp__${server}__` : undefined;
}

/** Every tool name the policy spells out, including exact group patterns. */
function declaredToolNames(policy: PresetToolPolicy): string[] {
  const names = [...policy.disabled];
  for (const group of policy.groups) {
    for (const pattern of group.patterns) {
      if (!pattern.includes("*")) names.push(pattern);
    }
  }
  return names;
}

/** Groups whose members stay folded: every `off` group, plus unopened `ondemand` groups. */
function foldedGroups(
  policy: PresetToolPolicy,
  exposures: ReadonlySet<string>,
): PresetToolPolicy["groups"] {
  const open = new Set([...exposures].map((name) => name.toLowerCase()));
  return policy.groups.filter((group) => {
    const loading = group.loading ?? "ondemand";
    if (loading === "always") return false;
    if (loading === "off") return true;
    return !open.has(group.name.toLowerCase());
  });
}

/**
 * Whether the preset policy alone hides a tool, independent of the tool
 * surface this Agent inherited.
 *
 * `denyNames()` can only deny names that are present, because `restrict()`
 * rejects unknown ones. A section must not depend on that: the child Agent of
 * a delegation inherits a narrowed tool set before this plugin installs, so
 * the folded group resolves to zero tools there while the section — registered
 * globally by the tool's own plugin — is still emitted for everyone.
 */
function policyHides(
  policy: PresetToolPolicy,
  folded: readonly PresetToolPolicy["groups"][number][],
  toolName: string,
): boolean {
  // Mirrors `denyNames()`: the PTC transport and the discovery tool are never
  // folded, so neither may lose its section to a stray group pattern.
  if (toolName === PTC_TRANSPORT_NAME || toolName === DISCOVERY_TOOL_NAME) return false;
  if (policy.disabled.includes(toolName)) return true;
  // Always groups are not part of `folded`, but their own disables still hide
  // a tool section even when that member is missing from the baseline.
  if (policy.groups.some((group) => (
    (group.loading ?? "ondemand") === "always" && (group.disabled ?? []).includes(toolName)
  ))) return true;
  return folded.some((group) => (
    (group.disabled ?? []).includes(toolName) || matchesAnyPattern(toolName, group.patterns)
  ));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
