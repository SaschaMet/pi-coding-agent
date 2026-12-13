import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as sb from "../.pi/extensions/lib/sandbox-bash.ts";
import { policy } from "../.pi/security/policy.ts";

// Step 4b — the write fence: `buildFenceProfile` (pure render) and `prepareFence` (the
// per-call runner) in .pi/extensions/lib/sandbox-bash.ts, plus the base profile
// .pi/nono/pi-mandate.json. Tests first: in RED the exports do not exist, so groups 1-3
// fail on "is not a function" / undefined; group 4 (real `nono run`) skips inside the
// sandboxed gate (SANDBOX_RUNTIME=1) and runs only outside it — the morning live probe
// covers the network cases (gh, a real SSH fetch, the socket SKIP conditions) this file
// cannot and must not run.
//
// Contract pins the GREEN step must satisfy, beyond the signatures in the task:
// - `prepareFence(input, io?)` — io carries only `{ platform?: NodeJS.Platform }`
//   (default `process.platform`); every other seam is the environment, as for the rest
//   of the repo: `PI_CODING_AGENT_DIR` pins the agent dir (the getAgentDir() resolver
//   sandboxed bash uses — the rendered profile lands in `<agentDir>/sandbox-run/`), and
//   the base profile is found NEXT TO `defaultBaseProfilePath()` — `PI_NONO_PROFILE`
//   pins it for tests exactly the way pi-bash.json is pinned, so production reads
//   `<repo>/.pi/nono/pi-mandate.json`.
// - `buildFenceProfile(base, input)` — input `{ top, cwd, variant, env }`; no writes; it
//   runs `git rev-parse` on top itself (a top that is not a checkout is prepareFence's
//   fail-closed case). `home` comes from HOME (os.homedir() / the input env), so the
//   nono-why group renders with a TEMP home and no real home path is ever touched.
// - The net exceptions are the ones the probe pinned in round 2
//   (lead-q-fence-profile-notes.md): `filesystem.read` for ~/.config/gh and
//   ~/.local/state/gh, `read_file` + `bypass_protection` for ~/.ssh/config and
//   ~/.ssh/known_hosts (bypass_protection lifts nono's required deny_credentials group
//   deny for exactly those two files — key files stay denied), `SSH_AUTH_SOCK` in
//   `environment.set_vars`, and the agent socket's Seatbelt read allow for the connect
//   (route-independent). plain has none of them.
// - `FENCE_SOCKET_ROUTE` ("general" | "named", default "named") picks the Unix-socket deny
//   route; the named route is the live probe's verdict (the general deny broke gh's connection
//   to api.github.com), and the route-dependent assertions below stay conditional on it.
// - The rule helpers the probe driver had to inline (writeDeny/readWriteDeny,
//   seatbeltRegexEscape) are exported and used, not copied.

const NOTES_BASE: Record<string, unknown> = {
	extends: "default",
	meta: {
		name: "pi-mandate",
		version: "1.0.0",
		description:
			"Write fence for orchestrator-mandate commands: sandboxed-bash reads and network; writes only in the call's git checkout and temp folders. No command policies: gh, ssh and docker run raw. Per-call parts (the checkout, git/audit/.claude denies, credentials, sockets, the agent socket) are added by runInFence.",
	},
	workdir: { access: "readwrite" },
	security: { capability_elevation: false, signal_mode: "isolated" },
	groups: {
		include: ["git_config"],
		exclude: [
			"dangerous_commands",
			"dangerous_commands_macos",
			"dangerous_commands_linux",
			"user_caches_linux",
			"user_caches_macos",
		],
	},
	filesystem: {
		allow: ["$TMPDIR", "/tmp", "/private/tmp"],
		read: [
			{ path: "$HOME/Projects", when: "macos" },
			{ path: "$HOME/Library/Preferences", when: "macos" },
		],
		deny: [
			"$HOME/.pi/agent/auth.json",
			"$HOME/.pi/agent/models.json",
			"$HOME/.claude/.credentials.json",
		],
	},
	environment: {
		case_insensitive_vars: true,
		deny_vars: [
			"*TOKEN*",
			"*SECRET*",
			"*PASSWORD*",
			"*PASSWD*",
			"*API_KEY*",
			"*_KEY",
			"*CREDENTIAL*",
			"*AUTH*",
		],
		set_vars: { GRAPHIFY_SKIP_HOOK: "1" },
	},
	network: { block: false },
	unsafe_macos_seatbelt_rules: [
		'(deny file-read-data file-write* (regex #"/\\.env(\\.[^/]+)?$"))',
		'(allow file-read-data (regex #"/\\.env\\.(example|sample|template|dist|defaults|vault)$"))',
	],
};

const BASE_RULES = NOTES_BASE.unsafe_macos_seatbelt_rules as string[];
// The notes' extras on top of the policy credential lists (lead-q-fence-profile-notes.md).
const NOTES_CREDENTIAL_DIRS = [
	".netrc",
	".docker",
	".git-credentials",
	".config/nono",
	".config/orca",
	".orca",
	".local/state/nono",
	"Library/Keychains",
	".pi/agent/sandbox-run",
	".pi/agent/sessions",
];

const GIT_IDENTITY = [
	"-c",
	"user.name=fence",
	"-c",
	"user.email=fence@test",
	"-c",
	"commit.gpgsign=false",
	"-c",
	"core.hooksPath=/dev/null",
];

function git(cwd: string, ...args: string[]) {
	return spawnSync("git", [...GIT_IDENTITY, ...args], { cwd, encoding: "utf8", timeout: 20000 });
}

function initRepo(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	if (git(dir, "init", "-q").status !== 0) throw new Error(`git init failed for ${dir}`);
	fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
	if (git(dir, "add", "-A").status !== 0) throw new Error("git add failed");
	if (git(dir, "commit", "-qm", "fixture").status !== 0) throw new Error("git commit failed");
	return fs.realpathSync(dir);
}

// The temp home carries every folder the base profile and the git_config group grant, so
// nono can canonicalize the grants at load with HOME pointed here — the round-2 finding.
function makeHome(base: string): string {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(base, "home-")));
	for (const dir of ["Projects", "Library/Preferences", ".config/gh", ".config/git", ".local/state/gh", ".ssh"]) {
		fs.mkdirSync(path.join(home, dir), { recursive: true });
	}
	fs.writeFileSync(path.join(home, ".gitconfig"), "# fixture\n");
	fs.writeFileSync(path.join(home, ".gitignore_global"), "# fixture\n");
	fs.writeFileSync(path.join(home, ".ssh", "config"), "# fixture\n");
	fs.writeFileSync(path.join(home, ".ssh", "known_hosts"), "# fixture\n");
	return home;
}

// A temp agent dir (PI_CODING_AGENT_DIR) and a temp nono folder whose pi-mandate.json the
// runner reads (found next to PI_NONO_PROFILE, like pi-bash.json).
function makeAgentAndBase(base: string): { agentDir: string; baseDir: string } {
	const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(base, "agent-")));
	const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(base, "nono-")));
	fs.writeFileSync(path.join(baseDir, "pi-bash.json"), `${JSON.stringify({ meta: { name: "pi-bash" } })}\n`);
	fs.writeFileSync(path.join(baseDir, "pi-mandate.json"), `${JSON.stringify(NOTES_BASE, null, 2)}\n`);
	return { agentDir, baseDir };
}

// ---- env pinning: every mutation goes through here and is restored after each test ----
const savedEnv: Record<string, string | undefined> = {};
function pinEnv(vars: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(vars)) {
		if (!(key in savedEnv)) savedEnv[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}
afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	// the register is kept (not cleared): a suite that pinned in beforeAll re-pins in
	// beforeEach, and every afterEach restores the FIRST recorded value.
});

// ---- Seatbelt rule helpers: parse a rule, decide the final verdict like Seatbelt ----
// (the LAST matching rule wins — that is what makes deny-then-exception safe).
const RULE_RE = /^\((deny|allow) ((?:file-read-data |file-read\* |file-write\* )+)\(regex #"(.*?)"\)\)$/;
interface FileRule {
	verb: "deny" | "allow";
	ops: string;
	re: RegExp;
}
function fileRules(rules: readonly string[]): FileRule[] {
	const out: FileRule[] = [];
	for (const rule of rules) {
		const match = RULE_RE.exec(rule);
		if (match) out.push({ verb: match[1] as "deny" | "allow", ops: match[2], re: new RegExp(match[3]) });
	}
	return out;
}
function verdict(rules: readonly string[], target: string, kind: "read" | "write"): "allow" | "deny" | undefined {
	let result: "allow" | "deny" | undefined;
	for (const rule of fileRules(rules)) {
		if (!rule.re.test(target)) continue;
		if (kind === "read" && !rule.ops.includes("file-read")) continue;
		if (kind === "write" && !rule.ops.includes("file-write")) continue;
		result = rule.verb === "allow" ? "allow" : "deny";
	}
	return result;
}
function fsDenyEntries(profile: Record<string, unknown>): string[] {
	const filesystem = profile.filesystem as Record<string, unknown> | undefined;
	const deny = filesystem?.deny;
	return Array.isArray(deny) ? (deny.filter((e): e is string => typeof e === "string")) : [];
}
function fsDenied(profile: Record<string, unknown>, target: string): boolean {
	return fsDenyEntries(profile).some((entry) => target === entry || target.startsWith(entry.endsWith("/") ? entry : `${entry}/`));
}
const asStrings = (value: unknown): string[] => (Array.isArray(value) ? (value.filter((e): e is string => typeof e === "string")) : []);
const rulesOf = (profile: Record<string, unknown>): string[] => asStrings(profile.unsafe_macos_seatbelt_rules);

// The single-quoted command of the run line, decoded back: the canonical escape ('\'')
// is its own inverse, and bash confirms it below (printf prints the decoded word).
function commandFromShellCommand(shellCommand: string): string | undefined {
	const marker = "/bin/bash -c ";
	const index = shellCommand.lastIndexOf(marker);
	if (index < 0) return undefined;
	const tail = shellCommand.slice(index + marker.length);
	if (!tail.startsWith("'") || !tail.endsWith("'")) return undefined;
	return tail.slice(1, -1).replaceAll("'\\''", "'");
}
function profilePathFromShellCommand(shellCommand: string): string {
	const match = /--profile '([^']+)'/.exec(shellCommand);
	if (!match) throw new Error(`no --profile argument in: ${shellCommand}`);
	return match[1];
}
const sha256 = (target: string): string => crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");

// ---------------------------------------------------------------------------
// Group 1 — buildFenceProfile (pure render)
// ---------------------------------------------------------------------------
describe("buildFenceProfile (pure render)", () => {
	let base: string;
	let home: string;
	let agentDir: string;
	let baseDir: string;
	let A: string;

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandate-fence-")));
		home = makeHome(base);
		({ agentDir, baseDir } = makeAgentAndBase(base));
		A = initRepo(path.join(home, "Projects", "A"));
		pinEnv({ HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_NONO_PROFILE: path.join(baseDir, "pi-bash.json") });
	});

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("the repo ships the base profile from the notes (.pi/nono/pi-mandate.json)", () => {
		const repoBase = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".pi", "nono", "pi-mandate.json");
		expect(JSON.parse(fs.readFileSync(repoBase, "utf8"))).toEqual(NOTES_BASE);
	});

	it("write reach is exactly the temp folders plus top (no caches)", () => {
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		const allow = asStrings((profile.filesystem as Record<string, unknown>).allow);
		expect(new Set(allow)).toEqual(new Set(["$TMPDIR", "/tmp", "/private/tmp", A]));
		for (const entry of allow) expect(entry).not.toMatch(/cache/i);
	});

	it("a linked worktree adds exactly the linked git paths to the write reach", () => {
		const w = path.join(A, ".worktrees", "w");
		expect(git(A, "worktree", "add", "-q", "-b", "handsoff/w", w).status).toBe(0);
		// The dry fixture sits under the real TMPDIR, where linkedWorktreeGitWrites
		// fail-closes; a fake TMPDIR outside the repo lets the linked paths through.
		const fakeTmp = path.join(base, "fake-tmp");
		pinEnv({ TMPDIR: fakeTmp });
		const revParse = spawnSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
			{ cwd: w, encoding: "utf8", timeout: 20000 },
		);
		const linked = sb.linkedWorktreeGitWrites(revParse.stdout, { cwd: w, home, tmpdir: fakeTmp });
		expect(linked.allowWrite.length).toBeGreaterThan(0);
		const profile = sb.buildFenceProfile(NOTES_BASE, {
			top: w,
			cwd: w,
			variant: "plain",
			env: { HOME: home, PATH: process.env.PATH ?? "", TMPDIR: fakeTmp },
		});
		const allow = asStrings((profile.filesystem as Record<string, unknown>).allow);
		expect(new Set(allow)).toEqual(new Set(["$TMPDIR", "/tmp", "/private/tmp", w, ...linked.allowWrite]));
	});

	it("carries every in-checkout deny: the git rules, the audit rules, .claude, and the base .env pair", () => {
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		const revParse = spawnSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
			{ cwd: A, encoding: "utf8", timeout: 20000 },
		);
		const lines = revParse.stdout.trim().split("\n");
		const common = sb.canonicalPath(lines[1]);
		const main = fs.lstatSync(path.join(A, ".git")).isDirectory() && sb.canonicalPath(path.join(A, ".git")) === common;
		const literals = sb.gitPointerLiterals(common) ?? [];
		const gitRules = sb.gitWriteDenyRules({ top: A, common, main, literals }) ?? [];
		const auditRules = sb.auditSeatbeltRules(sb.canonicalPath(A), agentDir) ?? [];
		const rules = rulesOf(profile);
		expect(rules).toEqual(expect.arrayContaining([...BASE_RULES, ...gitRules, ...auditRules, sb.claudeWriteDenyRule(A)]));
	});

	it("the .claude deny covers .claude at any depth under top and nothing else it should not", () => {
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		const claude = sb.claudeWriteDenyRule(A);
		const match = RULE_RE.exec(claude);
		expect(match).not.toBeNull();
		const re = new RegExp(match![3]);
		expect(re.test(`${A}/.claude/settings.json`)).toBe(true);
		expect(re.test(`${A}/sub/dir/.claude/hooks`)).toBe(true);
		// Not the full grantWriteDenyRule: .git objects, refs and the index stay writable.
		expect(re.test(`${A}/.git/objects/pack-x`)).toBe(false);
		expect(re.test(`${A}/.git/refs/heads/main`)).toBe(false);
		expect(re.test(`${A}/.git/index`)).toBe(false);
		// And no write deny anywhere in the profile may close them either.
		const rules = rulesOf(profile);
		for (const target of [`${A}/.git/objects/pack-x`, `${A}/.git/refs/heads/main`, `${A}/.git/index`]) {
			expect(verdict(rules, target, "write")).toBeUndefined();
		}
	});

	it("denies the cmux, Docker and tmux sockets", () => {
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		const rules = rulesOf(profile);
		const cmux = sb.cmuxSocketDeny({ PATH: process.env.PATH ?? "" });
		for (const entry of cmux) expect(fsDenyEntries(profile)).toContain(entry);
		const uid = process.getuid?.() ?? 0;
		const sockets = [
			path.join(home, ".docker", "run", "docker.sock"),
			"/private/var/run/docker.sock",
			"/var/run/docker.sock",
			path.join(home, ".orbstack", "run", "docker.sock"),
			path.join(home, ".colima", "default", "docker.sock"),
			`/private/tmp/tmux-${uid}/default`,
			`/tmp/tmux-${uid}/other`,
			path.join(home, ".screen", "x"),
		];
		for (const socket of sockets) {
			expect(verdict(rules, socket, "read") === "deny" || verdict(rules, socket, "write") === "deny" || fsDenied(profile, socket)).toBe(true);
		}
	});

	it("plain has no gh, ssh or agent exception anywhere", () => {
		const env = { HOME: home, PATH: process.env.PATH ?? "" };
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env });
		const filesystem = profile.filesystem as Record<string, unknown>;
		const homePaths = [path.join(home, ".config", "gh"), path.join(home, ".local", "state", "gh"), path.join(home, ".ssh", "config"), path.join(home, ".ssh", "known_hosts")];
		expect(asStrings(filesystem.read)).not.toContain(path.join(home, ".config", "gh"));
		for (const p of homePaths) {
			expect(asStrings(filesystem.read)).not.toContain(p);
			expect(asStrings(filesystem.read_file)).not.toContain(p);
			expect(asStrings(filesystem.bypass_protection)).not.toContain(p);
		}
		expect((profile.environment as Record<string, unknown>).set_vars).not.toHaveProperty("SSH_AUTH_SOCK");
		const rules = rulesOf(profile);
		expect(verdict(rules, path.join(home, ".ssh", "config"), "read")).toBe("deny");
		expect(verdict(rules, path.join(home, ".ssh", "known_hosts"), "read")).toBe("deny");
		expect(verdict(rules, path.join(home, ".config", "gh", "hosts.yml"), "read")).toBe("deny");
		expect(verdict(rules, path.join(home, ".config", "gh", "hosts.yml"), "write")).toBe("deny");
		expect(rules.some((rule) => rule.includes("network-outbound") && rule.startsWith("(allow"))).toBe(false);
		// the full agent deny list is present
		const agent = sb.sshAgentAccess(env);
		for (const entry of agent.deny) expect(fsDenyEntries(profile)).toContain(entry);
	});

	it("net has every gh, ssh and agent exception from the notes", async () => {
		// A real bound socket makes the agent deterministic: sshAgentAccess picks
		// SSH_AUTH_SOCK first, and the socket is owned by this process.
		const sockPath = path.join(base, "agent.sock");
		const server = net.createServer();
		await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
		try {
			const env = { HOME: home, PATH: process.env.PATH ?? "", SSH_AUTH_SOCK: sockPath };
			const agent = sb.sshAgentAccess(env);
			expect(agent.socket).toBeDefined();
			const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "net", env });
			const filesystem = profile.filesystem as Record<string, unknown>;
			expect(asStrings(filesystem.read)).toEqual(expect.arrayContaining([path.join(home, ".config", "gh"), path.join(home, ".local", "state", "gh")]));
			const sshFiles = [path.join(home, ".ssh", "config"), path.join(home, ".ssh", "known_hosts")];
			expect(asStrings(filesystem.read_file)).toEqual(sshFiles);
			expect(asStrings(filesystem.bypass_protection)).toEqual(sshFiles);
			expect((profile.environment as Record<string, unknown>).set_vars).toMatchObject({ SSH_AUTH_SOCK: agent.socket });
			const rules = rulesOf(profile);
			// deny first, exception after: the last matching rule allows the two files, never a key.
			expect(verdict(rules, path.join(home, ".ssh", "config"), "read")).toBe("allow");
			expect(verdict(rules, path.join(home, ".ssh", "known_hosts"), "read")).toBe("allow");
			expect(verdict(rules, path.join(home, ".ssh", "id_ed25519"), "read")).toBe("deny");
			expect(verdict(rules, path.join(home, ".config", "gh", "hosts.yml"), "read")).toBe("allow");
			expect(verdict(rules, path.join(home, ".config", "gh", "hosts.yml"), "write")).toBe("deny");
			// the socket route: named control-socket denies, no general outbound deny
			if (sb.FENCE_SOCKET_ROUTE === "named") {
				expect(rules.some((rule) => rule === '(deny network-outbound (regex #"^/"))')).toBe(false);
				const cmux = sb.cmuxSocketDeny(env);
				for (const entry of cmux) expect(fsDenyEntries(profile)).toContain(entry);
				const uid = process.getuid?.() ?? 0;
				const namedSockets = [
					path.join(home, ".docker", "run", "docker.sock"),
					"/private/var/run/docker.sock",
					"/var/run/docker.sock",
					path.join(home, ".orbstack", "run", "docker.sock"),
					path.join(home, ".colima", "default", "docker.sock"),
					`/private/tmp/tmux-${uid}/default`,
					`/tmp/tmux-${uid}/other`,
					path.join(home, ".screen", "x"),
				];
				for (const socket of namedSockets) {
					expect(verdict(rules, socket, "read") === "deny" || verdict(rules, socket, "write") === "deny" || fsDenied(profile, socket)).toBe(true);
				}
				// the chosen agent socket stays readable for the connect; other agent sockets stay denied
				expect(rules.some((rule) => rule.startsWith("(allow file-read*") && RULE_RE.test(rule) && new RegExp(RULE_RE.exec(rule)![3]).test(agent.socket!))).toBe(true);
				const others = agent.deny.filter((entry) => !(agent.socket === entry || agent.socket!.startsWith(entry.endsWith("/") ? entry : `${entry}/`)));
				for (const entry of others) expect(fsDenied(profile, entry)).toBe(true);
			} else {
				const general = rules.indexOf('(deny network-outbound (regex #"^/"))');
				expect(general).toBeGreaterThanOrEqual(0);
				const allow = rules.indexOf(`(allow network-outbound (literal "${agent.socket}"))`);
				expect(allow).toBeGreaterThan(general);
				expect(rules.some((rule) => rule.startsWith("(allow file-read*") && RULE_RE.test(rule) && new RegExp(RULE_RE.exec(rule)![3]).test(agent.socket!))).toBe(true);
			}
			// every agent deny entry is kept except the one covering the chosen socket
			for (const entry of agent.deny) {
				const covers = agent.socket === entry || agent.socket!.startsWith(entry.endsWith("/") ? entry : `${entry}/`);
				expect(fsDenyEntries(profile).includes(entry)).toBe(!covers);
			}
		} finally {
			server.close();
			fs.rmSync(sockPath, { force: true });
		}
	});

	it("credential denies: every policy and notes credential path stays closed in plain", () => {
		const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		const rules = rulesOf(profile);
		const dirs = [...policy.credentialHomeDirs, ...NOTES_CREDENTIAL_DIRS];
		for (const rel of dirs) {
			expect(verdict(rules, path.join(home, ...rel.split("/"), "x"), "read")).toBe("deny");
			expect(verdict(rules, path.join(home, ...rel.split("/"), "x"), "write")).toBe("deny");
		}
		for (const rel of policy.credentialHomeFiles) {
			expect(verdict(rules, path.join(home, ...rel.split("/")), "read")).toBe("deny");
		}
	});

	it("deny_vars is present, no command policies, network stays open", () => {
		for (const variant of ["plain", "net"] as const) {
			const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant, env: { HOME: home, PATH: process.env.PATH ?? "" } });
			expect((profile.environment as Record<string, unknown>).deny_vars).toEqual((NOTES_BASE.environment as Record<string, unknown>).deny_vars);
			expect(profile).not.toHaveProperty("command_policies");
			expect(profile).not.toHaveProperty("platform_overrides");
			expect(profile.network).toEqual({ block: false });
			expect((profile.meta as Record<string, unknown>).name).toBe(`pi-mandate-fence-${variant}`);
		}
	});

	it("a snapshot file is readable by its exact path and in no write grant", () => {
		const snapshot = path.join(home, ".config", "pi", "mandate-snapshots", "abc123.sh");
		fs.mkdirSync(path.dirname(snapshot), { recursive: true });
		fs.writeFileSync(snapshot, "true\n");
		for (const variant of ["plain", "net"] as const) {
			const profile = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant, env: { HOME: home, PATH: process.env.PATH ?? "" }, snapshotFile: snapshot });
			const filesystem = profile.filesystem as Record<string, unknown>;
			expect(asStrings(filesystem.read_file)).toContain(snapshot);
			for (const field of ["allow", "write", "allow_file", "write_file"]) expect(asStrings(filesystem[field])).not.toContain(snapshot);
			// neither the file's folder nor any of its parents is granted for reading or writing
			const folder = path.dirname(snapshot);
			for (const field of ["allow", "write", "read", "allow_file", "write_file"]) {
				expect(asStrings(filesystem[field]).some((entry) => entry === folder || snapshot.startsWith(`${entry}/`))).toBe(false);
			}
		}
		const without = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env: { HOME: home, PATH: process.env.PATH ?? "" } });
		expect(asStrings((without.filesystem as Record<string, unknown>).read_file)).not.toContain(snapshot);
	});

	it("exports the rule helpers the probe driver had to inline", () => {
		expect(typeof sb.seatbeltRegexEscape).toBe("function");
		expect(sb.seatbeltRegexEscape("a.b*c")).toBe("a\\.b\\*c");
		expect(typeof sb.writeDeny).toBe("function");
		expect(sb.writeDeny("X")).toBe('(deny file-write* (regex #"^X$"))');
		expect(typeof sb.readWriteDeny).toBe("function");
		expect(sb.readWriteDeny("X")).toBe('(deny file-read-data file-write* (regex #"^X$"))');
	});

	it("FENCE_SOCKET_ROUTE is the exported route constant (named, the live probe's verdict)", () => {
		expect(["general", "named"]).toContain(sb.FENCE_SOCKET_ROUTE);
		expect(sb.FENCE_SOCKET_ROUTE).toBe("named");
	});
});

// ---------------------------------------------------------------------------
// Group 2 — prepareFence (the per-call runner)
// ---------------------------------------------------------------------------
describe("prepareFence (the per-call runner)", () => {
	let base: string;
	let home: string;
	let agentDir: string;
	let baseDir: string;
	let A: string;

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandate-fence-")));
		home = makeHome(base);
		({ agentDir, baseDir } = makeAgentAndBase(base));
		A = initRepo(path.join(home, "Projects", "A"));
		pinEnv({ HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_NONO_PROFILE: path.join(baseDir, "pi-bash.json") });
	});

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true });
	});

	const input = (overrides: Partial<{ command: string; variant: "net" | "plain"; top: string; env: Record<string, string | undefined> }> = {}) => ({
		command: "printf fence-ran",
		top: A,
		cwd: A,
		variant: "plain" as const,
		env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() },
		...overrides,
	});

	it("scrubs every NONO_* variable and keeps the rest of the env", () => {
		const r = sb.prepareFence(input({ env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir(), NONO_ALLOW: "/smuggled", NONO_SILENT: "1", FENCE_KEEP: "yes" } }));
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		expect(r.env.NONO_ALLOW).toBeUndefined();
		expect(r.env.NONO_SILENT).toBeUndefined();
		expect(r.env.FENCE_KEEP).toBe("yes");
		expect(r.env.PATH).toBe(process.env.PATH ?? "");
		r.cleanup();
	});

	it("the fence env pins safe.bareRepository=explicit and replaces any existing config pairs", () => {
		const r = sb.prepareFence(input({ env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir(), GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x", GIT_CONFIG_KEY_1: "core.sshCommand", GIT_CONFIG_VALUE_1: "touch x" } }));
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		expect(r.env.GIT_CONFIG_COUNT).toBe("1");
		expect(r.env.GIT_CONFIG_KEY_0).toBe("safe.bareRepository");
		expect(r.env.GIT_CONFIG_VALUE_0).toBe("explicit");
		expect(r.env.GIT_CONFIG_KEY_1).toBeUndefined();
		expect(r.env.GIT_CONFIG_VALUE_1).toBeUndefined();
		r.cleanup();
	});

	it("the fence env drops every git-steering variable", () => {
		const dropped = ["CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];
		const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() };
		for (const name of dropped) env[name] = "planted";
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = "core.sshCommand";
		env.GIT_CONFIG_VALUE_0 = "touch x";
		const r = sb.prepareFence(input({ env }));
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		for (const name of dropped) expect(r.env[name], name).toBeUndefined();
		expect(r.env.GIT_CONFIG_COUNT).toBe("1");
		expect(r.env.GIT_CONFIG_KEY_0).toBe("safe.bareRepository");
		expect(r.env.GIT_CONFIG_VALUE_0).toBe("explicit");
		r.cleanup();
	});

	it("returns the run line: exec nono -s run --profile … -- /bin/bash -c <quoted>, never --allow-cwd", () => {
		const r = sb.prepareFence(input());
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		expect(r.shellCommand.startsWith("exec ")).toBe(true);
		expect(r.shellCommand).toContain(" -s run --profile ");
		expect(r.shellCommand).toContain(" -- /bin/bash -c ");
		expect(r.shellCommand).not.toContain("--allow-cwd");
		expect(spawnSync("/bin/bash", ["-n", "-c", r.shellCommand]).status).toBe(0);
		r.cleanup();
	});

	it("single-quotes the command so any quote round-trips through bash", () => {
		const command = `echo "it's" 'a' $HOME 'x;y' && echo done`;
		const r = sb.prepareFence(input({ command }));
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		expect(commandFromShellCommand(r.shellCommand)).toBe(command);
		const tail = r.shellCommand.slice(r.shellCommand.lastIndexOf("/bin/bash -c ") + "/bin/bash -c ".length);
		const decoded = spawnSync("/bin/bash", ["-c", `printf %s ${tail}`], { encoding: "utf8" });
		expect(decoded.status).toBe(0);
		expect(decoded.stdout).toBe(command);
		r.cleanup();
	});

	it("writes the profile under <agentDir>/sandbox-run with mode 0600, a random name, and the render of buildFenceProfile", () => {
		const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() };
		const first = sb.prepareFence(input({ env }));
		if (!first.ok) throw new Error(`prepareFence failed: ${first.reason}`);
		const second = sb.prepareFence(input({ env }));
		if (!second.ok) throw new Error(`prepareFence failed: ${second.reason}`);
		const profilePath = profilePathFromShellCommand(first.shellCommand);
		expect(path.dirname(profilePath)).toBe(path.join(agentDir, "sandbox-run"));
		expect(fs.statSync(profilePath).mode & 0o777).toBe(0o600);
		expect(fs.statSync(path.join(agentDir, "sandbox-run")).mode & 0o777).toBe(0o700);
		expect(path.basename(profilePath)).not.toBe(path.basename(profilePathFromShellCommand(second.shellCommand)));
		expect(first.profileSha256).toBe(sha256(profilePath));
		const expected = sb.buildFenceProfile(NOTES_BASE, { top: A, cwd: A, variant: "plain", env });
		expect(JSON.parse(fs.readFileSync(profilePath, "utf8"))).toEqual(expected);
		second.cleanup();
		first.cleanup();
	});

	it("cleanup() removes the profile file", () => {
		const r = sb.prepareFence(input());
		if (!r.ok) throw new Error(`prepareFence failed: ${r.reason}`);
		const profilePath = profilePathFromShellCommand(r.shellCommand);
		expect(fs.existsSync(profilePath)).toBe(true);
		r.cleanup();
		expect(fs.existsSync(profilePath)).toBe(false);
	});

	it("fail closed: not macOS", () => {
		const r = sb.prepareFence(input(), { platform: "linux" });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/mac|darwin/i);
	});

	it("fail closed: nono not on PATH", () => {
		const r = sb.prepareFence(input({ env: { PATH: "/definitely-not-here-123", HOME: home, TMPDIR: os.tmpdir() } }));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/nono/i);
	});

	it("fail closed: nono inside a writable root", () => {
		const fake = path.join(A, "nono");
		fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(fake, 0o755);
		const r = sb.prepareFence(input({ env: { PATH: A, HOME: home, TMPDIR: os.tmpdir() } }));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/nono/i);
	});

	it("fail closed: a quote in the checkout path makes the trust-store rules unloadable", () => {
		const quoted = initRepo(path.join(base, 'q"uote'));
		const r = sb.prepareFence(input({ top: quoted, env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() } }));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/quote|seatbelt/i);
	});

	it("fail closed: a rule over the Seatbelt string limit", () => {
		let deep = base;
		for (let i = 0; i < 6; i++) deep = path.join(deep, "d".repeat(60));
		fs.mkdirSync(deep, { recursive: true });
		expect(git(deep, "init", "-q").status).toBe(0);
		const r = sb.prepareFence(input({ top: deep, env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() } }));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/seatbelt|1023/i);
	});

	it("fail closed: top is not a git checkout", () => {
		const plain = fs.realpathSync(fs.mkdtempSync(path.join(base, "not-a-repo-")));
		const r = sb.prepareFence({ command: "true", top: plain, cwd: plain, variant: "plain", env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: os.tmpdir() } });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/git|checkout/i);
	});

	it("fail closed: an unparseable base profile (any throw)", () => {
		fs.writeFileSync(path.join(baseDir, "pi-mandate.json"), "{ not json");
		const r = sb.prepareFence(input());
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
	});
});
