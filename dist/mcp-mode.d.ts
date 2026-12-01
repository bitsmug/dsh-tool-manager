import type { AgentLike, ToolSchemaLike } from "./dsh.js";
import { type ToolSchemaView } from "./types.js";
export declare const MCP_NOTICE_SOURCE_KIND = "tool-manager-mcp-notice";
export interface McpGroupLookupResult {
    /** Group name, echoed from the catalog. */
    group: string;
    description?: string;
    tools: ToolSchemaView[];
    total: number;
    hint: string;
}
/** Project the members of one group into their model-facing schemas. */
export declare function groupLookup(group: {
    name: string;
    description?: string;
}, members: readonly ToolSchemaLike[]): McpGroupLookupResult;
export interface McpNoticeState {
    mode: "mcp" | "groups";
    /**
     * On-demand groups whose members are not declared individually.
     *
     * Name and description only: a member count would be rendered into the notice
     * and therefore republish it whenever a tool appears or disappears inside the
     * group, which is exactly the churn this notice exists to avoid. Membership is
     * `tool_find`'s answer, not the notice's.
     */
    groups?: Array<{
        name: string;
        description?: string;
    }>;
}
export interface McpNoticeSource extends McpNoticeState {
    kind: typeof MCP_NOTICE_SOURCE_KIND;
    /** DSH's `notice` context form; it requires the one-line `summary` beside it. */
    form: "notice";
    /** One-line account the chat client shows on the collapsed row. */
    summary: string;
    update?: true;
}
export interface McpNoticeMessage {
    id: string;
    role: "user";
    content: Array<{
        type: "text";
        text: string;
    }>;
    source: McpNoticeSource;
}
export interface McpNoticeHistory {
    published: boolean;
    visibleDigest?: string;
}
/** Render the one persistent notice that tells the model how tools load now. */
export declare function renderMcpNoticeText(state: McpNoticeState, update: boolean): string;
/**
 * Digest of exactly what {@link renderMcpNoticeText} prints.
 *
 * Only the mode and the group list reach the text, so only those may change the
 * digest. Including the always-on tool names made the notice republish whenever
 * the baseline grew — a plugin install or a job registration was enough — while
 * the rendered text stayed identical. The group catalog has always hashed just
 * its rendered entries, and this is the same rule.
 */
export declare function digestMcpNotice(state: McpNoticeState): string;
export declare function renderMcpNoticeMessage(state: McpNoticeState, update: boolean): McpNoticeMessage;
export declare function readMcpNotice(source: unknown): McpNoticeState | undefined;
/** Find the notice already published in this Session, if any. */
export declare function mcpNoticeHistory(agent: AgentLike): McpNoticeHistory;
/**
 * Append, replace or drop the notice for this step.
 *
 * Mirrors the group catalog: the visible digest decides whether the message is
 * already in the model's history, and a mode change rewrites it in place.
 */
export declare function applyMcpNoticeDecision<T>(decision: T, state: McpNoticeState, history: McpNoticeHistory): T;
export interface McpToolBridge {
    /** Read every member of one on-demand group. */
    find(agent: AgentLike | undefined, args: unknown): McpGroupLookupResult;
}
/** The discovery tool: read one group's members and their full schemas. */
export declare function createMcpToolDefinitions(bridge: McpToolBridge): unknown[];
//# sourceMappingURL=mcp-mode.d.ts.map