import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import wtDepsExtension, { HOOK_TIMEOUT_MS, hookTimeoutMs } from "../.pi/extensions/wt-deps.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const INSTALL = path.join(process.cwd(), "scripts", "wt-deps-install.sh");

describe("wt-deps-install", () => {
    let root: string;
    const env = () => ({
        ...process.env,
        TMPDIR: path.join(root, "tmp"),
        WT_DEPS_BIN_DIR: path.join(root, "bin"),
        WT_DEPS_PI_EXT_DIR: path.join(root, "ext"),
        WT_DEPS_CLAUDE_SETTINGS: path.join(root, "settings.json"),
    });
    const run = (...args: string[]) => spawnSync("bash", [INSTALL, ...args], { encoding: "utf8", env: env() });
    const settings = () => JSON.parse(fs.readFileSync(path.join(root, "settings.json"), "utf8"));

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-deps-inst-"));
        fs.mkdirSync(path.join(root, "tmp"));
        fs.writeFileSync(
            path.join(root, "settings.json"),
            JSON.stringify({ model: "x", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other" }] }] } }),
        );
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it("installs the tool and the Pi extension, and leaves Claude settings alone by default", () => {
        const before = fs.readFileSync(path.join(root, "settings.json"), "utf8");
        expect(run().status).toBe(0);
        expect(fs.statSync(path.join(root, "bin", "wt-deps")).mode & 0o111).not.toBe(0);
        expect(fs.existsSync(path.join(root, "ext", "wt-deps.ts"))).toBe(true);
        expect(fs.readFileSync(path.join(root, "settings.json"), "utf8")).toBe(before);
    });

    it("--claude-hook adds one SessionStart entry, keeps others, backs up, and is idempotent", () => {
        expect(run("--claude-hook").status).toBe(0);
        expect(run("--claude-hook").status).toBe(0);
        const groups = settings().hooks.SessionStart;
        expect(groups).toHaveLength(2);
        expect(JSON.stringify(groups)).toContain('wt-deps\\" --hook');
        expect(JSON.stringify(groups)).toContain('"command":"other"');
        expect(settings().model).toBe("x");
        expect(fs.readdirSync(path.join(root, "tmp", "wt-deps-backup")).some((f) => f.startsWith("settings.json"))).toBe(true);
    });

    it("backs up a file it overwrites", () => {
        fs.mkdirSync(path.join(root, "bin"));
        fs.writeFileSync(path.join(root, "bin", "wt-deps"), "old");
        run();
        const files = fs.readdirSync(path.join(root, "tmp", "wt-deps-backup"));
        expect(files.some((f) => f.startsWith("wt-deps."))).toBe(true);
    });

    it("--dry-run changes nothing", () => {
        const r = run("--dry-run", "--claude-hook");
        expect(r.status).toBe(0);
        expect(fs.existsSync(path.join(root, "bin"))).toBe(false);
        expect(settings().hooks.SessionStart).toHaveLength(1);
    });

    it("--uninstall removes the files and only our hook", () => {
        run("--claude-hook");
        expect(run("--uninstall").status).toBe(0);
        expect(fs.existsSync(path.join(root, "bin", "wt-deps"))).toBe(false);
        expect(fs.existsSync(path.join(root, "ext", "wt-deps.ts"))).toBe(false);
        expect(JSON.stringify(settings().hooks.SessionStart)).not.toContain("wt-deps");
        expect(settings().hooks.SessionStart).toHaveLength(1);
    });
});

describe("wt-deps Pi extension", () => {
    let root: string;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-deps-ext-"));
    });
    afterEach(() => {
        delete process.env.WT_DEPS_BIN;
        delete process.env.WT_DEPS_DISABLE;
        delete process.env.WT_DEPS_HOOK_TIMEOUT_MS;
        fs.rmSync(root, { recursive: true, force: true });
    });

    const start = async (cwd = root) => {
        const pi = createFakePi();
        wtDepsExtension(asExtensionAPI(pi));
        await pi.handlers.get("session_start")![0]({}, { cwd });
        return pi;
    };
    const fakeBin = (script: string) => {
        const bin = path.join(root, "wt-deps");
        fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`);
        fs.chmodSync(bin, 0o755);
        process.env.WT_DEPS_BIN = bin;
    };

    it("runs the tool with --hook in the session cwd and passes its output to the agent", async () => {
        fakeBin('echo "args=$* cwd=$(pwd -P)"');
        const pi = await start();
        expect(pi.sentMessages).toHaveLength(1);
        expect(pi.sentMessages[0].message.content).toContain("args=--hook");
    });

    it("stays quiet when the tool prints nothing, is missing, or fails", async () => {
        fakeBin("exit 0");
        expect((await start()).sentMessages).toHaveLength(0);
        fakeBin("exit 3");
        expect((await start()).sentMessages).toHaveLength(0);
        process.env.WT_DEPS_BIN = path.join(root, "missing");
        expect((await start()).sentMessages).toHaveLength(0);
    });

    it("keeps the event loop free while the tool runs (no spawnSync)", async () => {
        fakeBin("sleep 0.5; echo done");
        const pi = createFakePi();
        wtDepsExtension(asExtensionAPI(pi));
        const pending = pi.handlers.get("session_start")![0]({}, { cwd: root });
        let ticked = false;
        setTimeout(() => {
            ticked = true;
        }, 50);
        // A blocking call would return only after the timer's due time, with the timer not yet run.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(ticked).toBe(true);
        expect(pi.sentMessages).toHaveLength(0);
        await pending;
        expect(pi.sentMessages).toHaveLength(1);
        expect(pi.sentMessages[0].message.content).toContain("done");
    });

    it("does not import or call spawnSync", () => {
        const source = fs.readFileSync(path.join(process.cwd(), ".pi", "extensions", "wt-deps.ts"), "utf8");
        expect(source).not.toMatch(/spawnSync|execSync|execFileSync/);
    });

    it("kills a tool that runs past the timeout and stays quiet", async () => {
        // The test-only knob shortens the real 20 s wait; the kill path is the same.
        process.env.WT_DEPS_HOOK_TIMEOUT_MS = "300";
        fakeBin("sleep 30");
        const started = Date.now();
        const pi = await start();
        expect(pi.sentMessages).toHaveLength(0);
        expect(Date.now() - started).toBeLessThan(5_000);
    }, 10_000);

    it("waits 20 s for the tool by default", () => {
        expect(HOOK_TIMEOUT_MS).toBe(20_000);
        delete process.env.WT_DEPS_HOOK_TIMEOUT_MS;
        expect(hookTimeoutMs()).toBe(20_000);
    });

    it("lets WT_DEPS_HOOK_TIMEOUT_MS only shorten the timeout", () => {
        process.env.WT_DEPS_HOOK_TIMEOUT_MS = "300";
        expect(hookTimeoutMs()).toBe(300);
        // Fail-safe: a longer, zero, negative or garbled value keeps the production default.
        for (const value of ["60000", "20001", "0", "-5", "abc", "1.5", "", " 300"]) {
            process.env.WT_DEPS_HOOK_TIMEOUT_MS = value;
            expect(hookTimeoutMs(), value).toBe(20_000);
        }
    });

    it("does nothing when WT_DEPS_DISABLE=1", async () => {
        fakeBin('echo hi');
        process.env.WT_DEPS_DISABLE = "1";
        expect((await start()).sentMessages).toHaveLength(0);
    });
});
