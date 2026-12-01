import { describe, expect, it } from "vitest";
import { checkCmuxSurface } from "../.pi/extensions/lib/cmux-guard.ts";

describe("checkCmuxSurface", () => {
    it("allows a send that names its surface literally", () => {
        expect(checkCmuxSurface("cmux send --surface surface:3 hello")).toBeUndefined();
    });

    it("blocks a send without a target surface", () => {
        expect(checkCmuxSurface("cmux send hello")).toEqual(expect.any(String));
    });
});
