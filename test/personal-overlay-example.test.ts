import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseOverlayConfig } from "../.pi/extensions/lib/overlay.ts";

const exampleDir = path.resolve(import.meta.dirname, "..", "examples", "personal-overlay");
const read = (rel: string) => fs.readFileSync(path.join(exampleDir, rel), "utf8");

describe("examples/personal-overlay", () => {
	it("ships the files a colleague copies to start an overlay", () => {
		for (const rel of ["README.md", "package.json", ".gitignore", ".pi/skills/example-skill/SKILL.md", ".pi/agents/example-agent.md", "leak-terms.example.txt"]) {
			expect(fs.existsSync(path.join(exampleDir, rel)), rel).toBe(true);
		}
	});

	it("keeps the example skill's folder name and frontmatter name identical", () => {
		// /skill-import --reaudit <name> resolves by folder name and requires the
		// frontmatter name to match it; the example must model that contract.
		const skill = read(".pi/skills/example-skill/SKILL.md");
		expect(skill).toMatch(/^---\r?\nname: example-skill\r?\n/);
	});

	it("declares a private package with exactly the two resource keys pi reads", () => {
		const pkg = JSON.parse(read("package.json")) as { private?: unknown; pi?: Record<string, unknown>; scripts?: Record<string, unknown> };
		expect(pkg.private).toBe(true);
		expect(Object.keys(pkg.pi ?? {}).sort()).toEqual(["skills", "subagents"]);
		expect(pkg.pi?.skills).toEqual(["./.pi/skills"]);
		expect(pkg.pi?.subagents).toEqual(["./.pi/agents"]);
		expect(typeof pkg.scripts?.test).toBe("string");
	});

	it("is named my-overlay and its README points at ~/Projects/my-overlay, not pi-personal", () => {
		const pkg = JSON.parse(read("package.json")) as { name?: string };
		expect(pkg.name).toBe("my-overlay");
		const readme = read("README.md");
		expect(readme).toContain("~/Projects/my-overlay");
		expect(readme).not.toContain("pi-personal");
	});

	it("keeps installed dependencies out of git", () => {
		expect(read(".gitignore").split("\n").map((l) => l.trim())).toContain("node_modules");
	});

	it("explains link, audit and unlink, and keeps keys and tokens out", () => {
		const readme = read("README.md");
		expect(readme).toContain("pi install");
		expect(readme).toContain("/skill-import");
		expect(readme).toContain("pi remove");
		expect(readme).toMatch(/\b(keys?|tokens?)\b/i);
	});

	it("lists two made-up terms and a comment line", () => {
		const lines = read("leak-terms.example.txt").split("\n").map((l) => l.trim()).filter(Boolean);
		expect(lines.filter((l) => l.startsWith("#")).length).toBeGreaterThanOrEqual(1);
		expect(lines.filter((l) => !l.startsWith("#"))).toHaveLength(2);
	});

	it("ships the overlay config example", () => {
		// AC 43: the example folder ships overlay.json.example, shaped like the
		// documented schema and parseable by it, with a neutral role name; the
		// README names /overlay.
		const text = read("overlay.json.example");
		const parsed = parseOverlayConfig(text, { home: exampleDir, file: "overlay.json.example" });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.config.version).toBe(1);
		expect(Object.keys(parsed.config.roles ?? {})).not.toContain("copywriter");
		expect(typeof parsed.config.settings?.theme).toBe("string");
		expect(parsed.config.piSettings).toBeDefined();
		// The pinned doc tests ban these names in some files; the example must not
		// carry them either.
		expect(text).not.toContain("copywriter");
		expect(text).not.toContain("pi-personal");
		expect(read("README.md")).toContain("/overlay");
	});
});
