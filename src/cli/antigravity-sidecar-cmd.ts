import os from "node:os";
import fs from "node:fs";
import { resolveDataDir } from "../config.js";
import { resolveDatabasePath } from "../db.js";
import { startAntigravitySidecar } from "../antigravity-sidecar.js";
import { createSystemNativeWakeTransport } from "../native-wake.js";
import { TalkingStickService } from "../service.js";
import { openSqlite } from "../sqlite.js";

export async function runAntigravitySidecarCommand(): Promise<void> {
  const dataDir = resolveDataDir();
  const hostId = os.hostname();
  const handle = await startAntigravitySidecar({
    dataDir,
    hostId,
    onReady: async () => {
      // Flush pending hints for registered antigravity_app keepers once on startup.
      const dbPath = resolveDatabasePath({ dataDir });
      if (!fs.existsSync(dbPath)) return;
      let service: TalkingStickService | undefined;
      try {
        const db = openSqlite(dbPath, { fileMustExist: true, timeout: 1_000 });
        db.pragma("foreign_keys = ON");
        service = new TalkingStickService({
          db,
          dataDir,
          hostId,
          nativeWakeTransport: createSystemNativeWakeTransport({ data_dir: dataDir })
        });
        const keepers = service
          .listKeepers()
          .filter((keeper) => keeper.transport === "antigravity_app" && keeper.reachable);
        for (const keeper of keepers) {
          await service.flushWakes(undefined, keeper.agent_id).catch(() => { /* durable */ });
        }
      } catch {
        /* fail open; durable rows remain readable via rooms keeper inbox */
      } finally {
        try { service?.close(); } catch { /* ignore */ }
      }
    }
  });

  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      void handle.close().finally(resolve);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGHUP", shutdown);
  });
}
