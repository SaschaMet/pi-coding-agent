import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const skillDir = path.join(process.cwd(), ".pi", "skills", "cmux-orchestration");
const skillPath = path.join(skillDir, "SKILL.md");
const refDir = path.join(skillDir, "references");
const scriptsDir = path.join(skillDir, "scripts");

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

    function fencedBlocks(): { lang: string; body: string }[] {
        const { text } = readSkill();
        return [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```/gm)].map((m) => ({ lang: m[1], body: m[2] }));
    }

    function toolCalls(): string[] {
        return fencedBlocks().flatMap((block) => block.body.split("\n").filter((line) => line.startsWith("cmux_orchestrate {")));
    }

    // The wait tool classifies the screen; the skill must tell the orchestrator what each status means.
    it("teaches the wait statuses the tool returns", () => {
        const { text } = readSkill();
        for (const status of ["signalled", "timeout", "prompt", "sandbox-stop", "idle"]) expect(text, status).toContain(`\`${status}\``);
        expect(text).toContain("NEEDS_UNSANDBOXED:");
        expect(text).toContain("NEEDS_HUMAN:");
    });

    it("states the literal surface rule and that bash cannot reach the socket", () => {
        const { text } = readSkill();
        expect(text).toMatch(/literal `surface:N`/);
        expect(text).toContain("**The socket is closed to bash.**");
        expect(text).toMatch(/`cmux ping`[^\n]*fails/);
    });

    it("waits through the tool, never an inline loop, and ships no wait script", () => {
        const { text } = readSkill();
        expect(text).toContain('verb: "wait"');
        expect(text).toContain("Never wait with your own `sleep` loop");
        expect(text).not.toContain("wait-or-prompt");
        expect(fs.existsSync(path.join(skillDir, "scripts", "wait-or-prompt.sh"))).toBe(false);
        expect(fs.existsSync(path.join(process.cwd(), "test", "cmux-wait-or-prompt.test.ts"))).toBe(false);
    });

    it("leaves no wait_or_prompt reference in any skill", () => {
        const skillsRoot = path.join(process.cwd(), ".pi", "skills");
        const hits = listMarkdown(skillsRoot).filter((file) => fs.readFileSync(file, "utf-8").includes("wait_or_prompt"));
        expect(hits.map((f) => path.relative(skillsRoot, f))).toEqual([]);
    });

    it("spawns every pane in the caller's workspace, never a new workspace", () => {
        const { text } = readSkill();
        expect(text).not.toMatch(/create a workspace, then/);
        expect(text).toContain("Every pane you open stays in the caller's workspace");
        expect(text).toMatch(/new workspace.{0,120}only on the user's explicit request/is);
    });

    // The skill must never invoke the cmux CLI in a fenced bash block (the socket is denied to bash) and must teach only the closed verb set.
    it("invokes the cmux CLI in no fenced bash block of the skill or its references", () => {
        const files = [readSkill().text, ...readReferences().map((r) => r.text)];
        for (const body of files) {
            for (const m of body.matchAll(/^```(?:bash|sh|zsh)\n([\s\S]*?)^```/gm)) expect(m[1]).not.toMatch(/\bcmux\s/);
        }
    });

    it("writes every tool call with a known verb and literal surface refs", () => {
        const verbs = ["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane"];
        const calls = toolCalls();
        expect(calls.length).toBeGreaterThan(12);
        for (const call of calls) {
            const verb = call.match(/verb: "([a-z-]+)"/)?.[1];
            expect(verbs, call).toContain(verb);
            for (const m of call.matchAll(/(?:surface|anchor): "([^"]*)"/g)) expect(m[1], call).toMatch(/^surface:\d+$/);
        }
    });

    it("teaches the boot fields and that lead workers keep the spawn verbs", () => {
        const { text } = readSkill();
        expect(text).toContain("`CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL`");
        expect(text).toContain("`CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_LEAD=1 pi --no-session --model $WORKER_MODEL`");
        expect(text).toContain("`lead: true`");
        expect(text).toMatch(/modelRole/);
        expect(text).toMatch(/alternative: n/);
    });

    it("keeps the confirm-dispatch rule and the worker signal contract", () => {
        const { text } = readSkill();
        expect(text).toContain("**Confirm every dispatch (mandatory).**");
        expect(text).toContain('`verb: "signal"`');
        expect(text).not.toMatch(/cmux wait-for/);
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
        expect(text).toContain('modelRole: "implementation"');
        expect(text).toContain("respawn that worker on the role's alternatives in order");
        expect(text).toContain("alternative: 2");
        expect(text).not.toContain("once on the role's alternative");
        const fallback = text.split("\n").find((l) => l.startsWith("**Fallback:**")) ?? "";
        expect(fallback).toContain("stop and report");
        expect(fallback).not.toContain("report and ask");
        expect(text).not.toContain("orchestrator's own model");
    });
});
