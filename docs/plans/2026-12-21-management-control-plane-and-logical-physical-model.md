# Architecture Proposal: The Forest Canopy — Provider-Neutral Management Control Plane

- **Status:** Architecture proposal for review — **design discussion only** (no implementation, merge, live grant, listener, restart, or deployment before architecture review and direct operator confirmation)
- **Reconciled Baseline:** Shrooms `v0.52.0` (`master` `ea717359`), building on the reviewed multi-host plan in [docs/plans/2026-12-21-cross-host-keepers-and-unified-portal.md](2026-12-21-cross-host-keepers-and-unified-portal.md) (`PR #610`), existing local room move/handoff (`src/room-move.ts`, `src/room-handoff.ts`), existing browser-defended loopback portal (`src/portal/server.ts`), and existing talking-stick coordination (`src/service.ts`)
- **Scope Rule:** Define the **smallest functional provider/harness-agnostic manager-to-keeper coordination interface** (first-pass MVP) while keeping future multi-host, domain/host geography, context-lineage, and room move/fork constraints open — **without** building a replacement bot platform, distributed filesystem, or migration engine.

---

## 1. Product Boundary: "The Forest Canopy"

Frontier AI providers already invest heavily in native desktop, mobile, voice, and personal assistant apps. Rebuilding that user-facing bot engine inside Shrooms would duplicate what those platforms do best. Instead, Shrooms defines a clean product boundary — **the Forest Canopy**:

- **Above the Canopy (Proprietary AI Front Ends & Management Bots):** Native desktop/mobile/voice assistants and provider-specific management bots (e.g., ChatGPT, Claude, Grok, or custom operator tooling) own user interaction, voice/mobile ergonomics, and top-level prioritization.
- **The Forest Canopy (Shrooms' Provider-Neutral Coordination Surface):** A small, versioned, authenticated manager-to-keeper contract: discover authorized keepers, send attributable idempotent requests, verify keeper receipts, and receive actionable outcomes/blockers/replies without LLM polling.
- **Below the Canopy (Domain Keepers & Rooms):** Domain keepers act as subject-matter middle management supervising rooms; rooms run Shrooms' existing talking-stick coordination engine, workers, goals, blockers, and history.

Shrooms **complements** frontier AI product ecosystems as their provider-neutral coordination layer rather than supplanting them. Optional Shrooms-native management orchestration may be considered later, **not** in the first pass.

---

## 2. Non-Negotiable Compatibility Invariant (Existing Rooms Stay Intact)

Active rooms depend on Shrooms' talking-stick mechanics today. **Every change in this proposal sits at the external manager-to-keeper control-plane boundary — NEVER by altering existing room talking-stick mechanics:**

- **Preserved invariants:** Turn ownership and serialization (`claim` / `release` / `pass` / `assign`), handoffs, joins/membership, goals/blockers, message semantics, persisted SQLite room history, existing `tt` CLI commands, and keeper-free single-host local use stay **100% backward-compatible**.
- **Single-holder guarantee:** Restart, reconnect, delegation, and any future cross-host or placement feature must **never** create duplicate stick holders or lose committed room events.
- **No forced migration:** Existing single-host rooms and active CLI/portal workflows continue operating unchanged.

---

## 3. Scope Discipline: What Already Suffices vs. Truly Missing for MVP vs. Future Constraints

| Area | Status | Details |
|------|--------|---------|
| Room talking-stick engine, goals, blockers, handoffs, history, keeper-free local use | **Already suffices today** | No change required; preserved as a hard compatibility invariant. |
| Read-only local discovery (`rooms keeper list`, `rooms room list`, `rooms room brief`) and keeper reply plumbing (`keeper_conversation_messages`, `tt msg reply kp-<id>`) | **Already suffices today** | Reusable local inspection and keeper-side reply primitives already exist (after fixing the `TZ` liveness bug below). |
| Reviewed multi-host transport & unified portal foundation | **Already planned (`PR #610`)** | Cryptographic `host_id`, mTLS 1.3, `peer_grants`, cross-host keepers, and Remote HTTPS are specified in `PR #610` (not yet implemented). |
| **Standalone `TZ` liveness bugfix** (`src/process-utils.ts`) | **Truly missing — independent bugfix PR** | Strip `TZ` alongside `LC_ALL=C` when probing `ps lstart=`, with an explicit test covering rows previously stored under a set `TZ` (never rewriting stored `process_started_at`). |
| **MVP First Pass ("Thin Canopy"):** One external client → one keeper → authenticated send, dedicated receipt, reply, and resumable event cursor | **Truly missing — MVP deliverable** | Minimal local control-plane endpoint/CLI, daemon-owned auth boundary outside client-writable SQLite, structured `origin: delegate` enforcement, `request_key` idempotency + mismatch refusal, dedicated keeper receipt (separate from room `tt ack`), rate/size/expiry caps, and at-least-once non-model event wait with explicit `cursor_expired` resync. |
| **Immutable `requirement_id@vN` provenance store, orthogonal domain/host registry, capability-based placement, dual portal views, multi-host remote adapter (`PR #610`), Room Move / Room Fork, optional management orchestration** | **Future architectural constraints ONLY — NOT MVP** | Kept cleanly decoupled in this design so MVP does not paint us into a corner; **none** of these are first-pass deliverables and **none** are authorized by `AD1`–`AD6` (each requires its own later design and operator decision). |

---

## 4. Control-Plane Security Boundary & Local Transport Tradeoffs

### 4.1 Why Flat SQLite Cannot Be an Authentication Boundary

Shrooms' flat local `rooms.sqlite` works well for local terminal agents sharing one workstation, but breaks down for sandboxed external management clients:

1. **Writable SQLite defeats allowlists:** If a client can write `rooms.sqlite`, it can insert its own allowlist rows or forge queued rows (including `human:*` rows) that an unsandboxed daemon would later dispatch. Any allowlist inside a client-writable file is **attribution only, not authentication**. Likewise, `isOperatorShellIdentity` (checking absence of known harness env vars) is a heuristic, not a credential.
2. **Sandbox wake failures invite LLM polling:** Sandboxed desktop shells often block direct Unix-socket `connect()` (`connect:EPERM`) and sibling-process `ps`, while lacking a non-model event return path.

### 4.2 Storage Separation, Daemon Dispatch Rule & Honest Threat Model

To establish a real local control-plane boundary without overclaiming what same-user OS isolation can prove:

- **Where grants, verifiers, and `control_plane_events` live:** In a **daemon-owned control-plane store** (e.g., `control-plane.sqlite` or grant/verifier files under a daemon/operator-only directory, mode `0700`/`0600`), strictly **outside `rooms.sqlite` and outside the external client's writable paths**.
- **Precondition for authentication:** Option (A) or (B) authenticates a client **only if that client can neither read nor write** `rooms.sqlite`, the control-plane store, or the portal launch directory. This is a property of the client's sandbox, not something the endpoint can supply:
  - *Write access* lets a client forge operator questions, keeper registrations, and replies in `rooms.sqlite`. The daemon cannot tell a forged row from a real one, because both are written by the same OS user.
  - *Read access* exposes the wake addresses and secrets stored with keeper registrations, and possibly an unspent portal launch code.
  - If the precondition fails, the client's requests are **attribution-only** (`authenticated: false`), even if they arrive through the endpoint with a valid token. The remedies are to narrow the client's sandbox, run the client under a separate OS user, or have the operator accept attribution-only.
- **Delegate requests never come from `rooms.sqlite`:** A delegate request exists only in the control-plane store, written by the daemon after it verifies the credential. The daemon never turns a `rooms.sqlite` row into a delegate request, a grant, or a control-plane event. It rechecks the grant and expiry immediately before sending, whatever the keeper's transport.
- **Existing local dispatch is unchanged:** Keeper notices, and operator questions queued in `keeper_conversation_messages` for `server_codex` keepers, keep working exactly as they do today (§2). They trust every process that can write `rooms.sqlite`. This is an existing same-user limit that this proposal neither fixes nor widens. Moving the operator queue into the daemon-owned store would be a separate change with its own compatibility plan.
- **Option (C) fallback queue:** If ever enabled, it accepts a request **only** after `connect:EPERM` / `EACCES` (never `ENOENT`, a missing keeper, or a generic local failure), never writes a `human:*` sender, and always records `authenticated: false` unless the request is signed as described in §4.3.
- **Concrete operator grant confirmation (never `isOperatorShellIdentity` alone):** Creating or revoking a delegate grant requires direct operator action through a channel the sandboxed client cannot reach or forge:
  1. **MVP: portal operator UI only**, authenticated by the portal's private launch code and session token, with the exact `Host`/`Origin`/`Sec-Fetch-Site` checks in `src/portal/server.ts`. The launch page is written under the data directory (`portal-launch`), and file modes do not stop a process running as the same user, so this holds only under the precondition above.
  2. **Later option: `tt chat`.** The answer to a one-time challenge would have to go straight to the daemon, never as a room message, because room messages are stored in `rooms.sqlite`.
  3. A grant or approval requested through a relayed delegate message still requires **direct operator confirmation** on an authenticated operator channel.
- **Explicit threat-model limit (honest boundary):** Because the external client must be able to read its own capability token, **any unsandboxed process running under the same OS user can likely read that token too** (and Unix `LOCAL_PEERCRED`/`SO_PEERCRED` proves only the OS UID, not which client process). Therefore, Options (A) and (B) isolate **sandboxed clients** (whose filesystem/IPC access is restricted), **not** hostile unsandboxed processes running as the same OS user. A sandboxed client that fails the precondition above gets no more protection than an unsandboxed one.

### 4.3 Local Transport Options (`AD1` — Provisional Until Sandbox Probe)

| Local Transport Option | Security Boundary & Browser Defense | Sandboxed Client Fit | Return Path (Zero LLM Polling) | Trade-off |
|------------------------|-------------------------------------|----------------------|--------------------------------|-----------|
| **(A) Authenticated Loopback Control-Plane Endpoint (`127.0.0.1` HTTP/JSON + SSE) + thin `tt cp` CLI** *(Provisional recommendation)* | Daemon-owned grant/verifier store outside `rooms.sqlite`. Reuses `src/portal/server.ts` loopback discipline adapted for non-browser clients: exact `Host` (`127.0.0.1:<port>`), **refuse any `Origin` header and browser `Sec-Fetch-Site` headers** (a CLI/adapter has no `Origin`, and absent `Origin` never means browser-allowed), zero CORS, bearer token in `Authorization` header only (never URLs/logs). Isolates sandboxed clients; not same-user unsandboxed processes. | **Conditional:** Works only if the client sandbox allows `127.0.0.1` TCP *and* the client meets the §4.2 precondition (not yet verified for the first client). | Native SSE push + cheap non-model long-poll (`tt cp events`) with per-subscriber resumable cursor. | One loopback port (zero non-loopback exposure); same v1 JSON contract extends directly to `PR #610` mTLS 1.3 / Remote HTTPS later. |
| **(B) Dedicated Unix Domain Socket (`control.sock`) + Per-Client Token** | Same daemon-owned store + OS peer UID check (`LOCAL_PEERCRED`/`SO_PEERCRED` proves user, not specific client) + token. | Blocked if client sandbox denies Unix `connect()` (`connect:EPERM`). | Native socket stream push. | Zero-port local transport for unsandboxed local clients; optional companion to (A). |
| **(C) Flat SQLite Outbox + Out-of-Sandbox Operator Grant/Key Store** *(Fallback only)* | **Attribution-only (`authenticated: false`)** unless every request is cryptographically verified against an operator-owned key/grant file the client cannot write. | Works even if sandbox blocks **all** sockets (Unix and loopback TCP). | Requires non-model local poller. | Fallback only; must explicitly record `authenticated: false` when attribution-only and wait for explicit operator consent. |

> **Required read-only sandbox probe before locking `AD1`:** From the first target external client's shell, verify: (1) `tt whoami --explain`, (2) whether `127.0.0.1` loopback TCP is permitted, and (3) whether the client can read or write the Shrooms data directory, including `rooms.sqlite` and `portal-launch`. A client that already runs `tt` directly against the local profile probably can, and would then fail the §4.2 precondition. Check file access without opening or printing secrets. **A probe result is diagnostic evidence only — never operator authorization.**

---

## 5. MVP First Pass: Thin Canopy Contract & Event-Driven Return Path

The first implementation milestone is intentionally tiny: **one external client → one keeper → authenticated send → dedicated keeper receipt → keeper reply → resumable at-least-once event cursor**, with zero LLM polling.

### 5.1 Contract Semantics (`contract_version: 1`)

- **No premature cryptographic `host_id`:** MVP ships before `PR #610` Phase 0, so it omits cryptographic `host_id` (optionally emitting a clearly non-authoritative `host_label`, reserving `host_id` for `PR #610` Phase 0+).
- **Strict contract schema:** **Unknown contract fields are refused** (fail-closed schema validation on `v1` requests).
- **Server-derived structured origin (protocol-enforced, never text disclaimers alone):**
  - The service derives `actor_kind` and `actor_id` **strictly from the verified credential** (`{ actor_kind: "delegate", actor_id, authenticated: true, issued_at, expires_at }`). Any caller-supplied body field claiming `operator` or spoofing origin is ignored or refused. Fallback attribution-only mode MUST record `authenticated: false`.
  - Keepers and rooms enforce at the protocol layer that `actor_kind === "delegate"` **never** satisfies `operator_approval`, `blocker.answer`, or `resolves`, cannot manage grants, cannot read unauthorized keepers/rooms or operator-private portal history, and cannot mutate keeper/worker/room lifecycles (`start`/`stop`/`restart`/`remote`/`down`/`close`/`delete`).
- **Idempotency, mismatch refusal, caps & expiry:**
  - Caller provides `request_key`. Reusing `request_key` with the same keeper and body returns the original request idempotently; reusing `request_key` with a **different body or target keeper is refused** (never silently dropped).
  - Per-delegate payload size cap and rate limit enforced before persistence or wake.
  - Explicit `expires_at` rechecked immediately before delivery alongside active grant and exact keeper inbox/session incarnation.
  - **In-flight claim protection:** A delivery claim does **not** expire while that send is still in flight; claims are fenced by **daemon incarnation** (stale claims after a crash transition to `held` and are **never** auto-retried, avoiding short wall-clock timeouts racing a slow send).
- **Dedicated keeper receipt (strictly separate from room `tt ack`):**
  - Keepers confirm receipt of a delegated control-plane request via a **dedicated keeper receipt command/token** (never reusing room `tt ack` tokens).
  - Distinct lifecycle states (none implies the next): `request.accepted` (stored) → `request.delivered` (wake confirmed) / `request.held` (ambiguous, no auto-retry) / `request.refused` (definite refusal) → `request.received` (verified keeper receipt) → `keeper.reply` / `blocker.raised` / `decision.needed`.
- **Token-efficient return path (zero LLM polling, honest delivery semantics):**
  - Non-model daemon/client adapter handles delivery and selective subscriptions so **LLM turns wake only on actionable events**.
  - **Actionable events are never coalesced away:** `blocker.raised`, `decision.needed`, `request.refused`, and `keeper.reply` are always preserved individually; only noisy intermediate room chatter/status updates may be coalesced.
  - **Per-subscriber cursors & scoped ACK:** Each subscriber maintains its **own independent cursor**, and an ACK covers **only events that subscriber was actually offered** (preventing one client from advancing another's cursor or acking unseen events).
  - **At-least-once delivery with idempotent `event_id`s & `cursor_expired` resync:** Clients deduplicate on stable `event_id`. `control_plane_events` keeps a documented retention floor (age + count); if a reconnecting client presents an older cursor, the endpoint returns an explicit `cursor_expired` error (with current snapshot pointer) forcing a clean state resync rather than silently dropping gaps.

### Diagram 1 — The Forest Canopy: Product Boundary (`[MVP]` vs. `[Future]`)

```mermaid
flowchart TB
  subgraph ABOVE["Above the Canopy — Frontier AI Native Front Ends (Provider-Owned)"]
    OP["Operator<br/>(Direct Grants, Approvals, Policy)"]
    FE1["Native Assistant / Dot<br/>(Desktop / Mobile / Voice)"]
    FE2["Other Provider Bots<br/>(Claude / Grok / Custom)"]
    OP --> FE1
    OP --> FE2
  end

  subgraph CANOPY["THE FOREST CANOPY — Shrooms Provider-Neutral Surface"]
    MVP_CP["[MVP — First Pass] Local Host Control Plane v1<br/>Auth Boundary Outside rooms.sqlite + Structured Origin<br/>Send / Dedicated Receipt / Reply / At-Least-Once Cursor"]
    FUT_REMOTE["[Future — PR #610] Cross-Host Remote Adapter<br/>mTLS 1.3 + Cryptographic host_id + Remote HTTPS"]
  end

  subgraph BELOW["Below the Canopy — Shrooms Coordination Layer"]
    DK1["[MVP] Domain Keeper (Local Host)<br/>Subject-Matter Middle Management"]
    DK2["[Future] Cross-Host Domain Keeper<br/>Spans Multiple Physical Hosts"]
    TS["[Existing — Unchanged] Room Talking-Stick Engine<br/>Turn Serialization, Handoffs, Goals, Blockers, History"]
  end

  FE1 -->|"[MVP] Non-Model Adapter<br/>(Zero LLM Polling)"| MVP_CP
  FE2 -.->|"[Future] Pluggable Adapters"| FUT_REMOTE
  MVP_CP --> DK1
  FUT_REMOTE -.-> DK2
  DK1 --> TS
  DK2 -.-> TS
```

### Diagram 2 — MVP Control Plane & Event-Driven Return Path

```mermaid
flowchart LR
  FE["[MVP] External Management Bot<br/>(Native Front End)"]
  AD["[MVP] Non-Model Client Adapter<br/>(SSE Push or Cheap Long-Poll<br/>+ Idempotent event_id Dedup)"]
  CP["[MVP] Host Control-Plane Service<br/>(Exact 127.0.0.1 Host, Reject Origin/CORS,<br/>Bearer Auth, Strict Schema, Caps)"]
  CS["[MVP] Daemon-Owned Control Store<br/>(Grants, Verifiers, Per-Subscriber Cursors<br/>OUTSIDE rooms.sqlite; Client Must Have<br/>No Read/Write Access to Local State)"]
  DK["[MVP] Domain Keeper<br/>(Dedicated Receipt + Reply)"]
  TS["[Existing — Unchanged]<br/>Room Talking-Stick Engine"]
  REM["[Future — PR #610]<br/>mTLS 1.3 Remote Adapter"]

  FE -->|"1. Send (request_key)"| AD
  AD -->|"2. Authenticated v1 Request"| CP
  CP -->|"3. Verify Grant & Persist"| CS
  CP -->|"4. Single-Attempt Wake<br/>(Daemon Incarnation Fenced)"| DK
  DK <-->|"5. Existing Room Coordination"| TS
  DK -->|"6. Dedicated Receipt (not tt ack)<br/>+ Reply / Blocker"| CP
  CS -->|"7. At-Least-Once Actionable Events<br/>(or cursor_expired -> Resync)"| AD
  AD -->|"8. Wake LLM Only on Actionable Event"| FE
  AD -.->|"Future Multi-Host"| REM
  REM -.-> CP
```

---

## 6. Future Architectural Constraints (NOT MVP — Separate Later Decisions)

The concepts below are documented strictly as **architectural constraints** so the MVP contract stays compatible with the roadmap. **None of these are part of the first-pass milestone, and none are authorized by `AD1`–`AD6`.**

1. **Orthogonal Logical vs. Physical Model ("Logical Volumes vs. Physical Volumes") — `[Future]`:**
   - Subject-matter domain ownership (Management Bot → Domain Keeper → Logical Rooms) and physical host placement (cloud build host, operator workstation, site edge host with local hardware) are orthogonal dimensions.
   - A single **one-writer** authoritative placement directory (never multi-master, never duplicated) would later bind each logical `room_id` to `(domain_keeper, authoritative_host_id, placement_capabilities)`, allowing Portal (Orrery/Lens) to project both a **Physical Host Terrain View** (`PR #610` §5.2) and a **Logical Domain View** over one underlying state.
   - **Authority boundaries:** A keeper on another host requires its **own explicit grant** (`PR #610`), and a **placement capability tag** (e.g., `local-device-lan`) expresses host placement eligibility only — **it never operates hardware devices or grants device-control authority**.
   - Matching paths across hosts remain distinct `(authoritative_host_id, room_id)` identities (`PR #610` I8).
2. **Immutable Context Provenance (`requirement_id@vN`) & Bounded Spans of Control — `[Future]`:**
   - Spans of control scale by bounded active workload/context rather than hard-coded room counts.
   - A future provenance store can anchor immutable top-level requirements (`requirement_id@vN`: original wording, constraints, acceptance criteria, evidence links) with correlation downward into room goals and compact structured upward summaries (`status`, `decisions[]`, `blockers[]`, `evidence_links[]`, `explicit_unknowns[]`) plus authorized drill-down to unchanged originals.
   - MVP keeps this option open simply by accepting an optional opaque `correlation_id` on control-plane requests — without building a provenance subsystem in pass one.
3. **Multi-Host Transport Breadth — `[Future — PR #610]`:**
   - Cryptographic `host_id`, mTLS 1.3, `peer_grants`, cross-host keepers, and Remote HTTPS remain owned by `PR #610` Phases 0–4. The MVP `v1` control-plane contract plugs into that remote transport without overlapping protocols.

---

## 7. Conceptual Model: Room Move vs. Room Fork (`[Future Conceptual Only — Not Authorized]`)

`PR #610` explicitly leaves whole-room cross-host migration as **"Not designed or authorized in this plan"** and requires its own dedicated design doc. This section records **conceptual invariants only** so earlier phases do not preclude them; **approving `AD1`–`AD6` carries zero authorization for Phase 5, `Gate U`, pairing, or opening any non-loopback listener. The MVP loopback endpoint also needs its own explicit approval at implementation time.**

| Dimension | `Room Move` (Fenced Placement Transfer — `[Future Conceptual]`) | `Room Fork` (Lineage Branch — `[Future Conceptual]`) |
|-----------|-----------------------------------------------------------------|------------------------------------------------------|
| **Logical Identity** | Preserved (`room_id`, `room_family_id`). | Brand-new `room_id`; shared `room_family_id` + immutable `(forked_from_room_id, fork_point_event_seq)`. |
| **Authority & Talking Stick** | **Fence-first:** Quiesce **stops every writer of both databases** (rooms DB and server/worker DB), then Host A durably commits an irreversible move fence (`target: Host B`, `move_epoch + 1`) *before* Host B may activate. Exported bundle is **signed by the source host**. Host B activates **only** on cryptographic proof of Host A's fence. **Zero two-writer window.** | Two independent authoritative rooms with independent talking-stick turn state, leases, and queues. |
| **Crash & Rollback Rule** | Crash between Host A's fence and Host B's activation leaves **zero active holders** (safe, recoverable — never two writers). Before the fence commits, aborting resumes Host A cleanly. **After** the fence commits, Host A may resume **only on cryptographic proof that Host B never activated and never can** (signed refusal/tombstone of `move_epoch + 1` from Host B) — never by unilateral timeout. | Failed fork cleans up partial target state without affecting the parent room. |
| **Workers & Native Sessions** | Logical roster/roles preserved; **intentionally stopped workers stay stopped**; **never** clones live PIDs, sockets, or native harness sessions — target host enrolls fresh local workers only for active slots. | Fresh workers enrolled on target; **intentionally stopped workers stay stopped**; **never** clones live native harness sessions or PIDs. |
| **Open Goals / Blockers / Asks** | Transferred after Host A quiesces and fences. | **Open blockers and open asks stay strictly on the parent room.** Active goals default to **empty** on the child (referencing parent branch-point history) — or, if copied for reference, strictly as `inactive` unconfirmed drafts — guaranteeing zero accidental double execution (`AD4`). |
| **Filesystem & Secrets** | Target capabilities verified beforehand; **zero host-local secrets, socket tokens, or keeper inbox secrets copied**. | Branch ref or read-only snapshot; **zero host-local secrets or credentials copied**. |

### Diagram 3 — Fence-First Room Move vs. Room Fork (`[Future — Conceptual Only, Not MVP]`)

```mermaid
flowchart LR
  subgraph MOVE["[Future Conceptual] Room Move — Fence-First Transfer (Zero Two-Writer Window)"]
    M1["1. Validate Target<br/>(Ledger + Capabilities)"] --> M2["2. Stop Writers of Both DBs<br/>& Durably Commit Fence on A<br/>(target=B, move_epoch+1;<br/>Host A Refuses All Writes)"]
    M2 --> M3["3. Export Source-Signed Bundle<br/>(Strip Secrets) + Signed<br/>Proof of Host A Fence"]
    M3 --> M4["4. Host B Activates ONLY<br/>on Proof of Fence<br/>(Stopped Workers Stay Stopped)"]
    M1 -.->|failure before fence| M5["Pre-Fence Abort:<br/>Resume Host A Cleanly"]
    M3 -.->|failure after fence| M6["Post-Fence Rollback:<br/>Host A Resumes ONLY on<br/>Signed Proof Host B<br/>Never Activated / Tombstoned"]
  end

  subgraph FORK["[Future Conceptual] Room Fork — Independent Branch Lineage"]
    F1["Parent Room R (Host A)<br/>Continues Unchanged<br/>(Keeps All Open Blockers/Asks)"] --> F2["Immutable Branch Point<br/>(room_family_id, seq)"]
    F2 --> F3["Child Room R' (Host A or B)<br/>New room_id, Fresh Stick,<br/>Empty Active Goals (or Inactive Drafts),<br/>Fresh Workers, 0 Cloned Secrets"]
  end
```

---

## 8. Reconciliation with Existing Specs, Prototype & MVP Verification Plan

| Artifact | Relationship |
|----------|--------------|
| **`PR #610` (`ea717359`)** | Authoritative multi-host foundation (Phases 0–4). MVP local control plane (`v1`) avoids emitting a premature `host_id` and plugs cleanly into `PR #610`'s remote transport later. Whole-room migration stays separate and unauthorized. |
| **Draft `PR #611` (`[HOLD / Prototype Spike]`)** | **Frozen prototype — not for merge.** Proved local CLI ergonomics and exposed both the `TZ` liveness bug and why flat-SQLite allowlists are attribution-only, not authentication. |
| **Standalone `TZ` liveness fix (`src/process-utils.ts`)** | Independent bugfix candidate (`AD2`): strip `TZ` alongside `LC_ALL=C`, never rewrite stored `process_started_at`, and add an explicit test for a start time previously stored under `TZ=UTC`. |
| **Schema migration numbering** | Daemon-owned control-plane tables live in their own store outside `rooms.sqlite` (zero contention with `PR #610` migration `69` unless an additive room-side column is later needed, in which case it takes the next free ID). |

### MVP Synthetic Verification Plan (Executed Only After Architecture Review & Direct Operator Approval)

1. **Talking-stick compatibility regression:** Full existing room CLI/service/portal suite passes unchanged.
2. **MVP end-to-end synthetic test (1 external client → 1 fictional keeper, local host only):**
   - Verify authenticated send, `request_key` idempotency, **refusal** on `request_key` body/keeper mismatch, **refusal** on unknown contract fields, server-derived `actor_kind`/`actor_id` (ignoring/refusing caller-supplied `operator`), per-delegate rate/size caps, and `expires_at` enforcement.
   - Verify that **a forged `rooms.sqlite` row never becomes** an authenticated delegate request, a grant, or a control-plane event. Verify separately that existing operator questions to `server_codex` keepers and existing keeper notices are still delivered unchanged.
   - Verify loopback HTTP browser defenses (`Host` exact `127.0.0.1:<port>`, reject any `Origin` or browser `Sec-Fetch-Site` header, no CORS, bearer token in `Authorization` header only — never URL/logs).
   - Verify structured `origin: delegate` is rejected for operator approval, `blocker.answer`, and `resolves`.
   - Verify dedicated keeper receipt token is separate from room `tt ack`, an in-flight claim does not expire mid-send, daemon-incarnation crash recovery marks stale claims `held` without auto-retry, per-subscriber cursors & scoped ACKs isolate subscribers, actionable events are never coalesced away, and `cursor_expired` triggers clean resync beyond the retention window.

---

## 9. Decision Points for Direct Operator Confirmation (Before Any Implementation)

> **Direct confirmation required:** Because portions of this direction arrived via relayed messages from an external client whose access is being designed, `AD1`–`AD6` — plus the explicit operator choices of **(a) whether a specific external client is authorized for keeper access at all** and **(b) if it fails the §4.2 precondition, whether attribution-only (`authenticated: false`) is acceptable or refused** — must be confirmed **directly by the operator** via an authenticated operator channel (such as `tt chat` or keeper), not solely by relay. None of `AD1`–`AD6` approves `PR #610` Phase 5, `Gate U`, host pairing, or any non-loopback listener. The MVP loopback endpoint in `AD1`/`AD3` is a listener too, and is opened only after separate explicit approval at implementation time.

| ID | Decision | Options | Recommendation |
|----|----------|---------|----------------|
| **AD1** *(Provisional)* | **MVP local transport & authentication boundary** *(pending read-only sandbox probe; probe is evidence, not approval)* | **(A)** Authenticated Loopback Control-Plane (`127.0.0.1` HTTP/JSON + SSE, reject any `Origin`/browser `Sec-Fetch-Site`, daemon-owned store outside `rooms.sqlite`)<br>**(B)** Dedicated Unix socket + per-client token<br>**(C)** Flat SQLite outbox (`authenticated: false` attribution-only unless signed against an out-of-sandbox operator key/grant store) | **Provisional: (A)** — lock only after the read-only probe reports `tt whoami --explain`, whether `127.0.0.1` TCP is allowed, and whether the client can read or write the Shrooms data directory, AND the operator directly confirms access. If the client fails the §4.2 precondition, (A) does not authenticate it: the operator chooses between narrowing its sandbox (or using a separate OS user), accepting attribution-only, and refusing access. |
| **AD2** | **Standalone `TZ` liveness fix PR** | **(A)** Split `src/process-utils.ts` `TZ` strip + legacy-`TZ=UTC`-row test into its own small bugfix PR now (never rewriting `process_started_at`)<br>**(B)** Defer until control-plane implementation | **(A)** — fixes a real local liveness bug immediately with zero security ambiguity. |
| **AD3** | **MVP first milestone scope** | **(A)** Thin Canopy MVP only: one client → one keeper → authenticated send, dedicated receipt, reply, at-least-once resumable cursor (`cursor_expired` resync), omitting cryptographic `host_id` until `PR #610` Phase 0<br>**(B)** Wait until `PR #610` Phases 0–1 (cryptographic `host_id` + mTLS 1.3) land first | **(A)** — smallest functional canopy that unblocks external management bots immediately without overbuilding provenance, registries, or multi-host subsystems. |
| **AD4** *(Conceptual only)* | **Future `Room Fork` default goal policy** *(no implementation authorized)* | **(A)** Start forked room with **empty** active goals, blockers, and asks (referencing immutable parent branch-point lineage) — guarantees zero double execution<br>**(B)** Copy parent goals strictly as `inactive` unconfirmed drafts (keep open blockers/asks on parent) | **(A)** — cleanest guarantee against accidental double execution; keeps open blockers/asks exclusively on the parent. |
| **AD5** | **Disposition of Draft `PR #611`** | **(A)** Keep frozen in Draft as `[HOLD / Prototype Spike]` until `AD1`–`AD3` are confirmed, then close/replace<br>**(B)** Close immediately | **(A)** — preserves spike reference with zero merge risk. |
| **AD6** | **Team presentation visual** | **(A)** Hold final rendered presentation graphic until room review converges on the architecture text/diagrams and the operator confirms `AD1`–`AD5`, then generate a slide-ready visual clearly distinguishing **The Forest Canopy (MVP)** from **Future Roadmap Constraints**<br>**(B)** Use the Mermaid diagrams in this document directly without a separate rendered graphic | **(A)** — prevents presenting unreviewed or outdated architecture diagrams. |
