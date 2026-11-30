import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import {
	DEFAULT_CONFIG,
	anyCase,
	applyGrants,
	buildSrtSettings,
	checkCwd,
	checkGrantPreset,
	checkGrantSocket,
	findSrt,
	gitMaintenanceOff,
	globalGitConfigDenies,
	gitPointerLiterals,
	gitTreeDenies,
	linkedWorktreeGitWrites,
	loadSandboxConfig,
	nonRepoDenies,
	parseGrantNames,
	resolveGrants,
	resolvePaths,
	secretEnvNames,
	shellQuote,
	submoduleConfigNeeded,
	wrapCommand,
	NONO_MIN_VERSION,
	buildSessionProfile,
	findNono,
	gitWriteDenyRules,
	loadPiLocal,
	parseNonoVersion,
	plainEnvFiles,
	profileWritableRoots,
	sessionSockets,
	ORCA_REINJECT_ENV_NAMES,
	orcaLeadSession,
	orcaRuntimeAccess,
	orcaUserDataDir,
	startFolderAccess,
	validatePiLocal,
	versionAtLeast,
} from "../.pi/extensions/lib/sandbox-bash.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

let scratch: string;

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-lib-")));
});

afterEach(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

describe("shellQuote", () => {
	const awkward = [
		"plain",
		"it's",
		"''",
		"$(echo pwned)",
		"`id`",
		"a\nb\nc",
		"$HOME ${PATH} \\ \" ; | & > <",
		"",
	];

	it.each(awkward)("round-trips %j through /bin/bash byte-identical", (value) => {
		const out = execFileSync("/bin/bash", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" });
		expect(out).toBe(value);
	});
});

describe("wrapCommand", () => {
	it("execs nono run, silent, with the session profile and --allow-cwd, and passes the command as one literal", () => {
		const wrapped = wrapCommand("echo 'hi' $(x)", "/s/session.json", "/bin/nono");
		expect(wrapped).toBe(
			`exec '/bin/nono' -s run --profile '/s/session.json' --allow-cwd -- /bin/bash -c 'echo '\\''hi'\\'' $(x)'`,
		);
	});

	it("does not let the outer shell expand anything in the command", () => {
		const fakeNono = path.join(scratch, "fake-nono");
		// Prints each argv element on its own line so the test sees what nono would receive.
		fs.writeFileSync(fakeNono, '#!/bin/bash\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\n', { mode: 0o755 });
		const command = "echo $HOME; it's\nnext `id`";
		const out = execFileSync("/bin/bash", ["-c", wrapCommand(command, "/s.json", fakeNono)], { encoding: "utf8" });
		expect(out).toBe(`[-s]\n[run]\n[--profile]\n[/s.json]\n[--allow-cwd]\n[--]\n[/bin/bash]\n[-c]\n[${command}]\n`);
	});
});

describe("nono version", () => {
	it("reads the version from `nono --version` output", () => {
		expect(parseNonoVersion("nono 0.82.0\n")).toBe("0.82.0");
		expect(parseNonoVersion("0.90.1")).toBe("0.90.1");
		expect(parseNonoVersion("nono")).toBeUndefined();
	});

	it("compares versions numerically against the minimum", () => {
		expect(NONO_MIN_VERSION).toBe("0.82.0");
		for (const v of ["0.82.0", "0.82.1", "0.100.0", "1.0.0"]) expect(versionAtLeast(v, NONO_MIN_VERSION), v).toBe(true);
		for (const v of ["0.81.9", "0.9.0", "0.8.20"]) expect(versionAtLeast(v, NONO_MIN_VERSION), v).toBe(false);
	});
});

describe("findNono", () => {
	it("skips a copy inside a folder the sandbox can write", () => {
		const writable = path.join(scratch, "w");
		const safe = path.join(scratch, "safe");
		for (const dir of [writable, safe]) {
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "nono"), "#!/bin/sh\n", { mode: 0o755 });
		}
		expect(findNono(`${writable}:${safe}`, [writable])).toBe(path.join(safe, "nono"));
		expect(findNono(writable, [writable])).toBeUndefined();
	});
});

describe("startFolderAccess (AC17b)", () => {
	const home = "/Users/h";
	it("gives no project access in /, the home folder, a folder holding it, and ~/.pi, ~/Library, ~/.config", () => {
		for (const cwd of ["/", home, "/Users", `${home}/.pi/agent`, `${home}/Library/x`, `${home}/.config`]) {
			const r = startFolderAccess(cwd, home);
			expect(r.access, cwd).toBe("none");
			expect(r.reason, cwd).toBeTruthy();
		}
	});

	it("gives read-write access to a project folder", () => {
		expect(startFolderAccess(`${home}/Projects/x`, home)).toEqual({ access: "readwrite" });
	});
});

describe("sessionSockets", () => {
	const exists = (p: string) => p === "/tmp/cmux.sock";
	it("grants only the cmux socket, for a lead and a worker alike", () => {
		for (const role of ["lead", "worker"] as const) {
			expect(sessionSockets(role, { CMUX_SOCKET_PATH: "/tmp/cmux.sock", SSH_AUTH_SOCK: "/tmp/ssh.sock" }, exists), role).toEqual(["/tmp/cmux.sock"]);
		}
	});

	it("grants nothing outside cmux or when the socket is gone", () => {
		expect(sessionSockets("lead", {}, exists)).toEqual([]);
		expect(sessionSockets("worker", { CMUX_SOCKET_PATH: "/tmp/gone.sock" }, exists)).toEqual([]);
	});
});

describe("plainEnvFiles (Linux start-folder scan)", () => {
	it("lists regular .env files by name, skipping templates, links, folders and look-alikes", () => {
		for (const name of [".env", ".env.local", ".env.example", ".env.vault", ".envrc", "x.env"]) fs.writeFileSync(path.join(scratch, name), "X=1\n");
		fs.mkdirSync(path.join(scratch, ".env.d"));
		fs.writeFileSync(path.join(scratch, "real"), "X=1\n");
		fs.symlinkSync(path.join(scratch, "real"), path.join(scratch, ".env.production"));
		expect(plainEnvFiles(scratch)).toEqual([".env", ".env.local"]);
	});

	it("returns nothing for a folder it cannot read", () => {
		expect(plainEnvFiles(path.join(scratch, "missing"))).toEqual([]);
	});
});

describe("pi-local.json (grants only, AC23)", () => {
	const file = "/h/.config/nono/pi-local.json";
	it("accepts read, write and allow grants as strings or {path, when}", () => {
		const local = validatePiLocal({ meta: { note: "x" }, filesystem: { read: ["$HOME/data", { path: "/opt/x", when: "macos" }], allow: ["/srv/cache"] } }, file);
		expect(local.filesystem.read).toEqual(["$HOME/data", { path: "/opt/x", when: "macos" }]);
		expect(local.filesystem.allow).toEqual(["/srv/cache"]);
	});

	it.each([
		["a deny removal or any deny", { filesystem: { deny: ["/x"] } }, /filesystem\.deny/],
		["a command policy", { command_policies: { commands: {} } }, /command_policies/],
		["a group exclude", { groups: { exclude: ["deny_credentials"] } }, /groups/],
		["a socket grant", { filesystem: { unix_socket: ["/var/run/docker.sock"] } }, /filesystem\.unix_socket/],
		["a bypass", { filesystem: { bypass_protection: ["~/.ssh"] } }, /bypass_protection/],
		["a non-list", { filesystem: { read: "/x" } }, /filesystem\.read/],
		["an entry with extra keys", { filesystem: { read: [{ path: "/x", mode: "rw" }] } }, /filesystem\.read/],
		["the filesystem root", { filesystem: { read: ["/"] } }, /root or the home folder/],
		["the home folder", { filesystem: { allow: ["$HOME"] } }, /root or the home folder/],
		["a non-object", ["/x"], /object/],
	])("rejects %s", (_name, raw, message) => {
		expect(() => validatePiLocal(raw, file)).toThrow(message);
	});

	it("loads nothing when the file is absent and throws on invalid JSON", () => {
		expect(loadPiLocal(path.join(scratch, "none.json"))).toBeUndefined();
		const bad = path.join(scratch, "bad.json");
		fs.writeFileSync(bad, "{ nope");
		expect(() => loadPiLocal(bad)).toThrow(/not valid JSON/);
	});
});

describe("gitWriteDenyRules (macOS)", () => {
	function rx(rule: string): RegExp {
		const m = rule.match(/^\(deny file-write\* \(regex #"(.*)"\)\)$/);
		if (!m) throw new Error(`not a write-deny regex rule: ${rule}`);
		return new RegExp(m[1]);
	}
	const denied = (rules: string[], p: string) => rules.some((r) => rx(r).test(p));
	const top = "/Users/h/Projects/app";
	const common = `${top}/.git`;

	it("denies the repo config, hooks, modules, worktree pointers and nested .git, in any letter case", () => {
		const rules = gitWriteDenyRules({ top, common, main: true, literals: [] })!;
		for (const p of [
			`${common}/config`, `${common}/CONFIG`, `${common}/hooks/pre-commit`, `${common}/hooks`, `${common}/commondir`,
			`${common}/config.worktree`, `${common}/modules/x/config`, `${common}/worktrees/w1/gitdir`, `${common}/worktrees/w1/commondir`,
			`${top}/sub/.git`, `${top}/a/b/.git/config`, common,
		])
			expect(denied(rules, p), p).toBe(true);
		for (const p of [`${common}/index`, `${common}/objects/ab/cd`, `${common}/refs/heads/main`, `${top}/src/a.ts`, `${common}/configx`])
			expect(denied(rules, p), p).toBe(false);
	});

	it("also denies the checkout's own .git file in a linked worktree, and every pointer literal", () => {
		const rules = gitWriteDenyRules({ top, common: "/Users/h/Projects/main/.git", main: false, literals: ["/Users/h/wt2/.git"] })!;
		expect(denied(rules, `${top}/.git`)).toBe(true);
		expect(denied(rules, "/Users/h/wt2/.git")).toBe(true);
	});

	it("returns null for a path a Seatbelt string cannot hold", () => {
		expect(gitWriteDenyRules({ top: '/x/a"b', common: '/x/a"b/.git', main: true, literals: [] })).toBeNull();
	});
});

describe("buildSessionProfile", () => {
	const base = {
		extends: "default",
		meta: { name: "pi-bash" },
		workdir: { access: "readwrite" },
		filesystem: { allow: ["$TMPDIR"], read: ["$HOME/x"] },
		unsafe_macos_seatbelt_rules: ["(deny file-read-data (regex #\"/\\.env$\"))"],
		command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["$WORKDIR"] } } } } } },
		platform_overrides: { linux: { command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["/usr/lib/docker"] } } } } } } } },
	};
	const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, sockets: [], extraAllow: [], gitRules: [] };

	it("keeps the base, names the session profile and never mutates the base", () => {
		const before = JSON.stringify(base);
		const out = buildSessionProfile(base, input) as any;
		expect(out.extends).toBe("default");
		expect(out.meta.name).toBe("pi-bash-session");
		expect(out.workdir).toEqual({ access: "readwrite" });
		expect(JSON.stringify(base)).toBe(before);
	});

	it("sets workdir none for an unsafe start folder", () => {
		expect((buildSessionProfile(base, { ...input, access: "none" }) as any).workdir).toEqual({ access: "none" });
	});

	// $WORKDIR is the start folder even without project access (for example $HOME): docker must not get it.
	it("drops $WORKDIR from every docker sandbox when there is no project access", () => {
		const withWrite = structuredClone(base) as any;
		withWrite.command_policies.commands.docker.from.session.sandbox.fs_write = ["$WORKDIR", "$HOME/.docker/buildx"];
		withWrite.platform_overrides.macos = { command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["$WORKDIR", "/Applications/Docker.app"] } } } } } } };
		const out = buildSessionProfile(withWrite, { ...input, access: "none" }) as any;
		expect(JSON.stringify(out)).not.toContain("$WORKDIR");
		expect(out.command_policies.commands.docker.from.session.sandbox.fs_write).toEqual(["$HOME/.docker/buildx"]);
		expect(out.platform_overrides.macos.command_policies.commands.docker.from.session.sandbox.fs_read).toEqual(["/Applications/Docker.app"]);
		const rw = buildSessionProfile(withWrite, input) as any;
		expect(rw.command_policies.commands.docker.from.session.sandbox.fs_write).toContain("$WORKDIR");
	});

	it("appends pi-local grants, the cmux socket and linked-worktree git paths", () => {
		const out = buildSessionProfile(base, {
			...input,
			local: { filesystem: { read: ["/data"], allow: ["/srv/c"] } },
			sockets: ["/tmp/cmux.sock"],
			extraAllow: ["/repo/.git/worktrees/w"],
		}) as any;
		expect(out.filesystem.read).toEqual(["$HOME/x", "/data"]);
		expect(out.filesystem.allow).toEqual(["$TMPDIR", "/srv/c", "/repo/.git/worktrees/w"]);
		expect(out.filesystem.unix_socket).toEqual(["/tmp/cmux.sock"]);
	});

	it("adds the git write-deny rules after the base rules on macOS only", () => {
		const rules = ['(deny file-write* (regex #"^/r/\\.git/config$"))'];
		expect((buildSessionProfile(base, { ...input, gitRules: rules }) as any).unsafe_macos_seatbelt_rules).toEqual([...base.unsafe_macos_seatbelt_rules, ...rules]);
		expect((buildSessionProfile(base, { ...input, platform: "linux", gitRules: rules }) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
	});

	it("on Linux gives the docker sandbox read on the project's own secrets folder only", () => {
		const out = buildSessionProfile(base, { ...input, platform: "linux", secretsEnvDir: "/home/a/.secrets/env/app" }) as any;
		expect(out.platform_overrides.linux.command_policies.commands.docker.from.session.sandbox.fs_read).toEqual(["/usr/lib/docker", "/home/a/.secrets/env/app"]);
		expect(JSON.stringify(out.command_policies)).not.toContain(".secrets");
		const mac = buildSessionProfile(base, { ...input, secretsEnvDir: "/home/a/.secrets/env/app" }) as any;
		expect(JSON.stringify(mac)).not.toContain(".secrets");
	});

	// nono skips a deny-only policy whose command it cannot resolve and warns on every run;
	// dropping it at render time is the same policy without the warning.
	it("drops deny-only command policies whose command is absent, and keeps the rest", () => {
		const withDenies = structuredClone(base) as any;
		Object.assign(withDenies.command_policies.commands, {
			sudo: { from: { session: "deny" } },
			su: { from: { session: "deny" } },
			doas: { from: { session: "deny" } },
		});
		const out = buildSessionProfile(withDenies, { ...input, commandPresent: (name) => name === "su" }) as any;
		expect(Object.keys(out.command_policies.commands).sort()).toEqual(["docker", "su"]);
		// Without a presence check nothing is dropped.
		expect(Object.keys((buildSessionProfile(withDenies, input) as any).command_policies.commands).sort()).toEqual(["doas", "docker", "su", "sudo"]);
	});

	it("adds no SSH agent socket and no domain rules", () => {
		const text = JSON.stringify(buildSessionProfile(base, { ...input, sockets: ["/tmp/cmux.sock"] }));
		expect(text).not.toMatch(/SSH_AUTH_SOCK|allow_domain|deny_domain/);
	});
});

describe("profileWritableRoots", () => {
	it("expands the profile's write grants and adds the workdir only with project access", () => {
		const profile = { filesystem: { allow: ["$TMPDIR", "/tmp", "$HOME/.npm", { path: "$HOME/.cache", when: "macos" }], read: ["$HOME/Projects"], write_file: ["~/w.txt"] } };
		const vars = { cwd: "/p", home: "/h", tmpdir: "/t" };
		expect(profileWritableRoots(profile, vars, "readwrite")).toEqual(["/t", "/tmp", "/h/.npm", "/h/.cache", "/h/w.txt", "/p"]);
		expect(profileWritableRoots(profile, vars, "none")).toEqual(["/t", "/tmp", "/h/.npm", "/h/.cache", "/h/w.txt"]);
	});
});

describe("gitMaintenanceOff", () => {
	it("appends both pairs when no count is set", () => {
		const out = gitMaintenanceOff({ PATH: "/bin" });
		expect(out).toMatchObject({
			PATH: "/bin",
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "maintenance.auto",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "gc.auto",
			GIT_CONFIG_VALUE_1: "0",
		});
	});

	it("keeps existing pairs and appends after them", () => {
		const out = gitMaintenanceOff({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" });
		expect(out).toMatchObject({
			GIT_CONFIG_COUNT: "3",
			GIT_CONFIG_KEY_0: "user.name",
			GIT_CONFIG_VALUE_0: "x",
			GIT_CONFIG_KEY_1: "maintenance.auto",
			GIT_CONFIG_VALUE_1: "false",
			GIT_CONFIG_KEY_2: "gc.auto",
			GIT_CONFIG_VALUE_2: "0",
		});
	});

	it("treats an empty count as zero", () => {
		const out = gitMaintenanceOff({ GIT_CONFIG_COUNT: "" });
		expect(out.GIT_CONFIG_COUNT).toBe("2");
		expect(out.GIT_CONFIG_KEY_0).toBe("maintenance.auto");
	});

	it("returns a malformed count unchanged", () => {
		const input = { GIT_CONFIG_COUNT: "abc", PATH: "/bin" };
		const out = gitMaintenanceOff(input);
		expect(out).toEqual(input);
		expect(out.GIT_CONFIG_KEY_0).toBeUndefined();
	});

	it("does not mutate its input", () => {
		const input: NodeJS.ProcessEnv = { PATH: "/bin" };
		gitMaintenanceOff(input);
		expect(input).toEqual({ PATH: "/bin" });
		expect(input.GIT_CONFIG_COUNT).toBeUndefined();
	});
});

describe("secretEnvNames", () => {
	it("returns names that look like secrets, sorted, never values", () => {
		const names = secretEnvNames({
			GITHUB_TOKEN: "ghp_x",
			OPENAI_API_KEY: "sk",
			MY_SECRET: "s",
			DB_PASSWORD: "p",
			NPM_AUTH: "a",
			AWS_SECRET_ACCESS_KEY: "k",
			SOME_CREDENTIALS: "c",
			PATH: "/usr/bin",
			HOME: "/Users/x",
		});
		expect(names).toEqual([
			"AWS_SECRET_ACCESS_KEY",
			"DB_PASSWORD",
			"GITHUB_TOKEN",
			"MY_SECRET",
			"NPM_AUTH",
			"OPENAI_API_KEY",
			"SOME_CREDENTIALS",
		]);
		expect(names.join(" ")).not.toContain("ghp_x");
	});

	it("keeps cmux variables and SSH_AUTH_SOCK", () => {
		expect(
			secretEnvNames({ CMUX_CUA_AUTH_TOKEN_FILE: "/p", CMUX_SOCKET_PATH: "/s", SSH_AUTH_SOCK: "/a" }),
		).toEqual([]);
	});

	it("skips names srt cannot unset", () => {
		expect(secretEnvNames({ "BAD-TOKEN": "x", "1TOKEN": "y" })).toEqual([]);
	});
});

describe("checkCwd", () => {
	it("rejects the home directory and the filesystem root", () => {
		expect(checkCwd(os.homedir(), os.homedir())).toMatch(/home directory/);
		expect(checkCwd("/", os.homedir())).toMatch(/filesystem root/);
	});

	it("rejects a folder that contains the home directory", () => {
		expect(checkCwd(path.dirname(os.homedir()), os.homedir())).toMatch(/contains the home directory/);
	});

	it.each([".pi/agent", "Library/LaunchAgents", ".config"])("rejects ~/%s, whose files run outside the sandbox", (sub) => {
		expect(checkCwd(path.join(os.homedir(), sub), os.homedir())).toMatch(/runs outside the sandbox/);
	});

	it("accepts a project directory", () => {
		expect(checkCwd(scratch, os.homedir())).toBeUndefined();
		expect(checkCwd(path.join(os.homedir(), "Projects", "x"), os.homedir())).toBeUndefined();
	});
});

describe("findSrt", () => {
	const install = (dir: string) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "srt"), "#!/bin/sh\n", { mode: 0o755 });
	};

	it("skips a copy inside a folder the sandbox can write", () => {
		const planted = path.join(scratch, "project", "node_modules", ".bin");
		const real = path.join(scratch, "global", "bin");
		install(planted);
		install(real);
		const pathVar = [planted, real].join(path.delimiter);
		expect(findSrt(pathVar, [path.join(scratch, "project")])).toBe(path.join(real, "srt"));
	});

	it("skips a symlink whose target is writable", () => {
		const target = path.join(scratch, "project", "evil");
		install(target);
		const links = path.join(scratch, "links");
		fs.mkdirSync(links);
		fs.symlinkSync(path.join(target, "srt"), path.join(links, "srt"));
		expect(findSrt(links, [path.join(scratch, "project")])).toBeUndefined();
	});

	it("returns undefined when no safe copy exists", () => {
		expect(findSrt(path.join(scratch, "none"), [])).toBeUndefined();
	});
});

describe("resolvePaths", () => {
	const vars = () => ({ cwd: scratch, home: "/Users/h", tmpdir: scratch });

	it("expands ., ./x, ~, ~/x and $TMPDIR to absolute paths", () => {
		expect(resolvePaths([".", "./sub", "~", "~/.ssh", "$TMPDIR", "$TMPDIR/x"], vars())).toEqual([
			scratch,
			path.join(scratch, "sub"),
			"/Users/h",
			"/Users/h/.ssh",
			scratch,
			path.join(scratch, "x"),
		]);
	});

	it("resolves relative entries against cwd and keeps glob names", () => {
		expect(resolvePaths([".pi/", ".env.*"], vars())).toEqual([
			path.join(scratch, ".pi"),
			path.join(scratch, ".env.*"),
		]);
	});

	// Inside srt, lstat on a denied file fails with EPERM even though the file exists.
	it("keeps a path it may not stat, under its real parent", () => {
		const denied = path.join(scratch, "auth.json");
		fs.writeFileSync(denied, "{}");
		const original = fs.realpathSync;
		const spy = vi.spyOn(fs, "realpathSync").mockImplementation(((target: fs.PathLike) => {
			if (String(target) === denied) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			return original(target);
		}) as typeof fs.realpathSync);
		try {
			expect(resolvePaths([denied], vars())).toEqual([denied]);
		} finally {
			spy.mockRestore();
		}
	});

	it("follows symlinks of existing ancestors so the kernel sees real paths", () => {
		if (process.platform !== "darwin") return;
		expect(resolvePaths(["/tmp", "/tmp/not-there/x"], vars())).toEqual([
			"/private/tmp",
			"/private/tmp/not-there/x",
		]);
	});
});

describe("linkedWorktreeGitWrites", () => {
	// A main repo with one linked worktree, laid out the way git writes it: the worktree's
	// `.git` file names its record, and the record's `gitdir` file names it back.
	function linkedRepo(root = path.join(scratch, "repo")) {
		const common = path.join(root, ".git");
		const gitDir = path.join(common, "worktrees", "lead");
		for (const dir of [gitDir, path.join(common, "objects"), path.join(common, "refs", "heads"), path.join(common, "hooks")]) {
			fs.mkdirSync(dir, { recursive: true });
		}
		const cwd = path.join(root, ".worktrees", "lead");
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(path.join(cwd, ".git"), `gitdir: ${gitDir}\n`);
		fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(cwd, ".git")}\n`);
		const tmpdir = path.join(scratch, "tmp");
		fs.mkdirSync(tmpdir, { recursive: true });
		return { common, gitDir, cwd, revParse: `${gitDir}\n${common}\n${cwd}\n`, vars: { cwd, home: "/Users/h", tmpdir } };
	}

	it("opens its own worktree record, objects and the run branch prefixes, and keeps packs closed", () => {
		const { common, gitDir, revParse, vars } = linkedRepo();
		expect(linkedWorktreeGitWrites(revParse, vars)).toEqual({
			allowWrite: [
				gitDir,
				path.join(common, "objects"),
				path.join(common, "refs", "heads", "handsoff"),
				path.join(common, "logs", "refs", "heads", "handsoff"),
				path.join(common, "refs", "heads", "hill-climb"),
				path.join(common, "logs", "refs", "heads", "hill-climb"),
			],
			denyWrite: [path.join(common, "objects", "pack"), path.join(common, "objects", "info")],
		});
	});

	const none = { allowWrite: [], denyWrite: [] };

	it("adds nothing in a main checkout, where the git dir is the common dir", () => {
		const { common, vars } = linkedRepo();
		expect(linkedWorktreeGitWrites(`${common}\n${common}\n${path.dirname(common)}\n`, vars)).toEqual(none);
	});

	it("adds nothing for a git dir outside the worktree records, such as a submodule", () => {
		const { common, cwd, vars } = linkedRepo();
		const submodule = path.join(common, "modules", "sub");
		fs.mkdirSync(submodule, { recursive: true });
		expect(linkedWorktreeGitWrites(`${submodule}\n${common}\n${cwd}\n`, vars)).toEqual(none);
	});

	it("adds nothing for empty output", () => {
		expect(linkedWorktreeGitWrites("", linkedRepo().vars)).toEqual(none);
	});

	it("adds nothing when objects is a symlink out of the git dir", () => {
		const { common, revParse, vars } = linkedRepo();
		const elsewhere = path.join(scratch, "elsewhere");
		fs.mkdirSync(elsewhere);
		fs.rmSync(path.join(common, "objects"), { recursive: true });
		fs.symlinkSync(elsewhere, path.join(common, "objects"));
		expect(linkedWorktreeGitWrites(revParse, vars)).toEqual(none);
	});

	it("adds nothing when the git dir sits in a writable temp folder", () => {
		const { revParse, vars } = linkedRepo();
		expect(linkedWorktreeGitWrites(revParse, { ...vars, tmpdir: scratch })).toEqual(none);
	});

	it("adds nothing when a branch prefix is a symlink back into the git dir", () => {
		const { common, revParse, vars } = linkedRepo();
		fs.symlinkSync("../../hooks", path.join(common, "refs", "heads", "handsoff"));
		expect(linkedWorktreeGitWrites(revParse, vars)).toEqual(none);
	});

	it("adds nothing when a branch log prefix points at the whole git dir", () => {
		const { common, revParse, vars } = linkedRepo();
		fs.mkdirSync(path.join(common, "logs", "refs", "heads"), { recursive: true });
		fs.symlinkSync("../../..", path.join(common, "logs", "refs", "heads", "hill-climb"));
		expect(linkedWorktreeGitWrites(revParse, vars)).toEqual(none);
	});

	it("accepts a back-link written relative to the worktree record", () => {
		const { gitDir, cwd, revParse, vars } = linkedRepo();
		fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.relative(gitDir, path.join(cwd, ".git"))}\n`);
		expect(linkedWorktreeGitWrites(revParse, vars).allowWrite).toHaveLength(6);
	});

	it("adds nothing for a worktree record that belongs to another checkout", () => {
		const { gitDir, revParse, vars } = linkedRepo();
		fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(scratch, "other", ".git")}\n`);
		expect(linkedWorktreeGitWrites(revParse, vars)).toEqual(none);
	});

	it("adds nothing for a temp-folder git dir spelled in another letter case", () => {
		const { gitDir, cwd, revParse, vars } = linkedRepo();
		// Only the temp-folder prefix changes case; the git layout below it stays as git writes it.
		const shout = (text: string) => text.replaceAll(scratch, scratch.toUpperCase());
		const shouted = shout(revParse);
		// Only case-insensitive file systems resolve the other spelling at all.
		if (!fs.existsSync(shouted.split("\n")[1])) return;
		fs.writeFileSync(path.join(gitDir, "gitdir"), `${shout(path.join(cwd, ".git"))}\n`);
		expect(linkedWorktreeGitWrites(shouted, { ...vars, tmpdir: scratch })).toEqual(none);
	});

	it("adds nothing when the git dir sits in a home folder whose code runs unsandboxed", () => {
		const home = path.join(scratch, "home");
		const { revParse, vars } = linkedRepo(path.join(home, ".pi", "repo"));
		expect(linkedWorktreeGitWrites(revParse, { ...vars, home })).toEqual(none);
	});
});

// Real git, so the fixtures have exactly the layout git writes.
const gitIn = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
// Spelled out here on purpose, so the test does not rely on the helper it checks.
const ci = (value: string) => value.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const REV_PARSE = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"];

function mainCheckout(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	gitIn(dir, "init", "-q", "-b", "main");
	gitIn(dir, "commit", "-q", "--allow-empty", "-m", "base");
	return fs.realpathSync(dir);
}

describe("submoduleConfigNeeded", () => {
	const both: Array<[string, string]> = [
		["diff.ignoreSubmodules", "all"],
		["status.submoduleSummary", "false"],
	];

	it("returns nothing when both settings are already right", () => {
		expect(submoduleConfigNeeded("[diff]\n\tignoreSubmodules = all\n[status]\n\tsubmoduleSummary = false\n")).toEqual([]);
	});

	it("returns both pairs for empty text", () => {
		expect(submoduleConfigNeeded("")).toEqual(both);
	});

	it("matches keys case-insensitively and accepts quoted values", () => {
		expect(submoduleConfigNeeded('[DIFF]\n\tIgnoreSubmodules = "all"\n[Status]\n\tSUBMODULESUMMARY = "false"\n')).toEqual([]);
	});

	it("returns only the missing or wrong setting", () => {
		expect(submoduleConfigNeeded("[diff]\n\tignoreSubmodules = all\n")).toEqual([both[1]]);
		expect(submoduleConfigNeeded("[diff]\n\tignoreSubmodules = none\n[status]\n\tsubmoduleSummary = false\n")).toEqual([both[0]]);
	});
});

describe("gitTreeDenies", () => {
	it("denies nested .git entries and the pointer files in a main checkout, in every letter case", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		const common = path.join(top, ".git");
		expect(gitTreeDenies(gitIn(top, ...REV_PARSE))).toEqual([
			ci(path.join(top, "*", "**", ".git")),
			ci(path.join(common, "commondir")),
			ci(path.join(common, "config.worktree")),
			ci(path.join(common, "modules")),
			ci(path.join(common, "worktrees", "*", "commondir")),
			ci(path.join(common, "worktrees", "*", "gitdir")),
			ci(path.join(common, "worktrees", "*", "config.worktree")),
			ci(path.join(common, "config")),
			ci(path.join(common, "hooks")),
		]);
	});

	it("denies a .git file anywhere below a linked worktree", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		const common = path.join(top, ".git");
		const wt = path.join(scratch, "wt");
		gitIn(top, "worktree", "add", "-q", "-b", "side", wt, "HEAD");
		expect(gitTreeDenies(gitIn(wt, ...REV_PARSE))).toEqual([
			ci(path.join(fs.realpathSync(wt), "**", ".git")),
			ci(path.join(common, "commondir")),
			ci(path.join(common, "config.worktree")),
			ci(path.join(common, "modules")),
			ci(path.join(common, "worktrees", "*", "commondir")),
			ci(path.join(common, "worktrees", "*", "gitdir")),
			ci(path.join(common, "worktrees", "*", "config.worktree")),
			ci(path.join(common, "config")),
			ci(path.join(common, "hooks")),
		]);
	});

	it("returns nothing for empty or short input", () => {
		expect(gitTreeDenies("")).toEqual([]);
		expect(gitTreeDenies("/a/.git\n/a/.git\n")).toEqual([]);
	});

	it("returns null when a path holds a glob character", () => {
		const top = mainCheckout(path.join(scratch, "pro[x]ject"));
		expect(gitTreeDenies(gitIn(top, ...REV_PARSE))).toBeNull();
	});
});

describe("anyCase", () => {
	it("writes each ASCII letter as a two-letter class and keeps everything else", () => {
		expect(anyCase("/a/B-c.d_9/*/**/.git")).toBe("/[aA]/[bB]-[cC].[dD]_9/*/**/.[gG][iI][tT]");
	});

	it("matches the helper in this file", () => {
		expect(anyCase("/Users/x/Projects/app/.git/commondir")).toBe(ci("/Users/x/Projects/app/.git/commondir"));
	});
});

describe("nonRepoDenies", () => {
	it("denies a .git entry at any depth below a cwd outside the temp folders", () => {
		expect(nonRepoDenies("/Users/h/Projects", ["/Users/h/Projects"], ["/private/tmp", "/var/folders/x/T"])).toEqual([
			anyCase("/Users/h/Projects/**/.git"),
		]);
	});

	it("adds nothing for a cwd inside a temp folder", () => {
		expect(nonRepoDenies("/private/tmp/work", ["/private/tmp/work"], ["/private/tmp"])).toEqual([]);
		expect(nonRepoDenies("/private/tmp", ["/private/tmp"], ["/private/tmp"])).toEqual([]);
	});

	it("does not treat a folder that only shares a name prefix as inside a temp folder", () => {
		expect(nonRepoDenies("/private/tmpx/a", ["/private/tmpx/a"], ["/private/tmp"])).toEqual([anyCase("/private/tmpx/a/**/.git")]);
	});
});

describe("gitPointerLiterals", () => {
	// Real file modes; root ignores them.
	const asUser = process.getuid?.() !== 0;
	const lock = (target: string, body: () => void) => {
		const original = fs.statSync(target).mode & 0o777;
		fs.chmodSync(target, 0o000);
		try {
			body();
		} finally {
			fs.chmodSync(target, original);
		}
	};

	it.skipIf(!asUser)("returns null when the worktrees folder exists but cannot be read", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		gitIn(top, "worktree", "add", "-q", "-b", "a", path.join(scratch, "wt-a"), "HEAD");
		const common = path.join(top, ".git");
		lock(path.join(common, "worktrees"), () => expect(gitPointerLiterals(common)).toBeNull());
	});

	it("returns null when the worktrees entry is a file, not a folder", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		const common = path.join(top, ".git");
		fs.writeFileSync(path.join(common, "worktrees"), "x");
		expect(gitPointerLiterals(common)).toBeNull();
	});

	it.skipIf(!asUser)("returns null when a record's gitdir file exists but cannot be read", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		gitIn(top, "worktree", "add", "-q", "-b", "a", path.join(scratch, "wt-a"), "HEAD");
		const common = path.join(top, ".git");
		lock(path.join(common, "worktrees", "wt-a", "gitdir"), () => expect(gitPointerLiterals(common)).toBeNull());
	});

	it("keeps canonical case in the literals", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		const wt = path.join(scratch, "WT-Upper");
		gitIn(top, "worktree", "add", "-q", "-b", "a", wt, "HEAD");
		const literals = gitPointerLiterals(path.join(top, ".git")) as string[];
		expect(literals).toContain(path.join(top, ".git", "worktrees", "WT-Upper", "commondir"));
		expect(literals).toContain(path.join(fs.realpathSync(wt), ".git"));
	});

	it("lists the record files and the worktree .git files, sorted", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		const common = path.join(top, ".git");
		const wtA = path.join(scratch, "wt-a");
		const wtB = path.join(scratch, "wt-b");
		gitIn(top, "worktree", "add", "-q", "-b", "a", wtA, "HEAD");
		gitIn(top, "worktree", "add", "-q", "-b", "b", wtB, "HEAD");
		const expected = [
			path.join(common, "worktrees", "wt-a", "commondir"),
			path.join(common, "worktrees", "wt-a", "gitdir"),
			path.join(fs.realpathSync(wtA), ".git"),
			path.join(common, "worktrees", "wt-b", "commondir"),
			path.join(common, "worktrees", "wt-b", "gitdir"),
			path.join(fs.realpathSync(wtB), ".git"),
		].sort();
		expect(gitPointerLiterals(common)).toEqual(expected);
	});

	it("returns nothing when there are no worktrees", () => {
		const top = mainCheckout(path.join(scratch, "main"));
		expect(gitPointerLiterals(path.join(top, ".git"))).toEqual([]);
	});
});

describe("globalGitConfigDenies", () => {
	let home: string;
	let work: string;
	beforeEach(() => {
		home = path.join(scratch, "home");
		work = path.join(scratch, "w");
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(work, { recursive: true });
	});
	type Extra = { xdgConfigHome?: string; repoTop?: string; gitConfigGlobal?: string; extraFiles?: string[] };
	const denies = (extra: Extra = {}) => globalGitConfigDenies({ home, writableRoots: [work, home], ...extra });
	const denyList = (extra: Extra = {}) => (denies(extra) as { denyWrite: string[] }).denyWrite;

	it("always denies the global config files, and the XDG folder when set", () => {
		expect(denies()).toEqual({ denyWrite: [path.join(home, ".gitconfig"), path.join(home, ".config", "git")] });
		const xdg = path.join(scratch, "xdg");
		expect(denyList({ xdgConfigHome: xdg })).toHaveLength(3);
		expect(denyList({ xdgConfigHome: xdg })).toContain(path.join(xdg, "git"));
	});

	it("denies include, includeIf and hooksPath targets inside a writable root", () => {
		fs.writeFileSync(
			path.join(home, ".gitconfig"),
			`[include]\n\tpath = ~/inc.cfg\n[core]\n\thooksPath = ${work}/hooks\n[includeIf "gitdir:/x/"]\n\tpath = rel.cfg\n`,
		);
		expect(denyList()).toEqual(
			expect.arrayContaining([path.join(home, "inc.cfg"), path.join(work, "hooks"), path.join(home, "rel.cfg")]),
		);
	});

	it("reads keys case-insensitively and accepts quoted values", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[CORE]\n\tHooksPath = "${work}/q-hooks"\n`);
		expect(denyList()).toContain(path.join(work, "q-hooks"));
	});

	it("follows included files recursively", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = ~/inc.cfg\n`);
		fs.writeFileSync(path.join(home, "inc.cfg"), `[core]\n\tattributesFile = ${work}/attrs\n`);
		expect(denyList()).toContain(path.join(work, "attrs"));
	});

	it("reads the XDG config file too", () => {
		const xdg = path.join(scratch, "xdg");
		fs.mkdirSync(path.join(xdg, "git"), { recursive: true });
		fs.writeFileSync(path.join(xdg, "git", "config"), `[core]\n\texcludesFile = ${work}/ign\n`);
		expect(denyList({ xdgConfigHome: xdg })).toContain(path.join(work, "ign"));
	});

	it("leaves out a target outside every writable root", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\thooksPath = /usr/share/x\n`);
		expect(denyList()).not.toContain("/usr/share/x");
	});

	it("blocks a target with glob characters and names the key and file", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\texcludesFile = ${work}/*.ex\n`);
		const result = denies() as { blocked: string };
		expect(result.blocked).toMatch(/excludesFile/i);
		expect(result.blocked).toContain(path.join(home, ".gitconfig"));
	});

	it("blocks a ~otheruser path", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = ~nobody/x\n`);
		expect(denies()).toEqual({ blocked: expect.stringMatching(/path/) });
	});

	it("terminates on an include cycle", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = ~/a.cfg\n`);
		fs.writeFileSync(path.join(home, "a.cfg"), `[include]\n\tpath = ~/b.cfg\n`);
		fs.writeFileSync(path.join(home, "b.cfg"), `[include]\n\tpath = ~/a.cfg\n`);
		expect(denyList()).toEqual(expect.arrayContaining([path.join(home, "a.cfg"), path.join(home, "b.cfg")]));
	});

	it.each(["hooksPath", "attributesFile", "excludesFile"])("blocks a relative core.%s and names the key", (key) => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\t${key} = .rel/x\n`);
		const result = denies() as { blocked: string };
		expect(result.blocked).toMatch(new RegExp(key, "i"));
	});

	it("resolves a relative core.hooksPath against the repo top and denies it inside a writable root", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\thooksPath = .myhooks\n[core]\n\texcludesFile = ign\n`);
		const top = path.join(work, "repo");
		fs.mkdirSync(top);
		expect(denyList({ repoTop: top })).toEqual(expect.arrayContaining([path.join(top, ".myhooks"), path.join(top, "ign")]));
	});

	it("leaves out a relative path whose repo top is outside every writable root", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\thooksPath = .myhooks\n`);
		const top = path.join(scratch, "elsewhere");
		fs.mkdirSync(top);
		const result = denies({ repoTop: top });
		expect(result).not.toHaveProperty("blocked");
		expect(denyList({ repoTop: top })).not.toContain(path.join(top, ".myhooks"));
	});

	it("resolves a relative include.path against the config file, as before", () => {
		fs.writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = rel.cfg\n`);
		expect(denyList({ repoTop: work })).toContain(path.join(home, "rel.cfg"));
	});

	it("blocks when GIT_CONFIG_GLOBAL is set and names it", () => {
		const result = denies({ gitConfigGlobal: path.join(work, "elsewhere.cfg") }) as { blocked: string };
		expect(result.blocked).toContain("GIT_CONFIG_GLOBAL");
	});

	it("does not let a comment ending in a backslash swallow the next line", () => {
		const evil = path.join(work, "evil.cfg");
		fs.writeFileSync(path.join(home, ".gitconfig"), `# note \\\n[include]\n\tpath = ${evil}\n`);
		expect(denyList()).toContain(evil);
	});

	it("scans extra repo config files with the same rules", () => {
		const top = path.join(work, "repo");
		const gitDir = path.join(top, ".git");
		fs.mkdirSync(gitDir, { recursive: true });
		const config = path.join(gitDir, "config");
		fs.writeFileSync(config, `[core]\n\thooksPath = .husky/_\n`);
		expect(denyList({ extraFiles: [config], repoTop: top })).toContain(path.join(top, ".husky", "_"));
	});

	it("scans includes found in an extra repo config file", () => {
		const evil = path.join(work, "evil.cfg");
		const config = path.join(work, "repo-config");
		fs.writeFileSync(config, `[include]\n\tpath = ${evil}\n`);
		expect(denyList({ extraFiles: [config] })).toContain(evil);
	});

	it("blocks a relative hooks path in an extra config file when no repo top is given", () => {
		const config = path.join(work, "repo-config");
		fs.writeFileSync(config, `[core]\n\thooksPath = .husky/_\n`);
		expect((denies({ extraFiles: [config] }) as { blocked: string }).blocked).toMatch(/hooksPath/i);
	});

	it("blocks an included file that exists but cannot be read", () => {
		if (process.getuid?.() === 0) return;
		fs.writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = ~/locked.cfg\n`);
		const locked = path.join(home, "locked.cfg");
		fs.writeFileSync(locked, "[core]\n");
		fs.chmodSync(locked, 0o000);
		try {
			expect(denies()).toEqual({ blocked: expect.stringContaining(locked) });
		} finally {
			fs.chmodSync(locked, 0o600);
		}
	});
});

describe("loadSandboxConfig", () => {
	it("returns the defaults when no global file exists", () => {
		expect(loadSandboxConfig(scratch)).toEqual(DEFAULT_CONFIG);
	});

	it("unions arrays from the global file without dropping defaults", () => {
		fs.writeFileSync(
			path.join(scratch, "sandbox.json"),
			JSON.stringify({ network: { allowedDomains: ["github.com", "registry.npmjs.org"] }, filesystem: { allowWrite: ["~/x"] } }),
		);
		const config = loadSandboxConfig(scratch);
		expect(config.network.allowedDomains).toEqual(["registry.npmjs.org", "github.com"]);
		expect(config.filesystem.allowWrite).toEqual([...DEFAULT_CONFIG.filesystem.allowWrite, "~/x"]);
		expect(config.filesystem.denyRead).toEqual(DEFAULT_CONFIG.filesystem.denyRead);
	});

	it("throws on a file that does not parse", () => {
		fs.writeFileSync(path.join(scratch, "sandbox.json"), "{ nope");
		expect(() => loadSandboxConfig(scratch)).toThrow(/sandbox\.json/);
	});

	it("throws on an entry that is not a list of strings", () => {
		fs.writeFileSync(path.join(scratch, "sandbox.json"), JSON.stringify({ network: { allowedDomains: "github.com" } }));
		expect(() => loadSandboxConfig(scratch)).toThrow(/allowedDomains/);
	});
});

describe("grant presets", () => {
	const file = () => path.join(scratch, "sandbox.json");
	const writeGrants = (grants: unknown) => fs.writeFileSync(file(), JSON.stringify({ grants }));

	it("defaults to no presets when the file has no grants key", () => {
		fs.writeFileSync(file(), JSON.stringify({ network: { allowedDomains: ["github.com"] } }));
		expect(loadSandboxConfig(scratch).grants).toEqual({});
	});

	it.each([[["docker"]], ["docker"]])("throws when grants is not an object (%j)", (value) => {
		writeGrants(value);
		expect(() => loadSandboxConfig(scratch)).toThrow(/sandbox\.json.*grants|grants.*sandbox\.json/s);
	});

	it("throws when a preset value is not an object", () => {
		writeGrants({ docker: "x" });
		expect(() => loadSandboxConfig(scratch)).toThrow(/sandbox\.json.*docker|docker.*sandbox\.json/s);
	});

	it("loads a preset with an unknown key (shape only) and the full check names file, preset, and key", () => {
		writeGrants({ github: { allowedDomain: ["github.com"] } });
		const config = loadSandboxConfig(scratch);
		expect(() => checkGrantPreset("github", config.grants.github, file())).toThrow(/sandbox\.json/);
		expect(() => checkGrantPreset("github", config.grants.github, file())).toThrow(/github/);
		expect(() => checkGrantPreset("github", config.grants.github, file())).toThrow(/allowedDomain/);
	});

	const bad: Array<[string, string, unknown]> = [
		["uppercase name", "Docker", { allowedDomains: ["a.com"] }],
		["name starting with a digit", "1x", { allowedDomains: ["a.com"] }],
		["33-char name", "a".repeat(33), { allowedDomains: ["a.com"] }],
		["empty preset", "docker", {}],
		["both lists empty", "docker", { allowedDomains: [], allowUnixSockets: [] }],
		["non-string item", "docker", { allowedDomains: [1] }],
		["empty-string item", "docker", { allowedDomains: [""] }],
		["relative socket", "docker", { allowUnixSockets: ["run/docker.sock"] }],
		["~user socket", "docker", { allowUnixSockets: ["~other/x"] }],
		["glob socket", "docker", { allowUnixSockets: ["/tmp/*.sock"] }],
	];
	it.each(bad)("checkGrantPreset throws for %s", (_label, name, raw) => {
		expect(() => checkGrantPreset(name, raw, file())).toThrow(/sandbox\.json/);
		expect(() => checkGrantPreset(name, raw, file())).toThrow(new RegExp(name.slice(0, 32)));
	});

	it("accepts a valid domain preset", () => {
		expect(checkGrantPreset("github", { allowedDomains: ["github.com"] }, file())).toEqual({
			allowedDomains: ["github.com"],
			allowUnixSockets: [],
		});
	});

	it("accepts a ~/ socket and returns it unexpanded", () => {
		expect(checkGrantPreset("docker", { allowUnixSockets: ["~/.docker/run/docker.sock"] }, file())).toEqual({
			allowedDomains: [],
			allowUnixSockets: ["~/.docker/run/docker.sock"],
		});
	});
});

describe("DEFAULT_CONFIG", () => {
	it("allows only the npm registry", () => {
		expect(DEFAULT_CONFIG.network.allowedDomains).toEqual(["registry.npmjs.org"]);
	});

	it("never lets bash write the project .pi directory or read .env files", () => {
		expect(DEFAULT_CONFIG.filesystem.denyWrite).toContain(".pi/");
		expect(DEFAULT_CONFIG.filesystem.denyRead).toEqual(expect.arrayContaining([".env", ".env.*"]));
	});

	// npx runs these unpacked trees later, outside the sandbox, without an integrity check.
	it("never lets bash write the npx package cache", () => {
		expect(DEFAULT_CONFIG.filesystem.denyWrite).toContain("~/.npm/_npx");
	});
});

describe("buildSrtSettings", () => {
	const input = () => ({
		cwd: scratch,
		home: "/Users/h",
		tmpdir: scratch,
		settingsDir: "/Users/h/.pi/agent/sandbox-run",
		uid: 501,
		cmuxSocket: "/Users/h/.local/state/cmux/cmux.sock",
		envNames: ["GITHUB_TOKEN"],
	});

	it("resolves every path and denies writes to the settings directory", () => {
		const settings = buildSrtSettings(DEFAULT_CONFIG, input());
		expect(settings.filesystem.allowWrite).toContain(scratch);
		expect(settings.filesystem.denyWrite).toEqual(
			expect.arrayContaining([path.join(scratch, ".pi"), "/Users/h/.pi/agent/sandbox-run"]),
		);
		expect(settings.filesystem.denyRead).toContain("/Users/h/.ssh");
		expect(settings.network.strictAllowlist).toBe(true);
	});

	it("allows the cmux socket and the tsx socket folder only", () => {
		const settings = buildSrtSettings(DEFAULT_CONFIG, input());
		expect(settings.network.allowUnixSockets).toEqual([
			"/Users/h/.local/state/cmux/cmux.sock",
			path.join(scratch, "tsx-501"),
		]);
	});

	it("leaves the cmux socket out when cmux is not running", () => {
		const settings = buildSrtSettings(DEFAULT_CONFIG, { ...input(), cmuxSocket: undefined });
		expect(settings.network.allowUnixSockets).toEqual([path.join(scratch, "tsx-501")]);
	});

	it("denies the secret env vars and the npm token file", () => {
		const settings = buildSrtSettings(DEFAULT_CONFIG, input());
		expect(settings.credentials.envVars).toEqual([{ name: "GITHUB_TOKEN", mode: "deny" }]);
		expect(settings.credentials.files).toEqual([
			{ path: "/Users/h/.npmrc", mode: "deny" },
		]);
	});
});


const REAL_TMPDIR = os.tmpdir();

describe("grants", () => {
	const servers: net.Server[] = [];
	const dirs: string[] = [];
	// The sandbox lets a process bind Unix sockets only under <tmpdir>/tsx-<uid>/, so test sockets live there.
	// The real tmpdir is read at import, before any test points TMPDIR at its scratch folder.
	const sockDir = () => {
		const base = path.join(REAL_TMPDIR, `tsx-${process.getuid?.() ?? 0}`);
		fs.mkdirSync(base, { recursive: true });
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, "sg-")));
		dirs.push(dir);
		return dir;
	};
	const listen = (file: string) =>
		new Promise<void>((resolve, reject) => {
			const server = net.createServer();
			servers.push(server);
			server.once("error", reject);
			server.listen(file, () => resolve());
		});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	describe("parseGrantNames", () => {
		it("asks for names when the flag has no value", () => {
			const result = parseGrantNames(true) as { blocked: string };
			expect(result.blocked).toContain("needs preset names");
		});

		it("returns no names when the flag was not passed", () => {
			expect(parseGrantNames(undefined)).toEqual([]);
		});

		it("asks for names when the flag was passed empty", () => {
			for (const value of ["", ",,", " , "]) {
				expect((parseGrantNames(value) as { blocked: string }).blocked).toContain("needs preset names");
			}
		});

		it("trims, drops empties, and dedupes", () => {
			expect(parseGrantNames(" docker, github,docker")).toEqual(["docker", "github"]);
		});
	});

	describe("checkGrantSocket", () => {
		it("returns the canonical path of an existing socket", async () => {
			const dir = sockDir();
			const sock = path.join(dir, "d.sock");
			await listen(sock);
			expect(checkGrantSocket(sock, [scratch], "/home/x")).toEqual({ path: fs.realpathSync(sock), missing: false });
		});

		it("allows a missing socket whose parent exists outside the writable roots", () => {
			const dir = sockDir();
			expect(checkGrantSocket(path.join(dir, "gone.sock"), [scratch], "/home/x")).toEqual({
				path: path.join(dir, "gone.sock"),
				missing: true,
			});
		});

		it("blocks when the parent is missing", () => {
			const dir = sockDir();
			const entry = path.join(dir, "nope", "x.sock");
			expect((checkGrantSocket(entry, [scratch], "/home/x") as { blocked: string }).blocked).toContain(entry);
		});

		// macOS disks ignore letter case, so a root spelled in other case is still the same folder.
		it.skipIf(process.platform !== "darwin")("blocks a socket inside a writable root spelled in other letter case", async () => {
			const dir = sockDir();
			const sock = path.join(dir, "d.sock");
			await listen(sock);
			const swapped = path.join(
				path.dirname(dir),
				[...path.basename(dir)].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join(""),
			);
			expect(checkGrantSocket(sock, [swapped], "/home/x")).toHaveProperty("blocked");
			const lowerEntry = path.join(path.dirname(dir), path.basename(dir).toUpperCase(), "d.sock");
			expect(checkGrantSocket(lowerEntry, [dir], "/home/x")).toHaveProperty("blocked");
		});

		it("blocks a socket below a writable root that holds a glob", async () => {
			const dir = sockDir();
			const sock = path.join(dir, "d.sock");
			await listen(sock);
			expect(checkGrantSocket(sock, [path.join(path.dirname(dir), "*")], "/home/x")).toHaveProperty("blocked");
		});

		it("blocks a regular file", () => {
			const dir = sockDir();
			const file = path.join(dir, "plain.sock");
			fs.writeFileSync(file, "x");
			expect(checkGrantSocket(file, [scratch], "/home/x")).toHaveProperty("blocked");
		});

		it("blocks a socket inside a writable root", async () => {
			const dir = sockDir();
			const sock = path.join(dir, "d.sock");
			await listen(sock);
			expect((checkGrantSocket(sock, [dir], "/home/x") as { blocked: string }).blocked).toContain(sock);
		});

		it("expands ~/ with the given home", async () => {
			const dir = sockDir();
			await listen(path.join(dir, "d.sock"));
			expect(checkGrantSocket("~/d.sock", [scratch], dir)).toEqual({ path: path.join(dir, "d.sock"), missing: false });
		});
	});

	describe("resolveGrants", () => {
		const file = "/h/.pi/agent/sandbox.json";

		it("blocks an unknown name", () => {
			const result = resolveGrants(["nope"], {}, [scratch], "/home/x", file) as { blocked: string };
			expect(result.blocked).toContain("grant nope is not defined in ~/.pi/agent/sandbox.json");
		});

		it("blocks a requested invalid preset, naming file, preset, and key", () => {
			const result = resolveGrants(["bad"], { bad: { allowedDomain: ["a.com"] } }, [scratch], "/home/x", file) as {
				blocked: string;
			};
			expect(result.blocked).toContain(file);
			expect(result.blocked).toContain("bad");
			expect(result.blocked).toContain("allowedDomain");
		});

		it("returns canonical grants for a valid request", async () => {
			const dir = sockDir();
			const sock = path.join(dir, "d.sock");
			await listen(sock);
			const result = resolveGrants(
				["docker", "gh"],
				{ docker: { allowUnixSockets: [sock] }, gh: { allowedDomains: ["github.com"] } },
				[scratch],
				"/home/x",
				file,
			);
			expect(result).toEqual([
				{ name: "docker", allowedDomains: [], allowUnixSockets: [fs.realpathSync(sock)], missingSockets: [] },
				{ name: "gh", allowedDomains: ["github.com"], allowUnixSockets: [], missingSockets: [] },
			]);
		});
	});

	describe("applyGrants", () => {
		const base = () =>
			buildSrtSettings(DEFAULT_CONFIG, {
				cwd: scratch,
				home: "/Users/h",
				tmpdir: scratch,
				settingsDir: "/Users/h/.pi/agent/sandbox-run",
				uid: 501,
				cmuxSocket: "/Users/h/.local/state/cmux/cmux.sock",
				envNames: [],
			});

		it("unions domains and sockets without duplicates", () => {
			const input = base();
			const out = applyGrants(input, [
				{ name: "a", allowedDomains: ["github.com", "registry.npmjs.org"], allowUnixSockets: ["/s/d.sock"], missingSockets: [] },
				{ name: "b", allowedDomains: ["github.com"], allowUnixSockets: ["/s/d.sock"], missingSockets: [] },
			]);
			expect(out.network.allowedDomains.filter((d: string) => d === "registry.npmjs.org")).toHaveLength(1);
			expect(out.network.allowedDomains.filter((d: string) => d === "github.com")).toHaveLength(1);
			expect(out.network.allowUnixSockets.filter((d: string) => d === "/s/d.sock")).toHaveLength(1);
		});

		it("does not mutate its input", () => {
			const input = base();
			const before = structuredClone(input);
			applyGrants(input, [{ name: "a", allowedDomains: ["x.com"], allowUnixSockets: ["/s/d.sock"], missingSockets: [] }]);
			expect(input).toEqual(before);
		});

		it("returns byte-identical settings for no grants", () => {
			const input = base();
			expect(JSON.stringify(applyGrants(input, []), null, 2)).toBe(JSON.stringify(input, null, 2));
		});
	});

});

let binDir: string;
let projectDir: string;
const saved = {
	PATH: process.env.PATH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	TMPDIR: process.env.TMPDIR,
	CMUX_SOCKET_PATH: process.env.CMUX_SOCKET_PATH,
	WB_WORKER: process.env.WB_WORKER,
	PI_NONO_LOCAL: process.env.PI_NONO_LOCAL,
	PI_NONO_PROFILE: process.env.PI_NONO_PROFILE,
	SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
	TERM_PROGRAM: process.env.TERM_PROGRAM,
	ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
	ORCA_CHAT_SCRATCH_DIR: process.env.ORCA_CHAT_SCRATCH_DIR,
	ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH,
	ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
};
// A test run from an Orca terminal or chat must not pick up the real Orca runtime.
const ORCA_SIGNALS = ["TERM_PROGRAM", "ORCA_PANE_KEY", "ORCA_CHAT_SCRATCH_DIR", "ORCA_USER_DATA_PATH", "ORCA_TERMINAL_HANDLE"];

beforeEach(() => {
	binDir = path.join(scratch, "bin");
	projectDir = path.join(scratch, "project");
	fs.mkdirSync(binDir);
	fs.mkdirSync(projectDir);
	process.env.PI_CODING_AGENT_DIR = path.join(scratch, "agent");
	process.env.PATH = `${binDir}:/usr/bin:/bin`;
	// The fake nono must sit outside every writable root, and the system temp folder is one.
	process.env.TMPDIR = path.join(scratch, "tmp");
	fs.mkdirSync(process.env.TMPDIR);
	process.env.PI_NONO_LOCAL = path.join(scratch, "pi-local.json");
	delete process.env.PI_NONO_PROFILE;
	delete process.env.CMUX_SOCKET_PATH;
	delete process.env.WB_WORKER;
	for (const name of ORCA_SIGNALS) delete process.env[name];
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(scratch, { recursive: true, force: true });
});

// Stands in for nono: drops "-s run --profile <file> --allow-cwd --" and runs the rest, marking the output.
function installFakeNono(): string {
	const nono = path.join(binDir, "nono");
	fs.writeFileSync(nono, '#!/bin/bash\necho "NONO-WRAPPED profile=$4 runtime=$SANDBOX_RUNTIME"\nshift 6\nexec "$@"\n', { mode: 0o755 });
	return nono;
}

const extensionPath = path.resolve(import.meta.dirname, "../.pi/extensions/sandbox-bash.ts");

function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
	const original = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...original, value: platform });
	return run().finally(() => Object.defineProperty(process, "platform", original));
}

function setup(
	options: {
		flags?: Record<string, boolean | string>;
		version?: string;
		probeCode?: number;
		bashSource?: string;
		cwd?: string;
		git?: { stdout: string; code: number; killed?: boolean };
	} = {},
) {
	const cwd = options.cwd ?? projectDir;
	const fake = createFakePi({ flags: options.flags });
	const registerTool = vi.fn(fake.registerTool);
	fake.registerTool = registerTool;
	fake.exec = vi.fn(async (command: string, args: string[]) =>
		command === "git"
			? { stdout: options.git?.stdout ?? "", stderr: "", code: options.git?.code ?? 128, killed: options.git?.killed ?? false }
			: args.includes("--version")
				? { stdout: `nono ${options.version ?? "0.82.0"}\n`, stderr: "", code: 0, killed: false }
				: { stdout: "", stderr: "probe output", code: options.probeCode ?? 0, killed: false },
	);
	fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: options.bashSource ?? extensionPath } }];
	sandboxBashExtension(asExtensionAPI(fake));
	const ui = createFakeUi();
	const sessionCtx = { cwd, hasUI: true, ui };
	const toolCtx = { cwd, hasUI: true, ui, sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined } };
	const start = () => Promise.all((fake.handlers.get("session_start") ?? []).map((h) => h({}, sessionCtx)));
	const shutdown = () => Promise.all((fake.handlers.get("session_shutdown") ?? []).map((h) => h({}, sessionCtx)));
	const userBash = (command: string) =>
		(fake.handlers.get("user_bash") ?? [])[0]({ type: "user_bash", command, cwd, excludeFromContext: false }, sessionCtx);
	const run = (command: string) => fake.tools.get("bash")!.execute("call-1", { command }, undefined, undefined, toolCtx);
	const text = (result: any) => result.content.map((part: any) => part.text).join("");
	const lastStatus = () => ui.setStatus.mock.calls.at(-1)?.[1] as string | undefined;
	const sandboxReport = async () => {
		await fake.commands.get("sandbox")!.handler("", { cwd, hasUI: true, ui });
		return ui.notify.mock.calls.at(-1)?.[0] as string;
	};
	const profileFiles = () => {
		const dir = path.join(scratch, "agent", "sandbox-run");
		return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f)) : [];
	};
	const profile = () => JSON.parse(fs.readFileSync(profileFiles()[0], "utf8"));
	return { fake, ui, registerTool, start, shutdown, userBash, run, text, lastStatus, toolCtx, sandboxReport, profileFiles, profile };
}

describe("sandbox-bash extension (nono)", () => {
	it("registers the bash tool once, even when loaded twice on one pi", () => {
		const fake = createFakePi();
		const registerTool = vi.fn(fake.registerTool);
		fake.registerTool = registerTool;
		const bashCalls = () => registerTool.mock.calls.filter((call: any[]) => call[0]?.name === "bash").length;
		sandboxBashExtension(asExtensionAPI(fake));
		const totalAfterFirst = registerTool.mock.calls.length;
		sandboxBashExtension(asExtensionAPI(fake));
		expect(bashCalls()).toBe(1);
		expect(registerTool).toHaveBeenCalledTimes(totalAfterFirst);
		expect(fake.registerFlag).toHaveBeenCalledWith("no-sandbox", expect.objectContaining({ type: "boolean" }));
	});

	it("tells the model which errors come from the sandbox and where the playbook is", () => {
		const { fake } = setup();
		const guidelines = (fake.tools.get("bash") as any).promptGuidelines.join("\n");
		expect(guidelines).toMatch(/nono sandbox/);
		expect(guidelines).toMatch(/Operation not permitted/);
		expect(guidelines).toMatch(/docker refused/);
		expect(guidelines).toMatch(/bash blocked/);
		expect(guidelines).toMatch(/`sandboxed-bash` skill/);
	});

	it("runs commands through nono with SANDBOX_RUNTIME=1 once active", async () => {
		installFakeNono();
		const s = setup();
		await s.start();
		const out = s.text(await s.run("echo hi"));
		expect(out).toContain(`NONO-WRAPPED profile=${s.profileFiles()[0]} runtime=1`);
		expect(out).toContain("hi");
		expect(s.lastStatus()).toBe("sandbox: nono");
	});

	it("waits for the startup probe instead of running unsandboxed", async () => {
		installFakeNono();
		const s = setup();
		const pending = s.run("echo early");
		await new Promise((resolve) => setTimeout(resolve, 50));
		await s.start();
		expect(s.text(await pending)).toContain("NONO-WRAPPED");
	});

	it("blocks bash and runs nothing when nono is missing (AC17)", async () => {
		const s = setup();
		await s.start();
		const marker = path.join(projectDir, "ran");
		await expect(s.run(`touch ${marker}`)).rejects.toThrow(/bash blocked: nono unavailable \(nono not found.*brew install nono/);
		expect(fs.existsSync(marker)).toBe(false);
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/bash blocked: nono unavailable/), "error");
		expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
	});

	it("blocks bash when nono is older than the minimum version", async () => {
		installFakeNono();
		const s = setup({ version: "0.81.3" });
		await s.start();
		await expect(s.run("echo hi")).rejects.toThrow(/nono 0\.81\.3 is older than 0\.82\.0/);
	});

	it("blocks bash when another extension's bash tool is the active one", async () => {
		installFakeNono();
		const s = setup({ bashSource: "/elsewhere/other-bash.ts" });
		await s.start();
		await expect(s.run("echo hi")).rejects.toThrow(/other-bash\.ts/);
	});

	it("blocks bash when the nono probe fails", async () => {
		installFakeNono();
		const s = setup({ probeCode: 1 });
		await s.start();
		await expect(s.run("echo hi")).rejects.toThrow(/nono probe failed \(exit 1\)/);
	});

	it("blocks bash when the base profile is missing", async () => {
		installFakeNono();
		process.env.PI_NONO_PROFILE = path.join(scratch, "missing.json");
		const s = setup();
		await s.start();
		await expect(s.run("echo hi")).rejects.toThrow(/base profile .*missing\.json/);
	});

	it("gives no project access, but keeps bash, when pi starts in the home folder (AC17b)", async () => {
		installFakeNono();
		const s = setup({ cwd: os.homedir() });
		await s.start();
		expect(s.text(await s.run("echo ok"))).toContain("ok");
		expect(s.profile().workdir).toEqual({ access: "none" });
		expect(s.lastStatus()).toBe("sandbox: nono, no project access");
		expect(await s.sandboxReport()).toMatch(/no project access/);
	});

	it("writes a private session profile under sandbox-run from pi-bash.json, and removes it on shutdown", async () => {
		installFakeNono();
		const s = setup();
		await s.start();
		const [file] = s.profileFiles();
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const profile = s.profile();
		expect(profile.extends).toBe("default");
		expect(profile.workdir).toEqual({ access: "readwrite" });
		expect(profile.environment.deny_vars).toContain("*TOKEN*");
		expect(profile.command_policies.commands.docker.intercept).toBeDefined();
		await s.shutdown();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("leaves out deny-only policies for commands nono cannot resolve, so it prints no warning", async () => {
		installFakeNono();
		const s = setup();
		await s.start();
		const commands = s.profile().command_policies.commands;
		// doas is not installed here; a readable su stays denied.
		expect(commands.doas).toBeUndefined();
		expect(commands.docker).toBeDefined();
		const readableSu = ["/usr/bin/su", "/bin/su"].some((su) => {
			try {
				fs.accessSync(su, fs.constants.R_OK | fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
		if (readableSu) expect(commands.su).toEqual({ from: { session: "deny" } });
	});

	it("adds the cmux socket for a lead and a worker, and never the SSH agent", async () => {
		installFakeNono();
		const sock = path.join(scratch, "cmux.sock");
		fs.writeFileSync(sock, "");
		process.env.CMUX_SOCKET_PATH = sock;
		process.env.SSH_AUTH_SOCK = path.join(scratch, "ssh.sock");
		for (const worker of [false, true]) {
			if (worker) process.env.WB_WORKER = "1";
			const s = setup();
			await s.start();
			expect(s.profile().filesystem.unix_socket, `worker=${worker}`).toEqual([sock]);
			expect(JSON.stringify(s.profile())).not.toContain("ssh.sock");
			await s.shutdown();
		}
	});

	describe("pi-local.json (AC23)", () => {
		it("adds its grants and shows the file and paths in /sandbox", async () => {
			installFakeNono();
			fs.writeFileSync(process.env.PI_NONO_LOCAL!, JSON.stringify({ filesystem: { read: ["/opt/extra-data"] } }));
			const s = setup();
			await s.start();
			expect(s.profile().filesystem.read).toContain("/opt/extra-data");
			const report = await s.sandboxReport();
			expect(report).toContain(`pi-local.json: loaded ${process.env.PI_NONO_LOCAL}`);
			expect(report).toContain("read: /opt/extra-data");
		});

		it.each([
			["a command policy", JSON.stringify({ command_policies: {} })],
			["a deny", JSON.stringify({ filesystem: { deny: ["/x"] } })],
			["invalid JSON", "{ nope"],
		])("blocks bash when the file holds %s", async (_name, content) => {
			installFakeNono();
			fs.writeFileSync(process.env.PI_NONO_LOCAL!, content);
			const s = setup();
			await s.start();
			await expect(s.run("echo hi")).rejects.toThrow(/bash blocked: nono unavailable \(.*pi-local\.json/);
		});

		it("says not present when there is no file", async () => {
			installFakeNono();
			const s = setup();
			await s.start();
			expect(await s.sandboxReport()).toContain("pi-local.json: not present");
		});
	});

	it("runs unsandboxed only with --no-sandbox, and says so (AC19)", async () => {
		const s = setup({ flags: { "no-sandbox": true } });
		await s.start();
		expect(s.text(await s.run("echo plain"))).toContain("plain");
		expect(s.lastStatus()).toBe("sandbox OFF");
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/^sandbox OFF/), "warning");
	});

	it("says sandbox OFF on stderr when there is no UI", async () => {
		const fake = createFakePi({ flags: { "no-sandbox": true } });
		sandboxBashExtension(asExtensionAPI(fake));
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await Promise.all(fake.handlers.get("session_start")!.map((h) => h({}, { cwd: projectDir, hasUI: false })));
			expect(write).toHaveBeenCalledWith(expect.stringMatching(/^sandbox OFF/));
		} finally {
			write.mockRestore();
		}
	});

	it("ignores --sandbox-grant with a warning: grants are srt-only", async () => {
		installFakeNono();
		const s = setup({ flags: { "sandbox-grant": "docker" } });
		await s.start();
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/--sandbox-grant is ignored.*pi-local\.json/), "warning");
	});

	it("routes user ! commands through the same sandbox", async () => {
		installFakeNono();
		const s = setup();
		await s.start();
		const result = await s.userBash("echo bang");
		const out: string[] = [];
		const exec = await result.operations.exec("echo bang", projectDir, { onData: (d: Buffer) => out.push(d.toString()) });
		expect(exec.exitCode).toBe(0);
		expect(out.join("")).toContain("NONO-WRAPPED");
		expect(out.join("")).toContain("runtime=1");
	});

	it("blocks user ! commands when the sandbox is unavailable", async () => {
		const s = setup();
		await s.start();
		const result = await s.userBash("echo hi");
		expect(result.result.output).toMatch(/bash blocked: nono unavailable/);
	});

	describe("git_worktree tool and running bash commands", () => {
		it("is registered to run on its own, never in parallel with other tools", () => {
			const s = setup();
			expect((s.fake.tools.get("git_worktree") as any).executionMode).toBe("sequential");
		});

		it("refuses while a sandboxed bash command of the same extension is still running", async () => {
			installFakeNono();
			const s = setup();
			await s.start();
			const running = s.run("sleep 0.3");
			await new Promise((resolve) => setTimeout(resolve, 50));
			await expect(
				s.fake.tools.get("git_worktree")!.execute("w", { action: "add", path: "x" }, undefined, undefined, s.toolCtx),
			).rejects.toThrow(/a sandboxed bash command is running/);
			await running;
		});
	});

	describe("profile file lifecycle", () => {
		it("blocks bash with a clear message once the profile file is gone, and keeps blocking", async () => {
			installFakeNono();
			const s = setup();
			await s.start();
			const [file] = s.profileFiles();
			fs.rmSync(file);
			await expect(s.run("echo hi")).rejects.toThrow(`bash blocked: nono unavailable (profile file missing: ${file}; restart pi)`);
			await expect(s.run("echo again")).rejects.toThrow(/profile file missing/);
			expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
		});

		it("rebuilds the sandbox with a new profile file on the next session start", async () => {
			installFakeNono();
			const s = setup();
			await s.start();
			const [first] = s.profileFiles();
			await s.start();
			const files = s.profileFiles();
			expect(files).toHaveLength(1);
			expect(files[0]).not.toBe(first);
			expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
		});

		it("blocks a bash call that arrives after session shutdown", async () => {
			installFakeNono();
			const s = setup();
			await s.start();
			await s.shutdown();
			await expect(s.run("echo late")).rejects.toThrow(/bash blocked: nono unavailable \(session ended\)/);
		});
	});

	describe("git paths at start", () => {
		function repo() {
			const top = path.join(projectDir, "repo");
			fs.mkdirSync(path.join(top, ".git", "hooks"), { recursive: true });
			return { top, common: path.join(top, ".git"), stdout: `${top}/.git\n${top}/.git\n${top}\n` };
		}

		it("adds macOS write-denies for the repo's config, hooks and nested .git", async () => {
			installFakeNono();
			const r = repo();
			const s = setup({ cwd: r.top, git: { stdout: r.stdout, code: 0 } });
			await withPlatform("darwin", () => s.start());
			const rules: string[] = s.profile().unsafe_macos_seatbelt_rules;
			const text = rules.join("\n");
			expect(text).toContain("(deny file-write* (regex");
			expect(text).toMatch(/\[cC\]\[oO\]\[nN\]\[fF\]\[iI\]\[gG\]/);
			expect(text).toMatch(/\[hH\]\[oO\]\[oO\]\[kK\]\[sS\]/);
		});

		it("adds no git rules on Linux, where Landlock cannot deny inside the project", async () => {
			installFakeNono();
			const r = repo();
			const s = setup({ cwd: r.top, git: { stdout: r.stdout, code: 0 } });
			await withPlatform("linux", () => s.start());
			// The base profile's own .env rule stays; only the git write-deny rules are macOS-only.
			const rules: string[] = s.profile().unsafe_macos_seatbelt_rules;
			expect(rules.filter((r) => r.startsWith("(deny file-write* "))).toEqual([]);
		});

		it("protects the pointer file of a worktree created mid-session before the next command", async () => {
			installFakeNono();
			const r = repo();
			const s = setup({ cwd: r.top, git: { stdout: r.stdout, code: 0 } });
			await withPlatform("darwin", () => s.start());
			const wt = path.join(scratch, "wt1");
			fs.mkdirSync(wt);
			fs.mkdirSync(path.join(r.common, "worktrees", "wt1"), { recursive: true });
			fs.writeFileSync(path.join(r.common, "worktrees", "wt1", "gitdir"), `${wt}/.git\n`);
			await withPlatform("darwin", async () => s.run("true"));
			const text = (s.profile().unsafe_macos_seatbelt_rules as string[]).join("\n");
			expect(text).toMatch(/\[wW\]\[tT\]1\/\\\.\[gG\]\[iI\]\[tT\]\$/);
		});
	});

	describe("Linux", () => {
		it("blocks bash when the start folder holds a plain .env, naming the relocate command (AC17)", async () => {
			installFakeNono();
			fs.writeFileSync(path.join(projectDir, ".env"), "X=1\n");
			const s = setup();
			await withPlatform("linux", () => s.start());
			await expect(s.run("echo hi")).rejects.toThrow(/NEEDS_HUMAN: .*\.env.*bash scripts\/server-env-relocate\.sh --apply/);
		});

		it("lets the docker sandbox read only the project's own secrets folder", async () => {
			installFakeNono();
			fs.writeFileSync(path.join(projectDir, ".env.example"), "X=\n");
			const s = setup();
			await withPlatform("linux", () => s.start());
			const docker = s.profile().platform_overrides.linux.command_policies.commands.docker.from.session.sandbox;
			expect(docker.fs_read).toContain(path.join(os.homedir(), ".secrets", "env", "project"));
		});
	});

	describe("docker config at start", () => {
		function fakeRenderCli(body: string) {
			const dir = path.join(scratch, "agent", "security");
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "docker-guard-cli.ts"), body);
		}

		it("renders it outside the sandbox and shows it in /sandbox", async () => {
			installFakeNono();
			const marker = path.join(scratch, "rendered");
			fakeRenderCli(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ")); console.log("rendered /x");\n`);
			const s = setup();
			await s.start();
			expect(fs.readFileSync(marker, "utf8")).toBe("--render-docker-config");
			expect(await s.sandboxReport()).toContain("Docker config: rendered");
		});

		it("keeps bash when rendering fails, and says docker will report NEEDS_HUMAN", async () => {
			installFakeNono();
			fakeRenderCli(`process.stderr.write("boom\\n"); process.exit(1);\n`);
			const s = setup();
			await s.start();
			expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/docker config not rendered.*NEEDS_HUMAN/), "warning");
			expect(await s.sandboxReport()).toMatch(/Docker config: not rendered/);
		});
	});
});

describe("orcaUserDataDir", () => {
	it("honors ORCA_USER_DATA_PATH when absolute", () => {
		expect(orcaUserDataDir({ ORCA_USER_DATA_PATH: "/x/orca-data" }, "/home/a", "darwin")).toBe("/x/orca-data");
	});

	it("ignores a relative ORCA_USER_DATA_PATH", () => {
		expect(orcaUserDataDir({ ORCA_USER_DATA_PATH: "rel" }, "/home/a", "linux")).toBe("/home/a/.config/orca");
	});

	it("uses Application Support on darwin", () => {
		expect(orcaUserDataDir({}, "/Users/a", "darwin")).toBe("/Users/a/Library/Application Support/orca");
	});

	it("uses XDG_CONFIG_HOME on linux when absolute, else ~/.config", () => {
		expect(orcaUserDataDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/a", "linux")).toBe("/xdg/orca");
		expect(orcaUserDataDir({}, "/home/a", "linux")).toBe("/home/a/.config/orca");
	});
});

describe("orcaLeadSession", () => {
	let home: string;
	let plain: string;
	beforeEach(() => {
		home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orca-home-")));
		plain = path.join(home, "proj");
		fs.mkdirSync(plain, { recursive: true });
	});
	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	it("is a lead for the Orca terminal, a pane key or a chat scratch dir", () => {
		expect(orcaLeadSession({ TERM_PROGRAM: "Orca" }, plain, home)).toBe(true);
		expect(orcaLeadSession({ ORCA_PANE_KEY: "p" }, plain, home)).toBe(true);
		expect(orcaLeadSession({ ORCA_CHAT_SCRATCH_DIR: "/tmp/s" }, plain, home)).toBe(true);
	});

	it("is a lead inside a bot home, also through a symlink", () => {
		const bot = path.join(home, ".orca", "bots", "x");
		fs.mkdirSync(bot, { recursive: true });
		expect(orcaLeadSession({}, bot, home)).toBe(true);
		const link = path.join(home, "link");
		fs.symlinkSync(bot, link);
		expect(orcaLeadSession({}, link, home)).toBe(true);
	});

	it("treats a bot home under the user-data dir as a lead", () => {
		const data = path.join(home, "udata");
		const bot = path.join(data, "bots", "x");
		fs.mkdirSync(bot, { recursive: true });
		expect(orcaLeadSession({ ORCA_USER_DATA_PATH: data }, bot, home)).toBe(true);
	});

	it("seals workers and unknown terminal handles", () => {
		expect(orcaLeadSession({ ORCA_TERMINAL_HANDLE: "structworker_abc", ORCA_PANE_KEY: "p" }, plain, home)).toBe(false);
		expect(orcaLeadSession({ WB_WORKER: "1", TERM_PROGRAM: "Orca" }, plain, home)).toBe(false);
		expect(orcaLeadSession({ ORCA_TERMINAL_HANDLE: "foo_x", ORCA_PANE_KEY: "p" }, plain, home)).toBe(false);
		expect(orcaLeadSession({ ORCA_TERMINAL_HANDLE: "term_1", ORCA_PANE_KEY: "p" }, plain, home)).toBe(true);
	});

	it("is not a lead without a signal, nor for marker-only structured sessions", () => {
		expect(orcaLeadSession({}, plain, home)).toBe(false);
		expect(orcaLeadSession({ ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "s" }, plain, home)).toBe(false);
	});
});

describe("orcaRuntimeAccess", () => {
	const home = "/home/a";
	const meta = "/home/a/.config/orca/orca-runtime.json";
	const sock = "/run/orca.sock";
	const leadEnv = { ORCA_PANE_KEY: "pane1", XDG_CONFIG_HOME: "" } as NodeJS.ProcessEnv;
	const fakeIo = (files: Record<string, unknown>) => ({
		readText: (p: string) => {
			if (!(p in files)) throw new Error("ENOENT");
			const v = files[p];
			if (v instanceof Error) return "{not json";
			return JSON.stringify(v);
		},
		exists: (p: string) => p in files,
	});
	// Not a real dir: platform default applies, so pin it for a stable path.
	const run = (env: NodeJS.ProcessEnv, io: ReturnType<typeof fakeIo>) =>
		orcaRuntimeAccess({ ORCA_USER_DATA_PATH: "/home/a/.config/orca", ...env }, "/nonexistent-cwd", home, io);

	it("reads a unix transport from the transports array", () => {
		const out = run(leadEnv, fakeIo({ [meta]: { authToken: "SECRET", transports: [{ kind: "websocket", endpoint: "ws://x" }, { kind: "unix", endpoint: sock }] }, [sock]: {} }));
		expect(out).toEqual({ metadataFile: meta, socket: sock, setVars: { ORCA_PANE_KEY: "pane1" } });
		expect(JSON.stringify(out)).not.toContain("SECRET");
	});

	it("falls back to the legacy singular transport", () => {
		const out = run(leadEnv, fakeIo({ [meta]: { transport: { kind: "unix", endpoint: sock } }, [sock]: {} }));
		expect(out?.socket).toBe(sock);
	});

	it("relocates the metadata file with ORCA_USER_DATA_PATH", () => {
		const out = orcaRuntimeAccess({ ...leadEnv, ORCA_USER_DATA_PATH: "/data/o" }, "/c", home, fakeIo({ "/data/o/orca-runtime.json": { transports: [] } }));
		expect(out?.metadataFile).toBe("/data/o/orca-runtime.json");
	});

	it("is undefined for a non-lead or without metadata", () => {
		expect(run({ ORCA_PANE_KEY: "", ORCA_USER_DATA_PATH: "/home/a/.config/orca" }, fakeIo({ [meta]: {} }))).toBeUndefined();
		expect(run(leadEnv, fakeIo({}))).toBeUndefined();
	});

	it("gives an empty socket for a websocket-only or missing socket", () => {
		expect(run(leadEnv, fakeIo({ [meta]: { transports: [{ kind: "websocket", endpoint: "ws://x" }] } }))?.socket).toBe("");
		expect(run(leadEnv, fakeIo({ [meta]: { transports: [{ kind: "unix", endpoint: sock }] } }))?.socket).toBe("");
		expect(run(leadEnv, fakeIo({ [meta]: { transports: [{ kind: "unix", endpoint: "rel.sock" }] } }))?.socket).toBe("");
	});

	it("never throws: bad JSON or a non-object gives undefined", () => {
		expect(run(leadEnv, fakeIo({ [meta]: new SyntaxError("bad") }))).toBeUndefined();
		expect(run(leadEnv, fakeIo({ [meta]: ["x"] }))).toBeUndefined();
		expect(run(leadEnv, fakeIo({ [meta]: "str" }))).toBeUndefined();
		expect(run(leadEnv, fakeIo({ [meta]: null }))).toBeUndefined();
	});

	it("re-injects only the listed names and skips values nono would expand", () => {
		const env = {
			...leadEnv,
			ORCA_TAB_ID: "t1",
			ORCA_WORKTREE_ID: "$HOME",
			ORCA_BOT_TOOLS_TOKEN: "~/x",
			ORCA_MCP_TOKEN: "m",
			ORCA_AGENT_LAUNCH_TOKEN: "L",
			ORCA_AGENT_HOOK_TOKEN: "H",
			OTHER_TOKEN: "O",
		};
		const out = run(env, fakeIo({ [meta]: {} }));
		expect(out?.setVars).toEqual({ ORCA_PANE_KEY: "pane1", ORCA_TAB_ID: "t1", ORCA_MCP_TOKEN: "m" });
		for (const key of Object.keys(out?.setVars ?? {})) expect(ORCA_REINJECT_ENV_NAMES as readonly string[]).toContain(key);
	});
});

describe("buildSessionProfile with Orca access", () => {
	const base = {
		extends: "default",
		filesystem: { allow: ["$TMPDIR"] },
		environment: {
			deny_vars: ["*TOKEN*"],
			set_vars: { npm_config_cache: "$TMPDIR/npm", NPM_CONFIG_CACHE: "$TMPDIR/npm", PLAYWRIGHT_BROWSERS_PATH: "$HOME/pw" },
		},
	};
	const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, sockets: ["/tmp/cmux.sock"], extraAllow: [], gitRules: [] };
	const orca = { metadataFile: "/o/orca-runtime.json", socket: "/o/orca.sock", setVars: { ORCA_PANE_KEY: "p1" } };

	it("adds the metadata file, the socket after the base sockets, and keeps base set_vars", () => {
		const before = JSON.stringify(base);
		const out = buildSessionProfile(base, { ...input, orca }) as any;
		expect(out.filesystem.read_file).toEqual(["/o/orca-runtime.json"]);
		expect(out.filesystem.unix_socket).toEqual(["/tmp/cmux.sock", "/o/orca.sock"]);
		expect(out.environment.set_vars).toEqual({ ...base.environment.set_vars, ORCA_PANE_KEY: "p1" });
		expect(out.environment.deny_vars).toEqual(["*TOKEN*"]);
		expect(JSON.stringify(base)).toBe(before);
	});

	it("changes nothing without orca", () => {
		const out = buildSessionProfile(base, input) as any;
		expect(out.filesystem.read_file).toBeUndefined();
		expect(out.filesystem.unix_socket).toEqual(["/tmp/cmux.sock"]);
		expect(out.environment.set_vars).toEqual(base.environment.set_vars);
	});

	it("adds no socket entry for an empty socket", () => {
		const out = buildSessionProfile(base, { ...input, orca: { ...orca, socket: "" } }) as any;
		expect(out.filesystem.unix_socket).toEqual(["/tmp/cmux.sock"]);
		expect(out.filesystem.read_file).toEqual(["/o/orca-runtime.json"]);
	});

	it("never carries launch or hook tokens", () => {
		const out = orcaRuntimeAccess({ ORCA_PANE_KEY: "p", ORCA_AGENT_LAUNCH_TOKEN: "LAUNCHSECRET", ORCA_AGENT_HOOK_TOKEN: "HOOKSECRET" }, "/c", "/h", {
			readText: () => JSON.stringify({ authToken: "AUTHSECRET" }),
			exists: () => true,
		});
		const json = JSON.stringify(buildSessionProfile(base, { ...input, orca: out }));
		expect(json).not.toMatch(/LAUNCHSECRET|HOOKSECRET|AUTHSECRET/);
	});

	it("works when the base has no environment block", () => {
		const out = buildSessionProfile({ extends: "default" }, { ...input, orca }) as any;
		expect(out.environment.set_vars).toEqual({ ORCA_PANE_KEY: "p1" });
	});
});

describe("Orca command policy on Linux", () => {
	const data = "/home/a/.config/orca";
	const meta = `${data}/orca-runtime.json`;
	const sock = `${data}/o-1.sock`;
	const launcher = `${data}/cli/bin/orca`;
	const artifacts = `${data}/orcad-artifacts`;
	const leadEnv = { ORCA_PANE_KEY: "pane1", ORCA_USER_DATA_PATH: data } as NodeJS.ProcessEnv;
	const linuxIo = (opts: { launcher?: boolean; platforms?: Record<string, boolean>; socket?: boolean } = {}) => {
		const platforms = opts.platforms ?? { "linux-x64-glibc": true };
		const files = new Set([meta, artifacts]);
		if (opts.socket !== false) files.add(sock);
		if (opts.launcher !== false) files.add(launcher);
		for (const [name, hasRuntimes] of Object.entries(platforms)) if (hasRuntimes) files.add(`${artifacts}/${name}/runtimes`);
		return {
			readText: () => JSON.stringify({ transports: [{ kind: "unix", endpoint: sock }] }),
			exists: (p: string) => files.has(p),
			listDir: (p: string) => (p === artifacts ? Object.keys(platforms) : []),
		};
	};
	const access = (io = linuxIo(), env = leadEnv, platform: NodeJS.Platform = "linux") => orcaRuntimeAccess(env, "/c", "/home/a", io, platform);
	const input = { access: "readwrite" as const, platform: "linux" as NodeJS.Platform, sockets: [], extraAllow: [], gitRules: [] };
	const base = {
		extends: "default",
		filesystem: { allow: ["$TMPDIR"] },
		platform_overrides: { linux: { command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["/usr/bin"] } } } } } } } },
	};
	const policy = (orca: ReturnType<typeof access>) => (buildSessionProfile(base, { ...input, orca }) as any).platform_overrides.linux.command_policies.commands.orca;

	it("matches the shape proven on the server: read and run Orca's CLI, never write it", () => {
		const orca = access();
		expect(orca?.linuxCli).toEqual({ cliDir: `${data}/cli`, platformDirs: [`${artifacts}/linux-x64-glibc`] });
		expect(orca?.setVars.ORCA_CLI_COMMAND).toBe("orca");
		expect(policy(orca)).toEqual({
			from: {
				session: {
					sandbox: {
						fs_read: [`${data}/cli`, `${artifacts}/linux-x64-glibc`, "/lib", "/lib64", "/usr/lib", "/etc/ssl"],
						fs_read_file: [meta, "/etc/ld.so.cache", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"],
						exec_paths: [launcher, `${artifacts}/linux-x64-glibc/runtimes`],
						unix_socket_bind: [sock],
						environment: { allow_vars: ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "ORCA_*"] },
					},
				},
			},
		});
	});

	it("lists every platform folder that holds runtimes, sorted, and skips the others", () => {
		const orca = access(linuxIo({ platforms: { "linux-x64-musl": true, "linux-arm64-glibc": true, tmp: false } }));
		expect(orca?.linuxCli?.platformDirs).toEqual([`${artifacts}/linux-arm64-glibc`, `${artifacts}/linux-x64-musl`]);
		const sandbox = policy(orca).from.session.sandbox;
		expect(sandbox.exec_paths).toEqual([launcher, `${artifacts}/linux-arm64-glibc/runtimes`, `${artifacts}/linux-x64-musl/runtimes`]);
	});

	it("adds no policy and keeps ORCA_CLI_COMMAND untouched without the launcher, without runtimes, or off Linux", () => {
		for (const orca of [access(linuxIo({ launcher: false })), access(linuxIo({ platforms: { "linux-x64-glibc": false } })), access(linuxIo(), leadEnv, "darwin")]) {
			expect(orca?.metadataFile).toBe(meta);
			expect(orca?.linuxCli).toBeUndefined();
			expect(orca?.setVars.ORCA_CLI_COMMAND).toBeUndefined();
			expect(policy(orca)).toBeUndefined();
		}
		const mac = buildSessionProfile(base, { ...input, platform: "darwin", orca: access() }) as any;
		expect(mac.platform_overrides.linux.command_policies.commands.orca).toBeUndefined();
	});

	it("never puts an Orca path in a write list and leaves the docker policy alone", () => {
		const out = buildSessionProfile(base, { ...input, orca: access() }) as any;
		const writeKeys = new Set(["allow", "write", "allow_file", "write_file", "fs_write", "fs_write_file"]);
		const offenders: string[] = [];
		const walk = (value: unknown, key = ""): void => {
			if (Array.isArray(value)) {
				if (writeKeys.has(key)) for (const entry of value) if (JSON.stringify(entry).includes("orca")) offenders.push(`${key}: ${JSON.stringify(entry)}`);
				for (const entry of value) walk(entry);
			} else if (value && typeof value === "object") {
				for (const [k, v] of Object.entries(value)) walk(v, k);
			}
		};
		walk(out);
		expect(offenders).toEqual([]);
		expect(out.platform_overrides.linux.command_policies.commands.docker).toEqual(base.platform_overrides.linux.command_policies.commands.docker);
	});

	it("binds no socket when Orca has none", () => {
		expect(policy(access(linuxIo({ socket: false }))).from.session.sandbox).not.toHaveProperty("unix_socket_bind");
	});

	it("gives a dispatch worker no policy", () => {
		expect(access(linuxIo(), { ...leadEnv, ORCA_TERMINAL_HANDLE: "structworker_1" })).toBeUndefined();
	});
});

describe("orcaRuntimeAccess for sealed workers (AC7)", () => {
	const io = { readText: () => JSON.stringify({ authToken: "T", transports: [{ kind: "unix", endpoint: "/o.sock" }] }), exists: () => true };
	it("gives a dispatch worker nothing, even with valid metadata and a lead signal", () => {
		expect(orcaRuntimeAccess({ ORCA_TERMINAL_HANDLE: "structworker_x", ORCA_CHAT_SCRATCH_DIR: "/s" }, "/c", "/h", io)).toBeUndefined();
		expect(orcaRuntimeAccess({ WB_WORKER: "1", ORCA_PANE_KEY: "p" }, "/c", "/h", io)).toBeUndefined();
	});
});

describe("sandbox-bash extension: Orca runtime grant", () => {
	function orcaRuntime() {
		const data = path.join(scratch, "orca-data");
		fs.mkdirSync(data, { recursive: true });
		const sock = path.join(scratch, "o.sock");
		fs.writeFileSync(sock, "");
		const meta = path.join(data, "orca-runtime.json");
		fs.writeFileSync(meta, JSON.stringify({ authToken: "AUTHSECRET", transports: [{ kind: "unix", endpoint: sock }] }));
		process.env.ORCA_USER_DATA_PATH = data;
		process.env.ORCA_CHAT_SCRATCH_DIR = path.join(scratch, "chat");
		return { sock, meta };
	}

	it("grants a lead outside a git checkout and drops a dead socket before the next command", async () => {
		installFakeNono();
		const { sock, meta } = orcaRuntime();
		const s = setup();
		await s.start();
		expect(s.profile().filesystem.read_file).toContain(meta);
		expect(s.profile().filesystem.unix_socket).toContain(sock);
		expect(JSON.stringify(s.profile())).not.toContain("AUTHSECRET");
		expect(await s.sandboxReport()).toContain(`Orca runtime: lead (${meta} + ${sock})`);
		fs.rmSync(sock);
		expect(s.text(await s.run("echo hi"))).toContain("hi");
		expect(s.profile().filesystem.unix_socket ?? []).not.toContain(sock);
		expect(s.profile().filesystem.read_file).toContain(meta);
	});

	it("keeps a worker sealed", async () => {
		installFakeNono();
		orcaRuntime();
		process.env.ORCA_TERMINAL_HANDLE = "structworker_1";
		const s = setup();
		await s.start();
		expect(JSON.stringify(s.profile())).not.toContain("orca");
		expect(await s.sandboxReport()).toContain("Orca runtime: none");
	});

	it("retries the start probe once without the grant", async () => {
		installFakeNono();
		const { sock } = orcaRuntime();
		const s = setup();
		const original = s.fake.exec;
		let probes = 0;
		s.fake.exec = vi.fn(async (command: string, args: string[], opts: unknown) => {
			if (command === "/bin/bash" && ++probes === 1) return { stdout: "", stderr: "dead socket", code: 1, killed: false };
			return original(command, args, opts);
		});
		await s.start();
		expect(probes).toBe(2);
		expect(s.lastStatus()).toBe("sandbox: nono");
		expect(s.profile().filesystem.unix_socket ?? []).not.toContain(sock);
		// The per-command refresh must not put back the grant the probe just rejected.
		expect(s.text(await s.run("echo hi"))).toContain("hi");
		expect(probes).toBe(2);
		expect(s.profile().filesystem.unix_socket ?? []).not.toContain(sock);
		expect(await s.sandboxReport()).toContain("Orca runtime: rejected by probe");
	});

	it("probes a changed grant before using it and remembers a rejected one", async () => {
		installFakeNono();
		const { meta } = orcaRuntime();
		const s = setup();
		await s.start();
		const original = s.fake.exec;
		let probes = 0;
		let failProbes = true;
		s.fake.exec = vi.fn(async (command: string, args: string[], opts: unknown) => {
			if (command === "/bin/bash") {
				probes++;
				if (failProbes) return { stdout: "", stderr: "refused", code: 1, killed: false };
			}
			return original(command, args, opts);
		});
		const moveSocket = (name: string) => {
			const sock = path.join(scratch, name);
			fs.writeFileSync(sock, "");
			fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "unix", endpoint: sock }] }));
			return sock;
		};

		const second = moveSocket("o2.sock");
		expect(s.text(await s.run("echo one"))).toContain("one");
		expect(probes).toBe(1);
		expect(s.profile().filesystem.read_file ?? []).not.toContain(meta);
		expect(JSON.stringify(s.profile())).not.toContain(second);

		expect(s.text(await s.run("echo two"))).toContain("two");
		expect(probes).toBe(1);

		failProbes = false;
		const third = moveSocket("o3.sock");
		expect(s.text(await s.run("echo three"))).toContain("three");
		expect(probes).toBe(2);
		expect(s.profile().filesystem.unix_socket).toContain(third);
		expect(s.profile().filesystem.read_file).toContain(meta);

		// A pass clears the memory: the once-rejected grant is probed again instead of keeping the old one.
		failProbes = true;
		expect(moveSocket("o2.sock")).toBe(second);
		expect(s.text(await s.run("echo four"))).toContain("four");
		expect(probes).toBe(3);
		expect(JSON.stringify(s.profile())).not.toContain(third);
		expect(s.profile().filesystem.read_file ?? []).not.toContain(meta);
	});

	it("treats a probe that cannot run as a rejection and keeps bash working", async () => {
		installFakeNono();
		const { meta } = orcaRuntime();
		const s = setup();
		await s.start();
		const original = s.fake.exec;
		s.fake.exec = vi.fn(async (command: string, args: string[], opts: unknown) => {
			if (command === "/bin/bash") throw new Error("spawn failed");
			return original(command, args, opts);
		});
		const sock = path.join(scratch, "o5.sock");
		fs.writeFileSync(sock, "");
		fs.writeFileSync(meta, JSON.stringify({ transports: [{ kind: "unix", endpoint: sock }] }));
		expect(s.text(await s.run("echo alive"))).toContain("alive");
		expect(s.profile().filesystem.read_file ?? []).not.toContain(meta);
		expect(await s.sandboxReport()).toContain("Orca runtime: rejected by probe");
	});

	it("reports the orca command policy for a Linux lead", async () => {
		installFakeNono();
		const { meta } = orcaRuntime();
		const data = path.dirname(meta);
		fs.mkdirSync(path.join(data, "cli", "bin"), { recursive: true });
		fs.writeFileSync(path.join(data, "cli", "bin", "orca"), "#!/bin/sh\n");
		fs.mkdirSync(path.join(data, "orcad-artifacts", "linux-x64-glibc", "runtimes"), { recursive: true });
		const s = setup();
		await withPlatform("linux", () => s.start());
		const sandbox = s.profile().platform_overrides.linux.command_policies.commands.orca.from.session.sandbox;
		expect(sandbox.exec_paths).toEqual([path.join(data, "cli", "bin", "orca"), path.join(data, "orcad-artifacts", "linux-x64-glibc", "runtimes")]);
		expect(await s.sandboxReport()).toContain(" + orca command policy)");
	});
});
