const readline = require("node:readline");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const mode = process.env.FIXTURE_MODE;
let thread = process.env.FIXTURE_UNICODE ? "owned-界" : "owned-thread";
let fixtureModels = process.env.FIXTURE_MODELS ? JSON.parse(process.env.FIXTURE_MODELS) : null;
let activeModel = process.env.FIXTURE_INITIAL_MODEL || (fixtureModels ? fixtureModels[0]?.model || null : null);
let turn = null, counter = 0, approval = false, unloaded = false;
// "two-approvals" raises requests 1 and 2 together; each reply resolves only its own.
const pendingPair = new Set();
let reads = 0, lists = 0;
const accountFile = process.env.FIXTURE_ACCOUNT;
const accountState = () => JSON.parse(fs.readFileSync(accountFile, "utf8"));
const output = value => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id, result) => output({ id, result });
const notify = (method, params) => output({ method, params: { threadId: thread, ...params } });
const trace = value => { if (process.env.FIXTURE_TRACE) fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(value) + "\n"); };
const complete = status => { if (turn) notify("turn/completed", { turn: { id: turn, status } }); turn = null; };
trace({ startup: { CODEX_HOME: process.env.CODEX_HOME ?? null } });
const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
  const m = JSON.parse(line);
  trace(m);
  if (!m.method) {
    if (m.id === 0 && approval) {
      approval = false;
      notify("serverRequest/resolved", { requestId: 0 });
      complete(m.result?.decision === "cancel" ? "interrupted" : "completed");
    }
    if (pendingPair.delete(m.id)) {
      notify("serverRequest/resolved", { requestId: m.id });
      if (!pendingPair.size) complete("completed");
    }
    return;
  }
  if (m.method === "initialize") {
    if (mode === "routing-before") notify("account/updated", { reason: "workspaceRoutingReady" });
    if (mode === "hang-init") return;
    if (mode === "overflow") return process.stdout.write("x".repeat(300000) + "\n");
    if (mode === "malformed") return process.stdout.write("not-json\n");
    if (mode === "stderr") process.stderr.write("diagnostic".repeat(40000));
    return reply(m.id, { userAgent: "codex-fixture" });
  }
  if (m.method === "initialized") return;
  if (m.method === "thread/name/set") {
    if (mode === "title-timeout") return;
    if (mode === "title-rejected") return output({ id: m.id, error: { code: -32601, message: "unknown method" } });
    return reply(m.id, {});
  }
  if (m.method === "thread/start" || m.method === "thread/resume") {
    if (m.method === "thread/resume" && mode === "unload-fail") return output({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    if (m.params.threadId === "missing") return output({ id: m.id, error: { code: -32600, message: "no rollout found" } });
    thread = m.params.threadId || thread;
    unloaded = false;
    if (process.env.FIXTURE_RESUME_MISMATCH && m.method === "thread/resume") {
      activeModel = process.env.FIXTURE_RESUME_MISMATCH;
    } else if (m.params.model) {
      activeModel = m.params.model;
    }
    reply(m.id, {
      ...(activeModel ? { model: activeModel } : {}),
      thread: {
        id: thread,
        name: process.env.FIXTURE_TITLE ?? null,
        ...(activeModel ? { model: activeModel } : {}),
        status: { type: m.method === "thread/resume" && mode === "unload-stays-unloaded" ? "notLoaded" : "idle" }
      },
      approvalPolicy: mode === "unsafe" ? "never" : m.params.approvalPolicy,
      sandbox: { type: ({ "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" })[m.params.sandbox], networkAccess: false,
        writableRoots: m.params.config["sandbox_workspace_write.writable_roots"] || [] }
    });
    if (m.method === "thread/start" && mode === "steer-turn-event") {
      const gate = setInterval(() => {
        if (!fs.existsSync(process.env.FIXTURE_STEER_GATE)) return;
        clearInterval(gate);
        turn = `turn-${++counter}`;
        notify("turn/started", { turn: { id: turn, status: "inProgress" } });
      }, 10);
      gate.unref();
    }
    if (m.method === "thread/start" && mode === "unsupported") setTimeout(() => output({ id: 9,
      method: "item/tool/requestUserInput", params: { threadId: thread } }), 5);
    return;
  }
  if (accountFile && m.method === "thread/read") {
    const { action } = accountState();
    if (action === "notify") notify("account/updated", {});
    if (action === "unload") unloaded = true;
  }
  if (m.method === "account/read" && mode?.startsWith("routing-")) {
    reads++;
    if (mode === "routing-crossed" && reads === 1) notify("account/updated", { reason: "workspaceRoutingReady" });
    const missing = mode === "routing-transient" && reads === 2;
    return reply(m.id, { account: missing ? null : { type: "chatgpt", email: null, planType: "pro" },
      userId: missing ? null : reads === 1 ? "user-first" : "user-second", requiresOpenaiAuth: true });
  }
  if (m.method === "account/read" && process.env.FIXTURE_CATALOG) {
    // Hold just one read. Other RPCs, including a superseding account read, can proceed.
    const gate = process.env.FIXTURE_CATALOG + ".account-hold";
    if (fs.existsSync(gate)) {
      const missing = fs.readFileSync(gate, "utf8") === "missing";
      fs.unlinkSync(gate);
      const timer = setInterval(() => {
        if (!fs.existsSync(gate + ".release")) return;
        clearInterval(timer);
        reply(m.id, { account: missing ? null : { type: "chatgpt", email: "user@example.com", planType: "pro" },
          requiresOpenaiAuth: true });
        trace({ releasedAccountRead: m.id });
      }, 10);
      timer.unref();
      return;
    }
  }
  if (accountFile && m.method === "account/read") {
    const { account } = accountState();
    return reply(m.id, { account: account ? { type: "chatgpt", id: account } : null, requiresOpenaiAuth: true });
  }
  if (m.method === "account/read") return reply(m.id, mode === "external-provider" ? { account: null, requiresOpenaiAuth: false }
    : { account: mode === "no-auth" ? null : mode === "api-key" ? { type: "apiKey" } : mode === "unknown-account" ? { type: "somethingElse" }
      : { type: "chatgpt", email: "user@example.com", planType: "pro" }, requiresOpenaiAuth: true });
  if (m.method === "model/list") {
    if (mode?.startsWith("routing-")) {
      lists++;
      if (lists === 1 && ["routing-during", "routing-transient"].includes(mode)) {
        notify("account/updated", { reason: "workspaceRoutingReady" });
      }
      return reply(m.id, { data: [{ model: "list-" + lists }], nextCursor: null });
    }
    if (process.env.FIXTURE_CATALOG && fs.existsSync(process.env.FIXTURE_CATALOG)) {
      const replacement = JSON.parse(fs.readFileSync(process.env.FIXTURE_CATALOG, "utf8"));
      if (replacement === "malformed") return reply(m.id, { data: {}, nextCursor: null });
      if (replacement === "hold") {
        const gate = setInterval(() => {
          if (!fs.existsSync(process.env.FIXTURE_CATALOG + ".release")) return;
          clearInterval(gate);
          reply(m.id, { data: [{ model: "held-model" }], nextCursor: null });
        }, 10);
        gate.unref();
        return;
      }
      if (replacement === "cycle") return reply(m.id, { data: [{ model: "partial" }], nextCursor: m.params.cursor === "a" ? "b" : "a" });
      if (replacement === "limit") return reply(m.id, { data: [{ model: "partial" }], nextCursor: String(++lists) });
      if (replacement === "bad-cursor") return reply(m.id, { data: [{ model: "partial" }], nextCursor: 7 });
      if (replacement === "loop") return reply(m.id, { data: [], nextCursor: "cursor" });
      fixtureModels = replacement;
    }
    if (!fixtureModels) return output({ id: m.id, error: { code: -32601, message: "not implemented" } });
    // Support 2-page pagination to exercise cursor looping.
    if (!m.params?.cursor) {
      const split = fixtureModels.length > 1 ? 1 : fixtureModels.length;
      return reply(m.id, {
        data: fixtureModels.slice(0, split),
        nextCursor: fixtureModels.length > split ? "page-2" : null
      });
    }
    return reply(m.id, { data: fixtureModels.slice(1), nextCursor: null });
  }
  if (m.method === "config/read") {
    if (!process.env.FIXTURE_CONFIG_MODEL && !fixtureModels) {
      return output({ id: m.id, error: { code: -32601, message: "not implemented" } });
    }
    return reply(m.id, { config: { model: process.env.FIXTURE_CONFIG_MODEL || null } });
  }
  if (m.method === "thread/read") return reply(m.id, { thread: { id: thread, ...(activeModel ? { model: activeModel } : {}), status: { type: unloaded ? "notLoaded" : turn ? "active" : "idle" } } });
  if (m.method === "turn/start") {
    if (mode === "no-reply") return;
    const text = m.params.input[0].text;
    if (text === "dup-started-no-reply" && counter > 0) {
      // Emit a stale/duplicate turn/started for the previous turn and withhold the RPC reply.
      notify("turn/started", { turn: { id: `turn-${counter}`, status: "inProgress" } });
      return;
    }
    if (mode === "started-no-reply") {
      turn = `turn-${++counter}`;
      const id = turn;
      notify("turn/started", { turn: { id, status: "inProgress" } });
      if (text === "fast") complete("completed");
      return;
    }
    if (text === "reject-rpc") {
      return output({ id: m.id, error: { code: -32000, message: "model unavailable" } });
    }
    const finishStart = () => {
      turn = `turn-${++counter}`;
      const id = turn;
      if (m.params.effort && text !== "ignore-effort" && text !== "defer-without-effort") {
        activeModel = m.params.model || activeModel;
        notify("thread/settings/updated", { threadSettings: { model: activeModel, effort: text === "wrong-effort" ? "low" : m.params.effort } });
      } else if (text === "conflict-turn-wins" && m.params.model) {
        activeModel = process.env.FIXTURE_CONFLICT_MODEL || "gpt-6.3-astra";
        notify("thread/settings/updated", { threadSettings: { model: activeModel } });
      } else if (m.params.model && text !== "ignore-model") {
        activeModel = m.params.model;
        notify("thread/settings/updated", { threadSettings: { model: activeModel } });
      }
      notify("turn/started", { turn: { id, status: "inProgress" } });
      if ((text === "reroute" || text === "reroute-slow") && process.env.FIXTURE_REROUTE_TO) {
        notify("model/rerouted", { turnId: id, fromModel: activeModel, toModel: process.env.FIXTURE_REROUTE_TO, reason: "highRiskCyberActivity" });
      }
      if (text === "late-reroute" && counter > 1 && process.env.FIXTURE_REROUTE_TO) {
        notify("model/rerouted", { turnId: `turn-${counter - 1}`, fromModel: activeModel, toModel: process.env.FIXTURE_REROUTE_TO, reason: "highRiskCyberActivity" });
      }
      if (text === "explicit-turn-model") {
        notify("turn/completed", { turn: { id, status: "completed", model: activeModel } });
        turn = null;
      } else if (text === "conflict-thread-wins") {
        notify("turn/completed", { turn: { id, status: "completed", model: process.env.FIXTURE_CONFLICT_MODEL || "gpt-6-luna" } });
        turn = null;
      } else if (text === "conflict-turn-wins") {
        notify("turn/completed", { turn: { id, status: "completed", model: m.params.model || activeModel } });
        turn = null;
      } else if (text === "fast" || text === "reroute" || text === "ignore-model" || text === "late-reroute" || text === "dup-prior-complete") {
        complete("completed");
      }
      reply(m.id, { turn: { id, status: "inProgress" } });
      if (text === "reroute-slow") {
        setTimeout(() => complete("completed"), 60);
      } else if (text === "late-tool-output") {
        const item = { type: "commandExecution", id: "tool-1", command: "echo 1" };
        notify("item/started", { turnId: id, item });
        notify("item/completed", { turnId: id, item });
        notify("item/commandExecution/outputDelta", { turnId: id, itemId: "tool-1", delta: "late-output" });
        notify("item/commandExecution/outputDelta", { turnId: id, itemId: "tool-unknown", delta: "unknown-output" });
        complete("completed");
      } else if (text === "activity") {
        notify("item/agentMessage/delta", { turnId: "foreign", delta: "private-foreign" });
        notify("item/agentMessage/delta", { turnId: id, delta: "private-text" });
        const item = { type: "commandExecution", id: "tool-1", command: "private-tool" };
        notify("item/started", { turnId: id, item });
        notify("item/commandExecution/outputDelta", { turnId: id, itemId: item.id, delta: "private-output" });
        notify("item/completed", { turnId: id, item });
        complete("completed");
      } else if (text === "activity-extra") {
        notify("turn/diff/updated", { turnId: "foreign", diff: "ignore" });
        output({ method: "thread/tokenUsage/updated", params: { threadId: "other-thread" } });
        notify("item/started", { turnId: id, item: { type: "agentMessage", id: "msg-1" } });
        notify("turn/diff/updated", { turnId: id, diff: "+1" });
        notify("thread/tokenUsage/updated", { tokenUsage: { total: 10 } });
        notify("item/commandExecution/outputDelta", { itemId: "phantom-tool", delta: "unattributed-secret" });
        notify("item/commandExecution/outputDelta", { turnId: id, delta: "no-item-id" });
        notify("error", { turnId: id, error: { message: "transient retry" }, willRetry: true });
        output({ id: 701, method: "item/tool/requestUserInput", params: { threadId: thread, turnId: id } });
        output({ id: 702, method: "item/tool/requestUserInput", params: { threadId: "other-thread" } });
        output({ id: 703, method: "item/tool/requestUserInput", params: { threadId: thread, turnId: "foreign" } });
        complete("completed");
      } else if (text === "two-approvals") {
        for (const id of [1, 2]) {
          pendingPair.add(id);
          output({ id, method: "item/commandExecution/requestApproval", params: { threadId: thread,
            turnId: turn, command: `synthetic harmless command ${id}`, availableDecisions: ["accept", "decline", "cancel"] } });
        }
      } else if (text === "approval") {
        approval = true;
        const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["synthetic"] } };
        const choices = mode === "cancel-only" ? ["accept", amendment, "cancel"]
          : mode === "no-refusal" ? ["accept", amendment] : ["accept", "decline", "cancel"];
        output({ id: 0, method: "item/commandExecution/requestApproval", params: { threadId: thread,
          turnId: turn, command: "synthetic command private-argument", ...(mode === "legacy-approval" ? {} : { availableDecisions: choices }) } });
      } else if (text === "unload" || text === "busy-unload") {
        if (text === "unload") complete("completed");
        unloaded = true;
        notify(mode === "closed" ? "thread/closed" : "thread/status/changed", { status: { type: "notLoaded" } });
      } else if (
        text !== "busy" && text !== "fast" && text !== "reroute" && text !== "ignore-model" &&
        text !== "late-reroute" && text !== "explicit-turn-model" &&
        text !== "conflict-thread-wins" && text !== "conflict-turn-wins" && text !== "dup-prior-complete"
      ) {
        setTimeout(() => complete("completed"), 5);
      }
    };
    if (text === "dup-prior-complete" && counter > 0) {
      // Emit a duplicate completion for the previous turn BEFORE starting the new turn.
      notify("turn/completed", { turn: { id: `turn-${counter}`, status: "completed" } });
      setTimeout(finishStart, 25);
      return;
    }
    if ((text === "defer-start" || text === "defer-without-effort") && process.env.FIXTURE_START_GATE) {
      const gate = setInterval(() => {
        if (!fs.existsSync(process.env.FIXTURE_START_GATE)) return;
        clearInterval(gate);
        finishStart();
      }, 10);
      gate.unref();
      return;
    }
    finishStart();
    return;
  }
  if (m.method === "turn/steer") {
    const id = turn;
    if (m.params.input[0].text === "finish-before-reply") complete("completed");
    return reply(m.id, { turnId: id });
  }
  if (m.method === "turn/interrupt") {
    reply(m.id, {});
    if (mode === "unconfirmed-interrupt") return;
    if (approval) { approval = false; notify("serverRequest/resolved", { requestId: 0 }); }
    return complete("interrupted");
  }
  output({ id: m.id, error: { code: -32601, message: "Unsupported fixture request" } });
});
if (mode === "grandchild") {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"], { stdio: "ignore" });
  trace({ grandchild: child.pid });
}
input.on("close", () => process.exit(0));
