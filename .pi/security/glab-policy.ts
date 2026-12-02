// What glab-guard lets through. glab runs with the human's GitLab token, so the rules are an allow-list of
// reads only:
// - `mr view|list|diff` with an explicit -R (no guessing from a folder; glab runs in /);
// - `api` forced to GET: no --input/--form/--header, no `-F key=@file` (could upload glab's own token
//   file), no GraphQL (mutations), no absolute URL or path tricks as the endpoint;
// - `auth status` without --show-token, and `version`;
// - per-command flag tables: an unknown flag, a switch cluster or an unknown subcommand refuses.
// Pure functions only.

export type GlabDecision = { allow: true; argv: string[] } | { allow: false; reason: string };

// Flag spec words: `long` or `long:s` (short form); a trailing `=` means it takes a value.
interface CmdSpec {
	flags: string;
	pos: [number, number];
	needsRepo: boolean;
}

const OUT = "output:F=";
const COMMANDS: Record<string, CmdSpec> = {
	"mr view": { flags: `comments:c system-logs:s ${OUT} page:p= per-page:P= resolved unresolved repo:R=`, pos: [1, 1], needsRepo: true },
	"mr list": {
		flags: `all:A assignee:a= author= closed:c draft:d label:l= merged:M not-draft per-page:P= page:p= reviewer:r= source-branch:s= target-branch:t= search= order= sort= ${OUT} repo:R=`,
		pos: [0, 0],
		needsRepo: true,
	},
	"mr diff": { flags: "color= raw repo:R=", pos: [1, 1], needsRepo: true },
	api: { flags: "paginate method:X= hostname= field:F= raw-field:f= output= include:i silent", pos: [1, 1], needsRepo: false },
	"auth status": { flags: "hostname= all:a", pos: [0, 0], needsRepo: false },
	version: { flags: "", pos: [0, 0], needsRepo: false },
};

interface Flag {
	long: string;
	takesValue: boolean;
}

function flagTable(spec: string): { long: Map<string, Flag>; short: Map<string, Flag> } {
	const long = new Map<string, Flag>();
	const short = new Map<string, Flag>();
	for (const word of `${spec} help:h`.split(/\s+/).filter(Boolean)) {
		const takesValue = word.endsWith("=");
		const [name, s] = word.replace(/=$/, "").split(":");
		const flag = { long: name, takesValue };
		long.set(name, flag);
		if (s) short.set(s, flag);
	}
	return { long, short };
}

interface Parsed {
	flags: Array<{ name: string; value?: string }>;
	positionals: string[];
}

function parse(args: string[], spec: CmdSpec): Parsed | string {
	const table = flagTable(spec.flags);
	const out: Parsed = { flags: [], positionals: [] };
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") return "`--` is not allowed";
		if (!arg.startsWith("-") || arg === "-") {
			out.positionals.push(arg);
			continue;
		}
		let flag: Flag | undefined;
		let inline: string | undefined;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
			if (eq >= 0) inline = arg.slice(eq + 1);
			flag = table.long.get(name);
			if (!flag) return `unknown flag --${name}`;
		} else {
			flag = table.short.get(arg[1]);
			if (!flag) return `unknown flag -${arg[1]}`;
			if (arg.length > 2) {
				if (!flag.takesValue) return `combined short flags ${arg} are not allowed`;
				inline = arg.slice(2).replace(/^=/, "");
			}
		}
		if (!flag.takesValue) {
			if (inline !== undefined) return `--${flag.long} takes no value`;
			out.flags.push({ name: flag.long });
			continue;
		}
		const value = inline ?? args[++i];
		if (value === undefined) return `--${flag.long} needs a value`;
		out.flags.push({ name: flag.long, value });
	}
	return out;
}

// group/project paths, or a full https URL to one; never `..`, whitespace or encodings that could re-route.
const REPO = /^(https:\/\/[a-z0-9.-]+(:\d+)?\/)?[\w.-]+(\/[\w.-]+)+$/i;
const HOST = /^[a-z0-9.-]+(:\d+)?$/i;

function checkRepo(value: string): string | undefined {
	if (!REPO.test(value) || /(^|\/)\.\.?(\/|$)/.test(value)) return `repo ${JSON.stringify(value)} is not group/project or https://host/group/project`;
	return undefined;
}

function checkEndpoint(endpoint: string): string | undefined {
	if (/^graphql$/i.test(endpoint.replace(/^\/+/, ""))) return "GraphQL is not allowed (mutations); use the REST API";
	if (/:\/\//.test(endpoint) || /^https?:/i.test(endpoint)) return "the endpoint must be a path, not a URL; use --hostname";
	if (/\/\/|(^|\/)\.\.?(\/|$)|%2e/i.test(endpoint.split("?")[0])) return "the endpoint path has `//`, `.` or `..` segments";
	if (/\s/.test(endpoint)) return "the endpoint has whitespace";
	return undefined;
}

export function checkGlabArgs(argv: readonly string[]): GlabDecision {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return { allow: true, argv: args };
	if (args.length === 0 || args.every((a) => a === "--help" || a === "-h")) return { allow: true, argv: args };
	const two = `${args[0]} ${args[1] ?? ""}`;
	const key = COMMANDS[two] ? two : COMMANDS[args[0]] ? args[0] : undefined;
	if (!key) return { allow: false, reason: `\`glab ${two.trim()}\` is not on the read-only allow-list (mr view|list|diff, api GET, auth status, version)` };
	const spec = COMMANDS[key];
	const rest = args.slice(key.split(" ").length);
	const parsed = parse(rest, spec);
	if (typeof parsed === "string") return { allow: false, reason: parsed };
	if (parsed.flags.some((f) => f.name === "help")) return { allow: true, argv: args };

	const [min, max] = spec.pos;
	if (parsed.positionals.length < min || parsed.positionals.length > max) return { allow: false, reason: `\`glab ${key}\` takes ${min === max ? min : `${min}-${max}`} argument(s)` };

	for (const f of parsed.flags) {
		if (f.name === "repo" && f.value !== undefined) {
			const bad = checkRepo(f.value);
			if (bad) return { allow: false, reason: bad };
		}
		if (f.name === "hostname" && f.value !== undefined && !HOST.test(f.value)) return { allow: false, reason: `hostname ${JSON.stringify(f.value)} is not a host name` };
	}
	if (spec.needsRepo && !parsed.flags.some((f) => f.name === "repo")) return { allow: false, reason: `\`glab ${key}\` needs -R group/project (or a full https URL)` };

	if (key !== "api") return { allow: true, argv: args };

	const bad = checkEndpoint(parsed.positionals[0]);
	if (bad) return { allow: false, reason: bad };
	for (const f of parsed.flags) {
		if (f.name === "method" && f.value?.toUpperCase() !== "GET") return { allow: false, reason: `glab api is read-only: --method ${f.value} is not GET` };
		// glab reads `-F key=@path` (and `key=@-`) from a file: it could send the token file to the server.
		// -f should not, but refusing `=@` there too costs nothing and does not rely on that.
		if ((f.name === "field" || f.name === "raw-field") && /^[^=]*=@/.test(f.value ?? "")) return { allow: false, reason: "key=@… may read a file; values may not start with @" };
		if ((f.name === "field" || f.name === "raw-field") && !(f.value ?? "").includes("=")) return { allow: false, reason: `--${f.name} needs key=value` };
	}
	// Fields turn a request into a POST unless the method is set, so GET is always passed explicitly.
	const hasMethod = parsed.flags.some((f) => f.name === "method");
	return { allow: true, argv: hasMethod ? args : [...args, "--method", "GET"] };
}
