// A stand-in for `opencode serve --stdio`: one announced loopback URL, Basic
// auth with OPENCODE_SERVER_PASSWORD, the session, prompt, interrupt, model
// and permission routes, and a server-sent event stream. It exits on stdin EOF.
//
// Prompt text steers it: "ask" raises a permission request, "child-ask" raises
// one from a subagent conversation, "foreign-ask" one from an unrelated
// conversation, "hang" keeps the turn running, "hang-post" never answers the
// prompt, "cancel" cancels the admitted item, "nodeliver" never delivers it,
// and "stray" first emits work in the conversation that no prompt started.
// FAKE_OPENCODE_EARLY sends a prompt's events before its response.
import fs from "node:fs";
import http from "node:http";

const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
const log = process.env.FAKE_OPENCODE_LOG;
const persistFile = process.env.FAKE_OPENCODE_PERSIST_FILE;
const sessions = new Map();
if (persistFile && fs.existsSync(persistFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(persistFile, "utf8"));
    for (const [k, v] of Object.entries(saved)) sessions.set(k, v);
  } catch {}
}
const saveSessions = () => {
  if (!persistFile) return;
  fs.writeFileSync(persistFile, JSON.stringify(Object.fromEntries(sessions.entries())));
};
for (const id of (process.env.FAKE_OPENCODE_EXISTING ?? "").split(",").filter(Boolean)) {
  const model = process.env.FAKE_OPENCODE_EXISTING_MODEL ? JSON.parse(process.env.FAKE_OPENCODE_EXISTING_MODEL) : undefined;
  sessions.set(id, { id, location: { directory: process.env.FAKE_OPENCODE_EXISTING_DIR ?? process.cwd() }, ...(model ? { model } : {}) });
}
const clients = new Set();
let inbox = 0;
let running = null;
let catalogReads = 0;
let guardReads = 0;
const defaultAnthropicModel = {
  providerID: "anthropic", id: "claude-sonnet",
  package: "@opencode/ai/providers/anthropic", settings: { baseURL: "https://api.anthropic.com/v1" }
};
const PROVIDER_META = {
  anthropic: { package: "@opencode/ai/providers/anthropic", baseURL: "https://api.anthropic.com/v1" },
  openai: { package: "@opencode/ai/providers/openai/responses", baseURL: "https://api.openai.com/v1" },
  openrouter: { package: "@opencode/ai/providers/openrouter", baseURL: "https://openrouter.ai/api/v1" }
};
function allowedPolicyProviders() {
  if (!process.env.OPENCODE_CONFIG || !fs.existsSync(process.env.OPENCODE_CONFIG)) return null;
  try {
    const policy = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8"));
    const allows = (policy.policies || [])
      .filter((r) => r.action === "provider.use" && r.effect === "allow" && r.resource && r.resource !== "*")
      .map((r) => r.resource);
    return allows.length ? allows : null;
  } catch {
    return null;
  }
}
function configuredModels() {
  const raw = process.env.FAKE_OPENCODE_MODELS;
  let rows = raw ? JSON.parse(raw) : [defaultAnthropicModel];
  const allowed = allowedPolicyProviders();
  if (allowed && raw) {
    rows = rows.filter((m) => allowed.includes(m.providerID));
  }
  if (process.env.FAKE_OPENCODE_FORBIDDEN_AFTER && fs.existsSync(process.env.FAKE_OPENCODE_FORBIDDEN_AFTER)) {
    rows = [...rows, {
      providerID: "openrouter", id: "cheap",
      package: PROVIDER_META.openrouter.package, settings: { baseURL: PROVIDER_META.openrouter.baseURL }
    }];
  }
  return rows;
}
function configuredDefaultModel(models) {
  if (process.env.FAKE_OPENCODE_DEFAULT_MODEL_FILE && fs.existsSync(process.env.FAKE_OPENCODE_DEFAULT_MODEL_FILE)) {
    const raw = fs.readFileSync(process.env.FAKE_OPENCODE_DEFAULT_MODEL_FILE, "utf8").trim();
    return raw === "null" ? null : JSON.parse(raw);
  }
  if (process.env.FAKE_OPENCODE_DEFAULT_MODEL === "null") return null;
  if (process.env.FAKE_OPENCODE_DEFAULT_MODEL) return JSON.parse(process.env.FAKE_OPENCODE_DEFAULT_MODEL);
  return models[0] ?? defaultAnthropicModel;
}
const record = (entry) => { if (log) fs.appendFileSync(log, JSON.stringify(entry) + "\n"); };
record({ argv: process.argv.slice(2) });
if (process.env.FAKE_OPENCODE_STOCK) {
  const file = process.env.OPENCODE_CONFIG;
  record({ policyFile: file, policy: JSON.parse(fs.readFileSync(file, "utf8")), mode: fs.statSync(file).mode & 0o777 });
}

const emit = (type, data) => {
  const frame = `data: ${JSON.stringify(process.env.FAKE_OPENCODE_WRAP ? { event: { type, data } } : { type, data })}\n\n`;
  for (const response of clients) response.write(frame);
};
const later = (fn, ms = 10) => setTimeout(fn, ms);
const json = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(body === undefined ? "" : JSON.stringify(body));
};

const server = http.createServer((request, response) => {
  const authorized = request.headers.authorization === "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const url = new URL(request.url, "http://127.0.0.1");
    record({ method: request.method, path: url.pathname, authorized, body: body ? JSON.parse(body) : null });
    if (!authorized) return json(response, 401, { error: "unauthorized" });
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "GET" && url.pathname === "/api/event") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": connected\n\n");
      clients.add(response);
      response.on("close", () => clients.delete(response));
      return;
    }
    if (process.env.FAKE_OPENCODE_STOCK && request.method === "GET") {
      const location = { directory: url.searchParams.get("location[directory]") };
      const models = configuredModels();
      const providers = [...new Set(models.map((m) => m.providerID))];
      if (url.pathname === "/api/integration") {
        const data = catalogReads++ === 0 ? [] : providers.map((id) => ({ id, connections: [{ type: "credential", method: "oauth" }] }));
        return json(response, 200, { location, data });
      }
      if (url.pathname === "/api/provider") return json(response, 200, {
        location, data: providers.map((id) => ({
          id,
          integrationID: id,
          activation: "auto",
          package: PROVIDER_META[id]?.package ?? `@opencode/ai/providers/${id}`,
          settings: { baseURL: PROVIDER_META[id]?.baseURL ?? `https://api.${id}.example/v1` }
        }))
      });
      if (url.pathname === "/api/model/default") return json(response, 200, { location, data: configuredDefaultModel(models) });
      if (url.pathname === "/api/model") return json(response, 200, { location, data: models });
      if (url.pathname === "/api/plugin") {
        if (process.env.FAKE_OPENCODE_HANG_GATE_AFTER && fs.existsSync(process.env.FAKE_OPENCODE_HANG_GATE_AFTER)) return;
        const policy = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8"));
        const laterRead = guardReads++ > 0;
        const guardDrops = Boolean(
          (laterRead && process.env.FAKE_OPENCODE_GUARD_DROPS) ||
          (process.env.FAKE_OPENCODE_GUARD_DROPS_AFTER && fs.existsSync(process.env.FAKE_OPENCODE_GUARD_DROPS_AFTER))
        );
        const data = [{
          id: "shrooms.worker-request-guard", source: { type: "local", path: policy.plugins[0] },
          state: { status: guardDrops ? "inactive" : "active" }
        }, { id: "opencode.provider.openai", source: { type: "builtin" }, state: { status: "active" } }];
        if (laterRead && process.env.FAKE_OPENCODE_PLUGIN_ADDED) {
          data.push({ id: "other-auth", source: { type: "package" }, state: { status: process.env.FAKE_OPENCODE_PLUGIN_ADDED } });
        }
        return json(response, 200, { location, data });
      }
      if (url.pathname === "/api/config") {
        const foreignAction = process.env.FAKE_OPENCODE_FOREIGN_RULE;
        return json(response, 200, foreignAction ? [{ type: "document",
          info: { policies: [{ action: foreignAction, resource: "*", effect: "allow" }] }
        }] : []);
      }
    }
    if (request.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_fake${sessions.size + 1}`;
      const { location, model: reqModel } = JSON.parse(body || "{}");
      sessions.set(id, { id, location, ...(reqModel && !process.env.FAKE_OPENCODE_IGNORE_MODEL ? { model: { ...reqModel, variant: reqModel.variant ?? "default" } } : {}) });
      saveSessions();
      return json(response, 200, { data: { id } });
    }
    const [, , sessionID, action, requestID, reply] = parts;
    if (parts[0] !== "api" || parts[1] !== "session" || !sessions.has(sessionID)) return json(response, 404, { error: "not found" });
    if (request.method === "GET" && !action) {
      if (process.env.FAKE_OPENCODE_REDIRECT) {
        response.writeHead(307, { Location: "http://127.0.0.1:1/elsewhere" });
        return response.end();
      }
      const sess = sessions.get(sessionID);
      const data = (process.env.FAKE_OPENCODE_WRONG_FOLDER_AFTER && fs.existsSync(process.env.FAKE_OPENCODE_WRONG_FOLDER_AFTER))
        ? { ...sess, location: { directory: "/other/folder" } }
        : sess;
      const slow = process.env.FAKE_OPENCODE_SLOW_CHILD && sess?.parentID;
      if (slow) return later(() => json(response, 200, { data }), 200);
      return json(response, 200, { data });
    }
    if (request.method === "POST" && action === "model") {
      const parsed = JSON.parse(body || "{}");
      const finishModelPost = () => {
        if (process.env.FAKE_OPENCODE_HANG_MODEL && (!process.env.FAKE_OPENCODE_HANG_MODEL_AFTER || fs.existsSync(process.env.FAKE_OPENCODE_HANG_MODEL_AFTER))) {
          return; // Never answer to simulate uncertain timeout
        }
        if (parsed.model && typeof parsed.model === "object") {
          if (process.env.FAKE_OPENCODE_MISMATCH_MODEL) {
            sessions.get(sessionID).model = JSON.parse(process.env.FAKE_OPENCODE_MISMATCH_MODEL);
            saveSessions();
          } else if (!process.env.FAKE_OPENCODE_NOOP_MODEL) {
            sessions.get(sessionID).model = { ...parsed.model, variant: parsed.model.variant ?? "default" };
            saveSessions();
          }
          response.writeHead(204);
          return response.end();
        }
        sessions.get(sessionID).model = parsed;
        saveSessions();
        return json(response, 200, { data: sessions.get(sessionID) });
      };
      const gate = process.env.FAKE_OPENCODE_MODEL_GATE;
      if (gate && !fs.existsSync(gate)) {
        const poll = setInterval(() => {
          if (fs.existsSync(gate)) {
            clearInterval(poll);
            finishModelPost();
          }
        }, 15);
        return;
      }
      return finishModelPost();
    }
    if (request.method === "POST" && action === "prompt") {
      const { text } = JSON.parse(body);
      if (text.includes("hang-post")) return; // admitted, perhaps, but never answered
      const id = `inbox_${++inbox}`;
      const respond = () => json(response, 200, { data: { id, sessionID, type: "user", time: { created: 1 }, payload: { text }, delivery: "queue" } });
      if (text.includes("cancel")) { respond(); later(() => emit("session.inbox.cancelled", { sessionID, inboxID: id })); return; }
      if (text.includes("nodeliver")) { respond(); return; }
      const run = (early) => {
        emit("session.inbox.delivered", { sessionID, inboxID: id });
        emit("session.execution.started", { sessionID });
        running = sessionID;
        if (text === "late-tool-progress") {
          const item = { sessionID, id: "tool-1", assistantMessageID: "msg_1" };
          emit("session.tool.called", { ...item, input: { command: "echo 1" } });
          emit("session.tool.success", { ...item, content: ["1"] });
          emit("session.tool.progress", { ...item, metadata: { output: "late-output" } });
          emit("session.tool.progress", { sessionID, id: "tool-unknown", assistantMessageID: "msg_1", metadata: { output: "" } });
        }
        if (text === "activity") {
          const item = { sessionID, id: "tool-1", assistantMessageID: "msg_1" };
          emit("session.reasoning.delta", { sessionID: "ses_other", delta: "private-foreign" });
          emit("session.text.delta", { sessionID, assistantMessageID: "msg_1", delta: "private-text" });
          emit("session.tool.called", { ...item, input: { command: "private-tool" } });
          emit("session.tool.progress", { ...item, metadata: { output: "private-output" } });
          emit("session.tool.success", { ...item, content: ["private-result"] });
        }
        if (text === "activity-extra") {
          sessions.set("ses_foreign", { id: "ses_foreign" });
          emit("session.status", { sessionID: "ses_other", status: "busy" });
          emit("permission.asked", { id: "per_foreign_act", sessionID: "ses_foreign", action: "bash", resources: ["ls"], message: "Foreign" });
          emit("session.tool.input.started", { sessionID, id: "tool-2", name: "bash" });
          emit("session.tool.input.delta", { sessionID, id: "tool-2", delta: "echo hi" });
          emit("session.status", { sessionID, status: "running" });
          emit("session.tool.progress", { sessionID, metadata: { output: "missing-id" } });
          emit("permission.asked", { id: "per_huge_act", sessionID, action: "bash", resources: ["ls"], message: "x".repeat(140 * 1024) });
        }
        if (text.includes("child-ask")) {
          sessions.set("ses_grandchild", { id: "ses_grandchild", parentID: "ses_child" });
          sessions.set("ses_child", { id: "ses_child", parentID: sessionID });
          const asked = { id: "per_child", sessionID: "ses_grandchild", action: "bash", resources: ["ls"], message: "Subagent runs ls" };
          emit("permission.asked", asked);
          emit("permission.asked", asked); // the same request, repeated before any lookup finishes
          emit("permission.replied", { sessionID: "ses_other", requestID: "per_child", reply: "once" });
          if (text.includes("late")) { running = null; emit("session.execution.succeeded", { sessionID }); }
        } else if (text.includes("foreign-ask")) {
          sessions.set("ses_foreign", { id: "ses_foreign" });
          const asked = { id: "per_foreign", sessionID: "ses_foreign", action: "bash", resources: ["rm"], message: "Foreign" };
          emit("permission.asked", asked);
          later(() => emit("permission.asked", asked), 80); // repeated after it was refused
        } else if (text.includes("ask")) emit("permission.asked", { id: "per_1", sessionID, action: "bash", resources: ["ls"],
          message: text.includes("oversized-ask") ? "x".repeat(140 * 1024) : text.includes("invisible-ask") ? "Run\u202Els" : "Run ls" });
        else if (!text.includes("hang")) {
          const succeed = () => { running = null; emit("session.execution.succeeded", { sessionID }); };
          if (early) succeed(); else later(succeed);
        }
      };
      if (text.includes("stray")) {
        emit("session.execution.started", { sessionID });
        emit("permission.asked", { id: "per_stray", sessionID, action: "bash", resources: ["rm"], message: "Stray" });
        emit("session.execution.succeeded", { sessionID });
      }
      if (process.env.FAKE_OPENCODE_EARLY) { run(true); later(respond, 60); }
      else { respond(); later(() => run(false)); }
      return;
    }
    if (request.method === "POST" && action === "interrupt") {
      const interrupted = running === sessionID;
      json(response, 200, { interrupted });
      if (interrupted) later(() => { running = null; emit("session.execution.interrupted", { sessionID, reason: "user" }); });
      return;
    }
    if (request.method === "POST" && action === "permission" && reply === "reply") {
      response.writeHead(204);
      response.end();
      later(() => {
        emit("permission.replied", { sessionID, requestID, reply: JSON.parse(body).decision });
        if (["per_1", "per_child", "per_foreign"].includes(requestID) && running) {
          const root = running;
          running = null;
          emit("session.execution.succeeded", { sessionID: root });
        }
      });
      return;
    }
    json(response, 404, { error: "not found" });
  });
});

server.listen(0, "127.0.0.1", () => {
  const announced = process.env.FAKE_OPENCODE_URL ?? `http://127.0.0.1:${server.address().port}`;
  process.stdout.write(JSON.stringify({ url: announced }) + "\n");
});
process.stdin.resume();
process.stdin.on("end", () => { for (const client of clients) client.end(); server.close(); process.exit(0); });
