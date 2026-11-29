import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { ReadStream } from "node:tty";
import { promisify } from "node:util";
import type { OverseerApprovalRequest } from "./types.js";

const APPROVAL_TIMEOUT_MS = 90_000;
const execute = promisify(execFile);

export type ApprovalDecision = "approved" | "declined" | "timed_out" | "unavailable";
export type ApprovalPrompter = (request: OverseerApprovalRequest) => Promise<ApprovalDecision>;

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
  open: (url: string) => Promise<void>,
  timeoutMs = APPROVAL_TIMEOUT_MS
): Promise<ApprovalDecision> {
  const route = `/approve/${randomBytes(24).toString("hex")}`;
  const token = randomBytes(24).toString("hex");
  return new Promise(resolve => {
    let settled = false;
    let used = false;
    let origin = "";
    const finish = (decision: ApprovalDecision) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      resolve(decision);
    };
    const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (settled || used || req.url !== route || `http://${req.headers.host ?? ""}` !== origin) {
        res.writeHead(404).end("This approval request is unavailable.");
        return;
      }
      if (req.method === "GET") {
        const details = requestDetails(request).map(row => `<li>${escapeHtml(row)}</li>`).join("");
        res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Rooms approval</title>
<h1>${requestLabel(request)}</h1><ul>${details}</ul>
<form method="post" action="${route}"><input type="hidden" name="token" value="${token}">
<button name="decision" value="approve">Approve</button>
<button name="decision" value="decline">Decline</button></form></html>`);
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
    const timer = setTimeout(() => finish("timed_out"), timeoutMs);
    server.on("error", () => finish("unavailable"));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (settled) { server.close(); return; }
      if (!address || typeof address !== "object") return;
      origin = `http://127.0.0.1:${address.port}`;
      void Promise.resolve().then(() => open(origin + route)).catch(() => finish("unavailable"));
    });
  });
}

function promptOverseerOnTty(request: OverseerApprovalRequest): Promise<ApprovalDecision> {
  let fd: number;
  try { fd = openSync("/dev/tty", "r+"); }
  catch { return Promise.resolve("unavailable"); }
  try {
    const tty = new ReadStream(fd);
    const raw = tty.isRaw;
    return new Promise(resolve => {
      const finish = (decision: ApprovalDecision) => {
        clearTimeout(timer);
        tty.removeListener("data", onKey);
        tty.removeListener("error", onError);
        tty.pause();
        try {
          tty.setRawMode(raw);
          writeSync(fd, "\n");
        } catch { /* Terminal disconnected. */ }
        tty.destroy();
        resolve(decision);
      };
      const onKey = (chunk: Buffer) => finish(chunk[0] === 121 || chunk[0] === 89 ? "approved" : "declined");
      const onError = () => finish("unavailable");
      const timer = setTimeout(() => finish("timed_out"), APPROVAL_TIMEOUT_MS);
      try {
        writeSync(fd, `${requestLabel(request)}\n${requestDetails(request).join("\n")}\nApprove? [y/N] `);
        tty.setRawMode(true);
        tty.once("data", onKey);
        tty.once("error", onError);
      } catch {
        finish("unavailable");
      }
    });
  } catch {
    closeSync(fd);
    return Promise.resolve("unavailable");
  }
}

export async function requestOverseerApproval(
  request: OverseerApprovalRequest,
  env: NodeJS.ProcessEnv = process.env
): Promise<ApprovalDecision> {
  if (env.SSH_CONNECTION || env.SSH_TTY) return "unavailable";
  let opener: string | undefined;
  if (process.platform === "darwin") {
    const manager = await execute("/bin/launchctl", ["managername"], { timeout: 1_500 }).catch(() => null);
    if (manager?.stdout.trim() === "Aqua") opener = "/usr/bin/open";
  } else if (process.platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    opener = "xdg-open";
  }
  if (opener) {
    const decision = await promptOverseerInBrowser(request, async url => {
      await execute(opener, [url], { env, timeout: 5_000 });
    });
    if (decision !== "unavailable") return decision;
  }
  return promptOverseerOnTty(request);
}
