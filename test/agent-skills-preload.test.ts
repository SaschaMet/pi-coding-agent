import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = path.resolve(import.meta.dirname, "..");
const projectAgentsDir = path.join(repoRoot, ".pi", "agents");
const globalAgentsDir = path.join(os.homedir(), ".pi", "agent", "agents");
const agentRunnerPath = path.join(repoRoot, ".pi", "npm", "node_modules", "@tintinweb", "pi-subagents", "dist", "agent-runner.js");

// pi-subagents discovers custom agents as top-level *.md files per root
// (dist/custom-agents.js:75); support folders like agents/copywriter/ are not scanned.
function agentFiles(dir: string): { file: string; text: string }[] {
	try {
		return fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.map((name) => {
				const file = path.join(dir, name);
				return { file, text: fs.readFileSync(file, "utf8") };
			});
	} catch {
		// Absent or unreadable (~/.pi/agent/agents is EPERM inside the Pi sandbox):
		// nothing to scan. The project scan below stays non-vacuous instead.
		return [];
	}
}

function frontmatter(text: string): Record<string, unknown> {
	const raw = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)?.[1];
	return raw === undefined ? {} : ((parse(raw) ?? {}) as Record<string, unknown>);
}

// `skills: [names]` is the one subagent path no extension can hook: the package's own
// loader reads the SKILL.md bytes and inlines them into the child prompt
// (dist/skill-loader.js:32-44, dist/agent-runner.js:674-679), bypassing Pi's discovery.
// `skills: false` and `isolated: true` load zero skills instead (dist/agent-runner.js:672,756,
// pinned below), so they stay allowed (spec OQ1).
function listFormSkills(files: { file: string; text: string }[]): string[] {
	return files.flatMap(({ file, text }) => {
		const fm = frontmatter(text);
		return Array.isArray(fm.skills) ? [`${file}: skills: ${JSON.stringify(fm.skills)}`] : [];
	});
}

describe("agent-skills-preload", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
	});

	function fixtureDir(files: Record<string, string>): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skills-preload-"));
		roots.push(dir);
		for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
		return dir;
	}

	it("flags an agent file whose skills: is a list (inline and block form)", () => {
		const dir = fixtureDir({
			"inline.md": "---\ndescription: d\ntools: read\nskills: [code-review, tdd]\n---\nbody\n",
			"block.md": "---\ndescription: d\ntools: read\nskills:\n  - code-review\n  - tdd\n---\nbody\n",
		});
		const flagged = listFormSkills(agentFiles(dir));
		expect(flagged).toHaveLength(2);
		expect(flagged.join("\n")).toContain("inline.md");
		expect(flagged.join("\n")).toContain("block.md");
	});

	it("allows skills: false and isolated: true — both load zero skills (OQ1)", () => {
		const dir = fixtureDir({
			"false.md": "---\ndescription: d\nskills: false\n---\nbody\n",
			"isolated.md": "---\ndescription: d\nisolated: true\n---\nbody\n",
			"plain.md": "no frontmatter at all\n",
		});
		expect(listFormSkills(agentFiles(dir))).toEqual([]);
	});

	it("no agent file in .pi/agents or ~/.pi/agent/agents preloads skills (AC14)", () => {
		const project = agentFiles(projectAgentsDir);
		// A scan that saw no files would pass vacuously; .pi/agents is git-tracked.
		expect(project.map((f) => path.basename(f.file))).toEqual(
			expect.arrayContaining(["copywriter.md", "generic-readonly.md", "generic-worker.md"]),
		);
		expect(listFormSkills(project)).toEqual([]);
		expect(listFormSkills(agentFiles(globalAgentsDir))).toEqual([]);
	});

	it("installed pi-subagents still maps isolated: true to no extensions and no skills", () => {
		const src = fs.readFileSync(agentRunnerPath, "utf8");
		// agent-runner.js:668 — isolated turns extension loading off.
		expect(src).toContain("const extensions = isolated ? false : config.extensions;");
		// agent-runner.js:672 — isolated turns skill loading off: the carve-out above.
		expect(src).toContain("const skills = isolated ? false : config.skills;");
		// agent-runner.js:756 — skills:false and skills:[...] both skip Pi's discovery;
		// only the list form then inlines bytes via preloadSkills (agent-runner.js:675).
		expect(src).toContain("const noSkills = skills === false || Array.isArray(skills);");
		expect(src).toContain("preloadSkills(skills, configCwd)");
	});
});
