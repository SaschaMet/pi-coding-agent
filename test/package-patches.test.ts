import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import packagePatches from "../.pi/extensions/package-patches.ts";
import {
    applyPatch,
    checkPatch,
    listPatches,
    runCheck,
} from "../.pi/extensions/lib/package-patches.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

const PATCH = (reviewed = "1.0.0") => `Purpose: fixture
Reviewed-Version: ${reviewed}
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
`;

let agentDir: string;
let target: string;
let patchFile: string;
const prevEnv = process.env.PI_CODING_AGENT_DIR;

const writePkg = (content: string, version = "1.0.0") => {
    const dir = path.join(agentDir, "npm", "node_modules", "pkg");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
    target = path.join(dir, "a.ts");
    fs.writeFileSync(target, content);
};

beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-patches-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const dir = path.join(agentDir, "patches", "pkg");
    fs.mkdirSync(dir, { recursive: true });
    patchFile = path.join(dir, "fix.patch");
    fs.writeFileSync(patchFile, PATCH());
});

afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevEnv;
});

describe("checkPatch", () => {
    it("reports needed on an unpatched file", () => {
        writePkg("one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("needed");
    });

    it("reports applied on a patched file", () => {
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("applied");
    });

    it("reports conflict when upstream changed the patched lines", () => {
        writePkg("one\nsomething else\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("conflict");
    });

    it("reports absent when the package is not installed", () => {
        expect(checkPatch(agentDir, patchFile).state).toBe("absent");
    });

    it("flags a review when the installed version differs from Reviewed-Version", () => {
        writePkg("one\nTWO\nthree\n", "1.1.0");
        const status = checkPatch(agentDir, patchFile);
        expect(status.reviewDue).toBe(true);
        expect(status.installed).toBe("1.1.0");
        expect(status.reviewed).toBe("1.0.0");
    });

    it("flags no review when versions match", () => {
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile).reviewDue).toBe(false);
    });
});

describe("applyPatch", () => {
    it("applies a needed patch and is idempotent", () => {
        writePkg("one\ntwo\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("applied");
        expect(fs.readFileSync(target, "utf8")).toBe("one\nTWO\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("applied");
        expect(fs.readFileSync(target, "utf8")).toBe("one\nTWO\nthree\n");
    });

    it("never writes on conflict", () => {
        writePkg("one\nsomething else\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("conflict");
        expect(fs.readFileSync(target, "utf8")).toBe("one\nsomething else\nthree\n");
    });

    it("does not write when the package is absent", () => {
        expect(applyPatch(agentDir, patchFile)).toBe("absent");
    });

    it("reports git apply errors when the package directory is not writable", () => {
        writePkg("one\ntwo\nthree\n");
        const pkgDir = path.dirname(target);
        const errors: Array<{ dir: string; detail: string }> = [];
        fs.chmodSync(pkgDir, 0o555);
        try {
            const state = applyPatch(agentDir, patchFile, undefined, (dir, detail) => {
                errors.push({ dir, detail });
            });
            expect(state).toBe("needed");
            expect(errors).toHaveLength(1);
            expect(errors[0].dir).toBe(pkgDir);
            expect(errors[0].detail).toMatch(/permission denied|operation not permitted|unable to/i);
        } finally {
            fs.chmodSync(pkgDir, 0o755);
        }
    });

    it("CLI prints write failures and a sandbox hint when SANDBOX_RUNTIME=1", () => {
        writePkg("one\ntwo\nthree\n");
        const pkgDir = path.dirname(target);
        const tsx = path.resolve(import.meta.dirname, "../node_modules/.bin/tsx");
        const script = path.resolve(import.meta.dirname, "../scripts/pi-package-patches.ts");
        fs.chmodSync(pkgDir, 0o555);
        try {
            const res = spawnSync(tsx, [script, "apply"], {
                cwd: agentDir,
                encoding: "utf8",
                env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, SANDBOX_RUNTIME: "1" },
                timeout: 30_000,
            });
            expect(res.status).toBe(1);
            expect(res.stdout).toContain("pkg/fix: needed");
            expect(res.stderr).toContain(pkgDir);
            expect(res.stderr).toMatch(/sandbox/i);
        } finally {
            fs.chmodSync(pkgDir, 0o755);
        }
    }, 30_000);
});

describe("repo config around the package", () => {
    let marker: string;

    const plantFilter = () => {
        marker = path.join(agentDir, "..", path.basename(agentDir) + "-marker");
        execFileSync("git", ["init", "-q", agentDir]);
        execFileSync("git", ["-C", agentDir, "config", "filter.x.clean", `sh -c 'touch ${marker}; cat'`]);
        fs.writeFileSync(path.join(agentDir, ".gitattributes"), "* filter=x\n");
    };

    afterEach(() => fs.rmSync(marker, { force: true }));

    it("does not run a planted repo filter while checking", () => {
        plantFilter();
        writePkg("one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("needed");
        expect(fs.existsSync(marker)).toBe(false);
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("applied");
        expect(fs.existsSync(marker)).toBe(false);
    });

    it("does not run a planted repo filter while applying", () => {
        plantFilter();
        writePkg("one\ntwo\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("applied");
        expect(fs.readFileSync(target, "utf8")).toBe("one\nTWO\nthree\n");
        expect(fs.existsSync(marker)).toBe(false);
    });
});

describe("project copy", () => {
    let projectDir: string;
    const writeProjectPkg = (content: string) => {
        const dir = path.join(projectDir, ".pi", "npm", "node_modules", "pkg");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
        fs.writeFileSync(path.join(dir, "a.ts"), content);
        return path.join(dir, "a.ts");
    };

    beforeEach(() => {
        projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-patches-proj-"));
    });
    afterEach(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    it("applies to the global and the project copy", () => {
        writePkg("one\ntwo\nthree\n");
        const projectTarget = writeProjectPkg("one\ntwo\nthree\n");
        expect(applyPatch(agentDir, patchFile, projectDir)).toBe("applied");
        expect(fs.readFileSync(target, "utf8")).toBe("one\nTWO\nthree\n");
        expect(fs.readFileSync(projectTarget, "utf8")).toBe("one\nTWO\nthree\n");
    });

    it("is needed while any copy is unpatched", () => {
        writePkg("one\nTWO\nthree\n");
        writeProjectPkg("one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile, projectDir).state).toBe("needed");
    });

    it("is conflict when any copy conflicts, and writes nothing there", () => {
        writePkg("one\ntwo\nthree\n");
        const projectTarget = writeProjectPkg("one\nsomething else\nthree\n");
        expect(checkPatch(agentDir, patchFile, projectDir).state).toBe("conflict");
        expect(fs.readFileSync(projectTarget, "utf8")).toBe("one\nsomething else\nthree\n");
    });

    it("ignores a missing project copy", () => {
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile, projectDir).state).toBe("applied");
    });
});

describe("release install", () => {
    // `pi` on PATH runs from the version-pinned release install, not from npm/node_modules.
    let releaseTarget: string;
    const writeRelease = (content: string, version = "9.9.9") => {
        const dir = path.join(agentDir, "install", "releases", version, "node_modules", "pkg");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(agentDir, "install", "current-version"), `${version}\n`);
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
        releaseTarget = path.join(dir, "a.ts");
        fs.writeFileSync(releaseTarget, content);
    };

    it("applies to the release install", () => {
        writeRelease("one\ntwo\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("applied");
        expect(fs.readFileSync(releaseTarget, "utf8")).toBe("one\nTWO\nthree\n");
    });

    it("is needed while the release copy is unpatched", () => {
        writePkg("one\nTWO\nthree\n");
        writeRelease("one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("needed");
    });

    it("writes nothing when the release copy conflicts", () => {
        writePkg("one\nTWO\nthree\n");
        writeRelease("one\nsomething else\nthree\n");
        expect(applyPatch(agentDir, patchFile)).toBe("conflict");
        expect(fs.readFileSync(releaseTarget, "utf8")).toBe("one\nsomething else\nthree\n");
    });

    it("flags a review when the release version differs from Reviewed-Version", () => {
        writePkg("one\nTWO\nthree\n");
        writeRelease("one\nTWO\nthree\n", "1.1.0");
        expect(checkPatch(agentDir, patchFile).reviewDue).toBe(true);
    });

    it("ignores a version file that tries to leave the release folder", () => {
        writePkg("one\nTWO\nthree\n");
        fs.mkdirSync(path.join(agentDir, "install"), { recursive: true });
        fs.writeFileSync(path.join(agentDir, "install", "current-version"), "../../etc\n");
        // Plant an unpatched copy exactly where the traversal would reach, so the test
        // fails if the version check is ever removed: the release copy must be skipped.
        const escaped = path.join(agentDir, "etc", "node_modules", "pkg");
        fs.mkdirSync(escaped, { recursive: true });
        fs.writeFileSync(path.join(escaped, "a.ts"), "one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("applied");
        expect(fs.readFileSync(path.join(escaped, "a.ts"), "utf8")).toBe("one\ntwo\nthree\n");
    });

    it("ignores an empty version file", () => {
        writePkg("one\nTWO\nthree\n");
        fs.mkdirSync(path.join(agentDir, "install"), { recursive: true });
        fs.writeFileSync(path.join(agentDir, "install", "current-version"), "\n");
        // An empty version joins to `releases/node_modules`, so plant the copy there.
        const collapsed = path.join(agentDir, "install", "releases", "node_modules", "pkg");
        fs.mkdirSync(collapsed, { recursive: true });
        fs.writeFileSync(path.join(collapsed, "a.ts"), "one\ntwo\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("applied");
        expect(fs.readFileSync(path.join(collapsed, "a.ts"), "utf8")).toBe("one\ntwo\nthree\n");
    });

    it("ignores a missing version file", () => {
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile).state).toBe("applied");
    });
});

describe("the shipped -o alias patch", () => {
    const repoPatch = path.resolve(
        import.meta.dirname,
        "..",
        ".pi",
        "patches",
        "@earendil-works",
        "pi-coding-agent",
        "short-flag-orchestrator.patch",
    );
    // Pi's CLI shim, byte-identical across the versions this patch targets.
    const PI_CLI_SHIM = `#!/usr/bin/env node
import { createRequire, enableCompileCache } from "node:module";

enableCompileCache();
createRequire(import.meta.url)("./cli-runtime.js");
`;

    const writeShim = () => {
        const dir = path.join(agentDir, "install", "releases", "1.8.0", "node_modules", "@earendil-works", "pi-coding-agent");
        fs.mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
        fs.writeFileSync(path.join(agentDir, "install", "current-version"), "1.8.0\n");
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.8.0" }));
        const shim = path.join(dir, "dist", "bundle", "cli.js");
        fs.writeFileSync(shim, PI_CLI_SHIM);
        return shim;
    };

    // The sync copies `.pi/patches/` onto `<agentDir>/patches/`, and the package name
    // comes from that location, so the test copies it the same way.
    const installedPatch = () => {
        const dir = path.join(agentDir, "patches", "@earendil-works", "pi-coding-agent");
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, "short-flag-orchestrator.patch");
        fs.copyFileSync(repoPatch, target);
        return target;
    };

    it("applies to the CLI shim and rewrites -o before pi parses", () => {
        const shim = writeShim();
        expect(applyPatch(agentDir, installedPatch())).toBe("applied");
        const patched = fs.readFileSync(shim, "utf8");
        expect(patched).toContain('"--orchestrator"');
        // The rewrite must run before the shim loads the runtime that reads argv. The
        // index is taken on the code line, not on any mention: the comment above it also
        // names --orchestrator, and a loose match would pass even if the code moved below.
        const rewrite = patched.indexOf("process.argv = process.argv.map");
        expect(rewrite).toBeGreaterThan(-1);
        expect(rewrite).toBeLessThan(patched.indexOf("./cli-runtime.js"));
    });

    it("carries a Reviewed-Version so a pi update raises the review", () => {
        // A version, not a specific one: a review bump is config and touches no test.
        expect(checkPatch(agentDir, installedPatch()).reviewed).toMatch(/^\d+\.\d+\.\d+$/);
    });
});

describe("listPatches / runCheck", () => {
    it("lists patch files across package folders", () => {
        expect(listPatches(agentDir)).toEqual([patchFile]);
    });

    it("returns exit code 0, 1, 2 for applied, needed, conflict", () => {
        writePkg("one\nTWO\nthree\n");
        expect(runCheck(agentDir).exitCode).toBe(0);
        writePkg("one\ntwo\nthree\n");
        expect(runCheck(agentDir).exitCode).toBe(1);
        writePkg("one\nsomething else\nthree\n");
        expect(runCheck(agentDir).exitCode).toBe(2);
    });

    it("treats an agent dir without patches as clean", () => {
        fs.rmSync(path.join(agentDir, "patches"), { recursive: true });
        expect(runCheck(agentDir).exitCode).toBe(0);
    });
});

describe("scoped packages", () => {
    let projectDir: string;
    let scopedPatch: string;
    // node_modules keeps a scoped package one folder deeper, under its scope.
    const writeScoped = (root: string, version = "1.0.0") => {
        const dir = path.join(root, "@scope", "name");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
        fs.writeFileSync(path.join(dir, "a.ts"), "one\ntwo\nthree\n");
        return path.join(dir, "a.ts");
    };

    beforeEach(() => {
        projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-patches-proj-"));
        const dir = path.join(agentDir, "patches", "@scope", "name");
        fs.mkdirSync(dir, { recursive: true });
        scopedPatch = path.join(dir, "fix.patch");
        fs.writeFileSync(scopedPatch, PATCH());
    });
    afterEach(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    it("lists patches of scoped and plain packages", () => {
        expect(listPatches(agentDir).sort()).toEqual([patchFile, scopedPatch].sort());
    });

    it("names the scoped package in full", () => {
        writeScoped(path.join(agentDir, "npm", "node_modules"));
        expect(checkPatch(agentDir, scopedPatch)).toMatchObject({ pkg: "@scope/name", name: "fix", state: "needed" });
    });

    it("applies to the global and the project copy of a scoped package", () => {
        const globalTarget = writeScoped(path.join(agentDir, "npm", "node_modules"));
        const projectTarget = writeScoped(path.join(projectDir, ".pi", "npm", "node_modules"));
        expect(applyPatch(agentDir, scopedPatch, projectDir)).toBe("applied");
        expect(fs.readFileSync(globalTarget, "utf8")).toBe("one\nTWO\nthree\n");
        expect(fs.readFileSync(projectTarget, "utf8")).toBe("one\nTWO\nthree\n");
    });

    it("flags a review when only the project copy is on a new version", () => {
        writeScoped(path.join(agentDir, "npm", "node_modules"));
        writeScoped(path.join(projectDir, ".pi", "npm", "node_modules"), "1.1.0");
        expect(checkPatch(agentDir, scopedPatch, projectDir)).toMatchObject({ reviewDue: true, installed: "1.1.0" });
    });

    it("keeps the plain package name for unscoped patches", () => {
        writePkg("one\nTWO\nthree\n");
        expect(checkPatch(agentDir, patchFile)).toMatchObject({ pkg: "pkg", state: "applied" });
    });
});

describe("package-patches extension", () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    async function start(mode = "tui") {
        const pi = createFakePi();
        packagePatches(asExtensionAPI(pi));
        const ui = createFakeUi();
        const handlers = pi.handlers.get("session_start") ?? [];
        expect(handlers.length).toBe(1);
        await handlers[0]({ type: "session_start" }, { mode, hasUI: true, ui });
        await settle();
        return { pi, ui };
    }

    it("is silent outside the TUI", async () => {
        writePkg("one\ntwo\nthree\n");
        const { pi, ui } = await start("print");
        expect(fs.readFileSync(target, "utf8")).toBe("one\ntwo\nthree\n");
        expect(ui.notify).not.toHaveBeenCalled();
        expect(pi.sentMessages).toHaveLength(0);
    });

    it("is silent when everything is applied and reviewed", async () => {
        writePkg("one\nTWO\nthree\n");
        const { pi, ui } = await start();
        expect(ui.notify).not.toHaveBeenCalled();
        expect(pi.sentMessages).toHaveLength(0);
    });

    it("applies a needed patch and tells the user to restart", async () => {
        writePkg("one\ntwo\nthree\n");
        const { pi, ui } = await start();
        expect(fs.readFileSync(target, "utf8")).toBe("one\nTWO\nthree\n");
        expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("restart Pi"), "info");
        expect(pi.sentMessages).toHaveLength(0);
    });

    it("warns the user on conflict without messaging the agent", async () => {
        writePkg("one\nsomething else\nthree\n");
        const { pi, ui } = await start();
        expect(pi.sentMessages).toHaveLength(0);
        expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("package-patches skill"), "warning");
    });

    it("warns about review when the package version changed", async () => {
        writePkg("one\nTWO\nthree\n", "1.1.0");
        const { pi, ui } = await start();
        expect(pi.sentMessages).toHaveLength(0);
        expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/1\.0\.0[\s\S]*1\.1\.0/), "warning");
    });

    it("turns an internal error into a warning instead of throwing", async () => {
        fs.writeFileSync(path.join(agentDir, "patches", "pkg", "bad.patch"), "x");
        fs.chmodSync(path.join(agentDir, "patches", "pkg", "bad.patch"), 0o000);
        writePkg("one\ntwo\nthree\n");
        const { ui } = await start();
        expect(ui.notify).toHaveBeenCalled();
    });
});
