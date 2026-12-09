import { build } from "esbuild";
import { readdirSync, rmSync } from "fs";
import { spawnSync } from "child_process";
import path from "path";

const out = ".test-build";
const tests = readdirSync("tests").filter((f) => f.endsWith(".test.ts"));
rmSync(out, { recursive: true, force: true });

await build({
	entryPoints: tests.map((f) => path.join("tests", f)),
	outdir: out,
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node20",
	alias: { obsidian: "./tests/mocks/obsidian.ts" },
	outExtension: { ".js": ".cjs" },
	logLevel: "warning",
});

const files = tests.map((f) => path.join(out, f.replace(/\.ts$/, ".cjs")));
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
