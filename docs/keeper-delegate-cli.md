# Host Management Control-Plane Contract (`v1`) & Delegated Keeper CLI

This document defines the stable, provider- and harness-neutral **Host Control-Plane Contract (`contract_version: 1`)** that sits between any external management bot or desktop front end (ChatGPT Dot, Claude, Grok, or custom tooling) and a Shrooms host running rooms and keepers.

> **Roadmap reconciliation:** This contract aligns directly with the reviewed multi-host architecture plan in [docs/plans/2026-12-21-cross-host-keepers-and-unified-portal.md](plans/2026-12-21-cross-host-keepers-and-unified-portal.md) (PR `#610`, merged at `ea717359`). It reuses Shrooms' existing request, receipt, keeper, and host-to-host design rather than inventing an overlapping protocol.

---

## 1. Architectural Boundaries (Neutral to Front-End Provider & Transport)

Any external management bot layer is treated purely as a **client of the host control plane** — never baked into the architecture and never granted ambient operator privileges:

1. **Semantics vs. Transport:**
   - **Semantics (`contract_version: 1`):** Discover authorized hosts, keepers, rooms, and saved sets; submit an attributable, idempotent requirement or question (`request_id`, `request_key`, `from: delegate:<slug>`); observe distinct queue, delivery, receipt (`acknowledged_at`), blocker/goal summary, and reply states.
   - **Local Transport Adapter (shipped in this PR):** Authenticated local CLI (`tt keeper ask` / `tt keeper replies` / `tt keeper list` / `tt room list` / `tt room brief`) backed by local `rooms.sqlite` and the already-authorized local Shrooms server daemon wake drain (`flushQueuedKeeperQuestions`). Works even from sandboxed terminals where direct Unix-socket `connect()` returns `EPERM` or sibling `ps` is restricted.
   - **Future Remote Transport Adapter (reuses Multi-Host Plan Phases 1–4):** When multi-host networking is enabled later, the exact same `contract_version: 1` JSON payloads ride over the plan's mutual TLS 1.3 (`TLS_AES_256_GCM_SHA384`, pinned Ed25519 host keys) peer link or Phase 4 Remote HTTPS with single-use action tokens — zero separate wire protocol and zero public listeners today.
2. **Manager Identity vs. Operator Identity:**
   - External manager bots authenticate as `delegate:<slug>` (e.g., `delegate:dot-manager`, `delegate:claude-bot`, `delegate:grok-bot`) — **never** `human:*`.
   - Operator authority (`human:*` from a real operator shell outside harness ancestry) remains strictly separate and owns delegate allowlisting/revocation, keeper lifecycle (`start`/`stop`/`restart`/`remote`/`rename`/`unregister`), worker control, room shutdown/deletion, and merges/deploys.
3. **Directory & Route vs. Host Authority & Migration Survival:**
   - Every room has **one authoritative host** (`authoritative_host_id`). Logical identities — `room_id` (UUID), `request_id` (`kp-...`), `request_key`, `delegate_id`, and opaque `inbox` (`conversation_inbox`) — are strictly separated from mutable `canonical_path`, `.local` hostnames, and current transport addresses.
   - **Cross-host keepers (Multi-Host Plan Phase 3):** A single keeper can supervise rooms across multiple hosts via explicit `room:keeper` grants and `designation_epoch` fencing; a manager bot addresses that keeper through the same `tt keeper ask` contract without needing to know which host owns each supervised room.
   - **Whole-room migration (Multi-Host Plan Phase 5, deferred):** When a room later migrates from Host A to Host B, its logical `room_id` and correlated `request_id`/`request_key` survive intact while directory/route pointers (`authoritative_host_id`) update cleanly under single-owner fencing.

---

## 2. Authorization & Least Privilege

- **Default deny:** No delegate can query any keeper until the operator explicitly grants per-keeper access from a real operator shell (outside any harness session, without `--agent` or `--as`).
- **Explicit per-keeper scope (no wildcards):**
  ```sh
  # Operator shell only: allow a manager client to query specific keeper aliases
  tt keeper delegate allow delegate:mgmt-bot --keepers demo-ops,demo-keeper --json

  # Inspect active grants (add --all to include revoked history)
  tt keeper delegate list --json

  # Revoke one keeper or all keepers immediately
  tt keeper delegate revoke delegate:mgmt-bot --keepers demo-ops --json
  tt keeper delegate revoke delegate:mgmt-bot --json
  ```
- **Strict capability boundaries:**
  - `--as` accepts only `delegate:<slug>` (`[a-z0-9][a-z0-9._-]{0,47}`) and never grants `human:*` operator privileges.
  - A delegate can only submit attributable requests (`tt keeper ask`) to explicitly allowed keeper aliases and read replies for its **own** `kp-*` request IDs (`tt keeper replies`).
  - A delegate cannot read the operator's private portal conversations, cannot manage delegates, cannot run keeper lifecycle or worker-control mutations, and never joins rooms or holds the stick.
  - Every delivered delegated envelope attributes the true sender (`from delegate:<slug>`) and explicitly states not to treat the query as automatic authorization for consequential actions (merges, deploys, restarts, destructive edits) without explicit operator approval.

---

## 3. End-to-End Safe CLI Workflow (Provider-Neutral Examples)

Any connected front-end client (ChatGPT Dot, Claude, Grok, or a script) uses the exact same commands:

### Step 1: Discover keepers, rooms, and saved sets (read-only)
```sh
rooms keeper list --json
rooms room list --json
rooms set list --json
rooms room brief <room-id-or-name> --json
```
- `src/process-utils.ts` clears `TZ` alongside `LC_ALL=C` when running `ps -o lstart=`, preventing `TZ=UTC` caller shells from reporting live local keepers as `reachable: false`.
- `rooms keeper list --json` includes `liveness` (`"alive" | "gone" | "unknown"`), distinguishing a sandboxed caller that cannot inspect sibling PIDs (`"unknown"`) from a dead keeper (`"gone"`).

### Step 2: Submit an attributable, idempotent requirement or question
```sh
printf '%s\n' "Please report current status and open blockers for demo-room." \
  | tt keeper ask demo-ops --as delegate:mgmt-bot --request-key req-20261221-01 --stdin --json
```
Single-shot send + bounded wait (`0..60s`):
```sh
printf '%s\n' "Please report current status and open blockers for demo-room." \
  | tt keeper ask demo-ops --as delegate:mgmt-bot --request-key req-20261221-01 --timeout 30 --stdin --json
```
- `--request-key` enforces idempotency per `(inbox_id, from_agent_id, request_key)`: retrying returns the existing `request_id` (`deduplicated: true`) without creating a duplicate prompt.
- `--inbox <conversation_inbox>` optionally pins the exact keeper session incarnation (`keeper_changed` if the alias moved to another session).

### Step 3: Poll queue, delivery, receipt, and replies (pure SQLite read)
```sh
tt keeper replies kp-<id> --as delegate:mgmt-bot --timeout 30 --json
```
- Works even when direct socket `connect()` fails with `EPERM`, because polling reads `rooms.sqlite` directly with zero presence or membership side effects.

### Step 4: Keeper-side receipt and reply (existing Shrooms commands)
```sh
tt ack <ack-token> --json
printf '%s\n' "Demo room is green; 1 blocker awaits operator decision." \
  | tt msg reply kp-<id> --stdin --json
```

---

## 4. Versioned JSON States (`contract_version: 1`)

Every JSON response from `tt keeper ask` and `tt keeper replies` carries `contract_version: 1` and `host_id` and keeps four distinct states separate (none implies the next):

| Field | Meaning |
|-------|---------|
| `contract_version` / `host_id` | Contract schema version (`1`) and authoritative host identifier (local host today; cryptographic `host_id` under Multi-Host Plan Phase 0+). |
| `queue_status` / `queued_at` | `"durably_recorded"` once committed to `keeper_conversation_messages` in `rooms.sqlite`, correlated by `request_id` (`kp-...`) and optional `request_key`. |
| `delivery_status` / `delivery_mode` / `delivery_error` | `"pending_wake"` (`queued_for_server` — waiting for the local Shrooms server daemon to deliver), `"queued"` (enqueued to `codex_queue` or `server_codex`), `"delivered"` (pushed to `claude_inbox`), `"held"` (`ambiguous` — never auto-retried), or `"refused"` (definite refusal such as dead keeper, revoked delegate, or changed incarnation). |
| `acknowledged_at` | Populated only when the verified registered keeper session runs `tt ack <ack-token>` (or when a `server_codex` keeper records its answer). `null` means unacknowledged. |
| `replied` / `replies[]` | Replies committed by the verified registered keeper session via `tt msg reply kp-<id> --stdin`. |

---

## 5. Failure & Sandboxed Wake Behavior

- **Sandboxed caller (`connect:EPERM` / `EACCES` or blocked sibling `ps`):** Instead of falsely refusing a live keeper, `tt keeper ask` durably records `delivery = NULL` with `delivery_mode = "queued_for_server"`. On its next tick, the already-authorized local Shrooms server daemon (`flushQueuedKeeperQuestions`) atomically claims the row (`wake_claimed_at`), re-verifies active delegate authorization and unsandboxed `keeperAlive()`, delivers once to `codex_queue`/`claude_inbox`/`server_codex`, and writes back the authoritative `delivery_status`.
- **Ambiguous wake or daemon crash mid-claim:** Transitions to `delivery_status: "held"` (`ambiguous` / `daemon_claim_interrupted`) and is **never automatically retried** to prevent duplicate prompts.
- **Revoked delegate:** Immediately blocks `tt keeper ask`, `tt keeper replies`, and any pending queued daemon wake (`delegate_revoked`).
- **Dead keeper (`liveness: "gone"`) or changed session (`--inbox` mismatch):** Fails closed (`refused` / `keeper_changed`).
- **Visible in `tt chat`:** `/keeper messages <alias>` displays the true sender (`delegate:<slug>`) and compact `[delivery, acked]` status tags rather than `"you"`.
