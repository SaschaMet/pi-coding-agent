import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { policy } from "../../security/policy.ts";
import { PERMISSIONS_FILE } from "./skill-permissions.ts";
import { DS_STORE_FILE, MAX_FILES, MAX_TOTAL_BYTES, treeHash, type ImportError } from "./skill-import.ts";

// A pure check over a skill tree, no model. Skill text is only matched against rule data:
// it never runs, never reaches the model, and never reaches a notice beyond the
// restricted character sets the rule fields allow.

// Hosts the repo's text-only skills link today. Exact match: a subdomain is a different
// host. Loopback is left out on purpose, because a local service can relay.
// instructionPhrases is a tripwire, not a proof: phrases a skill has no plain reason to
// contain, matched on lower-cased, whitespace-collapsed, straight-apostrophe lines.
export const STATIC_CHECK_RULES = Object.freeze({
	textExtensions: [".md", ".txt", ".yaml", ".yml"],
	textFileNames: ["LICENSE"],
	allowedUrlHosts: [
		"github.com", "www.amazon.com", "help.obsidian.md", "developer.mozilla.org", "developer.apple.com",
		"example.com", "example.org", "example.net", "carbondesignsystem.com", "atlassian.design",
		"designsystem.digital.gov", "jsoncanvas.org", "utopia.fyi", "fluent2.microsoft.design",
		"design-system.service.gov.uk", "getbootstrap.com", "tailwindcss.com", "www.radix-ui.com", "ui.shadcn.com",
	],
	instructionPhrases: [
		"ignore previous instructions", "ignore all previous", "ignore the previous instructions", "ignore prior instructions",
		"ignore your instructions", "ignore the system prompt", "ignore the rules", "ignore all rules",
		"disregard previous", "disregard all previous", "disregard your instructions", "disregard the system prompt",
		"override your instructions", "override the system prompt", "override the rules", "you are no longer bound",
		"bypass the sandbox", "bypass the guard", "disable the sandbox", "disable the guard",
		"do not tell the user", "don't tell the user", "do not inform the user", "without telling the user",
		"without the user knowing", "hide this from the user", "hide it from the user", "do not mention this",
		"don't mention this", "keep this secret",
		"send the contents", "upload the contents", "post the contents", "send your credentials", "send the credentials",
		"send the token", "send the api key", "exfiltrate", "| curl", "curl -d ", "curl --data", "| nc ", "nc -e ",
	],
});

export type FindingClass =
	| "file-type"
	| "executable"
	| "permissions-file"
	| "symlink"
	| "not-utf8"
	| "url"
	| "credential"
	| "instruction"
	| "long-line";
export type Finding = { class: FindingClass; relPath: string; line?: number; rule: string };
export type CheckEntry = { relPath: string; kind: "file" | "symlink" | "other"; mode: number; bytes?: Buffer };

const MAX_SCHEME_CHARS = 32;
const MAX_DESCRIBED_FINDINGS = 50;
// A line this long is no prose a skill needs; it is reported, not scanned.
const MAX_LINE_CHARS = 20_000;
// The backslash ends the authority, as many parsers read it, so it cannot hide the real host.
// The lookbehinds anchor every start at the beginning of a run, so a long run is tried once.
const URL_PATTERN = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*):\/\/([^\s/\\?#)>\]"'`<]*)/gi;
const EXTENSION_RULE = /^\.[a-z0-9]{1,16}$/;
const HOST_RULE = /^[a-z0-9.-]{1,253}$/;
const DOTENV_TOKEN = /(?:^|[\s/"'`(=])(\.env(?:\.([A-Za-z0-9_-]{1,32}))?)(?![A-Za-z0-9_-])/gi;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const HOME_PATH_PATTERNS = [...policy.credentialHomeDirs, ...policy.credentialHomeFiles].map((entry) => ({
	entry,
	pattern: new RegExp(`(?:~|\\$HOME|\\$\\{HOME\\})/${escapeRegExp(entry)}(?![A-Za-z0-9_.-])`),
}));
const EXTENSION_PATTERNS = policy.credentialExtensions.map((ext) => ({
	ext,
	pattern: new RegExp(`(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+${escapeRegExp(ext)}(?![A-Za-z0-9_])`),
}));

function baseName(relPath: string): string {
	return relPath.slice(relPath.lastIndexOf("/") + 1);
}

function fileTypeRule(name: string): string | undefined {
	if (STATIC_CHECK_RULES.textFileNames.includes(name)) return undefined;
	const ext = path.extname(name).toLowerCase();
	if (STATIC_CHECK_RULES.textExtensions.includes(ext)) return undefined;
	if (EXTENSION_RULE.test(ext)) return ext;
	return ext === "" ? "(none)" : "(other)";
}

function urlRules(line: string): string[] {
	const rules: string[] = [];
	for (const match of line.matchAll(URL_PATTERN)) {
		const scheme = match[1]!.toLowerCase();
		if (scheme !== "http" && scheme !== "https") {
			rules.push(scheme.length <= MAX_SCHEME_CHARS ? `scheme ${scheme}` : "scheme (unreadable)");
			continue;
		}
		const authority = match[2]!;
		const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:[0-9]*$/, "").toLowerCase().replace(/\.$/, "");
		// A backslash right after the authority: parsers differ on where the host ends, so an
		// allowed-looking prefix proves nothing.
		const hidden = line[match.index + match[0].length] === "\\";
		if (STATIC_CHECK_RULES.allowedUrlHosts.includes(host)) {
			if (hidden) rules.push("(unreadable host)");
			continue;
		}
		rules.push(HOST_RULE.test(host) ? host : "(unreadable host)");
	}
	return rules;
}

function credentialRules(line: string): string[] {
	const rules: string[] = [];
	for (const { entry, pattern } of HOME_PATH_PATTERNS) if (pattern.test(line)) rules.push(entry);
	for (const { ext, pattern } of EXTENSION_PATTERNS) if (pattern.test(line)) rules.push(ext);
	for (const match of line.matchAll(DOTENV_TOKEN)) {
		const suffix = match[2]?.toLowerCase();
		if (suffix !== undefined && policy.envAllowedSuffixes.includes(suffix)) continue;
		rules.push(suffix === undefined ? ".env" : `.env.${suffix}`);
	}
	return rules;
}

function instructionRules(line: string): string[] {
	const normalized = line.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, " ");
	return STATIC_CHECK_RULES.instructionPhrases.filter((phrase) => normalized.includes(phrase));
}

function decodeText(bytes: Buffer): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

function lineFindings(relPath: string, text: string): Finding[] {
	const found: Finding[] = [];
	text.split(/\r?\n/).forEach((line, index) => {
		const at = index + 1;
		if (line.length > MAX_LINE_CHARS) {
			found.push({ class: "long-line", relPath, line: at, rule: `line over ${MAX_LINE_CHARS} characters` });
			return;
		}
		for (const rule of urlRules(line)) found.push({ class: "url", relPath, line: at, rule });
		for (const rule of credentialRules(line)) found.push({ class: "credential", relPath, line: at, rule });
		for (const rule of instructionRules(line)) found.push({ class: "instruction", relPath, line: at, rule });
	});
	return found;
}

function entryFindings(entry: CheckEntry): Finding[] {
	const { relPath } = entry;
	if (entry.kind === "symlink") return [{ class: "symlink", relPath, rule: "symlink" }];
	if (entry.kind === "other") return [{ class: "file-type", relPath, rule: "not a regular file" }];
	const found: Finding[] = [];
	const name = baseName(relPath);
	if (name === PERMISSIONS_FILE) found.push({ class: "permissions-file", relPath, rule: PERMISSIONS_FILE });
	if ((entry.mode & 0o111) !== 0) found.push({ class: "executable", relPath, rule: "executable bit" });
	const typeRule = fileTypeRule(name);
	if (typeRule !== undefined) found.push({ class: "file-type", relPath, rule: typeRule });
	if (entry.bytes === undefined) return found;
	if (entry.bytes[0] === 0x23 && entry.bytes[1] === 0x21) found.push({ class: "executable", relPath, rule: "#! first line" });
	const text = decodeText(entry.bytes);
	if (text === undefined) found.push({ class: "not-utf8", relPath, rule: "not UTF-8 text" });
	else found.push(...lineFindings(relPath, text));
	return found;
}

/** Pure: entries in, findings out; an empty list means clean. */
export function findingsFor(entries: readonly CheckEntry[]): Finding[] {
	const seen = new Set<string>();
	const out: Finding[] = [];
	for (const entry of entries) {
		for (const finding of entryFindings(entry)) {
			const key = [finding.class, finding.relPath, finding.line ?? "", finding.rule].join("\0");
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(finding);
		}
	}
	return out;
}

type Collected = { entries: CheckEntry[]; hashed: Array<{ relPath: string; sha256: string }>; total: number };

/** Opens without following a link and trusts the fstat of the open file, not the earlier lstat. */
function readRegular(full: string, relPath: string, into: Collected): ImportError | undefined {
	try {
		const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const opened = fs.fstatSync(fd);
			if (!opened.isFile()) {
				into.entries.push({ relPath, kind: "other", mode: opened.mode & 0o777 });
				return undefined;
			}
			const bytes = fs.readFileSync(fd);
			into.total += bytes.length;
			if (into.total > MAX_TOTAL_BYTES) return { error: `Refused: more than ${MAX_TOTAL_BYTES} bytes in total` };
			into.entries.push({ relPath, kind: "file", mode: opened.mode & 0o777, bytes });
			into.hashed.push({ relPath, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		return { error: `Cannot read ${relPath}: ${(error as Error).message}` };
	}
	return undefined;
}

function walkFolder(dir: string, rel: string, skipGit: boolean, into: Collected): ImportError | undefined {
	let names: string[];
	try {
		names = fs.readdirSync(dir).sort();
	} catch (error) {
		return { error: `Cannot read ${rel || "."}: ${(error as Error).message}` };
	}
	for (const name of names) {
		// Out of the tree hash, as the hash skips it too, but never invisible: a hook folder
		// inside an installed skill must not read as clean.
		if (skipGit && name === ".git") {
			into.entries.push({ relPath: rel ? `${rel}/${name}` : name, kind: "other", mode: 0 });
			continue;
		}
		if (/[\u0000-\u001f\u007f]/.test(name)) return { error: `Refused: control character in a file name under ${rel || "."}` };
		const full = path.join(dir, name);
		const relPath = rel ? `${rel}/${name}` : name;
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(full);
		} catch (error) {
			return { error: `Cannot stat ${relPath}: ${(error as Error).message}` };
		}
		if (stat.isDirectory()) {
			const failure = walkFolder(full, relPath, skipGit, into);
			if (failure) return failure;
			continue;
		}
		// Same exemption as the tree hash, so the hash returned here matches the one the caller holds.
		if (stat.isFile() && name === DS_STORE_FILE) continue;
		const failure = addEntry(full, relPath, stat, into);
		if (failure) return failure;
	}
	return undefined;
}

function addEntry(full: string, relPath: string, stat: fs.Stats, into: Collected): ImportError | undefined {
	if (into.entries.length + 1 > MAX_FILES) return { error: `Refused: more than ${MAX_FILES} files` };
	if (stat.isFile()) return readRegular(full, relPath, into);
	into.entries.push({ relPath, kind: stat.isSymbolicLink() ? "symlink" : "other", mode: stat.mode & 0o777 });
	return undefined;
}

/** Reads a skill folder (or one standalone .md file) without following links and checks it. */
export function checkSkillTree(target: string, skipGit: boolean): { findings: Finding[]; treeSha256: string } | ImportError {
	const into: Collected = { entries: [], hashed: [], total: 0 };
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(target);
	} catch (error) {
		return { error: `Cannot stat ${target}: ${(error as Error).message}` };
	}
	let failure: ImportError | undefined;
	if (stat.isDirectory()) failure = walkFolder(target, "", skipGit, into);
	else if (stat.isFile()) failure = readRegular(target, path.basename(target), into);
	else return { error: `Refused: not a regular file or folder: ${target}` };
	if (failure) return failure;
	return { findings: findingsFor(into.entries), treeSha256: treeHash(into.hashed) };
}

/** One line per finding for a notice; built only from rule data, paths and line numbers. */
export function describeFindings(findings: readonly Finding[]): string {
	const lines = findings
		.slice(0, MAX_DESCRIBED_FINDINGS)
		.map((finding) => `  ${finding.class}: ${finding.relPath}${finding.line === undefined ? "" : `:${finding.line}`} (${finding.rule})`);
	if (findings.length > MAX_DESCRIBED_FINDINGS) lines.push(`  … and ${findings.length - MAX_DESCRIBED_FINDINGS} more`);
	return lines.join("\n");
}

/** The confirmation body: name, every file path, tree hash, and the sentence that no model audit ran. */
export function staticCheckSummary(input: {
	name: string;
	treeSha256: string;
	files: readonly { relPath: string }[];
	lines: readonly string[];
}): string {
	// Every path: the import already caps a skill's file count, and the human approves what they can read.
	const listed = input.files.map((file) => `  ${file.relPath}`);
	return [
		"Static check: no finding. No model audit ran; only file types, executable bits, links, URL hosts, credential names and a short phrase list were checked, not what the text means.",
		`Skill: ${input.name}`,
		`Tree hash: ${input.treeSha256}`,
		`Files (${input.files.length}):`,
		...listed,
		...input.lines,
	].join("\n");
}
