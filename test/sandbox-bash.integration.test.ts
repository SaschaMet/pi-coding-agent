import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

describe("bash tool ownership", () => {
	// pi resolves a tool name to the last registration, so a second bash would silently bypass the sandbox.
	it("no other installed extension registers a bash tool", () => {
		const agentDir = path.join(os.homedir(), ".pi", "agent");
		const roots = [
			...[".pi/npm/node_modules", ".pi/extensions", ".pi/local-packages"].map((p) => path.join(repoRoot, p)),
			...["npm/node_modules", "extensions", "local-packages"].map((p) => path.join(agentDir, p)),
		];
		const offenders: string[] = [];
		// Test folders and files never register a live tool; skipping them keeps the walk short.
		const skipDir = new Set(["@earendil-works", "test", "tests", "__tests__", "coverage"]);
		const walk = (dir: string, depth: number) => {
			if (!fs.existsSync(dir) || depth > 8) return;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					if (skipDir.has(entry.name) || (entry.name === "node_modules" && depth > 0)) continue;
					walk(full, depth + 1);
				} else if (/\.(ts|js|mjs)$/.test(entry.name) && !/\.(d|test|spec)\.(ts|js|mjs)$/.test(entry.name)) {
					const source = fs.readFileSync(full, "utf8");
					// Cheap precheck: only a file that registers a tool can be an offender, so the
					// regexes run only on candidates. Same result: an offender needs both checks.
					if (!source.includes("registerTool")) continue;
					const definesBash = /name:\s*["']bash["']/.test(source) || /createBashTool(Definition)?\(/.test(source);
					if (definesBash) offenders.push(full);
				}
			}
		};
		for (const root of roots) walk(root, 0);
		// The global copy appears once the extension is synced; any other file is an override.
		const allowed = new Set([path.join(repoRoot, ".pi/extensions/sandbox-bash.ts"), path.join(agentDir, "extensions/sandbox-bash.ts")]);
		expect(offenders.filter((file) => !allowed.has(file))).toEqual([]);
		expect(offenders).toContain(path.join(repoRoot, ".pi/extensions/sandbox-bash.ts"));
		// Walking every installed package is slow under full-suite load (under 1s alone, over 30s seen).
	}, 120_000);
});