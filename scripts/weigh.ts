/**
 * Prints the four weights of this Pi setup: fixed context, settled startup,
 * guard-code lines, test lines. It only measures; it writes nothing outside
 * os.tmpdir() and stdout.
 *
 * The file is also a Pi extension: the script loads itself into the measured
 * session (`-e`) so the `weigh-dump` command can read the live prompt and tool
 * list. A command, not a tool, so the measured context stays unchanged.
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { systemPromptSection, textTokens } from "../.pi/extensions/lib/context-analyzer.ts";

export const STARTUP_RUNS = 5;
export const STARTUP_LIMIT_MS = 20_000;
export const QUIET_MS = 1_000;
export const DRAIN_LIMIT_MS = 5_000;
export const TAIL_MAX = 4_096;
export const REASON_LINE_MAX = 200;
export const CONTEXT_LIMIT_MS = 90_000;

const POLL_MS = 25;
const DUMP_POLL_MS = 100;
const KILL_ESCALATE_MS = 1_000;
const STDERR_KEEP_BYTES = 2_048;
const MEASURE_ROLE = "research";
const DUMP_COMMAND = "weigh-dump";

export interface DumpTool {
  name: string;
  description?: string;
  parameters?: unknown;
  sourceInfo?: { source?: string; path?: string; origin?: string };
}

export interface ContextDump {
  systemPrompt: string;
  options: {
    customPrompt?: string;
    toolSnippets?: Record<string, string>;
    promptGuidelines?: string[];
    appendSystemPrompt?: string;
    contextFiles?: { path: string; content: string }[];
    skills?: { name: string; description: string; filePath: string }[];
  };
  tools: DumpTool[];
  activeToolNames: string[] | null;
}

export interface StartRun {
  ok: boolean;
  ms: number | null;
  reason?: string;
}

export interface TimeStartOptions {
  limitMs: number;
  quietMs: number;
  drainMs: number;
  cwd?: string;
  /** File the start command writes its own pid to; Pi can lead its own process group (macOS `script`). */
  pidFile?: string;
  /** Merged over process.env for the spawned process. */
  env?: Record<string, string>;
}

export interface ContextTable {
  total: number;
  groups: { label: string; tokens: number }[];
}

export interface WeighDeps {
  startArgv: string[];
  runs: number;
  limitMs: number;
  quietMs: number;
  drainMs: number;
  cwd?: string;
  pidFileFor?: (run: number) => string;
  readContext: () => Promise<ContextDump | null>;
  guardDirs: string[];
  testDirs: string[];
  write: (line: string) => void;
}

export interface WeighResult {
  exitCode: number;
  startup: StartRun[];
  medianMs: number | null;
  context: { registered: ContextTable; sent: ContextTable | null } | null;
  guardLines: number;
  testLines: number;
}

/* ------------------------------------------------------------------ */
/* startup timing                                                      */
/* ------------------------------------------------------------------ */

/**
 * macOS `script` refuses a socket as stdin and quits on /dev/null (it forwards EOF as ctrl+d,
 * which exits Pi). `sleep | script` gives it a real pipe that stays open for the whole limit.
 * Values travel as positional arguments so no model name can become shell code.
 */
export function buildStartArgv(
  piBin: string,
  model: string,
  thinking: string,
  limitMs: number,
  scriptBin = "/usr/bin/script",
): string[] {
  // `kill 0` ends the outer shell's group (sleep included) the moment script returns, so a script
  // that refuses at once cannot hide behind the waiting sleep as a fast success.
  return [
    "/bin/sh", "-c",
    'secs=$1; bin=$2; shift 2; sleep "$secs" | { "$bin" -q /dev/null /bin/sh -c "$@"; kill 0; }',
    "sh",
    String(Math.ceil(limitMs / 1000) + 1),
    scriptBin,
    'echo $$ > "$WEIGH_PID_FILE"; stty rows 50 cols 200 2>/dev/null; exec "$0" "$@"',
    piBin, "--no-session", "--model", model, "--thinking", thinking,
  ];
}

// Strips ANSI escape sequences, then returns the last non-empty line, cut to REASON_LINE_MAX.
function lastLine(text: string): string {
  const plain = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -\/]*[@-~]|\x1b[@-Z\\-_]/g, "").replace(/\r/g, "");
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, REASON_LINE_MAX);
}

export function timeStart(argv: string[], opts: TimeStartOptions): Promise<StartRun> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let lastOutput = 0;
    let seen = false;
    let finished = false;
    let outcome: StartRun | null = null;
    let exited = false;
    let timer: NodeJS.Timeout | undefined;

    let tail = "";
    const onChunk = (chunk: Buffer) => {
      lastOutput = Date.now();
      seen = true;
      tail = (tail + chunk.toString("utf8")).slice(-TAIL_MAX);
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("error", () => {
      exited = true;
      if (outcome === null) settle({ ok: false, ms: null, reason: "spawn failed" });
    });
    child.on("exit", () => {
      exited = true;
      if (outcome === null) settle({ ok: false, ms: null, reason: "exited before settling" });
    });

    function settle(result: StartRun) {
      if (outcome !== null) return;
      outcome = result;
      if (timer) clearInterval(timer);
      reap();
    }

    function killGroup(signal: NodeJS.Signals) {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        /* the group is already gone */
      }
    }

    function readPid(): number | null {
      if (!opts.pidFile) return null;
      try {
        const pid = Number(fs.readFileSync(opts.pidFile, "utf8").trim());
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    }

    function alive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    // The pid file names a process that left the child's group, so the group kill misses it.
    function killPid(pid: number, signal: NodeJS.Signals) {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          process.kill(pid, signal);
        } catch {
          /* already gone */
        }
      }
    }

    // On macOS a killed Pi blocks in exit until its terminal output is read,
    // so the streams stay open until they close or the drain limit passes.
    function reap() {
      let open = 0;
      let done = false;
      let streamsClosed = false;
      const pid = readPid();
      const timers: NodeJS.Timeout[] = [];
      let pidPoll: NodeJS.Timeout | undefined;
      const maybeFinish = () => {
        if (streamsClosed && (pid === null || !alive(pid))) finish();
      };
      const finish = () => {
        if (done) return;
        done = true;
        if (pidPoll) clearInterval(pidPoll);
        for (const t of timers) clearTimeout(t);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        if (!finished) {
          finished = true;
          const result = outcome as StartRun;
          const line = lastLine(tail);
          // Read at resolve time: the child's final words can arrive after it exits.
          if (!result.ok && line) result.reason = `${result.reason}: ${line}`;
          resolve(result);
        }
      };
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream || stream.destroyed) continue;
        open++;
        const closed = () => {
          open--;
          if (open <= 0) {
            streamsClosed = true;
            maybeFinish();
          }
        };
        stream.once("close", closed);
        stream.once("error", () => {});
      }
      killGroup("SIGTERM");
      if (pid !== null) killPid(pid, "SIGTERM");
      timers.push(
        setTimeout(() => {
          if (!exited) killGroup("SIGKILL");
          if (pid !== null && alive(pid)) killPid(pid, "SIGKILL");
        }, KILL_ESCALATE_MS),
      );
      timers.push(setTimeout(finish, opts.drainMs));
      if (pid !== null) pidPoll = setInterval(maybeFinish, POLL_MS);
      if (open === 0) {
        streamsClosed = true;
        maybeFinish();
      }
    }

    timer = setInterval(() => {
      const now = Date.now();
      if (seen && now - lastOutput >= opts.quietMs) {
        settle({ ok: true, ms: lastOutput - start });
      } else if (now - start >= opts.limitMs) {
        settle({ ok: false, ms: null, reason: "no settle within limit" });
      }
    }, POLL_MS);
  });
}

/* ------------------------------------------------------------------ */
/* summaries                                                           */
/* ------------------------------------------------------------------ */

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeStartup(runs: StartRun[]): { medianMs: number | null; failed: number } {
  const okMs = runs.filter((r) => r.ok && r.ms !== null).map((r) => r.ms as number);
  return { medianMs: median(okMs), failed: runs.filter((r) => !r.ok).length };
}

/* ------------------------------------------------------------------ */
/* context math                                                        */
/* ------------------------------------------------------------------ */

function toolGroup(tool: DumpTool): string {
  const info = tool.sourceInfo;
  if (tool.name.startsWith("mcp__")) return "MCP";
  if (info?.source === "builtin") return "builtin";
  if (info?.origin === "package") return info.source ?? "unknown";
  // Parent folder + file name: two `index.ts` files must not merge.
  if (info?.path) return path.join(path.basename(path.dirname(info.path)), path.basename(info.path));
  return info?.source ?? "unknown";
}

function toolTable(systemLines: { label: string; tokens: number }[], tools: DumpTool[]): ContextTable {
  const byGroup = new Map<string, { tokens: number; count: number }>();
  for (const tool of tools) {
    const group = toolGroup(tool);
    const entry = byGroup.get(group) ?? { tokens: 0, count: 0 };
    entry.tokens += textTokens(
      JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
    );
    entry.count++;
    byGroup.set(group, entry);
  }
  const groups = [
    ...systemLines.map((l) => ({ label: l.label, tokens: l.tokens })),
    ...[...byGroup].map(([group, e]) => ({ label: `tools: ${group} (${e.count})`, tokens: e.tokens })),
  ].sort((a, b) => b.tokens - a.tokens);
  return { total: groups.reduce((sum, g) => sum + g.tokens, 0), groups };
}

export function contextTables(dump: ContextDump): { registered: ContextTable; sent: ContextTable | null } {
  const section = systemPromptSection({
    getSystemPrompt: () => dump.systemPrompt,
    getSystemPromptOptions: () => dump.options,
  } as never);
  const active = dump.activeToolNames;
  return {
    registered: toolTable(section.lines, dump.tools),
    sent: active === null ? null : toolTable(section.lines, dump.tools.filter((t) => active.includes(t.name))),
  };
}

/* ------------------------------------------------------------------ */
/* line counts                                                         */
/* ------------------------------------------------------------------ */

export function countLines(dirs: string[], ext: string): number {
  let total = 0;
  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(ext)) continue;
      try {
        for (const byte of fs.readFileSync(path.join(dir, entry.name))) if (byte === 0x0a) total++;
      } catch {
        /* an unreadable file counts 0 */
      }
    }
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

const seconds = (ms: number) => (ms / 1000).toFixed(2);

function writeTable(write: (line: string) => void, name: string, table: ContextTable) {
  write(`${name} ${table.total} tokens`);
  for (const g of table.groups) write(`  ${g.label}: ${g.tokens}`);
}

export async function weigh(deps: WeighDeps): Promise<WeighResult> {
  const startup: StartRun[] = [];
  for (let i = 0; i < deps.runs; i++) {
    const pidFile = deps.pidFileFor?.(i);
    startup.push(
      await timeStart(deps.startArgv, {
        limitMs: deps.limitMs,
        quietMs: deps.quietMs,
        drainMs: deps.drainMs,
        cwd: deps.cwd,
        pidFile,
        env: pidFile ? { WEIGH_PID_FILE: pidFile } : undefined,
      }),
    );
  }
  let dump: ContextDump | null = null;
  try {
    dump = await deps.readContext();
  } catch {
    dump = null;
  }
  const context = dump ? contextTables(dump) : null;
  const guardLines = countLines(deps.guardDirs, ".ts");
  const testLines = countLines(deps.testDirs, ".ts");

  const { medianMs, failed } = summarizeStartup(startup);
  const { write } = deps;
  if (context) {
    write("Fixed context (chars/4):");
    writeTable(write, "registered", context.registered);
    if (context.sent) writeTable(write, "sent", context.sent);
    else write("sent: not measurable");
  } else {
    write("context: not measurable by script");
    write("Manual steps: in a normal terminal run `pi --no-session`, then `/context` and `/context tools` before the first message.");
  }
  write(`Startup, settled (${startup.length} runs): ${medianMs === null ? "median: none" : `median ${seconds(medianMs)} s`}`);
  startup.forEach((r, i) => {
    write(r.ok && r.ms !== null ? `run ${i + 1}: ${seconds(r.ms)} s` : `run ${i + 1}: failed (${r.reason ?? "unknown"})`);
  });
  write(`Guard code: ${guardLines} lines`);
  write(`Tests: ${testLines} lines`);

  return {
    exitCode: failed === 0 && context !== null ? 0 : 1,
    startup,
    medianMs,
    context,
    guardLines,
    testLines,
  };
}

/* ------------------------------------------------------------------ */
/* extension: dumps the live context for the measured session          */
/* ------------------------------------------------------------------ */

function insideTmp(target: string): boolean {
  const resolved = path.resolve(target);
  const roots = new Set<string>([os.tmpdir()]);
  try {
    roots.add(fs.realpathSync(os.tmpdir()));
  } catch {
    /* fall back to the plain temp dir */
  }
  return [...roots].some((root) => resolved.startsWith(root + path.sep));
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand(DUMP_COMMAND, {
    description: "Write the live prompt and tool list as JSON to a temp path (used by npm run weigh)",
    handler: async (args, ctx) => {
      const out = String(args ?? "").trim();
      if (!out || !insideTmp(out)) throw new Error(`${DUMP_COMMAND}: output path must be inside the temp dir`);
      const o = ctx.getSystemPromptOptions();
      let active: string[] | null = null;
      try {
        const names = pi.getActiveTools();
        active = Array.isArray(names) ? names : null;
      } catch {
        active = null;
      }
      const dump: ContextDump = {
        systemPrompt: ctx.getSystemPrompt(),
        options: {
          customPrompt: o.customPrompt,
          toolSnippets: o.toolSnippets,
          promptGuidelines: o.promptGuidelines,
          appendSystemPrompt: o.appendSystemPrompt,
          contextFiles: o.contextFiles?.map((f) => ({ path: f.path, content: f.content })),
          skills: o.skills?.map((s) => ({ name: s.name, description: s.description, filePath: s.filePath })),
        },
        tools: pi.getAllTools().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          sourceInfo: { source: t.sourceInfo?.source, path: t.sourceInfo?.path, origin: t.sourceInfo?.origin },
        })),
        activeToolNames: active,
      };
      fs.writeFileSync(out, JSON.stringify(dump));
    },
  });
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

export interface DumpOptions {
  limitMs: number;
  drainMs: number;
  pollMs?: number;
  cwd?: string;
}

export interface DumpRun {
  ok: boolean;
  reason?: string;
  stderrTail: string;
}

function fileParses(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
    return true;
  } catch {
    return false;
  }
}

// The wait never hangs on the child's 'close': a grandchild (an MCP server) can
// keep stderr open for good, so the file, the limit and the drain bound it instead.
export function runDump(argv: string[], outFile: string, opts: DumpOptions): Promise<DumpRun> {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const start = Date.now();
    let stderrTail = "";
    let exited = false;
    let outcome: { ok: boolean; reason?: string } | null = null;
    let finished = false;
    const timers: NodeJS.Timeout[] = [];
    let poll: NodeJS.Timeout | undefined;

    child.stderr?.on("data", (c: Buffer) => {
      stderrTail = (stderrTail + c.toString("utf8")).slice(-STDERR_KEEP_BYTES);
    });
    child.stderr?.on("error", () => {});
    child.on("error", () => {
      exited = true;
      settle({ ok: false, reason: "spawn failed" });
    });
    child.on("close", () => {
      exited = true;
      settle(fileParses(outFile) ? { ok: true } : { ok: false, reason: "exited without a dump" });
    });

    function killGroup(signal: NodeJS.Signals) {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        /* the group is already gone */
      }
    }

    function finish() {
      if (finished) return;
      finished = true;
      if (poll) clearInterval(poll);
      for (const t of timers) clearTimeout(t);
      child.stderr?.destroy();
      child.unref();
      resolve({ ...(outcome as { ok: boolean; reason?: string }), stderrTail });
    }

    function settle(result: { ok: boolean; reason?: string }) {
      if (outcome !== null) return;
      outcome = result;
      if (poll) clearInterval(poll);
      // Print-mode Pi can linger on extension timers after the dump is written.
      killGroup("SIGTERM");
      timers.push(
        setTimeout(() => {
          if (!exited) killGroup("SIGKILL");
        }, KILL_ESCALATE_MS),
      );
      timers.push(setTimeout(finish, opts.drainMs));
      const stderr = child.stderr;
      if (!stderr || stderr.destroyed) finish();
      else stderr.once("close", finish);
    }

    poll = setInterval(() => {
      if (fileParses(outFile)) settle({ ok: true });
      else if (Date.now() - start >= opts.limitMs) settle({ ok: false, reason: "no dump within limit" });
    }, opts.pollMs ?? DUMP_POLL_MS);
  });
}

function readContextFrom(piBin: string, model: string, thinking: string, selfPath: string, cwd: string, write: (l: string) => void) {
  return async (): Promise<ContextDump | null> => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-"));
    const outFile = path.join(tmp, "dump.json");
    try {
      const run = await runDump(
        [piBin, "--no-session", "--model", model, "--thinking", thinking, "-e", selfPath, "-p", `/${DUMP_COMMAND} ${outFile}`],
        outFile,
        { limitMs: CONTEXT_LIMIT_MS, drainMs: DRAIN_LIMIT_MS, cwd },
      );
      if (!run.ok) {
        if (run.stderrTail) write(run.stderrTail);
        return null;
      }
      return JSON.parse(fs.readFileSync(outFile, "utf8")) as ContextDump;
    } catch {
      return null;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

async function main(): Promise<void> {
  const selfPath = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(selfPath), "..");

  let model: string;
  let thinking: string;
  try {
    const raw = execFileSync(path.join(os.homedir(), ".pi/agent/bin/model-role"), ["--", MEASURE_ROLE, "--json"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    ({ model, thinking } = JSON.parse(raw) as { model: string; thinking: string });
  } catch (error) {
    console.error(`weigh: cannot resolve the ${MEASURE_ROLE} model: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  // In cmux the `pi` on PATH is a shim, so prefer the real binary.
  const localPi = path.join(os.homedir(), ".local/bin/pi");
  const piBin = process.env.WEIGH_PI_BIN || (fs.existsSync(localPi) ? localPi : "pi");

  console.log(`Model: ${model}, thinking: ${thinking}`);
  const pidDir = fs.mkdtempSync(path.join(os.tmpdir(), "weigh-"));
  const pidFileFor = (run: number) => {
    const file = path.join(pidDir, `start-${run}.pid`);
    fs.rmSync(file, { force: true });
    return file;
  };
  let result: WeighResult;
  try {
    result = await weigh({
      // Pi's TUI needs a terminal; macOS `script` provides one without a new dependency.
      // `script` runs its child in a new session, so Pi leads its own group: the shell
      // records its pid (kept by exec) in the file named by the environment.
      startArgv: buildStartArgv(piBin, model, thinking, STARTUP_LIMIT_MS),
      runs: STARTUP_RUNS,
      limitMs: STARTUP_LIMIT_MS,
      quietMs: QUIET_MS,
      drainMs: DRAIN_LIMIT_MS,
      cwd: repoRoot,
      pidFileFor,
      readContext: readContextFrom(piBin, model, thinking, selfPath, repoRoot, console.log),
      guardDirs: [".pi/extensions", ".pi/extensions/lib", ".pi/security"].map((d) => path.join(repoRoot, d)),
      testDirs: [path.join(repoRoot, "test")],
      write: console.log,
    });
  } finally {
    fs.rmSync(pidDir, { recursive: true, force: true });
  }
  process.exit(result.exitCode);
}

const invoked = process.argv[1] ? (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})() : false;
if (invoked) void main();
