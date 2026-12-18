import path from "node:path";

// The trust-store locations every policy rule shares: places an agent must
// never point a project key or an overlay at, because reading or writing them
// means probing or cutting its own leash. Pure on purpose — no fs, no env —
// so any module can import it without side effects.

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