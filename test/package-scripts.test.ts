import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function readPackageJson(): { scripts: Record<string, string> } {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8"));
}

describe("package scripts", () => {
    it("keeps only local runtime scripts", () => {
        const packageJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8")) as {
            scripts: Record<string, string>;
        };

        expect(packageJson.scripts.agent).toBe("tsx src/main.ts");
        expect(packageJson.scripts.dev).toBe("tsx watch src/main.ts");
        expect(packageJson.scripts["worktree:gc"]).toBe("bash scripts/worktree-gc.sh");
        expect(packageJson.scripts["agent:sandbox"]).toBeUndefined();
        expect(packageJson.scripts["dev:sandbox"]).toBeUndefined();
    });

    it("defines the gate script", () => {
        expect(readPackageJson().scripts.gate).toBe("tsx scripts/gate.ts");
    });

    it("routes both test scripts through the wrapper so parallel full runs take turns", () => {
        // Several sessions running full suites at once overload the machine and fail
        // on timeouts; the wrapper takes a machine-wide lock before starting vitest.
        const { scripts } = readPackageJson();
        expect(scripts.test).toBe("tsx scripts/test-run.ts");
        expect(scripts["test:coverage"]).toBe("tsx scripts/test-run.ts --coverage");
    });

    it("test/AGENTS.md says npm test works in a sandboxed worktree and names the subset command", () => {
        const agents = fs.readFileSync(path.join(process.cwd(), "test", "AGENTS.md"), "utf-8");
        expect(agents).not.toContain("works only from the main checkout");
        expect(agents).toContain("npm test");
        expect(agents).toContain("--configLoader runner");
    });
});
