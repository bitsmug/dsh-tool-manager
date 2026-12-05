import type {
  AgentDefaultModelLike,
  LlmRuntimeLike,
  ModelSelectionLike,
  StreamChunkLike,
  ToolSchemaLike,
} from "./dsh.js";
import type { GenerationSettings } from "./types.js";

export const DEFAULT_SUGGESTION_TIMEOUT_MS = 60_000;
export const DEFAULT_AUTO_GROUP_TIMEOUT_MS = 120_000;
export const MIN_GENERATION_TIMEOUT_MS = 5_000;
export const MAX_GENERATION_TIMEOUT_MS = 600_000;

export interface GroupSuggestion {
  name: string;
  description: string;
}

export interface GroupSuggestionRequest {
  tools: ToolSchemaLike[];
  otherGroupNames: string[];
  prompt?: string;
  /**
   * Already resolved provider/model for this request. Absent follows the
   * deployment default model, which is the historical behaviour.
   */
  selection?: ModelSelectionLike;
}

/** One provider cluster the model proposes inside a group. */
export interface AutoGroupSubGroupSuggestion {
  owner?: string;
  name: string;
  tools: string[];
  loading?: "always" | "ondemand";
}

export interface AutoGroupSuggestion extends GroupSuggestion {
  tools: string[];
  /** Proposed group-level loading; the page shows it as a draft default. */
  loading?: "always" | "ondemand" | "off";
  /** Provider clusters; their tools are always a subset of `tools`. */
  subGroups?: AutoGroupSubGroupSuggestion[];
}

export interface AutoGroupCoverage {
  owned: number;
  total: number;
  /** Why each leftover carries no provider; the page shows them by reason. */
  unowned?: Array<{ name: string; reason: string }>;
}

export interface AutoGroupResult {
  groups: AutoGroupSuggestion[];
  ungrouped: string[];
  /** Provider identification coverage for the candidate list. */
  coverage?: AutoGroupCoverage;
}

/** One provider's candidate tools: the deterministic first stage. */
export interface OwnerToolBlock {
  owner: string;
  label: string;
  tools: string[];
}

/** The candidate tools split by provider, plus the ones no provider explains. */
export interface OwnerBlockSet {
  blocks: OwnerToolBlock[];
  unowned: string[];
}

export interface OwnerMergeRequest {
  blocks: readonly OwnerToolBlock[];
  /** Tools stage one could not attribute; they always stay ungrouped. */
  unowned?: readonly string[];
  /** Candidate tools, so each block member can carry its description. */
  tools: readonly ToolSchemaLike[];
  otherGroupNames: string[];
  prompt?: string;
  selection?: ModelSelectionLike;
}

/**
 * Descriptions are truncated for the merge prompt, never dropped: naming and
 * merging must stay grounded in what the tool actually does.
 */
export const MAX_TOOL_DESCRIPTION_CHARS = 120;

export interface AutoGroupRequest {
  tools: ToolSchemaLike[];
  otherGroupNames: string[];
  prompt?: string;
  /** Already resolved provider/model; absent follows the default model. */
  selection?: ModelSelectionLike;
}

/**
 * The catalog facts needed to tell whether a chosen generation model still
 * exists. Every member is optional in practice: an older Host publishes fewer
 * of them, and a check that cannot run must not fail the request.
 */
export interface GenerationModelCatalogLike {
  listProviders?(): readonly { id: string }[];
  listModels?(provider: string): Promise<readonly { id: string }[]>;
  resolveModelInfo?(provider: string, model: string): Promise<{
    reasoning?: { efforts: readonly { id: string }[]; defaultEffort?: string };
  } | undefined>;
}

export interface ResolvedGenerationSelection {
  /** The provider/model the request must run. */
  selection: ModelSelectionLike;
  /** Why the chosen model could not be used, when it could not. */
  notice?: string;
}

/**
 * Turn the stored generation override into the selection one request runs.
 *
 * The override is a speed optimization, so an override this Host can no longer
 * serve must never turn into a failed request: the deployment default model is
 * used instead and `notice` says why, which the page shows. A catalog that
 * cannot answer (no service, unreadable provider) leaves the override alone —
 * failing back there would silently ignore a perfectly good choice.
 * @param catalog - the live `llm` service, when it publishes a catalog.
 * @param defaultModel - the deployment default, read only when it is needed.
 * @param choice - the stored override, or `undefined` to follow the default.
 * @returns the selection to run, plus a notice when the override was dropped.
 */
export async function resolveGenerationSelection(
  catalog: GenerationModelCatalogLike | undefined,
  defaultModel: AgentDefaultModelLike,
  choice: GenerationSettings | undefined,
): Promise<ResolvedGenerationSelection> {
  const provider = typeof choice?.provider === "string" ? choice.provider.trim() : "";
  const model = typeof choice?.model === "string" ? choice.model.trim() : "";
  const effort = typeof choice?.reasoningEffort === "string" ? choice.reasoningEffort.trim() : "";

  if (!provider || !model) {
    // No pinned route: the plugin runs the deployment default and may only
    // override its effort, so the route checks below do not apply.
    const base = validateSelection(defaultModel.currentSelection());
    if (!effort) return { selection: base };
    const selection: ModelSelectionLike = { ...base, reasoningEffort: effort };
    if (!catalog || typeof catalog.listModels !== "function") return { selection };
    return resolveEffort(catalog, selection);
  }

  const chosen: ModelSelectionLike = {
    provider,
    model,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
  const fallback = (reason: string): ResolvedGenerationSelection => {
    const selection = defaultModel.currentSelection();
    return {
      selection,
      notice: `所选生成模型「${chosen.provider}/${chosen.model}」${reason}`
        + `已回退到默认模型「${selection.provider}/${selection.model}」。`,
    };
  };

  if (!catalog || typeof catalog.listModels !== "function") return { selection: chosen };

  const providers = readProviders(catalog);
  if (providers && !providers.some((provider) => provider.id === chosen.provider)) {
    return fallback("的 Provider 当前不可用（可能已被删除或未配置），");
  }
  let models: readonly { id: string }[];
  try {
    models = await catalog.listModels(chosen.provider);
  } catch {
    // The provider is registered but its catalog is unreadable right now; that
    // is not evidence the model is gone.
    return { selection: chosen };
  }
  if (!models.some((model) => model.id === chosen.model)) {
    return fallback("当前不可用（可能已被删除或未配置），");
  }

  return resolveEffort(catalog, chosen);
}

function readProviders(catalog: GenerationModelCatalogLike): readonly { id: string }[] | undefined {
  if (typeof catalog.listProviders !== "function") return undefined;
  try {
    return catalog.listProviders();
  } catch {
    return undefined;
  }
}

/**
 * Keep only a reasoning effort the route actually accepts.
 *
 * The LLM service rejects a request that names an effort its model does not
 * declare, so a stale stored effort would fail the whole request. Dropping the
 * effort (or using the route's own default) keeps the chosen fast model useful.
 */
async function resolveEffort(
  catalog: GenerationModelCatalogLike,
  chosen: ModelSelectionLike,
): Promise<ResolvedGenerationSelection> {
  const requested = chosen.reasoningEffort;
  if (!requested || typeof catalog.resolveModelInfo !== "function") return { selection: chosen };

  let reasoning: { efforts: readonly { id: string }[]; defaultEffort?: string } | undefined;
  try {
    reasoning = (await catalog.resolveModelInfo(chosen.provider, chosen.model))?.reasoning;
  } catch {
    return { selection: chosen };
  }
  if (reasoning && reasoning.efforts.some((effort) => effort.id === requested)) {
    return { selection: chosen };
  }

  const supported = reasoning ? reasoning.efforts : [];
  const alternate = reasoning?.defaultEffort;
  const replacement = alternate !== undefined && supported.some((effort) => effort.id === alternate)
    ? alternate
    : undefined;
  // "生成模型", not "所选生成模型": the same replacement happens when the page
  // only overrode the level of the deployment default model.
  const label = `生成模型「${chosen.provider}/${chosen.model}」`;
  return {
    selection: {
      provider: chosen.provider,
      model: chosen.model,
      ...(replacement ? { reasoningEffort: replacement } : {}),
    },
    notice: replacement
      ? `${label}不支持推理强度「${requested}」，已改用该模型的默认强度「${replacement}」。`
      : `${label}不支持推理强度「${requested}」，已改为不指定推理强度。`,
  };
}

export async function generateGroupSuggestion(
  llm: LlmRuntimeLike,
  defaultModel: AgentDefaultModelLike,
  request: GroupSuggestionRequest,
  timeoutMs = DEFAULT_SUGGESTION_TIMEOUT_MS,
): Promise<GroupSuggestion> {
  if (request.tools.length === 0) throw new Error("请至少选择一个工具后再生成");

  const customPrompt = normalizeCustomPrompt(request.prompt);
  const prompt = customPrompt ?? buildSuggestionPrompt(request);
  const selection = validateSelection(request.selection ?? defaultModel.currentSelection());
  const effectiveTimeoutMs = validateGenerationTimeout(timeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("tool-manager group suggestion timed out"), effectiveTimeoutMs);
  try {
    const text = await collectModelText(llm, selection, prompt, controller.signal);
    const suggestion = parseGroupSuggestion(text);
    const conflicts = new Set(request.otherGroupNames.map(normalizeComparableName));
    if (conflicts.has(normalizeComparableName(suggestion.name))) {
      throw new Error(`模型生成的名称“${suggestion.name}”与现有分组重复，请重试或手动修改`);
    }
    return suggestion;
  } catch (error) {
    throw generationError(error, controller.signal, "自动生成名称和描述", effectiveTimeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

export function selectSuggestionTools(
  schemas: ToolSchemaLike[],
  requestedNames: unknown,
): ToolSchemaLike[] {
  if (!Array.isArray(requestedNames)) throw new Error("toolNames must be an array");
  const names = [...new Set(requestedNames.map((value) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("toolNames must contain non-empty strings");
    return value.trim();
  }))];
  if (names.length === 0) throw new Error("请至少选择一个工具后再生成");
  const byName = new Map(schemas.map((schema) => [schema.name, schema]));
  const unknown = names.filter((name) => !byName.has(name));
  if (unknown.length > 0) throw new Error(`所选工具不存在或已变化：${unknown.join(", ")}`);
  return names.map((name) => byName.get(name) as ToolSchemaLike);
}

export function normalizeGroupNames(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("otherGroupNames must be an array");
  return [...new Set(value.map((item) => {
    if (typeof item !== "string") throw new Error("otherGroupNames must contain strings");
    return normalizeWhitespace(item);
  }).filter(Boolean))];
}

export function normalizeCustomPrompt(prompt: unknown): string | undefined {
  if (prompt === undefined || prompt === null) return undefined;
  if (typeof prompt !== "string") throw new Error("prompt must be a string");
  const trimmed = prompt.trim();
  return trimmed || undefined;
}

export async function generateAutoGroups(
  llm: LlmRuntimeLike,
  defaultModel: AgentDefaultModelLike,
  request: AutoGroupRequest,
  timeoutMs = DEFAULT_AUTO_GROUP_TIMEOUT_MS,
): Promise<AutoGroupResult> {
  if (request.tools.length === 0) throw new Error("当前没有可自动分组的工具");
  const customPrompt = normalizeCustomPrompt(request.prompt);
  const prompt = customPrompt ?? buildAutoGroupPrompt(request);
  const selection = validateSelection(request.selection ?? defaultModel.currentSelection());
  const effectiveTimeoutMs = validateGenerationTimeout(timeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("tool-manager auto grouping timed out"), effectiveTimeoutMs);
  try {
    const text = await collectModelText(llm, selection, prompt, controller.signal);
    return parseAutoGroupResult(text, request.tools.map((tool) => tool.name), request.otherGroupNames);
  } catch (error) {
    throw generationError(error, controller.signal, "自动分组", effectiveTimeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

export function buildSuggestionPrompt(request: GroupSuggestionRequest): string {
  const tools = request.tools.map((tool) => ({
    name: tool.name,
    description: normalizeWhitespace(tool.description),
  }));
  const forbidden = request.otherGroupNames.length > 0 ? request.otherGroupNames : ["（无）"];
  return [
    "请根据以下已选择的工具，为一个按需工具组生成名称和描述。",
    "要求：",
    "1. 名称使用简洁自然的中文，概括共同用途，建议 2 到 10 个汉字。",
    "2. 描述使用一句简洁中文，说明该组适合完成什么任务，不要逐个罗列工具。",
    `3. 名称不得与这些其他分组重名：${forbidden.join("、")}。`,
    "4. 只输出一个 JSON 对象，不要输出 Markdown、解释或额外字段。格式：{\"name\":\"...\",\"description\":\"...\"}",
    "已选择工具：",
    JSON.stringify(tools, null, 2),
  ].join("\n");
}

export function buildAutoGroupPrompt(request: AutoGroupRequest): string {
  const tools = request.tools.map((tool) => ({
    name: tool.name,
    description: normalizeWhitespace(tool.description),
    ...(tool.owner === undefined ? {} : { owner: tool.owner }),
  }));
  const forbidden = request.otherGroupNames.length > 0 ? request.otherGroupNames : ["（无）"];
  return [
    "请把以下尚未分组的工具聚类成多个按需工具组，并为每组生成中文名称、描述与加载档位。",
    "归属（owner）是每个工具的来源插件，只作为**分块依据**，不是组本身：",
    "- 同一 owner 的工具必须落在同一个 subGroups 块里，不得拆到两个块；",
    "- 组是「意图/场景」，可以由多个 owner 的块合并而成，也可以只含一个块；",
    "- 每个块给出 loading：只有几乎每个会话都会用到的块才写 always，其余留空（按需）。",
    "要求：",
    "1. 每个工具最多出现在一个块里；tools 必须使用输入中的精确工具名。",
    "2. 不要为了覆盖全部工具而制造不合理分组；不适合归组的工具放入 ungrouped。",
    "3. 避免只有一个成员的碎片组（一次打开的成本高于省下的 schema）；组数由语义决定。",
    "4. 组名 2 到 10 个汉字；描述一句中文；subGroups[].name 给块一个可读名字（可用插件名）。",
    `5. 新组名称互不重复，且不得与这些现有分组重名：${forbidden.join("、")}。`,
    "6. 只输出一个 JSON 对象，不要输出 Markdown、解释或额外字段。",
    "格式：{\"groups\":[{\"name\":\"...\",\"description\":\"...\",\"loading\":\"ondemand\",\"subGroups\":[{\"owner\":\"owner-name\",\"name\":\"块名\",\"tools\":[\"exact_name\"],\"loading\":\"always\"}]}],\"ungrouped\":[\"exact_name\"]}",
    "候选工具：",
    JSON.stringify(tools, null, 2),
  ].join("\n");
}

/**
 * Deterministic default grouping: one group per registering plugin.
 *
 * No model call and no invented boundaries — the provider axis is the cheapest
 * useful starting point, and the page can merge these blocks afterwards.
 */
/**
 * Split the candidate tools by their recovered provider.
 *
 * This is the deterministic half of ownership + auto grouping: no model call
 * and no invented boundaries. Tools without a recovered owner are returned
 * separately so the model never sees them as a fake block.
 */
export function ownerBlocks(tools: readonly ToolSchemaLike[]): OwnerBlockSet {
  const byOwner = new Map<string, string[]>();
  const unowned: string[] = [];
  for (const tool of tools) {
    if (typeof tool?.name !== "string" || tool.name === "") continue;
    const owner = typeof tool.owner === "string" && tool.owner.trim() ? tool.owner.trim() : "";
    if (owner === "") {
      unowned.push(tool.name);
      continue;
    }
    const members = byOwner.get(owner) ?? [];
    members.push(tool.name);
    byOwner.set(owner, members);
  }
  const blocks = [...byOwner]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([owner, members]) => ({ owner, label: ownerNameOf(owner), tools: [...members] }));
  return { blocks, unowned };
}

export function autoGroupsByOwner(
  tools: readonly ToolSchemaLike[],
  otherGroupNames: readonly string[] = [],
  options: { readonly leftoverGroup?: string } = {},
): AutoGroupResult {
  const forbidden = new Set(otherGroupNames.map(normalizeComparableName));
  const { blocks, unowned: ungrouped } = ownerBlocks(tools);
  const groups: AutoGroupSuggestion[] = [];
  const used = new Set<string>();
  for (const block of blocks) {
    const members = block.tools;
    if (members.length === 0) continue;
    const base = block.label;
    let name = base;
    let suffix = 2;
    while (forbidden.has(normalizeComparableName(name)) || used.has(normalizeComparableName(name))) {
      name = `${base} ${suffix}`;
      suffix += 1;
    }
    used.add(normalizeComparableName(name));
    groups.push({
      name,
      description: `由插件 ${block.owner} 提供的工具（按来源自动分组）。`,
      loading: "ondemand",
      tools: [...members],
      subGroups: [{ owner: block.owner, name: base, tools: [...members] }],
    });
  }
  // Leftovers are the tools no provider axis could explain. Optionally collect
  // them in one reviewable group instead of leaving them to the always-on list.
  const leftover = options.leftoverGroup?.trim();
  if (leftover !== undefined && leftover !== "" && ungrouped.length > 0) {
    let name = leftover;
    let suffix = 2;
    while (forbidden.has(normalizeComparableName(name)) || used.has(normalizeComparableName(name))) {
      name = `${leftover} ${suffix}`;
      suffix += 1;
    }
    groups.push({
      name,
      description: "尚未识别归属的工具，可在此手动整理。",
      loading: "ondemand",
      tools: [...ungrouped],
    });
    return { groups, ungrouped: [] };
  }
  return { groups, ungrouped };
}

/**
 * Stage-two prompt: merge provider blocks into intent groups.
 *
 * Every block member carries its (truncated) description because naming and
 * merging must be grounded; the saving versus the plain auto-group prompt is
 * that owner fields and descriptions are not repeated per group.
 */
export function buildOwnerMergePrompt(request: OwnerMergeRequest): string {
  const byName = new Map(request.tools.map((tool) => [tool.name, tool]));
  const blocks = request.blocks.map((block) => ({
    owner: block.owner,
    label: block.label,
    tools: block.tools.map((name) => {
      const description = truncateText(normalizeWhitespace(byName.get(name)?.description ?? ""), MAX_TOOL_DESCRIPTION_CHARS);
      return { name, ...(description === "" ? {} : { description }) };
    }),
  }));
  const forbidden = request.otherGroupNames.length > 0 ? request.otherGroupNames : ["（无）"];
  return [
    "你要把「按插件归属算好的块」合并成按需工具组，并为每组与每块生成中文名称、描述与加载档位。",
    "规则：",
    "1. 组 = 意图/场景：可以由多个块合并而成，也可以只含一个块；不要为了覆盖全部工具而制造不合理分组。",
    "2. 允许把一个块拆成多个 subGroup（例如同一插件既提供论文检索又提供绘图），但拆分必须是该块工具集的不重不漏划分；每个 subGroup 必须带上原块的 owner。",
    "3. 每个工具最多出现在一个 subGroup 里；tools 必须使用输入中的精确工具名。",
    "4. 只能依据下面给出的工具名与 description 概括用途，不得编造未出现的功能、参数或场景；不确定时用中性描述（例如“提供 X 相关的若干操作”）。",
    "5. 每个 subGroup 给出 loading：只有几乎每个会话都会用到的块才写 always，其余留空（按需）。",
    "6. 组名 2 到 10 个汉字；描述一句中文；subGroups[].name 给块一个可读名字（可用插件名）。",
    `7. 新组名称互不重复，且不得与这些现有分组重名：${forbidden.join("、")}。`,
    "8. 只输出一个 JSON 对象，不要输出 Markdown、解释或额外字段。",
    "格式：{\"groups\":[{\"name\":\"...\",\"description\":\"...\",\"loading\":\"ondemand\",\"subGroups\":[{\"owner\":\"owner-name\",\"name\":\"块名\",\"tools\":[\"exact_name\"],\"loading\":\"always\"}]}],\"ungrouped\":[\"exact_name\"]}",
    "归属块：",
    JSON.stringify(blocks, null, 2),
  ].join("\n");
}

function truncateText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/**
 * Read one owner-merge result.
 *
 * Unlike the plain auto-group parser this one permits one provider to appear in
 * several sub-groups (a plugin can serve two intentions), so it validates a
 * partition instead of an owner-to-block mapping: every sub-group names a known
 * provider, every tool stays inside that provider's block, and each tool lands
 * in exactly one place. The group's own `tools` is derived from its blocks and
 * never trusted from the model.
 */
export function parseOwnerMergeResult(
  output: string,
  blocks: readonly OwnerToolBlock[],
  otherGroupNames: readonly string[],
  unownedCandidates: readonly string[] = [],
): AutoGroupResult {
  const parsed = parseJsonRecord(output, "模型返回的归属合并结果");
  if (!Array.isArray(parsed.groups)) throw new Error("模型返回的归属合并结果缺少 groups 数组");
  const blockByOwner = new Map(blocks.map((block) => [block.owner, new Set(block.tools)]));
  const ownerByTool = new Map<string, string>();
  for (const block of blocks) for (const tool of block.tools) ownerByTool.set(tool, block.owner);
  const forbidden = new Set(otherGroupNames.map(normalizeComparableName));
  const groupNames = new Set<string>();
  const assigned = new Set<string>();
  const groups: AutoGroupSuggestion[] = [];
  for (const raw of parsed.groups) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("模型返回了格式无效的分组");
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === "string" ? normalizeWhitespace(record.name) : "";
    const description = typeof record.description === "string" ? normalizeWhitespace(record.description) : "";
    if (!name || !description) throw new Error("模型返回了名称或描述为空的分组");
    const comparable = normalizeComparableName(name);
    if (forbidden.has(comparable)) throw new Error(`模型生成的名称“${name}”与现有分组重复`);
    if (groupNames.has(comparable)) throw new Error(`模型生成了重复的分组名称“${name}”`);
    groupNames.add(comparable);
    const subGroups = parseOwnerSubGroups(record.subGroups, record.tools, name, blockByOwner, ownerByTool, assigned);
    const tools = subGroups.flatMap((sub) => sub.tools);
    if (tools.length === 0) throw new Error(`分组“${name}”没有工具`);
    const loading = record.loading === "always" || record.loading === "ondemand" ? record.loading : undefined;
    groups.push({
      name,
      description,
      tools,
      ...(loading === undefined ? {} : { loading }),
      ...(subGroups.length === 0 ? {} : { subGroups }),
    });
  }
  if (groups.length === 0) throw new Error("模型没有生成任何有效分组，请手工分组或重试");
  const declared = parsed.ungrouped;
  if (declared !== undefined) {
    if (!Array.isArray(declared)) throw new Error("模型返回的 ungrouped 不是数组");
    for (const value of declared) {
      if (typeof value !== "string" || !value.trim()) throw new Error("模型返回了无效的未分组工具名");
      const tool = value.trim();
      if (!ownerByTool.has(tool)) throw new Error(`模型返回了未知工具“${tool}”`);
      if (assigned.has(tool)) throw new Error(`工具“${tool}”同时出现在分组和 ungrouped 中`);
    }
  }
  // Everything the model left out stays visible as ungrouped rather than lost,
  // and tools stage one could not attribute never vanish from the preview.
  const ungrouped = [
    ...ownerByTool.keys(),
    ...unownedCandidates,
  ].filter((tool, index, all) => !assigned.has(tool) && all.indexOf(tool) === index);
  return { groups, ungrouped };
}

function parseOwnerSubGroups(
  value: unknown,
  rawTools: unknown,
  groupName: string,
  blockByOwner: ReadonlyMap<string, ReadonlySet<string>>,
  ownerByTool: ReadonlyMap<string, string>,
  assigned: Set<string>,
): AutoGroupSubGroupSuggestion[] {
  if (value === undefined) {
    // A group may omit subGroups. Derive one block only when every member names
    // the same provider; a mixed group must be stated explicitly.
    if (!Array.isArray(rawTools) || rawTools.length === 0) return [];
    const tools = normalizeToolNames(rawTools, groupName);
    const owner = singleOwnerOf(tools, ownerByTool, groupName);
    claimTools(tools, assigned, groupName);
    return [{ owner, name: groupName, tools }];
  }
  if (!Array.isArray(value) || value.length === 0) throw new Error(`分组“${groupName}”的 subGroups 不是非空数组`);
  const out: AutoGroupSubGroupSuggestion[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`分组“${groupName}”包含格式无效的子组`);
    }
    const record = item as Record<string, unknown>;
    const owner = typeof record.owner === "string" ? record.owner.trim() : "";
    if (!owner || !blockByOwner.has(owner)) throw new Error(`分组“${groupName}”的子组引用了未知归属“${owner}”`);
    if (!Array.isArray(record.tools) || record.tools.length === 0) throw new Error(`分组“${groupName}”的子组没有工具`);
    const tools = normalizeToolNames(record.tools, groupName);
    const block = blockByOwner.get(owner) as ReadonlySet<string>;
    for (const tool of tools) {
      if (!block.has(tool)) throw new Error(`工具“${tool}”不属于归属“${owner}”`);
    }
    claimTools(tools, assigned, groupName);
    const name = normalizeWhitespace(typeof record.name === "string" ? record.name : owner);
    if (!name) throw new Error(`分组“${groupName}”的子组缺少名称`);
    const loading = record.loading === "always" || record.loading === "ondemand" ? record.loading : undefined;
    out.push({ owner, name, tools, ...(loading === undefined ? {} : { loading }) });
  }
  return out;
}

function normalizeToolNames(values: readonly unknown[], groupName: string): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`分组“${groupName}”包含无效工具名`);
    out.push(value.trim());
  }
  if (new Set(out).size !== out.length) throw new Error(`分组“${groupName}”包含重复工具`);
  return out;
}

function claimTools(tools: readonly string[], assigned: Set<string>, groupName: string): void {
  for (const tool of tools) {
    if (assigned.has(tool)) throw new Error(`工具“${tool}”被分到多个子组（分组“${groupName}”）`);
    assigned.add(tool);
  }
}

function singleOwnerOf(
  tools: readonly string[],
  ownerByTool: ReadonlyMap<string, string>,
  groupName: string,
): string {
  let owner: string | undefined;
  for (const tool of tools) {
    const candidate = ownerByTool.get(tool);
    if (candidate === undefined) throw new Error(`模型返回了未知工具“${tool}”`);
    if (owner === undefined) owner = candidate;
    else if (owner !== candidate) {
      throw new Error(`分组“${groupName}”的 tools 跨了多个归属，请用 subGroups 表达`);
    }
  }
  return owner as string;
}

export async function generateOwnerMerge(
  llm: LlmRuntimeLike,
  defaultModel: AgentDefaultModelLike,
  request: OwnerMergeRequest,
  timeoutMs = DEFAULT_AUTO_GROUP_TIMEOUT_MS,
): Promise<AutoGroupResult> {
  if (request.blocks.length === 0) throw new Error("当前没有可合并的归属块");
  const customPrompt = normalizeCustomPrompt(request.prompt);
  const prompt = customPrompt ?? buildOwnerMergePrompt(request);
  const selection = validateSelection(request.selection ?? defaultModel.currentSelection());
  const effectiveTimeoutMs = validateGenerationTimeout(timeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("tool-manager owner merge timed out"), effectiveTimeoutMs);
  try {
    const text = await collectModelText(llm, selection, prompt, controller.signal);
    return parseOwnerMergeResult(text, request.blocks, request.otherGroupNames, request.unowned);
  } catch (error) {
    throw generationError(error, controller.signal, "归属合并", effectiveTimeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The deterministic result used when no merge model is available or it fails.
 *
 * Returns both the provider blocks (so the page can say what stage one found)
 * and the one-provider-per-group result, so a fallback is never an error.
 */
export function ownerMergeFallback(
  tools: readonly ToolSchemaLike[],
  otherGroupNames: readonly string[] = [],
): { result: AutoGroupResult; blocks: OwnerToolBlock[]; unowned: string[] } {
  const blockSet = ownerBlocks(tools);
  return {
    result: autoGroupsByOwner(tools, otherGroupNames),
    blocks: blockSet.blocks,
    unowned: blockSet.unowned,
  };
}

/** A readable group label from a provider id or package specifier. */
function ownerNameOf(owner: string): string {
  if (owner === "mcp-resources") return "MCP 资源";
  if (owner.startsWith("mcp:")) return `MCP · ${owner.slice(4)}`;
  if (owner.startsWith("plugin:")) return owner.slice(7);
  const bare = owner.split("/").filter(Boolean).pop() ?? owner;
  return bare.replace(/^dsh-tool-/, "").replace(/^dsh-/, "") || bare;
}

export function parseAutoGroupResult(
  output: string,
  candidateNames: string[],
  otherGroupNames: string[],
): AutoGroupResult {
  const parsed = parseJsonRecord(output, "模型返回的自动分组结果");
  if (!Array.isArray(parsed.groups)) throw new Error("模型返回的自动分组结果缺少 groups 数组");
  const candidates = new Set(candidateNames);
  const forbidden = new Set(otherGroupNames.map(normalizeComparableName));
  const groupNames = new Set<string>();
  const assigned = new Set<string>();
  const groups: AutoGroupSuggestion[] = [];
  for (const raw of parsed.groups) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("模型返回了格式无效的分组");
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === "string" ? normalizeWhitespace(record.name) : "";
    const description = typeof record.description === "string" ? normalizeWhitespace(record.description) : "";
    if (!name || !description) throw new Error("模型返回了名称或描述为空的分组");
    const comparable = normalizeComparableName(name);
    if (forbidden.has(comparable)) throw new Error(`模型生成的名称“${name}”与现有分组重复`);
    if (groupNames.has(comparable)) throw new Error(`模型生成了重复的分组名称“${name}”`);
    groupNames.add(comparable);
    // A block-structured group may omit `tools`: the blocks then define membership.
    const rawTools = Array.isArray(record.tools)
      ? record.tools
      : Array.isArray(record.subGroups)
        ? record.subGroups.flatMap((sub) => {
            const subTools = (sub as Record<string, unknown> | null)?.tools;
            return Array.isArray(subTools) ? subTools : [];
          })
        : [];
    if (rawTools.length === 0) throw new Error(`分组“${name}”没有工具`);
    const names = rawTools.map((value) => {
      if (typeof value !== "string" || !value.trim()) throw new Error(`分组“${name}”包含无效工具名`);
      return value.trim();
    });
    if (new Set(names).size !== names.length) throw new Error(`分组“${name}”包含重复工具`);
    for (const toolName of names) {
      if (!candidates.has(toolName)) throw new Error(`模型返回了未知工具“${toolName}”`);
      if (assigned.has(toolName)) throw new Error(`工具“${toolName}”被分到多个组`);
      assigned.add(toolName);
    }
    const loading = record.loading === "always" || record.loading === "ondemand" || record.loading === "off"
      ? record.loading
      : undefined;
    const subGroups = parseSubGroups(record.subGroups, name, names);
    groups.push({
      name,
      description,
      tools: names,
      ...(loading === undefined ? {} : { loading }),
      ...(subGroups.length === 0 ? {} : { subGroups }),
    });
  }
  if (groups.length === 0) throw new Error("模型没有生成任何有效分组，请手工分组或重试");
  const declaredUngrouped = parsed.ungrouped === undefined ? [] : parsed.ungrouped;
  if (!Array.isArray(declaredUngrouped)) throw new Error("模型返回的 ungrouped 不是数组");
  const ungrouped = declaredUngrouped.map((value) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("模型返回了无效的未分组工具名");
    const name = value.trim();
    if (!candidates.has(name)) throw new Error(`模型返回了未知工具“${name}”`);
    if (assigned.has(name)) throw new Error(`工具“${name}”同时出现在分组和 ungrouped 中`);
    return name;
  });
  if (new Set(ungrouped).size !== ungrouped.length) throw new Error("ungrouped 中包含重复工具");
  const seenUngrouped = new Set(ungrouped);
  for (const name of candidateNames) {
    if (!assigned.has(name) && !seenUngrouped.has(name)) ungrouped.push(name);
  }
  return { groups, ungrouped };
}

/**
 * Read and validate one group's provider clusters.
 *
 * The blocks are presentation, so an absent value is fine; what must hold is
 * that every member belongs to the group and no member appears twice.
 */
function parseSubGroups(
  value: unknown,
  groupName: string,
  members: readonly string[],
): AutoGroupSubGroupSuggestion[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`分组“${groupName}”的 subGroups 不是数组`);
  const memberSet = new Set(members);
  const owners = new Set<string>();
  const used = new Set<string>();
  const out: AutoGroupSubGroupSuggestion[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`分组“${groupName}”包含格式无效的子组`);
    }
    const record = raw as Record<string, unknown>;
    if (!Array.isArray(record.tools) || record.tools.length === 0) {
      throw new Error(`分组“${groupName}”的子组没有工具`);
    }
    const tools = record.tools.map((item) => {
      if (typeof item !== "string" || !item.trim()) throw new Error(`分组“${groupName}”的子组包含无效工具名`);
      return item.trim();
    });
    for (const tool of tools) {
      if (!memberSet.has(tool)) throw new Error(`子组里的“${tool}”不属于分组“${groupName}”`);
      if (used.has(tool)) throw new Error(`工具“${tool}”出现在分组“${groupName}”的多个子组里`);
      used.add(tool);
    }
    const owner = typeof record.owner === "string" && record.owner.trim() ? record.owner.trim() : undefined;
    if (owner !== undefined) {
      if (owners.has(owner)) throw new Error(`分组“${groupName}”里同一插件出现了多个子组`);
      owners.add(owner);
    }
    const name = normalizeWhitespace(typeof record.name === "string" ? record.name : owner ?? "块");
    if (!name) throw new Error(`分组“${groupName}”的子组缺少名称`);
    const loading = record.loading === "always" || record.loading === "ondemand" ? record.loading : undefined;
    out.push({
      ...(owner === undefined ? {} : { owner }),
      name,
      tools,
      ...(loading === undefined ? {} : { loading }),
    });
  }
  return out;
}

export function parseGroupSuggestion(output: string): GroupSuggestion {
  const trimmed = output.trim();
  if (!trimmed) throw new Error("模型没有返回名称和描述");
  const record = parseJsonRecord(trimmed, "模型返回的分组建议");
  const name = typeof record.name === "string" ? normalizeWhitespace(record.name) : "";
  const description = typeof record.description === "string" ? normalizeWhitespace(record.description) : "";
  if (!name || !description) throw new Error("模型返回的名称或描述为空，请重试");
  return { name, description };
}

async function collectModelText(
  llm: LlmRuntimeLike,
  selection: ModelSelectionLike,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  const deltas = new Map<number, string>();
  const blocks = new Map<number, string>();
  let sawToolCall = false;
  let terminal: Extract<StreamChunkLike, { type: "finish" }> | undefined;
  const messageId = `tool-manager-suggestion-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for await (const chunk of llm.stream({
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    messages: [{
      id: messageId,
      role: "user",
      content: [{ type: "text", text: prompt }],
      source: { kind: "plugin", plugin: "dsh-tool-manager" },
    }],
    system: "你是工具目录编辑助手。严格按用户要求只返回 JSON。",
    temperature: 0.2,
    signal,
  })) {
    if (chunk.type === "text-delta") {
      deltas.set(chunk.index, (deltas.get(chunk.index) ?? "") + chunk.text);
    } else if (chunk.type === "block-start" && chunk.blockType === "tool-call") {
      sawToolCall = true;
    } else if (chunk.type === "block-end") {
      if (chunk.block?.type === "tool-call") sawToolCall = true;
      if (chunk.block?.type === "text" && typeof chunk.block.text === "string") {
        blocks.set(chunk.index, chunk.block.text);
      }
    } else if (chunk.type === "finish") {
      terminal = chunk;
    }
  }
  if (sawToolCall) throw new Error("模型返回了工具调用而不是分组建议，请重试");
  if (!terminal) throw new Error("模型响应未正常结束，请重试");
  if (terminal.reason?.kind === "error" || terminal.reason?.kind === "aborted") {
    throw new Error(terminal.reason.failure?.message || "模型生成失败，请重试");
  }
  const source = blocks.size > 0 ? blocks : deltas;
  return [...source.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join("");
}

export function validateGenerationTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error("timeoutMs must be an integer number of milliseconds");
  }
  if (value < MIN_GENERATION_TIMEOUT_MS || value > MAX_GENERATION_TIMEOUT_MS) {
    throw new Error(
      `timeoutMs must be between ${MIN_GENERATION_TIMEOUT_MS} and ${MAX_GENERATION_TIMEOUT_MS} milliseconds`,
    );
  }
  return value;
}

function generationError(
  error: unknown,
  signal: AbortSignal,
  operation: string,
  timeoutMs: number,
): Error {
  if (signal.aborted) {
    return new Error(`${operation}等待模型响应超过 ${Math.round(timeoutMs / 1_000)} 秒，请重试或增加超时时间。`);
  }
  if (error instanceof Error && (error.name === "AbortError" || /operation was aborted/i.test(error.message))) {
    return new Error(`${operation}被模型服务中止，请重试。`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function validateSelection(selection: ModelSelectionLike | undefined): ModelSelectionLike {
  if (!selection || typeof selection.provider !== "string" || !selection.provider.trim()
    || typeof selection.model !== "string" || !selection.model.trim()) {
    throw new Error("当前没有配置默认模型，无法自动生成");
  }
  return selection;
}

function parseJsonRecord(output: string, label: string): Record<string, unknown> {
  const candidate = unwrapJson(output.trim());
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new Error(`${label}不是有效 JSON，请重试`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}格式无效`);
  }
  return parsed as Record<string, unknown>;
}

function unwrapJson(value: string): string {
  const fence = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fence ? (fence[1] ?? "").trim() : value;
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalizeComparableName(value: string): string {
  return normalizeWhitespace(value).toLocaleLowerCase();
}
