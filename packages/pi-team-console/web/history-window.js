// Decisions about the loaded window of an agent's history (no DOM, so they are unit tested).
//
// The feed shows a contiguous run of messages. Normally it ends at the newest message. After a jump to an old
// message it is a window in the middle (`hasNewer`), and it grows downward as the user scrolls.

/**
 * What to do with a live message from the hub.
 *  - "append": it follows the last loaded message, show it.
 *  - "count": the window does not reach the newest message, so showing it would leave a hole; count it.
 *  - "fetch": it is not the next message (one was missed), so load what follows the last loaded one.
 */
export function liveAction({ hasNewer, lastSeq }, message) {
	if (hasNewer) return "count";
	if (lastSeq !== undefined && message.seq > lastSeq + 1) return "fetch";
	return "append";
}

/**
 * After a page of newer messages: the hub says no more exist, but live messages that arrived in the meantime
 * were not shown. Ask again when the newest sequence seen is beyond the last loaded message.
 */
export function needsMoreNewer({ hasNewer, lastSeq, latestSeqSeen }) {
	return hasNewer || (lastSeq !== undefined && latestSeqSeen > lastSeq);
}

/** Whether to offer the "Latest" button: away from the newest message, or more than a screen above the bottom. */
export function showLatest({ hasNewer, distanceFromBottom, clientHeight }) {
	return hasNewer || distanceFromBottom > Math.max(clientHeight, 200);
}

export function latestLabel(newCount) {
	return newCount > 0 ? `↓ ${newCount > 99 ? "99+" : newCount} new` : "↓ Latest";
}

/** Whether more newer messages should be requested: scrolled near the bottom of a window that has more below. */
export function wantsNewer({ hasNewer, loading, distanceFromBottom, clientHeight }) {
	return hasNewer && !loading && distanceFromBottom < Math.max(clientHeight, 400);
}
