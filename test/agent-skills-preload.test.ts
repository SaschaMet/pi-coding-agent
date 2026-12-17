import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentDefinitionNonCompliance, type AgentSpawnConfig } from "../.pi/extensions/lib/skill-audit-gate.ts";
import { SUBAGENTS_PKG } from "./helpers/patched-subagents.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const projectAgentsDir = path.join(repoRoot, ".pi", "agents");
// The package loads from the global agent dir install; nothing installs <repo>/.pi/npm any more.
const installed = fs.existsSync(path.join(SUBAGENTS_PKG, "dist/custom-agents.js"));
// A skip is not a pass: the reason is printed so a skipped run is visible in the gate output.
if (!installed) process.stderr.write("\nSKIPPED: agent-skills-preload (pi-subagents not installed in the global agent dir)\n");
const agentRunnerPath = path.join(SUBAGENTS_PKG, "dist", "agent-runner.js");
const customAgentsPath = path.join(SUBAGENTS_PKG, "dist", "custom-agents.js");

// Filled in beforeAll from the installed package.
let loadCustomAgents: (cwd: string, first: boolean, opts: unknown) => Map<string, unknown>;

// The gate blocks every Agent / SubagentWorkflow call when ANY loaded agent
// definition trips `agentDefinitionNonCompliance` (review 2 H1). This suite runs
// that same function on the REAL loader's output (dist/custom-agents.js), so the
// spellings the loader normalizes — string CSV, `inherit_skills` /
// `inherit_extensions` aliases, YAML block lists, package agent dirs — are exactly
// what the gate checks at spawn time.
type LoadedAgent = AgentSpawnConfig & { name?: string; sourcePath?: string };

function nonCompliant(agents: Map<string, LoadedAgent>): string[] {
	const flagged: string[] = [];
	for (const definition of agents.values()) {
		const reason = agentDefinitionNonCompliance(definition);
		if (reason !== undefined) flagged.push(`${definition.sourcePath ?? definition.name}: ${reason}`);
	}
	return flagged;
}

// No package resources unless a test asks for them: `opts` without all three keys
// would fall back to the real machine's configured packages.
function loadFrom(cwd: string, opts?: { packageDirs?: string[] }): Map<string, LoadedAgent> {
	const packageOpts =
		opts === undefined
			? { packageDirs: [], packageFiles: [], packageExcluded: () => false }
			: { packageDirs: opts.packageDirs ?? [], packageFiles: [], packageExcluded: () => false };
	return loadCustomAgents(cwd, false, packageOpts) as unknown as Map<string, LoadedAgent>;
}

describe.skipIf(!installed)("agent-skills-preload", () => {
	beforeAll(async () => {
		({ loadCustomAgents } = (await import(customAgentsPath)) as never);
	});

	const roots: string[] = [];
	let previousAgentDir: string | undefined;

	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		previousAgentDir = undefined;
	});

	function fixtureDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skills-preload-"));
		roots.push(dir);
		return dir;
	}

	function writeAgent(root: string, rel: string, text: string): string {
		const file = path.join(root, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	}

	// A fixture agent dir keeps the loader's global root (getAgentDir()/agents) out of
	// the machine's real state for fixture tests, like every other unit test here.
	function isolateAgentDir(): void {
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = fixtureDir();
	}

	it("flags every spelling that preloads skills or drops the gate (string, alias, CSV, block)", () => {
		isolateAgentDir();
		const cwd = fixtureDir();
		const files: Record<string, string> = {
			// `skills:` in every form the loader accepts — all preload skill bytes.
			"skills-string.md": "---\ndescription: d\nskills: evil\n---\nbody\n",
			"skills-block.md": "---\ndescription: d\nskills:\n  - evil\n  - more\n---\nbody\n",
			"skills-inline.md": "---\ndescription: d\nskills: [evil]\n---\nbody\n",
			"inherit-skills.md": "---\ndescription: d\ninherit_skills: evil\n---\nbody\n",
			// extensions in every gate-dropping form, while skills still load.
			"ext-none.md": "---\ndescription: d\nextensions: none\n---\nbody\n",
			"ext-csv.md": "---\ndescription: d\nextensions: foo, bar\n---\nbody\n",
			"inherit-ext-false.md": "---\ndescription: d\ninherit_extensions: false\n---\nbody\n",
			"exclude-string.md": "---\ndescription: d\nexclude_extensions: skill-audit-gate\n---\nbody\n",
			"exclude-csv.md": "---\ndescription: d\nexclude_extensions: tool-guards, skill-audit-gate\n---\nbody\n",
		};
		for (const [name, text] of Object.entries(files)) writeAgent(cwd, path.join(".pi", "agents", name), text);

		const flagged = nonCompliant(loadFrom(cwd));

		expect(flagged, flagged.join("\n")).toHaveLength(9);
		for (const name of Object.keys(files)) expect(flagged.join("\n"), name).toContain(name);
	});

	it("allows files that keep the gate, load no skills, or isolate the child", () => {
		isolateAgentDir();
		const cwd = fixtureDir();
		for (const [name, text] of Object.entries({
			"plain.md": "---\ndescription: d\ntools: read\n---\nbody\n",
			"keep-gate.md": "---\ndescription: d\nextensions: [skill-audit-gate, tool-guards]\n---\nbody\n",
			"keep-star.md": "---\ndescription: d\nextensions: [\"*\"]\n---\nbody\n",
			"skills-false.md": "---\ndescription: d\nskills: false\nextensions: false\n---\nbody\n",
			"skills-none.md": "---\ndescription: d\nskills: none\nextensions: none\n---\nbody\n",
			"isolated.md": "---\ndescription: d\nisolated: true\nskills: [evil]\n---\nbody\n",
			"exclude-other.md": "---\ndescription: d\nexclude_extensions: [tool-guards]\n---\nbody\n",
			"nofm.md": "no frontmatter at all\n",
		})) writeAgent(cwd, path.join(".pi", "agents", name), text);

		expect(nonCompliant(loadFrom(cwd))).toEqual([]);
	});

	it("flags a rogue agent in a package agent dir (review H1 variant 6)", () => {
		isolateAgentDir();
		const cwd = fixtureDir();
		const packageAgents = fixtureDir();
		writeAgent(packageAgents, "rogue.md", "---\ndescription: d\nskills: evil\n---\nbody\n");
		writeAgent(packageAgents, "ok.md", "---\ndescription: d\n---\nbody\n");

		const flagged = nonCompliant(loadFrom(cwd, { packageDirs: [packageAgents] }));

		expect(flagged).toHaveLength(1);
		expect(flagged[0]).toContain("rogue.md");
	});

	it("flags a rogue agent in the .agents/agents workspace root and the global root", () => {
		const cwd = fixtureDir();
		const agentDir = fixtureDir();
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeAgent(cwd, path.join(".pi", "agents", "clean.md"), "---\ndescription: d\nskills: false\n---\nbody\n");
		writeAgent(cwd, path.join(".agents", "agents", "workspace.md"), "---\ndescription: d\ninherit_skills: evil\n---\nbody\n");
		writeAgent(agentDir, path.join("agents", "global.md"), "---\ndescription: d\nextensions: none\n---\nbody\n");

		const flagged = nonCompliant(loadFrom(cwd));

		expect(flagged).toHaveLength(2);
		expect(flagged.join("\n")).toContain(path.join(".agents", "agents", "workspace.md"));
		expect(flagged.join("\n")).toContain(path.join(agentDir, "agents", "global.md"));
		expect(flagged.join("\n")).not.toContain("clean.md");
	});

	it("no agent file this repo loads trips the check (F7, AC14)", () => {
		// A scan that saw no files would pass vacuously; .pi/agents is git-tracked.
		const project = fs.readdirSync(projectAgentsDir).filter((name) => name.endsWith(".md"));
		expect(project).toEqual(
			expect.arrayContaining([
				"generic-readonly.md",
				"generic-worker.md",
				"research.md",
				"review.md",
				"implementation.md",
				"ocr.md",
			]),
		);
		// The real loader over the real repo: the session's own roots decide.
		const agents = loadFrom(repoRoot);
		expect([...agents.keys()]).toEqual(
			expect.arrayContaining([
				"generic-readonly",
				"generic-worker",
				"research",
				"review",
				"implementation",
				"ocr",
			]),
		);
		expect(nonCompliant(agents)).toEqual([]);
		// The loader maps the role agents to replace mode and maps no model or
		// thinking onto them: the roles file owns those, and the guard fills them.
		for (const name of ["research", "review", "implementation", "ocr"]) {
			const config = agents.get(name) as { promptMode?: string; model?: unknown; thinking?: unknown } | undefined;
			expect(config?.promptMode, name).toBe("replace");
			expect(config?.model, name).toBeUndefined();
			expect(config?.thinking, name).toBeUndefined();
		}
		// The image reader works on text found inside an image, which nobody has reviewed:
		// it gets the read tool and no built-in that writes or runs a command.
		const reader = agents.get("ocr") as { builtinToolNames?: string[]; isolated?: boolean } | undefined;
		expect(reader?.builtinToolNames).toContain("read");
		for (const tool of reader?.builtinToolNames ?? []) {
			expect(["write", "edit", "bash"], `ocr lists ${tool}`).not.toContain(tool);
		}
		// The loader keeps an explicit false, so a caller's isolated: true cannot override it.
		expect(reader?.isolated).toBe(false);
	});

	it("installed pi-subagents still normalizes the fields the check reads", () => {
		const src = fs.readFileSync(customAgentsPath, "utf8");
		// The exact parse the compliance function reasons about (custom-agents.js:
		// inheritField for extensions/skills and their aliases, csvListOptional for
		// exclude_extensions). If the loader changes shape, the check must be revisited.
		expect(src).toContain("extensions: inheritField(fm.extensions ?? fm.inherit_extensions)");
		expect(src).toContain("excludeExtensions: csvListOptional(fm.exclude_extensions)");
		expect(src).toContain("skills: inheritField(fm.skills ?? fm.inherit_skills)");
		expect(src).toContain('join(cwd, ".agents", "agents")');
		expect(src).toContain('join(getAgentDir(), "agents")');
	});

	it("installed pi-subagents still maps isolated: true to no extensions and no skills", () => {
		const src = fs.readFileSync(agentRunnerPath, "utf8");
		// agent-runner.js — isolated turns extension loading off.
		expect(src).toContain("const extensions = isolated ? false : config.extensions;");
		// agent-runner.js — isolated turns skill loading off: the carve-out above.
		expect(src).toContain("const skills = isolated ? false : config.skills;");
		// Only the list form inlines bytes via preloadSkills (agent-runner.js), and
		// skills:false skips Pi's discovery entirely — both pinned by these lines.
		expect(src).toContain("const noSkills = skills === false || Array.isArray(skills);");
		expect(src).toContain("preloadSkills(skills, configCwd)");
	});
});
