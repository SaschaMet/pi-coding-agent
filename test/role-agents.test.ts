import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The repo root from this file: test/ sits one level below it.
const agentsDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), ".pi", "agents");

// A read-only role may carry no tool that writes or reaches the network.
const READ_ONLY_TOOLS = ["read", "bash", "grep", "find", "ls", "ext:sandbox-bash"];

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

/**
 * Every rule a role agent file must hold: no `model` or `thinking` key (the roles file
 * owns model choice, and a frontmatter model would lock it), a `display_name` equal to
 * the file stem, a color, replace mode, a body naming the subagent — and, for the
 * read-only roles, only read-only tools. Returns one string per broken rule.
 */
function agentFileViolations(text: string, stem: string, options: { readOnly: boolean }): string[] {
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
	if (options.readOnly) {
		for (const tool of (frontmatter.tools ?? "").split(",").map((tool) => tool.trim()).filter(Boolean)) {
			if (!READ_ONLY_TOOLS.includes(tool)) violations.push(`read-only role lists a tool outside the allowed set: ${tool}`);
		}
	}
	return violations;
}

describe("role agent files", () => {
	for (const stem of ["research", "review", "implementation"]) {
		it(`${stem}.md exists and holds every rule`, () => {
			const file = path.join(agentsDir, `${stem}.md`);
			expect(fs.existsSync(file), file).toBe(true);
			const violations = agentFileViolations(fs.readFileSync(file, "utf8"), stem, {
				readOnly: stem === "research" || stem === "review",
			});
			expect(violations, violations.join("\n")).toEqual([]);
		});
	}

	it("the rule checker reports violations, not only that the files pass", () => {
		const fixture = (frontmatter: string[], body: string): string => `---\n${frontmatter.join("\n")}\n---\n${body}`;
		const clean = [
			"description: d",
			"display_name: research",
			"color: cyan",
			"tools: read, bash, grep, find, ls, ext:sandbox-bash",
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
	});
});
