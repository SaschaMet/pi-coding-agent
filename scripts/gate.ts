import { spawnSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface GateStep {
    name: string;
    command: string;
    args: string[];
}

export interface GateResult {
    name: string;
    code: number;
}

export function parseGateArgs(argv: string[]): { expectDrift: boolean } {
    const args = argv.slice(2).filter((arg) => arg !== "--");
    const unknown = args.filter((arg) => arg !== "--expect-drift");
    if (unknown.length > 0) {
        throw new Error(
            `Unknown gate argument(s): ${unknown.join(", ")} — only --expect-drift is supported.`,
        );
    }
    return { expectDrift: args.includes("--expect-drift") };
}

export function gateSteps(expectDrift: boolean): GateStep[] {
    return [
        { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
        { name: "test", command: "npm", args: ["run", "test"] },
        {
            name: "smoke",
            command: "npm",
            // Forwarded to smoke only: typecheck and test have no drift notion.
            args: expectDrift ? ["run", "smoke", "--", "--expect-drift"] : ["run", "smoke"],
        },
    ];
}

export function runSteps(steps: GateStep[]): GateResult[] {
    return steps.map((step) => {
        console.log(`[gate] ${step.name}`);
        // stdio inherit: the check's own output streams live; the exit code is ours to report.
        const result = spawnSync(step.command, step.args, { stdio: "inherit" });
        const code = result.status ?? 1; // null (spawn error or signal) fails closed
        if (result.error) {
            console.error(`[gate] ${step.name} failed to start: ${result.error.message}`);
        }
        console.log(`[gate] ${step.name}: exit ${code}`);
        return { name: step.name, code };
    });
}

export function gateExitCode(results: GateResult[]): number {
    return results.every((result) => result.code === 0) ? 0 : 1;
}

export function gateSummary(results: GateResult[]): string {
    const failed = results.filter((result) => result.code !== 0);
    if (failed.length === 0) {
        return `[gate] ${results.length}/${results.length} checks passed`;
    }
    const names = failed.map((result) => result.name).join(", ");
    return `[gate] ${failed.length}/${results.length} checks failed: ${names}`;
}

function main(): void {
    let expectDrift: boolean;
    try {
        expectDrift = parseGateArgs(process.argv).expectDrift;
    } catch (error: unknown) {
        // Fail closed before any check starts: a bad invocation must not look like a passing run.
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
        return;
    }
    const results = runSteps(gateSteps(expectDrift));
    console.log(gateSummary(results));
    process.exitCode = gateExitCode(results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
