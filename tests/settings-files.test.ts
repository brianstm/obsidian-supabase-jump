import { test } from "node:test";
import assert from "node:assert/strict";
import { Notice } from "obsidian";
import { FakeServer, makeEngine } from "./helpers";

const APP = ".obsidian/app.json";
const HOME_TAB = ".obsidian/plugins/home-tab/data.json";
const OWN = ".obsidian/plugins/supabase-jump";
const PC_APP = '{\n  "attachmentFolderPath": "Files"\n}';
const NEW_APP = '{\n  "attachmentFolderPath": "/"\n}';

type Pc = ReturnType<typeof makeEngine>;

function device(server: FakeServer, id: string, settings: object = {}): Pc {
	return makeEngine({ server, deviceId: id, deviceName: id, settings: { syncConfigFolder: true, ...settings } });
}

function save(d: Pc, path: string, text: string, mtime: number) {
	d.vault.set(path, text, { mtime });
	d.any.enqueue(path, { type: "push" });
}

function noCopies(...devices: Pc[]) {
	for (const d of devices) assert.deepEqual([...d.vault.files.keys()].filter((p) => p.includes("(conflict")), []);
}

const saved = (server: FakeServer, path: string) => server.versions.filter((v) => v.file_id.includes(path.split("/").pop()!)).map((v) => v.content);

for (const conflictMode of ["keep-both", "newest"]) {
	test(`a device that joins takes the settings already on the server (${conflictMode})`, async () => {
		const server = new FakeServer();
		const pc = device(server, "PC", { conflictMode });
		const laptop = device(server, "Laptop", { conflictMode });
		await pc.engine.loadState();
		await laptop.engine.loadState();
		pc.vault.set(APP, PC_APP, { mtime: 1000 });
		laptop.vault.set(APP, NEW_APP, { mtime: 9000 });
		laptop.vault.set(".obsidian/snippets/mine.css", "a { color: red }");
		await pc.engine.fullSync({ silent: true });
		Notice.log.length = 0;
		await laptop.engine.fullSync({ silent: true });
		await pc.engine.fetchChanges({ silent: true });
		assert.equal(laptop.vault.text(APP), PC_APP);
		assert.equal(pc.vault.text(APP), PC_APP);
		assert.equal(pc.vault.text(".obsidian/snippets/mine.css"), "a { color: red }");
		assert.ok(saved(server, APP).includes(NEW_APP), "the laptop's old settings are in the history");
		assert.equal(Notice.log.filter((n) => n.includes("Restart Obsidian")).length, 1);
		noCopies(pc, laptop);
	});
}

test("joining works the same when a settings file changes before the first full sync", async () => {
	const server = new FakeServer();
	const pc = device(server, "PC");
	const laptop = device(server, "Laptop");
	await pc.engine.loadState();
	await laptop.engine.loadState();
	pc.vault.set(APP, PC_APP);
	await pc.engine.fullSync({ silent: true });
	save(laptop, APP, NEW_APP, 9000);
	await laptop.engine.flushQueue();
	assert.equal(laptop.vault.text(APP), PC_APP);
	assert.equal(server.rows.get("v::.obsidian__SLASH__app.json").content, PC_APP);
	noCopies(laptop);
});

for (const [who, pcTime, laptopTime] of [["PC", 9000, 8000], ["Laptop", 8000, 9000]] as const) {
	for (const hasHistory of [true, false]) {
		test(`discussion 19: both devices change a plugin's settings, ${who} was last (history: ${hasHistory})`, async () => {
			const server = new FakeServer();
			server.hasHistory = hasHistory;
			const pc = device(server, "PC");
			const laptop = device(server, "Laptop");
			await pc.engine.loadState();
			await laptop.engine.loadState();
			pc.vault.set(HOME_TAB, '{\n  "recent": []\n}', { mtime: 1000 });
			await pc.engine.fullSync({ silent: true });
			await laptop.engine.fullSync({ silent: true });
			Notice.log.length = 0;
			save(pc, HOME_TAB, '{\n  "recent": ["from PC"]\n}', pcTime);
			await pc.engine.flushQueue();
			save(laptop, HOME_TAB, '{\n  "recent": ["from Laptop"]\n}', laptopTime);
			await laptop.engine.flushQueue();
			await pc.engine.fetchChanges({ silent: true });
			const winner = `{\n  "recent": ["from ${who}"]\n}`;
			assert.equal(laptop.vault.text(HOME_TAB), winner);
			assert.equal(pc.vault.text(HOME_TAB), winner);
			if (hasHistory) assert.ok(saved(server, HOME_TAB).some((t) => t.includes(who === "PC" ? "from Laptop" : "from PC")));
			assert.deepEqual(Notice.log, []);
			noCopies(pc, laptop);
		});
	}
}

test("a plugin that saves all the time never makes copies and both devices end up the same", async () => {
	const server = new FakeServer();
	const pc = device(server, "PC");
	const laptop = device(server, "Laptop");
	await pc.engine.loadState();
	await laptop.engine.loadState();
	pc.vault.set(HOME_TAB, "{}", { mtime: 1000 });
	await pc.engine.fullSync({ silent: true });
	await laptop.engine.fullSync({ silent: true });
	for (let i = 1; i <= 30; i++) {
		save(pc, HOME_TAB, `{"n": "pc ${i}"}`, 2000 + i * 10);
		save(laptop, HOME_TAB, `{"n": "laptop ${i}"}`, 2005 + i * 10);
		await pc.engine.flushQueue();
		if (i % 3 === 0) await pc.engine.fetchChanges({ silent: true });
		await laptop.engine.flushQueue();
		if (i % 4 === 0) await laptop.engine.fetchChanges({ silent: true });
	}
	await pc.engine.fetchChanges({ silent: true });
	await laptop.engine.fetchChanges({ silent: true });
	assert.equal(pc.vault.text(HOME_TAB), laptop.vault.text(HOME_TAB));
	noCopies(pc, laptop);
});

test("joining never swaps this plugin's own files for another version", async () => {
	const server = new FakeServer();
	const pc = device(server, "PC");
	const laptop = device(server, "Laptop");
	await pc.engine.loadState();
	await laptop.engine.loadState();
	pc.vault.set(`${OWN}/main.js`, "old version");
	laptop.vault.set(`${OWN}/main.js`, "new version");
	await pc.engine.fullSync({ silent: true });
	await laptop.engine.fullSync({ silent: true });
	await pc.engine.fetchChanges({ silent: true });
	assert.equal(laptop.vault.text(`${OWN}/main.js`), "new version");
	assert.equal(pc.vault.text(`${OWN}/main.js`), "old version");
	noCopies(pc, laptop);

	save(pc, `${OWN}/main.js`, "newest version", 9000);
	await pc.engine.flushQueue();
	await laptop.engine.fetchChanges({ silent: true });
	assert.equal(laptop.vault.text(`${OWN}/main.js`), "newest version");
});

test("a joining device with a different note follows the conflict setting", async () => {
	for (const [conflictMode, laptopTime, expected, copies] of [
		["newest", 9000, "laptop text", 0],
		["newest", 500, "pc text", 0],
		["keep-both", 9000, "laptop text", 1],
	] as const) {
		const server = new FakeServer();
		const pc = device(server, "PC", { conflictMode });
		const laptop = device(server, "Laptop", { conflictMode });
		await pc.engine.loadState();
		await laptop.engine.loadState();
		pc.vault.set("Note.md", "pc text", { mtime: 1000 });
		laptop.vault.set("Note.md", "laptop text", { mtime: laptopTime });
		await pc.engine.fullSync({ silent: true });
		await laptop.engine.fullSync({ silent: true });
		assert.equal(laptop.vault.text("Note.md"), expected);
		assert.equal([...laptop.vault.files.keys()].filter((p) => p.includes("(conflict")).length, copies);
	}
});
