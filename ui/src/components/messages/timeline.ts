// timeline.ts — the bounded message timeline: MessageList and its immutable
// MessageRow leaf. Absorbs MessageList.ts and MessageRow.ts.

import m from "../../mithril.js";
import type * as Mithril from "mithril";
import type { Entry, EntryWindow, Store } from "../../store/state.js";
import { formatClock } from "../../lib/format.js";
import { pure } from "../../render.js";
import { CharacterLink } from "../presence/character.js";
import { useStore, useView } from "../../context.js";
import { isEditable } from "../../lib/dom.js";
import { deferFrame, request } from "../../render.js";
import { loadNewer, loadOlder } from "../../store/commands.js";
import { convScopeKey, dialogOpen, type View } from "../../store/state.js";
import {
	captureAnchor,
	isPinned,
	restoreAnchor,
	rowsStale,
	shouldDeferRows,
	timelineScrollAction,
} from "./timelineScroll.js";


// ==========================================================================
// MessageRow.ts
// ==========================================================================
// MessageRow: one timeline entry. Content arrives as sanitized HTML from the
// core; the speaker's gender color resolves once presence is known (F-Chat
// never changes a character's gender while it is online, so this cannot drift).
// The entry body is static, but the record changes identity when the send state
// changes (pending -> sent/failed), which is why the pure check compares both
// the entry reference and the gender. See render.ts.

export interface MessageRowAttrs {
	entry: Entry;
	/** speaker's gender, from presence; drives the name color. */
	gender?: string;
}

const RawMessageRow: Mithril.Component<MessageRowAttrs> = {
	view: ({ attrs }) => {
		const e = attrs.entry;
		return m("div.msg", { key: e.id, class: rowClass(e), "data-entry": e.id }, [
			m("div.msg-body", [
				m(CharacterLink, {
					name: e.speaker,
					gender: attrs.gender,
					class: "msg-speaker",
				}),
				m.trust(e.html),
			]),
			m("div.msg-meta", [
				m("span.msg-time", { "data-entry": e.id }, formatClock(e.time)),
				stateMark(e),
			]),
		]);
	},
};

/** MessageRow: one timeline entry. The body is immutable HTML and the Entry
 * record is replaced wholesale on any change (send state included), so entry
 * reference equality is a complete check; gender is the only field read from
 * outside the entry. */
export const MessageRow: Mithril.Component<MessageRowAttrs> = pure(
	RawMessageRow,
	(next, prev) => next.entry === prev.entry && next.gender === prev.gender,
);

interface CachedMessageRow {
	entry: Entry;
	gender: string | undefined;
	vnode: Mithril.Vnode<MessageRowAttrs, {}>;
}

/** MessageRowCache reconciles the timeline's row vnodes against the window's
 * entries. A row is reused while its entry reference and speaker gender are
 * unchanged; a live append builds one row and a trim drops one, instead of
 * rebuilding up to WINDOW rows per message. */
export class MessageRowCache {
	private cache = new Map<string, CachedMessageRow>();
	private list: Mithril.Vnode<MessageRowAttrs, {}>[] = [];

	/** sync returns the row vnode list for `items`, reusing cached vnodes. The
	 * returned array keeps its identity when no row or order changed. */
	sync(
		items: readonly Entry[],
		genderOf: (speaker: string) => string | undefined,
	): Mithril.Vnode<MessageRowAttrs, {}>[] {
		const keep = new Set<string>();
		const next: Mithril.Vnode<MessageRowAttrs, {}>[] = [];
		let changed = false;
		for (const entry of items) {
			keep.add(entry.id);
			const gender = genderOf(entry.speaker);
			const cached = this.cache.get(entry.id);
			if (
				cached !== undefined &&
				cached.entry === entry &&
				cached.gender === gender
			) {
				next.push(cached.vnode);
				continue;
			}
			const vnode = m(MessageRow, { key: entry.id, entry, gender });
			this.cache.set(entry.id, { entry, gender, vnode });
			next.push(vnode);
			changed = true;
		}
		if (this.cache.size !== keep.size) {
			for (const id of [...this.cache.keys()]) {
				if (!keep.has(id)) {
					this.cache.delete(id);
				}
			}
			changed = true;
		}
		if (!changed && sameVNodeList(this.list, next)) {
			return this.list;
		}
		this.list = next;
		return next;
	}

	/** reset empties the cache on a conversation switch. */
	reset(): void {
		this.cache.clear();
		this.list = [];
	}
}

function sameVNodeList(
	a: readonly Mithril.Vnode<MessageRowAttrs, {}>[],
	b: readonly Mithril.Vnode<MessageRowAttrs, {}>[],
): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
}

function rowClass(e: Entry): string {
	let cls = `kind-${e.kind}`;
	if (e.self === true) {
		cls += " is-self";
	}
	if (e.send !== undefined) {
		cls += ` is-${e.send}`;
	}
	return cls;
}

function stateMark(e: Entry): Mithril.Vnode | null {
	if (e.send === "pending") {
		return m("span.msg-state", { title: "Sending…" }, "…");
	}
	if (e.send === "failed") {
		return m(
			"span.msg-state.msg-state-failed",
			{ title: e.error ?? "Send failed" },
			"!",
		);
	}
	return null;
}

// ==========================================================================
// MessageList.ts
// ==========================================================================
// MessageList: the bounded timeline of the active conversation. Sole scroll
// owner: it tracks whether the view is pinned to the bottom (and records that
// in View.msgPinned for apply.ts) and silently pages newer entries back in when
// the view returns to the bottom. Unread is owned by the client (store/unread).
//
// Older paging anchors on the first visible row's data-entry id, so prepending
// (and the newest-edge trim that follows) never moves the user's place.
//
// Performance: the rendered row vnodes are reconciled per entry (reusing
// unchanged vnodes via MessageRowCache), and a window mutation or gender
// change rebuilds only the affected rows instead of the whole capped window.

/** Mithril lets a handler suppress its automatic redraw with `redraw = false`. */
type MithrilEvent = Event & { redraw?: boolean };

export const MessageList: Mithril.Component = {
	oninit: (vnode) => {
		const state = vnode.state as ListState;
		state.pinned = true;
		state.loadingOlder = false;
		state.loadingNewer = false;
		state.lastKey = undefined;
		state.ackShown = false;
		state.deferred = false;
		state.deferTimer = undefined;
		state.rows = [];
		state.rowsCharactersRev = undefined;
		state.rowCache = new MessageRowCache();
		state.onscroll = (e: Event) => {
			const ev = e as MithrilEvent;
			if (state.loadingOlder) {
				ev.redraw = false;
				return;
			}
			const el = e.target as HTMLElement;
			const pinned = isPinned(el.scrollTop, el.clientHeight, el.scrollHeight);
			if (pinned === state.pinned) {
				// Nothing to repaint: suppress Mithril's automatic redraw.
				ev.redraw = false;
				return;
			}
			state.pinned = pinned;
			const { refView, refSession, refKey } = state;
			if (
				refView !== undefined &&
				refSession !== undefined &&
				refKey !== undefined
			) {
				refView.msgPinned[convScopeKey(refSession, refKey)] = pinned;
			}
			// Mithril redraws after the handler.
		};
	},
	oncreate: (vnode) => {
		const state = vnode.state as ListState;
		const el = vnode.dom as HTMLElement;
		state.el = el;
		state.onKey = (e: KeyboardEvent) => handlePageKey(state, e);
		document.addEventListener("keydown", state.onKey);
		if (!state.pinned || state.deferred) {
			// A deferred mount has no rows yet; leave scrolledWin/Rev unset so the
			// post-deferral onupdate scrolls to the live edge once they land.
			return;
		}
		// First paint: jump to the live edge without waiting for a redraw.
		el.scrollTop = el.scrollHeight;
		const win = currentWindow(state);
		state.scrolledWin = win;
		state.scrolledRev = win?.rev;
	},
	onremove: (vnode) => {
		const state = vnode.state as ListState;
		if (state.onKey !== undefined) {
			document.removeEventListener("keydown", state.onKey);
		}
		if (state.deferTimer !== undefined) {
			window.clearTimeout(state.deferTimer);
		}
	},
	onupdate: (vnode) => {
		const state = vnode.state as ListState;
		const el = vnode.dom as HTMLElement;
		state.el = el;

		const win = currentWindow(state);
		if (win === undefined) {
			return;
		}
		const rev = win.rev;

		const action = timelineScrollAction({
			hasAnchor: state.anchorId !== undefined,
			pinned: state.pinned,
			deferred: state.deferred,
			win,
			scrolledWin: state.scrolledWin,
			rev,
			scrolledRev: state.scrolledRev,
		});
		if (action === "restore-anchor") {
			restoreAnchor(el, state);
			state.anchorId = undefined;
		} else if (action === "scroll-edge") {
			// Keep the live edge in view, but only when the window changed; see
			// timelineScrollAction.
			el.scrollTop = el.scrollHeight;
			state.scrolledWin = win;
			state.scrolledRev = rev;
		}

		// Silent auto-refill: at the bottom, page in anything that arrived while
		// the view was scrolled up. Repeat per redraw until caught up. An empty
		// window has no newestSeq to resume from; loadNewer reports whether it
		// actually changed the window so its completion never loops a redraw.
		const { refStore, refSession, refKey } = state;
		if (
			state.pinned &&
			win.hasNewer &&
			win.newestSeq !== undefined &&
			!state.loadingNewer &&
			refStore !== undefined &&
			refSession !== undefined &&
			refKey !== undefined
		) {
			state.loadingNewer = true;
			void loadNewer(refStore, refSession, refKey).then((changed) => {
				state.loadingNewer = false;
				if (changed) {
					request();
				}
			});
		}
	},
	view: (vnode) => {
		const store = useStore();
		const view = useView();
		const state = vnode.state as ListState;

		const session = view.activeSession;
		const key = session === null ? undefined : view.activeConv[session];
		const win =
			session === null || key === undefined
				? undefined
				: store.entries[session]?.[key];

		state.refStore = store;
		state.refView = view;
		state.refSession = session ?? undefined;
		state.refKey = key;

		// Reset pinning when the conversation changes; a fresh mount takes its
		// own acknowledgement frame, so ackShown restarts too.
		if (key !== state.lastKey) {
			state.lastKey = key;
			state.pinned = true;
			state.scrolledWin = undefined;
			state.scrolledRev = undefined;
			state.ackShown = false;
			state.deferred = false;
			state.rowsWin = undefined;
			state.rowsRev = undefined;
			state.rowsCharactersRev = undefined;
			state.rows = [];
			state.rowCache.reset();
			if (session !== null && key !== undefined) {
				view.msgPinned[convScopeKey(session, key)] = true;
			}
		}

		// An absent window shows the loading placeholder, which is itself the
		// acknowledgement frame: the row mount that follows is already a later
		// frame, so it is not deferred again.
		if (win === undefined) {
			state.ackShown = true;
			state.deferred = false;
		}

		// Reconcile row vnodes only when the window actually changed or presence
		// changed a speaker's gender. A large window already present on the
		// acknowledgement frame is withheld for one frame so the shell paints
		// before the rows; deferFrame then triggers the build a frame later.
		const windowStale =
			win !== undefined && rowsStale(state.rowsWin, state.rowsRev, win);
		const genderStale =
			win !== undefined && state.rowsCharactersRev !== store.charactersRev;
		if (win !== undefined && (windowStale || genderStale)) {
			if (windowStale && shouldDeferRows(state.ackShown, win.items.length)) {
				state.ackShown = true;
				state.deferred = true;
				state.deferTimer = deferFrame(() => {
					state.deferTimer = undefined;
					request();
				});
			} else {
				state.ackShown = true;
				state.deferred = false;
				state.rowsWin = win;
				state.rowsRev = win.rev;
				state.rowsCharactersRev = store.charactersRev;
				state.rows = state.rowCache.sync(
					win.items,
					(speaker) => store.characters[speaker]?.gender,
				);
			}
		}

		const deferring = state.deferred;

		const olderButton =
			win !== undefined && win.hasOlder
				? m(
						"button.load-older",
						{
							type: "button",
							disabled: state.loadingOlder,
							onclick: () => {
								if (session === null || key === undefined) {
									return;
								}
								startLoadOlder(state, store, session, key);
							},
						},
						state.loadingOlder
							? "Loading…"
							: "Load older messages — click or press PgUp again",
					)
				: null;

		if (session === null || key === undefined || win === undefined || deferring) {
			return m(
				"div.message-list",
				{ onscroll: state.onscroll },
				m(
					"p.muted.msg-placeholder",
					key !== undefined && (win === undefined || deferring)
						? "Loading messages…"
						: "Select a conversation.",
				),
			);
		}

		return m(
			"div.message-list",
			{ onscroll: state.onscroll },
			olderButton,
			win.items.length === 0
				? m("p.muted.msg-placeholder", "No messages yet.")
				: state.rows,
		);
	},
};

interface ListState {
	pinned: boolean;
	loadingOlder: boolean;
	loadingNewer: boolean;
	lastKey: string | undefined;
	onscroll: (e: Event) => void;
	/** onKey is the document PageUp/PageDown listener installed while mounted. */
	onKey?: (e: KeyboardEvent) => void;
	/** el is the scroll container, refreshed after every render. */
	el?: HTMLElement;
	/** anchorId/anchorOffset hold the first visible row across a prepend. */
	anchorId?: string;
	anchorOffset: number;
	/** Refs captured each render so the event/scroll hooks can page. Prefixed
	 * because Mithril uses the component object as vnode.state and reserves
	 * `view`; overwriting it breaks every subsequent redraw. */
	refStore?: Store;
	refView?: View;
	refSession?: string;
	refKey?: string;
	/** rows memo: rebuilt only when rowsWin/rowsRev no longer match. */
	rowsWin?: EntryWindow;
	rowsRev?: number;
	/** rowsCharactersRev is the charactersRev rows were reconciled for. */
	rowsCharactersRev?: number;
	/** rowCache reconciles row vnodes per entry instead of rebuilding all rows. */
	rowCache: MessageRowCache;
	rows: Mithril.Vnode<MessageRowAttrs, {}>[];
	/** ackShown is true once this mount has painted a frame without the heavy
	 * rows: a loading placeholder, or a deliberate one-frame deferral. */
	ackShown: boolean;
	/** deferred is true while a large window's rows are withheld for a frame. */
	deferred: boolean;
	/** deferTimer is the pending one-frame build; cleared on unmount. */
	deferTimer?: number;
	/** scrolledWin/scrolledRev are the window and rev last scrolled to the
	 * bottom. The window identity matters because a delta/full materialization
	 * replaces the EntryWindow and restarts its rev at 0; comparing rev alone
	 * could mistake the replacement for the window already scrolled to and skip
	 * the scroll that reveals the entries the delta just added. */
	scrolledWin?: EntryWindow;
	scrolledRev?: number;
}

/** currentWindow returns the active conversation's loaded window, or undefined
 * when there is no active conversation or window yet. */
function currentWindow(state: ListState): EntryWindow | undefined {
	const { refStore, refSession, refKey } = state;
	if (
		refStore === undefined ||
		refSession === undefined ||
		refKey === undefined
	) {
		return undefined;
	}
	return refStore.entries[refSession]?.[refKey];
}

/** handlePageKey scrolls the timeline a page per PageUp/PageDown when no text
 * entry has focus; the composer owns these keys while it is focused. At the
 * very top a further PageUp pages in older history instead of scrolling. */
function handlePageKey(state: ListState, e: KeyboardEvent): void {
	if (e.key !== "PageUp" && e.key !== "PageDown") {
		return;
	}
	// Modifier chords (and AltGr) belong to the browser or the OS.
	if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
		return;
	}
	if (isEditable(e.target)) {
		return;
	}
	const el = state.el;
	const view = state.refView;
	const store = state.refStore;
	const session = state.refSession;
	const key = state.refKey;
	if (
		el === undefined ||
		view === undefined ||
		store === undefined ||
		session === undefined ||
		key === undefined ||
		dialogOpen(view)
	) {
		return;
	}
	e.preventDefault();
	if (e.key === "PageDown") {
		el.scrollTop += el.clientHeight;
		return;
	}
	if (el.scrollTop <= 1) {
		if (store.entries[session]?.[key]?.hasOlder === true) {
			startLoadOlder(state, store, session, key);
		}
		return;
	}
	el.scrollTop -= el.clientHeight;
}

/** startLoadOlder pages in older history, holding the visible rows in place.
 * Shared by the button and the PageUp-at-top path. */
function startLoadOlder(
	state: ListState,
	store: Store,
	session: string,
	key: string,
): void {
	if (state.loadingOlder) {
		return;
	}
	state.loadingOlder = true;
	void loadOlder(store, session, key).then(() => {
		state.loadingOlder = false;
		// Capture the anchor before the merge redraws, so the visible rows
		// stay put.
		const el = state.el;
		if (el !== undefined) {
			captureAnchor(el, state);
		}
		request();
	});
}

