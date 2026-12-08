import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bashReadRoots, bashWriteRoots } from "../.pi/extensions/lib/extension-helpers.ts";

const vars = { home: "/home/u", tmpdir: "/tmp/x", cwd: "/work" };

describe("bashReadRoots cache", () => {
    let dir: string;
    let base: string;
    let local: string;
    const saved = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };

    const write = (file: string, paths: string[], mtimeSec: number) => {
        fs.writeFileSync(file, JSON.stringify({ filesystem: { read: paths } }));
        fs.utimesSync(file, mtimeSec, mtimeSec);
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-roots-"));
        base = path.join(dir, "base.json");
        local = path.join(dir, "local.json");
        process.env.PI_NONO_PROFILE = base;
        process.env.PI_NONO_LOCAL = local;
    });
    afterEach(() => {
        vi.restoreAllMocks();
        for (const [key, value] of [
            ["PI_NONO_PROFILE", saved.profile],
            ["PI_NONO_LOCAL", saved.local],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("does not read unchanged files a second time", () => {
        write(base, ["/a"], 1_000_000);
        write(local, ["/b"], 1_000_000);
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/b"]);

        const spy = vi.spyOn(fs, "readFileSync");
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/b"]);
        expect(spy).not.toHaveBeenCalled();
    });

    it("picks up a changed file (new content, new mtime) on the next call", () => {
        write(base, ["/a"], 1_000_000);
        write(local, ["/b"], 1_000_000);
        bashReadRoots(vars, "linux");

        write(local, ["/c"], 2_000_000);
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/c"]);
    });

    it("drops the grants of a deleted file", () => {
        write(base, ["/a"], 1_000_000);
        write(local, ["/b"], 1_000_000);
        bashReadRoots(vars, "linux");

        fs.rmSync(local);
        expect(bashReadRoots(vars, "linux")).toEqual(["/a"]);
        fs.rmSync(base);
        expect(bashReadRoots(vars, "linux")).toEqual([]);
    });

    it("does not serve a deleted file's grants when it returns with the same mtime and size", () => {
        write(base, ["/a"], 1_000_000);
        write(local, ["/b"], 1_000_000);
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/b"]);

        fs.rmSync(local);
        expect(bashReadRoots(vars, "linux")).toEqual(["/a"]);
        write(local, ["/c"], 1_000_000);
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/c"]);
    });

    it("never reuses a result across a changed path", () => {
        write(base, ["/a"], 1_000_000);
        expect(bashReadRoots(vars, "linux")).toEqual(["/a"]);

        const other = path.join(dir, "other.json");
        write(other, ["/z"], 1_000_000);
        process.env.PI_NONO_PROFILE = other;
        expect(bashReadRoots(vars, "linux")).toEqual(["/z"]);
    });

    it("keeps a broken file adding nothing, and recovers when it is fixed", () => {
        write(base, ["/a"], 1_000_000);
        fs.writeFileSync(local, "{not json");
        fs.utimesSync(local, 1_000_000, 1_000_000);
        expect(bashReadRoots(vars, "linux")).toEqual(["/a"]);
        expect(bashReadRoots(vars, "linux")).toEqual(["/a"]);

        write(local, ["/b"], 2_000_000);
        expect(bashReadRoots(vars, "linux").sort()).toEqual(["/a", "/b"]);
    });

    it("applies the platform per call, not per cached file", () => {
        fs.writeFileSync(base, JSON.stringify({ filesystem: { read: [{ path: "/mac", when: "macos" }, "/all"] } }));
        expect(bashReadRoots(vars, "darwin").sort()).toEqual(["/all", "/mac"]);
        expect(bashReadRoots(vars, "linux")).toEqual(["/all"]);
    });
});

describe("bashWriteRoots cache", () => {
    let dir: string;
    let base: string;
    let local: string;
    const saved = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };

    const writeFields = (file: string, fields: Record<string, unknown>, mtimeSec: number) => {
        fs.writeFileSync(file, JSON.stringify({ filesystem: fields }));
        fs.utimesSync(file, mtimeSec, mtimeSec);
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-roots-"));
        base = path.join(dir, "base.json");
        local = path.join(dir, "local.json");
        process.env.PI_NONO_PROFILE = base;
        process.env.PI_NONO_LOCAL = local;
    });
    afterEach(() => {
        vi.restoreAllMocks();
        for (const [key, value] of [
            ["PI_NONO_PROFILE", saved.profile],
            ["PI_NONO_LOCAL", saved.local],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps a missing or broken file adding nothing for writes, and recovers when it is fixed", () => {
        writeFields(base, { allow: ["/a"] }, 1_000_000);
        expect(bashWriteRoots(vars, "linux")).toEqual(["/a"]);
        fs.writeFileSync(local, "{not json");
        fs.utimesSync(local, 1_000_000, 1_000_000);
        expect(bashWriteRoots(vars, "linux")).toEqual(["/a"]);
        expect(bashWriteRoots(vars, "linux")).toEqual(["/a"]);
        writeFields(local, { write: ["/b"] }, 2_000_000);
        expect(bashWriteRoots(vars, "linux").sort()).toEqual(["/a", "/b"]);
    });

    it("applies an entry's when to write lookups too: another platform does not apply", () => {
        writeFields(local, { write: [{ path: "/g-mac", when: "macos" }, { path: "/g-other", when: "windows" }, "/g-all"] }, 1_000_000);
        expect(bashWriteRoots(vars, "darwin").sort()).toEqual(["/g-all", "/g-mac"]);
        expect(bashWriteRoots(vars, "linux")).toEqual(["/g-all"]);
    });

    it("never lets a write lookup return read entries, or a read lookup return write entries", () => {
        writeFields(local, {
            read: ["/r"],
            read_file: ["/rf"],
            allow: ["/aw"],
            allow_file: ["/af"],
            write: ["/w"],
            write_file: ["/wf"],
        }, 1_000_000);
        const writeRoots = bashWriteRoots(vars, "linux");
        const readRoots = bashReadRoots(vars, "linux");
        expect(writeRoots.sort()).toEqual(["/af", "/aw", "/w", "/wf"]);
        expect(readRoots.sort()).toEqual(["/af", "/aw", "/r", "/rf"]);
        // Cached now: each lookup must still serve its own entry list, not the other's.
        expect(bashWriteRoots(vars, "linux")).toEqual(writeRoots);
        expect(bashReadRoots(vars, "linux")).toEqual(readRoots);
    });
});
