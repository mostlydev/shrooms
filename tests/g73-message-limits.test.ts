import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TalkingStickService } from "../src/service.js";
import {
  formatNativeEventText,
  formatPrivateKeeperEnvelope,
  NATIVE_EVENT_TEXT_MAX_BYTES
} from "../src/native-wake.js";
import { sliceUtf8Bytes } from "../src/message-limits.js";
import { boundEventForCompactView, renderWorkerView, verifyWorkerView } from "../src/worker-view.js";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { ProtocolError } from "../src/errors.js";

const CLI_ENTRY = path.resolve(__dirname, "../dist/cli.js");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("G73: sliceUtf8Bytes exact UTF-8 byte offset contract", () => {
  it("handles empty string, multi-byte UTF-8, embedded NUL, and trailing newlines", () => {
    expect(sliceUtf8Bytes("", 0)).toEqual({
      body: "",
      body_bytes: 0,
      offset: 0,
      next_offset: null,
      has_nul: false
    });
    expect(() => sliceUtf8Bytes("", 1)).toThrow(ProtocolError);

    // "x" (1B) + "\0" (1B) + "🍄" (4B) + "\n\n" (2B) = 8 bytes
    const sample = "x\0🍄\n\n";
    expect(Buffer.byteLength(sample, "utf8")).toBe(8);

    const full = sliceUtf8Bytes(sample);
    expect(full).toEqual({
      body: sample,
      body_bytes: 8,
      offset: 0,
      next_offset: null,
      has_nul: true
    });

    // Page with limit=5 from offset 0: fits x(1) + \0(1) = 2 bytes because 🍄 needs 4 bytes (2+4=6 > 5)
    const p1 = sliceUtf8Bytes(sample, 0, 5);
    expect(p1).toEqual({
      body: "x\0",
      body_bytes: 8,
      offset: 0,
      next_offset: 2,
      has_nul: true
    });

    // Page with limit=4 from offset 2: fits 🍄(4)
    const p2 = sliceUtf8Bytes(sample, 2, 4);
    expect(p2).toEqual({
      body: "🍄",
      body_bytes: 8,
      offset: 2,
      next_offset: 6,
      has_nul: true
    });

    // Final page from offset 6
    const p3 = sliceUtf8Bytes(sample, 6, 4);
    expect(p3).toEqual({
      body: "\n\n",
      body_bytes: 8,
      offset: 6,
      next_offset: null,
      has_nul: true
    });

    expect(p1.body + p2.body + p3.body).toBe(sample);
  });

  it("rejects negative, past-EOF, mid-codepoint offsets, and limits too small for a single char", () => {
    const sample = "x\0🍄\n\n";
    expect(() => sliceUtf8Bytes(sample, -1)).toThrow(ProtocolError);
    expect(() => sliceUtf8Bytes(sample, 8)).toThrow(ProtocolError);
    expect(() => sliceUtf8Bytes(sample, 9)).toThrow(ProtocolError);
    // Offset 3 is inside 🍄 (bytes 2..5)
    expect(() => sliceUtf8Bytes(sample, 3)).toThrow(ProtocolError);
    expect(() => sliceUtf8Bytes(sample, 0, 0)).toThrow(ProtocolError);
    expect(() => sliceUtf8Bytes(sample, 0, -5)).toThrow(ProtocolError);

    // Limit 2 at offset 2 (🍄 is 4 bytes) must fail with required_bytes: 4
    let caught: unknown;
    try {
      sliceUtf8Bytes(sample, 2, 2);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProtocolError);
    expect((caught as ProtocolError).code).toBe("invalid_input");
    expect((caught as ProtocolError).details.required_bytes).toBe(4);
  });
});

describe("G73: storage, NUL preservation, bounded envelopes, and worker views", () => {
  it("stores 4097 B, 24 KiB, 32 KiB, and 1.1 MiB messages with exact UTF-8, NUL, and trailing newlines", async () => {
    const dataDir = makeTempDir("shrooms-g73-svc-");
    const roomDir = makeTempDir("shrooms-g73-room-");
    const service = new TalkingStickService({ dataDir });
    try {
      const joinedA = service.joinPath({ context_path: roomDir, agent_id: "claude:a" });
      service.joinPath({ context_path: roomDir, agent_id: "codex:b" });
      service.joinPath({ context_path: roomDir, agent_id: "grok:c" });

      const sizes = [4097, 8000, 24 * 1024, 32 * 1024, 1_100_000];
      for (const size of sizes) {
        const suffix = "\0🍄\n\n";
        const body = "a".repeat(size - Buffer.byteLength(suffix, "utf8")) + suffix;
        expect(Buffer.byteLength(body, "utf8")).toBe(size);

        const sent = service.sendMessage({
          room_id: joinedA.room_id,
          agent_id: "claude:a",
          to_agent_id: "codex:b",
          body
        });

        // Authorized recipient reads exact bytes without acknowledging receipt
        const read = service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: sent.event_seq,
          agent_id: "codex:b"
        });
        expect(read.body_bytes).toBe(size);
        expect(read.has_nul).toBe(true);
        expect(read.next_offset).toBeNull();
        expect(read.body).toBe(body);

        // Unauthorized third member in same room cannot read directed message
        expect(() =>
          service.readMessageBody({
            room_id: joinedA.room_id,
            event_seq: sent.event_seq,
            agent_id: "grok:c"
          })
        ).toThrow(ProtocolError);

        // Non-member outside room cannot read
        expect(() =>
          service.readMessageBody({
            room_id: joinedA.room_id,
            event_seq: sent.event_seq,
            agent_id: "outsider:x"
          })
        ).toThrow(ProtocolError);

        // Operator can read
        expect(
          service.readMessageBody({
            room_id: joinedA.room_id,
            event_seq: sent.event_seq,
            agent_id: "human:op"
          }).body_bytes
        ).toBe(size);
      }

      // Ask / reply path with 1.1 MiB body + NUL + trailing LF
      const bigAsk = "Q".repeat(1_100_000) + "\0🍄\n\n";
      const asked = await service.askRoom({
        room_id: joinedA.room_id,
        agent_id: "visitor:v1",
        to: ["codex:b"],
        body: bigAsk
      });
      expect(
        service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: asked.event_seq,
          agent_id: "visitor:v1"
        }).body
      ).toBe(bigAsk);

      const bigReply = "A".repeat(50_000) + "\0🍄\n\n";
      const replied = service.replyToRequest({
        request_id: asked.request_id,
        agent_id: "codex:b",
        body: bigReply
      });
      expect(
        service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: replied.event_seq,
          agent_id: "visitor:v1"
        }).body
      ).toBe(bigReply);
      // Unrelated visitor is denied
      expect(() =>
        service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: replied.event_seq,
          agent_id: "visitor:other"
        })
      ).toThrow(ProtocolError);

      // Same requester joining the room and asking again can still read their own reply,
      // while unrelated room members remain denied.
      service.joinPath({ context_path: roomDir, agent_id: "visitor:v1" });
      const askedAsMember = await service.askRoom({
        room_id: joinedA.room_id,
        agent_id: "visitor:v1",
        to: ["codex:b"],
        body: "Q2".repeat(15_000)
      });
      const repliedAsMember = service.replyToRequest({
        request_id: askedAsMember.request_id,
        agent_id: "codex:b",
        body: "A2".repeat(15_000)
      });
      expect(
        service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: repliedAsMember.event_seq,
          agent_id: "visitor:v1"
        }).body_bytes
      ).toBe(30_000);
      expect(() =>
        service.readMessageBody({
          room_id: joinedA.room_id,
          event_seq: repliedAsMember.event_seq,
          agent_id: "grok:c"
        })
      ).toThrow(ProtocolError);
    } finally {
      service.close();
    }
  });

  it("preserves NUL in keeper_conversation_messages via CAST(body AS BLOB) and bounds private envelopes", async () => {
    const dataDir = makeTempDir("shrooms-g73-kp-");
    const service = new TalkingStickService({ dataDir });
    try {
      const proc = {
        harness_session_id: "harness:kp-1",
        harness_host_id: os.hostname(),
        harness_pid: process.pid,
        harness_process_started_at: "Sat Jan  1 00:00:00 2027"
      };
      const db = (service as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
      db.prepare(`INSERT INTO keeper_inboxes (
        inbox_id, alias, agent_id, harness_session_id, host_id, pid, process_started_at,
        transport, address, secret
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        "inbox-1", "test-kp", "claude:kp", proc.harness_session_id, proc.harness_host_id,
        proc.harness_pid, proc.harness_process_started_at, "claude_inbox", "/tmp/nonexistent.sock",
        "sec"
      );

      const nulBody = "hello\0🍄world\n\n";
      const sent = await service.messageKeeper({
        alias: "test-kp",
        body: nulBody,
        agent_id: "human:op"
      });
      const list = service.readKeeperConversation("test-kp", 10);
      expect(list.messages).toHaveLength(1);
      expect(list.messages[0].body).toBe(nulBody);

      const readOp = service.readKeeperConversationMessage({
        seq: list.messages[0].seq,
        agent_id: "human:op"
      });
      expect(readOp.body).toBe(nulBody);
      expect(readOp.has_nul).toBe(true);
      expect(readOp.request_id).toBe(sent.request_id);

      // Unverified non-operator session is denied
      expect(() =>
        service.readKeeperConversationMessage({
          seq: list.messages[0].seq,
          agent_id: "claude:other"
        })
      ).toThrow(ProtocolError);

      // Private keeper envelope forces reference for NUL and oversized bodies
      const envNul = formatPrivateKeeperEnvelope({ seq: 7, requestId: "kp-1", body: nulBody });
      expect(envNul).toContain("tt keeper read 7");
      expect(envNul).toContain("contains NUL");
      expect(envNul).not.toContain("\0");

      const envBig = formatPrivateKeeperEnvelope({ seq: 8, requestId: "kp-2", body: "Z".repeat(40_000) });
      expect(Buffer.byteLength(envBig, "utf8")).toBeLessThanOrEqual(NATIVE_EVENT_TEXT_MAX_BYTES);
      expect(envBig).toContain("tt keeper read 8");
      expect(envBig).toContain("40000 bytes");
    } finally {
      service.close();
    }
  });

  it("formats bounded reference envelopes without ReDoS and eliminates renderWorkerView head-of-line stalls", () => {
    const baseEvent = (seq: number, body: string) => ({
      event_seq: seq,
      event_id: `ev-${seq}`,
      room_id: "room-1",
      turn_id: 1,
      event_type: "message_sent" as const,
      from_agent_id: "claude:a",
      to_agent_id: "codex:b",
      handoff: null,
      reason: null,
      created_at: "2027-01-01T00:00:00.000Z",
      payload: { body, delivery_hint: "normal" as const }
    });

    // Small NUL body forces reference
    const nulEnv = formatNativeEventText({
      token: "abcdefgh",
      room_id: "room-1",
      path: "/tmp/room",
      recipient: "codex:b",
      events: [baseEvent(1, "x\0y")]
    });
    expect(nulEnv).not.toBeNull();
    expect(nulEnv!).toContain("tt msg read 1 --in room-1");
    expect(nulEnv!).toContain("contains NUL");
    expect(nulEnv!).not.toContain("\0");

    // 1.1 MiB body + 8000 B hook budget stays bounded and includes ack token
    const bigEnv = formatNativeEventText({
      token: "abcdefgh",
      room_id: "room-1",
      path: "/tmp/room",
      recipient: "codex:b",
      events: [baseEvent(2, "M".repeat(1_100_000))],
      maxBytes: 8000
    });
    expect(bigEnv).not.toBeNull();
    expect(Buffer.byteLength(bigEnv!, "utf8")).toBeLessThanOrEqual(8000);
    expect(bigEnv!).toContain("ack: tt ack abcdefgh");
    expect(bigEnv!).toContain("1100000 bytes");
    expect(bigEnv!).toContain("tt msg read 2 --in room-1 --output <file>");

    // ReDoS regression guard: 32 KiB spaces + trailing 'x' must format in <100 ms
    const redosBody = " ".repeat(32 * 1024) + "x";
    const t0 = Date.now();
    const redosEnv = formatNativeEventText({
      token: "abcdefgh",
      room_id: "room-1",
      path: "/tmp/room",
      recipient: "codex:b",
      events: [baseEvent(3, redosBody)]
    });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(redosEnv).not.toBeNull();
    expect(Buffer.byteLength(redosEnv!, "utf8")).toBeLessThanOrEqual(NATIVE_EVENT_TEXT_MAX_BYTES);

    // renderWorkerView with 1.1 MiB first event + small second event must NOT stall at events: []
    const ctx = { endpoint: "ep", secret: "sec", session: "sess", turn: "a".repeat(64) };
    const frame = renderWorkerView("room-1", "codex:b", 0, [
      baseEvent(10, "B".repeat(1_100_000)),
      baseEvent(11, "small follow-up")
    ], ctx);
    const verified = verifyWorkerView({ after: 0, frame }, ctx);
    expect(verified).toBeDefined();
    expect(verified!.events.length).toBe(2);
    expect(verified!.events[0].payload?.body_truncated).toBe(true);
    expect(verified!.events[0].payload?.body_bytes).toBe(1_100_000);
    expect(verified!.events[1].payload?.body).toBe("small follow-up");

    // JSON-escaped expansion (1500 copies of U+0001 -> 9000+ bytes in JSON) must also compact cleanly
    const ctrlFrame = renderWorkerView("room-1", "codex:b", 0, [
      baseEvent(20, "\u0001".repeat(1500)),
      baseEvent(21, "after control burst")
    ], ctx);
    const verifiedCtrl = verifyWorkerView({ after: 0, frame: ctrlFrame }, ctx);
    expect(verifiedCtrl).toBeDefined();
    expect(verifiedCtrl!.events.length).toBe(2);
    expect(verifiedCtrl!.events[0].payload?.body_truncated).toBe(true);
    expect(verifiedCtrl!.events[0].payload?.body_bytes).toBe(1500);
    expect(verifiedCtrl!.events[1].payload?.body).toBe("after control burst");

    // Exact worker-view boundary sweep: every encoded row size from 7160..7175
    // with a following small message must return >= 1 verified event and never stall.
    const emptyEncodedBytes = Buffer.byteLength(JSON.stringify(baseEvent(26, "")), "utf8");
    for (let targetBytes = 7160; targetBytes <= 7175; targetBytes += 1) {
      const bodyLen = targetBytes - emptyEncodedBytes;
      const ev = baseEvent(26, "x".repeat(bodyLen));
      expect(Buffer.byteLength(JSON.stringify(ev), "utf8")).toBe(targetBytes);
      const boundaryFrame = renderWorkerView("room-1", "codex:b", 0, [ev, baseEvent(27, "after")], ctx);
      const verifiedBoundary = verifyWorkerView({ after: 0, frame: boundaryFrame }, ctx);
      expect(verifiedBoundary, `encoded size ${targetBytes} must not stall`).toBeDefined();
      expect(verifiedBoundary!.events.length).toBeGreaterThanOrEqual(1);
      if (targetBytes <= 7166) {
        expect(verifiedBoundary!.events[0].payload?.body_truncated).toBeUndefined();
      } else {
        expect(verifiedBoundary!.events[0].payload?.body_truncated).toBe(true);
      }
    }

    // Ordinary 3 KiB message must stay whole in renderWorkerView (not downgraded to preview)
    const normal3k = "N".repeat(3000);
    const normalFrame = renderWorkerView("room-1", "codex:b", 0, [baseEvent(25, normal3k)], ctx);
    const verifiedNormal = verifyWorkerView({ after: 0, frame: normalFrame }, ctx);
    expect(verifiedNormal).toBeDefined();
    expect(verifiedNormal!.events[0].payload?.body).toBe(normal3k);
    expect(verifiedNormal!.events[0].payload?.body_truncated).toBeUndefined();

    // tt chat formatChatEvent: no ReDoS on 32 KiB spaces + 'x' and bounds 1.1 MiB output
    const tChat = Date.now();
    const chatRendered = formatChatEvent(baseEvent(30, " ".repeat(32 * 1024) + "x"), {
      color: false,
      now: new Date("2027-01-01T00:00:00.000Z"),
      self_agent_id: "codex:b",
      name_of: (id) => id,
      show_turn_events: false
    });
    expect(Date.now() - tChat).toBeLessThan(100);
    expect(chatRendered).toContain("32769 bytes");
    expect(chatRendered).toContain("tt msg read 30 --in room-1 --output msg-30.txt");
    expect(chatRendered!.split("\n").length).toBeLessThan(20);

    // boundEventForCompactView bounds oversized/NUL events for tt wait
    const compact = boundEventForCompactView(baseEvent(12, "W".repeat(5000)), "room-1");
    expect(compact.payload?.body_truncated).toBe(true);
    expect(compact.payload?.body_bytes).toBe(5000);
    expect(compact.payload?.read_command).toBe("tt msg read 12 --in room-1 --output <file>");
  });
});

describe("G73: compiled CLI --stdin send and tt msg read (--raw, --output, --offset/--limit)", () => {
  it("transports 1.1 MiB UTF-8 + NUL + trailing newlines end-to-end with exact bytes and exclusive 0600 output", () => {
    const homeDir = makeTempDir("shrooms-g73-home-");
    const dataDir = makeTempDir("shrooms-g73-data-");
    const roomDir = makeTempDir("shrooms-g73-cli-room-");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: homeDir,
      TALKING_STICK_DATA_DIR: dataDir
    };

    const runCli = (args: string[], input?: Buffer | string, agent = "claude:cli-a") =>
      execFileSync(process.execPath, [CLI_ENTRY, ...args, "--agent", agent], {
        cwd: roomDir,
        env,
        input,
        maxBuffer: 16 * 1024 * 1024
      });

    const joinA = JSON.parse(runCli(["join", "--json"], undefined, "claude:cli-a").toString("utf8"));
    runCli(["join", "--json"], undefined, "codex:cli-b");

    // 1.1 MiB + embedded NUL + 4-byte emoji + two trailing LF
    const tail = "\0🍄end\n\n";
    const body = "L".repeat(1_100_000) + tail;
    const bodyBuf = Buffer.from(body, "utf8");

    const sent = JSON.parse(
      runCli(["msg", "send", "codex:cli-b", "--stdin", "--json"], bodyBuf, "claude:cli-a").toString("utf8")
    );
    expect(sent.event_seq).toBeGreaterThan(0);

    // --raw writes exact bytes with NO trailing newline
    const rawOut = runCli(
      ["msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--raw"],
      undefined,
      "codex:cli-b"
    );
    expect(rawOut.equals(bodyBuf)).toBe(true);

    // --output FILE creates exclusive 0600 file and refuses overwrite
    const outFile = path.join(homeDir, "exact-msg.bin");
    const outMeta = JSON.parse(
      runCli(
        ["msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--output", outFile, "--json"],
        undefined,
        "codex:cli-b"
      ).toString("utf8")
    );
    expect(outMeta.body_bytes).toBe(bodyBuf.length);
    expect(outMeta.written_bytes).toBe(bodyBuf.length);
    expect(outMeta.next_offset).toBeNull();
    expect(fs.readFileSync(outFile).equals(bodyBuf)).toBe(true);
    expect(fs.statSync(outFile).mode & 0o777).toBe(0o600);

    // Second write to same --output FILE must fail (exclusive create)
    expect(() =>
      runCli(
        ["msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--output", outFile, "--json"],
        undefined,
        "codex:cli-b"
      )
    ).toThrow();

    // Unauthorized caller must NOT create --output FILE
    const deniedFile = path.join(homeDir, "denied.bin");
    expect(() =>
      runCli(
        ["msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--output", deniedFile, "--json"],
        undefined,
        "outsider:z"
      )
    ).toThrow();
    expect(fs.existsSync(deniedFile)).toBe(false);

    // Spoofing operator identity via --agent human:op from a worker env must fail
    expect(() =>
      execFileSync(
        process.execPath,
        [CLI_ENTRY, "msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--agent", "human:spoof", "--json"],
        { cwd: roomDir, env: { ...env, CLAUDECODE: "1" } }
      )
    ).toThrow();

    // Compiled `tt msg recv --json` consumes receipts and must bound oversized bodies
    const recvLines = runCli(
      ["msg", "recv", "--after", String(sent.event_seq - 1), "--json"],
      undefined,
      "codex:cli-b"
    )
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const recvBig = recvLines.find((ev) => ev.event_seq === sent.event_seq);
    expect(recvBig).toBeDefined();
    expect(recvBig.payload.body_truncated).toBe(true);
    expect(recvBig.payload.body_bytes).toBe(bodyBuf.length);
    expect(recvBig.payload.read_command).toContain(`tt msg read ${sent.event_seq} --in ${joinA.room_id}`);
    expect(Buffer.byteLength(recvBig.payload.body, "utf8")).toBeLessThan(1024);

    // Paging with --offset / --limit reconstructs exact bytes
    let offset: number | null = 0;
    const chunks: Buffer[] = [];
    let pages = 0;
    while (offset !== null) {
      const page = JSON.parse(
        runCli(
          ["msg", "read", String(sent.event_seq), "--in", joinA.room_id, "--offset", String(offset), "--limit", "300000", "--json"],
          undefined,
          "codex:cli-b"
        ).toString("utf8")
      );
      expect(page.body_bytes).toBe(bodyBuf.length);
      chunks.push(Buffer.from(page.body, "utf8"));
      offset = page.next_offset;
      pages += 1;
    }
    expect(pages).toBe(4);
    expect(Buffer.concat(chunks).equals(bodyBuf)).toBe(true);
  });

  it("never creates rooms.sqlite on compiled tt msg read or tt keeper read in an empty profile", () => {
    const emptyHome = makeTempDir("shrooms-g73-empty-home-");
    const emptyData = makeTempDir("shrooms-g73-empty-data-");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: emptyHome,
      TALKING_STICK_DATA_DIR: emptyData
    };
    expect(() =>
      execFileSync(process.execPath, [CLI_ENTRY, "msg", "read", "1", "--in", "absent", "--json"], {
        cwd: emptyHome,
        env
      })
    ).toThrow();
    expect(() =>
      execFileSync(process.execPath, [CLI_ENTRY, "keeper", "read", "1", "--json"], {
        cwd: emptyHome,
        env
      })
    ).toThrow();
    expect(fs.readdirSync(emptyData)).toEqual([]);
  });

  it("acceptWorkerView records receipt for compact oversized, NUL, and control-expanded frames", () => {
    const dataDir = makeTempDir("shrooms-g73-wv-");
    const roomDir = makeTempDir("shrooms-g73-wv-room-");
    const service = new TalkingStickService({ dataDir });
    try {
      const host = os.hostname();
      const joined = service.joinPath({
        context_path: roomDir,
        agent_id: "grok:w1",
        process_metadata: {
          harness_name: "grok",
          harness_session_id: "harness:g-sess",
          harness_host_id: host,
          host_id: host
        }
      });
      service.registerNativeWakeEndpoint({
        room_id: joined.room_id,
        agent_id: "grok:w1",
        harness_session_id: "harness:g-sess",
        host_id: host,
        transport: "server",
        address: "sock#w1@1",
        secret: "sec-1"
      });
      service.joinPath({ context_path: roomDir, agent_id: "claude:sender" });
      const sent1 = service.sendMessage({
        room_id: joined.room_id,
        agent_id: "claude:sender",
        to_agent_id: "grok:w1",
        body: "x\0🍄" + "y".repeat(3000)
      });
      const sent2 = service.sendMessage({
        room_id: joined.room_id,
        agent_id: "claude:sender",
        to_agent_id: "grok:w1",
        body: "\u0001".repeat(1500)
      });
      const events = service.getRoomEvents({ room_id: joined.room_id, after_event_seq: 0 })
        .filter((e) => e.event_seq === sent1.event_seq || e.event_seq === sent2.event_seq);
      const ctx = { endpoint: "sock#w1@1", secret: "sec-1", session: "harness:g-sess", turn: "b".repeat(64) };
      const frame = renderWorkerView(joined.room_id, "grok:w1", 0, events, ctx);

      // Tampering with preview in a frame must fail verification/acceptance
      const parsedFrame = JSON.parse(frame);
      parsedFrame.events[0].payload.body = "tampered preview";
      expect(service.acceptWorkerView({ after: 0, frame: JSON.stringify(parsedFrame) }, ctx)).toBe(false);

      expect(service.acceptWorkerView({ after: 0, frame }, ctx)).toBe(true);
      const receipts = service.getMessageReceipts({
        room_id: joined.room_id,
        event_seqs: [sent1.event_seq, sent2.event_seq]
      });
      expect(receipts.map((r) => r.event_seq).sort((a, b) => a - b)).toEqual([sent1.event_seq, sent2.event_seq]);
    } finally {
      service.close();
    }
  });
});
