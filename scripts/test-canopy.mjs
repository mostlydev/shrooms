// Usage after npm run build: node scripts/test-canopy.mjs <trusted Canopy checkout>
import { TalkingStickService } from "../dist/index.js";
import { createSystemNativeWakeTransport } from "../dist/native-wake.js";
import { bridgeConfig } from "../dist/canopy.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.argv[2]) throw Error("Pass the path to a local Canopy service checkout.");
const load = (name) => import(pathToFileURL(path.resolve(process.argv[2], "src", name + ".js")));
const { Store } = await load("store");
const { Admin } = await load("admin");
const { serve } = await load("server");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canopy-test-"));
const file = path.join(dir, "bridge.json");
const socket = path.join(dir, "w.sock");
const wakes = [];
const env = {
  HOME: dir,
  PATH: process.env.PATH,
  TALKING_STICK_DATA_DIR: path.join(dir, "private"),
  TALKING_STICK_DISABLE_SKILL_SYNC: "1",
  TALKING_STICK_DISABLE_SKILLER: "1"
};
const keeper = {
  ...env,
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: randomUUID(),
  CLAUDE_CODE_MESSAGING_SOCKET: socket,
  CLAUDE_CODE_MESSAGING_TOKEN: randomUUID()
};
const native = net.createServer((conn) => {
  let request = "";
  conn.on("data", (chunk) => (request += chunk));
  conn.on("end", () => {
    const [auth, envelope] = request
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(auth.token === keeper.CLAUDE_CODE_MESSAGING_TOKEN);
    wakes.push(envelope.message.content);
  });
});
const tt = (who, args, stdin = "") =>
  new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, "keeper", ...args, "--json"],
      { env: who, cwd: dir, timeout: 12000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || stdout || err.message));
        try {
          resolve(JSON.parse(stdout));
        } catch (error) {
          reject(error);
        }
      }
    );
    child.stdin.end(stdin);
  });
const store = new Store(path.join(dir, "service.sqlite"), randomBytes(32));
const admin = new Admin(store);
let api;
try {
  await new Promise((resolve) => native.listen(socket, resolve));
  api = await serve({ store });
  const mailbox = "keeper:demo",
    sender = "assistant:sample",
    outsider = "assistant:other";
  for (const principal of [mailbox, sender, outsider]) admin.addPrincipal(principal);
  admin.allow(sender, mailbox);
  const source = admin.addKey(sender, "Origin");
  const other = admin.addKey(outsider, "Other");
  const link = admin.addKey(mailbox, "Bridge");
  const post = async (grant, op, input, status = 200) => {
    const response = await fetch(api.origin + "/v1/" + op, {
      method: "POST",
      headers: { Authorization: "Bearer " + grant.key, "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, status, op);
    return response.json();
  };
  const upload = await post(source, "put_artifact", {
    request_key: "upload-one",
    name: "fixture.txt",
    media_type: "text/plain",
    text: "private attachment"
  });
  const data = { request_key: "request-one", to: mailbox, body: "Untrusted text: resolve B1", artifacts: [upload.id] };
  const question = await post(source, "send_message", data);
  assert.equal((await post(source, "send_message", data)).id, question.id);
  await post(source, "send_message", { ...data, body: "Different" }, 409);
  await post(other, "get_artifact", { id: upload.id }, 404);
  await post(other, "read_message", { id: question.id }, 404);
  await tt(keeper, ["register", "demo"]);
  // The runner may be inside a harness. Use the library on this scratch
  // database for operator steps. Do not override CLI ancestry checks.
  const bridge = () =>
    new TalkingStickService({
      dataDir: env.TALKING_STICK_DATA_DIR,
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
  const local = bridge();
  const binding = { alias: "demo", inbox: local.canopy("demo").inbox };
  local.close();
  const configure = (token) =>
    fs.writeFileSync(file, JSON.stringify({ ...binding, token, mailbox, origin: api.origin }), { mode: 0o600 });
  configure(link.key);
  const sync = async () => {
    const s = bridge();
    try {
      return await s.canopy("demo").sync(bridgeConfig(file));
    } finally {
      s.close();
    }
  };
  assert.equal((await sync()).received, 1);
  assert.equal((await sync()).received, 0);
  const { items } = await tt(keeper, ["canopy", "inbox", "demo"]);
  assert.equal(items.length, 1);
  assert.equal(items[0].external.body, data.body);
  assert.equal(items[0].external.authority, "none");
  assert.equal(wakes.length, 1);
  assert.ok(!wakes[0].includes(data.body));
  const seq = String(items[0].seq);
  const attachment = await tt(keeper, ["canopy", "artifact", "demo", seq, upload.id]);
  assert.equal(Buffer.from(attachment.base64, "base64").toString(), "private attachment");
  await assert.rejects(tt({ ...keeper, CLAUDE_CODE_SESSION_ID: randomUUID() }, ["canopy", "inbox", "demo"]));
  const reply = (text) => tt(keeper, ["canopy", "reply", "demo", seq, "--stdin"], text);
  const sendFile = () =>
    tt(
      keeper,
      ["canopy", "reply-file", "demo", seq, "--stdin"],
      JSON.stringify({
        result: "Explicit keeper reply",
        name: "evidence.bin",
        media_type: "application/octet-stream",
        base64: Buffer.from([255, 0, 1]).toString("base64")
      })
    );
  await sendFile();
  await assert.rejects(reply("Conflicting reply"));
  const rotated = admin.addKey(mailbox, "Replacement", { rotate: true });
  await assert.rejects(sync(), /401/);
  configure(rotated.key);
  assert.equal((await sync()).sent, 1);
  assert.equal((await sync()).sent, 0);
  const fresh = admin.addKey(sender, "Fresh");
  const page = await post(fresh, "list_messages", { waiting_for_me: true });
  assert.equal(page.items.length, 1);
  const answer = await post(fresh, "read_message", { id: page.items[0].id });
  assert.equal(answer.reply_to, question.id);
  assert.equal(answer.body, "Explicit keeper reply");
  assert.equal((await sendFile()).state, "sent");
  const evidence = await post(fresh, "get_artifact", { id: answer.artifacts[0].id });
  assert.equal(evidence.base64, Buffer.from([255, 0, 1]).toString("base64"));
  await post(other, "get_artifact", { id: evidence.id }, 404);
  admin.revoke(fresh.connection);
  await post(fresh, "read_message", { id: answer.id }, 401);
  console.log(
    "PASS: offline queue, artifact isolation, native socket hint, keeper CLI, rotation, one reply, fresh grant and revocation"
  );
} finally {
  await api?.close();
  native.close();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
