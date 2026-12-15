const readline = require("node:readline");
const fs = require("node:fs");
const trace = value => fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(value) + "\n");
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
// Only the scratch portal-e2e wrapper opts into orchestration and room messages.
const portalFixture = process.env.PORTAL_E2E_WORKER ? require("../../scripts/try/portal-e2e-worker.cjs") : null;
let sessionId = portalFixture?.previousSession() ?? process.env.FIXTURE_SESSION_ID ?? "fixture-conversation";
const fixtureModels = process.env.FIXTURE_MODELS ? JSON.parse(process.env.FIXTURE_MODELS) : null;
const fixtureConfigOptions = process.env.FIXTURE_CONFIG_OPTIONS ? JSON.parse(process.env.FIXTURE_CONFIG_OPTIONS) : null;
const fixtureDefaultModel = process.env.FIXTURE_DEFAULT_MODEL ?? fixtureModels?.[0]?.modelId ?? null;
let pending;
trace({ argv: process.argv.slice(2) });

readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  trace(message);
  const reply = result => send({ id: message.id, result });
  switch (message.method) {
    case "initialize":
      reply({ protocolVersion: 1 });
      break;
    case "session/new": {
      if (portalFixture) sessionId = portalFixture.startSession();
      const extra = fixtureModels
        ? {
            models: {
              ...(process.env.FIXTURE_OMIT_CURRENT_MODEL === "1" ? {} : { currentModelId: fixtureDefaultModel }),
              availableModels: fixtureModels
            },
            ...(fixtureConfigOptions ? { configOptions: fixtureConfigOptions } : {})
          }
        : {};
      reply({ sessionId, ...extra });
      if (process.env.FIXTURE_STALE_UPDATE === "1") {
        // Pre-write stale config_option_update emitted before any session/set_model request!
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [
                { id: "model", category: "model", currentValue: "gemini-4-carbon" },
                { id: "thought_level", category: "thought_level", currentValue: "medium" }
              ]
            }
          }
        });
      }
      break;
    }
    case "session/resume": {
      const matched = message.params.sessionId === sessionId;
      const extra = matched && fixtureModels
        ? {
            models: {
              currentModelId: process.env.FIXTURE_RESUME_MODEL ?? fixtureDefaultModel,
              availableModels: fixtureModels
            },
            ...(fixtureConfigOptions ? { configOptions: fixtureConfigOptions } : {})
          }
        : {};
      reply({ sessionId: matched ? sessionId : "wrong-conversation", ...extra });
      break;
    }
    case "session/set_model": {
      const target = message.params?.modelId;
      const finishAgySet = () => {
        if (process.env.FIXTURE_SET_MODEL_HANG === "1") return;
        if (process.env.FIXTURE_SET_MODEL_REJECT === "1" || (fixtureModels && !fixtureModels.some((m) => m.modelId === target))) {
          send({ id: message.id, error: { code: -32602, message: `Unknown model ID: ${target}` } });
          return;
        }
        if (process.env.FIXTURE_SET_MODEL_FOREIGN_UPDATE === "1") {
          send({
            method: "session/update",
            params: {
              sessionId: "foreign-session",
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [
                  { id: "model", category: "model", currentValue: "gemini-4-carbon" },
                  { id: "thought_level", category: "thought_level", currentValue: "medium" }
                ]
              }
            }
          });
        }
        if (process.env.FIXTURE_SET_MODEL_NO_UPDATE !== "1") {
          const batch = process.env.FIXTURE_SET_MODEL_UPDATES
            ? JSON.parse(process.env.FIXTURE_SET_MODEL_UPDATES)
            : null;
          if (Array.isArray(batch)) {
            for (const entry of batch) {
              send({
                method: "session/update",
                params: {
                  sessionId: entry.sessionId ?? message.params.sessionId,
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: [
                      { id: "model", category: "model", currentValue: entry.model },
                      { id: "thought_level", category: "thought_level", currentValue: entry.thought_level }
                    ]
                  }
                }
              });
            }
          } else {
            const override = process.env.FIXTURE_SET_MODEL_UPDATE_OVERRIDE
              ? JSON.parse(process.env.FIXTURE_SET_MODEL_UPDATE_OVERRIDE)
              : null;
            let base = target;
            let thought = "high";
            for (const lvl of ["xhigh", "high", "medium", "low"]) {
              if (typeof target === "string" && target.endsWith(`-${lvl}`)) {
                base = target.slice(0, -(lvl.length + 1));
                thought = lvl;
                break;
              }
            }
            send({
              method: "session/update",
              params: {
                sessionId: message.params.sessionId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [
                    { id: "model", category: "model", currentValue: override?.model ?? base },
                    { id: "thought_level", category: "thought_level", currentValue: override?.thought_level ?? thought }
                  ]
                }
              }
            });
          }
        }
        reply({});
      };
      const gate = process.env.FIXTURE_SET_MODEL_GATE;
      if (gate && !fs.existsSync(gate)) {
        const poll = setInterval(() => {
          if (fs.existsSync(gate)) {
            clearInterval(poll);
            finishAgySet();
          }
        }, 15);
        break;
      }
      finishAgySet();
      break;
    }
    case "session/list":
      reply({ sessions: [{ sessionId }] });
      break;
    case "session/prompt": {
      pending = message.id;
      if (process.env.FIXTURE_CATALOG_UPDATE) {
        send({ method: "session/update", params: { sessionId,
          update: { sessionUpdate: "config_option_update", ...JSON.parse(process.env.FIXTURE_CATALOG_UPDATE) } } });
        reply({ stopReason: "end_turn" });
        pending = undefined;
        break;
      }
      if (process.env.FIXTURE_STEER_GATE && message.params.prompt[0].text.includes("fixture delay acceptance")) {
        const gate = setInterval(() => {
          if (!fs.existsSync(process.env.FIXTURE_STEER_GATE)) return;
          clearInterval(gate);
          if (pending !== message.id) return;
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk" } } });
          reply({ stopReason: "end_turn" });
          pending = undefined;
        }, 10);
        gate.unref();
        break;
      }
      if (message.params.prompt[0].text !== "wait-silent") {
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk" } } });
      }
      if (portalFixture) {
        try {
          const complete = portalFixture.handlePrompt(message.params.prompt[0].text, sessionId, update =>
            send({ method: "session/update", params: { sessionId, update } }));
          if (complete) { reply({ stopReason: "end_turn" }); pending = undefined; }
        } catch (error) {
          fs.appendFileSync(process.env.FIXTURE_TRACE, `fixture CLI failed: ${String(error.stderr || error.message).slice(0, 2000)}\n`);
          send({ id: message.id, error: { code: -32000, message: "fixture CLI failed" } });
          pending = undefined;
        }
        break;
      }
      if (message.params.prompt[0].text === "read-pending") {
        const report = update => send({ method: "session/update", params: { sessionId, update } });
        const command = "tt events --read --after 0 --json";
        const rawOutput = '{"view_proof":{"nonce":"private-test"}}';
        report({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: rawOutput } });
        for (const [toolCallId, cmd] of [["audit", command + " | cat"], ["read", command]]) {
          report({ sessionUpdate: "tool_call", toolCallId, status: "pending", rawInput: { command: cmd } });
          report({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput });
        }
      }
      if (message.params.prompt[0].text === "activity") {
        const update = (value, room = sessionId) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: room, update: value } });
        update({ sessionUpdate: "agent_thought_chunk", content: "private-foreign" }, "foreign");
        update({ sessionUpdate: "tool_call", toolCallId: "tool-1", status: "pending", title: "private-tool" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress", content: ["private-output"] });
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed", rawOutput: "private-result" });
      }
      switch (message.params.prompt[0].text) {
        case "long-tool":
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call",
            toolCallId: "fixture-long", title: "fixture-private-title", status: "in_progress",
            rawInput: { command: "do not record raw command" } } } });
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", entries: [] } } });
          break;
        case "wait":
        case "wait-silent":
          break;
        case "permission":
        case "oversized permission":
          send({ id: "perm", method: "session/request_permission", params: { sessionId,
            toolCall: { title: "echo hello", extra: message.params.prompt[0].text === "oversized permission" ? "x".repeat(140_000) : "" }
          } });
          break;
        default:
          reply({ stopReason: "end_turn" });
          pending = undefined;
      }
      break;
    }
    case "session/cancel":
      if (process.env.FAKE_AGY_IGNORE_CANCEL === "1") break;
      send({ id: pending, result: { stopReason: "cancelled" } });
      pending = undefined;
      break;
    default:
      if (message.id === "perm" && message.result?.outcome?.outcome === "cancelled") {
        send({ id: pending, result: { stopReason: "end_turn" } });
        pending = undefined;
      }
  }
});
