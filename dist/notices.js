/** How many unacknowledged notices to keep before dropping the oldest. */
const LIMIT = 20;
/**
 * The one notice box per Host, kept on the global object.
 *
 * This plugin declares `agentPresets` in `inject`, so DSH restarts it whenever
 * the registry is replaced — the very moment a notice matters. An instance-local
 * box would drop the banner exactly when the reader needs to see it.
 */
const BOX_KEY = Symbol.for("dsh-tool-manager.notice-box");
function sharedBox() {
    const holder = globalThis;
    holder[BOX_KEY] ??= new UserNotices();
    return holder[BOX_KEY];
}
/** In-memory notice box: one row per affected Session and preset. */
export class UserNotices {
    items = [];
    sequence = 0;
    /**
     * Record one notice, collapsing repeats of the same Session and preset.
     *
     * The runtime can attempt a repair more than once (each step retries), and a
     * banner that multiplies on every retry is noise; the message is the same.
     * @param input - what happened and to whom.
     * @returns the stored notice, or `undefined` when it was already present.
     */
    add(input) {
        const duplicate = this.items.find((item) => (item.kind === input.kind
            && item.sessionId === input.sessionId
            && item.presetId === input.presetId
            && item.workspacePath === input.workspacePath));
        if (duplicate !== undefined)
            return undefined;
        this.sequence += 1;
        const notice = {
            id: `notice-${this.sequence}`,
            at: Date.now(),
            kind: input.kind,
            message: input.message,
            ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
            ...(input.presetId === undefined ? {} : { presetId: input.presetId }),
            ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
        };
        this.items.push(notice);
        if (this.items.length > LIMIT)
            this.items.splice(0, this.items.length - LIMIT);
        return notice;
    }
    /**
     * Drop a notice once its cause is gone.
     *
     * A `reloading` notice promises a repair, and a `failed` one claims the repair
     * cannot work; when the repair does succeed both are stale, so a late success
     * withdraws the whole story rather than leaving a "restart DSH" banner behind.
     * @param sessionId - the Session that was repaired.
     * @param presetId - the preset it was re-attached to.
     */
    settle(sessionId, presetId) {
        for (let index = this.items.length - 1; index >= 0; index -= 1) {
            const item = this.items[index];
            if (item.kind === "workspace-error" || item.sessionId !== sessionId || item.presetId !== presetId)
                continue;
            this.items.splice(index, 1);
        }
    }
    /** Current notices, oldest first. */
    list() {
        return this.items;
    }
    /**
     * Dismiss notices the reader has seen.
     * @param ids - identifiers to drop; unknown ids are ignored.
     * @returns how many were dropped.
     */
    ack(ids) {
        const wanted = new Set(ids);
        let dropped = 0;
        for (let index = this.items.length - 1; index >= 0; index -= 1) {
            if (!wanted.has(this.items[index].id))
                continue;
            this.items.splice(index, 1);
            dropped += 1;
        }
        return dropped;
    }
    /** Whether anything is waiting to be read. */
    get pending() {
        return this.items.length > 0;
    }
}
/**
 * The Host-wide notice box.
 *
 * A plugin restart must not lose an unread notice, and the reader dismisses
 * through whichever instance is live at that moment.
 */
export function userNotices() {
    return sharedBox();
}
//# sourceMappingURL=notices.js.map