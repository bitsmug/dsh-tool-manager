
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  catalogEntriesFromGroups,
  digestCatalogEntries,
  readCatalogEntries,
  renderCatalogMessage,
  renderCatalogText,
} from "../dist/catalog.js";
import {
  denyNames,
  groupOpenKey,
  memberLoading,
  normalizeSettings,
  singletonGroups,
  subGroupFor,
  subGroupOpenKey,
} from "../dist/policy.js";
import { autoGroupsByOwner, parseAutoGroupResult } from "../dist/suggest.js";

const names = ["read", "write", "search_semantic", "search_semantic_bulk", "search_pubmed"];

function policyOf(raw) {
  return normalizeSettings({ presets: { standard: raw } }).presets.standard;
}

describe("sub-groups and fine-grained loading", () => {
  it("normalizes provider clusters and drops members the group does not own", () => {
    const policy = policyOf({
      groups: [{
        name: "文献",
        patterns: ["search_semantic", "search_semantic_bulk", "search_pubmed"],
        subGroups: [
          { owner: "dsh-ai4scholar", name: "检索", patterns: ["search_semantic", "outside_tool"] },
          { owner: "dsh-ai4scholar", name: "检索", patterns: ["search_pubmed"] },
        ],
        overrides: [
          { match: "search_semantic_bulk", loading: "off" },
          { match: "search_pubmed", loading: "always" },
        ],
      }],
    });
    const group = policy.groups[0];
    assert.deepEqual(group.subGroups?.[0], { owner: "dsh-ai4scholar", name: "检索", patterns: ["search_semantic"] });
    assert.equal(group.subGroups?.length, 1, "duplicate sub-group names collapse");
    assert.deepEqual(group.disabled, ["search_semantic_bulk"], "an off override folds into disabled");
    assert.deepEqual(group.overrides, [{ match: "search_pubmed", loading: "always" }]);
  });

  it("resolves loading as override > sub-group > group", () => {
    const group = policyOf({
      groups: [{
        name: "G",
        patterns: ["read", "write", "search_semantic", "search_semantic_bulk"],
        loading: "ondemand",
        subGroups: [{ name: "只读", patterns: ["read"], loading: "always" }],
        overrides: [{ match: "search_semantic_bulk", loading: "always" }],
      }],
    }).groups[0];
    assert.equal(memberLoading(group, "read"), "always");
    assert.equal(memberLoading(group, "write"), "ondemand");
    assert.equal(memberLoading(group, "search_semantic_bulk"), "always");
    assert.equal(subGroupFor(group, "read")?.name, "只读");
    assert.equal(
      policyOf({ groups: [{ name: "O", patterns: ["read"], loading: "off" }] }).groups[0] &&
        memberLoading(policyOf({ groups: [{ name: "O", patterns: ["read"], loading: "off" }] }).groups[0], "read"),
      "off",
    );
  });

  it("hides on-demand members, keeps always members, and honors sub-group opens", () => {
    const policy = policyOf({
      groups: [{
        name: "文献",
        patterns: ["search_semantic", "search_semantic_bulk"],
        subGroups: [{ name: "检索", patterns: ["search_semantic"], loading: "always" }],
      }],
    });
    const none = new Set();
    assert.deepEqual(denyNames(policy, names, none), ["search_semantic_bulk"]);
    // Opening the sub-group declares only its own members.
    const subOpen = new Set([subGroupOpenKey("文献", "检索")]);
    assert.deepEqual(denyNames(policy, names, subOpen), ["search_semantic_bulk"]);
    const groupOpen = new Set([groupOpenKey("文献")]);
    assert.deepEqual(denyNames(policy, names, groupOpen), []);
  });

  it("an always group with an on-demand sub-group hides only that block", () => {
    const policy = policyOf({
      groups: [{
        name: "混",
        patterns: ["read", "search_semantic"],
        loading: "always",
        subGroups: [{ name: "长尾", patterns: ["search_semantic"] }],
      }],
    });
    assert.deepEqual(denyNames(policy, names, new Set()), ["search_semantic"]);
    assert.deepEqual(denyNames(policy, names, new Set([subGroupOpenKey("混", "长尾")])), []);
  });

  it("flags groups that cost more to open than they save", () => {
    const policy = policyOf({
      groups: [
        { name: "单", patterns: ["read"] },
        { name: "双", patterns: ["write", "search_semantic"] },
      ],
    });
    assert.deepEqual(singletonGroups(policy, names), ["单"]);
  });

  it("lists openable sub-groups in the catalog and digest", () => {
    const groups = [{
      name: "文献",
      description: "检索",
      tools: ["search_semantic", "search_semantic_bulk"],
      loading: "ondemand",
      subGroups: [{ name: "检索", tools: ["search_semantic"], loading: "always" }],
    }];
    const entries = catalogEntriesFromGroups(groups);
    assert.deepEqual(entries[0]?.subGroups, [{ name: "检索", tools: ["search_semantic"], loading: "always" }]);
    assert.match(renderCatalogText(entries, false), /Sub-groups: 检索\(1\)\[always\]/);
    // A group without sub-groups keeps the historical digest input shape.
    const plain = catalogEntriesFromGroups([{ name: "G", tools: ["read"] }]);
    assert.equal(digestCatalogEntries(plain), digestCatalogEntries(catalogEntriesFromGroups([{ name: "G", tools: ["read"] }])));
  });

  it("keeps sub-groups across the session read-back so the digest stays stable", () => {
    const entries = catalogEntriesFromGroups([{
      name: "文献",
      description: "检索",
      tools: ["search_semantic", "search_pubmed"],
      subGroups: [{ name: "Semantic", tools: ["search_semantic"], loading: "always" }],
    }]);
    const message = renderCatalogMessage(entries, false);
    const readBack = readCatalogEntries(message.source);
    assert.deepEqual(readBack, entries, "read-back must preserve sub-groups");
    assert.equal(digestCatalogEntries(readBack), digestCatalogEntries(entries),
      "an unchanged catalog must keep its digest, or the plugin re-publishes every step");
  });

  it("groups ungrouped tools deterministically by owner", () => {
    const result = autoGroupsByOwner([
      { name: "read", description: "", owner: "dsh-tool-read" },
      { name: "write", description: "", owner: "dsh-tool-write" },
      { name: "search_semantic", description: "", owner: "@deepseek-ai/dsh-ai4scholar" },
      { name: "orphan", description: "" },
    ]);
    assert.deepEqual(result.groups.map((group) => group.name), ["read", "ai4scholar", "write"].sort((a, b) => a.localeCompare(b)));
    assert.deepEqual(result.ungrouped, ["orphan"]);
    const ai = result.groups.find((group) => group.name === "ai4scholar");
    assert.deepEqual(ai?.tools, ["search_semantic"]);
    assert.deepEqual(ai?.subGroups?.[0]?.owner, "@deepseek-ai/dsh-ai4scholar");
  });

  it("parses model sub-groups and rejects blocks that break membership", () => {
    const output = JSON.stringify({
      groups: [{
        name: "文献",
        description: "检索",
        loading: "ondemand",
        subGroups: [{ owner: "x", name: "检索", tools: ["search_semantic"], loading: "always" }],
      }],
      ungrouped: [],
    });
    const parsed = parseAutoGroupResult(output, ["search_semantic"], []);
    assert.deepEqual(parsed.groups[0].subGroups, [{ owner: "x", name: "检索", tools: ["search_semantic"], loading: "always" }]);
    assert.throws(() => parseAutoGroupResult(JSON.stringify({
      groups: [{
        name: "文献",
        description: "x",
        tools: ["search_semantic"],
        subGroups: [{ owner: "x", name: "块", tools: ["not_in_group"] }],
      }],
      ungrouped: [],
    }), ["search_semantic"], []), /不属于分组/);
  });
});
