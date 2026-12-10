# Repository Instructions Template

Replace bracketed values before writing this into a target repository.

This repository follows the engineering coding standard in `[docs/engineering-standard.md]`.

Assistant workflow:
1. Inspect the repository and current toolchain.
2. Summarize gaps against the engineering standard.
3. Ask only targeted clarification questions.
4. Add or update files, hooks, scripts, docs, and CI.
5. Run verification and summarize results.

Read first:
- `[docs/engineering-standard.md]`
- `[.github/hooks/scripts/block-env-read.sh]` when present
- `[.github/hooks/scripts/lint-on-session-end.sh]` when present
- `[.pi/extensions/quality-guard.ts]` when present

Run standard checks with:
- Fast: `[./scripts/run-coding-standard.sh --mode fast]`
- Full: `[./scripts/run-coding-standard.sh --mode full]`
- CI: `[./scripts/run-coding-standard.sh --mode ci --strict]`

Special rules:
- Keep `[package manager]` as the canonical workflow unless explicitly changed.
- Apply CARDS when changing architecture: clarity of intent, dependency alignment toward stable domain/core modules, small-change resilience, domain integrity through invalid-state prevention, and separation of domain/orchestration/IO/presentation concerns.
- Use the strictest practical types. Avoid `any`, `unknown`, broad casts, dynamic containers, and ignored type errors unless no precise type can be expressed.
- Do not weaken lint or typecheck config to pass checks. Do not add or expand lint ignore rules, lint-disable comments, ignored type errors, or broad ignore patterns. If the tool is wrong, request explicit repository-owner/user approval before adding a line-local documented exception.
- Keep the `.env` guard and session-end lint hook installed. Agent sessions must run the existing linter/check at session end when one is detectable; if none exists, the hook passes silently.
- Do not read, search, list, or change `.env` when it exists. Use `.env.example` for documenting required variables.
- Use warning mode first for heuristic AI-risk scripts on legacy repos.
- Keep pre-commit fast; heavy checks belong in CI/nightly.
- Do not overengineer: a check that takes 40 minutes gets skipped, which defeats its purpose. Run heavy checks on changed code only, and keep tests proportional to complexity.
- Every pull request adds one line to `CHANGELOG.md`: title and number under the merge date, newest date first. Local file only, no GitHub API.
- Measure code complexity and shape with the linter already installed (ESLint `complexity`, `max-depth`, `max-lines-per-function`, `max-params`; Ruff `C901`, `PLR1702`, `PLR0915`, `PLR0913`); do not add a separate tool. Every retry, poll, wait, pagination and stream loop has a bound or timeout, either in the loop header or as a named constant or config value (a loop over a finite collection is bounded by it); every cache, queue and buffer a size limit; every recursion a depth cap. A catch that deliberately returns the safest value counts as handling the error if it names the exception types it expects.
- Do not add competing tools when the existing formatter, linter, type checker, test runner, or CI command can be extended.
- Do not add new layers or cross-layer shortcuts without repo evidence or an approved spec.
