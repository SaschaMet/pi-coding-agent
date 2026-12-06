import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    addWorktree,
    cacheEntries,
    calls,
    fakePm,
    installCalls,
    isLink,
    main,
    nm,
    out,
    root,
    run,
    setupWtDeps,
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
