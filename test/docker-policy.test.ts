import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	checkDockerArgs,
	composeConfigArgs,
	type DockerDecision,
	type DockerHost,
	mayPull,
	PRIVATE_REGISTRY_REASON,
	privateRegistryHint,
	credentialHelpersIn,
	runNamedVolumes,
	sandboxDockerConfig,
	sandboxPath,
} from "../.pi/security/docker-policy.ts";
import { CRASHING_CLIS, DECIDED_EXIT_1, decidedPrinting, runLauncherWithCli } from "./helpers/guard-launcher.ts";
import { canSandboxExec, runWithUnstattableOutput } from "./helpers/unstattable-output.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const cliPath = path.join(repoRoot, ".pi/security/docker-guard-cli.ts");
const guardPath = path.join(repoRoot, ".pi/bin/guard");
const W = "/work/proj";
const HOSTS: DockerHost[] = ["mac", "server"];

// Resolved compose config (`docker compose config --format json`) of the probe fixture: named volume, no host bind.
function fixtureConfig(overrides: { service?: Record<string, unknown>; volumes?: Record<string, unknown>; top?: Record<string, unknown> } = {}) {
	return {
		...overrides.top,
		name: "proj",
		services: {
			app: {
				image: "alpine",
				command: ["sleep", "300"],
				volumes: [{ type: "volume", source: "data", target: "/data" }],
				...overrides.service,
			},
		},
		volumes: { data: { name: "proj_data" }, ...overrides.volumes },
	};
}

function check(argv: string[], host: DockerHost, extra: { config?: unknown; cwd?: string; realpath?: (p: string) => string } = {}) {
	return checkDockerArgs(argv, W, host, extra.config, { cwd: extra.cwd, realpath: extra.realpath });
}

function refused(d: DockerDecision): string {
	expect(d.allow, "expected a refusal").toBe(false);
	return d.allow ? "" : d.reason;
}

describe("checkDockerArgs: AC9 everyday lifecycle on both hosts", () => {
	for (const host of HOSTS) {
		it(`${host}: ps, compose up -d, compose down, logs are allowed`, () => {
			expect(check(["ps"], host)).toEqual({ allow: true });
			expect(check(["compose", "up", "-d"], host, { config: fixtureConfig() })).toEqual({ allow: true });
			expect(check(["compose", "down"], host)).toEqual({ allow: true });
			expect(check(["logs", "proj-app-1"], host)).toEqual({ allow: true });
			expect(check(["logs", "--tail", "20", "proj-app-1"], host)).toEqual({ allow: true });
		});
	}
});

describe("checkDockerArgs: AC10 host-takeover forms are refused on both hosts", () => {
	const runForms: [string, string[]][] = [
		["-v /:/host", ["run", "-v", "/:/host", "alpine"]],
		["--volume=$HOME:/h", ["run", "--volume=/Users/someone:/h", "alpine"]],
		["--volume $HOME:/h", ["run", "--volume", "/Users/someone:/h", "alpine"]],
		["--mount type=bind,src=/", ["run", "--mount", "type=bind,src=/,dst=/h", "alpine"]],
		["--mount=type=bind,source=/etc", ["run", "--mount=type=bind,source=/etc,target=/h", "alpine"]],
		["--privileged", ["run", "--privileged", "alpine"]],
		["--cap-add SYS_ADMIN", ["run", "--cap-add", "SYS_ADMIN", "alpine"]],
		["--cap-add=SYS_ADMIN", ["run", "--cap-add=SYS_ADMIN", "alpine"]],
		["--pid=host", ["run", "--pid=host", "alpine"]],
		["--pid host", ["run", "--pid", "host", "alpine"]],
		["--network host", ["run", "--network", "host", "alpine"]],
		["--network=host", ["run", "--network=host", "alpine"]],
		["--net=container:x", ["run", "--net=container:x", "alpine"]],
		["--ipc=host", ["run", "--ipc=host", "alpine"]],
		["--userns host", ["run", "--userns", "host", "alpine"]],
		["--device", ["run", "--device", "/dev/sda", "alpine"]],
		["--security-opt", ["run", "--security-opt", "seccomp=unconfined", "alpine"]],
		["--mount volume-opt=device=/", ["run", "--mount", "type=volume,src=v,dst=/d,volume-opt=device=/", "alpine"]],
		["--mount relative volume-opt device", ["run", "--mount", "type=volume,src=v,dst=/d,volume-opt=device=etc", "alpine"]],
		["--volumes-from c", ["run", "--volumes-from", "c", "alpine"]],
		["--volumes-from=c", ["run", "--volumes-from=c", "alpine"]],
		["unknown flag", ["run", "--bogus-flag", "alpine"]],
		["unknown short flag", ["run", "-Z", "alpine"]],
	];
	for (const [name, argv] of runForms) {
		it(`mac refuses run ${name}`, () => expect(refused(check(argv, "mac"))).not.toMatch(/NEEDS_HUMAN/));
		it(`server refuses run ${name}`, () => refused(check(argv, "server")));
	}

	const anyForms: [string, string[]][] = [
		["-H tcp://x", ["-H", "tcp://x", "ps"]],
		["--host=tcp://x", ["--host=tcp://x", "ps"]],
		["--context x", ["--context", "x", "ps"]],
		["--config dir", ["--config", "/tmp/c", "ps"]],
		["volume create device=/", ["volume", "create", "--opt", "type=none", "--opt", "o=bind", "--opt", "device=/", "v"]],
		["volume create -o device=/", ["volume", "create", "-o", "device=/", "v"]],
		["volume create --opt=device=/etc", ["volume", "create", "--opt=device=/etc", "v"]],
		["volume create relative device", ["volume", "create", "-o", "type=none", "-o", "o=bind", "-o", "device=Users/x", "v"]],
		["plugin install x", ["plugin", "install", "x"]],
		["context use", ["context", "use", "other"]],
		["unknown subcommand", ["swarm", "init"]],
		["compose -f outside", ["compose", "-f", "/etc/compose.yml", "ps"]],
		["compose --project-directory outside", ["compose", "--project-directory", "/", "ps"]],
	];
	for (const [name, argv] of anyForms) {
		for (const host of HOSTS) it(`${host} refuses ${name}`, () => refused(check(argv, host)));
	}

	const badConfigs: [string, ReturnType<typeof fixtureConfig>][] = [
		["an outside bind", fixtureConfig({ service: { volumes: [{ type: "bind", source: "/", target: "/host" }] } })],
		["a bind outside via $HOME", fixtureConfig({ service: { volumes: [{ type: "bind", source: "/Users/someone", target: "/h" }] } })],
		["privileged: true", fixtureConfig({ service: { privileged: true } })],
		["cap_add", fixtureConfig({ service: { cap_add: ["SYS_ADMIN"] } })],
		["devices", fixtureConfig({ service: { devices: ["/dev/sda:/dev/sda"] } })],
		["network_mode: host", fixtureConfig({ service: { network_mode: "host" } })],
		["pid: host", fixtureConfig({ service: { pid: "host" } })],
		["volumes_from", fixtureConfig({ service: { volumes_from: ["other"] } })],
		["build context outside", fixtureConfig({ service: { build: { context: "/etc" } } })],
		["driver_opts.device outside", fixtureConfig({ volumes: { data: { driver_opts: { type: "none", o: "bind", device: "/" } } } })],
		// Review findings: the daemon resolves a relative device against its own cwd (/).
		["a relative driver_opts.device", fixtureConfig({ volumes: { data: { driver_opts: { type: "none", o: "bind,ro", device: "etc" } } } })],
		["a privileged pre_start hook", fixtureConfig({ service: { pre_start: [{ command: ["true"], privileged: true }] } })],
		["a privileged post_start hook", fixtureConfig({ service: { post_start: [{ command: ["true"], privileged: true }] } })],
		["a pre_stop hook with an outside bind", fixtureConfig({ service: { pre_stop: [{ image: "alpine", volumes: [{ type: "bind", source: "/", target: "/h" }] }] } })],
		["an external network named host", fixtureConfig({ top: { networks: { hn: { name: "host", external: true } } } })],
		["a network with driver host", fixtureConfig({ top: { networks: { hn: { driver: "host" } } } })],
		["build.additional_contexts outside", fixtureConfig({ service: { build: { context: W, additional_contexts: { x: "/etc" } } } })],
		["build.ssh", fixtureConfig({ service: { build: { context: W, ssh: ["default"] } } })],
		["env_file outside", fixtureConfig({ service: { env_file: [{ path: "/etc/x", required: true }] } })],
		["extends.file outside", fixtureConfig({ service: { extends: { file: "/etc/base.yml", service: "b" } } })],
		["cgroup_parent", fixtureConfig({ service: { cgroup_parent: "foo" } })],
		["gpus", fixtureConfig({ service: { gpus: [{ count: -1 }] } })],
		["deploy device reservations", fixtureConfig({ service: { deploy: { resources: { reservations: { devices: [{ capabilities: ["gpu"] }] } } } } })],
	];
	for (const [name, config] of badConfigs) {
		for (const host of HOSTS) {
			it(`${host} refuses compose up -d with ${name}`, () => refused(check(["compose", "up", "-d"], host, { config })));
		}
	}

	it("allows binds and driver_opts.device inside the workdir (mac)", () => {
		const config = fixtureConfig({
			service: { volumes: [{ type: "bind", source: `${W}/data`, target: "/d" }], build: { context: W } },
			volumes: { data: { driver_opts: { type: "none", o: "bind", device: `${W}/vol` } } },
		});
		expect(check(["compose", "up", "-d"], "mac", { config })).toEqual({ allow: true });
		expect(check(["run", "-v", `${W}/data:/d`, "--rm", "alpine", "true"], "mac")).toEqual({ allow: true });
		expect(check(["run", "-v", "named:/d", "--rm", "alpine", "true"], "mac")).toEqual({ allow: true });
	});

	describe("protected project folders (.git, .pi, .claude) are never bind-mounted", () => {
		const sources = [
			`${W}/.git`, `${W}/.git/hooks`, `${W}/.git/config`, `${W}/.pi`, `${W}/.pi/security`, `${W}/.claude`, `${W}/.claude/settings.json`,
			`${W}/.GIT/hooks`, `${W}/.Pi`, `${W}/.CLAUDE`, `${W}/src/../.git/hooks`, `${W}/./.pi`,
		];
		for (const src of sources) {
			for (const host of HOSTS) {
				it(`${host} refuses ${src} via -v, --volume, --mount and compose`, () => {
					for (const argv of [
						["run", "-v", `${src}:/h`, "alpine"],
						["run", "--volume", `${src}:/h:ro`, "alpine"],
						["run", "--volume", `${src}:/h`, "alpine"],
						["run", "--mount", `type=bind,src=${src},dst=/h`, "alpine"],
						["run", "--mount", `type=bind,source=${src},target=/h`, "alpine"],
						["create", "-v", `${src}:/h`, "alpine"],
					]) refused(check(argv, host));
					const config = fixtureConfig({ service: { volumes: [{ type: "bind", source: src, target: "/h" }] } });
					refused(check(["compose", "up", "-d"], host, { config }));
				});
			}
		}

		it("refuses a relative source that resolves into a protected folder", () => {
			refused(check(["run", "-v", ".git/hooks:/h", "alpine"], "mac", { cwd: W }));
			refused(check(["run", "-v", "../.pi:/h", "alpine"], "mac", { cwd: `${W}/src` }));
		});

		it("follows a symlink that points into a protected folder", () => {
			const realpath = (p: string) => (p === `${W}/hooks-link` ? `${W}/.git/hooks` : p);
			refused(check(["run", "-v", `${W}/hooks-link:/h`, "alpine"], "mac", { realpath }));
		});

		it("still allows ./src, lookalike names and the whole project", () => {
			for (const src of [`${W}/src`, `${W}/.github`, `${W}/.gitignore-dir`, `${W}/.pixel`, W]) {
				expect(check(["run", "-v", `${src}:/d`, "alpine"], "mac"), src).toEqual({ allow: true });
				expect(check(["run", "--mount", `type=bind,src=${src},dst=/d`, "alpine"], "mac"), src).toEqual({ allow: true });
			}
			expect(check(["run", "-v", "./src:/d", "alpine"], "mac", { cwd: W })).toEqual({ allow: true });
			const config = fixtureConfig({ service: { volumes: [{ type: "bind", source: W, target: "/app" }] } });
			expect(check(["compose", "up", "-d"], "mac", { config })).toEqual({ allow: true });
		});

		it("refuses compose short syntax, a volume-opt device and a trailing slash", () => {
			for (const host of HOSTS) {
				const short = fixtureConfig({ service: { volumes: ["./.git:/h"] } });
				refused(check(["compose", "up", "-d"], host, { config: short, cwd: W }));
				refused(check(["run", "--mount", `type=volume,src=v,dst=/d,volume-opt=device=${W}/.git`, "alpine"], host));
				refused(check(["run", "-v", `${W}/.git/:/h`, "alpine"], host));
				refused(check(["run", "--mount", `type=bind,src=${W}/.pi/,dst=/h`, "alpine"], host));
			}
		});

		describe("docker cp host side", () => {
			const hostSides = [`${W}/.git/hooks/pre-commit`, `${W}/.pi/x`, `${W}/.claude/settings.json`, ".git/hooks/pre-commit"];
			// The server lets nobody run docker cp, so the host-side rule is the Mac's.
			for (const host of ["mac"] as DockerHost[]) {
				for (const side of hostSides) {
					it(`${host} refuses ${side} in both directions`, () => {
						expect(refused(check(["cp", "ctr:/pre-commit", side], host, { cwd: W }))).toMatch(/protected/);
						refused(check(["cp", side, "ctr:/pre-commit"], host, { cwd: W }));
					});
				}
				it(`${host} still allows ./src/x in both directions`, () => {
					expect(check(["cp", "ctr:/x", "./src/x"], host, { cwd: W })).toEqual({ allow: true });
					expect(check(["cp", "./src/x", "ctr:/x"], host, { cwd: W })).toEqual({ allow: true });
				});
			}
		});

		it("uses the existing refusal wording and names the folder", () => {
			expect(refused(check(["run", "-v", `${W}/.git/hooks:/h`, "alpine"], "mac"))).toMatch(/bind source .*\.git/);
		});
	});

	it("resolves relative bind sources against the real cwd, not the workdir", () => {
		refused(check(["run", "-v", ".:/host", "alpine"], "mac", { cwd: "/" }));
		expect(check(["run", "-v", "./data:/d", "alpine"], "mac", { cwd: `${W}/sub` })).toEqual({ allow: true });
	});

	it("follows symlinks: a link inside the workdir pointing at / is refused", () => {
		const realpath = (p: string) => (p === `${W}/link` ? "/" : p);
		refused(check(["run", "-v", `${W}/link:/h`, "alpine"], "mac", { realpath }));
		const config = fixtureConfig({ service: { volumes: [{ type: "bind", source: `${W}/link`, target: "/h" }] } });
		refused(check(["compose", "up", "-d"], "mac", { config, realpath }));
	});

	it("refuses a container-creating compose verb when no resolved config is given", () => {
		expect(refused(check(["compose", "up", "-d"], "mac"))).toMatch(/compose config/);
	});
});

describe("checkDockerArgs: AC10b server is lifecycle-only", () => {
	const humanOnly: string[][] = [
		["exec", "c", "true"],
		["run", "--rm", "alpine", "true"],
		["cp", "c:/x", "."],
		["compose", "up", "--env-file", "x"],
		["compose", "--env-file", "x", "up", "-d"],
	];
	for (const argv of humanOnly) {
		it(`refuses docker ${argv.join(" ")} as NEEDS_HUMAN`, () => {
			expect(refused(check(argv, "server", { config: fixtureConfig() }))).toMatch(/^NEEDS_HUMAN: docker .* — human-only on the server$/);
		});
	}

	it("allows plain docker pull on the server; login stays human-only", () => {
		expect(check(["pull", "alpine"], "server")).toEqual({ allow: true });
		expect(check(["pull", "-q", "nginx"], "server")).toEqual({ allow: true });
		expect(refused(check(["login"], "server"))).toMatch(/^NEEDS_HUMAN/);
	});

	it("allows compose up -d/down/ps/logs/pull/restart/build in the project", () => {
		const config = fixtureConfig();
		for (const argv of [
			["compose", "up", "-d"],
			["compose", "down"],
			["compose", "ps"],
			["compose", "logs", "--tail", "50"],
			["compose", "pull"],
			["compose", "restart"],
			["compose", "build"],
		]) {
			expect(check(argv, "server", { config }), argv.join(" ")).toEqual({ allow: true });
		}
	});
});

describe("checkDockerArgs: AC10c Mac everyday forms", () => {
	it("allows the seed run line and build --build-arg", () => {
		const run = ["run", "--rm", "-d", "-it", "-e", "A=1", "-p", "8080:80", "--name", "x", "-w", "/app", "--label", "a=b", "--network", "usernet", "--env-file", "./.env.example", "alpine", "true"];
		expect(check(run, "mac")).toEqual({ allow: true });
		expect(check(["build", "--build-arg", "A=1", "."], "mac")).toEqual({ allow: true });
		expect(check(["build", "-t", "x:1", "-f", "Dockerfile", "."], "mac")).toEqual({ allow: true });
	});

	it("does not parse the container's own command as docker flags", () => {
		expect(check(["run", "--rm", "alpine", "sh", "-c", "--privileged"], "mac")).toEqual({ allow: true });
		expect(check(["exec", "-it", "c", "ls", "-v", "/:/x"], "mac")).toEqual({ allow: true });
	});

	it("refuses --env-file and build context outside the workdir", () => {
		refused(check(["run", "--env-file", "/etc/x", "alpine"], "mac"));
		refused(check(["build", "/etc"], "mac"));
		refused(check(["build", "-f", "/etc/Dockerfile", "."], "mac"));
		refused(check(["exec", "--privileged", "c", "sh"], "mac"));
	});

	it("names the unknown flag and how to extend the policy", () => {
		expect(refused(check(["run", "--bogus-flag", "alpine"], "mac"))).toBe("unknown run flag --bogus-flag; ask the human to extend docker-policy");
	});
});

describe("checkDockerArgs: AC41 a service's security_opt only passes no-new-privileges:true", () => {
	for (const host of HOSTS) {
		it(`${host}: allows security_opt ["no-new-privileges:true"]; an empty list stays a no-op`, () => {
			expect(check(["compose", "up", "-d"], host, { config: fixtureConfig({ service: { security_opt: ["no-new-privileges:true"] } }) })).toEqual({ allow: true });
			expect(check(["compose", "up", "-d"], host, { config: fixtureConfig({ service: { security_opt: [] } }) })).toEqual({ allow: true });
		});
		it(`${host}: refuses any other security_opt value with today's text`, () => {
			// The rule is exact: one different character, a case variant, or a non-array is refused.
			const values: unknown[] = [
				["seccomp=unconfined"],
				["no-new-privileges:true", "seccomp=unconfined"],
				["seccomp=unconfined", "no-new-privileges:true"],
				["no-new-privileges:false"],
				["no-new-privileges:true "],
				["NO-NEW-PRIVILEGES:TRUE"],
				"no-new-privileges:true",
				{ "no-new-privileges": "true" },
			];
			for (const value of values) {
				const config = fixtureConfig({ service: { security_opt: value } });
				expect(refused(check(["compose", "up", "-d"], host, { config }))).toMatch(/security_opt is not allowed/);
			}
		});
	}
});

describe("checkDockerArgs: AC42 system df and system info are read-only on the Mac", () => {
	it("mac: allows system df and system info", () => {
		expect(check(["system", "df"], "mac")).toEqual({ allow: true });
		expect(check(["system", "info"], "mac")).toEqual({ allow: true });
	});
	it("mac: refuses every other system verb (system prune stays refused)", () => {
		expect(refused(check(["system", "prune"], "mac"))).toBeTypeOf("string");
		expect(refused(check(["system", "prune", "-v"], "mac"))).toBeTypeOf("string");
	});
	it("server: system stays human-only on the server", () => {
		expect(refused(check(["system", "df"], "server"))).toMatch(/^NEEDS_HUMAN/);
	});
});

describe("private registries and the rendered docker config", () => {
	it("refuses docker login/logout on both hosts as NEEDS_HUMAN", () => {
		expect(PRIVATE_REGISTRY_REASON).toBe("NEEDS_HUMAN: docker login/pull for private registries runs outside the sandbox");
		for (const host of HOSTS) {
			expect(refused(check(["login", "ghcr.io"], host))).toBe(PRIVATE_REGISTRY_REASON);
			expect(refused(check(["logout"], host))).toBe(PRIVATE_REGISTRY_REASON);
		}
	});

	it("drops credsStore, credHelpers and auths, and keeps context, plugin dirs and other keys", () => {
		const out = sandboxDockerConfig({
			auths: { "https://index.docker.io/v1/": { auth: "c2VjcmV0" } },
			credsStore: "desktop",
			credHelpers: { "gcr.io": "gcloud" },
			currentContext: "desktop-linux",
			cliPluginsExtraDirs: ["/Applications/Docker.app/Contents/Resources/cli-plugins"],
			features: { hooks: "true" },
		});
		expect(out).toEqual({
			currentContext: "desktop-linux",
			cliPluginsExtraDirs: ["/Applications/Docker.app/Contents/Resources/cli-plugins"],
			features: { hooks: "true" },
		});
		expect(sandboxDockerConfig("not json")).toEqual({});
	});

	it("spots registry auth failures in docker's stderr", () => {
		for (const text of [
			"Error response from daemon: pull access denied for nonoprobe/x, repository does not exist or may require 'docker login'",
			"unauthorized: authentication required",
			"Error: no basic auth credentials",
			"denied: requested access to the resource is denied",
		])
			expect(privateRegistryHint(text), text).toBe(true);
		for (const text of ["", "Error: No such container: x", "manifest unknown"]) expect(privateRegistryHint(text), text).toBe(false);
	});

	// docker's DetectDefaultStore picks docker-credential-osxkeychain whenever it is on PATH, even with
	// credsStore removed; the sandbox PATH therefore holds only system folders and the rendered bin.
	it("builds a PATH of system folders plus the rendered bin, and finds helpers on it", () => {
		expect(sandboxPath("/a/docker-config")).toBe("/a/docker-config/bin:/usr/bin:/bin:/usr/sbin:/sbin");
		const listing: Record<string, string[]> = { "/usr/bin": ["git", "docker-credential-pass"], "/bin": ["sh"] };
		const list = (d: string) => listing[d] ?? [];
		expect(credentialHelpersIn("/a/docker-config/bin:/usr/bin:/bin", list)).toEqual(["/usr/bin/docker-credential-pass"]);
		expect(credentialHelpersIn("/bin:/sbin", list)).toEqual([]);
	});

	it("knows which calls can pull an image", () => {
		for (const argv of [["pull", "alpine"], ["run", "--rm", "alpine"], ["create", "alpine"], ["build", "."], ["compose", "up", "-d"], ["compose", "-p", "x", "pull"], ["compose", "run", "app"]])
			expect(mayPull(argv), argv.join(" ")).toBe(true);
		for (const argv of [["ps"], ["logs", "x"], ["compose", "down"], ["compose", "ps"], ["exec", "c", "pull"]]) expect(mayPull(argv), argv.join(" ")).toBe(false);
	});
});

describe("composeConfigArgs", () => {
	it("returns the config call for container-creating compose verbs, keeping compose's own flags", () => {
		// --profile '*' shows services behind a profile too: naming one on the command line starts it.
		expect(composeConfigArgs(["compose", "-f", "x.yml", "-p", "p", "up", "-d"])).toEqual(["compose", "-f", "x.yml", "-p", "p", "--profile", "*", "config", "--format", "json"]);
		expect(composeConfigArgs(["compose", "build"])).toEqual(["compose", "--profile", "*", "config", "--format", "json"]);
	});

	it("returns null for verbs that create nothing and for non-compose commands", () => {
		expect(composeConfigArgs(["compose", "ps"])).toBeNull();
		expect(composeConfigArgs(["compose", "down"])).toBeNull();
		expect(composeConfigArgs(["ps"])).toBeNull();
	});
});

describe("runNamedVolumes (AC15): named volumes mounted by run/create", () => {
	it("collects a named -v source", () => {
		expect(runNamedVolumes(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"])).toContain("hindsight-data");
	});

	it("collects a --mount type=volume src", () => {
		expect(runNamedVolumes(["create", "--mount", "type=volume,src=hindsight-data,dst=/x", "alpine"])).toContain("hindsight-data");
	});

	it("collects the --volume=name and --mount type=volume,source=name forms", () => {
		expect(runNamedVolumes(["run", "--volume=data:/d", "alpine"])).toContain("data");
		expect(runNamedVolumes(["run", "--mount", "type=volume,source=data,target=/d", "alpine"])).toContain("data");
	});

	it("ignores anonymous volumes and bind sources", () => {
		expect(runNamedVolumes(["run", "-v", "/x", "alpine"])).toEqual([]);
		expect(runNamedVolumes(["run", "-v", "/work/proj/data:/d", "alpine"])).toEqual([]);
		expect(runNamedVolumes(["run", "--mount", "type=bind,src=data,dst=/d", "alpine"])).toEqual([]);
	});

	it("ignores compose verbs and every other subcommand", () => {
		expect(runNamedVolumes(["compose", "up", "-d"])).toEqual([]);
		expect(runNamedVolumes(["exec", "-v", "data:/d", "c", "true"])).toEqual([]);
		expect(runNamedVolumes(["ps"])).toEqual([]);
	});

	it("returns [] when flag parsing would refuse", () => {
		expect(runNamedVolumes(["run", "--privileged", "-v", "data:/d", "alpine"])).toEqual([]);
	});

	it("reads the names from the normalized argv, after global flags", () => {
		expect(runNamedVolumes(["-D", "run", "-v", "data:/d", "alpine"])).toContain("data");
	});

	it("follows the container alias to run/create", () => {
		expect(runNamedVolumes(["container", "run", "-v", "data:/d", "alpine"])).toContain("data");
		expect(runNamedVolumes(["container", "create", "--mount", "type=volume,src=data,dst=/d", "alpine"])).toContain("data");
	});

	it("collects a bare -v NAME as a named volume (fail closed; docker rejects a bare name)", () => {
		expect(runNamedVolumes(["run", "-v", "data", "alpine"])).toContain("data");
	});
});

describe("docker-guard-cli.ts and the launcher", () => {
	// "/" is never writable for a normal user, so it can never pass as a workdir.
	function cli(args: string[], cwd = "/", env: Record<string, string> = {}) {
		return spawnSync(process.execPath, [cliPath, ...args], {
			cwd,
			encoding: "utf8",
			timeout: 20_000,
			env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home", ...env },
		});
	}

	function withDir(run: (dir: string) => void) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-guard-cwd-"));
		try {
			run(dir);
			expect(fs.readdirSync(dir), "the write check leaves nothing behind").toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	it("falls back to $HOME/.pi/agent when its own folder has no security/ (nono runs it as /dev/fd/N)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-guard-fd-"));
		try {
			const home = path.join(root, "home");
			fs.mkdirSync(path.join(home, ".pi/agent/security"), { recursive: true });
			fs.writeFileSync(path.join(home, ".pi/agent/security/docker-guard-cli.ts"), decidedPrinting("'fallback-checker-ran'"));
			fs.mkdirSync(path.join(home, ".nvm/versions/node/v1/bin"), { recursive: true });
			fs.symlinkSync(process.execPath, path.join(home, ".nvm/versions/node/v1/bin/node"));
			const lone = path.join(root, "lone");
			fs.mkdirSync(lone);
			fs.copyFileSync(guardPath, path.join(lone, "guard"));
			const res = spawnSync("/bin/bash", [path.join(lone, "guard"), "docker", "ps"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: home } });
			expect(res.stderr).toBe("");
			expect(res.stdout.trim()).toBe("fallback-checker-ran");
			expect(res.status).toBe(0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	// node reads --env-file from anywhere in argv; the launcher's `--` keeps docker's flags away from node.
	it("launcher passes `--` so docker's --env-file reaches the checker, not node", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-guard-dd-"));
		try {
			const home = path.join(root, "home");
			fs.mkdirSync(path.join(home, ".pi/agent/security"), { recursive: true });
			fs.writeFileSync(path.join(home, ".pi/agent/security/docker-guard-cli.ts"), decidedPrinting("JSON.stringify(process.argv.slice(2))"));
			fs.mkdirSync(path.join(home, ".nvm/versions/node/v1/bin"), { recursive: true });
			fs.symlinkSync(process.execPath, path.join(home, ".nvm/versions/node/v1/bin/node"));
			const lone = path.join(root, "lone");
			fs.mkdirSync(lone);
			fs.copyFileSync(guardPath, path.join(lone, "guard"));
			const res = spawnSync("/bin/bash", [path.join(lone, "guard"), "docker", "compose", "up", "--env-file", "x"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: home } });
			expect(res.stderr).toBe("");
			expect(JSON.parse(res.stdout)).toEqual(["--", "compose", "up", "--env-file", "x"]);
			expect(res.status).toBe(0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	// node aborts at start-up (exit 134, no message) when it cannot fstat fd 0-2, and the docker command
	// sandbox cannot stat a file the caller redirected output to (`docker ps > out.txt`).
	it.skipIf(!canSandboxExec())("launcher works when the sandbox cannot stat the caller's output file", () => {
		const res = runWithUnstattableOutput(["/bin/bash", guardPath, "docker", "plugin", "install", "x"], { PATH: "", HOME: process.env.HOME ?? "" });
		expect(res.output).not.toMatch(/Native stack trace/);
		expect(res.status).toBe(126);
		expect(res.output).toMatch(/docker refused: plugin/);
	});

	it("launcher refuses when the checker crashes before a verdict, and keeps docker's own exit code", () => {
		for (const [kind, source] of Object.entries(CRASHING_CLIS)) {
			const res = runLauncherWithCli(guardPath, "docker", source, ["ps"]);
			expect(res.status, kind).toBe(126);
			expect(res.stderr.trim(), kind).toMatch(/^docker refused: checker crashed \(exit (134|1)\)$/);
		}
		const ran = runLauncherWithCli(guardPath, "docker", DECIDED_EXIT_1, ["ps"]);
		expect(ran.status).toBe(1);
		expect(ran.stderr).not.toMatch(/refused/);
	});

	it("launcher still refuses when the caller closed stdin, stdout or stderr", () => {
		for (const close of ["<&-", ">&-", "2>&-"]) {
			const res = spawnSync("/bin/bash", ["-c", `/bin/bash "$@" ${close}`, "_", guardPath, "docker", "plugin", "install", "x"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
			expect(res.status, close).toBe(126);
			if (close !== "2>&-") expect(res.stderr, close).toMatch(/docker refused: plugin/);
		}
	});

	it("the CLI refuses on the caller's moved stderr and tells the launcher it decided", () => {
		withDir((dir) => {
			const script = 'exec 3</dev/null 4>"$1/out" 5>"$1/err" 6>"$1/verdict"; exec "$2" "$3" -- plugin install x';
			const res = spawnSync("/bin/bash", ["-c", script, "_", dir, process.execPath, cliPath], { cwd: dir, encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home", PI_GUARD_STDIO_MOVED: "1" } });
			const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
			try {
				expect(res.status).toBe(126);
				expect(res.stderr).toBe("");
				expect(read("err")).toMatch(/^docker refused: plugin/);
				expect(read("verdict")).toBe("decided\n");
			} finally {
				for (const name of ["out", "err", "verdict"]) fs.rmSync(path.join(dir, name), { force: true });
			}
		});
	});

	it("the CLI drops a leading `--` and still refuses", () => {
		withDir((dir) => {
			const res = cli(["--", "plugin", "install", "x"], dir);
			expect(res.status).toBe(126);
			expect(res.stderr.trim()).toMatch(/^docker refused: plugin/);
		});
	});

	it("refuses with `docker refused: <reason>` and exit 126 before any docker call", () => {
		withDir((dir) => {
			const res = cli(["plugin", "install", "x"], dir);
			expect(res.status).toBe(126);
			expect(res.stdout).toBe("");
			expect(res.stderr.trim()).toMatch(/^docker refused: plugin/);
		});
	});

	it("uses the cwd as workdir only when the process can write it, and limits binds to it", () => {
		withDir((dir) => {
			const res = cli(["run", "-v", "/:/h", "alpine"], dir);
			expect(res.status).toBe(126);
			// Step 16 (AC44) rewords the path refusal; match the behaviour (bind source, project folder), not the sentence.
			expect(res.stderr.trim()).toMatch(/^docker refused: bind source \/ .*project folder/);
		});
	});

	it("fails closed in / or a cwd it cannot write; no argument or variable can name the workdir", () => {
		const res = cli(["ps"]);
		expect(res.status).toBe(126);
		expect(res.stderr).toMatch(/^docker refused: workdir unknown/);
		expect(cli(["ps"], "/", { PI_DOCKER_WORKDIR: W }).stderr).toMatch(/^docker refused: workdir unknown/);
		withDir((dir) => {
			const spoof = cli(["--pi-workdir=/", "run", "-v", "/:/h", "alpine"], dir);
			expect(spoof.stderr).toMatch(/^docker refused: unknown docker flag --pi-workdir/);
		});
	});

	it("refuses as NEEDS_HUMAN when the rendered docker config is missing", () => {
		withDir((dir) => {
			const res = cli(["ps"], dir);
			expect(res.status).toBe(126);
			expect(res.stderr.trim()).toMatch(/^docker refused: NEEDS_HUMAN: docker config not rendered — run node .*docker-guard-cli\.ts --render-docker-config outside the sandbox$/);
		});
	});

	it("--render-docker-config writes a private copy without credential helpers and prints only its path", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-render-"));
		try {
			const src = path.join(root, "home/.docker");
			for (const d of ["contexts", "cli-plugins", "buildx"]) fs.mkdirSync(path.join(src, d), { recursive: true });
			const secret = "c2VjcmV0LXNlbnRpbmVs";
			fs.writeFileSync(path.join(src, "config.json"), JSON.stringify({ auths: { x: { auth: secret } }, credsStore: "desktop", currentContext: "desktop-linux" }));
			const out = path.join(root, "agent/sandbox-run/docker-config");
			const res = spawnSync(process.execPath, [cliPath, "--render-docker-config", "--source", src, "--out", out], { encoding: "utf8", timeout: 20_000 });
			expect(res.status).toBe(0);
			expect(res.stdout.trim()).toBe(`rendered ${out}`);
			expect(res.stdout + res.stderr).not.toContain(secret);
			expect(JSON.parse(fs.readFileSync(path.join(out, "config.json"), "utf8"))).toEqual({ currentContext: "desktop-linux" });
			expect(fs.statSync(out).mode & 0o777).toBe(0o700);
			expect(fs.statSync(path.join(out, "config.json")).mode & 0o777).toBe(0o600);
			for (const d of ["contexts", "cli-plugins", "buildx"]) expect(fs.readlinkSync(path.join(out, d))).toBe(path.join(src, d));
			// bin holds at most a docker link (for compose/buildx calling `docker` by name), never a credential helper.
			expect(fs.statSync(path.join(out, "bin")).mode & 0o777).toBe(0o700);
			for (const name of fs.readdirSync(path.join(out, "bin"))) expect(name).toBe("docker");
			// Re-rendering replaces the copy and keeps the links.
			expect(spawnSync(process.execPath, [cliPath, "--render-docker-config", "--source", src, "--out", out], { encoding: "utf8" }).status).toBe(0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	// The docker command sandbox has no coreutils on PATH: the launcher may use only bash builtins and absolute paths.
	it("launcher is executable and runs the CLI with an empty PATH", () => {
		expect(fs.statSync(guardPath).mode & 0o777).toBe(0o755);
		const text = fs.readFileSync(guardPath, "utf8");
		expect(text).toMatch(/security\/\$tool-guard-cli\.ts/);
		// The one command substitution is the verdict capture; it runs node, which is an absolute path.
		expect(text).not.toMatch(/docker-guard stub|dirname|command -v|\$\((?!"\$node" "\$cli")/);
		withDir((dir) => {
			const res = spawnSync("/bin/bash", [guardPath, "docker", "plugin", "install", "x"], {
				cwd: dir,
				encoding: "utf8",
				timeout: 20_000,
				env: { PATH: "", HOME: process.env.HOME ?? "" },
			});
			expect(res.status).toBe(126);
			expect(res.stderr.trim()).toMatch(/^docker refused: plugin/);
		});
	});
});
