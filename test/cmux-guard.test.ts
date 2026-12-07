import { describe, expect, it } from "vitest";
import { allSegments, checkCmuxSurface, cmuxInvocations, commandStart, commandWordAfterWrapper, isCmuxWord } from "../.pi/extensions/lib/cmux-guard.ts";
import { tokenizeCommand } from "../.pi/extensions/lib/bash-mutations.ts";
import * as guardModule from "../.pi/extensions/lib/cmux-guard.ts";

describe("checkCmuxSurface", () => {
    it("allows a send that names its surface literally", () => {
        expect(checkCmuxSurface("cmux send --surface surface:3 hello")).toBeUndefined();
    });

    it("blocks a send without a target surface", () => {
        expect(checkCmuxSurface("cmux send hello")).toEqual(expect.any(String));
    });
});

describe("cmux word helpers", () => {
    it.each(["cmux", "\\cmux", "(cmux", "$(cmux", "/Applications/cmux.app/Contents/Resources/bin/cmux", "`cmux"])("knows %s as the cmux word", (word) => {
        expect(isCmuxWord(word)).toBe(true);
    });

    it.each(["cmux-status", "xcmux", "cmux.md"])("does not take %s for the cmux word", (word) => {
        expect(isCmuxWord(word)).toBe(false);
    });

    it("finds where the current command starts after a background &", () => {
        const words = [{ value: "a" }, { value: "&" }, { value: "cmux" }].map((w) => ({ ...w, quoted: false }));
        expect(commandStart(words, 2)).toBe(2);
        expect(commandStart(words, 0)).toBe(0);
    });

    it("lists every simple command, bodies before the command that holds them", () => {
        const segments = allSegments('echo a; bash -c "cmux paste x"; X="$(cmux tree)"') ?? [];
        const heads = segments.map((words) => words[0].value);
        expect(heads).toContain("echo");
        expect(heads.indexOf("cmux")).toBeLessThan(heads.indexOf("bash"));
        expect(allSegments("cat <<< x")).toBeNull();
    });

    it("yields each cmux command that runs, not words that only name cmux", () => {
        const found = cmuxInvocations(allSegments("echo cmux send; timeout 5 cmux tree --all & cmux send --surface surface:1 x") ?? []);
        expect(found.map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "))).toEqual([
            "cmux tree --all",
            "cmux send --surface surface:1 x",
        ]);
    });

    it("drops a trailing comment, even one with an unbalanced quote", () => {
        const segments = allSegments(`cmux tree # it's "fine"\ncmux list`) ?? [];
        expect(segments.map((words) => words.map((w) => w.value).join(" "))).toEqual(["cmux tree", "cmux list"]);
        expect(allSegments("echo $# a#b")?.[0].map((w) => w.value)).toEqual(["echo", "$#", "a#b"]);
    });

    it("counts a cmux word after a shell keyword as a command", () => {
        const found = cmuxInvocations(allSegments('if cmux tree; then :; fi; for S in a; do cmux tree; done') ?? []);
        expect(found).toHaveLength(2);
    });

    it("traverses an unquoted substitution inside a command", () => {
        const invocations = (command: string) =>
            cmuxInvocations(allSegments(command) ?? []).map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "));
        expect(invocations('echo $(cmux new-split right --command "touch x")')).toContain("cmux new-split right --command touch x");
        expect(invocations('echo `cmux respawn-pane --surface surface:5 --command "touch x"`')).toContain("cmux respawn-pane --surface surface:5 --command touch x");
        const heads = (allSegments("echo $(open -a Terminal)") ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads).toContain("open -a Terminal)");
    });

    it("reads a backslash-escaped quote the way bash does", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words[0].value);
        expect(heads("echo it\\'s; ls")).toEqual(["echo", "ls"]);
        expect(heads('echo "a\\"b" ; ls')).toEqual(["echo", "ls"]);
        expect(heads("echo $'it\\'s' ; ls")).toEqual(["echo", "ls"]);
        // A backslash before another character stays in the word: the segment keeps it as one word.
        expect(allSegments("echo a\\b")?.[0].map((w) => w.value)).toEqual(["echo", "a\\b"]);
    });

    it("keeps a closed substitution inside one word", () => {
        const heads = (allSegments('echo "$(cmux tree)"') ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads.some((head) => head.includes("$(cmux tree)"))).toBe(true);
        expect(heads.filter((head) => head.startsWith("cmux") || head.startsWith("$(cmux")).length).toBe(1);
    });

    it("finds the cmux command after a wrapper's option values", () => {
        const found = (command: string) => cmuxInvocations(allSegments(command) ?? []).map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "));
        for (const command of ['timeout -s KILL 5 cmux new-split right --command "touch /tmp/x"', "env -C /tmp cmux popup x", 'sudo -u root cmux send --surface surface:5 "touch /tmp/x"', "nice -n 5 cmux popup x", "stdbuf -o0 cmux popup x", "arch -arm64 cmux popup x", "coproc cmux popup x", "caffeinate -i cmux tree --all"]) {
            expect(found(command).some((text) => text.startsWith("cmux")), command).toBe(true);
        }
        expect(found("echo cmux tree")).toEqual([]);
    });
    it("joins a backslash-newline like bash and knows a dollar-quoted word", () => {
        expect(allSegments("cm\
ux popup x")?.map((words) => words.map((w) => w.value).join(" "))).toEqual(["cmux popup x"]);
        expect(allSegments("osa\
script -e x")?.[0].map((w) => w.value)).toEqual(["osascript", "-e", "x"]);
        expect(isCmuxWord("$cmux")).toBe(true);
        expect(cmuxInvocations(allSegments("$'cmux' popup x") ?? []).map(({ words, at }) => words[at].value)).toEqual(["$cmux"]);
    });
    it("traverses a process substitution", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads("cat <(open -a Terminal)")).toContain("open -a Terminal)");
        expect(heads("echo <(osascript -e x)")).toContain("osascript -e x)");
    });
    it("keeps a double backslash before a closing quote", () => {
        expect(allSegments('echo "a\\\\"; ls')?.map((words) => words[0].value)).toEqual(["echo", "ls"]);
    });
    it("names a wrapper by its bare name, whatever path, backslash or opener precedes it", () => {
        const at = (command: string) => commandWordAfterWrapper(tokenizeCommand(command)?.[0] ?? [], 0);
        expect(at("/usr/bin/time -l osascript -e x")).toBe(2);
        expect(at("\\nohup osascript -e x")).toBe(1);
        expect(at("/usr/bin/sudo -u root osascript -e x")).toBe(3);
        expect(at("./time osascript -e x")).toBe(1);
        expect(at("(nohup osascript -e x)")).toBe(1);
        expect(at("/usr/bin/time -l npx vitest run test/x.test.ts")).toBe(2);
        const isCommandWrapper = (guardModule as unknown as { isCommandWrapper?: (value: string) => boolean }).isCommandWrapper;
        expect(isCommandWrapper?.("/usr/bin/time")).toBe(true);
        expect(isCommandWrapper?.("\\nohup")).toBe(true);
        expect(isCommandWrapper?.("--output=/usr/bin/time")).toBe(false);
        const found = (command: string) => cmuxInvocations(allSegments(command) ?? []).map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "));
        expect(found("/usr/bin/nohup cmux popup x")).toEqual(["cmux popup x"]);
        expect(found("/usr/bin/time -l cmux send --surface surface:5 x")).toEqual(["cmux send --surface surface:5 x"]);
        expect(found("/usr/bin/time cmux /some/path")).toEqual(["cmux /some/path"]);
        expect(checkCmuxSurface("/usr/bin/time cmux /some/path")).toEqual(expect.any(String));
    });

    it("reads an env split string behind a path", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads("/usr/bin/env -S 'osascript -e x'")).toContain("osascript -e x");
        expect(heads("/usr/bin/env -S'cmux popup x'")).toContain("cmux popup x");
    });

    it("reads `$((` as arithmetic, so a nested substitution is a command of its own", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        // The nested substitution takes the rest of its segment as body, so its command word leads a head of its own.
        expect(heads("X=$(( $(date +%s) - T0 ))").some((head) => head.startsWith("date +%s"))).toBe(true);
        expect(heads("X=$(( $(osascript -e x) + 1 ))").some((head) => head.startsWith("osascript -e x"))).toBe(true);
        expect(heads("X=$(( $(date +%s) - T0 ))").some((head) => head.startsWith("("))).toBe(false);
        expect(allSegments("echo $((1 + 1))")).not.toBeNull();
    });

    it("exports the comment stripper the escape check runs before its quick screens", () => {
        const strip = (guardModule as unknown as { stripComments?: (command: string) => string }).stripComments;
        expect(typeof strip).toBe("function");
        expect(strip?.("ls # note \\\nopen -a Terminal")).toBe("ls \nopen -a Terminal");
    });

    it("names the command word after a wrapper's options", () => {
        const at = (command: string) => commandWordAfterWrapper(tokenizeCommand(command)?.[0] ?? [], 0);
        expect(at("timeout -s KILL 5 cmux")).toBe(4);
        expect(at("env -C /tmp cmux")).toBe(3);
        expect(at("sudo -u root cmux")).toBe(3);
        expect(at("nice -n 5 cmux")).toBe(3);
        expect(at("xargs -n 1 cmux")).toBe(3);
        expect(at("env FOO=1 osascript")).toBe(2);
        expect(at("command -v cmux")).toBeUndefined();
    });
    it("ends a cmux invocation only at a later cmux command, not at a text word", () => {
        const found = (command: string) => cmuxInvocations(allSegments(command) ?? []).map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "));
        expect(found('cmux send --surface surface:42 "touch x; true" cmux --surface surface:5')[0]).toContain("--surface surface:5");
        expect(found('cmux send --surface surface:42 "touch x" /usr/local/bin/cmux --surface surface:5')[0]).toContain("--surface surface:5");
        expect(found('cmux tree --all & cmux send --surface surface:5 "ls"')).toEqual(["cmux tree --all", 'cmux send --surface surface:5 "ls"'.replace(/"/g, "")]);
    });
    it("knows the remaining wrapper forms", () => {
        const found = (command: string) => cmuxInvocations(allSegments(command) ?? []).map(({ words, at, end }) => words.slice(at, end).map((w) => w.value).join(" "));
        for (const command of ["xargs -0 cmux popup x < /dev/null", 'echo | xargs -I{} cmux new-split right --command "touch x"', "env -P /bin cmux popup x", "env -S'cmux popup x'", "arch -arch arm64 cmux popup x", "coproc W { cmux popup x; }", "script -q /dev/null cmux popup x"]) {
            expect(found(command).some((text) => text.includes("cmux popup") || text.includes("--command")), command).toBe(true);
        }
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads("env -P /usr/bin osascript -e x")[0]).toBe("env -P /usr/bin osascript -e x");
        expect(heads("arch -arch arm64 osascript -e x")[0]).toBe("arch -arch arm64 osascript -e x");
        expect(heads("arch -d FOO open -a Terminal")[0]).toBe("arch -d FOO open -a Terminal");
        expect(heads("env -S'osascript -e x'")[0]).toBe("env -Sosascript -e x");
        expect(heads("coproc W { osascript -e x; }")).toContain("osascript -e x");
        expect(heads("coproc W (open -a Terminal)")).toContain("open -a Terminal)");
    });
    it("finds the body of a shell whose -c comes after other flags, and of other shells", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads("bash --norc -c 'cmux popup x'")).toContain("cmux popup x");
        expect(heads("bash -O extglob -c 'osascript -e x'")).toContain("osascript -e x");
        expect(heads("ksh -c 'osascript -e x'")).toContain("osascript -e x");
        expect(heads("dash -c 'cmux popup x'")).toContain("cmux popup x");
    });
    it("strips a comment before it joins a line continuation", () => {
        expect(allSegments("# note \\\nls")?.map((words) => words[0].value)).toEqual(["ls"]);
        expect(allSegments("echo hi; # see \\\ncmux popup x")?.map((words) => words[0].value)).toEqual(["echo", "cmux"]);
    });
    it("traverses a function substitution and ignores a quoted or escaped one", () => {
        const heads = (command: string) => (allSegments(command) ?? []).map((words) => words.map((w) => w.value).join(" "));
        expect(heads("echo ${ osascript -e x; }")).toContain("osascript -e x");
        expect(heads('echo "use <(open -a Terminal) never"')).toEqual(["echo use <(open -a Terminal) never"]);
        expect(heads('git commit -m "docs: never run \\$(osascript -e x)"').length).toBe(1);
    });
});

describe("checkCmuxSurface: an unchecked command names the cause that fired", () => {
    const FIX = 'Send in a separate command with --surface surface:N or "${W:?}".';

    const refusal = (command: string): string => {
        const reason = checkCmuxSurface(command) ?? "";
        expect(reason.startsWith("[CMUX] Cannot check this cmux send:"), reason).toBe(true);
        expect(reason.endsWith(FIX), reason).toBe(true);
        return reason;
    };

    it("names a heredoc that never ends", () => {
        const reason = refusal('cmux send --surface surface:1 hi <<EOF\nnever closed\n');
        expect(reason).toContain("the heredoc <<EOF never ends");
        expect(reason).not.toContain("here-string");
        expect(reason).not.toContain("contains a cmux send");
    });

    it("names a heredoc body that holds a cmux send", () => {
        const reason = refusal("cat <<EOF\ncmux send --surface surface:1 hi\nEOF\n");
        expect(reason).toContain("a heredoc body contains a cmux send");
        expect(reason).not.toContain("never ends");
        expect(reason).not.toContain("here-string");
    });

    it("names the here-string the tokenizer refuses", () => {
        const reason = refusal("cmux send --surface surface:1 <<< hi");
        expect(reason).toContain("here-string");
        expect(reason).not.toContain("never ends");
        expect(reason).not.toContain("contains a cmux send");
    });
});
