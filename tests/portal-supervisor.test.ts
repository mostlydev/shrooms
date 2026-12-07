import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { isPortalStartMessage, PORTAL_CHILD_ENV, runPortalSupervisor, type PortalParentMessage, type PortalStartMessage } from "../src/portal/supervisor.js";

class FakeChild extends EventEmitter {
  readonly sent: PortalParentMessage[] = [];
  readonly pid = 999;
  readonly killed: string[] = [];
  constructor(readonly args: string[], readonly env: NodeJS.ProcessEnv) { super(); }
  send(message: PortalParentMessage, done?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    done?.(null);
    return true;
  }
  kill(signal: string): boolean { this.killed.push(signal); return true; }
}

function harness(autoReady = true) {
  const children: FakeChild[] = [];
  const arrivals: Array<(child: FakeChild) => void> = [];
  const written: string[] = [];
  const next = () => new Promise<FakeChild>(resolve => {
    const ready = children[arrivals.length];
    if (ready) { arrivals.push(() => {}); resolve(ready); } else arrivals.push(resolve);
  });
  const run = (port = 0) => runPortalSupervisor({
    command: ["/node", "/cli.js"], firstArgs: ["portal", "--theme", "orrery"], restartArgs: ["portal", "--no-open"], port,
    env: { KEEP: "1" }, startupMs: 100, shutdownMs: 50, write: text => { written.push(text); },
    spawnChild: (command, args, env) => {
      const child = new FakeChild([command, ...args], env);
      const index = children.push(child) - 1;
      queueMicrotask(() => {
        // Nothing is sent to a child that has not said it is listening.
        expect(child.sent).toEqual([]);
        if (autoReady) child.emit("message", { type: "ready" });
        arrivals[index]?.(child);
      });
      return child as unknown as ChildProcess;
    }
  });
  return { children, written, next, run };
}

const listeners = () => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => process.listenerCount(signal));
const idle = listeners();
afterEach(() => { expect(listeners()).toEqual(idle); vi.useRealTimers(); vi.restoreAllMocks(); });

test("stages each replacement before closing the old portal, then reuses the port and token", async () => {
  const { children, next, run } = harness();
  const done = run();
  const first = await next();
  expect(first.args).toEqual(["/node", "/cli.js", "portal", "--theme", "orrery"]);
  expect(first.env).toEqual({ KEEP: "1", [PORTAL_CHILD_ENV]: "1" });
  const start = first.sent[0] as PortalStartMessage;
  expect(start).toEqual({ type: "start", token: expect.stringMatching(/^[0-9a-f]{64}$/), port: 0, resumed: false });
  expect(isPortalStartMessage(start)).toBe(true);
  expect(JSON.stringify([first.args, first.env])).not.toContain(start.token);
  first.emit("message", { type: "listening", port: 4321 });

  let current = first;
  for (const build of ["build1", "build2"]) {
    current.emit("message", { type: "restart", build });
    const replacement = await next();
    expect(current.killed).toEqual([]);
    expect(current.sent).not.toContainEqual({ type: "restart-result", ok: true });
    expect(replacement.args).toEqual(["/node", "/cli.js", "portal", "--no-open"]);
    expect(replacement.sent).toEqual([{ type: "start", token: start.token, port: 4321, resumed: true, staged: true }]);
    replacement.emit("message", { type: "staged", build });
    expect(current.sent.at(-1)).toEqual({ type: "restart-result", ok: true });
    expect(replacement.sent).toHaveLength(1);
    current.emit("exit", 0, null);
    expect(replacement.sent.at(-1)).toEqual({ type: "activate" });
    replacement.emit("message", { type: "listening", port: 4321 });
    current = replacement;
  }
  current.emit("exit", 0, null);
  expect(await done).toBe(0);
  expect(children).toHaveLength(3);
});

test("the portal's own exit ends the command with its code, and a signal is passed on to it", async () => {
  const { children, next, run, written } = harness();
  const done = run(8080);
  const child = await next();
  expect(child.sent[0]).toMatchObject({ port: 8080, resumed: false });
  process.emit("SIGTERM");
  expect(child.killed).toEqual(["SIGTERM"]);
  child.emit("exit", 3, null);
  expect(await done).toBe(3);
  expect(children).toHaveLength(1);
  expect(written).toEqual([]);

  const killed = harness();
  const ended = killed.run();
  (await killed.next()).emit("exit", null, "SIGKILL");
  expect(await ended).toBe(128 + 9);
});

test("a broken replacement replies with failure without stopping the old portal", async () => {
  const { children, next, run } = harness();
  const done = run();
  const first = await next();
  first.emit("message", { type: "listening", port: 5000 });
  first.emit("message", { type: "restart", build: "broken" });
  const broken = await next();
  broken.emit("exit", 1, null);
  expect(first.sent.at(-1)).toMatchObject({ type: "restart-result", ok: false, message: expect.stringContaining("still running") });
  expect(first.killed).toEqual([]);

  first.emit("message", { type: "restart", build: "shown" });
  const changed = await next();
  changed.emit("message", { type: "staged", build: "different" });
  expect(first.sent.at(-1)).toMatchObject({ ok: false, message: expect.stringContaining("changed during startup") });
  expect(changed.killed).toEqual(["SIGTERM"]);
  changed.emit("exit", 0, null);
  first.emit("exit", 0, null);
  expect(await done).toBe(0);
  expect(children).toHaveLength(3);
});

test("a hung or errored replacement is reaped with SIGKILL if it does not stop", async () => {
  vi.useFakeTimers();
  const { next, run } = harness();
  const done = run();
  const current = await next();
  current.emit("message", { type: "listening", port: 5000 });

  current.emit("message", { type: "restart", build: "broken" });
  const hung = await next();
  await vi.advanceTimersByTimeAsync(100);
  expect(current.sent.at(-1)).toMatchObject({ ok: false, message: expect.stringContaining("timed out") });
  expect(hung.killed).toEqual(["SIGTERM"]);
  await vi.advanceTimersByTimeAsync(50);
  expect(hung.killed).toEqual(["SIGTERM", "SIGKILL"]);
  hung.emit("exit", null, "SIGKILL");

  current.emit("message", { type: "restart", build: "errored" });
  const errored = await next();
  errored.emit("error", new Error("IPC failure"));
  expect(errored.killed).toEqual(["SIGTERM"]);
  expect(current.sent.at(-1)).toMatchObject({ ok: false });
  await vi.advanceTimersByTimeAsync(50);
  expect(errored.killed).toEqual(["SIGTERM", "SIGKILL"]);
  errored.emit("exit", null, "SIGKILL");
  expect(current.killed).toEqual([]);
  current.emit("exit", 0, null);
  expect(await done).toBe(0);
});

test("the initial startup has a deadline and escalates if shutdown hangs", async () => {
  vi.useFakeTimers();
  const { next, run, written } = harness(false);
  const done = run();
  const child = await next();
  await vi.advanceTimersByTimeAsync(100);
  expect(child.killed).toEqual(["SIGTERM"]);
  await vi.advanceTimersByTimeAsync(50);
  expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
  child.emit("exit", null, "SIGKILL");
  expect(await done).toBe(1);
  expect(written.join("")).toContain("timed out during startup");
});

test.each(["preflight", "staged"])("a terminal signal during %s stops both children without activation or respawn", async phase => {
  vi.useFakeTimers();
  const { children, next, run } = harness();
  const done = run();
  const current = await next();
  current.emit("message", { type: "listening", port: 5000 });
  current.emit("message", { type: "restart", build: "next" });
  const replacement = await next();
  if (phase === "staged") replacement.emit("message", { type: "staged", build: "next" });
  process.emit("SIGTERM");
  current.emit("exit", 0, null);
  replacement.emit("message", { type: "staged", build: "next" });
  expect(replacement.sent).not.toContainEqual({ type: "activate" });
  expect(replacement.killed).toEqual(["SIGTERM"]);
  await vi.advanceTimersByTimeAsync(50);
  expect(replacement.killed).toEqual(["SIGTERM", "SIGKILL"]);
  replacement.emit("exit", null, "SIGKILL");
  expect(await done).toBe(0);
  expect(children).toHaveLength(2);
});

test("only a well-formed start message is accepted by the portal", () => {
  const good = { type: "start", token: "ab".repeat(32), port: 0, resumed: false };
  expect(isPortalStartMessage(good)).toBe(true);
  for (const bad of [null, "start", { ...good, token: "short" }, { ...good, port: 70000 }, { ...good, port: 1.5 },
    { ...good, resumed: "yes" }, { ...good, type: "listening" }]) {
    expect(isPortalStartMessage(bad)).toBe(false);
  }
});
