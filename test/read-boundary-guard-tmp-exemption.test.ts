import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// Fixtures live under the checkout, which inside a `.worktrees/` checkout counts as the main checkout; these suites test other exemptions.
vi.mock("../.pi/extensions/lib/extension-helpers.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../.pi/extensions/lib/extension-helpers.ts")>()),
	isWithinMainCheckout: () => false,
}));

// The fixture folder is under ~/Projects, a bash read grant on the Mac; with no nono profile the
// symlink targets there count as outside, which is what these cases check.
const savedNono = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };
beforeAll(() => {
	process.env.PI_NONO_PROFILE = path.join(os.tmpdir(), `pi-no-profile-${process.pid}.json`);
	process.env.PI_NONO_LOCAL = path.join(os.tmpdir(), `pi-no-pi-local-${process.pid}.json`);
});
afterAll(() => {
	for (const [key, value] of [["PI_NONO_PROFILE", savedNono.profile], ["PI_NONO_LOCAL", savedNono.local]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe("tmp directory exemption", () => {
	// The exemption only makes sense for a working directory outside the system tmp
	// directory, so this block uses a fixture cwd under the repo (not os.tmpdir()).
	let fixturesBase: string;
	let repoCwd: string;

	const repoCtx = () => ({ hasUI: false, cwd: repoCwd });

	const guardInRepo = () => {
		const pi = createFakePi();
		readBoundaryGuardExtension(asExtensionAPI(pi));
		return pi;
	};

	const toolCall = async (
		pi: ReturnType<typeof createFakePi>,
		toolName: string,
		input: Record<string, unknown>,
	) => {
		const handlers = pi.handlers.get("tool_call") ?? [];
		return handlers[0]({ toolName, input }, repoCtx());
	};

	beforeEach(() => {
		const fixturesDir = path.join(process.cwd(), "test", ".fixtures");
		fs.mkdirSync(fixturesDir, { recursive: true });
		fixturesBase = fs.mkdtempSync(path.join(fixturesDir, "pi-read-guard-"));
		repoCwd = path.join(fixturesBase, "repo");
		fs.mkdirSync(repoCwd, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(fixturesBase, { recursive: true, force: true });
	});

	it("allows a read from the tmp directory without approval", async () => {
		const pi = guardInRepo();

		const result = await toolCall(
			pi,
			"read",
			{ path: path.join(os.tmpdir(), "pi-scratch", "scratch.txt") },
		);

		expect(result).toBeUndefined();
	});

	it("allows grep, ls, and find with a path inside the tmp directory", async () => {
		const pi = guardInRepo();

		for (const toolName of ["grep", "ls", "find"]) {
			const result = await toolCall(
				pi,
				toolName,
				{ path: path.join(os.tmpdir(), "pi-scratch") },
			);
			expect(result, toolName).toBeUndefined();
		}
	});

	it("allows write and edit anywhere in the tmp directory without a prompt (AC6)", async () => {
		const pi = guardInRepo();

		for (const toolName of ["write", "edit"]) {
			const result = await toolCall(
				pi,
				toolName,
				{ path: path.join(os.tmpdir(), "pi-scratch", "scratch.txt") },
			);
			expect(result, toolName).toBeUndefined();
		}
	});

	// macOS: os.tmpdir() is /private/var/folders/<x>/<y>/T; its sibling C/ (user cache) is temp too.
	it.runIf(/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(fs.realpathSync(os.tmpdir())))(
		"treats the per-user cache folder C/ beside T/ as temp",
		async () => {
			const pi = guardInRepo();
			const cache = path.join(path.dirname(os.tmpdir()), "C", `pi-read-guard-${process.pid}.txt`);
			for (const toolName of ["read", "write", "edit"]) expect(await toolCall(pi, toolName, { path: cache }), toolName).toBeUndefined();
		},
	);

	it("blocks a path that escapes above the per-user temp folder via ..", async () => {
		const pi = guardInRepo();

		const result = await toolCall(
			pi,
			"read",
			{ path: path.join(os.tmpdir(), "..", "..", "outside-tmp.txt") },
		);

		expect(result?.block).toBe(true);
	});

	it("allows a read from the shared /tmp and its /private/tmp real path", async () => {
		const pi = guardInRepo();

		for (const root of ["/tmp", fs.realpathSync("/tmp")]) {
			const result = await toolCall(pi, "read", {
				path: path.join(root, `pi-read-guard-shots-${process.pid}`, "shot.png"),
			});
			expect(result, root).toBeUndefined();
		}
	});

	it("allows grep, ls, and find with a path inside the shared /tmp", async () => {
		const pi = guardInRepo();

		for (const toolName of ["grep", "ls", "find"]) {
			const result = await toolCall(pi, toolName, { path: "/tmp" });
			expect(result, toolName).toBeUndefined();
		}
	});

	it("allows write and edit to the shared /tmp, /private/tmp and /var/tmp without a prompt (AC6)", async () => {
		const pi = guardInRepo();

		for (const root of ["/tmp", fs.realpathSync("/tmp"), "/var/tmp"]) {
			for (const toolName of ["write", "edit"]) {
				const result = await toolCall(pi, toolName, {
					path: path.join(root, `pi-read-guard-write-${process.pid}.txt`),
				});
				expect(result, `${toolName} ${root}`).toBeUndefined();
			}
		}
	});

	it("keeps temp exempt when cwd is itself inside /tmp (AC6)", async () => {
		const tmpCwd = fs.mkdtempSync(path.join("/tmp", "pi-read-guard-cwd-"));
		try {
			const pi = createFakePi();
			readBoundaryGuardExtension(asExtensionAPI(pi));
			for (const toolName of ["read", "write"]) {
				const result = await (pi.handlers.get("tool_call") ?? [])[0](
					{
						toolName,
						input: { path: path.join("/tmp", `pi-read-guard-sibling-${process.pid}.txt`) },
					},
					{ hasUI: false, cwd: tmpCwd },
				);
				expect(result, toolName).toBeUndefined();
			}
		} finally {
			fs.rmSync(tmpCwd, { recursive: true, force: true });
		}
	});

	it("allows a read from /var/tmp without a prompt", async () => {
		const pi = guardInRepo();

		const result = await toolCall(pi, "read", {
			path: path.join("/var/tmp", `pi-read-guard-alias-${process.pid}.txt`),
		});

		expect(result).toBeUndefined();
	});

	it("blocks a symlink inside /tmp whose real target leaves the temp aliases", async () => {
		const pi = guardInRepo();
		const realTarget = path.join(fixturesBase, "alias-real-target.txt");
		fs.writeFileSync(realTarget, "// real file\n");
		const link = path.join("/tmp", `pi-read-guard-alias-link-${process.pid}.txt`);
		fs.symlinkSync(realTarget, link);

		try {
			const result = await toolCall(pi, "read", { path: link });
			expect(result?.block).toBe(true);
		} finally {
			fs.rmSync(link, { force: true });
		}
	});

	it("blocks a symlink inside the tmp directory whose real target leaves it", async () => {
		const pi = guardInRepo();
		const realTarget = path.join(fixturesBase, "real-target.txt");
		fs.writeFileSync(realTarget, "// real file\n");
		const link = path.join(
			os.tmpdir(),
			`pi-read-guard-scratch-link-${process.pid}.txt`,
		);
		fs.symlinkSync(realTarget, link);

		try {
			const result = await toolCall(pi, "read", { path: link });
			expect(result?.block).toBe(true);
		} finally {
			fs.rmSync(link, { force: true });
		}
	});
});

describe("tmp reports folder write exemption", () => {
	// The reports folder is part of temp, which mutating tools may write without approval.
	// Uses a fixture cwd under the repo, outside tmp.
	let fixturesBase: string;
	let repoCwd: string;
	const reportsDir = path.join(os.tmpdir(), "pi-reports");
	const tag = `${process.pid}-${Date.now()}`;

	const guardAt = (cwd: string) => {
		const pi = createFakePi();
		readBoundaryGuardExtension(asExtensionAPI(pi));
		return (toolName: string, input: Record<string, unknown>) =>
			(pi.handlers.get("tool_call") ?? [])[0]({ toolName, input }, { hasUI: false, cwd });
	};

	beforeEach(() => {
		const fixturesDir = path.join(process.cwd(), "test", ".fixtures");
		fs.mkdirSync(fixturesDir, { recursive: true });
		fixturesBase = fs.mkdtempSync(path.join(fixturesDir, "pi-reports-guard-"));
		repoCwd = path.join(fixturesBase, "repo");
		fs.mkdirSync(repoCwd, { recursive: true });
		fs.mkdirSync(reportsDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(fixturesBase, { recursive: true, force: true });
	});

	it("allows write into the tmp reports folder without approval", async () => {
		const call = guardAt(repoCwd);
		expect(await call("write", { path: path.join(reportsDir, `report-${tag}.md`) })).toBeUndefined();
	});

	it("allows edit in the tmp reports folder without approval", async () => {
		const call = guardAt(repoCwd);
		expect(await call("edit", { path: path.join(reportsDir, `report-${tag}.md`) })).toBeUndefined();
	});

	it("allows write elsewhere in tmp too (no UI)", async () => {
		const call = guardAt(repoCwd);
		expect(await call("write", { path: path.join(os.tmpdir(), `other-${tag}.md`) })).toBeUndefined();
	});

	it("blocks write through a symlink in the reports folder that points outside tmp", async () => {
		const link = path.join(reportsDir, `link-out-${tag}`);
		fs.symlinkSync(fixturesBase, link);
		try {
			const call = guardAt(repoCwd);
			const result = await call("write", { path: path.join(link, "escape.md") });
			expect(result?.block).toBe(true);
		} finally {
			fs.rmSync(link, { force: true });
		}
	});

	it("blocks a .. escape out of temp altogether", async () => {
		const call = guardAt(repoCwd);
		const result = await call("write", { path: path.join(reportsDir, "..", "..", "..", `escape-${tag}.md`) });
		expect(result?.block).toBe(true);
	});

	it("keeps the exemption when cwd is inside tmp (AC6)", async () => {
		const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cwd-in-tmp-"));
		try {
			const call = guardAt(tmpCwd);
			expect(await call("write", { path: path.join(reportsDir, `report-${tag}.md`) })).toBeUndefined();
		} finally {
			fs.rmSync(tmpCwd, { recursive: true, force: true });
		}
	});
});
