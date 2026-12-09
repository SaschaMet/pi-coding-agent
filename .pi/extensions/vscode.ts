/**
 * The /code and /c commands: open VS Code in the session's current directory.
 * The editor runs detached and unreffed, so the Pi process never waits for it.
 */
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const VSCODE_REGISTERED = Symbol.for("pi.extensions.vscode.registered");

/** Spawn errors carry a message; anything else still needs readable text for the notify. */
const errorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/**
 * Starts a process and resolves once its start succeeded or failed. A missing
 * binary does not throw from `spawn`; it fires an 'error' event on the next
 * tick, and only by waiting for one of the two can the caller tell them apart.
 */
function launchDetached(command: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            reject(error instanceof Error ? error : new Error(String(error)));
        };
        const succeed = (): void => {
            if (settled) return;
            settled = true;
            resolve();
        };

        let child;
        try {
            child = spawn(command, args, { detached: true, stdio: "ignore" });
        } catch (error) {
            fail(error);
            return;
        }
        // The ENOENT 'error' event fires on the tick `spawn` queued it on, which
        // runs before the success tick below, so a dead binary never reads as started.
        child.on("error", fail);
        child.unref();
        process.nextTick(succeed);
    });
}

export default function vscodeExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[VSCODE_REGISTERED]) return;
    guardPi[VSCODE_REGISTERED] = true;

    const openInVsCode = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
        try {
            await launchDetached("code", [ctx.cwd]);
            ctx.ui.notify(`Opening VS Code in ${ctx.cwd}`, "info");
            return;
        } catch (codeError) {
            // The `code` CLI is an optional install; `open -a` covers a stock macOS.
            if (process.platform === "darwin") {
                try {
                    await launchDetached("open", ["-a", "Visual Studio Code", ctx.cwd]);
                    ctx.ui.notify(`Opening VS Code in ${ctx.cwd}`, "info");
                    return;
                } catch (openError) {
                    // Both routes are named, so the user knows what to install or fix.
                    ctx.ui.notify(
                        `Could not open VS Code in ${ctx.cwd}: ${errorMessage(codeError)}; fallback failed too: ${errorMessage(openError)}`,
                        "warning",
                    );
                    return;
                }
            }
            ctx.ui.notify(`Could not open VS Code in ${ctx.cwd}: ${errorMessage(codeError)}`, "warning");
        }
    };

    pi.registerCommand("code", {
        description: "Open VS Code in the session's current directory",
        handler: openInVsCode,
    });
    pi.registerCommand("c", {
        description: "Open VS Code in the session's current directory",
        handler: openInVsCode,
    });
}
