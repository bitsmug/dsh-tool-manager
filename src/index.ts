import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as yaml from "yaml";
import { createPreset } from "./preset-create.js";
import { listOwnedPresets, type OwnedPresetDependencies } from "./preset-owned.js";
import type {
  AgentDefaultModelLike,
  AgentLike,
  AgentPresetsLike,
  AgentPresetsSource,
  ContextLike,
  LlmModelReasoningInfoLike,
  LlmProviderInfoLike,
  LlmRuntimeLike,
  ToolRuntimeLike,
  ToolSchemaLike,
} from "./dsh.js";
import { asRecord, readSchemas, resolvePresets, schemasForPreset, serviceIdentity } from "./dsh.js";
import { CompositionWatch } from "./composition-watch.js";
import { ToolManagerConfigStore } from "./config.js";
import {
  groupPolicyIssues,
  isUnchangedUnavailableGroup,
  matchesAnyPattern,
  normalizeGenerationSettings,
  normalizeSettings,
  settingsForSave,
} from "./policy.js";
import { userNotices } from "./notices.js";
import { ToolPolicyRuntime } from "./runtime.js";
import { WorkspacePolicyStore } from "./workspace-policy.js";
import { WorkspacePolicyBinding } from "./workspace-binding.js";
import { buildSnapshot, mergeSchemas } from "./snapshot.js";
import {
  DISCOVERY_TOOL_NAME,
  MCP_FIND_TOOL_NAME,
  PTC_TRANSPORT_NAME,
  TOOL_MANAGER_PROBE_SESSION_ID,
  TOOL_MANAGER_ROOT_PROBE_SESSION_ID,
  isToolManagerProbeSession,
  type GenerationSettings,
  type ModelCatalogEntryView,
  type ModelCatalogFailureView,
  type ModelCatalogGroupView,
  type ModelCatalogView,
  type ModelChoice,
  type ModelReasoningView,
  type ToolManagerSettings,
  type ToolManagerSnapshot,
} from "./types.js";
import { PromptToolAffinity } from "./prompt-affinity.js";
import {
  autoGroupsByOwner,
  generateAutoGroups,
  generateOwnerMerge,
  ownerMergeFallback,
  generateGroupSuggestion,
  normalizeCustomPrompt,
  normalizeGroupNames,
  resolveGenerationSelection,
  validateGenerationTimeout,
  selectSuggestionTools,
} from "./suggest.js";

export const name = "dsh-tool-manager";
export const inject = ["agentPresets", "agents", "tools", "systemPrompt"];

interface HttpRequest extends NodeJS.ReadableStream {
  method?: string;
}

interface HttpResponse {
  statusCode?: number;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

interface WebServer {
  register(route: {
    kind: "exact" | "prefix";
    path: string;
    handler(req: HttpRequest, res: HttpResponse): void;
  }): () => void;
}

interface AgentHandleLike {
  agent: AgentLike;
  dispose(): Promise<void>;
}

interface AgentCreateOptionsLike {
  sessionId: string;
  meta?: { agentPreset?: string; origin?: "subagent" };
  setup?: (agentCtx: ContextLike, agent: AgentLike) => Promise<void> | void;
}

interface AgentResumeOptionsLike {
  resumeSessionId: string;
  setup?: (agentCtx: ContextLike, agent: AgentLike) => Promise<void> | void;
}

interface AgentRegistryLike {
  list(): AgentLike[];
  create(options: AgentCreateOptionsLike): Promise<AgentHandleLike>;
  resume(options: AgentResumeOptionsLike): Promise<AgentHandleLike>;
}

interface SessionPersistenceLike {
  stat(sessionId: string): Promise<unknown | undefined>;
}

/**
 * A single live probe prevents one persistent Session per request or Preset.
 * Preset switches are serialized because `recompose()` mutates this Agent's
 * scope parent before its scoped tool catalog is read.
 */
export class PresetSchemaProbe {
  private handle?: AgentHandleLike;
  private initialization?: Promise<AgentHandleLike | undefined>;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  /** The registry instance this probe's Agent is bound to. */
  private boundTo?: AgentPresetsLike;

  constructor(
    private readonly context: ContextLike,
    private readonly presets: AgentPresetsSource,
    private readonly options: { sessionId?: string; root?: boolean } = {},
  ) {}

  /** Legacy consumer: an unavailable probe is an empty reference set. */
  async inspect(presetId: string): Promise<ToolSchemaLike[]> {
    return (await this.inspectCatalog(presetId)) ?? [];
  }

  /** Distinguish an unavailable probe from a successfully read empty scope. */
  inspectCatalog(presetId: string): Promise<ToolSchemaLike[] | undefined> {
    const operation = this.queue.then(
      () => this.inspectSerial(presetId),
      () => this.inspectSerial(presetId),
    );
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async inspectSerial(presetId: string): Promise<ToolSchemaLike[] | undefined> {
    if (this.disposed) return undefined;
    const presets = resolvePresets(this.presets);
    if (!presets) return undefined;
    await this.rebind(presets);
    const handle = await this.ensure(presets, presetId);
    if (!handle) return undefined;
    if (presets.composedPreset(handle.agent.ctx) !== presetId) {
      await presets.recompose(handle.agent.ctx, presetId);
    }
    // Both first creation and recompose can schedule Agent-scoped registrations
    // and disposal. One turn helps them settle, but is not a completeness proof;
    // the UI therefore labels these as observations, not guaranteed tools.
    await nextEventLoopTurn();
    const tools = handle.agent.ctx.get<ToolRuntimeLike>("tools");
    return tools === undefined ? undefined : readSchemas(tools, handle.agent);
  }

  /**
   * Rebuild the probe Agent when DSH replaced the registry underneath it.
   *
   * The probe Session's scope parent names a generation of the retired
   * instance, which the new one does not know: `recompose()` there would leave
   * the Agent on a composition no live registry owns. Composing a fresh Agent
   * against the new instance is what re-binds it.
   */
  private async rebind(presets: AgentPresetsLike): Promise<void> {
    const identity = serviceIdentity(presets);
    if (this.boundTo === identity) return;
    this.boundTo = identity;
    const handle = this.handle;
    this.handle = undefined;
    if (handle) await handle.dispose().catch(() => undefined);
  }

  private async ensure(
    presets: AgentPresetsLike,
    initialPresetId: string,
  ): Promise<AgentHandleLike | undefined> {
    if (this.handle) return this.handle;
    if (!this.initialization) {
      this.initialization = this.initialize(presets, initialPresetId).then(async (handle) => {
        if (!handle) return undefined;
        if (this.disposed) {
          await handle.dispose().catch(() => undefined);
          return undefined;
        }
        this.handle = handle;
        return handle;
      }).finally(() => {
        this.initialization = undefined;
      });
    }
    return this.initialization;
  }

  private async initialize(
    presets: AgentPresetsLike,
    initialPresetId: string,
  ): Promise<AgentHandleLike | undefined> {
    const agents = this.context.get<AgentRegistryLike>("agents");
    const persistence = this.context.get<SessionPersistenceLike>("sessionPersistence");
    if (!agents || typeof agents.create !== "function") return undefined;

    const setup = async (agentCtx: ContextLike) => {
      await presets.mount(agentCtx, initialPresetId);
    };
    const sessionId = this.options.sessionId ?? TOOL_MANAGER_PROBE_SESSION_ID;
    // AgentLoop supports memory-only Sessions when no persistence service is
    // mounted. Reuse the same fixed live Agent; never require disk storage.
    const existing = await persistence?.stat(sessionId);
    if (existing) {
      if (this.options.root) {
        const header = asRecord(asRecord(existing)?.header);
        if (!header || header.id !== sessionId || header.cwd !== undefined || header.origin !== undefined || header.parentSession !== undefined || header.isSeeded === true) {
          throw new Error("fixed root probe session has unexpected metadata; refusing to resume it");
        }
      }
      // A broken fixed probe is intentionally not replaced with a random id:
      // falling back to standing schemas is safer than growing Session storage.
      return agents.resume({
        resumeSessionId: sessionId,
        setup,
      });
    }
    return agents.create({
      sessionId,
      meta: { agentPreset: initialPresetId, ...(this.options.root ? {} : { origin: "subagent" as const }) },
      setup,
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const teardown = (async () => {
      await this.queue.catch(() => undefined);
      const pending = this.initialization;
      const initialized = pending ? await pending.catch(() => undefined) : undefined;
      const handle = this.handle ?? initialized;
      this.handle = undefined;
      if (handle) await handle.dispose().catch(() => undefined);
    })();
    // Never block plugin shutdown forever on a third-party plugin's pending
    // initialization. Teardown continues and disposes the handle if it settles.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); });
    try { await Promise.race([teardown, deadline]); }
    finally { if (timer) clearTimeout(timer); }
  }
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
export class DefaultPresetMount {
  private attempt?: { presets: AgentPresetsLike; task: Promise<void> };
  private readyOn?: AgentPresetsLike;

  constructor(
    private readonly presets: AgentPresetsSource,
    private readonly warn: (message: string) => void,
  ) {}

  /**
   * Resolve once the default preset's standing composition exists, once its
   * composing attempt settled, or immediately when it already did.
   */
  async ensure(): Promise<void> {
    const presets = resolvePresets(this.presets);
    if (!presets) return;
    // Readiness is per registry instance. DSH replaces the instance when the
    // registry node reloads, and the new one owns none of the standing
    // compositions the retired one was measured on.
    const identity = serviceIdentity(presets);
    if (this.readyOn === identity) return;
    if (this.attempt?.presets === identity) return this.attempt.task;
    const attempt = { presets: identity, task: this.compose(presets, identity) };
    this.attempt = attempt;
    try {
      await attempt.task;
    } finally {
      if (this.attempt === attempt) this.attempt = undefined;
    }
  }

  private async compose(presets: AgentPresetsLike, identity: AgentPresetsLike): Promise<void> {
    try {
      const lease = await presets.acquireScope(undefined);
      await lease[Symbol.asyncDispose]();
      this.readyOn = identity;
    } catch (error) {
      this.warn(`tool-manager could not compose the default agent preset before other presets: ${errorMessage(error)}`);
    }
  }
}

export type CatalogProbeStatus = "ok" | "unavailable" | "failed";

/** Live Sessions and independently identified cold-preset probe observations. */
export interface PresetCatalog {
  schemasFor(presetId: string): ToolSchemaLike[];
  liveSchemasFor(presetId: string): ToolSchemaLike[];
  probeSchemasFor(presetId: string): ToolSchemaLike[];
  recentSchemasFor(presetId: string): ToolSchemaLike[];
  recentTruncatedFor(presetId: string): boolean;
  probeStatusFor(presetId: string): CatalogProbeStatus | undefined;
  probeErrorFor(presetId: string): string | undefined;
  ensure(presetId: string): Promise<void>;
  ensureAll(): Promise<void>;
}

export interface PresetCatalogOptions {
  defaultPreset: DefaultPresetMount;
  observed: (presetId: string) => readonly ToolSchemaLike[];
  recent?: (presetId: string) => readonly ToolSchemaLike[];
  recentTruncated?: (presetId: string) => boolean;
  liveCount?: (presetId: string) => number;
  presets?: AgentPresetsSource;
  probe?: Pick<PresetSchemaProbe, "inspectCatalog">;
  /** Bounds repeated re-composition while the settings page is auto-refreshing. */
  cacheMs?: number;
  /** Limit a stalled plugin's impact on catalog requests. */
  probeTimeoutMs?: number;
  now?: () => number;
}

/** Cold results are provisional and replaced on refresh; they are never historical unions. */
export function createPresetCatalog(options: PresetCatalogOptions): PresetCatalog {
  const { defaultPreset, observed, probe, presets, liveCount, recent, recentTruncated } = options;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  const stalled = new Set<Promise<ToolSchemaLike[] | undefined>>();
  type Entry = { owner: AgentPresetsLike; fingerprint: string; checked: number; status: CatalogProbeStatus; schemas: ToolSchemaLike[]; error?: string };
  const cached = new Map<string, Entry>();
  const pending = new Map<string, { owner: AgentPresetsLike; fingerprint: string; task: Promise<void> }>();
  const read = () => presets ? resolvePresets(presets) : undefined;
  const active = (id: string) => (liveCount ? liveCount(id) > 0 : observed(id).length > 0);
  const valid = (id: string): Entry | undefined => {
    const entry = cached.get(id);
    return entry && entry.owner === serviceIdentity(read()) && now() - entry.checked < cacheMs ? entry : undefined;
  };
  const ensureFor = async (id: string, owner: AgentPresetsLike, fingerprint: string): Promise<void> => {
    if (!probe) return;
    if (active(id)) { cached.delete(id); return; }
    const old = valid(id);
    if (old && old.fingerprint === fingerprint) return;
    const identity = serviceIdentity(owner);
    const existing = pending.get(id);
    if (existing && existing.owner === identity && existing.fingerprint === fingerprint) return existing.task;
    const request = { owner: identity, fingerprint, task: Promise.resolve() };
    request.task = (async () => {
      let status: CatalogProbeStatus = "failed";
      let schemas: ToolSchemaLike[] = [];
      let error: string | undefined = "上一次探测尚未结束";
      try {
        if (stalled.size === 0) {
          const operation = Promise.resolve().then(() => probe.inspectCatalog(id));
          const timedOut = Symbol("probe-timeout");
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), probeTimeoutMs); });
          let result: ToolSchemaLike[] | undefined | typeof timedOut;
          try { result = await Promise.race([operation, timeout]); }
          finally { if (timer) clearTimeout(timer); }
          if (result === timedOut) {
            // Do not keep queueing more work behind a stalled shared probe.
            error = `探测超过 ${Math.ceil(probeTimeoutMs / 1000)} 秒`;
            stalled.add(operation);
            void operation.then(() => stalled.delete(operation), () => stalled.delete(operation));
          } else {
            status = result === undefined ? "unavailable" : "ok";
            error = result === undefined ? "Agent 或工具服务尚未就绪" : undefined;
            schemas = result ?? [];
          }
        }
      } catch (cause) {
        error = errorMessage(cause).slice(0, 400);
      }
      if (serviceIdentity(read()) === identity && pending.get(id) === request) cached.set(id, { owner: identity, fingerprint, status, schemas, checked: now(), error });
    })().finally(() => { if (pending.get(id) === request) pending.delete(id); });
    pending.set(id, request);
    await request.task;
  };
  const probeFor = (id: string): ToolSchemaLike[] => !active(id) && valid(id)?.status === "ok" ? [...valid(id)!.schemas] : [];
  return {
    liveSchemasFor: (id) => [...observed(id)],
    probeSchemasFor: probeFor,
    recentSchemasFor: (id) => [...(recent?.(id) ?? [])],
    recentTruncatedFor: (id) => recentTruncated?.(id) ?? false,
    probeStatusFor: (id) => active(id) || !probe ? undefined : valid(id)?.status ?? "unavailable",
    probeErrorFor: (id) => active(id) || !probe ? undefined : valid(id)?.error,
    // A recent observation can be configured but is explicitly labelled as
    // historical; fresher probe and live schemas always take precedence.
    schemasFor: (id) => mergeSchemas(recent?.(id) ?? [], mergeSchemas(probeFor(id), observed(id))),
    ensure: async (id) => {
      await defaultPreset.ensure();
      const owner = read();
      if (!owner || !probe) return;
      let inventory;
      try { inventory = await owner.compositionInventory(); }
      catch (error) { cached.delete(id); throw error; }
      const item = inventory.find((entry) => entry.id === id && !entry.broken);
      if (item) await ensureFor(id, owner, JSON.stringify(item));
      else cached.delete(id);
    },
    ensureAll: async () => {
      await defaultPreset.ensure();
      const owner = read();
      if (!owner || !probe) return;
      const inventory = await owner.compositionInventory();
      const currentIds = new Set(inventory.map((item) => item.id));
      for (const id of cached.keys()) if (!currentIds.has(id)) cached.delete(id);
      await Promise.all(inventory.filter((item) => !item.broken).map((item) => ensureFor(item.id, owner, JSON.stringify(item))));
    },
  };
}

export function apply(ctx: unknown): void {
  const context = ctx as ContextLike;
  /**
   * Read the services on every use, never at load.
   *
   * DSH reloads a plugin node by re-applying it on the same Fiber, which
   * constructs a new service instance: the preset registry publishes a fresh
   * `definitions` map that every preset re-registers into, and the retired
   * instance keeps the empty map its unregister disposers left. A reference
   * captured here would answer "no Presets" for the rest of the Host run, and
   * `composedPreset()` would return `undefined` for every Agent — silently
   * dropping that Agent's policy — until DSH is restarted.
   */
  const presetsSource = (): AgentPresetsLike | undefined =>
    context.get<AgentPresetsLike>("agentPresets");
  const toolsSource = (): ToolRuntimeLike | undefined => context.get<ToolRuntimeLike>("tools");
  if (!presetsSource() || !toolsSource()) {
    throw new Error("dsh-tool-manager requires agentPresets, agents, and tools");
  }

  /** The services one request reads, or `undefined` while DSH swaps them. */
  const services = (): { presets: AgentPresetsLike; tools: ToolRuntimeLike } | undefined => {
    const presets = presetsSource();
    const tools = toolsSource();
    return presets && tools ? { presets, tools } : undefined;
  };

  const config = new ToolManagerConfigStore();
  const notices = userNotices();
  const runtime = new ToolPolicyRuntime(
    context,
    presetsSource,
    config.get(),
    (notice) => notices.add(notice),
  );
  const workspaceStore = new WorkspacePolicyStore({
    report: (error, root) => {
      const message = `工作区 ${root} 的 .dsh-tools.yml 读取、校验或监听失败：${error.message}。最近有效策略会保留；首次加载失败则使用全局预设策略。`;
      warn(context, `tool-manager: ${message}`);
      notices.add({ kind: "workspace-error", workspacePath: root, message });
    },
    onChange: (root) => runtime.workspaceChanged(root),
  });
  const workspaceBinding = new WorkspacePolicyBinding(context, workspaceStore, (message) => warn(context, message));
  runtime.setWorkspacePolicies(workspaceBinding);
  runtime.start();
  const probe = new PresetSchemaProbe(context, presetsSource, {
    sessionId: TOOL_MANAGER_ROOT_PROBE_SESSION_ID,
    root: true,
  });
  const defaultPreset = new DefaultPresetMount(presetsSource, (message) => warn(context, message));
  // Compose the default preset now, not on the first page load: the composition
  // mounted first owns the reconciliation order every later mode switch needs,
  // and a Session resumed in another preset would otherwise take that place.
  void defaultPreset.ensure();
  const catalog = createPresetCatalog({
    defaultPreset,
    presets: presetsSource,
    probe,
    liveCount: (presetId) => runtime.catalogSessionCountFor(presetId),
    observed: (presetId) => runtime.liveSessionSchemasFor(presetId),
    recent: (presetId) => runtime.recentSessionSchemasFor(presetId),
    recentTruncated: (presetId) => runtime.recentSessionTruncatedFor(presetId),
  });
  const ensureAllPresetSchemas = (): Promise<void> => catalog.ensureAll();
  let presetMutation = false;
  const ownedPresets = async () => {
    const manager = context.get<OwnedPresetDependencies["pluginManager"]>("pluginManager");
    if (!manager || typeof manager.listBundles !== "function") return [];
    const root = join(dirname(config.path), "tool-manager-presets");
    const canonical = await realpath(root).catch(() => undefined);
    return canonical ? listOwnedPresets({ yaml, pluginManager: manager }, canonical) : [];
  };

  // Mount order is a best-effort prediction of DSH's per-Agent reconciliation
  // race; this watch is the part that does not depend on winning it. It
  // re-calibrates any Session whose mode changed, whatever plugin lost the race
  // for which tool names (see composition-watch.ts).
  const compositionWatch = new CompositionWatch({
    presets: presetsSource,
    agents: () => context.get<AgentRegistryLike>("agents")?.list() ?? [],
    tools: toolsSource,
    probe: (presetId) => probe.inspect(presetId),
    explainedLoss: (_presetId, toolName, agent) => {
      // This plugin's own tools, plus every name its policy hides on purpose:
      // a group that closed or a tool the user disabled is not a lost
      // registration, and reporting it would be a false alarm.
      if (toolName === DISCOVERY_TOOL_NAME || toolName === PTC_TRANSPORT_NAME) return true;
      if (toolName === MCP_FIND_TOOL_NAME) return true;
      const policy = runtime.effectivePolicy(agent);
      if (policy.disabled.includes(toolName)) return true;
      return policy.groups.some((group) => matchesAnyPattern(toolName, group.patterns));
    },
    excludeAgentId: TOOL_MANAGER_PROBE_SESSION_ID,
    excludeAgentIds: [TOOL_MANAGER_ROOT_PROBE_SESSION_ID],
    onReloaded: (agent, presetId) => {
      // Re-attaching happens on the Session's next step; this only makes the
      // reader aware early, and is dropped again once a repair succeeds.
      notices.add({
        kind: "reloading",
        ...(agent.id === undefined ? {} : { sessionId: agent.id }),
        presetId,
        message:
          `agent preset 注册表刚被重载：会话「${agent.id ?? "未知"}」的 preset ${presetId} 绑定失效，` +
          "插件会在该会话下一次对话前自动重新挂载（不需要重启）。" +
          "如果下一步工具仍然缺失，这里会出现一条需要重启 DSH 的提示。",
      });
    },
    warn: (message) => warn(context, message),
    info: (message) => info(context, message),
  });
  compositionWatch.start(context);

  context.inject?.(["webServer"], (webCtx) => {
    const webServer = webCtx.get<WebServer>("webServer");
    if (!webServer) return;

    /**
     * Every route this instance owns.
     *
     * `register()` refuses a duplicate path and hands back the disposer that
     * lifts this one. Dropping them leaves a retired instance's handlers in the
     * host's route table: the reloaded plugin then cannot register its own and
     * the page keeps talking to a runtime nobody drives any more. Cordis only
     * collects what the inject callback returns, so hand the disposers back.
     */
    const routes: Array<() => void> = [];
    const route = (options: Parameters<WebServer["register"]>[0]): void => {
      try {
        routes.push(webServer.register(options));
      } catch (error) {
        // A refused route must not leave the earlier ones half-registered: the
        // callback is about to fail, and nothing would ever dispose them.
        for (const dispose of routes.splice(0)) dispose();
        throw error;
      }
    };

    /** Build a snapshot from whatever services are live at this moment. */
    const buildCurrentSnapshot = async (): Promise<ToolManagerSnapshot> => {
      const live = services();
      if (!live) throw new Error(SERVICE_RELOADING);
      const snapshot = await buildSnapshot(
        live.presets,
        live.tools,
        config.get(),
        config.revision,
        config.path,
        catalog.liveSchemasFor,
        (presetId) => runtime.liveSessionCountFor(presetId),
        catalog.probeSchemasFor,
        catalog.probeStatusFor,
        catalog.recentSchemasFor,
        catalog.recentTruncatedFor,
        catalog.probeErrorFor,
      );
      const owned = new Set((await ownedPresets()).map((item) => item.id));
      for (const preset of snapshot.presets) preset.managedByToolManager = owned.has(preset.id);
      return { ...snapshot, ...generationView() };
    };

    /**
     * The generation-model block the page renders beside the tool catalog.
     *
     * It belongs to no Preset, so it is projected here instead of inside
     * `buildSnapshot`: the snapshot builder is handed no default-model service,
     * and the page needs the default selection named to explain "跟随默认模型".
     */
    const generationView = (): Pick<ToolManagerSnapshot, "generation" | "defaultSelection"> => {
      const stored = config.get().generation;
      let defaultSelection: ModelChoice | undefined;
      try {
        const selection = context.get<AgentDefaultModelLike>("agentDefaultModel")?.currentSelection();
        if (selection?.provider && selection.model) {
          defaultSelection = {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          };
        }
      } catch {
        // A Host without a default-model service simply has nothing to name.
        defaultSelection = undefined;
      }
      return {
        ...(stored ? { generation: { ...stored } } : {}),
        ...(defaultSelection ? { defaultSelection } : {}),
      };
    };

    /**
     * The generation model one request runs.
     *
     * The page sends its whole draft, so a model picked but not yet saved takes
     * effect immediately; a body without the key (an older page) keeps whatever
     * the config already stores instead of silently clearing it.
     */
    const generationChoiceOf = (body: Record<string, unknown> | undefined): GenerationSettings | undefined => {
      if (body && Object.prototype.hasOwnProperty.call(body, "generation")) {
        return normalizeGenerationSettings(body.generation);
      }
      return config.get().generation;
    };

    /**
     * The registry instance whose empty roster this plugin already waited out.
     *
     * A deployment that genuinely declares no Preset must not pay the wait on
     * every page load, while every newly published instance gets one wait.
     */
    let rosterSettled: AgentPresetsLike | undefined;

    route({
      kind: "exact",
      path: "/tool-manager/api/snapshot",
      handler: (req, res) => {
        if (String(req.method ?? "GET").toUpperCase() !== "GET") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        if (!services()) {
          sendJson(res, 503, { ok: false, message: SERVICE_RELOADING });
          return;
        }
        void (async () => {
          let snapshot = await ensureAllPresetSchemas().then(buildCurrentSnapshot);
          // The reload window: DSH publishes the new registry before every
          // preset node has re-registered into it, and this plugin's own node
          // may come back first. A page opened in that gap would otherwise show
          // "no Agent Preset" until the user reloaded it by hand.
          const instance = serviceIdentity(services()?.presets);
          if (snapshot.presets.length === 0 && instance !== undefined && instance !== rosterSettled) {
            for (let waited = 0; waited < ROSTER_SETTLE_MS; waited += ROSTER_POLL_MS) {
              await delay(ROSTER_POLL_MS);
              if (!services()) break;
              await ensureAllPresetSchemas();
              snapshot = await buildCurrentSnapshot();
              if (snapshot.presets.length > 0) break;
            }
            rosterSettled = serviceIdentity(services()?.presets) ?? rosterSettled;
          }
          return snapshot;
        })().then(
          (snapshot) => sendJson(res, 200, snapshot),
          (error) => sendJson(res, 500, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/models",
      handler: (req, res) => {
        if (String(req.method ?? "GET").toUpperCase() !== "GET") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        const llm = context.get<LlmRuntimeLike>("llm");
        if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") {
          sendJson(res, 503, { ok: false, message: "当前 DSH 不提供模型目录，无法列出可选模型。" });
          return;
        }
        void readModelCatalog(llm).then(
          (catalog) => sendJson(res, 200, catalog),
          (error) => sendJson(res, 500, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/suggest-group",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          const live = services();
          if (!live) throw new Error(SERVICE_RELOADING);
          const llm = context.get<LlmRuntimeLike>("llm");
          const defaultModel = context.get<AgentDefaultModelLike>("agentDefaultModel");
          if (!llm || !defaultModel) {
            throw new Error("当前 DSH 没有可用的默认模型服务，无法自动生成");
          }
          const body = asRecord(await readJsonBody(req));
          const presetId = typeof body?.presetId === "string" ? body.presetId.trim() : "";
          if (!presetId) throw new Error("presetId is required");
          const inventory = await live.presets.compositionInventory();
          if (!inventory.some((item) => item.id === presetId)) throw new Error(`unknown preset ${JSON.stringify(presetId)}`);
          await catalog.ensure(presetId);
          const standing = await schemasForPreset(live.presets, live.tools, presetId);
          const schemas = mergeSchemas(catalog.schemasFor(presetId), standing)
            .filter((schema) => (
              schema.name !== DISCOVERY_TOOL_NAME
              && schema.name !== PTC_TRANSPORT_NAME
              && schema.name !== MCP_FIND_TOOL_NAME
            ));
          const selected = selectSuggestionTools(schemas, body?.toolNames);
          const otherGroupNames = normalizeGroupNames(body?.otherGroupNames);
          const timeoutMs = body?.timeoutMs === undefined
            ? undefined
            : validateGenerationTimeout(body.timeoutMs);
          const prompt = normalizeCustomPrompt(body?.prompt);
          if (body?.prompt !== undefined && prompt === undefined) throw new Error("提示词不能为空");
          const resolved = await resolveGenerationSelection(llm, defaultModel, generationChoiceOf(body));
          const suggestion = await generateGroupSuggestion(llm, defaultModel, {
            tools: selected,
            otherGroupNames,
            prompt,
            selection: resolved.selection,
          }, timeoutMs);
          return resolved.notice ? { ...suggestion, modelNotice: resolved.notice } : suggestion;
        })().then(
          (suggestion) => sendJson(res, 200, suggestion),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/auto-group",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          const live = services();
          if (!live) throw new Error(SERVICE_RELOADING);
          const llm = context.get<LlmRuntimeLike>("llm");
          const defaultModel = context.get<AgentDefaultModelLike>("agentDefaultModel");
          const body = asRecord(await readJsonBody(req));
          const presetId = typeof body?.presetId === "string" ? body.presetId.trim() : "";
          if (!presetId) throw new Error("presetId is required");
          const inventory = await live.presets.compositionInventory();
          if (!inventory.some((item) => item.id === presetId)) throw new Error(`unknown preset ${JSON.stringify(presetId)}`);
          await catalog.ensure(presetId);
          const standing = await schemasForPreset(live.presets, live.tools, presetId);
          const schemas = mergeSchemas(catalog.schemasFor(presetId), standing)
            .filter((schema) => (
              schema.name !== DISCOVERY_TOOL_NAME
              && schema.name !== PTC_TRANSPORT_NAME
              && schema.name !== MCP_FIND_TOOL_NAME
            ));
          const selected = selectSuggestionTools(schemas, body?.toolNames);
          const otherGroupNames = normalizeGroupNames(body?.otherGroupNames);
          // Three paths share this route: model grouping (default), the
          // deterministic provider blocks, and the owner-seeded merge. Only the
          // last two may run without a model service.
          const rawMode = typeof body?.mode === "string" ? body.mode.trim() : "";
          if (rawMode !== "" && rawMode !== "model" && rawMode !== "owner" && rawMode !== "owner-merge") {
            throw new Error(`unknown mode ${JSON.stringify(rawMode)}`);
          }
          const mode = rawMode === ""
            ? (body?.groupByOwner === true ? "owner" : "model")
            : rawMode;
          // The provider axis: every candidate carries the plugin entry that
          // declared it, so blocks can be formed without asking the model and
          // the model pass may only merge them.
          // One recovery pass for the whole candidate list: `ownerOf()` per tool
          // would re-check the layer signature once per name.
          const affinity = PromptToolAffinity.shared();
          const guidanceSections = new Map<string, string>();
          for (const schema of selected) {
            if (typeof schema.guidanceSection === "string" && schema.guidanceSection !== "") {
              guidanceSections.set(schema.name, schema.guidanceSection);
            }
          }
          const affinityReport = affinity.report(selected.map((schema) => schema.name), guidanceSections);
          const ownersByTool = new Map<string, string>();
          for (const entry of affinityReport.owners) {
            for (const tool of entry.tools) ownersByTool.set(tool, entry.owner);
          }
          const withOwners = selected.map((schema) => {
            const owner = ownersByTool.get(schema.name);
            return owner === undefined ? schema : { ...schema, owner };
          });
          const coverage = { ...affinityReport.coverage, unowned: affinityReport.unowned };
          if (mode === "owner") {
            // Deterministic default: one group per registering plugin, no model call.
            return { ...autoGroupsByOwner(withOwners, otherGroupNames), mode, coverage };
          }
          const timeoutMs = body?.timeoutMs === undefined
            ? undefined
            : validateGenerationTimeout(body.timeoutMs);
          const prompt = normalizeCustomPrompt(body?.prompt);
          if (body?.prompt !== undefined && prompt === undefined) throw new Error("提示词不能为空");
          if (mode === "owner-merge") {
            // Stage one is always available: without a model the deterministic
            // blocks are returned with a named fallback instead of an error.
            const plan = ownerMergeFallback(withOwners, otherGroupNames);
            const ownerBlockViews = plan.blocks.map((block) => ({
              owner: block.owner,
              label: block.label,
              count: block.tools.length,
            }));
            const fallback = (reason: "no-model" | "model-failed", message?: string) => ({
              ...plan.result,
              mode,
              coverage,
              ownerBlocks: ownerBlockViews,
              fallback: { reason, ...(message === undefined ? {} : { message }) },
            });
            if (!llm || !defaultModel) return fallback("no-model");
            try {
              const merged = await resolveGenerationSelection(llm, defaultModel, generationChoiceOf(body));
              const result = await generateOwnerMerge(llm, defaultModel, {
                blocks: plan.blocks,
                unowned: plan.unowned,
                tools: withOwners,
                otherGroupNames,
                prompt,
                selection: merged.selection,
              }, timeoutMs);
              return {
                ...result,
                mode,
                coverage,
                ownerBlocks: ownerBlockViews,
                ...(merged.notice ? { modelNotice: merged.notice } : {}),
              };
            } catch (error) {
              return fallback("model-failed", errorMessage(error));
            }
          }
          if (!llm || !defaultModel) {
            throw new Error("当前 DSH 没有可用的默认模型服务，无法自动分组");
          }
          const resolved = await resolveGenerationSelection(llm, defaultModel, generationChoiceOf(body));
          const result = await generateAutoGroups(llm, defaultModel, {
            tools: withOwners,
            otherGroupNames,
            prompt,
            selection: resolved.selection,
          }, timeoutMs);
          return resolved.notice
            ? { ...result, mode, modelNotice: resolved.notice, coverage }
            : { ...result, mode, coverage };
        })().then(
          (result) => sendJson(res, 200, result),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/owners",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          const live = services();
          if (!live) throw new Error(SERVICE_RELOADING);
          const body = asRecord(await readJsonBody(req));
          const presetId = typeof body?.presetId === "string" ? body.presetId.trim() : "";
          let schemas: ToolSchemaLike[];
          if (presetId) {
            const inventory = await live.presets.compositionInventory();
            if (!inventory.some((item) => item.id === presetId)) {
              throw new Error(`unknown preset ${JSON.stringify(presetId)}`);
            }
            await catalog.ensure(presetId);
            const standing = await schemasForPreset(live.presets, live.tools, presetId);
            schemas = mergeSchemas(catalog.schemasFor(presetId), standing)
              .filter((schema) => (
                schema.name !== DISCOVERY_TOOL_NAME
                && schema.name !== PTC_TRANSPORT_NAME
                && schema.name !== MCP_FIND_TOOL_NAME
              ));
          } else {
            schemas = readSchemas(live.tools);
          }
          const seen = new Set<string>();
          const names: string[] = [];
          const sections = new Map<string, string>();
          for (const schema of schemas) {
            if (seen.has(schema.name)) continue;
            seen.add(schema.name);
            names.push(schema.name);
            if (typeof schema.guidanceSection === "string" && schema.guidanceSection !== "") {
              sections.set(schema.name, schema.guidanceSection);
            }
          }
          return PromptToolAffinity.shared().report(names, sections);
        })().then(
          (result) => sendJson(res, 200, result),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/repair",
      handler: (_req, res) => {
        sendJson(res, 200, { ...runtime.repairDiagnostics(), presets: presetsSource() !== undefined });
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/notices",
      handler: (req, res) => {
        const method = String(req.method ?? "GET").toUpperCase();
        if (method === "GET") {
          sendJson(res, 200, { notices: notices.list() });
          return;
        }
        if (method !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          const body = asRecord(await readJsonBody(req));
          const ids = Array.isArray(body?.ids)
            ? body.ids.filter((id): id is string => typeof id === "string")
            : [];
          notices.ack(ids);
          sendJson(res, 200, { notices: notices.list() });
        })().catch((error: unknown) => sendJson(res, 400, { ok: false, message: errorMessage(error) }));
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/create-preset",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          if (presetMutation) throw new Error("已有预设正在创建，请稍后重试");
          presetMutation = true;
          try {
            const live = services();
            if (!live) throw new Error(SERVICE_RELOADING);
            const { presets, tools } = live;
            const body = asRecord(await readJsonBody(req));
            const baseId = typeof body?.baseId === "string" ? body.baseId : "";
            const id = typeof body?.id === "string" ? body.id : "";
            const displayName = typeof body?.name === "string" ? body.name.trim() : "";
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 80 || !displayName) throw new Error("预设 ID 必须由小写字母、数字和单个连字符组成，且名称不能为空");
            if (typeof body?.expectedRevision !== "number" || body.expectedRevision !== config.revision) throw new Error("工具配置已更改，请刷新后重试");
            const manager = context.get<{
              installBundle(path: string): Promise<{ application: string; error?: unknown }>;
              listBundles?(): Promise<readonly { name: string; installed?: boolean; enabled?: boolean; rows?: readonly { rowId: string }[] }[]>;
            }>("pluginManager");
            if (!manager) throw new Error("当前 DSH 没有可用的插件管理服务，无法安装新预设");
            const inventory = await presets.compositionInventory();
            const base = inventory.find((item) => item.id === baseId);
            if (!base || base.broken) throw new Error("基础预设不存在或无法加载");
            if (inventory.some((item) => item.id === id)) throw new Error("预设 ID 已存在");
            if (Object.hasOwn(config.get().presets, id)) {
              // An orphaned policy can belong to an old retained Agent or a
              // bundle whose removal only takes effect after restart. Never
              // overwrite it until both sources of live ownership are clear.
              const agents = context.get<AgentRegistryLike>("agents");
              if (!agents || typeof manager.listBundles !== "function") throw new Error("无法检查残留策略对应的会话和插件，请检查后重试");
              if (agents.list().some((agent) => !isToolManagerProbeSession(agent.id) && presets.composedPreset(agent.ctx) === id)) throw new Error("残留策略仍被运行中的会话使用，请先关闭相关会话");
              const bundles = await manager.listBundles();
              if (!Array.isArray(bundles)) throw new Error("无法检查残留策略对应的插件，请检查后重试");
              if (bundles.some((bundle) => (bundle.name === `@local/dsh-preset-${id}` && (bundle.installed || bundle.enabled)) || ((bundle.installed || bundle.enabled) && bundle.rows?.some((row: { rowId: string }) => row.rowId === `preset-${id}`)))) {
                throw new Error("同名预设 bundle 仍存在或等待重启卸载，请先在插件管理中移除并完成重启");
              }
            }
            const names = await visiblePresetToolNames(presets, tools, catalog, baseId);
            if (!names) throw new Error("无法读取基础预设工具目录");
            const policy = normalizeSettings({ presets: { [id]: body?.policy } }).presets[id]!;
            const issues = groupPolicyIssues(policy, names);
            if (issues.emptyGroups.length || issues.disabledMembers.length || issues.duplicateMembers.length) throw new Error("分组必须非空，且不能包含已关闭或重复分组的工具");
            // Persist the policy before publishing the preset, so a new session
            // can never observe it without the user's chosen restrictions.
            const before = config.get();
            await config.replace({ ...before, presets: { ...before.presets, [id]: policy } }, body.expectedRevision);
            runtime.update(config.get());
            const reservedRevision = config.revision;
            const root = join(dirname(config.path), "tool-manager-presets");
            let result;
            try {
              await mkdir(root, { recursive: true, mode: 0o700 });
              const directory = await realpath(root);
              result = await createPreset({ yaml, agentPresets: presets, pluginManager: manager }, { sourceId: baseId, id, name: displayName, directory });
            } catch (error) {
              result = { ok: false as const, error: errorMessage(error), retained: false };
            }
            if (!result.ok) {
              // An uncertain install may already have published the preset: keep
              // its policy rather than accidentally exposing hidden tools.
              if (!result.retained && config.revision === reservedRevision) {
                await config.replace(before, reservedRevision);
                runtime.update(config.get());
              }
              throw new Error(`创建预设失败：${result.error}${result.retained ? `；安装状态可能已改变，策略及 bundle 已保留（${result.directory ?? "路径未知"}），请检查插件管理后刷新` : ""}`);
            }
            await ensureAllPresetSchemas();
            const snapshot = await buildCurrentSnapshot();
            const created = snapshot.presets.find((item) => item.id === id);
            if (!created || created.broken) throw new Error(`bundle 已安装，但新预设尚不可用：${created?.broken ?? "未出现在预设列表"}；策略已保留，请检查插件管理并刷新`);
            return { snapshot };
          } finally {
            presetMutation = false;
          }
        })().then(
          (result) => sendJson(res, 200, result),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/delete-preset",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          if (presetMutation) throw new Error("已有预设操作正在进行，请稍后重试");
          presetMutation = true;
          try {
            const live = services();
            if (!live) throw new Error(SERVICE_RELOADING);
            const { presets } = live;
            const body = asRecord(await readJsonBody(req));
            const id = typeof body?.id === "string" ? body.id : "";
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 80) throw new Error("无效的预设 ID");
            if (typeof body?.expectedRevision !== "number" || body.expectedRevision !== config.revision) throw new Error("工具配置已更改，请刷新后重试");
            const inventory = await presets.compositionInventory();
            const target = inventory.find((item) => item.id === id);
            if (!target || target.isDefault) throw new Error("预设不存在或是默认预设，不能删除");
            const owned = (await ownedPresets()).find((item) => item.id === id);
            if (!owned) throw new Error("无法确认该预设由工具管理插件创建，拒绝删除");
            const agents = context.get<AgentRegistryLike>("agents");
            if (!agents) throw new Error("无法检查正在使用的会话，拒绝删除");
            const inUse = () => agents.list().some((agent) => !isToolManagerProbeSession(agent.id) && presets.composedPreset(agent.ctx) === id);
            if (inUse()) throw new Error("该预设仍被运行中的会话使用，请关闭相关会话后再删除");
            const manager = context.get<{ removeBundle(name: string): Promise<{ application: string; error?: unknown; warnings?: string[] }> }>("pluginManager");
            if (!manager || typeof manager.removeBundle !== "function") throw new Error("当前 DSH 没有可用的插件卸载服务");
            // Move our reusable internal probe away so it does not retain the
            // preset being removed. It is not a user session.
            const fallback = inventory.find((item) => item.isDefault && !item.broken);
            if (fallback) await probe.inspect(fallback.id);
            if (inUse()) throw new Error("该预设正在被会话使用，请关闭相关会话后再删除");
            const result = await manager.removeBundle(owned.packageName);
            if (result.error || (result.application !== "applied" && result.application !== "restart-required")) {
              throw new Error(`卸载 bundle 未完成（${result.application}）：${result.error ? JSON.stringify(result.error) : "请检查插件管理"}；原工具策略已保留`);
            }
            const warnings = [...(result.warnings ?? [])];
            if (result.application === "applied") {
              const remaining = await presets.compositionInventory();
              if (remaining.some((item) => item.id === id)) {
                warnings.push("卸载已应用，但该预设仍存在；工具策略已保留，请检查其他声明。");
              } else if (inUse()) {
                warnings.push("删除期间有会话使用了该预设；工具策略已保留。");
              } else {
                const next = { ...config.get().presets };
                delete next[id];
                try {
                  await config.replace({ ...config.get(), presets: next }, body.expectedRevision);
                  runtime.update(config.get());
                } catch (error) {
                  warnings.push(`bundle 已卸载，但工具策略未清理：${errorMessage(error)}`);
                }
              }
            } else {
              warnings.push("等待重启前保留工具策略，以免影响仍在运行的会话。");
            }
            return { snapshot: await buildCurrentSnapshot(), application: result.application, warnings };
          } finally {
            presetMutation = false;
          }
        })().then(
          (result) => sendJson(res, 200, result),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/save",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          if (presetMutation) throw new Error("预设操作正在进行，请完成后再保存");
          const live = services();
          if (!live) throw new Error(SERVICE_RELOADING);
          const body = asRecord(await readJsonBody(req));
          const expectedRevision = body && typeof body.expectedRevision === "number"
            ? body.expectedRevision
            : undefined;
          // The page's own `generation` key decides that setting: an explicit
          // null follows the default model again, while a page loaded before the
          // setting existed omits it and keeps the stored choice (see policy.ts).
          const baseline = config.get();
          const next = settingsForSave(body?.settings, baseline);
          // An incomplete roster must never erase another preset's saved
          // strategy just because it is absent from this page snapshot.
          const inventory = await live.presets.compositionInventory();
          const listed = new Set(inventory.map((item) => item.id));
          for (const [id, policy] of Object.entries(baseline.presets)) {
            if (!listed.has(id) && !Object.hasOwn(next.presets, id)) next.presets[id] = policy;
          }
          // Save validation must read the same catalog the page rendered. A
          // standing-only read misses every tool a plugin registers into each
          // Agent's own scope — `dsh-schedule` attaches `schedule_*` to every
          // root Agent, `dsh-tool-subagent` injects `subagent` there — so a
          // group built from those tools is rejected as empty although the page
          // lists them and the runtime opens them normally.
          await assertNoEmptyGroups(
            live.presets,
            live.tools,
            next,
            () => defaultPreset.ensure(),
            (presetId) => visiblePresetToolNames(live.presets, live.tools, catalog, presetId),
            baseline,
          );
          if (presetMutation) throw new Error("正在创建预设，请完成后再保存");
          await config.replace(next, expectedRevision);
          runtime.update(config.get());
          // `buildSnapshot` mounts every inspectable preset, so the default must
          // already be composed before it runs (see DefaultPresetMount).
          await defaultPreset.ensure();
          return buildCurrentSnapshot();
        })().then(
          (snapshot) => sendJson(res, 200, snapshot),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    route({
      kind: "exact",
      path: "/tool-manager/api/generation",
      handler: (req, res) => {
        if (String(req.method ?? "POST").toUpperCase() !== "POST") {
          sendJson(res, 405, { ok: false, message: "method not allowed" });
          return;
        }
        void (async () => {
          const live = services();
          if (!live) throw new Error(SERVICE_RELOADING);
          const body = asRecord(await readJsonBody(req));
          // Written on change, so it carries no expectedRevision: it never touches
          // the Preset policies a page may be drafting, and the config store
          // serializes it with the next 「保存」. The runtime only reads policies,
          // so it needs no update here.
          const generation = normalizeGenerationSettings(body?.generation);
          const settings = await config.updateGeneration(generation);
          return { revision: config.revision, generation: settings.generation };
        })().then(
          (result) => sendJson(res, 200, result),
          (error) => sendJson(res, 400, { ok: false, message: errorMessage(error) }),
        );
      },
    });

    return () => {
      for (const dispose of routes.splice(0)) {
        try {
          dispose();
        } catch {
          // A host that already dropped the table must not block the unload.
        }
      }
    };
  });

  context.effect?.(() => async () => {
    compositionWatch.dispose();
    await probe.dispose();
    await runtime.dispose();
    workspaceBinding.dispose();
  }, "dsh-tool-manager runtime");
}

function warn(context: ContextLike, message: string): void {
  context.get<{ warn?(format: unknown, ...rest: unknown[]): void }>("logger")?.warn?.(message);
}

/** Informational sink that still surfaces when the Host logger has no info level. */
function info(context: ContextLike, message: string): void {
  const logger = context.get<{
    info?(format: unknown, ...rest: unknown[]): void;
    warn?(format: unknown, ...rest: unknown[]): void;
  }>("logger");
  (logger?.info ?? logger?.warn)?.(message);
}

/**
 * Every configurable tool name the page can show: standing, live, probe and
 * explicitly labelled recent real-Session observations. Recent names do not
 * establish current availability. Expired and retired-registry data is excluded.
 *
 * Returns `undefined` if the standing composition cannot be read: unchanged
 * saved groups may be kept, but new or modified groups cannot be validated.
 */
export async function visiblePresetToolNames(
  presets: AgentPresetsLike,
  tools: ToolRuntimeLike,
  catalog: Pick<PresetCatalog, "schemasFor" | "ensure">,
  presetId: string,
): Promise<string[] | undefined> {
  await catalog.ensure(presetId).catch(() => undefined);
  const standing = await schemasForPreset(presets, tools, presetId).catch(() => undefined);
  if (!standing) return undefined;
  const names = new Set(standing.map((schema) => schema.name));
  for (const schema of catalog.schemasFor(presetId)) names.add(schema.name);
  return [...names];
}

export async function assertNoEmptyGroups(
  presets: AgentPresetsLike,
  tools: ToolRuntimeLike,
  settings: ToolManagerSettings,
  /** Composes the session default before this call mounts any other preset. */
  composeDefaultFirst?: () => Promise<void>,
  /**
   * Reads configurable names from the same evidence shown by the page. A
   * recent historical name can be saved but is not proof of current access.
   * Callers with a merged catalog must pass it; standing-only reads omit
   * per-Agent registrations. `undefined` permits only unchanged saved groups.
   */
  toolNamesFor?: (presetId: string) => Promise<string[] | undefined> | string[] | undefined,
  baseline?: ToolManagerSettings,
): Promise<void> {
  const inventory = await presets.compositionInventory();
  const inspectable = new Map(inventory.map((item) => [item.id, item]));
  for (const [presetId, policy] of Object.entries(settings.presets)) {
    if (policy.groups.length === 0) continue;
    const composition = inspectable.get(presetId);
    let names: string[] | undefined;
    if (composition && !composition.broken) {
      try {
        await composeDefaultFirst?.();
        names = toolNamesFor
          ? await toolNamesFor(presetId)
          : (await schemasForPreset(presets, tools, presetId)).map((schema) => schema.name);
      } catch {
        names = undefined;
      }
    }
    if (names === undefined) {
      if (policy.groups.some((group) => !isUnchangedUnavailableGroup(policy, baseline?.presets[presetId], group.name))) {
        throw new Error(`Preset ${JSON.stringify(presetId)} tool catalog is unavailable; cannot validate new or modified groups.`);
      }
      // Unchanged groups are already persisted, so keep them without guessing.
      continue;
    }
    // Names explicitly configured still participate in conflicts even when the
    // registry temporarily cannot observe them; never invent them as available.
    const candidates = new Set([...names, ...policy.disabled]);
    for (const group of policy.groups) for (const pattern of group.patterns) if (!pattern.includes("*")) candidates.add(pattern);
    const conflicts = groupPolicyIssues(policy, [...candidates]);
    const issues = groupPolicyIssues(policy, names);
    if (conflicts.disabledMembers.length > 0) {
      const issue = conflicts.disabledMembers[0]!;
      throw new Error(
        `Preset ${JSON.stringify(presetId)} has disabled tool ${JSON.stringify(issue.tool)} inside the patterns of group ${JSON.stringify(issue.groups[0])}. Preset-level disabled tools cannot overlap group patterns; remove the tool from the group or enable it globally.`,
      );
    }
    if (conflicts.duplicateMembers.length > 0) {
      const issue = conflicts.duplicateMembers[0]!;
      throw new Error(
        `Preset ${JSON.stringify(presetId)} assigns tool ${JSON.stringify(issue.tool)} to multiple groups: ${issue.groups.map((name) => JSON.stringify(name)).join(", ")}. Each tool may belong to only one group.`,
      );
    }
    const empty = issues.emptyGroups.filter((name) => {
      const group = policy.groups.find((item) => item.name === name);
      // MCP previously permitted stale default/on-demand groups; preserve that
      // behavior only for existing unchanged groups, never for newly made ones.
      if (!group || names.some((item) => matchesAnyPattern(item, group.patterns))) return true;
      return !isUnchangedUnavailableGroup(policy, baseline?.presets[presetId], name);
    });
    if (empty.length > 0) {
      throw new Error(
        `Preset ${JSON.stringify(presetId)} has empty tool groups: ${empty.map((name) => JSON.stringify(name)).join(", ")}. Each new or modified group must contain at least one available tool.`,
      );
    }
  }
}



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
export async function readModelCatalog(llm: LlmRuntimeLike): Promise<ModelCatalogView> {
  const groups: ModelCatalogGroupView[] = [];
  const failures: ModelCatalogFailureView[] = [];
  let providers: readonly LlmProviderInfoLike[] = [];
  if (typeof llm.listProviders === "function") {
    try {
      providers = llm.listProviders();
    } catch {
      providers = [];
    }
  }
  for (const provider of providers) {
    const name = provider.name || provider.id;
    try {
      const models = await llm.listModels?.(provider.id) ?? [];
      const entries: ModelCatalogEntryView[] = await Promise.all(models.map(async (model) => {
        const reasoning = await reasoningView(llm, provider.id, model.id);
        return {
          id: model.id,
          name: model.name || model.id,
          ...(model.description ? { description: model.description } : {}),
          ...(reasoning ? { reasoning } : {}),
        };
      }));
      if (entries.length > 0) groups.push({ id: provider.id, name, models: entries });
    } catch (error) {
      failures.push({ id: provider.id, name, message: errorMessage(error) });
    }
  }
  return { groups, failures };
}

/** The efforts one exact route accepts, or `undefined` when it declares none. */
async function reasoningView(
  llm: LlmRuntimeLike,
  provider: string,
  model: string,
): Promise<ModelReasoningView | undefined> {
  if (typeof llm.resolveModelInfo !== "function") return undefined;
  let reasoning: LlmModelReasoningInfoLike | undefined;
  try {
    reasoning = (await llm.resolveModelInfo(provider, model))?.reasoning;
  } catch {
    return undefined;
  }
  if (!reasoning || reasoning.efforts.length === 0) return undefined;
  return {
    efforts: reasoning.efforts.map((effort) => ({
      id: effort.id,
      name: effort.name || effort.id,
      ...(effort.description ? { description: effort.description } : {}),
    })),
    ...(reasoning.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
  };
}

function nextEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Answer while DSH holds no instance of a service this plugin reads. */
const SERVICE_RELOADING = "the agent preset registry is reloading; retry in a moment";

/**
 * How long the snapshot endpoint waits for a reloaded registry to finish
 * re-registering its presets before it answers with an empty roster.
 *
 * A Preset node re-registers in its own Fiber, so the roster is filled in a
 * different order than the service instance is published. Presets mount whole
 * plugin trees, so the window is longer than one event-loop turn.
 */
const ROSTER_SETTLE_MS = 1500;
const ROSTER_POLL_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonBody(req: HttpRequest): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : {};
}

function sendJson(res: HttpResponse, status: number, value: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(value));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { TOOL_MANAGER_PROBE_SESSION_ID } from "./types.js";
export { CompositionWatch, isBlankSession } from "./composition-watch.js";
export type { CompositionWatchOptions } from "./composition-watch.js";
export type * from "./types.js";
