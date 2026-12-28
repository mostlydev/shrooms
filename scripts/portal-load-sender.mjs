// Only the disposable sender runs this instrumentation.
import net from "node:net";
import os from "node:os";
import { now, loopDelay } from "./portal-load-clock.mjs";

const [dataDir, socketPath, room_id] = process.argv.slice(2);
if (!process.send || !dataDir || process.env.TALKING_STICK_DATA_DIR !== dataDir || !room_id || !socketPath)
  throw Error("Start via portal-load.mjs");

const { TalkingStickService } = await import("../src/service.ts");
const { createSystemNativeWakeTransport } = await import("../src/index.ts");
const service = new TalkingStickService({
  dataDir, hostId: os.hostname(), processLivenessChecker: () => "alive",
  nativeWakeTransport: createSystemNativeWakeTransport({ timeout_ms: 5000 }),
});
const delay = loopDelay();
const connect = net.createConnection;
let trace;
// Timestamp the actual transport's write call, without logging the envelope.
net.createConnection = function (target, ...args) {
  const socket = connect.call(this, target, ...args);
  if (target === socketPath && trace) {
    const sample = trace;
    sample.connectAt = now();
    const write = socket.write;
    socket.write = function (...args) {
      sample.writes++;
      sample.writeAt = now();
      return write.apply(this, args);
    };
    socket.once("data", () => { sample.answerAt = now(); });
  }
  return socket;
};

process.once("disconnect", () => service.close());
process.on("message", async ({ n, body, due }) => {
  const scheduled = now();
  // Run the cadence here. A blocked daemon must not postpone the send.
  if (due > scheduled) await new Promise(resolve => setTimeout(resolve, Math.ceil(due - scheduled)));
  const request = { room_id, agent_id: "agy:visitor", to: ["codex:worker-69"], body, request_key: body };
  trace = { n, scheduled, writes: 0, start: now() };
  const asked = await service.askRoom(request);
  trace.returnAt = now();
  const retry = await service.askRoom(request);
  if (!retry.deduplicated || retry.request_id !== asked.request_id) throw Error("request replay changed ID");
  if (trace.writes !== 1 || !trace.answerAt) throw Error("expected one socket write and answer");
  process.send({ ...trace, request_id: asked.request_id, senderLag: delay(), sentAt: now() });
  trace = undefined;
});
process.send({ ready: true });
