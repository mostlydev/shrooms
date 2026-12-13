import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { readCodexTurnBaseline, startQueuedCodexThread } from "../src/codex-queue-start.js";

const threadId = "01a0e1e6-eaba-7db2-aafc-832187d822a0";
const queuedId = "01a0e353-509b-7932-9915-b082b8169a4c";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function mockRpcServer(
  handler: (method: string, params: Record<string, unknown>, callCount: number) => { result?: Record<string, unknown>; error?: { code: number; message: string } }
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-queue-start-"));
  const socket = path.join(dir, "control.sock");
  const httpServer = http.createServer();
  const wsServer = new WebSocketServer({ server: httpServer });
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  wsServer.on("connection", (client) => client.on("message", (raw) => {
    const request = JSON.parse(raw.toString()) as {
      id?: number; method: string; params: Record<string, unknown>;
    };
    requests.push({ method: request.method, params: request.params });
    if (request.id === undefined) return;
    if (request.method === "initialize") {
      client.send(JSON.stringify({ id: request.id, result: {} }));
      return;
    }
    const response = handler(request.method, request.params, requests.length);
    client.send(JSON.stringify({ id: request.id, ...response }));
  }));
  await new Promise<void>((resolve) => httpServer.listen(socket, resolve));
  cleanup.push(async () => {
    for (const client of wsServer.clients) client.terminate();
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { socket, requests };
}

async function serverFor(threadStatus: "idle" | "active" | "notLoaded", turnStatus: "completed" | "inProgress") {
  return mockRpcServer((method) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: threadStatus } } } };
    if (method === "thread/turns/list") return { result: { data: [{ id: "old-turn", status: turnStatus }], nextCursor: null } };
    if (method === "thread/queue/list") return { result: { data: [{ id: queuedId }] } };
    if (method === "thread/queue/start") return { result: { turn: { id: "new-turn" } } };
    return { result: {} };
  });
}

test("starts an existing queued submission on an idle loaded Codex thread and returns its turnId", async () => {
  const { socket, requests } = await serverFor("idle", "completed");
  expect(await startQueuedCodexThread(threadId, queuedId, socket)).toEqual({
    started: true,
    turnId: "new-turn",
    mode: "queue_start"
  });
  expect(requests.map((request) => request.method)).toEqual([
    "initialize", "initialized", "thread/read", "thread/turns/list", "thread/queue/list", "thread/queue/start"
  ]);
  expect(requests.at(-1)?.params).toEqual({ threadId, queuedSubmissionId: queuedId });
  expect(JSON.stringify(requests)).not.toContain("turn/start");
});

test("does not start a queued submission on an active or unloaded thread", async () => {
  const active = await serverFor("active", "inProgress");
  expect(await startQueuedCodexThread(threadId, queuedId, active.socket)).toEqual({ started: false });
  expect(active.requests.some((request) => request.method === "thread/queue/start")).toBe(false);
  const unloaded = await serverFor("notLoaded", "completed");
  expect(await startQueuedCodexThread(threadId, queuedId, unloaded.socket)).toEqual({ started: false });
  expect(unloaded.requests.some((request) => request.method === "thread/queue/start")).toBe(false);
});

test("a loaded thread with no in-progress turn can start its existing queue even without a baseline", async () => {
  const { socket, requests } = await serverFor("active", "completed");
  expect(await startQueuedCodexThread(threadId, queuedId, socket, 1_500, {
    token: "tok1",
    expectedText: "ack: tt ack tok1",
    baseline: null
  })).toEqual({ started: true, turnId: "new-turn", mode: "queue_start" });
  expect(requests.at(-1)?.method).toBe("thread/queue/start");
});

test("an unavailable Codex control socket leaves the queue alone and returns null baseline", async () => {
  expect(await readCodexTurnBaseline(threadId, "/tmp/no-such-tt-codex-control.sock", 200)).toBeNull();
  expect(await startQueuedCodexThread(threadId, queuedId, "/tmp/no-such-tt-codex-control.sock", 500)).toEqual({ started: false });
});

test("auto-drain correlation confirms exact unique turn after watermark or known empty history", async () => {
  const token = "tok-auto-1";
  const expectedText = `[talking-stick] ack: tt ack ${token}\n#42 human:op → you\n  ping`;
  const autoDrained = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "active" } } } };
    if (method === "thread/queue/list") return { result: { data: [] } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
      return { result: { data: [{ id: "turn-new", status: "inProgress" }], nextCursor: null } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      return {
        result: {
          data: [
            {
              id: "turn-new",
              status: "inProgress",
              itemsView: "full",
              items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: expectedText }] }]
            },
            { id: "turn-prev", status: "completed", itemsView: "full", items: [] }
          ],
          nextCursor: null
        }
      };
    }
    return { result: {} };
  });

  // Valid watermark confirms exact auto-drained turn without calling thread/queue/start.
  expect(await startQueuedCodexThread(threadId, queuedId, autoDrained.socket, 1_500, {
    token,
    expectedText,
    baseline: { kind: "turn", latestTurnId: "turn-prev" }
  })).toEqual({ started: true, turnId: "turn-new", mode: "auto_drain" });
  expect(autoDrained.requests.some((r) => r.method === "thread/queue/start")).toBe(false);

  // Null baseline NEVER infers confirmation, even when the inProgress turn carries the exact text!
  expect(await startQueuedCodexThread(threadId, queuedId, autoDrained.socket, 1_500, {
    token,
    expectedText,
    baseline: null
  })).toEqual({ started: false });

  // Known empty baseline confirms when nextCursor is null.
  const emptyBaseline = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/queue/list") return { result: { data: [] } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
      return { result: { data: [{ id: "turn-first", status: "inProgress" }], nextCursor: null } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      return {
        result: {
          data: [{
            id: "turn-first",
            status: "inProgress",
            itemsView: "full",
            items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: expectedText }] }]
          }],
          nextCursor: null
        }
      };
    }
    return { result: {} };
  });
  expect(await startQueuedCodexThread(threadId, queuedId, emptyBaseline.socket, 1_500, {
    token,
    expectedText,
    baseline: { kind: "empty" }
  })).toEqual({ started: true, turnId: "turn-first", mode: "auto_drain" });

  // #51130 positive side: one unique exact match alongside a complete unrelated new turn with a distinct ID confirms.
  const alongsideComplete = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "active" } } } };
    if (method === "thread/queue/list") return { result: { data: [] } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
      return { result: { data: [{ id: "turn-unrelated-2", status: "inProgress" }], nextCursor: null } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      return {
        result: {
          data: [
            {
              id: "turn-unrelated-2",
              status: "inProgress",
              itemsView: "full",
              items: [{ type: "userMessage", id: "u2", content: [{ type: "text", text: "unrelated prompt" }] }]
            },
            {
              id: "turn-match-1",
              status: "completed",
              itemsView: "full",
              items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: expectedText }] }]
            },
            { id: "turn-prev", status: "completed", itemsView: "full", items: [] }
          ],
          nextCursor: null
        }
      };
    }
    return { result: {} };
  });
  expect(await startQueuedCodexThread(threadId, queuedId, alongsideComplete.socket, 1_500, {
    token,
    expectedText,
    baseline: { kind: "turn", latestTurnId: "turn-prev" }
  })).toEqual({ started: true, turnId: "turn-match-1", mode: "auto_drain" });
});

test("auto-drain correlation rejects unrelated, wrapped, multi-item, duplicate, non-contiguous, old, or queued-behind turns", async () => {
  const token = "tok-strict-1";
  const expectedText = `[talking-stick] ack: tt ack ${token}\n#77 human:op → you\n  check`;
  const cases: Array<{ name: string; data: unknown[]; nextCursor?: string | null; baseline: { kind: "empty" } | { kind: "turn"; latestTurnId: string } }> = [
    {
      name: "trailing newline normalization",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: `${expectedText}\n` }] }] },
        { id: "t0", status: "completed", itemsView: "full", items: [] }
      ]
    },
    {
      name: "multi-item userMessage content",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }, { type: "text", text: "extra" }] }] },
        { id: "t0", status: "completed", itemsView: "full", items: [] }
      ]
    },
    {
      name: "unrelated turn quoting text",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: `Prefix: ${expectedText}` }] }] },
        { id: "t0", status: "completed", itemsView: "full", items: [] }
      ]
    },
    {
      name: "duplicate matching turns",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t2", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "t1", status: "completed", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "t0", status: "completed", itemsView: "full", items: [] }
      ]
    },
    {
      name: "non-contiguous history missing watermark",
      baseline: { kind: "turn", latestTurnId: "t-missing" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] }
      ]
    },
    {
      name: "empty baseline with truncated nextCursor",
      baseline: { kind: "empty" },
      nextCursor: "cursor-more",
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] }
      ]
    },
    {
      name: "old identical turn at watermark",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t0", status: "completed", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] }
      ]
    },
    {
      name: "partial summary itemsView",
      baseline: { kind: "turn", latestTurnId: "t0" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "summary", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "t0", status: "completed", itemsView: "summary", items: [] }
      ]
    },
    {
      name: "exact full match alongside another incomplete notLoaded new turn",
      baseline: { kind: "empty" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "other", status: "completed", itemsView: "notLoaded" }
      ]
    },
    {
      name: "exact full match alongside full neighbor missing userMessage content",
      baseline: { kind: "empty" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "other", status: "completed", itemsView: "full", items: [{ type: "userMessage" }] }
      ]
    },
    {
      name: "exact full match alongside full neighbor with malformed text part",
      baseline: { kind: "empty" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "other", status: "completed", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text" }] }] }
      ]
    },
    {
      name: "repeated same turn id in page",
      baseline: { kind: "empty" },
      data: [
        { id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
        { id: "t1", status: "inProgress", itemsView: "full", items: [] }
      ]
    }
  ];

  for (const tc of cases) {
    const srv = await mockRpcServer((method, params) => {
      if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "active" } } } };
      if (method === "thread/queue/list") return { result: { data: [] } };
      if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
        return { result: { data: [{ id: "t1", status: "inProgress" }], nextCursor: null } };
      }
      if (method === "thread/turns/list" && params.itemsView === "full") {
        return { result: { data: tc.data, nextCursor: tc.nextCursor ?? null } };
      }
      return { result: {} };
    });
    expect(
      await startQueuedCodexThread(threadId, queuedId, srv.socket, 300, { token, expectedText, baseline: tc.baseline }),
      tc.name
    ).toEqual({ started: false });
  }

  // Malformed thread/queue/list entry [{}] must NOT be treated as "absent from queue".
  const malformedQueue = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
      return { result: { data: [{ id: "t1", status: "inProgress" }], nextCursor: null } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      return {
        result: {
          data: [{ id: "t1", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] }],
          nextCursor: null
        }
      };
    }
    if (method === "thread/queue/list") return { result: { data: [{}] } };
    return { result: {} };
  });
  expect(await startQueuedCodexThread(threadId, queuedId, malformedQueue.socket, 500, {
    token,
    expectedText,
    baseline: { kind: "empty" }
  })).toEqual({ started: false });

  // Null JSON RPC frames must fail closed cleanly without throwing in baseline or queue start.
  const nullFrameDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-null-frame-"));
  const nullSock = path.join(nullFrameDir, "control.sock");
  const nullHttp = http.createServer();
  const nullWss = new WebSocketServer({ server: nullHttp });
  nullWss.on("connection", (ws) => {
    ws.on("message", () => { ws.send("null"); });
  });
  await new Promise<void>((resolve) => nullHttp.listen(nullSock, resolve));
  cleanup.push(async () => {
    await new Promise<void>((resolve) => nullWss.close(() => nullHttp.close(() => resolve())));
    fs.rmSync(nullFrameDir, { recursive: true, force: true });
  });
  expect(await readCodexTurnBaseline(threadId, nullSock, 300)).toBeNull();
  expect(await startQueuedCodexThread(threadId, queuedId, nullSock, 300, {
    token,
    expectedText,
    baseline: { kind: "empty" }
  })).toEqual({ started: false });

  // Submission sitting behind another head in the queue must never start the unrelated head.
  const behind = await mockRpcServer((method) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list") return { result: { data: [{ id: "t0", status: "completed" }], nextCursor: null } };
    if (method === "thread/queue/list") return { result: { data: [{ id: "other-head" }, { id: queuedId }] } };
    return { result: {} };
  });
  expect(await startQueuedCodexThread(threadId, queuedId, behind.socket, 500, {
    token,
    expectedText,
    baseline: { kind: "turn", latestTurnId: "t0" }
  })).toEqual({ started: false });
  expect(behind.requests.some((r) => r.method === "thread/queue/start")).toBe(false);
});

test("reconciles thread/queue/start race via post-list + bounded re-poll, and fails closed on old app-server without thread/turns/list", async () => {
  const token = "tok-race-1";
  const expectedText = `[talking-stick] ack: tt ack ${token}\n#88 human:op → you\n  race`;
  let queueLists = 0;
  let fullLists = 0;
  const raced = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
      return { result: { data: [{ id: "t0", status: "completed" }], nextCursor: null } };
    }
    if (method === "thread/queue/list") {
      queueLists += 1;
      // First list sees our item at head; by second list (after start error) live TUI auto-drained it.
      return { result: { data: queueLists === 1 ? [{ id: queuedId }] : [] } };
    }
    if (method === "thread/queue/start") {
      return { error: { code: -32600, message: "queued submission already consumed" } };
    }
    if (method === "thread/turns/list" && params.itemsView === "full") {
      fullLists += 1;
      if (fullLists === 1) {
        return { result: { data: [{ id: "t0", status: "completed", itemsView: "full", items: [] }], nextCursor: null } };
      }
      return {
        result: {
          data: [
            { id: "t-raced", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }] },
            { id: "t0", status: "completed", itemsView: "full", items: [] }
          ],
          nextCursor: null
        }
      };
    }
    return { result: {} };
  });

  expect(await startQueuedCodexThread(threadId, queuedId, raced.socket, 1_500, {
    token,
    expectedText,
    baseline: { kind: "turn", latestTurnId: "t0" }
  })).toEqual({ started: true, turnId: "t-raced", mode: "auto_drain" });
  expect(raced.requests.filter((r) => r.method === "thread/queue/start")).toHaveLength(1);

  // Old app-server missing thread/turns/list fails closed cleanly as unconfirmed (no throw).
  const legacy = await mockRpcServer((method) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list") return { error: { code: -32601, message: "Method not found" } };
    return { result: {} };
  });
  expect(await readCodexTurnBaseline(threadId, legacy.socket, 300)).toBeNull();
  expect(await startQueuedCodexThread(threadId, queuedId, legacy.socket, 300, {
    token,
    expectedText,
    baseline: null
  })).toEqual({ started: false });
});

test("treats unmaterialized brand-new thread -32600 error as empty history for baseline, queue/start, and auto-drain", async () => {
  const unmaterializedError = {
    code: -32600,
    message: `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`
  };
  const token = "tok-fresh-1";
  const expectedText = `[talking-stick] ack: tt ack ${token}\n#99 human:op → you\n  first turn`;

  // 1. Baseline + explicit queue/start on a brand-new unmaterialized thread.
  const freshExplicit = await mockRpcServer((method) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list") return { error: unmaterializedError };
    if (method === "thread/queue/list") return { result: { data: [{ id: queuedId }] } };
    if (method === "thread/queue/start") return { result: { turn: { id: "turn-first-1" } } };
    return { result: {} };
  });
  const baseline = await readCodexTurnBaseline(threadId, freshExplicit.socket, 500);
  expect(baseline).toEqual({ kind: "empty" });
  expect(await startQueuedCodexThread(threadId, queuedId, freshExplicit.socket, 500, {
    token,
    expectedText,
    baseline
  })).toEqual({ started: true, turnId: "turn-first-1", mode: "queue_start" });

  // 2. Auto-drain on an unmaterialized thread where the first reconcile poll still sees -32600 before materialization.
  let fullPolls = 0;
  const freshAutoDrain = await mockRpcServer((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: threadId, status: { type: "idle" } } } };
    if (method === "thread/turns/list" && params.itemsView === "notLoaded") return { error: unmaterializedError };
    if (method === "thread/queue/list") return { result: { data: [] } };
    if (method === "thread/turns/list" && params.itemsView === "full") {
      fullPolls += 1;
      if (fullPolls === 1) return { error: unmaterializedError };
      return {
        result: {
          data: [{
            id: "turn-first-auto",
            status: "inProgress",
            itemsView: "full",
            items: [{ type: "userMessage", content: [{ type: "text", text: expectedText }] }]
          }],
          nextCursor: null
        }
      };
    }
    return { result: {} };
  });
  expect(await startQueuedCodexThread(threadId, queuedId, freshAutoDrain.socket, 1_500, {
    token,
    expectedText,
    baseline
  })).toEqual({ started: true, turnId: "turn-first-auto", mode: "auto_drain" });
  expect(fullPolls).toBe(2);
});
