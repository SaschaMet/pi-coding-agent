import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROLE_NAME_PATTERN, checkRoleEntry } from "./model-roles.ts";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { agentWritableRoots, errorMessage, isPlainObject, readHumanOwnedFile } from "./delegations.ts";
import { linkedLocalPackages } from "./linked-packages.ts";
import { agentPolicyFile, parseOverlays, readCheckedFile } from "./agent-policy.ts";

// The overlay store: what an overlay folder may carry in its `overlay.json`,
// whether that file is the one the human linked, which overlays are active for
// a session cwd, and the theme rule. Everything here fails closed: a file that
// cannot be judged contributes nothing, and a caller always learns why.

const CONFIG_FILE = "overlay.json";
const CONFIG_KEYS = new Set(["version", "roles", "settings", "piSettings"]);
const SETTINGS_KEYS = new Set(["theme"]);
const PI_SETTINGS_KEYS = new Set(["mateRepo", "dashboards", "workflows"]);
// A dashboard or workflow name reaches a shell line and a menu, so it carries no
// path syntax, no uppercase and cannot pass for a flag.
const BAG_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export interface OverlayPiSettings {
	mateRepo?: string;
	dashboards?: readonly string[];
	workflows?: readonly string[];
}

export interface OverlayConfig {
	version: 1;
	roles?: Record<string, unknown>;
	settings?: { theme?: string };
	piSettings?: OverlayPiSettings;
}

export type OverlayParseResult =
	| { ok: true; config: OverlayConfig }
	| { ok: false; reason: string };

export interface ActiveOverlay {
	path: string;
	scope: "global" | "project";
	config?: OverlayConfig;
	problems: string[];
}

function sha256(text: string): string {
	return crypto.createHash("sha256").update(text).digest("hex");
}

function expandTilde(rawPath: string, home: string): string {
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
	return rawPath;
}

function realPathOrNull(candidate: string): string | undefined {
	try {
		return fs.realpathSync.native(candidate);
	} catch {
		return undefined;
	}
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

function parseRoles(raw: unknown, file: string): Record<string, unknown> {
	if (!isPlainObject(raw)) throw new Error(`${file}: roles must be a JSON object`);
	const roles: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (!ROLE_NAME_PATTERN.test(name)) {
			throw new Error(`${file}: roles.${name} is not a valid role name`);
		}
		roles[name] = checkRoleEntry(value, `${file}: roles.${name}`);
	}
	return roles;
}

function parseSettings(raw: unknown, file: string): { theme?: string } {
	if (!isPlainObject(raw)) throw new Error(`${file}: settings must be a JSON object`);
	for (const key of Object.keys(raw)) {
		if (!SETTINGS_KEYS.has(key)) throw new Error(`${file}: settings.${key} is not an allowed field`);
	}
	const theme = raw.theme;
	if (theme === undefined) return {};
	// A theme is a name resolved against pi's catalogue, never a path: a path
	// here would let an overlay point the session at a file outside the store.
	if (typeof theme !== "string" || !theme.length || theme.includes("/") || theme.includes("..") || theme.startsWith(".")) {
		throw new Error(`${file}: settings.theme must be a theme name, not a path`);
	}
	return { theme };
}

function parsePiSettings(raw: unknown, file: string, home: string): OverlayPiSettings {
	if (!isPlainObject(raw)) throw new Error(`${file}: piSettings must be a JSON object`);
	for (const key of Object.keys(raw)) {
		if (!PI_SETTINGS_KEYS.has(key)) throw new Error(`${file}: piSettings.${key} is not an allowed field`);
	}
	const values: OverlayPiSettings = {};
	const mateRepo = raw.mateRepo;
	if (mateRepo !== undefined) {
		if (typeof mateRepo !== "string" || !mateRepo.length) {
			throw new Error(`${file}: piSettings.mateRepo must be a path inside the home`);
		}
		const expanded = expandTilde(mateRepo, home);
		if (!path.isAbsolute(expanded)) {
			throw new Error(`${file}: piSettings.mateRepo must be an absolute or ~/ path`);
		}
		const real = resolvePathWithRealAncestor(expanded);
		const realHome = resolvePathWithRealAncestor(home);
		if (real === realHome || !isWithinRoot(real, realHome)) {
			throw new Error(`${file}: piSettings.mateRepo must resolve inside the home`);
		}
		values.mateRepo = mateRepo;
	}
	for (const key of ["dashboards", "workflows"] as const) {
		const list = raw[key];
		if (list === undefined) continue;
		if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || !BAG_NAME.test(item))) {
			throw new Error(`${file}: piSettings.${key} must be a list of names`);
		}
		values[key] = [...(list as string[])];
	}
	return values;
}

/** The closed schema: one unknown key rejects the whole file, naming the key. */
export function parseOverlayConfig(text: string, opts: { home: string; file?: string }): OverlayParseResult {
	const file = opts.file ?? CONFIG_FILE;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, reason: `${file}: cannot parse JSON (${errorMessage(error)})` };
	}
	if (!isPlainObject(raw)) return { ok: false, reason: `${file}: must be a JSON object` };
	for (const key of Object.keys(raw)) {
		if (!CONFIG_KEYS.has(key)) return { ok: false, reason: `${file}: "${key}" is not an allowed field` };
	}
	if (raw.version !== 1) return { ok: false, reason: `${file}: version must be 1, got ${JSON.stringify(raw.version)}` };
	try {
		const config: OverlayConfig = { version: 1 };
		if (raw.roles !== undefined) config.roles = parseRoles(raw.roles, file);
		if (raw.settings !== undefined) config.settings = parseSettings(raw.settings, file);
		if (raw.piSettings !== undefined) config.piSettings = parsePiSettings(raw.piSettings, file, opts.home);
		return { ok: true, config };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

function configPath(overlayDir: string): string {
	return path.join(overlayDir, CONFIG_FILE);
}

/**
 * The pin's file name follows the linked-package ledger's id rule exactly — the
 * sha256 of the folder's real path, NFC-normalised — so one folder maps to one
 * file name in every consumer, and a second id helper could not give the pin a
 * different name for the same folder.
 */
export function overlayPinPath(agentDir: string, overlayDir: string): string {
	const real = realPathOrNull(overlayDir) ?? resolvePathWithRealAncestor(overlayDir);
	const id = crypto.createHash("sha256").update(real.normalize("NFC")).digest("hex");
	return path.join(agentDir, "skill-audit", "linked", `${id}.overlay.json`);
}

interface OverlayPin {
	version: 1;
	configSha256: string;
	linkedAt: string;
}

function readPin(pinPath: string): OverlayPin | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(pinPath, "utf8")) as Partial<OverlayPin> | null;
		if (!isPlainObject(raw) || raw.version !== 1 || typeof raw.configSha256 !== "string") return undefined;
		return { version: 1, configSha256: raw.configSha256, linkedAt: typeof raw.linkedAt === "string" ? raw.linkedAt : "" };
	} catch {
		return undefined;
	}
}

/**
 * Writes the pin through an O_EXCL temp file and a rename: the folder is
 * agent-writable when the session works inside the overlay, and a half-written
 * pin would read as a mismatch instead of as an absent record.
 *
 * The caller passes the exact config bytes it validated and showed the human:
 * re-reading the file here would hash a version the human never saw, because a
 * session whose cwd is the overlay can edit the file while the dialog is open.
 */
export function writeOverlayPin(agentDir: string, overlayDir: string, configText: string): void {
	const pin: OverlayPin = { version: 1, configSha256: sha256(configText), linkedAt: new Date().toISOString() };
	const pinPath = overlayPinPath(agentDir, overlayDir);
	fs.mkdirSync(path.dirname(pinPath), { mode: 0o700, recursive: true });
	const temp = `${pinPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
	const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
	try {
		fs.writeFileSync(fd, JSON.stringify(pin, null, 2));
		fs.closeSync(fd);
		fs.renameSync(temp, pinPath);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// A temp file left behind cannot be read as a pin: only the exact name counts.
		}
		throw error;
	}
}

export interface OverlayLoadResult {
	config?: OverlayConfig;
	problems: string[];
}

/**
 * Reads, validates and pin-checks one overlay's config. A missing file
 * contributes nothing and reports nothing; an unpinned or changed file is
 * ignored with the reason, because the folder is agent-writable from inside the
 * overlay and the file as written is not the one the human linked.
 */
export function loadOverlayConfig(overlayDir: string, opts: { agentDir: string; home?: string; scope?: "global" | "project" }): OverlayLoadResult {
	const home = opts.home ?? os.homedir();
	const file = configPath(overlayDir);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return { problems: [] };
	}
	const parsed = parseOverlayConfig(text, { home, file });
	if (!parsed.ok) return { problems: [parsed.reason] };
	const pin = readPin(overlayPinPath(opts.agentDir, overlayDir));
	if (pin === undefined) {
		// The hint names the scope the link actually has: a global link told to
		// run --project writes the project policy file for an overlay the human
		// linked machine-wide. A caller that does not know the scope gets both
		// flags named instead of a guess.
		const flag = opts.scope === "global"
			? "--global"
			: opts.scope === "project"
				? "--project"
				: "--project (or --global for the whole machine)";
		return { problems: [`${file} is not linked — run /overlay link ${overlayDir} ${flag}`] };
	}
	if (pin.configSha256 !== sha256(text)) {
		return { problems: [`${file} changed since you linked it — run /overlay link ${overlayDir} again`] };
	}
	return { config: parsed.config, problems: [] };
}

export interface ActiveOverlaysOptions {
	agentDir?: string;
	home?: string;
	policyFile?: string;
	writableRoots?: readonly string[];
}

/**
 * The project links of the policy file, read for this cwd only.
 *
 * The file is read here rather than through the policy loader on purpose: the
 * loader refuses a project key outside the home, and a human who links an
 * overlay for a checkout there must still see the link — `/overlay list` is the
 * diagnostic that answers "why is my overlay not active", and hiding the link
 * would leave the human guessing. The ownership gauntlet and the checked read
 * still run, and the entries go through the loader's own `parseOverlays`, so
 * the overlay view and the audit gate cannot disagree about which overlays are
 * active; only the file's other keys stay unjudged here, because they grant
 * nothing and are judged by the loader for the consumers that act on them.
 */
function projectOverlays(
	file: string,
	home: string,
	agentDir: string,
	realCwd: string,
	writableRoots: readonly string[],
): { paths: string[]; problems: string[] } {
	const problems: string[] = [];
	let dirStat: fs.Stats;
	try {
		dirStat = fs.lstatSync(path.dirname(file));
	} catch (error) {
		return { paths: [], problems: [`cannot read ${file} (${errorMessage(error)})`] };
	}
	const owned = readHumanOwnedFile(file, { dirStat, roots: writableRoots, realCwd });
	if (!owned.ok) return { paths: [], problems: [owned.reason] };
	const text = readCheckedFile(file, owned.stat);
	if (!text.ok) return { paths: [], problems: [text.reason] };
	let raw: unknown;
	try {
		raw = JSON.parse(text.text);
	} catch (error) {
		return { paths: [], problems: [`cannot parse ${file} (${errorMessage(error)})`] };
	}
	if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.projects)) {
		return { paths: [], problems: [`${file} must be a policy file with version 1 and a projects object`] };
	}
	const paths: string[] = [];
	for (const [rawKey, rawProject] of Object.entries(raw.projects)) {
		const key = resolvePathWithRealAncestor(expandTilde(rawKey, home));
		if (!isWithinRoot(realCwd, key)) continue;
		const list = isPlainObject(rawProject) ? rawProject.overlays : undefined;
		if (list === undefined) continue;
		// A list the loader refuses as a whole becomes one reported problem
		// here: the overlay view is a diagnostic and never fails the whole file.
		const parsed = parseOverlays(list, rawKey, home, agentDir, realCwd, writableRoots);
		if ("error" in parsed) {
			problems.push(`project ${rawKey}: ${parsed.error}`);
			continue;
		}
		paths.push(...parsed.values);
		problems.push(...parsed.problems);
	}
	return { paths, problems };
}

/**
 * The overlays active for a session cwd, in merge order: the global links from
 * the agent dir's settings first, then the project links of the policy key that
 * matches the cwd. Later entries win.
 */
export function activeOverlays(cwd: string, opts: ActiveOverlaysOptions = {}): ActiveOverlay[] {
	const agentDir = opts.agentDir ?? defaultAgentDir();
	const home = opts.home ?? os.homedir();
	const writableRoots = opts.writableRoots ?? agentWritableRoots();
	const realCwd = resolvePathWithRealAncestor(cwd);
	const active: ActiveOverlay[] = [];
	for (const pkg of linkedLocalPackages(agentDir, home, writableRoots)) {
		active.push({ path: pkg, scope: "global", ...loadOverlayConfig(pkg, { agentDir, home, scope: "global" }) });
	}
	const project = projectOverlays(opts.policyFile ?? agentPolicyFile(), home, agentDir, realCwd, writableRoots);
	// A problem about the policy file itself carries the file's path: the human
	// needs to know which file to open, and no overlay folder is named.
	for (const problem of project.problems) {
		active.push({ path: opts.policyFile ?? agentPolicyFile(), scope: "project", problems: [problem] });
	}
	for (const overlayDir of project.paths) {
		active.push({ path: overlayDir, scope: "project", ...loadOverlayConfig(overlayDir, { agentDir, home, scope: "project" }) });
	}
	return active;
}

/**
 * The merged named-values bag for a cwd: later overlays win, the same rule the
 * roles follow. Every value is untrusted input — an extension that reads it
 * decides whether to act on it.
 */
export function readPiSettings(cwd: string, opts: ActiveOverlaysOptions = {}): OverlayPiSettings | undefined {
	const merged: OverlayPiSettings = {};
	let seen = false;
	for (const overlay of activeOverlays(cwd, opts)) {
		const bag = overlay.config?.piSettings;
		if (bag === undefined) continue;
		seen = true;
		if (bag.mateRepo !== undefined) merged.mateRepo = bag.mateRepo;
		if (bag.dashboards !== undefined) merged.dashboards = bag.dashboards;
		if (bag.workflows !== undefined) merged.workflows = bag.workflows;
	}
	return seen ? merged : undefined;
}

export interface OverlayThemeOptions {
	/** The theme the effective settings carry; a session that chose one keeps it. */
	effectiveTheme?: string;
	overlayTheme?: string;
	/**
	 * Applies the theme. The caller resolves the name to a Theme instance before
	 * calling it: `ctx.ui.setTheme(name)` writes the name into the global
	 * settings, which would carry one project's theme into every repo.
	 */
	setTheme: (name: string) => void;
	report: (message: string) => void;
}

/**
 * The theme rule: an overlay's theme applies only where the human has chosen
 * none, and a name pi does not know is reported, never fatal — a session keeps
 * its theme over a typo in a private repo.
 */
export function applyOverlayTheme(opts: OverlayThemeOptions): void {
	if (typeof opts.effectiveTheme === "string" && opts.effectiveTheme.length > 0) return;
	if (opts.overlayTheme === undefined) return;
	try {
		opts.setTheme(opts.overlayTheme);
	} catch (error) {
		opts.report(`overlay theme "${opts.overlayTheme}" was not applied (${errorMessage(error)})`);
	}
}