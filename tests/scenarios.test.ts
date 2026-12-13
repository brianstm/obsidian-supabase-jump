import { test } from "node:test";
import assert from "node:assert/strict";
import { Device, World, everyone } from "./world";

const NOTE = "TEMPORARY.md";
const START = "# Temporary\n- buy milk\n- call bank\n- draft email";

async function twoDevices(opts: { macOpen?: boolean; phoneOpen?: boolean } = {}) {
	const world = new World();
	const mac = new Device(world, "mac", "M2");
	const phone = new Device(world, "phone", "13 mini");
	mac.vault.set(NOTE, START);
	await mac.launch();
	await phone.launch();
	await everyone(mac, phone);
	if (opts.macOpen ?? true) await mac.open(NOTE);
	if (opts.phoneOpen ?? true) await phone.open(NOTE);
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), START);
	return { world, mac, phone };
}

function noCopies(...devices: Device[]) {
	for (const d of devices) assert.deepEqual(d.conflictCopies(), [], `${d.name} made a conflict copy`);
}

test("issue 18 (1-2): phone closed for days while the Mac edits, then opened with the note on screen", async () => {
	const { mac, phone } = await twoDevices();
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank about the card"));
	await mac.settle();
	await mac.type(NOTE, (t) => t.replace("\n- buy milk", ""));
	await mac.settle();
	await mac.type(NOTE, (t) => t + "\n- book dentist");
	await mac.settle();
	const expected = mac.text(NOTE);

	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), expected);
	assert.equal(mac.text(NOTE), expected);
	noCopies(mac, phone);
});

test("issue 18 (1-2): same, but the Mac doesn't have the note open", async () => {
	const { mac, phone } = await twoDevices();
	await mac.close(NOTE);
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank about the card").replace("\n- buy milk", ""));
	await mac.settle();
	const expected = mac.text(NOTE);

	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), expected);
	noCopies(mac, phone);
});

test("issue 18 (3): opening the app again later makes no new copy", async () => {
	const { mac, phone } = await twoDevices();
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- draft email", "- send email"));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	phone.kill();
	await phone.launch();
	await everyone(mac, phone);
	noCopies(mac, phone);
	assert.equal(phone.text(NOTE), mac.text(NOTE));
});

test("issue 18 (4): the Mac sleeps with the note open while the phone edits, then wakes", async () => {
	const { mac, phone } = await twoDevices();
	mac.sleep();
	await phone.type(NOTE, (t) => t.replace("- call bank", "- called bank, done"));
	await phone.settle();
	await phone.type(NOTE, (t) => t.replace("\n- draft email", ""));
	await phone.settle();
	const expected = phone.text(NOTE);

	await mac.wake();
	await everyone(mac, phone);
	assert.equal(mac.text(NOTE), expected);
	assert.equal(phone.text(NOTE), expected);
	noCopies(mac, phone);
});

test("issue 18 (4): the phone app is killed in the background, the Mac edits, the phone comes back", async () => {
	const { mac, phone } = await twoDevices();
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- buy milk", "- buy oat milk"));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	mac.sleep();
	await phone.type(NOTE, (t) => t + "\n- from the phone");
	await phone.settle();
	await mac.wake();
	await everyone(mac, phone);
	assert.equal(mac.text(NOTE), START.replace("- buy milk", "- buy oat milk") + "\n- from the phone");
	noCopies(mac, phone);
});

test("an old copy of a note never overwrites newer edits on the server", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false, phoneOpen: false });
	phone.sleep();
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank today"));
	await mac.settle();
	const macVersion = mac.text(NOTE)!;
	phone.asleep = false;
	await phone.type(NOTE, (t) => t + "\n- phone line");
	await phone.settle();
	await everyone(mac, phone);
	const all = [mac, phone].flatMap((d) => [...d.vault.files.values()].map((f) => f.text)).join("\n");
	assert.ok(all.includes("- call bank today"), "the Mac's edit survived");
	assert.ok(all.includes("- phone line"), "the phone's edit survived");
	assert.equal(mac.text(NOTE), phone.text(NOTE));
	assert.ok(macVersion);
});

test("both devices edit the same line while apart: one copy, nothing lost", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false, phoneOpen: false });
	mac.sleep();
	phone.sleep();
	mac.asleep = false;
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank at 9"));
	phone.asleep = false;
	await phone.type(NOTE, (t) => t.replace("- call bank", "- call bank at 5"));
	await everyone(mac, phone);
	const all = [mac, phone].flatMap((d) => [...d.vault.files.values()].map((f) => f.text)).join("\n");
	assert.ok(all.includes("at 9") && all.includes("at 5"), "both versions kept");
	assert.equal(mac.text(NOTE), phone.text(NOTE));
	const copies = new Set([...mac.conflictCopies(), ...phone.conflictCopies()]);
	assert.equal(copies.size, 1);
});

test("issue 16 again: typing that didn't reach the other device survives a phone restart", async () => {
	const { world, mac, phone } = await twoDevices();
	await phone.type(NOTE, (t) => t + "\n- typed live");
	await phone.settle();
	await everyone(mac, phone);
	world.hub.offline.add("phone");
	await phone.type(NOTE, (t) => t + " and more");
	await phone.settle();
	phone.kill();
	world.hub.offline.delete("phone");
	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), START + "\n- typed live and more");
	assert.equal(mac.text(NOTE), START + "\n- typed live and more");
	noCopies(mac, phone);
});

test("live editing on both devices at once still merges letter by letter", async () => {
	const { mac, phone } = await twoDevices();
	await mac.type(NOTE, (t) => t.replace("# Temporary", "# Temporary list"));
	await phone.type(NOTE, (t) => t + "\n- from phone");
	await everyone(mac, phone);
	assert.equal(mac.text(NOTE), "# Temporary list\n- buy milk\n- call bank\n- draft email\n- from phone");
	assert.equal(phone.text(NOTE), mac.text(NOTE));
	noCopies(mac, phone);
});

test("issue 18 (1-2), exact: the phone saved its own edit, was closed for days, the Mac kept editing", async () => {
	const { mac, phone } = await twoDevices();
	await phone.type(NOTE, (t) => t + "\n- phone added this");
	await phone.settle();
	await everyone(mac, phone);
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank about the card").replace("\n- buy milk", ""));
	await mac.settle();
	const expected = mac.text(NOTE);

	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), expected);
	assert.equal(mac.text(NOTE), expected);
	noCopies(mac, phone);
});

test("issue 18 (4), exact: the Mac reopens the note after waking while the phone edited", async () => {
	const { mac, phone } = await twoDevices();
	phone.kill();
	await phone.launch();
	await everyone(mac, phone);
	mac.sleep();
	await phone.type(NOTE, (t) => t.replace("- call bank", "- called bank, done").replace("\n- draft email", ""));
	await phone.settle();
	const expected = phone.text(NOTE);
	await mac.close(NOTE);
	await mac.open(NOTE);
	await mac.wake();
	await everyone(mac, phone);
	assert.equal(mac.text(NOTE), expected);
	assert.equal(phone.text(NOTE), expected);
	noCopies(mac, phone);
});

test("a note open on only one device still picks up changes made elsewhere", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false });
	await mac.type(NOTE, (t) => t.replace("- draft email", "- sent email"));
	await mac.settle();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), START.replace("- draft email", "- sent email"));
	noCopies(mac, phone);
});

test("an index carried over from an older version of the plugin doesn't cause copies", async () => {
	const { mac, phone } = await twoDevices();
	phone.kill();
	const dir = ".obsidian/plugins/supabase-jump";
	const own = phone.vault.text(`${dir}/sync-state-phone.json`)!;
	const legacy = JSON.parse(own);
	delete legacy.deviceId;
	phone.vault.files.delete(`${dir}/sync-state-phone.json`);
	phone.vault.set(`${dir}/sync-state.json`, JSON.stringify(legacy));
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank about the card").replace("\n- buy milk", ""));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), mac.text(NOTE));
	noCopies(mac, phone);
});

test("a phone without any sync index (fresh install or forgotten index) doesn't make copies of old notes", async () => {
	const { mac, phone } = await twoDevices({ phoneOpen: false });
	phone.kill();
	phone.vault.files.delete(".obsidian/plugins/supabase-jump/sync-state-phone.json");
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank about the card"));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), mac.text(NOTE));
	noCopies(mac, phone);
});

test("the phone goes to the background, gets killed by iOS, and the Mac edits meanwhile", async () => {
	const { mac, phone } = await twoDevices();
	await phone.type(NOTE, (t) => t + "\n- from the phone");
	await phone.settle();
	await phone.engine!.flushNow();
	phone.kill();
	await mac.type(NOTE, (t) => t.replace("- draft email", "- email sent"));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	assert.equal(phone.text(NOTE), START.replace("- draft email", "- email sent") + "\n- from the phone");
	assert.equal(mac.text(NOTE), phone.text(NOTE));
	noCopies(mac, phone);
});

test("the app is killed before it saved its index: nothing is lost", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false, phoneOpen: false });
	await phone.type(NOTE, (t) => t + "\n- phone line");
	await phone.engine!.flushQueue();
	phone.kill();
	await mac.receive();
	await mac.type(NOTE, (t) => t.replace("- call bank", "- call bank today"));
	await mac.settle();
	await phone.launch();
	await everyone(mac, phone);
	const all = [mac, phone].flatMap((d) => [...d.vault.files.values()].map((f) => f.text)).join("\n");
	assert.ok(all.includes("- phone line") && all.includes("- call bank today"));
	assert.equal(mac.text(NOTE), phone.text(NOTE));
});

test("a Mac offline for days with the note open, while the phone keeps editing, catches up without copies", async () => {
	const { mac, phone } = await twoDevices();
	mac.sleep();
	for (const line of ["one", "two", "three"]) {
		await phone.type(NOTE, (t) => t + `\n- ${line}`);
		await phone.settle();
	}
	await phone.type(NOTE, (t) => t.replace("- buy milk", "- buy bread"));
	await phone.settle();
	phone.kill();
	await mac.wake();
	await everyone(mac);
	assert.equal(mac.text(NOTE), START.replace("- buy milk", "- buy bread") + "\n- one\n- two\n- three");
	noCopies(mac);
});

test("a new note keeps its creation and modified time on the other device", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false, phoneOpen: false });
	mac.vault.set("Old note.md", "from last year", { ctime: 1700000000000, mtime: 1710000000000 });
	await mac.engine!.onLocalCreateOrModify("Old note.md");
	await mac.settle();
	await phone.receive();
	const file = phone.vault.files.get("Old note.md");
	assert.equal(file?.text, "from last year");
	assert.equal(file?.ctime, 1700000000000);
	assert.equal(file?.mtime, 1710000000000);
});

test("a note that was deleted can be made again with the same name", async () => {
	const { mac, phone } = await twoDevices({ macOpen: false, phoneOpen: false });
	mac.vault.set("Again.md", "first");
	mac.engine!.onLocalCreateOrModify("Again.md");
	await mac.settle();
	await phone.receive();
	mac.vault.files.delete("Again.md");
	mac.engine!.onLocalDelete("Again.md", false);
	await mac.settle();
	await phone.receive();
	assert.equal(phone.vault.text("Again.md"), undefined);
	phone.vault.set("Again.md", "second");
	phone.engine!.onLocalCreateOrModify("Again.md");
	await phone.settle();
	await mac.receive();
	assert.equal(mac.vault.text("Again.md"), "second");
	noCopies(mac, phone);
});
