/** Quote-aware bash tokenizer shared by the bash command guards. */

export type Token = { value: string; quoted: boolean };

/**
 * Quote-aware single-pass tokenizer. Splits the whole command into segments on
 * unquoted `;`, `|`, `||`, `&&` and newline only — a delimiter inside quotes
 * never splits, unlike a pre-tokenize regex split. Returns `null` for a command
 * containing an unquoted `<<`: a heredoc body cannot be told apart from real
 * arguments, so the whole command is skipped rather than misread.
 */
export function tokenizeCommand(command: string): Token[][] | null {
    const segments: Token[][] = [];
    let currentSegment: Token[] = [];
    let current = "";
    let currentQuoted = false;
    let quote: string | undefined;

    const flushWord = () => {
        if (current.length > 0) {
            currentSegment.push({ value: current, quoted: currentQuoted });
            current = "";
            currentQuoted = false;
        }
    };
    const flushSegment = () => {
        flushWord();
        if (currentSegment.length > 0) segments.push(currentSegment);
        currentSegment = [];
    };

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote !== undefined) {
            if (ch === quote) quote = undefined;
            else current += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            currentQuoted = true;
            continue;
        }
        if (ch === "<" && command[i + 1] === "<") return null;
        if (ch === "\n" || ch === ";") {
            flushSegment();
            continue;
        }
        if (ch === "|") {
            if (command[i + 1] === "|") i++;
            flushSegment();
            continue;
        }
        if (ch === "&" && command[i + 1] === "&") {
            i++;
            flushSegment();
            continue;
        }
        if (/\s/.test(ch)) {
            flushWord();
            continue;
        }
        current += ch;
    }
    flushSegment();
    return segments;
}
