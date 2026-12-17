import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
import { createFakeUi } from "./helpers/fake-pi.ts";
import { createPatchedSubagentsCopy, SUBAGENTS_PKG, type PatchedSubagentsCopy } from "./helpers/patched-subagents.ts";

// The package loads from the global agent dir install; nothing installs <repo>/.pi/npm any more.
const installed = fs.existsSync(path.join(SUBAGENTS_PKG, "src/default-agents.ts"));
// A skip is not a pass: the reason is printed so a skipped run is visible in the gate output.
if (!installed) process.stderr.write("\nSKIPPED: pi-subagents prompt contract (pi-subagents not installed in the global agent dir)\n");

// Filled in beforeAll from the installed package.
let DEFAULT_AGENTS: Map<string, Record<string, unknown>>;
let buildAgentPrompt: (config: Record<string, unknown>, cwd: string, env: Record<string, unknown>, parent: string) => string;

// AC12: the lead check must tell a real pi-subagents child session from its lead. Both run in one
// process with the real package and the real sandbox-bash extension; only the model is scripted.
const repoRoot = path.resolve(import.meta.dirname, "..");

describe.skipIf(!installed)("pi-subagents prompt contract (AC12)", () => {
	beforeAll(async () => {
		({ DEFAULT_AGENTS } = (await import(path.join(SUBAGENTS_PKG, "src/default-agents.ts"))) as never);
		({ buildAgentPrompt } = (await import(path.join(SUBAGENTS_PKG, "src/prompts.ts"))) as never);
	});

	it("puts the subagent tag in the system prompt of every default agent, in both prompt modes", () => {
		const env = { isGitRepo: false, branch: "", platform: "darwin" };
		expect(DEFAULT_AGENTS.size).toBeGreaterThan(0);
		for (const config of DEFAULT_AGENTS.values()) {
			for (const promptMode of ["append", "replace"] as const) {
				const prompt = buildAgentPrompt({ ...config, promptMode }, "/work", env, "You are the parent.");
				expect(prompt, `${config.name} (${promptMode})`).toContain(SUBAGENT_TAG);
			}
		}
	});
});

const SAVED_ENV = ["PATH", "PI_CODING_AGENT_DIR", "TMPDIR", "PI_NONO_PROFILE", "PI_NONO_LOCAL", "WB_WORKER", "CMUX_PI_HOOKS_DISABLED", "ORCA_TERMINAL_HANDLE"] as const;

describe("sandbox_grant in a real pi-subagents child session (AC12)", () => {
	const saved: Record<string, string | undefined> = {};
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let patched: PatchedSubagentsCopy | undefined;
	let subagentsEntry: string;
	let dir: string;
	let log: { tool: string; text: string }[];
	let agentTools: { who: string; info: unknown }[];

	beforeAll(() => {
		patched = createPatchedSubagentsCopy(["prompt-forwarding"]);
		subagentsEntry = path.join(patched.src, "index.ts");
	});

	afterAll(() => {
		patched?.cleanup();
	});

	beforeEach(() => {
		for (const name of SAVED_ENV) saved[name] = process.env[name];
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-subagent-")));
		for (const name of ["WB_WORKER", "CMUX_PI_HOOKS_DISABLED", "ORCA_TERMINAL_HANDLE"]) delete process.env[name];
		// pi-subagents reads the agent dir from the environment when it builds a child loader.
		process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
		process.env.TMPDIR = path.join(dir, "tmp");
		process.env.PI_NONO_PROFILE = path.join(repoRoot, ".pi/nono/pi-bash.json");
		process.env.PI_NONO_LOCAL = path.join(dir, "pi-local.json");
		fs.mkdirSync(process.env.TMPDIR);
		fs.mkdirSync(path.join(dir, "bin"));
		fs.mkdirSync(path.join(dir, "project"));
		// Stands in for nono: answers --version, otherwise runs the command after nono's six leading args.
		fs.writeFileSync(path.join(dir, "bin", "nono"), '#!/bin/bash\nif [ "$1" = "--version" ]; then echo "nono 0.82.0"; exit 0; fi\nshift 6\nexec "$@"\n', { mode: 0o755 });
		process.env.PATH = `${path.join(dir, "bin")}:/usr/bin:/bin`;
		Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
		log = [];
		agentTools = [];
		(globalThis as Record<string, unknown>).__sandboxGrantProbe = { log, agentTools };
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		for (const name of SAVED_ENV) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
		delete (globalThis as Record<string, unknown>).__sandboxGrantProbe;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	// Discovered as extensions, so the lead and every child load them from disk, as in a real install.
	function installExtensions(): void {
		const extDir = path.join(dir, "agent", "extensions");
		fs.mkdirSync(path.join(extDir, "pi-subagents"), { recursive: true });
		fs.writeFileSync(path.join(extDir, "pi-subagents", "index.ts"), `export { default } from ${JSON.stringify(subagentsEntry)};\n`);
		// The sync layout: a copy under the agent dir. Loaded from the repo's .pi/extensions it would stand down
		// as a shadowed project copy, and it must be the file that owns the bash tool.
		fs.copyFileSync(path.join(repoRoot, ".pi/extensions/sandbox-bash.ts"), path.join(extDir, "sandbox-bash.ts"));
		fs.cpSync(path.join(repoRoot, ".pi/extensions/lib"), path.join(extDir, "lib"), { recursive: true });
		fs.cpSync(path.join(repoRoot, ".pi/security"), path.join(dir, "agent", "security"), { recursive: true });
		fs.writeFileSync(
			path.join(extDir, "probe.ts"),
			`export default (pi) => {
	const probe = globalThis.__sandboxGrantProbe;
	pi.on("tool_result", (event) => {
		if (event.toolName === "sandbox_grant") probe.log.push({ tool: event.toolName, text: event.content.map((c) => c.text ?? "").join("") });
	});
	pi.on("session_start", (_event, ctx) => {
		const agent = pi.getAllTools().find((t) => t.name === "Agent");
		probe.agentTools.push({ who: ctx.getSystemPrompt().includes(${JSON.stringify(SUBAGENT_TAG)}) ? "child" : "lead", info: agent?.sourceInfo ?? null });
	});
};\n`,
		);
	}

	async function runLead(script: (faux: ReturnType<typeof fauxProvider>) => void): Promise<void> {
		installExtensions();
		const faux = fauxProvider();
		const runtime = await ModelRuntime.create({ authPath: path.join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		runtime.registerNativeProvider(faux.provider);
		await runtime.setRuntimeApiKey(faux.provider.id, "x");
		const agentDir = path.join(dir, "agent");
		const cwd = path.join(dir, "project");
		const settingsManager = SettingsManager.inMemory({});
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		script(faux);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			modelRuntime: runtime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		try {
			// A TUI with a UI, as a human-driven lead; children inherit the UI through the package's wrapper.
			await session.bindExtensions({ uiContext: createFakeUi() as never, mode: "tui" });
			await session.prompt("go");
		} finally {
			session.dispose();
		}
	}

	const spawn = (type: string) =>
		fauxAssistantMessage(fauxToolCall("Agent", { prompt: "grant", description: "grant", subagent_type: type, run_in_background: false }));

	it("grants for the lead, and answers NEEDS_LEAD to a general-purpose child and an Explore child", async () => {
		const target = fs.realpathSync(fs.mkdirSync(path.join(dir, "data"), { recursive: true }) as string);
		const grant = () => fauxAssistantMessage(fauxToolCall("sandbox_grant", { path: target, reason: "the task reads it" }));
		await runLead((faux) =>
			faux.setResponses([
				grant(), // lead
				spawn("general-purpose"),
				grant(), // child
				fauxAssistantMessage(fauxText("child one done")),
				spawn("Explore"),
				grant(), // child
				fauxAssistantMessage(fauxText("child two done")),
				fauxAssistantMessage(fauxText("lead done")),
			]),
		);
		expect(log.map((e) => e.text)).toEqual([
			`granted read ${target}`,
			expect.stringMatching(/^NEEDS_LEAD: no Agent tool from the pi-subagents extension/),
			expect.stringMatching(/^NEEDS_LEAD: no Agent tool from the pi-subagents extension/),
		]);
		// What separates them: the lead's Agent tool comes from the package; a child owns none from it.
		const lead = agentTools.find((t) => t.who === "lead")!.info as { path: string };
		expect(lead.path).toMatch(/pi-subagents/);
		for (const child of agentTools.filter((t) => t.who === "child")) {
			expect((child.info as { path?: string } | null)?.path ?? "").not.toMatch(/pi-subagents/);
		}
		expect(agentTools.filter((t) => t.who === "child")).toHaveLength(2);
	}, 60_000);
});
