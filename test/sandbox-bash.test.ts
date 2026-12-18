import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sandboxBashExtension, { SESSION_KIND_STATUS_KEY } from "../.pi/extensions/sandbox-bash.ts";
import { isUnguarded, resetUnguardedState, setUnguarded, UNGUARDED_NO, UNGUARDED_QUESTION, UNGUARDED_YES } from "../.pi/extensions/lib/unguarded.ts";
import {
	anyCase,
	checkCwd,
	gitMaintenanceOff,
	gitPointerLiterals,
	linkedWorktreeGitWrites,
	resolvePaths,
	shellQuote,
	wrapCommand,
	NONO_MIN_VERSION,
	buildSessionProfile,
	findNono,
	gitWriteDenyRules,
	loadPiLocal,
	parseNonoVersion,
	plainEnvFiles,
	profileWritableRoots,
	listHumanReach,
	profileReach,
	cmuxSocketDeny,
	factoryOwnerDeny,
	startFolderAccess,
	tmpDotenvRule,
	tmpDotenvDir,
	auditSeatbeltRules,
	SUBAGENT_TAG,
	leadEvidence,
	leadGrantLines,
	ownsSubagentsAgentTool,
	checkLeadGrant,
	protectedPaths,
	staleLeadGrants,
	writeRoots,
	scanGrantFolder,
	droppedLeadGrants,
	grantWriteDenyRule,
	validatePiLocal,
	versionAtLeast,
	sshAgentAccess,
	type SshAgentIo,
	type SshKeyIo,
	sshPublicKeys,
	gitGuardSummary,
	ghConfigDirs,
	ghConfigRenameRisks,
	identityAgentsFromSshG,
	SEATBELT_SAFE_PATH_CHARS,
	SEATBELT_STRING_MAX,
} from "../.pi/extensions/lib/sandbox-bash.ts";
// Namespace import: a missing named export would stop the whole suite from loading.
import * as lib from "../.pi/extensions/lib/sandbox-bash.ts";
import { PROTECTED_CONFIG_ENTRIES } from "../.pi/extensions/lib/protected-config.ts";
import { parseAllowlist } from "../.pi/security/git-write-allowlist.ts";
import { policy } from "../.pi/security/policy.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";
import { sessionFacts, sessionKind } from "../.pi/extensions/lib/session-kind.ts";

let scratch: string;

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-lib-")));
});

afterEach(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

// The exact-path write deny every folder-swap rule uses: `.` escaped, letter case ignored.
// None of the fixture paths below holds another Seatbelt regex metacharacter.
const exactDeny = (p: string): string => `(deny file-write* (regex #"^${anyCase(p.replace(/\./g, "\\."))}$"))`;

// One shared matcher for the write-deny rule lists: parse a rule's Seatbelt regex, test a
// path against it. One copy for the whole file instead of one per describe.
function rx(rule: string): RegExp {
	const m = rule.match(/^\(deny file-write\* \(regex #"(.*)"\)\)$/);
	if (!m) throw new Error(`not a write-deny regex rule: ${rule}`);
	return new RegExp(m[1]);
}
const denied = (rules: string[], p: string) => rules.some((r) => rx(r).test(p));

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

describe("cmuxSocketDeny", () => {
	const home = os.userInfo().homedir;
	const canonical = path.join(home, ".local", "state", "cmux");
	it("denies the canonical cmux dir plus the live env path, whatever the session role", () => {
		expect(cmuxSocketDeny({ CMUX_SOCKET_PATH: "/tmp/cmux.sock" }, (p: string) => p)).toEqual([canonical, "/tmp/cmux.sock"]);
	});

	it("denies the canonical dir alone when the env path is unset, relative or empty", () => {
		expect(cmuxSocketDeny({}, (p: string) => p)).toEqual([canonical]);
		expect(cmuxSocketDeny({ CMUX_SOCKET_PATH: "relative/cmux.sock" }, (p: string) => p)).toEqual([canonical]);
		expect(cmuxSocketDeny({ CMUX_SOCKET_PATH: "" }, (p: string) => p)).toEqual([canonical]);
	});

	it("denies the real path of a symlinked canonical dir as well as the literal one", () => {
		expect(cmuxSocketDeny({}, (p: string) => (p === canonical ? "/real/state/cmux" : p))).toEqual([canonical, "/real/state/cmux"]);
	});

	it("resolves a symlinked env path so a link cannot dodge the deny", () => {
		expect(cmuxSocketDeny({ CMUX_SOCKET_PATH: "/tmp/link.sock" }, (p: string) => (p === "/tmp/link.sock" ? "/real/cmux.sock" : p))).toEqual([canonical, "/tmp/link.sock", "/real/cmux.sock"]);
		// A realpath that fails falls back to the literal path, never to no deny at all.
		expect(cmuxSocketDeny({ CMUX_SOCKET_PATH: "/tmp/gone.sock" }, (p: string) => p)).toEqual([canonical, "/tmp/gone.sock"]);
	});
});

describe("factoryOwnerDeny", () => {
	const home = "/Users/h";
	const canonical = path.join(home, ".local", "state", "software-factory", "owner");

	it("denies the canonical owner folder alone when the real path matches the literal one", () => {
		expect(factoryOwnerDeny(home, (p: string) => p)).toEqual([canonical]);
	});

	it("denies the real path of a symlinked owner folder as well as the literal one", () => {
		expect(factoryOwnerDeny(home, (p: string) => (p === canonical ? "/real/state/software-factory/owner" : p))).toEqual([
			canonical,
			"/real/state/software-factory/owner",
		]);
	});

	it("resolves a symlinked ancestor when the owner folder itself is missing (realpath throws below it)", () => {
		// The owner folder does not exist yet, but ~/.local is a symlink: realpath resolves the
		// ancestor and throws for anything below the missing folder. The deny must carry the real
		// ancestor spelling with the missing tail reattached, not just the literal.
		const partial = (p: string): string => {
			if (p === path.join(home, ".local")) return "/real/.local";
			throw new Error("ENOENT");
		};
		expect(factoryOwnerDeny(home, partial)).toEqual([canonical, "/real/.local/state/software-factory/owner"]);
	});

	it("denies the real spelling of a symlinked ancestor with the default realpath, no injected one", () => {
		// No second argument: the default realpath must be fs.realpathSync, which THROWS for a missing
		// folder, so the ancestor walk-up runs. A default that swallows its own error returns the literal
		// alone and lets `write` to the real path through the hard refusal.
		const fakeHome = path.join(scratch, "fake-home");
		fs.mkdirSync(fakeHome, { recursive: true });
		const realLocal = path.join(scratch, "real-local");
		fs.mkdirSync(realLocal, { recursive: true });
		fs.symlinkSync(realLocal, path.join(fakeHome, ".local"));
		const literal = path.join(fakeHome, ".local", "state", "software-factory", "owner");
		const real = path.join(realLocal, "state", "software-factory", "owner");
		// The owner folder does not exist yet: realpath can only resolve the symlinked ancestor.
		expect(fs.existsSync(literal)).toBe(false);
		expect(factoryOwnerDeny(fakeHome)).toEqual([literal, real]);
	});

	it("always keeps the literal spelling and dedupes the list", () => {
		// Real path equals the literal: one entry, the literal.
		expect(factoryOwnerDeny(home, (p: string) => p)).toEqual([canonical]);
		// The ancestor walk lands on the literal spelling: still one entry.
		const literalAncestor = (p: string): string => {
			if (p === path.join(home, ".local")) return path.join(home, ".local");
			throw new Error("ENOENT");
		};
		expect(factoryOwnerDeny(home, literalAncestor)).toEqual([canonical]);
		// Literal and real differ: both, deduped.
		const result = factoryOwnerDeny(home, (p: string) => (p === canonical ? "/real/state/software-factory/owner" : p));
		expect(result).toEqual([canonical, "/real/state/software-factory/owner"]);
		expect(new Set(result).size).toBe(result.length);
	});

	it("falls back to the literal when the folder is missing (realpath throws), never to no deny", () => {
		const throwing = (p: string): string => {
			throw new Error("ENOENT");
		};
		expect(factoryOwnerDeny(home, throwing)).toEqual([canonical]);
		// The default realpath resolves through fs.realpathSync with the same literal fallback, so a
		// missing folder still yields the literal deny (no personal path is asserted here).
		expect(factoryOwnerDeny(home).length).toBeGreaterThanOrEqual(1);
		expect(factoryOwnerDeny(home)[0]).toBe(canonical);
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

	it("denies the checkout folder, its worktree folders and the folders above them, keeping every rule from before", () => {
		const rules = gitWriteDenyRules({ top, common, main: true, literals: [`${top}/.worktrees/a/.git`] })!;
		// Renaming the checkout, its worktrees folder or a worktree away (and moving a forged
		// folder into its place) must fail; a folder above the checkout leaves the write reach.
		for (const p of [`${top}/.worktrees/a`, `${top}/.worktrees`, top, "/Users/h/Projects"]) {
			expect(denied(rules, p), p).toBe(true);
		}
		// Exact-path anchor: files inside those folders keep working.
		expect(denied(rules, `${top}/.worktrees/a/child`)).toBe(false);
		expect(denied(rules, `${top}/src/a.ts`)).toBe(false);
		// No rule the builder returned before the folder denies may disappear.
		const pr = (p: string) => anyCase(p.replace(/\./g, "\\."));
		const wd = (regex: string) => `(deny file-write* (regex #"^${regex}$"))`;
		const c = pr(common);
		expect(rules).toEqual(
			expect.arrayContaining([
				wd(c),
				wd(`${c}/${anyCase("config")}`),
				wd(`${c}/${anyCase("hooks")}(/.*)?`),
				wd(`${c}/${anyCase("commondir")}`),
				wd(`${c}/${pr("config.worktree")}`),
				wd(`${c}/${anyCase("modules")}(/.*)?`),
				wd(`${c}/${anyCase("worktrees")}/[^/]+/(${anyCase("commondir")}|${anyCase("gitdir")}|${pr("config.worktree")})`),
				wd(`${pr(top)}/.+/${pr(".git")}(/.*)?`),
				wd(pr(`${top}/.worktrees/a/.git`)),
			]),
		);
	});

	// PR #67 review: only the record FILES were denied — a session could move a complete
	// forged record folder into `.git/worktrees/` and later sessions would trust its list.
	it("denies the worktree-record folders too, but nothing below a record, in any letter case", () => {
		const rules = gitWriteDenyRules({ top, common, main: true, literals: [] })!;
		for (const p of [`${common}/worktrees`, `${common}/worktrees/evil`, `${common}/WorkTrees/evil`, `${common}/worktrees/evil/gitdir`]) {
			expect(denied(rules, p), p).toBe(true);
		}
		// git writes a linked worktree's HEAD, index and logs inside its record folder, and a
		// second segment below `worktrees` is not a record at all.
		for (const p of [`${common}/worktrees/evil/HEAD`, `${common}/worktrees/evil/index`, `${common}/worktrees/evil/logs/HEAD`, `${common}/worktrees/a/b`]) {
			expect(denied(rules, p), p).toBe(false);
		}
	});
});

describe("gitRecordDenyRules", () => {
	const top = "/Users/h/Projects/app";
	const common = `${top}/.git`;

	it("denies the common dir, the worktrees folder, one-segment record folders and the record files, not a record's children", () => {
		const rules = lib.gitRecordDenyRules(common)!;
		for (const p of [common, `${common}/worktrees`, `${common}/worktrees/evil`, `${common}/WorkTrees/evil`, `${common}/worktrees/evil/gitdir`]) {
			expect(denied(rules, p), p).toBe(true);
		}
		for (const p of [`${common}/worktrees/evil/HEAD`, `${common}/worktrees/evil/index`, `${common}/worktrees/evil/logs/HEAD`, `${common}/worktrees/a/b`]) {
			expect(denied(rules, p), p).toBe(false);
		}
	});

	it("returns null when the path cannot be carried in a Seatbelt string", () => {
		for (const bad of ['/x/a"b', "/x/a\nb", "/x/a\rb", "/x/a\0b"]) expect(lib.gitRecordDenyRules(bad)).toBeNull();
	});
});

describe("folderSwapRules", () => {

	it("denies the folder and every ancestor except the filesystem root, exactly, in any letter case", () => {
		const rules = lib.folderSwapRules(["/Users/h/Projects/p"])!;
		expect(rules).toHaveLength(4);
		expect(rules).toEqual(
			expect.arrayContaining([
				exactDeny("/Users/h/Projects/p"),
				exactDeny("/Users/h/Projects"),
				exactDeny("/Users/h"),
				exactDeny("/Users"),
			]),
		);
		expect(rules).not.toContain(exactDeny("/"));
		for (const p of ["/Users/h/Projects/p", "/Users/h/Projects", "/Users/h", "/Users", "/USERS/H/PROJECTS/P"]) {
			expect(denied(rules, p), p).toBe(true);
		}
		// Exact-path anchor: creating files inside a protected folder stays allowed.
		for (const p of ["/Users/h/Projects/p/child", "/Users/h/Projects/other", "/Users/h/Projects/px"]) {
			expect(denied(rules, p), p).toBe(false);
		}
	});

	it("returns one rule per folder when folders share ancestors", () => {
		const rules = lib.folderSwapRules(["/Users/h/Projects/a", "/Users/h/Projects/b"])!;
		expect(rules).toHaveLength(5);
		expect(new Set(rules).size).toBe(5);
		expect(rules).toEqual(
			expect.arrayContaining([
				exactDeny("/Users/h/Projects/a"),
				exactDeny("/Users/h/Projects/b"),
				exactDeny("/Users/h/Projects"),
				exactDeny("/Users/h"),
				exactDeny("/Users"),
			]),
		);
	});

	it("returns null when a path holds a character a Seatbelt string cannot carry", () => {
		for (const bad of ['/x/a"b', "/x/a\nb", "/x/a\rb", "/x/a\0b"]) expect(lib.folderSwapRules([bad])).toBeNull();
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
	const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [] };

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

	it("appends pi-local grants, the cmux deny and linked-worktree git paths", () => {
		const out = buildSessionProfile(base, {
			...input,
			local: { filesystem: { read: ["/data"], allow: ["/srv/c"] } },
			cmuxDeny: ["/tmp/cmux.sock"],
			factoryOwnerDeny: ["/h/.local/state/software-factory/owner"],
			extraAllow: ["/repo/.git/worktrees/w"],
		}) as any;
		expect(out.filesystem.read).toEqual(["$HOME/x", "/data"]);
		expect(out.filesystem.allow).toEqual(["$TMPDIR", "/srv/c", "/repo/.git/worktrees/w"]);
		expect(out.filesystem.deny).toEqual(["/tmp/cmux.sock", "/h/.local/state/software-factory/owner"]);
		expect(out.filesystem.unix_socket).toBeUndefined();
	});

	it("adds the git write-deny rules after the base rules on macOS only", () => {
		const rules = ['(deny file-write* (regex #"^/r/\\.git/config$"))'];
		expect((buildSessionProfile(base, { ...input, gitRules: rules }) as any).unsafe_macos_seatbelt_rules).toEqual([...base.unsafe_macos_seatbelt_rules, ...rules]);
		expect((buildSessionProfile(base, { ...input, platform: "linux", gitRules: rules }) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
	});

	it("profile: no temp dotenv rule when the session starts inside the temp folder (its project .env stays denied)", () => {
		expect(tmpDotenvDir("darwin", "/private/var/T", "/Users/me/Projects/app")).toBe("/private/var/T");
		expect(tmpDotenvDir("darwin", "/private/var/T", "/private/var/T")).toBeUndefined();
		expect(tmpDotenvDir("darwin", "/private/var/T", "/private/var/T/wt/app")).toBeUndefined();
		expect(tmpDotenvDir("darwin", "/private/var/T", "/private/var/T2/app")).toBe("/private/var/T");
		expect(tmpDotenvDir("linux", "/tmp", "/home/a/app")).toBeUndefined();
	});

	it("profile: tmpDotenvRule escapes . and + in the real temp folder and anchors on it", () => {
		expect(tmpDotenvRule("/private/var/f.o+lders/T")).toBe(
			'(allow file-read-data file-write* (regex #"^/private/var/f\\.o\\+lders/T/(.+/)?\\.env(\\.[^/]+)?$"))',
		);
	});

	it("profile: adds the temp dotenv rule after the base and git rules on macOS only, never without a real temp folder", () => {
		const git = ['(deny file-write* (regex #"^/r/\\.git/config$"))'];
		const rule = tmpDotenvRule("/private/tmp/t");
		const mac = buildSessionProfile(base, { ...input, gitRules: git, realTmpdir: "/private/tmp/t" }) as any;
		expect(mac.unsafe_macos_seatbelt_rules).toEqual([...base.unsafe_macos_seatbelt_rules, ...git, rule]);
		expect((buildSessionProfile(base, { ...input, platform: "linux", realTmpdir: "/tmp/t" }) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
		expect((buildSessionProfile(base, input) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
		// A quote or line break would end the Seatbelt string early, so no rule is better than a broken one.
		for (const bad of ['/tmp/a"b', "/tmp/a\nb"]) {
			expect((buildSessionProfile(base, { ...input, realTmpdir: bad }) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
		}
	});

	// N2 (review 3): the audit-folder and `.pi` entry denies are per session, anchored on
	// the session's real cwd. A global `/\.pi$` regex broke every sandboxed fixture in tmp.
	describe("audit-folder seatbelt rules (N2)", () => {
		const cwd = "/Users/me/Projects/a.b+c";
		const agentDir = "/Users/me/.pi/agent";
		const rules = auditSeatbeltRules(cwd, agentDir) as string[];
		const regexOf = (rule: string): RegExp => new RegExp(rule.match(/regex #"(.*)"\)\)$/)![1]!);
		const denied = (op: string, p: string): boolean =>
			rules.filter((r) => r.startsWith(`(deny ${op} `)).some((r) => regexOf(r).test(p));

		it("renders write and link denies without inline flags", () => {
			expect(rules.length).toBeGreaterThan(0);
			expect(rules.join("\n")).not.toContain("(?i)");
			expect(rules.every((r) => /^\(deny file-(write\*|link) \(regex #"\^/.test(r))).toBe(true);
		});

		it("denies every .pi entry at any depth under cwd (F1), any case, and no other .pi", () => {
			for (const p of [
				`${cwd}/.pi`,
				`${cwd}/.PI`,
				`${cwd}/.worktrees/x/.pi`,
				`${cwd}/.worktrees/x/.PI`,
				`${cwd}/sub/.pi`,
				`${cwd}/a/b/c/.pi`,
			]) expect(denied("file-write*", p), p).toBe(true);
			for (const p of [
				"/private/var/T/x/.pi",
				"/private/tmp/repo/.pi",
				"/Users/me/Projects/axbyc/.pi",
				`${cwd}/.pix`,
				`${cwd}/.pi/notes/a.md`,
			]) expect(denied("file-write*", p), p).toBe(false);
		});

		it("denies the skill-audit folder and its contents at any depth under cwd, nested worktrees included", () => {
			for (const op of ["file-write*", "file-link"]) {
				for (const p of [
					`${cwd}/.pi/skill-audit`,
					`${cwd}/.pi/skill-audit/ledger.json`,
					`${cwd}/.pi/Skill-Audit/ledger.json.lock`,
					`${cwd}/.worktrees/x/.pi/skill-audit/ledger.json`,
					`${cwd}/.worktrees/x/.PI/SKILL-AUDIT`,
				]) expect(denied(op, p), `${op} ${p}`).toBe(true);
			}
			for (const p of [
				"/private/var/T/repo/.pi/skill-audit/ledger.json",
				"/Users/me/Projects/other/.pi/skill-audit/ledger.json",
				`${cwd}/.pi/skill-auditx`,
				`${cwd}/.pi/skill-audit.json`,
			]) expect(denied("file-write*", p), p).toBe(false);
		});

		it("denies the agent-dir ledger folder and skill-import.json", () => {
			for (const op of ["file-write*", "file-link"]) {
				for (const p of [`${agentDir}/skill-audit`, `${agentDir}/skill-audit/ledger.json`, `${agentDir}/Skill-Import.json`, `${agentDir}/skill-import.json`]) {
					expect(denied(op, p), `${op} ${p}`).toBe(true);
				}
			}
			expect(denied("file-write*", `${agentDir}/settings.json`)).toBe(false);
			expect(denied("file-write*", `${agentDir}/skill-import.json.bak`)).toBe(false);
		});

		it("F2: the cwd and agentDir anchors match any letter case", () => {
			// macOS disks ignore case, so a different spelling of the same path must not
			// slip past the anchors (review 4 F2).
			for (const p of [
				"/USERS/ME/PROJECTS/A.B+C/.pi",
				"/USERS/ME/PROJECTS/A.B+C/.pi/skill-audit/ledger.json",
				"/users/me/projects/a.b+c/.worktrees/x/.pi",
				"/Users/Me/Projects/A.B+C/.pi/subagent-schedules/session-1.json",
				"/USERS/ME/.PI/AGENT/skill-audit/ledger.json",
				"/Users/ME/.pi/agent/Skill-Import.json",
			]) expect(denied("file-write*", p), p).toBe(true);
		});

		it("B2: denies .pi/subagent-schedules and its contents at any depth under cwd (schedule store)", () => {
			// pi-subagents re-arms these files on every session_start and fires them from
			// its own timer, with no tool call the gate could see (review 4 B2).
			for (const op of ["file-write*", "file-link"]) {
				for (const p of [
					`${cwd}/.pi/subagent-schedules`,
					`${cwd}/.pi/subagent-schedules/session-1.json`,
					`${cwd}/.pi/Subagent-Schedules/session-1.json`,
					`${cwd}/.worktrees/x/.pi/subagent-schedules/session-1.json`,
				]) expect(denied(op, p), `${op} ${p}`).toBe(true);
			}
			for (const p of [
				"/private/var/T/repo/.pi/subagent-schedules/session-1.json",
				"/Users/me/Projects/other/.pi/subagent-schedules/session-1.json",
				`${cwd}/.pi/subagent-schedulesx/a.json`,
				`${cwd}/.pi/subagent-schedule.json`,
			]) expect(denied("file-write*", p), p).toBe(false);
		});

		it("denies protected config under any .pi at any depth under cwd, write and link, and nothing else", () => {
			// The protected entries hold code and rules that later sessions load, execute or
			// route; a sandboxed rewrite of them would go live at the next human sync.
			for (const op of ["file-write*", "file-link"]) {
				for (const p of [
					`${cwd}/.pi/nono/pi-bash.json`,
					`${cwd}/.pi/extensions/x.ts`,
					`${cwd}/.pi/settings.json`,
					`${cwd}/sub/.pi/bin/x`,
					`${cwd}/.PI/Extensions/x.ts`,
					`${cwd}/.pi/mcp.json`,
				]) expect(denied(op, p), `${op} ${p}`).toBe(true);
			}
			for (const p of [
				`${cwd}/.pi/plans-scratch.md`,
				`${cwd}/docs/x.md`,
				`${cwd}/.pi/settings.json.bak`,
				`${cwd}/.pi/extensions-notes.md`,
			]) expect(denied("file-write*", p), p).toBe(false);
		});

		it("denies writes into skill roots under cwd and the agent dir, so a granted skill script cannot be swapped", () => {
			// Skill-declared permissions run {skillDir} scripts outside the sandbox; the tree
			// hash is checked before the spawn, so bash must not rewrite the folder in between.
			for (const op of ["file-write*", "file-link"]) {
				for (const p of [
					`${cwd}/.pi/skills`,
					`${cwd}/.pi/skills/a/SKILL.md`,
					`${cwd}/.pi/skill-library/time-tracker/scripts/tracker.ts`,
					`${cwd}/.PI/Skill-Library/x`,
					`${cwd}/.worktrees/x/.pi/skill-library/y/z.ts`,
					`${cwd}/.agents/skills/a/SKILL.md`,
					`${cwd}/sub/.agents/skills`,
					`${agentDir}/skills/a/SKILL.md`,
					`${agentDir}/skill-library/time-tracker/scripts/tracker.ts`,
				]) expect(denied(op, p), `${op} ${p}`).toBe(true);
			}
			// The .agents entry itself (rename or replace with a link), like the .pi entry.
			for (const p of [`${cwd}/.agents`, `${cwd}/sub/.AGENTS`]) expect(denied("file-write*", p), p).toBe(true);
			expect(denied("file-write*", `${cwd}/.agentsx`)).toBe(false);
			for (const p of [
				"/private/var/T/repo/.pi/skill-library/x/SKILL.md",
				`${cwd}/.pi/skillsx/a.md`,
				`${cwd}/.pi/skill-library-notes.md`,
				`${cwd}/.agents/other/a.md`,
				`${agentDir}/sessions/x.jsonl`,
			]) expect(denied("file-write*", p), p).toBe(false);
		});

		it("denies writes into the skills of a linked overlay folder when the session cwd is the overlay or a parent of it", () => {
			// An overlay linked through the global settings keeps its skills under `.pi/skills`, so the
			// per-cwd skill-root rules already cover it; a cwd elsewhere has no write grant to it at all.
			const parent = "/Users/me/Projects";
			const overlay = `${parent}/my-overlay`;
			const fromParent = auditSeatbeltRules(parent, agentDir) as string[];
			const fromOverlay = auditSeatbeltRules(overlay, agentDir) as string[];
			const deniedBy = (set: string[], op: string, p: string): boolean =>
				set.filter((r) => r.startsWith(`(deny ${op} `)).some((r) => regexOf(r).test(p));
			for (const op of ["file-write*", "file-link"]) {
				expect(deniedBy(fromParent, op, `${parent}/my-overlay/.pi/skills/x/SKILL.md`), `${op} from the parent`).toBe(true);
				expect(deniedBy(fromOverlay, op, `${overlay}/.pi/skills/x/SKILL.md`), `${op} from the overlay`).toBe(true);
			}
			expect(deniedBy(fromParent, "file-write*", `${parent}/my-overlay/.pi/skill-audit/ledger.json`)).toBe(true);
			expect(deniedBy(fromOverlay, "file-write*", `${overlay}/.pi/skill-audit/ledger.json`)).toBe(true);
			// A cwd in another project matches nothing here: the overlay is simply outside its write reach.
			const elsewhere = auditSeatbeltRules("/Users/me/Projects/other", agentDir) as string[];
			expect(deniedBy(elsewhere, "file-write*", `${overlay}/.pi/skills/x/SKILL.md`)).toBe(false);
		});

		// F3 (review round 2): a linked package is the first skill root another session can
		// replace wholesale — its write reach covers the package and the folders between its
		// cwd and the package, so `mv P x; mv forged P` flips trust. Exact-path denies on the
		// package and each ancestor at or below the session's cwd take the swap primitive
		// away while file creation inside those folders stays allowed.
		describe("linked-package exact-path denies (F3, review round 2)", () => {
			let linkedAgent: string;
			let pkg: string;

			beforeEach(() => {
				// The fixture lives under the temp folder, which the default agent-writable roots
				// refuse as a link target; the spy makes it count as human-owned, the same way the
				// gate suite's linked-package fixtures do.
				vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([]);
				linkedAgent = path.join(scratch, "agent");
				pkg = path.join(scratch, "a", "b", "pkg");
				fs.mkdirSync(linkedAgent, { recursive: true });
				fs.mkdirSync(pkg, { recursive: true });
				fs.writeFileSync(path.join(linkedAgent, "settings.json"), JSON.stringify({ packages: [pkg] }));
			});

			afterEach(() => {
				vi.restoreAllMocks();
			});

			const deniedBy = (set: string[], op: string, p: string): boolean =>
				set.filter((r) => r.startsWith(`(deny ${op} `)).some((r) => regexOf(r).test(p));

			it("adds exactly the in-reach folder denies (a/b and pkg) when the cwd is a parent", () => {
				const parent = path.join(scratch, "a");
				const rules = auditSeatbeltRules(parent, linkedAgent) as string[];
				for (const p of [parent, path.join(scratch, "a", "b"), pkg]) {
					expect(deniedBy(rules, "file-write*", p), p).toBe(true);
				}
				// Exact-path anchor: creating files inside the package stays allowed.
				expect(deniedBy(rules, "file-write*", path.join(pkg, "child"))).toBe(false);
				// The session-folder rules deny every ancestor of the cwd on their own, so what the
				// linked config itself adds is fully observable by subtracting an unlinked agent
				// dir's rules: exactly the exact-path denies for the in-reach folders a/b and pkg.
				fs.rmSync(path.join(linkedAgent, "settings.json"));
				const bare = auditSeatbeltRules(parent, linkedAgent) as string[];
				fs.writeFileSync(path.join(linkedAgent, "settings.json"), JSON.stringify({ packages: [pkg] }));
				const linked = rules.filter((rule) => !bare.includes(rule));
				expect([...new Set(linked)].sort()).toEqual([exactDeny(path.join(scratch, "a", "b")), exactDeny(pkg)].sort());
			});

			it("adds no rule of its own when the cwd is the package: the session rules already deny it", () => {
				const rules = auditSeatbeltRules(pkg, linkedAgent) as string[];
				expect(deniedBy(rules, "file-write*", pkg)).toBe(true);
				// Every ancestor of the cwd is denied by the session-folder rules already, so a
				// linked package at the cwd contributes nothing an unlinked agent dir's rules lack.
				fs.rmSync(path.join(linkedAgent, "settings.json"));
				const bare = auditSeatbeltRules(pkg, linkedAgent) as string[];
				fs.writeFileSync(path.join(linkedAgent, "settings.json"), JSON.stringify({ packages: [pkg] }));
				const linked = rules.filter((rule) => !bare.includes(rule));
				expect(linked).toEqual([]);
			});

			it("emits no duplicate rule strings", () => {
				const rules = auditSeatbeltRules(path.join(scratch, "a"), linkedAgent) as string[];
				expect(new Set(rules).size).toBe(rules.length);
			});

			it("adds no linked rule when the cwd is unrelated to the package", () => {
				const elsewhere = path.join(scratch, "elsewhere");
				fs.mkdirSync(elsewhere);
				const rules = auditSeatbeltRules(elsewhere, linkedAgent) as string[];
				expect(deniedBy(rules, "file-write*", pkg)).toBe(false);
				expect(deniedBy(rules, "file-write*", path.join(scratch, "a", "b"))).toBe(false);
				expect(deniedBy(rules, "file-write*", path.join(scratch, "a"))).toBe(false);
			});

			it("anchors a linked deny on the exact path, any letter case", () => {
				const rules = auditSeatbeltRules(path.join(scratch, "a"), linkedAgent) as string[];
				// macOS disks ignore case, so another spelling of the same path must not slip past.
				expect(deniedBy(rules, "file-write*", pkg.toUpperCase())).toBe(true);
				expect(deniedBy(rules, "file-write*", path.join(pkg, "child"))).toBe(false);
				expect(deniedBy(rules, "file-write*", `${pkg}x`)).toBe(false);
			});

			it("without a settings file the rules equal an unlinked agent dir's (today's list)", () => {
				const parent = path.join(scratch, "a");
				// Same agent dir throughout, so only linked rules can differ: remove the settings
				// file, re-link it, remove it again — the first and last lists must match.
				fs.rmSync(path.join(linkedAgent, "settings.json"));
				const bare = auditSeatbeltRules(parent, linkedAgent) as string[];
				fs.writeFileSync(path.join(linkedAgent, "settings.json"), JSON.stringify({ packages: [pkg] }));
				const linked = auditSeatbeltRules(parent, linkedAgent) as string[];
				fs.rmSync(path.join(linkedAgent, "settings.json"));
				const withoutSettings = auditSeatbeltRules(parent, linkedAgent) as string[];
				expect(withoutSettings).toEqual(bare);
				expect(deniedBy(withoutSettings, "file-write*", pkg)).toBe(false);
				expect(deniedBy(bare, "file-write*", pkg)).toBe(false);
				expect(linked).not.toEqual(bare);
			});
		});

		// The folders a session trusts by their path — the session folder, the library repo and
		// its worktrees — get exact-path denies, so none of them can be moved away and replaced.
		describe("session folder and library repo folder denies", () => {
			const regexOf = (rule: string): RegExp => new RegExp(rule.match(/regex #"(.*)"\)\)$/)![1]!);
			const deniedBy = (set: string[], p: string) => set.some((r) => regexOf(r).test(p));

			it("denies the session folder and each folder above it, keeping the trust-store rules from before", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				const cwd = "/Users/me/Projects/app";
				const rules = auditSeatbeltRules(cwd, agent) as string[];
				for (const p of [cwd, "/Users/me/Projects", "/Users/me"]) expect(deniedBy(rules, p), p).toBe(true);
				expect(deniedBy(rules, `${cwd}/child`)).toBe(false);
				for (const p of [
					`${cwd}/.pi`,
					`${cwd}/sub/.pi`,
					`${cwd}/.pi/skill-audit/ledger.json`,
					`${cwd}/.agents`,
					`${cwd}/.pi/skill-library/x/SKILL.md`,
					`${agent}/skill-import.json`,
					`${agent}/skills/a/SKILL.md`,
				]) expect(deniedBy(rules, p), p).toBe(true);
			});

			it("denies the library repo and its registered worktree named by the agent dir's skill-import.json", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(path.join(library, ".git", "worktrees", "wt1"), { recursive: true });
				fs.writeFileSync(path.join(library, ".git", "worktrees", "wt1", "gitdir"), `${library}/.worktrees/wt1/.git\n`);
				fs.mkdirSync(path.join(library, ".worktrees", "wt1"), { recursive: true });
				fs.writeFileSync(path.join(library, ".worktrees", "wt1", ".git"), `gitdir: ${library}/.git/worktrees/wt1\n`);
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				// The session starts in the library's parent folder.
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(deniedBy(rules, library), library).toBe(true);
				expect(deniedBy(rules, path.join(library, ".worktrees", "wt1")), "worktree").toBe(true);
				expect(deniedBy(rules, path.join(library, ".worktrees", "wt1", "child"))).toBe(false);
			});

			it("returns null when the library's worktree records cannot be listed", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(path.join(library, ".git"), { recursive: true });
				// A file where git's worktree records live: listing it fails with ENOTDIR, not ENOENT.
				fs.writeFileSync(path.join(library, ".git", "worktrees"), "not a folder\n");
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				expect(gitPointerLiterals(path.join(library, ".git"))).toBeNull();
				expect(auditSeatbeltRules(scratch, agent)).toBeNull();
			});

			it("counts a library repo that is itself a git worktree as the library, with no worktree records", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(library);
				// The library repo is itself a linked worktree, so its git entry is a pointer file: listing
				// `<library>/.git/worktrees` fails with ENOTDIR. The repo itself is still a trusted folder.
				fs.writeFileSync(path.join(library, ".git"), "gitdir: /elsewhere/repo/.git/worktrees/library\n");
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				expect(deniedBy(rules, library), library).toBe(true);
				// No worktree record was read, so the folder the pointer names gains no deny.
				expect(deniedBy(rules, "/elsewhere/repo/.git/worktrees/library")).toBe(false);
			});

			// PR #67 review: a session started above the library repo got no rule on the
			// library's `.git` at all, so bash could forge or steal a worktree record there.
			it("denies the library's git record folders and files when the session runs in a parent of the library", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(path.join(library, ".git", "worktrees", "real"), { recursive: true });
				fs.writeFileSync(path.join(library, ".git", "worktrees", "real", "gitdir"), `${library}/.worktrees/real/.git\n`);
				fs.mkdirSync(path.join(library, ".worktrees", "real"), { recursive: true });
				fs.writeFileSync(path.join(library, ".worktrees", "real", ".git"), `gitdir: ${library}/.git/worktrees/real\n`);
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				for (const p of [`${library}/.git`, `${library}/.git/worktrees`, `${library}/.git/worktrees/evil`, `${library}/.git/worktrees/real/gitdir`]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
				// git keeps writing below a record and in the object store during commits.
				for (const p of [`${library}/.git/worktrees/real/HEAD`, `${library}/.git/objects/ab/cd`]) {
					expect(deniedBy(rules, p), p).toBe(false);
				}
			});

			it("still builds rules when the library's git entry is a file, not a folder", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(library);
				fs.writeFileSync(path.join(library, ".git"), "gitdir: /elsewhere/repo/.git/worktrees/library\n");
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				expect(deniedBy(rules, library), library).toBe(true);
			});

			// PR #67 review (F2): the configured spelling of a missing library must be denied by
			// path too, or a folder moved into its place later inherits trust silently.
			it("denies a missing library folder and its parent by the configured path", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: path.join(scratch, "missing", "lib") }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				for (const p of [path.join(scratch, "missing", "lib"), path.join(scratch, "missing")]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
				expect(deniedBy(rules, path.join(scratch, "missing", "lib", "child"))).toBe(false);
			});

			// PR #67 review (F2): rules match real paths, but the spelling the human configured
			// can run through a symlink — both must be denied.
			it("denies the configured symlinked library path as well as the real one it names", () => {
				const agent = path.join(scratch, "agent");
				const real = path.join(scratch, "real", "lib");
				fs.mkdirSync(agent);
				fs.mkdirSync(real, { recursive: true });
				fs.symlinkSync(path.join(scratch, "real"), path.join(scratch, "link"));
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: path.join(scratch, "link", "lib") }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				for (const p of [path.join(scratch, "link", "lib"), path.join(scratch, "link"), real]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
				expect(deniedBy(rules, path.join(scratch, "link", "lib", "child"))).toBe(false);
			});

			// PR #67 review (W2): an unreadable worktree list blocks bash in every session, so the
			// problem text must name the failing path, not just say rules cannot be built. Real
			// file modes; root ignores them.
			it.skipIf(process.getuid?.() === 0)("names the unreadable library worktree list in the rules problem", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(path.join(library, ".git", "worktrees", "wt1"), { recursive: true });
				fs.writeFileSync(path.join(library, ".git", "worktrees", "wt1", "gitdir"), `${library}/.worktrees/wt1/.git\n`);
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const worktrees = path.join(library, ".git", "worktrees");
				fs.chmodSync(worktrees, 0o000);
				try {
					expect(auditSeatbeltRules(scratch, agent)).toBeNull();
					expect(lib.trustStoreRulesProblem(scratch, agent)).toContain(`${library}/.git/worktrees`);
				} finally {
					fs.chmodSync(worktrees, 0o755);
				}
			});

			// When no cause matches, the phrase must still point the human at the config that
			// names the library, instead of echoing the message head.
			it("falls back to naming the skill-import.json path when no cause matches", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				// No skill-import.json: readConfig fails and no path holds a bad character.
				expect(lib.trustStoreRulesProblem(scratch, agent)).toContain("skill-import.json");
			});

			// Round 2 (R1): a library whose .git is a file — or missing — got no record denies:
			// bash could delete the pointer file (or create .git), then move a forged record into
			// .git/worktrees/ and stage a checkout isWorktreeOf trusts.
			it("denies the library's record folders when its git entry is a file", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(library);
				fs.writeFileSync(path.join(library, ".git"), "gitdir: /elsewhere/repo/.git/worktrees/library\n");
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				for (const p of [`${library}/.git`, `${library}/.git/worktrees`, `${library}/.git/worktrees/evil`]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
			});

			it("denies the library's record folders when it has no .git at all", () => {
				const agent = path.join(scratch, "agent");
				const library = path.join(scratch, "library");
				fs.mkdirSync(agent);
				fs.mkdirSync(library);
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: library }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				for (const p of [`${library}/.git`, `${library}/.git/worktrees`, `${library}/.git/worktrees/evil`]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
			});

			// Round 2 (R3): a missing library configured through a symlinked folder can be created
			// at the real spelling Seatbelt matches — the deny must cover that path too, records
			// included, or a forged repo appears where the link points.
			it("denies a missing library through a symlinked folder at its real spelling too", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				fs.mkdirSync(path.join(scratch, "real"), { recursive: true });
				fs.symlinkSync(path.join(scratch, "real"), path.join(scratch, "link"));
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: path.join(scratch, "link", "lib") }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				for (const p of [path.join(scratch, "real", "lib"), `${path.join(scratch, "real", "lib")}/.git/worktrees/evil`]) {
					expect(deniedBy(rules, p), p).toBe(true);
				}
				// The configured spelling keeps its deny from before.
				expect(deniedBy(rules, path.join(scratch, "link", "lib"))).toBe(true);
			});

			// Follow-up review: a missing library behind a dangling symlink was denied only at the
			// link spelling; a forged repo created at the link's target inherited the trust.
			it("denies a missing library behind a dangling symlink at the link's target", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				// The target does not exist: the link is dangling.
				fs.symlinkSync(path.join(scratch, "target"), path.join(scratch, "link"));
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: path.join(scratch, "link", "lib") }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				// The link spelling keeps its deny, and the resolved library path — the link target
				// plus the remaining parts — is denied too, so a forged repo there cannot inherit trust.
				expect(deniedBy(rules, path.join(scratch, "link", "lib"))).toBe(true);
				expect(deniedBy(rules, path.join(scratch, "target", "lib"))).toBe(true);
				// The bare target is denied as an ancestor of the resolved path; a sibling folder is not.
				expect(deniedBy(rules, path.join(scratch, "target"))).toBe(true);
				expect(deniedBy(rules, path.join(scratch, "target", "other"))).toBe(false);
			});

			it("denies a missing library behind a chain of dangling symlinks at the final target", () => {
				const agent = path.join(scratch, "agent");
				fs.mkdirSync(agent);
				fs.symlinkSync(path.join(scratch, "link2"), path.join(scratch, "link1"));
				fs.symlinkSync(path.join(scratch, "target"), path.join(scratch, "link2"));
				fs.writeFileSync(path.join(agent, "skill-import.json"), JSON.stringify({ libraryRepo: path.join(scratch, "link1", "lib") }));
				const rules = auditSeatbeltRules(scratch, agent) as string[];
				expect(rules).not.toBeNull();
				expect(deniedBy(rules, path.join(scratch, "target"))).toBe(true);
			});
		});

		it("returns null when the cwd or agent dir cannot be carried in a Seatbelt string", () => {
			for (const bad of ['/tmp/a"b', "/tmp/a\nb", "/tmp/a\rb"]) {
				expect(auditSeatbeltRules(bad, agentDir)).toBeNull();
				expect(auditSeatbeltRules(cwd, bad)).toBeNull();
			}
		});

		it("adds the rules last on macOS only", () => {
			const git = ['(deny file-write* (regex #"^/r/\\.git/config$"))'];
			const mac = buildSessionProfile(base, { ...input, gitRules: git, auditRules: rules }) as any;
			expect(mac.unsafe_macos_seatbelt_rules).toEqual([...base.unsafe_macos_seatbelt_rules, ...git, ...rules]);
			expect((buildSessionProfile(base, { ...input, platform: "linux", auditRules: rules }) as any).unsafe_macos_seatbelt_rules).toEqual(base.unsafe_macos_seatbelt_rules);
		});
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

	it("adds no SSH agent socket and no domain rules without an agent", () => {
		const text = JSON.stringify(buildSessionProfile(base, { ...input, cmuxDeny: ["/tmp/cmux.sock"] }));
		expect(text).not.toMatch(/SSH_AUTH_SOCK|allow_domain|deny_domain/);
	});

	describe("SSH agent", () => {
		const sshBase = {
			...base,
			platform_overrides: {
				...base.platform_overrides,
				macos: { command_policies: { commands: { ssh: { from: { session: { sandbox: { fs_read: ["$HOME/.pi/agent/bin"], environment: { allow_vars: ["PATH"] } } } } } } } },
			},
		};
		const agent = { socket: "/private/var/run/com.apple.launchd.abc/Listeners", deny: ["/private/var/run/com.apple.launchd.abc"] };

		it("on macOS binds the socket inside the ssh command sandbox only and denies its folder to the session", () => {
			const before = JSON.stringify(sshBase);
			const out = buildSessionProfile(sshBase, { ...input, sshAgent: agent }) as any;
			const sandbox = out.platform_overrides.macos.command_policies.commands.ssh.from.session.sandbox;
			expect(sandbox.unix_socket_bind).toEqual([agent.socket]);
			expect(sandbox.environment).toEqual({ allow_vars: ["PATH"], set_vars: { HOME: os.userInfo().homedir, SSH_AUTH_SOCK: agent.socket } });
			expect(out.filesystem.deny).toEqual(agent.deny);
			for (const field of ["allow", "read", "read_file", "unix_socket", "unix_socket_bind", "unix_socket_dir"]) {
				expect(JSON.stringify(out.filesystem[field] ?? []), field).not.toContain("launchd");
			}
			expect(JSON.stringify(sshBase)).toBe(before);
		});

		it("denies agent sockets to the session even with no chosen socket or no ssh policy in the base", () => {
			const out = buildSessionProfile(base, { ...input, sshAgent: { deny: ["/private/tmp/com.apple.launchd.x"] } }) as any;
			expect(out.filesystem.deny).toEqual(["/private/tmp/com.apple.launchd.x"]);
			expect(JSON.stringify(out.platform_overrides)).not.toContain("launchd");
			const noPolicy = buildSessionProfile(base, { ...input, sshAgent: agent }) as any;
			expect(JSON.stringify(noPolicy.platform_overrides)).not.toMatch(/launchd|SSH_AUTH_SOCK/);
		});

		it("on Linux adds nothing", () => {
			const out = buildSessionProfile(sshBase, { ...input, platform: "linux", sshAgent: agent });
			expect(JSON.stringify(out)).not.toMatch(/launchd|SSH_AUTH_SOCK/);
		});
	});
});

describe("gitGuardSummary", () => {
	it("names the guards, the agent socket and the allowlist state on macOS", () => {
		const two = parseAllowlist('{"write": ["a/b", "c/d"]}');
		expect(gitGuardSummary("darwin", { socket: "/private/var/run/com.apple.launchd.x/Listeners", deny: [] }, two)).toBe(
			"Git guards: ssh (agent socket /private/var/run/com.apple.launchd.x/Listeners), gh; write allowlist: 2 repos",
		);
		expect(gitGuardSummary("darwin", { deny: [] }, parseAllowlist(undefined))).toBe("Git guards: ssh (no agent socket), gh; write allowlist: missing");
		expect(gitGuardSummary("darwin", undefined, parseAllowlist("{"))).toBe("Git guards: ssh (no agent socket), gh; write allowlist: invalid");
		expect(gitGuardSummary("darwin", undefined, parseAllowlist('{"write": ["a/b"]}'))).toMatch(/write allowlist: 1 repo$/);
	});

	it("names each sshHosts entry with its repo count", () => {
		const list = parseAllowlist(JSON.stringify({ write: ["a/b"], sshHosts: { "git.example.com": ["alice/one", "alice/two"], "git.example.org": [] } }));
		expect(gitGuardSummary("darwin", undefined, list)).toBe(
			"Git guards: ssh (no agent socket), gh; write allowlist: 1 repo; ssh hosts: git.example.com (2 repos), git.example.org (0 repos)",
		);
	});

	it("says there are none on Linux", () => {
		expect(gitGuardSummary("linux", undefined, parseAllowlist(undefined))).toBe("Git guards: none (gh and git push stay human steps on Linux)");
	});
});

describe("buildSessionProfile and the guard command sandboxes", () => {
	// nono does not expand "$HOME" in set_vars: the launcher then missed ~/.nvm and ran a node that aborts.
	it("sets the real HOME for the gh and ssh command sandboxes, next to the agent socket", () => {
		const base = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", ".pi", "nono", "pi-bash.json"), "utf8"));
		const profile = buildSessionProfile(base, { access: "readwrite", platform: "darwin", cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [], sshAgent: { socket: "/s.sock", deny: [] } }) as any;
		const commands = profile.platform_overrides.macos.command_policies.commands;
		expect(commands.ssh.from.session.sandbox.environment.set_vars).toEqual({ HOME: os.userInfo().homedir, SSH_AUTH_SOCK: "/s.sock" });
		expect(commands.gh.from.session.sandbox.environment.set_vars).toEqual({ HOME: os.userInfo().homedir });
	});

	// A per-owner gh config sits where session bash could read it (a project's .gh): only gh may.
	it("lets only the gh command sandbox read each mapped gh config folder", () => {
		const base = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", ".pi", "nono", "pi-bash.json"), "utf8"));
		const input = { access: "readwrite" as const, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [], ghConfigDirs: ["/p/shop/.gh"] };
		const mac = buildSessionProfile(base, { ...input, platform: "darwin" }) as any;
		const commands = mac.platform_overrides.macos.command_policies.commands;
		expect(commands.gh.from.session.sandbox.fs_read).toContain("/p/shop/.gh");
		expect(commands.ssh.from.session.sandbox.fs_read).not.toContain("/p/shop/.gh");
		expect(mac.filesystem.deny).toContain("/p/shop/.gh");
		const linux = buildSessionProfile(base, { ...input, platform: "linux" }) as any;
		expect(JSON.stringify(linux)).not.toContain("/p/shop/.gh");
	});

	it("maps a write allowlist to the real paths of its existing gh config folders", () => {
		const list = parseAllowlist(JSON.stringify({ write: [], ghConfig: { a: "/link/.gh", b: "/gone/.gh", c: "/file/.gh" } }));
		const io = {
			realpath: (p: string) => {
				if (p.startsWith("/gone/")) throw new Error("ENOENT");
				return p.replace("/link/", "/real/");
			},
			isDirectory: (p: string) => p === "/real/.gh",
		};
		expect(ghConfigDirs(list, io)).toEqual({ dirs: ["/real/.gh"], missing: ["/gone/.gh", "/file/.gh"] });
		expect(ghConfigDirs({ ok: false, reason: "broken" }, io)).toEqual({ dirs: [], missing: [] });
	});

	// The deny covers the folder itself (reads and renames); a writable folder above it could still be renamed.
	it("names mapped gh config folders that a rename above them could move out of the deny", () => {
		const roots = ["/work/shop", "/tmp"];
		expect(ghConfigRenameRisks(["/work/shop/.gh", "/work/shop/sub/.gh", "/elsewhere/.gh", "/tmp/a/.gh"], roots)).toEqual([
			"/work/shop/sub/.gh",
			"/tmp/a/.gh",
		]);
	});

	// ssh picks the agent key for an IdentityFile by its .pub; without it a per-host key is never offered.
	it("lets only the ssh command sandbox read the public keys, on macOS only", () => {
		const base = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", ".pi", "nono", "pi-bash.json"), "utf8"));
		const input = { access: "readwrite", platform: "darwin", cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [], sshPublicKeys: ["/Users/me/.ssh/id_x.pub"] } as const;
		const profile = buildSessionProfile(base, input) as any;
		const commands = profile.platform_overrides.macos.command_policies.commands;
		expect(commands.ssh.from.session.sandbox.fs_read_file).toEqual(["$HOME/.ssh/config", "$HOME/.ssh/known_hosts", "$HOME/.config/nono/pi-git-write.json", "/Users/me/.ssh/id_x.pub"]);
		expect(JSON.stringify(commands.gh)).not.toMatch(/\.pub/);
		expect(JSON.stringify(profile.filesystem)).not.toMatch(/\.pub/);
		const linux = buildSessionProfile(base, { ...input, platform: "linux" }) as any;
		expect(JSON.stringify(linux)).not.toMatch(/id_x\.pub/);
	});
});

describe("sshPublicKeys", () => {
	const entry = (name: string, kind: "file" | "dir" | "symlink") => ({ name, file: kind === "file" });
	const publicKey = () => ({ nlink: 1, head: "ssh-ed25519 AAAAC3Nza" });
	it("lists only regular *.pub files, by real path; never a private key, folder or symlink", () => {
		const io: SshKeyIo = {
			realpath: (p) => p.replace(/^\/home\/me/, "/real/me"),
			list: () => [entry("id_x", "file"), entry("id_x.pub", "file"), entry("config", "file"), entry("y.pub", "symlink"), entry("d.pub", "dir"), entry("known_hosts", "file")],
			inspect: publicKey,
		};
		expect(sshPublicKeys("/home/me", io)).toEqual(["/real/me/.ssh/id_x.pub"]);
	});

	// A hard link named *.pub can be the private key itself; so can any file whose text is not a public key.
	it("skips a hard-linked .pub and one that does not start like a public key", () => {
		const heads: Record<string, { nlink: number; head: string }> = {
			"/h/.ssh/linked.pub": { nlink: 2, head: "ssh-ed25519 AAAA" },
			// Split so the repo's secret scan does not see a key header in this file.
			"/h/.ssh/private.pub": { nlink: 1, head: `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----` },
			"/h/.ssh/empty.pub": { nlink: 1, head: "" },
			"/h/.ssh/ecdsa.pub": { nlink: 1, head: "ecdsa-sha2-nistp256 AAAA" },
			"/h/.ssh/sk.pub": { nlink: 1, head: "sk-ssh-ed25519@openssh.com AAAA" },
			"/h/.ssh/rsa.pub": { nlink: 1, head: "ssh-rsa AAAA" },
		};
		const io: SshKeyIo = {
			realpath: (p) => p,
			list: () => [...Object.keys(heads).map((p) => entry(path.basename(p), "file")), entry("gone.pub", "file")],
			inspect: (p) => {
				const h = heads[p];
				if (!h) throw new Error("ENOENT");
				return h;
			},
		};
		expect(sshPublicKeys("/h", io)).toEqual(["/h/.ssh/ecdsa.pub", "/h/.ssh/sk.pub", "/h/.ssh/rsa.pub"]);
	});

	it("gives none when the folder cannot be listed", () => {
		const io: SshKeyIo = {
			realpath: (p) => p,
			list: () => {
				throw new Error("EPERM");
			},
			inspect: publicKey,
		};
		expect(sshPublicKeys("/home/me", io)).toEqual([]);
	});
});

describe("sshAgentAccess", () => {
	const L1 = "/private/var/run/com.apple.launchd.abc/Listeners";
	const L2 = "/private/tmp/com.apple.launchd.zz/Listeners";
	const io = (o: Partial<SshAgentIo> = {}): SshAgentIo => ({
		launchctlGetenv: () => undefined,
		listLaunchdSockets: () => [],
		isOwnedSocket: () => true,
		realpath: (p) => p.replace(/^\/var\//, "/private/var/").replace(/^\/tmp\//, "/private/tmp/"),
		...o,
	});

	it("prefers SSH_AUTH_SOCK and denies every launchd agent folder", () => {
		expect(sshAgentAccess({ SSH_AUTH_SOCK: "/var/run/com.apple.launchd.abc/Listeners" }, io({ listLaunchdSockets: () => [L1, L2] }))).toEqual({
			socket: L1,
			deny: ["/private/var/run/com.apple.launchd.abc", "/private/tmp/com.apple.launchd.zz"],
		});
	});

	it("falls back to launchctl, then to the one owned launchd socket, else no socket", () => {
		expect(sshAgentAccess({}, io({ launchctlGetenv: () => L2, listLaunchdSockets: () => [L1, L2] })).socket).toBe(L2);
		expect(sshAgentAccess({}, io({ listLaunchdSockets: () => [L1] })).socket).toBe(L1);
		const two = sshAgentAccess({}, io({ listLaunchdSockets: () => [L1, L2] }));
		expect(two.socket).toBeUndefined();
		expect(two.deny).toEqual(["/private/var/run/com.apple.launchd.abc", "/private/tmp/com.apple.launchd.zz"]);
		expect(sshAgentAccess({}, io())).toEqual({ deny: [] });
	});

	it("ignores a relative, missing or foreign SSH_AUTH_SOCK", () => {
		const foreign = io({ isOwnedSocket: (p) => p !== "/private/tmp/other.sock", listLaunchdSockets: () => [L1] });
		expect(sshAgentAccess({ SSH_AUTH_SOCK: "rel.sock" }, foreign).socket).toBe(L1);
		expect(sshAgentAccess({ SSH_AUTH_SOCK: "/private/tmp/other.sock" }, foreign)).toEqual({ socket: L1, deny: ["/private/var/run/com.apple.launchd.abc"] });
	});

	it("denies a non-launchd agent socket by its exact path, not its folder", () => {
		const sock = "/Users/me/Library/Group Containers/agent/t/agent.sock";
		expect(sshAgentAccess({ SSH_AUTH_SOCK: sock }, io({ listLaunchdSockets: () => [L1] }))).toEqual({
			socket: sock,
			deny: [sock, "/private/var/run/com.apple.launchd.abc"],
		});
	});

	// An agent the ssh config names (IdentityAgent, e.g. 1Password) is reachable by its path like any other.
	it("denies the agents named by IdentityAgent without changing the ssh sandbox's socket", () => {
		const op = "/Users/me/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock";
		const access = sshAgentAccess({}, io({ listLaunchdSockets: () => [L1], configAgents: () => [op, "/nope.sock"], isOwnedSocket: (p) => p !== "/nope.sock" }));
		expect(access).toEqual({ socket: L1, deny: ["/private/var/run/com.apple.launchd.abc", op] });
	});

	it("follows a symlinked IdentityAgent to the socket it names", () => {
		const link = "/Users/me/.1password/agent.sock";
		const real = "/Users/me/Library/Group Containers/x/t/agent.sock";
		const access = sshAgentAccess({}, io({ configAgents: () => [link], isOwnedSocket: (p) => p === real, realpath: (p) => (p === link ? real : p) }));
		expect(access).toEqual({ deny: [real] });
	});

	it("reads IdentityAgent from ssh -G output, skipping none and SSH_AUTH_SOCK", () => {
		expect(identityAgentsFromSshG("user git\nidentityagent ~/Library/a b/agent.sock\n", "/Users/me")).toEqual(["/Users/me/Library/a b/agent.sock"]);
		expect(identityAgentsFromSshG("identityagent none\n", "/Users/me")).toEqual([]);
		expect(identityAgentsFromSshG("identityagent SSH_AUTH_SOCK\n", "/Users/me")).toEqual([]);
		expect(identityAgentsFromSshG("identityagent relative.sock\n", "/Users/me")).toEqual([]);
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

function mainCheckout(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	gitIn(dir, "init", "-q", "-b", "main");
	gitIn(dir, "commit", "-q", "--allow-empty", "-m", "base");
	return fs.realpathSync(dir);
}

describe("anyCase", () => {
	it("writes each ASCII letter as a two-letter class and keeps everything else", () => {
		expect(anyCase("/a/B-c.d_9/*/**/.git")).toBe("/[aA]/[bB]-[cC].[dD]_9/*/**/.[gG][iI][tT]");
	});

	it("matches the helper in this file", () => {
		expect(anyCase("/Users/x/Projects/app/.git/commondir")).toBe(ci("/Users/x/Projects/app/.git/commondir"));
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

let binDir: string;
let projectDir: string;
const saved = {
	PATH: process.env.PATH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	TMPDIR: process.env.TMPDIR,
	CMUX_SOCKET_PATH: process.env.CMUX_SOCKET_PATH,
	CMUX_PI_HOOKS_DISABLED: process.env.CMUX_PI_HOOKS_DISABLED,
	WB_WORKER: process.env.WB_WORKER,
	PI_AGENT_SPAWNED: process.env.PI_AGENT_SPAWNED,
	PI_NONO_LOCAL: process.env.PI_NONO_LOCAL,
	PI_NONO_PROFILE: process.env.PI_NONO_PROFILE,
	SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
};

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
	delete process.env.CMUX_PI_HOOKS_DISABLED;
	delete process.env.PI_AGENT_SPAWNED;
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
		/** Extra tools the fake session owns, next to the bash tool. */
		extraTools?: readonly { name: string; sourceInfo?: { path?: string; source?: string; baseDir?: string } }[];
		/** The session mode the context reports (undefined = the fake context has none). */
		mode?: string;
		/** The system prompt reader the context reports (absent = the fake context has none). */
		getSystemPrompt?: () => unknown;
		/** Whether the session context reports a UI (default true). */
		hasUI?: boolean;
		/** The answer the startup question gets in a flagged human session (fixture). */
		selectAnswer?: string;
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
	fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: options.bashSource ?? extensionPath } }, ...(options.extraTools ?? [])];
	sandboxBashExtension(asExtensionAPI(fake));
	const ui = createFakeUi();
	if (options.selectAnswer !== undefined) ui.select.mockResolvedValue(options.selectAnswer);
	const sessionCtx = { cwd, hasUI: options.hasUI ?? true, ui, ...(options.mode !== undefined ? { mode: options.mode } : {}), ...(options.getSystemPrompt ? { getSystemPrompt: options.getSystemPrompt } : {}) };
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
	return { fake, ui, registerTool, start, shutdown, userBash, run, text, lastStatus, toolCtx, sessionCtx, sandboxReport, profileFiles, profile };
}

beforeEach(() => {
	resetUnguardedState();
});

afterEach(() => {
	resetUnguardedState();
});

// The fake UI's select is typed without parameters; the call arguments are read through a
// cast, the way the other suites read them.
function selectCall(ui: { select: unknown }): [unknown, unknown] {
	const calls = (ui.select as unknown as { mock: { calls: unknown[][] } }).mock.calls;
	const call = calls.at(-1) ?? [];
	return [call[0], call[1]];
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
		const s = setup({ flags: { "no-sandbox-runner": true } });
		await s.start();
		const out = s.text(await s.run("echo hi"));
		expect(out).toContain(`NONO-WRAPPED profile=${s.profileFiles()[0]} runtime=1`);
		expect(out).toContain("hi");
		expect(s.lastStatus()).toBe("sandbox: nono");
	});

	it("waits for the startup probe instead of running unsandboxed", async () => {
		installFakeNono();
		const s = setup({ flags: { "no-sandbox-runner": true } });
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

	it.skipIf(process.platform !== "darwin")("blocks bash with NEEDS_HUMAN when the start folder's name holds a quote, instead of only warning", async () => {
		installFakeNono();
		const quoted = path.join(scratch, 'quo"te');
		fs.mkdirSync(quoted);
		const s = setup({ cwd: quoted, flags: { "no-sandbox-runner": true } });
		await s.start();
		await expect(s.run("echo hi")).rejects.toThrow(/NEEDS_HUMAN/);
		expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/NEEDS_HUMAN/), "error");
		// The warning-only path is gone: no notice may carry the old "rules skipped" text.
		for (const call of s.ui.notify.mock.calls) expect(String(call[0])).not.toMatch(/seatbelt rules skipped/);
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

	it("shows the git guards line in /sandbox", async () => {
		installFakeNono();
		const s = setup();
		await s.start();
		const expected = process.platform === "darwin" ? /^Git guards: ssh \(.*\), gh; write allowlist: / : /^Git guards: none/;
		expect(await s.sandboxReport()).toMatch(new RegExp(expected.source, "m"));
		await s.shutdown();
	});

	it("denies the cmux socket for a lead and a worker, and grants no session unix socket at all", async () => {
		installFakeNono();
		const sock = path.join(scratch, "cmux.sock");
		fs.writeFileSync(sock, "");
		process.env.CMUX_SOCKET_PATH = sock;
		process.env.SSH_AUTH_SOCK = path.join(scratch, "ssh.sock");
		const canonical = path.join(os.userInfo().homedir, ".local", "state", "cmux");
		for (const worker of [false, true]) {
			if (worker) process.env.WB_WORKER = "1";
			const s = setup();
			await s.start();
			expect(s.profile().filesystem.unix_socket ?? [], `worker=${worker}`).toEqual([]);
			expect(s.profile().filesystem.deny, `worker=${worker}`).toEqual(expect.arrayContaining([sock, canonical]));
			expect(JSON.stringify(s.profile())).not.toContain("ssh.sock");
			const report = await s.sandboxReport();
			expect(report, `worker=${worker}`).toMatch(/cmux socket denied/);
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

	// Synthetic fixture: an Agent tool whose sourceInfo names pi-subagents, the proof a human session owns.
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };

	// The session kind the extension computes at session_start, from the same fake tools and context.
	const kindOf = (s: ReturnType<typeof setup>) => sessionKind(sessionFacts({ getAllTools: () => s.fake.getAllTools() }, s.sessionCtx));

	it("runs unsandboxed only with --no-sandbox after the startup yes, and says so", async () => {
		const s = setup({ flags: { "no-sandbox": true }, mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] });
		s.ui.select.mockResolvedValue(UNGUARDED_YES);
		expect(kindOf(s).kind).toBe("human");
		await s.start();
		expect(s.text(await s.run("echo plain"))).toContain("plain");
		expect(s.lastStatus()).toBe("sandbox OFF");
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/^sandbox OFF/), "warning");
		// The question is asked once, the approving option first, and the process fact is set.
		expect(s.ui.select).toHaveBeenCalledTimes(1);
		const [question, options] = selectCall(s.ui);
		expect(question).toBe(UNGUARDED_QUESTION);
		expect(options).toEqual([UNGUARDED_YES, UNGUARDED_NO]);
		expect((options as string[])[0]).toBe(UNGUARDED_YES);
		expect(isUnguarded()).toBe(true);
	});

	it("a later declined start in the same process clears the earlier yes", async () => {
		installFakeNono();
		const s = setup({ flags: { "no-sandbox": true, "no-sandbox-runner": true }, mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] });
		s.ui.select.mockResolvedValue(UNGUARDED_YES);
		await s.start();
		expect(s.lastStatus()).toBe("sandbox OFF");
		expect(isUnguarded()).toBe(true);
		// A restart (/new, /resume, /reload) re-fires session_start and asks again; a No
		// there must clear the fact, or the session stays unguarded after a declined answer.
		s.ui.select.mockResolvedValue(UNGUARDED_NO);
		await s.start();
		expect(s.ui.select).toHaveBeenCalledTimes(2);
		expect(isUnguarded()).toBe(false);
		expect(s.lastStatus()).not.toBe("sandbox OFF");
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
	});

	it("a restart whose question throws synchronously clears the earlier yes", async () => {
		installFakeNono();
		const s = setup({ flags: { "no-sandbox": true, "no-sandbox-runner": true }, mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] });
		s.ui.select.mockResolvedValue(UNGUARDED_YES);
		await s.start();
		expect(isUnguarded()).toBe(true);
		// A select that throws synchronously is no answer: the earlier yes must not
		// survive a restart that never answered.
		s.ui.select.mockImplementation(() => {
			throw new Error("select broken");
		});
		await s.start();
		expect(isUnguarded()).toBe(false);
		expect(s.lastStatus()).not.toBe("sandbox OFF");
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
	});

	// One deviation from the human facts per row. The sandbox must stay on, and the
	// ignored flag must be reported together with the proof this session is missing.
	const agentDeviations: Array<[string, Parameters<typeof setup>[0], Record<string, string | undefined>]> = [
		["a session without a UI", { hasUI: false, mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] }, {}],
		["a subagent session", { mode: "tui", getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>`, extraTools: [subagentsTool] }, {}],
		["a cmux worker session", { mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] }, { CMUX_PI_HOOKS_DISABLED: "1" }],
		["a session carrying the spawn marker", { mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] }, { PI_AGENT_SPAWNED: "1" }],
		["a print-mode session", { mode: "print", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] }, {}],
	];

	it.each(agentDeviations)("keeps the sandbox under --no-sandbox for %s and reports the ignored flag", async (_name, options, env) => {
		Object.assign(process.env, env);
		installFakeNono();
		const s = setup({ flags: { "no-sandbox": true, "no-sandbox-runner": true }, ...options });
		await s.start();
		const kind = kindOf(s);
		if (kind.kind !== "agent") throw new Error(`fixture drifted: expected an agent session, got ${kind.kind}`);
		expect(s.ui.select, "an agent session is never asked").not.toHaveBeenCalled();
		expect(s.lastStatus()).not.toBe("sandbox OFF");
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
		const notices = s.ui.notify.mock.calls.map((call: any[]) => String(call[0]));
		expect(notices.some((notice) => notice.includes("--no-sandbox") && notice.includes(kind.missing))).toBe(true);
	});

	it("a subagent started after a confirmed human session keeps the fact and stays sandboxed", async () => {
		setUnguarded(true);
		installFakeNono();
		const human = setup({ flags: { "no-sandbox": true }, mode: "tui", getSystemPrompt: () => "You are pi.", extraTools: [subagentsTool] });
		human.ui.select.mockResolvedValue(UNGUARDED_YES);
		await human.start();
		expect(human.lastStatus()).toBe("sandbox OFF");
		expect(isUnguarded()).toBe(true);
		// The subagent session in the same process: no question, the sandbox stays on, and the
		// confirmed fact survives — a later session must not reset what the human confirmed.
		const sub = setup({ flags: { "no-sandbox": true, "no-sandbox-runner": true }, mode: "tui", getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>`, extraTools: [subagentsTool] });
		await sub.start();
		expect(sub.ui.select).not.toHaveBeenCalled();
		expect(sub.lastStatus()).not.toBe("sandbox OFF");
		expect(sub.text(await sub.run("echo hi"))).toContain("NONO-WRAPPED");
		expect(isUnguarded()).toBe(true);
	});

	it("warns on stderr instead of turning the sandbox off when there is no UI", async () => {
		installFakeNono();
		const s = setup({ hasUI: false, flags: { "no-sandbox": true, "no-sandbox-runner": true } });
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await s.start();
			const kind = kindOf(s);
			if (kind.kind !== "agent") throw new Error(`fixture drifted: expected an agent session, got ${kind.kind}`);
			expect(s.lastStatus()).not.toBe("sandbox OFF");
			const stderrText = write.mock.calls.map((call: any[]) => String(call[0])).join("");
			expect(stderrText).toContain("--no-sandbox");
			expect(stderrText).toContain(kind.missing);
			expect(stderrText).not.toContain("sandbox OFF");
		} finally {
			write.mockRestore();
		}
	});

	it("ignores --sandbox-grant with a warning: grants are srt-only", async () => {
		installFakeNono();
		const s = setup({ flags: { "sandbox-grant": "docker", "no-sandbox-runner": true } });
		await s.start();
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/--sandbox-grant is ignored.*pi-local\.json/), "warning");
	});

	it("routes user ! commands through the same sandbox", async () => {
		installFakeNono();
		const s = setup({ flags: { "no-sandbox-runner": true } });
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
			const s = setup({ flags: { "no-sandbox-runner": true } });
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

		it("blocks bash with the Seatbelt limit reason when a refreshed worktree rule is over-long", async () => {
			installFakeNono();
			const r = repo();
			const s = setup({ cwd: r.top, git: { stdout: r.stdout, code: 0 } });
			await withPlatform("darwin", () => s.start());
			// Every letter costs 4 chars in a case-insensitive rule, so this letters-only worktree
			// folder (~390 chars of path) crosses the 1023-char string limit — but only at refresh:
			// at start the repo has no worktree records, so every rule is still short.
			const long = path.join(scratch, "w".repeat(200), "t".repeat(120));
			fs.mkdirSync(long, { recursive: true });
			fs.mkdirSync(path.join(r.common, "worktrees", "wt-long"), { recursive: true });
			fs.writeFileSync(path.join(r.common, "worktrees", "wt-long", "gitdir"), `${long}/.git\n`);
			const outcome = await withPlatform("darwin", async () =>
				s.run("true").then(
					() => "ran",
					(error: Error) => error.message,
				),
			);
			// The refresh must fail closed with the direct limit reason, shaped like start()'s check:
			// not the generic "cannot refresh git pointer protection" wrap, and naming the folder
			// whose path is too long — here the over-long worktree folder, not the start folder.
			expect(outcome).toMatch(
				/bash blocked: nono unavailable \(a Seatbelt rule is \d+ chars; macOS accepts at most 1023\. The git worktree folder \S+ is \d+ chars\./,
			);
			expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
		});
	});

	describe("audit rules refresh (library worktrees added mid-session)", () => {
		// Round 2 (R2): a session whose cwd is not a repo got no refresh at all, so worktrees
		// git_worktree adds to the library under it stayed unprotected until a restart. The
		// refresh must rebuild the audit rules before every command — never dropping a rule,
		// failing closed on a null.
		function parentSessionWithLibrary() {
			installFakeNono();
			const parent = path.join(scratch, "parent");
			const library = path.join(parent, "L");
			fs.mkdirSync(parent);
			fs.mkdirSync(path.join(scratch, "agent"), { recursive: true });
			fs.mkdirSync(path.join(library, ".git", "worktrees", "wt1"), { recursive: true });
			fs.writeFileSync(path.join(library, ".git", "worktrees", "wt1", "gitdir"), `${library}/.worktrees/wt1/.git\n`);
			fs.mkdirSync(path.join(library, ".worktrees", "wt1"), { recursive: true });
			fs.writeFileSync(path.join(library, ".worktrees", "wt1", ".git"), `gitdir: ${library}/.git/worktrees/wt1\n`);
			fs.writeFileSync(path.join(scratch, "agent", "skill-import.json"), JSON.stringify({ libraryRepo: library }));
			const s = setup({ cwd: parent });
			return { s, library };
		}

		const addWorktree = (library: string, id: string) => {
			fs.mkdirSync(path.join(library, ".git", "worktrees", id), { recursive: true });
			fs.writeFileSync(path.join(library, ".git", "worktrees", id, "gitdir"), `${library}/.worktrees/${id}/.git\n`);
			fs.mkdirSync(path.join(library, ".worktrees", id), { recursive: true });
			fs.writeFileSync(path.join(library, ".worktrees", id, ".git"), `gitdir: ${library}/.git/worktrees/${id}\n`);
		};

		it("covers a library worktree added mid-session before the next command, never dropping a rule", async () => {
			const { s, library } = parentSessionWithLibrary();
			await withPlatform("darwin", () => s.start());
			const before = (s.profile().unsafe_macos_seatbelt_rules as string[]).slice();
			addWorktree(library, "wt2");
			await withPlatform("darwin", () => s.run("true"));
			const after = s.profile().unsafe_macos_seatbelt_rules as string[];
			expect(after).toContain(exactDeny(path.join(library, ".worktrees", "wt2")));
			expect(after).toEqual(expect.arrayContaining(before));
		});

		it.skipIf(process.getuid?.() === 0)("blocks bash when the library records become unreadable mid-session", async () => {
			const { s, library } = parentSessionWithLibrary();
			await withPlatform("darwin", () => s.start());
			const worktrees = path.join(library, ".git", "worktrees");
			fs.chmodSync(worktrees, 0o000);
			try {
				await expect(withPlatform("darwin", () => s.run("true"))).rejects.toThrow(
					/NEEDS_HUMAN: the trust-store rules cannot be built \(cannot read the library worktree list [^)]+\/\.git\/worktrees\); bash stays off/,
				);
				expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
			} finally {
				fs.chmodSync(worktrees, 0o755);
			}
		});
	});

	describe("temp dotenv rule at start (macOS)", () => {
		const hasTmpRule = (profile: any) => (profile.unsafe_macos_seatbelt_rules ?? []).some((r: string) => r.startsWith("(allow file-read-data file-write*"));

		it("is left out when the start folder is inside the temp folder", async () => {
			installFakeNono();
			const saved = process.env.TMPDIR;
			// The project folder as TMPDIR: the session starts inside temp. (Scratch itself would also hold
			// the fake nono, which the sandbox refuses inside a writable folder.)
			process.env.TMPDIR = projectDir;
			try {
				const s = setup();
				await withPlatform("darwin", () => s.start());
				expect(hasTmpRule(s.profile())).toBe(false);
			} finally {
				process.env.TMPDIR = saved;
			}
		});

		it("is added when the start folder is outside the temp folder", async () => {
			installFakeNono();
			// A temp folder that does not hold the project (the scratch project lives under TMPDIR).
			const otherTmp = fs.mkdtempSync(path.join("/tmp", "pi-sbx-test-"));
			const saved = process.env.TMPDIR;
			process.env.TMPDIR = otherTmp;
			try {
				const s = setup();
				await withPlatform("darwin", () => s.start());
				expect(hasTmpRule(s.profile())).toBe(true);
			} finally {
				process.env.TMPDIR = saved;
				fs.rmSync(otherTmp, { recursive: true, force: true });
			}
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
			const s = setup({ flags: { "no-sandbox-runner": true } });
			await s.start();
			expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/docker config not rendered.*NEEDS_HUMAN/), "warning");
			expect(await s.sandboxReport()).toMatch(/Docker config: not rendered/);
		});
	});
});

describe("lead grant rules", () => {
	let home: string;
	const env = {} as NodeJS.ProcessEnv;
	const ctxFor = (extra: Record<string, unknown> = {}) => ({ home, env, platform: "darwin" as NodeJS.Platform, realpath: (p: string) => fs.realpathSync(p), exists: (p: string) => fs.existsSync(p), ...extra });
	const mk = (...parts: string[]) => {
		const dir = path.join(home, ...parts);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	const refusedBy = (p: string) => {
		const res = checkLeadGrant({ path: p }, ctxFor());
		expect(res.ok, `${p} should be refused`).toBe(false);
		return res.ok ? "" : res.reason;
	};

	beforeEach(() => {
		home = path.join(scratch, "home");
		fs.mkdirSync(home, { recursive: true });
	});

	it("refuses the macOS firmlink view of the disk, which realpath leaves as it is", () => {
		const ctx = { home: "/Users/me", env, platform: "darwin" as NodeJS.Platform, realpath: (p: string) => p, exists: () => true };
		for (const p of ["/System/Volumes/Data", "/System/Volumes/Data/Users/me", "/System/Volumes/Data/Users/me/Documents", "/system/volumes/data/users/me/.ssh", "/System/Volumes/Data/opt/tool"]) {
			const res = checkLeadGrant({ path: p }, ctx);
			expect(res.ok, p).toBe(false);
		}
	});

	it("the temp dotenv rule matches only dotenv names inside the real temp folder", () => {
		const rule = tmpDotenvRule("/private/var/T.x+");
		const source = rule.match(/regex #"(.*)"\)\)$/)?.[1];
		expect(source).toBeDefined();
		const re = new RegExp(source!);
		for (const p of ["/private/var/T.x+/x/.env", "/private/var/T.x+/.env.example", "/private/var/T.x+/a/b/.env.local"]) expect(re.test(p), p).toBe(true);
		for (const p of ["/private/var/T.x+2/x/.env", "/private/var/TAx+/.env", "/proj/.env", "/private/var/T.x+/x/env", "/private/var/T.x+/x/.envrc/y"]) expect(re.test(p), p).toBe(false);
	});

	it("no extension code writes pi-local.json", () => {
		const root = path.resolve(import.meta.dirname, "../.pi/extensions");
		const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
		const writers = /(writeFileSync|appendFileSync|renameSync|copyFileSync|createWriteStream)\([^;]*pi-local/;
		for (const f of files) expect(writers.test(fs.readFileSync(path.join(root, f), "utf8")), f).toBe(false);
	});

	it("protectedPaths lists credentials from policy.ts, Pi/nono data and the personal folders", () => {
		const list = protectedPaths(home);
		for (const rel of [".ssh", ".aws", ".kube", ".npmrc", ".gnupg", ".secrets", ".netrc", ".docker", ".git-credentials", ".config/gh", ".config/nono", ".pi/agent/auth.json", ".pi/agent/models.json", ".pi/agent/sandbox-run", ".pi/agent/sessions", ".claude/.credentials.json", ".local/state/nono", "Library/Keychains", "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Library"]) {
			expect(list, rel).toContain(path.join(home, rel));
		}
		expect(list).toContain("/Volumes");
	});

	it("accepts an existing project folder and returns its real path", () => {
		const proj = mk("proj");
		expect(checkLeadGrant({ path: proj }, ctxFor())).toEqual({ ok: true, path: fs.realpathSync(proj) });
		const file = path.join(proj, "a.txt");
		fs.writeFileSync(file, "x");
		expect(checkLeadGrant({ path: file }, ctxFor())).toEqual({ ok: true, path: fs.realpathSync(file) });
	});

	it("refuses relative, missing and unsafe-character paths", () => {
		mk("proj");
		expect(refusedBy("proj")).toMatch(/absolute/);
		expect(refusedBy(path.join(home, "nope"))).toMatch(/exist/);
		for (const name of ["a$b", "a~b", 'a"b', "a'b", "a\nb"]) {
			const dir = mk(name);
			expect(refusedBy(dir), name).toMatch(/character|line break/);
		}
	});

	it("refuses /, the home folder and every parent of it", () => {
		expect(refusedBy("/")).toMatch(/home/);
		expect(refusedBy(home)).toMatch(/home/);
		expect(refusedBy(scratch)).toMatch(/home/);
	});

	it("refuses a protected path, anything inside it, and any folder that contains one", () => {
		for (const rel of [".ssh", ".config/gh", "Documents", "Library/Keychains", ".pi/agent/sessions"]) mk(rel);
		mk(".ssh", "sub");
		mk("Documents", "Notes");
		mk(".config");
		mk(".pi", "agent");
		fs.writeFileSync(path.join(home, ".npmrc"), "t");
		for (const p of [".ssh", ".ssh/sub", ".config/gh", ".config", "Documents", "Documents/Notes", "Library/Keychains", "Library", ".pi/agent", ".pi/agent/sessions", ".npmrc"]) {
			expect(refusedBy(path.join(home, p)), p).toMatch(/protected/);
		}
	});

	it("refuses by real path: a symlink into a protected folder, and a different letter case", () => {
		mk(".ssh");
		mk("proj");
		const link = path.join(home, "proj", "innocent");
		fs.symlinkSync(path.join(home, ".ssh"), link);
		expect(refusedBy(link)).toMatch(/protected/);
		const upper = path.join(home, ".SSH");
		if (fs.existsSync(upper)) expect(refusedBy(upper)).toMatch(/protected/);
	});

	it("allows ~/Library/Caches and below, nothing else under ~/Library", () => {
		const caches = mk("Library", "Caches", "tool");
		mk("Library", "Application Support");
		expect(checkLeadGrant({ path: caches }, ctxFor()).ok).toBe(true);
		expect(checkLeadGrant({ path: path.join(home, "Library", "Caches") }, ctxFor()).ok).toBe(true);
		expect(refusedBy(path.join(home, "Library", "Application Support"))).toMatch(/protected/);
	});

	it("staleLeadGrants returns grants whose real path changed or vanished", () => {
		const a = fs.realpathSync(mk("a"));
		const b = fs.realpathSync(mk("b"));
		const c = fs.realpathSync(mk("c"));
		const grants = [a, b, c].map((p) => ({ path: p, reason: "r", access: "read" as const }));
		expect(staleLeadGrants(grants, (p) => fs.realpathSync(p))).toEqual([]);
		fs.rmSync(b, { recursive: true });
		fs.rmSync(c, { recursive: true });
		fs.symlinkSync(a, c);
		expect(staleLeadGrants(grants, (p) => fs.realpathSync(p)).map((g) => g.path)).toEqual([b, c]);
	});

	it("profile: leadGrants add read for folders and read_file for files, after the local grants", () => {
		const dir = fs.realpathSync(mk("d"));
		const file = path.join(dir, "f.txt");
		fs.writeFileSync(file, "x");
		const base = { filesystem: { read: ["$HOME/x"] } };
		const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [], local: { filesystem: { read: ["/data"] } } };
		const out = buildSessionProfile(base, { ...input, leadGrants: [{ path: dir, reason: "a", access: "read" }, { path: file, reason: "b", access: "read" }] }) as any;
		expect(out.filesystem.read).toEqual(["$HOME/x", "/data", dir]);
		expect(out.filesystem.read_file).toEqual([file]);
		expect((buildSessionProfile(base, input) as any).filesystem.read_file).toBeUndefined();
	});

	describe("write grants (macOS)", () => {
		const checkout = (...parts: string[]) => {
			const dir = mk(...parts);
			fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
			return fs.realpathSync(dir);
		};
		const write = (p: string, extra: Record<string, unknown> = {}) => checkLeadGrant({ path: p, access: "write" }, ctxFor(extra));
		const refusedWrite = (p: string, extra: Record<string, unknown> = {}) => {
			const res = write(p, extra);
			expect(res.ok, `${p} should be refused`).toBe(false);
			return res.ok ? "" : res.reason;
		};

		it("lists the write roots per platform", () => {
			expect(writeRoots("/Users/me", "darwin")).toEqual(["/Users/me/Projects"]);
			expect(writeRoots("/home/u", "linux")).toEqual(["/home/u/server"]);
		});

		it("the deny rule covers .git, .pi and .claude below the grant, in any letter case, and nothing else", () => {
			const root = "/w/Proj.x+";
			const rule = grantWriteDenyRule(root);
			const source = rule.match(/^\(deny file-write\* \(regex #"(.*)"\)\)$/)?.[1];
			expect(source).toBeDefined();
			const re = new RegExp(source!);
			for (const p of ["/w/Proj.x+/.git", "/w/Proj.x+/sub/.git/config", "/w/Proj.x+/.pi/extensions/x.ts", "/w/Proj.x+/.claude/settings.json", "/w/Proj.x+/.GIT", "/w/Proj.x+/a/.Pi/x", "/w/Proj.x+/.CLAUDE/y", "/w/proj.X+/.git"]) {
				expect(re.test(p), p).toBe(true);
			}
			for (const p of ["/w/Proj.x+/.gitignore", "/w/Proj.x+/.github/x", "/w/Proj.x+/.pirc", "/w/Proj.x+/file.txt", "/w/Proj.x+2/.git", "/w/ProjAx+/.git", "/w/Proj.x+/.claude-x/y", "/w/Proj.x+/a.git/x", "/w/other/.git"]) {
				expect(re.test(p), p).toBe(false);
			}
		});

		it("accepts a checkout, a folder inside one and a workspace checkout, and returns real paths", () => {
			const co = checkout("Projects", "app");
			fs.mkdirSync(path.join(co, "packages", "a"), { recursive: true });
			expect(write(co)).toEqual({ ok: true, path: co });
			expect(write(path.join(co, "packages", "a"))).toEqual({ ok: true, path: path.join(co, "packages", "a") });
			// A linked worktree's .git is a pointer file.
			const linked = mk("Projects", "linked");
			fs.writeFileSync(path.join(linked, ".git"), "gitdir: /x\n");
			expect(write(linked).ok).toBe(true);
		});

		it("read is the default access", () => {
			const outside = mk("anywhere");
			expect(checkLeadGrant({ path: outside }, ctxFor()).ok).toBe(true);
			expect(checkLeadGrant({ path: outside, access: "read" }, ctxFor()).ok).toBe(true);
			expect(refusedWrite(outside)).toMatch(/write root/);
		});

		it("refuses a file, paths outside both roots, and the roots themselves (any case, real path)", () => {
			const co = checkout("Projects", "app");
			const file = path.join(co, "a.txt");
			fs.writeFileSync(file, "x");
			expect(refusedWrite(file)).toMatch(/folder/);
			fs.writeFileSync(path.join(home, ".zshrc"), "x");
			for (const p of [path.join(home, ".zshrc"), mk(".config", "x"), mk("bin"), mk("Library", "Caches", "x"), mk(".pi", "agent", "x")]) {
				expect(refusedWrite(p), p).toMatch(/write root|protected/);
			}
			expect(refusedWrite(mk("Projects"))).toMatch(/root itself/);
			const upper = path.join(home, "PROJECTS");
			if (fs.existsSync(upper)) expect(refusedWrite(upper)).toMatch(/root itself/);
		});

		it("refuses the root itself when the root is a symlink", () => {
			const real = path.join(scratch, "elsewhere", "Projects");
			fs.mkdirSync(real, { recursive: true });
			fs.symlinkSync(real, path.join(home, "Projects"));
			expect(refusedWrite(path.join(home, "Projects"))).toMatch(/root itself/);
			fs.mkdirSync(path.join(real, "co", ".git"), { recursive: true });
			expect(write(path.join(home, "Projects", "co")).ok).toBe(true);
		});

		it("refuses a folder that only holds checkouts", () => {
			checkout("Projects", "Private", "one");
			expect(refusedWrite(path.join(home, "Projects", "Private"))).toMatch(/checkout/);
		});

		it("refuses a path with a .git, .pi or .claude part", () => {
			const co = checkout("Projects", "app");
			fs.mkdirSync(path.join(co, ".git", "hooks"), { recursive: true });
			fs.mkdirSync(path.join(co, ".pi", "x"), { recursive: true });
			fs.mkdirSync(path.join(co, ".claude"), { recursive: true });
			expect(refusedWrite(path.join(co, ".git", "hooks"))).toMatch(/\.git/);
			expect(refusedWrite(path.join(co, ".git"))).toMatch(/\.git/);
			expect(refusedWrite(path.join(co, ".pi", "x"))).toMatch(/\.pi/);
			expect(refusedWrite(path.join(co, ".claude"))).toMatch(/\.claude/);
		});

		it("refuses a folder that holds a folder on PATH", () => {
			const co = checkout("Projects", "tools");
			const bin = fs.realpathSync(mk("Projects", "tools", "bin"));
			expect(refusedWrite(co, { env: { PATH: `/usr/bin:${bin.toUpperCase()}` } })).toMatch(/PATH/);
			expect(refusedWrite(bin, { env: { PATH: `/usr/bin:${bin}` } })).toMatch(/PATH/);
			expect(write(co, { env: { PATH: "/usr/bin:relative/bin" } }).ok).toBe(true);
		});

		it("refuses a folder that contains the session's own git common folder or nono's folder", () => {
			const co = checkout("Projects", "main");
			expect(refusedWrite(co, { ownGitCommon: path.join(co, ".git") })).toMatch(/own git/);
			const bin = mk("Projects", "tools", "bin");
			fs.mkdirSync(path.join(bin, "..", ".git"));
			expect(refusedWrite(path.join(bin, ".."), { nonoDir: bin })).toMatch(/nono/);
			expect(write(co, { ownGitCommon: path.join(scratch, "other", ".git"), nonoDir: "/opt/homebrew/bin" }).ok).toBe(true);
		});

		it("the profile gets the folder in filesystem.allow plus one deny rule on macOS, none without a write grant", () => {
			const co = checkout("Projects", "app");
			const base = { filesystem: { read: ["$HOME/x"] } };
			const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [] };
			const plain = buildSessionProfile(base, input);
			const out = buildSessionProfile(base, { ...input, leadGrants: [{ path: co, reason: "w", access: "write" }] }) as any;
			expect(out.filesystem.allow).toEqual([co]);
			expect(out.filesystem.read).toEqual(["$HOME/x"]);
			expect(out.unsafe_macos_seatbelt_rules).toEqual([grantWriteDenyRule(co)]);
			const readOnly = buildSessionProfile(base, { ...input, leadGrants: [{ path: co, reason: "r", access: "read" }] }) as any;
			expect(readOnly.filesystem.allow).toBeUndefined();
			expect(readOnly.unsafe_macos_seatbelt_rules).toBeUndefined();
			expect(JSON.stringify(buildSessionProfile(base, { ...input, leadGrants: [] }))).toBe(JSON.stringify(plain));
		});
	});

	describe("Linux grants and the folder walker", () => {
		type Tree = Record<string, { name: string; dir?: boolean; file?: boolean }[]>;
		const io = (tree: Tree) => ({
			list: (dir: string) => {
				const entries = tree[dir];
				if (!entries) throw new Error("ENOENT");
				return entries.map((e) => ({ name: e.name, dir: Boolean(e.dir), file: Boolean(e.file) }));
			},
		});
		const d = (name: string) => ({ name, dir: true });
		const f = (name: string) => ({ name, file: true });

		it("finds a plain dotenv file within 4 levels and not at level 5", () => {
			const tree: Tree = { "/r": [d("a")], "/r/a": [d("b")], "/r/a/b": [d("c")], "/r/a/b/c": [f(".env"), d("deep")], "/r/a/b/c/deep": [f(".env")] };
			expect(scanGrantFolder("/r", io(tree))).toEqual({ plainEnv: "a/b/c/.env", capped: false });
			const level5: Tree = { "/r": [d("a")], "/r/a": [d("b")], "/r/a/b": [d("c")], "/r/a/b/c": [d("d")], "/r/a/b/c/d": [f(".env")] };
			expect(scanGrantFolder("/r", io(level5))).toEqual({ capped: false });
		});

		it("lets template suffixes and links through, and sees .env.local", () => {
			const ok: Tree = { "/r": [f(".env.example"), f(".env.sample"), f(".env.vault"), { name: ".env" }] };
			expect(scanGrantFolder("/r", io(ok))).toEqual({ capped: false });
			expect(scanGrantFolder("/r", io({ "/r": [f(".env.local")] })).plainEnv).toBe(".env.local");
		});

		it("skips .git and node_modules but notices a .git entry, file or folder", () => {
			const tree: Tree = { "/r": [d("node_modules"), d(".git"), d("sub")], "/r/node_modules": [f(".env")], "/r/.git": [f(".env")], "/r/sub": [] };
			expect(scanGrantFolder("/r", io(tree))).toEqual({ gitEntry: ".git", readOnlyEntry: ".git", capped: false });
			expect(scanGrantFolder("/r", io({ "/r": [d("sub")], "/r/sub": [f(".git")] }))).toEqual({ gitEntry: "sub/.git", readOnlyEntry: "sub/.git", capped: false });
			expect(scanGrantFolder("/r", io({ "/r": [d("a")], "/r/a": [d(".pi")], "/r/a/.pi": [] }))).toEqual({ readOnlyEntry: "a/.pi", capped: false });
		});

		it("caps at 20 000 entries and reports it, and fails closed on an unreadable folder", () => {
			const many = Array.from({ length: 20_001 }, (_, i) => f(`f${i}`));
			expect(scanGrantFolder("/r", io({ "/r": many })).capped).toBe(true);
			expect(scanGrantFolder("/r", io({ "/r": many.slice(0, 20_000) })).capped).toBe(false);
			expect(scanGrantFolder("/r", io({ "/r": [d("a")] })).unreadable).toBe("/r/a");
		});

		describe("checkLeadGrant on Linux", () => {
			const linuxCtx = (extra: Record<string, unknown> = {}) => ctxFor({ platform: "linux", ...extra });
			const server = () => mk("server");
			const sub = (name: string) => fs.realpathSync(mk("server", name));
			const clean = () => ({ capped: false });
			const refusedLinux = (p: string, access: "read" | "write", extra: Record<string, unknown> = {}) => {
				const res = checkLeadGrant({ path: p, access }, linuxCtx({ walk: clean, ...extra }));
				expect(res.ok, `${p} ${access} should be refused`).toBe(false);
				return res.ok ? "" : res.reason;
			};

			it("grants read and write inside ~/server, with no .git or dotenv in the way", () => {
				server();
				const app = sub("app");
				expect(checkLeadGrant({ path: app, access: "read" }, linuxCtx({ walk: clean }))).toEqual({ ok: true, path: app });
				expect(checkLeadGrant({ path: app, access: "write" }, linuxCtx({ walk: clean }))).toEqual({ ok: true, path: app });
				expect(checkLeadGrant({ path: app }, linuxCtx({ walk: clean }))).toEqual({ ok: true, path: app });
			});

			it("refuses anything outside ~/server and ~/server itself", () => {
				server();
				fs.writeFileSync(path.join(home, "x.txt"), "x");
				for (const p of ["/etc", mk(".config", "x"), mk("other"), path.join(home, "x.txt")]) {
					expect(refusedLinux(p, "read"), p).toMatch(/server/);
					expect(refusedLinux(p, "write"), p).toMatch(/server/);
				}
				expect(refusedLinux(path.join(home, "server"), "read")).toMatch(/itself/);
				expect(refusedLinux(path.join(home, "server"), "write")).toMatch(/itself/);
			});

			it("refuses by real path: a link inside ~/server that points out", () => {
				server();
				const out = mk("elsewhere");
				fs.symlinkSync(out, path.join(home, "server", "link"));
				expect(refusedLinux(path.join(home, "server", "link"), "read")).toMatch(/server/);
			});

			it("a write grant names a folder; a read grant may name a file, but not a plain dotenv file", () => {
				server();
				const file = path.join(sub("app"), "a.txt");
				fs.writeFileSync(file, "x");
				expect(refusedLinux(file, "write")).toMatch(/folder/);
				expect(checkLeadGrant({ path: file, access: "read" }, linuxCtx({ walk: clean })).ok).toBe(true);
				const dotenv = path.join(sub("app"), ".env");
				fs.writeFileSync(dotenv, "S=1");
				expect(refusedLinux(dotenv, "read")).toMatch(/dotenv/);
				const template = path.join(sub("app"), ".env.example");
				fs.writeFileSync(template, "S=");
				expect(checkLeadGrant({ path: template, access: "read" }, linuxCtx({ walk: clean })).ok).toBe(true);
			});

			it("the walker's findings refuse: a plain dotenv (any access), a .git entry (write only), the cap (any access)", () => {
				server();
				const app = sub("app");
				expect(refusedLinux(app, "read", { walk: () => ({ plainEnv: "a/.env", capped: false }) })).toMatch(/dotenv.*a\/\.env/);
				expect(refusedLinux(app, "write", { walk: () => ({ plainEnv: "a/.env", capped: false }) })).toMatch(/dotenv/);
				expect(refusedLinux(app, "write", { walk: () => ({ gitEntry: "x/.git", capped: false }) })).toMatch(/\.git.*x\/\.git/);
				expect(checkLeadGrant({ path: app, access: "read" }, linuxCtx({ walk: () => ({ gitEntry: ".git", capped: false }) })).ok).toBe(true);
				expect(refusedLinux(app, "read", { walk: () => ({ capped: true }) })).toMatch(/20000|20 000/);
				expect(refusedLinux(app, "write", { walk: () => ({ unreadable: "/x", capped: false }) })).toMatch(/read/);
			});

			it("a write grant with a .git part in its path is refused", () => {
				server();
				const inner = fs.realpathSync(mk("server", "app", ".git", "hooks"));
				expect(refusedLinux(inner, "write")).toMatch(/\.git/);
			});

			it("refuses a Linux write grant on or over .pi and .claude, which load code unsandboxed (read stays allowed)", () => {
				server();
				const app = sub("app");
				fs.mkdirSync(path.join(app, ".pi", "extensions"), { recursive: true });
				fs.mkdirSync(path.join(app, ".claude"), { recursive: true });
				expect(refusedLinux(path.join(app, ".pi", "extensions"), "write")).toMatch(/\.pi/);
				expect(refusedLinux(path.join(app, ".claude"), "write")).toMatch(/\.claude/);
				expect(checkLeadGrant({ path: app, access: "write" }, linuxCtx()).ok).toBe(false);
				expect(checkLeadGrant({ path: app, access: "read" }, linuxCtx()).ok).toBe(true);
				expect(scanGrantFolder(app).readOnlyEntry).toMatch(/^\.(pi|claude)$/);
			});

			it("refuses a Linux write grant over a folder on PATH", () => {
				server();
				const app = sub("tools");
				const bin = fs.realpathSync(mk("server", "tools", "bin"));
				expect(refusedLinux(app, "write", { env: { PATH: `/usr/bin:${bin}` } })).toMatch(/PATH/);
				expect(checkLeadGrant({ path: app, access: "read" }, linuxCtx({ walk: clean, env: { PATH: `/usr/bin:${bin}` } })).ok).toBe(true);
			});

			it("the real walker runs by default", () => {
				server();
				const app = sub("app");
				fs.writeFileSync(path.join(app, ".env"), "S=1");
				const res = checkLeadGrant({ path: app, access: "read" }, linuxCtx());
				expect(res.ok).toBe(false);
				fs.rmSync(path.join(app, ".env"));
				fs.mkdirSync(path.join(app, ".git"));
				expect(checkLeadGrant({ path: app, access: "read" }, linuxCtx()).ok).toBe(true);
				expect(checkLeadGrant({ path: app, access: "write" }, linuxCtx()).ok).toBe(false);
			});

			it("the profile holds a Linux write grant in filesystem.allow and no Seatbelt rule", () => {
				const app = sub("app");
				const input = { access: "readwrite" as const, platform: "linux" as NodeJS.Platform, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [] };
				const out = buildSessionProfile({ filesystem: {} }, { ...input, leadGrants: [{ path: app, reason: "w", access: "write" }] }) as any;
				expect(out.filesystem.allow).toEqual([app]);
				expect(out.unsafe_macos_seatbelt_rules).toBeUndefined();
			});
		});

		describe("droppedLeadGrants", () => {
			const base = { realpath: (p: string) => p, platform: "linux" as NodeJS.Platform, now: 1_000_000, walk: () => ({ capped: false }) };
			const g = (name: string, access: "read" | "write", extra: Record<string, unknown> = {}) => ({ path: `/h/server/${name}`, reason: "r", access, ...extra });

			it("drops a write grant after its expiry and keeps read grants and unexpired ones", () => {
				const grants = [g("a", "write", { expiresAt: 999_999 }), g("b", "write", { expiresAt: 1_000_001 }), g("c", "read")];
				const dropped = droppedLeadGrants(grants, { ...base, isDir: () => true });
				expect(dropped.map((x) => x.grant.path)).toEqual(["/h/server/a"]);
				expect(dropped[0].why).toMatch(/60 minutes/);
			});

			it("drops a grant whose folder now holds a plain dotenv (any access) or a .git entry (write)", () => {
				const grants = [g("env-read", "read"), g("git-write", "write"), g("git-read", "read")];
				const walk = (root: string) => (root.endsWith("env-read") ? { plainEnv: ".env", capped: false } : { gitEntry: ".git", capped: false });
				const dropped = droppedLeadGrants(grants, { ...base, walk, isDir: () => true });
				expect(dropped.map((x) => x.grant.path)).toEqual(["/h/server/env-read", "/h/server/git-write"]);
				expect(dropped.map((x) => x.why).join("\n")).toMatch(/dotenv/);
			});

			it("drops a grant whose real path changed, on any platform, and never walks on macOS", () => {
				const walk = vi.fn(() => ({ plainEnv: ".env", capped: false }));
				const moved = (p: string) => (p.endsWith("a") ? "/elsewhere" : p);
				expect(droppedLeadGrants([g("a", "read"), g("b", "read")], { ...base, realpath: moved, walk, isDir: () => true }).map((x) => x.grant.path)).toEqual(["/h/server/a", "/h/server/b"]);
				walk.mockClear();
				const mac = droppedLeadGrants([g("a", "write", { expiresAt: 1 })], { ...base, platform: "darwin", walk, isDir: () => true });
				expect(mac).toEqual([]);
				expect(walk).not.toHaveBeenCalled();
			});

			it("does not walk a file grant", () => {
				const walk = vi.fn(() => ({ plainEnv: ".env", capped: false }));
				expect(droppedLeadGrants([g("f.txt", "read")], { ...base, walk, isDir: () => false })).toEqual([]);
				expect(walk).not.toHaveBeenCalled();
			});
		});
	});

	it("exports one SUBAGENT_TAG that subagent-rules-injection imports instead of defining", () => {
		expect(SUBAGENT_TAG).toBe('<active_agent name="');
		const source = fs.readFileSync(path.resolve(import.meta.dirname, "../.pi/extensions/subagent-rules-injection.ts"), "utf8");
		expect(source).toMatch(/import \{[^}]*SUBAGENT_TAG[^}]*\} from "\.\/lib\/sandbox-bash\.ts"/);
		expect(source).not.toMatch(/const SUBAGENT_TAG/);
	});
});

describe("lead evidence", () => {
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };
	const facts = (over: Partial<Parameters<typeof leadEvidence>[0]> = {}) => ({
		env: {} as NodeJS.ProcessEnv,
		hasUI: true,
		mode: "tui",
		tools: [{ name: "bash" }, subagentsTool],
		systemPrompt: "You are pi.",
		...over,
	});

	it("accepts a Pi TUI whose own Agent tool comes from pi-subagents", () => {
		expect(leadEvidence(facts())).toEqual({ ok: true });
	});

	it.each([
		["no UI", { hasUI: false }, /interactive UI/],
		["WB_WORKER", { env: { WB_WORKER: "1" } }, /WB_WORKER/],
		["a cmux worker", { env: { CMUX_PI_HOOKS_DISABLED: "1" } }, /CMUX_PI_HOOKS_DISABLED/],
		["no Agent tool", { tools: [{ name: "bash" }] }, /pi-subagents/],
		["an unreadable system prompt", { systemPrompt: undefined }, /system prompt/],
		["the subagent tag", { systemPrompt: `${SUBAGENT_TAG}Explore"/>` }, /subagent tag/],
		["rpc mode", { mode: "rpc" }, /neither a Pi TUI nor a human-driven lead/],
		["an unknown mode", { mode: undefined }, /neither a Pi TUI/],
	])("refuses with the missing proof: %s", (_name, over, pattern) => {
		const res = leadEvidence(facts(over as any));
		expect(res.ok).toBe(false);
		expect(res.ok ? "" : res.missing).toMatch(pattern);
	});

	it("tells a loaded pi-subagents Agent tool from an injected or foreign one", () => {
		expect(ownsSubagentsAgentTool([subagentsTool])).toBe(true);
		expect(ownsSubagentsAgentTool([{ name: "Agent", sourceInfo: { path: "<sdk:Agent>", source: "sdk" } }])).toBe(false);
		expect(ownsSubagentsAgentTool([{ name: "Agent", sourceInfo: { path: "<inline:1>", source: "inline" } }])).toBe(false);
		expect(ownsSubagentsAgentTool([{ name: "Agent", sourceInfo: { path: "/x/other-ext/index.ts", source: "auto" } }])).toBe(false);
		expect(ownsSubagentsAgentTool([{ name: "Agent" }])).toBe(false);
		expect(ownsSubagentsAgentTool([])).toBe(false);
	});

	it("prints the grant lines for /sandbox", () => {
		expect(leadGrantLines([])).toEqual(["Lead grants: none"]);
		expect(leadGrantLines([{ path: "/a", reason: "why", access: "read" }])).toEqual(["Lead grants:", "  read /a — why"]);
		expect(leadGrantLines([{ path: "/b", reason: "w", access: "write" }])).toEqual(["Lead grants:", "  write /b — w"]);
		expect(leadGrantLines([{ path: "/b", reason: "w", access: "write", expiresAt: Date.UTC(2026, 0, 1, 12) }])).toEqual(["Lead grants:", "  write /b — w (ends 2026-01-01T12:00:00.000Z)"]);
	});
});

describe("sandbox_grant", () => {
	const GRANT_ENV = ["HOME", "CMUX_PI_HOOKS_DISABLED"] as const;
	const savedGrantEnv: Record<string, string | undefined> = {};
	const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let fakeHome: string;
	let target: string;
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };

	beforeEach(() => {
		for (const name of GRANT_ENV) savedGrantEnv[name] = process.env[name];
		delete process.env.CMUX_PI_HOOKS_DISABLED;
		fakeHome = path.join(scratch, "home");
		fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
		process.env.HOME = fakeHome;
		target = fs.realpathSync(fs.mkdirSync(path.join(scratch, "data", "tool"), { recursive: true }) as string);
		Object.defineProperty(process, "platform", { ...savedPlatform, value: "darwin" });
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", savedPlatform);
		for (const name of GRANT_ENV) {
			if (savedGrantEnv[name] === undefined) delete process.env[name];
			else process.env[name] = savedGrantEnv[name];
		}
	});

	async function lead(options: Parameters<typeof setup>[0] = {}) {
		installFakeNono();
		const s = setup(options);
		s.fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }, subagentsTool];
		await s.start();
		const ctx = (over: Record<string, unknown> = {}) => ({ ...s.toolCtx, mode: "tui", getSystemPrompt: () => "You are pi.", ...over });
		const grant = (params: { path: string; reason?: string; access?: "read" | "write" }, over: Record<string, unknown> = {}) =>
			s.fake.tools.get("sandbox_grant")!.execute("g1", { reason: "needed by the task", ...params }, undefined, undefined, ctx(over));
		return { ...s, ctx, grant };
	}

	it("is registered once, by sandbox-bash.ts only, and says lead-only, bash-only, read by default", async () => {
		const s = await lead();
		const tool = s.fake.tools.get("sandbox_grant") as any;
		expect(tool.description).toMatch(/Lead only/);
		expect(tool.description).toMatch(/bash-only/i);
		expect(tool.description).toMatch(/read by default/i);
		expect(tool.description).toMatch(/write/);
		expect(tool.description).not.toMatch(/Read-only, bash-only/);
		// Measured on Ionos: Landlock read has no exec; a write grant (allow) can run files.
		expect(tool.description).toMatch(/Linux: a read grant cannot run files there; a write grant can/);
		expect(tool.description).toMatch(/\(write\) a \.git, \.pi or \.claude/);
		expect(tool.parameters.properties.access).toBeDefined();
		expect(tool.executionMode).toBe("sequential");
		for (const file of fs.readdirSync(path.resolve(import.meta.dirname, "../.pi/extensions")).filter((f) => f.endsWith(".ts"))) {
			const source = fs.readFileSync(path.resolve(import.meta.dirname, "../.pi/extensions", file), "utf8");
			expect(/name: "sandbox_grant"/.test(source), file).toBe(file === "sandbox-bash.ts");
		}
	});

	it("AC1: a lead grants a folder: profile read, notice, session entry, footer count, /sandbox line", async () => {
		const s = await lead();
		const result = await s.grant({ path: target, reason: "cache lives here" });
		expect(s.text(result)).toBe(`granted read ${target}`);
		expect(s.profile().filesystem.read).toContain(target);
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringContaining(target), "warning");
		expect(s.fake.entries.at(-1)).toMatchObject({ customType: "sandbox-grant", data: { path: target, reason: "cache lives here" } });
		expect(s.lastStatus()).toBe("sandbox: nono +1 grants");
		expect(await s.sandboxReport()).toContain(`Lead grants:\n  read ${target} — cache lives here`);
	});

	it("AC1: a file goes to read_file, and a second call for the same path says already granted", async () => {
		const s = await lead();
		const file = path.join(target, "f.txt");
		fs.writeFileSync(file, "x");
		expect(s.text(await s.grant({ path: file }))).toBe(`granted read ${file}`);
		expect(s.profile().filesystem.read_file).toContain(file);
		expect(s.text(await s.grant({ path: file }))).toBe(`already granted ${file}`);
		expect(s.profile().filesystem.read_file.filter((p: string) => p === file)).toHaveLength(1);
		expect(s.fake.entries.filter((e: any) => e.customType === "sandbox-grant")).toHaveLength(1);
	});

	const isProbe = (command: string, args: string[]) => command === "/bin/bash" && args.join(" ").includes(".probe");

	it("AC2: grants end with the session: shutdown removes the profile that holds them", async () => {
		const s = await lead();
		await s.grant({ path: target });
		expect(s.profileFiles()).toHaveLength(1);
		await s.shutdown();
		expect(s.profileFiles()).toHaveLength(0);
	});

	it("probes each change on its own file, so parallel probes never test each other's profile", async () => {
		const s = await lead();
		const original = s.fake.exec;
		const probes: string[] = [];
		s.fake.exec = vi.fn(async (command: string, args: string[], opts: unknown) => {
			if (isProbe(command, args)) probes.push(args.join(" ").match(/--profile '?([^' ]+\.probe[^' ]*)/)?.[1] ?? "");
			return original(command, args, opts);
		});
		const other = fs.realpathSync(fs.mkdirSync(path.join(scratch, "data", "other"), { recursive: true }) as string);
		await s.grant({ path: target });
		await s.grant({ path: other });
		expect(probes).toHaveLength(2);
		expect(probes[0]).not.toBe("");
		expect(new Set(probes).size).toBe(2);
		expect(probes).not.toContain(`${s.profileFiles()[0]}.probe`);
	});

	it("AC2: a grant survives later bash commands, and is gone after the next session start", async () => {
		const s = await lead({ flags: { "no-sandbox-runner": true } });
		await s.grant({ path: target });
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
		expect(s.profile().filesystem.read).toContain(target);
		await s.start();
		expect(s.profile().filesystem.read ?? []).not.toContain(target);
		expect(await s.sandboxReport()).toContain("Lead grants: none");
	});

	it.each([
		["no UI", { hasUI: false }, {}, /NEEDS_LEAD: no interactive UI/],
		["WB_WORKER=1", {}, { WB_WORKER: "1" }, /NEEDS_LEAD: worker session/],
		["CMUX_PI_HOOKS_DISABLED=1", {}, { CMUX_PI_HOOKS_DISABLED: "1" }, /NEEDS_LEAD: cmux worker/],
		["the subagent tag", { getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` }, {}, /NEEDS_LEAD: subagent session/],
		["rpc mode", { mode: "rpc" }, {}, /NEEDS_LEAD: neither a Pi TUI/],
	])("AC3: refuses with NEEDS_LEAD and leaves the profile alone: %s", async (_name, ctxOver, env, pattern) => {
		const s = await lead();
		const before = fs.readFileSync(s.profileFiles()[0], "utf8");
		Object.assign(process.env, env);
		await expect(s.grant({ path: target }, ctxOver as any)).rejects.toThrow(pattern as RegExp);
		expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
	});

	it("AC3: a session without a pi-subagents Agent tool is refused", async () => {
		const s = await lead();
		s.fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }, { name: "Agent", sourceInfo: { path: "<sdk:Agent>", source: "sdk" } }];
		await expect(s.grant({ path: target })).rejects.toThrow(/NEEDS_LEAD: no Agent tool from the pi-subagents extension/);
	});

	it("AC4: refuses with the rule named: relative, protected, home", async () => {
		const s = await lead();
		const before = fs.readFileSync(s.profileFiles()[0], "utf8");
		await expect(s.grant({ path: "data/tool" })).rejects.toThrow(/^refused: the path must be absolute/);
		await expect(s.grant({ path: path.join(fakeHome, ".ssh") })).rejects.toThrow(/^refused: protected path/);
		await expect(s.grant({ path: fakeHome })).rejects.toThrow(/^refused: the home folder/);
		expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
	});

	it("AC5: drops a grant whose real path changed before the next bash command, with a warning", async () => {
		const s = await lead();
		await s.grant({ path: target });
		const other = fs.mkdtempSync(path.join(scratch, "other-"));
		fs.rmSync(target, { recursive: true });
		fs.symlinkSync(other, target);
		s.ui.notify.mockClear();
		await s.run("echo hi");
		expect(s.profile().filesystem.read ?? []).not.toContain(target);
		expect(s.ui.notify).toHaveBeenCalledWith(expect.stringContaining(target), "warning");
		expect(s.lastStatus()).toBe("sandbox: nono");
	});

	it("probes again when another command changed the profile during the grant's probe", async () => {
		const s = await lead();
		// Grant A is a plain folder that is later replaced by a link, as in the drop test above.
		const granted = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "granted-")));
		await s.grant({ path: granted });
		const other = fs.mkdtempSync(path.join(scratch, "other-"));
		const elsewhere = fs.mkdtempSync(path.join(scratch, "elsewhere-"));
		const original = s.fake.exec;
		let probes = 0;
		s.fake.exec = vi.fn(async (command: string, args: string[], opts: unknown) => {
			if (isProbe(command, args) && ++probes === 1) {
				// A human `!cmd` runs while the grant is probed; its refresh drops the grant whose link moved.
				fs.rmSync(granted, { recursive: true });
				fs.symlinkSync(elsewhere, granted);
				await s.run("echo parallel");
			}
			return original(command, args, opts);
		});
		expect(s.text(await s.grant({ path: other }))).toBe(`granted read ${other}`);
		expect(probes).toBe(2);
		expect(s.profile().filesystem.read).toContain(other);
		expect(s.profile().filesystem.read ?? []).not.toContain(granted);
	});

	it("AC7: a probe failure refuses the grant, keeps the live profile and leaves no probe file", async () => {
		const s = await lead({ flags: { "no-sandbox-runner": true } });
		const before = fs.readFileSync(s.profileFiles()[0], "utf8");
		s.fake.exec = vi.fn(async () => ({ stdout: "", stderr: "bad profile", code: 7, killed: false }));
		await expect(s.grant({ path: target })).rejects.toThrow("refused: nono rejected the profile (exit 7)");
		expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
		expect(fs.readdirSync(path.join(scratch, "agent", "sandbox-run")).filter((f) => f.endsWith(".probe"))).toEqual([]);
		expect(s.text(await s.run("echo hi"))).toContain("NONO-WRAPPED");
	});

	it("AC7: the probe runs on a profile that already holds the new grant", async () => {
		const s = await lead();
		let probed = "";
		s.fake.exec = vi.fn(async (_cmd: string, args: string[]) => {
			const file = /--profile (\S+\.probe)/.exec(args.join(" "))?.[1]?.replace(/'/g, "");
			if (file) probed = fs.readFileSync(file, "utf8");
			return { stdout: "", stderr: "", code: 0, killed: false };
		});
		await s.grant({ path: target });
		expect(JSON.parse(probed).filesystem.read).toContain(target);
	});

	describe("write access (macOS)", () => {
		let checkout: string;
		beforeEach(() => {
			checkout = path.join(fakeHome, "Projects", "repo");
			fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
			checkout = fs.realpathSync(checkout);
		});

		it("AC1: a lead grants write on a checkout: allow entry, one deny rule, notice, entry, footer and /sandbox say write", async () => {
			const s = await lead();
			const result = await s.grant({ path: checkout, access: "write", reason: "tests write here" });
			expect(s.text(result)).toBe(`granted write ${checkout}`);
			expect(s.profile().filesystem.allow).toContain(checkout);
			expect(s.profile().filesystem.read ?? []).not.toContain(checkout);
			expect(s.profile().unsafe_macos_seatbelt_rules.filter((r: string) => r === grantWriteDenyRule(checkout))).toHaveLength(1);
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`write.*${checkout}`)), "warning");
			expect(s.fake.entries.at(-1)).toMatchObject({ customType: "sandbox-grant", data: { path: checkout, access: "write", reason: "tests write here" } });
			expect(s.lastStatus()).toBe("sandbox: nono +1 grants (1 write)");
			expect(await s.sandboxReport()).toContain(`Lead grants:\n  write ${checkout} \u2014 tests write here`);
		});

		it("AC2: a refused write leaves the profile unchanged", async () => {
			const s = await lead();
			const before = fs.readFileSync(s.profileFiles()[0], "utf8");
			await expect(s.grant({ path: target, access: "write" })).rejects.toThrow(/^refused: outside the write roots/);
			await expect(s.grant({ path: path.join(fakeHome, "Projects"), access: "write" })).rejects.toThrow(/^refused: .*write root itself/);
			await expect(s.grant({ path: path.join(checkout, ".git"), access: "write" })).rejects.toThrow(/^refused: .*\.git/);
			expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
		});

		it("AC3: a write request replaces a read grant on the same path; a read request on it answers already granted write", async () => {
			const s = await lead();
			expect(s.text(await s.grant({ path: checkout }))).toBe(`granted read ${checkout}`);
			expect(s.profile().filesystem.read).toContain(checkout);
			expect(s.text(await s.grant({ path: checkout, access: "write" }))).toBe(`granted write ${checkout}`);
			expect(s.profile().filesystem.read ?? []).not.toContain(checkout);
			expect(s.profile().filesystem.allow).toContain(checkout);
			expect(s.lastStatus()).toBe("sandbox: nono +1 grants (1 write)");
			expect(s.text(await s.grant({ path: checkout }))).toBe(`already granted write ${checkout}`);
			expect(s.text(await s.grant({ path: checkout, access: "write" }))).toBe(`already granted write ${checkout}`);
			expect(s.profile().filesystem.allow.filter((p: string) => p === checkout)).toHaveLength(1);
		});

		it("a refused grant leaves the session active", async () => {
			// A write grant near Seatbelt's rule limit is refused by the profile backstop; the running sandbox stays as it was.
			const base = path.join(fakeHome, "Projects");
			const dir = path.join(base, "a".repeat(270 - base.length - 1));
			fs.mkdirSync(dir, { recursive: true });
			// A write grant names a folder inside a git checkout, so the long folder gets one.
			fs.mkdirSync(path.join(dir, ".git"));
			const long = fs.realpathSync(dir);
			expect(long.length).toBe(270);
			const s = await lead({ flags: { "no-sandbox-runner": true } });
			const before = fs.readFileSync(s.profileFiles()[0], "utf8");
			await expect(s.grant({ path: long, access: "write", reason: "tests write here" })).rejects.toThrow(
				/refused: nono probe could not run \(a Seatbelt rule is \d+ chars; macOS accepts at most 1023\./,
			);
			expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
			expect(s.lastStatus()).toBe("sandbox: nono");
			expect(s.text(await s.run("echo ok"))).toContain("ok");
		});

		it("AC8: a worker session gets NEEDS_LEAD for write too", async () => {
			const s = await lead();
			process.env.WB_WORKER = "1";
			try {
				await expect(s.grant({ path: checkout, access: "write" })).rejects.toThrow(/NEEDS_LEAD: worker session/);
			} finally {
				delete process.env.WB_WORKER;
			}
		});

		it("rejects an access value other than read or write", async () => {
			const s = await lead();
			const tool = s.fake.tools.get("sandbox_grant") as any;
			expect(JSON.stringify(tool.parameters)).toMatch(/"read"/);
			expect(JSON.stringify(tool.parameters)).toMatch(/"write"/);
		});

	});

	describe("no owner prompt, and Linux", () => {
		const onLinux = () => Object.defineProperty(process, "platform", { ...savedPlatform, value: "linux" });
		let app: string;
		beforeEach(() => {
			app = path.join(fakeHome, "server", "app");
			fs.mkdirSync(app, { recursive: true });
			app = fs.realpathSync(app);
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it("AC8: a lead grants itself on macOS, read and write, with no prompt", async () => {
			const checkout = path.join(fakeHome, "Projects", "repo");
			fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
			const s = await lead();
			expect(s.text(await s.grant({ path: target }))).toBe(`granted read ${target}`);
			const real = fs.realpathSync(checkout);
			expect(s.text(await s.grant({ path: checkout, access: "write" }))).toBe(`granted write ${real}`);
			expect(s.ui.select).not.toHaveBeenCalled();
		});

		it("AC8: the grant path holds no owner prompt", () => {
			const source = fs.readFileSync(extensionPath, "utf8");
			// Owner-prompt mechanisms never appear; the only ui.select is the --no-sandbox
			// startup question in start(), not a prompt on the grant path.
			expect(source).not.toMatch(/NEEDS_OWNER|isBotSession/);
			expect(source).not.toMatch(/ui\.select\((?!UNGUARDED_QUESTION)/);
		});

		it("AC4: a lead grants read inside ~/server on Linux with no prompt", async () => {
			const s = await lead();
			onLinux();
			expect(s.text(await s.grant({ path: app }))).toBe(`granted read ${app}`);
			expect(s.profile().filesystem.read).toContain(app);
			const other = fs.realpathSync(fs.mkdirSync(path.join(fakeHome, "server", "other"), { recursive: true }) as string);
			expect(s.text(await s.grant({ path: other }))).toBe(`granted read ${other}`);
			expect(s.ui.select).not.toHaveBeenCalled();
			expect(s.fake.entries.at(-1).data.expiresAt).toBeUndefined();
		});

		it("AC4: a Linux write grant says it ends after 60 minutes, and the entry and /sandbox line carry the end", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.UTC(2026, 0, 1, 12));
			const s = await lead();
			onLinux();
			const result = await s.grant({ path: app, access: "write", reason: "deploy script" });
			expect(s.text(result)).toBe(`granted write ${app} (ends after 60 minutes)`);
			expect(s.profile().filesystem.allow).toContain(app);
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringContaining("60 minutes"), "warning");
			expect(s.fake.entries.at(-1)).toMatchObject({ data: { access: "write", expiresAt: Date.UTC(2026, 0, 1, 13) } });
			expect(await s.sandboxReport()).toContain(`write ${app} — deploy script (ends 2026-01-01T13:00:00.000Z)`);
		});

		it("AC5: a Linux grant outside ~/server is refused without a prompt", async () => {
			const s = await lead();
			onLinux();
			const before = fs.readFileSync(s.profileFiles()[0], "utf8");
			await expect(s.grant({ path: target })).rejects.toThrow(/^refused: outside .*server/);
			await expect(s.grant({ path: "/etc", access: "write" })).rejects.toThrow(/^refused: /);
			await expect(s.grant({ path: path.join(fakeHome, "server") })).rejects.toThrow(/^refused: .*itself/);
			expect(s.ui.select).not.toHaveBeenCalled();
			expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(before);
		});

		it("AC6: a plain dotenv refuses any grant, a .git entry refuses write only", async () => {
			const s = await lead();
			onLinux();
			fs.writeFileSync(path.join(app, ".env.local"), "S=1");
			await expect(s.grant({ path: app })).rejects.toThrow(/^refused: .*dotenv/);
			await expect(s.grant({ path: app, access: "write" })).rejects.toThrow(/^refused: .*dotenv/);
			fs.rmSync(path.join(app, ".env.local"));
			fs.writeFileSync(path.join(app, ".env.example"), "S=");
			fs.mkdirSync(path.join(app, "sub", ".git"), { recursive: true });
			await expect(s.grant({ path: app, access: "write" })).rejects.toThrow(/^refused: .*\.git/);
			expect(s.text(await s.grant({ path: app }))).toBe(`granted read ${app}`);
		});

		it("AC7: a plain dotenv that appears later drops the grant before the next command, with a warning", async () => {
			const s = await lead();
			onLinux();
			await s.grant({ path: app });
			fs.writeFileSync(path.join(app, ".env"), "S=1");
			s.ui.notify.mockClear();
			await s.run("echo hi");
			expect(s.profile().filesystem.read ?? []).not.toContain(app);
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/dotenv/), "warning");
			expect(s.lastStatus()).toBe("sandbox: nono");
		});

		it("AC7: a .git entry drops a write grant and keeps a read grant", async () => {
			const s = await lead();
			onLinux();
			const other = fs.realpathSync(fs.mkdirSync(path.join(fakeHome, "server", "other"), { recursive: true }) as string);
			await s.grant({ path: app, access: "write" });
			await s.grant({ path: other });
			fs.mkdirSync(path.join(app, ".git"));
			fs.mkdirSync(path.join(other, ".git"));
			await s.run("echo hi");
			expect(s.profile().filesystem.allow ?? []).not.toContain(app);
			expect(s.profile().filesystem.read).toContain(other);
		});

		it("AC7: a Linux write grant ends after 60 minutes; a read grant does not", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.UTC(2026, 0, 1, 12));
			const s = await lead();
			onLinux();
			const other = fs.realpathSync(fs.mkdirSync(path.join(fakeHome, "server", "other"), { recursive: true }) as string);
			await s.grant({ path: app, access: "write" });
			await s.grant({ path: other });
			vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 59));
			await s.run("echo hi");
			expect(s.profile().filesystem.allow).toContain(app);
			vi.setSystemTime(Date.UTC(2026, 0, 1, 13, 1));
			s.ui.notify.mockClear();
			await s.run("echo hi");
			expect(s.profile().filesystem.allow ?? []).not.toContain(app);
			expect(s.profile().filesystem.read).toContain(other);
			expect(s.ui.notify).toHaveBeenCalledWith(expect.stringContaining("60 minutes"), "warning");
		});
	});

	it("answers NEEDS_HUMAN while the sandbox is off or blocked", async () => {
		// A human session that confirmed the startup question: the sandbox is off; grant must then report NEEDS_HUMAN.
		const s = await lead({ flags: { "no-sandbox": true }, mode: "tui", getSystemPrompt: () => "You are pi.", selectAnswer: UNGUARDED_YES });
		await expect(s.grant({ path: target })).rejects.toThrow(/^NEEDS_HUMAN: the sandbox is not active/);
	});
});

describe("bash through the persistent sandbox runner", () => {
	const FALLBACK_NOTICE = "sandbox runner failed; per-call sandbox";
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };
	const savedLogEnv = process.env.FAKE_NONO_LOG;
	let nonoLog: string;
	let leftovers: number[];

	// Stands in for nono like installFakeNono, but records one line per invocation
	// (its pid plus every argument, newlines escaped) so starts and wrapped commands
	// can be counted, and can be told to fail runner starts only.
	function installLoggingFakeNono(options: { failRunnerStarts?: boolean; slowRunnerStarts?: boolean; hangRunnerStarts?: boolean; markerDir?: string } = {}): void {
		const nono = path.join(binDir, "nono");
		// Like a real nono: the runner runs as a child, and only its normal exit lets nono remove
		// its runtime folder (one marker entry per nono process). The sleep models its cleanup time.
		const marker = options.markerDir
			? [
					'case "$*" in *--input-type=module*)',
					`mkdir -p "${options.markerDir}/$$"`,
					"shift 6",
					'"$@" <&0 &',
					"child=$!",
					'wait "$child"',
					"code=$?",
					"sleep 0.5",
					`rm -rf "${options.markerDir}/$$"`,
					'exit "$code";;',
					"esac",
				].join("\n")
			: "";
		const fail = options.failRunnerStarts ? 'case "$*" in *--input-type=module*) exit 70;; esac' : "";
		const slow = options.slowRunnerStarts ? 'case "$*" in *--input-type=module*) sleep 1.5;; esac' : "";
		// A runner that never reports ready and ignores a closed stdin: only a signal ends it.
		const hang = options.hangRunnerStarts ? 'case "$*" in *--input-type=module*) exec sleep 60;; esac' : "";
		const lines = [
			"#!/bin/bash",
			'if [ -n "$FAKE_NONO_LOG" ]; then { printf \'%s \' $$; for arg in "$@"; do printf \'<%s>\' "${arg//$\'\\n\'/\\n}"; done; printf \'\\n\'; } >> "$FAKE_NONO_LOG"; fi',
			fail,
			slow,
			hang,
			marker,
			'echo "NONO-WRAPPED profile=$4 runtime=$SANDBOX_RUNTIME"',
			"shift 6",
			'exec "$@"',
		].filter(Boolean);
		fs.writeFileSync(nono, `${lines.join("\n")}\n`, { mode: 0o755 });
	}

	const logLines = () => (fs.existsSync(nonoLog) ? fs.readFileSync(nonoLog, "utf8").split("\n").filter(Boolean) : []);
	const runnerStarts = () => logLines().filter((line) => line.includes("<--input-type=module>"));
	const perCalls = () => logLines().filter((line) => line.includes("</bin/bash><-c>"));
	const pidFromLine = (line: string) => Number.parseInt(line.slice(0, line.indexOf("<")), 10);
	const lastRunnerPid = () => pidFromLine(runnerStarts().at(-1)!);

	const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

	async function readPidFile(file: string): Promise<number> {
		const deadline = Date.now() + 5_000;
		for (;;) {
			try {
				const pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
				if (pid > 0) return pid;
			} catch {
				// The command has not written it yet.
			}
			if (Date.now() > deadline) throw new Error(`pid file never appeared: ${file}`);
			await pause(50);
		}
	}

	function pidAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	async function expectGone(pid: number, withinMs: number): Promise<void> {
		const deadline = Date.now() + withinMs;
		while (pidAlive(pid)) {
			if (Date.now() > deadline) throw new Error(`process ${pid} still alive after ${withinMs} ms`);
			await pause(50);
		}
	}

	const ended = (attempt: Promise<unknown>, ms: number) =>
		Promise.race([
			attempt.then(
				() => "resolved",
				(error: Error) => `rejected: ${error.message}`,
			),
			pause(ms).then(() => "still running"),
		]);

	beforeEach(() => {
		nonoLog = path.join(scratch, "nono.log");
		leftovers = [];
		delete process.env.FAKE_NONO_LOG;
	});

	afterEach(() => {
		if (savedLogEnv === undefined) delete process.env.FAKE_NONO_LOG;
		else process.env.FAKE_NONO_LOG = savedLogEnv;
		for (const pid of leftovers) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
	});

	it("runs ten commands through one long-lived sandbox process", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			for (let i = 0; i < 10; i++) {
				const result = await s.run(`echo out-${i}`);
				expect(s.text(result)).toContain(`out-${i}`);
			}
			expect(runnerStarts()).toHaveLength(1);
			expect(perCalls()).toHaveLength(0);
		});
	}, 30_000);

	it("falls back to per-call sandboxing after a failed start and its one retry, and stays there", async () => {
		installLoggingFakeNono({ failRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const first = await s.run("echo fallback-one");
			expect(s.text(first)).toContain("NONO-WRAPPED");
			expect(s.text(first)).toContain("fallback-one");
			const second = await s.run("echo fallback-two");
			expect(s.text(second)).toContain("fallback-two");
			const statuses = s.ui.setStatus.mock.calls.filter((call: unknown[]) => call[0] === "sandbox").map((call: unknown[]) => String(call[1]));
			expect(statuses.some((line) => line.includes(FALLBACK_NOTICE))).toBe(true);
			const notices = s.ui.notify.mock.calls.filter((call: unknown[]) => String(call[0]).includes(FALLBACK_NOTICE));
			expect(notices).toHaveLength(1);
			// The failed start plus its retry, then every command through the per-call path.
			expect(runnerStarts()).toHaveLength(2);
			expect(perCalls()).toHaveLength(2);
		});
	}, 20_000);

	it("restarts the sandbox runner once per death between commands", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo first"))).toContain("first");
			expect(runnerStarts()).toHaveLength(1);
			process.kill(lastRunnerPid(), "SIGKILL");
			await pause(150);
			expect(s.text(await s.run("echo second"))).toContain("second");
			expect(runnerStarts()).toHaveLength(2);
			process.kill(lastRunnerPid(), "SIGKILL");
			await pause(150);
			expect(s.text(await s.run("echo third"))).toContain("third");
			expect(runnerStarts()).toHaveLength(3);
		});
	}, 20_000);

	it("stops the runner and its running commands at session shutdown", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const pidFile = path.join(scratch, "cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 30`);
			// Mark the rejection handled now; the test inspects it later.
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const runnerPid = lastRunnerPid();
			await s.shutdown();
			await expectGone(cmdPid, 2_000);
			await expectGone(runnerPid, 2_000);
			await running.catch(() => {
				// The shutdown ends it.
			});
		});
	}, 15_000);

	it("lets nono clean up its runtime folder when the session shuts down", async () => {
		const markers = path.join(scratch, "nono-markers");
		fs.mkdirSync(markers);
		installLoggingFakeNono({ markerDir: markers });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo up"))).toContain("up");
			expect(fs.readdirSync(markers)).toHaveLength(1);
			await s.shutdown();
			// Shutdown waits for the graceful stop, so nono has already cleaned up.
			expect(fs.readdirSync(markers)).toEqual([]);
		});
	}, 20_000);

	it("keeps the per-call wrapped command when the platform is Linux", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("linux", async () => {
			await s.start();
			expect(s.text(await s.run("echo linux-per-call"))).toContain("linux-per-call");
			expect(s.fake.registerFlag.mock.calls.some((call: unknown[]) => call[0] === "no-sandbox-runner")).toBe(true);
			expect(perCalls()).toHaveLength(1);
			expect(runnerStarts()).toHaveLength(0);
			const line = perCalls()[0];
			const profile = s.profileFiles()[0];
			expect(line.slice(line.indexOf("<"))).toBe(`<-s><run><--profile><${profile}><--allow-cwd><--></bin/bash><-c><echo linux-per-call>`);
		});
	}, 15_000);

	it("keeps the per-call wrapped command when the no-sandbox-runner flag is set", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup({ flags: { "no-sandbox-runner": true } });
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo flag-per-call"))).toContain("flag-per-call");
			expect(s.fake.registerFlag.mock.calls.some((call: unknown[]) => call[0] === "no-sandbox-runner")).toBe(true);
			expect(perCalls()).toHaveLength(1);
			expect(runnerStarts()).toHaveLength(0);
			const line = perCalls()[0];
			const profile = s.profileFiles()[0];
			expect(line.slice(line.indexOf("<"))).toBe(`<-s><run><--profile><${profile}><--allow-cwd><--></bin/bash><-c><echo flag-per-call>`);
		});
	}, 15_000);

	it("starts no sandbox runner when the session has no project access", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup({ cwd: os.homedir() });
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo no-access"))).toContain("no-access");
			expect(runnerStarts()).toHaveLength(0);
			expect(perCalls()).toHaveLength(1);
			expect(s.lastStatus()).toBe("sandbox: nono, no project access");
			expect(s.ui.notify.mock.calls.some((call: unknown[]) => String(call[0]).includes(FALLBACK_NOTICE))).toBe(false);
		});
	}, 15_000);

	it("refuses git_worktree while a runner command is running", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const pidFile = path.join(scratch, "worktree-cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 1.5`);
			leftovers.push(await readPidFile(pidFile));
			expect(runnerStarts()).toHaveLength(1);
			await expect(
				s.fake.tools.get("git_worktree")!.execute("w", { action: "add", path: "x" }, undefined, undefined, s.toolCtx),
			).rejects.toThrow(/a sandboxed bash command is running/);
			await running;
		});
	}, 15_000);

	it("serves every session with one process exit handler that stops all live groups", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const beforeImport = process.listeners("exit");
		vi.resetModules();
		const mod = await import("../.pi/extensions/sandbox-bash.ts");
		const mkSession = () => {
			const fake = createFakePi();
			fake.exec = vi.fn(async (command: string, args: string[]) =>
				command === "git"
					? { stdout: "", stderr: "", code: 128, killed: false }
					: args.includes("--version")
						? { stdout: "nono 0.82.0\n", stderr: "", code: 0, killed: false }
						: { stdout: "", stderr: "probe output", code: 0, killed: false },
			);
			fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }];
			mod.default(asExtensionAPI(fake));
			const ui = createFakeUi();
			const sessionCtx = { cwd: projectDir, hasUI: true, ui };
			const toolCtx = { cwd: projectDir, hasUI: true, ui, sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined } };
			return { fake, ui, sessionCtx, toolCtx };
		};
		const first = mkSession();
		const _secondSession = mkSession();
		const afterImport = process.listeners("exit");
		// One handler for the whole module, however many sessions load it.
		const moduleHandlers = afterImport.filter((listener) => !beforeImport.includes(listener));
		expect(moduleHandlers).toHaveLength(1);
		expect(process.listeners("exit").filter((listener) => !afterImport.includes(listener))).toHaveLength(0);

		await withPlatform("darwin", async () => {
			await Promise.all((first.fake.handlers.get("session_start") ?? []).map((handler: (event: unknown, ctx: unknown) => unknown) => handler({}, first.sessionCtx)));
			const pidFile = path.join(scratch, "exit-cmd.pid");
			const running = first.fake.tools.get("bash")!.execute("c1", { command: `echo $$ > ${pidFile}; sleep 30` }, undefined, undefined, first.toolCtx);
			// Mark the rejection handled now; the test inspects it later.
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const runnerPid = lastRunnerPid();
			(moduleHandlers[0] as () => void).call(process);
			await expectGone(cmdPid, 2_000);
			await expectGone(runnerPid, 2_000);
			await running.catch(() => {
				// The exit handler ends it.
			});
		});
	}, 25_000);

	// A fresh copy of the module with its own exit handler and its own sessions.
	async function freshModuleSession() {
		const beforeImport = process.listeners("exit");
		vi.resetModules();
		const mod = await import("../.pi/extensions/sandbox-bash.ts");
		const fake = createFakePi();
		fake.exec = vi.fn(async (command: string, args: string[]) =>
			command === "git"
				? { stdout: "", stderr: "", code: 128, killed: false }
				: args.includes("--version")
					? { stdout: "nono 0.82.0\n", stderr: "", code: 0, killed: false }
					: { stdout: "", stderr: "probe output", code: 0, killed: false },
		);
		fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }];
		mod.default(asExtensionAPI(fake));
		const ui = createFakeUi();
		const sessionCtx = { cwd: projectDir, hasUI: true, ui };
		const toolCtx = { cwd: projectDir, hasUI: true, ui, sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined } };
		const exitHandler = process.listeners("exit").filter((listener) => !beforeImport.includes(listener))[0] as () => void;
		const fire = (name: string) => Promise.all((fake.handlers.get(name) ?? []).map((handler: (event: unknown, ctx: unknown) => unknown) => handler({}, sessionCtx)));
		const run = (command: string, signal?: AbortSignal) => fake.tools.get("bash")!.execute("c1", { command }, signal, undefined, toolCtx);
		return { ui, exitHandler, start: () => fire("session_start"), shutdown: () => fire("session_shutdown"), run };
	}

	async function waitForRunnerStart(): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (runnerStarts().length === 0) {
			if (Date.now() > deadline) throw new Error("the runner never started");
			await pause(20);
		}
	}

	const allRunnerPids = () => runnerStarts().map(pidFromLine);

	it("kills a runner that ignores a closed stdin from the process exit handler itself, not from a timer", async () => {
		installLoggingFakeNono({ hangRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = await freshModuleSession();
		await withPlatform("darwin", async () => {
			try {
				await s.start();
				const running = s.run("echo never-needed");
				running.catch(() => undefined);
				await waitForRunnerStart();
				const runnerPid = lastRunnerPid();
				s.exitHandler();
				// Timers never fire inside a real exit handler, and the old delayed kill fires at 100 ms.
				await pause(60);
				expect(pidAlive(runnerPid)).toBe(false);
			} finally {
				leftovers.push(...allRunnerPids());
				await s.shutdown();
			}
		});
	}, 20_000);

	it("kills a runner at process exit even when it was stopped within the last 100 ms", async () => {
		installLoggingFakeNono({ hangRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = await freshModuleSession();
		await withPlatform("darwin", async () => {
			try {
				await s.start();
				const running = s.run("echo never-needed");
				running.catch(() => undefined);
				await waitForRunnerStart();
				const runnerPid = lastRunnerPid();
				await s.shutdown();
				s.exitHandler();
				await pause(60);
				expect(pidAlive(runnerPid)).toBe(false);
			} finally {
				leftovers.push(...allRunnerPids());
			}
		});
	}, 20_000);

	it("falls back to the per-call sandbox when starting the runner throws synchronously", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const realRead = fs.readFileSync;
		const s = await freshModuleSession();
		const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
			if (String(file).includes("sandbox-runner-child.mjs")) throw new Error("EIO: cannot read the runner child");
			return (realRead as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync);
		try {
			await withPlatform("darwin", async () => {
				await s.start();
				const result = await ended(s.run("echo sync-throw"), 5_000);
				expect(result).toBe("resolved");
				expect(perCalls()).toHaveLength(1);
				const notices = s.ui.notify.mock.calls.filter((call: unknown[]) => String(call[0]).includes(FALLBACK_NOTICE));
				expect(notices).toHaveLength(1);
			});
		} finally {
			spy.mockRestore();
			await s.shutdown();
		}
	}, 20_000);

	it("rejects an aborted command within a second while the runner is still starting", async () => {
		installLoggingFakeNono({ slowRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const controller = new AbortController();
			const running = s.fake.tools.get("bash")!.execute("c1", { command: "echo never-needed" }, controller.signal, undefined, s.toolCtx);
			running.catch(() => undefined);
			await waitForRunnerStart();
			leftovers.push(lastRunnerPid());
			controller.abort();
			expect(await ended(running, 1_000)).toMatch(/^rejected: .*abort/i);
			await s.shutdown();
		});
	}, 20_000);

	it("restarts the sandbox process when the live profile is rewritten, ending running commands with the rule-change message", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const top = path.join(projectDir, "repo");
		fs.mkdirSync(path.join(top, ".git", "hooks"), { recursive: true });
		const gitStdout = `${top}/.git\n${top}/.git\n${top}\n`;
		const s = setup({ cwd: top, git: { stdout: gitStdout, code: 0 } });
		await withPlatform("darwin", async () => {
			await s.start();
			const pidFile = path.join(scratch, "old-cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 8`);
			// Mark the rejection handled now; the test inspects it later.
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const oldRunnerPid = lastRunnerPid();

			// A new worktree pointer file makes the next command rewrite the live profile.
			const wt = path.join(scratch, "wt1");
			fs.mkdirSync(wt);
			fs.mkdirSync(path.join(top, ".git", "worktrees", "wt1"), { recursive: true });
			fs.writeFileSync(path.join(top, ".git", "worktrees", "wt1", "gitdir"), `${wt}/.git\n`);

			expect(s.text(await s.run("echo after-rewrite"))).toContain("after-rewrite");
			expect(runnerStarts()).toHaveLength(2);
			expect(await ended(running, 3_000)).toMatch(/sandbox rules changed; command stopped, run it again/);
			await expectGone(cmdPid, 2_000);
			await expectGone(oldRunnerPid, 2_000);
		});
	}, 20_000);

	it("starts a new sandbox process for a command in a different folder and ends the old runner's commands", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const firstCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "cwd-a-")));
		const secondCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "cwd-b-")));
		const s = setup({ cwd: firstCwd });
		await withPlatform("darwin", async () => {
			await s.start();
			const pidFile = path.join(scratch, "old-cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 8`);
			// Mark the rejection handled now; the test inspects it later.
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const oldRunnerPid = lastRunnerPid();

			s.toolCtx.cwd = secondCwd;
			expect(s.text(await s.run("echo other-folder"))).toContain("other-folder");
			expect(runnerStarts()).toHaveLength(2);
			expect(await ended(running, 3_000)).toMatch(/sandbox rules changed; command stopped, run it again/);
			await expectGone(cmdPid, 2_000);
			await expectGone(oldRunnerPid, 2_000);
		});
	}, 20_000);

	it("keeps one runner per session: a folder change in one session does not kill the other's commands", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const cwdA1 = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "sess-a1-")));
		const cwdA2 = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "sess-a2-")));
		const cwdB = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "sess-b-")));
		const a = setup({ cwd: cwdA1 });
		const b = setup({ cwd: cwdB });
		await withPlatform("darwin", async () => {
			await Promise.all([a.start(), b.start()]);
			const pidFile = path.join(scratch, "b-cmd.pid");
			const running = b.run(`echo $$ > ${pidFile}; sleep 3; echo b-done`);
			const bPid = await readPidFile(pidFile);
			leftovers.push(bPid);
			expect(a.text(await a.run("echo a-one"))).toContain("a-one");
			expect(runnerStarts()).toHaveLength(2);
			a.toolCtx.cwd = cwdA2;
			expect(a.text(await a.run("echo a-two"))).toContain("a-two");
			expect(runnerStarts()).toHaveLength(3);
			// Session B's command is untouched by session A's runner change.
			expect(pidAlive(bPid)).toBe(true);
			expect(b.text(await running)).toContain("b-done");
		});
	}, 20_000);

	// A lead session on darwin with a fake home: sandbox_grant works against it.
	async function withLeadSession(
		nonoOptions: { failRunnerStarts?: boolean; markerDir?: string },
		run: (s: ReturnType<typeof setup>, grant: (target: string) => Promise<any>) => Promise<void>,
	): Promise<void> {
		installLoggingFakeNono(nonoOptions);
		process.env.FAKE_NONO_LOG = nonoLog;
		const savedHome = process.env.HOME;
		const savedHooksDisabled = process.env.CMUX_PI_HOOKS_DISABLED;
		const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const fakeHome = path.join(scratch, "home");
		fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
		delete process.env.CMUX_PI_HOOKS_DISABLED;
		process.env.HOME = fakeHome;
		Object.defineProperty(process, "platform", { ...savedPlatform, value: "darwin" });
		try {
			const s = setup();
			s.fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }, subagentsTool];
			await s.start();
			const ctx = { ...s.toolCtx, mode: "tui", getSystemPrompt: () => "You are pi." };
			await run(s, (target) =>
				s.fake.tools.get("sandbox_grant")!.execute("g1", { path: target, reason: "needed by the task" }, undefined, undefined, ctx),
			);
		} finally {
			Object.defineProperty(process, "platform", savedPlatform);
			process.env.HOME = savedHome;
			if (savedHooksDisabled === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
			else process.env.CMUX_PI_HOOKS_DISABLED = savedHooksDisabled;
		}
	}

	const newGrantTarget = () => fs.realpathSync(fs.mkdtempSync(path.join(scratch, "grant-")));

	it("keeps the runner and its running command when a grant's probe fails, and writes no live profile", async () => {
		await withLeadSession({}, async (s, grant) => {
			const pidFile = path.join(scratch, "probe-cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 6; echo finished`);
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const runnerPid = lastRunnerPid();
			const liveBefore = fs.readFileSync(s.profileFiles()[0], "utf8");

			// From here on every probe fails.
			s.fake.exec = vi.fn(async () => ({ stdout: "", stderr: "probe output", code: 1, killed: false }));
			await expect(grant(newGrantTarget())).rejects.toThrow(/refused: nono rejected the profile/);

			expect(fs.readFileSync(s.profileFiles()[0], "utf8")).toBe(liveBefore);
			expect(pidAlive(runnerPid)).toBe(true);
			expect(pidAlive(cmdPid)).toBe(true);
			expect(await ended(running, 200)).toBe("still running");
			expect(runnerStarts()).toHaveLength(1);
		});
	}, 20_000);

	it("stops the runner at once after a grant is written, ending the running command with the rule-change message before any next command", async () => {
		await withLeadSession({}, async (s, grant) => {
			const pidFile = path.join(scratch, "grant-cmd.pid");
			const running = s.run(`echo $$ > ${pidFile}; sleep 8`);
			running.catch(() => undefined);
			const cmdPid = await readPidFile(pidFile);
			leftovers.push(cmdPid);
			expect(runnerStarts()).toHaveLength(1);
			const oldRunnerPid = lastRunnerPid();
			const target = newGrantTarget();

			expect(s.text(await grant(target))).toContain(`granted read ${target}`);

			// No command ran after the grant: the old rules must already be gone.
			expect(await ended(running, 3_000)).toMatch(/sandbox rules changed; command stopped, run it again/);
			await expectGone(cmdPid, 2_000);
			await expectGone(oldRunnerPid, 2_000);
			expect(runnerStarts()).toHaveLength(1);

			expect(s.text(await s.run("echo after-grant"))).toContain("after-grant");
			expect(runnerStarts()).toHaveLength(2);
		});
	}, 25_000);

	it("lets the retired runner's nono clean up its runtime folder after a grant", async () => {
		const markers = path.join(scratch, "nono-markers");
		fs.mkdirSync(markers);
		await withLeadSession({ markerDir: markers }, async (s, grant) => {
			expect(s.text(await s.run("echo before-grant"))).toContain("before-grant");
			expect(fs.readdirSync(markers)).toHaveLength(1);
			await grant(newGrantTarget());
			const deadline = Date.now() + 3_000;
			while (fs.readdirSync(markers).length > 0 && Date.now() < deadline) await pause(50);
			expect(fs.readdirSync(markers)).toEqual([]);
		});
	}, 25_000);

	it("keeps the runner-failed notice in the footer after a later status update", async () => {
		await withLeadSession({ failRunnerStarts: true }, async (s, grant) => {
			expect(s.text(await s.run("echo fell-back"))).toContain("fell-back");
			expect(s.lastStatus()).toContain(FALLBACK_NOTICE);
			await grant(newGrantTarget());
			const statuses = s.ui.setStatus.mock.calls.filter((call: unknown[]) => call[0] === "sandbox").map((call: unknown[]) => String(call[1]));
			expect(statuses.at(-1)).toContain("+1 grants");
			expect(statuses.at(-1)).toContain(FALLBACK_NOTICE);
		});
	}, 25_000);

	it("starts one runner when two commands arrive together before any runner is ready", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const [a, b] = await Promise.all([s.run("echo together-a"), s.run("echo together-b")]);
			expect(s.text(a)).toContain("together-a");
			expect(s.text(b)).toContain("together-b");
			// Two parallel starts can interleave their log lines, so count the marker, not the lines.
			const startMarkers = (fs.readFileSync(nonoLog, "utf8").match(/<--input-type=module>/g) ?? []).length;
			expect(startMarkers).toBe(1);
			expect(perCalls()).toHaveLength(0);
		});
	}, 20_000);

	it("stops a runner that is still starting when the session shuts down", async () => {
		installLoggingFakeNono({ slowRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const running = s.run("echo never-needed");
			running.catch(() => undefined);
			const deadline = Date.now() + 5_000;
			while (runnerStarts().length === 0) {
				if (Date.now() > deadline) throw new Error("the runner never started");
				await pause(20);
			}
			const runnerPid = lastRunnerPid();
			leftovers.push(runnerPid);
			await s.shutdown();
			await ended(running, 4_000);
			await expectGone(runnerPid, 2_000);
		});
	}, 20_000);

	it("does not stay alive as an orphan when a restart replaces a runner that is still starting", async () => {
		installLoggingFakeNono({ slowRunnerStarts: true });
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const running = s.run("echo first-session");
			running.catch(() => undefined);
			const deadline = Date.now() + 5_000;
			while (runnerStarts().length === 0) {
				if (Date.now() > deadline) throw new Error("the runner never started");
				await pause(20);
			}
			const firstRunnerPid = lastRunnerPid();
			leftovers.push(firstRunnerPid);
			await s.start();
			await ended(running, 4_000);
			await expectGone(firstRunnerPid, 2_000);
		});
	}, 25_000);

	it("routes user ! commands through the runner without extra sandbox starts", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo warm-up"))).toContain("warm-up");
			const result = (await s.userBash("echo bang")) as { operations: { exec: (command: string, cwd: string, options: unknown) => Promise<{ exitCode: number | null }> } };
			const out: Buffer[] = [];
			const exec = await result.operations.exec("echo bang", projectDir, { onData: (data: Buffer) => out.push(data) });
			expect(exec.exitCode).toBe(0);
			expect(Buffer.concat(out).toString("utf8")).toContain("bang");
			expect(runnerStarts()).toHaveLength(1);
			expect(perCalls()).toHaveLength(0);
		});
	}, 15_000);

	it("filters the per-command environment to the five session names and keeps the runner's own sandbox values", async () => {
		installLoggingFakeNono();
		process.env.FAKE_NONO_LOG = nonoLog;
		const savedGitCount = process.env.GIT_CONFIG_COUNT;
		delete process.env.GIT_CONFIG_COUNT;
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			expect(s.text(await s.run("echo warm-up"))).toContain("warm-up");
			const result = (await s.userBash("print env")) as { operations: { exec: (command: string, cwd: string, options: unknown) => Promise<{ exitCode: number | null }> } };
			const out: Buffer[] = [];
			const command =
				'printf \'sid=%s|file=%s|prov=%s|model=%s|level=%s|runtime=%s|token=%s|other=%s|gitcount=%s\\n\' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL" "$SANDBOX_RUNTIME" "${PI_TEST_TOKEN:-unset}" "${OTHER_SECRET:-unset}" "${GIT_CONFIG_COUNT:-unset}"';
			await result.operations.exec(command, projectDir, {
				onData: (data: Buffer) => out.push(data),
				env: {
					PI_SESSION_ID: "sess-1",
					PI_SESSION_FILE: "/tmp/sess-file.json",
					PI_PROVIDER: "acme",
					PI_MODEL: "big",
					PI_REASONING_LEVEL: "low",
					SANDBOX_RUNTIME: "2",
					PI_TEST_TOKEN: "secret-token",
					OTHER_SECRET: "also-secret",
					GIT_CONFIG_COUNT: "1",
				},
			});
			expect(Buffer.concat(out).toString("utf8")).toBe(
				"sid=sess-1|file=/tmp/sess-file.json|prov=acme|model=big|level=low|runtime=1|token=unset|other=unset|gitcount=unset\n",
			);
		}).finally(() => {
			if (savedGitCount === undefined) delete process.env.GIT_CONFIG_COUNT;
			else process.env.GIT_CONFIG_COUNT = savedGitCount;
		});
	}, 15_000);
});

describe("Seatbelt string limit (macOS)", () => {
	const AGENT_DIR = "/Users/me/.pi/agent";
	// A letters-only path of exactly n chars on disk, under the test's scratch folder: every component stays under
	// macOS's 255-char name limit, so 4 regex chars per letter is the worst case the limit check must survive.
	function cwdOfLength(n: number): string {
		let dir = fs.mkdtempSync(path.join(scratch, "len-"));
		while (dir.length < n) {
			dir = path.join(dir, "a".repeat(Math.min(n - dir.length - 1, 200)));
			fs.mkdirSync(dir);
		}
		expect(dir.length).toBe(n);
		return dir;
	}
	const allLetterPath = (n: number): string => {
		const parts: string[] = [];
		for (let left = n - 1; left > 0; left -= 201) parts.push("a".repeat(Math.min(left, 200)));
		return `/${parts.join("/")}`;
	};
	const regexOf = (rule: string): RegExp => new RegExp(rule.match(/regex #"(.*)"\)\)$/)![1]!);
	const longest = (rules: readonly string[]): number => Math.max(...rules.map((r) => regexOf(r).source.length));

	it("renders every rule within 1023 chars for a 200-char all-letter cwd", () => {
		const rules = auditSeatbeltRules(allLetterPath(200), AGENT_DIR) as string[];
		expect(longest(rules)).toBeLessThanOrEqual(SEATBELT_STRING_MAX);
	});

	it("renders every rule within 1023 chars for a 230-char all-letter cwd", () => {
		const rules = auditSeatbeltRules(allLetterPath(SEATBELT_SAFE_PATH_CHARS), AGENT_DIR) as string[];
		expect(longest(rules)).toBeLessThanOrEqual(SEATBELT_STRING_MAX);
	});

	it("denies exactly what the single-alternation rule denied", () => {
		const cwd = "/Users/me/Projects/a.b+c";
		const rules = auditSeatbeltRules(cwd, AGENT_DIR) as string[];
		const regexEscape = (p: string) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const entries = PROTECTED_CONFIG_ENTRIES.map((e) => anyCase(e).replace(/\./g, "\\."));
		const single = new RegExp(`^${anyCase(regexEscape(cwd))}/(.*/)?\\.[pP][iI]/(${entries.join("|")})(/.*)?$`);
		const perOp = (op: string) => rules.filter((r) => r.startsWith(`(deny ${op} `)).map(regexOf);
		const spellings = (entry: string) => [
			entry,
			entry.toUpperCase(),
			entry.toLowerCase(),
			entry.replace(/[A-Za-z]/g, (c: string, i: number) => (i % 2 ? c.toUpperCase() : c.toLowerCase())),
		];
		let compared = 0;
		for (const entry of PROTECTED_CONFIG_ENTRIES) {
			for (const spelled of spellings(entry)) {
				for (const dotPi of [".pi", ".PI", ".Pi"]) {
					for (const p of [`${cwd}/${dotPi}/${spelled}`, `${cwd}/${dotPi}/${spelled}/x`, `${cwd}/a/b/${dotPi}/${spelled}`, `${cwd}/a/b/${dotPi}/${spelled}/x/y`]) {
						for (const op of ["file-write*", "file-link"]) {
							expect(perOp(op).some((re) => re.test(p)), `${op} ${p}`).toBe(single.test(p));
							compared++;
						}
					}
				}
			}
		}
		for (const p of [`${cwd}/.pi/settings.json.bak`, `${cwd}/.pi/extensions-notes.md`, `${cwd}/docs/x.md`]) {
			for (const op of ["file-write*", "file-link"]) expect(perOp(op).some((re) => re.test(p)), `${op} ${p}`).toBe(false);
		}
		expect(compared).toBeGreaterThan(100);
	});

	it("start blocks a 260-char start folder with the length, the limit and the fix", async () => {
		installFakeNono();
		const s = setup({ cwd: cwdOfLength(260) });
		await withPlatform("darwin", () => s.start());
		await expect(s.run("echo hi")).rejects.toThrow(
			/Seatbelt rule is \d+ chars; macOS accepts at most 1023\. The start folder .* is 260 chars\. .*230 chars always fit\..*\.worktrees\/<short-name>/,
		);
		expect(s.lastStatus()).toBe("bash blocked: nono unavailable");
		expect(await s.sandboxReport()).toMatch(/is 260 chars/);
		const calls = s.fake.exec.mock.calls as Array<[string, string[]]>;
		expect(calls.filter(([cmd, args]) => /(^|\/)nono$/.test(cmd) || args.some((a) => a.includes("--profile")))).toEqual([]);
	});

	it("a 200-char start folder goes active with the per-entry rules", async () => {
		installFakeNono();
		const s = setup({ cwd: cwdOfLength(200), flags: { "no-sandbox-runner": true } });
		await withPlatform("darwin", () => s.start());
		expect(s.text(await s.run("echo ok"))).toContain("ok");
		expect(s.lastStatus()).toMatch(/^sandbox: nono/);
		const rules: string[] = s.profile().unsafe_macos_seatbelt_rules;
		for (const entry of PROTECTED_CONFIG_ENTRIES) {
			const tail = `${anyCase(entry).replace(/\./g, "\\.")}(/.*)?$"))`;
			expect(rules.filter((r) => r.startsWith("(deny file-write* ") && r.endsWith(tail)), entry).toHaveLength(1);
			expect(rules.filter((r) => r.startsWith("(deny file-link ") && r.endsWith(tail)), entry).toHaveLength(1);
		}
	});

	it("buildSessionProfile throws the limit message on darwin and not on linux", () => {
		// A write grant names a folder that exists, so the path starts at the real temp folder; 270 chars keeps its
		// rule over the limit whatever random characters the temp folder's name holds.
		const grant = cwdOfLength(270);
		const base = { workdir: { access: "readwrite" }, filesystem: { allow: [] }, unsafe_macos_seatbelt_rules: [] };
		const input = {
			access: "readwrite" as const,
			platform: "darwin" as NodeJS.Platform,
			cmuxDeny: [],
			factoryOwnerDeny: [],
			extraAllow: [],
			gitRules: [],
			leadGrants: [{ path: grant, reason: "test", access: "write" as const }],
		};
		expect(() => buildSessionProfile(base, input)).toThrow(/Seatbelt rule is \d+ chars; macOS accepts at most 1023\./);
		expect(() => buildSessionProfile(base, { ...input, platform: "linux" })).not.toThrow();
	});
});

// ---- session profile goldens: the agent render must stay byte-identical when human reach lands ----

describe("session profile goldens (agent reach byte-identity)", () => {
	const goldens = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "fixtures/session-profile-goldens.json"), "utf8")) as Record<string, string>;
	const base = {
		extends: "default",
		meta: { name: "pi-bash" },
		workdir: { access: "readwrite" },
		filesystem: { allow: ["$TMPDIR"], read: ["$HOME/x"] },
		unsafe_macos_seatbelt_rules: ['(deny file-read-data (regex #"/\\.env$"))'],
		command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["$WORKDIR"] } } } } } },
		platform_overrides: { linux: { command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["/usr/lib/docker"] } } } } } } } },
	};
	const inputs: Record<string, Record<string, unknown>> = {
		"darwin-readwrite": {
			access: "readwrite",
			platform: "darwin",
			cmuxDeny: ["/tmp/cmux.sock"],
			factoryOwnerDeny: ["/h/.local/state/software-factory/owner"],
			extraAllow: ["/repo/.git/worktrees/w"],
			gitRules: ['(deny file-write* (regex #"^/r/\\.git/config$"))'],
			auditRules: ['(deny file-write* (regex #"^/c/\\.pi$"))'],
			leadGrants: [{ path: "/usr/bin", reason: "golden fixture", access: "read" }],
		},
		"darwin-none": {
			access: "none",
			platform: "darwin",
			cmuxDeny: [],
			factoryOwnerDeny: [],
			extraAllow: [],
			gitRules: [],
		},
		"linux-readwrite": {
			access: "readwrite",
			platform: "linux",
			cmuxDeny: ["/tmp/cmux.sock"],
			factoryOwnerDeny: [],
			extraAllow: [],
			gitRules: [],
			secretsEnvDir: "/home/u/.secrets/env/proj",
		},
	};

	it("renders each captured agent profile byte-identically", () => {
		for (const [name, input] of Object.entries(inputs)) {
			expect(JSON.stringify(buildSessionProfile(base, input as any)), name).toBe(goldens[name]);
		}
	});

	it("ignores humanReach on linux", () => {
		const reach = { home: "/Users/me", read: ["/Users/me/Documents"], readFile: ["/Users/me/.zshrc"] };
		const out = buildSessionProfile(base, { ...inputs["linux-readwrite"], humanReach: reach } as any);
		expect(JSON.stringify(out)).toBe(goldens["linux-readwrite"]);
	});
});

describe("human reach profile render", () => {
	const base = {
		extends: "default",
		meta: { name: "pi-bash" },
		workdir: { access: "readwrite" },
		filesystem: { allow: ["$TMPDIR"], read: ["$HOME/x"] },
		unsafe_macos_seatbelt_rules: ['(deny file-read-data (regex #"/\\.env$"))'],
		command_policies: { commands: { docker: { from: { session: { sandbox: { fs_read: ["$WORKDIR"] } } } } } },
	};
	const input = { access: "readwrite" as const, platform: "darwin" as NodeJS.Platform, cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [] };
	const home = "/Users/me";
	const reach = { home, read: [`${home}/Documents`, `${home}/.local/share`], readFile: [`${home}/.zshrc`] };

	// Compiles a rule's Seatbelt regex the way the nono-profile tests do.
	const ruleRegex = (rule: string): RegExp => {
		const m = rule.match(/\(regex #"(.*)"\)\)$/);
		if (!m) throw new Error(`no regex in rule: ${rule}`);
		return new RegExp(m[1]);
	};

	// The credential extensions get no Seatbelt rule in the human render: the same extension also
	// ends CA bundles and presentation files under the home, and a tool call naming such a file is
	// refused before bash runs. The dir names keep one rule each.
	it("puts every policy credential path into the human render, with a rule per dir name and none per extension", () => {
		const out = buildSessionProfile(base, { ...input, humanReach: reach } as any) as any;
		const deny: string[] = out.filesystem.deny ?? [];
		for (const entry of policy.credentialHomeDirs) {
			expect(deny, `credentialHomeDirs entry ${entry}`).toContain(path.join(home, entry));
		}
		for (const entry of policy.credentialHomeFiles) {
			expect(deny, `credentialHomeFiles entry ${entry}`).toContain(path.join(home, entry));
		}
		const matchers: string[] = out.unsafe_macos_seatbelt_rules ?? [];
		const regexes = matchers.map(ruleRegex);
		for (const ext of policy.credentialExtensions) {
			const inside = `${home}/notes/fixture${ext}`;
			const upper = `${home}/NOTES/FIXTURE${ext.toUpperCase()}`;
			expect(regexes.some((r) => r.test(inside)), `credentialExtensions entry ${ext}`).toBe(false);
			expect(regexes.some((r) => r.test(upper)), `credentialExtensions entry ${ext} upper case`).toBe(false);
		}
		for (const name of policy.credentialDirNames) {
			const inside = `${home}/Projects/proj/${name}`;
			const insideChild = `${inside}/fixture`;
			const upper = `${home}/Projects/PROJ/${name.toUpperCase()}`;
			const outside = `/elsewhere/${name}`;
			expect(regexes.some((r) => r.test(inside)), `credentialDirNames entry ${name}`).toBe(true);
			expect(regexes.some((r) => r.test(insideChild)), `credentialDirNames entry ${name} content`).toBe(true);
			expect(regexes.some((r) => r.test(upper)), `credentialDirNames entry ${name} upper case`).toBe(true);
			expect(regexes.some((r) => r.test(outside)), `credentialDirNames entry ${name} outside home`).toBe(false);
		}
	});

	// The fence's extra credential entries are denied in the human render too, except the ones in
	// nono's own state folder: a deny overlapping it must not risk the profile.
	it("denies the fence's extra credential paths in the human render, but none inside the state folder", () => {
		const extras: readonly string[] = lib.EXTRA_CREDENTIAL_DIRS;
		expect(extras.length).toBeGreaterThan(0);
		const underState = (rel: string) => rel === ".local/state" || rel.startsWith(".local/state/");
		const out = buildSessionProfile(base, { ...input, humanReach: reach } as any) as any;
		const deny: string[] = out.filesystem.deny ?? [];
		for (const rel of extras.filter((e) => !underState(e))) expect(deny, `extra entry ${rel}`).toContain(path.join(home, rel));
		for (const rel of extras.filter(underState)) expect(deny, `state entry ${rel}`).not.toContain(path.join(home, rel));
		expect(new Set(deny).size, "no duplicate deny entry").toBe(deny.length);
	});

	it("adds the reach lists and never grants the home folder or its state folder", () => {
		const out = buildSessionProfile(base, { ...input, humanReach: reach } as any) as any;
		expect(out.filesystem.read).toEqual(expect.arrayContaining(reach.read));
		expect(out.filesystem.read_file).toEqual(expect.arrayContaining(reach.readFile));
		const grants: string[] = [];
		for (const field of ["allow", "read", "read_file", "write", "write_file", "allow_file"]) {
			for (const entry of out.filesystem[field] ?? []) grants.push(typeof entry === "string" ? entry : (entry as { path?: string }).path ?? "");
		}
		for (const banned of [home, `${home}/.local`, `${home}/.local/state`]) {
			expect(grants, `grants ${banned}`).not.toContain(banned);
			expect(grants.filter((g) => g && banned.startsWith(g.replace(/\/$/, "") + "/")), `grants an ancestor of ${banned}`).toEqual([]);
		}
		const vars = { cwd: `${home}/Projects/proj`, home, tmpdir: "/tmp" };
		const agentOut = buildSessionProfile(base, input) as any;
		expect(profileWritableRoots(out, vars, "readwrite")).toEqual(profileWritableRoots(agentOut, vars, "readwrite"));
	});

	it("renders the agent profile for a home path a Seatbelt rule cannot carry", () => {
		const agentOut = buildSessionProfile(base, input);
		for (const bad of [`${home}/a"b`, `${home}/a\nb`, `${home}/a$b`]) {
			const out = buildSessionProfile(base, { ...input, humanReach: { home: bad, read: [`${bad}/Documents`], readFile: [] } } as any);
			expect(JSON.stringify(out)).toBe(JSON.stringify(agentOut));
		}
	});
});

describe("profileReach and listHumanReach", () => {
	it("profileReach gives human reach only to a darwin human session", () => {
		expect(profileReach(true, "darwin")).toBe("human");
		expect(profileReach(true, "linux")).toBe("agent");
		expect(profileReach(false, "darwin")).toBe("agent");
	});

	interface TreeEntry {
		kind: "dir" | "file" | "link";
		target?: string;
	}
	function fakeIo(tree: Map<string, TreeEntry>) {
		return {
			readdir: (p: string): string[] => {
				const names: string[] = [];
				for (const [key] of tree) {
					if (key !== p && key.startsWith(`${p}/`) && !key.slice(p.length + 1).includes("/")) names.push(key.slice(p.length + 1));
				}
				return names;
			},
			lstat: (p: string) => {
				const e = tree.get(p);
				if (!e) throw new Error(`ENOENT: ${p}`);
				return { isDirectory: () => e.kind === "dir", isFile: () => e.kind === "file", isSymbolicLink: () => e.kind === "link" };
			},
			realpath: (p: string): string => {
				const e = tree.get(p);
				if (!e) throw new Error(`ENOENT: ${p}`);
				if (e.kind === "link") {
					if (!tree.has(e.target ?? "")) throw new Error(`ENOENT: ${p}`);
					return e.target ?? p;
				}
				return p;
			},
			stat: (p: string) => {
				const e = tree.get(p);
				if (!e) throw new Error(`ENOENT: ${p}`);
				return { isDirectory: () => e.kind === "dir", isFile: () => e.kind === "file" };
			},
		};
	}

	it("lists a fake tree: excludes .local and its state folder, splits dirs and files, resolves links, skips unsafe names", () => {
		const home = "/Users/me";
		const tree = new Map<string, TreeEntry>([
			[home, { kind: "dir" }],
			[`${home}/Documents`, { kind: "dir" }],
			[`${home}/.zshrc`, { kind: "file" }],
			[`${home}/.local`, { kind: "dir" }],
			[`${home}/.local/share`, { kind: "dir" }],
			[`${home}/.local/state`, { kind: "dir" }],
			[`${home}/link-in`, { kind: "link", target: `${home}/Documents` }],
			[`${home}/link-out`, { kind: "link", target: "/tmp" }],
			[`${home}/link-dangle`, { kind: "link", target: `${home}/nowhere` }],
			[`${home}/bad$name`, { kind: "file" }],
			[`${home}/bad"quote`, { kind: "file" }],
		]);
		const out = listHumanReach(home, fakeIo(tree));
		expect(out.home).toBe(home);
		expect(out.read).toEqual([`${home}/.local/share`, `${home}/Documents`, `${home}/link-in`]);
		expect(out.readFile).toEqual([`${home}/.zshrc`]);
	});

	it("skips a link into nono's state folder, to it, or to its parent", () => {
		const home = "/Users/me";
		const tree = new Map<string, TreeEntry>([
			[home, { kind: "dir" }],
			[`${home}/.local`, { kind: "dir" }],
			[`${home}/.local/share`, { kind: "dir" }],
			[`${home}/.local/state`, { kind: "dir" }],
			[`${home}/.local/state/nono`, { kind: "dir" }],
			[`${home}/link-parent`, { kind: "link", target: `${home}/.local` }],
			[`${home}/link-state`, { kind: "link", target: `${home}/.local/state` }],
			[`${home}/link-inside`, { kind: "link", target: `${home}/.local/state/nono` }],
			[`${home}/link-share`, { kind: "link", target: `${home}/.local/share` }],
		]);
		const out = listHumanReach(home, fakeIo(tree));
		expect(out.read).toEqual([`${home}/.local/share`, `${home}/link-share`]);
		expect(out.readFile).toEqual([]);
	});

	it("gives empty lists for an unreadable home and the home part when .local is unreadable", () => {
		const home = "/Users/me";
		const tree = new Map<string, TreeEntry>([
			[home, { kind: "dir" }],
			[`${home}/Documents`, { kind: "dir" }],
			[`${home}/.zshrc`, { kind: "file" }],
			[`${home}/.local`, { kind: "dir" }],
			[`${home}/.local/share`, { kind: "dir" }],
		]);
		const io = fakeIo(tree);
		const throwingHome = { ...io, readdir: (p: string) => (p === home ? (() => { throw new Error("EACCES"); })() : io.readdir(p)) };
		expect(listHumanReach(home, throwingHome)).toEqual({ home, read: [], readFile: [] });
		const throwingLocal = { ...io, readdir: (p: string) => (p === `${home}/.local` ? (() => { throw new Error("EACCES"); })() : io.readdir(p)) };
		const out = listHumanReach(home, throwingLocal);
		expect(out.read).toEqual([`${home}/Documents`]);
		expect(out.readFile).toEqual([`${home}/.zshrc`]);
	});

	it("lists a real fake home under the temp folder", () => {
		const fakeHome = path.join(scratch, "real-home");
		fs.mkdirSync(path.join(fakeHome, "Documents"), { recursive: true });
		fs.writeFileSync(path.join(fakeHome, "Documents", "a.txt"), "x");
		fs.writeFileSync(path.join(fakeHome, ".zshrc"), "x");
		fs.mkdirSync(path.join(fakeHome, ".local", "share"), { recursive: true });
		fs.mkdirSync(path.join(fakeHome, ".local", "state"), { recursive: true });
		fs.symlinkSync(path.join(fakeHome, "Documents"), path.join(fakeHome, "link-in"));
		fs.symlinkSync("/tmp", path.join(fakeHome, "link-out"));
		fs.symlinkSync(path.join(fakeHome, "nowhere"), path.join(fakeHome, "link-dangle"));
		fs.writeFileSync(path.join(fakeHome, "bad$name"), "x");
		const out = listHumanReach(fakeHome);
		expect(out.home).toBe(fakeHome);
		expect(out.read).toEqual([path.join(fakeHome, ".local", "share"), path.join(fakeHome, "Documents"), path.join(fakeHome, "link-in")]);
		expect(out.readFile).toEqual([path.join(fakeHome, ".zshrc")]);
	});

	it("gives empty lists for a missing home", () => {
		const out = listHumanReach(path.join(scratch, "no-such-home"));
		expect(out).toEqual({ home: path.join(scratch, "no-such-home"), read: [], readFile: [] });
	});
});

describe("human reach wiring in the extension", () => {
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };
	const MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "WB_WORKER", "HOME"] as const;
	const saved: Record<string, string | undefined> = {};
	let fakeHome: string;
	let childFolder: string;
	let childFile: string;

	// os.homedir() reads $HOME, so the extension lists this fake home and never the real one.
	beforeEach(() => {
		for (const name of MARKER_ENV) saved[name] = process.env[name];
		for (const name of MARKER_ENV) if (name !== "HOME") delete process.env[name];
		fakeHome = fs.realpathSync(fs.mkdirSync(path.join(scratch, "wired-home"), { recursive: true }) ?? path.join(scratch, "wired-home"));
		childFolder = path.join(fakeHome, "Documents");
		childFile = path.join(fakeHome, "wired-note.txt");
		fs.mkdirSync(childFolder, { recursive: true });
		fs.writeFileSync(childFile, "x");
		process.env.HOME = fakeHome;
	});
	afterEach(() => {
		for (const name of MARKER_ENV) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	});

	const humanOptions = { extraTools: [subagentsTool], mode: "tui", getSystemPrompt: () => "You are pi." } as const;
	const readList = (s: ReturnType<typeof setup>): string[] => s.profile().filesystem.read ?? [];
	const credentialDeny = () => path.join(fakeHome, policy.credentialHomeDirs[0]);

	it("renders the home children and the credential denies for a human session on darwin", async () => {
		installFakeNono();
		const s = setup(humanOptions);
		await withPlatform("darwin", async () => {
			await s.start();
			const profile = s.profile();
			expect(profile.filesystem.read).toContain(childFolder);
			expect(profile.filesystem.read_file).toContain(childFile);
			expect(profile.filesystem.deny).toContain(credentialDeny());
		});
	}, 20_000);

	it("renders none of it for a subagent session", async () => {
		installFakeNono();
		const s = setup({ ...humanOptions, getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` });
		await withPlatform("darwin", async () => {
			await s.start();
			const profile = s.profile();
			expect(readList(s)).not.toContain(childFolder);
			expect(profile.filesystem.read_file ?? []).not.toContain(childFile);
			expect(profile.filesystem.deny ?? []).not.toContain(credentialDeny());
		});
	}, 20_000);

	it("falls back to the agent profile with a warning when the first probe fails", async () => {
		installFakeNono();
		const s = setup(humanOptions);
		let probes = 0;
		const exec = s.fake.exec as ReturnType<typeof vi.fn>;
		const inner = exec.getMockImplementation()! as (command: string, args: string[]) => Promise<unknown>;
		s.fake.exec = vi.fn(async (command: string, args: string[]) => {
			if (command === "/bin/bash" && ++probes === 1) return { stdout: "", stderr: "probe output", code: 1, killed: false };
			return inner(command, args) as Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>;
		});
		await withPlatform("darwin", async () => {
			await s.start();
			expect(probes).toBe(2);
			expect(s.lastStatus()).toMatch(/^sandbox: nono/);
			const profile = s.profile();
			expect(readList(s)).not.toContain(childFolder);
			expect(profile.filesystem.deny ?? []).not.toContain(credentialDeny());
			// The warning carries the first probe's stderr, which the fixture chose.
			const warned = s.ui.notify.mock.calls.filter((call: unknown[]) => call[1] === "warning" && String(call[0]).includes("probe output"));
			expect(warned.length).toBeGreaterThan(0);
		});
	}, 20_000);
});

describe("session kind status line", () => {
	const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };
	const MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "WB_WORKER"] as const;
	const saved: Record<string, string | undefined> = {};

	// The session kind is its own footer entry (SESSION_KIND_STATUS_KEY), so the sandbox status
	// stays byte-identical; read the kind entry by filtering the setStatus calls on that key.
	const kindStatus = (s: ReturnType<typeof setup>): string | undefined => {
		const calls = s.ui.setStatus.mock.calls.filter((call: unknown[]) => call[0] === SESSION_KIND_STATUS_KEY);
		return calls.at(-1)?.[1] as string | undefined;
	};

	beforeEach(() => {
		for (const name of MARKER_ENV) saved[name] = process.env[name];
		for (const name of MARKER_ENV) delete process.env[name];
	});
	afterEach(() => {
		for (const name of MARKER_ENV) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	});

	it("names the missing proof for an agent session", async () => {
		installFakeNono();
		const s = setup();
		await withPlatform("darwin", async () => {
			await s.start();
			const facts = { env: process.env, hasUI: true, mode: undefined, tools: [{ name: "bash", sourceInfo: { path: extensionPath } }], systemPrompt: undefined };
			const evidence = leadEvidence(facts);
			expect(evidence.ok).toBe(false);
			if (evidence.ok) throw new Error("the facts must fail the proof");
			expect(kindStatus(s)).toContain(evidence.missing);
		});
	}, 20_000);

	it("differs for a human session", async () => {
		installFakeNono();
		const agent = setup();
		const human = setup({ extraTools: [subagentsTool], mode: "tui", getSystemPrompt: () => "You are pi." });
		await withPlatform("darwin", async () => {
			await agent.start();
			await human.start();
			expect(kindStatus(human)).not.toBe(kindStatus(agent));
		});
	}, 20_000);

	it("gives agent reach to a subagent even when every other fact is human", async () => {
		installFakeNono();
		const s = setup({ extraTools: [subagentsTool], mode: "tui", getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` });
		await withPlatform("darwin", async () => {
			await s.start();
			const facts = { env: process.env, hasUI: true, mode: "tui", tools: [{ name: "bash", sourceInfo: { path: extensionPath } }, subagentsTool], systemPrompt: `${SUBAGENT_TAG}Explore"/>` };
			const evidence = leadEvidence(facts);
			expect(evidence.ok).toBe(false);
			if (evidence.ok) throw new Error("the facts must fail the proof");
			expect(kindStatus(s)).toContain(evidence.missing);
		});
	}, 20_000);
});
