// AC15: the CLI-level named-volume existence check. The daemon call (listing volumes) is injected,
// so no subprocess or docker binary runs here. The check refuses a missing named volume and a
// failed lookup (fail closed); anonymous volumes and compose verbs are never checked.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkNamedVolumes, explainCheckWithPreSpawn, preSpawnRefusal } from "../.pi/security/docker-guard-cli.ts";
import * as cliModule from "../.pi/security/docker-guard-cli.ts";
import * as policy from "../.pi/security/docker-policy.ts";

describe("checkNamedVolumes (AC15): a named volume must exist before it is mounted", () => {
	const check = (argv: string[], listVolumes: () => Set<string> | undefined): string | undefined =>
		checkNamedVolumes(policy, argv, listVolumes);

	it("refuses a missing named volume and names it", () => {
		const reason = check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => new Set(["other-volume"]));
		expect(reason, "expected a refusal").toBeTypeOf("string");
		expect(reason).toContain("hindsight-data");
	});

	it("refuses create --mount type=volume with a missing source and names it", () => {
		const reason = check(["create", "--mount", "type=volume,src=hindsight-data,dst=/x", "alpine"], () => new Set());
		expect(reason).toBeTypeOf("string");
		expect(reason).toContain("hindsight-data");
	});

	it("names every missing volume", () => {
		const reason = check(["run", "-v", "one:/a", "-v", "two:/b", "alpine"], () => new Set());
		expect(reason).toContain("one");
		expect(reason).toContain("two");
	});

	it("allows an existing named volume", () => {
		expect(check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => new Set(["hindsight-data"]))).toBeUndefined();
	});

	it("refuses when the volume lookup fails (fail closed)", () => {
		const reason = check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => undefined);
		expect(reason, "a failed lookup must refuse the mount").toBeTypeOf("string");
		expect(reason!.length).toBeGreaterThan(0);
	});

	it("does not check anonymous volumes and never calls the lookup", () => {
		let calls = 0;
		const list = (): Set<string> => {
			calls++;
			return new Set<string>();
		};
		expect(check(["run", "-v", "/x", "alpine"], list)).toBeUndefined();
		expect(calls).toBe(0);
	});

	it("does not check compose verbs and never calls the lookup", () => {
		let calls = 0;
		const list = (): Set<string> | undefined => {
			calls++;
			return undefined;
		};
		expect(check(["compose", "up", "-d"], list)).toBeUndefined();
		expect(calls).toBe(0);
	});
});

// Step 16 extracts the --check decision and the compose-config read out of main() so tests never
// reach the daemon or the real docker binary. Until the exports exist, the calls below fail as
// missing behaviour, not as import errors.
type ExplainResult = { text: string; code: number };
type ComposeRead = { config: unknown } | { reason: string };
type ComposeRunner = (args: string[]) => { status: number | null; stdout: string; stderr: string };
const explainCheck = (cliModule as { explainCheck?: (p: typeof policy, argv: string[], workdir: string, host: policy.DockerHost) => ExplainResult }).explainCheck;
const readComposeConfig = (cliModule as { readComposeConfig?: (p: typeof policy, argv: string[], runConfig: ComposeRunner) => ComposeRead }).readComposeConfig;

const W = "/work/proj";

describe("--check explain mode (AC43): the decision walks the policy and runs nothing", () => {
	it("docker-guard-cli.ts exports the --check decision function", () => {
		expect(typeof explainCheck, "the --check decision must be an exported, testable function").toBe("function");
	});

	it("system df is allowed: `allowed`, exit 0", () => {
		const r = explainCheck!(policy, ["system", "df"], W, "mac");
		expect(r.code).toBe(0);
		expect(r.text).toBe("allowed");
	});

	it("run --privileged x is refused: `docker refused: <reason>`, exit 126", () => {
		const r = explainCheck!(policy, ["run", "--privileged", "x"], W, "mac");
		expect(r.code).toBe(126);
		expect(r.text).toMatch(/docker refused/);
		expect(r.text).toMatch(/privileged/);
	});

	it("compose up -d is undecided without the daemon: exit 125", () => {
		const r = explainCheck!(policy, ["compose", "up", "-d"], W, "mac");
		expect(r.code).toBe(125);
		expect(r.text).toMatch(/undecided/);
		expect(r.text).toMatch(/daemon/);
	});

	it("a compose verb that needs no config is allowed, not undecided", () => {
		const r = explainCheck!(policy, ["compose", "down"], W, "mac");
		expect(r.code).toBe(0);
		expect(r.text).toBe("allowed");
	});

	it("system df stays human-only on the server: refused, exit 126", () => {
		const r = explainCheck!(policy, ["system", "df"], W, "server");
		expect(r.code).toBe(126);
		expect(r.text).toMatch(/docker refused/);
	});
});

describe("path refusal (AC44): the refusal says what the guard can read", () => {
	it("a bind outside the project folder names the project folder and that a sandbox_grant does not reach it", () => {
		const d = policy.checkDockerArgs(["run", "-v", "/etc:/h", "alpine"], W, "mac");
		expect(d.allow, "expected a refusal").toBe(false);
		const reason = d.allow ? "" : d.reason;
		expect(reason).toMatch(/project folder/);
		expect(reason).toMatch(/sandbox_grant/);
	});
});

describe("compose config read (AC44): a failed child's stderr tail reaches the refusal", () => {
	it("docker-guard-cli.ts exports the injected compose-config read", () => {
		expect(typeof readComposeConfig, "the compose-config read must be an exported, testable function").toBe("function");
	});

	it("a non-zero child exit refuses with the tail of the child's stderr", () => {
		const r = readComposeConfig!(policy, ["compose", "up", "-d"], () => ({ status: 1, stdout: "", stderr: "no such file: boom-42.yaml\n" }));
		expect("reason" in r).toBe(true);
		expect((r as { reason: string }).reason).toContain("boom-42.yaml");
	});

	it("a zero child exit returns the parsed config", () => {
		const config = { services: { app: { image: "alpine" } } };
		const r = readComposeConfig!(policy, ["compose", "up", "-d"], () => ({ status: 0, stdout: JSON.stringify(config), stderr: "" }));
		expect("config" in r).toBe(true);
		expect((r as { config: unknown }).config).toEqual(config);
	});

	it("a non-JSON child stdout refuses", () => {
		const r = readComposeConfig!(policy, ["compose", "up", "-d"], () => ({ status: 0, stdout: "not json", stderr: "" }));
		expect("reason" in r).toBe(true);
	});
});

// The filesystem bits the pre-spawn checks need, injected so no test touches the real filesystem.
const PASSING_FS = { exists: () => true, listDir: () => [] as string[] };

describe("pre-spawn checks (finding A): --check reports them as a real call would", () => {
	it("a missing rendered config refuses with the NEEDS_HUMAN reason", () => {
		const r = preSpawnRefusal(policy, "mac", { exists: () => false, listDir: () => [] });
		expect("reason" in r).toBe(true);
		expect((r as { reason: string }).reason).toMatch(/NEEDS_HUMAN: docker config not rendered/);
	});
	it("a missing docker binary refuses and names where it looked", () => {
		const r = preSpawnRefusal(policy, "mac", { exists: (p) => p.endsWith("docker-config/config.json"), listDir: () => [] });
		expect("reason" in r).toBe(true);
		expect((r as { reason: string }).reason).toMatch(/real docker binary not found/);
	});
	it("a credential helper on the sandbox PATH refuses", () => {
		const r = preSpawnRefusal(policy, "mac", { exists: () => true, listDir: (dir) => (dir === "/usr/bin" ? ["docker-credential-osxkeychain"] : []) });
		expect("reason" in r).toBe(true);
		expect((r as { reason: string }).reason).toMatch(/credential helper/);
	});
	it("all three passing returns the docker binary", () => {
		const r = preSpawnRefusal(policy, "mac", PASSING_FS);
		expect("docker" in r).toBe(true);
	});
});

describe("--check full decision (findings A+B): policy, pre-spawn checks, then the daemon questions", () => {
	it("a named-volume run is undecided: the real call would list the volumes first", () => {
		const r = explainCheckWithPreSpawn(policy, ["run", "-v", "myvol:/d", "alpine"], W, "mac", PASSING_FS);
		expect(r.code).toBe(125);
		expect(r.text).toMatch(/undecided/);
		expect(r.text).toContain("myvol");
	});
	it("an anonymous volume is allowed when the pre-spawn checks pass", () => {
		const r = explainCheckWithPreSpawn(policy, ["run", "-v", "/x", "alpine"], W, "mac", PASSING_FS);
		expect(r.code).toBe(0);
		expect(r.text).toBe("allowed");
	});
	it("system df is allowed when the pre-spawn checks pass", () => {
		const r = explainCheckWithPreSpawn(policy, ["system", "df"], W, "mac", PASSING_FS);
		expect(r.code).toBe(0);
		expect(r.text).toBe("allowed");
	});
	it("a missing rendered config refuses 126 even for an allowed call", () => {
		const r = explainCheckWithPreSpawn(policy, ["system", "df"], W, "mac", { exists: () => false, listDir: () => [] });
		expect(r.code).toBe(126);
		expect(r.text).toMatch(/NEEDS_HUMAN/);
	});
	it("a policy refusal comes before the pre-spawn checks", () => {
		const r = explainCheckWithPreSpawn(policy, ["run", "--privileged", "x"], W, "mac", { exists: () => false, listDir: () => [] });
		expect(r.code).toBe(126);
		expect(r.text).toMatch(/privileged/);
	});
	it("a compose verb needing the config is undecided after the pre-spawn checks pass", () => {
		const r = explainCheckWithPreSpawn(policy, ["compose", "up", "-d"], W, "mac", PASSING_FS);
		expect(r.code).toBe(125);
		expect(r.text).toMatch(/undecided/);
	});
});

// AC43 integration: --check reaches a verdict through the real CLI (the launcher is not told the
// checker crashed) and prints the policy's refusal reason without running anything.
describe("--check through the CLI (AC43 integration)", () => {
	const cliPath = path.resolve(import.meta.dirname, "../.pi/security/docker-guard-cli.ts");

	function withDir(run: (dir: string) => void) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-guard-check-"));
		try {
			run(dir);
			expect(fs.readdirSync(dir), "the write check leaves nothing behind").toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	it("--check refuses a takeover form with the policy's reason and exit 126", () => {
		withDir((dir) => {
			const res = spawnSync(process.execPath, [cliPath, "--check", "--", "run", "--privileged", "x"], {
				cwd: dir,
				encoding: "utf8",
				timeout: 20_000,
				env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home" },
			});
			expect(res.status).toBe(126);
			expect(res.stdout + res.stderr).toMatch(/privileged/);
			expect(res.stdout + res.stderr).not.toMatch(/checker (crashed|failed)/);
		});
	});
});
