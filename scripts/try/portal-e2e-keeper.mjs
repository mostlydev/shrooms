// Local Claude inbox stand-in. No Claude binary or account is used.
// The registered identity belongs to this process, not to an existing session.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = fs.realpathSync(process.env.TRY_WORK);
if (!/^\/(private\/)?tmp\//.test(root) ||
    process.env.TALKING_STICK_DATA_DIR !== path.join(root, "data") ||
    fs.realpathSync(process.env.HOME) !== path.join(root, "home")) {
  throw new Error("The portal rehearsal keeper requires scratch state.");
}
const dist = path.join(process.env.TRY_CLONE, "dist");
const fromDist = file => import(pathToFileURL(path.join(dist, file)).href);
const { TalkingStickService } = await fromDist("index.js");
const { deriveHarnessCliIdentity } = await fromDist("identity.js");
// A scenario may name the keeper and leave its rooms for the operator to assign.
const alias = process.env.PORTAL_E2E_KEEPER_ALIAS || "fixture-keeper";
if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias)) throw new Error("Invalid scratch keeper alias.");
const named = alias === "fixture-keeper" ? "keeper" : `keeper-${alias}`;
const env = { ...process.env, CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: alias === "fixture-keeper" ? "fixture-portal-keeper" : `fixture-portal-${alias}` };
const identity = deriveHarnessCliIdentity({ env, parentPid: process.pid });
if (identity?.process_metadata.harness_pid !== process.pid || !identity.process_metadata.harness_process_started_at) {
  throw new Error("Could not verify the scratch keeper process.");
}
const meta = identity.process_metadata;
const sockPath = path.join(root, `${named}.sock`);
const secret = randomBytes(18).toString("hex");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
const run = (args, input) => execFileSync(process.execPath, [path.join(dist, "cli.js"), ...args, "--json"], {
  env, input, timeout: 7_000, stdio: ["pipe", "ignore", "pipe"]
});
const listener = net.createServer(socket => {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", chunk => {
    buffer += chunk;
    if (buffer.length > 40_000) socket.destroy();
  });
  socket.on("end", () => {
    try {
      const [auth, user] = buffer.trim().split("\n").map(line => JSON.parse(line));
      if (auth?.type !== "auth" || auth.token !== secret || user?.type !== "user") return;
      const text = user.message?.content;
      if (typeof text !== "string") return;
      const requestId = /^  Operator via portal · reply: tt msg reply (kp-[a-f0-9-]+) --stdin$/m.exec(text)?.[1];
      if (requestId) run(["msg", "reply", requestId, "--stdin"], "keeper echo: fixture keeper hello");
      const ack = /^\[talking-stick\].* · ack: tt ack ([a-z0-9]+)$/m.exec(text)?.[1];
      if (ack) run(["ack", ack]);
    } catch (error) {
      console.error("Scratch keeper could not handle the fixture message:", String(error.stderr || error.message).slice(0, 1000));
    }
  });
});
await new Promise((resolve, reject) => {
  listener.once("error", reject);
  listener.listen(sockPath, resolve);
});
service.registerKeeper({ alias, agent_id: identity.agent_id, endpoint: {
  transport: "claude_inbox", address: sockPath, secret, host_id: meta.harness_host_id,
  harness_session_id: meta.harness_session_id, pid: meta.harness_pid, process_started_at: meta.harness_process_started_at
} });
for (const dir of process.env.PORTAL_E2E_KEEPER_UNASSIGNED === "1" ? [] : ["room", "peer"]) {
  const { room } = service.peekRoomForPath({ context_path: path.join(root, dir) });
  if (!room) throw new Error("Scratch room missing.");
  service.setRoomKeeper({ room_id: room.room_id, alias, agent_id: "human:fixture-operator" });
}
fs.writeFileSync(path.join(root, `${named}.ready`), "ready\n", { mode: 0o600, flag: "wx" });
const close = () => {
  listener.close();
  service.close();
};
process.once("SIGTERM", close);
process.once("SIGINT", close);
