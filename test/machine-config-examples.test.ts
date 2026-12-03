import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as delegations from "../.pi/extensions/lib/delegations.ts";

// The examples are copied by hand onto a second machine, so they must stay valid
// against the loader that reads them, and fail closed until the human edits them.

const ROOT = path.resolve(import.meta.dirname, "..");
const EXAMPLE = path.join(ROOT, "examples/machine-config/pi-delegations/example.json");
const README = path.join(ROOT, "examples/machine-config/README.md");

describe("machine-config delegation example", () => {
    const raw = JSON.parse(fs.readFileSync(EXAMPLE, "utf8")) as Record<string, unknown>;

    it("grants nothing until the expires placeholder is replaced", () => {
        expect(delegations.parseDelegationEntry(raw, EXAMPLE)).toHaveProperty("error");
    });

    it("parses once the placeholders are filled in", () => {
        const filled = { ...raw, expires: "2099-01-01T00:00:00Z" };
        const parsed = delegations.parseDelegationEntry(filled, EXAMPLE);
        expect(parsed).toHaveProperty("entry");
    });

    it("delegates no command that runs agent-editable code", () => {
        const commands = [...((raw.exactCommands as string[]) ?? []), ...((raw.commandPrefixes as string[]) ?? [])];
        for (const command of commands) {
            expect(command).not.toMatch(/^(bash|sh|node|python3?|npm|npx|make|tsx)\b/);
        }
    });

    it("is listed in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`pi-delegations/example.json`");
        expect(readme).toContain("~/.config/pi/delegations/");
    });
});
