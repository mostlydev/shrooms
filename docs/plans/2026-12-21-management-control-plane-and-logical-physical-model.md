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

## 3. Scope Discipline: Split by Caller (Trusted Local vs. Isolated External MVP vs. Future)

| Caller / Area | Status | Details |
|---------------|--------|---------|
| **Existing rooms** — talking-stick engine, goals, blockers, handoffs, history, keeper-free local use | **Already suffices today (unchanged)** | Hard compatibility invariant (§2); zero behavioral changes. |
| **Trusted local callers** — `rooms keeper list`, `rooms room list/brief`, `keeper_conversation_messages`, `tt msg reply kp-<id>` | **Already suffices for trusted local pull only** | Requires direct access to the local data directory (which fails the §5.2 isolation precondition). Note: `src/service.ts` updates `delivery` in place, so a message-sequence cursor alone misses status transitions; native wakes require direct socket access and `server_codex` accepts only `human:*`. |
| **Standalone `TZ` liveness bugfix** (`src/process-utils.ts`) | **Independent bugfix candidate (`AD2`)** | Strip `TZ` alongside `LC_ALL=C` when probing `ps lstart=`, with an explicit test covering rows previously stored under `TZ=UTC` (never rewriting stored `process_started_at`). |
| **Isolated external MVP delegate ("Thin Canopy"):** One client bound to one keeper → send, dedicated receipt, reply, and transition-event cursor | **Truly missing — MVP deliverable (gated on isolation + reachability proofs)** | Bound strictly to its authorized keeper (no keeper listing, no room access). Hosted in the existing daemon (`127.0.0.1`-only loopback endpoint) with **one protected delegate request history** outside `rooms.sqlite` that atomically records each state transition with a stable `event_id` for both status and replay. Zero mirrored room transcripts; zero per-provider outboxes. |
| **Reviewed multi-host foundation (`PR #610`)** | **Already planned — Future** | Cryptographic `host_id`, mTLS 1.3, `peer_grants`, cross-host keepers, and Remote HTTPS (`PR #610` Phases 0–4, not yet implemented). |
| **Immutable `requirement_id@vN` provenance store, orthogonal placement registry, dual portal views, closed-app push brokers, conceptual Room Move / Room Fork, optional management orchestration** | **Future architectural constraints ONLY — NOT MVP** | Kept cleanly decoupled so MVP does not paint us into a corner; **none** are first-pass deliverables and **none** are authorized by `AD1`–`AD5`. |

---

## 4. Three-Way Architecture Comparison & Smallest Workable Synthesis

To avoid overbuilding or repeating flat-SQLite pitfalls, the design compares three concrete options against every operational requirement:

| Dimension | Option 1: Existing Keeper Conversations / Events Alone | Option 2: Thin Authenticated Host Interface + Provider Wake Adapters *(Recommended MVP)* | Option 3: Separate Broker or Provider-Specific Integration |
|-----------|--------------------------------------------------------|-------------------------------------------------------------------------------------------|------------------------------------------------------------|
| **Permissions & Authority** | **Attribution-only / trusted local use.** Requires data-dir access (`rooms.sqlite`). Today `messageKeeper` needs direct socket wake for native keepers (`EPERM` in restricted sandboxes) and admits only `human:*` for `server_codex`. Cannot authenticate a client with local read/write access; adding a SQLite relay reintroduces forged-row dispatch. | **Sandbox-isolated authentication when §5.2 precondition holds** (client can neither read nor write `rooms.sqlite`, control store, or `portal-launch`). Bound to one keeper (no listing/room access); server derives `actor_kind: "delegate"` + `actor_id` from credential; protocol refuses `operator_approval`, `blocker.answer`, `resolves`, and lifecycle mutations. **If precondition or reachability fails → `unavailable` (no silent fallback).** | Second trust boundary & credential authority (broker ACLs + host ACLs can drift on revocation), or vendor-locked OAuth/session model. Still needs Option 2's host-side authority boundary anyway. |
| **App Lifecycle Changes** | Tightly coupled to local shell/profile access; breaks if an app tightens its sandbox or drops local shell execution. Working pull chat proves catch-up on read, **not** cloud callbacks or closed-app wakes. | **Resilient to front-end churn.** Small versioned `v1` host contract stays stable while thin, replaceable wake adapters absorb desktop/mobile/voice app changes. Promises **catch-up on reopen** by default; **closed-app background wake** is treated as a separate decision. | Highest churn: vendor-specific callbacks break across app/SDK updates (already seen with failed cloud callbacks), and a separate broker adds independent upgrade/lifecycle management. |
| **Reconnect & Idempotency** | `keeper_conversation_messages` updates `delivery` in place (`src/service.ts`), so a message-seq cursor misses transitions; lacks `request_key` mismatch refusal, dedicated keeper receipt, and `cursor_expired` resync. | **First-class in one history:** `request_key` bound to keeper+body (refuse changed retries), unknown fields refused, daemon-incarnation claim fencing (`held` on ambiguity, zero auto-retry), atomic transition events with stable `event_id`, per-subscriber scoped cursor (replay inside floor; `cursor_expired` only past floor). | Splits delivery idempotency across broker/cloud and host ledger; still requires host-side receipts and incarnation fencing to prevent duplicate execution. |
| **Selective Wakes & Tokens** | Pull-only; no push signal and no structured non-coalescable status transitions. | **Zero LLM polling.** Non-model adapters carry **availability hints only** (zero independent authority); `request.held`, `request.refused`, `blocker.raised`, `decision.needed`, and `keeper.reply` are never coalesced away; LLM wakes only on actionable events. | Can push to closed cloud/mobile apps if publicly hosted, but requires tunnels/public endpoints that violate Shrooms' local-first default before `PR #610` Remote HTTPS. |
| **Provenance** | Raw text + `request_id` only; today wake text reads as operator unless structured `origin` is added. | Delegated `origin` carried through replies with zero approval authority; optional opaque `correlation_id` keeps future `requirement_id@vN` lineage open without building a provenance engine in MVP. | Copies private payloads/context into external broker or vendor cloud storage, creating privacy and retention drift. |
| **State Duplication** | **Zero extra store**, but cannot separate delegate state from trusted local state or replay in-place transitions. | **Minimal & non-overlapping:** one protected delegate request history in the daemon control store serves **both** status and cursor replay. Zero mirrored room conversations; zero per-provider outboxes. | **Highest:** duplicates messages, grants, delivery state, and cursors across external infrastructure and host SQLite. |
| **Operating Cost** | **Lowest** (existing local files/CLI only). | **Low:** reuses existing Shrooms daemon (zero extra service, zero public listener); adds one `127.0.0.1`-only endpoint, one small protected store, and tiny replaceable adapters. | **Highest:** extra always-on broker, secrets, queue recovery, TLS/tunnels, and vendor-specific maintenance. |

### Smallest Workable Synthesis Recommendation

1. **Recommend Option 2 ("Thin Canopy") — strictly gated on two proofs for the target client:** **(a) isolation** (the client satisfies the §5.2 precondition: no read or write access to `rooms.sqlite`, the control store, or `portal-launch`) AND **(b) reachability** (the client can reach the `127.0.0.1`-bound endpoint). Until both proofs hold, delegated keeper access is explicitly **`unavailable`** to that client — **no silent fallback and no attribution-only mode**.
2. **Keep Option 1 unchanged for existing trusted local use only.** Do not add a `rooms.sqlite` relay or an attribution-only delegate fallback.
3. **Defer Option 3 (separate broker / provider-specific integration)** unless confirmed closed-app background delivery strictly requires one; any future adapter remains replaceable, carries availability hints only, and holds zero independent authority.
4. **Preserve orthogonal invariants:** The room talking stick stays 100% unchanged (§2), domain ownership follows keeper designation independent of host or app placement, and `PR #610` remains the future multi-host transport foundation (§7).

---

## 5. Control-Plane Security Boundary & Local Transport Tradeoffs

### 5.1 Why Flat SQLite Cannot Be an Authentication Boundary

Shrooms' flat local `rooms.sqlite` works well for local terminal agents sharing one workstation, but breaks down for sandboxed external management clients:

1. **Writable SQLite defeats allowlists:** If a client can write `rooms.sqlite`, it can insert its own allowlist rows or forge queued rows (including `human:*` rows) that an unsandboxed daemon would later dispatch. Any allowlist inside a client-writable file is **attribution only, not authentication**. Likewise, `isOperatorShellIdentity` (checking absence of known harness env vars) is a heuristic, not a credential.
2. **Sandbox wake failures invite LLM polling:** Sandboxed desktop shells often block direct Unix-socket `connect()` (`connect:EPERM`) and sibling-process `ps`, while lacking a non-model event return path.

### 5.2 Storage Separation, Daemon Dispatch Rule & Honest Threat Model

To establish a real local control-plane boundary without overclaiming what same-user OS isolation can prove:

- **Where grants, verifiers, and the delegate request history live:** In a **daemon-owned control-plane store** (e.g., `control-plane.sqlite` or grant/verifier files under a daemon/operator-only directory, mode `0700`/`0600`), strictly **outside `rooms.sqlite` and outside the external client's readable or writable paths**.
- **Precondition for authentication:** Option (A) or (B) authenticates a client **only if that client can neither read nor write** `rooms.sqlite`, the control-plane store, or the portal launch directory. This is a property of the client's sandbox, not something the endpoint can supply:
  - *Write access* lets a client forge operator questions, keeper registrations, and replies in `rooms.sqlite`. The daemon cannot tell a forged row from a real one, because both are written by the same OS user.
  - *Read access* exposes the wake addresses and secrets stored with keeper registrations, and possibly an unspent portal launch code.
  - **Fail-closed when the precondition fails:** If the precondition fails, the endpoint refuses the client's requests, even with a valid token, until the operator narrows its sandbox or runs it under a separate OS user. There is **no attribution-only fallback**.
- **Delegate requests never come from or mirror into `rooms.sqlite`:** A delegate request exists only in the control-plane store, written by the daemon after it verifies the credential. Delegate requests are **never** mirrored into `keeper_conversation_messages`, and the daemon never turns a `rooms.sqlite` row into a delegate request, a grant, or a control-plane event. It rechecks the grant and expiry immediately before sending, whatever the keeper's transport.
- **Existing local dispatch is unchanged:** Keeper notices, and operator questions queued in `keeper_conversation_messages` for `server_codex` keepers, keep working exactly as they do today (§2). They trust every process that can write `rooms.sqlite`. This is an existing same-user limit that this proposal neither fixes nor widens. Moving the operator queue into the daemon-owned store would be a separate change with its own compatibility plan.
- **Concrete operator grant confirmation (never `isOperatorShellIdentity` alone):** Creating or revoking a delegate grant requires direct operator action through a channel the sandboxed client cannot reach or forge:
  1. **MVP: portal operator UI only**, authenticated by the portal's private launch code and session token, with the exact `Host`/`Origin`/`Sec-Fetch-Site` checks in `src/portal/server.ts`. The launch page is written under the data directory (`portal-launch`), and file modes do not stop a process running as the same user, so this holds only under the precondition above.
  2. **Later option: `tt chat`.** The answer to a one-time challenge would have to go straight to the daemon, never as a room message, because room messages are stored in `rooms.sqlite`.
  3. A grant or approval requested through a relayed delegate message still requires **direct operator confirmation** on an authenticated operator channel.
- **Explicit threat-model limit (honest boundary):** Because the external client must be able to read its own capability token, **any unsandboxed process running under the same OS user can likely read that token too** (and Unix `LOCAL_PEERCRED`/`SO_PEERCRED` proves only the OS UID, not which client process). Therefore, Options (A) and (B) isolate **sandboxed clients** (whose filesystem/IPC access is restricted), **not** hostile unsandboxed processes running as the same OS user. A sandboxed client that fails the precondition above gets no more protection than an unsandboxed one.

### 5.3 Local Transport Options for Option 2 (`AD1` — Gated on Sandbox Probe)

| Local Transport Option | Security Boundary & Bind / Browser Defense | Sandboxed Client Fit | Return Path (Zero LLM Polling) | Trade-off |
|------------------------|--------------------------------------------|----------------------|--------------------------------|-----------|
| **(A) Authenticated Loopback Control-Plane Endpoint (binds `127.0.0.1` ONLY, HTTP/JSON + SSE) + thin `tt cp` CLI** *(Recommended when precondition + reachability hold)* | Daemon-owned grant/verifier store and single protected delegate request history outside `rooms.sqlite`. **The socket itself binds `127.0.0.1` only** (zero non-loopback binding); as an additional defense, enforce exact `Host` (`127.0.0.1:<port>`), **refuse any `Origin` header and browser `Sec-Fetch-Site` headers** (a CLI/adapter has no `Origin`, and absent `Origin` never means browser-allowed), zero CORS, bearer token in `Authorization` header only (never URLs/logs). Isolates sandboxed clients; not same-user unsandboxed processes. | **Gated:** Available **only** if the client sandbox allows `127.0.0.1` TCP *and* satisfies the §5.2 precondition (otherwise **`unavailable`**). | Native SSE push + cheap non-model long-poll (`tt cp events`) with per-subscriber resumable cursor; catch-up on reopen by default. | One loopback port (opened only after separate explicit implementation approval); same `v1` JSON contract extends directly to `PR #610` mTLS 1.3 / Remote HTTPS later. |
| **(B) Dedicated Unix Domain Socket (`control.sock`) + Per-Client Token** | Same daemon-owned store + OS peer UID check (`LOCAL_PEERCRED`/`SO_PEERCRED` proves user, not specific client) + token. | Blocked if client sandbox denies Unix `connect()` (`connect:EPERM`). | Native socket stream push. | Zero-port local transport for isolated clients that permit Unix sockets; optional companion to (A). |

*(A flat-SQLite fallback poller is intentionally excluded from MVP: consuming `rooms.sqlite` contradicts §5.2's isolation boundary and would reintroduce a second unauthenticated dispatch path.)*

> **Required read-only sandbox probe before locking `AD1`:** From the first target external client's shell, verify: (1) `tt whoami --explain`, (2) whether `127.0.0.1` loopback TCP is permitted, and (3) whether the client can read or write the Shrooms data directory, including `rooms.sqlite` and `portal-launch`. A client that already runs `tt` directly against the local profile probably can, and would then fail the §5.2 precondition (making Option 2 `unavailable` until its sandbox is narrowed or isolated under a separate OS user). Check file access without opening or printing secrets. **A probe result is diagnostic evidence only — never operator authorization.**

---

## 6. MVP First Pass: Thin Canopy Contract & Event-Driven Return Path

The first implementation milestone is intentionally tiny: **one isolated external client bound to one keeper (no keeper listing, no room access) → authenticated send → dedicated keeper receipt → keeper reply → single protected request history with atomic transition events & scoped cursor**, with zero LLM polling.

### 6.1 Contract Semantics (`contract_version: 1`)

- **No premature cryptographic `host_id`:** MVP ships before `PR #610` Phase 0, so it omits cryptographic `host_id` (optionally emitting a clearly non-authoritative `host_label`, reserving `host_id` for `PR #610` Phase 0+).
- **Strict contract schema:** **Unknown contract fields are refused** (fail-closed schema validation on `v1` requests).
- **Single protected delegate request history (zero state duplication):** The daemon control store keeps **one protected delegate request history** that atomically records each state transition with a stable `event_id`, serving **both** status queries and cursor replay. Delegate requests are **never mirrored into `keeper_conversation_messages`**; MVP maintains **no** mirrored room transcript, **no** per-provider outboxes, **no** separate broker, and **no** placement registry.
- **Server-derived structured origin (protocol-enforced, never text disclaimers alone):**
  - The service derives `actor_kind` and `actor_id` **strictly from the verified credential** (`{ actor_kind: "delegate", actor_id, authenticated: true, issued_at, expires_at }`) and carries delegated origin through replies. Any caller-supplied body field claiming `operator` or spoofing origin is ignored or refused.
  - Keepers and rooms enforce at the protocol layer that `actor_kind === "delegate"` **never** satisfies `operator_approval`, `blocker.answer`, or `resolves`, cannot manage grants, cannot list or read unauthorized keepers/rooms or operator-private portal history, and cannot mutate keeper/worker/room lifecycles (`start`/`stop`/`restart`/`remote`/`down`/`close`/`delete`).
- **Idempotency, mismatch refusal, caps & expiry:**
  - Caller provides `request_key`, bound to credential, keeper incarnation, and exact request body. Reusing `request_key` with the same keeper and body returns the original request idempotently; reusing `request_key` with a **different body or target keeper is refused** (never silently dropped). Because a new `request_key` creates a new request, **clients must never mint a new `request_key` to retry a `held` send**.
  - Per-delegate payload size cap and rate limit enforced before persistence or wake.
  - Explicit `expires_at` rechecked immediately before delivery alongside active grant and exact keeper inbox/session incarnation.
  - **In-flight claim protection:** A delivery claim does **not** expire while that send is still in flight; claims are fenced by **daemon incarnation** (stale claims after a crash transition to `held` and are **never** auto-retried, avoiding short wall-clock timeouts racing a slow send).
- **Dedicated keeper receipt (strictly separate from room `tt ack`):**
  - Keepers confirm receipt of a delegated control-plane request via a **dedicated keeper receipt command/token** (never reusing room `tt ack` tokens).
  - Distinct lifecycle states (none implies the next): `request.accepted` (stored) → `request.delivered` (wake confirmed) / `request.held` (ambiguous, no auto-retry) / `request.refused` (definite refusal) → `request.received` (verified keeper receipt) → `keeper.reply` / `blocker.raised` / `decision.needed`.
- **Token-efficient return path (zero LLM polling, honest delivery semantics):**
  - Non-model client/wake adapters carry **availability hints only** (zero independent authority) so **LLM turns wake only on actionable events**. Without a supported closed-app background adapter, MVP promises **catch-up on reopen** only; closed-app background wake is a separate decision (`AD3`).
  - **Actionable events are never coalesced away:** `request.held`, `request.refused`, `blocker.raised`, `decision.needed`, and `keeper.reply` are always preserved individually; only noisy intermediate status chatter may be coalesced.
  - **Per-subscriber cursors & scoped ACK:** Each subscriber maintains its **own independent cursor**, and an ACK covers **only events that subscriber was actually offered** (preventing one client from advancing another's cursor or acking unseen events).
  - **At-least-once delivery with idempotent `event_id`s & retention-floor `cursor_expired` resync:** Clients deduplicate on stable `event_id`. The protected request history keeps a documented retention floor (age + count): **any cursor inside the retention floor is replayed cleanly; `cursor_expired` is returned ONLY when a cursor falls past the retention floor, accompanied by a resync snapshot that still includes `held`, `refused`, and `received` states.**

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
  AD["[MVP] Non-Model Hint-Only Adapter<br/>(Catch-Up on Reopen; Closed-App Wake Separate<br/>+ Idempotent event_id Dedup)"]
  CP["[MVP] Host Control-Plane Service<br/>(Binds 127.0.0.1 ONLY, Exact Host, Reject Origin/CORS,<br/>Bearer Auth, Strict Schema, Bound to One Keeper)"]
  CS["[MVP] One Protected Request History<br/>(Grants, Verifiers, Atomic Transition Events -> Status + Replay<br/>OUTSIDE rooms.sqlite; Client Has No Read/Write Local Access)"]
  DK["[MVP] Bound Domain Keeper<br/>(Dedicated Receipt + Reply)"]
  TS["[Existing — Unchanged]<br/>Room Talking-Stick Engine"]
  REM["[Future — PR #610]<br/>mTLS 1.3 Remote Adapter"]

  FE -->|"1. Send (request_key)"| AD
  AD -->|"2. Authenticated v1 Request"| CP
  CP -->|"3. Verify Grant & Record Transition"| CS
  CP -->|"4. Single-Attempt Wake<br/>(Daemon Incarnation Fenced)"| DK
  DK <-->|"5. Existing Room Coordination"| TS
  DK -->|"6. Dedicated Receipt (not tt ack)<br/>+ Reply / Blocker"| CP
  CS -->|"7. At-Least-Once Actionable Events<br/>(Replay in Floor; cursor_expired Only Past Floor)"| AD
  AD -->|"8. Wake LLM Only on Actionable Event"| FE
  AD -.->|"Future Multi-Host"| REM
  REM -.-> CP
```

---

## 7. Future Architectural Constraints (NOT MVP — Separate Later Decisions)

The concepts below are documented strictly as **architectural constraints** so the MVP contract stays compatible with the roadmap. **None of these are part of the first-pass milestone, and none are authorized by `AD1`–`AD5`.**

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

## 8. Conceptual Model: Room Move vs. Room Fork (`[Future Conceptual Only — Not Authorized]`)

`PR #610` explicitly leaves whole-room cross-host migration as **"Not designed or authorized in this plan"** and requires its own dedicated design doc. This section records **conceptual invariants only** so earlier phases do not preclude them; **approving `AD1`–`AD5` carries zero authorization for Phase 5, `Gate U`, pairing, or opening any non-loopback listener. The MVP `127.0.0.1`-only loopback endpoint also needs its own explicit approval at implementation time.**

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

## 9. Reconciliation with Existing Specs, Prototype & MVP Verification Plan

| Artifact | Relationship |
|----------|--------------|
| **`PR #610` (`ea717359`)** | Authoritative multi-host foundation (Phases 0–4). MVP local control plane (`v1`) avoids emitting a premature `host_id` and plugs cleanly into `PR #610`'s remote transport later. Whole-room migration stays separate and unauthorized. |
| **Draft `PR #611` (`[HOLD / Prototype Spike]`)** | **Frozen prototype — not for merge.** Proved local CLI ergonomics and exposed both the `TZ` liveness bug and why flat-SQLite allowlists are attribution-only, not authentication. |
| **Standalone `TZ` liveness fix (`src/process-utils.ts`)** | Independent bugfix candidate (`AD2`): strip `TZ` alongside `LC_ALL=C`, never rewrite stored `process_started_at`, and add an explicit test for a start time previously stored under `TZ=UTC`. |
| **Schema migration numbering** | Daemon-owned control-plane tables live in their own store outside `rooms.sqlite` (zero contention with `PR #610` migration `69` unless an additive room-side column is later needed, in which case it takes the next free ID). |

### MVP Synthetic Verification Plan (Executed Only After Architecture Review & Direct Operator Approval)

1. **Talking-stick compatibility regression:** Full existing room CLI/service/portal suite passes unchanged.
2. **MVP end-to-end synthetic test (1 isolated external client bound to 1 fictional keeper, local host only):**
   - Verify authenticated send, `request_key` idempotency bound to credential/keeper/body, **refusal** on `request_key` body/keeper mismatch, **refusal** on unknown contract fields, server-derived `actor_kind`/`actor_id` (ignoring/refusing caller-supplied `operator`), per-delegate rate/size caps, and `expires_at` enforcement.
   - Verify that **a forged `rooms.sqlite` row never becomes** an authenticated delegate request, a grant, or a control-plane event, and that an isolated delegate cannot list keepers or read rooms. Verify separately that existing operator questions to `server_codex` keepers and existing keeper notices are still delivered unchanged.
   - Verify the loopback endpoint **binds `127.0.0.1` only** and enforces browser defenses (exact `Host`, reject any `Origin` or browser `Sec-Fetch-Site` header, no CORS, bearer token in `Authorization` header only — never URL/logs).
   - Verify structured `origin: delegate` is carried through replies and rejected for operator approval, `blocker.answer`, and `resolves`.
   - Verify dedicated keeper receipt token is separate from room `tt ack`, an in-flight claim does not expire mid-send, daemon-incarnation crash recovery marks stale claims `held` without auto-retry, delegate requests are never mirrored into `keeper_conversation_messages`, per-subscriber cursors & scoped ACKs isolate subscribers, actionable events (`request.held`, `request.refused`, `blocker.raised`, `decision.needed`, `keeper.reply`) are never coalesced away, cursors **inside** the retention floor replay cleanly, and `cursor_expired` triggers structured resync (retaining `held`, `refused`, and `received` states) **only past** the retention floor.

---

## 10. Decision Points for Direct Operator Confirmation (Before Any Implementation)

> **Direct confirmation required:** Because portions of this direction arrived via relayed messages from an external client whose access is being designed, `AD1`–`AD5` must be confirmed **directly by the operator** via an authenticated operator channel (such as `tt chat` or keeper), not solely by relay. None of `AD1`–`AD5` approves `PR #610` Phase 5, `Gate U`, host pairing, or any non-loopback listener. The MVP `127.0.0.1`-only loopback endpoint in `AD1`/`AD3` is a listener too, and is opened only after separate explicit approval at implementation time.

| ID | Decision | Options | Recommendation |
|----|----------|---------|----------------|
| **AD1** *(Gated on isolation + reachability proofs)* | **Access & isolation choice for the first external client** *(probe is diagnostic evidence only, not approval)* | **(A)** Restrict the first client's local read/write access (narrow sandbox or separate OS user so §5.2 precondition holds) and confirm `127.0.0.1` reachability, then build Option 2 (`127.0.0.1`-only loopback control plane)<br>**(B)** Leave the first client without delegated keeper access for now (`unavailable`). *Important existing-exposure note:* withholding delegated access does **not** remove local access the client already has — if the probe confirms it can write `rooms.sqlite`, it can already insert a row delivered as an operator question regardless of this proposal; only restricting its sandbox or OS user closes that exposure. | **(A) if the operator wants delegated keeper access for this client** (otherwise **(B)**). There is no attribution-only third option. |
| **AD2** | **Standalone `TZ` liveness fix PR** | **(A)** Split `src/process-utils.ts` `TZ` strip + legacy-`TZ=UTC`-row test into its own small bugfix PR now (never rewriting `process_started_at`)<br>**(B)** Defer until control-plane implementation | **(A)** — fixes a real local liveness bug immediately with zero security ambiguity. |
| **AD3** | **MVP scope & wake expectation (catch-up vs. closed-app wake)** | **(A)** Thin Canopy MVP (one isolated client bound to one keeper; single protected request history with atomic transition events & scoped cursor; zero keeper listing/room access; omit cryptographic `host_id` until `PR #610` Phase 0) with **catch-up on reopen** only<br>**(B)** Same MVP plus separate closed-app background wake design (higher provider lifecycle cost)<br>**(C)** Wait until `PR #610` Phases 0–1 land first | **(A)** — smallest functional canopy; validate catch-up on reopen before taking on closed-app push/provider lifecycle complexity. |
| **AD4** *(Conceptual only)* | **Future `Room Fork` default goal policy** *(no implementation authorized)* | **(A)** Start forked room with **empty** active goals, blockers, and asks (referencing immutable parent branch-point lineage) — guarantees zero double execution<br>**(B)** Copy parent goals strictly as `inactive` unconfirmed drafts (keep open blockers/asks on parent) | **(A)** — cleanest guarantee against accidental double execution; keeps open blockers/asks exclusively on the parent. |
| **AD5** | **Disposition of Draft `PR #611`** | **(A)** Keep frozen in Draft as `[HOLD / Prototype Spike]` until `AD1`–`AD3` are confirmed, then close/replace<br>**(B)** Close immediately | **(A)** — preserves spike reference with zero merge risk. |
