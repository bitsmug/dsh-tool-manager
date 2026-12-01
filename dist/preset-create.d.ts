/** Inject the `yaml` v2 module used by the host. Parsing never evaluates !!js. */
export interface YamlApi {
    parseDocument(source: string, options?: Record<string, unknown>): any;
    isMap(value: unknown): boolean;
    isSeq(value: unknown): boolean;
    isScalar(value: unknown): boolean;
    isAlias(value: unknown): boolean;
}
export interface PresetCreateDependencies {
    yaml: YamlApi;
    agentPresets: {
        readDocument(id: string): Promise<{
            agentPreset: string;
            content: string;
            name?: string;
            description?: string;
        }>;
        list(): Promise<readonly {
            id: string;
        }[]>;
    };
    pluginManager: {
        installBundle(path: string): Promise<{
            application: string;
            error?: unknown;
        }>;
    };
}
export interface PresetCreateInput {
    sourceId: string;
    id: string;
    name: string;
    description?: string;
    /** Existing, absolute, non-symlink directory for persistent bundle directories. */
    directory: string;
}
export type PresetCreateResult = {
    ok: true;
    directory: string;
    application: 'applied';
} | {
    ok: false;
    error: string;
    directory?: string;
    retained: boolean;
    application?: string;
    cleanupError?: string;
};
/** Clone a preset into an independently owned persistent bundle. No services are discovered implicitly. */
export declare function createPreset(deps: PresetCreateDependencies, input: PresetCreateInput): Promise<PresetCreateResult>;
//# sourceMappingURL=preset-create.d.ts.map