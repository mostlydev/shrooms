// Opt-in behavior for the same fake ACP harness that the adapter tests use.
// It never executes a command from a prompt. It only recognizes the fixture
// messages and the ids in native room envelopes.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

const root = fs.realpathSync(process.env.PORTAL_E2E_ROOT);
const cwd = fs.realpathSync(process.cwd());
if (!/^\/(private\/)?tmp\//.test(root) ||
    ![path.join(root, "room"), path.join(root, "peer")].includes(cwd) ||
    process.env.TALKING_STICK_DATA_DIR !== path.join(root, "data") ||
    fs.realpathSync(process.env.HOME) !== path.join(root, "home")) {
  throw new Error("The portal rehearsal worker requires scratch state.");
}
const name = process.env.PORTAL_E2E_WORKER;
if (name !== "alpha" && name !== "beta") throw new Error("Unknown portal rehearsal worker.");
const sessionFile = path.join(root, `${name}.session`);
exports.previousSession = () => fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, "utf8").trim() : null;
exports.startSession = () => {
  const session = `fixture-${name}-${randomUUID()}`;
  fs.writeFileSync(sessionFile, session + "\n", { mode: 0o600 });
  return session;
};

exports.handlePrompt = (text, session, update) => {
  const cli = (...args) => execFileSync(process.execPath, [process.env.PORTAL_E2E_CLI, ...args, "--json"], {
    cwd, env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: session }, timeout: 7_000,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (text.includes("Run these as separate commands: `tt join --json`")) {
    cli("join");
    cli("standby");
    return true;
  }
  const ack = /^\[talking-stick\] room .+ · ack: tt ack ([a-z0-9]+)\r?$/m.exec(text)?.[1];
  if (ack) cli("ack", ack);
  // Proof for the close rehearsal that the notice reached this worker's prompt before it was stopped.
  const closing = /^  (The operator is (?:closing|deleting) this room\..*)$/m.exec(text)?.[1];
  if (closing) fs.writeFileSync(path.join(root, `${name}.heard-closing`), closing + "\n", { mode: 0o600 });
  if (/^#\d+ down_requested /m.test(text)) {
    const attempt = /^  Room shutdown requested\..*? --attempt ([a-zA-Z0-9_-]+) with /m.exec(text)?.[1];
    if (attempt) cli("park", "--attempt", attempt, "--git-state", "clean", "--unpushed", "none");
    return true;
  }
  if (name === "alpha" && /^  fixture lock\r?$/m.test(text)) {
    update({ sessionUpdate: "tool_call", toolCallId: "fixture-lock", title: "fixture deliberately hangs", status: "in_progress" });
    return false;
  }
  // The exercise uses fixed prompt bodies. Echo those only, never echo the
  // wake envelope, system notices or any unrecognized input.
  for (const body of ["fixture room hello", "fixture member hello", "fixture waiting"]) {
    if (text.split(/\r?\n/).includes(`  ${body}`)) cli("msg", "send", "room", `${name} echo: ${body}`);
  }
  return true;
};
