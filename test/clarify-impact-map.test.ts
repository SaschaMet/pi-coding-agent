import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Live config is read for its structure only. A failure names the file to update.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROLE_PROMPT = ".pi/agents/role-prompts/clarify.md";
const MAP_REFERENCE = ".pi/docs/impact-map.md";
// The four marks are one contract: the agent's draft, the map file and its picture must name the same set.
const MARKS = ["check", "implied", "open", "stated"];

type Node = { text: unknown; mark: unknown };
type Answer = Node & { where?: Node[] };
type Ask = Node & { answers?: Answer[] };
type Actor = Node & { asks?: Ask[] };
type Map = { why?: Node; actors?: Actor[] };
type Example = { map?: Map };

const read = (relative: string): string => fs.readFileSync(path.join(repoRoot, relative), "utf8");

/** The JSON example lines of the role prompt: each line that opens with the answer's first field. */
function exampleLinesOf(prompt: string): string[] {
	return prompt.split("\n").filter((line) => line.startsWith('{"needs_clarification"'));
}

/** Every node of a map, each with whether it is a place node. */
function nodesOf(map: Map | undefined): Array<{ node: Node; isPlace: boolean }> {
	const nodes: Array<{ node: Node; isPlace: boolean }> = [];
	if (map?.why) nodes.push({ node: map.why, isPlace: false });
	for (const actor of map?.actors ?? []) {
		nodes.push({ node: actor, isPlace: false });
		for (const ask of actor.asks ?? []) {
			nodes.push({ node: ask, isPlace: false });
			for (const answer of ask.answers ?? []) {
				nodes.push({ node: answer, isPlace: false });
				for (const place of answer.where ?? []) nodes.push({ node: place, isPlace: true });
			}
		}
	}
	return nodes;
}

/** The lines of the first Mermaid fence of a Markdown text. */
function firstFenceOf(text: string): string[] | undefined {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => line.trim() === "```mermaid");
	if (start < 0) return undefined;
	const end = lines.indexOf("```", start + 1);
	return end < 0 ? undefined : lines.slice(start + 1, end);
}

/** The node ids a flowchart defines: a word that opens a bracketed label. */
function nodeIdsOf(fence: string[]): string[] {
	return fence.flatMap((line) => {
		const match = line.match(/^\s*([A-Za-z0-9_]+)\[/);
		return match === null ? [] : [match[1]];
	});
}

/** Every node id the `class` lines of a flowchart list. The last word of such a line is the style's name. */
function styledIdsOf(fence: string[]): string[] {
	return fence.flatMap((line) => {
		const match = line.match(/^\s*class\s+(.+)$/);
		if (match === null) return [];
		const words = match[1].split(/[,\s]+/).filter(Boolean);
		return words.slice(0, -1);
	});
}

/** The names a flowchart's `classDef` lines define. */
function styleNamesOf(fence: string[]): string[] {
	return fence.flatMap((line) => {
		const match = line.match(/^\s*classDef\s+([A-Za-z0-9_]+)/);
		return match === null ? [] : [match[1]];
	});
}

/** The marks a Markdown text's table lists in its first column. */
function tableMarksOf(text: string): string[] {
	const marks = [...text.matchAll(/^\| `([a-z]+)` \|/gm)].map((match) => match[1]);
	return [...new Set(marks)].sort();
}

describe("the clarify role prompt's JSON examples", () => {
	const prompt = read(ROLE_PROMPT);
	const lines = exampleLinesOf(prompt);
	const examples = lines.flatMap((line) => {
		try {
			return [JSON.parse(line) as Example];
		} catch {
			return [];
		}
	});

	it("all parse, and each holds a map whose every node carries a text and one of the four marks", () => {
		expect(lines.length, `${ROLE_PROMPT} shows no JSON example`).toBeGreaterThan(0);
		expect(examples.length, `${lines.length - examples.length} example line(s) in ${ROLE_PROMPT} do not parse`).toBe(lines.length);
		for (const example of examples) {
			const nodes = nodesOf(example.map);
			expect(nodes.length, `an example in ${ROLE_PROMPT} holds no map`).toBeGreaterThan(0);
			for (const { node } of nodes) {
				expect(typeof node.text, `a node in an example in ${ROLE_PROMPT} has no text`).toBe("string");
				expect(MARKS, `a node in an example in ${ROLE_PROMPT} has mark ${String(node.mark)}`).toContain(node.mark);
			}
		}
	});

	it("mark a place node as check or open, never as a guess", () => {
		for (const example of examples) {
			const places = nodesOf(example.map).filter(({ isPlace }) => isPlace);
			expect(places.length, `an example in ${ROLE_PROMPT} shows no place node`).toBeGreaterThan(0);
			for (const { node } of places) {
				const mark = String(node.mark);
				expect(["check", "open"], `the place node ${JSON.stringify(node.text)} in an example in ${ROLE_PROMPT} has mark ${mark}`).toContain(mark);
			}
		}
	});
});

describe("the impact map reference's example picture", () => {
	const text = fs.existsSync(path.join(repoRoot, MAP_REFERENCE)) ? read(MAP_REFERENCE) : "";
	const fence = firstFenceOf(text) ?? [];
	const defined = nodeIdsOf(fence);
	const styled = styledIdsOf(fence);
	const styleNames = [...new Set(styleNamesOf(fence))].sort();

	it("styles only nodes it defines", () => {
		expect(fence.length, `${MAP_REFERENCE} is missing or holds no mermaid fence`).toBeGreaterThan(0);
		expect(styled.length, `the picture in ${MAP_REFERENCE} styles no node`).toBeGreaterThan(0);
		for (const id of styled) {
			expect(defined, `the picture in ${MAP_REFERENCE} styles the undefined node ${id}`).toContain(id);
		}
	});

	it("names the four marks in its table, and one style per mark in its picture", () => {
		const tableMarks = tableMarksOf(text);
		expect(tableMarks, `the marks table of ${MAP_REFERENCE} does not name the four marks`).toEqual(MARKS);
		expect(styleNames, `the styles of the picture in ${MAP_REFERENCE} and the marks of its table differ`).toEqual(tableMarks);
	});
});
