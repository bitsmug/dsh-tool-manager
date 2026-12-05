// Third hop of the graph fixture: the only place the tool name appears.
export function registerTools(ctx) {
  return ctx.tools.register(defineTool({ name: "graph_tool", description: "graph fixture" }));
}
