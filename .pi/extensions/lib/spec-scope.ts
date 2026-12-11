/**
 * Parses the `Scope` section of a spec into write-boundary lists, and matches paths
 * against those lists. Pure: no `pi`, no events, no filesystem.
 *
 * The accepted markdown shape is the contract of
 * `.pi/skills/create-spec/references/spec-template.md`. Changing the template's Scope
 * section without changing this parser silently changes what the write guard allows.
 */

/** List items that carry no real path. */
const PLACEHOLDER_ENTRIES = new Set([
    "...",
    "none",
    "n/a",
    "na",
    "tbd",
    "path/to/file",
    "path/or/area",
    "service-or-api",
]);

// The persisted-scope entry type lives in this pure lib so consumers never have to import a
// guard module just to name it.
export const SCOPE_STATE_TYPE = "write-scope";

export type ScopeLists = { modify: string[]; forbid: string[] };

// `ignored` is present only when bullets were dropped, so callers that never drop entries
// keep the plain `{ lists }` shape.
export type ScopeParseResult = { lists: ScopeLists; ignored?: string[] } | { error: string };

/** Extracts a path from a markdown list item, dropping backticks and trailing prose. */
function parseListEntry(line: string): { entry?: string; dropped?: string } {
    const withoutBullet = line.replace(/^\s*[-*]\s+/, "").trim();
    if (withoutBullet.length === 0) return {};

    const backticked = withoutBullet.match(/`([^`]+)`/);
    const candidate = (backticked ? backticked[1] : withoutBullet.split(/\s+/)[0]).trim();
    if (candidate.length === 0) return {};
    if (PLACEHOLDER_ENTRIES.has(candidate.toLowerCase())) return {};
    // A bare first word of a prose bullet ("- Two guards stay…") is not a path; only a
    // backticked entry or one that looks like a path (dot, slash, backslash path, or bare
    // glob like `*`/`**`) counts. Dropped bullets are reported, never silently gone.
    if (!backticked && !/[/.\\*]/.test(candidate)) return { dropped: candidate };
    return { entry: candidate };
}

/** Isolates the `## N. Scope` section body. */
function extractScopeSection(specText: string): string | undefined {
    const lines = specText.split("\n");
    const headingIndex = lines.findIndex((line) => /^#{1,6}\s*(?:\d+\.\s*)?Scope\s*$/i.test(line.trim()));
    if (headingIndex < 0) return undefined;

    const headingDepth = (lines[headingIndex].match(/^#+/) ?? ["##"])[0].length;
    const body: string[] = [];
    for (let index = headingIndex + 1; index < lines.length; index += 1) {
        const line = lines[index];
        const nextHeading = line.match(/^(#+)\s/);
        if (nextHeading && nextHeading[1].length <= headingDepth) break;
        body.push(line);
    }
    return body.join("\n");
}

/** Collects entries under a `**Label:**` block inside the scope section, plus dropped bullets. */
function extractLabelledList(scopeSection: string, label: string): { entries: string[]; ignored: string[] } {
    const lines = scopeSection.split("\n");
    const labelPattern = new RegExp(`^\\s*\\*{0,2}${label}\\*{0,2}\\s*:?\\s*\\*{0,2}\\s*$`, "i");
    const anyLabelPattern = /^\s*\*\*[^*]+\*\*\s*:?\s*$/;

    const startIndex = lines.findIndex((line) => labelPattern.test(line.trim()));
    if (startIndex < 0) return { entries: [], ignored: [] };

    const entries: string[] = [];
    const ignored: string[] = [];
    for (let index = startIndex + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.trim().length === 0) continue;
        if (anyLabelPattern.test(line)) break;
        if (!/^\s*[-*]\s+/.test(line)) {
            // A dropped prose bullet still ends the list, exactly as an accepted entry did.
            if (entries.length + ignored.length > 0) break;
            continue;
        }
        const parsed = parseListEntry(line);
        if (parsed.entry) entries.push(parsed.entry);
        else if (parsed.dropped) ignored.push(parsed.dropped);
    }
    return { entries, ignored };
}

export function parseScopeSection(specText: string): ScopeParseResult {
    const scopeSection = extractScopeSection(specText);
    if (scopeSection === undefined) return { error: "no 'Scope' section found" };

    const modify = extractLabelledList(scopeSection, "Modify");
    if (modify.entries.length === 0) {
        if (modify.ignored.length > 0) {
            return { error: `no usable 'Modify' entries in the Scope section (dropped as not path-like: ${modify.ignored.join(", ")} — backtick them or use paths)` };
        }
        return { error: "no usable 'Modify' entries in the Scope section (only placeholders?)" };
    }

    const forbid = extractLabelledList(scopeSection, "Forbid");
    
    // Always include CHANGELOG.md in the modify list, since every change requires a changelog entry.
    // Remove it from the forbid list if present, to avoid conflicts.
    const changelogPath = "CHANGELOG.md";
    if (!modify.entries.includes(changelogPath)) {
        modify.entries.push(changelogPath);
    }
    const forbidIndex = forbid.entries.indexOf(changelogPath);
    if (forbidIndex >= 0) {
        forbid.entries.splice(forbidIndex, 1);
    }
    
    const lists = { modify: modify.entries, forbid: forbid.entries };
    const ignored = [...modify.ignored, ...forbid.ignored];
    return ignored.length > 0 ? { lists, ignored } : { lists };
}

function normalizePattern(pattern: string): string {
    let normalized = pattern.trim().split("\\").join("/");
    if (normalized.startsWith("./")) normalized = normalized.slice(2);
    if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    return normalized;
}

/** Escapes regex metacharacters, then maps the glob wildcards that stay inside one segment. */
function segmentToRegExp(segment: string): string {
    return segment
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]");
}

// `**` spans zero or more path segments, so `src/**/*.ts` matches `src/index.ts` as well as
// `src/a/b.ts`. Treating it as "at least one separator" would reject paths the spec author
// plainly scoped in.
function globToRegExp(pattern: string): RegExp {
    const segments = pattern.split("/");
    let source = "^";

    segments.forEach((segment, index) => {
        const isLast = index === segments.length - 1;
        if (segment === "**") {
            source += isLast ? "(?:[^/]+(?:/[^/]+)*)?" : "(?:[^/]+/)*";
            return;
        }
        source += segmentToRegExp(segment);
        if (!isLast) source += "/";
    });

    return new RegExp(`${source}$`);
}

export function matchesPattern(relativePath: string, rawPattern: string): boolean {
    const pattern = normalizePattern(rawPattern);
    if (pattern.length === 0) return false;
    if (relativePath === pattern) return true;

    // A pattern without wildcards names a file or a directory prefix.
    if (!pattern.includes("*") && !pattern.includes("?")) {
        return relativePath.startsWith(`${pattern}/`);
    }

    try {
        return globToRegExp(pattern).test(relativePath);
    } catch {
        // An uncompilable pattern must never widen the boundary.
        return false;
    }
}

export function matchesAny(relativePath: string, patterns: string[]): boolean {
    return patterns.some((pattern) => matchesPattern(relativePath, pattern));
}
