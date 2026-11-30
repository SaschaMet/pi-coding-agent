import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
	type BashOperations,
	type BashSpawnHook,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type * as AllowlistModule from "../security/git-write-allowlist.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { runGitWorktree } from "./lib/git-worktree.ts";
import {
	buildSessionProfile,
	canonicalPath,
	checkLeadGrant,
	droppedLeadGrants,
	commandOnPath,
	defaultBaseProfilePath,
	defaultPiLocalPath,
	findBinary,
	findNono,
	gitMaintenanceOff,
	gitPointerLiterals,
	gitWriteDenyRules,
	leadEvidence,
	leadGrantLines,
	type GrantAccess,
	type LeadGrant,
	LINUX_WRITE_TTL_MS,
	linkedWorktreeGitWrites,
	loadPiLocal,
	NONO_MIN_VERSION,
	orcaRuntimeAccess,
	type PiLocalGrants,
	parseNonoVersion,
	piLocalPaths,
	plainEnvFiles,
	profileWritableRoots,
	type SessionProfileInput,
	sameRealPath,
	sessionSockets,
	sshAgentAccess,
	sshPublicKeys,
	ghConfigDirs,
	ghConfigRenameRisks,
	gitGuardSummary,
	tmpDotenvDir,
	startFolderAccess,
	versionAtLeast,
	type WorkdirAccess,
	wrapCommand,
} from "./lib/sandbox-bash.ts";

const SANDBOX_BASH_REGISTERED = Symbol.for("pi.extensions.sandbox-bash.registered");
const STATUS_KEY = "sandbox";
const PROBE_TIMEOUT_MS = 10_000;
// A tool call that arrives before any session_start must not wait forever.
const READY_TIMEOUT_MS = 30_000;
const GUIDELINE =
	"bash runs in the nono sandbox; a permission error (\"Operation not permitted\"), a 'docker refused' line, or a 'bash blocked' message is the sandbox — do not retry or work around it; follow the `sandboxed-bash` skill.";
// The `sandbox OFF` prefix is a contract: the cmux one-shot recipe verifies a pane by it.
const OFF_MESSAGE = "sandbox OFF: bash runs unsandboxed this session (--no-sandbox)";
const RELOCATE_COMMAND = "bash scripts/server-env-relocate.sh --apply";

type Json = Record<string, unknown>;

type State =
	| { kind: "pending" }
	| { kind: "off" }
	| { kind: "blocked"; reason: string }
	| {
			kind: "active";
			nonoPath: string;
			version: string;
			profilePath: string;
			base: Json;
			input: SessionProfileInput;
			accessReason?: string;
			cwd: string;
			top?: string;
			common?: string;
			main: boolean;
			literals: string[];
			linkedWorktree: boolean;
			localFile: string;
			local?: PiLocalGrants;
			docker: { ok: boolean; detail: string };
			warnings: string[];
			/** JSON of the Orca access a probe refused; not retried until the access changes. */
			rejectedOrca?: string;
	  };
type Active = Extract<State, { kind: "active" }>;

const baseProfilePath = defaultBaseProfilePath;
const piLocalPath = defaultPiLocalPath;

function safely<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

function grantResult(text: string, grantPath: string) {
	return { content: [{ type: "text" as const, text }], details: { path: grantPath } };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function orcaSummary(s: Active): string {
	const orca = s.input.orca;
	if (!orca) return s.rejectedOrca ? "rejected by probe" : "none";
	const socket = orca.socket ? ` + ${orca.socket}` : ", no socket";
	return `lead (${orca.metadataFile}${socket}${orca.linuxCli ? " + orca command policy" : ""})`;
}

function blockedMessage(reason: string): string {
	return `bash blocked: nono unavailable (${reason})`;
}

function blocked(reason: string): State {
	return { kind: "blocked", reason };
}

function readBaseProfile(file: string): Json {
	const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
	return raw as Json;
}

function isRealDirectory(target: string): boolean {
	try {
		return fs.lstatSync(target).isDirectory();
	} catch {
		return false;
	}
}

type Report = { status: string; notice?: string; level: "warning" | "error"; extraNotices?: string[] };

function describeState(state: State): Report | undefined {
	if (state.kind === "off") return { status: "sandbox OFF", notice: OFF_MESSAGE, level: "warning" };
	if (state.kind === "blocked") return { status: "bash blocked: nono unavailable", notice: blockedMessage(state.reason), level: "error" };
	if (state.kind !== "active") return undefined;
	const noAccess = state.input.access === "none" ? ", no project access" : "";
	const leadGrants = state.input.leadGrants ?? [];
	const writes = leadGrants.filter((g) => g.access === "write").length;
	const grants = leadGrants.length ? ` +${leadGrants.length} grants${writes ? ` (${writes} write)` : ""}` : "";
	return { status: `sandbox: nono${noAccess}${grants}`, level: "warning", extraNotices: state.warnings };
}

// SANDBOX_RUNTIME=1 lets an agent's skill check see the sandbox; nono enforces the real rules.
// An inherited SANDBOX_GRANTS (srt) is dropped so a child never claims grants it does not have.
function sandboxEnv(env: NodeJS.ProcessEnv | undefined, linkedWorktree: boolean): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = { ...(env ?? process.env), SANDBOX_RUNTIME: "1" };
	delete base.SANDBOX_GRANTS;
	return linkedWorktree ? gitMaintenanceOff(base) : base;
}

// Runs outside the sandbox at session start; the CLI prints the output folder only, never the config.
function renderDockerConfig(): { ok: boolean; detail: string } {
	const cli = path.join(getAgentDir(), "security", "docker-guard-cli.ts");
	if (!fs.existsSync(cli)) return { ok: false, detail: `${cli} missing` };
	const result = spawnSync(process.execPath, [cli, "--render-docker-config"], {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error) return { ok: false, detail: result.error.message };
	if (result.status !== 0) return { ok: false, detail: `exit ${result.status ?? "signal"}: ${(result.stderr ?? "").trim().slice(0, 200)}` };
	return { ok: true, detail: (result.stdout ?? "").trim() };
}

// Dynamic import: a broken module must not stop bash; it reads as "no allowlist" (no writes, no extra accounts).
// The real home from the user database: the human's file, wherever $HOME points.
function loadAllowlist(): Promise<AllowlistModule.WriteAllowlist> {
	return import(new URL("../security/git-write-allowlist.ts", import.meta.url).href)
		.then((m: typeof AllowlistModule) => m.readAllowlist(os.userInfo().homedir))
		.catch(() => ({ ok: false as const, reason: "git-write-allowlist.ts could not be loaded" }));
}

export default function sandboxBashExtension(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[SANDBOX_BASH_REGISTERED]) return;
	guardPi[SANDBOX_BASH_REGISTERED] = true;

	pi.registerFlag("no-sandbox", {
		description: "Run bash without the nono sandbox for this session",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("sandbox-grant", {
		description: "Ignored: grant presets were srt-only; put per-machine paths in ~/.config/nono/pi-local.json",
		// No default: "not passed" must stay distinguishable from "passed empty".
		type: "string",
	});

	let state: State = { kind: "pending" };
	let markReady: () => void = () => undefined;
	let ready = new Promise<void>((resolve) => {
		markReady = resolve;
	});

	async function currentState(): Promise<State> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, READY_TIMEOUT_MS);
		});
		await Promise.race([ready, timeout]);
		clearTimeout(timer);
		return state.kind === "pending" ? blocked("sandbox did not start") : state;
	}

	const spawnHook: BashSpawnHook = (context) => {
		if (state.kind === "off") return context;
		if (state.kind !== "active") throw new Error(blockedMessage(state.kind === "blocked" ? state.reason : "sandbox not ready"));
		return {
			...context,
			command: wrapCommand(context.command, state.profilePath, state.nonoPath),
			env: sandboxEnv(context.env, state.linkedWorktree),
		};
	};

	// The git_worktree tool runs outside the sandbox, so it must not overlap a sandboxed command that could be swapping paths under it.
	let bashRunning = 0;
	const counted = async <T>(run: () => Promise<T>): Promise<T> => {
		bashRunning++;
		try {
			return await run();
		} finally {
			bashRunning--;
		}
	};

	const inner = createBashToolDefinition(process.cwd(), { spawnHook });
	pi.registerTool({
		...inner,
		label: "bash (sandboxed)",
		promptGuidelines: [...(inner.promptGuidelines ?? []), GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const current = await refreshed(ctx);
			if (current.kind === "blocked") throw new Error(blockedMessage(current.reason));
			return counted(() => inner.execute(toolCallId, params, signal, onUpdate, ctx));
		},
	});

	// Folders the session's bash may write; a git binary inside one could be swapped by the agent.
	function writableRoots(cwd: string): string[] {
		const vars = { cwd, home: os.homedir(), tmpdir: os.tmpdir() };
		try {
			return profileWritableRoots(readBaseProfile(baseProfilePath()), vars, "readwrite");
		} catch {
			return [cwd, os.tmpdir(), "/tmp", "/var/tmp"];
		}
	}

	pi.registerTool({
		name: "git_worktree",
		label: "git worktree (trusted)",
		executionMode: "sequential",
		description:
			"Create or remove a git worktree under a checkout's .worktrees/ folder on a handsoff/ or hill-climb/ branch. Use it because bash cannot write git pointer files in the sandbox.",
		parameters: Type.Object(
			{
				action: Type.Union([Type.Literal("add"), Type.Literal("remove")]),
				path: Type.String(),
				branch: Type.Optional(Type.String()),
				base: Type.Optional(Type.String()),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (bashRunning > 0) throw new Error("git_worktree refused: a sandboxed bash command is running");
			const realGit = findBinary("git", process.env.PATH ?? "", writableRoots(ctx.cwd));
			if (!realGit) throw new Error("git_worktree: git not found on PATH outside writable folders");
			const result = runGitWorktree(params, { cwd: ctx.cwd, realGit });
			if (result.refused) throw new Error(`git_worktree refused:\n${result.refused.join("\n")}`);
			if (!result.ok) throw new Error(`git exited ${result.exitCode}\n${result.stderr}`);
			return {
				content: [{ type: "text", text: `exit 0\n${result.stdout}${result.stderr}` }],
				details: { exitCode: result.exitCode, gitArgs: result.gitArgs },
			};
		},
	});

	function sandboxedOperations(active: Active): BashOperations {
		const local = createLocalBashOperations();
		return {
			exec: (command, cwd, options) =>
				counted(() =>
					local.exec(wrapCommand(command, active.profilePath, active.nonoPath), cwd, {
						...options,
						env: sandboxEnv(options.env, active.linkedWorktree),
					}),
				),
		};
	}

	pi.on("user_bash", async (_event, ctx) => {
		const current = await refreshed(ctx);
		if (current.kind === "off") return undefined;
		if (current.kind === "active") return { operations: sandboxedOperations(current) };
		const reason = current.kind === "blocked" ? current.reason : "sandbox not ready";
		return { result: { output: blockedMessage(reason), exitCode: 1, cancelled: false, truncated: false } };
	});

	function writeProfile(file: string, base: Json, input: SessionProfileInput): void {
		const temp = `${file}.tmp`;
		fs.writeFileSync(temp, JSON.stringify(buildSessionProfile(base, input), null, 2), { mode: 0o600 });
		fs.renameSync(temp, file);
	}

	async function start(ctx: ExtensionContext): Promise<State> {
		// Only srt read this; a value inherited from a parent pi must not reach bash.
		delete process.env.SANDBOX_GRANTS;
		if (pi.getFlag("no-sandbox") === true) return { kind: "off" };
		const warnings: string[] = [];
		if (pi.getFlag("sandbox-grant") !== undefined) {
			warnings.push("--sandbox-grant is ignored: grant presets were srt-only; add per-machine paths to ~/.config/nono/pi-local.json");
		}
		const home = os.homedir();

		// pi resolves a tool name to its last registration; another bash would bypass the sandbox.
		const owner = pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo.path;
		if (!owner || !sameRealPath(owner, fileURLToPath(import.meta.url))) {
			return blocked(`the active bash tool comes from ${owner ?? "nowhere"}, not the sandbox`);
		}

		const { access, reason: accessReason } = startFolderAccess(ctx.cwd, home);
		// Linux cannot hide a file inside the granted project folder, so a plain .env blocks bash.
		if (process.platform === "linux" && access === "readwrite") {
			const plain = plainEnvFiles(ctx.cwd);
			if (plain.length > 0) {
				return blocked(`NEEDS_HUMAN: plain .env files in the start folder (${plain.join(", ")}) — run ${RELOCATE_COMMAND}`);
			}
		}

		const baseFile = baseProfilePath();
		let base: Json;
		try {
			base = readBaseProfile(baseFile);
		} catch (error) {
			return blocked(`base profile ${baseFile} missing or invalid (${errorMessage(error)})`);
		}
		const localFile = piLocalPath();
		let local: PiLocalGrants | undefined;
		try {
			local = loadPiLocal(localFile);
		} catch (error) {
			return blocked(errorMessage(error));
		}

		let top: string | undefined;
		let common: string | undefined;
		let main = false;
		let literals: string[] = [];
		let extraAllow: string[] = [];
		if (access === "readwrite") {
			const revParse = await pi.exec(
				"git",
				["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
				{ cwd: ctx.cwd, timeout: PROBE_TIMEOUT_MS },
			);
			// A killed rev-parse reports exit 0 with partial output.
			const lines = revParse.code === 0 && !revParse.killed ? revParse.stdout.trim().split("\n") : [];
			if (lines.length >= 3 && lines[1] && lines[2]) {
				common = canonicalPath(lines[1]);
				top = canonicalPath(lines[2]);
				main = isRealDirectory(path.join(top, ".git")) && canonicalPath(path.join(top, ".git")) === common;
				const found = gitPointerLiterals(common);
				if (!found) return blocked(`cannot list the git pointer files under ${common}`);
				literals = found;
				// Already canonical: resolving them again would follow a symlink swapped in since the check.
				extraAllow = linkedWorktreeGitWrites(revParse.stdout, { cwd: ctx.cwd, home, tmpdir: os.tmpdir() }).allowWrite;
			}
		}
		let gitRules: string[] = [];
		if (process.platform === "darwin" && top && common) {
			const rules = gitWriteDenyRules({ top, common, main, literals });
			if (!rules) return blocked(`a git path under ${top} holds a quote or line break, which a Seatbelt rule cannot carry`);
			gitRules = rules;
		}

		// Per-owner gh accounts from the human's write-allowlist file: gh may read them, session bash may not.
		const ghConfig = process.platform === "darwin" ? ghConfigDirs(await loadAllowlist()) : { dirs: [], missing: [] };
		for (const folder of ghConfig.missing) warnings.push(`gh account folder ${folder} (ghConfig) is missing: that owner's gh calls run logged out`);
		let input: SessionProfileInput = {
			access,
			platform: process.platform,
			// cmux's socket for both roles; Orca's socket is granted separately and to leads only.
			sockets: sessionSockets(process.env.WB_WORKER === "1" ? "worker" : "lead", process.env),
			orca: orcaRuntimeAccess(process.env, ctx.cwd, home),
			local,
			extraAllow,
			gitRules,
			realTmpdir: tmpDotenvDir(process.platform, canonicalPath(os.tmpdir()), canonicalPath(ctx.cwd)),
			secretsEnvDir: process.platform === "linux" ? path.join(home, ".secrets", "env", path.basename(ctx.cwd)) : undefined,
			commandPresent: (name) => commandOnPath(name, process.env.PATH ?? ""),
			// Read here, outside the sandbox: Orca-started Pi has no SSH_AUTH_SOCK, launchctl still knows it.
			sshAgent: process.platform === "darwin" ? sshAgentAccess(process.env) : undefined,
			sshPublicKeys: process.platform === "darwin" ? sshPublicKeys(home) : undefined,
			ghConfigDirs: ghConfig.dirs,
		};

		const roots = profileWritableRoots(buildSessionProfile(base, input), { cwd: ctx.cwd, home, tmpdir: os.tmpdir() }, access);
		for (const folder of ghConfigRenameRisks(ghConfig.dirs, roots)) {
			warnings.push(`gh account folder ${folder} sits below a folder this session may rename, which would move it out of the deny; keep a .gh folder at the project root`);
		}
		const nonoPath = findNono(process.env.PATH ?? "", roots);
		if (!nonoPath) return blocked(`nono not found on PATH outside writable folders; install nono >= ${NONO_MIN_VERSION} (brew install nono)`);
		const versionRun = await pi.exec(nonoPath, ["--version"], { timeout: PROBE_TIMEOUT_MS });
		const version = parseNonoVersion(versionRun.stdout);
		if (versionRun.code !== 0 || !version) return blocked(`cannot read the nono version from ${nonoPath}`);
		if (!versionAtLeast(version, NONO_MIN_VERSION)) return blocked(`nono ${version} is older than ${NONO_MIN_VERSION}; upgrade it (brew upgrade nono)`);

		// Outside every grant, so the session cannot rewrite its own profile (or plant a default.json beside it).
		const profileDir = path.join(getAgentDir(), "sandbox-run");
		fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		const profilePath = path.join(profileDir, `${process.pid}-${randomBytes(6).toString("hex")}.json`);
		writeProfile(profilePath, base, input);

		const runProbe = () => pi.exec("/bin/bash", ["-c", wrapCommand("true", profilePath, nonoPath)], { cwd: ctx.cwd, timeout: PROBE_TIMEOUT_MS });
		let probe = await runProbe();
		let rejectedOrca: string | undefined;
		if (probe.code !== 0 && input.orca) {
			rejectedOrca = JSON.stringify(input.orca);
			// Orca may have died between resolving its socket and this probe, leaving a dead socket in the
			// profile; retry once without the grant so the session still gets bash.
			input = { ...input, orca: undefined };
			writeProfile(profilePath, base, input);
			probe = await runProbe();
		}
		if (probe.code !== 0) {
			fs.rmSync(profilePath, { force: true });
			return blocked(`nono probe failed (exit ${probe.code}): ${probe.stderr.trim().slice(0, 200)}`);
		}

		const docker = renderDockerConfig();
		if (!docker.ok) warnings.push(`docker config not rendered (${docker.detail}); docker calls report NEEDS_HUMAN until it is`);

		return {
			kind: "active",
			nonoPath,
			version,
			profilePath,
			base,
			input,
			accessReason,
			cwd: ctx.cwd,
			top,
			common,
			main,
			literals,
			linkedWorktree: extraAllow.length > 0,
			localFile,
			local,
			docker,
			warnings,
			rejectedOrca,
		};
	}

	// A worktree created mid-session (by git_worktree or another session) gets the same write
	// protection before the next command runs.
	function refreshPointerLiterals(snapshot: State, ctx: ExtensionContext | undefined): State {
		if (snapshot.kind !== "active" || !snapshot.common || !snapshot.top) return snapshot;
		let current = snapshot;
		if (state !== snapshot) {
			// A parallel command may already have refreshed the literals; only a different profile
			// file or a non-active state means a real restart.
			if (state.kind !== "active" || state.profilePath !== snapshot.profilePath || !state.common) return blocked("sandbox is restarting");
			current = state;
		}
		const fail = (reason: string): State => {
			state = blocked(reason);
			if (ctx) report(ctx);
			return state;
		};
		try {
			const found = gitPointerLiterals(current.common!);
			if (!found) return fail(`cannot list the git pointer files under ${current.common}`);
			// A removed worktree's folder may still hold its pointer file, so literals are never dropped.
			const next = [...new Set([...current.literals, ...found])].sort();
			if (next.length === current.literals.length) return current;
			let gitRules: string[] = [];
			if (process.platform === "darwin") {
				const rules = gitWriteDenyRules({ top: current.top!, common: current.common!, main: current.main, literals: next });
				if (!rules) return fail("a new git pointer path holds a quote or line break, which a Seatbelt rule cannot carry");
				gitRules = rules;
			}
			const input = { ...current.input, gitRules };
			writeProfile(current.profilePath, current.base, input);
			state = { ...current, input, literals: next };
			return state;
		} catch (error) {
			return fail(`cannot refresh git pointer protection: ${errorMessage(error)}`);
		}
	}

	// Orca restarting renames its socket and rewrites its metadata. Runs for every session shape
	// because the pointer refresh above returns early outside a git checkout.
	async function refreshOrcaAccess(snapshot: State, ctx: ExtensionContext | undefined): Promise<State> {
		if (snapshot.kind !== "active") return snapshot;
		let current: Active = snapshot;
		if (state !== snapshot) {
			if (state.kind !== "active" || state.profilePath !== snapshot.profilePath) return blocked("sandbox is restarting");
			current = state;
		}
		const orca = orcaRuntimeAccess(process.env, current.cwd, os.homedir());
		const key = JSON.stringify(orca);
		if (key === JSON.stringify(current.input.orca)) return current;
		if (orca && key === current.rejectedOrca) return current;
		// Same rule as start: a grant nono refuses (or a probe that cannot run) is dropped so bash keeps
		// working; only orca fails. A passing probe clears the memory, so a later rejection starts fresh.
		const accepted = !orca || (await probeProfile(current, { ...current.input, orca }).catch(() => false));
		// Other commands may have refreshed git rules or Orca access during the probe; build on the latest.
		if (state !== current) {
			if (state.kind !== "active" || state.profilePath !== current.profilePath) return blocked("sandbox is restarting");
			current = state;
		}
		try {
			const input = { ...current.input, orca: accepted ? orca : undefined };
			// A passing probe clears the memory; a missing access keeps it; a failed probe records this one.
			let rejectedOrca = accepted ? undefined : key;
			if (accepted && !orca) rejectedOrca = current.rejectedOrca;
			writeProfile(current.profilePath, current.base, input);
			state = { ...current, input, rejectedOrca };
			return state;
		} catch (error) {
			state = blocked(`cannot refresh Orca access: ${errorMessage(error)}`);
			if (ctx) report(ctx);
			return state;
		}
	}

	function removeProfileFile(): void {
		if (state.kind === "active") fs.rmSync(state.profilePath, { force: true });
	}

	// The file can vanish under a live session (a manual delete or cleanup); nono would then
	// fail with a cryptic error while the footer still says the sandbox is active.
	function checkProfileFile(current: State, ctx: ExtensionContext | undefined): State {
		if (current.kind !== "active" || fs.existsSync(current.profilePath)) return current;
		// A restart may have replaced the state since the snapshot was taken; it owns the file then.
		if (state !== current) return blocked("sandbox is restarting");
		state = blocked(`profile file missing: ${current.profilePath}; restart pi`);
		if (ctx) report(ctx);
		return state;
	}

	// A sibling file, so commands keep running on the live profile until the new one has passed.
	async function probeProfileCode(active: Active, input: SessionProfileInput): Promise<number> {
		// Own name per probe: a parallel probe must never test (or delete) this one's file.
		const probePath = `${active.profilePath}.${randomBytes(6).toString("hex")}.probe`;
		try {
			writeProfile(probePath, active.base, input);
			const probe = await pi.exec("/bin/bash", ["-c", wrapCommand("true", probePath, active.nonoPath)], { cwd: active.cwd, timeout: PROBE_TIMEOUT_MS });
			return probe.code;
		} finally {
			fs.rmSync(probePath, { force: true });
		}
	}

	async function probeProfile(active: Active, input: SessionProfileInput): Promise<boolean> {
		return (await probeProfileCode(active, input)) === 0;
	}

	const realPath = (p: string) => fs.realpathSync.native(p);

	// A grant's real path is checked again before every command: nono follows symlinks on each run, so a
	// swapped link would otherwise carry the grant to a new target. Runs before any probe or command.
	function refreshLeadGrants(snapshot: State, ctx: ExtensionContext | undefined): State {
		if (snapshot.kind !== "active" || !snapshot.input.leadGrants?.length) return snapshot;
		let current: Active = snapshot;
		if (state !== snapshot) {
			if (state.kind !== "active" || state.profilePath !== snapshot.profilePath) return blocked("sandbox is restarting");
			current = state;
		}
		const grants = current.input.leadGrants ?? [];
		const dropped = droppedLeadGrants(grants, { realpath: realPath, platform: process.platform, now: Date.now() });
		if (dropped.length === 0) return current;
		const input = { ...current.input, leadGrants: grants.filter((g) => !dropped.some((d) => d.grant === g)) };
		try {
			writeProfile(current.profilePath, current.base, input);
		} catch (error) {
			state = blocked(`cannot drop a lead grant: ${errorMessage(error)}`);
			if (ctx) report(ctx);
			return state;
		}
		state = { ...current, input };
		for (const { why } of dropped) {
			const notice = `sandbox grant dropped: ${why}`;
			ctx?.ui?.notify(notice, "warning");
			if (!ctx?.hasUI) process.stderr.write(`${notice}\n`);
		}
		updateStatus(ctx);
		return state;
	}

	async function refreshed(ctx: ExtensionContext | undefined): Promise<State> {
		// Lead grants last: the Orca refresh may await a probe, and a link swapped meanwhile must not reach nono.
		return refreshLeadGrants(refreshPointerLiterals(await refreshOrcaAccess(checkProfileFile(await currentState(), ctx), ctx), ctx), ctx);
	}

	// Only the footer: report() would repeat the start warnings.
	function updateStatus(ctx: ExtensionContext | undefined): void {
		const line = describeState(state);
		if (line) ctx?.ui?.setStatus(STATUS_KEY, line.status);
	}

	const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

	// The live profile is only ever one that passed a probe: if another command rewrote it during the
	// probe, the new one is probed again before it is written.
	async function commitProbedGrant(start: Active, next: LeadGrant): Promise<Active> {
		let current = start;
		for (let attempt = 0; attempt < 3; attempt++) {
			// A write grant replaces a read grant on the same path.
			const input = { ...current.input, leadGrants: [...(current.input.leadGrants ?? []).filter((g) => g.path !== next.path), next] };
			const code = await probeProfileCode(current, input).catch((error: unknown) => {
				throw new Error(`refused: nono probe could not run (${errorMessage(error)})`);
			});
			if (code !== 0) throw new Error(`refused: nono rejected the profile (exit ${code})`);
			if (state === current) {
				writeProfile(current.profilePath, current.base, input);
				return { ...current, input };
			}
			if (state.kind !== "active" || state.profilePath !== current.profilePath) throw new Error("NEEDS_HUMAN: the sandbox restarted during the grant; call sandbox_grant again");
			current = state;
		}
		throw new Error("refused: the profile kept changing during the probe; call sandbox_grant again");
	}

	async function grantAccess(params: { path: string; access?: GrantAccess; reason: string }, ctx: ExtensionContext) {
		const home = os.homedir();
		const lead = leadEvidence({
			env: process.env,
			cwd: ctx.cwd,
			home,
			hasUI: ctx.hasUI,
			mode: ctx.mode,
			tools: safely(() => pi.getAllTools(), []),
			systemPrompt: safely(() => ctx.getSystemPrompt(), undefined),
		});
		if (!lead.ok) throw new Error(`NEEDS_LEAD: ${lead.missing}`);
		const current = await refreshed(ctx);
		if (current.kind !== "active") {
			throw new Error(`NEEDS_HUMAN: the sandbox is not active (${current.kind === "blocked" ? current.reason : current.kind})`);
		}
		const access: GrantAccess = params.access ?? "read";
		const check = checkLeadGrant(
			{ path: params.path, access },
			{
				home,
				env: process.env,
				realpath: realPath,
				exists: fs.existsSync,
				platform: process.platform,
				ownGitCommon: current.common,
				nonoDir: path.dirname(safely(() => realPath(current.nonoPath), current.nonoPath)),
			},
		);
		if (!check.ok) throw new Error(`refused: ${check.reason}`);
		const existing = (current.input.leadGrants ?? []).find((g) => g.path === check.path);
		if (existing?.access === "write") return grantResult(`already granted write ${check.path}`, check.path);
		if (existing && access === "read") return grantResult(`already granted ${check.path}`, check.path);
		// Linux cannot protect anything inside a granted folder, so its write grants end on their own.
		const timed = access === "write" && process.platform === "linux";
		const next: LeadGrant = { path: check.path, reason: oneLine(params.reason), access, ...(timed ? { expiresAt: Date.now() + LINUX_WRITE_TTL_MS } : {}) };
		state = await commitProbedGrant(current, next);
		const ends = timed ? "; ends after 60 minutes" : "";
		ctx.ui.notify(`sandbox grant: bash may now ${access} ${next.path} (${next.reason})${ends}`, "warning");
		updateStatus(ctx);
		pi.appendEntry("sandbox-grant", { path: next.path, access, reason: next.reason, expiresAt: next.expiresAt, at: new Date().toISOString() });
		return grantResult(`granted ${access} ${next.path}${timed ? " (ends after 60 minutes)" : ""}`, next.path);
	}

	pi.registerTool({
		name: "sandbox_grant",
		label: "sandbox grant (lead only)",
		description:
			"Lead only. Call only for a path named in an `Operation not permitted` you just read and the task needs. Access is read by default; ask for write only when that error came from a write. Bash-only, until the session ends. macOS: a write grant names one git checkout (or a folder inside it) under ~/Projects or ~/orca/workspaces; .git, .pi and .claude inside it stay read-only. Linux: read and write only inside ~/server; refused if the folder holds a plain dotenv file, or (write) a .git, .pi or .claude; re-checked before every command; a write grant ends after 60 minutes. Linux: a read grant cannot run files there; a write grant can.",
		promptGuidelines: ["Call sandbox_grant only for a path named in an `Operation not permitted` you just read and that the task needs; use access write only for a write that failed. A grant is reachable from bash only."],
		executionMode: "sequential",
		parameters: Type.Object(
			{
				path: Type.String(),
				access: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("write")])),
				reason: Type.String({ minLength: 3 }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return grantAccess(params, ctx);
		},
	});

	function report(ctx: ExtensionContext): void {
		const line = describeState(state);
		if (!line) return;
		ctx.ui?.setStatus(STATUS_KEY, line.status);
		const notices = [...(line.notice ? [line.notice] : []), ...(line.extraNotices ?? [])];
		for (const notice of notices) {
			ctx.ui?.notify(notice, line.level);
			if (!ctx.hasUI) process.stderr.write(`${notice}\n`);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		removeProfileFile();
		// Calls already waiting hold the pending promise, so only a settled one is replaced.
		if (state.kind !== "pending") {
			state = { kind: "pending" };
			ready = new Promise<void>((resolve) => {
				markReady = resolve;
			});
		}
		try {
			state = await start(ctx);
		} catch (error) {
			state = blocked(errorMessage(error));
		}
		markReady();
		report(ctx);
	});

	pi.on("session_shutdown", async () => {
		removeProfileFile();
		if (state.kind === "active") state = blocked("session ended");
	});

	pi.registerCommand("sandbox", {
		description: "Show the bash sandbox state and the session's nono profile",
		handler: async (_args, ctx) => {
			if (state.kind !== "active") {
				const line = state.kind === "off" ? "sandbox OFF (--no-sandbox)" : blockedMessage(state.kind === "blocked" ? state.reason : "starting");
				ctx.ui.notify(line, "info");
				return;
			}
			const s = state;
			const access: WorkdirAccess = s.input.access;
			// Dynamic import: a missing module must only spoil this line, never stop the sandbox from loading.
			const allowlist = await loadAllowlist();
			const localPaths = piLocalPaths(s.local);
			const lines = [
				`Sandbox active (nono ${s.version}: ${s.nonoPath})`,
				`Profile: ${s.profilePath}`,
				access === "none" ? `Project access: no project access (${s.accessReason ?? s.cwd})` : `Project access: read-write (${s.cwd})`,
				`Unix sockets: ${s.input.sockets.join(", ") || "(none)"}`,
				`Orca runtime: ${orcaSummary(s)}`,
				s.local ? `pi-local.json: loaded ${s.localFile}` : `pi-local.json: not present (${s.localFile})`,
				...localPaths.map((p) => `  ${p}`),
				s.docker.ok ? `Docker config: rendered (${s.docker.detail})` : `Docker config: not rendered: ${s.docker.detail}`,
				...leadGrantLines(s.input.leadGrants ?? []),
				`Git write-protect: ${s.input.gitRules.length > 0 ? `${s.input.gitRules.length} rules (macOS)` : "none"}`,
				gitGuardSummary(process.platform, s.input.sshAgent, allowlist),
				"Denied path? nono why --self --path <path> --op read",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
