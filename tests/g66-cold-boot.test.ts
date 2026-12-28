import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Server, acquireOwnerLock, type ProcessLivenessReader } from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { currentHostBootId, readHostBootId } from "../src/process-utils.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

// A simulated host reboot: no process survives, but pids and unreadable process
// tables can make a dead one look alive. Nothing here restarts a real host.

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const BEFORE = "11111111-1111-4111-8111-111111111111";
const AFTER = "22222222-2222-4222-8222-222222222222";

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g66-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ServerStore(serverDatabasePath(dir));
  cleanup.push(() => store.close());
  let clock = Date.parse("2026-12-28T18:00:00.000Z");
  const adapter = new FakeAdapter("claude");
  const add = (id: string) => store.addWorker({ worker_id: id, harness: "claude", cwd: dir,
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", new Date(clock).toISOString());
  const boot = (hostBootId: string | null, processLiveness: ProcessLivenessReader) => {
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness, hostBootId,
      now: () => new Date(clock) });
    server.reconcileStartup();
    return server;
  };
  const settle = async (server: Server) => {
    for (let step = 0; step < 40; step++) {
      const delay = await server.tick();
      if (delay === null) return;
      clock += Math.max(1, delay);
    }
  };
  const leaveOpen = (id: string, bootId: string | null, state: "starting" | "idle" | "busy", pid: number | null) =>
    store.recordGeneration({ worker_id: id, generation: 1, pid, process_started_at: pid ? `started-${pid}` : null, pgid: pid,
      session_id: `saved-${id}`, state, started_at: new Date(clock).toISOString(), host_boot_id: bootId });
  return { dir, store, adapter, add, boot, settle, leaveOpen };
}

describe("cold boot", () => {
  test("a start interrupted before its process was recorded resumes the same conversation after a reboot", async () => {
    const t = setup();
    t.add("w1");
    t.leaveOpen("w1", BEFORE, "starting", null);
    const server = t.boot(AFTER, () => "unknown");
    expect(t.store.worker("w1")!.hold_reason).toBeNull();
    await t.settle(server);
    expect(server.handle("w1")!.sessionId()).toBe("saved-w1");
    expect(t.store.latestGeneration("w1")).toMatchObject({ generation: 2, host_boot_id: AFTER });
    expect(t.store.liveGenerations()).toHaveLength(1);
  });

  test.each(["alive", "unknown"] as const)("an earlier boot's process is gone even when its pid reads %s", async (reading) => {
    const t = setup();
    t.add("w1");
    t.leaveOpen("w1", BEFORE, "busy", 4242);
    const server = t.boot(AFTER, () => reading);
    expect(JSON.parse(t.store.generation("w1", 1)!.exit_json!)).toEqual({ reason: "host_rebooted" });
    await t.settle(server);
    expect(server.handle("w1")!.sessionId()).toBe("saved-w1");
  });

  test.each([
    ["the same boot", BEFORE, BEFORE],
    ["a row that recorded no boot", null, AFTER],
    ["a host that cannot name its boot", BEFORE, null]
  ])("%s proves nothing, so an unverified start stays held", async (_name, recorded, current) => {
    const t = setup();
    t.add("w1");
    t.leaveOpen("w1", recorded, "starting", null);
    const server = t.boot(current, () => "unknown");
    await t.settle(server);
    expect(t.store.worker("w1")!.hold_reason).toBe("prior_generation_unknown");
    expect(server.handle("w1")).toBeUndefined();
  });

  test("a reboot starts no worker that was stopped or paused", async () => {
    const t = setup();
    for (const [id, desired] of [["w-stopped", "stopped"], ["w-paused", "paused"]] as const) {
      t.add(id);
      t.leaveOpen(id, BEFORE, "idle", 4242);
      t.store.setDesired(id, desired, "human:op", "t");
    }
    const server = t.boot(AFTER, () => "alive");
    await t.settle(server);
    expect(t.store.liveGenerations()).toEqual([]);
    expect(t.store.worker("w-stopped")!.desired).toBe("stopped");
    expect(t.store.worker("w-paused")!.desired).toBe("paused");
    expect(server.handle("w-stopped") ?? server.handle("w-paused")).toBeUndefined();
  });
});

describe("the server's own lock after a reboot", () => {
  const owner = (pid: number, boot_id?: string) => ({ pid, process_started_at: `s${pid}`, ...(boot_id ? { boot_id } : {}) });
  const longAgo = new Date("2020-01-01T00:00:00Z");

  test("an earlier boot's owner is gone though its pid cannot be read", () => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1, BEFORE)));
    acquireOwnerLock(lock, owner(2, AFTER), () => "unknown")();
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("the same boot's unreadable owner still refuses", () => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1, BEFORE)));
    expect(() => acquireOwnerLock(lock, owner(2, BEFORE), () => "unknown")).toThrow("Another server owns");
  });

  test("a lock emptied by a power loss is replaced; one from this boot is not", () => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, "");
    expect(() => acquireOwnerLock(lock, owner(2, AFTER), () => "alive")).toThrow("Another server owns");
    fs.utimesSync(lock, longAgo, longAgo);
    acquireOwnerLock(lock, owner(2, AFTER), () => "alive")();
  });

  test.each([
    ["recorded by an earlier boot", (reap: string) => fs.writeFileSync(path.join(reap, "boot"), BEFORE)],
    ["that names no boot but is older than this one", (reap: string) => fs.utimesSync(reap, longAgo, longAgo)]
  ])("a takeover %s does not block this boot", (_name, leave) => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1, BEFORE)));
    fs.mkdirSync(`${lock}.reap`);
    leave(`${lock}.reap`);
    acquireOwnerLock(lock, owner(2, AFTER), () => "gone")();
    expect(fs.readdirSync(path.dirname(lock)).filter((name) => name.includes("owner.lock"))).toEqual([]);
  });

  test.each([
    ["from this boot", AFTER, AFTER],
    ["that is recent and names no boot", null, AFTER],
    ["with a damaged boot id", "not-a-boot", AFTER],
    ["seen by a host that cannot name its boot", BEFORE, undefined]
  ])("a takeover %s still refuses", (_name, recorded, current) => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1, BEFORE)));
    fs.mkdirSync(`${lock}.reap`);
    if (recorded) fs.writeFileSync(path.join(`${lock}.reap`, "boot"), recorded);
    expect(() => acquireOwnerLock(lock, owner(2, current), () => "gone")).toThrow("taking over");
    expect(fs.existsSync(`${lock}.reap`)).toBe(true);
  });

  test("an owner whose recorded boot id is damaged is checked by its process", () => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1, "not-a-boot")));
    expect(() => acquireOwnerLock(lock, owner(2, AFTER), () => "alive")).toThrow("Another server owns");
  });

  test.each([
    ["only one can name its boot", AFTER, undefined],
    ["only the other can name its boot", undefined, AFTER],
    ["both can", AFTER, AFTER]
  ])("two contenders for one dead owner never both win when %s", (_name, first, second) => {
    const lock = path.join(setup().dir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify(owner(1)));
    const won: number[] = [];
    const attempt = (pid: number, boot: string | undefined, during: () => void) => {
      try { acquireOwnerLock(lock, owner(pid, boot), () => { during(); return "gone"; }); won.push(pid); } catch { /* lost */ }
    };
    attempt(2, first, () => attempt(3, second, () => {}));
    expect(won).toEqual([2]);
    expect(JSON.parse(fs.readFileSync(lock, "utf8")).pid).toBe(2);
  });
});

describe("the host boot id", () => {
  const id = "FEC7B293-B058-497B-94E8-20D1DFF20953";

  test("is read on Linux and macOS, and is unknown anywhere else or when unreadable", () => {
    expect(readHostBootId({ platform: "linux", readFile: () => `${id}\n` })).toBe(id.toLowerCase());
    expect(readHostBootId({ platform: "darwin", execFile: () => `${id}\n` })).toBe(id.toLowerCase());
    expect(readHostBootId({ platform: "win32", readFile: () => id, execFile: () => id })).toBeNull();
    expect(readHostBootId({ platform: "darwin", execFile: () => "" })).toBeNull();
    expect(readHostBootId({ platform: "linux", readFile: () => { throw new Error("EACCES"); } })).toBeNull();
  });

  test.runIf(process.platform === "darwin" || process.platform === "linux")("this host names one, and it holds still", () => {
    expect(currentHostBootId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(readHostBootId()).toBe(currentHostBootId());
  });
});
