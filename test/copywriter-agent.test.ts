import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadModelRoles } from "../.pi/extensions/lib/model-roles.ts";

const repo = process.cwd();
const agentsDir = path.join(repo, ".pi", "agents");
const bundleDir = path.join(agentsDir, "copywriter");
const agentPath = path.join(agentsDir, "copywriter.md");
const refDir = path.join(bundleDir, "references");
const scriptsDir = path.join(bundleDir, "scripts");
const GLOBAL_PREFIX = "~/.pi/agent/agents/copywriter/";

function readAgent(): string {
    expect(fs.existsSync(agentPath), `${agentPath} is missing`).toBe(true);
    return fs.readFileSync(agentPath, "utf-8");
}

function frontmatter(text: string): Record<string, unknown> {
    const raw = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(raw, "copywriter.md has no frontmatter").toBeDefined();
    return parse(raw as string) as Record<string, unknown>;
}

function agentTexts(): { file: string; text: string }[] {
    const texts = [{ file: "copywriter.md", text: readAgent() }];
    expect(fs.existsSync(refDir), `${refDir} is missing`).toBe(true);
    for (const f of fs.readdirSync(refDir).filter((n) => n.endsWith(".md"))) {
        texts.push({ file: `references/${f}`, text: fs.readFileSync(path.join(refDir, f), "utf-8") });
    }
    const script = path.join(scriptsDir, "check_text.py");
    expect(fs.existsSync(script), `${script} is missing`).toBe(true);
    texts.push({ file: "scripts/check_text.py", text: fs.readFileSync(script, "utf-8") });
    return texts;
}

function globalPaths(text: string): string[] {
    const re = /~\/\.pi\/agent\/agents\/copywriter\/([A-Za-z0-9_./-]*[A-Za-z0-9_-])/g;
    return [...text.matchAll(re)].map((m) => m[1] as string);
}

describe("copywriter agent definition", () => {
    it("is a closed, isolated agent on the copywriter role's model", () => {
        const fm = frontmatter(readAgent());
        expect(fm.isolated).toBe(true);
        expect(fm.prompt_mode).toBe("replace");
        expect(fm.model).toBe(loadModelRoles(path.join(repo, ".pi", "model-roles.json")).roles.copywriter.model);
        expect(fm.thinking).toBe(loadModelRoles(path.join(repo, ".pi", "model-roles.json")).roles.copywriter.thinking);
        const tools = String(fm.tools)
            .split(",")
            .map((t) => t.trim());
        expect(tools).toEqual(expect.arrayContaining(["read", "write", "bash"]));
        expect(fm).not.toHaveProperty("skills");
        expect(fm).not.toHaveProperty("exclude_extensions");
    });
});

describe("copywriter Voice Gate script", () => {
    it("passes its own unit tests", () => {
        // -B: no __pycache__ in the synced agent folder
        const res = spawnSync("python3", ["-B", "-m", "unittest", "test_check_text"], {
            cwd: scriptsDir,
            encoding: "utf-8",
            timeout: 60_000,
        });
        expect(res.error, String(res.error)).toBeUndefined();
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    });
});

describe("copywriter bundle paths", () => {
    it("every global path named in the texts exists in the bundle", () => {
        const texts = agentTexts();
        for (const { file, text } of texts) {
            for (const rel of globalPaths(text)) {
                expect(fs.existsSync(path.join(bundleDir, rel)), `${file} names missing ${GLOBAL_PREFIX}${rel}`).toBe(true);
            }
        }
    });

    it("the agent prompt names at least three bundle paths", () => {
        expect(globalPaths(readAgent()).length).toBeGreaterThanOrEqual(3);
    });

    it("keeps no old skill path and no /tmp in the agent texts", () => {
        for (const { file, text } of agentTexts()) {
            expect(text, `${file} names the old skill folder`).not.toContain(".pi/skills/optimize-text");
            expect(text, `${file} names /tmp/`).not.toMatch(/(^|[^A-Za-z0-9_$])\/tmp\//);
        }
    });
});
