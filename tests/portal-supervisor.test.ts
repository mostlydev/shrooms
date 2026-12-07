import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { isPortalStartMessage, PORTAL_CHILD_ENV, runPortalSupervisor, type PortalStartMessage } from "../src/portal/supervisor.js";

class FakeChild extends EventEmitter {
  readonly sent: PortalStartMessage[] = [];
  readonly killed: string[] = [];
  constructor(readonly args: string[], readonly env: NodeJS.ProcessEnv) { super(); }
  send(message: PortalStartMessage, done?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    done?.(null);
    return true;
  }
  kill(signal: string): boolean { this.killed.push(signal); return true; }
}

function harness() {
  const children: FakeChild[] = [];
  const arrivals: Array<(child: FakeChild) => void> = [];
  const written: string[] = [];
  const next = () => new Promise<FakeChild>(resolve => {
    const ready = children[arrivals.length];
    if (ready) { arrivals.push(() => {}); resolve(ready); } else arrivals.push(resolve);
  });
  const run = (port = 0) => runPortalSupervisor({
    command: ["/node", "/cli.js"], firstArgs: ["portal", "--theme", "orrery"], restartArgs: ["portal", "--no-open"], port,
    env: { KEEP: "1" }, write: text => { written.push(text); },
    spawnChild: (command, args, env) => {
      const child = new FakeChild([command, ...args], env);
      const index = children.push(child) - 1;
      queueMicrotask(() => {
        // Nothing is sent to a child that has not said it is listening.
        expect(child.sent).toEqual([]);
        child.emit("message", { type: "ready" });
        arrivals[index]?.(child);
      });
      return child as unknown as ChildProcess;
    }
  });
  return { children, written, next, run };
}

const listeners = () => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => process.listenerCount(signal));
const idle = listeners();
afterEach(() => { expect(listeners()).toEqual(idle); vi.restoreAllMocks(); });

test("a restart starts the portal again on the same port and token, without the first run's launch", async () => {
  const { children, next, run } = harness();
  const done = run();
  const first = await next();
  expect(first.args).toEqual(["/node", "/cli.js", "portal", "--theme", "orrery"]);
  expect(first.env).toEqual({ KEEP: "1", [PORTAL_CHILD_ENV]: "1" });
  expect(first.sent).toEqual([{ type: "start", token: expect.stringMatching(/^[0-9a-f]{64}$/), port: 0, resumed: false }]);
  expect(isPortalStartMessage(first.sent[0])).toBe(true);
  // The token travels only over the private channel.
  expect(JSON.stringify([first.args, first.env])).not.toContain(first.sent[0]!.token);
  first.emit("message", { type: "listening", port: 4321 });
  first.emit("message", { type: "restart" });
  first.emit("exit", 0, null);

  const second = await next();
  expect(second.args).toEqual(["/node", "/cli.js", "portal", "--no-open"]);
  expect(second.sent).toEqual([{ type: "start", token: first.sent[0]!.token, port: 4321, resumed: true }]);
  second.emit("message", { type: "listening", port: 4321 });
  second.emit("message", { type: "restart" });
  second.emit("exit", 0, null);

  const third = await next();
  expect(third.sent[0]).toMatchObject({ token: first.sent[0]!.token, port: 4321, resumed: true });
  third.emit("message", { type: "listening", port: 4321 });
  third.emit("exit", 0, null);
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

test("a portal that cannot start again on the build on disk stops with a plain reason instead of looping", async () => {
  const { children, next, run, written } = harness();
  const done = run();
  const first = await next();
  first.emit("message", { type: "listening", port: 5000 });
  first.emit("message", { type: "restart" });
  first.emit("exit", 0, null);
  const broken = await next();
  broken.emit("exit", 1, null);
  expect(await done).toBe(1);
  expect(children).toHaveLength(2);
  expect(written.join("")).toMatch(/did not start again on the build on disk.*run `rooms portal`/);
});

test("only a well-formed start message is accepted by the portal", () => {
  const good = { type: "start", token: "ab".repeat(32), port: 0, resumed: false };
  expect(isPortalStartMessage(good)).toBe(true);
  for (const bad of [null, "start", { ...good, token: "short" }, { ...good, port: 70000 }, { ...good, port: 1.5 },
    { ...good, resumed: "yes" }, { ...good, type: "listening" }]) {
    expect(isPortalStartMessage(bad)).toBe(false);
  }
});
