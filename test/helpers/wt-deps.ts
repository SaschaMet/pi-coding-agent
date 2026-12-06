import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCRIPT = path.join(process.cwd(), "scripts", "wt-deps.sh");

export function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
    return spawnSync(cmd, args, { cwd, encoding: "utf8", env });
}

// Mutable per-file state: vitest isolates test files, so each importer gets its own copy of
// this module, and setupWtDeps (every file's beforeEach) is the only writer.
export let root: string;
export let main: string;
export let wt: string;
export let cache: string;
export let bin: string;
export let calls: string;
let fakeBody: string;

export const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    WT_DEPS_CACHE: cache,
    WT_DEPS_REPO: "demo",
    ...extra,
});

/** Fake package manager: logs the call, then runs `fakeBody` like a real install would. */
export function fakePm(name: string, body = "mkdir -p node_modules/pkg node_modules/.bin\necho x > node_modules/pkg/index.js") {
    fakeBody = body;
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\necho "${name} $@" >> "${calls}"\n${body}\n`);
    fs.chmodSync(file, 0o755);
}

export function addWorktree(name: string, lock = "package-lock.json", content = "lock-v1"): string {
    const dir = path.join(root, name);
    sh("git", ["worktree", "add", "-q", "--detach", dir], main);
    fs.writeFileSync(path.join(dir, lock), content);
    return dir;
}

export function setupWtDeps(): void {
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
}

export function teardownWtDeps(): void {
    spawnSync("chmod", ["-R", "u+w", root]);
    fs.rmSync(root, { recursive: true, force: true });
}

export const run = (dir = wt, args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
    sh("bash", [SCRIPT, ...args], dir, env(extra));
export const out = (r: ReturnType<typeof run>) => (r.stdout ?? "") + (r.stderr ?? "");
export const installCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").length : 0);
export const nm = (dir = wt) => path.join(dir, "node_modules");
export const isLink = (dir = wt) => fs.existsSync(nm(dir)) && fs.lstatSync(nm(dir)).isSymbolicLink();
export const cacheEntries = () =>
    fs.existsSync(path.join(cache, "demo")) ? fs.readdirSync(path.join(cache, "demo")) : [];
