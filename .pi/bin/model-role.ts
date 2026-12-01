#!/usr/bin/env node
// Executable because the global sync copies the mode and requires every file in this directory to be executable.
// One line of output: the model a caller should spawn for a role.
//   model-role -- <role> [--fallback [n]] [--chain] [--thinking <level>] [--json] [--file <path>]
// --fallback prints the first fallback, --fallback <n> the n-th (1-based); --chain prints
// the whole ordered list, one provider/id:level per line (--json: an array).
// Exit codes: 0 resolved, 1 broken roles file, bad option or no such fallback (fail closed),
// 2 unknown role (or one the file does not define).
import {
	defaultModelRolesPath,
	loadModelRoles,
	roleChain,
	roleRef,
	ROLE_NAMES,
	THINKING_LEVELS,
	type RoleName,
	type ThinkingLevel,
} from "../extensions/lib/model-roles.ts";

interface Options {
	role?: string;
	fallback?: number;
	chain: boolean;
	thinking?: string;
	json: boolean;
	file?: string;
}

function parseArgs(argv: readonly string[]): Options {
	// A `--` separates flags meant for node (the launcher puts one there, and
	// the documented pointer adds another) from this script's own arguments;
	// node passes them through, so they must go before anything is parsed.
	while (argv[0] === "--") argv = argv.slice(1);
	const opts: Options = { chain: false, json: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--fallback") {
			// The value is optional: only a pure-digit token counts, so `--fallback --json`
			// and `--fallback <role>` keep their old meaning.
			const next = argv[i + 1];
			if (next !== undefined && /^[0-9]+$/.test(next)) {
				opts.fallback = Number(next);
				i++;
			} else {
				opts.fallback = 1;
			}
		} else if (arg === "--chain") {
			opts.chain = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--file" || arg === "--thinking") {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			if (arg === "--file") opts.file = value;
			else opts.thinking = value;
		} else if (arg.startsWith("--")) {
			throw new Error(`unknown flag ${arg}`);
		} else if (opts.role === undefined) {
			opts.role = arg;
		} else {
			throw new Error(`unexpected argument ${arg}`);
		}
	}
	return opts;
}

try {
	const opts = parseArgs(process.argv.slice(2));
	// Load before touching the role: a broken file fails closed even for a bogus role.
	const roles = loadModelRoles(opts.file ?? defaultModelRolesPath());
	if (
		opts.role === undefined ||
		!ROLE_NAMES.includes(opts.role as RoleName) ||
		roles.roles[opts.role as RoleName] === undefined
	) {
		const defined = ROLE_NAMES.filter((name) => roles.roles[name] !== undefined);
		process.stderr.write(`unknown role; available: ${defined.join(", ")}\n`);
		process.exit(2);
	}
	let thinking: ThinkingLevel | undefined;
	if (opts.thinking !== undefined) {
		if (!THINKING_LEVELS.includes(opts.thinking as ThinkingLevel)) {
			throw new Error(`unknown thinking level "${opts.thinking}"; available: ${THINKING_LEVELS.join(", ")}`);
		}
		thinking = opts.thinking as ThinkingLevel;
	}
	if (opts.chain && opts.fallback !== undefined) throw new Error("--chain and --fallback cannot be combined");
	// Model ids contain no colon, so the last one separates them from the level.
	const toObject = (ref: string) => {
		const split = ref.lastIndexOf(":");
		return { model: ref.slice(0, split), thinking: ref.slice(split + 1) };
	};
	if (opts.chain) {
		const chain = roleChain(roles, opts.role as RoleName).map((ref) =>
			thinking === undefined ? ref : `${ref.slice(0, ref.lastIndexOf(":"))}:${thinking}`,
		);
		process.stdout.write(opts.json ? `${JSON.stringify(chain.map(toObject))}\n` : `${chain.join("\n")}\n`);
	} else {
		const ref = roleRef(roles, opts.role as RoleName, { fallback: opts.fallback, thinking });
		process.stdout.write(opts.json ? `${JSON.stringify(toObject(ref))}\n` : `${ref}\n`);
	}
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
