import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { discoverBuiltinThemes, loadPortalTheme, resolveThemeAsset } from "../src/portal/theme.js";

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
        return ch.length ? ch.map(c => c.textContent).join("") : String(node._text);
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
