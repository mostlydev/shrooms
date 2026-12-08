import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readBuildInfo } from "../src/build-info.js";
import { candidateCommit } from "../src/checkout-update.js";
import { PortalUpdater, type ServerActivity } from "../src/portal/update.js";
import { prepareServerRoot } from "../src/server/root.js";
import { updateCheckoutFixture } from "./fixtures/update-checkout.js";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

type View = { phase: string; message: string; log: string; from?: string; to?: string; commits?: number; subjects?: string[];
  busy?: string[]; running?: number; last: { ok: boolean; from: string; to: string; message: string } | null;
  menu: Array<{ action: string; args: Record<string, string>; label: string; enabled: boolean; reason: string | null; effect: string; note?: string }> };

/** A checkout with a remote, and a stand-in rooms server that "runs" whatever build is on disk when it is restarted. */
function setup(options: { serverComesBack?: () => boolean; platform?: NodeJS.Platform; program?: (root: string) => string[] | null } = {}) {
  const f = updateCheckoutFixture(cleanup);
  const dataDir = path.join(f.base, "data");
  fs.mkdirSync(dataDir);
  const activity: ServerActivity = { busy: [], running: 2 };
  let pid = 100;
  let server: { id: string; pid: number } | null = { id: readBuildInfo(f.root).id, pid };
  const restarts: string[] = [];
  const restartPortal = vi.fn();
  const updater = new PortalUpdater({
    root: f.root, dataDir, restartPortal, platform: options.platform ?? "darwin",
    readServerProgram: () => options.program ? options.program(f.root) : [process.execPath, path.join(f.root, "dist", "cli.js"), "server", "run"],
    restartServer: async () => {
      const id = readBuildInfo(f.root).id;
      restarts.push(id);
      server = (options.serverComesBack?.() ?? true) || restarts.length > 1 ? { id, pid: ++pid } : null;
    },
    readServerBuild: () => server,
    readActivity: () => ({ ...activity }),
    now: () => new Date("2026-12-07T09:00:00.000Z"), serverWaitMs: 300, pollMs: 10
  });
  const view = () => updater.view() as View;
  const item = (action: string) => view().menu.find(entry => entry.action === action)!;
  const until = async (phase: string) => {
    for (let i = 0; i < 600 && view().phase !== phase; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(view().phase, `${view().message}\n${view().log}`).toBe(phase);
  };
  return { ...f, dataDir, updater, view, item, until, activity, restarts, restartPortal };
}

test("an update goes check, build, confirm, install: the server restarts on the new build, then the portal", async () => {
  const s = setup();
  const from = s.head();
  expect(s.view()).toMatchObject({ phase: "idle", last: null,
    menu: [{ action: "portal.update.check", label: "Check for update", enabled: true }] });
  expect(await s.updater.check()).toEqual({ phase: "current", message: `Up to date at ${from.slice(0, 7)}.` });

  const to = s.publish("Second", () => s.pack("1.0.1"));
  expect(await s.updater.check()).toEqual({ phase: "available", message: "1 new commit on origin/master." });
  expect(s.view()).toMatchObject({ phase: "available", from, to, commits: 1, subjects: ["Second"] });
  expect(s.item("portal.update.build")).toMatchObject({ args: { to }, label: `Build ${to.slice(0, 7)}`,
    note: "Nothing running is touched or restarted until you install it." });
  expect(() => s.updater.build("f".repeat(40))).toThrow(/not the update on offer now/);

  expect(s.updater.build(to)).toEqual({ phase: "building" });
  expect(s.view().menu).toEqual([]);
  expect(() => s.updater.build(to)).toThrow(/already running/);
  await s.until("ready");
  expect(candidateCommit(s.root)).toBe(to);
  // Built, and nothing running has changed.
  expect(s.head()).toBe(from);
  expect(readBuildInfo(s.root).commit).toBe(from);
  expect(s.restarts).toEqual([]);

  // The confirmation names who is interrupted and is bound to exactly that.
  s.activity.busy = ["claude-a"];
  const install = s.item("portal.update.install");
  expect(install).toMatchObject({ label: "Install and restart", args: { from, to },
    effect: `Install 1.0.1 · ${to.slice(0, 7)} and restart the rooms server and this portal` });
  expect(install.note).toBe("Interrupts claude-a mid-turn. 2 running workers restart in the same sessions. " +
    "If the server does not come back on the new build, the old one is put back.");
  expect(s.view()).toMatchObject({ busy: ["claude-a"], running: 2 });
  s.activity.busy = ["claude-a", "codex-b"];
  expect(() => s.updater.install(install.args as { from: string; to: string; confirm: string }))
    .toThrow(/workers that would be interrupted changed/);
  expect(s.restarts).toEqual([]);
  expect(s.head()).toBe(from);
  expect(s.item("portal.update.install").note).toMatch(/^Interrupts claude-a, codex-b mid-turn\./);

  expect(s.updater.install(s.item("portal.update.install").args as { from: string; to: string; confirm: string })).toEqual({ phase: "installing" });
  await s.until("idle");
  expect(s.head()).toBe(to);
  expect(readBuildInfo(s.root)).toMatchObject({ commit: to, version: "1.0.1" });
  expect(s.restarts).toEqual([readBuildInfo(s.root).id]);
  expect(s.restartPortal).toHaveBeenCalledTimes(1);
  expect(s.view().last).toEqual({ at: "2026-12-07T09:00:00.000Z", ok: true, from, to,
    message: `Updated from ${from.slice(0, 7)} to ${to.slice(0, 7)}.` });
  expect(fs.statSync(path.join(s.dataDir, "portal-update.json")).mode & 0o777).toBe(0o600);
  // A portal started afterwards reads the same result.
  expect((new PortalUpdater({ root: s.root, dataDir: s.dataDir }).view() as View).last).toMatchObject({ ok: true, to });
});

test("the panel stays while git rewrites the checkout's files", () => {
  const s = setup();
  expect(s.view()).toMatchObject({ phase: "idle" });
  const manifest = path.join(s.root, "package.json");
  fs.renameSync(manifest, manifest + ".moving");
  try {
    expect(s.view()).toMatchObject({ phase: "idle" });
  } finally {
    fs.renameSync(manifest + ".moving", manifest);
  }
});

test("a server that does not come back on the new build is put back on the old one, and the portal stays", async () => {
  const s = setup({ serverComesBack: () => false });
  const from = s.head();
  const old = readBuildInfo(s.root).id;
  const to = s.publish("Second", () => s.pack("1.0.1"));
  await s.updater.check();
  s.updater.build(to);
  await s.until("ready");
  s.updater.install(s.item("portal.update.install").args as { from: string; to: string; confirm: string });
  await s.until("failed");
  expect(s.head()).toBe(from);
  expect(readBuildInfo(s.root)).toMatchObject({ commit: from, version: "1.0.0", id: old });
  // Restarted once on the new build, then again on the one put back.
  expect(s.restarts).toHaveLength(2);
  expect(s.restarts[1]).toBe(old);
  expect(s.restartPortal).not.toHaveBeenCalled();
  expect(s.view().message).toBe("The rooms server did not come back on the new build. " +
    "The earlier build is back in place and the rooms server was restarted on it.");
  expect(s.view().last).toMatchObject({ ok: false, from, to });
  expect(s.git(s.root, "status", "--porcelain")).toBe("");
  expect(s.item("portal.update.check").enabled).toBe(true);
  // The undone build is not kept as ready: the next check offers a fresh build.
  expect(candidateCommit(s.root)).toBeNull();
  expect((await s.updater.check()).phase).toBe("available");
});

test("a server that wrote its record and died has not come back: the update is undone", async () => {
  const f = updateCheckoutFixture(cleanup);
  const dataDir = path.join(f.base, "data");
  fs.mkdirSync(dataDir);
  const state = prepareServerRoot(dataDir).dir;
  const DEAD = 2000000099;
  const from = f.head();
  const old = readBuildInfo(f.root);
  // What a server leaves in its state folder: who holds the lock, and which build that process loaded.
  const serverIs = (pid: number) => {
    const build = readBuildInfo(f.root);
    const owner = { pid, process_started_at: `started ${pid}` };
    fs.writeFileSync(path.join(state, "owner.lock"), JSON.stringify({ ...owner, socket_path: null }));
    fs.writeFileSync(path.join(state, "build.json"), JSON.stringify({ ...owner,
      build: { id: build.id, label: build.label, version: build.version, commit: build.commit } }));
  };
  serverIs(100);
  let restarts = 0;
  const restartPortal = vi.fn();
  const updater = new PortalUpdater({ root: f.root, dataDir, restartPortal, platform: "darwin", serverWaitMs: 300, pollMs: 10,
    readServerProgram: () => [process.execPath, path.join(f.root, "dist", "cli.js"), "server", "run"],
    // The new build's server records itself and crashes; the earlier build's server then starts and stays.
    restartServer: async () => { serverIs(++restarts === 1 ? DEAD : 300); },
    readActivity: () => ({ busy: [], running: 0 }),
    processLiveness: pid => pid === DEAD ? "gone" : "alive" });
  const view = () => updater.view() as View;
  const until = async (phase: string) => {
    for (let i = 0; i < 600 && view().phase !== phase; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(view().phase, view().message).toBe(phase);
  };
  const to = f.publish("Second", () => f.pack("1.0.1"));
  await updater.check();
  updater.build(to);
  await until("ready");
  updater.install(view().menu[0]!.args as { from: string; to: string; confirm: string });
  // While installing, nothing else may restart the portal.
  expect(updater.installing()).toBe(true);
  await until("failed");
  expect(updater.installing()).toBe(false);
  expect(view().message).toBe("The rooms server did not come back on the new build. " +
    "The earlier build is back in place and the rooms server was restarted on it.");
  expect(restarts).toBe(2);
  expect(f.head()).toBe(from);
  expect(readBuildInfo(f.root).id).toBe(old.id);
  expect(restartPortal).not.toHaveBeenCalled();
});

test("a portal that cannot restart after the update says so; the update itself stands", async () => {
  const s = setup();
  const from = s.head();
  s.restartPortal.mockRejectedValue(new Error("The new portal exited during startup (code 1). The current portal is still running."));
  const to = s.publish("Second", () => s.pack("1.0.1"));
  await s.updater.check();
  s.updater.build(to);
  await s.until("ready");
  s.updater.install(s.item("portal.update.install").args as { from: string; to: string; confirm: string });
  await s.until("idle");
  for (let i = 0; i < 100 && !/did not restart/.test(s.view().message); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(s.view().message).toBe(`Updated to ${to.slice(0, 7)} and the rooms server runs it, but the portal did not restart: ` +
    "The new portal exited during startup (code 1). The current portal is still running. Use Restart portal, or run rooms portal again.");
  expect(s.head()).toBe(to);
  expect(s.restarts).toHaveLength(1);
  expect(s.view().last).toMatchObject({ ok: true, from, to });
});

test("a failed build shows the compiler's words and changes nothing; a refused check says why", async () => {
  const s = setup();
  const from = s.head();
  const to = s.publish("Broken", () => fs.writeFileSync(path.join(s.source, "break-build"), ""));
  await s.updater.check();
  s.updater.build(to);
  await s.until("failed");
  expect(s.view().message).toBe("npm run build failed.");
  expect(s.view().log).toContain("error TS1005: the fixture build is broken");
  expect(candidateCommit(s.root)).toBeNull();
  expect(s.head()).toBe(from);
  expect(readBuildInfo(s.root).commit).toBe(from);
  expect(s.restarts).toEqual([]);
  expect(s.view().menu.map(entry => entry.action)).toEqual(["portal.update.check"]);

  fs.writeFileSync(path.join(s.root, ".gitignore"), "changed\n");
  expect(await s.updater.check()).toMatchObject({ phase: "failed", message: expect.stringMatching(/uncommitted changes in \.gitignore/) });
  expect(s.restartPortal).not.toHaveBeenCalled();
});

test("a build held for the same commit is offered again, and Discard removes it", async () => {
  const s = setup();
  const to = s.publish("Second", () => s.pack("1.0.1"));
  await s.updater.check();
  s.updater.build(to);
  await s.until("ready");
  // Checking again finds the same commit and the build already made for it.
  expect((await s.updater.check()).phase).toBe("ready");
  expect(() => s.updater.discard("f".repeat(40))).toThrow(/not the one held now/);
  expect(s.updater.discard(to)).toEqual({ phase: "idle" });
  expect(candidateCommit(s.root)).toBeNull();
  // A newer commit makes the held build useless: it is dropped at the next check.
  await s.updater.check();
  s.updater.build(to);
  await s.until("ready");
  const newer = s.publish("Third", () => fs.writeFileSync(path.join(s.source, "note.txt"), "x"));
  expect((await s.updater.check()).phase).toBe("available");
  expect(candidateCommit(s.root)).toBeNull();
  expect(s.view().to).toBe(newer);
});

test("the update is offered only where this portal and the server's service run from the same checkout", async () => {
  const elsewhere = setup({ program: () => [process.execPath, "/somewhere/else/dist/cli.js", "server", "run"] });
  expect(elsewhere.item("portal.update.check")).toMatchObject({ enabled: false, reason: "The rooms server runs from another installation" });
  await expect(elsewhere.updater.check()).rejects.toThrow(/runs from another installation/);

  const none = setup({ program: () => null });
  expect(none.item("portal.update.check").reason).toBe("The rooms server is not installed as a service");
  expect(setup({ platform: "linux" }).item("portal.update.check").reason).toBe("Updating from the portal needs the macOS server service");

  const s = setup();
  const fixed = new PortalUpdater({ root: s.root, dataDir: s.dataDir, platform: "darwin",
    readServerProgram: () => [process.execPath, path.join(s.root, "dist", "cli.js")] });
  expect((fixed.view() as View).menu[0]!.reason).toBe("This portal cannot restart itself");

  // An installation that is not a git checkout shows no update section at all.
  const plain = path.join(s.base, "plain");
  fs.mkdirSync(plain);
  expect(new PortalUpdater({ root: plain, dataDir: s.dataDir }).view()).toBeNull();
});

test("checkQuiet discovers updates in the background and stays silent on errors", async () => {
  const s = setup();
  expect(s.view().phase).toBe("idle");
  await s.updater.checkQuiet();
  expect(s.view().phase).toBe("current");

  // Dirty checkout: quiet check stays silent instead of surfacing a header failure.
  fs.writeFileSync(path.join(s.root, ".gitignore"), "changed\n");
  await s.updater.checkQuiet();
  expect(s.view().phase).toBe("current");
  s.git(s.root, "checkout", "--", ".gitignore");

  // A new commit lands upstream: quiet check surfaces it with install ready to confirm.
  const to = s.publish("Quietly found", () => s.pack("1.0.2"));
  await s.updater.checkQuiet();
  expect(s.view()).toMatchObject({ phase: "available", to, commits: 1, subjects: ["Quietly found"] });
  expect(s.item("portal.update.install")).toMatchObject({
    label: `Update to 1.0.2 · ${to.slice(0, 7)}`,
    effect: `Update to 1.0.2 · ${to.slice(0, 7)} and restart the rooms server and this portal`
  });
});

test("one-step install from available builds, installs, and restarts in a single confirmed flow", async () => {
  const s = setup();
  const from = s.head();
  const to = s.publish("One-step update", () => s.pack("1.0.3"));
  await s.updater.checkQuiet();
  expect(s.view().phase).toBe("available");

  s.activity.busy = ["claude-a"];
  const install = s.item("portal.update.install");
  expect(install.args).toMatchObject({ from, to });
  s.activity.busy = ["claude-a", "codex-b"];
  expect(() => s.updater.install(install.args as { from: string; to: string; confirm: string }))
    .toThrow(/workers that would be interrupted changed/);

  const fresh = s.item("portal.update.install");
  expect(s.updater.install(fresh.args as { from: string; to: string; confirm: string })).toEqual({ phase: "building" });
  expect(s.updater.installing()).toBe(true);
  await s.until("idle");
  expect(s.updater.installing()).toBe(false);
  expect(s.head()).toBe(to);
  expect(readBuildInfo(s.root)).toMatchObject({ commit: to, version: "1.0.3" });
  expect(s.restarts).toEqual([readBuildInfo(s.root).id]);
  expect(s.restartPortal).toHaveBeenCalledTimes(1);
});

test("one-step install from available rechecks busy workers after building and pauses ready if they changed", async () => {
  const s = setup();
  const from = s.head();
  const to = s.publish("Busy mid-build", () => s.pack("1.0.4"));
  await s.updater.checkQuiet();
  expect(s.view().phase).toBe("available");

  // Confirm with two idle workers, then mark claude-a busy while building.
  s.activity.busy = [];
  const install = s.item("portal.update.install");
  expect(s.updater.install(install.args as { from: string; to: string; confirm: string })).toEqual({ phase: "building" });
  s.activity.busy = ["claude-a"];
  await s.until("ready");

  // Candidate is kept ready, nothing running changed, and the new confirmation names claude-a.
  expect(s.updater.installing()).toBe(false);
  expect(candidateCommit(s.root)).toBe(to);
  expect(s.head()).toBe(from);
  expect(s.restarts).toEqual([]);
  expect(s.restartPortal).not.toHaveBeenCalled();
  expect(s.view()).toMatchObject({
    phase: "ready",
    reconfirm: true,
    busy: ["claude-a"],
    message: "The workers that would be interrupted changed while building. Confirm again to install."
  });
  // Old confirmation is still refused; confirming with the updated token installs the ready build directly.
  expect(() => s.updater.install(install.args as { from: string; to: string; confirm: string }))
    .toThrow(/workers that would be interrupted changed/);
  const updated = s.item("portal.update.install");
  expect(updated.note).toMatch(/^Interrupts claude-a mid-turn\./);
  expect(s.updater.install(updated.args as { from: string; to: string; confirm: string })).toEqual({ phase: "installing" });
  await s.until("idle");
  expect(s.head()).toBe(to);
  expect(s.restarts).toHaveLength(1);
  expect(s.restartPortal).toHaveBeenCalledTimes(1);
});

test("one-step install from available records failure and leaves the running version untouched if build fails", async () => {
  const s = setup();
  const from = s.head();
  s.publish("Broken one-step", () => fs.writeFileSync(path.join(s.source, "break-build"), ""));
  await s.updater.checkQuiet();
  const install = s.item("portal.update.install");
  expect(s.updater.install(install.args as { from: string; to: string; confirm: string })).toEqual({ phase: "building" });
  await s.until("failed");
  expect(s.updater.installing()).toBe(false);
  expect(s.head()).toBe(from);
  expect(s.restarts).toEqual([]);
  expect(s.restartPortal).not.toHaveBeenCalled();
  expect(s.view().last).toMatchObject({ ok: false, from });
});
