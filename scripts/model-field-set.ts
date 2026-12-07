// Set one non-secret field in ~/.pi/agent/models.json — for the HUMAN to run
// in a normal terminal, never inside a Pi session.
//
// Why this script exists: models.json holds plain-text API keys, so agents are
// denied it (see .pi/security/policy.ts). The deny stays. The friction it
// caused was the edit itself: a hand edit of a JSON file with keys in it is
// easy to corrupt. This script edits one named, non-secret field safely —
// validate, then write atomically — so the human never hand-edits the file for
// a routine change like maxTokens.
//
// Safety rules baked in:
//   - Only an allow-list of non-routing, non-secret fields is accepted.
//     Routing fields (baseUrl, api, headers, ...) decide where every later
//     prompt is sent; a tampered value would route traffic to an arbitrary
//     endpoint, and no key is needed for that. They are refused with a reason.
//   - Secret fields (apiKey, headers) are refused.
//   - The file is never echoed: output names only the edited field's old and
//     new value.
//   - Validation happens before any write; the write is a temp file in the
//     same directory followed by rename, so a failure can never leave a
//     half-written models.json.
//   - No backup file is made on purpose: a backup would be a second
//     plain-text-key file, and ~/.pi/agent is synced (a pull imports
//     top-level files the sync exclusions do not name into the repo), so a
//     models.json.bak there could leak keys into git. The printed old value
//     is enough to undo the change with one command.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface SetFieldOptions {
	/** Path to the models.json file. */
	file: string;
	/** Provider id under `providers`. */
	provider: string;
	/** Model id inside `providers.<provider>.models[]`. Mutually exclusive with `override`. */
	model?: string;
	/** Model id inside `providers.<provider>.modelOverrides`. Mutually exclusive with `model`. */
	override?: string;
	/** Field name to set, e.g. `maxTokens` or `cost.input`. */
	field: string;
	/** Raw value as typed on the command line; parsed per the field's type. */
	value: string;
}

export interface SetFieldResult {
	ok: boolean;
	message: string;
}

type FieldType = "string" | "boolean" | "positiveInt" | "nonNegativeNumber";

// The allow-list. Every entry is display text, a numeric limit, or a flag:
// none of them decides where a request goes, carries a credential, or changes
// what is sent in a request body beyond token counts. Fields not listed here
// are refused.
const FIELD_TYPES: Record<string, FieldType> = {
	name: "string",
	maxTokens: "positiveInt",
	contextWindow: "positiveInt",
	reasoning: "boolean",
	"cost.input": "nonNegativeNumber",
	"cost.output": "nonNegativeNumber",
	"cost.cacheRead": "nonNegativeNumber",
	"cost.cacheWrite": "nonNegativeNumber",
};

// Fields that route requests or carry credentials. Refused with an explicit
// reason, because the danger is routing, not keys: a tampered baseUrl sends
// every later prompt to an arbitrary endpoint, and an agent needs no key to
// poison it.
const ROUTING_OR_SECRET_FIELDS = new Set([
	"baseUrl",
	"api",
	"apiKey",
	"headers",
	"oauth",
	"authHeader",
	"compat",
	"models",
	"modelOverrides",
	"input",
	"inputLimits",
	"promptCache",
	"thinkingLevelMap",
	"samplingParams",
	"samplingParamsByThinkingLevel",
]);

function parseValue(type: FieldType, raw: string): string | boolean | number | null {
	switch (type) {
		case "string": {
			if (raw.length === 0) return null;
			return raw;
		}
		case "boolean": {
			const lower = raw.toLowerCase();
			if (lower === "true") return true;
			if (lower === "false") return false;
			return null;
		}
		case "positiveInt": {
			const n = Number(raw);
			if (!Number.isSafeInteger(n) || n <= 0) return null;
			return n;
		}
		case "nonNegativeNumber": {
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0) return null;
			return n;
		}
	}
}

function refuseField(field: string): string {
	if (ROUTING_OR_SECRET_FIELDS.has(field)) {
		return (
			`Refusing to set "${field}": it routes requests or carries credentials. ` +
			`A tampered value would send every later prompt to an arbitrary endpoint, ` +
			`and no API key is needed for that. Edit routing and secret fields by hand ` +
			`in a normal terminal.`
		);
	}
	return (
		`Refusing to set "${field}": it is not on the allow-list of non-secret, ` +
		`non-routing fields (${Object.keys(FIELD_TYPES).join(", ")}). ` +
		`Edit other fields by hand in a normal terminal.`
	);
}

/** Set the field on `target`, creating intermediate objects for dotted fields. */
function applyField(target: Record<string, unknown>, field: string, value: string | boolean | number): string {
	const parts = field.split(".");
	let current = target;
	for (const part of parts.slice(0, -1)) {
		const existing = current[part];
		if (existing !== undefined && (typeof existing !== "object" || existing === null || Array.isArray(existing))) {
			throw new Error(`"${field}" cannot be set: "${part}" exists but is not an object`);
		}
		if (existing === undefined) current[part] = {};
		current = current[part] as Record<string, unknown>;
	}
	const leaf = parts[parts.length - 1];
	const previous = current[leaf];
	current[leaf] = value;
	const previousText = previous === undefined ? "(unset)" : JSON.stringify(previous);
	return `${previousText} -> ${JSON.stringify(value)}`;
}

type ResolvedTarget =
	| { target: Record<string, unknown>; where: string }
	| { error: string };

/** Pick the modelOverrides object the field lands on, creating it when absent. */
function resolveOverrideTarget(
	providerObj: Record<string, unknown>,
	provider: string,
	override: string,
): ResolvedTarget {
	let overrides = providerObj.modelOverrides;
	if (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))) {
		return { error: `"modelOverrides" of provider "${provider}" is not an object. Nothing was written.` };
	}
	if (overrides === undefined) {
		overrides = {};
		providerObj.modelOverrides = overrides;
	}
	const overridesObj = overrides as Record<string, unknown>;
	let entry = overridesObj[override];
	if (entry !== undefined && (typeof entry !== "object" || entry === null || Array.isArray(entry))) {
		return { error: `modelOverrides["${override}"] is not an object. Nothing was written.` };
	}
	if (entry === undefined) {
		entry = {};
		overridesObj[override] = entry;
	}
	return { target: entry as Record<string, unknown>, where: `provider "${provider}", modelOverrides["${override}"]` };
}

/** Pick the object the field lands on, and the human-readable place it lives. */
function resolveTarget(
	providerObj: Record<string, unknown>,
	provider: string,
	model: string | undefined,
	override: string | undefined,
): ResolvedTarget {
	if (model === undefined && override === undefined) {
		return { target: providerObj, where: `provider "${provider}"` };
	}
	if (model !== undefined) {
		const models = providerObj.models;
		if (!Array.isArray(models)) {
			return { error: `Provider "${provider}" has no models[] array. Nothing was written.` };
		}
		const entry = models.find(
			(m): m is Record<string, unknown> =>
				typeof m === "object" && m !== null && (m as Record<string, unknown>).id === model,
		);
		if (entry === undefined) {
			return {
				error:
					`No models[] entry with id "${model}" in provider "${provider}". Nothing was written. ` +
					`Add the model by hand, or use --override <id> to change metadata of a built-in model.`,
			};
		}
		return { target: entry, where: `provider "${provider}", model "${model}"` };
	}
	return resolveOverrideTarget(providerObj, provider, override as string);
}

export function setModelField(options: SetFieldOptions): SetFieldResult {
	const { file, provider, model, override, field, value } = options;

	if (model !== undefined && override !== undefined) {
		return { ok: false, message: "Refusing: give either --model or --override, not both." };
	}

	const fieldType = FIELD_TYPES[field];
	if (fieldType === undefined) {
		return { ok: false, message: refuseField(field) };
	}
	if (model === undefined && override === undefined && field !== "name") {
		return {
			ok: false,
			message:
				`Refusing to set "${field}" at provider level: only "name" is allowed there. ` +
				`Use --model <id> for a models[] entry or --override <id> for a modelOverrides entry.`,
		};
	}

	const parsed = parseValue(fieldType, value);
	if (parsed === null) {
		return { ok: false, message: `Invalid value "${value}" for "${field}" (expected ${fieldType}). Nothing was written.` };
	}

	let doc: unknown;
	let original: string;
	try {
		original = fs.readFileSync(file, "utf8");
	} catch {
		return { ok: false, message: `Cannot read ${file}. Nothing was written.` };
	}
	try {
		doc = JSON.parse(original);
	} catch {
		return { ok: false, message: `${file} is not valid JSON. Nothing was written; fix the file by hand first.` };
	}
	if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
		return { ok: false, message: `${file} does not hold a JSON object. Nothing was written.` };
	}
	const root = doc as Record<string, unknown>;
	const providers = root.providers;
	if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
		return { ok: false, message: `${file} has no "providers" object. Nothing was written.` };
	}
	const providerEntry = (providers as Record<string, unknown>)[provider];
	if (typeof providerEntry !== "object" || providerEntry === null || Array.isArray(providerEntry)) {
		return { ok: false, message: `Provider "${provider}" does not exist in ${file}. Nothing was written.` };
	}
	const providerObj = providerEntry as Record<string, unknown>;

	const resolved = resolveTarget(providerObj, provider, model, override);
	if ("error" in resolved) {
		return { ok: false, message: resolved.error };
	}

	let change: string;
	try {
		change = applyField(resolved.target, field, parsed);
	} catch (error) {
		return { ok: false, message: `${error instanceof Error ? error.message : String(error)}. Nothing was written.` };
	}

	// Atomic write: temp file in the same directory, then rename. A crash or a
	// failed write can never leave a half-written models.json. The original
	// file mode is kept so a key-holding file does not widen its permissions.
	const dir = path.dirname(file);
	const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
	try {
		const serialized = `${JSON.stringify(doc, null, 2)}\n`;
		fs.writeFileSync(tmp, serialized, { mode: fs.statSync(file).mode & 0o777 });
		fs.renameSync(tmp, file);
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// The temp file is best-effort cleanup; the original is untouched either way.
		}
		return { ok: false, message: `Write to ${file} failed: ${error instanceof Error ? error.message : String(error)}. The original file is untouched.` };
	}

	return { ok: true, message: `Set ${field} in ${resolved.where}: ${change}. File: ${file}` };
}

function usage(): string {
	return [
		"Usage: tsx scripts/model-field-set.ts --provider <id> [--model <id> | --override <id>] --field <field> --value <value> [--file <path>]",
		"",
		"Sets one non-secret field in models.json. Allow-listed fields:",
		`  ${Object.keys(FIELD_TYPES).join(", ")}`,
		"",
		"  --provider <id>   provider id under \"providers\" (required)",
		"  --model <id>      set the field on the models[] entry with this id",
		"  --override <id>   set the field on providers.<id>.modelOverrides.<id> (built-in models)",
		"  --field <field>   field to set, e.g. maxTokens",
		"  --value <value>   new value",
		"  --file <path>     models.json path (default: ~/.pi/agent/models.json)",
	].join("\n");
}

function main(argv: string[]): number {
	const args: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			console.error(`Unexpected argument "${arg}".\n\n${usage()}`);
			return 1;
		}
		const key = arg.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) {
			console.error(`Missing value for --${key}.\n\n${usage()}`);
			return 1;
		}
		args[key] = next;
		i++;
	}

	const file = args.file ?? path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "models.json");
	const required = ["provider", "field", "value"] as const;
	for (const key of required) {
		if (args[key] === undefined) {
			console.error(`Missing --${key}.\n\n${usage()}`);
			return 1;
		}
	}

	const result = setModelField({
		file,
		provider: args.provider,
		model: args.model,
		override: args.override,
		field: args.field,
		value: args.value,
	});
	console.log(result.message);
	return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = main(process.argv.slice(2));
}