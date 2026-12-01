/**
 * User-facing notices.
 *
 * A registry reload is invisible to the transcript when the tool-manager
 * re-attaches the Session, but when it cannot, the *person* has to know: the
 * Session silently lost its preset tools and no amount of model-side wording
 * helps. These notices are collected on the Host and rendered as a banner in
 * the Web UI, so the reader learns about it where they are actually looking.
 */
export interface UserNotice {
    id: string;
    /** Epoch milliseconds, for ordering and display. */
    at: number;
    /**
     * Which stage this notice describes: `reloading` is the transient "a registry
     * reload just happened, a repair is coming", `failed` is the durable "the
     * repair could not work, restart DSH". They share a Session and preset, so the
     * stage is part of the identity rather than a replacement.
     */
    kind: "reloading" | "failed" | "workspace-error";
    /** The Session that lost tools, when the notice is about one. */
    sessionId?: string;
    /** The preset it was running. */
    presetId?: string;
    workspacePath?: string;
    message: string;
}
export interface UserNoticeInput {
    kind: UserNotice["kind"];
    sessionId?: string;
    presetId?: string;
    workspacePath?: string;
    message: string;
}
/** In-memory notice box: one row per affected Session and preset. */
export declare class UserNotices {
    private readonly items;
    private sequence;
    /**
     * Record one notice, collapsing repeats of the same Session and preset.
     *
     * The runtime can attempt a repair more than once (each step retries), and a
     * banner that multiplies on every retry is noise; the message is the same.
     * @param input - what happened and to whom.
     * @returns the stored notice, or `undefined` when it was already present.
     */
    add(input: UserNoticeInput): UserNotice | undefined;
    /**
     * Drop a notice once its cause is gone.
     *
     * A `reloading` notice promises a repair, and a `failed` one claims the repair
     * cannot work; when the repair does succeed both are stale, so a late success
     * withdraws the whole story rather than leaving a "restart DSH" banner behind.
     * @param sessionId - the Session that was repaired.
     * @param presetId - the preset it was re-attached to.
     */
    settle(sessionId: string | undefined, presetId: string | undefined): void;
    /** Current notices, oldest first. */
    list(): readonly UserNotice[];
    /**
     * Dismiss notices the reader has seen.
     * @param ids - identifiers to drop; unknown ids are ignored.
     * @returns how many were dropped.
     */
    ack(ids: readonly string[]): number;
    /** Whether anything is waiting to be read. */
    get pending(): boolean;
}
/**
 * The Host-wide notice box.
 *
 * A plugin restart must not lose an unread notice, and the reader dismisses
 * through whichever instance is live at that moment.
 */
export declare function userNotices(): UserNotices;
//# sourceMappingURL=notices.d.ts.map