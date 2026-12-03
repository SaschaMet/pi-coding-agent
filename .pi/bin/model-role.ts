#!/usr/bin/env node
// Executable because the global sync copies the mode and requires every file in this directory to be executable.
// One line of output: the model a caller should spawn for a role.
//   model-role -- <role> [--fallback [n]] [--chain] [--thinking <level>] [--json] [--file <path>]
//   model-role -- [<role>] --describe [--json] [--file <path>]
// --fallback <n> selects alternative n (1-based); --thinking must be a level the chosen model
// allows, or the command fails closed; --chain prints the whole ordered list, one
// provider/id:level per line (--json: an array); --describe prints every role with its
// description, default and numbered alternatives, one role or all of them.
// Exit codes: 0 resolved, 1 broken roles file, bad option, no such alternative or a refused
// thinking level (fail closed), 2 unknown role (or one the file does not define).
import {
	defaultModelRolesPath,
	describeRoles,
	loadModelRoles,
	roleNames,
	THINKING_LEVELS,
	type RoleDescription,
	type RoleOption,
	type ThinkingLevel,
} from "../extensions/lib/model-roles.ts";

interface Options {
	role?: string;
	fallback?: number;
	chain: boolean;
	thinking?: string;
	json: boolean;
	describe?: boolean;
	file?: string;
}

/**
 * `--fallback` takes an optional 1-based index: only a pure-digit token counts as its
 * value, so `--fallback --json` and `--fallback <role>` keep their old meaning.
 */
function fallbackArg(argv: readonly string[], i: number): { value: number; next: number } {
	const token = argv[i + 1];
	if (token !== undefined && /^[0-9]+$/.test(token)) return { value: Number(token), next: i + 1 };
	return { value: 1, next: i };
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
			const parsed = fallbackArg(argv, i);
			opts.fallback = parsed.value;
			i = parsed.next;
		} else if (arg === "--chain") {
			opts.chain = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--describe") {
			opts.describe = true;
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

/** The role with its description and every option, one `default`/`alt n` line each. */
function describeText(described: RoleDescription): string {
	const lines = [`${described.role}:${described.description === undefined ? "" : ` ${described.description}`}`];
	lines.push(`  default  ${described.model}  ${described.levels.join("|")}`);
	described.alternatives.forEach((alternative, i) => {
		lines.push(`  alt ${i + 1}    ${alternative.model}  ${alternative.levels.join("|")}`);
	});
	return lines.join("\n");
}

try {
	const opts = parseArgs(process.argv.slice(2));
	// Load before touching the role: a broken file fails closed even for a bogus role.
	const roles = loadModelRoles(opts.file ?? defaultModelRolesPath());
	const role = opts.role;

	let thinking: ThinkingLevel | undefined;
	if (opts.thinking !== undefined) {
		if (!THINKING_LEVELS.includes(opts.thinking as ThinkingLevel)) {
			throw new Error(`unknown thinking level "${opts.thinking}"; available: ${THINKING_LEVELS.join(", ")}`);
		}
		thinking = opts.thinking as ThinkingLevel;
	}

	if (opts.describe) {
		// Describing is output only: it never combines with a resolution mode.
		if (opts.fallback !== undefined) throw new Error("--describe and --fallback cannot be combined");
		if (opts.chain) throw new Error("--describe and --chain cannot be combined");
		if (thinking !== undefined) throw new Error("--describe and --thinking cannot be combined");
		if (role !== undefined && !Object.hasOwn(roles.roles, role)) {
			process.stderr.write(`unknown role ${role}; available: ${roleNames(roles).join(", ")}\n`);
			process.exit(2);
		}
		const described = describeRoles(roles).filter((d) => role === undefined || d.role === role);
		process.stdout.write(opts.json ? `${JSON.stringify(described)}\n` : `${described.map(describeText).join("\n")}\n`);
		process.exit(0);
	}

	if (role === undefined || !Object.hasOwn(roles.roles, role)) {
		process.stderr.write(`unknown role${role === undefined ? "" : ` ${role}`}; available: ${roleNames(roles).join(", ")}\n`);
		process.exit(2);
	}
	if (opts.chain && opts.fallback !== undefined) throw new Error("--chain and --fallback cannot be combined");

	// The options of the role in order: the default first, then each alternative.
	const entry = roles.roles[role];
	const asOption = (option: RoleOption): RoleOption => ({
		model: option.model,
		thinking: option.thinking,
		levels: option.levels,
	});
	const options = [entry, ...entry.alternatives].map(asOption);

	const want = opts.fallback;
	let chosen: RoleOption | undefined;
	if (want === undefined) chosen = options[0];
	else chosen = want >= 1 && want < options.length ? options[want] : undefined;
	if (chosen === undefined) throw new Error(`${role}: no fallback${want === undefined ? "" : ` ${want}`}`);

	if (thinking !== undefined && !chosen.levels.includes(thinking)) {
		throw new Error(`${role}: thinking ${thinking} is not allowed for ${chosen.model}; allowed: ${chosen.levels.join(", ")}`);
	}

	if (opts.chain) {
		// A chain-wide level must be legal for every option, or nothing is typed.
		if (thinking !== undefined) {
			for (const option of options) {
				if (!option.levels.includes(thinking)) {
					throw new Error(`${role}: thinking ${thinking} is not allowed for ${option.model}; allowed: ${option.levels.join(", ")}`);
				}
			}
		}
		const at = (option: RoleOption) => ({ model: option.model, thinking: thinking ?? option.thinking, levels: option.levels });
		const lines = options.map((option) => `${option.model}:${thinking ?? option.thinking}`);
		process.stdout.write(opts.json ? `${JSON.stringify(options.map(at))}\n` : `${lines.join("\n")}\n`);
	} else {
		const resolved = thinking ?? chosen.thinking;
		const object = { model: chosen.model, thinking: resolved, levels: chosen.levels };
		process.stdout.write(opts.json ? `${JSON.stringify(object)}\n` : `${chosen.model}:${resolved}\n`);
	}
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
