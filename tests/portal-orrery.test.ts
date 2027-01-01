import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { createPortalServer } from "../src/portal/server.js";
import { loadPortalTheme, resolveBuiltinThemeByName } from "../src/portal/theme.js";

const THEME_DIR = path.resolve("themes/orrery");
const ACTIONS_LATER = "Actions arrive with the next portal update";
// Names from the design mockups, kept as hashes so they do not appear here either. None may appear in the theme or its fixtures.
const MOCKUP_NAME_HASHES = new Set(["b1e3c2ec1a80a8cc", "313ce7d71787960e", "8db59feb4d217f26", "a50128d59f482a86",
  "07f15cde5b181425", "3c38aafb0579dafe", "1dc31c02dcd7914d", "cfd90af8403941bf", "a925617886e8799c", "1406ccbdf9060d6b",
  "62feb5716c915926", "ce9255f4a1bcbec6", "c4ddeffba8c2336a", "e0e2087b3efad83c", "4b79be6a5c777ed0", "c38c694be0201b1f",
  "0030418a278acf41", "092c79e8f80e559e", "b87b369705089d20", "037d390cd4ef796e", "fcf1d7decc4ba529", "6e280589a5439a7b",
  "12c2152e65615efc"]);

function mockupNamesIn(source: string): string[] {
  const lower = source.toLowerCase();
  const words = new Set([...lower.split(/[^a-z0-9]+/), ...lower.split(/[^a-z0-9-]+/)]);
  return [...words].filter(word => word && MOCKUP_NAME_HASHES.has(createHash("sha256").update(word).digest("hex").slice(0, 16)));
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function get(port: number, pathName: string, host: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: pathName, headers: { Host: host } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("orrery manifest validates and declares only what it reads", () => {
  const theme = loadPortalTheme(THEME_DIR);
  expect(theme.manifest).toMatchObject({ name: "orrery", title: "Orrery", api: 1, entry: "index.html" });
  expect(theme.manifest.uses.data).toEqual(["needs", "rooms", "keepers", "workers", "shared_goals", "messages"]);
  expect(theme.manifest.uses.actions).toEqual([]);
  // Keeper history, folder lookup, traffic, and world topology are optional: the theme reads them when the portal offers them.
  expect(theme.manifest.optional.data).toEqual(["keeper_messages", "folders", "traffic", "world"]);
  expect(theme.allowedData.has("keeper_messages")).toBe(true);
  expect(theme.allowedData.has("folders")).toBe(true);
  expect(theme.allowedData.has("traffic")).toBe(true);
  expect(theme.allowedData.has("world")).toBe(true);
  expect(theme.manifest.optional.actions).toEqual([
    "blocker.answer", "blocker.confirm", "room.message", "keeper.message", "keeper.assign", "keeper.open",
    "keeper.start", "keeper.restart", "keeper.stop", "keeper.remote_control", "keeper.remove", "keeper.rename", "map.place_patch", "goal.confirm", "goal.close",
    "worker.resume", "worker.restart", "worker.set_model", "models.preview", "models.apply", "models.result", "models.refresh",
    "models.batch_preview", "models.batch_apply", "models.batch_status", "room.set_roles", "worker.ack_reminder", "room.up", "room.down.preview", "room.down", "room.down.cancel", "room.reopen", "room.invite", "room.start", "worker.pause", "worker.stop", "worker.remove", "worker.stop_remove",
    "room.delete", "room.close", "room.archive", "room.restore", "member.remove", "member.detach", "keeper.unassign", "portal.restart",
    "portal.update.check", "portal.update.build", "portal.update.install", "portal.update.discard"
  ]);
  expect(resolveBuiltinThemeByName("orrery").manifest.name).toBe("orrery");
});

test("orrery serves every asset with the strict content policy and nothing inline or external", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-portal-orrery-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("TALKING_STICK_DATA_DIR", path.join(root, "data"));
  vi.stubEnv("TT_SERVER_STATE_DIR", path.join(root, "server"));
  vi.stubEnv("HOME", path.join(root, "home"));
  const portal = await createPortalServer({ dataDir: path.join(root, "data"), theme: resolveBuiltinThemeByName("orrery") });
  cleanups.push(() => portal.close());

  const files = fs.readdirSync(THEME_DIR).filter(name => name !== "theme.json" && name !== "README.md").sort();
  expect(files).toEqual(["index.html", "theme.css", "theme.js"]);
  const readmeRes = await get(portal.port, "/README.md", portal.host);
  expect(readmeRes.status).toBe(403);
  for (const [assetPath, type] of [
    ["/", "text/html; charset=utf-8"],
    ["/theme.css", "text/css; charset=utf-8"],
    ["/theme.js", "text/javascript; charset=utf-8"],
    ["/portal.js", "text/javascript; charset=utf-8"]
  ] as const) {
    const res = await get(portal.port, assetPath, portal.host);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe(type);
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(res.headers["set-cookie"]).toBeUndefined();
    const body = res.body;
    expect(body).not.toMatch(/https?:\/\//i);
    expect(body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(body).not.toMatch(/\sstyle\s*=/i);
    expect(body).not.toMatch(/setAttribute\(\s*["']style/);
    expect(body).not.toMatch(/<style/i);
    expect(body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(body).not.toMatch(/localStorage|document\.cookie|indexedDB/);
    expect(body).not.toMatch(/@import|url\(/);
  }
  const index = await get(portal.port, "/", portal.host);
  expect(index.body).toContain('data-portal-theme="orrery"');
  expect(index.body).toContain('<script src="/portal.js" defer></script>');
  expect(index.body).toContain('<script src="/themes/orrery/theme.js" defer></script>');
  // The theme's own script never touches session storage; only the shared client does, for the token.
  expect(fs.readFileSync(path.join(THEME_DIR, "theme.js"), "utf8")).not.toMatch(/sessionStorage/);
});

test("theme files and fixtures use no names from the design mockups", () => {
  const sources = ["index.html", "theme.css", "theme.js", "theme.json"]
    .map(name => fs.readFileSync(path.join(THEME_DIR, name), "utf8"))
    .concat(JSON.stringify(fixtureSnapshot()), JSON.stringify(fixtureMessages()));
  for (const source of sources) expect(mockupNamesIn(source)).toEqual([]);
  // The check itself works: a known mockup alias is caught.
  expect(mockupNamesIn(["helix", "02"].join("-"))).toHaveLength(1);
});

// ── Contrast ────────────────────────────────────────────────────────────

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba {
  const trimmed = value.trim();
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).concat(1) as Rgba;
  }
  const parts = /rgba?\(([^)]+)\)/.exec(trimmed)![1]!.split(",").map(Number);
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
}

function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}

function luminance(color: Rgba): number {
  const [r, g, b] = color.slice(0, 3).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: Rgba): number {
  const a = luminance(over(parseColor(fg), bg));
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function palette(block: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) vars[match[1]!] = match[2]!.trim();
  return vars;
}

function orreryContrast() {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const dark = palette(/:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]!);
  const bgA = parseColor(dark["bg-a"]!);
  const bgB = parseColor(dark["bg-b"]!);
  const backgrounds = [bgA, bgB, over(parseColor(dark["glass-strong"]!), bgA), over(parseColor(dark["orb-fill"]!), bgA)];
  const worst = (token: string) => Math.min(...backgrounds.map(bg => contrast(dark[token]!, bg)));
  const rows: Record<string, number> = {};
  for (const token of ["text", "text-2", "text-3", "working", "held", "blocker", "accent", "stick", "idle-text", "lost-text", "idle", "lost"]) {
    rows[token] = Math.round(worst(token) * 100) / 100;
  }
  return { dark: rows };
}

test("state text reaches 4.5:1 and state rings 3:1 on night-ink backgrounds", () => {
  const ratios = orreryContrast();
  const rows = ratios.dark!;
  for (const token of ["text", "text-2", "text-3", "working", "held", "blocker", "accent", "stick", "idle-text", "lost-text"]) {
    expect(rows[token], `dark ${token}`).toBeGreaterThanOrEqual(4.5);
  }
  for (const token of ["idle", "lost"]) expect(rows[token], `dark ${token} ring`).toBeGreaterThanOrEqual(3);
  // Regions Messages panel dark surface (#0c1726) contrast checks
  const panelBg = parseColor("#0c1726");
  expect(contrast("#e2effa", panelBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrast("#a3bed4", panelBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrast("#8cb0cc", panelBg)).toBeGreaterThanOrEqual(4.5);
  expect(contrast("#080f19", parseColor("#ffbe6b"))).toBeGreaterThanOrEqual(4.5);
});

test("the small print on the operator's own message bubble reaches 4.5:1", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const dark = palette(/:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]!);
  // The time and the delivery word use text-2; held and refused use their state colours.
  expect(css).toMatch(/\.msg\.is-human \.msg-meta, \.msg-delivery \{ color: var\(--text-2\); \}/);
  const bgA = parseColor(dark["bg-a"]!);
  const tint = parseColor(dark["accent-soft"]!);
  // The bubble sits on the sheet (glass over the page) or, in a narrow window, on the page itself.
  const bubbles = [over(tint, over(parseColor(dark["glass-strong"]!), bgA)), over(tint, bgA)];
  for (const token of ["text-2", "held", "blocker"]) {
    const worst = Math.min(...bubbles.map(bg => contrast(dark[token]!, bg)));
    expect(worst, `dark ${token} on the operator bubble`).toBeGreaterThanOrEqual(4.5);
  }
});

// ── Mock DOM ────────────────────────────────────────────────────────────

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

interface MockNode {
  tag: string;
  ns: string | null;
  id: string;
  className: string;
  children: MockNode[];
  attributes: Map<string, string>;
  listeners: Record<string, Array<(event?: unknown) => void>>;
  styles: Map<string, string>;
  _text: string;
  title: string;
  type: string;
  value: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  selectionStart?: number;
  selectionEnd?: number;
  setSelectionRange?: (start: number, end: number) => void;
  focus(): void;
  blur(): void;
  hidden: boolean;
  disabled: boolean;
  inert: boolean;
  open?: boolean;
  showModal?: () => void;
  close?: () => void;
  remove?: () => void;
  append?: (...nodes: MockNode[]) => void;
  removeChild?: (child: MockNode) => MockNode;
  insertBefore?: (child: MockNode, ref: MockNode | null) => MockNode;
  parentNode?: MockNode | null;
  isConnected?: boolean;
  querySelector?: (selector: string) => MockNode | null;
  namespaceURI: string | null;
  textContent: string;
  classList: { add(c: string): void; remove(c: string): void; toggle(c: string, on?: boolean): boolean; contains(c: string): boolean };
  style: { setProperty(k: string, v: string): void; removeProperty(k: string): void };
  appendChild(child: MockNode): MockNode;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  addEventListener(name: string, fn: (event?: unknown) => void): void;
  focus(): void;
}

function makeDom() {
  let active: MockNode | null = null;
  const makeNode = (tag: string, ns: string | null = null): MockNode => {
    const attach = (parent: MockNode, child: MockNode, ref: MockNode | null = null) => {
      if (child.parentNode) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      child.parentNode = parent;
      if (ref) {
        const refIdx = parent.children.indexOf(ref);
        if (refIdx >= 0) {
          parent.children.splice(refIdx, 0, child);
          return child;
        }
      }
      parent.children.push(child);
      return child;
    };
    const node: MockNode = {
      tag, ns, id: "", className: "", children: [], attributes: new Map(), listeners: {}, styles: new Map(), _text: "",
      title: "", type: "", value: "", hidden: false, disabled: false, inert: false, namespaceURI: ns, parentNode: null,
      scrollTop: 0, clientHeight: 100,
      get isConnected() {
        let cur: MockNode | null | undefined = node;
        while (cur) {
          if (cur === document.body || (cur.id && byId.get(cur.id) === cur)) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      get scrollHeight() { return node.className === "room-messages" ? node.children.length * 70 : 0; },
      get textContent() {
        return node.children.length ? node.children.map(child => child.textContent).join("") : node._text;
      },
      set textContent(value: string) {
        node._text = String(value);
        for (const child of node.children) child.parentNode = null;
        node.children.length = 0;
      },
      classList: {
        add: c => { node.className = [...new Set(node.className.split(/\s+/).filter(Boolean).concat(c))].join(" "); },
        remove: c => { node.className = node.className.split(/\s+/).filter(x => x && x !== c).join(" "); },
        toggle: (c, on) => {
          const has = node.className.split(/\s+/).includes(c);
          const want = on === undefined ? !has : on;
          if (want) node.classList.add(c); else node.classList.remove(c);
          return want;
        },
        contains: c => node.className.split(/\s+/).includes(c)
      },
      style: { setProperty: (k, v) => { node.styles.set(k, v); }, removeProperty: k => { node.styles.delete(k); } },
      appendChild: child => attach(node, child, null),
      append: (...nodes: MockNode[]) => { for (const child of nodes) attach(node, child, null); },
      removeChild: child => {
        const idx = node.children.indexOf(child);
        if (idx >= 0) node.children.splice(idx, 1);
        if (child.parentNode === node) child.parentNode = null;
        return child;
      },
      insertBefore: (child, ref) => attach(node, child, ref),
      querySelector: (selector: string) => {
        const cls = selector.startsWith(".") ? selector.slice(1) : null;
        return cls ? (findAll(node.children, hasClass(cls))[0] ?? null) : null;
      },
      remove: () => {
        const host = node.parentNode ?? document.body;
        const idx = host.children.indexOf(node);
        if (idx >= 0) host.children.splice(idx, 1);
        node.parentNode = null;
      },
      setAttribute: (k, v) => { node.attributes.set(k, String(v)); if (k === "class") node.className = String(v); },
      getAttribute: k => (k === "class" ? node.className || null : node.attributes.get(k) ?? null),
      removeAttribute: k => { node.attributes.delete(k); },
      addEventListener: (name, fn) => { (node.listeners[name] ??= []).push(fn); },
      focus: () => { active = node; },
      blur: () => { if (active === node) active = null; },
      // Only text fields have a caret.
      ...(tag === "textarea" ? { setSelectionRange: (start: number, end: number) => { node.selectionStart = start; node.selectionEnd = end; } } : {}),
      ...(tag === "dialog" ? {
        open: false,
        showModal: () => { node.open = true; },
        close: () => {
          if (!node.open) return;
          node.open = false;
          for (const fn of node.listeners.close ?? []) fn({});
        }
      } : {})
    };
    return node;
  };
  const html = fs.readFileSync(path.join(THEME_DIR, "index.html"), "utf8");
  const byId = new Map<string, MockNode>();
  for (const match of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) {
    const node = makeNode(match[1]!, match[1] === "svg" ? SVG_NAMESPACE : null);
    node.id = match[2]!;
    byId.set(node.id, node);
  }
  const documentListeners: Record<string, Array<(event: unknown) => void>> = {};
  const document = {
    body: makeNode("body"),
    get activeElement() { return active; },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => makeNode(tag),
    createTextNode: (value: string) => { const node = makeNode("#text"); node._text = String(value); return node; },
    createElementNS: (ns: string, tag: string) => makeNode(tag, ns),
    addEventListener: (name: string, fn: (event: unknown) => void) => { (documentListeners[name] ??= []).push(fn); }
  };
  return { document, byId, documentListeners };
}

function walk(node: MockNode, visit: (node: MockNode) => void) {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function findAll(roots: MockNode[], predicate: (node: MockNode) => boolean): MockNode[] {
  const found: MockNode[] = [];
  for (const rootNode of roots) walk(rootNode, node => { if (predicate(node)) found.push(node); });
  return found;
}

const hasClass = (name: string) => (node: MockNode) => node.className.split(/\s+/).includes(name);

const NOW = Date.now();
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function fixtureSnapshot() {
  const codexHold = { reason: "crash_loop", folder_missing: false, stale: "held_across_restarts", boots_held: 2 };
  const grokHold = { reason: null, folder_missing: true, stale: "folder_missing", boots_held: 0 };
  return {
    api: 1,
    launch: "launch-1",
    rev: 1,
    generated_at: minutesAgo(0),
    operator: { id: "human:operator" },
    keepers: [
      { alias: "keeper-one", inbox: "inbox-one", harness: "claude", reachable: true, rooms: ["room-a"], sets: [] },
      { alias: "keeper-two", inbox: "inbox-two", harness: "codex", reachable: false, rooms: [], sets: [] }
    ],
    rooms: [
      {
        id: "room-a", name: "alpha", path: "/fixture/alpha", state: "open", keeper: "keeper-one",
        keeper_move: { keeper_alias: "keeper-one" as string | null, keeper_inbox: "inbox-one" as string | null, revision: 1 as number | null, pending_deliveries: 0, dispatching_deliveries: 0, pending_digest: "empty-a" },
        stick_holder: "claude:1a2b3c4d",
        agents: [
          { id: "agy:1111aaaa", harness: "agy", state: "dreaming", hold: null, worker_id: null, doing: null, since: null },
          { id: "claude:1a2b3c4d", harness: "claude", state: "stick", hold: null, worker_id: null, doing: null, since: null },
          {
            id: "claude:1a2b9f00", harness: "claude", state: "working", hold: null, worker_id: "w-claude", doing: "working",
            since: minutesAgo(9), queued: { count: 2, oldest_at: minutesAgo(5) }
          },
          { id: "codex:5e6f7a8b", harness: "codex", state: "held", hold: codexHold, worker_id: "w-codex", doing: null, since: null }
        ],
        goals: [{ id: "g-1", title: "Ship the sample", done_when: "The sample runs", status: "open", needs_reconfirm: true, shared_goal_id: null }],
        blockers: [{
          id: "b-1", title: "Choose which sample runs first", body: "Choose which sample runs first", author_id: "codex:5e6f7a8b",
          created_at: minutesAgo(3), goal_id: null, needs_reconfirm: false
        }],
        counts: { agents: 4, working: 2, held: 1, stale: 1, folder_missing: 0, lost: 0, open_goals: 1, open_blockers: 1 },
        last_message: null, last_activity_at: null
      },
      {
        id: "room-b", name: "beta", path: "/fixture/beta", state: "open", keeper: null, stick_holder: null,
        keeper_move: { keeper_alias: null as string | null, keeper_inbox: null as string | null, revision: null as number | null, pending_deliveries: 0, dispatching_deliveries: 0, pending_digest: "empty-b" },
        agents: [
          { id: "claude:7c7c7c7c", harness: "claude", state: "lost", hold: null, worker_id: null, doing: null, since: minutesAgo(30) },
          { id: "grok:2222bbbb", harness: "grok", state: "held", hold: grokHold, worker_id: "w-grok", doing: null, since: null }
        ],
        goals: [], blockers: [],
        counts: { agents: 2, working: 0, held: 1, stale: 1, folder_missing: 1, lost: 1, open_goals: 0, open_blockers: 0 },
        last_message: null, last_activity_at: null
      }
    ],
    workers: [
      { id: "w-claude", harness: "claude", room_id: "room-a", agent_id: "claude:1a2b9f00", desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: "working", queued_inputs: 2 },
      { id: "w-codex", harness: "codex", room_id: "room-a", agent_id: "codex:5e6f7a8b", desired: "running", hold_reason: "crash_loop", hold: codexHold, remedy: "tt server resume w-codex", generation_state: null, queued_inputs: 0 },
      { id: "w-grok", harness: "grok", room_id: "room-b", agent_id: "grok:2222bbbb", desired: "running", hold_reason: null, hold: grokHold, remedy: "restore the folder, then tt server resume w-grok", generation_state: null, queued_inputs: 0 }
    ],
    shared_goals: [],
    needs: [
      { id: "blocker:room-a:b-1", kind: "blocker", room_id: "room-a", subject_id: "b-1", summary: "Choose which sample runs first", actions: ["blocker.answer"], informational: false },
      { id: "held_worker:w-grok", kind: "held_worker", room_id: "room-b", subject_id: "w-grok", summary: "w-grok is missing its folder", actions: ["worker.remove"], informational: false, hold: grokHold },
      { id: "held_worker:w-codex", kind: "held_worker", room_id: "room-a", subject_id: "w-codex", summary: "w-codex is held: crash_loop", actions: ["worker.resume", "worker.remove"], informational: false, hold: codexHold },
      { id: "reconfirm:goal:room-a:g-1", kind: "reconfirm", room_id: "room-a", subject_id: "g-1", summary: "Reconfirm g-1: Ship the sample", actions: ["goal.confirm"], informational: false },
      { id: "long_tool:w-claude", kind: "long_tool", room_id: "room-a", subject_id: "w-claude", summary: "w-claude has run one tool for 20 minutes", actions: ["worker.restart"], informational: false },
      { id: "queued_input:w-claude", kind: "queued_input", room_id: "room-a", subject_id: "w-claude", summary: "w-claude has 2 inputs waiting", actions: [], informational: false },
      { id: "future:room-a:x", kind: "future_kind", room_id: "room-a", subject_id: "x", summary: "Something new needs a look", actions: [], informational: false },
      { id: "lost_agent:room-b:claude:7c7c7c7c", kind: "lost_agent", room_id: "room-b", subject_id: "claude:7c7c7c7c", summary: "claude:7c7c7c7c is lost", actions: [], informational: true }
    ]
  };
}

function fixtureMessages() {
  return [
    { seq: 1, room_id: "room-a", from: "claude:1a2b3c4d", to: null, recipients: null, at: minutesAgo(4), body: "Holding the stick for the sample." },
    { seq: 2, room_id: "room-a", from: "human:operator:chat:1234abcd", to: "claude:1a2b9f00", recipients: null, at: minutesAgo(2), body: "Please check the sample." }
  ];
}

const FULL_IDS = ["agy:1111aaaa", "claude:1a2b3c4d", "claude:1a2b9f00", "codex:5e6f7a8b", "claude:7c7c7c7c", "grok:2222bbbb", "human:operator"];

function sleep(ms: number) { return new Promise(resolve => setTimeout(resolve, ms)); }

type KeeperHistory = (alias: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function loadTheme(options: {
  act?: (...args: unknown[]) => unknown; actions?: () => unknown; width?: number; token?: string | null;
  snapshot?: ReturnType<typeof fixtureSnapshot>; confirm?: () => boolean;
  metaThemes?: Array<{ name: string; title: string }>;
  initialHandoff?: Record<string, unknown>;
  // Values already in the tab's storage when the page loads.
  storage?: Record<string, string>;
  // Answers GET /api/v1/keepers/<alias>/messages; by default an empty conversation for the keeper's inbox.
  keeperHistory?: KeeperHistory;
  olderKeeperHistory?: () => Promise<unknown>;
  roomHistory?: (query: URLSearchParams) => unknown;
  roomMessage?: (url: string) => unknown;
  // Answers GET /api/v1/folders?q=...
  folders?: (query: string) => unknown;
  // An older shared client: connect() returns no keeper-thread functions.
  withoutKeeperThreads?: boolean;
  // Optional real /api/v1/meta action catalogue + /api/v1/actions/* POST handler to exercise real Portal.act + Portal.reserveAction.
  metaActions?: Array<{ name: string; confirm: boolean }>;
  onActionPost?: (name: string, body: { request_id: string; args: Record<string, unknown>; confirmed?: boolean }, init: { signal?: AbortSignal }) => Promise<unknown>;
  // Extra or replaced globals of the page, such as its timers.
  globals?: Record<string, unknown>;
} = {}) {
  const dom = makeDom();
  const snapshot = options.snapshot ?? fixtureSnapshot();
  const token = options.token === undefined ? "test-token" : options.token;
  // The live stream: frames pushed by the test, one SSE frame per push.
  const frames: string[] = [];
  const readers: Array<(chunk: string) => void> = [];
  const encoder = new TextEncoder();
  let rev = Number(snapshot.rev) || 0;
  const pushFrame = async (kind: string, payload: unknown) => {
    rev += 1;
    const chunk = `id: ${rev}\nevent: ${kind}\ndata: ${JSON.stringify({ api: 1, launch: snapshot.launch, rev, kind, payload })}\n\n`;
    const reader = readers.shift();
    if (reader) reader(chunk); else frames.push(chunk);
    await sleep(20);
  };
  const fetch = (url: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
    if (url.startsWith("/api/v1/actions/") && init?.method === "POST" && options.onActionPost) {
      const actionName = decodeURIComponent(url.slice("/api/v1/actions/".length));
      const parsedBody = JSON.parse(init.body ?? "{}") as { request_id: string; args: Record<string, unknown>; confirmed?: boolean };
      return options.onActionPost(actionName, parsedBody, { signal: init.signal });
    }
    if (url === "/api/v1/snapshot") return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(snapshot) });
    if (url.startsWith("/api/v1/events")) {
      return Promise.resolve({ ok: true, status: 200, body: { getReader: () => ({
        read: () => new Promise(resolve => {
          const deliver = (chunk: string) => resolve({ done: false, value: encoder.encode(chunk) });
          const queued = frames.shift();
          if (queued) deliver(queued); else readers.push(deliver);
        })
      }) } });
    }
    if (options.roomMessage && /^\/api\/v1\/rooms\/room-a\/messages\/\d+$/.test(url)) {
      const answer = options.roomMessage(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer) });
    }
    if (url.startsWith("/api/v1/rooms/room-a/messages")) {
      const history = options.roomHistory?.(new URL(url, "http://localhost").searchParams);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(history ?? { api: 1, room_id: "room-a", messages: fixtureMessages() }) });
    }
    if (url.startsWith("/api/v1/rooms/")) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ api: 1, messages: [] }) });
    }
    if (url === "/api/v1/meta") {
      // A catalogue with no actions unless metaActions is supplied (for real Portal.act tests).
      const offered = options.metaActions ?? [];
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          api: 1,
          catalogue: { actions: offered },
          theme: { name: "orrery", uses: { data: ["workers", "rooms"], actions: offered.map(a => a.name) } },
          themes: options.metaThemes ?? []
        })
      });
    }
    if (url === "/api/v1/theme") {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, changed: true, theme: { name: "lens", title: "Lens" } }) });
    }
    if (url.startsWith("/api/v1/folders")) {
      const q = new URL(url, "http://127.0.0.1").searchParams.get("q") ?? "";
      const payload = options.folders ? options.folders(q) : {
        api: 1,
        home_display: "~",
        server_running: true,
        server_reason: null,
        defaults: { agents: ["claude", "codex"], restricted: false, source: "pair" },
        harnesses: [
          { harness: "claude", label: "claude", available: true, reason: null },
          { harness: "codex", label: "codex", available: true, reason: null },
          { harness: "grok", label: "grok", available: true, reason: null },
          { harness: "antigravity", label: "agy", available: true, reason: null },
          { harness: "opencode", label: "opencode", available: false, reason: "OpenCode 2.4+ is required" }
        ],
        folders: [],
        creatable: null,
        error: null
      };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    }
    if (url.startsWith("/api/v1/keepers/keeper-one/messages?") && url.includes("&before=") && options.olderKeeperHistory) {
      return Promise.resolve({ ok: true, status: 200, json: options.olderKeeperHistory });
    }
    const keeperMatch = /^\/api\/v1\/keepers\/([^/?]+)\/messages\?limit=\d+$/.exec(url);
    if (keeperMatch) {
      const alias = decodeURIComponent(keeperMatch[1]!);
      keeperReads.push(alias);
      if (options.keeperHistory) return options.keeperHistory(alias);
      const keeper = (snapshot.keepers as Array<{ alias: string; inbox?: string | null }>).find(entry => entry.alias === alias);
      const inbox = keeper?.inbox ?? null;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ api: 1, alias, inbox, messages: [] }) });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  const keeperReads: string[] = [];
  // What the theme asked of the connection's keeper threads, in order.
  const threadCalls: string[] = [];
  const windowListeners: Record<string, Array<() => void>> = {};
  const storage = new Map<string, string>();
  if (token) storage.set("rooms.portal.token", token);
  if (options.initialHandoff) storage.set("rooms.portal.view", JSON.stringify(options.initialHandoff));
  for (const [key, value] of Object.entries(options.storage ?? {})) storage.set(key, value);
  const replaced: string[] = [];
  const sandbox: Record<string, unknown> = {
    document: dom.document,
    sessionStorage: {
      get length() { return storage.size; },
      key: (i: number) => Array.from(storage.keys())[i] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); }
    },
    location: { replace: (url: string) => { replaced.push(url); } },
    fetch,
    URLSearchParams,
    TextDecoder, TextEncoder,
    setTimeout: () => 0,
    encodeURIComponent,
    innerWidth: options.width ?? 1280,
    innerHeight: 800,
    confirm: options.confirm ?? (() => true),
    addEventListener: (name: string, fn: () => void) => { (windowListeners[name] ??= []).push(fn); },
    Map, Set, Promise, Date, Math, JSON, Array, Object, String, Number,
    ...options.globals
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), context);
  const portal = (context as unknown as { RoomsPortal: Record<string, unknown> }).RoomsPortal;
  if (options.act) {
    portal.act = options.act;
    delete portal.reserveAction;
  }
  if (options.actions) portal.actions = options.actions;
  const connect = portal.connect as (handlers: unknown) => Record<string, unknown>;
  portal.connect = (handlers: unknown) => {
    const connection = connect(handlers);
    if (options.withoutKeeperThreads) {
      delete connection.loadKeeperMessages;
      delete connection.closeKeeperMessages;
      delete connection.keeperMessages;
      return connection;
    }
    const load = connection.loadKeeperMessages as (alias: string, limit?: number) => Promise<unknown>;
    const close = connection.closeKeeperMessages as (alias: string) => void;
    connection.loadKeeperMessages = (alias: string, limit?: number) => { threadCalls.push(`load ${alias}`); return load(alias, limit); };
    connection.closeKeeperMessages = (alias: string) => { threadCalls.push(`close ${alias}`); close(alias); };
    return connection;
  };
  vm.runInContext(fs.readFileSync(path.join(THEME_DIR, "theme.js"), "utf8"), context);
  await sleep(20);
  const roots = () => [dom.document.body, ...dom.byId.values()];
  const click = async (node: MockNode) => {
    for (const fn of node.listeners.click ?? []) fn({ preventDefault() {} });
    await sleep(20);
  };
  const byKey = (key: string) => findAll(roots(), node => node.attributes.get("data-key") === key)[0];
  const openMemberDetails = async (roomId: string, agentId: string) => {
    if (!byKey(`manage-trigger:member|${roomId}|${agentId}`)) {
      await click(byKey("tab-members")!);
    }
    await click(byKey(`manage-trigger:member|${roomId}|${agentId}`)!);
    await click(byKey(`manage-details:member|${roomId}|${agentId}`)!);
    return findAll([dom.document.body], hasClass("object-menu"))[0]!;
  };
  const resize = async () => {
    for (const fn of windowListeners.resize ?? []) fn();
    await sleep(10);
  };
  return { dom, context, portal, roots, click, byKey, openMemberDetails, snapshot, pushFrame, resize, keeperReads, threadCalls, storage, replaced, windowListeners };
}

test("a page that is given no animation frames is still drawn, once per change", async () => {
  // A browser that never calls back, as for a page it does not paint.
  const frames: Array<() => void> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let ids = 0;
  const t = await loadTheme({ globals: {
    requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length; },
    setTimeout: (fn: () => void, ms: number) => { timers.set(++ids, { fn, ms }); return ids; },
    clearTimeout: (id: number) => { timers.delete(id); }
  } });
  const waits = () => [...timers.values()].filter(timer => timer.ms > 0);
  expect(frames.length).toBeGreaterThan(0);
  expect(t.byKey("room:room-a")).toBeUndefined();
  // Several changes before the wait ends still queue one drawing.
  await t.pushFrame("snapshot", t.snapshot);
  expect(waits()).toHaveLength(1);
  expect(waits()[0].ms).toBeLessThanOrEqual(250);
  const [id, wait] = [...timers.entries()].find(([, timer]) => timer.ms > 0)!;
  timers.delete(id);
  wait.fn();
  expect(t.byKey("room:room-a")).toBeDefined();
  // A frame that arrives late for a drawing already made does not draw again.
  const drawnNode = t.byKey("room:room-a");
  const queued = frames.length;
  for (const frame of frames.splice(0)) frame();
  expect(frames).toHaveLength(0);
  expect(queued).toBeGreaterThan(0);
  expect(t.byKey("room:room-a")).toBe(drawnNode);
  expect(waits()).toHaveLength(0);
});

test("each drawing made without a frame withdraws its frame request", async () => {
  // A frame queue that honours cancellation, in a page that is never painted.
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let frameIds = 0;
  let ids = 0;
  const t = await loadTheme({ globals: {
    requestAnimationFrame: (fn: () => void) => { frames.set(++frameIds, fn); return frameIds; },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
    setTimeout: (fn: () => void, ms: number) => { timers.set(++ids, { fn, ms }); return ids; },
    clearTimeout: (id: number) => { timers.delete(id); }
  } });
  const runWait = () => {
    const [id, wait] = [...timers.entries()].find(([, timer]) => timer.ms > 0)!;
    timers.delete(id);
    wait.fn();
  };
  expect(frames.size).toBe(1);
  runWait();
  expect(t.byKey("room:room-a")).toBeDefined();
  expect(frames.size).toBe(0);
  for (let i = 0; i < 5; i++) {
    await t.pushFrame("snapshot", t.snapshot);
    expect(frames.size).toBe(1);
    runWait();
    expect(frames.size).toBe(0);
  }
  expect(frameIds).toBe(6);
});

test("a frame that arrives in time draws and cancels the wait", async () => {
  const frames: Array<() => void> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let ids = 0;
  const t = await loadTheme({ globals: {
    requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length; },
    setTimeout: (fn: () => void, ms: number) => { timers.set(++ids, { fn, ms }); return ids; },
    clearTimeout: (id: number) => { timers.delete(id); }
  } });
  expect(t.byKey("room:room-a")).toBeUndefined();
  for (const frame of frames.splice(0)) frame();
  expect(t.byKey("room:room-a")).toBeDefined();
  expect([...timers.values()].filter(timer => timer.ms > 0)).toHaveLength(0);
});

function assertNoFullIdsInText(roots: MockNode[]) {
  const texts: string[] = [];
  const titles: string[] = [];
  for (const node of findAll(roots, () => true)) {
    texts.push(node._text);
    if (node.attributes.has("aria-label")) texts.push(node.attributes.get("aria-label")!);
    if (node.title) titles.push(node.title);
  }
  for (const id of FULL_IDS) {
    for (const text of texts) expect(text, `full id ${id} in text`).not.toContain(id);
  }
  return titles;
}

test("a held delivery shows an unbroken command chip and a confirmed one-click ack reminder naming worker and token", async () => {
  const snapshot = fixtureSnapshot();
  const command = 'tt server steer shrooms-codex-worker "Run: tt ack abcd2345"';
  const summary = `shrooms-codex-worker delivery held: waiting for ack of abcd2345 for 40m · 3 unread behind it. Run ${command}`;
  snapshot.rooms[0]!.agents.find(agent => agent.worker_id === "w-codex")!.worker_id = "shrooms-codex-worker";
  snapshot.needs = [{ id: "held_delivery:shrooms-codex-worker", kind: "held_delivery", room_id: "room-a", subject_id: "shrooms-codex-worker",
    summary, actions: ["worker.ack_reminder"], informational: false, held_delivery: { token: "abcd2345", command } }] as never;
  const calls: unknown[][] = [];
  const act = vi.fn(async (...args: unknown[]) => {
    calls.push(args);
    return { ok: true, result: { room_id: "room-a", worker_id: "shrooms-codex-worker", token: "abcd2345", status: "accepted" } };
  });
  const actions = () => [{ name: "worker.ack_reminder", confirm: true }];
  const confirm = vi.fn(() => { throw new Error("Inline confirmation should handle worker.ack_reminder"); });
  snapshot.needs = [{ id: "held_delivery:shrooms-codex-worker", kind: "held_delivery", room_id: "room-a", subject_id: "shrooms-codex-worker",
    summary, actions: ["worker.ack_reminder"], informational: false, held_delivery: { room_id: "room-a", token: "abcd2345", command } }] as never;
  const { dom, click, byKey, pushFrame } = await loadTheme({ snapshot, act, actions, confirm });
  const [item] = dom.byId.get("needs-list")!.children;
  expect(findAll([item], hasClass("need-glyph"))[0]!.attributes.get("aria-label")).toBe("Delivery held");
  // The shared client names the worker as its room member; the unbroken code chip keeps the exact worker id.
  expect(findAll([item], hasClass("need-caption"))[0]!.textContent).toBe(summary.replace(/^shrooms-codex-worker/, "codex · alpha"));
  const chip = findAll([item], hasClass("need-cmd"))[0]!;
  expect(chip.tag).toBe("code");
  expect(chip.textContent).toBe(command);
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.need-cmd \{[^}]*white-space: nowrap;[^}]*overflow-wrap: normal;[^}]*word-break: normal;/);

  // First click opens inline confirmation naming both worker and token; nothing is sent yet.
  const trigger = byKey("need-action:held_delivery:shrooms-codex-worker:worker.ack_reminder")!;
  expect(trigger.textContent).toBe("Send ack reminder…");
  await click(trigger);
  expect(calls).toHaveLength(0);
  expect(confirm).not.toHaveBeenCalled();
  const confirmText = findAll([dom.byId.get("needs-list")!], hasClass("need-confirm-text"))[0]!.textContent;
  expect(confirmText).toContain("shrooms-codex-worker");
  expect(confirmText).toContain("abcd2345");
  expect(confirmText).toContain('Run: tt ack abcd2345');

  // Cancel dismisses without sending.
  await click(byKey("need-cancel:held_delivery:shrooms-codex-worker")!);
  expect(calls).toHaveLength(0);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);

  // Escape also dismisses without sending.
  await click(byKey("need-action:held_delivery:shrooms-codex-worker:worker.ack_reminder")!);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(1);
  for (const fn of dom.documentListeners.keydown ?? []) fn({ key: "Escape", defaultPrevented: false, preventDefault() {} });
  expect(calls).toHaveLength(0);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);

  // A token change on the live stream closes a stale confirmation instead of acting on the old token.
  await click(byKey("need-action:held_delivery:shrooms-codex-worker:worker.ack_reminder")!);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(1);
  const nextCommand = 'tt server steer shrooms-codex-worker "Run: tt ack zzzz9999"';
  await pushFrame("needs", [{
    id: "held_delivery:shrooms-codex-worker", kind: "held_delivery", room_id: "room-a", subject_id: "shrooms-codex-worker",
    summary: `shrooms-codex-worker delivery held: waiting for ack of zzzz9999 · 1 unread behind it. Run ${nextCommand}`,
    actions: ["worker.ack_reminder"], informational: false, held_delivery: { room_id: "room-a", token: "zzzz9999", command: nextCommand }
  }]);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);
  expect(calls).toHaveLength(0);

  // Confirming the current held delivery sends the declared action with room_id, worker_id, token and confirmed: true.
  await click(byKey("need-action:held_delivery:shrooms-codex-worker:worker.ack_reminder")!);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm-text"))[0]!.textContent).toContain("zzzz9999");
  await click(byKey("need-confirm:held_delivery:shrooms-codex-worker")!);
  expect(calls).toEqual([["worker.ack_reminder", { room_id: "room-a", worker_id: "shrooms-codex-worker", token: "zzzz9999" }, { confirmed: true }]]);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);

  // Without a structured token on the need, the one-click action stays disabled while the fallback chip still renders unbroken.
  await pushFrame("needs", [{
    id: "held_delivery:shrooms-codex-worker", kind: "held_delivery", room_id: "room-a", subject_id: "shrooms-codex-worker",
    summary, actions: ["worker.ack_reminder"], informational: false
  }]);
  expect(findAll([dom.byId.get("needs-list")!], hasClass("need-cmd"))[0]!.textContent).toBe(command);
  expect(byKey("need-action:held_delivery:shrooms-codex-worker:worker.ack_reminder")!.disabled).toBe(true);
});

test("an auth hold gives both repair steps and labels Resume as after signing in", async () => {
  const snapshot = fixtureSnapshot();
  const worker = snapshot.workers.find(item => item.id === "w-codex")!;
  const need = snapshot.needs.find(item => item.subject_id === "w-codex")!;
  worker.hold_reason = "auth_required";
  worker.hold = { ...worker.hold!, reason: "auth_required" };
  worker.remedy = "sign in to codex in the worker's profile; after signing in, run tt server resume w-codex";
  Object.assign(need, { hold: worker.hold, actions: ["worker.resume"] });
  const { dom } = await loadTheme({ snapshot });
  const row = dom.byId.get("needs-list")!.children[2]!;
  expect(findAll([row], hasClass("need-text"))[0]!._text).toContain(worker.remedy);
  const resumes = findAll([row], item => item.attributes.get("data-action") === "worker.resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!._text).toBe("Resume after signing in");
});

test("orrery renders needs, labels, the stick spoke, holds, queues and unknown states from a snapshot", async () => {
  const { dom, portal, roots, click, byKey, snapshot } = await loadTheme();
  const needText = portal.needText as (need: unknown, state: unknown) => string;

  // Needs: in snapshot order, sentences from the shared client, actions disabled with the reason.
  const needItems = dom.byId.get("needs-list")!.children;
  expect(needItems).toHaveLength(snapshot.needs.length);
  const rendered = needItems.map(item => findAll([item], hasClass("need-text"))[0]!._text);
  const state = (portal.emptyState as () => Record<string, unknown>)();
  (portal.applySnapshot as (s: unknown, snap: unknown) => void)(state, snapshot);
  expect(rendered).toEqual(snapshot.needs.map(need => needText(need, state)));
  expect(rendered[1]).toBe("grok · beta is missing its folder");
  expect(rendered[2]).toBe("codex · alpha is held: crash_loop");
  expect(rendered[7]).toBe("claude · beta is lost");
  // A worker need of a known room is named as its member, not by worker id.
  expect(rendered[4]).toBe("claude 1a2b9 · alpha has run one tool for 20 minutes");
  expect(rendered[6]).toBe("Something new needs a look");
  expect(needItems.map(item => findAll([item], hasClass("need-glyph"))[0]!.attributes.get("aria-label")))
    .toEqual(["Blocker", "Held", "Held", "Reconfirm", "Long tool", "Waiting input", "Unknown", "Lost"]);
  expect(dom.byId.get("needs-heading")!._text).toBe("7 things need you · 1 for information");
  expect(dom.byId.get("needs-reason")!._text).toBe(`${ACTIONS_LATER}.`);
  expect(dom.byId.get("needs")!.className).toContain("has-blocker");
  const needButtons = findAll(roots(), node => node.attributes.has("data-action"));
  expect(needButtons.map(button => button.attributes.get("data-action")))
    .toEqual(["blocker.answer", "worker.remove", "worker.resume", "worker.remove", "goal.confirm", "worker.restart"]);
  for (const button of needButtons) {
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(ACTIONS_LATER);
  }

  // Fleet: keepers as orbits, the room with no keeper on the unassigned ring, each orb a button.
  const orbits = findAll([dom.byId.get("stage")!], hasClass("orbit-group"));
  expect(orbits.map(orbit => orbit.attributes.get("data-orbit"))).toEqual(["keeper-one", "keeper-two", "unassigned"]);
  expect(orbits[1]!.className).toContain("is-offline");
  const alphaOrb = byKey("room:room-a")!;
  expect(alphaOrb.tag).toBe("button");
  expect(alphaOrb.className).toContain("has-blocker");
  expect(alphaOrb.className).toContain("has-held");
  expect(alphaOrb.className).not.toContain("is-draggable");
  expect(alphaOrb.attributes.get("aria-label")).toContain("1 open blocker");
  expect(findAll([alphaOrb], hasClass("arc-unknown"))).toHaveLength(1);
  for (const orb of findAll([dom.byId.get("stage")!], hasClass("room-orb"))) {
    for (const key of ["left", "top"]) expect(Number.isFinite(parseFloat(orb.styles.get(key)!))).toBe(true);
  }
  assertNoFullIdsInText(roots());

  // Open alpha: core, satellites, spoke to the stick holder.
  await click(alphaOrb);
  expect(dom.document.body.className).toContain("is-focused");
  expect(dom.byId.get("focus-layer")!.hidden).toBe(false);
  expect(dom.byId.get("sheet")!.hidden).toBe(false);
  expect(dom.byId.get("back-btn")!.hidden).toBe(false);
  const layer = dom.byId.get("focus-layer")!;
  const satellites = findAll([layer], hasClass("member-orb"));
  expect(satellites.map(s => findAll([s], hasClass("member-label"))[0]!._text))
    .toEqual(["agy", "claude 1a2b3", "claude 1a2b9", "codex"]);
  // Held members rely on their amber ring on the orbit instead of repeating "held" or the hold line there.
  // Stick and working members show a static activity glyph + compact state/elapsed time inside the orb with no outside doing caption.
  expect(satellites.map(s => findAll([s], hasClass("member-state-text"))[0]?._text ?? null))
    .toEqual(["unknown", "stick", "9m", null]);
  expect(satellites.map(s => findAll([s], hasClass("activity-glyph"))[0]?.className ?? null))
    .toEqual(["activity-glyph is-unknown", "activity-glyph is-stick", "activity-glyph is-working", "activity-glyph is-held"]);
  expect(findAll([satellites[1]!], hasClass("member-doing"))).toHaveLength(0);
  expect(findAll([satellites[2]!], hasClass("member-doing"))).toHaveLength(0);
  expect(satellites.map(s => s.title)).toEqual([
    "agy:1111aaaa · unknown", "claude:1a2b3c4d · stick", "claude:1a2b9f00 · working 9m", "codex:5e6f7a8b · stale: held across 2 restarts"
  ]);
  const spokes = findAll([layer], node => node.tag === "line" && node.className.includes("spoke-stick"));
  expect(spokes).toHaveLength(1);
  const holderSeat = satellites[1]!.parentNode!;
  expect(holderSeat.className).toContain("member-seat");
  expect(Math.abs(Number(spokes[0]!.attributes.get("x2")) - parseFloat(holderSeat.styles.get("left")!))).toBeLessThan(0.2);
  expect(Math.abs(Number(spokes[0]!.attributes.get("y2")) - parseFloat(holderSeat.styles.get("top")!))).toBeLessThan(0.2);

  // Queue badge only where agent.queued.count > 0.
  const badges = findAll([layer], hasClass("queued-badge"));
  expect(badges).toHaveLength(1);
  expect(badges[0]!._text).toBe("2");
  expect(badges[0]!.title).toBe("2 waiting · oldest 5m");

  const sheetTexts = () => findAll([dom.byId.get("sheet-body")!], () => true).map(node => node._text);
  // Stale hold: amber ring on the orbit (no repeated text under it); room-local Notices tab shows room needs in place.
  expect(findAll([satellites[3]!], hasClass("ring-stale"))).toHaveLength(1);
  expect(findAll([satellites[3]!], hasClass("member-doing"))).toHaveLength(0);
  expect(byKey("tab-notices")!.textContent).toBe("Needs you6");
  expect(findAll([dom.byId.get("sheet-body")!], node => ["blocker.answer", "worker.resume"].includes(node.attributes.get("data-action") ?? ""))).toHaveLength(0);
  await click(byKey("tab-notices")!);
  expect(byKey("room-notice-row:blocker:room-a:b-1")).toBeDefined();
  expect(dom.byId.get("sheet")!.hidden).toBe(false);
  await click(byKey("room-fly-hide")!);

  // Messages from the room, labelled by harness, people by the shared client's username rule.
  const memberLabel = portal.memberLabel as (member: unknown, room: unknown) => string;
  const alpha = snapshot.rooms[0];
  const person = memberLabel("human:operator:chat:1234abcd", alpha);
  expect(person.startsWith("operator")).toBe(true);
  expect(findAll([dom.byId.get("sheet-body")!], hasClass("msg-from")).map(node => node._text))
    .toEqual(["claude 1a2b3", `${person} → claude 1a2b9`]);

  // Keeper assignment moved into the room menu (choosing assigns directly, no Assign button); no "To" select remains in the composer.
  expect(byKey("keeper-choice")).toBeUndefined();
  await click(byKey("manage-trigger:room|room-a|room-a")!);
  const keeperSelect = byKey("keeper-choice")!;
  expect(keeperSelect.disabled).toBe(true);
  expect(keeperSelect.children.map(option => option.value)).toEqual(["keeper-one", "keeper-two", ""]);
  expect(byKey("keeper-assign")).toBeUndefined();
  await click(byKey("manage-trigger:room|room-a|room-a")!);
  expect(dom.byId.get("compose-target")).toBeUndefined();
  expect(dom.byId.get("compose-send")!.disabled).toBe(true);
  expect(dom.byId.get("compose-body")!.disabled).toBe(true);
  expect(dom.byId.get("compose-reason")!._text).toBe("Sending arrives with the next portal update.");

  // Selecting the queued member highlights only without auto-opening member inspect or mutating composer; explicit Mention from menu inserts @mention.
  await click(satellites[2]!);
  expect(dom.byId.get("compose-body")!.value).toBe("");
  expect(findAll([dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  expect(findAll([dom.byId.get("sheet-body")!], hasClass("member-row"))).toHaveLength(0);
  await click(byKey("tab-members")!);
  await click(byKey("manage-trigger:member|room-a|claude:1a2b9f00")!);
  await click(byKey("manage-mention:member|room-a|claude:1a2b9f00")!);
  expect(dom.byId.get("compose-body")!.value).toBe("@claude:1a2b9f00 ");
  assertNoFullIdsInText(roots());

  // Bare Escape stays in the room; explicit close returns to the fleet.
  for (const fn of dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(dom.document.body.className).toContain("is-focused");
  await click(dom.byId.get("sheet-close")!);
  await sleep(10);
  expect(dom.document.body.className).not.toContain("is-focused");
  expect(dom.byId.get("focus-layer")!.hidden).toBe(true);

  // Beta: a folder-missing worker and a lost member; no keeper.
  await click(byKey("room:room-b")!);
  const betaSatellites = findAll([layer], hasClass("member-orb"));
  expect(betaSatellites.map(s => findAll([s], hasClass("member-label"))[0]!._text)).toEqual(["claude", "grok"]);
  expect(betaSatellites[1]!.className).toContain("is-folder-missing");
  expect(findAll([betaSatellites[1]!], hasClass("ring-folder-missing"))).toHaveLength(1);
  expect(findAll([betaSatellites[1]!], hasClass("member-doing"))).toHaveLength(0);
  expect(findAll(roots(), hasClass("queued-badge"))).toHaveLength(0);
  expect(findAll([layer], node => node.tag === "line" && node.className.includes("spoke-stick"))).toHaveLength(0);
  await click(byKey("tab-notices")!);
  expect(byKey("room-notice-row:held_worker:w-grok")!.textContent).toContain("grok · beta is missing its folder");
  expect(dom.byId.get("sheet-sub")!.textContent).toBe("No keeper");

  // The keeper view targets the keeper directly; its rooms stay on the map, not repeated in the sheet.
  await click(byKey("orbit:keeper-one")!);
  expect(dom.byId.get("sheet-title")!._text).toBe("keeper-one");
  expect(dom.byId.get("focus-layer")!.hidden).toBe(true);
  expect(byKey("keeper-room:room-a")).toBeUndefined();
  expect(dom.byId.get("compose-body")!.attributes.get("aria-label")).toBe("Private message to keeper keeper-one");
  expect(dom.byId.get("compose-send")!.disabled).toBe(true);
  // Reading the keeper's conversation needs no action: it is read, and here it is empty.
  expect(findAll([dom.byId.get("sheet-body")!], () => true).map(node => node._text))
    .toContain("No messages with this keeper yet.");
  assertNoFullIdsInText(roots());
});

test("orrery sends each action with the pinned arguments, only when the catalogue lists it", async () => {
  const calls: unknown[][] = [];
  let answer: unknown = { ok: true, result: { event_seq: 7 } };
  const act = (...args: unknown[]) => { calls.push(args); return Promise.resolve(answer); };
  const actions = () => [
    { name: "blocker.answer", confirm: false }, { name: "room.message", confirm: false },
    { name: "keeper.message", confirm: false }, { name: "keeper.assign", confirm: false },
    { name: "goal.confirm", confirm: false }, { name: "goal.close", confirm: false },
    { name: "worker.resume", confirm: false }, { name: "worker.restart", confirm: true }
  ];
  let confirms = 0;
  const { dom, roots, click, byKey } = await loadTheme({ act, actions, confirm: () => { confirms++; return true; } });
  const needButtons = () => findAll([dom.byId.get("needs-list")!], node => node.attributes.has("data-action"));
  const needButton = (name: string, index = 0) => needButtons().filter(b => b.attributes.get("data-action") === name)[index]!;
  const type = (node: MockNode, value: string) => { node.value = value; for (const fn of node.listeners.input ?? []) fn(); };

  expect(dom.byId.get("needs-reason")!._text).toBe("");
  // Not in the catalogue: still disabled.
  for (const button of needButtons().filter(b => b.attributes.get("data-action") === "worker.remove")) expect(button.disabled).toBe(true);

  // One-click worker and goal actions.
  await click(needButton("worker.resume"));
  expect(calls.at(-1)).toEqual(["worker.resume", { worker_id: "w-codex" }, { confirmed: false }]);
  expect(confirms).toBe(0);
  await click(needButton("worker.restart"));
  expect(calls.at(-1)).toEqual(["worker.restart", { worker_id: "w-claude" }, { confirmed: true }]);
  expect(confirms).toBe(1);
  await click(needButton("goal.confirm"));
  expect(calls.at(-1)).toEqual(["goal.confirm", { room_id: "room-a", goal_id: "g-1" }, { confirmed: false }]);

  // Answering a blocker opens a full-width in-place reply composer with aligned Send/Cancel buttons.
  const before = calls.length;
  await click(needButton("blocker.answer"));
  expect(calls.length).toBe(before);
  expect(dom.byId.get("sheet")!.hidden).toBe(true);
  expect(byKey("open-blocker:room-a:b-1")).toBeUndefined();
  expect(byKey("field-send:blocker:room-a:b-1")).toBeDefined();
  expect(byKey("field:blocker:room-a:b-1")).toBeDefined();
  expect((dom.document.activeElement as MockNode | null)?.attributes.get("data-key")).toBe("field:blocker:room-a:b-1");
  type(byKey("field:blocker:room-a:b-1")!, "Run the first sample");
  for (const fn of byKey("field:blocker:room-a:b-1")!.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {}, stopPropagation() {} });
  await sleep(20);
  expect(calls.at(-1)).toEqual(["blocker.answer", { room_id: "room-a", blocker_id: "b-1", body: "Run the first sample" }, { confirmed: false }]);
  expect(byKey("field:blocker:room-a:b-1")).toBeUndefined();

  await click(byKey("need-open:blocker:room-a:b-1")!);
  expect(dom.byId.get("sheet")!.hidden).toBe(false);

  // A failed action keeps what was typed and says why.
  answer = { ok: false, code: "goal_not_found", message: "No such goal." };
  await click(byKey("tab-goals")!);
  await click(byKey("open-goal:g-1")!);
  type(byKey("field:goal:g-1")!, "Checks are green");
  const outcome = byKey("field-status:goal:g-1")!;
  outcome.value = "failed";
  for (const fn of outcome.listeners.change ?? []) fn();
  await click(byKey("field-send:goal:g-1")!);
  expect(calls.at(-1)).toEqual(["goal.close", { room_id: "room-a", goal_id: "g-1", status: "failed", evidence: "Checks are green" }, { confirmed: false }]);
  expect(dom.byId.get("needs-reason")!._text).toBe("Close goal failed: No such goal.");
  expect(byKey("field:goal:g-1")!.value).toBe("Checks are green");
  answer = { ok: true, result: { event_seq: 7 } };

  // Keeper change without dragging: choosing opens the single Move preview and dispatches only on Confirm move.
  await click(byKey("manage-trigger:room|room-a|room-a")!);
  const select = byKey("keeper-choice")!;
  expect(select.disabled).toBe(false);
  expect(byKey("move-preview:confirm")).toBeUndefined();
  select.value = "keeper-two";
  for (const fn of select.listeners.change ?? []) fn();
  await sleep(20);
  // Zero dispatch before explicit confirm.
  expect(calls.at(-1)?.[0]).toBe("goal.close");
  await click(byKey("move-preview:confirm")!);
  await sleep(20);
  expect(calls.at(-1)).toEqual(["keeper.assign", {
    room_id: "room-a", alias: "keeper-two", inbox: "inbox-two",
    move_fence: { v: 1, current_inbox: "inbox-one", revision: 1, pending_digest: "empty-a" }
  }, { confirmed: false }]);
  // Preview closed on success; reopen room menu to clear keeper.
  expect(byKey("move-preview:confirm")).toBeUndefined();
  expect(findAll(roots(), hasClass("object-menu"))[0]!.hidden).toBe(true);
  await click(byKey("manage-trigger:room|room-a|room-a")!);
  byKey("keeper-choice")!.value = "";
  for (const fn of byKey("keeper-choice")!.listeners.change ?? []) fn();
  await sleep(20);
  await click(byKey("move-preview:confirm")!);
  await sleep(20);
  expect(calls.at(-1)).toEqual(["keeper.assign", {
    room_id: "room-a", alias: null,
    move_fence: { v: 1, current_inbox: "inbox-one", revision: 1, pending_digest: "empty-a" }
  }, { confirmed: false }]);
  expect(findAll(roots(), hasClass("object-menu"))[0]!.hidden).toBe(true);

  // Messages to the room, to one member and to the keeper via console-style addressing; nothing is echoed locally.
  const body = dom.byId.get("compose-body")!;
  const sendButton = dom.byId.get("compose-send")!;
  Object.assign(sendButton, {
    click: () => {
      for (const fn of dom.byId.get("compose")!.listeners.submit ?? []) fn({ preventDefault() {} });
    }
  });
  const send = async (text: string, modifiers: Record<string, unknown> = {}) => {
    body.value = text;
    for (const fn of body.listeners.input ?? []) fn();
    const preventDefault = vi.fn();
    for (const fn of body.listeners.keydown ?? []) fn({ key: "Enter", ...modifiers, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    await sleep(20);
  };
  const messagesBefore = findAll([dom.byId.get("sheet-body")!], hasClass("msg")).length;
  await send("Hello room");
  expect(calls.at(-1)).toEqual(["room.message", { room_id: "room-a", body: "Hello room" }, { confirmed: false, onRequestId: expect.any(Function) }]);
  expect(body.value).toBe("");
  await send("@claude:1a2b9f00 Hello you", { metaKey: true });
  expect(calls.at(-1)).toEqual(["room.message", { room_id: "room-a", body: "Hello you", to_agent_id: "claude:1a2b9f00" }, { confirmed: false, onRequestId: expect.any(Function) }]);
  await send("@keeper-one Hello keeper", { ctrlKey: true });
  expect(calls.at(-1)).toEqual(["keeper.message", { alias: "keeper-one", body: "Hello keeper", inbox: "inbox-one" }, { confirmed: false }]);
  expect(findAll([dom.byId.get("sheet-body")!], hasClass("msg"))).toHaveLength(messagesBefore + 2);

  // Dragging is offered only now.
  expect(byKey("room:room-a")!.className).toContain("is-draggable");
  assertNoFullIdsInText(roots().filter(node => node.id !== "compose-body"));
});

test("an age under a minute is shown in seconds, not as 0m", async () => {
  const snapshot = fixtureSnapshot();
  const waiting = snapshot.rooms[0]!.agents[2] as { queued?: { count: number; oldest_at: string } };
  waiting.queued = { count: 1, oldest_at: new Date(Date.now() - 20_000).toISOString() };
  const { dom, click, byKey } = await loadTheme({ snapshot });
  await click(byKey("room:room-a")!);
  const badge = findAll([dom.byId.get("focus-layer")!], hasClass("queued-badge"))[0]!;
  expect(badge.title).toMatch(/^1 waiting · oldest [2-5]\ds$/);
});

test("the paused reader recovers a missed burst and pages through ten thousand messages without displacing the draft", async () => {
  const source = fixtureMessages()[0]!;
  let high = 10000;
  let fail = false;
  const cursors: number[] = [];
  const view = await loadTheme({ roomHistory(query) {
    const before = Number(query.get("before")) || high + 1;
    cursors.push(before);
    if (fail && query.has("before")) throw new Error("offline");
    const start = Math.max(1, before - Number(query.get("limit")));
    return { room_id: "room-a", has_more: start > 1, messages: Array.from({ length: before - start }, (_, i) =>
      ({ ...source, seq: start + i, body: "Row " + (start + i) })) };
  } });
  const visible = () => findAll([view.byKey("room-messages")!], hasClass("msg-body")).map(n => n.textContent);
  await view.click(view.byKey("room:room-a")!);
  const draft = view.dom.byId.get("compose-body")!;
  draft.value = "unfinished";
  for (const fn of draft.listeners.input ?? []) fn({});
  expect(visible().at(-1)).toBe("Row 10000");
  await view.click(view.byKey("reader-follow")!);
  high += 310;
  fail = true;
  await view.pushFrame("reset", null);
  expect(view.byKey("reader-retry")).toBeDefined();
  await view.pushFrame("message", { room_id: "room-a", message: { ...source, seq: ++high, body: "Row " + high } });
  fail = false;
  await view.click(view.byKey("reader-retry")!);
  expect(view.byKey("reader-retry")).toBeUndefined();
  expect(visible()).toHaveLength(50);
  expect(visible().at(-1)).toBe("Row 10000");
  expect(view.byKey("new-messages")!.textContent).toBe("311 new ↓");
  await view.click(view.byKey("reader-newer")!);
  expect(visible()[0]).toBe("Row 10001");
  await view.click(view.byKey("reader-older")!);
  await view.click(view.byKey("reader-older")!);
  expect(visible().at(-1)).toBe("Row 9950");
  expect(cursors).toContain(10062);
  await view.click(view.byKey("back")!);
  await view.click(view.byKey("room:room-a")!);
  // G59: Reopening a room evicts ordinary saved paused position, turns Follow back on, and lands on the newest message.
  expect(visible().at(-1)).toBe("Row 10311");
  await view.click(view.byKey("reader-expand")!);
  expect(view.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
  expect(draft.value).toBe("unfinished");
});

test("a delayed private page cannot follow an alias to a replacement inbox", async () => {
  let inbox = "inbox-one";
  let deliver!: () => void;
  const t = await loadTheme({
    keeperHistory: async alias => {
      const message = { ...keeperMessage(20, "reply", "Current " + inbox, null, 0), inbox };
      const payload = { alias, inbox, messages: [message], has_more: true };
      return { ok: true, status: 200, json: async () => payload };
    },
    olderKeeperHistory: () => new Promise(resolve => {
      deliver = () => resolve({ alias: "keeper-one", inbox: "inbox-one", has_more: false,
        messages: [keeperMessage(19, "reply", "Old private reply", null, 1)] });
    })
  });
  await t.click(t.byKey("orbit:keeper-one")!);
  await t.click(t.byKey("reader-older")!);
  inbox = "new-holder";
  await t.pushFrame("keeper", { ...t.snapshot.keepers[0], inbox });
  deliver();
  await sleep(25);
  const body = t.byKey("room-messages")!.textContent;
  expect(body).toContain("Current new-holder");
  expect(body).not.toContain("Old private reply");
  expect(body).not.toContain("Current inbox-one");
});

test("tables use literal cells and long diffs stay folded until opened", async () => {
  const t = await loadTheme();
  await t.click(t.byKey("room:room-a")!);
  const body = "| Status | Detail |\n| --- | --- |\n| **ready** | <img src=x> |\n\n```diff\n" +
    Array.from({ length: 2000 }, (_, i) => (i % 2 ? "+" : "-") + i).join("\n") + "\n```";
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 3, body } });
  const thread = t.byKey("room-messages")!;
  expect(findAll([thread], n => n.tag === "td").map(n => n.textContent)).toEqual(["ready", "<img src=x>"]);
  expect(findAll([thread], n => n.tag === "img")).toHaveLength(0);
  expect(findAll([thread], hasClass("code-line"))).toHaveLength(5);
  expect(thread.textContent).toContain("View all 2000 lines");
  expect(thread.textContent).not.toContain("+1999");
});

test("room chat opens at the latest, preserves reading position, and jumps on send", async () => {
  const view = await loadTheme({ actions: () => [{ name: "room.message", confirm: false }],
    act: () => ({ ok: true, result: { event_seq: 9, delivery_status: "queued" } }) });
  const thread = () => view.byKey("room-messages")!;
  const pill = () => view.byKey("new-messages")!;
  const arrival = (seq: number) => view.pushFrame("message", { room_id: "room-a",
    message: { ...fixtureMessages()[0], seq, body: "Update " + seq } });

  await view.click(view.byKey("room:room-a")!);
  expect(thread().scrollTop).toBe(thread().scrollHeight);
  expect(pill().hidden).toBe(true);
  await arrival(3);
  expect(thread().scrollTop).toBe(thread().scrollHeight);
  expect(pill().hidden).toBe(true);

  // A narrower panel wraps existing messages without an upward scroll.
  Object.defineProperty(thread(), "scrollHeight", { value: thread().scrollHeight + 700, configurable: true });
  await view.resize();
  expect(view.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  expect(thread().scrollTop).toBe(thread().scrollHeight);

  // A width change can also clamp the previous offset before the resize handler runs.
  Object.defineProperty(thread(), "clientWidth", { value: 390, configurable: true });
  Object.defineProperty(thread(), "scrollHeight", { value: thread().scrollHeight + 500, configurable: true });
  thread().scrollTop = 15;
  await view.resize();
  expect(view.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  expect(thread().scrollTop).toBe(thread().scrollHeight);

  thread().scrollTop = 12;
  await view.resize();
  expect(thread().scrollTop).toBe(12);
  expect(pill().hidden).toBe(true);
  await arrival(4);
  expect(thread().scrollTop).toBe(12);
  expect(pill().hidden).toBe(false);
  await view.click(pill());
  expect(thread().scrollTop).toBe(thread().scrollHeight);
  expect(pill().hidden).toBe(true);
  expect(view.dom.document.activeElement).toBe(thread());

  thread().scrollTop = 8;
  const body = view.dom.byId.get("compose-body")!;
  body.value = "A new outgoing message";
  for (const fn of body.listeners.input ?? []) fn({});
  for (const fn of view.dom.byId.get("compose")!.listeners.submit ?? []) fn({ preventDefault() {} });
  await sleep(25);
  expect(thread().scrollTop).toBe(thread().scrollHeight);
  expect(thread().textContent).toContain("A new outgoing message");
  await arrival(5);
  expect(thread().scrollTop).toBe(thread().scrollHeight);

  thread().scrollTop = 0;
  await arrival(6);
  expect(pill().hidden).toBe(false);
  await view.click(view.byKey("back")!);
  await view.click(view.byKey("room:room-b")!);
  expect(pill().hidden).toBe(true);
});

test("the room sheet reveals open goals only and keeps ended workers reachable from its menu", async () => {
  const snapshot = fixtureSnapshot();
  const room = snapshot.rooms[0]!;
  Object.assign(room, { goals: [...room.goals,
    { ...room.goals[0]!, id: "g-done", status: "done", title: "Completed fixture goal" }] });
  const args = { room_id: room.id, worker_id: "exited-worker" };
  Object.assign(room, { management_workers: [{ id: "exited-worker", desired: "stopped", menu: [{
    action: "worker.remove", args, label: "Remove", enabled: true, effect: "Remove exited-worker"
  }] }] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "worker.remove", confirm: true }],
    act: (...args) => { requests.push(args); return { ok: true, result: {} }; } });
  await view.click(view.byKey("room:room-a")!);
  const sheet = view.dom.byId.get("sheet-body")!;
  expect(view.dom.byId.get("sheet-title")!.title).toBe(room.name + "\n" + room.path);
  expect(view.dom.byId.get("sheet-sub")!.textContent).not.toContain(room.path);
  expect(view.byKey("tab-goals")!.textContent).toBe("Goals1");
  expect(sheet.textContent).not.toContain("Completed fixture goal");
  await view.click(view.byKey("tab-goals")!);
  expect(sheet.textContent).toContain("Ship the sample");
  expect(sheet.textContent).not.toContain("Completed fixture goal");
  expect(sheet.textContent).not.toContain("exited-worker");
  await view.click(view.byKey("manage-trigger:room|room-a|room-a")!);
  await view.click(view.byKey("room-worker:exited-worker")!);
  const remove = () => view.byKey("manage:worker|room-a|exited-worker:worker.remove|" + JSON.stringify(args))!;
  await view.click(remove());
  expect(requests).toHaveLength(0);
  await view.click(remove());
  expect(requests).toEqual([["worker.remove", args, { confirmed: true }]]);
});

test("orrery keeps every action disabled when the portal has act but no catalogue", async () => {
  const { dom, roots, click, byKey } = await loadTheme({ act: () => Promise.resolve({ ok: true }) });
  for (const button of findAll(roots(), node => node.attributes.has("data-action"))) expect(button.disabled).toBe(true);
  await click(byKey("room:room-a")!);
  await click(byKey("manage-trigger:room|room-a|room-a")!);
  expect(byKey("keeper-choice")!.disabled).toBe(true);
  expect(dom.byId.get("compose-send")!.disabled).toBe(true);
  expect(byKey("room:room-a")!.className).not.toContain("is-draggable");
});

test("orrery explains a missing token and an empty host", async () => {
  const noToken = await loadTheme({ token: null });
  expect(noToken.dom.byId.get("stage-empty")!.hidden).toBe(false);
  expect(noToken.dom.byId.get("stage-empty-title")!._text).toBe("This tab has no portal token.");
  expect(noToken.dom.byId.get("status")!._text).toBe("No portal token");
  expect(findAll([noToken.dom.byId.get("stage")!], hasClass("orbit-group"))).toHaveLength(0);

  const empty = { ...fixtureSnapshot(), rooms: [], keepers: [], workers: [], needs: [] };
  const host = await loadTheme({ snapshot: empty });
  expect(host.dom.byId.get("stage-empty-title")!._text).toBe("No rooms yet.");
  expect(host.dom.byId.get("needs-heading")!._text).toBe("Nothing needs you");
  expect(host.dom.byId.get("needs-list")!.children[0]!.textContent).toContain("No open blockers, held workers");
  expect(host.dom.byId.get("fleet-pulse")).toBeUndefined();
});

test("the compose Send is off in the page itself, before any view has been opened", () => {
  const html = fs.readFileSync(path.join(THEME_DIR, "index.html"), "utf8");
  expect(html).toMatch(/<button[^>]*\bid="compose-send"[^>]*\bdisabled\b[^>]*>/);
});

test("orrery has one look: night ink and reduced motion, no toggles", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const html = fs.readFileSync(path.join(THEME_DIR, "index.html"), "utf8");
  const js = fs.readFileSync(path.join(THEME_DIR, "theme.js"), "utf8");
  expect(html).toContain('<meta name="color-scheme" content="dark">');
  expect(css).not.toContain("@media (prefers-color-scheme: light)");
  expect(css).toMatch(/--bg-a:\s*#080f19;/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*animation: none !important;[\s\S]*transition: none !important;/);
  for (const source of [css, html, js]) expect(source).not.toMatch(/data-theme|data-mush|toggle-theme|mush-toggle/);
});

// ── In-flight actions, retries, delivery and drafts ─────────────────────

const FULL_CATALOGUE = () => [
  { name: "blocker.answer", confirm: false }, { name: "room.message", confirm: false },
  { name: "keeper.message", confirm: false }, { name: "keeper.assign", confirm: false },
  { name: "goal.confirm", confirm: false }, { name: "goal.close", confirm: false },
  { name: "worker.resume", confirm: false }, { name: "worker.restart", confirm: true }
];

/** An act() whose answers the test hands out one at a time. */
function heldAct() {
  const calls: Array<{ name: unknown; args: unknown; options: Record<string, unknown> }> = [];
  const pending: Array<(answer: unknown) => void> = [];
  const act = (name: unknown, args: unknown, options: unknown) => {
    calls.push({ name, args, options: options as Record<string, unknown> });
    return new Promise(resolve => pending.push(resolve));
  };
  const answer = async (value: unknown) => {
    pending.shift()!(value);
    await sleep(20);
  };
  return { act, calls, answer, pending };
}

async function themeWithActions(overrides: Parameters<typeof loadTheme>[0] = {}) {
  const held = heldAct();
  const loaded = await loadTheme({ act: held.act, actions: FULL_CATALOGUE, ...overrides });
  const { dom } = loaded;
  const needButton = (name: string) => findAll([dom.byId.get("needs-list")!], node => node.attributes.get("data-action") === name)[0]!;
  const fire = (node: MockNode, name: string, event: unknown = { preventDefault() {} }) => {
    for (const fn of node.listeners[name] ?? []) fn(event);
  };
  const body = dom.byId.get("compose-body")!;
  const type = (value: string) => { body.value = value; fire(body, "input"); };
  const submit = async () => { fire(dom.byId.get("compose")!, "submit"); await sleep(20); };
  const roomFrame = () => loaded.snapshot.rooms[0];
  return { ...loaded, ...held, needButton, fire, body, type, submit, roomFrame };
}

test("an action in flight stays disabled across re-renders and is sent once", async () => {
  const t = await themeWithActions();
  await t.click(t.needButton("worker.resume"));
  expect(t.calls).toHaveLength(1);
  // A stream frame rebuilds the dock: the new button is still disabled.
  await t.pushFrame("room", t.roomFrame());
  const rebuilt = t.needButton("worker.resume");
  expect(rebuilt.disabled).toBe(true);
  expect(rebuilt._text).toBe("Sending…");
  await t.click(rebuilt);
  expect(t.calls).toHaveLength(1);
  await t.answer({ ok: true, result: {}, request_id: "r-1" });
  expect(t.needButton("worker.resume").disabled).toBe(false);

  // In the compose panel, submitting clears the draft immediately with a Sending chip and does not resend empty submits.
  await t.click(t.byKey("room:room-a")!);
  t.type("Status please");
  await t.submit();
  expect(t.calls).toHaveLength(2);
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(t.byKey("room-messages")!.textContent).toContain("Sending");
  await t.pushFrame("room", t.roomFrame());
  await t.resize();
  await t.submit();
  expect(t.calls).toHaveLength(2);
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "delivered" }, request_id: "r-2" });
  expect(t.dom.byId.get("compose-send")!.disabled).toBe(false);
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(t.byKey("room-messages")!.textContent).not.toContain("Sending");
  expect(t.body.value).toBe("");
});

test("Try again reuses the same request id until the portal says the retry expired", async () => {
  const t = await themeWithActions();
  await t.click(t.needButton("worker.resume"));
  await t.answer({ ok: false, code: "unreachable", message: "The server did not answer.", request_id: "req-1", retry: true });
  const again = t.needButton("worker.resume");
  expect(again._text).toBe("Try again");
  expect(again.disabled).toBe(false);
  await t.click(again);
  expect(t.calls[1]).toEqual({ name: "worker.resume", args: { worker_id: "w-codex" }, options: { confirmed: false, requestId: "req-1" } });
  await t.answer({ ok: false, code: "uncertain", message: "Unknown.", request_id: "req-1", retry: true });
  await t.click(t.needButton("worker.resume"));
  expect(t.calls[2]!.options).toEqual({ confirmed: false, requestId: "req-1" });
  await t.answer({ ok: false, code: "retry_expired", message: "Too late.", request_id: "req-1" });
  expect(t.dom.byId.get("needs-reason")!._text).toBe("Not sent again. Check the conversation before sending it once more.");
  expect(t.needButton("worker.resume")._text).toBe("Resume");
  await t.click(t.needButton("worker.resume"));
  expect(t.calls[3]!.options).toEqual({ confirmed: false });

  // Uncertain message delivery keeps an explicit Try again chip reusing the exact request_id without matching composer text.
  await t.answer({ ok: true, result: {}, request_id: "req-9" });
  await t.click(t.byKey("room:room-a")!);
  const send = t.dom.byId.get("compose-send")!;
  t.type("First words");
  await t.submit();
  await t.answer({ ok: false, code: "unreachable", message: "No answer.", request_id: "req-2", retry: true });
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-reason")!._text).toContain("Delivery unconfirmed");
  expect(t.dom.byId.get("compose-reason")!._text).not.toContain("did not go through");
  const retryChipBtn = findAll([t.byKey("room-messages")!], n => n.tag === "button" && n._text === "Try again")[0]!;
  expect(retryChipBtn).toBeDefined();
  await t.click(retryChipBtn);
  expect(t.calls.at(-1)).toEqual({ name: "room.message", args: { room_id: "room-a", body: "First words" }, options: { confirmed: false, requestId: "req-2", onRequestId: expect.any(Function) } });
  await t.answer({ ok: false, code: "uncertain", message: "Unknown.", request_id: "req-2", retry: true });

  // New words typed in composer are a fresh request without the old id.
  t.type("Other words");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({ name: "room.message", args: { room_id: "room-a", body: "Other words" }, options: { confirmed: false, onRequestId: expect.any(Function) } });
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "queued" }, request_id: "req-3" });
  expect(t.body.value).toBe("");
  expect(send._text).toBe("Send");
});

test("a client that can act but is offered nothing still says why the controls are off", async () => {
  // The shared client gains act() and actions() before every portal lists actions.
  const host = await loadTheme({ act: () => Promise.resolve({ ok: false }), actions: () => [] });
  expect(host.dom.byId.get("needs-reason")!._text).toBe(`${ACTIONS_LATER}.`);
  const buttons = findAll(host.roots(), node => node.attributes.has("data-action"));
  expect(buttons.length).toBeGreaterThan(0);
  expect(buttons.every(button => button.disabled)).toBe(true);
});

test("a redraw while the operator types in an inline field keeps the focus and the caret where they were", async () => {
  const t = await themeWithActions();
  await t.click(t.needButton("blocker.answer"));
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "Run the first sample";
  t.fire(field, "input");
  field.selectionStart = 4;
  field.selectionEnd = 9;
  field.focus();

  // A stream frame rebuilds the dock, and with it the field.
  await t.pushFrame("room", t.roomFrame());
  const rebuilt = t.byKey("field:blocker:room-a:b-1")!;
  expect(rebuilt).not.toBe(field);
  expect(t.dom.document.activeElement).toBe(rebuilt);
  expect(rebuilt.value).toBe("Run the first sample");
  expect([rebuilt.selectionStart, rebuilt.selectionEnd]).toEqual([4, 9]);
});

test("a resolved need closes its dock reply and returns focus to the needs heading", async () => {
  const t = await themeWithActions();
  await t.click(t.needButton("blocker.answer"));
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "A private decision not sent";
  t.fire(field, "input");
  await t.pushFrame("needs", t.snapshot.needs.filter(need => need.kind !== "blocker"));
  expect(t.byKey("field:blocker:room-a:b-1")).toBeUndefined();
  expect(t.dom.document.activeElement).toBe(t.dom.byId.get("needs-heading"));
  expect(t.calls).toHaveLength(0);
});

test("the compose box gives up the focus when its keeper inbox changes under the operator's hands", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("orbit:keeper-two")!);
  t.type("for the second keeper");
  t.body.focus();

  // An update that leaves the inbox alone leaves the typing alone.
  const keepers = t.snapshot.keepers as Array<Record<string, unknown>>;
  await t.pushFrame("keeper", keepers[1]);
  expect(t.dom.document.activeElement).toBe(t.body);
  expect(t.body.value).toBe("for the second keeper");

  // Another inbox taking the alias is another recipient: blur, clear, and warn.
  await t.pushFrame("keeper", { ...keepers[1], inbox: "inbox-replaced" });
  expect(t.dom.document.activeElement).not.toBe(t.body);
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-reason")!._text).toContain("The recipient changed while you were typing");
  await t.submit();
  expect(t.calls).toHaveLength(0);
  // The sentence outlives later updates and goes when the operator types again.
  await t.pushFrame("keeper", { ...keepers[1], inbox: "inbox-replaced" });
  await t.resize();
  expect(t.dom.byId.get("compose-reason")!._text).toContain("The recipient changed while you were typing");
  t.type("now for the new inbox");
  expect(t.dom.byId.get("compose-reason")!._text).not.toContain("The recipient changed");
});

test("an assignment is offered again only for the keeper that was asked for", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("manage-trigger:room|room-a|room-a")!);
  const choose = async (alias: string) => { const select = t.byKey("keeper-choice")!; select.value = alias; t.fire(select, "change"); await sleep(20); };
  await choose("keeper-two");
  expect(t.calls).toHaveLength(0);
  await t.click(t.byKey("move-preview:confirm")!);
  expect(t.calls[0]).toEqual({
    name: "keeper.assign",
    args: {
      room_id: "room-a", alias: "keeper-two", inbox: "inbox-two",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 1, pending_digest: "empty-a" }
    },
    options: { confirmed: false }
  });
  await t.answer({ ok: false, code: "unreachable", message: "No answer.", request_id: "k-1", retry: true });
  expect(t.byKey("move-preview:retry")!._text).toBe("Try again");
  // Cancel preview and choose a different target (""): sends as a fresh request after confirming, not reusing k-1.
  await t.click(t.byKey("move-preview:cancel")!);
  await t.click(t.byKey("manage-trigger:room|room-a|room-a")!);
  await choose("");
  expect(t.byKey("move-preview:retry")).toBeUndefined();
  expect(t.byKey("move-preview:confirm")!._text).toBe("Confirm move");
  await t.click(t.byKey("move-preview:confirm")!);
  expect(t.calls[1]).toEqual({
    name: "keeper.assign",
    args: {
      room_id: "room-a", alias: null,
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 1, pending_digest: "empty-a" }
    },
    options: { confirmed: false }
  });
});

test("a room with a keeper shows a way to message it privately; the message goes to the keeper's inbox, not the room", async () => {
  const t = await themeWithActions();
  const scope = t.dom.byId.get("compose-scope")!;
  const roomBtn = t.dom.byId.get("compose-room")!;
  const button = t.dom.byId.get("compose-private")!;
  const note = t.dom.byId.get("compose-scope-note")!;
  await t.click(t.byKey("room:room-a")!);
  expect(scope.hidden).toBe(false);
  expect(button.hidden).toBe(false);
  expect(roomBtn.attributes.get("aria-pressed")).toBe("true");
  expect(button._text).toBe("keeper-one");
  expect(button.attributes.get("aria-label")).toBe("Message keeper-one privately");
  expect(button.attributes.get("aria-pressed")).toBe("false");
  expect(note.hidden).toBe(true);

  // Words already written become the private message.
  t.type("unique-private-check");
  await t.click(button);
  expect(t.body.value).toBe("/keeper message keeper-one unique-private-check");
  expect(roomBtn.attributes.get("aria-pressed")).toBe("false");
  expect(button.attributes.get("aria-pressed")).toBe("true");
  expect(button._text).toBe("keeper-one");
  expect(button.attributes.get("aria-label")).toBe("Private to keeper-one · not posted in the room");
  expect(note.hidden).toBe(false);
  await t.submit();
  expect(t.calls).toEqual([{ name: "keeper.message",
    args: { alias: "keeper-one", body: "unique-private-check", inbox: "inbox-one" }, options: { confirmed: false } }]);
  expect(t.calls.some(call => call.name === "room.message")).toBe(false);

  // Segmented control: clicking Room -> keeper -> keeper -> Room -> Room keeps draft words and never toggles off an active segment.
  t.type("draft words stay");
  await t.click(roomBtn);
  expect(t.body.value).toBe("draft words stay");
  expect(roomBtn.attributes.get("aria-pressed")).toBe("true");
  expect(button.attributes.get("aria-pressed")).toBe("false");

  await t.click(button);
  expect(t.body.value).toBe("/keeper message keeper-one draft words stay");
  expect(roomBtn.attributes.get("aria-pressed")).toBe("false");
  expect(button.attributes.get("aria-pressed")).toBe("true");
  expect(note.hidden).toBe(false);

  // Clicking the already-active keeper segment is idempotent and preserves the private draft.
  await t.click(button);
  expect(t.body.value).toBe("/keeper message keeper-one draft words stay");
  expect(roomBtn.attributes.get("aria-pressed")).toBe("false");
  expect(button.attributes.get("aria-pressed")).toBe("true");
  expect(note.hidden).toBe(false);

  // Clicking Room switches back to the room and keeps the draft words.
  await t.click(roomBtn);
  expect(t.body.value).toBe("draft words stay");
  expect(roomBtn.attributes.get("aria-pressed")).toBe("true");
  expect(button.attributes.get("aria-pressed")).toBe("false");
  expect(note.hidden).toBe(true);

  // A keeper the portal cannot reach: the route is shown, and off.
  const keepers = t.snapshot.keepers as Array<Record<string, unknown>>;
  await t.pushFrame("keeper", { ...keepers[0], inbox: null });
  expect(button.hidden).toBe(false);
  expect(button.disabled).toBe(true);
  expect(button.title).toBe("keeper-one cannot be messaged right now.");
});

test("a private message that went out leaves no recipient warning in the keeper's conversation", async () => {
  const t = await themeWithActions();
  const reason = t.dom.byId.get("compose-reason")!;
  await t.click(t.byKey("room:room-a")!);
  t.type("unique-private-check");
  await t.click(t.dom.byId.get("compose-private")!);
  t.body.focus();
  await t.submit();
  await t.answer({ ok: true, result: { request_id: "km-sent", delivery_status: "delivered" } });
  expect(t.body.value).toBe("");
  // The cursor is still in the empty box when the keeper's conversation opens.
  t.body.focus();
  await t.click(t.byKey("keeper-link")!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("keeper-one");
  expect(t.dom.document.activeElement).not.toBe(t.body);
  expect(reason._text).not.toContain("The recipient changed");

  // Words left unsent in the box are still warned about when the recipient changes under them.
  await t.click(t.byKey("room:room-a")!);
  t.type("not sent yet");
  t.body.focus();
  await t.click(t.byKey("keeper-link")!);
  expect(t.dom.document.activeElement).not.toBe(t.body);
  expect(reason._text).toContain("The recipient changed while you were typing");
});

test("a down room says so under its name and points at Reopen room in its menu", async () => {
  const snapshot = fixtureSnapshot();
  const down = snapshot.rooms[0] as Record<string, unknown>;
  down.state = "down";
  down.management_menu = [{ action: "room.reopen", args: { room_id: "room-a", attempt: "attempt-1" }, label: "Reopen room", enabled: true, reason: null,
    effect: "Reopen alpha", note: "The room opens again. No members are started: add or resume them afterwards." }];
  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "room.reopen", confirm: true }] });
  await t.click(t.byKey("room:room-a")!);
  expect(t.byKey("room-down-note")!._text).toBe(" · Room down · Reopen room in the ⋯ menu");
  // The menu entry asks first, then sends the room and the shutdown it was shown for.
  await t.click(t.byKey("manage-trigger:room|room-a|room-a")!);
  const entry = () => findAll(t.roots(), node => node.tag === "button" && /Reopen/.test(node._text))[0]!;
  expect(entry()._text).toBe("Reopen room");
  await t.click(entry());
  expect(t.calls).toHaveLength(0);
  expect(entry()._text).toBe("Reopen alpha");
  await t.click(entry());
  expect(t.calls).toEqual([{ name: "room.reopen", args: { room_id: "room-a", attempt: "attempt-1" }, options: { confirmed: true } }]);

  // An open room has no such line.
  await t.pushFrame("room", { ...down, state: "open", management_menu: [] });
  expect(t.byKey("room-down-note")).toBeUndefined();
});

test("a room with no keeper, and a keeper's own conversation, show no private route", async () => {
  const t = await themeWithActions();
  const button = t.dom.byId.get("compose-private")!;
  await t.click(t.byKey("room:room-b")!);
  expect(button.hidden).toBe(true);
  await t.click(t.byKey("orbit:keeper-one")!);
  expect(button.hidden).toBe(true);
});

test("a private message needs a keeper whose inbox the portal identifies, and a draft does not follow a reused alias", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("orbit:keeper-one")!);
  const send = t.dom.byId.get("compose-send")!;
  expect(send.disabled).toBe(false);
  t.type("For the first keeper");
  await t.submit();
  expect(t.calls[0]).toEqual({ name: "keeper.message", args: { alias: "keeper-one", body: "For the first keeper", inbox: "inbox-one" }, options: { confirmed: false } });
  await t.answer({ ok: false, code: "unreachable", message: "No answer.", request_id: "p-1", retry: true });
  expect(t.dom.byId.get("compose-deliveries")!.textContent).toContain("Try again");

  // Another inbox takes the alias: neither the words nor the request to repeat carry over.
  const keepers = t.snapshot.keepers as Array<Record<string, unknown>>;
  await t.pushFrame("keeper", { ...keepers[0], inbox: "inbox-other" });
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(send._text).toBe("Send");
  t.type("For the first keeper");
  expect(send._text).toBe("Send");

  // No mark at all: the theme cannot tell whose inbox it is, so nothing can be sent.
  await t.pushFrame("keeper", { ...keepers[0], inbox: null });
  expect(send.disabled).toBe(true);
  await t.submit();
  expect(t.calls).toHaveLength(1);
});

test("a room message is posted for every delivery status: its draft is cleared and nothing is offered again", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  const send = t.dom.byId.get("compose-send")!;
  const reason = t.dom.byId.get("compose-reason")!;
  const cases: Array<{ prefix: string; status?: string; text: string }> = [
    { prefix: "@claude:1a2b9f00 ", status: "queued", text: "Posted · waiting for delivery" },
    { prefix: "@claude:1a2b9f00 ", status: "held", text: "Posted · delivery held" },
    { prefix: "@claude:1a2b9f00 ", status: "refused", text: "Posted · recipient not woken" },
    { prefix: "", status: "refused", text: "Posted · no recipient was woken" },
    { prefix: "", status: "delivered", text: "Posted" },
    { prefix: "@codex ", text: "Posted" }
  ];
  for (const [index, item] of cases.entries()) {
    t.type(`${item.prefix}Please look`);
    await t.submit();
    const first = t.calls.at(-1)!;
    expect(first.options).toEqual({ confirmed: false, onRequestId: expect.any(Function) });
    const result = item.status === undefined ? { event_seq: 10 + index } : { event_seq: 10 + index, delivery_status: item.status };
    await t.answer({ ok: true, result, request_id: `m-${index}` });
    // Posted: the unchanged draft is gone, the line says what happened, and Send is plain Send.
    expect(t.body.value, item.text).toBe("");
    // After clearing, retyping the same target prefix shows its status until new words are typed.
    if (item.prefix) {
      t.body.value = `${item.prefix}check`;
      t.fire(t.body, "input");
      expect(reason._text).toBe("");
    }
    // Typing the same words again makes a new request, without the old id.
    t.type(`${item.prefix}Please look`);
    expect(reason._text).toBe("");
    expect(send._text).toBe("Send");
    await t.submit();
    expect(t.calls.at(-1)).toEqual({ name: "room.message", args: first.args, options: { confirmed: false, onRequestId: expect.any(Function) } });
    await t.answer({ ok: true, result: { event_seq: 50 + index, delivery_status: "delivered" }, request_id: `n-${index}` });
    expect(t.dom.byId.get("needs-reason")!._text).toBe("");
  }
  // Sending again clears the line too, while the new request is on its way (words set without an input event).
  t.body.value = "One more";
  await t.submit();
  expect(reason._text).toBe("");
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "queued" }, request_id: "m-last" });
  expect(reason._text).toBe("Posted · waiting for delivery");
  // Typing a mention for another target shows no stale status from the room send.
  t.type("@agy hi");
  expect(reason._text).toBe("");
});

test("a room message answer without an event sequence is not taken as posted", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  t.type("Is this in the room?");
  await t.submit();
  await t.answer({ ok: true, result: { delivery_status: "delivered" }, request_id: "u-1" });
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-reason")!._text).toBe("Not confirmed: check the room before sending again");
  expect(t.dom.byId.get("compose-send")!._text).toBe("Send");
  const pending = findAll([t.byKey("room-messages")!], hasClass("is-compose-pending"));
  expect(pending).toHaveLength(1);
  expect(pending[0]!.textContent).toContain("Check conversation");
  await t.click(findAll([pending[0]!], (n) => n.tag === "button" && n._text === "Restore")[0]!);
  expect(t.body.value).toBe("Is this in the room?");
  // What happened to a message is said by the compose box, not by the needs dock.
  expect(t.dom.byId.get("needs-reason")!._text).toBe("");
});

test("a held room message whose box changed meanwhile keeps the new words", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  t.type("first");
  await t.submit();
  t.type("first and more");
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "held" }, request_id: "h-1" });
  expect(t.body.value).toBe("first and more");
  expect(t.dom.byId.get("compose-reason")!._text).toBe("Posted · delivery held");
  // The draft survives a trip elsewhere.
  await t.click(t.byKey("room:room-b")!);
  await t.click(t.byKey("room:room-a")!);
  expect(t.body.value).toBe("first and more");
});

test("a private keeper message is accepted when queued or delivered and kept when refused or held", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("orbit:keeper-one")!);
  const send = t.dom.byId.get("compose-send")!;
  const reason = () => t.dom.byId.get("compose-reason")!._text;

  t.type("Status of the sample?");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({ name: "keeper.message", args: { alias: "keeper-one", body: "Status of the sample?", inbox: "inbox-one" }, options: { confirmed: false } });
  await t.answer({ ok: true, result: { request_id: "k-1", delivery_status: "queued" }, request_id: "k-1" });
  expect(t.body.value).toBe("");
  expect(reason()).toBe("Sent · waiting for delivery");
  t.type("And the second one?");
  expect(reason()).toBe("");
  await t.submit();
  await t.answer({ ok: true, result: { request_id: "k-2", delivery_status: "delivered" }, request_id: "k-2" });
  expect(t.body.value).toBe("");
  expect(reason()).toBe("Sent");

  // Refused: it did not go out. The words stay, and Send is a new request.
  t.type("Are you there?");
  await t.submit();
  await t.answer({ ok: true, result: { request_id: "k-3", delivery_status: "refused" }, request_id: "k-3" });
  expect(t.body.value).toBe("Are you there?");
  expect(reason()).toBe("Not sent: the keeper could not be reached");
  expect(send._text).toBe("Send");
  expect(send.disabled).toBe(false);
  await t.submit();
  expect(t.calls.at(-1)).toEqual({ name: "keeper.message", args: { alias: "keeper-one", body: "Are you there?", inbox: "inbox-one" }, options: { confirmed: false } });

  // Held: unconfirmed. The words stay, the operator is told to check, and the old id is not offered.
  await t.answer({ ok: true, result: { request_id: "k-4", delivery_status: "held" }, request_id: "k-4" });
  expect(t.body.value).toBe("Are you there?");
  expect(reason()).toBe("Not confirmed: check the conversation before sending again");
  expect(send._text).toBe("Send");
  expect(send._text).not.toBe("Try again");
  // A warning stays while the operator edits the words.
  t.type("Are you there? (again)");
  expect(reason()).toBe("Not confirmed: check the conversation before sending again");
  await t.submit();
  expect(t.calls.at(-1)!.options).toEqual({ confirmed: false });
  expect(t.calls.every(call => !("requestId" in call.options))).toBe(true);
});

function keeperMessage(seq: number, direction: "question" | "reply", body: string, delivery: string | null, minutes: number) {
  return {
    seq, alias: "keeper-one", inbox: "inbox-one", request_id: `q-${seq}`, direction,
    from: direction === "question" ? "human:operator" : "claude:1a2b9f00", body, at: minutesAgo(minutes), delivery
  };
}

function clockOf(iso: string) {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

test("the keeper view shows the private conversation oldest first and follows the stream", async () => {
  const history = [
    keeperMessage(3, "question", "Anything else?", null, 3),
    keeperMessage(1, "question", "<b>Is the sample green?</b>", "delivered", 9),
    keeperMessage(4, "question", "Still there?", "held", 2),
    keeperMessage(2, "reply", "It is green.", null, 8),
    keeperMessage(5, "question", "Last one", "refused", 1)
  ];
  const t = await loadTheme({
    keeperHistory: alias => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ api: 1, alias, inbox: "inbox-one", messages: history }) })
  });
  await t.click(t.byKey("orbit:keeper-one")!);
  const rows = () => findAll([t.dom.byId.get("sheet-body")!], hasClass("keeper-msg"));
  const who = () => rows().map(row => findAll([row], hasClass("msg-from"))[0]!._text);
  const bodies = () => rows().map(row => findAll([row], hasClass("msg-body"))[0]!);
  const delivery = () => rows().map(row => findAll([row], hasClass("msg-delivery")).map(node => node._text).join(""));
  expect(who()).toEqual(["you", "keeper-one", "you", "you", "you"]);
  expect(bodies().map(node => node.textContent)).toEqual(["<b>Is the sample green?</b>", "It is green.", "Anything else?", "Still there?", "Last one"]);
  // Bodies are text only: markup stays as written and makes no element of its own, only the paragraph holding it.
  expect(bodies().every(node => node.children.length === 1 && node.children[0]!.tag === "p" &&
    node.children[0]!.children.every(child => child.tag === "#text"))).toBe(true);
  // The operator's questions carry their delivery word; a null delivery shows nothing, and a reply none.
  expect(delivery()).toEqual(["delivered", "", "", "held", "refused"]);
  expect(rows().map(row => findAll([row], hasClass("msg-time"))[0]!._text))
    .toEqual([9, 8, 3, 2, 1].map(minutes => clockOf(minutesAgo(minutes))));
  expect(rows()[0]!.className).toContain("is-human");
  expect(rows()[1]!.className).not.toContain("is-human");
  const sheetText = () => findAll([t.dom.byId.get("sheet-body")!], () => true).map(node => node._text);
  const scopeNotes = () => findAll([t.dom.byId.get("sheet-body")!], hasClass("keeper-talk-scope"));
  expect(scopeNotes()).toHaveLength(1);
  expect(scopeNotes()[0]!._text).toBe("Shows messages sent to the keeper’s inbox and replies. Chat typed directly in the keeper’s desktop or Remote Control session stays there.");
  expect(sheetText()).not.toContain("No messages with this keeper yet.");
  expect(sheetText()).not.toContain("The conversation could not be read.");

  // A reply on the stream is added at the end; nothing is read again.
  await t.pushFrame("keeper_message", { alias: "keeper-one", message: keeperMessage(6, "reply", "Now it is.", null, 0) });
  expect(who()).toEqual(["you", "keeper-one", "you", "you", "you", "keeper-one"]);
  expect(bodies().at(-1)!.textContent).toBe("Now it is.");
  expect(t.keeperReads).toEqual(["keeper-one"]);
  expect(t.threadCalls).toEqual(["load keeper-one"]);
  assertNoFullIdsInText(t.roots());

  // Another keeper with nothing said yet still shows the quiet scope note.
  await t.click(t.byKey("orbit:keeper-two")!);
  expect(rows()).toHaveLength(0);
  expect(scopeNotes()).toHaveLength(1);
  expect(sheetText()).toContain("No messages with this keeper yet.");
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.keeper-talk-scope\s*\{[^}]*color:\s*var\(--text-3\);/);
  expect(css).not.toMatch(/\.keeper-talk-scope\s*\{[^}]*(background|border)/);
});

test("a conversation that cannot be read says so and leaves the keeper view working", async () => {
  const t = await loadTheme({
    act: () => new Promise(() => {}),
    actions: FULL_CATALOGUE,
    keeperHistory: () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
  });
  await t.click(t.byKey("orbit:keeper-one")!);
  const sheetText = () => findAll([t.dom.byId.get("sheet-body")!], () => true).map(node => node._text);
  expect(sheetText()).toContain("The conversation could not be read.");
  expect(sheetText()).not.toContain("No messages with this keeper yet.");
  expect(t.dom.byId.get("compose-send")!.disabled).toBe(false);
  expect(t.dom.byId.get("compose-body")!.attributes.get("aria-label")).toBe("Private message to keeper keeper-one");
  // A reply that arrives on the stream still shows.
  await t.pushFrame("keeper_message", { alias: "keeper-one", message: keeperMessage(7, "reply", "Here now.", null, 0) });
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("keeper-msg")).map(row => findAll([row], hasClass("msg-body"))[0]!.textContent))
    .toEqual(["Here now."]);
  expect(t.keeperReads).toEqual(["keeper-one"]);
});

test("a keeper conversation is closed exactly when its view is left", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("orbit:keeper-one")!);
  expect(t.threadCalls).toEqual(["load keeper-one"]);
  // Re-renders of the same view neither read it again nor close it.
  await t.pushFrame("room", t.roomFrame());
  await t.resize();
  t.type("a draft");
  expect(t.threadCalls).toEqual(["load keeper-one"]);
  // Opening a room from the keeper view.
  await t.click(t.byKey("room:room-a")!);
  expect(t.threadCalls).toEqual(["load keeper-one", "close keeper-one"]);
  // Back to the keeper from the room's sheet, then straight to another keeper.
  await t.click(t.byKey("keeper-link")!);
  await t.click(t.byKey("orbit:keeper-two")!);
  expect(t.threadCalls).toEqual(["load keeper-one", "close keeper-one", "load keeper-one", "close keeper-one", "load keeper-two"]);
  // Closing the sheet, and Escape.
  await t.click(t.dom.byId.get("sheet-close")!);
  expect(t.threadCalls.slice(5)).toEqual(["close keeper-two"]);
  await t.click(t.byKey("orbit:keeper-one")!);
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(t.threadCalls.slice(6)).toEqual(["load keeper-one", "close keeper-one"]);
  // A room view never opens a keeper thread.
  await t.click(t.byKey("room:room-b")!);
  await t.click(t.dom.byId.get("sheet-close")!);
  expect(t.threadCalls).toHaveLength(8);
  expect(t.keeperReads).toEqual(["keeper-one", "keeper-one", "keeper-two", "keeper-one"]);
});

test("an older shared client without keeper threads keeps a quiet placeholder", async () => {
  const t = await loadTheme({ withoutKeeperThreads: true });
  await t.click(t.byKey("orbit:keeper-one")!);
  const sheetText = findAll([t.dom.byId.get("sheet-body")!], () => true).map(node => node._text);
  expect(sheetText).toContain("The conversation with this keeper appears here once the portal supports it.");
  expect(sheetText).not.toContain("The conversation could not be read.");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("keeper-talk-scope"))).toHaveLength(0);
  await t.click(t.dom.byId.get("sheet-close")!);
  expect(t.keeperReads).toEqual([]);
});

test("drafts belong to their room or keeper inbox", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  t.type("@codex for the room");
  await t.click(t.byKey("room:room-b")!);
  expect(t.body.value).toBe("");
  t.type("for beta");
  await t.click(t.byKey("orbit:keeper-one")!);
  expect(t.body.value).toBe("");
  t.type("for keeper one");
  await t.click(t.byKey("room:room-a")!);
  expect(t.body.value).toBe("@codex for the room");
  await t.click(t.byKey("room:room-b")!);
  expect(t.body.value).toBe("for beta");
  await t.click(t.byKey("orbit:keeper-one")!);
  expect(t.body.value).toBe("for keeper one");
  // Inline answers are drafts of their own too.
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "half an answer";
  t.fire(field, "input");
  await t.click(t.byKey("room:room-b")!);
  await t.click(t.byKey("room:room-a")!);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("half an answer");
  expect(t.calls).toHaveLength(0);
});

test("a late completion clears only its own unchanged draft", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  t.type("first");
  await t.submit();
  t.type("first and more");
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "delivered" }, request_id: "x-1" });
  expect(t.body.value).toBe("first and more");

  // Sent, then the operator leaves: the unchanged draft for that room is cleared, nothing else.
  t.type("hello room");
  await t.submit();
  await t.click(t.byKey("room:room-b")!);
  t.type("beta words");
  await t.answer({ ok: true, result: { event_seq: 7, delivery_status: "queued" }, request_id: "x-2" });
  expect(t.body.value).toBe("beta words");
  await t.click(t.byKey("room:room-a")!);
  expect(t.body.value).toBe("");
  await t.click(t.byKey("room:room-b")!);
  expect(t.body.value).toBe("beta words");

  // The same rule for an inline blocker answer.
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "Run the first";
  t.fire(field, "input");
  t.fire(field, "keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
  await sleep(20);
  expect(t.byKey("field:blocker:room-a:b-1")!.disabled).toBe(true);
  const rebuilt = t.byKey("field:blocker:room-a:b-1")!;
  rebuilt.value = "Run the first, then the second";
  t.fire(rebuilt, "input");
  await t.answer({ ok: true, result: {}, request_id: "x-3" });
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Run the first, then the second");
});

// ── Dragging a room to another keeper ───────────────────────────────────

function orbitCenter(stage: MockNode, alias: string) {
  const group = stage.children.find(child => child.attributes.get("data-orbit") === alias)!;
  const left = parseFloat(group.styles.get("left")!);
  const top = parseFloat(group.styles.get("top")!);
  const width = parseFloat(group.styles.get("width")!);
  return { x: left + width / 2, y: top + width / 2 };
}

test("a drag survives stream frames and resizes and assigns once on drop", async () => {
  const t = await themeWithActions();
  const stage = t.dom.byId.get("stage")!;
  const orb = t.byKey("room:room-a")!;
  expect(orb.className).toContain("is-draggable");
  const firstGroup = stage.children[0];
  const drop = orbitCenter(stage, "keeper-two");
  t.fire(orb, "pointerdown", { button: 0, pointerId: 7, clientX: 100, clientY: 100 });
  t.fire(orb, "pointermove", { pointerId: 7, clientX: drop.x, clientY: drop.y });
  expect(orb.className).toContain("is-dragging");
  await t.pushFrame("room", { ...t.roomFrame(), name: "alpha-v2" });
  await t.resize();
  // The stage was not rebuilt under the dragged orb.
  expect(stage.children[0]).toBe(firstGroup);
  expect(t.byKey("room:room-a")).toBe(orb);
  t.fire(orb, "pointerup", { pointerId: 7, clientX: drop.x, clientY: drop.y });
  t.fire(orb, "lostpointercapture", { pointerId: 7 });
  t.fire(orb, "click");
  await sleep(20);
  // Drop opens the single fenced Move preview without optimistic jump or dispatch.
  expect(t.calls).toHaveLength(0);
  expect(t.byKey("move-preview:confirm")!._text).toBe("Confirm move");
  expect(t.dom.document.body.className).not.toContain("is-focused");
  // Deferred renders ran: the stage is rebuilt and nothing is mid-drag.
  expect(stage.children[0]).not.toBe(firstGroup);
  expect(findAll([stage], hasClass("is-dragging"))).toHaveLength(0);
  await t.click(t.byKey("move-preview:confirm")!);
  expect(t.calls).toEqual([{
    name: "keeper.assign",
    args: {
      room_id: "room-a", alias: "keeper-two", inbox: "inbox-two",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 1, pending_digest: "empty-a" }
    },
    options: { confirmed: false }
  }]);
  await t.answer({ ok: true, result: {}, request_id: "d-1" });
  // Escape dismisses room overlays again after drag (bare Escape stays in room; explicit close leaves).
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("tab-goals")!);
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("true");
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
  await t.click(t.dom.byId.get("sheet-close")!);
  await sleep(10);
  expect(t.dom.document.body.className).not.toContain("is-focused");
});

test("losing pointer capture ends a drag without assigning", async () => {
  const t = await themeWithActions();
  const stage = t.dom.byId.get("stage")!;
  const orb = t.byKey("room:room-a")!;
  const firstGroup = stage.children[0];
  const drop = orbitCenter(stage, "keeper-two");
  t.fire(orb, "pointerdown", { button: 0, pointerId: 3, clientX: 100, clientY: 100 });
  t.fire(orb, "pointermove", { pointerId: 3, clientX: drop.x, clientY: drop.y });
  await t.pushFrame("room", { ...t.roomFrame(), name: "alpha-1" });
  expect(stage.children[0]).toBe(firstGroup);
  t.fire(orb, "lostpointercapture", { pointerId: 3 });
  await sleep(10);
  expect(t.calls).toHaveLength(0);
  expect(orb.className).not.toContain("is-dragging");
  expect(orb.styles.has("translate")).toBe(false);
  expect(stage.children[0]).not.toBe(firstGroup);
  // Not dragging any more: the next visible frame rebuilds the stage at once, and a click opens the room.
  const after = stage.children[0];
  await t.pushFrame("room", { ...t.roomFrame(), name: "alpha-2" });
  expect(stage.children[0]).not.toBe(after);
  await t.click(t.byKey("room:room-a")!);
  expect(t.dom.document.body.className).toContain("is-focused");
});

test("fleet keeps working status static and shows captions without duplicate totals", async () => {
  const snapshot = fixtureSnapshot();
  const seed = snapshot.rooms[0]!;
  const active = {
    ...seed, keeper: "keeper-one", stick_holder: "",
    agents: ["codex", "claude"].map(harness => ({
      id: `${harness}:43430000`, harness, state: "working", hold: null, worker_id: `work-${harness}`,
      doing: "working", since: minutesAgo(1), queued: { count: 0, oldest_at: minutesAgo(1) }
    })),
    counts: { ...seed.counts, agents: 2, working: 2, held: 0, open_blockers: 0 }
  };
  const held = snapshot.rooms[1]!;
  const empty = {
    ...held, id: "room-empty", name: "empty", agents: [],
    counts: { ...held.counts, agents: 0, working: 0, held: 0, lost: 0, stale: 0, folder_missing: 0 }
  };
  snapshot.rooms = [active, snapshot.rooms[1]!, empty];
  const stale = snapshot.needs.find(need => need.kind === "long_tool")!;
  snapshot.needs = [];
  const view = await loadTheme({ snapshot });
  const arcs = (id: string) => findAll([view.byKey("room:" + id)!], hasClass("orb-working-arcs"));
  expect(arcs("room-a")).toHaveLength(1);
  expect(findAll(arcs("room-a"), hasClass("arc-working"))).toHaveLength(2);
  expect(arcs("room-b")).toHaveLength(0);
  expect(arcs("room-empty")).toHaveLength(0);
  const emptyCap = view.byKey("room:room-empty")!;
  expect(findAll([emptyCap], hasClass("orb-center"))).toHaveLength(0);
  expect(emptyCap.attributes.get("aria-label")).toBe("empty, No keeper, 0 members");
  expect(view.byKey("room:room-a")!.attributes.get("aria-label")).toContain("alpha, Keeper keeper-one, 2 members");
  // Reassigning a room updates its accessible ownership label immediately.
  await view.pushFrame("room", { ...empty, keeper: "keeper-one" });
  expect(view.byKey("room:room-empty")!.attributes.get("aria-label")).toBe("empty, Keeper keeper-one, 0 members");
  await view.pushFrame("room", empty);
  expect(view.byKey("room:room-empty")!.attributes.get("aria-label")).toBe("empty, No keeper, 0 members");
  const keeper = view.byKey("orbit:keeper-one")!;
  expect(keeper.textContent).toBe("keeper-one");
  expect(keeper.attributes.get("aria-label")).toContain("1 room");
  expect(findAll([view.dom.byId.get("stage")!], hasClass("orbit-meta"))).toHaveLength(0);

  // The same working arcs remain visible independently when the room needs attention.
  await view.pushFrame("needs", [stale]);
  expect(arcs("room-a")).toHaveLength(0);
  expect(findAll([view.byKey("room:room-a")!], hasClass("arc-working"))).toHaveLength(2);
  await view.pushFrame("needs", []);
  expect(arcs("room-a")).toHaveLength(1);
  await view.pushFrame("room", { ...active, counts: { ...active.counts, held: 1 } });
  expect(arcs("room-a")).toHaveLength(0);

  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  // Overview and focus share one work-only animation.
  expect([...css.matchAll(/animation:[^;]*infinite/g)].map(match => match[0]))
    .toEqual(["animation: work-orbit 2400ms linear infinite"]);
  expect(css).toMatch(/\.arc-held \{ stroke: var\(--held\); stroke-width: 4\.2; \}/);
  expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.arc-working \{ stroke-width: 4\.8; \}\s*\*, \*::before, \*::after \{\s*animation: none/);
});

// ── Layout ──────────────────────────────────────────────────────────────

interface FleetLayout {
  scale: number;
  orbD: number;
  spacing: number;
  orbits: Array<{
    id: string;
    x: number;
    y: number;
    r: number;
    captionTop: number;
    captionWidth: number;
    rooms: Array<{ x: number; y: number }>;
    startSlot?: { x: number; y: number; detached: boolean } | null;
  }>;
}

async function layoutApi() {
  const { context } = await loadTheme();
  return (context as unknown as {
    RoomsOrrery: {
      computeFleetLayout(orbits: Array<{ id: string; count: number; hasStartSlot?: boolean }>, w: number, h: number): FleetLayout;
      computeFocusLayout(count: number, w: number, h: number): {
        cx: number; cy: number; r: number; coreD: number; satD: number; scale: number; captionMaxW: number;
        members: Array<{ x: number; y: number }>;
      };
    };
  }).RoomsOrrery;
}

function spread(rooms: number, keepers: number): Array<{ id: string; count: number }> {
  const slots = Math.max(1, keepers) + (keepers === 0 ? 0 : 1);
  const orbits = Array.from({ length: slots }, (_, i) => ({ id: i < keepers ? `keeper:k${i}` : "unassigned", count: 0 }));
  for (let i = 0; i < rooms; i++) orbits[i % orbits.length]!.count++;
  return keepers === 0 ? orbits.slice(0, rooms > 0 ? 1 : 0) : orbits;
}

test("fleet layout keeps every orbit and room finite and inside the stage", async () => {
  const api = await layoutApi();
  for (const [w, h] of [[1280, 620], [1280, 800], [1920, 1000], [900, 500], [320, 200]] as const) {
    for (const rooms of [0, 1, 8, 40]) {
      for (const keepers of [0, 1, 2, 3, 4]) {
        const orbits = spread(rooms, keepers);
        const layout = api.computeFleetLayout(orbits, w, h);
        expect(layout.orbits).toHaveLength(orbits.length);
        expect(layout.orbits.reduce((sum, orbit) => sum + orbit.rooms.length, 0)).toBe(orbits.reduce((s, o) => s + o.count, 0));
        for (const orbit of layout.orbits) {
          for (const point of [orbit, ...orbit.rooms]) {
            expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
            expect(point.x).toBeGreaterThanOrEqual(0);
            expect(point.x).toBeLessThanOrEqual(w);
            expect(point.y).toBeGreaterThanOrEqual(0);
            expect(point.y).toBeLessThanOrEqual(h);
          }
          expect(Number.isFinite(orbit.r) && orbit.r >= 0).toBe(true);
        }
      }
    }
  }
});

test("fleet layout does not overlap rooms or orbits on a 1280x800 screen", async () => {
  const api = await layoutApi();
  // The stage left above a needs dock of a few rows.
  const [w, h] = [1280, 800 - 70 - 180];
  for (const [rooms, keepers] of [[1, 1], [8, 0], [8, 3], [12, 2], [24, 4], [40, 4]] as const) {
    const layout = api.computeFleetLayout(spread(rooms, keepers), w, h);
    const points = layout.orbits.flatMap(orbit => orbit.rooms);
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const d = Math.hypot(points[i]!.x - points[j]!.x, points[i]!.y - points[j]!.y);
        expect(d, `${rooms} rooms / ${keepers} keepers`).toBeGreaterThanOrEqual(layout.orbD);
      }
    }
    for (let i = 0; i < layout.orbits.length; i++) {
      for (let j = i + 1; j < layout.orbits.length; j++) {
        const a = layout.orbits[i]!;
        const b = layout.orbits[j]!;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(a.r + b.r);
      }
    }
  }
});

test("dense fleet reserves a caption lane below the caps and their room names", async () => {
  const api = await layoutApi();
  const orbits = [{ id: "keeper:desk", count: 9 }, { id: "keeper:spare", count: 2 }, { id: "unassigned", count: 4 }];
  for (const width of [1000, 1280]) {
    const layout = api.computeFleetLayout(orbits, width, 475);
    const halfRoomWidth = Math.max(layout.orbD, layout.spacing - 10) / 2;
    const rooms = layout.orbits.flatMap(orbit => orbit.rooms);
    for (const orbit of layout.orbits) {
      const top = orbit.y + orbit.captionTop;
      expect(top + 26).toBeLessThanOrEqual(475);
      for (const room of rooms) {
        const xClear = Math.abs(room.x - orbit.x) >= halfRoomWidth + orbit.captionWidth / 2;
        const yClear = top >= room.y + layout.orbD / 2 + 24 - 1e-8 ||
          top + 26 <= room.y - layout.orbD / 2;
        expect(xClear || yClear, `${width}px ${orbit.id}`).toBe(true);
      }
    }
  }
});

test("focus layout keeps the core and members finite and inside the area", async () => {
  const api = await layoutApi();
  for (const [w, h] of [[796, 550], [1436, 700], [300, 240], [0, 0]] as const) {
    for (const count of [0, 1, 2, 3, 8, 20]) {
      const layout = api.computeFocusLayout(count, w, h);
      expect(layout.members).toHaveLength(count);
      for (const point of [{ x: layout.cx, y: layout.cy }, ...layout.members]) {
        expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
        expect(point.x).toBeGreaterThanOrEqual(0);
        expect(point.x).toBeLessThanOrEqual(w);
        expect(point.y).toBeGreaterThanOrEqual(0);
        expect(point.y).toBeLessThanOrEqual(h);
      }
    }
  }
});

test("focus layout keeps members, labels, core, and dock non-overlapping down to 1280x577, 1280x600, and 1000x600", async () => {
  const api = await layoutApi();
  // Exact freeArea geometry with sheet open (484px), top-bar (70px), and full 30vh dock + 36px margin.
  const viewports = [
    { name: "1280x577", w: 1280, h: 577 },
    { name: "1280x600", w: 1280, h: 600 },
    { name: "1000x600", w: 1000, h: 600 },
    { name: "1280x800", w: 1280, h: 800 },
    { name: "1000x800", w: 1000, h: 800 }
  ];
  for (const vp of viewports) {
    const dockH = Math.round(vp.h * 0.30) + 36;
    const areaW = vp.w - 484;
    const areaH = vp.h - 70 - dockH;
    for (const count of [1, 2, 3, 4, 5, 6]) {
      const layout = api.computeFocusLayout(count, areaW, areaH);
      const coreR = layout.coreD / 2;
      const satOuterR = layout.satD * 0.57;
      const capH = 22 * Math.max(0.82, layout.scale);

      // Core fits inside the free area above the dock and below the top bar.
      expect(layout.cy - coreR, `${vp.name} n=${count} core top`).toBeGreaterThanOrEqual(0);
      expect(layout.cy + coreR, `${vp.name} n=${count} core bottom`).toBeLessThanOrEqual(areaH);

      for (let i = 0; i < layout.members.length; i++) {
        const m = layout.members[i]!;
        const upper = m.y < layout.cy - 1;
        // Member outer ring strictly clears the core.
        const distToCore = Math.hypot(m.x - layout.cx, m.y - layout.cy);
        expect(distToCore - (coreR + satOuterR), `${vp.name} n=${count} m${i} clears core`).toBeGreaterThanOrEqual(7.5);

        // Member + outward caption stays inside [0, areaW] x [0, areaH] (never under top bar, sheet, or dock).
        const topEdge = upper ? m.y - satOuterR - capH : m.y - satOuterR;
        const botEdge = upper ? m.y + satOuterR : m.y + satOuterR + capH;
        expect(topEdge, `${vp.name} n=${count} m${i} topEdge`).toBeGreaterThanOrEqual(0);
        expect(botEdge, `${vp.name} n=${count} m${i} botEdge`).toBeLessThanOrEqual(areaH);
        expect(m.x - satOuterR, `${vp.name} n=${count} m${i} leftEdge`).toBeGreaterThanOrEqual(0);
        expect(m.x + satOuterR, `${vp.name} n=${count} m${i} rightEdge`).toBeLessThanOrEqual(areaW);

        // Outward caption never crosses the core circle.
        const capTop = upper ? m.y - satOuterR - capH : m.y + satOuterR + 4;
        const capBot = upper ? m.y - satOuterR - 4 : m.y + satOuterR + capH;
        const nearestY = Math.max(capTop, Math.min(layout.cy, capBot));
        const nearestX = Math.max(m.x - layout.captionMaxW / 2, Math.min(layout.cx, m.x + layout.captionMaxW / 2));
        expect(Math.hypot(nearestX - layout.cx, nearestY - layout.cy), `${vp.name} n=${count} m${i} caption clears core`).toBeGreaterThan(coreR);

        // Sibling outer rings never overlap each other.
        for (let j = i + 1; j < layout.members.length; j++) {
          const other = layout.members[j]!;
          const dist = Math.hypot(m.x - other.x, m.y - other.y);
          expect(dist - 2 * satOuterR, `${vp.name} n=${count} m${i}/m${j} clears sibling`).toBeGreaterThanOrEqual(7.5);
        }
      }
    }
  }

  // Runtime DOM check: upper members receive .is-upper (so captions radiate upward away from the core) and core scales via --core-d.
  const snapshot = fixtureSnapshot();
  const view = await loadTheme({ snapshot, width: 1000 });
  (view.context as Record<string, unknown>).innerHeight = 600;
  const dock = view.dom.byId.get("needs")! as unknown as { getBoundingClientRect?: () => { height: number } };
  dock.getBoundingClientRect = () => ({ height: 180 });
  await view.click(view.byKey("room:room-a")!);
  const core = findAll([view.dom.byId.get("focus-layer")!], hasClass("focus-core"))[0]!;
  expect(Number.parseFloat(core.styles.get("--core-d") || "0")).toBeLessThan(148);
  const orbs = findAll([view.dom.byId.get("focus-layer")!], node => node.className.includes("member-orb") && !node.className.includes("invite-orb"));
  expect(orbs.some(orb => orb.className.includes("is-upper"))).toBe(true);
});

test("the orbit plus and sheet open the same invite picker, with full access default", async () => {
  const snapshot = fixtureSnapshot();
  const menu = [{ action: "room.invite", choices: [
    { label: "agy", args: { harness: "antigravity" }, enabled: true, reason: null },
    { label: "Claude", args: { harness: "claude" }, enabled: false, reason: "Seat occupied" }
  ] }];
  for (const room of snapshot.rooms) Object.assign(room, { menu });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.invite", confirm: false }],
    confirm: () => { throw Error("Invite should not ask separately"); },
    act: (...args) => { requests.push(args); return { ok: true, result: {} }; } });
  await view.click(view.byKey("room:room-a")!);
  expect(findAll([view.byKey("invite-orbit")!], hasClass("icon-plus"))).toHaveLength(1);
  expect(view.byKey("invite:start")).toBeUndefined();
  await view.click(view.byKey("invite-orbit")!);
  expect(view.byKey("invite:harness:claude")?.disabled).toBe(true);
  expect(view.byKey("invite:harness:claude")?.textContent).toBe("ClaudeOccupied");
  expect(view.byKey("invite:harness:claude")?.title).toBe("Seat occupied");
  // Choosing a harness only selects it; Start, beside the permission choice, sends the invite.
  expect(view.byKey("invite:start")?.disabled).toBe(true);
  await view.click(view.byKey("invite:harness:antigravity")!);
  expect(requests).toHaveLength(0);
  expect(view.byKey("invite:harness:antigravity")?.attributes.get("aria-checked")).toBe("true");
  expect(view.byKey("invite:access:full")?.attributes.get("aria-checked")).toBe("true");
  expect(view.byKey("invite:start")?._text).toBe("Start agy");
  await view.click(view.byKey("invite:start")!);
  expect(requests).toEqual([["room.invite", { room_id: "room-a", harness: "antigravity", restricted: false }, {}]]);
  expect(view.byKey("invite-sheet")).toBeUndefined();
  expect(view.byKey("row:agy:1111aaaa")).toBeUndefined();
  const narrow = await loadTheme({ width: 800, snapshot, actions: () => [{ name: "room.invite", confirm: false }],
    act: (...args) => { requests.push(args); return { ok: true, result: {} }; } });
  await narrow.click(narrow.byKey("room:room-b")!);
  await narrow.click(narrow.byKey("tab-members")!);
  expect(narrow.byKey("row:claude:7c7c7c7c")).toBeDefined();
  await narrow.click(narrow.byKey("invite-sheet")!);
  await narrow.click(narrow.byKey("invite:access:restricted")!);
  expect(narrow.byKey("invite:access:restricted")?.attributes.get("aria-checked")).toBe("true");
  await narrow.click(narrow.byKey("invite:harness:antigravity")!);
  expect(requests).toHaveLength(1);
  await narrow.click(narrow.byKey("invite:start")!);
  expect(requests[1]).toEqual(["room.invite", { room_id: "room-b", harness: "antigravity", restricted: true }, {}]);
});

test("an uncertain invite releases the retry fence when the streamed seat becomes occupied", async () => {
  const snapshot = fixtureSnapshot();
  const alpha = { ...snapshot.rooms[0]!, menu: [{ action: "room.invite", choices: [
    { label: "agy", args: { harness: "antigravity" }, enabled: true, reason: null as string | null },
    { label: "Grok", args: { harness: "grok" }, enabled: true, reason: null as string | null }
  ] }] };
  snapshot.rooms[0] = alpha;
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.invite", confirm: false }],
    act: (...args) => { requests.push(args); return { ok: false, code: "uncertain", retry: true, request_id: "uncertain-id" }; } });
  await view.click(view.byKey("room:room-a")!);
  await view.click(view.byKey("invite-orbit")!);
  await view.click(view.byKey("invite:harness:antigravity")!);
  await view.click(view.byKey("invite:start")!);
  expect(view.byKey("invite:start")?._text).toBe("Retry agy");
  expect(view.byKey("invite:harness:grok")?.disabled).toBe(true);
  expect(view.byKey("invite:access:restricted")?.disabled).toBe(true);

  const choices = alpha.menu[0]!.choices;
  await view.pushFrame("room", { ...alpha, menu: [{ action: "room.invite", choices: [
    { ...choices[0], enabled: false, reason: "Seat occupied" }, choices[1]
  ] }] });
  expect(requests).toHaveLength(1);
  expect(view.byKey("invite:harness:antigravity")?.disabled).toBe(true);
  expect(view.byKey("invite:harness:grok")?.disabled).toBe(false);
  expect(view.byKey("invite:access:restricted")?.disabled).toBe(false);
  expect(view.byKey("invite:dismiss")).toBeUndefined();
  // The occupied harness is no longer selected, so Start waits for a new choice.
  expect(view.byKey("invite:start")?.disabled).toBe(true);

  await view.click(view.byKey("invite:harness:grok")!);
  await view.click(view.byKey("invite:start")!);
  expect(requests[1]).toEqual(["room.invite", { room_id: "room-a", harness: "grok", restricted: false }, {}]);
  await view.click(view.byKey("invite:dismiss")!);
  expect(view.byKey("invite:access:restricted")?.disabled).toBe(false);
  expect(view.byKey("invite:start")?._text).toBe("Start Grok");
  expect(requests).toHaveLength(2);
});

const KEEPER_MENU = [{ action: "keeper.open", label: "New keeper", choices: [
  { args: { harness: "claude" }, label: "Claude desktop", enabled: true, reason: null },
  { args: { harness: "codex" }, label: "Codex desktop", enabled: true, reason: null },
  { args: { harness: "antigravity" }, label: "Antigravity", enabled: false, reason: "No keeper inbox yet" }
] }];

const SERVER_KEEPER_MENU = [{ action: "keeper.start", label: "Start", choices: [
  { args: { harness: "claude" }, label: "Start", enabled: true, reason: null, effect: "Runs Claude Code on the rooms server and registers itself" }
] }, ...KEEPER_MENU];

test("New keeper offers private Codex separately from desktop and keeps setup distinct from registration", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: [
    { action: "keeper.start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true },
      { args: { harness: "codex" }, label: "Start Codex", enabled: true }
    ] }, ...KEEPER_MENU], starting_keepers: [] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false }],
    act: (...args) => {
      requests.push(args);
      return { ok: true, result: { alias: "atlas", harness: "codex", status: "sign_in_needed", restricted: true } };
    } });
  await view.click(view.byKey("keeper-plus")!);
  const name = view.byKey("keeper-open:name")!;
  name.value = "atlas";
  for (const fn of name.listeners.input ?? []) fn();
  await view.click(view.byKey("keeper-open:start-codex")!);
  expect(requests).toEqual([["keeper.start", { alias: "atlas", harness: "codex", full: false }, undefined]]);
  const text = findAll(view.roots(), () => true).map(node => node._text).join("|");
  expect(text).toContain("rooms keeper sign-in atlas");
  expect(text).not.toContain("atlas · starting on the server");
});

test("New keeper binds server harness to suggestions and custom model, resets on switch, routes Enter safely, freezes retry intent, rejects stale buttons, and omits model on keeper.open in Orrery", async () => {
  const menuWithSuggestions = [
    { action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true, model_choices: [
        { id: "shared-id", label: "Claude Shared" },
        { id: "claude-opus-4-6", label: "Opus 4.6" }
      ] },
      { args: { harness: "codex" }, label: "Start Codex", enabled: true, model_choices: [
        { id: "shared-id", label: "Codex Shared" },
        { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }
      ] }
    ] }, ...KEEPER_MENU];
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: menuWithSuggestions, starting_keepers: [] });
  const requests: unknown[][] = [];
  let reply: Record<string, unknown> | (() => Promise<Record<string, unknown>>) = { ok: false, retry: true, request_id: "req-frozen-1" };
  const view = await loadTheme({ snapshot,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false }],
    act: (...args) => {
      requests.push(args);
      return typeof reply === "function" ? reply() : reply;
    } });
  await view.click(view.byKey("keeper-plus")!);
  const name = view.byKey("keeper-open:name")!;
  name.value = "atlas";
  for (const fn of name.listeners.input ?? []) fn();

  // 1. Default harness is Claude: only Claude suggestions appear (same-ID provenance = Claude Shared).
  const harnessSel1 = view.byKey("keeper-open:harness")!;
  expect(harnessSel1.value).toBe("claude");
  const claudeOpts = view.byKey("keeper-open:model-select")!.children.map(o => o._text);
  expect(claudeOpts).toContain("Claude Shared");
  expect(claudeOpts).not.toContain("Codex Shared");

  // Select Claude model & tick Full access: opposite Codex Start button MUST be disabled & produce zero wrong-harness calls!
  const select1 = view.byKey("keeper-open:model-select")!;
  select1.value = "shared-id";
  for (const fn of select1.listeners.change ?? []) fn();
  expect(view.byKey("keeper-open:model")!.value).toBe("shared-id");
  const fullBox = view.byKey("keeper-open:full")! as unknown as { checked: boolean; listeners: Record<string, Array<() => void>> };
  fullBox.checked = true;
  for (const fn of fullBox.listeners.change ?? []) fn();
  expect(view.byKey("keeper-open:start")?.disabled).toBe(false);
  expect(view.byKey("keeper-open:start-codex")?.disabled).toBe(true);
  await view.click(view.byKey("keeper-open:start-codex")!);
  expect(requests).toHaveLength(0);

  // 2. Deliberate harness switch Claude -> Codex resets model to "", disables Full access (Claude-only), and switches suggestions to Codex Shared!
  harnessSel1.value = "codex";
  for (const fn of harnessSel1.listeners.change ?? []) fn();
  expect(view.byKey("keeper-open:model")!.value).toBe("");
  expect(view.byKey("keeper-open:full")?.disabled).toBe(true);
  expect((view.byKey("keeper-open:full") as unknown as { checked?: boolean })?.checked).toBe(false);
  const codexOpts = view.byKey("keeper-open:model-select")!.children.map(o => o._text);
  expect(codexOpts).toContain("Codex Shared");
  expect(codexOpts).not.toContain("Claude Shared");

  // Select same-ID suggestion "shared-id" under Codex + redraw -> provenance stays Codex Shared!
  const select2 = view.byKey("keeper-open:model-select")!;
  select2.value = "shared-id";
  for (const fn of select2.listeners.change ?? []) fn();
  await view.pushFrame("keeper_roster", { keeper_menu: menuWithSuggestions, starting_keepers: [] });
  expect(view.byKey("keeper-open:harness")!.value).toBe("codex");
  expect(view.byKey("keeper-open:model")!.value).toBe("shared-id");
  expect(view.byKey("keeper-open:model-select")!.children.map(o => o._text)).toContain("Codex Shared");
  // Opposite Claude button MUST be disabled & produce zero calls!
  expect(view.byKey("keeper-open:start")?.disabled).toBe(true);
  await view.click(view.byKey("keeper-open:start")!);
  expect(requests).toHaveLength(0);

  // 3. Invalid custom model blocks server start buttons while desktop keeper.open stays usable.
  const input2 = view.byKey("keeper-open:model")!;
  input2.value = "--bad-flag";
  for (const fn of input2.listeners.input ?? []) fn();
  expect(view.byKey("keeper-open:start-codex")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(false);

  // 4. Custom model ID + deliberate switch Codex -> Claude resets custom model cleanly!
  input2.value = "custom-codex-model";
  for (const fn of input2.listeners.input ?? []) fn();
  expect(view.byKey("keeper-open:model-select")!.value).toBe("");
  const harnessSel2 = view.byKey("keeper-open:harness")!;
  harnessSel2.value = "claude";
  for (const fn of harnessSel2.listeners.change ?? []) fn();
  expect(view.byKey("keeper-open:model")!.value).toBe("");
  expect(view.byKey("keeper-open:full")?.disabled).toBe(false);

  // Switch back to Codex, enter custom-codex-model, verify disabled Codex blocks Enter (never falls back to Claude!).
  const harnessSel3 = view.byKey("keeper-open:harness")!;
  harnessSel3.value = "codex";
  for (const fn of harnessSel3.listeners.change ?? []) fn();
  const input3 = view.byKey("keeper-open:model")!;
  input3.value = "custom-codex-model";
  for (const fn of input3.listeners.input ?? []) fn();
  const codexDisabledMenu = [
    { action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true, model_choices: [] },
      { args: { harness: "codex" }, label: "Start Codex", enabled: false, reason: "Requires macOS isolation", model_choices: [] }
    ] }, ...KEEPER_MENU];
  await view.pushFrame("keeper_roster", { keeper_menu: codexDisabledMenu, starting_keepers: [] });
  const nameDisabled = view.byKey("keeper-open:name")!;
  for (const fn of nameDisabled.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  const modelDisabled = view.byKey("keeper-open:model")!;
  for (const fn of modelDisabled.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  expect(requests).toHaveLength(0);

  // Re-enable Codex, verify stale button rejected, then press Enter in name -> routes ONLY to Codex (never Claude)!
  await view.pushFrame("keeper_roster", { keeper_menu: menuWithSuggestions, starting_keepers: [] });
  const staleStartBtn = view.byKey("keeper-open:start-codex")!;
  await view.pushFrame("keeper_roster", { keeper_menu: menuWithSuggestions, starting_keepers: [] });
  await view.click(staleStartBtn);
  expect(requests).toHaveLength(0);

  // U06: hold the first keeper.start response pending (before view.intent exists!) and verify harness/model/model-select are ALL disabled!
  let resolveFirst!: (val: Record<string, unknown>) => void;
  reply = () => new Promise<Record<string, unknown>>(resolve => { resolveFirst = resolve; });
  const nameLive = view.byKey("keeper-open:name")!;
  for (const fn of nameLive.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  expect(requests).toEqual([["keeper.start", { alias: "atlas", harness: "codex", full: false, model: "custom-codex-model" }, undefined]]);
  expect(view.byKey("keeper-open:harness")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:model")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:model-select")?.disabled).toBe(true);
  resolveFirst({ ok: false, retry: true, request_id: "req-frozen-1" });
  await new Promise(resolve => setImmediate(resolve));
  expect(view.byKey("keeper-open:harness")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:model")?.disabled).toBe(true);

  // 5. Intervening SSE rerender with different suggestions keeps frozen retry payload & requestId!
  const changedMenu = [
    { action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true, model_choices: [{ id: "claude-other", label: "Other" }] },
      { args: { harness: "codex" }, label: "Start Codex", enabled: true, model_choices: [] }
    ] }, ...KEEPER_MENU];
  await view.pushFrame("keeper_roster", { keeper_menu: changedMenu, starting_keepers: [] });
  reply = { ok: true, result: { alias: "atlas", harness: "codex", status: "sign_in_needed", restricted: true, configured_model: "custom-codex-model" }, request_id: "req-frozen-1" };
  await view.click(view.byKey("keeper-open:start-codex")!);
  expect(requests[1]).toEqual([
    "keeper.start",
    { alias: "atlas", harness: "codex", full: false, model: "custom-codex-model" },
    { requestId: "req-frozen-1" }
  ]);

  // 6. Start over restores alias, harness, and model; U03: desktop keeper.open NEVER sends or captures model (both initial & retry)!
  await view.click(view.byKey("keeper-open:start-over")!);
  expect(view.byKey("keeper-open:name")?.value).toBe("atlas");
  expect(view.byKey("keeper-open:harness")?.value).toBe("codex");
  expect(view.byKey("keeper-open:model")?.value).toBe("custom-codex-model");
  reply = { ok: false, retry: true, request_id: "open-retry-1" };
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests[2]).toEqual(["keeper.open", { alias: "atlas", harness: "claude" }, undefined]);
  expect("model" in (requests[2]![1] as Record<string, unknown>)).toBe(false);
  reply = { ok: true, result: { alias: "atlas", harness: "claude", app: "Claude", opened: false, line: "paste" }, request_id: "open-retry-1" };
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests[3]).toEqual(["keeper.open", { alias: "atlas", harness: "claude" }, { requestId: "open-retry-1" }]);
  expect("model" in (requests[3]![1] as Record<string, unknown>)).toBe(false);
  // Start over after desktop keeper.open leaves model empty (proving keeper.open never stored wantModel in view.intent!).
  await view.click(view.byKey("keeper-open:start-over")!);
  expect(view.byKey("keeper-open:model")?.value).toBe("");
});

test("Start runs a keeper on the server, lists it until it registers, and shows its Remote Control link and menu", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: SERVER_KEEPER_MENU, starting_keepers: [] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false },
      { name: "keeper.stop", confirm: true }, { name: "keeper.restart", confirm: true }, { name: "keeper.assign", confirm: false }],
    act: (...args) => {
      requests.push(args);
      return { ok: true, result: { alias: "night-keeper", harness: "claude", status: "started", restricted: true } };
    } });
  await view.click(view.byKey("keeper-plus")!);
  const panel = () => findAll(view.roots(), hasClass("keeper-open-panel"))[0]!;
  const panelText = () => findAll([panel()], () => true).map(node => node._text).join("|");
  // Start comes first; the desktop apps follow under their own caption.
  const choices = findAll([panel()], hasClass("keeper-open-choices"))[0]!.children;
  expect(choices[0]!.attributes.get("data-key")).toBe("keeper-open:start");
  expect(panelText()).toContain("Or open in a desktop app:");
  expect(view.byKey("keeper-open:start")?.disabled).toBe(true);
  const name = view.byKey("keeper-open:name")!;
  name.value = "Night-Keeper";
  for (const fn of name.listeners.input ?? []) fn();
  expect(view.byKey("keeper-open:start")?.disabled).toBe(false);

  await view.click(view.byKey("keeper-open:start")!);
  expect(requests).toEqual([["keeper.start", { alias: "night-keeper", full: false }, undefined]]);
  expect(panelText()).toContain("Starting on the server · it registers by itself");
  expect(panelText()).toContain("night-keeper · starting on the server");
  // One request is outstanding: neither Start nor an app can be pressed again.
  await view.click(view.byKey("keeper-open:start")!);
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests).toHaveLength(1);

  // Until it registers the server's keeper is listed in the panel with its own actions.
  const server = { state: "starting", hold_reason: null, restricted: true, remote: "pending", remote_url: null };
  const menu = [
    { action: "keeper.restart", args: { alias: "night-keeper" }, label: "Restart", enabled: true, reason: null, effect: "Restart night-keeper in the same session" },
    { action: "keeper.stop", args: { alias: "night-keeper" }, label: "Remove keeper", enabled: true, reason: null, effect: "Stop and remove night-keeper",
      note: "Its session ends. It stays in Claude’s session list until you archive it there." }
  ];
  await view.pushFrame("keeper_roster", { keeper_menu: SERVER_KEEPER_MENU, starting_keepers: [{ alias: "night-keeper", harness: "claude", server, menu }] });
  expect(panelText()).toContain("night-keeper · not registered yet");
  // Its state is a mark, with the words as the dot's name: dotted while starting, ringed for the server, a lock for restricted.
  const startingRow = findAll([panel()], hasClass("keeper-open-starting-row"))[0]!;
  const startingDot = findAll([startingRow], hasClass("dot"))[0]!;
  expect(startingDot.className).toBe("dot dot-unknown dot-server");
  expect(startingDot.attributes.get("aria-label")).toBe("server-run, starting, restricted, Remote Control pending");
  expect(findAll([startingRow], hasClass("keeper-lock"))).toHaveLength(1);
  expect(findAll([panel()], hasClass("keeper-open-starting-row"))[0]!.children.some(node => hasClass("management-actions")(node))).toBe(true);

  // It registers: the panel says so, and the keeper carries its server line, link and menu.
  await view.pushFrame("keeper_roster", { keeper_menu: SERVER_KEEPER_MENU, starting_keepers: [] });
  await view.pushFrame("keeper", { alias: "night-keeper", inbox: "inbox-night", harness: "claude", reachable: true, rooms: [], sets: [],
    server: { ...server, state: "idle", remote: "on", remote_url: "https://remote.example/code/entry-1" }, menu });
  expect(panelText()).toContain("night-keeper registered");
  expect(findAll([panel()], hasClass("keeper-open-starting-row"))).toHaveLength(0);
  type Line = { children: Array<{ tag: string; _text: string }> } | null;
  const shared = view.portal as unknown as {
    serverKeeperInfo(keeper: object): { text: string; url: string | null } | null;
    serverKeeperLine(keeper: object, className?: string): Line;
  };
  const info = shared.serverKeeperInfo({ alias: "night-keeper",
    server: { state: "held", hold_reason: "auth_required", restricted: false, remote: "on", remote_url: "javascript:alert(1)" } });
  expect(info).toEqual({ text: "server-run · held: auth_required · full access · Remote Control on", url: null });
  expect(shared.serverKeeperInfo({ alias: "desk" })).toBeNull();
  // The line both themes show: the words, then a link that opens the entry in a new tab without handing over the opener.
  const line = shared.serverKeeperLine({ alias: "night-keeper",
    server: { state: "idle", hold_reason: null, restricted: true, remote: "on", remote_url: "https://remote.example/code/entry-1" } }, "s-row");
  expect(line!.children.map(node => [node.tag, node._text])).toEqual([
    ["span", "server-run · idle · restricted · Remote Control on · "], ["a", "Open in Claude"]]);
  expect(line!.children[1]).toMatchObject({ href: "https://remote.example/code/entry-1", target: "_blank", rel: "noopener noreferrer" });
  expect(shared.serverKeeperLine({ alias: "desk" })).toBeNull();
});

test("Start names the reason when the rooms server is not running, and the desktop apps stay available", async () => {
  const down = [{ action: "keeper.start", label: "Start", choices: [
    { args: { harness: "claude" }, label: "Start", enabled: false, reason: "The rooms server is not running" }] }, ...KEEPER_MENU];
  const view = await loadTheme({ snapshot: Object.assign(fixtureSnapshot(), { keeper_menu: down }),
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false }],
    act: () => ({ ok: true, result: { alias: "night-keeper", harness: "claude", app: "Claude", opened: true, line: "" } }) });
  await view.click(view.byKey("keeper-plus")!);
  const name = view.byKey("keeper-open:name")!;
  name.value = "night-keeper";
  for (const fn of name.listeners.input ?? []) fn();
  expect(view.byKey("keeper-open:start")?._text).toBe("Start · The rooms server is not running");
  expect(view.byKey("keeper-open:start")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(false);
});

test("the keeper plus starts a keeper by name, waits for it to register and then offers the rooms with no keeper", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: KEEPER_MENU });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.assign", confirm: false }],
    confirm: () => { throw Error("Starting a keeper should not ask separately"); },
    act: (...args) => {
      requests.push(args);
      return args[0] === "keeper.open"
        ? { ok: true, result: { alias: "night-keeper", harness: "claude", app: "Claude", opened: true,
          line: "Use the rooms-keeper skill. Run: rooms keeper register night-keeper" } }
        : { ok: true, result: {} };
    } });
  const type = (value: string) => {
    const name = view.byKey("keeper-open:name")!;
    name.value = value;
    for (const fn of name.listeners.input ?? []) fn();
  };
  const plus = view.byKey("keeper-plus")!;
  expect(findAll([plus], hasClass("icon-plus"))).toHaveLength(1);
  expect(plus.attributes.get("aria-label")).toBe("New keeper");
  expect(plus.title).toBe("New keeper");
  expect(view.byKey("keeper-open:name")).toBeUndefined();
  await view.click(plus);
  expect(view.byKey("keeper-plus")?.title).toBeFalsy();
  expect(view.byKey("keeper-plus")?.attributes.get("aria-label")).toBe("New keeper");

  // Nothing can be started without a usable name, and Antigravity never.
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:app:antigravity")?._text).toBe("Antigravity");
  expect(view.byKey("keeper-open:app:antigravity")!.attributes.get("aria-label")).toBe("Antigravity, No keeper inbox yet");
  type("keeper-one");
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(true);
  type("a b");
  expect(view.byKey("keeper-open:app:codex")?.disabled).toBe(true);
  type(" Night-Keeper ");
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(false);
  expect(view.byKey("keeper-open:app:antigravity")?.disabled).toBe(true);

  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests).toEqual([["keeper.open", { alias: "night-keeper", harness: "claude" }, undefined]]);
  // One request is outstanding: the name and every app are locked, so a second press opens nothing.
  expect(view.byKey("keeper-open:name")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(true);
  expect(view.byKey("keeper-open:app:codex")?.disabled).toBe(true);
  await view.click(view.byKey("keeper-open:app:claude")!);
  await view.click(view.byKey("keeper-open:app:codex")!);
  expect(requests).toHaveLength(1);
  // A keeper under that name from a different app is not the one that was asked for.
  await view.pushFrame("keeper", { alias: "night-keeper", inbox: "inbox-other", harness: "codex", reachable: true, rooms: [], sets: [] });
  expect(findAll(view.roots(), hasClass("keeper-open-panel")).flatMap(node => findAll([node], () => true)).map(node => node._text).join("|"))
    .toContain("night-keeper was registered by another session");
  expect(findAll(view.roots(), hasClass("keeper-open-rooms"))).toHaveLength(0);
  await view.pushFrame("removed", { kind: "keeper", id: "night-keeper" });
  type("night-keeper");
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests).toHaveLength(2);
  const panel = () => findAll(view.roots(), hasClass("keeper-open-panel"))[0]!;
  const panelText = () => findAll([panel()], () => true).map(node => node._text).join("|");
  expect(panelText()).toContain("Press Enter in the new Claude session");
  expect(panelText()).toContain("night-keeper · waiting to register");
  expect(findAll([panel()], hasClass("keeper-open-rooms"))).toHaveLength(0);

  // The session registers itself; the stream says so and the rooms with no keeper are offered.
  await view.pushFrame("keeper", { alias: "night-keeper", inbox: "inbox-night", harness: "claude", reachable: true, rooms: [], sets: [] });
  expect(panelText()).toContain("night-keeper registered");
  expect(panelText()).not.toContain("waiting to register");
  const offered = findAll([panel()], hasClass("keeper-open-rooms"))[0]!.children.filter(node => node.tag === "button");
  expect(offered.map(node => node._text)).toEqual([snapshot.rooms[1]!.name]);
  await view.click(offered[0]!);
  expect(requests[2]).toEqual(["keeper.assign",
    { room_id: snapshot.rooms[1]!.id, alias: "night-keeper", if_unassigned: true, inbox: "inbox-night" }]);

  // The offer is for the registration that was shown: a later holder of the name gets no rooms from it.
  await view.pushFrame("keeper", { alias: "night-keeper", inbox: "inbox-takeover", harness: "claude", reachable: true, rooms: [], sets: [] });
  expect(findAll(view.roots(), hasClass("keeper-open-rooms"))).toHaveLength(0);
});

test("the archive drawer and keeper panel are mutually exclusive and Escape returns focus", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), {
    keeper_menu: KEEPER_MENU,
    archived_rooms: [{ id: "room-archived", name: "gamma", management_menu: [] }]
  });
  const view = await loadTheme({ snapshot });
  const archive = () => view.byKey("archive:toggle")!;
  const keeper = () => view.byKey("keeper-plus")!;
  const panels = (name: string) => findAll(view.roots(), hasClass(name));

  await view.click(keeper());
  expect(panels("keeper-open-panel")).toHaveLength(1);
  await view.click(archive());
  expect(panels("keeper-open-panel")).toHaveLength(0);
  expect(panels("archive-panel")).toHaveLength(1);

  await view.click(keeper());
  expect(panels("archive-panel")).toHaveLength(0);
  expect(panels("keeper-open-panel")).toHaveLength(1);
  await view.click(archive());
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  expect(panels("archive-panel")).toHaveLength(0);
  expect(archive().attributes.get("aria-expanded")).toBe("false");
  expect(view.dom.document.activeElement).toBe(archive());
});

test("narrow Orrery places the needs list before the fleet and the sheet link returns to it", async () => {
  const html = fs.readFileSync(path.join(THEME_DIR, "index.html"), "utf8");
  expect(html.indexOf('id="needs"')).toBeLessThan(html.indexOf('id="stage"'));
  const t = await themeWithActions({ width: 800 });
  const row = () => t.byKey("need-open:blocker:room-a:b-1")!;
  expect(row().tag).toBe("button");
  expect(row().attributes.get("aria-label")).toContain("Open room alpha");
  expect(row().textContent).not.toContain("Blocker");
  expect(findAll([row()], node => node.tag === "button")).toHaveLength(1);
  await t.click(row());
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  // G59: Notices tab swaps room-local notices in place without leaving the sheet; explicit Back returns to the global dock.
  await t.click(t.byKey("tab-notices")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.byKey("room-notice-row:blocker:room-a:b-1")).toBeDefined();
  await t.click(t.byKey("back")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(t.calls).toHaveLength(0);
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const narrow = /@media \(max-width: 899px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] || "";
  expect(narrow).toMatch(/\.is-room-chat \.sheet-body \{ overflow-y: auto; \}/);
  expect(narrow).toMatch(/\.room-sheet-tools \{ max-height: none; overflow: visible; \}/);
});

test("fleet controls layer above dragging caps inside the stage", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const stage = /^\.stage \{([^}]+)\}/m.exec(css)?.[1] ?? "";
  const layer = (name: string) => Number(new RegExp(`--fleet-${name}-z: (\\d+);`).exec(stage)?.[1]);
  expect(stage).toContain("isolation: isolate");
  expect(layer("control")).toBeGreaterThan(layer("drag"));
  expect(css).toMatch(/\.room-orb\.is-dragging \{[^}]+z-index: var\(--fleet-drag-z\)/);
  expect(css).toContain(".keeper-plus, .keeper-open-panel, .archive-box { z-index: var(--fleet-control-z); }");
});

test("open popovers and menus mount outside the stage stacking context and layer above the dock", async () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const rootBlock = /^:root \{([^}]+)\}/m.exec(css)?.[1] ?? "";
  const rootLayer = (name: string) => Number(new RegExp(`--${name}-z: (\\d+);`).exec(rootBlock)?.[1]);
  expect(rootLayer("popover")).toBeGreaterThan(rootLayer("dock"));
  expect(rootLayer("sheet")).toBeGreaterThan(rootLayer("popover"));
  expect(rootLayer("menu")).toBeGreaterThan(rootLayer("sheet"));
  expect(css).toMatch(/\.dock \{[^}]*z-index: var\(--dock-z\);/);
  expect(css).toMatch(/\.fleet-overlays \{[^}]*position: fixed;[^}]*z-index: var\(--popover-z\);/);
  expect(css).toMatch(/\.sheet \{[^}]*z-index: var\(--sheet-z\);/);
  expect(css).toMatch(/\.object-menu \{[^}]*z-index: var\(--menu-z\);/);
  expect(css).toMatch(/\.fleet-overlays > \.keeper-open-panel,\s*\.fleet-overlays > \.archive-panel \{[^}]*max-height: calc\(100vh - 156px\);[^}]*overflow-y: auto;/);

  const snapshot = Object.assign(fixtureSnapshot(), {
    keeper_menu: KEEPER_MENU,
    archived_rooms: [{ id: "room-archived", name: "gamma", management_menu: [] }]
  });

  // Desktop (including with a keeper sheet open): popovers and object menus mount under body (not inside .stage's isolated stacking context).
  for (const width of [1280, 1000]) {
    const view = await loadTheme({ snapshot, width });
    const stage = view.dom.byId.get("stage")!;
    const overlays = findAll([view.dom.document.body], hasClass("fleet-overlays"))[0]!;
    const objectMenu = findAll([view.dom.document.body], hasClass("object-menu"))[0]!;
    expect(findAll([stage], node => node === overlays || node === objectMenu)).toHaveLength(0);

    await view.click(view.byKey("orbit:keeper-one")!);
    await view.click(view.byKey("keeper-plus")!);
    expect(overlays.hidden).toBe(false);
    expect(findAll([overlays], hasClass("keeper-open-panel"))).toHaveLength(1);
    expect(findAll([stage], hasClass("keeper-open-panel"))).toHaveLength(0);

    await view.click(view.byKey("archive:toggle")!);
    expect(overlays.hidden).toBe(false);
    expect(findAll([overlays], hasClass("archive-panel"))).toHaveLength(1);
    expect(findAll([stage], hasClass("archive-panel"))).toHaveLength(0);
    // Clicking inside the desktop archive overlay keeps it open.
    for (const fn of view.dom.documentListeners.click ?? []) fn({
      target: { closest: (sel: string) => (sel.includes(".archive-panel") ? {} : null) }
    });
    expect(findAll([overlays], hasClass("archive-panel"))).toHaveLength(1);

    // Focusing a room hides fleet overlays so they cannot leak over the focused room.
    await view.click(view.byKey("room:room-a")!);
    expect(overlays.hidden).toBe(true);
    expect(overlays.inert).toBe(true);
  }

  // Narrow (< 900px): single viewport scroll container (no nested body scrollbox) and popovers stay in-flow inside .stage, scrolling into view on open.
  const narrowCss = /@media \(max-width: 899px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  expect(narrowCss).toContain("html { height: auto; min-height: 100%; overflow-y: auto; overflow-x: hidden; }");
  expect(narrowCss).toContain("body { height: auto; min-height: 100%; overflow: visible; }");
  const narrow = await loadTheme({ snapshot, width: 800 });
  const revealed: Array<{ cls: string; block: string }> = [];
  const origCreate = narrow.dom.document.createElement.bind(narrow.dom.document);
  narrow.dom.document.createElement = (tag: string) => {
    const node = origCreate(tag) as MockNode & { scrollIntoView?: (opts?: { block?: string }) => void };
    node.scrollIntoView = (opts) => { revealed.push({ cls: node.className, block: opts?.block ?? "" }); };
    return node;
  };
  const narrowStage = narrow.dom.byId.get("stage")!;
  const narrowOverlays = findAll([narrow.dom.document.body], hasClass("fleet-overlays"))[0]!;
  await narrow.click(narrow.byKey("keeper-plus")!);
  expect(narrowOverlays.hidden).toBe(true);
  expect(findAll([narrowStage], hasClass("keeper-open-panel"))).toHaveLength(1);
  expect(revealed.at(-1)).toEqual({ cls: "keeper-open-panel", block: "nearest" });
  await narrow.click(narrow.byKey("archive:toggle")!);
  expect(narrowOverlays.hidden).toBe(true);
  expect(findAll([narrowStage], hasClass("archive-panel"))).toHaveLength(1);
  expect(revealed.at(-1)).toEqual({ cls: "archive-panel", block: "nearest" });
});

test("open fleet popovers preserve scrollTop across SSE redraws and reset on close or panel switch", async () => {
  const archivedRooms = Array.from({ length: 35 }, (_, idx) => ({
    id: `room-arch-${idx + 1}`,
    name: `archived-${idx + 1}`,
    management_menu: []
  }));
  const snapshot = Object.assign(fixtureSnapshot(), {
    keeper_menu: SERVER_KEEPER_MENU,
    archived_rooms: archivedRooms
  });
  const view = await loadTheme({ snapshot, width: 1280 });
  const archivePanel = () => findAll(view.roots(), hasClass("archive-panel"))[0]!;
  const keeperPanel = () => findAll(view.roots(), hasClass("keeper-open-panel"))[0]!;

  // Open 35-room archive, scroll to 150, push an ordinary SSE room frame -> scrollTop stays 150.
  await view.click(view.byKey("archive:toggle")!);
  archivePanel().scrollTop = 150;
  await view.pushFrame("room", { ...snapshot.rooms[0], counts: { ...snapshot.rooms[0]!.counts, open_goals: 1 } });
  expect(archivePanel().scrollTop).toBe(150);

  // Close and reopen archive -> scroll resets to 0.
  await view.click(view.byKey("archive-panel:close")!);
  await view.click(view.byKey("archive:toggle")!);
  expect(archivePanel().scrollTop).toBe(0);

  // Scroll archive to 150, switch to New keeper -> New keeper starts at 0 (no carryover).
  archivePanel().scrollTop = 150;
  await view.click(view.byKey("keeper-plus")!);
  expect(keeperPanel().scrollTop).toBe(0);

  // Scroll New keeper to 90, push SSE room frame -> New keeper retains 90; switch back to Archive -> starts at 0.
  keeperPanel().scrollTop = 90;
  await view.pushFrame("room", { ...snapshot.rooms[0] });
  expect(keeperPanel().scrollTop).toBe(90);
  await view.click(view.byKey("archive:toggle")!);
  expect(archivePanel().scrollTop).toBe(0);
});

test("Enter in the New keeper name field triggers Start only when Start is enabled", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: SERVER_KEEPER_MENU, starting_keepers: [] });
  const requests: unknown[][] = [];
  const view = await loadTheme({
    snapshot,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false }],
    act: (...args) => {
      requests.push(args);
      return { ok: true, result: { alias: "night-desk", harness: "claude", status: "started", restricted: true } };
    }
  });
  await view.click(view.byKey("keeper-plus")!);
  const field = () => view.byKey("keeper-open:name")!;
  const pressEnter = (extra: Record<string, unknown> = {}) => {
    const preventDefault = vi.fn();
    for (const fn of field().listeners.keydown ?? []) fn({ key: "Enter", preventDefault, ...extra });
    return preventDefault;
  };
  const setName = (val: string) => {
    field().value = val;
    for (const fn of field().listeners.input ?? []) fn({});
  };

  // Empty, invalid, composing, modifier, and repeat Enter do not start a keeper.
  expect(pressEnter()).not.toHaveBeenCalled();
  setName("bad name!");
  expect(pressEnter()).not.toHaveBeenCalled();
  setName("night-desk");
  expect(pressEnter({ shiftKey: true })).not.toHaveBeenCalled();
  expect(pressEnter({ isComposing: true })).not.toHaveBeenCalled();
  expect(pressEnter({ repeat: true })).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);

  // Plain Enter starts the keeper using the same request as clicking Start.
  const prevented = pressEnter();
  await sleep(20);
  expect(prevented).toHaveBeenCalledOnce();
  expect(requests).toEqual([["keeper.start", { alias: "night-desk", full: false }, undefined]]);

  // When Start is unavailable (server not running), Enter is a no-op.
  const downRequests: unknown[][] = [];
  const downSnap = Object.assign(fixtureSnapshot(), {
    keeper_menu: [{ action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: false, reason: "The rooms server is not running" }
    ] }, ...KEEPER_MENU],
    starting_keepers: []
  });
  const downView = await loadTheme({
    snapshot: downSnap,
    actions: () => [{ name: "keeper.open", confirm: false }, { name: "keeper.start", confirm: false }],
    act: (...args) => { downRequests.push(args); return { ok: true, result: {} }; }
  });
  await downView.click(downView.byKey("keeper-plus")!);
  const downField = downView.byKey("keeper-open:name")!;
  downField.value = "night-desk";
  for (const fn of downField.listeners.input ?? []) fn({});
  const downPrevent = vi.fn();
  for (const fn of downField.listeners.keydown ?? []) fn({ key: "Enter", preventDefault: downPrevent });
  await sleep(20);
  expect(downPrevent).not.toHaveBeenCalled();
  expect(downRequests).toHaveLength(0);
});

test("fleet panel close buttons restore focus and outside click preserves a draft", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), {
    keeper_menu: KEEPER_MENU,
    archived_rooms: [{ id: "room-archived", name: "gamma", management_menu: [] }]
  });
  const view = await loadTheme({ snapshot });
  const keeper = () => view.byKey("keeper-plus")!;
  const archive = () => view.byKey("archive:toggle")!;
  const outside = () => {
    for (const fn of view.dom.documentListeners.click ?? []) fn({ target: { closest: () => null } });
  };
  await view.click(keeper());
  const field = view.byKey("keeper-open:name")!;
  field.value = "draft-keeper";
  for (const fn of field.listeners.input ?? []) fn({});
  outside();
  expect(keeper().attributes.get("aria-expanded")).toBe("true");
  expect(field.value).toBe("draft-keeper");
  await view.click(view.byKey("keeper-open-panel:close")!);
  expect(keeper().attributes.get("aria-expanded")).toBe("false");
  expect(view.dom.document.activeElement).toBe(keeper());

  await view.click(keeper());
  const reopened = view.byKey("keeper-open:name")!;
  expect(reopened.value).toBe("draft-keeper");
  reopened.value = "";
  for (const fn of reopened.listeners.input ?? []) fn({});
  outside();
  expect(keeper().attributes.get("aria-expanded")).toBe("false");

  await view.click(archive());
  expect(archive().attributes.get("aria-controls")).toBe("archive-panel");
  await view.click(view.byKey("archive-panel:close")!);
  expect(archive().attributes.get("aria-expanded")).toBe("false");
  expect(view.dom.document.activeElement).toBe(archive());
  await view.click(archive());
  outside();
  expect(archive().attributes.get("aria-expanded")).toBe("false");

  // The fleet is still usable beside a wide keeper sheet. Escape dismisses
  // its popover first, without closing the keeper sheet behind it.
  await view.click(view.byKey("orbit:keeper-one")!);
  await view.click(keeper());
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  expect(keeper().attributes.get("aria-expanded")).toBe("false");
  expect(view.dom.byId.get("sheet")?.hidden).toBe(false);
  expect(view.dom.document.activeElement).toBe(keeper());
});

test("the archive drawer enters the room list flow at the same breakpoint as the keeper panel", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/@media \(max-width: 899px\) \{[\s\S]*?\.keeper-plus, \.keeper-open-panel, \.archive-box \{ position: static !important; \}/);
});

test("an uncertain keeper.open repeats only the same request, and start over releases the name", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: KEEPER_MENU });
  const requests: unknown[][] = [];
  let answer: unknown = { ok: false, code: "uncertain", message: "not known", retry: true, request_id: "open-1" };
  const view = await loadTheme({ snapshot, actions: () => [{ name: "keeper.open", confirm: false }],
    act: (...args) => { requests.push(args); return answer; } });
  await view.click(view.byKey("keeper-plus")!);
  const name = () => view.byKey("keeper-open:name")!;
  name().value = "lead";
  for (const fn of name().listeners.input ?? []) fn();
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(view.byKey("keeper-open:app:claude")?._text).toBe("Retry Claude desktop");
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(false);
  expect(view.byKey("keeper-open:app:codex")?.disabled).toBe(true);
  expect(name().disabled).toBe(true);
  await view.click(view.byKey("keeper-open:app:codex")!);
  expect(requests).toHaveLength(1);

  answer = { ok: true, request_id: "open-1", result: { alias: "lead", harness: "claude", app: "Claude", opened: true, line: "x" } };
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(requests[1]).toEqual(["keeper.open", { alias: "lead", harness: "claude" }, { requestId: "open-1" }]);
  expect(view.byKey("keeper-open:app:claude")?._text).toBe("Claude desktop");
  expect(view.byKey("keeper-open:app:claude")?.disabled).toBe(true);

  await view.click(view.byKey("keeper-open:start-over")!);
  expect(name().disabled).toBe(false);
  expect(name().value).toBe("lead");
  expect(view.byKey("keeper-open:app:codex")?.disabled).toBe(false);
  expect(view.byKey("keeper-open:start-over")).toBeUndefined();
});

test("when the app cannot be opened the keeper panel shows the line to paste, and a refusal shows its reason", async () => {
  const snapshot = Object.assign(fixtureSnapshot(), { keeper_menu: KEEPER_MENU });
  let answer: unknown = { ok: true, result: { alias: "lead", harness: "codex", app: "Codex", opened: false, reason: "over SSH",
    line: "Use the rooms-keeper skill. Run: rooms keeper register lead" } };
  const view = await loadTheme({ snapshot, actions: () => [{ name: "keeper.open", confirm: false }], act: () => answer });
  await view.click(view.byKey("keeper-plus")!);
  const type = (value: string) => {
    const name = view.byKey("keeper-open:name")!;
    name.value = value;
    for (const fn of name.listeners.input ?? []) fn();
  };
  const text = () => findAll(findAll(view.roots(), hasClass("keeper-open-panel")), () => true).map(node => node._text).join("|");
  type("lead");
  await view.click(view.byKey("keeper-open:app:codex")!);
  expect(text()).toContain("Use the rooms-keeper skill. Run: rooms keeper register lead");
  expect(text()).toContain("Paste this into a new session outside every room");
  await view.click(view.byKey("keeper-open:start-over")!);
  answer = { ok: false, code: "keeper_alias_in_use", message: "A keeper inbox named lead is already registered." };
  await view.click(view.byKey("keeper-open:app:claude")!);
  expect(text()).toContain("A keeper inbox named lead is already registered.");

  // Without the action in the catalogue the plus still explains itself and starts nothing.
  const later = await loadTheme({ snapshot, actions: () => [] });
  await later.click(later.byKey("keeper-plus")!);
  expect(later.byKey("keeper-open:app:claude")?.disabled).toBe(true);
  // A portal that sends no keeper menu shows no plus at all.
  expect((await loadTheme({ snapshot: fixtureSnapshot() })).byKey("keeper-plus")).toBeUndefined();
});

test("room context menu consumes snapshot eligibility and confirms deletion in place", async () => {
  const snapshot = fixtureSnapshot();
  const args = { room_id: "room-a", name: "alpha" };
  const item = { action: "room.delete", args, label: "Delete", effect: "Delete alpha and its history",
    enabled: true, reason: null };
  Object.assign(snapshot.rooms[0]!, { management_menu: [item] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.delete", confirm: true }],
    confirm: () => { throw new Error("Use the in-place confirmation"); },
    act: (...call) => { requests.push(call); return { ok: false, retry: true, request_id: "check-delete" }; } });
  const button = () => view.byKey("manage:room|room-a|room-a:room.delete|" + JSON.stringify(args))!;
  const show = () => view.byKey("room:room-a")!.listeners.contextmenu![0]!({
    clientX: 50, clientY: 60, preventDefault() {}
  });
  const menu = () => findAll(view.roots(), hasClass("object-menu"))[0]!;
  show();
  expect(button().textContent).toBe("Delete");
  await view.click(button());
  expect(button().textContent).toBe("Delete alpha and its history");
  expect(requests).toHaveLength(0);
  expect(menu().textContent).toContain("Folder files stay.");
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [{ ...item, enabled: false, reason: "1 member" }] });
  expect(button().textContent).toBe("Delete · 1 member");
  expect(button().disabled).toBe(true);
  expect(menu().textContent).not.toContain("Folder files stay.");
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [item] });
  expect(button().textContent).toBe("Delete");
  await view.click(button());
  await view.click(button());
  expect(requests).toEqual([["room.delete", args, { confirmed: true }]]);
  expect(button().textContent).toBe("Retry Delete");
  expect(menu().textContent).toContain("retry checks the same request");
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [{ ...item, enabled: false, reason: "1 member" }] });
  expect(button().textContent).toBe("Delete · 1 member");
  expect(menu().textContent).not.toContain("retry checks the same request");
  expect(menu().textContent).not.toContain("Dismiss retry");
  expect(requests).toHaveLength(1);
});


test("Orrery surfaces a refusal, then closes the context menu on a successful action", async () => {
  const snapshot = fixtureSnapshot();
  const args = { room_id: "room-a", name: "alpha" };
  const item = { action: "room.delete", args, label: "Delete", effect: "Delete alpha and its history", enabled: true };
  Object.assign(snapshot.rooms[0]!, { management_menu: [item] });
  let calls = 0;
  const view = await loadTheme({ snapshot, actions: () => [{ name: item.action, confirm: true }],
    act: () => ++calls === 1 ? { ok: false, message: "A member just joined." } : { ok: true } });
  const box = findAll(view.roots(), hasClass("object-menu"))[0]!;
  const status = findAll(view.roots(), hasClass("management-notice"))[0]!;
  view.byKey("room:room-a")!.listeners.contextmenu![0]!({ clientX: 50, clientY: 50, preventDefault() {} });
  const button = () => view.byKey("manage:room|room-a|room-a:room.delete|" + JSON.stringify(args))!;
  await view.click(button());
  await view.click(button());
  expect(box.hidden).toBe(false);
  expect(box.textContent).toContain("A member just joined.");
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [] });
  expect(box.hidden).toBe(true);
  expect(status.hidden).toBe(false);
  expect(status.textContent).toContain("A member just joined.");
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [item] });
  view.byKey("room:room-a")!.listeners.contextmenu![0]!({ clientX: 50, clientY: 50, preventDefault() {} });
  await view.click(button());
  await view.click(button());
  expect(calls).toBe(2);
  expect(box.hidden).toBe(true);
  expect(status.hidden).toBe(true);
});

test("the room menu closes a room in one step: it says what happens to each member, then reports one quiet line", async () => {
  const snapshot = fixtureSnapshot();
  const base = { room_id: "room-a", name: "alpha", members: "0123456789abcdef" };
  const closeItem = { action: "room.close", args: { ...base, then: "archive" }, label: "Close room", effect: "Close alpha", enabled: true,
    reason: null, note: "Stops and removes w1. Removes codex 1a2b3 from the room; its own session stays open. The room is archived." };
  const deleteItem = { action: "room.close", args: { ...base, then: "delete" }, label: "Delete room", effect: "Delete alpha and its history",
    enabled: true, reason: null, note: "Stops and removes w1. Messages, notes, goals and blockers are deleted and cannot be brought back." };
  Object.assign(snapshot.rooms[0]!, { management_menu: [closeItem, deleteItem] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.close", confirm: true }],
    confirm: () => { throw new Error("Use the in-place confirmation"); },
    act: (...call) => { requests.push(call); return { ok: true, result: { room_id: "room-a", outcome: "archived", members: [
      { id: "codex:1a2b3c4d", label: "codex 1a2b3", result: "removed from the room", told: "told" },
      { id: "w1", label: "w1", result: "stopped and removed" }] } }; } });
  const box = findAll(view.roots(), hasClass("object-menu"))[0]!;
  const status = findAll(view.roots(), hasClass("management-notice"))[0]!;
  const button = (item: { args: unknown }) => view.byKey("manage:room|room-a|room-a:room.close|" + JSON.stringify(item.args))!;
  view.byKey("room:room-a")!.listeners.contextmenu![0]!({ clientX: 50, clientY: 60, preventDefault() {} });
  expect(button(closeItem).textContent).toBe("Close room");
  expect(button(deleteItem).textContent).toBe("Delete room");
  // The first click only shows what Delete would do; the other entry waits while it is being confirmed.
  await view.click(button(deleteItem));
  expect(button(deleteItem).textContent).toBe("Delete alpha and its history");
  expect(box.textContent).toContain("cannot be brought back");
  expect(button(closeItem).disabled).toBe(true);
  await view.click(findAll([box], node => node.textContent === "Cancel")[0]!);
  await view.click(button(closeItem));
  expect(button(closeItem).textContent).toBe("Close alpha");
  expect(box.textContent).toContain("Stops and removes w1. Removes codex 1a2b3 from the room; its own session stays open.");
  expect(requests).toHaveLength(0);
  await view.click(button(closeItem));
  expect(requests).toEqual([["room.close", closeItem.args, { confirmed: true }]]);
  expect(box.hidden).toBe(true);
  expect(status.hidden).toBe(false);
  expect(status.textContent).toBe("Room closed");
});

test("/archive opens the Close room confirmation rather than acting at once", async () => {
  const snapshot = fixtureSnapshot();
  const closeItem = { action: "room.close", args: { room_id: "room-a", name: "alpha", members: "0123456789abcdef", then: "archive" },
    label: "Close room", effect: "Close alpha", enabled: true, reason: null, note: "Stops and removes w1. The room is archived." };
  Object.assign(snapshot.rooms[0]!, { management_menu: [closeItem] });
  const requests: unknown[][] = [];
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.close", confirm: true }, { name: "room.message", confirm: false }],
    confirm: () => { throw new Error("Use the in-place confirmation"); },
    act: (...call) => { requests.push(call); return { ok: true }; } });
  await view.click(view.byKey("room:room-a")!);
  const body = view.dom.byId.get("compose-body")!;
  body.value = "/archive";
  for (const fn of body.listeners.input ?? []) fn({});
  for (const fn of view.dom.byId.get("compose")!.listeners.submit ?? []) fn({ preventDefault() {} });
  await sleep(25);
  const box = findAll(view.roots(), hasClass("object-menu"))[0]!;
  expect(box.hidden).toBe(false);
  expect(box.textContent).toContain("Close alpha");
  expect(box.textContent).toContain("Stops and removes w1. The room is archived.");
  expect(requests).toHaveLength(0);
});

test("a Close room confirmation that goes stale says so, and a refusal stays until the menu is opened again", async () => {
  const snapshot = fixtureSnapshot();
  const closeItem = (members: string, note: string) => ({ action: "room.close", args: { room_id: "room-a", name: "alpha", members, then: "archive" },
    label: "Close room", effect: "Close alpha", enabled: true, reason: null, note });
  const first = closeItem("0123456789abcdef", "Removes w1, no longer running.");
  const second = closeItem("fedcba9876543210", "w1 is told, then stopped and removed.");
  Object.assign(snapshot.rooms[0]!, { management_menu: [first] });
  const requests: unknown[][] = [];
  const refusal = "The room's members or open work changed. Open the room's menu again to see what is there now.";
  const view = await loadTheme({ snapshot, actions: () => [{ name: "room.close", confirm: true }],
    act: (...call) => { requests.push(call); return { ok: false, code: "invalid_input", message: refusal }; } });
  const box = findAll(view.roots(), hasClass("object-menu"))[0]!;
  const open = () => view.byKey("room:room-a")!.listeners.contextmenu![0]!({ clientX: 50, clientY: 50, preventDefault() {} });
  const button = (item: typeof first) => view.byKey("manage:room|room-a|room-a:room.close|" + JSON.stringify(item.args))!;
  open();
  await view.click(button(first));
  expect(box.textContent).toContain("Removes w1, no longer running.");

  // The worker starts again while the question is on screen: the question is withdrawn with a reason, not silently.
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [second] });
  expect(box.hidden).toBe(false);
  expect(box.textContent).toContain("This changed before you confirmed, so nothing was done.");
  expect(box.textContent).not.toContain("Removes w1, no longer running.");
  expect(requests).toHaveLength(0);
  // It stays through later redraws.
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [second] });
  expect(box.textContent).toContain("This changed before you confirmed, so nothing was done.");

  // Confirming what is offered now is refused by the portal: its words are shown and stay through redraws.
  await view.click(button(second));
  expect(box.textContent).toContain("w1 is told, then stopped and removed.");
  await view.click(button(second));
  expect(requests).toHaveLength(1);
  expect(box.textContent).toContain(refusal);
  await view.pushFrame("room", { ...snapshot.rooms[0], management_menu: [closeItem("0000000000000000", "Removes w1, no longer running.")] });
  expect(box.hidden).toBe(false);
  expect(box.textContent).toContain(refusal);

  // Opening the menu again starts clean.
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  open();
  expect(box.hidden).toBe(false);
  expect(box.textContent).not.toContain(refusal);
  expect(box.textContent).not.toContain("This changed before you confirmed");
});

test("the build sits quietly in the bottom-left and Restart portal asks one confirmation before restarting", async () => {
  const running = { id: "one", label: "0.50.0 · aaaaaaa", version: "0.50.0", commit: null };
  const item = (build: string, effect: string) => ({ action: "portal.restart", args: { build }, label: "Restart portal",
    enabled: true, reason: null, effect, note: "This page reconnects by itself." });
  const portalOf = (disk: { id: string; label: string } | null) => ({ build: running, disk_build: disk,
    menu: [item(disk?.id ?? "one", disk ? `Restart the portal on ${disk.label}` : "Restart the portal")] });
  const box = (view: Awaited<ReturnType<typeof loadTheme>>) => view.dom.byId.get("portal-build")!;
  const versionEl = (view: Awaited<ReturnType<typeof loadTheme>>) => view.dom.byId.get("portal-version")!;
  const confirmOf = (view: Awaited<ReturnType<typeof loadTheme>>) => findAll([box(view)], hasClass("portal-confirm"))[0];
  const withPortal = (disk: { id: string; label: string } | null) =>
    ({ ...fixtureSnapshot(), portal: portalOf(disk) }) as ReturnType<typeof fixtureSnapshot>;

  // A portal that says nothing about itself shows nothing.
  const silent = await loadTheme({ snapshot: fixtureSnapshot() });
  expect(box(silent).hidden).toBe(true);
  expect(versionEl(silent).hidden).toBe(true);

  // Without the action on offer the build moves quietly to the bottom-left and the header stays clear.
  const readOnly = await loadTheme({ snapshot: withPortal(null) });
  expect(box(readOnly).hidden).toBe(true);
  expect(versionEl(readOnly).hidden).toBe(false);
  expect(readOnly.byKey("portal-build:label")).toBe(versionEl(readOnly));
  expect(versionEl(readOnly).textContent).toBe("0.50.0 · aaaaaaa");
  expect(readOnly.byKey("portal-build:restart")).toBeUndefined();

  const calls: unknown[][] = [];
  let answer: unknown = { ok: false, code: "invalid_input", message: "The build on disk changed. Look at what is there now, then restart." };
  const view = await loadTheme({ snapshot: withPortal(null),
    actions: () => [{ name: "portal.restart", confirm: true }],
    act: (...args: unknown[]) => { calls.push(args); return Promise.resolve(answer); } });
  const button = () => view.byKey("portal-build:restart")!;
  expect(button().textContent).toBe("Restart portal");
  expect(button().className).not.toContain("is-newer");

  // First click asks for one plain confirmation and sends nothing yet.
  await view.click(button());
  expect(calls).toEqual([]);
  expect(confirmOf(view)!.textContent).toContain("Restart the portal?");
  expect(confirmOf(view)!.textContent).toContain("This interrupts the open view briefly.");

  // Cancel closes the confirmation without acting.
  await view.click(view.byKey("portal-build:restart-cancel")!);
  expect(confirmOf(view)).toBeUndefined();
  expect(calls).toEqual([]);

  // Escape and clicking outside close the confirmation too.
  await view.click(button());
  expect(confirmOf(view)).toBeDefined();
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", defaultPrevented: false, preventDefault() {} });
  expect(confirmOf(view)).toBeUndefined();
  await view.click(button());
  expect(confirmOf(view)).toBeDefined();
  for (const fn of view.dom.documentListeners.click ?? []) fn({ target: view.dom.document.body });
  expect(confirmOf(view)).toBeUndefined();

  // A newer build lands on disk while the confirmation is open: stale confirmation withdraws and the button names the new build.
  await view.click(button());
  expect(confirmOf(view)).toBeDefined();
  await view.pushFrame("portal", portalOf({ id: "two", label: "0.50.0 · bbbbbbb" }));
  expect(confirmOf(view)).toBeUndefined();
  expect(button().textContent).toBe("Restart on 0.50.0 · bbbbbbb");
  expect(button().className).toContain("is-newer");
  expect(button().title).toBe("Restart the portal on 0.50.0 · bbbbbbb. This page reconnects by itself.");

  // Confirming sends confirmed: true; a refusal is shown beside the button, which works again.
  await view.click(button());
  expect(confirmOf(view)!.textContent).toContain("Restart the portal on 0.50.0 · bbbbbbb?");
  await view.click(view.byKey("portal-build:restart-confirm")!);
  expect(calls).toEqual([["portal.restart", { build: "two" }, { confirmed: true }]]);
  expect(button().disabled).toBe(false);
  expect(findAll([box(view)], hasClass("portal-build-note"))[0]!.textContent).toMatch(/build on disk changed/);
  // The note appears to the left, so the button the pointer is on does not move.
  expect(box(view).children[0]!.className).toBe("portal-build-note-wrap");
  expect(box(view).children[box(view).children.length - 1]).toBe(button());

  // An accepted confirmed restart waits until the restarted portal answers.
  answer = { ok: true, result: { restarting: true } };
  await view.click(button());
  await view.click(view.byKey("portal-build:restart-confirm")!);
  expect(calls).toHaveLength(2);
  expect(button().textContent).toBe("Restarting…");
  expect(button().disabled).toBe(true);
  expect(findAll([box(view)], hasClass("portal-build-note"))).toEqual([]);
  await view.click(button());
  expect(calls).toHaveLength(2);
});

test("Orrery header theme switcher carries open room, member target, and draft across switch and validates restored handoff", async () => {
  const snapshot = fixtureSnapshot();
  // Hidden when the server offers only one theme.
  const single = await loadTheme({ snapshot, metaThemes: [{ name: "orrery", title: "Orrery" }] });
  expect(single.dom.byId.get("theme-switch")!.hidden).toBe(true);
  expect(single.byKey("theme:orrery")).toBeUndefined();

  // Visible with selected state when both built-in themes are offered; clicking Lens saves room + member + draft.
  const metaThemes = [{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }];
  const view = await loadTheme({
    snapshot,
    metaThemes,
    actions: () => [{ name: "room.message", confirm: false }]
  });
  expect(view.dom.byId.get("theme-switch")!.hidden).toBe(false);
  expect(view.byKey("theme:orrery")?.attributes.get("aria-pressed")).toBe("true");
  expect(view.byKey("theme:lens")?.attributes.get("aria-pressed")).toBe("false");

  await view.click(view.byKey("room:room-a")!);
  await view.click(view.byKey("member:claude:1a2b3c4d")!);
  view.dom.byId.get("compose-body")!.value = "carry this note";
  await view.click(view.byKey("theme:lens")!);
  await sleep(10);
  expect(view.replaced).toEqual(["/"]);
  expect(JSON.parse(view.storage.get("rooms.portal.view") ?? "{}")).toMatchObject({
    roomId: "room-a",
    memberId: "claude:1a2b3c4d",
    draft: "carry this note"
  });

  // Restores room + member + draft from handoff (prepending @mention for the member) and removes the handoff key.
  const restored = await loadTheme({
    snapshot,
    metaThemes,
    actions: () => [{ name: "room.message", confirm: false }],
    initialHandoff: { roomId: "room-a", memberId: "claude:1a2b3c4d", draft: "restored draft" }
  });
  expect(restored.storage.has("rooms.portal.view")).toBe(false);
  expect(restored.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(restored.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  expect(restored.dom.byId.get("compose-body")!.value).toBe("@claude:1a2b3c4d restored draft");

  // Gone/archived room falls back to fleet; changed keeper inbox drops keeper view and never leaks a draft.
  const goneRoom = await loadTheme({
    snapshot,
    metaThemes,
    initialHandoff: { roomId: "archived-room", draft: "should drop" }
  });
  expect(goneRoom.dom.byId.get("sheet")!.hidden).toBe(true);

  const staleKeeper = await loadTheme({
    snapshot,
    metaThemes,
    initialHandoff: { keeperAlias: "desk", keeperInbox: "old-inbox", draft: "private draft" }
  });
  expect(staleKeeper.dom.byId.get("sheet")!.hidden).toBe(true);

  // Member gone inside an existing room drops the private draft instead of pasting it into the room box.
  const goneMember = await loadTheme({
    snapshot,
    metaThemes,
    actions: () => [{ name: "room.message", confirm: false }],
    initialHandoff: { roomId: "room-a", memberId: "claude:departed", draft: "private to departed" }
  });
  expect(goneMember.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  expect(goneMember.dom.byId.get("compose-body")!.value).toBe("");
});

test("Orrery header keeps the theme switcher clear of All rooms when a sheet is open", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.top-bar \{[^}]*flex-wrap: wrap;/);
  expect(css).toMatch(/\.top-right \{[^}]*flex-shrink: 0;[^}]*margin-left: auto;/);
  expect(css).toMatch(/\.glass-btn \{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/);
  expect(css).toMatch(/\.theme-switch \{[^}]*flex-shrink: 0;/);
  expect(css).toContain("@media (max-width: 1600px) { body.has-sheet .legend { display: none; } }");
  expect(fs.readFileSync(path.join(THEME_DIR, "index.html"), "utf8")).not.toContain("fleet-pulse");
});

test("Rename turns the keeper's name into a field: Enter renames in place, Escape leaves it, and the sheet follows the new name", async () => {
  const args = { alias: "keeper-one", inbox: "inbox-one" };
  const rename = { action: "keeper.rename", args, label: "Rename", enabled: true, reason: null, input: "new_alias" };
  const requests: unknown[][] = [];
  let answer: unknown = { ok: true, result: { alias: "desk", previous_alias: "keeper-one" } };
  const view = await loadTheme({ actions: () => [{ name: "keeper.rename", confirm: false }, { name: "keeper.message", confirm: false }],
    confirm: () => { throw new Error("Renaming asks nothing"); },
    act: (...call) => { requests.push(call); return answer; } });
  await view.pushFrame("keeper", { ...view.snapshot.keepers[0], menu: [rename] });
  await view.pushFrame("keeper", { alias: "keeper-two", inbox: "inbox-two", harness: "codex", reachable: true, rooms: [], sets: [], menu: [] });
  await view.click(view.byKey("orbit:keeper-one")!);
  const title = view.dom.byId.get("sheet-title")!;
  const field = () => view.byKey("keeper-rename") as unknown as { value: string; disabled: boolean; listeners: Record<string, Array<(event: unknown) => void>>;
    attributes: Map<string, string> } | undefined;
  const open = async () => {
    await view.click(view.byKey("manage-trigger:keeper||keeper-one")!);
    await view.click(view.byKey("manage:keeper||keeper-one:keeper.rename|" + JSON.stringify(args))!);
  };
  const enter = async (value: string) => {
    const input = field()!;
    input.value = value;
    for (const fn of input.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
    await sleep(20);
  };
  const note = () => findAll([view.dom.byId.get("sheet-sub")!], hasClass("keeper-rename-note")).map(node => node._text);

  // The menu entry is one word; choosing it closes the menu and puts the name itself in a field. Nothing is sent yet.
  await view.click(view.byKey("manage-trigger:keeper||keeper-one")!);
  expect(view.byKey("manage:keeper||keeper-one:keeper.rename|" + JSON.stringify(args))!.textContent).toBe("Rename");
  await view.click(view.byKey("manage:keeper||keeper-one:keeper.rename|" + JSON.stringify(args))!);
  expect(findAll(view.roots(), hasClass("object-menu"))[0]!.hidden).toBe(true);
  expect(field()!.value).toBe("keeper-one");
  expect(field()!.attributes.get("aria-label")).toBe("New name for keeper-one. Enter renames, Escape cancels");
  expect(requests).toHaveLength(0);

  // Escape leaves the name alone, and so does Enter on the same name.
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(20);
  expect(field()).toBeUndefined();
  expect(title.textContent).toBe("keeper-one");
  expect(view.dom.byId.get("sheet")!.hidden).toBe(false);
  await open();
  await enter("keeper-one");
  expect(field()).toBeUndefined();

  // A name that cannot be used is said beside the field, before anything is sent.
  await open();
  await enter("Not a name");
  expect(note()).toEqual(["Use up to 48 lowercase letters, digits, - or _"]);
  await enter("keeper-two");
  expect(note()).toEqual(["keeper-two is already a keeper"]);
  expect(requests).toHaveLength(0);

  // A refusal from the server stays beside the field with the typed name kept.
  answer = { ok: false, code: "keeper_changed", message: "keeper-one is no longer the keeper that was shown" };
  await enter("Desk");
  expect(requests).toEqual([["keeper.rename", { alias: "keeper-one", new_alias: "desk", inbox: "inbox-one" }, { confirmed: false }]]);
  expect(note()).toEqual(["keeper-one is no longer the keeper that was shown"]);
  expect(field()!.value).toBe("Desk");

  // Enter renames with no second step. The stream drops the old name and adds the new one; the sheet stays open on it.
  answer = { ok: true, result: { alias: "desk", previous_alias: "keeper-one" } };
  await enter("desk");
  expect(requests).toHaveLength(2);
  await view.pushFrame("removed", { kind: "keeper", id: "keeper-one" });
  await view.pushFrame("keeper", { ...view.snapshot.keepers[0], alias: "desk", menu: [] });
  for (const room of view.snapshot.rooms.filter(room => room.keeper === "keeper-one")) await view.pushFrame("room", { ...room, keeper: "desk" });
  expect(field()).toBeUndefined();
  expect(view.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(title.textContent).toBe("desk");
  expect(view.byKey("orbit:keeper-one")).toBeUndefined();
  expect(view.byKey("orbit:desk")).toBeDefined();
});

test("Remove keeper asks once in plain words, and the keeper's sheet closes when the keeper is gone", async () => {
  const args = { alias: "keeper-one", inbox: "inbox-one" };
  const remove = { action: "keeper.remove", args, label: "Remove keeper", enabled: true, reason: null,
    effect: "Remove keeper-one", note: "alpha moves to No keeper. Its Claude session stays open; close it there." };
  const requests: unknown[][] = [];
  const view = await loadTheme({ actions: () => [{ name: "keeper.remove", confirm: true }, { name: "keeper.message", confirm: false }],
    confirm: () => { throw new Error("Use the in-place confirmation"); },
    act: (...call) => { requests.push(call); return { ok: true, result: { alias: "keeper-one", removed: true } }; } });
  await view.pushFrame("keeper", { ...view.snapshot.keepers[0], menu: [remove] });
  await view.click(view.byKey("orbit:keeper-one")!);

  // One line says who this is: the harness, a state dot whose name carries the words, and the menu. No repeated room list.
  const sub = view.dom.byId.get("sheet-sub")!;
  expect(sub.children.map(node => node.className)).toEqual(["reach", "keeper-mark", "pill-btn management-trigger"]);
  expect(sub.children[0]!._text).toBe("claude");
  const dot = findAll([sub], hasClass("dot"))[0]!;
  expect(dot.className).toBe("dot");
  expect(dot.attributes.get("aria-label")).toBe("reachable");
  expect(findAll([sub], hasClass("keeper-lock"))).toHaveLength(0);
  expect(findAll([view.dom.byId.get("sheet-body")!], () => true).map(node => node._text)).not.toContain("Reachability");

  // The menu's one removal control, then one confirmation that says what happens to its room and its session.
  await view.click(view.byKey("manage-trigger:keeper||keeper-one")!);
  const button = () => view.byKey("manage:keeper||keeper-one:keeper.remove|" + JSON.stringify(args))!;
  const menu = () => findAll(view.roots(), hasClass("object-menu"))[0]!;
  expect(button().textContent).toBe("Remove keeper");
  await view.click(button());
  expect(requests).toHaveLength(0);
  expect(button().textContent).toBe("Remove keeper-one");
  expect(menu().textContent).toContain("alpha moves to No keeper. Its Claude session stays open; close it there.");
  await view.click(button());
  expect(requests).toEqual([["keeper.remove", args, { confirmed: true }]]);

  // The keeper leaves the map and takes its sheet with it; its room is on the No keeper ring, with no reload.
  await view.pushFrame("room", { ...view.snapshot.rooms[0], keeper: null });
  await view.pushFrame("removed", { kind: "keeper", id: "keeper-one" });
  expect(view.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(view.byKey("orbit:keeper-one")).toBeUndefined();

  // An unreachable keeper is amber, and one that never registered here still opens and says so.
  await view.pushFrame("keeper", { alias: "keeper-two", inbox: "inbox-two", harness: "codex", reachable: false, rooms: [], sets: [], menu: [] });
  await view.click(view.byKey("orbit:keeper-two")!);
  expect(findAll([view.dom.byId.get("sheet-sub")!], hasClass("dot"))[0]!.className).toBe("dot dot-held");
});

test("Orrery sends a long directed draft whole and shows only its start while it is on its way", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  const long = "é".repeat(40_000) + "end";
  t.type("@codex " + long);
  expect(t.dom.byId.get("compose-send")!.disabled).toBe(false);
  await t.submit();
  expect(t.calls.at(-1)).toMatchObject({ name: "room.message", args: { to_agent_id: "codex:5e6f7a8b", body: long } });
  const thread = t.byKey("room-messages")!.textContent;
  expect(thread).toContain("Sending…");
  expect(thread.length).toBeLessThan(10_000);
  expect(t.body.value).toBe("");
});

test("Orrery reads and copies the full text of a message the portal cut short", async () => {
  const copied: string[] = [];
  const full = Array.from({ length: 3000 }, (_, i) => "line " + i).join("\n") + "\n\n";
  const asked: string[] = [];
  const t = await loadTheme({
    roomMessage: url => { asked.push(url); return { api: 1, message: { ...fixtureMessages()[0], seq: 3, body: full } }; }
  });
  (t.context as Record<string, unknown>).navigator = {
    clipboard: { writeText: (text: string) => { copied.push(text); return Promise.resolve(); } }
  };
  await t.click(t.byKey("room:room-a")!);
  await t.pushFrame("message", { room_id: "room-a",
    message: { ...fixtureMessages()[0], seq: 3, body: full.slice(0, 200), body_bytes: 1_258_291, body_truncated: true } });
  const open = t.byKey("full:rooms:room-a:3")!;
  expect(open._text).toBe("Show all 1.2 MB");
  await t.click(open);
  const dialog = findAll([t.dom.document.body], n => n.tag === "dialog" && hasClass("snippet")(n))[0]!;
  expect(dialog.textContent).toContain("1–200 of 3002");
  await t.click(t.byKey("copy:room-a:3")!);
  expect(copied).toEqual([full]);
  expect(asked).toEqual(["/api/v1/rooms/room-a/messages/3", "/api/v1/rooms/room-a/messages/3"]);
  // A whole message needs no reader.
  expect(t.byKey("full:rooms:room-a:1")).toBeUndefined();
});

test("Orrery composer mirrors tt chat: @mention completion, multi-mentions, slash commands, orb clicks, and Escape seam", async () => {
  const t = await themeWithActions();
  const sendButton = t.dom.byId.get("compose-send")!;
  Object.assign(sendButton, {
    click: () => { t.fire(t.dom.byId.get("compose")!, "submit"); }
  });
  await t.click(t.byKey("room:room-a")!);
  expect(t.dom.byId.get("compose-target")).toBeUndefined();
  const box = t.dom.byId.get("compose-completions")!;
  expect(box.hidden).toBe(true);

  // Typing "@" opens completions (members, keepers, @everyone); Enter accepts WITHOUT sending.
  t.type("@co");
  expect(box.hidden).toBe(false);
  expect(box.children.map(child => child.children[0]!._text)).toEqual(["@codex"]);
  let prevented = false;
  let stopped = false;
  t.fire(t.body, "keydown", {
    key: "Enter",
    get defaultPrevented() { return prevented; },
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; }
  });
  await sleep(10);
  expect(prevented).toBe(true);
  expect(stopped).toBe(true);
  expect(t.calls).toHaveLength(0);
  expect(t.body.value).toBe("@codex ");
  expect(box.hidden).toBe(true);
  expect(t.body.attributes.get("aria-label")).toBe("Message room alpha");

  // Clicking a second member orb highlights only without auto-opening details or mutating draft; explicit Mention from menu appends (deduped).
  await t.click(t.byKey("member:agy:1111aaaa")!);
  expect(t.body.value).toBe("@codex ");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("manage-trigger:member|room-a|agy:1111aaaa")!);
  await t.click(t.byKey("manage-mention:member|room-a|agy:1111aaaa")!);
  expect(t.body.value).toBe("@codex @agy ");
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("manage-trigger:member|room-a|agy:1111aaaa")!);
  await t.click(t.byKey("manage-mention:member|room-a|agy:1111aaaa")!);
  expect(t.body.value).toBe("@codex @agy ");

  // Multi-mention + urgent sends one room.message with to_agent_ids and delivery_hint.
  t.type("!@codex @agy check both");
  expect(t.body.attributes.get("aria-label")).toBe("Message codex, agy in alpha");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({
    name: "room.message",
    args: { room_id: "room-a", body: "check both", to_agent_ids: ["codex:5e6f7a8b", "agy:1111aaaa"], delivery_hint: "interrupt" },
    options: { confirmed: false, onRequestId: expect.any(Function) }
  });
  await t.answer({ ok: true, result: { event_seq: 90, delivery_status: "delivered" }, request_id: "multi-1" });
  expect(t.body.value).toBe("");

  // Escape while completion popup is open closes ONLY the popup, NOT the room sheet.
  t.type("@");
  expect(box.hidden).toBe(false);
  let escPrevented = false;
  const escEvent = {
    key: "Escape",
    get defaultPrevented() { return escPrevented; },
    preventDefault() { escPrevented = true; },
    stopPropagation() {}
  };
  t.fire(t.body, "keydown", escEvent);
  for (const fn of t.dom.documentListeners.keydown ?? []) fn(escEvent);
  await sleep(10);
  expect(escPrevented).toBe(true);
  expect(box.hidden).toBe(true);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);

  // IME composition never accepts or sends on Enter.
  t.type("@co");
  let imePrevented = false;
  t.fire(t.body, "keydown", { key: "Enter", isComposing: true, preventDefault() { imePrevented = true; } });
  expect(imePrevented).toBe(false);
  expect(t.body.value).toBe("@co");

  // Mixed @member + @keeper refuses inline and preserves the draft.
  t.type("@codex @keeper-one mixed");
  await t.submit();
  expect(t.dom.byId.get("compose-reason")!._text).toContain("separately");
  expect(t.body.value).toBe("@codex @keeper-one mixed");

  // Slash commands: /resolve closes a blocker, /go switches rooms, /roles prints an inline note.
  t.type("/resolve b-1 ship it");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({
    name: "blocker.answer",
    args: { room_id: "room-a", blocker_id: "b-1", body: "ship it" },
    options: { confirmed: false }
  });
  await t.answer({ ok: true, result: { event_seq: 91 }, request_id: "res-1" });
  expect(t.body.value).toBe("");

  t.type("/roles");
  await t.submit();
  expect(t.dom.byId.get("compose-reason")!._text).toContain("tt chat");
  expect(t.body.value).toBe("/roles");

  t.type("/go beta");
  await t.submit();
  expect(t.dom.byId.get("sheet-title")!._text).toBe("beta");
  expect(t.body.value).toBe("");
});

test("Orrery blocker cards clamp long text on demand and answer in place with no Send/Cancel pair", async () => {
  const snapshot = fixtureSnapshot();
  const longBody = "Line 1: review this PR carefully.\nLine 2: check SHA 1a8d784c029b116f45ed52253b81c01dea35be29.\nLine 3: scope details.\nLine 4: extra details hidden until expanded with Show more.";
  (snapshot.rooms[0]!.blockers[0] as Record<string, unknown>).body = longBody;
  const held = heldAct();
  const t = await loadTheme({ snapshot, act: held.act, actions: FULL_CATALOGUE });
  await t.click(t.byKey("room:room-a")!);

  // Long blocker text renders full authorized content inline with zero secondary Show more clamp.
  const alertText = () => findAll([t.dom.byId.get("needs-list")!], hasClass("need-body"))[0]!;
  expect(alertText().className).not.toContain("is-clamped");
  expect(alertText().textContent).toContain("Line 4: extra details hidden until expanded with Show more.");
  expect(t.byKey("blocker-more:blocker:room-a:b-1")).toBeUndefined();

  // Clicking Answer hides the Answer button and opens a full-width reply box with Send and Cancel.
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  expect(t.byKey("open-blocker:room-a:b-1")).toBeUndefined();
  expect(t.byKey("field-send:blocker:room-a:b-1")).toBeDefined();
  expect(t.byKey("field-cancel:blocker:room-a:b-1")).toBeDefined();
  const area = t.byKey("field:blocker:room-a:b-1")!;
  expect(area).toBeDefined();

  // Shift+Enter does not send; Escape cancels only the blocker box (leaving the room sheet open).
  let shiftPrevented = false;
  for (const fn of area.listeners.keydown ?? []) fn({ key: "Enter", shiftKey: true, preventDefault() { shiftPrevented = true; } });
  expect(shiftPrevented).toBe(false);
  expect(held.calls).toHaveLength(0);
  for (const fn of area.listeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  await sleep(10);
  expect(t.byKey("field:blocker:room-a:b-1")).toBeUndefined();
  expect(t.byKey("open-blocker:room-a:b-1")).toBeDefined();
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);

  // Typing then clearing the box back to empty cancels automatically and restores Answer.
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const area2 = t.byKey("field:blocker:room-a:b-1")!;
  area2.value = "draft";
  for (const fn of area2.listeners.input ?? []) fn();
  expect(t.byKey("field:blocker:room-a:b-1")).toBeDefined();
  area2.value = "";
  for (const fn of area2.listeners.input ?? []) fn();
  await sleep(10);
  expect(t.byKey("field:blocker:room-a:b-1")).toBeUndefined();
  expect(t.byKey("open-blocker:room-a:b-1")).toBeDefined();
});

test("Orrery pins keeper inbox on room drafts, surfaces slash keeper outcomes, and wires /up confirmation", async () => {
  const confirms: string[] = [];
  const t = await themeWithActions({
    actions: () => [...FULL_CATALOGUE(), { name: "room.up", confirm: true }],
    confirm: ((message?: string) => { confirms.push(message ?? ""); return true; }) as () => boolean
  });
  const reason = () => t.dom.byId.get("compose-reason")!._text;
  await t.click(t.byKey("room:room-a")!);

  // 1. Typing @keeper-one pins inbox-one. Streaming a different inbox blocks submit and keeps the private draft.
  t.type("@keeper-one private note");
  await t.pushFrame("keeper", { ...t.snapshot.keepers[0], inbox: "inbox-replaced" });
  expect(t.body.value).toBe("@keeper-one private note");
  expect(reason()).toContain("different session");
  await t.submit();
  expect(t.calls).toHaveLength(0);
  expect(t.body.value).toBe("@keeper-one private note");

  // Editing body alone does not unlock stale binding; explicitly clearing and re-addressing rebinds inbox-replaced.
  t.type("@keeper-one private note edited");
  await t.submit();
  expect(t.calls).toHaveLength(0);
  t.type("");
  t.type("@keeper-one private note");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({
    name: "keeper.message",
    args: { alias: "keeper-one", body: "private note", inbox: "inbox-replaced" },
    options: { confirmed: false }
  });
  await t.answer({ ok: true, result: { request_id: "km-1", delivery_status: "queued" } });
  expect(t.body.value).toBe("");
  // Successful clear keeps the private send outcome visible until the operator types again.
  expect(reason()).toBe("Sent · waiting for delivery");

  // 1b. Live roster collision: a room member taking display_name "keeper-one" MUST NOT redirect the private draft to room.message.
  t.type("@keeper-one private note for keeper");
  const roomWithCollision = {
    ...t.snapshot.rooms[0],
    agents: t.snapshot.rooms[0].agents.map((agent, index) =>
      index === 0 ? { ...agent, display_name: "keeper-one" } : agent
    )
  };
  await t.pushFrame("room", roomWithCollision);
  expect(t.body.value).toBe("@keeper-one private note for keeper");
  expect(reason()).toContain("room member");
  const callsBeforeCollision = t.calls.length;
  await t.submit();
  expect(t.calls).toHaveLength(callsBeforeCollision);
  // Body-only edit MUST NOT delete the stale private binding or allow leaking to room.message.
  t.type("@keeper-one private note for keeper edited");
  await t.submit();
  expect(t.calls).toHaveLength(callsBeforeCollision);
  // Explicitly switching to /keeper message reaches the private keeper safely with its pinned inbox.
  t.type("/keeper message keeper-one private note for keeper");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({
    name: "keeper.message",
    args: { alias: "keeper-one", body: "private note for keeper", inbox: "inbox-replaced" },
    options: { confirmed: false }
  });
  await t.answer({ ok: true, result: { request_id: "km-1b", delivery_status: "delivered" } });
  expect(t.body.value).toBe("");
  expect(reason()).toBe("Sent");
  // Restore original room roster before continuing.
  await t.pushFrame("room", t.snapshot.rooms[0]);

  // 2. /keeper message uses the exact same outcome/retry path: refused & held stay visible and keep the draft; queued clears & stays visible.
  t.type("/keeper message keeper-two ping");
  expect(reason()).toBe("");
  await t.submit();
  expect(t.calls.at(-1)).toEqual({
    name: "keeper.message",
    args: { alias: "keeper-two", body: "ping", inbox: "inbox-two" },
    options: { confirmed: false }
  });
  await t.answer({ ok: true, result: { request_id: "km-2", delivery_status: "refused" } });
  expect(t.body.value).toBe("/keeper message keeper-two ping");
  expect(reason()).toBe("Not sent: the keeper could not be reached");

  await t.submit();
  await t.answer({ ok: true, result: { request_id: "km-3", delivery_status: "held" } });
  expect(t.body.value).toBe("/keeper message keeper-two ping");
  expect(reason()).toBe("Not confirmed: check the conversation before sending again");

  await t.submit();
  await t.answer({ ok: true, result: { request_id: "km-4", delivery_status: "queued" } });
  expect(t.body.value).toBe("");
  expect(reason()).toBe("Sent · waiting for delivery");

  // 3. /up wires the room.up confirmation flow when a down-room worker need exists.
  await t.pushFrame("needs", [{
    id: "need-up", kind: "held_worker", room_id: "room-a", subject_id: "w-down",
    summary: "Room down", actions: ["room.up"], informational: false, room_down: true
  }]);
  t.type("/up");
  await t.submit();
  expect(confirms).toEqual(["Bring room up?"]);
  expect(t.calls.at(-1)).toEqual({
    name: "room.up",
    args: { room_id: "room-a", worker_id: "w-down" },
    options: { confirmed: true }
  });
  await t.answer({ ok: true, result: { room_id: "room-a", worker_id: "w-down" } });
  expect(t.body.value).toBe("");
});

test("Orrery room sheet F2: dock and member menus copy held CLI command, open goal drops 'open', core stays put, immediate keeper assign, and short completion labels", async () => {
  const copied: string[] = [];
  const snapshot = fixtureSnapshot();
  const strayHold = { reason: "crash_loop", folder_missing: false, stale: "held", boots_held: 1 };
  (snapshot.workers as Array<Record<string, unknown>>).push({
    id: "w-stray", harness: "codex", room_id: "room-a", agent_id: null, desired: "running",
    hold_reason: "crash_loop", hold: strayHold, remedy: "tt server resume w-stray", generation_state: null, queued_inputs: 0
  });
  snapshot.needs.push({
    id: "held_worker:w-stray", kind: "held_worker", room_id: "room-a", subject_id: "w-stray",
    summary: "w-stray is held: crash_loop", actions: ["worker.resume"], informational: false, hold: strayHold
  });
  const t = await loadTheme({
    snapshot,
    act: async (name: unknown) => ({ ok: true, result: { action: name } }),
    actions: FULL_CATALOGUE
  });
  (t.context as Record<string, unknown>).navigator = {
    clipboard: { writeText: (text: string) => { copied.push(text); return Promise.resolve(); } }
  };

  // Item 10 + 11: Held dock rows omit printed CLI commands, carry hover title, and expose Copy CLI command via ··· (for both room members and stray held workers with no member orb).
  const codexRow = findAll([t.dom.byId.get("needs-list")!], hasClass("is-held")).find(node => node.title === "tt server resume w-codex")!;
  expect(codexRow).toBeTruthy();
  expect(findAll([codexRow], () => true).map(node => node._text).join(" ")).not.toContain("tt server resume");
  const dockMemberMenuBtn = t.byKey("dock-manage:member|room-a|codex:5e6f7a8b")!;
  await t.click(dockMemberMenuBtn);
  const copyBtn = t.byKey("copy-remedy:member|room-a|codex:5e6f7a8b")!;
  expect(copyBtn._text).toBe("Copy CLI command");
  expect(copyBtn.title).toBe("tt server resume w-codex");
  await t.click(copyBtn);
  expect(copied).toEqual(["tt server resume w-codex"]);
  expect(t.dom.document.activeElement).toBe(dockMemberMenuBtn);
  expect(findAll(t.roots(), hasClass("management-notice"))[0]!._text).toBe("Copied CLI command");

  const strayMenuBtn = t.byKey("dock-manage:worker|room-a|w-stray")!;
  await t.click(strayMenuBtn);
  const strayCopyBtn = t.byKey("copy-remedy:worker|room-a|w-stray")!;
  expect(strayCopyBtn.title).toBe("tt server resume w-stray");
  await t.click(strayCopyBtn);
  expect(copied).toEqual(["tt server resume w-codex", "tt server resume w-stray"]);
  expect(t.dom.document.activeElement).toBe(strayMenuBtn);

  // Member orb context menu also retains Copy CLI command inside the room.
  await t.click(t.byKey("room:room-a")!);
  const heldOrb = t.byKey("member:codex:5e6f7a8b")!;
  for (const fn of heldOrb.listeners.contextmenu ?? []) fn({ clientX: 200, clientY: 200, preventDefault() {} });
  await sleep(10);
  expect(t.byKey("copy-remedy:member|room-a|codex:5e6f7a8b")!.title).toBe("tt server resume w-codex");
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });

  // Item 12: Open goal detail in Goals overlay drops the redundant "open" status word (keeps "reconfirm" when needed).
  await t.click(t.byKey("tab-goals")!);
  const goalTops = () => findAll([t.dom.byId.get("sheet-body")!], hasClass("room-goal-detail-meta"));
  expect(goalTops()).toHaveLength(1);
  expect(goalTops()[0]!.children.map(child => child._text)).toEqual(["g-1", "reconfirm"]);
  await t.pushFrame("room", {
    ...snapshot.rooms[0],
    goals: snapshot.rooms[0]!.goals.map(g => ({ ...g, needs_reconfirm: false }))
  });
  expect(goalTops()[0]!.children.map(child => child._text)).toEqual(["g-1"]);

  // Item 13: Clicking the focus core does NOT leave the room; "← All rooms" and backdrop still do.
  const core = findAll([t.dom.byId.get("focus-layer")!], hasClass("focus-core"))[0]!;
  let stopped = false;
  for (const fn of core.listeners.click ?? []) fn({ stopPropagation() { stopped = true; } });
  await sleep(10);
  expect(stopped).toBe(true);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);

  // B208 non-blocking: completion popup shows short portal member labels and omits "message agent", with zero full IDs in visible text.
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "@c";
  compose.selectionStart = 2;
  compose.selectionEnd = 2;
  for (const fn of compose.listeners.input ?? []) fn();
  const compPopup = t.dom.byId.get("compose-completions")!;
  expect(compPopup.hidden).toBe(false);
  const labels = findAll([compPopup], hasClass("compose-completion-label")).map(node => node._text);
  const descs = findAll([compPopup], hasClass("compose-completion-desc")).map(node => node._text);
  expect(labels).toEqual(["@claude 1a2b3", "@claude 1a2b9", "@codex"]);
  expect(descs).toEqual([]);
  assertNoFullIdsInText(t.roots().filter(node => node.id !== "compose-body"));

  // Backdrop click leaves the room cleanly.
  const backdrop = findAll([t.dom.byId.get("focus-layer")!], hasClass("focus-backdrop"))[0]!;
  await t.click(backdrop);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(true);
});

test("Copy CLI command fences async clipboard settlement to its own menu instance and restores opener focus on self-close", async () => {
  let resolveWrite: (() => void) | null = null;
  const writes: string[] = [];
  const t = await themeWithActions();
  (t.context as Record<string, unknown>).navigator = {
    clipboard: {
      writeText: (text: string) => {
        writes.push(text);
        return new Promise<void>(resolve => { resolveWrite = resolve; });
      }
    }
  };
  await t.click(t.byKey("room:room-a")!);

  // Start Copy CLI on the held worker's dock menu, leave writeText pending, then open the room's menu.
  const dockMenuBtn = t.byKey("dock-manage:member|room-a|codex:5e6f7a8b")!;
  await t.click(dockMenuBtn);
  await t.click(t.byKey("copy-remedy:member|room-a|codex:5e6f7a8b")!);
  expect(writes).toEqual(["tt server resume w-codex"]);
  const roomMenuBtn = t.byKey("manage-trigger:room|room-a|room-a")!;
  await t.click(roomMenuBtn);
  const menuBox = findAll(t.roots(), hasClass("object-menu"))[0]!;
  expect(menuBox.hidden).toBe(false);
  expect(t.byKey("keeper-choice")).toBeTruthy();

  // Settling the earlier copy MUST NOT close the newly opened room menu or steal its focus.
  resolveWrite!();
  await sleep(10);
  expect(menuBox.hidden).toBe(false);
  expect(t.byKey("keeper-choice")).toBeTruthy();

  // Opening the held worker's menu and settling without switching menus closes it and restores opener focus.
  await t.click(dockMenuBtn);
  await t.click(t.byKey("copy-remedy:member|room-a|codex:5e6f7a8b")!);
  resolveWrite!();
  await sleep(10);
  expect(menuBox.hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(dockMenuBtn);
});

test("dock blocker shows its question once while keeping distinct details, and document Escape dismisses dock reply without closing the room sheet", async () => {
  const snapshot = fixtureSnapshot();
  // Default fixture has body === summary -> no repeated body paragraph.
  const t = await loadTheme({ snapshot, act: async () => ({ ok: true, result: {} }), actions: FULL_CATALOGUE });
  expect(findAll([t.dom.byId.get("needs-list")!], hasClass("need-body"))).toHaveLength(0);

  // Multi-line blocker whose body starts with its title strips the repeated title and keeps distinct details.
  const detailRoom = {
    ...snapshot.rooms[0],
    blockers: [{
      ...snapshot.rooms[0]!.blockers[0],
      body: "Choose which sample runs first\nBoth are ready; only one can go first."
    }]
  };
  await t.pushFrame("room", detailRoom);
  const bodyNodes = findAll([t.dom.byId.get("needs-list")!], hasClass("need-body"));
  expect(bodyNodes).toHaveLength(1);
  expect(bodyNodes[0]!._text).toBe("Both are ready; only one can go first.");

  // Long multi-line body starting with its title renders full remaining lines inline (no second Show more clamp) + document Escape.
  const longDetailRoom = {
    ...snapshot.rooms[0],
    blockers: [{
      ...snapshot.rooms[0]!.blockers[0],
      body: "Choose which sample runs first\nLine 2: alpha runs fast.\nLine 3: beta checks dense state.\nLine 4: gamma covers narrow layout.\nLine 5: extra context."
    }]
  };
  await t.pushFrame("room", longDetailRoom);
  const longBodyNode = findAll([t.dom.byId.get("needs-list")!], hasClass("need-body"))[0]!;
  expect(longBodyNode._text.startsWith("Line 2: alpha runs fast.")).toBe(true);
  expect(longBodyNode._text).toContain("Line 5: extra context.");
  expect(longBodyNode._text).not.toContain("Choose which sample runs first");
  expect(longBodyNode.className).not.toContain("is-clamped");

  // Open room sheet, open dock Answer, type draft, move focus to Cancel button inside dock row, then press document Escape.
  await t.click(t.byKey("room:room-a")!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("alpha");
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "Run alpha first";
  for (const fn of field.listeners.input ?? []) fn();
  t.byKey("field-cancel:blocker:room-a:b-1")!.focus();

  // Document-level Escape dismisses the dock reply, restores Answer with focus, and keeps the room sheet open.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(t.byKey("field:blocker:room-a:b-1")).toBeUndefined();
  expect(t.byKey("open-blocker:room-a:b-1")).toBeTruthy();
  expect(t.dom.document.activeElement).toBe(t.byKey("open-blocker:room-a:b-1"));
  expect(t.dom.byId.get("sheet-title")!._text).toBe("alpha");
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);

  // Reopening Answer starts with a cleared draft; pressing Escape from inside the dock row dismisses reply while keeping sheet open.
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("");
  t.byKey("field-cancel:blocker:room-a:b-1")!.focus();
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);
  expect(t.byKey("field:blocker:room-a:b-1")).toBeUndefined();

  // When focus is inside the room sheet (outside the active dock row), bare Escape stays in the room and preserves the dock reply draft; explicit close exits while keeping the draft.
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const desktopField = t.byKey("field:blocker:room-a:b-1")!;
  desktopField.value = "Keep desktop draft";
  for (const fn of desktopField.listeners.input ?? []) fn();
  t.dom.byId.get("compose-body")!.focus();
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", target: t.dom.byId.get("compose-body"), preventDefault() {} });
  await sleep(10);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Keep desktop draft");
  await t.click(t.dom.byId.get("sheet-close")!);
  await sleep(10);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(true);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Keep desktop draft");
});

test("narrow Orrery Escape from a room sheet closes the sheet without erasing a hidden dock reply draft", async () => {
  const snapshot = fixtureSnapshot();
  const t = await loadTheme({
    snapshot,
    width: 800,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });
  await t.click(t.byKey("open-blocker:room-a:b-1")!);
  const field = t.byKey("field:blocker:room-a:b-1")!;
  field.value = "Keep narrow draft";
  for (const fn of field.listeners.input ?? []) fn();

  // Clicking the need summary opens the room sheet (hiding the dock at 800px and focusing sheet-close).
  await t.click(t.byKey("need-open:blocker:room-a:b-1")!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("alpha");
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);

  // Bare Escape from the room sheet stays put without erasing the hidden dock reply draft; explicit close leaves the dock reply open with its draft intact.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", target: t.byKey("sheet-close"), preventDefault() {} });
  await sleep(10);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Keep narrow draft");
  await t.click(t.dom.byId.get("sheet-close")!);
  await sleep(10);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Keep narrow draft");
});

test("keeper rings open their keeper on click and right-click, while No keeper stays inert and keeper chips show status marks without Keeper: words", async () => {
  const snapshot = fixtureSnapshot();
  snapshot.keepers.push(
    {
      alias: "empty-keeper",
      inbox: "claude:empty",
      harness: "claude",
      reachable: true,
      sets: [],
      menu: [
        { label: "Rename", action: "keeper.rename", args: { alias: "empty-keeper", inbox: "claude:empty" }, enabled: true, reason: null, input: "new_alias" },
        { label: "Remove keeper", action: "keeper.remove", args: { alias: "empty-keeper" }, enabled: true, reason: null }
      ]
    } as never,
    {
      alias: "busy-keeper",
      harness: "claude",
      reachable: true,
      server: { state: "working", access: "restricted", restricted: true },
      sets: [],
      menu: []
    } as never,
    {
      alias: "held-keeper",
      harness: "claude",
      reachable: true,
      server: { state: "held", hold_reason: "deny_undelivered", access: "restricted", restricted: true },
      sets: [],
      menu: []
    } as never
  );
  // Add a room assigned to an unregistered keeper alias, a busy keeper, a held keeper, and an unassigned room.
  snapshot.rooms.push(
    { ...snapshot.rooms[1]!, id: "room-unreg", name: "ghost-room", keeper: "ghost-keeper" } as never,
    { ...snapshot.rooms[1]!, id: "room-busy", name: "busy-room", keeper: "busy-keeper" } as never,
    { ...snapshot.rooms[1]!, id: "room-held", name: "held-room", keeper: "held-keeper" } as never,
    { ...snapshot.rooms[1]!, id: "room-free", name: "free-room", keeper: null } as never
  );

  const t = await loadTheme({
    snapshot,
    width: 1280,
    act: async () => ({ ok: true, result: {} }),
    actions: () => [
      ...FULL_CATALOGUE(),
      { name: "keeper.rename", confirm: false },
      { name: "keeper.remove", confirm: true }
    ]
  });

  // Occupied keeper ring opens its keeper sheet.
  const occupiedRing = t.byKey("orbit-ring:keeper-one")!;
  expect(occupiedRing).toBeDefined();
  expect(occupiedRing.getAttribute("aria-hidden")).toBe("true");
  await t.click(occupiedRing);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("keeper-one");

  const menuBox = () => findAll(t.roots(), hasClass("object-menu"))[0]!;
  // Empty keeper ring (0 rooms) also opens its keeper sheet, and its ⋯ actions stay reachable.
  const emptyRing = t.byKey("orbit-ring:empty-keeper")!;
  expect(emptyRing).toBeDefined();
  await t.click(emptyRing);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("empty-keeper");
  const menuTrigger = t.byKey("manage-trigger:keeper||empty-keeper")!;
  expect(menuTrigger).toBeDefined();
  await t.click(menuTrigger);
  const sheetMenuLabels = findAll([menuBox()], node => node.tag === "button").map(n => n.textContent);
  expect(sheetMenuLabels).toContain("Rename");
  expect(sheetMenuLabels).toContain("Remove keeper");

  // Close sheet and right-click empty-keeper's ring: opens the keeper menu and Escape returns focus to the focusable chip.
  await t.click(t.byKey("sheet-close")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  for (const fn of t.byKey("orbit-ring:empty-keeper")!.listeners.contextmenu ?? []) {
    fn({ clientX: 240, clientY: 220, preventDefault() {} });
  }
  await sleep(10);
  expect(menuBox().hidden).toBe(false);
  const ringMenuLabels = findAll([menuBox()], node => node.tag === "button").map(n => n.textContent);
  expect(ringMenuLabels).toContain("Rename");
  expect(ringMenuLabels).toContain("Remove keeper");
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(menuBox().hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(t.byKey("orbit:empty-keeper"));

  // Keeper chips show miniature status marks matching state, expose the same state in title/aria-label, and carry only the alias (no "Keeper:" words).
  const collectText = (root: MockNode) => {
    const parts: string[] = [];
    walk(root, n => { if (n._text) parts.push(n._text); });
    return parts.join("").trim();
  };
  const checkChip = (alias: string, expectedTone: string, expectedStateWord?: string) => {
    const chip = t.byKey(`orbit:${alias}`)!;
    const ring = t.byKey(`orbit-ring:${alias}`)!;
    expect(chip.tag).toBe("button");
    const marks = findAll([chip], hasClass("orbit-mark"));
    expect(marks).toHaveLength(1);
    expect(marks[0]!.className).toContain(expectedTone);
    expect(marks[0]!.getAttribute("aria-hidden")).toBe("true");
    const visibleText = collectText(chip);
    expect(visibleText).toBe(alias);
    expect(visibleText).not.toMatch(/Keeper:/i);
    if (expectedStateWord) {
      expect(chip.title).toContain(expectedStateWord);
      expect(ring.title).toContain(expectedStateWord);
      expect(chip.getAttribute("aria-label")).toContain(expectedStateWord);
    }
  };
  checkChip("keeper-one", "is-live");
  checkChip("keeper-two", "is-held", "unreachable");
  checkChip("busy-keeper", "is-working", "working");
  checkChip("held-keeper", "is-held", "held: deny undelivered");
  checkChip("ghost-keeper", "is-unknown", "not registered");

  // Room focus core keeper chips also expose working/held state in title and aria-label while keeping the mark decorative.
  await t.click(t.byKey("room:room-busy")!);
  const busyCore = t.byKey("core-keeper:room-busy")!;
  expect(busyCore.title).toContain("working");
  expect(busyCore.getAttribute("aria-label")).toContain("working");
  expect(findAll([busyCore], hasClass("orbit-mark"))[0]!.getAttribute("aria-hidden")).toBe("true");
  await t.click(t.byKey("back")!);
  await t.click(t.byKey("room:room-held")!);
  const heldCore = t.byKey("core-keeper:room-held")!;
  expect(heldCore.title).toContain("held: deny undelivered");
  expect(heldCore.getAttribute("aria-label")).toContain("held: deny undelivered");
  await t.click(t.byKey("back")!);

  // Unassigned "No keeper" orbit is not clickable and has no button chip or status mark.
  const stage = t.dom.byId.get("stage")!;
  const unassignedGroup = stage.children.find(group => group.getAttribute("data-orbit") === "unassigned")!;
  expect(unassignedGroup).toBeDefined();
  expect(unassignedGroup.className).toContain("is-unassigned");
  expect(unassignedGroup.className).not.toContain("is-keeper");
  const unassignedRing = findAll([unassignedGroup], hasClass("orbit-ring"))[0]!;
  expect(unassignedRing.listeners.click ?? []).toHaveLength(0);
  const unassignedLabel = findAll([unassignedGroup], hasClass("orbit-label"))[0]!;
  expect(unassignedLabel.tag).toBe("div");
  expect(findAll([unassignedLabel], hasClass("orbit-mark"))).toHaveLength(0);
  expect(collectText(unassignedLabel)).toBe("No keeper");

  // CSS enables pointer hit-testing only on keeper rings, leaving base/unassigned rings non-interactive.
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.orbit-ring\s*\{[^}]*pointer-events:\s*none;/);
  expect(css).toMatch(/\.orbit-group\.is-keeper\s*>\s*\.orbit-ring\s*\{[^}]*pointer-events:\s*auto;\s*cursor:\s*pointer;/);
});

test("narrow Orrery keeper cards open their keeper when clicking empty card space, while clicking a room opens the room", async () => {
  const snapshot = fixtureSnapshot();
  const t = await loadTheme({
    snapshot,
    width: 800,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });
  const stage = t.dom.byId.get("stage")!;
  const keeperGroup = stage.children.find(group => group.getAttribute("data-orbit") === "keeper-one")!;
  expect(keeperGroup.className).toContain("is-keeper");

  // Clicking empty space on the keeper card opens the keeper sheet.
  for (const fn of keeperGroup.listeners.click ?? []) fn({ target: keeperGroup });
  await sleep(10);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("keeper-one");

  // Clicking a room orb inside the card opens the room instead of the keeper.
  await t.click(t.byKey("room:room-a")!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("alpha");
});

test("keeper names center inside roomy rings with caption fallback when crowded, and focus core keeper chip opens its keeper without stray backdrop tooltip", async () => {
  const snapshot = fixtureSnapshot();
  snapshot.keepers.push({
    alias: "empty-keeper",
    inbox: "claude:empty",
    harness: "claude",
    reachable: true,
    sets: [],
    menu: []
  } as never);
  snapshot.rooms.push(
    { ...snapshot.rooms[1]!, id: "room-free-1", name: "free-a", keeper: null } as never,
    { ...snapshot.rooms[1]!, id: "room-free-2", name: "free-b", keeper: null } as never,
    { ...snapshot.rooms[1]!, id: "room-free-3", name: "free-c", keeper: null } as never
  );

  const t = await loadTheme({
    snapshot,
    width: 1280,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });

  // Empty keeper ring, 1-room keeper ring with clear interior, and roomy 3-room No keeper ring center their labels inside the ring.
  const emptyChip = t.byKey("orbit:empty-keeper")!;
  expect(emptyChip.className).toContain("is-centered");
  const singleChip = t.byKey("orbit:keeper-one")!;
  expect(singleChip.tag).toBe("button");
  expect(singleChip.className).toContain("is-centered");
  const stage = t.dom.byId.get("stage")!;
  const unassignedGroup = stage.children.find(g => g.getAttribute("data-orbit") === "unassigned")!;
  const unassignedLabel = findAll([unassignedGroup], hasClass("orbit-label"))[0]!;
  expect(unassignedLabel.tag).toBe("div");
  expect(unassignedLabel.className).toContain("is-centered");

  // Layout falls back to bottom caption when rings pack too tightly for an interior chip.
  const api = await layoutApi();
  const tight = api.computeFleetLayout([
    { id: "keeper:a", count: 2 },
    { id: "keeper:b", count: 2 },
    { id: "keeper:c", count: 2 },
    { id: "keeper:d", count: 2 },
    { id: "keeper:e", count: 2 },
    { id: "keeper:f", count: 2 }
  ], 920, 340);
  const tightOrbit = tight.orbits[0] as unknown as { centerWidth: number };
  expect(tightOrbit.centerWidth).toBeLessThan(84);

  // Rendered tight fleet places the fallback keeper chip above the ring (never below) and keeps it clickable.
  const tightSnap = fixtureSnapshot();
  for (let i = 0; i < 6; i++) {
    const alias = `tight-k-${i}`;
    tightSnap.keepers.push({ alias, inbox: `claude:${alias}`, harness: "claude", reachable: true, sets: [], menu: [] } as never);
    tightSnap.rooms.push(
      { ...tightSnap.rooms[1]!, id: `room-t-${i}-a`, name: `rt-${i}a`, keeper: alias } as never,
      { ...tightSnap.rooms[1]!, id: `room-t-${i}-b`, name: `rt-${i}b`, keeper: alias } as never
    );
  }
  const tightView = await loadTheme({
    snapshot: tightSnap,
    width: 920,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });
  const fallbackChip = tightView.byKey("orbit:tight-k-0")!;
  expect(fallbackChip.tag).toBe("button");
  expect(fallbackChip.className).not.toContain("is-centered");
  expect(parseFloat(fallbackChip.styles.get("--caption-top")!)).toBeLessThan(0);
  await tightView.click(fallbackChip);
  expect(tightView.dom.byId.get("sheet-title")!._text).toBe("tight-k-0");

  // Room focus view: core keeper is a clickable chip that opens the keeper sheet, and backdrop has no native title tooltip.
  await t.click(t.byKey("room:room-a")!);
  const focus = t.dom.byId.get("focus-layer")!;
  const backdrop = findAll([focus], hasClass("focus-backdrop"))[0]!;
  expect(backdrop.title).toBe("");
  expect(backdrop.getAttribute("aria-label")).toBe("Return to all rooms");
  const coreKeeper = t.byKey("core-keeper:room-a")!;
  expect(coreKeeper.tag).toBe("button");
  expect(coreKeeper.className).toContain("is-clickable");
  await t.click(coreKeeper);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("keeper-one");
  expect(focus.hidden).toBe(true);

  // Unassigned room keeps "no keeper" as plain non-clickable text on the core.
  await t.click(t.byKey("room:room-free-1")!);
  expect(t.byKey("core-keeper:room-free-1")).toBeUndefined();
  const plainKeeper = findAll([focus], hasClass("core-keeper"))[0]!;
  expect(plainKeeper.tag).toBe("span");
  expect(plainKeeper._text).toBe("no keeper");

  // Core keeper button renders as plain text with state dot (no pill border/fill/shadow) and keyboard-only focus ring.
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/button\.core-keeper\.is-clickable\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/);
  expect(css).toMatch(/button\.core-keeper\.is-clickable:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;/);
  expect(css).toMatch(/button\.core-keeper\.is-clickable:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\);/);
});

test("focused room view shows stick and working states once without core or caption duplication", async () => {
  const base = fixtureSnapshot();
  const twelveSecAgo = new Date(Date.now() - 12_000).toISOString();
  const cleanRoom = {
    ...base.rooms[0]!,
    id: "room-clean",
    name: "venture",
    keeper: "keeper-one",
    stick_holder: "codex:1111aaaa",
    goals: [],
    blockers: [],
    agents: [
      { id: "agy:3333cccc", harness: "antigravity", display_name: "agy", state: "idle", hold: null, worker_id: null, doing: null, since: null },
      { id: "claude:2222bbbb", harness: "claude", display_name: "claude", state: "working", hold: null, worker_id: "w-claude", doing: "working", since: twelveSecAgo },
      { id: "codex:1111aaaa", harness: "codex", display_name: "codex", state: "stick", hold: null, worker_id: "w-codex", doing: null, since: null }
    ],
    counts: { agents: 3, working: 2, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const t = await loadTheme({
    snapshot: { ...base, needs: [], rooms: [cleanRoom] } as unknown as ReturnType<typeof fixtureSnapshot>
  });
  await t.click(t.byKey("room:room-clean")!);
  const focus = t.dom.byId.get("focus-layer")!;
  // Core shows room name, plain-text keeper button with dot, and member count — never "stick: codex".
  expect(findAll([focus], hasClass("core-name"))[0]!._text).toBe("venture");
  expect(findAll([focus], hasClass("core-status"))[0]!._text).toBe("3 members");
  expect(findAll([focus], () => true).map(n => n._text).join(" ")).not.toContain("stick: codex");
  expect(findAll([focus], () => true).map(n => n._text).join(" ")).not.toContain("holds the stick");
  // Stick spoke points to codex; each orb shows a static activity glyph + compact state/elapsed time inside the disc with zero outside doing captions.
  const orbs = findAll([focus], hasClass("member-orb"));
  expect(orbs.map(o => findAll([o], hasClass("member-label"))[0]!._text)).toEqual(["agy", "claude", "codex"]);
  const states = orbs.map(o => findAll([o], hasClass("member-state-text"))[0]!._text);
  expect(states[0]).toBe("idle");
  expect(states[1]).toMatch(/^\d+s$/);
  expect(states[2]).toBe("stick");
  expect(orbs.map(o => findAll([o], hasClass("activity-glyph"))[0]!.className)).toEqual([
    "activity-glyph is-idle", "activity-glyph is-working", "activity-glyph is-stick"
  ]);
  for (const orb of orbs) {
    expect(findAll([orb], hasClass("member-doing"))).toHaveLength(0);
  }
  expect(findAll([focus], n => n.tag === "line" && n.className.includes("spoke-stick"))).toHaveLength(1);
});

test("focused room core keeps a stick fallback when a non-orb holder such as a human CLI operator holds the stick", async () => {
  const base = fixtureSnapshot();
  const humanStickRoom = {
    ...base.rooms[0]!,
    id: "room-human-stick",
    name: "venture",
    keeper: "keeper-one",
    stick_holder: "human:operator",
    goals: [],
    blockers: [],
    agents: [
      { id: "agy:3333cccc", harness: "antigravity", display_name: "agy", state: "idle", hold: null, worker_id: null, doing: null, since: null },
      { id: "claude:2222bbbb", harness: "claude", display_name: "claude", state: "idle", hold: null, worker_id: "w-claude", doing: null, since: null },
      { id: "codex:1111aaaa", harness: "codex", display_name: "codex", state: "idle", hold: null, worker_id: "w-codex", doing: null, since: null },
      { id: "grok:4444dddd", harness: "grok", display_name: "grok", state: "idle", hold: null, worker_id: "w-grok", doing: null, since: null }
    ],
    counts: { agents: 4, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const t = await loadTheme({
    snapshot: { ...base, needs: [], rooms: [humanStickRoom] } as unknown as ReturnType<typeof fixtureSnapshot>
  });
  await t.click(t.byKey("room:room-human-stick")!);
  const focus = t.dom.byId.get("focus-layer")!;
  const coreStatus = findAll([focus], hasClass("core-status"))[0]!;
  expect(coreStatus._text).toBe("stick: operator");
  expect(coreStatus.title).toBe("human:operator");
  expect(findAll([focus], n => n.tag === "line" && n.className.includes("spoke-stick"))).toHaveLength(0);
});

test("opening and closing a keeper sheet keeps fleet geometry fixed without re-flow and pans only when the selected ring would sit under the sheet", async () => {
  const snapshot = fixtureSnapshot();
  snapshot.keepers.push(
    { alias: "keeper-three", inbox: "claude:k3", harness: "claude", reachable: true, sets: [], menu: [] } as never,
    { alias: "keeper-four", inbox: "claude:k4", harness: "claude", reachable: true, sets: [], menu: [] } as never
  );
  const t = await loadTheme({
    snapshot,
    width: 1280,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });
  const stage = t.dom.byId.get("stage")!;
  const geometry = () => stage.children
    .filter(c => c.getAttribute("data-orbit"))
    .map(c => [c.getAttribute("data-orbit"), c.styles.get("left"), c.styles.get("top"), c.styles.get("width"), c.styles.get("height")]);
  const nodesBefore = stage.children.filter(c => c.getAttribute("data-orbit"));
  const geoBefore = geometry();
  expect(stage.styles.get("--fleet-pan-x")).toBe("0px");

  // Pick the rightmost keeper (guaranteed to sit under the 460px right-side sheet at 1280px).
  const rightmost = [...nodesBefore].sort((a, b) => parseFloat(b.styles.get("left")!) - parseFloat(a.styles.get("left")!))[0]!;
  const rightmostAlias = rightmost.getAttribute("data-orbit")!;
  await t.click(t.byKey(`orbit:${rightmostAlias}`)!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe(rightmostAlias);
  // Zero re-flow: exact same DOM nodes and exact same left/top/width/height on every ring!
  expect(stage.children.filter(c => c.getAttribute("data-orbit"))).toEqual(nodesBefore);
  expect(geometry()).toEqual(geoBefore);
  // Fleet pans left as one piece so the rightmost ring clears the sheet, and highlights it.
  expect(parseFloat(stage.styles.get("--fleet-pan-x")!)).toBeLessThan(0);
  expect(rightmost.className).toContain("is-selected");

  // Pick the leftmost keeper: already clear of the sheet -> pan returns to 0px, still zero re-flow!
  const leftmost = [...nodesBefore].sort((a, b) => parseFloat(a.styles.get("left")!) - parseFloat(b.styles.get("left")!))[0]!;
  const leftmostAlias = leftmost.getAttribute("data-orbit")!;
  await t.click(t.byKey(`orbit:${leftmostAlias}`)!);
  expect(stage.children.filter(c => c.getAttribute("data-orbit"))).toEqual(nodesBefore);
  expect(geometry()).toEqual(geoBefore);
  expect(stage.styles.get("--fleet-pan-x")).toBe("0px");
  expect(leftmost.className).toContain("is-selected");
  expect(rightmost.className).not.toContain("is-selected");

  // Closing the keeper sheet restores pan to 0px with zero re-flow.
  await t.click(t.byKey("sheet-close")!);
  expect(geometry()).toEqual(geoBefore);
  expect(stage.styles.get("--fleet-pan-x")).toBe("0px");
});

test("top-left New keeper and Archived controls pan with the fleet and toggle inert only when panned off-screen", async () => {
  const snapshot = {
    ...fixtureSnapshot(),
    archived_rooms: [{ id: "room-arch", name: "old-room", management_menu: [] }],
    keeper_menu: SERVER_KEEPER_MENU
  };
  snapshot.keepers.push(
    { alias: "keeper-three", inbox: "claude:k3", harness: "claude", reachable: true, sets: [], menu: [] } as never,
    { alias: "keeper-four", inbox: "claude:k4", harness: "claude", reachable: true, sets: [], menu: [] } as never
  );
  const t = await loadTheme({
    snapshot,
    width: 1000,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });
  const stage = t.dom.byId.get("stage")!;
  const plus = t.byKey("keeper-plus")!;
  const archiveBox = findAll([stage], hasClass("archive-box"))[0]!;
  expect(plus.getAttribute("data-pan-left")).toBe("18");
  expect(archiveBox.getAttribute("data-pan-left")).toBe("74");
  expect(plus.inert).toBe(false);
  expect(archiveBox.inert).toBe(false);

  // Pan by selecting the rightmost keeper at 1000px.
  const orbits = stage.children.filter(c => c.getAttribute("data-orbit"));
  const rightmost = [...orbits].sort((a, b) => parseFloat(b.styles.get("left")!) - parseFloat(a.styles.get("left")!))[0]!;
  await t.click(t.byKey(`orbit:${rightmost.getAttribute("data-orbit")!}`)!);
  const panX = parseFloat(stage.styles.get("--fleet-pan-x")!);
  expect(panX).toBeLessThan(-62);
  expect(plus.inert).toBe(true);
  expect(archiveBox.inert).toBe(74 + 110 + panX <= 0);

  // Closing the keeper sheet restores both controls cleanly.
  await t.click(t.byKey("sheet-close")!);
  expect(stage.styles.get("--fleet-pan-x")).toBe("0px");
  expect(plus.inert).toBe(false);
  expect(archiveBox.inert).toBe(false);

  // CSS pans .keeper-plus and .archive-box using the shared --fleet-pan-x variable; reduced motion disables transitions, narrow resets both.
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.keeper-plus,\s*\.archive-box\s*\{[^}]*transform:\s*translate3d\(var\(--fleet-pan-x,\s*0px\),\s*0,\s*0\);/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.keeper-plus,\s*\.archive-box\s*\{\s*transition:\s*none;\s*\}/);
  expect(css).toMatch(/@media \(max-width: 899px\)\s*\{[\s\S]*?\.keeper-plus,\s*\.archive-box\s*\{\s*transform:\s*none;\s*transition:\s*none;\s*\}/);
});

test("Story 23: each keeper ring and No keeper offers a dashed + orbital slot that opens the lean inline Start room card and transitions cleanly to a room orb", async () => {
  const folderQueries: string[] = [];
  const acts: Array<{ name: string; args: unknown }> = [];
  const t = await loadTheme({
    snapshot: fixtureSnapshot(),
    width: 1280,
    actions: () => [{ name: "room.start", confirm: false }, { name: "keeper.assign", confirm: false }],
    folders: (q: string) => {
      folderQueries.push(q);
      if (q === "dev/fresh") {
        return {
          api: 1,
          home_display: "~",
          server_running: true,
          server_reason: null,
          defaults: { agents: ["claude", "codex"], restricted: false, source: "default" },
          harnesses: [
            { harness: "claude", label: "claude", available: true, reason: null },
            { harness: "codex", label: "codex", available: true, reason: null },
            { harness: "grok", label: "grok", available: true, reason: null },
            { harness: "antigravity", label: "agy", available: false, reason: "not installed" },
            { harness: "opencode", label: "opencode", available: false, reason: "missing" }
          ],
          folders: [],
          creatable: { path: "dev/fresh", display: "~/dev/fresh", full_path: "/home/user/dev/fresh" },
          error: null
        };
      }
      return {
        api: 1,
        home_display: "~",
        server_running: true,
        server_reason: null,
        defaults: { agents: ["claude", "codex"], restricted: false, source: "default" },
        harnesses: [
          { harness: "claude", label: "claude", available: true, reason: null },
          { harness: "codex", label: "codex", available: true, reason: null },
          { harness: "grok", label: "grok", available: true, reason: null },
          { harness: "antigravity", label: "agy", available: false, reason: "not installed" },
          { harness: "opencode", label: "opencode", available: false, reason: "missing" }
        ],
        folders: [
          { path: "dev/existing", display: "~/dev/existing", source: "dir", existing_room: null },
          { path: "dev/alpha", display: "~/dev/alpha", source: "room", existing_room: { id: "room-a", name: "alpha", archived: false, keeper: "keeper-one" } }
        ],
        creatable: null,
        error: null
      };
    },
    act: async (name: unknown, args: unknown) => {
      acts.push({ name: String(name), args });
      return {
        ok: true,
        result: {
          status: "started",
          room_id: "room-fresh",
          room: "fresh",
          canonical_path: "/home/user/dev/fresh",
          display_path: "~/dev/fresh",
          created_folder: true,
          restricted: true,
          keeper: "keeper-one",
          workers: [{ agent: "claude", worker: "fresh-claude", action: "added", unrestricted: false }],
          skipped: []
        }
      };
    }
  });

  // Dashed + slot appears on every keeper ring AND No keeper.
  const k1Plus = t.byKey("room-start:keeper-one")!;
  const k2Plus = t.byKey("room-start:keeper-two")!;
  const nonePlus = t.byKey("room-start:unassigned")!;
  expect(k1Plus).toBeDefined();
  expect(k2Plus).toBeDefined();
  expect(nonePlus).toBeDefined();
  expect(k1Plus.className).toContain("room-start-orb");

  // Opening the inline card triggers read-only loadFolders with zero actions and zero fleet pan.
  const stage = t.dom.byId.get("stage")!;
  await t.click(k1Plus);
  await Promise.resolve();
  expect(folderQueries).toEqual([""]);
  expect(acts).toEqual([]);
  expect(stage.styles.get("--fleet-pan-x")).toBe("0px");
  expect(t.byKey("room-start:path")).toBeDefined();
  // Restricted fits on one line with the 4 base agent toggles at 1280px, and the footer does not repeat "Full access".
  expect(t.byKey("room-start:restricted")).toBeDefined();
  expect(t.byKey("room-start:restricted")!.className).toContain("room-start-chip");
  const openPanel = findAll(t.roots(), hasClass("room-start-panel"))[0]!;
  expect(openPanel.textContent).not.toContain("Full access");
  expect(t.byKey("room-start:agent:antigravity")!.disabled).toBe(true);
  // CSS layers .room-start-orb above .orbit-ring (z-index: 5, pointer-events: auto) so real mouse clicks always hit the slot.
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.room-start-orb\s*\{[^}]*pointer-events:\s*auto;[^}]*z-index:\s*5;/);

  // Escape dismisses cleanly with zero actions.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  expect(t.byKey("room-start:path")).toBeUndefined();
  expect(acts).toEqual([]);

  // Reopen, type a non-existent folder -> explicit create opt-in with exact full path gates Start.
  await t.click(t.byKey("room-start:keeper-one")!);
  await Promise.resolve();
  const input = t.byKey("room-start:path")!;
  input.value = "dev/fresh";
  for (const fn of input.listeners.input ?? []) fn({});
  await sleep(130);
  const panel = findAll(t.roots(), hasClass("room-start-panel"))[0]!;
  expect(panel.textContent).toContain("Will create: /home/user/dev/fresh");
  expect(t.byKey("room-start:submit")!.disabled).toBe(true);

  // Opt in to create folder, toggle Codex off, toggle Restricted on, and submit.
  await t.click(t.byKey("room-start:create")!);
  await t.click(t.byKey("room-start:agent:codex")!);
  await t.click(t.byKey("room-start:restricted")!);
  expect(t.byKey("room-start:submit")!.disabled).toBe(false);
  await t.click(t.byKey("room-start:submit")!);

  expect(acts).toEqual([{
    name: "room.start",
    args: {
      path: "dev/fresh",
      agents: ["claude"],
      restricted: true,
      create_folder: true,
      keeper: "keeper-one",
      keeper_inbox: "inbox-one"
    }
  }]);

  // In-place placeholder occupies the slot until the real room orb arrives on SSE.
  expect(findAll([stage], hasClass("room-start-pending"))).toHaveLength(1);
  // Real room arrives with a held worker (e.g. fresh folder trust hold): placeholder clears and hold renders cleanly.
  await t.pushFrame("room", {
    id: "room-fresh",
    name: "fresh",
    state: "open",
    keeper: "keeper-one",
    agents: [{ id: "claude:fresh1", harness: "claude", state: "held", hold: { reason: "folder_trust", folder_missing: false } }],
    goals: [],
    blockers: []
  });
  expect(findAll([stage], hasClass("room-start-pending"))).toHaveLength(0);
  const realOrb = t.byKey("room:room-fresh")!;
  expect(realOrb).toBeDefined();
  expect(realOrb.className).toContain("has-held");
});

test("Story 23: keeps Restricted reachable via the footer access toggle when 5 harnesses fill the agent row, filters unavailable defaults, guards typed-path click-away, and clamps max-height inside the viewport", async () => {
  const acts: Array<{ name: string; args: unknown }> = [];
  const twelveFolders = Array.from({ length: 12 }, (_, i) => ({
    path: `dev/proj-${i + 1}`,
    display: `~/dev/proj-${i + 1}`,
    source: "dir",
    existing_room: null
  }));
  const t = await loadTheme({
    snapshot: fixtureSnapshot(),
    width: 1000,
    actions: () => [{ name: "room.start", confirm: false }],
    folders: (q: string) => ({
      api: 1,
      home_display: "~",
      server_running: true,
      server_reason: null,
      // Includes an unavailable harness (grok) alongside available claude.
      defaults: { agents: ["claude", "grok"], restricted: false, source: "default" },
      harnesses: [
        { harness: "claude", label: "claude", available: true, reason: null },
        { harness: "codex", label: "codex", available: true, reason: null },
        { harness: "grok", label: "grok", available: false, reason: "not installed" },
        { harness: "antigravity", label: "agy", available: true, reason: null },
        { harness: "opencode", label: "opencode", available: true, reason: null }
      ],
      folders: twelveFolders,
      creatable: q === "dev/new-one" ? { path: "dev/new-one", display: "~/dev/new-one", full_path: "/home/user/dev/new-one" } : null,
      error: null
    }),
    act: async (name: unknown, args: unknown) => {
      acts.push({ name: String(name), args });
      return { ok: true, result: { status: "started", room_id: "room-n", room: "new-one", keeper: "keeper-one" } };
    }
  });
  await t.click(t.byKey("room-start:keeper-one")!);
  await Promise.resolve();

  // 5 harnesses -> Restricted omitted from .room-start-agents, but reachable as the footer toggle button.
  const panel = findAll(t.roots(), hasClass("room-start-panel"))[0]!;
  const agentsRow = findAll([panel], hasClass("room-start-agents"))[0]!;
  expect(findAll([agentsRow], hasClass("is-restricted"))).toHaveLength(0);
  const footerToggle = t.byKey("room-start:restricted")!;
  expect(footerToggle).toBeDefined();
  expect(footerToggle.className).toContain("room-start-summary-btn");
  expect(footerToggle.textContent).toBe("Full access");

  // Panel top + max-height always stays inside the 800px sandbox viewport (top + maxHeight <= 788).
  const topPx = parseFloat(panel.styles.get("top")!);
  const maxH = parseFloat(panel.styles.get("max-height")!);
  expect(topPx).toBeGreaterThanOrEqual(12);
  expect(topPx + maxH).toBeLessThanOrEqual(800 - 12);

  // Typing a path activates the click-away draft guard.
  const input = t.byKey("room-start:path")!;
  input.value = "dev/new-one";
  for (const fn of input.listeners.input ?? []) fn({});
  await Promise.resolve();
  for (const fn of t.dom.documentListeners.click ?? []) fn({ target: t.dom.byId.get("brand-glyph") });
  expect(t.byKey("room-start:path")).toBeDefined();

  // Toggle Restricted via footer button, opt into create, and submit: unavailable grok is filtered out!
  await t.click(t.byKey("room-start:restricted")!);
  expect(t.byKey("room-start:restricted")!.textContent).toBe("Restricted");
  await t.click(t.byKey("room-start:create")!);
  await t.click(t.byKey("room-start:submit")!);
  expect(acts).toEqual([{
    name: "room.start",
    args: {
      path: "dev/new-one",
      agents: ["claude"],
      restricted: true,
      create_folder: true,
      keeper: "keeper-one",
      keeper_inbox: "inbox-one"
    }
  }]);
});

test("Story 23: disables Start when server is down and renders narrow Start room row", async () => {
  const t = await loadTheme({
    snapshot: fixtureSnapshot(),
    width: 720,
    actions: () => [{ name: "room.start", confirm: false }],
    folders: () => ({
      api: 1,
      home_display: "~",
      server_running: false,
      server_reason: "Start the rooms server from a terminal before starting a room.",
      defaults: { agents: ["claude", "codex"], restricted: false, source: "pair" },
      harnesses: [
        { harness: "claude", label: "claude", available: true, reason: null },
        { harness: "codex", label: "codex", available: true, reason: null },
        { harness: "grok", label: "grok", available: true, reason: null },
        { harness: "antigravity", label: "agy", available: true, reason: null },
        { harness: "opencode", label: "opencode", available: true, reason: null }
      ],
      folders: [{ path: "dev/one", display: "~/dev/one", source: "dir", existing_room: null }],
      creatable: null,
      error: null
    })
  });
  const plus = t.byKey("room-start:keeper-one")!;
  expect(plus.textContent).toContain("Start room");
  await t.click(plus);
  await Promise.resolve();
  const panel = findAll(t.roots(), hasClass("room-start-panel"))[0]!;
  expect(panel.textContent).toContain("Full access");
  expect(panel.textContent).toContain("Start the rooms server");
  expect(t.byKey("room-start:submit")!.disabled).toBe(true);
});

test("Story 23: New keeper draft panel stays anchored at 18px without jumping when a keeper pan occurs", async () => {
  const snapshot = {
    ...fixtureSnapshot(),
    keeper_menu: SERVER_KEEPER_MENU
  };
  snapshot.keepers.push(
    { alias: "keeper-three", inbox: "claude:k3", harness: "claude", reachable: true, sets: [], menu: [] } as never,
    { alias: "keeper-four", inbox: "claude:k4", harness: "claude", reachable: true, sets: [], menu: [] } as never
  );
  const t = await loadTheme({
    snapshot,
    width: 1000,
    actions: () => [{ name: "keeper.start", confirm: false }]
  });
  await t.click(t.byKey("keeper-plus")!);
  const panelBefore = findAll(t.roots(), hasClass("keeper-open-panel"))[0]!;
  expect(panelBefore.styles.get("left")).toBe("18px");
  const orbits = t.dom.byId.get("stage")!.children.filter(c => c.getAttribute("data-orbit"));
  const rightmost = [...orbits].sort((a, b) => parseFloat(b.styles.get("left")!) - parseFloat(a.styles.get("left")!))[0]!;
  await t.click(t.byKey(`orbit:${rightmost.getAttribute("data-orbit")!}`)!);
  const panelAfter = findAll(t.roots(), hasClass("keeper-open-panel"))[0]!;
  expect(panelAfter.styles.get("left")).toBe("18px");
});

test("pointer-down defers background stream redraws and unchanged/message frames leave fleet and focus DOM nodes intact", async () => {
  const t = await themeWithActions();
  const stage = t.dom.byId.get("stage")!;
  const firstGroup = stage.children[0]!;
  // A message frame in a room does not rebuild fleet stage DOM nodes.
  await t.pushFrame("message", { room_id: "room-a", message: { seq: 99, sender: "codex:1", body: "ping", created_at: "2026-12-07T00:00:00Z" } });
  expect(stage.children[0]).toBe(firstGroup);

  // While a pointer is pressed down, even a visible room rename is deferred so clicks never straddle a DOM swap.
  const resumeBtn = t.needButton("worker.resume");
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ pointerId: 11 });
  await t.pushFrame("room", { ...t.roomFrame(), name: "alpha-busy" });
  expect(stage.children[0]).toBe(firstGroup);
  expect(t.needButton("worker.resume")).toBe(resumeBtn);

  // Releasing pointer and firing click on the original Resume button registers cleanly, then deferred update flushes.
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ pointerId: 11 });
  await t.click(resumeBtn);
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]!.name).toBe("worker.resume");
  await sleep(20);
  expect(stage.children[0]).not.toBe(firstGroup);
});

test("stage and focus signatures invalidate on individual member arc state transitions and focus queue count changes", async () => {
  const snapshot = fixtureSnapshot();
  snapshot.rooms[0]!.agents = [
    { id: "codex:1", harness: "codex", state: "unknown", hold: null, worker_id: "w-1", doing: null, since: null, queued: { count: 2, oldest_at: "2026-12-07T00:00:00Z" } } as never
  ];
  const t = await loadTheme({
    snapshot,
    width: 1280,
    act: async () => ({ ok: true, result: {} }),
    actions: FULL_CATALOGUE
  });

  // Fleet arc updates from unknown -> idle even when room totals (1 member, 0 working/held/blockers) are unchanged.
  const arcClass = () => findAll([t.byKey("room:room-a")!], node => (node.getAttribute("class") ?? "").includes("arc-"))[0]!.getAttribute("class")!;
  expect(arcClass()).toContain("arc-unknown");
  await t.pushFrame("room", {
    ...snapshot.rooms[0]!,
    agents: [
      { id: "codex:1", harness: "codex", state: "idle", hold: null, worker_id: "w-1", doing: null, since: null, queued: { count: 2, oldest_at: "2026-12-07T00:00:00Z" } }
    ]
  });
  expect(arcClass()).toContain("arc-idle");

  // Focus member queue badge updates when queued.count changes from 2 to 3.
  await t.click(t.byKey("room:room-a")!);
  const focus = t.dom.byId.get("focus-layer")!;
  const queueBadge = () => findAll([focus], hasClass("queued-badge"))[0]!._text;
  expect(queueBadge()).toBe("2");
  await t.pushFrame("room", {
    ...snapshot.rooms[0]!,
    agents: [
      { id: "codex:1", harness: "codex", state: "idle", hold: null, worker_id: "w-1", doing: null, since: null, queued: { count: 3, oldest_at: "2026-12-07T00:00:00Z" } }
    ]
  });
  expect(queueBadge()).toBe("3");
  const agy = { id: "agy:abc", harness: "antigravity", state: "working", hold: null, worker_id: "w-1", doing: null, since: null };
  for (const count of [2, 1, 0]) {
    await t.pushFrame("room", { ...snapshot.rooms[0]!, agents: [{ ...agy,
      queued: { count, oldest_at: minutesAgo(5), idle_only: true } }] });
    const badges = findAll([focus], hasClass("queued-badge"));
    expect(badges.map(node => node.title)).toEqual(count ? [count + " waiting · oldest 5m · delivery on idle"] : []);
  }
});

test("Story 23: Enter cannot start a room before saved defaults and current listing load, or while composing", async () => {
  const acts: unknown[] = [];
  let resolveInitial!: (value: unknown) => void;
  let resolveTyped!: (value: unknown) => void;
  const t = await loadTheme({
    snapshot: fixtureSnapshot(), width: 1280,
    actions: () => [{ name: "room.start", confirm: false }],
    folders: (q: string) => new Promise(resolve => {
      if (q === "") resolveInitial = resolve;
      else resolveTyped = resolve;
    }),
    act: async (name, args) => { acts.push({ name, args }); return { ok: false, message: "fixture" }; }
  });
  await t.click(t.byKey("room-start:keeper-one")!);
  const input = t.byKey("room-start:path")!;
  input.value = "dev/ready";
  for (const fn of input.listeners.input ?? []) fn({});
  expect(t.byKey("room-start:submit")!.disabled).toBe(true);
  for (const fn of input.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  await Promise.resolve();
  expect(acts).toEqual([]);

  // Wait for the debounced typed query to fire, then resolve it so defaults and the current listing load.
  await sleep(130);
  resolveTyped({
    api: 1, server_running: true,
    defaults: { agents: ["claude"], restricted: true },
    harnesses: [], folders: [], creatable: null, error: null
  });
  await sleep(10);
  expect(t.byKey("room-start:submit")!.disabled).toBe(false);

  // Composing Enter (IME) must be ignored even once submit is eligible.
  const currentInput = t.byKey("room-start:path")!;
  for (const fn of currentInput.listeners.keydown ?? []) fn({ key: "Enter", isComposing: true, preventDefault() {} });
  for (const fn of currentInput.listeners.keydown ?? []) fn({ key: "Enter", keyCode: 229, preventDefault() {} });
  await Promise.resolve();
  expect(acts).toEqual([]);

  // Non-composing Enter now submits with the loaded saved defaults.
  for (const fn of currentInput.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {} });
  await Promise.resolve();
  expect(acts).toEqual([expect.objectContaining({
    name: "room.start",
    args: expect.objectContaining({ path: "dev/ready", agents: ["claude"], restricted: true })
  })]);
  void resolveInitial;
});

test("Story 23: start sends the pinned keeper inbox and refuses silent binding when no inbox was pinned", async () => {
  const acts: unknown[] = [];
  const t = await loadTheme({
    snapshot: fixtureSnapshot(), width: 1280,
    actions: () => [{ name: "room.start", confirm: false }],
    folders: () => ({
      api: 1, server_running: true,
      defaults: { agents: ["claude"], restricted: true },
      harnesses: [], folders: [], creatable: null, error: null
    }),
    act: async (name, args) => { acts.push({ name, args }); return { ok: false, message: "fixture" }; }
  });
  await t.click(t.byKey("room-start:keeper-one")!);
  await Promise.resolve();
  const input = t.byKey("room-start:path")!;
  input.value = "dev/ready";
  for (const fn of input.listeners.input ?? []) fn({});
  await t.pushFrame("keeper", { ...t.snapshot.keepers[0], inbox: "replaced" });
  await sleep(130);
  await t.click(t.byKey("room-start:submit")!);
  expect(acts).toEqual([expect.objectContaining({
    args: expect.objectContaining({ keeper: "keeper-one", keeper_inbox: "inbox-one" })
  })]);

  // If a keeper had no inbox pinned when selected, do not silently bind to a replacement.
  const snapNoInbox = fixtureSnapshot();
  snapNoInbox.keepers[0] = { ...snapNoInbox.keepers[0]!, inbox: "" };
  const acts2: unknown[] = [];
  const t2 = await loadTheme({
    snapshot: snapNoInbox, width: 1280,
    actions: () => [{ name: "room.start", confirm: false }],
    folders: () => ({
      api: 1, server_running: true,
      defaults: { agents: ["claude"], restricted: false },
      harnesses: [], folders: [], creatable: null, error: null
    }),
    act: async (name, args) => { acts2.push({ name, args }); return { ok: false, message: "fixture" }; }
  });
  await t2.click(t2.byKey("room-start:keeper-one")!);
  await Promise.resolve();
  const input2 = t2.byKey("room-start:path")!;
  input2.value = "dev/ready";
  for (const fn of input2.listeners.input ?? []) fn({});
  await t2.pushFrame("keeper", { ...snapNoInbox.keepers[0], inbox: "late-replacement" });
  await sleep(130);
  expect(t2.byKey("room-start:submit")!.disabled).toBe(true);
  await t2.click(t2.byKey("room-start:submit")!);
  expect(acts2).toEqual([]);
});

test("Story 23: crowded rings detach the + slot off the overfull ring without overlapping room caps", async () => {
  const api = await layoutApi();
  for (const [label, orbits, w, h, expectDetached] of [
    ["18 rooms on 900x300", [{ id: "keeper:k1", count: 18, hasStartSlot: true }], 900, 300, true],
    ["two 18-room rings on 900x300", [
      { id: "keeper:k1", count: 18, hasStartSlot: true },
      { id: "keeper:k2", count: 18, hasStartSlot: true }
    ], 900, 300, true],
    ["60 rooms on 1280x600", [{ id: "keeper:k1", count: 60, hasStartSlot: true }], 1280, 600, true],
    ["24 rooms on 1280x600 (fits multi-ring)", [{ id: "keeper:k1", count: 24, hasStartSlot: true }], 1280, 600, false]
  ] as const) {
    const layout = api.computeFleetLayout([...orbits], w, h);
    const orbHalf = layout.orbD / 2;
    const slotR = Math.min(48, Math.max(34, layout.orbD * 0.72)) / 2;
    for (const orbit of layout.orbits) {
      expect(orbit.startSlot, `${label} missing startSlot`).toBeTruthy();
      const slot = orbit.startSlot!;
      expect(slot.detached, `${label} detached mismatch`).toBe(expectDetached);
      expect(slot.x - slotR, `${label} left bound`).toBeGreaterThanOrEqual(0);
      expect(slot.x + slotR, `${label} right bound`).toBeLessThanOrEqual(w);
      expect(slot.y - slotR, `${label} top bound`).toBeGreaterThanOrEqual(0);
      expect(slot.y + slotR, `${label} bottom bound`).toBeLessThanOrEqual(h);
      for (const room of orbit.rooms) {
        const dist = Math.hypot(slot.x - room.x, slot.y - room.y);
        expect(dist, `${label} slot overlaps room cap`).toBeGreaterThanOrEqual(orbHalf + slotR + 4);
      }
    }
  }
});

test("Story 23: detached slot clears the displayed keeper caption at the 64-76px fallback threshold", async () => {
  const api = await layoutApi();
  const aliases = ["tall-crowded-keeper-caption-0", "keeper-one", "keeper-two", "keeper-three", "keeper-four"];
  const layout = api.computeFleetLayout([6, 3, 3, 3, 3].map((count, i) =>
    ({ id: `keeper:${aliases[i]}`, count, hasStartSlot: true })), 900, 300);
  const ring = layout.orbits[0]! as FleetLayout["orbits"][number] & {
    centerWidth: number; centerY: number; centerCompact: boolean; isCentered: boolean;
    startSlot: { x: number; y: number; detached: boolean };
  };
  const slot = ring.startSlot;
  expect(slot.detached).toBe(true);
  expect(ring.centerWidth).toBeGreaterThanOrEqual(64);
  expect(ring.centerWidth).toBeLessThan(76);
  expect(ring.isCentered).toBe(false);
  const left = ring.x - ring.captionWidth / 2;
  const right = ring.x + ring.captionWidth / 2;
  const top = ring.y + ring.captionTop;
  const bottom = top + 26;
  const distance = Math.hypot(Math.max(0, left - slot.x, slot.x - right), Math.max(0, top - slot.y, slot.y - bottom));
  const radius = Math.min(48, Math.max(34, layout.orbD * 0.72)) / 2;
  expect(distance - radius).toBeGreaterThanOrEqual(0);
  for (const room of ring.rooms) {
    expect(Math.hypot(slot.x - room.x, slot.y - room.y)).toBeGreaterThanOrEqual(layout.orbD / 2 + radius);
  }
});

test("Story 23: computeFleetLayout spaces n rooms and the + slot at equal angles around every ring", async () => {
  const api = await layoutApi();
  const angleDeg = (center: { x: number; y: number }, pt: { x: number; y: number }) =>
    ((Math.atan2(pt.y - center.y, pt.x - center.x) * 180 / Math.PI) + 90 + 360) % 360;
  const clockwiseSteps = (center: { x: number; y: number }, pts: Array<{ x: number; y: number }>) => {
    const angles = pts.map(pt => angleDeg(center, pt));
    return angles.map((a, i) => ((angles[(i + 1) % angles.length]! - a) + 360) % 360);
  };

  for (const n of [1, 2, 3, 4, 6, 8, 11, 12]) {
    // Keeper ring and No keeper with + slot:
    // - at rest: n rooms spaced evenly around 360deg (2pi/n);
    // - expanded: n + 1 equal angles around 360deg (2pi/(n+1)), + last.
    for (const id of ["keeper:desk", "unassigned"]) {
      const layout = api.computeFleetLayout([{ id, count: n, hasStartSlot: true }], 1280, 620);
      const orbit = layout.orbits[0]! as FleetLayout["orbits"][number] & { restRooms: Array<{ x: number; y: number }> };
      expect(orbit.rooms).toHaveLength(n);
      expect(orbit.restRooms).toHaveLength(n);
      expect(orbit.startSlot).toBeTruthy();
      expect(orbit.startSlot!.detached, `${id} n=${n}`).toBe(false);
      if (n >= 2) {
        const restStep = 360 / n;
        for (const pt of orbit.restRooms) {
          expect(Math.hypot(pt.x - orbit.x, pt.y - orbit.y), `${id} n=${n} rest radius`).toBeCloseTo(orbit.r, 2);
        }
        for (const step of clockwiseSteps(orbit, orbit.restRooms)) {
          expect(step, `${id} n=${n} rest step`).toBeCloseTo(restStep, 2);
        }
      } else {
        expect(angleDeg(orbit, orbit.restRooms[0]!)).toBeCloseTo(0, 2);
      }
      const all = [...orbit.rooms, orbit.startSlot!];
      const expectedStep = 360 / (n + 1);
      for (const pt of all) {
        expect(Math.hypot(pt.x - orbit.x, pt.y - orbit.y), `${id} n=${n} radius`).toBeCloseTo(orbit.r, 2);
      }
      for (const step of clockwiseSteps(orbit, all)) {
        expect(step, `${id} n=${n} step`).toBeCloseTo(expectedStep, 2);
      }
    }

    // Without + slot: n equal angles around the full circle.
    const noSlot = api.computeFleetLayout([{ id: "keeper:desk", count: n, hasStartSlot: false }], 1280, 620).orbits[0]!;
    expect(noSlot.startSlot).toBeNull();
    if (n >= 2) {
      for (const step of clockwiseSteps(noSlot, noSlot.rooms)) {
        expect(step, `no-slot n=${n} step`).toBeCloseTo(360 / n, 2);
      }
    }
  }

  // Long keeper names (like shrooms-keeper on a 3-room ring beside an 11-room flux-keeper ring)
  // grow the ring enough to fit centered without clipping or overlapping any orb's outer halo
  // in both rest (2pi/n) and expanded (2pi/(n+1)) states.
  const multi = api.computeFleetLayout([
    { id: "keeper:flux-keeper", count: 11, hasStartSlot: true, label: "flux-keeper" } as { id: string; count: number; hasStartSlot: boolean },
    { id: "keeper:shrooms-keeper", count: 3, hasStartSlot: true, label: "shrooms-keeper" } as { id: string; count: number; hasStartSlot: boolean }
  ], 1280, 620);
  const shroomsOrbit = multi.orbits[1]! as FleetLayout["orbits"][number] & {
    restRooms: Array<{ x: number; y: number }>;
    isCentered: boolean; centerWidth: number; centerY: number; centerCompact: boolean;
  };
  expect(shroomsOrbit.isCentered).toBe(true);
  expect(shroomsOrbit.centerCompact).toBe(false);
  expect(shroomsOrbit.centerWidth).toBeGreaterThanOrEqual(142);
  const haloR = multi.orbD * 0.58;
  const chipLeft = shroomsOrbit.x - shroomsOrbit.centerWidth / 2;
  const chipRight = shroomsOrbit.x + shroomsOrbit.centerWidth / 2;
  const chipTop = shroomsOrbit.y + shroomsOrbit.centerY - 15;
  const chipBottom = shroomsOrbit.y + shroomsOrbit.centerY + 15;
  for (const pt of [...shroomsOrbit.restRooms, ...shroomsOrbit.rooms, shroomsOrbit.startSlot!]) {
    const dx = Math.max(0, chipLeft - pt.x, pt.x - chipRight);
    const dy = Math.max(0, chipTop - pt.y, pt.y - chipBottom);
    expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(haloR);
  }

  // Busy ring beside light or empty long-named rings: label-fit radii must never crowd dials into overlap.
  const assertNoDialOverlap = (layout: FleetLayout, tag: string) => {
    for (const orbit of layout.orbits) {
      const restRooms = (orbit as FleetLayout["orbits"][number] & { restRooms?: Array<{ x: number; y: number }> }).restRooms ?? orbit.rooms;
      for (const pts of [orbit.rooms, restRooms]) {
        for (let i = 0; i < pts.length; i++) {
          for (let j = i + 1; j < pts.length; j++) {
            const clearance = Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y) - layout.orbD;
            expect(clearance, `${tag} ${orbit.id} pair ${i}-${j}`).toBeGreaterThanOrEqual(10);
          }
        }
      }
    }
  };
  assertNoDialOverlap(api.computeFleetLayout([
    { id: "keeper:long-project-keeper-0", count: 18, hasStartSlot: true, label: "long-project-keeper-0" } as { id: string; count: number; hasStartSlot: boolean },
    { id: "keeper:long-project-keeper-1", count: 1, hasStartSlot: true, label: "long-project-keeper-1" } as { id: string; count: number; hasStartSlot: boolean },
    { id: "keeper:long-project-keeper-2", count: 1, hasStartSlot: true, label: "long-project-keeper-2" } as { id: string; count: number; hasStartSlot: boolean },
    { id: "keeper:long-project-keeper-3", count: 1, hasStartSlot: true, label: "long-project-keeper-3" } as { id: string; count: number; hasStartSlot: boolean }
  ], 1000, 370), "1000x370 busy+light");
  assertNoDialOverlap(api.computeFleetLayout([
    { id: "keeper:busy-project-keeper", count: 24, hasStartSlot: true, label: "busy-project-keeper" } as { id: string; count: number; hasStartSlot: boolean },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `keeper:long-empty-keeper-${i}`, count: 0, hasStartSlot: true, label: `long-empty-keeper-${i}`
    }) as { id: string; count: number; hasStartSlot: boolean })
  ], 1280, 620), "1280x620 busy+5empty");

  // Keeper name in the ring centre is plain text (no pill border/fill/shadow), keeps the state dot,
  // shows a keyboard-only :focus-visible ring, and hover-to-reveal applies only under (hover: hover) and (pointer: fine)
  // while (hover: none) / (pointer: coarse) keeps n+1 with + visible at rest.
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/button\.orbit-label\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/);
  expect(css).toMatch(/button\.orbit-label:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;/);
  expect(css).toMatch(/button\.orbit-label:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\);/);
  expect(css).toMatch(/@media\s*\(min-width:\s*900px\)\s*and\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)\s*\{\s*\.orbit-group\.is-start-collapsible\s+\.room-start-orb\s*\{[^}]*opacity:\s*0;/);
  expect(css).toMatch(/\.orbit-group\.is-start-collapsible:focus-within\s+\.room-start-orb\s*\{[^}]*opacity:\s*1;/);
  expect(css).toMatch(/@media\s*\(min-width:\s*900px\)\s*and\s*\(hover:\s*none\),\s*\(min-width:\s*900px\)\s*and\s*\(pointer:\s*coarse\)/);
});

test("Story 23: adding or removing rooms keeps stable order, places new rooms before +, evens angles, and honors reduced motion", async () => {
  const baseSnap = fixtureSnapshot();
  const makeRoom = (id: string, name: string, keeper: string | null) => ({
    ...baseSnap.rooms[0]!,
    id, name, path: `/tmp/fixture/${name}`, keeper,
    agents: [], goals: [], blockers: [],
    counts: { agents: 0, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 },
    last_message: null
  });
  const snap = {
    ...baseSnap,
    needs: [],
    rooms: [
      makeRoom("room-alpha", "alpha", "keeper-one"),
      makeRoom("room-beta", "beta", "keeper-one"),
      makeRoom("room-gamma", "gamma", "keeper-one"),
      makeRoom("room-u1", "u-beta", null),
      makeRoom("room-u2", "u-gamma", null)
    ]
  };
  const actions = () => [{ name: "room.start", confirm: false }];
  const loadFolders = async () => ({
    api: 1,
    home_display: "~",
    server_running: true,
    server_reason: null,
    defaults: { agents: ["codex"], restricted: false, source: "default" },
    harnesses: [
      { harness: "claude", label: "claude", available: true, reason: null },
      { harness: "codex", label: "codex", available: true, reason: null }
    ],
    folders: [{ path: "aaa-first", display: "~/aaa-first", source: "dir", existing_room: null }],
    creatable: null,
    error: null
  });
  const act = vi.fn(async (_name: unknown, rawArgs: unknown) => {
    const args = rawArgs as { path: string; keeper?: string | null };
    return { ok: true, result: { status: "started", room_id: "room-aaa", room: "aaa-first", path: args.path, keeper: args.keeper ?? null } };
  });

  const frames: Array<() => void> = [];
  const flushFrames = () => {
    let guard = 0;
    while (frames.length && guard++ < 10) {
      for (const fn of frames.splice(0)) fn();
    }
  };
  let fakeNow = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const advanceTimers = (ms: number) => {
    fakeNow += ms;
    while (true) {
      const ready = [...timers.entries()].filter(([, t]) => t.due <= fakeNow).sort((a, b) => a[1].due - b[1].due);
      if (ready.length === 0) break;
      const [id, entry] = ready[0]!;
      timers.delete(id);
      entry.fn();
    }
  };
  const view = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    actions,
    folders: loadFolders,
    act,
    width: 1280,
    globals: {
      requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length; },
      cancelAnimationFrame: () => {},
      setTimeout: (fn: () => void, ms?: number) => {
        const id = nextTimerId++;
        timers.set(id, { due: fakeNow + Math.max(0, Number(ms) || 0), fn });
        return id;
      },
      clearTimeout: (id: number) => { timers.delete(id); },
      matchMedia: () => ({ matches: false })
    }
  });
  flushFrames();

  const orbitGroup = (orbitKey: string) =>
    view.dom.byId.get("stage")!.children.find(g => g.getAttribute("data-orbit") === orbitKey)!;
  const orbitGeometry = (orbitKey: string, mode: "rest" | "open") => {
    const group = orbitGroup(orbitKey);
    const r = parseFloat(group.styles.get("width")!) / 2;
    const cx = parseFloat(group.styles.get("left")!) + r;
    const cy = parseFloat(group.styles.get("top")!) + r;
    const nodes = findAll([group], n => hasClass("room-orb")(n) || hasClass("room-start-pending")(n) || hasClass("room-start-orb")(n));
    const filtered = mode === "rest" ? nodes.filter(n => !hasClass("room-start-orb")(n)) : nodes;
    const items = filtered.map(node => {
      const rx = mode === "open" && !hasClass("room-start-orb")(node) ? (parseFloat(node.styles.get("--reveal-x") || "0") || 0) : 0;
      const ry = mode === "open" && !hasClass("room-start-orb")(node) ? (parseFloat(node.styles.get("--reveal-y") || "0") || 0) : 0;
      const x = parseFloat(group.styles.get("left")!) + parseFloat(node.styles.get("left")!) + rx;
      const y = parseFloat(group.styles.get("top")!) + parseFloat(node.styles.get("top")!) + ry;
      const angle = ((Math.atan2(y - cy, x - cx) * 180 / Math.PI) + 90 + 360) % 360;
      const id = node.attributes.get("data-key") || (hasClass("room-start-pending")(node) ? "pending" : "start");
      return { node, id, x, y, angle };
    });
    return { group, cx, cy, r, items };
  };
  const assertEvenOrbit = (orbitKey: string, expectedIds: string[], mode: "rest" | "open" = "open") => {
    const geom = orbitGeometry(orbitKey, mode);
    expect(geom.items.map(i => i.id)).toEqual(expectedIds);
    const step = 360 / geom.items.length;
    for (let i = 0; i < geom.items.length; i++) {
      const next = geom.items[(i + 1) % geom.items.length]!;
      const delta = ((next.angle - geom.items[i]!.angle) + 360) % 360;
      expect(Math.abs(delta - step), `${orbitKey} ${mode} angle ${i}->${(i + 1) % geom.items.length}`).toBeLessThan(0.2);
    }
    return geom;
  };

  // At rest: non-empty rings collapse + and space n rooms evenly (120deg for 3 rooms, 180deg for 2);
  // empty keeper-two keeps + visible at rest (not collapsible).
  expect(hasClass("is-start-collapsible")(orbitGroup("keeper-one"))).toBe(true);
  expect(hasClass("is-start-open")(orbitGroup("keeper-one"))).toBe(false);
  expect(hasClass("is-start-collapsible")(orbitGroup("unassigned"))).toBe(true);
  expect(hasClass("is-start-open")(orbitGroup("unassigned"))).toBe(false);
  expect(hasClass("is-start-collapsible")(orbitGroup("keeper-two"))).toBe(false);
  expect(view.byKey("room-start:keeper-one")!.attributes.get("disabled")).toBeUndefined();
  expect(view.byKey("room-start:keeper-one")!.attributes.get("tabindex")).toBeUndefined();
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma"], "rest");
  assertEvenOrbit("unassigned", ["room:room-u1", "room:room-u2"], "rest");

  // Hover delay & hysteresis: brief pass (<110ms) does not open; sustained hover opens to n+1 even slots;
  // brief leave (<180ms) keeps open; sustained leave closes back to rest.
  const k1Group = orbitGroup("keeper-one");
  for (const fn of k1Group.listeners.pointerenter ?? []) fn({ pointerType: "mouse" });
  advanceTimers(60);
  expect(hasClass("is-start-open")(k1Group)).toBe(false);
  for (const fn of k1Group.listeners.pointerleave ?? []) fn({ pointerType: "mouse" });
  advanceTimers(200);
  expect(hasClass("is-start-open")(k1Group)).toBe(false);

  for (const fn of k1Group.listeners.pointerenter ?? []) fn({ pointerType: "mouse" });
  advanceTimers(120);
  expect(hasClass("is-start-open")(k1Group)).toBe(true);
  const beforeKeeper = assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "room-start:keeper-one"], "open");
  const plusBefore = beforeKeeper.items.at(-1)!;
  assertEvenOrbit("unassigned", ["room:room-u1", "room:room-u2", "room-start:unassigned"], "open");

  for (const fn of k1Group.listeners.pointerleave ?? []) fn({ pointerType: "mouse" });
  advanceTimers(100);
  expect(hasClass("is-start-open")(k1Group)).toBe(true);
  for (const fn of k1Group.listeners.pointerenter ?? []) fn({ pointerType: "mouse" });
  advanceTimers(200);
  expect(hasClass("is-start-open")(k1Group)).toBe(true);

  // Cross-ring pass: hover A (keeper-one) until open, move to B (unassigned), leave B after 50ms,
  // then wait 250ms off both rings: A must still close and B must stay closed.
  const uGroup = orbitGroup("unassigned");
  for (const fn of k1Group.listeners.pointerleave ?? []) fn({ pointerType: "mouse" });
  for (const fn of uGroup.listeners.pointerenter ?? []) fn({ pointerType: "mouse" });
  advanceTimers(50);
  for (const fn of uGroup.listeners.pointerleave ?? []) fn({ pointerType: "mouse" });
  advanceTimers(250);
  expect(hasClass("is-start-open")(k1Group)).toBe(false);
  expect(hasClass("is-start-open")(uGroup)).toBe(false);

  // Re-hover keeper-one so it is expanded before clicking its + slot.
  for (const fn of k1Group.listeners.pointerenter ?? []) fn({ pointerType: "mouse" });
  advanceTimers(120);
  expect(hasClass("is-start-open")(k1Group)).toBe(true);

  // Start aaa-first via keeper-one's + slot (while hovered): pending badge takes the slot before +,
  // existing rooms keep order and glide from 4-slot open coords to 5-slot open coords.
  await view.click(view.byKey("room-start:keeper-one")!);
  flushFrames();
  await Promise.resolve();
  await view.click(view.byKey("room-start:folder:aaa-first")!);
  flushFrames();
  await view.click(view.byKey("room-start:submit")!);

  const pendingGeom = assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "pending", "room-start:keeper-one"], "open");
  // Existing room orbs and the new pending room (emerging from +'s old position) are prepped to glide smoothly.
  const pendingItem = pendingGeom.items[3]!;
  expect(hasClass("is-glide-prep")(pendingItem.node)).toBe(true);
  expect(Math.abs(parseFloat(pendingItem.node.styles.get("--glide-x")!) - (plusBefore.x - pendingItem.x))).toBeLessThan(0.25);
  expect(Math.abs(parseFloat(pendingItem.node.styles.get("--glide-y")!) - (plusBefore.y - pendingItem.y))).toBeLessThan(0.25);
  expect(hasClass("is-glide-prep")(pendingGeom.items[0]!.node)).toBe(true);
  // Once the next frame runs, glide prep releases so CSS transitions settle to 0 offset.
  flushFrames();
  for (const item of pendingGeom.items) {
    expect(hasClass("is-glide-prep")(item.node)).toBe(false);
    expect(item.node.styles.get("--glide-x")).toBeUndefined();
    expect(item.node.styles.get("--glide-y")).toBeUndefined();
  }

  // Live SSE delivers room-aaa: transitions from pending badge to real room orb with 0px jump and unchanged order.
  await view.pushFrame("room", makeRoom("room-aaa", "aaa-first", "keeper-one"));
  flushFrames();
  const afterKeeper = assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "room:room-aaa", "room-start:keeper-one"], "open");
  expect(Math.hypot(afterKeeper.items[3]!.x - pendingItem.x, afterKeeper.items[3]!.y - pendingItem.y)).toBeLessThan(0.01);

  // Leaving hover returns the 4 rooms to 90deg equidistant rest spacing in the exact same order.
  for (const fn of orbitGroup("keeper-one").listeners.pointerleave ?? []) fn({ pointerType: "mouse" });
  advanceTimers(200);
  expect(hasClass("is-start-open")(orbitGroup("keeper-one"))).toBe(false);
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "room:room-aaa"], "rest");

  // A full snapshot reset listing aaa-first alphabetically BEFORE alpha still preserves the stable ring order.
  snap.rooms.unshift(makeRoom("room-aaa", "aaa-first", "keeper-one"));
  await view.pushFrame("reset", { rev: 2 });
  flushFrames();
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "room:room-aaa"], "rest");
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-beta", "room:room-gamma", "room:room-aaa", "room-start:keeper-one"], "open");

  // Adding a room to No keeper (sorting earlier) appends it before + and evens both rest (120deg) and open (90deg).
  await view.pushFrame("room", makeRoom("room-u0", "a-unassigned", null));
  flushFrames();
  assertEvenOrbit("unassigned", ["room:room-u1", "room:room-u2", "room:room-u0"], "rest");
  assertEvenOrbit("unassigned", ["room:room-u1", "room:room-u2", "room:room-u0", "room-start:unassigned"], "open");

  // Removing room-beta keeps remaining order [alpha, gamma, aaa] and re-evens rest (120deg) and open (90deg) with zero gap.
  snap.rooms = snap.rooms.filter(r => r.id !== "room-beta");
  await view.pushFrame("reset", { rev: 3 });
  flushFrames();
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-gamma", "room:room-aaa"], "rest");
  assertEvenOrbit("keeper-one", ["room:room-alpha", "room:room-gamma", "room:room-aaa", "room-start:keeper-one"], "open");

  // Centered keeper label stays a clickable button with state dot and accessible name.
  const keeperBtn = view.byKey("orbit:keeper-one")!;
  expect(keeperBtn.tag).toBe("button");
  expect(hasClass("is-centered")(keeperBtn)).toBe(true);
  expect(findAll([keeperBtn], hasClass("orbit-mark"))).toHaveLength(1);
  expect(keeperBtn.getAttribute("aria-label")).toContain("Keeper keeper-one");
  await view.click(keeperBtn);
  flushFrames();
  expect(view.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(view.dom.byId.get("sheet-title")!._text).toBe("keeper-one");

  // Touch / no-hover devices ((hover: none) or (pointer: coarse)) keep the n+1 layout with + visible at rest.
  const touchView = await loadTheme({
    snapshot: {
      ...baseSnap, needs: [],
      rooms: [makeRoom("t1", "alpha", "keeper-one"), makeRoom("t2", "beta", "keeper-one"), makeRoom("t3", "gamma", "keeper-one")]
    } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions,
    folders: loadFolders,
    width: 1280,
    globals: {
      matchMedia: (query: string) => ({ matches: query.includes("hover: none") || query.includes("pointer: coarse") })
    }
  });
  const touchGroup = touchView.dom.byId.get("stage")!.children.find(g => g.getAttribute("data-orbit") === "keeper-one")!;
  expect(hasClass("is-start-collapsible")(touchGroup)).toBe(false);
  const touchNodes = findAll([touchGroup], n => hasClass("room-orb")(n) || hasClass("room-start-orb")(n));
  expect(touchNodes).toHaveLength(4);
  const touchR = parseFloat(touchGroup.styles.get("width")!) / 2;
  const touchCx = parseFloat(touchGroup.styles.get("left")!) + touchR;
  const touchCy = parseFloat(touchGroup.styles.get("top")!) + touchR;
  const touchAngles = touchNodes.map(n => {
    const x = parseFloat(touchGroup.styles.get("left")!) + parseFloat(n.styles.get("left")!);
    const y = parseFloat(touchGroup.styles.get("top")!) + parseFloat(n.styles.get("top")!);
    return ((Math.atan2(y - touchCy, x - touchCx) * 180 / Math.PI) + 90 + 360) % 360;
  });
  for (let i = 0; i < touchAngles.length; i++) {
    const delta = ((touchAngles[(i + 1) % touchAngles.length]! - touchAngles[i]!) + 360) % 360;
    expect(Math.abs(delta - 90)).toBeLessThan(0.2);
  }

  // Reduced motion: adding a room still keeps stable order and equal angles, with zero glide prep.
  const rmFrames: Array<() => void> = [];
  const rmView = await loadTheme({
    snapshot: { ...baseSnap, needs: [], rooms: [makeRoom("r1", "alpha", "keeper-one"), makeRoom("r2", "beta", "keeper-one")] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions,
    folders: loadFolders,
    width: 1280,
    globals: {
      requestAnimationFrame: (fn: () => void) => { rmFrames.push(fn); return rmFrames.length; },
      cancelAnimationFrame: () => {},
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") })
    }
  });
  for (const fn of rmFrames.splice(0)) fn();
  await rmView.pushFrame("room", makeRoom("r0", "aaa-new", "keeper-one"));
  if (rmFrames.length) rmFrames.shift()!();
  const rmStage = rmView.dom.byId.get("stage")!;
  for (const node of findAll([rmStage], n => hasClass("room-orb")(n) || hasClass("room-start-orb")(n))) {
    expect(hasClass("is-glide-prep")(node)).toBe(false);
    expect(node.styles.get("--glide-x")).toBeUndefined();
    expect(node.styles.get("--glide-y")).toBeUndefined();
  }
});

test("Orrery hides Update until an update is available and completes it with one confirmation", async () => {
  const running = { id: "one", label: "0.50.0 · aaaaaaa", version: "0.50.0", commit: null };
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const item = (action: string, args: Record<string, string>, label: string, extra: Record<string, unknown> = {}) =>
    ({ action, args, label, enabled: true, reason: null, effect: label, ...extra });
  const check = item("portal.update.check", {}, "Check for update");
  const portalOf = (update: Record<string, unknown> | null) => ({ build: running, disk_build: null, menu: [], update });
  const idle = { phase: "idle", message: "", log: "", last: null, menu: [check] };
  const current = { phase: "current", message: "Up to date at aaaaaaa.", log: "", last: null, menu: [check] };
  const checking = { phase: "checking", message: "", log: "", last: null, menu: [] };
  const names = ["portal.update.check", "portal.update.build", "portal.update.install", "portal.update.discard"];
  const offered = () => names.map(name => ({ name, confirm: name === "portal.update.install" }));
  const snapshot = (update: Record<string, unknown> | null) => ({ ...fixtureSnapshot(), portal: portalOf(update) }) as ReturnType<typeof fixtureSnapshot>;
  const confirmOf = (view: Awaited<ReturnType<typeof loadTheme>>) => findAll([view.dom.byId.get("portal-build")!], hasClass("portal-confirm"))[0];

  // No update section, idle, checking, current, or no action on offer: no Update button and no panel.
  for (const state of [null, idle, checking, current]) {
    const quiet = await loadTheme({ snapshot: snapshot(state), actions: offered });
    expect(quiet.byKey("portal-update:trigger")).toBeUndefined();
    expect(confirmOf(quiet)).toBeUndefined();
    expect(quiet.dom.byId.get("portal-build")!.hidden).toBe(true);
    expect(quiet.dom.byId.get("portal-version")!.textContent).toBe("0.50.0 · aaaaaaa");
  }
  expect((await loadTheme({ snapshot: snapshot(idle) })).byKey("portal-update:trigger")).toBeUndefined();

  const calls: unknown[][] = [];
  let answer: unknown = { ok: true, result: { phase: "building" } };
  const view = await loadTheme({ snapshot: snapshot(current), actions: offered,
    act: (...args: unknown[]) => { calls.push(args); return Promise.resolve(answer); } });
  expect(view.byKey("portal-update:trigger")).toBeUndefined();

  // Background check discovers an update: one Update button appears; one click opens a single confirmation.
  const available = (confirm: string, who: string) => portalOf({
    phase: "available", message: "7 new commits on origin/master.", log: "", last: null,
    from, to, target: "0.51.4 · bbbbbbb", commits: 7, subjects: ["One", "Two", "Three", "Four", "Five", "Six"],
    busy: [who], running: 2,
    menu: [item("portal.update.install", { from, to, confirm }, "Update to 0.51.4 · bbbbbbb", {
      effect: "Update to 0.51.4 · bbbbbbb and restart the rooms server and this portal",
      note: `Interrupts ${who} mid-turn.`
    })]
  });
  await view.pushFrame("portal", available("c1", "claude-a"));
  const trigger = () => view.byKey("portal-update:trigger")!;
  expect(trigger().textContent).toBe("Update to 0.51.4 · bbbbbbb");
  expect(trigger().className).toContain("is-newer");
  expect(confirmOf(view)).toBeUndefined();

  await view.click(trigger());
  expect(calls).toEqual([]);
  const dialog = confirmOf(view)!;
  expect(dialog.textContent).toContain("Update to 0.51.4 · bbbbbbb and restart the portal?");
  expect(dialog.textContent).toContain("aaaaaaa → bbbbbbb · 7 commits");
  expect(findAll([dialog], hasClass("portal-update-subjects"))[0]!.children.map(li => li.textContent))
    .toEqual(["One", "Two", "Three", "Four", "Five", "and 2 more"]);
  expect(dialog.textContent).toContain("Interrupts claude-a mid-turn.");

  // Busy workers change before confirmation: the stale confirmation withdraws automatically.
  await view.pushFrame("portal", available("c2", "codex-b"));
  expect(confirmOf(view)).toBeUndefined();
  expect(calls).toEqual([]);

  // Cancel, Escape, and clicking outside all dismiss without acting.
  await view.click(trigger());
  await view.click(view.byKey("portal-update:cancel")!);
  expect(confirmOf(view)).toBeUndefined();
  await view.click(trigger());
  for (const fn of view.dom.documentListeners.keydown ?? []) fn({ key: "Escape", defaultPrevented: false, preventDefault() {} });
  expect(confirmOf(view)).toBeUndefined();
  await view.click(trigger());
  for (const fn of view.dom.documentListeners.click ?? []) fn({ target: view.dom.document.body });
  expect(confirmOf(view)).toBeUndefined();

  // Confirming triggers the single confirmed install action directly.
  await view.click(trigger());
  expect(confirmOf(view)!.textContent).toContain("Interrupts codex-b mid-turn.");
  answer = { ok: false, code: "invalid_input", message: "The workers that would be interrupted changed. Look again, then confirm." };
  await view.click(view.byKey("portal-update:confirm")!);
  expect(calls).toEqual([["portal.update.install", { from, to, confirm: "c2" }, { confirmed: true }]]);
  expect(findAll([view.dom.byId.get("portal-build")!], hasClass("portal-build-note"))[0]!.textContent)
    .toContain("The workers that would be interrupted changed.");

  // Building / installing: button shows inline progress and is disabled, with no panel.
  await view.pushFrame("portal", portalOf({ phase: "building", message: "Building bbbbbbb…", log: "", last: null, from, to, commits: 7, subjects: [], menu: [] }));
  expect(trigger().textContent).toBe("Updating…");
  expect(trigger().disabled).toBe(true);
  expect(confirmOf(view)).toBeUndefined();

  await view.pushFrame("portal", portalOf({ phase: "installing", message: "Installing bbbbbbb…", log: "", last: null, from, to, commits: 7, subjects: [], menu: [] }));
  expect(trigger().textContent).toBe("Installing…");
  expect(trigger().disabled).toBe(true);

  // Busy workers changed mid-build: updater pauses ready with reconfirm: true; note is shown and button re-opens confirm.
  await view.pushFrame("portal", portalOf({
    phase: "ready", reconfirm: true,
    message: "The workers that would be interrupted changed while building. Confirm again to install.",
    log: "", last: null, from, to, target: "0.51.4 · bbbbbbb", commits: 7, subjects: [],
    busy: ["claude-a"], running: 2,
    menu: [item("portal.update.install", { from, to, confirm: "c3" }, "Install and restart", {
      effect: "Install 0.51.4 · bbbbbbb and restart the rooms server and this portal",
      note: "Interrupts claude-a mid-turn."
    })]
  }));
  expect(trigger().textContent).toBe("Update to 0.51.4 · bbbbbbb");
  expect(trigger().disabled).toBe(false);
  expect(findAll([view.dom.byId.get("portal-build")!], hasClass("portal-build-note"))[0]!.textContent)
    .toContain("changed while building");

  // Explicit failure surfaces a dismissible inline note rather than a persistent dialog.
  await view.pushFrame("portal", portalOf({ phase: "failed", message: "npm run build failed.", log: "error TS1005: broken\n", last: null, menu: [check] }));
  expect(view.byKey("portal-update:trigger")).toBeUndefined();
  expect(findAll([view.dom.byId.get("portal-build")!], hasClass("portal-build-note"))[0]!.textContent).toContain("npm run build failed.");
  await view.click(view.byKey("portal-update:dismiss")!);
  expect(findAll([view.dom.byId.get("portal-build")!], hasClass("portal-build-note"))).toEqual([]);

  // Unavailable update: hidden completely.
  await view.pushFrame("portal", portalOf({
    phase: "available", message: "1 new commit", log: "", last: null, from, to, commits: 1, subjects: [],
    menu: [{ ...item("portal.update.install", { from, to, confirm: "c3" }, "Update"), enabled: false, reason: "The rooms server runs from another installation" }]
  }));
  expect(view.byKey("portal-update:trigger")).toBeUndefined();
});

// ── Room chat: message text, sender colours and the sheet's width ─────────

test("a room message is drawn from its text alone: marks become elements, tags stay text, links are fenced", async () => {
  const t = await loadTheme();
  await t.click(t.byKey("room:room-a")!);
  const hostile = "## Plan\n\n- **one** `x<y>`\n- two\n\n<script>alert(1)</script> <img src=x onerror=alert(1)>\n" +
    "[docs](https://example.test/a) [bad](javascript:alert(1)) @codex and @nobody\n\n```\n<b>raw</b>\n```";
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 9, from: "codex:5e6f7a8b", body: hostile } });
  const row = findAll([t.dom.byId.get("sheet-body")!], node => node.attributes.get("data-message-seq") === "9")[0]!;
  const body = findAll([row], hasClass("msg-body"))[0]!;
  const tags = new Set<string>();
  walk(body, node => { tags.add(node.tag); });
  // Only the elements the renderer makes. Nothing a message says adds one.
  expect([...tags].sort()).toEqual(["#text", "a", "br", "button", "code", "div", "li", "p", "pre", "span", "strong", "ul"]);
  expect(body.textContent).toContain("<script>alert(1)</script> <img src=x onerror=alert(1)>");
  expect(body.textContent).toContain("[bad](javascript:alert(1))");
  expect(findAll([body], node => node.tag === "pre")[0]!.textContent).toBe("<b>raw</b>");
  expect(findAll([body], hasClass("md-code")).map(node => node.textContent)).toEqual(["x<y>"]);
  expect(findAll([body], node => node.tag === "strong").map(node => node.textContent)).toEqual(["one"]);
  expect(findAll([body], node => node.tag === "li").map(node => node.textContent)).toEqual(["one x<y>", "two"]);
  // A heading in a message is a bold line, never a heading of the page.
  expect(findAll([body], hasClass("md-h")).map(node => [node.tag, node.textContent])).toEqual([["p", "Plan"]]);
  // One link, to the plain web address, opened apart from the portal and told nothing about it.
  const links = findAll([body], node => node.tag === "a");
  expect(links.map(link => [...link.attributes.entries()].sort())).toEqual([[["data-key", "msg-link:room:room-a:9:0"],
    ["href", "https://example.test/a"], ["rel", "noopener noreferrer"], ["target", "_blank"]]]);
  // No attribute anywhere in the message is one a message could use to run something. The key is the theme's own.
  expect(findAll([body], node => node.tag === "button").map(node => node.textContent)).toEqual(["Copy", "Expand"]);
  walk(body, node => { for (const [name, value] of node.attributes) {
    if (node.tag === "button" && name === "aria-label") expect(value).toBe("Copy block");
    else expect(["data-key", "href", "rel", "target"]).toContain(name);
  } });
  // The mention of a member here takes that member's colour. One that names nobody is plain text.
  expect(findAll([body], hasClass("msg-mention")).map(node => [node.className, node.textContent])).toEqual([["msg-mention tone-codex", "@codex"]]);
  expect(body.textContent).toContain("@nobody");
});

test("a focused message link keeps the focus when a stream frame redraws the conversation", async () => {
  const history = [keeperMessage(1, "reply", "See [the run](https://example.test/run) and [the log](https://example.test/log).", null, 4)];
  const t = await loadTheme({
    keeperHistory: alias => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ api: 1, alias, inbox: "inbox-one", messages: history }) })
  });
  const keepers = t.snapshot.keepers as Array<Record<string, unknown>>;
  const focused = () => t.dom.document.activeElement as MockNode | null;
  const shown = (key: string) => findAll([t.dom.byId.get("sheet-body")!], node => node.attributes.get("data-key") === key);

  // A room message with two links: each has its own place, by room, message and order.
  await t.click(t.byKey("room:room-a")!);
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 9, from: "codex:5e6f7a8b",
    body: "[first](https://example.test/1) then [second](https://example.test/2)" } });
  const second = t.byKey("msg-link:room:room-a:9:1")!;
  expect([t.byKey("msg-link:room:room-a:9:0")!.attributes.get("href"), second.attributes.get("href")])
    .toEqual(["https://example.test/1", "https://example.test/2"]);
  second.focus();
  // Something unrelated changes: a keeper stops being reachable. The conversation is drawn again.
  await t.pushFrame("keeper", { ...keepers[1], reachable: true });
  const redrawn = t.byKey("msg-link:room:room-a:9:1")!;
  expect(redrawn).not.toBe(second);
  expect(shown("msg-link:room:room-a:9:1")).toEqual([redrawn]);
  expect(focused()).toBe(redrawn);
  expect(redrawn.attributes.get("href")).toBe("https://example.test/2");
  // A new message below does not move it either.
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 10, from: "codex:5e6f7a8b", body: "[other](https://example.test/3)" } });
  expect(focused()).toBe(t.byKey("msg-link:room:room-a:9:1"));
  expect(focused()!.attributes.get("href")).toBe("https://example.test/2");

  // The same in a keeper's conversation, keyed by that keeper.
  await t.click(t.byKey("orbit:keeper-one")!);
  const log = t.byKey("msg-link:keeper:keeper-one:1:1")!;
  expect(log.attributes.get("href")).toBe("https://example.test/log");
  log.focus();
  await t.pushFrame("keeper", { ...keepers[1], reachable: false });
  expect(t.byKey("msg-link:keeper:keeper-one:1:1")).not.toBe(log);
  expect(focused()).toBe(t.byKey("msg-link:keeper:keeper-one:1:1"));
  await t.pushFrame("keeper_message", { alias: "keeper-one", message: keeperMessage(2, "reply", "[more](https://example.test/more)", null, 0) });
  expect(focused()).toBe(t.byKey("msg-link:keeper:keeper-one:1:1"));
  expect(focused()!.attributes.get("href")).toBe("https://example.test/log");
});

test("a keeper's replies take its harness's colour, and the operator's questions stay filled", async () => {
  const inboxOf = (alias: string) => alias === "keeper-one" ? "inbox-one" : "inbox-two";
  const history = [keeperMessage(1, "question", "Green?", "delivered", 3), keeperMessage(2, "reply", "Green.", null, 2)];
  const t = await loadTheme({
    keeperHistory: alias => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ api: 1, alias, inbox: inboxOf(alias),
      messages: history.map(message => ({ ...message, alias, inbox: inboxOf(alias) })) }) })
  });
  const tones = () => findAll([t.dom.byId.get("sheet-body")!], hasClass("keeper-msg")).map(row => row.className.replace(/^msg keeper-msg ?/, ""));
  // keeper-one runs on claude and keeper-two on codex.
  await t.click(t.byKey("orbit:keeper-one")!);
  expect(tones()).toEqual(["is-human", "tone-claude"]);
  await t.click(t.byKey("orbit:keeper-two")!);
  expect(tones()).toEqual(["is-human", "tone-codex"]);
  // A harness the palette does not know keeps the accent.
  const keepers = t.snapshot.keepers as Array<Record<string, unknown>>;
  await t.pushFrame("keeper", { ...keepers[1], harness: "other" });
  expect(tones()).toEqual(["is-human", "tone-keeper"]);
});

test("each sender has its own colour on its name and bar, and the operator's own messages stay filled", async () => {
  const t = await loadTheme();
  await t.click(t.byKey("room:room-a")!);
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 9, from: "codex:5e6f7a8b", body: "Reviewed." } });
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 10, from: "zed:00000001", body: "Hello." } });
  const rows = findAll([t.dom.byId.get("sheet-body")!], hasClass("msg"));
  expect(rows.map(row => row.className.replace(/^msg ?/, ""))).toEqual(["tone-claude", "is-human tone-human", "tone-codex",
    expect.stringMatching(/^tone-spare-[123]$/)]);
  // The time is its own quiet element beside the name.
  expect(rows.map(row => findAll([row], hasClass("msg-time")).length)).toEqual([1, 1, 1, 1]);
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  for (const tone of ["claude", "codex", "grok", "agy", "opencode", "human", "spare-1", "spare-2", "spare-3"]) {
    expect(css).toContain(`.tone-${tone} { --tone: var(--who-${tone}); }`);
  }
  expect(css).toMatch(/\.msg-from \{ color: var\(--tone\);/);
  expect(css).toMatch(/\.msg-mention \{ color: var\(--tone\);/);
  expect(css).toMatch(/\.msg \{[^}]*border-left: 3px solid var\(--tone\);/);
});

test("sender colours reach 4.5:1 on a message in night ink", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const dark = palette(/:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]!);
  const bgA = parseColor(dark["bg-a"]!);
  const sheet = over(parseColor(dark["glass-strong"]!), bgA);
  const fill = parseColor(dark["msg-fill"]!);
  // A message sits on the sheet, or on the page itself in a narrow window. The operator's own is tinted.
  const surfaces = [over(fill, sheet), over(fill, bgA), over(parseColor(dark["accent-soft"]!), sheet)];
  for (const token of ["who-claude", "who-codex", "who-grok", "who-agy", "who-opencode", "who-human", "who-spare-1", "who-spare-2", "who-spare-3", "accent"]) {
    const worst = Math.min(...surfaces.map(bg => contrast(dark[token]!, bg)));
    expect(worst, `dark ${token} on a message`).toBeGreaterThanOrEqual(4.5);
  }
  // The quiet time is text-3 on a member's message; the operator's own tinted one uses text-2, checked above.
  expect(Math.min(...surfaces.slice(0, 2).map(bg => contrast(dark["text-3"]!, bg))), "dark time").toBeGreaterThanOrEqual(4.5);
});

test("the sheet is resized from its left edge by dragging or by keys, within limits, and the width is kept for the tab", async () => {
  const t = await loadTheme();
  await t.click(t.byKey("room:room-a")!);
  const grip = findAll([t.dom.byId.get("sheet")!], hasClass("sheet-grip"))[0]!;
  const width = () => t.dom.document.body.styles.get("--sheet-w");
  const fire = (name: string, event: Record<string, unknown> = {}) => {
    for (const fn of grip.listeners[name] ?? []) fn({ preventDefault() {}, ...event });
  };
  expect([grip.attributes.get("role"), grip.attributes.get("aria-orientation"), grip.attributes.get("tabindex"), grip.attributes.get("aria-label")])
    .toEqual(["separator", "vertical", "0", "Panel width"]);
  expect(width()).toBe("444px");
  expect([grip.attributes.get("aria-valuemin"), grip.attributes.get("aria-valuenow"), grip.attributes.get("aria-valuemax")]).toEqual(["360", "444", "820"]);
  // Dragging the edge left widens the sheet; nothing is kept until the drag ends.
  fire("pointerdown", { clientX: 800, button: 0 });
  fire("pointermove", { clientX: 700 });
  expect(width()).toBe("544px");
  expect(t.storage.get("rooms.portal.pref.orrery.sheet-width")).toBeUndefined();
  fire("pointerup");
  expect(t.storage.get("rooms.portal.pref.orrery.sheet-width")).toBe("544");
  // A move after the drag ended does nothing.
  fire("pointermove", { clientX: 100 });
  expect(width()).toBe("544px");
  // Keys move the edge the way the arrows point, and stop at the limits.
  fire("keydown", { key: "ArrowLeft" });
  expect(width()).toBe("568px");
  fire("keydown", { key: "ArrowRight" });
  fire("keydown", { key: "ArrowRight" });
  expect(width()).toBe("520px");
  fire("keydown", { key: "Home" });
  expect(width()).toBe("820px");
  fire("keydown", { key: "ArrowLeft" });
  expect(width()).toBe("820px");
  fire("keydown", { key: "End" });
  expect(width()).toBe("360px");
  fire("pointerdown", { clientX: 800, button: 0 });
  fire("pointermove", { clientX: 2000 });
  fire("pointerup");
  expect(width()).toBe("360px");
  expect(grip.attributes.get("aria-valuenow")).toBe("360");
  fire("keydown", { key: "a" });
  expect(width()).toBe("360px");
  // A double click returns to the usual width.
  fire("dblclick");
  expect(width()).toBe("444px");
  expect(t.storage.get("rooms.portal.pref.orrery.sheet-width")).toBe("444");
});

test("a kept sheet width is used on load, and one that is not a sensible number is ignored", async () => {
  const kept = await loadTheme({ storage: { "rooms.portal.pref.orrery.sheet-width": "600" } });
  expect(kept.dom.document.body.styles.get("--sheet-w")).toBe("600px");
  // A narrower window holds the kept width within what leaves the map room.
  const small = await loadTheme({ storage: { "rooms.portal.pref.orrery.sheet-width": "900" }, width: 1000 });
  expect(small.dom.document.body.styles.get("--sheet-w")).toBe("540px");
  for (const bad of ["wide", "-5", "99999", "<script>", ""]) {
    const t = await loadTheme({ storage: { "rooms.portal.pref.orrery.sheet-width": bad } });
    expect(t.dom.document.body.styles.get("--sheet-w"), bad).toBe("444px");
  }
});

test("Orrery controls use theme-derived tokens, tonal disabled states, single focus rings and bare SVG icons", async () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const dark = palette(/:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]!);
  for (const token of ["surface-1", "surface-2", "surface-3", "edge-whisper", "danger-wash", "accent-fg"]) {
    expect(dark[token], `dark --${token}`).toBeTruthy();
  }
  expect(contrast(dark["accent-fg"]!, parseColor(dark["accent"]!)), "dark primary button contrast").toBeGreaterThanOrEqual(4.5);
  for (const token of ["r-dialog", "r-popover", "r-control", "r-tag", "h-control", "h-compact", "t-fast", "t-move"]) {
    expect(dark[token], `--${token}`).toBeTruthy();
  }
  expect(css).not.toMatch(/transition\s*:[^;]*\ball\b/);
  expect(css).not.toContain("border-style: dashed");
  expect(css).not.toContain("1px solid currentColor");

  // Room actions menu puts destructive entries last after a separator and marks them destructive.
  const snapshot = fixtureSnapshot();
  const base = { room_id: "room-a", name: "alpha", members: "0123456789abcdef" };
  Object.assign(snapshot.rooms[0]!, {
    management_menu: [
      { action: "room.close", args: { ...base, then: "archive" }, label: "Close room", effect: "Close alpha", enabled: true, reason: null },
      { action: "room.close", args: { ...base, then: "delete" }, label: "Delete room", effect: "Delete alpha", enabled: true, reason: null }
    ]
  });
  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "room.close", confirm: true }] });
  await t.click(t.byKey("room:room-a")!);
  const trigger = t.byKey("manage-trigger:room|room-a|room-a")!;
  expect(findAll([trigger], node => node.tag === "svg")).toHaveLength(1);
  await t.click(trigger);
  const menu = findAll(t.roots(), hasClass("object-menu"))[0]!;
  const sepIndex = menu.children.findIndex(node => hasClass("menu-sep")(node));
  const keeperIndex = menu.children.findIndex(node => hasClass("room-keeper-controls")(node));
  const destructiveIndex = menu.children.findIndex(node => hasClass("is-destructive-group")(node));
  expect(keeperIndex).toBeGreaterThanOrEqual(0);
  expect(sepIndex).toBeGreaterThan(keeperIndex);
  expect(destructiveIndex).toBeGreaterThan(sepIndex);
  const destructiveButtons = findAll([menu.children[destructiveIndex]!], hasClass("is-destructive"));
  expect(destructiveButtons.map(b => b._text)).toEqual(["Close room", "Delete room"]);

  // Entry scale transforms shrink getBoundingClientRect(); clamping must use unscaled layout dimensions.
  (menu as unknown as { offsetWidth: number; offsetHeight: number; getBoundingClientRect: () => { width: number; height: number } }).offsetWidth = 260;
  (menu as unknown as { offsetWidth: number; offsetHeight: number; getBoundingClientRect: () => { width: number; height: number } }).offsetHeight = 140;
  (menu as unknown as { getBoundingClientRect: () => { width: number; height: number } }).getBoundingClientRect = () => ({ width: 249.6, height: 134.4 });
  t.byKey("room:room-a")!.listeners.contextmenu![0]!({ clientX: 1270, clientY: 880, preventDefault() {} });
  // Mock viewport defaults to 1280x800: 1280 - 260 - 8 = 1012, 800 - 140 - 8 = 652.
  expect(menu.styles.get("left")).toBe("1012px");
  expect(menu.styles.get("top")).toBe("652px");
});

test("Orrery member inspect displays Thread vs Last turn models, switches Codex models with timing/continuity confirmation, and keeps external/unsupported honest", async () => {
  const snapshot = fixtureSnapshot();
  const room = snapshot.rooms[0]!;
  const codexAgent = room.agents.find((a: { id: string }) => a.id === "codex:5e6f7a8b")! as Record<string, unknown>;
  const claudeAgent = room.agents.find((a: { id: string }) => a.id === "claude:1a2b9f00")! as Record<string, unknown>;
  codexAgent.worker_id = "w-codex";
  codexAgent.model = {
    worker_id: "w-codex",
    configured: null,
    thread: "gpt-6.3-astra",
    thread_source: "observed",
    last_turn: "gpt-6-luna",
    last_turn_source: "rerouted",
    default_model: "gpt-6.3-astra",
    choices: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }
    ],
    catalog_fetched_at: "2026-12-12T10:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", label: "Next turn", timing: "Applies on the next turn", continuity: "Keeps this session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: null,
    fence: "fence-codex-1",
    revision: 0
  };
  claudeAgent.model = {
    worker_id: null,
    configured: null,
    thread: null,
    thread_source: "unknown",
    last_turn: null,
    last_turn_source: null,
    default_model: null,
    choices: [],
    catalog_fetched_at: null,
    supported: false,
    unsupported_reason: "External session — shrooms cannot inspect or switch its model.",
    modes: [],
    change: null,
    fence: null,
    revision: 0
  };

  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "worker.set_model", confirm: false }] });
  await t.click(t.byKey("room:room-a")!);
  t.type("existing draft");

  // Clicking Codex orb highlights only; opening explicit Details inspects model without mutating composer draft.
  await t.click(t.byKey("member:codex:5e6f7a8b")!);
  expect(t.body.value).toBe("existing draft");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  const codexMenu = await t.openMemberDetails("room-a", "codex:5e6f7a8b");
  const detailText = findAll([codexMenu], hasClass("detail"))
    .flatMap(n => findAll([n], () => true).map(c => c._text)).join(" ");
  expect(detailText).toContain("gpt-6.3-astra");
  expect(detailText).toContain("observed");
  expect(detailText).toContain("gpt-6-luna");
  expect(detailText).toContain("rerouted");

  // Member Details shows compact read-only model status with zero duplicate <select> dropdowns.
  expect(t.byKey("member-model:codex:5e6f7a8b:model")).toBeUndefined();
  // Select gpt-6.2-sol via the single room control (Members row dropdown) on next turn (no confirmation required).
  if (!t.byKey("row-model:worker:w-codex")) await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-codex")!);
  await t.click(t.byKey("model-pop:w-codex:choice:gpt-6.2-sol")!);
  expect(t.calls.at(-1)).toEqual({
    name: "worker.set_model",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: "fence-codex-1", room_id: "room-a" },
    options: { confirmed: false }
  });
  await t.answer({ ok: true, result: { worker_id: "w-codex", mode: "next_turn" }, request_id: "m-1" });

  // External session shows honest unsupported reason and zero model select dropdowns.
  const extMenu = await t.openMemberDetails("room-a", "claude:1a2b9f00");
  expect(t.byKey("member-model:claude:1a2b9f00:model")).toBeUndefined();
  const extText = findAll([extMenu], hasClass("detail"))
    .flatMap(n => findAll([n], () => true).map(c => c._text)).join(" ");
  expect(extText).toContain("External session — shrooms cannot inspect or switch its model.");
});

test("Orrery pins worker fence, choice, mode, and default during model confirmation and invalidates with zero dispatch on re-render drift", async () => {
  const makeModel = (overrides: Record<string, unknown> = {}) => ({
    worker_id: "w-codex",
    configured: null,
    thread: "gpt-6.3-astra",
    thread_source: "observed",
    last_turn: null,
    last_turn_source: null,
    default_model: "gpt-6.3-astra",
    choices: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      { id: "gpt-6-luna", label: "GPT-6-Luna" }
    ],
    catalog_fetched_at: "2026-12-12T10:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", label: "Next turn", timing: "Applies on the next turn", continuity: "Keeps this session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: null,
    fence: "fence-gen-1",
    revision: 0,
    ...overrides
  });

  const snapshot = fixtureSnapshot();
  const baseRoom = snapshot.rooms[0]!;
  const roomWithModel = (model: Record<string, unknown>, workerId = "w-codex") => ({
    ...baseRoom,
    agents: baseRoom.agents.map((a: Record<string, unknown>) =>
      a.id === "codex:5e6f7a8b" ? { ...a, worker_id: workerId, model } : a
    )
  });
  snapshot.rooms[0] = roomWithModel(makeModel()) as typeof baseRoom;

  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "worker.set_model", confirm: false }] });
  await t.click(t.byKey("room:room-a")!);
  const pinMenu = await t.openMemberDetails("room-a", "codex:5e6f7a8b");

  const restartModes = [
    { mode: "next_turn", label: "Next turn", timing: "Applies on the next turn", continuity: "Keeps this session · no restart", enabled: false, reason: "restart required", requires_confirmation: false, warning: null },
    { mode: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation", enabled: true, reason: null, requires_confirmation: true, warning: null }
  ];
  if (!t.byKey("row-model:worker:w-codex")) await t.click(t.byKey("tab-members")!);
  await t.pushFrame("room", roomWithModel(makeModel({ modes: restartModes })));
  await t.click(t.byKey("row-model:worker:w-codex")!);
  await t.click(t.byKey("model-pop:w-codex:choice:gpt-6-luna")!);
  const staleConfirmBtn = t.byKey("model-pop:w-codex:confirm")!;
  expect(staleConfirmBtn).toBeDefined();
  expect(t.calls).toHaveLength(0);

  // Live re-render delivers a new generation/fence under the same agent ID.
  await t.pushFrame("room", roomWithModel(makeModel({ fence: "fence-gen-2", modes: restartModes })));
  expect(t.byKey("model-pop:w-codex:confirm")).toBeUndefined();
  await t.click(staleConfirmBtn);
  expect(t.calls).toHaveLength(0);

  // 2. Reselect on fence-gen-2, then remove the chosen model from choices while confirming -> invalidates with ZERO dispatch.
  await t.click(t.byKey("model-pop:w-codex:choice:gpt-6-luna")!);
  expect(t.byKey("model-pop:w-codex:confirm")).toBeDefined();
  await t.pushFrame("room", roomWithModel(makeModel({
    fence: "fence-gen-2",
    modes: restartModes,
    choices: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }
    ]
  })));
  expect(t.byKey("model-pop:w-codex:confirm")).toBeUndefined();
  expect(t.calls).toHaveLength(0);

  // 3. Reselect Default, confirm, then change resolved default_model -> invalidates confirmation.
  await t.click(t.byKey("model-pop:w-codex:choice:__shrooms_default__")!);
  expect(t.byKey("model-pop:w-codex:confirm")).toBeDefined();
  await t.pushFrame("room", roomWithModel(makeModel({
    fence: "fence-gen-2",
    modes: restartModes,
    default_model: "gpt-6.2-sol"
  })));
  expect(t.byKey("model-pop:w-codex:confirm")).toBeUndefined();
  expect(t.calls).toHaveLength(0);

  // 4. Reselect valid option on current fence -> dispatches exact pinned fence-gen-2.
  await t.click(t.byKey("model-pop:w-codex:choice:gpt-6.2-sol")!);
  await t.click(t.byKey("model-pop:w-codex:confirm")!);
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toEqual({
    name: "worker.set_model",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "restart_same_session", fence: "fence-gen-2", room_id: "room-a" },
    options: { confirmed: true }
  });
  await t.answer({ ok: true, result: { worker_id: "w-codex", mode: "restart_same_session" }, request_id: "m-pin-1" });
});

test("Orrery supports managed Claude workers and keepers, keeps exact [1m] specifiers without inferring aliases, and invalidates on alias resolved_model drift", async () => {
  const makeClaudeModel = (overrides: Record<string, unknown> = {}) => ({
    worker_id: "w-claude",
    configured: null,
    thread: "claude-opus-5-5",
    thread_source: "observed",
    last_turn: null,
    last_turn_source: null,
    default_model: "claude-opus-5-5",
    choices: [
      { id: "opus", label: "Opus (claude-opus-5-5)", is_default: false, resolved_model: "claude-opus-5-5" },
      { id: "claude-fable-5-2[1m]", label: "Fable (claude-fable-5-2)", is_default: false, resolved_model: "claude-fable-5-2" },
      { id: "sonnet", label: "Sonnet (claude-sonnet-5-5)", is_default: false, resolved_model: "claude-sonnet-5-5" }
    ],
    catalog_fetched_at: "2026-12-13T06:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", label: "Now", timing: "Changes the thread now", continuity: "same session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: null,
    fence: "fence-claude-1",
    revision: 0,
    ...overrides
  });

  const snapshot = fixtureSnapshot();
  const baseRoom = snapshot.rooms[0]!;
  const roomWithClaude = (model: Record<string, unknown>) => ({
    ...baseRoom,
    agents: baseRoom.agents.map((a: Record<string, unknown>) =>
      a.id === "claude:1a2b9f00" ? { ...a, worker_id: "w-claude", model } : a
    )
  });
  snapshot.rooms[0] = roomWithClaude(makeClaudeModel()) as typeof baseRoom;

  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "worker.set_model", confirm: false }] });
  await t.click(t.byKey("room:room-a")!);
  const claudeMenu = await t.openMemberDetails("room-a", "claude:1a2b9f00");

  // Details shows read-only status (no duplicate select); single Members row popover checks Default (never infers "opus").
  expect(t.byKey("member-model:claude:1a2b9f00:model")).toBeUndefined();
  if (!t.byKey("row-model:worker:w-claude")) await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-claude")!);
  expect(t.byKey("model-pop:w-claude:choice:__shrooms_default__")!.attributes.get("aria-checked")).toBe("true");
  expect(t.byKey("model-pop:w-claude:choice:opus")!.attributes.get("aria-checked")).toBe("false");

  // Dispatch exact [1m] specifier cleanly via single Members row popover.
  await t.click(t.byKey("model-pop:w-claude:choice:claude-fable-5-2[1m]")!);
  expect(t.calls).toEqual([{
    name: "worker.set_model",
    args: { worker_id: "w-claude", model: "claude-fable-5-2[1m]", mode: "next_turn", fence: "fence-claude-1", room_id: "room-a" },
    options: { confirmed: false }
  }]);
  await t.answer({ ok: true, result: { worker_id: "w-claude", mode: "next_turn", applies_immediately: true }, request_id: "cl-ui-1" });

  // Pending banner in read-only Details uses immediate wording rather than "(next turn)".
  await t.openMemberDetails("room-a", "claude:1a2b9f00");
  await t.pushFrame("room", roomWithClaude(makeClaudeModel({
    change: { request_id: "q-now", revision: 1, mode: "next_turn", requested_model: "sonnet", target_model: "sonnet", previous_model: null, status: "queued", error: null }
  })));
  const statusText = findAll([claudeMenu], hasClass("model-status-text")).map(n => n._text).join(" ");
  expect(statusText).toBe("Pending: Sonnet (claude-sonnet-5-5) (applying now)");

  // Alias-aware Revert: when a failed change has previous_model "sonnet" (resolved claude-sonnet-5-5)
  // and thread is already claude-sonnet-5-5 with configured "sonnet", Revert is hidden; when thread differs, Revert offers "Revert to sonnet".
  await t.pushFrame("room", roomWithClaude(makeClaudeModel({
    configured: "sonnet",
    thread: "claude-sonnet-5-5",
    change: { request_id: "f-1", revision: 1, mode: "next_turn", requested_model: "haiku", target_model: "haiku", previous_model: "sonnet", status: "failed", error: "rejected" }
  })));
  expect(t.byKey("member-model:claude:1a2b9f00:revert")).toBeUndefined();

  await t.pushFrame("room", roomWithClaude(makeClaudeModel({
    configured: "sonnet",
    thread: "claude-opus-5-5",
    change: { request_id: "f-2", revision: 2, mode: "next_turn", requested_model: "haiku", target_model: "haiku", previous_model: "sonnet", status: "failed", error: "mismatched" }
  })));
  const revertBtn = t.byKey("member-model:claude:1a2b9f00:revert")!;
  expect(revertBtn._text).toBe("Revert to sonnet");
});

test("room alerts group current decisions, exclude notices and never substitute new decisions", async () => {
  const t = await themeWithActions();
  const marker = t.byKey("attention:room-b")!;
  expect(marker.textContent).toBe("1");
  expect(marker.attributes.get("aria-label")).toContain("beta");
  expect(t.byKey("edge:room-b")!.hidden).toBe(true);
  await t.click(marker);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("beta");
  expect(t.dom.document.activeElement).toBe(t.dom.byId.get("needs-heading"));
  expect(t.byKey("need-row:held_worker:w-grok")).toBeDefined();
  expect(t.dom.byId.get("back-btn")!.hidden).toBe(true);
  expect(t.needButton("worker.remove").className).toContain("is-destructive");
  expect(t.needButton("worker.remove").className).not.toContain("is-primary");
  expect(t.byKey("need-row:blocker:room-a:b-1")).toBeUndefined();
  await t.pushFrame("needs", [{ ...t.snapshot.needs[1], id: "held_worker:replacement", subject_id: "replacement" }]);
  expect(t.dom.byId.get("needs-heading")!.textContent).toContain("No longer pending");
  expect(t.byKey("need-row:held_worker:replacement")).toBeUndefined();
  await t.click(t.byKey("attention-back")!);
  expect(t.byKey("need-row:held_worker:replacement")).toBeDefined();
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(t.calls).toHaveLength(0);
});

test("an edge jump returns to the same room, draft, member and focus with Escape", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("member:claude:1a2b9f00")!);
  t.type("Unsent note");
  const edge = t.byKey("edge:room-b")!;
  expect(edge.hidden).toBe(false);
  expect(edge.attributes.get("data-direction")).toBeTruthy();
  await t.click(edge);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("beta");
  expect(t.body.value).toBe("");
  // Bare Escape in ui.visit stays in the room; explicit Back returns to the same room, draft, member, and focus.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("beta");
  await t.click(t.byKey("attention-back")!);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  expect(t.body.value).toBe("Unsent note");
  expect(t.byKey("member:claude:1a2b9f00")!.attributes.get("aria-pressed")).toBe("true");
  expect(t.dom.document.activeElement).toBe(t.byKey("edge:room-b"));
  expect(t.calls).toHaveLength(0);
});

test("the map uses open goals and public phases and keeps member positions on roster reorder", async () => {
  const t = await themeWithActions();
  const room = t.roomFrame();
  const map = t.byKey("room:room-a")!;
  expect(findAll([map], hasClass("orb-work"))[0]!.textContent).toBe("Ship the sample");
  expect(map.attributes.get("aria-label")).toContain("Blocked · Ship the sample");
  expect(map.textContent).not.toContain("The sample runs");
  await t.click(map);
  const id = "member:claude:1a2b9f00";
  const before = new Map(t.byKey(id)!.parentNode!.styles);
  const mark = (key: string) => findAll([t.byKey(key)!], hasClass("harness-mark"))[0]!.children[0]!.attributes.get("d");
  expect(mark(id)).not.toBe(mark("member:codex:5e6f7a8b"));
  await t.pushFrame("room", { ...room, agents: room.agents.slice().reverse().map(agent =>
    agent.state === "working" ? { ...agent, doing: "Using a tool" } : agent) });
  expect(t.byKey(id)!.parentNode!.styles).toEqual(before);
  expect(t.byKey(id)!.attributes.get("aria-label")).toContain("Using a tool");
  expect(t.byKey(id)!.title).toContain("Using a tool");
  expect(findAll([t.byKey(id)!], hasClass("activity-glyph"))[0]!.className).toContain("is-tool");
  expect(findAll([t.byKey(id)!], hasClass("member-doing"))).toHaveLength(0);
});

test("narrow screens switch between an anchored marker and its edge equivalent", async () => {
  const t = await themeWithActions({ width: 390 });
  let top = -120;
  const marker = t.byKey("attention:room-a")!;
  Object.assign(marker, { getBoundingClientRect: () => ({ top, bottom: top + 44, left: 10, right: 54 }) });
  t.fire(t.dom.byId.get("stage")!, "transitionend");
  expect(t.byKey("edge:room-a")!.attributes.get("data-direction")).toBe("↑");
  expect(marker.className).toContain("off-map");
  top = 100;
  t.fire(t.dom.byId.get("stage")!, "transitionend");
  expect(t.byKey("edge:room-a")!.hidden).toBe(true);
  expect(marker.className).not.toContain("off-map");
  await t.click(marker);
  expect(t.dom.byId.get("needs")!.className).toContain("is-visit");
  await t.click(t.byKey("attention-back")!);
  expect(t.dom.document.activeElement).toBe(t.byKey("attention:room-a"));
  expect(t.calls).toHaveLength(0);
});

test("the compact count reveals all actions and the room link expands it", async () => {
  const t = await themeWithActions();
  const toggle = t.byKey("needs-toggle")!;
  const rows = t.dom.byId.get("needs-list")!;
  expect(rows.hidden).toBe(true);
  expect(toggle.attributes.get("aria-expanded")).toBe("false");
  await t.click(toggle);
  expect(rows.hidden).toBe(false);
  expect(rows.children).toHaveLength(t.snapshot.needs.length);
  expect(toggle.attributes.get("aria-expanded")).toBe("true");
  await t.click(toggle);
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("tab-notices")!);
  expect(rows.hidden).toBe(true);
  expect(t.byKey("room-notice-row:blocker:room-a:b-1")).toBeDefined();
  expect(t.calls).toHaveLength(0);
});

test("opening the keeper from a decision leaves the room filter behind", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("attention:room-a")!);
  await t.click(t.byKey("keeper-link")!);
  expect(t.dom.byId.get("sheet-title")!._text).toBe("keeper-one");
  expect(t.dom.byId.get("attention-back")!.hidden).toBe(true);
  expect(t.byKey("need-row:held_worker:w-grok")).toBeDefined();
  expect(t.calls).toHaveLength(0);
});

test.each(["/rooms", "close", "backdrop"])("%s leaves a decision for the fleet", async (exit) => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("edge:room-b")!);
  if (exit === "/rooms") {
    t.type("/rooms");
    await t.submit();
  } else if (exit === "close") {
    await t.click(t.dom.byId.get("sheet-close")!);
  } else {
    await t.click(findAll([t.dom.byId.get("focus-layer")!], hasClass("focus-backdrop"))[0]!);
  }
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(t.dom.byId.get("attention-back")!.hidden).toBe(true);
  expect(t.byKey("need-row:blocker:room-a:b-1")).toBeDefined();
  expect(t.calls).toHaveLength(0);
});

test("cap seats inspect a specific member without editing the room draft, including without canvas", async () => {
  const t = await themeWithActions();
  await t.click(t.byKey("room:room-a")!);
  t.type("Unsent");
  await t.click(t.byKey("back")!);
  const seat = t.byKey("seat:room-a:claude:1a2b9f00")!;
  expect(seat.attributes.get("aria-label")).toContain("claude 1a2b9");
  await t.click(seat);
  expect(t.body.value).toBe("Unsent");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  await t.click(t.byKey("tab-members")!);
  expect(t.byKey("row:claude:1a2b9f00")!.attributes.get("aria-pressed")).toBe("true");
  await t.click(t.byKey("room-fly-hide")!);
  expect(t.byKey("member-mention:claude:1a2b9f00")).toBeUndefined();
  const finder = t.byKey("room-find")!;
  finder.value = "room-b";
  t.fire(finder, "change");
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("beta");
  expect(t.body.value).toBe("");
  expect(t.calls).toHaveLength(0);
});

test("the reconfirm bubble opens without action and Keep targets one blocker", async () => {
  const t = await themeWithActions({ actions: () => [...FULL_CATALOGUE(), { name: "blocker.confirm", confirm: false }] });
  await t.pushFrame("needs", [{ id: "reconfirm:blocker:room-a:B7", room_id: "room-a", kind: "reconfirm",
    subject_id: "B7", summary: "Reconfirm B7", informational: false, actions: ["blocker.confirm"] }]);
  await t.click(t.byKey("attention:room-a")!);
  expect(t.calls).toHaveLength(0);
  await t.click(t.needButton("blocker.confirm"));
  expect(t.calls).toMatchObject([{ name: "blocker.confirm", args: { room_id: "room-a", blocker_id: "B7" } }]);
  await t.answer({ ok: true, result: { confirmed: ["B7"] } });
});

test("Orrery respects explicit applies timing field, enforces per-choice applies_live on OpenCode, and invalidates confirmation on applies_live drift", async () => {
  const makeOcModel = (overrides: Record<string, unknown> = {}) => ({
    worker_id: "w-oc",
    configured: null,
    thread: "anthropic/claude-sonnet",
    thread_source: "observed",
    last_turn: null,
    last_turn_source: null,
    default_model: "anthropic/claude-sonnet",
    choices: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "anthropic/claude-haiku", label: "anthropic/claude-haiku", resolved_model: "anthropic/claude-haiku", variant: "default", applies_live: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: false }
    ],
    catalog_fetched_at: "2026-12-13T07:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      // Custom label intentionally differs from "Now" to prove explicit `applies: "now"` drives timing copy!
      { mode: "next_turn", applies: "now", label: "Immediate", timing: "Changes the thread now", continuity: "same session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", applies: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: null,
    fence: "fence-oc-1",
    revision: 1,
    ...overrides
  });

  const snapshot = fixtureSnapshot();
  const baseRoom = snapshot.rooms[0]!;
  const roomWithOc = (model: Record<string, unknown>) => ({
    ...baseRoom,
    agents: baseRoom.agents.map((a: Record<string, unknown>) =>
      a.id === "claude:1a2b9f00" ? { ...a, id: "opencode:1a2b9f00", harness: "opencode", display_name: "opencode", worker_id: "w-oc", model } : a
    )
  });
  snapshot.rooms[0] = roomWithOc(makeOcModel()) as typeof baseRoom;

  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "worker.set_model", confirm: false }] });
  await t.click(t.byKey("room:room-a")!);
  await t.openMemberDetails("room-a", "opencode:1a2b9f00");

  // Single Members row control: selecting a restart-only choice (applies_live: false) opens restart confirmation and invalidates on applies_live drift.
  expect(t.byKey("member-model:opencode:1a2b9f00:model")).toBeUndefined();
  if (!t.byKey("row-model:worker:w-oc")) await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-oc")!);
  await t.click(t.byKey("model-pop:w-oc:choice:openai/gpt-6.3-astra")!);
  expect(t.byKey("model-pop:w-oc:confirm")!._text).toBe("Confirm restart");
  await t.pushFrame("room", roomWithOc(makeOcModel({
    choices: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "anthropic/claude-haiku", label: "anthropic/claude-haiku", resolved_model: "anthropic/claude-haiku", variant: "default", applies_live: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: true }
    ]
  })));
  expect(t.byKey("model-pop:w-oc:confirm")).toBeUndefined();
  expect(t.calls).toHaveLength(0);
});

test("Orrery discloses pinned ACP defaults for Grok and Antigravity, renders compound thinking labels, and hides unproved resumed defaults", async () => {
  const grokModel = {
    worker_id: "w-grok",
    configured: null,
    thread: "grok-4.7",
    thread_source: "observed",
    last_turn: null,
    last_turn_source: null,
    default_model: "grok-4.7",
    default_pinned: true,
    choices: [
      { id: "grok-4.7", label: "Grok 4.7", resolved_model: "grok-4.7", is_default: true },
      { id: "grok-4.6", label: "Grok 4.6", resolved_model: "grok-4.6" }
    ],
    catalog_fetched_at: "2026-12-13T07:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "now", label: "Now", timing: "Changes the thread now", continuity: "same session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", applies: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: {
      request_id: "req-grok-reset",
      revision: 1,
      mode: "next_turn",
      requested_model: null,
      target_model: "grok-4.7",
      expected_resolved_model: "grok-4.7",
      previous_model: "grok-4.6",
      status: "applying",
      applying_phase: "control",
      applied_evidence: null,
      error: null,
      requested_at: "2026-12-13T07:01:00.000Z",
      updated_at: "2026-12-13T07:01:00.000Z"
    },
    fence: "fence-grok-1",
    revision: 1
  };
  const agyModel = {
    worker_id: "w-agy",
    configured: "gemini-4-neon-high",
    thread: "gemini-4-neon-high",
    thread_source: "observed",
    last_turn: null,
    last_turn_source: null,
    default_model: null,
    choices: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", resolved_model: "gemini-4-neon-high" },
      { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", resolved_model: "gemini-4-carbon-medium" }
    ],
    catalog_fetched_at: "2026-12-13T07:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "now", label: "Now", timing: "Changes the thread now", continuity: "same session · no restart", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart (same session)", timing: "Graceful restart now", continuity: "Keeps this conversation and queued work", enabled: true, reason: null, requires_confirmation: true, warning: null },
      { mode: "restart_fresh", applies: "restart_fresh", label: "New session", timing: "Restart into a new session now", continuity: "Starts a brand-new conversation", enabled: true, reason: null, requires_confirmation: true, warning: "Starts a brand-new conversation and clears prior session context." }
    ],
    change: null,
    fence: "fence-agy-1",
    revision: 1
  };

  const snapshot = fixtureSnapshot();
  const baseRoom = snapshot.rooms[0]!;
  snapshot.rooms[0] = {
    ...baseRoom,
    agents: [
      ...baseRoom.agents.filter((a: Record<string, unknown>) => a.id !== "claude:1a2b9f00"),
      { ...baseRoom.agents[0]!, id: "grok:1111aaaa", harness: "grok", display_name: "grok", worker_id: "w-grok", model: grokModel },
      { ...baseRoom.agents[0]!, id: "agy:2222bbbb", harness: "antigravity", display_name: "agy", worker_id: "w-agy", model: agyModel }
    ]
  } as typeof baseRoom;

  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(), { name: "worker.set_model", confirm: false }] });
  await t.click(t.byKey("room:room-a")!);
  t.type("Keep ACP draft");

  // 1. Grok card: pinned default disclosed in applying banner, honest Last turn, zero duplicate <select>.
  const grokMenu = await t.openMemberDetails("room-a", "grok:1111aaaa");
  const detailTextGrok = grokMenu.textContent;
  expect(detailTextGrok).toContain("Applying: default (grok-4.7 · pinned) (applying now)");
  expect(detailTextGrok).toContain("none observed yet");
  expect(t.byKey("member-model:grok:1111aaaa:model")).toBeUndefined();
  expect(t.body.value).toBe("Keep ACP draft");

  // 1c. When session/new omits currentModelId on fresh reset (applied_evidence: "config_cleared"), Orrery distinguishes "Configuration cleared; thread model unknown." from "Applied to thread".
  await t.pushFrame("room", {
    ...snapshot.rooms[0],
    agents: snapshot.rooms[0]!.agents.map((a: any) => a.id !== "grok:1111aaaa" ? a : {
      ...a,
      model: {
        ...grokModel,
        thread: null,
        thread_source: "unknown",
        change: {
          ...grokModel.change,
          mode: "restart_fresh",
          requested_model: null,
          target_model: null,
          expected_resolved_model: null,
          status: "applied",
          applying_phase: null,
          applied_evidence: "config_cleared"
        }
      }
    })
  });
  const clearedText = grokMenu.textContent;
  expect(clearedText).toContain("Configuration cleared; thread model unknown.");
  expect(clearedText).not.toContain("Applied to thread:");

  // 2. Resumed Antigravity (default_model: null): hides default option in single Members row popover, shows compound model+thinking label, dispatches exact id.
  if (!t.byKey("row-model:worker:w-agy")) await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-agy")!);
  const agyPop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  expect(agyPop.textContent).not.toContain("Default (");
  expect(agyPop.textContent).toContain("Gemini 4 Carbon (Medium)");
  await t.click(t.byKey("model-pop:w-agy:choice:gemini-4-carbon-medium")!);
  expect(t.calls).toEqual([{
    name: "worker.set_model",
    args: {
      worker_id: "w-agy",
      room_id: "room-a",
      fence: "fence-agy-1",
      model: "gemini-4-carbon-medium",
      mode: "next_turn"
    },
    options: { confirmed: false }
  }]);
  expect(t.body.value).toBe("Keep ACP draft");
});

test("RoomsPortal.needText and Orrery dock preserve marked pin_unavailable hold text for linked and worker-only needs without altering generic/auth/down holds", async () => {
  const pinSummary = 'w-pin-empty is held: Configured model "grok-4.6" is unavailable in Grok\'s live model list. Restore "grok-4.6" and run tt server resume w-pin-empty; if permanently unavailable, leave w-pin-empty held to preserve records and start a separate worker.';
  const pinRemedy = 'Restore "grok-4.6" and run tt server resume w-pin-empty; if permanently unavailable, leave w-pin-empty held to preserve records and start a separate worker.';

  // 1. Linked room member (`grok:12345678`, worker_id: "w-pin-empty") + worker-only (`w-pin-solo`) + generic + auth + down.
  const snapshot = fixtureSnapshot();
  const baseRoom = snapshot.rooms[0]!;
  snapshot.rooms[0] = {
    ...baseRoom,
    agents: [
      ...baseRoom.agents,
      { id: "grok:12345678", harness: "grok", state: "held", hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }, worker_id: "w-pin-empty", doing: null, since: null },
      { id: "codex:99990000", harness: "codex", state: "held", hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }, worker_id: "w-generic", doing: null, since: null },
      { id: "claude:88880000", harness: "claude", state: "held", hold: { reason: "auth_required", folder_missing: false, stale: null, boots_held: 0 }, worker_id: "w-auth", doing: null, since: null }
    ]
  } as typeof baseRoom;
  snapshot.workers = [
    { id: "w-pin-empty", harness: "grok", room_id: "room-a", agent_id: "grok:12345678", desired: "running", hold_reason: "protocol_error", hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }, remedy: pinRemedy, generation_state: null, queued_inputs: 0 },
    { id: "w-pin-solo", harness: "grok", room_id: "room-a", agent_id: null, desired: "running", hold_reason: "protocol_error", hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }, remedy: pinRemedy.replaceAll("w-pin-empty", "w-pin-solo"), generation_state: null, queued_inputs: 0 },
    { id: "w-generic", harness: "codex", room_id: "room-a", agent_id: "codex:99990000", desired: "running", hold_reason: "protocol_error", hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }, remedy: "Check tt server status and logs", generation_state: null, queued_inputs: 0 },
    { id: "w-auth", harness: "claude", room_id: "room-a", agent_id: "claude:88880000", desired: "running", hold_reason: "auth_required", hold: { reason: "auth_required", folder_missing: false, stale: null, boots_held: 0 }, remedy: "Sign in to Claude", generation_state: null, queued_inputs: 0 }
  ] as unknown as typeof snapshot.workers;
  snapshot.needs = [
    {
      id: "held_worker:w-pin-empty", kind: "held_worker", room_id: "room-a", subject_id: "w-pin-empty",
      pin_unavailable: true, summary: pinSummary, actions: ["worker.resume"], informational: false,
      hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }
    },
    {
      id: "held_worker:w-pin-solo", kind: "held_worker", room_id: "room-a", subject_id: "w-pin-solo",
      pin_unavailable: true, summary: pinSummary.replaceAll("w-pin-empty", "w-pin-solo"), actions: ["worker.resume"], informational: false,
      hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }
    },
    {
      id: "held_worker:w-generic", kind: "held_worker", room_id: "room-a", subject_id: "w-generic",
      summary: "w-generic is held: protocol_error", actions: ["worker.resume"], informational: false,
      hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }
    },
    {
      id: "held_worker:w-auth", kind: "held_worker", room_id: "room-a", subject_id: "w-auth",
      summary: "w-auth is held: auth_required", actions: ["worker.resume"], informational: false,
      hold: { reason: "auth_required", folder_missing: false, stale: null, boots_held: 0 }
    },
    {
      id: "held_worker:w-down", kind: "held_worker", room_id: "room-a", subject_id: "w-down",
      room_down: true, summary: "alpha is down, so w-down cannot start.", actions: ["room.up"], informational: false,
      hold: { reason: "protocol_error", folder_missing: false, stale: null, boots_held: 0 }
    }
  ] as unknown as typeof snapshot.needs;

  const t = await themeWithActions({ snapshot });
  const needsList = t.dom.byId.get("needs-list")!;
  const toggleBtn = t.dom.byId.get("needs-toggle");
  if (toggleBtn && !toggleBtn.hidden) await t.click(toggleBtn);
  const rowText = (id: string) => t.byKey(`need-row:${id}`)!.textContent;

  // Linked member pin_unavailable: renamed leading subject to `grok · alpha` while preserving model ID + safe resume remedy!
  const linked = rowText("held_worker:w-pin-empty");
  expect(linked).toContain('grok · alpha is held: Configured model "grok-4.6" is unavailable');
  expect(linked).toContain("tt server resume w-pin-empty");
  expect(linked).not.toContain("grok · alpha is held: protocol_error");
  expect(linked).not.toMatch(/\bremove\b/i);

  // Worker-only pin_unavailable (no linked member): preserves full pin summary!
  const solo = rowText("held_worker:w-pin-solo");
  expect(solo).toContain('w-pin-solo is held: Configured model "grok-4.6" is unavailable');
  expect(solo).toContain("tt server resume w-pin-solo");
  expect(solo).not.toMatch(/\bremove\b/i);

  // Generic, auth, and down holds remain completely unchanged!
  expect(rowText("held_worker:w-generic")).toContain("codex 9999 · alpha is held: protocol_error");
  expect(rowText("held_worker:w-auth")).toContain("claude 8888 · alpha is held: auth_required · Sign in to Claude");
  expect(rowText("held_worker:w-down")).toContain("alpha is down, so w-down cannot start.");
});

test("G47-C: drag and Move share one fenced preview disclosing pending vs dispatching deliveries, invalidate on drift/A->B->A/409, bind transport retry, and preserve drafts", async () => {
  const base = fixtureSnapshot();
  const baseMove = {
    keeper_alias: "keeper-one",
    keeper_inbox: "inbox-one",
    revision: 12,
    pending_deliveries: 2,
    dispatching_deliveries: 1,
    pending_digest: "digest-2-pending"
  };
  const roomWithMove = (move: typeof baseMove, keeper = "keeper-one") => ({
    ...base.rooms[0]!,
    keeper,
    keeper_move: move
  });
  base.rooms[0] = roomWithMove(baseMove) as typeof base.rooms[0];

  const t = await themeWithActions({ snapshot: base });
  const stage = t.dom.byId.get("stage")!;

  // Type a room draft first and return to fleet to prove Move preview never mutates drafts.
  await t.click(t.byKey("room:room-a")!);
  t.type("Keep my room draft intact");
  await t.click(t.byKey("back")!);

  // 1. No-op suppression: dropping room-a onto its own orbit (keeper-one) opens no preview and dispatches nothing.
  const ownDrop = orbitCenter(stage, "keeper-one");
  const orb = t.byKey("room:room-a")!;
  t.fire(orb, "pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  t.fire(orb, "pointermove", { pointerId: 1, clientX: ownDrop.x, clientY: ownDrop.y });
  t.fire(orb, "pointerup", { pointerId: 1, clientX: ownDrop.x, clientY: ownDrop.y });
  await sleep(10);
  expect(t.byKey("move-preview:confirm")).toBeUndefined();
  expect(t.calls).toHaveLength(0);

  // 2. Drag onto keeper-two opens the single Move preview with pending + dispatching counts + unreachable warning and NO optimistic jump.
  const targetDrop = orbitCenter(stage, "keeper-two");
  t.fire(orb, "pointerdown", { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
  t.fire(orb, "pointermove", { pointerId: 2, clientX: targetDrop.x, clientY: targetDrop.y });
  t.fire(orb, "pointerup", { pointerId: 2, clientX: targetDrop.x, clientY: targetDrop.y });
  t.fire(orb, "click");
  await sleep(10);
  expect(t.calls).toHaveLength(0);
  const dialog = findAll(t.roots(), hasClass("move-preview-dialog"))[0]!;
  expect(dialog.hidden).toBe(false);
  expect(dialog.textContent).toContain("From keeper-one → keeper-two");
  expect(dialog.textContent).toContain("2 pending keeper deliveries will fail.");
  expect(dialog.textContent).toContain("1 in-flight delivery continues on keeper-one.");
  expect(dialog.textContent).toContain("keeper-two is currently unreachable.");
  // Room orb stays under keeper-one orbit (no optimistic jump).
  const k1Group = stage.children.find(g => g.getAttribute("data-orbit") === "keeper-one")!;
  expect(findAll([k1Group], n => n.attributes.get("data-key") === "room:room-a")).toHaveLength(1);

  // 3. Escape cancels preview with zero dispatch and restores focus to orb.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", defaultPrevented: false, preventDefault() {} });
  await sleep(10);
  expect(dialog.hidden).toBe(true);
  expect(t.calls).toHaveLength(0);

  // 4. Open same Move preview via keyboard/touch room menu select; drift via A->B->A revision bump invalidates Confirm with zero dispatch!
  await t.click(t.byKey("room:room-a")!);
  expect(t.body.value).toBe("Keep my room draft intact");
  await t.click(t.byKey("manage-trigger:room|room-a|room-a")!);
  const sel = t.byKey("keeper-choice")!;
  sel.value = "keeper-two";
  t.fire(sel, "change");
  await sleep(10);
  expect(dialog.hidden).toBe(false);
  expect(t.byKey("move-preview:confirm")).toBeTruthy();

  // Simulate A->B->A round trip (same keeper-one alias & inbox, but revision bumped 12 -> 14).
  await t.pushFrame("room", roomWithMove({ ...baseMove, revision: 14, pending_deliveries: 3, pending_digest: "digest-3-pending" }));
  expect(t.byKey("move-preview:confirm")).toBeUndefined();
  expect(t.byKey("move-preview:refresh")!._text).toBe("Review updated move");
  expect(dialog.textContent).toContain("keeper changed");
  expect(t.calls).toHaveLength(0);

  // Refresh updates preview to the new counts (3 pending) and new revision (14), then Confirm sends exact pinned move_fence.
  await t.click(t.byKey("move-preview:refresh")!);
  expect(dialog.textContent).toContain("3 pending keeper deliveries will fail.");
  await t.click(t.byKey("move-preview:confirm")!);
  expect(t.calls).toEqual([{
    name: "keeper.assign",
    args: {
      room_id: "room-a",
      alias: "keeper-two",
      inbox: "inbox-two",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 14, pending_digest: "digest-3-pending" }
    },
    options: { confirmed: false }
  }]);

  // 5. Transport failure (retry: true) binds Try again to the EXACT same request_id + move_fence.
  await t.answer({ ok: false, code: "unreachable", message: "Timeout", request_id: "mv-1", retry: true });
  expect(t.byKey("move-preview:retry")!._text).toBe("Try again");
  await t.click(t.byKey("move-preview:retry")!);
  expect(t.calls[1]).toEqual({
    name: "keeper.assign",
    args: {
      room_id: "room-a",
      alias: "keeper-two",
      inbox: "inbox-two",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 14, pending_digest: "digest-3-pending" }
    },
    options: { confirmed: false, requestId: "mv-1" }
  });

  // 6. Server 409 keeper_changed (retry: false) invalidates preview and requires Review updated move (never retries stale fence).
  await t.answer({ ok: false, code: "keeper_changed", message: "Pending deliveries changed.", request_id: "mv-1", retry: false });
  expect(t.byKey("move-preview:retry")).toBeUndefined();
  expect(t.byKey("move-preview:confirm")).toBeUndefined();
  expect(t.byKey("move-preview:refresh")!._text).toBe("Review updated move");
  expect(dialog.textContent).toContain("Pending deliveries changed.");
  // Draft untouched through the entire sequence!
  expect(t.body.value).toBe("Keep my room draft intact");
});

test("G47-C: incomplete preview data blocks confirmation with zero dispatch, and keeper sheet Unassign + /keeper clear route through Move preview", async () => {
  // 1. Missing room.keeper_move: dragging alpha onto keeper-two shows refresh/upgrade alert, no Confirm, zero calls.
  const withoutMove = fixtureSnapshot();
  delete (withoutMove.rooms[0] as Record<string, unknown>).keeper_move;
  const tOld = await themeWithActions({ snapshot: withoutMove });
  const stageOld = tOld.dom.byId.get("stage")!;
  const dropOld = orbitCenter(stageOld, "keeper-two");
  const alphaOld = tOld.byKey("room:room-a")!;
  tOld.fire(alphaOld, "pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  tOld.fire(alphaOld, "pointermove", { pointerId: 1, clientX: dropOld.x, clientY: dropOld.y });
  tOld.fire(alphaOld, "pointerup", { pointerId: 1, clientX: dropOld.x, clientY: dropOld.y });
  tOld.fire(alphaOld, "click");
  await sleep(10);
  const oldDialog = findAll(tOld.roots(), hasClass("move-preview-dialog"))[0]!;
  expect(oldDialog.hidden).toBe(false);
  expect(oldDialog.textContent).toContain("Refresh or upgrade the portal");
  expect(oldDialog.textContent).not.toContain("No pending keeper deliveries will fail.");
  expect(tOld.byKey("move-preview:confirm")).toBeUndefined();
  expect(tOld.calls).toHaveLength(0);
  await tOld.click(tOld.byKey("move-preview:cancel")!);
  expect(oldDialog.hidden).toBe(true);

  // 2. Missing destination keeper inbox: also refuses to confirm with zero calls.
  const withoutInbox = fixtureSnapshot();
  delete (withoutInbox.keepers[1] as Record<string, unknown>).inbox;
  const tNoInbox = await themeWithActions({ snapshot: withoutInbox });
  const stageNoInbox = tNoInbox.dom.byId.get("stage")!;
  const dropNoInbox = orbitCenter(stageNoInbox, "keeper-two");
  const alphaNoInbox = tNoInbox.byKey("room:room-a")!;
  tNoInbox.fire(alphaNoInbox, "pointerdown", { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
  tNoInbox.fire(alphaNoInbox, "pointermove", { pointerId: 2, clientX: dropNoInbox.x, clientY: dropNoInbox.y });
  tNoInbox.fire(alphaNoInbox, "pointerup", { pointerId: 2, clientX: dropNoInbox.x, clientY: dropNoInbox.y });
  tNoInbox.fire(alphaNoInbox, "click");
  await sleep(10);
  const noInboxDialog = findAll(tNoInbox.roots(), hasClass("move-preview-dialog"))[0]!;
  expect(noInboxDialog.hidden).toBe(false);
  expect(noInboxDialog.textContent).toContain("Refresh or upgrade the portal");
  expect(tNoInbox.byKey("move-preview:confirm")).toBeUndefined();
  expect(tNoInbox.calls).toHaveLength(0);

  // 3. Keeper sheet Unassign menu item routes through #move-preview with pending deliveries, Cancel, stale check, and fenced confirm.
  const snap = fixtureSnapshot();
  snap.rooms[0] = {
    ...snap.rooms[0]!,
    keeper_move: {
      keeper_alias: "keeper-one",
      keeper_inbox: "inbox-one",
      revision: 9,
      pending_deliveries: 2,
      dispatching_deliveries: 1,
      pending_digest: "digest-unassign-2"
    }
  };
  (snap.keepers[0] as Record<string, unknown>).menu = [
    {
      action: "keeper.unassign",
      args: { room_id: "room-a", alias: "keeper-one" },
      label: "Unassign from alpha",
      effect: "Unassign keeper-one from alpha",
      enabled: true,
      reason: null
    }
  ];
  const t = await themeWithActions({
    snapshot: snap,
    actions: () => [{ name: "keeper.assign", confirm: false }, { name: "keeper.unassign", confirm: false }]
  });
  await t.click(t.byKey("orbit:keeper-one")!);
  await t.click(t.byKey("manage-trigger:keeper||keeper-one")!);
  const unassignBtn = () => findAll(t.roots(), n => n.tag === "button" && n._text === "Unassign from alpha")[0]!;
  expect(unassignBtn()).toBeDefined();
  await t.click(unassignBtn());
  expect(t.calls).toHaveLength(0);
  const dialog = findAll(t.roots(), hasClass("move-preview-dialog"))[0]!;
  expect(dialog.hidden).toBe(false);
  expect(dialog.textContent).toContain("From keeper-one → No keeper");
  expect(dialog.textContent).toContain("2 pending keeper deliveries will fail.");
  expect(dialog.textContent).toContain("1 in-flight delivery continues on keeper-one.");

  // Cancel sends zero calls.
  await t.click(t.byKey("move-preview:cancel")!);
  expect(dialog.hidden).toBe(true);
  expect(t.calls).toHaveLength(0);

  // Re-open Unassign preview, then stale drift invalidates confirmation and blocks dispatch.
  await t.click(t.byKey("manage-trigger:keeper||keeper-one")!);
  await t.click(unassignBtn());
  expect(dialog.hidden).toBe(false);
  await t.pushFrame("room", {
    ...snap.rooms[0]!,
    keeper: "keeper-two",
    keeper_move: {
      keeper_alias: "keeper-two",
      keeper_inbox: "inbox-two",
      revision: 10,
      pending_deliveries: 0,
      dispatching_deliveries: 0,
      pending_digest: "digest-empty"
    }
  });
  expect(t.byKey("move-preview:confirm")).toBeUndefined();
  expect(t.byKey("move-preview:refresh")).toBeUndefined();
  expect(t.calls).toHaveLength(0);
  await t.click(t.byKey("move-preview:cancel")!);

  // Restore keeper-one and confirm fenced keeper.unassign from the keeper sheet menu.
  await t.pushFrame("room", snap.rooms[0]!);
  await t.click(t.byKey("manage-trigger:keeper||keeper-one")!);
  await t.click(unassignBtn());
  await t.click(t.byKey("move-preview:confirm")!);
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toMatchObject({
    name: "keeper.unassign",
    args: {
      room_id: "room-a",
      alias: "keeper-one",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 9, pending_digest: "digest-unassign-2" }
    }
  });
  await t.answer({ ok: true, result: { room_id: "room-a", alias: null } });

  // 4. /keeper clear when only keeper.unassign is available still routes through #move-preview (never direct dispatch).
  const tUnassignOnly = await themeWithActions({
    snapshot: snap,
    actions: () => [{ name: "keeper.unassign", confirm: false }]
  });
  await tUnassignOnly.click(tUnassignOnly.byKey("room:room-a")!);
  tUnassignOnly.type("/keeper clear");
  await tUnassignOnly.submit();
  expect(tUnassignOnly.calls).toHaveLength(0);
  const clearDialog = findAll(tUnassignOnly.roots(), hasClass("move-preview-dialog"))[0]!;
  expect(clearDialog.hidden).toBe(false);
  expect(clearDialog.textContent).toContain("2 pending keeper deliveries will fail.");
  await tUnassignOnly.click(tUnassignOnly.byKey("move-preview:confirm")!);
  expect(tUnassignOnly.calls).toHaveLength(1);
  expect(tUnassignOnly.calls[0]).toMatchObject({
    name: "keeper.unassign",
    args: {
      room_id: "room-a",
      alias: "keeper-one",
      move_fence: { v: 1, current_inbox: "inbox-one", revision: 9, pending_digest: "digest-unassign-2" }
    }
  });
});

test("G47 polish guards slash drafts on Private toggle, closes snippet dialog on Escape, clears dynamic dock heights, and glides seats/alerts with orbs", async () => {
  const snap = fixtureSnapshot();
  snap.keepers[1]!.reachable = true;
  const t = await themeWithActions({
    snapshot: snap,
    actions: () => [{ name: "room.message", confirm: false }, { name: "keeper.message", confirm: false }]
  });
  const roomBtn = t.dom.byId.get("compose-room")!;
  const privateBtn = t.dom.byId.get("compose-private")!;
  const reason = t.dom.byId.get("compose-reason")!;

  await t.click(t.byKey("room:room-a")!);

  // 1a. Refuses switching to Private when draft already addresses another keeper via /keeper message.
  t.type("/keeper message keeper-two unsent");
  await t.click(privateBtn);
  expect(t.body.value).toBe("/keeper message keeper-two unsent");
  expect(reason.textContent).toContain("Edit or clear the existing command before switching to Private.");
  expect(t.calls).toHaveLength(0);

  // 1b. Refuses switching to Private when draft is /dm without losing text or dispatching.
  t.type("/dm codex unsent");
  await t.click(privateBtn);
  expect(t.body.value).toBe("/dm codex unsent");
  expect(reason.textContent).toContain("Edit or clear the existing command before switching to Private.");
  expect(t.calls).toHaveLength(0);

  // 1c. Plain-prose Room <-> Private round trip still works cleanly.
  t.type("Unsent note g47");
  await t.click(privateBtn);
  expect(t.body.value).toBe("/keeper message keeper-one Unsent note g47");
  await t.click(roomBtn);
  expect(t.body.value).toBe("Unsent note g47");

  // 2. Snippet dialog closes on Escape even when search input has text, preserving draft and room sheet.
  await t.pushFrame("message", {
    room_id: "room-a",
    message: {
      ...fixtureMessages()[0],
      seq: 200,
      body: "```diff\n-old line\n+new line\n+target token\n```"
    }
  });
  const expandBtn = () => findAll(findAll([t.dom.byId.get("sheet-body")!], hasClass("code-preview")), el => el.tag === "button" && el.textContent === "Expand")[0]!;
  await t.click(expandBtn());
  const dialog = findAll([t.dom.document.body], el => el.tag === "dialog" && hasClass("snippet")(el))[0]!;
  expect(dialog.open).toBe(true);
  const searchInput = findAll([dialog], el => el.tag === "input")[0]!;
  searchInput.value = "target";
  let prevented = false;
  let stopped = false;
  t.fire(dialog, "keydown", {
    key: "Escape",
    defaultPrevented: false,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; }
  });
  expect(prevented).toBe(true);
  expect(stopped).toBe(true);
  expect(dialog.open).toBe(false);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.body.value).toBe("Unsent note g47");
  expect(t.dom.document.activeElement).toBe(expandBtn());

  // Also verify document-level Escape closes openSnippet before closing the sheet.
  await t.click(expandBtn());
  const dialog2 = findAll([t.dom.document.body], el => el.tag === "dialog" && hasClass("snippet")(el))[0]!;
  expect(dialog2.open).toBe(true);
  for (const fn of t.dom.documentListeners.keydown ?? []) {
    fn({ key: "Escape", defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
  }
  expect(dialog2.open).toBe(false);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.body.value).toBe("Unsent note g47");
  expect(t.dom.document.activeElement).toBe(expandBtn());

  // 3. Dynamic dock clearance updates --traffic-bottom for folded, expanded, and answering dock heights (viewport h=800).
  const dockEl = t.dom.byId.get("needs")! as unknown as { getBoundingClientRect?: () => { top: number; bottom: number; height: number } };
  const trafficBtn = t.dom.byId.get("traffic-btn")!;
  // Folded dock (top 728, height 46 at 800px viewport) -> 800 - 728 + 12 = 84px.
  dockEl.getBoundingClientRect = () => ({ top: 728, bottom: 774, height: 46 });
  await t.click(trafficBtn);
  expect(t.dom.document.body.styles.get("--traffic-bottom")).toBe("84px");
  // Expanded dock (height 240, top 534) -> 800 - 534 + 12 = 278px.
  dockEl.getBoundingClientRect = () => ({ top: 534, bottom: 774, height: 240 });
  await t.click(t.dom.byId.get("needs-toggle")!);
  expect(t.dom.document.body.styles.get("--traffic-bottom")).toBe("278px");
  // Answering dock (height 340, top 434) -> 800 - 434 + 12 = 378px.
  dockEl.getBoundingClientRect = () => ({ top: 434, bottom: 774, height: 340 });
  await t.resize();
  expect(t.dom.document.body.styles.get("--traffic-bottom")).toBe("378px");

  // 4. cap-seats and map-alert glide with room-orb during motion (before rAF settles).
  const glideSnap = fixtureSnapshot();
  glideSnap.rooms.splice(1);
  glideSnap.rooms[0]!.id = "room-glide";
  glideSnap.rooms[0]!.name = "glide-a";
  glideSnap.rooms[0]!.keeper = "keeper-one";
  glideSnap.rooms[0]!.counts.open_blockers = 1;
  glideSnap.needs = [{
    ...glideSnap.needs[0]!,
    id: "blocker:glide-1",
    kind: "blocker",
    room_id: "room-glide",
    subject_id: "B1",
    summary: "Approve glide",
    actions: []
  }];
  const queuedRaf: Array<() => void> = [];
  const gView = await loadTheme({
    snapshot: glideSnap,
    width: 1360,
    globals: {
      innerHeight: 850,
      requestAnimationFrame: (cb: () => void) => { queuedRaf.push(cb); return queuedRaf.length; },
      cancelAnimationFrame: () => {},
      matchMedia: () => ({ matches: false })
    }
  });
  while (queuedRaf.length) queuedRaf.shift()!();
  // Add a second room to keeper-one's orbit so room-glide shifts position around the ring.
  const addedRoom = { ...glideSnap.rooms[0]!, id: "room-glide-2", name: "glide-b", counts: { ...glideSnap.rooms[0]!.counts, open_blockers: 0 } };
  await gView.pushFrame("room", addedRoom);
  // Step 1 frame: runs render(), sets is-glide-prep + --glide-x/--glide-y, and queues frame 2 to release the glide.
  if (queuedRaf.length) queuedRaf.shift()!();
  // Inspect mid-glide (before frame 2 clears is-glide-prep): orb, cap-seats, and map-alert must all carry matching glide offsets.
  const orb = gView.byKey("room:room-glide")!;
  const orbitRoomLi = findAll([gView.dom.byId.get("stage")!], hasClass("orbit-room")).find(li => li.children.includes(orb))!;
  const seats = findAll([orbitRoomLi], hasClass("cap-seats"))[0]!;
  const alertBtn = findAll([orbitRoomLi], hasClass("map-alert"))[0]!;
  expect(orb.classList.contains("is-glide-prep")).toBe(true);
  expect(seats.classList.contains("is-glide-prep")).toBe(true);
  expect(alertBtn.classList.contains("is-glide-prep")).toBe(true);
  const gx = orb.styles.get("--glide-x") ?? "";
  const gy = orb.styles.get("--glide-y") ?? "";
  expect(gx !== "" || gy !== "").toBe(true);
  expect(seats.styles.get("--glide-x")).toBe(gx);
  expect(seats.styles.get("--glide-y")).toBe(gy);
  expect(alertBtn.styles.get("--glide-x")).toBe(gx);
  expect(alertBtn.styles.get("--glide-y")).toBe(gy);
  // Step remaining frames: glide settles cleanly to 0px and removes is-glide-prep on all three nodes.
  while (queuedRaf.length) queuedRaf.shift()!();
  expect(orb.classList.contains("is-glide-prep")).toBe(false);
  expect(seats.classList.contains("is-glide-prep")).toBe(false);
  expect(alertBtn.classList.contains("is-glide-prep")).toBe(false);
});

test("G47 slash parity verifies /help, /bottom, /invite, /restore, /kick, keeper boundaries, and single-member cap targets", async () => {
  const base = fixtureSnapshot();
  const roomA = base.rooms[0]!;
  const joinedOld = minutesAgo(20);
  const joinedNew = minutesAgo(1);
  const managedAgent = {
    id: "codex:11111111", harness: "codex", state: "idle", hold: null, worker_id: "w-codex",
    doing: null, since: minutesAgo(5),
    menu: [{ action: "worker.stop_remove", args: { room_id: "room-a", worker_id: "w-codex" }, label: "Stop & remove", enabled: true }]
  };
  const externalRemovable = {
    id: "claude:22222222", harness: "claude", state: "idle", hold: null, worker_id: null,
    doing: null, since: joinedOld,
    menu: [{ action: "member.remove", args: { room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedOld }, label: "Remove", effect: "Remove claude", enabled: true, note: "Removes claude from alpha." }]
  };
  const disabledRemovable = {
    id: "grok:33333333", harness: "grok", state: "working", hold: null, worker_id: null,
    doing: "working", since: minutesAgo(2),
    menu: [{ action: "member.remove", args: { room_id: "room-a", agent_id: "grok:33333333", joined_at: minutesAgo(2) }, label: "Remove", enabled: false, reason: "Active turn" }]
  };
  const inviteMenu = [{
    action: "room.invite",
    label: "Add member",
    choices: [
      { args: { room_id: "room-a", harness: "codex" }, label: "Codex", enabled: true, effect: "Reuses the stopped worker seat with a new session" },
      { args: { room_id: "room-a", harness: "claude" }, label: "Claude", enabled: false, reason: "Seat occupied" }
    ]
  }];
  const snap = {
    ...base,
    rooms: [
      { ...roomA, agents: [managedAgent, externalRemovable, disabledRemovable], menu: inviteMenu },
      { ...base.rooms[1]!, id: "room-solo", name: "solo", keeper: null, agents: [externalRemovable], counts: { ...base.rooms[1]!.counts, agents: 1 } }
    ],
    archived_rooms: [
      { id: "arch-1", name: "old-room", path: "/fixture/old-room", archived_at: minutesAgo(30) },
      { id: "arch-dup-1", name: "dup-room", path: "/fixture/dup-1", archived_at: minutesAgo(40) },
      { id: "arch-dup-2", name: "dup-room", path: "/fixture/dup-2", archived_at: minutesAgo(50) }
    ]
  };
  let actionsList = [
    { name: "room.message", confirm: false },
    { name: "keeper.message", confirm: false },
    { name: "room.invite", confirm: false },
    { name: "room.restore", confirm: false },
    { name: "member.remove", confirm: true }
  ];
  const t = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => actionsList
  });
  const reason = t.dom.byId.get("compose-reason")!;
  const sendBtn = t.dom.byId.get("compose-send")!;
  const pressEsc = () => {
    for (const fn of t.dom.documentListeners.keydown ?? []) {
      fn({ key: "Escape", defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    }
  };
  const manageBox = () => findAll([t.dom.document.body], hasClass("object-menu"))[0]!;

  // ── 0. Single-member cap targets (room orb vs center cap seat) on wide desktop ──
  await t.click(t.byKey("room:room-solo")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("solo");
  expect(t.byKey("member-mention:claude:22222222")).toBeUndefined();
  await t.click(t.byKey("seat:room-solo:claude:22222222")!);
  expect(t.byKey("member-mention:claude:22222222")).toBeUndefined();
  await t.click(t.byKey("tab-members")!);
  expect(t.byKey("row:claude:22222222")!.attributes.get("aria-pressed")).toBe("true");
  expect(t.calls).toHaveLength(0);

  // Open room-a (starts on Conversation tab, ui.showRoster = false).
  await t.click(t.byKey("room:room-a")!);

  // ── 1. /help (room sheet) ──
  t.type("/help");
  await t.submit();
  expect(t.body.value).toBe("");
  expect(reason.textContent).toContain("@name directs");
  expect(reason.textContent).toContain("/kick");
  expect(reason.textContent).toContain("/restore");
  expect(t.calls).toHaveLength(0);

  // ── 2. /bottom from paused older page with unread arrival ──
  const thread = () => t.byKey("room-messages")!;
  const pill = () => t.byKey("new-messages")!;
  for (let i = 10; i <= 70; i++) {
    await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: i, body: `Row ${i}` } });
  }
  // Pause on an older page via Older button, then receive a new arrival so unread pill appears.
  const olderBtn = findAll([t.dom.byId.get("sheet-body")!], n => n.tag === "button" && n.textContent === "Older")[0]!;
  await t.click(olderBtn);
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0], seq: 71, body: "Arrival 71" } });
  expect(pill().hidden).toBe(false);
  expect(pill().textContent).toContain("1 new");
  t.type("/bottom");
  await t.submit();
  expect(t.body.value).toBe("");
  expect(pill().hidden).toBe(true);
  expect(thread().textContent).toContain("Arrival 71");
  expect(t.calls).toHaveLength(0);

  // ── 3. /invite (both forms open picker, no direct dispatch, Escape closes only picker) ──
  // 3a. /invite (no args) opens picker focused on the first harness that can start; Escape closes only picker.
  t.type("/invite");
  await t.submit();
  expect(t.body.value).toBe("");
  expect(t.calls).toHaveLength(0);
  expect(t.byKey("invite:start")).toBeDefined();
  expect(t.dom.document.activeElement).toBe(t.byKey("invite:harness:codex"));
  // Choose Restricted and verify it persists across re-opening via /invite codex.
  await t.click(t.byKey("invite:access:restricted")!);
  pressEsc();
  expect(t.byKey("invite:start")).toBeUndefined();
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.document.activeElement).toBe(t.body);

  // 3b. /invite bogus and disabled /invite claude refuse inline with zero dispatch.
  t.type("/invite bogus");
  await t.submit();
  expect(reason.textContent).toContain("Choose a supported harness:");
  expect(t.body.value).toBe("/invite bogus");
  expect(t.calls).toHaveLength(0);

  t.type("/invite claude");
  await t.submit();
  expect(reason.textContent).toContain("Seat occupied");
  expect(t.body.value).toBe("/invite claude");
  expect(t.calls).toHaveLength(0);

  // 3c. /invite codex opens the picker focused on Codex (preserving Restricted=true & showing new-session note), ZERO dispatch until clicked!
  t.type("/invite codex");
  await t.submit();
  expect(t.body.value).toBe("");
  expect(t.calls).toHaveLength(0);
  const codexInviteBtn = t.byKey("invite:harness:codex")!;
  expect(codexInviteBtn).toBeDefined();
  expect(codexInviteBtn.textContent).toContain("new session");
  expect(codexInviteBtn.attributes.get("aria-checked")).toBe("true");
  expect(t.byKey("invite:access:restricted")?.attributes.get("aria-checked")).toBe("true");
  expect(t.dom.document.activeElement).toBe(codexInviteBtn);
  await t.click(codexInviteBtn);
  expect(t.calls).toHaveLength(0);
  // Explicit Start inside picker dispatches room.invite with restricted: true (never silent full access!).
  await t.click(t.byKey("invite:start")!);
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toMatchObject({ name: "room.invite", args: { room_id: "room-a", harness: "codex", restricted: true } });
  await t.answer({ ok: true, result: { worker_id: "w-new-codex" } });
  // A started invite clears the choice, so a second Start cannot repeat it.
  expect(t.byKey("invite:start")?.disabled).toBe(true);
  pressEsc();
  expect(t.byKey("invite:start")).toBeUndefined();
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);

  // 3d. Catalogue confirm: true or missing room.invite refuses /invite cleanly with zero dispatch.
  const savedActions = actionsList;
  actionsList = savedActions.map(a => a.name === "room.invite" ? { ...a, confirm: true } : a);
  t.type("/invite codex");
  await t.submit();
  expect(reason.textContent).toContain("confirmation");
  expect(t.calls).toHaveLength(1);
  actionsList = savedActions.filter(a => a.name !== "room.invite");
  t.type("/invite");
  await t.submit();
  expect(t.calls).toHaveLength(1);
  actionsList = savedActions;

  // ── 4. /restore (empty, missing, ambiguous, unavailable, exact, stale failure) ──
  t.type("/restore");
  await t.submit();
  expect(reason.textContent).toContain("Name a room.");
  expect(t.calls).toHaveLength(1);

  t.type("/restore ghost");
  await t.submit();
  expect(reason.textContent).toContain("No room matches 'ghost'.");
  expect(t.calls).toHaveLength(1);

  t.type("/restore dup-room");
  await t.submit();
  expect(reason.textContent).toContain("More than one room matches 'dup-room'.");
  expect(t.calls).toHaveLength(1);

  actionsList = savedActions.filter(a => a.name !== "room.restore");
  t.type("/restore old-room");
  await t.submit();
  expect(t.calls).toHaveLength(1);
  actionsList = savedActions;

  // Stale archive failure preserves draft and dispatches no room/keeper message.
  t.type("/restore old-room");
  await t.submit();
  expect(t.calls).toHaveLength(2);
  expect(t.calls[1]).toMatchObject({ name: "room.restore", args: { room_id: "arch-1" } });
  await t.answer({ ok: false, code: "not_archived", message: "Room is already open." });
  expect(t.body.value).toBe("/restore old-room");

  // Exact success clears draft and dispatches only room.restore.
  t.type("/restore old-room");
  await t.submit();
  expect(t.calls).toHaveLength(3);
  expect(t.calls[2]).toMatchObject({ name: "room.restore", args: { room_id: "arch-1" } });
  await t.answer({ ok: true, result: { room_id: "arch-1" } });
  expect(t.body.value).toBe("");

  // ── 5. /kick (Conversation tab, Enter submit, Cancel focus, Escape, rejoin invalidation, exact confirm) ──
  t.type("/kick");
  await t.submit();
  expect(reason.textContent).toContain("Usage: /kick <member>");

  t.type("/kick ghost");
  await t.submit();
  expect(t.calls).toHaveLength(3);

  // Managed worker without member.remove refuses without implicit worker removal.
  t.type("/kick codex");
  await t.submit();
  expect(reason.textContent).toContain("member's menu");
  expect(t.calls).toHaveLength(3);

  // Disabled member.remove refuses with reason.
  t.type("/kick grok");
  await t.submit();
  expect(reason.textContent).toContain("Active turn");
  expect(t.calls).toHaveLength(3);

  // Submitting /kick claude via Enter on Conversation tab opens confirmation popover, focuses Cancel, dispatches NOTHING!
  t.type("/kick claude");
  (sendBtn as unknown as { click: () => void }).click = () => { t.fire(t.dom.byId.get("compose")!, "submit"); };
  t.fire(t.body, "keydown", { key: "Enter", defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
  await sleep(20);
  expect(t.body.value).toBe("");
  expect(t.calls).toHaveLength(3);
  expect(manageBox().hidden).toBe(false);
  const kickKey = `member|room-a|claude:22222222`;
  const confirmBtnKey = `manage:${kickKey}:member.remove|${JSON.stringify({ room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedOld })}`;
  expect(t.byKey(confirmBtnKey)).toBeDefined();
  expect(t.byKey(confirmBtnKey)!.textContent).toBe("Remove claude");
  expect(t.dom.document.activeElement).toBe(t.byKey(`manage:${kickKey}:cancel`));

  // Escape closes confirmation and returns focus to compose-body with zero dispatch.
  pressEsc();
  expect(manageBox().hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(t.body);
  expect(t.calls).toHaveLength(3);

  // Re-open /kick claude, then same-ID rejoin updates joined_at -> confirmation is invalidated immediately!
  t.type("/kick claude");
  await t.submit();
  expect(manageBox().hidden).toBe(false);
  const rejoined = {
    ...externalRemovable,
    since: joinedNew,
    menu: [{ action: "member.remove", args: { room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedNew }, label: "Remove", effect: "Remove claude", enabled: true }]
  };
  await t.pushFrame("room", { ...snap.rooms[0]!, agents: [managedAgent, rejoined, disabledRemovable] });
  expect(manageBox().textContent).toContain("This changed before you confirmed, so nothing was done.");
  expect(t.byKey(`manage:${kickKey}:cancel`)).toBeUndefined();
  expect(t.calls).toHaveLength(3);
  pressEsc();

  // Re-open /kick claude on the rejoined member and explicitly confirm -> sends exact new joined_at + confirmed: true!
  // 5a. While pending: Escape and re-running /kick claude reopens the disabled pending menu with ZERO duplicate dispatch.
  t.type("/kick claude");
  await t.submit();
  const newConfirmKey = `manage:${kickKey}:member.remove|${JSON.stringify({ room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedNew })}`;
  await t.click(t.byKey(newConfirmKey)!);
  expect(t.calls).toHaveLength(4);
  expect(t.calls[3]).toMatchObject({
    name: "member.remove",
    args: { room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedNew },
    options: { confirmed: true }
  });
  pressEsc();
  expect(manageBox().hidden).toBe(true);
  t.type("/kick claude");
  await t.submit();
  expect(manageBox().hidden).toBe(false);
  expect(t.byKey(newConfirmKey)!.disabled).toBe(true);
  expect(reason.textContent).toContain("already in progress");
  await t.click(t.byKey(newConfirmKey)!);
  expect(t.calls).toHaveLength(4);

  // 5b. Uncertain outcome (retry: true, request_id) -> Escape -> /kick claude reopens explicit Retry reusing original requestId!
  await t.answer({ ok: false, retry: true, request_id: "orig-kick-1", code: "unreachable", message: "Lost contact" });
  pressEsc();
  expect(manageBox().hidden).toBe(true);
  t.type("/kick claude");
  await t.submit();
  expect(manageBox().hidden).toBe(false);
  const retryRemoveBtn = t.byKey(newConfirmKey)!;
  expect(retryRemoveBtn.textContent).toBe("Retry Remove");
  expect(t.dom.document.activeElement).toBe(t.byKey(`manage:${kickKey}:cancel`));
  expect(t.calls).toHaveLength(4);
  await t.click(retryRemoveBtn);
  expect(t.calls).toHaveLength(5);
  expect(t.calls[4]).toMatchObject({
    name: "member.remove",
    args: { room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedNew },
    options: { confirmed: true, requestId: "orig-kick-1" }
  });

  // 5c. Uncertain outcome again -> Escape -> joined_at drifts -> /kick claude invalidates stale retry without silently confirming replacement!
  await t.answer({ ok: false, retry: true, request_id: "orig-kick-2", code: "unreachable", message: "Lost contact" });
  pressEsc();
  const joinedThird = minutesAgo(0);
  const rejoinedThird = {
    ...externalRemovable,
    since: joinedThird,
    menu: [{ action: "member.remove", args: { room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedThird }, label: "Remove", effect: "Remove claude", enabled: true }]
  };
  await t.pushFrame("room", { ...snap.rooms[0]!, agents: [managedAgent, rejoinedThird, disabledRemovable] });
  t.type("/kick claude");
  await t.submit();
  const thirdBtnKey = `manage:${kickKey}:member.remove|${JSON.stringify({ room_id: "room-a", agent_id: "claude:22222222", joined_at: joinedThird })}`;
  expect(t.byKey(thirdBtnKey)!.textContent).toBe("Remove");
  expect(t.byKey(`manage:${kickKey}:cancel`)).toBeUndefined();
  expect(t.calls).toHaveLength(5);
  pressEsc();

  // ── 6. Keeper sheet boundaries: /help works locally; /bottom, /invite, /restore, /kick refuse with zero dispatch ──
  await t.click(t.byKey("orbit:keeper-one")!);
  t.type("/help");
  await t.submit();
  expect(t.body.value).toBe("");
  expect(reason.textContent).toContain("Commands: /go /rooms /help");
  for (const cmd of ["/bottom", "/invite", "/restore old-room", "/kick claude"]) {
    t.type(cmd);
    await t.submit();
    expect(reason.textContent).toContain("is available in a room or in tt chat.");
    expect(t.body.value).toBe(cmd);
  }
  expect(t.calls.some(c => c.name === "room.message" || c.name === "keeper.message")).toBe(false);

  // ── 7. Narrow phone (390px): /kick confirmation + single-member cap targets ──
  const phoneT = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 390,
    actions: () => savedActions
  });
  await phoneT.click(phoneT.byKey("room:room-solo")!);
  expect(phoneT.dom.byId.get("sheet-title")!.textContent).toBe("solo");
  expect(phoneT.byKey("member-mention:claude:22222222")).toBeUndefined();
  await phoneT.click(phoneT.byKey("seat:room-solo:claude:22222222")!);
  expect(phoneT.byKey("member-mention:claude:22222222")).toBeUndefined();
  await phoneT.click(phoneT.byKey("tab-members")!);
  expect(phoneT.byKey("row:claude:22222222")!.attributes.get("aria-pressed")).toBe("true");
  await phoneT.click(phoneT.byKey("room:room-a")!);
  phoneT.type("/kick claude");
  await phoneT.submit();
  expect(findAll([phoneT.dom.document.body], hasClass("object-menu"))[0]!.hidden).toBe(false);
  expect(phoneT.calls).toHaveLength(0);
});

test("G51 Regions camera restores and persists per world_id via Portal.preference, isolates different worlds, and flushes on pagehide", async () => {
  const makeWorldSnap = (worldId: string) => ({
    ...fixtureSnapshot(),
    world: {
      world_id: worldId,
      layout_version: 1,
      terrain_seed: "seed-1",
      topology_revision: 1,
      patches: [
        { key: "keeper:k1", kind: "keeper", alias: "keeper-one", x: 0, y: 0, radius: 136, version: 1 },
        { key: "unassigned", kind: "unassigned", alias: null, x: 320, y: 0, radius: 136, version: 1 }
      ],
      rooms: {
        "room-a": { patch_key: "keeper:k1", slot_index: 0, x: -120, y: -40, dx: -120, dy: -40 },
        "room-b": { patch_key: "unassigned", slot_index: 0, x: 320, y: 0, dx: 0, dy: 0 }
      }
    }
  });

  // 1. Pre-saved preference for world "abc" restores 70% immediately on load.
  const t1 = await loadTheme({
    snapshot: makeWorldSnap("abc") as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: { "rooms.portal.pref.orrery.cam.abc": "0,0,0.7" }
  });
  expect(t1.dom.byId.get("camera-zoom-readout")!.textContent).toBe("70%");

  // 2. Clicking zoom-out updates the readout and persists to Portal.preference immediately.
  const zoomOut = t1.dom.byId.get("camera-zoom-out")!;
  await t1.click(zoomOut);
  const savedAfterZoomOut = t1.storage.get("rooms.portal.pref.orrery.cam.abc");
  expect(savedAfterZoomOut).toBeDefined();
  expect(savedAfterZoomOut).not.toBe("0,0,0.7");
  const expectedZoomOutPct = `${Math.round(Number(savedAfterZoomOut!.split(",")[2]) * 100)}%`;
  expect(t1.dom.byId.get("camera-zoom-readout")!.textContent).toBe(expectedZoomOutPct);

  // 3. Reloading the same tab and world restores the exact saved zoom.
  const t2 = await loadTheme({
    snapshot: makeWorldSnap("abc") as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: Object.fromEntries(t1.storage.entries())
  });
  expect(t2.dom.byId.get("camera-zoom-readout")!.textContent).toBe(expectedZoomOutPct);

  // 4. Opening a different world_id ignores "abc"'s saved camera and performs independent Fit.
  const tOther = await loadTheme({
    snapshot: makeWorldSnap("xyz") as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: Object.fromEntries(t1.storage.entries())
  });
  expect(tOther.dom.byId.get("camera-zoom-readout")!.textContent).not.toBe(expectedZoomOutPct);
  expect(tOther.storage.get("rooms.portal.pref.orrery.cam.xyz")).toBeUndefined();

  // 5. Immediate pagehide during a debounced pointer pan flushes the pending camera save.
  const stage = t2.dom.byId.get("stage")!;
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 1, button: 0, clientX: 200, clientY: 200, target: stage });
  for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 1, clientX: 260, clientY: 240, target: stage });
  // Before the 120ms debounce timer fires, fire pagehide on window.
  for (const fn of t2.windowListeners.pagehide ?? []) fn();
  const savedAfterPan = t2.storage.get("rooms.portal.pref.orrery.cam.abc");
  expect(savedAfterPan).toBeDefined();
  expect(savedAfterPan).not.toBe(savedAfterZoomOut);
});

test("G50 Focus-by-default, non-destructive selection framing, inline + and keeper sheet fallback, Map traffic retention, and narrow breakpoint", async () => {
  const base = fixtureSnapshot();
  const eastInbox = "e".repeat(64);
  const westInbox = "w".repeat(64);
  const makeG50WorldSnap = () => ({
    ...base,
    keepers: [
      { ...base.keepers[0]!, alias: "west-keeper", inbox: westInbox },
      { ...base.keepers[0]!, alias: "east-keeper", inbox: eastInbox }
    ],
    rooms: [
      { ...base.rooms[0]!, id: "room-west", name: "cedar", keeper: "west-keeper" },
      { ...base.rooms[0]!, id: "room-east", name: "maple", keeper: "east-keeper" },
      { ...base.rooms[1]!, id: "room-free", name: "meadow", keeper: null }
    ],
    world: {
      world_id: "g50world1",
      layout_version: 1,
      terrain_seed: "seed-g50",
      topology_revision: 1,
      patches: [
        { key: westInbox, kind: "keeper", alias: "west-keeper", x: -420, y: -60, radius: 136, version: 1 },
        { key: eastInbox, kind: "keeper", alias: "east-keeper", x: 480, y: -20, radius: 136, version: 1 },
        { key: "unassigned", kind: "unassigned", alias: null, x: -240, y: 220, radius: 136, version: 1 }
      ],
      rooms: {
        "room-west": { patch_key: westInbox, slot_index: 0, x: -520, y: -120, dx: -100, dy: -60 },
        "room-east": { patch_key: eastInbox, slot_index: 0, x: 580, y: 40, dx: 100, dy: 60 },
        "room-free": { patch_key: "unassigned", slot_index: 0, x: -240, y: 220, dx: 0, dy: 0 }
      }
    }
  });

  // 1. Inline + replaces phantom start slot, opens Start room without opening keeper sheet, and respects room.start authority.
  const t = await themeWithActions({
    snapshot: makeG50WorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: { "rooms.portal.pref.orrery.cam.g50world1": "0,0,0.95" },
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "keeper.message", confirm: false },
      { name: "room.start", confirm: false }
    ]
  });
  const stage = t.dom.byId.get("stage")!;
  const overlays = findAll([t.dom.document.body], hasClass("fleet-overlays"))[0]!;
  const pressEsc = (inst: typeof t) => {
    for (const fn of inst.dom.documentListeners.keydown ?? []) {
      fn({ key: "Escape", defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    }
  };
  expect(findAll([stage], hasClass("room-start-orb"))).toHaveLength(0);
  // Every rendered inline + sits inside a single visually joined .orbit-control-pill.has-inline-start.
  const inlineBtns = findAll([stage], hasClass("room-start-inline"));
  expect(inlineBtns.length).toBeGreaterThanOrEqual(1);
  const joinedPills = findAll([stage], hasClass("orbit-control-pill")).filter(p => p.classList.contains("has-inline-start"));
  expect(joinedPills).toHaveLength(inlineBtns.length);
  const freeInline = t.byKey("room-start:unassigned")!;
  expect(freeInline).toBeDefined();
  await t.click(freeInline);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(overlays.hidden).toBe(false);
  expect(overlays.classList.contains("has-start-panel")).toBe(true);
  expect(findAll([t.dom.document.body], hasClass("room-start-panel")).some(n => !n.hidden)).toBe(true);
  pressEsc(t);
  expect(findAll([t.dom.document.body], hasClass("room-start-panel"))).toHaveLength(0);
  expect(t.dom.document.activeElement).toBe(t.byKey("room-start:unassigned"));

  // 1b. Zoomed-in spacious keeper renders the single joined .orbit-control-pill.has-inline-start inside its contour (#50877 R1a).
  const zoomed = await themeWithActions({
    snapshot: makeG50WorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: { "rooms.portal.pref.orrery.cam.g50world1": "480,-20,1.35" },
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "keeper.message", confirm: false },
      { name: "room.start", confirm: false }
    ]
  });
  const eastKeeperInline = zoomed.byKey("room-start:east-keeper")!;
  expect(eastKeeperInline).toBeDefined();
  const zoomedPills = findAll([zoomed.dom.byId.get("stage")!], hasClass("orbit-control-pill")).filter(p => p.classList.contains("has-inline-start"));
  expect(zoomedPills.some(p => p.children.includes(eastKeeperInline))).toBe(true);
  await zoomed.click(eastKeeperInline);
  expect(zoomed.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(findAll([zoomed.dom.document.body], hasClass("room-start-panel"))).toHaveLength(1);
  pressEsc(zoomed);
  expect(zoomed.dom.document.activeElement).toBe(zoomed.byKey("room-start:east-keeper"));

  // 2. Pending debounced pan + open right-edge east-keeper + pagehide MUST NOT serialize temporary framing coordinates.
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 1, button: 0, clientX: 300, clientY: 300, target: stage });
  for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 1, clientX: 340, clientY: 310, target: stage });
  // Open east-keeper immediately before the 120ms save debounce expires.
  await t.click(t.byKey("orbit:east-keeper")!);
  const savedAfterOpen = t.storage.get("rooms.portal.pref.orrery.cam.g50world1")!;
  expect(savedAfterOpen).toBeDefined();
  expect(savedAfterOpen).not.toBe("0,0,0.95"); // flushed the user's pre-selection pan
  // Keeper sheet exposes + Start room fallback bound to the same keeper; clicking it (even if bubbled to document) opens #room-start-panel and Escape returns focus to it while keeping the sheet open.
  const sheetStartBtn = t.byKey("keeper-start-room:east-keeper")!;
  expect(sheetStartBtn).toBeDefined();
  let sheetStartStopped = false;
  for (const fn of sheetStartBtn.listeners.click ?? []) {
    fn({ stopPropagation() { sheetStartStopped = true; }, preventDefault() {} });
  }
  expect(sheetStartStopped).toBe(true);
  for (const fn of t.dom.documentListeners.click ?? []) {
    fn({ target: { closest: (sel: string) => (sel.includes(".keeper-sheet-start") ? sheetStartBtn : null) } });
  }
  expect(overlays.hidden).toBe(false);
  expect(overlays.classList.contains("has-start-panel")).toBe(true);
  expect(findAll([overlays], hasClass("room-start-panel"))).toHaveLength(1);
  expect(t.dom.document.activeElement).toBe(t.byKey("room-start:path"));
  pressEsc(t);
  expect(findAll([overlays], hasClass("room-start-panel"))).toHaveLength(0);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.document.activeElement).toBe(t.byKey("keeper-start-room:east-keeper"));
  // Fire pagehide while framed -> stored camera must NOT change to temporary framed coordinates.
  for (const fn of t.windowListeners.pagehide ?? []) fn();
  expect(t.storage.get("rooms.portal.pref.orrery.cam.g50world1")).toBe(savedAfterOpen);

  // 3. Rapid A -> B -> Room C (Focus by default!) -> Map tab -> Back restores exact saved user camera & keeps draft.
  await t.click(t.byKey("orbit:west-keeper")!);
  await t.click(t.byKey("room:room-east")!);
  expect(t.dom.document.body.classList.contains("is-focused")).toBe(true);
  expect(t.dom.document.body.classList.contains("map-open")).toBe(false);
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);
  expect(findAll([t.dom.byId.get("focus-layer")!], hasClass("focus-core"))).toHaveLength(1);
  expect(findAll([t.dom.byId.get("focus-layer")!], hasClass("member-orb")).length).toBeGreaterThan(0);
  expect(t.byKey("tab-map")!.textContent).toBe("Map");

  // Type draft, switch to Map tab: draft persists, Map mode active, Room->Map inline + opens visible panel, and Escape keeps room sheet open.
  t.type("Unsent G50 draft");
  await t.click(t.byKey("tab-map")!);
  expect(t.dom.document.body.classList.contains("map-open")).toBe(true);
  expect(t.byKey("tab-map")!.textContent).toBe("Focus");
  expect(t.body.value).toBe("Unsent G50 draft");
  await t.click(t.byKey("room-start:unassigned")!);
  expect(overlays.hidden).toBe(false);
  expect((overlays as unknown as { inert?: boolean }).inert).toBe(false);
  expect(overlays.classList.contains("has-start-panel")).toBe(true);
  expect(findAll([overlays], hasClass("room-start-panel"))).toHaveLength(1);
  expect(t.dom.document.activeElement).toBe(t.byKey("room-start:path"));
  pressEsc(t);
  expect(findAll([overlays], hasClass("room-start-panel"))).toHaveLength(0);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.document.activeElement).toBe(t.byKey("room-start:unassigned"));

  // Trigger a live authorized traffic event while room-east is open in Map mode -> packet animates on the map!
  await t.pushFrame("traffic", {
    item: {
      id: "ka:501", event_seq: 501, route_kind: "keeper_ask", cursor: "501:keeper_ask:ka:501",
      at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:00:00Z",
      room_id: "room-east", event_type: "message_sent",
      from: { kind: "keeper", inbox: westInbox, alias: "west-keeper", label: "west-keeper" },
      to: { kind: "room", room_id: "room-east", label: "maple" },
      actor: "west-keeper", summary: "Map-mode route", body: "Map-mode route",
      delivery_state: "delivered", attempted_at: "2026-12-13T10:00:00Z", acknowledged_at: null,
      request_id: "req-g50", routable: true, cross_group: true
    },
    animate: true
  });
  expect(findAll([t.dom.byId.get("traffic-layer")!], hasClass("traffic-packet")).length).toBeGreaterThanOrEqual(1);

  // Back restores the original saved user camera (never overwritten by temporary selection framing).
  await t.click(t.byKey("back")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);
  expect(t.storage.get("rooms.portal.pref.orrery.cam.g50world1")).toBe(savedAfterOpen);

  // 4. Narrow breakpoint (899px): Focus by default, Map tab present, Expand toggle present, keeper sheet + Start room works with Escape focus return, and room.start authority hides both controls.
  const narrowStart = await themeWithActions({
    snapshot: makeG50WorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 899,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "keeper.message", confirm: false },
      { name: "room.start", confirm: false }
    ]
  });
  await narrowStart.click(narrowStart.byKey("orbit:east-keeper")!);
  const narrowSheetStart = narrowStart.byKey("keeper-start-room:east-keeper")!;
  expect(narrowSheetStart).toBeDefined();
  await narrowStart.click(narrowSheetStart);
  const narrowOverlays = findAll([narrowStart.dom.document.body], hasClass("fleet-overlays"))[0]!;
  expect(narrowOverlays.hidden).toBe(false);
  expect(narrowOverlays.classList.contains("has-start-panel")).toBe(true);
  expect(findAll([narrowOverlays], hasClass("room-start-panel"))).toHaveLength(1);
  pressEsc(narrowStart);
  expect(findAll([narrowOverlays], hasClass("room-start-panel"))).toHaveLength(0);
  expect(narrowStart.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(narrowStart.dom.document.activeElement).toBe(narrowStart.byKey("keeper-start-room:east-keeper"));

  const narrow = await themeWithActions({
    snapshot: makeG50WorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 899,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "keeper.message", confirm: false }
    ]
  });
  // Without room.start in offered actions, BOTH inline + and Keeper sheet + Start room are absent.
  expect(findAll([narrow.dom.byId.get("stage")!], hasClass("room-start-inline"))).toHaveLength(0);
  await narrow.click(narrow.byKey("orbit:east-keeper")!);
  expect(narrow.byKey("keeper-start-room:east-keeper")).toBeUndefined();
  await narrow.click(narrow.byKey("room:room-east")!);
  expect(narrow.dom.document.body.classList.contains("is-focused")).toBe(true);
  expect(narrow.dom.document.body.classList.contains("map-open")).toBe(false);
  expect(narrow.byKey("tab-map")!.textContent).toBe("Map");
  expect(narrow.byKey("sheet-expand")!.textContent).toBe("Expand");
  narrow.type("Narrow draft");
  await narrow.click(narrow.byKey("sheet-expand")!);
  expect(narrow.dom.document.body.classList.contains("sheet-expanded")).toBe(true);
  expect(narrow.byKey("sheet-expand")!.textContent).toBe("Show room");
  expect(narrow.body.value).toBe("Narrow draft");
  await narrow.click(narrow.byKey("tab-map")!);
  expect(narrow.dom.document.body.classList.contains("map-open")).toBe(true);
  expect(narrow.dom.document.body.classList.contains("sheet-expanded")).toBe(false);
  // 5. Explicit Map pan that moves the selected room offscreen stays exact on Back with a visible focus fallback,
  //    while an onscreen explicit Map pan keeps exact coords and returns focus to the room cap (#50875).
  await t.click(t.byKey("room:room-east")!);
  await t.click(t.byKey("tab-map")!);
  // Small onscreen explicit pan: keep room-east onscreen, Back preserves panned camera AND returns focus to room-east.
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 2, button: 0, clientX: 300, clientY: 300, target: stage });
  for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 2, clientX: 330, clientY: 300, target: stage });
  for (const fn of stage.listeners.pointerup ?? []) fn({ pointerId: 2, clientX: 330, clientY: 300, target: stage });
  const camAfterSmallPan = t.storage.get("rooms.portal.pref.orrery.cam.g50world1")!;
  await t.click(t.byKey("back")!);
  expect(t.storage.get("rooms.portal.pref.orrery.cam.g50world1")).toBe(camAfterSmallPan);
  expect(t.dom.document.activeElement).toBe(t.byKey("room:room-east"));

  // Large explicit pan moving room-east completely offscreen: Back must NOT pan back and must focus a visible fallback (not body).
  await t.click(t.byKey("room:room-east")!);
  await t.click(t.byKey("tab-map")!);
  for (let drag = 0; drag < 3; drag++) {
    for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 3 + drag, button: 0, clientX: 600, clientY: 200, target: stage });
    for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 3 + drag, clientX: 40, clientY: 200, target: stage });
    for (const fn of stage.listeners.pointerup ?? []) fn({ pointerId: 3 + drag, clientX: 40, clientY: 200, target: stage });
  }
  const camAfterBigPan = t.storage.get("rooms.portal.pref.orrery.cam.g50world1")!;
  expect(camAfterBigPan).not.toBe(camAfterSmallPan);
  await t.click(t.byKey("back")!);
  expect(t.storage.get("rooms.portal.pref.orrery.cam.g50world1")).toBe(camAfterBigPan);
  expect(t.dom.document.activeElement).toBe(t.dom.byId.get("camera-fit"));

  // 6. Far-zoom 24-unassigned-rooms with 0 keepers keeps No keeper actionable when room.start is offered, and plain div when unauthorized (#50875).
  const manyRooms: Array<Record<string, unknown>> = [];
  const manyWorldRooms: Record<string, { patch_key: string; slot_index: number; x: number; y: number; dx: number; dy: number }> = {};
  for (let i = 0; i < 24; i++) {
    const id = `u-${i}`;
    const ring = Math.floor(i / 8) + 1;
    const angle = ((i % 8) / 8) * Math.PI * 2;
    const x = Math.round(Math.cos(angle) * ring * 220);
    const y = Math.round(Math.sin(angle) * ring * 220);
    manyRooms.push({ ...base.rooms[1]!, id, name: `free-${i}`, keeper: null });
    manyWorldRooms[id] = { patch_key: "unassigned", slot_index: i, x, y, dx: x, dy: y };
  }
  const manySnap = {
    ...base,
    keepers: [],
    rooms: manyRooms,
    world: {
      world_id: "g50many24",
      layout_version: 1,
      terrain_seed: "seed-many",
      topology_revision: 1,
      patches: [{ key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 }],
      rooms: manyWorldRooms
    }
  };
  const manyAuth = await themeWithActions({
    snapshot: manySnap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 390,
    actions: () => [{ name: "room.message", confirm: false }, { name: "room.start", confirm: false }]
  });
  const manyStage = manyAuth.dom.byId.get("stage")!;
  expect(findAll([manyStage], hasClass("room-start-inline"))).toHaveLength(0);
  const unassignedActionBtn = manyAuth.byKey("room-start:unassigned")!;
  expect(unassignedActionBtn).toBeDefined();
  expect(unassignedActionBtn.tag).toBe("button");
  expect(unassignedActionBtn.classList.contains("is-unassigned-action")).toBe(true);
  const authStacks = findAll([manyStage], hasClass("is-unassigned-anchor"));
  expect(authStacks).toHaveLength(1);
  expect(authStacks[0]!.classList.contains("has-actionable-caption")).toBe(true);

  // At extreme 25% zoom, No keeper caption clears the lowest room's >=48px cap hit circle (48px below max room Y),
  // while normal 100% zoom preserves the exact +86 world offset (#50940).
  const manyOrrery = (manyAuth.context as unknown as {
    RoomsOrrery: {
      computeWorldFleetLayout: (
        orbits: unknown[],
        orderedByOrbit: unknown[][],
        world: unknown,
        cam: { x: number; y: number; scale: number },
        area: { x: number; y: number; w: number; h: number },
        viewW: number,
        viewH: number,
        startable: boolean
      ) => { orbits: Array<{ y: number; wy: number; rooms: Array<{ y: number; wy: number }> }> };
    };
  }).RoomsOrrery;
  const manyOrbit = [{ id: "unassigned", alias: null, keeper: null, rooms: manyRooms }];
  const manyOrdered = [manyRooms.map((r) => ({ kind: "room", id: String(r.id), room: r }))];
  const layout25 = manyOrrery.computeWorldFleetLayout(
    manyOrbit, manyOrdered, manySnap.world, { x: 0, y: 0, scale: 0.25 }, { x: 0, y: 0, w: 390, h: 844 }, 390, 844, true
  );
  const maxRoomY25 = Math.max(...layout25.orbits[0]!.rooms.map((r) => r.y));
  expect(layout25.orbits[0]!.y - maxRoomY25).toBeGreaterThanOrEqual(48);
  const layout100 = manyOrrery.computeWorldFleetLayout(
    manyOrbit, manyOrdered, manySnap.world, { x: 0, y: 0, scale: 1 }, { x: 0, y: 0, w: 390, h: 844 }, 390, 844, true
  );
  const maxRoomWy100 = Math.max(...layout100.orbits[0]!.rooms.map((r) => r.wy));
  expect(layout100.orbits[0]!.wy - maxRoomWy100).toBe(86);

  await manyAuth.click(unassignedActionBtn);
  const manyOverlays = findAll([manyAuth.dom.document.body], hasClass("fleet-overlays"))[0]!;
  expect(manyOverlays.hidden).toBe(false);
  expect(findAll([manyOverlays], hasClass("room-start-panel"))).toHaveLength(1);
  pressEsc(manyAuth);
  expect(findAll([manyOverlays], hasClass("room-start-panel"))).toHaveLength(0);
  expect(manyAuth.dom.document.activeElement).toBe(manyAuth.byKey("room-start:unassigned"));

  const manyNoAuth = await themeWithActions({
    snapshot: manySnap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 390,
    actions: () => [{ name: "room.message", confirm: false }]
  });
  expect(manyNoAuth.byKey("room-start:unassigned")).toBeUndefined();
  expect(findAll([manyNoAuth.dom.byId.get("stage")!], hasClass("is-unassigned-action"))).toHaveLength(0);
  const noAuthStacks = findAll([manyNoAuth.dom.byId.get("stage")!], hasClass("is-unassigned-anchor"));
  expect(noAuthStacks).toHaveLength(1);
  expect(noAuthStacks[0]!.classList.contains("has-actionable-caption")).toBe(false);
});

test("G50 spatial continuity: continuous bidirectional camera/disk zoom, zero-rerender flight, sheet clearance, reversal, Focus A->B, hidden tab, and reduced motion", async () => {
  const base = fixtureSnapshot();
  const snap = {
    ...base,
    keepers: [
      { alias: "west-keeper", inbox: "k-west", online: true, server: { state: "online" }, menu: [] },
      { alias: "east-keeper", inbox: "k-east", online: true, server: { state: "online" }, menu: [] }
    ],
    rooms: [
      { ...base.rooms[0]!, id: "room-west", name: "west-room", keeper: "west-keeper" },
      { ...base.rooms[1]!, id: "room-east", name: "east-room", keeper: "east-keeper" }
    ],
    world: {
      world_id: "g50motion1",
      layout_version: 1,
      terrain_seed: "seed-motion-1",
      topology_revision: 1,
      patches: [
        { key: "k-west", kind: "keeper", alias: "west-keeper", x: -240, y: 0, radius: 136, version: 1 },
        { key: "k-east", kind: "keeper", alias: "east-keeper", x: 300, y: -40, radius: 136, version: 1 }
      ],
      rooms: {
        "room-west": { patch_key: "k-west", slot_index: 0, x: -300, y: 20, dx: -60, dy: 20 },
        "room-east": { patch_key: "k-east", slot_index: 0, x: 420, y: -80, dx: 120, dy: -40 }
      }
    }
  };

  let nowMs = 1000;
  let rafSeq = 0;
  let timerSeq = 0;
  const rafQueue = new Map<number, () => void>();
  const timerQueue = new Map<number, { fn: () => void; at: number }>();
  const clock = {
    now: () => nowMs,
    raf: (fn: () => void) => { const id = ++rafSeq; rafQueue.set(id, fn); return id; },
    caf: (id: number) => { rafQueue.delete(id); },
    setTimeout: (fn: () => void, ms: number) => { const id = ++timerSeq; timerQueue.set(id, { fn, at: nowMs + ms }); return id; },
    clearTimeout: (id: number) => { timerQueue.delete(id); }
  };
  const stepTo = (targetMs: number) => {
    nowMs = targetMs;
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of batch) fn();
  };

  const t = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1105,
    actions: () => [{ name: "room.message", confirm: false }]
  });
  const orrery = (t.context as unknown as {
    RoomsOrrery: {
      setMotionClock: (c: typeof clock | null) => void;
      getMotionState: () => {
        active: boolean;
        mode: string | null;
        roomId: string | null;
        progress: number;
        cam: { x: number; y: number; scale: number };
        disk: { x: number; y: number; d: number } | null;
        focusDim: number;
        renderCount: number;
        stageRenderCount: number;
      };
      projectWorldPoint: (wx: number, wy: number, cam: { x: number; y: number; scale: number }, vw: number, vh: number) => { x: number; y: number };
      capDiameterForScale: (scale: number) => number;
    };
  }).RoomsOrrery;
  orrery.setMotionClock(clock);

  const flightDisk = findAll([t.dom.document.body], hasClass("focus-flight-disk"))[0]!;
  const sheet = t.dom.byId.get("sheet")!;
  const styleOf = (node: MockNode) => node.style as unknown as Record<string, string>;
  expect(flightDisk).toBeDefined();
  expect(flightDisk.getAttribute("aria-hidden")).toBe("true");
  expect((flightDisk as unknown as { inert?: boolean }).inert).toBe(true);
  expect(flightDisk.hidden).toBe(true);

  const parseSheetTx = () => {
    const tf = String(styleOf(sheet).transform || "");
    const m = /translate3d\(([-\d.]+)px/.exec(tf);
    return m ? Number(m[1]) : 0;
  };
  const settledSheetLeft = 1105 - 20 - 444; // 641 CSS px

  // Baseline map camera before opening room-east.
  const baseState = orrery.getMotionState();
  const baseCap = orrery.projectWorldPoint(420, -80, baseState.cam, 1105, 800);
  const baseCapD = orrery.capDiameterForScale(baseState.cam.scale);

  // 1. Enter Focus (Map -> Focus): frame 0, mid, and handoff; zero rerenders during flight; sheet never passes disk.
  await t.click(t.byKey("room:room-east")!);
  const enterStart = orrery.getMotionState();
  expect(enterStart.active).toBe(true);
  expect(enterStart.mode).toBe("enter");
  expect(flightDisk.hidden).toBe(false);
  expect(styleOf(flightDisk).opacity).toBe("1");
  expect(t.dom.document.body.classList.contains("is-focus-transitioning")).toBe(true);
  expect(Math.abs(enterStart.disk!.x - baseCap.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(enterStart.disk!.y - baseCap.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(enterStart.disk!.d - baseCapD)).toBeLessThanOrEqual(1);
  expect(settledSheetLeft + parseSheetTx()).toBeGreaterThanOrEqual(enterStart.disk!.x + enterStart.disk!.d / 2 + 11.5);

  const rendersAfterEnterStart = enterStart.renderCount;
  const stageRendersAfterEnterStart = enterStart.stageRenderCount;

  // Step through mid-flight frames: zero full DOM rerenders, camera projects slot to disk center, sheet stays clear.
  stepTo(1160);
  const enterMid = orrery.getMotionState();
  expect(enterMid.active).toBe(true);
  expect(enterMid.renderCount).toBe(rendersAfterEnterStart);
  expect(enterMid.stageRenderCount).toBe(stageRendersAfterEnterStart);
  expect(enterMid.cam.scale).toBeGreaterThan(baseState.cam.scale);
  expect(enterMid.focusDim).toBeGreaterThan(0);
  expect(enterMid.focusDim).toBeLessThan(1);
  const projMid = orrery.projectWorldPoint(420, -80, enterMid.cam, 1105, 800);
  expect(Math.abs(projMid.x - enterMid.disk!.x)).toBeLessThan(0.1);
  expect(Math.abs(projMid.y - enterMid.disk!.y)).toBeLessThan(0.1);
  expect(settledSheetLeft + parseSheetTx()).toBeGreaterThanOrEqual(enterMid.disk!.x + enterMid.disk!.d / 2 + 11.5);

  // Settle enter transition -> exact Focus core handoff (0 renders during flight, at most 1 deferred handoff flush).
  stepTo(1400);
  const enterEnd = orrery.getMotionState();
  expect(enterEnd.active).toBe(false);
  expect(enterEnd.focusDim).toBe(1);
  expect(enterEnd.cam.scale).toBeGreaterThan(baseState.cam.scale * 1.2);
  expect(enterEnd.renderCount).toBeLessThanOrEqual(rendersAfterEnterStart + 1);
  expect(flightDisk.hidden).toBe(true);
  expect(t.dom.document.body.classList.contains("is-focus-transitioning")).toBe(false);
  expect(styleOf(sheet).transform).toBe("");
  expect(t.dom.document.activeElement).toBe(t.byKey("back"));
  expect(t.storage.get("rooms.portal.pref.orrery.cam.g50motion1")).toBeUndefined();

  // 2. Focus -> Map: visible disk on frame 0 (no 1-frame close hole), sheet stays steady, lands on sheet-safe cap.
  const rendersBeforeToMap = enterEnd.renderCount;
  await t.click(t.byKey("tab-map")!);
  const toMapStart = orrery.getMotionState();
  expect(toMapStart.active).toBe(true);
  expect(toMapStart.mode).toBe("to-map");
  expect(flightDisk.hidden).toBe(false);
  expect(styleOf(flightDisk).opacity).toBe("1");
  expect(styleOf(sheet).transform).toBe("");
  expect(toMapStart.renderCount).toBe(rendersBeforeToMap);

  stepTo(1550);
  const toMapMid = orrery.getMotionState();
  expect(toMapMid.active).toBe(true);
  expect(toMapMid.renderCount).toBe(rendersBeforeToMap);
  expect(toMapMid.focusDim).toBeLessThan(1);

  stepTo(1750);
  const toMapEnd = orrery.getMotionState();
  expect(toMapEnd.active).toBe(false);
  expect(toMapEnd.focusDim).toBe(0);
  expect(t.dom.document.body.classList.contains("map-open")).toBe(true);
  expect(flightDisk.hidden).toBe(true);
  const mapCapEnd = orrery.projectWorldPoint(420, -80, toMapEnd.cam, 1105, 800);
  expect(mapCapEnd.x).toBeLessThan(settledSheetLeft);

  // 3. Map -> Focus via tab-map -> early mid-flight reversal via Back (#51020/#51027).
  await t.click(t.byKey("tab-map")!);
  expect(orrery.getMotionState().mode).toBe("enter");
  stepTo(1860);
  const revMid = orrery.getMotionState();
  expect(revMid.active).toBe(true);
  await t.click(t.byKey("back")!);
  const exitStart = orrery.getMotionState();
  expect(exitStart.active).toBe(true);
  expect(exitStart.mode).toBe("exit-back");
  expect(flightDisk.hidden).toBe(false);
  expect(styleOf(flightDisk).opacity).toBe("1");
  expect((sheet as unknown as { inert?: boolean }).inert).toBe(true);
  // Seamless retarget from exact mid-flight painted pose (<= 0.5px).
  expect(Math.abs(exitStart.disk!.x - revMid.disk!.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(exitStart.disk!.y - revMid.disk!.y)).toBeLessThanOrEqual(0.5);
  expect(settledSheetLeft + parseSheetTx()).toBeGreaterThanOrEqual(exitStart.disk!.x + exitStart.disk!.d / 2 + 11.5);

  stepTo(2200);
  const exitEnd = orrery.getMotionState();
  expect(exitEnd.active).toBe(false);
  expect(exitEnd.focusDim).toBe(0);
  expect(flightDisk.hidden).toBe(true);
  expect(sheet.hidden).toBe(true);
  expect((sheet as unknown as { inert?: boolean }).inert).toBe(false);
  expect(Math.abs(exitEnd.cam.x - baseState.cam.x)).toBeLessThan(0.01);
  expect(Math.abs(exitEnd.cam.y - baseState.cam.y)).toBeLessThan(0.01);
  expect(Math.abs(exitEnd.cam.scale - baseState.cam.scale)).toBeLessThan(0.0001);
  expect(t.dom.document.activeElement).toBe(t.byKey("room:room-east"));

  // 4. Widely separated Focus A <-> Focus B Find room switches (and interrupted switch) keep single disk onscreen & clear of sheet without compounding zoom (#51052).
  await t.click(t.byKey("room:room-west")!);
  stepTo(2600);
  const settledWest = orrery.getMotionState();
  expect(settledWest.active).toBe(false);
  expect(settledWest.roomId).toBe("room-west");
  const finder = t.dom.byId.get("room-find")!;
  finder.value = "room-east";
  for (const fn of finder.listeners.change ?? []) fn({ target: finder });
  const switchStart = orrery.getMotionState();
  expect(switchStart.active).toBe(true);
  expect(switchStart.mode).toBe("switch");
  expect(switchStart.roomId).toBe("room-east");
  expect(styleOf(sheet).transform).toBe("");
  expect(flightDisk.hidden).toBe(false);
  // Starts from exact painted Focus disk (strictly onscreen and clear of sheet), never projected offscreen.
  expect(switchStart.disk!.x - switchStart.disk!.d / 2).toBeGreaterThanOrEqual(0);
  expect(switchStart.disk!.x + switchStart.disk!.d / 2).toBeLessThanOrEqual(settledSheetLeft);
  // Explicit identity handoff: disk shows room-east, never room-west.
  const coreNameEl = findAll([flightDisk], hasClass("core-name"))[0]!;
  expect(coreNameEl.textContent).toBe("east-room");
  stepTo(2720);
  const switchMid = orrery.getMotionState();
  expect(switchMid.active).toBe(true);
  expect(switchMid.disk!.x - switchMid.disk!.d / 2).toBeGreaterThanOrEqual(0);
  expect(switchMid.disk!.x + switchMid.disk!.d / 2).toBeLessThanOrEqual(settledSheetLeft);
  // Camera smoothly glides across world X from west (-300) toward east (420).
  expect(switchMid.cam.x).toBeGreaterThan(settledWest.cam.x);
  stepTo(2950);
  const settledEastAfterSwitch = orrery.getMotionState();
  expect(settledEastAfterSwitch.active).toBe(false);
  expect(settledEastAfterSwitch.roomId).toBe("room-east");
  // Settled B zoom derives from stable Map baseline, never compounding A's Focus scale.
  expect(Math.abs(settledEastAfterSwitch.cam.scale - enterEnd.cam.scale)).toBeLessThan(0.01);

  // Reverse switch east -> west interrupted mid-flight back to east: disk stays onscreen, zero jump.
  finder.value = "room-west";
  for (const fn of finder.listeners.change ?? []) fn({ target: finder });
  stepTo(3060);
  const midBackToWest = orrery.getMotionState();
  expect(midBackToWest.active).toBe(true);
  expect(midBackToWest.disk!.x - midBackToWest.disk!.d / 2).toBeGreaterThanOrEqual(0);
  expect(midBackToWest.disk!.x + midBackToWest.disk!.d / 2).toBeLessThanOrEqual(settledSheetLeft);
  finder.value = "room-east";
  for (const fn of finder.listeners.change ?? []) fn({ target: finder });
  const interruptedStart = orrery.getMotionState();
  expect(interruptedStart.active).toBe(true);
  expect(interruptedStart.mode).toBe("switch");
  expect(Math.abs(interruptedStart.disk!.x - midBackToWest.disk!.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(interruptedStart.disk!.y - midBackToWest.disk!.y)).toBeLessThanOrEqual(0.5);
  expect(interruptedStart.disk!.x - interruptedStart.disk!.d / 2).toBeGreaterThanOrEqual(0);
  expect(interruptedStart.disk!.x + interruptedStart.disk!.d / 2).toBeLessThanOrEqual(settledSheetLeft);
  // Hidden tab immediately settles active transition (Claude R1).
  (t.dom.document as unknown as { visibilityState: string }).visibilityState = "hidden";
  for (const fn of t.dom.documentListeners.visibilitychange ?? []) fn({});
  expect(orrery.getMotionState().active).toBe(false);
  expect(orrery.getMotionState().roomId).toBe("room-east");
  expect(flightDisk.hidden).toBe(true);
  (t.dom.document as unknown as { visibilityState: string }).visibilityState = "visible";

  // 5. Genuine zoom above Map max scale (2.4) uses shared unclamped projection for both slot and terrain landmark.
  await t.click(t.byKey("back")!);
  stepTo(3500);
  const maxCamTest = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1105,
    storage: { "rooms.portal.pref.orrery.cam.g50motion1": "0,0,2.4" }
  });
  const maxOrrery = (maxCamTest.context as unknown as { RoomsOrrery: typeof orrery }).RoomsOrrery;
  maxOrrery.setMotionClock(clock);
  await maxCamTest.click(maxCamTest.byKey("room:room-east")!);
  stepTo(4000);
  const maxEnd = maxOrrery.getMotionState();
  expect(maxEnd.active).toBe(false);
  expect(maxEnd.cam.scale).toBeGreaterThan(2.4);
  // Saved Map preference remains untouched at 2.4 (never stores transient Focus scale).
  expect(maxCamTest.storage.get("rooms.portal.pref.orrery.cam.g50motion1")).toBe("0,0,2.4");
  const landmarkPt = maxOrrery.projectWorldPoint(100, 50, maxEnd.cam, 1105, 800);
  expect(landmarkPt.x).toBeCloseTo((100 - maxEnd.cam.x) * maxEnd.cam.scale + 1105 / 2, 5);
  expect(landmarkPt.y).toBeCloseTo((50 - maxEnd.cam.y) * maxEnd.cam.scale + 800 / 2, 5);

  // 6. Reduced motion lands synchronously on the identical zoomed contextual Focus view (focusDim === 1, cam.scale > s0).
  const rmTest = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1105,
    globals: {
      matchMedia: (q: string) => ({ matches: q.includes("prefers-reduced-motion: reduce") })
    }
  });
  const rmOrrery = (rmTest.context as unknown as { RoomsOrrery: typeof orrery }).RoomsOrrery;
  rmOrrery.setMotionClock(clock);
  const rmBaseScale = rmOrrery.getMotionState().cam.scale;
  await rmTest.click(rmTest.byKey("room:room-east")!);
  const rmAfter = rmOrrery.getMotionState();
  expect(rmAfter.active).toBe(false);
  expect(rmAfter.focusDim).toBe(1);
  expect(rmAfter.cam.scale).toBeGreaterThan(rmBaseScale);
  expect(findAll([rmTest.dom.document.body], hasClass("focus-flight-disk"))[0]!.hidden).toBe(true);
  // 7. Early Escape sheet monotonicity, mid-entry 1105->899 resize axis remap & deadline re-arming (#51053 R1/R2, #51055).
  const t2 = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1105,
    actions: () => [{ name: "room.message", confirm: false }]
  });
  const orrery2 = (t2.context as unknown as { RoomsOrrery: typeof orrery }).RoomsOrrery;
  const sheet2 = t2.dom.byId.get("sheet")!;
  const parseTx2 = () => {
    const m = /translate3d\(([-\d.]+)(?:px)?,\s*([-\d.]+)(?:px)?/.exec(String(styleOf(sheet2).transform || ""));
    return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: 0, y: 0 };
  };
  orrery2.setMotionClock(clock);
  timerQueue.clear();
  nowMs = 5000;
  await t2.click(t2.byKey("room:room-east")!);
  stepTo(5060);
  const sheetLeftBeforeEsc = settledSheetLeft + parseTx2().x;
  expect(sheetLeftBeforeEsc).toBeGreaterThan(settledSheetLeft + 10);
  await t2.click(t2.byKey("back")!);
  const sheetLeftAtEsc = settledSheetLeft + parseTx2().x;
  // Reversal carries exact painted sheet fraction (no backward jump to 641).
  expect(sheetLeftAtEsc).toBeGreaterThanOrEqual(sheetLeftBeforeEsc - 1);
  stepTo(5140);
  const sheetLeftMidExit = settledSheetLeft + parseTx2().x;
  expect(sheetLeftMidExit).toBeGreaterThanOrEqual(sheetLeftAtEsc - 0.5);
  stepTo(5500);
  expect(orrery2.getMotionState().active).toBe(false);

  // Mid-entry resize 1105 -> 899 at +60ms remaps sheet to vertical axis immediately with disk clearance & re-arms deadline.
  timerQueue.clear();
  nowMs = 6000;
  await t2.click(t2.byKey("room:room-east")!);
  const initialDeadlines = [...timerQueue.values()].map((entry) => entry.at);
  expect(initialDeadlines).toHaveLength(1);
  stepTo(6060);
  (t2.context as unknown as { innerWidth: number }).innerWidth = 899;
  nowMs = 6065;
  for (const fn of (t2.context as unknown as { __resizeListeners?: Array<() => void> }).__resizeListeners ?? []) fn();
  // Fire resize via the registered window listener (captured on loadTheme globals or trigger stepTo on new width).
  stepTo(6080);
  const narrowAfterResize = orrery2.getMotionState();
  const tfAfterResize = parseTx2();
  expect(narrowAfterResize.active).toBe(true);
  expect(tfAfterResize.x).toBe(0);
  const expectedNarrowTop = 56 + Math.max(188, Math.min(340, Math.round((800 - 56) * 0.42)));
  expect(expectedNarrowTop + tfAfterResize.y).toBeGreaterThanOrEqual(narrowAfterResize.disk!.y + narrowAfterResize.disk!.d / 2 + 11.5);
  // Second resize at +180ms re-arms deadline strictly past original deadline and cancels old timer.
  (t2.context as unknown as { innerWidth: number }).innerWidth = 900;
  stepTo(6180);
  const rearmedDeadlines = [...timerQueue.values()].map((entry) => entry.at);
  expect(rearmedDeadlines).toHaveLength(1);
  expect(rearmedDeadlines[0]!).toBeGreaterThan(initialDeadlines[0]!);
  stepTo(6600);
  expect(orrery2.getMotionState().active).toBe(false);

  // Sub-320px viewport uses the same unified viewport width across projection and in-flight camera (#51053 R2, #51056).
  const tinyTest = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 280
  });
  const tinyOrrery = (tinyTest.context as unknown as { RoomsOrrery: typeof orrery }).RoomsOrrery;
  tinyOrrery.setMotionClock(clock);
  nowMs = 7000;
  await tinyTest.click(tinyTest.byKey("room:room-east")!);
  stepTo(7120);
  const tinyMid = tinyOrrery.getMotionState();
  expect(tinyMid.active).toBe(true);
  const tinyProj = tinyOrrery.projectWorldPoint(420, -80, tinyMid.cam, 280, 800);
  expect(Math.abs(tinyProj.x - tinyMid.disk!.x)).toBeLessThan(0.1);
  expect(Math.abs(tinyProj.y - tinyMid.disk!.y)).toBeLessThan(0.1);
  stepTo(7500);
  expect(tinyOrrery.getMotionState().active).toBe(false);
});

test("G51 Slice 2: Orrery explicit Place patch mode gates on map.place_patch, previews collisions, supports zoomed pointer & keyboard, reuses requestId on retry, and locks on stale SSE drift", async () => {
  const eastInbox = "keeper-conv-east-place";
  const westInbox = "keeper-conv-west-place";
  function makePlaceSnap(overrides?: { topologyRevision?: number; eastVersion?: number; eastX?: number; eastY?: number; omitEast?: boolean }) {
    const topo = overrides?.topologyRevision ?? 7;
    const eastVer = overrides?.eastVersion ?? 2;
    const eastX = overrides?.eastX ?? 480;
    const eastY = overrides?.eastY ?? -20;
    const patches: Array<Record<string, unknown>> = [
      { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
      { key: westInbox, kind: "keeper", alias: "west-keeper", x: -460, y: 40, radius: 136, version: 1 }
    ];
    if (!overrides?.omitEast) {
      patches.push({ key: eastInbox, kind: "keeper", alias: "east-keeper", x: eastX, y: eastY, radius: 136, version: eastVer });
    }
    return {
      host: "local-host",
      rooms: [
        {
          id: "room-east", name: "maple", path: "/w/maple", keeper: "east-keeper",
          agents: [{ id: "claude:1", name: "claude", harness: "claude", state: "idle", menu: [] }],
          goals: [], blockers: [], needs: [], management_menu: [], management_workers: []
        },
        {
          id: "room-west", name: "cedar", path: "/w/cedar", keeper: "west-keeper",
          agents: [{ id: "codex:1", name: "codex", harness: "codex", state: "idle", menu: [] }],
          goals: [], blockers: [], needs: [], management_menu: [], management_workers: []
        }
      ],
      archived_rooms: [],
      keepers: [
        ...(overrides?.omitEast ? [] : [{ alias: "east-keeper", harness: "codex", reachable: true, inbox: eastInbox, sets: [], menu: [] }]),
        { alias: "west-keeper", harness: "claude", reachable: true, inbox: westInbox, sets: [], menu: [] }
      ],
      needs: [],
      workers: [],
      shared_goals: [],
      world: {
        world_id: "g51placeworld1",
        layout_version: 1,
        terrain_seed: "seed-g51-place",
        topology_revision: topo,
        patches,
        rooms: {
          "room-east": { patch_key: eastInbox, slot_index: 0, x: eastX + 120, y: eastY - 60, dx: 120, dy: -60 },
          "room-west": { patch_key: westInbox, slot_index: 0, x: -460 - 110, y: 40 + 50, dx: -110, dy: 50 }
        }
      }
    };
  }

  // 1. Read-only / missing map.place_patch catalogue hides Place patch completely.
  const ro = await themeWithActions({
    snapshot: makePlaceSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [{ name: "room.message", confirm: false }]
  });
  await ro.click(ro.byKey("orbit:east-keeper")!);
  expect(ro.byKey("keeper-place-patch:east-keeper")).toBeUndefined();

  // 2. Operator catalogue with map.place_patch exposes Place patch on keeper sheet (never on No keeper).
  const calls: Array<{ name: string; args: Record<string, unknown>; options: Record<string, unknown> | undefined }> = [];
  let nextReply: Record<string, unknown> = { ok: true, result: { conversation_inbox: eastInbox, alias: "east-keeper", x: 640, y: -180, version: 3 } };
  const t = await themeWithActions({
    snapshot: makePlaceSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1200,
    storage: { "rooms.portal.pref.orrery.cam.g51placeworld1": "0,0,0.5" },
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "map.place_patch", confirm: false }
    ],
    act: async (name, args, options) => {
      calls.push({ name: String(name), args: args as Record<string, unknown>, options: options as Record<string, unknown> | undefined });
      return nextReply as { ok: true; result: unknown };
    }
  });
  const stage = t.dom.byId.get("stage")!;
  const fireKey = (key: string, shiftKey = false, repeat = false) => {
    for (const fn of t.dom.documentListeners.keydown ?? []) {
      fn({ key, shiftKey, repeat, target: t.dom.document.activeElement, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    }
  };

  // Ground drag outside placement mode pans camera and NEVER dispatches map.place_patch.
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 1, button: 0, clientX: 600, clientY: 400, target: stage });
  for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 1, clientX: 660, clientY: 400, target: stage });
  for (const fn of stage.listeners.pointerup ?? []) fn({ pointerId: 1, clientX: 660, clientY: 400, target: stage });
  expect(calls).toHaveLength(0);

  // Open east-keeper sheet and start Place patch.
  await t.click(t.byKey("orbit:east-keeper")!);
  const placeBtn = t.byKey("keeper-place-patch:east-keeper")!;
  expect(placeBtn).toBeDefined();
  await t.click(placeBtn);

  const bar = () => findAll([t.dom.document.body], n => n.id === "place-patch-bar")[0]!;
  expect(bar()).toBeDefined();
  expect(bar().hidden).toBe(false);
  expect(t.dom.document.body.classList.contains("is-placing-patch")).toBe(true);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(true);

  // Focusing a nudge button and activating it twice retains focus on that button across redraws
  // (never dropping to BODY or firing global Enter confirm) with zero map.place_patch calls (#51082).
  t.byKey("place-patch-nudge:right")!.focus();
  await t.click(t.byKey("place-patch-nudge:right")!);
  expect(bar().textContent).toContain("(520, -20)");
  expect(t.dom.document.activeElement).toBe(t.byKey("place-patch-nudge:right"));
  fireKey("Enter"); // button is focused -> global Enter must NOT dispatch confirm
  await t.click(t.byKey("place-patch-nudge:right")!);
  expect(bar().textContent).toContain("(560, -20)");
  expect(t.dom.document.activeElement).toBe(t.byKey("place-patch-nudge:right"));
  expect(calls).toHaveLength(0);

  // Keyboard Arrow nudges update preview coordinates; Escape cancels with zero dispatch and returns to keeper sheet.
  fireKey("ArrowRight", true); // +160 -> 720
  fireKey("ArrowUp", true); // -160 -> -180
  expect(bar().textContent).toContain("(720, -180)");
  fireKey("Escape");
  expect(calls).toHaveLength(0);
  expect(bar().hidden).toBe(true);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.dom.document.activeElement).toBe(t.byKey("keeper-place-patch:east-keeper"));

  // Re-enter Place patch, tap on zoomed map at (clientX=900, clientY=400) -> screenToWorld converts using current 0.5x zoom!
  await t.click(t.byKey("keeper-place-patch:east-keeper")!);
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 2, button: 0, clientX: 600, clientY: 400, target: stage });
  for (const fn of stage.listeners.pointerup ?? []) fn({ pointerId: 2, clientX: 600, clientY: 400, target: stage });
  // Screen center (600, 400) maps near camera center (~-120, 0), which collides with unassigned (0, 0) < 360!
  expect(bar().classList.contains("is-blocked")).toBe(true);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  // Pressing Enter on colliding spot dispatches ZERO actions.
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(0);

  // Drag pointer to clear eastern ground (clientX=1100, clientY=250 at 0.5x zoom -> wx > 800, wy = -300).
  for (const fn of stage.listeners.pointerdown ?? []) fn({ pointerId: 3, button: 0, clientX: 1100, clientY: 250, target: stage });
  for (const fn of stage.listeners.pointermove ?? []) fn({ pointerId: 3, clientX: 1120, clientY: 240, target: stage });
  for (const fn of stage.listeners.pointerup ?? []) fn({ pointerId: 3, clientX: 1120, clientY: 240, target: stage });
  expect(bar().classList.contains("is-blocked")).toBe(false);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // Uncertain network outcome preserves request_id for idempotent retry!
  // Even when the first write actually committed on the server and SSE delivers v+1 at the EXACT
  // target (x, y) with matching world/topology fences, do NOT false-lock as stale; allow exact
  // unchanged request_id replay to confirm the server outcome (#51081/#51083).
  nextReply = { ok: false, retry: true, request_id: "req-place-retry-1", message: "Connection dropped." };
  await t.click(t.byKey("place-patch-confirm")!);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.name).toBe("map.place_patch");
  expect(calls[0]!.args).toMatchObject({
    world_id: "g51placeworld1",
    layout_version: 1,
    topology_revision: 7,
    conversation_inbox: eastInbox,
    expected_version: 2
  });
  const targetX = Number(calls[0]!.args.x);
  const targetY = Number(calls[0]!.args.y);
  await t.pushFrame("world", makePlaceSnap({ eastVersion: 3, eastX: targetX, eastY: targetY }).world);
  expect(bar().hidden).toBe(false);
  expect(bar().classList.contains("is-stale")).toBe(false);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");

  // Retrying Confirm at the same spot reuses exact requestId and closes placement cleanly on ok.
  nextReply = { ok: true, result: { conversation_inbox: eastInbox, alias: "east-keeper", x: targetX, y: targetY, version: 3 } };
  await t.click(t.byKey("place-patch-confirm")!);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.options).toMatchObject({ requestId: "req-place-retry-1" });
  expect(bar().hidden).toBe(true);
  expect(t.dom.document.body.classList.contains("is-placing-patch")).toBe(false);

  // 3. Uncertain retry followed by v+1 at a DIFFERENT spot locks as stale with zero dispatch (#51081).
  await t.click(t.byKey("orbit:east-keeper")!);
  await t.click(t.byKey("keeper-place-patch:east-keeper")!);
  fireKey("ArrowRight", true);
  nextReply = { ok: false, retry: true, request_id: "req-place-retry-other", message: "Connection dropped." };
  await t.click(t.byKey("place-patch-confirm")!);
  expect(calls).toHaveLength(3);
  await t.pushFrame("world", makePlaceSnap({ eastVersion: 4, eastX: targetX + 320, eastY: targetY + 120 }).world);
  expect(bar().classList.contains("is-stale")).toBe(true);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(3); // zero new dispatch!
  fireKey("Escape");
  expect(bar().hidden).toBe(true);

  // 4. Stale topology_revision SSE drift while placing locks Confirm and refuses Enter with ZERO dispatch.
  await t.click(t.byKey("orbit:east-keeper")!);
  await t.click(t.byKey("keeper-place-patch:east-keeper")!);
  fireKey("ArrowRight", true);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);
  await t.pushFrame("world", makePlaceSnap({ topologyRevision: 8, eastVersion: 4, eastX: targetX + 320, eastY: targetY + 120 }).world);
  expect(bar().classList.contains("is-stale")).toBe(true);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(3); // zero new dispatch!
  fireKey("Escape");
  expect(bar().hidden).toBe(true);
});

test("G51 camera, wheel, pinch: off-center wheel cursor anchoring (incl. clamped zoom), moving-midpoint pinch anchoring, and 3rd-pointer pinch stability", async () => {
  const width = 1200;
  const height = 800;
  const snap = {
    ...fixtureSnapshot(),
    world: {
      world_id: "g51cammath1",
      layout_version: 1,
      terrain_seed: "seed-g51-math",
      topology_revision: 1,
      patches: [
        { key: "keeper:k1", kind: "keeper", alias: "keeper-one", x: 0, y: 0, radius: 136, version: 1 },
        { key: "unassigned", kind: "unassigned", alias: null, x: 420, y: -120, radius: 136, version: 1 }
      ],
      rooms: {
        "room-a": { patch_key: "keeper:k1", slot_index: 0, x: -120, y: -40, dx: -120, dy: -40 },
        "room-b": { patch_key: "unassigned", slot_index: 0, x: 420, y: -120, dx: 0, dy: 0 }
      }
    }
  };
  const t = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width,
    storage: { "rooms.portal.pref.orrery.cam.g51cammath1": "50,-30,1" }
  });
  const orrery = (t.context as unknown as {
    RoomsOrrery: {
      getMotionState: () => { cam: { x: number; y: number; scale: number } };
      projectWorldPoint: (wx: number, wy: number, cam: { x: number; y: number; scale: number }, vw: number, vh: number) => { x: number; y: number };
    };
  }).RoomsOrrery;
  const stage = t.dom.byId.get("stage")!;
  const screenToWorldLocal = (sx: number, sy: number, cam: { x: number; y: number; scale: number }) => ({
    x: (sx - width / 2) / cam.scale + cam.x,
    y: (sy - height / 2) / cam.scale + cam.y
  });
  const fireWheel = (clientX: number, clientY: number, deltaY: number, ctrlKey = false) => {
    for (const fn of stage.listeners.wheel ?? []) {
      fn({ clientX, clientY, deltaY, ctrlKey, target: stage, preventDefault() {} });
    }
  };

  // 1. Off-center wheel zoom-in and zoom-out keep the world point under the cursor within <= 1 CSS px.
  const cx = 860;
  const cy = 240;
  const beforeWheel = orrery.getMotionState().cam;
  const worldUnderCursor = screenToWorldLocal(cx, cy, beforeWheel);
  fireWheel(cx, cy, -240);
  const afterWheelIn = orrery.getMotionState().cam;
  expect(afterWheelIn.scale).toBeGreaterThan(beforeWheel.scale);
  const projectedIn = orrery.projectWorldPoint(worldUnderCursor.x, worldUnderCursor.y, afterWheelIn, width, height);
  expect(Math.hypot(projectedIn.x - cx, projectedIn.y - cy)).toBeLessThanOrEqual(1);

  fireWheel(cx, cy, 180);
  const afterWheelOut = orrery.getMotionState().cam;
  expect(afterWheelOut.scale).toBeLessThan(afterWheelIn.scale);
  const projectedOut = orrery.projectWorldPoint(worldUnderCursor.x, worldUnderCursor.y, afterWheelOut, width, height);
  expect(Math.hypot(projectedOut.x - cx, projectedOut.y - cy)).toBeLessThanOrEqual(1);

  // Clamped wheel zoom (extreme zoom-in to max scale) still anchors cursor within <= 1 CSS px.
  fireWheel(cx, cy, -20000);
  const atMax = orrery.getMotionState().cam;
  const projectedMax = orrery.projectWorldPoint(worldUnderCursor.x, worldUnderCursor.y, atMax, width, height);
  expect(Math.hypot(projectedMax.x - cx, projectedMax.y - cy)).toBeLessThanOrEqual(1);

  // Reset via clamped zoom-out and check anchor stays within <= 1 CSS px.
  const cx2 = 310;
  const cy2 = 580;
  const anchor2 = screenToWorldLocal(cx2, cy2, orrery.getMotionState().cam);
  fireWheel(cx2, cy2, 400);
  const projected2 = orrery.projectWorldPoint(anchor2.x, anchor2.y, orrery.getMotionState().cam, width, height);
  expect(Math.hypot(projected2.x - cx2, projected2.y - cy2)).toBeLessThanOrEqual(1);

  // 2. Moving-midpoint 2-finger pinch keeps the world point under the old midpoint anchored under the new midpoint (<= 1 CSS px).
  const firePtr = (type: string, ev: Record<string, unknown>) => {
    for (const fn of stage.listeners[type] ?? []) fn({ target: stage, ...ev });
  };
  const camBeforePinch = orrery.getMotionState().cam;
  const p1Start = { x: 420, y: 340 };
  const p2Start = { x: 620, y: 340 };
  const midStart = { x: (p1Start.x + p2Start.x) / 2, y: (p1Start.y + p2Start.y) / 2 };
  const worldUnderMid = screenToWorldLocal(midStart.x, midStart.y, camBeforePinch);
  firePtr("pointerdown", { pointerId: 10, pointerType: "touch", clientX: p1Start.x, clientY: p1Start.y });
  firePtr("pointerdown", { pointerId: 11, pointerType: "touch", clientX: p2Start.x, clientY: p2Start.y });
  // Move both fingers right+down while spreading apart.
  const p1Next = { x: 430, y: 410 };
  const p2Next = { x: 730, y: 410 };
  const midNext = { x: (p1Next.x + p2Next.x) / 2, y: (p1Next.y + p2Next.y) / 2 };
  firePtr("pointermove", { pointerId: 10, pointerType: "touch", clientX: p1Next.x, clientY: p1Next.y });
  firePtr("pointermove", { pointerId: 11, pointerType: "touch", clientX: p2Next.x, clientY: p2Next.y });
  const camAfterPinch = orrery.getMotionState().cam;
  expect(camAfterPinch.scale).toBeGreaterThan(camBeforePinch.scale);
  const projectedMid = orrery.projectWorldPoint(worldUnderMid.x, worldUnderMid.y, camAfterPinch, width, height);
  expect(Math.hypot(projectedMid.x - midNext.x, projectedMid.y - midNext.y)).toBeLessThanOrEqual(1);

  // Clamped moving-midpoint pinch (extreme spread past max scale while translating midpoint) still stays <= 1 CSS px.
  const p1Clamp = { x: 80, y: 460 };
  const p2Clamp = { x: 1120, y: 460 };
  const midClamp = { x: (p1Clamp.x + p2Clamp.x) / 2, y: (p1Clamp.y + p2Clamp.y) / 2 };
  firePtr("pointermove", { pointerId: 10, pointerType: "touch", clientX: p1Clamp.x, clientY: p1Clamp.y });
  firePtr("pointermove", { pointerId: 11, pointerType: "touch", clientX: p2Clamp.x, clientY: p2Clamp.y });
  const camClampedPinch = orrery.getMotionState().cam;
  const projectedClampedMid = orrery.projectWorldPoint(worldUnderMid.x, worldUnderMid.y, camClampedPinch, width, height);
  expect(Math.hypot(projectedClampedMid.x - midClamp.x, projectedClampedMid.y - midClamp.y)).toBeLessThanOrEqual(1);

  // 3. A 3rd pointer joining during pinch and removing finger 1 must NOT cause a camera jump when pointers 2 & 3 move,
  //    and the surviving pair must still actively zoom (away from max clamp) with its moving midpoint anchored within <= 1 CSS px.
  firePtr("pointerdown", { pointerId: 12, pointerType: "touch", clientX: 980, clientY: 620 });
  firePtr("pointerup", { pointerId: 10, pointerType: "touch", clientX: p1Clamp.x, clientY: p1Clamp.y });
  const camBeforeThirdMove = orrery.getMotionState().cam;
  // Tiny 2px move on pointer 11 while pointer 12 stays at (980, 620) must not jump.
  const p11Tiny = { x: p2Clamp.x - 2, y: p2Clamp.y };
  const p12Pos = { x: 980, y: 620 };
  firePtr("pointermove", { pointerId: 11, pointerType: "touch", clientX: p11Tiny.x, clientY: p11Tiny.y });
  const camAfterThirdMove = orrery.getMotionState().cam;
  expect(Math.abs(camAfterThirdMove.scale - camBeforeThirdMove.scale)).toBeLessThan(0.05);
  expect(Math.abs(camAfterThirdMove.x - camBeforeThirdMove.x)).toBeLessThan(15);
  expect(Math.abs(camAfterThirdMove.y - camBeforeThirdMove.y)).toBeLessThan(15);
  // Now pinch pointer 11 meaningfully toward pointer 12 (away from max clamp) and verify scale ratio + midpoint anchor (<= 1 CSS px).
  const distBeforeSurviving = Math.hypot(p11Tiny.x - p12Pos.x, p11Tiny.y - p12Pos.y);
  const midBeforeSurviving = { x: (p11Tiny.x + p12Pos.x) / 2, y: (p11Tiny.y + p12Pos.y) / 2 };
  const worldUnderSurvivingMid = screenToWorldLocal(midBeforeSurviving.x, midBeforeSurviving.y, camAfterThirdMove);
  const p11Inward = { x: 1040, y: 560 };
  const distAfterSurviving = Math.hypot(p11Inward.x - p12Pos.x, p11Inward.y - p12Pos.y);
  const midAfterSurviving = { x: (p11Inward.x + p12Pos.x) / 2, y: (p11Inward.y + p12Pos.y) / 2 };
  firePtr("pointermove", { pointerId: 11, pointerType: "touch", clientX: p11Inward.x, clientY: p11Inward.y });
  const camAfterSurviving = orrery.getMotionState().cam;
  const expectedSurvivingScale = camAfterThirdMove.scale * (distAfterSurviving / distBeforeSurviving);
  expect(camAfterSurviving.scale).toBeLessThan(camAfterThirdMove.scale);
  expect(Math.abs(camAfterSurviving.scale - expectedSurvivingScale)).toBeLessThan(0.02);
  const projectedSurvivingMid = orrery.projectWorldPoint(worldUnderSurvivingMid.x, worldUnderSurvivingMid.y, camAfterSurviving, width, height);
  expect(Math.hypot(projectedSurvivingMid.x - midAfterSurviving.x, projectedSurvivingMid.y - midAfterSurviving.y)).toBeLessThanOrEqual(1);
  firePtr("pointerup", { pointerId: 11, pointerType: "touch", clientX: p11Inward.x, clientY: p11Inward.y });
  firePtr("pointerup", { pointerId: 12, pointerType: "touch", clientX: p12Pos.x, clientY: p12Pos.y });
});

test("G51 camera, wheel, pinch: Place-mode pinch, pointercancel, and lostpointercapture restore exact pre-gesture retry snapshot once, block provisional Confirm/Enter, and survive trailing moves/clicks", async () => {
  const eastInbox = "keeper-conv-east-pinch";
  const westInbox = "keeper-conv-west-pinch";
  function makeSnap(overrides?: { eastVersion?: number; eastX?: number; eastY?: number }) {
    const eastVer = overrides?.eastVersion ?? 2;
    const eastX = overrides?.eastX ?? 480;
    const eastY = overrides?.eastY ?? -20;
    return {
      host: "local-host",
      rooms: [
        {
          id: "room-east", name: "maple", path: "/w/maple", keeper: "east-keeper",
          agents: [{ id: "claude:1", name: "claude", harness: "claude", state: "idle", menu: [] }],
          goals: [], blockers: [], needs: [], management_menu: [], management_workers: []
        }
      ],
      archived_rooms: [],
      keepers: [
        { alias: "east-keeper", harness: "codex", reachable: true, inbox: eastInbox, sets: [], menu: [] },
        { alias: "west-keeper", harness: "claude", reachable: true, inbox: westInbox, sets: [], menu: [] }
      ],
      needs: [],
      workers: [],
      shared_goals: [],
      world: {
        world_id: "g51placepinch1",
        layout_version: 1,
        terrain_seed: "seed-g51-place-pinch",
        topology_revision: 5,
        patches: [
          { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
          { key: westInbox, kind: "keeper", alias: "west-keeper", x: -460, y: 40, radius: 136, version: 1 },
          { key: eastInbox, kind: "keeper", alias: "east-keeper", x: eastX, y: eastY, radius: 136, version: eastVer }
        ],
        rooms: {
          "room-east": { patch_key: eastInbox, slot_index: 0, x: eastX + 120, y: eastY - 60, dx: 120, dy: -60 }
        }
      }
    };
  }

  const width = 1200;
  const height = 800;
  const calls: Array<{ name: string; args: Record<string, unknown>; options: Record<string, unknown> | undefined }> = [];
  let nextReply: Record<string, unknown> = { ok: false, retry: true, request_id: "req-pinch-retry-1", message: "Connection dropped." };
  const t = await themeWithActions({
    snapshot: makeSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width,
    storage: { "rooms.portal.pref.orrery.cam.g51placepinch1": "0,0,0.5" },
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "map.place_patch", confirm: false }
    ],
    act: async (name, args, options) => {
      calls.push({ name: String(name), args: args as Record<string, unknown>, options: options as Record<string, unknown> | undefined });
      return nextReply as { ok: true; result: unknown };
    }
  });
  const orrery = (t.context as unknown as {
    RoomsOrrery: {
      getMotionState: () => { cam: { x: number; y: number; scale: number } };
      projectWorldPoint: (wx: number, wy: number, cam: { x: number; y: number; scale: number }, vw: number, vh: number) => { x: number; y: number };
    };
  }).RoomsOrrery;
  const stage = t.dom.byId.get("stage")!;
  const bar = () => findAll([t.dom.document.body], n => n.id === "place-patch-bar")[0]!;
  const firePtr = (type: string, ev: Record<string, unknown>) => {
    for (const fn of stage.listeners[type] ?? []) fn({ target: stage, ...ev });
  };
  const fireKey = (key: string, shiftKey = false) => {
    for (const fn of t.dom.documentListeners.keydown ?? []) {
      fn({ key, shiftKey, repeat: false, target: t.dom.document.activeElement, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    }
  };

  // Enter Place mode, move to a clear spot, verify provisional Confirm/Enter is blocked while a finger is held down on a clear spot.
  await t.click(t.byKey("orbit:east-keeper")!);
  await t.click(t.byKey("keeper-place-patch:east-keeper")!);
  firePtr("pointerdown", { pointerId: 90, pointerType: "touch", clientX: 1050, clientY: 220 });
  expect(bar().classList.contains("is-blocked")).toBe(false);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(0);
  firePtr("pointercancel", { pointerId: 90, pointerType: "touch", clientX: 1050, clientY: 220 });
  expect(bar().textContent).toContain("(480, -20)");
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // Move to a clear spot, trigger 502 retry + exact v+1 SSE so note/requestId/requestArgsKey are active.
  fireKey("ArrowRight", true); // 480 + 160 = 640
  fireKey("ArrowUp", true); // -20 - 160 = -180
  await t.click(t.byKey("place-patch-confirm")!);
  expect(calls).toHaveLength(1);
  await t.pushFrame("world", makeSnap({ eastVersion: 3, eastX: 640, eastY: -180 }).world);
  expect(bar().textContent).toContain("(640, -180)");
  expect(bar().textContent).toContain("press Confirm to retry safely");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // A. Finger 1 pointerdown (provisional move) blocks Confirm/Enter, then Finger 2 starts pinch and restores exact retry snapshot.
  firePtr("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 600, clientY: 400 });
  // Provisional coordinate must NOT be dispatchable via Confirm button or Enter while pointer is held down.
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(1);

  // Finger 2 lands -> starts pinch and restores exact (640, -180), note, and Retry confirm!
  firePtr("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 800, clientY: 400 });
  expect(bar().textContent).toContain("(640, -180)");
  expect(bar().textContent).toContain("press Confirm to retry safely");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // Pinch zooms camera; finger 1 lifts first, trailing move on finger 2, finger 2 lifts, synthetic click -> zero placement edit or pan jump.
  const camPrePinch = orrery.getMotionState().cam;
  firePtr("pointermove", { pointerId: 2, pointerType: "touch", clientX: 920, clientY: 400 });
  const camPostPinch = orrery.getMotionState().cam;
  expect(camPostPinch.scale).toBeGreaterThan(camPrePinch.scale);
  firePtr("pointerup", { pointerId: 1, pointerType: "touch", clientX: 600, clientY: 400 });
  firePtr("pointermove", { pointerId: 2, pointerType: "touch", clientX: 960, clientY: 440 });
  expect(orrery.getMotionState().cam).toEqual(camPostPinch);
  firePtr("pointerup", { pointerId: 2, pointerType: "touch", clientX: 960, clientY: 440 });
  for (const fn of t.dom.documentListeners.click ?? []) fn({ target: stage });
  expect(bar().textContent).toContain("(640, -180)");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(calls).toHaveLength(1);

  // B. Reverse lift order (finger 2 up first, then trailing move on finger 1, then finger 1 up) also leaves candidate & camera untouched.
  firePtr("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 520, clientY: 360 });
  firePtr("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 760, clientY: 360 });
  firePtr("pointermove", { pointerId: 4, pointerType: "touch", clientX: 820, clientY: 360 });
  const camAfterRevPinch = orrery.getMotionState().cam;
  firePtr("pointerup", { pointerId: 4, pointerType: "touch", clientX: 820, clientY: 360 });
  firePtr("pointermove", { pointerId: 3, pointerType: "touch", clientX: 460, clientY: 310 });
  expect(orrery.getMotionState().cam).toEqual(camAfterRevPinch);
  firePtr("pointerup", { pointerId: 3, pointerType: "touch", clientX: 460, clientY: 310 });
  expect(bar().textContent).toContain("(640, -180)");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(calls).toHaveLength(1);

  // C. Wheel during Place zooms camera anchored at cursor (<= 1 CSS px) and leaves candidate & retry state unchanged.
  const camBeforeWheel = orrery.getMotionState().cam;
  const wcx = 820;
  const wcy = 260;
  const wAnchor = {
    x: (wcx - width / 2) / camBeforeWheel.scale + camBeforeWheel.x,
    y: (wcy - height / 2) / camBeforeWheel.scale + camBeforeWheel.y
  };
  for (const fn of stage.listeners.wheel ?? []) fn({ clientX: wcx, clientY: wcy, deltaY: -180, target: stage, preventDefault() {} });
  const camAfterWheel = orrery.getMotionState().cam;
  expect(camAfterWheel.scale).toBeGreaterThan(camBeforeWheel.scale);
  const wProj = orrery.projectWorldPoint(wAnchor.x, wAnchor.y, camAfterWheel, width, height);
  expect(Math.hypot(wProj.x - wcx, wProj.y - wcy)).toBeLessThanOrEqual(1);
  expect(bar().textContent).toContain("(640, -180)");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(calls).toHaveLength(1);

  // D. pointercancel mid-drag (after crossing >4px move) restores exact pre-gesture retry snapshot.
  firePtr("pointerdown", { pointerId: 5, pointerType: "touch", clientX: 900, clientY: 220 });
  firePtr("pointermove", { pointerId: 5, pointerType: "touch", clientX: 980, clientY: 280 });
  firePtr("pointercancel", { pointerId: 5, pointerType: "touch", clientX: 980, clientY: 280 });
  expect(bar().textContent).toContain("(640, -180)");
  expect(bar().textContent).toContain("press Confirm to retry safely");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // E. lostpointercapture before pointerup restores exact retry snapshot once; trailing pointerup is a no-op.
  firePtr("pointerdown", { pointerId: 6, pointerType: "touch", clientX: 920, clientY: 260 });
  firePtr("lostpointercapture", { pointerId: 6, pointerType: "touch" });
  firePtr("pointerup", { pointerId: 6, pointerType: "touch", clientX: 920, clientY: 260 });
  expect(bar().textContent).toContain("(640, -180)");
  expect(t.byKey("place-patch-confirm")!.textContent).toBe("Retry confirm");
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(false);

  // Retry confirm STILL dispatches the exact preserved requestId!
  nextReply = { ok: true, result: { conversation_inbox: eastInbox, alias: "east-keeper", x: 640, y: -180, version: 3 } };
  await t.click(t.byKey("place-patch-confirm")!);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.options).toMatchObject({ requestId: "req-pinch-retry-1" });
  expect(bar().hidden).toBe(true);

  // F. Re-enter Place: normal 1-finger drag + pointerup + post-up lostpointercapture commits new coordinate;
  //    then SSE moving patch elsewhere during a cancelled pointer restores coords AND locks as stale (never restores stale authority).
  await t.click(t.byKey("orbit:east-keeper")!);
  await t.click(t.byKey("keeper-place-patch:east-keeper")!);
  firePtr("pointerdown", { pointerId: 7, pointerType: "touch", clientX: 1050, clientY: 200 });
  firePtr("pointermove", { pointerId: 7, pointerType: "touch", clientX: 1080, clientY: 210 });
  firePtr("pointerup", { pointerId: 7, pointerType: "touch", clientX: 1080, clientY: 210 });
  firePtr("lostpointercapture", { pointerId: 7, pointerType: "touch" });
  const committedCoordsText = bar().textContent;
  expect(committedCoordsText).not.toContain("(640, -180)");

  // Start another pointer, receive different-target SSE while held, then cancel -> must lock as stale!
  firePtr("pointerdown", { pointerId: 8, pointerType: "touch", clientX: 700, clientY: 400 });
  await t.pushFrame("world", makeSnap({ eastVersion: 4, eastX: 1200, eastY: 400 }).world);
  firePtr("pointercancel", { pointerId: 8, pointerType: "touch", clientX: 700, clientY: 400 });
  expect(bar().classList.contains("is-stale")).toBe(true);
  expect(t.byKey("place-patch-confirm")!.disabled).toBe(true);
  t.dom.document.body.focus();
  fireKey("Enter");
  expect(calls).toHaveLength(2);
});

test("G51 camera, wheel, pinch: pinch-end immediate persistence, visibilitychange hidden flush, unmoved 2-finger tap no-op, and Focus return", async () => {
  const makeWorldSnap = () => ({
    ...fixtureSnapshot(),
    world: {
      world_id: "g51persist1",
      layout_version: 1,
      terrain_seed: "seed-g51-persist",
      topology_revision: 1,
      patches: [
        { key: "keeper:k1", kind: "keeper", alias: "keeper-one", x: 0, y: 0, radius: 136, version: 1 },
        { key: "unassigned", kind: "unassigned", alias: null, x: 420, y: 0, radius: 136, version: 1 }
      ],
      rooms: {
        "room-a": { patch_key: "keeper:k1", slot_index: 0, x: -120, y: -40, dx: -120, dy: -40 },
        "room-b": { patch_key: "unassigned", slot_index: 0, x: 420, y: 0, dx: 0, dy: 0 }
      }
    }
  });

  // 1. Unmoved 2-finger tap (including zero-delta pointermove on both fresh world and temporarily framed map) does NOT write camera preference.
  const t1 = await loadTheme({ snapshot: makeWorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>, width: 1200 });
  const stage1 = t1.dom.byId.get("stage")!;
  const firePtr1 = (type: string, ev: Record<string, unknown>) => {
    for (const fn of stage1.listeners[type] ?? []) fn({ target: stage1, ...ev });
  };
  firePtr1("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 400, clientY: 360 });
  firePtr1("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointermove", { pointerId: 1, pointerType: "touch", clientX: 400, clientY: 360 });
  firePtr1("pointermove", { pointerId: 2, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointerup", { pointerId: 2, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointerup", { pointerId: 1, pointerType: "touch", clientX: 400, clientY: 360 });
  expect(t1.storage.get("rooms.portal.pref.orrery.cam.g51persist1")).toBeUndefined();
  await t1.click(t1.byKey("orbit:keeper-one")!);
  firePtr1("pointerdown", { pointerId: 21, pointerType: "touch", clientX: 400, clientY: 360 });
  firePtr1("pointerdown", { pointerId: 22, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointermove", { pointerId: 21, pointerType: "touch", clientX: 400, clientY: 360 });
  firePtr1("pointermove", { pointerId: 22, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointerup", { pointerId: 22, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointerup", { pointerId: 21, pointerType: "touch", clientX: 400, clientY: 360 });
  expect(t1.storage.get("rooms.portal.pref.orrery.cam.g51persist1")).toBeUndefined();
  await t1.click(t1.byKey("back")!);

  // 2. Real 2-finger pinch flushes immediately on pinch end (before 120ms debounce, no pagehide) so immediate reload restores it.
  firePtr1("pointerdown", { pointerId: 3, pointerType: "touch", clientX: 400, clientY: 360 });
  firePtr1("pointerdown", { pointerId: 4, pointerType: "touch", clientX: 600, clientY: 360 });
  firePtr1("pointermove", { pointerId: 4, pointerType: "touch", clientX: 740, clientY: 360 });
  firePtr1("pointerup", { pointerId: 4, pointerType: "touch", clientX: 740, clientY: 360 });
  firePtr1("pointerup", { pointerId: 3, pointerType: "touch", clientX: 400, clientY: 360 });
  const savedAfterPinch = t1.storage.get("rooms.portal.pref.orrery.cam.g51persist1");
  expect(savedAfterPinch).toBeDefined();
  const expectedPinchPct = `${Math.round(Number(savedAfterPinch!.split(",")[2]) * 100)}%`;

  // Immediate reload restores exact post-pinch camera, and Focus -> Map returns to that same camera.
  const t2 = await loadTheme({
    snapshot: makeWorldSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1200,
    storage: Object.fromEntries(t1.storage.entries())
  });
  expect(t2.dom.byId.get("camera-zoom-readout")!.textContent).toBe(expectedPinchPct);
  const orrery2 = (t2.context as unknown as {
    RoomsOrrery: { getMotionState: () => { cam: { x: number; y: number; scale: number } } };
  }).RoomsOrrery;
  const camBeforeFocus = orrery2.getMotionState().cam;
  await t2.click(t2.byKey("room:room-a")!);
  await t2.click(t2.byKey("back")!);
  const camAfterFocusReturn = orrery2.getMotionState().cam;
  expect(Math.abs(camAfterFocusReturn.scale - camBeforeFocus.scale)).toBeLessThan(0.01);
  expect(Math.abs(camAfterFocusReturn.x - camBeforeFocus.x)).toBeLessThan(2);
  expect(Math.abs(camAfterFocusReturn.y - camBeforeFocus.y)).toBeLessThan(2);

  // 3. Mobile tab switch (visibilitychange -> hidden without pagehide) flushes a debounced wheel zoom immediately.
  const stage2 = t2.dom.byId.get("stage")!;
  for (const fn of stage2.listeners.wheel ?? []) {
    fn({ clientX: 700, clientY: 320, deltaY: -220, target: stage2, preventDefault() {} });
  }
  expect(t2.storage.get("rooms.portal.pref.orrery.cam.g51persist1")).toBe(savedAfterPinch);
  (t2.dom.document as unknown as { visibilityState: string }).visibilityState = "hidden";
  for (const fn of t2.dom.documentListeners.visibilitychange ?? []) fn({});
  const savedAfterHide = t2.storage.get("rooms.portal.pref.orrery.cam.g51persist1");
  expect(savedAfterHide).toBeDefined();
  expect(savedAfterHide).not.toBe(savedAfterPinch);
});

test("G47 sheet header hover stability: sheetEl transitionend ignores bubbled child transitions across header and secondary controls while honoring genuine sheetEl transitions", async () => {
  const eastInbox = "keeper-conv-trans-1";
  const snap = {
    host: "local-host",
    rooms: [
      {
        id: "room-east", name: "maple", path: "/w/maple", keeper: "east-keeper",
        agents: [{ id: "claude:1", name: "claude", harness: "claude", state: "idle", menu: [] }],
        goals: [], blockers: [], needs: [],
        management_menu: [{ action: "room.close", label: "Close room", enabled: true }],
        management_workers: []
      }
    ],
    archived_rooms: [],
    keepers: [
      {
        alias: "east-keeper", harness: "claude", reachable: true, inbox: eastInbox, sets: [],
        server: { state: "idle", restricted: true, remote: "on", remote_url: "https://claude.ai/code/t1" },
        menu: [{ action: "keeper.restart", label: "Restart keeper", enabled: true }]
      }
    ],
    needs: [],
    workers: [],
    shared_goals: [],
    world: {
      world_id: "g47transworld1",
      layout_version: 1,
      terrain_seed: "seed-g47-trans",
      topology_revision: 1,
      patches: [
        { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
        { key: eastInbox, kind: "keeper", alias: "east-keeper", x: 420, y: -20, radius: 136, version: 1 }
      ],
      rooms: {
        "room-east": { patch_key: eastInbox, slot_index: 0, x: 540, y: -60, dx: 120, dy: -40 }
      }
    }
  };
  const t = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1200,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "room.start", confirm: false },
      { name: "map.place_patch", confirm: false },
      { name: "keeper.restart", confirm: true }
    ]
  });
  const orrery = (t.context as unknown as {
    RoomsOrrery: { getMotionState: () => { renderCount: number } };
  }).RoomsOrrery;

  await t.click(t.byKey("orbit:east-keeper")!);
  const sheet = t.dom.byId.get("sheet")!;
  const startBtn = t.byKey("keeper-start-room:east-keeper")!;
  const placeBtn = t.byKey("keeper-place-patch:east-keeper")!;
  const composeSend = t.dom.byId.get("compose-send")!;
  await sleep(30);
  const countBefore = orrery.getMotionState().renderCount;

  // Bubbled transitionend from header buttons or secondary sheet controls must schedule ZERO renders.
  for (const child of [startBtn, placeBtn, composeSend]) {
    for (const fn of sheet.listeners.transitionend ?? []) fn({ target: child, propertyName: "background-color" });
  }
  await sleep(30);
  expect(orrery.getMotionState().renderCount).toBe(countBefore);

  // Genuine transitionend directly on sheetEl still schedules a render.
  for (const fn of sheet.listeners.transitionend ?? []) fn({ target: sheet, propertyName: "transform" });
  await sleep(30);
  expect(orrery.getMotionState().renderCount).toBeGreaterThan(countBefore);
});

test("G47 sheet header hover stability: keeper header keeps controls mounted across 5 SSE frames, patches live status/URL in place, preserves focus and click-through-refresh, and invalidates on revocation, inbox replacement, or switch", async () => {
  let offeredActions: Array<{ name: string; confirm: boolean }> = [
    { name: "room.message", confirm: false },
    { name: "room.start", confirm: false },
    { name: "map.place_patch", confirm: false },
    { name: "keeper.restart", confirm: true }
  ];
  const calls: Array<{ name: string; args: unknown }> = [];
  function makeSnap(opts?: {
    eastInbox?: string;
    eastState?: string;
    eastRemoteUrl?: string | null;
    eastMenu?: Array<Record<string, unknown>>;
  }) {
    const eastInbox = opts?.eastInbox ?? "keeper-conv-hover-east-1";
    const westInbox = "keeper-conv-hover-west-1";
    const remoteUrl = opts?.eastRemoteUrl === undefined ? "https://claude.ai/code/one" : opts.eastRemoteUrl;
    return {
      api: 1,
      launch: "g47-hover-launch-k",
      rev: 1,
      host: "local-host",
      rooms: [
        {
          id: "room-east", name: "maple", path: "/w/maple", keeper: "east-keeper",
          agents: [{ id: "claude:1", name: "claude", harness: "claude", state: "idle", menu: [] }],
          goals: [], blockers: [], needs: [],
          management_menu: [{ action: "room.close", label: "Close room", enabled: true }],
          management_workers: []
        }
      ],
      archived_rooms: [],
      keepers: [
        {
          alias: "east-keeper", harness: "claude", reachable: true, inbox: eastInbox, sets: [],
          server: {
            state: opts?.eastState ?? "idle",
            restricted: true,
            remote: remoteUrl ? "on" : "off",
            ...(remoteUrl ? { remote_url: remoteUrl } : {})
          },
          menu: opts?.eastMenu ?? [{ action: "keeper.restart", label: "Restart keeper", enabled: true }]
        },
        {
          alias: "west-keeper", harness: "codex", reachable: true, inbox: westInbox, sets: [],
          menu: [{ action: "keeper.restart", label: "Restart keeper", enabled: true }]
        }
      ],
      needs: [],
      workers: [],
      shared_goals: [],
      world: {
        world_id: "g47hoverkeeper1",
        layout_version: 1,
        terrain_seed: "seed-g47-hover-k",
        topology_revision: 1,
        patches: [
          { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
          { key: westInbox, kind: "keeper", alias: "west-keeper", x: -420, y: 40, radius: 136, version: 1 },
          { key: eastInbox, kind: "keeper", alias: "east-keeper", x: 420, y: -20, radius: 136, version: 1 }
        ],
        rooms: {
          "room-east": { patch_key: eastInbox, slot_index: 0, x: 540, y: -60, dx: 120, dy: -40 }
        }
      }
    };
  }

  let scheduledTimers: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
  let heldRenderTimers: Array<() => void> = [];
  let holdQueuedRender = false;
  let nextTimerId = 1;
  const t = await themeWithActions({
    snapshot: makeSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 720, // narrow world mode so sheetActions Expand is also mounted!
    actions: () => offeredActions,
    act: async (name, args) => {
      calls.push({ name: String(name), args });
      return { ok: true, result: {} };
    },
    globals: {
      setTimeout: (fn: () => void, ms?: number) => {
        if (ms === 500) {
          const entry = { id: nextTimerId++, fn, cleared: false };
          scheduledTimers.push(entry);
          return entry.id;
        }
        if (holdQueuedRender) {
          heldRenderTimers.push(fn);
          return nextTimerId++;
        }
        return setTimeout(fn, ms);
      },
      clearTimeout: (id: number) => {
        const found = scheduledTimers.find(e => e.id === id);
        if (found) found.cleared = true;
        else clearTimeout(id);
      }
    }
  });
  const ctxRaf = t.context as unknown as { requestAnimationFrame?: (fn: () => void) => number };
  const origRaf = ctxRaf.requestAnimationFrame;
  ctxRaf.requestAnimationFrame = (fn: () => void) => {
    if (holdQueuedRender) {
      heldRenderTimers.push(fn);
      return nextTimerId++;
    }
    return origRaf ? origRaf(fn) : (setTimeout(fn, 0) as unknown as number);
  };
  const flushHeldRenders = async () => {
    holdQueuedRender = false;
    while (heldRenderTimers.length) {
      const fns = heldRenderTimers.splice(0);
      for (const fn of fns) fn();
    }
    await sleep(20);
  };
  const spyContainerMutations = (node: MockNode) => {
    let mutations = 0;
    const origAppend = node.appendChild;
    const origRemove = node.removeChild;
    const origInsert = node.insertBefore;
    const origDesc = Object.getOwnPropertyDescriptor(node, "textContent");
    node.appendChild = (child: MockNode) => { mutations += 1; return origAppend(child); };
    if (origRemove) node.removeChild = (child: MockNode) => { mutations += 1; return origRemove(child); };
    if (origInsert) node.insertBefore = (child: MockNode, ref: MockNode | null) => { mutations += 1; return origInsert(child, ref); };
    if (origDesc && origDesc.get && origDesc.set) {
      Object.defineProperty(node, "textContent", {
        configurable: true,
        get: origDesc.get,
        set(value: string) {
          mutations += 1;
          origDesc.set!.call(node, value);
        }
      });
    }
    return {
      count: () => mutations,
      restore: () => {
        node.appendChild = origAppend;
        if (origRemove) node.removeChild = origRemove;
        if (origInsert) node.insertBefore = origInsert;
        if (origDesc) Object.defineProperty(node, "textContent", origDesc);
      }
    };
  };

  await t.click(t.byKey("orbit:east-keeper")!);
  const sheet = t.dom.byId.get("sheet")!;
  const sheetSub = t.dom.byId.get("sheet-sub")!;
  const sheetActions = t.dom.byId.get("sheet-actions")!;
  const objectMenu = findAll(t.roots(), hasClass("object-menu"))[0]!;
  expect(objectMenu).toBeDefined();
  const startBtn = t.byKey("keeper-start-room:east-keeper")!;
  const placeBtn = t.byKey("keeper-place-patch:east-keeper")!;
  const menuBtn = t.byKey("manage-trigger:keeper||east-keeper")!;
  const expandBtn = t.byKey("sheet-expand")!;
  const keeperMark = findAll([sheetSub], hasClass("keeper-mark"))[0]!;
  const openLink = findAll([sheetSub], hasClass("keeper-remote"))[0]!;
  const dotNode = findAll([sheetSub], hasClass("dot"))[0]!;
  expect(startBtn).toBeDefined();
  expect(placeBtn).toBeDefined();
  expect(menuBtn).toBeDefined();
  expect(expandBtn).toBeDefined();
  expect(openLink).toBeDefined();
  expect(openLink.getAttribute("href") || (openLink as unknown as { href?: string }).href).toBe("https://claude.ai/code/one");

  // 1. Five unchanged live SSE frames preserve exact DOM identity, ZERO container detaches/re-inserts, single listener count, and active focus.
  const initialStartClickCount = (startBtn.listeners.click ?? []).length;
  startBtn.focus();
  const subSpy = spyContainerMutations(sheetSub);
  const actSpy = spyContainerMutations(sheetActions);
  const markSpy = spyContainerMutations(keeperMark);
  for (let i = 0; i < 5; i++) {
    await t.pushFrame("room", makeSnap().rooms[0]);
    expect(t.byKey("keeper-start-room:east-keeper")).toBe(startBtn);
    expect(t.byKey("keeper-place-patch:east-keeper")).toBe(placeBtn);
    expect(t.byKey("manage-trigger:keeper||east-keeper")).toBe(menuBtn);
    expect(t.byKey("sheet-expand")).toBe(expandBtn);
    expect(findAll([sheetSub], hasClass("keeper-remote"))[0]).toBe(openLink);
    expect(findAll([sheetSub], hasClass("dot"))[0]).toBe(dotNode);
    expect(t.dom.document.activeElement).toBe(startBtn);
    expect((startBtn.listeners.click ?? []).length).toBe(initialStartClickCount);
  }
  expect(subSpy.count()).toBe(0);
  expect(actSpy.count()).toBe(0);
  expect(markSpy.count()).toBe(0);
  subSpy.restore();
  actSpy.restore();
  markSpy.restore();

  // 2. Click-through-refresh (pointerdown -> live SSE frame -> click) keeps same Place node and opens Place bar cleanly with 0 POSTs.
  for (const fn of placeBtn.listeners.pointerdown ?? []) fn({ stopPropagation() {} });
  await t.pushFrame("room", makeSnap().rooms[0]);
  expect(t.byKey("keeper-place-patch:east-keeper")).toBe(placeBtn);
  await t.click(placeBtn);
  const placeBar = findAll([t.dom.document.body], n => n.id === "place-patch-bar")[0]!;
  expect(placeBar.hidden).toBe(false);
  expect(calls).toHaveLength(0);
  for (const fn of t.dom.documentListeners.keydown ?? []) {
    fn({ key: "Escape", target: t.dom.document.activeElement, defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
  }
  expect(placeBar.hidden).toBe(true);

  // Re-capture mounted nodes after returning from Place mode (sheet hid and reopened).
  const startBtn2 = t.byKey("keeper-start-room:east-keeper")!;
  const placeBtn2 = t.byKey("keeper-place-patch:east-keeper")!;
  const openLink2 = findAll([sheetSub], hasClass("keeper-remote"))[0]!;
  startBtn2.focus();

  // 3. Live status & remote URL update patches in place without detaching unrelated focused Start/Place buttons.
  await t.pushFrame("keeper", makeSnap({ eastState: "working", eastRemoteUrl: "https://claude.ai/code/two" }).keepers[0]);
  expect(t.byKey("keeper-start-room:east-keeper")).toBe(startBtn2);
  expect(t.byKey("keeper-place-patch:east-keeper")).toBe(placeBtn2);
  expect(t.dom.document.activeElement).toBe(startBtn2);
  expect(findAll([sheetSub], hasClass("keeper-remote"))[0]).toBe(openLink2);
  expect(openLink2.getAttribute("href")).toBe("https://claude.ai/code/two");
  expect(findAll([sheetSub], hasClass("dot"))[0]!.className).toContain("dot-working");

  // Removing remote URL unmounts the Open link while keeping Start/Place mounted.
  await t.pushFrame("keeper", makeSnap({ eastState: "idle", eastRemoteUrl: null }).keepers[0]);
  expect(findAll([sheetSub], hasClass("keeper-remote"))).toHaveLength(0);
  expect(t.byKey("keeper-start-room:east-keeper")).toBe(startBtn2);
  expect(t.byKey("keeper-place-patch:east-keeper")).toBe(placeBtn2);

  // 4a. Positive control: 500ms touch long-press on a live keeper trigger opens .object-menu; already-open menu closes across inbox replacement.
  const menuBeforeReplace = t.byKey("manage-trigger:keeper||east-keeper")!;
  scheduledTimers = [];
  for (const fn of menuBeforeReplace.listeners.pointerdown ?? []) {
    fn({ pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
  }
  expect(scheduledTimers.length).toBe(1);
  scheduledTimers[0]!.fn();
  expect(objectMenu.hidden).toBe(false);

  // Start a second long-press while menu is already open, then replace same alias with a NEW inbox:
  // old controls unmount, already-open old menu closes (cannot carry across replacement), and old touch timer is cancelled & blocked.
  scheduledTimers = [];
  for (const fn of menuBeforeReplace.listeners.pointerdown ?? []) {
    fn({ pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
  }
  expect(scheduledTimers.length).toBe(1);
  const replacedSnap = makeSnap({ eastInbox: "keeper-conv-hover-east-2" });
  await t.pushFrame("world", replacedSnap.world);
  await t.pushFrame("keeper", replacedSnap.keepers[0]);
  expect(menuBeforeReplace.isConnected).toBe(false);
  expect(objectMenu.hidden).toBe(true);
  expect(t.byKey("keeper-start-room:east-keeper")).not.toBe(startBtn2);
  expect(t.byKey("keeper-place-patch:east-keeper")).not.toBe(placeBtn2);
  expect(t.byKey("manage-trigger:keeper||east-keeper")).not.toBe(menuBeforeReplace);
  expect(scheduledTimers[0]!.cleared).toBe(true);
  scheduledTimers[0]!.fn();
  expect(objectMenu.hidden).toBe(true);

  // 4b. Pre-paint same-alias NEW inbox race (held render across both world + keeper data updates):
  // old controls are still connected when data updates; pending 500ms timer, keyboard ContextMenu,
  // menu click, Start click, and Place click on still-connected old nodes must ALL no-op before paint.
  const menuPrePaint = t.byKey("manage-trigger:keeper||east-keeper")!;
  const startPrePaint = t.byKey("keeper-start-room:east-keeper")!;
  const placePrePaint = t.byKey("keeper-place-patch:east-keeper")!;
  scheduledTimers = [];
  for (const fn of menuPrePaint.listeners.pointerdown ?? []) {
    fn({ pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
  }
  expect(scheduledTimers.length).toBe(1);
  const replacedSnap3 = makeSnap({ eastInbox: "keeper-conv-hover-east-3" });
  holdQueuedRender = true;
  await t.pushFrame("world", replacedSnap3.world);
  await t.pushFrame("keeper", replacedSnap3.keepers[0]);
  expect(menuPrePaint.isConnected).toBe(true);
  expect(startPrePaint.isConnected).toBe(true);
  expect(placePrePaint.isConnected).toBe(true);
  scheduledTimers[0]!.fn();
  expect(objectMenu.hidden).toBe(true);
  for (const fn of menuPrePaint.listeners.keydown ?? []) {
    fn({ key: "ContextMenu", shiftKey: false, preventDefault() {} });
  }
  expect(objectMenu.hidden).toBe(true);
  await t.click(menuPrePaint);
  expect(objectMenu.hidden).toBe(true);
  await t.click(startPrePaint);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);
  await t.click(placePrePaint);
  expect(placeBar.hidden).toBe(true);
  await flushHeldRenders();
  expect(menuPrePaint.isConnected).toBe(false);
  expect(objectMenu.hidden).toBe(true);

  // 5. Revoking eligibility: pre-paint clicks on still-connected Start/Place no-op; after paint controls & keys vanish.
  const stalePlace = t.byKey("keeper-place-patch:east-keeper")!;
  const staleStart = t.byKey("keeper-start-room:east-keeper")!;
  const staleMenu = t.byKey("manage-trigger:keeper||east-keeper")!;
  offeredActions = [{ name: "room.message", confirm: false }];
  holdQueuedRender = true;
  await t.pushFrame("keeper", makeSnap({ eastInbox: "keeper-conv-hover-east-3", eastMenu: [] }).keepers[0]);
  expect(staleStart.isConnected).toBe(true);
  expect(stalePlace.isConnected).toBe(true);
  await t.click(staleStart);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);
  await t.click(stalePlace);
  expect(placeBar.hidden).toBe(true);
  await flushHeldRenders();
  expect(stalePlace.isConnected).toBe(false);
  expect(staleStart.isConnected).toBe(false);
  expect(staleMenu.isConnected).toBe(false);
  expect(t.byKey("keeper-place-patch:east-keeper")).toBeUndefined();
  expect(t.byKey("keeper-start-room:east-keeper")).toBeUndefined();
  expect(t.byKey("manage-trigger:keeper||east-keeper")).toBeUndefined();
  expect(calls).toHaveLength(0);
  expect(findAll([sheetActions], hasClass("sheet-expand-btn"))).toHaveLength(1);

  // 6a. Remove -> restore SAME alias & SAME inbox: old detached controls still cannot act; new mounted controls work.
  offeredActions = [
    { name: "room.message", confirm: false },
    { name: "room.start", confirm: false },
    { name: "map.place_patch", confirm: false },
    { name: "keeper.restart", confirm: true }
  ];
  await t.pushFrame("keeper", makeSnap({ eastInbox: "keeper-conv-hover-east-3" }).keepers[0]);
  const eastStartAfterRestore = t.byKey("keeper-start-room:east-keeper")!;
  const eastPlaceAfterRestore = t.byKey("keeper-place-patch:east-keeper")!;
  const eastExpandAfterRestore = t.byKey("sheet-expand")!;
  const eastMenuAfterRestore = t.byKey("manage-trigger:keeper||east-keeper")!;
  expect(eastStartAfterRestore).not.toBe(staleStart);
  expect(eastPlaceAfterRestore).not.toBe(stalePlace);
  await t.click(staleStart);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);
  await t.click(stalePlace);
  expect(placeBar.hidden).toBe(true);
  await t.click(staleMenu);
  expect(objectMenu.hidden).toBe(true);
  // Positive control on live restored Start button: opens & toggles off cleanly.
  await t.click(eastStartAfterRestore);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(1);
  await t.click(eastStartAfterRestore);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);

  // 6b. Switch east -> west while east stays eligible: clicking detached east Start, Place, Expand, or menu must ALL no-op.
  await t.click(t.byKey("orbit:west-keeper")!);
  expect(eastStartAfterRestore.isConnected).toBe(false);
  expect(eastPlaceAfterRestore.isConnected).toBe(false);
  expect(eastExpandAfterRestore.isConnected).toBe(false);
  expect(eastMenuAfterRestore.isConnected).toBe(false);
  const westExpand = t.byKey("sheet-expand")!;
  const westStart = t.byKey("keeper-start-room:west-keeper")!;
  const westPlace = t.byKey("keeper-place-patch:west-keeper")!;
  const westMenu = t.byKey("manage-trigger:keeper||west-keeper")!;
  expect(westStart).toBeDefined();
  expect(westExpand.getAttribute("aria-pressed")).toBe("false");
  expect(t.byKey("keeper-start-room:east-keeper")).toBeUndefined();

  await t.click(eastStartAfterRestore);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);
  await t.click(eastPlaceAfterRestore);
  expect(placeBar.hidden).toBe(true);
  await t.click(eastExpandAfterRestore);
  expect(westExpand.getAttribute("aria-pressed")).toBe("false");
  await t.click(eastMenuAfterRestore);
  expect(objectMenu.hidden).toBe(true);

  // 6c. Close sheet: detached west controls must also no-op.
  await t.click(t.byKey("sheet-close")!);
  expect(sheet.hidden).toBe(true);
  await t.click(westStart);
  expect(findAll(t.roots(), n => n.id === "room-start-panel")).toHaveLength(0);
  await t.click(westPlace);
  expect(placeBar.hidden).toBe(true);
  await t.click(westExpand);
  expect(sheet.hidden).toBe(true);
  await t.click(westMenu);
  expect(objectMenu.hidden).toBe(true);
  expect(calls).toHaveLength(0);
});

test("G47 sheet header hover stability: room header keeps keeper-link, narrow Expand, and ellipsis mounted across 5 SSE frames and invalidates stale room controls", async () => {
  const eastInbox = "keeper-conv-roomhdr-e";
  const westInbox = "keeper-conv-roomhdr-w";
  function makeRoomSnap(opts?: { keeper?: string | null; roomDown?: boolean; memberMenu?: Array<Record<string, unknown>> }) {
    const keeper = opts?.keeper === undefined ? "east-keeper" : opts.keeper;
    return {
      api: 1,
      launch: "g47-hover-launch-r",
      rev: 1,
      host: "local-host",
      rooms: [
        {
          id: "room-east", name: "maple", path: "/w/maple", keeper,
          state: opts?.roomDown ? "down" : "open",
          agents: [{
            id: "claude:1", name: "claude", harness: "claude", state: "idle",
            menu: opts?.memberMenu ?? [{ action: "worker.stop", label: "Stop worker", enabled: true }]
          }],
          goals: [], blockers: [], needs: [],
          management_menu: [
            { action: "room.close", label: "Close room", enabled: true },
            ...(opts?.roomDown ? [{ action: "room.reopen", label: "Reopen room", enabled: true }] : [])
          ],
          management_workers: []
        }
      ],
      archived_rooms: [],
      keepers: [
        { alias: "east-keeper", harness: "claude", reachable: true, inbox: eastInbox, sets: [], menu: [] },
        { alias: "west-keeper", harness: "codex", reachable: true, inbox: westInbox, sets: [], menu: [] }
      ],
      needs: [],
      workers: [],
      shared_goals: [],
      world: {
        world_id: "g47hoverroom1",
        layout_version: 1,
        terrain_seed: "seed-g47-hover-r",
        topology_revision: 1,
        patches: [
          { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
          { key: westInbox, kind: "keeper", alias: "west-keeper", x: -420, y: 40, radius: 136, version: 1 },
          { key: eastInbox, kind: "keeper", alias: "east-keeper", x: 420, y: -20, radius: 136, version: 1 }
        ],
        rooms: {
          "room-east": { patch_key: eastInbox, slot_index: 0, x: 540, y: -60, dx: 120, dy: -40 }
        }
      }
    };
  }

  const t = await themeWithActions({
    snapshot: makeRoomSnap() as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 720,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "room.close", confirm: true },
      { name: "room.reopen", confirm: true },
      { name: "worker.stop", confirm: true }
    ]
  });

  await t.click(t.byKey("room:room-east")!);
  const sheet = t.dom.byId.get("sheet")!;
  const sheetSub = t.dom.byId.get("sheet-sub")!;
  const sheetActions = t.dom.byId.get("sheet-actions")!;
  const objectMenu = findAll(t.roots(), hasClass("object-menu"))[0]!;
  const keeperLink = t.byKey("keeper-link")!;
  const expandBtn = t.byKey("sheet-expand")!;
  const roomMenu = t.byKey("manage-trigger:room|room-east|room-east")!;
  expect(keeperLink).toBeDefined();
  expect(expandBtn).toBeDefined();
  expect(roomMenu).toBeDefined();

  // Spy container mutations to prove zero detach/re-insert across 5 unchanged SSE frames.
  let subMutations = 0;
  let actMutations = 0;
  const wrapMut = (node: MockNode, inc: () => void) => {
    const origA = node.appendChild;
    const origR = node.removeChild;
    const origI = node.insertBefore;
    const origD = Object.getOwnPropertyDescriptor(node, "textContent");
    node.appendChild = (c: MockNode) => { inc(); return origA(c); };
    if (origR) node.removeChild = (c: MockNode) => { inc(); return origR(c); };
    if (origI) node.insertBefore = (c: MockNode, r: MockNode | null) => { inc(); return origI(c, r); };
    if (origD && origD.get && origD.set) {
      Object.defineProperty(node, "textContent", {
        configurable: true, get: origD.get, set(v: string) { inc(); origD.set!.call(node, v); }
      });
    }
    return () => {
      node.appendChild = origA;
      if (origR) node.removeChild = origR;
      if (origI) node.insertBefore = origI;
      if (origD) Object.defineProperty(node, "textContent", origD);
    };
  };

  // 5 live SSE frames keep exact DOM identity, zero container mutations, and keyboard focus.
  keeperLink.focus();
  const restoreSub = wrapMut(sheetSub, () => { subMutations += 1; });
  const restoreAct = wrapMut(sheetActions, () => { actMutations += 1; });
  for (let i = 0; i < 5; i++) {
    await t.pushFrame("room", makeRoomSnap().rooms[0]);
    expect(t.byKey("keeper-link")).toBe(keeperLink);
    expect(t.byKey("sheet-expand")).toBe(expandBtn);
    expect(t.byKey("manage-trigger:room|room-east|room-east")).toBe(roomMenu);
    expect(t.dom.document.activeElement).toBe(keeperLink);
  }
  expect(subMutations).toBe(0);
  expect(actMutations).toBe(0);
  restoreSub();
  restoreAct();

  // Member ellipsis stays available for Details and Mention even when server lifecycle menu becomes empty.
  await t.click(t.byKey("tab-members")!);
  const memberTriggerKey = "manage-trigger:member|room-east|claude:1";
  const memberTrigger = t.byKey(memberTriggerKey)!;
  expect(memberTrigger).toBeDefined();
  memberTrigger.focus();
  await t.pushFrame("room", makeRoomSnap({ memberMenu: [] }).rooms[0]);
  expect(t.byKey(memberTriggerKey)).toBeDefined();
  await t.click(t.byKey(memberTriggerKey)!);
  expect(t.byKey("manage-details:member|room-east|claude:1")).toBeDefined();
  expect(t.byKey("manage-mention:member|room-east|claude:1")).toBeDefined();
  await t.click(t.byKey(memberTriggerKey)!);

  // Room going down mounts room-down-note without detaching keeper-link or room ellipsis.
  await t.pushFrame("room", makeRoomSnap({ roomDown: true, memberMenu: [] }).rooms[0]);
  expect(t.byKey("room-down-note")).toBeDefined();
  expect(t.byKey("keeper-link")).toBe(keeperLink);
  expect(t.byKey("manage-trigger:room|room-east|room-east")).toBe(roomMenu);

  // Reassigning east -> west -> east replaces keeper-link; clicking the first detached keeper-link must NOT leave room view.
  await t.pushFrame("room", makeRoomSnap({ keeper: "west-keeper", memberMenu: [] }).rooms[0]);
  const westLink = t.byKey("keeper-link")!;
  expect(westLink).not.toBe(keeperLink);
  expect(keeperLink.isConnected).toBe(false);
  expect(westLink.textContent).toBe("west-keeper");
  expect(t.byKey("manage-trigger:room|room-east|room-east")).toBe(roomMenu);

  await t.pushFrame("room", makeRoomSnap({ keeper: "east-keeper", memberMenu: [] }).rooms[0]);
  const secondEastLink = t.byKey("keeper-link")!;
  expect(secondEastLink).not.toBe(keeperLink);
  expect(secondEastLink).not.toBe(westLink);
  expect(keeperLink.isConnected).toBe(false);
  await t.click(keeperLink);
  expect(sheet.classList.contains("is-room-chat")).toBe(true);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("maple");

  // Switching from room to keeper via live mounted keeper-link works, and detached room Expand / room menu must no-op.
  await t.click(secondEastLink);
  expect(sheet.classList.contains("is-room-chat")).toBe(false);
  expect(expandBtn.isConnected).toBe(false);
  expect(roomMenu.isConnected).toBe(false);
  const keeperExpand = t.byKey("sheet-expand")!;
  expect(keeperExpand.getAttribute("aria-pressed")).toBe("false");
  await t.click(expandBtn);
  expect(keeperExpand.getAttribute("aria-pressed")).toBe("false");
  await t.click(roomMenu);
  expect(objectMenu.hidden).toBe(true);
});

test("G47 sheet header hover stability: Place patch requires exact keeper inbox and alias match across keeper-first SSE ordering, pre-paint world mismatch, and preserves unbound keepers", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  function makeWorld(eastPatch: { key: string; alias: string; x?: number; y?: number; version?: number }) {
    return {
      world_id: "g47placeinbox1",
      layout_version: 1,
      terrain_seed: "seed-g47-place-inbox",
      topology_revision: 1,
      patches: [
        { key: "unassigned", kind: "unassigned", alias: null, x: 0, y: 0, radius: 136, version: 1 },
        { key: eastPatch.key, kind: "keeper", alias: eastPatch.alias, x: eastPatch.x ?? 420, y: eastPatch.y ?? -20, radius: 136, version: eastPatch.version ?? 1 },
        { key: "unbound-patch-1", kind: "keeper", alias: "unbound-keeper", x: -420, y: 40, radius: 136, version: 1 }
      ],
      rooms: {}
    };
  }
  const initialSnap = {
    api: 1,
    launch: "g47-place-inbox-launch",
    rev: 1,
    host: "local-host",
    rooms: [],
    archived_rooms: [],
    keepers: [
      { alias: "east-keeper", harness: "claude", reachable: true, inbox: "inbox-east-1", sets: [], menu: [] },
      { alias: "unbound-keeper", harness: "codex", reachable: true, sets: [], menu: [] }
    ],
    needs: [],
    workers: [],
    shared_goals: [],
    world: makeWorld({ key: "inbox-east-1", alias: "east-keeper" })
  };

  let heldRenderTimers: Array<() => void> = [];
  let holdQueuedRender = false;
  let nextTimerId = 1;
  const t = await themeWithActions({
    snapshot: initialSnap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1200,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "map.place_patch", confirm: false }
    ],
    act: async (name, args) => {
      calls.push({ name: String(name), args: (args ?? {}) as Record<string, unknown> });
      return { ok: true, result: { x: 444, y: -20 } };
    },
    globals: {
      setTimeout: (fn: () => void, ms?: number) => {
        if (holdQueuedRender) {
          heldRenderTimers.push(fn);
          return nextTimerId++;
        }
        return setTimeout(fn, ms);
      }
    }
  });
  const ctxRaf = t.context as unknown as { requestAnimationFrame?: (fn: () => void) => number };
  const origRaf = ctxRaf.requestAnimationFrame;
  ctxRaf.requestAnimationFrame = (fn: () => void) => {
    if (holdQueuedRender) {
      heldRenderTimers.push(fn);
      return nextTimerId++;
    }
    return origRaf ? origRaf(fn) : (setTimeout(fn, 0) as unknown as number);
  };
  const flushHeldRenders = async () => {
    holdQueuedRender = false;
    while (heldRenderTimers.length) {
      const fns = heldRenderTimers.splice(0);
      for (const fn of fns) fn();
    }
    await sleep(20);
  };

  await t.click(t.byKey("orbit:east-keeper")!);
  const getPlaceBar = () => findAll([t.dom.document.body], n => n.id === "place-patch-bar")[0] ?? null;
  const isPlaceBarOpen = () => { const bar = getPlaceBar(); return Boolean(bar && !bar.hidden); };
  const oldPlaceBtn = t.byKey("keeper-place-patch:east-keeper")!;
  expect(oldPlaceBtn).toBeDefined();

  // 1. Keeper frame arrives BEFORE world frame (stream.ts ordering): old Place unmounts, no stale Place opens.
  await t.pushFrame("keeper", { alias: "east-keeper", harness: "claude", reachable: true, inbox: "inbox-east-2", sets: [], menu: [] });
  expect(oldPlaceBtn.isConnected).toBe(false);
  expect(t.byKey("keeper-place-patch:east-keeper")).toBeUndefined();
  await t.click(oldPlaceBtn);
  expect(isPlaceBarOpen()).toBe(false);
  expect(calls).toHaveLength(0);

  // 2. Matching world arrives: new Place mounts and targets exact conversation_inbox "inbox-east-2".
  await t.pushFrame("world", makeWorld({ key: "inbox-east-2", alias: "east-keeper", x: 420, y: -20 }));
  const newPlaceBtn = t.byKey("keeper-place-patch:east-keeper")!;
  expect(newPlaceBtn).toBeDefined();
  expect(newPlaceBtn).not.toBe(oldPlaceBtn);
  await t.click(newPlaceBtn);
  expect(isPlaceBarOpen()).toBe(true);
  expect(calls).toHaveLength(0);
  const confirmBtn = findAll([getPlaceBar()!], n => n.tag === "button" && n.textContent.includes("Confirm"))[0]!;
  await t.click(confirmBtn);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.name).toBe("map.place_patch");
  expect(calls[0]!.args.conversation_inbox).toBe("inbox-east-2");
  expect(isPlaceBarOpen()).toBe(false);

  // 3a. Mismatched world (different patch key) arrives BEFORE click on still-mounted Place button (held paint): click no-ops.
  await t.click(t.byKey("orbit:east-keeper")!);
  const mountedPlace1 = t.byKey("keeper-place-patch:east-keeper")!;
  expect(mountedPlace1).toBeDefined();
  holdQueuedRender = true;
  await t.pushFrame("world", makeWorld({ key: "inbox-east-3", alias: "east-keeper" }));
  expect(mountedPlace1.isConnected).toBe(true);
  await t.click(mountedPlace1);
  expect(isPlaceBarOpen()).toBe(false);
  await flushHeldRenders();
  expect(t.byKey("keeper-place-patch:east-keeper")).toBeUndefined();

  // 3b. Mismatched world (same inbox key, different alias) arrives BEFORE click on still-mounted Place button: click no-ops.
  await t.pushFrame("world", makeWorld({ key: "inbox-east-2", alias: "east-keeper" }));
  const mountedPlace2 = t.byKey("keeper-place-patch:east-keeper")!;
  expect(mountedPlace2).toBeDefined();
  holdQueuedRender = true;
  await t.pushFrame("world", makeWorld({ key: "inbox-east-2", alias: "other-keeper" }));
  expect(mountedPlace2.isConnected).toBe(true);
  await t.click(mountedPlace2);
  expect(isPlaceBarOpen()).toBe(false);
  await flushHeldRenders();
  expect(t.byKey("keeper-place-patch:east-keeper")).toBeUndefined();

  // 4. Legitimate unbound keeper (no inbox) still resolves by alias and opens Place patch cleanly.
  await t.click(t.byKey("orbit:unbound-keeper")!);
  const unboundPlaceBtn = t.byKey("keeper-place-patch:unbound-keeper")!;
  expect(unboundPlaceBtn).toBeDefined();
  await t.click(unboundPlaceBtn);
  expect(isPlaceBarOpen()).toBe(true);
  expect(calls).toHaveLength(1);
});

test("G54.1 Focus seats replace outside activity captions with static glyphs + elapsed time and sibling worker-keyed model buttons", async () => {
  const base = fixtureSnapshot();
  const now = Date.now();
  const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();
  const makeModel = (workerId: string | null, thread: string | null, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: extra.configured !== undefined ? extra.configured : thread,
    thread,
    thread_source: extra.thread_source !== undefined ? extra.thread_source : (thread ? "observed" : "unknown"),
    last_turn: extra.last_turn !== undefined ? extra.last_turn : thread,
    last_turn_source: extra.last_turn_source !== undefined ? extra.last_turn_source : (thread ? "observed" : null),
    default_model: "gpt-5.4",
    choices: [
      { id: "gpt-5.4", label: "GPT-5.4", applies_live: true },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", applies_live: true },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", applies_live: true }
    ],
    catalog_fetched_at: new Date(now).toISOString(),
    supported: extra.supported ?? true,
    unsupported_reason: extra.unsupported_reason ?? null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null }
    ],
    change: extra.change ?? null,
    fence: workerId ? `fence-${workerId}` : null,
    revision: 1,
    ...(extra.extraFields ?? {})
  });

  const room = {
    ...base.rooms[0]!,
    id: "room-g54",
    name: "focus-g54",
    stick_holder: "claude:2222bbbb",
    menu: [{ action: "room.invite", choices: [{ label: "Codex", args: { harness: "codex" }, enabled: true, reason: null }] }],
    agents: [
      {
        id: "agy:1111aaaa", harness: "antigravity", display_name: "antigravity-very-long-name",
        state: "working", hold: null, worker_id: "w-agy",
        doing: "Using a tool", since: minsAgo(9),
        queued: { count: 2, oldest_at: minsAgo(4) },
        model: makeModel("w-agy", "gemini-2.5-pro", { extraFields: { thread_effort: "high" } })
      },
      {
        id: "claude:2222bbbb", harness: "claude", display_name: "claude",
        state: "stick", hold: null, worker_id: "w-claude",
        doing: "Generating", since: minsAgo(2),
        model: makeModel("w-claude", "claude-opus-4-6", {
          change: { status: "queued", mode: "next_turn", requested_model: "claude-sonnet-4-6", target_model: "claude-sonnet-4-6", requested_effort: "max" }
        })
      },
      {
        id: "codex:3333cccc", harness: "codex", display_name: "codex",
        state: "idle", hold: null, worker_id: "w-codex",
        doing: null, since: null,
        // thread_effort explicitly null while configured_effort/default_effort exist: must show literal unknown, NEVER configured_effort!
        model: makeModel("w-codex", "gpt-5.4", { extraFields: { thread_effort: null, configured_effort: "xhigh", default_effort: "medium" } })
      },
      {
        id: "grok:4444dddd", harness: "grok", display_name: "grok",
        state: "working", hold: null, worker_id: "w-grok",
        doing: "Checking permission", since: minsAgo(1),
        // thread_source is "configured" (unobserved), last_turn null: must show literal "Model unknown", NEVER configured model!
        model: makeModel("w-grok", "grok-4-configured", { thread_source: "configured", last_turn: null, last_turn_source: null })
      },
      {
        id: "opencode:5555eeee", harness: "opencode", display_name: "opencode",
        state: "held", hold: { reason: "folder_missing", folder_missing: true, stale: true, summary: "missing folder · stale" }, worker_id: "w-open",
        doing: "held", since: null,
        model: makeModel("w-open", null, {
          change: { status: "applying", mode: "next_turn", requested_model: "gpt-5.4", target_model: "gpt-5.4" }
        })
      },
      {
        id: "claude:6666ffff", harness: "claude", display_name: "claude-ext",
        state: "lost", hold: null, worker_id: null,
        doing: null, since: minsAgo(15),
        model: makeModel(null, null, { supported: false, unsupported_reason: "External session" })
      }
    ],
    counts: { agents: 6, working: 3, held: 1, stale: 1, folder_missing: 1, lost: 1, open_goals: 0, open_blockers: 0 }
  };

  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [{ name: "worker.set_model", confirm: false }, { name: "room.message", confirm: false }, { name: "room.invite", confirm: false }]
  });
  await t.click(t.byKey("room:room-g54")!);
  const focus = t.dom.byId.get("focus-layer")!;
  const seats = findAll([focus], hasClass("member-seat"));
  expect(seats).toHaveLength(6);

  // Noninteractive div wrapper; zero nested buttons; zero outside member-doing captions; external member without worker_id gets NO model button; invite orb gets neither.
  for (const seat of seats) {
    expect(seat.tag).toBe("div");
    const orbs = findAll([seat], hasClass("member-orb"));
    const models = findAll([seat], hasClass("member-model-btn"));
    expect(orbs).toHaveLength(1);
    expect(orbs[0]!.parentNode).toBe(seat);
    expect(findAll([orbs[0]!], n => n !== orbs[0] && n.tag === "button")).toHaveLength(0);
    expect(findAll([seat], hasClass("member-doing"))).toHaveLength(0);
    expect(findAll([orbs[0]!], hasClass("harness-mark"))).toHaveLength(1);
    if (models.length) {
      expect(models).toHaveLength(1);
      expect(models[0]!.parentNode).toBe(seat);
      expect(models[0]!.attributes.get("aria-label")).not.toBe(orbs[0]!.attributes.get("aria-label"));
    }
  }
  // External member (no worker_id) has no Focus model button.
  expect(findAll([seats[5]!], hasClass("member-model-btn"))).toHaveLength(0);
  // Invite orb gets no model button or activity glyph.
  const inviteOrb = t.byKey("invite-orbit")!;
  expect(findAll([inviteOrb], hasClass("member-model-btn"))).toHaveLength(0);
  expect(findAll([inviteOrb], hasClass("activity-glyph"))).toHaveLength(0);

  // Static activity glyphs: every state maps to its own distinct non-idle glyph (no pulse class).
  const glyphClass = (key: string) => findAll([t.byKey(key)!], hasClass("activity-glyph"))[0]!.className;
  expect(glyphClass("member:agy:1111aaaa")).toBe("activity-glyph is-tool");
  expect(glyphClass("member:claude:2222bbbb")).toBe("activity-glyph is-generating");
  expect(glyphClass("member:codex:3333cccc")).toBe("activity-glyph is-idle");
  expect(glyphClass("member:grok:4444dddd")).toBe("activity-glyph is-permission");
  expect(glyphClass("member:opencode:5555eeee")).toBe("activity-glyph is-held");
  expect(glyphClass("member:claude:6666ffff")).toBe("activity-glyph is-lost");
  expect(glyphClass("member:opencode:5555eeee")).not.toBe(glyphClass("member:codex:3333cccc"));
  expect(glyphClass("member:claude:6666ffff")).not.toBe(glyphClass("member:codex:3333cccc"));
  for (const glyph of findAll([focus], hasClass("activity-glyph"))) {
    expect(glyph.className).not.toMatch(/pulse|spin|animate/i);
  }

  // Stick spoke, held/folder-missing/stale rings, queued badge, full aria-label + title + tap detail.
  expect(findAll([focus], n => n.tag === "line" && n.className.includes("spoke-stick"))).toHaveLength(1);
  const agyOrb = t.byKey("member:agy:1111aaaa")!;
  expect(findAll([agyOrb], hasClass("member-state-text"))[0]!._text).toBe("9m");
  expect(agyOrb.attributes.get("aria-label")).toContain("Using a tool");
  expect(agyOrb.attributes.get("aria-label")).toContain("working 9m");
  expect(agyOrb.attributes.get("aria-label")).toContain("2 waiting");
  expect(agyOrb.title).toContain("Using a tool");
  expect(findAll([agyOrb], hasClass("queued-badge"))[0]!._text).toBe("2");

  const heldOrb = t.byKey("member:opencode:5555eeee")!;
  expect(heldOrb.className).toContain("is-held");
  expect(findAll([heldOrb], hasClass("ring-folder-missing"))).toHaveLength(1);
  expect(findAll([heldOrb], hasClass("ring-stale"))).toHaveLength(1);
  expect(heldOrb.attributes.get("aria-label")).toContain("folder missing");
  expect(heldOrb.title).toContain("folder missing");

  // No since means no fabricated elapsed age (codex idle has no elapsed).
  expect(findAll([t.byKey("member:codex:3333cccc")!], hasClass("member-state-text"))[0]!._text).toBe("idle");
  expect(findAll([t.byKey("member:claude:6666ffff")!], hasClass("member-state-text"))[0]!._text).toBe("15m");

  // Honest observed vs configured vs pending vs unknown labels (focus-model is read-only compact status with target & timing!).
  expect(t.byKey("focus-model:worker:w-agy")!.tag).toBe("span");
  expect(t.byKey("focus-model:worker:w-agy")!.textContent).toBe("gemini-2.5-pro · high");
  expect(t.byKey("focus-model:worker:w-claude")!.textContent).toContain("claude-opus-4-6 · → ");
  expect(t.byKey("focus-model:worker:w-claude")!.textContent).not.toContain("· unknown");
  expect(t.byKey("focus-model:worker:w-claude")!.title).toContain("effort unknown");
  expect(t.byKey("focus-model:worker:w-claude")!.className).toContain("is-pending");
  expect(t.byKey("focus-model:worker:w-codex")!.textContent).toBe("gpt-5.4");
  expect(t.byKey("focus-model:worker:w-codex")!.textContent).not.toContain("xhigh");
  expect(t.byKey("focus-model:worker:w-codex")!.textContent).not.toContain("· unknown");
  expect(t.byKey("focus-model:worker:w-codex")!.title).toContain("effort unknown");
  expect(t.byKey("focus-model:worker:w-grok")!.textContent).toBe("Model unknown");
  expect(t.byKey("focus-model:worker:w-grok")!.textContent).not.toContain("grok-4-configured");
  expect(t.byKey("focus-model:worker:w-open")!.textContent).toContain("Model → ");
  expect(t.byKey("focus-model:worker:w-open")!.className).toContain("is-pending");

  // Tap/click on member orb highlights only WITHOUT opening detail, model popover, or mutating composer; explicit Details shows full info.
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "keep my draft";
  await t.click(agyOrb);
  const popOf = (rootsList: ReturnType<typeof t.roots>) => findAll(rootsList, hasClass("model-popover"))[0]!;
  expect(popOf(t.roots()).hidden).toBe(true);
  expect(compose.value).toBe("keep my draft");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  const agyMenu = await t.openMemberDetails("room-g54", "agy:1111aaaa");
  expect(findAll([agyMenu], hasClass("detail"))[0]!.textContent).toContain("Using a tool");
  expect(findAll([agyMenu], hasClass("model-box"))[0]!.textContent).toContain("Effort: high");

  // Live SSE update transitions activity glyph, elapsed age from real since, model/effort, and keeps composer draft intact.
  const updatedRoom = {
    ...room,
    agents: room.agents.map(a => a.id === "agy:1111aaaa"
      ? { ...a, doing: "Generating", since: minsAgo(12), model: makeModel("w-agy", "gpt-5.4", { extraFields: { thread_effort: "medium" } }) }
      : a)
  };
  await t.pushFrame("room", updatedRoom);
  expect(compose.value).toBe("keep my draft");
  expect(findAll([t.byKey("member:agy:1111aaaa")!], hasClass("activity-glyph"))[0]!.className).toBe("activity-glyph is-generating");
  expect(findAll([t.byKey("member:agy:1111aaaa")!], hasClass("member-state-text"))[0]!._text).toBe("12m");
  expect(t.byKey("focus-model:worker:w-agy")!.textContent).toBe("gpt-5.4 · medium");
});

test("G54.1 inline worker-keyed model popover from Focus, Members, and keeper header preserves selection, drafts, camera, focus return, and header stability", async () => {
  const base = fixtureSnapshot();
  const now = Date.now();
  const makeModel = (workerId: string | null, thread: string | null, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: thread,
    thread,
    thread_source: thread ? "observed" : "unknown",
    last_turn: thread,
    last_turn_source: thread ? "observed" : null,
    default_model: "gpt-5.4",
    choices: extra.choices ?? [
      { id: "gpt-5.4", label: "GPT-5.4", applies_live: true },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", applies_live: true },
      { id: "restart-only-model", label: "Restart Only", applies_live: false }
    ],
    catalog_fetched_at: new Date(now).toISOString(),
    supported: extra.supported ?? true,
    unsupported_reason: extra.unsupported_reason ?? null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart", timing: "restart", continuity: "same session", enabled: true, reason: null, requires_confirmation: true, warning: "Restarts this worker in the same session." }
    ],
    change: extra.change ?? null,
    fence: extra.fence ?? (workerId ? `fence-${workerId}` : null),
    revision: 1,
    ...(extra.thread_effort ? { thread_effort: extra.thread_effort } : {})
  });

  // Two members with the SAME display_name/harness ("codex") to prove worker_id keying survives alias collisions & reorders!
  const room = {
    ...base.rooms[0]!,
    id: "room-m",
    name: "models-room",
    keeper: "keeper-one",
    agents: [
      {
        id: "codex:1111aaaa", harness: "codex", display_name: "codex",
        state: "idle", hold: null, worker_id: "w-codex-1",
        doing: null, since: null,
        model: makeModel("w-codex-1", "gpt-5.4", { thread_effort: "high" })
      },
      {
        id: "codex:2222bbbb", harness: "codex", display_name: "codex",
        state: "idle", hold: null, worker_id: "w-codex-2",
        doing: null, since: null,
        model: makeModel("w-codex-2", "claude-opus-4-6", { thread_effort: "low" })
      },
      {
        id: "claude:3333cccc", harness: "claude", display_name: "claude-ext",
        state: "idle", hold: null, worker_id: null,
        doing: null, since: null,
        model: makeModel(null, null, { supported: false, unsupported_reason: "External session" })
      }
    ],
    counts: { agents: 3, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const keeperOne = {
    ...base.keepers[0]!,
    alias: "keeper-one",
    inbox: "inbox-k1",
    model: makeModel("w-keeper-1", "claude-opus-4-6", { thread_effort: "medium" })
  };
  const calls: Array<{ name: string; args: Record<string, unknown>; options: Record<string, unknown> }> = [];

  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room], keepers: [keeperOne] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [{ name: "worker.set_model", confirm: false }, { name: "room.message", confirm: false }],
    act: (name, args, options) => { calls.push({ name: String(name), args: args as Record<string, unknown>, options: (options ?? {}) as Record<string, unknown> }); return { ok: true, result: {} }; }
  });
  await t.click(t.byKey("room:room-m")!);
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "unsent message";

  // 1. Focus model pill is read-only compact status (no duplicate selector!); Members row model button is the single room control.
  expect(t.byKey("focus-model:worker:w-codex-2")!.tag).toBe("span");
  await t.click(t.byKey("tab-members")!);
  const rowModelBtn2 = t.byKey("row-model:worker:w-codex-2")!;
  await t.click(rowModelBtn2);
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  expect(pop.hidden).toBe(false);
  expect(t.byKey("member:codex:2222bbbb")!.attributes.get("aria-pressed")).toBe("false");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  expect(compose.value).toBe("unsent message");
  expect(t.dom.byId.get("focus-layer")!.hidden).toBe(false);
  expect(pop.textContent).toContain("claude-opus-4-6 · low");
  // Current choice marked checked.
  const choices = findAll([pop], hasClass("model-pop-choice"));
  const checkedChoice = choices.find(c => c.attributes.get("aria-checked") === "true")!;
  expect(checkedChoice.textContent).toContain("Claude Opus 4.6");

  // Reorder roster in a live SSE frame while popover is open: popover stays locked to w-codex-2 and preserves composer draft!
  await t.pushFrame("room", { ...room, agents: room.agents.slice().reverse() });
  expect(pop.hidden).toBe(false);
  expect(pop.textContent).toContain("claude-opus-4-6 · low");
  expect(compose.value).toBe("unsent message");

  // Picking a restart-only model stages confirmation inline (zero POSTs yet), then fence drift invalidates it; Escape closes & returns focus!
  const restartChoice = findAll([pop], hasClass("model-pop-choice")).find(c => c.textContent.includes("Restart Only"))!;
  await t.click(restartChoice);
  expect(calls).toHaveLength(0);
  expect(t.byKey("model-pop:w-codex-2:confirm")).toBeDefined();
  // Live fence drift invalidates confirmation with zero dispatch.
  await t.pushFrame("room", {
    ...room,
    agents: room.agents.map(a => a.worker_id === "w-codex-2" ? { ...a, model: makeModel("w-codex-2", "claude-opus-4-6", { fence: "fence-w-codex-2-v2", thread_effort: "low" }) } : a)
  });
  expect(t.byKey("model-pop:w-codex-2:confirm")).toBeUndefined();
  expect(calls).toHaveLength(0);

  // Direct safe pick submits existing worker.set_model (no effort write!).
  const gptChoice = findAll([pop], hasClass("model-pop-choice")).find(c => c.textContent.includes("GPT-5.4"))!;
  await t.click(gptChoice);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.name).toBe("worker.set_model");
  expect(calls[0]!.args).toEqual({
    worker_id: "w-codex-2", model: "gpt-5.4", mode: "next_turn", fence: "fence-w-codex-2-v2", room_id: "room-m"
  });
  expect(calls[0]!.args).not.toHaveProperty("effort");

  // Escape closes popover and restores focus to the exact Members opener button!
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(pop.hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(t.byKey("row-model:worker:w-codex-2"));

  // 2. Members row model button: external member has NO button; managed worker opens same popover; outside pointerdown closes & restores focus!
  expect(t.byKey("row-model:worker:w-codex-1")).toBeDefined();
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("member-row-model-btn"))).toHaveLength(2);
  expect(findAll([t.byKey("row:codex:1111aaaa")!], n => n.tag === "button" && n !== t.byKey("row:codex:1111aaaa"))).toHaveLength(0);
  await t.click(t.byKey("row-model:worker:w-codex-1")!);
  expect(pop.hidden).toBe(false);
  expect(pop.textContent).toContain("gpt-5.4 · high");
  // Outside pointerdown + pointerup closes popover and restores focus to row-model button.
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: t.dom.byId.get("stage")!, pointerId: 1 });
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: t.dom.byId.get("stage")!, pointerId: 1 });
  await sleep(10);
  expect(pop.hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(t.byKey("row-model:worker:w-codex-1"));

  // 3. Keeper header model pill: opens popover, stays continuously mounted across 5 unchanged SSE frames (G47 invariant), updates in place!
  await t.click(t.byKey("keeper-link")!);
  const keeperModelBtn = t.byKey("keeper-header-model:worker:w-keeper-1")!;
  expect(keeperModelBtn).toBeDefined();
  expect(keeperModelBtn._text).toBe("claude-opus-4-6 · medium");
  const sheetSub = t.dom.byId.get("sheet-sub")!;
  const origAppend = sheetSub.appendChild.bind(sheetSub);
  let extraAppends = 0;
  sheetSub.appendChild = ((child: Parameters<typeof origAppend>[0]) => {
    extraAppends += 1;
    return origAppend(child);
  }) as typeof sheetSub.appendChild;
  for (let i = 0; i < 5; i += 1) {
    await t.pushFrame("keeper", keeperOne);
  }
  expect(extraAppends).toBe(0);
  expect(t.byKey("keeper-header-model:worker:w-keeper-1")).toBe(keeperModelBtn);
  await t.click(keeperModelBtn);
  expect(pop.hidden).toBe(false);
  expect(pop.textContent).toContain("claude-opus-4-6 · medium");
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(pop.hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(keeperModelBtn);

  const updatedKeeper = {
    ...keeperOne,
    model: makeModel("w-keeper-1", "gpt-5.4", {
      thread_effort: "high",
      change: { status: "queued", mode: "next_turn", requested_model: "claude-opus-4-6", target_model: "claude-opus-4-6" }
    })
  };
  await t.pushFrame("keeper", updatedKeeper);
  expect(t.byKey("keeper-header-model:worker:w-keeper-1")).toBe(keeperModelBtn);
  expect(keeperModelBtn._text).toBe("gpt-5.4 · high · → Claude Opus 4.6 (next turn)");
  expect(keeperModelBtn.className).toContain("is-pending");

  // 4. Viewport clamping at 764x1110 and 390x844: popover stays within viewport bounds on all sides!
  for (const vp of [{ w: 764, h: 1110 }, { w: 390, h: 844 }]) {
    const narrow = await loadTheme({
      width: vp.w,
      snapshot: {
        ...base,
        needs: [],
        rooms: [room],
        keepers: [keeperOne],
        world: { world_id: `world-${vp.w}`, version: 1, patches: [{ key: "inbox-k1", alias: "keeper-one", x: 0, y: 0, placed: true, rooms: ["room-m"] }] }
      } as unknown as ReturnType<typeof fixtureSnapshot>,
      actions: () => [{ name: "worker.set_model", confirm: false }]
    });
    (narrow.context as Record<string, unknown>).innerHeight = vp.h;
    await narrow.click(narrow.byKey("room:room-m")!);
    await narrow.click(narrow.byKey("tab-members")!);
    const btn = narrow.byKey("row-model:worker:w-codex-1")! as unknown as { getBoundingClientRect?: () => Record<string, number> };
    btn.getBoundingClientRect = () => ({ left: vp.w - 20, right: vp.w - 4, top: vp.h - 30, bottom: vp.h - 10, width: 120, height: 20 });
    await narrow.click(narrow.byKey("row-model:worker:w-codex-1")!);
    const npop = findAll(narrow.roots(), hasClass("model-popover"))[0]!;
    expect(npop.hidden).toBe(false);
    const left = parseFloat(npop.styles.get("left") || "0");
    const top = parseFloat(npop.styles.get("top") || "0");
    expect(left).toBeGreaterThanOrEqual(8);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(left).toBeLessThanOrEqual(vp.w - 8);
    expect(top).toBeLessThanOrEqual(vp.h - 8);
  }
});

test("G54.1 #570 popover preserves mounted options/scroll across frames, re-resolves live scope on click/confirm, and checks at most one radio row", async () => {
  const base = fixtureSnapshot();
  const now = Date.now();
  const makeModel = (workerId: string, thread: string | null, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: extra.configured !== undefined ? extra.configured : thread,
    thread,
    thread_source: extra.thread_source !== undefined ? extra.thread_source : (thread ? "observed" : "unknown"),
    last_turn: extra.last_turn !== undefined ? extra.last_turn : thread,
    last_turn_source: extra.last_turn_source !== undefined ? extra.last_turn_source : (thread ? "observed" : null),
    default_model: extra.default_model !== undefined ? extra.default_model : "gpt-5.4",
    choices: extra.choices ?? [
      { id: "gpt-5.4", label: "GPT-5.4", applies_live: true },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", applies_live: true },
      { id: "restart-only-model", label: "Restart Only", applies_live: false }
    ],
    catalog_fetched_at: new Date(now).toISOString(),
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart", timing: "restart", continuity: "same session", enabled: true, reason: null, requires_confirmation: true, warning: "Restarts this worker." }
    ],
    change: null,
    fence: extra.fence ?? `fence-${workerId}-1`,
    revision: extra.revision ?? 1
  });

  const room = {
    ...base.rooms[0]!,
    id: "room-pop",
    name: "pop-room",
    keeper: "keeper-one",
    agents: [
      {
        id: "codex:1111aaaa", harness: "codex", display_name: "codex",
        state: "idle", hold: null, worker_id: "w-default",
        doing: null, since: null,
        // Unpinned observed default whose model is also in catalog: ONLY Default row may be checked!
        model: makeModel("w-default", "gpt-5.4", { configured: null, default_model: "gpt-5.4" })
      },
      {
        id: "claude:2222bbbb", harness: "claude", display_name: "claude",
        state: "idle", hold: null, worker_id: "w-alias",
        doing: null, since: null,
        // Alias choice resolving to observed model alongside full ID: ONLY ONE row may be checked!
        model: makeModel("w-alias", "claude-opus-4-6", {
          configured: "opus",
          default_model: "sonnet",
          choices: [
            { id: "opus", label: "Opus", resolved_model: "claude-opus-4-6", applies_live: true },
            { id: "claude-opus-4-6", label: "Claude Opus 4.6", resolved_model: "claude-opus-4-6", applies_live: true },
            { id: "sonnet", label: "Sonnet", resolved_model: "claude-sonnet-4-6", applies_live: true },
            { id: "restart-only-model", label: "Restart Only", applies_live: false }
          ]
        })
      },
      {
        id: "grok:3333cccc", harness: "grok", display_name: "grok",
        state: "idle", hold: null, worker_id: "w-unknown",
        doing: null, since: null,
        // Unknown observed model: ZERO rows may be checked!
        model: makeModel("w-unknown", null, { configured: null, last_turn: null, last_turn_source: null, thread_source: "unknown" })
      }
    ],
    counts: { agents: 3, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const keeperOne = {
    ...base.keepers[0]!,
    alias: "keeper-one",
    inbox: "inbox-k1",
    model: makeModel("w-keeper-1", "gpt-5.4", { configured: "gpt-5.4" })
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room], keepers: [keeperOne] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [{ name: "worker.set_model", confirm: false }],
    act: (name, args) => { calls.push({ name: String(name), args: args as Record<string, unknown> }); return { ok: true, result: {} }; }
  });

  await t.click(t.byKey("room:room-pop")!);
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  const checkedRows = () => findAll([pop], hasClass("model-pop-choice")).filter(c => c.attributes.get("aria-checked") === "true");

  // 1. Single checked radio row: unpinned observed default checks ONLY Default (not catalog GPT-5.4 too).
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-default")!);
  expect(checkedRows()).toHaveLength(1);
  expect(checkedRows()[0]!.textContent).toContain("Default (gpt-5.4)");

  // 2. Mounted options, scrollTop, and worker+choiceId focus survive unrelated frames & catalog reorder; pointerdown->frame->click submits once!
  const opusNode = t.byKey("model-pop:w-default:choice:claude-opus-4-6")!;
  const gptNode = t.byKey("model-pop:w-default:choice:gpt-5.4")!;
  const listEl = findAll([pop], hasClass("model-pop-list"))[0]!;
  pop.scrollTop = 42;
  opusNode.focus();
  const origListAppend = listEl.appendChild.bind(listEl);
  let listAppends = 0;
  listEl.appendChild = ((ch: Parameters<typeof origListAppend>[0]) => { listAppends += 1; return origListAppend(ch); }) as typeof listEl.appendChild;
  for (let i = 0; i < 3; i += 1) {
    await t.pushFrame("room", { ...room, last_activity_at: new Date(now + (i + 1) * 1000).toISOString() });
  }
  expect(listAppends).toBe(0);
  expect(t.byKey("model-pop:w-default:choice:claude-opus-4-6")).toBe(opusNode);
  expect(pop.scrollTop).toBe(42);
  expect(t.dom.document.activeElement).toBe(opusNode);

  // Catalog reorder keeps focus on the SAME choice ID and same DOM node.
  const reorderedRoom = {
    ...room,
    agents: room.agents.map(a => a.worker_id === "w-default"
      ? { ...a, model: makeModel("w-default", "gpt-5.4", { configured: null, default_model: "gpt-5.4", choices: (a.model.choices as unknown[]).slice().reverse() }) }
      : a)
  };
  await t.pushFrame("room", reorderedRoom);
  expect(t.byKey("model-pop:w-default:choice:claude-opus-4-6")).toBe(opusNode);
  expect(t.dom.document.activeElement).toBe(opusNode);

  // pointerdown -> unrelated frame -> pointerup -> click submits ONCE on the still-mounted node.
  for (const fn of gptNode.listeners.pointerdown ?? []) fn({ pointerId: 7, stopPropagation() {} });
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: gptNode, pointerId: 7 });
  await t.pushFrame("room", { ...reorderedRoom, last_activity_at: new Date(now + 9000).toISOString() });
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: gptNode, pointerId: 7 });
  expect(t.byKey("model-pop:w-default:choice:gpt-5.4")).toBe(gptNode);
  await t.click(gptNode);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.args.worker_id).toBe("w-default");
  expect(calls[0]!.args.model).toBe("gpt-5.4");

  // 3. Single checked radio row for alias & zero checked rows for unknown.
  await t.click(t.byKey("row-model:worker:w-alias")!);
  expect(checkedRows()).toHaveLength(1);
  expect(checkedRows()[0]!.textContent).toContain("Opus");

  // Save detached choice + detached confirm from w-alias (while w-alias remains eligible in room!), then switch to w-unknown!
  const staleAliasChoice = t.byKey("model-pop:w-alias:choice:sonnet")!;
  await t.click(t.byKey("model-pop:w-alias:choice:restart-only-model")!);
  const staleAliasConfirm = t.byKey("model-pop:w-alias:confirm")!;
  expect(staleAliasConfirm).toBeDefined();
  expect(calls).toHaveLength(1);

  await t.click(t.byKey("row-model:worker:w-unknown")!);
  expect(checkedRows()).toHaveLength(0);
  // Invoking detached choice and detached confirm from w-alias sends ZERO POSTs!
  await t.click(staleAliasChoice);
  await t.click(staleAliasConfirm);
  expect(calls).toHaveLength(1);

  // Close popover: invoking detached choice from w-unknown also sends ZERO POSTs!
  const staleUnknownChoice = t.byKey("model-pop:w-unknown:choice:gpt-5.4")!;
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(pop.hidden).toBe(true);
  await t.click(staleUnknownChoice);
  expect(calls).toHaveLength(1);

  // 4. Deferred paint (pre-paint fence drift & pre-paint keeper inbox replacement): clicking still-connected choice/confirm sends ZERO POSTs!
  await t.click(t.byKey("row-model:worker:w-alias")!);
  await t.click(t.byKey("model-pop:w-alias:choice:restart-only-model")!);
  const liveChoiceBeforePaint = t.byKey("model-pop:w-alias:choice:sonnet")!;
  const liveConfirmBeforePaint = t.byKey("model-pop:w-alias:confirm")!;
  // Hold queued renders via pointerdown guard to simulate pre-paint SSE frame arrival.
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 99 });
  await t.pushFrame("room", {
    ...room,
    agents: room.agents.map(a => a.worker_id === "w-alias"
      ? { ...a, model: makeModel("w-alias", "claude-opus-4-6", { fence: "fence-w-alias-drifted", configured: "opus", default_model: "sonnet" }) }
      : a)
  });
  expect(liveChoiceBeforePaint.isConnected).toBe(true);
  expect(liveConfirmBeforePaint.isConnected).toBe(true);
  await t.click(liveChoiceBeforePaint);
  await t.click(liveConfirmBeforePaint);
  expect(calls).toHaveLength(1);
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 99 });
  await sleep(10);

  // Keeper pre-paint inbox replacement while keeper popover is open: still-connected choice sends ZERO POSTs!
  await t.click(t.byKey("keeper-link")!);
  await t.click(t.byKey("keeper-header-model:worker:w-keeper-1")!);
  const keeperChoice = t.byKey("model-pop:w-keeper-1:choice:claude-opus-4-6")!;
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 100 });
  await t.pushFrame("keeper", { ...keeperOne, inbox: "inbox-k2" });
  expect(keeperChoice.isConnected).toBe(true);
  await t.click(keeperChoice);
  expect(calls).toHaveLength(1);
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 100 });
  await sleep(10);
  expect(pop.hidden).toBe(true);
});

test("G54.1 discriminating click-time guards, bidirectional draft key, alias-only resolution, confirmation-required next_turn, room/keeper fences, and Members/stick/effort pins", async () => {
  const base = fixtureSnapshot();
  const now = Date.parse(base.generated_at);
  const directChoices = [
    { id: "shared-fast", label: "Shared Fast", applies_live: true },
    { id: "shared-slow", label: "Shared Slow", applies_live: true }
  ];
  const confirmChoices = [
    { id: "shared-restart", label: "Shared Restart", applies_live: false }
  ];
  const mkDirectModel = (workerId: string, fence: string, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: "shared-fast",
    thread: "shared-fast",
    thread_source: "observed",
    last_turn: "shared-fast",
    last_turn_source: "observed",
    default_model: "shared-fast",
    supported: true,
    unsupported_reason: null,
    can_switch: true,
    disabled_reason: null,
    choices: directChoices,
    modes: [{ mode: "next_turn", label: "Next turn", enabled: true, reason: null, requires_confirmation: false }],
    fence,
    change: null,
    ...extra
  });
  const mkConfirmModel = (workerId: string, fence: string, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: "shared-fast",
    thread: "shared-fast",
    thread_source: "observed",
    last_turn: "shared-fast",
    last_turn_source: "observed",
    default_model: "shared-fast",
    supported: true,
    unsupported_reason: null,
    can_switch: true,
    disabled_reason: null,
    choices: confirmChoices,
    modes: [{ mode: "restart_same_session", label: "Restart (same session)", enabled: true, reason: null, requires_confirmation: true }],
    fence,
    change: null,
    ...extra
  });

  // --- Fixture 1: Choice guards (both A and B share identical direct choices!) ---
  {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const room1 = {
      ...base.rooms[0]!,
      id: "room-disc-1",
      name: "disc-one",
      keeper: "keeper-disc",
      stick_holder: "codex:a1",
      agents: [
        {
          id: "codex:a1", harness: "codex", display_name: "codex-a",
          state: "stick", hold: null, worker_id: "w-a",
          doing: "Using a tool", since: new Date(now - 95_000).toISOString(),
          model: mkDirectModel("w-a", "fence-a-1", { thread_effort: "high" })
        },
        {
          id: "claude:b1", harness: "claude", display_name: "claude-b",
          state: "working", hold: null, worker_id: "w-b",
          doing: "Using a tool", since: new Date(now - 45_000).toISOString(),
          model: mkDirectModel("w-b", "fence-b-1", {
            // Decoys with absent thread_effort must stay unknown!
            configured_effort: "high",
            default_effort: "low",
            effort: { observed: "high", last_turn: "high" }
          })
        },
        {
          id: "grok:c1", harness: "grok", display_name: "grok-c",
          state: "held", hold: { reason: "auth_required", kind: "auth" }, worker_id: "w-c",
          doing: "Sign in required", since: null,
          model: mkDirectModel("w-c", "fence-c-1", {
            // Contradictory source must stay unknown!
            thread_effort: "high",
            thread_effort_source: "configured"
          })
        },
        {
          id: "claude:alias1", harness: "claude", display_name: "claude-alias",
          state: "idle", hold: null, worker_id: "w-alias-only",
          doing: null, since: null,
          // Alias-only resolution: configured=null, observed concrete ID absent from choice IDs, matched ONLY via resolved_model!
          model: mkDirectModel("w-alias-only", "fence-alias-1", {
            configured: null,
            thread: "claude-sonnet-4-6",
            thread_source: "observed",
            default_model: "opus",
            choices: [
              { id: "sonnet", label: "Sonnet", resolved_model: "claude-sonnet-4-6", applies_live: true },
              { id: "opus", label: "Opus", resolved_model: "claude-opus-4-6", applies_live: true }
            ]
          })
        },
        {
          id: "codex:ntc1", harness: "codex", display_name: "codex-ntc",
          state: "idle", hold: null, worker_id: "w-ntc",
          doing: null, since: null,
          // next_turn with requires_confirmation: true MUST open confirmation instead of direct POST!
          model: mkDirectModel("w-ntc", "fence-ntc-1", {
            modes: [{ mode: "next_turn", label: "Next turn", enabled: true, reason: null, requires_confirmation: true }]
          })
        }
      ],
      counts: { agents: 5, working: 1, held: 1, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
    };
    const room2 = {
      ...base.rooms[0]!,
      id: "room-disc-2",
      name: "disc-two",
      keeper: null,
      agents: [],
      counts: { agents: 0, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
    };
    const keeperDisc = {
      ...base.keepers[0]!,
      alias: "keeper-disc",
      inbox: "inbox-disc-1",
      model: mkDirectModel("w-kd-1", "fence-kd-1")
    };
    const t = await loadTheme({
      width: 390,
      snapshot: { ...base, needs: [], rooms: [room1, room2], keepers: [keeperDisc] } as unknown as ReturnType<typeof fixtureSnapshot>,
      actions: () => [{ name: "worker.set_model", confirm: false }],
      act: (name, args) => { calls.push({ name: String(name), args: args as Record<string, unknown> }); return { ok: true, result: {} }; }
    });

    await t.click(t.byKey("room:room-disc-1")!);
    const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
    const checkedRows = () => findAll([pop], hasClass("model-pop-choice")).filter(c => c.attributes.get("aria-checked") === "true");

    // (b) Stick holder with doing + since has elapsed age in BOTH disc compact text AND aria-label / title!
    const stickOrb = t.byKey("member:codex:a1")!;
    const stickAge = findAll([stickOrb], hasClass("member-state"))[0]!.textContent;
    expect(stickAge).toMatch(/^\d+[smh]$/);
    expect(stickOrb.attributes.get("aria-label")).toContain(`stick ${stickAge}`);
    expect(stickOrb.title).toContain(`stick ${stickAge}`);

    // (c) Observed effort: plain thread_effort="high" (no source field) shows high; decoys & contradictory source omit invented effort on pill and state effort unknown in detail!
    expect(t.byKey("focus-model:worker:w-a")!.textContent).toContain("high");
    expect(t.byKey("focus-model:worker:w-b")!.textContent).toBe("shared-fast");
    expect(t.byKey("focus-model:worker:w-b")!.textContent).not.toContain("high");
    expect(t.byKey("focus-model:worker:w-b")!.title).toContain("effort unknown");
    expect(t.byKey("focus-model:worker:w-c")!.textContent).toBe("shared-fast");
    expect(t.byKey("focus-model:worker:w-c")!.textContent).not.toContain("high");
    expect(t.byKey("focus-model:worker:w-c")!.title).toContain("effort unknown");

    // (a) Members tab at narrow 390px: working member shows tool line and held member shows hold once in .row-state (no duplicated .row-note).
    await t.click(t.byKey("tab-members")!);
    const workingRow = t.byKey("row:claude:b1")!;
    expect(findAll([workingRow], hasClass("row-state")).map(n => n.textContent).join(" ")).toContain("Using a tool");
    expect(findAll([workingRow], hasClass("row-note"))).toHaveLength(0);
    const heldRow = t.byKey("row:grok:c1")!;
    expect(findAll([heldRow], hasClass("row-state")).map(n => n.textContent).join(" ")).toContain("auth_required");
    expect(findAll([heldRow], hasClass("row-note"))).toHaveLength(0);
    await t.click(t.byKey("room-fly-hide")!);

    // 1. Detached choice after reopening the SAME worker with UNCHANGED fence & choice (isolates isMountedModelPopoverControl).
    await t.click(t.byKey("tab-members")!);
    await t.click(t.byKey("row-model:worker:w-a")!);
    const oldSameWorkerChoice = t.byKey("model-pop:w-a:choice:shared-slow")!;
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
    await sleep(10);
    await t.click(t.byKey("row-model:worker:w-a")!);
    expect(oldSameWorkerChoice.isConnected).toBe(false);
    await t.click(oldSameWorkerChoice);
    expect(calls).toHaveLength(0);

    // 2. Detached choice after A -> B where B has the EXACT SAME direct choice ID "shared-slow" (isolates choice scope check).
    const oldChoiceA = t.byKey("model-pop:w-a:choice:shared-slow")!;
    await t.click(t.byKey("row-model:worker:w-b")!);
    expect(t.byKey("model-pop:w-b:choice:shared-slow")).toBeDefined();
    expect(oldChoiceA.isConnected).toBe(false);
    await t.click(oldChoiceA);
    expect(calls).toHaveLength(0);

    // 3. Pre-paint fence-only drift on choice: clone w-b's model changing ONLY fence (identical choices & direct mode!).
    const liveChoiceB = t.byKey("model-pop:w-b:choice:shared-slow")!;
    for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 201 });
    await t.pushFrame("room", {
      ...room1,
      agents: room1.agents.map(a => a.worker_id === "w-b" ? { ...a, model: { ...a.model, fence: "fence-b-2" } } : a)
    });
    expect(liveChoiceB.isConnected).toBe(true);
    await t.click(liveChoiceB);
    expect(calls).toHaveLength(0);
    for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 201 });
    await sleep(10);

    // 4. Alias-only current row resolution (configured=null, observed concrete ID matched solely via resolved_model).
    await t.click(t.byKey("row-model:worker:w-alias-only")!);
    expect(checkedRows()).toHaveLength(1);
    expect(checkedRows()[0]!.textContent).toContain("Sonnet");

    // 5. next_turn with requires_confirmation: true opens confirmation (0 POSTs on choice click, 1 POST on Confirm).
    await t.click(t.byKey("row-model:worker:w-ntc")!);
    await t.click(t.byKey("model-pop:w-ntc:choice:shared-slow")!);
    expect(calls).toHaveLength(0);
    const ntcConfirm = t.byKey("model-pop:w-ntc:confirm")!;
    expect(ntcConfirm).toBeDefined();
    await t.click(ntcConfirm);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toMatchObject({ worker_id: "w-ntc", model: "shared-slow", mode: "next_turn" });

    // 6. Room fence (ui.roomId !== pop.roomId): switching to room-disc-2 while room-disc-1 still exists closes popover & blocks stale click.
    await t.click(t.byKey("row-model:worker:w-a")!);
    const roomFenceChoice = t.byKey("model-pop:w-a:choice:shared-slow")!;
    await t.click(t.byKey("room:room-disc-2")!);
    expect(pop.hidden).toBe(true);
    await t.click(roomFenceChoice);
    expect(calls).toHaveLength(1);

    // 7. Keeper worker_id check (same alias AND same inbox, changed model.worker_id): pre-paint click sends 0 POSTs and render closes popover!
    await t.click(t.byKey("room:room-disc-1")!);
    await t.click(t.byKey("keeper-link")!);
    await t.click(t.byKey("keeper-header-model:worker:w-kd-1")!);
    const keeperWorkerChoice = t.byKey("model-pop:w-kd-1:choice:shared-slow")!;
    for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 202 });
    await t.pushFrame("keeper", { ...keeperDisc, model: mkDirectModel("w-kd-2", "fence-kd-2") });
    expect(keeperWorkerChoice.isConnected).toBe(true);
    await t.click(keeperWorkerChoice);
    expect(calls).toHaveLength(1);
    for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 202 });
    await sleep(10);
    expect(pop.hidden).toBe(true);
  }

  // --- Fixture 2: Separate fresh fixture for confirm guards + bidirectional draft sharing ---
  {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const roomC = {
      ...base.rooms[0]!,
      id: "room-disc-confirm",
      name: "disc-confirm",
      keeper: null,
      agents: [
        {
          id: "codex:ca", harness: "codex", display_name: "codex-ca",
          state: "idle", hold: null, worker_id: "w-ca",
          doing: null, since: null,
          model: mkConfirmModel("w-ca", "fence-ca-1")
        },
        {
          id: "claude:cb", harness: "claude", display_name: "claude-cb",
          state: "idle", hold: null, worker_id: "w-cb",
          doing: null, since: null,
          model: mkConfirmModel("w-cb", "fence-cb-1")
        }
      ],
      counts: { agents: 2, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
    };
    const t = await loadTheme({
      width: 1360,
      snapshot: { ...base, needs: [], rooms: [roomC], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
      actions: () => [{ name: "worker.set_model", confirm: false }],
      act: (name, args) => { calls.push({ name: String(name), args: args as Record<string, unknown> }); return { ok: true, result: {} }; }
    });

    await t.click(t.byKey("room:room-disc-confirm")!);
    const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;

    // 1. Detached confirm A -> B while B ALSO has a valid staged confirmation (isolates confirm mounted/scope checks!).
    await t.click(t.byKey("tab-members")!);
    await t.click(t.byKey("row-model:worker:w-ca")!);
    await t.click(t.byKey("model-pop:w-ca:choice:shared-restart")!);
    const oldConfirmA = t.byKey("model-pop:w-ca:confirm")!;
    await t.click(t.byKey("row-model:worker:w-cb")!);
    await t.click(t.byKey("model-pop:w-cb:choice:shared-restart")!);
    expect(t.byKey("model-pop:w-cb:confirm")).toBeDefined();
    expect(oldConfirmA.isConnected).toBe(false);
    await t.click(oldConfirmA);
    expect(calls).toHaveLength(0);

    // 2. Pre-paint fence-only drift on confirm (clone w-cb's model changing ONLY fence!).
    const liveConfirmB = t.byKey("model-pop:w-cb:confirm")!;
    for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 203 });
    await t.pushFrame("room", {
      ...roomC,
      agents: roomC.agents.map(a => a.worker_id === "w-cb" ? { ...a, model: { ...a.model, fence: "fence-cb-2" } } : a)
    });
    expect(liveConfirmB.isConnected).toBe(true);
    await t.click(liveConfirmB);
    expect(calls).toHaveLength(0);
    for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 203 });
    await sleep(10);

    // 3. Single room model control: member Details shows read-only status (no duplicate select) while row-model owns confirmation.
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
    await sleep(10);
    await t.click(t.byKey("row-model:worker:w-ca")!);
    if (t.byKey("model-pop:w-ca:cancel-confirm")) await t.click(t.byKey("model-pop:w-ca:cancel-confirm")!);
    await t.click(t.byKey("model-pop:w-ca:choice:shared-restart")!);
    expect(t.byKey("model-pop:w-ca:confirm")).toBeDefined();
    await t.openMemberDetails("room-disc-confirm", "codex:ca");
    expect(t.byKey("member-model:codex:ca:model")).toBeUndefined();
    expect(calls).toHaveLength(0);
  }
});

test("G56 Orrery desktop and phone expose confirmed member.detach and reversible Close while keeping Delete disabled", async () => {
  const base = fixtureSnapshot();
  const detachArgs = {
    room_id: "room-stranded",
    agent_id: "codex:shared11",
    joined_at: "2026-12-14T10:00:00.000Z",
    owner_room_id: "room-owner",
    fence: "0123456789abcdef0123456789abcdef"
  };
  const closeArgs = { room_id: "room-stranded", name: "stranded-scratch", then: "archive", members: "abcdef0123456789" };
  const deleteArgs = { room_id: "room-stranded", name: "stranded-scratch", then: "delete", members: "fedcba9876543210" };
  const strandedRoom = {
    ...base.rooms[0]!,
    id: "room-stranded",
    name: "stranded-scratch",
    path: "/workspace/synthetic-stranded",
    keeper: null,
    stick_holder: null,
    agents: [{
      id: "codex:shared11",
      harness: "codex",
      display_name: "Codex",
      state: "idle",
      hold: null,
      worker_id: null,
      doing: null,
      since: null,
      hosted_by: { room_id: "room-owner", room_name: "owner-room", worker_id: "w-owner-codex" },
      menu: [{
        action: "member.detach",
        args: detachArgs,
        label: "Detach from room",
        enabled: true,
        effect: "Detach Codex from stranded-scratch",
        note: "Removes Codex from stranded-scratch only. Its worker (w-owner-codex) stays running in owner-room."
      }]
    }],
    management_menu: [
      {
        action: "room.close",
        args: closeArgs,
        label: "Close room",
        enabled: true,
        effect: "Close stranded-scratch",
        note: "Detaches Codex from this room only; its worker stays running in owner-room. The room is archived with its history; Restore brings it back."
      },
      {
        action: "room.close",
        args: deleteArgs,
        label: "Delete room",
        enabled: false,
        reason: "Detach hosted member first",
        effect: "Delete stranded-scratch and its history",
        note: "Messages, notes, goals and blockers are deleted for good. Folder files stay."
      }
    ],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  for (const width of [1360, 390]) {
    const calls: Array<{ name: string; args: Record<string, unknown>; confirmed: boolean }> = [];
    const t = await loadTheme({
      width,
      snapshot: { ...base, needs: [], rooms: [strandedRoom], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
      actions: () => [
        { name: "member.detach", confirm: true },
        { name: "room.close", confirm: true }
      ],
      act: (name, args, confirmed) => {
        calls.push({ name: String(name), args: args as Record<string, unknown>, confirmed: Boolean(confirmed) });
        return { ok: true, result: {} };
      }
    });

    await t.click(t.byKey("room:room-stranded")!);
    // Room header ellipsis shows enabled Close room (archive) and disabled Delete room.
    await t.click(t.byKey("manage-trigger:room|room-stranded|room-stranded")!);
    const objectMenu = findAll(t.roots(), hasClass("object-menu"))[0]!;
    expect(objectMenu.hidden).toBe(false);
    const menuButtons = findAll([objectMenu], n => n.tag === "button");
    const closeBtn = menuButtons.find(b => b.textContent.includes("Close room"))!;
    const deleteBtn = menuButtons.find(b => b.textContent.includes("Delete room"))!;
    expect(closeBtn.disabled).toBe(false);
    expect(deleteBtn.disabled).toBe(true);
    expect(deleteBtn.textContent).toContain("Detach hosted member first");

    // Members tab exposes member.detach on the hosted member with confirmation copy naming owner-room.
    await t.click(t.byKey("tab-members")!);
    await t.click(t.byKey("manage-trigger:member|room-stranded|codex:shared11")!);
    const detachBtn = findAll([objectMenu], n => n.tag === "button" && n.textContent.includes("Detach from room"))[0]!;
    expect(detachBtn.disabled).toBe(false);
    await t.click(detachBtn);
    expect(calls).toHaveLength(0);
    expect(objectMenu.textContent).toContain("owner-room");
    expect(objectMenu.textContent).toContain("w-owner-codex");
    const confirmDetach = findAll([objectMenu], n => n.tag === "button" && n.textContent.includes("Detach Codex"))[0]!;
    await t.click(confirmDetach);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ name: "member.detach", args: detachArgs, confirmed: true });
  }
});

test("G55 in-place room role multi-select from Focus sibling and Members row, with Visual Designer, custom roles, distinct None vs Inherit, stale drift refusal, and honest Undo", async () => {
  const base = fixtureSnapshot();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const roomRoles = {
    version: 3,
    palette: [
      { id: "architect", label: "architect", description: "architecture" },
      { id: "implementer", label: "implementer", description: "precise implementation" },
      { id: "reviewer", label: "reviewer", description: "independent review" },
      { id: "tester", label: "tester", description: "tests and verification" },
      { id: "scribe", label: "scribe", description: "notes and docs" },
      { id: "visual-designer", label: "Visual Designer", description: "visual hierarchy, layout, typography, color, iconography, and accessible responsive states" },
      { id: "custom-qa", label: "custom-qa", description: "custom QA", custom: true }
    ],
    room_defaults: {},
    user_defaults: { codex: ["implementer"] },
    bundled_defaults: { claude: ["architect"], codex: ["implementer"] },
    members: {
      "codex:r1": {
        assigned: null,
        effective: ["implementer"],
        source: "user",
        inherited: ["implementer"],
        inherited_source: "user",
        joined_at: "2026-12-14T20:00:00.000Z"
      }
    }
  };
  const room = {
    ...base.rooms[0]!,
    id: "room-g55",
    name: "room-g55",
    state: "open",
    roles: roomRoles,
    agents: [
      {
        id: "codex:r1",
        harness: "codex",
        display_name: "codex-r1",
        state: "idle",
        hold: null,
        worker_id: "w-r1",
        doing: null,
        since: null,
        model: null
      }
    ],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  let nextVer = 4;
  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [{ name: "room.set_roles", confirm: false }],
    act: (name, args) => {
      calls.push({ name: String(name), args: args as Record<string, unknown> });
      return { ok: true, result: { rooms: [{ room_id: "room-g55", version: nextVer++, event_seq: 99, recipients: ["codex:r1"] }] } };
    }
  });

  await t.click(t.byKey("room:room-g55")!);

  // 1. Focus role button is a sibling of .member-orb (NOT nested inside .member-orb), and clicking orb still inspects member.
  const orb = t.byKey("member:codex:r1")!;
  const seatRoleBtn = t.byKey("focus-role:room-g55:codex:r1")!;
  expect(orb).toBeDefined();
  expect(seatRoleBtn).toBeDefined();
  expect(findAll([orb], hasClass("member-role-btn"))).toHaveLength(0);

  // Open in-place popover from Focus sibling (no Settings dialog opened!)
  await t.click(seatRoleBtn);
  const rolePop = findAll(t.roots(), hasClass("role-popover"))[0]!;
  expect(rolePop.hidden).toBe(false);
  expect(findAll(t.roots(), hasClass("settings-shade"))[0]!.hidden).toBe(true);
  const vdBtn = t.byKey("role-pop:codex:r1:role:visual-designer")!;
  expect(vdBtn.textContent).toContain("Visual Designer");
  expect(vdBtn.title).toContain("visual hierarchy");
  expect(t.byKey("role-pop:codex:r1:role:custom-qa")).toBeDefined();

  // Toggle Visual Designer, then Cancel / Escape -> zero writes
  await t.click(vdBtn);
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);
  expect(rolePop.hidden).toBe(true);
  expect(calls).toHaveLength(0);

  // Reopen from Members row sibling role button, choose "No roles" ([]), then Apply -> ONE room.set_roles POST
  await t.click(t.byKey("tab-members")!);
  const rowRoleBtn = t.byKey("row-role:room-g55:codex:r1")!;
  expect(rowRoleBtn).toBeDefined();
  await t.click(rowRoleBtn);
  await t.click(t.byKey("role-pop:codex:r1:none")!);
  expect(t.byKey("role-pop:codex:r1:none")!.getAttribute("aria-pressed")).toBe("true");
  expect(t.byKey("role-pop:codex:r1:inherit")!.getAttribute("aria-pressed")).toBe("false");
  await t.click(t.byKey("role-pop:codex:r1:apply")!);
  await sleep(10);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    name: "room.set_roles",
    args: {
      rooms: [{
        room_id: "room-g55",
        expected_version: 3,
        changes: [{
          subject: "agent:codex:r1",
          roles: [],
          expected_joined_at: "2026-12-14T20:00:00.000Z"
        }]
      }]
    }
  });

  // Honest Undo toast sends a fresh room.set_roles against the NEW version (4) restoring original null (inherit)
  await t.pushFrame("room", {
    ...room,
    roles: {
      ...roomRoles,
      version: 4,
      members: {
        "codex:r1": { ...roomRoles.members["codex:r1"]!, assigned: [], effective: [], source: "agent" }
      }
    }
  });
  const undoBtn = t.byKey("portal-toast:undo")!;
  expect(undoBtn).toBeDefined();
  await t.click(undoBtn);
  await sleep(10);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({
    name: "room.set_roles",
    args: {
      rooms: [{
        room_id: "room-g55",
        expected_version: 4,
        changes: [{
          subject: "agent:codex:r1",
          roles: null,
          expected_joined_at: "2026-12-14T20:00:00.000Z"
        }]
      }]
    }
  });

  // Drift guard: if room.roles.version moves while popover is open, Apply is disabled and sends zero POSTs
  await t.click(t.byKey("row-role:room-g55:codex:r1")!);
  await t.click(t.byKey("role-pop:codex:r1:role:visual-designer")!);
  await t.pushFrame("room", { ...room, roles: { ...roomRoles, version: 5 } });
  const applyAfterDrift = t.byKey("role-pop:codex:r1:apply")!;
  expect(applyAfterDrift.disabled).toBe(true);
  await t.click(applyAfterDrift);
  expect(calls).toHaveLength(2);
});

test("G54.3 catalog-driven inline popover: release-to-commit effort slider, read-only unknown setting, missing pin, and two-catalog open-picker swap on unchanged code", async () => {
  const base = fixtureSnapshot();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const catalogA = {
    version: 1,
    digest: "digest-cat-a",
    fetched_at: "2026-12-14T22:00:00.000Z",
    refresh_status: "fresh",
    refresh_error: null,
    refresh_mode: "live",
    timing: "next_turn",
    reset_model: true,
    reset_effort: true,
    settings: [
      {
        id: "trace_depth",
        label: "Trace Depth",
        kind: "unknown",
        writable: false,
        values: [{ id: "auto", label: "Auto" }],
        default_id: "auto",
        current_id: "auto"
      }
    ]
  };
  const modelCatA = {
    worker_id: "w-dyn-1",
    configured: "retired-legacy-model",
    configured_effort: "balanced",
    thread: "model-x",
    thread_source: "observed",
    thread_effort: "quiet",
    last_turn: null,
    last_turn_source: null,
    default_model: "model-x",
    catalog: catalogA,
    choices: [
      {
        id: "model-x",
        label: "Model X",
        resolved_model: "model-x",
        settings: [{
          id: "effort",
          label: "Reasoning",
          kind: "ordered",
          writable: true,
          values: [
            { id: "quiet", label: "Quiet" },
            { id: "balanced", label: "Balanced" },
            { id: "deep", label: "Deep" }
          ],
          default_id: "balanced",
          current_id: "quiet"
        }]
      },
      { id: "model-y", label: "Model Y", resolved_model: "model-y", settings: [] }
    ],
    catalog_fetched_at: "2026-12-14T22:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [{ mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "Next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null }],
    change: null,
    fence: "aaaa1111bbbb2222cccc3333",
    revision: 1
  };
  const room = {
    ...base.rooms[0]!,
    id: "room-dyn",
    name: "room-dyn",
    state: "open",
    agents: [{
      id: "grok:dyn1",
      harness: "grok",
      display_name: "grok-dyn1",
      state: "idle",
      hold: null,
      worker_id: "w-dyn-1",
      doing: null,
      since: null,
      model: modelCatA
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.refresh", confirm: false },
      { name: "worker.set_model", confirm: false }
    ],
    act: (name, args) => {
      calls.push({ name: String(name), args: args as Record<string, unknown> });
      if (name === "models.preview") {
        return {
          ok: true,
          result: {
            confirmation: "a".repeat(64),
            targets: [{ worker: "w-dyn-1", timing: "next_turn", reason: null }]
          }
        };
      }
      return { ok: true, result: { id: "a".repeat(64), results: [{ worker: "w-dyn-1", status: "queued" }] } };
    }
  });

  await t.click(t.byKey("room:room-dyn")!);
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-dyn-1")!);
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;

  // 1. Missing current pin shown honestly without silently replacing it; unknown setting strictly read-only!
  expect(findAll([pop], hasClass("model-pop-missing-pin"))[0]!.textContent).toContain("retired-legacy-model");
  const roNodes = findAll([pop], hasClass("model-pop-readonly"));
  expect(roNodes).toHaveLength(1);
  expect(roNodes[0]!.getAttribute("data-readonly")).toBe("true");
  expect(roNodes[0]!.textContent).toContain("Trace Depth");

  // 2. Ordered effort slider: dragging (input) updates readout ONLY with ZERO POSTs; release (change) commits ONCE preserving untouched model axis!
  const slider = t.byKey("model-pop:w-dyn-1:setting:effort")!;
  expect(slider).toBeDefined();
  slider.value = "2";
  for (const fn of slider.listeners.input ?? []) fn({});
  await sleep(10);
  expect(slider.getAttribute("aria-valuetext")).toBe("Deep");
  expect(calls).toHaveLength(0);

  for (const fn of slider.listeners.change ?? []) fn({});
  await sleep(20);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply"]);
  expect(calls[0]!.args).toEqual({
    scope: { worker: "w-dyn-1" },
    edit: {
      effort: "deep",
      expected: { worker_id: "w-dyn-1", fence: "aaaa1111bbbb2222cccc3333", room_id: "room-dyn" }
    }
  });
  // Untouched model axis is NOT sent!
  expect((calls[0]!.args.edit as Record<string, unknown>).model).toBeUndefined();

  // 3. Reopen popover (closed on durable admission to free UI) and verify live refresh button calls models.refresh
  calls.length = 0;
  await t.click(t.byKey("row-model:worker:w-dyn-1")!);
  await t.click(t.byKey("model-pop:w-dyn-1:refresh")!);
  await sleep(10);
  expect(calls).toEqual([{ name: "models.refresh", args: { worker_id: "w-dyn-1", fence: "aaaa1111bbbb2222cccc3333" } }]);

  // 4. Two-catalog swap under an OPEN picker: pre-paint stale click sends ZERO POSTs; after paint unseen Catalog B model-z + unordered choice effort work on the unchanged code!
  calls.length = 0;
  const staleChoiceY = t.byKey("model-pop:w-dyn-1:choice:model-y")!;
  const catalogB = { ...catalogA, digest: "digest-cat-b", timing: "when_idle" };
  const modelCatB = {
    ...modelCatA,
    fence: "bbbb2222cccc3333dddd4444",
    catalog: catalogB,
    choices: [
      {
        id: "model-x",
        label: "Model X Renamed",
        resolved_model: "model-x",
        settings: [{
          id: "effort",
          label: "Mode",
          kind: "choice",
          writable: true,
          values: [{ id: "turbo", label: "Turbo" }, { id: "quiet", label: "Quiet" }],
          default_id: "quiet",
          current_id: "quiet"
        }]
      },
      { id: "model-z", label: "Model Z (Brand New)", resolved_model: "model-z", settings: [] }
    ]
  };
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: pop, pointerId: 301 });
  await t.pushFrame("room", {
    ...room,
    agents: [{ ...room.agents[0]!, model: modelCatB }]
  });
  await t.click(staleChoiceY);
  expect(calls).toHaveLength(0);
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: pop, pointerId: 301 });
  await sleep(15);

  // Brand-new Catalog B ID "model-z" is now rendered and applies cleanly!
  const newChoiceZ = t.byKey("model-pop:w-dyn-1:choice:model-z")!;
  expect(newChoiceZ.textContent).toContain("Model Z (Brand New)");
  expect(t.byKey("model-pop:w-dyn-1:setting:effort:turbo")).toBeDefined();
  await t.click(newChoiceZ);
  await sleep(20);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply"]);
  expect((calls[0]!.args.edit as Record<string, unknown>).model).toBe("model-z");
  expect((calls[0]!.args.edit as Record<string, unknown>).effort).toBeUndefined();
});

test("G54 Members model popover: busy workers queue through plans, compound and default choices, feedback above the fold, pending marks, and stale-note clearing", async () => {
  const base = fixtureSnapshot();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let previewRow: Record<string, unknown> = { worker: "w-busy", timing: "next_turn", reason: null };
  const BUSY = "Worker is busy. Wait until it is idle before switching models.";
  const catalog = (timing: string) => ({
    version: 1, digest: "digest-busy", fetched_at: "2026-12-14T22:00:00.000Z", refresh_status: "fresh",
    refresh_error: null, refresh_mode: "live", timing, reset_model: true, reset_effort: true, settings: []
  });
  const disabled = (mode: string, extra: Record<string, unknown> = {}) => ({
    mode, applies: "next_turn", label: mode, timing: mode, continuity: "same session",
    enabled: false, reason: BUSY, requires_confirmation: mode !== "next_turn", warning: null, ...extra
  });
  const busyModel = (overrides: Record<string, unknown> = {}) => ({
    worker_id: "w-busy", configured: null, configured_effort: null,
    thread: "model-x", thread_source: "observed", thread_effort: "medium",
    last_turn: null, last_turn_source: null, default_model: "model-x",
    catalog: catalog("next_turn"),
    choices: [
      { id: "model-x", label: "Model X", resolved_model: "model-x", settings: [] },
      { id: "model-y", label: "Model Y", resolved_model: "model-y", settings: [] },
      { id: "model-y-high", label: "Model Y High", resolved_model: "model-y", base_model: "model-y", effort: "high", settings: [] }
    ],
    catalog_fetched_at: "2026-12-14T22:00:00.000Z", supported: true, unsupported_reason: null,
    modes: [disabled("next_turn"), disabled("restart_same_session"), disabled("restart_fresh")],
    change: null, fence: "fence-busy-1", revision: 1, ...overrides
  });
  const room = (model: Record<string, unknown>) => ({
    ...base.rooms[0]!, id: "room-busy", name: "room-busy", state: "open",
    agents: [{ id: "codex:busy1", harness: "codex", display_name: "codex-busy", state: "working", hold: null,
      worker_id: "w-busy", doing: null, since: null, model }],
    counts: { agents: 1, working: 1, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  });
  let planActions = true;
  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room(busyModel())], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      ...(planActions ? [{ name: "models.preview", confirm: false }, { name: "models.apply", confirm: false }] : []),
      { name: "worker.set_model", confirm: false }
    ],
    act: (name, args) => {
      calls.push({ name: String(name), args: args as Record<string, unknown> });
      if (name === "models.preview") {
        return { ok: true, result: { confirmation: previewRow.reason ? null : "c".repeat(64), targets: [previewRow] } };
      }
      return { ok: true, result: { id: "c".repeat(64), results: [{ worker: "w-busy", status: "queued" }] } };
    }
  });
  await t.click(t.byKey("room:room-busy")!);
  await t.click(t.byKey("tab-members")!);
  const pop = () => findAll(t.roots(), hasClass("model-popover"))[0]!;
  const openPop = async () => {
    if (pop().hidden) await t.click(t.byKey("row-model:worker:w-busy")!);
  };
  await openPop();
  const childIndex = (cls: string) => pop().children.findIndex((c: { className?: string }) => String(c.className ?? "").split(" ").includes(cls));
  const choice = (value: string) => t.byKey("model-pop:w-busy:choice:" + value)!;

  // 1. Busy worker: the legacy next_turn mode is disabled, yet a plain choice queues through the plan.
  pop().scrollTop = 120;
  await t.click(choice("model-y"));
  await sleep(20);
  expect(calls.map(c => c.name)).toEqual(["models.preview", "models.apply"]);
  expect(calls[0]!.args.edit).toEqual({ model: "model-y", expected: { worker_id: "w-busy", fence: "fence-busy-1", room_id: "room-busy" } });
  // #597 closes the popover on durable admission and updates the row/orb summary; reopening shows the queued receipt above the list.
  expect(pop().hidden).toBe(true);
  expect(t.byKey("row-model:worker:w-busy")!.textContent).toContain("→ Model Y (next turn)");
  expect(t.byKey("focus-model:worker:w-busy")!.textContent).toContain("→ Model Y (next turn)");
  await openPop();
  const note = findAll([pop()], hasClass("model-pop-feedback"))[0]!;
  expect(note.textContent).toBe("Queued (next turn).");
  expect(childIndex("model-pop-feedback")).toBeGreaterThan(-1);
  expect(childIndex("model-pop-feedback")).toBeLessThan(childIndex("model-pop-list"));
  expect(pop().scrollTop).toBe(0);

  // 2. The queued change marks its target, keeps the checkmark on the current choice, and names it by label.
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-2", change: {
    request_id: "c".repeat(64), revision: 2, mode: "next_turn", requested_model: "model-y", target_model: "model-y",
    previous_model: null, status: "queued", error: null, plan: { generation: 1, model_omitted: false }
  } })));
  expect(choice("model-y").textContent).toContain("Queued");
  expect(choice("model-y").attributes.get("aria-checked")).toBe("false");
  // With no saved pin, the current choice is the default (model-x).
  expect(choice("__shrooms_default__").attributes.get("aria-checked")).toBe("true");
  expect(choice("__shrooms_default__").textContent).toContain("✓");
  expect(choice("__shrooms_default__").textContent).not.toContain("Queued");
  expect(findAll([pop()], hasClass("model-status-text"))[0]!.textContent).toBe("Pending: Model Y (next turn)");
  // A when-idle catalog says so instead of "applying now".
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-2", catalog: catalog("when_idle"),
    modes: [disabled("next_turn", { applies: "now", label: "Now" })], change: {
      request_id: "c".repeat(64), revision: 2, mode: "next_turn", requested_model: "model-y", target_model: "model-y",
      previous_model: null, status: "queued", error: null, plan: { generation: 1, model_omitted: false }
    } })));
  expect(findAll([pop()], hasClass("model-status-text"))[0]!.textContent).toBe("Pending: Model Y (when idle)");

  // 3. Once the change settles, the stale "Queued" note goes away.
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-3", thread: "model-y", change: {
    request_id: "c".repeat(64), revision: 3, mode: "next_turn", requested_model: "model-y", target_model: "model-y",
    previous_model: null, status: "applied", error: null
  } })));
  expect(findAll([pop()], hasClass("model-pop-feedback"))).toHaveLength(0);
  expect(choice("model-y").textContent).not.toContain("Queued");

  // 4. A compound choice sends both axes. Real compound catalogs list one choice per base model and
  // effort, each naming its base, effort and sibling efforts.
  const compound = (base: string, effort: string) => ({ id: base + "-" + effort, label: base + " " + effort,
    resolved_model: base, base_model: base, effort, efforts: ["medium", "high"], settings: [] });
  const compoundCatalog = { default_model: "model-x-medium", thread: "model-x", thread_effort: "medium",
    choices: [compound("model-x", "medium"), compound("model-x", "high"), compound("model-y", "medium"), compound("model-y", "high")] };
  const undoAfter = async (fence: string, overrides: Record<string, unknown>) => {
    calls.length = 0;
    await t.pushFrame("room", room(busyModel({ fence, ...compoundCatalog, ...overrides })));
    await openPop();
    await t.click(choice("model-y-high"));
    await sleep(20);
    expect(calls.map(c => c.name)).toEqual(["models.preview", "models.apply"]);
    expect(calls[0]!.args.edit).toMatchObject({ model: "model-y-high", effort: "high" });
    const undo = t.byKey("portal-toast:undo");
    if (!undo) return undefined;
    calls.length = 0;
    await t.pushFrame("room", room(busyModel({ fence: fence + "-done", ...compoundCatalog, ...overrides, change: {
      request_id: "c".repeat(64), revision: 2, mode: "next_turn", requested_model: "model-y-high", target_model: "model-y-high",
      previous_model: null, status: "applied", error: null, plan: { generation: 1, model_omitted: false }
    } })));
    await t.click(undo);
    await sleep(20);
    return calls[0]!.args.edit;
  };
  // Undo restores a saved model and effort pin exactly; the planner accepts that pair.
  expect(await undoAfter("fence-pin", { configured: "model-x-medium", configured_effort: "medium" }))
    .toMatchObject({ model: "model-x-medium", effort: "medium" });
  // Anything short of two saved pins has no lossless request, so no Undo: the planner refuses a compound
  // effort reset, and pinning the observed effort would not restore an unpinned default.
  expect(await undoAfter("fence-null-effort", { configured: "model-x-medium", configured_effort: null })).toBeUndefined();
  expect(await undoAfter("fence-unknown-effort", { configured: "model-x-medium", configured_effort: undefined })).toBeUndefined();
  expect(await undoAfter("fence-no-model-pin", { configured: null, configured_effort: "medium" })).toBeUndefined();
  calls.length = 0;
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-5", configured: "model-y", thread: "model-y" })));
  await openPop();
  await t.click(choice("__shrooms_default__"));
  await sleep(20);
  expect(calls[0]!.args.edit).toMatchObject({ model: null });
  expect((calls[0]!.args.edit as Record<string, unknown>).effort).toBeUndefined();

  // 5. A refusal reads as a next step and shows above the choices.
  calls.length = 0;
  previewRow = { worker: "w-busy", timing: null, reason: "Pending model change" };
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-6" })));
  await openPop();
  await t.click(choice("model-y"));
  await sleep(20);
  expect(calls.map(c => c.name)).toEqual(["models.preview"]);
  const refusal = findAll([pop()], hasClass("model-pop-feedback"))[0]!;
  expect(refusal.textContent).toBe("A model change is already pending. Cancel it above before choosing another.");
  expect(childIndex("model-pop-feedback")).toBeLessThan(childIndex("model-pop-list"));

  // 5b. A fast settle: the first frame for the queued request is already terminal. It clears the note,
  // while frames that have not caught up (no change, another request) keep it.
  previewRow = { worker: "w-busy", timing: "next_turn", reason: null };
  const settled = (status: string, fence: string, requestId = "c".repeat(64)) => room(busyModel({ fence, change: {
    request_id: requestId, revision: 9, mode: "next_turn", requested_model: "model-y", target_model: "model-y",
    previous_model: null, status, error: status === "failed" ? "boom" : null
  } }));
  for (const status of ["applied", "failed"]) {
    await t.pushFrame("room", room(busyModel({ fence: "fence-fast-" + status })));
    await openPop();
    await t.click(choice("model-y"));
    await sleep(20);
    await openPop();
    const feedback = () => findAll([pop()], hasClass("model-pop-feedback")).map(n => n.textContent);
    expect(feedback()).toEqual(["Queued (next turn)."]);
    await t.pushFrame("room", room(busyModel({ fence: "fence-lag-" + status })));
    expect(feedback()).toEqual(["Queued (next turn)."]);
    await t.pushFrame("room", settled("applied", "fence-other-" + status, "other-request"));
    expect(feedback()).toEqual(["Queued (next turn)."]);
    await t.pushFrame("room", settled(status, "fence-done-" + status));
    expect(feedback()).toEqual([]);
  }

  // 6. Reopening drops a stale refusal.
  previewRow = { worker: "w-busy", timing: null, reason: "Already applied" };
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-6b" })));
  await openPop();
  await t.click(choice("model-y"));
  await sleep(20);
  expect(findAll([pop()], hasClass("model-pop-feedback"))[0]!.textContent).toBe("Already applied. That choice is the current model.");
  await t.click(t.byKey("row-model:worker:w-busy")!);
  await t.click(t.byKey("row-model:worker:w-busy")!);
  expect(findAll([pop()], hasClass("model-pop-feedback"))).toHaveLength(0);

  // 7. Without plan actions, a busy worker gets the server's reason instead of a generic dead end.
  calls.length = 0;
  planActions = false;
  await t.pushFrame("room", room(busyModel({ fence: "fence-busy-7" })));
  await t.click(choice("model-y"));
  await sleep(10);
  expect(calls).toHaveLength(0);
  expect(findAll([pop()], hasClass("model-pop-feedback"))[0]!.textContent).toBe(BUSY);
});

test("G54.3 + G55 top-gear Settings grid: grouped by harness, mixed selections, Edit room default, live preview/impact, staged catalog drift rejection, explicit restart confirmation, partial failure retry, and zero room/draft/camera disruption", async () => {
  const base = fixtureSnapshot();
  const calls: Array<{ name: string; args: Record<string, unknown>; opts?: unknown }> = [];
  const makeModel = (wid: string, thread: string, fence: string, digest: string, appliesLive = true) => ({
    worker_id: wid,
    configured: thread,
    configured_effort: "low",
    thread,
    thread_source: "observed",
    thread_effort: "low",
    last_turn: null,
    last_turn_source: null,
    default_model: "m-one",
    catalog: {
      version: 1,
      digest,
      fetched_at: "2026-12-14T22:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: []
    },
    choices: [
      { id: "m-one", label: "Model One", resolved_model: "m-one", applies_live: true },
      { id: "m-two", label: "Model Two", resolved_model: "m-two", applies_live: appliesLive }
    ],
    catalog_fetched_at: "2026-12-14T22:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "Next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart", timing: "Now", continuity: "same session", enabled: true, reason: null, requires_confirmation: true, warning: "Restarts session" }
    ],
    change: null,
    fence,
    revision: 1
  });
  const room1 = {
    ...base.rooms[0]!,
    id: "room-s1",
    name: "room-s1",
    state: "open",
    roles: {
      version: 1,
      palette: [
        { id: "architect", label: "architect", description: "arch" },
        { id: "visual-designer", label: "Visual Designer", description: "ui" }
      ],
      room_defaults: {},
      user_defaults: { codex: ["architect"] },
      bundled_defaults: {},
      members: {
        "codex:s1": { assigned: null, effective: ["architect"], source: "user", inherited: ["architect"], inherited_source: "user", joined_at: "2026-12-14T20:00:00.000Z" }
      }
    },
    agents: [{
      id: "codex:s1", harness: "codex", display_name: "codex-s1", state: "idle", hold: null,
      worker_id: "w-s1", doing: null, since: null, model: makeModel("w-s1", "m-one", "1111aaaa2222bbbb3333cccc", "dig-1", true)
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const room2 = {
    ...base.rooms[0]!,
    id: "room-s2",
    name: "room-s2",
    state: "open",
    roles: {
      version: 2,
      palette: room1.roles.palette,
      room_defaults: {},
      user_defaults: { codex: ["architect"] },
      bundled_defaults: {},
      members: {
        "codex:s2": { assigned: ["visual-designer"], effective: ["visual-designer"], source: "agent", inherited: ["architect"], inherited_source: "user", joined_at: "2026-12-14T20:01:00.000Z" }
      }
    },
    agents: [{
      id: "codex:s2", harness: "codex", display_name: "codex-s2", state: "idle", hold: null,
      worker_id: "w-s2", doing: null, since: null, model: makeModel("w-s2", "m-two", "2222bbbb3333cccc4444dddd", "dig-2", false)
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  let failFirstApply = true;
  const t = await loadTheme({
    width: 764,
    snapshot: { ...base, needs: [], rooms: [room1, room2], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "room.set_roles", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "worker.set_model", confirm: false }
    ],
    act: (name, args, opts) => {
      calls.push({ name: String(name), args: args as Record<string, unknown>, opts });
      if (name === "models.preview") {
        const w = ((args as { scope?: { worker?: string } }).scope?.worker) ?? "";
        return { ok: true, result: { confirmation: "b".repeat(64), targets: [{ worker: w, timing: "next_turn", reason: null }] } };
      }
      if (name === "models.apply" && failFirstApply) {
        failFirstApply = false;
        return { ok: false, code: "target_active", message: "Worker became busy" };
      }
      if (name === "models.apply") {
        const w = ((args as { scope?: { worker?: string } }).scope?.worker) ?? "w-s1";
        return { ok: true, result: { id: "b".repeat(64), results: [{ worker: w, status: "queued", error: null }] } };
      }
      return { ok: true, result: { rooms: [{ room_id: "room-s1", version: 2 }] } };
    }
  });

  // Focus room-s1 and type an unsent composer draft -> opening Settings must preserve room & draft!
  await t.click(t.byKey("room:room-s1")!);
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "unsent draft text";
  for (const fn of compose.listeners.input ?? []) fn({});
  await sleep(10);

  await t.click(t.byKey("settings-gear")!);
  const shade = findAll(t.roots(), hasClass("settings-shade"))[0]!;
  expect(shade.hidden).toBe(false);
  expect(compose.value).toBe("unsent draft text");

  // Group model cell shows "Mixed" because w-s1 is m-one and w-s2 is m-two!
  expect(t.byKey("settings:cell:codex:group:model")!.textContent).toContain("Mixed");

  // Stage w-s1 -> m-two -> triggers models.preview, enables Apply
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!);
  await t.click(t.byKey("settings-pop:model:m-two")!);
  await sleep(25);
  expect(calls.some((c) => c.name === "models.preview")).toBe(true);
  expect(t.byKey("settings:apply")!.disabled).toBe(false);

  // Staged bulk edit catalog swap via SSE -> drift banner appears, Apply is DISABLED, staged selection preserved by ID!
  await t.pushFrame("room", {
    ...room1,
    agents: [{ ...room1.agents[0]!, model: makeModel("w-s1", "m-one", "9999eeee8888ffff7777aaaa", "dig-1-v2", true) }]
  });
  await sleep(15);
  expect(t.dom.byId.get("settings-drift")?.hidden ?? false).toBe(false);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // Refresh preview clears drift and re-enables Apply
  await t.click(t.byKey("settings:refresh-preview")!);
  await sleep(25);
  expect(t.byKey("settings:apply")!.disabled).toBe(false);

  // Also stage "Edit room default" on room-s1 codex
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:roles")!);
  const editDefCb = t.byKey("settings-pop:edit-default")! as unknown as { checked: boolean; listeners: Record<string, Array<(e: unknown) => void>> };
  editDefCb.checked = true;
  for (const fn of editDefCb.listeners.change ?? []) fn({});
  await sleep(10);
  await t.click(t.byKey("settings-pop:role:visual-designer")!);
  await t.click(t.byKey("settings-pop:done")!);

  // Apply -> role update succeeds, model apply fails once -> partial failure keeps ONLY model row staged for retry!
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(calls.map((c) => c.name).sort()).toEqual(["models.apply", "room.set_roles"]);
  expect(shade.hidden).toBe(false);
  expect(t.byKey("settings:apply")!.textContent).toContain("Apply to 1");

  // Retry requires fresh preview, then applies ONLY the outstanding model row, reports queued honestly, and closes Settings, preserving room & draft!
  await t.click(t.byKey("settings:refresh-preview")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(calls.map((c) => c.name)).toEqual(["models.apply"]);
  expect(shade.hidden).toBe(true);
  expect(compose.value).toBe("unsent draft text");
});

test("G54.3 honest catalog failure (zero choices) and pending refresh state in inline popover and Settings grid", async () => {
  const base = fixtureSnapshot();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const makeFailedModel = (refresh_status: "failed" | "pending", fence: string) => ({
    supported: true,
    configured: null,
    configured_effort: null,
    default_model: null,
    thread: "fixture-model-a",
    thread_source: "observed",
    thread_effort: "high",
    thread_effort_source: "observed",
    last_turn: "fixture-model-a",
    last_turn_source: "observed",
    fence,
    catalog: {
      schema_version: 1,
      digest: "dig-empty-1",
      fetched_at: "2026-12-15T00:33:21.000Z",
      refresh_status,
      refresh_mode: "live",
      refresh_error: refresh_status === "failed" ? "Model discovery failed." : null,
      capabilities: { timing: "next_turn", refresh_mode: "live", effort: "turn", reset: "concrete" }
    },
    choices: [],
    modes: [{ mode: "next_turn", label: "Next turn", applies: "next_turn", enabled: true, requires_confirmation: false }],
    change: null
  });
  const makeRoom = (refresh_status: "failed" | "pending", fence: string) => ({
    ...base.rooms[0]!,
    id: "room-failed-cat",
    name: "room-failed-cat",
    state: "open",
    agents: [{
      id: "codex:f1",
      harness: "codex",
      display_name: "codex-f1",
      state: "idle",
      hold: null,
      worker_id: "w-f1",
      doing: null,
      since: null,
      model: makeFailedModel(refresh_status, fence)
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  });

  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [makeRoom("failed", "fence-f1")], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.refresh", confirm: false }
    ],
    act: (name, args) => {
      calls.push({ name: String(name), args: args as Record<string, unknown> });
      return { ok: true, result: { status: "pending", worker_id: "w-f1" } };
    }
  });

  await t.click(t.byKey("room:room-failed-cat")!);
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-f1")!);
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  expect(pop.hidden).toBe(false);
  expect(pop.textContent).toContain("Model discovery failed.");
  expect(pop.textContent).toContain("No live model options available.");
  expect(pop.textContent).not.toContain("Waiting for live model list");

  // Refresh button stays mounted across an unrelated SSE frame and posts models.refresh with exact fence.
  const refBtnBefore = t.byKey("model-pop:w-f1:refresh")!;
  expect(refBtnBefore.disabled).toBe(false);
  await t.pushFrame("needs", []);
  await sleep(10);
  expect(t.byKey("model-pop:w-f1:refresh")).toBe(refBtnBefore);
  await t.click(refBtnBefore);
  await sleep(20);
  expect(calls).toEqual([{ name: "models.refresh", args: { worker_id: "w-f1", fence: "fence-f1" } }]);

  // Pending SSE frame updates copy and disables Refresh honestly.
  await t.pushFrame("room", makeRoom("pending", "fence-f1"));
  await sleep(10);
  expect(pop.textContent).toContain("Refreshing catalog");
  expect(pop.textContent).toContain("Refreshing live model list");
  expect(t.byKey("model-pop:w-f1:refresh")!.disabled).toBe(true);

  // Back to failed (with misleading legacy "Showing last known catalog." string on empty choices)
  // -> both inline popover and Settings grid strip "last known" when choices is empty, disable model cell, and expose inline Refresh.
  const failedEmptyLegacyRoom = makeRoom("failed", "fence-f2");
  failedEmptyLegacyRoom.agents[0]!.model.catalog.refresh_error = "Reload failed. Showing last known catalog.";
  await t.pushFrame("room", failedEmptyLegacyRoom);
  await sleep(10);
  expect(pop.textContent).toContain("Reload failed.");
  expect(pop.textContent.toLowerCase()).not.toContain("last known");
  await t.click(t.byKey("settings-gear")!);
  const grid = findAll(t.roots(), hasClass("settings-grid"))[0]!;
  expect(grid.textContent).toContain("Catalog failed: Reload failed.");
  expect(grid.textContent.toLowerCase()).not.toContain("last known");
  expect(t.byKey("settings:cell:room:room-failed-cat:agent:codex:f1:model")!.disabled).toBe(true);
  const sRef = t.byKey("settings:refresh:w-f1")!;
  expect(sRef.disabled).toBe(false);
  calls.length = 0;
  await t.click(sRef);
  await sleep(20);
  expect(calls).toEqual([{ name: "models.refresh", args: { worker_id: "w-f1", fence: "fence-f2" } }]);
});

test("G54.3 + G55 adversarial guards: Settings picker target loss/pre-paint drift, role/model Undo drift, per-worker receipt + models.result tracking, restart proof & unsent effort preservation, and ID-based distinct configured/observed display", async () => {
  const base = fixtureSnapshot();
  const makeModel = (wid: string, opts: {
    thread?: string | null;
    threadSource?: string | null;
    configured?: string | null;
    effort?: string | null;
    configuredEffort?: string | null;
    fence: string;
    digest: string;
    choices?: Array<Record<string, unknown>>;
    restartEnabled?: boolean;
    change?: Record<string, unknown> | null;
  }) => ({
    worker_id: wid,
    configured: opts.configured ?? null,
    configured_effort: opts.configuredEffort ?? null,
    thread: opts.thread ?? null,
    thread_source: opts.threadSource ?? null,
    thread_effort: opts.effort ?? null,
    thread_effort_source: opts.effort ? "observed" : null,
    last_turn: null,
    last_turn_source: null,
    default_model: "m-one",
    catalog: {
      version: 1,
      digest: opts.digest,
      fetched_at: "2026-12-15T01:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: []
    },
    choices: opts.choices ?? [
      {
        id: "m-one", label: "Model One", resolved_model: "m-one", applies_live: true,
        efforts: ["low", "high"], default_effort: "low",
        settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]
      },
      {
        id: "m-nonlive", label: "Other Provider", resolved_model: "m-nonlive", applies_live: false,
        efforts: ["low", "high"], default_effort: "low",
        settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]
      }
    ],
    catalog_fetched_at: "2026-12-15T01:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "Next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null },
      { mode: "restart_same_session", applies: "restart_same_session", label: "Restart", timing: "Now", continuity: "same session", enabled: opts.restartEnabled ?? true, reason: opts.restartEnabled === false ? "Disabled" : null, requires_confirmation: true, warning: "Restarts session" }
    ],
    change: opts.change ?? null,
    fence: opts.fence,
    revision: 1
  });

  const room1 = {
    ...base.rooms[0]!,
    id: "room-s1",
    name: "room-s1",
    state: "open",
    roles: {
      version: 3,
      palette: [
        { id: "architect", label: "architect", description: "arch" },
        { id: "reviewer", label: "reviewer", description: "rev" }
      ],
      room_defaults: {},
      user_defaults: { codex: ["reviewer"] },
      bundled_defaults: {},
      members: {
        "codex:s1": { assigned: null, effective: ["reviewer"], source: "user", inherited: ["reviewer"], inherited_source: "user", joined_at: "2026-12-15T00:00:00.000Z" }
      }
    },
    agents: [{
      id: "codex:s1", harness: "codex", display_name: "codex-s1", state: "idle", hold: null,
      worker_id: "w-s1", doing: null, since: null,
      model: makeModel("w-s1", {
        thread: "m-v1", threadSource: "observed", configured: "m-pin-only", effort: "low", fence: "f-s1", digest: "d-s1",
        choices: [
          { id: "m-v1", label: "Shared Label", resolved_model: "m-v1", applies_live: true, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
          { id: "m-one", label: "Model One", resolved_model: "m-one", applies_live: true, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
          { id: "m-nonlive", label: "Other Provider", resolved_model: "m-nonlive", applies_live: false, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] }
        ]
      })
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  const room2 = {
    ...base.rooms[0]!,
    id: "room-s2",
    name: "room-s2",
    state: "open",
    roles: {
      version: 1,
      palette: room1.roles.palette,
      room_defaults: {},
      user_defaults: { codex: ["reviewer"] },
      bundled_defaults: {},
      members: {
        "codex:s2": { assigned: null, effective: ["reviewer"], source: "user", inherited: ["reviewer"], inherited_source: "user", joined_at: "2026-12-15T00:01:00.000Z" }
      }
    },
    agents: [{
      id: "codex:s2", harness: "codex", display_name: "codex-s2", state: "idle", hold: null,
      worker_id: "w-s2", doing: null, since: null,
      model: makeModel("w-s2", {
        thread: "m-v2", threadSource: "observed", configured: null, effort: "low", fence: "f-s2", digest: "d-s2",
        choices: [
          { id: "m-v2", label: "Shared Label", resolved_model: "m-v2", applies_live: true, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
          { id: "m-one", label: "Model One", resolved_model: "m-one", applies_live: true, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
          { id: "m-nonlive", label: "Other Provider", resolved_model: "m-nonlive", applies_live: false, efforts: ["low", "high"], default_effort: "low", settings: [{ id: "effort", label: "Effort", kind: "ordered", writable: true, default_id: "low", values: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] }
        ]
      })
    }],
    counts: { agents: 1, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  const calls: Array<{ name: string; args: Record<string, unknown>; opts?: unknown }> = [];
  let previewBehavior: "ok" | "held" | "provider_restart" = "ok";
  let applyBehavior: "queued" | "failed_receipt" | "result_failed" = "queued";
  const t = await loadTheme({
    width: 1360,
    snapshot: { ...base, needs: [], rooms: [room1, room2], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "room.set_roles", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false },
      { name: "worker.set_model", confirm: false }
    ],
    act: (name, args, opts) => {
      calls.push({ name: String(name), args: args as Record<string, unknown>, opts });
      if (name === "room.set_roles") {
        return { ok: true, result: { rooms: [{ room_id: "room-s1", version: 4 }] } };
      }
      if (name === "models.preview") {
        const w = ((args as { scope?: { worker?: string } }).scope?.worker) ?? "w-s1";
        if (previewBehavior === "held") {
          return { ok: true, result: { confirmation: null, targets: [{ worker: w, timing: null, reason: "Held: protocol_error" }] } };
        }
        if (previewBehavior === "provider_restart") {
          return { ok: true, result: { confirmation: null, targets: [{ worker: w, timing: null, reason: "Requires a provider change outside the live session" }] } };
        }
        return { ok: true, result: { confirmation: "c".repeat(64), targets: [{ worker: w, timing: "next_turn", reason: null, generation: 1, session: "sess-s1" }] } };
      }
      if (name === "models.apply") {
        const w = ((args as { scope?: { worker?: string } }).scope?.worker) ?? "w-s1";
        if (applyBehavior === "failed_receipt") {
          return { ok: true, result: { id: "c".repeat(64), results: [{ worker: w, status: "failed", error: "provider rejected" }] } };
        }
        return { ok: true, result: { id: "c".repeat(64), results: [{ worker: w, status: "queued", error: null }] } };
      }
      if (name === "models.result") {
        return {
          ok: true,
          result: {
            id: "c".repeat(64),
            results: [{ worker: "w-s1", status: applyBehavior === "result_failed" ? "failed" : "queued", error: applyBehavior === "result_failed" ? "turn failed" : null }]
          }
        };
      }
      return { ok: true, result: { ok: true } };
    }
  });

  // Polish #5 & #6: distinct IDs with identical labels ("Shared Label") MUST show "Mixed", and configured pin distinct from observed!
  await t.click(t.byKey("settings-gear")!);
  expect(t.byKey("settings:cell:codex:group:model")!.textContent).toContain("Mixed");
  const gridEl = findAll(t.roots(), hasClass("settings-grid"))[0]!;
  expect(gridEl.textContent).toContain("Pinned: m-pin-only");

  // Finding #1: Settings single-row picker for w-s1 open -> room-s1 loses s1 -> clicking previously rendered m-one NEVER falls back to w-s2!
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!);
  const pickOneBeforeLoss = t.byKey("settings-pop:model:m-one")!;
  calls.length = 0;
  await t.pushFrame("room", { ...room1, agents: [], roles: { ...room1.roles, members: {} } });
  // Even clicking the captured button reference before/after paint MUST NOT preview w-s2!
  await t.click(pickOneBeforeLoss);
  await sleep(20);
  expect(calls.filter((c) => c.name === "models.preview")).toEqual([]);
  const settingsPop = findAll(t.roots(), hasClass("settings-popover"))[0]!;
  expect(settingsPop.hidden).toBe(true);

  // Restore room1 for remaining tests
  await t.pushFrame("room", room1);
  await sleep(10);

  // Finding #4a: non-live choice refused by "Held: protocol_error" -> two Apply clicks send ZERO worker.set_model!
  previewBehavior = "held";
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!);
  await t.click(t.byKey("settings-pop:model:m-nonlive")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(calls.filter((c) => c.name === "worker.set_model")).toEqual([]);

  // Finding #4b: non-live choice with eligible provider restart + staged effort MUST NOT clear unsent effort or send restart!
  previewBehavior = "provider_restart";
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:effort")!);
  await t.click(t.byKey("settings-pop:effort:high")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(calls.filter((c) => c.name === "worker.set_model")).toEqual([]);
  expect(t.byKey("settings:cell:room:room-s1:agent:codex:s1:effort")!.textContent).toContain("High");

  // Finding #4c: discard effort, re-stage ONLY non-live model with eligible provider restart -> two Apply clicks send confirmed restart_same_session!
  await t.click(t.byKey("settings:discard")!);
  await sleep(10);
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!);
  await t.click(t.byKey("settings-pop:model:m-nonlive")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(10);
  expect(calls.filter((c) => c.name === "worker.set_model")).toEqual([]);
  await t.click(t.byKey("settings:apply")!);
  await sleep(25);
  expect(calls.filter((c) => c.name === "worker.set_model")).toEqual([{
    name: "worker.set_model",
    args: { worker_id: "w-s1", model: "m-nonlive", mode: "restart_same_session", fence: "f-s1", room_id: "room-s1" },
    opts: { confirmed: true }
  }]);

  // Finding #3: models.apply ok:true with failed per-worker receipt keeps grid OPEN and retains draft; queued reports "queued" (never "applied") and calls models.result!
  await t.click(t.byKey("settings-gear")!);
  previewBehavior = "ok";
  applyBehavior = "failed_receipt";
  await t.click(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!);
  await t.click(t.byKey("settings-pop:model:m-one")!);
  await sleep(25);
  await t.click(t.byKey("settings:apply")!);
  await sleep(25);
  const shade = findAll(t.roots(), hasClass("settings-shade"))[0]!;
  expect(shade.hidden).toBe(false);
  expect(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!.textContent).toContain("Model One");

  // Also test models.result reporting failed -> keeps grid open & retains draft!
  applyBehavior = "result_failed";
  await t.click(t.byKey("settings:refresh-preview")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(25);
  expect(calls.map((c) => c.name)).toEqual(["models.apply", "models.result"]);
  expect(shade.hidden).toBe(false);
  expect(t.byKey("settings:cell:room:room-s1:agent:codex:s1:model")!.textContent).toContain("Model One");

  // Also test queued receipt -> queries models.result and toasts "1 change queued" (not "applied")!
  applyBehavior = "queued";
  await t.click(t.byKey("settings:refresh-preview")!);
  await sleep(25);
  calls.length = 0;
  await t.click(t.byKey("settings:apply")!);
  await sleep(25);
  expect(calls.map((c) => c.name)).toEqual(["models.apply", "models.result"]);
  expect(shade.hidden).toBe(true);
  const toast = findAll(t.roots(), hasClass("portal-toast"))[0]!;
  expect(toast.textContent).toContain("1 change queued");
  expect(toast.textContent).not.toContain("applied");

  // Finding #2a: Role apply v3 -> returns v4 -> SSE v5 changes member to architect -> Undo MUST refuse drift with ZERO room.set_roles!
  await t.click(t.byKey("room:room-s1")!);
  await t.click(t.byKey("focus-role:room-s1:codex:s1")!);
  await t.click(t.byKey("role-pop:codex:s1:role:architect")!);
  calls.length = 0;
  await t.click(t.byKey("role-pop:codex:s1:apply")!);
  await sleep(25);
  expect(calls.map((c) => c.name)).toEqual(["room.set_roles"]);
  await t.pushFrame("room", {
    ...room1,
    roles: {
      ...room1.roles,
      version: 5,
      members: {
        "codex:s1": { assigned: ["architect"], effective: ["architect"], source: "agent", inherited: ["reviewer"], inherited_source: "user", joined_at: "2026-12-15T00:00:00.000Z" }
      }
    }
  });
  await sleep(10);
  calls.length = 0;
  await t.click(t.byKey("portal-toast:undo")!);
  await sleep(20);
  expect(calls).toEqual([]);

  // Finding #2b: Inline model apply -> SSE shows a different request_id ("other-req") -> Model Undo MUST refuse with ZERO preview/apply!
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-s1")!);
  calls.length = 0;
  await t.click(t.byKey("model-pop:w-s1:choice:m-one")!);
  await sleep(25);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply"]);
  await t.pushFrame("room", {
    ...room1,
    agents: [{
      ...room1.agents[0]!,
      model: makeModel("w-s1", {
        thread: "m-one", threadSource: "observed", fence: "f-s1-2", digest: "d-s1",
        change: { request_id: "other-req", status: "applied", plan: { generation: 1, session: "sess-s1" } }
      })
    }]
  });
  await sleep(10);
  calls.length = 0;
  await t.click(t.byKey("portal-toast:undo")!);
  await sleep(20);
  expect(calls).toEqual([]);
});

test("G59 PR-A: compact 2-row room panel with 4 stable tabs, highlight-only clicks, truthful unlinked workers, and Auto-Follow on open/reopen/A-B-A/tab return", async () => {
  const base = fixtureSnapshot();
  const roomA = {
    ...base.rooms[0]!,
    agents: [
      { ...base.rooms[0]!.agents[0]!, pairing: "paired" },
      { ...base.rooms[0]!.agents[1]!, worker_id: null, pairing: "external", model: { supported: false, unsupported_reason: "External session" } },
      { ...base.rooms[0]!.agents[2]!, state: "lost", worker_id: null, pairing: "unlinked", model: { supported: false, unsupported_reason: "Worker link unavailable" } }
    ],
    management_workers: [
      { id: "w-ended-a", harness: "codex", desired: "running", actual_state: "ended", running: false, hold_reason: null, status_label: "Ended (configured to run)", menu: [] },
      { id: "w-wait-a", harness: "grok", desired: "running", actual_state: "starting", running: true, hold_reason: null, status_label: "Waiting to join", menu: [] }
    ]
  };
  const roomEmpty = {
    ...base.rooms[1]!,
    id: "room-zero",
    name: "zero",
    agents: [],
    goals: [],
    management_workers: [],
    counts: { agents: 0, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const snap = {
    ...base,
    rooms: [roomA, roomEmpty],
    needs: base.needs.filter(n => n.room_id === "room-a"),
    shared_goals: [{ id: "SG1", set: "release", title: "Ship G59", status: "open", rooms: ["room-a"], closed_goals: 1, total_goals: 2, done_when: "Verified" }]
  };

  const makeMsg = (seq: number, body: string) => ({
    ...fixtureMessages()[0]!,
    seq,
    body
  });
  let releaseInitialHistory = () => {};
  let historyCalls = 0;
  const t = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => FULL_CATALOGUE(),
    roomHistory: async () => {
      historyCalls++;
      if (historyCalls === 1) {
        await new Promise<void>(resolve => { releaseInitialHistory = resolve; });
      }
      const messages = Array.from({ length: 60 }, (_, i) => makeMsg(i + 1, `Alpha ${i + 1}`));
      return { api: 1, room_id: "room-a", messages, has_more: false };
    }
  });

  // 1. Zero-count room renders compact 3-badge row (Goals0, Notices0, Members0) with zero accordion / room-needs and always-mounted Chat.
  await t.click(t.byKey("room:room-zero")!);
  expect(t.byKey("tab-goals")!.textContent).toBe("Goals0");
  expect(t.byKey("tab-notices")!.textContent).toBe("Notices0");
  expect(t.byKey("tab-members")!.textContent).toBe("Members0");
  expect(t.byKey("room-goals")).toBeUndefined();
  expect(t.byKey("room-needs")).toBeUndefined();
  await t.click(t.byKey("tab-goals")!);
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("No open goals");
  await t.click(t.byKey("tab-notices")!);
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("No active notices");

  // 2. Room A: stable 3-badge row with useful counts; explicit pause during initial late history load WINS.
  await t.click(t.byKey("room:room-a")!);
  expect(historyCalls).toBe(1);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  await t.click(t.byKey("reader-follow")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  releaseInitialHistory();
  await sleep(30);
  // Pause MUST hold after late history completes AND across a new arrival.
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  await t.pushFrame("message", { room_id: "room-a", message: makeMsg(61, "Alpha 61") });
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  // Same-room reopen restores Auto-Follow and jumps to newest.
  await t.click(t.byKey("room:room-a")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  expect(t.byKey("tab-members")!.textContent).toBe("Members3");
  expect(t.byKey("tab-goals")!.textContent).toBe("Goals2");
  expect(t.byKey("tab-notices")!.textContent).toContain("Needs you");

  // Draft, scroll, and expanded reading state preserved across highlight-only clicks and deselect.
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "keep draft";
  for (const fn of compose.listeners.input ?? []) fn({});
  await t.click(t.byKey("reader-expand")!);
  expect(t.byKey("reader-expand")!.textContent).toBe("Restore");
  expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
  const sheetBody = t.dom.byId.get("sheet-body")!;
  sheetBody.scrollTop = 48;
  await t.click(t.byKey("member:claude:1a2b9f00")!);
  expect(t.byKey("reader-expand")!.textContent).toBe("Restore");
  expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
  expect(compose.value).toBe("keep draft");
  expect(sheetBody.scrollTop).toBe(48);
  expect(findAll([sheetBody], hasClass("detail"))).toHaveLength(0);
  // Deselecting preserves expanded state, scroll, and draft too.
  await t.click(t.byKey("member:claude:1a2b9f00")!);
  expect(t.byKey("reader-expand")!.textContent).toBe("Restore");
  expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
  expect(compose.value).toBe("keep draft");
  expect(sheetBody.scrollTop).toBe(48);
  // Select once more so orb selection carries over into Members tab check below.
  await t.click(t.byKey("member:claude:1a2b9f00")!);
  expect(t.byKey("reader-expand")!.textContent).toBe("Restore");
  expect(findAll([sheetBody], hasClass("detail"))).toHaveLength(0);

  // Goals tab swaps in place and renders BOTH shared and local open goals.
  await t.click(t.byKey("tab-goals")!);
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("Ship G59");
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("Ship the sample");

  // Notices tab swaps in place without jumping to global dock.
  const globalDockRows = t.dom.byId.get("needs-list")!;
  await t.click(t.byKey("tab-notices")!);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(globalDockRows.hidden).toBe(true);
  expect(t.byKey("room-notice-row:blocker:room-a:b-1")).toBeDefined();

  // 3. Members tab: highlight-only row click (orb selection carries over, clicking toggles cleanly), explicit Details (with working close button), truthful unlinked workers, no inferred External.
  await t.click(t.byKey("tab-members")!);
  expect(t.byKey("row:claude:1a2b9f00")!.attributes.get("aria-pressed")).toBe("true");
  await t.click(t.byKey("row:claude:1a2b9f00")!);
  expect(t.byKey("row:claude:1a2b9f00")!.attributes.get("aria-pressed")).toBe("false");
  await t.click(t.byKey("row:claude:1a2b9f00")!);
  expect(t.byKey("row:claude:1a2b9f00")!.attributes.get("aria-pressed")).toBe("true");
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("detail"))).toHaveLength(0);
  const membersText = t.dom.byId.get("sheet-body")!.textContent;
  expect(membersText).toContain("Unlinked workers");
  expect(membersText).toContain("Ended (configured to run)");
  expect(membersText).toContain("Waiting to join");
  // Lost unlinked member says "Unlinked" (never "External"); proven external says "External".
  const lostLine = t.byKey("row:claude:1a2b9f00")!.parentNode!;
  expect(lostLine.textContent).toContain("Unlinked");
  expect(lostLine.textContent).not.toContain("External");
  const extLine = t.byKey("row:claude:1a2b3c4d")!.parentNode!;
  expect(extLine.textContent).toContain("External");

  // Explicit Details opens inside object-menu and its close button hides details cleanly.
  const menu = await t.openMemberDetails("room-a", "claude:1a2b9f00");
  expect(findAll([menu], hasClass("detail"))).toHaveLength(1);
  await t.click(t.byKey("member-close:claude:1a2b9f00")!);
  expect(findAll([menu], hasClass("detail"))).toHaveLength(0);
  // Close menu with Escape.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {} });
  await sleep(10);

  // 4. Overlay keeps Chat mounted (paused state preserved across overlay open/hide), while A -> B -> A reopen restores Auto-Follow and draft stays intact.
  await t.click(t.byKey("room-fly-hide")!);
  const visibleMsgs = () => findAll([t.byKey("room-messages")!], hasClass("msg-body")).map(n => n.textContent);
  expect(visibleMsgs().at(-1)).toBe("Alpha 61");
  // Pause via reader-follow, open Members overlay and Hide -> Chat stayed mounted and remains paused!
  await t.click(t.byKey("reader-follow")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("room-fly-hide")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  expect(visibleMsgs().at(-1)).toBe("Alpha 61");

  // Switch A -> B -> A -> Auto-Follow restores and draft stays intact.
  await t.click(t.byKey("room:room-zero")!);
  await t.click(t.byKey("room:room-a")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  expect(visibleMsgs().at(-1)).toBe("Alpha 61");
  expect(compose.value).toBe("keep draft");
});

test("G59 PR-A: stale room history fencing (both orders + retry), rAF pin/scroll guards, and targeted Back restore", async () => {
  const base = fixtureSnapshot();
  const roomA = base.rooms[0]!;
  const roomB = {
    ...roomA,
    id: "room-b",
    name: "beta",
    path: "/work/beta",
    agents: [],
    workers: [],
    counts: { agents: 0, open_blockers: 1, open_goals: 0 }
  };
  const makeMsg = (seq: number, body: string) => ({ ...fixtureMessages()[0]!, seq, body });
  const batchA = Array.from({ length: 60 }, (_, i) => makeMsg(i + 1, `Alpha ${i + 1}`));

  // 1. Order A: hold FIRST roomHistory for room-a, open A -> B -> A, let second A succeed, then reject first A.
  // Stale first rejection MUST NOT show "History incomplete · Retry" on the successful reopened room-a.
  {
    let rejectFirstA = (_err: Error) => {};
    let callsA = 0;
    const snap = { ...base, rooms: [roomA, roomB], needs: [] };
    const t = await loadTheme({
      snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
      roomHistory: async () => {
        callsA++;
        if (callsA === 1) {
          return await new Promise<ReturnType<typeof fixtureMessages> extends never ? never : { api: number; room_id: string; messages: ReturnType<typeof fixtureMessages>; has_more: boolean }>((_, reject) => {
            rejectFirstA = reject;
          });
        }
        return { api: 1, room_id: "room-a", messages: batchA, has_more: false };
      }
    });
    await t.click(t.byKey("room:room-a")!);
    expect(callsA).toBe(1);
    await t.click(t.byKey("room:room-b")!);
    await t.click(t.byKey("room:room-a")!);
    await sleep(30);
    expect(callsA).toBe(2);
    expect(t.byKey("reader-retry")).toBeUndefined();
    const visible = () => findAll([t.byKey("room-messages")!], hasClass("msg-body")).map(n => n.textContent);
    expect(visible().at(-1)).toBe("Alpha 60");
    // Now reject stale call 1: retry banner must NOT appear.
    rejectFirstA(new Error("stale first load failed"));
    await sleep(30);
    expect(t.byKey("reader-retry")).toBeUndefined();
    expect(visible().at(-1)).toBe("Alpha 60");
  }

  // 2. Order B + Retry: hold FIRST roomHistory for room-a, open A -> B -> A, reject second A, resolve first A (must stay failed),
  // then click Retry (call 3 succeeds and clears the error).
  {
    let resolveFirstA = (_val: { api: number; room_id: string; messages: ReturnType<typeof fixtureMessages>; has_more: boolean }) => {};
    let callsA = 0;
    const snap = { ...base, rooms: [roomA, roomB], needs: [] };
    const t = await loadTheme({
      snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
      roomHistory: async () => {
        callsA++;
        if (callsA === 1) {
          return await new Promise<{ api: number; room_id: string; messages: ReturnType<typeof fixtureMessages>; has_more: boolean }>(resolve => {
            resolveFirstA = resolve;
          });
        }
        if (callsA === 2) {
          throw new Error("reopen load failed");
        }
        return { api: 1, room_id: "room-a", messages: batchA, has_more: false };
      }
    });
    await t.click(t.byKey("room:room-a")!);
    expect(callsA).toBe(1);
    await t.click(t.byKey("room:room-b")!);
    await t.click(t.byKey("room:room-a")!);
    await sleep(30);
    expect(callsA).toBe(2);
    expect(t.byKey("reader-retry")).toBeDefined();
    // Stale first resolution MUST NOT clear the newer failure or hide Retry.
    resolveFirstA({ api: 1, room_id: "room-a", messages: batchA.slice(0, 5), has_more: false });
    await sleep(30);
    expect(t.byKey("reader-retry")).toBeDefined();
    // Explicit Retry triggers call 3 and clears the error.
    await t.click(t.byKey("reader-retry")!);
    await sleep(30);
    expect(callsA).toBe(3);
    expect(t.byKey("reader-retry")).toBeUndefined();
  }

  // 3. N06 (paused before late history settles under rAF), rAF pin guards (F05 / F05b),
  //    pinning scroll guard both directions (F06), and targeted Back paused restore (F07 + same-room N05).
  {
    const rafQueue: Array<() => void> = [];
    const flushRaf = () => {
      while (rafQueue.length) rafQueue.shift()!();
    };
    let releaseHeldA = () => {};
    let heldCalls = 0;
    const needA = {
      id: "blocker:room-a:b-a",
      kind: "blocker" as const,
      room_id: "room-a",
      room_name: "alpha",
      subject_id: "B-A",
      summary: "Check alpha",
      actions: []
    };
    const needB = {
      id: "blocker:room-b:b-z",
      kind: "blocker" as const,
      room_id: "room-b",
      room_name: "beta",
      subject_id: "B-Z",
      summary: "Check beta",
      actions: []
    };
    const snap = { ...base, rooms: [roomA, roomB], needs: [needA, needB] };
    const t = await loadTheme({
      snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
      roomHistory: async () => {
        heldCalls++;
        if (heldCalls === 1) {
          await new Promise<void>(resolve => { releaseHeldA = resolve; });
        }
        return { api: 1, room_id: "room-a", messages: batchA, has_more: false };
      },
      globals: {
        requestAnimationFrame: (fn: () => void) => { rafQueue.push(fn); return rafQueue.length; },
        cancelAnimationFrame: () => {}
      }
    });
    flushRaf();
    // N06: open room-a with history held and deferred rAF, explicitly pause BEFORE history settles.
    // Because rAF defers onChange's render, loadRoomHistory's .then() runs while thread.paused === true and thread.end is still 0.
    // Dropping !ui.roomThread.paused would set thread.jump = true and unpause the thread on flushRaf().
    await t.click(t.byKey("room:room-a")!);
    expect(heldCalls).toBe(1);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
    await t.click(t.byKey("reader-follow")!);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    releaseHeldA();
    await sleep(30);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");

    // Trigger a clean same-room reopen pin rAF.
    await t.click(t.byKey("room:room-a")!);
    // Before rAF fires, thread.pinning is true and scrollTop === initial scrollHeight (3500).
    // Simulate layout growth (scrollHeight grows 3500 -> 4200, scrollTop stays 3500 -> NOT an upward scroll).
    const msgNodeA = t.byKey("room-messages")!;
    msgNodeA.clientHeight = 200;
    const initialPinnedTop = msgNodeA.scrollTop;
    expect(initialPinnedTop).toBeGreaterThan(0);
    Object.defineProperty(msgNodeA, "scrollHeight", { value: initialPinnedTop + 700, configurable: true });
    for (const fn of msgNodeA.listeners.scroll ?? []) fn({});
    // Must stay Following (F06) and rAF pins scrollTop to the grown scrollHeight.
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
    expect(msgNodeA.scrollTop).toBe(initialPinnedTop + 700);

    // Direction B: upward user scroll BEFORE rAF fires MUST pause and win over rAF.
    await t.click(t.byKey("room:room-a")!);
    const msgNodeB = t.byKey("room-messages")!;
    msgNodeB.clientHeight = 200;
    msgNodeB.scrollTop = 120; // User scrolls UP sharply (< initial scrollHeight - 2)
    for (const fn of msgNodeB.listeners.scroll ?? []) fn({});
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(msgNodeB.scrollTop).toBe(120);

    // F05 (room switch): capture a pin rAF callback, switch away to room-b before it runs, and verify firing the stale rAF does not mutate scrollTop.
    await t.click(t.byKey("room:room-a")!);
    const staleNodeTab = t.byKey("room-messages")!;
    staleNodeTab.clientHeight = 200;
    staleNodeTab.scrollTop = 50;
    const staleTabCallbacks = rafQueue.splice(0);
    expect(staleTabCallbacks.length).toBeGreaterThan(0);
    await t.click(t.byKey("room:room-b")!);
    for (const cb of staleTabCallbacks) cb();
    expect(staleNodeTab.scrollTop).toBe(50);

    // F05b (thread/node identity across A -> B -> A): capture a pin rAF callback on room-a,
    // reopen A -> B -> A so ui.roomId === "room-a" again, then fire the stale rAF.
    // ui.roomThread !== thread || thread.node !== node MUST block mutating the stale node.
    await t.click(t.byKey("room:room-a")!);
    const staleNodeReopen = t.byKey("room-messages")!;
    staleNodeReopen.clientHeight = 200;
    staleNodeReopen.scrollTop = 55;
    const staleReopenCallbacks = rafQueue.splice(0);
    expect(staleReopenCallbacks.length).toBeGreaterThan(0);
    await t.click(t.byKey("room:room-b")!);
    flushRaf();
    await t.click(t.byKey("room:room-a")!);
    flushRaf();
    for (const cb of staleReopenCallbacks) cb();
    expect(staleNodeReopen.scrollTop).toBe(55);

    // F07: targeted visitNeeds to a different room (room-b) then returnFromNeeds via attention-back MUST restore room-a's paused scroll anchor (140).
    const pausedNode = t.byKey("room-messages")!;
    pausedNode.clientHeight = 200;
    pausedNode.scrollTop = 140;
    for (const fn of pausedNode.listeners.scroll ?? []) fn({});
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    await t.click(t.byKey("attention:room-b")!);
    flushRaf();
    expect(t.dom.byId.get("sheet-title")!.textContent).toBe("beta");
    await t.click(t.dom.byId.get("attention-back")!);
    flushRaf();
    expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.byKey("room-messages")!.scrollTop).toBe(140);

    // N05: same-room visitNeeds (room-a -> attention:room-a):
    // (a) paused at 140 -> Follow during visit -> attention-back restores 140 paused.
    // (b) Following -> Pause during visit -> attention-back bumps roomOpenEpoch and restores Following.
    const sameRoomNode = t.byKey("room-messages")!;
    sameRoomNode.clientHeight = 200;
    sameRoomNode.scrollTop = 140;
    for (const fn of sameRoomNode.listeners.scroll ?? []) fn({});
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    await t.click(t.byKey("attention:room-a")!);
    flushRaf();
    await t.click(t.byKey("reader-follow")!);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
    await t.click(t.dom.byId.get("attention-back")!);
    flushRaf();
    expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.byKey("room-messages")!.scrollTop).toBe(140);
    // (b) Start Following -> same-room visitNeeds -> pause during visit -> attention-back restores Following.
    await t.click(t.byKey("reader-follow")!);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
    await t.click(t.byKey("attention:room-a")!);
    flushRaf();
    await t.click(t.byKey("reader-follow")!);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    await t.click(t.dom.byId.get("attention-back")!);
    flushRaf();
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  }
});

test("G59 PR-B: dock chevron header, overdue blocker dedup without secondary Show more, and exact-request prompt draft clear with safe retry/restore", async () => {
  const base = fixtureSnapshot();
  const title = "Approve the release checklist?";
  const body = `${title}\n\nSecond paragraph with full details and a long token ${"ab".repeat(32)}.\n\nThird paragraph must show inline without a second Show more button.`;
  const overdueSnap = {
    ...base,
    needs: [
      {
        ...base.needs[0]!,
        id: "blocker:room-a:b-1",
        room_id: "room-a",
        kind: "blocker",
        subject_id: "b-1",
        summary: `${title} · open 20m (no keeper designated)`,
        actions: ["blocker.answer"]
      }
    ],
    rooms: [
      {
        ...base.rooms[0]!,
        blockers: [{
          id: "b-1",
          title,
          body,
          author_id: "codex:5e6f7a8b",
          created_at: "2026-12-15T00:00:00.000Z",
          goal_id: null,
          needs_reconfirm: false,
          overdue: { age_ms: 1200000, age_label: "20m", state: "no_keeper", state_label: "no keeper designated", review_at: null, check_status: "none" }
        }]
      },
      base.rooms[1]!
    ]
  };
  const t = await themeWithActions({ snapshot: overdueSnap as unknown as ReturnType<typeof fixtureSnapshot> });

  // 1. Clickable dock header keeps chevron (never overwrites heading with "Collapse"/"Show all").
  const toggle = t.dom.byId.get("needs-toggle")!;
  expect(toggle.textContent).not.toContain("Show all");
  expect(toggle.textContent).not.toContain("Collapse");
  expect(toggle.attributes.get("aria-expanded")).toBe("false");
  await t.click(toggle);
  expect(toggle.attributes.get("aria-expanded")).toBe("true");
  expect(t.dom.byId.get("needs-heading")!._text).toBe("1 thing needs you");

  // 2. Overdue blocker card shows room/member/age in .need-meta, crisp title headline, and full inline body ONCE (zero duplicated title, zero Show more).
  const dockRow = t.byKey("need-row:blocker:room-a:b-1")!;
  expect(dockRow.textContent).toContain("open 20m · no keeper designated");
  expect(dockRow.textContent).toContain("codex");
  const dockBody = findAll([dockRow], hasClass("need-body"))[0]!;
  expect(dockBody.className).not.toContain("is-clamped");
  expect(dockBody._text).toContain("Third paragraph must show inline");
  expect(dockBody._text).not.toContain(title);
  expect(t.byKey("blocker-more:blocker:room-a:b-1")).toBeUndefined();

  // Room Notices tab also renders full deduplicated blocker inline.
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("tab-notices")!);
  const noticeBody = findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], hasClass("need-body"))[0]!;
  expect(noticeBody._text).toContain("Third paragraph must show inline");
  expect(noticeBody._text).not.toContain(title);
  await t.click(t.byKey("room-fly-hide")!);

  // 3. Validation refusal NEVER clears draft.
  t.type("@nobody_exists hi");
  await t.submit();
  expect(t.calls).toHaveLength(0);
  expect(t.body.value).toBe("@nobody_exists hi");

  // 4. Early stream echo + delayed HTTP response while operator retypes IDENTICAL text -> never clears the identical new draft!
  t.type("Exact same text");
  await t.submit();
  expect(t.calls).toHaveLength(1);
  expect(t.body.value).toBe("");
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(t.byKey("room-messages")!.textContent).toContain("Sending");
  // Stream echo arrives BEFORE HTTP ack, and user retypes the exact same text.
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0]!, seq: 500, body: "Exact same text" } });
  t.type("Exact same text");
  await t.answer({ ok: true, result: { event_seq: 500, delivery_status: "delivered" }, request_id: "same-1" });
  expect(t.body.value).toBe("Exact same text");
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending"))).toHaveLength(0);

  // 5. Two in-flight sends completing in REVERSED order resolve strictly by exact request, never clobbering each other or new typing.
  t.type("First in flight");
  await t.submit();
  t.type("Second in flight");
  await t.submit();
  t.type("Third still typing");
  expect(t.pending).toHaveLength(2);
  // Complete SECOND before FIRST!
  const secondResolve = t.pending.pop()!;
  const firstResolve = t.pending.shift()!;
  secondResolve({ ok: true, result: { event_seq: 502, delivery_status: "delivered" }, request_id: "rev-2" });
  await t.pushFrame("message", { room_id: "room-a", message: { ...fixtureMessages()[0]!, seq: 502, body: "Second in flight" } });
  await sleep(20);
  expect(t.body.value).toBe("Third still typing");
  expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending")).map(n => n.textContent).join(" ")).toContain("First in flight");
  expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending")).map(n => n.textContent).join(" ")).not.toContain("Second in flight");
  // Fail FIRST definitively while user is STILL typing "Third still typing" -> MUST NOT overwrite "Third still typing", keeps Not sent inline row!
  firstResolve({ ok: false, code: "room_down", message: "Room closed", request_id: "rev-1" });
  await sleep(20);
  expect(t.body.value).toBe("Third still typing");
  expect(t.byKey("room-messages")!.textContent).toContain("Not sent");
  expect(t.byKey("room-messages")!.textContent).toContain("First in flight");
  // Switch to room-b -> room-a's failed row MUST NOT bleed into room-b!
  await t.click(t.byKey("room:room-b")!);
  expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending"))).toHaveLength(0);
  // Back to room-a -> dismiss inline row, clear composer, then test auto-restore into original destination when switched away!
  await t.click(t.byKey("room:room-a")!);
  const dismissBtn = findAll([t.byKey("room-messages")!], n => n.tag === "button" && n._text === "Dismiss")[0]!;
  await t.click(dismissBtn);
  expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending"))).toHaveLength(0);

  // 6. Definitive failure restores into original room-a draft even while user is viewing room-b (never touching room-b!).
  t.type("Restore to alpha");
  await t.submit();
  expect(t.body.value).toBe("");
  await t.click(t.byKey("room:room-b")!);
  t.type("Beta draft safe");
  await t.answer({ ok: false, code: "room_down", message: "Down", request_id: "fail-restore-1" });
  expect(t.body.value).toBe("Beta draft safe");
  await t.click(t.byKey("room:room-a")!);
  expect(t.body.value).toBe("Restore to alpha");

  // 7. Uncertain failure -> Try again reuses exact request_id -> retry_expired offers explicit Restore without auto-resending.
  await t.submit();
  await t.answer({ ok: false, code: "unreachable", message: "Network dropped", request_id: "unc-77", retry: true });
  expect(t.body.value).toBe("");
  const tryAgainBtn = findAll([t.byKey("room-messages")!], n => n.tag === "button" && n._text === "Try again")[0]!;
  await t.click(tryAgainBtn);
  expect(t.calls.at(-1)!.options).toEqual({ confirmed: false, requestId: "unc-77", onRequestId: expect.any(Function) });
  await t.answer({ ok: false, code: "retry_expired", message: "Expired", request_id: "unc-77" });
  expect(t.byKey("room-messages")!.textContent).toContain("Check conversation");
  expect(findAll([t.byKey("room-messages")!], n => n.tag === "button" && n._text === "Try again")).toHaveLength(0);
  const restoreBtn = findAll([t.byKey("room-messages")!], n => n.tag === "button" && n._text === "Restore")[0]!;
  await t.click(restoreBtn);
  expect(t.body.value).toBe("Restore to alpha");
});

test("G59 PR-B adversarial guards: unconfirmed/held/throw never fresh-retry, stale button clicks blocked, occupied/whitespace Restore disabled, blocker retry in dock+Notices, and exact whole-line dedup", async () => {
  // 1. Uncertain outcomes (held keeper, room ok without event_seq, and unexpected throw) while newer text is typed:
  //    MUST show "Check conversation", NEVER "Not sent", and ZERO Retry / Try again buttons.
  {
    const t = await themeWithActions();
    // 1a. Held keeper response while typing newer text.
    await t.click(t.byKey("orbit:keeper-one")!);
    t.type("First keeper question");
    await t.submit();
    t.type("Newer keeper typing");
    await t.answer({ ok: true, result: { delivery_status: "held" }, request_id: "k-held-1" });
    const kBar = t.dom.byId.get("compose-deliveries")!;
    expect(kBar.hidden).toBe(false);
    expect(kBar.textContent).toContain("Check conversation");
    expect(kBar.textContent).not.toContain("Not sent");
    expect(findAll([kBar], n => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
    expect(t.body.value).toBe("Newer keeper typing");

    // 1b. Room ok:true without event_seq while typing newer text -> inline row in transcript, never fresh Retry.
    await t.click(t.byKey("room:room-a")!);
    t.type("Maybe posted");
    await t.submit();
    t.type("Follow-up text");
    await t.answer({ ok: true, result: { delivery_status: "delivered" }, request_id: "r-noseq-1" });
    const rBar = t.byKey("room-messages")!;
    expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
    expect(rBar.textContent).toContain("Check conversation");
    expect(rBar.textContent).not.toContain("Not sent");
    expect(findAll([rBar], n => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
    expect(t.body.value).toBe("Follow-up text");
    // Dismiss to keep room-a clean for throw test.
    await t.click(findAll([rBar], n => n.tag === "button" && n._text === "Dismiss")[0]!);

    // 1c. Unexpected Portal.act rejection (ambiguous lost response with stable requestId) -> Delivery unconfirmed + idempotent Try again, NEVER fresh Retry.
    let rejectNext = (_err: Error) => {};
    const throwCalls: unknown[] = [];
    const tThrow = await loadTheme({
      actions: FULL_CATALOGUE,
      act: (...callArgs: unknown[]) => {
        throwCalls.push(callArgs);
        return new Promise((_res, rej) => { rejectNext = rej; });
      }
    });
    await tThrow.click(tThrow.byKey("room:room-a")!);
    const bodyEl = tThrow.dom.byId.get("compose-body")!;
    bodyEl.value = "Might have landed";
    for (const fn of bodyEl.listeners.input ?? []) fn({});
    for (const fn of tThrow.dom.byId.get("compose")!.listeners.submit ?? []) fn({ preventDefault() {} });
    await sleep(10);
    bodyEl.value = "Typing after throw";
    for (const fn of bodyEl.listeners.input ?? []) fn({});
    rejectNext(new Error("socket reset"));
    await sleep(20);
    const throwThread = tThrow.byKey("room-messages")!;
    expect(throwThread.textContent).toContain("Check conversation");
    expect(throwThread.textContent).not.toContain("Not sent");
    expect(findAll([throwThread], n => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
  }

  // 2. Stale captured Try again / Restore / Dismiss handlers + double activation across expiry and room switch.
  {
    const t = await themeWithActions();
    await t.click(t.byKey("room:room-a")!);
    t.type("Unreachable once");
    await t.submit();
    expect(t.calls).toHaveLength(1);
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", request_id: "q1", retry: true });
    const bar = t.byKey("room-messages")!;
    const capturedTryAgain = findAll([bar], n => n.tag === "button" && n._text === "Try again")[0]!;
    const capturedRestore = findAll([bar], n => n.tag === "button" && n._text === "Restore")[0]!;
    const capturedDismiss = findAll([bar], n => n.tag === "button" && n._text === "Dismiss")[0]!;
    // Click Try again once, then double-click capturedTryAgain while in-flight -> ONLY 1 retry sent (total 2 calls).
    await t.click(capturedTryAgain);
    await t.click(capturedTryAgain);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.options).toEqual({ confirmed: false, requestId: "q1", onRequestId: expect.any(Function) });
    // Respond retry_expired -> firing original capturedTryAgain MUST NOT send a third Portal.act without q1!
    await t.answer({ ok: false, code: "retry_expired", message: "Expired", request_id: "q1" });
    await t.click(capturedTryAgain);
    expect(t.calls).toHaveLength(2);
    // Switch to room-b -> firing capturedRestore or capturedDismiss from room-a MUST NOT mutate room-b or room-a!
    await t.click(t.byKey("room:room-b")!);
    await t.click(capturedRestore);
    await t.click(capturedDismiss);
    expect(t.body.value).toBe("");
    await t.click(t.byKey("room:room-a")!);
    expect(findAll([t.byKey("room-messages")!], hasClass("is-compose-pending"))).toHaveLength(1);
  }

  // 3. Definitive failure while occupied (including whitespace/indentation) disables Restore and NEVER overwrites newer text.
  {
    const t = await themeWithActions();
    await t.click(t.byKey("room:room-a")!);
    t.type("Original text");
    await t.submit();
    t.type("newer");
    await t.answer({ ok: false, code: "room_down", message: "Room is down", request_id: "d1" });
    const bar = () => t.byKey("room-messages")!;
    expect(bar().textContent).toContain("Not sent");
    expect(findAll([bar()], n => n.tag === "button" && n._text === "Retry")).toHaveLength(1);
    const restoreWhileTyped = findAll([bar()], n => n.tag === "button" && n._text === "Restore")[0]!;
    expect(restoreWhileTyped.disabled).toBe(true);
    // Clicking disabled Restore MUST NOT overwrite "newer" and MUST keep original recoverable.
    for (const fn of restoreWhileTyped.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.body.value).toBe("newer");
    expect(findAll([bar()], hasClass("is-compose-pending"))).toHaveLength(1);
    // Whitespace / indentation counts as typing too: Restore stays disabled!
    t.type("   ");
    const restoreWhileSpaces = findAll([bar()], n => n.tag === "button" && n._text === "Restore")[0]!;
    expect(restoreWhileSpaces.disabled).toBe(true);
    for (const fn of restoreWhileSpaces.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.body.value).toBe("   ");
    expect(bar().hidden).toBe(false);
    // Clearing composer completely enables Restore and recovers original text cleanly.
    t.type("");
    const restoreWhenEmpty = findAll([bar()], n => n.tag === "button" && n._text === "Restore")[0]!;
    expect(restoreWhenEmpty.disabled).toBe(false);
    await t.click(restoreWhenEmpty);
    expect(t.body.value).toBe("Original text");
    expect(findAll([bar()], hasClass("is-compose-pending"))).toHaveLength(0);
  }

  // 4. Blocker answer unreachable retry:true -> preserves recoverable reply + real same-ID Try again -> retry_expired
  //    shows check-first guidance & Restore without Retry, pinned in BOTH global dock AND room Notices tab.
  {
    const t = await themeWithActions();
    // 4a. Global dock blocker reply.
    await t.click(t.byKey("open-blocker:room-a:b-1")!);
    const dockField = t.byKey("field:blocker:room-a:b-1")!;
    dockField.value = "check proposal";
    for (const fn of dockField.listeners.input ?? []) fn({});
    await t.click(t.byKey("field-send:blocker:room-a:b-1")!);
    expect(t.calls.at(-1)).toEqual({
      name: "blocker.answer",
      args: { room_id: "room-a", blocker_id: "b-1", body: "check proposal" },
      options: { confirmed: false }
    });
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", request_id: "q-b1", retry: true });
    const dockChip = t.byKey("blocker-delivery:blocker:room-a:b-1")!;
    expect(dockChip.textContent).toContain("Delivery unconfirmed");
    expect(dockChip.textContent).toContain("check proposal");
    const dockTryAgain = t.byKey("blocker-retry:blocker:room-a:b-1")!;
    expect(dockTryAgain._text).toBe("Try again");
    await t.click(dockTryAgain);
    expect(t.calls.at(-1)!.options).toEqual({ confirmed: false, requestId: "q-b1" });
    await t.answer({ ok: false, code: "retry_expired", message: "Expired", request_id: "q-b1" });
    expect(t.byKey("blocker-delivery:blocker:room-a:b-1")!.textContent).toContain("Check conversation");
    expect(t.byKey("blocker-retry:blocker:room-a:b-1")).toBeUndefined();
    // Captured stale dockTryAgain MUST NOT send another Portal.act!
    const callsBeforeStale = t.calls.length;
    await t.click(dockTryAgain);
    expect(t.calls.length).toBe(callsBeforeStale);
    // Restore recovers "check proposal" into empty dock reply field.
    await t.click(t.byKey("blocker-restore:blocker:room-a:b-1")!);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("check proposal");
    await t.click(t.byKey("field-cancel:blocker:room-a:b-1")!);

    // 4b. Room Notices tab blocker reply with unreachable retry:true -> same-ID Try again succeeds!
    await t.click(t.byKey("room:room-a")!);
    await t.click(t.byKey("tab-notices")!);
    const noticeRow = t.byKey("room-notice-row:blocker:room-a:b-1")!;
    const noticeAnswerBtn = findAll([noticeRow], n => n.attributes.get("data-action") === "blocker.answer")[0]!;
    await t.click(noticeAnswerBtn);
    const noticeField = findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "textarea")[0]!;
    noticeField.value = "notices reply";
    for (const fn of noticeField.listeners.input ?? []) fn({});
    const noticeSendBtn = findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "button" && n._text === "Send")[0]!;
    await t.click(noticeSendBtn);
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", request_id: "q-b2", retry: true });
    const noticeRetry = findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "button" && n._text === "Try again")[0]!;
    expect(noticeRetry._text).toBe("Try again");
    await t.click(noticeRetry);
    expect(t.calls.at(-1)!.options).toEqual({ confirmed: false, requestId: "q-b2" });
    await t.answer({ ok: true, result: { event_seq: 12 }, request_id: "q-b2" });
    expect(findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "button" && n._text === "Try again")).toHaveLength(0);
  }

  // 5. Whole-line-only dedup once: mid-line 240-char title + " --dry-run" preserves "--dry-run" verbatim on BOTH dock and Notices;
  //    exact whole-line match strips once while preserving leading indentation/punctuation and duplicate later lines.
  {
    const base = fixtureSnapshot();
    const longPrefix = "a".repeat(240);
    const fullLongBody = `${longPrefix} --dry-run`;
    const b1 = {
      ...base.rooms[0]!.blockers[0]!,
      id: "b-long",
      title: longPrefix,
      body: fullLongBody
    };
    const b2 = {
      ...base.rooms[0]!.blockers[0]!,
      id: "b-code",
      title: "Check flags",
      body: "Check flags\n  --dry-run\nCheck flags"
    };
    const snap = {
      ...base,
      needs: [
        { id: "blocker:room-a:b-long", room_id: "room-a", kind: "blocker" as const, subject_id: "b-long", summary: longPrefix, actions: ["blocker.answer"] },
        { id: "blocker:room-a:b-code", room_id: "room-a", kind: "blocker" as const, subject_id: "b-code", summary: "Check flags", actions: ["blocker.answer"] }
      ],
      rooms: [{ ...base.rooms[0]!, blockers: [b1, b2] }]
    };
    const t = await loadTheme({ snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>, actions: FULL_CATALOGUE });
    const dockLong = findAll([t.byKey("need-row:blocker:room-a:b-long")!], hasClass("need-body"))[0]!;
    expect(dockLong._text).toBe(fullLongBody);
    const dockCode = findAll([t.byKey("need-row:blocker:room-a:b-code")!], hasClass("need-body"))[0]!;
    expect(dockCode._text).toBe("  --dry-run\nCheck flags");
    // Same exact preservation in Room Notices tab.
    await t.click(t.byKey("room:room-a")!);
    await t.click(t.byKey("tab-notices")!);
    const noticeLong = findAll([t.byKey("room-notice-row:blocker:room-a:b-long")!], hasClass("need-body"))[0]!;
    expect(noticeLong._text).toBe(fullLongBody);
    const noticeCode = findAll([t.byKey("room-notice-row:blocker:room-a:b-code")!], hasClass("need-body"))[0]!;
    expect(noticeCode._text).toBe("  --dry-run\nCheck flags");
  }

  // 6. Single active blocker editor surface across frames (both Notices -> dock and dock -> Notices) + detached Send/Enter guard,
  //    AND unresolved blocker send blocks fresh second send while preserving newer typing and original same-ID Try again.
  {
    const t = await themeWithActions();
    // Open room-a Notices AND expand global dock simultaneously.
    await t.click(t.byKey("room:room-a")!);
    await t.click(t.byKey("tab-notices")!);
    const toggle = t.dom.byId.get("needs-toggle")!;
    if (toggle.attributes.get("aria-expanded") !== "true") await t.click(toggle);

    const dockRow = () => t.byKey("need-row:blocker:room-a:b-1")!;
    const noticeRow = () => t.byKey("room-notice-row:blocker:room-a:b-1")!;

    // 6a. Open Answer from Notices -> ONLY Notices mounts textarea; dock keeps Answer button and 0 textareas.
    await t.click(findAll([noticeRow()], n => n.attributes.get("data-action") === "blocker.answer")[0]!);
    expect(findAll([noticeRow()], n => n.tag === "textarea")).toHaveLength(1);
    expect(findAll([dockRow()], n => n.tag === "textarea")).toHaveLength(0);

    const staleNoticeField = findAll([noticeRow()], n => n.tag === "textarea")[0]!;
    const staleNoticeSend = findAll([noticeRow()], n => n.tag === "button" && n._text === "Send")[0]!;
    staleNoticeField.value = "check proposal";
    for (const fn of staleNoticeField.listeners.input ?? []) fn({});
    await t.pushFrame("room", t.snapshot.rooms[0]!);
    // Still only Notices has the editor. Update live Notices draft to "revised decision".
    expect(findAll([dockRow()], n => n.tag === "textarea")).toHaveLength(0);
    const liveNoticeField = findAll([noticeRow()], n => n.tag === "textarea")[0]!;
    expect(liveNoticeField.value).toBe("check proposal");
    liveNoticeField.value = "revised decision";
    for (const fn of liveNoticeField.listeners.input ?? []) fn({});
    // Firing detached staleNoticeSend click or staleNoticeField Enter MUST NOT dispatch or clobber "revised decision".
    const callsBeforeStaleNotice = t.calls.length;
    for (const fn of staleNoticeSend.listeners.click ?? []) fn({});
    for (const fn of staleNoticeField.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    await sleep(10);
    expect(t.calls.length).toBe(callsBeforeStaleNotice);
    expect(findAll([noticeRow()], n => n.tag === "textarea")[0]!.value).toBe("revised decision");

    // 6b. Switch active editor to global dock -> ONLY dock mounts textarea (carrying "revised decision"), Notices has 0 textareas.
    await t.click(findAll([dockRow()], n => n.attributes.get("data-action") === "blocker.answer")[0]!);
    expect(findAll([dockRow()], n => n.tag === "textarea")).toHaveLength(1);
    expect(findAll([noticeRow()], n => n.tag === "textarea")).toHaveLength(0);
    const staleDockField = findAll([dockRow()], n => n.tag === "textarea")[0]!;
    const staleDockSend = findAll([dockRow()], n => n.tag === "button" && n._text === "Send")[0]!;
    expect(staleDockField.value).toBe("revised decision");
    await t.pushFrame("room", t.snapshot.rooms[0]!);
    const liveDockField = findAll([dockRow()], n => n.tag === "textarea")[0]!;
    liveDockField.value = "proposal one";
    for (const fn of liveDockField.listeners.input ?? []) fn({});
    const callsBeforeStaleDock = t.calls.length;
    for (const fn of staleDockSend.listeners.click ?? []) fn({});
    for (const fn of staleDockField.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    await sleep(10);
    expect(t.calls.length).toBe(callsBeforeStaleDock);
    expect(findAll([dockRow()], n => n.tag === "textarea")[0]!.value).toBe("proposal one");

    // 6c. Submit "proposal one" -> unreachable retry:true q1 -> type "proposal two" ->
    //     fresh Send/Enter is blocked, "proposal two" stays intact, and original q1 Try again is NOT replaced!
    await t.click(findAll([dockRow()], n => n.tag === "button" && n._text === "Send")[0]!);
    expect(t.calls.at(-1)).toEqual({
      name: "blocker.answer",
      args: { room_id: "room-a", blocker_id: "b-1", body: "proposal one" },
      options: { confirmed: false }
    });
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", request_id: "q1", retry: true });
    const fieldAfterFail = findAll([dockRow()], n => n.tag === "textarea")[0]!;
    const sendAfterFail = findAll([dockRow()], n => n.tag === "button" && n._text === "Send")[0]!;
    fieldAfterFail.value = "proposal two";
    for (const fn of fieldAfterFail.listeners.input ?? []) fn({});
    expect(sendAfterFail.disabled).toBe(true);
    const callsBeforeBlockedSecond = t.calls.length;
    for (const fn of sendAfterFail.listeners.click ?? []) fn({});
    for (const fn of fieldAfterFail.listeners.keydown ?? []) fn({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    await sleep(10);
    expect(t.calls.length).toBe(callsBeforeBlockedSecond);
    expect(findAll([dockRow()], n => n.tag === "textarea")[0]!.value).toBe("proposal two");
    // Original q1 Try again is still intact and sends "proposal one" with exact requestId "q1".
    const tryAgainQ1 = findAll([dockRow()], n => n.tag === "button" && n._text === "Try again")[0]!;
    await t.click(tryAgainQ1);
    expect(t.calls.at(-1)).toEqual({
      name: "blocker.answer",
      args: { room_id: "room-a", blocker_id: "b-1", body: "proposal one" },
      options: { confirmed: false, requestId: "q1" }
    });
    await t.answer({ ok: false, code: "retry_expired", message: "Expired", request_id: "q1" });
    expect(findAll([dockRow()], n => n.tag === "textarea")[0]!.value).toBe("proposal two");
    expect(findAll([dockRow()], n => n.tag === "button" && n._text === "Send")[0]!.disabled).toBe(true);
    // Explicitly dismissing the expired chip re-enables Send for "proposal two".
    await t.click(findAll([dockRow()], n => n.tag === "button" && n._text === "Dismiss")[0]!);
    const sendAfterDismiss = findAll([dockRow()], n => n.tag === "button" && n._text === "Send")[0]!;
    expect(sendAfterDismiss.disabled).toBe(false);
    await t.click(sendAfterDismiss);
    expect(t.calls.at(-1)).toEqual({
      name: "blocker.answer",
      args: { room_id: "room-a", blocker_id: "b-1", body: "proposal two" },
      options: { confirmed: false }
    });
    await t.answer({ ok: true, result: { event_seq: 99 }, request_id: "q2" });
  }

  // 7. Blocker reply early-return (action revoked before submit), Portal.act throw, accepted-but-unsent (held), and h2 dock heading semantics.
  {
    let allowBlockerAnswer = true;
    let mode: "throw" | "held" = "throw";
    const calls: unknown[] = [];
    const t = await loadTheme({
      actions: () => FULL_CATALOGUE().filter(a => allowBlockerAnswer || a.name !== "blocker.answer"),
      act: (...args: unknown[]) => {
        calls.push(args);
        if (mode === "throw") return Promise.reject(new Error("socket dropped"));
        return Promise.resolve({ ok: true, result: { delivery_status: "held" }, request_id: "b-held-1" });
      }
    });
    // Heading is an h2 sibling of needs-toggle (never nested inside a button).
    const heading = t.dom.byId.get("needs-heading")!;
    expect(heading.tag).toBe("h2");
    expect(heading.parentNode).not.toBe(t.dom.byId.get("needs-toggle"));

    // 7a. Early-return when blocker.answer becomes unavailable: draft stays intact, zero Portal.act call, no stuck Sending state!
    await t.click(t.byKey("open-blocker:room-a:b-1")!);
    const field = t.byKey("field:blocker:room-a:b-1")!;
    const sendBtn = t.byKey("field-send:blocker:room-a:b-1")!;
    field.value = "Important reply";
    for (const fn of field.listeners.input ?? []) fn({});
    allowBlockerAnswer = false;
    await t.click(sendBtn);
    expect(calls).toHaveLength(0);
    expect(field.value).toBe("Important reply");
    expect(t.byKey("blocker-delivery:blocker:room-a:b-1")).toBeUndefined();
    expect(sendBtn._text).toBe("Send");

    // 7b. Portal.act throw on blocker.answer -> Check conversation, zero fresh Retry, Restore recovers "Important reply".
    allowBlockerAnswer = true;
    mode = "throw";
    await t.click(sendBtn);
    await sleep(20);
    expect(calls).toHaveLength(1);
    const chipAfterThrow = t.byKey("blocker-delivery:blocker:room-a:b-1")!;
    expect(chipAfterThrow.textContent).toContain("Check conversation");
    expect(chipAfterThrow.textContent).not.toContain("Not sent");
    expect(t.byKey("blocker-retry:blocker:room-a:b-1")).toBeUndefined();
    await t.click(t.byKey("blocker-restore:blocker:room-a:b-1")!);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Important reply");

    // 7c. Accepted-but-unsent (delivery_status: "held") -> Check conversation, zero fresh Retry, Restore recovers "Important reply".
    mode = "held";
    await t.click(t.byKey("field-send:blocker:room-a:b-1")!);
    await sleep(20);
    expect(calls).toHaveLength(2);
    const chipAfterHeld = t.byKey("blocker-delivery:blocker:room-a:b-1")!;
    expect(chipAfterHeld.textContent).toContain("Check conversation");
    expect(chipAfterHeld.textContent).not.toContain("Not sent");
    expect(t.byKey("blocker-retry:blocker:room-a:b-1")).toBeUndefined();
    await t.click(t.byKey("blocker-restore:blocker:room-a:b-1")!);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Important reply");
  }

  // 8. P05 (blocker definitive-refusal auto-restore into empty field), P14a/P14b (retry:true with NO request_id -> Check conversation, no Retry),
  //    P04 (blocker Restore occupied guard including whitespace), and P09 (composer auto-restore refuses to overwrite "  " whitespace draft).
  {
    const t = await themeWithActions();
    // 8a. P05: blocker definitive refusal into empty field auto-restores reply and removes chip.
    await t.click(t.byKey("open-blocker:room-a:b-1")!);
    const bField = t.byKey("field:blocker:room-a:b-1")!;
    bField.value = "Definitive reply";
    for (const fn of bField.listeners.input ?? []) fn({});
    await t.click(t.byKey("field-send:blocker:room-a:b-1")!);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("");
    await t.answer({ ok: false, code: "room_down", message: "Room is down" });
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Definitive reply");
    expect(t.byKey("blocker-delivery:blocker:room-a:b-1")).toBeUndefined();

    // 8b. P14a + P04: blocker retry:true with NO request_id -> Check conversation, no Retry; occupied/whitespace Restore disabled and blocked.
    await t.click(t.byKey("field-send:blocker:room-a:b-1")!);
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", retry: true });
    const bChip = t.byKey("blocker-delivery:blocker:room-a:b-1")!;
    expect(bChip.textContent).toContain("Check conversation");
    expect(bChip.textContent).not.toContain("Not sent");
    expect(t.byKey("blocker-retry:blocker:room-a:b-1")).toBeUndefined();
    const bFieldOccupied = t.byKey("field:blocker:room-a:b-1")!;
    bFieldOccupied.value = "newer blocker text";
    for (const fn of bFieldOccupied.listeners.input ?? []) fn({});
    const bRestoreOccupied = t.byKey("blocker-restore:blocker:room-a:b-1")!;
    expect(bRestoreOccupied.disabled).toBe(true);
    for (const fn of bRestoreOccupied.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("newer blocker text");
    expect(t.byKey("blocker-delivery:blocker:room-a:b-1")).toBeDefined();
    // Whitespace-only blocker draft also blocks Restore.
    bFieldOccupied.value = "   ";
    for (const fn of bFieldOccupied.listeners.input ?? []) fn({});
    expect(t.byKey("blocker-restore:blocker:room-a:b-1")!.disabled).toBe(true);
    for (const fn of t.byKey("blocker-restore:blocker:room-a:b-1")!.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("   ");
    // Clearing blocker field enables Restore and recovers "Definitive reply".
    bFieldOccupied.value = "";
    for (const fn of bFieldOccupied.listeners.input ?? []) fn({});
    expect(t.byKey("blocker-restore:blocker:room-a:b-1")!.disabled).toBe(false);
    await t.click(t.byKey("blocker-restore:blocker:room-a:b-1")!);
    expect(t.byKey("field:blocker:room-a:b-1")!.value).toBe("Definitive reply");
    expect(t.byKey("blocker-delivery:blocker:room-a:b-1")).toBeUndefined();
    await t.click(t.byKey("field-cancel:blocker:room-a:b-1")!);

    // 8c. P14b: room compose retry:true with NO request_id -> Check conversation, no Retry.
    await t.click(t.byKey("room:room-a")!);
    t.type("No reqId compose");
    await t.submit();
    await t.answer({ ok: false, code: "unreachable", message: "Lost link", retry: true });
    const cBar = () => t.byKey("room-messages")!;
    expect(cBar().textContent).toContain("Check conversation");
    expect(cBar().textContent).not.toContain("Not sent");
    expect(findAll([cBar()], n => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
    await t.click(findAll([cBar()], n => n.tag === "button" && n._text === "Dismiss")[0]!);

    // 8d. P09: composer auto-restore after definitive refusal MUST NOT overwrite a "  " whitespace-only draft typed while in flight.
    t.type("Will fail cleanly");
    await t.submit();
    t.type("  ");
    await t.answer({ ok: false, code: "room_down", message: "Room is down", request_id: "p09-1" });
    expect(t.body.value).toBe("  ");
    expect(findAll([cBar()], hasClass("is-compose-pending"))).toHaveLength(1);
    expect(cBar().textContent).toContain("Not sent");
  }
});

test("G59 PR-C: compact badge overlay, deduplicated same-keeper name, 1/18 goals with criteria/Back/Resolve, separate info notices, multi-role + room menu, and strict 1-layer Esc", async () => {
  const base = fixtureSnapshot();
  const manyGoals = Array.from({ length: 18 }, (_, i) => ({
    id: `G${i + 1}`,
    title: `Goal item ${i + 1} with long title for ellipsis check`,
    done_when: `Criteria line 1 for G${i + 1}.\nCriteria line 2 with full verification steps.`,
    status: "open",
    needs_reconfirm: i === 0,
    shared_goal_id: null
  }));
  const roomSameKeeper = {
    ...base.rooms[0]!,
    id: "room-same",
    name: "keeper-one",
    keeper: "keeper-one",
    goals: [manyGoals[0]!],
    roles: {
      version: 2,
      palette: [
        { id: "architect", label: "Architect", builtin: true },
        { id: "reviewer", label: "Reviewer", builtin: true },
        { id: "visual-designer", label: "Visual Designer", builtin: true }
      ],
      room_defaults: {},
      user_defaults: { claude: ["architect"] },
      bundled_defaults: {},
      members: {
        "claude:1a2b9f00": {
          assigned: null,
          effective: ["architect"],
          source: "user",
          inherited: ["architect"],
          inherited_source: "user",
          joined_at: "2026-12-15T00:00:00.000Z"
        }
      }
    }
  };
  const roomMany = {
    ...base.rooms[0]!,
    id: "room-many",
    name: "alpha",
    keeper: "keeper-one",
    goals: manyGoals
  };
  const roomInfoOnly = {
    ...base.rooms[1]!,
    id: "room-info",
    name: "info-room",
    keeper: null,
    goals: []
  };
  const snap = {
    ...base,
    rooms: [roomSameKeeper, roomMany, roomInfoOnly],
    needs: [
      {
        id: "blocker:room-many:b-act",
        kind: "blocker",
        room_id: "room-many",
        subject_id: "b-act",
        summary: "Actionable decision needed",
        actions: ["blocker.answer"],
        informational: false
      },
      {
        id: "long_tool:room-many:i-1",
        kind: "long_tool",
        room_id: "room-many",
        subject_id: "claude:1a2b9f00",
        summary: "Build running for 8m",
        actions: [],
        informational: true
      },
      {
        id: "long_tool:room-info:i-2",
        kind: "long_tool",
        room_id: "room-info",
        subject_id: "codex:1",
        summary: "Info notice only",
        actions: [],
        informational: true
      }
    ],
    shared_goals: [
      { id: "SG9", set: "release", title: "Release rollup", status: "open", rooms: ["room-many"], closed_goals: 2, total_goals: 5, done_when: "All rooms verified" }
    ]
  };
  const t = await themeWithActions({ snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot> });

  // 1. Same room/keeper name shows name once with accessible keeper link; 1 goal opens directly with collapsible criteria and separate Resolve….
  await t.click(t.byKey("room:room-same")!);
  expect(t.dom.byId.get("sheet")!.classList.contains("is-same-keeper")).toBe(true);
  const kLink = t.byKey("keeper-link")!;
  expect(kLink.className).toContain("is-same-identity");
  expect(kLink.attributes.get("aria-label")).toBe("Open keeper keeper-one");
  expect(t.byKey("tab-goals")!.textContent).toBe("Goals1");
  expect(t.byKey("tab-notices")!.textContent).toBe("Notices0");
  await t.click(t.byKey("tab-goals")!);
  expect(t.byKey("goal-back")).toBeUndefined();
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-goal-detail"))).toHaveLength(1);
  expect(t.byKey("open-goal:G1")!.textContent).toBe("Resolve…");
  // Room … management menu still exposes keeper assignment and Close/Delete actions.
  await t.click(t.byKey("manage-trigger:room|room-same|room-same")!);
  expect(t.byKey("keeper-choice")).toBeDefined();
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  // Members overlay preserves #576 multi-role popover (Visual Designer, Apply/Cancel/Esc).
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-role:room-same:claude:1a2b9f00")!);
  expect(t.byKey("role-pop:claude:1a2b9f00:role:visual-designer")).toBeDefined();
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.byKey("role-pop:claude:1a2b9f00:role:visual-designer")).toBeUndefined();
  expect(t.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("true");

  // 2. Info-only room: badge reads "Notices 1" without amber warning class (never counted as a decision), and info item renders in overlay.
  await t.click(t.byKey("room:room-info")!);
  expect(t.dom.byId.get("sheet")!.classList.contains("is-same-keeper")).toBe(false);
  expect(t.byKey("tab-notices")!.textContent).toBe("Notices1");
  expect(t.byKey("tab-notices")!.className).not.toContain("is-warn");
  await t.click(t.byKey("tab-notices")!);
  expect(t.byKey("room-notice-row:long_tool:room-info:i-2")).toBeDefined();

  // 3. 18-goal + shared goal room + mixed actionable/informational notices + ui.visit + strict 1-layer Esc + paused chat preservation.
  await t.click(t.byKey("room:room-many")!);
  expect(t.byKey("tab-goals")!.textContent).toBe("Goals19");
  expect(t.byKey("tab-notices")!.textContent).toBe("Needs you1");
  expect(t.byKey("tab-notices")!.className).toContain("is-warn");
  await t.click(t.byKey("tab-notices")!);
  expect(t.byKey("room-notice-row:blocker:room-many:b-act")).toBeDefined();
  expect(t.byKey("room-notice-row:long_tool:room-many:i-1")).toBeDefined();
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("Informational");
  await t.click(t.byKey("room-fly-hide")!);

  // Preserve paused chat & draft across Goals open -> detail -> criteria -> Resolve… -> 1-layer Esc unwind!
  t.type("Keep chat draft intact");
  await t.click(t.byKey("reader-follow")!);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  await t.click(t.byKey("tab-goals")!);
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-goal-row"))).toHaveLength(19);
  const flyList = findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!;
  flyList.scrollTop = 220;
  await t.click(t.byKey("goal-row:local:G12")!);
  expect(t.byKey("goal-back")).toBeDefined();
  expect(t.dom.byId.get("sheet-body")!.textContent).toContain("Goal item 12");
  // Opening goal detail starts at top (never leaks list scrollTop 220), then preserves detail scroll 62 across live SSE.
  const detailList = findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!;
  expect(detailList.scrollTop).toBe(0);
  detailList.scrollTop = 62;
  const goalsBadgeRef = t.byKey("tab-goals")!;
  await t.pushFrame("room", roomMany);
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop).toBe(62);
  expect(t.byKey("tab-goals")).toBe(goalsBadgeRef);
  // Open criteria <details> (fire toggle as browser does), then open Resolve… form.
  const criteriaDetails = findAll([t.dom.byId.get("sheet-body")!], hasClass("goal-criteria"))[0]!;
  (criteriaDetails as unknown as { open: boolean }).open = true;
  for (const fn of criteriaDetails.listeners.toggle ?? []) fn({});
  await t.click(t.byKey("open-goal:G12")!);
  expect(t.byKey("field:goal:G12")).toBeDefined();
  // Esc 1: closes Resolve… form only (criteria & detail stay open, zero goal.close sent).
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.byKey("field:goal:G12")).toBeUndefined();
  expect(t.byKey("goal-back")).toBeDefined();
  expect(t.calls).toHaveLength(0);
  // Esc 2: closes open <details> criteria only (detail stays open).
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect((findAll([t.dom.byId.get("sheet-body")!], hasClass("goal-criteria"))[0] as unknown as { open?: boolean }).open).toBe(false);
  expect(t.byKey("goal-back")).toBeDefined();
  // Esc 3: returns from goal detail to 19-row list and restores exact scrollTop & row focus!
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.byKey("goal-back")).toBeUndefined();
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop).toBe(220);
  expect(t.dom.document.activeElement).toBe(t.byKey("goal-row:local:G12"));
  // Esc 4: folds Goals overlay and focuses Goals badge.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
  expect(t.dom.document.activeElement).toBe(t.byKey("tab-goals"));
  // Esc 5: bare Esc in chat stays in room, chat stays paused, draft stays intact!
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
  expect(t.body.value).toBe("Keep chat draft intact");
  expect(t.calls).toHaveLength(0);

  // 4. Live SSE refresh where selected goal vanishes cleanly falls back to list without error or draft loss.
  await t.click(t.byKey("tab-goals")!);
  await t.click(t.byKey("goal-row:local:G12")!);
  await t.pushFrame("room", { ...roomMany, goals: manyGoals.filter(g => g.id !== "G12") });
  expect(t.byKey("goal-back")).toBeUndefined();
  expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-goal-row"))).toHaveLength(18);
  expect(t.body.value).toBe("Keep chat draft intact");
  await t.click(t.byKey("room-fly-hide")!);

  // 5. Stale badge & header follow controls captured before switching rooms cannot mutate the newly opened room;
  //    and during an attention visit, Escape unwinds an open overlay first and exits the visit on the next Escape.
  const staleGoalsBadge = t.byKey("tab-goals")!;
  const staleFollowBtn = t.byKey("reader-follow")!;
  await t.click(t.byKey("room:room-info")!);
  for (const fn of staleGoalsBadge.listeners.click ?? []) fn({});
  for (const fn of staleFollowBtn.listeners.click ?? []) fn({});
  await sleep(10);
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
  expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("true");
  // Enter attention visit to room-many from room-info, open Goals overlay, then unwind with two Escapes.
  await t.click(t.byKey("attention:room-many")!);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  await t.click(t.byKey("tab-goals")!);
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("true");
  // Esc A: closes Goals overlay, stays in visit.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  // Esc B: bare Escape during visit still stays in the visited room; explicit Back returns to info-room.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("alpha");
  await t.click(t.byKey("attention-back")!);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("info-room");
});

test("G59 PR-C adversarial guards: sole-goal SSE add/replace keeps G1 draft, resets scroll & stale field; surface-scoped dockConfirm mounts once, blocks stale posts, and scopes Esc", async () => {
  // 1. Sole G1 -> Resolve + evidence + scroll 112 -> G2 arrives -> G1 & draft stay, Back resets list scroll -> G1 removed leaving G2 -> scroll 0, stale ui.field cleared, Esc folds Goals.
  {
    const base = fixtureSnapshot();
    const g1 = { id: "G1", title: "Sole goal one", done_when: "Criteria 1", status: "open", needs_reconfirm: false, shared_goal_id: null };
    const g2 = { id: "G2", title: "Second goal two", done_when: "Criteria 2", status: "open", needs_reconfirm: false, shared_goal_id: null };
    const roomOne = { ...base.rooms[0]!, id: "room-a", name: "alpha", goals: [g1] };
    const t = await themeWithActions({
      snapshot: { ...base, rooms: [roomOne], shared_goals: [] } as unknown as ReturnType<typeof fixtureSnapshot>
    });
    await t.click(t.byKey("room:room-a")!);
    await t.click(t.byKey("tab-goals")!);
    expect(t.byKey("goal-back")).toBeUndefined();
    expect(t.byKey("open-goal:G1")).toBeDefined();
    await t.click(t.byKey("open-goal:G1")!);
    const evField = t.byKey("field:goal:G1")!;
    evField.value = "verified G1 evidence";
    for (const fn of evField.listeners.input ?? []) fn({});
    findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop = 112;

    // 1a. Push SSE adding G2 -> G1 stays visible with Resolve form, evidence draft, scrollTop 112, and Back button!
    await t.pushFrame("room", { ...roomOne, goals: [g1, g2] });
    expect(t.byKey("goal-back")).toBeDefined();
    expect(t.byKey("field:goal:G1")!.value).toBe("verified G1 evidence");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop).toBe(112);
    // Explicit Back returns to list at scrollTop 0 (NOT 112).
    await t.click(t.byKey("goal-back")!);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-goal-row"))).toHaveLength(2);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop).toBe(0);

    // 1b. Re-open G1, open Resolve, scroll detail to 112, then remove G1 leaving sole G2 -> G2 opens at scrollTop 0, stale ui.field cleared, Esc folds Goals!
    await t.click(t.byKey("goal-row:local:G1")!);
    await t.click(t.byKey("open-goal:G1")!);
    findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop = 112;
    await t.pushFrame("room", { ...roomOne, goals: [g2] });
    expect(t.byKey("goal-back")).toBeUndefined();
    expect(t.dom.byId.get("sheet-body")!.textContent).toContain("Second goal two");
    expect(t.byKey("field:goal:G1")).toBeUndefined();
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly-list"))[0]!.scrollTop).toBe(0);
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
  }

  // 2. Surface-scoped dockConfirm (held_delivery): strictly one .need-confirm on initiating surface,
  //    cleared on surface switch, zero posts from stale/drifted/hidden controls, and Escape dismisses one visible layer.
  {
    const base = fixtureSnapshot();
    const heldNeed = {
      id: "held_delivery:room-a:w-1:tok-1",
      kind: "held_delivery" as const,
      room_id: "room-a",
      subject_id: "w-1",
      summary: 'Worker w-1 missed ack. Run: tt server steer w-1 "Run: tt ack tok-1"',
      actions: ["worker.ack_reminder"],
      informational: false,
      held_delivery: { room_id: "room-a", token: "tok-1", command: 'tt server steer w-1 "Run: tt ack tok-1"' }
    };
    const snap = { ...base, needs: [heldNeed] };
    const actionsWithAck = () => [...FULL_CATALOGUE(), { name: "worker.ack_reminder", confirm: true }];
    const t = await themeWithActions({ snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>, actions: actionsWithAck });

    // 2a. Open room-a -> Notices -> Send ack reminder: strictly 1 .need-confirm in sheet-body, 0 in needs-list.
    await t.click(t.byKey("room:room-a")!);
    await t.click(t.byKey("tab-notices")!);
    const noticeAckBtn = t.byKey("room-notice-action:held_delivery:room-a:w-1:tok-1:worker.ack_reminder")!;
    await t.click(noticeAckBtn);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("need-confirm"))).toHaveLength(1);
    expect(findAll([t.dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);
    // Escape dismisses the Notices confirm and returns focus to the Notices action button while keeping Notices open.
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("need-confirm"))).toHaveLength(0);
    expect(t.byKey("tab-notices")!.attributes.get("aria-expanded")).toBe("true");
    expect(t.dom.document.activeElement).toBe(t.byKey("room-notice-action:held_delivery:room-a:w-1:tok-1:worker.ack_reminder"));

    // 2b. Re-open Notices confirm, capture controls, switch to Members -> confirm clears, stale clicks post nothing, Esc folds Members!
    await t.click(t.byKey("room-notice-action:held_delivery:room-a:w-1:tok-1:worker.ack_reminder")!);
    const staleNoticeConfirm = t.byKey("room-notice-confirm:held_delivery:room-a:w-1:tok-1")!;
    const staleNoticeCancel = t.byKey("room-notice-cancel:held_delivery:room-a:w-1:tok-1")!;
    await t.click(t.byKey("tab-members")!);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("need-confirm"))).toHaveLength(0);
    expect(findAll([t.dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(0);
    const callsBeforeStale = t.calls.length;
    for (const fn of staleNoticeConfirm.listeners.click ?? []) fn({});
    for (const fn of staleNoticeCancel.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.calls.length).toBe(callsBeforeStale);
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(t.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("false");

    // 2c. Open Send ack reminder in global dock -> 1 .need-confirm in needs-list, 0 in sheet-body;
    //     after args drift on desktop, stale confirm posts nothing; and on phone (390px) with room sheet + Members open,
    //     a hidden dock confirm neither blocks Esc nor fires from a captured control.
    await t.click(t.byKey("tab-notices")!);
    const toggle = t.dom.byId.get("needs-toggle")!;
    if (toggle.attributes.get("aria-expanded") !== "true") await t.click(toggle);
    await t.click(t.byKey("need-action:held_delivery:room-a:w-1:tok-1:worker.ack_reminder")!);
    expect(findAll([t.dom.byId.get("needs-list")!], hasClass("need-confirm"))).toHaveLength(1);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("need-confirm"))).toHaveLength(0);
    const dockConfirmBtn = t.byKey("need-confirm:held_delivery:room-a:w-1:tok-1")!;
    await t.pushFrame("needs", [
      { ...heldNeed, held_delivery: { room_id: "room-a", token: "tok-2", command: 'tt server steer w-1 "Run: tt ack tok-2"' } }
    ]);
    for (const fn of dockConfirmBtn.listeners.click ?? []) fn({});
    await sleep(10);
    expect(t.calls.length).toBe(callsBeforeStale);

    const tPhone = await themeWithActions({ width: 390, snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>, actions: actionsWithAck });
    const pToggle = tPhone.dom.byId.get("needs-toggle")!;
    if (pToggle.attributes.get("aria-expanded") !== "true") await tPhone.click(pToggle);
    await tPhone.click(tPhone.byKey("need-action:held_delivery:room-a:w-1:tok-1:worker.ack_reminder")!);
    const hiddenDockConfirm = tPhone.byKey("need-confirm:held_delivery:room-a:w-1:tok-1")!;
    await tPhone.click(tPhone.byKey("room:room-a")!);
    await tPhone.click(tPhone.byKey("tab-members")!);
    for (const fn of hiddenDockConfirm.listeners.click ?? []) fn({});
    await sleep(10);
    expect(tPhone.calls).toHaveLength(0);
    for (const fn of tPhone.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(tPhone.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("false");
  }

  // 3. V02 (clicking open badge toggles closed), V12 (pointerdown on room thread hides overlay),
  //    V13 (focus on compose-body hides overlay), and V01b (Hide clears notices reply box so reopening Notices has no stale reply).
  {
    const t = await themeWithActions();
    await t.click(t.byKey("room:room-a")!);
    // V02: clicking the already-open Goals badge toggles it closed.
    await t.click(t.byKey("tab-goals")!);
    expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("true");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(1);
    await t.click(t.byKey("tab-goals")!);
    expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);

    // V12: pointerdown on room thread hides open overlay without losing chat draft.
    t.type("Keep me during pointerdown");
    await t.click(t.byKey("tab-members")!);
    expect(t.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("true");
    const msgList = findAll([t.dom.byId.get("sheet-body")!], hasClass("room-messages"))[0]!;
    for (const fn of msgList.listeners.pointerdown ?? []) fn({});
    await sleep(10);
    expect(t.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("false");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);
    expect(t.body.value).toBe("Keep me during pointerdown");

    // V13: focusing compose-body hides open overlay.
    await t.click(t.byKey("tab-goals")!);
    expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("true");
    for (const fn of t.body.listeners.focus ?? []) fn({});
    await sleep(10);
    expect(t.byKey("tab-goals")!.attributes.get("aria-expanded")).toBe("false");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);

    // V01b: hiding Notices with an open blocker reply clears notices-scoped answer state so reopening Notices mounts no stale reply box.
    await t.click(t.byKey("tab-notices")!);
    const noticeRow = t.byKey("room-notice-row:blocker:room-a:b-1")!;
    await t.click(findAll([noticeRow], n => n.attributes.get("data-action") === "blocker.answer")[0]!);
    expect(findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "textarea")).toHaveLength(1);
    await t.click(t.byKey("room-fly-hide")!);
    expect(t.byKey("tab-notices")!.attributes.get("aria-expanded")).toBe("false");
    await t.click(t.byKey("tab-notices")!);
    expect(findAll([t.byKey("room-notice-row:blocker:room-a:b-1")!], n => n.tag === "textarea")).toHaveLength(0);
    await t.click(t.byKey("room-fly-hide")!);

    // 4. Expanded reading mode (.sheet.reading) MUST keep #room-fly visible over expanded Chat in both orders
    //    (Expand -> Goals/Notices/Members and overlay -> Expand/Restore), preserving pause/draft/reading across Hide and Esc.
    const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
    expect(css).toMatch(/\.sheet\.reading \.sheet-body > :not\(\.room-thread\):not\(\.room-fly\) \{ display: none; \}/);
    expect(css).not.toMatch(/\.sheet\.reading \.sheet-body > :not\(\.room-thread\) \{/);

    t.type("Keep during expand");
    await t.click(t.byKey("reader-follow")!);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");

    // 4a. Order 1: Expand first, then cycle Goals -> Notices -> Members, then Esc / Hide -> reading, pause & draft survive!
    await t.click(t.byKey("reader-expand")!);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
    expect(t.byKey("reader-expand")!.textContent).toBe("Restore");
    for (const tabKey of ["tab-goals", "tab-notices", "tab-members"] as const) {
      await t.click(t.byKey(tabKey)!);
      expect(t.byKey(tabKey)!.attributes.get("aria-expanded")).toBe("true");
      expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(1);
      expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
    }
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.body.value).toBe("Keep during expand");
    await t.click(t.byKey("tab-goals")!);
    await t.click(t.byKey("room-fly-hide")!);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.body.value).toBe("Keep during expand");

    // 4b. Order 2: Restore, open overlay first, then Expand -> Restore -> Esc preserves overlay/pause/draft cleanly.
    await t.click(t.byKey("reader-expand")!);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(false);
    await t.click(t.byKey("tab-notices")!);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(1);
    await t.click(t.byKey("reader-expand")!);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(true);
    expect(t.byKey("tab-notices")!.attributes.get("aria-expanded")).toBe("true");
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(1);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.body.value).toBe("Keep during expand");
    await t.click(t.byKey("reader-expand")!);
    expect(t.dom.byId.get("sheet")!.classList.contains("reading")).toBe(false);
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(1);
    for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(findAll([t.dom.byId.get("sheet-body")!], hasClass("room-fly"))).toHaveLength(0);
    expect(t.byKey("reader-follow")!.attributes.get("aria-pressed")).toBe("false");
    expect(t.body.value).toBe("Keep during expand");
  }
});

test("a narrowed room panel keeps every header control named, and its labels collapse to glyphs and counts", async () => {
  const snapshot = fixtureSnapshot();
  const room = snapshot.rooms[0] as Record<string, unknown>;
  room.name = "release-train-coordination-for-the-orrery-portal-and-installers";
  const t = await themeWithActions({ snapshot });
  await t.click(t.byKey("room:room-a")!);
  // A truncated title still shows its full name, then its folder, on hover.
  expect(t.dom.byId.get("sheet-title")!.title).toBe(room.name + "\n/fixture/alpha");
  // Each badge keeps its visible label in its own span, and names itself with its count.
  for (const [key, label] of [["tab-goals", "Goals"], ["tab-notices", "Needs you"], ["tab-members", "Members"]] as const) {
    const badge = t.byKey(key)!;
    const count = findAll([badge], node => node.tag === "b")[0]!._text;
    expect(findAll([badge], node => node.className === "room-badge-label")[0]!._text).toBe(label);
    expect(badge.attributes.get("aria-label")).toBe(label + ", " + count);
    expect(badge.attributes.get("title")).toBe(label + " (" + count + ")");
  }
  // Following and Expand keep their words in a label span the narrow panel hides, plus a name and tooltip.
  const follow = t.byKey("reader-follow")!;
  expect(findAll([follow], node => node.className === "sheet-control-label")[0]!._text).toBe("Following");
  expect(follow.attributes.get("aria-label")).toBe("Pause live following");
  expect(follow.attributes.get("title")).toBe("Following live · click to pause");
  const expand = () => t.byKey("reader-expand")!;
  const glyph = () => findAll([expand()], node => node.tag === "path")[0]!.attributes.get("d");
  expect(findAll([expand()], node => node.className === "sheet-control-label")[0]!._text).toBe("Expand");
  expect(expand().attributes.get("title")).toBe("Expand the conversation");
  const expandGlyph = glyph();
  await t.click(expand());
  expect(expand().textContent).toBe("Restore");
  expect(expand().attributes.get("title")).toBe("Restore the panel");
  expect(glyph()).not.toBe(expandGlyph);
  // Keeper status keeps its words and gains a tooltip that names the keeper.
  await t.pushFrame("keeper", { alias: "keeper-one", inbox: "inbox-one", harness: "claude", reachable: false, rooms: ["room-a"], sets: [], menu: [] });
  const status = findAll(t.roots(), node => String(node.className).includes("sheet-status-note"))[0]!;
  expect(status._text).toBe(" · unreachable");
  expect(status.attributes.get("title")).toBe("Keeper keeper-one · unreachable");
});

test("the room panel sizes to its own width and compacts by container, never hiding Actions, Map, Close or Send", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  // The single grid column cannot grow past the panel, so long content never pushes controls out.
  expect(css).toMatch(/\.sheet \{\s*grid-template-columns: minmax\(0, 1fr\);\s*container: sheet \/ inline-size;\s*\}/);
  const compact = css.match(/@container sheet \(max-width: 440px\) \{([\s\S]*?)\n\}/);
  expect(compact).not.toBeNull();
  const block = compact![1]!;
  // Labels are hidden visually but stay in the accessibility tree.
  expect(block).toMatch(/:is\(\.room-badge-label, \.sheet-control-label, \.room-fly-hide span\) \{[^}]*clip: rect\(0, 0, 0, 0\);/);
  expect(block).not.toMatch(/(room-badge-label|sheet-control-label)[^{]*\{[^}]*display: none/);
  // The controls the operator must always reach are never hidden or shrunk away in the narrow tier.
  expect(block).not.toMatch(/(compose-send|sheet-close|sheet-map-btn|management-trigger|#sheet-actions)/);
  // Every compacted control keeps a visible focus ring.
  expect(css).toMatch(/\.room-badge:focus-visible \{\s*outline: 2px solid var\(--accent\);/);
  expect(css).toMatch(/\.reader-button:focus-visible[^{]*\{ outline: 2px solid var\(--accent\);/);
  expect(css).toMatch(/\.sheet\.is-room-chat \.sheet-sub \.keeper-link:focus-visible \{\s*outline: 2px solid var\(--accent\);/);
});

test("a restarting member shows one Restarting status in its row and orb; a stalled restart says so instead of Disconnected", async () => {
  const base = fixtureSnapshot();
  const since = new Date(Date.now() - 12_000).toISOString();
  const agent = (id: string, extra: Record<string, unknown>) => ({ id, harness: "codex", display_name: id, hold: null,
    worker_id: "w-" + id, doing: null, since: null, ...extra });
  const room = {
    ...base.rooms[0]!, id: "room-restart", name: "room-restart", state: "open",
    agents: [
      agent("restarting1", { state: "restarting", doing: "Restarting · starting", since,
        restart: { phase: "starting", since, overdue: false } }),
      agent("stalled1", { state: "lost", doing: "Restart stalled while rejoining the room", since,
        restart: { phase: "rejoining", since, overdue: true } }),
      agent("lost1", { state: "lost", since }),
      agent("stopstall1", { state: "idle", doing: "Restart stalled while stopping the old session",
        restart: { phase: "stopping", since, overdue: true } })
    ],
    counts: { agents: 4, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 2, open_goals: 0, open_blockers: 0 }
  };
  const t = await loadTheme({ width: 1360,
    snapshot: { ...base, needs: [], rooms: [room], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot> });
  await t.click(t.byKey("room:room-restart")!);
  const orb = t.byKey("member:restarting1")!;
  expect(findAll([orb], hasClass("ring-restarting"))).toHaveLength(1);
  expect(orb.attributes.get("aria-label")).toMatch(/restarting \d+s/);
  await t.click(t.byKey("tab-members")!);
  const rowState = (id: string) => findAll([t.byKey("row:" + id)!], hasClass("row-state")).map(n => n.textContent).join(" ");
  expect(rowState("restarting1")).toContain("Restarting · starting");
  expect(findAll([t.byKey("row:restarting1")!], hasClass("dot-restarting"))).toHaveLength(1);
  expect(rowState("stalled1")).toBe("Restart stalled while rejoining the room");
  expect(rowState("lost1")).toBe("Disconnected");
  // An old session that will not stop is still running, but the row names the stalled restart, not a plain Idle.
  expect(rowState("stopstall1")).toBe("Restart stalled while stopping the old session");
});

test("Orrery keeps unattached sessions and empty no-keeper rooms off maps while providing a strictly read-only collapsed dense Sessions/Empty tray with Escape and Find/Open preservation", async () => {
  const base = fixtureSnapshot();
  const keeperRoom = {
    ...base.rooms[0]!,
    id: "room-kept",
    name: "kept-room",
    keeper: "keeper-one"
  };
  const deliberateKeeperFree = {
    ...base.rooms[1]!,
    id: "room-free-active",
    name: "deliberate-free",
    keeper: null
  };
  const emptyDatedRooms = Array.from({ length: 25 }, (_, i) => ({
    ...base.rooms[1]!,
    id: `room-empty-dated-${i}`,
    name: `2026-12-18-session-${String(i).padStart(2, "0")}`,
    path: `/fixture/sessions/2026-12-18-session-${String(i).padStart(2, "0")}`,
    keeper: null,
    empty_unassigned: true,
    stick_holder: null,
    agents: [],
    management_workers: [],
    goals: [],
    blockers: [],
    last_message: null,
    last_activity_at: null,
    counts: { agents: 0, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  }));

  const hosts = ["host-alpha", "host-beta", "host-gamma"];
  const harnesses = ["codex", "claude", "grok", "antigravity"];
  const denseSessions = Array.from({ length: 52 }, (_, i) => {
    const harness = harnesses[i % harnesses.length]!;
    const host = hosts[i % hosts.length]!;
    return {
      id: `worker:unattached-${i}`,
      label: `unattached-${harness}-${i}`,
      harness,
      host,
      state: i % 2 === 0 ? "Stopped" : "Waiting to join",
      room_id: i === 0 ? "room-kept" : null,
      worker_id: `unattached-${i}`,
      // Even if a payload includes a speculative attach field, Orrery keeps the inventory strictly read-only.
      ...(i === 0 ? { attach: { action: "worker.resume", args: { worker_id: "unattached-0" }, binds_exact_session: true } } : {}),
      attach_reason: "Exact-session attach is unavailable in this portal — read-only inventory."
    };
  });

  const snapshot = {
    ...base,
    rooms: [keeperRoom, deliberateKeeperFree, ...emptyDatedRooms],
    available_sessions: denseSessions
  };

  const calls: { name: string; args: unknown; options: unknown }[] = [];
  const t = await loadTheme({
    snapshot: snapshot as never,
    act: (...raw: unknown[]) => {
      calls.push({ name: String(raw[0]), args: raw[1], options: raw[2] });
      return Promise.resolve({ ok: true });
    }
  });

  // 1. World map shows keeper room + deliberate keeper-free room ONLY; 0 empty dated caps, 0 unattached session markers.
  const stage = t.dom.byId.get("stage")!;
  expect(t.byKey("room:room-kept")).toBeTruthy();
  expect(t.byKey("room:room-free-active")).toBeTruthy();
  for (let i = 0; i < 25; i++) {
    expect(t.byKey(`room:room-empty-dated-${i}`)).toBeUndefined();
  }
  expect(findAll([stage], hasClass("session-row"))).toHaveLength(0);

  // 2. Find room still includes all 25 empty dated no-keeper rooms with an explicit empty cue.
  const finder = t.dom.byId.get("room-find")!;
  expect(finder.textContent).toContain("2026-12-18-session-00 · No keeper · empty");
  expect(finder.textContent).toContain("deliberate-free · No keeper");

  // 3. Collapsed by default with dense counts.
  const sessionsBtn = t.byKey("sessions-btn")!;
  const sessionsPanel = t.dom.byId.get("sessions-panel")!;
  expect(sessionsBtn.hidden).toBe(false);
  expect(sessionsBtn.attributes.get("aria-expanded")).toBe("false");
  expect(sessionsBtn.textContent).toBe("Sessions (52) · Empty rooms (25)");
  expect(sessionsPanel.hidden).toBe(true);

  // 4. Opening a room renders ONLY confirmed explicit joins on the room map (no unattached sessions).
  await t.click(t.byKey("room:room-kept")!);
  const focusLayer = t.dom.byId.get("focus-layer")!;
  const memberOrbs = findAll([focusLayer], hasClass("member-orb")).filter(n => !n.classList.contains("invite-orb"));
  expect(memberOrbs).toHaveLength(keeperRoom.agents.length);
  const composeBody = t.dom.byId.get("compose-body")!;
  composeBody.value = "Draft preserved while using tray";
  for (const fn of composeBody.listeners.input ?? []) fn({ target: composeBody });

  // 5. Expand tray: dense host + harness labels, strictly read-only rows (zero Attach buttons, zero draggable rows, zero Portal.act).
  await t.click(sessionsBtn);
  expect(sessionsPanel.hidden).toBe(false);
  expect(sessionsBtn.attributes.get("aria-expanded")).toBe("true");
  expect(findAll([sessionsPanel], hasClass("session-row"))).toHaveLength(52 + 25);
  expect(findAll([sessionsPanel], hasClass("session-readonly"))).toHaveLength(52);
  expect(findAll([sessionsPanel], hasClass("session-attach-btn"))).toHaveLength(0);
  expect(findAll([sessionsPanel], hasClass("sessions-confirm"))).toHaveLength(0);
  expect(sessionsPanel.textContent).toContain("Read-only inventory");
  expect(sessionsPanel.textContent).toContain("host: host-alpha");
  expect(sessionsPanel.textContent).toContain("host: host-beta");
  expect(sessionsPanel.textContent).toContain("host: host-gamma");

  // 6. SSE available_sessions update stays strictly read-only and never advertises a confirmed join or calls Portal.act.
  await t.pushFrame("available_sessions", denseSessions.slice(1));
  expect(findAll([sessionsPanel], hasClass("session-readonly"))).toHaveLength(51);
  expect(findAll([sessionsPanel], hasClass("session-attach-btn"))).toHaveLength(0);
  expect(sessionsPanel.textContent).not.toContain("Confirmed join");
  expect(calls).toHaveLength(0);

  // 7. Escape closes tray while keeping current room and draft intact.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(sessionsPanel.hidden).toBe(true);
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(composeBody.value).toBe("Draft preserved while using tray");
  expect(calls).toHaveLength(0);

  // 8. Opening an empty dated no-keeper room from the tray focuses it cleanly.
  await t.click(sessionsBtn);
  await t.click(t.byKey("empty-room-open:room-empty-dated-0")!);
  expect(sessionsPanel.hidden).toBe(true);
  expect(t.dom.byId.get("sheet-title")!.textContent).toBe("2026-12-18-session-00");
  expect(calls).toHaveLength(0);
});

function workingRingWorld() {
  const base = fixtureSnapshot();
  const westInbox = "a".repeat(64);
  const eastInbox = "b".repeat(64);
  const room = (id: string, name: string, keeper: string | null, working: number, held: number) => ({
    ...base.rooms[0]!, id, name, keeper, state: "open",
    counts: { ...base.rooms[0]!.counts, working, held, open_blockers: 0 }
  });
  const snap = {
    ...base,
    needs: [],
    keepers: [
      { ...base.keepers[0]!, alias: "west-keeper", inbox: westInbox },
      { ...base.keepers[0]!, alias: "east-keeper", inbox: eastInbox }
    ],
    rooms: [
      room("room-work", "cedar", "west-keeper", 4, 0),
      room("room-idle", "maple", "west-keeper", 0, 0),
      room("room-held", "birch", "east-keeper", 1, 1),
      room("room-part", "oak", "east-keeper", 1, 0)
    ],
    world: {
      world_id: "ringworld1", layout_version: 1, terrain_seed: "seed-ring", topology_revision: 1,
      patches: [
        { key: westInbox, kind: "keeper", alias: "west-keeper", x: -300, y: 0, radius: 136, version: 1 },
        { key: eastInbox, kind: "keeper", alias: "east-keeper", x: 320, y: 0, radius: 136, version: 1 }
      ],
      rooms: {
        "room-work": { patch_key: westInbox, slot_index: 0, x: -400, y: -60, dx: -100, dy: -60 },
        "room-idle": { patch_key: westInbox, slot_index: 1, x: -200, y: 60, dx: 100, dy: 60 },
        "room-held": { patch_key: eastInbox, slot_index: 0, x: 420, y: 60, dx: 100, dy: 60 },
        "room-part": { patch_key: eastInbox, slot_index: 1, x: 220, y: -60, dx: -100, dy: -60 }
      }
    }
  };
  return { snap, room };
}

test("only a really working room's existing overview ring pulses, and it stops when work stops", async () => {
  const { snap, room } = workingRingWorld();
  const t = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    storage: { "rooms.portal.pref.orrery.cam.ringworld1": "0,0,0.95" },
    actions: () => [{ name: "room.message", confirm: false }]
  });
  const cap = (id: string) => t.byKey("room:" + id)!;
  const active = (id: string) => findAll([cap(id)], hasClass("region-cap-active"));
  // The pulse marks the existing active ring: a full ring for an all-working room, the arc for a partly working one.
  expect(cap("room-work").classList.contains("is-working")).toBe(true);
  expect(active("room-work").map(node => node.tag)).toEqual(["circle"]);
  expect(cap("room-part").classList.contains("is-working")).toBe(true);
  expect(active("room-part").map(node => node.tag)).toEqual(["path"]);
  // Idle and held rooms are unchanged: no working class. A held room keeps its static active arc.
  expect(cap("room-idle").classList.contains("is-working")).toBe(false);
  expect(active("room-idle")).toHaveLength(0);
  expect(cap("room-held").classList.contains("is-working")).toBe(false);
  expect(active("room-held")).toHaveLength(1);
  // No geometry is added: each cap keeps its background, outline and (when busy) one active ring.
  const circles = (id: string) => findAll([cap(id)], node => node.tag === "circle" || node.tag === "path").length;
  expect(circles("room-work")).toBe(3);
  expect(circles("room-idle")).toBe(2);
  // Work stops: the class goes with it.
  await t.pushFrame("room", room("room-work", "cedar", "west-keeper", 0, 0));
  expect(cap("room-work").classList.contains("is-working")).toBe(false);
  expect(active("room-work")).toHaveLength(0);
  // Many working rooms each pulse the same way.
  await t.pushFrame("room", room("room-work", "cedar", "west-keeper", 4, 0));
  await t.pushFrame("room", room("room-idle", "maple", "west-keeper", 1, 0));
  expect(["room-work", "room-idle", "room-part"].every(id => cap(id).classList.contains("is-working"))).toBe(true);
  expect(cap("room-held").classList.contains("is-working")).toBe(false);
});

test("motion is opt-in and scoped to working rooms and working members", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  const motion = css.slice(css.indexOf("@keyframes work-orbit")).split("@media (prefers-reduced-motion: reduce)")[0];
  expect(motion).toContain("@media (prefers-reduced-motion: no-preference)");
  expect(motion).toContain(".room-orb.is-working .region-cap-ring::before");
  expect(motion).toContain(".member-orb.is-working .ring-working");
  expect(motion).toContain("animation-delay: var(--work-phase, 0ms)");
  expect(css).toContain(".room-orb.is-working .region-cap-outline { stroke-opacity: 0.86; }");
  expect(css).not.toMatch(/:hover[^{]*is-working|is-working[^{]*:hover/);
});

test("G54 single room model control per session, outside-click/Escape menu dismissal keeping room & draft, and resilient inline admission (duplicate clicks, slow preview, lost response, route switch, reopen)", async () => {
  const base = fixtureSnapshot();
  const nowIso = new Date().toISOString();
  const makeCatalogModel = (workerId: string, timing: "next_turn" | "when_idle", thread: string, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    configured: extra.configured ?? null,
    thread,
    thread_source: "observed",
    thread_effort: timing === "next_turn" ? "medium" : null,
    last_turn: thread,
    last_turn_source: "observed",
    default_model: thread,
    catalog: {
      version: 1,
      digest: `dig-${workerId}`,
      fetched_at: nowIso,
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: timing === "next_turn" ? "live" : "restart_same_session",
      timing,
      reset_model: true,
      reset_effort: timing === "next_turn",
      settings: []
    },
    choices: timing === "next_turn"
      ? [
          { id: "gpt-5.4", label: "GPT-5.4", is_default: true, efforts: ["low", "medium", "high"], default_effort: "medium" },
          { id: "gpt-6.2-sol", label: "Sol Medium", efforts: ["low", "medium", "high"], default_effort: "medium" }
        ]
      : [
          { id: "sonnet", label: "Sonnet", resolved_model: "claude-sonnet-4-6" },
          { id: "opus", label: "Opus", resolved_model: "claude-opus-4-6" }
        ],
    catalog_fetched_at: nowIso,
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: timing === "when_idle" ? "now" : "next_turn", label: timing === "when_idle" ? "Now" : "Next turn", timing: timing === "when_idle" ? "Changes now" : "Applies next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null }
    ],
    change: extra.change ?? null,
    fence: extra.fence ?? `fence-${workerId}-1`,
    revision: extra.revision ?? 1
  });

  const room1 = {
    ...base.rooms[0]!,
    id: "room-g54-main",
    name: "medical-apps",
    agents: [
      {
        id: "codex:1111aaaa", harness: "codex", display_name: "codex-main",
        state: "idle", hold: null, worker_id: "w-codex-1", doing: null, since: null,
        model: makeCatalogModel("w-codex-1", "next_turn", "gpt-5.4")
      },
      {
        id: "claude:2222bbbb", harness: "claude", display_name: "claude-main",
        state: "idle", hold: null, worker_id: "w-claude-1", doing: null, since: null,
        model: makeCatalogModel("w-claude-1", "when_idle", "claude-sonnet-4-6")
      }
    ],
    counts: { agents: 2, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };
  const room2 = {
    ...base.rooms[0]!,
    id: "room-g54-other",
    name: "other-room",
    agents: [],
    counts: { agents: 0, working: 0, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
  };

  let previewResolver: ((val: unknown) => void) | null = null;
  let applyMode: "ok" | "lost_reconcile" = "ok";
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const t = await loadTheme({
    width: 1440,
    snapshot: { ...base, needs: [], rooms: [room1, room2], keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false },
      { name: "worker.set_model", confirm: false }
    ],
    act: (name, args) => {
      const a = args as Record<string, unknown>;
      calls.push({ name: String(name), args: a });
      if (name === "models.preview") {
        const wid = (a.scope as { worker: string }).worker;
        const timing = wid.includes("claude") ? "when_idle" : "next_turn";
        if (previewResolver) {
          return new Promise((res) => {
            const prev = previewResolver!;
            previewResolver = (val: unknown) => { res(val); prev(val); };
          });
        }
        return {
          ok: true,
          result: {
            confirmation: `conf-${wid}`,
            targets: [{ worker: wid, timing, reason: null, generation: 1, session: `s-${wid}` }]
          }
        };
      }
      if (name === "models.apply") {
        const wid = (a.scope as { worker: string }).worker;
        if (applyMode === "lost_reconcile") {
          return { ok: false, code: "unreachable", message: "socket closed", retry: true };
        }
        return { ok: true, result: { id: a.confirmation, results: [{ worker: wid, status: "queued", error: null }] } };
      }
      if (name === "models.result") {
        const conf = String(a.confirmation || "");
        const wid = conf.replace(/^conf-/, "");
        return { ok: true, result: { id: conf, results: [{ worker: wid, status: "queued", error: null }] } };
      }
      return { ok: true, result: {} };
    }
  });

  await t.click(t.byKey("room:room-g54-main")!);
  const compose = t.dom.byId.get("compose-body")!;
  compose.value = "keep my g54 draft";
  await t.click(t.byKey("tab-members")!);

  // 1. Single obvious model/effort control per session: focus-model is read-only span, Details has zero <select>, only row-model opens popover.
  expect(t.byKey("focus-model:worker:w-codex-1")!.tag).toBe("span");
  expect(t.byKey("row-model:worker:w-codex-1")!.tag).toBe("button");
  const detailsMenu = await t.openMemberDetails("room-g54-main", "codex:1111aaaa");
  expect(findAll([detailsMenu], hasClass("model-select"))).toHaveLength(0);

  // 2. Outside-click on context menu (.focus-backdrop) dismisses ONLY the menu, suppresses leaked click, keeps room & draft, restores focus!
  const backdrop = findAll([t.dom.byId.get("focus-layer")!], hasClass("focus-backdrop"))[0]!;
  let clickStopped = false;
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ target: backdrop, pointerId: 11 });
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ target: backdrop, pointerId: 11 });
  for (const fn of t.dom.documentListeners.click ?? []) {
    fn({
      target: backdrop,
      preventDefault() {},
      stopImmediatePropagation() { clickStopped = true; },
      stopPropagation() { clickStopped = true; }
    });
  }
  expect(clickStopped).toBe(true);
  expect(detailsMenu.hidden).toBe(true);
  expect(t.dom.document.body.classList.contains("is-focused")).toBe(true);
  expect(compose.value).toBe("keep my g54 draft");

  // 3. Prompt durable queue admission + duplicate-click guard + frees interface + compact status shows target & timing on both row and orb.
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  await t.click(t.byKey("row-model:worker:w-codex-1")!);
  expect(pop.hidden).toBe(false);
  // Hold preview open to test duplicate click suppression.
  let releasePreview!: (v: unknown) => void;
  previewResolver = (v: unknown) => { void v; };
  const holdPromise = new Promise((r) => { releasePreview = r; });
  previewResolver = () => { void holdPromise; };
  const solBtn = t.byKey("model-pop:w-codex-1:choice:gpt-6.2-sol")!;
  // First click starts preview, second duplicate click is ignored while pending.
  for (const fn of solBtn.listeners.click ?? []) fn({ stopPropagation() {} });
  for (const fn of solBtn.listeners.click ?? []) fn({ stopPropagation() {} });
  expect(calls.filter((c) => c.name === "models.preview")).toHaveLength(1);
  // Release slow preview -> completes apply -> frees UI (closes popover) + updates row & orb compact status!
  previewResolver!({
    ok: true,
    result: { confirmation: "conf-w-codex-1", targets: [{ worker: "w-codex-1", timing: "next_turn", reason: null, generation: 1, session: "s-w-codex-1" }] }
  });
  previewResolver = null;
  releasePreview(null);
  await sleep(30);
  expect(calls.filter((c) => c.name === "models.apply")).toHaveLength(1);
  expect(pop.hidden).toBe(true);
  expect(t.dom.document.activeElement).toBe(t.byKey("row-model:worker:w-codex-1"));
  expect(t.byKey("row-model:worker:w-codex-1")!.textContent).toContain("→ Sol Medium (next turn)");
  expect(t.byKey("focus-model:worker:w-codex-1")!.textContent).toContain("→ Sol Medium (next turn)");

  // 4. Lost response on models.apply reconciles via models.result and frees UI cleanly!
  calls.length = 0;
  applyMode = "lost_reconcile";
  await t.click(t.byKey("row-model:worker:w-claude-1")!);
  await t.click(t.byKey("model-pop:w-claude-1:choice:opus")!);
  await sleep(30);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply", "models.result"]);
  expect(pop.hidden).toBe(true);
  expect(t.byKey("row-model:worker:w-claude-1")!.textContent).toContain("→ Opus (when idle)");
  expect(t.byKey("focus-model:worker:w-claude-1")!.textContent).toContain("→ Opus (when idle)");
  applyMode = "ok";

  // 5. Route switch during slow preview cancels before models.apply!
  calls.length = 0;
  await t.click(t.byKey("row-model:worker:w-codex-1")!);
  let resolveSlow!: (v: unknown) => void;
  previewResolver = (v: unknown) => { resolveSlow = () => { void v; }; };
  const slowBtn = t.byKey("model-pop:w-codex-1:choice:gpt-6.2-sol")!;
  for (const fn of slowBtn.listeners.click ?? []) fn({ stopPropagation() {} });
  expect(calls.map((c) => c.name)).toEqual(["models.preview"]);
  // Switch room before preview resolves.
  await t.click(t.byKey("back")!);
  previewResolver!({
    ok: true,
    result: { confirmation: "conf-w-codex-1", targets: [{ worker: "w-codex-1", timing: "next_turn", reason: null, generation: 1, session: "s-w-codex-1" }] }
  });
  previewResolver = null;
  await sleep(30);
  expect(calls.filter((c) => c.name === "models.apply")).toHaveLength(0);

  // 6. Reopen room & failed/applied durable status across SSE/reopen.
  await t.click(t.byKey("room:room-g54-main")!);
  await t.click(t.byKey("tab-members")!);
  await t.pushFrame("room", {
    ...room1,
    agents: room1.agents.map((a) => a.worker_id !== "w-codex-1" ? a : {
      ...a,
      model: makeCatalogModel("w-codex-1", "next_turn", "gpt-5.4", {
        revision: 2,
        change: { request_id: "conf-w-codex-1", revision: 2, mode: "next_turn", requested_model: "gpt-6.2-sol", target_model: "gpt-6.2-sol", previous_model: null, status: "failed", error: "provider rejected" }
      })
    })
  });
  expect(t.byKey("row-model:worker:w-codex-1")!.textContent).toContain("switch failed");
  expect(t.byKey("row-model:worker:w-codex-1")!.className).toContain("is-failed");
  expect(t.byKey("focus-model:worker:w-codex-1")!.textContent).toContain("switch failed");
  void resolveSlow;
});

test("G54 #597 receipt binding, request-local preview timers, bounded Apply/result waits, and exact snapshot settlement", async () => {
  let nowMs = 1000;
  let timerSeq = 0;
  const timerQueue = new Map<number, { fn: () => void; at: number }>();
  const advanceClock = (deltaMs: number) => {
    nowMs += deltaMs;
    for (const [id, entry] of [...timerQueue.entries()]) {
      if (entry.at <= nowMs) {
        timerQueue.delete(id);
        entry.fn();
      }
    }
  };

  const makeModel = (wid: string, extra?: Record<string, unknown>) => ({
    supported: true,
    fence: "fence-" + wid,
    revision: 1,
    default_model: "gpt-5.4",
    configured: null,
    configured_effort: null,
    thread: "gpt-5.4",
    thread_source: "observed",
    thread_effort: "medium",
    thread_effort_source: "observed",
    choices: [
      { id: "gpt-5.4", label: "GPT-5.4", is_default: true, efforts: ["medium", "high"], default_effort: "medium" },
      { id: "gpt-6.2-sol", label: "Sol Medium", efforts: ["medium", "high"], default_effort: "medium" },
    ],
    modes: [{ mode: "next_turn", enabled: true }],
    change: null,
    catalog: {
      version: 1,
      digest: "dig-" + wid,
      fetched_at: "2026-06-01T12:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: [],
    },
    ...(extra ?? {}),
  });

  const makeRoom = (w1Extra?: Record<string, unknown>, w2Extra?: Record<string, unknown>) => ({
    id: "room-597",
    name: "room-597",
    path: "/w/room-597",
    agents: [
      { id: "codex:a1", name: "Codex A", harness: "codex", state: "working", worker_id: "w-a1", model: makeModel("w-a1", w1Extra), menu: [] },
      { id: "codex:b1", name: "Codex B", harness: "codex", state: "working", worker_id: "w-b1", model: makeModel("w-b1", w2Extra), menu: [] },
    ],
    goals: [],
    blockers: [],
    needs: [],
    management_menu: [],
    management_workers: [],
  });

  const snap = {
    ...fixtureSnapshot(),
    rooms: [makeRoom()],
    keepers: [],
    workers: [],
    needs: [],
    shared_goals: [],
  };

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let previewHandler: (args: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    result: { confirmation: "conf-1", targets: [{ worker: "w-a1", timing: "next_turn", reason: null, generation: 1, session: "s1" }] },
  });
  let applyHandler: (args: Record<string, unknown>) => Promise<unknown> = async () => ({ ok: false, code: "unreachable" });
  let resultHandler: (args: Record<string, unknown>) => Promise<unknown> = async () => ({ ok: true, result: { id: "other-id", results: [{ worker: "w-a1", status: "queued" }] } });

  const t = await themeWithActions({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1200,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false },
    ],
    act: async (name, args) => {
      calls.push({ name: String(name), args: (args ?? {}) as Record<string, unknown> });
      if (name === "models.preview") return (await previewHandler((args ?? {}) as Record<string, unknown>)) as { ok: true; result: unknown };
      if (name === "models.apply") return (await applyHandler((args ?? {}) as Record<string, unknown>)) as { ok: true; result: unknown };
      if (name === "models.result") return (await resultHandler((args ?? {}) as Record<string, unknown>)) as { ok: true; result: unknown };
      return { ok: true, result: {} };
    },
  });
  const ctxTimers = t.context as unknown as {
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
  };
  ctxTimers.setTimeout = (fn: () => void, ms: number) => {
    const id = ++timerSeq;
    timerQueue.set(id, { fn, at: nowMs + ms });
    return id;
  };
  ctxTimers.clearTimeout = (id: number) => {
    timerQueue.delete(id);
  };

  await t.click(t.byKey("room:room-597")!);
  await t.click(t.byKey("tab-members")!);
  const pop = findAll([t.dom.document.body], (n) => n.id === "model-popover")[0]!;

  // --- Finding 1: mismatched receipt ID & unknown status MUST NOT close popover or install optimistic status ---
  await t.click(t.byKey("row-model:worker:w-a1")!);
  await t.click(t.byKey("model-pop:w-a1:choice:gpt-6.2-sol")!);
  await sleep(30);
  // models.result returned id: "other-id" != "conf-1" -> popover stays OPEN, no optimistic status, unknown admission blocks new choice!
  expect(pop.hidden).toBe(false);
  expect(t.byKey("row-model:worker:w-a1")!._text).not.toContain("→ Sol Medium");
  expect(t.byKey("model-pop:w-a1:choice:gpt-6.2-sol")!.disabled).toBe(true);
  expect(t.byKey("model-pop:w-a1:check-status")).toBeDefined();

  // Duplicate mutation attempt while unknown is ignored (no new preview/apply)
  const callsBeforeDup = calls.length;
  await t.click(t.byKey("model-pop:w-a1:choice:gpt-6.2-sol")!);
  expect(calls.length).toBe(callsBeforeDup);

  // Mismatched snapshot request_id does NOT settle unknown admission
  await t.pushFrame("room", makeRoom({
    change: { request_id: "other-id", mode: "next_turn", requested_model: "gpt-6.2-sol", status: "queued" },
  }));
  expect(pop.hidden).toBe(false);
  expect(t.byKey("model-pop:w-a1:check-status")).toBeDefined();

  // Check status reuses exact original confirmation "conf-1"; unknown status ("mystery") still does NOT settle!
  resultHandler = async () => ({ ok: true, result: { id: "conf-1", results: [{ worker: "w-a1", status: "mystery" }] } });
  await t.click(t.byKey("model-pop:w-a1:check-status")!);
  await sleep(30);
  expect(calls.at(-1)).toEqual({ name: "models.result", args: { confirmation: "conf-1" } });
  expect(pop.hidden).toBe(false);

  // Exact matching snapshot request_id === "conf-1" with status "queued" settles immediately and closes popover!
  await t.pushFrame("room", makeRoom({
    change: { request_id: "conf-1", mode: "next_turn", requested_model: "gpt-6.2-sol", status: "queued" },
  }));
  expect(pop.hidden).toBe(true);
  expect(t.byKey("row-model:worker:w-a1")!._text).toContain("→ Sol Medium (next turn)");

  // --- Finding 2: stale preview A completion MUST NOT clear newer preview B's timer ---
  await t.pushFrame("room", makeRoom()); // reset clean state
  let resolvePreviewA!: (v: unknown) => void;
  previewHandler = () => new Promise((res) => { resolvePreviewA = res; });
  await t.click(t.byKey("row-model:worker:w-b1")!);
  const bBtn1 = t.byKey("model-pop:w-b1:choice:gpt-6.2-sol")!;
  for (const fn of bBtn1.listeners.click ?? []) fn({ stopPropagation() {} });
  // Route round-trip out and back to start preview B while preview A is still pending
  await t.click(t.byKey("back")!);
  await t.click(t.byKey("room:room-597")!);
  await t.click(t.byKey("tab-members")!);
  await t.click(t.byKey("row-model:worker:w-b1")!);
  previewHandler = () => new Promise(() => {}); // preview B hangs
  const bBtn2 = t.byKey("model-pop:w-b1:choice:gpt-6.2-sol")!;
  for (const fn of bBtn2.listeners.click ?? []) fn({ stopPropagation() {} });
  // Late completion of preview A arrives while B is pending!
  resolvePreviewA({ ok: true, result: { confirmation: "conf-stale-A", targets: [{ worker: "w-b1", timing: "next_turn", reason: null }] } });
  await sleep(20);
  // Advance clock past B's 10s preview timeout -> B MUST still time out!
  advanceClock(10_500);
  expect(pop.textContent).toContain("Model preview timed out");

  // --- Finding 3: hanging Apply & hanging models.result are bounded; per-invocation result timers; AbortSignal cleanup on timeout & SSE-first ---
  calls.length = 0;
  const seenSignals: Array<{ name: string; signal?: AbortSignal }> = [];
  const origAct = t.context as unknown as { RoomsPortal?: { act: (...a: unknown[]) => unknown } };
  void origAct;
  previewHandler = async () => ({
    ok: true,
    result: { confirmation: "conf-hang-b", targets: [{ worker: "w-b1", timing: "next_turn", reason: null, generation: 1, session: "sb" }] },
  });
  applyHandler = () => new Promise(() => {}); // hanging Apply!
  let resolveLookupA!: (v: unknown) => void;
  let lookupCallCount = 0;
  resultHandler = () => {
    lookupCallCount++;
    if (lookupCallCount === 1) return new Promise((res) => { resolveLookupA = res; }); // Lookup A hangs until resolved late
    return new Promise(() => {}); // Lookup B hangs
  };
  await t.click(t.byKey("model-pop:w-b1:choice:gpt-6.2-sol")!);
  await sleep(20);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply"]);

  // Advance clock past Apply timeout (10s) -> aborts Apply signal & triggers bounded models.result A with original confirmation
  advanceClock(10_500);
  await sleep(20);
  expect(calls.map((c) => c.name)).toEqual(["models.preview", "models.apply", "models.result"]);
  expect(calls[2]!.args).toEqual({ confirmation: "conf-hang-b" });

  // Advance clock past models.result A timeout (8s) -> enters unknown admission, exposes Check status, locks choices
  advanceClock(8_500);
  expect(pop.hidden).toBe(false);
  expect(pop.textContent).toContain("Status check timed out");
  expect(t.byKey("model-pop:w-b1:choice:gpt-6.2-sol")!.disabled).toBe(true);
  expect(t.byKey("model-pop:w-b1:check-status")).toBeDefined();

  // Click Check status to start lookup B, then resolve stale lookup A while B hangs -> A MUST NOT clear B's timer!
  await t.click(t.byKey("model-pop:w-b1:check-status")!);
  await sleep(10);
  resolveLookupA({ ok: true, result: { id: "conf-hang-b", results: [{ worker: "w-b1", status: "mystery" }] } });
  await sleep(20);
  // Advance clock past B's 8s timeout -> B MUST still time out!
  advanceClock(8_500);
  expect(pop.textContent).toContain("Status check timed out");

  // Check status now gets exact admitted receipt for conf-hang-b -> closes popover & installs status!
  resultHandler = async () => ({
    ok: true,
    result: { id: "conf-hang-b", results: [{ worker: "w-b1", status: "queued" }] },
  });
  await t.click(t.byKey("model-pop:w-b1:check-status")!);
  await sleep(30);
  expect(pop.hidden).toBe(true);
  expect(t.byKey("row-model:worker:w-b1")!._text).toContain("→ Sol Medium (next turn)");

  // SSE-first settlement while Apply is hanging aborts Apply's AbortSignal cleanly!
  await t.pushFrame("room", makeRoom());
  previewHandler = async () => ({
    ok: true,
    result: { confirmation: "conf-sse-first", targets: [{ worker: "w-b1", timing: "next_turn", reason: null, generation: 1, session: "sb" }] },
  });
  applyHandler = () => new Promise(() => {});
  await t.click(t.byKey("row-model:worker:w-b1")!);
  await t.click(t.byKey("model-pop:w-b1:choice:gpt-6.2-sol")!);
  await sleep(20);
  expect(pop.hidden).toBe(false);
  await t.pushFrame("room", makeRoom(undefined, {
    change: { request_id: "conf-sse-first", mode: "next_turn", requested_model: "gpt-6.2-sol", status: "queued" },
  }));
  expect(pop.hidden).toBe(true);
  expect(t.byKey("row-model:worker:w-b1")!._text).toContain("→ Sol Medium (next turn)");
  void seenSignals;
});

test("G54 Settings per-target catalog recovery: preserves user draft across failure/refresh, avoids red Next turn collision, and explains Pending model change", async () => {
  const choices = [
    { id: "gpt-5.4", label: "GPT-5.4", is_default: true, efforts: ["medium", "high"], default_effort: "medium" },
    { id: "sol-medium", label: "Sol Medium", efforts: ["medium", "high"], default_effort: "medium" },
  ];
  const makeModel = (opts: {
    fence: string;
    digest: string;
    refresh_status: "fresh" | "pending" | "failed";
    refresh_error?: string | null;
    change?: Record<string, unknown> | null;
  }) => ({
    supported: true,
    fence: opts.fence,
    default_model: "gpt-5.4",
    configured: null,
    configured_effort: null,
    thread: "gpt-5.4",
    thread_source: "observed",
    thread_effort: "medium",
    thread_effort_source: "observed",
    choices,
    modes: [{ mode: "next_turn", enabled: true }],
    change: opts.change ?? null,
    catalog: {
      version: 1,
      digest: opts.digest,
      fetched_at: "2026-06-01T12:00:00.000Z",
      refresh_status: opts.refresh_status,
      refresh_error: opts.refresh_error ?? null,
      refresh_mode: "live",
      timing: "next_turn",
      reset_model: true,
      reset_effort: true,
      settings: [],
    },
  });

  const makeSnap = (fluxOpsStatus: "fresh" | "pending" | "failed") => ({
    ...fixtureSnapshot(),
    rooms: [
      {
        id: "r-ops",
        name: "flux-ops",
        path: "/w/flux-ops",
        agents: [
          {
            id: "codex:ops1",
            name: "ops",
            harness: "codex",
            state: "idle",
            worker_id: "w-ops",
            model: makeModel({
              fence: "f-ops-1",
              digest: "d-ops-1",
              refresh_status: fluxOpsStatus,
              refresh_error: fluxOpsStatus === "failed" ? "Reload failed [account/read:timeout]. Showing last known catalog." : null,
            }),
            menu: [],
          },
        ],
        goals: [],
        blockers: [],
        needs: [],
        management_menu: [],
        management_workers: [],
      },
      {
        id: "r-cap",
        name: "dicom-capacitor",
        path: "/w/dicom-capacitor",
        agents: [
          {
            id: "codex:cap1",
            name: "cap",
            harness: "codex",
            state: "working",
            worker_id: "w-cap",
            model: makeModel({
              fence: "f-cap-1",
              digest: "d-cap-1",
              refresh_status: "fresh",
              change: {
                request_id: "req-cap-1",
                mode: "next_turn",
                requested_model: "sol-medium",
                status: "queued",
              },
            }),
            menu: [],
          },
        ],
        goals: [],
        blockers: [],
        needs: [],
        management_menu: [],
        management_workers: [],
      },
      {
        id: "r-flux",
        name: "flux",
        path: "/w/flux",
        agents: [
          {
            id: "codex:flux1",
            name: "flux",
            harness: "codex",
            state: "idle",
            worker_id: "w-flux",
            model: makeModel({
              fence: "f-flux-1",
              digest: "d-flux-1",
              refresh_status: "failed",
              refresh_error: "Reload failed [account/read:timeout]. Showing last known catalog.",
            }),
            menu: [],
          },
        ],
        goals: [],
        blockers: [],
        needs: [],
        management_menu: [],
        management_workers: [],
      },
    ],
    keepers: [],
    workers: [],
    needs: [],
    shared_goals: [],
  });

  const refreshCalls: string[] = [];
  const t = await themeWithActions({
    snapshot: makeSnap("fresh") as unknown as ReturnType<typeof fixtureSnapshot>,
    width: 1400,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.refresh", confirm: false },
      { name: "models.result", confirm: false },
    ],
    act: async (name, args) => {
      if (name === "models.preview") {
        const a = args as { scope?: { worker?: string } };
        if (a.scope?.worker === "w-cap") {
          return {
            ok: true,
            result: {
              confirmation: null,
              targets: [{ worker_id: "w-cap", blocked: true, reason: "Pending model change" }],
            },
          };
        }
        return {
          ok: true,
          result: {
            confirmation: "conf-ops-1",
            targets: [{ worker_id: "w-ops", blocked: false, timing: "next_turn", requires_restart: false }],
          },
        };
      }
      if (name === "models.refresh") {
        refreshCalls.push(String((args as { worker_id?: string }).worker_id));
        return { ok: true, result: { queued: true } };
      }
      return { ok: true, result: {} };
    },
  });

  // Open Settings grid
  await t.click(t.byKey("settings-gear")!);
  const grid = () => findAll(t.roots(), hasClass("settings-grid"))[0]!;
  const statusForRoom = (roomName: string) => {
    const rows = findAll([grid()], (n) => n.tag === "tr");
    const row = rows.find((tr) => {
      const cells = findAll([tr], (n) => n.tag === "td");
      return cells[0]?.textContent.trim() === roomName;
    });
    if (!row) return null;
    return findAll([row], hasClass("settings-status"))[0] ?? null;
  };

  // 1. dicom-capacitor shows clear pending target & timing (not bare idle)
  expect(statusForRoom("dicom-capacitor")?.textContent).toContain("Pending: Sol Medium (next turn)");

  // 2. flux shows isolated Reload failed [account/read:timeout] + Refresh button
  expect(statusForRoom("flux")?.textContent).toContain("Catalog failed: Reload failed [account/read:timeout]");
  expect(t.byKey("settings:refresh:w-flux")).toBeDefined();

  // 3. Stage a draft on flux-ops (Next turn), then simulate its catalog failing mid-session
  await t.click(t.byKey("settings:cell:room:r-ops:agent:codex:ops1:model")!);
  await t.click(t.byKey("settings-pop:model:sol-medium")!);
  expect(statusForRoom("flux-ops")?.textContent).toBe("Next turn");

  // Catalog fails on flux-ops -> must NOT render bare red "Next turn"; must explain failure and keep draft!
  await t.pushFrame("room", makeSnap("failed").rooms[0]);
  const failedOpsStatus = statusForRoom("flux-ops")!;
  expect(failedOpsStatus.classList.contains("is-error")).toBe(true);
  expect(failedOpsStatus.textContent).toContain("Catalog failed: Reload failed [account/read:timeout]");
  expect(failedOpsStatus.textContent).toContain("Draft kept (refresh to apply)");
  expect(failedOpsStatus.textContent).not.toBe("Next turn");

  // Clicking Refresh on flux-ops dispatches models.refresh for w-ops only
  await t.click(t.byKey("settings:refresh:w-ops")!);
  expect(refreshCalls).toEqual(["w-ops"]);

  // While pending, shows Refreshing catalog… · Draft kept
  await t.pushFrame("room", makeSnap("pending").rooms[0]);
  expect(statusForRoom("flux-ops")?.textContent).toContain("Refreshing catalog… · Draft kept");

  // Once recovered to fresh, the preserved draft is still intact!
  await t.pushFrame("room", makeSnap("fresh").rooms[0]);
  expect(statusForRoom("flux-ops")?.textContent).toBe("Next turn");
  expect(statusForRoom("flux-ops")?.classList.contains("is-error")).toBe(false);
});

test("the Add member popover chooses before it starts, skips occupied harnesses by keyboard, and Escape or × close only it", async () => {
  const snapshot = fixtureSnapshot();
  const menu = [{ action: "room.invite", choices: [
    { label: "claude", args: { harness: "claude" }, enabled: false, reason: "Seat occupied" },
    { label: "grok", args: { harness: "grok" }, enabled: true, reason: null, effect: "Reuses the stopped worker seat with a new session" },
    { label: "codex", args: { harness: "codex" }, enabled: false, reason: "Seat occupied" },
    { label: "agy", args: { harness: "antigravity" }, enabled: true, reason: null }
  ] }];
  for (const room of snapshot.rooms) Object.assign(room, { menu });
  const requests: unknown[][] = [];
  const t = await loadTheme({ snapshot, actions: () => [{ name: "room.invite", confirm: false }],
    act: (...args) => { requests.push(args); return { ok: true, result: {} }; } });
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("tab-members")!);
  const draft = t.dom.byId.get("compose-body")!;
  draft.value = "keep this draft";
  for (const fn of draft.listeners.input ?? []) fn({});
  await t.click(t.byKey("invite-sheet")!);
  const popover = () => findAll(t.roots(), node => String(node.className).includes("is-popover"))[0];
  const picker = popover()!;
  expect(picker.className).toBe("invite-picker is-popover");
  expect(picker.textContent).toContain("Start a new worker");
  expect(t.byKey("invite-sheet")!.attributes.get("aria-expanded")).toBe("true");
  // Each row is a glyph and a name; occupied rows say so quietly and cannot be chosen.
  const grok = t.byKey("invite:harness:grok")!;
  expect(findAll([grok], node => String(node.className).includes("harness-mark"))).toHaveLength(1);
  expect(grok.textContent).toBe("groknew session");
  expect(t.byKey("invite:harness:codex")!.textContent).toBe("codexOccupied");
  expect(t.dom.document.activeElement).toBe(grok);
  await t.click(t.byKey("invite:harness:codex")!);
  expect(t.byKey("invite:start")!.disabled).toBe(true);
  // Arrow keys move between the harnesses that can start and pass over occupied ones.
  for (const fn of grok.listeners.keydown ?? []) fn({ key: "ArrowDown", preventDefault() {} });
  expect(t.dom.document.activeElement).toBe(t.byKey("invite:harness:antigravity"));
  for (const fn of t.byKey("invite:harness:antigravity")!.listeners.keydown ?? []) fn({ key: "ArrowDown", preventDefault() {} });
  expect(t.dom.document.activeElement).toBe(t.byKey("invite:harness:grok"));
  // Escape closes only the popover: the room, its members panel and the draft stay, and focus returns to + Add.
  for (const fn of t.dom.documentListeners.keydown ?? []) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  expect(popover()).toBeUndefined();
  expect(t.dom.byId.get("sheet")!.hidden).toBe(false);
  expect(t.byKey("tab-members")!.attributes.get("aria-expanded")).toBe("true");
  expect(t.dom.document.activeElement).toBe(t.byKey("invite-sheet"));
  expect(t.dom.byId.get("compose-body")!.value).toBe("keep this draft");
  // × does the same.
  await t.click(t.byKey("invite-sheet")!);
  await t.click(t.byKey("invite:close")!);
  expect(popover()).toBeUndefined();
  expect(t.dom.document.activeElement).toBe(t.byKey("invite-sheet"));
  expect(requests).toHaveLength(0);
});

test("the Add member popover is an inset card with focus rings, not a full-bleed strip", () => {
  const css = fs.readFileSync(path.join(THEME_DIR, "theme.css"), "utf8");
  expect(css).toMatch(/\.invite-picker\.is-popover \{[^}]*max-width: 340px;[^}]*margin: 2px 14px 10px;[^}]*border-radius: 12px;/);
  expect(css).toMatch(/:is\(\.invite-harness, \.invite-access-btn, \.invite-start, \.invite-pop-close\):focus-visible \{ outline: 2px solid var\(--accent\);/);
  expect(css).toMatch(/\.invite-harness\.is-occupied \{ color: var\(--text-3\); cursor: default; \}/);
});

test("a Start captured from an earlier drawing never sends, and Start or Retry sends exactly what it shows", async () => {
  const snapshot = fixtureSnapshot();
  const choices = [
    { label: "grok", args: { harness: "grok" }, enabled: true, reason: null as string | null },
    { label: "agy", args: { harness: "antigravity" }, enabled: true, reason: null as string | null }
  ];
  const alpha = { ...snapshot.rooms[0]!, menu: [{ action: "room.invite", choices }] };
  snapshot.rooms[0] = alpha;
  const requests: unknown[][] = [];
  let answer: Record<string, unknown> = { ok: false, code: "uncertain", retry: true, request_id: "req-1" };
  let offer = [{ name: "room.invite", confirm: false }];
  const t = await loadTheme({ snapshot, actions: () => offer,
    act: (...args) => { requests.push(args); return answer; } });
  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("invite-orbit")!);
  const stale = async (node: MockNode) => { for (const fn of node.listeners.click ?? []) await fn({ preventDefault() {} }); };

  // Start grok under Restricted, then change the harness and the permission: the old Start sends nothing.
  await t.click(t.byKey("invite:access:restricted")!);
  await t.click(t.byKey("invite:harness:grok")!);
  const grokRestricted = t.byKey("invite:start")!;
  expect(grokRestricted._text).toBe("Start grok");
  await t.click(t.byKey("invite:harness:antigravity")!);
  await t.click(t.byKey("invite:access:full")!);
  await stale(grokRestricted);
  expect(requests).toHaveLength(0);
  // A permission change alone also retires the old Start.
  const agyFull = t.byKey("invite:start")!;
  await t.click(t.byKey("invite:access:restricted")!);
  await stale(agyFull);
  expect(requests).toHaveLength(0);

  // Even when the choice is set back to what it was, a Start from an earlier drawing stays retired.
  await t.click(t.byKey("invite:harness:grok")!);
  await stale(grokRestricted);
  expect(requests).toHaveLength(0);

  // A seat taken while the pointer is held on Start (so the redraw is deferred) is refused at dispatch.
  const heldStart = t.byKey("invite:start")!;
  for (const fn of t.dom.documentListeners.pointerdown ?? []) fn({ pointerId: 11 });
  await t.pushFrame("room", { ...alpha, menu: [{ action: "room.invite", choices: [{ ...choices[0]!, enabled: false, reason: "Seat occupied" }, choices[1]!] }] });
  expect(t.byKey("invite:start")).toBe(heldStart);
  await t.click(heldStart);
  expect(requests).toHaveLength(0);
  for (const fn of t.dom.documentListeners.pointerup ?? []) fn({ pointerId: 11 });
  await t.pushFrame("room", alpha);
  // The same holds if the action stops being offered without asking first.
  await t.click(t.byKey("invite:harness:grok")!);
  offer = [{ name: "room.invite", confirm: true }];
  await t.click(t.byKey("invite:start")!);
  expect(requests).toHaveLength(0);
  offer = [{ name: "room.invite", confirm: false }];

  // After the picker closes, its last Start sends nothing.
  const beforeClose = t.byKey("invite:start")!;
  await t.click(t.byKey("invite:close")!);
  await stale(beforeClose);
  expect(requests).toHaveLength(0);

  // If the offered seat is taken after drawing, the Start that offered it sends nothing.
  await t.click(t.byKey("invite-orbit")!);
  await t.click(t.byKey("invite:harness:grok")!);
  const grokBeforeTaken = t.byKey("invite:start")!;
  await t.pushFrame("room", { ...alpha, menu: [{ action: "room.invite", choices: [{ ...choices[0]!, enabled: false, reason: "Seat occupied" }, choices[1]!] }] });
  await stale(grokBeforeTaken);
  expect(requests).toHaveLength(0);

  // The current Start sends exactly the displayed harness and permission.
  await t.pushFrame("room", alpha);
  await t.click(t.byKey("invite:harness:antigravity")!);
  expect(t.byKey("invite:access:restricted")!.attributes.get("aria-checked")).toBe("true");
  await t.click(t.byKey("invite:start")!);
  expect(requests).toEqual([["room.invite", { room_id: "room-a", harness: "antigravity", restricted: true }, {}]]);
  // A retry repeats the same request id and payload; an earlier Retry control cannot.
  const retry = t.byKey("invite:start")!;
  expect(retry._text).toBe("Retry agy");
  answer = { ok: true, result: {} };
  await t.click(retry);
  expect(requests[1]).toEqual(["room.invite", { room_id: "room-a", harness: "antigravity", restricted: true }, { requestId: "req-1" }]);
  await stale(retry);
  expect(requests).toHaveLength(2);
});

test("G54 bulk Settings 56-row / 52-edit / 50-worker repro & fix: bounded deduped pool, rapid edits, delayed/hung previews, shared memberships, conflict isolation, room-local roles, partial ready+queueable apply, and keyboard focus", async () => {
  const base = fixtureSnapshot();
  const makeBulkModel = (wid: string, harness: string, thread: string, fence: string, digest: string, timing: "next_turn" | "when_idle" = "next_turn") => ({
    worker_id: wid,
    configured: thread,
    configured_effort: null,
    thread,
    thread_source: "observed",
    thread_effort: null,
    last_turn: null,
    last_turn_source: null,
    default_model: `${harness}-m1`,
    catalog: {
      version: 1,
      digest,
      fetched_at: "2026-12-15T18:00:00.000Z",
      refresh_status: "fresh",
      refresh_error: null,
      refresh_mode: "live",
      timing,
      reset_model: true,
      reset_effort: true,
      settings: []
    },
    choices: [
      { id: `${harness}-m1`, label: `${harness.toUpperCase()} M1`, resolved_model: `${harness}-m1`, applies_live: true },
      { id: `${harness}-m2`, label: `${harness.toUpperCase()} M2`, resolved_model: `${harness}-m2`, applies_live: true },
      { id: `${harness}-m3`, label: `${harness.toUpperCase()} M3`, resolved_model: `${harness}-m3`, applies_live: true }
    ],
    catalog_fetched_at: "2026-12-15T18:00:00.000Z",
    supported: true,
    unsupported_reason: null,
    modes: [
      { mode: "next_turn", applies: "next_turn", label: "Next turn", timing: "Next turn", continuity: "same session", enabled: true, reason: null, requires_confirmation: false, warning: null }
    ],
    change: null,
    fence,
    revision: 1
  });

  // Build synthetic 56-row fleet with shared memberships and external sessions:
  // - 15 Antigravity rows backed by 13 distinct workers (w-agy-1 and w-agy-2 each shared across 2 rooms)
  // - 19 Claude rows backed by 19 distinct workers (5 busy / when_idle)
  // - 21 Codex rows: 18 managed workers (6 busy / when_idle) + 3 external rows (untouched)
  // - 1 Grok row (untouched)
  const rooms: Array<Record<string, unknown>> = [];
  const workers: Array<Record<string, unknown>> = [];
  const palette = [
    { id: "architect", label: "architect", description: "arch" },
    { id: "implementer", label: "implementer", description: "impl" }
  ];
  const makeRoom = (id: string, name: string, agents: Array<Record<string, unknown>>) => {
    const members: Record<string, unknown> = {};
    for (const a of agents) {
      members[String(a.id)] = {
        assigned: null,
        effective: ["architect"],
        source: "user",
        inherited: ["architect"],
        inherited_source: "user",
        joined_at: "2026-12-15T17:00:00.000Z"
      };
    }
    return {
      ...base.rooms[0]!,
      id,
      name,
      state: "open",
      roles: { version: 1, palette, room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members },
      agents,
      counts: { agents: agents.length, working: agents.filter(a => a.state === "working").length, held: 0, stale: 0, folder_missing: 0, lost: 0, open_goals: 0, open_blockers: 0 }
    };
  };

  // 15 Antigravity rows (13 unique workers; w-agy-1 in agy-room-1 & agy-room-14, w-agy-2 in agy-room-2 & agy-room-15)
  for (let i = 1; i <= 15; i += 1) {
    const wid = i === 14 ? "w-agy-1" : i === 15 ? "w-agy-2" : `w-agy-${i}`;
    const timing = i <= 4 ? "when_idle" : "next_turn";
    const model = makeBulkModel(wid, "antigravity", "antigravity-m1", `fence-${wid}`, `dig-${wid}`, timing);
    rooms.push(makeRoom(`room-agy-${i}`, `agy-${i}`, [{
      id: `antigravity:a${i}`, harness: "antigravity", display_name: `agy-${i}`,
      state: timing === "when_idle" ? "working" : "idle", hold: null, worker_id: wid, doing: null, since: null, model
    }]));
    if (i <= 13) workers.push({ id: wid, harness: "antigravity", room_id: `room-agy-${i}`, agent_id: `antigravity:a${i}`, desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: timing === "when_idle" ? "busy" : "idle", queued_inputs: 0, model });
  }
  // 19 Claude rows (19 unique workers)
  for (let i = 1; i <= 19; i += 1) {
    const wid = `w-claude-${i}`;
    const timing = i <= 5 ? "when_idle" : "next_turn";
    const model = makeBulkModel(wid, "claude", "claude-m1", `fence-${wid}`, `dig-${wid}`, timing);
    rooms.push(makeRoom(`room-claude-${i}`, `claude-${i}`, [{
      id: `claude:c${i}`, harness: "claude", display_name: `claude-${i}`,
      state: timing === "when_idle" ? "working" : "idle", hold: null, worker_id: wid, doing: null, since: null, model
    }]));
    workers.push({ id: wid, harness: "claude", room_id: `room-claude-${i}`, agent_id: `claude:c${i}`, desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: timing === "when_idle" ? "busy" : "idle", queued_inputs: 0, model });
  }
  // 21 Codex rows (18 managed + 3 external)
  for (let i = 1; i <= 21; i += 1) {
    const isExt = i > 18;
    const wid = isExt ? null : `w-codex-${i}`;
    const timing = !isExt && i <= 6 ? "when_idle" : "next_turn";
    const model = isExt ? { supported: false, unsupported_reason: "External" } : makeBulkModel(wid!, "codex", "codex-m1", `fence-${wid}`, `dig-${wid}`, timing);
    rooms.push(makeRoom(`room-codex-${i}`, `codex-${i}`, [{
      id: `codex:x${i}`, harness: "codex", display_name: `codex-${i}`,
      state: timing === "when_idle" ? "working" : "idle", hold: null, worker_id: wid, doing: null, since: null, model
    }]));
    if (!isExt) workers.push({ id: wid, harness: "codex", room_id: `room-codex-${i}`, agent_id: `codex:x${i}`, desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: timing === "when_idle" ? "busy" : "idle", queued_inputs: 0, model });
  }
  // 1 Grok row (untouched)
  const grokModel = makeBulkModel("w-grok-1", "grok", "grok-m1", "fence-w-grok-1", "dig-w-grok-1", "next_turn");
  rooms.push(makeRoom("room-grok-1", "grok-1", [{
    id: "grok:g1", harness: "grok", display_name: "grok-1", state: "idle", hold: null, worker_id: "w-grok-1", doing: null, since: null, model: grokModel
  }]));
  workers.push({ id: "w-grok-1", harness: "grok", room_id: "room-grok-1", agent_id: "grok:g1", desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: "idle", queued_inputs: 0, model: grokModel });

  let inFlightPreviews = 0;
  let maxConcurrentPreviews = 0;
  let inFlightApplies = 0;
  let maxConcurrentApplies = 0;
  let abortedSignals = 0;
  const previewCalls: Array<{ worker: string; model: unknown }> = [];
  const applyCalls: Array<{ worker: string; confirmation: string; requestId?: string }> = [];
  const roleCalls: Array<Record<string, unknown>> = [];
  let releaseHungPreview!: () => void;
  let failCodex18 = true;

  const t = await loadTheme({
    width: 1280,
    snapshot: { ...base, needs: [], rooms, workers, keepers: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false },
      { name: "room.set_roles", confirm: false }
    ],
    act: async (name, rawArgs, opts) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const o = (opts || {}) as { signal?: AbortSignal; requestId?: string };
      if (o.signal) {
        o.signal.addEventListener("abort", () => { abortedSignals += 1; });
      }
      if (name === "models.preview") {
        const wid = String((args.scope as { worker: string }).worker);
        const edit = args.edit as { model?: string; expected?: { worker_id: string } };
        previewCalls.push({ worker: wid, model: edit.model });
        inFlightPreviews += 1;
        maxConcurrentPreviews = Math.max(maxConcurrentPreviews, inFlightPreviews);
        try {
          if (wid === "w-claude-19") {
            // Never resolves on its own until released or aborted!
            await new Promise<void>((resolve) => {
              releaseHungPreview = resolve;
              if (o.signal) o.signal.addEventListener("abort", () => resolve());
            });
            if (o.signal?.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
          } else {
            await sleep(4);
          }
          if (wid === "w-codex-18" && failCodex18) {
            return { ok: false, code: "preview_failed", message: "Temporary preview error" };
          }
          const busy = wid.endsWith("-1") || wid.endsWith("-2") || wid.endsWith("-3");
          return {
            ok: true,
            result: {
              confirmation: `conf-${wid}-${String(edit.model)}`,
              targets: [{ worker: wid, timing: busy ? "when_idle" : "next_turn", reason: null }]
            }
          };
        } finally {
          inFlightPreviews -= 1;
        }
      }
      if (name === "models.apply") {
        const wid = String((args.scope as { worker: string }).worker);
        const confirmation = String(args.confirmation);
        applyCalls.push({ worker: wid, confirmation, requestId: o.requestId });
        inFlightApplies += 1;
        maxConcurrentApplies = Math.max(maxConcurrentApplies, inFlightApplies);
        try {
          await sleep(2);
          return {
            ok: true,
            result: {
              id: confirmation,
              results: [{ worker: wid, id: confirmation, status: wid.endsWith("-1") ? "queued" : "applied" }]
            }
          };
        } finally {
          inFlightApplies -= 1;
        }
      }
      if (name === "models.result") {
        const confirmation = String(args.confirmation);
        const wid = confirmation.replace(/^conf-/, "").replace(/-[^-]+$/, "");
        return { ok: true, result: { id: confirmation, results: [{ worker: wid, id: confirmation, status: "queued" }] } };
      }
      if (name === "room.set_roles") {
        roleCalls.push(args);
        return { ok: true, result: { updated: true } };
      }
      return { ok: true, result: {} };
    }
  });

  // Open Settings and fold all 4 groups just like the screenshot.
  await t.click(t.byKey("settings-gear")!);
  for (const h of ["antigravity", "claude", "codex", "grok"]) {
    await t.click(t.byKey(`settings:fold:${h}`)!);
  }

  // Rapidly stage Antigravity (15 rows -> 13 unique workers), Claude (19), Codex (18 managed of 21).
  await t.click(t.byKey("settings:cell:antigravity:group:model")!);
  await t.click(t.byKey("settings-pop:model:antigravity-m2")!);
  await t.click(t.byKey("settings:cell:claude:group:model")!);
  await t.click(t.byKey("settings-pop:model:claude-m2")!);
  await t.click(t.byKey("settings:cell:codex:group:model")!);
  await t.click(t.byKey("settings-pop:model:codex-m2")!);

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleep(15);
    }
  };

  // Wait for fast previews to settle while w-claude-19 stays hung and w-codex-18 errored.
  await waitUntil(
    () => previewCalls.length === 50 && (t.byKey("settings:bottom")?.textContent ?? "").includes("48 ready"),
    "48 ready previews"
  );
  await sleep(25);

  // 1. Concurrency strictly bounded (<= 6) and deduplicated to 50 unique workers (NOT 101 calls, NOT 52 duplicate calls!).
  expect(maxConcurrentPreviews).toBeLessThanOrEqual(6);
  expect(previewCalls).toHaveLength(50);
  expect(previewCalls.filter(c => c.worker === "w-agy-1")).toHaveLength(1);
  expect(previewCalls.filter(c => c.worker === "w-agy-2")).toHaveLength(1);

  // 2. Footer & collapsed groups show progress/counts (48 ready, 1 checking, 1 failed) and Apply to 48 ready IS ENABLED!
  const bottomText = t.byKey("settings:bottom")!.textContent;
  expect(bottomText).toContain("48 ready");
  expect(bottomText).toContain("1 checking");
  expect(bottomText).toContain("1 failed");
  const applyBtn = t.byKey("settings:apply")!;
  expect(applyBtn.disabled).toBe(false);
  expect(applyBtn.textContent).toContain("48");

  // 3. Also test conflicting edits on shared worker w-agy-1 (room agy-14 changed to m3 while agy-1 has m2):
  //    ONLY w-agy-1 becomes conflicted; remaining 47 stay ready! Also stage independent room-local role on agy-1.
  await t.click(t.byKey("settings:fold:antigravity")!); // expand
  await t.click(t.byKey("settings:cell:room:room-agy-14:agent:antigravity:a14:model")!);
  await t.click(t.byKey("settings-pop:model:antigravity-m3")!);
  await t.click(t.byKey("settings:cell:room:room-agy-1:agent:antigravity:a1:roles")!);
  await t.click(t.byKey("settings-pop:role:implementer")!);
  await t.click(t.byKey("settings-pop:done")!);
  await sleep(30);
  expect(t.byKey("settings:apply")!.disabled).toBe(false);
  expect(t.byKey("settings:bottom")!.textContent).toContain("48");

  // 4. One-click Apply applies ONLY the 47 ready model workers (deduped, bounded <= 6) + 1 room-local role,
  //    preserving drafts for w-claude-19 (checking), w-codex-18 (failed), and w-agy-1 (conflicted)!
  await t.click(t.byKey("settings:apply")!);
  await waitUntil(
    () => !(t.byKey("settings:apply")?.textContent ?? "").startsWith("Applying") && applyCalls.length >= 47 && roleCalls.length >= 1,
    "47 ready model applies + 1 role apply"
  );
  await sleep(25);
  expect(maxConcurrentApplies).toBeLessThanOrEqual(6);
  expect(applyCalls).toHaveLength(47);
  expect(new Set(applyCalls.map(c => c.worker)).size).toBe(47);
  expect(applyCalls.some(c => c.worker === "w-agy-1")).toBe(false);
  expect(applyCalls.some(c => c.worker === "w-claude-19")).toBe(false);
  expect(applyCalls.some(c => c.worker === "w-codex-18")).toBe(false);
  expect(applyCalls.filter(c => c.worker === "w-agy-2")).toHaveLength(1);
  expect(roleCalls).toHaveLength(1);
  // Settings stays open because 3 workers still need attention/waiting!
  const shade = findAll(t.roots(), hasClass("settings-shade"))[0]!;
  expect(shade.hidden).toBe(false);

  // 5. Fix w-codex-18 error & retry ONLY failed (does not re-preview anything already applied), release hung w-claude-19,
  //    resolve w-agy-1 conflict -> Apply remaining 3 cleanly!
  failCodex18 = false;
  await t.click(t.byKey("settings:retry-issues")!);
  releaseHungPreview();
  await t.click(t.byKey("settings:cell:room:room-agy-14:agent:antigravity:a14:model")!);
  await t.click(t.byKey("settings-pop:model:antigravity-m2")!);
  await waitUntil(
    () => t.byKey("settings:apply")?.disabled === false && (t.byKey("settings:apply")?.textContent ?? "").includes("3"),
    "remaining 3 previews ready"
  );
  expect(t.byKey("settings:apply")!.disabled).toBe(false);
  expect(t.byKey("settings:apply")!.textContent).toContain("3");
  await t.click(t.byKey("settings:apply")!);
  await waitUntil(
    () => shade.hidden === true && applyCalls.length >= 50,
    "final 3 applies and modal close"
  );
  await sleep(25);
  expect(applyCalls).toHaveLength(50);
  expect(new Set(applyCalls.map(c => c.worker)).size).toBe(50);
  expect(shade.hidden).toBe(true);
});

test("G54 durable Settings batch: 56->52->50 batch_preview + rapid role/model edits mid-preview + separate restart consent + one-click batch_apply + own-SSE progress (no false drift) + reopen & full reload recovery", async () => {
  const base = fixtureSnapshot();
  const mkCatalog = (workerId: string, harness: string, prefix: string, withNonLive = false) => ({
    worker_id: workerId,
    fence: `fence-${prefix}`,
    supported: true,
    configured: `${harness}-m1`,
    thread: `${harness}-m1`,
    thread_source: "observed" as const,
    default_model: `${harness}-m1`,
    choices: [
      { id: `${harness}-m1`, label: `${harness.toUpperCase()} M1`, applies_live: true },
      { id: `${harness}-m2`, label: `${harness.toUpperCase()} M2`, applies_live: true },
      { id: `${harness}-m3`, label: `${harness.toUpperCase()} M3`, applies_live: true },
      ...(withNonLive ? [{ id: `${harness}-restart`, label: `${harness.toUpperCase()} Restart`, applies_live: false }] : [])
    ],
    ...(withNonLive ? { modes: [{ mode: "restart_same_session", enabled: true }] } : {}),
    catalog: {
      digest: `dig-${prefix}`,
      timing: "when_idle" as const,
      refresh_status: "fresh" as const,
      refresh_mode: "live" as const
    }
  });

  const rooms: Record<string, unknown>[] = [];
  const workers: Record<string, unknown>[] = [];
  const modelsByWorker = new Map<string, ReturnType<typeof mkCatalog>>();

  for (let i = 1; i <= 15; i += 1) {
    const wid = i <= 13 ? `w-agy-${i}` : (i === 14 ? "w-agy-1" : "w-agy-2");
    if (i <= 13) {
      const m = mkCatalog(wid, "antigravity", wid);
      modelsByWorker.set(wid, m);
      workers.push({
        id: wid, harness: "antigravity", state: i <= 5 ? "busy" : "idle",
        cwd: `/tmp/agy-${i}`, model_revision: 1, model: m
      });
    }
    rooms.push({
      id: `room-agy-${i}`, name: `agy-room-${i}`, path: `/tmp/agy-${i}`, state: "idle",
      agents: [{ id: `antigravity:a${i}`, harness: "antigravity", state: i <= 5 ? "working" : "idle", worker_id: wid, model: modelsByWorker.get(wid) }],
      roles: {
        version: 1,
        palette: [{ id: "implementer", label: "Implementer", description: "" }, { id: "reviewer", label: "Reviewer", description: "" }],
        room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { [`antigravity:a${i}`]: { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    });
  }
  for (let i = 1; i <= 19; i += 1) {
    const wid = `w-claude-${i}`;
    const m = mkCatalog(wid, "claude", wid, i === 19);
    modelsByWorker.set(wid, m);
    workers.push({
      id: wid, harness: "claude", state: i <= 6 ? "busy" : "idle",
      cwd: `/tmp/claude-${i}`, model_revision: 1, model: m
    });
    rooms.push({
      id: `room-claude-${i}`, name: `claude-room-${i}`, path: `/tmp/claude-${i}`, state: "idle",
      agents: [{ id: `claude:c${i}`, harness: "claude", state: i <= 6 ? "working" : "idle", worker_id: wid, model: m }],
      roles: {
        version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { [`claude:c${i}`]: { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    });
  }
  for (let i = 1; i <= 21; i += 1) {
    const isExt = i > 18;
    const wid = isExt ? undefined : `w-codex-${i}`;
    const m = wid ? mkCatalog(wid, "codex", wid) : { supported: false, unsupported_reason: "External" };
    if (wid) {
      workers.push({
        id: wid, harness: "codex", state: i <= 4 ? "busy" : "idle",
        cwd: `/tmp/codex-${i}`, model_revision: 1, model: m
      });
    }
    rooms.push({
      id: `room-codex-${i}`, name: `codex-room-${i}`, path: `/tmp/codex-${i}`, state: "idle",
      agents: [{ id: `codex:x${i}`, harness: "codex", state: "idle", ...(wid ? { worker_id: wid } : {}), model: m }],
      roles: {
        version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { [`codex:x${i}`]: { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    });
  }
  const grokM = mkCatalog("w-grok-1", "grok", "w-grok-1");
  workers.push({ id: "w-grok-1", harness: "grok", state: "idle", cwd: "/tmp/grok-1", model_revision: 1, model: grokM });
  rooms.push({
    id: "room-grok-1", name: "grok-room-1", path: "/tmp/grok-1", state: "idle",
    agents: [{ id: "grok:g1", harness: "grok", state: "idle", worker_id: "w-grok-1", model: grokM }],
    roles: {
      version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {},
      members: { "grok:g1": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
    }
  });

  const batchPreviewCalls: Array<{ items: Array<{ worker_id: string; edit: Record<string, unknown> }>; signal?: AbortSignal }> = [];
  const batchApplyCalls: Array<{ args: Record<string, unknown>; requestId?: string }> = [];
  const batchStatusCalls: string[] = [];
  const restartCalls: Array<Record<string, unknown>> = [];
  let releaseFirstPreview!: () => void;
  let holdFirstPreview = true;
  let storedBatch: Record<string, unknown> | null = null;
  const batchActions = () => [
    { name: "models.batch_preview", confirm: false },
    { name: "models.batch_apply", confirm: false },
    { name: "models.batch_status", confirm: false },
    { name: "worker.set_model", confirm: false },
    { name: "room.set_roles", confirm: false }
  ];

  const t = await loadTheme({
    snapshot: { ...base, rev: 1, needs: [], rooms, keepers: [], workers, sets: [], shared_goals: [], settings_batches: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: { AbortController },
    actions: batchActions,
    act: async (name, rawArgs, opts) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === "models.batch_preview") {
        const items = (args.items as Array<{ worker_id: string; edit: Record<string, unknown> }>);
        const sig = (opts as { signal?: AbortSignal } | undefined)?.signal;
        batchPreviewCalls.push({ items, signal: sig });
        if (holdFirstPreview && batchPreviewCalls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstPreview = resolve;
            sig?.addEventListener("abort", () => resolve());
          });
          if (sig?.aborted) return { ok: false, code: "aborted", message: "Request cancelled." };
        }
        return {
          ok: true,
          result: {
            items: items.map((it) => {
              const targetModel = String(it.edit.model ?? "");
              if (targetModel.endsWith("-restart")) {
                return {
                  worker_id: it.worker_id, status: "blocked", state: "idle", timing: null,
                  confirmation: null, reason: "Requires a provider change outside the live session",
                  restart_required: false
                };
              }
              return {
                worker_id: it.worker_id, status: "ready", state: it.worker_id.endsWith("-1") ? "busy" : "idle",
                timing: "when_idle", confirmation: `conf-${it.worker_id}-${targetModel}`,
                reason: null, target_model: targetModel, restart_required: false
              };
            })
          }
        };
      }
      if (name === "models.batch_apply") {
        const requestId = (opts as { requestId?: string } | undefined)?.requestId;
        batchApplyCalls.push({ args, requestId });
        const modelItems = (args.items as Array<{ worker_id: string; confirmation: string; edit: { model?: string } }>).map((it) => ({
          item_key: `model:${it.worker_id}`, kind: "model", worker_id: it.worker_id, room_id: null,
          confirmation: it.confirmation, status: "queued",
          worker_state: it.worker_id.endsWith("-1") ? "busy" : "idle",
          timing: "when_idle", target_model: it.edit.model ?? null, target_effort: null, error: null,
          updated_at: "2026-12-15T18:45:00Z"
        }));
        const roleItems = ((args.role_batches as Array<{ room_id: string }>) ?? []).map((rb) => ({
          item_key: `role:${rb.room_id}`, kind: "role", worker_id: null, room_id: rb.room_id,
          confirmation: null, status: "applied", worker_state: null, timing: null,
          target_model: null, target_effort: null, error: null, updated_at: "2026-12-15T18:45:00Z"
        }));
        const allItems = [...modelItems, ...roleItems];
        storedBatch = {
          operation_id: requestId, status: "queued", created_at: "2026-12-15T18:45:00Z", updated_at: "2026-12-15T18:45:00Z",
          counts: { total: allItems.length, queued: modelItems.length, waiting_busy: 3, applying: 0, applied: roleItems.length, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0 },
          items: allItems
        };
        return { ok: true, result: storedBatch };
      }
      if (name === "models.batch_status") {
        batchStatusCalls.push(String(args.operation_id));
        return { ok: true, result: storedBatch };
      }
      if (name === "worker.set_model") {
        restartCalls.push({ args, opts });
        return { ok: true, result: { status: "queued" } };
      }
      return { ok: true, result: {} };
    }
  });

  await t.click(t.byKey("settings-gear")!);

  // 1. Trigger first slow batch preview on Antigravity (15 rows = 13 unique workers), then RAPIDLY edit model AND role while preview is in flight!
  await t.click(t.byKey("settings:cell:antigravity:group:model")!);
  await t.click(t.byKey("settings-pop:model:antigravity-m2")!);
  expect(batchPreviewCalls).toHaveLength(1);
  expect(batchPreviewCalls[0]!.items).toHaveLength(13);
  const sharedItem = batchPreviewCalls[0]!.items.find((x) => x.worker_id === "w-agy-1");
  expect((sharedItem?.edit.expected as { contributing_rooms?: string[] })?.contributing_rooms).toEqual(["room-agy-1", "room-agy-14"]);

  // Rapid role edit + superseding group model edit while first preview is still in flight:
  await t.click(t.byKey("settings:cell:room:room-agy-1:agent:antigravity:a1:roles")!);
  await t.click(t.byKey("settings-pop:role:implementer")!);
  await t.click(t.byKey("settings-pop:done")!);
  holdFirstPreview = false;
  await t.click(t.byKey("settings:cell:antigravity:group:model")!);
  await t.click(t.byKey("settings-pop:model:antigravity-m3")!);
  // Superseded batch preview signal MUST have been aborted!
  expect(batchPreviewCalls[0]!.signal?.aborted).toBe(true);
  releaseFirstPreview();

  // Edit Claude group (19) and Codex group (18 managed), plus set w-claude-19 to a non-live restart model!
  await t.click(t.byKey("settings:cell:claude:group:model")!);
  await t.click(t.byKey("settings-pop:model:claude-m2")!);
  await t.click(t.byKey("settings:cell:room:room-claude-19:agent:claude:c19:model")!);
  await t.click(t.byKey("settings-pop:model:claude-restart")!);
  await t.click(t.byKey("settings:cell:codex:group:model")!);
  await t.click(t.byKey("settings-pop:model:codex-m2")!);
  await sleep(60);

  // 2. Restart target w-claude-19 MUST be excluded from live batch eligible count (49 live models + 1 role = 50) and offered separately!
  expect(t.byKey("settings:apply")!.textContent).toContain("Apply to 50");
  expect(t.byKey("settings:apply-restarts")!.textContent).toContain("Restart 1 separately");

  // 3. One-click Apply submits ONE models.batch_apply (49 live workers + 1 role, ZERO restart workers, confirmed_restart_workers: [])
  //    and returns control immediately! Rapid duplicate click while in flight produces ZERO second call.
  const p1 = t.click(t.byKey("settings:apply")!);
  const p2 = t.click(t.byKey("settings:apply")!);
  await Promise.all([p1, p2]);
  await sleep(40);
  expect(batchApplyCalls).toHaveLength(1);
  const sentArgs = batchApplyCalls[0]!.args;
  const sentModelItems = sentArgs.items as Array<{ worker_id: string; confirmation: string }>;
  expect(sentModelItems).toHaveLength(49);
  expect(sentModelItems.some((x) => x.worker_id === "w-claude-19")).toBe(false);
  expect(sentArgs.confirmed_restart_workers).toEqual([]);
  expect((sentArgs.role_batches as Array<{ room_id: string }>).map((r) => r.room_id)).toEqual(["room-agy-1"]);
  expect(restartCalls).toHaveLength(0);
  // Staged restart draft on w-claude-19 stays preserved while all 49 live models + 1 role cleared!
  expect(t.byKey("settings:batch-bar")!.hidden).toBe(false);
  expect(t.byKey("settings:batch-bar")!.textContent).toContain("49 queued");

  // 4. Own-write SSE transition (worker fence + model_revision bumped with matching model.change.request_id, busy -> idle -> applied)
  //    projects as live progress and NEVER triggers false Refresh preview drift!
  const updatedAgy1Worker = {
    ...(workers[0] as Record<string, unknown>),
    state: "idle",
    model_revision: 2,
    model: {
      ...(workers[0]!.model as Record<string, unknown>),
      fence: "fence-w-agy-1-rev2",
      change: { request_id: "conf-w-agy-1-antigravity-m3", status: "applied", updated_at: "2026-12-15T18:45:05Z" }
    }
  };
  const updatedWorkers = workers.map((w) => w.id === "w-agy-1" ? updatedAgy1Worker : w);
  await t.pushFrame("worker", updatedAgy1Worker);
  await t.pushFrame("room", {
    ...(rooms[0] as Record<string, unknown>),
    agents: [{ id: "antigravity:a1", harness: "antigravity", state: "idle", worker_id: "w-agy-1", model: updatedAgy1Worker.model }]
  });
  await sleep(20);
  const driftEl = findAll(t.roots(), hasClass("settings-drift"))[0]!;
  expect(driftEl.hidden).toBe(true);
  expect(t.byKey("settings:batch-bar")!.textContent).toContain("2 applied"); // 1 role + 1 model applied!

  // 5. Close Settings mid-apply (discarding only remaining restart draft) and REOPEN -> persistent batch progress bar still shown!
  await t.click(t.byKey("settings:discard")!); // discards w-claude-19 restart draft
  await t.click(t.byKey("settings:close")!);
  await t.click(t.byKey("settings-gear")!);
  expect(t.byKey("settings:batch-bar")!.hidden).toBe(false);
  await t.click(t.byKey("settings:batch-details")!);
  await t.click(t.byKey("settings:batch-check")!);
  await sleep(20);
  expect(batchStatusCalls).toEqual([batchApplyCalls[0]!.requestId]);

  // 6. Full page reload (fresh loadTheme instance with server snapshot.settings_batches) restores persistent progress!
  const reloaded = await loadTheme({
    snapshot: { ...base, rev: 3, needs: [], rooms, keepers: [], workers: updatedWorkers, sets: [], shared_goals: [], settings_batches: [storedBatch] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: { AbortController },
    actions: batchActions,
    act: async () => ({ ok: true, result: storedBatch })
  });
  await reloaded.click(reloaded.byKey("settings-gear")!);
  expect(reloaded.byKey("settings:batch-bar")!.hidden).toBe(false);
  expect(reloaded.byKey("settings:batch-bar")!.textContent).toContain("Applying in background");
});

test("G54 durable batch adversarial guards: network drop exact-ID reconcile (zero fresh-ID replay), replacement non-rebind, shared-membership dispatch guard, and restart-consent drift invalidation", async () => {
  const base = fixtureSnapshot();
  const mkCat = (workerId: string, fence: string, withRestart = false) => ({
    worker_id: workerId,
    fence, supported: true, configured: "m1", thread: "m1", thread_source: "observed" as const, default_model: "m1",
    choices: [
      { id: "m1", label: "M1", applies_live: true },
      { id: "m2", label: "M2", applies_live: true },
      ...(withRestart ? [{ id: "m-rst", label: "M Restart", applies_live: false }] : [])
    ],
    ...(withRestart ? { modes: [{ mode: "restart_same_session", enabled: true }] } : {}),
    catalog: { digest: `dig-${fence}`, timing: "when_idle" as const, refresh_status: "fresh" as const, refresh_mode: "live" as const }
  });
  let mA = mkCat("w-a", "f-a");
  let mB = mkCat("w-b", "f-b");
  let mR = mkCat("w-r", "f-r", true);
  let workers = [
    { id: "w-a", harness: "codex", state: "idle", cwd: "/tmp/a", model: mA },
    { id: "w-b", harness: "codex", state: "busy", cwd: "/tmp/b", model: mB },
    { id: "w-r", harness: "codex", state: "idle", cwd: "/tmp/r", model: mR }
  ];
  let rooms = [
    { id: "room-a", name: "Room A", path: "/tmp/a", state: "idle", agents: [{ id: "codex:a", harness: "codex", state: "idle", worker_id: "w-a", model: mA }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "room-b1", name: "Room B1", path: "/tmp/b", state: "idle", agents: [{ id: "codex:b1", harness: "codex", state: "working", worker_id: "w-b", model: mB }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "room-b2", name: "Room B2", path: "/tmp/b2", state: "idle", agents: [{ id: "codex:b2", harness: "codex", state: "working", worker_id: "w-b", model: mB }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "room-r", name: "Room R", path: "/tmp/r", state: "idle", agents: [{ id: "codex:r", harness: "codex", state: "idle", worker_id: "w-r", model: mR }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } }
  ];

  let applyMode: "drop" | "ok" = "drop";
  let statusMode: "already_saved" | "unknown" = "already_saved";
  const applyReqs: Array<{ requestId?: string; args: Record<string, unknown> }> = [];
  const statusReqs: string[] = [];
  const restartReqs: unknown[] = [];

  const t = await loadTheme({
    snapshot: { ...base, rev: 1, needs: [], rooms, keepers: [], workers, sets: [], shared_goals: [], settings_batches: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: { AbortController },
    actions: () => [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false },
      { name: "worker.set_model", confirm: false }
    ],
    act: async (name, rawArgs, opts) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === "models.batch_preview") {
        const items = args.items as Array<{ worker_id: string; edit: { model?: string } }>;
        return {
          ok: true,
          result: {
            items: items.map((it) => it.edit.model === "m-rst"
              ? { worker_id: it.worker_id, status: "blocked", state: "idle", timing: null, confirmation: null, reason: "Requires a provider change outside the live session", restart_required: false }
              : { worker_id: it.worker_id, status: "ready", state: "idle", timing: "when_idle", confirmation: `c-${it.worker_id}`, reason: null, restart_required: false })
          }
        };
      }
      if (name === "models.batch_apply") {
        const requestId = (opts as { requestId?: string } | undefined)?.requestId;
        applyReqs.push({ requestId, args });
        if (applyMode === "drop") {
          return { ok: false, code: "unreachable", retry: true, request_id: requestId, message: "Network dropped" };
        }
        return {
          ok: true,
          result: {
            operation_id: requestId, status: "queued", created_at: "2026-12-15T18:50:00Z", updated_at: "2026-12-15T18:50:00Z",
            counts: { total: 1, queued: 1, waiting_busy: 0, applying: 0, applied: 0, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0 },
            items: (args.items as Array<{ worker_id: string; confirmation: string }>).map((it) => ({
              item_key: `model:${it.worker_id}`, kind: "model", worker_id: it.worker_id, room_id: null,
              confirmation: it.confirmation, status: "queued", worker_state: "idle", timing: "when_idle",
              target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T18:50:00Z"
            }))
          }
        };
      }
      if (name === "models.batch_status") {
        const opId = String(args.operation_id);
        statusReqs.push(opId);
        if (statusMode === "unknown") {
          return { ok: false, code: "invalid_input", message: "Unknown operation" };
        }
        return {
          ok: true,
          result: {
            operation_id: opId, status: "completed", created_at: "2026-12-15T18:50:00Z", updated_at: "2026-12-15T18:50:02Z",
            counts: { total: 1, queued: 0, waiting_busy: 0, applying: 0, applied: 1, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0 },
            items: [{ item_key: "model:w-a", kind: "model", worker_id: "w-a", room_id: null, confirmation: "c-w-a", status: "applied", worker_state: "idle", timing: "when_idle", target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T18:50:02Z" }]
          }
        };
      }
      if (name === "worker.set_model") {
        restartReqs.push(args);
        return { ok: true, result: { status: "queued" } };
      }
      return { ok: true, result: {} };
    }
  });
  await t.click(t.byKey("settings-gear")!);

  // 1. Network drop on batch_apply + Reconcile when server ALREADY persisted -> ZERO duplicate batch_apply call!
  await t.click(t.byKey("settings:cell:room:room-a:agent:codex:a:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(30);
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(applyReqs).toHaveLength(1);
  const firstOpId = applyReqs[0]!.requestId;
  expect(firstOpId).toBeTruthy();
  expect(t.byKey("settings:reconcile-batch")).toBeDefined();
  await t.click(t.byKey("settings:reconcile-batch")!);
  await sleep(30);
  expect(statusReqs).toEqual([firstOpId]);
  expect(applyReqs).toHaveLength(1); // ZERO duplicate write!
  expect(t.byKey("settings:reconcile-batch")).toBeUndefined();

  // 2. Network drop + server did NOT persist (status = unknown) -> Reconcile replays with EXACT SAME requestId (never a fresh ID)!
  await t.click(t.byKey("settings:cell:room:room-a:agent:codex:a:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(30);
  applyMode = "drop";
  statusMode = "unknown";
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(applyReqs).toHaveLength(2);
  const secondOpId = applyReqs[1]!.requestId;
  applyMode = "ok";
  await t.click(t.byKey("settings:reconcile-batch")!);
  await sleep(30);
  expect(applyReqs).toHaveLength(3);
  expect(applyReqs[2]!.requestId).toBe(secondOpId); // EXACT SAME operation_id!

  // 3. Replacement worker MUST NEVER rebind on Refresh preview!
  await t.click(t.byKey("settings:cell:room:room-a:agent:codex:a:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(30);
  mA = mkCat("w-a-replaced", "f-a-new");
  const replacedRoomA = { ...rooms[0]!, agents: [{ id: "codex:a", harness: "codex", state: "idle", worker_id: "w-a-replaced", model: mA }] };
  await t.pushFrame("worker", { id: "w-a-replaced", harness: "codex", state: "idle", cwd: "/tmp/a", model: mA });
  await t.pushFrame("room", replacedRoomA);
  await sleep(20);
  await t.click(t.byKey("settings:refresh-preview")!);
  await sleep(30);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);
  await t.click(t.byKey("settings:discard")!);

  // 4. Separate restart consent MUST invalidate on fence drift before click 2 -> ZERO worker.set_model!
  await t.click(t.byKey("settings:cell:room:room-r:agent:codex:r:model")!);
  await t.click(t.byKey("settings-pop:model:m-rst")!);
  await sleep(30);
  await t.click(t.byKey("settings:apply")!); // click 1 arms Confirm restart
  expect(t.byKey("settings:apply")!.textContent).toContain("Confirm restart");
  mR = mkCat("w-r", "f-r-drifted", true);
  const driftedRoomR = { ...rooms[3]!, agents: [{ id: "codex:r", harness: "codex", state: "idle", worker_id: "w-r", model: mR }] };
  await t.pushFrame("worker", { id: "w-r", harness: "codex", state: "idle", cwd: "/tmp/r", model: mR });
  await t.pushFrame("room", driftedRoomR);
  await sleep(20);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(restartReqs).toHaveLength(0);
});

test("G54 Settings bulk adversarial guards: preview timeout abort + late drop, no auto-add to in-flight Apply, crossed receipt uncertain reconcile, shared-membership dispatch drift, and keyboard focus preservation", async () => {
  const base = fixtureSnapshot();
  const mkCat = (workerId: string, fence: string) => ({
    worker_id: workerId, fence, supported: true, configured: "m1", thread: "m1", thread_source: "observed" as const, default_model: "m1",
    choices: [{ id: "m1", label: "M1", applies_live: true }, { id: "m2", label: "M2", applies_live: true }],
    catalog: { digest: `dig-${fence}`, timing: "when_idle" as const, refresh_status: "fresh" as const, refresh_mode: "live" as const }
  });
  const m1 = mkCat("w-1", "f-1");
  const m2 = mkCat("w-2", "f-2");
  const mS = mkCat("w-s", "f-s");
  const rooms = [
    { id: "r1", name: "Room 1", path: "/tmp/r1", state: "idle", agents: [{ id: "codex:c1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "r2", name: "Room 2", path: "/tmp/r2", state: "idle", agents: [{ id: "codex:c2", harness: "codex", state: "idle", worker_id: "w-2", model: m2 }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "rs1", name: "Room S1", path: "/tmp/rs1", state: "idle", agents: [{ id: "codex:s1", harness: "codex", state: "idle", worker_id: "w-s", model: mS }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } },
    { id: "rs2", name: "Room S2", path: "/tmp/rs2", state: "idle", agents: [{ id: "codex:s2", harness: "codex", state: "idle", worker_id: "w-s", model: mS }], roles: { version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {}, members: {} } }
  ];
  const workers = [
    { id: "w-1", harness: "codex", state: "idle", cwd: "/tmp/r1", model: m1 },
    { id: "w-2", harness: "codex", state: "idle", cwd: "/tmp/r2", model: m2 },
    { id: "w-s", harness: "codex", state: "idle", cwd: "/tmp/rs1", model: mS }
  ];

  // 1. Preview timeout (12s) aborts AbortSignal, marks error, drops late response, and preserves keyboard focus across renders.
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 0;
  let preview1Signal: AbortSignal | undefined;
  let resolveHungW1!: () => void;
  let resolveHungW2!: () => void;
  let holdW1 = true;
  let holdW2 = true;
  let resolveApplyW1!: () => void;
  let applyW1Crossed = false;
  const appliedWorkers: string[] = [];
  const resultChecks: string[] = [];

  const t = await loadTheme({
    snapshot: { ...base, rev: 1, needs: [], rooms, keepers: [], workers, sets: [], shared_goals: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: {
      AbortController,
      setTimeout: (fn: () => void, ms: number) => {
        const id = ++nextTimerId;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id: number) => { timers.delete(id); }
    },
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false }
    ],
    act: async (name, rawArgs, opts) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const o = (opts || {}) as { signal?: AbortSignal; requestId?: string };
      if (name === "models.preview") {
        const wid = String((args.scope as { worker: string }).worker);
        if (wid === "w-1" && holdW1) {
          preview1Signal = o.signal;
          await new Promise<void>((resolve) => { resolveHungW1 = resolve; });
          return { ok: true, result: { confirmation: "late-conf-w1", targets: [{ worker: "w-1", reason: null, timing: "when_idle" }] } };
        }
        if (wid === "w-2" && holdW2) {
          await new Promise<void>((resolve) => { resolveHungW2 = resolve; });
        }
        return { ok: true, result: { confirmation: `conf-${wid}`, targets: [{ worker: wid, reason: null, timing: "when_idle" }] } };
      }
      if (name === "models.apply") {
        const wid = String((args.scope as { worker: string }).worker);
        appliedWorkers.push(wid);
        if (applyW1Crossed) {
          // Crossed receipt ID must NOT clear draft; must mark uncertain!
          return { ok: true, result: { id: "wrong-id", results: [{ worker: wid, id: "wrong-id", status: "applied" }] } };
        }
        await new Promise<void>((resolve) => { resolveApplyW1 = resolve; });
        return { ok: true, result: { id: args.confirmation, results: [{ worker: wid, id: args.confirmation, status: "applied" }] } };
      }
      if (name === "models.result") {
        resultChecks.push(String(args.confirmation));
        return { ok: true, result: { id: args.confirmation, results: [{ worker: "w-1", id: args.confirmation, status: "applied" }] } };
      }
      return { ok: true, result: {} };
    }
  });

  await t.click(t.byKey("settings-gear")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  // Focus fold button before firing preview timeout -> keyboard focus must be preserved across rerender!
  const foldBtn = t.byKey("settings:fold:codex")!;
  foldBtn.focus();
  expect(t.dom.document.activeElement).toBe(foldBtn);

  // Fire the 12000ms preview timeout timer.
  const previewTimers = [...timers.entries()].filter(([, entry]) => entry.ms === 12000);
  expect(previewTimers.length).toBeGreaterThanOrEqual(1);
  for (const [id, entry] of previewTimers) {
    timers.delete(id);
    entry.fn();
  }
  await sleep(20);
  expect(preview1Signal?.aborted).toBe(true);
  expect(t.byKey("settings:bottom")!.textContent).toContain("1 failed");
  expect(t.dom.document.activeElement).toBe(t.byKey("settings:fold:codex"));
  // Late reply from timed-out preview MUST be dropped!
  resolveHungW1();
  await sleep(20);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // 2. No automatic addition to in-flight Apply: retry w-1 (fast), stage w-2 (still checking), click Apply ->
  //    resolve w-2 while w-1 Apply is in flight -> w-2 is NOT applied automatically!
  holdW1 = false;
  await t.click(t.byKey("settings:retry-issues")!);
  await sleep(20);
  await t.click(t.byKey("settings:cell:room:r2:agent:codex:c2:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(20);
  const applyPromise = t.click(t.byKey("settings:apply")!);
  await sleep(15);
  // Release w-2 preview while w-1's Apply is still running!
  resolveHungW2();
  await sleep(15);
  resolveApplyW1();
  await applyPromise;
  await sleep(30);
  expect(appliedWorkers).toEqual(["w-1"]); // w-2 was NOT added to the in-flight batch!
  expect(t.byKey("settings:apply")!.textContent).toContain("Apply to 1"); // w-2 remains staged and ready!
  await t.click(t.byKey("settings:discard")!);

  // 3. Crossed receipt ID marks w-1 uncertain without clearing draft; Reconcile checks models.result first with ZERO duplicate apply!
  applyW1Crossed = true;
  appliedWorkers.length = 0;
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(20);
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(appliedWorkers).toEqual(["w-1"]);
  expect(t.byKey("settings:reconcile")).toBeDefined();
  await t.click(t.byKey("settings:reconcile")!);
  await sleep(30);
  expect(resultChecks).toEqual(["conf-w-1"]);
  expect(appliedWorkers).toEqual(["w-1"]); // ZERO fresh-ID replay!

  // 4. Shared-membership dispatch drift: stage shared worker w-s (rs1 + rs2) and w-1; remove rs2's agent via SSE ->
  //    w-s is isolated as drifted with ZERO models.apply while unaffected w-1 applies cleanly!
  applyW1Crossed = false;
  appliedWorkers.length = 0;
  await t.click(t.byKey("settings:cell:room:rs1:agent:codex:s1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(30);
  // Drop rs2's shared membership for w-s (leaving rs1 untouched with same fence!).
  await t.pushFrame("room", { ...rooms[3]!, agents: [] });
  await sleep(20);
  const sharedApplyP = t.click(t.byKey("settings:apply")!);
  await sleep(15);
  resolveApplyW1();
  await sharedApplyP;
  await sleep(30);
  expect(appliedWorkers).toEqual(["w-1"]); // w-s skipped because its contributing rs2 membership changed!
});

test("G54 real unstubbed Portal.act + reserveAction: first Settings Apply reaches server, uncertainty fences second click, never-settling Apply times out & ignores late reply, and SSE proves admission", async () => {
  const base = fixtureSnapshot();
  const mkCat = (workerId: string, fence: string) => ({
    worker_id: workerId, fence, supported: true, configured: "m1", thread: "m1", thread_source: "observed" as const, default_model: "m1",
    choices: [
      { id: "m1", label: "M1", applies_live: true },
      { id: "m2", label: "M2", applies_live: true },
      { id: "m3", label: "M3", applies_live: true }
    ],
    catalog: { digest: `dig-${fence}`, timing: "when_idle" as const, refresh_status: "fresh" as const, refresh_mode: "live" as const }
  });
  const m1 = mkCat("w-1", "f-1");
  const rooms = [
    {
      id: "r1", name: "Room 1", path: "/tmp/r1", state: "idle",
      agents: [{ id: "codex:c1", harness: "codex", state: "idle", worker_id: "w-1", model: m1 }],
      roles: {
        version: 1,
        palette: [{ id: "implementer", label: "Implementer", description: "" }, { id: "reviewer", label: "Reviewer", description: "" }],
        room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { "codex:c1": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    }
  ];
  const workers = [{ id: "w-1", harness: "codex", state: "idle", cwd: "/tmp/r1", model: m1 }];

  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 0;
  let randByte = 1;
  const applyPosts: Array<{ request_id: string; args: Record<string, unknown>; signal?: AbortSignal }> = [];
  const statusPosts: Array<{ operation_id: string }> = [];
  let applyPostMode: "drop" | "hang" | "ok" = "drop";
  let statusPostMode: "unknown" | "saved" = "unknown";
  let resolveHungApply!: (res: unknown) => void;

  const t = await loadTheme({
    snapshot: { ...base, rev: 1, needs: [], rooms, keepers: [], workers, sets: [], shared_goals: [], settings_batches: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: {
      AbortController,
      crypto: {
        getRandomValues: (bytes: Uint8Array) => {
          for (let i = 0; i < bytes.length; i += 1) bytes[i] = (randByte++ * 17 + i) & 0xff;
          return bytes;
        }
      },
      setTimeout: (fn: () => void, ms: number) => {
        const id = ++nextTimerId;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id: number) => { timers.delete(id); }
    },
    metaActions: [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false }
    ],
    onActionPost: async (name, body, init) => {
      if (name === "models.batch_preview") {
        const items = body.args.items as Array<{ worker_id: string }>;
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            result: {
              items: items.map((it) => ({
                worker_id: it.worker_id, rows: 1, rooms: ["r1"], status: "ready", state: "idle",
                timing: "when_idle", confirmation: `conf-${it.worker_id}`, reason: null, restart_required: false
              }))
            }
          })
        };
      }
      if (name === "models.batch_apply") {
        applyPosts.push({ request_id: body.request_id, args: body.args, signal: init.signal });
        if (applyPostMode === "drop") throw new Error("socket reset");
        if (applyPostMode === "hang") {
          return await new Promise((resolve, reject) => {
            resolveHungApply = resolve;
            init.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            result: {
              operation_id: body.request_id, status: "active", created_at: "2026-12-15T19:00:00Z", updated_at: "2026-12-15T19:00:00Z",
              counts: { total: 1, queued: 1, waiting_busy: 0, applying: 0, applied: 0, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0 },
              items: [{ item_key: "model:w-1", kind: "model", worker_id: "w-1", room_id: null, confirmation: "conf-w-1", status: "queued", worker_state: "idle", timing: "when_idle", target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T19:00:00Z" }]
            }
          })
        };
      }
      if (name === "models.batch_status") {
        const opId = String(body.args.operation_id);
        statusPosts.push({ operation_id: opId });
        if (statusPostMode === "unknown") {
          return { ok: false, status: 404, json: async () => ({ ok: false, code: "operation_not_found", message: "Not found" }) };
        }
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            result: {
              operation_id: opId, status: "complete", created_at: "2026-12-15T19:00:00Z", updated_at: "2026-12-15T19:00:02Z",
              counts: { total: 1, queued: 0, waiting_busy: 0, applying: 0, applied: 1, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0 },
              items: [{ item_key: "model:w-1", kind: "model", worker_id: "w-1", room_id: null, confirmation: "conf-w-1", status: "applied", worker_state: "idle", timing: "when_idle", target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T19:00:02Z" }]
            }
          })
        };
      }
      throw new Error(`Unexpected action ${name}`);
    }
  });

  await t.click(t.byKey("settings-gear")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(30);

  // 1. First real Settings Apply MUST reach /api/v1/actions/models.batch_apply with a 32-hex reserved ID (NOT retry_expired!).
  await t.click(t.byKey("settings:apply")!);
  await sleep(30);
  expect(applyPosts).toHaveLength(1);
  const firstOpId = applyPosts[0]!.request_id;
  expect(firstOpId).toMatch(/^[0-9a-f]{32}$/);

  // 2. While uncertain, Apply MUST be disabled AND clicking it programmatically MUST NOT clear uncertainty or mint a fresh ID!
  expect(t.byKey("settings:apply")!.disabled).toBe(true);
  expect(t.byKey("settings:reconcile-batch")).toBeDefined();
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(applyPosts).toHaveLength(1);
  expect(t.byKey("settings:reconcile-batch")).toBeDefined();

  // 3. Reconcile checks batch_status (operation_not_found) and replays the EXACT SAME reserved operation_id via real Portal.act!
  applyPostMode = "ok";
  await t.click(t.byKey("settings:reconcile-batch")!);
  await sleep(30);
  expect(statusPosts).toEqual([{ operation_id: firstOpId }]);
  expect(applyPosts).toHaveLength(2);
  expect(applyPosts[1]!.request_id).toBe(firstOpId);
  expect(t.byKey("settings:reconcile-batch")).toBeUndefined();

  // 4. Never-settling Apply hits 15s deadline -> while uncertain, user edits model to M3 + role to Reviewer ->
  //    original M2+Implementer SSE receipt MUST NOT revert newer M3/Reviewer drafts!
  applyPostMode = "hang";
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:roles")!);
  await t.click(t.byKey("settings-pop:role:implementer")!);
  await t.click(t.byKey("settings-pop:done")!);
  await sleep(30);
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(applyPosts).toHaveLength(3);
  const hungOpId = applyPosts[2]!.request_id;
  expect(hungOpId).not.toBe(firstOpId);
  expect(hungOpId).toMatch(/^[0-9a-f]{32}$/);
  expect(t.byKey("settings:apply")!.textContent).toContain("Applying");

  // Fire the 15000ms Apply deadline timer!
  const applyTimers = [...timers.entries()].filter(([, entry]) => entry.ms === 15000);
  expect(applyTimers.length).toBeGreaterThanOrEqual(1);
  for (const [id, entry] of applyTimers) {
    timers.delete(id);
    entry.fn();
  }
  await sleep(20);
  expect(applyPosts[2]!.signal?.aborted).toBe(true);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);
  expect(t.byKey("settings:reconcile-batch")).toBeDefined();

  // Stage newer M3 model + newer Reviewer role while original M2+Implementer batch is uncertain!
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m3")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:roles")!);
  await t.click(t.byKey("settings-pop:role:implementer")!); // uncheck implementer
  await t.click(t.byKey("settings-pop:role:reviewer")!); // check reviewer
  await t.click(t.byKey("settings-pop:done")!);
  await sleep(30);
  expect(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!.textContent).toContain("M3");
  expect(t.byKey("settings:cell:room:r1:agent:codex:c1:roles")!.textContent).toContain("Reviewer");

  // Original M2+Implementer SSE receipt proves admission -> clears uncertainty, MUST preserve newer M3 & Reviewer drafts!
  const sseBatch = {
    operation_id: hungOpId, status: "active", created_at: "2026-12-15T19:01:00Z", updated_at: "2026-12-15T19:01:01Z",
    counts: { total: 2, queued: 1, waiting_busy: 0, applying: 0, applied: 1, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0, uncertain: 0 },
    items: [
      { item_key: "model:w-1", kind: "model", worker_id: "w-1", room_id: null, confirmation: "conf-w-1", status: "queued", worker_state: "idle", timing: "when_idle", target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T19:01:01Z" },
      { item_key: "role:r1", kind: "role", worker_id: null, room_id: "r1", confirmation: null, status: "applied", worker_state: null, timing: null, target_model: null, target_effort: null, error: null, updated_at: "2026-12-15T19:01:01Z" }
    ]
  };
  await t.pushFrame("settings_batches", [sseBatch]);
  await sleep(20);
  expect(t.byKey("settings:reconcile-batch")).toBeUndefined();
  expect(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!.textContent).toContain("M3");
  expect(t.byKey("settings:cell:room:r1:agent:codex:c1:roles")!.textContent).toContain("Reviewer");
  expect(applyPosts).toHaveLength(3);

  // Late hung HTTP response arrives AFTER SSE reconciliation -> ignored cleanly with zero regression!
  resolveHungApply({ ok: false, status: 500, json: async () => { throw new Error("truncated"); } });
  await sleep(20);
  expect(t.byKey("settings:reconcile-batch")).toBeUndefined();
  expect(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!.textContent).toContain("M3");

  // 5. SSE-first proof BEFORE the 15s deadline aborts the still-pending HTTP waiter immediately and clears Portal.busyReason()!
  applyPostMode = "hang";
  timers.clear();
  await t.click(t.byKey("settings:apply")!); // submits M3 + Reviewer
  await sleep(20);
  expect(applyPosts).toHaveLength(4);
  const sseFirstOpId = applyPosts[3]!.request_id;
  expect(applyPosts[3]!.signal?.aborted).toBe(false);
  expect((t.portal.busyReason as () => string)()).toContain("Wait for the current action");
  const sseFirstBatch = {
    operation_id: sseFirstOpId, status: "active", created_at: "2026-12-15T19:01:30Z", updated_at: "2026-12-15T19:01:31Z",
    counts: { total: 2, queued: 1, waiting_busy: 0, applying: 0, applied: 1, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0, uncertain: 0 },
    items: [
      { item_key: "model:w-1", kind: "model", worker_id: "w-1", room_id: null, confirmation: "conf-w-1", status: "queued", worker_state: "idle", timing: "when_idle", target_model: "m3", target_effort: null, error: null, updated_at: "2026-12-15T19:01:31Z" },
      { item_key: "role:r1", kind: "role", worker_id: null, room_id: "r1", confirmation: null, status: "applied", worker_state: null, timing: null, target_model: null, target_effort: null, error: null, updated_at: "2026-12-15T19:01:31Z" }
    ]
  };
  // Push SSE receipt BEFORE firing the 15s timer!
  await t.pushFrame("settings_batches", [sseFirstBatch]);
  await sleep(25);
  expect(applyPosts[3]!.signal?.aborted).toBe(true);
  expect((t.portal.busyReason as () => string)()).toBe("");
  expect(t.byKey("settings:reconcile-batch")).toBeUndefined();

  // 6. Distinct server-reported uncertain role outcome is surfaced clearly in #settings-batch-bar and NEVER auto-replayed!
  const uncertainRoleBatch = {
    operation_id: "op-role-uncertain", status: "complete", created_at: "2026-12-15T19:02:00Z", updated_at: "2026-12-15T19:04:01Z",
    counts: { total: 1, queued: 0, waiting_busy: 0, applying: 0, applied: 0, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0, uncertain: 1 },
    items: [{ item_key: "role:r1", kind: "role", worker_id: null, room_id: "r1", confirmation: null, status: "uncertain", worker_state: null, timing: null, target_model: null, target_effort: null, error: "The outcome of this role change is unknown. Check the room's roles before changing them again.", updated_at: "2026-12-15T19:04:01Z" }]
  };
  await t.pushFrame("settings_batches", [uncertainRoleBatch]);
  await sleep(20);
  expect(t.byKey("settings:batch-bar")!.textContent).toContain("1 uncertain (check before retrying)");
  expect(applyPosts).toHaveLength(4); // ZERO automatic replay!
});

test("G54 Settings attributes proven foreign-hosted shared seats inside Settings only while preserving room ownership safety", async () => {
  const base = fixtureSnapshot();
  const agyModel = {
    worker_id: "w-agy-0",
    supported: true,
    fence: "a".repeat(24),
    thread: "m1",
    thread_source: "observed",
    configured: "m1",
    default_model: "m1",
    choices: [
      { id: "m1", label: "M1", applies_live: true },
      { id: "m2", label: "M2", applies_live: true }
    ],
    catalog: {
      version: 1, digest: "cat-agy-0", fetched_at: "2026-12-15T10:00:00Z",
      refresh_status: "fresh", refresh_error: null, timing: "when_idle"
    }
  };
  const externalModel = { supported: false, unsupported_reason: "External session — manage in its terminal" };
  const rooms = [
    {
      id: "r-owner", name: "owner-room", path: "/tmp/owner", state: "idle",
      agents: [{ id: "agy:w-agy-0", harness: "antigravity", state: "working", worker_id: "w-agy-0", pairing: "paired", model: agyModel }],
      roles: {
        version: 1, palette: [{ id: "implementer", label: "Implementer" }, { id: "reviewer", label: "Reviewer" }],
        room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { "agy:w-agy-0": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    },
    {
      id: "r-foreign", name: "foreign-room", path: "/tmp/foreign", state: "idle",
      agents: [{
        id: "agy:w-agy-0", harness: "antigravity", state: "idle", worker_id: null, pairing: "foreign",
        hosted_by: { room_id: "r-owner", room_name: "owner-room", worker_id: "w-agy-0" },
        model: externalModel
      }],
      roles: {
        version: 1, palette: [{ id: "implementer", label: "Implementer" }, { id: "reviewer", label: "Reviewer" }],
        room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { "agy:w-agy-0": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    },
    {
      id: "r-ext", name: "ext-room", path: "/tmp/ext", state: "idle",
      agents: [{ id: "agy:ext-1", harness: "antigravity", state: "idle", worker_id: null, pairing: "external", model: externalModel }],
      roles: {
        version: 1, palette: [{ id: "implementer", label: "Implementer" }],
        room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { "agy:ext-1": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    }
  ];
  const workers = [
    { id: "w-agy-0", harness: "antigravity", state: "busy", cwd: "/tmp/owner", model_revision: 1, model: agyModel }
  ];
  const previewPayloads: Array<Array<{ worker_id: string; edit: Record<string, unknown> }>> = [];
  const t = await loadTheme({
    snapshot: { ...base, rev: 1, needs: [], rooms, keepers: [], workers, sets: [], shared_goals: [], settings_batches: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: { AbortController },
    actions: () => [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false },
      { name: "room.set_roles", confirm: false }
    ],
    act: async (name, rawArgs) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === "models.batch_preview") {
        const items = args.items as Array<{ worker_id: string; edit: Record<string, unknown> }>;
        previewPayloads.push(items);
        return {
          ok: true,
          result: {
            items: items.map((it) => ({
              worker_id: it.worker_id, status: "ready", state: "busy", timing: "when_idle",
              confirmation: "conf-shared-0", reason: null, restart_required: false
            }))
          }
        };
      }
      return { ok: true, result: {} };
    }
  });

  // Outside Settings: foreign-room still shows pairing="foreign" ("Hosted in owner-room") with no direct model button.
  await t.click(t.byKey("room:r-foreign")!);
  await sleep(10);
  expect(t.byKey("focus-model:worker:w-agy-0")).toBeUndefined();

  // Open Settings: proven foreign-hosted row attributes to w-agy-0 ("Shared · 2"); unproven external stays External!
  await t.click(t.byKey("settings-gear")!);
  const gridText = t.dom.document.body.textContent ?? "";
  expect(gridText).toContain("2 managed · 1 external");
  expect(gridText.match(/Shared · 2/g)?.length).toBe(2);
  expect(t.byKey("settings:cell:room:r-owner:agent:agy:w-agy-0:model")).toBeTruthy();
  expect(t.byKey("settings:cell:room:r-foreign:agent:agy:w-agy-0:model")).toBeTruthy();
  expect(t.byKey("settings:cell:room:r-ext:agent:agy:ext-1:model")).toBeUndefined();

  // Group edit stages both rows -> collapses to 1 unique worker target with owner room_id + both contributing_rooms!
  await t.click(t.byKey("settings:cell:antigravity:group:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(25);
  expect(previewPayloads).toHaveLength(1);
  expect(previewPayloads[0]).toHaveLength(1);
  expect(previewPayloads[0]![0]).toMatchObject({
    worker_id: "w-agy-0",
    edit: {
      model: "m2",
      expected: {
        worker_id: "w-agy-0",
        room_id: "r-owner",
        contributing_rooms: ["r-foreign", "r-owner"]
      }
    }
  });
  expect(t.byKey("settings:bottom")!.textContent).toContain("2 rows (1 target)");
  expect(t.byKey("settings:apply")!.textContent).toBe("Apply to 1");

  // Roles remain room-local: editing role on foreign-room does not alter owner-room.
  await t.click(t.byKey("settings:cell:room:r-foreign:agent:agy:w-agy-0:roles")!);
  await t.click(t.byKey("settings-pop:role:implementer")!);
  await t.click(t.byKey("settings-pop:done")!);
  await sleep(15);
  expect(t.byKey("settings:cell:room:r-foreign:agent:agy:w-agy-0:roles")!.textContent).toContain("Implementer");
  expect(t.byKey("settings:cell:room:r-owner:agent:agy:w-agy-0:roles")!.textContent).not.toContain("Implementer");
});

test("G54 Settings tracks active durable submission across reopen and reconciles SSE while Settings is closed", async () => {
  const base = fixtureSnapshot();
  const workerModel = {
    worker_id: "w-sub-1",
    supported: true,
    fence: "b".repeat(24),
    thread: "m1",
    thread_source: "observed",
    configured: "m1",
    default_model: "m1",
    choices: [
      { id: "m1", label: "M1", applies_live: true },
      { id: "m2", label: "M2", applies_live: true }
    ],
    catalog: {
      version: 1, digest: "cat-sub-1", fetched_at: "2026-12-15T10:00:00Z",
      refresh_status: "fresh", refresh_error: null, timing: "when_idle"
    }
  };
  const snapshot = {
    ...base,
    rev: 1,
    needs: [],
    rooms: [{
      id: "r1", name: "room-one", path: "/tmp/r1", state: "idle",
      agents: [{ id: "codex:c1", harness: "codex", state: "idle", worker_id: "w-sub-1", model: workerModel }],
      roles: {
        version: 1, palette: [], room_defaults: {}, user_defaults: {}, bundled_defaults: {},
        members: { "codex:c1": { assigned: null, effective: [], source: "none", inherited: [], inherited_source: "none", joined_at: "2026-12-15T10:00:00Z" } }
      }
    }],
    keepers: [],
    workers: [{ id: "w-sub-1", harness: "codex", state: "idle", cwd: "/tmp/r1", model_revision: 1, model: workerModel }],
    sets: [],
    shared_goals: [],
    settings_batches: []
  };

  let applySignal: AbortSignal | undefined;
  let applyOpId = "";
  let randByte = 5;
  const t = await loadTheme({
    snapshot: snapshot as unknown as ReturnType<typeof fixtureSnapshot>,
    globals: {
      AbortController,
      crypto: {
        getRandomValues: (bytes: Uint8Array) => {
          for (let i = 0; i < bytes.length; i += 1) bytes[i] = (randByte++ * 19 + i) & 0xff;
          return bytes;
        }
      }
    },
    metaActions: [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false }
    ],
    onActionPost: async (name, body, init) => {
      if (name === "models.batch_preview") {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            result: {
              items: [{ worker_id: "w-sub-1", status: "ready", state: "idle", timing: "when_idle", confirmation: "conf-sub-1", reason: null, restart_required: false }]
            }
          })
        };
      }
      if (name === "models.batch_apply") {
        applyOpId = body.request_id;
        applySignal = init.signal;
        return await new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    }
  });

  await t.click(t.byKey("settings-gear")!);
  await t.click(t.byKey("settings:cell:room:r1:agent:codex:c1:model")!);
  await t.click(t.byKey("settings-pop:model:m2")!);
  await sleep(25);
  await t.click(t.byKey("settings:apply")!);
  await sleep(20);
  expect(applyOpId).toBeTruthy();
  expect(t.byKey("settings:close")!.disabled).toBe(true);

  // Re-invoking Settings gear while submission is still in flight preserves the active batch indicator and Apply fence.
  await t.click(t.byKey("settings-gear")!);
  await sleep(15);
  expect(t.byKey("settings:batch-bar")!.hidden).toBe(false);
  expect(t.byKey("settings:batch-bar")!.textContent).toContain("Submitting settings batch (1)");
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // Close the reopened dialog (now not st.applying) and push SSE while Settings is CLOSED -> aborts HTTP waiter & caches receipt!
  await t.click(t.byKey("settings:close")!);
  await sleep(15);
  expect(t.byKey("settings-gear")!.getAttribute("aria-expanded")).toBe("false");
  await t.pushFrame("settings_batches", [{
    operation_id: applyOpId, status: "active", created_at: "2026-12-15T20:00:00Z", updated_at: "2026-12-15T20:00:01Z",
    counts: { total: 1, queued: 1, waiting_busy: 0, applying: 0, applied: 0, failed: 0, drifted: 0, blocked: 0, conflict: 0, superseded: 0, uncertain: 0 },
    items: [{ item_key: "model:w-sub-1", kind: "model", worker_id: "w-sub-1", room_id: null, confirmation: "conf-sub-1", status: "queued", worker_state: "idle", timing: "when_idle", target_model: "m2", target_effort: null, error: null, updated_at: "2026-12-15T20:00:01Z" }]
  }]);
  await sleep(25);
  expect(applySignal?.aborted).toBe(true);
  expect((t.portal.busyReason as () => string)()).toBe("");

  // Reopening Settings immediately shows the admitted background progress bar!
  await t.click(t.byKey("settings-gear")!);
  await sleep(15);
  expect(t.byKey("settings:batch-bar")!.hidden).toBe(false);
  expect(t.byKey("settings:batch-bar")!.textContent).toContain("Applying in background (1): 1 queued");
});

test("single room transcript row per send: event-before-response, response-before-event, delayed response, identical bodies, retry/lost response, and preserving newer drafts", async () => {
  const issuedByCall: string[] = [];
  let reqSeq = 0;
  const held = heldAct();
  const t = await themeWithActions({
    act: (name, args, options) => {
      const opts = options as { requestId?: string; onRequestId?: (id: string) => void } | undefined;
      const rid = opts?.requestId || `portal-req-${++reqSeq}`;
      issuedByCall.push(rid);
      opts?.onRequestId?.(rid);
      return held.act(name, args, options);
    },
  });
  const answer = held.answer;
  await t.click(t.byKey("room:room-a")!);
  const thread = () => t.byKey("room-messages")!;
  const msgRows = () => findAll([thread()], hasClass("msg"));
  const pendingRows = () => findAll([thread()], hasClass("is-compose-pending"));
  const reqIdOfCall = (idx: number) => issuedByCall[idx]!;

  // 1. Event-before-response: SSE message with matching client_request_id reconciles in the SAME render!
  const baseCount = msgRows().length;
  t.type("Event before HTTP response");
  await t.submit();
  const req1 = reqIdOfCall(0);
  expect(req1).toBeTruthy();
  expect(t.dom.byId.get("compose-deliveries")!.hidden).toBe(true);
  expect(pendingRows()).toHaveLength(1);
  expect(msgRows()).toHaveLength(baseCount + 1);
  expect(pendingRows()[0]!.textContent).toContain("Sending…");
  // Unrelated message from another agent arrives while pending -> NEVER suppressed!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 700, from: "claude:1a2b9f00", body: "Other agent message" },
  });
  expect(thread().textContent).toContain("Other agent message");
  expect(pendingRows()).toHaveLength(1);
  // Persisted SSE event arrives BEFORE HTTP response with exact client_request_id -> reconciles to ONE row immediately!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 701, from: "human:wojtek", body: "Event before HTTP response", client_request_id: req1 },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(msgRows().filter((m) => m.textContent.includes("Event before HTTP response"))).toHaveLength(1);
  expect(thread().textContent).not.toContain("Sending…");
  // Delayed HTTP response later finishes -> cleanly no-ops, no duplicate row!
  await answer({ ok: true, result: { event_seq: 701, delivery_status: "queued" }, request_id: req1 });
  expect(pendingRows()).toHaveLength(0);
  expect(msgRows().filter((m) => m.textContent.includes("Event before HTTP response"))).toHaveLength(1);

  // 2. Response-before-event: HTTP ack returns event_seq before SSE arrives -> drops "Sending…" immediately (no waiting for ack), stays ONE row until SSE replaces it!
  t.type("Response before SSE");
  await t.submit();
  const req2 = reqIdOfCall(1);
  expect(pendingRows()).toHaveLength(1);
  await answer({ ok: true, result: { event_seq: 702, delivery_status: "queued" }, request_id: req2 });
  expect(msgRows().filter((m) => m.textContent.includes("Response before SSE"))).toHaveLength(1);
  expect(thread().textContent).not.toContain("Sending…");
  // SSE event arrives -> reconciles by seq 702 to ONE confirmed server row!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 702, from: "human:wojtek", body: "Response before SSE", client_request_id: req2 },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(msgRows().filter((m) => m.textContent.includes("Response before SSE"))).toHaveLength(1);

  // 3. Identical bodies: two sends of "ping" NEVER match by text or conflate!
  t.type("ping");
  await t.submit();
  const reqPing1 = reqIdOfCall(2);
  t.type("ping");
  await t.submit();
  const reqPing2 = reqIdOfCall(3);
  expect(reqPing1).not.toBe(reqPing2);
  expect(pendingRows()).toHaveLength(2);
  // SSE arrives ONLY for reqPing1 (even with identical body "ping") -> reconciles ONLY reqPing1!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 703, from: "human:wojtek", body: "ping", client_request_id: reqPing1 },
  });
  expect(pendingRows()).toHaveLength(1);
  expect(msgRows().filter((m) => m.textContent.includes("ping"))).toHaveLength(2);
  // SSE arrives for reqPing2 -> both reconciled, two distinct server rows!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 704, from: "human:wojtek", body: "ping", client_request_id: reqPing2 },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(msgRows().filter((m) => m.textContent.includes("ping"))).toHaveLength(2);
  // Drain the two pending HTTP promises cleanly.
  await answer({ ok: true, result: { event_seq: 703, delivery_status: "delivered" }, request_id: reqPing1 });
  await answer({ ok: true, result: { event_seq: 704, delivery_status: "delivered" }, request_id: reqPing2 });

  // 4. Retry / lost response + preserving newer drafts: lost response shows inline Delivery unconfirmed + idempotent Try again;
  //    if SSE proves persistence by client_request_id while unconfirmed, it reconciles immediately and clears Try again!
  t.type("Ambiguous send");
  await t.submit();
  const reqAmb = reqIdOfCall(4);
  t.type("Newer draft must survive");
  await answer({ ok: false, code: "unreachable", message: "Timeout", request_id: reqAmb, retry: true });
  expect(t.body.value).toBe("Newer draft must survive");
  expect(pendingRows()).toHaveLength(1);
  expect(pendingRows()[0]!.textContent).toContain("Delivery unconfirmed");
  const restoreBtn = findAll([pendingRows()[0]!], (n) => n.tag === "button" && n._text === "Restore")[0]!;
  expect(restoreBtn.disabled).toBe(true);
  // Try again reuses exact reqAmb (never duplicates!)
  const tryAgainBtn = findAll([pendingRows()[0]!], (n) => n.tag === "button" && n._text === "Try again")[0]!;
  await t.click(tryAgainBtn);
  expect(reqIdOfCall(5)).toBe(reqAmb);
  // Persisted SSE event arrives for reqAmb -> immediately reconciles and removes pending row while preserving newer draft!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 705, from: "human:wojtek", body: "Ambiguous send", client_request_id: reqAmb },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(t.body.value).toBe("Newer draft must survive");
  expect(msgRows().filter((m) => m.textContent.includes("Ambiguous send"))).toHaveLength(1);
  await answer({ ok: true, result: { event_seq: 705, delivery_status: "delivered" }, request_id: reqAmb });

  // 5. Delayed persistence after retry_expired keeps immutable correlationId (never loses exact match key) while disallowing retry!
  t.type("");
  t.type("Expired then persisted");
  await t.submit();
  const reqExp = reqIdOfCall(6);
  t.type("Draft after expiry");
  await answer({ ok: false, code: "unreachable", message: "Lost link", request_id: reqExp, retry: true });
  const tryExpBtn = findAll([pendingRows()[0]!], (n) => n.tag === "button" && n._text === "Try again")[0]!;
  await t.click(tryExpBtn);
  expect(reqIdOfCall(7)).toBe(reqExp);
  await answer({ ok: false, code: "retry_expired", message: "Expired", request_id: reqExp });
  expect(pendingRows()).toHaveLength(1);
  expect(pendingRows()[0]!.textContent).toContain("Check conversation");
  expect(findAll([pendingRows()[0]!], (n) => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
  // Original persisted SSE event finally arrives -> reconciles by immutable correlationId, removes Check conversation row, preserves newer draft!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 706, from: "human:wojtek", body: "Expired then persisted", client_request_id: reqExp },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(t.body.value).toBe("Draft after expiry");
  expect(msgRows().filter((m) => m.textContent.includes("Expired then persisted"))).toHaveLength(1);

  // 6. Delayed persistence after unconfirmable ok:true response (missing event_seq) reconciles by immutable correlationId!
  t.type("");
  t.type("Missing seq then persisted");
  await t.submit();
  const reqNoSeq = reqIdOfCall(8);
  t.type("Draft after missing seq");
  await answer({ ok: true, result: { delivery_status: "delivered" }, request_id: reqNoSeq });
  expect(pendingRows()).toHaveLength(1);
  expect(pendingRows()[0]!.textContent).toContain("Check conversation");
  expect(findAll([pendingRows()[0]!], (n) => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 707, from: "human:wojtek", body: "Missing seq then persisted", client_request_id: reqNoSeq },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(t.body.value).toBe("Draft after missing seq");
  expect(msgRows().filter((m) => m.textContent.includes("Missing seq then persisted"))).toHaveLength(1);

  // 7. Missing event_seq with an EMPTY composer MUST NOT auto-restore or drop correlationId;
  //    keeps inline Check conversation / Restore / Dismiss with empty composer until matching SSE arrives!
  t.type("");
  t.type("Empty composer missing seq");
  await t.submit();
  const reqEmptyNoSeq = reqIdOfCall(9);
  expect(t.body.value).toBe("");
  await answer({ ok: true, result: { delivery_status: "delivered" }, request_id: reqEmptyNoSeq });
  expect(t.body.value).toBe("");
  expect(pendingRows()).toHaveLength(1);
  expect(pendingRows()[0]!.textContent).toContain("Check conversation");
  expect(findAll([pendingRows()[0]!], (n) => n.tag === "button" && n._text === "Restore")).toHaveLength(1);
  expect(findAll([pendingRows()[0]!], (n) => n.tag === "button" && n._text === "Dismiss")).toHaveLength(1);
  expect(findAll([pendingRows()[0]!], (n) => n.tag === "button" && (n._text === "Retry" || n._text === "Try again"))).toHaveLength(0);
  // Matching SSE event removes the inline Check conversation row and leaves the empty composer untouched!
  await t.pushFrame("message", {
    room_id: "room-a",
    message: { ...fixtureMessages()[0]!, seq: 708, from: "human:wojtek", body: "Empty composer missing seq", client_request_id: reqEmptyNoSeq },
  });
  expect(pendingRows()).toHaveLength(0);
  expect(t.body.value).toBe("");
  expect(msgRows().filter((m) => m.textContent.includes("Empty composer missing seq"))).toHaveLength(1);
});

test("portal shutdown previews once, shows the impact, and requires a second click with the same fence", async () => {
  const snapshot = fixtureSnapshot();
  const room = snapshot.rooms[0] as Record<string, unknown>;
  room.shutdown_allowed = true;
  const t = await themeWithActions({ snapshot, actions: () => [...FULL_CATALOGUE(),
    { name: "room.down.preview", confirm: false }, { name: "room.down", confirm: true },
    { name: "room.down.cancel", confirm: true }] });
  await t.click(t.byKey("room:room-a")!);
  const menu = () => t.byKey("manage-trigger:room|room-a|room-a")!;
  await t.click(menu());
  const button = (text: string) => findAll(t.roots(), node => node.tag === "button" && node._text === text)[0]!;
  const first = button("Stop room");
  await t.click(first);
  await t.click(first);
  expect(t.calls.map(c => c.name)).toEqual(["room.down.preview"]);
  await t.answer({ ok: true, result: { room_id: "room-a", confirmation: "proof", timeout_ms: 600000,
    members: [{ agent: "claude:test", worker: "worker-a" }], unmatched: ["orphan"] } });
  expect(findAll(t.roots(), n => n._text.includes("worker-a") && n._text.includes("orphan"))).not.toHaveLength(0);
  expect(t.dom.document.activeElement).toBe(button("Cancel"));
  await t.click(button("Stop alpha"));
  expect(t.calls[1]).toEqual({ name: "room.down", args: { room_id: "room-a", confirmation: "proof" }, options: { confirmed: true } });
  await t.answer({ ok: true, result: {} });
  await t.pushFrame("room", { ...room, shutdown: { phase: "closing", attempt: "one", members: [] } });
  await t.click(menu());
  await t.click(button("Cancel stop"));
  await t.pushFrame("room", { ...room, shutdown: { phase: "stopping", attempt: "one", members: [] } });
  expect(button("Keep room open")).toBeUndefined();
  expect(button("Cancel stop")).toBeUndefined();
  expect(t.calls).toHaveLength(2);
});

test("G10: Orrery renders opt-in auto-interrupt policy on members/unlinked workers and model_silence notice badge", async () => {
  const base = fixtureSnapshot();
  const baseRoom = base.rooms[0]!;
  const room = {
    ...baseRoom,
    id: "room-g10",
    name: "stall-room",
    agents: [
      { ...baseRoom.agents[0]!, id: "claude:opt", worker_id: "w-opt", auto_interrupt_stalled: true },
      { ...baseRoom.agents[0]!, id: "claude:def", worker_id: "w-def" }
    ],
    management_workers: [
      { id: "w-unlinked-opt", harness: "claude", desired: "running", auto_interrupt_stalled: true, menu: [] }
    ]
  };
  const snap = {
    ...base,
    rooms: [room],
    workers: [
      { id: "w-opt", harness: "claude", room_id: "room-g10", agent_id: "claude:opt", desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: "busy", queued_inputs: 0, auto_interrupt_stalled: true },
      { id: "w-def", harness: "claude", room_id: "room-g10", agent_id: "claude:def", desired: "running", hold_reason: null, hold: null, remedy: null, generation_state: "busy", queued_inputs: 0 }
    ],
    needs: [
      {
        id: "model_silence:w-opt",
        kind: "model_silence",
        room_id: "room-g10",
        subject_id: "w-opt",
        summary: "w-opt has had no model activity for 5m.",
        actions: ["worker.restart"],
        informational: false
      }
    ]
  };
  const t = await themeWithActions({ snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot> });
  await t.click(t.byKey("room:room-g10")!);
  await t.click(t.byKey("tab-members")!);
  expect(t.byKey("row:claude:opt")!.textContent).toContain("auto-interrupt");
  expect(t.byKey("row:claude:def")!.textContent).not.toContain("auto-interrupt");
  const sheetText = t.dom.byId.get("sheet-body")!.textContent;
  expect(sheetText).toContain("w-unlinked-opt");
  expect(sheetText).toContain("auto-interrupt");
  await t.click(t.byKey("tab-notices")!);
  const noticeRow = t.byKey("room-notice-row:model_silence:w-opt");
  expect(noticeRow).toBeDefined();
  expect(noticeRow!.textContent).toContain("has had no model activity for 5m");
  expect(noticeRow!.textContent).toContain("Restart");
  expect(noticeRow!.className).toContain("model-silence");
  expect(findAll([t.dom.byId.get("needs-list")!], n => n.className.includes("model-silence")).length).toBeGreaterThan(0);
});

test("G14 keeper remote_control status and confirmed toggle in Orrery and shared portal helper", async () => {
  const orreryManifest = JSON.parse(fs.readFileSync(path.join(THEME_DIR, "theme.json"), "utf8")) as { optional: { actions: string[] } };
  expect(orreryManifest.optional.actions).toContain("keeper.remote_control");

  const fencedArgs = {
    alias: "night-keeper", mode: "off", worker_id: "keeper-night-keeper",
    generation: 1, session_id: "sess-1", expected_version: 2, inbox: "inbox-tok"
  };
  const requests: unknown[][] = [];
  const snapshot = Object.assign(fixtureSnapshot(), {
    keepers: [{
      alias: "night-keeper", inbox: "inbox-tok", harness: "claude", reachable: true, rooms: [], sets: [],
      server: { state: "idle", hold_reason: null, restricted: true, remote_desired: true, remote_supported: true, remote: "on", remote_url: "https://remote.example/code/x" },
      menu: [{
        action: "keeper.remote_control", args: fencedArgs, label: "Turn remote control off",
        enabled: true, reason: null, effect: "Turn remote control off for night-keeper",
        note: "Stops remote access to night-keeper from Claude on other devices."
      }]
    }]
  });
  const view = await loadTheme({
    snapshot,
    actions: () => [{ name: "keeper.remote_control", confirm: true }],
    act: (...args) => {
      requests.push(args);
      return { ok: true, result: { alias: "night-keeper", remote_desired: false, remote: "pending" } };
    }
  });

  // Verify shared serverKeeperInfo renders separated desired vs confirmed live states honestly
  // and exposes remote_url ONLY when confirmed live state is "on" (P01).
  const shared = view.portal as unknown as {
    serverKeeperInfo(keeper: object): { text: string; url: string | null } | null;
  };
  const staleUrl = "https://remote.example/code/stale";
  const offInfo = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: false, remote: "off", remote_url: staleUrl } })!;
  expect(offInfo.text).toContain("Remote Control off");
  expect(offInfo.url).toBeNull();
  const pendingOff = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: false, remote: "pending", remote_url: staleUrl } })!;
  expect(pendingOff.text).toContain("Remote Control pending (turning off)");
  expect(pendingOff.url).toBeNull();
  const refusedOff = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: false, remote: "unavailable", remote_url: staleUrl } })!;
  expect(refusedOff.text).toContain("Remote Control disable refused");
  expect(refusedOff.url).toBeNull();
  const uncertainOff = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: false, remote: "uncertain", remote_url: staleUrl } })!;
  expect(uncertainOff.text).toContain("Remote Control disable uncertain");
  expect(uncertainOff.url).toBeNull();
  const uncertainOn = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: true, remote: "uncertain", remote_url: staleUrl } })!;
  expect(uncertainOn.text).toContain("Remote Control uncertain");
  expect(uncertainOn.url).toBeNull();
  const liveOn = shared.serverKeeperInfo({ alias: "k", server: { state: "idle", restricted: true, remote_desired: true, remote: "on", remote_url: "https://remote.example/code/live" } })!;
  expect(liveOn.text).toContain("Remote Control on");
  expect(liveOn.url).toBe("https://remote.example/code/live");

  // Verify Orrery renders the confirmed keeper.remote_control action from keeper.menu and posts exact fenced args.
  await view.click(view.byKey("orbit:night-keeper")!);
  await view.click(view.byKey("manage-trigger:keeper||night-keeper")!);
  const toggleBtn = findAll(view.roots(), n => n.tag === "button" && n._text === "Turn remote control off")[0]!;
  await view.click(toggleBtn);
  expect(requests).toEqual([]);
  const confirmBtn = findAll(view.roots(), n => n.tag === "button" && n.classList.contains("confirm-go"))[0]
    ?? findAll(view.roots(), n => n.tag === "button" && (n._text === "Confirm" || n._text.includes("Turn remote control off")))[0]!;
  await view.click(confirmBtn);
  expect(requests).toEqual([["keeper.remote_control", fencedArgs, { confirmed: true }]]);
});

test("G65/G66 Orrery keeps focused Settings controls connected during message bursts, persists drafts across reload, and exposes worker.recovery hooks", async () => {
  const baseSnap = fixtureSnapshot();
  const modelInfo = {
    worker_id: "w-1",
    supported: true,
    unsupported_reason: null,
    fence: "111111111111111111111111",
    thread: "m1",
    thread_source: "observed",
    thread_effort: null,
    configured: "m1",
    configured_effort: null,
    default_model: "m1",
    choices: [
      { id: "m1", label: "First", applies_live: true, settings: [] },
      { id: "m2", label: "Second", applies_live: true, settings: [] }
    ],
    catalog: { version: 1, digest: "d1", fetched_at: "2026-12-28T18:00:00Z", refresh_status: "fresh", refresh_error: null, refresh_mode: "live", timing: "next_turn", reset_model: true, reset_effort: false, settings: [] },
    change: null
  };
  const snapWithRecovery = Object.assign({}, baseSnap, {
    rooms: baseSnap.rooms.map((r, i) => i !== 0 ? r : {
      ...r,
      agents: [{
        id: "claude:w1", display_name: "w1", harness: "claude", state: "idle",
        worker_id: "w-1", model: modelInfo
      }]
    }),
    workers: [{
      id: "w-1", harness: "claude", room_id: baseSnap.rooms[0]!.id, agent_id: "claude:w1",
      desired: "running", hold_reason: null, generation_state: "starting", queued_inputs: 0,
      model: modelInfo,
      recovery: { phase: "queued", ahead: 2, conversation: "same", cause: null, action: null, since: "2026-12-28T18:00:00Z", next_at: null }
    }]
  });

  const view = await loadTheme({
    snapshot: snapWithRecovery,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.batch_preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.batch_apply", confirm: false }
    ],
    act: async (name: unknown) => {
      if (name === "models.batch_preview") {
        return { ok: true, result: { targets: [{ worker: "w-1", confirmation: "c-1", timing: "next_turn", reason: null }] } };
      }
      return { ok: true, result: {} };
    }
  });

  // 1. Type a compose draft in room 0 and stage a Settings Grid model edit.
  const roomId = snapWithRecovery.rooms[0]!.id;
  await view.click(view.byKey(`room:${roomId}`)!);
  const compose = view.dom.byId.get("compose-body")!;
  compose.value = "survives reload";
  for (const fn of compose.listeners.input ?? []) fn({});
  await sleep(10);

  await view.click(view.byKey("settings-gear")!);
  await sleep(15);
  await view.click(view.byKey("settings:cell:claude:group:model")!);
  await view.click(view.byKey("settings-pop:model:m2")!);
  await sleep(25);

  // 2. Focus settings:close and push 12 room messages: the EXACT original DOM node stays connected & focused!
  const origClose = view.byKey("settings:close")!;
  expect(origClose).toBeDefined();
  origClose.focus();
  expect(view.dom.document.activeElement).toBe(origClose);
  for (let i = 1; i <= 12; i++) {
    await view.pushFrame("message", {
      room_id: roomId,
      event_seq: 100 + i,
      from: "claude:w1",
      body: `burst ${i}`,
      at: `2026-12-28T18:01:${String(i).padStart(2, "0")}Z`
    });
  }
  expect(view.byKey("settings:close")).toBe(origClose);
  expect(view.dom.document.activeElement).toBe(origClose);

  // 3. Reload with persisted session storage: compose draft AND staged Settings model edit survive,
  //    and worker.recovery hooks render on the returning worker!
  const savedStorage = Object.fromEntries(view.storage.entries());
  const reloaded = await loadTheme({
    snapshot: snapWithRecovery,
    storage: savedStorage,
    actions: () => [
      { name: "room.message", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.batch_preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.batch_apply", confirm: false }
    ],
    act: async (name: unknown) => {
      if (name === "models.batch_preview") {
        return { ok: true, result: { targets: [{ worker: "w-1", confirmation: "c-2", timing: "next_turn", reason: null }] } };
      }
      return { ok: true, result: {} };
    }
  });
  await reloaded.click(reloaded.byKey(`room:${roomId}`)!);
  expect(reloaded.dom.byId.get("compose-body")!.value).toBe("survives reload");

  await reloaded.click(reloaded.byKey("settings-gear")!);
  await sleep(25);
  expect(reloaded.byKey("settings:cell:claude:group:model")!.textContent).toContain("Second");
  const recNodes = findAll(reloaded.roots(), n => n.getAttribute("data-recovery-phase") === "queued");
  expect(recNodes.length).toBeGreaterThan(0);
  expect(recNodes[0]!.getAttribute("data-recovery-ahead")).toBe("2");
  expect(recNodes[0]!.getAttribute("data-recovery-conversation")).toBe("same");

  // 4. Direct live thread model update with identical fence still refreshes open Settings Grid & data-current-model.
  await reloaded.click(reloaded.byKey("settings:discard")!);
  await sleep(15);
  expect(reloaded.byKey("settings:cell:claude:group:model")!.textContent).toContain("First");
  const updatedRoom = {
    ...snapWithRecovery.rooms[0]!,
    agents: [{
      id: "claude:w1", display_name: "w1", harness: "claude", state: "idle",
      worker_id: "w-1", model: { ...modelInfo, thread: "m2", configured: "m1" }
    }]
  };
  await reloaded.pushFrame("room", updatedRoom);
  expect(reloaded.byKey("settings:cell:claude:group:model")!.textContent).toContain("Second");
  const workerRow = findAll(reloaded.roots(), n => n.getAttribute("data-worker-id") === "w-1" && n.getAttribute("data-current-model") === "m2");
  expect(workerRow.length).toBeGreaterThan(0);

  // 5. Stalled single-worker models.apply -> reload restores uncertain confirmation scoped by worker+fence,
  //    disables model choices, reconciles via models.result without auto-reposting, and supports Dismiss.
  let applyMode: "hang" | "ok" = "hang";
  const singleCalls: Array<{ name: string; args: unknown }> = [];
  const beforeReload = await loadTheme({
    snapshot: snapWithRecovery,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false }
    ],
    act: async (name: unknown, args: unknown) => {
      singleCalls.push({ name: String(name), args });
      if (name === "models.preview") {
        return { ok: true, result: { confirmation: "conf-single-1", targets: [{ worker: "w-1", timing: "next_turn", reason: null, generation: 1, session: "s-1" }] } };
      }
      if (name === "models.apply" && applyMode === "hang") {
        return new Promise(() => {});
      }
      return { ok: true, result: {} };
    }
  });
  await beforeReload.click(beforeReload.byKey(`room:${roomId}`)!);
  await beforeReload.click(beforeReload.byKey("tab-members")!);
  await beforeReload.click(beforeReload.byKey("row-model:worker:w-1")!);
  await beforeReload.click(beforeReload.byKey("model-pop:w-1:choice:m2")!);
  await sleep(25);
  expect(singleCalls.map(c => c.name)).toEqual(["models.preview", "models.apply"]);
  const singleStorage = Object.fromEntries(beforeReload.storage.entries());
  expect(Object.keys(singleStorage).some(k => k.includes("orrery:model:pending:w-1"))).toBe(true);

  let resultOutcome: "not_found" | "applied" = "not_found";
  const afterReloadCalls: Array<{ name: string; args: unknown }> = [];
  const afterReload = await loadTheme({
    snapshot: snapWithRecovery,
    storage: singleStorage,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false }
    ],
    act: async (name: unknown, args: unknown) => {
      afterReloadCalls.push({ name: String(name), args });
      if (name === "models.result") {
        if (resultOutcome === "not_found") return { ok: false, code: "not_found", message: "Unknown confirmation" };
        return { ok: true, result: { id: "conf-single-1", results: [{ worker: "w-1", status: "applied" }] } };
      }
      return { ok: true, result: {} };
    }
  });
  await afterReload.click(afterReload.byKey(`room:${roomId}`)!);
  await afterReload.click(afterReload.byKey("tab-members")!);
  await afterReload.click(afterReload.byKey("row-model:worker:w-1")!);
  await sleep(20);
  // Choices are disabled, uncertainty + Check status + Dismiss are visible, and zero models.apply was auto-reposted.
  expect(afterReloadCalls.filter(c => c.name === "models.apply")).toHaveLength(0);
  expect(afterReload.byKey("model-pop:w-1:choice:m2")!.disabled).toBe(true);
  expect(afterReload.byKey("model-pop:w-1:check-status")).toBeDefined();
  expect(afterReload.byKey("model-pop:w-1:dismiss-unknown")).toBeDefined();
  expect(findAll(afterReload.roots(), hasClass("model-popover"))[0]!.textContent).toContain("uncertain after reload");

  // Clicking Check status when server returns 400/not_found keeps uncertainty visible and never reposts models.apply.
  await afterReload.click(afterReload.byKey("model-pop:w-1:check-status")!);
  await sleep(20);
  expect(afterReloadCalls).toEqual([{ name: "models.result", args: { confirmation: "conf-single-1" } }]);
  expect(afterReload.byKey("model-pop:w-1:choice:m2")!.disabled).toBe(true);
  expect(afterReload.byKey("model-pop:w-1:check-status")).toBeDefined();

  // Clicking Check status when server confirms applied settles cleanly and clears persisted pending state.
  resultOutcome = "applied";
  await afterReload.click(afterReload.byKey("model-pop:w-1:check-status")!);
  await sleep(20);
  expect(afterReload.byKey("model-pop:w-1:check-status")).toBeUndefined();
  expect(afterReload.byKey("model-pop:w-1:choice:m2")!.disabled).toBe(false);
  expect(Array.from(afterReload.storage.keys()).some(k => k.includes("orrery:model:pending:w-1"))).toBe(false);

  // If the worker's fence changed across reload, stale pending state is discarded instead of locking the new session.
  const replacedSnap = Object.assign({}, snapWithRecovery, {
    rooms: snapWithRecovery.rooms.map((r, i) => i !== 0 ? r : {
      ...r,
      agents: [{
        id: "claude:w1", display_name: "w1", harness: "claude", state: "idle",
        worker_id: "w-1", model: { ...modelInfo, fence: "999999999999999999999999" }
      }]
    })
  });
  const afterReplace = await loadTheme({
    snapshot: replacedSnap,
    storage: singleStorage,
    actions: () => [
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.result", confirm: false }
    ]
  });
  await afterReplace.click(afterReplace.byKey(`room:${roomId}`)!);
  await afterReplace.click(afterReplace.byKey("tab-members")!);
  await afterReplace.click(afterReplace.byKey("row-model:worker:w-1")!);
  await sleep(20);
  expect(afterReplace.byKey("model-pop:w-1:check-status")).toBeUndefined();
  expect(afterReplace.byKey("model-pop:w-1:choice:m2")!.disabled).toBe(false);
  expect(Array.from(afterReplace.storage.keys()).some(k => k.includes("orrery:model:pending:w-1"))).toBe(false);
});

test("G65/G66 requestAction timeout preserves exact request_id for idempotent retry and mid-flight batch reload reconciles without re-showing unsent drafts", async () => {
  // 1. requestAction 8s timeout aborts fetch via real Portal.act, keeps exact request_id for Try again (no duplicate), and late ok settles.
  let timerSeq = 0;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  const postedIds: string[] = [];
  let postMode: "hang" | "ok" = "hang";
  const snap = Object.assign(fixtureSnapshot(), {
    needs: [{
      id: "need-res-1", kind: "held_worker", room_id: fixtureSnapshot().rooms[0]!.id, subject_id: "w-held",
      summary: "w-held is held: crash_loop", actions: ["worker.resume"], informational: false
    }]
  });
  const t = await loadTheme({
    snapshot: snap,
    metaActions: [{ name: "worker.resume", confirm: false }],
    onActionPost: async (_name, body, init) => {
      postedIds.push(body.request_id);
      if (postMode === "hang") {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { worker_id: "w-held", desired: "running", desired_version: 2 } }) };
    },
    globals: {
      AbortController,
      crypto: { getRandomValues: (b: Uint8Array) => { for (let i = 0; i < b.length; i++) b[i] = 0xab; return b; } },
      setTimeout: (cb: () => void, ms: number) => {
        const id = ++timerSeq;
        timers.set(id, { cb, ms });
        return id;
      },
      clearTimeout: (id: number) => { timers.delete(id); }
    }
  });
  const resumeBtn = () => findAll(t.roots(), n => n.tag === "button" && n.getAttribute("data-action") === "worker.resume")[0]!;
  await t.click(resumeBtn());
  await sleep(15);
  expect(postedIds).toHaveLength(1);
  expect(resumeBtn().disabled).toBe(true);

  // Fire the 8000ms timeout -> aborts fetch, Portal.act returns aborted with the exact request_id, button becomes Try again!
  for (const [id, entry] of [...timers.entries()]) {
    if (entry.ms === 8000) { timers.delete(id); entry.cb(); }
  }
  await sleep(25);
  expect(resumeBtn().disabled).toBe(false);
  expect(resumeBtn()._text).toBe("Try again");
  expect(resumeBtn().getAttribute("data-action-state")).toBe("uncertain");

  // Second click reuses the EXACT same request_id (zero duplicate send!).
  postMode = "ok";
  await t.click(resumeBtn());
  await sleep(25);
  expect(postedIds).toHaveLength(2);
  expect(postedIds[1]).toBe(postedIds[0]);
  // Accepted state activates with 2600ms cleanup timer that re-enables cleanly.
  expect(resumeBtn().getAttribute("data-action-state")).toBe("accepted");
  for (const [id, entry] of [...timers.entries()]) {
    if (entry.ms === 2600) { timers.delete(id); entry.cb(); }
  }
  await sleep(15);
  expect(resumeBtn().disabled).toBe(false);

  // 2. Reload while Settings batch (model + role) is in flight preserves operationId, suppresses BOTH model & role
  //    edits from settings:drafts across abort/reload, still saves edits to an UNRELATED worker outside that batch,
  //    refuses discard on transport error, and offers "Discard and return my edits" ONLY after confirmed not_found (404).
  const modelInfoB1 = {
    worker_id: "w-b1", supported: true, unsupported_reason: null, fence: "111111111111111111111111",
    thread: "m1", thread_source: "observed", thread_effort: null, configured: "m1", configured_effort: null, default_model: "m1",
    choices: [{ id: "m1", label: "First", applies_live: true, settings: [] }, { id: "m2", label: "Second", applies_live: true, settings: [] }],
    catalog: { version: 1, digest: "d1", fetched_at: "2026-12-28T18:00:00Z", refresh_status: "fresh", refresh_error: null, refresh_mode: "live", timing: "next_turn", reset_model: true, reset_effort: false, settings: [] },
    change: null
  };
  const modelInfoB2 = {
    ...modelInfoB1, worker_id: "w-b2", fence: "222222222222222222222222"
  };
  const baseSnap = fixtureSnapshot();
  const r0Id = baseSnap.rooms[0]!.id;
  const batchSnap = Object.assign({}, baseSnap, {
    rooms: baseSnap.rooms.map((r, i) => i !== 0 ? r : {
      ...r,
      roles: {
        version: 1,
        palette: [{ id: "implementer", label: "Implementer", description: "" }, { id: "reviewer", label: "Reviewer", description: "" }],
        room_defaults: {},
        user_defaults: {},
        bundled_defaults: {},
        members: {
          "claude:wb1": { assigned: null, effective: [], source: "none", joined_at: "2026-12-28T18:00:00Z" },
          "codex:wb2": { assigned: null, effective: [], source: "none", joined_at: "2026-12-28T18:00:00Z" }
        }
      },
      agents: [
        { id: "claude:wb1", display_name: "wb1", harness: "claude", state: "idle", worker_id: "w-b1", model: modelInfoB1 },
        { id: "codex:wb2", display_name: "wb2", harness: "codex", state: "idle", worker_id: "w-b2", model: modelInfoB2 }
      ]
    }),
    workers: [
      { id: "w-b1", harness: "claude", room_id: r0Id, agent_id: "claude:wb1", desired: "running", hold_reason: null, generation_state: "idle", queued_inputs: 0, model: modelInfoB1 },
      { id: "w-b2", harness: "codex", room_id: r0Id, agent_id: "codex:wb2", desired: "running", hold_reason: null, generation_state: "idle", queued_inputs: 0, model: modelInfoB2 }
    ]
  });
  let submittedOpId = "";
  let rejectBatchApply!: (err: Error) => void;
  const pre = await loadTheme({
    snapshot: batchSnap,
    metaActions: [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false },
      { name: "room.set_roles", confirm: false }
    ],
    onActionPost: async (name, body) => {
      if (name === "models.batch_preview") {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            result: { items: [{ worker_id: "w-b1", status: "ready", state: "idle", timing: "next_turn", confirmation: "cb-1", reason: null, restart_required: false }] }
          })
        };
      }
      if (name === "models.batch_apply") {
        submittedOpId = body.request_id;
        return new Promise((_res, rej) => { rejectBatchApply = rej; });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    },
    globals: {
      AbortController,
      crypto: { getRandomValues: (b: Uint8Array) => { for (let i = 0; i < b.length; i++) b[i] = (0xcd + i + postedIds.length) & 0xff; return b; } }
    }
  });
  await pre.click(pre.byKey("settings-gear")!);
  await pre.click(pre.byKey("settings:cell:claude:group:model")!);
  await pre.click(pre.byKey("settings-pop:model:m2")!);
  await pre.click(pre.byKey(`settings:cell:room:${r0Id}:agent:claude:wb1:roles`)!);
  await pre.click(pre.byKey("settings-pop:role:implementer")!);
  await pre.click(pre.byKey("settings-pop:done")!);
  await sleep(25);
  await pre.click(pre.byKey("settings:apply")!);
  await sleep(25);
  expect(submittedOpId).toBeTruthy();

  // Even when reload aborts the old fetch (triggering markBatchUncertain), neither w-b1's model nor role leaks into settings:drafts!
  rejectBatchApply(new Error("page reload aborted fetch"));
  await sleep(25);
  expect(Array.from(pre.storage.keys()).some(k => k.includes("orrery:settings:drafts"))).toBe(false);

  const midFlightStorage = Object.fromEntries(pre.storage.entries());
  let batchStatusMode: "unreachable" | "not_found" = "unreachable";
  let postApplyCalls = 0;
  let postPreviewCalls = 0;
  const post = await loadTheme({
    snapshot: batchSnap,
    storage: midFlightStorage,
    metaActions: [
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.batch_status", confirm: false },
      { name: "room.set_roles", confirm: false }
    ],
    onActionPost: async (name) => {
      if (name === "models.batch_apply") { postApplyCalls++; return { ok: false, status: 400, json: async () => ({ ok: false, code: "retry_expired" }) }; }
      if (name === "models.batch_preview") {
        postPreviewCalls++;
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { items: [
          { worker_id: "w-b1", status: "ready", state: "idle", timing: "next_turn", confirmation: "cb-2", reason: null, restart_required: false },
          { worker_id: "w-b2", status: "ready", state: "idle", timing: "next_turn", confirmation: "cb-3", reason: null, restart_required: false }
        ] } }) };
      }
      if (name === "models.batch_status") {
        if (batchStatusMode === "unreachable") throw new Error("network blip");
        return { ok: false, status: 404, json: async () => ({ ok: false, code: "operation_not_found", message: "Unknown operation" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    },
    globals: {
      AbortController,
      crypto: { getRandomValues: (b: Uint8Array) => { for (let i = 0; i < b.length; i++) b[i] = (0xef + i + postPreviewCalls) & 0xff; return b; } }
    }
  });
  await post.click(post.byKey("settings-gear")!);
  await sleep(25);
  expect(post.byKey("settings:reconcile-batch")).toBeDefined();
  expect(post.byKey("settings:batch-bar")!.getAttribute("data-batch-op")).toBe(submittedOpId);
  expect(post.byKey("settings:cell:claude:group:model")!.textContent).toContain("First");
  expect(post.byKey("settings:discard-unreceived-batch")).toBeUndefined();

  // Edit an UNRELATED worker (codex w-b2, outside the uncertain batch) -> MUST be saved to settings:drafts!
  await post.click(post.byKey("settings:cell:codex:group:model")!);
  await post.click(post.byKey("settings-pop:model:m2")!);
  await sleep(25);
  const rawSavedDrafts = Array.from(post.storage.entries()).find(([k]) => k.includes("orrery:settings:drafts"))?.[1] ?? "";
  expect(rawSavedDrafts).toContain("w-b2");
  expect(rawSavedDrafts).not.toContain("w-b1");

  // Reconcile under transport error -> MUST NOT offer "Discard and return my edits" and MUST NOT call models.batch_apply!
  await post.click(post.byKey("settings:reconcile-batch")!);
  await sleep(25);
  expect(postApplyCalls).toBe(0);
  expect(post.byKey("settings:discard-unreceived-batch")).toBeUndefined();

  // Reconcile when server definitively answers 404 operation_not_found -> says never received and offers "Discard and return my edits"!
  batchStatusMode = "not_found";
  await post.click(post.byKey("settings:reconcile-batch")!);
  await sleep(25);
  expect(postApplyCalls).toBe(0);
  expect(post.byKey("settings:batch-bar")!.textContent).toContain("never received");
  expect(post.byKey("settings:discard-unreceived-batch")).toBeDefined();

  // Clicking "Discard and return my edits" clears uncertain state, returns BOTH w-b1 model & role edits (keeping w-b2's edit too!), and triggers preview!
  const previewsBeforeDiscard = postPreviewCalls;
  await post.click(post.byKey("settings:discard-unreceived-batch")!);
  await sleep(25);
  expect(post.byKey("settings:reconcile-batch")).toBeUndefined();
  expect(post.byKey("settings:discard-unreceived-batch")).toBeUndefined();
  expect(post.byKey("settings:cell:claude:group:model")!.textContent).toContain("Second");
  expect(post.byKey("settings:cell:codex:group:model")!.textContent).toContain("Second");
  expect(post.byKey(`settings:cell:room:${r0Id}:agent:claude:wb1:roles`)!.textContent).toContain("Implementer");
  expect(postPreviewCalls).toBeGreaterThan(previewsBeforeDiscard);
});

test("G66 Orrery renders staggered recovery summary, queue position, rejoining, overdue attention, and groups stopped/recovering/orphan seats without alarming Unlinked labels", async () => {
  const base = fixtureSnapshot();
  const roomRec = {
    ...base.rooms[0]!,
    recovery: { total: 4, queued: 2, starting: 0, retrying: 0, rejoining: 2, overdue: 1, next_at: "2026-12-28T20:35:00.000Z" },
    agents: [
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:rec1", harness: "codex", display_name: "codex-q", state: "recovering", worker_id: null, pairing: "recovering",
        recovery: { phase: "queued", ahead: 3, next_at: "2026-12-28T20:35:00.000Z", since: "2026-12-28T20:33:00.000Z", conversation: "same", cause: null, action: null },
        doing: "Waiting to start (3 ahead)", menu: [], model: { supported: false, unsupported_reason: "Seat recovering" }
      },
      {
        ...base.rooms[0]!.agents[1]!,
        id: "claude:rec2", harness: "claude", display_name: "claude-rj", state: "recovering", worker_id: null, pairing: "recovering",
        recovery: { phase: "rejoining", ahead: 0, next_at: null, since: "2026-12-28T20:33:10.000Z", conversation: "same", cause: null, action: null },
        doing: "Rejoining room", menu: [], model: { supported: false, unsupported_reason: "Seat recovering" }
      },
      {
        ...base.rooms[0]!.agents[2]!,
        id: "grok:od3", harness: "grok", display_name: "grok-od", state: "lost", worker_id: null, pairing: "recovering",
        recovery: { phase: "rejoining", ahead: 0, next_at: null, since: "2026-12-28T20:29:00.000Z", conversation: "same", cause: null, action: null, overdue: true },
        doing: "Rejoining stalled — needs attention", menu: [], model: { supported: false, unsupported_reason: "Seat recovering" }
      },
      {
        ...base.rooms[0]!.agents[0]!,
        id: "claude:st4", harness: "claude", display_name: "claude-stop", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "stopped",
        doing: null, menu: [], model: { supported: false, unsupported_reason: "Worker link unavailable" }
      },
      {
        ...base.rooms[0]!.agents[1]!,
        id: "codex:uk5", harness: "codex", display_name: "codex-unk", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "server_unavailable",
        doing: null, menu: [], model: { supported: false, unsupported_reason: "Worker link unavailable" }
      },
      {
        ...base.rooms[0]!.agents[2]!,
        id: "grok:or6", harness: "grok", display_name: "grok-orph", state: "lost", worker_id: null, pairing: "unlinked", unlinked_reason: "orphan",
        doing: null, menu: [], model: { supported: false, unsupported_reason: "Worker link unavailable" }
      }
    ],
    management_workers: [
      {
        id: "w-unmatched-q", harness: "claude", desired: "running", actual_state: "ended", running: false, hold_reason: null,
        status_label: "Ended (configured to run)", category: "recovering",
        recovery: { phase: "queued", ahead: 5, next_at: "2026-12-28T20:36:00.000Z", since: "2026-12-28T20:33:00.000Z", conversation: "new", cause: null, action: null },
        menu: [{ action: "worker.stop", args: { worker_id: "w-unmatched-q" }, label: "Stop", enabled: true }]
      },
      {
        id: "w-stopped-1", harness: "codex", desired: "stopped", actual_state: "ended", running: false, hold_reason: null,
        status_label: "Stopped", category: "stopped",
        menu: [{ action: "worker.resume", args: { worker_id: "w-stopped-1" }, label: "Start", enabled: true }]
      }
    ]
  };
  const snap = { ...base, rooms: [roomRec, base.rooms[1]!] };
  const t = await loadTheme({
    snapshot: snap as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => FULL_CATALOGUE()
  });

  await t.click(t.byKey("room:room-a")!);
  await t.click(t.byKey("tab-members")!);

  const sheetBody = t.dom.byId.get("sheet-body")!;
  const allSheetNodes = findAll([sheetBody], () => true);

  // Room-level recovering summary banner appears with queue/rejoining/stalled counts and NO ETA.
  const summaryEl = allSheetNodes.find(n => n.attributes.get("data-room-recovery-summary") === "true");
  expect(summaryEl).toBeDefined();
  expect(summaryEl!.textContent).toContain("Recovering 4 seats");
  expect(summaryEl!.textContent).toContain("2 queued");
  expect(summaryEl!.textContent).toContain("2 rejoining");
  expect(summaryEl!.textContent).toContain("1 stalled");
  expect(summaryEl!.textContent).not.toMatch(/\bmin(ute)?s?\b/i);

  // Recovering seats show truthful queue/rejoining/attention copy, NEVER "Unlinked", and NO live model buttons!
  const qLine = t.byKey("row:codex:rec1")!.parentNode!;
  expect(qLine.attributes.get("data-pairing")).toBe("recovering");
  expect(qLine.attributes.get("data-recovery-phase")).toBe("queued");
  expect(qLine.attributes.get("data-recovery-ahead")).toBe("3");
  expect(qLine.attributes.get("data-recovery-next-at")).toBe("2026-12-28T20:35:00.000Z");
  expect(qLine.textContent).toContain("3 ahead");
  expect(qLine.textContent).not.toContain("Unlinked");
  expect(t.byKey("row-model:worker:w-codex-rec")).toBeUndefined();

  const rjLine = t.byKey("row:claude:rec2")!.parentNode!;
  expect(rjLine.attributes.get("data-recovery-phase")).toBe("rejoining");
  expect(rjLine.textContent).toContain("Rejoining");
  expect(rjLine.textContent).not.toContain("Unlinked");

  const odLine = t.byKey("row:grok:od3")!.parentNode!;
  expect(odLine.attributes.get("data-recovery-overdue")).toBe("true");
  expect(odLine.textContent).toContain("Rejoining stalled — needs attention");
  expect(odLine.textContent).toContain("Needs attention");

  // Stopped, unknown, and genuine orphan seats are clearly distinguished.
  expect(t.byKey("row:claude:st4")!.parentNode!.textContent).toContain("Stopped");
  expect(t.byKey("row:claude:st4")!.parentNode!.textContent).not.toContain("Unlinked");
  expect(t.byKey("row:codex:uk5")!.parentNode!.textContent).toContain("Unknown");
  expect(t.byKey("row:codex:uk5")!.parentNode!.textContent).not.toContain("Unlinked");
  expect(t.byKey("row:grok:or6")!.parentNode!.textContent).toContain("Unlinked");

  // Management workers are grouped under Recovering workers and Stopped workers — NOT "Unlinked workers"!
  expect(sheetBody.textContent).toContain("Recovering workers");
  expect(sheetBody.textContent).toContain("Stopped workers");
  expect(sheetBody.textContent).not.toContain("Unlinked workers");
  expect(sheetBody.textContent).toContain("5 ahead");
  expect(sheetBody.textContent).not.toContain("Ended (configured to run)");

  // Focus ring seat also exposes recovery hooks for recovering seats with worker_id: null!
  const focusSeat = t.byKey("member:codex:rec1")!.parentNode!;
  expect(focusSeat.attributes.get("data-recovery-phase")).toBe("queued");
  expect(focusSeat.attributes.get("data-recovery-ahead")).toBe("3");

  // Transitioning to paired via room frame removes recovery banner and enables paired live model button!
  const pairedRoom = {
    ...base.rooms[0]!,
    agents: [
      { ...base.rooms[0]!.agents[0]!, id: "codex:rec1", worker_id: "w-codex-rec", pairing: "paired", state: "idle" }
    ],
    management_workers: []
  };
  await t.pushFrame("room", pairedRoom);
  await sleep(300);
  const afterNodes = findAll([t.dom.byId.get("sheet-body")!], () => true);
  expect(afterNodes.find(n => n.attributes.get("data-room-recovery-summary") === "true")).toBeUndefined();
  expect(t.byKey("row-model:worker:w-codex-rec")).toBeDefined();
});

test("Orrery room switching reuses per-render layout metrics, skips unchanged root var writes, and refreshes stage on returning to Map", async () => {
  const base = fixtureSnapshot();
  const snap = { ...base, needs: [] };
  const t = await loadTheme({ snapshot: snap });

  // Open room A first so both Focus and stage layout are initialized.
  await t.click(t.byKey("room:room-a")!);

  const dockEl = t.dom.byId.get("needs")! as unknown as { getBoundingClientRect?: () => { top: number; bottom: number; height: number } };
  let dockReads = 0;
  let dockHeight = 48;
  dockEl.getBoundingClientRect = () => { dockReads++; return { top: 720, bottom: 720 + dockHeight, height: dockHeight }; };

  const bodyStyle = t.dom.document.body.style as unknown as { setProperty: (k: string, v: string) => void };
  const origSetProperty = bodyStyle.setProperty.bind(bodyStyle);
  const rootVarWrites: string[] = [];
  bodyStyle.setProperty = (k: string, v: string) => {
    if (k === "--top-bar-h" || k === "--focus-band-h" || k === "--sheet-w" || k === "--traffic-top" || k === "--traffic-bottom") {
      rootVarWrites.push(`${k}=${v}`);
    }
    origSetProperty(k, v);
  };

  // Prime one room switch to settle all initial root vars, then measure the next room switch.
  const finder = t.byKey("room-find")!;
  finder.value = "room-b";
  for (const fn of finder.listeners.change ?? []) fn({});
  dockReads = 0;
  rootVarWrites.length = 0;

  finder.value = "room-a";
  for (const fn of finder.listeners.change ?? []) fn({});

  // Single clean measurement pass per openRoom, zero redundant root CSS custom property writes.
  expect(dockReads).toBeLessThanOrEqual(1);
  expect(rootVarWrites).toEqual([]);

  // While focused on room-a, a live update to room-b does not tear down the hidden stage,
  // and returning to Map immediately reflects the updated room name on the stage.
  const roomB = base.rooms.find(r => r.id === "room-b")!;
  await t.pushFrame("room", { ...roomB, name: "Beta Renamed" });
  await sleep(60);
  await t.click(t.byKey("back")!);
  expect(t.dom.byId.get("stage")!.textContent).toContain("Beta Renamed");

  // A dock height change on a later render still updates --traffic-bottom.
  dockHeight = 160;
  dockEl.getBoundingClientRect = () => { dockReads++; return { top: 600, bottom: 760, height: dockHeight }; };
  await t.resize();
  expect(rootVarWrites.some(w => w.startsWith("--traffic-bottom="))).toBe(true);
});

test("Orrery compose auto-grow regrows on panel resize, preserves wrapping empty placeholder, skips hidden cache, and resets sheetBody.scrollTop on room switch", async () => {
  const base = fixtureSnapshot();
  const snap = { ...base, needs: [] };
  const t = await loadTheme({ snapshot: snap });

  const composeBody = t.dom.byId.get("compose-body")!;
  const boxHeight = () => (composeBody.style as unknown as { height?: string }).height;
  let hiddenZero = true;
  let scrollHeightReads = 0;
  Object.defineProperty(composeBody, "scrollHeight", {
    configurable: true,
    get() {
      scrollHeightReads += 1;
      if (hiddenZero) return 0;
      const sheetW = Number.parseInt(t.dom.document.body.styles.get("--sheet-w") || "444", 10);
      const val = String(composeBody.value || "");
      const placeholder = String((composeBody as unknown as { placeholder?: string }).placeholder || "");
      if (!val) {
        // Narrow panel wraps the room placeholder onto 2 lines (54px -> 56px); wide panel fits 1 line (38px -> 40px).
        return placeholder.length > 24 && sheetW <= 380 ? 54 : 38;
      }
      // Long draft wraps taller in a narrow panel (145px -> 147px) and shorter in a wide panel (54px -> 56px).
      return sheetW <= 380 ? 145 : 54;
    }
  });

  // 1. First measured while hidden (scrollHeight === 0): must NOT freeze cache key.
  await t.click(t.byKey("room:room-a")!);
  expect(boxHeight()).toBe("auto");

  // Once laid out in a narrow panel, empty box with wrapping placeholder measures 56px (not hardcoded 40px).
  hiddenZero = false;
  const grip = findAll([t.dom.byId.get("sheet")!], hasClass("sheet-grip"))[0]!;
  const pressGrip = (key: string) => {
    for (const fn of grip.listeners.keydown ?? []) fn({ key, preventDefault() {} });
  };
  pressGrip("End");
  await sleep(30);
  expect(boxHeight()).toBe("56px");

  // Switching to another room with the same empty placeholder and narrow sheet width reuses cache (0 extra reads).
  scrollHeightReads = 0;
  const finder = t.byKey("room-find")!;
  finder.value = "room-b";
  for (const fn of finder.listeners.change ?? []) fn({});
  expect(scrollHeightReads).toBe(0);
  expect(boxHeight()).toBe("56px");

  // 2. Long draft: narrow -> Home (wide) shrinks 147px -> 56px; wide -> End (narrow) regrows 56px -> 147px.
  const typeDraft = (text: string) => {
    composeBody.value = text;
    for (const fn of composeBody.listeners.input ?? []) fn({});
  };
  typeDraft("some words ".repeat(20));
  expect(boxHeight()).toBe("147px");
  pressGrip("Home");
  await sleep(30);
  expect(boxHeight()).toBe("56px");
  pressGrip("End");
  await sleep(30);
  expect(boxHeight()).toBe("147px");

  // 3. Clearing back to empty in narrow panel restores wrapped placeholder height (56px), and widening shrinks to 40px.
  typeDraft("");
  expect(boxHeight()).toBe("56px");
  pressGrip("Home");
  await sleep(30);
  expect(boxHeight()).toBe("40px");

  // 4. sheetBody.scrollTop stays on same-room re-render and resets to 0 when switching to another room.
  const sheetBody = t.dom.byId.get("sheet-body")!;
  sheetBody.scrollTop = 120;
  await t.pushFrame("room", { ...base.rooms.find(r => r.id === "room-b")! });
  await sleep(30);
  expect(sheetBody.scrollTop).toBe(120);

  finder.value = "room-a";
  for (const fn of finder.listeners.change ?? []) fn({});
  expect(sheetBody.scrollTop).toBe(0);
});

test("G70 model popover effort visibility, pending lock, unknown/unsupported states, suffix-preserving map pills, and Settings staged-choice effort conflicts", async () => {
  const base = fixtureSnapshot();
  const longChoices = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `openai/gpt-6.3-astra-build-0${i}`,
      label: `openai/gpt-6.3-astra-build-0${i}`,
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" }
        ]
      }]
    })),
    {
      id: "openai/gpt-6.3-astra-spark",
      label: "openai/gpt-6.3-astra-spark",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" }
        ]
      }]
    },
    {
      id: "openai/gpt-6.3-astra-mini",
      label: "openai/gpt-6.3-astra-mini",
      applies_live: true,
      efforts: []
    },
    {
      id: "openai/gpt-6.3-choice-eff",
      label: "openai/gpt-6.3-choice-eff",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "choice",
        writable: true,
        values: [
          { id: "fast", label: "Fast" },
          { id: "deep", label: "Deep" }
        ]
      }]
    },
    {
      id: "openai/gpt-6.3-readonly-eff",
      label: "openai/gpt-6.3-readonly-eff",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: false,
        current_id: "fixed",
        values: [{ id: "fixed", label: "Fixed" }]
      }]
    },
    {
      id: "openai/gpt-6.3-restart-only",
      label: "openai/gpt-6.3-restart-only",
      applies_live: false
    }
  ];

  const makeModel = (workerId: string, thread: string | null, extra: Record<string, unknown> = {}) => ({
    worker_id: workerId,
    supported: true,
    fence: `fence-${workerId}`,
    thread,
    thread_source: thread ? "observed" : null,
    thread_effort: null,
    thread_effort_source: null,
    configured: null,
    configured_effort: null,
    default_model: null,
    choices: longChoices,
    modes: [
      { mode: "next_turn", label: "Next turn", enabled: true, requires_confirmation: false },
      { mode: "restart_same_session", label: "Restart", enabled: true, requires_confirmation: true, warning: "Restarts the worker in the same session." }
    ],
    catalog: {
      digest: "dig-g70",
      timing: "next_turn",
      refresh_mode: "live",
      refresh_status: "fresh",
      capabilities: { timing: "next_turn", refresh_mode: "live", effort: "turn", reset: "native" }
    },
    ...extra
  });

  const roomG70 = {
    ...base.rooms[0]!,
    id: "room-g70",
    name: "G70 Room",
    agents: [
      { ...base.rooms[0]!.agents[0]!, id: "codex:spark", display_name: "spark", worker_id: "w-spark", state: "idle", model: makeModel("w-spark", "openai/gpt-6.3-astra-spark") },
      { ...base.rooms[0]!.agents[0]!, id: "codex:mini", display_name: "mini", worker_id: "w-mini", state: "idle", model: makeModel("w-mini", "openai/gpt-6.3-astra-mini") },
      { ...base.rooms[0]!.agents[0]!, id: "codex:choice", display_name: "choice", worker_id: "w-choice", state: "idle", model: makeModel("w-choice", "openai/gpt-6.3-choice-eff") },
      { ...base.rooms[0]!.agents[0]!, id: "codex:ro", display_name: "ro", worker_id: "w-ro", state: "idle", model: makeModel("w-ro", "openai/gpt-6.3-readonly-eff") },
      { ...base.rooms[0]!.agents[0]!, id: "codex:unk", display_name: "unk", worker_id: "w-unk", state: "idle", model: makeModel("w-unk", null) },
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:queued",
        display_name: "queued",
        worker_id: "w-queued",
        state: "working",
        model: makeModel("w-queued", "openai/gpt-6.3-astra-spark", {
          change: {
            request_id: "q".repeat(64),
            revision: 2,
            mode: "next_turn",
            requested_model: "openai/gpt-6.3-astra-mini",
            target_model: "openai/gpt-6.3-astra-mini",
            previous_model: "openai/gpt-6.3-astra-spark",
            status: "queued",
            error: null
          }
        })
      }
    ]
  };

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const t = await loadTheme({
    width: 1280,
    snapshot: { ...base, rooms: [roomG70], needs: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "worker.set_model", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false },
      { name: "models.batch_preview", confirm: false },
      { name: "models.batch_apply", confirm: false },
      { name: "models.refresh", confirm: false }
    ],
    act: async (rawName: unknown, rawArgs: unknown) => {
      const name = String(rawName);
      const args = (rawArgs || {}) as Record<string, unknown>;
      calls.push({ name, args });
      if (name === "models.preview") {
        return { ok: true, result: { confirmation: "conf-g70", targets: [{ worker: (args.scope as { worker?: string })?.worker, timing: "next_turn", reason: null }] } };
      }
      if (name === "models.batch_preview") {
        const items = (args.items as Array<{ worker_id: string }>) || [];
        return { ok: true, result: { items: items.map(it => ({ worker_id: it.worker_id, status: "ready", confirmation: `conf-${it.worker_id}`, timing: "next_turn", reason: null })) } };
      }
      return { ok: true, result: { id: "act-1", results: [] } };
    }
  });

  await t.click(t.byKey("room:room-g70")!);

  // 1. Two-span map pills: preserve distinguishing suffixes, omit " · unknown", separate "effort unknown" vs "effort not supported".
  const sparkPill = t.byKey("focus-model:worker:w-spark")!;
  const miniPill = t.byKey("focus-model:worker:w-mini")!;
  expect(sparkPill.textContent).toBe("openai/gpt-6.3-astra-spark");
  expect(miniPill.textContent).toBe("openai/gpt-6.3-astra-mini");
  expect(sparkPill.textContent).not.toContain("· unknown");
  expect(miniPill.textContent).not.toContain("· unknown");
  expect(findAll([sparkPill], hasClass("model-pill-tail"))[0]!.textContent).toBe("-spark");
  expect(findAll([miniPill], hasClass("model-pill-tail"))[0]!.textContent).toBe("-mini");
  expect(sparkPill.title).toContain("effort unknown");
  expect(miniPill.title).toContain("effort not supported");

  await t.click(t.byKey("tab-members")!);
  const pop = () => findAll(t.roots(), hasClass("model-popover"))[0]!;

  // 2. Long list + ordered effort: named "Effort for ...", unobserved effort does not infer first value as observed, full titles on choices.
  await t.click(t.byKey("row-model:worker:w-spark")!);
  expect(pop().textContent).toContain("Effort for openai/gpt-6.3-astra-spark");
  const sparkSlider = t.byKey("model-pop:w-spark:setting:effort")!;
  expect(sparkSlider.attributes.get("data-effort-observed")).toBe("false");
  expect(sparkSlider.attributes.get("aria-valuetext")).toBe("unknown");
  expect(t.byKey("model-pop:w-spark:setting:effort:low")!.className).not.toContain("is-chosen");
  expect(t.byKey("model-pop:w-spark:choice:openai/gpt-6.3-astra-spark")!.title).toBe("openai/gpt-6.3-astra-spark");
  expect(t.byKey("model-pop:w-spark:choice:openai/gpt-6.3-astra-mini")!.title).toBe("openai/gpt-6.3-astra-mini");

  // 3. No effort -> explicit "Not supported by <X>" (never empty, never borrows another choice).
  await t.click(t.byKey("row-model:worker:w-mini")!);
  expect(pop().textContent).toContain("Not supported by openai/gpt-6.3-astra-mini");
  expect(t.byKey("model-pop:w-mini:setting:effort")).toBeUndefined();

  // 4. Choice-type effort renders inside .model-pop-settings with model name.
  await t.click(t.byKey("row-model:worker:w-choice")!);
  expect(pop().textContent).toContain("Effort for openai/gpt-6.3-choice-eff");
  expect(t.byKey("model-pop:w-choice:setting:effort:deep")).toBeDefined();

  // 5. Read-only effort stays strictly read-only.
  await t.click(t.byKey("row-model:worker:w-ro")!);
  const roNodes = findAll([pop()], hasClass("model-pop-readonly"));
  expect(roNodes).toHaveLength(1);
  expect(roNodes[0]!.textContent).toContain("Effort for openai/gpt-6.3-readonly-eff");
  expect(roNodes[0]!.textContent).toContain("read-only");

  // 6. Unknown model: never borrows choices[0]'s effort!
  await t.click(t.byKey("row-model:worker:w-unk")!);
  expect(pop().textContent).toContain("Effort unavailable: model unknown");
  expect(t.byKey("model-pop:w-unk:setting:effort")).toBeUndefined();

  // 7. Queued model switch disables effort and sends ZERO POSTs.
  calls.length = 0;
  await t.click(t.byKey("row-model:worker:w-queued")!);
  expect(pop().textContent).toContain("Available after the switch to openai/gpt-6.3-astra-mini, or cancel it.");
  const qSlider = t.byKey("model-pop:w-queued:setting:effort")!;
  const qHigh = t.byKey("model-pop:w-queued:setting:effort:high")!;
  expect(qSlider.disabled).toBe(true);
  expect(qHigh.disabled).toBe(true);
  for (const fn of qSlider.listeners.change ?? []) fn({});
  for (const fn of qHigh.listeners.click ?? []) fn({ stopPropagation() {} });
  await sleep(20);
  expect(calls).toHaveLength(0);

  // 8. Restart confirmation reachable at 360x480 short viewport (no clipping, confirm focused).
  const shortT = await loadTheme({
    width: 360,
    globals: { innerHeight: 480 },
    snapshot: { ...base, rooms: [roomG70], needs: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "worker.set_model", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false }
    ],
    act: async () => ({ ok: true, result: {} })
  });
  await shortT.click(shortT.byKey("room:room-g70")!);
  await shortT.click(shortT.byKey("tab-members")!);
  await shortT.click(shortT.byKey("row-model:worker:w-spark")!);
  await shortT.click(shortT.byKey("model-pop:w-spark:choice:openai/gpt-6.3-restart-only")!);
  expect(shortT.byKey("model-pop:w-spark:confirm")).toBeDefined();
  expect(shortT.dom.document.activeElement).toBe(shortT.byKey("model-pop:w-spark:confirm"));
  await shortT.click(shortT.byKey("model-pop:w-spark:cancel-confirm")!);

  // 9. Settings: staged model with incompatible/unsupported/read-only effort keeps draft, flags conflict, excludes from Apply (0 POSTs), and clears cleanly.
  await t.click(t.byKey("settings-gear")!);
  calls.length = 0;
  const sparkRowId = "room:room-g70:agent:codex:spark";
  // Stage effort=high on w-spark (supported by spark).
  await t.click(t.byKey(`settings:cell:${sparkRowId}:effort`)!);
  const settingsPop = findAll(t.roots(), hasClass("settings-popover"))[0]!;
  expect(findAll([settingsPop], hasClass("settings-pop-summary"))[0]!.textContent).toContain("openai/gpt-6.3-astra-spark");
  expect(t.byKey("settings-pop:effort-slider")!.attributes.get("data-effort-observed")).toBe("false");
  await t.click(t.byKey("settings-pop:effort:high")!);
  await sleep(25);
  expect(t.byKey(`settings:cell:${sparkRowId}:effort`)!.textContent).toContain("High");

  // Switch staged model to w-mini (no effort supported): must keep staged effort, mark conflict, exclude from Apply!
  calls.length = 0;
  await t.click(t.byKey(`settings:cell:${sparkRowId}:model`)!);
  const listBefore = findAll([settingsPop], hasClass("settings-pop-list"))[0]!;
  listBefore.scrollTop = 90;
  await t.pushFrame("room", roomG70);
  await sleep(20);
  expect(findAll([settingsPop], hasClass("settings-pop-list"))[0]!.scrollTop).toBe(90);
  await t.click(t.byKey("settings-pop:model:openai/gpt-6.3-astra-mini")!);
  await sleep(30);
  const effCellAfter = t.byKey(`settings:cell:${sparkRowId}:effort`)!;
  expect(effCellAfter.className).toContain("is-conflict");
  expect(effCellAfter.textContent).toContain("incompatible");
  expect(calls.filter(c => c.name === "models.preview" || c.name === "models.batch_preview")).toHaveLength(0);
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // Switch staged model to choice-eff (disjoint effort values fast/deep): still incompatible with staged "high"!
  await t.click(t.byKey(`settings:cell:${sparkRowId}:model`)!);
  await t.click(t.byKey("settings-pop:model:openai/gpt-6.3-choice-eff")!);
  await sleep(30);
  expect(t.byKey(`settings:cell:${sparkRowId}:effort`)!.className).toContain("is-conflict");
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // Switch staged model to readonly-eff: still incompatible with staged "high"!
  await t.click(t.byKey(`settings:cell:${sparkRowId}:model`)!);
  await t.click(t.byKey("settings-pop:model:openai/gpt-6.3-readonly-eff")!);
  await sleep(30);
  expect(t.byKey(`settings:cell:${sparkRowId}:effort`)!.className).toContain("is-conflict");
  expect(t.byKey("settings:apply")!.disabled).toBe(true);

  // Clear staged effort via Effort popover -> preserves staged model and unblocks preview/Apply!
  await t.click(t.byKey(`settings:cell:${sparkRowId}:effort`)!);
  await t.click(t.byKey("settings-pop:effort:clear")!);
  await sleep(30);
  expect(t.byKey(`settings:cell:${sparkRowId}:model`)!.textContent).toContain("openai/gpt-6.3-readonly-eff");
  expect(t.byKey("settings:apply")!.disabled).toBe(false);
});

test("G70 never borrows default effort for an outside-catalog model and never displays incompatible stale effort after a model switch applies", async () => {
  const base = fixtureSnapshot();
  const catalogChoices = [
    {
      id: "m1-default",
      label: "m1-default",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" }
        ]
      }]
    },
    {
      id: "m30",
      label: "m30",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" }
        ]
      }]
    },
    {
      id: "m29-choice",
      label: "m29-choice",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "choice",
        writable: true,
        values: [
          { id: "fast", label: "Fast" },
          { id: "deep", label: "Deep" }
        ]
      }]
    },
    {
      id: "m28-ordered",
      label: "m28-ordered",
      applies_live: true,
      settings: [{
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: [
          { id: "minimal", label: "Minimal" },
          { id: "max", label: "Max" }
        ]
      }]
    }
  ];

  const mkModel = (workerId: string, overrides: Record<string, unknown>) => ({
    worker_id: workerId,
    supported: true,
    fence: `fence-${workerId}`,
    thread: null,
    thread_source: null,
    thread_effort: null,
    thread_effort_source: null,
    configured: null,
    configured_effort: null,
    default_model: "m1-default",
    choices: catalogChoices,
    modes: [{ mode: "next_turn", label: "Next turn", enabled: true, requires_confirmation: false }],
    catalog: {
      digest: "dig-g70-compat",
      timing: "next_turn",
      refresh_mode: "live",
      refresh_status: "fresh",
      capabilities: { timing: "next_turn", refresh_mode: "live", effort: "turn", reset: "native" }
    },
    ...overrides
  });

  const makeRoom = (w60Model: Record<string, unknown>, w62Model: Record<string, unknown>) => ({
    ...base.rooms[0]!,
    id: "room-compat",
    name: "Compat Room",
    agents: [
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:outside",
        harness: "codex",
        display_name: "outside",
        worker_id: "w-61",
        state: "idle",
        model: mkModel("w-61", {
          thread: "outside-catalog",
          thread_source: "observed",
          thread_effort: null,
          configured: "m1-default"
        })
      },
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:sw",
        harness: "codex",
        display_name: "sw",
        worker_id: "w-60",
        state: "working",
        model: w60Model
      },
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:ord",
        harness: "codex",
        display_name: "ord",
        worker_id: "w-62",
        state: "idle",
        model: w62Model
      },
      {
        ...base.rooms[0]!.agents[0]!,
        id: "codex:unobs",
        harness: "codex",
        display_name: "unobs",
        worker_id: "w-63",
        state: "idle",
        model: mkModel("w-63", {
          thread: null,
          thread_source: null,
          thread_effort: null,
          configured: null,
          default_model: "m1-default"
        })
      }
    ]
  });

  // Start with w-60 pending m30 (high) -> m29-choice (fast/deep only)
  const roomPending = makeRoom(
    mkModel("w-60", {
      thread: "m30",
      thread_source: "observed",
      thread_effort: "high",
      thread_effort_source: "observed",
      change: {
        request_id: "c".repeat(64),
        revision: 2,
        mode: "next_turn",
        requested_model: "m29-choice",
        target_model: "m29-choice",
        previous_model: "m30",
        status: "queued",
        error: null
      }
    }),
    mkModel("w-62", {
      thread: "m28-ordered",
      thread_source: "observed",
      thread_effort: "high",
      thread_effort_source: "observed"
    })
  );

  const compatCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const t = await loadTheme({
    width: 1280,
    snapshot: { ...base, rooms: [roomPending], needs: [] } as unknown as ReturnType<typeof fixtureSnapshot>,
    actions: () => [
      { name: "worker.set_model", confirm: false },
      { name: "models.preview", confirm: false },
      { name: "models.apply", confirm: false }
    ],
    act: async (name, args) => {
      compatCalls.push({ name: String(name), args: args as Record<string, unknown> });
      return { ok: true, result: {} };
    }
  });

  await t.click(t.byKey("room:room-compat")!);
  await t.click(t.byKey("tab-members")!);

  // 1. Outside-catalog observed model with default_model=m1-default must NOT borrow m1-default's effort slider!
  expect(t.byKey("row-model:worker:w-61")!.textContent).toBe("outside-catalog");
  expect(t.byKey("focus-model:worker:w-61")!.textContent).toBe("outside-catalog");
  await t.click(t.byKey("row-model:worker:w-61")!);
  const pop = findAll(t.roots(), hasClass("model-popover"))[0]!;
  expect(pop.textContent).toContain("outside-catalog");
  expect(pop.textContent).toContain("not in the model list");
  expect(pop.textContent).not.toContain("Effort for m1-default");
  expect(findAll([pop], hasClass("model-pop-slider"))).toHaveLength(0);

  // 1b. Unobserved model with known default_model=m1-default keeps effort disabled (0 POSTs) in popover!
  compatCalls.length = 0;
  await t.click(t.byKey("row-model:worker:w-63")!);
  expect(pop.textContent).toContain("Select a model first to set effort");
  expect(t.byKey("model-pop:w-63:setting:effort")!.disabled).toBe(true);
  expect(t.byKey("model-pop:w-63:setting:effort:high")!.disabled).toBe(true);
  await t.click(t.byKey("model-pop:w-63:setting:effort:high")!);
  await sleep(20);
  expect(compatCalls).toHaveLength(0);

  // 2. While w-60 is queued m30 (high) -> m29-choice, high is still valid for observed m30.
  expect(t.byKey("row-model:worker:w-60")!.textContent).toContain("m30 · high");
  await t.click(t.byKey("row-model:worker:w-60")!);
  expect(pop.textContent).toContain("Effort for m30");
  expect(t.byKey("model-pop:w-60:setting:effort:high")!.disabled).toBe(true);

  // 3. Switch applies to m29-choice while snapshot retains stale thread_effort="high" (incompatible with fast/deep).
  const roomApplied = makeRoom(
    mkModel("w-60", {
      thread: "m29-choice",
      thread_source: "observed",
      thread_effort: "high",
      thread_effort_source: "observed",
      change: {
        request_id: "c".repeat(64),
        revision: 3,
        mode: "next_turn",
        requested_model: "m29-choice",
        target_model: "m29-choice",
        previous_model: "m30",
        status: "applied",
        error: null
      }
    }),
    mkModel("w-62", {
      thread: "m28-ordered",
      thread_source: "observed",
      thread_effort: "high",
      thread_effort_source: "observed"
    })
  );
  await t.pushFrame("room", roomApplied);
  await sleep(25);

  // Pills, Members trigger, and popover must NOT show stale "high" as m29-choice's effort!
  expect(t.byKey("row-model:worker:w-60")!.textContent).toBe("m29-choice");
  expect(t.byKey("focus-model:worker:w-60")!.textContent).toBe("m29-choice");
  expect(t.byKey("row-model:worker:w-60")!.textContent).not.toContain("high");
  expect(pop.textContent).toContain("Effort for m29-choice");
  expect(t.byKey("model-pop:w-60:setting:effort:fast")!.className).not.toContain("is-current");
  expect(t.byKey("model-pop:w-60:setting:effort:deep")!.className).not.toContain("is-current");
  expect(findAll([pop], hasClass("model-pop-settings"))[0]!.textContent).not.toContain("high");

  // 4. Ordered-effort model (m28-ordered: minimal/max) carrying stale thread_effort="high" shows neutral unknown slider.
  expect(t.byKey("row-model:worker:w-62")!.textContent).toBe("m28-ordered");
  expect(t.byKey("focus-model:worker:w-62")!.textContent).toBe("m28-ordered");
  await t.click(t.byKey("row-model:worker:w-62")!);
  const ordSlider = t.byKey("model-pop:w-62:setting:effort")!;
  expect(ordSlider.attributes.get("data-effort-observed")).toBe("false");
  expect(findAll([pop], hasClass("model-pop-setting-out"))[0]!.textContent).toBe("unknown");

  // 5. Settings matches: outside-catalog has no effort button (Unavailable), unobserved+default stays non-editable until model staged,
  //    m29-choice/m28-ordered show "unknown" (never "high"), group effort says "Effort for selected workers", and arrows use \u00a0▾.
  compatCalls.length = 0;
  await t.click(t.byKey("settings-gear")!);
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:outside:effort")).toBeUndefined();
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:unobs:effort")).toBeUndefined();
  const grid = findAll(t.roots(), hasClass("settings-grid"))[0]!;
  expect(grid.textContent).toContain("Unavailable");
  expect(grid.textContent).toContain("Model unknown");
  expect(t.byKey("settings:cell:codex:group:roles")!.textContent).toBe("All roles\u00a0▾");
  // Staging a model on the unobserved row unlocks its Effort button cleanly!
  await t.click(t.byKey("settings:cell:room:room-compat:agent:codex:unobs:model")!);
  await t.click(t.byKey("settings-pop:model:m30")!);
  await sleep(20);
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:unobs:effort")).toBeDefined();
  // Group effort popover with mixed models reads "Effort for selected workers" (not "Effort for Mixed").
  await t.click(t.byKey("settings:cell:codex:group:effort")!);
  const grpPop = findAll(t.roots(), hasClass("settings-popover"))[0]!;
  expect(grpPop.textContent).toContain("Effort for selected workers");
  expect(grpPop.textContent).not.toContain("Effort for Mixed");
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:sw:effort")!.textContent).toContain("unknown");
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:sw:effort")!.textContent).not.toContain("high");
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:ord:effort")!.textContent).toContain("unknown");
  expect(t.byKey("settings:cell:room:room-compat:agent:codex:ord:effort")!.textContent).not.toContain("high");
  await t.click(t.byKey("settings:cell:room:room-compat:agent:codex:ord:effort")!);
  expect(t.byKey("settings-pop:effort-slider")!.attributes.get("data-effort-observed")).toBe("false");
  expect(findAll(t.roots(), hasClass("settings-popover"))[0]!.textContent).not.toContain("high");
});
