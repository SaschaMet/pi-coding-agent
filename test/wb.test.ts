import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const BIN = path.resolve(".pi/bin");
const WB = path.join(BIN, "wb");
const SCRIPTS = ["wb", "wb-cmux", "wb-none", "wb-wait"].map((name) => path.join(BIN, name));

// Fake cmux: logs argv (one line per call) and returns canned output; nothing sleeps.
const FAKE_CMUX = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
# Exact argv as JSON, so quoting bugs that "$*" would hide stay visible.
printf '%s\\0' "$@" | jq -cRs 'split("\\u0000")[:-1]' >> "$FAKE_LOG.argv"
case "$1" in
    identify) default='{"caller":{"workspace_ref":"workspace:1","surface_ref":"surface:1"}}'
              printf '%s\\n' "\${FAKE_IDENTIFY:-$default}" ;;
    new-split) printf '%s\\n' '{"surface_ref":"surface:9","pane_ref":"pane:9"}' ;;
    new-surface) printf '%s\\n' '{"surface_ref":"surface:10","pane_ref":"pane:10"}' ;;
    read-screen) printf '%s\\n' "\${FAKE_SCREEN:-}" ;;
    send|send-key|close-surface) printf '%s\\n' 'OK surface:42 workspace:7' ;;
    tree) printf '%s\\n' '{"windows":[]}' ;;
esac
exit 0
`;

let tmpDir = "";
let logFile = "";
let sigDir = "";

const BASE_UNSET = [
    "WB_BACKEND",
    "WB_WORKER",
    "WB_SIGNAL_DIR",
    "WB_WAIT_POLL_MS",
    "WB_WAIT_SCREEN_MS",
    "CMUX_SURFACE_ID",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "ORCA_PANE_KEY",
    "FAKE_SCREEN",
    "FAKE_IDENTIFY",
];

function run(
    args: string[],
    env: Record<string, string | undefined> = {},
    script = WB,
    timeout = 20_000,
) {
    const merged: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
        TMPDIR: tmpDir,
        FAKE_LOG: logFile,
        WB_SIGNAL_DIR: sigDir,
    };
    for (const key of BASE_UNSET) if (!(key in env) && key !== "WB_SIGNAL_DIR") delete merged[key];
    Object.assign(merged, env);
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    return spawnSync("bash", [script, ...args], {
        env: merged as NodeJS.ProcessEnv,
        encoding: "utf8",
        timeout,
    });
}

const CMUX = { WB_BACKEND: "cmux", CMUX_WORKSPACE_ID: "ws1", CMUX_SURFACE_ID: "surface:1" };
const FAST_WAIT = { ...CMUX, WB_WAIT_POLL_MS: "50", WB_WAIT_SCREEN_MS: "100" };

function allCalls(): string[] {
    return fs.existsSync(logFile)
        ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean)
        : [];
}

function argvCalls(verb: string): string[][] {
    const file = `${logFile}.argv`;
    if (!fs.existsSync(file)) return [];
    return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
        .filter((argv) => argv[0] === verb);
}

function calls(verb: string): string[] {
    return allCalls().filter((line) => line === verb || line.startsWith(`${verb} `));
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-"));
    logFile = path.join(tmpDir, "calls.log");
    sigDir = path.join(tmpDir, "signals");
    fs.writeFileSync(path.join(tmpDir, "cmux"), FAKE_CMUX, { mode: 0o755 });
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Binds a real unix socket; resolves null where the sandbox forbids listen (EPERM), so the case skips.
function listenSocket(sock: string): Promise<net.Server | null> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once("error", () => resolve(null));
        server.listen(sock, () => resolve(server));
    });
}

describe("scripts", () => {
    for (const script of SCRIPTS) {
        it(`bash -n passes for ${path.basename(script)}`, () => {
            const res = spawnSync("bash", ["-n", script], { encoding: "utf8" });
            expect(res.stderr).toBe("");
            expect(res.status).toBe(0);
        });
    }
});

describe("backend detection", () => {
    it("AC1: no workbench env → whoami exits 69 with 'no workbench'", () => {
        const res = run(["whoami"]);
        expect(res.status).toBe(69);
        expect(`${res.stdout}${res.stderr}`).toContain("no workbench");
    });

    it("WB_BACKEND=orca without wb-orca exits 69 (not implemented in step 2)", () => {
        expect(fs.existsSync(path.join(BIN, "wb-orca"))).toBe(false);
        const res = run(["whoami"], { WB_BACKEND: "orca" });
        expect(res.status).toBe(69);
    });

    it("WB_BACKEND=none overrides cmux env", () => {
        const res = run(["whoami"], { ...CMUX, WB_BACKEND: "none" });
        expect(res.status).toBe(69);
        expect(allCalls()).toHaveLength(0);
    });

    it("CMUX_SURFACE_ID plus a live CMUX_SOCKET_PATH socket → cmux", async (ctx) => {
        const sock = path.join(tmpDir, "c.sock");
        const server = await listenSocket(sock);
        if (!server) return ctx.skip();
        try {
            const res = run(["whoami"], {
                CMUX_SURFACE_ID: "surface:1",
                CMUX_WORKSPACE_ID: "ws1",
                CMUX_SOCKET_PATH: sock,
            });
            expect(res.status).toBe(0);
            expect(res.stdout).toContain("cmux");
            expect(calls("identify")).toHaveLength(1);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it("CMUX_SURFACE_ID with a missing socket file → none", () => {
        const res = run(["whoami"], {
            CMUX_SURFACE_ID: "surface:1",
            CMUX_WORKSPACE_ID: "ws1",
            CMUX_SOCKET_PATH: path.join(tmpDir, "absent.sock"),
        });
        expect(res.status).toBe(69);
        expect(allCalls()).toHaveLength(0);
    });

    it("CMUX_SOCKET_PATH without CMUX_SURFACE_ID → none", async (ctx) => {
        const sock = path.join(tmpDir, "d.sock");
        const server = await listenSocket(sock);
        if (!server) return ctx.skip();
        try {
            const res = run(["whoami"], { CMUX_SOCKET_PATH: sock });
            expect(res.status).toBe(69);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});

describe("none backend", () => {
    const verbs: string[][] = [
        ["whoami"],
        ["spawn", "--", "echo", "hi"],
        ["send", "surface:2", "hi"],
        ["key", "surface:2", "enter"],
        ["read", "surface:2"],
        ["close", "surface:2"],
        ["list"],
    ];
    for (const args of verbs) {
        it(`${args[0]} exits 69`, () => {
            const res = run(args);
            expect(res.status).toBe(69);
            expect(allCalls()).toHaveLength(0);
        });
    }
});

describe("cmux backend verbs", () => {
    it("whoami uses identify --json and prints backend and caller handle", () => {
        const res = run(["whoami"], CMUX);
        expect(res.status).toBe(0);
        expect(calls("identify")).toEqual(["identify --json"]);
        expect(res.stdout).toContain("cmux");
        expect(res.stdout).toContain("surface:1");
    });

    it("spawn splits right of the caller, types the worker command and Enter, prints one handle", () => {
        const res = run(["spawn", "--title", "T", "--", "pi", "-p", "go"], CMUX);
        expect(res.status).toBe(0);
        expect(res.stdout.trim().split("\n")).toEqual(["surface:9"]);
        expect(res.stdout).toBe("surface:9\n");
        const split = calls("new-split");
        expect(split).toHaveLength(1);
        expect(split[0]).toBe("new-split right --surface surface:1 --workspace ws1 --json");
        const typed = calls("send").filter((l) => l.includes("--surface surface:9"));
        expect(typed).toHaveLength(1);
        expect(typed[0]).toContain("WB_WORKER=1 CMUX_PI_HOOKS_DISABLED=1");
        expect(typed[0]).toContain("pi -p go");
        const lines = allCalls();
        const sendIdx = lines.indexOf(typed[0]);
        const enterIdx = lines.findIndex(
            (l, i) => i > sendIdx && l.startsWith("send-key") && l.includes("--surface surface:9") && l.endsWith("enter"),
        );
        expect(enterIdx).toBeGreaterThan(sendIdx);
    });

    it("spawn --lead starts the child without WB_WORKER=1", () => {
        const res = run(["spawn", "--lead", "--", "pi"], CMUX);
        expect(res.status).toBe(0);
        const typed = calls("send").filter((l) => l.includes("--surface surface:9"));
        expect(typed).toHaveLength(1);
        expect(typed[0]).not.toContain("WB_WORKER=1");
        expect(typed[0]).toContain("CMUX_PI_HOOKS_DISABLED=1");
        expect(typed[0]).toContain("pi");
    });

    it("send <h> <text> → cmux send --workspace --surface then the text", () => {
        const res = run(["send", "surface:4", "hello world"], CMUX);
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
        expect(calls("send")).toEqual(["send --workspace ws1 --surface surface:4 hello world"]);
    });

    it("key <h> enter and ctrl+c → cmux send-key", () => {
        const a = run(["key", "surface:4", "enter"], CMUX);
        const b = run(["key", "surface:4", "ctrl+c"], CMUX);
        expect([a.status, b.status]).toEqual([0, 0]);
        expect([a.stdout, b.stdout]).toEqual(["", ""]);
        expect(calls("send-key")).toEqual([
            "send-key --workspace ws1 --surface surface:4 enter",
            "send-key --workspace ws1 --surface surface:4 ctrl+c",
        ]);
    });

    it("read defaults to 40 lines and honors --lines", () => {
        const first = run(["read", "surface:4"], { ...CMUX, FAKE_SCREEN: "screen text" });
        expect(first.status).toBe(0);
        expect(first.stdout).toContain("screen text");
        expect(run(["read", "surface:4", "--lines", "7"], CMUX).status).toBe(0);
        expect(calls("read-screen")).toEqual([
            "read-screen --workspace ws1 --surface surface:4 --lines 40",
            "read-screen --workspace ws1 --surface surface:4 --lines 7",
        ]);
    });

    it("send passes text with quotes, $ and newline as one exact argument", () => {
        const text = `it's "quoted" $HOME\nsecond line`;
        const res = run(["send", "surface:4", text], CMUX);
        expect(res.status).toBe(0);
        expect(argvCalls("send")).toEqual([["send", "--workspace", "ws1", "--surface", "surface:4", text]]);
    });

    it("spawn types a command line that bash parses back into the exact argv", () => {
        const args = ["printf", "%s|", "it's $HOME", "a b", 'say "hi"'];
        const res = run(["spawn", "--", ...args], CMUX);
        expect(res.status).toBe(0);
        const typed = argvCalls("send").find((argv) => argv.includes("surface:9"));
        expect(typed).toBeDefined();
        const cmdline = typed?.at(-1) ?? "";
        const replay = spawnSync("bash", ["-c", cmdline], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
        expect(replay.stdout).toBe("it's $HOME|a b|say \"hi\"|");
    });

    it("spawn without a caller surface opens a new tab and prints its handle", () => {
        const res = run(["spawn", "--", "bash"], { ...CMUX, CMUX_SURFACE_ID: undefined });
        expect(res.status).toBe(0);
        expect(res.stdout.trim().split("\n")).toEqual(["surface:10"]);
        expect(calls("new-split")).toEqual([]);
        expect(argvCalls("new-surface")).toEqual([["new-surface", "--workspace", "ws1", "--json"]]);
    });

    it("an unknown workspace (identify gives null) exits 69 before any pane call", () => {
        const env = {
            WB_BACKEND: "cmux",
            CMUX_SURFACE_ID: "surface:1",
            FAKE_IDENTIFY: '{"caller":{"workspace_ref":null,"surface_ref":"surface:1"}}',
        };
        for (const args of [["send", "surface:4", "hi"], ["key", "surface:4", "enter"], ["close", "surface:4"], ["spawn", "--", "bash"]]) {
            const res = run(args, env);
            expect(res.status, args.join(" ")).toBe(69);
        }
        expect([...calls("send"), ...calls("send-key"), ...calls("close-surface"), ...calls("new-split")]).toEqual([]);
    });

    it("close → close-surface", () => {
        const res = run(["close", "surface:4"], CMUX);
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
        expect(calls("close-surface")).toEqual(["close-surface --workspace ws1 --surface surface:4"]);
    });

    it("list → tree --all --json", () => {
        const res = run(["list"], CMUX);
        expect(res.status).toBe(0);
        expect(calls("tree")).toEqual(["tree --all --json"]);
        expect(res.stdout).toContain("windows");
    });

    describe("empty or missing target exits 64 and calls nothing", () => {
        const cases: string[][] = [
            ["send", "", "text"],
            ["send"],
            ["key", "", "enter"],
            ["key"],
            ["read", ""],
            ["read"],
            ["close", ""],
            ["close"],
        ];
        for (const args of cases) {
            it(JSON.stringify(args), () => {
                const res = run(args, CMUX);
                expect(res.status).toBe(64);
                expect(allCalls()).toHaveLength(0);
            });
        }
    });
});

describe("signal", () => {
    it("creates the token file in the WB_SIGNAL_DIR override", () => {
        const res = run(["signal", "T1"], CMUX);
        expect(res.status).toBe(0);
        expect(fs.existsSync(path.join(sigDir, "T1"))).toBe(true);
    });

    it("defaults to $TMPDIR/pi-reports/.signals", () => {
        const res = run(["signal", "T1"], { WB_SIGNAL_DIR: undefined, TMPDIR: tmpDir });
        expect(res.status).toBe(0);
        expect(fs.existsSync(path.join(tmpDir, "pi-reports", ".signals", "T1"))).toBe(true);
    });

    it("uses XDG_RUNTIME_DIR when TMPDIR is unset", () => {
        const xdg = path.join(tmpDir, "xdg");
        fs.mkdirSync(xdg);
        const res = run(["signal", "T1"], { WB_SIGNAL_DIR: undefined, TMPDIR: undefined, XDG_RUNTIME_DIR: xdg });
        expect(res.status).toBe(0);
        expect(fs.existsSync(path.join(xdg, "pi-reports", ".signals", "T1"))).toBe(true);
    });

    it("AC4: TMPDIR and XDG_RUNTIME_DIR unset and no override → exit 64", () => {
        const res = run(["signal", "T"], { WB_SIGNAL_DIR: undefined, TMPDIR: undefined, XDG_RUNTIME_DIR: undefined });
        expect(res.status).toBe(64);
        expect(fs.existsSync("/tmp/pi-reports/.signals/T")).toBe(false);
    });

    for (const bad of ["../x", "", "a/b", "a b", "x;y"]) {
        it(`rejects token ${JSON.stringify(bad)} with 64 and no file`, () => {
            const res = run(["signal", bad], CMUX);
            expect(res.status).toBe(64);
            const made = fs.existsSync(sigDir) ? fs.readdirSync(sigDir) : [];
            expect(made).toEqual([]);
            expect(fs.existsSync(path.join(tmpDir, "x"))).toBe(false);
        });
    }

    it("rejects a missing token with 64", () => {
        expect(run(["signal"], CMUX).status).toBe(64);
    });
});

describe("wait", () => {
    const WAIT = path.join(BIN, "wb-wait");

    it("AC4: signal file present → exit 0 fast and the file is deleted", () => {
        fs.mkdirSync(sigDir, { recursive: true });
        fs.writeFileSync(path.join(sigDir, "T1"), "");
        const started = Date.now();
        const res = run(["wait", "T1", "surface:4"], FAST_WAIT);
        expect(res.status).toBe(0);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(fs.existsSync(path.join(sigDir, "T1"))).toBe(false);
    });

    it("wb-wait works when called directly", () => {
        fs.mkdirSync(sigDir, { recursive: true });
        fs.writeFileSync(path.join(sigDir, "T1"), "");
        const res = run(["T1", "surface:4"], FAST_WAIT, WAIT);
        expect(res.status).toBe(0);
    });

    it("a signal that arrives later ends the wait with 0", () => {
        fs.mkdirSync(sigDir, { recursive: true });
        const res = spawnSync(
            "bash",
            [
                "-c",
                `(sleep 0.3; : > "${path.join(sigDir, "T9")}") & bash "${WB}" wait T9 surface:4`,
            ],
            {
                env: {
                    ...process.env,
                    PATH: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
                    TMPDIR: tmpDir,
                    FAKE_LOG: logFile,
                    WB_SIGNAL_DIR: sigDir,
                    WB_WAIT_POLL_MS: "50",
                    WB_WAIT_SCREEN_MS: "5000",
                    WB_BACKEND: "cmux",
                    CMUX_WORKSPACE_ID: "ws1",
                    CMUX_SURFACE_ID: "surface:1",
                    FAKE_SCREEN: "Working…",
                } as NodeJS.ProcessEnv,
                encoding: "utf8",
                timeout: 20_000,
            },
        );
        expect(res.status).toBe(0);
        expect(fs.existsSync(path.join(sigDir, "T9"))).toBe(false);
    });

    it("AC5: approval prompt → exit 2 and prints the prompt", () => {
        const res = run(["wait", "T2", "surface:4"], {
            ...FAST_WAIT,
            FAKE_SCREEN: "Allow write outside current directory?",
        });
        expect(res.status).toBe(2);
        expect(res.stdout).toContain("Allow write outside current directory?");
        expect(calls("read-screen")[0]).toContain("--surface surface:4");
    });

    for (const prompt of ["Do you want to proceed", "Trust project folder", "→ Yes"]) {
        it(`prompt pattern ${JSON.stringify(prompt)} → exit 2`, () => {
            const res = run(["wait", "T2", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: prompt });
            expect(res.status).toBe(2);
        });
    }

    it("NEEDS_UNSANDBOXED line at line start → exit 3", () => {
        const res = run(["wait", "T3", "surface:4"], {
            ...FAST_WAIT,
            FAKE_SCREEN: "  NEEDS_UNSANDBOXED: git push",
        });
        expect(res.status).toBe(3);
        expect(res.stdout).toContain("NEEDS_UNSANDBOXED: git push");
    });

    it("NEEDS_DOMAIN and 'bash blocked: sandbox unavailable' → exit 3", () => {
        expect(
            run(["wait", "T3", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: "NEEDS_DOMAIN: example.com" }).status,
        ).toBe(3);
        expect(
            run(["wait", "T3", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: "bash blocked: sandbox unavailable" }).status,
        ).toBe(3);
    });

    it("NEEDS_HUMAN → exit 3", () => {
        const res = run(["wait", "T3", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: "  NEEDS_HUMAN: docker exec — human-only on the server" });
        expect(res.status).toBe(3);
        expect(res.stdout).toContain("NEEDS_HUMAN");
    });

    it("'bash blocked: nono unavailable' (the nono sandbox's message) → exit 3", () => {
        const res = run(["wait", "T3", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: "  bash blocked: nono unavailable (nono not found)" });
        expect(res.status).toBe(3);
        expect(res.stdout).toContain("bash blocked: nono unavailable");
    });

    it("a sandbox phrase quoted mid-line is not a stop", () => {
        const res = run(["wait", "T3", "surface:4", "--timeout", "1"], {
            ...FAST_WAIT,
            FAKE_SCREEN: "Working… see `NEEDS_UNSANDBOXED: ` in the docs",
        });
        expect(res.status).toBe(1);
    });

    it("AC6: no Working…/Thinking… for 4 screen reads → exit 4", () => {
        const res = run(["wait", "T4", "surface:4"], { ...FAST_WAIT, FAKE_SCREEN: "$ " });
        expect(res.status).toBe(4);
        expect(res.stdout).toContain("IDLE");
        expect(calls("read-screen").length).toBeGreaterThanOrEqual(4);
    });

    it("a Working… screen resets the idle count", () => {
        const res = run(["wait", "T4", "surface:4", "--timeout", "1"], { ...FAST_WAIT, FAKE_SCREEN: "Thinking…" });
        expect(res.status).toBe(1);
    });

    it("AC6: --timeout 1 with a busy screen → exit 1, never 0", () => {
        const res = run(["wait", "T5", "surface:4", "--timeout", "1"], { ...FAST_WAIT, FAKE_SCREEN: "Working…" });
        expect(res.status).toBe(1);
    });

    it("usage: missing args → 64", () => {
        expect(run(["wait"], FAST_WAIT).status).toBe(64);
        expect(run(["wait", "T1"], FAST_WAIT).status).toBe(64);
        expect(run(["wait", "T1", ""], FAST_WAIT).status).toBe(64);
    });

    it("usage: bad token → 64", () => {
        expect(run(["wait", "../x", "surface:4"], FAST_WAIT).status).toBe(64);
        expect(run(["wait", "", "surface:4"], FAST_WAIT).status).toBe(64);
    });
});
