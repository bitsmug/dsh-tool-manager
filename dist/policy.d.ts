import { type GenerationSettings, type PresetOrphans, type PresetToolPolicy, type ResolvedGroupView, type ToolListGroupView, type ToolManagerSettings } from "./types.js";
export declare const EMPTY_PRESET_POLICY: PresetToolPolicy;
export declare function normalizeSettings(value: unknown): ToolManagerSettings;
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
export declare function settingsForSave(value: unknown, current: ToolManagerSettings): ToolManagerSettings;
/**
 * The shared AI generation model, or `undefined` to let the plugin choose.
 *
 * A complete route (`provider` + `model`) pins both. Without one, only the
 * reasoning effort survives: the plugin keeps running whatever the deployment
 * default model is and just overrides how hard it thinks, which is exactly what
 * picking a level in the page's model row does before a model is chosen.
 */
export declare function normalizeGenerationSettings(value: unknown): GenerationSettings | undefined;
export declare function normalizePresetPolicy(value: unknown): PresetToolPolicy;
/** Whether this preset loads tools MCP-style instead of by on-demand groups. */
export declare function isMcpMode(policy: PresetToolPolicy): boolean;
export declare function policyFor(settings: ToolManagerSettings, presetId: string | undefined): PresetToolPolicy;
export declare function resolveGroups(policy: PresetToolPolicy, toolNames: readonly string[]): ResolvedGroupView[];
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
export declare function resolveActiveGroups(policy: PresetToolPolicy, toolNames: readonly string[]): ResolvedGroupView[];
/** Groups that still need `tool_list` / `tool_find`; `always` and `off` do not. */
export declare function resolveOnDemandGroups(policy: PresetToolPolicy, toolNames: readonly string[]): ResolvedGroupView[];
export declare function groupPolicyIssues(policy: PresetToolPolicy, toolNames: readonly string[]): GroupPolicyIssues;
/** Only an unchanged persisted group with configured patterns may survive an empty live catalog. */
export declare function isUnchangedUnavailableGroup(policy: PresetToolPolicy, baseline: PresetToolPolicy | undefined, name: string): boolean;
export declare function hiddenTools(policy: PresetToolPolicy, toolNames: readonly string[]): Set<string>;
/**
 * Names `tools.restrict({ deny })` may legally receive for the current
 * inherited baseline: grouped tools that are not currently exposed, plus
 * every explicit disable. The PTC transport is never denied. `tool_list` is
 * registered globally so PTC's SDK can bind it. Presets with no active
 * on-demand groups hide it here so restrict() can deny the inherited name.
 */
export declare function denyNames(policy: PresetToolPolicy, toolNames: readonly string[], exposures: ReadonlySet<string>): string[];
/**
 * Tools hidden behind their group in mcp mode.
 *
 * A grouped tool is not declared at all: the model sees the group in the
 * catalog and reads every member's schema with `tool_find({ group })`. The
 * registration itself is untouched, so the tool stays directly callable.
 * Only `ondemand` groups participate; `always` groups are declared normally,
 * and `off` groups are removed from the callable set by {@link mcpDenyNames}.
 */
export declare function mcpGroupedNames(policy: PresetToolPolicy, toolNames: readonly string[]): string[];
/** The on-demand groups an mcp-mode preset exposes in its catalog. */
export declare function mcpGroups(policy: PresetToolPolicy, toolNames: readonly string[]): ResolvedGroupView[];
/** First group whose patterns claim one tool. */
export declare function groupForTool(policy: PresetToolPolicy, toolNames: readonly string[], toolName: string): ResolvedGroupView | undefined;
export declare function emptyGroupNames(policy: PresetToolPolicy, toolNames: readonly string[]): string[];
export declare function policyOrphans(policy: PresetToolPolicy, toolNames: readonly string[]): PresetOrphans;
export declare function listGroupViews(groups: readonly ResolvedGroupView[], exposures: ReadonlySet<string>): ToolListGroupView[];
export declare function findGroup(groups: readonly ResolvedGroupView[], requested: string): ResolvedGroupView | undefined;
export declare function matchesAnyPattern(value: string, patterns: readonly string[]): boolean;
export declare function matchesPattern(value: string, pattern: string): boolean;
export declare function sameNames(left: readonly string[], right: readonly string[]): boolean;
export declare function asRecord(value: unknown): Record<string, unknown> | undefined;
export declare function normalizeGroupName(value: string): string;
export declare function parseKnownRestrictable(error: unknown): Set<string> | undefined;
//# sourceMappingURL=policy.d.ts.map