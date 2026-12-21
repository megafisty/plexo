import { test } from "bun:test";
import assert from "node:assert/strict";

import { activateConv } from "../src/store/commands.js";
import { ensureActiveInterest, resubscribeActive, syncTabInterest } from "../src/store/interest.js";
import { OPS } from "../src/transport/protocol.js";
import { collect, conv, live } from "./helpers.mjs";

const frontpage = (extra = {}) => ({
	key: "official:Frontpage",
	conv: conv("official", "Frontpage"),
	session: "Vix",
	unread: false,
	highlight: false,
	lastActivity: 0,
	typing: {},
	materialized: false,
	...extra,
});

/** withTabs installs one tab per session and activates `active`. */
function withTabs(view, sessions, active) {
	view.tabs = sessions.map((session, i) => ({
		id: `tab-${i + 1}`,
		session,
	}));
	view.activeTab = view.tabs[sessions.indexOf(active)]?.id ?? null;
}

test("resubscribeActive re-asserts full only for the active session tab's conversation", () => {
	const { store, view } = live();
	store.sessions.Socks = {};
	store.sessions.Ghost = {};
	withTabs(view, ["Vix", "Socks", "Ghost"], "Vix");
	view.activeConv = {
		Vix: "official:Frontpage",
		Socks: "official:Frontpage", // hidden tab: must stay at summary
		Ghost: "warp:e1", // read-only pane: HTTP-seeded, no interest
	};

	const { calls, dispatch } = collect();
	resubscribeActive(store, view, dispatch);

	assert.equal(calls.length, 1, "only the active session is resubscribed");
	assert.equal(calls[0].cmd.op, OPS.setInterest);
	assert.equal(calls[0].cmd.session, "Vix");
	assert.deepEqual(calls[0].cmd.conv, { kind: "official", id: "Frontpage" });
	assert.equal(calls[0].cmd.level, "full");
});

test("resubscribeActive re-asserts even a conversation already marked asked", () => {
	const { store, view } = live();
	withTabs(view, ["Vix"], "Vix");
	view.activeConv = { Vix: "official:Frontpage" };
	store.conversations.Vix = { "official:Frontpage": frontpage({ interestAsked: true }) };

	const { calls, dispatch } = collect();
	resubscribeActive(store, view, dispatch);

	assert.equal(calls.length, 1, "a new socket subscription must re-assert regardless");
});

test("ensureActiveInterest asks once until the window materializes", () => {
	const { store, view } = live();
	withTabs(view, ["Vix"], "Vix");
	view.activeConv = { Vix: "official:Frontpage" };
	store.conversations.Vix = { "official:Frontpage": frontpage() };

	const { calls, dispatch } = collect();
	ensureActiveInterest(store, view, dispatch, "Vix");
	ensureActiveInterest(store, view, dispatch, "Vix");
	assert.equal(calls.length, 1, "a redraw does not re-dispatch while the window is in flight");
	assert.equal(calls[0].cmd.level, "full");
	assert.deepEqual(calls[0].cmd.conv, { kind: "official", id: "Frontpage" });

	store.entries.Vix = {
		"official:Frontpage": { items: [], hasOlder: false, hasNewer: false, rev: 0 },
	};
	ensureActiveInterest(store, view, dispatch, "Vix");
	assert.equal(calls.length, 1, "a marked-asked conversation is not re-asked");
});

test("ensureActiveInterest resumes a retained window after a summary downgrade", () => {
	const { store, view } = live();
	withTabs(view, ["Vix"], "Vix");
	view.activeConv = { Vix: "official:Frontpage" };
	store.conversations.Vix = {
		"official:Frontpage": frontpage({ interestAsked: false }),
	};
	store.entries.Vix = {
		"official:Frontpage": {
			items: [],
			oldestSeq: 5,
			newestSeq: 42,
			hasOlder: true,
			hasNewer: false,
			liveSeq: 42,
			rev: 0,
		},
	};

	const { calls, dispatch } = collect();
	ensureActiveInterest(store, view, dispatch, "Vix");

	assert.equal(calls.length, 1);
	assert.equal(calls[0].cmd.level, "full");
	assert.equal(calls[0].cmd.since, 42, "the retained window's newest seq is the delta base");
});

test("activateConv asks once, so ensureActiveInterest does not double-ask", () => {
	const { store, view } = live();
	withTabs(view, ["Vix"], "Vix");
	store.conversations.Vix = {
		"dm:Kira": {
			key: "dm:Kira",
			conv: conv("dm", "Kira"),
			session: "Vix",
			unread: false,
			highlight: false,
			lastActivity: 0,
			typing: {},
			materialized: false,
		},
	};
	const { calls, dispatch } = collect();

	activateConv(store, view, dispatch, "Vix", "dm:Kira");
	const afterActivate = calls.length;
	assert.ok(afterActivate >= 1, "activateConv requested interest");

	ensureActiveInterest(store, view, dispatch, "Vix");
	assert.equal(calls.length, afterActivate, "the render guard sees interest already asked");
});

test("resubscribeActive resumes a retained window with a delta cursor", () => {
	const { store, view } = live();
	withTabs(view, ["Vix"], "Vix");
	view.activeConv = { Vix: "official:Frontpage" };
	store.conversations.Vix = { "official:Frontpage": frontpage() };
	store.entries.Vix = {
		"official:Frontpage": {
			items: [],
			oldestSeq: 5,
			newestSeq: 42,
			hasOlder: true,
			hasNewer: false,
			liveSeq: 42,
			rev: 0,
		},
	};

	const { calls, dispatch } = collect();
	resubscribeActive(store, view, dispatch);

	assert.equal(calls[0].cmd.since, 42, "the retained window's newest seq is the delta base");
});

test("syncTabInterest downgrades a hidden session's active conversation to summary", () => {
	const { store, view } = live();
	store.sessions.Socks = {};
	withTabs(view, ["Vix", "Socks"], "Vix");
	view.activeConv = {
		Vix: "official:Frontpage",
		Socks: "official:Frontpage",
	};
	store.conversations.Vix = {
		"official:Frontpage": frontpage({ session: "Vix", interestAsked: true }),
	};
	store.conversations.Socks = {
		"official:Frontpage": frontpage({
			session: "Socks",
			interestAsked: true,
			typing: { Kira: { at: 1, paused: false } },
		}),
	};
	store.entries.Socks = {
		"official:Frontpage": {
			items: [],
			newestSeq: 30,
			liveSeq: 30,
			hasOlder: true,
			hasNewer: false,
			rev: 0,
		},
	};

	const { calls, dispatch } = collect();
	syncTabInterest(store, view, dispatch);

	const release = calls.find(
		(c) =>
			c.cmd.op === OPS.setInterest &&
			c.cmd.session === "Socks" &&
			c.cmd.level === "summary",
	);
	assert.ok(release, "the hidden session's conversation is downgraded to summary");
	const socks = store.conversations.Socks["official:Frontpage"];
	assert.equal(socks.interestAsked, false, "the hidden session can re-assert on selection");
	assert.deepEqual(socks.typing, {}, "typing state is cleared with the downgrade");
	assert.ok(store.entries.Socks["official:Frontpage"], "the retained window is kept for a delta");
	assert.ok(
		!calls.some(
			(c) =>
				c.cmd.op === OPS.setInterest &&
				c.cmd.session === "Vix",
		),
		"the already-asked active conversation is not re-dispatched",
	);

	// Selecting the hidden tab re-asserts full with the retained window cursor.
	withTabs(view, ["Vix", "Socks"], "Socks");
	const second = collect();
	syncTabInterest(store, view, second.dispatch);
	const resume = second.calls.find(
		(c) =>
			c.cmd.op === OPS.setInterest &&
			c.cmd.session === "Socks" &&
			c.cmd.level === "full",
	);
	assert.ok(resume, "selecting the tab re-asserts full interest");
	assert.equal(resume.cmd.since, 30, "resume uses the retained window's cursor");
	assert.equal(store.conversations.Socks["official:Frontpage"].interestAsked, true);
});
