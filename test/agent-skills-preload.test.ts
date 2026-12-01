import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = path.resolve(import.meta.dirname, "..");
const projectAgentsDir = path.join(repoRoot, ".pi", "agents");
const agentRunnerPath = path.join(repoRoot, ".pi", "npm", "node_modules", "@tintinweb", "pi-subagents", "dist", "agent-runner.js");
const customAgentsPath = path.join(repoRoot, ".pi", "npm", "node_modules", "@tintinweb", "pi-subagents", "dist", "custom-agents.js");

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

// pi-subagents reads agent definitions from four roots (dist/custom-agents.js:49-51):
// <cwd>/.pi/agents (project), <cwd>/.agents/agents (shared .agents workspace), and
// getAgentDir()/agents (default ~/.pi/agent/agents) at user level. The user-level
// `.agents` form mirrors Pi's own ~/.agents/skills root (package-manager.js:2182);
// both user roots are scanned with absence and EPERM tolerated (inside the Pi sandbox
// ~/.pi reads fail), so a per-machine copy cannot preload skills unnoticed.
function scanAgentRoots(projectRoot: string, home = os.homedir()): { file: string; text: string }[] {
	return [
		path.join(projectRoot, ".pi", "agents"),
		path.join(projectRoot, ".agents", "agents"),
		path.join(home, ".pi", "agent", "agents"),
		path.join(home, ".agents", "agents"),
	].flatMap((dir) => agentFiles(dir));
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

// Review F7: an agent file that turns the gate off while skills still load. The child
// then runs Pi's skill discovery with no skill-audit-gate (agent-runner.js:756-796:
// extensions:false loads nothing, an extensions: list is an allowlist, exclude_extensions
// is a denylist that wins). Only `skills: false` and `isolated: true` stay safe (no skills).
const GATE_NAME = "skill-audit-gate";

function extensionEntryKeepsGate(entry: string): boolean {
	if (entry === "*") return true;
	if (entry.includes("/") || entry.includes("\\") || entry.startsWith("~")) {
		const base = path.basename(entry).replace(/\.(ts|js)$/, "");
		const name = base === "index" ? path.basename(path.dirname(entry)) : base;
		return name.toLowerCase() === GATE_NAME;
	}
	return entry.toLowerCase() === GATE_NAME;
}

function disablesGate(fm: Record<string, unknown>): boolean {
	if (fm.skills === false || fm.isolated === true) return false;
	if (fm.extensions === false) return true;
	if (Array.isArray(fm.extensions) && !fm.extensions.some((e) => typeof e === "string" && extensionEntryKeepsGate(e))) return true;
	if (Array.isArray(fm.exclude_extensions) && fm.exclude_extensions.some((e) => typeof e === "string" && extensionEntryKeepsGate(e))) return true;
	return false;
}

function gateDisablingAgents(files: { file: string; text: string }[]): string[] {
	return files.flatMap(({ file, text }) => {
		const fm = frontmatter(text);
		return disablesGate(fm) ? [`${file}: ${JSON.stringify({ extensions: fm.extensions, exclude_extensions: fm.exclude_extensions, skills: fm.skills, isolated: fm.isolated })}`] : [];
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

	it("flags an agent file that disables the skill-audit-gate while skills still load (F7)", () => {
		const dir = fixtureDir({
			"ext-false.md": "---\ndescription: d\nextensions: false\n---\nbody\n",
			"ext-list.md": "---\ndescription: d\nextensions: [tool-guards, gates]\n---\nbody\n",
			"ext-block.md": "---\ndescription: d\nextensions:\n  - tool-guards\n---\nbody\n",
			"exclude.md": "---\ndescription: d\nextensions: true\nexclude_extensions: [skill-audit-gate]\n---\nbody\n",
			"exclude-case.md": "---\ndescription: d\nexclude_extensions:\n  - Skill-Audit-Gate\n---\nbody\n",
		});
		const flagged = gateDisablingAgents(agentFiles(dir));
		expect(flagged).toHaveLength(5);
		for (const name of ["ext-false.md", "ext-list.md", "ext-block.md", "exclude.md", "exclude-case.md"]) {
			expect(flagged.join("\n")).toContain(name);
		}
	});

	it("allows agent files that keep the gate, or load no skills (F7)", () => {
		const dir = fixtureDir({
			"keep-name.md": "---\ndescription: d\nextensions: [skill-audit-gate, tool-guards]\n---\nbody\n",
			"keep-star.md": "---\ndescription: d\nextensions: [\"*\"]\n---\nbody\n",
			"keep-path.md": '---\ndescription: d\nextensions: ["~/.pi/agent/extensions/skill-audit-gate.ts"]\n---\nbody\n',
			"skills-false.md": "---\ndescription: d\nextensions: false\nskills: false\n---\nbody\n",
			"isolated.md": "---\ndescription: d\nextensions: false\nisolated: true\n---\nbody\n",
			"plain.md": "---\ndescription: d\ntools: read\n---\nbody\n",
			"exclude-other.md": "---\ndescription: d\nexclude_extensions: [tool-guards]\n---\nbody\n",
		});
		expect(gateDisablingAgents(agentFiles(dir))).toEqual([]);
	});

	it("no agent file in any agent root disables the skill-audit-gate (F7)", () => {
		const project = agentFiles(projectAgentsDir);
		expect(project.map((f) => path.basename(f.file))).toEqual(
			expect.arrayContaining(["copywriter.md", "generic-readonly.md", "generic-worker.md"]),
		);
		expect(gateDisablingAgents(scanAgentRoots(repoRoot))).toEqual([]);
	});

	it("no agent file in any agent root preloads skills (AC14)", () => {
		const project = agentFiles(projectAgentsDir);
		// A scan that saw no files would pass vacuously; .pi/agents is git-tracked.
		expect(project.map((f) => path.basename(f.file))).toEqual(
			expect.arrayContaining(["copywriter.md", "generic-readonly.md", "generic-worker.md"]),
		);
		expect(listFormSkills(scanAgentRoots(repoRoot))).toEqual([]);
	});

	it("scans the .agents/agents workspace root and the user-level roots (fixture)", () => {
		const projectRoot = fixtureDir({});
		const home = fixtureDir({});
		const write = (root: string, dir: string, name: string, text: string) => {
			const target = path.join(root, dir, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, text);
		};
		write(projectRoot, ".pi/agents", "clean.md", "---\ndescription: d\nskills: false\n---\nbody\n");
		write(projectRoot, ".agents/agents", "inline.md", "---\ndescription: d\nskills: [code-review]\n---\nbody\n");
		write(home, ".pi/agent/agents", "clean.md", "---\ndescription: d\nskills: false\n---\nbody\n");
		write(home, ".agents/agents", "user.md", "---\ndescription: d\nskills:\n  - tdd\n---\nbody\n");

		const flagged = listFormSkills(scanAgentRoots(projectRoot, home));

		// A root the scan missed would leave its file unflagged; the clean files prove
		// the flags come from the right roots, not from any file anywhere.
		expect(flagged).toHaveLength(2);
		expect(flagged.join("\n")).toContain(path.join(".agents", "agents", "inline.md"));
		expect(flagged.join("\n")).toContain(path.join(".agents", "agents", "user.md"));
		expect(flagged.join("\n")).not.toContain("clean.md");
	});

	it("installed pi-subagents loads .agents/agents as a workspace root", () => {
		const src = fs.readFileSync(customAgentsPath, "utf8");
		// custom-agents.js:50 — the shared .agents/agents workspace, read from the cwd.
		expect(src).toContain('join(cwd, ".agents", "agents")');
		// custom-agents.js:49 — the user-level root (getAgentDir()/agents).
		expect(src).toContain("join(getAgentDir(), \"agents\")");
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
