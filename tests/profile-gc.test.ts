import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { storeAttachment } from "../src/attachments.js";
import { runChatSession } from "../src/cli/chat.js";
import { TalkingStickCommands } from "../src/commands.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { collectProfileGarbage } from "../src/profile-gc.js";
import { serverRootFor } from "../src/server/root.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";

const now = new Date("2026-12-01T12:00:00Z");
const old = new Date("2026-11-01T12:00:00Z");
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-profile-gc-")));
  roots.push(root);
  const dataDir = path.join(root, "data");
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", path.join(root, "servers"));
  return { root, dataDir };
}

test("dry run counts the same room, keeper, worker, attachment and profile candidates without changing sources", () => {
  const { root, dataDir } = fixture();
  const roomDir = path.join(root, "room");
  fs.mkdirSync(roomDir);
  const service = new TalkingStickService({ dataDir, now: () => old });
  const roomId = service.openRoom({ context_path: roomDir }).room_id;
  service.close();

  const server = new ServerStore(serverDatabasePath(serverRootFor(dataDir).dir));
  server.db.prepare("INSERT INTO crashes (worker_id, at) VALUES ('deleted-worker', ?)").run(old.toISOString());
  server.addWorker({ worker_id: "kept-worker", cwd: roomDir, harness: "claude",
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:operator", old.toISOString());
  for (let index = 0; index < 6; index++) server.recordCrash("kept-worker", old.toISOString());
  server.close();

  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
  const image = storeAttachment(png, { dataDir });
  fs.utimesSync(image.path, old, old);
  const backup = path.join(dataDir, "rooms.before-keeper-server.sqlite");
  fs.writeFileSync(backup, "old database");
  fs.mkdirSync(path.join(dataDir, "backups"));
  fs.writeFileSync(path.join(dataDir, "backups", "old.sqlite"), "backup");
  const similar = path.join(dataDir, "talking-stick.db.notes");
  fs.writeFileSync(similar, "keep this");

  const cliPath = path.join(dataDir, "cli-sessions.json");
  fs.writeFileSync(cliPath, JSON.stringify([
    { agent_id: "claude:stale", room_id: roomId, updated_at: old.toISOString() },
    { agent_id: "claude:recent", room_id: "recent", updated_at: now.toISOString() }
  ]));
  const grokPath = path.join(dataDir, "grok-sessions.jsonl");
  const grok = { source: "grok_hook", workspace_root: roomDir, cwd: roomDir, event: "SessionStart",
    observed_at: old.toISOString(), grok_pid: null, grok_process_started_at: null };
  fs.writeFileSync(grokPath, [
    { ...grok, grok_session_id: "stale" },
    { ...grok, grok_session_id: "live", grok_pid: process.pid, grok_process_started_at: getCurrentProcessStartedAt() }
  ].map(record => JSON.stringify(record)).join("\n") + "\n");

  const sources = [path.join(dataDir, "rooms.sqlite"), serverDatabasePath(serverRootFor(dataDir).dir), cliPath, grokPath,
    backup, image.path].map(file => [file, fs.readFileSync(file)] as const);
  const options = { dataDir, now, vacuum: true };
  const preview = collectProfileGarbage({ ...options, dryRun: true });
  expect(preview).toMatchObject({
    dry_run: true, vacuumed: false,
    owners: { room: { path_rooms: 1 }, worker: { crashes: 2 } },
    attachments: 1, grok_session_records: 1, cli_sessions: 1
  });
  expect(preview.backups).toHaveLength(2);
  for (const [file, bytes] of sources) expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.existsSync(`${grokPath}.lock.sqlite`)).toBe(false);
  expect(fs.existsSync(`${cliPath}.lock`)).toBe(false);

  const actual = collectProfileGarbage({ ...options, dryRun: false });
  expect(actual).toMatchObject({
    dry_run: false, vacuumed: true, owners: preview.owners,
    attachments: 1, grok_session_records: 1, cli_sessions: 1, backups: preview.backups
  });
  expect(fs.existsSync(image.path)).toBe(false);
  expect(fs.existsSync(backup)).toBe(false);
  expect(fs.existsSync(path.join(dataDir, "backups"))).toBe(false);
  expect(fs.readFileSync(similar, "utf8")).toBe("keep this");
  expect(JSON.parse(fs.readFileSync(cliPath, "utf8"))).toMatchObject([{ agent_id: "claude:recent" }]);
  expect(fs.readFileSync(grokPath, "utf8")).toContain('"grok_session_id":"live"');
  expect(collectProfileGarbage({ ...options, dryRun: false })).toMatchObject({
    owners: { room: {}, worker: {} }, attachments: 0, grok_session_records: 0, cli_sessions: 0, backups: []
  });
});

test("dry-run CLI bypasses startup writes and does not follow backup symlinks", () => {
  const { root, dataDir } = fixture();
  const cli = path.join(process.cwd(), "dist", "cli.js");
  const run = (...flags: string[]) => execFileSync(process.execPath, [cli, "gc", ...flags, "--json"], { encoding: "utf8" });
  expect(JSON.parse(run("--dry-run"))).toMatchObject({ dry_run: true, backups: [], databases: {} });
  expect(fs.existsSync(dataDir)).toBe(false);
  fs.mkdirSync(dataDir);
  const target = path.join(root, "backup-target");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "keep"), "backup or unrelated directory");
  fs.symlinkSync(target, path.join(dataDir, "backups"), "junction");
  fs.mkdirSync(path.join(dataDir, "talking-stick.db"));
  expect(collectProfileGarbage({ dataDir, dryRun: false })).toMatchObject({ dry_run: false, backups: [] });
  expect(fs.readFileSync(path.join(target, "keep"), "utf8")).toBe("backup or unrelated directory");
  expect(fs.existsSync(path.join(dataDir, "talking-stick.db"))).toBe(true);
});

test("a harness cannot apply GC with or without a spoofed operator id", () => {
  const { dataDir, root } = fixture();
  fs.mkdirSync(dataDir);
  const backup = path.join(dataDir, "talking-stick.db");
  fs.writeFileSync(backup, "keep");
  const cli = path.join(process.cwd(), "dist", "cli.js");
  const run = (...flags: string[]) => spawnSync(process.execPath, [cli, "gc", ...flags, "--text"], {
    encoding: "utf8", env: { ...process.env, CLAUDECODE: "1" }
  });
  expect(run("--agent", "human:operator")).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage: rooms gc") });
  expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("Run rooms gc from an operator shell") });
  expect(run("--dry-run")).toMatchObject({ status: 0, stdout: expect.stringContaining("Legacy backups: 1 reclaimable") });
  const chat = spawnSync(process.execPath, [cli, "chat", "--agent", "human:operator"], {
    cwd: root, encoding: "utf8", input: "/gc apply\n/quit\n", timeout: 5000,
    env: { ...process.env, CLAUDECODE: "1", TT_NO_AUTO_UPDATE: "1", TALKING_STICK_DISABLE_SKILL_SYNC: "1" }
  });
  expect(chat).toMatchObject({ status: 0, stdout: expect.stringContaining("Open chat from an operator shell") });
  expect(fs.readFileSync(backup, "utf8")).toBe("keep");
});

test("server dry run counts pages freed by bounded history on the copy", () => {
  const { dataDir } = fixture();
  const file = serverDatabasePath(serverRootFor(dataDir).dir);
  const server = new ServerStore(file);
  try {
    const entry = server.db.prepare("INSERT INTO audit (at, actor, action, detail) VALUES (?, 'human:test', 'fixture', ?)");
    server.transaction(() => {
      for (let i = 0; i < 6500; i++) entry.run(old.toISOString(), JSON.stringify({ text: "x".repeat(400) }));
    });
  } finally {
    server.close();
  }
  const before = fs.readFileSync(file);
  const preview = collectProfileGarbage({ dataDir, dryRun: true, now });
  expect(preview.owners.worker.audit).toBe(1500);
  expect(preview.databases.server!.reusable_bytes).toBeGreaterThan(0);
  expect(fs.readFileSync(file)).toEqual(before);
  const actual = collectProfileGarbage({ dataDir, dryRun: false, now });
  expect(actual.owners.worker).toEqual(preview.owners.worker);
  expect(actual.databases.server!.reusable_bytes).toBeGreaterThan(0);
});

test("chat shows preview counts and clears a backup only on explicit apply", async () => {
  const { root, dataDir } = fixture();
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const service = new TalkingStickService({ dataDir });
  const backup = path.join(dataDir, "talking-stick.db");
  fs.writeFileSync(backup, "old");
  const input = new PassThrough();
  const output = new PassThrough();
  let transcript = "";
  output.on("data", bytes => { transcript += bytes.toString(); });
  const run = runChatSession({
    runtime: { commands: new TalkingStickCommands(service), close() {} },
    identity: deriveHumanCliIdentity({ agentId: "human:operator", sessionKind: "human_chat" }),
    context_path: workspace, input, output, terminal: false, color: false, history: 0, show_turn_events: false, poll_ms: 5
  });
  try {
    input.write("/gc\n");
    await expect.poll(() => transcript).toContain("Legacy backups: 1 reclaimable");
    expect(transcript).toContain("/gc vacuum");
    expect(fs.existsSync(backup)).toBe(true);
    input.write("/gc apply\n");
    await expect.poll(() => transcript).toContain("Legacy backups: 1 removed");
    expect(fs.existsSync(backup)).toBe(false);
  } finally {
    input.write("/quit\n");
    await run;
    service.close();
  }
});

test("preview includes committed WAL rows and preserves a moved declaration's active logbook", () => {
  const { root, dataDir } = fixture();
  const service = new TalkingStickService({ dataDir, now: () => now });
  const makeRoom = (name: string) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    return service.openRoom({ context_path: directory });
  };
  try {
    const source = makeRoom("source");
    const orphan = makeRoom("orphan");
    const sourceLogbook = service.startRoomHandoff(source.room_id, "human:operator");
    const orphanLogbook = service.startRoomHandoff(orphan.room_id, "human:operator");
    const destination = makeRoom("destination");
    fs.cpSync(path.join(source.canonical_path, ".talking-stick"), path.join(destination.canonical_path, ".talking-stick"), {
      recursive: true
    });
    for (const room of [source, orphan]) {
      expect(service.retireUnoccupiedRoom({ room_id: room.room_id }).retired).toBe(true);
      fs.rmSync(room.canonical_path, { recursive: true });
    }

    const preview = collectProfileGarbage({ dataDir, now, dryRun: true });
    expect(preview.owners.room.room_handoff_snapshots).toBe(1);
    expect(service.showRoomHandoff(destination.room_id)).toMatchObject({ snapshot_id: sourceLogbook.snapshot_id });
    expect(service.db.prepare("SELECT 1 FROM room_handoff_snapshots WHERE snapshot_id = ?").get(orphanLogbook.snapshot_id))
      .toBeDefined();

    const actual = collectProfileGarbage({ dataDir, now, dryRun: false, vacuum: true });
    expect(actual.owners).toEqual(preview.owners);
    expect(fs.statSync(path.join(dataDir, "rooms.sqlite-wal")).size).toBe(0);
    expect(service.showRoomHandoff(destination.room_id)).toMatchObject({ snapshot_id: sourceLogbook.snapshot_id });
    expect(service.db.prepare("SELECT 1 FROM room_handoff_snapshots WHERE snapshot_id = ?").get(orphanLogbook.snapshot_id))
      .toBeUndefined();

    service.saveRoomSet({ name: "moved", members: [{ canonical_path: destination.canonical_path, room_id: destination.room_id }] });
    expect(service.retireUnoccupiedRoom({ room_id: destination.room_id }).retired).toBe(true);
    expect(collectProfileGarbage({ dataDir, now, dryRun: false }).owners.room.room_handoff_snapshots).toBeUndefined();
    expect(service.db.prepare("SELECT 1 FROM room_handoff_snapshots WHERE snapshot_id = ?").get(sourceLogbook.snapshot_id))
      .toBeDefined();
  } finally {
    service.close();
  }
});
