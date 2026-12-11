// docker-guard: nono's exec intercept runs this (through .pi/bin/guard) inside the docker
// command sandbox with docker's own arguments. It checks them with docker-policy.ts, then runs
// the real docker binary or prints `docker refused: <reason>` and exits 126. Every error refuses
// (fail closed). Compose config read for checking is never printed: it holds secrets.
//
// Docker runs with DOCKER_CONFIG = <agentDir>/sandbox-run/docker-config, a copy of ~/.docker/config.json
// without credential stores or helpers: no keychain is reachable, public pulls are anonymous, and a
// private registry ends with a NEEDS_HUMAN line. A human renders that copy outside the sandbox:
//   node <agentDir>/security/docker-guard-cli.ts --render-docker-config [--source <dir>] [--out <dir>]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as Policy from "./docker-policy.ts";
import { createGuard, exitWith, runIfEntry, toolArgs } from "./guard-harness.ts";

const guard = createGuard("docker");
const CLI_PATH = fileURLToPath(import.meta.url);
const AGENT_DIR = path.resolve(path.dirname(CLI_PATH), "..");
const CONFIG_DIR = path.join(AGENT_DIR, "sandbox-run", "docker-config");
// Linked into the rendered folder so the Docker Desktop context, compose/buildx plugins and buildx
// state keep working (buildx writes there; the docker sandbox may write ~/.docker/buildx).
const LINKED_DIRS = ["contexts", "cli-plugins", "buildx"];
// Absolute candidates only: a PATH lookup would hit nono's docker shim and loop back here.
// User-writable locations (for example ~/.docker/bin) are left out on purpose. The Docker.app path
// comes first: the docker command sandbox can read it, but not /usr/local/bin.
const REAL_DOCKER: Record<Policy.DockerHost, string[]> = {
	mac: ["/Applications/Docker.app/Contents/Resources/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"],
	server: ["/usr/bin/docker", "/usr/local/bin/docker"],
};
// Variables that would point docker or compose somewhere the checker did not look.
const DROP_ENV = /^(DOCKER_(HOST|CONTEXT|CONFIG|TLS_VERIFY|CERT_PATH)|COMPOSE_.*)$/;
const STDERR_TAIL = 64 * 1024;

function toCaller(fd: number, text: string | Buffer): void {
	if (typeof text === "string") fs.writeSync(fd, text);
	else fs.writeSync(fd, text);
}

// realpath that also works for paths that do not exist yet: resolve the nearest existing parent.
function realish(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		const parent = path.dirname(p);
		return parent === p ? p : path.join(realish(parent), path.basename(p));
	}
}

// True when this process may create a folder in dir. Inside nono that is a kernel-enforced proof:
// the docker command sandbox may write only the session workdir (and ~/.docker/buildx).
function writable(dir: string): boolean {
	try {
		fs.rmdirSync(fs.mkdtempSync(path.join(dir, ".docker-guard-")));
		return true;
	} catch {
		return false;
	}
}

// The workdir is the process cwd (the caller's cwd, kept by nono), and only if this process can
// write it: then it is the session workdir or a folder inside it. nono refuses $WORKDIR in intercept
// args and passes no workdir variable; an argument or variable from the caller is never trusted.
function resolveWorkdir(): { workdir?: string; why: string } {
	let cwd: string;
	try {
		cwd = realish(process.cwd());
	} catch {
		return { why: "cwd unreadable" };
	}
	if (cwd === "/") return { why: "cwd is /" };
	if (!writable(cwd)) return { why: `cwd ${cwd} is not writable by the docker sandbox` };
	return { workdir: cwd, why: "" };
}

function cleanEnv(policy: typeof Policy): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!DROP_ENV.test(k)) env[k] = v;
	env.DOCKER_CONFIG = CONFIG_DIR;
	env.PATH = policy.sandboxPath(CONFIG_DIR);
	return env;
}

function listDir(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

function hostOf(platform: string): Policy.DockerHost | undefined {
	return platform === "darwin" ? "mac" : platform === "linux" ? "server" : undefined;
}

// The volumes the daemon knows. undefined means the list could not be read: the caller fails closed.
function realListVolumes(docker: string, env: NodeJS.ProcessEnv): Set<string> | undefined {
	const res = spawnSync(docker, ["volume", "ls", "--format", "{{.Name}}"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
	if (res.error || res.status !== 0) return undefined;
	return new Set((res.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean));
}

/**
 * Refuses a named-volume mount whose volume does not exist, or whose list could not be read
 * (fail closed): mounting a missing named volume makes the daemon create it, even read-only.
 * The volume list is injected so tests never reach the daemon; nothing to check → no daemon call.
 */
export function checkNamedVolumes(policy: typeof Policy, argv: string[], listVolumes: () => Set<string> | undefined): string | undefined {
	const names = policy.runNamedVolumes(argv);
	if (names.length === 0) return undefined;
	const existing = listVolumes();
	const missing = names.filter((name) => !existing?.has(name));
	if (existing === undefined) return `volume list could not be checked; mounting ${missing.join(", ")} might create it — run docker volume ls yourself, or create the volume on purpose`;
	if (missing.length > 0) return `volume ${missing.join(", ")} does not exist; mounting it would create it — use the full compose name (docker volume ls), or create it on purpose`;
	return undefined;
}

/**
 * The `--check` decision: walk a real call's policy path up to the first command it would run and
 * report that decision. It runs nothing: no daemon call, no docker binary (it does read the cwd and
 * resolve symlinks for the policy's path checks). Undecided means the real call would first ask
 * the daemon (a compose verb needing the resolved config).
 */
export function explainCheck(policy: typeof Policy, argv: string[], workdir: string, host: Policy.DockerHost): { text: string; code: number } {
	const decision = policy.checkDockerArgs(argv, workdir, host, undefined, { cwd: process.cwd(), realpath: realish });
	if (decision.allow) return { text: "allowed", code: 0 };
	if (decision.reason === policy.COMPOSE_CONFIG_NEEDED) return { text: `undecided without the daemon: ${decision.reason}`, code: 125 };
	return { text: `docker refused: ${decision.reason}`, code: 126 };
}

/** The filesystem bits the pre-spawn checks need; injected so tests cover each check. */
export interface PreSpawnFs {
	exists: (p: string) => boolean;
	listDir: (dir: string) => string[];
}

/**
 * The checks a real call makes before its first spawn: the rendered docker config, a real docker
 * binary, and no credential helper on the sandbox PATH. Returns the refusal reason the real path
 * would give, or the docker binary it found. Both the real path and `--check` call this.
 */
export function preSpawnRefusal(policy: typeof Policy, host: Policy.DockerHost, fs: PreSpawnFs): { reason: string } | { docker: string } {
	if (!fs.exists(path.join(CONFIG_DIR, "config.json"))) {
		return { reason: `NEEDS_HUMAN: docker config not rendered — run node ${CLI_PATH} --render-docker-config outside the sandbox` };
	}
	const docker = REAL_DOCKER[host].find((p) => fs.exists(p));
	if (!docker) return { reason: `real docker binary not found (looked in ${REAL_DOCKER[host].join(", ")})` };
	const helpers = policy.credentialHelpersIn(policy.sandboxPath(CONFIG_DIR), fs.listDir);
	if (helpers.length) return { reason: `NEEDS_HUMAN: credential helper on the sandbox PATH (${helpers.join(", ")}); docker would call it for every pull` };
	return { docker };
}

/**
 * The full `--check` decision, in the order a real call makes it: the policy walk, then the checks
 * before the first spawn (rendered config, docker binary, credential helper), then the questions
 * only the daemon can answer (a compose config to render, a named-volume list). Runs nothing.
 */
export function explainCheckWithPreSpawn(policy: typeof Policy, argv: string[], workdir: string, host: Policy.DockerHost, fs: PreSpawnFs): { text: string; code: number } {
	const decision = explainCheck(policy, argv, workdir, host);
	if (decision.code === 126) return decision;
	const pre = preSpawnRefusal(policy, host, fs);
	if ("reason" in pre) return { text: `docker refused: ${pre.reason}`, code: 126 };
	if (decision.code === 125) return decision;
	const names = policy.runNamedVolumes(argv);
	if (names.length > 0) return { text: `undecided without the daemon: named volume(s) ${names.join(", ")} must exist (docker volume ls)`, code: 125 };
	return decision;
}

/** The tail of a child's stderr, bounded like the streaming tail. */
const stderrTail = (text: string): string => text.slice(-STDERR_TAIL);

/**
 * Reads the resolved compose config a container-creating verb needs. The spawn is injected so tests
 * never reach the daemon or the real docker binary; a failed child refuses with the tail of its
 * stderr, so the reason says what docker said.
 */
export function readComposeConfig(
	policy: typeof Policy,
	argv: string[],
	runConfig: (args: string[]) => { status: number | null; stdout: string; stderr: string },
): { config: unknown } | { reason: string } {
	const configArgs = policy.composeConfigArgs(argv);
	if (!configArgs) return { reason: policy.COMPOSE_CONFIG_NEEDED };
	const res = runConfig(configArgs);
	if (res.status !== 0) return { reason: `docker compose config failed (exit ${res.status ?? "signal"}): ${stderrTail(res.stderr)}` };
	try {
		return { config: JSON.parse(res.stdout) };
	} catch {
		return { reason: "docker compose config did not return JSON" };
	}
}

function flagValue(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
}

// Writes the sandbox's docker config. Prints the output folder only, never the config.
function renderDockerConfig(policy: typeof Policy, args: string[]): number {
	const source = path.resolve(flagValue(args, "--source") ?? path.join(os.homedir(), ".docker"));
	const out = path.resolve(flagValue(args, "--out") ?? CONFIG_DIR);
	const sourceFile = path.join(source, "config.json");
	let original: unknown = {};
	if (fs.existsSync(sourceFile)) {
		try {
			original = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
		} catch {
			toCaller(guard.caller.errFd, `render failed: ${sourceFile} is not valid JSON\n`);
			return 1;
		}
	}
	fs.mkdirSync(out, { recursive: true, mode: 0o700 });
	fs.chmodSync(out, 0o700);
	const tmp = path.join(out, `.config.json.${process.pid}`);
	fs.writeFileSync(tmp, `${JSON.stringify(policy.sandboxDockerConfig(original), null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, path.join(out, "config.json"));
	for (const name of LINKED_DIRS) {
		const target = path.join(source, name);
		const link = path.join(out, name);
		fs.rmSync(link, { recursive: true, force: true });
		if (fs.existsSync(target)) fs.symlinkSync(target, link);
	}
	// The sandbox PATH's own folder: a docker link only, for compose/buildx calling `docker` by name.
	const bin = path.join(out, "bin");
	fs.rmSync(bin, { recursive: true, force: true });
	fs.mkdirSync(bin, { mode: 0o700 });
	const host = hostOf(process.platform);
	const docker = host ? REAL_DOCKER[host].find((p) => fs.existsSync(p)) : undefined;
	if (docker) fs.symlinkSync(fs.realpathSync(docker), path.join(bin, "docker"));
	toCaller(guard.caller.outFd, `rendered ${out}\n`);
	return 0;
}

// Streams docker's stderr through and keeps its tail, so a registry auth failure can be named.
function runWatchingStderr(docker: string, argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null; tail: string }> {
	return new Promise((resolve, reject) => {
		guard.markDecided();
		const child = spawn(docker, argv, { env, stdio: [guard.caller.inFd, guard.caller.outFd, "pipe"] });
		let tail = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			toCaller(guard.caller.errFd, chunk);
			tail = (tail + chunk.toString("utf8")).slice(-STDERR_TAIL);
		});
		child.on("error", reject);
		child.on("close", (code, signal) => resolve({ code, signal, tail }));
	});
}

async function main(policy: typeof Policy): Promise<number> {
	const argv = toolArgs();
	if (argv[0] === "--check") {
		// Explain mode: walk a real call's path up to the first command it would run, and print
		// that decision instead of running anything.
		const host = hostOf(process.platform);
		if (!host) return guard.refuse(`unsupported platform ${process.platform}`);
		const { workdir, why } = resolveWorkdir();
		if (!workdir) return guard.refuse(`workdir unknown (${why})`);
		const result = explainCheckWithPreSpawn(policy, argv.slice(argv[1] === "--" ? 2 : 1), workdir, host, { exists: fs.existsSync, listDir });
		guard.markDecided();
		toCaller(guard.caller.outFd, `${result.text}\n`);
		return result.code;
	}
	if (argv[0] === "--render-docker-config") {
		guard.markDecided();
		return renderDockerConfig(policy, argv.slice(1));
	}

	const host = hostOf(process.platform);
	if (!host) return guard.refuse(`unsupported platform ${process.platform}`);
	const { workdir, why } = resolveWorkdir();
	if (!workdir) return guard.refuse(`workdir unknown (${why})`);
	const options = { cwd: process.cwd(), realpath: realish };

	let decision = policy.checkDockerArgs(argv, workdir, host, undefined, options);
	if (!decision.allow && decision.reason !== policy.COMPOSE_CONFIG_NEEDED) return guard.refuse(decision.reason);

	const pre = preSpawnRefusal(policy, host, { exists: fs.existsSync, listDir });
	if ("reason" in pre) return guard.refuse(pre.reason);
	const realDocker = fs.realpathSync(pre.docker);
	const env = cleanEnv(policy);

	if (!decision.allow) {
		const read = readComposeConfig(policy, argv, (args) => spawnSync(realDocker, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
		if ("reason" in read) return guard.refuse(read.reason);
		decision = policy.checkDockerArgs(argv, workdir, host, read.config, options);
		if (!decision.allow) return guard.refuse(decision.reason);
	}

	const volumeReason = checkNamedVolumes(policy, argv, () => realListVolumes(realDocker, env));
	if (volumeReason) return guard.refuse(volumeReason);

	if (policy.mayPull(argv)) {
		const run = await runWatchingStderr(realDocker, argv, env);
		if (run.code !== 0 && policy.privateRegistryHint(run.tail)) toCaller(guard.caller.errFd, `${policy.PRIVATE_REGISTRY_REASON}\n`);
		return exitWith(run.code, run.signal);
	}
	return guard.run(realDocker, argv, { env });
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
runIfEntry(guard, import.meta.url, () => import(new URL("./docker-policy.ts", import.meta.url).href).then((policy: typeof Policy) => main(policy)));
