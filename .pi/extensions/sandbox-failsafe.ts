import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi skips an extension whose load fails and carries on: at startup it then exits, but on /reload and in
// subagent sessions the built-in unsandboxed bash would stay active. This file therefore imports nothing
// from lib/ or security/ (a throwing import there is the failure it guards against) and asks at call time
// whether sandbox-bash answered. The event bus is the one object all extensions of a session share, and
// Pi drops a failed extension's subscriptions, so no answer means "not loaded".
const PING_CHANNEL = "sandbox-bash:loaded";
const REASON =
	"bash blocked: the sandbox extension did not load; restart pi after fixing the load error";

// A project copy of the sandbox extension stands down when a global twin exists, and that twin may be
// older and not answer the ping. This copy then stands down too: the global fail-safe, synced together
// with the global sandbox, is the one that matches it. Kept inline so no helper import can fail.
function globalSandboxActs(): boolean {
	try {
		const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
		// Real paths on both sides: the loader reports the resolved file, so a symlinked agent dir must
		// not make the global copy look like a project copy and stand down.
		const real = (p: string) => {
			try {
				return fs.realpathSync(p);
			} catch {
				return p;
			}
		};
		const globalExtensions = real(path.join(path.resolve(agentDir), "extensions"));
		const own = real(fileURLToPath(import.meta.url));
		if (own === globalExtensions || own.startsWith(globalExtensions + path.sep)) return false;
		return fs.existsSync(path.join(globalExtensions, "sandbox-bash.ts"));
	} catch {
		return false;
	}
}

export default function sandboxFailsafeExtension(pi: ExtensionAPI): void {
	if (globalSandboxActs()) return;
	function sandboxLoaded(): boolean {
		try {
			const reply: { loaded?: boolean } = {};
			pi.events.emit(PING_CHANNEL, reply);
			return reply.loaded === true;
		} catch {
			return false;
		}
	}

	pi.on("tool_call", async (event) => {
		if (event.toolName !== "bash") return undefined;
		return sandboxLoaded() ? undefined : { block: true, reason: REASON };
	});

	pi.on("user_bash", async () => {
		if (sandboxLoaded()) return undefined;
		return { result: { output: REASON, exitCode: 1, cancelled: false, truncated: false } };
	});
}
