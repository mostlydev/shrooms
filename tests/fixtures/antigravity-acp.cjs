const readline = require("node:readline");
const fs = require("node:fs");
const trace = value => fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(value) + "\n");
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
// Only the scratch portal-e2e wrapper opts into orchestration and room messages.
const portalFixture = process.env.PORTAL_E2E_WORKER ? require("../../scripts/try/portal-e2e-worker.cjs") : null;
let sessionId = portalFixture?.previousSession() ?? "fixture-conversation";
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
    case "session/new":
      if (portalFixture) sessionId = portalFixture.startSession();
      reply({ sessionId });
      break;
    case "session/resume":
      reply({ sessionId: message.params.sessionId === sessionId ? sessionId : "wrong-conversation" });
      break;
    case "session/list":
      reply({ sessions: [{ sessionId }] });
      break;
    case "session/prompt": {
      pending = message.id;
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
