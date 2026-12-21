import { test } from "bun:test";
import assert from "node:assert/strict";

import { MessageRowCache } from "../src/components/messages/timeline.js";

const entry = (n) => ({
	id: `e${n}`,
	convSeq: n,
	kind: "msg",
	speaker: "Kira",
	html: `hi ${n}`,
	time: n,
});

test("MessageRowCache reuses unchanged row vnodes and builds only the new row", () => {
	const cache = new MessageRowCache();
	const e1 = entry(1), e2 = entry(2), e3 = entry(3), e4 = entry(4);
	const entries = [e1, e2, e3];
	const genders = { Kira: "Female" };
	const list1 = cache.sync(entries, (s) => genders[s]);

	assert.equal(list1.length, 3);
	assert.equal(cache.sync(entries, (s) => genders[s]), list1, "unchanged sync keeps the array identity");

	const list2 = cache.sync([...entries, e4], (s) => genders[s]);
	assert.notEqual(list2, list1);
	assert.equal(list2[0], list1[0], "existing rows are reused");
	assert.equal(list2[2], list1[2]);
	assert.notEqual(list2[3], undefined, "the appended row gets a vnode");

	const list3 = cache.sync([e2, e3, e4], (s) => genders[s]);
	assert.equal(list3.length, 3);
	assert.equal(list3[0], list1[1], "trimming keeps the surviving row vnodes");
	assert.equal(list3[2], list2[3]);
});

test("MessageRowCache rebuilds only the row whose gender changed", () => {
	const cache = new MessageRowCache();
	const a = { ...entry(1), speaker: "Kira" };
	const b = { ...entry(2), speaker: "Socks" };
	const genders = { Kira: undefined, Socks: undefined };
	const list1 = cache.sync([a, b], (s) => genders[s]);

	genders.Kira = "Female";
	const list2 = cache.sync([a, b], (s) => genders[s]);
	assert.notEqual(list2[0], list1[0], "the changed speaker's row is rebuilt");
	assert.equal(list2[1], list1[1], "the other row is reused");
});

test("MessageRowCache rebuilds a row when its entry reference changes (ack)", () => {
	const cache = new MessageRowCache();
	const before = { ...entry(1), send: "pending" };
	const genders = { Kira: "Female" };
	const list1 = cache.sync([before], (s) => genders[s]);
	const after = { ...entry(1), send: "sent" };
	const list2 = cache.sync([after], (s) => genders[s]);
	assert.notEqual(list2[0], list1[0], "a replaced entry record produces a new row vnode");
});
