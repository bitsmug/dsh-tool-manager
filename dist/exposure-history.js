import { DISCOVERY_TOOL_NAME } from "./types.js";
/**
 * Rebuild the on-demand groups opened in one Session.
 *
 * The tool call/result log is the durable source of truth, and a fork's
 * inherited prefix counts: the child continues the same transcript, whose
 * `tool_list` result already told the model those tools are available for the
 * rest of the session. Hiding them again would contradict the history the
 * model reads, so a fork starts from the groups its shared prefix opened.
 * Groups the parent opened after the fork point are not in the child's log and
 * stay closed, as does every group on a Session that never opened one.
 *
 * `keepAfterCompaction` narrows that set at every completed compaction: the
 * replacement summary may have shadowed the `tool_list` results that justified
 * older openings, so only groups touched since the previous compaction stay
 * open, capped at the configured count. The whole log is replayed in order,
 * which makes a live prune and the restore after a restart compute the same
 * answer.
 */
export function restoredExposureNames(session, options = {}) {
    const fold = new ExposureFold(options);
    if (!session)
        return fold.names();
    for (let seq = 0; seq < session.seq; seq += 1) {
        const event = session.eventAt(seq);
        if (event !== undefined)
            fold.observe(event, seq);
    }
    return fold.names();
}
/**
 * One pass over a Session log, tracking which groups are open and how recently
 * each one was touched.
 *
 * Recency is the event seq, so it needs no clock and replays identically. A
 * member-tool call counts as the stronger "used" signal; a group that was only
 * ever opened keeps its opening time, which is also what a re-open refreshes.
 */
class ExposureFold {
    opened = new Map();
    /** Lowercased group name → canonical display name; absent without `groups`. */
    groupsByName;
    /** Tool name → its group, so a call can refresh that group's recency. */
    groupOfTool;
    limit;
    /** Seq of the previous completed compaction; activities at or before it are stale. */
    lastCompactionSeq = -1;
    /** Native `tool_list` calls awaiting their result: callId → requested group. */
    pendingOpens = new Map();
    /** Native member-tool calls awaiting their result: callId → canonical group. */
    pendingUses = new Map();
    constructor(options) {
        if (options.groups !== undefined) {
            const byName = new Map();
            const byTool = new Map();
            for (const group of options.groups) {
                byName.set(group.name.toLowerCase(), group.name);
                for (const tool of group.tools)
                    byTool.set(tool, group.name);
            }
            this.groupsByName = byName;
            this.groupOfTool = byTool;
        }
        const limit = options.keepAfterCompaction;
        this.limit = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0
            ? limit
            : undefined;
    }
    observe(event, seq) {
        switch (event.type) {
            case "tool/call":
                this.observeCall(event.data);
                return;
            case "tool/result":
                this.observeResult(event.data, seq);
                return;
            case "tool/ptc-dispatch":
                this.observePtcDispatch(event.data, seq);
                return;
            case "compaction/end":
                this.observeCompaction(event.data, seq);
                return;
            default:
                return;
        }
    }
    names() {
        return new Set([...this.opened.values()]
            .sort((left, right) => left.activity - right.activity)
            .map((entry) => entry.name));
    }
    observeCall(data) {
        const record = asRecord(data);
        if (!record || typeof record.callId !== "string" || typeof record.name !== "string")
            return;
        if (record.name === DISCOVERY_TOOL_NAME) {
            const value = fieldFromArguments(record.arguments, "group");
            if (value !== undefined)
                this.pendingOpens.set(record.callId, value);
            return;
        }
        const group = this.groupOfTool?.get(record.name);
        if (group !== undefined)
            this.pendingUses.set(record.callId, group);
    }
    observeResult(data, seq) {
        const settled = settledCall(asRecord(asRecord(data)?.message));
        if (settled === undefined)
            return;
        const opened = this.pendingOpens.get(settled.callId);
        if (opened !== undefined) {
            this.pendingOpens.delete(settled.callId);
            if (!settled.isError)
                this.touch(opened, seq);
            return;
        }
        const used = this.pendingUses.get(settled.callId);
        if (used === undefined)
            return;
        this.pendingUses.delete(settled.callId);
        if (!settled.isError)
            this.record(used, seq);
    }
    observePtcDispatch(data, seq) {
        const record = asRecord(data);
        if (!record || record.isError === true || typeof record.name !== "string")
            return;
        if (record.name === DISCOVERY_TOOL_NAME) {
            const value = fieldFromArguments(record.arguments, "group");
            if (value !== undefined)
                this.touch(value, seq);
            return;
        }
        const group = this.groupOfTool?.get(record.name);
        if (group !== undefined)
            this.record(group, seq);
    }
    /**
     * Apply the keep limit once per completed compaction.
     *
     * A failed attempt (`error` on `compaction/end`) leaves the transcript alone,
     * so it must not close anything and must not move the interval boundary. On a
     * completed compaction, only groups touched since the previous one are
     * candidates: a group that stayed open without being used or reopened during
     * the interval loses its justification in the compacted transcript and is
     * closed. Groups opened after this cut are not affected because they are not
     * in the map yet.
     */
    observeCompaction(data, seq) {
        const record = asRecord(data);
        if (!record || record.error !== undefined)
            return;
        if (this.limit === undefined)
            return;
        const prior = this.lastCompactionSeq;
        const candidates = [...this.opened.values()]
            .filter((entry) => entry.activity > prior)
            .sort((left, right) => right.activity - left.activity);
        const keep = new Set(candidates.slice(0, this.limit).map((entry) => entry.key));
        for (const entry of [...this.opened.values()]) {
            if (!keep.has(entry.key))
                this.opened.delete(entry.key);
        }
        this.lastCompactionSeq = seq;
    }
    /** Record a group by the name a `tool_list` call requested. */
    touch(requested, seq) {
        const name = this.resolve(requested);
        if (name !== undefined)
            this.record(name, seq);
    }
    resolve(requested) {
        const trimmed = requested.trim();
        if (!trimmed)
            return undefined;
        if (this.groupsByName === undefined)
            return trimmed;
        return this.groupsByName.get(trimmed.toLowerCase());
    }
    record(name, seq) {
        const key = name.toLowerCase();
        // Re-inserting moves the entry to the end, keeping insertion order equal to
        // recency without a second sort on every touch.
        this.opened.delete(key);
        this.opened.set(key, { key, name, activity: seq });
    }
}
/**
 * The call identity and error flag of one `tool/result` message.
 *
 * DSH stores its own tool message — `toolCallId` and `isError` on the message,
 * text/image blocks in `content` — while a provider-shaped message carries an
 * Anthropic-style `tool-result` block inside `content`. Read both, so restore
 * never depends on which one the Host wrote.
 */
function settledCall(message) {
    if (!message)
        return undefined;
    const source = asRecord(message.source);
    const direct = nonEmpty(message.toolCallId) ?? nonEmpty(source?.callId);
    if (direct !== undefined)
        return { callId: direct, isError: message.isError === true };
    const content = Array.isArray(message.content) ? message.content : [];
    const block = content.map(asRecord).find((item) => item?.type === "tool-result");
    const blockId = nonEmpty(block?.toolCallId);
    if (blockId === undefined)
        return undefined;
    return { callId: blockId, isError: block?.isError === true };
}
function nonEmpty(value) {
    return typeof value === "string" && value !== "" ? value : undefined;
}
function fieldFromArguments(value, field) {
    let args = value;
    if (typeof args === "string") {
        try {
            args = JSON.parse(args);
        }
        catch {
            return undefined;
        }
    }
    const raw = asRecord(args)?.[field];
    if (typeof raw !== "string")
        return undefined;
    const trimmed = raw.trim();
    return trimmed || undefined;
}
function asRecord(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return undefined;
    return value;
}
//# sourceMappingURL=exposure-history.js.map