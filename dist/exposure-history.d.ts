import type { AgentSessionLike } from "./dsh.js";
import { type ResolvedGroupView } from "./types.js";
/**
 * How the exposure fold reads one Session log.
 */
export interface ExposureHistoryOptions {
    /**
     * The preset's active on-demand groups.
     *
     * Supplying them lets the fold attribute member-tool calls to their group and
     * drop a name that no longer names a group. Without them only `tool_list`
     * opens are recovered, keyed by the requested name — the historical
     * behaviour, still used by callers that only need the opened names.
     */
    groups?: readonly ResolvedGroupView[];
    /**
     * Groups kept open after each completed compaction, in most-recently-used
     * order. Absent keeps every group the Session ever opened.
     *
     * Recency is scoped to the current compaction interval: at each compaction a
     * group survives only when it was opened, reopened or used since the previous
     * compaction. A group that merely stayed open through an interval is closed
     * at the next compaction, because the compacted history no longer carries
     * the call that justified it.
     */
    keepAfterCompaction?: number;
}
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
export declare function restoredExposureNames(session: AgentSessionLike | undefined, options?: ExposureHistoryOptions): Set<string>;
//# sourceMappingURL=exposure-history.d.ts.map