import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as saoLib from "../.pi/extensions/lib/sandbox-bash.ts";
import { policy } from "../.pi/security/policy.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const profilePath = path.join(repoRoot, ".pi/nono/pi-bash.json");
const probePath = path.join(repoRoot, "scripts/nono-probe.sh");

type Os = "linux" | "macos";
type When = string | string[];
type PathEntry = string | { path: string; when?: When };
type NameEntry = string | { name: string; when?: When };
type CommandSandbox = Record<string, unknown>;
type CommandPolicy = {
	sandbox?: CommandSandbox;
	from?: Record<string, unknown>;
	can_use?: string[];
	intercept?: { args?: string[]; action?: unknown }[];
};
type CommandPolicies = { commands?: Record<string, CommandPolicy>; credentials?: unknown };
type Profile = {
	extends?: string;
	workdir?: { access?: string };
	security?: { capability_elevation?: boolean };
	groups?: { include?: NameEntry[]; exclude?: string[] };
	filesystem?: Record<string, PathEntry[] | undefined>;
	platform_overrides?: Record<string, { filesystem?: Record<string, PathEntry[] | undefined>; command_policies?: CommandPolicies; unsafe_macos_seatbelt_rules?: string[] }>;
	unsafe_macos_seatbelt_rules?: string[];
	environment?: { deny_vars?: string[]; case_insensitive_vars?: boolean; set_vars?: Record<string, string> };
	network?: Record<string, unknown>;
	command_policies?: CommandPolicies;
};

const GRANT_FIELDS = [
	"allow",
	"read",
	"write",
	"allow_file",
	"read_file",
	"write_file",
	"unix_socket",
	"unix_socket_bind",
	"unix_socket_dir",
	"unix_socket_dir_bind",
	"unix_socket_subtree",
	"unix_socket_subtree_bind",
];
const COMMAND_SANDBOX_GRANTS = ["fs_read", "fs_write", "fs_read_file", "fs_write_file", "unix_socket_bind", "exec_paths"];
const DANGEROUS_GROUPS = ["dangerous_commands", "dangerous_commands_macos", "dangerous_commands_linux"];

// A fake Linux host: the paths only need to be consistent with each other.
const HOME = "/home/probe";
const VARS: Record<string, string> = {
	HOME,
	TMPDIR: "/tmp",
	UID: "1000",
	XDG_CONFIG_HOME: `${HOME}/.config`,
	XDG_DATA_HOME: `${HOME}/.local/share`,
	XDG_STATE_HOME: `${HOME}/.local/state`,
	XDG_CACHE_HOME: `${HOME}/.cache`,
	XDG_RUNTIME_DIR: "/run/user/1000",
	WORKDIR: `${HOME}/server/project`,
};
const SECRETS = [
	`${HOME}/.pi/agent/auth.json`,
	`${HOME}/.pi/agent/models.json`,
	`${HOME}/.ssh`,
	`${HOME}/.secrets`,
];

function loadProfile(): Profile {
	return JSON.parse(fs.readFileSync(profilePath, "utf8")) as Profile;
}

function applies(when: When | undefined, target: Os): boolean {
	if (when === undefined) return true;
	return (Array.isArray(when) ? when : [when]).some((w) =>
		w.startsWith("!") ? !applies(w.slice(1), target) : w === target || w.startsWith(`${target}:`),
	);
}

function entryPath(entry: PathEntry): string {
	return typeof entry === "string" ? entry : entry.path;
}

function entryWhen(entry: PathEntry): When | undefined {
	return typeof entry === "string" ? undefined : entry.when;
}

// An unknown variable fails the test: an unexpanded path cannot be proven safe.
function expand(raw: string): string {
	const out = raw
		.replace(/^~(?=\/|$)/, HOME)
		.replace(/\$\{?([A-Z_]+)\}?/g, (match, name: string) => VARS[name] ?? match);
	if (out.includes("$")) throw new Error(`unknown variable in profile path: ${raw}`);
	if (!out.includes("*")) return out;
	// A glob grants at most the folder above its first wildcard.
	return out.slice(0, out.lastIndexOf("/", out.indexOf("*"))) || "/";
}

function isParentOrSame(parent: string, child: string): boolean {
	const p = parent.endsWith("/") ? parent.slice(0, -1) : parent;
	return child === p || child.startsWith(`${p}/`) || p === "";
}

function profileGrants(profile: Profile, target: Os): string[] {
	const fsBlocks = [profile.filesystem ?? {}, profile.platform_overrides?.[target]?.filesystem ?? {}];
	const grants: string[] = [];
	for (const block of fsBlocks) {
		for (const field of GRANT_FIELDS) {
			for (const entry of block[field] ?? []) {
				if (applies(entryWhen(entry), target)) grants.push(entryPath(entry));
			}
		}
	}
	const policies = [
		...Object.values(profile.command_policies?.commands ?? {}),
		...Object.values(profile.platform_overrides?.[target]?.command_policies?.commands ?? {}),
	];
	for (const policy of policies) {
		const sandboxes = [policy.sandbox, ...Object.values(policy.from ?? {})].filter(
			(s): s is CommandSandbox => typeof s === "object" && s !== null,
		);
		for (const sandbox of sandboxes) {
			const inner = (sandbox.sandbox as CommandSandbox | undefined) ?? sandbox;
			for (const field of COMMAND_SANDBOX_GRANTS) {
				const list = inner[field];
				if (Array.isArray(list)) grants.push(...(list as string[]).filter((p) => !p.startsWith("@")));
			}
		}
	}
	return grants;
}

function nonoVersion(): string | undefined {
	try {
		return execFileSync("nono", ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
	} catch {
		return undefined;
	}
}

type GroupInfo = { platform: string; grants: string[]; writeGrants: string[] };

// `nono profile groups <name>` prints "  allow.read:" headings with one path per indented line.
function parseGroup(text: string): GroupInfo {
	let platform = "";
	let inGrant = false;
	let inWrite = false;
	const grants: string[] = [];
	const writeGrants: string[] = [];
	for (const line of text.split("\n")) {
		const plat = line.match(/^\s+Platform:\s+(\S+)/);
		if (plat) platform = plat[1];
		const heading = line.match(/^ {2}([a-z_]+\.[a-z_]+):\s*$/);
		if (heading) {
			inGrant = heading[1].startsWith("allow.");
			inWrite = heading[1] === "allow.write" || heading[1] === "allow.readwrite";
			continue;
		}
		const item = line.match(/^ {4}(\S+)/);
		if (inGrant && item) grants.push(item[1]);
		if (inWrite && item) writeGrants.push(item[1]);
	}
	return { platform, grants, writeGrants };
}

function groupInfo(name: string): GroupInfo {
	const text = execFileSync("nono", ["profile", "groups", name], { encoding: "utf8", timeout: 10_000 });
	return parseGroup(text);
}

function defaultIncludes(): string[] {
	const raw = execFileSync("nono", ["profile", "show", "default", "--json"], { encoding: "utf8", timeout: 10_000 });
	return (JSON.parse(raw) as { groups: { include: string[] } }).groups.include;
}

// Groups the profile ends up with; no target = both platforms (macOS groups are readable on Linux).
function includedGroups(profile: Profile, target?: Os): string[] {
	const own = (profile.groups?.include ?? [])
		.filter((g) => target === undefined || applies(typeof g === "string" ? undefined : g.when, target))
		.map((g) => (typeof g === "string" ? g : g.name));
	const base = profile.extends === "default" ? defaultIncludes() : [];
	const excluded = new Set(profile.groups?.exclude ?? []);
	return [...new Set([...base, ...own])].filter((g) => !excluded.has(g));
}

function linuxGroups(profile: Profile): string[] {
	return includedGroups(profile, "linux");
}

// nono env patterns: `*` anywhere, anchored to the whole name; case-insensitive here.
function envDenied(name: string, patterns: string[]): boolean {
	return patterns.some((p) => {
		const rx = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
		return rx.test(name);
	});
}

function dockerSandbox(policies: CommandPolicies | undefined): CommandSandbox {
	const session = policies?.commands?.docker?.from?.session as { sandbox?: CommandSandbox } | undefined;
	return session?.sandbox ?? {};
}

function seatbeltRegex(rule: string): RegExp {
	const m = rule.match(/\(regex #"(.*)"\)\)$/);
	if (!m) throw new Error(`no regex in rule: ${rule}`);
	return new RegExp(m[1] as string);
}

describe("nono profile .pi/nono/pi-bash.json (AC21)", () => {
	it("is valid JSON extending the default profile with a read-write workdir", () => {
		const profile = loadProfile();
		expect(profile.extends).toBe("default");
		expect(profile.workdir?.access).toBe("readwrite");
	});

	it("profile: reads the three Pi package folders and keeps the credential denies", () => {
		const profile = loadProfile();
		const read = (profile.filesystem?.read ?? []).map(entryPath);
		for (const dir of ["npm/node_modules", "extensions", "local-packages"]) expect(read).toContain(`$HOME/.pi/agent/${dir}`);
		const deny = (profile.filesystem?.deny ?? []).map(entryPath);
		expect(deny).toEqual(expect.arrayContaining(["$HOME/.pi/agent/auth.json", "$HOME/.pi/agent/models.json"]));
	});

	// model-role reads only the synced global copy, so a sandboxed session needs this one file, not its folder.
	it("profile: reads the global model-roles file so model-role works in the sandbox", () => {
		const readFile = (loadProfile().filesystem?.read_file ?? []).map(entryPath);
		expect(readFile).toContain("$HOME/.pi/agent/model-roles.json");
	});

	// The user's own roles file is merged in by the same reader, so the sandbox must be able to read it too.
	// Only macOS is proven to start with this optional file missing, so the grant stays off Linux.
	it("profile: reads the user's local model-roles file on macOS only", () => {
		const entries = (loadProfile().filesystem?.read_file ?? []).filter((e) => entryPath(e) === "$HOME/.config/pi/model-roles.local.json");
		expect(entries).toHaveLength(1);
		expect(entryWhen(entries[0])).toBe("macos");
		expect(profileGrants(loadProfile(), "linux")).not.toContain("$HOME/.config/pi/model-roles.local.json");
	});

	it("never grants a parent of a secret path on Linux (profile entries)", () => {
		const grants = profileGrants(loadProfile(), "linux").map(expand);
		const offending = grants.flatMap((g) => SECRETS.filter((s) => isParentOrSame(g, s)).map((s) => `${g} -> ${s}`));
		expect(offending).toEqual([]);
	});

	// Code here runs outside the sandbox later (Pi, npm, PATH tools): no write grant may overlap it.
	// ~/.npm: npx runs _npx, prebuild-install unpacks _prebuilds, the host trusts _cacache. ~/.cargo: host cargo
	// builds registry sources (build.rs runs). ~/.cache and ~/Library/Caches: host tools keep binaries there.
	const OUTSIDE_CODE = [
		`${HOME}/.npm-global`,
		`${HOME}/.local/bin`,
		`${HOME}/.pi/agent/bin`,
		"/usr/local",
		`${HOME}/.npm`,
		`${HOME}/.cache`,
		`${HOME}/.cargo`,
		`${HOME}/Library/Caches`,
	];
	const SANDBOX_ONLY = `${HOME}/.pi-sandbox`;
	const WRITE_FIELDS = ["allow", "write", "allow_file", "write_file"];
	// The one sanctioned host-cache write (2026-12-02 retro): cmux's own cache folder. Sentry cannot create
	// its base dir there and errors on every sandboxed cmux call; the folder holds envelopes and launch-profile
	// configs, never executables. Pinned by exact expanded path, so no other grant can use the exemption.
	const HOST_CACHE_WRITE_EXCEPTIONS = [`${HOME}/Library/Caches/cmux`];

	it("never grants write access over code that runs outside the sandbox", () => {
		const profile = loadProfile();
		const writable = [profile.filesystem ?? {}, profile.platform_overrides?.linux?.filesystem ?? {}].flatMap((b) =>
			WRITE_FIELDS.flatMap((f) => (b[f] ?? []).map((e) => expand(entryPath(e)))),
		);
		const offending = writable.flatMap((w) =>
			HOST_CACHE_WRITE_EXCEPTIONS.includes(w)
				? []
				: OUTSIDE_CODE.filter((c) => isParentOrSame(w, c) || isParentOrSame(c, w)).map((c) => `${w} -> ${c}`),
		);
		expect(offending).toEqual([]);
	});

	it("grants exactly one host-cache write: cmux's own cache folder, macOS only", () => {
		const profile = loadProfile();
		const writes = [profile.filesystem ?? {}, ...Object.values(profile.platform_overrides ?? {}).map((o) => o.filesystem ?? {})]
			.flatMap((b) => WRITE_FIELDS.flatMap((f) => b[f] ?? []));
		const underCaches = writes.filter((e) => /Library\/Caches/i.test(entryPath(e)));
		expect(underCaches).toEqual([{ path: "$HOME/Library/Caches/cmux", when: "macos" }]);
		expect(profileGrants(profile, "linux").filter((p) => /Library\/Caches/i.test(p))).toEqual([]);
	});

	// The cmux CLI ignores the app's "Send anonymous telemetry" switch; only these vars stop
	// its Sentry reports, and the sandbox has network, so they must be set here.
	it("turns off the cmux CLI's Sentry reports in the sandbox", () => {
		const vars = loadProfile().environment?.set_vars;
		expect(vars?.CMUX_CLI_SENTRY_DISABLED).toBe("1");
		expect(vars?.CMUX_CLAUDE_HOOK_SENTRY_DISABLED).toBe("1");
	});

	// The whole set the machine-config snippet mirrors. An eighth switch in the profile that the
	// snippet drops would go unnoticed, so the key scan is the point of the test.
	it("sets the telemetry off-switches for the tool stack in the sandbox", () => {
		const vars = loadProfile().environment?.set_vars ?? {};
		const switches = [
			"CMUX_CLI_SENTRY_DISABLED",
			"CMUX_CLAUDE_HOOK_SENTRY_DISABLED",
			"DO_NOT_TRACK",
			"DISABLE_TELEMETRY",
			"DISABLE_ERROR_REPORTING",
			"HOMEBREW_NO_ANALYTICS",
			"GRAPHIFY_QUERY_LOG_DISABLE",
		];
		for (const name of switches) expect(vars[name], name).toBe("1");
		// Classify by what a key is NOT, not by a pattern over switch names: a pattern over words
		// like TELEMETRY or SENTRY misses the plausible eighth switch (a crash-report or
		// nonessential-traffic variable carries none of those words), and an unnoticed eighth
		// switch is exactly the drift this scan exists to catch. An unclassified new key fails
		// here on purpose, so whoever adds it decides whether it is a switch.
		const notSwitches = ["npm_config_cache", "NPM_CONFIG_CACHE", "PLAYWRIGHT_BROWSERS_PATH", "GRAPHIFY_SKIP_HOOK"];
		const listed = Object.keys(vars).filter((k) => !notSwitches.includes(k));
		expect(listed.sort()).toEqual([...switches].sort());
	});

	it("silences the graphify git hooks in the sandbox (GRAPHIFY_SKIP_HOOK=1)", () => {
		expect(loadProfile().environment?.set_vars?.GRAPHIFY_SKIP_HOOK).toBe("1");
	});

	// An inherited upper-case NPM_CONFIG_CACHE beats a lower-case-only set_vars entry, so pin both.
	it("keeps npm's cache in the sandbox-only folder, in both env spellings", () => {
		const vars = loadProfile().environment?.set_vars ?? {};
		for (const key of ["npm_config_cache", "NPM_CONFIG_CACHE"]) {
			const value = vars[key];
			expect(value, `${key}: expected ${value} to be defined`).toBeDefined();
			const dir = expand(value as string);
			expect(isParentOrSame(SANDBOX_ONLY, dir), `${key}=${value}`).toBe(true);
			for (const c of OUTSIDE_CODE) expect(isParentOrSame(c, dir), `${key} under ${c}`).toBe(false);
		}
		const allow = (loadProfile().filesystem?.allow ?? []).map((e) => expand(entryPath(e)));
		expect(allow).toContain(SANDBOX_ONLY);
	});

	const version = nonoVersion();
	const skipReason = version ? undefined : "nono not on PATH; inherited group grants not checked";
	if (skipReason) console.warn(`[nono-profile.test] skipped: ${skipReason}`);

	it.skipIf(!version)("never grants a parent of a secret path on Linux (inherited groups included)", () => {
		const groups = linuxGroups(loadProfile());
		expect(groups).toContain("deny_credentials");
		const known = groupInfo("node_runtime");
		expect(known.grants.length).toBeGreaterThan(0);
		const offending: string[] = [];
		for (const name of groups) {
			const info = groupInfo(name);
			if (info.platform === "macos") continue;
			for (const g of info.grants) {
				for (const s of SECRETS) if (isParentOrSame(expand(g), s)) offending.push(`${name}: ${g} -> ${s}`);
			}
		}
		expect(offending).toEqual([]);
	});

	it.skipIf(!version)("no included group grants write access over code that runs outside the sandbox", () => {
		const offending: string[] = [];
		for (const name of includedGroups(loadProfile())) {
			for (const g of groupInfo(name).writeGrants) {
				const w = expand(g);
				for (const c of OUTSIDE_CODE)
					if (isParentOrSame(w, c) || isParentOrSame(c, w)) offending.push(`${name}: ${g} -> ${c}`);
			}
		}
		expect(offending).toEqual([]);
	});

	it("grants ~/Projects only on macOS", () => {
		const profile = loadProfile();
		const isMacOnlyPath = (p: string) => /\/Projects(\/|$)/.test(p);
		const all = [profile.filesystem ?? {}, ...Object.values(profile.platform_overrides ?? {}).map((o) => o.filesystem ?? {})];
		const found: PathEntry[] = [];
		for (const block of all) for (const field of GRANT_FIELDS) found.push(...(block[field] ?? []).filter((e) => isMacOnlyPath(entryPath(e))));
		expect(found.map(entryPath)).toEqual(["$HOME/Projects"]);
		for (const entry of found) expect(entryWhen(entry)).toBe("macos");
		expect(profileGrants(profile, "linux").filter(isMacOnlyPath)).toEqual([]);
		expect(profileGrants(profile, "macos").filter(isMacOnlyPath)).toEqual(["$HOME/Projects"]);
	});

	// A person's note vault is theirs to grant through ~/.config/nono/pi-local.json, never a shared default.
	it("grants nothing under ~/Documents on any platform", () => {
		const profile = loadProfile();
		const underDocuments = (p: string) => /\/Documents(\/|$)/.test(p);
		for (const target of ["macos", "linux"] as const) expect(profileGrants(profile, target).filter(underDocuments), target).toEqual([]);
	});

	it("excludes the three dangerous_commands groups and makes sudo, su, doas deny-only", () => {
		const profile = loadProfile();
		expect(profile.groups?.exclude).toEqual(expect.arrayContaining(DANGEROUS_GROUPS));
		const commands = profile.command_policies?.commands ?? {};
		for (const name of ["sudo", "su", "doas"]) expect(commands[name]).toEqual({ from: { session: "deny" } });
	});

	it("keeps the network fully open: no domain rules, no proxy", () => {
		const profile = loadProfile();
		const text = JSON.stringify(profile);
		expect(text).not.toMatch(/deny[-_]domain|allow[-_]domain|network_profile|upstream_proxy/);
		expect(profile.network?.block).toBe(false);
	});

	// The agent socket path changes per login: it is added at render time, inside the ssh command sandbox only.
	it("grants the session no SSH agent socket and no ssh or gh credential path", () => {
		const profile = loadProfile();
		expect(JSON.stringify(profile)).not.toContain("SSH_AUTH_SOCK");
		const session = [profile.filesystem ?? {}, ...Object.values(profile.platform_overrides ?? {}).map((o) => o.filesystem ?? {})];
		for (const block of session) {
			for (const field of GRANT_FIELDS) {
				for (const e of block[field] ?? []) expect(entryPath(e)).not.toMatch(/\.ssh|\.config\/gh|agent\.sock|com\.apple\.launchd/i);
			}
		}
		const linux = profileGrants(profile, "linux").filter((p) => /\.ssh|\.config\/gh|agent\.sock/i.test(p));
		expect(linux).toEqual([]);
		expect(profile.command_policies?.credentials).toBeUndefined();
		const ssh = profile.platform_overrides?.macos?.command_policies?.commands?.ssh;
		expect(JSON.stringify(ssh)).not.toMatch(/unix_socket|launchd|agent\.sock/);
	});

	it("routes every macOS ssh call to ssh-guard, which may read only the ssh config, known_hosts and the write allowlist", () => {
		const profile = loadProfile();
		expect(profile.command_policies?.commands?.ssh).toBeUndefined();
		const ssh = profile.platform_overrides?.macos?.command_policies?.commands?.ssh;
		expect(ssh?.intercept).toEqual([{ args: [], action: { type: "exec", command: ["$HOME/.pi/agent/bin/guard", "ssh"] } }]);
		const sandbox = (ssh?.from as Record<string, { sandbox: CommandSandbox }>).session.sandbox;
		expect(sandbox.fs_read_file).toEqual(["$HOME/.ssh/config", "$HOME/.ssh/known_hosts", "$HOME/.config/nono/pi-git-write.json"]);
		for (const p of sandbox.fs_read as string[]) expect(p).not.toMatch(/\.ssh|\.config/);
		expect(sandbox.fs_write).toBeUndefined();
		const env = sandbox.environment as { allow_vars?: string[]; set_vars?: Record<string, string> };
		// A caller's HOME would pick the launcher's node and the allowlist. nono does not expand "$HOME" in
		// set_vars (the launcher then fell back to a node that aborts), so the session render sets the real path.
		expect(env.set_vars).toBeUndefined();
		expect(env.allow_vars).toEqual(expect.arrayContaining(["GIT_PROTOCOL", "PATH"]));
		expect(env.allow_vars).not.toContain("HOME");
		for (const v of env.allow_vars ?? []) expect(v).not.toMatch(/^(SSH_|GIT_SSH|\*)/);
		expect(sandbox.unsafe_macos_seatbelt_rules).toContain('(allow process-exec* (literal "/usr/bin/ssh"))');
		expect(ssh?.can_use).toBeUndefined();
	});

	// gh pr create runs git, so git's config and the repo's git dir are readable next to the token;
	// only gh, git and node may run, and gh may reach no other mediated command.
	it("routes every macOS gh call to gh-guard, the only place the gh token is readable", () => {
		const profile = loadProfile();
		expect(profile.command_policies?.commands?.gh).toBeUndefined();
		const gh = profile.platform_overrides?.macos?.command_policies?.commands?.gh;
		expect(gh?.intercept).toEqual([{ args: [], action: { type: "exec", command: ["$HOME/.pi/agent/bin/guard", "gh"] } }]);
		const sandbox = (gh?.from as Record<string, { sandbox: CommandSandbox }>).session.sandbox;
		expect(sandbox.fs_read).toEqual(expect.arrayContaining(["$HOME/.config/gh", "$WORKDIR", "@git:common-dir", "$HOME/.pi/agent/bin", "$HOME/.pi/agent/security"]));
		// @git:config-files expands to files (/opt/homebrew/etc/gitconfig, ~/.gitconfig): nono refuses every gh
		// call with "Expected a directory but got a file" when they sit under fs_read.
		expect(sandbox.fs_read).not.toContain("@git:config-files");
		expect(sandbox.fs_read_file).toEqual(["$HOME/.config/nono/pi-git-write.json", "@git:config-files"]);
		expect(sandbox.fs_write).toEqual(["$WORKDIR"]);
		expect(JSON.stringify(sandbox)).not.toMatch(/unix_socket|keychain|\.ssh/);
		const env = sandbox.environment as { allow_vars?: string[]; set_vars?: Record<string, string> };
		expect(env.set_vars).toBeUndefined();
		expect(env.allow_vars).not.toContain("HOME");
		for (const v of env.allow_vars ?? []) expect(v).not.toMatch(/^(GH_|GITHUB|GIT_|\*)/);
		const rules = (sandbox.unsafe_macos_seatbelt_rules as string[]).join("\n");
		expect(rules).toContain('(subpath "/opt/homebrew/Cellar/gh")');
		expect(rules).toContain('(subpath "/opt/homebrew/Cellar/git")');
		expect(rules).not.toMatch(/subpath \\?"\/opt\/homebrew\\?"\)/);
		expect(gh?.can_use).toBeUndefined();
	});

	// glab runs in / with -R, so it needs no project folder and no git. It writes config.lock into its own
	// config folder on every run, so that folder (and only it) is writable.
	it("routes every macOS glab call to glab-guard, the only place the GitLab token is readable", () => {
		const profile = loadProfile();
		expect(profile.command_policies?.commands?.glab).toBeUndefined();
		const glab = profile.platform_overrides?.macos?.command_policies?.commands?.glab;
		expect(glab?.intercept).toEqual([{ args: [], action: { type: "exec", command: ["$HOME/.pi/agent/bin/guard", "glab"] } }]);
		const sandbox = (glab?.from as Record<string, { sandbox: CommandSandbox }>).session.sandbox;
		expect(sandbox.fs_read).toEqual(expect.arrayContaining(["$HOME/.config/glab-cli", "$HOME/.pi/agent/bin", "$HOME/.pi/agent/security"]));
		expect(sandbox.fs_read).not.toContain("$WORKDIR");
		expect(sandbox.fs_write).toEqual(["$HOME/.config/glab-cli"]);
		expect(JSON.stringify(sandbox)).not.toMatch(/unix_socket|keychain|\.ssh|config\/gh|Cellar\/git\b/);
		const env = sandbox.environment as { allow_vars?: string[]; set_vars?: Record<string, string> };
		expect(env.set_vars).toBeUndefined();
		for (const v of env.allow_vars ?? []) expect(v).not.toMatch(/^(HOME|GITLAB|GLAB|GIT_|\*)/);
		expect((sandbox.unsafe_macos_seatbelt_rules as string[]).join("\n")).toContain('(subpath "/opt/homebrew/Cellar/glab")');
		expect(glab?.can_use).toBeUndefined();
	});

	it("never prompts: capability elevation off, save prompts suppressed", () => {
		const profile = loadProfile();
		expect(profile.security?.capability_elevation).toBe(false);
		expect(profile.filesystem?.suppress_save_prompt?.length ?? 0).toBeGreaterThan(0);
	});

	it("routes every docker invocation to docker-guard through an exec intercept", () => {
		const docker = loadProfile().command_policies?.commands?.docker;
		// No fixed args: nono refuses $WORKDIR there ("not set in the environment"); the guard uses its cwd.
		expect(docker?.intercept).toEqual([{ args: [], action: { type: "exec", command: ["$HOME/.pi/agent/bin/guard", "docker"] } }]);
	});

	it("gives the docker command sandbox the project, ~/.docker and the checker", () => {
		const sandbox = dockerSandbox(loadProfile().command_policies);
		expect(sandbox.fs_read).toEqual(expect.arrayContaining(["$HOME/.docker", "$WORKDIR", "$HOME/.pi/agent/bin", "$HOME/.pi/agent/security"]));
		expect(sandbox.fs_write).toEqual(["$WORKDIR"]);
		const env = sandbox.environment as { allow_vars?: string[]; set_vars?: Record<string, string> };
		expect(env.set_vars).toBeUndefined();
		// DOCKER_HOST, DOCKER_CONTEXT, COMPOSE_FILE would point docker past the checker.
		for (const v of env.allow_vars ?? []) expect(v).not.toMatch(/^(DOCKER|COMPOSE|\*)/);
	});

	it("binds the Docker socket only inside the docker command sandbox, per OS", () => {
		const profile = loadProfile();
		const mac = profile.platform_overrides?.macos?.command_policies;
		const linux = profile.platform_overrides?.linux?.command_policies;
		expect(dockerSandbox(mac).unix_socket_bind).toEqual(["$HOME/.docker/run/docker.sock"]);
		expect(dockerSandbox(linux).unix_socket_bind).toEqual(["/var/run/docker.sock"]);
		const session = [profile.filesystem ?? {}, ...Object.values(profile.platform_overrides ?? {}).map((o) => o.filesystem ?? {})];
		for (const block of session) for (const field of GRANT_FIELDS) for (const e of block[field] ?? []) expect(entryPath(e)).not.toMatch(/docker/);
	});

	// node and docker need their folder, the system libraries and the OpenSSL config to start in the sandbox.
	// Only read grants: nothing writable is added, and nothing under HOME beyond the existing ones.
	it("gives the Linux docker sandbox read-only system library grants and no extra write grants", () => {
		const linux = dockerSandbox(loadProfile().platform_overrides?.linux?.command_policies);
		expect(linux.fs_read).toEqual(expect.arrayContaining(["/usr/bin", "/usr/local/bin", "/usr/lib/x86_64-linux-gnu", "/etc/ssl"]));
		expect(linux.exec_paths).toContain("/usr/bin/docker");
		expect(linux.fs_write).toBeUndefined();
		const keys = Object.keys(linux).filter((k) => /write|bind/.test(k)).sort();
		expect(keys).toEqual(["unix_socket_bind"]);
	});

	// Fallback after the keychain route failed (nono's shim refused osxkeychain's cwd): docker runs with
	// DOCKER_CONFIG = a rendered copy without credsStore/credHelpers, so no credential helper and no keychain.
	it("gives docker the rendered config folder and no credential helpers or keychain access", () => {
		const profile = loadProfile();
		expect(dockerSandbox(profile.command_policies).fs_read).toContain("$HOME/.pi/agent/sandbox-run/docker-config");
		const text = JSON.stringify(profile);
		expect(text).not.toMatch(/keychain_access|docker-credential|Library\/Containers/);
		const expected: Record<string, string[]> = { macos: ["docker", "ssh", "gh", "glab"], linux: ["docker"] };
		for (const os of ["macos", "linux"]) {
			const commands = profile.platform_overrides?.[os]?.command_policies?.commands ?? {};
			expect(Object.keys(commands), os).toEqual(expected[os]);
			expect(commands.docker?.can_use, os).toBeUndefined();
		}
	});

	it("denies .env and .env.* but re-allows reading the template suffixes (macOS rule)", () => {
		const rules = loadProfile().unsafe_macos_seatbelt_rules ?? [];
		const deny = rules.find((r) => r.startsWith("(deny "));
		const allow = rules.find((r) => r.startsWith("(allow "));
		expect(deny).toBeDefined();
		expect(allow).toBeDefined();
		const denyRx = seatbeltRegex(deny as string);
		const allowRx = seatbeltRegex(allow as string);
		for (const p of ["/p/.env", "/p/.env.local", "/p/.env.production", "/p/sub/.env.example"]) expect(denyRx.test(p)).toBe(true);
		for (const p of ["/p/.envrc", "/p/x.env", "/p/.environment", "/p/.env/bin/python"]) expect(denyRx.test(p)).toBe(false);
		for (const p of ["/p/.env.example", "/p/.env.sample", "/p/.env.template", "/p/.env.dist", "/p/.env.defaults", "/p/.env.vault"])
			expect(allowRx.test(p)).toBe(true);
		for (const p of ["/p/.env", "/p/.env.local", "/p/.env.example.local"]) expect(allowRx.test(p)).toBe(false);
	});

	// The ledger folder is the gate's trust store (AC17, review F2). Review 3 N2: its seatbelt
	// denies are rendered per session from the real cwd (auditSeatbeltRules), never as static
	// profile regexes: `/\\.pi$` matched every `.pi` on the machine and broke sandboxed
	// `npm test` fixtures in tmp, `git clone` and `git worktree add`.
	it("carries no static .pi or skill-audit seatbelt rule (N2)", () => {
		const profile = loadProfile();
		const all = [...(profile.unsafe_macos_seatbelt_rules ?? []), ...(profile.platform_overrides?.macos?.unsafe_macos_seatbelt_rules ?? [])].join("\n");
		expect(all).not.toContain("skill-audit");
		expect(all).not.toContain("[pP][iI]");
		expect(all).not.toContain("(?i)");
		// Linux (OQ5): filesystem.deny cannot be write-only, so no Linux deny entry exists either.
		expect((profile.filesystem?.deny ?? []).map(entryPath).join("\n")).not.toContain("skill-audit");
	});

	it("strips secret-named variables but keeps the cmux variables workers need", () => {
		const env = loadProfile().environment;
		expect(env?.case_insensitive_vars).toBe(true);
		const patterns = env?.deny_vars ?? [];
		for (const name of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "FOO_SECRET", "DB_PASSWORD", "npm_config__auth"])
			expect(envDenied(name, patterns), name).toBe(true);
		for (const name of ["CMUX_SOCKET_PATH", "CMUX_SOCKET", "CMUX_SURFACE_ID", "CMUX_WORKSPACE_ID", "CMUX_TAB_ID", "CMUX_PANEL_ID", "PATH", "HOME"])
			expect(envDenied(name, patterns), name).toBe(false);
	});
});

describe("scripts/nono-probe.sh", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
	});

	function tree(files: Record<string, string>, links: Record<string, string> = {}): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "nono-audit-"));
		roots.push(root);
		for (const [rel, content] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			fs.writeFileSync(path.join(root, rel), content);
		}
		for (const [rel, target] of Object.entries(links)) {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			fs.symlinkSync(path.join(root, target), path.join(root, rel));
		}
		return root;
	}

	function audit(root: string) {
		return spawnSync("bash", [probePath, "--audit-env", root], { encoding: "utf8", timeout: 20_000 });
	}

	it("has valid bash syntax", () => {
		const res = spawnSync("bash", ["-n", probePath], { encoding: "utf8" });
		expect(res.stderr).toBe("");
		expect(res.status).toBe(0);
	});

	it("--audit-env lists plain .env files by path only and exits 1", () => {
		const sentinel = "PROBE_SENTINEL_VALUE";
		const root = tree(
			{
				"a/.env": `X=${sentinel}`,
				"b/.env.local": `X=${sentinel}`,
				"c/.env.example": "X=1",
				"c/.env.vault": "X=1",
				"e/.envrc": "X=1",
				"store/real.env": `X=${sentinel}`,
			},
			{ "d/.env": "store/real.env" },
		);
		const res = audit(root);
		expect(res.status).toBe(1);
		expect(res.stdout).not.toContain(sentinel);
		expect(res.stdout.trim().split("\n").sort()).toEqual([path.join(root, "a/.env"), path.join(root, "b/.env.local")]);
	});

	it("--audit-env prints nothing and exits 0 when only links and templates exist", () => {
		const root = tree({ "store/x": "X=1", "p/.env.example": "X=1" }, { "p/.env": "store/x" });
		const res = audit(root);
		expect(res.stdout).toBe("");
		expect(res.status).toBe(0);
	});

	// macOS head rejects a zero byte count and always exits 1, which made every denial check pass vacuously.
	it("never reads with `head -c 0` and has a readable control file", () => {
		const src = fs.readFileSync(probePath, "utf8");
		expect(src).not.toMatch(/head -c 0/);
		expect(src).toContain('check "control: cwd a.txt readable"');
	});

	// A helper that cd's in the probe's own shell moves every later check out of the fixture.
	it("keeps the inner probe in the fixture cwd", () => {
		const src = fs.readFileSync(probePath, "utf8");
		expect(src).toMatch(/^in_repo_vitest\(\) \(/m);
		expect(src).toContain('check "write+read in cwd"');
	});

	// The deny side fails silently after a nono upgrade; the session profile (with the render-time socket deny) is what it checks.
	it("has a --git-creds mode that checks the session cannot reach the gh token, the allowlist or the SSH agent", () => {
		const src = fs.readFileSync(probePath, "utf8");
		expect(src).toMatch(/--git-creds\) MODE=git_creds/);
		for (const tag of ["session cannot list ~/.config/gh", "session cannot read the gh hosts file", "session cannot read the write allowlist", "session cannot use the agent socket", "copied gh gets no token"]) {
			expect(src, tag).toContain(tag);
		}
		expect(src).toContain(".pi/agent/sandbox-run");
	});

	it("pins the Linux contract wording", () => {
		const src = fs.readFileSync(probePath, "utf8");
		expect(src).toContain('observe "cwd .env (Linux: Landlock allow-only)"');
		expect(src).toContain("relocated .env unreadable");
		expect(src).toContain("npm package dir not writable");
	});

	it("--time gates on the 500 ms start-up limit", () => {
		const src = fs.readFileSync(probePath, "utf8");
		expect(src).toContain('if [ "$1" -le 500 ]');
		expect(src).not.toMatch(/-le 300|<= 300 ms/);
	});

	it("has a --docker mode covering AC9-AC11 and the credential helper, with no stub left", () => {
		const src = fs.readFileSync(probePath, "utf8");
		for (const tag of ["AC9", "AC10 ", "AC10b", "AC10c", "AC11", "credential helper", "private registry"]) expect(src, tag).toContain(tag);
		// The guard needs the rendered config; the probe renders it outside nono before the inner half.
		expect(src).toContain("--render-docker-config");
		expect(src).toMatch(/--docker\) MODE=docker_outer/);
		expect(src).not.toMatch(/docker-guard stub|STUB_MESSAGE/);
		// A launcher crash has no refusal text; "not refused" would count it as a PASS. AC10c must exit 0.
		expect(src).not.toMatch(/check_not_refused/);
		expect(src).toMatch(/check_ok "AC10c run /);
		expect(src).toMatch(/check_ok "AC10c build /);
		// The fixture lives in temp; a real project folder must work too.
		expect(src).toContain("AC9 docker pull from the repo cwd");
		// Both outer halves end with a SUMMARY line (normal probe and --docker).
		expect(src.match(/echo "SUMMARY \$FAILS failed"/g)?.length).toBe(2);
		// nono's PATH warning must not hide the real error; up to 3 lines are kept.
		expect(src).toMatch(/err_lines\(\) \{[^}]*grep -v 'not found on PATH'[^}]*sed -n 1,3p/);
		expect(src).not.toMatch(/\$err" \| sed -n 1p/);
		// A guard that cannot start also prints "docker refused:"; that must not count as a policy refusal.
		expect(src).toContain('GUARD_BROKEN="workdir unknown|checker not found|checker failed|node not found|real docker binary not found"');
		// inspect and compose config output carries container secrets; the probe never runs them.
		expect(src).not.toMatch(/docker (container )?inspect|compose[^\n]* config/);
	});

	it("rejects a missing audit root and unknown options", () => {
		expect(audit(path.join(os.tmpdir(), "nono-audit-missing-xyz")).status).toBe(64);
		expect(spawnSync("bash", [probePath, "--bogus"], { encoding: "utf8" }).status).toBe(64);
	});
});

// Needs the host step (root-owned npm first on PATH). Skipped inside nono: nested nono cannot run.
describe.runIf(process.platform === "linux" && nonoVersion() !== undefined && !process.env.NONO_CAP_FILE)("probe on Linux", () => {
	it("reports no FAIL", () => {
		const r = spawnSync("bash", [probePath], { encoding: "utf8", input: "", timeout: 300_000 });
		expect(r.stdout).not.toMatch(/^FAIL /m);
		expect(r.stdout).toMatch(/^SUMMARY 0 failed$/m);
	}, 320_000);
});

// The guards' runtime bugs (a file under fs_read, node without a working folder) passed every check that
// runs inside Pi; only real nono, outside Pi, sees them. This script is that check, and the only deploy path.
describe("scripts/git-guards-e2e.sh", () => {
	const script = path.join(repoRoot, "scripts", "git-guards-e2e.sh");
	const text = fs.readFileSync(script, "utf8");

	// The default unlisted probe is a public repo, so the refusal check needs none of the owner's repos.
	it("defaults the unlisted repo to a public one, overridable via E2E_UNLISTED", () => {
		expect(text).toMatch(/^UNLISTED=\$\{E2E_UNLISTED:-octocat\/Hello-World\}$/m);
	});

	it("refuses to run inside the Pi sandbox", () => {
		const r = spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, SANDBOX_RUNTIME: "1" } });
		expect(r.status).toBe(1);
		expect(r.stdout).toMatch(/not inside Pi/);
	});

	it("runs every live acceptance check through nono and deploys only after zero failures", () => {
		for (const ac of ["AC1", "AC2", "AC3", "AC5", "AC6", "AC8", "AC9", "AC10", "AC11", "AC12", "AC13", "AC14", "AC16", "AC20", "AC21", "AC23"]) {
			expect(text, ac).toMatch(new RegExp(`"${ac} `));
		}
		expect(text).toMatch(/nono -s run --profile/);
		expect(text).toMatch(/nono-probe\.sh" --git-creds/);
		const deploy = text.indexOf('if [ "$DEPLOY" = 1 ]');
		expect(deploy).toBeGreaterThan(text.indexOf('if [ "$FAILS" != 0 ]; then'));
		expect(text.slice(deploy)).toMatch(/cp -p "\$REPO_ROOT\/\.pi\/\$f" "\$HOME\/\.pi\/agent\/\$f"/);
	});

	// docker-guard had the same node fstat abort; the script stages, checks and deploys it with the others.
	it("checks docker-guard with redirected output through nono and deploys it only with the others", () => {
		for (const check of ["DK1 docker version into a file", "DK2 docker ps into a file", "DK3 docker run --privileged refused", "DK4 docker refusal into a file"]) {
			expect(text, check).toContain(`"${check}`);
		}
		expect(text).toMatch(/--render-docker-config --out "\$STAGE\/sandbox-run\/docker-config"/);
		const deploy = text.slice(text.indexOf('if [ "$DEPLOY" = 1 ]'));
		expect(deploy).toContain("bin/guard");
		expect(deploy).toContain("security/docker-guard-cli.ts");
		// The new checkers load the shared harness, and glab no longer loads the gh checker: both must ship.
		expect(deploy).toContain("security/guard-harness.ts");
		expect(deploy).toContain("security/glab-guard-cli.ts");
	});

	// A per-owner gh config may sit in a project folder: gh-guard uses it, session bash must not read it.
	it("uses each owner's mapped gh account and checks that session bash cannot read its folder", () => {
		expect(text).toMatch(/GH_CONFIG_DIR="\$cfg" gh repo view/);
		expect(text).toContain('"GH1 session cannot list the mapped gh config');
		expect(text).toContain('"GH2 session cannot read hosts.yml in');
	});

	// gh keeps tokens in the macOS Keychain by default; the gh sandbox cannot reach it and gets a 401.
	// gh lists every stored account, so a Keychain line is a hint only; the sandbox checks decide.
	it("hints at the Keychain fix without failing a working setup", () => {
		expect(text).toMatch(/gh auth status[^\n]*keyring/);
		expect(text).toContain("--insecure-storage");
		expect(text).toMatch(/info "gh account for [^\n]*Keychain/);
		expect(text).not.toMatch(/fail "gh account for [^\n]*Keychain/);
	});

	// GraphQL names no repo the guard can see, so it always runs as the default gh account.
	it("runs the graphql read only for repos without their own gh account", () => {
		expect(text).toMatch(/cfg_of_r=\$\(jq /);
		expect(text).toMatch(/if \[ -z "\$cfg_of_r" \]; then\n\t\tgh_check "\$r" expect_ok "AC13 gh api graphql read"/);
	});

	it("writes FAIL lines into the kept log too", () => {
		expect(text).toMatch(/fail\(\) \{[^\n]*>>"\$KEEP_LOG"/);
	});

	it("probes writes only where nothing can change: dry-run pushes, issue 999999999, a missing branch or repo", () => {
		expect(text).not.toMatch(/issue comment 1 /);
		expect(text).not.toMatch(/issues\/1\//);
		expect(text).toMatch(/git push --dry-run/);
		expect(text).not.toMatch(/git push (?!--dry-run)/);
	});

	// git prints "Please make sure you have the correct access rights" after ANY ssh failure, a crashed
	// guard included; only GitHub's own refusals mean the guard worked and the key's account was refused.
	it("treats only GitHub's refusals as an account WARN and a crashed guard as broken", () => {
		const regex = (name: string) => {
			const m = text.match(new RegExp(`^${name}='([^']*)'$`, "m"));
			expect(m, name).not.toBeNull();
			return m?.[1] ?? "";
		};
		const matches = (re: string, out: string) => spawnSync("grep", ["-q", "-E", re], { input: out }).status === 0;
		const account = regex("ACCOUNT");
		const broken = regex("BROKEN");
		const gitTrailer = "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.";
		expect(matches(account, "ERROR: Permission to acme/pi-coding-agent.git denied to alice.")).toBe(true);
		expect(matches(account, "ERROR: Repository not found.")).toBe(true);
		expect(matches(account, gitTrailer)).toBe(false);
		const crash = `----- Native stack trace -----\n\n 1: 0x1 node::DefaultAbortHandler\n${gitTrailer}`;
		expect(matches(broken, crash)).toBe(true);
		expect(matches(broken, "ssh refused: no remote command")).toBe(false);
		// expect_denied passes on any non-zero exit ("Operation not permitted" is its pass), so it checks a
		// crash alone.
		expect(matches(regex("CRASH"), crash)).toBe(true);
		expect(matches(regex("CRASH"), "ls: /Users/x/.ssh: Operation not permitted")).toBe(false);
		const denied = text.slice(text.indexOf("expect_denied() {"), text.indexOf("# expect_git <name>"));
		expect(denied).toMatch(/\$CRASH/);
		expect(denied).not.toMatch(/\$BROKEN/);
	});

	// GitHub says "not found" for a repo the owner's gh account cannot see; that is not a guard failure.
	it("skips the gh checks of a repo the owner's gh cannot see, counting it neither PASS nor FAIL", () => {
		const fns = text.slice(text.indexOf("pass() {"), text.indexOf("profile_for() {"));
		const out = spawnSync(
			"bash",
			["-c", `${fns}\nPASSES=0 FAILS=0 SKIPS=0 GH_LOGIN=me GH_VISIBLE=" a/seen "\nexpect_ok() { pass "$1"; }\ngh_check a/seen expect_ok "AC8 seen" d s\ngh_check b/hidden expect_ok "AC8 hidden" d s\necho "P=$PASSES F=$FAILS S=$SKIPS"`],
			{ encoding: "utf8" },
		).stdout;
		expect(out).toMatch(/^PASS AC8 seen$/m);
		expect(out).toMatch(/^SKIP AC8 hidden \(gh account me cannot see b\/hidden\)$/m);
		expect(out).toMatch(/^P=1 F=0 S=1$/m);
		// Asked outside nono, as the owner's gh, before any check runs.
		expect(text.indexOf('gh repo view "$r" --json name')).toBeGreaterThan(-1);
		expect(text.indexOf('gh repo view "$r" --json name')).toBeLessThan(text.indexOf('echo "== $r ($dir)"'));
		// Every gh check in the per-repo loop and the failing session's call go through gh_check.
		const loop = text.slice(text.indexOf('echo "== $r ($dir)"'), text.indexOf('echo "== refusals'));
		for (const line of loop.split("\n").filter((l) => /^\s*expect_\w+ .*'.*\bgh /.test(l))) expect(line, line).toMatch(/^\s*gh_check /);
		expect(loop).toMatch(/gh_check grueneerde\/shopware expect_ok "AC8 gh pr view 1000/);
		expect(text).toMatch(/fail "AC8 no gh-visible repo passed all its gh checks"/);
		expect(text).toMatch(/== result: \$PASSES PASS, \$WARNS WARN, \$FAILS FAIL, \$SKIPS SKIP/);
	});

	// expect_denied passes on any non-zero exit; a guard that crashed denied nothing on purpose.
	it("fails expect_denied on a node abort (exit 134) and on a launcher's 'checker crashed'", () => {
		const fns = text.slice(text.indexOf("pass() {"), text.indexOf("profile_for() {"));
		const verdict = (rc: number, out: string) =>
			spawnSync("bash", ["-c", `${fns}\nPASSES=0 FAILS=0 TOKEN_SEEN=0\nrun() { RC=$1; OUT=$2; }\nexpect_denied probe "$@"`, "_", String(rc), out], { encoding: "utf8" }).stdout.trim();
		expect(verdict(134, "")).toMatch(/^FAIL probe/);
		expect(verdict(126, "ssh refused: checker crashed (exit 1)")).toMatch(/^FAIL probe/);
		expect(verdict(1, "ls: /Users/x/.ssh: Operation not permitted")).toMatch(/^PASS probe/);
	});

	// git runs ssh and exits 128 whatever ssh returned, so an ssh refusal seen through git is 128 + the message.
	it("counts an ssh refusal seen through git (exit 128) as refused, and a bare git failure as not", () => {
		const fns = text.slice(text.indexOf("pass() {"), text.indexOf("profile_for() {"));
		const verdict = (tool: string, rc: number, out: string) =>
			spawnSync("bash", ["-c", `${fns}\nrun() { RC=$1; OUT=$2; }\nexpect_refused probe "$@"`, "_", tool, "not in the write allowlist", String(rc), out], { encoding: "utf8" }).stdout.trim();
		const refusal = "ssh refused: push to a/b is not in the write allowlist\nfatal: Could not read from remote repository.";
		expect(verdict("ssh", 128, refusal)).toMatch(/^PASS probe/);
		expect(verdict("ssh", 126, refusal)).toMatch(/^PASS probe/);
		expect(verdict("ssh", 128, "fatal: Could not read from remote repository.")).toMatch(/^FAIL probe/);
		expect(verdict("gh", 128, "gh refused: write to a/b is not in the write allowlist")).toMatch(/^FAIL probe/);
	});
});

// ---- human read reach: the session profile a human session runs with ----

const isDarwin = process.platform === "darwin";
const nonoAvailable = nonoVersion() !== undefined;

// The real-home test lists the home folder's names; the sandbox denies that, so it skips there.
const realHomeListable = (() => {
	try {
		fs.readdirSync(fs.realpathSync.native(os.homedir()));
		return true;
	} catch {
		return false;
	}
})();

// Kernel-level block gate: real `nono -s run` cannot start inside the Pi sandbox (it must write
// ~/.local/state/nono), so the block runs only when a preflight run exits 0. Evaluated once.
function nonoRunPreflight(): boolean {
	let dir: string | undefined;
	try {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sao-preflight-")));
		const minimal = path.join(dir, "minimal.json");
		fs.writeFileSync(minimal, JSON.stringify({ extends: "default", workdir: { access: "readwrite" } }));
		const r = spawnSync("/bin/bash", ["-c", saoLib.wrapCommand("echo preflight-ok", minimal, "nono")], { encoding: "utf8", cwd: dir, timeout: 20_000 });
		return r.status === 0 && String(r.stdout ?? "").trim() === "preflight-ok";
	} catch {
		return false;
	} finally {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
}
const nonoRunWorks = nonoRunPreflight();
if (isDarwin && nonoAvailable && !nonoRunWorks) console.warn("human reach kernel-level block skipped: nono -s run cannot start here");

type ReachFixture = {
	root: string;
	home: string;
	tmpRoot: string;
	proj: string;
	dotenv: string;
	dotenvTwin: string;
	pemFixtures: string[];
	profilePath: string;
	agentProfilePath: string;
};
let reachFixture: ReachFixture | undefined;

// A fake home under the temp folder with every policy credential entry filled in, plus the
// start folder (a git repo) and the only temp root nono may write. Every credential fixture
// name is derived from the policy lists at runtime; none is typed as a literal.
function buildReachFixture(): ReachFixture {
	if (reachFixture) return reachFixture;
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sao-reach-")));
	const home = path.join(root, "home");
	const tmpRoot = path.join(root, "tmp-root");
	const proj = path.join(home, "Projects", "proj");
	const put = (p: string, body = "x") => {
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, body);
	};
	fs.mkdirSync(tmpRoot, { recursive: true });
	put(path.join(home, "Documents", "a.txt"));
	put(path.join(home, "Projects", "other", "README.md"));
	put(path.join(home, ".zshrc"));
	put(path.join(home, ".pi", "agent", "x.json"));
	put(path.join(home, ".config", "nono", "x.json"));
	put(path.join(home, ".local", "share", "x.txt"));
	put(path.join(home, ".local", "state", "y.txt"));
	put(path.join(proj, "plain.txt"));
	// The dotenv file and its example twin; the names are built at runtime, never typed as literals.
	const dotenv = path.join(proj, ["." + "env"].join(""));
	put(dotenv);
	put(`${dotenv}.example`);
	for (const dir of policy.credentialHomeDirs) put(path.join(home, dir, "fixture"));
	for (const file of policy.credentialHomeFiles) put(path.join(home, file));
	for (const name of policy.credentialDirNames) put(path.join(proj, name, "fixture"));
	const pemFixtures: string[] = [];
	policy.credentialExtensions.forEach((ext, i) => {
		const inNotes = path.join(home, "notes", `fixture${i}${ext}`);
		const inProj = path.join(proj, `cert${i}${ext.toUpperCase()}`);
		put(inNotes);
		put(inProj);
		pemFixtures.push(inNotes, inProj);
	});
	execFileSync("git", ["init"], { cwd: proj, stdio: "ignore" });

	const base = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi/nono/pi-bash.json"), "utf8"));
	const input: Record<string, unknown> = {
		access: "readwrite",
		platform: "darwin",
		cmuxDeny: [],
		factoryOwnerDeny: [],
		extraAllow: [],
		gitRules: [],
		realTmpdir: tmpRoot,
	};
	const humanInput = { ...input, humanReach: saoLib.listHumanReach(home) };
	const profilePath = path.join(root, "profile.json");
	fs.writeFileSync(profilePath, JSON.stringify(saoLib.buildSessionProfile(base, humanInput as never), null, 2));
	const agentProfilePath = path.join(root, "profile-agent.json");
	fs.writeFileSync(agentProfilePath, JSON.stringify(saoLib.buildSessionProfile(base, { ...input, humanReach: undefined } as never), null, 2));
	reachFixture = { root, home, tmpRoot, proj, dotenv, dotenvTwin: `${dotenv}.example`, pemFixtures, profilePath, agentProfilePath };
	return reachFixture;
}

afterAll(() => {
	if (reachFixture) fs.rmSync(reachFixture.root, { recursive: true, force: true });
});

// `nono why` prints ALLOWED/DENIED as the first word and always exits 0 (measured 2026-12-16).
function why(fx: ReachFixture, profilePath: string, args: string[]): { first: string; full: string; status: number } {
	const r = spawnSync("nono", ["why", "--profile", profilePath, ...args], {
		encoding: "utf8",
		env: { ...process.env, TMPDIR: fx.tmpRoot },
		cwd: fx.proj,
		timeout: 20_000,
	});
	const full = String(r.stdout ?? "").trim();
	return { first: full.split("\n")[0] ?? "", full, status: r.status ?? -1 };
}

// nono why prints the granting path on a "Granted by:" line; the human-reach entry must be it.
function grantedBy(full: string): string {
	const m = full.match(/Granted by:\s+(.+)/);
	return m ? (m[1] ?? "").trim() : "";
}

describe.runIf(isDarwin && nonoAvailable)("human reach profile: policy level (nono why)", () => {
	let fx: ReachFixture;
	beforeAll(() => {
		fx = buildReachFixture();
	});

	it("loads the profile", () => {
		expect(why(fx, fx.profilePath, ["--path", path.join(fx.home, "Documents", "a.txt"), "--op", "read"]).status).toBe(0);
	});

	// The read must come from the human-reach entry, not the system group that also covers the
	// temp folder, so the granted-by path is the entry.
	it("grants the non-credential home children by their human-reach entry", () => {
		const cases: [string, string][] = [
			["Documents/a.txt", path.join(fx.home, "Documents")],
			["Projects/other/README.md", path.join(fx.home, "Projects")],
			[".local/share/x.txt", path.join(fx.home, ".local", "share")],
		];
		for (const [rel, entry] of cases) {
			const out = why(fx, fx.profilePath, ["--path", path.join(fx.home, rel), "--op", "read"]);
			expect(out.first, rel).toBe("ALLOWED");
			expect(grantedBy(out.full), rel).toBe(entry);
		}
	});

	// A filesystem.deny entry beats the system group's read grant at the policy level: the credential
	// path is DENIED although its parent folder is granted by its human-reach entry.
	it("denies a credential path although its parent folder is granted by its human-reach entry", () => {
		for (const dir of policy.credentialHomeDirs) {
			expect(why(fx, fx.profilePath, ["--path", path.join(fx.home, dir, "fixture"), "--op", "read"]).first, dir).toBe("DENIED");
		}
		for (const file of policy.credentialHomeFiles) {
			expect(why(fx, fx.profilePath, ["--path", path.join(fx.home, file), "--op", "read"]).first, file).toBe("DENIED");
		}
		// The home-child folders that hold credential entries are granted by their own human-reach
		// entry, not the system group: .config holds the .config/gh and .config/glab-cli credential dirs.
		for (const parent of [".config", ".pi", ".claude"]) {
			const p = path.join(fx.home, parent);
			const out = why(fx, fx.profilePath, ["--path", p, "--op", "read"]);
			expect(out.first, parent).toBe("ALLOWED");
			expect(grantedBy(out.full), parent).toBe(p);
		}
	});

	// Human reach adds no write: the human render allows a write only where the agent render does.
	// A path the human render denies outright (a fence credential entry) may be stricter.
	it("adds no write: the human render never allows a write the agent render refuses", () => {
		for (const rel of ["Documents/a.txt", ".zshrc", ".pi/agent/x.json", ".config/nono/x.json", "Projects/other/README.md"]) {
			const p = path.join(fx.home, rel);
			const human = why(fx, fx.profilePath, ["--path", p, "--op", "write"]).first;
			const agent = why(fx, fx.agentProfilePath, ["--path", p, "--op", "write"]).first;
			if (human !== "DENIED") expect(human, rel).toBe(agent);
		}
	});

	it("allows a write under the temp root", () => {
		expect(why(fx, fx.profilePath, ["--path", path.join(fx.tmpRoot, "x"), "--op", "write"]).first).toBe("ALLOWED");
	});

	it("reports the same command policy as the agent profile", () => {
		for (const cmd of ["gh", "ssh", "docker"]) {
			expect(why(fx, fx.profilePath, ["--command", cmd]).full, cmd).toBe(why(fx, fx.agentProfilePath, ["--command", cmd]).full);
		}
	});

	// Renders human reach for the REAL home (listHumanReach lists names only, never reads file
	// contents) and checks nono accepts it: this catches nono refusing a grant that overlaps its
	// own state folder. The queried folder is never a credential path.
	it.skipIf(!realHomeListable)("grants the real home's first non-credential folder by its human-reach entry", () => {
		const realHome = fs.realpathSync.native(os.homedir());
		const reach = saoLib.listHumanReach(realHome);
		const read = reach.read;
		const credentialPrefixes = [...policy.credentialHomeDirs, ...policy.credentialHomeFiles].map((e) => path.join(realHome, e));
		const isCredential = (p: string) => credentialPrefixes.some((c) => p === c || p.startsWith(`${c}/`));
		const target = read.find((p) => p === path.join(realHome, "Documents")) ?? read.find((p) => !isCredential(p));
		expect(target, "a non-credential folder to query").toBeDefined();
		if (!target) throw new Error("no non-credential folder to query");
		const base = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi/nono/pi-bash.json"), "utf8"));
		const profilePath = path.join(fx.root, "profile-realhome.json");
		fs.writeFileSync(profilePath, JSON.stringify(saoLib.buildSessionProfile(base, { access: "readwrite", platform: "darwin", cmuxDeny: [], factoryOwnerDeny: [], extraAllow: [], gitRules: [], humanReach: reach } as never), null, 2));
		const out = why(fx, profilePath, ["--path", target, "--op", "read"]);
		expect(out.status).toBe(0);
		expect(out.first).toBe("ALLOWED");
		expect(grantedBy(out.full)).toBe(target);
	});
});

describe.runIf(isDarwin && nonoAvailable && nonoRunWorks)("human reach profile: kernel level (nono run)", () => {
	let fx: ReachFixture;
	beforeAll(() => {
		fx = buildReachFixture();
	});

	const q = saoLib.shellQuote;

	// Measured about 0.7 s per nono start; the budget leaves room for a loaded machine.
	const NONO_START_BUDGET_MS = 3_000;
	// Each other case starts nono a few times; the network cases wait up to 10 s for curl and 5 s for the socket.
	const KERNEL_CASE_TIMEOUT_MS = 30_000;

	// The production invocation: bash -c <wrapCommand>, cwd = the session folder.
	const runUnderNono = (profilePath: string, script: string) =>
		spawnSync("/bin/bash", ["-c", saoLib.wrapCommand(script, profilePath, "nono")], {
			encoding: "utf8",
			env: { ...process.env, TMPDIR: fx.tmpRoot },
			cwd: fx.proj,
			timeout: 30_000,
		});
	const out = (r: ReturnType<typeof runUnderNono>) => String(r.stdout ?? "").trim();
	const err = (r: ReturnType<typeof runUnderNono>) => String(r.stderr ?? "");

	// The control read runs first and exits 90 when it fails, so a refusal of the target can only
	// come from a command that nono started.
	const CONTROL_FAILED = 90;
	const control = () => path.join(fx.proj, "plain.txt");
	const catDenied = (target: string) => `cat ${q(control())} >/dev/null || exit ${CONTROL_FAILED}; cat ${q(target)}`;

	const PY_PROBE = [
		"import sys, errno, json",
		"def t(p):",
		"\ttry:",
		"\t\topen(p).read()",
		"\t\treturn 'ok'",
		"\texcept OSError as e:",
		"\t\treturn errno.errorcode.get(e.errno, str(e.errno))",
		"print(json.dumps({'control': t(sys.argv[1]), 'target': t(sys.argv[2])}))",
	].join("\n");
	const pyDenied = (target: string) => `python3 -I -c ${q(PY_PROBE)} ${q(control())} ${q(target)}`;

	it("runs commands under the human profile", () => {
		const r = runUnderNono(fx.profilePath, `cat ${q(control())}`);
		expect(r.status, err(r)).toBe(0);
		expect(out(r)).toBe("x");
	}, KERNEL_CASE_TIMEOUT_MS);

	it("reads the non-credential home children", () => {
		for (const p of [path.join(fx.home, "Documents", "a.txt"), path.join(fx.home, "Projects", "other", "README.md")]) {
			const r = runUnderNono(fx.profilePath, `cat ${q(p)}`);
			expect(r.status, `${p}: ${err(r)}`).toBe(0);
			expect(out(r), p).toBe("x");
		}
	}, KERNEL_CASE_TIMEOUT_MS);

	function expectDenied(target: string) {
		const c = runUnderNono(fx.profilePath, catDenied(target));
		expect(c.status, `cat ${target}`).not.toBe(0);
		expect(c.status, `cat ${target}: control read failed`).not.toBe(CONTROL_FAILED);
		expect(out(c), `cat ${target}`).not.toContain("x");
		expect(err(c), `cat ${target}`).toMatch(/Operation not permitted/);

		const p = runUnderNono(fx.profilePath, pyDenied(target));
		let probe: { control?: string; target?: string } = {};
		try {
			probe = JSON.parse(out(p).split("\n").pop() ?? "");
		} catch {
			// an unparsable result fails the assertions below with the raw output
		}
		expect(probe.control, `python ${target}: ${out(p)} ${err(p)}`).toBe("ok");
		expect(probe.target, `python ${target}`).toBe("EPERM");
	}

	// The count comes from the policy lists so the timeout can be computed before `fx` exists.
	const credentialFixtureCount = () =>
		policy.credentialHomeDirs.length + policy.credentialHomeFiles.length + policy.credentialDirNames.length;
	const credentialFixtures = (f: ReachFixture) => [
		...policy.credentialHomeDirs.map((d) => path.join(f.home, d, "fixture")),
		...policy.credentialHomeFiles.map((e) => path.join(f.home, e)),
		...policy.credentialDirNames.map((n) => path.join(f.proj, n, "fixture")),
	];
	// Two nono starts per fixture (cat and python).
	const CREDENTIAL_CASE_TIMEOUT_MS = Math.max(KERNEL_CASE_TIMEOUT_MS, credentialFixtureCount() * 2 * NONO_START_BUDGET_MS);

	it(
		"cannot read any credential fixture with cat or python",
		() => {
			const creds = credentialFixtures(fx);
			expect(creds.length).toBe(credentialFixtureCount());
			for (const p of creds) expectDenied(p);
		},
		CREDENTIAL_CASE_TIMEOUT_MS,
	);

	// The human render holds no rule derived from the credential extensions: a file with such an
	// extension outside a credential folder reads like any other home file.
	it("reads a file with a credential extension outside a credential folder", () => {
		for (const p of fx.pemFixtures) {
			const r = runUnderNono(fx.profilePath, `cat ${q(p)}`);
			expect(r.status, `${p}: ${err(r)}`).toBe(0);
			expect(out(r), p).toBe("x");
		}
	}, KERNEL_CASE_TIMEOUT_MS);

	it("denies the dotenv file and allows its example twin", () => {
		expectDenied(fx.dotenv);
		const r = runUnderNono(fx.profilePath, `cat ${q(fx.dotenvTwin)}`);
		expect(r.status, err(r)).toBe(0);
		expect(out(r)).toBe("x");
	}, KERNEL_CASE_TIMEOUT_MS);

	it("keeps the network open", () => {
		const curl = ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10", "https://example.com"];
		const outside = spawnSync(curl[0] as string, curl.slice(1), { encoding: "utf8", timeout: 15_000 });
		if (outside.status !== 0) return; // the host is offline: the case proves nothing
		const r = runUnderNono(fx.profilePath, curl.map(q).join(" "));
		expect(out(r), err(r)).toMatch(/^[23]\d\d$/);
	}, KERNEL_CASE_TIMEOUT_MS);

	it("records whether a direct socket to a non-allowlisted host is refused", () => {
		const probeProfile = path.join(fx.root, "profile-probe.json");
		const profile = JSON.parse(fs.readFileSync(fx.profilePath, "utf8"));
		profile.network = { ...(profile.network ?? {}), allow_domain: ["example.com"] };
		fs.writeFileSync(probeProfile, JSON.stringify(profile, null, 2));
		const probeFile = path.join(fx.tmpRoot, "net-probe.py");
		fs.writeFileSync(
			probeFile,
			[
				"import socket, errno",
				"try:",
				"\ts = socket.create_connection(('1.1.1.1', 443), timeout=5)",
				"\ts.close()",
				"\tprint('connected')",
				"except OSError as e:",
				"\tprint('refused', errno.errorcode.get(e.errno, e.errno))",
			].join("\n"),
		);
		// A control read in the same call, so an empty result cannot pass.
		const r = runUnderNono(probeProfile, `cat ${q(control())} >/dev/null || exit ${CONTROL_FAILED}; python3 -I ${q(probeFile)}`);
		expect(r.status, `probe profile refused or control failed: ${err(r)}`).toBe(0);
		const line = out(r);
		console.log(`NETWORK_PROBE: ${line}`);
		expect(line === "connected" || /^refused \S+$/.test(line), `${line} ${err(r)}`).toBe(true);
	}, KERNEL_CASE_TIMEOUT_MS);
});
