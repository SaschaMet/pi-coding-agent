// AC15: the CLI-level named-volume existence check. The daemon call (listing volumes) is injected,
// so no subprocess or docker binary runs here. The check refuses a missing named volume and a
// failed lookup (fail closed); anonymous volumes and compose verbs are never checked.
import { describe, expect, it } from "vitest";
import { checkNamedVolumes } from "../.pi/security/docker-guard-cli.ts";
import * as policy from "../.pi/security/docker-policy.ts";

describe("checkNamedVolumes (AC15): a named volume must exist before it is mounted", () => {
	const check = (argv: string[], listVolumes: () => Set<string> | undefined): string | undefined =>
		checkNamedVolumes(policy, argv, listVolumes);

	it("refuses a missing named volume and names it", () => {
		const reason = check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => new Set(["other-volume"]));
		expect(reason, "expected a refusal").toBeTypeOf("string");
		expect(reason).toContain("hindsight-data");
	});

	it("refuses create --mount type=volume with a missing source and names it", () => {
		const reason = check(["create", "--mount", "type=volume,src=hindsight-data,dst=/x", "alpine"], () => new Set());
		expect(reason).toBeTypeOf("string");
		expect(reason).toContain("hindsight-data");
	});

	it("names every missing volume", () => {
		const reason = check(["run", "-v", "one:/a", "-v", "two:/b", "alpine"], () => new Set());
		expect(reason).toContain("one");
		expect(reason).toContain("two");
	});

	it("allows an existing named volume", () => {
		expect(check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => new Set(["hindsight-data"]))).toBeUndefined();
	});

	it("refuses when the volume lookup fails (fail closed)", () => {
		const reason = check(["run", "-v", "hindsight-data:/x:ro", "alpine", "true"], () => undefined);
		expect(reason, "a failed lookup must refuse the mount").toBeTypeOf("string");
		expect(reason!.length).toBeGreaterThan(0);
	});

	it("does not check anonymous volumes and never calls the lookup", () => {
		let calls = 0;
		const list = (): Set<string> => {
			calls++;
			return new Set<string>();
		};
		expect(check(["run", "-v", "/x", "alpine"], list)).toBeUndefined();
		expect(calls).toBe(0);
	});

	it("does not check compose verbs and never calls the lookup", () => {
		let calls = 0;
		const list = (): Set<string> | undefined => {
			calls++;
			return undefined;
		};
		expect(check(["compose", "up", "-d"], list)).toBeUndefined();
		expect(calls).toBe(0);
	});
});
