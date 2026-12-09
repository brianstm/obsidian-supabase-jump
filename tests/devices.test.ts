import { test } from "node:test";
import assert from "node:assert/strict";
import { Notice } from "obsidian";
import { FakeServer, makeEngine } from "./helpers";
import { SYNC_FORMAT } from "../src/devices";

type Any = any;
const dir = "u/v/.sbj-devices";

test("a device reports itself and keeps syncing when it's alone", async () => {
	const ctx = makeEngine();
	await ctx.any.checkDevices();
	const saved = JSON.parse(ctx.server.storage.get(`${dir}/me.json`)!);
	assert.equal(saved.format, SYNC_FORMAT);
	assert.equal(saved.version, "1.2.4");
	assert.equal(ctx.engine.pausedBy, null);
});

test("a device pauses when another one is on a newer sync format", async () => {
	Notice.log.length = 0;
	const server = new FakeServer();
	server.storage.set(`${dir}/phone.json`, JSON.stringify({ id: "phone", name: "iPhone", version: "9.0.0", format: SYNC_FORMAT + 1, seen: Date.now() }));
	server.put({ path: "remote.md", content: "from the phone" });
	const ctx = makeEngine({ server });
	ctx.vault.set("local.md", "only here");
	await ctx.engine.fullSync({ silent: false });
	assert.equal(ctx.engine.pausedBy?.name, "iPhone");
	assert.equal(ctx.vault.text("remote.md"), undefined, "nothing pulled");
	assert.equal(server.rows.has("v::local.md"), false, "nothing pushed");
	assert.ok(Notice.log.some((n) => n.includes("syncing is paused")));

	ctx.engine.onLocalCreateOrModify("local.md");
	await ctx.engine.flushQueue();
	assert.equal(server.rows.has("v::local.md"), false);
	assert.equal(ctx.engine.pendingCount, 1, "the change waits for the update");
	ctx.engine.stop();
});

test("the newer device warns once about recent older devices and ignores stale or broken files", async () => {
	Notice.log.length = 0;
	const server = new FakeServer();
	server.storage.set(`${dir}/old.json`, JSON.stringify({ id: "old", name: "Old Mac", version: "1.0.0", format: SYNC_FORMAT - 1, seen: Date.now() }));
	server.storage.set(`${dir}/gone.json`, JSON.stringify({ id: "gone", name: "Gone", version: "1.0.0", format: SYNC_FORMAT - 1, seen: 1 }));
	server.storage.set(`${dir}/bad.json`, "not json");
	const ctx = makeEngine({ server });
	await ctx.any.checkDevices();
	assert.equal(ctx.engine.pausedBy, null);
	assert.equal(Notice.log.length, 1);
	assert.ok(Notice.log[0]!.includes("Old Mac"));
});

test("storage errors never block syncing", async () => {
	const ctx = makeEngine();
	(ctx.client as Any).storage.from = () => ({
		upload: async () => ({ error: null }),
		list: async () => ({ data: null, error: { message: "bucket missing" } }),
	});
	await ctx.any.checkDevices();
	assert.equal(ctx.engine.pausedBy, null);
});
