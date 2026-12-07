import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mateLinkStatusExtension from "../.pi/extensions/mate-link-status.ts";
import { findGitRoot, isMateLinked } from "../.pi/extensions/lib/mate-link-status.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const STATUS_CHANNEL = "mate.pi-extension.status";

let tmp: string;

beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mate-link-status-")));
});

afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

/** A git repo with `.mate/companion` linked to a companion folder when `linked`. */
function makeRepo(linked: boolean): { repo: string; sub: string } {
    const repo = path.join(tmp, "repo");
    const sub = path.join(repo, "src", "deep");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    if (linked) {
        const companion = path.join(tmp, "companion");
        fs.mkdirSync(companion);
        fs.mkdirSync(path.join(repo, ".mate"));
        fs.symlinkSync(companion, path.join(repo, ".mate", "companion"), "dir");
    }
    return { repo, sub };
}

function setup(mateAnswers: "on" | "off" | undefined) {
    const pi = createFakePi();
    const emitted: Array<{ channel: string; data: unknown }> = [];
    pi.events = {
        on: vi.fn(),
        off: vi.fn(),
        emit: (channel: string, data: { mate?: string }) => {
            emitted.push({ channel, data });
            if (channel === STATUS_CHANNEL && mateAnswers) data.mate = mateAnswers;
        },
    };
    mateLinkStatusExtension(asExtensionAPI(pi));
    return { pi, emitted };
}

function makeCtx(cwd: string, mode = "tui") {
    return { mode, hasUI: mode === "tui", cwd, ui: { setStatus: vi.fn(), notify: vi.fn() } };
}

async function fire(pi: ReturnType<typeof createFakePi>, event: string, ctx: unknown) {
    for (const handler of pi.handlers.get(event) ?? []) await handler({ type: event }, ctx);
}

describe("mate-link-status lib", () => {
    it("finds the git root from a nested folder", () => {
        const { repo, sub } = makeRepo(true);
        expect(findGitRoot(sub)).toBe(repo);
    });

    it("is linked only when .mate/companion is a symlink", async () => {
        const { repo, sub } = makeRepo(true);
        expect(await isMateLinked(sub)).toBe(true);
        fs.rmSync(path.join(repo, ".mate"), { recursive: true });
        fs.mkdirSync(path.join(repo, ".mate", "companion"), { recursive: true });
        expect(await isMateLinked(sub)).toBe(false);
    });
});

describe("mate-link-status extension", () => {
    it("shows 'mate: linked · off' for a linked repo with no Mate answering", async () => {
        const { sub } = makeRepo(true);
        const { pi, emitted } = setup(undefined);
        const ctx = makeCtx(sub);
        await fire(pi, "session_start", ctx);
        expect(emitted).toHaveLength(1);
        expect(emitted[0].channel).toBe(STATUS_CHANNEL);
        expect(ctx.ui.setStatus).toHaveBeenCalledWith("mate", "mate: linked · off");
    });

    it("clears the status on session_shutdown", async () => {
        const { sub } = makeRepo(true);
        const { pi } = setup(undefined);
        const ctx = makeCtx(sub);
        await fire(pi, "session_start", ctx);
        await fire(pi, "session_shutdown", ctx);
        expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("mate", undefined);
    });

    it("sets nothing when Mate answers", async () => {
        const { sub } = makeRepo(true);
        for (const answer of ["on", "off"] as const) {
            const { pi } = setup(answer);
            const ctx = makeCtx(sub);
            await fire(pi, "session_start", ctx);
            expect(ctx.ui.setStatus).not.toHaveBeenCalled();
        }
    });

    it("sets nothing when the repo is not linked", async () => {
        const { sub } = makeRepo(false);
        const { pi } = setup(undefined);
        const ctx = makeCtx(sub);
        await fire(pi, "session_start", ctx);
        expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    });

    it("sets nothing and emits nothing outside tui mode", async () => {
        const { sub } = makeRepo(true);
        for (const mode of ["print", "rpc", "json"]) {
            const { pi, emitted } = setup(undefined);
            const ctx = makeCtx(sub, mode);
            await fire(pi, "session_start", ctx);
            expect(ctx.ui.setStatus).not.toHaveBeenCalled();
            expect(emitted).toHaveLength(0);
        }
    });

    it("never mentions the claim channel (a listener there makes Mate back off)", () => {
        for (const file of [".pi/extensions/mate-link-status.ts", ".pi/extensions/lib/mate-link-status.ts"]) {
            const text = fs.readFileSync(path.join(import.meta.dirname, "..", file), "utf8");
            expect(text).not.toMatch(/pi-extension\.claim|CLAIM_CHANNEL/);
        }
    });
});
