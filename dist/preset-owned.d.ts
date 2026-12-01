import type { YamlApi } from './preset-create.js';
export interface OwnedPresetDependencies {
    yaml: YamlApi;
    pluginManager: {
        listBundles(): Promise<readonly {
            name: string;
            installed: boolean;
            removable: boolean;
            rows: readonly {
                rowId: string;
                moduleName: string;
            }[];
            overrides?: readonly string[];
            error?: unknown;
        }[]>;
    };
}
export interface OwnedPreset {
    id: string;
    packageName: string;
}
/** Return only identities corroborated by both the manager and a matching local creation artifact.
 * This is evidence of creation, not cryptographic proof; no local files are removed.
 */
export declare function listOwnedPresets(deps: OwnedPresetDependencies, root: string): Promise<OwnedPreset[]>;
//# sourceMappingURL=preset-owned.d.ts.map