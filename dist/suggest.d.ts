import type { AgentDefaultModelLike, LlmRuntimeLike, ModelSelectionLike, ToolSchemaLike } from "./dsh.js";
import type { GenerationSettings } from "./types.js";
export declare const DEFAULT_SUGGESTION_TIMEOUT_MS = 60000;
export declare const DEFAULT_AUTO_GROUP_TIMEOUT_MS = 120000;
export declare const MIN_GENERATION_TIMEOUT_MS = 5000;
export declare const MAX_GENERATION_TIMEOUT_MS = 600000;
export interface GroupSuggestion {
    name: string;
    description: string;
}
export interface GroupSuggestionRequest {
    tools: ToolSchemaLike[];
    otherGroupNames: string[];
    prompt?: string;
    /**
     * Already resolved provider/model for this request. Absent follows the
     * deployment default model, which is the historical behaviour.
     */
    selection?: ModelSelectionLike;
}
export interface AutoGroupSuggestion extends GroupSuggestion {
    tools: string[];
}
export interface AutoGroupResult {
    groups: AutoGroupSuggestion[];
    ungrouped: string[];
}
export interface AutoGroupRequest {
    tools: ToolSchemaLike[];
    otherGroupNames: string[];
    prompt?: string;
    /** Already resolved provider/model; absent follows the default model. */
    selection?: ModelSelectionLike;
}
/**
 * The catalog facts needed to tell whether a chosen generation model still
 * exists. Every member is optional in practice: an older Host publishes fewer
 * of them, and a check that cannot run must not fail the request.
 */
export interface GenerationModelCatalogLike {
    listProviders?(): readonly {
        id: string;
    }[];
    listModels?(provider: string): Promise<readonly {
        id: string;
    }[]>;
    resolveModelInfo?(provider: string, model: string): Promise<{
        reasoning?: {
            efforts: readonly {
                id: string;
            }[];
            defaultEffort?: string;
        };
    } | undefined>;
}
export interface ResolvedGenerationSelection {
    /** The provider/model the request must run. */
    selection: ModelSelectionLike;
    /** Why the chosen model could not be used, when it could not. */
    notice?: string;
}
/**
 * Turn the stored generation override into the selection one request runs.
 *
 * The override is a speed optimization, so an override this Host can no longer
 * serve must never turn into a failed request: the deployment default model is
 * used instead and `notice` says why, which the page shows. A catalog that
 * cannot answer (no service, unreadable provider) leaves the override alone —
 * failing back there would silently ignore a perfectly good choice.
 * @param catalog - the live `llm` service, when it publishes a catalog.
 * @param defaultModel - the deployment default, read only when it is needed.
 * @param choice - the stored override, or `undefined` to follow the default.
 * @returns the selection to run, plus a notice when the override was dropped.
 */
export declare function resolveGenerationSelection(catalog: GenerationModelCatalogLike | undefined, defaultModel: AgentDefaultModelLike, choice: GenerationSettings | undefined): Promise<ResolvedGenerationSelection>;
export declare function generateGroupSuggestion(llm: LlmRuntimeLike, defaultModel: AgentDefaultModelLike, request: GroupSuggestionRequest, timeoutMs?: number): Promise<GroupSuggestion>;
export declare function selectSuggestionTools(schemas: ToolSchemaLike[], requestedNames: unknown): ToolSchemaLike[];
export declare function normalizeGroupNames(value: unknown): string[];
export declare function normalizeCustomPrompt(prompt: unknown): string | undefined;
export declare function generateAutoGroups(llm: LlmRuntimeLike, defaultModel: AgentDefaultModelLike, request: AutoGroupRequest, timeoutMs?: number): Promise<AutoGroupResult>;
export declare function buildSuggestionPrompt(request: GroupSuggestionRequest): string;
export declare function buildAutoGroupPrompt(request: AutoGroupRequest): string;
export declare function parseAutoGroupResult(output: string, candidateNames: string[], otherGroupNames: string[]): AutoGroupResult;
export declare function parseGroupSuggestion(output: string): GroupSuggestion;
export declare function validateGenerationTimeout(value: unknown): number;
//# sourceMappingURL=suggest.d.ts.map