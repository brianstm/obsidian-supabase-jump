import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers";
import { SyncState } from "../src/sync-state";

type Any = any;

function adapter() {
	const files = new Map<string, string>();
	return {
		files,
		exists: async (p: string) => files.has(p),
		read: async (p: string) => files.get(p)!,
		write: async (p: string, d: string) => void files.set(p, d),
		remove: async (p: string) => void files.delete(p),
	};
}

test("the old shared index moves to this device's own file", async () => {
	const a = adapter();
	a.files.set("plug/sync-state.json", JSON.stringify({ version: 1, vaultId: "v", cursor: "c", files: { "a.md": { lm: 1, ls: 1, ru: "x" } } }));
	const s = new SyncState(a as Any, "plug");
	await s.load("v", "devA");
	assert.ok(s.migrated);
	assert.equal(s.size, 1);
	assert.ok(a.files.has("plug/sync-state-devA.json"));
	assert.ok(!a.files.has("plug/sync-state.json"));
});

test("an index copied from another device is ignored", async () => {
	const a = adapter();
	a.files.set("plug/sync-state-devB.json", JSON.stringify({ version: 1, vaultId: "v", deviceId: "devA", cursor: "c", files: { "a.md": { lm: 1, ls: 1, ru: "x" } } }));
	const s = new SyncState(a as Any, "plug");
	await s.load("v", "devB");
	assert.equal(s.size, 0);
});

test("an index from another vault is ignored", async () => {
	const a = adapter();
	a.files.set("plug/sync-state-devA.json", JSON.stringify({ version: 1, vaultId: "other", deviceId: "devA", cursor: "c", files: { "a.md": { lm: 1, ls: 1, ru: "x" } } }));
	const s = new SyncState(a as Any, "plug");
	await s.load("v", "devA");
	assert.equal(s.size, 0);
});
