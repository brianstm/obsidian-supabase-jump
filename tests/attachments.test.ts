import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeServer, makeEngine } from "./helpers";

const OLD = "o".repeat(30);
const NEW = "n".repeat(90);

async function twoDevices() {
	const server = new FakeServer();
	const mac = makeEngine({ server, deviceId: "mac", deviceName: "Mac" });
	const phone = makeEngine({ server, deviceId: "phone", deviceName: "iPhone" });
	await mac.engine.loadState();
	await phone.engine.loadState();
	mac.vault.set("a.png", OLD);
	await mac.engine.fullSync({ silent: true });
	await phone.engine.fullSync({ silent: true });
	assert.equal(phone.vault.text("a.png"), OLD);
	return { server, mac, phone };
}

function rename(d: ReturnType<typeof makeEngine>, from: string, to: string) {
	d.vault.rename(from, to);
	d.any.enqueue(to, { type: "rename", from });
}

function stored(server: FakeServer, path: string): string | undefined {
	return server.storage.get(server.rows.get(`v::${path}`).storage_path);
}

test("issue 21: an image renamed and then replaced before the rename synced", async () => {
	const { server, mac, phone } = await twoDevices();
	rename(mac, "a.png", "b.png");
	mac.vault.set("b.png", NEW);
	mac.engine.onLocalCreateOrModify("b.png");
	await mac.engine.flushQueue();
	assert.equal(stored(server, "b.png"), NEW);
	await phone.engine.fetchChanges({ silent: true });
	assert.equal(phone.vault.text("b.png"), NEW);
	assert.equal(phone.vault.text("a.png"), undefined);
});

test("issue 21: an image replaced and then renamed before the change synced", async () => {
	const { server, mac, phone } = await twoDevices();
	mac.vault.set("a.png", NEW);
	mac.engine.onLocalCreateOrModify("a.png");
	rename(mac, "a.png", "b.png");
	await mac.engine.flushQueue();
	assert.equal(stored(server, "b.png"), NEW);
	await phone.engine.fetchChanges({ silent: true });
	assert.equal(phone.vault.text("b.png"), NEW);
});

test("a plain rename of an image moves the upload instead of sending it again", async () => {
	const { server, mac, phone } = await twoDevices();
	const before = server.uploads.filter((u) => u.path.endsWith(".png")).length;
	rename(mac, "a.png", "b.png");
	await mac.engine.flushQueue();
	assert.equal(server.uploads.filter((u) => u.path.endsWith(".png")).length, before);
	await phone.engine.fetchChanges({ silent: true });
	assert.equal(phone.vault.text("b.png"), OLD);
	assert.equal(phone.vault.text("a.png"), undefined);
});

test("issue 21: images are never served from a stale cache", async () => {
	const { server } = await twoDevices();
	const uploads = server.uploads.filter((u) => u.path.endsWith(".png"));
	const downloads = server.downloads.filter((d) => d.path.endsWith(".png"));
	assert.ok(uploads.length > 0 && uploads.every((u) => u.cacheControl === "0"));
	assert.ok(downloads.length > 0 && downloads.every((d) => d.cache === "no-store"));
});

test("issue 21: an image left broken by 1.2.5 is uploaded again after updating", async () => {
	const { server, mac, phone } = await twoDevices();
	// What 1.2.5 left behind: new size in the row and the index, old bytes in storage and on the phone.
	mac.vault.set("a.png", NEW);
	const row = server.rows.get("v::a.png");
	Object.assign(row, { size: NEW.length, updated_at: server.stamp() });
	mac.any.state.set("a.png", { lm: mac.vault.files.get("a.png")!.mtime, ls: NEW.length, ru: row.updated_at });
	await phone.engine.fetchChanges({ silent: true });
	assert.equal(phone.vault.text("a.png"), OLD);

	phone.any.state.uploadsChecked = false;
	mac.any.state.uploadsChecked = false;
	await phone.engine.fullSync({ silent: true });
	assert.equal(stored(server, "a.png"), OLD, "the phone only has the old picture, so it must not touch it");
	await mac.engine.fullSync({ silent: true });
	assert.equal(stored(server, "a.png"), NEW);
	await phone.engine.fetchChanges({ silent: true });
	assert.equal(phone.vault.text("a.png"), NEW);

	const uploads = server.uploads.length;
	await mac.engine.fullSync({ silent: true });
	assert.equal(server.uploads.length, uploads);
});

test("two devices replace the same image while apart: both pictures are kept", async () => {
	const { server, mac, phone } = await twoDevices();
	mac.vault.set("a.png", "mac picture");
	mac.engine.onLocalCreateOrModify("a.png");
	await mac.engine.flushQueue();
	phone.vault.set("a.png", "phone picture!");
	phone.engine.onLocalCreateOrModify("a.png");
	await phone.engine.flushQueue();
	const texts = [...phone.vault.files.values()].map((f) => f.text);
	assert.ok(texts.includes("mac picture") && texts.includes("phone picture!"));
	assert.equal(stored(server, "a.png"), "phone picture!");
});
