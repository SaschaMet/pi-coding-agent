import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeRepo, parseAllowlist, readAllowlist } from "../.pi/security/git-write-allowlist.ts";
import { checkGitSsh, hostnameFromSshG, parseGitSshArgs, portFromSshG, userFromSshG } from "../.pi/security/ssh-policy.ts";
import { CRASHING_CLIS, DECIDED_EXIT_1, runLauncherWithCli } from "./helpers/guard-launcher.ts";
import { canSandboxExec, runWithUnstattableOutput } from "./helpers/unstattable-output.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const cliPath = path.join(repoRoot, ".pi/security/ssh-guard-cli.ts");
const guardPath = path.join(repoRoot, ".pi/bin/guard");

const listed = () => parseAllowlist(JSON.stringify({ write: ["SaschaMet/pi-coding-agent"] }));

describe("git write allowlist", () => {
	it("normalizes owner/repo: case, leading slash, trailing .git and slash", () => {
		expect(normalizeRepo("SaschaMet/Pi-Coding-Agent")).toBe("saschamet/pi-coding-agent");
		expect(normalizeRepo("/SaschaMet/pi-coding-agent.git")).toBe("saschamet/pi-coding-agent");
		expect(normalizeRepo("SaschaMet/pi-coding-agent/")).toBe("saschamet/pi-coding-agent");
	});

	it("rejects anything that is not exactly owner/repo", () => {
		for (const bad of ["", "repo", "a/b/c", "a/*", "*/*", "../a", "a/..", "a/.", "a b/c", "~/a/b", "a/b;rm"]) {
			expect(normalizeRepo(bad), bad).toBeUndefined();
		}
	});

	it("parses {write: [...]} and matches case-insensitively", () => {
		const list = listed();
		expect(list.ok).toBe(true);
		if (list.ok) expect([...list.repos]).toEqual(["saschamet/pi-coding-agent"]);
		const empty = parseAllowlist('{"write": []}');
		expect(empty.ok && empty.repos.size).toBe(0);
	});

	it("names the file problem: missing, not JSON, wrong shape, bad entry", () => {
		const reason = (text: string | undefined) => {
			const r = parseAllowlist(text);
			return r.ok ? "" : r.reason;
		};
		expect(reason(undefined)).toMatch(/pi-git-write\.json is missing/);
		expect(reason("{nope")).toMatch(/pi-git-write\.json is not valid JSON/);
		expect(reason('{"write": "a/b"}')).toMatch(/must be \{"write": \["owner\/repo", \.\.\.\]\}/);
		expect(reason('["a/b"]')).toMatch(/must be/);
		expect(reason('{"write": ["a/*"]}')).toMatch(/invalid entry: a\/\*/);
	});

	it("reads the file under ~/.config/nono and treats a missing file as missing", () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-home-"));
		try {
			const missing = readAllowlist(home);
			expect(missing.ok).toBe(false);
			fs.mkdirSync(path.join(home, ".config/nono"), { recursive: true });
			fs.writeFileSync(path.join(home, ".config/nono/pi-git-write.json"), '{"write": ["o/r"]}');
			const found = readAllowlist(home);
			expect(found.ok && [...found.repos]).toEqual(["o/r"]);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("parseGitSshArgs", () => {
	it("accepts the argv git sends for fetch and push", () => {
		expect(parseGitSshArgs(["-o", "SendEnv=GIT_PROTOCOL", "git@github.com", "git-upload-pack 'SaschaMet/pi-coding-agent.git'"])).toEqual({
			options: ["-o", "SendEnv=GIT_PROTOCOL"],
			host: "git@github.com",
			service: "upload-pack",
			repo: "saschamet/pi-coding-agent",
			path: "SaschaMet/pi-coding-agent.git",
			command: "git-upload-pack 'SaschaMet/pi-coding-agent.git'",
		});
		const push = parseGitSshArgs(["-p", "22", "-4", "github-business", "git-receive-pack '/Org/App.git'"]);
		expect(push).toMatchObject({ options: ["-p", "22", "-4"], host: "github-business", service: "receive-pack", repo: "org/app" });
	});

	it("refuses every other ssh use", () => {
		const cases: string[][] = [
			["github.com"],
			["github.com", "bash"],
			["github.com", "git-upload-pack 'a/b'", "extra"],
			["-o", "ProxyCommand=sh -c x", "github.com", "git-upload-pack 'a/b'"],
			["-o", "SendEnv=OTHER", "github.com", "git-upload-pack 'a/b'"],
			["-L", "8080:localhost:80", "github.com", "git-upload-pack 'a/b'"],
			["-R", "8080:localhost:80", "github.com", "git-upload-pack 'a/b'"],
			["-D", "1080", "github.com", "git-upload-pack 'a/b'"],
			["-F", "/tmp/cfg", "github.com", "git-upload-pack 'a/b'"],
			["-i", "/tmp/key", "github.com", "git-upload-pack 'a/b'"],
			["-G", "github.com"],
			["-p", "22x", "github.com", "git-upload-pack 'a/b'"],
			// Two ports: the check and ssh could each pick a different one.
			["-p", "2222", "-p", "22", "github.com", "git-upload-pack 'a/b'"],
			["-oProxyCommand=x", "github.com", "git-upload-pack 'a/b'"],
			["-T", "github.com", "git-upload-pack 'a/b'"],
			["--", "github.com", "git-upload-pack 'a/b'"],
			["git@github.com", "git-lfs-authenticate 'a/b' upload"],
			["git@github.com", "git-upload-archive 'a/b'"],
			["git@github.com", "git-upload-pack 'a/b'; rm -rf /"],
			["git@github.com", "git-upload-pack a/b"],
			["git@github.com", "git-receive-pack 'a/b/c'"],
			["host$(x)", "git-upload-pack 'a/b'"],
		];
		for (const argv of cases) expect(parseGitSshArgs(argv), argv.join(" ")).toHaveProperty("error");
	});
});

describe("hostnameFromSshG", () => {
	it("reads the effective hostname line", () => {
		expect(hostnameFromSshG("user git\nhostname github.com\nport 22\n")).toBe("github.com");
		expect(hostnameFromSshG("hostname GitHub.COM\n")).toBe("github.com");
		expect(hostnameFromSshG("user git\n")).toBeUndefined();
	});
});

describe("checkGitSsh", () => {
	const call = (service: "upload-pack" | "receive-pack", repo = "SaschaMet/pi-coding-agent") => {
		const parsed = parseGitSshArgs(["-o", "SendEnv=GIT_PROTOCOL", "github-business", `git-${service} '${repo}.git'`]);
		if ("error" in parsed) throw new Error(parsed.error);
		return parsed;
	};
	const neverRead = () => {
		throw new Error("fetch must not read the allowlist");
	};

	it("allows fetch from any repo on github.com without reading the allowlist", () => {
		const d = checkGitSsh(call("upload-pack", "someone/else"), "github.com", neverRead);
		expect(d).toEqual({ allow: true, argv: ["-o", "SendEnv=GIT_PROTOCOL", "github-business", "git-upload-pack 'someone/else.git'"] });
	});

	it("allows push only to a listed repo", () => {
		expect(checkGitSsh(call("receive-pack"), "github.com", listed).allow).toBe(true);
		const d = checkGitSsh(call("receive-pack", "SaschaMet/other"), "github.com", listed);
		expect(d).toEqual({ allow: false, reason: "push to saschamet/other is not in the write allowlist (~/.config/nono/pi-git-write.json)" });
	});

	it("refuses push when the allowlist is missing or broken, naming the problem", () => {
		const d = checkGitSsh(call("receive-pack"), "github.com", () => parseAllowlist(undefined));
		expect(d.allow).toBe(false);
		if (!d.allow) expect(d.reason).toMatch(/^push refused: .*pi-git-write\.json is missing/);
	});

	it("refuses hosts that do not resolve to github.com", () => {
		for (const hostname of ["example.com", "ssh.github.com", "github.com.evil.io", undefined]) {
			const d = checkGitSsh(call("upload-pack"), hostname, listed);
			expect(d.allow, String(hostname)).toBe(false);
			if (!d.allow) expect(d.reason).toMatch(/not github\.com/);
		}
	});
});

describe("sshHosts: other SSH git hosts", () => {
	const fileWith = (sshHosts: unknown, write: string[] = []) => () => parseAllowlist(JSON.stringify({ write, sshHosts }));
	const forgejo = fileWith({ "Git.Example.COM": ["Alice/Some-Repo"] });
	// What `ssh -G` reports for a forge reached the usual way.
	const GIT = { user: "git", port: "22" };
	const parse = (argv: string[]) => {
		const parsed = parseGitSshArgs(argv);
		if ("error" in parsed) throw new Error(parsed.error);
		return parsed;
	};
	const call = (service: "upload-pack" | "receive-pack", repo = "alice/some-repo") =>
		parse(["-o", "SendEnv=GIT_PROTOCOL", "forgejo", `git-${service} '${repo}.git'`]);

	it("parses hosts and repos in lower case; a file without sshHosts lists none", () => {
		const list = forgejo();
		expect(list.ok && list.sshHosts).toEqual(new Map([["git.example.com", new Set(["alice/some-repo"])]]));
		const plain = listed();
		expect(plain.ok && plain.sshHosts).toEqual(new Map());
	});

	it("allows fetch from any repo on a listed host, with git's argv unchanged", () => {
		const d = checkGitSsh(call("upload-pack", "alice/other"), "git.example.com", forgejo, GIT);
		expect(d).toEqual({ allow: true, argv: ["-o", "SendEnv=GIT_PROTOCOL", "forgejo", "git-upload-pack 'alice/other.git'"] });
	});

	it("allows push only to a repo listed for that host", () => {
		expect(checkGitSsh(call("receive-pack"), "git.example.com", forgejo, GIT).allow).toBe(true);
		const d = checkGitSsh(call("receive-pack", "alice/other"), "git.example.com", forgejo, GIT);
		expect(d).toEqual({ allow: false, reason: "push to git.example.com/alice/other is not in sshHosts (~/.config/nono/pi-git-write.json)" });
	});

	// The owner's key may open other accounts on the same machine; only the forge's git user is the forge.
	it("refuses a listed host unless ssh would log in as git", () => {
		for (const user of ["root", "alice", "Git", "", undefined]) {
			for (const service of ["upload-pack", "receive-pack"] as const) {
				const d = checkGitSsh(call(service), "git.example.com", forgejo, { user, port: "22" });
				expect(d.allow, `${user} ${service}`).toBe(false);
				if (!d.allow) expect(d.reason).toMatch(/only the user git is allowed on a host in sshHosts/);
			}
		}
		// Without the resolved login the call can never pass.
		expect(checkGitSsh(call("upload-pack"), "git.example.com", forgejo).allow).toBe(false);
	});

	// Another port on the same name is another server (often the machine's own sshd).
	it("refuses a -p that differs from the port the ssh config resolves", () => {
		const withPort = (port: string) => parse(["-p", port, "forgejo", "git-upload-pack 'alice/some-repo.git'"]);
		expect(checkGitSsh(withPort("2222"), "git.example.com", forgejo, { user: "git", port: "2222" }).allow).toBe(true);
		for (const port of ["22", undefined]) {
			const d = checkGitSsh(withPort("2222"), "git.example.com", forgejo, { user: "git", port });
			expect(d.allow, String(port)).toBe(false);
			if (!d.allow) expect(d.reason).toMatch(/port 2222 is not the port the ssh config gives/);
		}
		// Compared as text: another spelling of the same number is refused, not guessed.
		expect(checkGitSsh(withPort("022"), "git.example.com", forgejo, { user: "git", port: "22" }).allow).toBe(false);
	});

	// The path that runs must be the path that was checked: no case, slash or suffix variant.
	it("refuses a repo path that is not in the checked spelling", () => {
		const raw = (repoPath: string, service: "upload-pack" | "receive-pack") => parse(["forgejo", `git-${service} '${repoPath}'`]);
		for (const repoPath of ["alice/some-repo", "alice/some-repo.git", "/alice/some-repo", "/alice/some-repo.git"]) {
			expect(checkGitSsh(raw(repoPath, "receive-pack"), "git.example.com", forgejo, GIT).allow, repoPath).toBe(true);
		}
		for (const repoPath of ["Alice/Some-Repo.git", "alice/some-repo/", " alice/some-repo", "alice/some-repo.GIT", "/alice/some-repo.git/"]) {
			for (const service of ["upload-pack", "receive-pack"] as const) {
				const d = checkGitSsh(raw(repoPath, service), "git.example.com", forgejo, GIT);
				expect(d.allow, `${repoPath} ${service}`).toBe(false);
				if (!d.allow) expect(d.reason).toMatch(/must be written as owner\/repo in lower case/);
			}
		}
	});

	it("leaves GitHub calls as they were: any user, port and path spelling git sends", () => {
		const d = checkGitSsh(parse(["-p", "443", "git@ssh.github.com", "git-upload-pack '/Alice/Some-Repo.git'"]), "github.com", forgejo);
		expect(d.allow).toBe(true);
	});

	it("reads user and port from ssh -G output", () => {
		const output = "host forgejo\nuser git\nhostname Git.Example.com\nport 2222\n";
		expect(userFromSshG(output)).toBe("git");
		expect(portFromSshG(output)).toBe("2222");
		expect(hostnameFromSshG(output)).toBe("git.example.com");
		expect(userFromSshG("hostname x\n")).toBeUndefined();
		expect(portFromSshG("hostname x\n")).toBeUndefined();
	});

	it("refuses a host that is neither github.com nor listed, fetch included", () => {
		for (const hostname of ["other.example.com", "ssh.github.com", undefined]) {
			for (const service of ["upload-pack", "receive-pack"] as const) {
				const d = checkGitSsh(call(service), hostname, forgejo, GIT);
				expect(d.allow, `${hostname} ${service}`).toBe(false);
				if (!d.allow) expect(d.reason).toMatch(/not github\.com or a host in sshHosts/);
			}
		}
	});

	it("refuses every other host when the file is missing or broken, naming the problem", () => {
		const missing = checkGitSsh(call("upload-pack"), "git.example.com", () => parseAllowlist(undefined), GIT);
		expect(missing.allow).toBe(false);
		if (!missing.allow) expect(missing.reason).toMatch(/pi-git-write\.json is missing/);
		const broken = checkGitSsh(call("upload-pack"), "git.example.com", () => parseAllowlist("{nope"), GIT);
		expect(broken.allow).toBe(false);
		if (!broken.allow) expect(broken.reason).toMatch(/pi-git-write\.json is not valid JSON/);
	});

	it("keeps GitHub and sshHosts repos apart", () => {
		const githubOnly = fileWith({ "git.example.com": [] }, ["alice/some-repo"]);
		expect(checkGitSsh(call("upload-pack"), "git.example.com", githubOnly, GIT).allow).toBe(true);
		expect(checkGitSsh(call("receive-pack"), "git.example.com", githubOnly, GIT).allow).toBe(false);
		expect(checkGitSsh(call("receive-pack"), "github.com", forgejo).allow).toBe(false);
	});

	it("refuses the whole file for a bad sshHosts entry", () => {
		const bad: unknown[] = [
			"git.example.com",
			["git.example.com"],
			{ "bad host": [] },
			{ "-bad.example.com": [] },
			{ "": [] },
			{ "github.com": [] },
			{ "GitHub.com": [] },
			{ "ssh.github.com": [] },
			{ "git.example.com": "alice/some-repo" },
			{ "git.example.com": [1] },
			{ "git.example.com": ["alice/*"] },
			{ "Git.example.com": ["alice/a"], "git.example.com": ["alice/b"] },
		];
		for (const sshHosts of bad) {
			const list = fileWith(sshHosts, ["alice/github-repo"])();
			expect(list.ok, JSON.stringify(sshHosts)).toBe(false);
			if (!list.ok) expect(list.reason, JSON.stringify(sshHosts)).toMatch(/sshHosts/);
		}
	});
});

describe("ssh-guard-cli.ts and the launcher", () => {
	function cli(args: string[], cwd = "/") {
		return spawnSync(process.execPath, [cliPath, "--", ...args], {
			cwd,
			encoding: "utf8",
			timeout: 20_000,
			env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home" },
		});
	}

	it("refuses a non-git ssh call with exit 126 before running ssh", () => {
		const res = cli(["github.com"]);
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^ssh refused: no remote command/);
		const res2 = cli(["-o", "ProxyCommand=x", "github.com", "git-upload-pack 'a/b'"]);
		expect(res2.status).toBe(126);
		expect(res2.stderr.trim()).toMatch(/^ssh refused: option -o ProxyCommand=x is not allowed/);
	});

	it("refuses when the policy module cannot be loaded", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-guard-lone-"));
		try {
			fs.copyFileSync(cliPath, path.join(dir, "ssh-guard-cli.ts"));
			// The checker loads the shared harness next to it; copy it while it exists so only the policy is missing.
			const harness = path.join(repoRoot, ".pi/security/guard-harness.ts");
			if (fs.existsSync(harness)) fs.copyFileSync(harness, path.join(dir, "guard-harness.ts"));
			const res = spawnSync(process.execPath, [path.join(dir, "ssh-guard-cli.ts"), "--", "github.com", "git-upload-pack 'a/b'"], {
				encoding: "utf8",
				timeout: 20_000,
				env: { PATH: "", HOME: "/nonexistent-home" },
			});
			expect(res.status).toBe(126);
			expect(res.stderr.trim()).toMatch(/^ssh refused: checker failed/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ignores the caller's HOME for the allowlist and gives ssh a fixed HOME and PATH", async () => {
		const { childEnv } = await import("../.pi/security/ssh-guard-cli.ts");
		const { allowlistHome } = await import("../.pi/security/guard-harness.ts");
		const env = childEnv({ HOME: "/tmp/fake", PATH: "/tmp/evil", SSH_AUTH_SOCK: "/s", GIT_PROTOCOL: "version=2", BASH_ENV: "/tmp/e" });
		expect(env).toEqual({ HOME: os.userInfo().homedir, PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: "/s", GIT_PROTOCOL: "version=2" });
		expect(allowlistHome()).toBe(os.userInfo().homedir);
	});

	// The ssh command sandbox has no coreutils on PATH: the launcher may use only bash builtins and absolute paths.
	it("launcher is executable and runs the CLI with an empty PATH", () => {
		expect(fs.statSync(guardPath).mode & 0o777).toBe(0o755);
		const text = fs.readFileSync(guardPath, "utf8");
		expect(text).toMatch(/security\/\$tool-guard-cli\.ts/);
		// The one capture is node's verdict line, a bash feature; any other $( could hide a coreutils call.
		expect(text).not.toMatch(/dirname|command -v|\$\((?!"\$node" "\$cli")/);
		const res = spawnSync("/bin/bash", [guardPath, "ssh", "github.com"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^ssh refused: no remote command/);
	});

	it("launcher finds the CLI when started by a relative path", () => {
		const res = spawnSync("/bin/bash", [path.relative(repoRoot, guardPath), "ssh", "github.com"], { cwd: repoRoot, encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
		expect(res.status).toBe(126);
		expect(res.stderr.trim()).toMatch(/^ssh refused: no remote command/);
	});

	// The ssh sandbox cannot read the caller's folder; node then dies on uv_cwd (EPERM) before the guard runs.
	it("launcher leaves the caller's folder before starting node", () => {
		const lines = fs.readFileSync(guardPath, "utf8").split("\n").map((l) => l.trim());
		const branch = lines.indexOf("glab | ssh)");
		expect(branch).toBeGreaterThan(-1);
		expect(lines[branch + 1]).toBe("cd / || exit 126");
		expect(branch + 1).toBeLessThan(lines.findIndex((l) => l.includes('"$node" "$cli" -- "$@"')));
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-cwd-"));
		try {
			// Enter first, then drop all access: a spawn cannot start inside a folder it cannot enter.
			const script = 'cd "$1" && /bin/chmod 0 "$1" && shift && exec /bin/bash "$@"';
			const res = spawnSync("/bin/bash", ["-c", script, "_", dir, guardPath, "ssh", "github.com"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
			expect(res.status).toBe(126);
			expect(res.stderr).toMatch(/ssh refused: no remote command/);
		} finally {
			fs.chmodSync(dir, 0o700);
			fs.rmdirSync(dir);
		}
	});

	// node aborts at start-up (exit 134, no message) when fstat fails on fd 0-2 with anything but EBADF.
	// git hands ssh its stderr, and the ssh sandbox cannot stat a file the caller redirected it to.
	it.skipIf(!canSandboxExec())("launcher works when the sandbox cannot stat the caller's output file", () => {
		const res = runWithUnstattableOutput(["/bin/bash", guardPath, "ssh", "github.com"], { PATH: "", HOME: process.env.HOME ?? "" });
		expect(res.output).not.toMatch(/Native stack trace/);
		expect(res.status).toBe(126);
		expect(res.output.trim()).toMatch(/^ssh refused: no remote command/);
	});

	it("runs ssh on the caller's stdio, which the launcher moved to fd 3-5", async () => {
		const { callerStdio } = await import("../.pi/security/guard-harness.ts");
		expect(callerStdio({ PI_GUARD_STDIO_MOVED: "1" })).toEqual({ stdio: [3, 4, 5], inFd: 3, outFd: 4, errFd: 5 });
		expect(callerStdio({})).toEqual({ stdio: "inherit", inFd: 0, outFd: 1, errFd: 2 });
		const { childEnv } = await import("../.pi/security/ssh-guard-cli.ts");
		expect(childEnv({ PI_GUARD_STDIO_MOVED: "1" }).PI_GUARD_STDIO_MOVED).toBeUndefined();
	});

	// A checker that dies before its verdict would leave the caller with no message (node's stderr is
	// /dev/null); a verdict's exit code, the real ssh's included, must pass through unchanged.
	it("launcher turns a checker crash into a refusal and passes a decided exit code through", () => {
		for (const [kind, source] of Object.entries(CRASHING_CLIS)) {
			const res = runLauncherWithCli(guardPath, "ssh", source, ["github.com"]);
			expect(res.status, kind).toBe(126);
			expect(res.stderr.trim(), kind).toMatch(/^ssh refused: checker crashed \(exit (134|1)\)$/);
		}
		const ran = runLauncherWithCli(guardPath, "ssh", DECIDED_EXIT_1, ["github.com"]);
		expect(ran.status).toBe(1);
		expect(ran.stderr).not.toMatch(/refused/);
	});

	it("launcher still refuses when the caller closed stdin, stdout or stderr", () => {
		for (const close of ["<&-", ">&-", "2>&-"]) {
			const res = spawnSync("/bin/bash", ["-c", `/bin/bash "$@" ${close}`, "_", guardPath, "ssh", ...["github.com"]], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
			expect(res.status, close).toBe(126);
			// With stderr closed the exit code is all the caller gets.
			if (close !== "2>&-") expect(res.stderr.trim(), close).toMatch(/^ssh refused: no remote command/);
		}
	});

	it("CLI tells the launcher it reached a verdict (fd 6) before it refuses or runs ssh", () => {
		const res = spawnSync(process.execPath, [cliPath, "--", ...["github.com"]], {
			encoding: "utf8",
			timeout: 20_000,
			env: { PATH: "", HOME: "/nonexistent-home", PI_GUARD_STDIO_MOVED: "1" },
			stdio: ["ignore", "ignore", "ignore", "ignore", "ignore", "pipe", "pipe"],
		});
		expect(res.status).toBe(126);
		expect(String(res.output[5])).toMatch(/^ssh refused: no remote command/);
		expect(String(res.output[6])).toBe("decided\n");
		const text = fs.readFileSync(cliPath, "utf8");
		const run = text.indexOf("guard.run(REAL_SSH, decision.argv");
		expect(run).toBeGreaterThan(-1);
		expect(run).toBeGreaterThan(text.indexOf("function main("));
	});
});
