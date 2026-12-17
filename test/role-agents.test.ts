import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// The repo root from this file: test/ sits one level below it.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agentsDir = path.join(repoRoot, ".pi", "agents");
const extensionsDir = path.join(repoRoot, ".pi", "extensions");

// A read-only role may carry no tool that writes or reaches the network. The bare ext:
// selector exposes every tool the extension registers (bash, git_worktree, sandbox_grant);
// ext:sandbox-bash/bash narrows the selection to the sandboxed bash tool only.
// ext:subagent-rules-injection registers no tool.
const READ_ONLY_TOOLS = ["read", "bash", "grep", "find", "ls", "ext:sandbox-bash/bash", "ext:subagent-rules-injection"];
// The two entries of that set that run a command.
const COMMAND_TOOLS = ["bash", "ext:sandbox-bash/bash"];

/**
 * The role files and the rules each must hold: a read-only role lists read-only tools
 * only, and a role that runs no command additionally carries no shell.
 */
const ROLE_FILES: ReadonlyArray<{ stem: string; readOnly: boolean; noShell: boolean }> = [
	{ stem: "research", readOnly: true, noShell: false },
	{ stem: "review", readOnly: true, noShell: false },
	{ stem: "implementation", readOnly: false, noShell: false },
	{ stem: "ocr", readOnly: true, noShell: true },
	{ stem: "clarify", readOnly: true, noShell: true },
];

const toolsOf = (frontmatter: Record<string, string>): string[] =>
	(frontmatter.tools ?? "").split(",").map((tool) => tool.trim()).filter(Boolean);

/**
 * The rules of a role that runs no command: no shell, one extension it opts into, and the
 * guard pin. Any ext: entry turns the extension tools of a child session into an allowlist
 * of the extensions it names; with none, every loaded extension's tools are in scope,
 * however short the built-in list is. An unpinned `isolated` lets a caller pass isolated:
 * true, which loads no extensions and so no guard. Returns one string per broken rule.
 */
function noShellViolations(frontmatter: Record<string, string>): string[] {
	const violations: string[] = [];
	const tools = toolsOf(frontmatter);
	for (const tool of tools) {
		if (COMMAND_TOOLS.includes(tool)) violations.push(`a role that runs no command lists a tool that runs one: ${tool}`);
	}
	if (!tools.some((tool) => tool.startsWith("ext:"))) {
		violations.push("a role that runs no command must opt into an extension through an ext: entry; without one every extension tool is in scope");
	}
	if (frontmatter.isolated !== "false") {
		violations.push("a role that runs no command must pin isolated: false; undefined lets a caller strip every guard from its session");
	}
	return violations;
}

/**
 * Strict frontmatter split: the file must open with a `---` line, the next lone `---`
 * line closes the block, and every line between must be a `key: value` pair. Anything
 * else is a broken file, not a silently-partial config.
 */
function parseAgentFile(text: string): { frontmatter: Record<string, string>; body: string } {
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") throw new Error("the file must open with a frontmatter block");
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end === -1) throw new Error("the frontmatter block is never closed");
	const frontmatter: Record<string, string> = {};
	for (const line of lines.slice(1, end)) {
		const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (pair === null) throw new Error(`not a key: value line: ${JSON.stringify(line)}`);
		frontmatter[pair[1]] = pair[2].trim();
	}
	return { frontmatter, body: lines.slice(end + 1).join("\n") };
}

const readAgentFile = (stem: string): string => fs.readFileSync(path.join(agentsDir, `${stem}.md`), "utf8");

/**
 * Every rule a role agent file must hold: no `model` or `thinking` key (the roles file
 * owns model choice, and a frontmatter model would lock it), a `display_name` equal to
 * the file stem, a color, replace mode, a body naming the subagent — for the read-only
 * roles, only read-only tools — and, for a role that runs no command, no shell, one
 * extension it opts into, and the guard pin. Returns one string per broken rule.
 */
function agentFileViolations(text: string, stem: string, options: { readOnly: boolean; noShell?: boolean }): string[] {
	let parsed: ReturnType<typeof parseAgentFile>;
	try {
		parsed = parseAgentFile(text);
	} catch (error) {
		return [`frontmatter: ${(error as Error).message}`];
	}
	const { frontmatter, body } = parsed;
	const violations: string[] = [];
	if (frontmatter.model !== undefined) violations.push(`must not set a model key (found: ${frontmatter.model})`);
	if (frontmatter.thinking !== undefined) violations.push(`must not set a thinking key (found: ${frontmatter.thinking})`);
	if (frontmatter.display_name !== stem) violations.push(`display_name must equal the file stem ${stem}`);
	if (frontmatter.color === undefined || frontmatter.color === "") violations.push("color must be set");
	if (frontmatter.prompt_mode !== "replace") violations.push("prompt_mode must be replace");
	if (body.trim() === "") violations.push("the body must be non-empty");
	if (!body.includes(`You are the ${stem} subagent`)) violations.push(`the body must name the ${stem} subagent`);
	const tools = toolsOf(frontmatter);
	if (options.readOnly) {
		violations.push(...tools.filter((tool) => !READ_ONLY_TOOLS.includes(tool)).map((tool) => `read-only role lists a tool outside the allowed set: ${tool}`));
	}
	if (options.noShell === true) violations.push(...noShellViolations(frontmatter));
	return violations;
}

describe("role agent files", () => {
	for (const { stem, readOnly, noShell } of ROLE_FILES) {
		it(`${stem}.md exists and holds every rule`, () => {
			const file = path.join(agentsDir, `${stem}.md`);
			expect(fs.existsSync(file), file).toBe(true);
			const violations = agentFileViolations(readAgentFile(stem), stem, { readOnly, noShell });
			expect(violations, violations.join("\n")).toEqual([]);
		});
	}

	it("the rule checker reports violations, not only that the files pass", () => {
		const fixture = (frontmatter: string[], body: string): string => `---\n${frontmatter.join("\n")}\n---\n${body}`;
		const clean = [
			"description: d",
			"display_name: research",
			"color: cyan",
			"tools: read, bash, grep, find, ls, ext:sandbox-bash/bash",
			"prompt_mode: replace",
		];
		const body = "You are the research subagent.";

		// a clean fixture reports nothing: the checker is not always-violating
		expect(agentFileViolations(fixture(clean, body), "research", { readOnly: true })).toEqual([]);

		// a model or thinking key is the one thing these files must never carry
		const withModel = agentFileViolations(fixture([...clean, "model: x"], body), "research", { readOnly: true });
		expect(withModel.join("\n")).toMatch(/model/);
		const withThinking = agentFileViolations(fixture([...clean, "thinking: high"], body), "research", {
			readOnly: true,
		});
		expect(withThinking.join("\n")).toMatch(/thinking/);

		// a write tool on a read-only role is a violation
		const withWriteTool = agentFileViolations(
			fixture(
				clean.map((line) => (line.startsWith("tools:") ? "tools: read, write" : line)),
				body,
			),
			"research",
			{ readOnly: true },
		);
		expect(withWriteTool.join("\n")).toMatch(/write/);

		// the bare ext:sandbox-bash selector is a violation: it exposes every tool the extension
		// registers, so the allowed set names only the narrowed selector
		const withBareSelector = agentFileViolations(
			fixture(
				clean.map((line) => (line.startsWith("tools:") ? "tools: read, bash, grep, find, ls, ext:sandbox-bash" : line)),
				body,
			),
			"research",
			{ readOnly: true },
		);
		expect(withBareSelector.join("\n")).toMatch(/ext:sandbox-bash/);

		// a display_name that drifts from the stem is a violation
		const withWrongName = agentFileViolations(
			fixture(
				clean.map((line) => (line.startsWith("display_name:") ? "display_name: scribe" : line)),
				body,
			),
			"research",
			{ readOnly: true },
		);
		expect(withWrongName.join("\n")).toMatch(/display_name/);

		// a role that runs no command: a shell tool is a violation, and so is a tools line
		// with no ext: entry, which would put every extension tool in scope
		const noShell = (tools: string, pinned = true): string =>
			agentFileViolations(
				fixture(
					[...clean, ...(pinned ? ["isolated: false"] : [])].map((line) => (line.startsWith("tools:") ? `tools: ${tools}` : line)),
					body,
				),
				"research",
				{ readOnly: true, noShell: true },
			).join("\n");
		expect(noShell("read, ext:subagent-rules-injection")).toBe("");
		expect(noShell("read, bash")).toMatch(/bash/);
		expect(noShell("read, ext:sandbox-bash/bash")).toMatch(/ext:sandbox-bash\/bash/);
		expect(noShell("read")).toMatch(/ext:/);

		// without the pin a caller's isolated: true would load no guard: the checker reports it
		expect(noShell("read, ext:subagent-rules-injection", false)).toMatch(/isolated/);
	});
});

describe("a role that runs no command gets no extension tool", () => {
	// The extension tools of such an agent are exactly the tools of the extensions its file
	// opts into, so each of them must register none. The proof runs the extension the way
	// pi runs it. An isolated agent dir keeps the project copy from standing down in favour
	// of a global twin: a shadowed copy registers nothing and would pass for the wrong reason.
	let agentDir: string;

	beforeEach(() => {
		agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-role-agents-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(agentDir, { recursive: true, force: true });
	});

	for (const { stem } of ROLE_FILES.filter((file) => file.noShell)) {
		it(`${stem}.md opts into extensions that register no tool`, async () => {
			const { frontmatter } = parseAgentFile(readAgentFile(stem));
			const selectors = toolsOf(frontmatter).filter((tool) => tool.startsWith("ext:"));
			expect(selectors, `${stem}.md must opt into an extension`).not.toEqual([]);

			for (const selector of selectors) {
				const name = selector.slice("ext:".length).split("/")[0];
				const file = path.join(extensionsDir, `${name}.ts`);
				expect(fs.existsSync(file), `${stem}.md opts into ${name}`).toBe(true);
				const extension = (await import(pathToFileURL(file).href)).default as (pi: unknown) => void;
				const pi = createFakePi();
				extension(asExtensionAPI(pi));
				// The factory ran as the project copy: a shadowed one registers nothing at all.
				expect([...pi.handlers.keys()], `${name} registered its handlers`).not.toEqual([]);
				expect([...pi.tools.keys()], `${stem} would get every tool of ${name}`).toEqual([]);
			}
		});
	}
});

describe("read-only agent files select the narrowed sandbox-bash tool", () => {
	for (const stem of ["research", "review", "adversarial", "generic-readonly"]) {
		it(`${stem}.md selects ext:sandbox-bash/bash and never the bare selector`, () => {
			const file = path.join(agentsDir, `${stem}.md`);
			expect(fs.existsSync(file), file).toBe(true);
			const { frontmatter } = parseAgentFile(readAgentFile(stem));
			const tools = toolsOf(frontmatter);
			expect(tools, `${stem} must select ext:sandbox-bash/bash`).toContain("ext:sandbox-bash/bash");
			// exact match per entry: ext:sandbox-bash/bash contains the bare selector as a prefix,
			// so a substring check would wrongly pass a bare entry.
			expect(tools, `${stem} must not carry the bare ext:sandbox-bash selector`).not.toContain("ext:sandbox-bash");
		});
	}
});

describe("subagent tag guard", () => {
	it("SYSTEM.md and every AGENTS.md carry no subagent tag literal", () => {
		// The fail-closed subagent check treats a session whose prompt holds the tag as a
		// subagent, so no durable instruction file may ever carry the literal.
		const files = [path.join(repoRoot, ".pi", "SYSTEM.md")];
		const walk = (dir: string): void => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (entry.name === "node_modules" || entry.name === ".git") continue;
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.name === "AGENTS.md") files.push(full);
			}
		};
		walk(repoRoot);
		expect(files.length, "SYSTEM.md plus at least the root AGENTS.md").toBeGreaterThan(1);
		for (const file of files) {
			expect(fs.readFileSync(file, "utf8").includes(SUBAGENT_TAG), file).toBe(false);
		}
	});
});
