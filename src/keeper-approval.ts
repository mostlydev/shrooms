import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { renderApprovalNoticePage, renderKeeperApprovalPage } from "./keeper-approval-page.js";
import type { KeeperApprovalRequest } from "./types.js";

const APPROVAL_TIMEOUT_MS = 90_000;
const SLOW_BROWSER_OPEN_MS = 10_000;
const execute = promisify(execFile);

export type ApprovalDecision = "approved" | "declined" | "timed_out" | "unavailable";
export type ApprovalPromptOutcome = ApprovalDecision | { decision: "unavailable"; reason: string };
export type ApprovalPrompter = (request: KeeperApprovalRequest) => Promise<ApprovalPromptOutcome>;

interface ApprovalPromptOptions {
  onOpened?: () => void;
  onPageFetched?: (userAgent: string | undefined) => void;
  timeoutMs?: number;
  slowOpenAfterMs?: number;
  observeOnly?: boolean;
  openVisibleChrome?: (url: string, signal: AbortSignal) => Promise<void>;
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

function tokenMatches(actual: string | null, expected: string): boolean {
  return actual !== null && Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/** Bind one form to one in-memory request. Tokens and targets never arrive via CLI flags. */
export async function promptKeeperInBrowser(
  request: KeeperApprovalRequest,
  open: (url: string, signal: AbortSignal) => Promise<void>,
  options: ApprovalPromptOptions = {}
): Promise<ApprovalPromptOutcome> {
  const route = `/approve/${randomBytes(24).toString("hex")}`;
  const token = randomBytes(24).toString("hex");
  return new Promise(resolve => {
    let settled = false;
    let used = false;
    let pageFetched = false;
    let retriedChrome = false;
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
      const styleNonce = randomBytes(16).toString("hex");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", `default-src 'none'; style-src 'nonce-${styleNonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // Chromium serializes the form's Origin as null under no-referrer.
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (settled || used || req.url !== route || `http://${req.headers.host ?? ""}` !== origin) {
        res.writeHead(404).end(renderApprovalNoticePage({
          title: "Rooms approval",
          badge: "Local approval",
          heading: "Approval unavailable",
          message: "This approval request is unavailable.",
          styleNonce
        }));
        return;
      }
      if (req.method === "GET") {
        // LaunchServices can send an ordinary URL to an automation profile.
        // Keep the same pending request and never give that profile a form.
        if (options.openVisibleChrome && /HeadlessChrome\//i.test(req.headers["user-agent"] ?? "")) {
          res.writeHead(204).end();
          if (!pageFetched && !retriedChrome) {
            retriedChrome = true;
            void options.openVisibleChrome(origin + route, opener.signal).catch(error =>
              finish(unavailable(`Could not open visible Chrome. ${approvalErrorReason(error)}`)));
          }
          return;
        }
        if (!pageFetched) {
          pageFetched = true;
          res.once("finish", () => options.onPageFetched?.(req.headers["user-agent"]));
        }
        if (options.observeOnly) {
          res.end(renderApprovalNoticePage({
            title: "Rooms approval test",
            badge: "Launch test",
            heading: "Browser launch test",
            message: "This is a test. No approval was recorded. You can close this tab.",
            styleNonce
          }));
          return;
        }
        res.end(renderKeeperApprovalPage(request, { route, token, styleNonce }));
        return;
      }
      if (options.observeOnly) {
        res.writeHead(405, { Allow: "GET" }).end(renderApprovalNoticePage({
          title: "Rooms approval test",
          badge: "Launch test",
          heading: "Browser launch test",
          message: "This is a test. No approval was recorded.",
          styleNonce
        }));
        return;
      }
      if (req.method !== "POST" || req.headers.origin && req.headers.origin !== origin ||
          req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
        res.writeHead(403).end(renderApprovalNoticePage({
          title: "Rooms approval",
          badge: "Local approval",
          heading: "Approval refused",
          message: "Approval was refused.",
          styleNonce
        }));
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
          res.writeHead(403).end(renderApprovalNoticePage({
            title: "Rooms approval",
            badge: "Local approval",
            heading: "Approval refused",
            message: "Approval was refused.",
            styleNonce
          }));
          return;
        }
        // Consume the form before awaiting any socket or database operation.
        used = true;
        clearTimeout(timer);
        const outcome = decision === "approve" ? "approved" : "declined";
        res.setHeader("Connection", "close");
        res.once("finish", () => finish(outcome));
        res.once("close", () => finish(outcome));
        res.end(renderApprovalNoticePage(outcome === "approved"
          ? {
              title: "Rooms approval",
              badge: "Local approval",
              heading: "Request approved",
              message: "You approved this request. Check the rooms command for the result.",
              styleNonce,
              statusPill: { label: "Approved", tone: "approved" }
            }
          : {
              title: "Rooms approval",
              badge: "Local approval",
              heading: "Request declined",
              message: "Declined. You can close this page.",
              styleNonce,
              statusPill: { label: "Declined", tone: "neutral" }
            }));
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
        if (!pageFetched) process.stderr.write("[tt keeper] The browser is slow to open. The approval request is still waiting.\n");
      }, options.slowOpenAfterMs ?? SLOW_BROWSER_OPEN_MS);
      void Promise.resolve().then(() => open(origin + route, opener.signal)).then(() => {
        if (!settled) options.onOpened?.();
      }).catch(error => finish(unavailable(`The browser opener failed. ${approvalErrorReason(error)}`)))
        .finally(() => clearTimeout(slowOpenTimer));
    });
  });
}

export async function requestKeeperApproval(
  request: KeeperApprovalRequest,
  env: NodeJS.ProcessEnv = process.env,
  options: ApprovalPromptOptions = {}
): Promise<ApprovalPromptOutcome> {
  if (process.env.TT_DISABLE_KEEPER_PROMPTS === "1" || env.TT_DISABLE_KEEPER_PROMPTS === "1") {
    return unavailable("Browser prompts are disabled by TT_DISABLE_KEEPER_PROMPTS.");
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
  return promptKeeperInBrowser(request, async (url, signal) => {
    await execute(opener, [url], { env, signal });
  }, {
    openVisibleChrome: process.platform === "darwin" ? async (url, signal) => {
      await execute(opener, ["-n", "-a", "Google Chrome", url], { env, signal });
    } : undefined,
    ...options,
    onOpened: options.onOpened ?? (() => {
      process.stderr.write(`[tt keeper] Waiting for browser approval for ${request.caller.alias}.\n`);
    })
  });
}
