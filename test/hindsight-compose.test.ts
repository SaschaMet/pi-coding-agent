import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// An unclean shutdown can leave the embedded PostgreSQL's replication-origin checkpoint at
// 0 bytes, after which it refuses every start. With replication origins disabled it never
// reads that file, so the server comes back on a dirty volume without manual repair.
// Anchored, indentation-exact regexes instead of a YAML parser: this repo declares no yaml
// package — the one in node_modules is hoisted from another package's dependency tree, and
// importing it would rely on that tree's shape.
describe("hindsight-compose.yml", () => {
    const compose = () => readFileSync(join(process.cwd(), "hindsight-compose.yml"), "utf8");

    it("starts the embedded database with replication origins disabled", () => {
        expect(compose()).toMatch(/^ {6}HINDSIGHT_API_DATABASE_URL: "pg0\?max_active_replication_origins=0"$/m);
    });

    it("still restarts the server on its own", () => {
        expect(compose()).toMatch(/^ {4}restart: unless-stopped$/m);
    });
});
