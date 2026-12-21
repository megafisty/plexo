// shell.ts — the signed-in shell: Chatspace, its top bar, and the session
// tabs. Absorbs Chatspace.ts, TopBar.ts, and SessionTabs.ts.

import m from "../../mithril.js";
import type * as Mithril from "mithril";
import { useActions, useDispatch, useStore, useView } from "../../context.js";
import { memo, memoInit, request, type Memo } from "../../render.js";
import { isChannelKind } from "../../lib/conversations.js";
import { closeSession, clickHandlers } from "../../store/commands.js";
import { subscribe } from "../../store/events.js";
import { syncTabInterest } from "../../store/interest.js";
import { addTab, removeTab, MAX_TABS, closeModal, closePopout, dismissToast, toggleModal, type CommandPalette, type Modal, type Tab } from "../../store/state.js";
import { sessionSeverity, type Severity } from "../../store/unread.js";
import { FriendsMenu } from "../presence/menus.js";
import { CharacterPicker } from "./picker.js";
import { SessionView } from "./session.js";
import { JoinChannelDialog } from "../conversations/join.js";
import { RoomAdminDialog } from "../conversations/roomadmin.js";
import { CharacterMenu } from "../presence/menus.js";
import { StatusDialog } from "../presence/statusDialog.js";
import { SearchDialog } from "../search/search.js";
import { AdsDialog } from "../ads/ads.js";
import { COMMANDS } from "../commands/conversations.js";
import { LogsDialog } from "../logs/logs.js";
import { SettingsView } from "../settings/editor.js";
import { WarpmarkDialog, WarpmarksMenu } from "../warpmarks/warpmarks.js";


// ==========================================================================
// SessionTabs.ts
// ==========================================================================
// SessionTabs: one tab per character plus unconnected "new session" tabs,
// capped at MAX_TABS. Closing logs a character out or drops an unconnected tab;
// "+" opens another picker tab.

export const SessionTabs: Mithril.Component = {
	view: () => {
		const view = useView();
		const canAdd = view.tabs.length < MAX_TABS;

		return m("nav.session-tabs", [
			view.tabs.map((tab) =>
				m(SessionTab, { key: tab.id, tab, active: view.activeTab === tab.id }),
			),
			m(
				"button.session-add",
				{
					type: "button",
					title: canAdd ? "Add a session tab" : `At most ${MAX_TABS} tabs`,
					disabled: !canAdd,
					onclick: () => {
						view.settingsOpen = false;
						addTab(view);
					},
				},
				"+",
			),
		]);
	},
};

/** SessionTab is one tab in the strip: the tab plus its close control. Closing
 * logs a character out or drops an unconnected tab. */
/** sessionStateLabel names a tab's F-Chat state for its tooltip. The strip
 * shows the rare states (disconnected/connecting) and keeps "live" quiet. */
function sessionStateLabel(state: string): string {
	switch (state) {
		case "disconnected":
			return "disconnected";
		case "live":
			return "connected";
		default:
			return "connecting";
	}
}

interface SessionTabAttrs {
	tab: Tab;
	active: boolean;
}

interface SessionTabState {
	severity: Memo<Severity>;
}

const SessionTab: Mithril.Component<SessionTabAttrs, SessionTabState> = {
	oninit: (vnode) => {
		(vnode.state as SessionTabState).severity = memoInit<Severity>();
	},
	view: (vnode) => {
		const { attrs } = vnode;
		const tabState = vnode.state as SessionTabState;
		const store = useStore();
		const view = useView();
		const actions = useActions();
		const { tab } = attrs;
		const name = tab.session;
		const session = name !== null ? store.sessions[name] : undefined;
		// A background session still receives summary events and keeps its
		// unread/highlight flags. The tab shows only elevated traffic (an unread DM
		// or a highlight); plain channel unread stays in the sidebar to keep the tab
		// strip quiet. Memoized against the session's narrow unread revision so an
		// unrelated redraw does not rescan every conversation of the session.
		const severity = memo(
			tabState.severity,
			[name, name === null ? 0 : (store.unreadRevBySession[name] ?? 0)],
			() => (name !== null ? sessionSeverity(store, name) : "none"),
		);
		const showBadge = severity === "elevated";
		// The button carries the per-character F-Chat state as a class; elevated
		// traffic keeps the only dot. The top bar's dot is the core<->UI socket, a
		// different signal.
		const state = session?.state ?? "connecting";
		return m("span.session-tab-wrap", [
			m(
				"button.session-tab",
				{
					class: (attrs.active ? "is-active" : "") + (name !== null ? ` is-${state}` : ""),
					type: "button",
					title:
						name !== null
							? `${name} — ${sessionStateLabel(state)}`
							: "New session",
					onclick: () => {
						view.settingsOpen = false;
						view.activeTab = tab.id;
					},
				},
				name !== null
					? [
							m("span.session-name", name),
							showBadge
								? m("span.unread-badge.is-severe", {
										title: "Unread (important)",
									})
								: null,
						]
					: m("span.session-name.muted", "New session"),
			),
			m(
				"button.tab-close",
				{
					type: "button",
					title: name !== null ? `Log out ${name}` : "Discard tab",
					"aria-label": name !== null ? `Log out ${name}` : "Discard tab",
					onclick: () => {
						if (name !== null) {
							void closeSession(store, view, actions, name);
						} else {
							removeTab(view, tab.id);
						}
					},
				},
				"×",
			),
		]);
	},
};

// ==========================================================================
// TopBar.ts
// ==========================================================================
// TopBar: session tabs, and the core connection indicator + brand on the right.
// When the core socket drops, the bar turns red and the brand text becomes a
// "Disconnected — refresh" hint; refreshing the page is the canonical recovery.

/** TopBarButton is one right-side toolbar button. `controlClass` picks the
 * button family (search vs config); `active` adds the open state. */
interface TopBarButtonAttrs {
	label: string;
	title: string;
	active: boolean;
	onClick: () => void;
	controlClass?: string;
}

const TopBarButton: Mithril.Component<TopBarButtonAttrs> = {
	view: ({ attrs }) =>
		m(
			"button",
			{
				type: "button",
				class: `${attrs.controlClass ?? "search-button"}${attrs.active ? " is-open" : ""}`,
				title: attrs.title,
				onclick: attrs.onClick,
			},
			attrs.label,
		),
};

export function TopBar(): Mithril.Component {
	const store = useStore();
	const view = useView();

	return {
		view: () => {
			const disconnected = store.core.connection === "closed";
			const settingsOpen = view.settingsOpen;
			const searchOpen = view.modal?.kind === "search";
			const adsOpen = view.modal?.kind === "ads";
			const logsOpen = view.modal?.kind === "logs";
			const session = view.activeSession;
			// Search and Ads are bound to a live session, so those buttons only
			// appear with one.
			const sessionAvailable =
				session !== null && store.sessions[session] !== undefined;
			return m(
				"header.topbar",
				{ class: disconnected ? "is-disconnected" : undefined },
				[
					m(SessionTabs),
					m("div.topbar-status", [
						m(FriendsMenu),
						sessionAvailable
							? m(TopBarButton, {
									label: "Search",
									title: "Search characters by kink and profile filters",
									active: searchOpen,
									onClick: () => toggleModal(view, "search"),
								})
							: null,
						sessionAvailable
							? m(TopBarButton, {
									label: "Ads",
									title: "Browse this character's channel advertisements",
									active: adsOpen,
									onClick: () => toggleModal(view, "ads"),
								})
							: null,
						// Open the log browser. Unlike Search and Ads it needs no live
						// session: it reads the persisted timeline directly, so a
						// disconnected character's history is browsable too.
						m(TopBarButton, {
							label: "Logs",
							title: "Browse and export chatlogs",
							active: logsOpen,
							onClick: () => toggleModal(view, "logs"),
						}),
						m(WarpmarksMenu),
						m(TopBarButton, {
							label: "Config",
							title: "Edit global and character configuration",
							active: settingsOpen,
							controlClass: "config-button",
							onClick: () => {
								view.settingsOpen = !settingsOpen;
								if (view.settingsOpen) {
									closeModal(view);
									closePopout(view);
								}
							},
						}),
						m("span.connection", {
							class: `is-${store.core.connection}`,
							title: `Core connection: ${store.core.connection}`,
						}),
						m(
							"span.brand",
							disconnected ? "Disconnected — refresh" : "Plexo",
						),
					]),
				],
			);
		},
	};
}

// ==========================================================================
// Chatspace.ts
// ==========================================================================
// Chatspace: the signed-in shell. Sits directly under App's Chatspace gate.

/** renderModal mounts whichever dialog owns the single modal slot. */
function renderModal(modal: Modal): Mithril.Children {
	switch (modal.kind) {
		case "join":
			return m(JoinChannelDialog);
		case "status":
			return m(StatusDialog);
		case "search":
			return m(SearchDialog);
		case "ads":
			return m(AdsDialog);
		case "logs":
			return m(LogsDialog);
		case "warpmark":
			return m(WarpmarkDialog);
		case "roomAdmin":
			return m(RoomAdminDialog, { session: modal.session, conv: modal.conv });
	}
}

/** renderPalette mounts whichever command shell owns the palette slot. It
 * renders after the modal so a composer format palette layers above the dialog
 * that contains its textarea. */
function renderPalette(palette: CommandPalette): Mithril.Children {
	return m(COMMANDS[palette.command], {
		onFormat: palette.onFormat,
		selection: palette.selection,
		start: palette.start,
	});
}

interface ChatspaceState {
	/** liveNames are the characters whose presence is rendered right now. */
	liveNames: Set<string>;
	/** live is the memoized liveNames set against its input references. */
	live: Memo<Set<string>>;
	unsubscribe?: () => void;
}

/** liveInputs returns the references whose change can alter the live presence
 * set. Kept cheap: only iterating members/friends happens in buildLiveNames,
 * and only when one of these inputs actually changes. */
function liveInputs(store: ReturnType<typeof useStore>, view: ReturnType<typeof useView>): unknown[] {
	const session = view.activeSession;
	const key = session === null ? undefined : view.activeConv[session];
	const conv =
		session === null || key === undefined
			? undefined
			: store.conversations[session]?.[key];
	const menu = view.characterMenu;
	const menuActive =
		menu !== null && session !== null && menu.session === session;
	const friendsOpen = view.popout === "friends" && session !== null;
	return [
		view.settingsOpen,
		session,
		key,
		conv,
		conv?.members,
		friendsOpen,
		friendsOpen ? store.friends : null,
		friendsOpen ? store.bookmarks : null,
		menuActive ? menu.name : null,
	];
}

/** buildLiveNames collapses the live presence surfaces to one name set:
 * active DM partner / channel members / self, friends while the popout is
 * open, and the open character menu's target. Modals and palettes are static. */
function buildLiveNames(store: ReturnType<typeof useStore>, view: ReturnType<typeof useView>): Set<string> {
	const names = new Set<string>();
	const session = view.activeSession;
	if (friendsOpen(view)) {
		for (const contact of store.friends) {
			names.add(contact.name);
		}
		for (const contact of store.bookmarks) {
			names.add(contact.name);
		}
	}
	const menu = view.characterMenu;
	if (menu !== null && session !== null && menu.session === session) {
		names.add(menu.name);
	}
	if (view.settingsOpen || session === null) {
		return names;
	}
	// Sidebar self presence is rendered on the workspace.
	names.add(session);
	const key = view.activeConv[session];
	const conv =
		key === undefined ? undefined : store.conversations[session]?.[key];
	if (conv === undefined) {
		return names;
	}
	if (conv.conv.kind === "dm") {
		names.add(conv.conv.id);
	} else if (isChannelKind(conv.conv.kind)) {
		for (const name of conv.members ?? []) {
			names.add(name);
		}
	}
	return names;
}

function friendsOpen(view: ReturnType<typeof useView>): boolean {
	return view.popout === "friends" && view.activeSession !== null;
}

export const Chatspace: Mithril.Component<{}, ChatspaceState> = {
	oninit: (vnode) => {
		const state = vnode.state as ChatspaceState;
		const store = useStore();
		state.liveNames = new Set();
		state.live = memoInit<Set<string>>();
		state.unsubscribe = subscribe(store, (ev) => {
			if (ev.kind === "presence") {
				if (state.liveNames.has(ev.name)) {
					request();
				}
				return;
			}
			// applyTyping only emits for the active session tab's active
			// conversation, so any typing event is for a rendered pane.
			request();
		});
	},
	onremove: (vnode) => {
		(vnode.state as ChatspaceState).unsubscribe?.();
	},
	view: (vnode) => {
		const state = vnode.state as ChatspaceState;
		const store = useStore();
		const view = useView();
		const dispatch = useDispatch();
		const actions = useActions();

		// Never show an empty workspace: ensure the active tab exists, and seed
		// one unconnected tab when none do.
		if (
			view.activeTab === null ||
			!view.tabs.some((t) => t.id === view.activeTab)
		) {
			view.activeTab = view.tabs[view.tabs.length - 1]?.id ?? addTab(view);
		}
		// Keep interest aligned with the active session tab: hidden tabs stay at
		// summary interest and the active tab's selected conversation gets full.
		syncTabInterest(store, view, dispatch);
		// One workspace-level subscription tracks presence for the handful of
		// live surfaces instead of each leaf component subscribing separately.
		state.liveNames = memo(state.live, liveInputs(store, view), () =>
			buildLiveNames(store, view),
		);
		const tab = view.tabs.find((t) => t.id === view.activeTab) ?? null;

		return m(
			"div.chatspace",
			{ ...clickHandlers(store, view, dispatch, actions) },
			[
				m(TopBar),
				m(
					"main.chatspace-body",
					view.settingsOpen
						? m(SettingsView)
						: tab === null
							? null
							: tab.session !== null
								? m(SessionView)
								: m(CharacterPicker, { tabId: tab.id }),
				),
				view.modal !== null ? renderModal(view.modal) : null,
				view.palette !== null ? renderPalette(view.palette) : null,
				view.characterMenu !== null ? m(CharacterMenu) : null,
				m("div.toast-host", view.toasts.map((t) =>
					m(
						"div.toast",
						{ key: t.id, onclick: () => dismissToast(view, t.id) },
						t.message,
					),
				)),
			],
		);
	},
};
