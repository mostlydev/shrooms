import { constants } from "node:buffer";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { isProtocolError } from "../errors.js";
import { PORTAL_ACTIONS, PortalActions, actionFailure, type PortalActionReply, type PortalRuntime } from "./actions.js";
import { readBuildInfo, type BuildInfo } from "../build-info.js";
import { installRoot } from "../installed-build.js";
import { isPlainCheckout } from "../checkout-update.js";
import { PortalUpdater } from "./update.js";
import { listPortalFolders } from "./folders.js";
import { MESSAGE_PREVIEW_BYTES } from "../message-limits.js";
import { PORTAL_API, readPortalProfile } from "../portal-model.js";
import { parsePortalTrafficCursor } from "../service.js";
import type { KeeperConversationMessage } from "../types.js";
import {
  eventToPortalMessage,
  PortalStream,
  type PortalMessage,
  type PortalStreamEnvelope,
  type PortalStreamOptions
} from "./stream.js";
import {
  hasPortalTrafficAccess,
  PORTAL_DATA_SECTIONS,
  resolvePackageRoot,
  resolveBuiltinThemesDir,
  resolveThemeAsset,
  saveLastPortalTheme,
  type LoadedPortalTheme
} from "./theme.js";

const DEFAULT_LAUNCH_TTL_MS = 60_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 15 * 60_000;
const DEFAULT_UPDATE_CHECK_INITIAL_DELAY_MS = 2_000;
const MAX_LAUNCH_BODY_BYTES = 4096;
const MAX_ACTION_BODY_BYTES = 32 * 1024;
/** These carry an operator's own words, so only the runtime's longest string bounds them. */
const MESSAGE_ACTIONS: ReadonlySet<string> = new Set(["room.message", "keeper.message", "blocker.answer"]);
/** A message longer than this, or of unstated length, is received alone, so several cannot fill memory together. */
const LARGE_MESSAGE_BYTES = 1024 * 1024;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 200;

const THEME_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ");

const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export interface PortalServerOptions {
  dataDir: string;
  theme: LoadedPortalTheme;
  /** Optional list of built-in themes that may be switched in place during this run. */
  themes?: LoadedPortalTheme[];
  port?: number;
  /**
   * A session token kept from an earlier run of this portal, so its open page
   * carries on. With `resumed`, no launch file is written: the page already has the token.
   */
  token?: string;
  resumed?: boolean;
  /** Starts the portal again from the build on disk. Absent when nothing can do that. */
  restart?: (build: string) => void | Promise<void>;
  /** Keep the test listener private until the supervisor activates it. */
  staged?: boolean;
  /** Updates the checkout this portal runs from. Made for this installation when the portal can restart itself. */
  updater?: PortalUpdater | null;
  /** Quiet background update check interval (ms). 0 disables automatic checks. Defaults to 15 min when updater is auto-created, 0 when injected. */
  updateCheckIntervalMs?: number;
  /** Initial delay (ms) before the first quiet background update check. */
  updateCheckInitialDelayMs?: number;
  /** The build this process loaded and the one on disk now. Defaults to this installation's. */
  build?: BuildInfo;
  readDiskBuild?: () => BuildInfo;
  version?: string;
  launchTtlMs?: number;
  keepaliveMs?: number;
  streamOptions?: Partial<Omit<PortalStreamOptions, "dataDir">>;
}

export interface PortalServerHandle {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly launch: string;
  /** Empty when the portal resumed an earlier session: its page already holds the token. */
  readonly launchFilePath: string;
  readonly build: BuildInfo;
  readonly token: string;
  readonly theme: string;
  readonly stream: PortalStream;
  activate(port: number): Promise<void>;
  close(): Promise<void>;
}

/** The shared client every theme may load. It ships beside the built-in themes. */
const SHARED_CLIENT_PATH = "/portal.js";

function readSharedClient(): Buffer {
  return fs.readFileSync(path.join(resolveBuiltinThemesDir(), "portal.js"));
}

function safeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function commonSecurityHeaders(csp: string): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    ...commonSecurityHeaders(API_CSP),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    ...extraHeaders
  });
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = Buffer.from(body, "utf8");
  res.writeHead(status, {
    ...commonSecurityHeaders(API_CSP),
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(payload.length),
    ...extraHeaders
  });
  res.end(payload);
}

function extractRequestToken(req: IncomingMessage): string | null {
  const direct = req.headers["x-portal-token"];
  if (typeof direct === "string" && direct.length > 0) {
    return direct;
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match) return match[1]!;
  }
  return null;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(resolvePackageRoot(), "package.json");
    const version = (JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

function createPrivateLaunchFile(dataDir: string, launchUrl: string, launchCode: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const launchDir = path.join(dataDir, "portal-launch");
  const existing = fs.lstatSync(launchDir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing to write portal launch page: ${launchDir} is not a private directory.`);
    }
    fs.chmodSync(launchDir, 0o700);
  } else {
    fs.mkdirSync(launchDir, { mode: 0o700 });
  }

  const fileId = randomBytes(12).toString("hex");
  const filePath = path.join(launchDir, `launch-${fileId}.html`);
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="referrer" content="no-referrer">',
    "  <title>Opening shrooms portal</title>",
    "</head>",
    "<body>",
    `  <form id="launch" method="POST" action="${launchUrl}">`,
    `    <input type="hidden" name="code" value="${launchCode}">`,
    '    <noscript><button type="submit">Open shrooms portal</button></noscript>',
    "  </form>",
    '  <script>document.getElementById("launch").submit();</script>',
    "</body>",
    "</html>",
    ""
  ].join("\n");

  const fd = fs.openSync(
    filePath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    0o600
  );
  try {
    fs.writeFileSync(fd, html, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    req.on("data", (chunk: Buffer) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (exceeded) return;
      try { resolve(Buffer.concat(chunks).toString("utf8")); } catch (error) { reject(error); }
    });
    req.on("error", reject);
    // A sender that left while it waited its turn raises neither "end" nor "error".
    const left = () => reject(new Error("The request ended before its body arrived."));
    if (req.destroyed) left();
    else req.on("close", left);
  });
}

function parseStrictNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function formatSseFrame(envelope: PortalStreamEnvelope): string {
  return `id: ${envelope.rev}\nevent: ${envelope.kind}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

export async function createPortalServer(options: PortalServerOptions): Promise<PortalServerHandle> {
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port: ${requestedPort}. Use a port from 1 to 65535.`);
  }

  const version = options.version ?? readPackageVersion();
  const launchTtlMs = options.launchTtlMs ?? DEFAULT_LAUNCH_TTL_MS;
  const keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;

  if (options.token !== undefined && !/^[0-9a-f]{64}$/.test(options.token)) {
    throw new Error("Invalid portal session token.");
  }
  const token = options.token ?? randomBytes(32).toString("hex");
  const resumed = options.resumed === true && options.token !== undefined;
  const runtime: PortalRuntime = {
    build: options.build ?? readBuildInfo(),
    diskBuild: options.readDiskBuild ?? (() => readBuildInfo(installRoot())),
    ...(options.restart ? { restart: options.restart } : {})
  };
  const updater = options.updater !== undefined ? options.updater
    : options.restart && isPlainCheckout(installRoot())
      ? new PortalUpdater({ root: installRoot(), dataDir: options.dataDir,
        restartPortal: () => options.restart!(runtime.diskBuild().id) }) : null;
  if (updater) runtime.update = updater;
  const buildView = (build: BuildInfo) => ({ id: build.id, label: build.label, version: build.version, commit: build.commit });
  // The portal itself, for every theme: what it runs, whether a different build is on disk, and what can be done.
  const portalView = () => {
    const disk = runtime.diskBuild();
    const changed = disk.id !== runtime.build.id;
    return {
      build: buildView(runtime.build),
      disk_build: changed ? buildView(disk) : null,
      update: updater ? updater.view() : null,
      menu: runtime.restart ? [{
        action: "portal.restart", args: { build: disk.id }, label: "Restart portal",
        // An install swaps the build on disk before the server runs it: a restart then would cut the install short.
        enabled: !updater?.installing(), reason: updater?.installing() ? "Update installing" : null,
        effect: changed ? `Restart the portal on ${disk.label}` : "Restart the portal",
        note: "This page reconnects by itself. Rooms, workers and the rooms server are not touched."
      }] : []
    };
  };
  const sharedClient = readSharedClient();
  const launchCode = randomBytes(32).toString("hex");
  let activeTheme = options.theme;
  const switchableThemes = new Map<string, LoadedPortalTheme>();
  for (const candidate of options.themes ?? []) {
    if (!switchableThemes.has(candidate.manifest.name)) {
      switchableThemes.set(candidate.manifest.name, candidate);
    }
  }
  const canSwitchThemes =
    switchableThemes.size >= 2 ||
    (switchableThemes.size === 1 && !switchableThemes.has(options.theme.manifest.name));
  const switchableList = canSwitchThemes ? [...switchableThemes.values()] : [];
  if (!canSwitchThemes) switchableThemes.clear();
  const allLoadedThemes = [options.theme, ...switchableList];
  const loadedThemesByName = new Map<string, LoadedPortalTheme>();
  for (const loaded of allLoadedThemes) {
    if (!loadedThemesByName.has(loaded.manifest.name)) {
      loadedThemesByName.set(loaded.manifest.name, loaded);
    }
  }
  const allowedActionsFor = (theme: LoadedPortalTheme): ReadonlySet<string> =>
    new Set([...theme.manifest.uses.actions, ...theme.manifest.optional.actions]);

  const stream = new PortalStream({
    dataDir: options.dataDir,
    readPortal: portalView,
    ...options.streamOptions,
    keeperMessages: allLoadedThemes.some(theme => theme.allowedData.has("keeper_messages")),
    traffic: allLoadedThemes.some(theme => hasPortalTrafficAccess(theme.allowedData))
  });

  const actions = new PortalActions(options.dataDir, allowedActionsFor(activeTheme), undefined, undefined, undefined, undefined, runtime);
  const openStreams = new Set<ServerResponse>();
  const closeOpenStreams = (): void => {
    for (const response of [...openStreams]) {
      try {
        response.end();
      } catch {
        // Ignore already-closed responses.
      }
    }
    openStreams.clear();
  };
  let expectedHost = "";
  let expectedOrigin = "";
  let launchFilePath = "";
  let launchConsumed = resumed;
  let launchExpiresAt = Date.now() + launchTtlMs;
  let launchTimer: NodeJS.Timeout | null = null;
  let updateInitialTimer: NodeJS.Timeout | null = null;
  let updateIntervalTimer: NodeJS.Timeout | null = null;
  let deferredSyncTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const scheduleDeferredSync = (): void => {
    if (closed || deferredSyncTimer !== null || stream.subscriberCount === 0) return;
    deferredSyncTimer = setTimeout(() => {
      deferredSyncTimer = null;
      if (closed || stream.subscriberCount === 0) return;
      try { stream.syncNow(); } catch { /* stream closed */ }
    }, 15);
    deferredSyncTimer.unref();
  };

  const updateCheckIntervalMs = options.updateCheckIntervalMs
    ?? (options.updater === undefined ? DEFAULT_UPDATE_CHECK_INTERVAL_MS : 0);
  const updateCheckInitialDelayMs = options.updateCheckInitialDelayMs ?? DEFAULT_UPDATE_CHECK_INITIAL_DELAY_MS;
  if (updater && updateCheckIntervalMs > 0 && updater.unavailable() === null) {
    const runQuietCheck = () => {
      if (closed) return;
      void updater.checkQuiet();
    };
    updateInitialTimer = setTimeout(() => {
      updateInitialTimer = null;
      runQuietCheck();
    }, Math.max(0, updateCheckInitialDelayMs));
    updateInitialTimer.unref();
    updateIntervalTimer = setInterval(runQuietCheck, updateCheckIntervalMs);
    updateIntervalTimer.unref();
  }

  const removeLaunchFile = (): void => {
    if (!launchFilePath) return;
    try {
      fs.rmSync(launchFilePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  const expireLaunch = (): void => {
    launchConsumed = true;
    if (launchTimer !== null) {
      clearTimeout(launchTimer);
      launchTimer = null;
    }
    removeLaunchFile();
  };

  let largeMessages: Promise<unknown> = Promise.resolve();
  /** Runs large messages one at a time. A waiting request stays unread, so it holds no memory here. */
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const turn = largeMessages.then(run);
    largeMessages = turn.catch(() => {});
    return turn;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawHost = req.headers.host;
    if (typeof rawHost !== "string" || rawHost !== expectedHost) {
      sendText(res, 403, "Forbidden: invalid Host header.");
      return;
    }

    const rawUrl = req.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const rawPathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, expectedOrigin);
    } catch {
      sendText(res, 400, "Malformed request URL.");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const origin = req.headers.origin;
    const actionName = /^\/api\/v1\/actions\/([a-z][a-z0-9._-]{0,63})$/.exec(rawPathname)?.[1];

    // One-time browser bootstrap from the private owner-only launch file.
    if (rawPathname === "/launch") {
      if (method !== "POST") {
        sendText(res, 405, "Method not allowed.", { Allow: "POST" });
        return;
      }
      if (origin !== undefined && origin !== "null") {
        sendText(res, 403, "Forbidden: invalid Origin for launch.");
        return;
      }
      const body = await readBoundedBody(req, MAX_LAUNCH_BODY_BYTES);
      if (body === null) {
        sendText(res, 413, "Launch payload too large.");
        return;
      }
      const params = new URLSearchParams(body);
      const submittedCode = params.get("code") ?? "";
      if (launchConsumed || Date.now() > launchExpiresAt || !submittedCode || !safeEqual(submittedCode, launchCode)) {
        sendText(res, 403, "Forbidden: launch code is invalid or expired.");
        return;
      }
      expireLaunch();

      const nonce = randomBytes(16).toString("base64");
      const launchCsp = `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
      const html = Buffer.from(
        [
          "<!doctype html>",
          '<html lang="en">',
          '<head><meta charset="utf-8"><title>shrooms portal</title></head>',
          "<body>",
          `<script nonce="${nonce}">`,
          `sessionStorage.setItem("rooms.portal.token", ${JSON.stringify(token)});`,
          'window.location.replace("/");',
          "</script>",
          "</body>",
          "</html>",
          ""
        ].join("\n"),
        "utf8"
      );
      res.writeHead(200, {
        ...commonSecurityHeaders(launchCsp),
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(html.length)
      });
      res.end(html);
      return;
    }

    // Action and theme-switch requests require the exact origin. The opaque launch-file
    // exception applies only to /launch and always requires the short-lived launch code.
    if ((actionName || rawPathname === "/api/v1/theme") && origin !== expectedOrigin) {
      sendJson(res, 403, actionFailure(403, "forbidden_origin", "This request requires the portal's exact Origin.").body);
      return;
    }
    // Every other route rejects any foreign Origin (including "null").
    if (origin !== undefined && origin !== expectedOrigin) {
      sendText(res, 403, "Forbidden: cross-origin request refused.");
      return;
    }

    if (rawPathname.startsWith("/api/")) {
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite === "cross-site") {
        sendJson(res, 403, { ok: false, code: "forbidden_origin", message: "Cross-site API request refused." });
        return;
      }

      const providedToken = extractRequestToken(req);
      if (!providedToken || !safeEqual(providedToken, token)) {
        sendJson(res, 401, { ok: false, code: "unauthorized", message: "Missing or invalid portal token." });
        return;
      }

      const expectedThemeHeader = req.headers["x-portal-theme"];
      const expectedTheme = typeof expectedThemeHeader === "string" && expectedThemeHeader.length > 0
        ? expectedThemeHeader : null;
      const sendThemeChanged = (current: LoadedPortalTheme) => {
        sendJson(
          res,
          409,
          {
            ok: false,
            code: "theme_changed",
            message: "The portal switched to another theme.",
            theme: current.manifest.name
          },
          { "X-Portal-Theme": current.manifest.name }
        );
      };

      if (rawPathname === "/api/v1/theme") {
        if (method !== "POST") {
          sendJson(res, 405, { ok: false, code: "method_not_allowed", message: "Theme switching requires POST." }, { Allow: "POST" });
          return;
        }
        if (!canSwitchThemes) {
          sendJson(res, 403, { ok: false, code: "switching_disabled", message: "Theme switching is not enabled for this portal run." });
          return;
        }
        if (typeof req.headers["content-type"] !== "string" ||
            req.headers["content-type"].split(";")[0]?.trim().toLowerCase() !== "application/json") {
          sendJson(res, 415, { ok: false, code: "unsupported_media_type", message: "A theme switch body must be application/json." });
          return;
        }
        const body = await readBoundedBody(req, MAX_LAUNCH_BODY_BYTES);
        if (body === null) {
          sendJson(res, 413, { ok: false, code: "body_too_large", message: "Theme switch payload is too large." });
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(body); } catch {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "Invalid JSON body." });
          return;
        }
        const raw = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed as Record<string, unknown> : null;
        if (!raw || Object.keys(raw).some(key => key !== "theme") || typeof raw.theme !== "string" || !raw.theme.length) {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "Expected a JSON object with a theme name." });
          return;
        }
        const next = switchableThemes.get(raw.theme);
        if (!next) {
          sendJson(res, 400, {
            ok: false,
            code: "unknown_theme",
            message: `Unknown switchable theme "${raw.theme}".`
          });
          return;
        }
        if (next.manifest.name === activeTheme.manifest.name) {
          sendJson(res, 200, {
            ok: true,
            changed: false,
            theme: { name: activeTheme.manifest.name, title: activeTheme.manifest.title }
          });
          return;
        }
        activeTheme = next;
        saveLastPortalTheme(options.dataDir, activeTheme.manifest.name);
        // Close existing streams so other open tabs observe the switch and reload cleanly.
        closeOpenStreams();
        sendJson(res, 200, {
          ok: true,
          changed: true,
          theme: { name: activeTheme.manifest.name, title: activeTheme.manifest.title }
        });
        return;
      }

      if (actionName) {
        const respond = (reply: PortalActionReply, current: LoadedPortalTheme) =>
          sendJson(res, reply.status, reply.body, { "X-Portal-Theme": current.manifest.name });
        if (method !== "POST") {
          sendJson(res, 405, actionFailure(405, "method_not_allowed", "Actions require POST.").body, { Allow: "POST" });
          return;
        }
        if (expectedTheme && expectedTheme !== activeTheme.manifest.name) {
          sendThemeChanged(activeTheme);
          return;
        }
        if (typeof req.headers["content-type"] !== "string" ||
            req.headers["content-type"].split(";")[0]?.trim().toLowerCase() !== "application/json") {
          respond(actionFailure(415, "unsupported_media_type", "An action body must be application/json."), activeTheme);
          return;
        }
        const isMessage = MESSAGE_ACTIONS.has(actionName);
        const receive = async (): Promise<void> => {
          const body = await readBoundedBody(req, isMessage ? constants.MAX_STRING_LENGTH : MAX_ACTION_BODY_BYTES);
          if (body === null) {
            respond(actionFailure(413, "body_too_large", isMessage ? "This message is too large for the portal to hold. Nothing was sent."
              : "Action payload is too large."), activeTheme);
            return;
          }
          // Recheck after awaiting the request body so an action whose body raced a
          // theme switch cannot execute under the newly active theme's manifest.
          const currentTheme = activeTheme;
          if (expectedTheme && expectedTheme !== currentTheme.manifest.name) {
            sendThemeChanged(currentTheme);
            return;
          }
          let parsed: unknown;
          try { parsed = JSON.parse(body); } catch {
            respond(actionFailure(400, "invalid_input", "Invalid JSON action body."), currentTheme);
            return;
          }
          const actionReply = await actions.run(actionName, parsed, allowedActionsFor(currentTheme));
          if (actionReply.status === 200) {
            const isReadOnlyAction =
              actionName === "models.preview" ||
              actionName === "models.batch_preview" ||
              actionName === "models.result" ||
              actionName === "models.batch_status" ||
              actionName === "room.down.preview" ||
              actionName === "portal.update.check";
            if (!isReadOnlyAction && stream.subscriberCount > 0) {
              // Return the durable action receipt immediately; push SSE snapshot diff once the response
              // finishes or closes (including when the client drops the connection mid-request).
              if (res.writableEnded || res.destroyed || res.closed) {
                scheduleDeferredSync();
              } else {
                res.once("close", scheduleDeferredSync);
              }
            }
          }
          respond(actionReply, currentTheme);
        };
        const large = isMessage && !(Number(req.headers["content-length"]) <= LARGE_MESSAGE_BYTES);
        await (large ? inTurn(receive) : receive());
        return;
      }

      if (method !== "GET") {
        sendJson(res, 405, { ok: false, code: "method_not_allowed", message: "Only GET is supported." }, { Allow: "GET" });
        return;
      }

      if (rawPathname === "/api/v1/meta") {
        const currentTheme = activeTheme;
        sendJson(res, 200, {
          api: PORTAL_API,
          api_versions: [PORTAL_API],
          version,
          build: buildView(runtime.build),
          launch: stream.launch,
          theme: {
            name: currentTheme.manifest.name,
            title: currentTheme.manifest.title,
            uses: currentTheme.manifest.uses,
            optional: currentTheme.manifest.optional
          },
          themes: switchableList.map(theme => ({
            name: theme.manifest.name,
            title: theme.manifest.title
          })),
          catalogue: {
            data: [...PORTAL_DATA_SECTIONS],
            actions: PORTAL_ACTIONS
          }
        }, { "X-Portal-Theme": currentTheme.manifest.name });
        return;
      }

      // Fence every other read and SSE route against a stale theme header.
      const currentTheme = activeTheme;
      if (expectedTheme && expectedTheme !== currentTheme.manifest.name) {
        sendThemeChanged(currentTheme);
        return;
      }

      if (rawPathname === "/api/v1/snapshot") {
        const snapshot = stream.getSnapshot(currentTheme.allowedData);
        sendJson(res, 200, snapshot, { "X-Portal-Theme": currentTheme.manifest.name });
        return;
      }

      if (rawPathname === "/api/v1/folders") {
        if (!currentTheme.allowedData.has("folders")) {
          sendJson(res, 403, {
            ok: false,
            code: "undeclared_data",
            message: "Theme does not declare access to folders."
          }, { "X-Portal-Theme": currentTheme.manifest.name });
          return;
        }
        const query = parsedUrl.searchParams.get("q") ?? "";
        if (query.length > 1024 || query.includes("\0")) {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "Folder query is invalid." },
            { "X-Portal-Theme": currentTheme.manifest.name });
          return;
        }
        try {
          const listing = listPortalFolders({ dataDir: options.dataDir, query });
          sendJson(res, 200, { api: PORTAL_API, ...listing }, { "X-Portal-Theme": currentTheme.manifest.name });
        } catch (error) {
          if (isProtocolError(error)) {
            const status = error.code === "outside_home" ? 403 : 400;
            sendJson(res, status, { ok: false, code: error.code, message: error.message },
              { "X-Portal-Theme": currentTheme.manifest.name });
            return;
          }
          throw error;
        }
        return;
      }

      const fullMessage = /^\/api\/v1\/(rooms|keepers)\/([^/]+)\/messages\/([1-9]\d*)$/.exec(rawPathname);
      if (fullMessage) {
        const ofRoom = fullMessage[1] === "rooms";
        const reply = (status: number, body: unknown) => sendJson(res, status, body, { "X-Portal-Theme": currentTheme.manifest.name });
        if (!currentTheme.allowedData.has(ofRoom ? "messages" : "keeper_messages")) {
          reply(403, { ok: false, code: "undeclared_data", message: "Theme does not declare access to these messages." });
          return;
        }
        let id: string;
        try { id = decodeURIComponent(fullMessage[2]!); } catch {
          reply(400, { ok: false, code: "invalid_input", message: "Malformed conversation name." });
          return;
        }
        const seq = parseStrictNonNegativeInt(fullMessage[3]!);
        let message: PortalMessage | KeeperConversationMessage | undefined;
        try {
          message = seq === null ? undefined : readPortalProfile(options.dataDir, service => ofRoom
            ? service?.getRecentRoomEvents({ room_id: id, limit: 1, event_types: ["message_sent"],
              after_event_seq: seq - 1, before_event_seq: seq + 1 }).map(eventToPortalMessage)[0]
            // Only the alias's present inbox is read, so a reused name cannot reach an earlier conversation.
            : service?.readKeeperConversation(id, 1, seq + 1).messages.find(found => found.seq === seq));
        } catch (error) {
          if (!isProtocolError(error) || error.code !== "room_not_found") throw error;
        }
        if (message) reply(200, { api: PORTAL_API, message });
        else reply(404, { ok: false, code: "message_not_found", message: "That message is no longer here." });
        return;
      }

      const keeperMessages = /^\/api\/v1\/keepers\/([^/]+)\/messages$/.exec(rawPathname);
      if (keeperMessages) {
        if (!currentTheme.allowedData.has("keeper_messages")) {
          sendJson(res, 403, { ok: false, code: "undeclared_data", message: "Theme does not declare keeper_messages." },
            { "X-Portal-Theme": currentTheme.manifest.name });
          return;
        }
        let alias: string;
        try { alias = decodeURIComponent(keeperMessages[1]!); } catch {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "Malformed keeper alias." });
          return;
        }
        const rawLimit = parsedUrl.searchParams.get("limit");
        const limit = rawLimit === null ? DEFAULT_MESSAGE_LIMIT : parseStrictNonNegativeInt(rawLimit);
        if (limit === null || limit < 1 || limit > MAX_MESSAGE_LIMIT) {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: `limit must be between 1 and ${MAX_MESSAGE_LIMIT}.` });
          return;
        }
        const cursor = parsedUrl.searchParams.get("before");
        const before = cursor === null ? undefined : parseStrictNonNegativeInt(cursor);
        if (before === null || (before !== undefined && before < 1)) {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "before must be a positive integer." });
          return;
        }
        const conversation = readPortalProfile(options.dataDir, service =>
          service?.readKeeperConversation(alias, limit + 1, before, MESSAGE_PREVIEW_BYTES) ?? { inbox: null, messages: [] });
        const hasMore = conversation.messages.length > limit;
        const messages = conversation.messages.slice(-limit);
        sendJson(res, 200, { api: PORTAL_API, alias, inbox: conversation.inbox, messages,
          has_more: hasMore, next_before: hasMore ? messages[0]?.seq : null }, { "X-Portal-Theme": currentTheme.manifest.name });
        return;
      }

      const messagesMatch = /^\/api\/v1\/rooms\/([^/]+)\/messages$/.exec(rawPathname);
      if (messagesMatch) {
        if (!currentTheme.allowedData.has("messages")) {
          sendJson(res, 403, {
            ok: false,
            code: "undeclared_data",
            message: "Theme does not declare access to messages."
          }, { "X-Portal-Theme": currentTheme.manifest.name });
          return;
        }
        let roomId: string;
        try {
          roomId = decodeURIComponent(messagesMatch[1]!);
        } catch {
          sendJson(res, 400, { ok: false, code: "invalid_input", message: "Malformed room id." });
          return;
        }

        const beforeRaw = parsedUrl.searchParams.get("before");
        let before: number | undefined;
        if (beforeRaw !== null) {
          const parsedBefore = parseStrictNonNegativeInt(beforeRaw);
          if (parsedBefore === null || parsedBefore < 1) {
            sendJson(res, 400, { ok: false, code: "invalid_input", message: "before must be a positive integer." });
            return;
          }
          before = parsedBefore;
        }

        const limitRaw = parsedUrl.searchParams.get("limit");
        let limit = DEFAULT_MESSAGE_LIMIT;
        if (limitRaw !== null) {
          const parsedLimit = parseStrictNonNegativeInt(limitRaw);
          if (parsedLimit === null || parsedLimit < 1 || parsedLimit > MAX_MESSAGE_LIMIT) {
            sendJson(res, 400, {
              ok: false,
              code: "invalid_input",
              message: `limit must be between 1 and ${MAX_MESSAGE_LIMIT}.`
            });
            return;
          }
          limit = parsedLimit;
        }

        try {
          const rows = readPortalProfile(options.dataDir, service => {
            if (!service) return null;
            return service.getRecentRoomEvents({
              room_id: roomId,
              limit: limit + 1,
              event_types: ["message_sent"],
              before_event_seq: before,
              preview_bytes: MESSAGE_PREVIEW_BYTES
            });
          });
          if (rows === null) {
            sendJson(res, 404, { ok: false, code: "room_not_found", message: "Room not found." });
            return;
          }
          const hasMore = rows.length > limit;
          const sliced = hasMore ? rows.slice(rows.length - limit) : rows;
          const messages = sliced.map(eventToPortalMessage);
          sendJson(res, 200, {
            api: PORTAL_API,
            room_id: roomId,
            messages,
            has_more: hasMore,
            next_before: hasMore ? (messages[0]?.seq ?? null) : null
          }, { "X-Portal-Theme": currentTheme.manifest.name });
        } catch (error) {
          if (isProtocolError(error) && error.code === "room_not_found") {
            sendJson(res, 404, { ok: false, code: "room_not_found", message: error.message });
            return;
          }
          throw error;
        }
        return;
      }

      if (rawPathname === "/api/v1/traffic") {
        if (!hasPortalTrafficAccess(currentTheme.allowedData)) {
          sendJson(res, 403, {
            ok: false,
            code: "undeclared_data",
            message: "Theme does not declare access to traffic, rooms, keepers, and messages."
          }, { "X-Portal-Theme": currentTheme.manifest.name });
          return;
        }
        const limitRaw = parsedUrl.searchParams.get("limit");
        let limit = DEFAULT_MESSAGE_LIMIT;
        if (limitRaw !== null) {
          const parsedLimit = parseStrictNonNegativeInt(limitRaw);
          if (parsedLimit === null || parsedLimit < 1 || parsedLimit > MAX_MESSAGE_LIMIT) {
            sendJson(res, 400, {
              ok: false,
              code: "invalid_input",
              message: `limit must be between 1 and ${MAX_MESSAGE_LIMIT}.`
            }, { "X-Portal-Theme": currentTheme.manifest.name });
            return;
          }
          limit = parsedLimit;
        }
        const beforeRaw = parsedUrl.searchParams.get("before");
        let before: string | undefined;
        if (beforeRaw !== null) {
          if (!parsePortalTrafficCursor(beforeRaw)) {
            sendJson(res, 400, {
              ok: false,
              code: "invalid_input",
              message: "Malformed traffic cursor."
            }, { "X-Portal-Theme": currentTheme.manifest.name });
            return;
          }
          before = beforeRaw;
        }
        const roomIdRaw = parsedUrl.searchParams.get("room_id");
        let roomId: string | undefined;
        if (roomIdRaw !== null) {
          if (roomIdRaw.length === 0 || roomIdRaw.length > 128 || roomIdRaw.includes("\0")) {
            sendJson(res, 400, {
              ok: false,
              code: "invalid_input",
              message: "Invalid room_id filter."
            }, { "X-Portal-Theme": currentTheme.manifest.name });
            return;
          }
          roomId = roomIdRaw;
        }
        const keeperInboxRaw = parsedUrl.searchParams.get("keeper_inbox");
        let keeperInbox: string | undefined;
        if (keeperInboxRaw !== null) {
          if (!/^[0-9a-f]{64}$/.test(keeperInboxRaw)) {
            sendJson(res, 400, {
              ok: false,
              code: "invalid_input",
              message: "Invalid keeper_inbox filter."
            }, { "X-Portal-Theme": currentTheme.manifest.name });
            return;
          }
          keeperInbox = keeperInboxRaw;
        }
        const page = readPortalProfile(options.dataDir, service =>
          service?.listPortalTraffic({ limit, before, room_id: roomId, keeper_inbox: keeperInbox }) ??
          { items: [], has_more: false, next_before: null }
        );
        sendJson(res, 200, {
          api: PORTAL_API,
          items: page.items,
          has_more: page.has_more,
          next_before: page.next_before
        }, { "X-Portal-Theme": currentTheme.manifest.name });
        return;
      }

      if (rawPathname === "/api/v1/events") {
        const afterParam = parsedUrl.searchParams.get("after");
        const lastEventHeader = req.headers["last-event-id"];
        const afterRaw = afterParam ?? (typeof lastEventHeader === "string" ? lastEventHeader : null);
        let after: number | undefined;
        if (afterRaw !== null && afterRaw.length > 0) {
          const parsedAfter = parseStrictNonNegativeInt(afterRaw);
          if (parsedAfter === null) {
            sendJson(res, 400, { ok: false, code: "invalid_input", message: "after must be a non-negative integer." });
            return;
          }
          after = parsedAfter;
        }

        const launchParam = parsedUrl.searchParams.get("launch") ?? undefined;

        res.writeHead(200, {
          ...commonSecurityHeaders(API_CSP),
          "Content-Type": "text/event-stream; charset=utf-8",
          "X-Portal-Theme": currentTheme.manifest.name,
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        res.flushHeaders();
        // Initial comment flushes stream headers immediately for fetch() readers.
        res.write(": connected\n\n");

        openStreams.add(res);
        let keepaliveTimer: NodeJS.Timeout | null = null;
        let unsubscribe = () => {};
        let cleanedUp = false;

        const cleanup = (): void => {
          if (cleanedUp) return;
          cleanedUp = true;
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          openStreams.delete(res);
          unsubscribe();
        };

        req.once("close", cleanup);
        res.once("close", cleanup);

        unsubscribe = stream.subscribe({
          after,
          launch: launchParam,
          allowedData: currentTheme.allowedData,
          onEvent: envelope => {
            if (cleanedUp || res.destroyed || res.writableEnded) {
              cleanup();
              return;
            }
            res.write(formatSseFrame(envelope));
          }
        });

        if (keepaliveMs > 0 && !cleanedUp) {
          keepaliveTimer = setInterval(() => {
            if (cleanedUp || res.destroyed || res.writableEnded) {
              cleanup();
              return;
            }
            res.write(": keepalive\n\n");
          }, keepaliveMs);
          keepaliveTimer.unref();
        }
        return;
      }

      sendJson(res, 404, { ok: false, code: "not_found", message: "Unknown portal endpoint." });
      return;
    }

    // Static files from the validated theme folder only.
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
      return;
    }

    // The shared client is the portal's own file, never a theme's.
    if (rawPathname === SHARED_CLIENT_PATH) {
      res.writeHead(200, {
        ...commonSecurityHeaders(THEME_CSP),
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": String(sharedClient.length)
      });
      res.end(method === "HEAD" ? undefined : sharedClient);
      return;
    }

    // Theme-specific asset URLs (/themes/<name>/<asset>) keep a document's own
    // scripts/styles loadable if another tab switches themes mid-load.
    const themedAsset = /^\/themes\/([a-z0-9][a-z0-9-]{0,63})(\/.*)$/.exec(rawPathname);
    let assetTheme = activeTheme;
    let assetPathname = rawPathname;
    if (themedAsset) {
      const target = loadedThemesByName.get(themedAsset[1]!);
      if (!target) {
        sendText(res, 404, "Asset not found.");
        return;
      }
      assetTheme = target;
      assetPathname = themedAsset[2]!;
    }

    const resolved = resolveThemeAsset(assetTheme, assetPathname);
    if (!resolved.ok) {
      sendText(res, resolved.status, resolved.message);
      return;
    }

    let content: Buffer;
    try {
      content = fs.readFileSync(resolved.filePath);
    } catch {
      sendText(res, 404, "Asset not found.");
      return;
    }

    res.writeHead(200, {
      ...commonSecurityHeaders(THEME_CSP),
      "Content-Type": resolved.contentType,
      "Content-Length": String(content.length)
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(content);
    }
  };

  let staged = options.staged === true;
  const server = http.createServer((req, res) => {
    if (staged) { res.writeHead(503, { Connection: "close" }).end(); return; }
    void handleRequest(req, res).catch(error => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          code: "internal_error",
          message: error instanceof Error ? error.message : String(error)
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function bind(port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Portal server failed to bind a TCP port on 127.0.0.1.");
    }
    expectedHost = `127.0.0.1:${address.port}`;
    expectedOrigin = `http://${expectedHost}`;
    return address.port;
  }

  const closeListener = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
  let boundPort = await bind(requestedPort);

  if (!resumed) {
    try {
      launchFilePath = createPrivateLaunchFile(options.dataDir, `${expectedOrigin}/launch`, launchCode);
    } catch (error) {
      stream.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      throw error;
    }

    launchExpiresAt = Date.now() + launchTtlMs;
    launchTimer = setTimeout(() => {
      expireLaunch();
    }, launchTtlMs);
    launchTimer.unref();
  }

  return {
    get port() { return boundPort; },
    get host() { return expectedHost; },
    get url() { return expectedOrigin; },
    launch: stream.launch,
    launchFilePath,
    build: runtime.build,
    token,
    get theme(): string {
      return activeTheme.manifest.name;
    },
    stream,
    async activate(port: number): Promise<void> {
      if (!staged || closed || !resumed) throw new Error("Only a staged replacement portal can be activated.");
      await closeListener();
      if (closed) return;
      boundPort = await bind(port);
      staged = false;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (updateInitialTimer !== null) {
        clearTimeout(updateInitialTimer);
        updateInitialTimer = null;
      }
      if (updateIntervalTimer !== null) {
        clearInterval(updateIntervalTimer);
        updateIntervalTimer = null;
      }
      if (deferredSyncTimer !== null) {
        clearTimeout(deferredSyncTimer);
        deferredSyncTimer = null;
      }
      expireLaunch();
      closeOpenStreams();
      stream.close();
      await closeListener();
      await actions.close();
    }
  };
}
