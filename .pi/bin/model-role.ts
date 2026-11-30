#!/usr/bin/env node
// Executable because the global sync copies the mode and requires every file in this directory to be executable.
// One line of output: the model a caller should spawn for a role. Exit codes:
// 0 resolved, 1 broken roles file or bad option value (fail closed), 2 unknown role.
import {
	defaultModelRolesPath,
	loadModelRoles,
	roleRef,
	ROLE_NAMES,
	THINKING_LEVELS,
	type RoleName,
	type ThinkingLevel,
} from "../extensions/lib/model-roles.ts";

interface Options {
	role?: string;
	fallback: boolean;
	thinking?: string;
	json: boolean;
	file?: string;
}

function parseArgs(argv: readonly string[]): Options {
	// A `--` separates flags meant for node (the launcher puts one there, and
	// the documented pointer adds another) from this script's own arguments;
	// node passes them through, so they must go before anything is parsed.
	while (argv[0] === "--") argv = argv.slice(1);
	const opts: Options = { fallback: false, json: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--fallback") {
			opts.fallback = true;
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
	if (opts.role === undefined || !ROLE_NAMES.includes(opts.role as RoleName)) {
		process.stderr.write(`unknown role; available: ${ROLE_NAMES.join(", ")}\n`);
		process.exit(2);
	}
	let thinking: ThinkingLevel | undefined;
	if (opts.thinking !== undefined) {
		if (!THINKING_LEVELS.includes(opts.thinking as ThinkingLevel)) {
			throw new Error(`unknown thinking level "${opts.thinking}"; available: ${THINKING_LEVELS.join(", ")}`);
		}
		thinking = opts.thinking as ThinkingLevel;
	}
	const ref = roleRef(roles, opts.role as RoleName, { fallback: opts.fallback, thinking });
	if (opts.json) {
		// Model ids contain no colon, so the last one separates them from the level.
		const split = ref.lastIndexOf(":");
		process.stdout.write(`${JSON.stringify({ model: ref.slice(0, split), thinking: ref.slice(split + 1) })}\n`);
	} else {
		process.stdout.write(`${ref}\n`);
	}
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
