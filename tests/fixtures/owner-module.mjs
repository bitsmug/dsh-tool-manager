// Declared in a module helper, never inline in the plugin callback: the
// ownership regression fixture. Nothing imports this file; the test only reads
// its source the way a mounted plugin entry's module would be read.
export function registerFixtureTools(ctx) {
  return ctx.tools.register(defineTool({ name: "fixture_tool", description: "fixture" }));
}
