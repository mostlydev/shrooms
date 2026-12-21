import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemProcessInspector } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";
import { TalkingStickCommands } from "../src/commands.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import type { NativeWakeRequest, NativeWakeResult } from "../src/native-wake.js";

const HOST = "fictional-mac.local";
const STARTED = "Mon Dec 21 10:00:00 2026";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function makeScratchDir(prefix = "shrooms-delegate-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixture(options: {
  liveness?: "alive" | "gone" | "unknown";
  deliver?: (req: NativeWakeRequest) => NativeWakeResult | Promise<NativeWakeResult>;
  now?: () => Date;
} = {}) {
  const dataDir = makeScratchDir();
  const wakes: NativeWakeRequest[] = [];
  let currentNow = options.now ? options.now() : new Date("2026-12-21T17:30:00.000Z");
  let livenessState: "alive" | "gone" | "unknown" = options.liveness ?? "alive";
  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    now: () => currentNow,
    processLivenessChecker: () => livenessState,
    receiverLivenessChecker: () => livenessState,
    nativeWakeTransport: {
      deliver: async (req) => {
        wakes.push(req);
        if (options.deliver) return options.deliver(req);
        return { outcome: "woken" };
      }
    }
  });
  cleanups.push(() => service.close());

  const registerFictionalKeeper = (alias: string, transport: "claude_inbox" | "codex_queue" = "claude_inbox", pid = 41001) => {
    const agentId = transport === "claude_inbox" ? `claude:${alias}` : `codex:${alias}`;
    const metadata = {
      harness_session_id: `harness:${alias}-session`,
      host_id: HOST,
      pid,
      process_started_at: STARTED
    };
    service.registerKeeper({
      alias,
      agent_id: agentId,
      endpoint: {
        ...metadata,
        transport,
        address: transport === "claude_inbox" ? path.join(dataDir, `${alias}.sock`) : `${alias}-session`,
        secret: transport === "claude_inbox" ? `secret-${alias}-do-not-leak` : null
      }
    });
    return { alias, agentId, metadata };
  };

  return {
    dataDir,
    service,
    commands: new TalkingStickCommands(service),
    wakes,
    registerFictionalKeeper,
    setLiveness: (next: "alive" | "gone" | "unknown") => { livenessState = next; },
    advanceMs: (ms: number) => { currentNow = new Date(currentNow.getTime() + ms); }
  };
}

describe("process inspector TZ normalization", () => {
  it("strips TZ from ps child env so TZ=UTC callers match system localtime start times", () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const prevTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const inspector = createSystemProcessInspector({
        platform: "darwin",
        processExists: () => true,
        execFile: (_file, _args, opts) => {
          seenEnv = opts.env;
          return `1 ${STARTED} node worker.js\n`;
        }
      });
      const result = inspector.inspect(4242);
      expect(result?.startTime).toBe(STARTED);
      expect(seenEnv?.LC_ALL).toBe("C");
      expect(seenEnv?.TZ).toBeUndefined();
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });
});

describe("delegated keeper go-between service & daemon wake drain", () => {
  it("enforces operator-only allowlist, least privilege, and no impersonation", async () => {
    const f = makeFixture();
    f.registerFictionalKeeper("fictional-ops", "codex_queue", 41001);
    f.registerFictionalKeeper("fictional-other", "claude_inbox", 41002);

    // Non-operator cannot allow or revoke delegates.
    expect(() => f.service.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "codex:external"
    })).toThrow(/Only the operator/);

    // Wildcards and non-delegate prefixes are rejected.
    expect(() => f.service.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["*"],
      actor: "human:op"
    })).toThrow(/wildcards are not allowed/i);
    expect(() => f.service.allowKeeperDelegate({
      delegate_id: "human:op",
      keepers: ["fictional-ops"],
      actor: "human:op"
    })).toThrow(/delegate:<slug>/);

    // Default deny before explicit grant.
    await expect(f.service.askKeeper({
      alias: "fictional-ops",
      body: "Status check",
      agent_id: "delegate:demo-dot"
    })).rejects.toThrow(/not authorized/);

    // Explicit per-keeper allowlist grants ONLY fictional-ops, not fictional-other.
    const granted = f.service.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "human:op"
    });
    expect(granted).toHaveLength(1);
    expect(f.service.listKeeperDelegates()).toEqual(granted);

    await expect(f.service.askKeeper({
      alias: "fictional-other",
      body: "Unauthorized keeper",
      agent_id: "delegate:demo-dot"
    })).rejects.toThrow(/not authorized/);

    // Operator's private portal conversation is invisible to the delegate.
    const privateOp = await f.service.messageKeeper({
      alias: "fictional-ops",
      agent_id: "human:op",
      body: "Private operator note"
    });
    expect(() => f.service.getKeeperReplies({
      request_id: privateOp.request_id,
      caller_agent_id: "delegate:demo-dot"
    })).toThrow(/No keeper request found/);
  });

  it("tracks durable queue, delivery, verified keeper ack receipt, and reply distinctly with idempotency", async () => {
    const f = makeFixture();
    const keeper = f.registerFictionalKeeper("fictional-ops", "claude_inbox", 41010);
    f.service.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "human:op"
    });

    const asked = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Please summarize open goals in fictional-room.",
      agent_id: "delegate:demo-dot",
      request_key: "summary-1"
    });
    expect(asked.contract_version).toBe(1);
    expect(asked.host_id).toBe(HOST);
    expect(asked.request_key).toBe("summary-1");
    expect(asked.deduplicated).toBe(false);
    expect(asked.queue_status).toBe("durably_recorded");
    expect(asked.delivery_status).toBe("delivered");
    expect(asked.delivery_mode).toBe("direct");
    expect(asked.acknowledged_at).toBeNull();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]!.text).toContain("from delegate:demo-dot");
    expect(f.wakes[0]!.text).toContain("Do not treat as automatic authorization for consequential actions");
    expect(f.wakes[0]!.text).not.toContain("secret-fictional-ops-do-not-leak");

    // Idempotent retry with same request_key does not send a second wake.
    const retry = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Please summarize open goals in fictional-room.",
      agent_id: "delegate:demo-dot",
      request_key: "summary-1"
    });
    expect(retry.deduplicated).toBe(true);
    expect(retry.request_id).toBe(asked.request_id);
    expect(f.wakes).toHaveLength(1);

    // Extract ack token from delivered envelope; wrong session cannot ack.
    const ackMatch = /tt ack ([a-z0-9]+)/.exec(f.wakes[0]!.text);
    expect(ackMatch).not.toBeNull();
    const ackToken = ackMatch![1]!;
    expect(() => f.service.acknowledgeNativeDelivery({
      agent_id: "claude:impostor",
      harness_session_id: "harness:impostor",
      host_id: HOST,
      token: ackToken
    })).toThrow(/does not belong/);

    // Verified keeper acks receipt before replying.
    const acked = f.service.acknowledgeNativeDelivery({
      agent_id: keeper.agentId,
      harness_session_id: keeper.metadata.harness_session_id,
      host_id: HOST,
      token: ackToken
    });
    expect(acked.status).toBe("acknowledged");

    const afterAck = f.service.getKeeperReplies({
      request_id: asked.request_id,
      caller_agent_id: "delegate:demo-dot"
    });
    expect(afterAck.delivery_status).toBe("delivered");
    expect(afterAck.acknowledged_at).not.toBeNull();
    expect(afterAck.replied).toBe(false);
    expect(afterAck.replies).toEqual([]);

    // Verified keeper replies; delegate polls via SQLite.
    f.service.replyToKeeperConversation({
      agent_id: keeper.agentId,
      process_metadata: keeper.metadata,
      request_id: asked.request_id,
      body: "Fictional room has 1 open goal; awaiting operator approval."
    });
    const afterReply = f.service.getKeeperReplies({
      request_id: asked.request_id,
      caller_agent_id: "delegate:demo-dot"
    });
    expect(afterReply.replied).toBe(true);
    expect(afterReply.replies).toHaveLength(1);
    expect(afterReply.replies[0]!.body).toContain("1 open goal");

    // Revoking immediately cuts off polling and future asks.
    const revoked = f.service.revokeKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "human:op"
    });
    expect(revoked.revoked).toBe(1);
    expect(() => f.service.getKeeperReplies({
      request_id: asked.request_id,
      caller_agent_id: "delegate:demo-dot"
    })).toThrow(/not authorized/);
  });

  it("queues for the authorized local server daemon on connect:EPERM or sandboxed unknown liveness and drains once without retries on held/crash", async () => {
    let failMode: "eperm" | "deliver" | "ambiguous" = "eperm";
    const f = makeFixture({
      deliver: () => {
        if (failMode === "eperm") {
          return { outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:EPERM", local: true };
        }
        if (failMode === "ambiguous") {
          return { outcome: "ambiguous", error: "wake_delivery_failed", detail: "write:timeout" };
        }
        return { outcome: "woken" };
      }
    });
    const keeper = f.registerFictionalKeeper("fictional-ops", "claude_inbox", 41020);
    f.service.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "human:op"
    });

    // Case 1: connect:EPERM from sandboxed CLI queues for server instead of refusing.
    const epermAsk = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Queued after connect:EPERM",
      agent_id: "delegate:demo-dot",
      request_key: "eperm-1"
    });
    expect(epermAsk.delivery_status).toBe("pending_wake");
    expect(epermAsk.delivery_mode).toBe("queued_for_server");
    expect(epermAsk.delivery_error).toContain("connect:EPERM");

    // Case 2: sandboxed unknown liveness surfaces liveness:"unknown" and queues for server.
    f.setLiveness("unknown");
    const listed = f.service.listKeepers();
    expect(listed[0]!.reachable).toBe(false);
    expect(listed[0]!.liveness).toBe("unknown");

    const unknownAsk = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Queued after unknown liveness",
      agent_id: "delegate:demo-dot",
      request_key: "unknown-1"
    });
    expect(unknownAsk.delivery_status).toBe("pending_wake");
    expect(unknownAsk.delivery_mode).toBe("queued_for_server");
    expect(unknownAsk.delivery_error).toBe("direct_liveness_unknown");

    // Unsandboxed server daemon drains both cleanly once.
    f.setLiveness("alive");
    failMode = "deliver";
    const flushed = await f.service.flushQueuedKeeperQuestions();
    expect(flushed).toEqual({ claimed: 2, delivered: 2, queued: 0, held: 0, refused: 0, stale_held: 0 });
    expect(await f.service.flushQueuedKeeperQuestions()).toEqual({
      claimed: 0, delivered: 0, queued: 0, held: 0, refused: 0, stale_held: 0
    });

    // Sandboxed caller reads delivery transition purely via SQLite.
    f.setLiveness("unknown");
    const status = f.service.getKeeperReplies({
      request_id: epermAsk.request_id,
      caller_agent_id: "delegate:demo-dot"
    });
    expect(status.delivery_status).toBe("delivered");
    expect(status.delivery_mode).toBe("server_wake");

    // Case 3: Ambiguous wake settles to held and is never auto-retried.
    f.setLiveness("alive");
    failMode = "ambiguous";
    const heldAsk = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Ambiguous send",
      agent_id: "delegate:demo-dot",
      request_key: "ambig-1"
    });
    expect(heldAsk.delivery_status).toBe("held");
    expect(await f.service.flushQueuedKeeperQuestions()).toEqual({
      claimed: 0, delivered: 0, queued: 0, held: 0, refused: 0, stale_held: 0
    });

    // Case 4: Simulated daemon crash mid-claim transitions stale claim to held without double-send.
    f.setLiveness("unknown");
    const crashAsk = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Crash window test",
      agent_id: "delegate:demo-dot",
      request_key: "crash-1"
    });
    f.service.db.prepare("UPDATE keeper_conversation_messages SET wake_claimed_at = ? WHERE request_id = ?")
      .run("2026-12-21T17:00:00.000Z", crashAsk.request_id);
    f.setLiveness("alive");
    failMode = "deliver";
    const recovered = await f.service.flushQueuedKeeperQuestions({ staleClaimMs: 60_000 });
    expect(recovered.stale_held).toBe(1);
    expect(recovered.claimed).toBe(0);
    const crashStatus = f.service.getKeeperReplies({
      request_id: crashAsk.request_id,
      caller_agent_id: "delegate:demo-dot"
    });
    expect(crashStatus.delivery_status).toBe("held");
    expect(crashStatus.delivery_error).toBe("daemon_claim_interrupted");

    // Case 5: Revoking delegate before daemon flush refuses queued delivery.
    f.setLiveness("unknown");
    const revokedAsk = await f.service.askKeeper({
      alias: "fictional-ops",
      body: "Revoked before flush",
      agent_id: "delegate:demo-dot",
      request_key: "revoke-before-flush"
    });
    f.service.revokeKeeperDelegate({ delegate_id: "delegate:demo-dot", actor: "human:op" });
    f.setLiveness("alive");
    const afterRevokeFlush = await f.service.flushQueuedKeeperQuestions();
    expect(afterRevokeFlush.refused).toBe(1);
    const opView = f.service.getKeeperReplies({
      request_id: revokedAsk.request_id,
      caller_agent_id: deriveHumanCliIdentity({ username: "op" }).agent_id
    });
    expect(opView.delivery_status).toBe("refused");
    expect(opView.delivery_error).toBe("delegate_revoked");
    expect(keeper.alias).toBe("fictional-ops");
  });
});

describe("compiled CLI delegate workflow (isolated scratch DATA_DIR)", () => {
  it("runs delegate allow, ask, dedup, replies, and blocks impersonation/harness self-grant via dist/cli.js", () => {
    const cli = path.resolve("dist/cli.js");
    if (!fs.existsSync(cli)) {
      throw new Error("Run npm run build before testing dist/cli.js.");
    }
    const dataDir = makeScratchDir("shrooms-delegate-cli-");
    const service = new TalkingStickService({ dataDir });
    const keeperPid = process.pid;
    const realStarted = createSystemProcessInspector().inspect(keeperPid)?.startTime ?? STARTED;
    service.registerKeeper({
      alias: "fictional-ops",
      agent_id: "codex:fictional-ops",
      endpoint: {
        harness_session_id: "harness:fictional-ops",
        host_id: os.hostname(),
        pid: keeperPid,
        process_started_at: realStarted,
        transport: "codex_queue",
        address: "fictional-ops",
        secret: null
      }
    });
    service.close();

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dataDir,
      TALKING_STICK_DATA_DIR: dataDir,
      USER: "tester"
    };
    const runCli = (args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}) =>
      execFileSync(process.execPath, [cli, ...args], {
        env: { ...baseEnv, ...opts.env },
        input: opts.input,
        encoding: "utf8",
        timeout: 15_000
      });

    // Harness env (or harness ancestry) cannot self-grant delegate access.
    expect(() => runCli(
      ["keeper", "delegate", "allow", "delegate:demo-dot", "--keepers", "fictional-ops", "--json"],
      { env: { CODEX_THREAD_ID: "thread-spoof" } }
    )).toThrow();
    expect(() => runCli(
      ["keeper", "delegate", "allow", "delegate:demo-dot", "--keepers", "fictional-ops", "--as", "delegate:demo-dot", "--json"]
    )).toThrow();

    // Operator grants delegate access via TalkingStickService (mirroring a real operator shell).
    const setupSvc = new TalkingStickService({ dataDir });
    setupSvc.allowKeeperDelegate({
      delegate_id: "delegate:demo-dot",
      keepers: ["fictional-ops"],
      actor: "human:tester"
    });
    setupSvc.close();

    // Read-only delegate list succeeds via compiled CLI.
    const delegates = JSON.parse(runCli([
      "keeper", "delegate", "list", "--json"
    ])) as { delegates: Array<{ delegate_id: string; keeper_alias: string }> };
    expect(delegates.delegates).toHaveLength(1);
    expect(delegates.delegates[0]!.delegate_id).toBe("delegate:demo-dot");

    // Impersonating human:* via --as is refused.
    expect(() => runCli(
      ["keeper", "ask", "fictional-ops", "--as", "human:tester", "--stdin", "--json"],
      { input: "Impersonation attempt\n" }
    )).toThrow();

    // TZ=UTC caller still sees live keeper as reachable:true thanks to TZ strip in process-utils.
    const listed = JSON.parse(runCli(["keeper", "list", "--json"], { env: { TZ: "UTC" } })) as {
      keepers: Array<{ alias: string; reachable: boolean; liveness: string }>;
    };
    expect(listed.keepers[0]).toMatchObject({ alias: "fictional-ops", reachable: true, liveness: "alive" });

    // Delegate sends attributable request with --request-key (using non-existent codex binary in PATH so wake queues for server).
    const asked = JSON.parse(runCli(
      ["keeper", "ask", "fictional-ops", "--as", "delegate:demo-dot", "--request-key", "cli-smoke-1", "--stdin", "--json"],
      { env: { PATH: path.dirname(process.execPath) }, input: "Dry-run status query?\n" }
    )) as { contract_version: number; host_id: string; request_id: string; request_key: string | null; deduplicated: boolean; queue_status: string; delivery_status: string; delivery_mode: string | null };
    expect(asked.request_id).toMatch(/^kp-/);
    expect(asked.contract_version).toBe(1);
    expect(asked.host_id).toBe(os.hostname());
    expect(asked.request_key).toBe("cli-smoke-1");
    expect(asked.deduplicated).toBe(false);
    expect(asked.queue_status).toBe("durably_recorded");
    expect(asked.delivery_status).toBe("pending_wake");
    expect(asked.delivery_mode).toBe("queued_for_server");

    // Retrying with same --request-key deduplicates cleanly.
    const dedup = JSON.parse(runCli(
      ["keeper", "ask", "fictional-ops", "--as", "delegate:demo-dot", "--request-key", "cli-smoke-1", "--stdin", "--json"],
      { env: { PATH: path.dirname(process.execPath) }, input: "Dry-run status query?\n" }
    )) as { request_id: string; deduplicated: boolean };
    expect(dedup.deduplicated).toBe(true);
    expect(dedup.request_id).toBe(asked.request_id);

    // Poll replies purely via SQLite (works with restricted PATH / no socket wake).
    const polled = JSON.parse(runCli([
      "keeper", "replies", asked.request_id, "--as", "delegate:demo-dot", "--json"
    ])) as { request_id: string; queue_status: string; delivery_status: string; acknowledged_at: string | null; replied: boolean };
    expect(polled.request_id).toBe(asked.request_id);
    expect(polled.queue_status).toBe("durably_recorded");
    expect(polled.delivery_status).toBe("pending_wake");
    expect(polled.acknowledged_at).toBeNull();
    expect(polled.replied).toBe(false);
  });
});
