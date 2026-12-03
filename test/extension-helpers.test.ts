import path from "node:path";
import { describe, expect, it } from "vitest";
import { isWithinRoot } from "../.pi/extensions/lib/extension-helpers.ts";

// A folder whose name merely starts with ".." is a normal child, not a parent escape:
// trust boundaries built on this predicate must not treat one as outside.
describe("isWithinRoot: names that begin with dot-dot", () => {
	const parent = path.join(path.sep, "a");

	it("counts a child folder named ..x as inside its parent", () => {
		expect(isWithinRoot(path.join(parent, "..x"), parent)).toBe(true);
	});

	it("counts a deeper path under a ..x folder as inside", () => {
		expect(isWithinRoot(path.join(parent, "..x", "child.md"), parent)).toBe(true);
	});

	it("counts the root itself as inside", () => {
		expect(isWithinRoot(parent, parent)).toBe(true);
	});

	it("still counts a real parent escape as outside", () => {
		expect(isWithinRoot(path.join(parent, "..", "b"), parent)).toBe(false);
		expect(isWithinRoot(path.dirname(parent), parent)).toBe(false);
	});

	it("still counts a sibling that shares only a prefix as outside", () => {
		expect(isWithinRoot(path.join(path.sep, "ab"), parent)).toBe(false);
	});
});
