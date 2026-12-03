import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const skillDir = path.join(process.cwd(), ".pi", "skills", "sandboxed-bash");
const skillPath = path.join(skillDir, "SKILL.md");

function readSkill(): { text: string; frontmatter: { name?: string; description?: string } } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    const text = fs.readFileSync(skillPath, "utf-8");
    const raw = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(raw, "SKILL.md has no frontmatter").toBeDefined();
    return { text, frontmatter: parse(raw ?? "") };
}

describe("sandboxed-bash skill", () => {
    // The PI loader parses frontmatter with `yaml` and drops the skill on a parse error.
    it("has a name the PI loader accepts", () => {
        const { name } = readSkill().frontmatter;
        expect(name).toBe(path.basename(skillDir));
        expect(name).toMatch(/^[a-z0-9-]+$/);
    });

    it("has a description under 1024 chars without XML tags", () => {
        const { description = "" } = readSkill().frontmatter;
        expect(description.length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(1024);
        expect(description).not.toMatch(/<[a-z][^>]*>/i);
        expect(description).not.toMatch(/^Use this skill/);
    });

    it("explains the nono sandbox: probe, denial lookup, docker, fail-closed, local grants", () => {
        const { text } = readSkill();
        expect(text).toContain("echo $SANDBOX_RUNTIME");
        expect(text).toContain("nono why --self --path <path> --op read");
        expect(text).toContain("docker refused: <reason>");
        expect(text).toContain("NEEDS_HUMAN: ");
        expect(text).toContain("bash blocked: nono unavailable");
        expect(text).toContain("no project access");
        expect(text).toContain("~/.config/nono/pi-local.json");
    });

    // One long-lived nono per session (macOS) changes command lifetime; the skill text and the reference must both state it.
    it("explains the persistent sandbox runner and pins the reference subsection", () => {
        const { text } = readSkill();
        expect(text).toContain("still a fresh shell");
        expect(text).toContain("nothing a command starts outlives it");
        expect(text).toContain("retry once, then report");
        const guards = fs.readFileSync(path.join(process.cwd(), "docs", "reference", "gates-and-guards.md"), "utf-8");
        expect(guards).toContain("Persistent runner (macOS)");
        expect(guards).toContain("sandbox rules changed; command stopped, run it again");
        expect(guards).toContain("sandbox runner failed; per-call sandbox");
        expect(guards).toContain("--no-sandbox-runner");
        expect(guards).toMatch(/never to unsandboxed/);
    });

    it("names the gh and ssh guards, their refusals and the human-owned write allowlist", () => {
        const { text } = readSkill();
        expect(text).toContain("gh refused: <reason>");
        expect(text).toContain("ssh refused: <reason>");
        expect(text).toContain("~/.config/nono/pi-git-write.json");
        expect(text).toContain("-R owner/repo");
        expect(text).toContain("--body-file -");
        expect(text).not.toContain("No tokens, no SSH agent, no binding");
        // HTTPS remotes stay human steps; the skill must not send agents to rewrite them.
        expect(text).toContain("Only SSH remotes go through `ssh-guard`");
        expect(text).toContain("do not rewrite the remote");
        expect(text.toLowerCase()).not.toContain("insteadof");
        // A push GitHub refuses names the account the ssh config picked; the remedy routes
        // through a per-account alias and the ssh-agent, never a wider profile.
        expect(text).toContain("the ssh config picked a key of another GitHub account");
        expect(text).toContain("Host <alias>");
        expect(text).toContain("git@<alias>:<owner>/<repo>.git");
        expect(text).toContain("the agent signs");
        expect(text).toContain("ssh-add --apple-use-keychain <key>");
    });

    // Known sandbox noise: the skill names each line up front, so an agent does not chase it (2026-12-02 retro).
    it("documents the 2026-12-02 sandbox papercuts: push -u noise, gh body-file, hook skip, cmux cache", () => {
        const { text } = readSkill();
        expect(text).toContain("could not write config file .git/config");
        expect(text).toContain("the push itself succeeded");
        expect(text).toContain("--body-file - <<'EOF'");
        expect(text).toContain("GRAPHIFY_SKIP_HOOK=1");
        expect(text).toContain("~/Library/Caches/cmux");
    });

    // The reference's Write row and hook-dispatcher paragraph carry the same two profile facts as the skill.
    it("pins the cmux cache grant and the hook skip in the gates-and-guards reference", () => {
        const guards = fs.readFileSync(path.join(process.cwd(), "docs", "reference", "gates-and-guards.md"), "utf-8");
        const writeRow = guards.split("\n").find((line) => line.startsWith("| Write |"));
        const dispatcher = guards.split("\n").find((line) => line.startsWith("The git dispatcher hands each hook"));
        expect(writeRow).toContain("~/Library/Caches/cmux");
        expect(dispatcher).toContain("GRAPHIFY_SKIP_HOOK=1");
    });

    it("names the temp folders and the one shared read rule", () => {
        const { text } = readSkill();
        expect(text).toContain("/tmp");
        expect(text).toContain("$TMPDIR");
        expect(text).toMatch(/same read (rule|reach)/i);
    });

    it("says protected config entries are write-denied and routes the deny to a human", () => {
        const { text } = readSkill();
        expect(text).toMatch(/protected config entries[^\n]*are denied/i);
        expect(text).toContain("NEEDS_HUMAN: <path> write");
    });

    it("keeps the unsandboxed one-shot sentinel and drops the srt-only rows", () => {
        const { text } = readSkill();
        expect(text).toContain("NEEDS_UNSANDBOXED: <command> — <reason>");
        for (const gone of ["--sandbox-grant", "SANDBOX_GRANTS", "NEEDS_DOMAIN", "sandbox.json", "CONNECT tunnel failed", "ENOTFOUND", "sandbox-runtime"]) {
            expect(text, gone).not.toContain(gone);
        }
        expect(text).not.toMatch(/\bsrt\b/);
    });

    it("handsoff boots leads without a grant flag", () => {
        const handsoff = fs.readFileSync(path.join(process.cwd(), ".pi", "skills", "handsoff", "SKILL.md"), "utf-8");
        expect(handsoff).not.toContain("--sandbox-grant");
        expect(handsoff).toContain("~/.config/nono/pi-local.json");
    });

    // Workers load SUBAGENT.md, not this skill, so the stop lines must match there.
    it("matches the stop sentinels in the subagent rules", () => {
        const subagent = fs.readFileSync(path.join(process.cwd(), ".pi", "SUBAGENT.md"), "utf-8");
        const whenToStop = subagent.slice(subagent.indexOf("# When to Stop"));
        expect(whenToStop).toContain("NEEDS_UNSANDBOXED: <command> — <reason>");
        expect(whenToStop).toContain("NEEDS_HUMAN: <what> — <reason>");
        expect(whenToStop).not.toContain("NEEDS_DOMAIN");
        expect(whenToStop).not.toMatch(/\bsrt\b/);
    });

    describe("lead grants (sandbox_grant)", () => {
        const read = (...parts: string[]) => fs.readFileSync(path.join(process.cwd(), ...parts), "utf-8");

        it("tells a lead to call sandbox_grant and a worker to report NEEDS_LEAD", () => {
            const { text } = readSkill();
            expect(text).toContain("sandbox_grant");
            expect(text).toContain("NEEDS_LEAD: <path> <read|write>");
            expect(text).toContain("reachable from bash only; the file tools keep their own prompt");
            expect(text).toMatch(/access.*`read` \(default\) or `write`/);
            expect(text).toMatch(/no owner prompt/);
            expect(text).toContain("~/Projects");
            expect(text).not.toMatch(/orca/i);
            expect(text).toMatch(/`\.git`, `\.pi` and `\.claude`/);
            expect(text).toContain("~/server");
            expect(text).toContain("60 minutes");
            expect(text).not.toContain("NEEDS_OWNER");
            expect(text).toMatch(/the lead grants itself and runs the command itself/i);
        });

        it("states the launcher rule in the playbook and in the cmux skill", () => {
            for (const text of [readSkill().text, read(".pi", "skills", "cmux-orchestration", "SKILL.md")]) {
                expect(text).toContain("Launcher rule");
                expect(text).toMatch(/worker marker/);
                expect(text).toMatch(/hand-started Pi is a lead/);
            }
        });

        it("gives workers the NEEDS_LEAD sentinel in the subagent rules", () => {
            const whenToStop = read(".pi", "SUBAGENT.md").split("# When to Stop")[1];
            expect(whenToStop).toContain("NEEDS_LEAD: <path> <read|write>");
        });

        it("documents the grants in the reference and both AGENTS files, with the corrected read rule", () => {
            const guards = read("docs", "reference", "gates-and-guards.md");
            expect(guards).toContain("sandbox_grant");
            expect(guards).toContain("reachable from bash only");
            expect(guards).not.toContain("NEEDS_OWNER");
            expect(guards).not.toContain("owner prompt, `Allow for this session`");
            expect(guards).toMatch(/never asks the owner/);
            expect(guards).toContain("Accepted risk, Critical (macOS write, no click)");
            expect(guards).toContain("Accepted risk, Critical (Linux, no human in the loop)");
            expect(guards).toContain("~/server");
            expect(guards).toContain("60 minutes");
            expect(guards).not.toContain("a path bash may read, `read`, `grep`, `find` and `ls` may read without a prompt");
            expect(read("AGENTS.md")).toContain("sandbox_grant");
            const extensions = read(".pi", "extensions", "AGENTS.md");
            expect(extensions).toContain("sandbox_grant");
            expect(extensions).toMatch(/no owner prompt/);
            expect(extensions).toContain("60 minutes");
        });

        it("reference documents run_outside_sandbox: schema, fail-closed rules, audit, store veto, narrow prefixes", () => {
            const guards = read("docs", "reference", "gates-and-guards.md");
            expect(guards).toContain("run-outside-sandbox.ts");
            expect(guards).toContain("PI_DELEGATIONS_DIR");
            expect(guards).toContain("PI_RUN_OUTSIDE_AUDIT");
            expect(guards).toContain("commandPrefixes");
            expect(guards).toContain("exactCommands");
            expect(guards).toContain("cwdRoots");
            expect(guards).toContain("editPaths");
            expect(guards).toContain('"subagents": true');
            expect(guards).toContain("chmod 600");
            expect(guards).toContain("Allow once");
            expect(guards).toContain("NEEDS_HUMAN");
            expect(guards).toContain("run-outside-sandbox.jsonl");
            expect(guards).toContain("human-owned");
            expect(guards).toContain("Keep prefixes narrow");
            expect(guards).toContain("process group");
            expect(guards).toContain("deny_vars");
            expect(read("AGENTS.md")).toContain("run_outside_sandbox");
            const extensions = read(".pi", "extensions", "AGENTS.md");
            expect(extensions).toContain("run-outside-sandbox.ts");
            expect(extensions).toContain("protectedConfigEntryForSession");
        });
    });

    it("says the cmux socket is denied to bash and routes cmux work to the tool", () => {
        const { text } = readSkill();
        expect(text).toContain("the cmux control socket is denied to bash");
        expect(text).toMatch(/`cmux` CLI from bash fails with a connection error/);
        expect(text).toContain("`cmux_orchestrate` tool");
        expect(text).toMatch(/a worker may only `signal` and `ping`/);
    });

    // AC13: the orchestration skills drive cmux through the tool; no bash recipe calls the CLI and no template makes a worker run it.
    it("keeps the cmux CLI out of fenced bash blocks of handsoff, hill-climb and their references, and out of worker templates", () => {
        const skills = path.join(process.cwd(), ".pi", "skills");
        const files = [
            ["handsoff", "SKILL.md"],
            ["handsoff", "references", "lead-playbook.md"],
            ["handsoff", "references", "templates.md"],
            ["handsoff", "references", "eval-scenarios.md"],
            ["hill-climb", "SKILL.md"],
            ["hill-climb", "references", "verifier-recipes.md"],
        ];
        for (const parts of files) {
            const body = fs.readFileSync(path.join(skills, ...parts), "utf-8");
            for (const m of body.matchAll(/^```(?:bash|sh|zsh)\n([\s\S]*?)^```/gm)) expect(m[1], parts.join("/")).not.toMatch(/\bcmux\s/);
            expect(body, parts.join("/")).not.toMatch(/cmux (wait-for|send|new-split|read-screen|close-surface|ping)/);
            expect(body, parts.join("/")).not.toContain("wait-or-prompt");
        }
    });

    it("boots handsoff leads with lead: true so they keep the spawn verbs, and workers only signal", () => {
        const skills = path.join(process.cwd(), ".pi", "skills");
        const handsoff = fs.readFileSync(path.join(skills, "handsoff", "SKILL.md"), "utf-8");
        expect(handsoff).toContain("lead: true");
        expect(handsoff).toContain("CMUX_PI_LEAD=1");
        const playbook = fs.readFileSync(path.join(skills, "handsoff", "references", "lead-playbook.md"), "utf-8");
        expect(playbook).toContain('verb: "signal"');
        const hillClimb = fs.readFileSync(path.join(skills, "hill-climb", "SKILL.md"), "utf-8");
        expect(hillClimb).toContain('`verb: "signal"`');
        const subagent = fs.readFileSync(path.join(process.cwd(), ".pi", "SUBAGENT.md"), "utf-8");
        expect(subagent).toContain("refuses every verb except `signal` and `ping`");
    });

    it("documents the cmux_orchestrate tool and the socket deny where the code is described", () => {
        const read = (...parts: string[]) => fs.readFileSync(path.join(process.cwd(), ...parts), "utf-8");
        const guards = read("docs", "reference", "gates-and-guards.md");
        expect(guards).toContain("### cmux_orchestrate tool");
        expect(guards).toContain("cmuxSocketDeny");
        expect(guards).toContain("CMUX_PI_LEAD=1");
        expect(guards).toMatch(/Unix sockets \| `\$TMPDIR\/tsx-<uid>\/`[^\n]*cmux control socket \(denied/);
        expect(guards).not.toContain("The cmux socket is allowed");
        expect(read("docs", "reference", "commands.md")).toContain("| `cmux_orchestrate` | `cmux-orchestrate.ts` |");
        expect(read("docs", "reference", "configuration.md")).toContain("| `CMUX_PI_LEAD` |");
        expect(read("docs", "Architecture.md")).toContain("`cmux-orchestrate`");
        expect(read(".pi", "extensions", "AGENTS.md")).toContain("`cmux-orchestrate.ts`");
        expect(read("scripts", "git-guards-e2e.sh")).toContain("extensions/lib/cmux-orchestrate.ts");
    });

    // Models change; the skill follows the cmux skill's worker model rule instead.
    it("names no fixed model", () => {
        expect(readSkill().text).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9.-]+:(low|medium|high)/);
    });
});
