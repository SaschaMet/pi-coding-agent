// Turns local activity logs into per-project, per-day minutes. Pure: strings in, numbers out.
// Every read of a file or the clock happens in moco.ts behind Deps.

export const IDLE_MS = 20 * 60_000;
export const ROUND_MIN = 30;
export const AGENT_ONLY_MS = 60 * 60_000;
export const DESCRIPTION_MAX = 250;

export interface ActivityEvent {
	at: number;
	cwd: string;
	source: "pi" | "claude" | "git";
	// True only for a message the user typed; tool output, meta lines and spawned-session input are not.
	prompt: boolean;
	// Log file of a primary session (one the user drives). Absent for git commits, spawned sessions and
	// sidechain lines: those extend work windows but never add parallel time.
	session?: string;
	// Session title: the only text from a log that may reach a description.
	note?: string;
}

export interface ParsedLog {
	events: ActivityEvent[];
	skipped: number;
}

export interface ProjectEntry {
	project: string;
	task: string;
	meetingTask?: string;
	folders: string[];
	keywords: string[];
	// Work rows of this project are billed from ticket estimates, never from measured time.
	estimateRule?: boolean;
}

// A whole-title rule for a meeting keywords cannot place: it books to one configured project, or is skipped.
export interface MeetingRule {
	title: string;
	project?: string;
	skip?: boolean;
}

export interface ProjectMap {
	gitEmails: string[];
	projects: ProjectEntry[];
	meetingRules: MeetingRule[];
}

export interface DayRow {
	date: string;
	entry: ProjectEntry;
	rawMinutes: number;
	bookedMinutes: number;
	description: string;
	agentOnlyMinutes: number;
	kind: "work" | "meeting";
	// meetingTask for a meeting row when the project has one, else the normal task.
	task: string;
	// Work rows only: the ticket keys found in that day's event notes, with the event count per key.
	// Key "" counts the events that carry no key.
	items?: { key: string; events: number }[];
}

export interface Meeting {
	date: string;
	start: number;
	end: number;
	title: string;
}

// Log time a meeting took from one project, measured on that project's own windows before sharing.
export interface MeetingCut {
	date: string;
	title: string;
	entry: ProjectEntry;
	minutes: number;
}

export interface UnmappedFolder {
	cwd: string;
	events: number;
	minutes: number;
}

export interface BuildInput {
	events: ActivityEvent[];
	map: ProjectMap;
	from: string;
	to: string;
	meetings?: Meeting[];
}

export interface DayReport {
	// Rows that round to at least one step, ready to book.
	rows: DayRow[];
	// Rows with raw time that round to zero.
	dropped: DayRow[];
	unmapped: UnmappedFolder[];
	cuts: MeetingCut[];
	// Meetings no single project claims; they still removed log time.
	unassigned: Meeting[];
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function stringList(value: unknown, label: string, required: boolean): string[] {
	if (value === undefined && !required) return [];
	if (!Array.isArray(value) || (required && value.length === 0) || !value.every(isText)) {
		throw new Error(`${label} must be a ${required ? "non-empty " : ""}list of text`);
	}
	return value.map((v) => v.trim());
}

// macOS tools write "ü" in different Unicode forms (Pi decomposed, Claude Code and typed config composed),
// so every path and title is compared in one form.
const nfc = (text: string) => text.normalize("NFC");

function expandHome(folder: string, home: string): string {
	folder = nfc(folder);
	const base = nfc(home).replace(/\/+$/, "");
	let path = folder;
	if (folder === "~") path = base;
	else if (folder.startsWith("~/")) path = `${base}/${folder.slice(2)}`;
	const trimmed = path.replace(/\/+$/, "");
	if (!trimmed.startsWith("/")) throw new Error(`folder "${folder}" must be an absolute path or start with ~/`);
	return trimmed;
}

export function parseConfig(text: string, home: string): ProjectMap {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error("not valid JSON");
	}
	if (!isObject(data)) throw new Error("must be a JSON object");
	if (!Array.isArray(data.projects) || data.projects.length === 0) throw new Error("projects must be a non-empty list");
	const projects = data.projects.map((raw: unknown, i): ProjectEntry => {
		const label = `projects[${i}]`;
		if (!isObject(raw)) throw new Error(`${label} must be an object`);
		if (!isText(raw.project) || !isText(raw.task)) throw new Error(`${label} needs text for project and task`);
		if (raw.meetingTask !== undefined && !isText(raw.meetingTask)) throw new Error(`${label}.meetingTask must be text`);
		const folders = stringList(raw.folders, `${label}.folders`, false).map((f) => expandHome(f, home));
		const keywords = stringList(raw.keywords, `${label}.keywords`, false);
		// An internal project has no code folder and is reached by meeting keywords alone; with neither it can never match.
		if (folders.length === 0 && keywords.length === 0) throw new Error(`${label} needs folders or keywords`);
		if (raw.estimateRule !== undefined && typeof raw.estimateRule !== "boolean") throw new Error(`${label}.estimateRule must be true or false`);
		return {
			project: raw.project.trim(),
			task: raw.task.trim(),
			meetingTask: raw.meetingTask?.trim(),
			folders,
			keywords,
			...(raw.estimateRule === true ? { estimateRule: true } : {}),
		};
	});
	return { gitEmails: stringList(data.gitEmails, "gitEmails", false), projects, meetingRules: parseMeetingRules(data.meetingRules, projects) };
}

const titleKey = (title: string) => nfc(title).replace(/\s+/g, " ").trim().toLowerCase();

function parseMeetingRules(value: unknown, projects: ProjectEntry[]): MeetingRule[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error("meetingRules must be a list");
	const seen = new Set<string>();
	return value.map((raw: unknown, i): MeetingRule => {
		const label = `meetingRules[${i}]`;
		if (!isObject(raw)) throw new Error(`${label} must be an object`);
		const unknown = Object.keys(raw).filter((k) => !(["title", "project", "skip"] as string[]).includes(k));
		if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
		if (!isText(raw.title)) throw new Error(`${label}.title must be text`);
		const key = titleKey(raw.title);
		if (seen.has(key)) throw new Error(`${label}.title "${raw.title}" is a duplicate`);
		seen.add(key);
		const skip = raw.skip === true;
		if (raw.skip !== undefined && typeof raw.skip !== "boolean") throw new Error(`${label}.skip must be true or false`);
		if (skip === (raw.project !== undefined)) throw new Error(`${label} needs exactly one of project or skip: true`);
		if (skip) return { title: raw.title.trim(), skip: true };
		const same = isText(raw.project) ? projects.filter((p) => nfc(p.project) === nfc((raw.project as string).trim())) : [];
		if (same.length !== 1) throw new Error(`${label}.project must be the project of exactly one configured entry`);
		return { title: raw.title.trim(), project: same[0].project };
	});
}

function meetingRule(title: string, map: ProjectMap): MeetingRule | undefined {
	const key = titleKey(title);
	return map.meetingRules.find((r) => titleKey(r.title) === key);
}

export function meetingSkipped(title: string, map: ProjectMap): boolean {
	return meetingRule(title, map)?.skip === true;
}

function parseTime(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : at;
}

function jsonLines(text: string): { lines: Json[]; skipped: number } {
	const lines: Json[] = [];
	let skipped = 0;
	for (const raw of text.split("\n")) {
		if (raw.trim() === "") continue;
		try {
			const line: unknown = JSON.parse(raw);
			if (isObject(line)) lines.push(line);
			else skipped++;
		} catch {
			skipped++;
		}
	}
	return { lines, skipped };
}

function withTitle(events: ActivityEvent[], title: string | undefined): ActivityEvent[] {
	return title === undefined ? events : events.map((e) => ({ ...e, note: title }));
}

const cleanTitle = (value: unknown): string | undefined => (isText(value) ? value.replace(/\s+/g, " ").trim() : undefined);

export function parsePiSession(text: string, session?: string): ParsedLog {
	const { lines, skipped: bad } = jsonLines(text);
	let skipped = bad;
	let cwd: string | undefined;
	let spawned = false;
	let title: string | undefined;
	const events: ActivityEvent[] = [];
	for (const line of lines) {
		if (line.type === "session") {
			if (isText(line.cwd)) cwd = nfc(line.cwd);
			spawned = line.parentSession !== undefined;
		} else if (line.type === "custom" && line.customType === "title" && isObject(line.data)) {
			title = cleanTitle(line.data.content) ?? title;
		} else if (line.type === "message" && isObject(line.message)) {
			const role = line.message.role;
			if (role === "system") continue;
			const at = parseTime(line.timestamp);
			if (at === undefined) {
				skipped++;
				continue;
			}
			if (cwd === undefined) continue;
			// A session another session started carries that session's task text as "user" input.
			events.push({ at, cwd, source: "pi", prompt: role === "user" && !spawned, ...(spawned || session === undefined ? {} : { session }) });
		}
	}
	return { events: withTitle(events, title), skipped };
}

export function parseClaudeSession(text: string, session?: string): ParsedLog {
	const { lines, skipped: bad } = jsonLines(text);
	let skipped = bad;
	let title: string | undefined;
	const events: ActivityEvent[] = [];
	for (const line of lines) {
		if (line.type === "ai-title") {
			title = cleanTitle(line.aiTitle) ?? title;
		} else if ((line.type === "user" || line.type === "assistant") && isText(line.cwd)) {
			const at = parseTime(line.timestamp);
			if (at === undefined) {
				skipped++;
				continue;
			}
			const typed = line.type === "user" && line.toolUseResult === undefined && line.isMeta !== true && line.isSidechain !== true;
			// SDK-driven logs (claude-bridge) mirror a Pi session already counted; they extend windows but are no parallel session.
			const helper = line.isSidechain === true || (typeof line.entrypoint === "string" && line.entrypoint.startsWith("sdk"));
			events.push({ at, cwd: nfc(line.cwd), source: "claude", prompt: typed, ...(helper || session === undefined ? {} : { session }) });
		}
	}
	return { events: withTitle(events, title), skipped };
}

// Lines are `%aI<TAB>%s`. A subject is data from a commit message; it only ever becomes a description.
export function parseGitLog(text: string, repo: string): ParsedLog {
	const events: ActivityEvent[] = [];
	let skipped = 0;
	for (const raw of text.split("\n")) {
		if (raw.trim() === "") continue;
		const tab = raw.indexOf("\t");
		const at = tab < 0 ? undefined : parseTime(raw.slice(0, tab));
		if (at === undefined) {
			skipped++;
			continue;
		}
		const note = cleanTitle(raw.slice(tab + 1));
		events.push({ at, cwd: nfc(repo), source: "git", prompt: false, ...(note === undefined ? {} : { note }) });
	}
	return { events, skipped };
}

// Longest folder wins; a folder matches whole path segments only.
export function projectFor(cwd: string, map: ProjectMap): ProjectEntry | undefined {
	cwd = nfc(cwd);
	let best: ProjectEntry | undefined;
	let bestLength = -1;
	for (const entry of map.projects) {
		for (const folder of entry.folders) {
			if ((cwd === folder || cwd.startsWith(`${folder}/`)) && folder.length > bestLength) {
				best = entry;
				bestLength = folder.length;
			}
		}
	}
	return best;
}

export function windows(times: number[], idleMs = IDLE_MS): [number, number][] {
	const sorted = [...times].sort((a, b) => a - b);
	const out: [number, number][] = [];
	for (const t of sorted) {
		const last = out[out.length - 1];
		if (last && t - last[1] <= idleMs) last[1] = t;
		else out.push([t, t]);
	}
	return out;
}

export function roundMinutes(minutes: number, step = ROUND_MIN): number {
	// The 1e-6 guard keeps a share such as 45.000000001 from tipping across a half step.
	return Math.floor(Math.round(minutes * 1e6) / 1e6 / step + 0.5) * step;
}

function dayKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function midnightAfter(ms: number): number {
	const d = new Date(ms);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

interface Point {
	at: number;
	party: number;
	delta: 1 | -1;
}

// Used for meeting rows only: where meetings of several projects overlap, the stretch is split equally.
function share(parties: Map<number, [number, number][]>): Map<string, number> {
	const points: Point[] = [];
	for (const [party, spans] of parties) {
		for (const [start, end] of spans) {
			if (end > start) points.push({ at: start, party, delta: 1 }, { at: end, party, delta: -1 });
		}
	}
	points.sort((a, b) => a.at - b.at);
	const raw = new Map<string, number>();
	const active = new Set<number>();
	const add = (party: number, day: string, ms: number) => {
		const key = `${party}|${day}`;
		raw.set(key, (raw.get(key) ?? 0) + ms);
	};
	let i = 0;
	let cursor = points.length > 0 ? points[0].at : 0;
	while (i < points.length) {
		const now = points[i].at;
		// Split the stretch [cursor, now) at local midnights so each part belongs to one date.
		while (active.size > 0 && cursor < now) {
			const end = Math.min(now, midnightAfter(cursor));
			const each = (end - cursor) / active.size;
			const day = dayKey(cursor);
			for (const party of active) add(party, day, each);
			cursor = end;
		}
		cursor = now;
		while (i < points.length && points[i].at === now) {
			const p = points[i++];
			if (p.delta === 1) active.add(p.party);
			else active.delete(p.party);
		}
	}
	return raw;
}

// Longest stretch, per window, between a typed prompt and the next one (or the window's end).
function agentOnly(events: ActivityEvent[]): Map<string, number> {
	const longest = new Map<string, number>();
	const sorted = [...events].sort((a, b) => a.at - b.at);
	let start = 0;
	let prev = 0;
	let open = false;
	const close = () => {
		if (!open) return;
		const length = prev - start;
		const day = dayKey(start);
		if (length >= AGENT_ONLY_MS && length > (longest.get(day) ?? 0)) longest.set(day, length);
	};
	for (const e of sorted) {
		if (open && e.at - prev > IDLE_MS) {
			close();
			open = false;
		}
		if (!open) {
			start = e.at;
			open = true;
		} else if (e.prompt) {
			close();
			start = e.at;
		}
		prev = e.at;
	}
	close();
	return longest;
}

const TICKET_KEY = /\b[A-Z][A-Z0-9]*-\d+\b/g;

// Word boundaries, so "xSHOP-5" and "SHOP-41a" are not keys. A false positive such as "UTF-8" is still returned:
// the estimates file answers it with null instead of the script guessing.
export function ticketKeys(text: string): string[] {
	return [...new Set(text.match(TICKET_KEY) ?? [])];
}

/**
 * Ticket keys per local day for one project, from session-log titles only: git
 * subjects and every other log text stay out, so a lookup never exposes a conversation.
 */
export function ticketsByDay(events: ActivityEvent[], project: ProjectEntry, map: ProjectMap, from: string, to: string): [string, string[]][] {
	const days = new Map<string, Set<string>>();
	for (const e of events) {
		if (e.source === "git" || e.note === undefined) continue;
		if (projectFor(e.cwd, map) !== project) continue;
		const day = dayKey(e.at);
		if (day < from || day > to) continue;
		const keys = ticketKeys(e.note);
		if (keys.length === 0) continue;
		const set = days.get(day) ?? new Set<string>();
		for (const key of keys) set.add(key);
		days.set(day, set);
	}
	const byNumber = (a: string, b: string) => {
		const [pa, na] = [a.slice(0, a.lastIndexOf("-")), Number(a.slice(a.lastIndexOf("-") + 1))];
		const [pb, nb] = [b.slice(0, b.lastIndexOf("-")), Number(b.slice(b.lastIndexOf("-") + 1))];
		return pa === pb ? na - nb : pa.localeCompare(pb);
	};
	return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, keys]) => [day, [...keys].sort(byNumber)]);
}

function ticketItems(events: ActivityEvent[]): { key: string; events: number }[] {
	const counts = new Map<string, number>();
	for (const e of [...events].sort((a, b) => a.at - b.at)) {
		const keys = e.note === undefined ? [] : ticketKeys(e.note);
		for (const key of keys.length > 0 ? keys : [""]) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts].map(([key, n]) => ({ key, events: n }));
}

function describe(events: ActivityEvent[]): string {
	return joinTitles([...events].sort((a, b) => a.at - b.at).flatMap((e) => (e.note === undefined ? [] : [e.note])));
}

function joinTitles(all: string[]): string {
	const titles = [...new Set(all)];
	let text = "";
	for (const title of titles) {
		const next = text === "" ? title : `${text}, ${title}`;
		if (next.length > DESCRIPTION_MAX) {
			if (text === "") text = title.slice(0, DESCRIPTION_MAX).trimEnd();
			break;
		}
		text = next;
	}
	return text;
}

const WORD_CHAR = "[\\p{L}\\p{N}_]";

// Whole words only, so a keyword such as "GE" never matches "Change". A title matching two projects is unassigned.
export function meetingProject(title: string, map: ProjectMap): ProjectEntry | undefined {
	const rule = meetingRule(title, map);
	if (rule) return rule.project === undefined ? undefined : map.projects.find((p) => p.project === rule.project);
	title = nfc(title);
	const matches = (keyword: string) => {
		const escaped = nfc(keyword).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`, "iu").test(title);
	};
	const hits = map.projects.filter((entry) => entry.keywords.some(matches));
	return hits.length === 1 ? hits[0] : undefined;
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MEETING_KEYS = new Set(["date", "start", "end", "title"]);

function localDate(value: unknown, label: string): [number, number, number] {
	const parts = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-").map(Number) : undefined;
	if (parts) {
		const real = new Date(parts[0], parts[1] - 1, parts[2]);
		if (real.getMonth() === parts[1] - 1 && real.getDate() === parts[2]) return [parts[0], parts[1], parts[2]];
	}
	throw new Error(`${label}: date must be a date like 2026-11-03`);
}

function localMs([y, mo, d]: [number, number, number], clock: unknown, label: string): number {
	const m = typeof clock === "string" ? CLOCK.exec(clock) : null;
	if (!m) throw new Error(`${label} must be a time like 09:30`);
	return new Date(y, mo - 1, d, Number(m[1]), Number(m[2])).getTime();
}

export function parseMeetings(text: string): Meeting[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error("not valid JSON");
	}
	if (!Array.isArray(data)) throw new Error("must be a JSON list of meetings");
	return data.map((raw: unknown, i): Meeting => {
		const label = `meeting ${i + 1}`;
		if (!isObject(raw)) throw new Error(`${label} must be an object`);
		const unknown = Object.keys(raw).filter((k) => !MEETING_KEYS.has(k));
		if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
		const day = localDate(raw.date, label);
		if (!isText(raw.title)) throw new Error(`${label}: title must be text`);
		const start = localMs(day, raw.start, `${label}: start`);
		const end = localMs(day, raw.end, `${label}: end`);
		if (end <= start) throw new Error(`${label}: end must be after start`);
		return { date: raw.date as string, start, end, title: raw.title.replace(/\s+/g, " ").trim() };
	});
}

type Span = [number, number];

function union(spans: Span[]): Span[] {
	const out: Span[] = [];
	for (const [s, e] of [...spans].sort((x, y) => x[0] - y[0])) {
		const last = out[out.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else out.push([s, e]);
	}
	return out;
}

const overlap = (spans: Span[], a: number, b: number) => spans.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, b) - Math.max(s, a)), 0);

function cutOut(spans: Span[], a: number, b: number): Span[] {
	const out: Span[] = [];
	for (const [s, e] of spans) {
		if (e <= a || s >= b) out.push([s, e]);
		else {
			if (s < a) out.push([s, a]);
			if (e > b) out.push([b, e]);
		}
	}
	return out.filter(([s, e]) => e > s);
}

// Work windows of one project: everything it logged merged, plus each primary session on its own.
interface ProjectSpans {
	merged: Span[];
	sessions: Span[][];
}

const unionOfSessions = (p: ProjectSpans) => union(p.sessions.flat());

// A meeting beats log time: it is cut from the merged windows and every session's windows before measuring.
// Minutes removed = what the project no longer books: merged + sessions - union of sessions.
function cutMeetings(spans: Map<number, ProjectSpans>, meetings: Meeting[], map: ProjectMap): MeetingCut[] {
	const cuts: MeetingCut[] = [];
	for (const m of meetings) {
		for (const [party, p] of spans) {
			const sessions = p.sessions.reduce((sum, list) => sum + overlap(list, m.start, m.end), 0);
			const removed = (overlap(p.merged, m.start, m.end) + sessions - overlap(unionOfSessions(p), m.start, m.end)) / 60_000;
			if (removed > 0) cuts.push({ date: m.date, title: m.title, entry: map.projects[party], minutes: removed });
			p.merged = cutOut(p.merged, m.start, m.end);
			p.sessions = p.sessions.map((list) => cutOut(list, m.start, m.end));
		}
	}
	return cuts;
}

// Milliseconds of the spans per local date, split at midnight; added to `into` with the given sign.
function perDay(spans: Span[], sign: 1 | -1, into: Map<string, number>): void {
	for (const [start, end] of spans) {
		for (let cursor = start; cursor < end; ) {
			const stop = Math.min(end, midnightAfter(cursor));
			const day = dayKey(cursor);
			into.set(day, (into.get(day) ?? 0) + sign * (stop - cursor));
			cursor = stop;
		}
	}
}

// Merged windows + parallel extra, where extra = sum of the session windows - their union.
function workMs(p: ProjectSpans): Map<string, number> {
	const out = new Map<string, number>();
	perDay(p.merged, 1, out);
	for (const list of p.sessions) perDay(list, 1, out);
	perDay(unionOfSessions(p), -1, out);
	return out;
}

// An event already seen in an earlier primary session (a resumed or copied log) is a helper: it counts once.
function sessionWindows(events: ActivityEvent[]): Span[][] {
	const owner = new Map<string, string>();
	const bySession = new Map<string, number[]>();
	for (const e of events) {
		if (e.session === undefined) continue;
		const key = `${e.source}|${e.at}`;
		const first = owner.get(key) ?? e.session;
		owner.set(key, first);
		if (first !== e.session) continue;
		const list = bySession.get(e.session);
		if (list) list.push(e.at);
		else bySession.set(e.session, [e.at]);
	}
	return [...bySession.values()].map((times) => windows(times));
}

function meetingRows(meetings: Meeting[], map: ProjectMap, unassigned: Meeting[]): DayRow[] {
	const groups = new Map<string, { entry: ProjectEntry; date: string; list: Meeting[] }>();
	for (const m of meetings) {
		const entry = meetingProject(m.title, map);
		if (!entry) {
			unassigned.push(m);
			continue;
		}
		const key = `${map.projects.indexOf(entry)}|${m.date}`;
		const group = groups.get(key);
		if (group) group.list.push(m);
		else groups.set(key, { entry, date: m.date, list: [m] });
	}
	// Overlapping meetings of one project count once; meetings of different projects share their overlap,
	// so no wall-clock minute is booked twice.
	const parties = new Map<number, Span[]>();
	const partyOf = new Map<string, number>();
	[...groups.keys()].forEach((key, party) => {
		partyOf.set(key, party);
		parties.set(party, union(groups.get(key)!.list.map((m): Span => [m.start, m.end])));
	});
	const raw = share(parties);
	return [...groups.entries()].map(([key, { entry, date, list }]): DayRow => {
		const rawMinutes = (raw.get(`${partyOf.get(key)}|${date}`) ?? 0) / 60_000;
		return {
			date,
			entry,
			rawMinutes,
			bookedMinutes: roundMinutes(rawMinutes),
			description: joinTitles(list.map((m) => m.title)),
			agentOnlyMinutes: 0,
			kind: "meeting",
			task: entry.meetingTask ?? entry.task,
		};
	});
}

export function buildDays(input: BuildInput): DayReport {
	const { map, from, to } = input;
	const inRange = (day: string) => day >= from && day <= to;
	const byParty = new Map<number, ActivityEvent[]>();
	const folderEvents = new Map<string, ActivityEvent[]>();
	for (const e of input.events) {
		const entry = projectFor(e.cwd, map);
		if (entry) {
			const party = map.projects.indexOf(entry);
			const list = byParty.get(party);
			if (list) list.push(e);
			else byParty.set(party, [e]);
		} else if (inRange(dayKey(e.at))) {
			const f = folderEvents.get(e.cwd);
			if (f) f.push(e);
			else folderEvents.set(e.cwd, [e]);
		}
	}

	const spans = new Map<number, ProjectSpans>();
	for (const [party, events] of byParty) spans.set(party, { merged: windows(events.map((e) => e.at)), sessions: sessionWindows(events) });
	// A skipped meeting is ignored whole: it books nothing, is not reported, and takes no log time away.
	const meetings = (input.meetings ?? []).filter((m) => inRange(m.date) && !meetingSkipped(m.title, map)).sort((a, b) => a.start - b.start);
	const cuts = cutMeetings(spans, meetings, map);

	const rows: DayRow[] = [];
	const dropped: DayRow[] = [];
	for (const [party, events] of byParty) {
		const flags = agentOnly(events);
		const work = workMs(spans.get(party)!);
		for (const day of [...work.keys()].filter(inRange)) {
			const rawMinutes = (work.get(day) ?? 0) / 60_000;
			const dayEvents = events.filter((e) => dayKey(e.at) === day);
			const row: DayRow = {
				date: day,
				entry: map.projects[party],
				rawMinutes,
				bookedMinutes: roundMinutes(rawMinutes),
				description: describe(dayEvents),
				agentOnlyMinutes: (flags.get(day) ?? 0) / 60_000,
				kind: "work",
				task: map.projects[party].task,
				items: ticketItems(dayEvents),
			};
			if (row.bookedMinutes > 0) rows.push(row);
			else if (rawMinutes > 0) dropped.push(row);
		}
	}
	const unassigned: Meeting[] = [];
	for (const row of meetingRows(meetings, map, unassigned)) {
		if (row.bookedMinutes > 0) rows.push(row);
		else if (row.rawMinutes > 0) dropped.push(row);
	}
	const order = (a: DayRow, b: DayRow) =>
		a.date.localeCompare(b.date) || a.entry.project.localeCompare(b.entry.project) || a.kind.localeCompare(b.kind);
	rows.sort(order);
	dropped.sort(order);

	const unmapped = [...folderEvents].map(([cwd, events]): UnmappedFolder => {
		const minutes = windows(events.map((e) => e.at)).reduce((sum, [a, b]) => sum + (b - a), 0) / 60_000;
		return { cwd, events: events.length, minutes };
	});
	unmapped.sort((a, b) => b.minutes - a.minutes || a.cwd.localeCompare(b.cwd));
	return { rows, dropped, unmapped, cuts, unassigned };
}

// What JIRA says one ticket is worth. seconds null = JIRA has no estimate; the reason keeps that answer visible.
export interface TicketEstimate {
	ticket: string;
	seconds: number | null;
	reason?: string;
}

const ESTIMATE_KEYS = new Set(["ticket", "seconds", "reason"]);
const TICKET_ONLY = /^[A-Z][A-Z0-9]*-\d+$/;

// Strict on purpose: a typo in a legal value must stop the run, not book something else.
export function parseEstimates(text: string): TicketEstimate[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error("not valid JSON");
	}
	if (!Array.isArray(data)) throw new Error("must be a JSON list of estimates");
	const seen = new Set<string>();
	return data.map((raw: unknown, i): TicketEstimate => {
		const label = `estimate ${i + 1}`;
		if (!isObject(raw)) throw new Error(`${label} must be an object`);
		const unknown = Object.keys(raw).filter((k) => !ESTIMATE_KEYS.has(k));
		if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
		const { ticket, seconds, reason } = raw;
		if (typeof ticket !== "string" || !TICKET_ONLY.test(ticket)) throw new Error(`${label}: ticket must look like SHOP-411`);
		if (seen.has(ticket)) throw new Error(`${label}: ticket ${ticket} appears twice`);
		seen.add(ticket);
		if (seconds === null) {
			if (!isText(reason)) throw new Error(`${label}: reason is required when seconds is null`);
			return { ticket, seconds: null, reason: reason.trim() };
		}
		if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) {
			throw new Error(`${label}: seconds must be a whole number above 0, or null with a reason`);
		}
		if (reason !== undefined) throw new Error(`${label}: reason is only allowed when seconds is null`);
		return { ticket, seconds };
	});
}

export interface EstimateShare {
	ticket: string;
	minutes: number;
	estimateMinutes: number;
	// Held days this run splits the ticket over.
	days: number;
}

export interface EstimateApplied {
	row: DayRow;
	// Log time the estimate replaced.
	measuredMinutes: number;
	over: boolean;
	shares: EstimateShare[];
}

export interface EstimateResult {
	rows: DayRow[];
	revived: DayRow[];
	applied: EstimateApplied[];
	noEstimate: { ticket: string; reason: string }[];
	previous: { ticket: string; seconds: number; dates: string[] }[];
	unused: TicketEstimate[];
	// Measured time of a day whose estimate shares were booked instead; listed for the user, never booked.
	unticketed: { row: DayRow; minutes: number }[];
}

const SHARE_STEP = 15;

// Keys go in front and are never cut; the title gives way to the cap.
function withKeys(description: string, keys: string[]): string {
	const fresh = keys.filter((k) => !description.startsWith(`${k}:`));
	if (fresh.length === 0) return description;
	const prefix = fresh.join(", ");
	const room = DESCRIPTION_MAX - prefix.length - 2;
	const body = room > 0 ? description.slice(0, room).trimEnd() : "";
	return body === "" ? prefix : `${prefix}: ${body}`;
}

// Rows are the work rows of an estimateRule project. A ticket's estimate is its whole booking: shared over the held
// days it appears on, so the total is exact however often it was worked. Days with an estimated ticket book the
// shares only; the rest of their measured time is listed, not booked, because one log event carries a title for
// every message and counting it again would bill the same work twice.
export function applyEstimates(rows: DayRow[], dropped: DayRow[], estimates: TicketEstimate[], earlierBooked: Map<string, string[]>): EstimateResult {
	const byTicket = new Map(estimates.map((e) => [e.ticket, e]));
	const keysOf = (r: DayRow) => (r.items ?? []).map((i) => i.key).filter((k) => k !== "");
	const missing = [...new Set([...rows, ...dropped].flatMap(keysOf))].filter((k) => !byTicket.has(k));
	if (missing.length > 0) throw new Error(`no estimate for ${missing.join(", ")}`);
	const estimated = (key: string) => byTicket.get(key)?.seconds != null;
	const minutesOf = (key: string) => Math.round((byTicket.get(key)?.seconds ?? 0) / 60);

	// A dropped row that carries an estimated key comes back: its ticket must not end up unbilled.
	const revived = dropped.filter((r) => keysOf(r).some(estimated));
	const days = [...rows, ...revived].sort((a, b) => a.date.localeCompare(b.date));

	// A ticket with an earlier own entry is billed already: its days stay in the set but receive no share.
	const owed = new Map<string, number[]>();
	days.forEach((row, i) => {
		for (const key of keysOf(row)) {
			if (!estimated(key) || earlierBooked.has(key)) continue;
			owed.set(key, [...(owed.get(key) ?? []), i]);
		}
	});
	const given = new Map<string, number>();
	for (const [ticket, at] of owed) {
		const total = minutesOf(ticket);
		// A share that divides evenly stays exact; otherwise 15-minute shares and the last day takes what is left.
		const each = total % at.length === 0 ? total / at.length : Math.ceil(total / at.length / SHARE_STEP) * SHARE_STEP;
		let left = total;
		at.forEach((rowIndex, n) => {
			const minutes = n === at.length - 1 ? left : Math.min(each, left);
			given.set(`${rowIndex}|${ticket}`, minutes);
			left -= minutes;
		});
	}

	const out: DayRow[] = [];
	const applied: EstimateApplied[] = [];
	const unticketed: { row: DayRow; minutes: number }[] = [];
	days.forEach((row, i) => {
		const items = row.items ?? [];
		if (!items.some((it) => it.key !== "" && estimated(it.key))) {
			out.push(row);
			return;
		}
		const shares = items.flatMap((it): EstimateShare[] =>
			owed.get(it.key)?.includes(i) ? [{ ticket: it.key, minutes: given.get(`${i}|${it.key}`) ?? 0, estimateMinutes: minutesOf(it.key), days: owed.get(it.key)!.length }] : [],
		);
		const total = items.reduce((sum, it) => sum + it.events, 0);
		const loose = items.filter((it) => it.key === "" || !estimated(it.key)).reduce((sum, it) => sum + it.events, 0);
		const looseMinutes = total > 0 ? (row.rawMinutes * loose) / total : 0;
		if (Math.round(looseMinutes) > 0) unticketed.push({ row, minutes: looseMinutes });
		const booked = shares.reduce((sum, s) => sum + s.minutes, 0);
		if (booked === 0) return;
		const next: DayRow = { ...row, bookedMinutes: booked, description: withKeys(row.description, shares.filter((s) => s.minutes > 0).map((s) => s.ticket)) };
		const measuredMinutes = Math.round(row.rawMinutes);
		out.push(next);
		applied.push({ row: next, measuredMinutes, over: booked > measuredMinutes, shares });
	});

	const held = new Set(rows.flatMap(keysOf));
	const seen = new Set([...held, ...dropped.flatMap(keysOf)]);
	const inDays = new Set(days.flatMap(keysOf));
	return {
		rows: out,
		revived,
		applied,
		noEstimate: estimates.flatMap((e) => (e.seconds === null && held.has(e.ticket) ? [{ ticket: e.ticket, reason: e.reason ?? "" }] : [])),
		previous: estimates.flatMap((e) =>
			e.seconds !== null && inDays.has(e.ticket) && earlierBooked.has(e.ticket)
				? [{ ticket: e.ticket, seconds: e.seconds, dates: [...earlierBooked.get(e.ticket)!].sort() }]
				: [],
		),
		unused: estimates.filter((e) => !seen.has(e.ticket)),
		unticketed,
	};
}
