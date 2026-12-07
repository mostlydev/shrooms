import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";

/** Set for the process that serves the portal under a parent that can restart it. */
export const PORTAL_CHILD_ENV = "TT_PORTAL_CHILD";

/** Parent to child, once, over the private channel: what to serve on. Never passed in arguments or environment. */
export interface PortalStartMessage { type: "start"; token: string; port: number; resumed: boolean }
/**
 * Child to parent: that it is listening on the channel, the port it bound, and
 * a request to be started again from the build on disk.
 */
export type PortalChildMessage = { type: "ready" } | { type: "listening"; port: number } | { type: "restart" };

export function isPortalStartMessage(value: unknown): value is PortalStartMessage {
  const message = value as Partial<PortalStartMessage> | null;
  return Boolean(message) && typeof message === "object" && message!.type === "start" &&
    typeof message!.token === "string" && /^[0-9a-f]{64}$/.test(message!.token) &&
    Number.isInteger(message!.port) && message!.port! >= 0 && message!.port! <= 65535 && typeof message!.resumed === "boolean";
}

export interface PortalSupervisorOptions {
  /** The program and leading arguments that run this CLI again. */
  command: string[];
  /** Arguments for the first start, and for every start after a restart. */
  firstArgs: string[];
  restartArgs: string[];
  /** The operator's chosen port, or 0 for any free one. Later starts reuse whatever the first one bound. */
  port: number;
  env?: NodeJS.ProcessEnv;
  spawnChild?: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  write?: (text: string) => void;
}

const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs the portal as a child and starts it again, from whatever build is on
 * disk, each time it asks. This parent keeps what must outlive a restart: the
 * terminal, the port and the session token, so the open page reconnects
 * without a new launch. It does nothing else, because it keeps running the
 * code it started with until the operator runs `rooms portal` again.
 *
 * Resolves with the exit code for the command.
 */
export async function runPortalSupervisor(options: PortalSupervisorOptions): Promise<number> {
  const [program, ...leading] = options.command;
  if (!program) throw new Error("No program to run the portal with.");
  const env = { ...(options.env ?? process.env), [PORTAL_CHILD_ENV]: "1" };
  const write = options.write ?? (text => { process.stderr.write(text); });
  const spawnChild = options.spawnChild ?? ((command, args, childEnv) =>
    spawn(command, args, { env: childEnv, stdio: ["inherit", "inherit", "inherit", "ipc"] }));
  const token = randomBytes(32).toString("hex");
  let port = options.port;
  let resumed = false;

  for (;;) {
    const child = spawnChild(program, [...leading, ...(resumed ? options.restartArgs : options.firstArgs)], env);
    let listening = false;
    let restart = false;
    child.on("message", (raw: unknown) => {
      const message = raw as Partial<PortalChildMessage> | null;
      if (!message || typeof message !== "object") return;
      if (message.type === "ready") {
        // Sent only once the child is listening, so the start message cannot arrive unheard.
        try {
          const start: PortalStartMessage = { type: "start", token, port, resumed };
          child.send(start, error => { if (error) { try { child.kill("SIGTERM"); } catch { /* already gone */ } } });
        } catch { /* the exit below reports it */ }
      } else if (message.type === "listening" && Number.isInteger(message.port) && message.port! > 0) {
        port = message.port!;
        listening = true;
      } else if (message.type === "restart") restart = true;
    });
    // A terminal's Ctrl+C reaches the child directly as well; it handles a repeat.
    const forward = FORWARDED.map(signal => {
      const handler = () => { try { child.kill(signal); } catch { /* already gone */ } };
      process.on(signal, handler);
      return [signal, handler] as const;
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
      child.once("error", error => resolve({ code: 1, signal: null, error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const outcome = await exited;
    for (const [signal, handler] of forward) process.off(signal, handler);
    if (outcome.error) write(`Could not start the portal: ${outcome.error.message}\n`);
    if (restart) {
      resumed = true;
      continue;
    }
    if (resumed && !listening && outcome.code !== 0) {
      write("The portal did not start again on the build on disk, so it has stopped. Fix the build, then run `rooms portal`.\n");
    }
    if (outcome.code !== null) return outcome.code;
    return 128 + (outcome.signal ? os.constants.signals[outcome.signal] ?? 0 : 0);
  }
}
