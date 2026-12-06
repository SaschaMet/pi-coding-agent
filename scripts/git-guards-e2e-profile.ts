// Renders the session profile a macOS Pi session would get in <cwd>, the way sandbox-bash.ts start() builds
// it, with the gh/ssh intercepts pointed at a staging agent folder. Used by git-guards-e2e.sh, outside Pi.
// Usage: tsx scripts/git-guards-e2e-profile.ts <cwd> <stage-agent-dir> <out.json>
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAllowlist } from "../.pi/security/git-write-allowlist.ts";
import { defaultBaseProfilePath, defaultPiLocalPath, loadPiLocal } from "../.pi/extensions/lib/extension-helpers.ts";
import {
	buildSessionProfile,
	canonicalPath,
	cmuxSocketDeny,
	factoryOwnerDeny,
	gitPointerLiterals,
	gitWriteDenyRules,
	linkedWorktreeGitWrites,
	type SessionProfileInput,
	sshAgentAccess,
	sshPublicKeys,
	ghConfigDirs,
	startFolderAccess,
	tmpDotenvDir,
} from "../.pi/extensions/lib/sandbox-bash.ts";

type Json = Record<string, unknown>;

function gitInputs(cwd: string, home: string): Pick<SessionProfileInput, "extraAllow" | "gitRules"> {
	const run = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], { cwd, encoding: "utf8" });
	const lines = run.status === 0 ? run.stdout.trim().split("\n") : [];
	if (lines.length < 3 || !lines[1] || !lines[2]) return { extraAllow: [], gitRules: [] };
	const common = canonicalPath(lines[1]);
	const top = canonicalPath(lines[2]);
	const dotGit = path.join(top, ".git");
	const main = fs.existsSync(dotGit) && fs.lstatSync(dotGit).isDirectory() && canonicalPath(dotGit) === common;
	const literals = gitPointerLiterals(common);
	if (!literals) throw new Error(`cannot list the git pointer files under ${common}`);
	const rules = gitWriteDenyRules({ top, common, main, literals });
	if (!rules) throw new Error(`a git path under ${top} cannot be a Seatbelt rule`);
	return { extraAllow: linkedWorktreeGitWrites(run.stdout, { cwd, home, tmpdir: os.tmpdir() }).allowWrite, gitRules: rules };
}

function main(): void {
	const [cwd, stage, out] = process.argv.slice(2);
	if (!cwd || !stage || !out) throw new Error("usage: git-guards-e2e-profile.ts <cwd> <stage-agent-dir> <out.json>");
	const home = os.homedir();
	const base = JSON.parse(fs.readFileSync(defaultBaseProfilePath(), "utf8")) as Json;
	const { access } = startFolderAccess(cwd, home);
	const input: SessionProfileInput = {
		access,
		platform: process.platform,
		// The cmux socket is denied to session bash in real renders; the e2e profile matches that.
		cmuxDeny: cmuxSocketDeny(process.env),
		// The software-factory owner folder is denied to session bash in real renders too.
		factoryOwnerDeny: factoryOwnerDeny(home),
		local: loadPiLocal(defaultPiLocalPath()),
		...(access === "readwrite" ? gitInputs(cwd, home) : { extraAllow: [], gitRules: [] }),
		realTmpdir: tmpDotenvDir(process.platform, canonicalPath(os.tmpdir()), canonicalPath(cwd)),
		sshAgent: process.platform === "darwin" ? sshAgentAccess(process.env) : undefined,
		sshPublicKeys: process.platform === "darwin" ? sshPublicKeys(home) : undefined,
		ghConfigDirs: process.platform === "darwin" ? ghConfigDirs(readAllowlist(os.userInfo().homedir)).dirs : undefined,
	};
	const profile = buildSessionProfile(base, input);
	// Only the guard command policies move to the staging copy; the session part stays as Pi renders it.
	// gh and ssh live under the macOS overrides, docker (both platforms) at the top level.
	const real = "$HOME/.pi/agent/";
	const staged = `${stage.replace(home, "$HOME").replace(/\/?$/, "/")}`;
	const restage = (table: Json, name: string) => {
		if (table[name] !== undefined) table[name] = JSON.parse(JSON.stringify(table[name]).replaceAll(real, staged));
	};
	const macos = (((profile.platform_overrides as Json).macos as Json).command_policies as Json).commands as Json;
	for (const name of ["ssh", "gh"]) restage(macos, name);
	restage((profile.command_policies as Json).commands as Json, "docker");
	fs.writeFileSync(out, JSON.stringify(profile, null, 2), { mode: 0o600 });
	process.stdout.write(`${access}\n`);
}

main();
