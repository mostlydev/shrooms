import { expect, test, vi } from "vitest";
import { promptOverseerInBrowser, requestOverseerApproval } from "../src/overseer-approval.js";
import type { Runtime } from "../src/cli/runtime.js";
import { approveRoomOverseer, fulfillOverseerApproval } from "../src/cli/overseer-approval.js";
import type { OverseerApprovalRequest } from "../src/types.js";

const request: OverseerApprovalRequest = {
  caller: { alias: "fixture-overseer", transport: "codex_queue", agent_id: "codex:new", pid: 1234 },
  previous: { agent_id: "codex:previous", reachable: false },
  rooms: [{ room_id: "fixture-room", canonical_path: "/fixture/<workspace>" }]
};

test("browser consent requires both tokens on the exact loopback origin and is single-use", async () => {
  let rehearsal: Promise<void> | undefined;
  const result = await promptOverseerInBrowser(request, async url => {
    rehearsal = (async () => {
      const origin = new URL(url).origin;
      expect(new URL(url).hostname).toBe("127.0.0.1");
      expect((await fetch(`${origin}/approve/unbound`)).status).toBe(404);
      const page = await fetch(url);
      expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      const html = await page.text();
      expect(html).toContain("fixture-overseer · Codex · codex:new · PID 1234");
      expect(html).toContain("Replacing codex:previous (unverified)");
      expect(html).toContain("/fixture/&lt;workspace&gt;");
      const formToken = /name="token" value="([a-f0-9]+)"/.exec(html)?.[1];
      expect(formToken).not.toBe(new URL(url).pathname.split("/").at(-1));
      const post = (token: string, from = origin) => fetch(url, {
        method: "POST", headers: { origin: from }, body: new URLSearchParams({ token, decision: "approve" })
      });
      expect((await post("")).status).toBe(403);
      expect((await post(formToken!, "https://example.invalid")).status).toBe(403);
      expect((await post(formToken!)).status).toBe(200);
      await expect(post(formToken!)).rejects.toThrow();
    })();
    // Let test failures propagate without waiting for the approval timeout.
    await rehearsal;
  }, 5_000);
  await rehearsal;
  expect(result).toBe("approved");
});

test("no response times out and SSH reports unavailable without opening a page", async () => {
  expect(await promptOverseerInBrowser(request, async () => {}, 25)).toBe("timed_out");
  expect(await requestOverseerApproval(request, { SSH_CONNECTION: "fixture" })).toBe("unavailable");
});

test("the default prompt switch also applies when a caller passes its own environment", async () => {
  expect(process.env.TT_DISABLE_OVERSEER_PROMPTS).toBe("1");
  const opened = vi.fn();
  expect(await requestOverseerApproval(request, { DISPLAY: ":0" }, opened)).toBe("unavailable");
  expect(opened).not.toHaveBeenCalled();
});

test.each(["declined", "timed_out", "unavailable"] as const)("%s never commits a designation", async decision => {
  let committed = false;
  let registered = false;
  const result = await fulfillOverseerApproval({
    request, commit: () => { committed = true; throw new Error("unexpected commit"); },
    registerForManualApproval: () => { registered = true; }
  }, "Run tt overseer set fixture-overseer --in fixture-room.", async () => decision);
  expect(committed).toBe(false);
  expect(registered).toBe(decision !== "declined");
  expect(result.overseer_approval).toBe(decision === "declined" ? "declined" : "needs_operator");
  if (decision !== "declined") expect(result.overseer_message).toContain("tt overseer set fixture-overseer --in fixture-room");
});

test("a repeated timed-out launch returns the operator command without opening a prompt", async () => {
  const prepareOverseerDesignation = vi.fn(() => ({
    prior: { status: "needs_operator", alias: "fixture-overseer", registered: true }
  }));
  const runtime = { commands: { prepareOverseerDesignation } } as unknown as Runtime;
  const thread = "b906826a-c8a9-4e27-ad16-1bdfc68fa212";
  const result = await approveRoomOverseer(runtime, "fixture-room", {
    agent_id: "codex:fixture",
    process_metadata: { harness_name: "codex", harness_session_id: `harness:${thread}` }
  }, { CODEX_THREAD_ID: thread }, undefined, vi.fn(() => {
    throw new Error("Unexpected prompt");
  }));
  expect(prepareOverseerDesignation).toHaveBeenCalledOnce();
  expect(result).toEqual({
    overseer_approval: "needs_operator",
    overseer_message: "Operator approval needed. Run tt overseer set fixture-overseer --in fixture-room from the operator shell."
  });
});
