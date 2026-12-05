import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as mandateFile from "../.pi/extensions/lib/mandate-file.ts";

// The mandate file loader: the effect class lists, the default path with its env
// override, the strict file format, and the human-owned checks a delegation file
// already passes. Every fixture lives under os.tmpdir() with a temp home, and
// PI_ORCHESTRATOR_MANDATE points into it, so no test ever reads or writes the
// real ~/.config/pi. os.tmpdir() is an agent-writable root in production, so
// every load passes an explicit agentWritableRoots list that excludes the
// fixtures (a sibling temp folder): the loader must treat that passed list, not
// the machine's real roots, as the agent's write reach.

const DEFAULT_MANDATE = path.join(os.homedir(), ".config", "pi", "orchestrator-mandate.json");

// The documented example shape with example- names, as one exact text: the
// sha256 of these bytes is what a loaded mandate must report. `~` entries
// expand against the temp home the tests pass in, never the real one.
const EXAMPLE_TEXT = `{
  "version": 1,
  "enabled": true,
  "roots": ["~/Projects"],
  "deny": ["delete", "merged-cleanup", "pr-merge"],
  "repos": [
    {
      "path": "~/Projects/example-repo",
      "github": "example-org/example-repo",
      "allow": ["pr-merge", "merged-cleanup"],
      "note": "This repo's PRs may be merged by the orchestrator; security PRs still ask."
    }
  ],
  "limits": { "perHour": 30, "perSession": 200 },
  "securityLabels": ["security"],
  "securityPaths": ["infra/"],
  "note": "Orchestrator may pass run_outside_sandbox dialogs except the denied classes. Delete this file to turn it off."
}
`;

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

let base: string;
let home: string;
let mandatePath: string;
// An agent-writable root that contains none of the fixtures, so the location
// rule passes for every well-formed file below.
let elsewhere: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-file-"));
    elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandate-elsewhere-")));
    home = path.join(base, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    home = fs.realpathSync(home);
    // The default location shape under the temp home, plus the root and repo
    // folders a valid file names, so no rejection below fires for existence.
    fs.mkdirSync(path.join(home, ".config", "pi"), { mode: 0o700, recursive: true });
    fs.mkdirSync(path.join(home, "Projects", "example-repo"), { mode: 0o700, recursive: true });
    mandatePath = path.join(home, ".config", "pi", "orchestrator-mandate.json");
    savedEnv.PI_ORCHESTRATOR_MANDATE = process.env.PI_ORCHESTRATOR_MANDATE;
    process.env.PI_ORCHESTRATOR_MANDATE = mandatePath;
});

afterEach(() => {
    vi.restoreAllMocks();
    if (savedEnv.PI_ORCHESTRATOR_MANDATE === undefined) delete process.env.PI_ORCHESTRATOR_MANDATE;
    else process.env.PI_ORCHESTRATOR_MANDATE = savedEnv.PI_ORCHESTRATOR_MANDATE;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
});

// chmod after the write: creation modes are filtered by the umask, and the
// group/other-write cases need the exact bits.
function writeMandateText(target: string, text: string, mode = 0o600): string {
    fs.writeFileSync(target, text, { mode });
    fs.chmodSync(target, mode);
    return target;
}

// Every load below passes the same shape: the temp home for ~ expansion, and an
// agent-writable-roots list that excludes the fixtures.
const load = (file: string | undefined): any => mandateFile.loadMandate(file, { home, agentWritableRoots: [elsewhere] });

const validMandate = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    version: 1,
    roots: ["~/Projects"],
    ...overrides,
});

describe("mandate-file library", () => {
    it("exports the hard and soft effect class lists", () => {
        expect([...mandateFile.HARD_CLASSES]).toEqual([
            "opaque",
            "trust-store",
            "agent-launch",
            "privilege",
            "unrecoverable",
            "default-push",
            "sync-delete",
            "upload",
            "security-pr-merge",
        ]);
        expect([...mandateFile.SOFT_CLASSES]).toEqual(["delete", "merged-cleanup", "pr-merge"]);
    });

    it("trustStorePaths lists the shared trust stores under the given home", () => {
        const stores = mandateFile.trustStorePaths(home);
        for (const store of stores) expect(path.isAbsolute(store)).toBe(true);
        expect(stores).toContain(path.join(home, ".config"));
        expect(stores).toContain(path.join(home, ".pi"));
        expect(stores).toContain(path.join(home, ".ssh"));
        expect(stores).toContain(path.join(home, ".gnupg"));
        expect(stores).toContain(path.join(home, ".aws"));
        expect(stores).toContain(path.join(home, ".local", "bin"));
        expect(stores).toContain("/usr/local/bin");
        expect(stores).toContain("/opt/homebrew/bin");
        expect(stores).toContain(path.join(home, ".gitconfig"));
        expect(stores).toContain(path.join(home, "Library", "LaunchAgents"));
        // The shell rc files are stores too.
        expect(stores).toContain(path.join(home, ".zshrc"));
        expect(stores).toContain(path.join(home, ".bashrc"));
    });

    it("mandateFile reads its env override per call and falls back to the default path", () => {
        const custom = path.join(base, "custom-mandate.json");
        process.env.PI_ORCHESTRATOR_MANDATE = custom;
        expect(mandateFile.mandateFile()).toBe(custom);
        // Read per call: a new value shows up without any reload.
        const other = path.join(base, "other-mandate.json");
        process.env.PI_ORCHESTRATOR_MANDATE = other;
        expect(mandateFile.mandateFile()).toBe(other);
        delete process.env.PI_ORCHESTRATOR_MANDATE;
        expect(mandateFile.mandateFile()).toBe(DEFAULT_MANDATE);
    });

    describe("parseMandate", () => {
        it("parses the documented example shape and reports the sha256 of its bytes", () => {
            const parsed = mandateFile.parseMandate(EXAMPLE_TEXT, { home });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            expect(parsed.sha256).toBe(sha256(EXAMPLE_TEXT));
            expect(parsed.mandate.enabled).toBe(true);
            expect(parsed.mandate.roots).toEqual([fs.realpathSync(path.join(home, "Projects"))]);
            expect(parsed.mandate.deny).toEqual(["delete", "merged-cleanup", "pr-merge"]);
            expect(parsed.mandate.repos).toHaveLength(1);
            expect(parsed.mandate.repos[0].path).toBe(fs.realpathSync(path.join(home, "Projects", "example-repo")));
            expect(parsed.mandate.repos[0].github).toBe("example-org/example-repo");
            expect(parsed.mandate.repos[0].allow).toEqual(["pr-merge", "merged-cleanup"]);
            expect(parsed.mandate.limits).toEqual({ perHour: 30, perSession: 200 });
            expect(parsed.mandate.securityLabels).toEqual(["security"]);
            expect(parsed.mandate.securityPaths).toEqual(["infra/"]);
        });

        it("keeps the documented defaults for omitted optional keys", () => {
            const parsed = mandateFile.parseMandate(JSON.stringify({ version: 1, roots: ["~/Projects"] }), { home });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            expect(parsed.mandate.enabled).toBe(true);
            expect(parsed.mandate.deny).toEqual(["delete", "merged-cleanup", "pr-merge"]);
            expect(parsed.mandate.limits).toEqual({ perHour: 30, perSession: 200 });
            expect(parsed.mandate.securityLabels).toEqual(["security"]);
            expect(parsed.mandate.roots).toEqual([fs.realpathSync(path.join(home, "Projects"))]);
        });

        it("accepts a deny list naming only some soft classes", () => {
            const parsed = mandateFile.parseMandate(JSON.stringify(validMandate({ deny: ["delete"] })), { home });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            expect(parsed.mandate.deny).toEqual(["delete"]);
        });

        it.each([
            ["invalid JSON", "{ not json"],
            ["an unknown top-level key", validMandate({ extra: true })],
            [
                "an unknown key inside a repo entry",
                validMandate({ repos: [{ path: "~/Projects/example-repo", github: "example-org/example-repo", allow: ["pr-merge"], extra: 1 }] }),
            ],
            ["version 2", validMandate({ version: 2 })],
            ["version as a string", validMandate({ version: "1" })],
            ["an unknown class name in deny", validMandate({ deny: ["delete", "no-such-class"] })],
            ["a hard class in deny", validMandate({ deny: ["trust-store"] })],
            [
                "a hard class under a repo's allow",
                validMandate({ repos: [{ path: "~/Projects/example-repo", github: "example-org/example-repo", allow: ["opaque"] }] }),
            ],
            ["missing roots", { version: 1 }],
            ["empty roots", validMandate({ roots: [] })],
            // The home itself is both a root equal to ~ and the one folder that
            // contains the trust stores (~/.config among them): rejected either way.
            ["a root that equals the home itself", validMandate({ roots: ["~"] })],
            ["a root outside the home", validMandate({ roots: ["/usr/local"] })],
            ["a root inside ~/.config", validMandate({ roots: ["~/.config/pi"] })],
            ["a root inside ~/.aws", validMandate({ roots: ["~/.aws"] })],
            ["a root inside ~/Library", validMandate({ roots: ["~/Library/X"] })],
            // Not a store itself, but it contains the trust store ~/.local/bin.
            ["a root that contains a trust store", validMandate({ roots: ["~/.local"] })],
            ["a root that does not exist", validMandate({ roots: ["~/no-such-folder"] })],
            ["a zero limit", validMandate({ limits: { perHour: 0, perSession: 200 } })],
            ["a negative limit", validMandate({ limits: { perHour: -1, perSession: 200 } })],
            ["a non-integer limit", validMandate({ limits: { perHour: 1.5, perSession: 200 } })],
            ["a note over 200 characters", validMandate({ note: "x".repeat(201) })],
            [
                "a repo github without owner/repo",
                validMandate({ repos: [{ path: "~/Projects/example-repo", github: "example-org", allow: [] }] }),
            ],
            [
                "a repo github with extra segments",
                validMandate({ repos: [{ path: "~/Projects/example-repo", github: "example-org/example-repo/extra", allow: [] }] }),
            ],
        ] as [string, unknown][])("%s turns the mandate off with a reason", (_label, raw) => {
            const text = typeof raw === "string" ? raw : JSON.stringify(raw);
            const parsed = mandateFile.parseMandate(text, { home });
            expect(parsed.ok).toBe(false);
            if (parsed.ok) throw new Error("expected the mandate off");
            expect(parsed.reason).toMatch(/\S/);
        });
    });

    describe("loadMandate", () => {
        it("reads the human-owned file and parses it, by explicit path and by env default", () => {
            writeMandateText(mandatePath, EXAMPLE_TEXT);
            const expectedSha = sha256(EXAMPLE_TEXT);
            const viaPath = load(mandatePath);
            expect(viaPath.ok).toBe(true);
            if (!viaPath.ok) throw new Error(viaPath.reason);
            expect(viaPath.sha256).toBe(expectedSha);
            expect(viaPath.mandate.roots).toEqual([fs.realpathSync(path.join(home, "Projects"))]);

            const viaEnv = load(undefined);
            expect(viaEnv.ok).toBe(true);
            if (!viaEnv.ok) throw new Error(viaEnv.reason);
            expect(viaEnv.sha256).toBe(expectedSha);
        });

        it("reports 'no file' for a missing mandate file", () => {
            const viaPath = load(mandatePath);
            expect(viaPath.ok).toBe(false);
            if (viaPath.ok) throw new Error("expected the mandate off");
            expect(viaPath.reason).toBe("no file");

            const viaEnv = load(undefined);
            expect(viaEnv.ok).toBe(false);
            if (viaEnv.ok) throw new Error("expected the mandate off");
            expect(viaEnv.reason).toBe("no file");
        });

        it("turns off for a symlinked file and names the problem", () => {
            const target = writeMandateText(path.join(base, "target.json"), EXAMPLE_TEXT);
            fs.symlinkSync(target, path.join(base, "link.json"));
            const loaded = load(path.join(base, "link.json"));
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("symlink");
        });

        it("turns off for a group-writable file and names the problem", () => {
            const file = writeMandateText(path.join(base, "group.json"), EXAMPLE_TEXT, 0o660);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("chmod 600");
        });

        it("turns off for an other-writable file and names the problem", () => {
            const file = writeMandateText(path.join(base, "other.json"), EXAMPLE_TEXT, 0o602);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("chmod 600");
        });

        it("turns off for a file owned by another uid and names the problem", () => {
            const file = writeMandateText(path.join(base, "foreign.json"), EXAMPLE_TEXT);
            // The ownership check reads the caller's uid, so a raised uid fakes a
            // foreign owner without needing root to create one.
            const realUid = process.getuid?.() ?? 0;
            const getuid = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
            const loaded = load(file);
            getuid.mockRestore();
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("uid");
        });

        it("turns off for a group-writable parent folder and names the problem", () => {
            writeMandateText(mandatePath, EXAMPLE_TEXT);
            // The folder the file sits in is as decisive as the file itself:
            // whoever can write the folder can swap what gets read.
            fs.chmodSync(path.join(home, ".config", "pi"), 0o777);
            const loaded = load(mandatePath);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("chmod go-w");
        });

        it("turns off for a file under a passed-in agent-writable root and names the problem", () => {
            writeMandateText(mandatePath, EXAMPLE_TEXT);
            // os.tmpdir() is agent-writable in production; a loader that honors
            // the passed root list must turn a file under it off.
            const loaded = mandateFile.loadMandate(mandatePath, { home, agentWritableRoots: [fs.realpathSync(os.tmpdir())] });
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("agent-writable root");
        });

        it("applies the human-owned checks before the parse", () => {
            // A file that is both loose and unparseable must report the file
            // problem: the ownership and mode gauntlet runs first, so a tampered
            // file never gets far enough for its content to matter.
            const file = writeMandateText(path.join(base, "both.json"), "{ not json\n", 0o666);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the mandate off");
            expect(loaded.reason).toContain("chmod 600");
        });
    });
});
