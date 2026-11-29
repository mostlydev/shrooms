import os from "node:os";
import path from "node:path";
import { assertNotForbiddenTestHome } from "./test-home-guard.js";
import type { Policy } from "./types.js";

export const defaultPolicy: Policy = {
  ownerLeaseTtlMs: 45 * 60 * 1000,
  ownerActivityTtlMs: 45 * 60 * 1000,
  heartbeatIntervalMs: 5 * 60 * 1000,
  claimTtlMs: 20 * 60 * 1000,
  waitForTurnMaxWaitMs: 110 * 1000,
  waitForTurnPollMs: 250,
  waitForEventsMaxWaitMs: 110 * 1000,
  waitForEventsPollMs: 250,
  waitForEventsBatchLimit: 100,
  presenceTtlMs: 4 * 60 * 60 * 1000,
  waiterGraceMs: 10 * 1000,
  idleRoomTtlMs: 7 * 24 * 60 * 60 * 1000
};

export interface ResolveDataDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export function resolveDataDir(options: ResolveDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathModule = platform === "win32" ? path.win32 : path.posix;

  if (env.TALKING_STICK_DATA_DIR && env.TALKING_STICK_DATA_DIR.trim()) {
    return assertNotForbiddenTestHome(path.resolve(env.TALKING_STICK_DATA_DIR), "data directory");
  }

  if (platform === "win32") {
    const appData = env.APPDATA;
    if (!appData) {
      return assertNotForbiddenTestHome(pathModule.join(homeDir, "AppData", "Roaming", "talking-stick"), "data directory");
    }
    return assertNotForbiddenTestHome(pathModule.join(appData, "talking-stick"), "data directory");
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) {
    return assertNotForbiddenTestHome(pathModule.join(xdgDataHome, "talking-stick"), "data directory");
  }

  return assertNotForbiddenTestHome(pathModule.join(homeDir, ".local", "share", "talking-stick"), "data directory");
}
