import { expect, test, vi } from "vitest";
import { promptKeeperInBrowser, requestKeeperApproval } from "../src/keeper-approval.js";
import { renderKeeperApprovalPage } from "../src/keeper-approval-page.js";
import type { Runtime } from "../src/cli/runtime.js";
import { approveRoomKeeper, fulfillKeeperApproval } from "../src/cli/keeper-approval.js";
import type { KeeperApprovalRequest } from "../src/types.js";

const request: KeeperApprovalRequest = {
  caller: { alias: "fixture-keeper", transport: "codex_queue", agent_id: "codex:new", pid: 1234 },
  previous: { agent_id: "codex:previous", reachable: false },
  rooms: [{ room_id: "fixture-room", canonical_path: "/fixture/<workspace>" }]
};

const visibleText = (html: string) => html
  .replace(/<style[\s\S]*?<\/style>/g, " ")
  .replace(/<\/?(?:code|strong|span)[^>]*>/g, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, "&")
  .replace(/\s+/g, " ")
  .trim();

test("browser consent requires both tokens on the exact loopback origin and is single-use", async () => {
  let rehearsal: Promise<void> | undefined;
  const result = await promptKeeperInBrowser(request, async url => {
    rehearsal = (async () => {
      const origin = new URL(url).origin;
      expect(new URL(url).hostname).toBe("127.0.0.1");
      expect((await fetch(`${origin}/approve/unbound`)).status).toBe(404);
      const page = await fetch(url);
      const csp = page.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      const nonce = /style-src 'nonce-([a-f0-9]+)'/.exec(csp)?.[1];
      expect(nonce).toMatch(/^[a-f0-9]{32}$/);
      expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
      const html = await page.text();
      expect(html).toContain(`<style nonce="${nonce}">`);
      expect(html).not.toMatch(/https?:\/\/|<script|<link\b| style=/i);
      const text = visibleText(html);
      expect(text).toContain("Move a keeper designation");
      expect(text).toContain("fixture-keeper");
      expect(text).toContain("Codex");
      expect(text).toContain("codex:new");
      expect(text).toContain("PID 1234");
      expect(text).toContain("Replacing codex:previous (unverified)");
      expect(text).toContain("fixture-room");
      expect(html).toContain("/fixture/&lt;workspace&gt;");
      const formToken = /name="token" value="([a-f0-9]+)"/.exec(html)?.[1];
      expect(formToken).not.toBe(new URL(url).pathname.split("/").at(-1));
      const post = (token: string, from = origin) => fetch(url, {
        method: "POST", headers: { origin: from }, body: new URLSearchParams({ token, decision: "approve" })
      });
      expect((await post("")).status).toBe(403);
      expect((await post(formToken!, "https://example.invalid")).status).toBe(403);
      expect((await post(formToken!, "null")).status).toBe(403);
      const approved = await post(formToken!);
      expect(approved.status).toBe(200);
      const approvedCsp = approved.headers.get("Content-Security-Policy") ?? "";
      const approvedNonce = /style-src 'nonce-([a-f0-9]+)'/.exec(approvedCsp)?.[1];
      expect(approvedNonce).toMatch(/^[a-f0-9]{32}$/);
      expect(approvedNonce).not.toBe(nonce);
      const approvedHtml = await approved.text();
      expect(approvedHtml).toContain(`<style nonce="${approvedNonce}">`);
      expect(visibleText(approvedHtml)).toContain("You approved this request. Check the rooms command for the result.");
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
  const outcome = await promptKeeperInBrowser(request, async url => {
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
  const outcome = await promptKeeperInBrowser(request, async (_url, signal) => {
    openerSignal = signal;
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  }, { timeoutMs: 50 });
  expect(outcome).toBe("timed_out");
  expect(openerSignal?.aborted).toBe(true);
});

test("a slow browser can fetch and approve after the opener warning", async () => {
  const warning = "[tt keeper] The browser is slow to open. The approval request is still waiting.\n";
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
    const outcome = promptKeeperInBrowser(request, async url => {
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
  expect(process.env.TT_DISABLE_KEEPER_PROMPTS).toBe("1");
  const opened = vi.fn();
  expect(await requestKeeperApproval(request, { DISPLAY: ":0" }, { onOpened: opened })).toEqual({
    decision: "unavailable", reason: "Browser prompts are disabled by TT_DISABLE_KEEPER_PROMPTS."
  });
  expect(opened).not.toHaveBeenCalled();
});

test("an SSH caller gets the reason without attempting to open a browser", async () => {
  vi.stubEnv("TT_DISABLE_KEEPER_PROMPTS", undefined);
  try {
    expect(await requestKeeperApproval(request, { SSH_CONNECTION: "fixture" })).toEqual({
      decision: "unavailable", reason: "Browser approval is unavailable over SSH."
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("browser opener failures report the cause without printing the secret route", async () => {
  let secretUrl = "";
  const outcome = await promptKeeperInBrowser(request, async url => {
    secretUrl = url;
    throw Object.assign(new Error(`Unable to open ${url}`), { code: 1, stderr: `Unable to open ${url}\nNo browser is registered.` });
  });
  expect(secretUrl).toContain("/approve/");
  expect(outcome).toEqual({ decision: "unavailable", reason:
    "The browser opener failed. code 1 · Unable to open [URL removed] No browser is registered." });
  expect(JSON.stringify(outcome)).not.toContain(secretUrl);
});

test("the fallback preserves the actual reason from the prompter on one line", async () => {
  const outcome = await fulfillKeeperApproval({ request, commit: () => { throw new Error("unexpected"); } },
    "Run tt keeper set fixture-keeper.", async () => { throw new Error("Console lookup failed.\nNo local display."); });
  expect(outcome).toEqual({ keeper_approval: "needs_operator",
    keeper_message: "Operator approval needed. The approval prompt failed. Console lookup failed. No local display. Run tt keeper set fixture-keeper." });
});

test.each(["declined", "timed_out", "unavailable"] as const)("%s never commits a designation", async decision => {
  let committed = false;
  let registered = false;
  const result = await fulfillKeeperApproval({
    request, commit: () => { committed = true; throw new Error("unexpected commit"); },
    registerForManualApproval: () => { registered = true; }
  }, "Run tt keeper set fixture-keeper --in fixture-room.", async () => decision);
  expect(committed).toBe(false);
  expect(registered).toBe(decision !== "declined");
  expect(result.keeper_approval).toBe(decision === "declined" ? "declined" : "needs_operator");
  if (decision !== "declined") expect(result.keeper_message).toContain("tt keeper set fixture-keeper --in fixture-room");
});

test("a repeated timed-out launch returns the operator command without opening a prompt", async () => {
  const prepareKeeperDesignation = vi.fn(() => ({
    prior: { status: "needs_operator", alias: "fixture-keeper", registered: true }
  }));
  const runtime = { commands: { prepareKeeperDesignation } } as unknown as Runtime;
  const thread = "b906826a-c8a9-4e27-ad16-1bdfc68fa212";
  const result = await approveRoomKeeper(runtime, "fixture-room", {
    agent_id: "codex:fixture",
    process_metadata: { harness_name: "codex", harness_session_id: `harness:${thread}` }
  }, { CODEX_THREAD_ID: thread }, undefined, vi.fn(() => {
    throw new Error("Unexpected prompt");
  }));
  expect(prepareKeeperDesignation).toHaveBeenCalledOnce();
  expect(result).toEqual({
    keeper_approval: "needs_operator",
    keeper_message: "Operator approval needed. Run tt keeper set fixture-keeper --in fixture-room from the operator shell."
  });
});

test("single-room and set approval pages are self-contained, themed like Orrery, and escape all dynamic fields", () => {
  const singleHtml = renderKeeperApprovalPage({
    caller: { alias: 'overseer<"1">', transport: "claude_inbox", agent_id: "claude:<id>&1", pid: 777 },
    previous: { agent_id: "claude:<old>", reachable: true },
    rooms: [],
    sets: ["alpha<1>", "beta&2"]
  }, { route: "/approve/abc", token: "def", styleNonce: "0123456789abcdef0123456789abcdef" });

  expect(singleHtml).toContain("ui-sans-serif, system-ui");
  expect(singleHtml).toContain("color-scheme: dark");
  expect(singleHtml).toContain("--bg: #080f19");
  expect(singleHtml).toContain("<svg class=\"mark\"");
  expect(singleHtml).toContain('aria-hidden="true"');
  expect(singleHtml).toContain('<style nonce="0123456789abcdef0123456789abcdef">');
  expect(singleHtml).not.toMatch(/https?:\/\/|<script|<link\b|@import|url\(| style=/i);
  expect(singleHtml).toContain("overseer&lt;&quot;1&quot;&gt;");
  expect(singleHtml).toContain("claude:&lt;id&gt;&amp;1");
  expect(singleHtml).toContain("claude:&lt;old&gt;");
  expect(singleHtml).toContain("alpha&lt;1&gt;");
  expect(singleHtml).toContain("beta&amp;2");
  expect(visibleText(singleHtml)).toContain("Replacing claude:<old> (live)");
  expect(visibleText(singleHtml)).toContain("Also moves the keeper approval of sets alpha<1>, beta&2");
  expect(visibleText(singleHtml)).toContain("No rooms currently use this inbox.");
  expect(singleHtml).toContain('name="decision" value="approve">Approve</button>');
  expect(singleHtml).toContain('name="decision" value="decline">Decline</button>');

  const setHtml = renderKeeperApprovalPage({
    caller: { alias: "keeper-a", transport: "codex_queue", agent_id: "codex:a", pid: 888 },
    previous: { agent_id: "codex:old", reachable: false },
    rooms: [],
    set: {
      name: "team<set>",
      folders: [
        { canonical_path: "/repos/one", room_id: "room-1", approved: true, action: "already" },
        { canonical_path: "/repos/two\"quote\"", room_id: null, approved: false, action: "not_open" }
      ]
    }
  }, { route: "/approve/xyz", token: "tok", styleNonce: "fedcba9876543210fedcba9876543210" });

  expect(setHtml).toContain("<h1>Replace the keeper for set team&lt;set&gt;</h1>");
  expect(setHtml).toContain("/repos/two&quot;quote&quot;");
  expect(setHtml).toContain('class="badge badge-approved">already approved</span>');
  expect(setHtml).toContain('class="badge badge-new">NEW</span>');
  expect(setHtml).toContain("scope-item-new");
  expect(setHtml).not.toMatch(/https?:\/\/|<script|<link\b|@import|url\(| style=/i);
  expect(visibleText(setHtml)).toContain("Replacing codex:old (unverified)");
  expect(visibleText(setHtml)).toContain("Set team<set> · 2 folders · 1 new, 1 already approved");
});

test("a headless Chrome launch gets no form and retries once in visible Chrome", async () => {
  const visible = vi.fn(async (_url: string) => {});
  let launch = "";
  const result = await promptKeeperInBrowser(request, async url => {
    launch = url;
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url, { headers: { "user-agent": "HeadlessChrome/159" } });
      expect(response.status).toBe(204);
    }
    const html = await (await fetch(url)).text();
    const token = html.match(/name="token" value="([^"]+)"/)![1];
    await fetch(url, { method: "POST", body: new URLSearchParams({ token, decision: "decline" }) });
  }, { openVisibleChrome: visible, timeoutMs: 3000 });
  expect(result).toBe("declined");
  expect(visible).toHaveBeenCalledTimes(1);
  expect(visible.mock.calls[0][0]).toBe(launch);
});
