import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeServer, makeEngine } from "./helpers";

type Any = any;

function rng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
}

const PATH = "note.md";
let copiesSeen = 0;
let cleanMerges = 0;

// Two devices take turns adding lines and syncing in random order, sometimes without syncing in between.
// Whatever happens, no typed line may disappear and both devices must end up with the same note.
for (let seed = 1; seed <= 150; seed++) {
	test(`random two-device session #${seed} keeps every line and converges`, async () => {
		const rand = rng(seed);
		const server = new FakeServer();
		const devices = [
			makeEngine({ server, deviceId: "mac", deviceName: "Mac" }),
			makeEngine({ server, deviceId: "phone", deviceName: "iPhone" }),
		];
		devices[0]!.vault.set(PATH, "start");
		await devices[0]!.engine.fullSync({ silent: true });
		await devices[1]!.engine.fullSync({ silent: true });

		const typed: string[] = [];
		const steps = 4 + Math.floor(rand() * 10);
		for (let i = 0; i < steps; i++) {
			const d = devices[rand() < 0.5 ? 0 : 1]!;
			if (rand() < 0.65) {
				const lines = (d.vault.text(PATH) ?? "").split("\n");
				const line = `${d.settings.deviceName} line ${i} (${seed})`;
				lines.splice(Math.floor(rand() * (lines.length + 1)), 0, line);
				d.vault.set(PATH, lines.join("\n"));
				typed.push(line);
			} else {
				await d.engine.fullSync({ silent: true });
			}
		}
		for (let round = 0; round < 3; round++) {
			for (const d of devices) await d.engine.fullSync({ silent: true });
		}

		const [a, b] = devices as [Any, Any];
		assert.equal(a.vault.text(PATH), b.vault.text(PATH), "both devices show the same note");
		const everything = [a, b].flatMap((d: Any) => [...d.vault.files.values()].map((f: Any) => f.text)).join("\n");
		for (const line of typed) assert.ok(everything.includes(line), `lost "${line}"`);
		const copies = [...a.vault.files.keys()].filter((p: string) => p.includes("conflict")).length;
		copiesSeen += copies;
		if (copies === 0 && typed.length > 0) cleanMerges++;
		for (const d of devices) d.engine.stop();
	});
}

test("the random sessions really hit both conflicts and clean merges", () => {
	assert.ok(copiesSeen > 0, "no session produced a real conflict");
	assert.ok(cleanMerges > 0, "no session merged cleanly");
});
