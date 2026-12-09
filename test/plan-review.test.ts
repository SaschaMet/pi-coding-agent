import { describe, expect, it, vi } from "vitest";
import planReviewExtension from "../.pi/extensions/plan-review.ts";
import { asExtensionAPI, createFakePi, type FakePi, type RegisteredCommand } from "./helpers/fake-pi.ts";

// The prompt is the whole contract: the agent that receives it does the search and the
// plannotator call, so any rewording changes behavior without any test failing elsewhere.
const PLAN_REVIEW_PROMPT = `Open Plannotator for review of the latest plan/spec or the current code changes. Steps: 1) Run \`git status --porcelain\` in the current directory. If the output is non-empty, call the plannotator tool with action 'review' on the current repository. 2) Otherwise, find the most recently modified markdown file under docs/specs/ and docs/plans/ (for example: find docs/specs docs/plans -name '*.md' -type f -exec stat -f '%m %N' {} + | sort -rn | head -1) and call the plannotator tool with action 'annotate' on that file with gate: true. 3) If neither exists, tell the user there is nothing to review.`;

type Notification = { message: string; level?: string };

const loadPi = (): FakePi & Record<string, any> => {
    const pi = createFakePi();
    planReviewExtension(asExtensionAPI(pi));
    return pi;
};

const invoke = async (pi: FakePi & Record<string, any>, name: string): Promise<Notification[]> => {
    const notifications: Notification[] = [];
    const ctx = {
        cwd: "/tmp/plan-review-demo",
        isIdle: () => true,
        ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
    };
    await (pi.commands.get(name) as RegisteredCommand).handler("", ctx);
    return notifications;
};

describe("plan-review extension /plan and /p", () => {
    it("registers /plan and /p with the same handler and description", () => {
        const pi = loadPi();
        const plan = pi.commands.get("plan");
        const alias = pi.commands.get("p");
        expect(plan).toBeDefined();
        expect(alias).toBeDefined();
        expect(alias!.handler).toBe(plan!.handler);
        expect(alias!.description).toBe(plan!.description);
        expect(plan!.description).toContain("Plannotator");
    });

    it("/plan dispatches the exact prompt to the session agent, then notifies", async () => {
        const pi = loadPi();
        const notifications = await invoke(pi, "plan");

        expect(pi.sentUserMessages).toEqual([PLAN_REVIEW_PROMPT]);
        expect(notifications).toHaveLength(1);
        expect(notifications[0].level).toBe("info");
        expect(notifications[0].message).toContain("Plannotator");
    });

    it("/p dispatches the same prompt", async () => {
        const pi = loadPi();
        await invoke(pi, "p");

        expect(pi.sentUserMessages).toEqual([PLAN_REVIEW_PROMPT]);
    });

    it("queues with deliverAs while the agent runs and sends plainly when idle", async () => {
        const pi = loadPi();
        const send = vi.spyOn(pi, "sendUserMessage");

        const runWith = async (idle: boolean): Promise<Notification[]> => {
            send.mockClear();
            const notifications: Notification[] = [];
            const ctx = {
                cwd: "/tmp/plan-review-demo",
                isIdle: () => idle,
                ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
            };
            await (pi.commands.get("plan") as RegisteredCommand).handler("", ctx);
            return notifications;
        };

        const busy = await runWith(false);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(PLAN_REVIEW_PROMPT, { deliverAs: "followUp" });
        expect(busy).toEqual([{ message: "Queued the Plannotator review after the current run", level: "info" }]);

        const idle = await runWith(true);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(PLAN_REVIEW_PROMPT, undefined);
        expect(idle).toEqual([{ message: "Dispatched the agent to open Plannotator for review", level: "info" }]);
    });

    it("registers each command once when loaded twice", () => {
        const pi = createFakePi();
        const register = vi.spyOn(pi, "registerCommand");
        planReviewExtension(asExtensionAPI(pi));
        planReviewExtension(asExtensionAPI(pi));

        expect(register.mock.calls.map((call) => call[0])).toEqual(["plan", "p"]);
    });
});
