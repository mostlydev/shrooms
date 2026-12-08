import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { readBuildInfo } from "../build-info.js";
import {
  buildCandidate, candidateCommit, checkForUpdate, discardCandidate, installCandidate, isPlainCheckout, systemCommand,
  UpdateFailed, UpdateRefused, type CommandRunner, type UpdatePlan
} from "../checkout-update.js";
import { ProtocolError } from "../errors.js";
import { LAUNCHD_LABEL, launchdDomain, readInstalledLaunchAgent } from "../server/launchd.js";
import { readServerSnapshot } from "../server/snapshot.js";
import type { ProcessLivenessReader } from "../server/daemon.js";
import { readRunningServerBuild, readUpdateResult, updateResultPath, type UpdateResult } from "../update-status.js";

export type UpdatePhase = "idle" | "checking" | "current" | "available" | "building" | "ready" | "installing" | "failed";

/** What the server is doing now: who a restart interrupts, and how many workers it restarts. */
export interface ServerActivity { busy: string[]; running: number }

export interface PortalUpdaterOptions {
  /** The checkout this portal runs from. */
  root: string;
  dataDir: string;
  /** Starts this portal again once the server runs the new build. Absent when it cannot restart itself. */
  restartPortal?: () => void | Promise<void>;
  run?: CommandRunner;
  platform?: NodeJS.Platform;
  /** The installed server service's program and arguments, or null when there is none. */
  readServerProgram?: () => string[] | null;
  /** Restarts the rooms server through its service. */
  restartServer?: () => Promise<void>;
  /** The id and process of the build the running server loaded; null while it is down or does not say. */
  readServerBuild?: () => { id: string; pid: number } | null;
  /** How the default server-build read tells a live server from a dead one's leftovers. */
  processLiveness?: ProcessLivenessReader;
  readActivity?: () => ServerActivity;
  now?: () => Date;
  /** How long a restarted server has to come back on the expected build. */
  serverWaitMs?: number;
  pollMs?: number;
}

const short = (commit: string) => commit.slice(0, 7);
const targetLabel = (plan: UpdatePlan) =>
  plan.to_version && plan.to_version !== plan.from_version ? `${plan.to_version} · ${short(plan.to)}` : short(plan.to);
const LOG_KEPT = 6000;

/**
 * Updates the checkout the portal and the rooms server run from, in steps
 * the operator can follow: check, build apart from the running version,
 * confirm, then install and restart. A failed build changes nothing. A
 * server that does not come back on the new build is put back on the old one.
 *
 * Reached only through the portal's own actions. It takes no command, path
 * or URL from a request: only commit ids it already holds are compared.
 */
export class PortalUpdater {
  private phase: UpdatePhase = "idle";
  private plan: UpdatePlan | null = null;
  private message = "";
  private log = "";
  private working = false;
  private applying = false;
  private reconfirm = false;
  private readonly run: CommandRunner;
  private readonly now: () => Date;

  constructor(private readonly options: PortalUpdaterOptions) {
    this.run = options.run ?? systemCommand;
    this.now = options.now ?? (() => new Date());
  }

  private resultPath(): string { return updateResultPath(this.options.dataDir); }

  private serverProgram(): string[] | null {
    if (this.options.readServerProgram) return this.options.readServerProgram();
    try { return readInstalledLaunchAgent()?.parsed.program ?? null; } catch { return null; }
  }

  /** Why an update cannot be run from this portal, or null when it can. */
  unavailable(): string | null {
    if ((this.options.platform ?? process.platform) !== "darwin") return "Updating from the portal needs the macOS server service";
    const program = this.serverProgram();
    if (!program || program.length < 2) return "The rooms server is not installed as a service";
    let same = false;
    try {
      same = fs.realpathSync(program[1]!) === fs.realpathSync(path.join(this.options.root, "dist", "cli.js"));
    } catch { /* a missing file is a different installation */ }
    if (!same) return "The rooms server runs from another installation";
    if (!this.options.restartPortal) return "This portal cannot restart itself";
    return null;
  }

  /** The Node the server runs with, so what is built and compiled matches it. */
  private serverNode(): string {
    return this.serverProgram()?.[0] ?? process.execPath;
  }

  private activity(): ServerActivity {
    if (this.options.readActivity) return this.options.readActivity();
    const snapshot = readServerSnapshot(this.options.dataDir);
    if (snapshot.kind !== "ready") return { busy: [], running: 0 };
    const live = snapshot.workers.filter(worker => worker.generation?.ended_at === null);
    return {
      busy: live.filter(worker => worker.generation!.state === "busy" || worker.generation!.state === "awaiting_approval")
        .map(worker => worker.worker_id).sort(),
      running: live.length
    };
  }

  private serverBuild(): { id: string; pid: number } | null {
    if (this.options.readServerBuild) return this.options.readServerBuild();
    // Only a server that is alive now counts: one that wrote its record and died has not come back.
    const found = readRunningServerBuild(this.options.dataDir, this.options.processLiveness);
    return found ? { id: found.build.id, pid: found.pid } : null;
  }

  /** What the operator confirms: these two commits, and exactly these workers interrupted. */
  private confirmation(plan: UpdatePlan, busy: readonly string[]): string {
    return createHash("sha256").update(JSON.stringify([plan.from, plan.to, [...busy].sort()])).digest("hex").slice(0, 16);
  }

  private last(): UpdateResult | null { return readUpdateResult(this.options.dataDir); }

  private record(ok: boolean, plan: UpdatePlan, message: string): void {
    const result: UpdateResult = { at: this.now().toISOString(), ok, from: plan.from, to: plan.to, message };
    try { writeFileAtomic(this.resultPath(), `${JSON.stringify(result)}\n`, 0o600); } catch { /* shown this once only */ }
  }

  private note(text: string): void { this.log = (this.log + text).slice(-LOG_KEPT); }

  private fail(error: unknown, lead = ""): void {
    this.phase = "failed";
    this.message = lead + (error instanceof Error ? error.message : String(error));
    if (error instanceof UpdateFailed && error.output) this.note(`\n${error.output}\n`);
  }

  private requireIdle(): void {
    if (this.working) throw new ProtocolError("target_active", "An update step is already running. Wait for it to finish.");
    const reason = this.unavailable();
    if (reason) throw new ProtocolError("target_active", `${reason}.`);
  }

  private plain = false;

  /** True while an update is being applied (building to install, installing, or rolling back): nothing may restart the portal under it. */
  installing(): boolean { return this.phase === "installing" || this.applying; }

  /** The update section of the portal's own state, or null where this installation is never updated this way. */
  view(): Record<string, unknown> | null {
    // Asked once it holds: git rewrites the checkout's files while an update installs.
    if (!(this.plain ||= isPlainCheckout(this.options.root))) return null;
    const reason = this.unavailable();
    const plan = this.plan;
    const item = (action: string, args: Record<string, string>, label: string, effect: string, note = "") => ({
      action, args, label, enabled: reason === null && !this.working, reason: reason ?? (this.working ? "Working" : null),
      effect, ...(note ? { note } : {}) });
    const menu: unknown[] = [];
    let activity: ServerActivity | null = null;
    if ((this.phase === "ready" || this.phase === "available") && plan) {
      activity = this.activity();
      const target = targetLabel(plan);
      const interrupts = activity.busy.length ? `Interrupts ${activity.busy.join(", ")} mid-turn. `
        : activity.running ? "No worker is mid-turn. " : "";
      const restarted = activity.running === 0 ? "No workers are running. "
        : `${activity.running} running ${activity.running === 1 ? "worker restarts in the same session" : "workers restart in the same sessions"}. `;
      const installNote = `${interrupts}${restarted}If the server does not come back on the new build, the old one is put back.`;
      if (this.phase === "ready") {
        menu.push(item("portal.update.install", { from: plan.from, to: plan.to, confirm: this.confirmation(plan, activity.busy) },
          "Install and restart", `Install ${target} and restart the rooms server and this portal`, installNote));
        menu.push(item("portal.update.discard", { to: plan.to }, "Discard build", `Discard the built ${short(plan.to)}`));
      } else {
        menu.push(item("portal.update.install", { from: plan.from, to: plan.to, confirm: this.confirmation(plan, activity.busy) },
          `Update to ${target}`, `Update to ${target} and restart the rooms server and this portal`, installNote));
        menu.push(item("portal.update.build", { to: plan.to }, `Build ${short(plan.to)}`, `Build ${short(plan.to)} apart from the running version`,
          "Nothing running is touched or restarted until you install it."));
        menu.push(item("portal.update.check", {}, "Check again", "Fetch and compare again"));
      }
    } else if (this.phase !== "checking" && this.phase !== "building" && this.phase !== "installing") {
      menu.push(item("portal.update.check", {}, "Check for update", "Fetch and compare with the main branch"));
    }
    return {
      phase: this.phase,
      message: this.message,
      ...(plan ? {
        from: plan.from, to: plan.to, target: targetLabel(plan),
        ...(plan.to_version ? { to_version: plan.to_version } : {}),
        commits: plan.commits, subjects: plan.subjects, lock_changed: plan.lock_changed
      } : {}),
      ...(activity ? { busy: activity.busy, running: activity.running } : {}),
      ...(this.reconfirm ? { reconfirm: true } : {}),
      log: this.phase === "building" || this.phase === "installing" || this.phase === "failed" ? this.log : "",
      last: this.last(),
      menu
    };
  }

  /**
   * Checks quietly in the background without flashing a checking state or turning
   * offline/transient failures into a header error.
   */
  async checkQuiet(): Promise<void> {
    if (this.working || this.unavailable() !== null) return;
    this.working = true;
    try {
      const found = await checkForUpdate(this.options.root, this.run);
      if (found.kind === "up_to_date") {
        this.plan = null;
        this.reconfirm = false;
        this.phase = "current";
        this.message = `Up to date at ${short(found.head)}.`;
        this.log = "";
      } else {
        this.plan = found.plan;
        this.reconfirm = false;
        this.phase = candidateCommit(this.options.root) === found.plan.to ? "ready" : "available";
        this.message = `${found.plan.commits} new ${found.plan.commits === 1 ? "commit" : "commits"} on ${found.plan.upstream}.`;
        this.log = "";
        if (this.phase !== "ready") discardCandidate(this.options.root);
      }
    } catch {
      // Quiet background checks stay silent on network, dirty-tree, or branch refusals.
    } finally {
      this.working = false;
    }
  }

  /** Fetches and reports whether the main branch has moved. Changes nothing but the fetched refs. */
  async check(): Promise<{ phase: UpdatePhase; message: string }> {
    this.requireIdle();
    this.working = true;
    this.reconfirm = false;
    this.phase = "checking";
    this.message = "";
    this.log = "";
    this.plan = null;
    try {
      const found = await checkForUpdate(this.options.root, this.run);
      if (found.kind === "up_to_date") {
        this.phase = "current";
        this.message = `Up to date at ${short(found.head)}.`;
      } else {
        this.plan = found.plan;
        // A build already made for this exact commit is still good.
        this.phase = candidateCommit(this.options.root) === found.plan.to ? "ready" : "available";
        this.message = `${found.plan.commits} new ${found.plan.commits === 1 ? "commit" : "commits"} on ${found.plan.upstream}.`;
        if (this.phase !== "ready") discardCandidate(this.options.root);
      }
    } catch (error) {
      if (!(error instanceof UpdateRefused) && !(error instanceof UpdateFailed)) { this.phase = "failed"; this.message = "The check failed."; throw error; }
      this.fail(error);
    } finally {
      this.working = false;
    }
    return { phase: this.phase, message: this.message };
  }

  /** Builds the commit that was shown, apart from everything running. Returns at once; the phase says how it went. */
  build(to: string): { phase: UpdatePhase } {
    this.requireIdle();
    const plan = this.plan;
    if (this.phase !== "available" || !plan || plan.to !== to) {
      throw new ProtocolError("invalid_input", "That is not the update on offer now. Check for an update again.");
    }
    this.working = true;
    this.reconfirm = false;
    this.phase = "building";
    this.message = `Building ${short(plan.to)}…`;
    this.log = "";
    void buildCandidate(this.options.root, plan, this.serverNode(), this.run, text => this.note(text)).then(() => {
      this.phase = "ready";
      this.message = `${short(plan.to)} is built and starts. Nothing is installed yet.`;
    }, error => this.fail(error)).finally(() => { this.working = false; });
    return { phase: this.phase };
  }

  discard(to: string): { phase: UpdatePhase } {
    this.requireIdle();
    if (!this.plan || this.plan.to !== to) throw new ProtocolError("invalid_input", "That build is not the one held now.");
    discardCandidate(this.options.root);
    this.plan = null;
    this.reconfirm = false;
    this.phase = "idle";
    this.message = "";
    this.log = "";
    return { phase: this.phase };
  }

  /**
   * Builds (when not yet built), installs the commit, and restarts the server, then this portal.
   * Refused unless it is exactly what was confirmed: the same two commits and
   * the same workers interrupted. Returns at once; the phase says how it goes.
   */
  install(args: { from: string; to: string; confirm: string }): { phase: UpdatePhase } {
    this.requireIdle();
    const plan = this.plan;
    if ((this.phase !== "ready" && this.phase !== "available") || !plan || plan.from !== args.from || plan.to !== args.to) {
      throw new ProtocolError("invalid_input", "That is not the update that is ready now. Check for an update again.");
    }
    if (this.confirmation(plan, this.activity().busy) !== args.confirm) {
      throw new ProtocolError("invalid_input", "The workers that would be interrupted changed. Look at who is busy now, then confirm again.");
    }
    const needsBuild = this.phase === "available";
    this.working = true;
    this.applying = true;
    this.reconfirm = false;
    this.log = "";
    if (needsBuild) {
      this.phase = "building";
      this.message = `Building ${short(plan.to)}…`;
      void this.buildAndCarryOut(plan, args.confirm).finally(() => { this.applying = false; this.working = false; });
    } else {
      this.phase = "installing";
      this.message = `Installing ${short(plan.to)}…`;
      void this.carryOut(plan).finally(() => { this.applying = false; this.working = false; });
    }
    return { phase: this.phase };
  }

  private async buildAndCarryOut(plan: UpdatePlan, confirm: string): Promise<void> {
    try {
      await buildCandidate(this.options.root, plan, this.serverNode(), this.run, text => this.note(text));
    } catch (error) {
      this.fail(error);
      this.record(false, plan, this.message);
      return;
    }
    if (this.confirmation(plan, this.activity().busy) !== confirm) {
      // Busy workers changed while building: keep the built candidate ready and ask again without swapping files or restarting.
      this.phase = "ready";
      this.reconfirm = true;
      this.message = "The workers that would be interrupted changed while building. Confirm again to install.";
      return;
    }
    this.phase = "installing";
    this.message = `Installing ${short(plan.to)}…`;
    await this.carryOut(plan);
  }

  private async restartServer(): Promise<void> {
    if (this.options.restartServer) return this.options.restartServer();
    const result = await this.run("launchctl", ["kickstart", "-k", `${launchdDomain()}/${LAUNCHD_LABEL}`],
      { cwd: this.options.root, timeoutMs: 30_000 });
    if (result.code !== 0) throw new UpdateFailed("The server's service could not be restarted.", result.output.trim());
  }

  /** Waits for a server other than `except` that runs the expected build; any other server when it is null. */
  private async serverCameBack(expected: string | null, except: number | null): Promise<boolean> {
    const deadline = Date.now() + (this.options.serverWaitMs ?? 90_000);
    for (;;) {
      const server = this.serverBuild();
      if (server && server.pid !== except && (expected === null || server.id === expected)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, this.options.pollMs ?? 500));
    }
  }

  private async carryOut(plan: UpdatePlan): Promise<void> {
    const before = this.serverBuild();
    let undo: (() => Promise<void>) | null = null;
    try {
      undo = await installCandidate(this.options.root, plan, this.run);
      this.note(`Moved the checkout to ${short(plan.to)} and put its build in place.\n`);
      const expected = readBuildInfo(this.options.root).id;
      this.message = "Restarting the rooms server…";
      await this.restartServer();
      if (!await this.serverCameBack(expected, before?.pid ?? null)) {
        throw new UpdateFailed("The rooms server did not come back on the new build.");
      }
      this.note("The rooms server is running the new build.\n");
    } catch (error) {
      if (!undo) {
        // Nothing was installed: the running version is as it was.
        this.fail(error);
        this.record(false, plan, this.message);
        return;
      }
      const why = error instanceof Error ? error.message : String(error);
      try {
        await undo();
        // The server that failed to start, if any, is not the one to wait for.
        const failed = this.serverBuild()?.pid ?? null;
        await this.restartServer();
        const back = await this.serverCameBack(before?.id ?? null, failed);
        this.fail(error, back ? "" : "The earlier build is back in place, but the rooms server has not come back yet: check `tt server status`. ");
        this.message = back ? `${why} The earlier build is back in place and the rooms server was restarted on it.` : this.message;
      } catch (undoError) {
        this.fail(undoError, `${why} Putting the earlier build back also failed, so check the checkout and \`tt server status\` in a terminal: `);
      }
      this.record(false, plan, this.message);
      return;
    }
    this.record(true, plan, `Updated from ${short(plan.from)} to ${short(plan.to)}.`);
    this.plan = null;
    this.phase = "idle";
    this.message = "Restarting the portal…";
    try {
      await this.options.restartPortal?.();
    } catch (error) {
      // The update is done and the server runs it; only this page is still the earlier build's.
      this.message = `Updated to ${short(plan.to)} and the rooms server runs it, but the portal did not restart: ${
        error instanceof Error ? error.message : String(error)} Use Restart portal, or run rooms portal again.`;
    }
  }
}
