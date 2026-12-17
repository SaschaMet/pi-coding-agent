/**
 * Behaviour tests for the weigh script (`scripts/weigh.ts`): startup timing,
 * median summarisation, context token tables, and line counting.
 *
 * Fixtures only: synthetic tool dumps and temp folders, no live PI runtime,
 * no real config, no pinned wording or limit values.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  runDump,
  timeStart,
  buildStartArgv,
  STARTUP_LIMIT_MS,
  median,
  summarizeStartup,
  contextTables,
  countLines,
  weigh,
  type ContextDump,
  type DumpTool,
  type WeighDeps,
} from "../scripts/weigh.ts";
import weighExtension from "../scripts/weigh.ts";

// Tool tokens follow the `/context` formula: chars of the tool JSON / 4, rounded up.
function toolTokens(tool: DumpTool): number {
  return Math.ceil(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length / 4);
}

describe("buildStartArgv", () => {
  const argv = buildStartArgv("/opt/pi", "m-1", "low", STARTUP_LIMIT_MS);

  it("runs through /bin/sh with a stdin source that outlives the run limit", () => {
    expect(argv[0]).toBe("/bin/sh");
    const secs = Number(argv[argv.indexOf("-c") + 3]);
    expect(secs).toBeGreaterThanOrEqual(STARTUP_LIMIT_MS / 1000);
  });

  it("passes the binary, model and thinking as separate entries, never inside shell code", () => {
    expect(argv.slice(-5)).toEqual(["--no-session", "--model", "m-1", "--thinking", "low"]);
    expect(argv).toContain("/opt/pi");
    const hostile = buildStartArgv("/opt/pi", "a; touch x", "low", 1000);
    expect(hostile).toContain("a; touch x");
    expect(hostile.filter((a) => a === "a; touch x")).toHaveLength(1);
    expect(hostile.filter((a) => a !== "a; touch x" && a.includes("touch"))).toEqual([]);
  });
});

describe("buildStartArgv with a fake script binary", () => {
  let dir: string;
  let pidFile: string;
  afterEach(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      /* nothing left to kill */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function fake(body: string): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-fake-"));
    pidFile = path.join(dir, "fake.pid");
    const bin = path.join(dir, "script");
    fs.writeFileSync(bin, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\n${body}\n`);
    fs.chmodSync(bin, 0o755);
    return bin;
  }

  it("reports a failure when script exits at once, not a fast success", async () => {
    const bin = fake("echo 'script: fake-refusal-marker'; exit 1");
    const started = Date.now();
    const run = await timeStart(buildStartArgv("fake-pi", "m", "low", 3_000, bin), {
      limitMs: 3_000,
      quietMs: 200,
      drainMs: 500,
    });
    expect(run.ok).toBe(false);
    expect(run.reason).toContain("fake-refusal-marker");
    expect(Date.now() - started).toBeLessThan(2_500);
  }, 10_000);

  it("gives script a pipe as stdin and leaves nothing running afterwards", async () => {
    const bin = fake("if [ -p /dev/stdin ]; then echo x; sleep 30; else echo not-a-pipe; exit 1; fi");
    const run = await timeStart(buildStartArgv("fake-pi", "m", "low", 3_000, bin), {
      limitMs: 3_000,
      quietMs: 200,
      drainMs: 1_000,
    });
    expect(run.ok).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);
});

describe("timeStart", () => {
  it("resolves ok:false for a start that never settles, bounded by the limit", async () => {
    const started = Date.now();
    const run = await timeStart(
      [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      { limitMs: 400, quietMs: 100, drainMs: 500 },
    );
    const wall = Date.now() - started;
    expect(run.ok).toBe(false);
    expect(run.ms).toBeNull();
    expect(run.reason).toBeTruthy();
    // The limit must be honoured, but the call may not wait out the 60 s hang.
    expect(wall).toBeGreaterThanOrEqual(400);
    expect(wall).toBeLessThan(10_000);
  }, 10_000);

  it("resolves ok:true with the last-output time for a start that prints and stays alive", async () => {
    const run = await timeStart(
      [process.execPath, "-e", "process.stdout.write(\"x\"); setTimeout(() => {}, 60000)"],
      { limitMs: 5_000, quietMs: 200, drainMs: 500 },
    );
    expect(run.ok).toBe(true);
    expect(typeof run.ms).toBe("number");
    expect(run.ms as number).toBeLessThan(5_000);
  }, 10_000);

  it("gives the start a stdin that is not a socket", async () => {
    const script =
      "if (!require('fs').fstatSync(0).isSocket()) { process.stdout.write('x'); setTimeout(() => {}, 60000) }";
    const run = await timeStart([process.execPath, "-e", script], { limitMs: 5_000, quietMs: 200, drainMs: 500 });
    expect(run.ok).toBe(true);
  }, 10_000);

  it("names the child's last output line when the start fails", async () => {
    const script = "console.log('first'); console.log('\\x1b[31mscript: some-marker-text\\x1b[0m'); console.log('')";
    const run = await timeStart([process.execPath, "-e", script], { limitMs: 5_000, quietMs: 200, drainMs: 500 });
    expect(run.ok).toBe(false);
    expect(run.reason).toContain("script: some-marker-text");
    expect(run.reason).not.toContain("x1b");
  }, 10_000);

  it("strips OSC and private-parameter CSI sequences from the last line", async () => {
    const script = "process.stdout.write('\\x1b]0;window-title\\x07\\x1b[>1ufake-tail-marker\\n')";
    const run = await timeStart([process.execPath, "-e", script], { limitMs: 5_000, quietMs: 200, drainMs: 500 });
    expect(run.ok).toBe(false);
    expect(run.reason).toContain("fake-tail-marker");
    expect(run.reason).not.toContain("window-title");
  }, 10_000);

  it("keeps a reason for a hang without output", async () => {
    const run = await timeStart([process.execPath, "-e", "setTimeout(() => {}, 60000)"], {
      limitMs: 300,
      quietMs: 100,
      drainMs: 500,
    });
    expect(run.ok).toBe(false);
    expect(run.reason).toBeTruthy();
  }, 10_000);

  describe("a process that leaves its own process group", () => {
    let dir: string;
    let pidFile: string;
    afterEach(() => {
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        if (pid > 0) process.kill(pid, "SIGKILL");
      } catch {
        /* nothing left to kill */
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("is gone after the run, found through the pid file", async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-pid-"));
      pidFile = path.join(dir, "start.pid");
      const grandchild =
        "require('fs').writeFileSync(process.env.WEIGH_PID_FILE, String(process.pid)); setInterval(()=>{},1000)";
      const script =
        `const {spawn}=require('child_process');` +
        `spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{detached:true,stdio:"ignore",env:process.env}).unref();` +
        `process.stdout.write("x"); setInterval(()=>{},1000)`;
      const run = await timeStart([process.execPath, "-e", script], {
        limitMs: 5_000,
        quietMs: 300,
        drainMs: 3_000,
        pidFile,
        env: { WEIGH_PID_FILE: pidFile },
      });
      expect(run.ok).toBe(true);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    }, 10_000);
  });
});

describe("median and summarizeStartup", () => {
  it("median is null for an empty list", () => {
    expect(median([])).toBeNull();
  });

  it("median of an odd count is the middle value", () => {
    expect(median([300, 100, 200])).toBe(200);
  });

  it("median of an even count is the mean of the two middle values", () => {
    expect(median([100, 300])).toBe(200);
  });

  it("summarizeStartup medians over ok runs only and counts failures", () => {
    const summary = summarizeStartup([
      { ok: true, ms: 100 },
      { ok: false, ms: null, reason: "x" },
      { ok: true, ms: 300 },
      { ok: true, ms: 200 },
    ]);
    expect(summary.medianMs).toBe(200);
    expect(summary.failed).toBe(1);
  });

  it("summarizeStartup with an even count of ok runs averages the middle two", () => {
    const summary = summarizeStartup([
      { ok: true, ms: 100 },
      { ok: true, ms: 300 },
    ]);
    expect(summary.medianMs).toBe(200);
    expect(summary.failed).toBe(0);
  });

  it("summarizeStartup with every run failed has a null median", () => {
    const summary = summarizeStartup([
      { ok: false, ms: null, reason: "a" },
      { ok: false, ms: null, reason: "b" },
    ]);
    expect(summary.medianMs).toBeNull();
    expect(summary.failed).toBe(2);
  });
});

describe("contextTables", () => {
  const mcpTool: DumpTool = {
    name: "mcp__srv__tool",
    description: "A synthetic MCP tool.",
    parameters: { type: "object", properties: { q: { type: "string" } } },
    sourceInfo: { source: "srv" },
  };
  const builtinTool: DumpTool = {
    name: "read",
    description: "Reads a file.",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    sourceInfo: { source: "builtin" },
  };
  const pkgToolA: DumpTool = {
    name: "pkg-a",
    description: "First tool of one package.",
    parameters: { type: "object" },
    sourceInfo: { source: "pkg-src", origin: "package" },
  };
  const pkgToolB: DumpTool = {
    name: "pkg-b",
    description: "Second tool of the same package.",
    parameters: { type: "object", properties: { n: { type: "number" } } },
    sourceInfo: { source: "pkg-src", origin: "package" },
  };
  const fileTool: DumpTool = {
    name: "myext",
    description: "A tool from a top-level file.",
    parameters: { type: "object" },
    sourceInfo: { source: "cli", path: "/fake/cli/myext.ts" },
  };

  // System-prompt content is deliberately large so its token counts cannot
  // collide with the small per-tool token counts used to identify tool groups.
  function fixtureDump(activeToolNames: string[] | null): ContextDump {
    return {
      systemPrompt: "S".repeat(4_000),
      options: {
        customPrompt: "C".repeat(2_000),
        contextFiles: [{ path: "AGENTS.md", content: "A".repeat(1_000) }],
        skills: [
          { name: "skill-one", description: "First skill.", filePath: "/fake/skills/one/SKILL.md" },
          { name: "skill-two", description: "Second skill.", filePath: "/fake/skills/two/SKILL.md" },
        ],
      },
      tools: [mcpTool, builtinTool, pkgToolA, pkgToolB, fileTool],
      activeToolNames,
    };
  }

  const allNames = [mcpTool.name, builtinTool.name, pkgToolA.name, pkgToolB.name, fileTool.name];
  const pkgGroupTokens = toolTokens(pkgToolA) + toolTokens(pkgToolB);
  // Token counts of the tool groups, used to tell tool groups from system-prompt
  // groups without reading any label text.
  const toolGroupTokens = new Set([
    toolTokens(mcpTool),
    toolTokens(builtinTool),
    pkgGroupTokens,
    toolTokens(fileTool),
  ]);

  function systemGroupTokens(table: { total: number; groups: { label: string; tokens: number }[] }): number[] {
    return table.groups
      .filter((g: { tokens: number }) => !toolGroupTokens.has(g.tokens))
      .map((g: { tokens: number }) => g.tokens)
      .sort((a: number, b: number) => a - b);
  }

  it("totals equal the sum of the groups in both tables", () => {
    const { registered, sent } = contextTables(fixtureDump(allNames));
    expect(registered.total).toBe(registered.groups.reduce((sum: number, g: { tokens: number }) => sum + g.tokens, 0));
    expect(sent).not.toBeNull();
    expect(sent!.total).toBe(sent!.groups.reduce((sum: number, g: { tokens: number }) => sum + g.tokens, 0));
  });

  it("registered carries more tool tokens than sent when some tools are not active", () => {
    const { registered, sent } = contextTables(fixtureDump([mcpTool.name, builtinTool.name]));
    expect(sent).not.toBeNull();
    const registeredToolTokens = registered.total - systemGroupTokens(registered).reduce((a, b) => a + b, 0);
    const sentToolTokens = sent!.total - systemGroupTokens(sent!).reduce((a, b) => a + b, 0);
    expect(registeredToolTokens).toBeGreaterThan(sentToolTokens);
  });

  it("sent equals registered when every tool is active", () => {
    const { registered, sent } = contextTables(fixtureDump(allNames));
    expect(sent).not.toBeNull();
    expect(sent!.total).toBe(registered.total);
    expect(sent!.groups.map((g: { tokens: number }) => g.tokens).sort((a: number, b: number) => a - b))
      .toEqual(registered.groups.map((g: { tokens: number }) => g.tokens).sort((a: number, b: number) => a - b));
  });

  it("sent is null when the active tool list could not be read", () => {
    const { registered, sent } = contextTables(fixtureDump(null));
    expect(registered.total).toBeGreaterThan(0);
    expect(sent).toBeNull();
  });

  it("groups the two package tools into one group with the summed per-tool tokens", () => {
    const { registered } = contextTables(fixtureDump(allNames));
    const pkgGroups = registered.groups.filter((g: { tokens: number }) => g.tokens === pkgGroupTokens);
    expect(pkgGroups).toHaveLength(1);
    // The tools must not be split into per-tool groups.
    expect(registered.groups.some((g: { tokens: number }) => g.tokens === toolTokens(pkgToolA))).toBe(false);
    expect(registered.groups.some((g: { tokens: number }) => g.tokens === toolTokens(pkgToolB))).toBe(false);
  });

  it("keeps two same-named files in different folders as two groups", () => {
    const mk = (name: string, dir: string): DumpTool => ({
      name,
      description: `Tool ${name}.`,
      parameters: { type: "object" },
      sourceInfo: { source: "cli", path: `${dir}/index.ts` },
    });
    const a = mk("tool-a", "/a/x");
    const b = mk("tool-b", "/a/y");
    const { registered } = contextTables({ systemPrompt: "S", options: {}, tools: [a, b], activeToolNames: null });
    const tokens = registered.groups.map((g: { tokens: number }) => g.tokens);
    expect(tokens).toContain(toolTokens(a));
    expect(tokens).toContain(toolTokens(b));
    expect(tokens).not.toContain(toolTokens(a) + toolTokens(b));
  });

  it("keeps the system-prompt groups identical in both tables", () => {
    const { registered, sent } = contextTables(fixtureDump([mcpTool.name, builtinTool.name]));
    expect(systemGroupTokens(registered)).toEqual(systemGroupTokens(sent!));
  });
});

describe("countLines", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    // Each case rebuilds its own fixture inside the shared temp root.
    for (const entry of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  });

  it("counts newlines of top-level .ts files only, not other extensions or subfolders", () => {
    fs.writeFileSync(path.join(dir, "a.ts"), "line1\nline2\n");
    fs.writeFileSync(path.join(dir, "b.ts"), "x\n");
    fs.writeFileSync(path.join(dir, "c.md"), "1\n2\n3\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "d.ts"), "1\n2\n");
    expect(countLines([dir], ".ts")).toBe(3);
  });

  it("sums across several directories", () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-"));
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), "1\n2\n3\n4\n");
      fs.writeFileSync(path.join(second, "e.ts"), "1\n");
      fs.writeFileSync(path.join(second, "f.txt"), "1\n2\n");
      expect(countLines([dir, second], ".ts")).toBe(5);
    } finally {
      fs.rmSync(second, { recursive: true, force: true });
    }
  });

  it("returns 0 for a missing or empty directory", () => {
    expect(countLines([path.join(dir, "does-not-exist")], ".ts")).toBe(0);
    expect(countLines([dir], ".ts")).toBe(0);
  });
});

describe("weigh", () => {
  let guardDir: string;
  let testDir: string;

  beforeAll(() => {
    guardDir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-guard-"));
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-test-"));
    fs.writeFileSync(path.join(guardDir, "guard.ts"), "1\n2\n");
    fs.writeFileSync(path.join(testDir, "a.ts"), "1\n");
  });
  afterAll(() => {
    fs.rmSync(guardDir, { recursive: true, force: true });
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function deps(overrides: Partial<WeighDeps>): WeighDeps {
    return {
      startArgv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      runs: 2,
      limitMs: 400,
      quietMs: 100,
      drainMs: 300,
      readContext: async () => null,
      guardDirs: [guardDir],
      testDirs: [testDir],
      write: () => {},
      ...overrides,
    };
  }

  const settlingDump = (): ContextDump => ({
    systemPrompt: "S",
    options: {},
    tools: [{ name: "read", description: "Reads a file.", parameters: { type: "object" }, sourceInfo: { source: "builtin" } }],
    activeToolNames: ["read"],
  });

  it("exits non-zero when every start hangs, even though the context reads", async () => {
    const result = await weigh(deps({
      readContext: async () => settlingDump(),
    }));
    expect(result.exitCode).not.toBe(0);
    expect(result.startup).toHaveLength(2);
    expect(result.startup.every((r: { ok: boolean }) => !r.ok)).toBe(true);
    expect(result.medianMs).toBeNull();
  }, 10_000);

  it("exits 0 when every start settles and the context reads", async () => {
    const result = await weigh(deps({
      startArgv: [process.execPath, "-e", "process.stdout.write(\"x\"); setTimeout(() => {}, 60000)"],
      limitMs: 5_000,
      quietMs: 200,
      drainMs: 300,
      readContext: async () => settlingDump(),
    }));
    expect(result.exitCode).toBe(0);
    expect(result.startup.every((r: { ok: boolean }) => r.ok)).toBe(true);
    expect(typeof result.medianMs).toBe("number");
    expect(result.context).not.toBeNull();
  }, 10_000);

  it("exits non-zero with a null context when the context cannot be read", async () => {
    const result = await weigh(deps({
      startArgv: [process.execPath, "-e", "process.stdout.write(\"x\"); setTimeout(() => {}, 60000)"],
      limitMs: 5_000,
      quietMs: 200,
      drainMs: 300,
      readContext: async () => null,
    }));
    expect(result.exitCode).not.toBe(0);
    expect(result.context).toBeNull();
  }, 10_000);

  it("counts guard and test lines from the given directories", async () => {
    const lines: string[] = [];
    const result = await weigh(deps({
      startArgv: [process.execPath, "-e", "process.stdout.write(\"x\"); setTimeout(() => {}, 60000)"],
      limitMs: 5_000,
      quietMs: 200,
      drainMs: 300,
      readContext: async () => settlingDump(),
      write: (line: string) => lines.push(line),
    }));
    expect(result.guardLines).toBe(2);
    expect(result.testLines).toBe(1);
    expect(lines.length).toBeGreaterThan(0);
  }, 10_000);
});
describe("runDump", () => {
  let dir: string;
  let outFile: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-dump-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    fs.rmSync(outFile, { force: true });
  });

  // The out file path arrives as process.argv[1], never spliced into code.
  function fake(code: string): string[] {
    outFile = path.join(dir, "dump.json");
    return [process.execPath, "-e", code, outFile];
  }
  const opts = { limitMs: 3_000, drainMs: 500, pollMs: 50 };

  it("resolves ok as soon as the file parses, even if the child then hangs", async () => {
    const argv = fake("require('fs').writeFileSync(process.argv[1], '{\"a\":1}'); setTimeout(() => {}, 60000)");
    const started = Date.now();
    const result = await runDump(argv, outFile, opts);
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(opts.limitMs);
  }, 10_000);

  it("resolves not ok after the limit when the child hangs without writing", async () => {
    const argv = fake("setTimeout(() => {}, 60000)");
    const started = Date.now();
    const result = await runDump(argv, outFile, { ...opts, limitMs: 400 });
    const wall = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(wall).toBeGreaterThanOrEqual(400);
    expect(wall).toBeLessThan(5_000);
  }, 10_000);

  it("resolves not ok quickly when the child exits without writing", async () => {
    const argv = fake("process.exit(0)");
    const started = Date.now();
    const result = await runDump(argv, outFile, opts);
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(opts.limitMs);
  }, 10_000);
});

describe("weigh-dump extension", () => {
  type Handler = (args: string, ctx: unknown) => Promise<void> | void;

  function fakePi(activeTools: () => unknown) {
    const commands: Record<string, Handler> = {};
    const pi = {
      registerCommand: (name: string, opts: { handler: Handler }) => {
        commands[name] = opts.handler;
      },
      getAllTools: () => [
        {
          name: "read",
          description: "Reads a file.",
          parameters: { type: "object" },
          sourceInfo: { source: "builtin", path: "/fake/read.ts", origin: "top-level" },
          extra: "dropped",
        },
        {
          name: "other",
          description: "Another tool.",
          parameters: { type: "object" },
          sourceInfo: { source: "cli", path: "/fake/other.ts", origin: "top-level" },
        },
      ],
      getActiveTools: activeTools,
    };
    return { pi, commands };
  }

  const fakeCtx = {
    getSystemPrompt: () => "S".repeat(400),
    getSystemPromptOptions: () => ({
      customPrompt: "C".repeat(200),
      contextFiles: [{ path: "/x/AGENTS.md", content: "A".repeat(100) }],
      skills: [],
      ignored: "not copied",
    }),
  };

  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function register(activeTools: () => unknown): Handler {
    const { pi, commands } = fakePi(activeTools);
    weighExtension(pi as never);
    expect(Object.keys(commands)).toHaveLength(1);
    return Object.values(commands)[0];
  }

  it("writes a dump that round-trips through contextTables", async () => {
    const handler = register(() => ["read"]);
    const out = path.join(dir, "dump.json");
    await handler(out, fakeCtx);
    const dump = JSON.parse(fs.readFileSync(out, "utf8")) as ContextDump;
    expect(dump.activeToolNames).toEqual(["read"]);
    expect(dump.tools.map((t) => t.name)).toEqual(["read", "other"]);
    const { registered, sent } = contextTables(dump);
    expect(registered.total).toBeGreaterThan(0);
    expect(sent).not.toBeNull();
    expect(sent!.total).toBeLessThan(registered.total);
  });

  it("records null active tools when getActiveTools throws or is not a list", async () => {
    for (const active of [
      () => {
        throw new Error("boom");
      },
      () => "not-a-list",
    ]) {
      const handler = register(active);
      const out = path.join(dir, "null.json");
      await handler(out, fakeCtx);
      expect((JSON.parse(fs.readFileSync(out, "utf8")) as ContextDump).activeToolNames).toBeNull();
    }
  });

  it("refuses a path outside the temp dir and writes nothing", async () => {
    const handler = register(() => []);
    const outside = path.join(process.cwd(), "weigh-must-not-exist.json");
    await expect(Promise.resolve().then(() => handler(outside, fakeCtx))).rejects.toThrow();
    expect(fs.existsSync(outside)).toBe(false);
  });
});
