import type { TurnErrorKind } from "../adapter.js";
import { UnsentInputError, type ManagedProcess } from "./process.js";

export type AcpObject = Record<string, unknown>;
export function acpObject(value: unknown): AcpObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as AcpObject : {};
}

export class AcpError extends Error {
  constructor(
    message: string,
    readonly phase: "unsent" | "uncertain" | "rejected",
    readonly auth = false,
    readonly method?: string,
    readonly code?: number,
    readonly errorKind?: TurnErrorKind
  ) {
    super(message);
  }
}

function authenticationError(value: unknown): boolean {
  return /unauth|authentication|not logged|401|login required/i.test(JSON.stringify(value ?? {}));
}

/**
 * Explicitly allowlisted structured provider exhaustion tokens.
 * Never matched against free-form error.message text, echoed prompts, generic -32603, or bare 429.
 */
const EXHAUSTION_REASONS = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "usage_limit_exceeded",
  "usage_exhausted",
  "plan_usage_limit_reached",
  "billing_hard_limit_reached",
  "credit_balance_too_low",
  "credits_exhausted",
  "out_of_credits"
]);

const AUTH_REASONS = new Set([
  "unauthenticated",
  "unauthorized",
  "authentication_error",
  "authentication_required",
  "auth_required",
  "not_logged_in",
  "login_required",
  "invalid_credentials",
  "invalid_api_key",
  "token_expired",
  "expired_token"
]);

const RATE_LIMIT_REASONS = new Set([
  "rate_limit_exceeded",
  "rate_limited",
  "too_many_requests"
]);

function structuredTokens(errorValue: unknown): { tokens: string[]; httpStatus: number | null } {
  const err = acpObject(errorValue);
  const data = acpObject(err.data);
  const nestedError = acpObject(data.error);
  const tokens: string[] = [];
  const addToken = (candidate: unknown) => {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim().toLowerCase();
    if (trimmed.length > 0 && trimmed.length <= 64 && /^[a-z0-9_.:-]+$/.test(trimmed)) {
      tokens.push(trimmed);
    }
  };
  for (const field of [data.reason, data.code, data.type, data.error_code, nestedError.reason, nestedError.code, nestedError.type]) {
    addToken(field);
  }
  if (Array.isArray(data.details)) {
    for (const detail of data.details.slice(0, 16)) {
      const obj = acpObject(detail);
      addToken(obj.reason);
      addToken(obj.code);
      addToken(obj.type);
    }
  }
  const rawStatus = typeof data.http_status === "number" ? data.http_status
    : typeof data.status === "number" ? data.status
      : typeof nestedError.status === "number" ? nestedError.status
        : null;
  const httpStatus = rawStatus !== null && Number.isSafeInteger(rawStatus) ? rawStatus : null;
  return { tokens, httpStatus };
}

/**
 * Classifies a JSON-RPC rejection on `session/prompt` using only allowlisted
 * structured fields and numeric codes (never arbitrary error.message substrings or echoed prompt content).
 */
export function classifyPromptRejection(errorValue: unknown, code: number | undefined): { kind: TurnErrorKind; auth: boolean } {
  const { tokens, httpStatus } = structuredTokens(errorValue);
  // ACP v1 defines -32000 as auth_required; structured auth has strict precedence over quota/rate-limit.
  if (code === -32000 || code === 401 || httpStatus === 401 || tokens.some((token) => AUTH_REASONS.has(token))) {
    return { kind: "auth_required", auth: true };
  }
  if (tokens.some((token) => RATE_LIMIT_REASONS.has(token))) {
    return { kind: "rate_limited", auth: false };
  }
  if (tokens.some((token) => EXHAUSTION_REASONS.has(token))) {
    return { kind: "provider_exhausted", auth: false };
  }
  if (code === 429 || httpStatus === 429) {
    return { kind: "rate_limited", auth: false };
  }
  return { kind: "rejected", auth: false };
}

/** One JSON-RPC connection to a managed ACP process. */
export class AcpRpc {
  process: ManagedProcess | null = null;
  private id = 0;
  private pending = new Map<number, { method: string; resolve(value: AcpObject): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  request(method: string, params: AcpObject, timeoutMs: number | undefined, onWritten?: () => void): Promise<AcpObject> {
    if (!this.process?.alive()) return Promise.reject(new AcpError("ACP is not connected.", "unsent", false, method));
    if (this.pending.size >= 64) return Promise.reject(new AcpError("ACP has too many pending requests.", "unsent", false, method));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpError("ACP request is unconfirmed.", "uncertain", false, method));
      }, timeoutMs ?? 10_000);
      this.pending.set(id, { method, resolve, reject, timer });
      this.process!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params })).then(() => {
        // Streaming prompt response is the turn's completion, which can be
        // much later. Bound sending the request, then wait for exit or reply.
        if (timeoutMs === undefined) clearTimeout(timer);
        onWritten?.();
      }).catch((error) => {
        const waiting = this.pending.get(id);
        if (!waiting) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof UnsentInputError
          ? new AcpError("ACP request was not sent.", "unsent", false, method)
          : new AcpError("ACP write is unconfirmed.", "uncertain", false, method));
      });
    });
  }
  complete(message: AcpObject): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      const rawCode = acpObject(message.error).code;
      const code = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : undefined;
      let isAuth: boolean;
      let errorKind: TurnErrorKind | undefined;
      if (pending.method === "session/prompt") {
        const classified = classifyPromptRejection(message.error, code);
        isAuth = classified.auth;
        errorKind = classified.kind;
      } else {
        isAuth = authenticationError(message.error);
      }
      // A raw server error can carry user or auth data; keep only its sanitized kind, method and safe integer code.
      pending.reject(new AcpError("ACP rejected the request.", "rejected", isAuth, pending.method, code, errorKind));
    } else if (message.result !== undefined) pending.resolve(acpObject(message.result));
    else pending.reject(new AcpError("ACP returned an invalid response.", "uncertain", false, pending.method));
  }
  close(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AcpError("ACP connection ended.", "uncertain", false, pending.method));
    }
    this.pending.clear();
  }
}
