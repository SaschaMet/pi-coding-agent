import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import skillImportExtension from "../.pi/extensions/skill-import.ts";
import { checkSkillTree } from "../.pi/extensions/lib/skill-static-check.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The static check reports a tree hash other than the one the command holds: the bytes it
// read are not the bytes the dialog would name, so the command must refuse and write nothing.
vi.mock("../.pi/extensions/lib/skill-static-check.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../.pi/extensions/lib/skill-static-check.ts")>()),
    checkSkillTree: vi.fn(),
}));

const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`;

let root: string;
let cwd: string;
let lib: string;
let agentDir: string;
let previous: { agent?: string; tmp?: string; home?: string };

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function setup() {
    const pi = createFakePi();
    (pi as any).getAllTools = () => ["read", "bash", "grep", "find", "ls"].map((name) => ({ name }));
    (pi as any).activeTools.splice(0, 0, "read", "bash", "grep", "find", "ls");
    const setActiveTools = vi.spyOn(pi as any, "setActiveTools");
    skillImportExtension(pi as any);
    const notifications: string[] = [];
    const confirm = vi.fn(async () => true);
    const ctx = {
        cwd,
        hasUI: true,
        isIdle: () => true,
        sessionManager: {},
        ui: { notify: (message: string) => notifications.push(message), confirm, input: vi.fn(), select: vi.fn() },
    };
    return { pi, ctx, notifications, confirm, setActiveTools };
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-import-refusal-"));
    previous = { agent: process.env.PI_CODING_AGENT_DIR, tmp: process.env.TMPDIR, home: process.env.HOME };
    cwd = path.join(root, "cwd");
    lib = path.join(root, "lib");
    agentDir = path.join(root, "agent");
    for (const dir of [cwd, path.join(lib, ".pi", "skill-library"), agentDir, path.join(root, "tmp"), path.join(root, "home")]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.TMPDIR = path.join(root, "tmp");
    process.env.HOME = path.join(root, "home");
    vi.mocked(checkSkillTree).mockReturnValue({ findings: [], treeSha256: "f".repeat(64) });
});

afterEach(() => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agent], ["TMPDIR", previous.tmp], ["HOME", previous.home]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
});

describe("skill-import: a static check that reads other bytes than the command holds", () => {
    it("install refuses, removes staging, writes nothing, sends no message, opens no dialog", async () => {
        write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: lib }));
        const demo = path.join(root, "demo");
        write(path.join(demo, "SKILL.md"), skillMd("demo-skill"));
        // A recorded origin, so the command does not stop to ask for a source.
        write(path.join(demo, ".git", "HEAD"), "ref: refs/heads/main\n");
        write(path.join(demo, ".git", "config"), '[remote "origin"]\n\turl = https://example.com/o/r.git\n');
        const env = setup();
        await env.pi.commands.get("skill-import")!.handler(demo, env.ctx);

        expect(vi.mocked(checkSkillTree)).toHaveBeenCalled();
        expect(env.notifications.join("\n")).toContain("refused");
        expect(fs.existsSync(path.join(os.tmpdir(), "pi-skill-import")) ? fs.readdirSync(path.join(os.tmpdir(), "pi-skill-import")) : []).toEqual([]);
        expect(fs.existsSync(path.join(lib, ".pi", "skill-library", "demo-skill"))).toBe(false);
        expect(fs.existsSync(path.join(lib, ".pi", "skill-audit", "ledger.json"))).toBe(false);
        expect(env.pi.sentUserMessages).toHaveLength(0);
        expect(env.confirm).not.toHaveBeenCalled();
        expect(env.setActiveTools).not.toHaveBeenCalled();
    });

    it("reaudit refuses, writes no entry, sends no message, opens no dialog", async () => {
        write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: cwd }));
        fs.mkdirSync(path.join(cwd, ".pi", "skill-library"), { recursive: true });
        write(path.join(cwd, ".pi", "skills", "demo-skill", "SKILL.md"), skillMd("demo-skill"));
        const env = setup();
        await env.pi.commands.get("skill-import")!.handler("--reaudit demo-skill", env.ctx);

        expect(vi.mocked(checkSkillTree)).toHaveBeenCalled();
        expect(env.notifications.join("\n")).toContain("refused");
        expect(fs.existsSync(path.join(cwd, ".pi", "skill-audit", "ledger.json"))).toBe(false);
        expect(env.pi.sentUserMessages).toHaveLength(0);
        expect(env.confirm).not.toHaveBeenCalled();
        expect(env.setActiveTools).not.toHaveBeenCalled();
    });
});
