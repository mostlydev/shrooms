#!/usr/bin/env bash
# One synthetic keeper, two legacy closures, and an open decision.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
[ "${TALKING_STICK_DATA_DIR:-}" = "$TRY_WORK/data" ] &&
  [ "${TT_SERVER_STATE_DIR:-}" = "$TRY_WORK/server" ] &&
  [ "$(pwd -P)" = "$scratch/room" ] &&
  [ "$(cd "$TRY_WORK/data" && pwd -P)" = "$scratch/data" ] || exit 1
mkdir -m 700 "$scratch/notice-home"
export HOME="$scratch/notice-home"
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const load = name => import(process.env.TRY_CLONE + "/dist/" + name + ".js");
const { TalkingStickService } = await load("index");
const { deriveHarnessCliIdentity } = await load("identity");
const { getCurrentProcessStartedAt } = await load("process-utils");
const thread = randomUUID();
const env = { ...process.env, CODEX_THREAD_ID: thread };
const caller = deriveHarnessCliIdentity({ env, parentPid: process.pid });
const meta = caller.process_metadata;
assert.equal(meta.harness_pid, process.pid);
assert.equal(meta.harness_session_id, "harness:" + thread);
const tt = (...args) => execFileSync(process.execPath, [process.env.TRY_CLONE + "/dist/cli.js", "keeper", ...args], { env, encoding: "utf8" });
const service = new TalkingStickService();
try {
  const actor = { agent_id: "human:fixture", context_path: process.cwd() };
  const { room_id } = service.joinPath(actor);
  service.registerKeeper({ alias: "review", agent_id: caller.agent_id, endpoint: {
    transport: "codex_queue", address: thread, host_id: meta.host_id, harness_session_id: meta.harness_session_id,
    pid: process.pid, process_started_at: getCurrentProcessStartedAt(), secret: null
  } });
  service.setRoomKeeper({ room_id, agent_id: actor.agent_id, alias: "review" });
  for (const brief of ["Build", "Ship"]) {
    const { goal_id } = service.addGoal({ ...actor, room_id, brief, completion_criterion: "Tests passed" });
    service.closeGoal({ ...actor, room_id, goal_id, status: "done", evidence: brief + " verified" });
  }
  service.addBlocker({ ...actor, room_id, body: "Open decision" });
  service.db.exec("UPDATE keeper_deliveries SET status='failed', error='keeper_process_unverified', recovery_provenance='legacy', auto_rearm_eligible=0");
  const rows = () => service.db.prepare("SELECT * FROM keeper_deliveries ORDER BY event_seq").all();
  const before = rows();
  const inbox = () => JSON.parse(tt("inbox", "--json"));
  const page = inbox();
  assert.equal(page.delivery_gaps.legacy_failed_notices, 3);
  assert.equal(page.reviewable_notices.length, 2);
  const seq = String(page.reviewable_notices[0].event_seq);
  const notice = JSON.parse(tt("notice", seq, "--json"));
  assert.equal(notice.evidence, "Build verified");
  assert.equal(notice.token, undefined);
  console.log(tt("notice", seq, "--text").trim());
  const chat = execFileSync(process.execPath, [process.env.TRY_CLONE + "/dist/cli.js", "chat"], {
    input: `/keeper notice ${seq}\n/quit\n`, timeout: 15000, env: { ...env, TALKING_STICK_DISABLE_SKILL_SYNC: "1", TT_DISABLE_KEEPER_PROMPTS: "1" }, encoding: "utf8"
  });
  console.log("Chat inspected the same notice without marking it reviewed.");
  assert.match(chat, /Evidence \(untrusted\) · Build verified/);
  assert.match(chat, /--mark-reviewed/);
  const review = () => tt("notice", seq, "--mark-reviewed", notice.fingerprint, "--text");
  const receipt = review();
  console.log(receipt.trim());
  assert.equal(review(), receipt);
  assert.deepEqual(inbox().reviewable_notices, page.reviewable_notices.slice(1));
  assert.equal(inbox().delivery_gaps.legacy_failed_notices, 2);
  assert.deepEqual(rows(), before);
  console.log("PASS: reviewed one closure twice. The other closure and blocker remain, delivery records unchanged.");
} finally { service.close(); }
JS
