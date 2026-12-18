import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import toolGuards from "../.pi/extensions/tool-guards.ts";
import { checkCmuxSurface } from "../.pi/extensions/lib/cmux-guard.ts";
import { isReadonlySession, readonlyBashViolation } from "../.pi/extensions/lib/tool-guards.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

function setup() {
    const pi = createFakePi();
    toolGuards(asExtensionAPI(pi));
    const ctx = { cwd: process.cwd(), hasUI: false, abort: vi.fn() };

    async function fire(event: string, payload: unknown) {
        for (const handler of pi.handlers.get(event) ?? []) {
            const result = await handler(payload, ctx);
            if (result) return result;
        }
        return undefined;
    }

    /** Runs one call: the tool_call verdict, then (if it ran) its tool_result. */
    async function run(toolName: string, input: Record<string, unknown>, resultText: string, isError = false) {
        const verdict = await fire("tool_call", { toolCallId: "c", toolName, input });
        if (verdict?.block) return verdict;
        await fire("tool_result", { toolCallId: "c", toolName, input, content: [{ type: "text", text: resultText }], isError });
        return undefined;
    }

    return { ctx, fire, run };
}

// Real dispatch from a saved session: a heredoc script next to cmux send-key with plain variables.
const HEREDOC_DISPATCH = `WS=workspace:1000000003; W1=surface:1000000022
cmux send-key --workspace $WS --surface $W1 ctrl+c; sleep 1; cmux send-key --workspace $WS --surface $W1 ctrl+c; sleep 2
python3 - <<'E'
import os,re
s=open(os.environ['TMPDIR']+'/pi-raw-grunt.txt','rb').read().decode('utf8','replace')
i=s.find('The user is asking')
print(repr(s[i-200:i+120]))
E`;

// Real loop from a saved session: one grep script, re-run 34 times with the same output.
const GREP_LOOP_COMMAND =
    "cd /Users/alice/Projects/acme/example/shop/application\necho \"=== AC3: Documented filter params vs backoffice-sent (research \u00a75) ===\"\necho \"\"\necho \"--- /internal/contracts (backoffice sends 17 keys) ---\"\ngrep -o \"filters\\[[a-zA-Z]*\\]\" src/Infrastructure/Controller/Internal/GetAllContractsController.php | sort -u\necho \"\"\necho \"--- /internal/xml-files (backoffice sends 8 keys) ---\"\ngrep -o \"filters\\[[a-zA-Z]*\\]\" src/Infrastructure/Controller/Internal/GetXmlExportedFilesController.php | sort -u";
const GREP_LOOP_RESULT =
    "=== AC3: Documented filter params vs backoffice-sent (research \u00a75) ===\n\n--- /internal/contracts (backoffice sends 17 keys) ---\nfilters[buyer]\nfilters[end]\n\n--- /internal/xml-files (backoffice sends 8 keys) ---\nfilters[from]\nfilters[partnerSlug]\nfilters[to]\n";

// Real loop from the same session: a wrong flag, re-run 22 times with the same error.
// The recorded literal workspace ref is now stopped by the cmux guard at call one, so the replay uses the caller's own.
const SPLIT_LOOP_RECORDED = "cmux new-split --direction right --workspace workspace:1000110016 --label verify-internal-openapi-r2 2>&1";
const SPLIT_LOOP_COMMAND = SPLIT_LOOP_RECORDED.replace("workspace:1000110016", '"$CMUX_WORKSPACE_ID"');
const SPLIT_LOOP_RESULT = "Error: new-split requires a direction\n\n\nCommand exited with code 1";

describe("tool-guards: repeat guard", () => {
    it("item 6: never blocks the sanctioned poll, however often it repeats", async () => {
        // The skill tells the caller to call `wait` again on a timeout, so a third identical
        // wait is the documented polling pattern, not a loop. Every other tool still blocks.
        const { run } = setup();
        const wait = { verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 60 };
        for (let attempt = 1; attempt <= 5; attempt++) {
            expect(await run("cmux_orchestrate", wait, "status: timeout"), `wait ${attempt}`).toBeUndefined();
        }
        // Alternating the poll with another verb stays allowed too.
        expect(await run("cmux_orchestrate", { verb: "read-screen", surface: "surface:6" }, "Working…")).toBeUndefined();
        expect(await run("cmux_orchestrate", wait, "status: timeout")).toBeUndefined();
    });

    it("item 6: a non-wait cmux verb keeps the guard", async () => {
        const { run } = setup();
        const read = { verb: "read-screen", surface: "surface:6" };
        expect(await run("cmux_orchestrate", read, "same")).toBeUndefined();
        expect(await run("cmux_orchestrate", read, "same")).toBeUndefined();
        expect((await run("cmux_orchestrate", read, "same"))?.block).toBe(true);
    });

    it("blocks the third identical call after two identical results, without aborting", async () => {
        const { ctx, run } = setup();
        expect(await run("bash", { command: "ls" }, "a")).toBeUndefined();
        expect(await run("bash", { command: "ls" }, "a")).toBeUndefined();

        const third = await run("bash", { command: "ls" }, "a");

        expect(third?.block).toBe(true);
        expect(third?.reason).toMatch(/^\[LOOP\]/);
        expect(third?.terminate).toBe(false);
        expect(ctx.abort).not.toHaveBeenCalled();
    });

    it("tells the user why the run was aborted", async () => {
        const { ctx, run } = setup();
        const notify = vi.fn();
        Object.assign(ctx, { hasUI: true, ui: { notify } });
        for (let i = 0; i < 4; i++) await run("bash", { command: "ls" }, "a");

        expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^\[LOOP\]/), "error");
    });

    it("aborts the run when the blocked call is issued again", async () => {
        const { ctx, run } = setup();
        await run("bash", { command: "ls" }, "a");
        await run("bash", { command: "ls" }, "a");
        await run("bash", { command: "ls" }, "a");

        const fourth = await run("bash", { command: "ls" }, "a");

        expect(fourth?.block).toBe(true);
        expect(fourth?.terminate).toBe(true);
        expect(ctx.abort).toHaveBeenCalledTimes(1);
    });

    it("never blocks a poll whose result changes", async () => {
        const { run } = setup();
        for (let i = 0; i < 6; i++) {
            expect(await run("bash", { command: "sleep 60; cmux read-screen --surface surface:1" }, `screen ${i}`)).toBeUndefined();
        }
    });

    it("treats a different error flag as a different result", async () => {
        const { run } = setup();
        await run("bash", { command: "make" }, "out", false);
        await run("bash", { command: "make" }, "out", true);
        expect(await run("bash", { command: "make" }, "out", true)).toBeUndefined();
    });

    it("matches input regardless of key order", async () => {
        const { run } = setup();
        await run("read", { path: "a.ts", offset: 1 }, "x");
        await run("read", { offset: 1, path: "a.ts" }, "x");
        expect((await run("read", { path: "a.ts", offset: 1 }, "x"))?.block).toBe(true);
    });

    it("starts the streak again after a different call", async () => {
        const { run } = setup();
        await run("bash", { command: "ls" }, "a");
        await run("bash", { command: "ls" }, "a");
        await run("bash", { command: "pwd" }, "/x");
        expect(await run("bash", { command: "ls" }, "a")).toBeUndefined();
        expect(await run("bash", { command: "ls" }, "a")).toBeUndefined();
    });

    it("resets when the run settles, not when a new agent turn starts", async () => {
        const { fire, run } = setup();
        await run("bash", { command: "ls" }, "a");
        await run("bash", { command: "ls" }, "a");
        await fire("agent_start", { type: "agent_start" });
        expect((await run("bash", { command: "ls" }, "a"))?.block).toBe(true);

        await fire("agent_settled", { type: "agent_settled", aborted: true });
        expect(await run("bash", { command: "ls" }, "a")).toBeUndefined();
    });

    it.each([
        ["grep loop", GREP_LOOP_COMMAND, GREP_LOOP_RESULT, false],
        ["new-split loop", SPLIT_LOOP_COMMAND, SPLIT_LOOP_RESULT, true],
    ])("stops the real %s at call four", async (_name, command, result, isError) => {
        const { ctx, run } = setup();
        const verdicts = [];
        for (let i = 0; i < 6 && !ctx.abort.mock.calls.length; i++) {
            verdicts.push(await run("bash", { command }, result, isError));
        }

        expect(verdicts.slice(0, 2)).toEqual([undefined, undefined]);
        expect(verdicts[2]?.block).toBe(true);
        expect(verdicts[3]?.terminate).toBe(true);
        expect(verdicts).toHaveLength(4);
    });
});

describe("tool-guards: cmux target guard", () => {
    async function bash(command: string) {
        const { fire } = setup();
        return fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command } });
    }

    it("blocks the real misfire: variables from an earlier bash call", async () => {
        const verdict = await bash('cmux send --workspace "$WS" --surface "$W" "task"');

        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX\]/);
        expect(verdict?.reason).toMatch(/fresh shell/);
        expect(verdict?.reason).toContain("${W:?}");
    });

    it("blocks a missing surface and names the caller's own pane as the default", async () => {
        const verdict = await bash('cmux send "hello"');

        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toContain("$CMUX_SURFACE_ID");
    });

    it.each([
        ['cmux send --surface "" hi'],
        ['cmux send-key --surface surface:3 --workspace "" enter'],
        ['W=$(cmux new-split right --json | jq -r .surface_ref); cmux send --surface "$W" hi'],
        ['cmux send --surface "$1" hi'],
        ['cmux send --surface "$(cmux identify)" hi'],
        ['cmux send --workspace "$WS" --surface surface:3 hi'],
        ['cmux send --surface=$W hi'],
        [HEREDOC_DISPATCH],
        ["cat > t.md <<'EOF'\nno end tag\ncmux send --surface surface:3 go"],
        ["cat > t.md <<'EOF'\ncmux send --surface $W go\nEOF\ncmux send --surface surface:3 go"],
        ['timeout 5 cmux send --surface "$W" hi'],
        ['sudo cmux send --surface "$W" hi'],
        ['command cmux send --surface "$W" hi'],
        ['\\cmux send --surface "$W" hi'],
        ['(cmux send --surface "$W" hi)'],
        ['OUT=$(cmux send --surface "$W" hi)'],
        ['FOO=1 cmux send --surface "$W" hi'],
        ['xargs cmux send --surface "$W"'],
        ['if cmux send --surface "$W" hi; then :; fi'],
        ['bash -c "cmux send --surface $W hi"'],
        ['cmux send --surface surface:1 a & cmux send --surface "$W" b'],
        ['echo hi & cmux send --surface "$W" b'],
        ['cmux send --surface `cat ref.txt` hi'],
        ['cmux send --surface surface:1 --surface "$W" hi'],
        ['cmux \\\n  send --surface "$W" hi'],
        ['cmux paste --surface "$W" x'],
        ["cmux paste x"],
        ["cmux paste-buffer --name b"],
        ['cmux send-panel --panel "$P" x'],
        ["cmux send-key-panel enter"],
        ['cmux paste --surface surface:1 --window "$WIN" x'],
        ['printf x | cmux paste --surface "$W" -'],
        ["cmux --id-format refs paste x"],
        ["cmux --json send x"],
        ['cmux --socket /s send --surface "$W" x'],
        ["cmux paste -- --surface surface:2"],
        ['echo "$(cmux paste x)"'],
        ['X="$(cmux send x)"'],
        ['cmux send --surface surface:2 "$(cmux paste x)"'],
        ['"cmux" paste x'],
        ["'cmux' paste x"],
        ["c\\mux paste x"],
        ["cmux $(echo send) x"],
        ['cmux "$VERB" --surface surface:1 x'],
    ])("blocks an untraceable target: %s", async (command) => {
        expect((await bash(command))?.block).toBe(true);
    });

    it.each([
        ["cmux send --surface surface:12 hi"],
        ['cmux send --surface "${W:?}" hi'],
        ['cmux send --surface "${W:?worker surface missing}" hi'],
        ['cmux send --surface "$CMUX_SURFACE_ID" hi'],
        ['cmux send --surface "${1:?}" hi'],
        ['cmux send --workspace "${WS:?}" --surface "${W1:?}" hi'],
        ['for S in $S1 $S2; do cmux send --surface "${S:?}" "task"; cmux send-key --surface "${S:?}" enter; done'],
        [HEREDOC_DISPATCH.replaceAll("$WS", "workspace:1000000003").replaceAll("$W1", "surface:1000000022")],
        ["/Applications/cmux.app/Contents/Resources/bin/cmux send --surface surface:4 hi"],
        ['timeout 5 cmux send --surface "${W:?}" hi'],
        ['cmux send --workspace "${WS:?}" \\\n  --surface "${W1:?}" "task"'],
        ['cmux send --surface surface:3 "later run: cmux send --surface $W"'],
        ['cmux paste --surface "${W:?}" --submit x'],
        ['cmux send-panel --panel surface:2 "echo hi\\n"'],
        ["printf x | cmux paste --surface surface:3 -"],
        ["cmux --id-format refs send --surface surface:3 x"],
        ['cmux paste --surface surface:2 -- --surface "$W"'],
        ['cmux send --surface surface:2 "built on $(date)"'],
        ['echo "$(cmux send --surface surface:2 x)"'],
        ["timeout 10 cmux send --help 2>&1 | head -40"],
        ["cmux paste --help"],
        ["for v in paste paste-buffer send-panel; do cmux $v --help | head -5; done"],
    ])("allows a safe target: %s", (command) => {
        // The target rule only; what the text would run is the escape guard's question.
        expect(checkCmuxSurface(command)).toBeUndefined();
    });

    it.each([["ls -la"], ["echo cmux send x"], ['cmux read-screen --surface "$W" --lines 20'], ["cmux new-split right --surface surface:1"]])(
        "ignores a command that does not type into a pane: %s",
        async (command) => {
            expect(await bash(command)).toBeUndefined();
        },
    );

    it.each([
        ['cmux new-split --workspace "$WS" right --surface "$LAST" --json'],
        ['W1=$(cmux new-split right --json | jq -r .surface_ref); cmux new-split --workspace "${WS:?}" down --surface "$W1"'],
        ['cmux new-pane --workspace "$WS" --type terminal --direction right --focus false'],
        ['cmux new-surface --pane "$P" --type terminal'],
        ['cmux new-split right --window "$WIN"'],
        ['cmux new-split --workspace "" right'],
        ['cmux new-workspace --name "grill" --cwd "$PWD" --command "pi --no-session" --focus false'],
        ['cmux workspace create --name "pi-team" --cwd "$PWD" --layout "$LAYOUT"'],
        ['timeout 5 cmux --id-format refs new-workspace'],
        ['cmux new-split --workspace "${WS:?}" right --surface "${LAST:?}" --json'],
        ['cmux new-pane --workspace "${WS:?}" --type browser --url https://example.com --focus false'],
        ["cmux new-split right --workspace workspace:2"],
        ["cmux new-split right --window window:1"],
        ['cmux new-split --workspace "$CMUX_WORKSPACE_IDX" right'],
        ["cmux workspace --window window:1 create"],
        ["cmux workspace --json create"],
        ["cmux new-workspace --name --help"],
        ['bash -lc "cmux new-workspace"'],
        ['eval "cmux new-workspace"'],
        ["cmux move-tab-to-new-workspace --surface surface:3"],
        ["cmux new-window"],
        ["cmux ssh host"],
        ["cmux mosh host"],
        ["cmux ."],
        ["cmux /tmp"],
        ["cmux move-surface --surface surface:1 --pane pane:9"],
        ["cmux split-off --surface surface:3 right --workspace workspace:2"],
        ["cmux drag-surface-to-split --surface surface:3 right --workspace workspace:2"],
        ["cmux browser open https://example.com --workspace workspace:2"],
        ["cmux markdown open notes.md --workspace workspace:2"],
        ["cmux open notes.md --workspace workspace:2"],
        ["cmux diff --staged --workspace workspace:2"],
        ["cmux ssh-session-attach --session-id 1 --workspace workspace:2"],
        ["cmux tab-action --action move-to-new-workspace --surface surface:3"],
        ["cmux tab-action --action new-terminal-right --workspace workspace:3"],
        ["cmux browser open-split https://example.com --workspace workspace:2"],
        ["cmux browser new https://example.com --window window:2"],
        ["cmux join-pane --target-pane pane:9 --surface surface:4"],
        ["cmux swap-pane --pane pane:1 --target-pane pane:9"],
        ["cmux break-pane --surface surface:4"],
        ["cmux rpc workspace.create {}"],
        ["cmux vm open dev"],
        ["cmux tmux attach foo"],
        ["cmux local-tmux attach foo"],
        ["cmux recover --session abc"],
        ["cmux restore-session"],
        ["cmux vault fork --agent a --session s --turn 3 --open"],
        ["cmux session move id --to host"],
        ["cmux move-workspace-to-window --workspace workspace:2 --window window:2"],
        ["timeout 5 cmux ."],
        ["env FOO=1 cmux ~/projects/app"],
    ])("blocks a pane that may open outside the caller's workspace: %s", async (command) => {
        const verdict = await bash(command);
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX\]/);
    });

    it.each([
        ["cmux new-split right"],
        ['cmux new-split right --surface "$CMUX_SURFACE_ID" --json'],
        ['cmux new-split --workspace "$CMUX_WORKSPACE_ID" right --surface "${LAST:?}" --json'],
        ['cmux new-split --workspace "$CMUX_WORKSPACE_ID" down --surface surface:12'],
        ['cmux new-pane --workspace "${CMUX_WORKSPACE_ID}" --type browser --url https://example.com --focus false'],
        ["cmux new-surface --pane pane:3 --type terminal"],
        ["cmux split-off --surface surface:3 right"],
        ["cmux open notes.md"],
        ["cmux markdown open notes.md"],
        ["cmux browser open https://example.com"],
        ["cmux diff --staged"],
        ["cmux workspace list --json"],
        ["cmux tree --workspace workspace:2"],
        ['cmux send --surface "$CMUX_PANEL_ID" x'],
        ['grep -rln "cmux" .pi/extensions .pi/local-packages'],
        ["cmux tab-action --action rename --tab tab:3 --title review"],
        ["cmux browser snapshot --surface surface:3"],
        ["cmux vault fork --agent a --session s --turn 3"],
        ["cmux session list"],
        ["timeout 5 grep cmux ./notes.md"],
        ['grep -n "cmux" ./SKILL.md | head -20'],
        ["cmux new-workspace --help"],
        ["cmux workspace list"],
        ['cmux workspace close --workspace "$WS"'],
    ])("allows a pane that stays in the caller's workspace: %s", async (command) => {
        expect(await bash(command)).toBeUndefined();
    });

    it("names the split recipe when a new workspace is blocked", async () => {
        const verdict = await bash("cmux new-workspace --name x");
        expect(verdict?.reason).toContain('cmux new-split right --surface "$CMUX_SURFACE_ID"');
    });

    it("stops the recorded new-split loop at its first call", async () => {
        expect((await bash(SPLIT_LOOP_RECORDED))?.block).toBe(true);
    });

    it("names the caller's workspace when a split targets another one", async () => {
        const verdict = await bash("cmux new-split right --workspace workspace:2");
        expect(verdict?.reason).toContain('--workspace "$CMUX_WORKSPACE_ID"');
    });
});

describe("tool-guards: cmux escape guard", () => {
    const TABLE = [
        ["0", "0", "2", "surface", "surface:5", "pane:1", "worker"],
        ["0", "0", "1", "process", "10", "surface:5", "node"],
        ["0", "0", "1", "surface", "surface:6", "pane:2", "bare"],
        ["0", "0", "1", "process", "20", "surface:6", "zsh"],
    ]
        .map((row) => row.join("\t"))
        .join("\n");
    const NEW_SPLIT_COMMAND = 'cmux new-split right --command "touch /tmp/x"';

    type Setup = { hasUI: boolean; answer?: string; table?: { stdout: string; code: number } | Error; tools?: string[]; toolName?: string };

    function escapeSetup(options: Setup) {
        const pi = createFakePi();
        pi.activeTools.push(...(options.tools ?? []));
        const exec = vi.fn(async () => {
            if (options.table instanceof Error) throw options.table;
            return { stdout: options.table?.stdout ?? TABLE, stderr: "", code: options.table?.code ?? 0, killed: false };
        });
        pi.exec = exec;
        toolGuards(asExtensionAPI(pi));
        const ui = createFakeUi();
        ui.select.mockResolvedValue(options.answer as never);
        const ctx = { cwd: process.cwd(), hasUI: options.hasUI, ui, abort: vi.fn() };
        const call = async (command: unknown) => {
            for (const handler of pi.handlers.get("tool_call") ?? []) {
                const result = await handler({ toolCallId: "c", toolName: options.toolName ?? "bash", input: { command } }, ctx);
                if (result) return result;
            }
            return undefined;
        };
        return { call, exec, ui };
    }

    let savedMarker: string | undefined;
    let savedSpawned: string | undefined;
    let savedLead: string | undefined;
    beforeEach(() => {
        savedMarker = process.env.CMUX_PI_HOOKS_DISABLED;
        delete process.env.CMUX_PI_HOOKS_DISABLED;
        savedSpawned = process.env.PI_AGENT_SPAWNED;
        delete process.env.PI_AGENT_SPAWNED;
        savedLead = process.env.CMUX_PI_LEAD;
        delete process.env.CMUX_PI_LEAD;
    });
    afterEach(() => {
        if (savedMarker === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
        else process.env.CMUX_PI_HOOKS_DISABLED = savedMarker;
        if (savedSpawned === undefined) delete process.env.PI_AGENT_SPAWNED;
        else process.env.PI_AGENT_SPAWNED = savedSpawned;
        if (savedLead === undefined) delete process.env.CMUX_PI_LEAD;
        else process.env.CMUX_PI_LEAD = savedLead;
    });

    it("blocks a non-text command", async () => {
        const verdict = await escapeSetup({ hasUI: false }).call(["cmux", "popup"]);
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX-ESCAPE\]/);
        expect(verdict?.reason).toContain("NEEDS_HUMAN");
    });

    it("names a failed pane probe in the reason", async () => {
        const verdict = await escapeSetup({ hasUI: false, table: { stdout: "", code: 1 } }).call('cmux send --surface surface:5 "hello"');
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toContain("cmux top");
        expect(verdict?.reason).toMatch(/failed|could not/);
    });

    it("prefixes every block reason with the marker and the route", async () => {
        const { call } = escapeSetup({ hasUI: false });
        for (const command of [NEW_SPLIT_COMMAND, 'cmux send --surface surface:6 "ls -la"', 'cmux send --surface surface:5 "pi --no-session --no-sandbox"', "cmux hooks install", "osascript -e 'beep'"]) {
            const verdict = await call(command);
            expect(verdict?.block, command).toBe(true);
            expect(verdict?.reason, command).toMatch(/^\[CMUX-ESCAPE\]/);
            expect(verdict?.reason, command).toContain("run_outside_sandbox");
        }
    });

    it("blocks a command that cmux starts when no human can answer", async () => {
        const { call, ui } = escapeSetup({ hasUI: false });
        const verdict = await call(NEW_SPLIT_COMMAND);

        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX-ESCAPE\]/);
        expect(verdict?.reason).toContain("NEEDS_HUMAN");
        expect(verdict?.reason).toContain("run_outside_sandbox");
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("names the tool as the route only when it is active", async () => {
        const off = await escapeSetup({ hasUI: false }).call(NEW_SPLIT_COMMAND);
        const on = await escapeSetup({ hasUI: false, tools: ["run_outside_sandbox"] }).call(NEW_SPLIT_COMMAND);

        expect(off?.reason).toMatch(/Ask the user to run it/);
        expect(on?.reason).toContain("Use the run_outside_sandbox tool");
        expect(on?.reason).not.toMatch(/Ask the user to run it/);
    });

    it("asks the human once with the exact command and lets one yes through", async () => {
        const { call, ui } = escapeSetup({ hasUI: true, answer: "Allow once" });

        expect(await call(NEW_SPLIT_COMMAND)).toBeUndefined();
        expect(ui.select).toHaveBeenCalledTimes(1);
        const [title, options, config] = ui.select.mock.calls[0] as unknown as [string, string[], { timeout?: number } | undefined];
        expect(title).toContain("touch /tmp/x");
        expect(title).toContain(NEW_SPLIT_COMMAND);
        expect(options).toEqual(["Allow once", "No"]);
        expect(config?.timeout).toBeUndefined();
    });

    it("blocks as declined on No and as NEEDS_HUMAN on no answer", async () => {
        const no = await escapeSetup({ hasUI: true, answer: "No" }).call(NEW_SPLIT_COMMAND);
        const silent = await escapeSetup({ hasUI: true }).call(NEW_SPLIT_COMMAND);

        expect(no?.block).toBe(true);
        expect(no?.reason).toContain("declined");
        expect(no?.reason).not.toContain("NEEDS_HUMAN");
        expect(silent?.block).toBe(true);
        expect(silent?.reason).toContain("NEEDS_HUMAN");
    });

    it("never opens a dialog for a worker, even with a screen", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const { call, ui } = escapeSetup({ hasUI: true, answer: "Allow once" });
        const verdict = await call(NEW_SPLIT_COMMAND);

        expect(verdict?.block).toBe(true);
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("never opens a dialog for a marker session, even with a screen", async () => {
        process.env.PI_AGENT_SPAWNED = "1";
        const { call, ui } = escapeSetup({ hasUI: true, answer: "Allow once" });
        const verdict = await call(NEW_SPLIT_COMMAND);

        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX-ESCAPE\]/);
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("never escape-checks the outside tool: a cmux command through it is gated and audited there", async () => {
        const { call, ui, exec } = escapeSetup({ hasUI: true, answer: "No", toolName: "run_outside_sandbox" });

        expect(await call(NEW_SPLIT_COMMAND)).toBeUndefined();
        expect(await call("cmux hooks install")).toBeUndefined();
        expect(ui.select).not.toHaveBeenCalled();
        expect(exec).not.toHaveBeenCalled();
    });

    it("never opens a dialog for a hard verb or program", async () => {
        const { call, ui } = escapeSetup({ hasUI: true, answer: "Allow once" });

        expect((await call("cmux hooks install"))?.block).toBe(true);
        expect((await call("osascript -e 'beep'"))?.block).toBe(true);
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("passes the documented boot line and its enter key with no probe", async () => {
        const { call, exec, ui } = escapeSetup({ hasUI: false });
        const boot = 'WORKER_MODEL="$(~/.pi/agent/bin/model-role -- implementation)"; cmux send --surface surface:6 "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model $WORKER_MODEL"';

        expect(await call(boot)).toBeUndefined();
        expect(await call("cmux send-key --surface surface:6 enter")).toBeUndefined();
        expect(exec).not.toHaveBeenCalled();
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("probes with cmux top and passes prose to an agent pane", async () => {
        const { call, exec } = escapeSetup({ hasUI: false });

        expect(await call('cmux send --workspace workspace:2 --surface surface:5 "You are a cmux worker. Do it."')).toBeUndefined();
        expect(exec).toHaveBeenCalledTimes(1);
        expect(exec).toHaveBeenCalledWith("cmux", ["top", "--all", "--processes", "--format", "tsv"], { timeout: 3000 });
    });

    it("blocks text typed into a pane that runs only a shell", async () => {
        const verdict = await escapeSetup({ hasUI: false }).call('cmux send --surface surface:6 "ls -la"');

        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[CMUX-ESCAPE\]/);
        expect(verdict?.reason).toContain("ls -la");
    });

    it.each([
        ["a failing exec", { stdout: "", code: 1 }],
        ["a thrown exec", new Error("timeout")],
        ["an unparseable table", { stdout: "not a table", code: 0 }],
    ])("fails closed on %s", async (_name, table) => {
        const verdict = await escapeSetup({ hasUI: false, table }).call('cmux send --surface surface:5 "hello"');

        expect(verdict?.block).toBe(true);
    });

    it("never probes when the text needs no pane kind", async () => {
        const { call, exec } = escapeSetup({ hasUI: false });

        expect(await call("cmux tree --all")).toBeUndefined();
        expect(await call('cmux send --surface "$CMUX_SURFACE_ID" "ls"')).toBeUndefined();
        expect(exec).not.toHaveBeenCalled();
    });
});

const READONLY_TOOLS = ["read", "bash", "grep", "find", "ls"];

function readonlySetup(tools: string[], toolName = "bash") {
    const pi = createFakePi();
    pi.setActiveTools(tools);
    toolGuards(asExtensionAPI(pi));
    const ctx = { cwd: process.cwd(), hasUI: false, abort: vi.fn() };
    return async (command: string) => {
        for (const handler of pi.handlers.get("tool_call") ?? []) {
            const result = await handler({ toolCallId: "c", toolName, input: { command } }, ctx);
            if (result) return result;
        }
        return undefined;
    };
}

// A real-world script shape: a python heredoc whose body holds quotes and parentheses.
const VISION_SCRIPT = String.raw`python3 - <<'PYEOF'
import base64, json, sys, urllib.request

IMAGE_PATH = "IMAGE_PATH"
MIME_TYPE = "MIME_TYPE"
CONTEXT_BLOCK = """
CONTEXT_BLOCK
"""

payload = {
    "model": "Ornith-1.5-9B-uncensored-MLX-8bit",
    "max_tokens": 2048,
    "temperature": 0,
    "messages": [
        {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": (
                        "You are a precise vision assistant. Analyze the attached image.\n\n"
                        + CONTEXT_BLOCK
                        + "\n\nAnswer the task above using ONLY what is visible in the image. "
                        "If asked to transcribe text, transcribe it verbatim. "
                        "If something asked about is not visible, say so explicitly."
                    ),
                },
                {
                    "type": "image_url",
                    "image_url": {
                        "url": "data:%s;base64,%s"
                        % (
                            MIME_TYPE,
                            base64.b64encode(open(IMAGE_PATH, "rb").read()).decode(),
                        )
                    },
                },
            ],
        }
    ],
}

req = urllib.request.Request(
    "http://localhost:1331/v1/chat/completions",
    data=json.dumps(payload).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req, timeout=300) as r:
    out = json.load(r)
print(out["choices"][0]["message"]["content"])
PYEOF`;

describe("tool-guards: read-only session bash", () => {
    it.each([
        "git init x",
        'rm -rf "$TMPDIR/x"',
        "echo a > f",
        'echo a > "$TMPDIR/evil"',
        "git -c core.pager=x log",
        "git branch foo",
        "find . -delete",
        "npm install",
    ])("blocks %s", async (command) => {
        const verdict = await readonlySetup(READONLY_TOOLS)(command);
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[READ-ONLY\]/);
        expect(verdict?.reason).toContain("$TMPDIR/pi-reports/");
    });

    it.each([
        "cat f | jq .",
        "git log -1",
        "git -C d log",
        "git diff HEAD -U1 -- a b",
        "rg -n x | head",
        "sed -n 1,40p f",
        "cmd 2>/dev/null",
        'echo a > "$TMPDIR/pi-reports/r.md"',
        VISION_SCRIPT,
    ])("allows %s", async (command) => {
        expect(await readonlySetup(READONLY_TOOLS)(command)).toBeUndefined();
    });

    it.each([
        ["write", ["read", "bash", "write", "edit"]],
        ["edit only", ["read", "bash", "edit"]],
    ])("leaves a session with %s alone", async (_name, tools) => {
        expect(await readonlySetup(tools)("git init x")).toBeUndefined();
    });

    it("run_outside_sandbox: a read-only session blocks a write outside $TMPDIR/pi-reports/ with [READ-ONLY]", async () => {
        const outside = readonlySetup([...READONLY_TOOLS, "run_outside_sandbox"], "run_outside_sandbox");
        const verdict = await outside("echo a > ~/.cache/evil");
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[READ-ONLY\]/);
        expect(await outside("echo ok")).toBeUndefined();
    });
});

describe("isReadonlySession", () => {
    it("is true for bash without write and edit", () => {
        expect(isReadonlySession(READONLY_TOOLS)).toBe(true);
    });
    it("is false once write or edit is active", () => {
        expect(isReadonlySession(["bash", "write"])).toBe(false);
        expect(isReadonlySession(["bash", "edit"])).toBe(false);
    });
    it("is false without bash", () => {
        expect(isReadonlySession(["read", "grep"])).toBe(false);
    });
});

describe("readonlyBashViolation", () => {
    const tmp = "/var/folders/x/T";
    const violation = (command: string) => readonlyBashViolation(command, tmp);

    it("checks a heredoc header", () => {
        expect(violation("cat > f <<'E'\nbody\nE")).toBeTruthy();
    });
    it("ignores a heredoc body", () => {
        expect(violation("python3 - <<'E'\nrm -rf /\nE")).toBeUndefined();
    });
    it("blocks a redirect with an unknown expansion", () => {
        expect(violation('echo a > "$HOME/x"')).toBeTruthy();
    });
    it("blocks a .. escape out of pi-reports", () => {
        expect(violation('echo a > "$TMPDIR/pi-reports/../x"')).toBeTruthy();
        expect(violation(`echo a > ${tmp}/pi-reports/../x`)).toBeTruthy();
    });
    it("allows a resolved pi-reports path and /dev/null", () => {
        expect(violation(`echo a > ${tmp}/pi-reports/a.md`)).toBeUndefined();
        expect(violation("cmd &> /dev/null")).toBeUndefined();
    });
    it("allows read-only git and npm ls", () => {
        expect(violation("git worktree list")).toBeUndefined();
        expect(violation("npm ls")).toBeUndefined();
    });
    it("blocks mutating segments after a pipe or &&", () => {
        expect(violation("ls && rm x")).toBeTruthy();
        expect(violation("cat f | tee g")).toBeTruthy();
    });
});

describe("readonlyBashViolation: review fixes", () => {
	const tmp = "/var/folders/x/T";
	const violation = (command: string) => readonlyBashViolation(command, tmp);

	it.each([
		"sed -i.bak s/a/b/ f",
		"sed -i'' s/a/b/ f",
		"perl -i.bak -pe 1 f",
	])("blocks an in-place edit with a suffix: %s", (command) => {
		expect(violation(command)).toBeTruthy();
	});

	it("blocks command substitution in an unquoted heredoc body", () => {
		expect(violation("cat <<EOF\n$(rm x)\nEOF")).toBeTruthy();
		expect(violation("cat <<EOF\n`rm x`\nEOF")).toBeTruthy();
	});
	it("names the heredoc rule and the fix when the heredoc has no delimiter", () => {
		const reason = violation("cat <<\necho hi\n");
		expect(reason).toContain("heredoc rule: a heredoc without a delimiter");
		expect(reason).toContain("<<'EOF'");
	});
	it("names the heredoc rule and the fix for a command inside an unquoted body", () => {
		const reason = violation("cat <<EOF\n$(rm x)\nEOF");
		expect(reason).toContain("heredoc rule: an unquoted heredoc body that runs a command");
		expect(reason).toContain("quote the delimiter");
	});
	it("passes the same body under a quoted delimiter", () => {
		expect(violation("cat <<'EOF'\n$(rm x)\nEOF")).toBeUndefined();
		expect(violation('cat <<"EOF"\n`rm x`\nEOF')).toBeUndefined();
	});
	it("passes an unquoted heredoc with plain text and a variable", () => {
		expect(violation("cat <<EOF\nhome is $HOME\nEOF")).toBeUndefined();
	});

	it.each(["env -u A rm x", "nice -n 5 rm x", "timeout 5 rm x", "stdbuf -oL rm x"])("blocks a wrapped writer: %s", (command) => {
		expect(violation(command)).toBeTruthy();
	});
	it.each(["env FOO=1 git log", "timeout 5 git log"])("passes a wrapped reader: %s", (command) => {
		expect(violation(command)).toBeUndefined();
	});

	it.each([
		"X=rm; $X x",
		"$(echo rm) x",
		"echo rm x | sh",
		"bash -s < f",
		"bash script.sh",
		"source ./x.sh",
		". ./x.sh",
	])("blocks a command that cannot be inspected: %s", (command) => {
		expect(violation(command)).toBeTruthy();
	});

	it("blocks a case pattern inside a substitution", () => {
		expect(violation("echo $(case x in x) rm x;; esac)")).toBeTruthy();
	});

	it.each([
		"TMPDIR=/etc; echo a > $TMPDIR/pi-reports/x",
		'export TMPDIR=/etc; echo a > "$TMPDIR/pi-reports/x"',
	])("blocks a reassigned TMPDIR: %s", (command) => {
		expect(violation(command)).toBeTruthy();
	});

	it("blocks >&2x, which writes a file", () => {
		expect(violation("echo a >&2x")).toBeTruthy();
	});
	it.each(["cmd 2>&1", "cmd >&2"])("passes descriptor duplication: %s", (command) => {
		expect(violation(command)).toBeUndefined();
	});

	it.each([
		"rmdir d",
		"unlink f",
		"shred f",
		"gzip f",
		"kill 1",
		"defaults write a b c",
		"sort -o x y",
		"sort --output=x y",
		'sed -n "w f" g',
		"sed -f s.sed g",
		"curl -T f http://x",
		"git grep -O x",
	])("blocks a writer missing from the list: %s", (command) => {
		expect(violation(command)).toBeTruthy();
	});
	it.each(["sort f", "sed -n 1,40p f", "curl -s http://x"])("passes a reader: %s", (command) => {
		expect(violation(command)).toBeUndefined();
	});
});

describe("tool-guards: read-only hook with a bad command", () => {
	async function callWith(input: Record<string, unknown>) {
		const pi = createFakePi();
		pi.setActiveTools(READONLY_TOOLS);
		toolGuards(asExtensionAPI(pi));
		const ctx = { cwd: process.cwd(), hasUI: false, abort: vi.fn() };
		for (const handler of pi.handlers.get("tool_call") ?? []) {
			const result = await handler({ toolCallId: "c", toolName: "bash", input }, ctx);
			if (result) return result;
		}
		return undefined;
	}

	it.each([{ command: 42 }, {}])("blocks %j", async (input) => {
		const verdict = await callWith(input);
		expect(verdict?.block).toBe(true);
		expect(verdict?.reason).toMatch(/^\[READ-ONLY\]/);
	});
});

describe("tool-guards: sleep rule with open workers", () => {
    // The open-worker registry cmux-orchestrate.ts owns: surfaces this session booted and has not
    // closed. Read-only here; a Map (missing or empty) means no open worker.
    const OPEN_WORKERS = Symbol.for("pi.extensions.cmux-orchestrate.open-workers");
    const registry = globalThis as unknown as Record<symbol, unknown>;

    const setWorkers = (entries?: Array<[string, { agent: string }]>) => {
        if (entries === undefined) delete registry[OPEN_WORKERS];
        else registry[OPEN_WORKERS] = new Map(entries);
    };

    afterEach(() => {
        setWorkers(undefined);
    });

    it.each([["bash"], ["run_outside_sandbox"]])("blocks %s sleep 120 while this session has a worker pane open", async (toolName) => {
        setWorkers([["surface:5", { agent: "pi" }]]);
        const { fire } = setup();
        const verdict = await fire("tool_call", { toolCallId: "c", toolName, input: { command: "sleep 120" } });
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toMatch(/^\[SLEEP\]/);
        expect(verdict?.reason).toContain("cmux_orchestrate wait");
    });

    it("allows the same sleep when the open-worker registry is empty", async () => {
        setWorkers([]);
        const { fire } = setup();
        expect(await fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command: "sleep 120" } })).toBeUndefined();
    });

    it("allows the same sleep when the open-worker registry is missing", async () => {
        setWorkers(undefined);
        const { fire } = setup();
        expect(await fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command: "sleep 120" } })).toBeUndefined();
    });
});

describe("tool-guards: human session", () => {
    beforeEach(() => {
        vi.stubEnv("CMUX_PI_HOOKS_DISABLED", undefined as unknown as string);
        vi.stubEnv("WB_WORKER", undefined as unknown as string);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const subagentsTool = {
        name: "Agent",
        sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" },
    };

    it("a human session is not stopped by the repeat guard on the third identical call", async () => {
        const pi = createFakePi();
        pi.getAllTools = () => [subagentsTool];
        toolGuards(asExtensionAPI(pi));
        const ctx = { cwd: process.cwd(), hasUI: true, mode: "tui", abort: vi.fn(), getSystemPrompt: () => "You are pi." };

        const fire = async (event: string, payload: unknown) => {
            for (const handler of pi.handlers.get(event) ?? []) {
                const result = await handler(payload, ctx);
                if (result) return result;
            }
            return undefined;
        };
        const run = async () => {
            const verdict = await fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command: "ls" } });
            if (verdict?.block) return verdict;
            await fire("tool_result", { toolCallId: "c", toolName: "bash", input: { command: "ls" }, content: [{ type: "text", text: "a" }], isError: false });
            return undefined;
        };

        // The agent session is blocked on the third identical call; the human session is allowed.
        expect(await run()).toBeUndefined();
        expect(await run()).toBeUndefined();
        expect(await run()).toBeUndefined();
    });
});
