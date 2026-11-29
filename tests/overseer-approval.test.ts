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
      expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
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
      expect((await post(formToken!, "null")).status).toBe(403);
      expect((await post(formToken!)).status).toBe(200);
      await expect(post(formToken!)).rejects.toThrow();
    })();
    // Let test failures propagate without waiting for the approval timeout.
    await rehearsal;
  }, { timeoutMs: 5_000 });
  await rehearsal;
  expect(result).toBe("approved");
});

test("an observation serves a test notice and never accepts a form submission", async () => {
  let check: Promise<void> | undefined;
  const outcome = await promptOverseerInBrowser(request, async url => {
    check = (async () => {
      const page = await fetch(url);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("Browser launch test");
      expect(html).toContain("No approval was recorded");
      expect(html).not.toMatch(/<form|<button/);
      const response = await fetch(url, {
        method: "POST", headers: { origin: new URL(url).origin },
        body: new URLSearchParams({ token: "", decision: "approve" })
      });
      expect(response.status).toBe(405);
      expect(await response.text()).toContain("No approval was recorded");
    })();
    await check;
  }, { observeOnly: true, timeoutMs: 1_000 });
  await check;
  expect(outcome).toBe("timed_out");
});

test("no response times out", async () => {
  let openerSignal: AbortSignal | undefined;
  const outcome = await promptOverseerInBrowser(request, async (_url, signal) => {
    openerSignal = signal;
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  }, { timeoutMs: 50 });
  expect(outcome).toBe("timed_out");
  expect(openerSignal?.aborted).toBe(true);
});

test("a slow browser can fetch and approve after the opener warning", async () => {
  const warning = "[tt overseer] The browser is slow to open. The approval request is still waiting.\n";
  let warn!: () => void;
  const warned = new Promise<void>(resolve => { warn = resolve; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
    if (chunk === warning) warn();
    return true;
  });
  let pageUrl = "";
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  try {
    const outcome = promptOverseerInBrowser(request, async url => {
      await warned;
      pageUrl = url;
    }, { timeoutMs: 2_000, slowOpenAfterMs: 10, onOpened: open });
    await opened;
    const url = pageUrl;
    const html = await (await fetch(url)).text();
    const token = /name="token" value="([a-f0-9]+)"/.exec(html)?.[1];
    expect(token).toBeDefined();
    const response = await fetch(url, {
      method: "POST", headers: { origin: new URL(url).origin },
      body: new URLSearchParams({ token: token!, decision: "approve" })
    });
    expect(response.status).toBe(200);
    expect(await outcome).toBe("approved");
    expect(stderr.mock.calls.filter(([chunk]) => chunk === warning)).toHaveLength(1);
  } finally {
    stderr.mockRestore();
  }
});

test("the default prompt switch also applies when a caller passes its own environment", async () => {
  expect(process.env.TT_DISABLE_OVERSEER_PROMPTS).toBe("1");
  const opened = vi.fn();
  expect(await requestOverseerApproval(request, { DISPLAY: ":0" }, { onOpened: opened })).toEqual({
    decision: "unavailable", reason: "Browser prompts are disabled by TT_DISABLE_OVERSEER_PROMPTS."
  });
  expect(opened).not.toHaveBeenCalled();
});

test("an SSH caller gets the reason without attempting to open a browser", async () => {
  vi.stubEnv("TT_DISABLE_OVERSEER_PROMPTS", undefined);
  try {
    expect(await requestOverseerApproval(request, { SSH_CONNECTION: "fixture" })).toEqual({
      decision: "unavailable", reason: "Browser approval is unavailable over SSH."
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("browser opener failures report the cause without printing the secret route", async () => {
  let secretUrl = "";
  const outcome = await promptOverseerInBrowser(request, async url => {
    secretUrl = url;
    throw Object.assign(new Error(`Unable to open ${url}`), { code: 1, stderr: `Unable to open ${url}\nNo browser is registered.` });
  });
  expect(secretUrl).toContain("/approve/");
  expect(outcome).toEqual({ decision: "unavailable", reason:
    "The browser opener failed. code 1 · Unable to open [URL removed] No browser is registered." });
  expect(JSON.stringify(outcome)).not.toContain(secretUrl);
});

test("the fallback preserves the actual reason from the prompter on one line", async () => {
  const outcome = await fulfillOverseerApproval({ request, commit: () => { throw new Error("unexpected"); } },
    "Run tt overseer set fixture-overseer.", async () => { throw new Error("Console lookup failed.\nNo local display."); });
  expect(outcome).toEqual({ overseer_approval: "needs_operator",
    overseer_message: "Operator approval needed. The approval prompt failed. Console lookup failed. No local display. Run tt overseer set fixture-overseer." });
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
