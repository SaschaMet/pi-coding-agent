import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
	platform_overrides?: Record<string, { filesystem?: Record<string, PathEntry[] | undefined>; command_policies?: CommandPolicies }>;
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
	return new RegExp(m[1]);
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

	it("never grants write access over code that runs outside the sandbox", () => {
		const profile = loadProfile();
		const writable = [profile.filesystem ?? {}, profile.platform_overrides?.linux?.filesystem ?? {}].flatMap((b) =>
			WRITE_FIELDS.flatMap((f) => (b[f] ?? []).map((e) => expand(entryPath(e)))),
		);
		const offending = writable.flatMap((w) =>
			OUTSIDE_CODE.filter((c) => isParentOrSame(w, c) || isParentOrSame(c, w)).map((c) => `${w} -> ${c}`),
		);
		expect(offending).toEqual([]);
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

	it.skipIf(!version)("passes nono profile validate", () => {
		const res = spawnSync("nono", ["profile", "validate", profilePath], { encoding: "utf8", timeout: 20_000 });
		expect(`${res.status} ${res.stderr}`.trim()).toMatch(/^0\b/);
	});

	it("grants ~/Projects and the vault only on macOS", () => {
		const profile = loadProfile();
		const isMacOnlyPath = (p: string) => /\/Projects(\/|$)|\/Documents\/Documents(\/|$)/.test(p);
		const all = [profile.filesystem ?? {}, ...Object.values(profile.platform_overrides ?? {}).map((o) => o.filesystem ?? {})];
		const found: PathEntry[] = [];
		for (const block of all) for (const field of GRANT_FIELDS) found.push(...(block[field] ?? []).filter((e) => isMacOnlyPath(entryPath(e))));
		expect(found.map(entryPath).sort()).toEqual(["$HOME/Documents/Documents", "$HOME/Projects"]);
		for (const entry of found) expect(entryWhen(entry)).toBe("macos");
		expect(profileGrants(profile, "linux").filter(isMacOnlyPath)).toEqual([]);
		expect(profileGrants(profile, "macos").filter(isMacOnlyPath).sort()).toEqual(["$HOME/Documents/Documents", "$HOME/Projects"]);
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

	it("grants no SSH agent socket", () => {
		const profile = loadProfile();
		expect(JSON.stringify(profile)).not.toContain("SSH_AUTH_SOCK");
		const sockets = profileGrants(profile, "macos")
			.concat(profileGrants(profile, "linux"))
			.filter((p) => /ssh|agent\.sock/i.test(p));
		expect(sockets).toEqual([]);
		expect(profile.command_policies?.credentials).toBeUndefined();
	});

	it("never prompts: capability elevation off, save prompts suppressed", () => {
		const profile = loadProfile();
		expect(profile.security?.capability_elevation).toBe(false);
		expect(profile.filesystem?.suppress_save_prompt?.length ?? 0).toBeGreaterThan(0);
	});

	it("routes every docker invocation to docker-guard through an exec intercept", () => {
		const docker = loadProfile().command_policies?.commands?.docker;
		// No fixed args: nono refuses $WORKDIR there ("not set in the environment"); the guard uses its cwd.
		expect(docker?.intercept).toEqual([{ args: [], action: { type: "exec", command: ["$HOME/.pi/agent/bin/docker-guard"] } }]);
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
		for (const os of ["macos", "linux"]) {
			const commands = profile.platform_overrides?.[os]?.command_policies?.commands ?? {};
			expect(Object.keys(commands), os).toEqual(["docker"]);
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
