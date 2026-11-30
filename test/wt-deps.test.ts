import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(process.cwd(), "scripts", "wt-deps.sh");

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
    return spawnSync(cmd, args, { cwd, encoding: "utf8", env });
}

describe("wt-deps", () => {
    let root: string;
    let main: string;
    let wt: string;
    let cache: string;
    let bin: string;
    let calls: string;
    let fakeBody: string;

    const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        WT_DEPS_CACHE: cache,
        WT_DEPS_REPO: "demo",
        ...extra,
    });

    /** Fake package manager: logs the call, then runs `fakeBody` like a real install would. */
    function fakePm(name: string, body = "mkdir -p node_modules/pkg node_modules/.bin\necho x > node_modules/pkg/index.js") {
        fakeBody = body;
        const file = path.join(bin, name);
        fs.writeFileSync(file, `#!/bin/sh\necho "${name} $@" >> "${calls}"\n${body}\n`);
        fs.chmodSync(file, 0o755);
    }

    function addWorktree(name: string, lock = "package-lock.json", content = "lock-v1"): string {
        const dir = path.join(root, name);
        sh("git", ["worktree", "add", "-q", "--detach", dir], main);
        fs.writeFileSync(path.join(dir, lock), content);
        return dir;
    }

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-deps-")));
        main = path.join(root, "main");
        cache = path.join(root, "cache");
        bin = path.join(root, "bin");
        calls = path.join(root, "calls.log");
        fs.mkdirSync(main);
        fs.mkdirSync(bin);
        sh("git", ["init", "-q"], main);
        fs.writeFileSync(path.join(main, "package.json"), '{"name":"demo"}');
        fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
        sh("git", ["add", "."], main);
        sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], main);
        wt = addWorktree("wt");
        fakePm("npm");
    });

    afterEach(() => {
        spawnSync("chmod", ["-R", "u+w", root]);
        fs.rmSync(root, { recursive: true, force: true });
    });

    const run = (dir = wt, args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
        sh("bash", [SCRIPT, ...args], dir, env(extra));
    const out = (r: ReturnType<typeof run>) => (r.stdout ?? "") + (r.stderr ?? "");
    const installCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").length : 0);
    const nm = (dir = wt) => path.join(dir, "node_modules");
    const isLink = (dir = wt) => fs.existsSync(nm(dir)) && fs.lstatSync(nm(dir)).isSymbolicLink();
    const cacheEntries = () =>
        fs.existsSync(path.join(cache, "demo")) ? fs.readdirSync(path.join(cache, "demo")) : [];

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

    describe("package manager detection", () => {
        it.each([
            ["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"],
            ["bun.lock", "bun", "bun install --frozen-lockfile"],
            ["bun.lockb", "bun", "bun install --frozen-lockfile"],
            ["yarn.lock", "yarn", "yarn install --frozen-lockfile"],
        ])("%s runs %s", (lock, pm, expected) => {
            fakePm(pm);
            const dir = addWorktree(`wt-${lock}`, lock, "# yarn lockfile v1\nx");
            expect(run(dir).status).toBe(0);
            expect(fs.readFileSync(calls, "utf8").trim()).toBe(expected);
            expect(isLink(dir)).toBe(true);
        });

        it("keeps npm, pnpm and bun entries apart for the same bytes", () => {
            fakePm("pnpm");
            run();
            run(addWorktree("p", "pnpm-lock.yaml", "lock-v1"));
            expect(cacheEntries()).toHaveLength(2);
        });

        it("skips yarn berry lockfiles", () => {
            fakePm("yarn");
            const dir = addWorktree("berry", "yarn.lock", "__metadata:\n  version: 8");
            expect(run(dir).status).toBe(0);
            expect(installCalls()).toBe(0);
        });

        it("skips when two package managers have lockfiles", () => {
            fs.writeFileSync(path.join(wt, "pnpm-lock.yaml"), "x");
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(0);
            expect(isLink()).toBe(false);
        });

        it("WT_DEPS_INSTALL replaces the command", () => {
            fakePm("custom");
            run(wt, [], { WT_DEPS_INSTALL: "custom go" });
            expect(fs.readFileSync(calls, "utf8").trim()).toBe("custom go");
        });
    });

    describe("unsafe layouts are not shared", () => {
        const pkg = (dir: string, json: object) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(json));

        it.each([
            ["workspaces", { name: "x", workspaces: ["packages/*"] }],
            ["file: dependency", { name: "x", dependencies: { a: "file:../a" } }],
            ["link: dependency", { name: "x", dependencies: { a: "link:../a" } }],
            ["workspace: dependency", { name: "x", dependencies: { a: "workspace:*" } }],
        ])("%s: ensure mode installs normally, no cache", (_n, json) => {
            pkg(wt, json);
            expect(run().status).toBe(0);
            expect(installCalls()).toBe(1);
            expect(isLink()).toBe(false);
            expect(fs.existsSync(path.join(nm(), "pkg", "index.js"))).toBe(true);
            expect(cacheEntries()).toHaveLength(0);
        });

        it("pnpm-workspace.yaml and lerna.json count as workspaces", () => {
            fs.writeFileSync(path.join(wt, "pnpm-workspace.yaml"), "packages: []");
            run();
            expect(isLink()).toBe(false);
            fs.rmSync(nm(), { recursive: true });
            fs.rmSync(path.join(wt, "pnpm-workspace.yaml"));
            fs.writeFileSync(path.join(wt, "lerna.json"), "{}");
            run();
            expect(isLink()).toBe(false);
        });

        it("a node_modules link that leaves the tree stays local", () => {
            fs.mkdirSync(path.join(wt, "packages", "a"), { recursive: true });
            fakePm("npm", "mkdir -p node_modules/@s\nln -s ../../packages/a node_modules/@s/a");
            expect(run().status).toBe(0);
            expect(isLink()).toBe(false);
            expect(fs.lstatSync(path.join(nm(), "@s", "a")).isSymbolicLink()).toBe(true);
            expect(cacheEntries()).toHaveLength(0);
        });

        it("a link that stays inside the tree is fine", () => {
            fakePm("npm", "mkdir -p node_modules/a node_modules/.bin\nln -s ../a node_modules/.bin/a");
            run();
            expect(isLink()).toBe(true);
        });

        it("a shim that embeds the checkout path stays local", () => {
            fakePm("npm", 'mkdir -p node_modules/.bin\necho "NODE_PATH=$PWD/node_modules" > node_modules/.bin/tool');
            run();
            expect(isLink()).toBe(false);
            expect(cacheEntries()).toHaveLength(0);
        });

        it("an install that writes files outside node_modules is still shared, with a note", () => {
            fakePm("npm", "mkdir -p node_modules/pkg\necho gen > generated.txt");
            const r = run();
            expect(isLink()).toBe(true);
            expect(out(r)).toContain("generated.txt");
        });
    });

    describe("hook mode", () => {
        it("links from the cache in a linked worktree and says so on stdout", () => {
            run();
            const wt2 = addWorktree("wt2");
            const r = run(wt2, ["--hook"]);
            expect(r.status).toBe(0);
            expect(isLink(wt2)).toBe(true);
            expect(installCalls()).toBe(1);
            expect(r.stdout).toContain("linked node_modules");
        });

        it("never installs: on a miss it prints a hint and exits 0", () => {
            const r = run(wt, ["--hook"]);
            expect(r.status).toBe(0);
            expect(installCalls()).toBe(0);
            expect(isLink()).toBe(false);
            expect(r.stdout).toContain("Run `wt-deps`");
        });

        it("ignores a main checkout", () => {
            run();
            fs.writeFileSync(path.join(main, "package-lock.json"), "lock-v1");
            const r = run(main, ["--hook"]);
            expect(r.status).toBe(0);
            expect(r.stdout).toBe("");
            expect(fs.existsSync(nm(main))).toBe(false);
        });

        it("ignores a directory that is not a git repo and works from a subfolder", () => {
            const plain = path.join(root, "plain");
            fs.mkdirSync(plain);
            expect(run(plain, ["--hook"]).status).toBe(0);
            run();
            const wt2 = addWorktree("wt2");
            fs.mkdirSync(path.join(wt2, "src"));
            expect(run(path.join(wt2, "src"), ["--hook"]).status).toBe(0);
            expect(isLink(wt2)).toBe(true);
        });

        it("exits 0 even if the cache is unusable", () => {
            run();
            const wt2 = addWorktree("wt2");
            fs.writeFileSync(path.join(wt2, "node_modules"), "i am a file");
            expect(run(wt2, ["--hook"]).status).toBe(0);
        });

        it("is silent when node_modules is already there", () => {
            fs.mkdirSync(nm());
            const r = run(wt, ["--hook"]);
            expect(r.status).toBe(0);
            expect(r.stdout).toBe("");
        });
    });
});
