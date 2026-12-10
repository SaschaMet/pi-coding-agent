# Reference: Code Shape

Holzmann's "Power of 10" (NASA/JPL, 2006), adapted beyond C. This file owns the ceilings for target repos; this repo's `adversarial` prompt repeats the two numbers it needs (nesting 4, about 60 lines) because it loads no skills, so a ceiling change edits both files. Where the installed linter can express a rule, configure it; otherwise list the review question in the target `AGENTS.md`. Apply ceilings to changed code; report the existing count in the gap analysis.

| # | Rule | ESLint / typescript-eslint | Ruff | Review question |
|---|---|---|---|---|
| 1 | Plain control flow; nesting at most 4; recursion only with a depth cap | `max-depth` 4, `complexity` | `PLR1702` `max-nested-blocks` 4, `C901` | Where is the recursion's depth cap? |
| 2 | Every retry, poll, wait, pagination and stream loop has a bound or timeout, either in the loop header or as a named constant or config value; a loop over a finite collection is bounded by it | — | — | What stops this loop, and where is the limit written? Does every outbound network call carry a timeout from config? |
| 3 | Every cache, queue and buffer has a size limit; inputs have a maximum size | — | — | What caps this cache, queue or input? |
| 4 | One job per function | `max-lines-per-function` 60 (skip blanks and comments), `max-params` 5 | `PLR0915` `max-statements` 50, `PLR0913` `max-args` 5 | — |
| 5 | Check states the types cannot rule out; a failed check returns or throws a typed error naming the broken invariant | `@typescript-eslint/switch-exhaustiveness-check` | — | Does this check re-prove what a type already proves? Does each Python `match` over a union end in `typing.assert_never` (3.11+)? |
| 6 | Smallest scope | `prefer-const`, `no-var` | `PLW0603` | Is there mutable module state the standard does not allow? |
| 7 | Handle every error and promise; validate at trust boundaries. A catch that deliberately returns the safest value counts as handling if it names the exception types it expects | `no-empty`; floating promises: see the TypeScript backend reference | `S110`, `BLE001`, `E722` | Does this catch return the safest value on purpose, or hide a failure? |
| 8 | No `eval`; metaprogramming only where the framework needs it | `no-eval`, `no-implied-eval`, `no-new-func` | `S307` | Is this decorator or monkey-patch needed? |
| 9 | No indirection layer without a second caller | — | — | Who else calls this layer? |
| 10 | Strictest compiler from day one; zero new warnings, fixed, not suppressed | compiler flags: see the TypeScript references | Pyright strict (see the Python reference) | — |

Units differ by tool: ESLint counts lines, Ruff counts statements; both approximate Holzmann's "one printed page". Skip a rule the installed linter version lacks or marks preview, and say so in the gap analysis.

Dropped from the C original, and why:
- 2 assertions per function: a quota breeds checks a type already proves. Rule 5 keeps the recovery half.
- No recursion at all: tree and AST walks need it. Rule 1 requires a depth cap instead.
- No heap allocation after init: meaningless with garbage collection. Rule 3 keeps "nothing grows without a limit".
- No function pointers: callbacks are idiomatic outside C. Rule 9 keeps "no needless indirection".
