import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
   ExtensionContext,
   SessionEntry,
} from "@earendil-works/pi-coding-agent";

// Helpers shared by the guard extensions. Kept under `lib/` so the extension loader
// ignores it: discovery only picks up `extensions/*.ts` and `extensions/<dir>/index.ts`.

export function firstNonEmptyString(...values: unknown[]): string | undefined {
   for (const value of values) {
      if (typeof value === "string" && value.trim().length > 0) return value;
   }
   return undefined;
}

/**
 * Target path of a file-mutating tool call. The built-in `write`/`edit` tools use `path`;
 * `file_path`/`filePath` cover custom tools that follow the other common convention.
 */
export function getToolPath(
   input: Record<string, unknown>,
): string | undefined {
   return firstNonEmptyString(input.path, input.file_path, input.filePath);
}

export function toPosix(value: string): string {
   return value.split(path.sep).join("/");
}

export function expandHomePath(rawPath: string): string {
   const trimmed = rawPath.trim();
   if (trimmed === "~") return os.homedir();
   if (trimmed.startsWith("~/") || trimmed.startsWith(`~${path.sep}`)) {
      return path.join(os.homedir(), trimmed.slice(2));
   }

   const home = process.env.HOME;
   if (
      home &&
      (trimmed.startsWith("$HOME/") || trimmed.startsWith("${HOME}/"))
   ) {
      const prefixLen = trimmed.startsWith("$HOME/")
         ? "$HOME/".length
         : "${HOME}/".length;
      return path.join(home, trimmed.slice(prefixLen));
   }

   return trimmed;
}

/**
 * Resolves symlinks as far as the path exists, then reattaches the not-yet-created tail.
 * A write target usually does not exist yet, so plain `realpathSync` cannot be used.
 */
export function resolvePathWithRealAncestor(candidate: string): string {
   const absolute = path.resolve(candidate);
   const partsToReattach: string[] = [];
   const root = path.parse(absolute).root;

   let cursor = absolute;
   while (true) {
      try {
         const realBase = fs.realpathSync.native(cursor);
         if (partsToReattach.length === 0) return path.normalize(realBase);
         return path.normalize(
            path.join(realBase, ...partsToReattach.reverse()),
         );
      } catch {
         if (cursor === root) break;
         partsToReattach.push(path.basename(cursor));
         cursor = path.dirname(cursor);
      }
   }

   return absolute;
}

/**
 * pi's file tools strip a leading `@` and decode `file://` URLs before opening a path; the
 * guards must check that same path, or `@../x` passes as a folder named `@..` inside cwd.
 */
function normalizeLikePiTools(inputPath: string): string {
   const stripped = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
   if (!stripped.startsWith("file://")) return expandHomePath(stripped);
   try {
      return fileURLToPath(stripped);
   } catch {
      // pi's tool throws on the same URL, so nothing is opened either way.
      return stripped;
   }
}

export function resolveInputPath(inputPath: string, cwd: string): string {
   const normalizedInputPath = normalizeLikePiTools(inputPath);
   return resolvePathWithRealAncestor(
      path.isAbsolute(normalizedInputPath)
         ? normalizedInputPath
         : path.join(cwd, normalizedInputPath),
   );
}

export function isWithinRoot(targetPath: string, rootPath: string): boolean {
   const relative = path.relative(rootPath, targetPath);
   return (
      relative.length === 0 ||
      // Only a real parent escape is outside: `..` itself or a `../` prefix. A
      // folder name that merely starts with ".." (`..x`) is an ordinary child.
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
   );
}

/**
 * Whether the resolved target sits inside the main checkout that owns the `.worktrees/`
 * folder above cwd, outside its `.git/`. `<main>/.git` must be a real directory, not a
 * symlink: a worktree cannot name an arbitrary folder as its main checkout. The worktree's
 * own `.git` pointer file is never read. Any fs error answers false (fail-safe).
 */
export function isWithinMainCheckout(resolvedTarget: string, cwd: string): boolean {
   const segments = resolvePathWithRealAncestor(cwd).split(path.sep);
   const at = segments.lastIndexOf(".worktrees");
   if (at <= 0) return false;
   const main = segments.slice(0, at).join(path.sep) || path.sep;
   // A home or root folder would widen the exemption far past one repository.
   if (main === path.parse(main).root || main === resolvePathWithRealAncestor(os.homedir())) return false;
   const gitDir = path.join(main, ".git");
   try {
      const stat = fs.lstatSync(gitDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      if (!fs.lstatSync(path.join(gitDir, "HEAD")).isFile()) return false;
   } catch {
      return false;
   }
   if (!isWithinRoot(resolvedTarget, main)) return false;
   // Any `.git` folder can hold remote URLs with tokens; env files hold secrets git ignores.
   // Every segment counts: a file inside a `.env` folder is as secret as the file itself.
   const rel = path.relative(main, resolvedTarget).split(path.sep);
   if (rel.includes(".git")) return false;
   return !rel.some((segment) => /^\.env(\..*)?$/.test(segment));
}

export function isOutsideWorkingDirectory(
   inputPath: string,
   cwd: string,
): boolean {
   return !isWithinRoot(
      resolveInputPath(inputPath, cwd),
      resolvePathWithRealAncestor(cwd),
   );
}

/**
 * `true` disarms this project copy; the global copy acts. Project edits take
 * effect after `npm run pi:sync-global`.
 *
 * pi loads project and global extensions side by side, so both copies would
 * register live handlers. The project copy stands down because project files
 * load only in trusted projects, while the global copy always loads: project
 * content can never disarm a guard. Stateless and cwd-free on purpose: a
 * process-wide marker or a working-directory read would leak into in-process
 * subagent sessions and disarm their guards. An unresolvable URL, a module
 * outside any `.pi/extensions/` directory, or a missing global twin → `false`.
 */
export function isShadowedProjectCopy(
   ownModuleUrl: string,
   twinNames: readonly string[] = [],
): boolean {
   let ownPath: string;
   try {
      ownPath = fileURLToPath(ownModuleUrl);
   } catch {
      return false;
   }

   const agentDir =
      process.env.PI_CODING_AGENT_DIR?.trim() ||
      path.join(os.homedir(), ".pi", "agent");
   const globalExtensionsRoot = path.join(
      path.resolve(agentDir),
      "extensions",
   );
   if (isWithinRoot(ownPath, globalExtensionsRoot)) return false;

   const segments = ownPath.split(path.sep);
   const markerIndex = segments.findIndex(
      (segment, index) =>
         segment === ".pi" && segments[index + 1] === "extensions",
   );
   if (markerIndex === -1) return false;

   const relativeSegments = segments.slice(markerIndex + 2);
   if (relativeSegments.length === 0) return false;

   if (fs.existsSync(path.join(globalExtensionsRoot, ...relativeSegments))) {
      return true;
   }

   // `twinNames` are top-level files of the global folder that did the same job
   // under an older name (an extension that was merged or renamed). Until the
   // global folder is synced they still run there, so this copy must stand down
   // or both would act at once.
   return twinNames.some((name) =>
      fs.existsSync(path.join(globalExtensionsRoot, name)),
   );
}

/**
 * `true` in a live cmux terminal. A stale `CMUX_SOCKET_PATH` (cmux quit, or a
 * tmux server started inside a pane) fails the socket-file check, so the
 * fallback is normal non-cmux behavior.
 */
export function isInsideCmux(): boolean {
   const surface = process.env.CMUX_SURFACE_ID?.trim();
   const socket = process.env.CMUX_SOCKET_PATH?.trim();
   return Boolean(surface && socket && fs.existsSync(socket));
}

/**
 * The temp roots, through real paths: `os.tmpdir()`, `/tmp`, `/var/tmp`, and on macOS the
 * per-user folder above `T/` (`/private/var/folders/<x>/<y>/`, which also holds the cache
 * folder `C/`). Sandboxed bash reads and writes all of them, so a guard prompt there adds no
 * protection. The parent is taken only in that macOS layout: elsewhere `os.tmpdir()`'s parent
 * may be `/`. Resolved once at import: `TMPDIR` is stable for a process lifetime.
 */
const MACOS_PER_USER_TEMP = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/;
const SYSTEM_TEMP_ROOTS: readonly string[] = (() => {
   const tmp = resolvePathWithRealAncestor(os.tmpdir());
   const roots = [tmp, resolvePathWithRealAncestor("/tmp"), resolvePathWithRealAncestor("/var/tmp")];
   if (MACOS_PER_USER_TEMP.test(tmp)) roots.unshift(path.dirname(tmp));
   return [...new Set(roots)];
})();

export function systemTempRoots(): string[] {
   return [...SYSTEM_TEMP_ROOTS];
}

/**
 * Whether the resolved target sits inside a temp root. Real-ancestor resolution means a
 * temp path that symlinks out of temp resolves outside and keeps its normal rule. This holds
 * also when the cwd is itself inside temp (a scratch repo or worktree there).
 */
export function isWithinTempDir(inputPath: string, cwd: string): boolean {
   const resolvedInput = resolveInputPath(inputPath, cwd);
   return systemTempRoots().some((root) => isWithinRoot(resolvedInput, root));
}

const SHARED_TMP_ROOT = resolvePathWithRealAncestor("/tmp");

/** Whether the resolved target sits inside the shared `/tmp` (a temp root too). */
export function isWithinSharedTmp(inputPath: string, cwd: string): boolean {
   return isWithinRoot(resolveInputPath(inputPath, cwd), SHARED_TMP_ROOT);
}

/** Folder under the temp root where agents write their reports. */
const TEMP_REPORTS_DIRNAME = "pi-reports";

/**
 * Whether the resolved target sits inside `<temp root>/pi-reports`, the one temp
 * folder agents write their reports to. Real-ancestor resolution: a symlink out of
 * the folder stays blocked.
 */
export function isWithinTempReportsDir(inputPath: string, cwd: string): boolean {
   if (!isWithinTempDir(inputPath, cwd)) return false;
   const resolvedInput = resolveInputPath(inputPath, cwd);
   return systemTempRoots().some((root) =>
      isWithinRoot(resolvedInput, path.join(root, TEMP_REPORTS_DIRNAME)),
   );
}

/**
 * Whether the target is a saved tool result of this project's Claude Code session,
 * `~/.claude/projects/<cwd slug>/<session>/tool-results/<file>`. Claude Code stores
 * oversized tool output there and has the model read it back. The slug is the real cwd
 * with every non-alphanumeric character replaced by `-`; a mismatch keeps the prompt.
 * Projects with another slug stay guarded; paths that collide on one slug already share
 * a folder in Claude Code's own layout.
 */
export function isWithinClaudeToolResults(inputPath: string, cwd: string): boolean {
   const slug = resolvePathWithRealAncestor(cwd).replace(/[^A-Za-z0-9]/g, "-");
   const projectRoot = resolvePathWithRealAncestor(
      path.join(os.homedir(), ".claude", "projects", slug),
   );
   const target = resolveInputPath(inputPath, cwd);
   if (!isWithinRoot(target, projectRoot)) return false;
   const parts = path.relative(projectRoot, target).split(path.sep);
   return parts.length === 3 && parts[1] === "tool-results";
}

/**
 * Repo-relative posix path, resolved through `~`, `..`, and symlinks so every guard
 * answers "which file is this?" the same way. Returns a `../`-prefixed path when the
 * target escapes `cwd` — callers must reject that rather than pattern-match it.
 */
export function toRepoRelative(inputPath: string, cwd: string): string {
   return toPosix(
      path.relative(
         resolvePathWithRealAncestor(cwd),
         resolveInputPath(inputPath, cwd),
      ),
   );
}

/**
 * Last `custom` entry of this type on the active branch. `undefined` means the branch
 * carries no such entry, which callers must treat as "reset to default" rather than
 * "keep whatever the previous branch had".
 */
export function readLastCustomEntry<T>(
   ctx: Pick<ExtensionContext, "sessionManager">,
   customType: string,
): { data: T | undefined } | undefined {
   let found: { data: T | undefined } | undefined;
   for (const entry of ctx.sessionManager.getBranch() as SessionEntry[]) {
      if (entry.type === "custom" && entry.customType === customType) {
         found = { data: entry.data as T | undefined };
      }
   }
   return found;
}

/** Block reason for a guard dialog that closed without a choice (`select` resolved `undefined`). */
export const NO_ANSWER =
   "No answer to the approval question (dismissed, timed out, or it could not reach a human). Treat it as not approved: do not retry the same call right away; stay inside the allowed area, or ask the user in chat.";

// ---- the nono profile's read reach, shared by the sandbox and the read guard ----
// Here, not in lib/sandbox-bash.ts: that file is project-only, and the read guard is global.

export interface ProfilePathVars {
   cwd: string;
   home: string;
   tmpdir: string;
}

export type ProfilePathEntry = string | { path: string; when?: string | string[] };
const LOCAL_GRANT_FIELDS = ["allow", "read", "write", "allow_file", "read_file", "write_file"] as const;
type LocalGrantField = (typeof LOCAL_GRANT_FIELDS)[number];
export interface PiLocalGrants {
   filesystem: Partial<Record<LocalGrantField, ProfilePathEntry[]>>;
}
const LOCAL_TOP_KEYS = new Set(["meta", "filesystem"]);
const TOO_BROAD = new Set(["/", "~", "~/", "$HOME", "$HOME/"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
   return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkLocalEntry(entry: unknown, where: string): ProfilePathEntry {
   if (typeof entry === "string") {
      if (!entry) throw new Error(`${where}: empty path`);
      if (TOO_BROAD.has(entry)) throw new Error(`${where}: ${entry} grants the filesystem root or the home folder`);
      return entry;
   }
   if (isPlainObject(entry) && typeof entry.path === "string" && Object.keys(entry).every((k) => k === "path" || k === "when")) {
      const when = entry.when;
      if (when !== undefined && typeof when !== "string" && !(Array.isArray(when) && when.every((w) => typeof w === "string"))) {
         throw new Error(`${where}: "when" must be a string or a list of strings`);
      }
      checkLocalEntry(entry.path, where);
      return when === undefined ? { path: entry.path } : { path: entry.path, when: when as string | string[] };
   }
   throw new Error(`${where}: each entry must be a path string or {"path", "when"}`);
}

/** ~/.config/nono/pi-local.json holds grants only: a deny, socket, command policy or group throws. */
export function validatePiLocal(raw: unknown, file: string): PiLocalGrants {
   if (!isPlainObject(raw)) throw new Error(`${file}: must be a JSON object`);
   for (const key of Object.keys(raw)) {
      if (!LOCAL_TOP_KEYS.has(key)) throw new Error(`${file}: "${key}" is not allowed; pi-local.json holds filesystem grants only`);
   }
   const filesystem: PiLocalGrants["filesystem"] = {};
   if (raw.filesystem === undefined) return { filesystem };
   if (!isPlainObject(raw.filesystem)) throw new Error(`${file}: "filesystem" must be an object`);
   for (const [key, value] of Object.entries(raw.filesystem)) {
      if (!(LOCAL_GRANT_FIELDS as readonly string[]).includes(key)) {
         throw new Error(`${file}: filesystem.${key} is not allowed; only ${LOCAL_GRANT_FIELDS.join(", ")} grants`);
      }
      if (!Array.isArray(value)) throw new Error(`${file}: filesystem.${key} must be a list`);
      filesystem[key as LocalGrantField] = value.map((entry) => checkLocalEntry(entry, `${file}: filesystem.${key}`));
   }
   return { filesystem };
}

/** Undefined when the file is absent; throws when it is unreadable, not JSON, or not grants only. */
export function loadPiLocal(file: string): PiLocalGrants | undefined {
   let text: string;
   try {
      text = fs.readFileSync(file, "utf8");
   } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`${file}: cannot read (${error instanceof Error ? error.message : String(error)})`);
   }
   let raw: unknown;
   try {
      raw = JSON.parse(text);
   } catch {
      throw new Error(`${file}: not valid JSON`);
   }
   return validatePiLocal(raw, file);
}

export function piLocalPaths(local: PiLocalGrants | undefined): string[] {
   if (!local) return [];
   return Object.entries(local.filesystem).flatMap(([field, entries]) =>
      (entries ?? []).map((e) => `${field}: ${typeof e === "string" ? e : `${e.path}${e.when ? ` (${[e.when].flat().join(", ")})` : ""}`}`),
   );
}

// Expands the variables pi-bash.json uses; an unknown one stays, so it never matches a real path.
export function expandProfilePath(entry: string, vars: ProfilePathVars): string {
   return entry
      .replace(/^~(?=\/|$)/, vars.home)
      .replace(/\$HOME(?=\/|$)/g, vars.home)
      .replace(/\$TMPDIR(?=\/|$)/g, vars.tmpdir.replace(/\/+$/, ""))
      .replace(/\$WORKDIR(?=\/|$)/g, vars.cwd);
}

// The base profile sits next to the extensions folder, in the repo and in ~/.pi/agent alike.
// The environment overrides exist for tests and for a machine that keeps the files elsewhere.
export function defaultBaseProfilePath(): string {
   return process.env.PI_NONO_PROFILE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "nono", "pi-bash.json");
}

export function defaultPiLocalPath(): string {
   return process.env.PI_NONO_LOCAL || path.join(os.homedir(), ".config", "nono", "pi-local.json");
}

// nono platform predicates: "macos", "linux", "macos:>=15", "!linux", or a list of any of them.
function whenApplies(when: unknown, platform: NodeJS.Platform): boolean {
   if (when === undefined) return true;
   const name = platform === "darwin" ? "macos" : platform;
   const one = (w: string): boolean => (w.startsWith("!") ? !one(w.slice(1)) : w === name || w.startsWith(`${name}:`));
   return (Array.isArray(when) ? when : [when]).some((w) => typeof w === "string" && one(w));
}

const READ_GRANT_FIELDS = ["allow", "read", "allow_file", "read_file"];
// The entries that let a write through. nono 0.82.0: allow and allow_file are read+write,
// write and write_file are write-only. Mirrors profileWritableRoots in lib/sandbox-bash.ts:1213;
// not imported from there because this module must stay light for the read guard.
const WRITE_GRANT_FIELDS = ["allow", "write", "allow_file", "write_file"] as const;

function grantPaths(filesystem: unknown, fields: readonly string[], platform: NodeJS.Platform): string[] {
   if (!isPlainObject(filesystem)) return [];
   return fields.flatMap((field) =>
      (Array.isArray(filesystem[field]) ? (filesystem[field] as unknown[]) : []).flatMap((entry) => {
         if (typeof entry === "string") return [entry];
         if (isPlainObject(entry) && typeof entry.path === "string" && whenApplies(entry.when, platform)) return [entry.path];
         return [];
      }),
   );
}

// Parsed grants per file path, valid while the file's mtime and size stay the same: a human edit
// lands on the next call, and a changed path (env override) is a different key.
const grantCache = new Map<string, { mtimeMs: number; size: number; paths: string[] }>();

function cachedGrants(file: string, fields: readonly string[], load: () => unknown, platform: NodeJS.Platform): string[] {
   // The entry list is part of the key: a read lookup must never return write entries.
   const key = `${file}\0${fields.join(",")}\0${platform}`;
   let stat: fs.Stats;
   try {
      stat = fs.statSync(file);
   } catch {
      grantCache.delete(key);
      return [];
   }
   const hit = grantCache.get(key);
   if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.paths;
   let paths: string[] = [];
   try {
      paths = grantPaths(load(), fields, platform);
   } catch {
      // unreadable or invalid: adds nothing, and is re-read only after the file changes
   }
   grantCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, paths });
   return paths;
}

/**
 * Folders sandboxed bash may read by profile grant: the base profile's read and allow entries for
 * this platform (temp, caches, Mac ~/Projects and vault) plus pi-local.json read paths. The file
 * tools pass there without a prompt. A missing or broken file adds nothing (the prompt stays).
 */
export function bashReadRoots(vars: ProfilePathVars, platform: NodeJS.Platform = process.platform): string[] {
   return rootsFor(vars, READ_GRANT_FIELDS, platform);
}

/**
 * Folders sandboxed bash may write by profile grant: the base profile's allow and write
 * entries for this platform plus pi-local.json write paths. The write and edit file tools
 * pass there without a prompt, exactly as a shell command does. A missing or broken file
 * adds nothing (the prompt stays).
 */
export function bashWriteRoots(vars: ProfilePathVars, platform: NodeJS.Platform = process.platform): string[] {
   return rootsFor(vars, WRITE_GRANT_FIELDS, platform);
}

function rootsFor(vars: ProfilePathVars, fields: readonly string[], platform: NodeJS.Platform): string[] {
   const base = defaultBaseProfilePath();
   const localFile = defaultPiLocalPath();
   const raw = [
      ...cachedGrants(base, fields, () => (JSON.parse(fs.readFileSync(base, "utf8")) as Record<string, unknown>).filesystem, platform),
      // an invalid pi-local.json blocks bash; here its paths simply keep the prompt
      ...cachedGrants(localFile, fields, () => loadPiLocal(localFile)?.filesystem, platform),
   ];
   // Sorted, not insertion order: a cache hit and a fresh parse must return the same list,
   // and only a deterministic order gives callers that.
   return [...new Set(raw.map((entry) => expandProfilePath(entry, vars)).filter((p) => !p.includes("$") && path.isAbsolute(p)))].sort();
}
