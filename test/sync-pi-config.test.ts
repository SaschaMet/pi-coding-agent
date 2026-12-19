import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	syncManagedPiDirectory,
	copySystemMdToClaudeMd,
	isProjectOnlyExtensionPath,
	PROJECT_ONLY_EXTENSION_FILES,
	protectedConfigChanges,
} from "../scripts/sync-pi-config.ts";
import { fakeSecrets } from "./fixtures/security/cases.ts";
import { PROTECTED_CONFIG_ENTRIES } from "../.pi/extensions/lib/protected-config.ts";
import { REPO_ROOT, cleanupTmpRoots, listFiles, runSyncScript, setupRoots, tmpRoots, writeJson } from "./helpers/sync-pi-config.ts";

// A synced extension that imports a project-only file would fail to load from ~/.pi/agent, and a
// guard that fails to load guards nothing.
describe("project-only extension files", () => {
	it("are never imported by an extension file that sync copies", () => {
		const root = path.join(REPO_ROOT, ".pi", "extensions");
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.name.endsWith(".ts")) {
					const rel = path.relative(root, full);
					if (isProjectOnlyExtensionPath(rel)) continue;
					for (const m of fs.readFileSync(full, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
						const target = path.relative(root, path.resolve(path.dirname(full), m[1]));
						if (isProjectOnlyExtensionPath(target)) offenders.push(`${rel} -> ${target}`);
					}
				}
			}
		};
		walk(root);
		expect(offenders).toEqual([]);
	});
});

describe("sync-pi-config", () => {
	afterEach(() => {
		cleanupTmpRoots();
	});

	it("preserves target-only npm packages during pull and push sync", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-packages-keep-");

		writeJson(path.join(localPiDir, "settings.json"), {
			defaultProvider: "local-provider",
			globalPackages: ["npm:pi-mcp-adapter@1.0.0"],
		});
		writeJson(path.join(globalAgentDir, "settings.json"), {
			defaultProvider: "global-provider",
			packages: ["npm:pi-mcp-adapter@2.0.0", "npm:pi-task-runner@1.0.0"],
		});

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		const localAfterPull = JSON.parse(
			fs.readFileSync(path.join(localPiDir, "settings.json"), "utf-8"),
		) as {
			globalPackages: string[];
		};
		// The global list lands in globalPackages; the project value wins on the same identity.
		expect(localAfterPull.globalPackages).toEqual([
			"npm:pi-mcp-adapter@1.0.0",
			"npm:pi-task-runner@1.0.0",
		]);

		writeJson(path.join(globalAgentDir, "settings.json"), {
			defaultProvider: "global-provider-2",
			packages: ["npm:pi-task-runner@1.0.0"],
		});

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		const globalAfterPush = JSON.parse(
			fs.readFileSync(path.join(globalAgentDir, "settings.json"), "utf-8"),
		) as {
			packages: string[];
		};
		expect(globalAfterPush.packages).toContain("npm:pi-mcp-adapter@1.0.0");
	});

	it("a push keeps one entry when repo and global name the same source, the global one winning", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-package-same-source-");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const odd = { skills: ["no-source"] };

		writeJson(path.join(localPiDir, "settings.json"), {
			globalPackages: ["npm:first@1.0.0", { source: "/shared/pkg", skills: ["repo"] }, "npm:last@1.0.0"],
		});
		writeJson(globalFile, {
			packages: [{ source: "/shared/pkg", skills: ["mine"] }, odd, 42],
		});

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const merged = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as { packages: unknown[] };
		expect(merged.packages).toEqual([
			"npm:first@1.0.0",
			{ source: "/shared/pkg", skills: ["mine"] },
			"npm:last@1.0.0",
			odd,
			42,
		]);
		// The tracked list key is project-only; the global file never carries it.
		expect(merged).not.toHaveProperty("globalPackages");
	});

	it("keeps target version when npm package spec conflicts", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-packages-conflict-",
		);

		writeJson(path.join(localPiDir, "settings.json"), {
			globalPackages: ["npm:pi-mcp-adapter@1.0.0"],
		});
		writeJson(path.join(globalAgentDir, "settings.json"), {
			packages: ["npm:pi-mcp-adapter@2.0.0"],
		});

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localSettings = JSON.parse(
			fs.readFileSync(path.join(localPiDir, "settings.json"), "utf-8"),
		) as {
			globalPackages: string[];
		};
		expect(localSettings.globalPackages).toEqual(["npm:pi-mcp-adapter@1.0.0"]);
	});

	it("a push keeps the user's own defaults and still mirrors every other key from source", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-non-packages-");

		writeJson(path.join(localPiDir, "settings.json"), {
			defaultProvider: "local-provider",
			defaultModel: "local-model",
			theme: "light",
			hideThinkingBlock: true,
			collapseChangelog: true,
			notices: { a: 1 },
			globalPackages: ["npm:pi-mcp-adapter@1.0.0"],
		});
		writeJson(path.join(globalAgentDir, "settings.json"), {
			defaultProvider: "global-provider",
			defaultModel: "global-model",
			theme: "dark",
			hideThinkingBlock: false,
			collapseChangelog: false,
			notices: { b: 2 },
			packages: ["npm:pi-task-runner@1.0.0"],
		});

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const globalSettings = JSON.parse(
			fs.readFileSync(path.join(globalAgentDir, "settings.json"), "utf-8"),
		) as Record<string, unknown>;

		expect(globalSettings.defaultProvider).toBe("global-provider");
		expect(globalSettings.defaultModel).toBe("global-model");
		expect(globalSettings.theme).toBe("dark");
		expect(globalSettings.hideThinkingBlock).toBe(true);
		expect(globalSettings.collapseChangelog).toBe(true);
		expect(globalSettings.notices).toEqual({ a: 1 });
		expect(globalSettings.packages).toEqual([
			"npm:pi-mcp-adapter@1.0.0",
			"npm:pi-task-runner@1.0.0",
		]);
		expect(globalSettings).not.toHaveProperty("globalPackages");
	});

	it("a push writes the repo default for a key the global settings lack", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-defaults-fresh-");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const read = () => JSON.parse(fs.readFileSync(globalFile, "utf-8")) as Record<string, unknown>;

		writeJson(path.join(localPiDir, "settings.json"), {
			defaultProvider: "local-provider",
			defaultModel: "local-model",
			enabledModels: ["a/one", "a/two"],
			theme: "light",
		});
		writeJson(globalFile, { defaultProvider: "global-provider", extensions: ["-builtin:mcp"] });

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(read()).toMatchObject({
			defaultProvider: "global-provider",
			defaultModel: "local-model",
			enabledModels: ["a/one", "a/two"],
			theme: "light",
			extensions: ["-builtin:mcp"],
		});
	});

	it("a push keeps the global enabledModels list whole instead of merging it", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-enabled-models-");
		const globalFile = path.join(globalAgentDir, "settings.json");

		writeJson(path.join(localPiDir, "settings.json"), { enabledModels: ["repo/one", "repo/two"] });
		writeJson(globalFile, { enabledModels: ["mine/only"] });

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const merged = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as { enabledModels: string[] };
		expect(merged.enabledModels).toEqual(["mine/only"]);
	});

	it("a pull still lets the global value win for the default keys and keeps local-only keys", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-defaults-pull-");
		const localFile = path.join(localPiDir, "settings.json");

		writeJson(localFile, {
			defaultProvider: "local-provider",
			defaultModel: "local-model",
			enabledModels: ["local/one"],
			theme: "light",
			localOnly: true,
		});
		writeJson(path.join(globalAgentDir, "settings.json"), {
			defaultProvider: "global-provider",
			enabledModels: ["global/one", "global/two"],
			theme: "dark",
		});

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(JSON.parse(fs.readFileSync(localFile, "utf-8"))).toEqual({
			defaultProvider: "global-provider",
			defaultModel: "local-model",
			enabledModels: ["global/one", "global/two"],
			theme: "dark",
			localOnly: true,
		});
	});

	it("a push keeps a local package that only the global settings name", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-local-package-");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const overlay = path.join(path.dirname(globalAgentDir), "overlay");

		writeJson(path.join(localPiDir, "settings.json"), { globalPackages: ["npm:pi-mcp-adapter@1.0.0"] });
		writeJson(globalFile, { packages: [overlay, "npm:pi-task-runner@1.0.0"] });

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const merged = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as { packages: string[] };
		expect(merged.packages).toEqual(
			expect.arrayContaining([overlay, "npm:pi-mcp-adapter@1.0.0", "npm:pi-task-runner@1.0.0"]),
		);
	});

	it("a push keeps a global-only local package written in object form", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-local-package-object-");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const overlay = path.join(path.dirname(globalAgentDir), "overlay");
		const entry = { source: overlay, skills: ["skills"] };

		writeJson(path.join(localPiDir, "settings.json"), { globalPackages: ["npm:pi-mcp-adapter@1.0.0"] });
		writeJson(globalFile, { packages: [entry] });

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const merged = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as { packages: unknown[] };
		expect(merged.packages).toEqual(expect.arrayContaining([entry, "npm:pi-mcp-adapter@1.0.0"]));
	});

	// The project settings track the global list under globalPackages; a project-scope
	// packages key is project-only and must never leak into the global list.
	it("a push never lets a project packages key reach the global packages", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-project-packages-key-");
		const globalFile = path.join(globalAgentDir, "settings.json");

		writeJson(path.join(localPiDir, "settings.json"), {
			globalPackages: ["npm:from-list@1.0.0"],
			packages: ["npm:project-only@1.0.0"],
		});
		writeJson(globalFile, { packages: ["npm:global@1.0.0"] });

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const merged = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as Record<string, unknown>;
		expect(merged.packages).toEqual(["npm:from-list@1.0.0", "npm:global@1.0.0"]);
		expect(merged).not.toHaveProperty("globalPackages");
	});

	// Pull writes the global list into globalPackages; the global packages key never
	// lands in the project file, and a project packages key that exists survives.
	it("a pull gives the project no packages key and keeps an existing one", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-pull-packages-key-");
		const localFile = path.join(localPiDir, "settings.json");

		writeJson(localFile, {
			globalPackages: ["npm:proj@1.0.0"],
			packages: ["npm:proj-local@1.0.0"],
		});
		writeJson(path.join(globalAgentDir, "settings.json"), { packages: ["npm:global@1.0.0"] });

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localAfter = JSON.parse(fs.readFileSync(localFile, "utf-8")) as Record<string, unknown>;
		expect(localAfter.globalPackages).toEqual(["npm:global@1.0.0", "npm:proj@1.0.0"]);
		expect(localAfter.packages).toEqual(["npm:proj-local@1.0.0"]);
	});

	// A fresh machine's first push is the only path that creates the global packages
	// key from nothing; it must land as a merge, not a byte-copy, and stay stable.
	it("a push into an agent dir with no settings.json writes the packages list and is stable", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-fresh-push-");
		const globalFile = path.join(globalAgentDir, "settings.json");

		writeJson(path.join(localPiDir, "settings.json"), {
			globalPackages: ["npm:a@1.0.0"],
			defaultProvider: "p",
		});

		const first = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(first.updated).toContain("settings.json");

		const written = JSON.parse(fs.readFileSync(globalFile, "utf-8")) as Record<string, unknown>;
		expect(written.packages).toEqual(["npm:a@1.0.0"]);
		expect(written).not.toHaveProperty("globalPackages");

		const second = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(second.updated).not.toContain("settings.json");
	});

	it("a pull adds no packages key to a project file that never had one", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-pull-no-packages-key-");
		const localFile = path.join(localPiDir, "settings.json");

		writeJson(localFile, { globalPackages: ["npm:proj@1.0.0"] });
		writeJson(path.join(globalAgentDir, "settings.json"), { packages: ["npm:global@1.0.0"] });

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localAfter = JSON.parse(fs.readFileSync(localFile, "utf-8")) as Record<string, unknown>;
		expect(localAfter.globalPackages).toEqual(["npm:global@1.0.0", "npm:proj@1.0.0"]);
		expect(localAfter).not.toHaveProperty("packages");
	});

	it("keeps target-only settings keys on pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-target-only-");
		const localFile = path.join(localPiDir, "settings.json");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const read = (file: string) =>
			JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;

		writeJson(localFile, { defaultProvider: "local-provider" });
		writeJson(globalFile, {
			defaultProvider: "global-provider",
			extensions: ["-builtin:mcp"],
		});

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const globalAfterPush = read(globalFile);
		expect(globalAfterPush.defaultProvider).toBe("global-provider");
		expect(globalAfterPush.extensions).toEqual(["-builtin:mcp"]);

		writeJson(localFile, { defaultProvider: "local", localOnly: true });
		writeJson(globalFile, { defaultProvider: "global", globalOnly: true });

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localAfterPull = read(localFile);
		expect(localAfterPull.defaultProvider).toBe("global");
		expect(localAfterPull.globalOnly).toBe(true);
		expect(localAfterPull.localOnly).toBe(true);
	});

	it("never copies lastChangelogVersion", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-changelog-key-");
		const localFile = path.join(localPiDir, "settings.json");
		const globalFile = path.join(globalAgentDir, "settings.json");
		const read = (file: string) =>
			JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;

		writeJson(localFile, { lastChangelogVersion: "0.99.2", theme: "light" });
		writeJson(globalFile, { lastChangelogVersion: "1.0.4", theme: "dark" });
		syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(read(globalFile).lastChangelogVersion).toBe("1.0.4");
		expect(read(globalFile).theme).toBe("dark");

		writeJson(globalFile, { theme: "dark" });
		syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(read(globalFile)).not.toHaveProperty("lastChangelogVersion");

		writeJson(globalFile, { lastChangelogVersion: "1.0.4" });
		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(read(localFile).lastChangelogVersion).toBe("0.99.2");
	});

	it("does not report merged JSON files as changed when only their layout differs", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-json-layout-");
		// Pi or an editor may save these files with 4-space indentation and no final newline.
		const settings = { defaultProvider: "p", theme: "dark" };
		const mcp = { mcpServers: { docs: { command: "docs-mcp" } } };
		fs.writeFileSync(path.join(localPiDir, "settings.json"), JSON.stringify(settings, null, 4));
		fs.writeFileSync(path.join(localPiDir, "mcp.json"), JSON.stringify(mcp, null, 4));

		const first = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(first.updated).toEqual(expect.arrayContaining(["settings.json", "mcp.json"]));
		const second = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(second.updated).toEqual([]);
	});

	it("falls back to byte-copy semantics when settings JSON is invalid", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-invalid-json-");

		const sourceRaw =
			'{\n  "defaultProvider": "source",\n  "globalPackages": ["npm:pi-mcp-adapter@1.0.0"]\n}\n';
		fs.writeFileSync(path.join(localPiDir, "settings.json"), sourceRaw, "utf-8");
		fs.writeFileSync(
			path.join(globalAgentDir, "settings.json"),
			"{ invalid json",
			"utf-8",
		);

		syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		const targetRaw = fs.readFileSync(
			path.join(globalAgentDir, "settings.json"),
			"utf-8",
		);
		expect(targetRaw).toBe(sourceRaw);
	});

	it("merges mcp.json servers without overwriting target-only entries", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-mcp-merge-");

		writeJson(path.join(localPiDir, "mcp.json"), {
			mcpServers: {
				localOnly: { command: "local-server" },
			},
		});
		writeJson(path.join(globalAgentDir, "mcp.json"), {
			mcpServers: {
				globalOnly: { command: "global-server" },
			},
		});

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localMcp = JSON.parse(
			fs.readFileSync(path.join(localPiDir, "mcp.json"), "utf-8"),
		) as {
			mcpServers: Record<string, unknown>;
		};
		expect(localMcp.mcpServers).toEqual({
			globalOnly: { command: "global-server" },
			localOnly: { command: "local-server" },
		});
	});

	it("keeps target mcp.json server definition when names conflict", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-mcp-conflict-");

		writeJson(path.join(localPiDir, "mcp.json"), {
			mcpServers: {
				shared: { command: "local-server" },
			},
		});
		writeJson(path.join(globalAgentDir, "mcp.json"), {
			mcpServers: {
				shared: { command: "global-server" },
			},
		});

		syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		const localMcp = JSON.parse(
			fs.readFileSync(path.join(localPiDir, "mcp.json"), "utf-8"),
		) as {
			mcpServers: Record<string, unknown>;
		};
		expect(localMcp.mcpServers).toEqual({
			shared: { command: "local-server" },
		});
	});

	it("does not delete target-only mcp.json during push sync", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-mcp-target-only-");

		writeJson(path.join(localPiDir, "settings.json"), {
			packages: [],
		});
		writeJson(path.join(globalAgentDir, "mcp.json"), {
			mcpServers: {
				globalOnly: { command: "global-server" },
			},
		});

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted.length).toBe(0);
		expect(
			JSON.parse(fs.readFileSync(path.join(globalAgentDir, "mcp.json"), "utf-8")),
		).toEqual({
			mcpServers: {
				globalOnly: { command: "global-server" },
			},
		});
	});

	it("skips syncing models.json for both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-models-skip-");

		writeJson(path.join(localPiDir, "models.json"), {
			localOnly: "keep-local",
		});
		writeJson(path.join(globalAgentDir, "models.json"), {
			globalOnly: "keep-global",
		});

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.updated.length).toBe(0);
		expect(pullResult.deleted.length).toBe(0);
		expect(
			JSON.parse(fs.readFileSync(path.join(localPiDir, "models.json"), "utf-8")),
		).toEqual({
			localOnly: "keep-local",
		});
		expect(
			JSON.parse(
				fs.readFileSync(path.join(globalAgentDir, "models.json"), "utf-8"),
			),
		).toEqual({
			globalOnly: "keep-global",
		});

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.updated.length).toBe(0);
		expect(pushResult.deleted.length).toBe(0);
		expect(
			JSON.parse(fs.readFileSync(path.join(localPiDir, "models.json"), "utf-8")),
		).toEqual({
			localOnly: "keep-local",
		});
		expect(
			JSON.parse(
				fs.readFileSync(path.join(globalAgentDir, "models.json"), "utf-8"),
			),
		).toEqual({
			globalOnly: "keep-global",
		});
	});

	it("skips syncing trust.json for both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-trust-skip-");

		writeJson(path.join(localPiDir, "trust.json"), {
			trustedDirectories: ["/local/only/path"],
		});
		writeJson(path.join(globalAgentDir, "trust.json"), {
			trustedDirectories: ["/global/only/path"],
		});

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.updated.length).toBe(0);
		expect(pullResult.deleted.length).toBe(0);
		expect(
			JSON.parse(fs.readFileSync(path.join(localPiDir, "trust.json"), "utf-8")),
		).toEqual({
			trustedDirectories: ["/local/only/path"],
		});
		expect(
			JSON.parse(
				fs.readFileSync(path.join(globalAgentDir, "trust.json"), "utf-8"),
			),
		).toEqual({
			trustedDirectories: ["/global/only/path"],
		});

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.updated.length).toBe(0);
		expect(pushResult.deleted.length).toBe(0);
		expect(
			JSON.parse(fs.readFileSync(path.join(localPiDir, "trust.json"), "utf-8")),
		).toEqual({
			trustedDirectories: ["/local/only/path"],
		});
		expect(
			JSON.parse(
				fs.readFileSync(path.join(globalAgentDir, "trust.json"), "utf-8"),
			),
		).toEqual({
			trustedDirectories: ["/global/only/path"],
		});
	});

	it("does not delete target-only trust.json during pull and push sync", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-trust-target-only-",
		);

		writeJson(path.join(localPiDir, "trust.json"), {
			trustedDirectories: ["/local/only/path"],
		});

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.deleted.length).toBe(0);
		expect(fs.existsSync(path.join(localPiDir, "trust.json"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "trust.json"))).toBe(false);

		writeJson(path.join(globalAgentDir, "trust.json"), {
			trustedDirectories: ["/global/only/path"],
		});

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted.length).toBe(0);
		expect(
			JSON.parse(
				fs.readFileSync(path.join(globalAgentDir, "trust.json"), "utf-8"),
			),
		).toEqual({
			trustedDirectories: ["/global/only/path"],
		});
	});

	it("skips syncing mcp-project-approvals.json for both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-mcp-approvals-skip-",
		);

		const localApprovals = {
			version: 1,
			approvals: [
				{
					projectRoot: "/local/only/root",
					serverName: "MCP_LOCAL",
					definitionHash: "local-hash",
					approvedAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		const globalApprovals = {
			version: 1,
			approvals: [
				{
					projectRoot: "/global/only/root",
					serverName: "MCP_GLOBAL",
					definitionHash: "global-hash",
					approvedAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};

		writeJson(path.join(localPiDir, "mcp-project-approvals.json"), localApprovals);
		writeJson(
			path.join(globalAgentDir, "mcp-project-approvals.json"),
			globalApprovals,
		);

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.updated.length).toBe(0);
		expect(pullResult.deleted.length).toBe(0);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(localPiDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(localApprovals);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(globalAgentDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(globalApprovals);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.updated.length).toBe(0);
		expect(pushResult.deleted.length).toBe(0);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(localPiDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(localApprovals);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(globalAgentDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(globalApprovals);
	});

	it("does not delete target-only mcp-project-approvals.json during pull and push sync", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-mcp-approvals-target-only-",
		);

		const globalApprovals = {
			version: 1,
			approvals: [
				{
					projectRoot: "/global/only/root",
					serverName: "MCP_GLOBAL",
					definitionHash: "global-hash",
					approvedAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		writeJson(
			path.join(globalAgentDir, "mcp-project-approvals.json"),
			globalApprovals,
		);

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.deleted.length).toBe(0);
		expect(
			fs.existsSync(path.join(localPiDir, "mcp-project-approvals.json")),
		).toBe(false);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(globalAgentDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(globalApprovals);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted.length).toBe(0);
		expect(
			fs.existsSync(path.join(localPiDir, "mcp-project-approvals.json")),
		).toBe(false);
		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(globalAgentDir, "mcp-project-approvals.json"),
					"utf-8",
				),
			),
		).toEqual(globalApprovals);
	});

	it("skips syncing top-level AGENTS.md for both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-agents-md-skip-");

		fs.writeFileSync(
			path.join(localPiDir, "AGENTS.md"),
			"# local contract\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(globalAgentDir, "AGENTS.md"),
			"# global contract\n",
			"utf-8",
		);
		fs.mkdirSync(path.join(localPiDir, "extensions"), { recursive: true });
		fs.writeFileSync(
			path.join(localPiDir, "extensions", "AGENTS.md"),
			"# nested local contract\n",
			"utf-8",
		);

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.deleted.length).toBe(0);
		expect(fs.readFileSync(path.join(localPiDir, "AGENTS.md"), "utf-8")).toBe(
			"# local contract\n",
		);
		expect(fs.readFileSync(path.join(globalAgentDir, "AGENTS.md"), "utf-8")).toBe(
			"# global contract\n",
		);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted.length).toBe(0);
		expect(pushResult.updated).toEqual(["extensions/AGENTS.md"]);
		expect(fs.readFileSync(path.join(localPiDir, "AGENTS.md"), "utf-8")).toBe(
			"# local contract\n",
		);
		expect(fs.readFileSync(path.join(globalAgentDir, "AGENTS.md"), "utf-8")).toBe(
			"# global contract\n",
		);
		expect(
			fs.readFileSync(
				path.join(globalAgentDir, "extensions", "AGENTS.md"),
				"utf-8",
			),
		).toBe("# nested local contract\n");
	});

	it("does not delete target-only AGENTS.md during pull and push sync", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-agents-md-target-only-",
		);

		fs.writeFileSync(
			path.join(localPiDir, "AGENTS.md"),
			"# local contract\n",
			"utf-8",
		);

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.deleted.length).toBe(0);
		expect(fs.existsSync(path.join(localPiDir, "AGENTS.md"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "AGENTS.md"))).toBe(false);

		fs.writeFileSync(
			path.join(globalAgentDir, "AGENTS.md"),
			"# global contract\n",
			"utf-8",
		);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted.length).toBe(0);
		expect(fs.readFileSync(path.join(globalAgentDir, "AGENTS.md"), "utf-8")).toBe(
			"# global contract\n",
		);
	});

	it("syncs skill-library files during pull, including nested AGENTS.md", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-skill-library-pull-",
		);

		const skillDir = path.join(globalAgentDir, "skill-library", "refactoring-ui");
		fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
		fs.writeFileSync(
			path.join(globalAgentDir, "skill-library", "AGENTS.md"),
			"# library index\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			"---\nname: refactoring-ui\n---\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(skillDir, "references", "spacing.md"),
			"# spacing\n",
			"utf-8",
		);

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(result.updated).toEqual([
			"skill-library/AGENTS.md",
			"skill-library/refactoring-ui/SKILL.md",
			"skill-library/refactoring-ui/references/spacing.md",
		]);
		expect(
			fs.readFileSync(
				path.join(localPiDir, "skill-library", "AGENTS.md"),
				"utf-8",
			),
		).toBe("# library index\n");
		expect(
			fs.readFileSync(
				path.join(localPiDir, "skill-library", "refactoring-ui", "SKILL.md"),
				"utf-8",
			),
		).toBe("---\nname: refactoring-ui\n---\n");
		expect(
			fs.readFileSync(
				path.join(
					localPiDir,
					"skill-library",
					"refactoring-ui",
					"references",
					"spacing.md",
				),
				"utf-8",
			),
		).toBe("# spacing\n");
	});

	it("syncs skill-library files during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-skill-library-push-",
		);

		const skillDir = path.join(localPiDir, "skill-library", "mom-test");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(
			path.join(localPiDir, "skill-library", "AGENTS.md"),
			"# local library index\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			"---\nname: mom-test\n---\n",
			"utf-8",
		);

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.updated).toEqual([
			"skill-library/AGENTS.md",
			"skill-library/mom-test/SKILL.md",
		]);
		expect(
			fs.readFileSync(
				path.join(globalAgentDir, "skill-library", "AGENTS.md"),
				"utf-8",
			),
		).toBe("# local library index\n");
		expect(
			fs.readFileSync(
				path.join(globalAgentDir, "skill-library", "mom-test", "SKILL.md"),
				"utf-8",
			),
		).toBe("---\nname: mom-test\n---\n");
	});

	it("mirrors skill-library deletions in both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-skill-library-mirror-",
		);

		const localSkill = path.join(localPiDir, "skill-library", "local-only-skill");
		fs.mkdirSync(localSkill, { recursive: true });
		fs.writeFileSync(path.join(localSkill, "SKILL.md"), "local only\n", "utf-8");

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.deleted).toEqual([
			"skill-library/local-only-skill/SKILL.md",
		]);
		expect(fs.existsSync(path.join(localSkill, "SKILL.md"))).toBe(false);

		const globalSkill = path.join(
			globalAgentDir,
			"skill-library",
			"global-only-skill",
		);
		fs.mkdirSync(globalSkill, { recursive: true });
		fs.writeFileSync(
			path.join(globalSkill, "SKILL.md"),
			"global only\n",
			"utf-8",
		);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted).toEqual([
			"skill-library/global-only-skill/SKILL.md",
		]);
		expect(fs.existsSync(path.join(globalSkill, "SKILL.md"))).toBe(false);
	});

	// A valid ledger entry the sync-side preservation is keyed on; the hash is never
	// checked by sync, only the key's presence.
	function ledgerEntry(kind: "library" | "project-skills", name: string): Record<string, unknown> {
		return {
			key: `${kind}:${name}`,
			name,
			locationKind: kind,
			treeSha256: "a".repeat(64),
			verdict: "PASS",
			auditedAt: "2026-12-01T00:00:00.000Z",
			source: "https://example.com/upstream.git",
			commit: null,
			approvedBy: "human-dialog",
		};
	}

	it("pull keeps ledgered skill folders", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-ledgered-pull-keep-");
		const imported = path.join(localPiDir, "skill-library", "imp");
		const own = path.join(localPiDir, "skills", "own");
		fs.mkdirSync(imported, { recursive: true });
		fs.writeFileSync(path.join(imported, "SKILL.md"), "---\nname: imp\n---\n", "utf-8");
		fs.mkdirSync(own, { recursive: true });
		fs.writeFileSync(path.join(own, "SKILL.md"), "---\nname: own\n---\n", "utf-8");
		const entries = [ledgerEntry("library", "imp"), ledgerEntry("project-skills", "own")];
		writeJson(path.join(localPiDir, "skill-audit", "ledger.json"), { schema: 1, entries });
		// The global copy mirrors the project ledger, as after a push.
		writeJson(path.join(globalAgentDir, "skill-audit", "ledger.json"), { schema: 1, entries });

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(imported, "SKILL.md"))).toBe(true);
		expect(fs.existsSync(path.join(own, "SKILL.md"))).toBe(true);
	});

	it("pull keeps the project ledger when the global copy has none", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-ledger-no-global-");
		const imported = path.join(localPiDir, "skill-library", "imp");
		fs.mkdirSync(imported, { recursive: true });
		fs.writeFileSync(path.join(imported, "SKILL.md"), "---\nname: imp\n---\n", "utf-8");
		writeJson(path.join(localPiDir, "skill-audit", "ledger.json"), {
			schema: 1,
			entries: [ledgerEntry("library", "imp")],
		});

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		// Losing the ledger blocks every skill (the gate fails closed), so a pull without
		// a global twin keeps the project copy alongside the ledgered folder it covers.
		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "skill-audit", "ledger.json"))).toBe(true);
		expect(fs.existsSync(path.join(imported, "SKILL.md"))).toBe(true);
	});

	it("pull deletes unledgered skill folders, even when a ledger exists", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-unledgered-pull-");
		const plain = path.join(localPiDir, "skill-library", "plain");
		fs.mkdirSync(plain, { recursive: true });
		fs.writeFileSync(path.join(plain, "SKILL.md"), "plain\n", "utf-8");
		writeJson(path.join(localPiDir, "skill-audit", "ledger.json"), {
			schema: 1,
			entries: [ledgerEntry("library", "other")],
		});

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		// The unledgered folder goes; the project-only ledger itself stays — without it
		// every skill is blocked (fail closed), whatever the global side holds.
		expect(result.deleted).toEqual(["skill-library/plain/SKILL.md"]);
		expect(fs.existsSync(path.join(plain, "SKILL.md"))).toBe(false);
		expect(fs.existsSync(path.join(localPiDir, "skill-audit", "ledger.json"))).toBe(true);
	});

	it("corrupt ledger aborts sync before any delete (AC18)", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-corrupt-ledger-");
		const plain = path.join(localPiDir, "skill-library", "plain");
		fs.mkdirSync(plain, { recursive: true });
		fs.writeFileSync(path.join(plain, "SKILL.md"), "plain\n", "utf-8");
		fs.mkdirSync(path.join(globalAgentDir, "skills", "only-global"), { recursive: true });
		fs.writeFileSync(path.join(globalAgentDir, "skills", "only-global", "SKILL.md"), "global\n", "utf-8");
		fs.mkdirSync(path.join(localPiDir, "skill-audit"), { recursive: true });
		fs.writeFileSync(path.join(localPiDir, "skill-audit", "ledger.json"), "{not json", "utf-8");

		expect(() => syncManagedPiDirectory("pull", localPiDir, globalAgentDir)).toThrow(
			/skill-audit ledger/,
		);
		// The abort lands before any copy and before any delete.
		expect(fs.existsSync(path.join(plain, "SKILL.md"))).toBe(true);
		expect(fs.existsSync(path.join(localPiDir, "skills", "only-global"))).toBe(false);
	});

	it("push copies a ledgered skill and the audit ledger to global", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-ledgered-push-");
		const imported = path.join(localPiDir, "skill-library", "imp");
		fs.mkdirSync(imported, { recursive: true });
		fs.writeFileSync(path.join(imported, "SKILL.md"), "---\nname: imp\n---\n", "utf-8");
		writeJson(path.join(localPiDir, "skill-audit", "ledger.json"), {
			schema: 1,
			entries: [ledgerEntry("library", "imp")],
		});

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.updated.sort()).toEqual([
			"skill-audit/ledger.json",
			"skill-library/imp/SKILL.md",
		]);
		expect(fs.existsSync(path.join(globalAgentDir, "skill-audit", "ledger.json"))).toBe(true);
	});

	it("keeps a global skill-import.json on push and never copies it into the project on pull", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-skill-import-config-");
		writeJson(path.join(globalAgentDir, "skill-import.json"), { repo: "/abs/repo" });

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		const pulled = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(pushed.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "skill-import.json"))).toBe(true);
		expect(pulled.updated).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "skill-import.json"))).toBe(false);
	});

	// The agent-dir ledger of a linked package is the one trust record a package swap
	// cannot forge, so neither direction of the sync may touch or ship it.
	it("push keeps a linked-package ledger under skill-audit/linked and a dry run does not list it", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-linked-ledger-keep-");
		const linkedFile = path.join(globalAgentDir, "skill-audit", "linked", `${"a".repeat(64)}.json`);
		writeJson(linkedFile, { schema: 1, entries: [] });

		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(dry.deleted.filter((rel) => rel.split(path.sep).join("/").startsWith("skill-audit/linked/"))).toEqual([]);

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushed.deleted.filter((rel) => rel.split(path.sep).join("/").startsWith("skill-audit/linked/"))).toEqual([]);
		expect(fs.existsSync(linkedFile)).toBe(true);
	});

	it("push never overwrites a linked-package ledger with a repo file of the same relative path", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-linked-ledger-overwrite-");
		const rel = path.join("skill-audit", "linked", `${"b".repeat(64)}.json`);
		writeJson(path.join(globalAgentDir, rel), { schema: 1, entries: [{ key: "project-skills:kept" }] });
		writeJson(path.join(localPiDir, rel), { schema: 1, entries: [] });

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(pushed.updated.filter((rel2) => rel2.split(path.sep).join("/").startsWith("skill-audit/linked/"))).toEqual([]);
		expect(JSON.parse(fs.readFileSync(path.join(globalAgentDir, rel), "utf8")).entries).toHaveLength(1);
	});

	it("pull copies no linked-package ledger into the repo", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-linked-ledger-pull-");
		writeJson(path.join(globalAgentDir, "skill-audit", "linked", `${"c".repeat(64)}.json`), { schema: 1, entries: [] });

		const pulled = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(pulled.updated.filter((rel) => rel.split(path.sep).join("/").startsWith("skill-audit/linked/"))).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "skill-audit", "linked"))).toBe(false);
	});

	// pi installs itself inside the agent dir — `install/` holds the managed releases,
	// `bin/pi` is the launcher that execs the current one. A push must never copy,
	// overwrite, delete, or list the global copies; a pull imports nothing from the
	// global install and deletes a repo-side twin like any other target-only file.
	const isPiInstallRelativePath = (rel: string) => {
		const normalized = rel.split(path.sep).join("/");
		return normalized === "bin/pi" || normalized.startsWith("install/");
	};

	it("push keeps pi's self-managed install and launcher; a dry run does not list them", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-managed-install-keep-");
		const currentVersion = path.join(globalAgentDir, "install", "current-version");
		const releaseLauncher = path.join(
			globalAgentDir,
			"install",
			"releases",
			"1.8.0",
			"node_modules",
			".bin",
			"pi",
		);
		const staging = path.join(globalAgentDir, "install", "staging");
		const launcher = path.join(globalAgentDir, "bin", "pi");
		fs.mkdirSync(path.dirname(releaseLauncher), { recursive: true });
		fs.mkdirSync(staging, { recursive: true });
		fs.mkdirSync(path.dirname(launcher), { recursive: true });
		fs.writeFileSync(currentVersion, "1.8.0\n", "utf-8");
		fs.writeFileSync(releaseLauncher, "#!/bin/sh\n", "utf-8");
		fs.writeFileSync(launcher, "#!/bin/sh\nexec pi\n", "utf-8");

		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(dry.deleted.filter(isPiInstallRelativePath)).toEqual([]);

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushed.deleted.filter(isPiInstallRelativePath)).toEqual([]);
		expect(fs.existsSync(currentVersion)).toBe(true);
		expect(fs.existsSync(releaseLauncher)).toBe(true);
		expect(fs.existsSync(staging)).toBe(true);
		expect(fs.existsSync(launcher)).toBe(true);
		expect(protectedConfigChanges(pushed, globalAgentDir)).not.toContain("bin/pi");
	});

	it("push never overwrites pi's install or launcher with repo files of the same relative path", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-managed-install-overwrite-");
		const globalVersion = path.join(globalAgentDir, "install", "current-version");
		const globalLauncher = path.join(globalAgentDir, "bin", "pi");
		fs.mkdirSync(path.dirname(globalVersion), { recursive: true });
		fs.writeFileSync(globalVersion, "1.8.0\n", "utf-8");
		fs.mkdirSync(path.dirname(globalLauncher), { recursive: true });
		fs.writeFileSync(globalLauncher, "real launcher\n", "utf-8");
		fs.mkdirSync(path.join(localPiDir, "install"), { recursive: true });
		fs.writeFileSync(path.join(localPiDir, "install", "current-version"), "9.9.9\n", "utf-8");
		fs.mkdirSync(path.join(localPiDir, "bin"), { recursive: true });
		fs.writeFileSync(path.join(localPiDir, "bin", "pi"), "fake launcher\n", "utf-8");

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(pushed.updated).not.toContain("install/current-version");
		expect(pushed.updated).not.toContain("bin/pi");
		expect(fs.readFileSync(globalVersion, "utf-8")).toBe("1.8.0\n");
		expect(fs.readFileSync(globalLauncher, "utf-8")).toBe("real launcher\n");
	});

	it("pull copies no part of pi's self-managed install into the repo", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-managed-install-pull-");
		const currentVersion = path.join(globalAgentDir, "install", "current-version");
		const releaseLauncher = path.join(
			globalAgentDir,
			"install",
			"releases",
			"1.8.0",
			"node_modules",
			".bin",
			"pi",
		);
		const launcher = path.join(globalAgentDir, "bin", "pi");
		fs.mkdirSync(path.dirname(releaseLauncher), { recursive: true });
		fs.mkdirSync(path.dirname(launcher), { recursive: true });
		fs.writeFileSync(currentVersion, "1.8.0\n", "utf-8");
		fs.writeFileSync(releaseLauncher, "#!/bin/sh\n", "utf-8");
		fs.writeFileSync(launcher, "#!/bin/sh\nexec pi\n", "utf-8");

		const pulled = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(pulled.updated.filter(isPiInstallRelativePath)).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "install"))).toBe(false);
		expect(fs.existsSync(path.join(localPiDir, "bin", "pi"))).toBe(false);
	});

	// The rule is a scalpel, not a net: only the launcher file `bin/pi` is pi's own.
	it("push still deletes a global-only bin file pi does not manage", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-bin-not-pi-");
		const launcher = path.join(globalAgentDir, "bin", "pi");
		const otherTool = path.join(globalAgentDir, "bin", "other-tool");
		fs.mkdirSync(path.dirname(launcher), { recursive: true });
		fs.writeFileSync(launcher, "#!/bin/sh\nexec pi\n", "utf-8");
		fs.writeFileSync(otherTool, "#!/bin/sh\n", "utf-8");

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(pushed.deleted).toContain("bin/other-tool");
		expect(pushed.deleted).not.toContain("bin/pi");
		expect(fs.existsSync(otherTool)).toBe(false);
		expect(fs.existsSync(launcher)).toBe(true);
	});

	// pi writes its own crash log, `crashes.json`, at the top level of the agent
	// dir. Per-machine runtime state: a push must not delete it, and a pull must not
	// import it into the repo.
	it("push keeps a global crashes.json; a dry run does not list it", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-crashes-keep-");
		const crashes = path.join(globalAgentDir, "crashes.json");
		writeJson(crashes, [{ error: "write EPIPE" }]);

		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(dry.deleted).not.toContain("crashes.json");

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushed.deleted).not.toContain("crashes.json");
		expect(fs.existsSync(crashes)).toBe(true);

		const pulled = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pulled.updated).not.toContain("crashes.json");
		expect(fs.existsSync(path.join(localPiDir, "crashes.json"))).toBe(false);
	});

	// The rule is top-level-only, so it cannot hide a file the sync should manage:
	// a backup copy or a same-named file inside a skill folder is still pruned.
	it("push still deletes a crashes.json lookalike pi does not write", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-crashes-lookalike-");
		const backup = path.join(globalAgentDir, "crashes.json.bak");
		const nested = path.join(globalAgentDir, "skills", "foo", "crashes.json");
		fs.writeFileSync(backup, "[]", "utf-8");
		fs.mkdirSync(path.dirname(nested), { recursive: true });
		fs.writeFileSync(nested, "[]", "utf-8");

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(pushed.deleted).toContain("crashes.json.bak");
		expect(pushed.deleted).toContain(path.join("skills", "foo", "crashes.json"));
		expect(fs.existsSync(backup)).toBe(false);
		expect(fs.existsSync(nested)).toBe(false);
	});

	it("push copies the skill-import extension and its lib file to global, not project-only", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-skill-import-ext-");
		const ext = path.join(localPiDir, "extensions", "skill-import.ts");
		const lib = path.join(localPiDir, "extensions", "lib", "skill-import.ts");
		fs.mkdirSync(path.dirname(lib), { recursive: true });
		fs.writeFileSync(ext, "skill-import\n", "utf-8");
		fs.writeFileSync(lib, "skill-import lib\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(isProjectOnlyExtensionPath("skill-import.ts")).toBe(false);
		expect(isProjectOnlyExtensionPath("lib/skill-import.ts")).toBe(false);
		expect(result.updated.sort()).toEqual([
			"extensions/lib/skill-import.ts",
			"extensions/skill-import.ts",
		]);
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "skill-import.ts"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "lib", "skill-import.ts"))).toBe(true);
	});

	it("skips syncing global runtime cache files for both pull and push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-cache-skip-");

		const cachePaths = [
			"mcp-cache.json",
			"models-store.json",
			"pi-cache-optimizer-stats.d/stats.json",
		];

		for (const relativePath of cachePaths) {
			fs.mkdirSync(path.dirname(path.join(localPiDir, relativePath)), {
				recursive: true,
			});
			fs.mkdirSync(path.dirname(path.join(globalAgentDir, relativePath)), {
				recursive: true,
			});
			fs.writeFileSync(
				path.join(localPiDir, relativePath),
				"local cache\n",
				"utf-8",
			);
			fs.writeFileSync(
				path.join(globalAgentDir, relativePath),
				"global cache\n",
				"utf-8",
			);
		}

		const pullResult = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pullResult.updated.length).toBe(0);
		expect(pullResult.deleted.length).toBe(0);

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.updated.length).toBe(0);
		expect(pushResult.deleted.length).toBe(0);

		for (const relativePath of cachePaths) {
			expect(fs.readFileSync(path.join(localPiDir, relativePath), "utf-8")).toBe(
				"local cache\n",
			);
			expect(
				fs.readFileSync(path.join(globalAgentDir, relativePath), "utf-8"),
			).toBe("global cache\n");
		}
	});

	it("does not delete target-only global runtime cache files during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-cache-target-only-",
		);

		fs.writeFileSync(
			path.join(globalAgentDir, "mcp-cache.json"),
			"{}\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(globalAgentDir, "models-store.json"),
			"{}\n",
			"utf-8",
		);
		fs.mkdirSync(path.join(globalAgentDir, "pi-cache-optimizer-stats.d"), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(globalAgentDir, "pi-cache-optimizer-stats.d", "stats.json"),
			"{}\n",
			"utf-8",
		);
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "mcp-cache.json"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "models-store.json"))).toBe(
			true,
		);
		expect(
			fs.existsSync(
				path.join(globalAgentDir, "pi-cache-optimizer-stats.d", "stats.json"),
			),
		).toBe(true);
	});

	it("does not delete target-only claude-bridge state during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-claude-bridge-target-only-",
		);

		for (const name of ["claude-bridge.json", "claude-bridge-diag.log"]) {
			fs.writeFileSync(path.join(globalAgentDir, name), "{}\n", "utf-8");
		}
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "claude-bridge.json"))).toBe(
			true,
		);
		expect(
			fs.existsSync(path.join(globalAgentDir, "claude-bridge-diag.log")),
		).toBe(true);
	});

	it("does not delete a leftover target-only state folder during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-guard-state-");
		writeJson(path.join(globalAgentDir, "state", "guard-judged", "toolu_abc"), {
			tool: "bash",
		});
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const push = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(push.deleted).toEqual([]);
		expect(
			fs.existsSync(path.join(globalAgentDir, "state", "guard-judged", "toolu_abc")),
		).toBe(true);

		const pull = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pull.updated).not.toContain("state/guard-judged/toolu_abc");
		expect(fs.existsSync(path.join(localPiDir, "state"))).toBe(false);
	});

	it("does not delete target-only claude-bridge sessions and the MCP upgrade marker during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-runtime-state-");
		fs.mkdirSync(path.join(globalAgentDir, "claude-bridge", "sessions"), { recursive: true });
		fs.writeFileSync(path.join(globalAgentDir, "claude-bridge", "sessions", "s-1.json"), "{}\n", "utf-8");
		fs.writeFileSync(path.join(globalAgentDir, "mcp-last-seen-version.json"), "{}\n", "utf-8");
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "claude-bridge", "sessions", "s-1.json"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "mcp-last-seen-version.json"))).toBe(true);
	});

	it("does not delete target-only zentui config and custom themes during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-ui-config-");
		fs.mkdirSync(path.join(globalAgentDir, "themes"), { recursive: true });
		fs.writeFileSync(path.join(globalAgentDir, "themes", "my-dark.json"), "{}\n", "utf-8");
		fs.writeFileSync(path.join(globalAgentDir, "zentui.json"), "{}\n", "utf-8");
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "themes", "my-dark.json"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "zentui.json"))).toBe(true);
	});

	it("does not mirror pi-subagents per-machine settings in either direction", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-subagents-state-");
		fs.writeFileSync(
			path.join(globalAgentDir, "subagents.json"),
			"{\n  \"showModel\": true\n}\n",
			"utf-8",
		);

		const push = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(push.updated).toEqual([]);
		expect(push.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "subagents.json"))).toBe(true);

		const pull = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pull.updated).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "subagents.json"))).toBe(false);
	});

	it("does not mirror Plannotator per-machine settings in either direction", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-plannotator-state-");
		fs.writeFileSync(
			path.join(globalAgentDir, "plannotator.json"),
			"{\n  \"agentTool\": true\n}\n",
			"utf-8",
		);

		const push = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(push.updated).toEqual([]);
		expect(push.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "plannotator.json"))).toBe(true);

		const pull = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);
		expect(pull.updated).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "plannotator.json"))).toBe(false);
	});

	it("does not delete target-only compact-tools notice markers during push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-notices-");
		fs.mkdirSync(path.join(globalAgentDir, "compact-tools-notices"), { recursive: true });
		fs.writeFileSync(path.join(globalAgentDir, "compact-tools-notices", "0.14.2"), "", "utf-8");
		fs.writeFileSync(path.join(localPiDir, "settings.json"), "{}\n", "utf-8");

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "compact-tools-notices", "0.14.2"))).toBe(true);
	});

	it("does not pull managed global extension directories into local project config", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-global-extension-dirs-",
		);
		const localPlanMode = path.join(
			localPiDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);
		const globalPlanMode = path.join(
			globalAgentDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);
		const localCustomExtension = path.join(
			localPiDir,
			"extensions",
			"read-boundary-guard.ts",
		);

		fs.mkdirSync(path.dirname(localPlanMode), { recursive: true });
		fs.writeFileSync(
			localPlanMode,
			"export default function localPlanMode() {}\n",
			"utf-8",
		);
		fs.mkdirSync(path.dirname(globalPlanMode), { recursive: true });
		fs.writeFileSync(
			globalPlanMode,
			"export default function globalPlanMode() {}\n",
			"utf-8",
		);
		fs.writeFileSync(
			localCustomExtension,
			"export default function readBoundaryGuard() {}\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(globalAgentDir, "extensions", "plan-mode", ".pi-managed"),
			"",
			"utf-8",
		);

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(result.updated.length).toBe(0);
		expect(result.directoriesRemoved.length).toBe(1);
		expect(fs.existsSync(localPlanMode)).toBe(false);
		expect(fs.existsSync(path.dirname(localPlanMode))).toBe(false);
		expect(fs.existsSync(localCustomExtension)).toBe(true);
	});

	it("does not push local extension directories that duplicate managed global plugin extensions", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-global-extension-dir-push-",
		);
		const localPlanMode = path.join(
			localPiDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);
		const globalPlanMode = path.join(
			globalAgentDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);
		const localCustomExtension = path.join(
			localPiDir,
			"extensions",
			"read-boundary-guard.ts",
		);

		fs.mkdirSync(path.dirname(localPlanMode), { recursive: true });
		fs.writeFileSync(
			localPlanMode,
			"export default function localPlanMode() {}\n",
			"utf-8",
		);
		fs.mkdirSync(path.dirname(globalPlanMode), { recursive: true });
		fs.writeFileSync(
			globalPlanMode,
			"export default function globalPlanMode() {}\n",
			"utf-8",
		);
		fs.writeFileSync(
			localCustomExtension,
			"export default function readBoundaryGuard() {}\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(globalAgentDir, "extensions", "plan-mode", ".pi-managed"),
			"",
			"utf-8",
		);

		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

		expect(result.updated.length).toBe(1);
		expect(result.directoriesRemoved.length).toBe(1);
		expect(fs.existsSync(localPlanMode)).toBe(false);
		expect(fs.readFileSync(globalPlanMode, "utf-8")).toBe(
			"export default function globalPlanMode() {}\n",
		);
		expect(
			fs.existsSync(
				path.join(globalAgentDir, "extensions", "read-boundary-guard.ts"),
			),
		).toBe(true);
	});

	it("preserves local extension directories whose global counterpart lacks the .pi-managed marker", () => {
		const { localPiDir, globalAgentDir } = setupRoots(
			"pi-sync-unmanaged-extension-keep-",
		);
		const localPlanMode = path.join(
			localPiDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);
		const globalPlanMode = path.join(
			globalAgentDir,
			"extensions",
			"plan-mode",
			"index.ts",
		);

		fs.mkdirSync(path.dirname(localPlanMode), { recursive: true });
		fs.writeFileSync(
			localPlanMode,
			"export default function localPlanMode() {}\n",
			"utf-8",
		);
		fs.mkdirSync(path.dirname(globalPlanMode), { recursive: true });
		fs.writeFileSync(
			globalPlanMode,
			"export default function globalPlanMode() {}\n",
			"utf-8",
		);

		const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(result.directoriesRemoved.length).toBe(0);
		expect(fs.existsSync(localPlanMode)).toBe(true);
	});

	it("never deletes or copies sandbox runtime state on push or pull", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-sandbox-state-");
		const liveSettings = path.join(globalAgentDir, "sandbox-run", "123-abc.json");
		const policy = path.join(globalAgentDir, "sandbox.json");
		writeJson(liveSettings, { network: {} });
		writeJson(policy, { allowedDomains: ["example.com"] });

		const pushed = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		const pulled = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

		expect(pushed.deleted).toEqual([]);
		expect(fs.existsSync(liveSettings)).toBe(true);
		expect(fs.existsSync(policy)).toBe(true);
		expect(pulled.updated).toEqual([]);
		expect(fs.existsSync(path.join(localPiDir, "sandbox-run"))).toBe(false);
		expect(fs.existsSync(path.join(localPiDir, "sandbox.json"))).toBe(false);
	});

	describe("project-only extension files", () => {
		function writeFile(filePath: string, content: string): void {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, content, "utf-8");
		}

		// Step 6 of the nono spec rolled the sandbox out globally: nothing stays project-only.
		it("lists no file, so the sandbox extension rolls out globally", () => {
			expect([...PROJECT_ONLY_EXTENSION_FILES]).toEqual([]);
			expect(isProjectOnlyExtensionPath("sandbox-bash.ts")).toBe(false);
			expect(isProjectOnlyExtensionPath("lib/sandbox-bash.ts")).toBe(false);
		});

		it("push copies the sandbox extension files like any other extension file", () => {
			const { localPiDir, globalAgentDir } = setupRoots("pi-sync-sandbox-rollout-push-");
			writeFile(path.join(localPiDir, "extensions", "sandbox-bash.ts"), "sandbox\n");
			writeFile(path.join(localPiDir, "extensions", "lib", "sandbox-bash.ts"), "core\n");

			const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

			expect(result.updated.sort()).toEqual(["extensions/lib/sandbox-bash.ts", "extensions/sandbox-bash.ts"]);
			expect(fs.readFileSync(path.join(globalAgentDir, "extensions", "sandbox-bash.ts"), "utf-8")).toBe("sandbox\n");
		});

		it("pull brings a changed global sandbox extension back into the project", () => {
			const { localPiDir, globalAgentDir } = setupRoots("pi-sync-sandbox-rollout-pull-");
			writeFile(path.join(localPiDir, "extensions", "sandbox-bash.ts"), "project\n");
			writeFile(path.join(globalAgentDir, "extensions", "sandbox-bash.ts"), "global\n");

			const result = syncManagedPiDirectory("pull", localPiDir, globalAgentDir);

			expect(result.updated).toEqual(["extensions/sandbox-bash.ts"]);
		});

		it("keeps sandbox-run/ and sandbox.json on the keep list", () => {
			const { localPiDir, globalAgentDir } = setupRoots("pi-sync-sandbox-keep-");
			writeFile(path.join(localPiDir, "extensions", "gates.ts"), "gates\n");
			writeFile(path.join(globalAgentDir, "sandbox-run", "1-a.json"), "{}\n");
			writeFile(path.join(globalAgentDir, "sandbox.json"), "{}\n");

			const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);

			expect(result.deleted).toEqual([]);
			expect(fs.existsSync(path.join(globalAgentDir, "sandbox-run", "1-a.json"))).toBe(true);
			expect(fs.existsSync(path.join(globalAgentDir, "sandbox.json"))).toBe(true);
		});
	});

	describe("file modes on push", () => {
		it("keeps the shipped binaries executable, since push copies their mode", () => {
			const bin = path.join(REPO_ROOT, ".pi/bin");
			const files = fs.readdirSync(bin).filter((name) => fs.statSync(path.join(bin, name)).isFile());
			expect(files.length).toBeGreaterThan(0);
			for (const file of files) expect(fs.statSync(path.join(bin, file)).mode & 0o111, file).toBe(0o111);
		});

		it("keeps the source mode and repairs a mode-only drift", () => {
			const { localPiDir, globalAgentDir } = setupRoots("pi-sync-mode-");
			const hook = path.join(localPiDir, "security/git-hooks/pre-commit");
			fs.mkdirSync(path.dirname(hook), { recursive: true });
			fs.writeFileSync(hook, "#!/bin/sh\n");
			fs.chmodSync(hook, 0o755);
			const target = path.join(globalAgentDir, "security/git-hooks/pre-commit");

			syncManagedPiDirectory("push", localPiDir, globalAgentDir);
			expect(fs.statSync(target).mode & 0o777).toBe(0o755);

			fs.chmodSync(target, 0o644);
			const drift = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
			expect(drift.updated).toEqual(["security/git-hooks/pre-commit"]);
			expect(fs.statSync(target).mode & 0o777).toBe(0o755);

			expect(syncManagedPiDirectory("push", localPiDir, globalAgentDir).updated).toEqual([]);
		});

		it("ships the security hooks so a commit through the synced copy is blocked", () => {
			const { localPiDir, globalAgentDir } = setupRoots("pi-sync-security-");
			fs.cpSync(path.join(REPO_ROOT, ".pi/security"), path.join(localPiDir, "security"), { recursive: true });
			syncManagedPiDirectory("push", localPiDir, globalAgentDir);

			const hooks = path.join(globalAgentDir, "security/git-hooks");
			for (const file of fs.readdirSync(hooks)) expect(fs.statSync(path.join(hooks, file)).mode & 0o777).toBe(0o755);

			const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-commit-"));
			tmpRoots.push(repo);
			const env = {
				...process.env,
				PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
				GIT_CONFIG_GLOBAL: path.join(repo, ".gitconfig-test"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.invalid",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.invalid",
			};
			const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
			fs.writeFileSync(env.GIT_CONFIG_GLOBAL, `[core]\n\thooksPath = ${hooks}\n`);
			git("init", "-q");
			fs.writeFileSync(path.join(repo, "a.ts"), `const k = "${fakeSecrets.aws}";\n`);
			git("add", "a.ts");
			const commit = git("commit", "-q", "-m", "x");
			expect(commit.status).not.toBe(0);
			expect(commit.stderr).toContain("AWS access key ID");
		}, 120_000);

		it("pushes the real tree twice: only CLAUDE.md lands in HOME and the second run has no changes", () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-real-"));
			tmpRoots.push(root);
			const home = path.join(root, "home");
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(home);

			expect(runSyncScript(REPO_ROOT, home, agentDir).status).toBe(0);
			const second = runSyncScript(REPO_ROOT, home, agentDir);
			expect(second.status).toBe(0);
			expect(second.stdout).toContain("No changes.");
			expect(listFiles(home)).toEqual([path.join(".claude", "CLAUDE.md")]);
		}, 240_000);
	});

	describe("security policy check before push", () => {
		function setupProject(policySource: string) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-policy-check-"));
			tmpRoots.push(root);
			const security = path.join(root, "project/.pi/security");
			fs.mkdirSync(security, { recursive: true });
			fs.copyFileSync(path.join(REPO_ROOT, ".pi/security/guard-core.ts"), path.join(security, "guard-core.ts"));
			fs.writeFileSync(path.join(security, "policy.ts"), policySource);
			const agentDir = path.join(root, "agent");
			const existing = path.join(agentDir, "security/policy.ts");
			fs.mkdirSync(path.dirname(existing), { recursive: true });
			fs.writeFileSync(existing, "// last good policy\n");
			const home = path.join(root, "home");
			fs.mkdirSync(home);
			return { cwd: path.join(root, "project"), agentDir, existing, home };
		}

		const realPolicy = () => fs.readFileSync(path.join(REPO_ROOT, ".pi/security/policy.ts"), "utf8");

		it.each([
			["throws on import", 'throw new Error("broken policy");\n', /broken policy/],
			[
				"has a regex that does not compile",
				realPolicy().replace('maxScanChars: 1_000_000', 'maxScanChars: 1_000_000, rmFlag: "("'),
				/regular expression|Invalid/i,
			],
			// setupProject copies only guard-core.ts and policy.ts, so the word list is absent.
			["misses its word list", realPolicy(), /word list/],
		])("refuses a policy that %s and leaves the global copy untouched", (_label, source, error) => {
			const project = setupProject(source);
			const result = runSyncScript(project.cwd, project.home, project.agentDir);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(error);
			expect(fs.readFileSync(project.existing, "utf8")).toBe("// last good policy\n");
			expect(fs.existsSync(path.join(project.agentDir, "security/guard-core.ts"))).toBe(false);
		}, 120_000);
	});

	describe("copySystemMdToClaudeMd", () => {
		it("returns false when SYSTEM.md does not exist", () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-no-system-"));
			tmpRoots.push(root);
			const piDir = path.join(root, ".pi");
			fs.mkdirSync(piDir, { recursive: true });

			const result = copySystemMdToClaudeMd(root);
			expect(result).toBe(false);
		});

		it("copies SYSTEM.md to CLAUDE.md when target does not exist", () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-copy-new-"));
			tmpRoots.push(root);
			const piDir = path.join(root, ".pi");
			fs.mkdirSync(piDir, { recursive: true });
			const systemMdPath = path.join(piDir, "SYSTEM.md");
			const systemMdContent = "# Test System\nContent here\n";
			fs.writeFileSync(systemMdPath, systemMdContent, "utf-8");

			// Use a fake home directory by creating a .claude dir in our temp root
			// We need to patch os.homedir for this test
			const originalHomeDir = os.homedir;
			os.homedir = () => root;

			try {
				const result = copySystemMdToClaudeMd(root);
				expect(result).toBe(true);

				const claudeMdPath = path.join(root, ".claude", "CLAUDE.md");
				expect(fs.existsSync(claudeMdPath)).toBe(true);
				expect(fs.readFileSync(claudeMdPath, "utf-8")).toBe(systemMdContent);
			} finally {
				os.homedir = originalHomeDir;
			}
		});

		it("updates CLAUDE.md when SYSTEM.md content changes", () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-copy-update-"));
			tmpRoots.push(root);
			const piDir = path.join(root, ".pi");
			const claudeDir = path.join(root, ".claude");
			fs.mkdirSync(piDir, { recursive: true });
			fs.mkdirSync(claudeDir, { recursive: true });

			const systemMdPath = path.join(piDir, "SYSTEM.md");
			const claudeMdPath = path.join(claudeDir, "CLAUDE.md");

			fs.writeFileSync(systemMdPath, "# Old Content\n", "utf-8");
			fs.writeFileSync(claudeMdPath, "# Old Content\n", "utf-8");

			const originalHomeDir = os.homedir;
			os.homedir = () => root;

			try {
				// First call should report no change
				let result = copySystemMdToClaudeMd(root);
				expect(result).toBe(false);

				// Update SYSTEM.md
				const newContent = "# New Content\nUpdated\n";
				fs.writeFileSync(systemMdPath, newContent, "utf-8");

				// Second call should update
				result = copySystemMdToClaudeMd(root);
				expect(result).toBe(true);
				expect(fs.readFileSync(claudeMdPath, "utf-8")).toBe(newContent);
			} finally {
				os.homedir = originalHomeDir;
			}
		});

		it("returns false when SYSTEM.md content is unchanged", () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-copy-same-"));
			tmpRoots.push(root);
			const piDir = path.join(root, ".pi");
			const claudeDir = path.join(root, ".claude");
			fs.mkdirSync(piDir, { recursive: true });
			fs.mkdirSync(claudeDir, { recursive: true });

			const systemMdPath = path.join(piDir, "SYSTEM.md");
			const claudeMdPath = path.join(claudeDir, "CLAUDE.md");
			const content = "# Same Content\n";

			fs.writeFileSync(systemMdPath, content, "utf-8");
			fs.writeFileSync(claudeMdPath, content, "utf-8");

			const originalHomeDir = os.homedir;
			os.homedir = () => root;

			try {
				const result = copySystemMdToClaudeMd(root);
				expect(result).toBe(false);
			} finally {
				os.homedir = originalHomeDir;
			}
		});
	});

	it("does not delete target-only built-in MCP state files on push", () => {
		const { localPiDir, globalAgentDir } = setupRoots("pi-sync-mcp-state-");
		fs.writeFileSync(path.join(globalAgentDir, "mcp-auth.json"), "{}");
		fs.writeFileSync(path.join(globalAgentDir, "mcp.log"), "log");

		const pushResult = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(pushResult.deleted).not.toContain("mcp-auth.json");
		expect(pushResult.deleted).not.toContain("mcp.log");
		expect(fs.existsSync(path.join(globalAgentDir, "mcp-auth.json"))).toBe(true);
		expect(fs.existsSync(path.join(globalAgentDir, "mcp.log"))).toBe(true);
	});

	describe("protected config changes", () => {
		// The CLI dry-run tests above check the printed heading; these pin the filter
		// itself, which decides what counts as security-relevant in a change set.
		it("returns the protected subset of a change set, in change-set order", () => {
			const changes = protectedConfigChanges(
				{
					updated: ["extensions/x.ts", "docs/y.md"],
					deleted: ["nono/pi-bash.json"],
					directoriesRemoved: [],
				},
				"/Users/dev/.pi/agent",
			);
			expect(changes).toEqual(["extensions/x.ts", "nono/pi-bash.json"]);
		});

		it("returns nothing when the change set has no protected entries", () => {
			const changes = protectedConfigChanges(
				{
					updated: ["docs/y.md", "skills/z/SKILL.md"],
					deleted: [],
					directoriesRemoved: [],
				},
				"/Users/dev/.pi/agent",
			);
			expect(changes).toEqual([]);
		});

		it("counts a removed protected folder, not only files", () => {
			const changes = protectedConfigChanges(
				{ updated: [], deleted: [], directoriesRemoved: ["npm"] },
				"/Users/dev/.pi/agent",
			);
			expect(changes).toEqual(["npm"]);
		});
	});

});

// A push deletes a global extension file only when this branch once tracked that exact path, later
// deleted it, and the working tree still holds the extension directory. The deletion cases are the
// rule; the keep cases pin the boundary it must not cross: a file the history never held, a directory
// dropped whole, a folder without git.
describe("push deletes extension files the repository history removed", () => {
	let localPiDir: string;
	let globalAgentDir: string;
	beforeEach(() => {
		({ localPiDir, globalAgentDir } = setupRoots("pi-sync-ext-history-"));
	});
	afterEach(() => {
		cleanupTmpRoots();
	});

	const git = (cwd: string, ...args: string[]) => {
		const res = spawnSync(
			"git",
			["-c", "user.name=pi-test", "-c", "user.email=pi-test@example.invalid", ...args],
			{ cwd, encoding: "utf8", timeout: 60_000 },
		);
		expect(res.status).toBe(0);
	};

	// Commit 1 adds four files under extensions/; commit 2 deletes lib/old.ts, renames lib/a.ts
	// to lib/b.ts and drops old/ whole, so lib/ survives the working tree and old/ does not.
	const addHistory = () => {
		const repoRoot = path.dirname(localPiDir);
		const write = (rel: string) => {
			const full = path.join(repoRoot, ".pi", "extensions", rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, "// fixture\n", "utf8");
		};
		write("lib/kept.ts");
		write("lib/old.ts");
		write("lib/a.ts");
		write("old/one.ts");
		git(repoRoot, "init", "-q", "-b", "main");
		git(repoRoot, "add", "-A");
		git(repoRoot, "commit", "-q", "-m", "one");
		git(repoRoot, "rm", "-q", ".pi/extensions/lib/old.ts");
		git(repoRoot, "rm", "-q", ".pi/extensions/old/one.ts");
		git(repoRoot, "mv", ".pi/extensions/lib/a.ts", ".pi/extensions/lib/b.ts");
		git(repoRoot, "commit", "-q", "-m", "two");
	};

	const writeGlobal = (rel: string) => {
		const full = path.join(globalAgentDir, "extensions", rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, "// global\n", "utf8");
	};
	const deletedSlashes = (result: { deleted: string[] }) =>
		result.deleted.map((rel) => rel.split(path.sep).join("/"));

	it("deletes an extension file the repository history deleted", { timeout: 120_000 }, () => {
		addHistory();
		writeGlobal("lib/old.ts");
		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(deletedSlashes(dry)).toEqual(["extensions/lib/old.ts"]);
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "lib", "old.ts"))).toBe(true);
		const real = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(deletedSlashes(real)).toEqual(["extensions/lib/old.ts"]);
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "lib", "old.ts"))).toBe(false);
	});
	it("keeps an extension file the history never contained", { timeout: 120_000 }, () => {
		addHistory();
		writeGlobal("lib/foreign.ts");
		writeGlobal("lib/old.ts");
		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		// The repo-deleted sibling lib/old.ts is proven deleted by the first test.
		expect(deletedSlashes(result)).not.toContain("extensions/lib/foreign.ts");
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "lib", "foreign.ts"))).toBe(true);
	});
	it("keeps every extension file and does not fail when the source is not a git repository", { timeout: 120_000 }, () => {
		writeGlobal("lib/stray.ts");
		const result = syncManagedPiDirectory("push", localPiDir, globalAgentDir);
		expect(result.deleted).toEqual([]);
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "lib", "stray.ts"))).toBe(true);
	});
	it("deletes the old path of a rename and keeps the new path", { timeout: 120_000 }, () => {
		addHistory();
		writeGlobal("lib/a.ts");
		writeGlobal("lib/b.ts");
		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(deletedSlashes(dry)).toEqual(["extensions/lib/a.ts"]);
	});
	it("keeps a file whose whole extension directory the repository dropped", { timeout: 120_000 }, () => {
		addHistory();
		writeGlobal("old/one.ts");
		// addHistory asserts every git step succeeds, so this keep is the dropped directory, not a silent git failure.
		const dry = syncManagedPiDirectory("push", localPiDir, globalAgentDir, { dryRun: true });
		expect(deletedSlashes(dry)).not.toContain("extensions/old/one.ts");
		expect(fs.existsSync(path.join(globalAgentDir, "extensions", "old", "one.ts"))).toBe(true);
	});
});

describe("sync --json", () => {
	afterEach(() => {
		cleanupTmpRoots();
	});

	// The seven keys the task names are the six of the task's example object; the example
	// is the contract, so exactly those keys and no others are asserted.
	const REPORT_KEYS = ["deleted", "directoriesRemoved", "dryRun", "mode", "protectedChanges", "updated"];

	function setupJsonRoots(prefix: string) {
		const { localPiDir, globalAgentDir } = setupRoots(prefix);
		const cwd = path.dirname(localPiDir);
		const home = path.join(path.dirname(cwd), "home");
		fs.mkdirSync(home, { recursive: true });
		return { localPiDir, globalAgentDir, cwd, home };
	}

	// A push fixture with one change in each list: two updated files, one global-only
	// file, and a managed extension folder that exists globally but not in the project.
	function setupPushFixture() {
		const roots = setupJsonRoots("pi-sync-json-push-");
		const written = ["docs/a.txt", "docs/sub/c.txt"];
		for (const rel of written) writeFixtureFile(path.join(roots.localPiDir, rel), `${rel}\n`);
		writeFixtureFile(path.join(roots.globalAgentDir, "docs/extra.md"), "extra\n");
		writeFixtureFile(path.join(roots.globalAgentDir, "extensions/managed-ext/.pi-managed"), "");
		writeFixtureFile(path.join(roots.localPiDir, "extensions/managed-ext/old.ts"), "old\n");
		return { ...roots, written };
	}

	function writeFixtureFile(filePath: string, content: string): void {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content);
	}

	function sortedUnique(values: string[]): string[] {
		return [...new Set(values)].sort();
	}

	// Collects the `  - <path>` lines under each of the three list sections of the text
	// report. The protected-config heading is not one of the three, so its lines are skipped.
	function parseReportLists(
		stdout: string,
	): Record<"updated" | "deleted" | "directoriesRemoved", string[]> {
		const lists: Record<"updated" | "deleted" | "directoriesRemoved", string[]> = {
			updated: [],
			deleted: [],
			directoriesRemoved: [],
		};
		let section: keyof typeof lists | null = null;
		const headings: Array<[RegExp, keyof typeof lists]> = [
			[/^Would update files \(\d+\):/, "updated"],
			[/^Would delete files \(\d+\):/, "deleted"],
			[/^Would delete folders \(\d+\):/, "directoriesRemoved"],
		];
		for (const line of stdout.split("\n")) {
			if (line.startsWith("  - ")) {
				if (section !== null) lists[section].push(line.slice(4).trim());
				continue;
			}
			section = headings.find(([pattern]) => pattern.test(line))?.[1] ?? null;
		}
		return lists;
	}

	it("push dry run prints one JSON object and copies nothing", () => {
		const fixture = setupPushFixture();
		const result = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--dry-run",
			"--json",
		]);
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
		expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
		expect(report.mode).toBe("push");
		expect(report.dryRun).toBe(true);
		expect(sortedUnique(report.updated as string[])).toEqual([...fixture.written].sort());
		expect(listFiles(fixture.globalAgentDir).sort()).toEqual([
			"docs/extra.md",
			"extensions/managed-ext/.pi-managed",
		]);
	}, 120_000);

	it("real push reports dryRun false and the files land in the global folder", () => {
		const fixture = setupJsonRoots("pi-sync-json-real-");
		writeFixtureFile(path.join(fixture.localPiDir, "docs/a.txt"), "a\n");
		const dry = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--dry-run",
			"--json",
		]);
		const real = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, ["push", "--json"]);
		expect(dry.status).toBe(0);
		expect(real.status).toBe(0);
		const report = JSON.parse(real.stdout.trim()) as Record<string, unknown>;
		expect(report.dryRun).toBe(false);
		expect(sortedUnique(report.updated as string[])).toEqual(
			sortedUnique((JSON.parse(dry.stdout.trim()) as { updated: string[] }).updated),
		);
		expect(fs.existsSync(path.join(fixture.globalAgentDir, "docs/a.txt"))).toBe(true);
	}, 120_000);

	it("pull reports mode pull with the same keys", () => {
		const fixture = setupJsonRoots("pi-sync-json-pull-");
		writeFixtureFile(path.join(fixture.globalAgentDir, "docs/g.txt"), "g\n");
		const result = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, ["pull", "--json"]);
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
		expect(report.mode).toBe("pull");
		expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
	}, 120_000);

	it("a pending delete stops a real push without --allow-delete and is listed with --json", () => {
		const fixture = setupJsonRoots("pi-sync-json-delete-");
		writeFixtureFile(path.join(fixture.localPiDir, "docs/a.txt"), "a\n");
		writeFixtureFile(path.join(fixture.globalAgentDir, "docs/gone.md"), "gone\n");

		const blocked = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, ["push"]);
		expect(blocked.status).toBe(1);
		expect(blocked.stderr).toContain(
			"push would delete files or folders; rerun with --allow-delete, or preview with --dry-run",
		);
		expect(blocked.stdout).not.toContain("{");

		const blockedJson = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--json",
		]);
		expect(blockedJson.status).toBe(1);
		expect(blockedJson.stderr).toContain("docs/gone.md");
		expect(blockedJson.stdout).not.toContain("{");

		const allowed = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--allow-delete",
			"--json",
		]);
		expect(allowed.status).toBe(0);
		const report = JSON.parse(allowed.stdout.trim()) as { deleted: string[] };
		expect(report.deleted).toContain("docs/gone.md");
		expect(fs.existsSync(path.join(fixture.globalAgentDir, "docs/gone.md"))).toBe(false);
	}, 120_000);

	it("a protected change is in protectedChanges in the dry run and the real run", () => {
		// The entry comes from the shared list, not a hardcoded one.
		const entry = PROTECTED_CONFIG_ENTRIES.find((candidate) => !candidate.includes("."));
		expect(entry).toBeDefined();
		const fixture = setupJsonRoots("pi-sync-json-protected-");
		const rel = `${entry}/p.txt`;
		writeFixtureFile(path.join(fixture.localPiDir, rel), "p\n");
		const dry = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--dry-run",
			"--json",
		]);
		const real = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, ["push", "--json"]);
		expect(dry.status).toBe(0);
		expect(real.status).toBe(0);
		expect((JSON.parse(dry.stdout.trim()) as { protectedChanges: string[] }).protectedChanges).toContain(rel);
		expect((JSON.parse(real.stdout.trim()) as { protectedChanges: string[] }).protectedChanges).toContain(rel);
	}, 120_000);

	it("a folder without .pi exits 1 with the message on stderr and empty stdout", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-json-noop-"));
		tmpRoots.push(root);
		const home = path.join(root, "home");
		fs.mkdirSync(home);
		const result = runSyncScript(root, home, path.join(root, "agent"), ["push", "--json"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Local .pi directory not found");
		expect(result.stdout.trim()).toBe("");
	}, 120_000);

	it("the JSON lists equal the text report's list lines", () => {
		const fixture = setupPushFixture();
		const json = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, [
			"push",
			"--dry-run",
			"--json",
		]);
		const text = runSyncScript(fixture.cwd, fixture.home, fixture.globalAgentDir, ["push", "--dry-run"]);
		expect(json.status).toBe(0);
		expect(text.status).toBe(0);
		const report = JSON.parse(json.stdout.trim()) as Record<string, string[]>;
		const sections = parseReportLists(text.stdout);
		expect(sortedUnique(report.updated)).toEqual(sortedUnique(sections.updated));
		expect(sortedUnique(report.deleted)).toEqual(sortedUnique(sections.deleted));
		expect(sortedUnique(report.directoriesRemoved)).toEqual(sortedUnique(sections.directoriesRemoved));
		// The fixture puts one entry in each list, so the comparison is not empty on any side.
		expect(report.updated.length).toBeGreaterThan(0);
		expect(report.deleted.length).toBeGreaterThan(0);
		expect(report.directoriesRemoved.length).toBeGreaterThan(0);
	}, 120_000);
});
