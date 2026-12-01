import type { AgentLike } from "./dsh.js";
export declare const CATALOG_SOURCE_KIND = "tool-manager-catalog";
export interface CatalogEntry {
    name: string;
    description: string;
    tools: string[];
}
export interface CatalogHistory {
    published: boolean;
    visibleDigest?: string;
    /**
     * Set when a compaction narrowed the opened groups: the catalog itself did
     * not change, but the model has to be told that reopened names were reset, so
     * the same catalog is published again with one extra sentence.
     */
    reset?: boolean;
    /** Explain a reset caused by a changed workspace policy, not compaction. */
    resetReason?: "workspace";
}
export interface CatalogUserMessage {
    id: string;
    role: "user";
    content: Array<{
        type: "text";
        text: string;
    }>;
    source: {
        kind: typeof CATALOG_SOURCE_KIND;
        form: "catalog";
        entries: CatalogEntry[];
        update?: true;
    };
}
export interface EnterDecision {
    kind: "enter";
    messages: CatalogUserMessage[];
}
export declare function catalogEntriesFromGroups(groups: ReadonlyArray<{
    name: string;
    description?: string;
    tools: readonly string[];
    loading?: "always" | "ondemand" | "off";
}>): CatalogEntry[];
export declare function digestCatalogEntries(entries: readonly CatalogEntry[]): string;
export declare function renderCatalogText(entries: readonly CatalogEntry[], update: boolean, reset?: boolean, resetReason?: "workspace"): string;
export declare function renderCatalogMessage(entries: readonly CatalogEntry[], update: boolean, reset?: boolean, resetReason?: "workspace"): CatalogUserMessage;
export declare function readCatalogEntries(source: unknown): CatalogEntry[] | undefined;
export declare function catalogHistory(agent: AgentLike): CatalogHistory;
export declare function catalogMessage(messages: readonly unknown[]): {
    message: CatalogUserMessage;
    entries: CatalogEntry[];
} | undefined;
export declare function applyCatalogDecision<T>(decision: T, entries: readonly CatalogEntry[], history: CatalogHistory): T;
export declare function renderCatalogLine(entry: CatalogEntry): string;
/** Whether a model-step decision is the "enter" shape this plugin decorates. */
export declare function isEnterDecision(value: unknown): value is EnterDecision;
//# sourceMappingURL=catalog.d.ts.map