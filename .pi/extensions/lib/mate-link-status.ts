import fs from "node:fs";
import path from "node:path";

export const MATE_STATUS_KEY = "mate";
export const MATE_STATUS_CHANNEL = "mate.pi-extension.status";
export const LINKED_OFF_TEXT = "mate: linked · off";

/** Nearest ancestor (or the folder itself) holding a `.git` entry; a worktree's `.git` is a file. */
export function findGitRoot(start: string): string | undefined {
    let dir = path.resolve(start);
    for (;;) {
        if (fs.existsSync(path.join(dir, ".git"))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

/** True when the repo root's `.mate/companion` is a symlink (the link Mate's setup writes). */
export async function isMateLinked(cwd: string): Promise<boolean> {
    const root = findGitRoot(cwd);
    if (!root) return false;
    try {
        return (await fs.promises.lstat(path.join(root, ".mate", "companion"))).isSymbolicLink();
    } catch {
        return false;
    }
}
