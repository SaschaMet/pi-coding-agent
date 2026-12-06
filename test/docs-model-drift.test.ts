import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as lib from "../.pi/extensions/lib/model-roles.ts";

/**
 * A doc that names a concrete `provider/model` id goes stale the moment the roles file
 * moves that model. These docs must not restate the mapping, so a named id the merged
 * roles file does not offer is a failure here rather than a wrong instruction an agent
 * acts on later.
 *
 * Scope is the docs an agent reads to act: the reference, the system prompt, the README
 * and the machine-config example. `docs/plans/` and `docs/specs/` stay out — they are
 * historical records and legitimately name the models a past session used.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DOC_DIRS = ["docs/reference", "examples/machine-config"];
const DOC_FILES = [".pi/SYSTEM.md", "README.md"];

function collectDocs(): string[] {
	const found: string[] = [];
	for (const dir of DOC_DIRS) {
		const abs = path.join(REPO_ROOT, dir);
		if (!fs.existsSync(abs)) continue;
		for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".md")) found.push(path.join(dir, entry.name));
		}
	}
	for (const file of DOC_FILES) {
		if (fs.existsSync(path.join(REPO_ROOT, file))) found.push(file);
	}
	return found;
}

/** A truncated id on purpose: `zai/glm-5.` or `claude-bridge/claude-` is a pattern, not a model. */
function isConcrete(id: string): boolean {
	return !/[.-]$/.test(id);
}

describe("docs do not name a model the roles file does not offer", () => {
	it("every concrete provider/model id in the acting docs resolves in the merged roles file", () => {
		const roles = lib.loadModelRoles(path.join(REPO_ROOT, ".pi", "model-roles.json"));
		const offered = lib.allowedModels(roles);
		// Only the providers the roles file uses: that keeps `dev/docs` and
		// `github.com/earendil-works/...` out of the match without a URL parser.
		const providers = [...new Set(offered.map((model) => model.split("/")[0]))];
		expect(providers.length).toBeGreaterThan(0);
		const pattern = new RegExp(`\\b(${providers.join("|")})/([A-Za-z0-9][A-Za-z0-9._-]*)`, "g");
		const known = new Set(offered);
		const stale: string[] = [];

		for (const rel of collectDocs()) {
			const lines = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split("\n");
			lines.forEach((line, index) => {
				for (const match of line.matchAll(pattern)) {
					const id = match[0];
					if (!isConcrete(id)) continue;
					if (!known.has(id)) stale.push(`${rel}:${index + 1} ${id}`);
				}
			});
		}

		expect(stale, `docs name a model the roles file does not offer:\n${stale.join("\n")}`).toEqual([]);
	});
});