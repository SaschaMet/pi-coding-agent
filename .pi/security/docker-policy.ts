// Allow-list for the `docker` command that nono routes through docker-guard. Pure: no I/O.
// The argv is the one after `docker`. A form is allowed only when every flag is known; anything
// else is refused with a reason the agent can act on. Mac: everyday Docker minus host takeover.
// Server: compose lifecycle in the project plus ps/logs/pull; the rest is a human step (NEEDS_HUMAN).
// Env-reading forms (inspect, compose config, exec … env) are deliberately not refused: they are
// easy to bypass, and the leak is accepted in the spec's risk table.
import path from "node:path";

export type DockerHost = "mac" | "server";
export type DockerDecision = { allow: true } | { allow: false; reason: string };
export interface CheckOptions {
	/** Directory the docker call runs in; relative paths resolve against it (default: workdir). */
	cwd?: string;
	/** Resolves symlinks; the CLI passes a filesystem-backed one, tests a fake. Default: identity. */
	realpath?: (p: string) => string;
}

export const PRIVATE_REGISTRY_REASON = "NEEDS_HUMAN: docker login/pull for private registries runs outside the sandbox";
export const COMPOSE_CONFIG_NEEDED =
	"compose config unavailable: docker-guard needs the resolved compose config to check this verb";
const EXTEND = "ask the human to extend docker-policy";
const ALLOW: DockerDecision = { allow: true };

const refuse = (reason: string): DockerDecision => ({ allow: false, reason });
const humanOnly = (action: string): DockerDecision => refuse(`NEEDS_HUMAN: docker ${action} — human-only on the server`);

type FlagKind = "bool" | "value";
type FlagTable = Record<string, FlagKind>;
type Parsed = { flags: [string, string | undefined][]; positionals: string[]; rest: string[] };
interface FlagSpec {
	table: FlagTable;
	refused?: Record<string, string>;
	/** false: the first positional ends option parsing (run/exec: the rest is the container's command). */
	interspersed: boolean;
}

interface Ctx {
	host: DockerHost;
	workdir: string;
	cwd: string;
	real: (p: string) => string;
}

function table(bools: string[], values: string[]): FlagTable {
	const t: FlagTable = {};
	for (const b of bools) t[b] = "bool";
	for (const v of values) t[v] = "value";
	return t;
}

// Parses docker/cobra-style flags: `--flag value`, `--flag=value`, `-abc` clusters, `-evalue`.
function parseFlags(args: string[], spec: FlagSpec, what: string): Parsed | DockerDecision {
	const out: Parsed = { flags: [], positionals: [], rest: [] };
	for (let i = 0; i < args.length; i++) {
		const tok = args[i];
		if (tok === "--") {
			out.rest = args.slice(i + 1);
			break;
		}
		if (tok.startsWith("--")) {
			const eq = tok.indexOf("=");
			const name = eq === -1 ? tok : tok.slice(0, eq);
			if (spec.refused?.[name]) return refuse(spec.refused[name]);
			const kind = spec.table[name];
			if (!kind) return refuse(`unknown ${what} flag ${name}; ${EXTEND}`);
			let value = eq === -1 ? undefined : tok.slice(eq + 1);
			if (kind === "value" && value === undefined) {
				if (i + 1 >= args.length) return refuse(`${what} flag ${name} needs a value`);
				value = args[++i];
			}
			out.flags.push([name, value]);
			continue;
		}
		if (tok.startsWith("-") && tok.length > 1) {
			for (let j = 1; j < tok.length; j++) {
				const name = `-${tok[j]}`;
				if (spec.refused?.[name]) return refuse(spec.refused[name]);
				const kind = spec.table[name];
				if (!kind) return refuse(`unknown ${what} flag ${name}; ${EXTEND}`);
				if (kind === "value") {
					let value = tok.slice(j + 1);
					if (value.startsWith("=")) value = value.slice(1);
					if (!value) {
						if (i + 1 >= args.length) return refuse(`${what} flag ${name} needs a value`);
						value = args[++i];
					}
					out.flags.push([name, value]);
					break;
				}
				out.flags.push([name, undefined]);
			}
			continue;
		}
		if (!spec.interspersed) {
			out.positionals.push(tok);
			out.rest = args.slice(i + 1);
			break;
		}
		out.positionals.push(tok);
	}
	return out;
}

function isDecision<T extends object>(x: T | DockerDecision): x is DockerDecision {
	return "allow" in x;
}

function within(child: string, parent: string): boolean {
	if (parent === "/") return true;
	return child === parent || child.startsWith(`${parent}/`);
}

// A host path is safe only when its real location (symlinks followed) stays inside the workdir.
function hostPathInside(p: string, ctx: Ctx): boolean {
	return within(ctx.real(path.resolve(ctx.cwd, p)), ctx.workdir);
}

function pathCheck(p: string, ctx: Ctx, what: string): DockerDecision {
	return hostPathInside(p, ctx) ? ALLOW : refuse(`${what} ${p} is outside the project folder; the guard reads only the project folder and a sandbox_grant does not reach it`);
}

// The sandbox denies writes to these folders because code planted there runs later outside it. The
// daemon runs outside the sandbox, so a bind mount of one would be a write path around that rule.
// Mounting the whole project still passes: refusing it would break everyday Docker use.
const PROTECTED_DIRS = [".git", ".pi", ".claude"];

// Macs ignore case on disk, so compare lowercased; the path is already resolved (.. and symlinks).
function inProtectedDir(p: string, ctx: Ctx): string | undefined {
	const resolved = ctx.real(path.resolve(ctx.cwd, p)).toLowerCase();
	const work = ctx.workdir.toLowerCase();
	return PROTECTED_DIRS.find((d) => within(resolved, path.posix.join(work, d)));
}

// A host path that a mount exposes to the container: inside the workdir and outside the protected folders.
function mountCheck(p: string, ctx: Ctx, what: string): DockerDecision {
	const r = pathCheck(p, ctx, what);
	if (!r.allow) return r;
	const dir = inProtectedDir(p, ctx);
	return dir ? refuse(`${what} ${p} is inside the project's protected ${dir} folder`) : ALLOW;
}

const NAMED_VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

// -v src:dst[:opts] — a named or anonymous volume, or a bind whose source must stay in the workdir.
function checkVolume(spec: string, ctx: Ctx): DockerDecision {
	const parts = spec.split(":");
	if (parts.length === 1) return ALLOW;
	const src = parts[0];
	if (!src) return refuse(`volume ${spec} has no source`);
	if (NAMED_VOLUME.test(src)) return ALLOW;
	return mountCheck(src, ctx, "bind source");
}

/** The `key=value` fields of a `--mount` spec, in order; a field without `=` has an empty value. */
function parseMountFields(spec: string): [string, string][] {
	return spec.split(",").map((field) => {
		const eq = field.indexOf("=");
		return eq === -1 ? ([field, ""] as [string, string]) : ([field.slice(0, eq), field.slice(eq + 1)] as [string, string]);
	});
}

/** The `src`/`source` of a `--mount type=volume,…` spec when it is a named volume, else undefined. */
function namedMountSource(spec: string): string | undefined {
	let type = "volume";
	let source = "";
	for (const [key, val] of parseMountFields(spec)) {
		if (key === "type") type = val;
		if (key === "src" || key === "source") source = val;
	}
	return type === "volume" && NAMED_VOLUME.test(source) ? source : undefined;
}

/**
 * The named-volume sources a `docker run`/`create` would mount: mounting a missing one makes the
 * daemon create it, even read-only. Pure: the CLI lists the volumes and refuses what is missing.
 * Anonymous volumes, bind sources, compose verbs and any other subcommand yield no names.
 */
export function runNamedVolumes(argv: string[]): string[] {
	const g = parseFlags(argv, GLOBAL, "docker");
	if (isDecision(g) || !g.positionals.length) return [];
	const [sub, args] = normalize(g.positionals[0], g.rest);
	if (sub !== "run" && sub !== "create") return [];
	const p = parseFlags(args, RUN, sub);
	if (isDecision(p)) return [];
	const names: string[] = [];
	for (const [name, value = ""] of p.flags) {
		if (name === "-v" || name === "--volume") {
			// A bare `-v NAME` (no colon) is collected here as a named volume even though checkVolume
			// lets it through as anonymous: docker rejects a bare name, and checking it fails closed.
			const src = value.split(":")[0];
			if (NAMED_VOLUME.test(src)) names.push(src);
		} else if (name === "--mount") {
			const source = namedMountSource(value);
			if (source) names.push(source);
		}
	}
	return names;
}

// The daemon passes a volume device to mount(2) as is and resolves a relative one against its own
// cwd (/), so only an absolute device inside the workdir is safe.
function checkDevice(device: string, ctx: Ctx, what: string): DockerDecision {
	if (!path.isAbsolute(device)) return refuse(`${what} device ${device} must be an absolute path inside the project folder`);
	return mountCheck(device, ctx, `${what} device`);
}

const MOUNT_KEYS = new Set([
	"type", "src", "source", "dst", "destination", "target", "readonly", "ro", "volume-opt",
	"bind-propagation", "bind-recursive", "tmpfs-size", "tmpfs-mode", "consistency",
	"volume-driver", "volume-subpath", "volume-nocopy",
]);

function checkMount(spec: string, ctx: Ctx): DockerDecision {
	let type = "volume";
	let source = "";
	const devices: string[] = [];
	for (const [key, value] of parseMountFields(spec)) {
		if (!MOUNT_KEYS.has(key)) return refuse(`unknown --mount key ${key}; ${EXTEND}`);
		if (key === "type") type = value;
		if (key === "src" || key === "source") source = value;
		if (key === "volume-driver" && value !== "local") return refuse(`--mount volume-driver ${value} is not allowed`);
		if (key === "volume-opt") {
			const opt = value.indexOf("=");
			if (opt !== -1 && value.slice(0, opt) === "device") devices.push(value.slice(opt + 1));
		}
	}
	if (type === "bind") return source ? mountCheck(source, ctx, "bind source") : refuse("--mount type=bind has no source");
	if (type === "volume") {
		for (const d of devices) {
			const r = checkDevice(d, ctx, "--mount volume-opt");
			if (!r.allow) return r;
		}
		return ALLOW;
	}
	if (type === "tmpfs") return ALLOW;
	return refuse(`--mount type=${type} is not allowed`);
}

const TAKEOVER: Record<string, string> = {
	"--privileged": "--privileged gives the container the host",
	"--cap-add": "--cap-add widens the container's kernel rights",
	"--device": "--device passes a host device into the container",
	"--device-cgroup-rule": "--device-cgroup-rule opens host devices",
	"--security-opt": "--security-opt can switch off the container's confinement",
	"--volumes-from": "--volumes-from copies another container's mounts",
	"--pid": "--pid shares a process namespace",
	"--ipc": "--ipc shares an IPC namespace",
	"--uts": "--uts shares a UTS namespace",
	"--userns": "--userns changes user-namespace isolation",
	"--cgroupns": "--cgroupns shares a cgroup namespace",
	"--cgroup-parent": "--cgroup-parent moves the container's cgroup",
};

const RUN: FlagSpec = {
	interspersed: false,
	refused: TAKEOVER,
	table: table(
		["-d", "--detach", "--rm", "-i", "--interactive", "-t", "--tty", "--init", "--read-only", "-P", "--publish-all", "-q", "--quiet", "--sig-proxy"],
		["-e", "--env", "--env-file", "-p", "--publish", "--name", "-w", "--workdir", "--network", "--net", "--network-alias",
			"-l", "--label", "-v", "--volume", "--mount", "--entrypoint", "-u", "--user", "--platform", "--pull", "--restart",
			"--hostname", "--add-host", "--expose", "--tmpfs", "-m", "--memory", "--cpus", "--shm-size", "--stop-signal",
			"--stop-timeout", "--dns", "--health-cmd", "--health-interval", "--health-retries", "--health-timeout", "--ulimit"],
	),
};

function checkNetwork(value: string): DockerDecision {
	if (value === "host") return refuse("--network host shares the host's network stack");
	if (value.startsWith("container:")) return refuse("--network container:<c> joins another container's network");
	return ALLOW;
}

function checkRunFlags(flags: Parsed["flags"], ctx: Ctx): DockerDecision {
	for (const [name, value = ""] of flags) {
		let r = ALLOW;
		if (name === "-v" || name === "--volume") r = checkVolume(value, ctx);
		else if (name === "--mount") r = checkMount(value, ctx);
		else if (name === "--env-file") r = pathCheck(value, ctx, "--env-file");
		else if (name === "--network" || name === "--net") r = checkNetwork(value);
		if (!r.allow) return r;
	}
	return ALLOW;
}

function runOrCreate(args: string[], ctx: Ctx, verb: string): DockerDecision {
	const p = parseFlags(args, RUN, verb);
	if (isDecision(p)) return p;
	if (!p.positionals.length) return refuse(`docker ${verb} needs an image`);
	return checkRunFlags(p.flags, ctx);
}

const EXEC: FlagSpec = {
	interspersed: false,
	refused: { "--privileged": TAKEOVER["--privileged"] },
	table: table(["-d", "--detach", "-i", "--interactive", "-t", "--tty"], ["-e", "--env", "--env-file", "-u", "--user", "-w", "--workdir", "--detach-keys"]),
};

function exec(args: string[], ctx: Ctx): DockerDecision {
	const p = parseFlags(args, EXEC, "exec");
	if (isDecision(p)) return p;
	if (!p.positionals.length) return refuse("docker exec needs a container");
	return checkRunFlags(p.flags, ctx);
}

const BUILD: FlagSpec = {
	interspersed: true,
	table: table(
		["--no-cache", "--pull", "-q", "--quiet", "--load"],
		["-t", "--tag", "-f", "--file", "--build-arg", "--target", "--platform", "--progress", "--label", "--network", "--cache-from"],
	),
};

function build(args: string[], ctx: Ctx): DockerDecision {
	const p = parseFlags(args, BUILD, "build");
	if (isDecision(p)) return p;
	if (p.positionals.length !== 1) return refuse("docker build needs exactly one context folder");
	for (const [name, value = ""] of p.flags) {
		if ((name === "-f" || name === "--file") && value !== "-") {
			const r = pathCheck(value, ctx, "Dockerfile");
			if (!r.allow) return r;
		}
		if (name === "--network" && value === "host") return refuse("--network host shares the host's network stack");
	}
	const context = p.positionals[0];
	if (context === "-") return refuse("docker build - (context from stdin) is not allowed; " + EXTEND);
	return pathCheck(context, ctx, "build context");
}

function cp(args: string[], ctx: Ctx): DockerDecision {
	const p = parseFlags(args, { interspersed: true, table: table(["-a", "--archive", "-L", "--follow-link", "-q", "--quiet"], []) }, "cp");
	if (isDecision(p)) return p;
	if (p.positionals.length !== 2) return refuse("docker cp needs a source and a destination");
	const hostSide = p.positionals.filter((x) => !/^[^/.][^:]*:/.test(x));
	if (hostSide.length !== 1) return refuse("docker cp needs exactly one container side");
	return hostSide[0] === "-" ? ALLOW : mountCheck(hostSide[0], ctx, "docker cp host path");
}

function volume(args: string[], ctx: Ctx): DockerDecision {
	const [sub, ...rest] = args;
	if (["ls", "list", "inspect", "rm", "remove", "prune"].includes(sub)) return ALLOW;
	if (sub !== "create") return refuse(`docker volume ${sub ?? ""} is not allowed; ${EXTEND}`);
	const p = parseFlags(rest, { interspersed: true, table: table([], ["-d", "--driver", "-o", "--opt", "--label", "--name"]) }, "volume create");
	if (isDecision(p)) return p;
	for (const [name, value = ""] of p.flags) {
		if ((name === "-d" || name === "--driver") && value !== "local") return refuse(`volume driver ${value} is not allowed`);
		if (name === "-o" || name === "--opt") {
			const eq = value.indexOf("=");
			if (eq !== -1 && value.slice(0, eq) === "device") {
				const r = checkDevice(value.slice(eq + 1), ctx, "volume");
				if (!r.allow) return r;
			}
		}
	}
	return ALLOW;
}

function network(args: string[]): DockerDecision {
	const [sub, ...rest] = args;
	if (["ls", "list", "inspect", "rm", "remove", "prune", "connect", "disconnect"].includes(sub)) return ALLOW;
	if (sub !== "create") return refuse(`docker network ${sub ?? ""} is not allowed; ${EXTEND}`);
	const p = parseFlags(rest, { interspersed: true, table: table(["--internal", "--attachable", "--ipv6"], ["-d", "--driver", "--label", "--subnet", "--gateway"]) }, "network create");
	if (isDecision(p)) return p;
	for (const [name, value = ""] of p.flags) {
		if ((name === "-d" || name === "--driver") && value !== "bridge") return refuse(`network driver ${value} is not allowed`);
	}
	return ALLOW;
}

// ---- compose ----

const COMPOSE_GLOBAL: FlagSpec = {
	interspersed: false,
	table: table(
		["--compatibility", "--dry-run", "--all-resources"],
		["-f", "--file", "-p", "--project-name", "--project-directory", "--profile", "--env-file", "--ansi", "--progress", "--parallel"],
	),
};

const COMPOSE_VERBS: Record<string, FlagSpec> = {
	up: {
		interspersed: true,
		table: table(
			["-d", "--detach", "--build", "--no-build", "--remove-orphans", "--force-recreate", "--no-recreate", "--no-deps", "--wait",
				"--quiet-pull", "--no-start", "-V", "--renew-anon-volumes", "--abort-on-container-exit", "--no-color", "--no-log-prefix",
				"--always-recreate-deps"],
			["--pull", "-t", "--timeout", "--wait-timeout", "--scale", "--exit-code-from", "--attach", "--no-attach"],
		),
	},
	down: { interspersed: true, table: table(["-v", "--volumes", "--remove-orphans"], ["--rmi", "-t", "--timeout"]) },
	ps: { interspersed: true, table: table(["-a", "--all", "-q", "--quiet", "--services"], ["--format", "--status", "--filter"]) },
	logs: {
		interspersed: true,
		table: table(["-f", "--follow", "-t", "--timestamps", "--no-color", "--no-log-prefix"], ["--tail", "-n", "--since", "--until", "--index"]),
	},
	pull: { interspersed: true, table: table(["-q", "--quiet", "--ignore-pull-failures", "--include-deps", "--ignore-buildable"], ["--policy"]) },
	restart: { interspersed: true, table: table(["--no-deps"], ["-t", "--timeout"]) },
	build: {
		interspersed: true,
		table: table(["--no-cache", "--pull", "-q", "--quiet", "--with-dependencies"], ["--build-arg", "--progress", "-m", "--memory"]),
	},
	// Mac only from here.
	start: { interspersed: true, table: table([], []) },
	stop: { interspersed: true, table: table([], ["-t", "--timeout"]) },
	rm: { interspersed: true, table: table(["-f", "--force", "-s", "--stop", "-v", "--volumes"], []) },
	create: { interspersed: true, table: table(["--build", "--no-build", "--force-recreate", "--no-recreate", "--remove-orphans"], ["--pull", "--scale"]) },
	exec: {
		interspersed: false,
		refused: { "--privileged": TAKEOVER["--privileged"] },
		table: table(["-d", "--detach", "-T", "--no-TTY", "-i", "--interactive", "-t", "--tty"], ["-e", "--env", "-u", "--user", "-w", "--workdir", "--index"]),
	},
	run: {
		interspersed: false,
		refused: { "--cap-add": TAKEOVER["--cap-add"], "--privileged": TAKEOVER["--privileged"] },
		table: table(
			["--rm", "-d", "--detach", "-T", "--no-TTY", "-i", "--interactive", "-t", "--tty", "--no-deps", "--service-ports", "--build",
				"--use-aliases", "--remove-orphans", "-P", "--quiet-pull"],
			["-e", "--env", "-v", "--volume", "-p", "--publish", "--name", "-w", "--workdir", "-u", "--user", "--entrypoint", "-l", "--label", "--pull"],
		),
	},
};
const SERVER_COMPOSE_VERBS = new Set(["up", "down", "ps", "logs", "pull", "restart", "build"]);
// Read-only verbs: no flag can create a container or reach the host.
const MAC_COMPOSE_READONLY = new Set(["config", "images", "top", "ls", "version", "port", "events"]);
const CONFIG_VERBS = new Set(["up", "run", "create", "build"]);

function splitCompose(args: string[]): { globals: string[]; parsed: Parsed } | DockerDecision {
	const parsed = parseFlags(args, COMPOSE_GLOBAL, "compose");
	if (isDecision(parsed)) return parsed;
	const verbIndex = args.length - parsed.rest.length - 1;
	return { globals: args.slice(0, Math.max(verbIndex, 0)), parsed };
}

function compose(args: string[], ctx: Ctx, config: unknown): DockerDecision {
	if (ctx.host === "server" && args.some((a) => a === "--env-file" || a.startsWith("--env-file="))) return humanOnly("compose --env-file");
	const split = splitCompose(args);
	if (isDecision(split)) return split;
	const { parsed } = split;
	for (const [name, value = ""] of parsed.flags) {
		let r = ALLOW;
		if (name === "-f" || name === "--file") r = value === "-" ? refuse("compose -f - (file from stdin) is not allowed") : pathCheck(value, ctx, "compose file");
		else if (name === "--project-directory") r = pathCheck(value, ctx, "compose project directory");
		else if (name === "--env-file") r = pathCheck(value, ctx, "--env-file");
		if (!r.allow) return r;
	}
	const verb = parsed.positionals[0];
	if (!verb) return refuse("docker compose needs a verb");
	const verbArgs = parsed.rest;
	if (ctx.host === "server" && !SERVER_COMPOSE_VERBS.has(verb)) return humanOnly(`compose ${verb}`);
	if (ctx.host === "mac" && MAC_COMPOSE_READONLY.has(verb)) return ALLOW;
	const spec = COMPOSE_VERBS[verb];
	if (!spec) return refuse(`unknown compose verb ${verb}; ${EXTEND}`);
	const p = parseFlags(verbArgs, spec, `compose ${verb}`);
	if (isDecision(p)) return p;
	if (verb === "run" || verb === "exec") {
		const r = checkRunFlags(p.flags, ctx);
		if (!r.allow) return r;
	}
	if (!CONFIG_VERBS.has(verb)) return ALLOW;
	if (config === undefined) return refuse(COMPOSE_CONFIG_NEEDED);
	return checkComposeConfig(config, ctx);
}

function isRecord(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null && !Array.isArray(x);
}

function nonEmpty(x: unknown): boolean {
	return Array.isArray(x) ? x.length > 0 : isRecord(x) ? Object.keys(x).length > 0 : Boolean(x);
}

const HOST_NAMESPACE_KEYS = ["pid", "ipc", "uts", "userns_mode", "cgroup"];
// Each of these widens a container beyond its own sandbox; a non-empty value is refused.
// `security_opt` is not here: it passes only when every entry is `no-new-privileges:true` (checkService).
const REFUSED_SERVICE_KEYS = ["cap_add", "devices", "volumes_from", "device_cgroup_rules", "cgroup_parent", "gpus"];
// `no-new-privileges:true` only narrows a container; every other value can switch confinement off.
const onlyNoNewPrivileges = (value: unknown): boolean =>
	Array.isArray(value) && value.length > 0 && value.every((entry) => entry === "no-new-privileges:true");
// Lifecycle hooks run containers or exec with the service's rights; each is checked like a service.
const HOOK_KEYS = ["pre_start", "post_start", "pre_stop"];

const isRemoteContext = (p: string) => /^[a-z]+:\/\/|^git@/.test(p);

function checkBuild(build: unknown, where: string, ctx: Ctx): DockerDecision {
	const spec = typeof build === "string" ? { context: build } : isRecord(build) ? build : {};
	if (typeof spec.context === "string" && !isRemoteContext(spec.context)) {
		const r = pathCheck(spec.context, ctx, `${where}: build context`);
		if (!r.allow) return r;
	}
	for (const [name, extra] of Object.entries(isRecord(spec.additional_contexts) ? spec.additional_contexts : {})) {
		if (typeof extra !== "string" || isRemoteContext(extra) || extra.startsWith("docker-image://") || extra.startsWith("service:")) continue;
		const r = pathCheck(extra, ctx, `${where}: build additional_contexts ${name}`);
		if (!r.allow) return r;
	}
	if (nonEmpty(spec.ssh)) return refuse(`${where}: build ssh forwards an SSH agent or key into the build`);
	return ALLOW;
}

function checkServiceVolumes(volumes: unknown, where: string, ctx: Ctx): DockerDecision {
	for (const vol of Array.isArray(volumes) ? volumes : []) {
		let r = ALLOW;
		if (typeof vol === "string") r = checkVolume(vol, ctx);
		else if (isRecord(vol) && vol.type === "bind") {
			r = typeof vol.source === "string" ? mountCheck(vol.source, ctx, `${where}: bind source`) : refuse(`${where}: bind has no source`);
		} else if (isRecord(vol) && vol.type !== "volume" && vol.type !== "tmpfs") r = refuse(`${where}: volume type ${String(vol.type)} is not allowed`);
		if (!r.allow) return r;
	}
	return ALLOW;
}

// One service, or one lifecycle hook of it. Reasons name keys only, never values.
function checkService(svc: Record<string, unknown>, where: string, ctx: Ctx): DockerDecision {
	if (svc.privileged) return refuse(`${where}: privileged gives the container the host`);
	for (const key of REFUSED_SERVICE_KEYS) if (nonEmpty(svc[key])) return refuse(`${where}: ${key} is not allowed`);
	if (nonEmpty(svc.security_opt) && !onlyNoNewPrivileges(svc.security_opt)) return refuse(`${where}: security_opt is not allowed`);
	const reservations = isRecord(svc.deploy) && isRecord(svc.deploy.resources) && isRecord(svc.deploy.resources.reservations) ? svc.deploy.resources.reservations : {};
	if (nonEmpty(reservations.devices)) return refuse(`${where}: deploy device reservations are not allowed`);
	if (svc.network_mode === "host") return refuse(`${where}: network_mode host shares the host's network stack`);
	if (typeof svc.network_mode === "string" && svc.network_mode.startsWith("container:")) {
		return refuse(`${where}: network_mode container:<c> joins another container's network`);
	}
	for (const key of HOST_NAMESPACE_KEYS) if (svc[key] === "host") return refuse(`${where}: ${key} host shares a host namespace`);
	const checks = [checkServiceVolumes(svc.volumes, where, ctx), checkBuild(svc.build, where, ctx)];
	for (const file of Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file]) {
		const p = typeof file === "string" ? file : isRecord(file) ? file.path : undefined;
		if (typeof p === "string") checks.push(pathCheck(p, ctx, `${where}: env_file`));
	}
	if (isRecord(svc.extends) && typeof svc.extends.file === "string") checks.push(pathCheck(svc.extends.file, ctx, `${where}: extends file`));
	return checks.find((r) => !r.allow) ?? ALLOW;
}

/** Checks `docker compose config --format json` output. Never echoes values: reasons name keys only. */
function checkComposeConfig(config: unknown, ctx: Ctx): DockerDecision {
	if (!isRecord(config) || !isRecord(config.services)) return refuse("compose config has no services");
	for (const [name, svc] of Object.entries(config.services)) {
		if (!isRecord(svc)) continue;
		const r = checkService(svc, `compose service ${name}`, ctx);
		if (!r.allow) return r;
		for (const key of HOOK_KEYS) {
			const hooks = Array.isArray(svc[key]) ? (svc[key] as unknown[]) : [];
			for (const [i, hook] of hooks.entries()) {
				const h = isRecord(hook) ? checkService(hook, `compose service ${name} ${key}[${i}]`, ctx) : ALLOW;
				if (!h.allow) return h;
			}
		}
	}
	// A network named or driven "host" is the host's network stack, whatever the service calls it.
	for (const [name, net] of Object.entries(isRecord(config.networks) ? config.networks : {})) {
		if (isRecord(net) && (net.name === "host" || net.driver === "host")) return refuse(`compose network ${name}: the host network is not allowed`);
	}
	for (const [name, vol] of Object.entries(isRecord(config.volumes) ? config.volumes : {})) {
		if (!isRecord(vol)) continue;
		const device = isRecord(vol.driver_opts) ? vol.driver_opts.device : undefined;
		if (typeof device === "string") {
			const r = checkDevice(device, ctx, `compose volume ${name}`);
			if (!r.allow) return r;
		}
		if (typeof vol.driver === "string" && vol.driver !== "local") return refuse(`compose volume ${name}: driver ${vol.driver} is not allowed`);
	}
	for (const top of ["secrets", "configs"]) {
		for (const [name, item] of Object.entries(isRecord(config[top]) ? (config[top] as Record<string, unknown>) : {})) {
			if (isRecord(item) && typeof item.file === "string") {
				const r = pathCheck(item.file, ctx, `compose ${top} ${name}: file`);
				if (!r.allow) return r;
			}
		}
	}
	return ALLOW;
}

// ---- top level ----

const GLOBAL: FlagSpec = {
	interspersed: false,
	refused: {
		"-H": "-H/--host points docker at another daemon",
		"--host": "-H/--host points docker at another daemon",
		"-c": "--context points docker at another daemon",
		"--context": "--context points docker at another daemon",
		"--config": "--config swaps the docker client config",
		"--tls": "TLS flags point docker at a remote daemon",
		"--tlsverify": "TLS flags point docker at a remote daemon",
		"--tlscacert": "TLS flags point docker at a remote daemon",
		"--tlscert": "TLS flags point docker at a remote daemon",
		"--tlskey": "TLS flags point docker at a remote daemon",
	},
	table: table(["-D", "--debug"], ["-l", "--log-level"]),
};

const CONTAINER_ALIASES: Record<string, string> = { ls: "ps", list: "ps" };
const IMAGE_ALIASES: Record<string, string> = { ls: "images", list: "images", rm: "rmi", remove: "rmi", inspect: "inspect", history: "history" };
// No flag of these can create a container, mount a path or reach another daemon.
const MAC_ANY_ARGS = new Set([
	"ps", "images", "logs", "inspect", "version", "info", "top", "port", "stats", "history", "diff", "events",
	"start", "stop", "restart", "rm", "kill", "pause", "unpause", "wait", "rename", "rmi", "pull", "tag", "push",
]);
const SERVER_ANY_ARGS = new Set(["ps", "logs", "version", "pull"]);

function normalize(sub: string, args: string[]): [string, string[]] {
	if (sub === "container" && args.length) return [CONTAINER_ALIASES[args[0]] ?? args[0], args.slice(1)];
	if (sub === "image" && args.length) return [IMAGE_ALIASES[args[0]] ?? args[0], args.slice(1)];
	return [sub, args];
}

export function checkDockerArgs(
	argv: string[],
	workdir: string,
	host: DockerHost,
	composeConfig?: unknown,
	options: CheckOptions = {},
): DockerDecision {
	const real = options.realpath ?? ((p: string) => p);
	const ctx: Ctx = { host, workdir: real(path.resolve(workdir)), cwd: path.resolve(workdir, options.cwd ?? workdir), real };
	const g = parseFlags(argv, GLOBAL, "docker");
	if (isDecision(g)) return g;
	if (!g.positionals.length) return refuse("docker needs a subcommand");
	const [sub, args] = normalize(g.positionals[0], g.rest);

	if (sub === "plugin") return refuse("plugin installs code into the docker daemon");
	// The sandbox's docker config has no credential helpers (no keychain), so logins cannot work there.
	if (sub === "login" || sub === "logout") return refuse(PRIVATE_REGISTRY_REASON);
	if (sub === "context") return refuse("context points docker at another daemon");
	if (sub === "compose") return compose(args, ctx, composeConfig);

	if (host === "server") {
		if (SERVER_ANY_ARGS.has(sub)) return ALLOW;
		return humanOnly(sub);
	}
	if (MAC_ANY_ARGS.has(sub)) return ALLOW;
	// Read-only like `info`: no flag of `system df` or `system info` creates, removes or reaches anything.
	if (sub === "system" && (args[0] === "df" || args[0] === "info")) return ALLOW;
	switch (sub) {
		case "run":
		case "create":
			return runOrCreate(args, ctx, sub);
		case "exec":
			return exec(args, ctx);
		case "build":
			return build(args, ctx);
		case "cp":
			return cp(args, ctx);
		case "volume":
			return volume(args, ctx);
		case "network":
			return network(args);
		default:
			return refuse(`unknown docker subcommand ${sub}; ${EXTEND}`);
	}
}

// ---- the sandbox's docker config ----

const CREDENTIAL_KEYS = new Set(["auths", "credsStore", "credHelpers"]);

/**
 * The docker config the sandbox uses: the user's ~/.docker/config.json without credential stores,
 * helpers or stored logins. Public pulls stay anonymous; private registries need a human.
 */
export function sandboxDockerConfig(config: unknown): Record<string, unknown> {
	if (!isRecord(config)) return {};
	return Object.fromEntries(Object.entries(config).filter(([k]) => !CREDENTIAL_KEYS.has(k)));
}

// docker's DetectDefaultStore uses docker-credential-<platform default> whenever that binary is on
// PATH, even with credsStore removed (macOS: osxkeychain, which needs the keychain). So docker gets
// a PATH of system folders, which ship no helpers, plus the rendered bin with only a docker link.
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function sandboxPath(configDir: string): string {
	return [path.join(configDir, "bin"), ...SYSTEM_PATH].join(":");
}

/** Credential helpers reachable on a PATH; `list` returns a folder's entry names ([] if missing). */
export function credentialHelpersIn(pathValue: string, list: (dir: string) => string[]): string[] {
	return pathValue
		.split(":")
		.filter(Boolean)
		.flatMap((dir) => list(dir).filter((name) => name.startsWith("docker-credential-")).map((name) => path.join(dir, name)));
}

const REGISTRY_AUTH_FAILURE =
	/pull access denied|may require 'docker login'|unauthorized: authentication required|no basic auth credentials|requested access to the resource is denied/i;

/** True when docker's stderr says a registry wanted credentials. */
export function privateRegistryHint(stderr: string): boolean {
	return REGISTRY_AUTH_FAILURE.test(stderr);
}

const PULLING_SUBCOMMANDS = new Set(["pull", "run", "create", "build"]);
const PULLING_COMPOSE_VERBS = new Set(["up", "pull", "run", "create", "build"]);

/** True when the call may pull an image (the CLI then watches stderr for a registry auth failure). */
export function mayPull(argv: string[]): boolean {
	const g = parseFlags(argv, GLOBAL, "docker");
	if (isDecision(g) || !g.positionals.length) return false;
	const [sub, args] = normalize(g.positionals[0], g.rest);
	if (sub !== "compose") return PULLING_SUBCOMMANDS.has(sub);
	const split = splitCompose(args);
	return !isDecision(split) && PULLING_COMPOSE_VERBS.has(split.parsed.positionals[0] ?? "");
}

/** The `docker compose … config --format json` call the CLI makes before a container-creating verb, else null. */
export function composeConfigArgs(argv: string[]): string[] | null {
	const g = parseFlags(argv, GLOBAL, "docker");
	if (isDecision(g) || g.positionals[0] !== "compose") return null;
	const split = splitCompose(g.rest);
	if (isDecision(split) || !CONFIG_VERBS.has(split.parsed.positionals[0] ?? "")) return null;
	// All profiles: a service behind a profile still starts when named on the command line.
	return ["compose", ...split.globals, "--profile", "*", "config", "--format", "json"];
}
