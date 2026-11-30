// docker-guard: nono's exec intercept runs this (through .pi/bin/docker-guard) inside the docker
// command sandbox with docker's own arguments. It checks them with docker-policy.ts, then runs
// the real docker binary or prints `docker refused: <reason>` and exits 126. Every error refuses
// (fail closed). Compose config read for checking is never printed: it holds secrets.
//
// Docker runs with DOCKER_CONFIG = <agentDir>/sandbox-run/docker-config, a copy of ~/.docker/config.json
// without credential stores or helpers: no keychain is reachable, public pulls are anonymous, and a
// private registry ends with a NEEDS_HUMAN line. A human renders that copy outside the sandbox:
//   node <agentDir>/security/docker-guard-cli.ts --render-docker-config [--source <dir>] [--out <dir>]
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as Policy from "./docker-policy.ts";

const REFUSED = 126;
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

// Where the caller's stdio is. The launcher moves it to fd 3-5 (node aborts at start-up when it cannot
// stat fd 0-2) and says so; started any other way (the human's --render-docker-config), it is fd 0-2.
const MOVED = process.env.PI_GUARD_STDIO_MOVED === "1";
const CALLER: { stdio: StdioOptions; inFd: number; outFd: number; errFd: number } = MOVED
	? { stdio: [3, 4, 5], inFd: 3, outFd: 4, errFd: 5 }
	: { stdio: "inherit", inFd: 0, outFd: 1, errFd: 2 };

let decided = false;
// Tells the launcher this checker reached a verdict, so node's exit code is the verdict's and not a crash.
// fd 6 is closed right after, so docker never holds the launcher's pipe open.
function markDecided(): void {
	if (decided || !MOVED) return;
	decided = true;
	try {
		fs.writeSync(6, "decided\n");
		fs.closeSync(6);
	} catch {
		// No fd 6: the launcher then reports a crash and refuses, which is the safe side.
	}
}

function toCaller(fd: number, text: string | Buffer): void {
	if (typeof text === "string") fs.writeSync(fd, text);
	else fs.writeSync(fd, text);
}

function refuse(reason: string): number {
	markDecided();
	toCaller(CALLER.errFd, `docker refused: ${reason}\n`);
	return REFUSED;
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
			toCaller(CALLER.errFd, `render failed: ${sourceFile} is not valid JSON\n`);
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
	toCaller(CALLER.outFd, `rendered ${out}\n`);
	return 0;
}

// Streams docker's stderr through and keeps its tail, so a registry auth failure can be named.
function runWatchingStderr(docker: string, argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null; tail: string }> {
	return new Promise((resolve, reject) => {
		markDecided();
		const child = spawn(docker, argv, { env, stdio: [CALLER.inFd, CALLER.outFd, "pipe"] });
		let tail = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			toCaller(CALLER.errFd, chunk);
			tail = (tail + chunk.toString("utf8")).slice(-STDERR_TAIL);
		});
		child.on("error", reject);
		child.on("close", (code, signal) => resolve({ code, signal, tail }));
	});
}

function exitWith(code: number | null, signal: NodeJS.Signals | null): number {
	if (signal) {
		process.kill(process.pid, signal);
		return 128;
	}
	return code ?? 1;
}

async function main(policy: typeof Policy): Promise<number> {
	const argv = process.argv.slice(2);
	if (argv[0] === "--") argv.shift();
	if (argv[0] === "--render-docker-config") {
		markDecided();
		return renderDockerConfig(policy, argv.slice(1));
	}

	const host = hostOf(process.platform);
	if (!host) return refuse(`unsupported platform ${process.platform}`);
	const { workdir, why } = resolveWorkdir();
	if (!workdir) return refuse(`workdir unknown (${why})`);
	const options = { cwd: process.cwd(), realpath: realish };

	let decision = policy.checkDockerArgs(argv, workdir, host, undefined, options);
	if (!decision.allow && decision.reason !== policy.COMPOSE_CONFIG_NEEDED) return refuse(decision.reason);

	if (!fs.existsSync(path.join(CONFIG_DIR, "config.json"))) {
		return refuse(`NEEDS_HUMAN: docker config not rendered — run node ${CLI_PATH} --render-docker-config outside the sandbox`);
	}
	const docker = REAL_DOCKER[host].find((p) => fs.existsSync(p));
	if (!docker) return refuse(`real docker binary not found (looked in ${REAL_DOCKER[host].join(", ")})`);
	const realDocker = fs.realpathSync(docker);
	const env = cleanEnv(policy);
	const helpers = policy.credentialHelpersIn(env.PATH ?? "", listDir);
	if (helpers.length) {
		return refuse(`NEEDS_HUMAN: credential helper on the sandbox PATH (${helpers.join(", ")}); docker would call it for every pull`);
	}

	if (!decision.allow) {
		const configArgs = policy.composeConfigArgs(argv);
		if (!configArgs) return refuse(decision.reason);
		const res = spawnSync(realDocker, configArgs, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
		if (res.status !== 0) return refuse(`docker compose config failed (exit ${res.status ?? "signal"}); run it yourself to see why`);
		let config: unknown;
		try {
			config = JSON.parse(res.stdout);
		} catch {
			return refuse("docker compose config did not return JSON");
		}
		decision = policy.checkDockerArgs(argv, workdir, host, config, options);
		if (!decision.allow) return refuse(decision.reason);
	}

	if (policy.mayPull(argv)) {
		const run = await runWatchingStderr(realDocker, argv, env);
		if (run.code !== 0 && policy.privateRegistryHint(run.tail)) toCaller(CALLER.errFd, `${policy.PRIVATE_REGISTRY_REASON}\n`);
		return exitWith(run.code, run.signal);
	}
	markDecided();
	const run = spawnSync(realDocker, argv, { env, stdio: CALLER.stdio });
	if (run.error) return refuse(`could not start docker: ${run.error.message}`);
	return exitWith(run.status, run.signal);
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
import(new URL("./docker-policy.ts", import.meta.url).href)
	.then((policy: typeof Policy) => main(policy))
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		process.exitCode = refuse(`checker failed: ${error instanceof Error ? error.message : String(error)}`);
	});
