import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The ignore check lives in a local patch on the installed pi-lens copy.
const bundle = path.resolve(import.meta.dirname, "../.pi/npm/node_modules/pi-lens/dist/index.js");
const installed = fs.existsSync(bundle);
// A skip is not a pass: the reason is printed so a skipped run is visible in the gate output.
if (!installed) process.stderr.write("\nSKIPPED: pi-lens declaration walk (pi-lens not installed under .pi/npm)\n");

describe.skipIf(!installed)("pi-lens declaration walk", () => {
	it("skips folders the project ignore matcher excludes", () => {
		const src = fs.readFileSync(bundle, "utf8");
		const start = src.indexOf("async function walkDeclarations(root)");
		expect(start).toBeGreaterThan(-1);
		// The bundle closes each top-level function with a `}` at column 0.
		const end = src.indexOf("\n}\n", start);
		expect(end).toBeGreaterThan(start);
		const body = src.slice(start, end);
		expect(body).toContain("const ignoreMatcher = getProjectIgnoreMatcher(root);");
		expect(body).toContain("!ignoreMatcher.isIgnored(child, true)");
	});
});
