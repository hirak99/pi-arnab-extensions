// Shared client state, WebSocket send helper, and a tiny event bus.

export const store = {
	/** Which status list is open under the status bar: "jobs", "watches", "subagents", "tasks" or null. */
	runOpen: null,
	user: null,
	agents: [],
	/** Server stats sources from the hub; empty when none are configured. */
	stats: [],
	teams: [],
	selected: localStorage.getItem("pi-team-console.selected") || null,
	messages: [],
	marks: [],
	markIndex: new Map(), // messageId -> { flag, highlight, bookmark }
	hasMore: false,
	loadingOlder: false,
	/** The loaded messages stop before the newest (after a jump to an old message); scrolling down loads more. */
	hasNewer: false,
	loadingNewer: false,
	/** Messages that arrived while the newest were not shown (a window, or scrolled up). */
	newCount: 0,
	latestSeqSeen: 0,
	/** A jump to a message that is not loaded: { id, fromBoard } until the hub answers. */
	pendingJump: null,
	loaded: false,
	filters: { team: "All", needs: false, unread: false, q: "" },
	mutedOpen: false, // the sidebar's Muted section is expanded
	quote: null, // { messageId, title, flagged }
	clearFlagOnReply: true,
	expanded: new Set(), // message ids the user unfolded
	openTool: null, // id of the tool chip or note whose details are open (one at a time)
	shownMsg: null, // message whose hover actions are pinned open (touch)
	boardTab: "all",
	users: new Map(), // user id -> display name
	userCount: 0, // configured users, from the hub (0 until hello)
	openedKey: null, // agent key the hub was last told to open on this socket
};

const handlers = new Map();
export function on(event, fn) {
	if (!handlers.has(event)) handlers.set(event, []);
	handlers.get(event).push(fn);
}
export function emit(event, arg) {
	for (const fn of handlers.get(event) ?? []) fn(arg);
}

let socket = null;
export function setSocket(s) {
	socket = s;
}
export function send(msg) {
	if (!socket || socket.readyState !== WebSocket.OPEN) return false;
	socket.send(JSON.stringify(msg));
	return true;
}

export const selectedAgent = () => store.agents.find((a) => a.key === store.selected);
export const agentLabel = (a) => (a ? a.alias || a.name : "");

export function toast(text) {
	const el = document.getElementById("toast");
	el.textContent = text;
	el.hidden = false;
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => (el.hidden = true), 3200);
}

/** Display name for a user id seen in messages/marks ("agent" means the agent). */
export function nameOf(id) {
	if (!id) return "";
	if (id === "agent") return agentLabel(selectedAgent()) || "agent";
	if (store.user && id === store.user.id) return store.user.displayName;
	return store.users.get(id) || id;
}

/** Replace the mark list and rebuild the per-message index. */
export function setMarks(list) {
	store.marks = list;
	store.markIndex = new Map();
	for (const mark of list) {
		if (mark.kind === "bookmark" && (mark.state !== "set" || (mark.owner && store.user && mark.owner !== store.user.id))) continue;
		const slot = store.markIndex.get(mark.messageId) ?? {};
		if (mark.kind === "flag") {
			// A set flag beats a cleared one.
			if (!slot.flag || (slot.flag.state === "cleared" && mark.state === "set")) slot.flag = mark;
		} else if (mark.kind === "highlight") {
			if (mark.state === "set") slot.highlight = mark;
		} else slot.bookmark = mark;
		store.markIndex.set(mark.messageId, slot);
	}
}

export function mergeMarks(extra) {
	const byId = new Map(store.marks.map((m) => [m.id, m]));
	for (const m of extra) byId.set(m.id, m);
	setMarks([...byId.values()]);
}

export function noteAuthors(messages) {
	for (const m of messages) if (m.author) store.users.set(m.author.id, m.author.name);
}

/** Select an agent: reset per-agent state and ask the hub for its history. */
export function selectAgent(key) {
	if (key === store.selected && store.loaded) {
		document.body.classList.remove("show-agents");
		return;
	}
	emit("beforeSelect", store.selected);
	store.selected = key;
	if (key) localStorage.setItem("pi-team-console.selected", key);
	else localStorage.removeItem("pi-team-console.selected");
	store.messages = [];
	store.marks = [];
	store.markIndex = new Map();
	store.hasMore = false;
	store.loadingOlder = false;
	store.hasNewer = false;
	store.loadingNewer = false;
	store.newCount = 0;
	store.latestSeqSeen = 0;
	store.pendingJump = null;
	store.loaded = false;
	store.quote = null;
	store.shownMsg = null;
	if (key) {
		document.body.classList.remove("show-agents", "show-board");
		if (send({ type: "open", agentKey: key })) store.openedKey = key;
	} else {
		store.openedKey = null;
		document.body.classList.remove("show-board");
	}
	emit("select", key);
}
