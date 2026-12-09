import { test } from "node:test";
import assert from "node:assert/strict";
import { Modal } from "obsidian";
import { makeEngine, tick } from "./helpers";
import { hashString } from "../src/utils";

type Any = any;

function vaultWith(n: number) {
	const ctx = makeEngine();
	for (let i = 0; i < n; i++) {
		const path = `n${i}.md`;
		ctx.vault.set(path, "hi");
		const row = ctx.server.put({ path, content: "hi", device_id: "phone" });
		ctx.any.state.set(path, { h: hashString("hi"), lm: 1, ls: 2, ru: row.updated_at });
	}
	ctx.any.state.setCursor(ctx.server.stamp());
	return ctx;
}

test("deletes from another device stop after a burst and ask before going further", async () => {
	Modal.opened.length = 0;
	const ctx = vaultWith(200);
	const rows: Any[] = [];
	for (const row of ctx.server.rows.values()) {
		Object.assign(row, { deleted: true, updated_at: ctx.server.stamp() });
		rows.push(row);
	}
	for (const row of rows.slice(0, 40)) await ctx.any.applyRow({ ...row }, { allowPush: false });
	assert.equal(ctx.vault.trashed.length, 20);

	await ctx.engine.fullSync({ silent: true });
	assert.equal(ctx.vault.trashed.length, 20, "the rest wait for an answer");
	assert.equal(Modal.opened.length, 1);

	const modal = Modal.opened[0] as Any;
	modal.choice = "keep";
	modal.close();
	await tick(20);
	await ctx.any.fullSyncPromise;
	assert.equal(ctx.vault.trashed.length, 20, "keeping deletes nothing more");
	const restored = [...ctx.server.rows.values()].filter((r: Any) => !r.deleted).length;
	assert.equal(restored, 180, "kept files are put back on the server");
	ctx.engine.stop();
});

test("files that vanish here in bulk are not deleted on the server without asking", async () => {
	Modal.opened.length = 0;
	const ctx = vaultWith(200);
	for (let i = 0; i < 150; i++) {
		ctx.vault.files.delete(`n${i}.md`);
		ctx.engine.onLocalDelete(`n${i}.md`, false);
	}
	await ctx.engine.flushQueue();
	assert.equal([...ctx.server.rows.values()].filter((r: Any) => r.deleted).length, 0);

	await ctx.engine.fullSync({ silent: true });
	const modal = Modal.opened.at(-1) as Any;
	assert.ok(modal, "asked first");
	modal.choice = "delete";
	modal.close();
	await tick(20);
	await ctx.any.fullSyncPromise;
	assert.equal([...ctx.server.rows.values()].filter((r: Any) => r.deleted).length, 150);
	ctx.engine.stop();
});

test("a single delete from another device goes through", async () => {
	const ctx = vaultWith(3);
	const row = ctx.server.rows.get("v::n0.md");
	Object.assign(row, { deleted: true, updated_at: ctx.server.stamp() });
	await ctx.any.applyRow({ ...row }, { allowPush: false });
	assert.deepEqual(ctx.vault.trashed, ["n0.md"]);
});

test("a delete never removes a file that was edited here", async () => {
	const ctx = vaultWith(3);
	ctx.vault.set("n0.md", "hi, edited");
	const row = ctx.server.rows.get("v::n0.md");
	Object.assign(row, { deleted: true, updated_at: ctx.server.stamp() });
	await ctx.any.applyRow({ ...row }, { allowPush: true });
	assert.equal(ctx.vault.text("n0.md"), "hi, edited");
	assert.deepEqual(ctx.vault.trashed, []);
});
