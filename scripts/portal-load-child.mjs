// Private portal process for portal-load.mjs. Never open the default profile.
import os from "node:os";
if (!process.send) throw Error("Start via portal-load.mjs");
const [dataDir, theme] = process.argv.slice(2);
if (!dataDir || process.env.TALKING_STICK_DATA_DIR !== dataDir) throw Error("Missing fixture");
const { TalkingStickService } = await import("../src/service.ts");
const { createPortalServer } = await import("../src/portal/server.ts");
const { resolveBuiltinThemeByName } = await import("../src/portal/theme.ts");
const { readServerSnapshot } = await import("../src/server/snapshot.ts");
const { buildPortalSnapshot } = await import("../src/portal-model.ts");
const service = new TalkingStickService({ dataDir, hostId: os.hostname(), processLivenessChecker: () => "alive" });
let portal;
try {
  const readSnapshot = () => {
    const start = performance.now();
    const result = buildPortalSnapshot(
      service,
      readServerSnapshot(dataDir, { liveness: () => "alive" }),
      "human:operator",
      new Date(),
    );
    console.log(JSON.stringify({ kind: "snapshot", theme, at: Date.now(), load: os.loadavg()[0],
      ms: performance.now() - start, rss: process.memoryUsage().rss }));
    return result;
  };
  portal = await createPortalServer({
    dataDir,
    theme: resolveBuiltinThemeByName(theme),
    updater: null,
    streamOptions: {
      readSnapshot,
      modelPollMs: 4000,
      readEventCursor: () => service.getHostEventCursor(),
      readRoomEvents: (after_event_seq, limit) => service.getHostEvents({ after_event_seq, limit }),
    },
  });
  await new Promise(resolve => {
    process.on("message", () => portal.stream.syncNow());
    process.once("disconnect", resolve);
    process.send(portal.launchFilePath);
  });
} finally {
  await portal?.close();
  service.close();
}
