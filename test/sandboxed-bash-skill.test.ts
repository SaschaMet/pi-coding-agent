import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const skillDir = path.join(process.cwd(), ".pi", "skills", "sandboxed-bash");
const skillPath = path.join(skillDir, "SKILL.md");

function readSkill(): { text: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    return { text: fs.readFileSync(skillPath, "utf-8") };
}

describe("sandboxed-bash skill", () => {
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
            // The repository is kept free of the retired name, and a case-insensitive search must print nothing.
            expect(text).not.toMatch(new RegExp("OR" + "CA", "i"));
            expect(text).toMatch(/`\.git`, `\.pi` and `\.claude`/);
            expect(text).toContain("~/server");
            expect(text).toContain("60 minutes");
            expect(text).not.toContain("NEEDS_OWNER");
            expect(text).toMatch(/the lead grants itself and runs the command itself/i);
        });

        it("gives workers the NEEDS_LEAD sentinel in the subagent rules", () => {
            const whenToStop = read(".pi", "SUBAGENT.md").split("# When to Stop")[1];
            expect(whenToStop).toContain("NEEDS_LEAD: <path> <read|write>");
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
        });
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
});