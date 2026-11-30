import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(process.cwd(), "scripts", "link-node-modules.sh");

describe("link-node-modules", () => {
    let root: string;
    let wt: string;
    let cache: string;
    let bin: string;
    let calls: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "link-nm-"));
        wt = path.join(root, "wt");
        cache = path.join(root, "cache");
        bin = path.join(root, "bin");
        calls = path.join(root, "calls.log");
        fs.mkdirSync(wt);
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(wt, "package-lock.json"), "lock-v1");
        // Fake npm: logs the call, writes a package like a real install would.
        const npm = path.join(bin, "npm");
        fs.writeFileSync(
            npm,
            `#!/bin/sh\necho "$@" >> "${calls}"\nmkdir -p node_modules/pkg node_modules/.bin\necho x > node_modules/pkg/index.js\n`,
        );
        fs.chmodSync(npm, 0o755);
    });

    afterEach(() => {
        spawnSync("chmod", ["-R", "u+w", root]);
        fs.rmSync(root, { recursive: true, force: true });
    });

    function run(): { code: number; out: string } {
        const result = spawnSync("bash", [SCRIPT], {
            cwd: wt,
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                WT_DEPS_CACHE: cache,
                WT_DEPS_REPO: "demo",
            },
        });
        return { code: result.status ?? 1, out: (result.stdout ?? "") + (result.stderr ?? "") };
    }

    const installCalls = (): number =>
        fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").length : 0;
    const nm = (): string => path.join(wt, "node_modules");
    const isLink = (): boolean => fs.lstatSync(nm()).isSymbolicLink();

    it("installs once on a cache miss and replaces node_modules with a link into the cache", () => {
        const result = run();

        expect(result.code).toBe(0);
        expect(installCalls()).toBe(1);
        expect(isLink()).toBe(true);
        expect(fs.realpathSync(nm())).toContain(fs.realpathSync(cache));
        expect(fs.readFileSync(path.join(nm(), "pkg", "index.js"), "utf8")).toBe("x\n");
    });

    it("links without installing when the cache has the lockfile hash", () => {
        run();
        const wt2 = path.join(root, "wt2");
        fs.mkdirSync(wt2);
        fs.writeFileSync(path.join(wt2, "package-lock.json"), "lock-v1");
        const result = spawnSync("bash", [SCRIPT], {
            cwd: wt2,
            encoding: "utf8",
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WT_DEPS_CACHE: cache, WT_DEPS_REPO: "demo" },
        });

        expect(result.status).toBe(0);
        expect(installCalls()).toBe(1);
        expect(fs.lstatSync(path.join(wt2, "node_modules")).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.join(wt2, "node_modules", "pkg", "index.js"))).toBe(true);
    });

    it("is a no-op on the second run", () => {
        run();
        const target = fs.readlinkSync(nm());

        const result = run();

        expect(result.code).toBe(0);
        expect(installCalls()).toBe(1);
        expect(fs.readlinkSync(nm())).toBe(target);
    });

    it("drops the old link and installs again when the lockfile changes", () => {
        run();
        const before = fs.readlinkSync(nm());
        fs.writeFileSync(path.join(wt, "package-lock.json"), "lock-v2");

        const result = run();

        expect(result.code).toBe(0);
        expect(installCalls()).toBe(2);
        expect(isLink()).toBe(true);
        expect(fs.readlinkSync(nm())).not.toBe(before);
        // The old cache entry is untouched for other worktrees.
        expect(fs.existsSync(path.join(before, "pkg", "index.js"))).toBe(true);
    });

    it("leaves a real node_modules directory alone", () => {
        fs.mkdirSync(path.join(nm(), "mine"), { recursive: true });

        const result = run();

        expect(result.code).toBe(0);
        expect(installCalls()).toBe(0);
        expect(isLink()).toBe(false);
        expect(fs.existsSync(path.join(nm(), "mine"))).toBe(true);
    });

    it("runs the install and makes no link when there is no lockfile", () => {
        fs.rmSync(path.join(wt, "package-lock.json"));

        const result = run();

        expect(result.code).toBe(0);
        expect(installCalls()).toBe(1);
        expect(isLink()).toBe(false);
    });

    it("makes cached package files read-only but keeps top-level dot dirs writable", () => {
        run();
        const real = fs.realpathSync(nm());

        expect(() => fs.writeFileSync(path.join(real, "pkg", "index.js"), "changed")).toThrow(/EACCES|EPERM/);
        fs.writeFileSync(path.join(real, ".bin", "tool"), "ok");
        fs.mkdirSync(path.join(real, ".vite"));
    });
});
