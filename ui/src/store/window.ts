import type { Entry, EntryWindow, Store, View } from "./state.js";
import { WINDOW } from "./state.js";
import type { Entry as WireEntry } from "../transport/protocol.js";
// The bounded timeline window: a contiguous slice of one conversation's
// entries, capped at WINDOW. apply.ts (live events) and commands.ts (history
// paging) share these helpers so bounds and trimming stay consistent.

// MAX_RETAINED_WINDOWS bounds how many released timelines a session parks for
// a delta re-entry. Six covers ordinary A/B switching and recent history
// without letting a heavily-visited session hoard windows.
const MAX_RETAINED_WINDOWS = 6;

/** retainWindow marks a conversation's retained window most-recently-used and
 * evicts the least-recently-used beyond the cap. The evicted conversation
 * simply re-materializes in full next time. */
export function retainWindow(
	store: Store,
	view: View,
	session: string,
	key: string,
): void {
	const list = (view.windowLru[session] ?? []).filter((k) => k !== key);
	list.push(key);
	while (list.length > MAX_RETAINED_WINDOWS) {
		const evicted = list.shift();
		if (evicted === undefined) {
			break;
		}
		delete store.entries[session]?.[evicted];
	}
	view.windowLru[session] = list;
}

/** windowSince returns the highest conv_seq a retained window can resume from,
 * so the core can send a delta instead of a full window. A window that dropped
 * newer entries while scrolled up reports its newest retained seq, which makes
 * the delta refill the dropped span too. */
export function windowSince(win: EntryWindow | undefined): number | undefined {
	if (win === undefined) {
		return undefined;
	}
	return win.newestSeq ?? win.liveSeq;
}

/** toEntry maps a wire entry into the store's immutable Entry. `self` is true
 * for the account's own speaker: a live event carries it explicitly, a history
 * page derives it from the session. The wire time is epoch milliseconds. */
export function toEntry(e: WireEntry, self = false): Entry {
	return {
		id: e.id,
		convSeq: e.convSeq,
		kind: e.kind,
		speaker: e.speaker,
		html: e.html,
		time: e.createdAtMs,
		self,
	};
}

/** ensureWindow returns the conversation's window, creating an empty one. */
export function ensureWindow(
	store: Store,
	session: string,
	key: string,
): EntryWindow {
	const per = (store.entries[session] ??= {});
	return (per[key] ??= {
		items: [],
		hasOlder: false,
		hasNewer: false,
		rev: 0,
	});
}

/** refreshBounds recomputes a window's seq bounds and hasNewer from its items
 * and the live-edge high-water mark. Optimistic (in-flight send) entries carry
 * a sentinel seq and are ignored for the bounds. An empty window has no newer
 * entries: hasNewer describes dropped bodies, not a missing window. */
export function refreshBounds(win: EntryWindow): void {
	let oldest: number | undefined;
	let newest: number | undefined;
	for (const e of win.items) {
		if (e.send !== undefined) {
			continue; // optimistic copy; not a real server seq
		}
		if (oldest === undefined || e.convSeq < oldest) {
			oldest = e.convSeq;
		}
		if (newest === undefined || e.convSeq > newest) {
			newest = e.convSeq;
		}
	}
	win.oldestSeq = oldest;
	win.newestSeq = newest;
	updateHasNewer(win);
}

/** updateHasNewer derives hasNewer from the current bounds and live edge. */
function updateHasNewer(win: EntryWindow): void {
	win.hasNewer =
		win.liveSeq !== undefined &&
		win.newestSeq !== undefined &&
		win.liveSeq > win.newestSeq;
}

/** extendBounds folds one newly inserted real entry into the existing bounds,
 * avoiding a full rescan of the bounded window on every live message. */
function extendBounds(win: EntryWindow, entry: Entry): void {
	if (entry.send === undefined) {
		if (win.oldestSeq === undefined || entry.convSeq < win.oldestSeq) {
			win.oldestSeq = entry.convSeq;
		}
		if (win.newestSeq === undefined || entry.convSeq > win.newestSeq) {
			win.newestSeq = entry.convSeq;
		}
	}
	updateHasNewer(win);
}

/** firstRealSeq returns the oldest retained server seq (the items are kept in
 * seq order, with optimistic sends carrying sentinel seq at the tail). */
function firstRealSeq(items: readonly Entry[]): number | undefined {
	for (const e of items) {
		if (e.send === undefined) {
			return e.convSeq;
		}
	}
	return undefined;
}

/** lastRealSeq returns the newest retained server seq. */
function lastRealSeq(items: readonly Entry[]): number | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const e = items[i];
		if (e !== undefined && e.send === undefined) {
			return e.convSeq;
		}
	}
	return undefined;
}

/** trimLive caps the window at WINDOW and maintains its bounds incrementally.
 * Trimming only ever drops one edge of the sorted slice, so at most that edge's
 * bound recomputes; the opposite edge cannot move. */
function trimLive(win: EntryWindow, pinned: boolean): void {
	if (win.items.length <= WINDOW) {
		return;
	}
	if (pinned) {
		win.items = win.items.slice(win.items.length - WINDOW);
		win.hasOlder = true;
		const oldest = firstRealSeq(win.items);
		if (oldest === undefined) {
			win.oldestSeq = undefined;
			win.newestSeq = undefined;
		} else {
			win.oldestSeq = oldest;
			if (win.newestSeq === undefined) {
				win.newestSeq = lastRealSeq(win.items);
			}
		}
	} else {
		win.items = win.items.slice(0, WINDOW);
		win.oldestSeq = firstRealSeq(win.items);
		win.newestSeq = lastRealSeq(win.items);
	}
	updateHasNewer(win);
}

/** trimWindow caps the window at WINDOW entries. A pinned (bottom) view keeps
 * the newest end and raises hasOlder; a detached (reading history) view keeps
 * the oldest end, leaving the dropped newer entries recoverable via loadNewer.
 * Used after a whole-slice rebuild (materialization/delta/merge), where a full
 * bounds recompute is cheap relative to the merge itself; the per-message live
 * path uses trimLive so it never rescans the window. */
export function trimWindow(win: EntryWindow, pinned: boolean): void {
	if (win.items.length > WINDOW) {
		if (pinned) {
			win.items = win.items.slice(win.items.length - WINDOW);
			win.hasOlder = true;
		} else {
			win.items = win.items.slice(0, WINDOW);
		}
	}
	refreshBounds(win);
}

/** insertLive places one live entry into the window, then re-trims. While
 * detached the newest end is trimmed, so a busy channel cannot evict the
 * history the user is reading. Returns whether the retained window changed. */
export function insertLive(
	win: EntryWindow,
	entry: Entry,
	pinned: boolean,
): boolean {
	if (entry.send === undefined) {
		win.liveSeq = Math.max(win.liveSeq ?? 0, entry.convSeq);
	}

	// Ignore anything at or below a materialized window's oldest bound: it was
	// dropped on purpose, not missed.
	if (
		win.oldestSeq !== undefined &&
		entry.convSeq < win.oldestSeq &&
		win.items.length > 0
	) {
		updateHasNewer(win);
		return false;
	}

	// Fast path: the common case is an in-order append.
	const last = win.items[win.items.length - 1];
	if (
		last === undefined ||
		entry.convSeq > last.convSeq ||
		(entry.convSeq === last.convSeq && entry.id.localeCompare(last.id) > 0)
	) {
		win.items.push(entry);
	} else {
		// Slow path: dedup and place in order (backfill or a late self echo).
		if (win.items.some((e) => e.id === entry.id)) {
			updateHasNewer(win);
			return false;
		}
		win.items.push(entry);
		win.items.sort(
			(a, b) => a.convSeq - b.convSeq || a.id.localeCompare(b.id),
		);
	}
	win.rev++;
	extendBounds(win, entry);
	trimLive(win, pinned);
	return true;
}

/** mergeHistory merges a fetched page into the window and re-trims. Returns
 * whether anything was added. */
export function mergeHistory(
	win: EntryWindow,
	entries: Entry[],
	pinned: boolean,
): boolean {
	const seen = new Set(win.items.map((e) => e.id));
	let added = false;
	for (const e of entries) {
		if (seen.has(e.id)) {
			continue;
		}
		seen.add(e.id);
		win.items.push(e);
		added = true;
	}
	if (added) {
		win.items.sort(
			(a, b) => a.convSeq - b.convSeq || a.id.localeCompare(b.id),
		);
		win.rev++;
		trimWindow(win, pinned);
	}
	return added;
}
