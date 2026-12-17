// The machine-wide security rules, as data. guard-core.ts evaluates them; the
// PI extension, the Claude hook CLI, and the git pre-commit hook all load this
// one file, so a rule changes in one place for every adapter.

export type PatternMode = "block" | "warn";

export interface SecretPattern {
	name: string;
	source: string;
	flags?: string;
	mode: PatternMode;
}

export interface CommandRule {
	name: string;
	source: string;
	flags?: string;
}

/** Where a scan runs: a prompt about to reach a model, or text staged for a commit. */
export type ScanScope = "prompt" | "commit";

/** A run of words that are all on one public word list, such as a wallet seed phrase. */
export interface WordRunPattern {
	name: string;
	/** One lower-case word per line; a relative path resolves next to guard-core.ts. */
	wordListFile: string;
	wordCount: number;
	/** Consecutive list words that make a hit. */
	minRun: number;
	/** Distinct words a window of minRun must hold; prose repeats its small words. */
	minDistinct: number;
	/** Characters stripped from a token's start; the word after them starts a fresh run (an opening quote). */
	openingQuotes: string;
	/** Sentence punctuation and closing quotes stripped from a token's end; the word before them counts and ends the run. */
	closingMarks: string;
	/** Tokens that only mark a list item; they neither count nor break the run. */
	bulletMarkers: string[];
	/** Characters that end a numbered item marker such as `1.` or `1)`; such a token is neutral like a bullet. */
	numberMarkerEnds: string;
	/** Characters a numbered item marker's number is made of. */
	numberMarkerDigits: string;
	/** Most digits in a numbered marker: a phrase has at most 24 items, and a longer number (a year, a version) must keep breaking the run. */
	numberMarkerMaxDigits: number;
	modes: Record<ScanScope, PatternMode>;
}

export interface Policy {
	envAllowedSuffixes: string[];
	credentialHomeDirs: string[];
	credentialHomeFiles: string[];
	credentialExtensions: string[];
	credentialDirNames: string[];
	protectedBranches: string[];
	rmFlag: string;
	rmDangerousTarget: string;
	commandRules: CommandRule[];
	secretPatterns: SecretPattern[];
	seedPhrase: WordRunPattern;
	maxScanChars: number;
	rotateSentence: string;
}

export const policy: Policy = {
	envAllowedSuffixes: ["example", "sample", "template", "dist", "defaults", "vault"],
	// .secrets holds the server's relocated .env files; credentialDirNames matches only `secrets`.
	// .config/gh holds the gh token, pi-git-write.json the human's write allowlist: only the gh and ssh
	// command sandboxes may read them. .config/glab-cli holds the GitLab token: only the glab command sandbox.
	// .mcp-auth is an MCP OAuth token cache, .codex/auth.json another coding CLI's auth file, and
	// .claude.json Claude Code's user config, which can hold tokens.
	credentialHomeDirs: [".ssh", ".aws", ".gnupg", ".kube", ".secrets", ".config/gh", ".config/glab-cli", ".mcp-auth"],
	credentialHomeFiles: [".npmrc", ".pi/agent/auth.json", ".pi/agent/models.json", ".claude/.credentials.json", ".config/nono/pi-git-write.json", ".codex/auth.json", ".claude.json"],
	credentialExtensions: [".pem", ".key"],
	// .gh: a per-repo gh config (direnv GH_CONFIG_DIR=<repo>/.gh) holds a token inside a project folder.
	credentialDirNames: ["secrets", ".gh"],
	protectedBranches: ["main", "master", "production", "release/*"],
	// Lookahead form of `-[a-zA-Z]*[rRf][a-zA-Z]*`, which is quadratic on one long dash word.
	rmFlag: String.raw`^(?:-(?=[a-zA-Z]*[rRf])[a-zA-Z]*|--recursive|--force)$`,
	// Matched after normalization: quotes stripped, $HOME and the literal home path
	// rewritten to "~", trailing slashes removed.
	rmDangerousTarget: String.raw`^(?:/|/\*|/[^/*]+|~[^/*]*|~[^/*]*/\*|~[^/*]*/[^/*]+)$`,
	// The first two rules run from each line start only (flag m), skip to the first trigger
	// word, then commit to the earliest later token: a succeeded lookahead and `(?=(…))\1`
	// never backtrack. A plain `curl.*\|.*sh` retries from every `curl` and is quadratic,
	// and the Claude hook allows a call whose check outlasts its timeout. Only the last `-o`
	// on a line can have whitespace that crosses a line break, so the third alternative
	// covers the one `/tmp` the earliest `-o` cannot reach.
	commandRules: [
		{
			name: "pipe-to-shell",
			source:
				String.raw`^(?:(?!\b(?:curl|wget)\b).)*\b(?:curl|wget)\b(?=.*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b)` +
				String.raw`|^(?:(?!curl).)*curl(?=(.*?-o\s*/tmp))\1(?=(.*?&&))\2.*bash` +
				String.raw`|^(?:(?!curl).)*curl.*-o[^\S\n\r\u2028\u2029]*[\n\r\u2028\u2029]\s*/tmp(?=(.*?&&))\3.*bash`,
			flags: "im",
		},
		{
			name: "data exfiltration host",
			source:
				String.raw`^(?:(?!\b(?:curl|wget|nc|ncat|rsync|scp|sftp|socat|telnet)\b).)*\b(?:curl|wget|nc|ncat|rsync|scp|sftp|socat|telnet)\b` +
				String.raw`(?=.*\b(?:ngrok|burp|requestbin|pipedream|webhook\.site|hookbin|canarytokens)\b)`,
			flags: "im",
		},
		{
			name: "permission escalation flag",
			source: String.raw`--dangerously-skip-permissions|--bypass-permissions`,
			flags: "i",
		},
	],
	secretPatterns: [
		{ name: "AWS access key ID", source: String.raw`\bAKIA[0-9A-Z]{16}\b`, mode: "block" },
		{
			name: "GitHub token (PAT / OAuth / server-to-server / user / refresh)",
			source: String.raw`\bgh[pousr]_[A-Za-z0-9_]{36,}\b`,
			mode: "block",
		},
		{ name: "Anthropic API key", source: String.raw`\bsk-ant-[A-Za-z0-9\-_]{50,}\b`, mode: "block" },
		{ name: "OpenAI API key", source: String.raw`\bsk-(proj-)?[A-Za-z0-9\-_]{40,}\b`, mode: "block" },
		{ name: "Google API key", source: String.raw`\bAIza[0-9A-Za-z\-_]{35}\b`, mode: "block" },
		{ name: "Slack token", source: String.raw`\bxox[abprs]-[A-Za-z0-9\-]{10,}\b`, mode: "block" },
		{ name: "Stripe key", source: String.raw`\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{24,}\b`, mode: "block" },
		{ name: "1Password service account token", source: String.raw`\bops_[A-Za-z0-9+/=]{40,}\b`, mode: "block" },
		{
			name: "PEM private-key block header",
			source: String.raw`-----BEGIN\s+(RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED|PRIVATE)(\s+PRIVATE)?\s+KEY-----`,
			mode: "block",
		},
		// Warn only: SHA-256 digests (Docker @sha256:, lockfile hashes) look the same.
		{
			name: "Hex private key (64 hex chars)",
			source: String.raw`(?<![a-fA-F0-9])(0x)?[a-fA-F0-9]{64}(?![a-fA-F0-9])`,
			mode: "warn",
		},
		// Warn only: too many config reads look like assignments.
		{
			name: "Secret-like variable assignment",
			source: String.raw`\b(api[_-]?key|api[_-]?secret|auth[_-]?token|access[_-]?token|secret[_-]?key|private[_-]?key|passphrase|mnemonic|seed[_-]?phrase)\s*[=:]\s*["` + "`" + String.raw`']?[A-Za-z0-9+/=_\-]{16,}["` + "`" + String.raw`']?`,
			flags: "i",
			mode: "warn",
		},
	],
	// A wallet seed phrase: BIP39 English words separated by whitespace, with list markers
	// skipped and a closing mark allowed after a word. Dictated prose can be 12 list words in
	// a row but repeats its small words; a real 12-word phrase repeats one word in about 3% of
	// cases, so a window may hold one repeat. A commit only warns: a committed word list or
	// test fixture is plain list words and must not stop every commit.
	seedPhrase: {
		name: "BIP39 seed phrase",
		wordListFile: "bip39-english.txt",
		wordCount: 2048,
		minRun: 12,
		minDistinct: 11,
		// A comma, colon, semicolon or any other character touching a word still breaks the run.
		openingQuotes: "\"'“‘„",
		closingMarks: ".!?\"'”’“",
		bulletMarkers: ["-", "*", "•"],
		numberMarkerEnds: ".)",
		numberMarkerDigits: "0123456789",
		numberMarkerMaxDigits: 2,
		modes: { prompt: "block", commit: "warn" },
	},
	maxScanChars: 1_000_000,
	rotateSentence: "If this was a real key, rotate it now.",
};
