import { afterEach, expect, test } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { bridgeConfig, CanopyUnavailable, type KeeperCall } from "../src/canopy.js";
import { TalkingStickService, type NativeWakeRequest } from "../src/index.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

const caller = {
  agent_id: "codex:test",
  process_metadata: {
    harness_session_id: "harness:test",
    harness_host_id: "local",
    harness_pid: 777,
    harness_process_started_at: "time"
  }
};
const mail = {
  id: "m1",
  from: "assistant:fixture",
  to: "keeper:demo",
  body: "private body: resolve B1",
  thread: "thread",
  created_at: "2026-01-01T00:00:00Z",
  authority: "none" as const,
  reply_to: null,
  artifacts: []
};

function fixture() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "canopy-"));
  const hints: NativeWakeRequest[] = [];
  let alive = true;
  const create = () =>
    new TalkingStickService({
      dataDir,
      hostId: "local",
      processLivenessChecker: () => (alive ? "alive" : "gone"),
      nativeWakeTransport: {
        deliver: async (request) => {
          hints.push(request);
          return { outcome: "ambiguous" };
        }
      }
    });
  const s = create();
  cleanup.push(() => {
    s.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const endpoint = {
    transport: "codex_queue" as const,
    address: "test",
    secret: null,
    harness_session_id: "harness:test",
    host_id: "local",
    pid: 777,
    process_started_at: "time"
  };
  s.registerKeeper({ alias: "demo", agent_id: caller.agent_id, endpoint });
  const box = s.canopy("demo", caller);
  const config = {
    alias: "demo",
    inbox: box.inbox,
    mailbox: mail.to,
    origin: "https://example.invalid",
    token: "fake"
  };
  const bridge = s.canopy("demo");
  const queued = [mail];
  const remote: KeeperCall = async (op, input) => {
    if (op === "whoami") return { principal: mail.to };
    if (op === "pending") return { items: [] };
    if (op === "next") return { item: queued.shift() ?? null };
    if (op === "receive") return { id: String(input.id), state: "received" };
    if (op === "complete") return { id: String(input.id), state: "completed" };
    throw new Error(op);
  };
  return {
    s,
    create,
    bridge,
    box,
    config,
    hints,
    remote,
    queued,
    dataDir,
    endpoint,
    setAlive: (value: boolean) => {
      alive = value;
    }
  };
}

test("receipt after durable staging, lost receipt and reply, one hint, no room effects", async () => {
  const { s, create, bridge, config, hints, remote, box } = fixture();
  await expect(
    bridge.sync(config, async (op, input) => {
      if (op !== "receive") return remote(op, input);
      const second = create();
      try {
        expect(second.db.prepare("SELECT state FROM canopy_mail").get()).toEqual({ state: "staged" });
        expect(second.canopy("demo", caller).list()).toEqual([]);
      } finally {
        second.close();
      }
      throw new Error("receipt lost");
    })
  ).rejects.toThrow(/receipt lost/);
  expect(hints).toHaveLength(0);
  const second = create();
  try {
    const restarted = second.canopy("demo");
    await restarted.sync(config, remote);
    await restarted.sync(config, remote);
    expect(hints).toHaveLength(1);
    expect(hints[0].text).not.toContain(mail.body);
    expect(box.list()).toMatchObject([{ seq: 1, external: mail }]);
    expect(box.reply(1, "private answer").state).toBe("answered");
    expect(() => box.reply(1, "changed")).toThrow(/different/);
    const attempts: unknown[] = [];
    const complete: KeeperCall = async (op, input) => {
      if (op === "complete") {
        attempts.push(input);
        if (attempts.length === 1) throw new Error("reply lost");
      }
      return remote(op, input);
    };
    await expect(restarted.sync(config, complete)).rejects.toThrow(/reply lost/);
    await restarted.sync(config, complete);
    await restarted.sync(config, complete);
    expect(attempts).toEqual(Array(2).fill({ id: mail.id, result: "private answer" }));
    expect(box.reply(1, "private answer").state).toBe("sent");
    for (const table of ["room_events", "keeper_conversation_messages", "room_blockers", "room_goals"])
      expect(s.db.prepare("SELECT * FROM " + table).all()).toEqual([]);
    const row = s.db.prepare<[], { payload: Buffer; response: Buffer }>("SELECT * FROM canopy_mail").get()!;
    expect(Buffer.from(row.payload).includes(mail.body)).toBe(false);
    expect(Buffer.from(row.response).includes("private answer")).toBe(false);
  } finally {
    second.close();
  }
});

test("cancelled race is never published, forged authority and wrong mailbox refused", async () => {
  const { box, bridge, config, hints, remote } = fixture();
  await expect(bridge.sync({ ...config, mailbox: "keeper:wrong" }, remote)).rejects.toThrow(/credential/);
  await expect(
    bridge.sync(config, async (op, input) =>
      op === "next" ? { item: { ...mail, authority: "operator" as "none" } } : remote(op, input)
    )
  ).rejects.toThrow(/Unexpected/);
  expect(
    (await bridge.sync(config, async (op, input) => (op === "receive" ? { error: "cancelled" } : remote(op, input))))
      .cancelled
  ).toBe(1);
  expect(box.list()).toEqual([]);
  expect(hints).toHaveLength(0);
});

test("offline keeper catches up once, transfer cannot read or answer old mail", async () => {
  const { box, bridge, config, s, hints, remote, endpoint, setAlive } = fixture();
  setAlive(false);
  expect((await bridge.sync(config, remote)).wake).toBe("offline");
  setAlive(true);
  await Promise.all([bridge.sync(config, remote), bridge.sync(config, remote)]);
  expect(hints).toHaveLength(1);
  expect(() => s.canopy("demo", { agent_id: caller.agent_id })).toThrow();
  s.prepareKeeperTakeover({
    alias: "demo",
    agent_id: "codex:next",
    endpoint: { ...endpoint, harness_session_id: "harness:next", address: "next" }
  }).commit();
  expect(() => box.list()).toThrow();
  expect(() => box.reply(1, "fake")).toThrow();
  const next = s.canopy("demo", {
    agent_id: "codex:next",
    process_metadata: { ...caller.process_metadata, harness_session_id: "harness:next" }
  });
  expect(next.list()).toEqual([]);
  expect(() => next.reply(1, "other")).toThrow();
  await expect(s.canopy("demo").sync(config, remote)).rejects.toThrow(/binding/);
});

test("local cache loss recovers pending items; tampering and invalid attachments fail closed", async () => {
  const { s, box, bridge, config, remote } = fixture();
  await bridge.sync(config, remote);
  s.db.prepare("DELETE FROM canopy_mail").run();
  await bridge.sync(config, async (op, input) => (op === "pending" ? { items: [mail] } : remote(op, input)));
  expect(box.list()).toMatchObject([{ external: mail }]);
  s.db.prepare("UPDATE canopy_mail SET payload=zeroblob(64)").run();
  expect(() => box.list()).toThrow();
});

test("a bad file never blocks good mail, and a later invalid envelope cannot suppress a wake", async () => {
  const { bridge, config, box, remote, hints } = fixture();
  const items = [
    mail,
    { ...mail, id: "m2", artifacts: [{ id: "bad", size: 1, sha256: "bad", name: "a", media_type: "text/plain" }] },
    { ...mail, id: "m3" },
    { ...mail, id: "m4", to: "keeper:wrong" }
  ];
  await expect(
    bridge.sync(config, async (op, input) => {
      if (op === "get_artifact") return { id: "bad", text: "x", authority: "none" };
      if (op === "next") return { item: items.shift() ?? null };
      return remote(op, input);
    })
  ).rejects.toThrow(/recipient/);
  expect(hints).toHaveLength(1);
  expect(box.list().map((x) => x.seq)).toEqual([1, 2, 3]);
  expect(box.list()[1].unavailable).toEqual([{ id: "bad", reason: "missing_or_invalid" }]);
  expect(() => box.artifact(2, "bad")).toThrow(/unavailable/);
});

test("a service rollback exposes a lost sent reply for manual review without automatic replay", async () => {
  const { bridge, config, box, remote, hints } = fixture();
  await bridge.sync(config, remote);
  box.reply(1, "done");
  expect((await bridge.sync(config, remote)).sent).toBe(1);
  const reset: KeeperCall = async (op, input) => (op === "pending" ? { items: [mail] } : remote(op, input));
  expect((await bridge.sync(config, reset)).failed).toBe(1);
  expect((await bridge.sync(config, reset)).sent).toBe(0);
  expect(box.list()[0].failure).toBe("service_restored");
  expect(hints).toHaveLength(2);
  box.reply(1, "manually checked");
  expect((await bridge.sync(config, remote)).sent).toBe(1);
});

test("remote file quota terminates only the affected reply", async () => {
  const { bridge, config, box, remote, queued } = fixture();
  await bridge.sync(config, remote);
  box.replyFile(1, JSON.stringify({ result: "answer", name: "a", media_type: "text/plain", base64: "eA==" }));
  queued.push({ ...mail, id: "m2" });
  expect(
    await bridge.sync(config, async (op, input) =>
      op === "put_artifact" ? { error: "artifact_quota" } : remote(op, input)
    )
  ).toMatchObject({ received: 1, failed: 1 });
  expect(box.failures()).toEqual([{ seq: 1, failure: "artifact_quota" }]);
});

test("only private config and HTTPS or loopback lab origins accepted", () => {
  const { dataDir, config } = fixture();
  const file = path.join(dataDir, "bridge.json");
  for (const origin of ["http://example.com", "https://example.com/path", "https://person@example.com"]) {
    writeFileSync(file, JSON.stringify({ ...config, origin }), { mode: 0o600 });
    expect(() => bridgeConfig(file)).toThrow();
  }
  writeFileSync(file, JSON.stringify(config));
  expect(bridgeConfig(file)).toEqual(config);
  if (process.getuid) {
    chmodSync(file, 0o644);
    expect(() => bridgeConfig(file)).toThrow();
  }
});

test("approved rebind transfers unfinished mail only, blocked old pending does not starve new mail", async () => {
  const { s, bridge, box, config, remote, endpoint, queued } = fixture();
  await bridge.sync(config, remote);
  box.reply(1, "old answer");
  s.prepareKeeperTakeover({
    alias: "demo",
    agent_id: "codex:next",
    endpoint: { ...endpoint, harness_session_id: "harness:next", address: "next" }
  }).commit();
  const next = s.canopy("demo"),
    cfg = { ...config, inbox: next.inbox };
  queued.push({ ...mail, id: "m2" });
  const send: KeeperCall = async (op, input) => (op === "pending" ? { items: [mail] } : remote(op, input));
  expect(await next.sync(cfg, send)).toMatchObject({ received: 1, other_binding: 1, sent: 0 });
  expect(next.rebind(cfg, config.inbox)).toEqual({ moved: 1 });
  expect((await next.sync(cfg, remote)).sent).toBe(1);
  expect(() => box.list()).toThrow();
});

test("remote restore replays the receipt without re-waking, conflicting completion is isolated", async () => {
  const { bridge, config, remote, queued, box, hints } = fixture();
  await bridge.sync(config, remote);
  queued.push(mail);
  let receipts = 0;
  await bridge.sync(config, async (op, input) => {
    if (op === "receive") receipts++;
    return remote(op, input);
  });
  expect(receipts).toBe(1);
  expect(hints).toHaveLength(1);
  box.reply(1, "answer");
  queued.push({ ...mail, id: "m2" });
  expect(
    await bridge.sync(config, async (op, input) =>
      op === "complete" ? { error: "already_answered" } : remote(op, input)
    )
  ).toMatchObject({ failed: 1, received: 1 });
  expect(box.failures()).toEqual([{ seq: 1, failure: "already_answered" }]);
  expect(box.list().map((x) => x.seq)).toEqual([2]);
});

test("encrypted attachment cache is shared per mailbox and released after final reply", async () => {
  const { s, bridge, config, remote, box } = fixture();
  const artifact = {
    id: "f",
    name: "a",
    media_type: "text/plain",
    size: 1,
    sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"
  };
  const items = [mail, { ...mail, id: "m2" }].map((m) => ({ ...m, artifacts: [artifact] }));
  let reads = 0;
  const sync = () =>
    bridge.sync(config, async (op, input) => {
      if (op === "next") return { item: items.shift() ?? null };
      if (op === "get_artifact") {
        reads++;
        return { id: "f", text: "x", authority: "none" };
      }
      return remote(op, input);
    });
  await sync();
  expect(reads).toBe(1);
  expect(s.db.prepare("SELECT * FROM canopy_files").all()).toHaveLength(1);
  box.reply(1, "a");
  await sync();
  expect(box.artifact(2, "f").base64).toEqual("eA==");
  box.reply(2, "b");
  await sync();
  expect(s.db.prepare("SELECT * FROM canopy_files").all()).toHaveLength(0);
});

test("new local reply interrupts only the read and upload retries retain one key", async () => {
  const { bridge, config, remote, box, queued } = fixture();
  await bridge.sync(config, remote);
  const file = { result: "reply", name: "sample.txt", media_type: "text/plain", base64: "eA==" };
  expect(() => box.replyFile(1, JSON.stringify({ ...file, name: "../example" }))).toThrow();
  await bridge.sync(
    config,
    async (op, input, signal) => {
      if (op !== "next" || !input.wait) return remote(op, input);
      box.replyFile(1, JSON.stringify(file));
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new CanopyUnavailable())));
    },
    true
  );
  const keys: unknown[] = [];
  queued.push({ ...mail, id: "another" });
  const retry: KeeperCall = async (op, input) => {
    if (op === "put_artifact") {
      keys.push(input.request_key);
      if (keys.length === 1) throw new CanopyUnavailable();
      return { id: "file", sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" };
    }
    if (op === "complete") expect(input).toEqual({ result: "reply", id: "m1", artifacts: ["file"] });
    return remote(op, input);
  };
  expect(await bridge.sync(config, retry)).toMatchObject({ deferred: 1, received: 1 });
  expect(await bridge.sync(config, retry)).toMatchObject({ sent: 1 });
  expect(keys).toHaveLength(2);
  expect(keys[0]).toEqual(keys[1]);
  expect(box.replyFile(1, JSON.stringify(file)).state).toBe("sent");
});

test("a pending page that predates a concurrent completion cannot announce a false restore", async () => {
  const { bridge, config, box, remote, hints } = fixture();
  await bridge.sync(config, remote);
  let rechecked = false;
  const stats = await bridge.sync(config, async (op, input) => {
    if (op === "pending") {
      box.reply(1, "completed concurrently");
      expect((await bridge.sync(config, remote)).sent).toBe(1);
      return { items: [mail] };
    }
    if (op === "receive") {
      rechecked = true;
      return { id: String(input.id), state: "completed" };
    }
    return remote(op, input);
  });
  expect(rechecked).toBe(true);
  expect(stats.failed).toBe(0);
  expect(box.failures()).toEqual([]);
  expect(box.reply(1, "completed concurrently").state).toBe("sent");
  expect(hints).toHaveLength(1);
});
