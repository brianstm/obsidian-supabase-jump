import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers";
import { decide } from "../src/sync";

const flags = ["localExists", "localChanged", "remoteExists", "remoteDeleted", "remoteChanged", "hasEntry"] as const;

function* everyCase() {
	for (let bits = 0; bits < 1 << flags.length; bits++) {
		const c = Object.fromEntries(flags.map((f, i) => [f, Boolean(bits & (1 << i))])) as Record<(typeof flags)[number], boolean>;
		if (!c.localExists && c.localChanged) continue;
		if (!c.remoteExists && (c.remoteDeleted || c.remoteChanged)) continue;
		if (!c.hasEntry && c.remoteExists && !c.remoteChanged) continue;
		if (!c.hasEntry && c.localExists && !c.localChanged) continue;
		for (const [localMtime, remoteUpdatedAt] of [[1, 2], [2, 1]]) yield { ...c, localMtime, remoteUpdatedAt };
	}
}

const cases = [...everyCase()];
const name = (c: object) => JSON.stringify(c);

test("covers every reachable combination", () => {
	assert.ok(cases.length >= 30);
});

for (const c of cases) {
	const d = decide(c);
	test(`never throws away writing: ${name(c)} -> ${d}`, () => {
		if (c.localChanged) assert.notEqual(d, "delete-local", "a local edit would be deleted");
		if (c.localChanged && c.remoteExists && !c.remoteDeleted && c.hasEntry) {
			assert.notEqual(d, "pull", "a local edit would be overwritten");
		}
		if (c.remoteChanged && c.remoteExists && !c.remoteDeleted && c.localExists && c.hasEntry) {
			assert.notEqual(d, "push", "an edit from another device would be overwritten");
		}
		if (d === "delete-remote") {
			assert.ok(c.hasEntry && !c.remoteChanged && !c.localExists, "only delete on the server what this device saw and deleted");
		}
		if (d === "delete-local") {
			assert.ok(c.hasEntry && !c.localChanged && c.remoteDeleted, "only delete here what was deleted elsewhere and not touched here");
		}
		if (d === "conflict") assert.ok(c.localChanged && c.remoteChanged);
	});
}

test("the time stamps never change the decision", () => {
	for (const c of cases) assert.equal(decide({ ...c, localMtime: 1, remoteUpdatedAt: 2 }), decide({ ...c, localMtime: 2, remoteUpdatedAt: 1 }));
});

test("files that exist on only one side are copied, not deleted, when this device never saw them", () => {
	assert.equal(decide({ localExists: true, localChanged: true, remoteExists: false, remoteDeleted: false, remoteChanged: false, hasEntry: false, localMtime: 1, remoteUpdatedAt: 0 }), "push");
	assert.equal(decide({ localExists: false, localChanged: false, remoteExists: true, remoteDeleted: false, remoteChanged: true, hasEntry: false, localMtime: 0, remoteUpdatedAt: 1 }), "pull");
	assert.equal(decide({ localExists: true, localChanged: true, remoteExists: true, remoteDeleted: true, remoteChanged: true, hasEntry: false, localMtime: 1, remoteUpdatedAt: 1 }), "push");
});
