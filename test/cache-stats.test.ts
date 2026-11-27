import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cacheStatsExtension from "../.pi/extensions/cache-stats.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

type Fake = ReturnType<typeof createFakePi>;

const NOW = new Date(2026, 10, 27, 12, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

const localDay = (ms: number): string => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function setup() {
    const pi = createFakePi();
    cacheStatsExtension(asExtensionAPI(pi));
    const ctx = { mode: "print", hasUI: false, ui: {} };
    return { pi, ctx };
}

async function fire(pi: Fake, event: string, payload: object, ctx: object): Promise<void> {
    const handlers = pi.handlers.get(event) ?? [];
    expect(handlers.length).toBe(1);
    await handlers[0]({ type: event, ...payload }, ctx);
}

const assistant = (usage?: object) => ({
    message: { role: "assistant", content: [], ...(usage && { usage }) },
});

describe("cache-stats extension", () => {
    let dir: string;
    let cacheDir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-stats-"));
        cacheDir = path.join(dir, "usage-bar", "cache.d");
        process.env.AGENT_USAGE_BAR_SNAPSHOT = path.join(dir, "usage-bar", "usage.json");
        vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    });

    afterEach(() => {
        vi.useRealTimers();
        delete process.env.AGENT_USAGE_BAR_SNAPSHOT;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const shards = () => (fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []);
    const readShard = () => {
        const files = shards().filter((f) => f.endsWith(".json"));
        expect(files).toHaveLength(1);
        return { name: files[0], data: JSON.parse(fs.readFileSync(path.join(cacheDir, files[0]), "utf8")) };
    };
    const writeShard = (name: string, content: string, mtimeMs?: number) => {
        fs.mkdirSync(cacheDir, { recursive: true });
        const file = path.join(cacheDir, name);
        fs.writeFileSync(file, content);
        if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    };

    it("sums two assistant messages into one shard for today", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 100, cacheRead: 900, cacheWrite: 0 }), ctx);
        await fire(pi, "message_end", assistant({ input: 500, cacheRead: 0, cacheWrite: 500 }), ctx);
        const { name, data } = readShard();
        expect(name).toMatch(new RegExp(`^${process.pid}-[0-9a-f]{8}\\.json$`));
        expect(data).toMatchObject({
            schema: 1,
            day: localDay(NOW),
            updatedAt: NOW,
            requests: 2,
            hitRequests: 1,
            input: 600,
            cacheRead: 900,
            cacheWrite: 500,
        });
    });

    it("treats missing usage fields as zero", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ cacheRead: 7 }), ctx);
        expect(readShard().data).toMatchObject({ requests: 1, hitRequests: 1, input: 0, cacheRead: 7, cacheWrite: 0 });
    });

    it("ignores token counts that are not safe whole numbers", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 1.5, cacheRead: 1e300, cacheWrite: 3 }), ctx);
        expect(readShard().data).toMatchObject({ requests: 1, hitRequests: 0, input: 0, cacheRead: 0, cacheWrite: 3 });
    });

    it("writes the shard with mode 0600", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 1 }), ctx);
        const { name } = readShard();
        expect(fs.statSync(path.join(cacheDir, name)).mode & 0o777).toBe(0o600);
    });

    it("leaves no temp file behind", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 1 }), ctx);
        expect(shards().filter((f) => !f.endsWith(".json"))).toEqual([]);
    });

    it("changes nothing for a user message", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", { message: { role: "user", content: "hi", usage: { input: 5 } } }, ctx);
        expect(shards()).toEqual([]);
    });

    it("changes nothing for an assistant message without usage", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant(), ctx);
        expect(shards()).toEqual([]);
    });

    it("keeps the existing counters when a later message has no usage", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 10, cacheRead: 20 }), ctx);
        await fire(pi, "message_end", assistant(), ctx);
        expect(readShard().data).toMatchObject({ requests: 1, input: 10, cacheRead: 20 });
    });

    it("resets the counters to the new message when the local day changes", async () => {
        const { pi, ctx } = setup();
        await fire(pi, "message_end", assistant({ input: 100, cacheRead: 900 }), ctx);
        vi.setSystemTime(NOW + DAY_MS);
        await fire(pi, "message_end", assistant({ input: 5, cacheRead: 0, cacheWrite: 3 }), ctx);
        expect(readShard().data).toMatchObject({
            day: localDay(NOW + DAY_MS),
            requests: 1,
            hitRequests: 0,
            input: 5,
            cacheRead: 0,
            cacheWrite: 3,
        });
    });

    it("on session start removes shards older than yesterday and keeps today and yesterday", async () => {
        const { pi, ctx } = setup();
        const shard = (day: string) => JSON.stringify({ schema: 1, day, updatedAt: NOW, requests: 1 });
        writeShard("1-aaaaaaaa.json", shard(localDay(NOW)));
        writeShard("2-bbbbbbbb.json", shard(localDay(NOW - DAY_MS)));
        writeShard("3-cccccccc.json", shard(localDay(NOW - 2 * DAY_MS)));
        writeShard("4-dddddddd.json", shard("2020-01-01"));
        await fire(pi, "session_start", {}, ctx);
        expect(shards().sort()).toEqual(["1-aaaaaaaa.json", "2-bbbbbbbb.json"]);
    });

    it("on session start removes an unparseable shard only when its mtime is older than 2 days", async () => {
        const { pi, ctx } = setup();
        writeShard("5-eeeeeeee.json", "{not json", NOW - 3 * DAY_MS);
        writeShard("6-ffffffff.json", "{not json", NOW - DAY_MS / 2);
        await fire(pi, "session_start", {}, ctx);
        expect(shards()).toEqual(["6-ffffffff.json"]);
    });

    it("on session start never deletes files that are not json shards", async () => {
        const { pi, ctx } = setup();
        writeShard("notes.txt", "keep me", NOW - 30 * DAY_MS);
        writeShard("7-11111111.json.tmp", "keep me", NOW - 30 * DAY_MS);
        await fire(pi, "session_start", {}, ctx);
        expect(shards().sort()).toEqual(["7-11111111.json.tmp", "notes.txt"]);
    });

    it("does not throw when the cache directory cannot be created", async () => {
        process.env.AGENT_USAGE_BAR_SNAPSHOT = path.join(dir, "file", "usage.json");
        fs.writeFileSync(path.join(dir, "file"), "not a directory");
        const { pi, ctx } = setup();
        await expect(fire(pi, "message_end", assistant({ input: 1 }), ctx)).resolves.toBeUndefined();
        await expect(fire(pi, "session_start", {}, ctx)).resolves.toBeUndefined();
    });
});
