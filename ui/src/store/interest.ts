import type { Dispatch } from "../context.js";
import { OPS, parseConvKey } from "../transport/protocol.js";
import type { ConvRef } from "../transport/protocol.js";
import type { Store } from "./state.js";
import type { View } from "./state.js";
import { INVITES_KEY } from "./state.js";
import { retainWindow, windowSince } from "./window.js";
// Interest management: full interest streams bodies/typing/presence for the
// one active conversation of the active session tab; every other selected
// conversation stays at summary interest (unread/highlight/title badges only)
// and retains its bounded window for a delta re-entry.
//
// Interest lives on the server-side broker subscription, keyed by the
// Transport's subscribe id. It survives a socket blip (the core holds it for a
// grace window) but not a page reload or a grace expiry, which start a fresh
// subscription at the default (`summary`). Re-asserting `full` for the active
// conversation on every fresh subscription is therefore idempotent on a resume
// and necessary on a fresh one; hidden tabs later re-assert with their retained
// window's `since` cursor through ensureActiveInterest when selected.

/** interestConv resolves the active conversation reference a session's tab
 * wants full interest for, or undefined for none/invites/warp. */
function interestConv(view: View, session: string): ConvRef | undefined {
	const key = view.activeConv[session];
	if (key === undefined || key === INVITES_KEY) {
		return undefined;
	}
	const conv = parseConvKey(key);
	if (conv.kind === "warp") {
		return undefined;
	}
	return conv;
}

/** dispatchFull asks the core for full interest in one session's selected
 * conversation. `record` is marked asked when present so the render guard does
 * not re-dispatch every redraw while the conv_view is in flight. */
function dispatchFull(
	store: Store,
	view: View,
	dispatch: Dispatch,
	session: string,
	conv: ConvRef,
): void {
	const key = view.activeConv[session];
	const win = key === undefined ? undefined : store.entries[session]?.[key];
	const since = windowSince(win);
	dispatch({
		op: OPS.setInterest,
		session,
		conv,
		level: "full",
		...(since !== undefined ? { since } : {}),
	});
	const record = key === undefined ? undefined : store.conversations[session]?.[key];
	if (record !== undefined) {
		record.interestAsked = true;
	}
}

/** releaseConvInterest downgrades one conversation to summary interest while
 * retaining its window for delta re-entry. Typing state is cleared because it
 * only streams at full interest. Used when switching conversations and when a
 * session tab becomes hidden. */
export function releaseConvInterest(
	store: Store,
	view: View,
	dispatch: Dispatch,
	session: string,
	key: string,
): void {
	// The invites pane is client-only and dispatches no interest.
	if (key === INVITES_KEY) {
		return;
	}
	// A warp pane dispatched no interest and its window is HTTP-seeded; keep it
	// so returning to the pane reuses the window instead of refetching.
	const convRef = parseConvKey(key);
	if (convRef.kind === "warp") {
		return;
	}
	dispatch({
		op: OPS.setInterest,
		session,
		conv: convRef,
		level: "summary",
	});
	const win = store.entries[session]?.[key];
	const conv = store.conversations[session]?.[key];
	if (conv !== undefined) {
		conv.materialized = win !== undefined;
		conv.interestAsked = false;
		// Typing is gated to full interest, so no off event arrives while the
		// conversation is released; drop the state rather than show it stale on
		// return. A still-typing partner re-signals on their next transition.
		conv.typing = {};
	}
	if (win !== undefined) {
		retainWindow(store, view, session, key);
	}
}

/** resubscribeActive dispatches `set_interest: full` for the active session
 * tab's selected conversation on a fresh subscription. Hidden session tabs stay
 * at the subscription's default summary interest; selecting one re-asserts full
 * with its retained window's `since` cursor. Warp/invites panes are skipped. */
export function resubscribeActive(
	store: Store,
	view: View,
	dispatch: Dispatch,
): void {
	const session = view.activeSession;
	if (session === null || store.sessions[session] === undefined) {
		return;
	}
	const conv = interestConv(view, session);
	if (conv === undefined) {
		return;
	}
	dispatchFull(store, view, dispatch, session, conv);
}

/** ensureActiveInterest requests full interest for a session's active
 * conversation when it has not yet been asked on the current selection. A
 * conversation selected by the snapshot's `pickActive` never went through
 * `activateConv`, and a tab unhidden after a summary downgrade intentionally
 * clears `interestAsked`; in both cases this dispatches full (resuming from the
 * retained window's `since` cursor when there is one). Idempotent while the
 * request is in flight or after `activateConv` has already asked. */
export function ensureActiveInterest(
	store: Store,
	view: View,
	dispatch: Dispatch,
	session: string,
): void {
	const key = view.activeConv[session];
	if (key === undefined) {
		return;
	}
	const conv = interestConv(view, session);
	if (conv === undefined) {
		return;
	}
	const record = store.conversations[session]?.[key];
	if (record === undefined || record.interestAsked === true) {
		return;
	}
	record.interestAsked = true;
	dispatchFull(store, view, dispatch, session, conv);
}

/** syncTabInterest keeps interest aligned with the active session tab: the
 * active tab's selected conversation gets full interest if not already asked;
 * every other session's selected conversation is downgraded to summary when it
 * still holds full interest. Called from the chatspace render so direct
 * activeTab assignments, tab closes, and snapshot tab changes all converge.
 * Only dispatches when a transition is actually needed. */
export function syncTabInterest(
	store: Store,
	view: View,
	dispatch: Dispatch,
): void {
	const active = view.activeSession;
	for (const session of Object.keys(store.sessions)) {
		const key = view.activeConv[session];
		if (key === undefined) {
			continue;
		}
		if (session === active) {
			ensureActiveInterest(store, view, dispatch, session);
			continue;
		}
		const conv = interestConv(view, session);
		if (conv === undefined) {
			continue;
		}
		const record = store.conversations[session]?.[key];
		if (record?.interestAsked === true) {
			releaseConvInterest(store, view, dispatch, session, key);
		}
	}
}
