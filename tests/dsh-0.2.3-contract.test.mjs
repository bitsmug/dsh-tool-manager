
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolPolicyRuntime } from "../dist/runtime.js";

/**
 * DSH 0.2.3-alpha.3 contract: `schemas()` / `definitions()` / `resolve()` /
 * `executable()` / `sdkSchemas()` / `selectExecutor()` are gone, and the model's
 * tool list is `ctx.tools.getAll(agent)` captured as the step's `ToolStep`.
 *
 * This harness models exactly that Host: it has **no** removed method, so any
 * leftover call site fails loudly here instead of at a user's activation.
 */
const DEFINITIONS = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
  { name: "calendar", description: "Calendar", parameters: { type: "object", properties: {} } },
  { name: "secret", description: "Disabled", parameters: { type: "object" } },
  { name: "tool_list", description: "group opener", parameters: {} },
];

function harness() {
  const registered = new Map();
  const restricted = [];
  const hostTools = {
    getAll() { return DEFINITIONS; },
    register(definition) {
      registered.set(definition.name, definition);
      return () => registered.delete(definition.name);
    },
    restrict(filter) { restricted.push(filter); return () => {}; },
  };
  const scopedTools = {
    getAll() { return DEFINITIONS; },
    restrict(filter) { restricted.push(filter); return () => {}; },
    guard() { return () => {}; },
  };
  const agent = {
    id: "agent-023",
    ctx: { get(name) { return name === "tools" ? scopedTools : undefined; }, on() { return () => {}; } },
    session: { seq: 0, surface: { nodes: [] }, eventAt() { return undefined; } },
  };
  const handlers = new Map();
  const context = {
    get(name) {
      if (name === "tools") return hostTools;
      if (name === "agents") return { list: () => [agent] };
      return undefined;
    },
    on(event, listener) { handlers.set(event, listener); return () => {}; },
  };
  const settings = {
    presets: {
      standard: {
        disabled: ["secret"],
        groups: [{ name: "Calendar", patterns: ["calendar"] }],
      },
    },
  };
  const runtime = new ToolPolicyRuntime(context, { composedPreset: () => "standard" }, settings);
  runtime.start();
  return { runtime, agent, registered, restricted, hostTools, handlers };
}

describe("DSH 0.2.3 registry contract", () => {
  it("installs without any removed tools API", async () => {
    const { runtime, restricted, hostTools } = harness();
    // The baseline comes from `getAll(agent)`: no removed method may be needed.
    assert.equal(hostTools.schemas, undefined, "the removed API is not invented");
    assert.equal(hostTools.definitions, undefined, "the removed API is not invented");
    assert.equal(hostTools.resolve, undefined, "the removed API is not invented");
    assert.ok(restricted.length > 0, "the policy must be enforced through restrict()");
    await runtime.dispose();
  });

  it("denies disabled tools and unopened group members, and nothing else", async () => {
    const { runtime, restricted } = harness();
    const deny = new Set(restricted.at(-1).deny);
    assert.ok(deny.has("secret"), "an explicitly disabled tool is denied");
    assert.ok(deny.has("calendar"), "an unopened on-demand member is denied");
    assert.ok(!deny.has("read"), "an enabled ungrouped tool stays visible");
    assert.ok(!deny.has("run_code"), "the transport entry is never denied");
    await runtime.dispose();
  });

  it("opens a group by rebuilding the restriction without its members", async () => {
    const { runtime, agent, registered, restricted } = harness();
    const toolList = registered.get("tool_list");
    assert.ok(toolList, "the group opener is registered");
    await toolList.execute({ group: "Calendar" }, { agent });
    const latest = restricted.at(-1);
    assert.ok(latest === undefined || !latest.deny.includes("calendar"), "an opened member is no longer denied");
    await runtime.dispose();
  });
});
