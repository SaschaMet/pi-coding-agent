import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as outsideRunModule from "../.pi/extensions/lib/outside-run.ts";
import { AGENT_SPAWNED_ENV, SUBAGENT_TAG } from "../.pi/extensions/lib/subagent-tag.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

// The land_pr tool module is loaded through a variable specifier so a missing
// module fails the single test that needs it at runtime, not the file at import
// or type time (the pattern the runArgv block below uses for missing exports).
const LAND_PR_MODULE = "../.pi/extensions/land-pr.ts";

// The binary lookup the tool uses (findBinary, the rule git_worktree follows).
// Mocked so one case can point it at the fake gh and the real git; the default
// delegates to the real findBinary.
const ghMock = vi.hoisted(() => ({
    findBinaryImpl: undefined as undefined | ((name: string, pathVar: string, roots: readonly string[]) => string | undefined),
}));

vi.mock("../.pi/extensions/lib/sandbox-bash.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../.pi/extensions/lib/sandbox-bash.ts")>();
    return {
        ...actual,
        findBinary: (name: string, pathVar: string, roots: readonly string[]) =>
            ghMock.findBinaryImpl ? ghMock.findBinaryImpl(name, pathVar, roots) : actual.findBinary(name, pathVar, roots),
    };
});

const realGit = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();

function git(cwd: string, ...args: string[]): string {
    return execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// The fake gh: a node script that logs its arguments, answers from a fixture
// file, and mutates the fixture for the state-changing commands. Its three
// paths come from the environment (FAKE_GH_LOG, FAKE_GH_FIXTURE, FAKE_GH_ORIGIN).
const FAKE_GH_LINES = [
    "#!/usr/bin/env node",
    'const fs = require("fs");',
    'const { execFileSync } = require("child_process");',
    "const logPath = process.env.FAKE_GH_LOG;",
    "const fixturePath = process.env.FAKE_GH_FIXTURE;",
    "const originPath = process.env.FAKE_GH_ORIGIN;",
    "const argv = process.argv.slice(2);",
    'fs.appendFileSync(logPath, JSON.stringify(argv) + "\\n");',
    'const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));',
    'const joined = argv.join(" ");',
    "const fail = fixture.fail || {};",
    'for (const key of Object.keys(fail)) { if (joined.startsWith(key)) { const spec = fail[key]; if (spec.stderr) process.stderr.write(spec.stderr); process.exit(spec.code === undefined ? 1 : spec.code); } }',
    "const sleepMap = fixture.sleep || {};",
    'for (const key of Object.keys(sleepMap)) { if (joined.startsWith(key)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMap[key]); } }',
    "const out = (obj) => { process.stdout.write(JSON.stringify(obj)); process.exit(0); };",
    'if (joined.startsWith("repo view")) out(fixture.repo);',
    'if (joined.startsWith("pr view")) {',
    '  const lines = fs.readFileSync(logPath, "utf8").split("\\n").filter(Boolean);',
    "  let count = 0;",
    '  for (const line of lines) { const a = JSON.parse(line); if (a[0] === \"pr\" && a[1] === \"view\") count++; }',
    "  const idx = Math.min(Math.max(count - 1, 0), fixture.prView.length - 1);",
    "  out(fixture.prView[idx]);",
    "}",
    'if (joined.startsWith("pr ready")) {',
    "  const num = Number(argv[2]);",
    "  const pr = fixture.prView.find((p) => p.number === num) || fixture.prView[fixture.prView.length - 1];",
    "  pr.isDraft = false;",
    '  fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));',
    "  process.exit(0);",
    "}",
    'if (joined.startsWith("pr merge")) {',
    "  const num = Number(argv[2]);",
    "  const pr = fixture.prView.find((p) => p.number === num) || fixture.prView[fixture.prView.length - 1];",
    '  pr.state = "MERGED";',
    '  fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));',
    '  if (fixture.mergeCommitSha) { execFileSync(\"git\", [\"-C\", originPath, \"update-ref\", \"refs/heads/main\", fixture.mergeCommitSha]); }',
    "  process.exit(0);",
    "}",
    'process.stderr.write("fake gh: unknown command: " + joined + "\\n");',
    "process.exit(64);",
];
const FAKE_GH_SCRIPT = `${FAKE_GH_LINES.join("\n")}\n`;

const PR_NUMBER = 7;
const PR_TITLE = "Add the probe helper";
const CHANGELOG_P0 = "# Changelog\n\n## 2026-12-18\n";
const CHANGELOG_PR = `# Changelog\n\n## 2026-12-18\n\n- #${PR_NUMBER} — ${PR_TITLE}. adds the helper\n`;

interface Harness {
    scratch: string;
    fakeGh: string;
    logPath: string;
    fixturePath: string;
    originPath: string;
    mainPath: string;
    worktreePath: string;
    auditPath: string;
    configPath: string;
    prHeadSha: string;
    squashSha: string;
    prNumber: number;
    prTitle: string;
}

// A real scratch repository: a bare origin with main at P0, a clone whose origin
// URL is GitHub-shaped, and a linked worktree on the PR branch holding the head
// commit. The squash commit (parent P0) is pushed to the origin on a temp branch
// so the fake gh's merge can move origin's main onto it.
function buildScratch(): Harness {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "land-pr-")));
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const fakeGh = path.join(bin, "gh");
    fs.writeFileSync(fakeGh, FAKE_GH_SCRIPT);
    fs.chmodSync(fakeGh, 0o755);

    const originPath = path.join(scratch, "origin.git");
    const mainPath = path.join(scratch, "main");
    const worktreePath = path.join(mainPath, ".worktrees", "pr-7");
    const seed = path.join(scratch, "seed");

    fs.mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(seed, "f.txt"), "base\n");
    fs.writeFileSync(path.join(seed, "CHANGELOG.md"), CHANGELOG_P0);
    git(seed, "add", "f.txt", "CHANGELOG.md");
    git(seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "P0");

    git(scratch, "clone", "-q", "--bare", seed, originPath);

    // The squash commit: same change as the PR, parent P0, on a temp branch.
    git(seed, "checkout", "-q", "-b", "squash-tmp");
    fs.writeFileSync(path.join(seed, "f.txt"), "base\npr\n");
    fs.writeFileSync(path.join(seed, "CHANGELOG.md"), CHANGELOG_PR);
    git(seed, "add", "f.txt", "CHANGELOG.md");
    git(seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "squash");
    const squashSha = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-q", originPath, "squash-tmp:refs/heads/squash-tmp");

    git(scratch, "clone", "-q", originPath, mainPath);
    git(mainPath, "remote", "set-url", "origin", "https://github.com/example/acme");

    git(mainPath, "worktree", "add", "-q", "-b", "handsoff/pr-7", worktreePath, "main");
    fs.writeFileSync(path.join(worktreePath, "f.txt"), "base\npr\n");
    fs.writeFileSync(path.join(worktreePath, "CHANGELOG.md"), CHANGELOG_PR);
    git(worktreePath, "add", "f.txt", "CHANGELOG.md");
    git(worktreePath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "PR");
    const prHeadSha = git(worktreePath, "rev-parse", "HEAD");
    git(worktreePath, "-c", `url.${originPath}.insteadOf=https://github.com/example/acme`, "push", "-q", "origin", "handsoff/pr-7");

    const logPath = path.join(scratch, "gh.log");
    const fixturePath = path.join(scratch, "gh-fixture.json");
    const fixture = {
        repo: { nameWithOwner: "example/acme", defaultBranchRef: { name: "main" }, squashMergeAllowed: true, deleteBranchOnMerge: false },
        prView: [
            {
                number: PR_NUMBER,
                title: PR_TITLE,
                url: `https://github.com/example/acme/pull/${PR_NUMBER}`,
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                headRefOid: prHeadSha,
                headRefName: "handsoff/pr-7",
                headRepository: { nameWithOwner: "example/acme" },
                isCrossRepository: false,
                baseRefName: "main",
                files: [
                    { path: "f.txt", changeType: "MODIFIED" },
                    { path: "CHANGELOG.md", changeType: "MODIFIED" },
                ],
                statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", __typename: "CheckRun" }],
            },
        ],
        mergeCommitSha: squashSha,
        fail: {},
        sleep: {},
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));

    return {
        scratch,
        fakeGh,
        logPath,
        fixturePath,
        originPath,
        mainPath,
        worktreePath,
        auditPath: path.join(scratch, "audit", "run-outside-sandbox.jsonl"),
        configPath: path.join(scratch, "land-pr.json"),
        prHeadSha,
        squashSha,
        prNumber: PR_NUMBER,
        prTitle: PR_TITLE,
    };
}

function logLines(h: Harness): unknown[][] {
    if (!fs.existsSync(h.logPath)) return [];
    return fs
        .readFileSync(h.logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown[]);
}

// The pi-subagents Agent tool that makes a session count as human.
const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };

function makeSession(
    mod: { default: (pi: unknown) => void },
    h: Harness,
    opts: { hasUI?: boolean; prompt?: () => string; tools?: unknown[]; cwd?: string } = {},
) {
    const pi = createFakePi();
    mod.default(asExtensionAPI(pi));
    const ui: any = createFakeUi();
    const ctx = {
        cwd: opts.cwd ?? h.worktreePath,
        hasUI: opts.hasUI ?? true,
        ui,
        sessionManager: {},
        getSystemPrompt: opts.prompt ?? (() => "You are the lead session prompt."),
        mode: "tui",
        model: { provider: "claude-bridge", id: "claude-fable-5-2" },
    };
    (pi as unknown as { getAllTools: () => unknown[] }).getAllTools = () => opts.tools ?? [agentTool];
    ui.select.mockImplementation(async (_message: string, options: string[]) => options[0]);
    const execute = (params: unknown) => (pi.tools.get("land_pr") as { execute: (id: string, p: unknown, s: undefined, u: undefined, c: unknown) => Promise<{ content: { text: string }[]; details: unknown }> }).execute("call-1", params, undefined, undefined, ctx);
    return { pi, ui, ctx, execute };
}

const textOf = (result: { content: { text: string }[] }): string => result.content[0].text;

describe("land_pr gate", () => {
    let h: Harness;

    beforeAll(() => {
        h = buildScratch();
    });

    // The env stubs live in beforeEach, not beforeAll: the afterEach below calls
    // vi.unstubAllEnvs(), which would otherwise strip the beforeAll stubs after
    // the first test and leave the last one (wiring) without them.
    beforeEach(() => {
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        ghMock.findBinaryImpl = undefined;
    });

    afterAll(() => {
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    it("AC1: runLandPr with isHuman false refuses before anything runs", async () => {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn();
        const result = await mod.runLandPr({ pr: PR_NUMBER }, { cwd: h.worktreePath, gh: h.fakeGh, git: realGit }, { select, isHuman: false, appendEntry: () => {} });
        expect(result.outcome).toBe("refused");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
        expect(fs.existsSync(h.auditPath)).toBe(false);
    }, 30_000);

    it("AC1: a session without an interactive UI refuses", async () => {
        const mod = await import(LAND_PR_MODULE);
        const s = makeSession(mod, h, { hasUI: false });
        const result = await s.execute({ pr: PR_NUMBER });
        expect(textOf(result).trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
        expect(fs.existsSync(h.auditPath)).toBe(false);
    }, 30_000);

    it("AC1: a cmux worker session refuses", async () => {
        const mod = await import(LAND_PR_MODULE);
        vi.stubEnv("CMUX_PI_HOOKS_DISABLED", "1");
        const s = makeSession(mod, h);
        const result = await s.execute({ pr: PR_NUMBER });
        expect(textOf(result).trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC1: a session an agent tool started refuses", async () => {
        const mod = await import(LAND_PR_MODULE);
        vi.stubEnv(AGENT_SPAWNED_ENV, "1");
        const s = makeSession(mod, h);
        const result = await s.execute({ pr: PR_NUMBER });
        expect(textOf(result).trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC1: a subagent-tagged prompt refuses", async () => {
        const mod = await import(LAND_PR_MODULE);
        const s = makeSession(mod, h, { prompt: () => `child ${SUBAGENT_TAG} subagent mode.` });
        const result = await s.execute({ pr: PR_NUMBER });
        expect(textOf(result).trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC1: a session without the pi-subagents Agent tool refuses", async () => {
        const mod = await import(LAND_PR_MODULE);
        const s = makeSession(mod, h, { tools: [] });
        const result = await s.execute({ pr: PR_NUMBER });
        expect(textOf(result).trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC2: bad input is refused before any process starts", async () => {
        const mod = await import(LAND_PR_MODULE);
        const bad: Array<{ input: unknown; names: string }> = [
            { input: { pr: PR_NUMBER, cwd: "/x" }, names: "cwd" },
            { input: {}, names: "pr" },
            { input: { pr: 1.5 }, names: "pr" },
            { input: { pr: "7" }, names: "pr" },
            { input: { pr: 0 }, names: "pr" },
            { input: { pr: -1 }, names: "pr" },
        ];
        for (const { input, names } of bad) {
            const select = vi.fn();
            const result = await mod.runLandPr(input, { cwd: h.worktreePath, gh: h.fakeGh, git: realGit }, { select, isHuman: true, appendEntry: () => {} });
            expect(result.outcome, JSON.stringify(input)).toBe("refused");
            expect(result.text, JSON.stringify(input)).toContain(names);
            expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
            expect(select).not.toHaveBeenCalled();
        }
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC16a: a human session with no gh or git on PATH stops and names both", async () => {
        const mod = await import(LAND_PR_MODULE);
        const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "land-pr-empty-"));
        vi.stubEnv("PATH", emptyDir);
        const s = makeSession(mod, h);
        const result = await s.execute({ pr: PR_NUMBER });
        const text = textOf(result);
        expect(text).toContain("gh");
        expect(text).toContain("git");
        expect(text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
        fs.rmSync(emptyDir, { recursive: true, force: true });
    }, 30_000);

    it("registers land_pr as a sequential tool with a closed schema", async () => {
        const mod = await import(LAND_PR_MODULE);
        const pi = createFakePi();
        mod.default(asExtensionAPI(pi));
        const tool = pi.tools.get("land_pr") as { executionMode: string; description: string; parameters: { additionalProperties: boolean; properties: Record<string, unknown> } } | undefined;
        expect(tool).toBeTruthy();
        expect(tool?.executionMode).toBe("sequential");
        expect(tool?.description.length).toBeLessThan(600);
        expect(tool?.parameters.additionalProperties).toBe(false);
        expect(Object.keys(tool?.parameters.properties ?? {}).sort()).toEqual(["pr"]);
    }, 30_000);

    // Last: this is the only case that runs the full landing and mutates the
    // scratch repository, so it runs after the read-only gate cases.
    it("wiring: a human session reaches the dialog and the first gh command is repo view", async () => {
        const mod = await import(LAND_PR_MODULE);
        ghMock.findBinaryImpl = (name) => (name === "gh" ? h.fakeGh : realGit);
        // The origin URL is GitHub-shaped; git reaches the bare repo through this
        // env config, so no test touches the network.
        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", `url.${h.originPath}.insteadOf`);
        vi.stubEnv("GIT_CONFIG_VALUE_0", "https://github.com/example/acme");
        const s = makeSession(mod, h);
        const result = await s.execute({ pr: PR_NUMBER });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const message = s.ui.select.mock.calls[0][0] as string;
        expect(message).toContain(h.prTitle);
        expect(message).toContain(String(h.prNumber));
        const lines = logLines(h);
        expect(lines.length).toBeGreaterThan(0);
        expect(lines[0].slice(0, 2)).toEqual(["repo", "view"]);
        expect(result).toBeTruthy();
    }, 60_000);
});

// The flow tests drive `runLandPr` end to end against the fake gh and a real
// scratch repository. Each case gets a fresh scratch (the flow mutates it), a
// git wrapper that records every git call, and the git env that points the
// GitHub-shaped origin URL at the bare origin so no test reaches the network.
describe("land_pr flow", () => {
    let h: Harness;
    let gitWrapper: string;
    const gitLogPath = () => path.join(h.scratch, "git.log");

    beforeEach(() => {
        h = buildScratch();
        // The git wrapper: append the arguments to a log, then exec the real git.
        gitWrapper = path.join(h.scratch, "bin", "git");
        fs.writeFileSync(gitWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLogPath()}"\nexec "${realGit}" "$@"\n`);
        fs.chmodSync(gitWrapper, 0o755);
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    // The env the tool hands its children: the session env plus the git config
    // that maps the GitHub-shaped origin URL onto the bare origin.
    function flowEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            ...process.env,
            FAKE_GH_LOG: h.logPath,
            FAKE_GH_FIXTURE: h.fixturePath,
            FAKE_GH_ORIGIN: h.originPath,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${h.originPath}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/example/acme",
            ...extra,
        };
    }

    async function runFlow(
        opts: { pick?: number; cwd?: string; env?: Record<string, string> } = {},
    ) {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn(async (_message: string, options: string[]) => {
            if (opts.pick === undefined) return undefined;
            return options[opts.pick];
        });
        const result = await mod.runLandPr(
            { pr: h.prNumber },
            { cwd: opts.cwd ?? h.mainPath, gh: h.fakeGh, git: gitWrapper, env: flowEnv(opts.env) },
            { select, isHuman: true, appendEntry: () => {} },
        );
        return { result, select };
    }

    function gitLog(): string[] {
        if (!fs.existsSync(gitLogPath())) return [];
        return fs.readFileSync(gitLogPath(), "utf8").split("\n").filter(Boolean);
    }

    function auditLines(): Array<Record<string, unknown>> {
        if (!fs.existsSync(h.auditPath)) return [];
        return fs.readFileSync(h.auditPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    }

    function patchFixture(patch: (fx: Record<string, any>) => void): void {
        const fx = JSON.parse(fs.readFileSync(h.fixturePath, "utf8"));
        patch(fx);
        fs.writeFileSync(h.fixturePath, JSON.stringify(fx, null, 2));
    }

    function writeConfig(entry: unknown): void {
        fs.writeFileSync(h.configPath, JSON.stringify({ repos: { [h.mainPath]: entry } }));
    }

    // A sync script that prints one JSON object and (optionally) touches a marker.
    function syncScript(name: string, json: string, marker?: string): string {
        const p = path.join(h.scratch, "bin", name);
        fs.writeFileSync(p, `#!/bin/sh\ncat <<'JSONEOF'\n${json}\nJSONEOF\n${marker ? `touch "${marker}"\n` : ""}`);
        fs.chmodSync(p, 0o755);
        return p;
    }

    const refExists = (cwd: string, ref: string): boolean => {
        try {
            execFileSync(realGit, ["-C", cwd, "rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
            return true;
        } catch {
            return false;
        }
    };

    const worktreeRegistered = (target: string): boolean => {
        const out = git(h.mainPath, "worktree", "list", "--porcelain");
        return out.split("\n").some((l) => l === `worktree ${target}`);
    };

    it("AC2a: an origin URL of another repository is refused naming both, and no pr view runs", async () => {
        git(h.mainPath, "remote", "set-url", "origin", "https://github.com/example/other");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("refused");
        expect(result.text).toContain("example/other");
        expect(result.text).toContain("example/acme");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "view")).toBe(false);
    }, 30_000);

    it("AC2b: an unsafe local git config key is refused naming the key, and only the two read commands run", async () => {
        const pwned = path.join(h.scratch, "pwned");
        git(h.mainPath, "config", "--local", "alias.status", `!touch ${pwned}`);
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("refused");
        expect(result.text).toContain("alias.status");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(fs.existsSync(pwned)).toBe(false);
        expect(select).not.toHaveBeenCalled();
        // Only the two read commands: rev-parse (session folder) and config --local --list.
        const log = gitLog();
        expect(log.length).toBe(2);
        expect(log[0]).toContain("rev-parse");
        expect(log[1]).toContain("config");
        expect(logLines(h)).toEqual([]);
    }, 30_000);

    it("AC2c: a session in a linked worktree names the main checkout and lands from there", async () => {
        const wt2 = path.join(h.mainPath, ".worktrees", "wt2");
        git(h.mainPath, "worktree", "add", "-q", "-b", "wt2-branch", wt2, "main");
        const { result, select } = await runFlow({ pick: 0, cwd: wt2 });
        expect(select).toHaveBeenCalledTimes(1);
        const message = select.mock.calls[0][0] as string;
        expect(message).toContain(h.mainPath);
        expect(result.outcome).toBe("landed");
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(git(h.mainPath, "rev-parse", "refs/remotes/origin/main"));
        expect(fs.existsSync(h.worktreePath)).toBe(false);
    }, 60_000);

    it("happy path: an open non-draft PR with a config lands end to end", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const afterMarker = path.join(h.scratch, "after.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryRun = syncScript("dry", lists);
        const run = syncScript("run", lists, syncMarker);
        const runDel = syncScript("rundel", lists, path.join(h.scratch, "rundel.marker"));
        const after = syncScript("after", "{}", afterMarker);
        writeConfig({ sync: { dryRun, run, runWithDeletes: runDel, watch: ".pi" }, after: [after] });

        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(result.steps.length).toBeGreaterThan(0);
        expect(result.steps.every((s: { status: string }) => s.status === "done")).toBe(true);

        // The gh log, in order: repo view, pr view, pr view, pr merge, pr view.
        expect(logLines(h).map((a) => a.slice(0, 2))).toEqual([
            ["repo", "view"],
            ["pr", "view"],
            ["pr", "view"],
            ["pr", "merge"],
            ["pr", "view"],
        ]);

        // The main checkout is on the squash commit, which is origin/main.
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(h.squashSha);
        expect(git(h.mainPath, "rev-parse", "refs/remotes/origin/main")).toBe(h.squashSha);

        // The sync and the after command ran.
        expect(fs.existsSync(syncMarker)).toBe(true);
        expect(fs.existsSync(afterMarker)).toBe(true);

        // The worktree is gone and both branches are gone.
        expect(fs.existsSync(h.worktreePath)).toBe(false);
        expect(worktreeRegistered(h.worktreePath)).toBe(false);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(false);
        expect(refExists(h.mainPath, "refs/remotes/origin/handsoff/pr-7")).toBe(false);

        // The audit file holds the attempt line.
        expect(auditLines().some((l) => l.phase === "attempt" && l.decision === "land")).toBe(true);
    }, 60_000);

    it("AC4: a PR head changelog with no line for the PR stops before the dialog", async () => {
        fs.writeFileSync(path.join(h.worktreePath, "CHANGELOG.md"), CHANGELOG_P0);
        git(h.worktreePath, "add", "CHANGELOG.md");
        git(h.worktreePath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "no changelog line");
        const noLineSha = git(h.worktreePath, "rev-parse", "HEAD");
        patchFixture((fx) => { fx.prView[0].headRefOid = noLineSha; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("changelog:line");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("AC5: a main checkout not on the default branch stops before the dialog", async () => {
        git(h.mainPath, "checkout", "-q", "-b", "feature-x");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("feature-x");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("AC5: a main checkout HEAD that is not an ancestor of origin stops before the dialog", async () => {
        fs.writeFileSync(path.join(h.mainPath, "local.txt"), "local\n");
        git(h.mainPath, "add", "local.txt");
        git(h.mainPath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "local");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("ancestor");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("AC5: an uncommitted change among the PR files stops before the dialog", async () => {
        fs.writeFileSync(path.join(h.mainPath, "f.txt"), "dirty\n");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("f.txt");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("AC6: exactly one dialog, two options, and the message holds the fixture tokens", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryRun = syncScript("dry", lists);
        const run = syncScript("run", lists);
        const runDel = syncScript("rundel", lists);
        writeConfig({ sync: { dryRun, run, runWithDeletes: runDel, watch: ".pi" } });
        const { select } = await runFlow({ pick: 0 });
        expect(select).toHaveBeenCalledTimes(1);
        const options = select.mock.calls[0][1] as string[];
        // The approving option is the first; that it approves is proven by the
        // happy path (pick 0 lands) and AC8 (pick 1 declines).
        expect(options.length).toBe(2);
        expect(options[0]).not.toBe(options[1]);
        const message = select.mock.calls[0][0] as string;
        expect(message).toContain(String(h.prNumber));
        expect(message).toContain(h.prTitle);
        expect(message).toContain(h.prHeadSha);
        expect(message).toContain("example/acme");
        expect(message).toContain("f.txt");
        expect(message).toContain("thing.json");
        expect(message).toContain(dryRun);
        expect(message).toContain(run);
    }, 30_000);

    it("AC6a/AC6c: a host-code PR skips sync and after, prints the commands, and still merges and cleans up", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/extensions/x.ts", changeType: "ADDED" }); });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const afterMarker = path.join(h.scratch, "after.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryRun = syncScript("dry", lists);
        const run = syncScript("run", lists, syncMarker);
        const runDel = syncScript("rundel", lists, path.join(h.scratch, "rundel.marker"));
        const after = syncScript("after", "{}", afterMarker);
        writeConfig({ sync: { dryRun, run, runWithDeletes: runDel, watch: ".pi" }, after: [after] });
        const { result, select } = await runFlow({ pick: 0 });
        // The sync never runs and no after command runs.
        expect(fs.existsSync(syncMarker)).toBe(false);
        expect(fs.existsSync(afterMarker)).toBe(false);
        // The result prints the configured commands for the human to run.
        expect(result.text).toContain(dryRun);
        expect(result.text).toContain(run);
        expect(result.text).toContain(runDel);
        expect(result.text).toContain(after);
        // Merge and cleanup ran.
        expect(result.outcome).toBe("landed");
        expect(fs.existsSync(h.worktreePath)).toBe(false);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(false);
        // The dialog names the host-code file.
        expect(select.mock.calls[0][0] as string).toContain(".pi/extensions/x.ts");
    }, 60_000);

    it("AC8: the second option declines, runs nothing mutating, and audits declined", async () => {
        const { result } = await runFlow({ pick: 1 });
        expect(result.outcome).toBe("declined");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        const log = gitLog();
        expect(log.some((l) => l.includes("branch -D") || l.includes("--delete") || l.includes("merge --ff-only"))).toBe(false);
        expect(auditLines().some((l) => l.decision === "declined")).toBe(true);
    }, 30_000);

    it("AC8: a dismissal declines, runs nothing mutating, and audits declined", async () => {
        const { result } = await runFlow({ pick: undefined });
        expect(result.outcome).toBe("declined");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        expect(auditLines().some((l) => l.decision === "declined")).toBe(true);
    }, 30_000);

    it("AC9: the merge runs with the pinned squash arguments and none of the forbidden flags", async () => {
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const mergeLine = logLines(h).find((a) => a[0] === "pr" && a[1] === "merge");
        expect(mergeLine).toEqual(["pr", "merge", String(h.prNumber), "-R", "example/acme", "--squash", "--match-head-commit", h.prHeadSha]);
        const flat = logLines(h).flat();
        for (const forbidden of ["--admin", "--auto", "--merge", "--rebase", "--delete-branch"]) {
            expect(flat.includes(forbidden), `forbidden flag ${forbidden}`).toBe(false);
        }
    }, 60_000);

    it("AC9a: a draft PR is marked ready first, before the merge", async () => {
        patchFixture((fx) => { fx.prView[0].isDraft = true; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const lines = logLines(h);
        const readyIdx = lines.findIndex((a) => a[0] === "pr" && a[1] === "ready");
        const mergeIdx = lines.findIndex((a) => a[0] === "pr" && a[1] === "merge");
        expect(readyIdx).toBeGreaterThanOrEqual(0);
        expect(mergeIdx).toBeGreaterThan(readyIdx);
        expect(lines[readyIdx]).toEqual(["pr", "ready", String(h.prNumber), "-R", "example/acme"]);
        // The dialog named ready as a step.
        expect(select.mock.calls[0][0] as string).toContain("ready");
    }, 60_000);

    it("AC10: a head commit that changes before the merge stops and names both commits", async () => {
        const otherHead = "f".repeat(40);
        patchFixture((fx) => { fx.prView.push({ ...fx.prView[0], headRefOid: otherHead }); });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain(h.prHeadSha);
        expect(result.text).toContain(otherHead);
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        // Later steps not run: the worktree and the local branch remain.
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(true);
    }, 30_000);

    it("AC11: the fast-forward uses fetch and merge --ff-only, never reset, pull or checkout -f", async () => {
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(git(h.mainPath, "rev-parse", "refs/remotes/origin/main"));
        const log = gitLog();
        expect(log.some((l) => l.includes("fetch"))).toBe(true);
        expect(log.some((l) => l.includes("merge --ff-only"))).toBe(true);
        expect(log.some((l) => l.includes("reset"))).toBe(false);
        expect(log.some((l) => l.includes("pull"))).toBe(false);
        expect(log.some((l) => l.includes("checkout -f"))).toBe(false);
    }, 60_000);

    it("AC11a: origin main moving by two commits stops before the fast-forward naming both", async () => {
        const p0 = git(h.mainPath, "rev-parse", "HEAD");
        // Two commits on top of P0 in the seed, pushed so origin holds the objects.
        const seed = path.join(h.scratch, "seed");
        git(seed, "checkout", "-q", "main");
        fs.writeFileSync(path.join(seed, "f.txt"), "A\n");
        git(seed, "add", "f.txt");
        git(seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "A");
        const shaA = git(seed, "rev-parse", "HEAD");
        fs.writeFileSync(path.join(seed, "f.txt"), "B\n");
        git(seed, "add", "f.txt");
        git(seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "B");
        const shaB = git(seed, "rev-parse", "HEAD");
        git(seed, "push", "-q", h.originPath, "main:refs/heads/advance-tmp");
        patchFixture((fx) => { fx.mergeCommitSha = shaB; });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: syncScript("run", lists, syncMarker), runWithDeletes: syncScript("rundel", lists), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain(shaA);
        expect(result.text).toContain(shaB);
        // Stopped before the fast-forward: the main checkout did not move and the sync did not run.
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(p0);
        expect(fs.existsSync(syncMarker)).toBe(false);
    }, 60_000);

    it("AC12: the real sync reporting one more file stops after the sync naming it", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const shown = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const real = JSON.stringify({ updated: ["thing.json", "extra.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", shown), run: syncScript("run", real, syncMarker), runWithDeletes: syncScript("rundel", real), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("extra.json");
        // The sync ran, then the tool stopped: no cleanup ran.
        expect(fs.existsSync(syncMarker)).toBe(true);
        expect(worktreeRegistered(h.worktreePath)).toBe(true);
    }, 60_000);

    it("AC12: the plain sync form runs when the delete list is empty", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const runMarker = path.join(h.scratch, "run.marker");
        const delMarker = path.join(h.scratch, "del.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: syncScript("run", lists, runMarker), runWithDeletes: syncScript("rundel", lists, delMarker), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(fs.existsSync(runMarker)).toBe(true);
        expect(fs.existsSync(delMarker)).toBe(false);
    }, 60_000);

    it("AC12: the delete form runs when the dialog's delete list is non-empty", async () => {
        patchFixture((fx) => {
            fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" });
            fx.prView[0].files.push({ path: ".pi/gone.json", changeType: "DELETED" });
        });
        const runMarker = path.join(h.scratch, "run.marker");
        const delMarker = path.join(h.scratch, "del.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: syncScript("run", lists, runMarker), runWithDeletes: syncScript("rundel", lists, delMarker), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(fs.existsSync(delMarker)).toBe(true);
        expect(fs.existsSync(runMarker)).toBe(false);
    }, 60_000);

    it("AC13: a second dry run listing an unknown file stops before the sync", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const counter = path.join(h.scratch, "dry.count");
        const shown = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const drifted = JSON.stringify({ updated: ["thing.json", "sneaky.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryScript = path.join(h.scratch, "bin", "dry");
        fs.writeFileSync(dryScript, `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0)\nn=$((n+1)); echo $n > "${counter}"\nif [ "$n" -le 1 ]; then echo '${shown}'; else echo '${drifted}'; fi\n`);
        fs.chmodSync(dryScript, 0o755);
        const runMarker = path.join(h.scratch, "run.marker");
        const lists = shown;
        writeConfig({ sync: { dryRun: dryScript, run: syncScript("run", lists, runMarker), runWithDeletes: syncScript("rundel", lists), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("sneaky.json");
        // The sync did not run.
        expect(fs.existsSync(runMarker)).toBe(false);
    }, 60_000);

    it("AC14: a dirty worktree is skipped and reported, never removed", async () => {
        // Move the branch tip and leave an uncommitted change, so the worktree is
        // dirty and the local branch tip no longer equals the shown head.
        fs.writeFileSync(path.join(h.worktreePath, "extra.txt"), "x\n");
        git(h.worktreePath, "add", "extra.txt");
        git(h.worktreePath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "extra");
        fs.writeFileSync(path.join(h.worktreePath, "f.txt"), "dirty\n");
        const { result } = await runFlow({ pick: 0 });
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(worktreeRegistered(h.worktreePath)).toBe(true);
        expect(gitLog().some((l) => l.includes("worktree") && l.includes("remove"))).toBe(false);
        expect(result.text).toContain("skipped");
    }, 60_000);

    it("AC14: the local branch is deleted only when its tip equals the shown head", async () => {
        // A clean worktree (removed) but a branch tip that moved past the shown head.
        fs.writeFileSync(path.join(h.worktreePath, "extra.txt"), "x\n");
        git(h.worktreePath, "add", "extra.txt");
        git(h.worktreePath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "extra");
        const { result } = await runFlow({ pick: 0 });
        expect(fs.existsSync(h.worktreePath)).toBe(false);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(true);
        expect(result.text).toContain("skipped");
    }, 60_000);

    it("AC14: a remote branch that is already gone counts as done", async () => {
        git(h.mainPath, "push", "-q", h.originPath, "--delete", "handsoff/pr-7");
        git(h.mainPath, "branch", "-dr", "origin/handsoff/pr-7");
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        // No push --delete ran: the branch was already gone.
        expect(gitLog().some((l) => l.includes("--delete"))).toBe(false);
    }, 60_000);

    it("AC14: a fork PR deletes no branch, local or remote", async () => {
        patchFixture((fx) => { fx.prView[0].headRepository = { nameWithOwner: "other/repo" }; });
        const { result } = await runFlow({ pick: 0 });
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(true);
        expect(refExists(h.mainPath, "refs/remotes/origin/handsoff/pr-7")).toBe(true);
        expect(result.text).toContain("skipped");
    }, 60_000);

    it("AC15: an already merged PR skips the merge step and runs the rest", async () => {
        // origin's main already advanced (merged on GitHub); the local main has not caught up.
        git(h.originPath, "update-ref", "refs/heads/main", h.squashSha);
        patchFixture((fx) => { fx.prView[0].state = "MERGED"; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        // The dialog holds no merge step.
        expect(select.mock.calls[0][0] as string).not.toContain("merge");
        // The rest ran: the main checkout is on the squash commit.
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(h.squashSha);
    }, 60_000);

    it("AC16: a sync that exits non-zero fails the step and leaves later steps not run", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const afterMarker = path.join(h.scratch, "after.marker");
        const runScript = path.join(h.scratch, "bin", "run");
        fs.writeFileSync(runScript, '#!/bin/sh\necho "sync boom"\nexit 1\n');
        fs.chmodSync(runScript, 0o755);
        const after = syncScript("after", "{}", afterMarker);
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: runScript, runWithDeletes: syncScript("rundel", lists), watch: ".pi" }, after: [after] });
        const { result } = await runFlow({ pick: 0 });
        expect(result.text).toContain("sync boom");
        // The after command and the cleanup did not run.
        expect(fs.existsSync(afterMarker)).toBe(false);
        expect(fs.existsSync(h.worktreePath)).toBe(true);
    }, 60_000);

    it("AC16a: a read-phase command that exits non-zero stops naming the command, no dialog", async () => {
        patchFixture((fx) => { fx.fail = { "repo view": { code: 1, stderr: "gh: not logged in" } }; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("repo view");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(select).not.toHaveBeenCalled();
    }, 30_000);

    it("AC16a: a read-phase command that times out stops naming the timeout", async () => {
        vi.stubEnv("PI_LAND_PR_TIMEOUT_MS", "500");
        patchFixture((fx) => { fx.sleep = { "pr view": 2000 }; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text.toLowerCase()).toContain("timed out");
        expect(select).not.toHaveBeenCalled();
    }, 30_000);

    it("AC17: the audit file holds the attempt line before the run and one land line per step", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: syncScript("run", lists), runWithDeletes: syncScript("rundel", lists), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const lines = auditLines();
        const attempts = lines.filter((l) => l.phase === "attempt");
        expect(attempts.length).toBe(1);
        const attempt = attempts[0];
        expect(attempt.decision).toBe("land");
        expect(attempt.step).toBe("attempt");
        expect(String(attempt.command)).toContain("land_pr");
        expect(attempt.cwd).toBe(h.mainPath);
        expect(String(attempt.reason)).toContain(h.prTitle);
        // The attempt line is written before the merge command's audit line.
        const attemptIdx = lines.findIndex((l) => l.phase === "attempt");
        const mergeIdx = lines.findIndex((l) => String(l.command).includes("pr merge"));
        expect(attemptIdx).toBeGreaterThanOrEqual(0);
        expect(mergeIdx).toBeGreaterThan(attemptIdx);
        // Step lines carry decision land, a folder and an exit code.
        const stepLines = lines.filter((l) => l.phase !== "attempt" && l.decision === "land");
        expect(stepLines.length).toBeGreaterThan(0);
        for (const l of stepLines) {
            expect(l.cwd).toBeTruthy();
            expect(l.exitCode !== undefined).toBe(true);
        }
    }, 60_000);

    it("AC17: an unwritable audit file stops the tool before anything mutating runs", async () => {
        const blocker = path.join(h.scratch, "blocker");
        fs.writeFileSync(blocker, "not a dir\n");
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", path.join(blocker, "sub", "audit.jsonl"));
        const { result } = await runFlow({ pick: 0 });
        // Nothing mutating ran and no gh command ran.
        expect(logLines(h)).toEqual([]);
        expect(gitLog().some((l) => l.includes("merge") || l.includes("branch -D") || l.includes("--delete"))).toBe(false);
        // The refusal names the fact (the audit file), not the generic skeleton.
        expect(result.text.toLowerCase()).toContain("audit");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
    }, 30_000);

    it("AC18: no config runs merge, fast-forward and cleanup only", async () => {
        // PI_LAND_PR_CONFIG points at a file that was never written: no config.
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(h.squashSha);
        expect(fs.existsSync(h.worktreePath)).toBe(false);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(false);
    }, 60_000);

    it("AC18: an invalid config file is refused naming the file, no dialog", async () => {
        fs.writeFileSync(h.configPath, "{ not json\n");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("refused");
        expect(result.text).toContain(h.configPath);
        expect(select).not.toHaveBeenCalled();
    }, 30_000);

    it("AC18a: an after-command that exits non-zero fails with its output and never runs apply", async () => {
        const afterScript = path.join(h.scratch, "bin", "after");
        fs.writeFileSync(afterScript, '#!/bin/sh\necho "patch needed"\nexit 1\n');
        fs.chmodSync(afterScript, 0o755);
        const empty = JSON.stringify({ updated: [], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", empty), run: syncScript("run", empty), runWithDeletes: syncScript("rundel", empty), watch: ".pi" }, after: [afterScript] });
        const { result } = await runFlow({ pick: 0 });
        expect(result.text).toContain("patch needed");
        // Nothing named apply ran.
        expect(auditLines().some((l) => String(l.command).includes("apply"))).toBe(false);
        expect(gitLog().some((l) => l.includes("apply"))).toBe(false);
    }, 60_000);
});

// Timeouts, retries and the git environment: the flow's bounds, the index-lock
// retry and the child environment, each asserted on the tool's own log and the
// scratch repository. The harness helpers are duplicated here so this block
// stays independent of the flow block above.
describe("land_pr flow: timeouts, retries, environment", () => {
    let h: Harness;
    let gitWrapper: string;
    const gitLogPath = () => path.join(h.scratch, "git.log");
    const gitEnvLogPath = () => path.join(h.scratch, "git-env.log");

    beforeEach(() => {
        h = buildScratch();
        gitWrapper = path.join(h.scratch, "bin", "git");
        writeGitWrapper();
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    // A git wrapper that logs every call's arguments and the five GIT_*
    // variables it receives, and can fail `merge --ff-only` on demand: the
    // first `times` matching calls print `message` on stderr and exit 128.
    function writeGitWrapper(fail?: { message: string; times: number }): void {
        const failBlock = fail
            ? [
                `  n=$(cat "${h.scratch}/ff.count" 2>/dev/null || echo 0)`,
                "  n=$((n + 1))",
                `  echo "$n" > "${h.scratch}/ff.count"`,
                `  if [ "$n" -le ${fail.times} ]; then`,
                `    printf '%s\\n' ${JSON.stringify(fail.message)} >&2`,
                "    exit 128",
                "  fi",
                "  ;;",
            ].join("\n")
            : "  ;;";
        const script = `#!/bin/sh
printf '%s\\n' "$*" >> "${gitLogPath()}"
for v in GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_CONFIG_NOSYSTEM; do
  val=$(printenv "$v") || val=""
  printf '%s=%s\\n' "$v" "$val" >> "${gitEnvLogPath()}"
done
case " $* " in
  *" merge --ff-only "*)
${failBlock}
esac
exec "${realGit}" "$@"
`;
        fs.writeFileSync(gitWrapper, script);
        fs.chmodSync(gitWrapper, 0o755);
    }

    function flowEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            ...process.env,
            FAKE_GH_LOG: h.logPath,
            FAKE_GH_FIXTURE: h.fixturePath,
            FAKE_GH_ORIGIN: h.originPath,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${h.originPath}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/example/acme",
            ...extra,
        };
    }

    async function runFlow(
        opts: {
            pick?: number;
            cwd?: string;
            env?: Record<string, string>;
            signal?: AbortSignal;
            onSelect?: (options: string[], call: number) => string | undefined;
        } = {},
    ) {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn(async (_message: string, options: string[]) => {
            if (opts.onSelect) return opts.onSelect(options, select.mock.calls.length);
            if (opts.pick === undefined) return undefined;
            return options[opts.pick];
        });
        const result = await mod.runLandPr(
            { pr: h.prNumber },
            { cwd: opts.cwd ?? h.mainPath, gh: h.fakeGh, git: gitWrapper, env: flowEnv(opts.env) },
            { select, isHuman: true, appendEntry: () => {}, signal: opts.signal },
        );
        return { result, select };
    }

    function gitLog(): string[] {
        if (!fs.existsSync(gitLogPath())) return [];
        return fs.readFileSync(gitLogPath(), "utf8").split("\n").filter(Boolean);
    }

    function patchFixture(patch: (fx: Record<string, any>) => void): void {
        const fx = JSON.parse(fs.readFileSync(h.fixturePath, "utf8"));
        patch(fx);
        fs.writeFileSync(h.fixturePath, JSON.stringify(fx, null, 2));
    }

    function writeConfig(entry: unknown): void {
        fs.writeFileSync(h.configPath, JSON.stringify({ repos: { [h.mainPath]: entry } }));
    }

    // A sync script that prints one JSON object and (optionally) touches a marker.
    function syncScript(name: string, json: string, marker?: string): string {
        const p = path.join(h.scratch, "bin", name);
        fs.writeFileSync(p, `#!/bin/sh\ncat <<'JSONEOF'\n${json}\nJSONEOF\n${marker ? `touch "${marker}"\n` : ""}`);
        fs.chmodSync(p, 0o755);
        return p;
    }

    it("landingTimeouts: defaults, shortening overrides, and the fixed sync budget", async () => {
        const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
        const landingTimeouts = lib.landingTimeouts as
            | ((env: NodeJS.ProcessEnv) => { perCallMs: number; totalMs: number; syncMs: number })
            | undefined;
        expect(typeof landingTimeouts, "the module must export landingTimeouts").toBe("function");
        const fn = landingTimeouts as (env: NodeJS.ProcessEnv) => { perCallMs: number; totalMs: number; syncMs: number };
        const base = { PATH: "/usr/bin" };
        // The production defaults, pinned: a test-only override can only shorten them.
        expect(fn({ ...base })).toEqual({ perCallMs: 120_000, totalMs: 900_000, syncMs: 600_000 });
        expect(fn({ ...base, PI_LAND_PR_TIMEOUT_MS: "500" }).perCallMs).toBe(500);
        // Equal, above, not a number, empty: the default stays.
        for (const bad of ["120000", "99999999", "abc", ""]) {
            expect(fn({ ...base, PI_LAND_PR_TIMEOUT_MS: bad }).perCallMs, `PI_LAND_PR_TIMEOUT_MS=${bad}`).toBe(120_000);
        }
        expect(fn({ ...base, PI_LAND_PR_TOTAL_TIMEOUT_MS: "300" }).totalMs).toBe(300);
        for (const bad of ["900000", "99999999", "abc", ""]) {
            expect(fn({ ...base, PI_LAND_PR_TOTAL_TIMEOUT_MS: bad }).totalMs, `PI_LAND_PR_TOTAL_TIMEOUT_MS=${bad}`).toBe(900_000);
        }
        // The sync budget is fixed: no override touches it.
        expect(fn({ ...base, PI_LAND_PR_TIMEOUT_MS: "500", PI_LAND_PR_TOTAL_TIMEOUT_MS: "300" }).syncMs).toBe(600_000);
    }, 30_000);

    it("the total timeout aborts the call: the bound holds wherever the budget ends", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const afterMarker = path.join(h.scratch, "after.marker");
        const slowSync = path.join(h.scratch, "bin", "slowrun");
        // The marker is touched only after the sleep: it proves the sync finished.
        fs.writeFileSync(slowSync, `#!/bin/sh\nsleep 5\ntouch "${syncMarker}"\n`);
        fs.chmodSync(slowSync, 0o755);
        const after = syncScript("after", "{}", afterMarker);
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: slowSync, runWithDeletes: syncScript("rundel", lists), watch: ".pi" }, after: [after] });
        const started = Date.now();
        const { result } = await runFlow({ pick: 0, env: { PI_LAND_PR_TOTAL_TIMEOUT_MS: "300" } });
        const wall = Date.now() - started;
        expect(result.outcome).toBe("stopped");
        // The bound, not the step: the first step that is not done failed with
        // a timeout, and every step and cleanup item after it is not run.
        const firstNotDone = result.steps.findIndex((s: { status: string }) => s.status !== "done");
        expect(firstNotDone).toBeGreaterThanOrEqual(0);
        const failing = result.steps[firstNotDone] as { status: string; timedOut?: boolean };
        expect(failing.status).toBe("failed");
        expect(failing.timedOut).toBe(true);
        for (const s of result.steps.slice(firstNotDone + 1)) {
            expect((s as { status: string }).status).toBe("not run");
        }
        // The sync never finished and the after command and cleanup did not run.
        expect(fs.existsSync(syncMarker)).toBe(false);
        expect(fs.existsSync(afterMarker)).toBe(false);
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(wall).toBeLessThan(4_500);
    }, 30_000);

    it("a signal aborted before the call stops everything before the first process", async () => {
        const controller = new AbortController();
        controller.abort();
        const { result, select } = await runFlow({ pick: 0, signal: controller.signal });
        expect(result.outcome).toBe("stopped");
        // The text names the reason, so the skeleton's "not built yet" cannot
        // satisfy this case (the lead's deviation-9 convention).
        expect(result.text.toLowerCase()).toMatch(/abort|cancel|stop/);
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h)).toEqual([]);
        expect(gitLog()).toEqual([]);
        expect(result.steps.every((s: { status: string }) => s.status === "not run")).toBe(true);
    }, 30_000);

    it("a signal aborted while the dialog is open stops the run before the first mutating command", async () => {
        const controller = new AbortController();
        const { result, select } = await runFlow({
            onSelect: (options) => {
                controller.abort();
                return options[0];
            },
            signal: controller.signal,
        });
        expect(result.outcome).toBe("stopped");
        expect(select).toHaveBeenCalledTimes(1);
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        expect(result.steps.length).toBeGreaterThan(0);
        expect(result.steps.every((s: { status: string }) => s.status === "not run")).toBe(true);
    }, 30_000);

    it("an index lock on the fast-forward gets exactly one retry and the landing completes", async () => {
        writeGitWrapper({ message: `fatal: Unable to create '${h.scratch}/index.lock': File exists.`, times: 1 });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        // The merge ran, and the fast-forward ran twice: the locked attempt and the retry.
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(true);
        const ffEntries = gitLog().filter((l) => l.includes("merge --ff-only"));
        expect(ffEntries.length).toBe(2);
    }, 60_000);

    it("another fast-forward failure gets no retry: one attempt, the step fails, later steps not run", async () => {
        writeGitWrapper({ message: "fatal: bad object 1234567890", times: 99 });
        const { result } = await runFlow({ pick: 0 });
        const ffEntries = gitLog().filter((l) => l.includes("merge --ff-only"));
        expect(ffEntries.length).toBe(1);
        const ffStep = result.steps.find((s: { step: string }) => s.step.includes("fast-forward"));
        expect(ffStep?.status).toBe("failed");
        expect(result.steps.some((s: { status: string }) => s.status === "not run")).toBe(true);
        // The cleanup did not run: the worktree is still there.
        expect(fs.existsSync(h.worktreePath)).toBe(true);
    }, 60_000);

    it("the git children never see the session's GIT_* pointers and always get GIT_CONFIG_NOSYSTEM", async () => {
        const ghost = path.join(h.scratch, "ghost");
        const { result } = await runFlow({
            pick: 0,
            env: {
                GIT_DIR: path.join(ghost, "dir"),
                GIT_WORK_TREE: path.join(ghost, "work"),
                GIT_COMMON_DIR: path.join(ghost, "common"),
                GIT_INDEX_FILE: path.join(ghost, "index"),
            },
        });
        expect(result.outcome).toBe("landed");
        const envLog = fs.readFileSync(gitEnvLogPath(), "utf8").split("\n").filter(Boolean);
        expect(envLog.length).toBeGreaterThan(0);
        for (const line of envLog) {
            const eq = line.indexOf("=");
            const name = line.slice(0, eq);
            const value = line.slice(eq + 1);
            if (name === "GIT_CONFIG_NOSYSTEM") {
                expect(value, "every git child gets GIT_CONFIG_NOSYSTEM=1").toBe("1");
            } else {
                expect(value, `${name} must not reach a git child`).toBe("");
            }
        }
    }, 60_000);

    it("AC11a: a resumed run shows the pending commits and fast-forwards without merging", async () => {
        // origin/main holds the squash commit plus one more commit on top; the PR
        // is already merged, so the landing must show both pending commits and
        // fast-forward without running a merge.
        const seed = path.join(h.scratch, "seed");
        git(seed, "checkout", "-q", "-b", "extra-tmp", h.squashSha);
        fs.writeFileSync(path.join(seed, "f.txt"), "extra\n");
        git(seed, "add", "f.txt");
        git(seed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "extra");
        const extraSha = git(seed, "rev-parse", "HEAD");
        git(seed, "push", "-q", h.originPath, "extra-tmp:refs/heads/main");
        patchFixture((fx) => { fx.prView[0].state = "MERGED"; });
        const { result, select } = await runFlow({ pick: 0 });
        const message = select.mock.calls[0][0] as string;
        expect(message).toContain(h.squashSha);
        expect(message).toContain(extraSha);
        expect(result.outcome).toBe("landed");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(extraSha);
    }, 60_000);
});

// The lead's findings in the tool, each proven by one case: the changelog
// check, the real-path resolution, the fail-open status read, the bare branch
// name, the worktree-removal audit lines, the raw title in the attempt line,
// and the failed read during cleanup. The harness helpers are duplicated here
// so this block stays independent of the blocks above.
describe("land_pr flow: lead findings", () => {
    let h: Harness;
    let gitWrapper: string;
    const gitLogPath = () => path.join(h.scratch, "git.log");

    beforeEach(() => {
        h = buildScratch();
        gitWrapper = path.join(h.scratch, "bin", "git");
        writeGitWrapper();
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    interface WrapperFail {
        pattern: string;
        message: string;
        code?: number;
        min?: number;
        times?: number;
        cwdEquals?: string;
        requireMarker?: string;
    }

    // A git wrapper that logs every call's arguments and can fail a matching
    // call on demand. An optional `arm` touches a marker file when its pattern
    // matches, so a failure can be limited to what runs after an earlier step.
    function writeGitWrapper(opts: { arm?: { pattern: string; marker: string }; fails?: WrapperFail[] } = {}): void {
        const arm = opts.arm;
        const fails = opts.fails ?? [];
        const lines: string[] = [
            "#!/bin/sh",
            `printf '%s\\n' "$*" >> "${gitLogPath()}"`,
        ];
        if (arm) {
            lines.push(
                `case " $* " in`,
                `  *"${arm.pattern}"*) touch "${arm.marker}" ;;`,
                `esac`,
            );
        }
        fails.forEach((f, i) => {
            lines.push(
                `case " $* " in`,
                `  *"${f.pattern}"*)`,
                `    skip=0`,
                ...(f.cwdEquals ? [`    if [ "$(pwd)" != "${f.cwdEquals}" ]; then skip=1; fi`] : []),
                ...(f.requireMarker ? [`    if [ ! -f "${f.requireMarker}" ]; then skip=1; fi`] : []),
                `    if [ "$skip" = "0" ]; then`,
                `      n=$(cat "${h.scratch}/c${i}" 2>/dev/null || echo 0)`,
                "      n=$((n + 1))",
                `      echo "$n" > "${h.scratch}/c${i}"`,
                `      if [ "$n" -ge ${f.min ?? 1} ] && [ "$n" -le ${f.times ?? 99} ]; then`,
                `        printf '%s\\n' ${JSON.stringify(f.message)} >&2`,
                `        exit ${f.code ?? 128}`,
                "      fi",
                "    fi",
                "    ;;",
                `  esac`,
            );
        });
        lines.push(`exec "${realGit}" "$@"`, "");
        fs.writeFileSync(gitWrapper, lines.join("\n"));
        fs.chmodSync(gitWrapper, 0o755);
    }

    function flowEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            ...process.env,
            FAKE_GH_LOG: h.logPath,
            FAKE_GH_FIXTURE: h.fixturePath,
            FAKE_GH_ORIGIN: h.originPath,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${h.originPath}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/example/acme",
            ...extra,
        };
    }

    async function runFlow(opts: { pick?: number; cwd?: string } = {}) {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn(async (_message: string, options: string[]) => {
            if (opts.pick === undefined) return undefined;
            return options[opts.pick];
        });
        const result = await mod.runLandPr(
            { pr: h.prNumber },
            { cwd: opts.cwd ?? h.mainPath, gh: h.fakeGh, git: gitWrapper, env: flowEnv() },
            { select, isHuman: true, appendEntry: () => {} },
        );
        return { result, select };
    }

    function gitLog(): string[] {
        if (!fs.existsSync(gitLogPath())) return [];
        return fs.readFileSync(gitLogPath(), "utf8").split("\n").filter(Boolean);
    }

    function auditLines(): Array<Record<string, unknown>> {
        if (!fs.existsSync(h.auditPath)) return [];
        return fs.readFileSync(h.auditPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    }

    function patchFixture(patch: (fx: Record<string, any>) => void): void {
        const fx = JSON.parse(fs.readFileSync(h.fixturePath, "utf8"));
        patch(fx);
        fs.writeFileSync(h.fixturePath, JSON.stringify(fx, null, 2));
    }

    // The reason token must surface in the result: the text or a step's note.
    function surfaced(result: { text: string; steps: Array<{ note?: string }> }, token: string): boolean {
        return result.text.includes(token) || result.steps.some((s) => String(s.note ?? "").includes(token));
    }

    it("finding 1: a changelog line for another PR number does not count", async () => {
        // The head changelog holds a line for #70 but none for #7.
        fs.writeFileSync(path.join(h.worktreePath, "CHANGELOG.md"), `# Changelog\n\n## 2026-12-18\n\n- #70 \u2014 Other. Done\n`);
        git(h.worktreePath, "add", "CHANGELOG.md");
        git(h.worktreePath, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "wrong line");
        const sha = git(h.worktreePath, "rev-parse", "HEAD");
        patchFixture((fx) => { fx.prView[0].headRefOid = sha; });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("changelog:line");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("finding 2: a session folder reached through a symlink skips the worktree item", async () => {
        const link = path.join(h.scratch, "session-link");
        fs.symlinkSync(h.worktreePath, link);
        const { result } = await runFlow({ pick: 0, cwd: link });
        // The worktree is the session folder once resolved: it stays, and no
        // removal ran.
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(gitLog().some((l) => l.includes("worktree") && l.includes("remove"))).toBe(false);
        expect(surfaced(result, "session-folder")).toBe(true);
    }, 60_000);

    it("finding 2: the session folder spelled as os.tmpdir() spells it skips the worktree item", async () => {
        // On macOS os.tmpdir() spells /var/... while the real path is
        // /private/var/...; when the two spellings are equal the case cannot
        // differ and is skipped.
        const tmpReal = fs.realpathSync.native(os.tmpdir());
        if (tmpReal === os.tmpdir()) return;
        if (!h.worktreePath.startsWith(tmpReal)) return;
        // The session folder is the PR's worktree, spelled the way os.tmpdir()
        // spells it while git reports the real spelling.
        const spelled = os.tmpdir() + h.worktreePath.slice(tmpReal.length);
        if (spelled === h.worktreePath) return;
        const { result } = await runFlow({ pick: 0, cwd: spelled });
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(gitLog().some((l) => l.includes("worktree") && l.includes("remove"))).toBe(false);
        expect(surfaced(result, "session-folder")).toBe(true);
    }, 60_000);

    it("finding 3: an unreadable worktree status is not clean", async () => {
        // The status read inside the PR's worktree fails once the merge ran: the
        // worktree item must be skipped, never removed.
        const marker = path.join(h.scratch, "merged.marker");
        writeGitWrapper({
            arm: { pattern: "merge --ff-only", marker },
            fails: [{ pattern: "status --porcelain", message: "fatal: simulated status failure", cwdEquals: h.worktreePath, requireMarker: marker }],
        });
        const { result } = await runFlow({ pick: 0 });
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(gitLog().some((l) => l.includes("worktree") && l.includes("remove"))).toBe(false);
        expect(surfaced(result, "not-clean") || surfaced(result, "status-unreadable")).toBe(true);
    }, 60_000);

    it("finding 4: the local branch is deleted by its full ref", async () => {
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const log = gitLog();
        // The deletion passes the ref as refs/heads/<name>; git's branch -D does
        // not accept the full ref, so the ref deletion is the command.
        expect(log.some((l) => l.includes("update-ref -d refs/heads/handsoff/pr-7"))).toBe(true);
        expect(log.some((l) => /branch -D handsoff\/pr-7/.test(l))).toBe(false);
    }, 60_000);

    it("finding 5: the worktree removal has an audit line before and after", async () => {
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const lines = auditLines();
        const attemptIdx = lines.findIndex((l) => l.phase === "attempt");
        expect(attemptIdx).toBeGreaterThanOrEqual(0);
        const wtLines = lines.filter((l) => String(l.command ?? "").includes("worktree remove"));
        expect(wtLines.length).toBeGreaterThanOrEqual(2);
        const [before, after] = wtLines;
        expect(before.decision).toBe("land");
        expect(String(before.command)).toContain("worktree remove");
        expect(String(before.command)).toContain(h.worktreePath);
        expect(before.cwd).toBeTruthy();
        expect(after.exitCode).toBe(0);
        // Both lines sit after the attempt line, before before after.
        expect(lines.indexOf(before)).toBeGreaterThan(attemptIdx);
        expect(lines.indexOf(after)).toBeGreaterThan(lines.indexOf(before));
    }, 60_000);

    it("finding 6: the attempt line's reason is the sanitized title", async () => {
        const { TITLE_MAX_CHARS } = await import("../.pi/extensions/lib/land-pr.ts");
        const nasty = `Bad\u0000title\n${PR_TITLE}\u001b[31m${"x".repeat(200)}`;
        patchFixture((fx) => { fx.prView[0].title = nasty; });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        const attempt = auditLines().find((l) => l.phase === "attempt");
        const reason = String(attempt?.reason ?? "");
        expect(reason.length).toBeGreaterThan(0);
        expect(reason.length).toBeLessThanOrEqual(TITLE_MAX_CHARS);
        expect(/[\u0000-\u001f\u007f-\u009f]/.test(reason)).toBe(false);
    }, 60_000);

    it("finding 7: a failed worktree list during cleanup stops the run", async () => {
        // The first worktree list (read phase) passes; the one during cleanup
        // (after the merge) fails.
        const marker = path.join(h.scratch, "merged.marker");
        writeGitWrapper({
            arm: { pattern: "merge --ff-only", marker },
            fails: [{ pattern: "worktree list --porcelain", message: "fatal: simulated worktree list failure", requireMarker: marker }],
        });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("worktree list");
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(result.steps.some((s: { step: string; status: string }) => s.step.includes("cleanup") && s.status === "not run")).toBe(true);
    }, 60_000);
});

// The adversarial pass's accepted findings, each proven by one case: a sync
// list with a non-string entry, core.fsmonitor, absolute and climbing PR file
// paths, the sync mismatch note, and the declined audit write. The harness
// helpers are duplicated here so this block stays independent.
describe("land_pr flow: adversarial findings", () => {
    let h: Harness;
    let gitWrapper: string;
    const gitLogPath = () => path.join(h.scratch, "git.log");

    beforeEach(() => {
        h = buildScratch();
        gitWrapper = path.join(h.scratch, "bin", "git");
        fs.writeFileSync(gitWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLogPath()}"\nexec "${realGit}" "$@"\n`);
        fs.chmodSync(gitWrapper, 0o755);
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    function flowEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            ...process.env,
            FAKE_GH_LOG: h.logPath,
            FAKE_GH_FIXTURE: h.fixturePath,
            FAKE_GH_ORIGIN: h.originPath,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${h.originPath}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/example/acme",
            ...extra,
        };
    }

    async function runFlow(
        opts: { pick?: number; cwd?: string; env?: Record<string, string>; onSelect?: (options: string[], call: number) => string | undefined } = {},
    ) {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn(async (_message: string, options: string[]) => {
            if (opts.onSelect) return opts.onSelect(options, select.mock.calls.length);
            if (opts.pick === undefined) return undefined;
            return options[opts.pick];
        });
        const result = await mod.runLandPr(
            { pr: h.prNumber },
            { cwd: opts.cwd ?? h.mainPath, gh: h.fakeGh, git: gitWrapper, env: flowEnv(opts.env) },
            { select, isHuman: true, appendEntry: () => {} },
        );
        return { result, select };
    }

    function gitLog(): string[] {
        if (!fs.existsSync(gitLogPath())) return [];
        return fs.readFileSync(gitLogPath(), "utf8").split("\n").filter(Boolean);
    }

    function patchFixture(patch: (fx: Record<string, any>) => void): void {
        const fx = JSON.parse(fs.readFileSync(h.fixturePath, "utf8"));
        patch(fx);
        fs.writeFileSync(h.fixturePath, JSON.stringify(fx, null, 2));
    }

    function writeConfig(entry: unknown): void {
        fs.writeFileSync(h.configPath, JSON.stringify({ repos: { [h.mainPath]: entry } }));
    }

    // A sync script that prints one JSON object and (optionally) touches a marker.
    function syncScript(name: string, json: string, marker?: string): string {
        const p = path.join(h.scratch, "bin", name);
        fs.writeFileSync(p, `#!/bin/sh\ncat <<'JSONEOF'\n${json}\nJSONEOF\n${marker ? `touch "${marker}"\n` : ""}`);
        fs.chmodSync(p, 0o755);
        return p;
    }

    it("M1: a dry run list with a non-string entry stops before the dialog", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const bad = JSON.stringify({ updated: ["thing.json", 42], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const good = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryRun = syncScript("dry", bad);
        const run = syncScript("run", good, syncMarker);
        writeConfig({ sync: { dryRun, run, runWithDeletes: run, watch: ".pi" } });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain(dryRun);
        expect(select).not.toHaveBeenCalled();
        expect(fs.existsSync(syncMarker)).toBe(false);
    }, 30_000);

    it("M1: a real sync list with a non-string entry stops after the sync", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const syncMarker = path.join(h.scratch, "sync.marker");
        const good = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const bad = JSON.stringify({ updated: ["thing.json", 42], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const dryRun = syncScript("dry", good);
        const run = syncScript("run", bad, syncMarker);
        writeConfig({ sync: { dryRun, run, runWithDeletes: run, watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        // The sync ran (its marker exists) but its lists are unreadable, so the
        // tool stopped and the cleanup did not run.
        expect(fs.existsSync(syncMarker)).toBe(true);
        expect(fs.existsSync(h.worktreePath)).toBe(true);
    }, 60_000);

    it("L1: a local core.fsmonitor key is refused before any fetch or gh call", async () => {
        const marker = path.join(h.scratch, "fsmonitor.marker");
        const fsmonitorScript = path.join(h.scratch, "bin", "fsmonitor");
        fs.writeFileSync(fsmonitorScript, `#!/bin/sh\ntouch "${marker}"\n`);
        fs.chmodSync(fsmonitorScript, 0o755);
        git(h.mainPath, "config", "--local", "core.fsmonitor", fsmonitorScript);
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("refused");
        expect(result.text).toContain("core.fsmonitor");
        expect(result.text.trimEnd().endsWith("NEEDS_HUMAN")).toBe(true);
        expect(fs.existsSync(marker)).toBe(false);
        expect(logLines(h)).toEqual([]);
        // The refusal runs before any fetch: the git log holds only the reads.
        expect(gitLog().some((l) => l.includes("fetch"))).toBe(false);
    }, 30_000);

    it("L2: an absolute PR file path makes the answer unreadable", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: "/etc/passwd", changeType: "ADDED" }); });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("could not be read");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("L2: a PR file path that climbs with .. makes the answer unreadable", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/../../etc/passwd", changeType: "ADDED" }); });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("could not be read");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("L4: a sync mismatch names the differing file in the step's note", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: ".pi/thing.json", changeType: "ADDED" }); });
        const shown = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const real = JSON.stringify({ updated: ["thing.json", "extra.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        writeConfig({ sync: { dryRun: syncScript("dry", shown), run: syncScript("run", real), runWithDeletes: syncScript("rundel", real), watch: ".pi" } });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        const syncStep = result.steps.find((s: { step: string }) => s.step.includes("sync"));
        expect(syncStep?.status).toBe("failed");
        expect(String(syncStep?.note ?? "")).toContain("extra.json");
    }, 60_000);

    it("L5: a declined audit line that cannot be written is a stop", async () => {
        const { result } = await runFlow({
            onSelect: (options) => {
                // Replace the audit file with a folder so the declined line
                // cannot be written.
                fs.rmSync(h.auditPath, { force: true });
                fs.mkdirSync(h.auditPath, { recursive: true });
                return options[1];
            },
        });
        expect(result.outcome).toBe("stopped");
        expect(result.text.toLowerCase()).toContain("audit");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);
});

// The review's findings on the tool, each proven by one case: quoted status
// paths, the branch whose worktree lives on, a malformed file entry, a state
// change in the dialog window, and the host-code rule on a later call. The
// harness helpers are duplicated here so this block stays independent.
describe("land_pr flow: review findings", () => {
    let h: Harness;
    let gitWrapper: string;
    const gitLogPath = () => path.join(h.scratch, "git.log");

    beforeEach(() => {
        h = buildScratch();
        gitWrapper = path.join(h.scratch, "bin", "git");
        fs.writeFileSync(gitWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLogPath()}"\nexec "${realGit}" "$@"\n`);
        fs.chmodSync(gitWrapper, 0o755);
        vi.stubEnv("FAKE_GH_LOG", h.logPath);
        vi.stubEnv("FAKE_GH_FIXTURE", h.fixturePath);
        vi.stubEnv("FAKE_GH_ORIGIN", h.originPath);
        vi.stubEnv("PI_RUN_OUTSIDE_AUDIT", h.auditPath);
        vi.stubEnv("PI_LAND_PR_CONFIG", h.configPath);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(h.scratch, { recursive: true, force: true });
    });

    function flowEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            ...process.env,
            FAKE_GH_LOG: h.logPath,
            FAKE_GH_FIXTURE: h.fixturePath,
            FAKE_GH_ORIGIN: h.originPath,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${h.originPath}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/example/acme",
            ...extra,
        };
    }

    async function runFlow(opts: { pick?: number; cwd?: string; env?: Record<string, string> } = {}) {
        const mod = await import(LAND_PR_MODULE);
        const select = vi.fn(async (_message: string, options: string[]) => {
            if (opts.pick === undefined) return undefined;
            return options[opts.pick];
        });
        const result = await mod.runLandPr(
            { pr: h.prNumber },
            { cwd: opts.cwd ?? h.mainPath, gh: h.fakeGh, git: gitWrapper, env: flowEnv(opts.env) },
            { select, isHuman: true, appendEntry: () => {} },
        );
        return { result, select };
    }

    function patchFixture(patch: (fx: Record<string, any>) => void): void {
        const fx = JSON.parse(fs.readFileSync(h.fixturePath, "utf8"));
        patch(fx);
        fs.writeFileSync(h.fixturePath, JSON.stringify(fx, null, 2));
    }

    function writeConfig(entry: unknown): void {
        fs.writeFileSync(h.configPath, JSON.stringify({ repos: { [h.mainPath]: entry } }));
    }

    // A sync script that prints one JSON object and (optionally) touches a marker.
    function syncScript(name: string, json: string, marker?: string): string {
        const p = path.join(h.scratch, "bin", name);
        fs.writeFileSync(p, `#!/bin/sh\ncat <<'JSONEOF'\n${json}\nJSONEOF\n${marker ? `touch "${marker}"\n` : ""}`);
        fs.chmodSync(p, 0o755);
        return p;
    }

    const refExists = (cwd: string, ref: string): boolean => {
        try {
            execFileSync(realGit, ["-C", cwd, "rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
            return true;
        } catch {
            return false;
        }
    };

    it("F1: a dirty PR file whose path git quotes is caught (space)", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: "with space.md", changeType: "ADDED" }); });
        fs.writeFileSync(path.join(h.mainPath, "with space.md"), "x\n");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("with space.md");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("F1: a dirty PR file whose path git quotes is caught (non-ASCII)", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: "ä.md", changeType: "ADDED" }); });
        fs.writeFileSync(path.join(h.mainPath, "ä.md"), "x\n");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("ä.md");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("F1: a PR file that is new and sits untracked is caught", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: "fresh note.md", changeType: "ADDED" }); });
        fs.writeFileSync(path.join(h.mainPath, "fresh note.md"), "x\n");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("fresh note.md");
        expect(select).not.toHaveBeenCalled();
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("F1: a renamed dirty file gives both paths", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ path: "renamed.txt", changeType: "MODIFIED" }); });
        git(h.mainPath, "mv", "f.txt", "renamed.txt");
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("f.txt");
        expect(result.text).toContain("renamed.txt");
        expect(select).not.toHaveBeenCalled();
    }, 30_000);

    it("lead: a branch whose worktree still exists is not deleted", async () => {
        // Dirty the PR worktree without moving the branch tip: the worktree is
        // kept, the local branch is kept (skipped), the remote branch is deleted.
        fs.writeFileSync(path.join(h.worktreePath, "extra.txt"), "x\n");
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        expect(fs.existsSync(h.worktreePath)).toBe(true);
        expect(refExists(h.mainPath, "refs/heads/handsoff/pr-7")).toBe(true);
        expect(refExists(h.mainPath, "refs/remotes/origin/handsoff/pr-7")).toBe(false);
    }, 60_000);

    it("F2: a malformed file entry makes the answer unreadable", async () => {
        patchFixture((fx) => { fx.prView[0].files.push({ changeType: "ADDED" }); });
        const { result, select } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("could not be read");
        expect(select).not.toHaveBeenCalled();
    }, 30_000);

    it("F4: a state change in the dialog window is named", async () => {
        patchFixture((fx) => {
            fx.prView[0].state = "OPEN";
            fx.prView.push({ ...fx.prView[0], state: "MERGED" });
        });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("stopped");
        expect(result.text).toContain("OPEN");
        expect(result.text).toContain("MERGED");
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }, 30_000);

    it("AC6c: a host-code PR already merged runs no sync and no merge again", async () => {
        patchFixture((fx) => {
            fx.prView[0].files.push({ path: ".pi/extensions/x.ts", changeType: "ADDED" });
            fx.prView[0].state = "MERGED";
        });
        git(h.originPath, "update-ref", "refs/heads/main", h.squashSha);
        const syncMarker = path.join(h.scratch, "sync.marker");
        const afterMarker = path.join(h.scratch, "after.marker");
        const lists = JSON.stringify({ updated: ["thing.json"], deleted: [], directoriesRemoved: [], protectedChanges: [] });
        const after = syncScript("after", "{}", afterMarker);
        writeConfig({ sync: { dryRun: syncScript("dry", lists), run: syncScript("run", lists, syncMarker), runWithDeletes: syncScript("rundel", lists), watch: ".pi" }, after: [after] });
        const { result } = await runFlow({ pick: 0 });
        expect(result.outcome).toBe("landed");
        // No sync and no after-command ran (host code).
        expect(fs.existsSync(syncMarker)).toBe(false);
        expect(fs.existsSync(afterMarker)).toBe(false);
        // The merge is not run again.
        expect(logLines(h).some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
        // The remaining steps ran: the main checkout is on the squash commit.
        expect(git(h.mainPath, "rev-parse", "HEAD")).toBe(h.squashSha);
    }, 60_000);
});

// Tests for the shared host-run module (spec land_pr, Step 1). The module is
// read through its namespace with a cast, the pattern the reference suite uses:
// a missing export fails the single test that needs it with a clear assertion,
// not the whole file at import time. Later workers add their own describe
// blocks for the land_pr tool above this one.

type RunResult = {
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
    error?: string;
};

// The surface the GREEN step must provide. runArgv takes milliseconds;
// runOutside keeps its seconds parameter.
const outsideRun = outsideRunModule as unknown as {
    runArgv: (binary: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv) => Promise<RunResult>;
    runOutside: (command: string, cwd: string, timeoutSeconds: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv) => Promise<RunResult>;
    SECRET_ENV_PATTERNS?: string[];
    STREAM_TAIL_BYTES?: number;
};

const runArgv = () => {
    expect(typeof outsideRun.runArgv, "the module must export runArgv").toBe("function");
    return outsideRun.runArgv;
};
const runOutside = () => {
    expect(typeof outsideRun.runOutside, "the module must export runOutside").toBe("function");
    return outsideRun.runOutside;
};

// Scratch folder for this file's fixtures; every real spawn runs in it.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "land-pr-runargv-"));

afterAll(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
});

describe("runArgv", () => {
    it("passes an argument list to the binary with no shell", async () => {
        // Shell syntax in an argument must arrive as plain text: a shell would
        // execute the semicolon, expand $(...) and the backticks.
        const payload = ["semi;colon", "$(echo hi)", "`backtick`", "with space", "with\nnewline"];
        const script = "console.log(JSON.stringify(process.argv.slice(1)))";
        const run = await runArgv()(process.execPath, ["-e", script, ...payload], scratch, 10_000, undefined);
        expect(run.error).toBeUndefined();
        expect(run.exitCode).toBe(0);
        expect(JSON.parse(run.stdout)).toEqual(payload);
    }, 20_000);

    it("scrubs the environment: secret-named and sandbox variables are hidden, the marker is set", async () => {
        const patterns = outsideRun.SECRET_ENV_PATTERNS ?? [];
        expect(patterns.length, "the module must export the secret pattern list").toBeGreaterThan(0);
        // Build the secret-looking name from the module's own pattern list, so
        // the test follows the list instead of pinning one spelling.
        const tokenPattern = patterns.find((p) => p.toUpperCase().includes("TOKEN")) ?? patterns[0];
        const secretName = `LANDPR${tokenPattern.replaceAll("*", "")}`;
        const env: NodeJS.ProcessEnv = {
            [secretName]: "fixture-secret-value",
            SANDBOX_RUNTIME: "1",
            LANDPR_HARMLESS: "visible",
            PATH: process.env.PATH,
        };
        const script = "console.log(JSON.stringify(process.env))";
        const run = await runArgv()(process.execPath, ["-e", script], scratch, 10_000, undefined, env);
        expect(run.exitCode).toBe(0);
        const childEnv = JSON.parse(run.stdout) as Record<string, string>;
        expect(childEnv[secretName]).toBeUndefined();
        expect(childEnv.SANDBOX_RUNTIME).toBeUndefined();
        expect(childEnv.LANDPR_HARMLESS).toBe("visible");
        expect(childEnv[AGENT_SPAWNED_ENV]).toBe("1");
    }, 20_000);

    it("kills the whole process group on timeout and the grandchild dies too", async () => {
        // The grandchild joins the child's process group (no detached spawn),
        // so only a group kill removes it.
        const pidFile = path.join(scratch, "grandchild.pid");
        const script = [
            'const cp = require("node:child_process");',
            'const fs = require("node:fs");',
            "const gc = cp.spawn('sleep', ['30']);",
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
            "setTimeout(() => {}, 60000);",
        ].join("\n");
        const run = await runArgv()(process.execPath, ["-e", script], scratch, 2_000, undefined);
        expect(run.timedOut).toBe(true);
        expect(run.exitCode).toBeNull();
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        expect(Number.isInteger(pid)).toBe(true);
        // Bounded poll: at most 5 s for the grandchild to be gone.
        const deadline = Date.now() + 5_000;
        let gone = false;
        while (Date.now() < deadline) {
            try {
                process.kill(pid, 0);
            } catch {
                gone = true;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(gone, "the grandchild must be dead within 5 s").toBe(true);
    }, 15_000);

    it("an abort ends the run with exitCode null and timedOut false", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 300);
        const script = "setTimeout(() => {}, 60000)";
        const started = Date.now();
        const run = await runArgv()(process.execPath, ["-e", script], scratch, 60_000, controller.signal);
        expect(run.exitCode).toBeNull();
        expect(run.timedOut).toBe(false);
        expect(Date.now() - started).toBeLessThan(10_000);
    }, 15_000);

    it("keeps the tail of oversized output and marks it truncated", async () => {
        const tailCap = outsideRun.STREAM_TAIL_BYTES;
        expect(Number.isFinite(tailCap), "the module must export the tail cap in bytes").toBe(true);
        // The child prints more than the tail cap, then one last line: the
        // newest output must survive, so stdout ends with that line.
        const script = "const n = Number(process.argv[1]); process.stdout.write('x'.repeat(n + 1000) + '\\nLASTLINE\\n')";
        const run = await runArgv()(process.execPath, ["-e", script, String(tailCap)], scratch, 20_000, undefined);
        expect(run.truncated).toBe(true);
        expect(run.stdout.trimEnd().endsWith("LASTLINE")).toBe(true);
    }, 30_000);

    it("a missing binary resolves with an error and a null exit code", async () => {
        const missing = path.join(scratch, "definitely-not-a-binary");
        const run = await runArgv()(missing, [], scratch, 5_000, undefined);
        expect(run.error).toBeTruthy();
        expect(run.exitCode).toBeNull();
    }, 10_000);

    it("a child exit code propagates", async () => {
        const run = await runArgv()(process.execPath, ["-e", "process.exit(3)"], scratch, 10_000, undefined);
        expect(run.exitCode).toBe(3);
        expect(run.timedOut).toBe(false);
    }, 20_000);

    it("runOutside still runs a shell string from the same module", async () => {
        // runOutside keeps its seconds parameter; the argv helper takes ms.
        const run = await runOutside()("printf hi", scratch, 5, undefined);
        expect(run.stdout).toBe("hi");
        expect(run.exitCode).toBe(0);
    }, 10_000);
});