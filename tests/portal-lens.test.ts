import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import type { DerivedIdentity } from "../src/identity.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PORTAL_ACTIONS, PortalActions } from "../src/portal/actions.js";
import { discoverBuiltinThemes, loadPortalTheme, resolveThemeAsset } from "../src/portal/theme.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";

const themeDir = path.resolve("themes/lens");

function lensLabels() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  return context.lensLabels as {
    queueLine: (agent: { queued?: { count?: number; oldest_at?: string } }, now?: number) => string | null;
    roomsInNeed: (needs: Array<{ room_id: string | null }>) => string[];
    catalogueEntry: (name: string, catalogue: unknown[], declared?: string[]) => { name: string; confirm: boolean } | null;
    actionArgs: (name: string, input: Record<string, unknown>) => Record<string, unknown> | null;
    actionRequest: (name: string, input: Record<string, unknown>, requestId: string, confirm: boolean) => Record<string, unknown> | null;
  };
}

test("lens is a built-in text theme and serves only its own assets", () => {
  const theme = loadPortalTheme(themeDir);
  expect(theme.manifest).toMatchObject({
    name: "lens",
    title: "Lens",
    api: 1,
    entry: "index.html",
    uses: { data: ["needs", "rooms", "keepers", "messages"], actions: [] },
    optional: { data: ["keeper_messages"] }
  });
  expect(discoverBuiltinThemes().map(item => item.manifest.name)).toEqual(["basic", "lens", "orrery"]);
  for (const asset of ["index.html", "style.css", "app.js", "labels.js"]) {
    const resolved = resolveThemeAsset(theme, `/${asset}`);
    expect(resolved.ok).toBe(true);
  }
  expect(resolveThemeAsset(theme, "/theme.json").ok).toBe(false);
  const page = fs.readFileSync(path.join(themeDir, "index.html"), "utf8");
  const script = fs.readFileSync(path.join(themeDir, "app.js"), "utf8");
  const style = fs.readFileSync(path.join(themeDir, "style.css"), "utf8");
  expect(page).toContain('src="/portal.js"');
  expect(script).toContain("RoomsPortal.connect");
  expect(script).not.toMatch(/function memberLabel|function needLine|hexTail|followStream|applyEnvelope|state\.rev = envelope/);
  expect(page).not.toMatch(/https?:\/\//);
  expect(script).not.toMatch(/https?:\/\//);
  expect(style).toContain("prefers-reduced-motion");
  expect(style).toContain("prefers-color-scheme");
  expect(`${page}\n${script}\n${style}`).not.toMatch(/Ridge|quiet room|invented/i);
});

test("lens keeps queue text and action args, and leaves naming to the shared client", () => {
  const labels = lensLabels();
  const at = Date.parse("2026-12-05T12:00:00.000Z");
  expect(labels.queueLine({}, at)).toBeNull();
  expect(labels.queueLine({ queued: { count: 0, oldest_at: "2026-12-05T11:00:00.000Z" } }, at)).toBeNull();
  expect(labels.queueLine({ queued: { count: 2, oldest_at: "2026-12-05T11:55:00.000Z" } }, at)).toBe("2 waiting · oldest 5m");
  expect(labels.queueLine({ queued: { count: 1, oldest_at: "2026-12-05T11:59:40.000Z" } }, at)).toBe("1 waiting · oldest 20s");
  expect(labels.queueLine({ queued: { count: 1, oldest_at: "2026-12-05T12:00:00.000Z" } }, at)).toBe("1 waiting · oldest 0s");
  expect(labels.queueLine({ queued: { count: 1, oldest_at: "2026-12-05T10:30:00.000Z" } }, at)).toBe("1 waiting · oldest 1h");
  expect(labels.queueLine({ queued: { count: 1, oldest_at: "2026-12-03T12:00:00.000Z" } }, at)).toBe("1 waiting · oldest 2d");

  expect(labels.roomsInNeed([
    { room_id: "b" },
    { room_id: null },
    { room_id: "a" },
    { room_id: "b" }
  ])).toEqual(["b", "a"]);

  const declared = ["keeper.assign", "worker.restart", "blocker.answer", "room.message"];
  expect(labels.catalogueEntry("keeper.assign", [], declared)).toBeNull();
  expect(labels.catalogueEntry("worker.restart", [{ name: "worker.restart", confirm: true }], declared)).toEqual({
    name: "worker.restart", confirm: true
  });
  expect(labels.catalogueEntry("keeper.assign", ["keeper.assign"], declared)).toBeNull();
  expect(labels.catalogueEntry("keeper.assign", [{ name: "keeper.assign", confirm: false }], [])).toBeNull();

  expect(labels.actionRequest("blocker.answer", {
    room_id: "room-1", blocker_id: "B1", body: "Yes"
  }, "req-1", false)).toEqual({
    request_id: "req-1",
    args: { room_id: "room-1", blocker_id: "B1", body: "Yes" }
  });
  expect(labels.actionRequest("room.message", {
    room_id: "room-1", body: "Hello"
  }, "req-2", false)).toEqual({
    request_id: "req-2",
    args: { room_id: "room-1", body: "Hello" }
  });
  expect(labels.actionRequest("keeper.assign", { room_id: "room-1", alias: null }, "req-3", false)).toEqual({
    request_id: "req-3",
    args: { room_id: "room-1", alias: null }
  });
  expect(labels.actionRequest("worker.restart", { worker_id: "try-gone" }, "req-4", true)).toEqual({
    request_id: "req-4",
    confirmed: true,
    args: { worker_id: "try-gone" }
  });
  expect(labels.actionArgs("blocker.answer", { room_id: "room-1", blocker_id: "B1", body: "" })).toBeNull();
});

test("lens renders one label per room and keeps actions disabled until the shared client lists them", async () => {
  function create(tag: string) {
    const node: Record<string, unknown> = {
      tag, children: [] as unknown[], className: "", classes: new Set<string>(), attrs: {},
      hidden: false, disabled: false, title: "", type: "", value: "", id: "", _text: ""
    };
    node.classList = { add(name: string) { (node.classes as Set<string>).add(name); } };
    node.setAttribute = (key: string, value: string) => { (node.attrs as Record<string, string>)[key] = value; };
    node.getAttribute = (key: string) => (node.attrs as Record<string, string>)[key];
    node.focus = () => { activeElement = node; };
    node.selectionStart = 0;
    node.selectionEnd = 0;
    node.appendChild = (child: unknown) => { (node.children as unknown[]).push(child); return child; };
    node.addEventListener = (type: string, fn: () => void) => { (node.listeners as Record<string, () => void>)[type] = fn; };
    node.listeners = {};
    node.click = () => (node.listeners as { click?: () => void }).click?.();
    Object.defineProperty(node, "textContent", {
      get() {
        const children = node.children as Array<{ textContent: string }>;
        return children.length ? children.map(child => child.textContent).join("") : String(node._text);
      },
      set(value: string) {
        node._text = String(value);
        node.children = [];
      }
    });
    return node;
  }
  let activeElement: Record<string, unknown> | null = null;
  const ids: Record<string, ReturnType<typeof create>> = {
    standing: create("p"), status: create("p"), step: create("button"), stand: create("button"), page: create("main")
  };
  const mutedLines = () => {
    const found: string[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (node.className === "muted") found.push(String(node.textContent));
      for (const child of node.children as Array<Record<string, unknown>>) walk(child);
    };
    walk(ids.page);
    return found;
  };
  const buttons = () => {
    const found: Array<Record<string, unknown>> = [];
    const walk = (node: Record<string, unknown>) => {
      if (node.tag === "button") found.push(node);
      for (const child of node.children as Array<Record<string, unknown>>) walk(child);
    };
    walk(ids.page);
    return found;
  };
  const snapshot = {
    api: 1, launch: "launch-1", rev: 3,
    needs: [
      { id: "n1", kind: "blocker", room_id: "r1", subject_id: "B1", summary: "unused", actions: ["blocker.answer", "worker.remove"] },
      {
        id: "n3", kind: "held_worker", room_id: "r1", subject_id: "try-watch", summary: "try-watch is held",
        hold: { reason: "auth_required" }, actions: []
      },
      { id: "n2", kind: "lost_agent", room_id: "r2", subject_id: "codex:bbbb2222", summary: "unused", actions: [] },
      { id: "n4", kind: "held_worker", room_id: "r1", subject_id: "fixture-alpha", summary: "unused", actions: ["worker.restart"] }
    ],
    rooms: [
      { id: "r1", name: "alpha", state: "open", path: "/alpha", keeper: null,
        management_menu: [{ action: "room.delete", args: { room_id: "r1", name: "alpha" },
          label: "Delete", enabled: false, reason: "2 members" }],
        management_workers: [{ id: "fixture-stopped", desired: "stopped",
          menu: [{ action: "worker.remove", args: { room_id: "r1", worker_id: "fixture-stopped" },
            label: "Remove", enabled: true, effect: "Remove fixture-stopped" }] }],
        menu: [{ action: "room.invite", choices: [
          { label: "grok", args: { harness: "grok" }, enabled: true, reason: null },
          { label: "codex", args: { harness: "codex" }, enabled: false, reason: "Seat occupied" }
        ] }], agents: [
        { id: "codex:nothexone", harness: "antigravity", state: "idle", worker_id: "try-watch" },
        { id: "codex:nothextwo", harness: "codex", state: "idle" }
      ] },
      { id: "r2", name: "beta", state: "open", path: "/beta", keeper: null,
        management_menu: [{ action: "room.delete", args: { room_id: "r2", name: "beta" },
          label: "Delete", enabled: true, reason: null, effect: "Delete beta and its history" }], agents: [
        { id: "codex:bbbb2222", harness: "codex", state: "working" }
      ] }
    ],
    keepers: [{ alias: "keeper-a", harness: "claude", reachable: true, rooms: ["r1"] }],
    keeper_menu: [{ action: "keeper.open", label: "New keeper", choices: [
      { args: { harness: "claude" }, label: "Claude desktop", enabled: true, reason: null },
      { args: { harness: "codex" }, label: "Codex desktop", enabled: true, reason: null },
      { args: { harness: "antigravity" }, label: "Antigravity", enabled: false, reason: "No keeper inbox yet" }
    ] }]
  };
  let painted!: () => void;
  const paintedP = new Promise<void>(resolve => { painted = resolve; });
  let historyReady!: () => void;
  const historyP = new Promise<void>(resolve => { historyReady = resolve; });
  const historyUrls: string[] = [];
  let releaseStream!: () => void;
  const streamP = new Promise<void>(resolve => { releaseStream = resolve; });
  let updated!: () => void;
  const updatedP = new Promise<void>(resolve => { updated = resolve; });
  const context = vm.createContext({
    URLSearchParams, TextDecoder, console, setTimeout,
    sessionStorage: { getItem: () => "token" },
    document: {
      get activeElement() { return activeElement; },
      getElementById: (id: string) => ids[id] ?? null,
      createElement: create
    },
    fetch: async (url: string) => {
      if (url.includes("/snapshot")) {
        return {
          ok: true,
          json: async () => {
            setTimeout(painted, 0);
            return snapshot;
          }
        };
      }
      if (url.includes("/events")) {
        await streamP;
        const frame = `data: ${JSON.stringify({ api: 1, kind: "needs", rev: 4, payload: snapshot.needs })}\n\n`;
        const bytes = new TextEncoder().encode(frame);
        const queued: Uint8Array[] = [];
        let wake: (() => void) | null = null;
        let opened = false;
        (context as { deliverFrame?: (envelope: unknown) => void }).deliverFrame = (envelope: unknown) => {
          queued.push(new TextEncoder().encode(`data: ${JSON.stringify(envelope)}\n\n`));
          if (wake) {
            const resolve = wake;
            wake = null;
            resolve();
          }
        };
        return {
          ok: true,
          body: {
            getReader: () => ({
              async read() {
                if (!opened) {
                  opened = true;
                  return { done: false, value: bytes };
                }
                while (queued.length === 0) {
                  if (updated) {
                    const notify = updated;
                    updated = undefined as unknown as () => void;
                    queueMicrotask(notify);
                  }
                  await new Promise<void>(resolve => { wake = resolve; });
                }
                return { done: false, value: queued.shift() };
              }
            })
          }
        };
      }
      if (url.includes("/keepers/") && url.includes("/messages")) {
        historyUrls.push(url);
        return {
          ok: true,
          json: async () => ({
            messages: [{
              seq: 4, direction: "question", from: "human:operator:chat:1234abcd",
              body: "settled question", delivery: "refused"
            }]
          })
        };
      }
      if (url.includes("/messages")) {
        historyUrls.push(url);
        const body = url.includes("/rooms/r2/")
          ? [{ seq: 1, from: "codex:bbbb2222", body: "beta history" }]
          : [{ seq: 3, from: "codex:nothexone", body: "earlier reply" }];
        return {
          ok: true,
          json: async () => {
            queueMicrotask(historyReady);
            return { messages: body };
          }
        };
      }
      throw new Error(url);
    }
  });
  Object.assign(context, { globalThis: context });
  vm.runInContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  await paintedP;
  await historyP;
  expect(historyUrls.some(url => url.includes("/api/v1/rooms/r1/messages"))).toBe(true);
  const before = String(ids.page.textContent);
  expect(before).toContain("earlier reply");
  expect(before).not.toContain("No replies yet");
  (ids.step.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const nextRoom = String(ids.page.textContent);
  expect(nextRoom).toContain("beta history");
  expect(nextRoom).not.toContain("earlier reply");
  expect(nextRoom).not.toContain("codex:bbbb2222");
  expect(historyUrls.some(url => url.includes("/api/v1/rooms/r2/messages"))).toBe(true);
  (ids.step.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(String(ids.page.textContent)).toContain("earlier reply");
  expect(String(ids.page.textContent)).not.toContain("beta history");
  expect(before).toContain("codex nothexo · idle");
  expect(before).toContain("codex nothext");
  expect(before).toContain("codex nothexo · alpha is held: auth_required");
  expect(before).toContain("codex · beta is lost");
  expect(before).not.toContain("try-watch");
  expect(before).not.toContain("antigravity");
  expect(before).not.toMatch(/codex [0-9a-f]/);
  const titles: string[] = [];
  const walkTitles = (node: Record<string, unknown>) => {
    if (typeof node.title === "string" && node.title) titles.push(node.title);
    for (const child of node.children as Array<Record<string, unknown>>) walkTitles(child);
  };
  walkTitles(ids.page);
  expect(titles).toContain("codex:nothexone");
  expect(titles).toContain("codex:nothextwo");
  expect(before).not.toContain("codex:nothexone");
  expect(before).not.toContain("codex:bbbb2222");
  const answer = () => buttons().find(button => button.textContent === "blocker.answer");
  const remove = () => buttons().find(button => button.textContent === "worker.remove");
  const restart = () => buttons().find(button => button.textContent === "Restart fixture-alpha");
  expect(answer()?.disabled).toBe(true);
  expect(remove()?.disabled).toBe(true);
  expect(restart()?.disabled).toBe(true);
  expect(buttons().find(button => button.textContent === "grok")?.disabled).toBe(true);
  expect(String(ids.page.textContent)).not.toContain("worker.restart");
  const controls = (tag: string) => {
    const found: Array<Record<string, unknown>> = [];
    const walk = (node: Record<string, unknown>) => {
      if (node.tag === tag) found.push(node);
      for (const child of node.children as Array<Record<string, unknown>>) walk(child);
    };
    walk(ids.page);
    return found;
  };
  expect(controls("select").length).toBe(1);
  expect(String(ids.page.textContent)).toContain("Room");
  expect(String(ids.page.textContent)).toContain("keeper-a");
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);
  const portal = context.RoomsPortal as {
    actions?: () => Array<{ name: string; confirm: boolean }>;
    act?: (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => Promise<unknown>;
  };
  portal.actions = () => [
    { name: "blocker.answer", confirm: false },
    { name: "room.message", confirm: false },
    { name: "keeper.message", confirm: false },
    { name: "worker.restart", confirm: true },
    { name: "room.invite", confirm: false },
    { name: "keeper.open", confirm: false },
    { name: "room.delete", confirm: true },
    { name: "worker.remove", confirm: true }
  ];
  portal.act = async () => ({ ok: true });
  releaseStream();
  await updatedP;
  expect(answer()?.disabled).toBe(false);
  expect(remove()?.disabled).toBe(true);
  expect(restart()?.disabled).toBe(false);
  const prompts: string[] = [];
  (context as { window?: { confirm: (text: string) => boolean } }).window = {
    confirm: (text: string) => { prompts.push(text); return false; }
  };
  (restart()?.listeners as { click: () => void }).click();
  expect(prompts).toEqual(["Restart fixture-alpha?"]);
  const after = String(ids.page.textContent);
  expect(after).not.toMatch(/codex [0-9a-f]/);
  expect(after).toContain("codex · beta is lost");
  expect(after).not.toContain("try-watch");
  const calls: Array<{ name: string; args: Record<string, unknown>; options: Record<string, unknown> }> = [];
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "queued" }, request_id: "req-1" };
  };
  const toggle = controls("input").find(node => node.type === "checkbox")!;
  expect(toggle.checked).toBe(false);
  const restrictedLabel = () => controls("label").find(node => node.className === "invite-mode");
  expect(restrictedLabel()?.textContent).toBe("Restricted");
  expect((restrictedLabel()?.children as unknown[])[0]).toBe(toggle);
  expect(String(ids.page.textContent)).toContain("Starts a worker that can spend tokens and run tools.");
  expect(String(ids.page.textContent)).toContain("Add:");
  expect(buttons().find(button => button.textContent === "codex · Seat occupied")?.disabled).toBe(true);
  toggle.checked = true;
  (toggle.listeners as { change: () => void }).change();
  expect(restrictedLabel()?.textContent).toBe("Restricted");
  expect(String(ids.page.textContent)).toContain("Tools that need permission are refused.");
  const invite = buttons().find(button => button.textContent === "grok")!;
  expect(invite.disabled).toBe(false);
  (invite.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.shift()).toEqual({ name: "room.invite", args: { room_id: "r1", harness: "grok", restricted: true }, options: {} });
  expect(prompts).toEqual(["Restart fixture-alpha?"]);
  expect(buttons().find(button => button.textContent === "Delete · 2 members")?.disabled).toBe(true);
  (buttons().find(button => button.textContent === "Remove")!.listeners as { click: () => void }).click();
  expect(calls).toHaveLength(0);
  (buttons().find(button => button.textContent === "Remove fixture-stopped")!.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.shift()).toEqual({
    name: "worker.remove", args: { room_id: "r1", worker_id: "fixture-stopped" }, options: { confirmed: true }
  });
  expect(prompts).toEqual(["Restart fixture-alpha?"]);
  // New keeper is one line until it is opened; the name and the app are all it asks.
  const newKeeper = () => buttons().find(button => (button.attrs as Record<string, string>)["aria-label"] === "New keeper")!;
  expect(newKeeper().textContent).toBe("+ New keeper");
  expect(controls("input").some(node => node.type === "text")).toBe(false);
  (newKeeper().listeners as { click: () => void }).click();
  const cancelKeeper = buttons().find(button => button.textContent === "Cancel")!;
  (cancelKeeper.listeners as { click: () => void }).click();
  expect((newKeeper().attrs as Record<string, string>)["aria-expanded"]).toBe("false");
  expect(activeElement).toBe(newKeeper());
  (newKeeper().listeners as { click: () => void }).click();
  const nameBox = () => controls("input").find(node => node.type === "text")!;
  const app = (label: string) => buttons().find(button => button.textContent === label)!;
  expect(app("Claude desktop").disabled).toBe(true);
  expect(app("Antigravity").disabled).toBe(true);
  nameBox().value = "keeper-a";
  (nameBox().listeners as { input: () => void }).input();
  expect(app("Claude desktop").disabled).toBe(true);
  expect(String(ids.page.textContent)).toContain("keeper-a is already registered");
  nameBox().value = "Night-Keeper";
  (nameBox().listeners as { input: () => void }).input();
  expect(app("Antigravity").disabled).toBe(true);
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { alias: "night-keeper", harness: "codex", app: "Codex", opened: false, reason: "over SSH",
      line: "Use the rooms-keeper skill. Run: rooms keeper register night-keeper" } };
  };
  (app("Codex desktop").listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.shift()).toEqual({ name: "keeper.open", args: { alias: "night-keeper", harness: "codex" }, options: undefined });
  expect(String(ids.page.textContent)).toContain("Use the rooms-keeper skill. Run: rooms keeper register night-keeper");
  expect(String(ids.page.textContent)).toContain("night-keeper · waiting to register");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "queued" }, request_id: "req-1" };
  };
  (newKeeper().listeners as { click: () => void }).click();
  expect(newKeeper().textContent).toBe("+ New keeper");
  const draftBox = () => {
    const box = controls("textarea").find(node => typeof (node.listeners as { input?: unknown }).input === "function");
    if (!box) throw new Error("compose draft missing");
    return box;
  };
  const choose = (value: string) => {
    const select = controls("select")[0];
    select.value = value;
    (select.listeners as { change: () => void }).change();
  };
  const typing = draftBox();
  typing.value = "hello";
  (typing.listeners as { input: () => void }).input();
  typing.selectionStart = 2;
  typing.selectionEnd = 2;
  (typing.focus as () => void)();
  (context as { deliverFrame: (envelope: unknown) => void }).deliverFrame({
    api: 1, kind: "needs", rev: 5, payload: snapshot.needs
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const focused = (context.document as { activeElement: Record<string, unknown> }).activeElement;
  expect((focused.getAttribute as (name: string) => string)("aria-label")).toBe("Message");
  expect(focused.value).toBe("hello");
  expect(focused.selectionStart).toBe(2);
  focused.value = "heXllo";
  (focused.listeners as { input: () => void }).input();
  expect(draftBox().value).toBe("heXllo");
  const typeAndSend = async (body: string, modifiers: Record<string, unknown> = {}) => {
    const draft = draftBox();
    draft.value = body;
    (draft.listeners as { input: () => void }).input();
    const send = buttons().find(button => button.textContent === "Send");
    expect(send?.disabled).toBe(false);
    const preventDefault = vi.fn();
    (draft.listeners as { keydown: (event: unknown) => void }).keydown({ key: "Enter", ...modifiers, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  const blank = draftBox();
  blank.value = "   ";
  (blank.listeners as { input: () => void }).input();
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls).toEqual([]);
  expect(String(ids.page.textContent)).toContain("Write a message before sending.");
  expect(draftBox().value).toBe("   ");
  await typeAndSend("note for the room");
  expect(calls).toEqual([{
    name: "room.message",
    args: { room_id: "r1", body: "note for the room" },
    options: {}
  }]);
  expect(String(ids.page.textContent)).not.toContain("note for the room");
  expect(String(ids.page.textContent)).toContain("Not confirmed: check the room before sending again");
  expect(draftBox().value).toBe("note for the room");
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(false);
  choose("keeper:keeper-a");
  expect(draftBox().value).toBe("");
  choose("room");
  expect(draftBox().value).toBe("note for the room");
  choose("member:codex:nothexone");
  await typeAndSend("note for one member", { metaKey: true });
  expect(calls[1]).toEqual({
    name: "room.message",
    args: { room_id: "r1", body: "note for one member", to_agent_id: "codex:nothexone" },
    options: {}
  });
  choose("keeper:keeper-a");
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(mutedLines()).toContain("#4 question · operator · refused");
  expect(String(ids.page.textContent)).toContain("settled question");
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);
  expect(buttons().find(button => button.textContent === "Send")?.title).toBe("This keeper has no inbox.");
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls).toHaveLength(2);
  const gated = (context.lensConnection as { state: { keepers: Map<string, { inbox?: string }> } }).state.keepers.get("keeper-a");
  if (!gated) throw new Error("keeper missing");
  gated.inbox = "inbox-a";
  choose("keeper:keeper-a");
  await typeAndSend("note for the keeper", { ctrlKey: true });
  expect(calls[2]).toEqual({
    name: "keeper.message",
    args: { alias: "keeper-a", body: "note for the keeper" },
    options: {}
  });
  expect(String(ids.page.textContent)).not.toContain("note for the keeper");
  expect(String(ids.page.textContent)).toContain("Sent · waiting for delivery");
  expect(draftBox().value).toBe("");
  (context as { deliverFrame: (envelope: unknown) => void }).deliverFrame({
    api: 1, kind: "keeper_message", rev: 6,
    payload: {
      alias: "keeper-a",
      message: {
        seq: 7, direction: "question", from: "human:operator:chat:1234abcd",
        body: "streamed question", delivery: null, inbox: "inbox-a"
      }
    }
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const streamed = mutedLines().find(line => line.includes("streamed question") || line.includes("#7"));
  expect(streamed).toBe("#7 question · operator");
  expect(String(ids.page.textContent)).toContain("streamed question");
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls).toHaveLength(3);
  const keeperDraft = draftBox();
  keeperDraft.value = "inbox words";
  (keeperDraft.listeners as { input: () => void }).input();
  (keeperDraft.focus as () => void)();
  const inboxId = (keeperDraft.getAttribute as (name: string) => string)("data-focus-id");
  gated.inbox = "inbox-next";
  (context as { deliverFrame: (envelope: unknown) => void }).deliverFrame({
    api: 1, kind: "needs", rev: 7, payload: snapshot.needs
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const replaced = draftBox();
  expect((replaced.getAttribute as (name: string) => string)("data-focus-id")).not.toBe(inboxId);
  expect((context.document as { activeElement: unknown }).activeElement).not.toBe(replaced);
  gated.inbox = "inbox-a";
  const lensState = (context.lensConnection as {
    state: { keepers: Map<string, { alias: string; inbox?: string }>; drafts: Record<string, string> };
  }).state;
  lensState.keepers.set("keeper-b", { alias: "keeper-b", inbox: "inbox-b" });
  choose("keeper:keeper-b");
  const privateDraft = draftBox();
  privateDraft.value = "private words";
  (privateDraft.listeners as { input: () => void }).input();
  (privateDraft.focus as () => void)();
  const privateId = (privateDraft.getAttribute as (name: string) => string)("data-focus-id");
  (context as { deliverFrame: (envelope: unknown) => void }).deliverFrame({
    api: 1, kind: "removed", rev: 8, payload: { kind: "keeper", id: "keeper-b" }
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const roomDraft = draftBox();
  expect((roomDraft.getAttribute as (name: string) => string)("data-focus-id")).not.toBe(privateId);
  expect((context.document as { activeElement: unknown }).activeElement).not.toBe(roomDraft);
  expect(roomDraft.value).not.toBe("private words");
  expect(lensState.drafts[privateId]).toBe("private words");
  choose("room");
  const again = draftBox();
  again.value = "second room note";
  (again.listeners as { input: () => void }).input();
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(false);
  let finishFlight: (value: unknown) => void = () => {};
  portal.act = (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return new Promise(resolve => { finishFlight = resolve; });
  };
  const sent = calls.length;
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  expect(calls.length).toBe(sent + 1);
  const edited = draftBox();
  edited.value = "edited while sending";
  (edited.listeners as { input: () => void }).input();
  finishFlight({ ok: true, result: { delivery_status: "delivered" }, request_id: "req-2" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("edited while sending");
  expect(String(ids.page.textContent)).toContain("Not confirmed: check the room before sending again");
  const link = context.lensConnection as {
    state: {
      composeTarget: string;
      drafts: Record<string, string>;
      rooms: Map<string, { agents: Array<{ id: string }> }>;
      keepers: Map<string, { alias?: string; inbox?: string }>;
    };
    messages: (roomId: string) => unknown[];
    keeperMessages?: (alias: string) => unknown[];
    closeKeeperMessages?: (alias: string) => void;
    stop: () => void;
  };
  const roomThread: Array<Record<string, unknown>> = [
    { seq: 8, from: "human:operator:chat:1234abcd", body: "room reply" }
  ];
  const keeperThread: Array<Record<string, unknown>> = [
    { seq: 5, direction: "question", from: "human:operator:chat:1234abcd", body: "open question", delivery: null },
    { seq: 4, direction: "question", from: "human:operator:chat:1234abcd", body: "settled question", delivery: "refused" },
    { seq: 2, alias: "keeper-a", direction: "reply", from: "human:operator:chat:1234abcd", body: "keeper reply", delivery: "delivered" }
  ];
  link.messages = () => roomThread;
  link.keeperMessages = () => keeperThread;
  choose("room");
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  const roomView = String(ids.page.textContent);
  expect(roomView).toContain("#8 operator");
  expect(roomView).toContain("room reply");
  expect(roomView).not.toContain("human:operator:chat:1234abcd");
  const closed: string[] = [];
  link.closeKeeperMessages = (alias: string) => { closed.push(alias); };
  choose("keeper:keeper-a");
  expect(closed).toEqual([]);
  link.state.keepers.set("keeper-b", { alias: "keeper-b", inbox: "inbox-b" });
  choose("keeper:keeper-b");
  expect(closed).toEqual(["keeper-a"]);
  (ids.stand.listeners as { click: () => void }).click();
  expect(closed).toEqual(["keeper-a", "keeper-b"]);
  (ids.stand.listeners as { click: () => void }).click();
  const keeperView = String(ids.page.textContent);
  expect(keeperView).toContain("#2 reply · operator");
  expect(mutedLines()).toContain("#5 question · operator");
  expect(mutedLines()).toContain("#4 question · operator · refused");
  expect(mutedLines()).not.toContain("#2 reply · operator · delivered");
  expect(keeperView).toContain("keeper reply");
  expect(keeperView).not.toContain("human:operator:chat:1234abcd");

  choose("room");
  portal.act = async () => ({ ok: true, result: { delivery_status: "refused" }, request_id: "req-refused" });
  await typeAndSend("only draft");
  expect(draftBox().value).toBe("only draft");
  expect(String(ids.page.textContent)).toContain("Not confirmed: check the room before sending again");
  portal.act = async () => ({ ok: true, result: { delivery_status: "held" }, request_id: "req-held" });
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("only draft");
  expect(String(ids.page.textContent)).toContain("Not confirmed: check the room before sending again");

  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "held", event_seq: 40 }, request_id: "req-posted-held" };
  };
  await typeAndSend("posted held");
  expect(draftBox().value).toBe("");
  expect(String(ids.page.textContent)).toContain("Posted · delivery held");
  expect(String(ids.page.textContent)).not.toContain("not sent");
  const postedHeld = calls.length;
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.length).toBe(postedHeld);
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "refused", event_seq: 41 }, request_id: "req-posted-room" };
  };
  await typeAndSend("posted to the room");
  expect(draftBox().value).toBe("");
  expect(String(ids.page.textContent)).toContain("Posted · no recipient was woken");
  choose("member:codex:nothexone");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "refused", event_seq: 42 }, request_id: "req-posted-member" };
  };
  await typeAndSend("posted to one member");
  expect(draftBox().value).toBe("");
  expect(String(ids.page.textContent)).toContain("Posted · recipient not woken");
  choose("keeper:keeper-a");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "refused" }, request_id: "req-keeper-refused" };
  };
  await typeAndSend("keeper stayed");
  expect(draftBox().value).toBe("keeper stayed");
  expect(String(ids.page.textContent)).toContain("Not sent: the keeper could not be reached");
  expect(String(ids.page.textContent)).not.toContain("Posted");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "held" }, request_id: "req-keeper-held" };
  };
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("keeper stayed");
  expect(String(ids.page.textContent)).toContain("Not confirmed: check the conversation before sending again");
  choose("room");

  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: false, retry: true, request_id: "req-retry", code: "unreachable", message: "unreachable" };
  };
  await typeAndSend("retry me");
  expect(calls.at(-1)?.options).toEqual({});
  const retried = draftBox();
  retried.value = "retry me edited";
  (retried.listeners as { input: () => void }).input();
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.at(-1)?.args).toEqual({ room_id: "r1", body: "retry me edited" });
  expect(calls.at(-1)?.options).toEqual({});
  choose("member:codex:nothextwo");
  await typeAndSend("retry me edited");
  expect(calls.at(-1)?.args).toEqual({ room_id: "r1", body: "retry me edited", to_agent_id: "codex:nothextwo" });
  expect(calls.at(-1)?.options).toEqual({});

  choose("room");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: false, code: "uncertain", retry: true, request_id: "req-uncertain", message: "uncertain" };
  };
  await typeAndSend("uncertain draft");
  expect(draftBox().value).toBe("uncertain draft");
  await typeAndSend("uncertain draft");
  expect(calls.at(-1)?.options).toEqual({ requestId: "req-uncertain" });
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: false, code: "retry_expired" };
  };
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.at(-1)?.options).toEqual({ requestId: "req-uncertain" });
  expect(draftBox().value).toBe("uncertain draft");
  expect(String(ids.page.textContent)).toContain("Check the conversation before sending again.");
  await typeAndSend("uncertain draft");
  expect(calls.at(-1)?.options).toEqual({});

  choose("room");
  let finishLate: (value: unknown) => void = () => {};
  portal.act = (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return new Promise(resolve => { finishLate = resolve; });
  };
  const lateDraft = draftBox();
  lateDraft.value = "room one pending";
  (lateDraft.listeners as { input: () => void }).input();
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  const during = draftBox();
  during.value = "typed during send";
  (during.listeners as { input: () => void }).input();
  (ids.step.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(String(ids.page.textContent)).not.toContain("typed during send");
  const betaDraft = draftBox();
  betaDraft.value = "beta pending";
  (betaDraft.listeners as { input: () => void }).input();
  finishLate({ ok: true, result: { delivery_status: "delivered" }, request_id: "req-late" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("beta pending");
  (ids.step.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("typed during send");
  expect(String(ids.page.textContent)).not.toContain("beta pending");

  const view = link.state;
  view.composeTarget = "member:codex:nothexone";
  const alpha = view.rooms.get("r1");
  if (!alpha) throw new Error("room r1 missing");
  alpha.agents = alpha.agents.filter(agent => agent.id !== "codex:nothexone");
  view.drafts["r1:room"] = "still for the room";
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  expect(view.composeTarget).toBe("room");
  expect(controls("select")[0]?.value).toBe("room");
  expect(String(controls("select")[0]?.textContent)).not.toContain("codex:nothexone");
  expect(draftBox().value).toBe("still for the room");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "queued" }, request_id: "req-visible" };
  };
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.at(-1)).toEqual({
    name: "room.message",
    args: { room_id: "r1", body: "still for the room" },
    options: {}
  });

  const keeper = view.keepers.get("keeper-a");
  if (!keeper) throw new Error("keeper missing");
  keeper.inbox = "inbox-a";
  view.composeTarget = "keeper:keeper-a";
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: false, retry: true, request_id: "req-inbox", code: "unreachable", message: "unreachable" };
  };
  await typeAndSend("alias draft");
  expect(calls.at(-1)?.options).toEqual({});
  keeper.inbox = "inbox-b";
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  expect(view.composeTarget).toBe("keeper:keeper-a");
  expect(draftBox().value).toBe("");
  await typeAndSend("alias draft");
  expect(calls.at(-1)?.args).toEqual({ alias: "keeper-a", body: "alias draft" });
  expect(calls.at(-1)?.options).toEqual({});
  let finishKeeper: (value: unknown) => void = () => {};
  portal.act = (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return new Promise(resolve => { finishKeeper = resolve; });
  };
  const pendingKeeper = draftBox();
  pendingKeeper.value = "keeper pending";
  (pendingKeeper.listeners as { input: () => void }).input();
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  const editedKeeper = draftBox();
  editedKeeper.value = "keeper pending edited";
  (editedKeeper.listeners as { input: () => void }).input();
  finishKeeper({ ok: true, result: { delivery_status: "queued" }, request_id: "req-keeper-queued" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("keeper pending edited");
  expect(String(ids.page.textContent)).toContain("Sent · waiting for delivery");
  portal.act = async (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return { ok: true, result: { delivery_status: "queued", request_id: "kp-echo" }, request_id: "req-outer" };
  };
  await typeAndSend("echo me");
  expect(String(ids.page.textContent)).toContain("Sent · waiting for delivery");
  expect(draftBox().value).toBe("");
  const showKeeper = () => {
    (ids.stand.listeners as { click: () => void }).click();
    (ids.stand.listeners as { click: () => void }).click();
  };
  keeperThread.push({
    seq: 12, direction: "reply", request_id: "kp-other", inbox: "inbox-b",
    from: "claude:keeper", body: "other reply", delivery: null
  });
  showKeeper();
  expect(String(ids.page.textContent)).toContain("other reply");
  expect(String(ids.page.textContent)).toContain("Sent · waiting for delivery");
  expect(ids.status.textContent).toBe("Sent · waiting for delivery");
  keeperThread.push({
    seq: 13, direction: "reply", request_id: "kp-echo", inbox: "inbox-other",
    from: "claude:keeper", body: "old inbox reply", delivery: null
  });
  showKeeper();
  expect(String(ids.page.textContent)).toContain("Sent · waiting for delivery");
  keeperThread.push({
    seq: 14, direction: "reply", request_id: "kp-echo", inbox: "inbox-b",
    from: "claude:keeper", body: "keeper echo", delivery: null
  });
  showKeeper();
  expect(String(ids.page.textContent)).toContain("keeper echo");
  expect(String(ids.page.textContent)).not.toContain("waiting for delivery");
  expect(ids.status.textContent).toBe("Sent");
  const echoedKeeper = draftBox();
  echoedKeeper.value = "echo me";
  (echoedKeeper.listeners as { input: () => void }).input();
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);

  view.composeTarget = "keeper:gone";
  view.keepers.delete("keeper-a");
  view.drafts["r1:room"] = "after the keeper left";
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  expect(view.composeTarget).toBe("room");
  expect(controls("select")[0]?.value).toBe("room");
  expect(String(controls("select")[0]?.textContent)).not.toContain("keeper-a");
  expect(draftBox().value).toBe("after the keeper left");

  choose("room");
  let finishQueued: (value: unknown) => void = () => {};
  portal.act = (name: string, args: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push({ name, args, options });
    return new Promise(resolve => { finishQueued = resolve; });
  };
  const queuedDraft = draftBox();
  queuedDraft.value = "queued once";
  (queuedDraft.listeners as { input: () => void }).input();
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  const duringQueue = draftBox();
  duringQueue.value = "queued once more";
  (duringQueue.listeners as { input: () => void }).input();
  finishQueued({ ok: true, result: { delivery_status: "queued", event_seq: 9 }, request_id: "req-queued-edit" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(draftBox().value).toBe("queued once more");
  const restored = draftBox();
  restored.value = "queued once";
  (restored.listeners as { input: () => void }).input();
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);
  const beforeRestore = calls.length;
  (buttons().find(button => button.textContent === "Send")?.listeners as { click: () => void }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls.length).toBe(beforeRestore);
  expect(String(ids.page.textContent)).toContain("Posted · queued at send");
  expect(ids.status.textContent).toBe("Posted · queued at send");
  roomThread.push({ seq: 10, from: "codex:nothextwo", body: "later room row" });
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  expect(String(ids.page.textContent)).toContain("later room row");
  expect(String(ids.page.textContent)).toContain("Posted · queued at send");
  expect(ids.status.textContent).toBe("Posted · queued at send");
  roomThread.push({ seq: 9, from: "human:operator:chat:1234abcd", body: "the posted event" });
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  expect(String(ids.page.textContent)).toContain("the posted event");
  expect(String(ids.page.textContent)).not.toContain("queued at send");
  expect(ids.status.textContent).toBe("Posted");
  expect(buttons().find(button => button.textContent === "Send")?.disabled).toBe(true);

  choose("member:codex:nothextwo");
  portal.act = async () => ({ ok: true, result: { delivery_status: "queued", event_seq: 40 } });
  await typeAndSend("member post");
  expect(ids.status.textContent).toBe("Posted · queued at send");
  choose("room");
  portal.act = async () => ({ ok: true, result: { delivery_status: "queued", event_seq: 41 } });
  await typeAndSend("room post");
  expect(ids.status.textContent).toBe("Posted · queued at send");
  roomThread.push({ seq: 40, from: "codex:nothextwo", body: "member event" });
  choose("member:codex:nothextwo");
  expect(String(ids.page.textContent)).toContain("member event");
  expect(mutedLines()).toContain("Posted");
  expect(mutedLines()).not.toContain("Posted · queued at send");
  expect(ids.status.textContent).toBe("Posted · queued at send");
  choose("room");
  expect(mutedLines()).toContain("Posted · queued at send");

  view.keepers.set("keeper-a", { alias: "keeper-a", inbox: "inbox-a" });
  view.keepers.set("keeper-b", { alias: "keeper-b", inbox: "inbox-b" });
  view.composeTarget = "keeper:keeper-a";
  (ids.stand.listeners as { click: () => void }).click();
  (ids.stand.listeners as { click: () => void }).click();
  portal.act = async () => ({ ok: true, result: { delivery_status: "queued", request_id: "kp-a" } });
  await typeAndSend("question a");
  expect(ids.status.textContent).toBe("Sent · waiting for delivery");
  choose("keeper:keeper-b");
  portal.act = async () => ({ ok: true, result: { delivery_status: "queued", request_id: "kp-b" } });
  await typeAndSend("question b");
  expect(ids.status.textContent).toBe("Sent · waiting for delivery");
  keeperThread.push({
    seq: 30, direction: "reply", request_id: "kp-a", inbox: "inbox-a",
    from: "claude:keeper", body: "reply a", delivery: null
  });
  choose("keeper:keeper-a");
  expect(String(ids.page.textContent)).toContain("reply a");
  expect(mutedLines()).toContain("Sent");
  expect(mutedLines()).not.toContain("Sent · waiting for delivery");
  expect(ids.status.textContent).toBe("Sent · waiting for delivery");
  choose("keeper:keeper-b");
  expect(mutedLines()).toContain("Sent · waiting for delivery");
  // Redrawing the overview keeps focus on the replacement action, so a
  // keyboard user can confirm in place even after a stream update.
  (ids.stand.listeners as { click: () => void }).click();
  const deleteBeta = buttons().find(button => button.textContent === "Delete")!;
  (deleteBeta.focus as () => void)();
  (deleteBeta.listeners as { click: () => void }).click();
  const confirmBeta = () => buttons().find(button => button.textContent === "Delete beta and its history")!;
  const beforeUpdate = confirmBeta();
  expect(beforeUpdate).not.toBe(deleteBeta);
  expect(activeElement).toBe(beforeUpdate);
  (context as { deliverFrame: (envelope: unknown) => void }).deliverFrame({
    api: 1, kind: "needs", rev: 20, payload: snapshot.needs
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(confirmBeta()).not.toBe(beforeUpdate);
  expect(activeElement).toBe(confirmBeta());
  link.stop();
});

test("lens marks a switched-off button apart from one that can be pressed", () => {
  const css = fs.readFileSync(path.resolve("themes/lens/style.css"), "utf8");
  expect(css).toMatch(/button:disabled\s*\{[^}]*opacity:\s*0\.55;[^}]*border-style:\s*dashed;[^}]*\}/);
});

test("lens renders the bottom theme switcher, carries the open room and draft, and falls back to How things stand if gone", async () => {
  const makeNode = (tag: string) => {
    const node: Record<string, unknown> = {
      tag, children: [] as unknown[], className: "", attrs: {} as Record<string, string>,
      hidden: false, disabled: false, title: "", type: "", value: "", id: "", _text: "", listeners: {} as Record<string, () => void>
    };
    node.classList = { add(name: string) { node.className = `${String(node.className)} ${name}`.trim(); } };
    node.setAttribute = (key: string, value: string) => { (node.attrs as Record<string, string>)[key] = value; };
    node.getAttribute = (key: string) => (node.attrs as Record<string, string>)[key];
    node.focus = () => {};
    node.appendChild = (child: unknown) => { (node.children as unknown[]).push(child); return child; };
    node.addEventListener = (type: string, fn: () => void) => { (node.listeners as Record<string, () => void>)[type] = fn; };
    Object.defineProperty(node, "textContent", {
      get() {
        const kids = node.children as Array<{ textContent: string }>;
        return kids.length ? kids.map(child => child.textContent).join("") : String(node._text);
      },
      set(value: string) {
        node._text = String(value);
        node.children = [];
      }
    });
    return node;
  };
  const walk = (root: Record<string, unknown>): Array<Record<string, unknown>> =>
    [root, ...((root.children as Array<Record<string, unknown>>) || []).flatMap(walk)];

  const bootLens = async (handoff: Record<string, unknown> | null, busy = "") => {
    const ids: Record<string, Record<string, unknown>> = {
      standing: makeNode("p"),
      status: makeNode("p"),
      step: makeNode("button"),
      stand: makeNode("button"),
      page: makeNode("main"),
      "theme-bar": makeNode("footer")
    };
    const switched: Array<{ name: string; handoff: unknown }> = [];
    let emitChange: (next: unknown) => void = () => {};
    const state = {
      rooms: new Map([
        ["room-a", { id: "room-a", name: "alpha", state: "open", keeper: "desk", agents: [{ id: "claude:1a2b", harness: "claude", state: "idle" }] }],
        ["room-b", { id: "room-b", name: "beta", state: "open", keeper: null, agents: [] }]
      ]),
      archived_rooms: [],
      keepers: new Map([["desk", { alias: "desk", inbox: "inbox-1", reachable: true }]]),
      needs: [{ id: "b1", kind: "blocker", room_id: "room-a", subject_id: "B1", summary: "Pick one", actions: [] }]
    };
    const context = vm.createContext({
      document: {
        getElementById: (id: string) => ids[id] ?? null,
        createElement: makeNode,
        activeElement: null
      },
      window: { confirm: () => true },
      RoomsPortal: {
        bindComposerSend: () => {},
        memberLabel: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
        memberDetail: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
        needText: (n: { summary: string }) => n.summary,
        actions: () => [{ name: "room.message", confirm: false }],
        act: async () => ({ ok: true }),
        themes: () => [{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }],
        activeTheme: () => "lens",
        busyReason: () => busy,
        takeHandoff: () => handoff,
        switchTheme: async (name: string, saved: unknown) => {
          switched.push({ name, handoff: saved });
          return busy ? { ok: false, code: "busy", message: busy } : { ok: true, changed: true };
        },
        connect: (handlers: { onChange: (next: unknown) => void }) => {
          emitChange = handlers.onChange;
          return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
        }
      },
      Date, Map, Set, Array, Object, JSON, Promise, String, Number
    });
    vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
    vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
    emitChange(state);
    await new Promise(resolve => setImmediate(resolve));
    return { ids, switched, buttons: () => walk(ids["theme-bar"]!).filter(n => n.tag === "button") };
  };

  // Restores room-b + draft from handoff, displays "Theme: Orrery · Lens" with Lens active, and switches back to Orrery.
  const first = await bootLens({ roomId: "room-b", draft: "draft from orrery" });
  expect(first.ids["theme-bar"]!.hidden).toBe(false);
  expect(String(first.ids["theme-bar"]!.textContent)).toContain("Theme:");
  expect(String(first.ids["theme-bar"]!.textContent)).toContain("Orrery");
  expect(String(first.ids["theme-bar"]!.textContent)).toContain("Lens");
  expect(String(first.ids.page!.textContent)).toContain("beta");
  const orreryBtn = first.buttons().find(b => b.textContent === "Orrery")!;
  const lensBtn = first.buttons().find(b => b.textContent === "Lens")!;
  expect((lensBtn.attrs as Record<string, string>)["aria-pressed"]).toBe("true");
  expect(lensBtn.className).toBe("on");
  expect((orreryBtn.attrs as Record<string, string>)["aria-pressed"]).toBe("false");
  (orreryBtn.listeners as { click: () => void }).click();
  await new Promise(resolve => setImmediate(resolve));
  expect(first.switched).toEqual([{ name: "orrery", handoff: { roomId: "room-b", standing: false, draft: "draft from orrery" } }]);

  // Gone/archived room falls back to "How things stand".
  const gone = await bootLens({ roomId: "archived-room", draft: "drop me" });
  expect(String(gone.ids.page!.textContent)).toContain("How things stand");

  // Busy guard shows the reason next to the switcher.
  const busy = await bootLens(null, "Wait for the current action to finish before switching themes.");
  expect(String(busy.ids["theme-bar"]!.textContent)).toContain("Wait for the current action");
});

function createLensModelHarness(initialState: {
  rooms: Array<Record<string, unknown>>;
  keepers?: Array<Record<string, unknown>>;
  actions?: Array<{ name: string; confirm: boolean }>;
  act?: (name: string, args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
  memberLabel?: (m: Record<string, unknown> | string) => string;
}) {
  let activeElement: Record<string, unknown> | null = null;
  const docListeners: Record<string, Array<(event: unknown) => void>> = {};
  const makeNode = (tag: string) => {
    const node: Record<string, unknown> = {
      tag, children: [] as unknown[], className: "", attrs: {} as Record<string, string>,
      hidden: false, disabled: false, title: "", type: "", value: "", id: "", _text: "",
      listeners: {} as Record<string, (event?: unknown) => void>
    };
    node.classList = { add(name: string) { node.className = `${String(node.className)} ${name}`.trim(); } };
    node.setAttribute = (key: string, value: string) => { (node.attrs as Record<string, string>)[key] = value; };
    node.getAttribute = (key: string) => (node.attrs as Record<string, string>)[key];
    node.focus = () => { activeElement = node; };
    node.appendChild = (child: unknown) => { (node.children as unknown[]).push(child); return child; };
    node.addEventListener = (type: string, fn: (event?: unknown) => void) => {
      (node.listeners as Record<string, (event?: unknown) => void>)[type] = fn;
    };
    node.click = () => (node.listeners as { click?: () => void }).click?.();
    Object.defineProperty(node, "textContent", {
      get() {
        const kids = node.children as Array<{ textContent: string }>;
        return kids.length ? kids.map(child => child.textContent).join("") : String(node._text);
      },
      set(value: string) {
        node._text = String(value);
        node.children = [];
      }
    });
    return node;
  };
  const walk = (root: Record<string, unknown>): Array<Record<string, unknown>> =>
    [root, ...((root.children as Array<Record<string, unknown>>) || []).flatMap(walk)];

  const ids: Record<string, Record<string, unknown>> = {
    standing: makeNode("p"),
    status: makeNode("p"),
    step: makeNode("button"),
    stand: makeNode("button"),
    models: makeNode("button"),
    page: makeNode("main"),
    "theme-bar": makeNode("footer")
  };
  let actions = initialState.actions ?? [
    { name: "models.preview", confirm: false },
    { name: "models.apply", confirm: false },
    { name: "models.result", confirm: false },
    { name: "models.refresh", confirm: false }
  ];
  const calls: Array<{ name: string; args: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  let actImpl = initialState.act ?? (async () => ({ ok: true }));
  let labelImpl = initialState.memberLabel ?? ((m: Record<string, unknown> | string) =>
    typeof m === "string" ? m : String(m.display_name || m.id || "unknown"));

  const state = {
    rooms: new Map(initialState.rooms.map(r => [String(r.id), r])),
    archived_rooms: [],
    keepers: new Map((initialState.keepers ?? []).map(k => [String(k.alias), k])),
    needs: []
  };
  let emitChange: (next: unknown) => void = () => {};
  const context = vm.createContext({
    document: {
      get activeElement() { return activeElement; },
      getElementById: (id: string) => ids[id] ?? null,
      createElement: makeNode,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      }
    },
    window: { confirm: () => true },
    RoomsPortal: {
      bindComposerSend: () => {},
      memberLabel: (m: Record<string, unknown> | string) => labelImpl(m),
      memberDetail: (m: Record<string, unknown> | string) => (typeof m === "string" ? m : String(m.id || "")),
      needText: (n: { summary: string }) => n.summary,
      actions: () => actions,
      act: async (name: string, args: Record<string, unknown>, options?: Record<string, unknown>) => {
        calls.push({ name, args, options });
        return actImpl(name, args, options);
      },
      connect: (handlers: { onChange: (next: unknown) => void }) => {
        emitChange = handlers.onChange;
        return {
          state,
          messages: () => [],
          keeperMessages: () => [],
          loadMessages: async () => [],
          loadKeeperMessages: async () => [],
          closeKeeperMessages: () => {},
          stop: () => {}
        };
      }
    },
    Date, Map, Set, Array, Object, JSON, Promise, String, Number, Boolean
  });
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  emitChange(state);

  const flush = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
  };
  const allNodes = () => walk(ids.page!);
  const byFocus = (focusId: string) =>
    allNodes().find(n => (n.attrs as Record<string, string>)["data-focus-id"] === focusId) ?? null;
  const selectValue = (focusId: string, value: string) => {
    const node = byFocus(focusId);
    if (!node) throw new Error(`Select not found: ${focusId}`);
    node.value = value;
    (node.listeners as { change?: () => void }).change?.();
  };
  const clickFocus = (focusId: string) => {
    const node = byFocus(focusId);
    if (!node) throw new Error(`Button not found: ${focusId}`);
    if (node.disabled) return false;
    (node.listeners as { click?: () => void }).click?.();
    return true;
  };
  const pressEscape = () => {
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "Escape", preventDefault: () => {} });
    }
  };
  return {
    ids,
    state,
    calls,
    flush,
    allNodes,
    byFocus,
    selectValue,
    clickFocus,
    pressEscape,
    getActiveElement: () => activeElement,
    emitChange: () => emitChange(state),
    setActions: (next: Array<{ name: string; confirm: boolean }>) => { actions = next; emitChange(state); },
    setActionsSilent: (next: Array<{ name: string; confirm: boolean }>) => { actions = next; },
    setAct: (fn: (name: string, args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>) => { actImpl = fn; },
    setMemberLabel: (fn: (m: Record<string, unknown> | string) => string) => { labelImpl = fn; }
  };
}

function makeWorkerModel(overrides: Record<string, unknown> = {}) {
  return {
    worker_id: "w-1",
    supported: true,
    unsupported_reason: null,
    fence: "111111111111111111111111",
    thread: "gpt-alpha",
    thread_source: "observed",
    thread_effort: "low",
    configured: "gpt-alpha",
    configured_effort: "low",
    default_model: "gpt-alpha",
    choices: [
      {
        id: "gpt-alpha",
        label: "Alpha",
        applies_live: true,
        settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]
      },
      {
        id: "gpt-beta",
        label: "Beta",
        applies_live: true,
        settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]
      }
    ],
    catalog: {
      version: 1,
      digest: "digest-1",
      fetched_at: "2026-12-15T10:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: []
    },
    change: null,
    ...overrides
  };
}

test("lens model controls gate on catalogue capabilities, use stable identity and fresh fences across renames/reorders", async () => {
  const w1Model = makeWorkerModel({
    worker_id: "w-codex-1",
    fence: "aaaaaaaaaaaaaaaaaaaaaaaa",
    choices: [
      {
        id: "gpt-alpha",
        label: "Alpha",
        applies_live: true,
        settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]
      },
      {
        id: "gpt-beta",
        label: "Beta",
        applies_live: true,
        settings: [{ id: "effort", label: "Effort", writable: false, values: [{ id: "high", label: "High" }] }]
      },
      { id: "provider/non-live", label: "External Provider", applies_live: false }
    ],
    catalog: {
      version: 1,
      digest: "dig-1",
      fetched_at: "2026-12-15T10:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: false,
      reset_effort: false,
      settings: []
    }
  });
  const keeperModel = makeWorkerModel({
    worker_id: "w-keeper-1",
    fence: "cccccccccccccccccccccccc",
    thread: "claude-sonnet",
    configured: "claude-sonnet",
    choices: [
      { id: "claude-sonnet", label: "Sonnet", applies_live: true },
      { id: "claude-opus", label: "Opus", applies_live: true }
    ]
  });

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:a1", display_name: "First Label", harness: "codex", state: "idle", worker_id: "w-codex-1", model: w1Model },
        { id: "codex:ext", display_name: "External", harness: "codex", state: "idle", model: { supported: false, unsupported_reason: "External session", choices: [], fence: null } }
      ]
    }],
    keepers: [{
      alias: "desk",
      harness: "claude",
      inbox: "inbox-desk-1",
      server: { worker_id: "w-keeper-1", state: "idle" },
      model: keeperModel
    }],
    actions: []
  });

  // Catalogue missing: inline model editor keeps select and apply disabled and makes zero calls.
  expect(harness.clickFocus("model|open|member:r1:codex:a1")).toBe(true);
  const selDisabled = harness.byFocus("model|select|member:r1:codex:a1")!;
  expect(selDisabled.disabled).toBe(true);
  expect(harness.byFocus("model|apply|member:r1:codex:a1")!.disabled).toBe(true);
  const options = (selDisabled.children as Array<Record<string, unknown>>);
  expect(options.some(o => o.value === "__default__")).toBe(false); // reset_model: false
  const nonLiveOpt = options.find(o => o.value === "provider/non-live");
  expect(nonLiveOpt?.disabled).toBe(true);
  expect(String(nonLiveOpt?.textContent)).toContain("requires restart");
  expect(harness.calls).toHaveLength(0);

  // Enable preview only (no apply): preview succeeds, Apply stays disabled.
  let resolveSlowPreview: ((value: unknown) => void) | null = null;
  let previewCall = 0;
  harness.setAct(async (name, args) => {
    if (name === "models.preview") {
      previewCall += 1;
      if (previewCall === 1) {
        return new Promise(resolve => { resolveSlowPreview = resolve; });
      }
      const worker = (args.scope as { worker: string }).worker;
      return {
        ok: true,
        result: {
          confirmation: worker === "w-keeper-1" ? "2222222222222222" : "1111111111111111",
          targets: [{ worker, reason: null, timing: "next_turn" }]
        }
      };
    }
    return {
      ok: true,
      result: { id: "1111111111111111", results: [{ worker: (args.scope as { worker: string }).worker, status: "applied", error: null }] }
    };
  });
  harness.setActions([{ name: "models.preview", confirm: false }]);
  // Stage effort first (slow preview), then stage gpt-beta (where effort is not writable):
  // incompatible staged effort must be PRESERVED (never silently dropped!) until operator clicks Drop effort edit.
  harness.selectValue("model|effort|member:r1:codex:a1", "high");
  harness.selectValue("model|select|member:r1:codex:a1", "gpt-beta");
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Staged effort (high) is not supported for the selected model");
  expect(harness.byFocus("model|drop-effort|member:r1:codex:a1")).not.toBeNull();
  // Resolve stale first preview while conflict is active: stale slow preview must be discarded!
  resolveSlowPreview!({ ok: true, result: { confirmation: "9999999999999999", targets: [{ worker: "w-codex-1", reason: null, timing: "when_idle" }] } });
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).not.toContain("Preview ready");
  // Explicitly drop the incompatible effort edit -> triggers fresh preview for gpt-beta alone!
  expect(harness.clickFocus("model|drop-effort|member:r1:codex:a1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Preview ready · Next turn");
  // Effort select is omitted when gpt-beta marks effort writable: false!
  expect(harness.byFocus("model|effort|member:r1:codex:a1")).toBeNull();
  expect(harness.byFocus("model|apply|member:r1:codex:a1")!.disabled).toBe(true);

  // Rename label & reorder room agents via SSE without changing fence: draft remains bound to stable rowId!
  harness.setActions([
    { name: "models.preview", confirm: false },
    { name: "models.apply", confirm: false }
  ]);
  const r1 = harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> };
  r1.agents = [r1.agents[1]!, { ...r1.agents[0]!, display_name: "Renamed Label" }];
  harness.emitChange();
  await harness.flush();

  expect(harness.clickFocus("model|apply|member:r1:codex:a1")).toBe(true);
  await harness.flush();
  const applyCall = harness.calls.find(c => c.name === "models.apply");
  expect(applyCall?.args).toEqual({
    scope: { worker: "w-codex-1" },
    edit: {
      model: "gpt-beta",
      expected: { worker_id: "w-codex-1", fence: "aaaaaaaaaaaaaaaaaaaaaaaa", room_id: "r1" }
    },
    confirmation: "1111111111111111"
  });
  expect(String(harness.ids.page!.textContent)).toContain("Applied");

  // Escape closes inline editor and restores focus to its opener.
  harness.pressEscape();
  expect(harness.byFocus("model|select|member:r1:codex:a1")).toBeNull();
  expect((harness.getActiveElement()?.attrs as Record<string, string>)?.["data-focus-id"]).toBe("model|open|member:r1:codex:a1");

  // Server-run keeper under How things stand uses keeper_inbox in expected fence.
  (harness.ids.stand!.listeners as { click: () => void }).click();
  expect(harness.clickFocus("model|open|keeper:desk:inbox-desk-1")).toBe(true);
  harness.selectValue("model|select|keeper:desk:inbox-desk-1", "claude-opus");
  await harness.flush();
  expect(harness.calls.at(-1)).toMatchObject({
    name: "models.preview",
    args: {
      scope: { worker: "w-keeper-1" },
      edit: {
        model: "claude-opus",
        expected: { worker_id: "w-keeper-1", fence: "cccccccccccccccccccccccc", keeper_inbox: "inbox-desk-1" }
      }
    }
  });
});

test("lens blocks mixed unsupported groups, disjoint choices, and mixed effort while keeping supported individual rows editable", async () => {
  const failedCatalog = makeWorkerModel({
    worker_id: "w-claude-fail",
    fence: "dddddddddddddddddddddddd",
    catalog: {
      version: 1,
      digest: "dig-fail",
      fetched_at: "2026-12-15T10:00:00.000Z",
      refresh_status: "failed",
      refresh_error: "network error. Showing last known catalog.",
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: []
    },
    choices: []
  });

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        // codex: mixed managed + external -> group blocked, w-codex-1 individual editable!
        { id: "codex:m1", harness: "codex", state: "idle", worker_id: "w-codex-1", model: makeWorkerModel({ worker_id: "w-codex-1", fence: "111111111111111111111111" }) },
        { id: "codex:ext1", harness: "codex", state: "idle", model: { supported: false, unsupported_reason: "External session", choices: [], fence: null } },
        // claude: mixed fresh + failed catalog -> group blocked, failed row offers Refresh catalog!
        { id: "claude:ok", harness: "claude", state: "idle", worker_id: "w-claude-ok", model: makeWorkerModel({ worker_id: "w-claude-ok", fence: "222222222222222222222222" }) },
        { id: "claude:fail", harness: "claude", state: "idle", worker_id: "w-claude-fail", model: failedCatalog },
        // grok: 2 managed workers with disjoint models and reset_model: false -> group model blocked!
        {
          id: "grok:g1", harness: "grok", state: "idle", worker_id: "w-grok-1",
          model: makeWorkerModel({
            worker_id: "w-grok-1", fence: "333333333333333333333333",
            choices: [{ id: "grok-a", label: "Grok A", applies_live: true }],
            catalog: { version: 1, digest: "dg1", fetched_at: "2026-12-15T10:00:00.000Z", refresh_status: "fresh", refresh_error: null, refresh_mode: "unsupported", timing: "next_turn", reset_model: false, reset_effort: false, settings: [] }
          })
        },
        {
          id: "grok:g2", harness: "grok", state: "idle", worker_id: "w-grok-2",
          model: makeWorkerModel({
            worker_id: "w-grok-2", fence: "444444444444444444444444",
            choices: [{ id: "grok-b", label: "Grok B", applies_live: true }],
            catalog: { version: 1, digest: "dg2", fetched_at: "2026-12-15T10:00:00.000Z", refresh_status: "fresh", refresh_error: null, refresh_mode: "unsupported", timing: "next_turn", reset_model: false, reset_effort: false, settings: [] }
          })
        },
        // opencode: common model, but only one has writable effort -> group model enabled, group effort blocked!
        {
          id: "opencode:o1", harness: "opencode", state: "idle", worker_id: "w-oc-1",
          model: makeWorkerModel({
            worker_id: "w-oc-1", fence: "555555555555555555555555",
            choices: [{ id: "shared-m", label: "Shared", applies_live: true, settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "high", label: "High" }] }] }]
          })
        },
        {
          id: "opencode:o2", harness: "opencode", state: "idle", worker_id: "w-oc-2",
          model: makeWorkerModel({
            worker_id: "w-oc-2", fence: "666666666666666666666666",
            choices: [{ id: "shared-m", label: "Shared", applies_live: true }]
          })
        }
      ]
    }],
    actions: [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false }
      // models.refresh deliberately omitted first
    ]
  });

  (harness.ids.models!.listeners as { click: () => void }).click();
  expect(harness.byFocus("model|group|select|codex")!.disabled).toBe(true);
  expect(harness.byFocus("model|group|effort|codex")!.disabled).toBe(true);
  expect(harness.byFocus("model|select|member:r1:codex:m1")!.disabled).toBe(false);
  expect(harness.byFocus("model|group|select|claude")!.disabled).toBe(true);
  expect(harness.byFocus("model|group|select|grok")!.disabled).toBe(true);
  expect(harness.byFocus("model|group|select|opencode")!.disabled).toBe(false);
  expect(harness.byFocus("model|group|effort|opencode")!.disabled).toBe(true);
  const pageText = String(harness.ids.page!.textContent);
  expect(pageText).toContain("Group edit blocked: mixed group");
  expect(pageText).toContain("no common live model choice");
  expect(pageText).toContain("not all sessions in this group support writable effort");
  expect(pageText).not.toContain("Showing last known catalog");

  // Refresh catalog button is disabled when models.refresh is absent, enabled once listed.
  expect(harness.byFocus("model|refresh-catalog|member:r1:claude:fail")!.disabled).toBe(true);
  harness.setActions([
    { name: "models.preview", confirm: false },
    { name: "models.apply", confirm: false },
    { name: "models.refresh", confirm: false }
  ]);
  expect(harness.byFocus("model|refresh-catalog|member:r1:claude:fail")!.disabled).toBe(false);
  expect(harness.clickFocus("model|refresh-catalog|member:r1:claude:fail")).toBe(true);
  await harness.flush();
  expect(harness.calls.at(-1)).toEqual({
    name: "models.refresh",
    args: { worker_id: "w-claude-fail", fence: "dddddddddddddddddddddddd" },
    options: {}
  });
});

test("lens preserves staged failures on partial apply, distinguishes queued vs applied, and requires refresh after drift", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const m2 = makeWorkerModel({ worker_id: "w-2", fence: "222222222222222222222222" });
  let w2ShouldFail = true;
  let resultStatus = "queued";
  let previewCounter = 0;

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        previewCounter += 1;
        const worker = (args.scope as { worker: string }).worker;
        const conf = `${String(previewCounter).padStart(16, "a")}`;
        return {
          ok: true,
          result: {
            confirmation: conf,
            targets: [{ worker, reason: null, timing: worker === "w-1" ? "when_idle" : "next_turn" }]
          }
        };
      }
      if (name === "models.apply") {
        const worker = (args.scope as { worker: string }).worker;
        const confirmation = String(args.confirmation);
        if (worker === "w-2" && w2ShouldFail) {
          return { ok: true, result: { id: confirmation, results: [{ worker: "w-2", status: "failed", error: "Adapter rejected" }] } };
        }
        return {
          ok: true,
          result: {
            id: confirmation,
            results: [{ worker, status: worker === "w-1" ? "queued" : "applied", error: null }]
          }
        };
      }
      if (name === "models.result") {
        return { ok: true, result: { id: String(args.confirmation), results: [{ worker: "w-1", status: resultStatus, error: null }] } };
      }
      return { ok: true };
    }
  });

  // Open Models panel and stage group edit for codex -> gpt-beta.
  (harness.ids.models!.listeners as { click: () => void }).click();
  harness.selectValue("model|group|select|codex", "gpt-beta");
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 2");

  // Simulate SSE catalog digest drift on w-2 BEFORE applying: Apply must disable and stale confirmation must be dropped!
  (m2.catalog as { digest: string }).digest = "digest-drifted";
  m2.fence = "222222222222222222222229";
  harness.emitChange();
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Live model catalog or worker state changed — refresh preview before applying.");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
  // Staged selection on w-2 is preserved!
  expect(harness.byFocus("model|select|member:r1:codex:2")!.value).toBe("gpt-beta");

  // Refresh preview sends the NEW fence for w-2 and re-enables Apply to 2.
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  const w2Preview = harness.calls.filter(c => c.name === "models.preview" && (c.args.scope as { worker: string }).worker === "w-2").at(-1);
  expect((w2Preview?.args.edit as { expected: { fence: string } }).expected.fence).toBe("222222222222222222222229");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);

  // Apply to 2: w-1 returns queued (not applied!), w-2 returns failed -> w-2 stays staged!
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  const afterPartial = String(harness.ids.page!.textContent);
  expect(afterPartial).toContain("Queued (when idle)");
  expect(afterPartial).toContain("Adapter rejected");
  expect(afterPartial).toContain("1 failed (1 queued)");
  expect(afterPartial).not.toContain("1 applied");
  // w-1 cleared, w-2 still staged with gpt-beta, Apply disabled until Refresh preview!
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("__keep__");
  expect(harness.byFocus("model|select|member:r1:codex:2")!.value).toBe("gpt-beta");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);

  // Check status on queued w-1 transitions from Queued -> Applied via models.result.
  resultStatus = "applied";
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Applied");

  // Refresh preview now re-previews ONLY failed w-2, then Apply to 1 succeeds!
  const beforeRetryPreviews = harness.calls.filter(c => c.name === "models.preview").length;
  w2ShouldFail = false;
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  const retryPreviews = harness.calls.filter(c => c.name === "models.preview").slice(beforeRetryPreviews);
  expect(retryPreviews.map(c => (c.args.scope as { worker: string }).worker)).toEqual(["w-2"]);
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 1");
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("1 applied");
  expect(harness.byFocus("model|select|member:r1:codex:2")!.value).toBe("__keep__");
});

test("lens discards in-flight preview confirmation if worker drifts before preview resolves and handles Already applied in groups", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const m2 = makeWorkerModel({ worker_id: "w-2", fence: "222222222222222222222222", thread: "gpt-beta", configured: "gpt-beta" });
  let resolveDriftPreview: ((value: unknown) => void) | null = null;
  let firstCall = true;

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        const worker = (args.scope as { worker: string }).worker;
        if (worker === "w-1" && firstCall) {
          firstCall = false;
          return new Promise(resolve => { resolveDriftPreview = resolve; });
        }
        if (worker === "w-2") {
          return { ok: true, result: { confirmation: null, targets: [{ worker: "w-2", reason: "Already applied", timing: null }] } };
        }
        return { ok: true, result: { confirmation: "ffffffffffffffff", targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } };
      }
      return { ok: true, result: { id: "ffffffffffffffff", results: [{ worker: "w-1", status: "applied", error: null }] } };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();
  harness.selectValue("model|group|select|codex", "gpt-beta");
  // Drift w-1 BEFORE its preview resolves:
  m1.fence = "111111111111111111111119";
  harness.emitChange();
  resolveDriftPreview!({ ok: true, result: { confirmation: "eeeeeeeeeeeeeeee", targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } });
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
  expect(String(harness.ids.page!.textContent)).toContain("Live model catalog or worker state changed");

  // Refresh preview: w-1 gets fresh confirmation, w-2 reports Already applied -> Apply to 1 is enabled and applies only w-1!
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Already applied");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 1");
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  const applyCalls = harness.calls.filter(c => c.name === "models.apply");
  expect(applyCalls).toHaveLength(1);
  expect(applyCalls[0]?.args).toMatchObject({ scope: { worker: "w-1" }, confirmation: "ffffffffffffffff" });
  expect(String(harness.ids.page!.textContent)).toContain("1 applied");
});

test("lens blocks stale apply click without intervening render, blocks stale group select, omits models.result when absent, and preserves RPC/superseded failures", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const m2 = makeWorkerModel({ worker_id: "w-2", fence: "222222222222222222222222" });
  let mode: "rpc_fail" | "superseded" | "queued" = "rpc_fail";

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    actions: [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false }
      // models.result deliberately omitted
    ],
    act: async (name, args) => {
      if (name === "models.preview") {
        const worker = (args.scope as { worker: string }).worker;
        return { ok: true, result: { confirmation: "abababababababab", targets: [{ worker, reason: null, timing: "next_turn" }] } };
      }
      if (name === "models.apply") {
        if (mode === "rpc_fail") return { ok: false, code: "target_active", message: "Preview changed" };
        if (mode === "superseded") return { ok: true, result: { id: "abababababababab", results: [{ worker: "w-1", status: "superseded", error: null }] } };
        return { ok: true, result: { id: "abababababababab", results: [{ worker: "w-1", status: "queued", error: null }] } };
      }
      throw new Error(`Unexpected action ${name}`);
    }
  });

  // 1. Stale group select defense-in-depth: w-2 becomes unsupported BEFORE render, group select must refuse without previewing!
  (harness.ids.models!.listeners as { click: () => void }).click();
  expect(harness.byFocus("model|group|select|codex")!.disabled).toBe(false);
  m2.supported = false;
  harness.selectValue("model|group|select|codex", "gpt-beta");
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Group edit blocked: mixed group");

  // 2. Click-time drift guard inside applyModelTargets: fence changes WITHOUT emitChange before clicking enabled Apply!
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);
  m1.fence = "111111111111111111111118"; // No emitChange()!
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(harness.calls.filter(c => c.name === "models.apply")).toHaveLength(0);
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);

  // 3. Refresh preview -> RPC failure preserves staged selection and requires refresh before retry.
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Preview changed");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);

  // 4. Superseded receipt preserves staged selection and shows superseded error.
  mode = "superseded";
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Model change was superseded.");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");

  // 5. Queued apply when models.result is absent: never calls models.result, shows Queued (next turn), omits Check status.
  mode = "queued";
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(harness.calls.filter(c => c.name === "models.result")).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(harness.byFocus("model|check|member:r1:codex:1")).toBeNull();

  // 6. Disappeared target during SSE invalidates staged preview.
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);
  (harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> }).agents = [];
  harness.emitChange();
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
  expect(harness.byFocus("model|refresh-preview|all")).toBeNull();
  expect(String(harness.ids.page!.textContent)).toContain("discard and stage anew");
});

test("lens model controls integrate end-to-end with real PortalActions, buildPortalSnapshot, and theme.json", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-lens-models-"));
  const roomDir = path.join(dir, "room-main");
  fs.mkdirSync(roomDir, { recursive: true });
  const hostId = os.hostname();
  const db = openDatabase({ dataDir: dir });
  const service = new TalkingStickService({
    db,
    dataDir: dir,
    hostId,
    processLivenessChecker: () => "alive"
  });
  const root = prepareServerRoot(dir);
  const store = new ServerStore(serverDatabasePath(root.dir));
  const paths = serverPaths(root.dir);
  const startedAt = getCurrentProcessStartedAt() ?? "live-daemon";
  const operator: DerivedIdentity = {
    agent_id: "human:operator",
    process_metadata: { host_id: hostId, pid: process.pid, process_started_at: startedAt }
  };
  const lock = acquireOwnerLock(paths.lock, {
    pid: process.pid,
    process_started_at: startedAt,
    socket_path: paths.legacySocket,
    capabilities: ["worker_model", "worker_model_codex", "model_plans", "model_catalog_v1"]
  }, () => "alive");

  try {
    const now = "2026-12-15T10:00:00.000Z";
    service.openRoom({ context_path: roomDir });
    service.joinPath({
      agent_id: "codex:w1",
      context_path: roomDir,
      process_metadata: {
        host_id: hostId,
        pid: process.pid,
        process_started_at: startedAt,
        session_kind: "harness_cli",
        display_name: "codex-w1",
        harness_name: "codex",
        harness_host_id: hostId,
        harness_pid: process.pid,
        harness_process_started_at: startedAt,
        harness_session_id: "harness:codex-sess-1"
      }
    });
    store.addWorker({
      worker_id: "w-codex-1",
      harness: "codex",
      cwd: roomDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: []
    }, operator.agent_id, now);
    store.recordGeneration({
      worker_id: "w-codex-1",
      generation: 1,
      session_id: "codex-sess-1",
      state: "idle",
      pid: process.pid,
      process_started_at: startedAt,
      pgid: process.pid,
      started_at: now
    });
    store.updateGeneration("w-codex-1", 1, {
      thread_model: "gpt-alpha",
      thread_model_source: "observed",
      thread_effort: "low"
    });
    store.updateWorkerModelCatalog("w-codex-1", {
      models: [
        { id: "gpt-alpha", label: "Alpha", efforts: ["low", "high"], default_effort: "low" },
        { id: "gpt-beta", label: "Beta", efforts: ["low", "high"], default_effort: "high" }
      ],
      default_model: "gpt-alpha",
      fetched_at: now
    });

    const theme = loadPortalTheme(themeDir);
    const declaredActions = new Set([...theme.manifest.uses.actions, ...theme.manifest.optional.actions]);
    expect(declaredActions.has("models.preview")).toBe(true);
    expect(declaredActions.has("models.apply")).toBe(true);
    expect(declaredActions.has("models.result")).toBe(true);
    expect(declaredActions.has("models.refresh")).toBe(true);

    const actions = new PortalActions(dir, declaredActions, Date.now, 60_000, undefined, operator);
    try {
      const snap = buildPortalSnapshot(service, readServerSnapshot(dir), operator.agent_id, new Date(now));
      const room = snap.rooms[0]!;
      expect(room.agents[0]).toMatchObject({ id: "codex:w1", worker_id: "w-codex-1", pairing: "paired" });
      expect(room.agents[0]?.model).toMatchObject({ supported: true, worker_id: "w-codex-1" });
      let reqSeq = 0;
      const harness = createLensModelHarness({
        rooms: [room as unknown as Record<string, unknown>],
        actions: PORTAL_ACTIONS.filter(entry => declaredActions.has(entry.name)).map(entry => ({ name: entry.name, confirm: entry.confirm })),
        act: async (name, args, options) => {
          reqSeq += 1;
          const res = await actions.run(name, {
            request_id: `lens-e2e-${reqSeq}`,
            args,
            ...(options?.confirmed ? { confirmed: true } : {})
          });
          return res.body;
        }
      });

      (harness.ids.models!.listeners as { click: () => void }).click();
      harness.selectValue(`model|select|member:${room.id}:codex:w1`, "gpt-beta");
      await harness.flush();
      expect(String(harness.ids.page!.textContent)).toContain("Preview ready · Next turn");
      expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);

      expect(harness.clickFocus("model|apply|all")).toBe(true);
      await harness.flush();
      expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
      expect(harness.calls.map(c => c.name)).toEqual(["models.preview", "models.apply", "models.result"]);
      const storedChange = JSON.parse(store.worker("w-codex-1")!.model_change_json!);
      expect(storedChange).toMatchObject({ status: "queued", target_model: "gpt-beta" });
    } finally {
      actions.close();
    }
  } finally {
    lock();
    store.close();
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lens pins displayed membership/identity/fence/digest at activation, rejects detached controls, missing keeper inbox, newcomer join, and worker replacement", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const m2 = makeWorkerModel({ worker_id: "w-2", fence: "222222222222222222222222" });
  const m3 = makeWorkerModel({ worker_id: "w-3", fence: "333333333333333333333333" });
  const keeperNoInboxModel = makeWorkerModel({ worker_id: "w-k-noinbox", fence: "444444444444444444444444" });

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    keepers: [{
      alias: "unwired",
      harness: "claude",
      inbox: "",
      server: { worker_id: "w-k-noinbox", state: "idle" },
      model: keeperNoInboxModel
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        const worker = (args.scope as { worker: string }).worker;
        return { ok: true, result: { confirmation: "cccccccccccccccc", targets: [{ worker, reason: null, timing: "next_turn" }] } };
      }
      return { ok: true, result: { id: "cccccccccccccccc", results: [{ worker: (args.scope as { worker: string }).worker, status: "queued", error: null }] } };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();

  // 1. Missing keeper inbox is blocked with zero previews.
  expect(harness.byFocus("model|select|keeper:unwired:")).toBeNull();
  expect(String(harness.ids.page!.textContent)).toContain("Keeper inbox unavailable");

  // 2. New compatible worker joins BEFORE group select change fires -> rejected with zero previews!
  const staleGroupModelSelect = harness.byFocus("model|group|select|codex")!;
  const staleGroupEffortSelect = harness.byFocus("model|group|effort|codex")!;
  const r1 = harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> };
  r1.agents.push({ id: "codex:3", harness: "codex", state: "idle", worker_id: "w-3", model: m3 });
  staleGroupModelSelect.value = "gpt-beta";
  (staleGroupModelSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Displayed group sessions changed");

  // 3. Detached control from a prior render (old effort select) is rejected with zero previews!
  staleGroupEffortSelect.value = "high";
  (staleGroupEffortSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);

  // 4. Single-row fence/worker replacement BEFORE change fires -> rejected with zero previews!
  const rowSelect = harness.byFocus("model|select|member:r1:codex:1")!;
  m1.fence = "111111111111111111111115"; // fence drifted before change
  rowSelect.value = "gpt-beta";
  (rowSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Displayed session changed");

  // 5. Stage group edit on current 3 members, then a 4th joins -> group confirmation is invalidated!
  harness.selectValue("model|group|select|codex", "gpt-beta");
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 3");
  const m4 = makeWorkerModel({ worker_id: "w-4", fence: "555555555555555555555555" });
  r1.agents.push({ id: "codex:4", harness: "codex", state: "idle", worker_id: "w-4", model: m4 });
  harness.emitChange();
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
  expect(String(harness.ids.page!.textContent)).toContain("Harness group membership changed");

  // Deliberate Refresh preview refreshes ONLY the 3 originally staged workers (never stages newcomer w-4!).
  const beforeRef = harness.calls.length;
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  const refWorkers = harness.calls.slice(beforeRef).map(c => (c.args.scope as { worker: string }).worker);
  expect(refWorkers).toEqual(["w-1", "w-2", "w-3"]);
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 3");

  // 6. Replacement under the SAME agent.id MUST NOT inherit the old staged edit via Refresh preview!
  r1.agents[0] = {
    id: "codex:1",
    harness: "codex",
    state: "idle",
    worker_id: "w-1-replacement",
    model: makeWorkerModel({ worker_id: "w-1-replacement", fence: "666666666666666666666666" })
  };
  harness.emitChange();
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Worker or session was replaced");
  expect(harness.byFocus("model|refresh-preview|member:r1:codex:1")).toBeNull();
  const beforeReplaceRef = harness.calls.length;
  // Refreshing all still skips replaced codex:1 (zero previews for w-1-replacement) and keeps Apply blocked!
  if (harness.byFocus("model|refresh-preview|all")) {
    harness.clickFocus("model|refresh-preview|all");
    await harness.flush();
  }
  const replaceRefWorkers = harness.calls.slice(beforeReplaceRef).map(c => (c.args.scope as { worker: string }).worker);
  expect(replaceRefWorkers).not.toContain("w-1-replacement");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
});

test("lens fences late Check status across sequential applies, clears outcome on replacement, and rejects unknown apply status", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  let applySeq = 0;
  let resultACalls = 0;
  let holdCheckA: ((value: unknown) => void) | null = null;
  let unknownApplyStatus = false;

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [{ id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 }]
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        const conf = applySeq === 0 ? "aaaaaaaaaaaaaaaa" : "bbbbbbbbbbbbbbbb";
        return { ok: true, result: { confirmation: conf, targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } };
      }
      if (name === "models.apply") {
        applySeq += 1;
        const id = String(args.confirmation);
        if (unknownApplyStatus) {
          return { ok: true, result: { id, results: [{ worker: "w-1", status: "unrecognized_state", error: null }] } };
        }
        return { ok: true, result: { id, results: [{ worker: "w-1", status: "queued", error: null }] } };
      }
      if (name === "models.result") {
        const conf = String(args.confirmation);
        if (conf === "aaaaaaaaaaaaaaaa") {
          resultACalls += 1;
          if (resultACalls === 1) {
            return { ok: true, result: { id: conf, results: [{ worker: "w-1", status: "queued", error: null }] } };
          }
          return new Promise(resolve => { holdCheckA = resolve; });
        }
        return { ok: true, result: { id: conf, results: [{ worker: "w-1", status: "queued", error: null }] } };
      }
      return { ok: true };
    }
  });

  // 1. Apply A (receipt aaaaaaaaaaaaaaaa -> queued), then hold manual Check status on A.
  (harness.ids.models!.listeners as { click: () => void }).click();
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");

  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(holdCheckA).not.toBeNull();

  // Now stage and apply B (receipt bbbbbbbbbbbbbbbb -> queued) on the SAME worker while A's check is held!
  harness.selectValue("model|effort|member:r1:codex:1", "high");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");

  // Release A's late Check status as superseded! It MUST be dropped and MUST NOT taint B!
  (holdCheckA as unknown as (value: unknown) => void)({
    ok: true,
    result: { id: "aaaaaaaaaaaaaaaa", results: [{ worker: "w-1", status: "superseded", error: null }] }
  });
  await harness.flush();
  const afterLateA = String(harness.ids.page!.textContent);
  expect(afterLateA).toContain("Queued (next turn)");
  expect(afterLateA).not.toContain("superseded");
  expect(afterLateA).not.toContain("Superseded");

  // 2. Replace worker under same agent ID -> prior outcome B MUST be cleared immediately!
  const r1 = harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> };
  r1.agents[0] = {
    id: "codex:1",
    harness: "codex",
    state: "idle",
    worker_id: "w-1-new",
    model: makeWorkerModel({ worker_id: "w-1-new", fence: "777777777777777777777777" })
  };
  harness.emitChange();
  await harness.flush();
  expect(harness.byFocus("model|check|member:r1:codex:1")).toBeNull();
  expect(String(harness.ids.page!.textContent)).not.toContain("Queued (next turn)");

  // 3. Unknown apply status MUST NOT clear the staged draft!
  unknownApplyStatus = true;
  harness.setAct(async (name, args) => {
    if (name === "models.preview") {
      return { ok: true, result: { confirmation: "dddddddddddddddd", targets: [{ worker: "w-1-new", reason: null, timing: "next_turn" }] } };
    }
    return { ok: true, result: { id: String(args.confirmation), results: [{ worker: "w-1-new", status: "unrecognized_state", error: null }] } };
  });
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Unconfirmed model apply receipt");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");
});

test("lens preserves incompatible staged effort on group model change until explicitly dropped", async () => {
  const m1 = makeWorkerModel({
    worker_id: "w-1",
    fence: "111111111111111111111111",
    choices: [
      { id: "gpt-alpha", label: "Alpha", applies_live: true, settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
      { id: "gpt-no-effort", label: "No Effort", applies_live: true }
    ]
  });
  const m2 = makeWorkerModel({
    worker_id: "w-2",
    fence: "222222222222222222222222",
    choices: [
      { id: "gpt-alpha", label: "Alpha", applies_live: true, settings: [{ id: "effort", label: "Effort", writable: true, values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
      { id: "gpt-no-effort", label: "No Effort", applies_live: true }
    ]
  });

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        const worker = (args.scope as { worker: string }).worker;
        return { ok: true, result: { confirmation: `${worker}-conf-12345678`, targets: [{ worker, reason: null, timing: "next_turn" }] } };
      }
      return { ok: true, result: { id: String(args.confirmation), results: [{ worker: (args.scope as { worker: string }).worker, status: "applied", error: null }] } };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();
  // Stage effort=high on w-1, then change group model to gpt-no-effort:
  harness.selectValue("model|effort|member:r1:codex:1", "high");
  await harness.flush();
  const previewsBeforeGroup = harness.calls.length;
  harness.selectValue("model|group|select|codex", "gpt-no-effort");
  await harness.flush();
  // w-1 preserves effort=high with explicit conflict + Drop effort edit; w-2 previews cleanly; group Apply is blocked!
  const groupPreviews = harness.calls.slice(previewsBeforeGroup).map(c => (c.args.scope as { worker: string }).worker);
  expect(groupPreviews).toEqual(["w-2"]);
  expect(String(harness.ids.page!.textContent)).toContain("Staged effort (high) is not supported for the selected model");
  expect(harness.byFocus("model|drop-effort|member:r1:codex:1")).not.toBeNull();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);

  // Clicking Drop effort edit resolves the conflict, previews w-1, and enables Apply to 2!
  expect(harness.clickFocus("model|drop-effort|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(false);
  expect(harness.byFocus("model|apply|all")!.textContent).toBe("Apply to 2");
});

test("lens rejects missing and crossed receipt IDs on apply, automatic follow-up, and manual result checks", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const confA = "1111222233334444";
  const confOther = "9999888877776666";
  let applyMode: "missing_id" | "crossed_id" | "valid_queued" = "missing_id";
  let resultMode: "missing_id" | "crossed_id" | "valid_applied" = "missing_id";

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [{ id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 }]
    }],
    act: async (name) => {
      if (name === "models.preview") {
        return { ok: true, result: { confirmation: confA, targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } };
      }
      if (name === "models.apply") {
        if (applyMode === "missing_id") {
          return { ok: true, result: { results: [{ worker: "w-1", status: "queued", error: null }] } };
        }
        if (applyMode === "crossed_id") {
          return { ok: true, result: { id: confOther, results: [{ worker: "w-1", status: "queued", error: null }] } };
        }
        return { ok: true, result: { id: confA, results: [{ worker: "w-1", status: "queued", error: null }] } };
      }
      if (name === "models.result") {
        if (resultMode === "missing_id") {
          return { ok: true, result: { results: [{ worker: "w-1", status: "superseded", error: null }] } };
        }
        if (resultMode === "crossed_id") {
          return { ok: true, result: { id: confOther, results: [{ worker: "w-1", status: "superseded", error: null }] } };
        }
        return { ok: true, result: { id: confA, results: [{ worker: "w-1", status: "applied", error: null }] } };
      }
      return { ok: true };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();

  // 1. Missing result.id on models.apply: preserves staged edit, zero models.result calls!
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(harness.calls.filter(c => c.name === "models.result")).toHaveLength(0);
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");
  expect(String(harness.ids.page!.textContent)).toContain("Unconfirmed model apply receipt");
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);

  // 2. Crossed result.id on models.apply: preserves staged edit, zero models.result calls!
  applyMode = "crossed_id";
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(harness.calls.filter(c => c.name === "models.result")).toHaveLength(0);
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");
  expect(String(harness.ids.page!.textContent)).toContain("Unconfirmed model apply receipt");

  // 3. Valid apply (queued) + missing result.id on automatic models.result follow-up:
  //    preserves last proven "Queued (next turn)" status!
  applyMode = "valid_queued";
  resultMode = "missing_id";
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(harness.calls.filter(c => c.name === "models.result")).toHaveLength(1);
  expect(harness.calls.filter(c => c.name === "models.result")[0]?.args).toEqual({ confirmation: confA });
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Superseded");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("__keep__");

  // 4. Manual Check status with missing result.id: preserves last proven "Queued (next turn)" status!
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Superseded");

  // 5. Manual Check status with crossed result.id: preserves last proven "Queued (next turn)" status!
  resultMode = "crossed_id";
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Superseded");

  // 6. Valid apply + crossed result.id on automatic follow-up: preserves last proven "Queued (next turn)"!
  harness.selectValue("model|effort|member:r1:codex:1", "high");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Superseded");

  // 7. Manual Check status with exact matching result.id finally transitions to Applied!
  resultMode = "valid_applied";
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Applied");
});

test("lens mutation pins: render-epoch & disconnected detached controls, catalogDigest drift, per-member group digest drift, group blocked/commonChoices guards, and keeper inbox loss", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const m2 = makeWorkerModel({ worker_id: "w-2", fence: "222222222222222222222222" });
  const keeperModel = makeWorkerModel({ worker_id: "w-k1", fence: "333333333333333333333333" });
  const keeperRecord: Record<string, unknown> = {
    alias: "desk",
    harness: "claude",
    inbox: "inbox-desk-1",
    server: { worker_id: "w-k1", state: "idle" },
    model: keeperModel
  };

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [
        { id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 },
        { id: "codex:2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }
      ]
    }],
    keepers: [keeperRecord],
    act: async (name, args) => {
      if (name === "models.preview") {
        const worker = (args.scope as { worker: string }).worker;
        return { ok: true, result: { confirmation: "cccccccccccccccc", targets: [{ worker, reason: null, timing: "next_turn" }] } };
      }
      return { ok: true, result: { id: "cccccccccccccccc", results: [{ worker: (args.scope as { worker: string }).worker, status: "queued", error: null }] } };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();

  // L01 + L02: detached control from prior render epoch is rejected EVEN WHEN live worker/fence/digest are unchanged and isConnected !== false!
  const staleRowSelect = harness.byFocus("model|select|member:r1:codex:1")!;
  staleRowSelect.isConnected = true;
  harness.emitChange(); // bumps modelRenderEpoch with identical live target state
  await harness.flush();
  staleRowSelect.value = "gpt-beta";
  (staleRowSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);

  // L01 (isConnected half): current-epoch control marked disconnected is rejected with zero previews.
  const disconnectedSelect = harness.byFocus("model|select|member:r1:codex:1")!;
  disconnectedSelect.isConnected = false;
  disconnectedSelect.value = "gpt-beta";
  (disconnectedSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  disconnectedSelect.isConnected = true;

  // L06: single-row catalogDigest drift ONLY (fence unchanged) rejects edit with zero previews.
  const digestRowSelect = harness.byFocus("model|select|member:r1:codex:1")!;
  m1.catalog.digest = "digest-changed-only";
  digestRowSelect.value = "gpt-beta";
  (digestRowSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Displayed session changed");

  // L03: keeper inbox cleared before change rejects edit with zero previews.
  const keeperSelect = harness.byFocus("model|select|keeper:desk:inbox-desk-1")!;
  keeperRecord.inbox = "";
  keeperSelect.value = "gpt-beta";
  (keeperSelect.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Displayed session changed");

  // L08: per-member catalogDigest drift ONLY inside group (same group.rows.length and identical memberSignature) rejects group edit with zero previews!
  const groupSelectForL08 = harness.byFocus("model|group|select|codex")!;
  m2.catalog.digest = "digest-m2-changed-only";
  groupSelectForL08.value = "gpt-beta";
  (groupSelectForL08.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Displayed group sessions changed");

  // L15: value not in group's commonChoices is rejected with zero previews and explicit message.
  const groupSelectForL15 = harness.byFocus("model|group|select|codex")!;
  groupSelectForL15.value = "gpt-not-in-common";
  (groupSelectForL15.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("Chosen model is not supported by all sessions in this group.");

  // L16: group blocked reason (catalogue loses models.apply silently within the same render epoch) reports the exact blocked reason with zero previews.
  const groupSelectForL16 = harness.byFocus("model|group|select|codex")!;
  harness.setActionsSilent([
    { name: "models.preview", confirm: false },
    { name: "models.result", confirm: false }
  ]);
  groupSelectForL16.value = "gpt-beta";
  (groupSelectForL16.listeners as { change: () => void }).change();
  await harness.flush();
  expect(harness.calls).toHaveLength(0);
  expect(String(harness.ids.page!.textContent)).toContain("models.apply is not in this portal's action catalogue.");
  expect(String(harness.ids.page!.textContent)).not.toContain("Chosen model is not supported");
  const groupErrNode = harness.allNodes().find(n => n.className === "model-error");
  expect(String(groupErrNode?.textContent)).toBe("models.apply is not in this portal's action catalogue.");

  // Restore actions and verify L07 in-flight preview group membership drift (memberSignature during models.preview).
  harness.setActions([
    { name: "models.preview", confirm: false },
    { name: "models.apply", confirm: false },
    { name: "models.result", confirm: false }
  ]);
  const pendingPreviews: Array<(value: unknown) => void> = [];
  harness.setAct(async (name) => {
    if (name === "models.preview") {
      return new Promise(resolve => { pendingPreviews.push(resolve); });
    }
    return { ok: true };
  });
  harness.selectValue("model|group|select|codex", "gpt-beta");
  await harness.flush();
  expect(pendingPreviews).toHaveLength(2);
  const r1 = harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> };
  r1.agents.push({
    id: "codex:3",
    harness: "codex",
    state: "idle",
    worker_id: "w-3",
    model: makeWorkerModel({ worker_id: "w-3", fence: "999999999999999999999999" })
  });
  // Resolve in-flight previews WITHOUT emitChange() first so previewModelRow's groupMemberSignature check catches the drift!
  pendingPreviews[0]!({ ok: true, result: { confirmation: "1111111111111111", targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } });
  pendingPreviews[1]!({ ok: true, result: { confirmation: "2222222222222222", targets: [{ worker: "w-2", reason: null, timing: "next_turn" }] } });
  await harness.flush();
  expect(harness.byFocus("model|apply|all")!.disabled).toBe(true);
  expect(String(harness.ids.page!.textContent)).toContain("Harness group membership changed");
});

test("lens mutation pins: in-flight Check status replacement (L11), unknown result status (L12), multi-worker receipt row matching (L20), same-ID sequential applies (L09/L10), and in-flight apply replacement", async () => {
  const m1 = makeWorkerModel({ worker_id: "w-1", fence: "111111111111111111111111" });
  const confSame = "abababababababab";
  let resultHandler: (args: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "queued", error: null }] }
  });
  let applyHandler: (args: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "queued", error: null }] }
  });

  const harness = createLensModelHarness({
    rooms: [{
      id: "r1",
      name: "alpha",
      state: "open",
      agents: [{ id: "codex:1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 }]
    }],
    act: async (name, args) => {
      if (name === "models.preview") {
        return { ok: true, result: { confirmation: confSame, targets: [{ worker: "w-1", reason: null, timing: "next_turn" }] } };
      }
      if (name === "models.apply") return applyHandler(args);
      if (name === "models.result") return resultHandler(args);
      return { ok: true };
    }
  });

  (harness.ids.models!.listeners as { click: () => void }).click();

  // L20 (apply): multi-worker results where another worker appears first must match ONLY row.worker === "w-1", not w-other!
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  applyHandler = async () => ({
    ok: true,
    result: {
      id: confSame,
      results: [
        { worker: "w-other", status: "applied", error: null },
        { worker: "w-1", status: "failed", error: "Only w-1 failed" }
      ]
    }
  });
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Only w-1 failed");
  expect(String(harness.ids.page!.textContent)).not.toContain("1 applied");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");

  // L20 (apply missing target): results containing only w-other must be treated as unconfirmed and keep staged edit!
  applyHandler = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-other", status: "applied", error: null }] }
  });
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Unconfirmed model apply receipt");
  expect(harness.byFocus("model|select|member:r1:codex:1")!.value).toBe("gpt-beta");

  // Apply cleanly as queued so we can pin L12, L20 (Check status), L09/L10 (same confirmation ID), and L11!
  applyHandler = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "queued", error: null }] }
  });
  resultHandler = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "queued", error: null }] }
  });
  expect(harness.clickFocus("model|refresh-preview|all")).toBe(true);
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");

  // L12: manual Check status returning an unknown status preserves last proven "Queued (next turn)" and keeps Check status!
  resultHandler = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "bogus_status", error: null }] }
  });
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Failed");
  expect(harness.byFocus("model|check|member:r1:codex:1")).not.toBeNull();

  // L20 (manual Check status): multi-worker results with w-other="applied" first and w-1="queued" second keeps Queued (not Applied)!
  resultHandler = async () => ({
    ok: true,
    result: {
      id: confSame,
      results: [
        { worker: "w-other", status: "applied", error: null },
        { worker: "w-1", status: "queued", error: null }
      ]
    }
  });
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Applied");

  // L09 + L10: hold Check status on apply A, run apply B with the IDENTICAL confirmation ID confSame, then resolve A as superseded -> dropped!
  let resolveCheckA: ((value: unknown) => void) | null = null;
  resultHandler = async () => new Promise(resolve => { resolveCheckA = resolve; });
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(resolveCheckA).not.toBeNull();

  resultHandler = async () => ({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "queued", error: null }] }
  });
  harness.selectValue("model|effort|member:r1:codex:1", "high");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");

  resolveCheckA!({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "superseded", error: null }] }
  });
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).toContain("Queued (next turn)");
  expect(String(harness.ids.page!.textContent)).not.toContain("Superseded");

  // L11: hold Check status on w-1, replace worker under codex:1 WITHOUT emitChange(), then resolve as applied -> outcome MUST be cleared!
  let resolveCheckL11: ((value: unknown) => void) | null = null;
  resultHandler = async () => new Promise(resolve => { resolveCheckL11 = resolve; });
  expect(harness.clickFocus("model|check|member:r1:codex:1")).toBe(true);
  await harness.flush();
  expect(resolveCheckL11).not.toBeNull();

  const r1 = harness.state.rooms.get("r1") as { agents: Array<Record<string, unknown>> };
  r1.agents[0] = {
    id: "codex:1",
    harness: "codex",
    state: "idle",
    worker_id: "w-1-replaced-inflight",
    model: makeWorkerModel({ worker_id: "w-1-replaced-inflight", fence: "777777777777777777777777" })
  };
  // Do NOT call emitChange() before resolving so checkModelResult's own sameWorkerIdentity(boundOutcome, curLive) guard runs!
  harness.ids.status!.textContent = "";
  resolveCheckL11!({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1", status: "applied", error: null }] }
  });
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).not.toContain("Applied");
  expect(String(harness.ids.page!.textContent)).not.toContain("Queued (next turn)");
  expect(String(harness.ids.status!.textContent)).not.toContain("Applied");
  expect(harness.byFocus("model|check|member:r1:codex:1")).toBeNull();

  // In-flight worker replacement during models.apply drops late apply result via stillOwned().
  let resolveInFlightApply: ((value: unknown) => void) | null = null;
  harness.setAct(async (name, args) => {
    if (name === "models.preview") {
      const worker = (args.scope as { worker: string }).worker;
      return { ok: true, result: { confirmation: confSame, targets: [{ worker, reason: null, timing: "next_turn" }] } };
    }
    if (name === "models.apply") {
      return new Promise(resolve => { resolveInFlightApply = resolve; });
    }
    return { ok: true };
  });
  harness.selectValue("model|select|member:r1:codex:1", "gpt-beta");
  await harness.flush();
  expect(harness.clickFocus("model|apply|all")).toBe(true);
  await harness.flush();
  expect(resolveInFlightApply).not.toBeNull();
  r1.agents[0] = {
    id: "codex:1",
    harness: "codex",
    state: "idle",
    worker_id: "w-1-replaced-again",
    model: makeWorkerModel({ worker_id: "w-1-replaced-again", fence: "888888888888888888888888" })
  };
  resolveInFlightApply!({
    ok: true,
    result: { id: confSame, results: [{ worker: "w-1-replaced-inflight", status: "applied", error: null }] }
  });
  await harness.flush();
  expect(String(harness.ids.page!.textContent)).not.toContain("Applied");
  expect(String(harness.ids.page!.textContent)).toContain("Worker or session was replaced");
});

test("lens renders opt-in auto-interrupt policy on paired members and unlinked workers", async () => {
  type FakeNode = {
    tag: string; className: string; textContent: string; hidden: boolean; value: string; disabled: boolean; title: string;
    attrs: Record<string, string>; children: FakeNode[]; listeners: Record<string, () => void>;
    appendChild: (c: FakeNode) => FakeNode; setAttribute: (k: string, v: string) => void;
    addEventListener: (ev: string, fn: () => void) => void; focus: () => void;
  };
  const makeNode = (tag: string): FakeNode => {
    const node: FakeNode = {
      tag, className: "", textContent: "", hidden: false, value: "", disabled: false, title: "",
      attrs: {}, children: [], listeners: {},
      appendChild(c) { this.children.push(c); return c; },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      focus() {}
    };
    return node;
  };
  const allText = (node: FakeNode): string => [node.textContent, ...node.children.map(allText)].filter(Boolean).join(" ");
  const ids: Record<string, FakeNode> = {
    standing: makeNode("p"),
    status: makeNode("p"),
    step: makeNode("button"),
    stand: makeNode("button"),
    page: makeNode("main"),
    "theme-bar": makeNode("footer")
  };
  let emitChange: (next: unknown) => void = () => {};
  const state = {
    rooms: new Map([
      ["room-a", {
        id: "room-a", name: "alpha", state: "open", keeper: "desk",
        agents: [
          { id: "claude:opt", harness: "claude", state: "working", worker_id: "w-opt", auto_interrupt_stalled: true },
          { id: "claude:def", harness: "claude", state: "working", worker_id: "w-def" }
        ],
        management_workers: [
          { id: "w-unlinked-opt", harness: "claude", desired: "running", auto_interrupt_stalled: true }
        ]
      }]
    ]),
    workers: new Map([
      ["w-opt", { id: "w-opt", auto_interrupt_stalled: true }],
      ["w-def", { id: "w-def" }]
    ]),
    archived_rooms: [],
    keepers: new Map(),
    needs: []
  };
  const context = vm.createContext({
    document: { getElementById: (id: string) => ids[id] ?? null, createElement: makeNode, activeElement: null },
    window: { confirm: () => true },
    RoomsPortal: {
      bindComposerSend: () => {},
      memberLabel: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
      memberDetail: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
      needText: (n: { summary: string }) => n.summary,
      actions: () => [],
      act: async () => ({ ok: true }),
      takeHandoff: () => ({ roomId: "room-a", standing: false, draft: "" }),
      connect: (handlers: { onChange: (next: unknown) => void }) => {
        emitChange = handlers.onChange;
        return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
      }
    },
    Date, Map, Set, Array, Object, JSON, Promise, String, Number
  });
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  emitChange(state);
  await new Promise(resolve => setImmediate(resolve));
  const text = allText(ids.page!);
  expect(text).toContain("claude:opt");
  expect(text).toContain("auto-interrupt");
  expect(text).toContain("w-unlinked-opt · running · auto-interrupt");
  // Default worker does not claim auto-interrupt.
  const listItems: FakeNode[] = [];
  const collectLi = (n: FakeNode) => { if (n.tag === "li") listItems.push(n); for (const c of n.children) collectLi(c); };
  collectLi(ids.page!);
  const defRow = listItems.find(li => allText(li).includes("claude:def"))!;
  expect(allText(defRow)).not.toContain("auto-interrupt");
});

test("lens New keeper binds server harness to suggestions and custom model, resets on switch, routes Enter safely, freezes retry payload, rejects stale buttons, and omits model on keeper.open", async () => {
  const createNode = (tag: string) => {
    const node: Record<string, unknown> = {
      tag, children: [] as unknown[], className: "", attrs: {} as Record<string, string>,
      hidden: false, disabled: false, title: "", type: "", value: "", checked: false, id: "", _text: "",
      listeners: {} as Record<string, Array<(event?: unknown) => void>>
    };
    node.classList = { add() {}, remove() {}, toggle() {} };
    node.setAttribute = (k: string, v: string) => { (node.attrs as Record<string, string>)[k] = v; };
    node.getAttribute = (k: string) => (node.attrs as Record<string, string>)[k];
    node.focus = () => {};
    node.appendChild = (child: unknown) => { (node.children as unknown[]).push(child); return child; };
    node.addEventListener = (t: string, fn: (event?: unknown) => void) => {
      const map = node.listeners as Record<string, Array<(event?: unknown) => void>>;
      (map[t] = map[t] || []).push(fn);
    };
    Object.defineProperty(node, "textContent", {
      get() {
        const ch = node.children as Array<{ textContent: string }>;
        return String(node._text) + ch.map(c => c.textContent).join("");
      },
      set(v: string) { node._text = String(v); node.children = []; }
    });
    return node;
  };
  const walk = (n: Record<string, unknown>): Array<Record<string, unknown>> =>
    [n, ...((n.children as Array<Record<string, unknown>>) || []).flatMap(walk)];
  const ids: Record<string, Record<string, unknown>> = {
    standing: createNode("p"), status: createNode("p"), step: createNode("button"),
    stand: createNode("button"), page: createNode("main"), "theme-bar": createNode("footer")
  };
  const requests: Array<{ name: string; args: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  let reply: Record<string, unknown> | (() => Promise<Record<string, unknown>>) = { ok: false, retry: true, request_id: "lens-retry-1" };
  let onChange: (s: unknown) => void = () => {};
  const state = {
    rooms: new Map(), archived_rooms: [], keepers: new Map(), needs: [], starting_keepers: [],
    keeper_menu: [
      { action: "keeper.start", label: "Start", choices: [
        { args: { harness: "claude" }, label: "Start", enabled: true, model_choices: [
          { id: "shared-id", label: "Claude Shared" },
          { id: "claude-opus-4-6", label: "Opus 4.6" }
        ] },
        { args: { harness: "codex" }, label: "Start Codex", enabled: true, model_choices: [
          { id: "shared-id", label: "Codex Shared" },
          { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }
        ] }
      ] },
      { action: "keeper.open", label: "New keeper", choices: [{ args: { harness: "claude" }, label: "Claude", enabled: true }] }
    ]
  };
  const context = vm.createContext({
    document: {
      activeElement: null,
      getElementById: (id: string) => ids[id] ?? null,
      createElement: createNode,
      addEventListener: () => {}
    },
    window: { confirm: () => true, addEventListener: () => {}, location: { search: "", pathname: "/", hash: "" }, history: { replaceState: () => {} } },
    navigator: {},
    Date, Map, Set, Array, Object, JSON, Promise, String, Number, Boolean, URLSearchParams, setTimeout, clearTimeout
  });
  context.window.document = context.document;
  context.window.navigator = context.navigator;
  vm.runInContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), context);
  const sharedPortal = context.RoomsPortal as Record<string, unknown>;
  context.RoomsPortal = {
    ...sharedPortal,
    actions: () => [{ name: "keeper.start", confirm: false }, { name: "keeper.open", confirm: false }],
    act: async (name: string, args: Record<string, unknown>, options?: Record<string, unknown>) => {
      requests.push({ name, args, options });
      return typeof reply === "function" ? await reply() : reply;
    },
    connect: (handlers: { onChange: (s: unknown) => void }) => {
      onChange = handlers.onChange;
      return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
    }
  };
  context.window.RoomsPortal = context.RoomsPortal;
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  onChange(state);
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
  const byFocus = (id: string) => walk(ids.page!).find(n => (n.attrs as Record<string, string>)["data-focus-id"] === id) ?? null;

  // Open "How things stand" and then New keeper in Lens.
  for (const fn of (ids.stand!.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  const toggle = byFocus("keeper-open|toggle")!;
  for (const fn of (toggle.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  const harnessSel = byFocus("keeper-open|harness")!;
  const name = byFocus("keeper-open|name")!;
  const modelInput = byFocus("keeper-open|model")!;
  const modelSelect = byFocus("keeper-open|model-select")!;
  expect((harnessSel.attrs as Record<string, string>)["aria-label"]).toBe("Server keeper harness");
  expect((modelInput.attrs as Record<string, string>)["aria-label"]).toBe("Claude model (optional)");
  expect((modelSelect.attrs as Record<string, string>)["aria-label"]).toBe("Suggested Claude model (advisory)");
  expect((modelSelect.children as Array<{ textContent: string }>).map(o => o.textContent)).toContain("Claude Shared");
  expect((modelSelect.children as Array<{ textContent: string }>).map(o => o.textContent)).not.toContain("Codex Shared");

  // Type name + Claude custom ID: opposite Codex Start button disabled & zero wrong-harness calls.
  name.value = "lens-k";
  for (const fn of (name.listeners as Record<string, Array<() => void>>).input ?? []) fn();
  modelInput.value = "claude-custom-1";
  for (const fn of (modelInput.listeners as Record<string, Array<() => void>>).input ?? []) fn();
  const codexBtn1 = byFocus("keeper-open|start-codex")!;
  expect(codexBtn1.disabled).toBe(true);
  for (const fn of (codexBtn1.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(requests).toHaveLength(0);

  // Switch Claude -> Codex: resets model to "", disables Full access, switches suggestions to Codex Shared.
  harnessSel.value = "codex";
  for (const fn of (harnessSel.listeners as Record<string, Array<() => void>>).change ?? []) fn();
  await flush();
  expect(byFocus("keeper-open|model")!.value).toBe("");
  expect(byFocus("keeper-open|full")!.disabled).toBe(true);
  const codexModelSel = byFocus("keeper-open|model-select")!;
  expect((codexModelSel.children as Array<{ textContent: string }>).map(o => o.textContent)).toContain("Codex Shared");
  expect((codexModelSel.children as Array<{ textContent: string }>).map(o => o.textContent)).not.toContain("Claude Shared");

  // Pick same-ID "shared-id" under Codex + redraw -> provenance stays Codex Shared, opposite Claude Start blocked!
  codexModelSel.value = "shared-id";
  for (const fn of (codexModelSel.listeners as Record<string, Array<() => void>>).change ?? []) fn();
  onChange(state);
  await flush();
  expect(byFocus("keeper-open|harness")!.value).toBe("codex");
  expect(byFocus("keeper-open|model")!.value).toBe("shared-id");
  expect(byFocus("keeper-open|start")!.disabled).toBe(true);

  // Switch Codex -> Claude resets model to "", re-enables Full access.
  const harnessSel2 = byFocus("keeper-open|harness")!;
  harnessSel2.value = "claude";
  for (const fn of (harnessSel2.listeners as Record<string, Array<() => void>>).change ?? []) fn();
  await flush();
  expect(byFocus("keeper-open|model")!.value).toBe("");
  expect(byFocus("keeper-open|full")!.disabled).toBe(false);

  // Switch back to Codex, pick gpt-5.3-codex, press Enter in name -> routes ONLY to Codex (never Claude)!
  const harnessSel3 = byFocus("keeper-open|harness")!;
  harnessSel3.value = "codex";
  for (const fn of (harnessSel3.listeners as Record<string, Array<() => void>>).change ?? []) fn();
  await flush();
  const codexInput = byFocus("keeper-open|model")!;
  codexInput.value = "gpt-5.3-codex";
  for (const fn of (codexInput.listeners as Record<string, Array<() => void>>).input ?? []) fn();

  // Stale button rejected after redraw; disabled active harness rejects Enter in both name and model fields.
  const staleBtn = byFocus("keeper-open|start-codex")!;
  const origMenu = state.keeper_menu;
  state.keeper_menu = [
    { action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true, model_choices: [{ id: "shared-id", label: "Claude Shared" }] },
      { args: { harness: "codex" }, label: "Start Codex", enabled: false, reason: "Requires macOS isolation", model_choices: [] }
    ] },
    origMenu[1]!
  ] as unknown as typeof state.keeper_menu;
  onChange(state);
  await flush();
  for (const fn of (staleBtn.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  for (const fn of (byFocus("keeper-open|name")!.listeners as Record<string, Array<(e?: unknown) => void>>).keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  for (const fn of (byFocus("keeper-open|model")!.listeners as Record<string, Array<(e?: unknown) => void>>).keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  await flush();
  expect(requests).toHaveLength(0);
  state.keeper_menu = origMenu;
  onChange(state);
  await flush();

  // U06: hold first keeper.start response pending (before view.intent exists!) via model-field Enter and verify harness/model/model-select are ALL disabled!
  let resolveFirst!: (val: Record<string, unknown>) => void;
  reply = () => new Promise<Record<string, unknown>>(resolve => { resolveFirst = resolve; });
  const modelLive = byFocus("keeper-open|model")!;
  for (const fn of (modelLive.listeners as Record<string, Array<(e?: unknown) => void>>).keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  expect(requests[0]).toEqual({ name: "keeper.start", args: { alias: "lens-k", harness: "codex", full: false, model: "gpt-5.3-codex" }, options: undefined });
  expect(byFocus("keeper-open|harness")?.disabled).toBe(true);
  expect(byFocus("keeper-open|model")?.disabled).toBe(true);
  expect(byFocus("keeper-open|model-select")?.disabled).toBe(true);
  resolveFirst({ ok: false, retry: true, request_id: "lens-retry-1" });
  await flush();
  onChange(state);
  await flush();
  reply = { ok: true, result: { alias: "lens-k", harness: "codex", status: "sign_in_needed", restricted: true, configured_model: "gpt-5.3-codex" }, request_id: "lens-retry-1" };
  const retryBtn = byFocus("keeper-open|start-codex")!;
  for (const fn of (retryBtn.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(requests[1]).toEqual({ name: "keeper.start", args: { alias: "lens-k", harness: "codex", full: false, model: "gpt-5.3-codex" }, options: { requestId: "lens-retry-1" } });

  // Start over restores harness + model; U03: desktop keeper.open NEVER sends or captures model (both initial & retry)!
  const overBtn = byFocus("keeper-open|start-over")!;
  for (const fn of (overBtn.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(byFocus("keeper-open|harness")?.value).toBe("codex");
  expect(byFocus("keeper-open|model")?.value).toBe("gpt-5.3-codex");
  reply = { ok: false, retry: true, request_id: "lens-open-retry-1" };
  const desktopBtn = byFocus("keeper-open|app:claude")!;
  for (const fn of (desktopBtn.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(requests[2]).toEqual({ name: "keeper.open", args: { alias: "lens-k", harness: "claude" }, options: undefined });
  expect("model" in requests[2]!.args).toBe(false);
  reply = { ok: true, result: { alias: "lens-k", harness: "claude", app: "Claude", opened: false, line: "paste" }, request_id: "lens-open-retry-1" };
  const desktopRetryBtn = byFocus("keeper-open|app:claude")!;
  for (const fn of (desktopRetryBtn.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(requests[3]).toEqual({ name: "keeper.open", args: { alias: "lens-k", harness: "claude" }, options: { requestId: "lens-open-retry-1" } });
  expect("model" in requests[3]!.args).toBe(false);
  const overBtn2 = byFocus("keeper-open|start-over")!;
  for (const fn of (overBtn2.listeners as Record<string, Array<() => void>>).click ?? []) fn();
  await flush();
  expect(byFocus("keeper-open|model")?.value).toBe("");
});

test("G14 Lens declares keeper.remote_control, shows desired/confirmed status, and confirms fenced toggle", async () => {
  const lensManifest = JSON.parse(fs.readFileSync(path.join(themeDir, "theme.json"), "utf8")) as { optional: { actions: string[] } };
  expect(lensManifest.optional.actions).toContain("keeper.remote_control");

  const fencedArgs = {
    alias: "night-keeper", mode: "off", worker_id: "keeper-night-keeper",
    generation: 1, session_id: "sess-1", expected_version: 2, inbox: "inbox-tok"
  };
  const posted: Array<{ name: string; args: unknown; options: unknown }> = [];
  const makeNode = (tag: string): Record<string, unknown> => {
    const children: Array<Record<string, unknown>> = [];
    const attrs: Record<string, string> = {};
    const listeners: Record<string, (e?: unknown) => void> = {};
    const node: Record<string, unknown> = {
      tag, children, attrs, listeners, className: "", hidden: false, disabled: false,
      setAttribute: (k: string, v: string) => { attrs[k] = String(v); },
      getAttribute: (k: string) => attrs[k] ?? null,
      addEventListener: (k: string, fn: (e?: unknown) => void) => { listeners[k] = fn; },
      appendChild: (c: Record<string, unknown>) => { children.push(c); return c; },
      focus: () => {},
      get textContent(): string { return children.length ? children.map(c => String(c.textContent ?? "")).join(" ") : String(node._text ?? ""); },
      set textContent(v: string) { node._text = String(v); children.length = 0; }
    };
    return node;
  };
  const walk = (root: Record<string, unknown>): Array<Record<string, unknown>> =>
    [root, ...((root.children as Array<Record<string, unknown>> | undefined) ?? []).flatMap(walk)];
  const ids: Record<string, Record<string, unknown>> = {
    standing: makeNode("p"), status: makeNode("p"), step: makeNode("button"),
    stand: makeNode("button"), page: makeNode("main"), "theme-bar": makeNode("footer")
  };
  let emitChange: (next: unknown) => void = () => {};
  const state = {
    rooms: new Map(), archived_rooms: [], needs: [],
    keepers: new Map([["night-keeper", {
      alias: "night-keeper", inbox: "inbox-tok", harness: "claude", reachable: true, rooms: [],
      server: { state: "idle", restricted: true, remote_desired: false, remote_supported: true, remote: "pending", remote_url: null },
      menu: [{
        action: "keeper.remote_control", args: fencedArgs, label: "Turn remote control off",
        enabled: true, reason: null, effect: "Turn remote control off for night-keeper"
      }]
    }]]),
    starting_keepers: [], keeper_menu: []
  };
  const context = vm.createContext({
    document: { getElementById: (id: string) => ids[id] ?? null, createElement: makeNode, activeElement: null },
    window: { confirm: () => true },
    RoomsPortal: {
      bindComposerSend: () => {},
      memberLabel: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
      memberDetail: (m: { id?: string } | string) => (typeof m === "string" ? m : m.id ?? ""),
      needText: (n: { summary: string }) => n.summary,
      actions: () => [{ name: "keeper.remote_control", confirm: true }],
      act: async (name: string, args: unknown, options: unknown) => {
        posted.push({ name, args, options });
        return { ok: true, result: { alias: "night-keeper", remote_desired: false, remote: "pending" } };
      },
      themes: () => [{ name: "lens", title: "Lens" }],
      activeTheme: () => "lens",
      busyReason: () => null,
      takeHandoff: () => null,
      switchTheme: async () => ({ ok: true }),
      serverKeeperLine: (keeper: { server?: { remote_desired?: boolean; remote?: string } }) => {
        const p = makeNode("p");
        p.textContent = keeper.server?.remote === "pending" && keeper.server?.remote_desired === false
          ? "server-run · idle · restricted · Remote Control pending (turning off)"
          : "server-run";
        return p;
      },
      managementActions: (items: Array<{ action: string; args: unknown; label: string }>, _sub: unknown, redraw: () => void) => {
        const wrap = makeNode("div");
        for (const item of items) {
          const btn = makeNode("button");
          btn.textContent = item.label;
          (btn.listeners as { click?: () => void }).click = () => {
            void (context.RoomsPortal as { act: (n: string, a: unknown, o: unknown) => Promise<unknown> })
              .act(item.action, item.args, { confirmed: true });
            redraw();
          };
          (wrap.appendChild as (c: Record<string, unknown>) => void)(btn);
        }
        return wrap;
      },
      connect: (handlers: { onChange: (next: unknown) => void }) => {
        emitChange = handlers.onChange;
        return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
      }
    },
    Date, Map, Set, Array, Object, JSON, Promise, String, Number
  });
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  emitChange(state);
  await new Promise(resolve => setImmediate(resolve));
  expect(String(ids.page!.textContent)).toContain("Remote Control pending (turning off)");
  const toggleBtn = walk(ids.page!).find(n => n.tag === "button" && n.textContent === "Turn remote control off")!;
  expect(toggleBtn).toBeDefined();
  (toggleBtn.listeners as { click: () => void }).click();
  await new Promise(resolve => setImmediate(resolve));
  expect(posted).toEqual([{ name: "keeper.remote_control", args: fencedArgs, options: { confirmed: true } }]);
});

test("G65/G66 lens persists staged model drafts across reload, flags fence/catalog drift on restore, and renders worker.recovery hooks", async () => {
  const persisted = new Map<string, unknown>();
  const makeTestNode = (tag: string): Record<string, unknown> => {
    const children: Array<Record<string, unknown>> = [];
    const attrs: Record<string, string> = {};
    const listeners: Record<string, () => void> = {};
    let _text = "";
    const node: Record<string, unknown> = {
      tag, children, attrs, listeners, value: "", disabled: false, className: "", hidden: false, parentNode: null,
      get textContent(): string { return children.length ? children.map(c => String(c.textContent ?? "")).join("") : _text; },
      set textContent(v: string) { _text = String(v); children.length = 0; },
      appendChild(c: Record<string, unknown>) { c.parentNode = node; children.push(c); return c; },
      replaceChild(n: Record<string, unknown>, o: Record<string, unknown>) {
        const idx = children.indexOf(o);
        if (idx >= 0) { n.parentNode = node; children[idx] = n; }
        return o;
      },
      setAttribute(k: string, v: string) { attrs[k] = String(v); },
      getAttribute(k: string) { return attrs[k] ?? null; },
      removeAttribute(k: string) { delete attrs[k]; },
      addEventListener(type: string, fn: () => void) { listeners[type] = fn; },
      querySelectorAll(sel: string) {
        const m = /^\[([^\]]+)\]$/.exec(sel);
        const attr = m ? m[1]! : "";
        return walkNodes(node).filter(n => attr && attr in (n.attrs as Record<string, string>));
      }
    };
    return node;
  };
  const walkNodes = (root: Record<string, unknown>): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [root];
    for (const c of (root.children as Array<Record<string, unknown>>) || []) out.push(...walkNodes(c));
    return out;
  };
  const makeReloadableLens = (modelOverrides: Record<string, unknown> = {}, workerRecovery: Record<string, unknown> | null = null) => {
    const ids: Record<string, Record<string, unknown>> = {
      standing: makeTestNode("p"),
      page: makeTestNode("main"),
      step: makeTestNode("button"),
      stand: makeTestNode("button"),
      models: makeTestNode("button"),
      "theme-bar": makeTestNode("div"),
      "portal-build": makeTestNode("div"),
      "portal-version": makeTestNode("span")
    };
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let emitChange: (next: unknown) => void = () => {};
    const state = {
      rooms: new Map([["r1", {
        id: "r1",
        name: "alpha",
        state: "open",
        agents: [{
          id: "claude:w1",
          display_name: "w1",
          harness: "claude",
          state: "idle",
          worker_id: "w-1",
          model: makeWorkerModel(modelOverrides)
        }]
      }]]),
      workers: new Map([["w-1", {
        id: "w-1",
        harness: "claude",
        room_id: "r1",
        agent_id: "claude:w1",
        desired: "running",
        hold_reason: null,
        generation_state: workerRecovery ? "starting" : "idle",
        queued_inputs: 0,
        ...(workerRecovery ? { recovery: workerRecovery } : {})
      }]]),
      keepers: new Map(),
      needs: []
    };
    const context = vm.createContext({
      document: {
        activeElement: null,
        getElementById: (id: string) => ids[id] ?? null,
        createElement: makeTestNode,
        addEventListener: () => {}
      },
      window: { confirm: () => true },
      RoomsPortal: {
        bindComposerSend: () => {},
        memberLabel: (m: { display_name?: string; id?: string } | string) => (typeof m === "string" ? m : m.display_name || m.id || ""),
        memberDetail: () => "",
        needText: (n: { summary: string }) => n.summary,
        actions: () => [
          { name: "models.preview", confirm: false },
          { name: "models.apply", confirm: false }
        ],
        saveState: (k: string, v: unknown) => { persisted.set(k, JSON.parse(JSON.stringify(v))); return true; },
        loadState: (k: string) => persisted.has(k) ? JSON.parse(JSON.stringify(persisted.get(k))) : null,
        clearState: (k: string) => { persisted.delete(k); },
        listState: (prefix: string) => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of persisted.entries()) if (k.startsWith(prefix)) out[k.slice(prefix.length)] = JSON.parse(JSON.stringify(v));
          return out;
        },
        formatRecoverySummary: (rec: { phase?: string; ahead?: number } | null) => rec ? `Recovery: ${rec.phase} (${rec.ahead ?? 0} ahead)` : "",
        act: async (name: string, args: Record<string, unknown>) => {
          calls.push({ name, args });
          return { ok: true, result: { confirmation: "conf-1", targets: [{ worker: "w-1", timing: "next_turn", reason: null }] } };
        },
        connect: (handlers: { onChange: (next: unknown) => void }) => {
          emitChange = handlers.onChange;
          return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
        }
      },
      Date, Map, Set, Array, Object, JSON, Promise, String, Number, Boolean
    });
    vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
    vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
    emitChange(state);
    const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
    return { ids, calls, flush, allNodes: () => walkNodes(ids.page!) };
  };

  // 1. Stage gpt-beta in first tab session.
  const first = makeReloadableLens();
  (first.ids.models!.listeners as { click: () => void }).click();
  await first.flush();
  const sel1 = first.allNodes().find(n => String((n.attrs as Record<string, string>)["data-focus-id"] ?? "").startsWith("model|select|"))!;
  sel1.value = "gpt-beta";
  (sel1.listeners as { change: () => void }).change();
  await first.flush();
  expect(first.calls.some(c => c.name === "models.preview")).toBe(true);

  // 2. Reload with identical fence & catalog digest -> restores staged selection and re-previews, plus shows worker.recovery hooks.
  const second = makeReloadableLens({}, { phase: "queued", ahead: 2, conversation: "same", cause: null, action: null });
  await second.flush();
  const sel2 = second.allNodes().find(n => String((n.attrs as Record<string, string>)["data-focus-id"] ?? "").startsWith("model|select|"))!;
  expect(sel2.value).toBe("gpt-beta");
  expect(second.calls.some(c => c.name === "models.preview")).toBe(true);
  const recNode = second.allNodes().find(n => (n.attrs as Record<string, string>)["data-recovery-phase"] === "queued");
  expect(recNode).toBeDefined();
  expect((recNode!.attrs as Record<string, string>)["data-recovery-ahead"]).toBe("2");
  expect((recNode!.attrs as Record<string, string>)["data-recovery-conversation"]).toBe("same");

  // 3. Reload when worker fence changed -> marks drift and refuses auto-preview.
  const third = makeReloadableLens({ fence: "222222222222222222222222" });
  await third.flush();
  expect(third.calls.filter(c => c.name === "models.preview")).toHaveLength(0);
  expect(String(third.ids.page!.textContent)).toContain("changed while page reloaded");
});

test("G66 Lens renders staggered recovery summary, queue position, rejoining, overdue attention, and distinguishes stopped, unknown, and orphan seats", async () => {
  const createNode = (tag: string) => {
    const node: Record<string, unknown> = {
      tag, children: [] as unknown[], className: "", attrs: {} as Record<string, string>,
      hidden: false, disabled: false, title: "", type: "", value: "", checked: false, id: "", _text: "",
      listeners: {} as Record<string, Array<(event?: unknown) => void>>
    };
    node.classList = { add() {}, remove() {}, toggle() {} };
    node.setAttribute = (k: string, v: string) => { (node.attrs as Record<string, string>)[k] = v; };
    node.getAttribute = (k: string) => (node.attrs as Record<string, string>)[k];
    node.focus = () => {};
    node.appendChild = (child: unknown) => { (node.children as unknown[]).push(child); return child; };
    node.addEventListener = (t: string, fn: (event?: unknown) => void) => {
      const map = node.listeners as Record<string, Array<(event?: unknown) => void>>;
      (map[t] = map[t] || []).push(fn);
    };
    Object.defineProperty(node, "textContent", {
      get() {
        const ch = node.children as Array<{ textContent: string }>;
        return String(node._text) + ch.map(c => c.textContent).join("");
      },
      set(v: string) { node._text = String(v); node.children = []; }
    });
    return node;
  };
  const walkNodes = (n: Record<string, unknown>): Array<Record<string, unknown>> =>
    [n, ...((n.children as Array<Record<string, unknown>>) || []).flatMap(walkNodes)];

  const ids: Record<string, Record<string, unknown>> = {
    standing: createNode("p"), status: createNode("p"), step: createNode("button"),
    stand: createNode("button"), models: createNode("button"), page: createNode("main"), "theme-bar": createNode("footer")
  };
  const room = {
    id: "room-rec", name: "alpha", path: "/tmp/alpha", state: "open", keeper: null, stick_holder: null,
    recovery: { total: 3, queued: 1, starting: 0, retrying: 0, rejoining: 2, overdue: 1, next_at: "2026-12-28T20:35:00.000Z" },
    agents: [
      {
        id: "codex:q1", harness: "codex", display_name: "codex-q", state: "recovering", worker_id: null, pairing: "recovering",
        recovery: { phase: "queued", ahead: 4, next_at: "2026-12-28T20:35:00.000Z", since: "2026-12-28T20:33:00.000Z", conversation: "same", cause: null, action: null },
        menu: []
      },
      {
        id: "claude:rj1", harness: "claude", display_name: "claude-rj", state: "recovering", worker_id: null, pairing: "recovering",
        recovery: { phase: "rejoining", ahead: 0, next_at: null, since: "2026-12-28T20:33:10.000Z", conversation: "same", cause: null, action: null },
        menu: []
      },
      {
        id: "grok:od1", harness: "grok", display_name: "grok-od", state: "lost", worker_id: null, pairing: "recovering",
        recovery: { phase: "rejoining", ahead: 0, next_at: null, since: "2026-12-28T20:29:00.000Z", conversation: "same", cause: null, action: null, overdue: true },
        menu: []
      },
      { id: "claude:st1", harness: "claude", display_name: "claude-stop", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "stopped", menu: [] },
      { id: "codex:uk1", harness: "codex", display_name: "codex-unk", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "server_unavailable", menu: [] },
      { id: "grok:or1", harness: "grok", display_name: "grok-orph", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "orphan", menu: [] }
    ],
    goals: [], blockers: [], menu: [], management_menu: [],
    management_workers: [
      { id: "w-stop-1", harness: "claude", desired: "stopped", category: "stopped", menu: [{ action: "worker.resume", args: { worker_id: "w-stop-1" }, label: "Start", enabled: true }] }
    ],
    counts: { agents: 6, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 4, open_goals: 0, open_blockers: 0 }
  };
  const state = {
    rooms: new Map([["room-rec", room]]),
    archived_rooms: [], keepers: new Map(), needs: [], workers: new Map(),
    workers_problem: null, starting_keepers: [], keeper_menu: [], model_targets: []
  };
  let emitChange: (s: unknown) => void = () => {};
  const context = vm.createContext({
    document: { activeElement: null, getElementById: (id: string) => ids[id] ?? null, createElement: createNode, addEventListener: () => {} },
    window: { confirm: () => true, addEventListener: () => {}, location: { search: "", pathname: "/", hash: "" }, history: { replaceState: () => {} } },
    navigator: {},
    Date, Map, Set, Array, Object, JSON, Promise, String, Number, Boolean, URLSearchParams, setTimeout, clearTimeout
  });
  context.window.document = context.document;
  context.window.navigator = context.navigator;
  vm.runInContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), context);
  const sharedPortal = context.RoomsPortal as Record<string, unknown>;
  context.RoomsPortal = {
    ...sharedPortal,
    actions: () => [{ name: "worker.resume", confirm: false }],
    act: async () => ({ ok: true, result: {} }),
    connect: (handlers: { onChange: (s: unknown) => void }) => {
      emitChange = handlers.onChange;
      return { state, messages: () => [], keeperMessages: () => [], loadMessages: async () => [], loadKeeperMessages: async () => [], closeKeeperMessages: () => {}, stop: () => {} };
    }
  };
  context.window.RoomsPortal = context.RoomsPortal;
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(themeDir, "app.js"), "utf8"), context);
  emitChange(state);
  await new Promise(r => setImmediate(r));

  const nodes = walkNodes(ids.page!);
  // Room-level recovering summary shows counts without inventing an ETA.
  const summaryNode = nodes.find(n => (n.attrs as Record<string, string>)["data-room-recovery-summary"] === "true");
  expect(summaryNode).toBeDefined();
  expect(String(summaryNode!.textContent)).toContain("Recovering 3 seats");
  expect(String(summaryNode!.textContent)).toContain("1 queued");
  expect(String(summaryNode!.textContent)).toContain("2 rejoining");
  expect(String(summaryNode!.textContent)).toContain("1 stalled");
  expect(String(summaryNode!.textContent)).not.toMatch(/\bmin(ute)?s?\b/i);

  const listItems = nodes.filter(n => n.tag === "li");
  const findRow = (needle: string) => listItems.find(li => String(li.textContent).includes(needle))!;

  // Queued recovering seat: shows queue position, NOT unlinked, NO worker-id authority.
  const qRow = findRow("q1");
  expect((qRow.attrs as Record<string, string>)["data-pairing"]).toBe("recovering");
  expect((qRow.attrs as Record<string, string>)["data-recovery-phase"]).toBe("queued");
  expect((qRow.attrs as Record<string, string>)["data-recovery-ahead"]).toBe("4");
  expect((qRow.attrs as Record<string, string>)["data-recovery-next-at"]).toBe("2026-12-28T20:35:00.000Z");
  expect((qRow.attrs as Record<string, string>)["data-worker-id"]).toBeUndefined();
  expect(String(qRow.textContent)).toContain("4 ahead");
  expect(String(qRow.textContent)).not.toContain("unlinked");

  // Rejoining seat & overdue rejoining seat.
  const rjRow = findRow("rj1");
  expect((rjRow.attrs as Record<string, string>)["data-recovery-phase"]).toBe("rejoining");
  expect(String(rjRow.textContent)).toContain("Rejoining room");
  expect(String(rjRow.textContent)).not.toContain("unlinked");

  const odRow = findRow("od1");
  expect((odRow.attrs as Record<string, string>)["data-recovery-overdue"]).toBe("true");
  expect(String(odRow.textContent)).toContain("Rejoining stalled — needs attention");

  // Distinct stopped, unknown, and genuine orphan seats.
  expect(String(findRow("st1").textContent)).toContain("stopped");
  expect(String(findRow("st1").textContent)).not.toContain("unlinked");
  expect(String(findRow("uk1").textContent)).toContain("unknown");
  expect(String(findRow("uk1").textContent)).not.toContain("unlinked");
  expect(String(findRow("or1").textContent)).toContain("unlinked");

  // Management worker keeps its independently authorized Start button and category hook.
  const stopW = findRow("w-stop-1");
  expect((stopW.attrs as Record<string, string>)["data-worker-category"]).toBe("stopped");
  expect(String(stopW.textContent)).toContain("Start");

  // Transition to paired clears room recovery summary.
  room.recovery = undefined as unknown as typeof room.recovery;
  room.agents = [
    { id: "codex:q1", harness: "codex", display_name: "codex-q", state: "idle", worker_id: "w-q1", pairing: "paired", menu: [] } as unknown as (typeof room.agents)[number]
  ];
  emitChange(state);
  await new Promise(r => setImmediate(r));
  const afterNodes = walkNodes(ids.page!);
  expect(afterNodes.find(n => (n.attrs as Record<string, string>)["data-room-recovery-summary"] === "true")).toBeUndefined();
  expect(String(ids.page!.textContent)).toContain("codex · idle");
});
