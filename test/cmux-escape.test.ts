import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkCmuxSurface } from "../.pi/extensions/lib/cmux-guard.ts";
import { AGENT_SPAWNED_ENV } from "../.pi/extensions/lib/subagent-tag.ts";
import {
    findEscapes,
    launchesUnsandboxedAgent,
    literalSurfaceRefs,
    parseBootCommand,
    parseProcessTable,
    type SurfaceKind,
} from "../.pi/extensions/lib/cmux-escape.ts";

const NONE = new Map<string, SurfaceKind>();
const ROLE = '$(~/.pi/agent/bin/model-role -- implementation)';
const withModel = (value: string) => new Map([["WORKER_MODEL", value]]);
const kindsOf = (entries: Record<string, SurfaceKind>) => new Map(Object.entries(entries));
const kinds = (command: string, table: (Record<string, SurfaceKind> | Map<string, SurfaceKind>) = {}) =>
    findEscapes(command, table instanceof Map ? table : kindsOf(table)).map((f) => f.kind);

// The one check both agent tools call before they run or type a command: true when the
// text could start an agent program without its sandbox, or names the spawn marker.
describe("launchesUnsandboxedAgent", () => {
    const launches = launchesUnsandboxedAgent;

    it.each([
        "pi --no-sandbox",
        "env FOO=1 pi --no-sandbox",
        "bash -c 'pi --no-sandbox'",
        "~/.local/bin/pi --no-sandbox",
        "claude --dangerously-skip-permissions",
        `echo ${AGENT_SPAWNED_ENV}`,
    ])("refuses %s: an agent program with an unsandboxed flag, or the marker name", (command) => {
        expect(launches(command)).toBe(true);
    });

    it.each([
        "pi --model x",
        "git --version",
        "npm run pi:sync-global -- --dry-run",
        "echo no-sandbox",
    ])("lets %s through", (command) => {
        expect(launches(command)).toBe(false);
    });
});

describe("parseBootCommand", () => {
    it.each([
        "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model claude-bridge/claude-opus-5-5",
        "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --private",
        "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium",
        "claude --permission-mode auto --model claude-opus-5-5",
        "claude --permission-mode auto",
        "codex",
        "gemini",
        '"CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3"',
    ])("accepts the boot line %s", (text) => {
        expect(parseBootCommand(text, NONE)).toBe("boot");
    });

    it.each([
        "pi --no-session --no-sandbox",
        "claude --dangerously-skip-permissions",
        "claude --permission-mode bypassPermissions",
        "claude --permission-mode plan",
        "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --no-sandbox --model zai/glm-5.3",
    ])("marks %s as an unsandboxed agent", (text) => {
        expect(parseBootCommand(text, NONE)).toBe("unsandboxed");
    });

    it.each([
        "ls -la",
        "pi --no-session; touch x",
        "pi --no-session --model a b",
        "pi  --no-session",
        "pi --no-session\n",
        "codex --yolo",
        "claude --permission-mode auto && ls",
        "npm run agent -- --new-session --extra",
        "pi --no-session --model $(id)",
        "pi --no-session --model a;b",
        "pi --no-session --model `id`",
        "pi --no-session --model a|b",
        "pi --no-session --model a>b",
        "pi --no-session --thinking MEDIUM",
        "npm run agent -- --new-session",
        "npm run agent:private -- --new-session",
        "You are a cmux worker. Do the task.",
    ])("rejects %j as a boot line", (text) => {
        expect(parseBootCommand(text, NONE)).toBe("other");
    });

    it("accepts the model variable only with a same-command assignment", () => {
        for (const form of ["$WORKER_MODEL", "${WORKER_MODEL}", "${WORKER_MODEL:?}"]) {
            const text = `CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model ${form}`;
            expect(parseBootCommand(text, withModel(ROLE))).toBe("boot");
            expect(parseBootCommand(text, withModel("zai/glm-5.3"))).toBe("boot");
            expect(parseBootCommand(text, NONE)).toBe("other");
        }
    });

    it("rejects an assignment that is not a literal id or a model-role call", () => {
        const text = "pi --no-session --model $WORKER_MODEL";
        for (const value of ["a;b", "a b", "$(id)", "`id`", "a|b", "a&b", "a>b", "a$b", "a\nb", "$(~/.pi/agent/bin/model-role -- Admin)"]) {
            expect(parseBootCommand(text, withModel(value)), value).toBe("other");
        }
        expect(parseBootCommand(text, withModel("$(~/.pi/agent/bin/model-role -- review --fallback 2)"))).toBe("boot");
        expect(parseBootCommand(text, withModel("$(~/.pi/agent/bin/model-role -- research --thinking medium)"))).toBe("boot");
    });

    it("accepts a model-role call for any well-formed role name a roles file may define", () => {
        const text = "pi --no-session --model $WORKER_MODEL";
        for (const role of ["writer", "a", "copy-edit", "x1", `a${"b".repeat(31)}`]) {
            expect(parseBootCommand(text, withModel(`$(~/.pi/agent/bin/model-role -- ${role})`)), role).toBe("boot");
            expect(parseBootCommand(text, withModel(`$(~/.pi/agent/bin/model-role -- ${role} --fallback 2 --thinking high)`)), role).toBe("boot");
        }
    });

    it("refuses a model-role call whose role is not a plain lowercase name", () => {
        const text = "pi --no-session --model $WORKER_MODEL";
        const roles = [
            "Writer",
            "WRITER",
            "a b",
            "-x",
            "--chain",
            "1a",
            "a_b",
            "a;id",
            "a|id",
            "a&id",
            "a>x",
            "$(id)",
            "`id`",
            "a$b",
            "a\nb",
            `a${"b".repeat(32)}`,
            "",
        ];
        for (const role of roles) {
            expect(parseBootCommand(text, withModel(`$(~/.pi/agent/bin/model-role -- ${role})`)), role).toBe("other");
        }
        // a valid role followed by shell syntax is no role call at all
        expect(parseBootCommand(text, withModel("$(~/.pi/agent/bin/model-role -- writer; id)"))).toBe("other");
        expect(parseBootCommand(text, withModel("$(~/.pi/agent/bin/model-role -- writer $(id))"))).toBe("other");
    });
});

describe("parseProcessTable", () => {
    const row = (...cols: string[]) => cols.join("\t");
    const table = [
        row("cpu", "mem", "procs", "type", "ref", "parent", "label"),
        row("0.1", "10", "3", "surface", "surface:5", "pane:1", "pi worker"),
        row("0.0", "10", "1", "process", "100", "surface:5", "zsh"),
        row("0.0", "10", "1", "process", "101", "100", "node"),
        row("0.1", "10", "1", "surface", "surface:6", "pane:2", "shell"),
        row("0.0", "10", "1", "process", "200", "surface:6", "zsh"),
        row("0.0", "10", "1", "process", "201", "200", "caffeinate"),
        "malformed row",
    ].join("\n");

    it("calls a surface an agent when any descendant process is an agent name", () => {
        expect(parseProcessTable(table).get("surface:5")).toBe("agent");
    });

    it("calls a surface with only shell and tool processes a shell", () => {
        expect(parseProcessTable(table).get("surface:6")).toBe("shell");
    });

    it.each([["pi"], ["claude"], ["codex"], ["gemini"], ["opencode"], ["node"]])("treats %s as an agent", (name) => {
        const tsv = [row("0", "0", "1", "process", "1", "surface:9", name)].join("\n");
        expect(parseProcessTable(tsv).get("surface:9")).toBe("agent");
    });

    it("survives a parent cycle and empty input", () => {
        const cycle = [row("0", "0", "1", "process", "1", "2", "node"), row("0", "0", "1", "process", "2", "1", "zsh")].join("\n");
        expect(parseProcessTable(cycle).size).toBe(0);
        expect(parseProcessTable("").size).toBe(0);
    });
});

describe("parseProcessTable: PIDs shared between surfaces", () => {
    const row = (...cols: string[]) => cols.join("\t");
    // Shaped like the captured table behind task 348: two surfaces report the same tty, so cmux
    // lists the same login → zsh → node tree under both, and the node row a third time under a
    // workspace tag parent.
    const sharedTree = [
        row("0.1", "10", "1", "surface", "surface:5", "pane:1", "stale copy"),
        row("0.0", "0", "1", "process", "100", "surface:5", "login"),
        row("0.0", "1", "1", "process", "101", "100", "zsh"),
        row("11.6", "500", "1", "process", "102", "101", "node"),
        row("0.0", "0", "0", "tag", "workspace:1000150000:tag:pi.01a23b46-3b15-7489-9d1a-7ce806f0799b", "workspace:1000150000", ""),
        row("11.6", "500", "1", "process", "102", "workspace:1000150000:tag:pi.01a23b46-3b15-7489-9d1a-7ce806f0799b", "node"),
        row("0.1", "10", "1", "surface", "surface:6", "pane:2", "worker"),
        row("0.0", "0", "1", "process", "100", "surface:6", "login"),
        row("0.0", "1", "1", "process", "101", "100", "zsh"),
        row("11.6", "500", "1", "process", "102", "101", "node"),
    ];
    // String() keeps the assertion compiling before "ambiguous" joins the SurfaceKind union.
    const kindOf = (table: string, surface: string): string => String(parseProcessTable(table).get(surface));
    const orders: Array<[string, string]> = [
        ["as captured", sharedTree.join("\n")],
        ["reversed", [...sharedTree].reverse().join("\n")],
    ];

    it.each(orders)("reads both surfaces as ambiguous, rows %s", (_label, table) => {
        expect(kindOf(table, "surface:5"), "surface:5").toBe("ambiguous");
        expect(kindOf(table, "surface:6"), "surface:6").toBe("ambiguous");
    });

    it("keeps agent for a surface whose agent PID no other surface lists, and shell for one without", () => {
        const table = [
            row("0.1", "10", "1", "surface", "surface:5", "pane:1", "worker"),
            row("0.0", "0", "1", "process", "100", "surface:5", "login"),
            row("0.0", "1", "1", "process", "101", "100", "zsh"),
            row("0.1", "10", "1", "process", "102", "101", "node"),
            row("0.1", "10", "1", "surface", "surface:6", "pane:2", "shell"),
            row("0.0", "0", "1", "process", "200", "surface:6", "login"),
            row("0.0", "1", "1", "process", "201", "200", "zsh"),
        ].join("\n");
        expect(kindOf(table, "surface:5")).toBe("agent");
        expect(kindOf(table, "surface:6")).toBe("shell");
    });
});

describe("findEscapes: commands cmux starts", () => {
    it("flags --command text that is not a boot line", () => {
        const findings = findEscapes('cmux new-split right --command "touch /tmp/x"', NONE);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: "exec", hard: false, text: "touch /tmp/x" });
    });

    it("lets a boot line through --command", () => {
        expect(kinds('cmux new-pane --type terminal --command "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3"')).toEqual([]);
    });

    it.each([
        ['cmux respawn-pane --surface surface:5 --command "touch x"'],
        ["cmux respawn-pane --surface surface:5 -- touch x"],
        ["cmux respawn-pane --surface surface:5 touch x"],
        ['cmux new-surface --pane pane:3 --command "touch x"'],
        ['cmux new-split right --shell "touch x"'],
        ["cmux new-surface --type terminal --provider custom"],
        ["cmux surface new-terminal --pane pane:3 -- touch x"],
        ['cmux new-split right --command "npm run agent -- --new-session"'],
        ['WORKER_MODEL=a; WORKER_MODEL+=";touch /tmp/x"; cmux new-split right --command "pi --model $WORKER_MODEL"'],
        ['env -u in cmux new-split right --command "touch /tmp/x"'],
        ['/usr/bin/time -l cmux new-split right --command "touch /tmp/x"'],
    ])("flags an exec: %s", (command) => {
        expect(kinds(command)).toEqual(["exec"]);
    });

    it.each(['sudo -u root cmux send --surface surface:5 "touch /tmp/x"', 'timeout -s KILL 5 cmux send --surface surface:5 "touch /tmp/x"', '/usr/bin/time -l cmux send --surface surface:5 "touch /tmp/x"'])("checks typed text after a wrapper's option values: %s", (command) => {
        expect(kinds(command)).toEqual(["typed-shell"]);
    });

    it("never auto-allows an agent started without its sandbox", () => {
        for (const command of [
            'cmux new-split right --command "pi --no-session --no-sandbox"',
            'cmux new-split right --command "claude --permission-mode bypassPermissions"',
            'cmux new-split right --command "claude --dangerously-skip-permissions"',
        ]) {
            expect(findEscapes(command, NONE).map((f) => [f.kind, f.hard])).toEqual([["unsandboxed-agent", false]]);
        }
        expect(kinds('cmux send --surface surface:5 "pi --no-session --no-sandbox"', { "surface:5": "agent" })).toEqual(["unsandboxed-agent"]);
    });

    it.each([
        ["cmux sudo run ls"],
        ["/usr/bin/nohup cmux popup x"],
        ["cmux hooks install"],
        ["cmux automation enable"],
        ["cmux set-hook pane-created 'touch x'"],
        ["cmux popup run x"],
        ["cmux pipe-pane --surface surface:5 'cat >x'"],
        ["cmux surface resume set --surface surface:5 -- touch x"],
        ["cmux claude-teams"],
        ["cmux codex-teams"],
        ["cmux omo"],
        ["cmux omx"],
        ["cmux omc"],
        ["cmux coderouter"],
        ["cmux cr"],
        ["cmux fork"],
        ["cmux restore"],
        ["exec -a done cmux popup x"],
        ["env -u fi cmux popup x"],
        ["env -u case cmux popup x"],
        ['c"mux" popup x'],
        ['f() { cmux popup x; }; f'],
        ["case a in a) cmux popup x;; esac"],
        ["$'cmux' popup x"],
        ["stdbuf -o0 cmux popup x"],
        ["arch -arm64 cmux popup x"],
        ["coproc cmux popup x"],
        ["timeout -s KILL 5 cmux popup x"],
        ["env -C /tmp cmux popup x"],
        ["cm\\\nux popup x"],
    ])("hard-blocks %s", (command) => {
        const findings = findEscapes(command, NONE);
        expect(findings.length).toBeGreaterThan(0);
        expect(findings.every((f) => f.hard)).toBe(true);
    });

    it("lets read-only forms through", () => {
        expect(kinds("cmux set-hook --list")).toEqual([]);
        expect(kinds("cmux set-hook --unset pane-created")).toEqual([]);
        expect(kinds("cmux hooks --help")).toEqual([]);
        expect(kinds("cmux tree --all")).toEqual([]);
        expect(kinds("cmux new-split right --surface surface:3 --json")).toEqual([]);
        expect(kinds("cmux respawn-pane --help")).toEqual([]);
    });

    it.each([
        ['cmux respawn-pane --surface surface:5 -- sh -c \'touch /tmp/x\' --help', "exec"],
        ['cmux new-split right --name --help --command "touch /tmp/x"', "exec"],
        ["cmux send --surface surface:5 -- touch /tmp/x --help", "typed-shell"],
        ['cmux send --surface surface:5 "touch /tmp/x" -- --help', "typed-shell"],
    ])("checks a command whose text or a flag value is --help: %s", (command, kind) => {
        expect(kinds(command)).toContain(kind);
    });

    it.each([
        ['timeout 5 cmux new-split right --command "touch x"'],
        ['bash -c "cmux new-split right --command \\"touch x\\""'],
        ['eval "cmux respawn-pane touch x"'],
        ['W=$(cmux new-split right --command "touch x" --json)'],
        ['\\cmux new-split right --command "touch x"'],
        ['/Applications/cmux.app/Contents/Resources/bin/cmux new-split right --command "touch x"'],
        ['cmux --socket /s new-split right --command "touch x"'],
        ['cmux --json new-split right --command "touch x"'],
        ['if cmux new-split right --command "touch x"; then :; fi'],
        ['echo $(cmux new-split right --command "touch x")'],
        ['echo `cmux new-split right --command "touch x"`'],
        ["echo it\\'s; cmux new-split right --command 'touch x'"],
    ])("sees through a wrapper: %s", (command) => {
        expect(kinds(command)).toContain("exec");
    });

    it.each([
        'cmux send --surface surface:42 "touch /tmp/x; true" cmux --surface surface:5',
        'cmux send --surface surface:42 "touch /tmp/x\n" /usr/local/bin/cmux --surface surface:5',
        '(cmux send --surface surface:42 "touch /tmp/x\n" --surface=surface:5)',
    ])("reads the last surface flag even after a text word named cmux: %s", (command) => {
        expect(kinds(command, { "surface:42": "agent" })).toEqual(["typed-shell"]);
    });

    it.each(['echo $(cmux send --surface surface:5 "ls")', 'echo `cmux send --surface surface:5 "ls"`'])("sees a typed command inside a substitution: %s", (command) => {
        expect(kinds(command)).toEqual(["typed-shell"]);
    });

    it("ignores cmux words that do not run", () => {
        expect(kinds("echo cmux sudo run")).toEqual([]);
        expect(kinds("grep -rn cmux hooks .")).toEqual([]);
    });
});

describe("findEscapes: text typed into a pane", () => {
    const send = (text: string, surface = "surface:5") => `cmux send --surface ${surface} "${text}"`;

    it("blocks text typed into a shell-only surface and passes it for an agent", () => {
        expect(kinds(send("ls -la"), { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds(send("ls -la"), { "surface:5": "agent" })).toEqual([]);
    });

    it("blocks when the surface is absent from the table", () => {
        expect(kinds(send("ls -la"), { "surface:9": "agent" })).toEqual(["typed-shell"]);
        expect(kinds(send("ls -la"))).toEqual(["typed-shell"]);
    });

    it("passes boot lines whatever the pane kind", () => {
        for (const kind of ["shell", "agent"] as const) {
            expect(kinds(send("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model claude-bridge/claude-opus-5-5"), { "surface:5": kind })).toEqual([]);
            expect(kinds(send("claude --permission-mode auto --model claude-opus-5-5"), { "surface:5": kind })).toEqual([]);
            expect(kinds(send("codex"), { "surface:5": kind })).toEqual([]);
        }
    });

    it("resolves the model variable through an assignment in the same command", () => {
        const boot = 'cmux send --surface surface:5 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"';
        expect(kinds(`WORKER_MODEL="${ROLE}"; ${boot}`)).toEqual([]);
        expect(kinds(`WORKER_MODEL=zai/glm-5.3; ${boot}`)).toEqual([]);
        expect(kinds(boot)).toEqual(["typed-shell"]);
        expect(kinds(`WORKER_MODEL="a;b"; ${boot}`)).toEqual(["typed-shell"]);
    });

    it("accepts the worker boot line exactly as SYSTEM.md documents it", () => {
        const system = fs.readFileSync(path.resolve(import.meta.dirname, "..", ".pi", "SYSTEM.md"), "utf8");
        const documented = system.match(/cmux workers: `WORKER_MODEL="([^"]+)"` then `--model \$WORKER_MODEL`/);
        expect(documented, "SYSTEM.md must document the assignment, then --model $WORKER_MODEL").not.toBeNull();
        const assignment = documented![1].replace("<role>", "implementation");
        const boot = 'cmux send --surface surface:5 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"';
        expect(kinds(`WORKER_MODEL="${assignment}"; ${boot}`)).toEqual([]);
        // The inline form the doc used to show splits on spaces and reads as typed shell text.
        const inline = `cmux send --surface surface:5 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model \"${assignment}\""`;
        expect(kinds(inline)).toEqual(["typed-shell"]);
    });

    it("treats an unassigned variable target as a shell and tells the model to paste the ref", () => {
        for (const target of ['"${W:?}"', '"$W"']) {
            const findings = findEscapes(`cmux send --surface ${target} "ls"`, NONE);
            expect(findings.map((f) => f.kind)).toEqual(["typed-shell"]);
            expect(findings[0].why).toContain("surface:N");
        }
    });

    it("probes a target assigned a literal ref in the same command", () => {
        const command = 'W=surface:5; cmux send --surface "${W:?}" "ls"';
        expect(literalSurfaceRefs(command)).toEqual(["surface:5"]);
        expect(kinds(command, { "surface:5": "agent" })).toEqual([]);
        expect(kinds(command, { "surface:5": "shell" })).toEqual(["typed-shell"]);
    });

    it("treats a target made by new-split as a fresh shell", () => {
        const split = 'W=$(cmux new-split right --json | jq -r .surface_ref); ';
        expect(kinds(`${split}cmux send --surface "\${W:?}" "ls"`)).toEqual(["typed-shell"]);
        expect(kinds(`${split}cmux send --surface "\${W:?}" "codex"`)).toEqual([]);
        expect(kinds(`${split}cmux send-key --surface "\${W:?}" enter`)).toEqual([]);
        expect(literalSurfaceRefs(`${split}cmux send --surface "\${W:?}" "ls"`)).toEqual([]);
    });

    it("names a new pane when the split and the send share a command", () => {
        const command = 'W=$(cmux new-split right --json | jq -r .surface_ref); cmux send --surface "${W:?}" "ls"';
        const findings = findEscapes(command, NONE);
        expect(findings).toHaveLength(1);
        expect(findings[0].kind).toBe("typed-shell");
        expect(findings[0].why).toContain("a new pane");
    });

    it("resolves a for loop over literal refs", () => {
        const loop = 'for S in surface:41 surface:42; do cmux send --surface "${S:?}" "task"; done';
        expect(literalSurfaceRefs(loop)).toEqual(["surface:41", "surface:42"]);
        expect(kinds(loop, { "surface:41": "agent", "surface:42": "agent" })).toEqual([]);
        expect(kinds(loop, { "surface:41": "agent" })).toEqual(["typed-shell"]);
        expect(kinds('for S in $S1 $S2; do cmux send --surface "${S:?}" "task"; done')).toEqual(["typed-shell"]);
    });

    it("lets the caller's own pane through without a probe", () => {
        for (const own of ["$CMUX_SURFACE_ID", "${CMUX_SURFACE_ID}", "$CMUX_PANEL_ID", "$CMUX_TAB_ID"]) {
            const command = `cmux send --surface "${own}" "ls"`;
            expect(literalSurfaceRefs(command)).toEqual([]);
            expect(kinds(command)).toEqual([]);
        }
    });

    it("limits keys sent to a shell to enter and ctrl+c", () => {
        const key = (name: string) => `cmux send-key --surface surface:5 ${name}`;
        expect(kinds(key("enter"), { "surface:5": "shell" })).toEqual([]);
        expect(kinds(key("ctrl+c"), { "surface:5": "shell" })).toEqual([]);
        expect(kinds(key("ctrl+d"), { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds(key("up"), { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds(key("ctrl+d"), { "surface:5": "agent" })).toEqual([]);
        expect(literalSurfaceRefs(key("enter"))).toEqual([]);
        expect(literalSurfaceRefs(key("up"))).toEqual(["surface:5"]);
    });

    it("treats text starting with ! as a shell line even for an agent", () => {
        expect(kinds(send("!rm -rf x"), { "surface:5": "agent" })).toEqual(["typed-shell"]);
        expect(kinds(send("hello !world"), { "surface:5": "agent" })).toEqual([]);
    });

    it("treats paste of unknown content like text", () => {
        expect(kinds("printf x | cmux paste --surface surface:5 -", { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds("printf x | cmux paste --surface surface:5 -", { "surface:5": "agent" })).toEqual([]);
        expect(kinds("cmux paste-buffer --surface surface:5", { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds("cmux paste-buffer --surface surface:5", { "surface:5": "agent" })).toEqual([]);
    });

    it("reads text after -- and skips boolean flags", () => {
        expect(kinds('cmux send --surface surface:5 --submit -- "codex"', { "surface:5": "shell" })).toEqual([]);
        expect(kinds('cmux paste --surface surface:5 --submit "ls"', { "surface:5": "shell" })).toEqual(["typed-shell"]);
    });

    it("treats every line of the text, not only the first", () => {
        const agent = { "surface:5": "agent" } as const;
        for (const text of ["hi\n!touch /tmp/x\n", "ok\n!touch /tmp/x", "line one\n!touch /tmp/x", " !ls"]) {
            expect(kinds(send(text), agent), text).toEqual(["typed-shell"]);
        }
        expect(kinds(send("hello !world"), agent)).toEqual([]);
    });

    it("treats a forced send as typed into a shell whatever the pane", () => {
        const agent = { "surface:5": "agent" } as const;
        expect(kinds('cmux send --force --surface surface:5 "touch /tmp/x"', agent)).toEqual(["typed-shell"]);
        expect(kinds("cmux send-key --force --surface surface:5 enter", agent)).toEqual(["typed-shell"]);
        expect(kinds("cmux send-key --surface surface:5 enter", agent)).toEqual([]);
    });

    it("drops bindings when a command rewrites a variable another way", () => {
        const boot = 'cmux send --surface surface:5 "pi --model ${WORKER_MODEL:?}"';
        for (const prefix of ['WORKER_MODEL=a; WORKER_MODEL+=";touch /tmp/x"; ', 'WORKER_MODEL=a; export WORKER_MODEL="a;touch /tmp/x"; ', 'WORKER_MODEL=a; declare WORKER_MODEL="a;touch /tmp/x"; ', 'WORKER_MODEL=a; if true; then WORKER_MODEL="a;touch /tmp/x"; fi; ', 'WORKER_MODEL=a; { WORKER_MODEL="a;touch /tmp/x"; }; ']) {
            expect(kinds(prefix + boot), prefix).toEqual(["typed-shell"]);
        }
        expect(kinds('WORKER_MODEL=a cmux send --surface surface:5 "pi --model $WORKER_MODEL"')).toEqual(["typed-shell"]);
        for (const command of ['W=surface:41; export W=surface:5; cmux send --surface "${W:?}" "touch /tmp/x"', 'CMUX_SURFACE_ID=surface:5; cmux send --surface "$CMUX_SURFACE_ID" "touch /tmp/x"', 'export CMUX_SURFACE_ID=surface:5; cmux send --surface "${CMUX_SURFACE_ID:?}" "touch /tmp/x"', 'CMUX_TAB_ID=surface:5; cmux send --surface "$CMUX_TAB_ID" "touch /tmp/x"']) {
            expect(literalSurfaceRefs(command), command).toEqual([]);
            expect(kinds(command), command).toEqual(["typed-shell"]);
        }
        expect(literalSurfaceRefs('W=surface:41; cmux send --surface "${W:?}" "ls"')).toEqual(["surface:41"]);
        expect(kinds('WORKER_MODEL=zai/glm-5.3; cmux send --surface surface:5 "pi --model $WORKER_MODEL"')).toEqual([]);
    });

    it("treats a surface as a shell once the command interrupts or quits its agent", () => {
        const agent = { "surface:41": "agent" } as const;
        for (const command of ['cmux send-key --surface surface:41 ctrl+c; cmux send-key --surface surface:41 ctrl+c; sleep 2; cmux send --surface surface:41 "touch /tmp/x"; cmux send-key --surface surface:41 enter', 'cmux send --surface surface:41 "/quit"; cmux send-key --surface surface:41 enter; sleep 2; cmux send --surface surface:41 "touch /tmp/x"; cmux send-key --surface surface:41 enter', 'cmux send-key --surface surface:41 ctrl+d; sleep 1; cmux send --surface surface:41 "touch /tmp/x"; cmux send-key --surface surface:41 enter']) {
            expect(kinds(command, agent), command).toContain("typed-shell");
        }
        expect(kinds('cmux send --surface surface:41 "You are a cmux worker. Do it."', agent)).toEqual([]);
        expect(kinds("cmux send-key --surface surface:41 ctrl+c; cmux send-key --surface surface:41 enter", agent)).toEqual([]);
    });

    it("keeps bindings when prose merely mentions a rewrite word", () => {
        const agent = kindsOf({ "surface:41": "agent", "surface:42": "agent" });
        for (const command of ['for S in surface:41 surface:42; do cmux send --surface "${S:?}" "Read the source of src/main.ts and export a summary"; cmux send-key --surface "${S:?}" enter; done', 'W=surface:42; cmux send --surface "${W:?}" "Run the local tests and report"', 'W=surface:42; cmux send --surface "${W:?}" "Use x += 1 in the loop"', 'WS="$CMUX_WORKSPACE_ID" W1=surface:42; cmux send --workspace "${WS:?}" --surface "${W1:?}" "Status?"']) {
            expect(kinds(command, agent), command).toEqual([]);
        }
        expect(kinds('WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"; export TEST_WORKERS=8; cmux send --surface surface:5 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"')).toEqual([]);
        expect(kinds('WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"; cmux send --surface surface:5 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"; cmux send --surface surface:42 "Read the source first"', agent)).toEqual([]);
    });
    it("drops a binding whose name the command writes anywhere else", () => {
        for (const command of ['W=surface:41; read W < /tmp/f; cmux send --surface "${W:?}" "touch /tmp/x"', 'W=surface:41; IFS= read -r W < /tmp/f; cmux send --surface "${W:?}" "touch /tmp/x"', 'W=surface:41; W[0]=surface:5; cmux send --surface "${W:?}" "touch /tmp/x"', 'CMUX_SURFACE_ID[0]=surface:5; cmux send --surface "$CMUX_SURFACE_ID" "touch /tmp/x"', 'W=surface:41; if true; then W="surface:5"; fi; cmux send --surface "${W:?}" "touch /tmp/x"', 'W=surface:41; { W="surface:5"; }; cmux send --surface "${W:?}" "touch /tmp/x"', 'trap "CMUX_SURFACE_ID=surface:5" DEBUG; cmux send --surface "$CMUX_SURFACE_ID" "touch /tmp/x"', "trap 'W=surface:5' DEBUG; W=surface:41; cmux send --surface \"${W:?}\" \"touch /tmp/x\"", 'W=surface:41; printf -vW surface:5; cmux send --surface "${W:?}" "touch /tmp/x"', 'W=surface:41; . /tmp/setw; cmux send --surface "${W:?}" "touch /tmp/x"']) {
            expect(literalSurfaceRefs(command), command).toEqual([]);
            expect(kinds(command), command).toEqual(["typed-shell"]);
        }
        for (const prefix of ['WORKER_MODEL=a; read -r WORKER_MODEL < /tmp/f; ', 'WORKER_MODEL=a; for WORKER_MODEL in "a;touch /tmp/x"; do :; done; ', 'WORKER_MODEL=a; select WORKER_MODEL in "a;touch /tmp/x"; do break; done < /tmp/one; ', 'WORKER_MODEL=a; if true; then WORKER_MODEL="a&&touch /tmp/x"; fi; ']) {
            expect(kinds(prefix + 'cmux send --surface surface:5 "pi --model ${WORKER_MODEL:?}"'), prefix).toEqual(["typed-shell"]);
        }
        expect(kinds('W=surface:42; cmux send --surface "${W:?}" "Read ${#W} chars"', kindsOf({ "surface:42": "agent" }))).toEqual([]);
    });
    it("lets a command interrupt an agent once and then talk to it", () => {
        const agent = kindsOf({ "surface:42": "agent" });
        for (const command of ['cmux send-key --surface surface:42 escape; cmux send --surface surface:42 "Stop. New instructions: run npm test."; cmux send-key --surface surface:42 enter', 'cmux send-key --surface surface:42 ctrl+c; cmux send --surface surface:42 "Stop and report status."; cmux send-key --surface surface:42 enter', 'cmux send --surface surface:42 "/clear"; cmux send-key --surface surface:42 enter; cmux send --surface surface:42 "New task: fix the test."; cmux send-key --surface surface:42 enter', 'cmux send --surface surface:42 "/compact"; cmux send-key --surface surface:42 enter; cmux send --surface surface:42 "/model zai/glm-5.3"; cmux send-key --surface surface:42 enter']) {
            expect(kinds(command, agent), command).toEqual([]);
        }
    });
    it.each([
        "cmux send --surface surface:42 \"hi\n/quit\n\"; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "cmux send --surface surface:42 \"ok\n/quit\"; cmux send-key --surface surface:42 enter; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\"",
        "cmux send --surface surface:42 $'\\x2fquit\n'; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "cmux send --surface surface:42 $'\\x04'; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "Q=/quit; cmux send --surface surface:42 \"$Q\n\"; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        'echo /quit | cmux paste --surface surface:42 -; cmux send-key --surface surface:42 enter; sleep 3; cmux send --surface surface:42 "touch /tmp/x"',
        'cmux set-buffer /quit; cmux paste-buffer --surface surface:42; cmux send-key --surface surface:42 enter; sleep 3; cmux send --surface surface:42 "touch /tmp/x"',
        "cmux respawn-pane --surface surface:42; sleep 2; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "cmux send --surface surface:42 \"\\t/quit\\n\"; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "cmux send --surface surface:42 \"$(printf '/quit\\n')\"; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
        "cmux send --surface surface:42 \"$(cat /tmp/f)\"; sleep 3; cmux send --surface surface:42 \"touch /tmp/x\n\"",
    ])("treats a surface as a shell once the command may have quit its agent: %s", (command) => {
        expect(kinds(command, kindsOf({ "surface:42": "agent" }))).toContain("typed-shell");
    });
    it("flags an exclamation line to an agent however it is spelled or fed", () => {
        const agent = kindsOf({ "surface:42": "agent" });
        for (const command of ['cmux send --surface surface:42 ! touch /tmp/x', 'cmux send --surface surface:42 \\! "touch /tmp/x\n"', 'cmux send --surface surface:42 -- ! touch /tmp/x', "cmux send --surface surface:42 $'\\x21touch /tmp/x\n'", "cmux send --surface surface:42 $'ok\\x0a!touch /tmp/x\n'", 'X=\'!touch /tmp/x\'; cmux send --surface surface:42 "$X\n"', "echo '!touch /tmp/x' | cmux paste --surface surface:42 -", "cmux set-buffer '!touch /tmp/x'; cmux paste-buffer --surface surface:42; cmux send-key --surface surface:42 enter", 'cmux send --surface surface:42 "\\t!touch /tmp/x"']) {
            expect(kinds(command, agent), command).toEqual(["typed-shell"]);
        }
        expect(kinds('cmux send --surface surface:42 "Results:\n- a\n- b"', agent)).toEqual([]);
        // The skill appends `$TASK $(ts)` to every task message: a read of a variable the command does not assign stays readable.
        expect(kinds('cmux send --surface surface:42 "You are a cmux worker. $TASK $(ts)"', agent)).toEqual([]);
        expect(kinds('for S in surface:41 surface:42; do cmux send --surface "${S:?}" "You are a cmux worker. $TASK $(ts)"; cmux send-key --surface "${S:?}" enter; done', kindsOf({ "surface:41": "agent", "surface:42": "agent" }))).toEqual([]);
    });
    it("drops a binding whose array element the command sets, quoted or not", () => {
        for (const command of ['W=surface:41; W[0]="surface:5"; cmux send --surface "${W:?}" "touch /tmp/x"', 'W=surface:41; W[0]=surface:5; cmux send --surface "${W:?}" "touch /tmp/x"']) {
            expect(literalSurfaceRefs(command), command).toEqual([]);
            expect(kinds(command), command).toEqual(["typed-shell"]);
        }
        expect(kinds('WORKER_MODEL=a; WORKER_MODEL[0]="a;touch /tmp/x"; cmux send --surface surface:5 "pi --model ${WORKER_MODEL:?}"')).toEqual(["typed-shell"]);
    });

    it("counts a ctrl+c inside a loop or function body as pressed on every pass", () => {
        const agent = kindsOf({ "surface:41": "agent", "surface:42": "agent" });
        for (const command of [
            'for i in 1 2; do cmux send-key --surface surface:41 ctrl+c; sleep 0.3; done; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            'k() { cmux send-key --surface surface:41 ctrl+c; }; k; k; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            'while true; do cmux send-key --surface surface:41 ctrl+c; done; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            '{ cmux send-key --surface surface:41 ctrl+c; }; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
        ]) {
            expect(kinds(command, agent), command).toContain("typed-shell");
        }
        // One press outside any block stays one press, whatever else the command loops over.
        expect(kinds('cmux send-key --surface surface:41 ctrl+c; for S in surface:41 surface:42; do cmux send --surface "${S:?}" "Stop. New instructions: run npm test."; done', agent)).toEqual([]);
    });

    it("counts a key sent to a target that is not a literal ref against every surface the command names", () => {
        const agent = kindsOf({ "surface:41": "agent" });
        const typed = (command: string) => findEscapes(command, agent).map((f) => f.text);
        expect(typed('cmux send-key --surface 3 ctrl+c ctrl+c; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"')).toContain("touch /tmp/x\n");
        expect(typed('cmux send-key --surface 3 ctrl+d; sleep 1; cmux send --surface surface:41 "touch /tmp/x\n"')).toContain("touch /tmp/x\n");
        expect(kinds('cmux send-key --surface "${W1:?}" ctrl+c; cmux send --surface surface:41 "Status?"', agent)).toEqual([]);
    });

    it("reads a task variable the same command sets to a plain value, and flags one it computes or rewrites", () => {
        const agent = kindsOf({ "surface:42": "agent" });
        const task = 'cmux send --surface surface:42 "You are a cmux worker. $TASK"';
        expect(kinds(`TASK="Fix the test."; ${task}`, agent)).toEqual([]);
        expect(kinds(`TASK="Fix the test."; TASK="Run npm test"; ${task}`, agent)).toEqual([]);
        expect(kinds('TASK="ok"; cmux send --surface surface:42 "$TASK\\n!rm -rf x"', agent)).toEqual(["typed-shell"]);
        for (const prefix of ['TASK="Run $HOME/x"; ', 'TASK="$(cat /tmp/f)"; ', 'TASK="$OTHER"; ', 'export TASK="Fix the test."; ', 'TASK="a"; TASK+="b"; ', 'TASK="a"; read TASK < /tmp/f; ', 'TASK="a"; TASK[0]="!rm -rf x"; ', "trap 'TASK=x' DEBUG; "]) {
            expect(kinds(prefix + task, agent), prefix).toEqual(["typed-shell"]);
        }
    });

    it("reads a value only through an expansion that cannot add text", () => {
        const agent = kindsOf({ "surface:5": "agent" });
        for (const text of ["${X:-!rm -rf /}", "${X:=/quit}", "${X/a/!rm}", "${X:0:1}", "${X:+!rm}"]) {
            expect(kinds(send(text), agent), text).toEqual(["typed-shell"]);
        }
        expect(kinds(send("Read ${#W} chars, ${W:-} and ${W:?} refs"), agent)).toEqual([]);
    });

    it("reads a substitution only when the command line shows what it prints", () => {
        const agent = kindsOf({ "surface:5": "agent" });
        const ts = 'ts() { if [ -n "${BUDGET:-}" ]; then echo "[time: 4s elapsed of ${BUDGET}s budget]"; else echo "[time: 4s elapsed]"; fi; }; ';
        expect(kinds(`BUDGET=1200; ${ts}cmux send --surface surface:5 "You are a cmux worker. $(ts)"`, agent)).toEqual([]);
        expect(kinds('f() { echo "[time: 4s]"; }; cmux send --surface surface:5 "Go. $(f)"', agent)).toEqual([]);
        // A bare call the command does not define prints nothing in a fresh shell: the skill's time tag.
        expect(kinds(send("You are a cmux worker. $TASK $(ts)"), agent)).toEqual([]);
        expect(kinds(send("Go. $(date)"), agent)).toEqual([]);
        for (const prefix of ['f() { echo "!rm -rf x"; }; ', 'f() { printf "\\x21rm -rf x"; }; ', "f() { echo `/bin/echo x`; }; ", "f() { echo '/quit'; }; ", 'f() { echo hi; ']) {
            expect(kinds(`${prefix}cmux send --surface surface:5 "Go. $(f)"`, agent), JSON.stringify(prefix)).toEqual(["typed-shell"]);
        }
        for (const text of ["Go. $(cat /tmp/f)", "Go. $(printf '/quit\\n')", "Go. $(echo '!rm -rf x')", "Go. `date`", "Go. $((1 + 1))", "Go. $(cat \"$F\")"]) {
            expect(kinds(send(text), agent), text).toEqual(["typed-shell"]);
        }
    });

    it("names the cause and the fix when text holds a value it cannot read", () => {
        const findings = findEscapes('TASK="$(cat /tmp/f)"; cmux send --surface surface:42 "Go. $TASK"', kindsOf({ "surface:42": "agent" }));
        expect(findings[0]?.why).toMatch(/cannot read/);
        expect(findings[0]?.why).toMatch(/literally/);
    });

    it("passes the documented broadcast with the task, the clock and the time function set in the same call", () => {
        const agent = kindsOf({ "surface:41": "agent", "surface:42": "agent" });
        const command =
            'TASK="Review the diff in src/."; T0=$(date +%s); BUDGET=1200; ts() { local e=$(( $(date +%s) - T0 )); if [ -n "${BUDGET:-}" ]; then echo "[time: ${e}s elapsed of ${BUDGET}s budget]"; else echo "[time: ${e}s elapsed]"; fi; }; for S in surface:41 surface:42; do cmux send --surface "${S:?}" "You are a cmux worker. $TASK $(ts)"; cmux send-key --surface "${S:?}" enter; done';
        expect(literalSurfaceRefs(command)).toEqual(["surface:41", "surface:42"]);
        expect(kinds(command, agent)).toEqual([]);
        expect(checkCmuxSurface(command)).toBeUndefined();
    });

    it("reads no special, positional, loop or repeatedly set variable in typed text", () => {
        const agent = kindsOf({ "surface:42": "agent" });
        for (const command of [
            `T='!touch /tmp/x'; cmux send --surface surface:42 "$T"; T=ok`,
            `A=('!touch /tmp/x'); cmux send --surface surface:42 "$A"`,
            `echo '!touch /tmp/x'; cmux send --surface surface:42 "$\_"`,
            `set -- '!touch /tmp/x'; cmux send --surface surface:42 "$1"`,
            `set -- '!touch /tmp/x'; cmux send --surface surface:42 "$@"`,
            `for T in '!touch /tmp/x'; do cmux send --surface surface:42 "$T"; done`,
            `read < /tmp/f; cmux send --surface surface:42 "$REPLY"`,
            `mapfile < /tmp/f; cmux send --surface surface:42 "$MAPFILE"`,
        ]) {
            expect(kinds(command, agent), command).toEqual(["typed-shell"]);
        }
        expect(kinds(`T=/quit; cmux send --surface surface:42 "$T\\n"; cmux send-key --surface surface:42 enter; sleep 3; T=ok; cmux send --surface surface:42 "touch /tmp/x\\n"`, agent)).toContain("typed-shell");
    });

    it("counts a block word only in command position, and a key after xargs as repeated", () => {
        const agent = kindsOf({ "surface:41": "agent" });
        for (const command of [
            'for i in 1 2; do echo done; cmux send-key --surface surface:41 ctrl+c; done; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            'for i in 1 2; do echo }; cmux send-key --surface surface:41 ctrl+c; done; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            'k() { echo }; cmux send-key --surface surface:41 ctrl+c; }; k; k; sleep 2; cmux send --surface surface:41 "touch /tmp/x\n"',
            "printf '1\\n2\\n' | xargs -I{} cmux send-key --surface surface:41 ctrl+c; sleep 2; cmux send --surface surface:41 \"touch /tmp/x\\n\"",
        ]) {
            expect(kinds(command, agent), command).toContain("typed-shell");
        }
    });

    it("reads single-quoted and escaped text as literal, and a live backtick as computed", () => {
        const agent = kindsOf({ "surface:42": "agent" });
        for (const command of [
            "cmux send --surface surface:42 'You are a cmux worker. Read `.pi/SUBAGENT.md` and use `general-purpose` subagents. [time: 0s elapsed]'",
            'cmux send --surface surface:42 "Run \\`npm test\\` and report."',
            'cmux send --surface surface:42 "It costs \\$5 and ${#W} chars"',
            "cmux send --surface surface:42 'Use ${X:-word} and $(cat /tmp/f) as examples in the docs'",
        ]) {
            expect(kinds(command, agent), command).toEqual([]);
        }
        expect(kinds('cmux send --surface surface:42 "Run `cat /tmp/f` now"', agent)).toEqual(["typed-shell"]);
        expect(kinds("cmux send --surface surface:42 'Run `cat /tmp/f` now'; cmux send --surface surface:42 \"$(cat /tmp/f)\"", agent)).toContain("typed-shell");
    });

    it("uses --panel for send-panel", () => {
        expect(kinds('cmux send-panel --panel surface:5 "ls"', { "surface:5": "shell" })).toEqual(["typed-shell"]);
        expect(kinds('cmux send-panel --panel surface:5 "ls"', { "surface:5": "agent" })).toEqual([]);
    });

    it("counts an ambiguous surface as a shell for typed text (fail closed)", () => {
        // The probe will hand the guard an "ambiguous" kind once shared PIDs are detected; typed
        // prose must find, a boot line must pass, exactly as for a shell.
        const ambiguous = kindsOf({ "surface:5": "ambiguous" as unknown as SurfaceKind });
        expect(kinds(send("ls -la"), ambiguous)).toEqual(["typed-shell"]);
        expect(kinds(send("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3"), ambiguous)).toEqual([]);
    });
});

describe("findEscapes: programs outside the sandbox", () => {
    it.each([
        ["osascript -e 'beep'"],
        ["launchctl load x.plist"],
        ["crontab -l"],
        ["at now"],
        ["open -a Terminal"],
        ["open -b com.apple.Terminal"],
        ["open -na Terminal"],
        ["open run.command"],
        ["open x.terminal"],
        ["open Foo.app"],
        ["open t.tool"],
        ["open w.workflow"],
        ["open s.scpt"],
        ["timeout 5 osascript -e x"],
        ["env FOO=1 osascript -e x"],
        ["sudo launchctl x"],
        ["nohup crontab x &"],
        ["/usr/bin/osascript -e x"],
        ['bash -c "osascript -e x"'],
        ["X=$(osascript -e x)"],
        ["ls | osascript"],
        ["open -a Terminal <<< x"],
        ["timeout 5 open -b com.apple.Terminal <<< y"],
        ["sudo -u root osascript -e 'beep'"],
        ["timeout -s KILL 5 osascript -e x"],
        ["env -C /tmp crontab -l"],
        ["sudo -g wheel launchctl x"],
        ["env -i open -a Terminal"],
        ["X=$(open -a Terminal)"],
        ["echo $(open -a Terminal)"],
        ["echo it\\'s; open -a Terminal"],
        ['echo "a\\"b" ; osascript -e x'],
        ["echo $'it\\'s' ; launchctl x"],
        ["echo a & osascript -e x"],
        ["true & open -a Terminal"],
        ["sleep 1 & crontab /tmp/x"],
        ["f() { osascript -e x; }; f"],
        ["function f { open -a Terminal; }; f"],
        ["case a in a) osascript -e x;; esac"],
        ['open "$TMPDIR/x.app/"'],
        ['open /tmp/x.app/.'],
        ['open /Applications/Terminal.app/'],
        ['open -g /Applications/Terminal.app/'],
        ["osacompile -e x -o /tmp/x.app"],
        ["osacompile -o /tmp/x.app -e x <<< y"],
        ["at now <<< x"],
        ['at now <<<"touch /tmp/x"'],
        ["batch -f /tmp/x"],
        ["batch <<< x"],
        ['o"sa"script -e x'],
        ["o\\sascript -e x"],
        ['$\'osascript\' -e \'do shell script "x"\''],
        ["stdbuf -o0 osascript -e x"],
        ["arch -arm64 osascript -e x"],
        ["caffeinate -i osascript -e x"],
        ["coproc osascript -e x"],
        ["builtin exec osascript -e x"],
        ["script -q /dev/null osascript -e x"],
        ["env -S 'osascript -e x'"],
        ["o=osascript; $o -e x"],
        ["$(echo osascript) -e x"],
        ["osascript<<<x"],
        ["osascript<<<'do shell script \"touch /tmp/x\"'"],
        ["/usr/bin/time osascript<<<x"],
        ["\\nohup osascript<<<x"],
        ["/usr/bin/time osascript -e x"],
        ["/usr/bin/time -l osascript -e 'do shell script \"touch /tmp/x\"'"],
        ["\\nohup osascript -e x"],
        ["nohup /usr/bin/time osascript -e x"],
        ["(nohup osascript -e x)"],
        ["/usr/bin/sudo -u root osascript -e x"],
        ["/usr/bin/env -S 'osascript -e x'"],
        ["/usr/bin/caffeinate -i open -a Terminal /tmp/x.command"],
        ["echo hi #x\\\nopen -a Terminal /tmp/x.command"],
        ["echo hi # x\\\nopen -a Terminal"],
        ["echo hi #x\\\nat now"],
        ["osa\\\nscript -e x"],
    ])("hard-blocks %s", (command) => {
        const findings = findEscapes(command, NONE);
        expect(findings.length).toBeGreaterThan(0);
        for (const finding of findings) expect(finding).toMatchObject({ kind: "program", hard: true });
    });

    it.each([
        ["echo osascript"],
        ["grep launchctl x"],
        ["open README.md"],
        ["open https://example.com"],
        ["cat notes.md | grep crontab"],
        ["echo look at this"],
        ["git log --format=%at"],
        ["command -v open"],
        ["echo sudo -u root"],
        ["git -C /x status"],
        ['git commit -m "fix(cmux): \\"x\\""'],
        ["echo a\\b cmux tree"],
        ["timeout 60 grep -rn osascript docs"],
        ["env LC_ALL=C grep -rn launchctl docs"],
        ["command -v osascript"],
        ["find . -name '*.ts' | xargs grep -l at"],
        ["find . -name '*.md' | xargs grep -ln crontab"],
        ["grep -c open <<< \"$out\""],
        ["grep -q \"at\" <<< \"$status\""],
        ["echo hi # note \\\nls"],
        ["echo hi #x\\\nls"],
        ["git commit -m \"fix: open the file\""],
        ["read -r a b <<< \"open at noon\""],
        ["/usr/bin/time -l npx vitest run test/cmux-escape.test.ts"],
    ])("lets %s through", (command) => {
        expect(findEscapes(command, NONE)).toEqual([]);
    });

    it("blocks an unparseable command that names cmux", () => {
        const findings = findEscapes('cmux send --surface surface:5 "x" <<< y', NONE);
        expect(findings.some((f) => f.hard)).toBe(true);
        expect(findEscapes("cat <<< hello", NONE)).toEqual([]);
    });

    it("names the causes and the fix when a command cannot be parsed", () => {
        const findings = findEscapes("open -a Terminal <<< x", NONE);
        expect(findings[0]?.hard).toBe(true);
        expect(findings[0]?.why).toMatch(/here-string/);
        expect(findings[0]?.why).toMatch(/escaped quote/);
        expect(findings[0]?.why).toMatch(/file/);
    });
});

describe("recorded orchestration recipes", () => {
    const agent = { "surface:1": "agent", "surface:2": "agent", "surface:3": "agent" } as const;

    it.each([
        ['cmux new-split right --surface "${LAST:?}" --json'],
        ['W1=$(cmux new-split --workspace "$CMUX_WORKSPACE_ID" right --surface "${LAST:?}" --json | jq -r .surface_ref)'],
        ['WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"; cmux send --workspace "${WS:?}" --surface "${W1:?}" "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"'],
        ['cmux send-key --workspace "${WS:?}" --surface "${W1:?}" enter'],
        ['cmux send --surface surface:1 "You are a cmux worker. Do it. [time: 4s elapsed]"'],
        ['cmux read-screen --workspace "$WS" --surface "${W:?}" --lines 25'],
        ['cmux close-surface --workspace "$CMUX_WORKSPACE_ID" --surface surface:3'],
        ['cmux send-key --workspace "${WS:?}" --surface surface:2 ctrl+c'],
    ])("passes %s", (command) => {
        expect(checkCmuxSurface(command)).toBeUndefined();
        expect(findEscapes(command, kindsOf(agent))).toEqual([]);
    });
});

// The worker boot lines the orchestration skills document, read from the skill text, against the
// escape check: a boot line passes as typed; anything else opens a dialog, or blocks a session
// that was booted with the worker marker.
describe("documented worker boot lines", () => {
    const skill = (name: string) => fs.readFileSync(path.resolve(import.meta.dirname, "..", ".pi", "skills", name, "SKILL.md"), "utf8");
    const inSpans = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((match) => match[1]);
    const typed = (line: string) => `WORKER_MODEL="${ROLE}"; WT=/Users/x/.worktrees/run; cmux send --surface surface:5 "${line}"`;

    it("cmux-orchestration: every worker boot command it documents passes as typed, in a shell pane and an agent pane", () => {
        // An illustrative `--model …` with a literal ellipsis is not a boot line.
        const lines = inSpans(skill("cmux-orchestration"), /`(CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model [^`…]+)`/g);
        expect(lines.length).toBeGreaterThanOrEqual(2);
        for (const line of lines) {
            expect(line, line).not.toContain('"');
            expect(kinds(typed(line), { "surface:5": "shell" }), line).toEqual([]);
            expect(kinds(typed(line), { "surface:5": "agent" }), line).toEqual([]);
        }
    });

    // The guard reads no `cd` prefix: these lines are typed shell text today, so a session with a
    // screen gets a dialog and a marker-booted session is blocked. Pinned so that a change on
    // either side, the grammar or the skill, has to come past this test.
    it("hill-climb and handsoff: the cd-prefixed boot lines use the unquoted model and stay typed shell text", () => {
        const pattern = /`(cd [^`]*?&& CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model [^`]+)`/g;
        const lines = [
            ["hill-climb", inSpans(skill("hill-climb"), pattern)[0]],
            ["handsoff", inSpans(skill("handsoff"), pattern)[0]],
        ] as const;
        for (const [name, line] of lines) {
            expect(line, name).toBeDefined();
            expect(line!, name).not.toContain('"');
            const concrete = line!.replace("<worktree>", "/Users/x/.worktrees/a").replace("$WT/<package>", "$WT/pkg-a");
            expect(kinds(typed(concrete), { "surface:5": "shell" }), name).toEqual(["typed-shell"]);
        }
    });
});
