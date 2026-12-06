import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type RunResult, SKILL_DIR, readJson, run, runDirOf, setupVisualDiffRepo, teardownVisualDiffRepo, tmpRoot, twoFileChange, write } from "./helpers/visual-diff.ts";

beforeEach(() => {
	setupVisualDiffRepo();
});

afterEach(() => {
	teardownVisualDiffRepo();
});


// ---------------------------------------------------------------- render

function collectRun(): string {
	const res = run(["collect"]);
	expect(res.status, res.stderr).toBe(0);
	return runDirOf(res);
}

function hunkIds(dir: string): string[] {
	return readJson<{ id: string }[]>(dir, "hunks.json").map((h) => h.id);
}

function narrative(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		mode: "summary",
		title: "Test change",
		what: "Changes a and b.",
		why: "Because `tests` need it.",
		intent: "inferred",
		themes: [],
		...overrides,
	};
}

function writeNarrative(dir: string, value: unknown): void {
	fs.writeFileSync(path.join(dir, "narrative.json"), JSON.stringify(value, null, 2));
}

function render(dir: string, extra: string[] = ["--no-open"], env: Record<string, string> = {}): RunResult {
	return run(["render", "--dir", dir, ...extra], env);
}

function html(dir: string): string {
	return fs.readFileSync(path.join(dir, "visual-diff.html"), "utf-8");
}

function inlineScripts(page: string): string[] {
	return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}

function diffBlocks(page: string): { theme: string; files: { newName: string; blocks: unknown[] }[] }[] {
	return [...page.matchAll(/<script type="application\/json" data-vd-diff data-vd-theme="([^"]*)"[^>]*>([\s\S]*?)<\/script>/g)].map(
		(m) => ({ theme: m[1], files: JSON.parse(m[2]) }),
	);
}

describe("visual-diff render: page", () => {
	it("writes one self-contained page with a hash-based CSP", () => {
		twoFileChange();
		const dir = collectRun();
		const [h1, h2] = hunkIds(dir);
		writeNarrative(dir, narrative({ themes: [{ id: "t1", title: "Both", importance: 3, summary: "s", hunks: [h1, h2] }] }));
		const before = fs.readdirSync(dir).sort();

		const res = render(dir);
		expect(res.status, res.stderr).toBe(0);
		expect(res.stdout.trim()).toBe(path.join(dir, "visual-diff.html"));
		expect(fs.readdirSync(dir).sort()).toEqual([...before, "visual-diff.html"].sort());

		const page = html(dir);
		const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)?.[1] ?? "";
		expect(csp.startsWith("default-src 'none';")).toBe(true);
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("form-action 'none'");
		expect(csp).toContain("style-src 'unsafe-inline'");
		const hashes = [...csp.matchAll(/'sha256-([^']+)'/g)].map((m) => m[1]).sort();
		const scripts = inlineScripts(page);
		expect(scripts.length).toBeGreaterThan(0);
		const actual = scripts.map((s) => crypto.createHash("sha256").update(s).digest("base64")).sort();
		expect(hashes).toEqual(actual);
		expect(page).not.toMatch(/(src|href)\s*=\s*["']?(https?:|\/\/)/i);
		expect(page).not.toMatch(/url\(\s*["']?(https?:|\/\/)/i);

		for (const f of ["diff2html-ui-slim.min.js", "diff2html.min.css", "hljs-github.min.css", "hljs-github-dark.min.css"]) {
			expect(page).toContain(fs.readFileSync(path.join(SKILL_DIR, "vendor", f), "utf-8").trim());
		}
		expect(page).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{[\s\S]*github-dark|@media \(prefers-color-scheme: dark\)\s*\{/);
		expect(page).toContain("<code>tests</code>");
		expect(page).toContain("main");
	});

	it("escapes hostile diff content, file names and narrative text", () => {
		write("src/a.ts", "<script>alert(1)</script>\n");
		write("<img src=x onerror=alert(2)>.js", "x\n");
		const dir = collectRun();
		writeNarrative(dir, narrative({ title: "</script><img src=x onerror=alert(1)>", what: "a b \"q\"" }));
		const res = render(dir);
		expect(res.status, res.stderr).toBe(0);
		const page = html(dir);
		expect(page).not.toContain("<script>alert(1)</script>");
		expect(page).not.toContain("<img src=x onerror=alert(2)>");
		expect(page).not.toContain("</script><img src=x onerror=alert(1)>");
		expect(page).not.toContain(" ");
	});

	it("gives each theme only its own hunks and one layout toggle", () => {
		twoFileChange();
		const dir = collectRun();
		const [h1, h2] = hunkIds(dir);
		writeNarrative(
			dir,
			narrative({
				themes: [
					{ id: "ta", title: "A", importance: 2, summary: "a", hunks: [h1], notes: [{ hunk: h1, line: 1, side: "new", kind: "risk", text: "watch this" }] },
					{ id: "tb", title: "B", importance: 5, summary: "b", hunks: [h2] },
				],
			}),
		);
		expect(render(dir).status).toBe(0);
		const page = html(dir);
		const blocks = diffBlocks(page);
		expect(blocks.map((b) => b.theme)).toEqual(["tb", "ta"]);
		expect(blocks[0].files.map((f) => f.newName)).toEqual(["src/b.ts"]);
		expect(blocks[1].files.map((f) => f.newName)).toEqual(["src/a.ts"]);
		expect(page.match(/data-vd-toggle/g)?.length).toBe(1);
		expect(page).toMatch(/src\/a\.ts:1[\s\S]*watch this/);
	});

	it("puts unassigned hunks in a last 'Other changes' theme", () => {
		twoFileChange();
		const dir = collectRun();
		const [h1] = hunkIds(dir);
		writeNarrative(dir, narrative({ themes: [{ id: "t1", title: "A", importance: 1, summary: "a", hunks: [h1] }] }));
		expect(render(dir).status).toBe(0);
		const page = html(dir);
		const blocks = diffBlocks(page);
		expect(blocks.map((b) => b.theme)).toEqual(["t1", "other"]);
		expect(blocks[1].files.map((f) => f.newName)).toEqual(["src/b.ts"]);
		expect(page).toContain("Other changes");
		expect(page).toContain("The narrative does not explain these hunks.");
	});
});

describe("visual-diff render: validation", () => {
	function expectRejected(dir: string, value: unknown, ...needles: string[]): void {
		writeNarrative(dir, value);
		const res = render(dir);
		expect(res.status).toBe(2);
		for (const n of needles) expect(res.stderr).toContain(n);
		expect(fs.existsSync(path.join(dir, "visual-diff.html"))).toBe(false);
	}

	it("rejects unknown hunk ids", () => {
		twoFileChange();
		const dir = collectRun();
		expectRejected(dir, narrative({ themes: [{ id: "t", title: "T", importance: 1, summary: "s", hunks: ["h99"] }] }), "h99");
	});

	it("rejects a hunk in two themes", () => {
		twoFileChange();
		const dir = collectRun();
		expectRejected(
			dir,
			narrative({
				themes: [
					{ id: "t1", title: "T", importance: 1, summary: "s", hunks: ["h1"] },
					{ id: "t2", title: "U", importance: 1, summary: "s", hunks: ["h1"] },
				],
			}),
			"h1",
		);
	});

	it("rejects wrong version, wrong mode, missing fields and unknown fields at any level", () => {
		twoFileChange();
		const dir = collectRun();
		const bad = narrative({
			version: 2,
			mode: "teach",
			extra: true,
			themes: [{ id: "t", title: "T", importance: 1, summary: "s", hunks: ["h1"], colour: "red" }],
		});
		delete (bad as Record<string, unknown>).why;
		expectRejected(dir, bad, "version", "mode", "extra", "colour", "why");
	});

	it("rejects a note outside its hunk's line range", () => {
		twoFileChange();
		const dir = collectRun();
		expectRejected(
			dir,
			narrative({
				themes: [
					{ id: "t", title: "T", importance: 1, summary: "s", hunks: ["h1"], notes: [{ hunk: "h1", line: 50, side: "new", kind: "info", text: "x" }] },
				],
			}),
			"line 50",
		);
	});

	it("rejects a run directory without diff.patch", () => {
		twoFileChange();
		const dir = collectRun();
		writeNarrative(dir, narrative());
		fs.rmSync(path.join(dir, "diff.patch"));
		const res = render(dir);
		expect(res.status).toBe(2);
		expect(res.stderr).toContain("diff.patch is missing");
		expect(fs.existsSync(path.join(dir, "visual-diff.html"))).toBe(false);
	});

	it("rejects a run directory outside pi-reports", () => {
		const outside = path.join(tmpRoot, "not-reports");
		fs.mkdirSync(outside);
		const res = render(outside);
		expect(res.status).toBe(2);
		expect(fs.readdirSync(outside)).toEqual([]);
	});
});

describe("visual-diff render: open", () => {
	it("prints the path and warns when the opener fails", () => {
		twoFileChange();
		const dir = collectRun();
		writeNarrative(dir, narrative());
		const bin = path.join(tmpRoot, "bin");
		fs.mkdirSync(bin);
		for (const name of ["open", "xdg-open"]) {
			fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		}
		const res = render(dir, [], { PATH: `${bin}:${process.env.PATH}` });
		expect(res.status).toBe(0);
		expect(res.stdout.trim()).toBe(path.join(dir, "visual-diff.html"));
		expect(res.stderr).toMatch(/could not open/i);
	});
});

describe("visual-diff vendor", () => {
	const ROOT = path.join(import.meta.dirname, "..");
	const pairs: [string, string][] = [
		["diff2html.min.js", "node_modules/diff2html/bundles/js/diff2html.min.js"],
		["diff2html-ui-slim.min.js", "node_modules/diff2html/bundles/js/diff2html-ui-slim.min.js"],
		["diff2html.min.css", "node_modules/diff2html/bundles/css/diff2html.min.css"],
		["LICENSE.md", "node_modules/diff2html/LICENSE.md"],
		["hljs-github.min.css", "node_modules/highlight.js/styles/github.min.css"],
		["hljs-github-dark.min.css", "node_modules/highlight.js/styles/github-dark.min.css"],
		["LICENSE-highlight.js", "node_modules/highlight.js/LICENSE"],
	];

	it("pins diff2html exactly and matches highlight.js 11.11.1", () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"));
		expect(pkg.devDependencies.diff2html).toBe("3.4.56");
		const hljs = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/highlight.js/package.json"), "utf-8"));
		expect(hljs.version).toBe("11.11.1");
	});

	it.each(pairs)("vendor/%s matches its pinned source", (vendored, source) => {
		const a = fs.readFileSync(path.join(SKILL_DIR, "vendor", vendored));
		const b = fs.readFileSync(path.join(ROOT, source));
		expect(a.equals(b)).toBe(true);
	});
});

describe("visual-diff render: sections", () => {
	const ORDER = ["change-map", "impact", "tour", "behavior", "removed", "focus", "excluded"];

	function sectionBody(page: string, id: string): string {
		return new RegExp(`<section id="${id}">([\\s\\S]*?)</section>`).exec(page)?.[1] ?? "";
	}

	it("renders every section in order, with 'None' when empty", () => {
		twoFileChange();
		const dir = collectRun();
		writeNarrative(dir, narrative());
		expect(render(dir).status).toBe(0);
		const page = html(dir);
		const positions = ORDER.map((id) => page.indexOf(`<section id="${id}">`));
		expect(positions.every((p) => p > 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		for (const id of ["impact", "behavior", "removed", "focus", "excluded"]) {
			expect(sectionBody(page, id)).toContain(">None<");
		}
		expect(sectionBody(page, "excluded")).toMatch(
			/Only file names are filtered\. Secrets inside other files are shown as-is\.<\/p>\s*$/,
		);
	});

	it("fills the change map, behavior, removed, focus and excluded sections", () => {
		twoFileChange();
		write("id_rsa", "RSA\n");
		const dir = collectRun();
		const [h1, h2] = hunkIds(dir);
		writeNarrative(
			dir,
			narrative({
				themes: [{ id: "t1", title: "Theme One", importance: 2, summary: "s", hunks: [h1, h2] }],
				behavior: [{ before: "old `x`", after: "new `y`", where: "src/a.ts:1" }],
				removed: [{ what: "a check", status: "unaccounted", where: "src/b.ts:1" }],
				focus: [{ severity: "high", where: "src/a.ts:1", scenario: "breaks when <empty>" }],
			}),
		);
		expect(render(dir).status).toBe(0);
		const page = html(dir);
		const map = sectionBody(page, "change-map");
		expect(map).toContain("Theme One");
		expect(map).toContain("src/a.ts");
		expect(map).toContain("src/b.ts");
		expect(sectionBody(page, "behavior")).toMatch(/<code>x<\/code>[\s\S]*<code>y<\/code>[\s\S]*src\/a\.ts:1/);
		expect(sectionBody(page, "removed")).toMatch(/a check[\s\S]*unaccounted/);
		expect(sectionBody(page, "focus")).toContain("breaks when &lt;empty&gt;");
		expect(sectionBody(page, "focus")).toContain("sev-high");
		expect(sectionBody(page, "excluded")).toMatch(/id_rsa[\s\S]*secret/);
	});

	it("folds generated files and files over 800 changed lines", () => {
		write("package-lock.json", "{}\n");
		write("src/big.ts", Array.from({ length: 900 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
		write("src/a.ts", "export const a = 2;\n");
		const dir = collectRun();
		writeNarrative(dir, narrative());
		expect(render(dir).status).toBe(0);
		const page = html(dir);
		const folded = [...page.matchAll(/<details class="folded"( open)?>[\s\S]*?<\/details>/g)];
		expect(folded.every((m) => m[1] === undefined)).toBe(true);
		const foldedNames = folded.map((m) => /<summary>([^<(]+)/.exec(m[0])?.[1].trim());
		expect(foldedNames.sort()).toEqual(["package-lock.json", "src/big.ts"]);
		const main = diffBlocks(page).filter((b) => b.files.some((f) => f.newName === "src/a.ts"));
		expect(main).toHaveLength(1);
		expect(main[0].files).toHaveLength(1);
	});
});

describe("visual-diff render: impact diagram", () => {
	function impactBody(page: string): string {
		return /<section id="impact">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? "";
	}

	it("draws nodes by layer, caps at 40, lists all nodes, and drops unknown edges", () => {
		twoFileChange();
		const dir = collectRun();
		const nodes = Array.from({ length: 45 }, (_, i) => ({
			id: `n${i}`,
			label: i === 0 ? "<b>evil</b> label that is much longer than thirty-two characters" : `node ${i}`,
			kind: i % 3 === 0 ? "changed" : "affected",
			layer: i < 20 ? "service" : "ui",
		}));
		writeNarrative(
			dir,
			narrative({
				impact: {
					source: "grep",
					nodes,
					edges: [
						{ from: "n0", to: "n1", label: "calls" },
						{ from: "n3", to: "n4" },
						{ from: "n0", to: "ghost" },
					],
				},
			}),
		);
		const res = render(dir);
		expect(res.status, res.stderr).toBe(0);
		expect(res.stderr).toMatch(/ghost/);
		const body = impactBody(html(dir));
		const svg = /<svg[\s\S]*?<\/svg>/.exec(body)?.[0] ?? "";
		expect(svg.match(/<g data-node-id=/g)?.length).toBe(40);
		expect(svg.match(/data-kind="changed"/g)?.length).toBe(nodes.slice(0, 40).filter((n) => n.kind === "changed").length);
		expect(svg.match(/<path data-edge/g)?.length).toBe(2);
		expect(svg).toContain(">service<");
		expect(svg).toContain(">ui<");
		expect(body).toContain("+5 more");
		expect(body.match(/<tr>/g)?.length).toBe(46);
		expect(body).not.toContain("<b>evil</b>");
		expect(svg).toMatch(/<title>&lt;b&gt;evil&lt;\/b&gt; label that is much longer than thirty-two characters<\/title>/);
		expect(body).toContain("grep");
	});

	it("shows 'None' without an impact graph", () => {
		twoFileChange();
		const dir = collectRun();
		writeNarrative(dir, narrative({ impact: { source: "none", nodes: [], edges: [] } }));
		expect(render(dir).status).toBe(0);
		expect(impactBody(html(dir))).toContain(">None<");
	});
});
