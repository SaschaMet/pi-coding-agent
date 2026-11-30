import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lowerPriorityExtension from "../.pi/extensions/lower-priority.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

async function startSession(): Promise<void> {
    const pi = createFakePi();
    lowerPriorityExtension(asExtensionAPI(pi));
    const handlers = pi.handlers.get("session_start") ?? [];
    expect(handlers.length).toBeGreaterThan(0);
    for (const h of handlers) await h({ type: "session_start" }, { mode: "tui" });
}

describe("lower-priority extension", () => {
    beforeEach(() => {
        vi.stubEnv("PI_NICE", "");
        vi.spyOn(os, "getPriority").mockReturnValue(0);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("sets nice 10 on session start", async () => {
        const spy = vi.spyOn(os, "setPriority").mockImplementation(() => {});
        await startSession();
        expect(spy).toHaveBeenCalledWith(0, 10);
    });

    it("does nothing when PI_NICE=0", async () => {
        vi.stubEnv("PI_NICE", "0");
        const spy = vi.spyOn(os, "setPriority").mockImplementation(() => {});
        await startSession();
        expect(spy).not.toHaveBeenCalled();
    });

    it("never raises priority when already niced above 10", async () => {
        vi.spyOn(os, "getPriority").mockReturnValue(15);
        const spy = vi.spyOn(os, "setPriority").mockImplementation(() => {});
        await startSession();
        expect(spy).not.toHaveBeenCalled();
    });

    it("swallows setPriority errors", async () => {
        vi.spyOn(os, "setPriority").mockImplementation(() => {
            throw new Error("EPERM");
        });
        await expect(startSession()).resolves.toBeUndefined();
    });

    it("sets TEST_WORKERS=2 when unset, even with PI_NICE=0", async () => {
        vi.stubEnv("TEST_WORKERS", undefined as unknown as string);
        delete process.env.TEST_WORKERS;
        vi.stubEnv("PI_NICE", "0");
        await startSession();
        expect(process.env.TEST_WORKERS).toBe("2");
    });

    it("keeps an existing TEST_WORKERS", async () => {
        vi.stubEnv("TEST_WORKERS", "8");
        await startSession();
        expect(process.env.TEST_WORKERS).toBe("8");
    });
});
