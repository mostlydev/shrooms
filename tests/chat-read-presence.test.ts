import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { TalkingStickService } from "../src/service.js";
import { ChatInputController } from "../src/cli/chat-input.js";
import { ChatReadTracker } from "../src/cli/chat-read-tracker.js";
import { runChatSession } from "../src/cli/chat.js";

const tempDirs: string[] = [];
const services: TalkingStickService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setupService() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-chat-read-")));
  tempDirs.push(root);
  const service = new TalkingStickService({ dbPath: path.join(root, ".state", "rooms.sqlite") });
  services.push(service);
  return { root, service };
}

function observerIdentity(name = "op") {
  return deriveHumanCliIdentity({ agentId: `human:${name}`, displayName: name, sessionKind: "human_chat" });
}

async function until(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

describe("ChatReadTracker", () => {
  test("never marks visible messages read while idle, and reads after dwell when active and focused", () => {
    let now = 1_000;
    const tracker = new ChatReadTracker({ dwellMs: 1_500, presenceTimeoutMs: 10_000, now: () => now });

    expect(tracker.syncVisible([10])).toEqual([]);
    now += 5_000;
    expect(tracker.collectReady()).toEqual([]);
    // Scrolling off while idle stays unread.
    expect(tracker.syncVisible([])).toEqual([]);

    // Active operator sees message 11: stays unread before dwell, reads at dwell.
    expect(tracker.recordActivity()).toEqual([]);
    expect(tracker.syncVisible([11])).toEqual([]);
    now += 1_499;
    expect(tracker.collectReady()).toEqual([]);
    now += 1;
    expect(tracker.collectReady()).toEqual([11]);
    expect(tracker.collectReady()).toEqual([]);
  });

  test("acknowledges a message scrolling off after dwell during activity, but not a brief flash", () => {
    let now = 1_000;
    const tracker = new ChatReadTracker({ dwellMs: 1_500, presenceTimeoutMs: 10_000, now: () => now });

    tracker.recordActivity();
    expect(tracker.syncVisible([20, 21])).toEqual([]);
    now += 50;
    // Brief 50ms flash scrolls off before dwell: stays unread.
    expect(tracker.syncVisible([21])).toEqual([]);
    now += 1_500;
    // Message 21 stayed visible past dwell and now scrolls off: marked read.
    expect(tracker.syncVisible([])).toEqual([21]);
  });

  test("focus loss pauses dwell and preserves unread state until refocused while visible", () => {
    let now = 1_000;
    const tracker = new ChatReadTracker({ dwellMs: 1_500, presenceTimeoutMs: 20_000, now: () => now });

    tracker.recordActivity();
    tracker.syncVisible([30]);
    now += 500;
    // Focus lost before dwell completes: nothing acknowledged.
    expect(tracker.setFocused(false)).toEqual([]);
    now += 5_000;
    expect(tracker.syncVisible([30, 31])).toEqual([]);
    expect(tracker.collectReady()).toEqual([]);

    // Refocus while still within presence window and messages still visible: dwell restarts cleanly.
    expect(tracker.setFocused(true)).toEqual([]);
    now += 1_500;
    expect(tracker.collectReady()).toEqual([30, 31]);
  });

  test("presence expiry caps dwell at lastActivityAt + presenceTimeoutMs", () => {
    let now = 1_000;
    const tracker = new ChatReadTracker({ dwellMs: 1_500, presenceTimeoutMs: 5_000, now: () => now });

    tracker.recordActivity(); // present through t = 6_000
    now = 5_200;
    expect(tracker.syncVisible([40])).toEqual([]); // only 800ms of presence remains
    now = 8_000;
    // Even though 2.8s elapsed on wall clock, only 800ms elapsed while present (< 1500ms).
    expect(tracker.collectReady()).toEqual([]);
    expect(tracker.syncVisible([])).toEqual([]);
  });
});

describe("ChatInputController focus and activity reporting", () => {
  test("handles CSI focus in/out in normal and modal modes without leaking text or firing activity", () => {
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const focusEvents: boolean[] = [];
    let activities = 0;
    const controller = new ChatInputController({
      input,
      columns: 80,
      onChange: () => {},
      onSubmit: () => {},
      onScroll: () => {},
      onBottom: () => {},
      onQuit: () => {},
      onClear: () => {},
      complete: () => null,
      onFocusChange: (focused) => focusEvents.push(focused),
      onActivity: () => { activities += 1; }
    });
    try {
      input.write("\u001b[O\u001b[I\u001b[28;1R");
      expect(focusEvents).toEqual([false, true]);
      expect(activities).toBe(0);
      expect(controller.draft.line).toBe("");

      input.write("hi");
      expect(activities).toBe(1);
      expect(controller.draft.line).toBe("hi");

      const modalKeys: string[] = [];
      controller.setModal((key) => modalKeys.push(key));
      input.write("\u001b[O\u001b[I");
      expect(focusEvents).toEqual([false, true, false, true]);
      expect(activities).toBe(1);
      expect(modalKeys).toEqual([]);
    } finally {
      controller.close();
    }
  });
});

describe("tt chat visible-while-active acknowledgement", () => {
  test.each([true, false])("enables focus reporting and reads a visible directed message during keyboard activity (inline=%s)", async (inline) => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    let now = 10_000;
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(e => e.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline, color: true, history: 0, show_turn_events: false, poll_ms: 5,
      read_presence: { dwellMs: 100, presenceTimeoutMs: 5_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      expect(bytes).toContain("\u001b[?1004h");
      const msg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "please check this" });
      await until(() => bytes.includes("please check this"));
      await new Promise(resolve => setTimeout(resolve, 30));
      // Idle console: stays unread even if clock advances.
      now += 1_000;
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(pending()).toEqual([msg.event_seq]);

      // Operator types in composer while the message is visible: reads after dwell.
      input.write("on it");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(pending()).toEqual([msg.event_seq]);
      now += 150;
      await until(() => pending().length === 0);
      // Durable across another console for the same human.
      expect(service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op:chat:other" }).total).toBe(0);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
    expect(bytes).toContain("\u001b[?1004l");
  });

  test.each([true, false])("message scrolling past during input activity is read, while idle scroll-past stays unread (inline=%s)", async (inline) => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    let now = 10_000;
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(e => e.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      read_presence: { dwellMs: 100, presenceTimeoutMs: 5_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      // 1. Idle scroll-past: arrives and scrolls off with no input -> stays unread.
      const idleMsg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "missed while idle" });
      await until(() => bytes.includes("missed while idle"));
      now += 500;
      for (let i = 0; i < 30; i++) service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, body: `idle-fill-${i}` });
      await until(() => bytes.includes("idle-fill-29"));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pending()).toEqual([idleMsg.event_seq]);

      // 2. Active scroll-past: operator is active while a new directed message is visible, then it scrolls off -> read.
      input.write("typing here");
      const activeMsg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "seen while active" });
      await until(() => bytes.includes("seen while active"));
      await new Promise(resolve => setTimeout(resolve, 30));
      now += 200;
      for (let i = 0; i < 30; i++) service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, body: `active-fill-${i}` });
      await until(() => bytes.includes("active-fill-29"));
      await until(() => !pending().includes(activeMsg.event_seq));
      // The earlier idle message is still unread (it was already off screen when typing began).
      expect(pending()).toEqual([idleMsg.event_seq]);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
  });

  test.each([true, false])("presence expiry and focus loss keep visible messages unread (inline=%s)", async (inline) => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    let now = 10_000;
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(e => e.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      read_presence: { dwellMs: 100, presenceTimeoutMs: 1_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      // Become active, then lose focus before a message arrives.
      input.write("draft");
      await new Promise(resolve => setTimeout(resolve, 25));
      input.write("\u001b[O");
      await new Promise(resolve => setTimeout(resolve, 25));
      const unfocusedMsg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "arrived unfocused" });
      await until(() => bytes.includes("arrived unfocused"));
      now += 300;
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pending()).toEqual([unfocusedMsg.event_seq]);

      // Refocus within presence window: now reads after dwell.
      input.write("\u001b[I");
      await new Promise(resolve => setTimeout(resolve, 25));
      now += 150;
      await until(() => pending().length === 0);

      // Let presence expire without further input, then a new message arrives and scrolls off -> stays unread.
      now += 5_000;
      const expiredMsg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "arrived after timeout" });
      await until(() => bytes.includes("arrived after timeout"));
      now += 500;
      for (let i = 0; i < 30; i++) service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, body: `after-timeout-${i}` });
      await until(() => bytes.includes("after-timeout-29"));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pending()).toEqual([expiredMsg.event_seq]);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
  });

  test.each([true, false])("Ctrl-G review still acknowledges only the selected target, never context rows (inline=%s)", async (inline) => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    let now = 10_000;
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(e => e.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      read_presence: { dwellMs: 100, presenceTimeoutMs: 10_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "first target" });
      const context = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "neighbor context" });
      for (let i = 0; i < 30; i++) service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, body: `pad-${i}` });
      await until(() => bytes.includes("pad-29"));
      await new Promise(resolve => setTimeout(resolve, 30));
      // Enter Ctrl-G review: lands on first target, with neighbor context visible right below it.
      input.write("\u0007");
      await until(() => pending().length === 1);
      // Browse across context rows and advance clock past dwellMs: context must stay unread.
      input.write("\u001b[B\u001b[B");
      now += 1_000;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(pending()).toEqual([context.event_seq]);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
  });

  test("keyboard PageUp in inline top-viewport mode scrolls across and reads an off-screen unread message", async () => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).total;
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline: true, color: false, history: 0, show_turn_events: false, poll_ms: 5
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "scroll up to read me" });
      for (let i = 0; i < 15; i++) service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, body: `inline-scroll-${i}` });
      await until(() => bytes.includes("inline-scroll-14") && bytes.includes("1 for you"));
      expect(pending()).toBe(1);
      // PageUp in inline top-viewport mode scrolls the live transcript across the unread message.
      input.write("\u001b[5~\u001b[5~\u001b[5~\u001b[5~");
      await until(() => pending() === 0);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
  });

  test("split-chunk focus and cursor replies never fire onOperatorInput or onActivity", () => {
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const events: string[] = [];
    const focus: boolean[] = [];
    const controller = new ChatInputController({
      input, columns: 80,
      onOperatorInput: () => { events.push("operator"); },
      onActivity: () => { events.push("activity"); },
      onFocusChange: (gained) => { focus.push(gained); },
      onChange: () => { events.push("change"); },
      onSubmit: () => {},
      onScroll: () => {},
      onBottom: () => {},
      onQuit: () => {},
      onClear: () => {},
      complete: () => null
    });
    try {
      // Split CSI O and CSI I across chunks in composer mode.
      input.write("\u001b[");
      input.write("O");
      input.write("\u001b");
      input.write("[");
      input.write("I");
      // Split cursor position reply.
      input.write("\u001b[12;");
      input.write("1R");
      expect(focus).toEqual([false, true]);
      expect(events.filter(event => event !== "change")).toEqual([]);
      expect(controller.draft.line).toBe("");

      // Same split sequences while a modal owns input.
      controller.setModal(() => {});
      input.write("\u001b[");
      input.write("O");
      input.write("\u001b[14;");
      input.write("2R");
      input.write("\u001b[");
      input.write("I");
      expect(focus).toEqual([false, true, false, true]);
      expect(events.filter(event => event !== "change")).toEqual([]);
      controller.setModal(null);

      // Real operator input fires onOperatorInput before onChange.
      events.length = 0;
      input.write("x");
      expect(events.slice(0, 2)).toEqual(["operator", "activity"]);
      expect(events).toContain("change");
      expect(controller.draft.line).toBe("x");
    } finally {
      controller.close();
    }
  });

  test("inline /blockers modal suppresses visible-read acknowledgement while open", async () => {
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    service.addBlocker({ agent_id: "codex:peer", room_id: joined.room_id, body: "Need a decision before merging" });
    let now = 10_000;
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    vt.onData(data => input.write(data));
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(m => m.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline: true, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      read_presence: { dwellMs: 100, presenceTimeoutMs: 5_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room"));
      input.write("/blockers\r");
      await until(() => bytes.includes("Need a decision before merging"));
      const msg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "arrived under blockers modal" });
      await until(() => pending().includes(msg.event_seq));
      // Advance clock well past dwell while /blockers stays open: must remain unread.
      now += 1_000;
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pending()).toEqual([msg.event_seq]);

      // Close /blockers with Escape, then allow dwell to elapse on the live view.
      input.write("\u001b");
      await new Promise(resolve => setTimeout(resolve, 80));
      now += 200;
      await until(() => pending().length === 0);
    } finally {
      input.end();
      await session;
      vt.dispose();
    }
  });

  test("split-chunk focus-out while scrolled away in Herdr does not resume native scrollback", async () => {
    const nativeScroll = await import("../src/cli/native-scroll.js");
    let emitScroll: ((scroll: { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number; total_rows: number }) => void) | undefined;
    const subscribe = vi.spyOn(nativeScroll, "subscribePaneScroll").mockImplementation(options => {
      emitScroll = options.onScroll;
      return { close() {} };
    });
    const { root, service } = setupService();
    const joined = service.joinPath({ agent_id: "codex:peer", context_path: root });
    let now = 20_000;
    const input = Object.assign(new PassThrough(), { setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 });
    const vt = new Terminal({ cols: 100, rows: 28, allowProposedApi: true });
    let bytes = "";
    output.on("data", chunk => { bytes += chunk.toString(); vt.write(chunk.toString()); });
    const pending = () => service.getHumanAttention({ room_id: joined.room_id, human_id: "human:op" }).messages.map(m => m.event_seq);
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close() {} },
      identity: observerIdentity(), context_path: root, input, output,
      terminal: true, inline: true, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      herdr: { pane_id: "w1:p9", socket_path: "test-socket", runner: () => { throw new Error("no plugin"); } },
      read_presence: { dwellMs: 100, presenceTimeoutMs: 5_000, now: () => now }
    });
    try {
      await until(() => bytes.includes("Type to message the room") && emitScroll !== undefined);
      // Scroll away in Herdr native scrollback.
      emitScroll!({ offset_from_bottom: 10, max_offset_from_bottom: 32, viewport_rows: 28, total_rows: 60 });
      await new Promise(resolve => setTimeout(resolve, 25));
      // Send a split-chunk focus-out (ESC [ then O) and split cursor reply.
      input.write("\u001b[");
      await new Promise(resolve => setTimeout(resolve, 10));
      input.write("O");
      input.write("\u001b[20;");
      input.write("1R");
      await new Promise(resolve => setTimeout(resolve, 20));
      // A directed message arriving while scrolled away must stay buffered and unread.
      const msg = service.sendMessage({ agent_id: "codex:peer", room_id: joined.room_id, to_agent_id: "human:op", body: "buffered while scrolled away" });
      await until(() => pending().includes(msg.event_seq));
      now += 500;
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(bytes).not.toContain("buffered while scrolled away");
      expect(pending()).toEqual([msg.event_seq]);

      // Refocus and press a real operator key: native scrollback resumes and flushes the message.
      input.write("\u001b[I");
      input.write("a");
      await until(() => bytes.includes("buffered while scrolled away"));
    } finally {
      input.end();
      await session;
      vt.dispose();
      subscribe.mockRestore();
    }
  });
});
