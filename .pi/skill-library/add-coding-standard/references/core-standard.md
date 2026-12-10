# Reference: Core Standard

Use this reference on every run. It defines profile selection and universal controls.

## Profiles

### Baseline
For small tools, internal automations, and low-risk libraries.
Required:
- formatting
- linting
- code complexity and shape measured with the installed linter (ESLint `complexity`, Ruff `C901`, plus the shape rules in `code-shape.md`): functions over a ceiling produce a warning; empty catch blocks, bare or blind excepts and `eval` are errors
- strict typing
- narrowest practical static types
- CARDS Clarity and Domain Integrity through clear names, precise types, and boundary validation for invalid inputs
- unit tests for core logic
- secret scanning
- dependency audit
- duplicate-code detection in warning mode when the repo has enough source files for useful signal

### Standard
For production apps, APIs, services, and internal applications with business data.
Additional requirements:
- integration tests
- coverage threshold
- complexity and shape ceilings enforced on changed files: functions over a ceiling block the check; review asks the `code-shape.md` questions
- mutation tests for critical modules
- duplicate-code threshold with copy/paste reports in CI
- architecture documentation that captures CARDS Alignment, Resilience, Domain Integrity, and Separation for meaningful module boundaries
- privacy classification
- AI-risk guard scripts in warning or CI mode

### Hardened
For internet-facing or sensitive-data systems.
Additional requirements:
- stricter mutation expectations on critical modules
- changed-line coverage enforcement
- complexity and shape ceilings that block over-ceiling functions on changed files and report them; every outbound network call carries a timeout from config and every recursion a depth cap
- stricter duplicate-code threshold and SARIF/CI annotation where supported
- cleanup checks for tests and artifacts in CI
- stronger logging/audit requirements
- threat-model note
- stricter architecture checks for wrong-way dependencies, unsafe domain states, and cross-boundary shortcuts in sensitive flows

## Universal rules

Always require:
- no secrets in code, tests, fixtures, docs, or logs
- no AI read, search, list, or write access to an existing `.env`; document environment variables through `.env.example`
- boundary validation for untrusted input
- strongest practical types at implementation boundaries and inside core logic
- CARDS architecture checks where the repo has meaningful boundaries:
  - Clarity: code names, types, and file organization communicate intent.
  - Alignment: dependencies point from volatile adapters/UI/IO toward stable domain/core code, not the reverse, unless local architecture explicitly differs.
  - Resilience: likely small changes stay local; broad edits require a spec.
  - Domain Integrity: invalid states are prevented with types, schemas, constructors, validators, or persistence constraints.
  - Separation: domain policy, orchestration, IO, presentation, and formatting remain isolated and composable.
- no `any`, `unknown`, dynamic maps, blanket casts, or language-equivalent escape hatches where a precise type can be expressed
- no AI-added lint or typecheck bypasses. Agents must not add or expand lint ignore rules, lint-disable comments, ignored type errors, weakened lint config, or broad ignore patterns unless the repository owner/user explicitly approves a line-local documented exception after a code-level fix was attempted.
- parameterized database access
- lockfiles committed
- copy/paste detection excludes generated, build, vendored, lockfile, snapshot, fixture, and dependency directories unless the repo intentionally audits those files
- one canonical workflow per language
- one fast local verification command
- one full verification command
- one CI verification command
- explicit owner, profile, and data classification when relevant

## Verification command shape

Prefer these script names unless the repo already has clear equivalents:

- Fast local check: format check, lint, typecheck, and narrow unit tests.
- Full local check: fast check plus coverage, integration tests, and duplicate-code detection where fast enough.
- CI verification: full check plus audits, copy/paste threshold checks, cleanup checks, and profile-specific heavy checks.

## Cleanup as a standard

Cleanup is part of quality.
When production modules are renamed, removed, or heavily refactored, review and clean up:
- tests
- fixtures
- snapshots
- mocks
- helper files
- contract examples

## Agent shortcut prevention

Agents must be ambitious about quality gates:
- install or preserve a universal session-end agent hook that runs an existing linter/check once when the agent session ends, reports informational results, always exits successfully, and no-ops when no linter exists
- install or preserve an agent guard that blocks AI reads, searches, listings, and writes involving existing `.env` files
- fix typed code instead of bypassing the checker
- model data with domain types, schemas, generics, discriminated unions, typed fixtures, and type guards before considering escape hatches
- preserve architecture boundaries instead of adding cross-layer shortcuts to satisfy tests or checks
- preserve or tighten lint rules; do not weaken them unless the repository owner explicitly approves the exact change
- treat new or expanded `eslint-disable`, `biome-ignore`, `// @ts-ignore`, `// @ts-expect-error`, `type: ignore`, `# noqa`, ignore-file patterns, and similar bypasses as blocked AI shortcuts unless explicitly owner-approved, line-local where possible, documented, and smaller than a code-level fix
