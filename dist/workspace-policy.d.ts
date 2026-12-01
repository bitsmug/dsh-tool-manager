import type { PresetToolPolicy } from "./types.js";
/** Maximum UTF-8 file size, including the YAML document. */
export declare const WORKSPACE_POLICY_MAX_BYTES: number;
export interface WorkspacePolicyOptions {
    /** Called for read, validation and watcher errors. Callback exceptions are ignored. */
    report?: (error: Error, root: string) => void;
    /** Called after a successfully loaded effective snapshot changes. */
    onChange?: (root: string) => void;
}
/** Read-only workspace overrides. Call prepare before an agent step; policyFor is synchronous. */
export declare class WorkspacePolicyStore {
    private readonly options;
    private entries;
    private disposed;
    constructor(options?: WorkspacePolicyOptions);
    private report;
    /** Prepare or refresh a root. Empty roots never touch the filesystem. */
    prepare(root: string | null | undefined): Promise<void>;
    policyFor(root: string | null | undefined, presetId: string | null | undefined, base: PresetToolPolicy): PresetToolPolicy;
    private watch;
    private reload;
    private read;
    release(root: string): void;
    dispose(): void;
}
export declare function createWorkspacePolicyStore(options?: WorkspacePolicyOptions): WorkspacePolicyStore;
//# sourceMappingURL=workspace-policy.d.ts.map