import { describe, expect, it, vi } from "vitest";
import debugExtension from "../.pi/extensions/debug.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

function makeCtx(branch: unknown[]) {
  const notify = vi.fn();
  return {
    notify,
    ctx: {
      hasUI: true,
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
      ui: { notify, setWidget: vi.fn() },
    },
  };
}

describe("debug extension state", () => {
  it("does not share debug state between two extension instances", async () => {
    const piA = createFakePi();
    const piB = createFakePi();
    debugExtension(asExtensionAPI(piA));
    debugExtension(asExtensionAPI(piB));

    const active = [
      {
        type: "custom",
        customType: "debug-session",
        data: { active: true, originId: "origin-1", fixAttempts: 0 },
      },
    ];
    // Instance A restores an active debug session from its branch.
    const a = makeCtx(active);
    for (const h of piA.handlers.get("session_start") ?? []) h({}, a.ctx);

    // Instance B has no debug session in its own branch.
    const b = makeCtx([]);
    await piB.commands.get("end-debug")!.handler("", b.ctx);
    expect(b.notify).toHaveBeenCalledWith("Not in a debug session", "info");
  });
});
