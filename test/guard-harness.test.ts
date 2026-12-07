import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decidedPrinting, runLauncherWithCli } from "./helpers/guard-launcher.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const guardPath = path.join(repoRoot, ".pi/bin/guard");
const harnessPath = path.join(repoRoot, ".pi/security/guard-harness.ts");

describe("guard launcher and harness", () => {
	// The tool name comes from the profile's fixed args, so a missing or foreign name must never pick a
	// checker file: the launcher refuses before it builds any path from it.
	it("refuses an unknown or missing tool name and runs no checker", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-unknown-tool-"));
		try {
			fs.mkdirSync(path.join(root, "bin"));
			fs.mkdirSync(path.join(root, "security"));
			fs.copyFileSync(guardPath, path.join(root, "bin", "guard"));
			// A checker that prints if it ever ran: empty stdout proves the refusal came first.
			fs.writeFileSync(path.join(root, "security", "evil-guard-cli.ts"), decidedPrinting("ran"));
			for (const args of [[], ["evil", "ps"]]) {
				const label = JSON.stringify(args);
				const res = spawnSync("/bin/bash", [path.join(root, "bin", "guard"), ...args], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
				expect(res.status, label).toBe(126);
				expect(res.stderr.trim(), label).toMatch(/^guard refused: unknown tool/);
				expect(res.stdout, label).toBe("");
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	// Every checker loads the harness statically; a partial copy crashes node before the verdict, and the
	// launcher must turn that into a refusal instead of silence.
	it("refuses a checker that cannot load its harness as a crash", () => {
		const res = runLauncherWithCli(guardPath, "gh", 'import "./guard-harness.ts";\n', ["auth", "status"]);
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^gh refused: checker crashed \(exit 1\)$/);
	});

	// The launcher reads the verdict from fd 6 before it looks at the exit code; a verdict written after
	// the real tool starts would let the tool hold the pipe open.
	it("guard.run reports the verdict before it starts the real tool", () => {
		const text = fs.readFileSync(harnessPath, "utf8");
		const run = text.indexOf("run(bin, argv");
		expect(run).toBeGreaterThan(-1);
		const decided = text.indexOf("markDecided();", run);
		const spawn = text.indexOf("spawnSync(", run);
		expect(decided).toBeGreaterThan(run);
		expect(spawn).toBeGreaterThan(run);
		expect(decided).toBeLessThan(spawn);
	});

	it("toolArgs drops only one leading --", async () => {
		const { toolArgs } = await import("../.pi/security/guard-harness.ts");
		expect(toolArgs(["node", "guard-cli", "--", "--", "x"])).toEqual(["--", "x"]);
	});

	// The tool sandboxes read nothing outside agent bin/ and security/, so any non-node: import would
	// crash every checker at module load.
	it("the harness imports only node built-ins", () => {
		const text = fs.readFileSync(harnessPath, "utf8");
		const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1]!);
		expect(specs.length).toBeGreaterThan(0);
		for (const spec of specs) expect(spec.startsWith("node:"), spec).toBe(true);
	});
});