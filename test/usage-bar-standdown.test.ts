import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isShadowedProjectCopy } from "../.pi/extensions/lib/extension-helpers.ts";
import usageBarExtension from "../.pi/extensions/usage-bar.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// The global folder may still hold the pre-merge files until the owner syncs;
// the merged project copy must then stand down or every token is counted twice.
describe("usage-bar legacy twins", () => {
    let agentDir: string;
    let prevAgentDirEnv: string | undefined;

    beforeEach(() => {
        prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
        agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-bar-")));
        fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
        process.env.PI_CODING_AGENT_DIR = agentDir;
    });

    afterEach(() => {
        if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
        fs.rmSync(agentDir, { recursive: true, force: true });
    });

    const registers = (): boolean => {
        const pi = createFakePi();
        usageBarExtension(asExtensionAPI(pi));
        return pi.handlers.size > 0;
    };

    it("a project copy registers no handlers beside a legacy global cache-stats.ts", () => {
        fs.writeFileSync(path.join(agentDir, "extensions", "cache-stats.ts"), "");
        expect(registers()).toBe(false);
    });

    it("a project copy registers no handlers beside a legacy global claude-usage.ts", () => {
        fs.writeFileSync(path.join(agentDir, "extensions", "claude-usage.ts"), "");
        expect(registers()).toBe(false);
    });

    it("a project copy with an empty global folder registers its handlers", () => {
        expect(registers()).toBe(true);
    });

    it("a project copy registers no handlers beside a global usage-bar.ts", () => {
        fs.writeFileSync(path.join(agentDir, "extensions", "usage-bar.ts"), "");
        expect(registers()).toBe(false);
    });

    describe("isShadowedProjectCopy twin names", () => {
        const twins = ["cache-stats.ts", "claude-usage.ts"];
        const globalUrl = (): string =>
            pathToFileURL(path.join(agentDir, "extensions", "usage-bar.ts")).href;
        const projectUrl = (): string =>
            pathToFileURL(path.join(agentDir, "..", "project", ".pi", "extensions", "usage-bar.ts")).href;

        it("a copy inside the global extensions folder never stands down", () => {
            fs.writeFileSync(path.join(agentDir, "extensions", "cache-stats.ts"), "");
            fs.writeFileSync(path.join(agentDir, "extensions", "claude-usage.ts"), "");
            expect(isShadowedProjectCopy(globalUrl(), twins)).toBe(false);
        });

        it("a project copy stands down for any listed twin in the global folder", () => {
            fs.writeFileSync(path.join(agentDir, "extensions", "claude-usage.ts"), "");
            expect(isShadowedProjectCopy(projectUrl(), twins)).toBe(true);
        });

        it("a project copy stays active when no twin and no same-named file exists", () => {
            expect(isShadowedProjectCopy(projectUrl(), twins)).toBe(false);
        });

        it("without twin names the legacy files do not matter", () => {
            fs.writeFileSync(path.join(agentDir, "extensions", "cache-stats.ts"), "");
            expect(isShadowedProjectCopy(projectUrl())).toBe(false);
        });
    });
});
