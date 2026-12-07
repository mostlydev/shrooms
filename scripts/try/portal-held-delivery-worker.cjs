// Fake ACP worker for the portal-held-delivery scratch rehearsal.
// Leaves its first room delivery unacknowledged (ignoring the server's own
// one-shot reminder), then acknowledges when explicitly steered with
// `Run: tt ack <token>` and records the released second message.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const root = fs.realpathSync(process.env.HELD_TRY_ROOT);
const cwd = fs.realpathSync(process.cwd());
if (!/^\/(private\/)?tmp\//.test(root) ||
    cwd !== path.join(root, "room") ||
    process.env.TALKING_STICK_DATA_DIR !== path.join(root, "data") ||
    fs.realpathSync(process.env.HOME) !== path.join(root, "home")) {
  throw new Error("portal-held-delivery-worker requires isolated scratch paths.");
}

const sessionId = "held-delivery-fixture-session";
const logFile = path.join(root, "worker-prompts.jsonl");
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const cli = (...args) => execFileSync(process.execPath, [process.env.HELD_TRY_CLI, ...args, "--json"], {
  cwd,
  env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: sessionId },
  timeout: 7_000,
  stdio: ["ignore", "pipe", "pipe"]
});

let acked = false;

readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  const reply = result => send({ id: message.id, result });
  switch (message.method) {
    case "initialize":
      reply({ protocolVersion: 1 });
      break;
    case "session/new":
    case "session/resume":
      reply({ sessionId });
      break;
    case "session/list":
      reply({ sessions: [{ sessionId }] });
      break;
    case "session/prompt": {
      const text = String(message.params?.prompt?.[0]?.text ?? "");
      fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), text }) + "\n");
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk" } } });
      if (text.includes("Run these as separate commands: `tt join --json`")) {
        cli("join");
        cli("standby");
      } else if (/^\[talking-stick\] Steer from [^\r\n]+\r?\n  (Run: tt ack ([a-z0-9_-]+))\r?\n\[\/talking-stick\]$/i.test(text.trim())) {
        const match = /^\[talking-stick\] Steer from [^\r\n]+\r?\n  (Run: tt ack ([a-z0-9_-]+))\r?\n\[\/talking-stick\]$/i.exec(text.trim());
        cli("ack", match[2]);
        acked = true;
        fs.writeFileSync(path.join(root, "steered.txt"), match[1] + "\n", { mode: 0o600 });
      } else if (acked) {
        const ack = /^\[talking-stick\] room .+ · ack: tt ack ([a-z0-9]+)\r?$/m.exec(text)?.[1];
        if (ack) cli("ack", ack);
        if (text.includes("held-follow-up-message")) {
          fs.writeFileSync(path.join(root, "released.txt"), "released\n", { mode: 0o600 });
        }
      }
      reply({ stopReason: "end_turn" });
      break;
    }
    case "session/cancel":
      reply({ stopReason: "cancelled" });
      break;
  }
});
