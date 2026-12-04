import {
  DISCOVERY_TOOL_NAME,
  MCP_FIND_TOOL_NAME,
  PTC_TRANSPORT_NAME,
  type GenerationSettings,
  type GroupLoading,
  type PresetOrphans,
  type PresetToolPolicy,
  type ResolvedGroupView,
  type ResolvedSubGroupView,
  type ToolGroupPolicy,
  type ToolLoadingOverride,
  type ToolSubGroupPolicy,
  type ToolListGroupView,
  type ToolManagerSettings,
} from "./types.js";

export const EMPTY_PRESET_POLICY: PresetToolPolicy = Object.freeze({
  disabled: [],
  groups: [],
});

export function normalizeSettings(value: unknown): ToolManagerSettings {
  const record = asRecord(value);
  const inputPresets = asRecord(record?.presets);
  const presets: ToolManagerSettings["presets"] = {};

  for (const [presetId, rawPolicy] of Object.entries(inputPresets ?? {})) {
    if (!presetId.trim()) continue;
    presets[presetId] = normalizePresetPolicy(rawPolicy);
  }

  const generation = normalizeGenerationSettings(record?.generation);
  return {
    presets,
    ...(generation === undefined ? {} : { generation }),
  };
}

/**
 * The settings one save writes.
 *
 * A page loaded before the generation setting existed sends only `presets`,
 * and its missing key means "not edited" rather than "clear it": the stored
 * choice is carried over. The current page always sends the key, using an
 * explicit `null` to follow the default model again.
 * @param value - the request's `settings` payload.
 * @param current - what the config store holds right now.
 * @returns the complete settings to persist.
 */
export function settingsForSave(value: unknown, current: ToolManagerSettings): ToolManagerSettings {
  const record = asRecord(value);
  const next = normalizeSettings(record);
  if (!record || !Object.prototype.hasOwnProperty.call(record, "generation")) {
    const stored = current.generation;
    if (stored) next.generation = { ...stored };
  }
  return next;
}

/**
 * The shared AI generation model, or `undefined` to let the plugin choose.
 *
 * A complete route (`provider` + `model`) pins both. Without one, only the
 * reasoning effort survives: the plugin keeps running whatever the deployment
 * default model is and just overrides how hard it thinks, which is exactly what
 * picking a level in the page's model row does before a model is chosen.
 */
export function normalizeGenerationSettings(value: unknown): GenerationSettings | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const reasoningEffort = typeof record.reasoningEffort === "string" ? record.reasoningEffort.trim() : "";
  if (provider && model) {
    return {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  return reasoningEffort ? { reasoningEffort } : undefined;
}

export function normalizePresetPolicy(value: unknown): PresetToolPolicy {
  const record = asRecord(value);
  const disabled = uniqueStrings(record?.disabled);
  const groups: ToolGroupPolicy[] = [];
  const seen = new Set<string>();

  for (const value of Array.isArray(record?.groups) ? record.groups : []) {
    const group = asRecord(value);
    const name = groupNameOf(group);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    const description = groupDescriptionOf(group);
    const patterns = uniqueStrings(group?.patterns);
    const loading = groupLoadingOf(group?.loading);
    const subGroups = normalizeSubGroups(group?.subGroups, patterns);
    const overrides = normalizeOverrides(group?.overrides, patterns, subGroups);
    const offMatches = overrides
      .filter((entry) => entry.loading === "off" && !entry.match.includes("*"))
      .map((entry) => entry.match);
    const groupDisabled = [...new Set([
      ...uniqueStrings(group?.disabled).filter((tool) => matchesAnyPattern(tool, patterns)),
      ...offMatches,
    ])];
    const keptOverrides = overrides.filter((entry) => entry.loading !== "off");
    groups.push({
      name,
      ...(description ? { description } : {}),
      patterns,
      ...(loading === undefined ? {} : { loading }),
      ...(groupDisabled.length === 0 ? {} : { disabled: groupDisabled }),
      ...(subGroups.length === 0 ? {} : { subGroups }),
      ...(keptOverrides.length === 0 ? {} : { overrides: keptOverrides }),
    });
  }

  const mode = record?.mode === "mcp" ? "mcp" as const : undefined;
  const keepAfterCompaction = keepCountOf(record?.keepAfterCompaction);
  return {
    disabled,
    groups,
    ...(mode === undefined ? {} : { mode }),
    ...(keepAfterCompaction === undefined ? {} : { keepAfterCompaction }),
  };
}

/**
 * A whole, non-negative count of groups, or `undefined` when the value cannot
 * express one. `0` is meaningful ("keep none"), so only absence and invalid
 * values fall back to the unlimited default.
 */
function keepCountOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

/**
 * Read one group's loading mode. Missing and `ondemand` both mean the default,
 * so the field is omitted when the value is not worth persisting.
 */
function groupLoadingOf(value: unknown): GroupLoading | undefined {
  return value === "always" || value === "off" ? value : undefined;
}

/** Whether this preset loads tools MCP-style instead of by on-demand groups. */
export function isMcpMode(policy: PresetToolPolicy): boolean {
  return policy.mode === "mcp";
}

export function policyFor(
  settings: ToolManagerSettings,
  presetId: string | undefined,
): PresetToolPolicy {
  if (!presetId) return EMPTY_PRESET_POLICY;
  return settings.presets[presetId] ?? EMPTY_PRESET_POLICY;
}

export function resolveGroups(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): ResolvedGroupView[] {
  return policy.groups.map((group) => {
    const tools = toolNames.filter((name) => isGroupableTool(name) && matchesAnyPattern(name, group.patterns));
    const subGroups: ResolvedSubGroupView[] = (group.subGroups ?? []).map((sub) => ({
      ...(sub.owner === undefined ? {} : { owner: sub.owner }),
      name: sub.name,
      patterns: [...sub.patterns],
      tools: tools.filter((name) => matchesAnyPattern(name, sub.patterns)),
      loading: sub.loading ?? "ondemand",
    }));
    const overrides = (group.overrides ?? []).map((entry) => ({ ...entry }));
    return {
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      patterns: [...group.patterns],
      loading: group.loading ?? "ondemand",
      disabled: Array.isArray(group.disabled) ? [...group.disabled] : [],
      tools,
      ...(subGroups.length === 0 ? {} : { subGroups }),
      ...(overrides.length === 0 ? {} : { overrides }),
    };
  });
}

export interface GroupConflict {
  tool: string;
  groups: string[];
}

export interface GroupPolicyIssues {
  emptyGroups: string[];
  disabledMembers: GroupConflict[];
  duplicateMembers: GroupConflict[];
}

/**
 * Groups whose members survive the preset-level and group-level disables,
 * in policy order. A tool belongs to the first group that matches it; this is
 * how overlapping wildcards stay deterministic, and how a group in `always`
 * mode still owns its tools for the purpose of duplicate detection.
 */
export function resolveActiveGroups(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): ResolvedGroupView[] {
  const disabled = new Set(policy.disabled);
  const claimed = new Set<string>();
  const active: ResolvedGroupView[] = [];
  for (const group of resolveGroups(policy, toolNames)) {
    const groupDisabled = new Set(group.disabled);
    const tools = group.tools.filter((name) => (
      !disabled.has(name) && !groupDisabled.has(name) && !claimed.has(name)
    ));
    // Claim every matched name, even one disabled by this group: first-match
    // ownership must not let a later group resurrect a group-disabled tool.
    for (const name of group.tools) claimed.add(name);
    if (tools.length === 0) continue;
    active.push({
      ...group,
      tools,
      ...(group.subGroups === undefined ? {} : {
        subGroups: group.subGroups
          .map((sub) => ({ ...sub, tools: sub.tools.filter((name) => tools.includes(name)) }))
          .filter((sub) => sub.tools.length > 0),
      }),
    });
  }
  return active;
}

/** Groups that still need `tool_list` / `tool_find`; `always` and `off` do not. */
export function resolveOnDemandGroups(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): ResolvedGroupView[] {
  return resolveActiveGroups(policy, toolNames).filter((group) => {
    if (group.loading === "off") return false;
    if (group.loading === "ondemand") return true;
    // An "always" group can still hold an on-demand sub-group.
    return (group.subGroups ?? []).some((sub) => sub.loading === "ondemand");
  });
}

/**
 * Groups or sub-groups that would cost more to open than they save.
 *
 * Opening costs a round trip plus a catalog line; hiding one member saves one
 * schema per request. Below two members the trade is negative, so the settings
 * page can suggest merging or dissolving it.
 */
export function singletonGroups(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): string[] {
  const out: string[] = [];
  for (const group of resolveActiveGroups(policy, toolNames)) {
    if (group.loading === "off") continue;
    const groupDisabled = new Set(group.disabled);
    const enabled = group.tools.filter((name) => !groupDisabled.has(name));
    if (enabled.length === 1) out.push(group.name);
    for (const sub of group.subGroups ?? []) {
      if (sub.loading === "off") continue;
      const members = sub.tools.filter((name) => !groupDisabled.has(name));
      if (members.length === 1) out.push(`${group.name} / ${sub.name}`);
    }
  }
  return out;
}

export function groupPolicyIssues(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): GroupPolicyIssues {
  const disabled = new Set(policy.disabled);
  const owners = new Map<string, string[]>();
  const emptyGroups: string[] = [];
  const disabledMembers: GroupConflict[] = [];
  for (const group of resolveGroups(policy, toolNames)) {
    const groupDisabled = new Set(group.disabled);
    const enabled = group.tools.filter((name) => !disabled.has(name) && !groupDisabled.has(name));
    if (enabled.length === 0) emptyGroups.push(group.name);
    for (const name of group.tools) {
      // A preset-level disabled name inside a group's patterns is invalid:
      // membership has one owner for its disabled state, not two.
      if (disabled.has(name)) disabledMembers.push({ tool: name, groups: [group.name] });
      const groups = owners.get(name) ?? [];
      groups.push(group.name);
      owners.set(name, groups);
    }
  }
  const duplicateMembers = [...owners]
    .filter(([, groups]) => groups.length > 1)
    .map(([tool, groups]) => ({ tool, groups }));
  return { emptyGroups, disabledMembers, duplicateMembers };
}

/** Only an unchanged persisted group with configured patterns may survive an empty live catalog. */
export function isUnchangedUnavailableGroup(
  policy: PresetToolPolicy,
  baseline: PresetToolPolicy | undefined,
  name: string,
): boolean {
  const next = policy.groups.find((group) => group.name === name);
  const previous = baseline?.groups.find((group) => group.name === name);
  if (!next || !previous || next.patterns.length === 0) return false;
  const signature = (group: ToolGroupPolicy) => JSON.stringify({
    name: group.name, description: group.description ?? "",
    patterns: [...new Set(group.patterns)].sort(),
    loading: group.loading ?? "ondemand", disabled: [...new Set(group.disabled ?? [])].sort(),
  });
  if (signature(next) !== signature(previous)) return false;
  const relevant = (disabled: readonly string[]) => disabled.filter((item) => matchesAnyPattern(item, next.patterns)).sort();
  return JSON.stringify(relevant(policy.disabled)) === JSON.stringify(relevant(baseline!.disabled));
}

export function hiddenTools(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): Set<string> {
  const hidden = new Set<string>();
  const owners = groupOwners(policy, toolNames);
  for (const name of toolNames) {
    if (policy.disabled.includes(name)) {
      hidden.add(name);
      continue;
    }
    const owner = owners.get(name);
    if (owner === undefined) continue;
    if ((owner.disabled ?? []).includes(name)) {
      hidden.add(name);
      continue;
    }
    if (memberLoading(owner, name) !== "always") hidden.add(name);
  }
  return hidden;
}

/** First-match group ownership across every group, including `always` and `off`. */
function groupOwners(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): Map<string, ToolGroupPolicy> {
  const owners = new Map<string, ToolGroupPolicy>();
  for (const group of policy.groups) {
    for (const name of toolNames) {
      if (owners.has(name) || !isGroupableTool(name)) continue;
      if (matchesAnyPattern(name, group.patterns)) owners.set(name, group);
    }
  }
  return owners;
}

/**
 * Names `tools.restrict({ deny })` may legally receive for the current
 * inherited baseline: grouped tools that are not currently exposed, plus
 * every explicit disable. The PTC transport is never denied. `tool_list` is
 * registered globally so PTC's SDK can bind it. Presets with no active
 * on-demand groups hide it here so restrict() can deny the inherited name.
 */
export function denyNames(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
  exposures: ReadonlySet<string>,
): string[] {
  if (isMcpMode(policy)) return mcpDenyNames(policy, toolNames, exposures);
  const groups = resolveOnDemandGroups(policy, toolNames);
  const owners = groupOwners(policy, toolNames);
  const open = new Set([...exposures].map((name) => name.toLowerCase()));
  const hidden = new Set<string>();

  for (const name of toolNames) {
    if (policy.disabled.includes(name)) {
      hidden.add(name);
      continue;
    }
    const owner = owners.get(name);
    if (owner === undefined) continue;
    if ((owner.disabled ?? []).includes(name)) {
      hidden.add(name);
      continue;
    }
    // Fine-grained loading: member override > sub-group > group.
    const level = memberLoading(owner, name);
    if (level === "off") {
      hidden.add(name);
      continue;
    }
    if (level === "always") continue;
    if (open.has(groupOpenKey(owner.name))) continue;
    const sub = subGroupFor(owner, name);
    if (sub !== undefined && open.has(subGroupOpenKey(owner.name, sub.name))) continue;
    hidden.add(name);
  }

  hidden.delete(PTC_TRANSPORT_NAME);
  if (groups.length > 0) hidden.delete(DISCOVERY_TOOL_NAME);
  else if (toolNames.includes(DISCOVERY_TOOL_NAME)) hidden.add(DISCOVERY_TOOL_NAME);
  // `tool_find` is registered globally as soon as ANY preset runs mcp mode. A
  // groups-mode preset must never see it: the finder belongs to mcp mode.
  if (toolNames.includes(MCP_FIND_TOOL_NAME)) hidden.add(MCP_FIND_TOOL_NAME);
  return toolNames.filter((name) => hidden.has(name));
}

function mcpDenyNames(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
  exposures: ReadonlySet<string>,
): string[] {
  const disabled = new Set(policy.disabled);
  const owners = groupOwners(policy, toolNames);
  const open = new Set([...exposures].map((name) => name.toLowerCase()));
  const hidden: string[] = [];
  for (const name of toolNames) {
    if (name === PTC_TRANSPORT_NAME) continue;
    // DSH 0.2.3 removed the "declared but not callable" split: an undeclared
    // tool fails as UNKNOWN_TOOL, so mcp mode must hide group members here and
    // let `tool_find` re-declare the ones the model asks for.
    if (disabled.has(name) || name === DISCOVERY_TOOL_NAME) {
      hidden.push(name);
      continue;
    }
    const owner = owners.get(name);
    if (owner === undefined) continue;
    if ((owner.disabled ?? []).includes(name)) {
      hidden.push(name);
      continue;
    }
    // mcp mode opens one tool at a time, so `always` members stay declared and
    // everything else follows the per-tool exposure set.
    const level = memberLoading(owner, name);
    if (level === "off") {
      hidden.push(name);
      continue;
    }
    if (level === "always") continue;
    if (!open.has(name.toLowerCase())) hidden.push(name);
  }
  return hidden;
}

/**
 * Tools hidden behind their group in mcp mode.
 *
 * A grouped tool is not declared at all: the model sees the group in the
 * catalog and reads every member's schema with `tool_find({ group })`. The
 * registration itself is untouched, so the tool stays directly callable.
 * Only `ondemand` groups participate; `always` groups are declared normally,
 * and `off` groups are removed from the callable set by {@link mcpDenyNames}.
 */
export function mcpGroupedNames(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): string[] {
  if (!isMcpMode(policy)) return [];
  const grouped: string[] = [];
  for (const group of resolveOnDemandGroups(policy, toolNames)) {
    for (const name of group.tools) grouped.push(name);
  }
  return grouped;
}

/** The on-demand groups an mcp-mode preset exposes in its catalog. */
export function mcpGroups(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): ResolvedGroupView[] {
  if (!isMcpMode(policy)) return [];
  return resolveOnDemandGroups(policy, toolNames);
}

/** First group whose patterns claim one tool. */
export function groupForTool(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
  toolName: string,
): ResolvedGroupView | undefined {
  return resolveGroups(policy, toolNames).find((group) => group.tools.includes(toolName));
}

export function emptyGroupNames(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): string[] {
  return groupPolicyIssues(policy, toolNames).emptyGroups;
}

export function policyOrphans(
  policy: PresetToolPolicy,
  toolNames: readonly string[],
): PresetOrphans {
  const present = new Set(toolNames);
  return {
    disabled: policy.disabled.filter((name) => !present.has(name)),
    emptyGroups: emptyGroupNames(policy, toolNames),
  };
}

export function listGroupViews(
  groups: readonly ResolvedGroupView[],
  exposures: ReadonlySet<string>,
): ToolListGroupView[] {
  const open = new Set([...exposures].map((name) => name.toLowerCase()));
  return groups.map((group) => ({
    name: group.name,
    ...(group.description ? { description: group.description } : {}),
    exposed: open.has(group.name.toLowerCase()),
  }));
}

export function findGroup(
  groups: readonly ResolvedGroupView[],
  requested: string,
): ResolvedGroupView | undefined {
  const needle = requested.trim().toLowerCase();
  if (!needle) return undefined;
  return groups.find((group) => group.name.toLowerCase() === needle);
}

export function matchesAnyPattern(value: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPattern(value, pattern));
}

function isGroupableTool(name: string): boolean {
  return name !== DISCOVERY_TOOL_NAME && name !== PTC_TRANSPORT_NAME;
}

/** The sub-group a member belongs to; first match wins. */
export function subGroupFor(group: ToolGroupPolicy, name: string): ToolSubGroupPolicy | undefined {
  return (group.subGroups ?? []).find((sub) => matchesAnyPattern(name, sub.patterns));
}

/** Lower-cased exposure key for opening a whole group. */
export function groupOpenKey(name: string): string {
  return name.toLowerCase();
}

/** Lower-cased exposure key for opening one sub-group. */
export function subGroupOpenKey(groupName: string, subName: string): string {
  return `${groupName}::${subName}`.toLowerCase();
}

/**
 * The effective loading of one member: member override beats its sub-group,
 * which beats the group, which falls back to `ondemand`.
 */
export function memberLoading(group: ToolGroupPolicy, name: string): GroupLoading {
  const base = group.loading ?? "ondemand";
  // An "off" group is authoritative: nothing inside it may be declared.
  if (base === "off") return "off";
  const overrides = group.overrides ?? [];
  for (let index = overrides.length - 1; index >= 0; index -= 1) {
    const entry = overrides[index]!;
    if (matchesPattern(name, entry.match)) return entry.loading;
  }
  // Declaring a sub-group means "this block is a separate unit", so an omitted
  // sub-group loading means on-demand rather than inheriting an "always" group.
  const sub = subGroupFor(group, name);
  if (sub !== undefined) return sub.loading ?? "ondemand";
  return base;
}

export function matchesPattern(value: string, pattern: string): boolean {
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export function sameNames(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((name, index) => name === right[index]);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function normalizeGroupName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function groupNameOf(group: Record<string, unknown> | undefined): string {
  if (!group) return "";
  if (typeof group.name === "string") return normalizeGroupName(group.name);
  if (typeof group.id === "string") return normalizeGroupName(group.id);
  return "";
}

function groupDescriptionOf(group: Record<string, unknown> | undefined): string | undefined {
  if (!group) return undefined;
  if (typeof group.description === "string" && group.description.trim()) return group.description.trim();
  if (typeof group.label === "string" && group.label.trim()) return group.label.trim();
  return undefined;
}

/**
 * Read one group's provider clusters, keeping only names the group itself
 * declares. Wildcard sub-group patterns are accepted and resolved per member.
 */
function normalizeSubGroups(value: unknown, groupPatterns: readonly string[]): ToolSubGroupPolicy[] {
  const out: ToolSubGroupPolicy[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(value) ? value : []) {
    const record = asRecord(raw);
    if (record === undefined) continue;
    const patterns = uniqueStrings(record.patterns)
      .filter((name) => name.includes("*") || matchesAnyPattern(name, groupPatterns));
    if (patterns.length === 0) continue;
    const owner = typeof record.owner === "string" && record.owner.trim() ? record.owner.trim() : undefined;
    const name = normalizeGroupName(typeof record.name === "string" && record.name.trim() ? record.name : owner ?? "子组");
    const key = name.toLowerCase();
    if (name === "" || seen.has(key)) continue;
    seen.add(key);
    const loading = record.loading === "always" || record.loading === "ondemand" ? record.loading : undefined;
    out.push({
      ...(owner === undefined ? {} : { owner }),
      name,
      patterns,
      ...(loading === undefined ? {} : { loading }),
    });
  }
  return out;
}

/** Read one group's member-level overrides; `off` entries fold into `disabled`. */
function normalizeOverrides(
  value: unknown,
  groupPatterns: readonly string[],
  subGroups: readonly ToolSubGroupPolicy[],
): ToolLoadingOverride[] {
  const memberPatterns = [...groupPatterns, ...subGroups.flatMap((sub) => sub.patterns)];
  const out: ToolLoadingOverride[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(value) ? value : []) {
    const record = asRecord(raw);
    if (record === undefined) continue;
    const match = typeof record.match === "string" && record.match.trim()
      ? record.match.trim()
      : typeof record.tool === "string" && record.tool.trim() ? record.tool.trim() : "";
    if (match === "") continue;
    if (!match.includes("*") && !matchesAnyPattern(match, memberPatterns)) continue;
    if (seen.has(match)) continue;
    const loading = record.loading === "always" || record.loading === "ondemand" || record.loading === "off"
      ? record.loading
      : undefined;
    if (loading === undefined) continue;
    seen.add(match);
    out.push({ match, loading });
  }
  return out;
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean),
  )];
}

export function parseKnownRestrictable(error: unknown): Set<string> | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const marker = "known global tools: ";
  const index = message.lastIndexOf(marker);
  if (index < 0) return undefined;
  const listed = message.slice(index + marker.length).trim();
  if (!listed || listed === "(none)") return new Set();
  return new Set(listed.split(", ").map((item) => item.trim()).filter(Boolean));
}
