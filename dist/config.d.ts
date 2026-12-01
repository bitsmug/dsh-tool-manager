import type { GenerationSettings, ToolManagerSettings } from "./types.js";
export declare const CONFIG_FILE_NAME = "tool-manager.json";
export declare function resolveConfigPath(env?: NodeJS.ProcessEnv, home?: string): string;
export declare class ToolManagerConfigStore {
    readonly path: string;
    private value;
    private currentRevision;
    private writeQueue;
    constructor(path?: string);
    get revision(): number;
    get(): ToolManagerSettings;
    replace(next: ToolManagerSettings, expectedRevision?: number): Promise<void>;
    /**
     * Persist only the shared generation model.
     *
     * The page writes this setting as soon as it changes, so the request carries
     * no page revision: it never touches the Preset policies a page may be
     * drafting, and it still queues behind the same write lock, so the next
     * 「保存」 either lands before or after it and sees the same policies.
     */
    updateGeneration(generation: GenerationSettings | undefined): Promise<ToolManagerSettings>;
    private load;
    private write;
}
//# sourceMappingURL=config.d.ts.map