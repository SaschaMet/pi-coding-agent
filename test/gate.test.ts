import { describe, expect, it, vi } from "vitest";
import {
    gateExitCode,
    gateSteps,
    gateSummary,
    parseGateArgs,
    runSteps,
    type GateStep,
} from "../scripts/gate.ts";

describe("parseGateArgs", () => {
    it("defaults to strict and accepts --expect-drift after the npm separator", () => {
        expect(parseGateArgs(["node", "gate.ts"])).toEqual({ expectDrift: false });
        expect(parseGateArgs(["node", "gate.ts", "--", "--expect-drift"])).toEqual({
            expectDrift: true,
        });
    });

    it("fails closed on unknown flags", () => {
        expect(() => parseGateArgs(["node", "gate.ts", "--bogus"])).toThrow(/Unknown gate argument/);
        // A typo of --expect-drift must fail closed, not pass as a strict run.
        expect(() => parseGateArgs(["node", "gate.ts", "--expect-drifts"])).toThrow(
            /Unknown gate argument/,
        );
    });
});

describe("gateSteps", () => {
    it("runs typecheck, test and smoke in order", () => {
        expect(gateSteps(false)).toEqual([
            { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
            { name: "test", command: "npm", args: ["run", "test"] },
            { name: "smoke", command: "npm", args: ["run", "smoke"] },
        ]);
    });

    it("forwards --expect-drift to the smoke step only", () => {
        const strict = gateSteps(false);
        const soft = gateSteps(true);

        expect(soft[2]).toEqual({
            name: "smoke",
            command: "npm",
            args: ["run", "smoke", "--", "--expect-drift"],
        });
        expect(soft[0]).toEqual(strict[0]);
        expect(soft[1]).toEqual(strict[1]);
    });
});

describe("runSteps / gateExitCode / gateSummary", () => {
    it("runs every step when one fails, prints each exit line and fails the gate", () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});

        const steps: GateStep[] = [
            { name: "ok", command: process.execPath, args: ["-e", ""] },
            { name: "bad", command: process.execPath, args: ["-e", "process.exit(3)"] },
        ];
        const results = runSteps(steps);

        expect(results.map((result) => result.code)).toEqual([0, 3]);
        const lines = log.mock.calls.map((call) => String(call[0]));
        expect(lines).toContain("[gate] ok: exit 0");
        expect(lines).toContain("[gate] bad: exit 3");
        expect(gateExitCode(results)).toBe(1);

        // A spawn error (null status, e.g. a missing command) fails closed as exit 1.
        const missing = runSteps([
            { name: "gone", command: `${process.execPath}-missing`, args: [] },
        ]);
        expect(missing.map((result) => result.code)).toEqual([1]);
    });

    it("gateExitCode is 0 only when every code is 0", () => {
        expect(
            gateExitCode([
                { name: "a", code: 0 },
                { name: "b", code: 0 },
            ]),
        ).toBe(0);
        expect(
            gateExitCode([
                { name: "a", code: 0 },
                { name: "b", code: 1 },
            ]),
        ).toBe(1);
        expect(
            gateExitCode([
                { name: "a", code: 2 },
                { name: "b", code: 0 },
            ]),
        ).toBe(1);
    });

    it("gateSummary reports 3/3 checks passed when every code is 0", () => {
        const summary = gateSummary([
            { name: "typecheck", code: 0 },
            { name: "test", code: 0 },
            { name: "smoke", code: 0 },
        ]);
        expect(summary).toContain("[gate] 3/3 checks passed");
    });

    it("gateSummary names the failed checks", () => {
        const summary = gateSummary([
            { name: "typecheck", code: 0 },
            { name: "test", code: 1 },
            { name: "smoke", code: 2 },
        ]);
        expect(summary).toContain("[gate] 2/3 checks failed");
        expect(summary).toContain("test");
        expect(summary).toContain("smoke");
    });
});
