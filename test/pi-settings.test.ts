import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const repo = process.cwd();
const piDir = path.join(repo, ".pi");

function readJson(file: string): any {
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

function frontmatter(file: string): Record<string, unknown> {
    const raw = fs.readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(raw, `${file} has no frontmatter`).toBeDefined();
    return parse(raw as string) as Record<string, unknown>;
}

const settings = () => readJson(path.join(piDir, "settings.json"));
const models = () => readJson(path.join(piDir, "models.json"));

function piPackageDirs(): string[] {
    const dirs = [path.join(piDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent")];
    const execDir = path.dirname(process.execPath);
    dirs.push(path.join(execDir, "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
    return dirs;
}

function findSchema(name: string): string | undefined {
    for (const dir of piPackageDirs()) {
        for (const sub of ["docs/schemas", "schemas"]) {
            const file = path.join(dir, sub, name);
            if (fs.existsSync(file)) return file;
        }
    }
    return undefined;
}

function loadAjv2020(): any | undefined {
    const req = createRequire(path.join(piDir, "npm", "package.json"));
    try {
        return req("ajv/dist/2020").default ?? req("ajv/dist/2020");
    } catch {
        return undefined;
    }
}

describe("settings.json", () => {
    it("declares the settings schema URL", () => {
        expect(settings().$schema).toBe("https://pi.dev/schemas/settings.schema.json");
    });

    it("collapses the changelog", () => {
        expect(settings().collapseChangelog).toBe(true);
    });

    it("turns every notice on", () => {
        expect(settings().notices).toEqual({
            cacheMisses: true,
            cacheWarming: true,
            compactionCosts: true,
            reasoningDrops: true,
        });
    });

    it("no longer lists the MCP adapter package", () => {
        expect(settings().packages.filter((p: string) => p.includes("pi-mcp-adapter"))).toEqual([]);
    });

    it("uses an explicit empty extensions list so the built-in MCP stays enabled", () => {
        expect(settings().extensions).toEqual([]);
    });

    it("scopes the model picker to the models in daily use", () => {
        // The z.ai pattern covers glm-5.3, -flash, -highspeed, and 5.4 ("5.3 and
        // higher"); the claude pattern covers 5.2 and higher (fable-5-2,
        // opus/sonnet/haiku-5-5, and the gated mythos-5-2) and excludes
        // fable-5-1, fable-5, opus-5, sonnet-5, all 4.x, and mythos-5-1;
        // iqRouter keeps the default model visible in /model and Ctrl+P.
        // No openrouter pattern: the key was removed on 2026-11-30, and a
        // pattern with no matching models makes every session start print
        // "No models match pattern".
        expect(settings().enabledModels).toEqual([
            "zai/glm-5.[3-9]*",
            "claude-bridge/claude-*-5-[2-9]*",
            "iqRouter/*",
        ]);
    });
});

describe("models.json", () => {
    it("declares the models schema URL", () => {
        expect(models().$schema).toBe("https://pi.dev/schemas/models.schema.json");
    });
});

describe("mcp.json", () => {
    const file = path.join(piDir, "mcp.json");
    const names = ["MCP_DOCKER_PLAYWRIGHT", "MCP_DOCKER_CONTEXT7", "MCP_DOCKER_FETCH_WEB_SEARCH"];
    const profiles: Record<string, string> = {
        MCP_DOCKER_PLAYWRIGHT: "playwright",
        MCP_DOCKER_CONTEXT7: "context7",
        MCP_DOCKER_FETCH_WEB_SEARCH: "fetch_web_search",
    };

    it("exists and has only mcpServers at top level", () => {
        expect(fs.existsSync(file), `${file} is missing`).toBe(true);
        expect(Object.keys(readJson(file))).toEqual(["mcpServers"]);
    });

    it("has the three docker servers plus the atlassian remote", () => {
        expect(Object.keys(readJson(file).mcpServers).sort()).toEqual([...names, "atlassian"].sort());
    });

    // context7 and fetch_web_search share one launchd-run gateway each (scripts/mcp-gateways-install.sh);
    // test/mcp-gateways.test.ts pins their URLs. Playwright stays a per-session stdio gateway.
    // The sandbox server was removed on 2026-12-01: nono guards host commands and nothing called its tools.
    // atlassian is a remote, not a docker gateway; its own test pins it.
    it("runs each server through the docker gateway with codemode exposure", () => {
        const servers = readJson(file).mcpServers;
        for (const name of names) {
            const s = servers[name];
            if (name === "MCP_DOCKER_PLAYWRIGHT") {
                expect(s.command, name).toBe("docker");
                expect(s.args, name).toEqual(["mcp", "gateway", "run", "--profile", profiles[name]]);
            } else {
                expect(s.command, name).toBeUndefined();
                expect(s.url, name).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
            }
            expect(s.exposure, name).toBe("codemode");
            expect(typeof s.description === "string" && s.description.length > 0, name).toBe(true);
        }
    });

    // Remote Jira/Confluence server (read issues, JQL, pages) with oauth dynamic
    // client registration on first use; disabled by default like Playwright.
    it("pins the atlassian remote as a codemode-exposed oauth server", () => {
        const s = readJson(file).mcpServers.atlassian;
        expect(s.url).toBe("https://mcp.atlassian.com/v2/mcp?tools=all");
        expect(s.exposure).toBe("codemode");
        expect(s.oauth).toEqual({ clientRegistration: "dcr" });
        expect(s.command).toBeUndefined();
        expect(s.enabled).toBe(false);
    });

    it("keeps only Playwright and atlassian disabled", () => {
        const servers = readJson(file).mcpServers;
        expect(servers.MCP_DOCKER_PLAYWRIGHT.enabled).toBe(false);
        expect(servers.atlassian.enabled).toBe(false);
        for (const name of names.filter((n) => n !== "MCP_DOCKER_PLAYWRIGHT")) {
            expect(servers[name].enabled, name).not.toBe(false);
        }
    });

    it("carries no adapter-only keys", () => {
        const servers = readJson(file).mcpServers;
        for (const name of [...names, "atlassian"]) {
            for (const key of ["directTools", "lifecycle", "idleTimeout", "type"]) {
                expect(servers[name], `${name}.${key}`).not.toHaveProperty(key);
            }
        }
    });

    it("is tracked by git while the leftover adapter file stays ignored", () => {
        const lines = fs.readFileSync(path.join(repo, ".gitignore"), "utf8").split("\n").map((l) => l.trim());
        expect(lines).not.toContain(".pi/mcp.json");
        expect(lines).toContain(".pi/mcp-adapter.json");
    });
});

describe("delegated agents", () => {
    for (const agent of ["generic-readonly", "generic-worker"]) {
        it(`${agent} opts out of the built-in MCP extension`, () => {
            const fm = frontmatter(path.join(piDir, "agents", `${agent}.md`));
            expect(fm.exclude_extensions).toBe("builtin:mcp");
        });
    }
});

describe("Pi shipped schemas", () => {
    for (const [label, schemaName, load] of [
        ["settings.json", "settings.schema.json", settings],
        ["models.json", "models.schema.json", models],
    ] as const) {
        it(`${label} validates against ${schemaName}`, (ctx) => {
            const schemaFile = findSchema(schemaName);
            const Ajv = loadAjv2020();
            if (!schemaFile || !Ajv) {
                console.warn(`skipped: ${schemaName} (schema found: ${Boolean(schemaFile)}, ajv found: ${Boolean(Ajv)})`);
                ctx.skip();
                return;
            }
            const ajv = new Ajv({ allErrors: true, strict: false });
            const validate = ajv.compile(readJson(schemaFile));
            const ok = validate(load());
            expect(ok, JSON.stringify(validate.errors)).toBe(true);
        });
    }
});
