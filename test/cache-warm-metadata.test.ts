import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The fixture carries a fake key so the tests can prove the script never
// echoes file contents: the fake key must not appear in any output.
const FAKE_KEY = "sk-fake-secret-never-printed";
const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "cache-warm-metadata.sh");

function fixtureDoc(): Record<string, unknown> {
	return {
		providers: {
			zai: {
				baseUrl: "https://api.z.ai/api/coding/paas/v4",
				api: "openai-completions",
				apiKey: FAKE_KEY,
				models: [],
			},
		},
	};
}

let tmp: string;

function writeFixture(content: string | object): string {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cache-warm-metadata-"));
	const file = path.join(tmp, "models.json");
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
	fs.chmodSync(file, 0o600);
	return file;
}

function run(file: string, args: string[] = []): string {
	return execFileSync("bash", [SCRIPT, ...args], {
		env: { ...process.env, PI_MODELS_FILE: file },
		encoding: "utf8",
	});
}

function read(file: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

afterEach(() => {
	if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
	tmp = "";
});

describe("cache-warm-metadata.sh", () => {
	it("sets both-tier promptCache overrides on an existing provider and preserves everything else", () => {
		const file = writeFixture(fixtureDoc());
		run(file);
		const doc = read(file);
		const zai = (doc.providers as Record<string, Record<string, unknown>>).zai;
		expect(zai.apiKey).toBe(FAKE_KEY);
		expect(zai.baseUrl).toBe("https://api.z.ai/api/coding/paas/v4");
		expect(zai.modelOverrides).toEqual({
			"glm-5.3": { promptCache: { short: 900, long: 900 } },
			"glm-5.4": { promptCache: { short: 900, long: 900 } },
		});
	});

	it("creates the claude-bridge section when missing and skips a missing zai-coding-cn", () => {
		const file = writeFixture(fixtureDoc());
		const out = run(file);
		const doc = read(file);
		const providers = doc.providers as Record<string, Record<string, unknown>>;
		expect(providers["claude-bridge"].modelOverrides).toHaveProperty("claude-opus-5-5");
		expect(providers["claude-bridge"].modelOverrides).toHaveProperty("claude-fable-5-2");
		expect(providers["claude-bridge"].modelOverrides).toHaveProperty("claude-sonnet-5-5");
		expect(providers["zai-coding-cn"]).toBeUndefined();
		expect(out).toContain("skipped zai-coding-cn");
	});

	it("is idempotent: a second run changes nothing", () => {
		const file = writeFixture(fixtureDoc());
		run(file);
		const first = fs.readFileSync(file, "utf8");
		run(file);
		expect(fs.readFileSync(file, "utf8")).toBe(first);
	});

	it("--remove deletes exactly this script's keys and keeps foreign overrides", () => {
		const doc = fixtureDoc();
		(doc.providers as Record<string, Record<string, unknown>>).zai.modelOverrides = {
			"glm-5.3": { promptCache: { short: 900, long: 900 } },
			"glm-9.9": { maxTokens: 12345 },
		};
		const file = writeFixture(doc);
		run(file, ["--remove"]);
		const zai = (read(file).providers as Record<string, Record<string, unknown>>).zai;
		expect(zai.modelOverrides).toEqual({ "glm-9.9": { maxTokens: 12345 } });
	});

	it("never prints the API key and preserves the file mode", () => {
		const file = writeFixture(fixtureDoc());
		const out = run(file);
		expect(out).not.toContain(FAKE_KEY);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});

	it("refuses a file that is not valid JSON and leaves it untouched", () => {
		const file = writeFixture("{not json");
		const before = fs.readFileSync(file, "utf8");
		expect(() => run(file)).toThrow();
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("--cache-control also sets compat.cacheControlFormat on the z.ai models but not the claude-bridge models", () => {
		const file = writeFixture(fixtureDoc());
		run(file, ["--cache-control"]);
		const providers = (read(file).providers as Record<string, Record<string, unknown>>);
		expect(providers.zai.modelOverrides).toEqual({
			"glm-5.3": { promptCache: { short: 900, long: 900 }, compat: { cacheControlFormat: "anthropic" } },
			"glm-5.4": { promptCache: { short: 900, long: 900 }, compat: { cacheControlFormat: "anthropic" } },
		});
		expect(providers["claude-bridge"].modelOverrides).toEqual({
			"claude-opus-5-5": { promptCache: { short: 900, long: 900 } },
			"claude-fable-5-2": { promptCache: { short: 900, long: 900 } },
			"claude-sonnet-5-5": { promptCache: { short: 900, long: 900 } },
		});
	});

	it("--remove after --cache-control removes the promptCache and compat keys and keeps foreign overrides", () => {
		const doc = fixtureDoc();
		(doc.providers as Record<string, Record<string, unknown>>).zai.modelOverrides = {
			"glm-9.9": { compat: { zaiToolStream: true } },
		};
		const file = writeFixture(doc);
		run(file, ["--cache-control"]);
		run(file, ["--remove"]);
		const zai = (read(file).providers as Record<string, Record<string, unknown>>).zai;
		expect(zai.modelOverrides).toEqual({ "glm-9.9": { compat: { zaiToolStream: true } } });
	});

	it("--cache-control --remove together also removes both key sets", () => {
		const file = writeFixture(fixtureDoc());
		run(file, ["--cache-control"]);
		run(file, ["--cache-control", "--remove"]);
		const providers = (read(file).providers as Record<string, Record<string, unknown>>);
		expect(providers.zai.modelOverrides).toEqual({});
		expect(providers["claude-bridge"].modelOverrides).toEqual({});
	});

	it("a plain run without the flag adds no compat", () => {
		const file = writeFixture(fixtureDoc());
		run(file);
		const doc = read(file);
		expect(JSON.stringify(doc)).not.toContain("cacheControlFormat");
		const zai = (doc.providers as Record<string, Record<string, unknown>>).zai;
		expect(zai.modelOverrides).toEqual({
			"glm-5.3": { promptCache: { short: 900, long: 900 } },
			"glm-5.4": { promptCache: { short: 900, long: 900 } },
		});
	});
});
