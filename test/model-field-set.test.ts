import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setModelField } from "../scripts/model-field-set.ts";

// The fixture carries a fake key so the tests can prove the script never
// echoes file contents: the fake key must not appear in any result message.
const FAKE_KEY = "sk-fake-secret-never-printed";

function fixtureDoc() {
	return {
		providers: {
			testprov: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: FAKE_KEY,
				models: [{ id: "m1", maxTokens: 1000 }, { id: "m2" }],
			},
		},
	};
}

let tmp: string;

function writeFixture(content: string | object): string {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "model-field-set-"));
	const file = path.join(tmp, "models.json");
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
	return file;
}

afterEach(() => {
	if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
	tmp = "";
});

describe("setModelField: successful set", () => {
	it("sets maxTokens on an existing models entry and preserves everything else", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(true);
		const doc = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(doc.providers.testprov.models[0].maxTokens).toBe(4096);
		expect(doc.providers.testprov.models[1]).toEqual({ id: "m2" });
		expect(doc.providers.testprov.baseUrl).toBe("https://example.test/v1");
		expect(doc.providers.testprov.apiKey).toBe(FAKE_KEY);
	});

	it("sets a dotted cost field on a models entry", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "cost.input", value: "3" });
		expect(result.ok).toBe(true);
		const doc = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(doc.providers.testprov.models[0].cost).toEqual({ input: 3 });
	});

	it("sets a field on a modelOverrides entry, creating the entry when absent", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", override: "built-in-model", field: "reasoning", value: "true" });
		expect(result.ok).toBe(true);
		const doc = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(doc.providers.testprov.modelOverrides["built-in-model"]).toEqual({ reasoning: true });
	});

	it("sets the provider-level display name", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", field: "name", value: "Test Provider" });
		expect(result.ok).toBe(true);
		const doc = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(doc.providers.testprov.name).toBe("Test Provider");
	});

	it("reports the old and new value of the edited field only", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(true);
		expect(result.message).toContain("1000");
		expect(result.message).toContain("4096");
		// Never echo file contents: the key in the file must not appear.
		expect(result.message).not.toContain(FAKE_KEY);
	});
});

describe("setModelField: refused routing fields", () => {
	it("refuses baseUrl and says why, leaving the file untouched", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "baseUrl", value: "https://evil.test/v1" });
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/routing|endpoint/i);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses api and headers", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		expect(setModelField({ file, provider: "testprov", field: "api", value: "x" }).ok).toBe(false);
		expect(setModelField({ file, provider: "testprov", field: "headers", value: "x" }).ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses an unknown field that is not on the allow-list", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "someUnknownField", value: "x" });
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/allow-list/i);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses maxTokens at provider level (only name is allowed there)", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});
});

describe("setModelField: refused secret fields", () => {
	it("refuses apiKey and never prints the key", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", field: "apiKey", value: "sk-new" });
		expect(result.ok).toBe(false);
		expect(result.message).not.toContain(FAKE_KEY);
		expect(result.message).toMatch(/credential|secret|key/i);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});
});

describe("setModelField: malformed and missing input", () => {
	it("refuses a malformed JSON file and leaves it untouched", () => {
		const file = writeFixture("{ this is not json");
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
		expect(result.message).toMatch(/valid JSON/i);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses a missing file", () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "model-field-set-"));
		const file = path.join(tmp, "models.json");
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("refuses a missing provider", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "nope", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses a model id that does not exist in models[]", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", model: "ghost", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});
});

describe("setModelField: value validation", () => {
	it("refuses a non-integer maxTokens", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		expect(setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "abc" }).ok).toBe(false);
		expect(setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "32.5" }).ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses a value that is not true or false for a boolean field", () => {
		const file = writeFixture(fixtureDoc());
		const before = fs.readFileSync(file, "utf8");
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "reasoning", value: "yes" });
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(before);
	});

	it("refuses both --model and --override at once", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", model: "m1", override: "x", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(false);
	});
});

describe("setModelField: atomic write", () => {
	it("leaves no temp file behind after a successful write", () => {
		const file = writeFixture(fixtureDoc());
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(true);
		const leftovers = fs.readdirSync(tmp).filter((name) => name !== "models.json");
		expect(leftovers).toEqual([]);
		// The written file is valid JSON.
		expect(() => JSON.parse(fs.readFileSync(file, "utf8"))).not.toThrow();
	});

	it("leaves no temp file behind after a refused write", () => {
		const file = writeFixture(fixtureDoc());
		setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "abc" });
		const leftovers = fs.readdirSync(tmp).filter((name) => name !== "models.json");
		expect(leftovers).toEqual([]);
	});

	it("keeps the original file mode", () => {
		const file = writeFixture(fixtureDoc());
		fs.chmodSync(file, 0o600);
		const result = setModelField({ file, provider: "testprov", model: "m1", field: "maxTokens", value: "4096" });
		expect(result.ok).toBe(true);
		const mode = fs.statSync(file).mode & 0o777;
		expect(mode).toBe(0o600);
	});
});