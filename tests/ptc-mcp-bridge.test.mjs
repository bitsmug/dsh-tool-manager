
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolPolicyRuntime } from "../dist/runtime.js";

const SCHEMAS = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "calendar", description: "Read and write calendar events", parameters: { type: "object", properties: { day: { type: "string" } }, required: ["day"] } },
  { name: "secret", description: "A disabled tool", parameters: { type: "object" } },
  { name: "tool_list", description: "group opener", parameters: {} },
];

const SETTINGS = {
  presets: {
    standard: {
      mode: "mcp",
      disabled: ["secret"],
      groups: [{ name: "浏览器", description: "网页操作", patterns: ["calendar"] }],
    },
  },
};

/**
 * DSH 0.2.3 removed `schemas()` / `definitions()` / `resolve()` / `executable()`
 * and replaced the executor with root registries. The old "PTC binding bridge"
 * patched `ToolsService.prototype.schemas`, which no longer exists — the plugin
 * must now leave the Host alone and hide names through `restrict({deny})` in the
 * Agent's own scope instead.
 */
function harness() {
  const registered = new Map();
  const restricted = [];
  const agents = [];
  const hostTools = {
    getAll() { return SCHEMAS.map((schema) => ({ ...schema, execute: async () => ({}) })); },
    register(definition) {
      registered.set(definition.name, definition);
      return () => registered.delete(definition.name);
    },
    restrict(filter) { restricted.push(filter); return () => {}; },
  };
  const scopedTools = {
    getAll() { return SCHEMAS; },
    register() { throw new Error("unit test: scoped register must not be used"); },
    restrict(filter) { restricted.push(filter); return () => {}; },
    guard() { return () => {}; },
  };
  const makeAgent = (id) => ({
    id,
    ctx: { get(name) { return name === "tools" ? scopedTools : undefined; }, on() { return () => {}; } },
    session: { seq: 0, surface: { nodes: [] }, eventAt() { return undefined; } },
  });
  const nativeAgent = makeAgent("agent-native");
  const ptcAgent = makeAgent("agent-ptc");
  agents.push(nativeAgent, ptcAgent);
  const originalGetAll = hostTools.getAll;
  const context = {
    get(name) {
      if (name === "tools") return hostTools;
      if (name === "agents") return { list: () => agents };
      return undefined;
    },
    on() { return () => {}; },
  };
  const runtime = new ToolPolicyRuntime(context, { composedPreset: () => "standard" }, SETTINGS);
  runtime.start();
  return { runtime, nativeAgent, ptcAgent, hostTools, registered, restricted, originalGetAll };
}

describe("mcp mode under DSH 0.2.3 — no prototype seams", () => {
  it("never patches the host tool registry", async () => {
    const { runtime, hostTools, originalGetAll } = harness();
    assert.equal(hostTools.getAll, originalGetAll, "0.2.3 has no schemas()/definitions() to bridge");
    assert.equal(hostTools.schemas, undefined, "the removed API is not invented by the plugin");
    await runtime.dispose();
    assert.equal(hostTools.getAll, originalGetAll, "unloading leaves the Host untouched");
  });

  it("hides unopened group members through the Agent's own restriction", async () => {
    const { runtime, restricted } = harness();
    const deny = restricted.at(-1)?.deny ?? [];
    assert.ok(deny.includes("calendar"), "a grouped tool must be hidden until tool_find reads the group: " + deny.join(","));
    assert.ok(deny.includes("secret"), "an explicitly disabled tool is hidden");
    assert.ok(!deny.includes("read"), "an ungrouped enabled tool stays visible");
    assert.ok(!deny.includes("run_code"), "the PTC transport entry is never denied");
    await runtime.dispose();
  });
});
