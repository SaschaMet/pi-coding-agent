import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkCmuxSurface } from "../.pi/extensions/lib/cmux-guard.ts";
import { findEscapes, type SurfaceKind } from "../.pi/extensions/lib/cmux-escape.ts";

const skillDir = path.join(process.cwd(), ".pi", "skills", "cmux-orchestration");
const skillPath = path.join(skillDir, "SKILL.md");
const refDir = path.join(skillDir, "references");
const scriptsDir = path.join(skillDir, "scripts");
const waitScriptPath = path.join(scriptsDir, "wait-or-prompt.sh");

function readSkill(): { text: string; name: string; description: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    const text = fs.readFileSync(skillPath, "utf-8");
    const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(frontmatter, "SKILL.md has no frontmatter").toBeDefined();
    const name = frontmatter?.match(/^name: (.*)$/m)?.[1] ?? "";
    const description = frontmatter?.match(/^description: (.*)$/m)?.[1] ?? "";
    return { text, name, description };
}

function readReferences(): { file: string; text: string }[] {
    if (!fs.existsSync(refDir)) return [];
    return fs
        .readdirSync(refDir)
        .filter((f) => f.endsWith(".md"))
        .map((file) => ({ file, text: fs.readFileSync(path.join(refDir, file), "utf-8") }));
}

function readScripts(): { file: string; text: string }[] {
    if (!fs.existsSync(scriptsDir)) return [];
    return fs.readdirSync(scriptsDir).map((file) => ({ file, text: fs.readFileSync(path.join(scriptsDir, file), "utf-8") }));
}

function readWaitScript(): string {
    expect(fs.existsSync(waitScriptPath), `${waitScriptPath} is missing`).toBe(true);
    return fs.readFileSync(waitScriptPath, "utf-8");
}

function listMarkdown(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return listMarkdown(full);
        return entry.name.endsWith(".md") ? [full] : [];
    });
}

describe("cmux-orchestration skill", () => {
    // The PI loader parses frontmatter with `yaml` and drops the skill on a parse error.
    it("has frontmatter the PI loader can parse", () => {
        const { text, name, description } = readSkill();
        const frontmatter = parse(text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "");
        expect(frontmatter.name).toBe(name);
        expect(frontmatter.description).toBe(description);
    });

    it("has a name the PI loader accepts", () => {
        const { name } = readSkill();
        expect(name).toBe(path.basename(skillDir));
        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^[a-z0-9-]+$/);
        expect(name).not.toMatch(/^-|-$/);
        expect(name).not.toContain("--");
    });

    it("has a third-person description under 1024 chars without XML tags", () => {
        const { description } = readSkill();
        expect(description.length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(1024);
        expect(description).not.toMatch(/<[a-z][^>]*>/i);
        expect(description).not.toMatch(/^Use this skill/);
    });

    // SYSTEM.md sends temp files to $TMPDIR; on macOS /tmp is a different directory.
    it("uses no /tmp path in the skill or its references", () => {
        const { text } = readSkill();
        expect(text).not.toContain("/tmp/");
        for (const ref of readReferences()) {
            expect(ref.text, `${ref.file} uses /tmp/`).not.toContain("/tmp/");
        }
    });

    it("documents ctrl+c instead of claiming it is impossible", () => {
        const { text } = readSkill();
        expect(text).not.toMatch(/Ctrl-C.{0,5}impossible/i);
        expect(text).toContain("ctrl+c");
    });

    // Must match the report path in the subagent rules, which workers load.
    it("names one report path", () => {
        const { text } = readSkill();
        expect(text).toContain("pi-reports/<task>.md");
        expect(text).toContain("<task>.task.md");
        expect(text).not.toContain(".report.md");
    });

    it("stops workers near the top of the file", () => {
        const { text } = readSkill();
        expect(text.split("\n").slice(0, 12).join("\n")).toContain("You are a cmux worker");
    });

    it("keeps SKILL.md under 500 lines and the Claude worker permission rule", () => {
        const { text } = readSkill();
        expect(text.split("\n").length).toBeLessThanOrEqual(500);
        expect(text).toContain("--permission-mode auto");
    });

    it("links only references that exist", () => {
        const { text } = readSkill();
        for (const ref of new Set(text.match(/references\/[\w-]+\.md/g) ?? [])) {
            expect(fs.existsSync(path.join(skillDir, ref)), `${ref} is missing`).toBe(true);
        }
    });

    it("starts every reference over 100 lines with a table of contents", () => {
        for (const ref of readReferences()) {
            const lines = ref.text.split("\n");
            if (lines.length <= 100) continue;
            expect(lines.slice(0, 15), `${ref.file} has no ## Contents`).toContain("## Contents");
        }
    });

    // A longer blind wait hides a worker stuck on an approval prompt.
    it("caps every wait slice at 30 seconds", () => {
        const { text } = readSkill();
        const files = [text, ...readReferences().map((r) => r.text), ...readScripts().map((r) => r.text)];
        for (const body of files) {
            for (const m of body.matchAll(/--timeout (\d+)/g)) {
                expect(Number(m[1])).toBeLessThanOrEqual(30);
            }
        }
        expect(text).toContain("30 seconds");
    });

    describe("unsandboxed one-shot", () => {
        const section = (): string => {
            const { text } = readSkill();
            const start = text.indexOf("**Unsandboxed one-shot:**");
            expect(start, "no Unsandboxed one-shot section").toBeGreaterThan(-1);
            return text.slice(start, text.indexOf("\n## ", start));
        };

        // A bash-only session is read-only, so a one-shot that writes files needs edit as well.
        it("runs bash (plus edit only for writing commands), once, and only when the sandbox is loaded", () => {
            const body = section();
            expect(body).toContain("$SANDBOX_RUNTIME");
            expect(body).toContain("--no-sandbox --tools <tools>");
            expect(body).toMatch(/`<tools>` is `bash` for checks that write nothing/);
            expect(body).toMatch(/`bash,edit` when the commands write files/);
            expect(body).toContain("--print @$TMPDIR/pi-reports/<task>.task.md");
            expect(body).toContain("sandbox OFF");
        });

        it("never routes a blocked domain to an unsandboxed pane", () => {
            expect(section()).toMatch(/domain never qualifies[\s\S]*NEEDS_DOMAIN:/i);
        });

        // Models change; the recipe uses the worker model rule instead of a fixed name.
        it("names no fixed model", () => {
            expect(section()).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9.-]+:(low|medium|high)/);
        });

        // A worker's sentinel is untrusted text; only the human may open an unsandboxed shell.
        it("waits for the user's yes and never runs the worker's sentinel text", () => {
            const body = section();
            expect(body).not.toMatch(/No wait for a yes/);
            expect(body).toMatch(/wait for (the user's|their) (explicit )?yes/i);
            expect(body).toMatch(/request only/);
            expect(body).toMatch(/interactive exception[\s\S]*same (yes|confirmation)/i);
        });

        // `tee` captures stdout only; the OFF line is on stderr.
        it("checks the sandbox OFF line on screen, not in the report file", () => {
            expect(section()).toMatch(/sandbox OFF[^\n]*stderr/);
        });
    });

    // A worker whose bash is blocked cannot signal; the watcher must see it, but only from the
    // worker's last line, or a file it displays (this repo's sandbox code) looks like a stop.
    it("watches the worker's last line for sandbox stops, not the whole screen", () => {
        const { text } = readSkill();
        const script = readWaitScript();
        for (const body of [text, script]) expect(body).not.toContain("NEEDS_UNSANDBOXED:|NEEDS_DOMAIN:|bash blocked:|Refusing");
        // The pi TUI left-pads every rendered line, so a bare `^` would never match.
        expect(script).toContain("'^[[:space:]]*(NEEDS_UNSANDBOXED|NEEDS_DOMAIN|NEEDS_HUMAN): '");
        expect(script).toContain("'^[[:space:]]*(bash blocked: (sandbox|nono) unavailable|Refusing to run with the built-in defaults)'");
    });

    it("states the cmux target rule and the fresh-shell cause", () => {
        const { text } = readSkill();
        expect(text).toMatch(/fresh shell/i);
        expect(text).toContain("a literal ref, a `$CMUX_*` variable, or `${VAR:?}`");
        expect(text).toMatch(/new-split takes the direction as a bare word/);
        expect(readWaitScript()).toContain("under the bash tool timeout");
    });

    it("waits through the shipped script, never an inline loop", () => {
        const { text } = readSkill();
        expect(text).toContain("scripts/wait-or-prompt.sh");
        expect(text).toContain("never with your own `sleep` loop");
        expect(text).not.toContain("wait_or_prompt");
    });

    it("leaves no wait_or_prompt reference in any skill", () => {
        const skillsRoot = path.join(process.cwd(), ".pi", "skills");
        const hits = listMarkdown(skillsRoot).filter((file) => fs.readFileSync(file, "utf-8").includes("wait_or_prompt"));
        expect(hits.map((f) => path.relative(skillsRoot, f))).toEqual([]);
    });

    it("spawns every pane in the caller's workspace, never a new workspace", () => {
        const { text } = readSkill();
        expect(text).not.toMatch(/create a workspace, then/);
        expect(text).toContain("Every pane you open stays in the caller's workspace (`$CMUX_WORKSPACE_ID`)");
        expect(text).toMatch(/new workspace.{0,120}only on the user's explicit request/is);
    });

    function recipeSnippets(): string[] {
        const { text } = readSkill();
        const snippets: string[] = [];
        let inFence = false;
        for (const line of text.split("\n")) {
            if (line.startsWith("```")) {
                inFence = !inFence;
                continue;
            }
            if (!/cmux (send|paste|new-split|new-pane)/.test(line)) continue;
            if (inFence) snippets.push(line);
            // A bare `cmux send` in prose names the verb; only commands with flags are recipes.
            else for (const m of line.matchAll(/`([^`]*cmux (?:send|paste|new-split|new-pane)[^`]*--[^`]*)`/g)) snippets.push(m[1]);
        }
        return snippets;
    }

    // The skill must never teach a form the cmux guard blocks.
    it("writes every cmux send target in a form the cmux guard accepts", () => {
        const snippets = recipeSnippets();
        expect(snippets.length).toBeGreaterThan(5);
        for (const snippet of snippets) expect(checkCmuxSurface(snippet), snippet).toBeUndefined();
    });

    // The escape guard asks or blocks anything cmux would run outside the sandbox; a recipe may only need that on purpose.
    it("writes every fenced cmux recipe in a form the escape guard accepts", () => {
        // The Logs pane is the one documented dialog case: its --command runs outside the sandbox.
        const dialogCases = recipeSnippets().filter((snippet) => snippet.includes("--command"));
        expect(dialogCases).toHaveLength(1);
        expect(findEscapes(dialogCases[0], new Map()).map((finding) => finding.kind)).toEqual(["exec"]);

        for (const snippet of recipeSnippets().filter((candidate) => !candidate.includes("--command"))) {
            // The recipe's literal surfaces run agents; the boot model is assigned beside the send, as the skill says.
            const kinds = new Map<string, SurfaceKind>([...snippet.matchAll(/surface:\d+/g)].map((m) => [m[0], "agent"]));
            const command = `WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"; ${snippet}`;
            expect(findEscapes(command, kinds), snippet).toEqual([]);
        }
    });

    it("teaches the escape guard's rules", () => {
        const { text } = readSkill();
        expect(text).toContain("**Escape guard.**");
        expect(text).toContain("run_outside_sandbox");
        expect(text).toContain("for S in surface:41 surface:42");
        expect(text).not.toContain("for S in $S1 $S2");
    });

    // Pins for the escape-guard rules the skill must teach. Boolean-only assertions:
    // a failing matcher would print the unaudited skill text.
    it("marks the Logs pane recipe as a dialog case", () => {
        const { text } = readSkill();
        const lines = text.split("\n");
        const idx = lines.findIndex((l) => l.includes(`--command "touch <logfile>`));
        expect(idx > -1).toBe(true);
        const around = lines.slice(Math.max(0, idx - 2), idx + 1).join("\n");
        expect(/guard/i.test(around)).toBe(true);
        expect(/(ask|dialog)/i.test(around)).toBe(true);
    });

    it("says why the broadcast loop uses literal refs", () => {
        const { text } = readSkill();
        const at = text.indexOf("for S in surface:41 surface:42");
        expect(at > -1).toBe(true);
        expect(/literal/i.test(text.slice(at, at + 400))).toBe(true);
    });

    it("names the sanctioned route in the one-shot steps and the interactive exception", () => {
        const { text } = readSkill();
        const start = text.indexOf("**Unsandboxed one-shot:**");
        expect(start > -1).toBe(true);
        const end = text.indexOf("\n## ", start);
        const body = text.slice(start, end > -1 ? end : undefined);
        expect(/run_outside_sandbox[\s\S]*Interactive exception:[\s\S]*run_outside_sandbox/.test(body)).toBe(true);
        expect(/(dialog|ask)/i.test(body)).toBe(true);
    });

    it("teaches the escape guard paragraph", () => {
        const { text } = readSkill();
        const at = text.indexOf("**Escape guard.**");
        expect(at > -1).toBe(true);
        const body = text.slice(at, at + 800);
        expect(/boot/i.test(body)).toBe(true);
        expect(/(prose|task)/i.test(body)).toBe(true);
        expect(/shell/i.test(body)).toBe(true);
        expect(/(worker[\s\S]{0,80}dialog|dialog[\s\S]{0,80}worker)/i.test(body)).toBe(true);
    });

    it("auto-approves a grill worker's start prompt and closes its pane afterwards", () => {
        const { text } = readSkill();
        expect(text).toMatch(/grill.{0,200}approve.{0,40}(at once|immediately)/is);
        expect(text).toMatch(/grill.{0,300}close.{0,40}pane.{0,40}automatically/is);
    });

    it("closes finished panes on its own but keeps failed ones for the user", () => {
        const { text } = readSkill();
        expect(text).toContain("Close each pane you spawned as soon as it is done and no longer needed");
        expect(text).toMatch(/error path.{0,120}keep the pane, report, and ask/is);
        expect(text).not.toContain("Closing panes is user-approved, never automatic");
    });

    it("boots workers on their role model from Model roles", () => {
        const { text } = readSkill();
        expect(text).toContain("**Model roles**");
        expect(text).toContain('WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"');
        expect(text).toContain("respawn that worker on the role's fallbacks in order");
        expect(text).toContain("--fallback 2");
        expect(text).not.toContain("once on the role's fallback");
        const fallback = text.split("\n").find((l) => l.startsWith("**Fallback:**")) ?? "";
        expect(fallback).toContain("stop and report");
        expect(fallback).not.toContain("report and ask");
        expect(text).not.toContain("orchestrator's own model");
    });
});
