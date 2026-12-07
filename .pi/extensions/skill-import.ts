import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    getAgentDir,
    type ExtensionAPI,
    type ExtensionCommandContext,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { expandHomePath, isShadowedProjectCopy, isWithinRoot } from "./lib/extension-helpers.ts";
import { PERMISSIONS_FILE, parsePermissionsFile, type ParseResult } from "./lib/skill-permissions.ts";
import {
    AUDIT_TOOLS,
    buildAuditPrompt,
    buildInPlaceAuditPrompt,
    BYTES_DIFFER_REMEDY,
    findCollision,
    inspectSkillFile,
    inspectSkillFolder,
    installStaged,
    isError,
    libraryDirOf,
    NAME_PATTERN,
    NAME_TAKEN_REMEDY,
    NO_SOURCE_HINT,
    parseArgs,
    parseRiskTier,
    parseVerdict,
    readConfig,
    readGitProvenance,
    readSkillName,
    sanitizeSource,
    removeStaging,
    stageSkill,
    stagingRoot,
    USAGE,
    type StagedFile,
    type StagedSkill,
    type Target,
    type Verdict,
    type RiskTier,
} from "./lib/skill-import.ts";
import {
    countsAsLibraryRepo,
    endAuditTurn,
    hashSkillFile,
    hashSkillFolder,
    ledgerKeyOf,
    ledgerScopeFor,
    linkedLedgerPath,
    linkedLocalPackages,
    linkedPackageSkillRoot,
    loadGateState,
    loadLedger,
    projectLedgerPath,
    realPathOrNull,
    skillRoots,
    startAuditTurn as registerAuditTurn,
    upsertLedgerEntries,
    upsertLinkedLedgerEntries,
    verifyPath,
    type LedgerEntry,
    type LocationKind,
    type SkillRoot,
} from "./lib/skill-audit-gate.ts";

const SKILL_IMPORT_REGISTERED = Symbol.for("pi.extensions.skill-import.registered");

/** One installed skill found in a gate root, with everything the audit and the entry need. */
type SkillSubject = {
    root: SkillRoot;
    /** The skill folder, or the standalone root-level `.md` file itself. */
    dir: string;
    standalone: boolean;
    name: string;
    key: string;
    treeSha256: string;
    files: StagedFile[];
    source: string;
    commit: string | null;
    prior: LedgerEntry | null;
};

type PendingImport = {
    mode:
        | { kind: "install"; staged: StagedSkill; target: Target; source: string; commit: string | null }
        | { kind: "reaudit"; subject: SkillSubject }
        | { kind: "audit-all"; subjects: SkillSubject[]; rows: AuditRow[]; audited: Map<string, AuditReply<Verdict | undefined> & { files: StagedFile[] }>; cursor: number; skipped: string[] };
    libraryRepo: string;
    /** Where ledger entries land: the library repo for installs, cwd for in-place
     *  reaudits and batches — a worktree writes its own git-tracked ledger (M6). */
    ledgerRoot: string;
    /** The real path of the linked package whose agent-dir ledger a package-mode run
     *  writes; undefined for every repo-rooted run. A ledger inside the package is
     *  never a target: it would travel with a folder swapped in from outside. */
    linkedPkg: string | undefined;
    /** Tool list to put back; set only while the audit turn runs with the narrowed set. */
    savedTools: string[] | undefined;
    /** The session that owns this import; the audit-turn exemption is bound to it (F1). */
    session: object | undefined;
    auditing: boolean;
    auditPrompt: string;
    /** True once the runtime reports the run that carries `auditPrompt`. */
    auditStarted: boolean;
    assistantText: string;
};

/**
 * Skill root -> real package folder for every local package linked in the global
 * settings. A linked skill's entry belongs in its package's agent-dir ledger, which only
 * a session whose cwd is that package writes; every other session must leave it alone.
 */
function linkedSkillRoots(agentDir: string): Map<string, string> {
    const roots = new Map<string, string>();
    for (const pkg of linkedLocalPackages(agentDir)) {
        const root = linkedPackageSkillRoot(pkg);
        if (root !== undefined) roots.set(root, pkg);
    }
    return roots;
}

/** The linked package whose skill root holds a skill folder or root-level file named `name`. */
function linkedOwnerOf(linked: Map<string, string>, name: string): string | undefined {
    for (const [root, pkg] of linked) {
        if (isDirectory(path.join(root, name))) return pkg;
        let children: string[];
        try {
            children = fs.readdirSync(root);
        } catch {
            continue;
        }
        for (const child of children) {
            if (!child.endsWith(".md") || !isFile(path.join(root, child))) continue;
            try {
                if (readSkillName(fs.readFileSync(path.join(root, child), "utf8")) === name) return pkg;
            } catch {
                // An unreadable file names no skill.
            }
        }
    }
    return undefined;
}

/**
 * Where an import or audit run writes. A `--reaudit`/`--audit-all` run whose real cwd IS
 * a linked package records that package's own skills in its agent-dir ledger: it needs no
 * library repo and leaves the library config alone (`packageRoot` set). Everything else
 * needs the configured library repo with its `.pi/skill-library` folder.
 */
function auditScope(
    cwd: string,
    agentDir: string,
    inPlace: boolean,
): { libraryRepo: string; linked: Map<string, string>; realCwd: string | undefined; packageRoot: string | undefined } | { error: string } {
    const realCwd = realPathOrNull(cwd);
    const linked = linkedSkillRoots(agentDir);
    const ownRoot = [...linked].find(([, pkg]) => pkg === realCwd)?.[0];
    if (inPlace && ownRoot !== undefined) return { libraryRepo: realCwd!, linked, realCwd, packageRoot: ownRoot };
    const config = readConfig(agentDir);
    if (isError(config)) return config;
    const library = path.join(config.libraryRepo, ".pi", "skill-library");
    if (!isDirectory(library)) return { error: `${library} does not exist` };
    return { libraryRepo: config.libraryRepo, linked, realCwd, packageRoot: undefined };
}

function startInsidePackage(name: string, pkg: string): string {
    return `${name} belongs to the linked package ${pkg}; its ledger entry is written only from a session inside that folder — start pi in ${pkg} and run /skill-import --reaudit ${name} there`;
}

function messageText(message: unknown): string {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((block) =>
            block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
                ? (block as { text: string }).text
                : "",
        )
        .join("\n");
}

function isDirectory(dir: string): boolean {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
}

function isFile(p: string): boolean {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/** Ledger entries of one root, loaded once per run; a missing file is an empty ledger. */
function loadRootLedgers(
    roots: SkillRoot[],
    agentDir: string,
): Map<string, Map<string, LedgerEntry>> | { error: string } {
    const ledgers = new Map<string, Map<string, LedgerEntry>>();
    for (const root of roots) {
        if (ledgers.has(root.ledgerPath)) continue;
        if (!fs.existsSync(root.ledgerPath)) {
            ledgers.set(root.ledgerPath, new Map());
            continue;
        }
        const loaded = loadLedger(root.ledgerPath, ledgerScopeFor(root.ledgerPath, agentDir));
        if ("error" in loaded) {
            return { error: `the skill-audit ledger is unreadable, refusing to audit: ${loaded.error}` };
        }
        ledgers.set(root.ledgerPath, loaded.entries);
    }
    return ledgers;
}

/**
 * Where a skill with no prior entry came from, for the dialog and the entry: the repo's
 * git provenance for skills under the session repo, npm coordinates for package skills,
 * and an honest `global` label for copies whose origin nothing on this machine records.
 */
function provenanceFor(root: SkillRoot, dir: string, prior: LedgerEntry | null, repoRoot: string): { source: string; commit: string | null } {
    if (prior !== null) return { source: prior.source, commit: prior.commit };
    if (root.kind === "package") return { source: `npm:${root.pkg!.name}@${root.pkg!.version}`, commit: null };
    if (isWithinRoot(dir, repoRoot)) {
        const provenance = readGitProvenance(repoRoot);
        return { source: provenance.source ?? "local", commit: provenance.commit };
    }
    return { source: "global", commit: null };
}

/** The permission line every approval summary shows; standalone skills never carry permissions. */
function permissionsLine(dir: string, standalone: boolean): string {
    if (standalone) return "Permissions: none";
    const parsed = parsePermissionsFile(dir, os.homedir());
    if (parsed === undefined) return "Permissions: none";
    if (!parsed.ok) return `Permissions: invalid, not approvable: ${parsed.reason}`;
    return `Permissions: ${parsed.permissions.outside.length} outside command(s), asked separately after this dialog`;
}

const APPROVE_PERMISSIONS = "Approve permissions";
const SKIP_PERMISSIONS = "Skip permissions";

/**
 * The second, separate approval: the skill stays usable when this is skipped, so a
 * human can trust a skill's text without its standing permissions. Only a click on
 * "Approve permissions" returns the fingerprint; Skip, timeout and errors return nothing.
 */
async function askPermissionApproval(ctx: ExtensionContext, name: string, parsed: ParseResult | undefined): Promise<string | undefined> {
    if (parsed === undefined || !parsed.ok) return undefined;
    const lines = parsed.permissions.outside.map((entry) => {
        const command = entry.exact !== undefined ? `exact:  ${entry.exact}` : `prefix: ${entry.prefix}`;
        return entry.cwdRoots.length > 0 ? `${command}\n        only in: ${entry.cwdRoots.join(", ")}` : command;
    });
    const message = [
        `Approve the outside-sandbox permissions of skill ${name}?`,
        "",
        `While ${name} is loaded in a lead session, these commands run OUTSIDE the nono sandbox with no dialog (audited, decision "skill"):`,
        ...lines,
        "",
        "{skillDir} is the folder the skill was loaded from. A prefix also covers any arguments after it, except shell syntax.",
        "A pinned script is as strong as that script; a pi entry is as strong as its tool list.",
        ...(parsed.permissions.note ? [`Note from the skill: ${parsed.permissions.note}`] : []),
    ].join("\n");
    try {
        const choice = await ctx.ui.select(message, [APPROVE_PERMISSIONS, SKIP_PERMISSIONS], { timeout: 120_000 });
        return choice === APPROVE_PERMISSIONS ? parsed.sha256 : undefined;
    } catch {
        return undefined;
    }
}

/** The approved fingerprint survives only when the file still parses to the same fingerprint. */
function confirmedPermissions(dir: string, approved: string | undefined): string | undefined {
    if (approved === undefined) return undefined;
    const now = parsePermissionsFile(dir, os.homedir());
    return now?.ok && now.sha256 === approved ? approved : undefined;
}

/** One parsed audit reply: the verdict decides, the tier is only recorded and shown. */
type AuditReply<V extends Verdict | undefined> = { verdict: V; riskTier: RiskTier | undefined };
/** The ledger fields one approval records; a re-audited subject and a staged install both map onto it. */
type EntryIdentity = Pick<LedgerEntry, "key" | "name" | "locationKind" | "treeSha256" | "source" | "commit">;

function entryFor(identity: EntryIdentity, verdict: "PASS" | "REVIEW", extras: { permissionsSha256?: string; riskTier?: RiskTier } = {}): LedgerEntry {
    return {
        key: identity.key,
        name: identity.name,
        locationKind: identity.locationKind,
        treeSha256: identity.treeSha256,
        verdict,
        auditedAt: new Date().toISOString(),
        source: identity.source,
        commit: identity.commit,
        approvedBy: "human-dialog",
        ...(extras.permissionsSha256 !== undefined ? { permissionsSha256: extras.permissionsSha256 } : {}),
        ...(extras.riskTier !== undefined ? { riskTier: extras.riskTier } : {}),
    };
}

function kindLabel(subject: SkillSubject): LocationKind {
    return subject.root.kind === "package"
        ? `package:${subject.root.pkg!.name}@${subject.root.pkg!.version}`
        : subject.root.kind;
}

function subjectIdentity(subject: SkillSubject): EntryIdentity {
    return {
        key: subject.key,
        name: subject.name,
        locationKind: kindLabel(subject),
        treeSha256: subject.treeSha256,
        source: subject.source,
        commit: subject.commit,
    };
}

/**
 * Where one audit run's entries land: the package's agent-dir ledger when the run sits
 * inside a linked package, the repo's project ledger otherwise.
 */
function runLedgerFile(current: PendingImport): string {
    return current.linkedPkg === undefined
        ? projectLedgerPath(current.ledgerRoot)
        : linkedLedgerPath(getAgentDir(), current.linkedPkg);
}

/** The run's ledger write: upserts entries to where `runLedgerFile` points. */
function writeRunLedger(current: PendingImport, entries: LedgerEntry[]): string {
    if (current.linkedPkg === undefined) upsertLedgerEntries(current.ledgerRoot, entries);
    else upsertLinkedLedgerEntries(getAgentDir(), current.linkedPkg, entries);
    return runLedgerFile(current);
}

/** The ONE dialog table: name, kind, verdict, tree hash, flagged scripts/binaries, source (D7). */
function auditAllSummary(run: AuditAllMode, writableCount: number, ledgerFile: string): string {
    const lines = [
        `Verdict table for ${run.rows.length} skill(s); approving writes ${writableCount} PASS/REVIEW ledger entries to ${ledgerFile}.`,
        "",
        ...run.rows.map((row) => {
            const flagged = row.files.filter((file) => file.flags.length > 0).length;
            const permissions = !row.subject.standalone && fs.existsSync(path.join(row.subject.dir, PERMISSIONS_FILE))
                ? `  permissions not approved here; run /skill-import --reaudit ${row.subject.name}`
                : "";
            return `${row.subject.name}  ${kindLabel(row.subject)}  ${row.verdict ?? "NO VERDICT"}  tier:${row.riskTier ?? "none"}  ${row.subject.treeSha256}  flagged:${flagged}  ${row.subject.source}${permissions}`;
        }),
    ];
    const blocks = run.rows.filter((row) => row.verdict === "BLOCK").length;
    if (blocks > 0) lines.push("", `${blocks} BLOCK skill(s) get no ledger entry.`);
    return lines.join("\n");
}

function reauditSummary(subject: SkillSubject, reply: AuditReply<"PASS" | "REVIEW">): string {
    const flagged = subject.files.filter((file) => file.flags.length > 0);
    return [
        `Verdict: ${reply.verdict}`,
        `Risk tier: ${reply.riskTier ?? "none"}`,
        `Skill: ${subject.name}`,
        `Tree hash: ${subject.treeSha256}`,
        `Source: ${subject.source}`,
        `Commit: ${subject.commit ?? "unknown"}`,
        `Files: ${subject.files.length} files`,
        `Flagged: ${flagged.length > 0 ? flagged.map((file) => `${file.relPath} [${file.flags.join(", ")}]`).join("; ") : "none"}`,
        `Ledger entry: ${subject.key}${subject.prior !== null ? " (replaces the current entry)" : ""}`,
        permissionsLine(subject.dir, subject.standalone),
    ].join("\n");
}

/** The `--audit-all` run mode: the subject queue, per-skill verdict rows, and reuse-by-hash state. */
type AuditAllMode = Extract<PendingImport["mode"], { kind: "audit-all" }>;
type AuditRow = AuditReply<Verdict | undefined> & { subject: SkillSubject; files: StagedFile[] };

function pendingLabel(pending: PendingImport): string {
    switch (pending.mode.kind) {
        case "install":
            return pending.mode.staged.name;
        case "reaudit":
            return pending.mode.subject.name;
        case "audit-all":
            return "audit-all";
    }
}

export default function skillImport(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[SKILL_IMPORT_REGISTERED]) return;
    guardPi[SKILL_IMPORT_REGISTERED] = true;

    // Per session: a second session in the same process must not see this import.
    let pending: PendingImport | undefined;

    const restoreTools = (): void => {
        if (pending?.savedTools) {
            const saved = pending.savedTools;
            pending.savedTools = undefined;
            pi.setActiveTools(saved);
        }
    };

    // The session that owns the running audit turn; the exemption is bound to it (F1).
    let auditSession: object | undefined;

    const clearAuditExemption = (): void => {
        // Callers clear `pending` first, so the session is kept here: ending the turn
        // disarms only the session that started it, never another session's reads.
        if (auditSession !== undefined) {
            endAuditTurn(auditSession);
            auditSession = undefined;
        }
    };

    const discardPending = (): void => {
        restoreTools();
        clearAuditExemption();
        if (pending?.mode.kind === "install") removeStaging(pending.mode.staged.stagingDir);
        pending = undefined;
    };

    const refuse = (ctx: { ui: { notify: (m: string, l?: "info" | "warning" | "error") => void } }, reason: string): void => {
        ctx.ui.notify(`skill-import refused: ${reason}`, "error");
    };

    pi.on("session_start", async () => {
        discardPending();
    });

    // pi swallows sendUserMessage failures, so the only proof the audit run began is
    // this event carrying our exact prompt; any other run first means it never will.
    pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
        if (!pending?.auditing) return;
        if (event.messageType === "user" && event.prompt === pending.auditPrompt) {
            pending.auditStarted = true;
            return;
        }
        if (!pending.auditStarted) {
            discardPending();
            ctx.ui.notify("skill-import cancelled: the audit run never started", "warning");
        }
    });

    pi.on("message_end", async (event) => {
        if (!pending?.auditing || event.message.role !== "assistant") return;
        pending.assistantText += `${messageText(event.message)}\n`;
    });

    const reject = (ctx: ExtensionContext, reason: string): void => {
        if (pending?.mode.kind === "install") removeStaging(pending.mode.staged.stagingDir);
        restoreTools();
        clearAuditExemption();
        pending = undefined;
        ctx.ui.notify(`skill-import rejected: ${reason}`, "warning");
    };

    /** One read-only audit turn: narrowed tools, the session-bound exemption, the prompt. */
    const startAuditTurn = (current: PendingImport, prompt: string): void => {
        current.auditPrompt = prompt;
        current.auditStarted = false;
        current.assistantText = "";
        if (current.session !== undefined) {
            registerAuditTurn(current.session, prompt);
            auditSession = current.session;
        }
        pi.sendUserMessage(prompt);
    };

    const settleReaudit = async (
        current: PendingImport,
        mode: { kind: "reaudit"; subject: SkillSubject },
        reply: AuditReply<"PASS" | "REVIEW">,
        ctx: ExtensionContext,
    ): Promise<void> => {
        const subject = mode.subject;
        let approved = false;
        try {
            approved = await ctx.ui.confirm(`Re-audit skill ${subject.name}?`, reauditSummary(subject, reply));
        } catch {
            approved = false;
        }
        if (!approved) return reject(ctx, "declined");
        const permissions = subject.standalone
            ? undefined
            : await askPermissionApproval(ctx, subject.name, parsePermissionsFile(subject.dir, os.homedir()));

        // The hash is taken again after the audit: the folder must be exactly the bytes
        // the dialog showed, or nothing is written (AC15).
        const rehashed = subject.standalone ? hashSkillFile(subject.dir) : hashSkillFolder(subject.dir);
        if ("error" in rehashed || rehashed.treeSha256 !== subject.treeSha256) {
            pending = undefined;
            clearAuditExemption();
            ctx.ui.notify(
                `skill-import refused: ${subject.name} changed after the audit; nothing written — re-run /skill-import --reaudit ${subject.name}`,
                "error",
            );
            return;
        }
        pending = undefined;
        clearAuditExemption();
        try {
            const written = writeRunLedger(
                current,
                [entryFor(subjectIdentity(subject), reply.verdict, { permissionsSha256: confirmedPermissions(subject.dir, permissions), riskTier: reply.riskTier })],
            );
            ctx.ui.notify(
                `skill-import: reaudited ${subject.name}; ledger entry ${subject.key} written to ${written}`,
                "info",
            );
        } catch (error) {
            ctx.ui.notify(`skill-import failed: ${(error as Error).message}`, "error");
            return;
        }
    };

    const settleImport = async (
        current: PendingImport,
        mode: { kind: "install"; staged: StagedSkill; target: Target; source: string; commit: string | null },
        reply: AuditReply<"PASS" | "REVIEW">,
        ctx: ExtensionContext,
    ): Promise<void> => {
        const { staged, target, source, commit } = mode;
        const { libraryRepo } = current;
        let approved = false;
        try {
            approved = await ctx.ui.confirm(`Install skill ${staged.name}?`, summary(mode, libraryRepo, reply));
        } catch {
            approved = false;
        }
        if (!approved) return reject(ctx, "declined");
        const permissions = await askPermissionApproval(ctx, staged.name, parsePermissionsFile(staged.stagingDir, os.homedir()));

        const result = installStaged({
            staged,
            libraryRepo,
            target,
            source,
            commit,
            verdict: reply.verdict,
        });
        removeStaging(staged.stagingDir);
        pending = undefined;
        clearAuditExemption();
        if (isError(result)) {
            ctx.ui.notify(`skill-import failed: ${result.error}`, "error");
            return;
        }
        // The ledger entry lands right after the rename, with the hash the dialog
        // showed: the only record of the approval is the one the gate verifies (D1, D7).
        const kind = target === "skills" ? "project-skills" : "library";
        const entry = entryFor(
            { key: `${kind}:${staged.name}`, name: staged.name, locationKind: kind, treeSha256: staged.treeSha256, source, commit },
            reply.verdict,
            { permissionsSha256: confirmedPermissions(result.installedDir, permissions), riskTier: reply.riskTier },
        );
        try {
            upsertLedgerEntries(libraryRepo, [entry]);
        } catch (error) {
            ctx.ui.notify(
                `skill-import failed: the ledger entry was not written (${(error as Error).message}); ${staged.name} stays blocked until /skill-import --reaudit ${staged.name}`,
                "error",
            );
            return;
        }
        ctx.ui.notify(nextSteps(current, mode, result.installedDir), "info");
    };

    /** Drives the next audit turn; a byte-identical skill reuses the verdict without a turn. */
    const advanceAuditAll = async (current: PendingImport, run: AuditAllMode, ctx: ExtensionContext): Promise<void> => {
        while (run.cursor < run.subjects.length) {
            const next = run.subjects[run.cursor]!;
            const reused = run.audited.get(next.treeSha256);
            if (reused !== undefined) {
                run.rows.push({ subject: next, ...reused });
                run.cursor += 1;
                continue;
            }
            startAuditTurn(current, buildInPlaceAuditPrompt(next.dir, next.name, next.treeSha256));
            return;
        }
        await finishAuditAll(current, run, ctx);
    };

    const settleAuditAllTurn = async (
        current: PendingImport,
        run: AuditAllMode,
        reply: AuditReply<Verdict | undefined>,
        aborted: boolean,
        ctx: ExtensionContext,
    ): Promise<void> => {
        if (aborted) {
            // Cancel or abort anywhere: nothing written, tools restored, exemption cleared.
            discardPending();
            ctx.ui.notify("skill-import aborted: audit-all cancelled, nothing written", "warning");
            return;
        }
        const subject = run.subjects[run.cursor]!;
        run.audited.set(subject.treeSha256, { ...reply, files: subject.files });
        run.rows.push({ subject, ...reply, files: subject.files });
        run.cursor += 1;
        await advanceAuditAll(current, run, ctx);
    };

    const finishAuditAll = async (current: PendingImport, run: AuditAllMode, ctx: ExtensionContext): Promise<void> => {
        // Tools come back before any dialog, so no path leaves the session read-only.
        restoreTools();
        const writable = run.rows.filter((row) => row.verdict === "PASS" || row.verdict === "REVIEW");
        const notWritten = run.rows.filter((row) => row.verdict !== "PASS" && row.verdict !== "REVIEW");
        const notifyNotWritten = (): void => {
            const lines = [
                ...notWritten.map(
                    (row) =>
                        `  ${row.verdict === "BLOCK" ? "BLOCK" : "NO VERDICT"} — ${row.subject.name} (${row.subject.key}); fix or remove it, then re-run /skill-import --audit-all`,
                ),
                ...run.skipped.map((line) => `  unauditable — ${line}`),
            ];
            if (lines.length > 0) {
                ctx.ui.notify(["skill-import: no ledger entry for the following skills:", ...lines].join("\n"), "warning");
            }
        };
        if (writable.length === 0) {
            pending = undefined;
            clearAuditExemption();
            notifyNotWritten();
            return;
        }
        if (!ctx.hasUI) {
            pending = undefined;
            clearAuditExemption();
            ctx.ui.notify("skill-import rejected: no interactive session for approval", "warning");
            return;
        }
        let approved = false;
        try {
            approved = await ctx.ui.confirm(
                `Write ledger entries for ${writable.length} skill(s)?`,
                auditAllSummary(run, writable.length, runLedgerFile(current)),
            );
        } catch {
            approved = false;
        }
        pending = undefined;
        clearAuditExemption();
        if (!approved) {
            ctx.ui.notify("skill-import declined: nothing written", "warning");
            return;
        }
        const entries: LedgerEntry[] = [];
        for (const row of writable) {
            // Re-hash after the audit: the folder must be exactly the bytes the table showed.
            const rehashed = row.subject.standalone ? hashSkillFile(row.subject.dir) : hashSkillFolder(row.subject.dir);
            if ("error" in rehashed || rehashed.treeSha256 !== row.subject.treeSha256) {
                ctx.ui.notify(
                    `skill-import refused: ${row.subject.name} changed after its audit; nothing written — re-run /skill-import --audit-all`,
                    "error",
                );
                return;
            }
            entries.push(entryFor(subjectIdentity(row.subject), row.verdict === "PASS" ? "PASS" : "REVIEW", { riskTier: row.riskTier }));
        }
        try {
            const written = writeRunLedger(current, entries);
            ctx.ui.notify(`skill-import: wrote ${entries.length} ledger entries to ${written}`, "info");
        } catch (error) {
            ctx.ui.notify(`skill-import failed: ${(error as Error).message}`, "error");
            return;
        }
        notifyNotWritten();
    };

    pi.on("agent_settled", async (event, ctx: ExtensionContext) => {
        if (!pending?.auditing) return;
        const current = pending;
        if (!current.auditStarted) return reject(ctx, "audit never started");
        // One parse of the reply; an aborted run counts as empty text, so both come back undefined.
        const text = event.aborted ? "" : current.assistantText;
        const verdict = parseVerdict(text);
        const riskTier = parseRiskTier(text);
        if (current.mode.kind === "audit-all") {
            await settleAuditAllTurn(current, current.mode, { verdict, riskTier }, event.aborted, ctx);
            return;
        }
        restoreTools();
        if (verdict !== "PASS" && verdict !== "REVIEW") {
            return reject(ctx, event.aborted ? "aborted" : (verdict ?? "no verdict"));
        }
        if (!ctx.hasUI) return reject(ctx, "no interactive session for approval");
        if (current.mode.kind === "install") {
            await settleImport(current, current.mode, { verdict, riskTier }, ctx);
        } else {
            await settleReaudit(current, current.mode, { verdict, riskTier }, ctx);
        }
    });

    /** Resolves `--reaudit <name>` to one folder across every root; refuses missing/ambiguous names. */
    const resolveReauditSubject = (repoRoot: string, agentDir: string, name: string): SkillSubject | { error: string } => {
        const home = os.homedir();
        const roots = skillRoots(repoRoot, agentDir, home);
        const candidates: Array<{ root: SkillRoot; dir: string; standalone: boolean }> = [];
        for (const root of roots) {
            const folder = path.join(root.root, name);
            if (isDirectory(folder)) candidates.push({ root, dir: folder, standalone: false });
            if (root.scanned) {
                let names: string[];
                try {
                    names = fs.readdirSync(root.root);
                } catch {
                    continue;
                }
                for (const child of names) {
                    if (!child.endsWith(".md")) continue;
                    const file = path.join(root.root, child);
                    if (!isFile(file)) continue;
                    let skillName: string | undefined;
                    try {
                        skillName = readSkillName(fs.readFileSync(file, "utf8"));
                    } catch {
                        skillName = undefined;
                    }
                    if (skillName === name) candidates.push({ root, dir: file, standalone: true });
                }
            }
        }
        if (candidates.length === 0) {
            return { error: `no installed skill named "${name}" found in any skill root\n${USAGE}` };
        }
        const ledgers = loadRootLedgers(roots, agentDir);
        if ("error" in ledgers) return ledgers;
        const subjects: SkillSubject[] = [];
        for (const candidate of candidates) {
            let skillName: string | undefined;
            try {
                // A standalone candidate IS the SKILL.md; a folder's sits inside it.
                skillName = readSkillName(
                    fs.readFileSync(candidate.standalone ? candidate.dir : path.join(candidate.dir, "SKILL.md"), "utf8"),
                );
            } catch {
                skillName = undefined;
            }
            if (skillName === undefined) {
                return { error: `${candidate.dir} has no readable SKILL.md name\n${USAGE}` };
            }
            if (skillName !== name) {
                return { error: `${candidate.dir} holds skill "${skillName}", not "${name}"\n${USAGE}` };
            }
            if (!NAME_PATTERN.test(skillName)) {
                return { error: `skill name in ${candidate.dir} must match ${NAME_PATTERN}\n${USAGE}` };
            }
            const key = ledgerKeyOf(candidate.root, skillName);
            const inspected = candidate.standalone ? inspectSkillFile(candidate.dir) : inspectSkillFolder(candidate.dir);
            if (isError(inspected)) return { error: inspected.error };
            const prior = ledgers.get(candidate.root.ledgerPath)?.get(key) ?? null;
            const { source, commit } = provenanceFor(candidate.root, candidate.dir, prior, repoRoot);
            subjects.push({
                root: candidate.root,
                dir: candidate.dir,
                standalone: candidate.standalone,
                name: skillName,
                key,
                treeSha256: inspected.treeSha256,
                files: inspected.files,
                source,
                commit,
                prior,
            });
        }
        // A global-skills copy whose bytes match the project copy is the sync mirror: the gate
        // lets it verify against the project-skills entry, so it is one skill, not a rival.
        const distinct = subjects.filter(
            (subject) =>
                subject.root.kind !== "global-skills" ||
                !subjects.some((other) => other.root.kind === "project-skills" && other.treeSha256 === subject.treeSha256),
        );
        const keys = new Set(distinct.map((subject) => subject.key));
        if (keys.size > 1) {
            // A project skill plus a global copy with other bytes is a stale sync mirror, not a
            // rival skill: the same sync remedy as byte-different library copies applies.
            const kinds = distinct.map((subject) => subject.root.kind).sort();
            const staleMirror = kinds.length === 2 && kinds[0] === "global-skills" && kinds[1] === "project-skills";
            return {
                error: `ambiguous: "${name}" lives under different ledger keys (${[...keys].join(", ")}) at ${subjects.map((subject) => subject.dir).join(", ")}\n${staleMirror ? `${BYTES_DIFFER_REMEDY}\n` : ""}${USAGE}`,
            };
        }
        if (new Set(subjects.map((subject) => subject.treeSha256)).size > 1) {
            return {
                error: `ambiguous: the copies of "${name}" differ in bytes at ${subjects.map((subject) => subject.dir).join(", ")}\n${BYTES_DIFFER_REMEDY}\n${USAGE}`,
            };
        }
        // Byte-identical copies (a synced mirror) are one skill: one key, one hash decides.
        return distinct[0]!;
    };

    /** Every skill in every root the gate would block: no valid entry (missing, hash mismatch, or a version change). */
    const enumerateSubjects = (repoRoot: string, agentDir: string): { subjects: SkillSubject[]; skipped: string[] } | { error: string } => {
        const home = os.homedir();
        const roots = skillRoots(repoRoot, agentDir, home);
        const ledgers = loadRootLedgers(roots, agentDir);
        if ("error" in ledgers) return ledgers;
        const state = loadGateState(repoRoot, agentDir, home);
        const subjects: SkillSubject[] = [];
        const skipped: string[] = [];
        const consider = (root: SkillRoot, dir: string, standalone: boolean): void => {
            let name: string | undefined;
            try {
                name = readSkillName(fs.readFileSync(standalone ? dir : path.join(dir, "SKILL.md"), "utf8"));
            } catch {
                name = undefined;
            }
            if (name === undefined) {
                // A plain root-level `.md` without a frontmatter name is not a skill; a folder
                // with no readable name cannot be keyed, audited, or verified.
                if (!standalone) skipped.push(`${dir}: no readable skill name`);
                return;
            }
            if (!NAME_PATTERN.test(name)) {
                skipped.push(`${dir}: skill name must match ${NAME_PATTERN}`);
                return;
            }
            const inspected = standalone ? inspectSkillFile(dir) : inspectSkillFolder(dir);
            if (isError(inspected)) {
                skipped.push(`${dir}: ${inspected.error}`);
                return;
            }
            if (verifyPath(state, dir).ok) return;
            const key = ledgerKeyOf(root, name);
            const prior = ledgers.get(root.ledgerPath)?.get(key) ?? null;
            const { source, commit } = provenanceFor(root, dir, prior, repoRoot);
            subjects.push({
                root,
                dir,
                standalone,
                name,
                key,
                treeSha256: inspected.treeSha256,
                files: inspected.files,
                source,
                commit,
                prior,
            });
        };
        for (const root of roots) {
            if (isFile(path.join(root.root, "SKILL.md"))) {
                // The root itself is one skill (loader rule: a directory holding SKILL.md).
                consider(root, root.root, false);
                continue;
            }
            let names: string[];
            try {
                names = fs.readdirSync(root.root).sort();
            } catch {
                continue;
            }
            for (const child of names) {
                const full = path.join(root.root, child);
                if (isDirectory(full)) consider(root, full, false);
                else if (root.scanned && child.endsWith(".md") && isFile(full)) consider(root, full, true);
            }
        }
        return { subjects, skipped };
    };

    pi.registerCommand("skill-import", {
        description: "Stage, audit, and install a new skill into the skill library",
        handler: async (args: string, ctx: ExtensionCommandContext) => {
            if (!ctx.hasUI) return refuse(ctx, "needs an interactive session for approval");
            if (!ctx.isIdle()) return refuse(ctx, "agent is busy");
            if (pending) return refuse(ctx, `import of ${pendingLabel(pending)} is still pending`);

            const agentDir = getAgentDir();
            const parsed = parseArgs(args);
            const scope = auditScope(ctx.cwd, agentDir, !isError(parsed) && parsed.mode !== "install");
            if (isError(scope)) return refuse(ctx, scope.error);
            const { libraryRepo, linked, realCwd, packageRoot } = scope;
            const insidePackage = packageRoot !== undefined;

            if (isError(parsed)) return refuse(ctx, parsed.error);
            if (parsed.mode === "reaudit") {
                // Any other cwd would write the entry to a ledger the package never reads.
                const owner = linkedOwnerOf(linked, parsed.name);
                if (owner !== undefined && owner !== realCwd) return refuse(ctx, startInsidePackage(parsed.name, owner));
            }
            if (parsed.mode !== "install" && !insidePackage) {
                // F10/M6: subjects come from ctx.cwd's roots while entries land in cwd's own
                // ledger; cwd must be the library repo or one of its git worktrees, else
                // the entries would record keys no checkout verifies against. Refused up
                // front: no audit turn, no tool narrowing.
                if (!countsAsLibraryRepo(ctx.cwd, libraryRepo)) {
                    return refuse(
                        ctx,
                        `--reaudit/--audit-all run only inside the library repo (${libraryRepo}) or one of its git worktrees; this session's cwd is ${ctx.cwd} — cd into the library repo first`,
                    );
                }
            }

            const catalogue = new Set(pi.getAllTools().map((tool) => tool.name));
            const auditTools = AUDIT_TOOLS.filter((name) => catalogue.has(name));
            if (auditTools.length === 0) return refuse(ctx, "no read-only tools available for the audit");

            const ledgerRoot = insidePackage ? realCwd! : ctx.cwd;
            if (parsed.mode === "reaudit") {
                const subject = resolveReauditSubject(ctx.cwd, agentDir, parsed.name);
                if ("error" in subject) return refuse(ctx, subject.error);
                const owner = linked.get(subject.root.root);
                if (owner !== undefined && owner !== realCwd) return refuse(ctx, startInsidePackage(subject.name, owner));
                if (insidePackage && subject.root.root !== packageRoot) {
                    return refuse(
                        ctx,
                        `inside the linked package ${realCwd} --reaudit records only the package's own skills (${packageRoot}); ${subject.name} lives at ${subject.dir}`,
                    );
                }
                pending = {
                    mode: { kind: "reaudit", subject },
                    libraryRepo,
                    ledgerRoot,
                    linkedPkg: insidePackage ? realCwd : undefined,
                    savedTools: [...pi.getActiveTools()],
                    session: ctx.sessionManager,
                    auditing: false,
                    auditPrompt: "",
                    auditStarted: false,
                    assistantText: "",
                };
                pi.setActiveTools([...auditTools]);
                pending.auditing = true;
                startAuditTurn(pending, buildInPlaceAuditPrompt(subject.dir, subject.name, subject.treeSha256));
                return;
            }
            if (parsed.mode === "audit-all") {
                const enumeration = enumerateSubjects(ctx.cwd, agentDir);
                if ("error" in enumeration) return refuse(ctx, enumeration.error);
                // Each linked skill is recorded only by a session inside its own package.
                const ownSubject = (subject: SkillSubject): boolean =>
                    insidePackage ? subject.root.root === packageRoot : !linked.has(subject.root.root);
                const ownSkipped = (line: string): boolean => {
                    const under = (root: string) => line.startsWith(`${root}${path.sep}`);
                    return insidePackage ? under(packageRoot!) : ![...linked.keys()].some(under);
                };
                let subjects = enumeration.subjects.filter(ownSubject);
                if (parsed.only !== undefined) {
                    // item 11: restrict the batch to the named skills so several sessions
                    // can audit disjoint subsets in parallel; a name the batch would not
                    // audit refuses up front rather than silently skipping it.
                    const known = new Set(subjects.map((subject) => subject.name));
                    const unknown = parsed.only.filter((name) => !known.has(name));
                    if (unknown.length > 0) {
                        return refuse(
                            ctx,
                            `--only names no unrecorded skill: ${unknown.join(", ")} (absent, already verified, or unauditable); re-run without --only to see the unaudited set\n${USAGE}`,
                        );
                    }
                    subjects = subjects.filter((subject) => parsed.only!.includes(subject.name));
                }
                if (subjects.length === 0) {
                    ctx.ui.notify(
                        "skill-import: nothing to audit — every installed skill already verifies against the ledger",
                        "info",
                    );
                    return;
                }
                const run: AuditAllMode = {
                    kind: "audit-all",
                    subjects,
                    rows: [],
                    audited: new Map(),
                    cursor: 0,
                    skipped: enumeration.skipped.filter(ownSkipped),
                };
                pending = {
                    mode: run,
                    libraryRepo,
                    ledgerRoot,
                    linkedPkg: insidePackage ? realCwd : undefined,
                    savedTools: [...pi.getActiveTools()],
                    session: ctx.sessionManager,
                    auditing: false,
                    auditPrompt: "",
                    auditStarted: false,
                    assistantText: "",
                };
                pi.setActiveTools([...auditTools]);
                pending.auditing = true;
                await advanceAuditAll(pending, run, ctx);
                return;
            }

            const sourceDir = path.resolve(ctx.cwd, expandHomePath(parsed.sourcePath));
            if (!isDirectory(sourceDir)) return refuse(ctx, `not a directory: ${sourceDir}\n${USAGE}`);

            // Plain-text read of .git; asked before staging so a cancel leaves nothing behind.
            const provenance = readGitProvenance(sourceDir);
            let source = provenance.source;
            let isLocal = false;
            if (source === null) {
                const answer = await ctx.ui.input(
                    "Source URL of this skill (type local for a skill you wrote yourself)",
                    "https://example.com/owner/repo.git or local",
                );
                const typed = answer === undefined ? "" : sanitizeSource(answer);
                if (typed === "") return refuse(ctx, `cancelled: no source given\n${NO_SOURCE_HINT}`);
                isLocal = typed === "local";
                source = typed;
            }
            if (parsed.target === "skills" && !isLocal) {
                return refuse(ctx, "third-party skills go to the library only");
            }

            const staged = stageSkill(sourceDir, stagingRoot());
            if (isError(staged)) return refuse(ctx, staged.error);
            const collision = findCollision(libraryRepo, staged.name);
            if (collision) {
                removeStaging(staged.stagingDir);
                return refuse(ctx, `name taken: ${collision}\n${NAME_TAKEN_REMEDY}`);
            }

            const flagged = staged.files.filter((file) => file.flags.length > 0);
            ctx.ui.notify(
                [
                    `skill-import: staged ${staged.name} (${staged.files.length} files)`,
                    `Tree hash: ${staged.treeSha256}`,
                    ...(flagged.length > 0
                        ? ["Flagged:", ...flagged.map((file) => `  ${file.relPath} [${file.flags.join(", ")}]`)]
                        : []),
                ].join("\n"),
                "info",
            );

            const auditPrompt = buildAuditPrompt(staged.stagingDir, staged.name, staged.treeSha256);
            pending = {
                mode: { kind: "install", staged, target: parsed.target, source, commit: provenance.commit },
                libraryRepo,
                ledgerRoot: libraryRepo,
                linkedPkg: undefined,
                savedTools: [...pi.getActiveTools()],
                session: ctx.sessionManager,
                auditing: false,
                auditPrompt,
                auditStarted: false,
                assistantText: "",
            };
            pi.setActiveTools([...auditTools]);
            pending.auditing = true;
            // Install mode goes through the same session-bound registration (review F1):
            // a bare sendUserMessage here would leave the audit turn unregistered.
            startAuditTurn(pending, auditPrompt);
        },
    });
}

function summary(mode: { kind: "install"; staged: StagedSkill; target: Target; source: string; commit: string | null }, libraryRepo: string, reply: AuditReply<"PASS" | "REVIEW">): string {
    const { staged, target, source, commit } = mode;
    const flagged = staged.files.filter((file) => file.flags.length > 0);
    return [
        `Verdict: ${reply.verdict}`,
        `Risk tier: ${reply.riskTier ?? "none"}`,
        `Skill: ${staged.name}`,
        `Tree hash: ${staged.treeSha256}`,
        `Source: ${source}`,
        `Commit: ${commit ?? "unknown"}`,
        `Files: ${staged.files.length} files`,
        `Flagged: ${flagged.length > 0 ? flagged.map((file) => `${file.relPath} [${file.flags.join(", ")}]`).join("; ") : "none"}`,
        `Installs to: ${path.join(libraryDirOf(libraryRepo, target), staged.name)}`,
        permissionsLine(staged.stagingDir, false),
    ].join("\n");
}

function nextSteps(current: PendingImport, mode: { kind: "install"; staged: StagedSkill; target: Target }, installedDir: string): string {
    const { name } = mode.staged;
    return [
        `skill-import: installed ${name} at ${installedDir}`,
        "Next steps (you):",
        ...(mode.target === "library"
            ? [`  1. Add an index row to .pi/skill-library/AGENTS.md, for example: | <topic> | \`${name}\` |`]
            : []),
        "  2. Check the relative links inside the skill resolve against its own folder.",
        "  3. Review the files and the new ledger entry, then commit them in " + `${current.libraryRepo}.`,
        "  4. Run `npm run pi:sync-global` in a normal terminal, then restart pi.",
    ].join("\n");
}
