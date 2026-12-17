import { describe, expect, it } from "vitest";
import { tokenizeCommand } from "../.pi/extensions/lib/bash-mutations.ts";

describe("tokenizeCommand", () => {
    it("treats a quoted redirect character as a quoted word", () => {
        expect(tokenizeCommand('grep -n ">" src/app.ts')).toEqual([
            [
                { value: "grep", quoted: false },
                { value: "-n", quoted: false },
                { value: ">", quoted: true },
                { value: "src/app.ts", quoted: false },
            ],
        ]);
    });

    it("does not split on a quoted semicolon", () => {
        const segments = tokenizeCommand('git commit -m "fix; rm old.ts"');
        expect(segments).toHaveLength(1);
        expect(segments?.[0].at(-1)).toEqual({ value: "fix; rm old.ts", quoted: true });
    });

    it("returns null for an unquoted heredoc", () => {
        expect(tokenizeCommand("cat > notes.md <<'EOF'\na > b\nEOF")).toBeNull();
    });

    it("splits segments on unquoted newline, ;, |, || and &&", () => {
        const segments = tokenizeCommand("echo ok && rm x | cp y z; touch w\nmkdir a || true");
        expect(segments?.map((tokens) => tokens[0].value)).toEqual([
            "echo",
            "rm",
            "cp",
            "touch",
            "mkdir",
            "true",
        ]);
    });

    it("joins a single-quoted word with spaces", () => {
        expect(tokenizeCommand("mv 'a b.ts' c.ts")).toEqual([
            [
                { value: "mv", quoted: false },
                { value: "a b.ts", quoted: true },
                { value: "c.ts", quoted: false },
            ],
        ]);
    });

    it("returns an empty list for an empty command", () => {
        expect(tokenizeCommand("")).toEqual([]);
    });
});
