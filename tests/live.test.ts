import { test } from "node:test";
import assert from "node:assert/strict";
import { Notice } from "obsidian";
import { tick } from "./helpers";
import { FakeRealtime } from "./realtime";
import { LiveManager } from "../src/live/manager";
import { LiveSession } from "../src/live/session";
import { hashString } from "../src/utils";

type Any = any;
const PATH = "note.md";

function device(hub: FakeRealtime, id: string, name: string) {
	const copies = new Map<string, string>();
	const synced = new Map<string, string>();
	const host: Any = {
		app: { vault: { create: async (p: string, text: string) => void copies.set(p, text) } },
		settings: { liveEditing: true, vaultId: "v", deviceId: id, deviceName: name },
		connection: { ready: true, client: hub.client(id), userId: "u" },
		sync: {
			state: { get: (p: string) => (synced.has(p) ? { h: hashString(synced.get(p)!) } : undefined) },
			ensureFolder: async () => {},
			refreshLive: async () => {},
		},
		onPeersChanged() {},
	};
	const manager = new LiveManager(host);
	manager.enable();
	const m = manager as Any;
	return {
		manager,
		copies,
		synced,
		open(text: string): LiveSession {
			const binding: Any = {
				path: PATH,
				text,
				primary: false,
				session: null,
				bind(session: LiveSession, primary: boolean) {
					this.session = session;
					this.primary = primary;
				},
				reconcileFromDoc() {},
				unbind() {
					this.session = null;
				},
				setPrimary() {},
			};
			m.doAttach(binding, PATH);
			return m.entries.get(PATH).session;
		},
		closeForGood(): void {
			m.retire(m.entries.get(PATH).session);
			m.entries.delete(PATH);
		},
		type(at: number, text: string): void {
			const s: LiveSession = m.entries.get(PATH).session;
			s.doc.transact(() => s.text.insert(at, text), "editor");
		},
		text(): string {
			return m.entries.get(PATH).session.text.toJSON();
		},
		row(content: string, from: string, fromName: string) {
			return { id: `v::${PATH}`, path: PATH, content, device_id: from, device_name: fromName, updated_at: "x" } as Any;
		},
	};
}

test("typing on one device shows up on the other", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	const phone = device(hub, "phone", "iPhone");
	mac.open("Hello");
	await tick(20);
	phone.open("Hello");
	await tick(60);
	phone.type(5, " world");
	await tick(80);
	assert.equal(mac.text(), "Hello world");
	mac.manager.disable();
	phone.manager.disable();
});

test("issue 16: a reopened note keeps the newest typing on both devices", async () => {
	Notice.log.length = 0;
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	const phone = device(hub, "phone", "iPhone");
	mac.open("Hello");
	await tick(20);
	phone.open("Hello");
	await tick(60);
	phone.type(5, " world");
	await tick(80);
	assert.equal(mac.text(), "Hello world");

	hub.offline.add("phone");
	phone.type(11, " again");
	await tick(80);
	assert.equal(mac.text(), "Hello world", "the Mac never got the last words");

	phone.synced.set(PATH, "Hello world again");
	phone.closeForGood();
	hub.offline.delete("phone");
	phone.open("Hello world again");
	await tick(150);

	assert.equal(phone.text(), "Hello world again");
	assert.equal(mac.text(), "Hello world again");
	assert.equal(phone.copies.size + mac.copies.size, 0, "no copy needed, nothing was lost");
	mac.manager.disable();
	phone.manager.disable();
});

test("issue 16: a slightly old saved copy from a live device never undoes newer typing", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	const phone = device(hub, "phone", "iPhone");
	mac.open("Hello");
	await tick(20);
	phone.open("Hello");
	await tick(60);
	phone.type(5, " world");
	await tick(80);
	assert.equal(mac.text(), "Hello world");

	hub.offline.add("phone");
	mac.closeForGood();
	mac.open("Hello world");
	assert.ok(mac.manager.handleRemoteRow(PATH, mac.row("Hello", "phone", "iPhone"), true));
	await tick(100);
	assert.equal(mac.text(), "Hello world");
	assert.equal(mac.copies.size, 0);
	mac.manager.disable();
	phone.manager.disable();
});

test("issue 15: an older copy left on a device that just opened is dropped quietly", async () => {
	const hub = new FakeRealtime();
	const phone = device(hub, "phone", "iPhone");
	phone.open("line one\nline two\nfrom the phone");
	await tick(40);
	const mac = device(hub, "mac", "Mac");
	mac.open("line one\nline two");
	await tick(150);
	assert.equal(mac.text(), "line one\nline two\nfrom the phone");
	assert.equal(phone.text(), "line one\nline two\nfrom the phone");
	assert.equal(mac.copies.size + phone.copies.size, 0);
	mac.manager.disable();
	phone.manager.disable();
});

test("issue 15: a newer version from a device that is not editing live replaces an older local copy", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	mac.open("line one\nline two");
	const row = mac.row("line one\nline two\nfrom the phone", "phone", "iPhone");
	mac.manager.handleRemoteRow(PATH, row, false);
	await tick(60);
	assert.equal(mac.text(), "line one\nline two\nfrom the phone");
	assert.equal(mac.copies.size, 0);
	mac.manager.disable();
});

test("real edits on both sides keep a copy of the other version", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	mac.open("base\nfrom the mac");
	await tick(30);
	mac.manager.handleRemoteRow(PATH, mac.row("base\nfrom the phone", "phone", "iPhone"), false);
	await tick(30);
	assert.equal(mac.text(), "base\nfrom the mac");
	assert.equal([...mac.copies.values()][0], "base\nfrom the phone");
	mac.manager.disable();
});

test("two live sessions that started from different text keep both sides", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	mac.open("base\nmac line");
	await tick(30);
	const phone = device(hub, "phone", "iPhone");
	phone.open("base\nphone line");
	await tick(4500);
	assert.equal(phone.text(), mac.text());
	const kept = [...phone.copies.values(), ...mac.copies.values()];
	assert.ok(kept.includes("base\nphone line"), "the losing side was saved as a copy");
	mac.manager.disable();
	phone.manager.disable();
});

test("a device that just left the note is still treated as live for a while", async () => {
	const realNow = Date.now;
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	const phone = device(hub, "phone", "iPhone");
	let now = realNow();
	Date.now = () => now;
	try {
		mac.open("Hello");
		await tick(20);
		phone.open("Hello");
		await tick(60);
		phone.type(5, " world");
		await tick(80);
		now += 60 * 60 * 1000;
		phone.closeForGood();
		await tick(20);
		mac.closeForGood();
		mac.open("Hello world");
		await tick(60);
		mac.manager.handleRemoteRow(PATH, mac.row("Hello", "phone", "iPhone"), true);
		await tick(30);
		assert.equal(mac.text(), "Hello world");
	} finally {
		Date.now = realNow;
		mac.manager.disable();
		phone.manager.disable();
	}
});

test("issue 20: text that has nothing to do with the note becomes a copy, never a replacement", async () => {
	const hub = new FakeRealtime();
	const mac = device(hub, "mac", "Mac");
	const phone = device(hub, "phone", "iPhone");
	const main = "# Main\n- years of work\n- do not lose";
	const m = phone.manager as Any;
	phone.synced.set(PATH, main);
	mac.open(main);
	await tick(20);
	phone.open("Shopping\nmilk\neggs");
	m.remember(PATH, hashString(main), "2026-01-01");
	m.baseRu.set(m.entries.get(PATH).session, "2026-01-01");
	await tick(4500);
	assert.equal(mac.text(), main);
	assert.equal(phone.text(), main);
	assert.deepEqual([...phone.copies.values()], ["Shopping\nmilk\neggs"]);
});
