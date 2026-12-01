import type { PresetTokenStats, PresetToolPolicy, ToolSchemaView, ToolTokenEstimate } from "./types.js";
export type { PresetTokenStats, ToolTokenEstimate } from "./types.js";
export interface ToolCatalogStats {
    totalTools: number;
    groupCount: number;
    /** Resident tools that are not part of an on-demand group; includes `always` groups. */
    ungroupedTools: number;
    onDemandTools: number;
    disabledTools: number;
}
type TokenSchema = Pick<ToolSchemaView, "name" | "description" | "parameters"> & {
    /** Resident tokens supplied by a snapshot's transport-aware measurement. */
    tokens?: number;
};
/** How the written transcript prices a Preset: the JSON projection, or a rendered SDK. */
export interface TokenPricing {
    /** Tokens no toggle can remove; see `PresetCatalogView.constantTokens`. */
    constantTokens: number;
}
/**
 * DSH's own estimator: 4 characters per token, measured over the exact tool
 * definition shape sent to the provider. Keep this in sync with
 * `@deepseek-ai/dsh-token-meter/estimate`.
 */
export declare function estimateToolTokens(schema: TokenSchema): number;
/**
 * Estimate a whole `tools` array the way the host does: serialize the array
 * once and add the 4-token framing. An empty array costs nothing.
 */
export declare function estimateToolsTokens(tools: readonly TokenSchema[]): number;
/**
 * Estimate one on-demand group. `schema` covers its active members (already
 * deduplicated first-match by `resolveActiveGroups`); `catalog` covers the
 * catalog line that remains in the prompt while the group is closed. A group
 * with no active members is not published in the catalog at all, so both
 * sides are zero rather than a negative saving.
 */
export declare function estimateGroupTokens(group: {
    name: string;
    description?: string;
    tools: readonly string[];
    loading?: "always" | "ondemand" | "off";
}, tools: readonly TokenSchema[]): ToolTokenEstimate;
/**
 * Preset-level summary used by the settings page and API consumers.
 *
 * @param tools - the Preset's visible tools, in catalog order.
 * @param policy - its disabled tools and on-demand groups.
 * @param pricing - present when the transport prices rendered text: sums then
 * follow the per-tool marginals and add the fixed floor, because an array-wide
 * JSON projection cannot describe a document rendered as one string.
 */
export declare function presetTokenStats(tools: readonly TokenSchema[], policy: PresetToolPolicy, pricing?: TokenPricing): PresetTokenStats;
export declare function toolCatalogStats(tools: readonly Pick<ToolSchemaView, "name">[], policy: PresetToolPolicy): ToolCatalogStats;
//# sourceMappingURL=stats.d.ts.map