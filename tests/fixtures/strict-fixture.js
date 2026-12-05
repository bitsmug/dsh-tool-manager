export function apply(ctx) {
  return ctx.tools.register(defineTool({ name: "shared_tool", description: "strict" }));
}
