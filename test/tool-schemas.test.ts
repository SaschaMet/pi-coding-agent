import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import cmuxOrchestrateExtension from "../.pi/extensions/cmux-orchestrate.ts";
import cmuxStatusExtension from "../.pi/extensions/cmux-status.ts";
import { createHindsightPersonal } from "../.pi/extensions/hindsight-personal.ts";
import { createHindsightRepo } from "../.pi/extensions/hindsight-repo.ts";
import landPrExtension from "../.pi/extensions/land-pr.ts";
import runOutsideSandboxExtension from "../.pi/extensions/run-outside-sandbox.ts";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const extensionsDir = path.join(repoRoot, ".pi/extensions");

// Anthropic's API refuses a whole request when one tool's `input_schema` carries a root-level
// combinator, so a union at the root takes every tool down with it.
const ROOT_COMBINATORS = ["oneOf", "anyOf", "allOf", "not"] as const;

type Fake = ReturnType<typeof createFakePi>;

let scratch: string;
let savedEnv: Record<string, string | undefined>;

const ENV_KEYS = [
    "CMUX_SURFACE_ID",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_PI_HOOKS_DISABLED",
    "CMUX_PI_LEAD",
    "PI_DELEGATIONS_DIR",
    "PI_RUN_OUTSIDE_AUDIT",
] as const;
const HINDSIGHT_KEYS = () => Object.keys(process.env).filter((key) => key.startsWith("HINDSIGHT_"));

beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-tool-schemas-")));
    savedEnv = Object.fromEntries([...ENV_KEYS, ...HINDSIGHT_KEYS()].map((key) => [key, process.env[key]]));
    for (const key of [...ENV_KEYS, ...HINDSIGHT_KEYS()]) delete process.env[key];
    const socket = path.join(scratch, "cmux.sock");
    fs.writeFileSync(socket, "");
    process.env.CMUX_SOCKET_PATH = socket;
    process.env.CMUX_SURFACE_ID = "schema-test-surface";
    process.env.PI_DELEGATIONS_DIR = path.join(scratch, "delegations");
    fs.mkdirSync(process.env.PI_DELEGATIONS_DIR, { mode: 0o700 });
    process.env.PI_RUN_OUTSIDE_AUDIT = path.join(scratch, "audit.jsonl");
});

afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
});

/**
 * A stand-in for the official Hindsight runtime, which lives outside this repo. It registers one
 * tool through the wrapper the repo extension installs, so the wiring is exercised; the schema is
 * the repo's own conforming shape, because the runtime's schema is not this repo's to check.
 */
const FAKE_RUNTIME = `
export default function (pi) {
    pi.registerTool({
        name: "hindsight_recall",
        label: "Recall",
        description: "recall",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        execute: async () => ({ content: [{ type: "text", text: "recalled" }], details: null }),
    });
}
`;

function fakeRuntime(): string {
    const file = path.join(scratch, "runtime", "pi.mjs");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, FAKE_RUNTIME);
    return file;
}

/** A git root that opts in, the only state `createHindsightRepo` needs to register. */
function optedInRepo(): string {
    const root = path.join(scratch, "proj");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, "piSettings.json"), '{ "useMemory": true }');
    return root;
}

function personalConfig(): string {
    const file = path.join(scratch, "coding-agent.json");
    fs.writeFileSync(file, JSON.stringify({ apiUrl: "http://127.0.0.1:8888", apiToken: "not-a-secret" }));
    return file;
}

/** `cmux-status` registers its tool from the session_start handler, so the event must run. */
async function fireSessionStart(pi: Fake): Promise<void> {
    for (const handler of pi.handlers.get("session_start") ?? []) {
        await handler({ type: "session_start" }, { cwd: repoRoot, mode: "tui", hasUI: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
}

const REGISTRARS: Array<{ file: string; load: (pi: Fake) => Promise<void> | void }> = [
    { file: "cmux-orchestrate.ts", load: (pi) => cmuxOrchestrateExtension(asExtensionAPI(pi)) },
    {
        file: "cmux-status.ts",
        load: async (pi) => {
            cmuxStatusExtension(asExtensionAPI(pi));
            await fireSessionStart(pi);
        },
    },
    { file: "hindsight-personal.ts", load: (pi) => createHindsightPersonal(personalConfig())(asExtensionAPI(pi)) },
    { file: "hindsight-repo.ts", load: (pi) => createHindsightRepo(fakeRuntime(), () => optedInRepo())(asExtensionAPI(pi)) },
    { file: "land-pr.ts", load: (pi) => landPrExtension(asExtensionAPI(pi)) },
    { file: "run-outside-sandbox.ts", load: (pi) => runOutsideSandboxExtension(asExtensionAPI(pi)) },
    { file: "sandbox-bash.ts", load: (pi) => sandboxBashExtension(asExtensionAPI(pi)) },
];

/** One sentence naming what is wrong, or undefined when the schema is a plain top-level object. */
function schemaProblem(toolName: string, schema: unknown): string | undefined {
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
        return `${toolName}: the schema is not a plain object`;
    }
    const root = schema as Record<string, unknown>;
    if (root.type !== "object") return `${toolName}: the root type is ${JSON.stringify(root.type)}, not "object"`;
    if (root.properties === null || typeof root.properties !== "object" || Array.isArray(root.properties)) {
        return `${toolName}: properties is not an object`;
    }
    for (const key of ROOT_COMBINATORS) {
        if (root[key] !== undefined) return `${toolName}: the root schema carries ${key}`;
    }
    return undefined;
}

describe("repo tool schemas", () => {
    it("registers at least one tool from every extension that calls pi.registerTool", async () => {
        const missing: string[] = [];
        for (const { file, load } of REGISTRARS) {
            const pi = createFakePi();
            await load(pi);
            if (pi.tools.size === 0) missing.push(file);
        }
        expect(missing).toEqual([]);
    });

    it("gives every registered tool a plain top-level object schema", async () => {
        const problems: string[] = [];
        for (const { load } of REGISTRARS) {
            const pi = createFakePi();
            await load(pi);
            for (const [name, tool] of pi.tools) {
                const problem = schemaProblem(name, (tool as { parameters?: unknown }).parameters);
                if (problem) problems.push(problem);
            }
        }
        expect(problems).toEqual([]);
    });

    it("names every extension file that registers a tool", () => {
        // The scan fails on a file that registers a tool and is not loaded here (or a
        // registrar whose file no longer registers one), so the two lists cannot drift.
        const found = fs
            .readdirSync(extensionsDir)
            .filter((name) => name.endsWith(".ts"))
            .filter((name) => fs.readFileSync(path.join(extensionsDir, name), "utf8").includes("registerTool("))
            .sort();
        expect(found).toEqual(REGISTRARS.map((registrar) => registrar.file).sort());
    });
});