import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEngine } from "./helpers";
import { hashString } from "../src/utils";

type Any = any;

function setup(base: string, local: string, remote: string) {
	const ctx = makeEngine();
	ctx.vault.set("note.md", local);
	ctx.any.state.set("note.md", { h: hashString(base), lm: 1, ls: 1, ru: "2026-01-01T00:00:00.000Z" });
	ctx.any.state.setCursor("2026-01-01T00:00:00.000Z");
	ctx.server.put({ path: "note.md", content: remote, device_id: "phone", device_name: "iPhone" });
	return ctx;
}

const copies = (ctx: Any) => [...ctx.vault.files.keys()].filter((p: string) => p.includes("conflict"));

test("issue 15: a local copy the other device already built on just updates, no conflict copy", async () => {
	const ctx = setup("a", "a\nmac edit", "a\nmac edit\nphone edit");
	await ctx.engine.fullSync({ silent: true });
	assert.equal(ctx.vault.text("note.md"), "a\nmac edit\nphone edit");
	assert.deepEqual(copies(ctx), []);
});

test("a local copy that only added to the server version is uploaded, no conflict copy", async () => {
	const ctx = setup("a\nb\nc", "a\nb\nc\nd", "a\nb");
	await ctx.engine.fullSync({ silent: true });
	assert.deepEqual(copies(ctx), []);
	assert.equal(ctx.server.rows.get("v::note.md").content, "a\nb\nc\nd");
});

test("different edits on both sides keep both versions", async () => {
	const ctx = setup("base", "base\nfrom mac", "base\nfrom phone");
	await ctx.engine.fullSync({ silent: true });
	const kept = copies(ctx);
	assert.equal(kept.length, 1);
	assert.equal(ctx.vault.text(kept[0]), "base\nfrom phone");
	assert.equal(ctx.vault.text("note.md"), "base\nfrom mac");
	assert.equal(ctx.server.rows.get("v::note.md").content, "base\nfrom mac");
});

test("identical content on both sides is not a conflict", async () => {
	const ctx = setup("a", "a\nsame", "a\nsame");
	await ctx.engine.fullSync({ silent: true });
	assert.deepEqual(copies(ctx), []);
	assert.equal(ctx.vault.text("note.md"), "a\nsame");
});

test("newest mode still never drops writing when one side covers the other", async () => {
	const ctx = setup("a", "a\nmac", "a\nmac\nphone");
	ctx.settings.conflictMode = "newest";
	ctx.vault.files.get("note.md")!.mtime = 9e15;
	await ctx.engine.fullSync({ silent: true });
	assert.equal(ctx.vault.text("note.md"), "a\nmac\nphone");
});
