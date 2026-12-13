// A deterministic stand-in for `grok agent --no-leader stdio`. It records
// argv, environment markers and every stdin line, and speaks the proven
// JSON-RPC subset: initialize, session/new, session/list, and notifications.
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");
const mode = process.env.FIXTURE_MODE ?? "";
const trace = (value) => { if (process.env.FIXTURE_TRACE) fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(value) + "\n"); };
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const home = process.env.GROK_HOME ?? "";
trace({
  argv: process.argv.slice(2),
  env: {
    TT_ROOM: process.env.TT_ROOM ?? null,
    GROK_AGENT: process.env.GROK_AGENT ?? null,
    GROK_SESSION_ID: process.env.GROK_SESSION_ID ?? null,
    TALKING_STICK_DATA_DIR: process.env.TALKING_STICK_DATA_DIR ?? null,
    TT_SERVER_ENDPOINT: process.env.TT_SERVER_ENDPOINT ?? null,
    TT_SERVER_TOKEN: process.env.TT_SERVER_TOKEN ?? null,
    GROK_HOME: home || null,
    HOME: process.env.HOME ?? null,
    XAI_API_KEY: process.env.XAI_API_KEY ? "set" : null,
  },
  homeFiles: home && fs.existsSync(home) ? fs.readdirSync(home) : [],
  configCopied: home ? fs.existsSync(path.join(home, "config.toml")) : false,
});
const respond = (id, result) => out({ jsonrpc: "2.0", id, result });
const modelPersistFile = process.env.FIXTURE_MODEL_PERSIST;
const fixtureModels = process.env.FIXTURE_MODELS ? JSON.parse(process.env.FIXTURE_MODELS) : null;
const fixtureDefaultModel = process.env.FIXTURE_DEFAULT_MODEL ?? null;
let currentModel = (modelPersistFile && fs.existsSync(modelPersistFile))
  ? fs.readFileSync(modelPersistFile, "utf8").trim()
  : (fixtureDefaultModel ?? fixtureModels?.[0]?.modelId ?? null);
const saveModel = () => { if (modelPersistFile && currentModel) fs.writeFileSync(modelPersistFile, currentModel); };
let pending;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  trace(message);
  if (!message.method) {
    if (message.id === 901 && message.result?.outcome?.outcome === "cancelled") {
      respond(pending, { stopReason: "end_turn" });
      pending = undefined;
    }
    return;
  }
  if (mode === "malformed" && message.method === "initialize") {
    process.stdout.write("not-json\n");
    return;
  }
  if (mode === "hang-init" && message.method === "initialize") return;
  if (mode === "auth" && message.method === "initialize") {
    out({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "not logged in" } });
    return;
  }
  if (message.method === "initialize") {
    out({ jsonrpc: "2.0", method: "session/update", params: { phase: "init" } });
    const initMeta = fixtureModels && process.env.FIXTURE_OMIT_INIT_DEFAULT !== "1"
      ? { _meta: { modelState: { currentModelId: fixtureDefaultModel ?? fixtureModels[0]?.modelId, availableModels: fixtureModels } } }
      : {};
    respond(message.id, { protocolVersion: 1, ...initMeta });
    return;
  }
  if (message.method === "session/new") {
    out({ jsonrpc: "2.0", method: "session/update", params: { phase: "new" } });
    if (mode === "no-session") { respond(message.id, {}); return; }
    const newModels = fixtureModels && process.env.FIXTURE_OMIT_NEW_MODELS !== "1"
      ? {
          models: {
            ...(process.env.FIXTURE_OMIT_CURRENT_MODEL === "1" ? {} : { currentModelId: fixtureDefaultModel ?? fixtureModels[0]?.modelId }),
            availableModels: fixtureModels
          }
        }
      : {};
    currentModel = fixtureDefaultModel ?? fixtureModels?.[0]?.modelId ?? null;
    saveModel();
    respond(message.id, { sessionId: process.env.FIXTURE_SESSION_ID ?? "grok-session-1", ...newModels });
    if (mode === "server-request") {
      out({ jsonrpc: "2.0", id: 900, method: "fs/readTextFile", params: { path: "secret" } });
    }
    return;
  }
  if (message.method === "session/resume") {
    const expectedSid = process.env.FIXTURE_SESSION_ID ?? "grok-session-1";
    if (message.params.sessionId === expectedSid) {
      const resumeModels = fixtureModels
        ? { models: { currentModelId: currentModel, availableModels: fixtureModels } }
        : {};
      respond(message.id, resumeModels);
    } else out({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unknown session" } });
    return;
  }
  if (message.method === "session/set_model") {
    const target = message.params?.modelId;
    const finishSet = () => {
      if (process.env.FIXTURE_SET_MODEL_HANG === "1") return;
      if (process.env.FIXTURE_SET_MODEL_EMPTY_ACK === "1") {
        respond(message.id, {});
        return;
      }
      if (process.env.FIXTURE_SET_MODEL_REJECT === "1" || (fixtureModels && !fixtureModels.some((m) => m.modelId === target))) {
        out({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Invalid params", data: "unknown model id" } });
        return;
      }
      currentModel = target;
      saveModel();
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [{ id: "model", category: "model", type: "select", currentValue: target }]
          }
        }
      });
      respond(message.id, { _meta: { model: { Ok: target } } });
    };
    const gate = process.env.FIXTURE_SET_MODEL_GATE;
    if (gate && !fs.existsSync(gate)) {
      const poll = setInterval(() => {
        if (fs.existsSync(gate)) {
          clearInterval(poll);
          finishSet();
        }
      }, 15);
      return;
    }
    finishSet();
    return;
  }
  if (message.method === "session/prompt") {
    pending = message.id;
    const sessionId = message.params.sessionId;
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
      update: { sessionUpdate: "agent_message_chunk" } } });
    if (message.params.prompt[0].text === "activity") {
      const update = (value, room = sessionId) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: room, update: value } });
      update({ sessionUpdate: "agent_thought_chunk", content: "private-foreign" }, "foreign");
      update({ sessionUpdate: "tool_call", toolCallId: "tool-1", status: "pending", title: "private-tool" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress", content: ["private-output"] });
      update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed", rawOutput: "private-result" });
    }
    if (mode === "permission") {
      out({ jsonrpc: "2.0", id: 901, method: "session/request_permission", params: { sessionId, toolCall: { title: "Run rm -rf build" } } });
    } else if (mode === "oversized-permission") {
      out({ jsonrpc: "2.0", id: 901, method: "session/request_permission",
        params: { sessionId, toolCall: { title: "Huge", input: "x".repeat(140 * 1024) } } });
    } else if (message.params.prompt[0].text !== "wait") {
      respond(message.id, { stopReason: "end_turn" });
      pending = undefined;
    }
    return;
  }
  if (message.method === "session/cancel") {
    if (mode === "ignore-cancel") return;
    respond(pending, { stopReason: "cancelled" });
    pending = undefined;
    return;
  }
  if (message.method === "session/list") {
    const expectedSid = process.env.FIXTURE_SESSION_ID ?? "grok-session-1";
    respond(message.id, mode === "missing-session" ? { sessions: [] } : mode === "wrong-session" ? { sessions: [{ sessionId: "some-other-session" }] } : { sessions: [{ sessionId: expectedSid }] });
  }
}).on("close", () => process.exit(0));
