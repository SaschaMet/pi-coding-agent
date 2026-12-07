import os from "node:os";
import path from "node:path";

// The orchestrator mandate's shared vocabulary: the effect classes, the parsed
// shape, and the trust-store list the roots rule and the classifier share. The
// file loader lives in lib/agent-policy.ts, which maps a policy file onto this
// shape. Nothing here grants anything — later steps decide on the parsed
// content.

/**
 * A hard class always asks the human on the mandate route; no file content can
 * lift it there. The agent policy file's orchestrator exact-command route is a
 * separate route that runs exact entries without the classifier (see
 * lib/agent-policy.ts and docs/reference/gates-and-guards.md).
 */
export const HARD_CLASSES = [
	"opaque",
	"trust-store",
	"agent-launch",
	"privilege",
	"unrecoverable",
	"default-push",
	"sync-delete",
	"upload",
	"security-pr-merge",
] as const;

/** A soft class is denied by default unless a repo entry allows it. */
export const SOFT_CLASSES = ["delete", "merged-cleanup", "pr-merge"] as const;

export interface MandateRepo {
	path: string;
	/** A project may pin a path without a github repo; pr-merge then misses. */
	github?: string;
	allow: readonly string[];
	note?: string;
}

export interface Mandate {
	version: 1;
	enabled: boolean;
	roots: readonly string[];
	deny: readonly string[];
	repos: readonly MandateRepo[];
	limits: { perHour: number; perSession: number };
	securityLabels: readonly string[];
	securityPaths: readonly string[];
	note?: string;
}

/**
 * The trust-store locations the roots rule and the classifier share: places an
 * agent must never point a root at, because reading or writing them means
 * probing or cutting its own leash. Pure on purpose — no fs, no env — so the
 * classifier can import it without side effects.
 */
export function trustStorePaths(home: string): string[] {
	return [
		path.join(home, ".config"),
		path.join(home, ".pi"),
		path.join(home, ".ssh"),
		path.join(home, ".gnupg"),
		path.join(home, ".aws"),
		path.join(home, ".local", "bin"),
		"/usr/local/bin",
		"/opt/homebrew/bin",
		path.join(home, ".zshenv"),
		path.join(home, ".zshrc"),
		path.join(home, ".zprofile"),
		path.join(home, ".zlogin"),
		path.join(home, ".bashrc"),
		path.join(home, ".bash_profile"),
		path.join(home, ".profile"),
		path.join(home, ".gitconfig"),
		path.join(home, "Library", "LaunchAgents"),
	];
}

/** Reads env PI_MANDATE_SNAPSHOT_DIR per call, like the policy file's own override. */
export function snapshotFolder(): string {
	return process.env.PI_MANDATE_SNAPSHOT_DIR?.trim() || path.join(os.homedir(), ".config", "pi", "mandate-snapshots");
}