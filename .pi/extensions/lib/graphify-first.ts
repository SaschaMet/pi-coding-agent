import fs from "node:fs";
import path from "node:path";

/**
 * The pure matchers and probes behind the graphify-first guard: which bash
 * commands count as a search, which count as real graphify usage, and whether
 * a built graph exists.
 */

/** A bash command that runs a text or file search, standalone word (`git grep` included). */
const TEXT_SEARCH = /\b(?:grep|rg|ag|ack|find)\b/;

/** A graphify subcommand that reads the built graph. */
const GRAPHIFY_SUBCOMMAND = /\bgraphify\s+(?:query|path|explain|add)\b/;

/**
 * A graphify run that rebuilds the graph. Version and help probes must not lift
 * the guard, so the flag has to end the word: `--update-config` is not `--update`.
 */
const GRAPHIFY_UPDATE = /\bgraphify\b[^\n]*--update(?![\w-])/;

/** True when the command contains a search tool as a standalone word. */
export function isTextSearchCommand(command: string): boolean {
    return TEXT_SEARCH.test(command);
}

/** True for real graphify usage; false for version/help probes and `which graphify`. */
export function isGraphifyUse(command: string): boolean {
    return GRAPHIFY_SUBCOMMAND.test(command) || GRAPHIFY_UPDATE.test(command);
}

/** True when the command carries the declared-skip bypass marker. */
export function hasBypassMarker(command: string): boolean {
    return command.includes("# no-graphify");
}

/** True when the working directory holds a built graphify graph. */
export function graphExists(cwd: string): boolean {
    return fs.existsSync(path.join(cwd, "graphify-out", "graph.json"));
}
