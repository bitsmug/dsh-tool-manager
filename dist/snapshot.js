import { readPresetScope } from "./dsh.js";
import { policyFor, policyOrphans, resolveActiveGroups, resolveGroups } from "./policy.js";
import { estimateGroupTokens, estimateToolTokens, presetTokenStats } from "./stats.js";
import { measurePresetTokens } from "./transport.js";
import { DISCOVERY_TOOL_NAME, MCP_FIND_TOOL_NAME, PTC_TRANSPORT_NAME, } from "./types.js";
export async function buildSnapshot(presets, tools, settings, revision, configPath, observedSchemas, liveSessionCount) {
    const compositions = await presets.compositionInventory();
    const views = [];
    for (const composition of compositions) {
        let schemas = [];
        let broken = composition.broken;
        let model;
        if (!broken) {
            try {
                const read = await readPresetScope(presets, composition.id, (scope) => ({
                    schemas: tools.schemas(scope),
                    model: measurePresetTokens(tools, scope),
                }));
                model = read.model;
                const observed = observedSchemas?.(composition.id) ?? [];
                const standingNames = new Set(read.schemas.map((schema) => schema.name));
                // A live Session may shadow a same-named preset tool. The base catalog
                // must keep the preset definition; Session-only names remain explicit.
                schemas = mergeSchemas(read.schemas, observed.filter((schema) => !standingNames.has(schema.name)))
                    .filter((schema) => (schema.name !== DISCOVERY_TOOL_NAME
                    && schema.name !== PTC_TRANSPORT_NAME
                    && schema.name !== MCP_FIND_TOOL_NAME))
                    .map((schema) => ({ ...projectSchema(schema), source: standingNames.has(schema.name) ? "preset" : "session" }));
            }
            catch (error) {
                broken = error instanceof Error ? error.message : String(error);
            }
        }
        const policy = policyFor(settings, composition.id);
        const names = schemas.map((item) => item.name);
        const toolViews = schemas.map((schema) => ({
            ...schema,
            tokens: model?.marginal(schema.name) ?? estimateToolTokens(schema),
        }));
        // What the listed tools cannot account for: the transport call and the tools
        // the editor hides, priced once so the rows and the total still reconcile.
        const constantTokens = model === undefined
            ? 0
            : Math.max(0, model.totalTokens - toolViews.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0));
        const pricing = model === undefined ? undefined : { constantTokens };
        const activeGroups = resolveActiveGroups(policy, names);
        const activeTools = new Map(activeGroups.map((group) => [group.name, group.tools]));
        const tokenByGroup = new Map(activeGroups.map((group) => [group.name, estimateGroupTokens(group, toolViews)]));
        const groupViews = resolveGroups(policy, names).map((group) => ({
            ...group,
            tools: activeTools.get(group.name) ?? [],
            tokens: tokenByGroup.get(group.name) ?? { schema: 0, catalog: 0, net: 0 },
        }));
        views.push({
            id: composition.id,
            ...(composition.name ? { name: composition.name } : {}),
            isDefault: composition.isDefault,
            ...(broken ? { broken } : {}),
            ...(liveSessionCount ? { liveSessionCount: liveSessionCount(composition.id) } : {}),
            tools: toolViews,
            policy,
            groups: groupViews,
            orphans: policyOrphans(policy, names),
            ...(broken
                ? {}
                : {
                    tokenStats: presetTokenStats(toolViews, policy, pricing),
                    // Always named, so the page can say which ruler priced the numbers.
                    transport: model?.transport ?? "native",
                    ...(model === undefined ? {} : { constantTokens }),
                }),
        });
    }
    return {
        writable: true,
        revision,
        configPath,
        presets: views,
    };
}
export function mergeSchemas(standing, observed) {
    const merged = new Map();
    for (const schema of standing)
        merged.set(schema.name, schema);
    for (const schema of observed)
        merged.set(schema.name, schema);
    return [...merged.values()];
}
function projectSchema(schema) {
    return {
        name: schema.name,
        description: schema.description,
        parameters: schema.parameters,
    };
}
//# sourceMappingURL=snapshot.js.map