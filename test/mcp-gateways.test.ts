import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const RUN = path.join(ROOT, "scripts", "mcp-gateway-run.sh");
const INSTALL = path.join(ROOT, "scripts", "mcp-gateways-install.sh");

const SHARED = {
    MCP_DOCKER_CONTEXT7: { profile: "context7", port: 8812 },
    MCP_DOCKER_FETCH_WEB_SEARCH: { profile: "fetch_web_search", port: 8813 },
} as const;

describe("mcp gateways", () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-gw-"));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("project mcp.json points the two shared profiles at localhost streamable HTTP with a bearer header", () => {
        const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, ".pi", "mcp.json"), "utf8"));
        for (const [name, { port }] of Object.entries(SHARED)) {
            const entry = cfg.mcpServers[name];
            expect(entry.command).toBeUndefined();
            expect(entry.url).toBe(`http://127.0.0.1:${port}/mcp`);
            expect(entry.headers.Authorization).toContain("pi-mcp-gateway/token");
            expect(entry.exposure).toBe("codemode");
        }
    });

    it("sandbox stays a per-session stdio gateway (stateful containers are not shared)", () => {
        const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, ".pi", "mcp.json"), "utf8"));
        expect(cfg.mcpServers.MCP_DOCKER_Sandbox.command).toBe("docker");
        expect(cfg.mcpServers.MCP_DOCKER_Sandbox.url).toBeUndefined();
    });

    it("run wrapper prints the long-lived streaming gateway command and keeps the token out of argv", () => {
        const token = path.join(dir, "token");
        fs.writeFileSync(token, "s3cret\n");
        const r = spawnSync("bash", [RUN, "--print", "context7", "8812"], {
            encoding: "utf8",
            env: { ...process.env, MCP_GATEWAY_TOKEN_FILE: token },
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain(
            "docker mcp gateway run --profile context7 --transport streaming --host 127.0.0.1 --port 8812",
        );
        expect(r.stdout).not.toContain("s3cret");
    });

    it("run wrapper refuses to start without a token", () => {
        const r = spawnSync("bash", [RUN, "--print", "context7", "8812"], {
            encoding: "utf8",
            env: { ...process.env, MCP_GATEWAY_TOKEN_FILE: path.join(dir, "missing") },
        });
        expect(r.status).not.toBe(0);
    });

    it("installer writes one plist per profile with the ports mcp.json uses, plus a 0600 token", () => {
        const agents = path.join(dir, "agents");
        const token = path.join(dir, "cfg", "token");
        const r = spawnSync("bash", [INSTALL, "--no-load"], {
            encoding: "utf8",
            env: {
                ...process.env,
                MCP_GATEWAY_LAUNCHAGENTS_DIR: agents,
                MCP_GATEWAY_TOKEN_FILE: token,
                MCP_GATEWAY_LOG_DIR: path.join(dir, "logs"),
            },
        });
        expect(r.status).toBe(0);
        expect(fs.statSync(token).mode & 0o777).toBe(0o600);
        for (const { profile, port } of Object.values(SHARED)) {
            const plist = fs.readFileSync(path.join(agents, `com.pi.mcp-gateway.${profile}.plist`), "utf8");
            expect(plist).toContain("<key>KeepAlive</key>");
            expect(plist).toContain(`<string>${profile}</string>`);
            expect(plist).toContain(`<string>${port}</string>`);
            expect(plist).toContain("mcp-gateway-run.sh");
            expect(plist).not.toContain(fs.readFileSync(token, "utf8").trim());
        }
    });

    it("installer --dry-run writes nothing", () => {
        const agents = path.join(dir, "agents");
        const r = spawnSync("bash", [INSTALL, "--dry-run"], {
            encoding: "utf8",
            env: {
                ...process.env,
                MCP_GATEWAY_LAUNCHAGENTS_DIR: agents,
                MCP_GATEWAY_TOKEN_FILE: path.join(dir, "token"),
            },
        });
        expect(r.status).toBe(0);
        expect(fs.existsSync(agents)).toBe(false);
        expect(fs.existsSync(path.join(dir, "token"))).toBe(false);
    });
});
