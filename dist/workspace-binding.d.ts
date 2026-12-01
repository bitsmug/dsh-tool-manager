import type { AgentLike, ContextLike } from "./dsh.js";
import type { WorkspacePolicyProvider } from "./runtime.js";
import type { PresetToolPolicy } from "./types.js";
import { WorkspacePolicyStore } from "./workspace-policy.js";
/** Bind each Agent to its actual registered workspace, not the UI selection. */
export declare class WorkspacePolicyBinding implements WorkspacePolicyProvider {
    private readonly ctx;
    private readonly store;
    private readonly warn;
    private readonly bindings;
    private readonly versions;
    private readonly lineage;
    private disposed;
    constructor(ctx: ContextLike, store: WorkspacePolicyStore, warn: (message: string) => void);
    workspaceOf(agent: AgentLike): string | undefined;
    policy(agent: AgentLike, presetId: string | undefined, base: PresetToolPolicy): PresetToolPolicy;
    prepare(agent: AgentLike): Promise<boolean>;
    release(agent: AgentLike): void;
    dispose(): void;
}
//# sourceMappingURL=workspace-binding.d.ts.map