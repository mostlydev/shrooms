import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import type { OverseerApprovalRequest } from "./types.js";

const APPROVAL_TIMEOUT_MS = 90_000;
const SLOW_BROWSER_OPEN_MS = 10_000;
const execute = promisify(execFile);

export type ApprovalDecision = "approved" | "declined" | "timed_out" | "unavailable";
export type ApprovalPromptOutcome = ApprovalDecision | { decision: "unavailable"; reason: string };
export type ApprovalPrompter = (request: OverseerApprovalRequest) => Promise<ApprovalPromptOutcome>;

interface ApprovalPromptOptions {
  onOpened?: () => void;
  onPageFetched?: (userAgent: string | undefined) => void;
  timeoutMs?: number;
  slowOpenAfterMs?: number;
  observeOnly?: boolean;
}

function unavailable(reason: string): ApprovalPromptOutcome {
  return { decision: "unavailable", reason };
}

export function approvalErrorReason(error: unknown): string {
  const details = error as { stderr?: string; code?: string | number; signal?: string } | null;
  const stderr = typeof details?.stderr === "string" ? details.stderr.trim() : "";
  const text = stderr || (error instanceof Error ? error.message : String(error));
  // ExecFile errors can embed the launch URL, including its secret route.
  const safe = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[URL removed]")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/ +/g, " ").trim().slice(0, 200);
  return [details?.code !== undefined ? `code ${details.code}` : "", details?.signal ?? "", safe]
    .filter(Boolean).join(" · ") || "No further error detail was provided.";
}

function requestLabel(request: OverseerApprovalRequest): string {
  return request.previous ? "Move an overseer designation" : "Designate an overseer";
}

function requestDetails(request: OverseerApprovalRequest): string[] {
  const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const { caller, previous, rooms } = request;
  return [
    `${clean(caller.alias)} · ${caller.transport === "codex_queue" ? "Codex" : "Claude"} · ${clean(caller.agent_id)} · PID ${caller.pid}`,
    ...(previous ? [`Replacing ${clean(previous.agent_id)} (${previous.reachable ? "live" : "unverified"})`] : []),
    ...(rooms.length ? rooms.map(room => `${clean(room.canonical_path)} · ${room.room_id}`) : ["No rooms currently use this inbox."])
  ];
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]!);
}

function tokenMatches(actual: string | null, expected: string): boolean {
  return actual !== null && Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/** Bind one form to one in-memory request. Tokens and targets never arrive via CLI flags. */
export async function promptOverseerInBrowser(
  request: OverseerApprovalRequest,
  open: (url: string, signal: AbortSignal) => Promise<void>,
  options: ApprovalPromptOptions = {}
): Promise<ApprovalPromptOutcome> {
  const route = `/approve/${randomBytes(24).toString("hex")}`;
  const token = randomBytes(24).toString("hex");
  return new Promise(resolve => {
    let settled = false;
    let used = false;
    let pageFetched = false;
    let origin = "";
    let slowOpenTimer: ReturnType<typeof setTimeout> | undefined;
    const opener = new AbortController();
    const finish = (decision: ApprovalPromptOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(slowOpenTimer);
      opener.abort();
      server.close();
      server.closeAllConnections();
      resolve(decision);
    };
    const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // Chromium serializes the form's Origin as null under no-referrer.
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (settled || used || req.url !== route || `http://${req.headers.host ?? ""}` !== origin) {
        res.writeHead(404).end("This approval request is unavailable.");
        return;
      }
      if (req.method === "GET") {
        if (!pageFetched) {
          pageFetched = true;
          res.once("finish", () => options.onPageFetched?.(req.headers["user-agent"]));
        }
        if (options.observeOnly) {
          res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Rooms approval test</title>
<h1>Browser launch test</h1><p>This is a test. No approval was recorded. You can close this tab.</p></html>`);
          return;
        }
        const details = requestDetails(request).map(row => `<li>${escapeHtml(row)}</li>`).join("");
        res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Rooms approval</title>
<h1>${requestLabel(request)}</h1><ul>${details}</ul>
<form method="post" action="${route}"><input type="hidden" name="token" value="${token}">
<button name="decision" value="approve">Approve</button>
<button name="decision" value="decline">Decline</button></form></html>`);
        return;
      }
      if (options.observeOnly) {
        res.writeHead(405, { Allow: "GET" }).end("This is a test. No approval was recorded.");
        return;
      }
      if (req.method !== "POST" || req.headers.origin && req.headers.origin !== origin ||
          req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
        res.writeHead(403).end("Approval was refused.");
        return;
      }
      try {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 4096) {
            res.writeHead(413).end();
            return;
          }
        }
        const form = new URLSearchParams(body);
        const decision = form.get("decision");
        if (settled || used || !tokenMatches(form.get("token"), token) ||
            (decision !== "approve" && decision !== "decline")) {
          res.writeHead(403).end("Approval was refused.");
          return;
        }
        // Consume the form before awaiting any socket or database operation.
        used = true;
        clearTimeout(timer);
        const outcome = decision === "approve" ? "approved" : "declined";
        res.once("finish", () => finish(outcome));
        res.once("close", () => finish(outcome));
        res.end(outcome === "approved" ? "You approved this request. Check the rooms command for the result." : "Declined. You can close this page.");
      } catch {
        res.destroy();
      }
    });
    const timer = setTimeout(() => finish("timed_out"), options.timeoutMs ?? APPROVAL_TIMEOUT_MS);
    server.on("error", error => finish(unavailable(`Could not bind the loopback approval server. ${approvalErrorReason(error)}`)));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (settled) { server.close(); return; }
      if (!address || typeof address !== "object") {
        finish(unavailable("The loopback approval server did not report an address."));
        return;
      }
      origin = `http://127.0.0.1:${address.port}`;
      slowOpenTimer = setTimeout(() => {
        if (!pageFetched) process.stderr.write("[tt overseer] The browser is slow to open. The approval request is still waiting.\n");
      }, options.slowOpenAfterMs ?? SLOW_BROWSER_OPEN_MS);
      void Promise.resolve().then(() => open(origin + route, opener.signal)).then(() => {
        if (!settled) options.onOpened?.();
      }).catch(error => finish(unavailable(`The browser opener failed. ${approvalErrorReason(error)}`)))
        .finally(() => clearTimeout(slowOpenTimer));
    });
  });
}

export async function requestOverseerApproval(
  request: OverseerApprovalRequest,
  env: NodeJS.ProcessEnv = process.env,
  options: ApprovalPromptOptions = {}
): Promise<ApprovalPromptOutcome> {
  if (process.env.TT_DISABLE_OVERSEER_PROMPTS === "1" || env.TT_DISABLE_OVERSEER_PROMPTS === "1") {
    return unavailable("Browser prompts are disabled by TT_DISABLE_OVERSEER_PROMPTS.");
  }
  if (env.SSH_CONNECTION || env.SSH_TTY) return unavailable("Browser approval is unavailable over SSH.");

  let opener: string;
  if (process.platform === "darwin") {
    // The console owner identifies the local desktop independently of which
    // launchd bootstrap namespace started this particular command.
    try {
      const consoleUid = statSync("/dev/console").uid;
      if (!consoleUid || consoleUid !== process.getuid?.()) {
        return unavailable("The macOS desktop is not logged in as the requesting user.");
      }
    } catch (error) {
      return unavailable(`Could not verify the macOS desktop session. ${approvalErrorReason(error)}`);
    }
    opener = "/usr/bin/open";
  } else if (process.platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return unavailable("No local X11 or Wayland display was found.");
    opener = "xdg-open";
  } else {
    return unavailable(`Browser approval is unsupported on ${process.platform}.`);
  }
  return promptOverseerInBrowser(request, async (url, signal) => {
    await execute(opener, [url], { env, signal });
  }, {
    ...options,
    onOpened: options.onOpened ?? (() => {
      process.stderr.write(`[tt overseer] Waiting for browser approval for ${request.caller.alias}.\n`);
    })
  });
}
