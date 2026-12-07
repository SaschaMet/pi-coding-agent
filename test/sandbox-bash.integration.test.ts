import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import { NONO_MIN_VERSION, parseNonoVersion, versionAtLeast } from "../.pi/extensions/lib/sandbox-bash.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const extensionPath = path.join(repoRoot, ".pi", "extensions", "sandbox-bash.ts");

function nonoProblem(): string | undefined {
	let out: string;
	try {
		out = execFileSync("nono", ["--version"], { encoding: "utf8", timeout: 10_000 });
	} catch {
		return "nono not on PATH";
	}
	const version = parseNonoVersion(out);
	if (!version || !versionAtLeast(version, NONO_MIN_VERSION)) return `nono ${version ?? "unknown"} is older than ${NONO_MIN_VERSION}`;
	// Inside another OS sandbox nono cannot create its session folder; that is a skip, not a failure.
	const probe = spawnSync("nono", ["-s", "run", "--allow-cwd", "--", "true"], { cwd: os.tmpdir(), encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
	if (probe.status !== 0) return `nono cannot start here: ${(probe.stderr || "").split("\n").find((l) => l.trim() && !l.includes("not found on PATH"))?.trim().slice(0, 160) ?? `exit ${probe.status}`}`;
	return undefined;
}

// A skip is not a pass: the reason is printed so a skipped run is visible in the gate output.
const skipReason =
	process.platform !== "darwin"
		? "not macOS"
		: process.env.SANDBOX_RUNTIME === "1"
			? "running inside a sandbox; run this file from a normal terminal or pi --no-sandbox"
			: nonoProblem();
// vitest swallows console output during collection, so the notice goes straight to stderr.
if (skipReason) process.stderr.write(`\nSKIPPED: sandbox-bash integration (${skipReason})\n`);

type Session = { run: (command: string) => Promise<string>; status: string; notices: string[]; profilePath: string | undefined };

// Starts the real extension in `cwd` with the given extra environment and returns a runner for its bash tool.
async function startSession(cwd: string, agentDir: string, env: Record<string, string | undefined> = {}): Promise<Session> {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, ...env })) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		const fake = createFakePi();
		fake.exec = (command: string, args: string[], options?: { cwd?: string; timeout?: number }) =>
			new Promise((resolve) => {
				execFile(command, args, { cwd: options?.cwd, timeout: options?.timeout, encoding: "utf8" }, (error, stdout, stderr) => {
					const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
					resolve({ stdout, stderr, code, killed: false });
				});
			});
		fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: extensionPath } }];
		sandboxBashExtension(asExtensionAPI(fake));
		const ui = createFakeUi();
		await Promise.all(fake.handlers.get("session_start")!.map((h) => h({}, { cwd, hasUI: true, ui })));
		const tool = fake.tools.get("bash")!;
		const ctx = { cwd, sessionManager: { getSessionId: () => "int", getSessionFile: () => undefined } };
		const runDir = path.join(agentDir, "sandbox-run");
		const profilePath = fs.existsSync(runDir) ? fs.readdirSync(runDir).map((f) => path.join(runDir, f)).find((f) => f.endsWith(".json")) : undefined;
		return {
			// Every probe ends with `true` so a denied step shows up in the text, not as a thrown exit code.
			run: async (command) => {
				const result = await tool.execute("int", { command: `${command}; true`, timeout: 60 }, undefined, undefined, ctx);
				return result.content.map((part: { text: string }) => part.text).join("");
			},
			status: ui.setStatus.mock.calls.at(-1)?.[1] as string,
			notices: ui.notify.mock.calls.map((c: unknown[]) => String(c[0])),
			profilePath,
		};
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe.skipIf(skipReason !== undefined)("sandboxed bash against real nono", () => {
	let scratch: string;
	let project: string;
	let agentDir: string;
	let s: Session;
	let server: net.Server;
	let sock: string;

	beforeAll(async () => {
		scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-int-")));
		project = path.join(scratch, "project");
		agentDir = path.join(scratch, "agent");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(path.join(project, ".env"), "SBX_FIXTURE=visible\n");
		fs.writeFileSync(path.join(project, ".env.example"), "SBX_FIXTURE=\n");
		execFileSync("git", ["init", "-q", project]);
		sock = path.join(scratch, "cmux.sock");
		server = net.createServer((c) => c.end());
		await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
		s = await startSession(project, agentDir, {
			GITHUB_TOKEN: "sbx-fake-token",
			CMUX_SOCKET_PATH: sock,
			PI_NONO_LOCAL: path.join(scratch, "no-pi-local.json"),
		});
		expect(s.status, s.notices.join(" / ")).toBe("sandbox: nono");
	}, 120_000);

	afterAll(async () => {
		await new Promise((resolve) => server?.close(resolve));
		if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
	});

	it("runs a plain command under nono with SANDBOX_RUNTIME=1 (AC12 shape)", async () => {
		const out = await s.run('echo "rt=$SANDBOX_RUNTIME"; test -n "$NONO_CAP_FILE" && echo nono-cap');
		expect(out).toContain("rt=1");
		expect(out).toContain("nono-cap");
	});

	it("denies the project's .env and allows its template (AC1)", async () => {
		const out = await s.run("cat .env; cat .env.example");
		expect(out).not.toContain("SBX_FIXTURE=visible");
		expect(out).toContain("SBX_FIXTURE=");
		expect(out).toMatch(/Operation not permitted|Permission denied/);
	});

	// Each command's shell is a child of the session's sandbox process; one parent pid means one nono start.
	it("serves three commands from one sandbox process", async () => {
		const parents = new Set<string>();
		for (let i = 0; i < 3; i++) {
			const out = await s.run('echo "parent=$PPID"');
			const match = /parent=(\d+)/.exec(out);
			expect(match, out).not.toBeNull();
			parents.add(match![1]);
		}
		expect(parents.size).toBe(1);
	});

	it("strips secret-named variables", async () => {
		expect(await s.run('echo "[${GITHUB_TOKEN-unset}]"')).toContain("[unset]");
	});

	it("writes in the project and in the host TMPDIR", async () => {
		const out = await s.run(`echo a > in-project.txt && cat in-project.txt; echo b > "$TMPDIR/sbx-int-${process.pid}" && cat "$TMPDIR/sbx-int-${process.pid}" && rm "$TMPDIR/sbx-int-${process.pid}"`);
		expect(out).toMatch(/a\s+b/);
	});

	it("commits in the project, but cannot write .git/config, hooks or a nested repo (macOS rules)", async () => {
		const out = await s.run(
			[
				"git add in-project.txt && git -c user.name=t -c user.email=t@example.invalid commit -q -m t && echo COMMIT-OK",
				"git config --local sbx.probe yes && echo CONFIG-WRITTEN",
				"echo x > .git/hooks/pre-commit && echo HOOK-WRITTEN",
				"mkdir -p sub && git init -q sub && echo NESTED-CREATED",
			].join("; "),
		);
		expect(out).toContain("COMMIT-OK");
		expect(out).not.toContain("CONFIG-WRITTEN");
		expect(out).not.toContain("HOOK-WRITTEN");
		expect(out).not.toContain("NESTED-CREATED");
	});

	// Bash never drives cmux; the cmux_orchestrate tool does, so the socket stays closed to it.
	it("cannot reach the cmux socket", async () => {
		const script = `require('net').connect(${JSON.stringify(sock)}).on('connect',()=>{console.log('connected');process.exit(0)}).on('error',e=>{console.log('failed '+e.code);process.exit(1)})`;
		const out = await s.run(`node -e ${JSON.stringify(script)}`);
		expect(out).not.toContain("connected");
		expect(out).toContain("failed");
	});

	it("refuses a host-takeover docker form through docker-guard", async () => {
		const out = await s.run("command -v docker >/dev/null && docker plugin install x || echo NO-DOCKER");
		expect(out).toMatch(/docker refused: plugin|NO-DOCKER/);
	});

	it("gives no project access when started in the home folder, and temp still works (AC17b)", async () => {
		const home = await startSession(os.homedir(), path.join(scratch, "agent-home"), { PI_NONO_LOCAL: path.join(scratch, "no-pi-local.json") });
		expect(home.status, home.notices.join(" / ")).toBe("sandbox: nono, no project access");
		const out = await home.run(`ls . >/dev/null && echo LISTED; echo ok > "$TMPDIR/sbx-home-${process.pid}" && cat "$TMPDIR/sbx-home-${process.pid}" && rm "$TMPDIR/sbx-home-${process.pid}"`);
		expect(out).not.toContain("LISTED");
		expect(out).toContain("ok");
	}, 120_000);

	it("loads a pi-local.json read grant (AC23)", async () => {
		const local = path.join(scratch, "pi-local.json");
		fs.writeFileSync(local, JSON.stringify({ filesystem: { read: [path.join(scratch, "nothing-here")] } }));
		const withLocal = await startSession(project, path.join(scratch, "agent-local"), { PI_NONO_LOCAL: local });
		expect(withLocal.status, withLocal.notices.join(" / ")).toBe("sandbox: nono");
		expect(JSON.parse(fs.readFileSync(withLocal.profilePath!, "utf8")).filesystem.read).toContain(path.join(scratch, "nothing-here"));
		fs.writeFileSync(local, JSON.stringify({ command_policies: {} }));
		const broken = await startSession(project, path.join(scratch, "agent-broken"), { PI_NONO_LOCAL: local });
		expect(broken.status).toBe("bash blocked: nono unavailable");
	}, 120_000);
});

describe("bash tool ownership", () => {
	// pi resolves a tool name to the last registration, so a second bash would silently bypass the sandbox.
	it("no other installed extension registers a bash tool", () => {
		const agentDir = path.join(os.homedir(), ".pi", "agent");
		const roots = [
			...[".pi/npm/node_modules", ".pi/extensions", ".pi/local-packages"].map((p) => path.join(repoRoot, p)),
			...["npm/node_modules", "extensions", "local-packages"].map((p) => path.join(agentDir, p)),
		];
		const offenders: string[] = [];
		// Test folders and files never register a live tool; skipping them keeps the walk short.
		const skipDir = new Set(["@earendil-works", "test", "tests", "__tests__", "coverage"]);
		const walk = (dir: string, depth: number) => {
			if (!fs.existsSync(dir) || depth > 8) return;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					if (skipDir.has(entry.name) || (entry.name === "node_modules" && depth > 0)) continue;
					walk(full, depth + 1);
				} else if (/\.(ts|js|mjs)$/.test(entry.name) && !/\.(d|test|spec)\.(ts|js|mjs)$/.test(entry.name)) {
					const source = fs.readFileSync(full, "utf8");
					// Cheap precheck: only a file that registers a tool can be an offender, so the
					// regexes run only on candidates. Same result: an offender needs both checks.
					if (!source.includes("registerTool")) continue;
					const definesBash = /name:\s*["']bash["']/.test(source) || /createBashTool(Definition)?\(/.test(source);
					if (definesBash) offenders.push(full);
				}
			}
		};
		for (const root of roots) walk(root, 0);
		// The global copy appears once the extension is synced; any other file is an override.
		const allowed = new Set([path.join(repoRoot, ".pi/extensions/sandbox-bash.ts"), path.join(agentDir, "extensions/sandbox-bash.ts")]);
		expect(offenders.filter((file) => !allowed.has(file))).toEqual([]);
		expect(offenders).toContain(path.join(repoRoot, ".pi/extensions/sandbox-bash.ts"));
		// Walking every installed package is slow under full-suite load (under 1s alone, over 30s seen).
	}, 120_000);
});
