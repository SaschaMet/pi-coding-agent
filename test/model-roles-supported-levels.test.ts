import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadModelRoles } from "../.pi/extensions/lib/model-roles.ts";

/**
 * Pi rounds a thinking level the model does not support up to the next one it does
 * (`clampThinkingLevel`), silently. glm-5.3 has `medium: null`, so a role that lists
 * `medium` for it really runs at `high`. This test pins every role level of a z.ai
 * model found in the built-in data; a model missing from that data is skipped.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DATA_DIR = path.join(REPO_ROOT, "node_modules/@earendil-works/pi-ai/dist/providers/data");

type LevelMap = Record<string, string | null | undefined>;

/** Same rule as pi-ai `getSupportedThinkingLevels`: null hides a level; xhigh and max need a string. */
function supported(map: LevelMap | undefined): string[] {
	return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter((level) => {
		const mapped = map?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

function zaiLevelMaps(): Map<string, LevelMap | undefined> {
	const maps = new Map<string, LevelMap | undefined>();
	for (const provider of ["zai", "zai-coding-cn"]) {
		const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${provider}.json`), "utf8")) as Record<string, Record<string, { id: string; thinkingLevelMap?: LevelMap }>>;
		for (const group of Object.values(data)) {
			for (const model of Object.values(group)) maps.set(`zai/${model.id}`, model.thinkingLevelMap);
		}
	}
	return maps;
}

describe("role thinking levels match what the model supports", () => {
	it("no z.ai model runs at a level Pi would round to another", () => {
		const roles = loadModelRoles(path.join(REPO_ROOT, ".pi", "model-roles.json"), null, []);
		const maps = zaiLevelMaps();
		expect(maps.has("zai/glm-5.3")).toBe(true);
		const bad: string[] = [];
		for (const [role, entry] of Object.entries(roles.roles)) {
			for (const option of [entry, ...entry.alternatives]) {
				if (!maps.has(option.model)) continue;
				const ok = supported(maps.get(option.model));
				for (const level of option.levels) {
					if (!ok.includes(level)) bad.push(`${role}: ${option.model}:${level} (supported: ${ok.join(", ")})`);
				}
			}
		}
		expect(bad).toEqual([]);
	});
});
