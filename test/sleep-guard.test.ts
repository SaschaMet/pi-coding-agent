import { describe, expect, it } from "vitest";
import { blockingSeconds, SLEEP_LIMIT_SECONDS, sleepRefusal } from "../.pi/extensions/lib/sleep-guard.ts";

// The sleep rule of spec cmux-reliability (Step 2): while this session has worker panes open, a
// bash or run_outside_sandbox command that would block on purpose for more than
// SLEEP_LIMIT_SECONDS in total is refused in favor of cmux_orchestrate wait. blockingSeconds
// measures one command; sleepRefusal decides. The registry count itself is tool-guards' business.

describe("blockingSeconds: seconds a command sleeps on purpose", () => {
    it("exports the limit the refusal is built on", () => {
        expect(SLEEP_LIMIT_SECONDS).toBe(30);
    });

    const forms: Array<[string, string, number]> = [
        ["a bare seconds argument", "sleep 5", 5],
        ["a decimal argument", "sleep 1.5", 1.5],
        ["an s suffix", "sleep 30s", 30],
        ["an m suffix", "sleep 1m", 60],
        ["a decimal m suffix", "sleep 0.5m", 30],
        ["an h suffix", "sleep 2h", 7200],
        ["a d suffix", "sleep 1d", 86400],
        ["several arguments summed", "sleep 5 10", 15],
        ["mixed suffixes summed", "sleep 10s 1m", 70],
        ["several sleep commands summed", "sleep 5; sleep 10", 15],
        ["a sleep after &&", "curl -s http://x && sleep 10", 10],
        ["a background sleep counted", "sleep 60 &", 60],
        ["a background sleep next to a foreground one", "sleep 30 & sleep 5", 35],
        ["read -t N with a variable", "read -t 45 x", 45],
        ["read -t N with no variable", "read -t 60", 60],
        ["caffeinate -t N", "caffeinate -t 90", 90],
        ["a sleep behind timeout", "timeout 5 sleep 60", 60],
        ["a sleep behind gtimeout", "gtimeout 5 sleep 60", 60],
        ["a sleep behind nice", "nice sleep 60", 60],
        ["a sleep behind nohup", "nohup sleep 60", 60],
        ["a sleep behind env", "env sleep 60", 60],
        ["a sleep behind command", "command sleep 60", 60],
        ["a sleep behind caffeinate", "caffeinate -i sleep 60", 60],
        ["a sleep behind time", "time sleep 60", 60],
        ["bash -c parsed again", "bash -c 'sleep 40'", 40],
        ["sh -c parsed again", "sh -c 'sleep 40'", 40],
        ["zsh -c parsed again", "zsh -c 'sleep 40'", 40],
        ["nested -c parsed to depth 3", `bash -c 'sh -c "zsh -c sleep 40"'`, 40],
    ];

    it.each(forms)("%s", (_label, command, seconds) => {
        expect(blockingSeconds(command)).toBe(seconds);
    });

    const unbounded: Array<[string, string]> = [
        ["sleep infinity", "sleep infinity"],
        ["an unreadable duration", "sleep $N"],
        ["a sleep inside a while loop", "while true; do sleep 1; done"],
        ["a sleep inside an until loop", "until [ -f /tmp/x ]; do sleep 2; done"],
    ];

    it.each(unbounded)("%s blocks unbounded", (_label, command) => {
        expect(blockingSeconds(command)).toBe(Infinity);
    });

    it("counts a sleep in a for loop once per literal word", () => {
        expect(blockingSeconds("for i in 1 2 3; do sleep 2; done")).toBe(6);
        expect(blockingSeconds("for f in a b c d; do sleep 2; done")).toBe(8);
    });

    it("counts nothing when nothing sleeps", () => {
        expect(blockingSeconds("ls -la")).toBe(0);
        expect(blockingSeconds("curl -s http://example.com")).toBe(0);
        expect(blockingSeconds("for i in 1 2 3; do echo x; done")).toBe(0);
    });
});

describe("sleepRefusal", () => {
    it("refuses a long sleep while a worker pane is open, naming the wait verb and its budgets", () => {
        const reason = sleepRefusal("sleep 120", 1);
        expect(reason ?? "").toMatch(/^\[SLEEP\]/);
        expect(reason ?? "").toContain("120");
        expect(reason ?? "").toContain("cmux_orchestrate wait");
        expect(reason ?? "").toContain("10, 30, 60 or 90");
    });

    it("refuses an unbounded sleep while worker panes are open", () => {
        expect(sleepRefusal("sleep infinity", 1) ?? "").toMatch(/^\[SLEEP\]/);
        expect(sleepRefusal("while true; do sleep 1; done", 2) ?? "").toMatch(/^\[SLEEP\]/);
        expect(sleepRefusal("sleep $N", 1) ?? "").toMatch(/^\[SLEEP\]/);
    });

    it("allows a sleep of 30 s or less while worker panes are open", () => {
        expect(sleepRefusal("sleep 5", 1)).toBeUndefined();
        expect(sleepRefusal("sleep 30", 1)).toBeUndefined();
        expect(sleepRefusal("for i in 1 2 3; do curl -s http://x && break; sleep 2; done", 1)).toBeUndefined();
    });

    it("never applies with no open worker pane", () => {
        expect(sleepRefusal("sleep 600", 0)).toBeUndefined();
        expect(sleepRefusal("sleep infinity", 0)).toBeUndefined();
        expect(sleepRefusal("cat <<'EOF'\nsleep 600", 0)).toBeUndefined();
    });

    it("refuses an unparseable command that contains the word sleep, fail closed", () => {
        // An unterminated heredoc: no parser in lib/ can read this command.
        expect(sleepRefusal("cat <<'EOF'\nsleep 600", 1) ?? "").toMatch(/^\[SLEEP\]/);
        expect(sleepRefusal("cat <<'EOF'\nrm -rf x", 1)).toBeUndefined();
    });
});

describe("blockingSeconds: sleeps inside loop-held bodies and behind repeaters", () => {
    // Lead follow-up: an eval/-c/$() body is extracted before the `do` that opens its loop, so a
    // sleep there must still count with the loop, never once; and xargs, find -exec/-execdir and
    // parallel repeat a sleep an unknown number of times, so it is unbounded.
    const unboundedForms: Array<[string, string]> = [
        ["a while body holding an eval sleep", "while true; do eval 'sleep 1'; done"],
        ["a while body holding a bash -c sleep", "while true; do bash -c 'sleep 1'; done"],
        ["an until body holding an sh -c sleep", "until [ -f /tmp/x ]; do sh -c 'sleep 2'; done"],
        ["a while body holding a quoted $() sleep", 'while true; do X="$(sleep 1)"; done'],
        ["a sleep run through xargs", "echo 600 | xargs sleep"],
        ["a sleep run through find -exec", "find . -exec sleep 100 \\;"],
        ["a sleep run through find -execdir", "find . -execdir sleep 100 \\;"],
        ["a sleep run through parallel", "parallel sleep 60"],
    ];

    it.each(unboundedForms)("%s is unbounded", (_label, command) => {
        expect(blockingSeconds(command)).toBe(Infinity);
    });

    it("counts a loop-held body sleep once per literal word", () => {
        expect(blockingSeconds("for i in 1 2 3; do bash -c 'sleep 20'; done")).toBe(60);
        expect(blockingSeconds("for i in 1 2; do eval 'sleep 5'; done")).toBe(10);
    });

    it("pins a while loop inside a quoted -c body as unbounded", () => {
        expect(blockingSeconds("bash -c 'while :; do sleep 1; done'")).toBe(Infinity);
    });
});

// Review findings on the sleep rule (lead-l review): the `;` one-liners and brace ranges a
// model actually writes must not hide the sleep (H1), a short sleep inside `( )` or `$( )`
// must count instead of failing closed on a stray `)` (L1, AC20), and a wrapper's flag value
// must not eat the wrapped sleep (L4, AC18). A body or case arm runs at least once, so the
// guard must count it at least once.

describe("blockingSeconds: H1 — sleeps hidden behind compound-command words", () => {
    const hidden: Array<[string, string, number]> = [
        ["an if one-liner with a negated condition", "if ! curl -sf localhost:3000; then sleep 120; fi", 120],
        ["an if/else one-liner", "if curl -s x; then echo ok; else sleep 120; fi", 120],
        ["an elif one-liner", "if curl -s x; then echo ok; elif curl -s y; then sleep 120; fi", 120],
        ["a function defined and called on one line", "wait_for() { sleep 120; }; wait_for", 120],
        ["a function defined with the function keyword", "function w { sleep 120; }; w", 120],
        ["a negated command", "! sleep 600", 600],
        ["a case arm", "case x in x) sleep 600;; esac", 600],
    ];

    it.each(hidden)("%s", (_label, command, seconds) => {
        expect(blockingSeconds(command)).toBe(seconds);
    });
});

describe("blockingSeconds: L1 — short sleeps inside parentheses count", () => {
    // AC20: 30 s or less in total, so the rule must let them run; a stray `)` is punctuation,
    // not an unreadable duration.
    const short: Array<[string, string, number]> = [
        ["a subshell", "(sleep 5)", 5],
        ["a subshell with spaces", "( sleep 5 )", 5],
        ["a subshell after a command", "(cd x && sleep 2)", 2],
        ["a command substitution", "echo $(sleep 2)", 2],
    ];

    it.each(short)("%s", (_label, command, seconds) => {
        expect(blockingSeconds(command)).toBe(seconds);
        expect(sleepRefusal(command, 1)).toBeUndefined();
    });

    it("counts a subshell sleep once per literal loop word", () => {
        expect(blockingSeconds("for i in 1 2 3; do (sleep 2); done")).toBe(6);
        expect(sleepRefusal("for i in 1 2 3; do (sleep 2); done", 1)).toBeUndefined();
    });
});

describe("blockingSeconds: L4 — a wrapper's flag value must not hide the sleep", () => {
    // Re-review finding N1 (lead-l-rereview): a value flag must be keyed by its wrapper. `-n`,
    // `-k`, `-s` and `-u` take values in nice/timeout/env/sudo -u, but in sudo they are booleans
    // (-n non-interactive, -k reset timestamp, -s shell) and in caffeinate too (-s system sleep,
    // -u user active); a shared flag set reads `sleep` as the flag's value and hides it.
    const wrapped: Array<[string, string, number]> = [
        ["a sleep behind sudo -u <user>", "sudo -u root sleep 600", 600],
        ["a sleep behind timeout -s <signal>", "timeout -s KILL 700 sleep 600", 600],
        ["a sleep behind nice -n <value>", "nice -n 5 sleep 600", 600],
        ["a sleep behind env -u <name>", "env -u X sleep 600", 600],
        ["a sleep behind sudo -n (boolean flag)", "sudo -n sleep 600", 600],
        ["a sleep behind sudo -k (boolean flag)", "sudo -k sleep 600", 600],
        ["a sleep behind sudo -s (boolean flag)", "sudo -s sleep 600", 600],
        ["a sleep behind caffeinate -s (boolean flag)", "caffeinate -s sleep 600", 600],
        ["a sleep behind caffeinate -u (boolean flag)", "caffeinate -u sleep 600", 600],
        ["caffeinate -t with no wrapped command", "caffeinate -t 90", 90],
    ];

    it.each(wrapped)("%s", (_label, command, seconds) => {
        expect(blockingSeconds(command)).toBe(seconds);
    });
});

// Re-review finding N2 (lead-l-rereview, AC20): a `{a..b..step}` range is fully countable
// (floor(|b-a|/step)+1 items), so the short retry loop a model writes over it must run while
// worker panes are open; any other `{` item (literals, a variable bound) stays uncountable.

describe("blockingSeconds: N2 — a countable brace range bounds the loop", () => {
    const counted: Array<[string, string, number]> = [
        ["a retry loop over {1..10}", "for i in {1..10}; do curl -sf localhost:3000 && break; sleep 2; done", 20],
        ["a plain loop over {1..5}", "for i in {1..5}; do sleep 1; done", 5],
        ["a long retry loop over {1..20}", "for i in {1..20}; do curl -s x && break; sleep 10; done", 200],
        ["a stepped range {0..10..2}", "for i in {0..10..2}; do sleep 1; done", 6],
        ["a descending range {10..1}", "for i in {10..1}; do sleep 1; done", 10],
        ["a plain loop over {1..12}", "for i in {1..12}; do sleep 10; done", 120],
    ];

    it.each(counted)("%s", (_label, command, seconds) => {
        expect(blockingSeconds(command)).toBe(seconds);
    });

    it("runs a short brace-range retry loop while a worker pane is open", () => {
        const command = "for i in {1..10}; do curl -sf localhost:3000 && break; sleep 2; done";
        expect(sleepRefusal(command, 1)).toBeUndefined();
    });

    it("refuses a long brace-range retry loop while a worker pane is open", () => {
        const command = "for i in {1..20}; do curl -s x && break; sleep 10; done";
        expect(sleepRefusal(command, 1) ?? "").toMatch(/^\[SLEEP\]/);
    });

    it.each([
        ["a brace expansion of literals {a,b}", "for i in {a,b}; do sleep 1; done"],
        ["a range with a variable bound {1..$n}", "for i in {1..$n}; do sleep 1; done"],
    ])("%s stays unbounded", (_label, command) => {
        expect(blockingSeconds(command)).toBe(Infinity);
    });
});

// Task 376 item 7 reported the rule refusing a `for` loop that holds no sleep. Not reproducible
// on current main across the shapes below, so they are pinned here: a loop that sleeps on
// nothing is never refused, and the word "sleep" anywhere else in it does not make it sleep.
describe("blockingSeconds: task 376 item 7 — a for loop that sleeps on nothing is not refused", () => {
    const quiet: Array<[string, string]> = [
        ["a glob loop", "for f in *.md; do echo \"$f\"; done"],
        ["a literal list", "for i in 1 2 3; do npm test -- \"$i\"; done"],
        ["a brace range", "for i in {1..3}; do echo hi; done"],
        ["a command substitution", "for f in $(ls); do cat \"$f\"; done"],
        ["a seq range", "for i in $(seq 1 60); do echo \"$i\"; done"],
        ["a multi-line body", "for i in 1 2 3\ndo\n  git add -A\ndone"],
        ["a nested loop", "for i in 1 2 3; do for j in a b; do echo \"$i$j\"; done; done"],
        ["a case body", "for i in 1 2 3; do case \"$i\" in 1) echo a;; esac; done"],
        ["a heredoc body", "for i in 1 2 3; do cat <<E\nhi\nE\ndone"],
        ["a subshell body", "for d in */; do (cd \"$d\" && git status); done"],
        ["a busy while inside", "for i in 1 2 3; do while :; do :; done; done"],
        ["sleep as an iteration value", "for s in sleep stop go; do echo \"$s\"; done"],
        ["sleep inside a quoted echo", "for i in 1 2 3; do echo 'sleep 600'; done"],
        ["sleep in a comment", "for i in 1 2 3; do\n  # sleep later\n  echo \"$i\"\ndone"],
        ["sleep as a grep pattern", "for f in *.md; do grep -l sleep \"$f\"; done"],
        ["a wrapper without a duration", "for i in 1 2 3; do timeout 5 curl -s x; done"],
        ["a repeater without a sleep", "for i in 1 2 3; do xargs -I{} echo {} < list; done"],
        ["the same loop behind bash -c", "bash -c 'for i in 1 2 3; do echo \"$i\"; done'"],
    ];

    it.each(quiet)("%s sleeps 0 s", (_label, command) => {
        expect(blockingSeconds(command)).toBe(0);
        expect(sleepRefusal(command, 3)).toBeUndefined();
    });
});
