// events.ts — fine-grained change notifications from the store write path.
//
// The chatspace workspace keeps one subscription to these events and requests a
// redraw only when the changed presence character is in its current live-name
// set (active DM partner / channel members / self, open friends popout, open
// character menu), or for active-conversation typing. The event itself never
// schedules a render: the transport/store stay independent of the UI renderer,
// and static surfaces (search results, modals, frozen palettes) never subscribe.

import type { Store } from "./state.js";

/** StoreEvent names one fine-grained slice that changed. */
export type StoreEvent =
	| {
			kind: "presence";
			/** the changed character's name */
			name: string;
			/** whether the gender changed (the only field message rows read) */
			genderChanged: boolean;
	  }
	| {
			kind: "typing";
			session: string;
			/** composite conversation key, e.g. "dm:Kira" */
			key: string;
	  };

export type StoreListener = (event: StoreEvent) => void;

/** subscribe registers a listener and returns its idempotent unsubscribe. */
export function subscribe(store: Store, listener: StoreListener): () => void {
	store.listeners.add(listener);
	let active = true;
	return () => {
		if (!active) {
			return;
		}
		active = false;
		store.listeners.delete(listener);
	};
}

/** emit notifies every current listener of one fine-grained change. It does
 * not schedule a redraw; subscribers decide whether they are affected. */
export function emit(store: Store, event: StoreEvent): void {
	if (store.listeners.size === 0) {
		return;
	}
	for (const listener of [...store.listeners]) {
		listener(event);
	}
}
