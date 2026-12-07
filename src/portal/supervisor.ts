import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";

/** Set for the process that serves the portal under a parent that can restart it. */
export const PORTAL_CHILD_ENV = "TT_PORTAL_CHILD";

/** The address and token travel only over the private channel, never in arguments or environment. */
export interface PortalStartMessage { type: "start"; token: string; port: number; resumed: boolean; staged?: true }
export type PortalRestartReply = { type: "restart-result" } & ({ ok: true } | { ok: false; message: string });
export type PortalParentMessage = PortalStartMessage | PortalRestartReply | { type: "activate" };
export type PortalChildMessage =
  | { type: "ready" }
  | { type: "listening"; port: number }
  | { type: "restart"; build: string }
  | { type: "staged"; build: string };

export function isPortalStartMessage(value: unknown): value is PortalStartMessage {
  const message = value as Partial<PortalStartMessage> | null;
  return Boolean(message) && typeof message === "object" && message!.type === "start" &&
    typeof message!.token === "string" && /^[0-9a-f]{64}$/.test(message!.token) &&
    Number.isInteger(message!.port) && message!.port! >= 0 && message!.port! <= 65535 &&
    typeof message!.resumed === "boolean" && (message!.staged === undefined || (message!.staged === true && message!.resumed));
}

export interface PortalSupervisorOptions {
  command: string[];
  firstArgs: string[];
  restartArgs: string[];
  port: number;
  env?: NodeJS.ProcessEnv;
  spawnChild?: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  write?: (text: string) => void;
  startupMs?: number;
  shutdownMs?: number;
}

const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type Phase = "starting" | "serving" | "preflight" | "staged" | "activating" | "retiring" | "terminating";
interface PortalChild { process: ChildProcess; phase: Phase; ready: boolean; timer?: NodeJS.Timeout }

/** Hold the port and token across handoffs. Do not ask the serving child to
 * retire until the replacement has loaded the requested build and bound a test listener. */
export async function runPortalSupervisor(options: PortalSupervisorOptions): Promise<number> {
  const [program, ...leading] = options.command;
  if (!program) throw new Error("No program to run the portal with.");
  const env = { ...(options.env ?? process.env), [PORTAL_CHILD_ENV]: "1" };
  const write = options.write ?? (text => { process.stderr.write(text); });
  const spawnChild = options.spawnChild ?? ((command, args, childEnv) =>
    spawn(command, args, { env: childEnv, stdio: ["inherit", "inherit", "inherit", "ipc"] }));
  const token = randomBytes(32).toString("hex");
  const startupMs = options.startupMs ?? 10_000;
  const shutdownMs = options.shutdownMs ?? 3_000;
  let port = options.port;
  let stopping = false;
  let exitCode = 0;
  let active: PortalChild | undefined;
  let candidate: { child: PortalChild; build: string } | undefined;
  const children = new Set<PortalChild>();
  let finish!: (code: number) => void;
  const done = new Promise<number>(resolve => { finish = resolve; });

  function kill(child: PortalChild, signal: NodeJS.Signals): void {
    try { child.process.kill(signal); } catch { /* the exit event reaps it */ }
  }

  function stopChild(child: PortalChild, signal: NodeJS.Signals = "SIGTERM"): void {
    clearTimeout(child.timer);
    child.phase = "terminating";
    child.timer = setTimeout(() => kill(child, "SIGKILL"), shutdownMs);
    kill(child, signal);
  }

  function send(child: PortalChild, message: PortalParentMessage, failed: () => void): void {
    try { child.process.send(message, error => { if (error && children.has(child)) failed(); }); }
    catch { if (children.has(child)) failed(); }
  }

  function rejectRestart(message: string): void {
    if (!stopping && active?.phase === "serving") {
      send(active, { type: "restart-result", ok: false, message }, () => {});
    }
  }

  function childFailed(child: PortalChild, message: string): void {
    if (child.phase === "terminating") return;
    const preflight = child === candidate?.child && active?.phase === "serving";
    if (!stopping && !preflight) {
      exitCode = 1;
      write(`${message}\n`);
    }
    stopChild(child);
    if (preflight) rejectRestart(message);
  }

  function armStartup(child: PortalChild, message: string): void {
    clearTimeout(child.timer);
    child.timer = setTimeout(() => childFailed(child, message), startupMs);
  }

  function exited(child: PortalChild, code: number): void {
    if (!children.delete(child)) return;
    clearTimeout(child.timer);
    if (child === candidate?.child) {
      candidate = undefined;
      if (child.phase === "preflight") {
        rejectRestart(`The new portal exited during startup (code ${code}). The current portal is still running. See the terminal for details.`);
      }
    }
    if (child === active) {
      if (!stopping && child.phase === "retiring" && candidate?.child.phase === "staged") {
        const next = candidate.child;
        candidate = undefined;
        active = next;
        next.phase = "activating";
        armStartup(next, "The replacement portal did not take over the browser port.");
        send(next, { type: "activate" }, () => childFailed(next, "Could not activate the replacement portal."));
      } else {
        active = undefined;
        if (exitCode === 0) exitCode = code;
        stopping = true;
        for (const other of children) if (other.phase !== "terminating") stopChild(other);
      }
    }
    if (!children.size) finish(exitCode);
  }

  function launch(staged: boolean): PortalChild {
    const process = spawnChild(program!, [...leading, ...(staged ? options.restartArgs : options.firstArgs)], env);
    const child: PortalChild = { process, phase: staged ? "preflight" : "starting", ready: false };
    children.add(child);
    process.on("error", error => {
      if (staged) write(`Could not start the replacement portal: ${error.message}\n`);
      childFailed(child, staged ? "Could not start the new portal. The current portal is still running. See the terminal for details."
        : `Could not start the portal: ${error.message}`);
      if (process.pid === undefined) exited(child, 1);
    });
    process.once("exit", (code, signal) => exited(child, code ?? (128 + (signal ? os.constants.signals[signal] ?? 0 : 0))));
    process.on("message", (raw: unknown) => {
      if (stopping || !children.has(child) || child.phase === "terminating" || !raw || typeof raw !== "object") return;
      const message = raw as PortalChildMessage;
      if (message.type === "ready" && !child.ready && ["starting", "preflight"].includes(child.phase)) {
        child.ready = true;
        send(child, { type: "start", token, port, resumed: staged, ...(staged ? { staged: true } : {}) },
          () => childFailed(child, "Could not send startup settings to the portal."));
      } else if (message.type === "listening" && child === active && child.ready &&
          (child.phase === "starting" || child.phase === "activating") &&
          Number.isInteger(message.port) && message.port > 0 && message.port <= 65535 && (!port || message.port === port)) {
        port = message.port;
        child.phase = "serving";
        clearTimeout(child.timer);
      } else if (message.type === "restart" && child === active && child.phase === "serving" && typeof message.build === "string") {
        if (candidate) {
          rejectRestart("A previous replacement portal is still shutting down. Try again in a moment.");
          return;
        }
        try {
          candidate = { child: launch(true), build: message.build };
        } catch (error) {
          write(`Could not start the replacement portal: ${String(error)}\n`);
          rejectRestart("Could not start the new portal. The current portal is still running. See the terminal for details.");
        }
      } else if (message.type === "staged" && child === candidate?.child && child.phase === "preflight" &&
          child.ready && active?.phase === "serving") {
        if (message.build !== candidate.build) {
          childFailed(child, "The build on disk changed during startup. Look at the current build, then try again.");
          return;
        }
        child.phase = "staged";
        clearTimeout(child.timer);
        const previous = active;
        previous.phase = "retiring";
        // The old child allows the HTTP reply to flush, then closes. If it
        // wedges, escalate after the same bounded grace as terminal shutdown.
        previous.timer = setTimeout(() => kill(previous, "SIGKILL"), shutdownMs);
        send(previous, { type: "restart-result", ok: true }, () => stopChild(previous));
      }
    });
    armStartup(child, staged ? "The new portal timed out during startup. The current portal is still running."
      : "The portal timed out during startup.");
    return child;
  }

  const handlers = FORWARDED.map(signal => {
    const handler = () => {
      if (stopping) return;
      stopping = true;
      for (const child of children) stopChild(child, signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  try {
    active = launch(false);
    return await done;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
