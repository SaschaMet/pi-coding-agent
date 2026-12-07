// What gh-guard lets through. gh runs with the owner's token, so the rules are an allow-list:
// - reads on any repo, but repo-scoped commands must name it with -R (no guessing from the folder);
// - merges and approvals are always refused: a PR merge must meet the mandate or the human
//   (the reason names run_outside_sandbox);
// - writes only for PRs, issues, CI reruns, workflow runs and release notes, only on repos in the
//   write allowlist, never with a URL as the target;
// - file input only from stdin ("-"), so gh can never be told to read and upload its own token file;
// - per-subcommand flag tables: an unknown flag or subcommand refuses.
// Pure functions only.
import { normalizeRepo, type WriteAllowlist } from "./git-write-allowlist.ts";

// Defined here, not in extensions/: the gh tool sandbox reads only the agent's bin/ and security/.
export const isApproveFlag = (arg: string): boolean => arg === "--approve" || arg === "-a" || arg.startsWith("--approve=");

/** `repo`: the owner/repo the call targets, when known; gh-guard picks that owner's gh account. */
export type GhDecision = { allow: true; argv: string[]; kind: "read" | "write"; repo?: string } | { allow: false; reason: string };

/** owner/repo from a REST endpoint (`repos/o/r/...`, also as an https://api.github.com/ URL). */
// A path GitHub might resolve to another repo than its first two segments: `..`, encodings, empty parts, templates.
const UNCLEAR_PATH = /[{}%]|\/\/|(^|\/)\.\.?(\/|$)/;

function repoOfEndpoint(endpoint: string): string | undefined {
	const pathPart = endpoint.replace(/^https:\/\/api\.github\.com\//i, "").replace(/^\//, "").split("?")[0];
	const match = /^repos\/([^/]+)\/([^/]+)(\/|$)/.exec(pathPart);
	return match ? normalizeRepo(`${match[1]}/${match[2]}`) : undefined;
}

type Kind = "read" | "write";
// Flag spec words: `long`, `long:s` (short form), then a suffix: none = switch, `=` = takes a value,
// `@` = file path that must be "-" (stdin), `~` = key=value field where `key=@file` would read a file.
interface CmdSpec {
	kind: Kind;
	repo: "flag" | "positional" | "none";
	flags: string;
	pos: [number, number];
}

const C = "jq:q= json= template:t=";
const BODY = "body:b= body-file:F@";
const cmd = (kind: Kind, repo: CmdSpec["repo"], flags: string, pos: [number, number]): CmdSpec => ({ kind, repo, flags: `${flags} help`, pos });

const COMMANDS: Record<string, CmdSpec> = {
	"pr list": cmd("read", "flag", `app= assignee:a= author:A= base:B= draft:d head:H= label:l= limit:L= search:S= state:s= ${C}`, [0, 0]),
	"pr view": cmd("read", "flag", `comments:c ${C}`, [0, 1]),
	"pr diff": cmd("read", "flag", "allow-escape-sequences color= exclude:e= name-only patch", [0, 1]),
	"pr checks": cmd("read", "flag", `fail-fast interval:i= required watch ${C}`, [0, 1]),
	"pr status": cmd("read", "flag", `conflict-status:c ${C}`, [0, 0]),
	"issue list": cmd("read", "flag", `app= assignee:a= author:A= label:l= limit:L= mention= milestone:m= search:S= state:s= type= ${C}`, [0, 0]),
	"issue view": cmd("read", "flag", `comments:c ${C}`, [1, 1]),
	"issue status": cmd("read", "flag", C, [0, 0]),
	"run list": cmd("read", "flag", `all:a branch:b= commit:c= created= event:e= limit:L= status:s= user:u= workflow:w= ${C}`, [0, 0]),
	"run view": cmd("read", "flag", `attempt:a= exit-status job:j= log log-failed verbose:v ${C}`, [0, 1]),
	"run watch": cmd("read", "flag", "compact exit-status interval:i=", [0, 1]),
	"run download": cmd("read", "flag", "dir:D= name:n= pattern:p=", [0, 1]),
	"workflow list": cmd("read", "flag", `all:a limit:L= ${C}`, [0, 0]),
	"workflow view": cmd("read", "flag", "ref:r= yaml:y", [0, 1]),
	"release list": cmd("read", "flag", `exclude-drafts exclude-pre-releases limit:L= order:O= ${C}`, [0, 0]),
	"release view": cmd("read", "flag", C, [0, 1]),
	"release download": cmd("read", "flag", "allow-escape-sequences archive:A= clobber dir:D= output:O= pattern:p= skip-existing", [0, 1]),
	"label list": cmd("read", "flag", `limit:L= order= search:S= sort= ${C}`, [0, 0]),
	"repo view": cmd("read", "positional", `branch:b= ${C}`, [1, 1]),
	"repo list": cmd("read", "none", `archived fork language:l= limit:L= no-archived source topic= visibility= ${C}`, [0, 1]),
	"auth status": cmd("read", "none", "active:a hostname:h= no-refresh jq= json= template=", [0, 0]),
	status: cmd("read", "none", "exclude:e= org:o=", [0, 0]),

	"pr create": cmd("write", "flag", `assignee:a= base:B= ${BODY} draft:d dry-run fill:f fill-first fill-verbose head:H= label:l= milestone:m= no-maintainer-edit project:p= reviewer:r= title:t=`, [0, 0]),
	"pr edit": cmd("write", "flag", `add-assignee= add-label= add-project= add-reviewer= base:B= ${BODY} milestone:m= remove-assignee= remove-label= remove-milestone remove-project= remove-reviewer= title:t=`, [0, 1]),
	"pr comment": cmd("write", "flag", `${BODY} create-if-none delete-last edit-last yes`, [0, 1]),
	"pr review": cmd("write", "flag", `approve:a ${BODY} comment:c request-changes:r`, [0, 1]),
	"pr merge": cmd("write", "flag", `author-email:A= auto ${BODY} delete-branch:d disable-auto match-head-commit= merge:m rebase:r squash:s subject:t=`, [0, 1]),
	"pr close": cmd("write", "flag", "comment:c= delete-branch:d", [1, 1]),
	"pr reopen": cmd("write", "flag", "comment:c=", [1, 1]),
	"pr ready": cmd("write", "flag", "undo", [0, 1]),
	"pr update-branch": cmd("write", "flag", "rebase", [0, 1]),
	"issue create": cmd("write", "flag", `assignee:a= blocked-by= blocking= ${BODY} label:l= milestone:m= parent= project:p= template:T= title:t= type=`, [0, 0]),
	"issue edit": cmd(
		"write",
		"flag",
		`add-assignee= add-blocked-by= add-blocking= add-label= add-project= add-sub-issue= ${BODY} milestone:m= parent= remove-assignee= remove-blocked-by= remove-blocking= remove-label= remove-milestone remove-parent remove-project= remove-sub-issue= remove-type title:t= type=`,
		[1, 20],
	),
	"issue comment": cmd("write", "flag", `${BODY} create-if-none delete-last edit-last yes`, [1, 1]),
	"issue close": cmd("write", "flag", "comment:c= duplicate-of= reason:r=", [1, 1]),
	"issue reopen": cmd("write", "flag", "comment:c=", [1, 1]),
	"run rerun": cmd("write", "flag", "debug:d failed job:j=", [0, 1]),
	"run cancel": cmd("write", "flag", "force", [1, 1]),
	"workflow run": cmd("write", "flag", "field:F~ raw-field:f= json ref:r=", [1, 1]),
	"release create": cmd("write", "flag", "discussion-category= draft:d fail-on-no-commits generate-notes latest notes:n= notes-file:F@ notes-from-tag notes-start-tag= prerelease:p target= title:t= verify-tag", [1, 1]),
	"release edit": cmd("write", "flag", "discussion-category= draft latest notes:n= notes-file:F@ prerelease tag= target= title:t= verify-tag", [1, 1]),
};

const API_FLAGS = "allow-escape-sequences cache= field:F~ header:H= hostname= include:i input@ jq:q= method:X= paginate preview:p= raw-field:f= silent slurp template:t= help";
// Read-only, account-wide searches: any flag but --web (no browser in the sandbox).
const SEARCH = new Set(["issues", "prs", "repos", "code", "commits"]);

// Writes a named need may enable later, one table row and its tests each.
const NOT_ENABLED = new Set([
	"repo deploy-key", "repo edit", "repo sync", "secret", "variable", "cache", "ruleset",
	"issue transfer", "issue delete", "issue lock", "issue unlock", "issue pin", "issue unpin", "issue develop",
	"label create", "label edit", "label delete", "label clone",
	"release upload", "release delete", "release delete-asset", "run delete", "workflow enable", "workflow disable",
]);
const HINTS: Record<string, string> = {
	"repo clone": "gh repo clone is not allowed; use git clone git@github.com:<owner>/<repo>.git",
	"pr checkout": "gh pr checkout is not allowed; use git fetch origin pull/<n>/head:<branch> and git switch <branch>",
};

const URL_TARGET = /:\/\/|^(www\.)?github\.com\//i;

// A merge or review submission on a PR: the two REST forms of merging or approving.
const PR_MERGE_REVIEW_PATH = /^repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/(merge|reviews)(\/|$)/i;

interface Flag {
	long: string;
	short?: string;
	mode: "switch" | "value" | "stdin" | "field";
}

const SUFFIX_MODE: Record<string, Flag["mode"]> = { "=": "value", "@": "stdin", "~": "field" };

function parseSpec(spec: string): Flag[] {
	return spec
		.split(/\s+/)
		.filter(Boolean)
		.map((word) => {
			const mode = SUFFIX_MODE[word.at(-1) ?? ""] ?? "switch";
			const [long, short] = (mode === "switch" ? word : word.slice(0, -1)).split(":");
			return { long, short, mode };
		});
}

interface Parsed {
	values: Map<string, string[]>;
	positionals: string[];
}

function parseArgs(argv: readonly string[], flags: Flag[], where: string): Parsed | { error: string } {
	const values = new Map<string, string[]>();
	const positionals: string[] = [];
	const add = (f: Flag, v: string) => values.set(f.long, [...(values.get(f.long) ?? []), v]);
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			positionals.push(arg);
			continue;
		}
		let flag: Flag | undefined;
		let inline: string | undefined;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
			inline = eq === -1 ? undefined : arg.slice(eq + 1);
			flag = flags.find((f) => f.long === name);
		} else {
			flag = flags.find((f) => f.short === arg[1]);
			if (arg.length > 2) inline = arg.slice(2);
		}
		if (!flag) return { error: `flag ${arg.split("=")[0]} is not allowed for gh ${where}` };
		if (flag.mode === "switch") {
			if (inline !== undefined && !(arg.startsWith("--") && /^(true|false)$/.test(inline))) {
				return { error: `flag ${arg} is not allowed for gh ${where} (no combined short flags)` };
			}
			add(flag, inline ?? "true");
			continue;
		}
		const value = inline ?? argv[++i];
		if (value === undefined) return { error: `flag --${flag.long} needs a value` };
		if (flag.mode === "stdin" && value !== "-") return { error: `--${flag.long} reads a file; use - (stdin) and pipe the content in` };
		if (flag.mode === "field" && /=@/.test(value)) return { error: `--${flag.long} ${value.split("=")[0]}=@… reads a file; pass the value inline` };
		add(flag, value);
	}
	return { values, positionals };
}

/** `owner/repo` from a -R value: owner/repo, github.com/owner/repo or a github.com URL. */
function repoFromFlag(value: string): { repo: string } | { error: string } {
	const parts = value.replace(/^https?:\/\//i, "").replace(/\/$/, "").split("/");
	if (parts.length === 3) {
		if (parts[0].toLowerCase() !== "github.com") return { error: `repo ${value} is not on github.com` };
		parts.shift();
	}
	const repo = normalizeRepo(parts.join("/"));
	return repo ? { repo } : { error: `repo ${value} is not owner/repo` };
}

function writeAllowed(repo: string, allowlist: () => WriteAllowlist): string | undefined {
	const list = allowlist();
	if (!list.ok) return `write refused: ${list.reason}`;
	if (!list.repos.has(repo)) return `write to ${repo} is not in the write allowlist (~/.config/nono/pi-git-write.json)`;
	return undefined;
}

function checkApi(argv: string[], line: string[], allowlist: () => WriteAllowlist): GhDecision {
	const parsed = parseArgs(argv, parseSpec(API_FLAGS), "api");
	if ("error" in parsed) return { allow: false, reason: parsed.error };
	const { values, positionals } = parsed;
	if (positionals.length !== 1) return { allow: false, reason: "gh api takes exactly one endpoint" };
	const host = values.get("hostname");
	if (host && host.some((h) => h.toLowerCase() !== "github.com")) return { allow: false, reason: "gh api --hostname must be github.com" };
	if ((values.get("header") ?? []).some((h) => /method-override/i.test(h))) return { allow: false, reason: "method-override headers are not allowed" };
	const fields = [...(values.get("field") ?? []), ...(values.get("raw-field") ?? [])];
	const hasBody = fields.length > 0 || values.has("input");
	const method = (values.get("method")?.at(-1) ?? (hasBody ? "POST" : "GET")).toUpperCase();
	const endpoint = positionals[0];
	// The account is picked from the path; it must name the repo gh really calls.
	if (UNCLEAR_PATH.test(endpoint.replace(/^https:\/\/api\.github\.com\//i, "").replace(/^\//, "").split("?")[0])) {
		return { allow: false, reason: "gh api paths with .., //, % or {…} are not allowed; write the plain path" };
	}

	// gh sends `graphql` and `/graphql` to the same place; any method gets the mutation check.
	if (endpoint.replace(/^\//, "") === "graphql") {
		if (values.has("input")) return { allow: false, reason: "gh api graphql --input is not allowed; pass the query with -f query=…" };
		if (fields.some((f) => /\bmutation\b/i.test(f))) return { allow: false, reason: "GraphQL mutations are not allowed; use a typed gh command or a REST call under issues/ or pulls/" };
		return { allow: true, argv: line, kind: "read" };
	}
	if (/^https?:\/\//i.test(endpoint)) {
		if (method !== "GET" || !/^https:\/\/api\.github\.com\//i.test(endpoint)) {
			return { allow: false, reason: "gh api with a full URL is allowed only for GET on https://api.github.com/" };
		}
		return { allow: true, argv: line, kind: "read", repo: repoOfEndpoint(endpoint) };
	}
	if (method === "GET") return { allow: true, argv: line, kind: "read", repo: repoOfEndpoint(endpoint) };
	const pathPart = endpoint.replace(/^\//, "").split("?")[0];
	const match = /^repos\/([^/]+)\/([^/]+)\/(issues|pulls)(\/|$)/.exec(pathPart);
	if (!match || /[{}%]|(^|\/)\.\.(\/|$)/.test(pathPart)) {
		return { allow: false, reason: "gh api writes are allowed only under repos/<owner>/<repo>/issues/ and /pulls/" };
	}
	const repo = normalizeRepo(`${match[1]}/${match[2]}`);
	if (!repo) return { allow: false, reason: `repo ${match[1]}/${match[2]} is not owner/repo` };
	// A merge or review submission is a PR merge or approval: the sandbox never runs
	// it, whatever the write allowlist says, so every merge meets the mandate or the human.
	if (PR_MERGE_REVIEW_PATH.test(pathPart)) {
		return { allow: false, reason: "gh api pull merge or review is a PR merge or approval: run it through run_outside_sandbox" };
	}
	const denied = writeAllowed(repo, allowlist);
	return denied ? { allow: false, reason: denied } : { allow: true, argv: line, kind: "write", repo };
}

/** Decides one gh call. `argv` is gh's argument list without the program name. */
export function checkGhArgs(argv: readonly string[], allowlist: () => WriteAllowlist): GhDecision {
	const line = [...argv];
	if (line.length === 0) return { allow: false, reason: "no gh subcommand given" };
	if (line.length === 1 && (line[0] === "--version" || line[0] === "version")) return { allow: true, argv: line, kind: "read" };
	const [top, sub] = line;
	if (top === "api") return checkApi(line.slice(1), line, allowlist);
	if (top === "search" && SEARCH.has(sub ?? "")) {
		return line.some((a) => a === "-w" || a === "--web") ? { allow: false, reason: "--web is not allowed in the sandbox" } : { allow: true, argv: line, kind: "read" };
	}
	const single = COMMANDS[top];
	const name = single ? top : `${top} ${sub ?? ""}`.trim();
	const spec = single ?? COMMANDS[name];
	if (!spec) {
		if (HINTS[name]) return { allow: false, reason: HINTS[name] };
		if (NOT_ENABLED.has(name) || NOT_ENABLED.has(top)) return { allow: false, reason: `gh ${name} is not enabled in the sandbox; ask the owner` };
		return { allow: false, reason: `gh ${name} is not allowed in the sandbox (unknown, account-level or admin command)` };
	}
	// The same refusal for the typed forms, before flag validation: no flag form of a
	// merge or approval slips through on a flag-table technicality.
	if (name === "pr merge") {
		return { allow: false, reason: "gh pr merge is a PR merge: run it through run_outside_sandbox" };
	}
	if (name === "pr review" && line.slice(2).some(isApproveFlag)) {
		return { allow: false, reason: "gh pr review --approve is a PR approval: run it through run_outside_sandbox" };
	}
	const flags = parseSpec(spec.flags);
	if (spec.repo === "flag") flags.push({ long: "repo", short: "R", mode: "value" });
	const parsed = parseArgs(line.slice(single ? 1 : 2), flags, name);
	if ("error" in parsed) return { allow: false, reason: parsed.error };
	const { values, positionals } = parsed;
	// gh follows a URL over -R, and the account is picked from -R: a URL could reach another owner's repo.
	const targets = spec.repo === "positional" ? positionals.slice(1) : positionals;
	if (targets.some((p) => URL_TARGET.test(p))) return { allow: false, reason: "use -R owner/repo <number> instead of a URL" };
	if (spec.repo === "positional" && positionals.length === 0) return { allow: false, reason: `gh ${name} needs owner/repo on github.com` };
	if (positionals.length < spec.pos[0] || positionals.length > spec.pos[1]) {
		return { allow: false, reason: `gh ${name} takes ${spec.pos[0]}-${spec.pos[1]} arguments (got ${positionals.length})` };
	}

	let repo: string | undefined;
	if (spec.repo === "flag") {
		const given = values.get("repo");
		if (!given) return { allow: false, reason: `gh ${name} needs -R owner/repo (the guard does not guess the repo from the folder)` };
		const resolved = repoFromFlag(given.at(-1) as string);
		if ("error" in resolved) return { allow: false, reason: `${resolved.error}; github.com repos only` };
		repo = resolved.repo;
	} else if (spec.repo === "positional") {
		const resolved = repoFromFlag(positionals[0] ?? "");
		if ("error" in resolved) return { allow: false, reason: `gh ${name} needs owner/repo on github.com` };
		repo = resolved.repo;
	}

	if (spec.kind === "read") return { allow: true, argv: line, kind: "read", repo };
	const denied = writeAllowed(repo as string, allowlist);
	return denied ? { allow: false, reason: denied } : { allow: true, argv: line, kind: "write", repo };
}
