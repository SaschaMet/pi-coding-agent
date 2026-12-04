import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = fs.realpathSync(path.resolve(import.meta.dirname, ".."));
const SCRIPT = path.join(REPO_ROOT, "scripts", "shell", "pi-update.zsh");

// Stands in for the real pi binary: records where it ran and with which args.
const FAKE_PI = `#!/bin/bash
printf '%s\\n' "$(pwd -P)" > "$FAKE_LOG"
printf '%s\\n' "$@" >> "$FAKE_LOG"
exit "\${FAKE_EXIT:-0}"
`;

// Stands in for npm: _pi_real_bin's last resort runs `npm prefix -g`.
const FAKE_NPM = `#!/bin/sh
printf '%s\\n' /fake-npm-prefix
`;

const hasZsh = spawnSync("zsh", ["-c", "true"], { timeout: 5_000 }).status === 0;

describe("piupdate and _pi_real_bin", () => {
    let dir: string;
    let fakePi: string;
    let fakeNpmBin: string;
    let log: string;

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-update-")));
        fakePi = path.join(dir, "fake-pi");
        log = path.join(dir, "fake.log");
        fs.writeFileSync(fakePi, FAKE_PI, { mode: 0o755 });
        fakeNpmBin = path.join(dir, "fake-npm-bin");
        fs.mkdirSync(fakeNpmBin);
        fs.writeFileSync(path.join(fakeNpmBin, "npm"), FAKE_NPM, { mode: 0o755 });
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function run(script: string, env: Record<string, string> = {}) {
        // Exit 99 when sourcing did not define piupdate, so no test passes vacuously.
        const body = `source ${JSON.stringify(SCRIPT)}; typeset -f piupdate >/dev/null || exit 99; ${script}`;
        const result = spawnSync("zsh", ["-fc", body], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, PI_REAL_BIN: fakePi, FAKE_LOG: log, ...env },
            timeout: 30_000,
        });
        return { code: result.status, out: result.stdout, err: result.stderr };
    }

    function recorded(): string[] {
        return fs.readFileSync(log, "utf8").trimEnd().split("\n");
    }

    // Sourcing must define _pi_real_bin; exit 98 keeps a missing function from passing vacuously.
    function runRealBin(home: string, env: Record<string, string> = {}) {
        const body = `source ${JSON.stringify(SCRIPT)}; typeset -f _pi_real_bin >/dev/null || exit 98; _pi_real_bin`;
        const result = spawnSync("zsh", ["-fc", body], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, PI_REAL_BIN: "", HOME: home, PATH: `${fakeNpmBin}:${process.env.PATH ?? ""}`, ...env },
            timeout: 30_000,
        });
        return { code: result.status, out: result.stdout, err: result.stderr };
    }

    it("runs pi update from the repo root with the caller's args", () => {
        const result = run("piupdate --extensions");

        expect(result.code).toBe(0);
        expect(recorded()).toEqual([REPO_ROOT, "update", "--extensions"]);
    });

    it("passes a failing exit code through", () => {
        const result = run("piupdate --extensions", { FAKE_EXIT: "3" });

        expect(result.code).toBe(3);
    });

    it("leaves the caller's working directory unchanged", () => {
        const result = run('piupdate --extensions; print -r -- "$PWD"');

        expect(result.code).toBe(0);
        expect(recorded()[0]).toBe(REPO_ROOT);
        expect(result.out.trim()).toBe(dir);
    });

    it("fails without running pi when the repo folder is missing", () => {
        const result = run(`PI_CODING_AGENT_REPO=${JSON.stringify(path.join(dir, "missing"))}; piupdate --extensions`);

        expect(result.code).not.toBe(0);
        expect(result.code).not.toBe(99);
        expect(fs.existsSync(log)).toBe(false);
    });

    it.skipIf(!hasZsh)("_pi_real_bin falls back to the npm-global binary when ~/.local/bin/pi is missing", () => {
        const home = fs.mkdtempSync(path.join(dir, "home-"));

        const result = runRealBin(home);

        expect(result.code).toBe(0);
        expect(result.out.trim()).toBe("/fake-npm-prefix/bin/pi");
    });

    it.skipIf(!hasZsh)("_pi_real_bin uses ~/.local/bin/pi when it exists and is executable", () => {
        const home = fs.mkdtempSync(path.join(dir, "home-"));
        const localPi = path.join(home, ".local", "bin", "pi");
        fs.mkdirSync(path.dirname(localPi), { recursive: true });
        fs.writeFileSync(localPi, "#!/bin/sh\n", { mode: 0o755 });

        const result = runRealBin(home);

        expect(result.code).toBe(0);
        expect(result.out.trim()).toBe(localPi);
    });

    it.skipIf(!hasZsh)("_pi_real_bin keeps PI_REAL_BIN the strongest override", () => {
        const home = fs.mkdtempSync(path.join(dir, "home-"));
        const localPi = path.join(home, ".local", "bin", "pi");
        fs.mkdirSync(path.dirname(localPi), { recursive: true });
        fs.writeFileSync(localPi, "#!/bin/sh\n", { mode: 0o755 });

        const result = runRealBin(home, { PI_REAL_BIN: fakePi });

        expect(result.code).toBe(0);
        expect(result.out.trim()).toBe(fakePi);
    });
});
