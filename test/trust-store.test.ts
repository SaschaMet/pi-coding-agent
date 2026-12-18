import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as trustStore from "../.pi/extensions/lib/trust-store.ts";

// The trust-store library keeps the one shared list: the places a policy key
// or an overlay may never point at. The loader, the parser and the env
// override moved to the agent policy file and are covered in
// test/agent-policy.test.ts.

let base: string;
let home: string;

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "trust-store-"));
    home = path.join(base, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    home = fs.realpathSync(home);
});

afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
});

describe("trust-store library", () => {
    it("trustStorePaths lists the shared trust stores under the given home", () => {
        const stores = trustStore.trustStorePaths(home);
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