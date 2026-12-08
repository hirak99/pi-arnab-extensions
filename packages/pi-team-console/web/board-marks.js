// Which marks the board lists for a tab. The board is the viewer's to-do list: a flag or highlight addressed to
// other people stays in the chat (muted there) but never appears here. A mark counts as for you unless the hub
// said otherwise (`forYou: false`), so one with no addressees, or addressed to everyone, is on every board.

/** @param {Array<{kind: string, state: string, forYou?: boolean, owner?: string}>} marks
 *  @param {string} tab all | flags | highlights | mine | cleared
 *  @param {string | undefined} userId the viewer */
export function boardMarks(marks, tab, userId) {
	const mine = (m) => m.kind !== "bookmark" || !m.owner || !userId || m.owner === userId;
	const forMe = (m) => m.forYou !== false;
	const set = (kind) => marks.filter((m) => m.kind === kind && m.state === "set" && mine(m) && forMe(m));
	if (tab === "flags") return set("flag");
	if (tab === "highlights") return set("highlight");
	if (tab === "mine") return set("bookmark");
	if (tab === "cleared") return marks.filter((m) => m.state === "cleared" && mine(m) && forMe(m));
	return marks.filter((m) => m.state === "set" && mine(m) && forMe(m));
}
