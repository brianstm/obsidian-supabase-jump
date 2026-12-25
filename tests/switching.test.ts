import { test } from "node:test";
import assert from "node:assert/strict";
import { Device, World, everyone } from "./world";
import { tick } from "./helpers";

const MAIN = "Main.md";
const OTHER = "Other.md";
const MAIN_TEXT = "# Main\n- the note I use most\n- years of work\n- do not lose";
const OTHER_TEXT = "Shopping\nmilk\neggs\nbread";

async function setup() {
	const world = new World();
	const mac = new Device(world, "mac", "Mac");
	const phone = new Device(world, "phone", "iPhone");
	mac.vault.set(MAIN, MAIN_TEXT);
	mac.vault.set(OTHER, OTHER_TEXT);
	await mac.launch();
	await phone.launch();
	await everyone(mac, phone);
	await mac.open(MAIN);
	return { world, mac, phone };
}

function untouched(...devices: Device[]) {
	for (const d of devices) {
		assert.equal(d.vault.text(MAIN), MAIN_TEXT, `${d.name}: main note`);
		assert.equal(d.vault.text(OTHER), OTHER_TEXT, `${d.name}: other note`);
		assert.deepEqual(d.conflictCopies(), []);
	}
}

for (const readMs of [10, 150, 400, 1500]) {
	test(`issue 20: switching to a note that takes ${readMs}ms to load never fills it with the previous note`, async () => {
		const { world, mac, phone } = await setup();
		await phone.open(OTHER);
		await phone.switchTo(OTHER, MAIN, readMs);
		await tick(4500);
		await everyone(mac, phone);
		untouched(mac, phone);
		assert.equal(phone.text(MAIN), MAIN_TEXT);
		assert.equal(world.server.rows.get("v::Main.md").content, MAIN_TEXT);
	});
}

test("issue 20: the phone starts on one note and opens the main note while it is still syncing", async () => {
	const { mac, phone } = await setup();
	await phone.open(OTHER);
	phone.kill();
	const launching = phone.launch();
	await tick(20);
	await phone.switchTo(OTHER, MAIN, 600);
	await launching;
	await tick(4500);
	await everyone(mac, phone);
	untouched(mac, phone);
});

test("live editing still works after a slow switch", async () => {
	const { mac, phone } = await setup();
	await phone.open(OTHER);
	await phone.switchTo(OTHER, MAIN, 400);
	await phone.type(MAIN, (t) => t + "\n- from the phone");
	await tick(150);
	assert.equal(mac.text(MAIN), MAIN_TEXT + "\n- from the phone");
	await mac.type(MAIN, (t) => t + "\n- from the Mac");
	await tick(150);
	assert.equal(phone.text(MAIN), MAIN_TEXT + "\n- from the phone\n- from the Mac");
	assert.equal(phone.vault.text(OTHER), OTHER_TEXT);
});

test("a remote change never lands in an editor that already moved on to another note", async () => {
	const { mac, phone } = await setup();
	await phone.open(MAIN);
	const editor = phone.editors.get(MAIN)!;
	const loading = editor.load(OTHER, 300);
	await mac.type(MAIN, (t) => t + "\n- typed on the Mac");
	await tick(100);
	assert.equal(editor.text, MAIN_TEXT);
	assert.equal(phone.vault.text(OTHER), OTHER_TEXT);
	await loading;
	assert.equal(editor.text, OTHER_TEXT);
});

test("a note with Windows line endings still goes live", async () => {
	const { mac, phone } = await setup();
	phone.vault.set("Win.md", "one\r\ntwo");
	await phone.open("Win.md");
	assert.ok(phone.live!.isLive("Win.md"));
	void mac;
});

test("typing that isn't saved yet delays live editing until the save, and is kept", async () => {
	const { mac, phone } = await setup();
	phone.vault.set(MAIN, MAIN_TEXT);
	const editorSaved = phone.editorSaved.bind(phone);
	phone.editorSaved = () => {};
	const opened = phone.open(MAIN);
	phone.editors.get(MAIN)!.typeInto(MAIN_TEXT + "\n- quick thought");
	await opened;
	assert.equal(phone.live!.isLive(MAIN), false);
	phone.editorSaved = editorSaved;
	editorSaved(MAIN, phone.text(MAIN)!);
	await tick(300);
	assert.equal(phone.live!.isLive(MAIN), true);
	await tick(4500);
	await everyone(mac, phone);
	assert.equal(mac.text(MAIN), MAIN_TEXT + "\n- quick thought");
	assert.equal(phone.text(MAIN), MAIN_TEXT + "\n- quick thought");
	assert.deepEqual(phone.conflictCopies(), []);
});
