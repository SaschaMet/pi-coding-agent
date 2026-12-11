import { execFileSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { hasEntry, repoFromRemote } from "./changelog-line.ts";

// Read-only companion to changelog-line.ts: it lists merged pull requests that
// have no changelog line. It imports the line format from changelog-line.ts and
// never writes the changelog.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Upper bound for one gh listing; a result this large is refused rather than trusted. */
const GH_LIST_LIMIT = 1000;

export interface MergedPr {
    number: number;
    mergedAt: string | null;
}

export function missingEntries(changelog: string, prs: MergedPr[], since: string): number[] {
    return prs
        .filter(
            (pr) =>
                pr.mergedAt !== null &&
                pr.mergedAt.slice(0, 10) >= since &&
                !hasEntry(changelog, pr.number),
        )
        .map((pr) => pr.number)
        .sort((a, b) => a - b);
}

interface CheckArgs {
    since: string;
    input?: string;
    file: string;
}

function parseArgs(argv: string[]): CheckArgs {
    const args = argv.slice(2);
    let since: string | undefined;
    let input: string | undefined;
    let file = "CHANGELOG.md";
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--since") {
            since = args[i + 1];
            i++;
        } else if (arg === "--input") {
            input = args[i + 1];
            i++;
        } else if (arg === "--file") {
            file = args[i + 1];
            i++;
        } else if (arg.startsWith("--since=")) {
            since = arg.slice("--since=".length);
        } else if (arg.startsWith("--input=")) {
            input = arg.slice("--input=".length);
        } else if (arg.startsWith("--file=")) {
            file = arg.slice("--file=".length);
        } else if (arg.startsWith("--")) {
            throw new Error(`Unknown option "${arg}".`);
        } else {
            throw new Error(`Unexpected argument "${arg}".`);
        }
    }
    if (since === undefined || !DATE_RE.test(since)) {
        throw new Error(
            "Usage: changelog:check -- --since YYYY-MM-DD [--input prs.json] [--file CHANGELOG.md]",
        );
    }
    return { since, input, file };
}

function readPrs(parsed: CheckArgs): MergedPr[] {
    if (parsed.input !== undefined) {
        // --input is a JSON array; it makes no gh call (used by the tests).
        const raw = JSON.parse(fs.readFileSync(parsed.input, "utf8")) as unknown;
        if (!Array.isArray(raw)) {
            throw new Error("--input must be a JSON array of { number, mergedAt }.");
        }
        return raw as MergedPr[];
    }
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 10_000,
    }).trim();
    const repo = repoFromRemote(remote);
    const raw = JSON.parse(
        execFileSync(
            "gh",
            [
                "pr", "list", "-R", repo, "--state", "merged",
                "--search", `merged:>=${parsed.since}`,
                "--limit", String(GH_LIST_LIMIT), "--json", "number,mergedAt",
            ],
            { encoding: "utf8", timeout: 60_000 },
        ),
    ) as unknown;
    if (!Array.isArray(raw)) {
        throw new Error("gh returned no pull-request array.");
    }
    // A full page may be cut short, and an unchecked pull request must not read as ok.
    if (raw.length >= GH_LIST_LIMIT) {
        throw new Error(`gh returned ${raw.length} pull requests, the list limit; narrow --since.`);
    }
    return raw as MergedPr[];
}

function main(argv: string[]): void {
    let parsed: CheckArgs;
    let prs: MergedPr[];
    let changelog: string;
    try {
        parsed = parseArgs(argv);
        prs = readPrs(parsed);
        changelog = fs.readFileSync(parsed.file, "utf8");
    } catch (error: unknown) {
        // A usage or read error is not a verdict on the changelog: exit 2, never 0 or 1.
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
        return;
    }

    const checked = prs.filter((pr) => pr.mergedAt !== null && pr.mergedAt.slice(0, 10) >= parsed.since);
    const missing = missingEntries(changelog, prs, parsed.since);
    if (missing.length === 0) {
        console.log(`ok: ${checked.length} merged pull requests since ${parsed.since} have a line`);
        return;
    }
    console.log(`missing: ${missing.map((n) => `#${n}`).join(" ")}`);
    process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv);
}