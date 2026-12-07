import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mandateFile from "../.pi/extensions/lib/mandate-file.ts";

// The mandate-file library keeps the effect class lists and the trust-store
// list. The loader, the parser and the env override moved to the agent policy
// file and are covered in test/agent-policy.test.ts.

let base: string;
let home: string;

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-file-"));
    home = path.join(base, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    home = fs.realpathSync(home);
});

afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
});

describe("mandate-file library", () => {
    it("exports the hard and soft effect class lists", () => {
        expect([...mandateFile.HARD_CLASSES]).toEqual([
            "opaque",
            "trust-store",
            "agent-launch",
            "privilege",
            "unrecoverable",
            "default-push",
            "sync-delete",
            "upload",
            "security-pr-merge",
        ]);
        expect([...mandateFile.SOFT_CLASSES]).toEqual(["delete", "merged-cleanup", "pr-merge"]);
    });

    it("trustStorePaths lists the shared trust stores under the given home", () => {
        const stores = mandateFile.trustStorePaths(home);
        for (const store of stores) expect(path.isAbsolute(store)).toBe(true);
        expect(stores).toContain(path.join(home, ".config"));
        expect(stores).toContain(path.join(home, ".pi"));
        expect(stores).toContain(path.join(home, ".ssh"));
        expect(stores).toContain(path.join(home, ".gnupg"));
        expect(stores).toContain(path.join(home, ".aws"));
        expect(stores).toContain(path.join(home, ".local", "bin"));
        expect(stores).toContain("/usr/local/bin");
        expect(stores).toContain("/opt/homebrew/bin");
        expect(stores).toContain(path.join(home, ".gitconfig"));
        expect(stores).toContain(path.join(home, "Library", "LaunchAgents"));
        // The shell rc files are stores too.
        expect(stores).toContain(path.join(home, ".zshrc"));
        expect(stores).toContain(path.join(home, ".bashrc"));
    });
});