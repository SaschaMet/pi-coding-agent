import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// An unclean shutdown can leave the embedded PostgreSQL's replication-origin checkpoint at
// 0 bytes, after which it refuses every start. With replication origins disabled it never
// reads that file, so the server comes back on a dirty volume without manual repair.
describe("hindsight-compose.yml", () => {
    const compose = () =>
        parse(readFileSync(join(process.cwd(), "hindsight-compose.yml"), "utf8")) as {
            services: { hindsight: { environment: Record<string, string | undefined>; restart?: string } };
        };

    it("starts the embedded database with replication origins disabled", () => {
        expect(compose().services.hindsight.environment.HINDSIGHT_API_DATABASE_URL).toBe(
            "pg0?max_active_replication_origins=0",
        );
    });

    it("still restarts the server on its own", () => {
        expect(compose().services.hindsight.restart).toBe("unless-stopped");
    });
});
