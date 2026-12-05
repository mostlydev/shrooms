import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { expect, test } from "vitest";
import { discoverBuiltinThemes, loadPortalTheme, resolveThemeAsset } from "../src/portal/theme.js";

const themeDir = path.resolve("themes/lens");

function lensLabels() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(themeDir, "labels.js"), "utf8"), context);
  return context.lensLabels as {
    memberLabel: (agent: { id: string; harness?: string }, peers: Array<{ id: string; harness?: string }>) => string;
    needLine: (need: { kind: string; subject_id: string; summary?: string; hold?: { reason?: string; folder_missing?: boolean; stale?: string } }, agents: Array<{ id: string; harness?: string }>, roomName?: string | null) => string;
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
    uses: { data: ["needs", "rooms", "keepers"], actions: [] }
  });
  expect(discoverBuiltinThemes().map(item => item.manifest.name)).toEqual(["basic", "lens"]);
  for (const asset of ["index.html", "style.css", "app.js", "labels.js"]) {
    const resolved = resolveThemeAsset(theme, `/${asset}`);
    expect(resolved.ok).toBe(true);
  }
  expect(resolveThemeAsset(theme, "/theme.json").ok).toBe(false);
  const page = fs.readFileSync(path.join(themeDir, "index.html"), "utf8");
  const script = fs.readFileSync(path.join(themeDir, "app.js"), "utf8");
  const style = fs.readFileSync(path.join(themeDir, "style.css"), "utf8");
  expect(page).not.toMatch(/https?:\/\//);
  expect(script).not.toMatch(/https?:\/\//);
  expect(style).toContain("prefers-reduced-motion");
  expect(style).toContain("prefers-color-scheme");
  expect(`${page}\n${script}\n${style}`).not.toMatch(/Ridge|quiet room|invented/i);
});

test("lens labels members by harness and composes needs without invented names", () => {
  const labels = lensLabels();
  const grok = { id: "grok:e1821d6c", harness: "grok" };
  const other = { id: "grok:e182aaaa", harness: "grok" };
  const claude = { id: "claude:0b9e74c4", harness: "claude" };
  expect(labels.memberLabel(grok, [grok, claude])).toBe("grok");
  expect(labels.memberLabel(grok, [grok, other])).toBe("grok e1821");
  expect(labels.memberLabel(other, [grok, other])).toBe("grok e182a");
  expect(labels.memberLabel({ id: "human:operator:chat:abc", harness: "human" }, [])).toBe("operator");
  const at = Date.parse("2026-12-05T12:00:00.000Z");
  expect(labels.queueLine({}, at)).toBeNull();
  expect(labels.queueLine({ queued: { count: 0, oldest_at: "2026-12-05T11:00:00.000Z" } }, at)).toBeNull();
  expect(labels.queueLine({ queued: { count: 2, oldest_at: "2026-12-05T11:55:00.000Z" } }, at)).toBe("2 waiting · oldest 5m");
  expect(labels.memberLabel(grok, [grok])).not.toBe(grok.id);

  const agents = [grok, claude];
  expect(labels.needLine({
    kind: "blocker", subject_id: "B1", summary: "made-up sentence"
  }, agents, "shrooms")).toBe("Blocker · B1 · shrooms");
  expect(labels.needLine({
    kind: "lost_agent", subject_id: grok.id, summary: "made-up sentence"
  }, agents, null)).toBe("Lost · grok");
  expect(labels.needLine({
    kind: "held_worker", subject_id: "try-gone", summary: "made-up sentence",
    hold: { reason: "auth_required", folder_missing: true, stale: "folder_missing" }
  }, agents, null)).toBe("Held worker · try-gone · auth_required · folder missing");
  expect(labels.needLine({
    kind: "future_kind", subject_id: "x", summary: "Server worker is held"
  }, agents, null)).toBe("Server worker is held");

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
