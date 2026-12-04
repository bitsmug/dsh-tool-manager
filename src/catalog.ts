import { createHash, randomUUID } from "node:crypto";
import type { AgentLike } from "./dsh.js";
import { DISCOVERY_TOOL_NAME } from "./types.js";

export const CATALOG_SOURCE_KIND = "tool-manager-catalog";

/** One provider cluster the model may open on its own. */
export interface CatalogSubGroup {
  name: string;
  tools: string[];
  loading?: "always" | "ondemand" | "off";
}

export interface CatalogEntry {
  name: string;
  description: string;
  tools: string[];
  /** Present when the group is split into provider clusters. */
  subGroups?: CatalogSubGroup[];
}

export interface CatalogHistory {
  published: boolean;
  visibleDigest?: string;
  /**
   * Set when a compaction narrowed the opened groups: the catalog itself did
   * not change, but the model has to be told that reopened names were reset, so
   * the same catalog is published again with one extra sentence.
   */
  reset?: boolean;
  /** Explain a reset caused by a changed workspace policy, not compaction. */
  resetReason?: "workspace";
}

export interface CatalogUserMessage {
  id: string;
  role: "user";
  content: Array<{ type: "text"; text: string }>;
  source: {
    kind: typeof CATALOG_SOURCE_KIND;
    form: "catalog";
    entries: CatalogEntry[];
    update?: true;
  };
}

export interface EnterDecision {
  kind: "enter";
  messages: CatalogUserMessage[];
}

export function catalogEntriesFromGroups(
  groups: ReadonlyArray<{
    name: string;
    description?: string;
    tools: readonly string[];
    loading?: "always" | "ondemand" | "off";
    subGroups?: ReadonlyArray<{
      name: string;
      tools: readonly string[];
      loading?: "always" | "ondemand" | "off";
    }>;
  }>,
): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const group of groups) {
    const loading = group.loading ?? "ondemand";
    if (loading === "off" || group.tools.length === 0) continue;
    const subGroups: CatalogSubGroup[] = (group.subGroups ?? [])
      .filter((sub) => sub.tools.length > 0)
      .map((sub) => ({
        name: sub.name,
        tools: [...sub.tools],
        ...(sub.loading === undefined ? {} : { loading: sub.loading }),
      }));
    if (loading === "ondemand") {
      entries.push({
        name: group.name,
        description: group.description ?? "",
        tools: [...group.tools],
        ...(subGroups.length === 0 ? {} : { subGroups }),
      });
      continue;
    }
    // An "always" group is already declared; only its on-demand sub-groups are
    // worth opening, so that is all the catalog offers.
    const openable = subGroups.filter((sub) => (sub.loading ?? "ondemand") === "ondemand");
    if (openable.length === 0) continue;
    entries.push({
      name: group.name,
      description: group.description ?? "",
      tools: openable.flatMap((sub) => sub.tools),
      subGroups: openable,
    });
  }
  return entries;
}

export function digestCatalogEntries(entries: readonly CatalogEntry[]): string {
  const canonical = entries
    .map((entry) => JSON.stringify(
      (entry.subGroups ?? []).length === 0
        ? [entry.name, entry.description, entry.tools]
        : [entry.name, entry.description, entry.tools,
            (entry.subGroups ?? []).map((sub) => [sub.name, sub.loading ?? "ondemand", sub.tools])],
    ))
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

export function renderCatalogText(entries: readonly CatalogEntry[], update: boolean, reset = false, resetReason?: "workspace"): string {
  const body = [
    "<available_tool_groups>",
    ...entries.map(renderCatalogLine),
    "</available_tool_groups>",
  ];
  if (!update) {
    return [
      "<system-reminder>",
      "Some tools are organized into on-demand groups and can be opened when needed.",
      "",
      ...body,
      "",
      `Call ${DISCOVERY_TOOL_NAME}({ group: "<name>" }) to open one group. All tools in that group become available for the rest of this session. Use the exact group name from this catalog.`,
      "</system-reminder>",
    ].join("\n");
  }
  const availability = entries.length === 0
    ? [
        `No on-demand tool groups are currently available through the ${DISCOVERY_TOOL_NAME} tool. Do not use names from earlier tool-group catalogs.`,
      ]
    : [
        `Use only names in this replacement catalog. Call ${DISCOVERY_TOOL_NAME}({ group: "<name>" }) to open one group. All tools in that group become available for the rest of this session.`,
      ];
  return [
    "<system-reminder>",
    "The on-demand tool group catalog changed. This complete catalog replaces every earlier tool-group list in this session:",
    "",
    ...body,
    "",
    ...availability,
    ...(reset
      ? [
          resetReason === "workspace"
            ? `The workspace tool policy changed, so previously opened groups were reset. Call ${DISCOVERY_TOOL_NAME}({ group: "<name>" }) again to reopen one.`
            : `The session was compacted, so some groups opened earlier were reset. Call ${DISCOVERY_TOOL_NAME}({ group: "<name>" }) again to reopen one.`,
        ]
      : []),
    "</system-reminder>",
  ].join("\n");
}

export function renderCatalogMessage(
  entries: readonly CatalogEntry[],
  update: boolean,
  reset = false,
  resetReason?: "workspace",
): CatalogUserMessage {
  const message: CatalogUserMessage = {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: renderCatalogText(entries, update, reset, resetReason) }],
    source: {
      kind: CATALOG_SOURCE_KIND,
      form: "catalog",
      entries: entries.map((entry) => ({ ...entry, tools: [...entry.tools] })),
      ...(update ? { update: true } : {}),
    },
  };
  Object.freeze(message.content[0]);
  Object.freeze(message.content);
  Object.freeze(message.source.entries);
  Object.freeze(message.source);
  return Object.freeze(message);
}

export function readCatalogEntries(source: unknown): CatalogEntry[] | undefined {
  if (source === null || typeof source !== "object") return undefined;
  const record = source as { kind?: unknown; entries?: unknown };
  if (record.kind !== CATALOG_SOURCE_KIND) return undefined;
  if (!Array.isArray(record.entries)) return undefined;
  const readable: CatalogEntry[] = [];
  for (const entry of record.entries) {
    if (entry === null || typeof entry !== "object") return undefined;
    const { name, description, tools, subGroups } = entry as {
      name?: unknown;
      description?: unknown;
      tools?: unknown;
      subGroups?: unknown;
    };
    if (typeof name !== "string" || name === "" || typeof description !== "string") return undefined;
    if (tools !== undefined && (!Array.isArray(tools) || tools.some((tool) => typeof tool !== "string"))) {
      return undefined;
    }
    // Sub-groups are part of the published digest, so they must survive the
    // read-back; dropping them here made every step look like a catalog change.
    let readSubGroups: CatalogSubGroup[] | undefined;
    if (subGroups !== undefined) {
      if (!Array.isArray(subGroups)) return undefined;
      readSubGroups = [];
      for (const raw of subGroups) {
        if (raw === null || typeof raw !== "object") return undefined;
        const sub = raw as { name?: unknown; tools?: unknown; loading?: unknown };
        if (typeof sub.name !== "string" || sub.name === "") return undefined;
        if (!Array.isArray(sub.tools) || sub.tools.some((tool) => typeof tool !== "string")) return undefined;
        const loading = sub.loading === "always" || sub.loading === "ondemand" || sub.loading === "off"
          ? sub.loading
          : undefined;
        readSubGroups.push({
          name: sub.name,
          tools: [...sub.tools],
          ...(loading === undefined ? {} : { loading }),
        });
      }
    }
    readable.push({
      name,
      description,
      tools: tools === undefined ? [] : [...tools],
      ...(readSubGroups === undefined || readSubGroups.length === 0 ? {} : { subGroups: readSubGroups }),
    });
  }
  return readable;
}

export function catalogHistory(agent: AgentLike): CatalogHistory {
  const session = agent.session;
  if (!session) return { published: false };
  const visible = new Set(session.surface?.nodes ?? []);
  let published = false;
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    const event = session.eventAt(index);
    if (event === undefined) continue;
    if (event.type !== "user/message") continue;
    const data = asRecord(event.data);
    const entries = readCatalogEntries(data?.source);
    if (entries === undefined) continue;
    const digest = digestCatalogEntries(entries);
    published = true;
    if (visible.has(event.seq)) {
      return { visibleDigest: digest, published };
    }
  }
  return { published };
}

export function catalogMessage(
  messages: readonly unknown[],
): { message: CatalogUserMessage; entries: CatalogEntry[] } | undefined {
  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    const entries = readCatalogEntries(record.source);
    if (entries === undefined) continue;
    return { message: message as CatalogUserMessage, entries };
  }
  return undefined;
}

export function applyCatalogDecision<T>(
  decision: T,
  entries: readonly CatalogEntry[],
  history: CatalogHistory,
): T {
  if (!isEnterDecision(decision)) return decision;
  const messages = decision.messages;
  const digest = digestCatalogEntries(entries);
  const existing = catalogMessage(messages);
  // A reset publishes the catalog again on purpose: the digest is unchanged,
  // but the model has to learn that groups it opened earlier were closed.
  const reset = history.reset === true;
  if (!reset && history.visibleDigest === digest) {
    return existing === undefined
      ? decision
      : { ...decision, messages: messages.filter((message) => message.id !== existing.message.id) };
  }
  if (!reset && existing !== undefined && digestCatalogEntries(existing.entries) === digest) return decision;
  if (!history.published && entries.length === 0) {
    return existing === undefined
      ? decision
      : { ...decision, messages: messages.filter((message) => message.id !== existing.message.id) };
  }
  const catalog = renderCatalogMessage(entries, history.published, reset, history.resetReason);
  return {
    ...decision,
    messages: existing === undefined
      ? [...messages, catalog]
      : messages.map((message) => message.id === existing.message.id ? catalog : message),
  };
}

export function renderCatalogLine(entry: CatalogEntry): string {
  const heading = `- ${escapeText(entry.name)} (${entry.tools.length} tools)${entry.description ? `: ${escapeText(entry.description)}` : ""}`;
  const lines = [`${heading}\n  Tools: ${entry.tools.map(escapeText).join(", ")}`];
  const subGroups = entry.subGroups ?? [];
  if (subGroups.length > 0) {
    const rendered = subGroups.map((sub) => `${escapeText(sub.name)}(${sub.tools.length})${sub.loading === "always" ? "[always]" : ""}`);
    lines.push(`  Sub-groups: ${rendered.join(" | ")}`);
  }
  return lines.join("\n");
}

function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Whether a model-step decision is the "enter" shape this plugin decorates. */
export function isEnterDecision(value: unknown): value is EnterDecision {
  if (value === null || typeof value !== "object") return false;
  const record = value as { kind?: unknown; messages?: unknown };
  return record.kind === "enter" && Array.isArray(record.messages);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
