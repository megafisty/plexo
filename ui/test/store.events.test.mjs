import { test } from "bun:test";
import assert from "node:assert/strict";

import { applyEnvelope, applySendResult } from "../src/store/apply.js";
import { subscribe } from "../src/store/events.js";
import { bumpUnreadRev } from "../src/store/state.js";
import { batch, conv, live, pendingSend } from "./helpers.mjs";

const summaryEvent = (session, c, value) => ({
	session,
	kind: "state",
	payload: {
		key: `summary/${session}/${c.kind}:${c.id}`,
		value,
	},
});

const presenceEvent = (character, value) => ({
	kind: "state",
	payload: { key: `character/${character}`, value },
});

const typingEvent = (session, key, character, value) => ({
	session,
	kind: "state",
	payload: {
		key: `typing/${session}/${key}/${character}`,
		value,
	},
});

/** installConv adds one conversation record for tests. */
function installConv(store, session, key, extra = {}) {
	const c = conv(key.split(":")[0], key.split(":")[1]);
	return ((store.conversations[session] ??= {})[key] = {
		key,
		conv: c,
		session,
		unread: false,
		highlight: false,
		lastActivity: 0,
		typing: {},
		materialized: true,
		...extra,
	});
}

test("a background summary only reports a coarse change on unread/highlight/title transitions", () => {
	const { store, view } = live();
	const c = installConv(store, "Vix", "official:Frontpage");

	const first = applyEnvelope(
		store,
		view,
		batch([summaryEvent("Vix", c.conv, { lastActivity: "2024-01-01T00:00:00.000Z" })]),
	);
	assert.equal(first, true, "the unread transition is visible");

	const again = applyEnvelope(
		store,
		view,
		batch([summaryEvent("Vix", c.conv, { lastActivity: "2024-01-01T00:01:00.000Z" })]),
	);
	assert.equal(again, false, "a later summary for an already-unread conversation is a face-level no-op");

	const title = applyEnvelope(
		store,
		view,
		batch([
			summaryEvent("Vix", c.conv, {
				title: "Renamed",
				lastActivity: "2024-01-01T00:02:00.000Z",
			}),
		]),
	);
	assert.equal(title, true, "a title change is visible");
	assert.ok(store.conversationsRevBySession.Vix > 0);
});

test("a summary bumps the narrow unread revision only for its session", () => {
	const { store, view } = live();
	store.sessions.Socks = { ...store.sessions.Vix, character: "Socks" };
	const vix = installConv(store, "Vix", "official:Frontpage");
	const socks = installConv(store, "Socks", "official:Frontpage");
	store.unreadRevBySession.Vix = 0;
	store.unreadRevBySession.Socks = 0;

	applyEnvelope(
		store,
		view,
		batch([summaryEvent("Socks", socks.conv, { lastActivity: "2024-01-01T00:00:00.000Z" })]),
	);
	assert.equal(store.unreadRevBySession.Socks, 1);
	assert.equal(store.unreadRevBySession.Vix, 0);

	bumpUnreadRev(store, "Vix");
	assert.equal(store.unreadRevBySession.Vix, 1);
	assert.equal(store.unreadRevBySession.Socks, 1);
	assert.equal(vix.unread, false);
});

test("presence changes emit a fine-grained event without a coarse redraw", () => {
	const { store, view } = live();
	const events = [];
	const unsubscribe = subscribe(store, (ev) => events.push(ev));

	const changed = applyEnvelope(
		store,
		view,
		batch([presenceEvent("Kira", { character: "Kira", gender: "Female", online: true })]),
	);
	assert.equal(changed, false, "presence is handled by subscribers, not the coarse redraw");
	assert.equal(events.length, 1);
	assert.deepEqual(events[0], {
		kind: "presence",
		name: "Kira",
		genderChanged: true,
	});
	assert.equal(store.characters.Kira.gender, "Female");

	const unchanged = applyEnvelope(
		store,
		view,
		batch([presenceEvent("Kira", { character: "Kira", gender: "Female", online: true })]),
	);
	assert.equal(unchanged, false);
	assert.equal(events.length, 1, "an identical presence payload emits nothing");

	const statusOnly = applyEnvelope(
		store,
		view,
		batch([
			presenceEvent("Kira", {
				character: "Kira",
				gender: "Female",
				online: true,
				status: "away",
			}),
		]),
	);
	assert.equal(statusOnly, false);
	assert.equal(events.length, 2);
	assert.equal(events[1].genderChanged, false);

	unsubscribe();
	applyEnvelope(
		store,
		view,
		batch([presenceEvent("Kira", { character: "Kira", gender: "Male", online: true })]),
	);
	assert.equal(events.length, 2, "unsubscribe stops delivery");
});

test("typing events are ignored for hidden conversations and only emit on visible changes", () => {
	const { store, view } = live();
	view.tabs = [{ id: "tab-1", session: "Vix" }];
	view.activeTab = "tab-1";
	view.activeConv = { Vix: "dm:Kira" };
	store.sessions.Socks = { ...store.sessions.Vix, character: "Socks" };
	store.conversations.Vix = {};
	store.conversations.Socks = {};
	installConv(store, "Vix", "dm:Kira");
	const hiddenKey = "official:Frontpage";
	const hiddenConv = installConv(store, "Vix", hiddenKey);
	installConv(store, "Socks", "dm:Kira");

	const events = [];
	subscribe(store, (ev) => events.push(ev));

	// A non-active conversation in the active session is ignored.
	const wrongConv = applyEnvelope(
		store,
		view,
		batch([typingEvent("Vix", hiddenKey, "Kira", { on: true })]),
	);
	assert.equal(wrongConv, false);
	assert.deepEqual(hiddenConv.typing, {});
	assert.equal(events.length, 0);

	// A hidden session's active conversation is ignored.
	applyEnvelope(
		store,
		view,
		batch([typingEvent("Socks", "dm:Kira", "Kira", { on: true })]),
	);
	assert.deepEqual(store.conversations.Socks["dm:Kira"].typing, {});
	assert.equal(events.length, 0);

	// The active conversation emits once for a visible state change.
	const active = store.conversations.Vix["dm:Kira"];
	applyEnvelope(
		store,
		view,
		batch([typingEvent("Vix", "dm:Kira", "Kira", { on: true })]),
	);
	assert.equal(events.length, 1);
	assert.deepEqual(events[0], { kind: "typing", session: "Vix", key: "dm:Kira" });
	assert.equal(active.typing.Kira.paused, false);

	// A repeated identical on-signal refreshes the timestamp but not the UI.
	applyEnvelope(
		store,
		view,
		batch([typingEvent("Vix", "dm:Kira", "Kira", { on: true })]),
	);
	assert.equal(events.length, 1);

	applyEnvelope(
		store,
		view,
		batch([typingEvent("Vix", "dm:Kira", "Kira", { on: false })]),
	);
	assert.equal(events.length, 2);
	assert.deepEqual(active.typing, {});
});

test("applySendResult reports only real entry updates", () => {
	const { store } = live();
	assert.equal(applySendResult(store, "missing", true), false);

	const c = conv("dm", "Kira");
	pendingSend(store, "Vix", "dm:Kira", c, "u-1", "pending-u-1");
	assert.equal(applySendResult(store, "u-1", true), true);
	assert.equal(applySendResult(store, "u-1", true), true, "the mapping survives until the self echo");

	const unknownCid = pendingSend(store, "Vix", "dm:Kira", c, "u-2", "present");
	applySendResult(store, unknownCid, true);
	const win = store.entries.Vix["dm:Kira"];
	win.items = [];
	assert.equal(applySendResult(store, "u-2", true), false, "a missing row clears the mapping without redrawing");
});
