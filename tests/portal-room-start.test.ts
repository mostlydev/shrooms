import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { saveAgentChoice } from "../src/launch-defaults.js";
import { writeLaunchRecord } from "../src/launch-record.js";
import { listPortalFolders, MAX_FOLDER_RESULTS } from "../src/portal/folders.js";
import { formatPortalRoomStart, parseChatRoomStartArgs, startPortalRoom } from "../src/portal/room-start.js";
import { createPortalServer, type PortalServerHandle } from "../src/portal/server.js";
import { loadPortalTheme, resolveBuiltinThemeByName } from "../src/portal/theme.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";
import { runChatSession } from "../src/cli/chat.js";
import { createChatIdentity } from "../src/identity.js";

const HOST = "test-host";
const AT = "2026-12-07T00:00:00.000Z";
const OPERATOR = { agent_id: "human:tester", process_metadata: {} };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function makeRoomStartFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-room-start-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, "home");
  const outsideDir = path.join(root, "outside");
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(serverDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Fake installed claude + codex CLIs and skills under scratch HOME.
  for (const bin of ["claude", "codex"]) {
    const binPath = path.join(binDir, bin);
    fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  for (const skillDir of [
    path.join(homeDir, ".claude", "skills", "rooms"),
    path.join(homeDir, ".agents", "skills", "rooms")
  ]) {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# rooms\n");
  }

  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("GROK_HOME", "");

  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    keeperSessionProof: () => true,
    processLivenessChecker: () => "alive"
  });
  cleanups.push(() => service.close());
  const commands = new TalkingStickCommands(service);

  const startMockServerDaemon = () => {
    const serverRoot = prepareServerRoot(dataDir);
    const paths = serverPaths(serverRoot.dir);
    const store = new ServerStore(paths.database);
    store.close();
    const release = acquireOwnerLock(
      paths.lock,
      { pid: process.pid, process_started_at: getCurrentProcessStartedAt() },
      systemProcessLiveness()
    );
    cleanups.push(release);
    return paths;
  };

  const makeStartTheme = () => {
    const themeDir = path.join(root, "theme-start");
    fs.mkdirSync(themeDir, { recursive: true });
    fs.writeFileSync(path.join(themeDir, "index.html"), "<!doctype html><title>start</title>");
    fs.writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({
        name: "start-test",
        title: "Start Test",
        api: 1,
        entry: "index.html",
        uses: { data: ["rooms", "keepers"], actions: [] },
        optional: { data: ["folders"], actions: ["room.start"] }
      })
    );
    return loadPortalTheme(themeDir);
  };

  const makeHomeDir = (rel: string) => {
    const full = path.join(homeDir, rel);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };

  const registerKeeper = (alias: string) => {
    service.registerKeeper({
      alias,
      agent_id: `claude:${alias}`,
      endpoint: {
        harness_session_id: `harness:${alias}`,
        host_id: HOST,
        pid: 5100,
        process_started_at: AT,
        transport: "claude_inbox",
        address: path.join(root, `${alias}.sock`),
        secret: `secret-${alias}`
      }
    });
    return service.listKeepers({ conversationTokens: true }).find(k => k.alias === alias)!;
  };

  const startPortal = async (theme = makeStartTheme()): Promise<PortalServerHandle> => {
    const handle = await createPortalServer({ dataDir, theme });
    cleanups.push(() => handle.close());
    return handle;
  };

  return {
    root,
    homeDir,
    outsideDir,
    dataDir,
    serverDir,
    binDir,
    service,
    commands,
    startMockServerDaemon,
    makeStartTheme,
    makeHomeDir,
    registerKeeper,
    startPortal
  };
}

test("GET /api/v1/folders and room.start enforce auth, origin, and theme manifest declarations and stay out of snapshots", async () => {
  const f = makeRoomStartFixture();
  const proj = f.makeHomeDir("dev/alpha");

  // Basic theme does NOT declare folders or room.start.
  const basicPortal = await f.startPortal(resolveBuiltinThemeByName("basic"));
  const noAuth = await rawRequest(basicPortal.port, {
    path: "/api/v1/folders",
    headers: { Host: basicPortal.host }
  });
  expect(noAuth.status).toBe(401);

  const undeclaredFolders = await rawRequest(basicPortal.port, {
    path: "/api/v1/folders",
    headers: { Host: basicPortal.host, "X-Portal-Token": basicPortal.token }
  });
  expect(undeclaredFolders.status).toBe(403);
  expect(JSON.parse(undeclaredFolders.body)).toMatchObject({ ok: false, code: "undeclared_data" });

  const undeclaredStart = await rawRequest(basicPortal.port, {
    method: "POST",
    path: "/api/v1/actions/room.start",
    headers: {
      Host: basicPortal.host,
      Origin: basicPortal.url,
      "X-Portal-Token": basicPortal.token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ request_id: "start-undeclared", args: { path: "dev/alpha" } })
  });
  expect(undeclaredStart.status).toBe(403);
  expect(JSON.parse(undeclaredStart.body)).toMatchObject({ ok: false, code: "undeclared_action" });

  // Theme declaring folders + room.start: still enforces auth, foreign Origin, and Sec-Fetch-Site.
  const portal = await f.startPortal();
  const foreignFolders = await rawRequest(portal.port, {
    path: "/api/v1/folders",
    headers: { Host: portal.host, Origin: "https://evil.example", "X-Portal-Token": portal.token }
  });
  expect(foreignFolders.status).toBe(403);

  const crossSiteFolders = await rawRequest(portal.port, {
    path: "/api/v1/folders",
    headers: { Host: portal.host, "Sec-Fetch-Site": "cross-site", "X-Portal-Token": portal.token }
  });
  expect(crossSiteFolders.status).toBe(403);

  const unauthStart = await rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/actions/room.start",
    headers: { Host: portal.host, Origin: portal.url, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: "start-unauth", args: { path: "dev/alpha" } })
  });
  expect(unauthStart.status).toBe(401);

  const foreignStart = await rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/actions/room.start",
    headers: {
      Host: portal.host,
      Origin: "https://evil.example",
      "X-Portal-Token": portal.token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ request_id: "start-foreign", args: { path: "dev/alpha" } })
  });
  expect(foreignStart.status).toBe(403);

  // Snapshot never includes folders.
  const snap = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(snap.status).toBe(200);
  expect(JSON.parse(snap.body)).not.toHaveProperty("folders");

  // Authorized folders read succeeds and returns relative display paths.
  const okFolders = await rawRequest(portal.port, {
    path: `/api/v1/folders?q=${encodeURIComponent(proj)}`,
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(okFolders.status).toBe(200);
  const body = JSON.parse(okFolders.body);
  expect(body.folders).toEqual([
    { path: "dev/alpha", display: "~/dev/alpha", source: "dir", existing_room: null }
  ]);
  expect(body.defaults.restricted).toBe(false);
});

test("listPortalFolders ranks known sources without scanning HOME for Git repos, enforces one-level typeahead, caps at 50, and blocks symlink escapes", () => {
  const f = makeRoomStartFixture();
  const activeDir = f.makeHomeDir("work/active-room");
  const archivedDir = f.makeHomeDir("work/archived-room");
  const setDir = f.makeHomeDir("work/set-member");
  const launchDir = f.makeHomeDir("work/launched-before");
  const unknownGitRepo = f.makeHomeDir("deep/nested/unscanned-git-repo");
  fs.mkdirSync(path.join(unknownGitRepo, ".git"));
  fs.writeFileSync(path.join(f.homeDir, "work", "plain-file.txt"), "secret");
  f.makeHomeDir("work/.hidden-dir");
  f.makeHomeDir("work/visible-dir");
  fs.symlinkSync(f.outsideDir, path.join(f.homeDir, "work", "escape-link"));
  fs.symlinkSync(f.makeHomeDir("work/visible-dir"), path.join(f.homeDir, "work", "local-link"));

  const activeRoom = f.service.openRoom({ context_path: activeDir });
  const archRoom = f.service.openRoom({ context_path: archivedDir });
  f.service.setRoomArchived({ room_id: archRoom.room_id, archived: true, agent_id: OPERATOR.agent_id });
  f.service.saveRoomSet({ name: "core", members: [{ canonical_path: setDir, room_id: null }] });
  writeLaunchRecord(f.dataDir, {
    canonical_path: launchDir,
    chat_pane_id: null,
    agents: {},
    updated_at: AT
  });

  // Empty query returns only known folders, ranked by source, NEVER scanning HOME for Git repos.
  const empty = listPortalFolders({ dataDir: f.dataDir, homeDir: f.homeDir, service: f.service });
  expect(empty.folders.map(entry => [entry.path, entry.source])).toEqual([
    ["work/active-room", "room"],
    ["work/archived-room", "archived_room"],
    ["work/set-member", "set"],
    ["work/launched-before", "launch"]
  ]);
  expect(empty.folders[0]?.existing_room).toMatchObject({ id: activeRoom.room_id, archived: false });
  expect(empty.folders[1]?.existing_room).toMatchObject({ id: archRoom.room_id, archived: true });
  expect(empty.folders.some(entry => entry.path.includes("unscanned-git-repo"))).toBe(false);

  // One-level typeahead under work/: directories only, no plain-file.txt, no .hidden-dir, no escape-link.
  const level = listPortalFolders({ dataDir: f.dataDir, query: "work/", homeDir: f.homeDir, service: f.service });
  const levelPaths = level.folders.map(entry => entry.path);
  expect(levelPaths).toContain("work/visible-dir");
  expect(levelPaths).not.toContain("work/plain-file.txt");
  expect(levelPaths).not.toContain("work/.hidden-dir");
  expect(levelPaths).not.toContain("work/escape-link");
  expect(level.creatable).toBeNull();

  // Dotfolders appear ONLY when leaf prefix starts with "."
  const dotQuery = listPortalFolders({ dataDir: f.dataDir, query: "work/.", homeDir: f.homeDir, service: f.service });
  expect(dotQuery.folders.map(entry => entry.path)).toContain("work/.hidden-dir");

  // Symlink escape traversal is refused.
  const escaped = listPortalFolders({ dataDir: f.dataDir, query: "work/escape-link/", homeDir: f.homeDir, service: f.service });
  expect(escaped.folders).toEqual([]);
  expect(escaped.creatable).toBeNull();
  expect(escaped.error).toMatch(/home directory/i);

  // Traversal outside HOME via .. or absolute outside path is refused.
  expect(listPortalFolders({ dataDir: f.dataDir, query: "../outside", homeDir: f.homeDir, service: f.service }).error).toMatch(/home directory/i);
  expect(listPortalFolders({ dataDir: f.dataDir, query: f.outsideDir, homeDir: f.homeDir, service: f.service }).error).toMatch(/home directory/i);

  // Creatable preview: valid single-level new folder under real non-symlink parent -> offered with exact full_path.
  const creatable = listPortalFolders({ dataDir: f.dataDir, query: "work/brand-new", homeDir: f.homeDir, service: f.service });
  expect(creatable.creatable).toEqual({
    path: "work/brand-new",
    display: "~/work/brand-new",
    full_path: path.join(f.homeDir, "work", "brand-new")
  });

  // Creatable preview refused when parent contains a symlink OR parent does not exist.
  expect(listPortalFolders({ dataDir: f.dataDir, query: "work/local-link/sub", homeDir: f.homeDir, service: f.service }).creatable).toBeNull();
  expect(listPortalFolders({ dataDir: f.dataDir, query: "work/missing-parent/sub", homeDir: f.homeDir, service: f.service }).creatable).toBeNull();

  // Result count is strictly capped at 50.
  const manyParent = f.makeHomeDir("many");
  for (let i = 0; i < 65; i++) {
    fs.mkdirSync(path.join(manyParent, `dir-${String(i).padStart(2, "0")}`));
  }
  const capped = listPortalFolders({ dataDir: f.dataDir, query: "many/", homeDir: f.homeDir, service: f.service });
  expect(capped.folders).toHaveLength(MAX_FOLDER_RESULTS);
});

test("room.start refuses when server is down, enforces HOME/symlink/create guards, starts headless team, handles existing/archived rooms, keeper fencing, and request_id idempotency", async () => {
  const f = makeRoomStartFixture();
  const existingFolder = f.makeHomeDir("projects/existing-proj");
  const newParent = f.makeHomeDir("projects");
  fs.symlinkSync(f.outsideDir, path.join(newParent, "escape"));
  fs.symlinkSync(existingFolder, path.join(newParent, "in-home-link"));
  fs.writeFileSync(path.join(newParent, "not-a-dir"), "file");

  // 1. Server NOT running -> refused with server_not_running and never creates folders.
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/never-created", create_folder: true }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "server_not_running" });
  expect(fs.existsSync(path.join(newParent, "never-created"))).toBe(false);

  // Start mock live server daemon.
  const paths = f.startMockServerDaemon();

  // 2. Security / path guards: outside HOME, symlink escape, file, missing folder without create_folder, missing parent, symlink parent chain.
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: f.outsideDir }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "outside_home" });
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/escape" }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "outside_home" });
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/not-a-dir" }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/missing-one", create_folder: false }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "folder_missing" });
  expect(fs.existsSync(path.join(newParent, "missing-one"))).toBe(false);
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/no-parent/child", create_folder: true }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "folder_missing" });
  expect(fs.existsSync(path.join(newParent, "no-parent"))).toBe(false);
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/in-home-link/child", create_folder: true }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "outside_home" });
  expect(fs.existsSync(path.join(existingFolder, "child"))).toBe(false);

  // 3. Saved launch defaults are honored when agents are omitted, with full access by default.
  saveAgentChoice(f.dataDir, ["codex"], "", "every");
  const desk = f.registerKeeper("desk");
  const startedDefault = await startPortalRoom(
    f.commands,
    f.dataDir,
    OPERATOR,
    { path: "projects/existing-proj", keeper: "desk", keeper_inbox: desk.conversation_inbox },
    { homeDir: f.homeDir }
  );
  expect(startedDefault).toMatchObject({
    status: "started",
    room: "existing-proj",
    display_path: "~/projects/existing-proj",
    created_folder: false,
    restricted: false,
    keeper: "desk",
    workers: [{ agent: "codex", action: "added", unrestricted: true }]
  });
  expect(startedDefault.note).toBeUndefined();

  // 4. Existing active room opens instead of starting a second team.
  const reopened = await startPortalRoom(
    f.commands,
    f.dataDir,
    OPERATOR,
    { path: existingFolder, agents: ["claude"] },
    { homeDir: f.homeDir }
  );
  expect(reopened).toMatchObject({
    status: "existing",
    room_id: startedDefault.room_id,
    workers: []
  });
  expect(reopened.note).toMatch(/Opened existing room/i);

  // Creating a subfolder inside an existing room's folder is refused without creating the folder.
  await expect(
    startPortalRoom(f.commands, f.dataDir, OPERATOR, { path: "projects/existing-proj/sub", create_folder: true }, { homeDir: f.homeDir })
  ).rejects.toMatchObject({ code: "invalid_input" });
  expect(fs.existsSync(path.join(existingFolder, "sub"))).toBe(false);

  // 5. Archived room is restored instead of starting a second team.
  const archDir = f.makeHomeDir("projects/archived-proj");
  const archRoom = f.service.openRoom({ context_path: archDir });
  f.service.setRoomArchived({ room_id: archRoom.room_id, archived: true, agent_id: OPERATOR.agent_id });
  const restored = await startPortalRoom(
    f.commands,
    f.dataDir,
    OPERATOR,
    { path: "projects/archived-proj", agents: ["claude"] },
    { homeDir: f.homeDir }
  );
  expect(restored).toMatchObject({
    status: "restored",
    room_id: archRoom.room_id,
    workers: []
  });
  expect(restored.note).toMatch(/Restored existing archived room/i);
  expect(f.service.listRooms({ read_only: true }).rooms.some(r => r.room_id === archRoom.room_id)).toBe(true);

  // 6. Single-level create_folder + restricted + stale keeper_inbox -> room still starts cleanly under No keeper with a note.
  const created = await startPortalRoom(
    f.commands,
    f.dataDir,
    OPERATOR,
    {
      path: "projects/fresh-room",
      agents: ["claude"],
      restricted: true,
      create_folder: true,
      keeper: "desk",
      keeper_inbox: "stale-inbox-token"
    },
    { homeDir: f.homeDir }
  );
  expect(created).toMatchObject({
    status: "started",
    room: "fresh-room",
    created_folder: true,
    restricted: true,
    keeper: null,
    workers: [{ agent: "claude", action: "added", unrestricted: false }]
  });
  expect(created.note).toMatch(/No keeper/i);
  expect(fs.statSync(path.join(newParent, "fresh-room")).isDirectory()).toBe(true);

  // 7. HTTP POST /api/v1/actions/room.start request_id idempotency & conflict.
  const portal = await f.startPortal();
  const postStart = async (request_id: string, args: unknown, confirmed = false) => {
    const res = await rawRequest(portal.port, {
      method: "POST",
      path: "/api/v1/actions/room.start",
      headers: {
        Host: portal.host,
        Origin: portal.url,
        "X-Portal-Token": portal.token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ request_id, args, ...(confirmed ? { confirmed: true } : {}) })
    });
    return { status: res.status, body: JSON.parse(res.body) };
  };

  const httpRoom = { path: "projects/http-room", agents: ["claude"], create_folder: true };
  const before = await postStart("before-confirm", httpRoom);
  expect(before).toMatchObject({ status: 409, body: { code: "headless_access_confirmation_required" } });
  expect(fs.existsSync(path.join(newParent, "http-room"))).toBe(false);
  const first = await postStart("idem-1", httpRoom, true);
  expect(first.status).toBe(200);
  expect(first.body.ok).toBe(true);
  expect(first.body.result).toMatchObject({ status: "started", room: "http-room", created_folder: true });

  // Exact retry returns identical result without creating duplicate workers.
  const retry = await postStart("idem-1", { path: "projects/http-room", agents: ["claude"], create_folder: true });
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(first.body);

  // Reusing request_id with different args fails with 409 request_id_conflict.
  const conflict = await postStart("idem-1", { path: "projects/other-room", agents: ["claude"], create_folder: true });
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({ ok: false, code: "request_id_conflict" });

  const next = await postStart("next-room", { ...httpRoom, path: "projects/next-room" });
  expect(next).toMatchObject({ status: 200, body: { result: { status: "started" } } });

  // Verify ServerStore has exactly one worker for http-room.
  const store = new ServerStore(paths.database);
  try {
    const httpWorkers = store.workers().filter(w => JSON.parse(w.spec_json).cwd === path.join(newParent, "http-room"));
    expect(httpWorkers).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("tt chat /rooms start parses flags and starts a room from chat with operator gating", async () => {
  expect(parseChatRoomStartArgs('~/dev/app --agents claude,agy --keeper desk --create --restricted')).toEqual({
    path: "~/dev/app",
    agents: ["claude", "antigravity"],
    keeper: "desk",
    create_folder: true,
    restricted: true
  });
  expect(parseChatRoomStartArgs('"~/my folder" --agents=codex')).toEqual({
    path: "~/my folder",
    agents: ["codex"],
    create_folder: false,
    restricted: false
  });
  expect(() => parseChatRoomStartArgs("")).toThrow(/Usage:/);
  expect(() => parseChatRoomStartArgs("~/dev/app --unknown")).toThrow(/Unknown option/);

  const f = makeRoomStartFixture();
  f.startMockServerDaemon();
  f.registerKeeper("desk");
  const initialRoomDir = f.makeHomeDir("chat-start/initial");
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = "";
  output.on("data", chunk => { rendered += chunk.toString("utf8"); });

  const session = runChatSession({
    runtime: { commands: f.commands, close: () => {} },
    identity: createChatIdentity("human:tester"),
    context_path: initialRoomDir,
    input,
    output,
    terminal: false,
    color: false,
    history: 10,
    show_turn_events: false,
    room_management: true
  });

  const until = async (predicate: () => boolean, timeoutMs = 4_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (predicate()) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for chat output. Got:\n${rendered}`);
  };

  try {
    await until(() => rendered.includes("Talking Stick chat"));
    input.write("/rooms start chat-start/new-from-chat --agents claude --keeper desk --create\n");
    await until(() => rendered.includes("Started #new-from-chat"));
    expect(rendered).toContain("keeper: desk");
    expect(rendered).toContain("full access");
    expect(fs.statSync(path.join(f.homeDir, "chat-start", "new-from-chat")).isDirectory()).toBe(true);
    const rooms = f.service.listRooms({ read_only: true }).rooms;
    const created = rooms.find(r => r.canonical_path === path.join(f.homeDir, "chat-start", "new-from-chat"));
    expect(created).toBeDefined();
    expect(f.service.getRoomKeeper(created!.room_id)?.alias).toBe("desk");
  } finally {
    input.write("/quit\n");
    input.end();
    await session;
  }

  // Non-operator chat session refuses /rooms start without creating any folder.
  const nonOpInput = new PassThrough();
  const nonOpOutput = new PassThrough();
  let nonOpRendered = "";
  nonOpOutput.on("data", chunk => { nonOpRendered += chunk.toString("utf8"); });
  const nonOpSession = runChatSession({
    runtime: { commands: f.commands, close: () => {} },
    identity: createChatIdentity("human:tester"),
    context_path: initialRoomDir,
    input: nonOpInput,
    output: nonOpOutput,
    terminal: false,
    color: false,
    history: 10,
    show_turn_events: false,
    room_management: false
  });
  try {
    await until(() => nonOpRendered.includes("Talking Stick chat"));
    nonOpInput.write("/rooms start chat-start/refused-non-op --agents claude --create\n");
    await until(() => nonOpRendered.includes("requires a local operator session"));
    expect(fs.existsSync(path.join(f.homeDir, "chat-start", "refused-non-op"))).toBe(false);
  } finally {
    nonOpInput.write("/quit\n");
    nonOpInput.end();
    await nonOpSession;
  }

  // Format helper check for existing/restored summaries.
  expect(formatPortalRoomStart({
    status: "restored",
    room_id: "r1",
    room: "demo",
    canonical_path: "/tmp/demo",
    display_path: "~/demo",
    created_folder: false,
    restricted: false,
    keeper: null,
    workers: [],
    skipped: [],
    note: "Restored existing archived room."
  })).toContain("Restored #demo (~/demo)");
});
