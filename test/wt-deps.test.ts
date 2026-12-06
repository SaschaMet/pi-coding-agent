import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    SCRIPT,
    addWorktree,
    cache,
    cacheEntries,
    env,
    installCalls,
    isLink,
    nm,
    out,
    root,
    run,
    setupWtDeps,
    sh,
    teardownWtDeps,
    wt,
} from "./helpers/wt-deps.ts";

describe("wt-deps", () => {
    beforeEach(() => {
        setupWtDeps();
    });

    afterEach(() => {
        teardownWtDeps();
    });

    describe("ensure mode", () => {
        it("installs once, moves node_modules into the cache and links it", () => {
            const r = run();
            expect(r.status).toBe(0);
            expect(installCalls()).toBe(1);
            expect(isLink()).toBe(true);
            expect(fs.realpathSync(nm())).toContain(fs.realpathSync(cache));
            expect(fs.readFileSync(path.join(nm(), "pkg", "index.js"), "utf8")).toBe("x\n");
        });

        it("reports no outside changes for a plain install", () => {
            expect(out(run())).not.toContain("outside node_modules");
        });

        it("links a second worktree without installing", () => {
            run();
            const wt2 = addWorktree("wt2");
            const r = run(wt2);
            expect(r.status).toBe(0);
            expect(installCalls()).toBe(1);
            expect(isLink(wt2)).toBe(true);
        });

        it("is a no-op on a second run", () => {
            run();
            const target = fs.readlinkSync(nm());
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(1);
            expect(fs.readlinkSync(nm())).toBe(target);
        });

        it("swaps the link and installs again when the lockfile changes", () => {
            run();
            const before = fs.readlinkSync(nm());
            fs.writeFileSync(path.join(wt, "package-lock.json"), "lock-v2");
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(2);
            expect(fs.readlinkSync(nm())).not.toBe(before);
            expect(fs.existsSync(path.join(before, "pkg", "index.js"))).toBe(true);
        });

        it("leaves a real node_modules directory alone", () => {
            fs.mkdirSync(path.join(nm(), "mine"), { recursive: true });
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(0);
            expect(isLink()).toBe(false);
        });

        it("leaves a link that does not point into the cache alone", () => {
            const mine = path.join(root, "mine");
            fs.mkdirSync(mine);
            fs.symlinkSync(mine, nm());
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(0);
            expect(fs.readlinkSync(nm())).toBe(mine);
        });

        it("does nothing without a package.json or a lockfile", () => {
            fs.rmSync(path.join(wt, "package-lock.json"));
            expect(run().status).toBe(0);
            fs.rmSync(path.join(wt, "package.json"));
            fs.writeFileSync(path.join(wt, "package-lock.json"), "x");
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(0);
        });

        it("makes cached package files read-only but keeps top-level dot dirs writable", () => {
            run();
            const real = fs.realpathSync(nm());
            expect(() => fs.writeFileSync(path.join(real, "pkg", "index.js"), "changed")).toThrow(/EACCES|EPERM/);
            fs.writeFileSync(path.join(real, ".bin", "tool"), "ok");
            fs.mkdirSync(path.join(real, ".vite"));
        });

        it("does nothing when WT_DEPS_DISABLE=1", () => {
            expect(run(wt, [], { WT_DEPS_DISABLE: "1" }).status).toBe(0);
            expect(installCalls()).toBe(0);
        });

        it("accepts the directory as an argument", () => {
            expect(sh("bash", [SCRIPT, wt], os.tmpdir(), env()).status).toBe(0);
            expect(isLink()).toBe(true);
        });
    });

    it("skips, never keying on an unknown node, when node is not on PATH", () => {
        const nodeless = path.join(root, "nodeless");
        fs.mkdirSync(nodeless);
        for (const tool of ["git", "shasum", "cut", "cat", "uname", "head", "grep", "sort", "tr", "ls", "mkdir", "sh", "dirname", "basename", "sed"]) {
            const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
            if (found) fs.symlinkSync(found, path.join(nodeless, tool));
        }
        const r = sh("/bin/bash", [SCRIPT], wt, {
            ...env({ WT_DEPS_NODE_DIRS: "" }),
            PATH: nodeless,
            HOME: path.join(root, "nohome"),
        });
        expect(r.status).toBe(0);
        expect(out(r)).toContain("node not found");
        expect(cacheEntries()).toHaveLength(0);
    });

});
