import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentWritableRoots, errorMessage, isPlainObject, isSubagentContext, readHumanOwnedFile } from "./lib/delegations.ts";
import { isAgentStartedEnv } from "./lib/session-kind.ts";
import { isWithinRoot, resolvePathWithRealAncestor } from "./lib/extension-helpers.ts";
import { within } from "./lib/protected-config.ts";
import { trustStorePaths } from "./lib/trust-store.ts";
import { agentPolicyFile, loadAgentPolicy, parseAgentPolicy, readCheckedFile } from "./lib/agent-policy.ts";
import { activeOverlays, applyOverlayTheme, parseOverlayConfig, overlayPinPath, writeOverlayPin } from "./lib/overlay.ts";
import { linkedLocalPackages, linkedPackageSkillRoot } from "./lib/skill-audit-gate.ts";

// The /overlay command: link and unlink overlay folders for one project or the
// whole machine. Every write is human-only and gated; every read runs anywhere.
// The command never writes the global settings file — a global link prints the
// `pi install` command instead, because pi rewrites that file from memory and a
// link written from inside a session would be dropped by the next flush.

const USAGE = [
	"Usage:",
	"  /overlay list",
	"  /overlay link <path> --project | --global",
	"  /overlay unlink <path> --project | --global",
	"",
	"The scope flag is required: --project links the overlay for this repo only,",
	"--global for the whole machine.",
].join("\n");

function sha256(text: string): string {
	return crypto.createHash("sha256").update(text).digest("hex");
}

// One line per role: the model and thinking level the overlay would spawn the
// role at, plus the alternatives' models. The confirm dialog is the human's
// only view of the model change they approve, so a bare role name is not
// enough. The entry is read defensively: the dialog must never throw on a
// shape the parser let through.
function describeRoleLine(name: string, entry: unknown): string {
	const role = isPlainObject(entry) ? entry : {};
	const model = typeof role.model === "string" ? role.model : "unknown model";
	const thinking = typeof role.thinking === "string" ? role.thinking : "unknown thinking";
	const alternatives = Array.isArray(role.alternatives) ? role.alternatives : [];
	const altText = alternatives
		.map((alt) => {
			const option = isPlainObject(alt) ? alt : {};
			const altModel = typeof option.model === "string" ? option.model : "unknown model";
			const altThinking = typeof option.thinking === "string" ? option.thinking : undefined;
			return altThinking === undefined ? altModel : `${altModel} (${altThinking})`;
		})
		.join(", ");
	return `  role ${name}: ${model} (${thinking})${altText === "" ? "" : `; alternatives: ${altText}`}`;
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

function expandTilde(rawPath: string, home: string): string {
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
	return rawPath;
}

/**
 * The one output channel. A session with a UI gets a notification; any other
 * session (a worker, a subagent, print mode) gets a custom message, whose
 * toString carries the text so a caller that stringifies the message sees the
 * report — the runtime reads customType/content/display and ignores the rest.
 */
function report(pi: ExtensionAPI, ctx: ExtensionContext, text: string): void {
	if (ctx.hasUI && ctx.ui) {
		ctx.ui.notify(text);
		return;
	}
	// SAFETY: the runtime reads only customType/content/display from the message;
	// the toString bridge is inert to it and exists so a caller that stringifies
	// the message sees the report. The closed Pick type cannot name toString.
	pi.sendMessage({
		customType: "overlay",
		content: text,
		display: true,
		toString: () => text,
	} as unknown as Parameters<typeof pi.sendMessage>[0]);
}

export default function overlayExtension(pi: ExtensionAPI): void {
	pi.registerCommand("overlay", {
		description: "Link or unlink an overlay folder for this project or the whole machine",
		handler: async (args: string, ctx: ExtensionContext) => {
			await handleOverlay(pi, ctx, typeof args === "string" ? args : "");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		applyThemeAtStart(pi, ctx);
	});

	// pi discovers skills from the folders resources_discover returns. A global
	// link is already discovered by pi from `packages` in its settings; a project
	// link writes only the policy file, so the extension names the project
	// overlay's skill folders here — the same folder the audit gate trusts, so
	// discovery and trust cannot disagree.
	pi.on("resources_discover", (_event, ctx) => {
		const realCwd = resolvePathWithRealAncestor(ctx.cwd);
		const overlays = activeOverlays(ctx.cwd, { agentDir: defaultAgentDir(), home: os.homedir(), writableRoots: agentWritableRoots() });
		const skillPaths: string[] = [];
		for (const overlay of overlays) {
			if (overlay.scope !== "project") continue;
			// The audit gate drops an overlay strictly below the cwd; discovery
			// mirrors the drop, so a discovered folder is always a trusted one.
			if (overlay.path !== realCwd && isWithinRoot(overlay.path, realCwd)) continue;
			const dir = linkedPackageSkillRoot(overlay.path);
			if (dir !== undefined && !skillPaths.includes(dir)) skillPaths.push(dir);
		}
		return skillPaths.length > 0 ? { skillPaths } : undefined;
	});
}

type ParsedArgs =
	| { sub: "list" }
	| { sub: "link" | "unlink"; target: string; scope: "project" | "global" }
	| { error: string };

function parseOverlayArgs(args: string): ParsedArgs {
	const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
	const [head, ...rest] = tokens;
	if (head === undefined || head === "list") return { sub: "list" };
	if (head !== "link" && head !== "unlink") return { error: USAGE };
	// The scope flag is required: a link that guesses its scope writes a file the
	// human did not choose.
	const scopes = rest.filter((token) => token === "--project" || token === "--global");
	const paths = rest.filter((token) => token !== "--project" && token !== "--global");
	if (scopes.length !== 1 || paths.length !== 1) return { error: USAGE };
	return { sub: head, target: paths[0] as string, scope: scopes[0] === "--global" ? "global" : "project" };
}

// link and unlink are refused unless a human is at a terminal. isAgentStartedEnv is
// true for cmux workers, cmux leads and sessions an agent tool started, so every
// agent-started session is refused.
function humanGateRefusal(ctx: ExtensionContext): string | undefined {
	if (!ctx.hasUI) return "this session has no UI";
	if (isSubagentContext(ctx)) return "this is a subagent session";
	if (isAgentStartedEnv(process.env)) return "this is an agent-started session (cmux worker, lead, or spawned by an agent tool)";
	return undefined;
}

// The refusal branches on the requested scope: --project names the policy-file
// edit, --global prints pi install / pi remove. Telling a refused --project user
// to run `pi install` would link the overlay machine-wide, the exact outcome
// --project exists to prevent.
function refusalForScope(parsed: { sub: "link" | "unlink"; target: string; scope: "project" | "global" }, gate: string): string {
	const lines = [`/overlay ${parsed.sub} is human-only: ${gate}.`];
	if (parsed.scope === "global") {
		lines.push("Run this in a normal terminal, then restart pi:");
		lines.push(`  ${parsed.sub === "link" ? "pi install" : "pi remove"} ${parsed.target}`);
		return lines.join("\n");
	}
	lines.push(`Link it yourself — add the overlay to this repo's project key in ${agentPolicyFile()}:`);
	lines.push(`  { "version": 1, "projects": { "<this repo>": { "overlays": ["${parsed.target}"] } } }`);
	lines.push("The project key must already exist; a link command never creates one.");
	return lines.join("\n");
}

// Path validation for every scope: exists, a real directory, holds a
// package.json, not the agent dir or inside a trust store, not inside the
// session's real cwd or inside any root the session can write.
function validateOverlayPath(raw: string, ctx: ExtensionContext): { ok: true; real: string } | { ok: false; reason: string } {
	const home = os.homedir();
	const expanded = expandTilde(raw, home);
	if (!path.isAbsolute(expanded)) {
		return { ok: false, reason: `overlay path ${raw} must be an absolute or ~/ path` };
	}
	const real = resolvePathWithRealAncestor(expanded);
	let stat: fs.Stats;
	try {
		stat = fs.statSync(real);
	} catch {
		return { ok: false, reason: `overlay ${real} does not exist` };
	}
	if (!stat.isDirectory()) return { ok: false, reason: `overlay ${real} is not a directory` };
	if (!fs.existsSync(path.join(real, "package.json"))) {
		return { ok: false, reason: `overlay ${real} holds no package.json` };
	}
	const agentDir = resolvePathWithRealAncestor(defaultAgentDir());
	if (within(real, agentDir)) return { ok: false, reason: `overlay ${real} lies inside the agent dir` };
	const realHome = resolvePathWithRealAncestor(home);
	for (const store of trustStorePaths(realHome)) {
		if (within(real, store)) return { ok: false, reason: `overlay ${real} lies inside a trust store (${store})` };
	}
	const realCwd = resolvePathWithRealAncestor(ctx.cwd);
	if (within(real, realCwd)) return { ok: false, reason: `overlay ${real} lies inside the session cwd` };
	for (const root of agentWritableRoots()) {
		if (within(real, resolvePathWithRealAncestor(root))) {
			return { ok: false, reason: `overlay ${real} lies inside a folder the session can write (${root})` };
		}
	}
	return { ok: true, real };
}

async function handleOverlay(pi: ExtensionAPI, ctx: ExtensionContext, args: string): Promise<void> {
	const parsed = parseOverlayArgs(args);
	if ("error" in parsed) {
		report(pi, ctx, parsed.error);
		return;
	}
	if (parsed.sub === "list") {
		handleList(pi, ctx);
		return;
	}
	const gate = humanGateRefusal(ctx);
	if (gate !== undefined) {
		report(pi, ctx, refusalForScope(parsed, gate));
		return;
	}
	const validated = validateOverlayPath(parsed.target, ctx);
	if (!validated.ok) {
		report(pi, ctx, validated.reason);
		return;
	}
	if (parsed.scope === "global") {
		if (parsed.sub === "link") globalLink(pi, ctx, validated.real);
		else globalUnlink(pi, ctx, validated.real);
		return;
	}
	if (parsed.sub === "link") await projectLink(pi, ctx, validated.real);
	else await projectUnlink(pi, ctx, validated.real);
}

// Every folder any link in EITHER store names, resolved to real paths.
// `undefined` means the project store could not be read: the caller fails
// closed and keeps what it cannot judge.
function linkedOverlayPaths(opts: { skipGlobal: boolean }): Set<string> | undefined {
	const agentDir = defaultAgentDir();
	const home = os.homedir();
	const roots = agentWritableRoots();
	const paths = new Set<string>();
	if (!opts.skipGlobal) {
		for (const pkg of linkedLocalPackages(agentDir, home, roots)) paths.add(pkg);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(agentPolicyFile(), "utf8"));
	} catch {
		return undefined;
	}
	if (!isPlainObject(raw) || !isPlainObject(raw.projects)) return paths;
	for (const project of Object.values(raw.projects)) {
		if (!isPlainObject(project)) continue;
		const list = project.overlays;
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (typeof item !== "string") continue;
			paths.add(resolvePathWithRealAncestor(expandTilde(item, home)));
		}
	}
	return paths;
}

// Does any link in either store name this folder? A pin is removed only when no
// link needs it. An unreadable policy store keeps the pin (fail closed): a pin
// that might still be needed is never removed on a guess.
function anyLinkNamesPath(overlayReal: string, opts: { skipGlobal: boolean }): boolean {
	const paths = linkedOverlayPaths(opts);
	if (paths === undefined) return true;
	return paths.has(overlayReal);
}

// --global validates, pins the config, and prints `pi install`. It writes
// NOTHING to the global settings file: pi rewrites that file from memory on
// every settings change, so a link written from inside a session would be
// dropped by the next flush. `pi install` runs in a separate process and does
// not have that problem.
function globalLink(pi: ExtensionAPI, ctx: ExtensionContext, overlayReal: string): void {
	const agentDir = defaultAgentDir();
	const lines = [`Global overlay link: ${overlayReal}`];
	const configFile = path.join(overlayReal, "overlay.json");
	if (fs.existsSync(configFile)) {
		// Read and validate once: the pin hashes these exact bytes, and a config
		// that does not parse is never pinned — there is no dialog to show it.
		let configText = "";
		try {
			configText = fs.readFileSync(configFile, "utf8");
		} catch {
			configText = "";
		}
		const parsed = parseOverlayConfig(configText, { home: os.homedir(), file: configFile });
		if (!parsed.ok) {
			lines.push(`overlay.json is invalid, not pinned: ${parsed.reason}`);
		} else {
			try {
				writeOverlayPin(agentDir, overlayReal, configText);
				lines.push("overlay.json pinned.");
			} catch (error) {
				lines.push(`the pin could not be written (${errorMessage(error)}); the config stays inert until you link again.`);
			}
		}
	}
	lines.push("Run this in a normal terminal, then restart pi:");
	lines.push(`  pi install ${overlayReal}`);
	report(pi, ctx, lines.join("\n"));
}

// --global unlink prints `pi remove` and removes the pin only when no other
// link names the path. The global link itself is removed by `pi remove`, so the
// check skips the global store and looks at the project links.
function globalUnlink(pi: ExtensionAPI, ctx: ExtensionContext, overlayReal: string): void {
	const agentDir = defaultAgentDir();
	const lines = [`Global overlay unlink: ${overlayReal}`];
	if (!anyLinkNamesPath(overlayReal, { skipGlobal: true })) {
		try {
			fs.rmSync(overlayPinPath(agentDir, overlayReal), { force: true });
			lines.push("pin removed (no other link names this folder).");
		} catch (error) {
			lines.push(`the pin could not be removed (${errorMessage(error)}).`);
		}
	}
	lines.push("Run this in a normal terminal, then restart pi:");
	lines.push(`  pi remove ${overlayReal}`);
	report(pi, ctx, lines.join("\n"));
}

// list runs in every session and writes nothing: the links per scope, whether
// each overlay.json is valid and pinned, the merged roles, theme and piSettings,
// and every broken link, invalid config, unpinned global link and orphan pin.
function handleList(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const agentDir = defaultAgentDir();
	const home = os.homedir();
	const overlays = activeOverlays(ctx.cwd, { agentDir, home, writableRoots: agentWritableRoots() });
	const lines = [`Overlay links for ${ctx.cwd}:`];
	if (overlays.length === 0) lines.push("  (none)");
	for (const overlay of overlays) {
		lines.push(`- [${overlay.scope}] ${overlay.path}`);
		if (overlay.config !== undefined) {
			const roles = overlay.config.roles === undefined ? [] : Object.keys(overlay.config.roles);
			if (roles.length > 0) lines.push(`    roles: ${roles.join(", ")}`);
			if (overlay.config.settings?.theme !== undefined) lines.push(`    theme: ${overlay.config.settings.theme}`);
			if (overlay.config.piSettings !== undefined) lines.push(`    piSettings: ${JSON.stringify(overlay.config.piSettings)}`);
			lines.push("    config: valid and pinned");
		} else {
			for (const problem of overlay.problems) lines.push(`    ${problem}`);
		}
	}
	// The merged values: the last layer's theme wins, the same rule the roles follow.
	let theme: string | undefined;
	for (const overlay of overlays) {
		const candidate = overlay.config?.settings?.theme;
		if (candidate !== undefined) theme = candidate;
	}
	if (theme !== undefined) lines.push(`merged theme: ${theme}`);
	const linkedDir = path.join(agentDir, "skill-audit", "linked");
	let pinFiles: string[] = [];
	try {
		pinFiles = fs.readdirSync(linkedDir).filter((name) => name.endsWith(".overlay.json"));
	} catch {
		pinFiles = [];
	}
	// Orphan pins: a pin whose folder no link in EITHER store names — not one
	// with no active overlay for this cwd. A pin for an overlay linked in a
	// different repo is a healthy link. A policy store that cannot be read keeps
	// every pin (fail closed): a pin that might still be needed is never called
	// an orphan on a guess.
	const named = linkedOverlayPaths({ skipGlobal: false });
	const known = named === undefined ? undefined : new Set([...named].map((folder) => overlayPinPath(agentDir, folder)));
	for (const name of pinFiles) {
		const pinPath = path.join(linkedDir, name);
		if (known !== undefined && !known.has(pinPath)) lines.push(`- orphan pin: ${pinPath} (no link names its folder)`);
	}
	report(pi, ctx, lines.join("\n"));
}

// The raw policy object for a write, read through the loader's own gauntlet and
// checked read, so the mutation drops no other key and a swap between the check
// and the read cannot be written over.
interface PolicyRead {
	raw: Record<string, unknown>;
	stat: fs.Stats;
	text: string;
}

function readPolicyForWrite(file: string, roots: readonly string[], realCwd: string): { ok: true; read: PolicyRead } | { ok: false; reason: string } {
	let dirStat: fs.Stats;
	try {
		dirStat = fs.lstatSync(path.dirname(file));
	} catch (error) {
		return { ok: false, reason: `cannot stat the policy folder (${errorMessage(error)})` };
	}
	const owned = readHumanOwnedFile(file, { dirStat, roots, realCwd });
	if (!owned.ok) return { ok: false, reason: `the policy file ${file} failed the ownership check: ${owned.reason}` };
	const checked = readCheckedFile(file, owned.stat);
	if (!checked.ok) return { ok: false, reason: checked.reason };
	let raw: unknown;
	try {
		raw = JSON.parse(checked.text);
	} catch (error) {
		return { ok: false, reason: `cannot parse the policy file (${errorMessage(error)})` };
	}
	if (!isPlainObject(raw) || !isPlainObject(raw.projects)) {
		return { ok: false, reason: "the policy file must be a policy object with a projects object" };
	}
	return { ok: true, read: { raw, stat: owned.stat, text: checked.text } };
}

// The project key the entry belongs to must already exist and exactly one must
// match the cwd. Creating a key from a link command would widen what the policy
// file grants for that repo, so the command refuses instead.
function findMatchingProjectKey(
	raw: Record<string, unknown>,
	home: string,
	realCwd: string,
): { ok: true; rawKey: string; project: Record<string, unknown> } | { ok: false; matches: string[] } {
	const projects = raw.projects;
	if (!isPlainObject(projects)) return { ok: false, matches: [] };
	const matches: string[] = [];
	for (const [rawKey, rawProject] of Object.entries(projects)) {
		if (!isPlainObject(rawProject)) continue;
		const resolved = resolvePathWithRealAncestor(expandTilde(rawKey, home));
		if (isWithinRoot(realCwd, resolved)) matches.push(rawKey);
	}
	if (matches.length === 0) return { ok: false, matches: [] };
	if (matches.length > 1) return { ok: false, matches };
	const rawKey = matches[0] as string;
	const project = projects[rawKey];
	return { ok: true, rawKey, project: isPlainObject(project) ? project : {} };
}

// The atomic, race-checked write: an O_EXCL temp in the policy folder, a re-stat
// and re-hash immediately before the rename, abort on any change, rename to mode
// 0600. The confirm dialog is modal, and a human edit made while it is open would
// otherwise be overwritten by a lost update.
function writePolicyAtomic(
	file: string,
	newText: string,
	opts: { beforeStat: fs.Stats; beforeText: string },
): { ok: true } | { ok: false; reason: string } {
	const temp = path.join(path.dirname(file), `.agent-policy.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
	const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
	try {
		fs.writeFileSync(fd, newText);
		fs.closeSync(fd);
		const nowStat = fs.lstatSync(file);
		const nowText = fs.readFileSync(file, "utf8");
		if (
			nowStat.dev !== opts.beforeStat.dev ||
			nowStat.ino !== opts.beforeStat.ino ||
			nowStat.size !== opts.beforeStat.size ||
			nowStat.mtimeMs !== opts.beforeStat.mtimeMs ||
			sha256(nowText) !== sha256(opts.beforeText)
		) {
			try {
				fs.rmSync(temp, { force: true });
			} catch {
				// A temp file left behind cannot be read as a policy: only the exact name counts.
			}
			return { ok: false, reason: "the policy file changed while the dialog was open; nothing written." };
		}
		fs.renameSync(temp, file);
		fs.chmodSync(file, 0o600);
		return { ok: true };
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// See above.
		}
		return { ok: false, reason: `the policy file could not be written (${errorMessage(error)}).` };
	}
}

// --project link: the eight conditions, in order. The human gate and path
// validation already ran in handleOverlay.
async function projectLink(pi: ExtensionAPI, ctx: ExtensionContext, overlayReal: string): Promise<void> {
	const agentDir = defaultAgentDir();
	const home = os.homedir();
	const roots = agentWritableRoots();
	const realCwd = resolvePathWithRealAncestor(ctx.cwd);
	const file = agentPolicyFile();

	// Condition 2: the policy file passes the ownership gauntlet and loads valid.
	const loaded = loadAgentPolicy(file, { home, agentDir, realCwd, agentWritableRoots: roots });
	if (!loaded.ok) {
		report(pi, ctx, [
			`The policy file ${file} is missing or invalid: ${loaded.reason}.`,
			"Create it with at least:",
			`  { "version": 1, "projects": { "${ctx.cwd}": {} } }`,
			"A project key grants the repo unsandboxed commands, so /overlay never creates one — add the key yourself.",
		].join("\n"));
		return;
	}

	const policy = readPolicyForWrite(file, roots, realCwd);
	if (!policy.ok) {
		report(pi, ctx, policy.reason);
		return;
	}
	const { raw, stat, text } = policy.read;

	// Condition 3: the project key already exists and exactly one matches the cwd.
	const match = findMatchingProjectKey(raw, home, realCwd);
	if (!match.ok) {
		report(pi, ctx, match.matches.length === 0
			? [
					`No project key in ${file} matches this repo (${ctx.cwd}).`,
					"Add one yourself — a link command never creates a project key:",
					`  { "version": 1, "projects": { "${ctx.cwd}": { "overlays": ["${overlayReal}"] } } }`,
				].join("\n")
			: `More than one project key matches this repo: ${match.matches.join(", ")}. Refusing to guess.`);
		return;
	}
	const { project } = match;

	// Condition 4: the confirm dialog shows the policy before/after AND the
	// overlay config being pinned, because cwd == overlay is supported and an
	// agent working in the overlay can edit overlay.json. The config is read
	// once here: the dialog shows these bytes, the sha256 names these bytes, and
	// the pin below hashes these same bytes — a later edit cannot slip in.
	const configFile = path.join(overlayReal, "overlay.json");
	let configText: string | undefined;
	let configParsed: ReturnType<typeof parseOverlayConfig> | undefined;
	if (fs.existsSync(configFile)) {
		try {
			configText = fs.readFileSync(configFile, "utf8");
		} catch {
			configText = "";
		}
		configParsed = parseOverlayConfig(configText, { home, file: configFile });
	}
	const existing = Array.isArray(project.overlays) ? (project.overlays as unknown[]) : [];
	const overlaysAfter = [
		...existing.filter((item) => typeof item === "string" && resolvePathWithRealAncestor(expandTilde(item, home)) !== overlayReal),
		overlayReal,
	];
	const dialogLines = [
		`Link overlay ${overlayReal} for this project?`,
		"",
		"Project entry before:",
		JSON.stringify(project, null, 2),
		"Project entry after:",
		JSON.stringify({ ...project, overlays: overlaysAfter }, null, 2),
	];
	if (configText !== undefined) {
		dialogLines.push("", "Overlay config being pinned:");
		if (configParsed?.ok) {
			const roles = configParsed.config.roles === undefined ? {} : configParsed.config.roles;
			for (const [name, entry] of Object.entries(roles)) dialogLines.push(describeRoleLine(name, entry));
			if (configParsed.config.settings?.theme !== undefined) dialogLines.push(`  theme: ${configParsed.config.settings.theme}`);
			if (configParsed.config.piSettings !== undefined) dialogLines.push(`  piSettings: ${JSON.stringify(configParsed.config.piSettings)}`);
		} else {
			dialogLines.push(`  invalid, not pinned: ${configParsed?.reason}`);
		}
		dialogLines.push(`  configSha256: ${sha256(configText)}`);
	}
	const confirmed = await ctx.ui.confirm("Link overlay", dialogLines.join("\n"));
	if (!confirmed) {
		report(pi, ctx, "Nothing written.");
		return;
	}

	// Condition 5: only `overlays` is touched; the raw parsed object is mutated.
	project.overlays = overlaysAfter;
	const newText = JSON.stringify(raw, null, 2) + "\n";

	// Condition 6: the full result is re-validated before anything is written.
	const revalidated = parseAgentPolicy(newText, { home, agentDir, realCwd, writableRoots: roots });
	if (!revalidated.ok) {
		report(pi, ctx, `The result does not re-validate: ${revalidated.reason}. Nothing written.`);
		return;
	}
	// The parse alone is not the net: the loader DROPS an overlay entry that
	// fails its rules and the file still parses, so a result that parses could
	// still have lost the new entry — the link would silently not exist. Confirm
	// the entry survived the re-validation.
	const revalidatedKey = Object.keys(revalidated.policy.projects).find((key) => isWithinRoot(realCwd, key));
	const surviving = revalidatedKey === undefined ? [] : revalidated.policy.projects[revalidatedKey]?.overlays ?? [];
	if (!surviving.includes(overlayReal)) {
		const dropped = revalidated.problems.find((problem) => problem.includes(overlayReal)) ?? "the entry was dropped";
		report(pi, ctx, `The result does not re-validate: ${dropped}. Nothing written.`);
		return;
	}

	// Condition 7: the atomic, race-checked write.
	const written = writePolicyAtomic(file, newText, { beforeStat: stat, beforeText: text });
	if (!written.ok) {
		report(pi, ctx, written.reason);
		return;
	}

	// Condition 8: the pin is written after the policy file succeeds, so a failed
	// policy write leaves no pin pointing at a link that does not exist. Only a
	// config that parsed is pinned, and the pin hashes the bytes the dialog
	// showed — never a re-read of the file.
	if (configText !== undefined && configParsed?.ok) {
		try {
			writeOverlayPin(agentDir, overlayReal, configText);
		} catch (error) {
			report(pi, ctx, [
				`The project link was written, but the pin could not be (${errorMessage(error)}).`,
				`The config stays inert; run /overlay link ${overlayReal} --project again.`,
			].join("\n"));
			return;
		}
	}
	const result = [`Linked ${overlayReal} for this project. Restart pi to load it.`];
	if (configText !== undefined && !configParsed?.ok) {
		result.push(`The overlay config is invalid, not pinned: ${configParsed?.reason}`);
	}
	report(pi, ctx, result.join("\n"));
}

// --project unlink: remove the entry, and remove the pin only when no remaining
// link in either store names the path.
async function projectUnlink(pi: ExtensionAPI, ctx: ExtensionContext, overlayReal: string): Promise<void> {
	const agentDir = defaultAgentDir();
	const home = os.homedir();
	const roots = agentWritableRoots();
	const realCwd = resolvePathWithRealAncestor(ctx.cwd);
	const file = agentPolicyFile();

	const loaded = loadAgentPolicy(file, { home, agentDir, realCwd, agentWritableRoots: roots });
	if (!loaded.ok) {
		report(pi, ctx, `The policy file ${file} is missing or invalid: ${loaded.reason}.`);
		return;
	}
	const policy = readPolicyForWrite(file, roots, realCwd);
	if (!policy.ok) {
		report(pi, ctx, policy.reason);
		return;
	}
	const { raw, stat, text } = policy.read;
	const match = findMatchingProjectKey(raw, home, realCwd);
	if (!match.ok) {
		report(pi, ctx, match.matches.length === 0
			? `No project key in ${file} matches this repo (${ctx.cwd}).`
			: `More than one project key matches this repo: ${match.matches.join(", ")}.`);
		return;
	}
	const { project } = match;
	const existing = Array.isArray(project.overlays) ? (project.overlays as unknown[]) : [];
	const remaining = existing.filter((item) => typeof item === "string" && resolvePathWithRealAncestor(expandTilde(item, home)) !== overlayReal);
	if (remaining.length === existing.length) {
		report(pi, ctx, `${overlayReal} is not linked for this project.`);
		return;
	}
	const confirmed = await ctx.ui.confirm("Unlink overlay", [
		`Unlink overlay ${overlayReal} from this project?`,
		"",
		"Project entry before:",
		JSON.stringify(project, null, 2),
		"Project entry after:",
		JSON.stringify(remaining.length > 0 ? { ...project, overlays: remaining } : { ...project, overlays: undefined }, null, 2),
	].join("\n"));
	if (!confirmed) {
		report(pi, ctx, "Nothing written.");
		return;
	}
	if (remaining.length === 0) delete project.overlays;
	else project.overlays = remaining;
	const newText = JSON.stringify(raw, null, 2) + "\n";
	const revalidated = parseAgentPolicy(newText, { home, agentDir, realCwd, writableRoots: roots });
	if (!revalidated.ok) {
		report(pi, ctx, `The result does not re-validate: ${revalidated.reason}. Nothing written.`);
		return;
	}
	const written = writePolicyAtomic(file, newText, { beforeStat: stat, beforeText: text });
	if (!written.ok) {
		report(pi, ctx, written.reason);
		return;
	}
	if (!anyLinkNamesPath(overlayReal, { skipGlobal: false })) {
		try {
			fs.rmSync(overlayPinPath(agentDir, overlayReal), { force: true });
		} catch {
			// A pin that cannot be removed is named by /overlay list, not fatal here.
		}
	}
	report(pi, ctx, `Unlinked ${overlayReal} from this project.`);
}

// The theme rule at session start: an overlay's theme applies only where the
// effective settings carry no theme of their own, and it must not persist. The
// name is resolved to a Theme instance, because ctx.ui.setTheme(name) writes the
// name into the global settings and would carry one project's theme into every
// repo; setTheme(instance) writes no settings.
function applyThemeAtStart(pi: ExtensionAPI, ctx: ExtensionContext): void {
	// A theme is a UI concept: a session with no UI has nothing to apply, and
	// reporting a failure there would tell the human their theme broke when
	// there was never a UI for it to fail in.
	if (!ctx.hasUI || !ctx.ui) return;
	const overlays = activeOverlays(ctx.cwd, { agentDir: defaultAgentDir(), home: os.homedir(), writableRoots: agentWritableRoots() });
	let theme: string | undefined;
	for (const overlay of overlays) {
		const candidate = overlay.config?.settings?.theme;
		if (candidate !== undefined) theme = candidate;
	}
	if (theme === undefined) return;
	applyOverlayTheme({
		effectiveTheme: pi.getSettings().theme,
		overlayTheme: theme,
		setTheme: (name) => {
			const instance = ctx.ui.getTheme?.(name);
			if (instance === undefined) throw new Error(`theme "${name}" is not in pi's catalogue`);
			ctx.ui.setTheme(instance);
		},
		report: (message) => report(pi, ctx, message),
	});
}