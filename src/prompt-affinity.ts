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

import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One plugin fiber, as much as this module needs to know about it. */
interface FiberLike {
  readonly entry?: EntryLike;
  readonly runtime?: { readonly callback?: unknown };
  getEffects?(): readonly EffectLike[];
}

interface EntryLike {
  readonly options?: { readonly name?: unknown; readonly id?: unknown };
  readonly parent?: {
    readonly options?: { readonly name?: unknown; readonly id?: unknown };
    readonly tree?: { readonly ctx?: { readonly baseUrl?: unknown } };
  };
}

interface EffectLike {
  readonly label?: unknown;
}

/** One declaration found in a plugin's callback or module source. */
interface RegistrationEvent {
  readonly kind: "section" | "tool";
  readonly name: string;
  readonly index: number;
}

/** The section registration surface this module observes. */
interface SectionServiceLike {
  section(section: { name: string; [key: string]: unknown }): unknown;
  readonly layers?: {
    readonly global?: { readonly sections?: NamedEntriesLike };
    readonly scoped?: Map<object, { readonly sections?: NamedEntriesLike }>;
  };
}

/** The tool registration surface this module observes. */
interface ToolServiceLike {
  register(definition: { name: string; [key: string]: unknown }, ...rest: unknown[]): unknown;
  include?(registry: unknown, ...rest: unknown[]): unknown;
  getAll?(scope?: unknown): readonly unknown[];
  readonly layers?: {
    readonly global?: { readonly tools?: NamedEntriesLike };
    readonly scoped?: Map<object, { readonly tools?: NamedEntriesLike }>;
  };
}

interface NamedEntriesLike {
  keys(): Iterable<string>;
}

/** One tool list's provider coverage, with the reason a leftover has none. */
export interface ToolOwnershipReport {
  readonly coverage: { readonly owned: number; readonly total: number };
  readonly owners: Array<{ owner: string; tools: string[] }>;
  readonly unowned: Array<{ name: string; reason: string }>;
}

/** Process-wide registration observations. */
interface PromptAffinityStore {
  /** Tool names each plugin fiber registered. */
  readonly toolsByFiber: WeakMap<FiberLike, Set<string>>;
  /** Registering fibers for each tool name (the provider axis, observed live). */
  toolFiberIndex: Map<string, WeakRef<FiberLike>[]>;
  /** Fiber -> provider label, so repeated lookups do not re-walk the entry chain. */
  fiberLabels: WeakMap<FiberLike, string | undefined>;
  /** Registry instances whose `register` this module already observes. */
  wrappedRegistries: WeakSet<object>;
  /** Prototypes whose `include` this module already observes. */
  patchedInclude: WeakSet<object>;
  /** Fibers that registered each prompt-section name; WeakRefs keep unloaded plugins collectable. */
  readonly sectionFibers: Map<string, WeakRef<FiberLike>[]>;
  /** Exact section -> tool names recovered from pre-mounted plugin callbacks. */
  learnedSectionTools: Map<string, Set<string>>;
  /**
   * Tool name -> the provider that declared it, plus how strong that evidence
   * is. A strict declaration outranks a loose literal match, so a comment that
   * merely mentions a tool name can never steal it from its real owner.
   *
   * This is the provider axis: a tool's owner is an attribute, not a container,
   * so it feeds default grouping and display without ever gating membership.
   */
  ownerClaims: Map<string, { owner: string; strength: number }>;
  /** Prototypes already wrapped, so a reload never stacks wrappers. */
  readonly patched: WeakSet<object>;
  /** Entry module source, keyed by baseUrl + package specifier. */
  moduleSources: Map<string, string | undefined>;
  /** Import-graph sources per entry file, joined for one scan pass. */
  moduleGraphs: Map<string, string>;
  /** The live services, kept for lazy recovery after a Preset mounts later. */
  live?: { systemPrompt: unknown; tools: unknown; registry: unknown };
  /** Layer identities represented by the last successful recovery. */
  learnedSectionSignature?: string;
  learnedToolSignature?: string;
}

const STORE_KEY = Symbol.for("dsh-tool-manager.prompt-affinity");

function store(): PromptAffinityStore {
  const holder = globalThis as unknown as Record<symbol, PromptAffinityStore | undefined>;
  let current = holder[STORE_KEY];
  if (current === undefined) {
    current = {
      toolsByFiber: new WeakMap(),
      toolFiberIndex: new Map(),
      fiberLabels: new WeakMap(),
      wrappedRegistries: new WeakSet(),
      patchedInclude: new WeakSet(),
      sectionFibers: new Map(),
      learnedSectionTools: new Map(),
      ownerClaims: new Map(),
      patched: new WeakSet(),
      moduleSources: new Map(),
      moduleGraphs: new Map(),
    };
    holder[STORE_KEY] = current;
  }
  // A plugin reload can find a store created by an older module version.
  current.learnedSectionTools ??= new Map();
  current.ownerClaims ??= new Map();
  current.moduleSources ??= new Map();
  current.moduleGraphs ??= new Map();
  current.toolFiberIndex ??= new Map();
  current.fiberLabels ??= new WeakMap();
  current.wrappedRegistries ??= new WeakSet();
  current.patchedInclude ??= new WeakSet();
  return current;
}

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
export class PromptToolAffinity {
  /** The process-wide instance shared by every plugin reload. */
  static shared(): PromptToolAffinity {
    return SHARED;
  }

  /**
   * The provider clusters recovered from plugin callbacks.
   *
   * Feeds the deterministic default grouping ("one plugin, one group"), the
   * sub-group labels in the settings page, and token attribution. Ordering is
   * insertion order of the recovery pass, so it is stable within one process.
   */
  owners(): Array<{ owner: string; tools: string[] }> {
    this.ensureLearnedForCurrentLayers();
    const state = store();
    const byOwner = new Map<string, Set<string>>();
    const add = (owner: string, tool: string): void => {
      let members = byOwner.get(owner);
      if (members === undefined) {
        members = new Set();
        byOwner.set(owner, members);
      }
      members.add(tool);
    };
    // Live registrations first: exact, and independent of any source parsing.
    for (const [tool, refs] of state.toolFiberIndex) {
      const owner = liveOwnerOf(tool, refs);
      if (owner !== undefined) add(owner, tool);
    }
    for (const [tool, claim] of state.ownerClaims) add(claim.owner, tool);
    return [...byOwner]
      .map(([owner, tools]) => ({ owner, tools: [...tools] }))
      .filter((entry) => entry.tools.length > 0);
  }

  /** The plugin entry that declared one tool, when it could be recovered. */
  ownerOf(toolName: string): string | undefined {
    return this.resolveOwner(toolName).owner;
  }

  /**
   * Resolve one tool's provider together with the layer that decided it.
   *
   * Strongest layer first: the MCP name convention (dynamic names name their
   * own server), the live registration fiber (exact, no parsing), and the
   * structural recovery for registrations that predate this plugin.
   */
  resolveOwner(toolName: string): { owner?: string; reason?: string } {
    this.ensureLearnedForCurrentLayers();
    return resolveToolOwner(toolName);
  }

  /**
   * Coverage report for a tool list: who owns what, and why the rest is unknown.
   *
   * The settings page shows this so an unrecognized tool is always a named
   * leftover with a reason, never a silent omission.
   */
  report(
    toolNames: readonly string[],
    guidanceSections?: ReadonlyMap<string, string>,
  ): ToolOwnershipReport {
    this.ensureLearnedForCurrentLayers();
    const byOwner = new Map<string, string[]>();
    const unowned: Array<{ name: string; reason: string }> = [];
    const pending: Array<{ name: string; reason: string; section?: string }> = [];
    // Owners already known per guidance section: a tool whose name was built
    // from row config names no provider, but its section is the author's own
    // statement that it belongs with the section's other tools.
    const sectionOwners = new Map<string, Set<string>>();
    let owned = 0;
    for (const name of toolNames) {
      const section = guidanceSections?.get(name);
      const resolved = resolveToolOwner(name);
      if (resolved.owner === undefined) {
        pending.push({ name, reason: resolved.reason ?? "unknown", section });
        continue;
      }
      owned += 1;
      const members = byOwner.get(resolved.owner);
      if (members === undefined) byOwner.set(resolved.owner, [name]);
      else members.push(name);
      if (section !== undefined) {
        const owners = sectionOwners.get(section) ?? new Set<string>();
        owners.add(resolved.owner);
        sectionOwners.set(section, owners);
      }
    }
    for (const item of pending) {
      const owners = item.section === undefined ? undefined : sectionOwners.get(item.section);
      const owner = owners !== undefined && owners.size === 1 ? [...owners][0] : undefined;
      if (owner === undefined) {
        unowned.push({ name: item.name, reason: item.reason });
        continue;
      }
      // Keep the answer stable for later lookups and for the other rows.
      rememberEntryTools(owner, [item.name], CLAIM_STRICT);
      owned += 1;
      const members = byOwner.get(owner);
      if (members === undefined) byOwner.set(owner, [item.name]);
      else members.push(item.name);
    }
    return {
      coverage: { owned, total: toolNames.length },
      owners: [...byOwner]
        .map(([owner, tools]) => ({ owner, tools }))
        .sort((left, right) => left.owner.localeCompare(right.owner)),
      unowned: unowned.sort((left, right) => left.name.localeCompare(right.name)),
    };
  }

  /**
   * Start observing section and tool registrations, then recover sections
   * that were already mounted before this plugin loaded.
   *
   * @param systemPrompt - the live `systemPrompt` service, or `undefined`.
   * @param tools - the live global `tools` service, or `undefined`.
   * @param registry - the live Cordis registry, or `undefined`.
   */
  install(systemPrompt: unknown, tools: unknown, registry?: unknown): void {
    const state = store();
    state.live = { systemPrompt, tools, registry };
    state.learnedSectionSignature = undefined;
    state.learnedToolSignature = undefined;
    const sectionProto = prototypeOf(systemPrompt);
    if (sectionProto !== undefined) wrapSection(sectionProto);
    const toolProto = prototypeOf(tools);
    if (toolProto !== undefined) {
      wrapRegister(toolProto);
      wrapInclude(toolProto);
    }
    if (registry !== undefined) this.learnExisting(registry, systemPrompt, tools);
  }

  /**
   * Recover ownership for sections that were registered before `install()`.
   *
   * This is intentionally structural: it uses the live fiber's callback source
   * and effect order, not the prompt section's prose. A section is learned only
   * when both its declaration and its tool definitions are found in the same
   * plugin callback (or in the same entry's module when a helper is involved).
   */
  learnExisting(registry: unknown, systemPrompt: unknown, tools: unknown): void {
    const sectionNames = collectSectionNames(systemPrompt);
    const toolNames = collectToolNames(tools);
    const state = store();
    state.learnedSectionSignature = signatureOf(sectionNames);
    state.learnedToolSignature = signatureOf(toolNames);
    if (sectionNames.length === 0 || toolNames.length === 0) return;

    const groups = groupFibers(registry);
    // Providers whose entry module and callback declared nothing strictly; the
    // loose literal pass runs for them only after every strict claim is known.
    const looseGroups: Array<{ owner: string; entryFile?: string; entrySource?: string }> = [];
    for (const fibers of groups) {
      const declaredSections = new Set<string>();
      const declaredTools = new Set<string>();
      let paired = false;

      for (const fiber of fibers) {
        const source = callbackSource(fiber);
        if (source.length === 0) continue;
        const events = registrationEvents(source, sectionNames, toolNames);
        for (const event of events) {
          if (event.kind === "section") declaredSections.add(event.name);
          else declaredTools.add(event.name);
        }
        const kinds = effectKinds(fiber);
        const pairs = pairEvents(events, kinds);
        if (pairs === undefined) continue;
        paired = true;
        for (const [section, members] of pairs) rememberLearned(section, members);
      }

      // `tool-terminal-panel` registers its section in apply() but its tools in
      // a module-level helper called directly from apply(), so the callback
      // source has no tool declarations. Read the entry's module source in that
      // case; only a single-section module is safe to attribute wholesale.
      const owner = ownerLabelOf(fibers);

      const entry = fibers.map((fiber) => fiber.entry).find((value) => value !== undefined);
      const moduleSource = entry === undefined ? undefined : moduleSourceOf(entry);
      if (moduleSource !== undefined) {
        for (const event of registrationEvents(moduleSource, sectionNames, toolNames)) {
          if (event.kind === "section") declaredSections.add(event.name);
          else declaredTools.add(event.name);
        }
        for (const [section, members] of modulePairs(moduleSource, sectionNames, toolNames)) {
          rememberLearned(section, members);
          paired = true;
        }
      }
      // The provider axis: strict declarations (callback + entry module) claim
      // their tools first, at the highest non-live strength.
      if (owner !== undefined) {
        if (declaredTools.size > 0) rememberEntryTools(owner, declaredTools, CLAIM_STRICT);
        looseGroups.push({
          owner,
          entryFile: entry === undefined ? undefined : entryFileOf(entry),
          entrySource: moduleSource,
        });
      }
      if (!paired && declaredSections.size === 1 && declaredTools.size > 0) {
        rememberLearned([...declaredSections][0]!, [...declaredTools]);
      }
    }

    // Loose pass, after every strict claim: unresolved tools only. Bundled
    // profile plugins declare tools deep inside a single-file bundle (or in
    // `lib/core/*.js` behind a re-exporting entry), so the strict windows above
    // miss them. Comments are stripped first: a doc example that merely lists
    // `'write'` must not make that plugin the tool's owner.
    const unresolved = toolNames.filter((name) => (
      !store().toolFiberIndex.has(name) && !store().ownerClaims.has(name)
    ));
    if (unresolved.length === 0) return;
    for (const group of looseGroups) {
      const sources = group.entrySource === undefined ? [] : [group.entrySource];
      if (group.entryFile !== undefined) sources.push(...moduleGraphSources(group.entryFile));
      const found = new Set<string>();
      for (const source of sources) {
        for (const name of toolLiteralsIn(source, unresolved)) found.add(name);
      }
      if (found.size > 0) rememberEntryTools(group.owner, found, CLAIM_LOOSE);
    }
  }

  /**
   * Recover sections that were mounted after the initial {@link install}, as
   * happens when DSH composes the default Preset after this profile plugin
   * starts. A lookup runs during prompt assembly, at which point the Preset's
   * scoped layers exist; only rerun the scan when the layer names changed.
   */
  private ensureLearnedForCurrentLayers(): void {
    const state = store();
    const live = state.live;
    if (live === undefined) return;
    const sections = collectSectionNames(live.systemPrompt);
    const tools = collectToolNames(live.tools);
    if (signatureOf(sections) === state.learnedSectionSignature && signatureOf(tools) === state.learnedToolSignature) return;
    this.learnExisting(live.registry, live.systemPrompt, live.tools);
  }

  /**
   * The tools registered by the fibers that registered `sectionName`, plus any
   * exact tool family recovered from that section's pre-mounted plugin.
   *
   * @param sectionName - full prompt-section name, e.g. `tool:jobs`.
   * @returns `owned: false` when no registering fiber or tool declaration was
   *   observed, which the caller must treat as "not a tool family" rather than
   *   "empty family".
   */
  lookup(sectionName: string): PromptToolFamily {
    this.ensureLearnedForCurrentLayers();
    const names = new Set(store().learnedSectionTools.get(sectionName) ?? []);
    const refs = store().sectionFibers.get(sectionName);
    let sawLive = false;
    if (refs !== undefined) {
      const live: WeakRef<FiberLike>[] = [];
      for (const ref of refs) {
        const fiber = ref.deref();
        if (fiber === undefined) continue;
        sawLive = true;
        live.push(ref);
        for (const name of store().toolsByFiber.get(fiber) ?? []) names.add(name);
      }
      if (!sawLive) store().sectionFibers.delete(sectionName);
      else if (live.length !== refs.length) store().sectionFibers.set(sectionName, live);
    }
    if (names.size === 0 && !sawLive) return { owned: false, tools: [] };
    return { owned: true, tools: [...names] };
  }
}

const SHARED = new PromptToolAffinity();

/** The object that owns a service instance's methods. */
function prototypeOf(value: unknown): object | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto !== null && typeof proto === "object" ? proto : undefined;
}

/** The plugin fiber a service call is made from, if the context still carries one. */
function fiberOf(serviceInstance: unknown): FiberLike | undefined {
  if (serviceInstance === null || typeof serviceInstance !== "object") return undefined;
  const ctx = (serviceInstance as { ctx?: unknown }).ctx;
  if (ctx === null || typeof ctx !== "object") return undefined;
  const fiber = (ctx as { fiber?: unknown }).fiber;
  return fiber !== null && typeof fiber === "object" ? fiber as FiberLike : undefined;
}

/** The section name of a `section()` argument. */
function sectionNameOf(section: unknown): string | undefined {
  if (section === null || typeof section !== "object") return undefined;
  const name = (section as { name?: unknown }).name;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

/** The tool name of a `register()` argument. */
function toolNameOf(definition: unknown): string | undefined {
  if (definition === null || typeof definition !== "object") return undefined;
  const name = (definition as { name?: unknown }).name;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

/** Replace `proto.section` with an observing wrapper, once. */
function wrapSection(proto: object): void {
  const state = store();
  if (state.patched.has(proto)) return;
  const target = proto as Partial<SectionServiceLike>;
  const original = target.section;
  if (typeof original !== "function") return;
  state.patched.add(proto);
  target.section = function observedSection(this: unknown, section: unknown): unknown {
    const fiber = fiberOf(this);
    const name = sectionNameOf(section);
    const disposer = Reflect.apply(original, this, [section]);
    if (fiber === undefined || name === undefined) return disposer;
    rememberSection(name, fiber);
    return observeDisposal(disposer, () => forgetSection(name, fiber));
  };
}

/** Replace `proto.register` with an observing wrapper, once. */
function wrapRegister(proto: object): void {
  const state = store();
  if (state.patched.has(proto)) return;
  const target = proto as Partial<ToolServiceLike>;
  const original = target.register;
  if (typeof original !== "function") return;
  state.patched.add(proto);
  target.register = function observedRegister(this: unknown, definition: unknown, ...rest: unknown[]): unknown {
    const fiber = fiberOf(this);
    const name = toolNameOf(definition);
    const disposer = Reflect.apply(original, this, [definition, ...rest]);
    if (fiber === undefined || name === undefined) return disposer;
    rememberTool(name, fiber);
    rememberToolFiber(name, fiber);
    return observeDisposal(disposer, () => {
      forgetTool(name, fiber);
      forgetToolFiber(name, fiber);
    });
  };
}

/** Recover all live fibers from Cordis's registry service. */
function groupFibers(registry: unknown): FiberLike[][] {
  const groups = new Map<object, FiberLike[]>();
  const values = (registry as { values?: () => Iterable<unknown> } | undefined)?.values;
  if (typeof values !== "function") return [];
  for (const runtime of values.call(registry)) {
    const fibers = (runtime as { fibers?: Iterable<FiberLike> } | undefined)?.fibers;
    if (fibers === undefined) continue;
    for (const fiber of fibers) {
      if (fiber === null || typeof fiber !== "object") continue;
      const key = fiber.entry ?? fiber;
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [fiber]);
      else group.push(fiber);
    }
  }
  return [...groups.values()];
}

/** Names of every prompt section in the global and scoped prompt layers. */
function collectSectionNames(systemPrompt: unknown): string[] {
  const layers = (systemPrompt as SectionServiceLike | undefined)?.layers;
  const names = new Set<string>();
  addNames(names, layers?.global?.sections);
  if (layers?.scoped !== undefined) {
    for (const layer of layers.scoped.values()) addNames(names, layer.sections);
  }
  return [...names];
}

/** A stable identity for the exact set of names currently in a layer. */
function signatureOf(names: readonly string[]): string {
  return [...names].sort().join("\0");
}

/** Names of every tool in the global and scoped tool layers. */
function collectToolNames(tools: unknown): string[] {
  const service = tools as ToolServiceLike | undefined;
  const names = new Set<string>();
  // 0.2.3: the root registry lists every registered entry through getAll().
  if (typeof service?.getAll === "function") {
    try {
      for (const entry of service.getAll()) {
        const name = toolNameOf(entry);
        if (name !== undefined) names.add(name);
      }
    } catch {
      // Fall through to the legacy layer view.
    }
  }
  addNames(names, service?.layers?.global?.tools);
  if (service?.layers?.scoped !== undefined) {
    for (const layer of service.layers.scoped.values()) addNames(names, layer.tools);
  }
  return [...names];
}

function addNames(target: Set<string>, entries: NamedEntriesLike | undefined): void {
  if (entries === undefined) return;
  for (const name of entries.keys()) target.add(name);
}

/** `Function.prototype.toString` of the fiber's plugin callback. */
function callbackSource(fiber: FiberLike): string {
  const callback = fiber.runtime?.callback;
  if (typeof callback !== "function") return "";
  try {
    return Function.prototype.toString.call(callback);
  } catch {
    return "";
  }
}

/** Section/tool effects in the order the fiber created them. */
function effectKinds(fiber: FiberLike): Array<"section" | "tool"> | undefined {
  if (typeof fiber.getEffects !== "function") return undefined;
  let effects: readonly EffectLike[];
  try {
    effects = fiber.getEffects();
  } catch {
    return undefined;
  }
  const kinds: Array<"section" | "tool"> = [];
  for (const effect of effects) {
    if (effect.label === "systemPrompt.section()") kinds.push("section");
    else if (effect.label === "tools.register()") kinds.push("tool");
  }
  return kinds;
}

/** Declarations of known sections and tools in a source string, in source order. */
function registrationEvents(source: string, sectionNames: readonly string[], toolNames: readonly string[]): RegistrationEvent[] {
  const events: RegistrationEvent[] = [];
  for (const name of sectionNames) {
    const pattern = new RegExp(
      `\\.systemPrompt\\.section\\(\\s*\\{[^{}]{0,400}?\\bname\\s*:\\s*["'\`]${escapeRegExp(name)}["'\`]`,
      "g",
    );
    for (const match of source.matchAll(pattern)) {
      if (match.index !== undefined) events.push({ kind: "section", name, index: match.index });
    }
  }
  for (const name of toolNames) {
    const escaped = escapeRegExp(name);
    const patterns = [
      new RegExp(`defineTool\\(\\s*\\{[^{}]{0,400}?\\bname\\s*:\\s*["'\`]${escaped}["'\`]`, "g"),
      // Direct registration without `defineTool` (third-party plugins do this).
      new RegExp(`\\.register\\(\\s*\\{[^{}]{0,400}?\\bname\\s*:\\s*["'\`]${escaped}["'\`]`, "g"),
    ];
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        if (match.index !== undefined) events.push({ kind: "tool", name, index: match.index });
      }
    }
  }
  return events.sort((left, right) => left.index - right.index);
}

/** Match one source event to each section/tool effect of a fiber. */
function pairEvents(
  events: readonly RegistrationEvent[],
  kinds: readonly ("section" | "tool")[] | undefined,
): Map<string, Set<string>> | undefined {
  if (kinds === undefined || kinds.length === 0 || events.length !== kinds.length) return undefined;
  const pairs = new Map<string, Set<string>>();
  let current: string | undefined;
  for (let index = 0; index < kinds.length; index += 1) {
    const event = events[index]!;
    if (event.kind !== kinds[index]) return undefined;
    if (event.kind === "section") {
      current = event.name;
      if (!pairs.has(current)) pairs.set(current, new Set());
    } else {
      if (current === undefined) return undefined;
      pairs.get(current)!.add(event.name);
    }
  }
  return pairs;
}

/**
 * Pair sections and tools inside a module's function declarations.
 *
 * A plugin can delegate `apply()` to module-level helpers
 * (`applyReadTool`, `registerUserTerminalTools`, ...); those helpers are not
 * Cordis fibers of their own, so their registration order is not available
 * from `getEffects()`. Function-local declaration order is the exact authoring
 * order in that case. A helper with one section and several tools owns all of
 * them; a module with only one section and several tool helpers (the terminal
 * panel shape) owns all module tools.
 */
function modulePairs(
  source: string,
  sectionNames: readonly string[],
  toolNames: readonly string[],
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const moduleSections = new Set<string>();
  const moduleTools = new Set<string>();
  for (const block of functionBodies(source)) {
    const events = registrationEvents(block, sectionNames, toolNames);
    const sections = events.filter((event) => event.kind === "section");
    const tools = events.filter((event) => event.kind === "tool");
    for (const event of sections) moduleSections.add(event.name);
    for (const event of tools) moduleTools.add(event.name);
    if (sections.length === 0 || tools.length === 0) continue;
    if (sections.length === 1) {
      let members = result.get(sections[0]!.name);
      if (members === undefined) {
        members = new Set();
        result.set(sections[0]!.name, members);
      }
      for (const event of tools) members.add(event.name);
      continue;
    }
    // Multiple section/tool declarations in one function: use their source order.
    const pairs = pairEvents(events, events.map((event) => event.kind));
    if (pairs !== undefined) {
      for (const [section, members] of pairs) {
        let existing = result.get(section);
        if (existing === undefined) {
          existing = new Set();
          result.set(section, existing);
        }
        for (const tool of members) existing.add(tool);
      }
    }
  }
  if (result.size === 0 && moduleSections.size === 1 && moduleTools.size > 0) {
    result.set([...moduleSections][0]!, new Set(moduleTools));
  }
  return result;
}

/** Function bodies in a module, with nested braces tracked outside strings. */
function functionBodies(source: string): string[] {
  const bodies: string[] = [];
  const pattern = /function\s+[A-Za-z0-9_$]+\s*\([^)]*\)\s*\{/g;
  for (const match of source.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const start = match.index + match[0].length;
    const end = matchingBrace(source, start);
    if (end !== undefined) bodies.push(source.slice(start, end));
  }
  return bodies;
}

/** Index of the brace closing a block that starts just after `{`. */
function matchingBrace(source: string, start: number): number | undefined {
  let depth = 1;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote !== undefined) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

/** The entry's filesystem base directory, when the base URL names a directory. */
function baseDirectoryOf(baseUrl: unknown): string | undefined {
  if (baseUrl === undefined) return undefined;
  const raw = String(baseUrl);
  if (/^file:/i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      return undefined;
    }
  }
  return raw;
}

/** The resolved module file of a plugin entry, when it can be resolved. */
function entryFileOf(entry: EntryLike): string | undefined {
  const name = entry.options?.name;
  const baseUrl = entry.parent?.tree?.ctx?.baseUrl;
  if (typeof name !== "string" || name.startsWith("cordis:") || baseUrl === undefined) return undefined;
  const base = baseDirectoryOf(baseUrl);
  if (base === undefined) return undefined;
  try {
    return createRequire(requesterPath(String(baseUrl))).resolve(name);
  } catch {
    // A package can declare an `exports` map that leaves the root unresolved.
  }
  try {
    const packageDir = join(base, "node_modules", name);
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { main?: unknown };
    const main = typeof manifest.main === "string" && manifest.main.length > 0 ? manifest.main : "index.js";
    return join(packageDir, main);
  } catch {
    return undefined;
  }
}

/** Read the entry's module source when the callback delegates to a module helper. */
function moduleSourceOf(entry: EntryLike): string | undefined {
  const name = entry.options?.name;
  const baseUrl = entry.parent?.tree?.ctx?.baseUrl;
  const key = `${String(baseUrl)}\0${String(name)}`;
  const state = store();
  if (state.moduleSources.has(key)) return state.moduleSources.get(key);
  const file = entryFileOf(entry);
  let source: string | undefined;
  if (file !== undefined) {
    try {
      source = statSync(file).size > MAX_GRAPH_BYTES ? undefined : readFileSync(file, "utf8");
    } catch {
      source = undefined;
    }
  }
  state.moduleSources.set(key, source);
  return source;
}

/** Relative import/export/require specifiers in one module. */
function relativeSpecifiers(source: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /(?:\bfrom|\bimport)\s*\(?\s*["'](\.[^"']+)["']/g,
    /require\(\s*["'](\.[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) specs.add(match[1]);
    }
  }
  return [...specs];
}

/** Resolve one relative specifier against the module that named it. */
function resolveRelative(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, join(base, "index.js"), join(base, "index.mjs")];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/** Files and bytes one ownership scan may read per plugin. */
const MAX_GRAPH_FILES = 60;
// Bundled profile plugins are single files around half a megabyte.
const MAX_GRAPH_BYTES = 2 * 1024 * 1024;
// Total read budget per plugin, so a package of huge bundles stays bounded.
const MAX_GRAPH_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_GRAPH_DEPTH = 3;

/**
 * Tool names that appear as quoted literals anywhere in one source.
 *
 * The provider axis only needs "this package names this tool"; the strict
 * declaration patterns stay for section pairing, which must not guess.
 */
function toolLiteralsIn(source: string, toolNames: readonly string[]): string[] {
  const candidates = toolNames.filter((name) => name.length >= 3);
  if (candidates.length === 0) return [];
  const alternation = candidates.map(escapeRegExp).join("|");
  const pattern = new RegExp(`["'\`](${alternation})["'\`]`, "g");
  const found = new Set<string>();
  for (const match of stripComments(source).matchAll(pattern)) {
    if (match[1] !== undefined) found.add(match[1]);
  }
  return [...found];
}

/** Drop line and block comments while leaving string contents intact. */
function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let quote: string | undefined;
  while (index < source.length) {
    const character = source[index]!;
    if (quote !== undefined) {
      out += character;
      if (character === "\\") {
        out += source[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (character === quote) quote = undefined;
      index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
    }
    out += character;
    index += 1;
  }
  return out;
}

/**
 * Sources reachable from one entry module through relative imports.
 *
 * A plugin usually keeps `apply()` in its entry and its tools a few modules
 * down (`lib/index.js` → `lib/core/apply.js` → `lib/core/tools.js`). Reading only
 * the entry module finds no declarations at all, which is why whole plugins
 * stayed unknown; the export line names no tool.
 */
function moduleGraphSources(entryFile: string): string[] {
  const state = store();
  const cached = state.moduleGraphs.get(entryFile);
  if (cached !== undefined) return [cached];
  const sources: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let frontier: string[] = [entryFile];
  for (let depth = 0; depth <= MAX_GRAPH_DEPTH && frontier.length > 0 && sources.length < MAX_GRAPH_FILES; depth += 1) {
    const next: string[] = [];
    for (const file of frontier) {
      if (seen.has(file) || sources.length >= MAX_GRAPH_FILES) continue;
      seen.add(file);
      let source: string;
      try {
        const size = statSync(file).size;
        if (size > MAX_GRAPH_BYTES || bytes + size > MAX_GRAPH_TOTAL_BYTES) continue;
        bytes += size;
        source = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      sources.push(source);
      for (const specifier of relativeSpecifiers(source)) {
        const resolved = resolveRelative(file, specifier);
        if (resolved !== undefined && !seen.has(resolved)) next.push(resolved);
      }
    }
    frontier = next;
  }
  const joined = sources.join("\n");
  state.moduleGraphs.set(entryFile, joined);
  return sources;
}

/** A file-like anchor for `createRequire`, including directory base URLs. */
function requesterPath(base: string): string {
  if (/^file:/i.test(base)) {
    try {
      return new URL("__dsh_tool_manager__.js", base).href;
    } catch {
      return base;
    }
  }
  if (/[\\/]$/.test(base)) return `${base}__dsh_tool_manager__.js`;
  return base;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The plugin entry name shared by one fiber group, when it has one. */
function ownerLabelOf(fibers: readonly FiberLike[]): string | undefined {
  // Same label chain as live attribution (`name` -> `id` -> ancestor entry), so
  // a structurally recovered owner and a live one name the same provider.
  for (const fiber of fibers) {
    const label = labelOfFiber(fiber);
    if (label !== undefined) return label;
  }
  return undefined;
}

/** A tool declared through `defineTool({`/`register({` or the entry module. */
const CLAIM_STRICT = 2;
/** A tool whose name appears as a quoted literal somewhere in the plugin. */
const CLAIM_LOOSE = 1;

/**
 * Claim tools for one provider, keeping the strongest evidence.
 *
 * Claims are per tool, not per owner: two plugins can name the same tool, and
 * the strict declarer must win over a loose literal no matter which group was
 * scanned first.
 */
function rememberEntryTools(owner: string, tools: Iterable<string>, strength: number): void {
  const state = store();
  for (const tool of tools) {
    if (tool.length === 0) continue;
    const current = state.ownerClaims.get(tool);
    if (current === undefined || strength > current.strength) {
      state.ownerClaims.set(tool, { owner, strength });
    }
  }
}

/** Record an exact set of members recovered from a pre-mounted plugin. */
function rememberLearned(sectionName: string, tools: Iterable<string>): void {
  if (!sectionName.startsWith("tool:")) return;
  const state = store();
  let members = state.learnedSectionTools.get(sectionName);
  if (members === undefined) {
    members = new Set();
    state.learnedSectionTools.set(sectionName, members);
  }
  for (const tool of tools) if (tool.length > 0) members.add(tool);
}

/** Keep a section's registering fiber without holding a dead plugin alive. */
function rememberSection(name: string, fiber: FiberLike): void {
  const refs = store().sectionFibers.get(name) ?? [];
  const kept = refs.filter((ref) => {
    const current = ref.deref();
    return current !== undefined && current !== fiber;
  });
  kept.push(new WeakRef(fiber));
  store().sectionFibers.set(name, kept);
}

/** Drop one fiber from a section's owners, leaving any other scope's mount. */
function forgetSection(name: string, fiber: FiberLike): void {
  const refs = store().sectionFibers.get(name);
  if (refs === undefined) return;
  const kept = refs.filter((ref) => {
    const current = ref.deref();
    return current !== undefined && current !== fiber;
  });
  if (kept.length === 0) store().sectionFibers.delete(name);
  else store().sectionFibers.set(name, kept);
}

/** Record one tool under its registering fiber. */
function rememberTool(name: string, fiber: FiberLike): void {
  const state = store();
  let names = state.toolsByFiber.get(fiber);
  if (names === undefined) {
    names = new Set();
    state.toolsByFiber.set(fiber, names);
  }
  names.add(name);
}

/** The MCP convention: dynamic tool names carry their own server. */
const MCP_RESOURCE_TOOL_NAMES = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function ownerFromNameConvention(toolName: string): string | undefined {
  if (MCP_RESOURCE_TOOL_NAMES.includes(toolName)) return "mcp-resources";
  const match = /^mcp__(.+?)__./.exec(toolName);
  return match === null ? undefined : `mcp:${match[1]}`;
}

/** Resolve one tool from the layers, without re-running recovery. */
function resolveToolOwner(toolName: string): { owner?: string; reason?: string } {
  if (typeof toolName !== "string" || toolName === "") return { reason: "unnamed" };
  const conventional = ownerFromNameConvention(toolName);
  if (conventional !== undefined) return { owner: conventional };
  const state = store();
  const refs = state.toolFiberIndex.get(toolName);
  const live = refs === undefined ? undefined : liveOwnerOf(toolName, refs);
  if (live !== undefined) return { owner: live };
  const claim = state.ownerClaims.get(toolName);
  if (claim !== undefined) return { owner: claim.owner };
  return { reason: refs === undefined ? "no-registration" : "anonymous-fiber" };
}

/** Resolve the provider label from a tool's registering fibers, pruning dead refs. */
function liveOwnerOf(toolName: string, refs: readonly WeakRef<FiberLike>[]): string | undefined {
  const state = store();
  const kept: WeakRef<FiberLike>[] = [];
  let label: string | undefined;
  for (const ref of refs) {
    const fiber = ref.deref();
    if (fiber === undefined) continue;
    kept.push(ref);
    label ??= labelOfFiber(fiber);
  }
  if (kept.length === 0) state.toolFiberIndex.delete(toolName);
  else state.toolFiberIndex.set(toolName, kept);
  return label;
}

/** The provider label of one fiber: its entry name, its entry id, or an ancestor's. */
function labelOfFiber(fiber: FiberLike): string | undefined {
  const state = store();
  if (state.fiberLabels.has(fiber)) return state.fiberLabels.get(fiber);
  let label: string | undefined;
  let entry: EntryLike | undefined = fiber.entry;
  for (let depth = 0; entry !== undefined && depth < 4; depth += 1) {
    const name = entry.options?.name;
    if (typeof name === "string" && name.length > 0) {
      label = name;
      break;
    }
    const id = entry.options?.id;
    if (typeof id === "string" && id.length > 0) {
      label = id;
      break;
    }
    entry = entry.parent as EntryLike | undefined;
  }
  state.fiberLabels.set(fiber, label);
  return label;
}

/** Record one tool under its registering fiber. */
function rememberToolFiber(name: string, fiber: FiberLike): void {
  const state = store();
  const refs = state.toolFiberIndex.get(name) ?? [];
  const kept = refs.filter((ref) => {
    const current = ref.deref();
    return current !== undefined && current !== fiber;
  });
  kept.push(new WeakRef(fiber));
  state.toolFiberIndex.set(name, kept);
}

/** Drop one tool from its registering fiber. */
function forgetToolFiber(name: string, fiber: FiberLike): void {
  const refs = store().toolFiberIndex.get(name);
  if (refs === undefined) return;
  const kept = refs.filter((ref) => {
    const current = ref.deref();
    return current !== undefined && current !== fiber;
  });
  if (kept.length === 0) store().toolFiberIndex.delete(name);
  else store().toolFiberIndex.set(name, kept);
}

/**
 * Observe `tools.include()`: a provider can hand a whole registry to `ctx.tools`
 * (the 0.2.3 `AgentToolRegistry` shape) and register its tools on that registry
 * instead of on the service, so the service wrapper alone would never see them.
 */
function wrapInclude(proto: object): void {
  const state = store();
  if (state.patchedInclude.has(proto)) return;
  const target = proto as Partial<ToolServiceLike>;
  const original = target.include;
  if (typeof original !== "function") return;
  state.patchedInclude.add(proto);
  target.include = function observedInclude(this: unknown, registry: unknown, ...rest: unknown[]): unknown {
    const fiber = fiberOf(this);
    const result = Reflect.apply(original, this, [registry, ...rest]);
    if (fiber !== undefined) observeIncludedRegistry(registry, fiber);
    return result;
  };
}

/** Attribute a registry's later `register()` calls to the fiber that included it. */
function observeIncludedRegistry(registry: unknown, fiber: FiberLike): void {
  if (registry === null || typeof registry !== "object") return;
  const state = store();
  if (state.wrappedRegistries.has(registry)) return;
  const target = registry as { register?: unknown };
  const original = target.register;
  if (typeof original !== "function") return;
  state.wrappedRegistries.add(registry);
  target.register = function observedRegistryRegister(this: unknown, definition: unknown, ...rest: unknown[]): unknown {
    const caller = fiberOf(this) ?? fiber;
    const name = toolNameOf(definition);
    const disposer = Reflect.apply(original, this, [definition, ...rest]);
    if (name === undefined) return disposer;
    rememberToolFiber(name, caller);
    return observeDisposal(disposer, () => forgetToolFiber(name, caller));
  };
}

/** Drop one tool from its registering fiber. */
function forgetTool(name: string, fiber: FiberLike): void {
  const names = store().toolsByFiber.get(fiber);
  if (names === undefined) return;
  names.delete(name);
  if (names.size === 0) store().toolsByFiber.delete(fiber);
}

/** Run `callback` when a disposer is called, preserving the disposer's return. */
function observeDisposal(disposer: unknown, callback: () => void): unknown {
  if (typeof disposer !== "function") return disposer;
  return function observedDisposal(this: unknown, ...args: unknown[]): unknown {
    const result = Reflect.apply(disposer, this, args);
    callback();
    return result;
  };
}

/**
 * Clear the process-wide store. Intended for tests that need a clean process.
 */
export function resetPromptAffinity(): void {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  delete holder[STORE_KEY];
}
