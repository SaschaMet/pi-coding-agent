import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllowlist } from "../.pi/security/git-write-allowlist.ts";
import { checkGhArgs } from "../.pi/security/gh-policy.ts";
import { CRASHING_CLIS, DECIDED_EXIT_1, runLauncherWithCli } from "./helpers/guard-launcher.ts";
import { canSandboxExec, runWithUnstattableOutput } from "./helpers/unstattable-output.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const cliPath = path.join(repoRoot, ".pi/security/gh-guard-cli.ts");
const guardPath = path.join(repoRoot, ".pi/bin/guard");

const LISTED = "SaschaMet/pi-coding-agent";
const listed = () => parseAllowlist(JSON.stringify({ write: [LISTED] }));
const check = (line: string[]) => checkGhArgs(line, listed);
const allowed = (line: string[]) => {
	const d = check(line);
	expect(d.allow, `${line.join(" ")} → ${d.allow ? "" : d.reason}`).toBe(true);
	if (d.allow) expect(d.argv).toEqual(line);
};
const refused = (line: string[], reason?: RegExp) => {
	const d = check(line);
	expect(d.allow, line.join(" ")).toBe(false);
	if (!d.allow && reason) expect(d.reason, line.join(" ")).toMatch(reason);
};

describe("gh reads", () => {
	it("allows reads on any repo with -R, and the account-free reads", () => {
		allowed(["pr", "list", "-R", "someone/else", "--state", "open", "--json", "number,title"]);
		allowed(["pr", "view", "12", "-R", "someone/else", "--comments"]);
		allowed(["pr", "diff", "12", "--repo=someone/else"]);
		allowed(["pr", "checks", "12", "-Rsomeone/else"]);
		allowed(["issue", "view", "1", "-R", "o/r"]);
		allowed(["issue", "list", "-R", "o/r", "-L", "5"]);
		allowed(["run", "list", "-R", "o/r"]);
		allowed(["run", "view", "123", "-R", "o/r", "--log-failed"]);
		allowed(["workflow", "list", "-R", "o/r"]);
		allowed(["release", "list", "-R", "o/r"]);
		allowed(["label", "list", "-R", "o/r"]);
		allowed(["repo", "view", "o/r"]);
		allowed(["repo", "list", "SaschaMet"]);
		allowed(["search", "prs", "--author", "x", "fix"]);
		allowed(["status"]);
		allowed(["auth", "status"]);
		allowed(["api", "repos/o/r"]);
		allowed(["api", "repos/o/r/pulls", "--paginate", "-q", ".[].number"]);
		allowed(["api", "https://api.github.com/repos/o/r"]);
		allowed(["api", "graphql", "-f", "query=query { viewer { login } }"]);
		allowed(["--version"]);
	});

	it("refuses repo-scoped commands without -R, with a hint", () => {
		refused(["pr", "list"], /-R owner\/repo/);
		refused(["issue", "view", "1"], /-R owner\/repo/);
		refused(["repo", "view"], /owner\/repo/);
	});

	it("refuses a repo on another host", () => {
		refused(["pr", "list", "-R", "ghe.example.com/o/r"], /github\.com/);
		refused(["api", "repos/o/r", "--hostname", "ghe.example.com"], /github\.com/);
	});
});

describe("gh hard refusals", () => {
	it("refuses token, account, extension and admin commands", () => {
		const lines = [
			["auth", "token"],
			["auth", "status", "-t"],
			["auth", "status", "--show-token"],
			["auth", "git-credential", "get"],
			["auth", "login"],
			["auth", "logout"],
			["auth", "refresh"],
			["extension", "install", "x"],
			["alias", "set", "x", "y"],
			["config", "set", "editor", "vim"],
			["ssh-key", "add", "k.pub"],
			["gpg-key", "add", "k"],
			["repo", "create", "x"],
			["repo", "fork", "o/r"],
			["repo", "delete", LISTED],
			["repo", "rename", "x", "-R", LISTED],
			["repo", "archive", LISTED],
			["repo", "edit", LISTED, "--visibility", "public"],
			["gist", "create", "f"],
			["org", "list"],
			["project", "list"],
			["codespace", "list"],
			["api", "--verbose", "repos/o/r"],
			["browse"],
			["frobnicate"],
		];
		for (const line of lines) refused(line);
	});

	it("names the git alternative for clone and checkout, and refuses the other admin writes on listed repos", () => {
		refused(["repo", "clone", LISTED], /git clone/);
		refused(["pr", "checkout", "3", "-R", LISTED], /git fetch origin pull\/<n>\/head/);
		for (const line of [
			["repo", "deploy-key", "add", "k.pub", "-R", LISTED],
			["secret", "set", "X", "-R", LISTED],
			["variable", "set", "X", "-R", LISTED],
			["issue", "transfer", "1", "o/other", "-R", LISTED],
			["issue", "delete", "1", "-R", LISTED],
			["label", "create", "x", "-R", LISTED],
			["release", "upload", "v1", "a.zip", "-R", LISTED],
			["release", "delete", "v1", "-R", LISTED],
			["run", "delete", "1", "-R", LISTED],
			["workflow", "disable", "ci", "-R", LISTED],
			["cache", "delete", "--all", "-R", LISTED],
		]) {
			refused(line, /not enabled/);
		}
	});
});

describe("gh writes", () => {
	it("passes writes on a listed repo unchanged", () => {
		allowed(["issue", "comment", "1", "-R", LISTED, "-b", "x"]);
		allowed(["pr", "create", "-R", LISTED, "--head", "feature", "--title", "t", "--body-file", "-"]);
		allowed(["pr", "comment", "3", "--repo", "saschamet/PI-coding-agent", "--body-file", "-"]);
		// A merge is the one listed-repo write the sandbox refuses: it must go through the human or an approved route.
		refused(["pr", "merge", "3", "-R", LISTED, "--squash", "--delete-branch"], /run_outside_sandbox/);
		allowed(["issue", "create", "-R", LISTED, "-t", "x", "-F", "-"]);
		allowed(["issue", "close", "1", "-R", LISTED, "-r", "completed"]);
		allowed(["run", "rerun", "42", "-R", LISTED, "--failed"]);
		allowed(["workflow", "run", "ci.yml", "-R", LISTED, "-f", "x=1"]);
		allowed(["release", "create", "v1.0.0", "-R", LISTED, "--generate-notes"]);
		allowed(["api", "-X", "POST", `repos/${LISTED}/issues`, "-f", "title=x"]);
		allowed(["api", `repos/${LISTED}/pulls/3/comments/9/replies`, "-f", "body=ok"]);
		allowed(["api", "-X", "PATCH", `/repos/${LISTED}/issues/1`, "-f", "state=closed"]);
	});

	it("refuses writes to a repo that is not listed", () => {
		refused(["issue", "comment", "1", "-R", "SaschaMet/other", "-b", "x"], /write to saschamet\/other is not in the write allowlist/);
		refused(["api", "-X", "POST", "repos/SaschaMet/other/issues", "-f", "title=x"], /not in the write allowlist/);
	});

	it("does not grant writes to a repo listed only under sshHosts", () => {
		const list = () => parseAllowlist(JSON.stringify({ write: [], sshHosts: { "git.example.com": ["alice/some-repo"] } }));
		const d = checkGhArgs(["pr", "create", "-R", "alice/some-repo", "--title", "t", "--body-file", "-"], list);
		expect(d.allow).toBe(false);
		if (!d.allow) expect(d.reason).toMatch(/write to alice\/some-repo is not in the write allowlist/);
	});

	it("refuses writes when the allowlist is missing", () => {
		const d = checkGhArgs(["issue", "comment", "1", "-R", LISTED, "-b", "x"], () => parseAllowlist(undefined));
		expect(d.allow).toBe(false);
		if (!d.allow) expect(d.reason).toMatch(/pi-git-write\.json is missing/);
	});

	it("refuses a URL as a write target, naming the -R form", () => {
		refused(["pr", "comment", `https://github.com/${LISTED}/pull/1`, "-b", "x"], /-R owner\/repo <number>/);
		refused(["issue", "comment", `https://github.com/c/d/issues/1`, "-R", LISTED, "-b", "x"], /-R owner\/repo <number>/);
	});

	it("reads file input only from stdin", () => {
		refused(["issue", "comment", "1", "-R", LISTED, "--body-file", "hosts.yml"], /use - \(stdin\)/);
		refused(["issue", "comment", "1", "-R", LISTED, "-F", "notes.md"], /use - \(stdin\)/);
		refused(["issue", "comment", "1", "-R", LISTED, "--body-file=hosts.yml"], /use - \(stdin\)/);
		refused(["pr", "create", "-R", LISTED, "--head", "b", "-T", "tpl.md"]);
		refused(["pr", "comment", "1", "-R", LISTED, "--attach", "a.png"]);
		refused(["release", "create", "v1", "-R", LISTED, "-F", "notes.md"], /use - \(stdin\)/);
		refused(["release", "create", "v1", "asset.zip", "-R", LISTED]);
		refused(["workflow", "run", "ci.yml", "-R", LISTED, "-F", "x=@secret.txt"]);
		refused(["api", "-X", "POST", `repos/${LISTED}/issues`, "--input", "body.json"], /use - \(stdin\)/);
		refused(["api", "-X", "POST", `repos/${LISTED}/issues`, "-F", "title=@hosts.yml"]);
		allowed(["api", "-X", "POST", `repos/${LISTED}/issues`, "--input", "-"]);
	});

	it("refuses flags the subcommand table does not list", () => {
		refused(["issue", "comment", "1", "-R", LISTED, "--editor"]);
		refused(["pr", "create", "-R", LISTED, "--head", "b", "--web"]);
		refused(["pr", "merge", "3", "-R", LISTED, "--admin"]);
		refused(["pr", "list", "-R", "o/r", "--nope"]);
		refused(["issue", "comment", "1", "-R", LISTED, "-bx", "-e"]);
	});

	it("limits gh api writes to issues and pulls of a listed repo", () => {
		for (const line of [
			["api", "-X", "DELETE", `repos/${LISTED}`],
			["api", "-X", "PATCH", `repos/${LISTED}`, "-f", "visibility=public"],
			["api", "-X", "POST", `repos/${LISTED}/transfer`, "-f", "new_owner=x"],
			["api", "-X", "POST", `repos/${LISTED}/keys`, "-f", "key=x"],
			["api", "-X", "POST", `repos/${LISTED}/hooks`, "-f", "x=y"],
			["api", "-X", "PUT", `repos/${LISTED}/collaborators/x`],
			["api", "-X", "POST", `https://api.github.com/repos/${LISTED}/issues`, "-f", "title=x"],
			["api", "-X", "POST", `repos/${LISTED}/issues/../../keys`],
			["api", "-X", "POST", `repos/${LISTED}/issues%2F..%2Fkeys`],
			["api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", "title=x"],
			["api", "-f", "x=y", "user/keys"],
			["api", "-X", "GET", "-H", "X-HTTP-Method-Override: DELETE", `repos/${LISTED}`],
		]) {
			refused(line);
		}
		refused(["api", "https://example.com/x"]);
	});

	it("refuses GraphQL writes and file-fed queries", () => {
		refused(["api", "graphql", "-f", "query=mutation { addStar(input: {}) { clientMutationId } }"], /mutation/);
		refused(["api", "/graphql", "-X", "GET", "-f", "query=mutation { x }"], /mutation/);
		refused(["api", "graphql", "-f", "query=MUTATION{x}"], /mutation/);
		refused(["api", "graphql", "-F", "query=@q.graphql"]);
		refused(["api", "graphql", "--input", "-"]);
	});
});

// A merge or an approval must go through the human or an approved route, so the sandbox refuses
// every merge form and names the escape hatch instead of running it with the owner's token.
describe("sandboxed merges and approvals", () => {
	it("refuses pr merge and pr review --approve, pointing at run_outside_sandbox", () => {
		refused(["pr", "merge", "5", "-R", LISTED], /run_outside_sandbox/);
		refused(["pr", "merge", "5", "-R", LISTED, "--squash"], /run_outside_sandbox/);
		refused(["pr", "merge", "5", "--repo", LISTED], /run_outside_sandbox/);
		refused(["pr", "merge", "5", `--repo=${LISTED}`], /run_outside_sandbox/);
		refused(["pr", "merge", "5", "-R", LISTED, "--admin"], /run_outside_sandbox/);
		refused(["pr", "review", "5", "--approve", "-R", LISTED], /run_outside_sandbox/);
		refused(["pr", "review", "5", "-a", "-R", LISTED], /run_outside_sandbox/);
	});

	it("refuses the api merge and review endpoints, pointing at run_outside_sandbox", () => {
		refused(["api", "-X", "PUT", `repos/${LISTED}/pulls/5/merge`], /run_outside_sandbox/);
		refused(["api", "-X", "PUT", `repos/${LISTED}/pulls/5/merge/`], /run_outside_sandbox/);
		refused(["api", "--method", "PUT", "repos/SaschaMet/PI-Coding-Agent/pulls/5/MERGE"], /run_outside_sandbox/);
		refused(["api", "-X", "POST", `repos/${LISTED}/pulls/5/reviews`, "-f", "event=APPROVE"], /run_outside_sandbox/);
	});

	it("still allows the other reads and writes on a listed repo", () => {
		allowed(["pr", "view", "5", "-R", LISTED]);
		allowed(["pr", "review", "5", "--comment", "-b", "x", "-R", LISTED]);
		allowed(["api", `repos/${LISTED}/pulls/5/reviews`]);
		allowed(["pr", "create", "-R", LISTED, "--head", "feature", "--title", "t", "--body-file", "-"]);
	});

	it("refuses a merge on a repo that is not listed either way", () => {
		refused(["pr", "merge", "5", "-R", "SaschaMet/other"]);
	});
});

// One gh account per GitHub owner: the guard picks the config folder from the repo the call targets.
describe("gh account per owner", () => {
	const none = () => parseAllowlist(JSON.stringify({ write: [] }));
	const repoOf = (argv: string[]) => {
		const d = checkGhArgs(argv, none);
		if (!d.allow) throw new Error(d.reason);
		return d.repo;
	};

	it("names the repo each allowed call targets, or none", () => {
		expect(repoOf(["pr", "list", "-R", "Acme/Shop"])).toBe("acme/shop");
		expect(repoOf(["repo", "view", "acme/shop"])).toBe("acme/shop");
		expect(repoOf(["api", "repos/acme/shop/pulls/1"])).toBe("acme/shop");
		expect(repoOf(["api", "/repos/acme/shop"])).toBe("acme/shop");
		expect(repoOf(["api", "https://api.github.com/repos/acme/shop/pulls"])).toBe("acme/shop");
		expect(repoOf(["api", "graphql", "-f", "query=query { viewer { login } }"])).toBeUndefined();
		expect(repoOf(["api", "user"])).toBeUndefined();
		expect(repoOf(["search", "prs", "x"])).toBeUndefined();
	});

	it("reads the owner -> gh config folder map, and rejects a bad one", () => {
		const ok = parseAllowlist(JSON.stringify({ write: ["a/b"], ghConfig: { Acme: "/x/shop/.gh" } }));
		expect(ok.ok && ok.ghConfig.get("acme")).toBe("/x/shop/.gh");
		const plain = parseAllowlist(JSON.stringify({ write: [] }));
		expect(plain.ok && plain.ghConfig.size).toBe(0);
		// Only a folder named .gh: Pi's file tools refuse every .gh path, so the token stays out of their reach.
		for (const ghConfig of [{ a: "rel/.gh" }, { "a b": "/x/.gh" }, ["/x/.gh"], { a: 1 }, "x", { a: "/x/gh-work" }, { a: "/x/.gh/" }]) {
			expect(parseAllowlist(JSON.stringify({ write: [], ghConfig })).ok, JSON.stringify(ghConfig)).toBe(false);
		}
	});

	// gh uses a URL's repo over -R, and GitHub may resolve `..`: the account must match the repo gh calls.
	it("refuses calls whose real target could differ from the repo that picks the account", () => {
		for (const argv of [
			["pr", "view", "https://github.com/other/r/pull/1", "-R", "acme/x"],
			["issue", "view", "https://github.com/other/r/issues/1", "-R", "acme/x"],
			["api", "repos/acme/x/../../other/r"],
			["api", "repos/acme/x/%2e%2e/other"],
			["api", "repos//acme/x"],
			["api", "repos/acme/x/{owner}"],
			["api", "https://api.github.com/repos/acme/x/../../other/r"],
		]) {
			expect(checkGhArgs(argv, none).allow, argv.join(" ")).toBe(false);
		}
	});

	it("sets GH_CONFIG_DIR only for a mapped owner", async () => {
		const { ghConfigEnv } = await import("../.pi/security/gh-guard-cli.ts");
		const list = parseAllowlist(JSON.stringify({ write: [], ghConfig: { acme: "/x/.gh" } }));
		expect(ghConfigEnv("acme/shop", list)).toEqual({ GH_CONFIG_DIR: "/x/.gh" });
		expect(ghConfigEnv("saschamet/pi-coding-agent", list)).toEqual({});
		expect(ghConfigEnv(undefined, list)).toEqual({});
		expect(ghConfigEnv("acme/shop", { ok: false, reason: "broken" })).toEqual({});
	});
});

describe("gh-guard-cli.ts and the launcher", () => {
	it("refuses with exit 126 before running gh", () => {
		const res = spawnSync(process.execPath, [cliPath, "--", "auth", "token"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: "/nonexistent-home" } });
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^gh refused: /);
		expect(res.stdout).toBe("");
	});

	it("refuses when the policy module cannot be loaded", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-guard-lone-"));
		try {
			fs.copyFileSync(cliPath, path.join(dir, "gh-guard-cli.ts"));
			// The checker loads the shared harness next to it; copy it while it exists so only the policy is missing.
			const harness = path.join(repoRoot, ".pi/security/guard-harness.ts");
			if (fs.existsSync(harness)) fs.copyFileSync(harness, path.join(dir, "guard-harness.ts"));
			const res = spawnSync(process.execPath, [path.join(dir, "gh-guard-cli.ts"), "--", "status"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: "/nonexistent-home" } });
			expect(res.status).toBe(126);
			expect(res.stderr.trim()).toMatch(/^gh refused: checker failed/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// An agent can set HOME and PATH for the gh call; a fake home must not supply the allowlist, and gh must
	// not find a planted git first. A fake gh binary records what it received.
	it("ignores the caller's HOME for the allowlist and gives gh a fixed HOME and PATH", async () => {
		const { childEnv } = await import("../.pi/security/gh-guard-cli.ts");
		const { allowlistHome } = await import("../.pi/security/guard-harness.ts");
		const env = childEnv({ HOME: "/tmp/fake", PATH: "/tmp/evil:/usr/bin", GH_TOKEN: "x", BASH_ENV: "/tmp/e", LANG: "C" });
		expect(env.HOME).toBe(os.userInfo().homedir);
		expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin");
		expect(env.GH_TOKEN).toBeUndefined();
		expect(env.BASH_ENV).toBeUndefined();
		expect(env.LANG).toBe("C");
		for (const key of ["core.askPass", "credential.helper", "gpg.program", "core.pager", "core.editor"]) {
			expect(Object.entries(env).some(([k, v]) => k.startsWith("GIT_CONFIG_KEY_") && v === key), key).toBe(true);
		}
		expect(allowlistHome()).toBe(os.userInfo().homedir);
	});

	it("runs gh in the caller's folder only when it can list it", async () => {
		const { workingDir, childEnv } = await import("../.pi/security/gh-guard-cli.ts");
		const listable = fs.mkdtempSync(path.join(os.tmpdir(), "gh-wd-"));
		try {
			expect(workingDir(listable)).toBe(listable);
			fs.chmodSync(listable, 0);
			expect(workingDir(listable)).toBe("/");
		} finally {
			fs.chmodSync(listable, 0o700);
			fs.rmdirSync(listable);
		}
		expect(workingDir(undefined)).toBe("/");
		expect(workingDir("relative/dir")).toBe("/");
		// Go's os.Getwd trusts PWD after a stat, so gh finds its folder even where getcwd is denied.
		expect(childEnv({ PI_GUARD_CWD: "/x" }, "/repo").PWD).toBe("/repo");
		expect(childEnv({ PI_GUARD_CWD: "/x" }, "/repo").PI_GUARD_CWD).toBeUndefined();
	});

	it("knows it is the entry point even when realpath cannot resolve argv[1]", async () => {
		const { isEntryPoint } = await import("../.pi/security/guard-harness.ts");
		expect(isEntryPoint("/gone/security/gh-guard-cli.ts", "/agent/security/gh-guard-cli.ts")).toBe(true);
		expect(isEntryPoint("/gone/vitest.mjs", "/agent/security/gh-guard-cli.ts")).toBe(false);
		expect(isEntryPoint(undefined, "/agent/security/gh-guard-cli.ts")).toBe(false);
	});

	it("launcher is executable and runs the CLI with an empty PATH", () => {
		expect(fs.statSync(guardPath).mode & 0o777).toBe(0o755);
		const text = fs.readFileSync(guardPath, "utf8");
		expect(text).toMatch(/security\/\$tool-guard-cli\.ts/);
		// The one capture is node's verdict line, a bash feature; any other $( could hide a coreutils call.
		expect(text).not.toMatch(/dirname|command -v|\$\((?!"\$node" "\$cli")/);
		const res = spawnSync("/bin/bash", [guardPath, "gh", "auth", "token"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^gh refused: /);
	});

	// node dies on uv_cwd when the sandbox cannot read the caller's folder, so it always starts in /; the
	// CLI hands gh the caller's folder only if it can list it (gh needs it for `pr create`).
	it("launcher starts node in / and passes the caller's folder on", () => {
		const lines = fs.readFileSync(guardPath, "utf8").split("\n").map((l) => l.trim());
		const branch = lines.indexOf("gh)");
		expect(branch).toBeGreaterThan(-1);
		expect(lines[branch + 1]).toBe('export PI_GUARD_CWD="$PWD"');
		expect(lines[branch + 2]).toBe("cd / || exit 126");
		expect(branch + 2).toBeLessThan(lines.findIndex((l) => l.includes('"$node" "$cli" -- "$@"')));
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-cwd-"));
		try {
			// Enter first, then drop all access: a spawn cannot start inside a folder it cannot enter.
			const script = 'cd "$1" && /bin/chmod 0 "$1" && shift && exec /bin/bash "$@"';
			const res = spawnSync("/bin/bash", ["-c", script, "_", dir, guardPath, "gh", "auth", "token"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
			expect(res.status).toBe(126);
			expect(res.stderr).toMatch(/gh refused: /);
		} finally {
			fs.chmodSync(dir, 0o700);
			fs.rmdirSync(dir);
		}
	});

	// node aborts at start-up (exit 134, no message) when fstat fails on fd 0-2 with anything but EBADF;
	// the gh sandbox cannot stat a file the caller redirected output to (`gh api ... > out.json`).
	it.skipIf(!canSandboxExec())("launcher works when the sandbox cannot stat the caller's output file", () => {
		const res = runWithUnstattableOutput(["/bin/bash", guardPath, "gh", "auth", "token"], { PATH: "", HOME: process.env.HOME ?? "" });
		expect(res.output).not.toMatch(/Native stack trace/);
		expect(res.status).toBe(126);
		expect(res.output.trim()).toMatch(/^gh refused: /);
	});

	it("runs gh on the caller's stdio, which the launcher moved to fd 3-5", async () => {
		const { callerStdio } = await import("../.pi/security/guard-harness.ts");
		const { childEnv } = await import("../.pi/security/gh-guard-cli.ts");
		expect(callerStdio({ PI_GUARD_STDIO_MOVED: "1" })).toEqual({ stdio: [3, 4, 5], inFd: 3, outFd: 4, errFd: 5 });
		expect(callerStdio({})).toEqual({ stdio: "inherit", inFd: 0, outFd: 1, errFd: 2 });
		expect(childEnv({ PI_GUARD_STDIO_MOVED: "1" }).PI_GUARD_STDIO_MOVED).toBeUndefined();
	});

	// A checker that dies before its verdict would leave the caller with no message (node's stderr is
	// /dev/null); a verdict's exit code, the real gh's included, must pass through unchanged.
	it("launcher turns a checker crash into a refusal and passes a decided exit code through", () => {
		for (const [kind, source] of Object.entries(CRASHING_CLIS)) {
			const res = runLauncherWithCli(guardPath, "gh", source, ["auth", "token"]);
			expect(res.status, kind).toBe(126);
			expect(res.stderr.trim(), kind).toMatch(/^gh refused: checker crashed \(exit (134|1)\)$/);
		}
		const ran = runLauncherWithCli(guardPath, "gh", DECIDED_EXIT_1, ["auth", "token"]);
		expect(ran.status).toBe(1);
		expect(ran.stderr).not.toMatch(/refused/);
	});

	it("launcher still refuses when the caller closed stdin, stdout or stderr", () => {
		for (const close of ["<&-", ">&-", "2>&-"]) {
			const res = spawnSync("/bin/bash", ["-c", `/bin/bash "$@" ${close}`, "_", guardPath, "gh", ...["auth", "token"]], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
			expect(res.status, close).toBe(126);
			// With stderr closed the exit code is all the caller gets.
			if (close !== "2>&-") expect(res.stderr.trim(), close).toMatch(/^gh refused: /);
		}
	});

	it("CLI tells the launcher it reached a verdict (fd 6) before it refuses or runs gh", () => {
		const res = spawnSync(process.execPath, [cliPath, "--", ...["auth", "token"]], {
			encoding: "utf8",
			timeout: 20_000,
			env: { PATH: "", HOME: "/nonexistent-home", PI_GUARD_STDIO_MOVED: "1" },
			stdio: ["ignore", "ignore", "ignore", "ignore", "ignore", "pipe", "pipe"],
		});
		expect(res.status).toBe(126);
		expect(String(res.output[5])).toMatch(/^gh refused: /);
		expect(String(res.output[6])).toBe("decided\n");
		const text = fs.readFileSync(cliPath, "utf8");
		const run = text.indexOf("guard.run(gh, decision.argv");
		expect(run).toBeGreaterThan(-1);
		expect(run).toBeGreaterThan(text.indexOf("function main("));
	});
});

// The guard tool sandboxes (nono `gh`, `ssh`, `glab`, `docker`) read only agent bin/ and security/,
// so a checker that imports from elsewhere cannot load and refuses every call.
describe("security/ import boundary", () => {
	it("security/*.ts imports nothing outside security/", () => {
		const dir = path.join(repoRoot, ".pi/security");
		const escapes: string[] = [];
		for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
			const text = fs.readFileSync(path.join(dir, name), "utf8");
			for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|new\s+URL\(\s*)["']([^"']+)["']/g)) {
				const spec = m[1]!;
				if (!spec.startsWith(".")) continue;
				const target = path.resolve(dir, spec);
				if (!target.startsWith(dir + path.sep)) escapes.push(`${name}: ${spec}`);
			}
		}
		expect(escapes).toEqual([]);
	});
});
