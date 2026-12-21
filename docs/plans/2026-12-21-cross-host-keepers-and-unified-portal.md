# Architecture Plan: One-Host Rooms, Flexible Cross-Host Keepers, and Unified Portal

- **Status:** Draft architecture plan — **planning only** (no cross-host implementation, pairing, listener, LAN advertisement, or live configuration in this document)
- **Baseline:** Shrooms `v0.52.0` / `master` `b5401f6d` (`rooms.sqlite` migration `68`, `server.sqlite` migration `21`, `PORTAL_API = 1`, `MAP_LAYOUT_VERSION = 1`). Legacy target reference: `v0.51.6` (`rooms.sqlite` migration `61`, `server.sqlite` migration `14`).
- **Lead Architect:** Agy (Antigravity, Gemini Neon High)
- **Independent Reviewer:** Claude (Claude Opus)
- **Failure-Scenario Audit:** Grok

---

## 1. Executive Summary & Core Invariants

Shrooms today (`v0.52.0`) operates cleanly on a single machine: `rooms.sqlite` is the local room ledger, `server.sqlite` manages local headless workers and server-run keepers, `os.hostname()` acts as a plain-text `host_id`, and `src/map-world.ts` places rooms onto persistent Orrery patches keyed by keeper (`keeper:<inbox_id>` or `unassigned`).

This plan extends Shrooms across multiple machines **without introducing distributed database replication, multi-master writes, or network-provider lock-in**. It preserves single-host simplicity as a first-class invariant while adding:

1. **One-host authoritative rooms** — Every room belongs to exactly one host and writes strictly to that host's local `rooms.sqlite`.
2. **Flexible cross-host keepers** — A keeper running on Host A can supervise rooms owned by Host B over an authenticated, encrypted, room-scoped peer link without relocating the room or weakening delivery/ambiguity guarantees.
3. **Unified portal & host terrain** — A local portal (Orrery, Lens, and `tt chat` TUI views) aggregates the local host and explicitly authorized slices from paired peer hosts. Room physical location is anchored to **host terrain**, while keeper grouping and cross-host routing are rendered as a separate visual and semantic layer.

### Non-Negotiable Invariants

| # | Invariant | Concrete Enforcement |
|---|-----------|----------------------|
| I1 | **Single-host room authority** | Every room has exactly one authoritative `host_id`. All room mutations execute locally in that host's `rooms.sqlite`. No dual-write, no SQLite-over-network-FS, no live-room mirroring. |
| I2 | **Keeper-free local use preserved** | A one-host room with zero keepers, zero paired peers, and no worker server still opens, reads, writes, and renders in the local portal. Offline peers, absent skill files, or a stale lock without `server.sqlite` never turn local rooms into `"server stopped"` or block local use. |
| I3 | **Pairing is identity, not authorization** | Pairing two hosts proves cryptographic host identity only; it grants **zero** room read, write, keeper, or worker-control permissions by default. |
| I4 | **Fail closed on ambiguity or skew** | Unknown peers, uncorroborated/duplicate host owners, half-recorded pairs, cipher/handshake failures, mid-turn key rotation, schema ledger mismatches, and ambiguous cross-host sends all fail closed — never degrade to plaintext, partial snapshot application, or automatic retry. |
| I5 | **Authoritative-host clock owns leases** | `claim_expires_at`, heartbeat silence grace (`2 * heartbeatIntervalMs`), and stick takeover are evaluated exclusively on the room's authoritative host using its own clock. Remote clock skew cannot expire a live claim early or extend a dead one. |
| I6 | **Single named owner per side effect** | The stick, a deploy, a restart, a legacy-host upgrade, a pairing commit, and (in a future phase) a room migration each have exactly one named owner. |
| I7 | **Whole-room migration is deferred** | Moving an authoritative room from Host A to Host B is explicitly out of scope for this plan and tracked as a separate later phase. Nothing in this plan copies a live writable room onto a second host. |
| I8 | **Matching paths never merge room identities** | Identical `canonical_path` values on two hosts are distinct `(host_id, room_id)` identities (for example, four matching project paths across two hosts remain eight distinct `room_id`s). Path matching never merges, retargets, overwrites, or absorbs sibling rooms. |
| I9 | **Reversible transition, no fleet migration** | Only reversible pairing, unilateral grant, and transient portal-view state are introduced. Copied databases, rewritten `room_id`s, rebound workers, and fleet migration are forbidden. Unreachable keeper registrations and stopped workers stay untouched. Unpairing returns both hosts to full independent local operation with nothing left listening. |

### Explicit Non-Goals (This Plan & All Phases Covered Here)

- Multi-master room replication or CRDT event merging across hosts.
- Running `rooms.sqlite` or `server.sqlite` on NFS, SMB/CIFS, SSHFS, WebDAV, or cloud-synced directories.
- Whole-room live migration between hosts (deferred to a dedicated later plan once cross-host identity, transport, and authorization are proven in production).
- Automatic trust of hosts discovered on a LAN or inside a VPN/Tailscale tailnet.
- Creating listeners, pairing tokens, LAN advertisements, or live configuration changes during this planning round.

---

## 2. Host Identity, Anti-Clone, and Anti-Replay Model

### 2.1 Separating Cryptographic `host_id` from Display Name

In `v0.52.0`, `src/service.ts` initializes `this.hostId = options.hostId ?? os.hostname()`, and `src/identity.ts` mirrors that string across `room_members`, `keeper_inboxes`, `native_wake_endpoints`, and delivery tables. A hostname is mutable, collides across LANs/containers, and cannot prove host identity.

Under this plan:

- **`host_id` (immutable cryptographic identity):** Derived from a per-data-dir **Ed25519** identity keypair generated once on first initialization (`host:<hex(sha256("shrooms-host-v1:" || ed25519_pub))[0..32]>`).
- **`host_display_name` & network addresses (mutable hints, never identity or authorization):** `os.hostname()`, mDNS names (`*.local`), DNS names, and IP:port endpoints are purely display labels or transport address hints. A renamed host, a changed IP/port, or a second machine answering the same `.local` hostname fails pinned Ed25519 / mTLS static-key verification immediately and can **never** inherit another host's rooms, grants, or workers.
- **Transport certificate / key:** Under the recommended mutual TLS 1.3 (`node:tls`) transport (§7.1, Decision D1), each host holds a self-signed X.509 certificate wrapping its Ed25519 identity key (pinned directly by SPKI / raw Ed25519 public key hash, with zero CA hierarchy); if Noise is chosen instead, each host additionally signs a static X25519 key with its Ed25519 identity key.
- **Local storage:**
  - `${dataDir}/host-identity.json` (mode `0600` on POSIX, ACL-restricted on Windows): stores the Ed25519 private key (or OS keychain handle when enabled), self-signed pinned cert (or signed X25519 key if Noise is selected), `host_id`, `host_key_epoch`, and the **host environment binding fingerprint**.
  - `rooms.sqlite` tables `host_identity` (singleton row `id = 1`: public `host_id`, Ed25519 public key, `db_instance_id` minted at DB creation), `host_incarnations` (append-only hash-chained boot journal), and `host_security_log` (append-only hash-chained security-state journal, §2.2).
- **Single-host compatibility & downgrade safety (B2):**
  - Phase 0 **never rewrites existing local `host_id` strings** in `room_members.harness_host_id`, `keeper_inboxes.host_id`, `native_wake_endpoints.host_id`, or delivery tables. Local single-host records keep using the local host's `os.hostname()` string (mapped locally via `host_identity`), while cryptographic `host_id` values live exclusively in additive cross-host tables and columns (`host_identity`, `peers`, `peer_grants`, `peer_keeper` routes). Thus even an emergency downgrade to `v0.52.0` on a Phase 0 DB never misclassifies local members or keepers as foreign hosts.
  - Legacy hostname strings are **never** accepted as peer identities over the network.
  - Starting in Phase 0, `migrate()` in both `src/db.ts` and `src/server/state.ts` adds a **forward-schema refusal guard**: if `MAX(schema_migrations.id) > BINARY_MAX_MIGRATION_ID`, opening the database fails closed with `database_newer_than_binary` instead of silently ignoring unknown newer migrations.

### 2.2 Detecting Copied Data Directories, Restored Backups, and Duplicate Owners

A copied `${dataDir}`, a restored VM/Time Machine snapshot, or a second process reusing the same display name is **not** the original host (Failure Scenario #3).

1. **Local clone binding (pre-network check):**
   - `host-identity.json` records a non-secret **host binding tuple** captured at creation/rekey: `{ canonical_data_dir_hash, fs_volume_uuid_or_dev, os_machine_id_hash }` (using macOS `IOPlatformUUID`, Linux `/etc/machine-id`, Windows `MachineGuid`, hashed locally with a per-install salt so raw hardware IDs never leave the machine).
   - At startup of any peer-capable service (or `tt peer` / remote listener), Shrooms verifies the live environment binding against `host-identity.json` and `rooms.sqlite.host_identity.db_instance_id`.
   - If the data directory was copied to another path, volume, or machine (binding mismatch), **all peer links, remote listeners, and cross-host keeper routes refuse to start (`host_identity_clone_detected`)**. Local single-host read/write of existing rooms remains available only with an explicit warning, or operator runs `tt host rekey` to mint a fresh `host_id` and invalidate stale pairings.
   - Note: Moving a local directory intentionally on the same machine requires explicit `tt host rebind --confirm` (offline, never automatic).
2. **Hash-chained incarnation & security-state logs (network-level clone & backup-restore detection):**
   - Simply comparing raw counters (`incarnation_seq < last_seen` or `security_state_seq < last_seen`) is insufficient: a restored backup taken at incarnation `40` that boots three times offline reaches `43 > 42`, an equal `seq = 42` with a different `incarnation_id` would pass unless both instances were simultaneously online, and a backup taken inside incarnation `42` at security state `100` that makes six local changes after restore reaches `106 > 105` — allowing a revoked grant or dropped receipt to silently vanish.
   - To close **all** of these cases, each host maintains two append-only hash-chained journals in `rooms.sqlite`:
     1. **Boot journal (`host_incarnations`):**
        `host_incarnations(seq INTEGER PRIMARY KEY, incarnation_id TEXT NOT NULL UNIQUE, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, started_at TEXT NOT NULL)`,
        where `entry_hash = sha256("shrooms-incarnation-v1:" || prev_hash || seq || incarnation_id || host_id || db_instance_id)`.
        On every daemon boot, before opening any peer socket, the host appends `(seq = last_seq + 1, fresh UUIDv4 incarnation_id, prev_hash, entry_hash)` in an immediate transaction.
     2. **Security-state journal (`host_security_log`):**
        `host_security_log(seq INTEGER PRIMARY KEY, prev_state_hash TEXT NOT NULL, state_hash TEXT NOT NULL, change_kind TEXT NOT NULL, change_digest TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
        where `state_hash = sha256("shrooms-secstate-v1:" || prev_state_hash || seq || change_kind || change_digest || host_id || db_instance_id)`.
        Every pairing transition, `peer_grants` create/edit/rotation/revocation, `peer_rpc_receipts` commit/tombstone, and `peer_rpc_receipt_watermarks` advance appends a row to `host_security_log` inside the **exact same `BEGIN IMMEDIATE` transaction**.
   - Each peer persists the latest verified checkpoint `(last_seq, last_incarnation_id, last_entry_hash, last_sec_seq, last_sec_state_hash, db_instance_id)` for every paired `host_id`, advancing `(last_sec_seq, last_sec_state_hash)` whenever a newer verified chain segment is observed in `PeerHello` or signed RPC replies.
   - During every authenticated handshake (after transport authentication completes), the peer sends its stored checkpoint as a continuity challenge, and the host **must prove both**:
     - `(last_seq, last_incarnation_id, last_entry_hash)` is an ancestor in its `host_incarnations` chain (either matching its current tip or returning the hash-chained entries `[last_seq .. current_seq]` signed by its Ed25519 key), **and**
     - `(last_sec_seq, last_sec_state_hash)` is an exact ancestor in its `host_security_log` chain (matching the exact `state_hash` at `last_sec_seq` and linking cleanly to its current tip `(current_sec_seq, current_sec_state_hash)`).
   - **Explicit limit (unobserved offline changes):** Any local security change that a peer **never observed** before a backup restore (such as a grant revocation performed while that peer was offline) cannot be detected by that peer from its older checkpoint alone. Consequently, the backup-restore procedure (§10.4) **mandates unpairing every peer locally before the peer listener or any peer link starts on a restored backup**.
   - **Fail-closed triggers on any peer:**
     - **Restored backup rollback across incarnations (even after offline boots) or equal-seq fork:** The host cannot produce a valid `host_incarnations` chain passing through `(last_seq, last_incarnation_id, last_entry_hash)`, or presents a lower `seq`, divergent `incarnation_id` at `last_seq`, or mismatched `db_instance_id` → link quarantined (`peer_history_fork_detected`).
     - **Same-incarnation backup rollback (even after local changes overtake `last_sec_seq` and/or rebooting):** The host cannot prove `(last_sec_seq, last_sec_state_hash)` is an exact ancestor in `host_security_log` → link quarantined (`peer_state_rollback_detected`).
     - **Simultaneous clone / split-identity:** Two live connections claim the same `host_id` with different `incarnation_id`s or conflicting chain tips → both connections terminated and peer quarantined (`duplicate_host_incarnation`).
     - **Corroborated owner cardinality (mirroring `src/portal/foreign-hosted.ts`):** Any operation that resolves a host or cross-host owner requires **exactly one** corroborated live owner proof (matching `host_id`, Ed25519 signature, `incarnation_id`, and verified process/session proof). **Zero** corroborated owners and **more than one** corroborated owner both fail closed with distinct diagnostic codes (`owner_uncorroborated`, `owner_ambiguous`).
3. **Shared network filesystem prohibition:**
   - Extend `assertLocalFilesystem` in `src/db.ts` (currently checking `nfs`, `smbfs`, `cifs`) to also reject `afpfs`, `webdav`, `fuse.sshfs`, `prl_fs`, `vboxsf`, and `9p` for both `rooms.sqlite` and `server.sqlite`.
   - Neither `rooms.sqlite` nor `server.sqlite` is ever opened across a network mount.

---

## 3. One-Host Room Authority, Stick/Lease Semantics, and Delivery

### 3.1 Room Ownership & Write Path

- Every row in `path_rooms` belongs implicitly to the local host (`authoritative_host_id = local host_id`).
- Local CLI commands (`tt msg send`, `tt claim`, `tt release`, `tt goal`, `tt blocker`, `tt ack`) on the authoritative host keep their exact synchronous SQLite path with zero network dependency.
- A remote peer (e.g., a cross-host keeper or an authorized remote portal write action) **never** writes directly to a local replica. It sends a signed, encrypted RPC over the peer link to the room's authoritative host, which validates authorization, executes the single SQLite transaction locally, and returns the committed `event_seq` / receipt.

#### 3.1.1 Overlapping Workspace Paths & Sibling-Room Isolation

Two machines frequently check out the same repositories at identical filesystem paths (for example, four projects checked out at matching paths on both Host A and Host B). Those are **eight distinct rooms with eight distinct `room_id`s** — never four shared rooms:

- **Composite remote identity:** Every cross-host reference (portal snapshots, Orrery world slots, `tt chat` room picker, keeper routing, and `peer_grants`) keys rooms strictly by `(authoritative_host_id, room_id)`, never by `canonical_path` or short directory name alone.
- **No path-based merge or retarget:** Receiving a remote room snapshot whose `canonical_path` equals a local room's `canonical_path` never merges timelines, rewrites either `room_id`, retargets local workers, or overwrites local room metadata. Path-based CLI commands (`tt room brief`, `tt msg send`, `tt claim`, `tt room ensure` run inside a local workspace directory) **always resolve strictly to the local host's room** and never pick or fall back to a remote room with the same `canonical_path`. Remote rooms are targeted only via explicit `(host_id, room_id)` or `--host` addressing, and UI/CLI disambiguate matching short names with host provenance (`<room_name> @ <host_display_name>`).
- **No sibling absorption:** Authorizing cross-host access for one room (such as a single coordination project) never automatically grants, hides, or absorbs sibling rooms on either host even when their paths match. Every room remains independent unless explicitly granted by `(host_id, room_id)`.

### 3.2 Stick Leases, Liveness, and Clock Skew Immunity

To eliminate split-brain writes and clock-skew bugs (Failure Scenario #2):

- **Authoritative-host clock only:** When a claim is created or renewed, the authoritative host records `claim_expires_at` using its own wall clock AND tracks remaining lease duration using its own monotonic clock (`process.hrtime.bigint()`) while the daemon stays up (reconciling against persisted authoritative `claim_expires_at` only across a local restart).
- **No peer clock trust:** Peer messages may include informational sender timestamps, but the authoritative host **never** computes `claim_expires_at`, grace windows, or overdue durations from a peer's clock. A peer whose clock is +1 hour or -1 hour skewed cannot expire a live lease early or extend a dead lease past the authoritative host's expiry.
- **Preserved liveness semantics:**
  - `recipient_gone` remains strictly a **diagnostic label** — never a takeover trigger.
  - Takeover remains strictly gated on `claim_expires_at` expiring on the authoritative host.
  - A momentary `gone` reading or transient peer disconnect (inside the `2 * heartbeatIntervalMs` silence grace) never voids an active lease.
- **Partition behavior:**
  - During a network partition between Host A (keeper or remote portal) and Host B (authoritative room host), **only Host B can accept writes for Host B's rooms**. Host A shows Host B's rooms as `peer_unreachable` (stale read-only snapshot clearly badged with `last_synced_at`) and refuses all writes/claims/takeovers for Host B's rooms. Two hosts can never accept writes for the same room.

### 3.3 Cross-Host Delivery & Ambiguity Contract

Cross-host delivery reuses and extends the exact tri-state delivery contract established in `src/native-wake.ts`:

```text
delivered  — Peer returned a signed, epoch-bound, request-ID-matched receipt proving durable enqueue/commit.
failed     — Authoritative pre-send refusal (peer offline, unauthorized, schema mismatch, key epoch mismatch before wire send)
             or signed peer rejection proving the payload was NOT applied.
ambiguous  — Bytes were transmitted on the wire, then the connection dropped, timed out, or rotated key epochs
             before a signed receipt arrived.
```

- **Zero automatic retry on `ambiguous` (Failure Scenario #8):** An ambiguous cross-host send (keeper notice, visitor reply, remote operator message, or blocker resolution) is **never automatically retried** and **never falls back** to an alternate transport. It is persisted in `ambiguous` state with its idempotency key (`delivery_id` / `request_id`), surfaced in `tt room brief`, `tt chat`, and Portal Needs (`held_delivery`), and requires explicit reconciliation (reading back the peer's durable receipt ledger by `delivery_id` once reconnected, or explicit operator/keeper resolution).
- **Definitive idempotency & receipt reconciliation on receiver:**
  - Every mutating cross-host RPC carries a unique `(peer_host_id, request_id, client_seq)` where `client_seq` is a monotonic per-peer request sequence persisted on the sender before wire transmission.
  - **Same-transaction commit receipt & pruned-sequence execute guard:** Inside the **exact same `BEGIN IMMEDIATE` SQLite transaction** as the room mutation or keeper enqueue, the receiver:
    1. Checks `peer_rpc_receipt_watermarks`: if `client_seq <= pruned_through_seq`, **refuses execution immediately (`request_pruned_seq_refused`)** so a late copy of a pruned committed receipt can never execute a second time.
    2. Checks `peer_rpc_receipts(peer_host_id, request_id)`: if `status = 'committed'`, returns the original receipt without re-executing; if `status = 'aborted_by_probe'`, refuses (`request_tombstoned_by_probe`).
    3. Executes the mutation, inserts `(peer_host_id, request_id, client_seq, key_epoch, status = 'committed', committed_seq, created_at)`, and appends the corresponding entry to `host_security_log`.
  - **Retention watermark for bounded pruning:** Whenever old receipts are pruned (e.g., older than 30 days), the receiver atomically advances `peer_rpc_receipt_watermarks(peer_host_id PRIMARY KEY, pruned_through_seq INTEGER NOT NULL)` and appends to `host_security_log`.
  - **Atomic tombstone on `rpc.receipt_status(request_id, client_seq)` probe:**
    1. Executed inside `BEGIN IMMEDIATE` (strictly serializing against any in-flight mutation transaction — eliminating the "still executing" race).
    2. If a row exists with `status = 'committed'` → returns `{ state: "committed", committed_seq }`.
    3. If a row exists with `status = 'aborted_by_probe'` → returns `{ state: "never_landed_tombstoned" }`.
    4. If no row exists and `client_seq <= pruned_through_seq` → returns `{ state: "unknown_pruned" }`. **`unknown_pruned` stays unresolved for the automatic sender:** the sender must **never** auto-retry it and must **never** mint a fresh `request_id` for that same mutation (an operator may still choose to send a new message manually after inspecting the room).
    5. Otherwise (within retention window and absent) → atomically inserts `(peer_host_id, request_id, client_seq, status = 'aborted_by_probe')`, appends to `host_security_log`, and returns `{ state: "never_landed_tombstoned" }`. Any late-arriving copy of that RPC hits the tombstone row and is **refused (`request_tombstoned_by_probe`)** without executing.

---

## 4. Flexible Cross-Host Keepers

### 4.1 Topology

A keeper may reside on:
- **Same host as the room (existing v0.52.0 path):** Unchanged local `claude_inbox`, `server_codex`, or external session transport.
- **Different paired host (`cross_host_keeper`):**
  - Example: Host A (`workstation-a`) runs a keeper (either a server-run Claude/Codex keeper or an operator-managed keeper session).
  - Host B (`build-box-b`) owns Room R (its authoritative `rooms.sqlite` lives on Host B).
  - Host B assigns Room R's keeper to `(peer_host_id = Host A, keeper_inbox_ref = <opaque public ref>)` backed by an explicit `room:keeper` grant on Host B for Host A.

### 4.2 Registration & Binding

- Just as `src/keeper-link.ts` binds a local keeper strictly by `(host_id, transport, harness_session_id, pid, process_started_at)` rather than display alias, a cross-host keeper binding on Room Host B records:
  - `keeper_host_id` (cryptographic `host_id` of Host A)
  - `keeper_public_id` (opaque stable ID exposed by Host A — never raw local `inbox_id` or local socket secrets)
  - `grant_id` (referencing an active `room:keeper` grant in Host B's `peer_grants`)
  - `designation_epoch` (preserving existing `room_keepers.designation_epoch` fencing from migration 67)
- Host A's local daemon bridges the cross-host route to Host A's local keeper process using Host A's existing local `keeper-link.ts` / `room-bridge.ts` corroboration. Host B never sees Host A's local PIDs, sockets, or local harness secrets.

### 4.3 Message, Blocker, and Reply Flow

1. **Room → Keeper (Host B → Host A):**
   - When Room R on Host B emits a keeper notice, blocker escalation, overdue blocker check, or room-idle check, Host B records a `keeper_deliveries` row with `transport = 'peer_keeper'` and `host_id = Host A`.
   - Host B invokes `peer.keeper.deliver` over the encrypted peer link with `{ delivery_id, room_id, room_host_id, event_seq, designation_epoch, grant_id, key_epoch, payload }`.
   - Host A verifies grant/epoch, corroborates that **exactly one** live local keeper session matches `keeper_public_id`, enqueues the notice locally (using Host A's existing `keeper_deliveries` / native wake pipeline), and returns a signed receipt `{ delivery_id, status: "queued" | "woken" | "failed" | "ambiguous", keeper_incarnation }`.
   - If the link drops before receipt, Host B marks the delivery `ambiguous` — never auto-retried, never silently dropped.
2. **Keeper → Room (Host A → Host B):**
   - When the keeper on Host A runs `tt room ask`, `tt room send`, `tt room brief`, or `tt msg reply` targeting a remote room (`--host <host_label>` or room alias disambiguated by `room_id`), Host A routes the command over the peer link as `peer.room.command` carrying `{ request_id, room_id, grant_id, key_epoch, actor_proof, command }`.
   - Host B validates `room:keeper` authorization, checks `designation_epoch`, executes the command against Host B's local `rooms.sqlite`, and returns the signed commit receipt (`event_seq`).
   - All existing keeper safety rules remain enforced on Host B: no bypassing `room_blockers`, no mutating rooms outside `grant_id`, and `keeper_notice_reviews` / `keeper_blocker_waits` remain stored authoritatively on Host B.
3. **Keeper-free local rooms unaffected:**
   - Assigning or removing a cross-host keeper never changes Room R's authoritative host, local CLI operation, or local host terrain placement. If Host A goes offline, Room R on Host B continues operating locally with a clear `keeper_host_unreachable` indicator; it does **not** stall local agent turns or mark local rooms down.

---

## 5. Unified Portal & Host Terrain

### 5.1 Federation Model (Hub-Aggregated Read Projection)

The local portal (`src/portal/server.ts`, `src/portal/stream.ts`, `src/portal-model.ts`) acts as the operator's **local unified hub**:

- **Local host slice:** Built synchronously from local `rooms.sqlite` and local `server.sqlite` — **zero dependency on any peer link**. Even if every peer is offline, incompatible, or failing, the local host slice renders immediately with full local capability.
- **Peer host slices:** For each paired peer with an active encrypted link and verified schema ledger, a dedicated `PeerPortalClient` subscribes to the peer's scoped portal projection (`peer.portal.subscribe`) over the encrypted peer channel.
  - Each peer exports ONLY rooms/keepers/needs for which the local hub holds an explicit `room:read` (or higher) grant on that peer.
  - Snapshots and incremental SSE-style deltas are **strictly namespaced by verified `peer_host_id`**. A peer can never emit a room or patch claiming another host's `host_id`, and a peer snapshot is **never merged into local SQLite**.
  - **Bounded in-memory cache TTL (offline revocation honesty):** Remote peer snapshots live strictly in portal memory (never persisted to disk) and carry a maximum offline staleness TTL (`PEER_CACHE_MAX_STALE_MS = 5 minutes`, configurable). Data already read by a remote hub prior to an offline revocation cannot be remotely recalled; once a peer disconnects or fails re-auth, its cached slice is visibly badged `offline · stale` and automatically evicted from portal memory when the TTL expires (or immediately on portal restart or revocation notice).
  - **Fail-closed peer isolation (Failure Scenario #7):** If a peer sends a snapshot with an unrecognized `host_id`, an unverified signature, an incompatible `protocol_version`/`portal_api`, or malformed schema fields, the hub drops the peer's slice completely and marks that peer `incompatible` or `unverified` in `peers[]` — never partially applying the snapshot.

### 5.2 Host Terrain in Orrery (Preserving Single-Host `MAP_LAYOUT_VERSION = 1` + Multi-Host `MAP_LAYOUT_VERSION = 2`)

Today (`src/map-world.ts`, `MAP_LAYOUT_VERSION = 1`), `map_patches` groups rooms by `keeper:<inbox_id>` and `unassigned`, with operator-saved positions persisted via `map.place_patch`. In a multi-host world, a single keeper can span two machines, and a room on Host B must never appear to physically move onto Host A just because Host A's keeper was assigned to it.

**Dual-mode layout preservation (tied to active pairing + configured visible grant, never reachability — zero layout jumps):**

1. **Single-host mode (0 active paired peers with a configured visible room grant):**
   - Orrery stays strictly on **`MAP_LAYOUT_VERSION = 1`**. Existing `map_patches` (`keeper:<inbox_id>`, `unassigned`) and all operator-saved patch positions render **100% identically** to `v0.52.0`. Adding unused cross-host code never rearranges or replaces single-host keeper patches.
   - When the last remote peer is unpaired (or its visible grants are removed), Orrery cleanly returns to single-host `MAP_LAYOUT_VERSION = 1` with the operator's saved keeper patches untouched.
2. **Multi-host mode (`>= 1` active paired peer with a configured visible room grant — Host Terrain `MAP_LAYOUT_VERSION = 2`):**
   - **No layout jump on disconnect (C6):** Mode selection depends strictly on whether at least one active pairing has a configured visible room grant, **not** on whether that peer is currently reachable or its cache is fresh. When a paired peer goes offline (even after `PEER_CACHE_MAX_STALE_MS` evicts its cached rooms), Orrery stays smoothly in `MAP_LAYOUT_VERSION = 2` and renders that host's island as an offline placeholder — never jumping back and forth between layouts on transient disconnects.
   - **Primary geography = Host Terrain (`kind: "host"`):**
     - Each host (local + each authorized paired peer) renders as a distinct **host territory / island** anchored by `host_id` (`patch_key = "host:<host_id>"`), displaying `host_display_name`, connection/encryption badge (`local`, `paired · encrypted`, `offline`, `version mismatch`), and server health.
     - Every room is permanently slotted onto its **authoritative host's terrain**.
     - **Keeper-free local rooms** simply live on the local host's terrain with no keeper badge — they are first-class citizens, not relegated to an "unassigned" limbo island.
     - Cross-host island positions in the unified Orrery canvas are stored locally in the viewing hub's additive `map_host_placements` table so operators can arrange host islands freely without mutating local `map_patches` or remote hosts' DBs.
   - **Secondary layer = Keeper Grouping & Cross-Host Routing Overlay:**
     - Keepers are rendered as **keeper badges/nodes anchored to their own home host** (or marked `external` if operator-run outside the server), with explicit **routing arcs / edges** connecting each keeper to the rooms it supervises:
       - **Intra-host link:** Subtle local tether within the same host terrain.
       - **Cross-host link:** Distinct bridge arc crossing between host terrains, encoding transport state (`live encrypted`, `ambiguous delivery held`, `peer offline`, `grant revoked`) and scope (`keeper`, `read`, `write`).
     - Optional Orrery filter/highlight ("Focus keeper X") visually dims unrelated rooms and highlights all rooms supervised by Keeper X across all host terrains **without moving any room off its host terrain**.
3. **Lens & `tt chat` TUI Parity (`AGENTS.md` Chat UI Rules):**
   - **Lens:** Groups or filters rooms by `host` first (with host status header + read/write scope pill) and displays keeper provenance (`local keeper` vs `keeper@<host>`) separately on each room card and detail pane.
   - **`tt chat` (`/rooms`, `/go`):** Every cross-host concept is visible and navigable in the terminal UI, with the required blank separator row above menus/completions and semantic agent/host colors:
     - `/rooms` lists local rooms under `[local · <host>]` and authorized remote rooms under `[remote · <host> · read-only|write|offline|incompatible]`, showing keeper routing (`keeper:<alias>@<host>` or `no keeper`) and blocked/ambiguous states.
     - `/go` supports jumping to authorized remote rooms in read-only or write-scoped view (with explicit status banner indicating authoritative host and active permissions) and clearly displays refusal reasons if a peer is offline, incompatible, or read-only.

### 5.3 Preserving Keeper-Free Local Use When Server State Is Absent or Degraded

Addressing Failure Scenario #1 directly in `src/server/snapshot.ts` and `src/portal-model.ts`:

- If `server.sqlite` does not exist (`server.kind === "none"`), even if a stale `owner.lock` file, missing skill file, or unreachable remote peer exists:
  - `readServerSnapshot()` returns `{ kind: "none" }` rather than degrading to `daemon: "stopped"` or `unavailable` when no server DB has ever been initialized.
  - One-host rooms with no headless workers and no keeper remain fully open, readable, writable, and navigable in CLI, `tt chat`, and Portal.
  - Peer connectivity errors are strictly scoped to `snapshot.peers[peer_host_id]` and never flip local `server` status or disable local room actions.

---

## 6. Secure LAN Pairing

> **Planning boundary:** No listening socket, no mDNS/LAN advertisement, and no pairing token is created during this planning stage. All mechanisms below take effect only after explicit implementation and operator opt-in.

### 6.1 Opt-In Listener & Advisory-Only Discovery

- **Off by default:** Single-host installations bind **zero** non-loopback network ports. Peer networking activates only when the operator explicitly enables a peer listener (`tt host listen --bind <addr:port>` or daemon config).
- **Optional LAN discovery:** mDNS/DNS-SD (`_shrooms-peer._tcp.local.`) is **off by default** and opt-in only. When enabled, TXT records advertise ONLY `{ v: <protocol_version>, hid: <short_host_id_hash> }` — never room names, agent names, user paths, or session metadata. Discovery is purely an address hint; it **never** initiates pairing or grants trust.

### 6.2 Pairing Protocol (Out-of-Band Offer + SAS Verification + Idempotent Confirmed Commit)

**Consistent live-turn guard scope (used identically across `start`, `accept`, `commit`, and `AT-12`):** Pairing refuses with `live_turn_in_progress` if **either** (a) invoked from inside an active agent turn or active stick claim, **or** (b) any cross-host delivery/RPC is currently in flight on this host. Unrelated local single-host rooms running normal local turns on a busy workstation do **not** permanently block operator pairing, because newly paired hosts start with zero room grants and cannot touch any room.

1. **Offer creation on Host A (initiator):**
   - Operator runs `tt peer pair start [--ttl 300]`.
   - Enforces the live-turn guard above (`live_turn_in_progress`).
   - Host A generates a single-use `offer_id` (128-bit CSPRNG), a one-time 256-bit pairing secret `psk`, and persists a `pending_pairing_offers` row with `expires_at = now + ttl` (default 5 min, max 15 min) and `state = 'open'`.
   - CLI prints a single-use pairing code (`shrooms-pair-v1:<base64url(host_id, ed25519_pub, offer_id, psk, addr_hint)>`) to stdout/terminal only — never written to room logs, transcripts, or URLs.
2. **Offer acceptance on Host B (joiner):**
   - Operator transfers the code out-of-band and runs `tt peer pair accept` (reading the code from stdin or hidden prompt so it never leaks into `ps` argv or shell history).
   - Host B enforces the same live-turn guard (`live_turn_in_progress`).
   - Host B connects to Host A over mutual TLS 1.3 (pinning Host A's Ed25519 public key from the offer and presenting Host B's self-signed Ed25519 cert; or Noise_XXpsk3 if Noise is chosen under D1). Both sides derive a session-bound secret via `tlsSocket.exportKeyingMaterial(32, "shrooms-pair-sas-v1", sha256(offer_id || psk || host_id_A || host_id_B))` (or Noise handshake hash `h`), authenticate `psk` with HMAC over the exported keying material, and exchange `(db_instance_id, current_incarnation_checkpoint)`.
   - Both hosts derive and display a deterministic **Short Authentication String (SAS)** (`6-digit` / `4-word` digest over the bound transcript) for the operator to compare out-of-band.
3. **Idempotent Confirmed Commit & Symmetric Usability Rule (Eliminating Half-Recorded Trust — B5 / R1):**
   - Adding another trailing acknowledgment only shifts which final message can be lost. Instead, both hosts follow one symmetric fail-closed rule:
     - **A side becomes usable ONLY after seeing the other side's signed confirmation.**
     - **The confirmation exchange is idempotent and repeats as the mandatory first frame at the start of every authenticated session until both sides have recorded mutual confirmation (within the 120s confirmation TTL).**
     - **A side that is ahead still cannot execute any RPC or enforce any grant because the other side refuses every RPC/grant until confirmation converges.**
     - **Clean-slate grant revocation on pairing (E3):** Starting or completing **any** pairing with a `host_id` first revokes every existing active grant for that `host_id` (writing `peer_grant_revocations` tombstones and appending to `host_security_log`) inside the exact same transaction — guaranteeing that stale grants from a prior or half-finished pairing can never become live under a later pairing with the same `host_id`.
   - Concrete state machine:
     - Neither host writes a `paired` row before SAS confirmation; both hold `state = 'awaiting_commit'` (120s TTL).
     - After the operator confirms the matching SAS on both screens:
       - **Frame 1 (B → A):** Host B sends `pair.commit(offer_id, transcript_hash, sig_B)` and stays in `awaiting_commit` (zero grants/RPCs allowed).
       - **Frame 2 (A → B):** Host A atomically re-checks the live-turn guard, verifies `offer_id` is unused/unexpired, revokes any existing active grants for Host B's `host_id`, records `offer_id` permanently in `consumed_pairing_offers`, transitions to **`unconfirmed_pair`** (120s TTL — **zero grants allowed, `tt peer grant` refuses with `peer_pairing_unconfirmed`, zero RPCs/subscriptions allowed**), appends to `host_security_log`, and returns `pair.committed(offer_id, transcript_hash, sig_A)`.
       - **Frame 3 (B → A, idempotent):** Host B verifies `sig_A`, revokes any existing active grants for Host A's `host_id`, records `offer_id` in `consumed_pairing_offers`, transitions to `unconfirmed_pair_ack_sent` (120s TTL — **still refuses local `tt peer grant` / RPC usage until Frame 4 or session-start convergence confirms A is `paired`**), appends to `host_security_log`, and sends `pair.ack(offer_id, transcript_hash, sig_B_ack)`.
       - **Convergence:** Upon verifying `sig_B_ack`, Host A transitions `unconfirmed_pair` → `paired` (zero room grants), appends to `host_security_log`, and returns `pair.ready(offer_id, transcript_hash, sig_A_ready)`, upon which Host B transitions to `paired` (zero room grants). If `pair.ack` or `pair.ready` drops, the next authenticated reconnect before the 120s TTL replays the idempotent confirmation frame and converges cleanly.
4. **Fail-Closed Pairing Residue Rules (Failure Scenario #4):**
   - **Half-recorded pair on ANY dropped frame (`pair.commit`, `pair.committed`, `pair.ack`, or `pair.ready`):** No drop point allows either host to use a grant or run an RPC. Reconnecting before the 120s TTL converges idempotently. If `pair.commit`, `pair.committed`, or `pair.ack` drops and the 120s TTL expires, unconfirmed records expire to unpaired (`unpaired_peer` / `peer_pairing_unconfirmed`). If `pair.ready` drops and Host B's 120s TTL expires, **Host A stays `paired` locally (no TTL on `paired`) but is completely unusable** because Host B rejects every session (`unpaired_peer`), until Host A is unpaired or re-paired — and because starting or completing any new pairing with that `host_id` atomically revokes every existing active grant for that `host_id`, any grant created on Host A while ahead can never become live in a subsequent pairing.
   - **Replayed single-use token:** Any reuse of an `offer_id` (whether committed, cancelled, or expired) is rejected against `consumed_pairing_offers` (`pairing_offer_replayed`).
   - **Pairing during a live turn:** Refused at entry (`tt peer pair start`, `tt peer pair accept`) **and** re-checked atomically inside `pair.commit` (`live_turn_in_progress`), closing any TOCTOU window. Newly created peers also carry zero room grants.

### 6.3 Reversible Transition, Offline Revocation, and Unpairing

Transitioning two independent hosts to cross-host visibility and back must be **strictly reversible** with no fleet migration:

- **Irreversible actions stay prohibited:** Copied databases, rewritten `room_id`s, path merges, and rebound/retargeted workers are non-reversible and therefore forbidden across Phases 0–4.
- **What each host stores:**
  - Each host stores **only** its own `peers` trust record (peer's pinned Ed25519/X25519 keys, address hint, last verified `incarnation_seq`) and its own unilateral outbound `peer_grants` authorizing specific local `room_id`s (each tagged with a monotonic `grant_generation` and optional `expires_at`).
  - Neither host's grant authorizes access on the *other* host by itself; every host enforces its own grants locally.
- **Offline grant revocation (`tt peer revoke`) & unpairing (`tt peer unpair`):**
  - Both commands execute completely **offline** — they never require the peer to be reachable.
  - Revoking a grant immediately marks `revoked_at`, records `(peer_host_id, grant_id, grant_generation)` in `peer_grant_revocations`, tears down any live subscription for that room, and rejects any future RPC referencing that `grant_id` or `grant_generation`.
  - Unpairing (`tt peer unpair <peer>`) atomically revokes all outbound grants for that peer, removes/deactivates the `peers` trust record, drops all in-memory cached remote portal snapshots for that peer, clears any cross-host `peer_keeper` route rows pointing to that peer (leaving local rooms intact and keeper-free), and — when no peers remain and listening is turned off (`tt host listen --off`) — closes the peer TCP listener so **nothing is left listening**.
- **Returning-peer fence:**
  - If the previously paired host comes back online still holding its old pairing record or cached grant, the local host rejects its handshake (`unpaired_peer`) or grant check (`grant_revoked` / `grant_generation_stale` / `grant_expired`). A returning host can **never** write using an old grant. Reconnecting later requires a fresh single-use pairing offer, SAS confirmation, and new grants at a strictly higher `grant_generation`.
- **Offline revocation honesty (cached read-only data):** Data already delivered to a remote hub before an offline revocation cannot be remotely recalled while the peer is offline. Once disconnected, the remote hub marks that peer's slice `offline · stale` and drops it automatically from memory after `PEER_CACHE_MAX_STALE_MS` (default 5 minutes, or immediately on restart or when a revocation frame arrives).
- **Exact residue after unpairing:**
  - Only each host's original `room_id`s, unmodified local room histories, saved single-host Orrery keeper patches (`MAP_LAYOUT_VERSION = 1`), untouched workers (running and stopped unchanged), and untouched keeper registrations (including any pre-existing unreachable keeper registrations) remain, plus durable replay/revocation tombstones (`consumed_pairing_offers`, `peer_grant_revocations`) that prevent old tokens or grants from ever being replayed. Both hosts continue operating independently, including keeper-free local use, with zero listening sockets.

---

## 7. Provider-Independent Encryption & Key Rotation

### 7.1 Transport Cryptography (Independent of Network Provider)

Shrooms must protect peer traffic identically over home Wi-Fi/LAN, Tailscale, WireGuard, SSH tunnels, or direct WAN — **never relying on a VPN provider for authentication or confidentiality**.

- **Recommended cipher profile (`protocol_version = 1`, single pinned AEAD suite — Decision D1):**
  - Transport: **Mutual TLS 1.3** via Node.js built-in `node:tls` (OpenSSL TLS 1.3 implementation — zero hand-written handshake state machine and built-in record framing).
  - Protocol version floor: `minVersion: "TLSv1.3"`, `maxVersion: "TLSv1.3"`.
  - **Single pinned AEAD cipher suite:** **`TLS_AES_256_GCM_SHA384`** (hardware-accelerated across Apple Silicon, x86_64, Linux, and Windows; single pinned suite eliminates cipher-downgrade negotiation).
  - Key exchange: **X25519** (`ecdhCurve: "X25519"`).
  - Mutual host authentication (both sides explicitly pinned — C5 & E1):
    - Self-signed X.509 leaf certificates wrapping each host's **Ed25519** identity key (generated at host init/rekey using a small vetted X.509 library or an `openssl` step, since `node:crypto` parses X.509 certs via `X509Certificate` but does not synthesize them).
    - **Client side (E1):** Sets `rejectUnauthorized: false` (self-signed, no CA chain) and checks the server's raw Ed25519 public key in the **`secureConnect` handler** before sending any application bytes, immediately destroying the socket on a missing or different key. It must **not** rely on `checkServerIdentity`, which Node skips when chain verification fails.
    - **Listening server side (C5):** `checkServerIdentity` runs only on the client, so the TLS server sets `requestCert: true, rejectUnauthorized: false` and **explicitly verifies the client certificate's raw Ed25519 public key pin in the `secureConnection` handler before reading a single byte of any request**, immediately destroying the socket on any missing or unmatched client key. Neither side ever trusts OS/public CAs or CN/SAN hostnames.
    - **Session resumption disabled (E1):** Both client and listening server disable TLS session resumption (no session tickets / no PSK resumption), so every session performs a full mutual handshake, presents both certificates, and executes both raw-key pin checks.
  - SAS / channel binding: `tlsSocket.exportKeyingMaterial()` binds pairing SAS and post-handshake `PeerHello` continuity proofs directly to the TLS 1.3 handshake transcript.
  - *(Note if Noise_IK/XXpsk3 is chosen instead under Decision D1: pin the single AEAD **`ChaCha20-Poly1305`**, use a vetted Noise implementation rather than a bespoke hand-rolled state machine, and **never act on `PeerHello` or any application payload inside the replayable first Noise_IK message** before handshake completion.)*
- **Framing & session rekeying (C4):** Length-prefixed binary RPC frames carried inside the TLS 1.3 record stream (max frame size 64 KiB, chunked stream for larger portal snapshots). Because Node.js `TLSSocket` exposes `exportKeyingMaterial()` but provides no method to trigger RFC 8446 `KeyUpdate`, rekeying at the limit (`2^24` records or `24h`) **opens a fresh mutually authenticated TLS 1.3 session** and closes the superseded socket cleanly (never mixing session keys within an active turn).

### 7.2 Zero Plaintext Downgrade & Per-Room Access Isolation (Failure Scenario #5)

- **No plaintext fallback:** There is no cleartext mode, no TLS 1.2 or cipher-suite fallback, and no "insecure LAN" flag. Any non-TLS bytes, unknown protocol version, unknown cipher suite, invalid Ed25519 cert pin, missing peer key, or AEAD tag failure immediately closes the TCP socket (`encryption_required` / `handshake_failed`) before any application payload is parsed.
- **Authoritative per-room grant enforcement (no redundant inner symmetric key):**
  - Because both endpoints already share the mutually authenticated TLS 1.3 channel and the resource-owning host evaluates `peer_grants` on every single request and subscription frame, an extra inner symmetric key shared by the same two endpoints adds complexity without stopping an additional threat.
  - Instead, every room subscription and RPC envelope carries `(grant_id, room_id, grant_generation, grant_key_epoch)` verified strictly against the authoritative host's `peer_grants` and `peer_grant_revocations` tables inside every request handler.
  - Any request referencing an ungranted `room_id`, an unknown or revoked `grant_id`, a stale `grant_generation`, or a mismatched `grant_key_epoch` is rejected immediately (`room_not_authorized` / `grant_revoked`). One paired host can never read rooms it was not explicitly granted.

### 7.3 Key Rotation Semantics (Mid-Turn Epoch Fencing)

- Host identity/cert key epochs (`host_key_epoch`, rotated explicitly via `tt host rotate-keys`), transport session rotation (opening a fresh mutually authenticated TLS 1.3 session at the `2^24` record / `24h` limit), and per-grant epochs (`grant_key_epoch`, rotated explicitly via `tt peer grant rotate`) all carry explicit monotonic epoch integers.
- **No mixed-key turns (Failure Scenario #5):**
  - Every cross-host RPC and keeper delivery binds its exact `(host_key_epoch, grant_key_epoch)` in the signed request envelope and durable request/delivery row.
  - If a key or grant-epoch rotation occurs **mid-turn** (while a cross-host request or keeper delivery is in flight):
    - The authoritative host immediately invalidates the superseded epoch for new frames and **fails the in-flight request/turn cleanly with `key_epoch_rotated`** (or marks it `ambiguous` if bytes were already transmitted on the wire before receipt).
    - The transport **never** processes half a turn under epoch `N` and finishes or retries it under epoch `N+1`.

---

## 8. Remote HTTPS & Browser Portal Security

### 8.1 Access Modes

1. **Local loopback (default, unchanged):** `http://127.0.0.1:<port>` using existing `src/portal/server.ts` CSP, launch-code exchange, and `x-portal-token` / `Authorization: Bearer` headers.
2. **Remote HTTPS (opt-in only, Phase 4):**
   - **Mode A — Built-in TLS 1.3 listener:** `tt portal start --https --bind <addr:port> --cert <pem> --key <pem>` (or operator-configured ACME / locally-pinned private CA cert). Enforces **TLS 1.3 minimum** (`minVersion: "TLSv1.3"`), HSTS (`Strict-Transport-Security: max-age=31536000` — explicitly **without** `includeSubDomains` so unrelated operator sites on sibling subdomains are unaffected), and strict CSP (`THEME_CSP` / `API_CSP`). Refuses to bind a non-loopback address without TLS (`remote_portal_requires_https`).
   - **Mode B — Loopback behind operator reverse proxy:** Portal stays bound to `127.0.0.1`, operator terminates TLS 1.3 via Caddy / nginx / Tailscale Serve, enabled explicitly with `--trust-proxy loopback` so origin/Host header checks remain strict.

### 8.2 Token Hygiene & Single-Use Action Tokens (Failure Scenario #6)

- **Tokens never in URLs or logs:**
  - Remote browser auth uses an explicit POST login/pairing exchange (`POST /api/auth/exchange` over HTTPS) that sets an `HttpOnly; Secure; SameSite=Strict` session cookie (plus CSRF token header `X-Portal-CSRF` for state-changing requests) OR `Authorization: Bearer` / `X-Portal-Token` headers.
  - **No query-string tokens** (`?token=...`, `?launch=...`) on remote HTTPS listeners! SSE streams (`GET /api/stream`) authenticate via `HttpOnly; SameSite=Strict; Secure` cookie or `fetch()` ReadableStream with `Authorization` header (never `EventSource` with a token in the URL).
  - HTTP access logs, audit logs, and error strings redact all `Authorization`, `Cookie`, `X-Portal-Token`, and `X-Portal-Action-Token` values.
- **Single-use action tokens for sensitive mutations:**
  - Every confirmed/sensitive portal action (and every cross-host write action) requires a server-minted, short-lived (60s TTL), **single-use action token** bound to `{ session_id, action_name, target_host_id, target_room_id, args_sha256, request_id }`.
  - Delivered in `X-Portal-Action-Token` header or JSON POST body — never in URLs or logs.
  - Consumed atomically on first use; any replay returns `409 action_token_replayed`.

---

## 9. Authorization Model & Cross-Host Worker Boundaries

### 9.1 Explicit Capability Grants (`peer_grants`)

Every grant is stored and enforced exclusively on the **resource-owning authoritative host** in `rooms.sqlite`:

```sql
-- Conceptual schema (additive migration in Phase 1, inert when unused; B6 & C3 fixes applied)
-- Room-scoped only (room_id NOT NULL): eliminates SQLite NULL uniqueness hazards and prevents
-- any host-wide room:read grant from bypassing Invariant I3.
-- No foreign-key CASCADE or RESTRICT on peer_host_id or room_id: preserves full grant/revocation
-- history without blocking room deletion in src/service.ts.
peer_grants (
  grant_id          TEXT PRIMARY KEY,
  peer_host_id      TEXT NOT NULL,
  room_id           TEXT NOT NULL,
  capability        TEXT NOT NULL CHECK (capability IN ('room:read', 'room:keeper', 'room:write')),
  grant_generation  INTEGER NOT NULL DEFAULT 1,
  grant_key_epoch   INTEGER NOT NULL DEFAULT 1,
  expires_at        TEXT,
  granted_by        TEXT NOT NULL,
  granted_at        TEXT NOT NULL,
  revoked_at        TEXT
);

-- Partial unique index covers ONLY active (unrevoked) grants, allowing clean re-granting
-- after an earlier grant was revoked without erasing grant history.
CREATE UNIQUE INDEX peer_grants_active_unique
  ON peer_grants (peer_host_id, room_id, capability)
  WHERE revoked_at IS NULL;

-- Durable revocation tombstones have NO cascading FK so unpairing or room deletion never erases history.
peer_grant_revocations (
  peer_host_id       TEXT NOT NULL,
  grant_id           TEXT NOT NULL,
  revoked_generation INTEGER NOT NULL,
  revoked_at         TEXT NOT NULL,
  PRIMARY KEY (peer_host_id, grant_id, revoked_generation)
);
```

- **Room deletion consistency (C3):** Deleting a room (`DELETE FROM path_rooms`) in `src/service.ts` executes in the **exact same `BEGIN IMMEDIATE` transaction** as revoking all active `peer_grants` for that `room_id`, inserting their `peer_grant_revocations` tombstones, and appending to `host_security_log` — so a previously granted room can always be deleted cleanly while preserving full revocation history.
- *(If a future phase ever introduces a host-level capability outside room scope, it must use a separate table with explicit non-room capabilities rather than nullable `room_id` in `peer_grants`.)*

- **Strict separation of capabilities (Failure Scenario #6):**
  - `paired` (host in `peers` table) ⇒ **0 rooms visible, 0 writes, 0 worker actions**.
  - `room:read` ⇒ Unified portal on peer may subscribe to read-only projection of that specific `room_id` (state, messages, goals, blockers, members, host-terrain slot). Cannot send messages, answer blockers, close goals, or touch workers.
  - `room:keeper` ⇒ Peer may act as designated keeper for that specific `room_id` (receive keeper deliveries, send keeper replies/asks/blocker waits subject to `designation_epoch`). Does **not** grant operator portal writes or worker control.
  - `room:write` ⇒ Distinct from `room:read`. Allows remote operator portal room actions (`room.message`, `blocker.answer`, `blocker.confirm`, `goal.confirm`, `goal.close`) on that specific `room_id`, each requiring a single-use action token and idempotency `request_id`.
- **Instant local revocation:** Revoking a grant (`tt peer revoke <grant_id>`) atomically sets `revoked_at` and writes a `peer_grant_revocations` tombstone locally (working even while the peer is offline), immediately terminates any live subscription on the authoritative host, and sends a best-effort eviction notice if the peer is currently connected. (If the peer is offline, cached read-only snapshots cannot be remotely recalled and expire via `PEER_CACHE_MAX_STALE_MS`, §5.1.)

### 9.2 Cross-Host Worker Control Boundary & Restart Isolation (Failure Scenario #6)

- **Hard default-deny on cross-host worker mutations:**
  - A portal on Host A **cannot** execute `worker.restart`, `worker.stop`, `worker.pause`, `worker.resume`, `worker.remove`, `worker.stop_remove`, `worker.set_model`, `models.apply`, `models.batch_apply`, `keeper.restart`, `keeper.stop`, `keeper.remote_control`, `room.down`, `room.close`, `room.delete`, or `portal.restart` on Host B.
  - The remote portal renders Host B's workers with read-only status badges (`remote · managed on <host_display_name>`) and disabled/omitted lifecycle controls.
  - Host B's RPC layer enforces this server-side regardless of what Host A's UI sends (`remote_worker_control_forbidden`).
  - *(Open Decision D2 covers whether a strictly opt-in, host-local policy flag for delegated remote worker control should be considered in a later phase or permanently kept local-only.)*
- **Intentionally stopped workers and unreachable keeper registrations stay untouched:**
  - `workers.desired = 'stopped'` on either host is never mutated by peer connect/disconnect, remote portal refresh, or remote server restart.
  - Pre-existing **unreachable keeper registrations** on any host stay untouched and unreachable: `"unreachable"` is a diagnostic reachability state, **not** expiry and **not** permission for a peer, portal, or upgrade step to delete, revive, take over, restart, or retarget those registrations.
- **Remote restart isolation:**
  - Restarting Host B's worker daemon or Host B's portal drops only the peer TCP session to Host B. Host A's local workers, local sessions, local stick leases, and local `desired = 'stopped'` state are completely untouched. When Host B returns with a higher `incarnation_seq`, Host A re-establishes the encrypted link, re-verifies schema ledgers, and refreshes Host B's read-only host terrain slice without reviving any stopped worker on either host.

---

## 10. Compatibility, Versioning, and Schema Migration Ledgers

### 10.1 Handshake Ledger Negotiation (Failure Scenario #7)

Current baselines (verified from git tags):
- Legacy target reference `v0.51.6`: `rooms.sqlite` migration **`61`**, `server.sqlite` migration **`14`** (no peer protocol or cross-host ledger).
- Current `v0.52.0` / `master` (`b5401f6d`): `rooms.sqlite` migration **`68`** (`keeper_notice_reviews`), `server.sqlite` migration **`21`** (`keeper_remote_control_version`), `PORTAL_API = 1` (+7 `rooms.sqlite` and +7 `server.sqlite` migrations over `v0.51.6`).

After the mutual TLS 1.3 handshake completes (never in an unauthenticated or replayable pre-completion message), each peer exchanges a signed `PeerHello` record:

```json
{
  "protocol_version": 1,
  "min_protocol_version": 1,
  "host_id": "host:...",
  "db_instance_id": "uuid",
  "incarnation_seq": 42,
  "incarnation_id": "uuid",
  "incarnation_entry_hash": "sha256-chain-tip",
  "sec_seq": 108,
  "sec_state_hash": "sha256-security-log-tip",
  "peer_checkpoint_echo": {
    "seq": 41,
    "incarnation_id": "uuid",
    "entry_hash": "sha256",
    "sec_seq": 105,
    "sec_state_hash": "sha256"
  },
  "rooms_schema_version": 68,
  "rooms_ledger_digest": "sha256-of-applied-rooms-schema-migrations",
  "server_schema_version": 21,
  "server_ledger_digest": "sha256-of-applied-server-schema-migrations-or-null-if-no-server-db",
  "portal_api_version": 2,
  "capabilities": ["portal_read_v1", "keeper_relay_v1"]
}
```

### 10.2 Fail-Closed Skew Rules

1. **Migration ledger verification:**
   - Every `rooms.sqlite` host computes `rooms_ledger_digest` over its applied `schema_migrations` ledger; hosts with `server.sqlite` likewise compute `server_ledger_digest` (whereas a server-less, keeper-free host advertises `server_schema_version: null, server_ledger_digest: null` so it is never forced to create `server.sqlite`).
   - Each `protocol_version` declares the exact required migration ledger contract for `rooms.sqlite` (and, when a host advertises server-backed capabilities, for `server.sqlite`).
   - If the peer's `protocol_version`, `rooms_schema_version`/`rooms_ledger_digest`, or advertised `server_schema_version`/`server_ledger_digest` does not match the required compatible ledger set, the handshake **refuses the link immediately (`version_skew_refused`)** and reports both local and remote ledger versions to the operator in `tt peer status`, `tt chat`, and Orrery/Lens.
2. **Zero cross-host auto-migration:**
   - Host A **never** runs migrations on Host B's SQLite database, never suggests silent auto-upgrade over the wire, and never attempts partial compatibility fallback against an unrecognized ledger. Each host upgrades its own binary and migrates its own local DB under its own named owner.
3. **Dormant-code backward compatibility for one-host rooms:**
   - All new cross-host tables (`host_identity`, `peers`, `pending_pairing_offers`, `consumed_pairing_offers`, `peer_grants`, `peer_rpc_receipts`, `map_host_placements`) are purely additive migrations.
   - When `peers` is empty and no peer listener is configured, single-host rooms, `tt` CLI commands, and local portal execute with **zero network sockets, zero peer background timers, and identical single-host behavior**.
4. **Old & new portal fail-closed handling of unrecognized peers:**
   - Local single-host snapshots remain valid for `PORTAL_API = 1` themes (`peers` is absent when no peers exist).
   - Unified portal snapshots carry `api: 2` (or negotiated `portal_api_version`) with explicit `hosts[]` / `peers[]` envelopes.
   - An older v1 portal client encountering a v2 peer envelope refuses to apply unknown peer sections rather than merging foreign rooms into local patches; a v2 portal client encountering an unrecognized `host_id`, mismatched `protocol_version`, or unsigned peer snapshot discards that peer's slice completely and marks the peer `unrecognized_peer` / `incompatible` without partially applying any rooms, agents, or world slots.

### 10.3 Gated Prerequisite Stage: Local-Only Legacy Host Upgrade & Rollback (`Gate U`)

Older Shrooms releases — specifically `v0.51.6` (`rooms.sqlite` migration `61`, `server.sqlite` migration `14`) — have no cross-host read protocol, no `PeerHello` handshake, and no cross-host migration ledger to negotiate down to. Consequently, a cross-host-capable host (`v0.52.0+` with Phase 1+, `rooms.sqlite` `>= 68` / `server.sqlite` `>= 21`) **always refuses** a skewed link against a legacy host (`version_skew_refused`) rather than remotely opening or migrating the legacy host's database or replaying newer snapshots onto it.

Reaching a legacy target host therefore depends on an explicit, self-contained **Gated Upgrade Stage (`Gate U`)**. Every live cross-host stage targeting that host depends on `Gate U` completing and passing verification. **Including `Gate U` in this plan does not authorize running it, pairing, or opening any listener.**

#### Fail-Closed Contract for `Gate U`

1. **Single named owner (local-only):**
   - Executed by one named owner directly on the target legacy host, separate from this planning round.
   - The newer peer host **never** pushes the upgrade, never runs remote SSH migrations on its own, and never opens the target host's `rooms.sqlite` or `server.sqlite`.
2. **Mandatory preconditions & activity-loss bounding (no backup, no start):**
   - **Stop every writer of BOTH databases before the first snapshot (R2):** Drain/pause active room turns (no active stick claim, idle rooms) and stop **every writer of both `rooms.sqlite` and `server.sqlite`** (worker daemon, local portal, and any active CLI/agent sessions on the target host) **before** taking the first `VACUUM INTO` snapshot. Do **not** reopen or permit any writer to either database until **both** snapshots (`rooms.sqlite` and `server.sqlite`), their `PRAGMA quick_check` verifications, and the pre-upgrade roster manifest have all completed and been verified — ensuring the two backed-up databases can never disagree.
   - Consistent backup of the target host's entire `${dataDir}` (`rooms.sqlite` and `server.sqlite` via `VACUUM INTO` + `PRAGMA quick_check` + fsync, plus config files) written to an isolated local backup directory outside `${dataDir}`, recording the exact `backup_taken_at` timestamp.
   - Captured pre-upgrade roster manifest recording every worker's exact `worker_id`, `desired` state (`running` vs. `stopped`), `generation`, and `session_id`, every room's exact `room_id` and `canonical_path`, and every keeper registration (including all unreachable keeper registrations).
   - If either backup fails verification or the roster manifest is incomplete, `Gate U` aborts before touching the binary or databases.
   - **Explicit activity-loss disclosure:** Restoring the pre-upgrade backup **loses any room and worker activity written on the target host after `backup_taken_at`**. That loss window is held to **zero** during the upgrade itself by keeping all writers of both databases stopped until the local upgrade and post-upgrade roster check both pass (before resuming normal traffic). If an operator ever chooses a later post-cutover rollback, the manifest's `backup_taken_at` records the exact cutoff timestamp at risk.
3. **Local upgrade & preservation invariants:**
   - The target host installs the cross-host-capable binary locally and migrates its own local databases (`rooms.sqlite` 61 → target, `server.sqlite` 14 → target).
   - All existing `room_id`s remain unchanged; overlapping workspace paths across hosts remain distinct room IDs.
   - All existing workers keep their exact `worker_id`s; intentionally stopped workers remain `stopped`.
   - All unreachable keeper registrations remain unreachable — never deleted, revived, replaced, or retargeted.
4. **Fail-closed rollback (no down-migration):**
   - On any failed or partial migration, or any post-upgrade roster discrepancy, rollback restores the exact prior binary (`v0.51.6`) and restores the verified pre-upgrade `${dataDir}` backup atomically. **No SQLite down-migration** is ever attempted.
   - Rollback passes only when post-rollback verification confirms the exact pre-upgrade `worker_id` set, exact running/stopped states (stopped workers still stopped), exact `room_id` set, and exact unreachable keeper registrations. Any missing or changed worker fails the gate.
5. **Pre-gate & post-rollback isolation:**
   - Until `Gate U` completes and passes its verification gate, skewed links continue to refuse cleanly (`version_skew_refused`).
   - Both hosts remain independently usable — including keeper-free local use — before, during, and after a rollback.

### 10.4 Per-Phase Rollback Plan (B2, C2 & E2)

Because `v0.52.0`'s `migrate()` does not refuse higher migration IDs, every phase defines an explicit rollback path before code ships. **Post-pairing backup restore rule (C2 & E2):**
- Restoring a `${dataDir}` backup on any host *after* it has paired with peers will trigger peer quarantine (`peer_history_fork_detected` or `peer_state_rollback_detected` via `host_incarnations` / `host_security_log`) for every state transition the peer observed.
- **Unobserved offline changes:** Because a peer cannot detect a local revocation made while it was offline from an older checkpoint alone, **restoring a `${dataDir}` backup MUST unpair every peer locally (`tt peer unpair --all`, revoking all active grants and clearing peer trust) BEFORE starting the peer listener or opening any peer link on the restored host**, and then establish fresh pairings explicitly.

| Phase | Schema / On-Disk Changes | Rollback Procedure | Downgrade Safety / Data Impact |
|-------|--------------------------|--------------------|-------------------------------|
| **Phase 0** | Additive `host_identity` + `host_incarnations` tables, `host-identity.json`, forward-schema refusal guard in `migrate()`. Zero rewrites of existing local `host_id` rows. | Restore `v0.52.0` binary (or pre-Phase-0 backup if removing additive tables). | Because existing local `host_id` columns are untouched, a `v0.52.0` binary still sees all local members/keepers as local; backup restore removes additive tables cleanly. From Phase 0 onward, newer binaries enforce `database_newer_than_binary` on older binaries trying to open newer schemas. |
| **Phase 1** | Additive `peers`, `pending_pairing_offers`, `consumed_pairing_offers`, `peer_grants`, `peer_grant_revocations`, `peer_rpc_receipts`, `peer_rpc_receipt_watermarks`. | Run `tt peer unpair --all` + `tt host listen --off` (reversible runtime disable without touching DB), or restore Phase 0 binary + pre-Phase-1 backup (no down-migration). | Unpair + listen-off leaves zero open sockets and returns immediately to single-host operation with zero data loss. |
| **Gate U** | Local upgrade of legacy `v0.51.6` host (`rooms 61/server 14` → target). | Stop daemon, restore `v0.51.6` binary + verified pre-upgrade `${dataDir}` backup (no down-migration), verify full worker/room/keeper roster. | Zero activity loss if rolled back during quiesced upgrade gate; post-cutover rollback loses activity after `backup_taken_at`. |
| **Phase 2** | Additive `map_host_placements` table + `PORTAL_API = 2` unified portal projection; single-host stays on `MAP_LAYOUT_VERSION = 1`. | Unpair peers (immediately restores single-host `MAP_LAYOUT_VERSION = 1` view), or restore Phase 1 binary + pre-Phase-2 backup. | Saved single-host keeper patches are untouched throughout. |
| **Phase 3** | Additive `peer_keeper` route columns/indexes. | Unassign cross-host keepers (`tt keeper unassign`) / unpair peers so local rooms revert cleanly to keeper-free or local-keeper mode; binary rollback uses pre-Phase-3 backup. | Local rooms, histories, and local keepers remain intact. |
| **Phase 4** | Opt-in Remote HTTPS listener, `room:write` grant capability, single-use action tokens. | Disable `--https` / revert to loopback-only portal and revoke `room:write` grants; binary rollback uses pre-Phase-4 backup if optional `portal_remote_sessions` migration was applied. | Zero impact on local single-host rooms or local portal. |

---

## 11. Failure-Scenario Traceability Matrix

Every fail-closed requirement from the failure-scenario review is traced end-to-end below:

| # | Scenario | Failure / Attack Trigger | Required Fail-Closed Behavior | Plan Section | Acceptance Test IDs |
|---|----------|--------------------------|-------------------------------|--------------|---------------------|
| **1** | **Keeper-free local use** | One-host room has no keeper and no paired peer; or remote peer is offline; or skill file is absent; or stale `owner.lock` exists without `server.sqlite`. | Room still opens, reads, writes, and renders in local portal. Never flips to `"server stopped"` or blocks local portal/CLI use. Peer failures stay isolated per peer. | §1 (I2), §4.3, §5.3 | `AT-01`, `AT-02` |
| **2** | **Split brain & clock skew** | Network partition between hosts; momentary `gone` reading; peer clock skewed ±1h relative to authoritative host. | Only the room's single authoritative host accepts writes; remote peer shows stale read-only state and refuses writes. `recipient_gone` stays diagnostic; takeover waits strictly for `claim_expires_at` evaluated on authoritative host's own clock; momentary `gone` never voids a live lease. | §1 (I1, I5), §3.1, §3.2 | `AT-03a/b/c`, `AT-04`, `AT-05` |
| **3** | **Identity after copy or restart** | Copied `${dataDir}`, restored backup (after offline boots, equal seq, or same-incarnation backup after grant/receipt changes even when post-restore changes overtake the peer's seq), new process with same `os.hostname()`, zero or >1 corroborated owners, or `rooms.sqlite`/`server.sqlite` on NFS/SMB/SSHFS. | Local host-binding check detects copied dir (`host_identity_clone_detected`); hash-chained `host_incarnations` proof catches cross-incarnation backups/forks (`peer_history_fork_detected`) and hash-chained `host_security_log` proof catches same-incarnation backup rollbacks even after post-restore changes overtake `last_sec_seq` (`peer_state_rollback_detected`); restore procedure unpairs all peers locally before starting listeners to cover unobserved offline changes; duplicate live clones fail closed (`duplicate_host_incarnation`); 0 or >1 corroborated owners fail closed; shared network FS rejected at DB open. | §2.1, §2.2, §10.4 | `AT-06`, `AT-07`, `AT-08`, `AT-09` |
| **4** | **Pairing residue** | Half-recorded pair (dropped `pair.commit`, `pair.committed`, `pair.ack`, or `pair.ready`), replayed single-use offer token, or pair initiated during a live turn/in-flight cross-host delivery. | Neither side becomes usable before seeing the other's signed confirmation; idempotent session-start confirmation converges before TTL; no drop point allows a grant to be used or an RPC to run; if `pair.ready` drops and B expires, A stays paired but unusable until unpaired/re-paired; starting or completing any pairing with a `host_id` atomically revokes all existing active grants for that `host_id`; `consumed_pairing_offers` rejects replayed/expired tokens (`pairing_offer_replayed`); live-turn guard enforced at entry and commit (`live_turn_in_progress`). Zero listeners/LAN ads/tokens created during planning. | §6.1, §6.2 | `AT-10`, `AT-11`, `AT-12` |
| **5** | **Encryption downgrade & key rotation** | Failed mTLS/Noise handshake, wrong self-signed server cert, missing/unmatched client cert on server, TLS session resumption attempt, unknown cipher suite, missing peer key, mid-turn key/epoch rotation, or paired peer requesting an ungranted room. | Immediate disconnect with zero plaintext fallback (`encryption_required`), single pinned AEAD suite, explicit client raw-key pin check in `secureConnect` (never `checkServerIdentity`) and server client-key pin check in `secureConnection` before reading any request, session resumption disabled; rekey via fresh authenticated session at limit; mid-turn epoch change fails the turn cleanly (`key_epoch_rotated` / `ambiguous`) instead of mixing two keys; authoritative per-room grant check rejects ungranted rooms (`room_not_authorized`). | §7.1, §7.2, §7.3 | `AT-13`, `AT-14`, `AT-15` |
| **6** | **Remote portal boundaries** | Paired host attempts ungranted room access, read-only user attempts write, token replay or URL leak, cross-host worker restart/stop/retarget, or remote daemon restart. | Pairing grants 0 rooms; `room:read` vs `room:write` strictly enforced; single-use action tokens stay out of URLs/logs and reject replay; cross-host worker control refused from the first peer RPC (`remote_worker_control_forbidden`); `desired = 'stopped'` workers stay stopped; remote restart never drops local sessions, revives stopped workers, or causes Orrery layout jumps. | §5.2, §8.1, §8.2, §9.1, §9.2 | `AT-16`, `AT-17`, `AT-18a/b`, `AT-19` |
| **7** | **Version skew** | Different migration ledgers or protocol versions across hosts; single-host install running binary containing unused cross-host code; old/new portal receiving unrecognized peer snapshot; binary downgrade opening newer DB. | Handshake refuses mismatched ledgers (`version_skew_refused`); zero cross-host auto-migration; single-host rooms and keeper patches (`MAP_LAYOUT_VERSION = 1`) run unchanged when cross-host is unused; forward-schema refusal guard prevents older Phase 0+ binaries opening newer DBs; old and new portals fail closed on unrecognized peer without partial snapshot application. | §2.1, §5.2, §10.1–§10.4 | `AT-20`, `AT-21`, `AT-22` |
| **8** | **Delivery & the stick** | Network drops after cross-host send before signed receipt; late-arriving copy after probe or after receipt pruning; pruned receipt ID; attempt to dual-own stick/deploy/restart/migration; attempt to copy live writable room. | Ambiguous send persisted as `ambiguous` and **never auto-retried** or fallen back; same-transaction receipt write + execute-path refusal of `client_seq <= pruned_through_seq` (`request_pruned_seq_refused`) + atomic probe tombstone (`request_tombstoned_by_probe`) + `unknown_pruned` staying unresolved without fresh `request_id` re-issue; single named owner invariant preserved; whole-room migration deferred so no live writable room is ever copied to a second host. | §1 (I6, I7), §3.3, §4.3 | `AT-23`, `AT-24` |
| **9** | **Acceptance boundary** | Need to validate multi-host sockets, LAN pairing, and remote HTTPS without exposing the network during planning. | All unit, two-data-dir loopback, fault-injection, and multi-host LAN tests are specified now (§13) and executed only in their respective implementation phases. Zero ports opened and zero machines paired in planning. | §13 | `AT-01`..`AT-30` (deferred execution) |
| **10** | **Overlapping paths & sibling rooms** | Two hosts hold independent rooms at identical workspace paths (e.g., 4 matching project paths = 8 `room_id`s); local path-based CLI run on overlapping path. | Rooms are keyed strictly by `(host_id, room_id)`. Path matches never merge, retarget, overwrite, or absorb sibling rooms; path-based CLI commands always resolve strictly to the local room; each remote room requires an explicit grant. | §1 (I8), §3.1.1 | `AT-27` |
| **11** | **Hostname / `.local` name spoofing** | Target host renamed, IP/port changed, or second machine answers the same `.local` hostname. | Hostname/address is only a hint, never identity or authorization. Pinned Ed25519 / mTLS static-key mismatch fails closed; second machine cannot inherit rooms, grants, or workers. | §2.1 | `AT-28` |
| **12** | **Concrete version gap & legacy upgrade (`Gate U`)** | Legacy host (`v0.51.6`, rooms `61`/server `14`) cannot speak cross-host protocol with `v0.52.0+` (`68`/`21`); upgrade fails mid-migration or alters workers/registrations. | Skewed link refuses (`version_skew_refused`) with local rooms working; legacy host upgrade is gated locally (`Gate U`) with quiesced backup + roster snapshot, explicit backup activity-loss disclosure, no remote DB access, no down-migration (binary + backup restore on failure), exact worker IDs & stopped states preserved, and unreachable keeper registrations untouched. | §10.2, §10.3 | `AT-20`, `AT-29` |
| **13** | **Unreachable keeper registrations & existing workers** | Paired or upgraded host has existing workers (running + stopped) and unreachable keeper registrations. | Unreachable is diagnostic only — not expiry and not permission to delete, revive, take over, restart, or retarget. Stopped workers stay stopped. | §1 (I9), §9.2, §10.3 | `AT-18a/b`, `AT-29`, `AT-30` |
| **14** | **Reversible transition & offline unpairing** | Operator revokes grants or unpairs while peer is offline, then removed peer reconnects holding old grant. | Unilateral local revocation/unpairing succeeds offline (`peer_grant_revocations`), stops listener when off (`tt host listen --off`), rejects returning peer's old grant (`unpaired_peer` / `grant_revoked` / `grant_generation_stale`), expires offline cached slice via `PEER_CACHE_MAX_STALE_MS`, and leaves both hosts independently usable with original room IDs, keeper patches, workers, and keeper registrations intact. | §1 (I9), §5.1, §6.3, §9.1 | `AT-30` |

---

## 12. Staged Implementation Roadmap & Ownership

Each phase lands as small, independently testable PRs following the room workflow (`architect → implementer → reviewer → tester`). **Every adjacent stage has a strictly different owner:** because Agy is Lead Architect for this plan, Agy does **not** implement any phase directly — implementation is assigned to Claude and Astra, with independent review and independent testing by different agents. No phase starts until the preceding phase's acceptance tests pass.

| Phase | Scope & Key Deliverables | Schema / API Impact | Proposed Stage Owners (`Arch → Impl → Rev → Test`) | Exit Gate |
|-------|--------------------------|---------------------|-----------------------------------------------------|-----------|
| **Phase 0: Host Identity & Single-Host Hardening** | Cryptographic Ed25519 host identity (`host-identity.json` + `host_identity` + hash-chained `host_incarnations` + hash-chained `host_security_log`), `host_display_name`, local clone-binding check, forward-schema refusal guard in `migrate()` (`src/db.ts` + `src/server/state.ts`), untouched legacy local `host_id` columns, extended network-FS guard (`src/db.ts`), keeper-free lock-without-DB hardening (`src/server/snapshot.ts`). Zero networking yet. | `rooms.sqlite` mig 69 (`host_identity`, `host_incarnations`, `host_security_log`); `PORTAL_API = 1` unchanged | Arch: Agy · Impl: Claude · Rev: Astra · Test: Grok | `AT-01`, `AT-02`, `AT-06`, `AT-09`, `AT-21` (single-host + rollback check); full local Vitest suite green |
| **Phase 1: Provider-Independent Encrypted Transport & Secure Pairing** | Mutual TLS 1.3 (`node:tls`, single pinned `TLS_AES_256_GCM_SHA384`, pinned Ed25519 cert verified in client `secureConnect` and server `secureConnection`, session resumption disabled, fresh-session rekeying, `exportKeyingMaterial` SAS — or D1-selected Noise), zero-plaintext-downgrade, post-handshake `PeerHello` ledger + `host_incarnations` + `host_security_log` hash-chain verification, `peers` / `pending_pairing_offers` / `consumed_pairing_offers` / `peer_grants` (partial unique active index, room-scoped `NOT NULL`, no blocking FK on `path_rooms`, same-tx room-delete revocation) / `peer_grant_revocations` / `peer_rpc_receipts` / `peer_rpc_receipt_watermarks` (with execute-path `client_seq <= pruned_through_seq` refusal), opt-in `tt host listen`, `tt peer pair start|accept|unpair|revoke|status`, idempotent confirmed commit + atomic grant revocation on any new pairing, offline unpairing, consistent live-turn guard, key-rotation epoch fencing, server-side `remote_worker_control_forbidden` from the very first RPC. | `rooms.sqlite` mig 70 (`peers`, `pairing`, `peer_grants`, `peer_grant_revocations`, `peer_rpc_receipts`, `peer_rpc_receipt_watermarks`) | Arch: Agy · Impl: Astra · Rev: Claude · Test: Grok | `AT-03a`, `AT-07`, `AT-08`, `AT-10`–`AT-15`, `AT-18a`, `AT-20`, `AT-21`, `AT-28`, `AT-30` (loopback + fault-injection, isolated temp dirs) |
| **Gate U: Local Legacy-Host Upgrade & Rollback Gate (Prerequisite before live multi-host pairing)** | Separate gated local upgrade of any legacy target host (`v0.51.6`, rooms `61`/server `14`) to the cross-host-capable release with quiesced `${dataDir}` backup + roster snapshot, local-only DB migration, untouched workers/unreachable keeper registrations, and binary+backup rollback (no down-migration). **Planning this gate does not authorize executing it.** Every live multi-host check/phase targeting that host depends on `Gate U`. | Local target-host DB migration only (never cross-host) | Named local deploy owner (assigned separately at execution approval) · Verify: Grok | `AT-29` (scratch `v0.51.6` rehearsal + rollback gate first; then operator-approved local execution) |
| **Phase 2: Unified Read-Only Portal & Host Terrain** | Preserve single-host `MAP_LAYOUT_VERSION = 1` keeper patches; add multi-host `MAP_LAYOUT_VERSION = 2` host terrain (`host:<host_id>` physical territories + keeper grouping/routing overlay), `map_host_placements`, `(host_id, room_id)` overlapping-path disambiguation, `PeerPortalClient` read-only federation (`room:read` only, `PEER_CACHE_MAX_STALE_MS` eviction), Orrery + Lens host terrain & peer badges, `tt chat` `/rooms` & `/go` multi-host views, fail-closed unknown peer snapshot handling. | `rooms.sqlite` mig 71 (`map_host_placements`); `PORTAL_API = 2` (additive) | Arch: Agy · Impl: Claude · Rev: Astra · Test: Grok | `AT-16`, `AT-18b`, `AT-19`, `AT-21`, `AT-22`, `AT-27` + **`AT-25a` (real two-host read-only LAN walkthrough)** + real-browser Orrery/Lens & real-terminal `tt chat` check |
| **Phase 3: Flexible Cross-Host Keepers** | `peer_keeper` transport in `keeper_deliveries` & `keeper-link`, `room:keeper` grant enforcement, `peer.keeper.deliver` / `peer.room.command`, authoritative-host clock lease enforcement, same-transaction receipts + atomic probe tombstoning (`peer_rpc_receipts` / `unknown_pruned`), cross-host keeper routing arcs in Orrery & `tt chat`. | `rooms.sqlite` mig 72 (`peer_keeper` columns/indexes) | Arch: Agy · Impl: Astra · Rev: Claude · Test: Grok | `AT-03b`, `AT-04`, `AT-05`, `AT-23`, `AT-24`, **`AT-25b` (two-host cross-host keeper walkthrough)** |
| **Phase 4: Scoped Remote Portal Writes & Remote HTTPS** | `room:write` grant enforcement, single-use action tokens (header/body only, zero URL/log leaks), built-in TLS 1.3 remote HTTPS mode (HSTS without `includeSubDomains`) + reverse-proxy loopback mode, audit logging & token redaction tests. | Optional `portal_remote_sessions` mig 73 | Arch: Agy · Impl: Claude · Rev: Astra · Test: Grok | `AT-03c`, `AT-17`, `AT-18b`, `AT-26` (real Remote HTTPS walkthrough) |
| **Phase 5 (Deferred — Separate Plan): Whole-Room Migration** | Explicit stop-quiesce-transfer-verify-retire protocol to move a room's authoritative ownership from Host A to Host B with single-owner fencing and zero split-brain window. **Not designed or authorized in this plan.** | Separate future design doc | TBD after Phase 4 | Dedicated architecture review + operator approval |

---

## 13. Acceptance Test Specification (Specified Now, Run Later)

> **Planning constraint:** Zero ports are opened, zero listeners are started, and zero machines are paired during this planning phase. Tests below are categorized by execution harness and run only when their corresponding implementation phase is built.

### 13.1 Isolated Single-Host & Unit Tests (No Network Sockets Required)

- **`AT-01` Keeper-free local baseline:** Fresh `TALKING_STICK_DATA_DIR` with no keeper, no paired peers, no `server.sqlite`, and absent skill files → room create/join/send/claim/release/brief and local portal snapshot all succeed; server status is `none`, never `"server stopped"`.
- **`AT-02` Lock-without-DB resilience:** Stale `owner.lock` present in server state dir without `server.sqlite` → local one-host room and local portal remain usable and do not collapse into `"server stopped"` or block room writes.
- **`AT-06` Copied data directory clone detection:** Copy `TALKING_STICK_DATA_DIR` to a second directory (or spoof OS machine ID in test harness) → peer subsystem refuses startup with `host_identity_clone_detected`; `tt host rekey` mints a new `host_id` and invalidates prior pairings.
- **`AT-09` Shared network filesystem refusal:** Mock `detectFilesystemType` returning `nfs`, `smbfs`, `cifs`, `fuse.sshfs`, `webdav`, `afpfs` → `openDatabase` and `ServerStore` refuse to open SQLite state.
- **`AT-21` Dormant cross-host code & single-host layout inertness:** Full existing Vitest suite (`3397+` tests) runs on single-host binaries containing Phase 0–4 code with zero peers configured → zero open network sockets, zero peer timers, existing `MAP_LAYOUT_VERSION = 1` keeper patches and operator-saved positions preserved identically, and `migrate()` refuses a newer database schema on downgrade (`database_newer_than_binary`) while untouched local `host_id` columns remain valid on emergency Phase 0 rollback.

### 13.2 Two-Data-Dir Loopback & Fault-Injection Tests (Automated CI / Scratch Harness, Phases 1–4)

Two isolated `TALKING_STICK_DATA_DIR` instances (`HostA`, `HostB`) communicating over ephemeral `127.0.0.1:0` sockets with an injectable fault proxy (drop, delay, corrupt, clock-offset):

- **`AT-03a/b/c` Partition split-brain prevention (phased):**
  - `AT-03a` (Phase 1): Drop link between paired `HostA` and `HostB` → `HostB` continues local writes; `HostA` marks `HostB` `peer_unreachable` and refuses any remote write/claim RPC targeting `HostB`.
  - `AT-03b` (Phase 3): With `room:keeper` granted on Room R (`HostB`), drop link → `HostA` keeper commands to Room R fail closed without local shadow writes while `HostB` continues local writes.
  - `AT-03c` (Phase 4): With `room:read` + `room:write` granted on Room R (`HostB`), drop link → `HostA` portal marks Room R `peer_unreachable` (stale read-only) and refuses all writes/claims while `HostB` continues local writes.
- **`AT-04` Clock skew immunity:** Skew `HostA`'s test clock `+2h` and `-2h` relative to `HostB` → active stick claim on Room R (`HostB`) does not expire early under `+2h` skew and does not extend past `HostB`'s `claim_expires_at` under `-2h` skew.
- **`AT-05` Momentary `gone` & diagnostic `recipient_gone`:** Inject transient peer disconnect / momentary `gone` probe within `2 * heartbeatIntervalMs` → active stick lease is NOT voided; takeover occurs only after `claim_expires_at` on `HostB`.
- **`AT-07` Hash-chain (`host_incarnations` + `host_security_log`) backup rollback + duplicate incarnation:**
  1. Restore an earlier snapshot of `HostB`'s `rooms.sqlite` at incarnation `40`, boot it **three times offline** to `43` (and separately twice to `42`), then reconnect to `HostA` (whose checkpoint is `42`) → `HostA` detects the broken `host_incarnations` chain and quarantines immediately (`peer_history_fork_detected`).
  2. Take a backup of `HostB` **inside** incarnation `42` at `sec_seq = 100`; advance `HostB` to `sec_seq = 105` (revoking a grant, with `HostA` recording checkpoint `(105, hash_105)`); restore the `sec_seq = 100` backup; perform **six local security changes after restore** to reach `sec_seq = 106 > 105` (tested both with and without a reboot), and reconnect → `HostA` detects that `(105, hash_105)` is not in `HostB`'s `host_security_log` chain and quarantines immediately (`peer_state_rollback_detected`), preventing the revoked grant from reviving.
  3. Connect two live daemons with the same `host_id` and different `incarnation_id`s → both terminated and quarantined (`duplicate_host_incarnation`).
- **`AT-08` Zero / multiple corroborated owners:** Inject 0 matching keeper/owner proofs and 2 conflicting owner proofs → both fail closed (`owner_uncorroborated`, `owner_ambiguous`).
- **`AT-10` Half-recorded pair residue, convergence & re-pair grant revocation (all drop points):** Separately drop (a) `pair.commit` (B→A), (b) `pair.committed` (A→B), (c) `pair.ack` (B→A), and (d) `pair.ready` (A→B) → verify:
  1. At **no** drop point can either host use a grant or execute an RPC.
  2. Reconnecting before the 120s TTL replays the idempotent confirmation exchange and converges both sides cleanly to `paired`.
  3. When `pair.ready` drops and Host B's 120s TTL expires while Host A stays `paired` locally with a grant created on A while ahead: verify (a) A's grant is completely unusable because B rejects every session (`unpaired_peer`), and (b) when A and B later start/complete a fresh pairing with the same `host_id`, A's prior grant is atomically revoked inside the pairing transaction and does **not** become live.
- **`AT-11` Replayed single-use pairing token:** Complete or cancel pairing with `offer_id`, then replay the same pairing code → rejected with `pairing_offer_replayed` even after daemon restart.
- **`AT-12` Pairing mid-live-turn refusal (consistent scope):** Attempt `tt peer pair start`, `accept`, or `commit` from inside an active agent turn/stick claim OR while an active cross-host delivery/RPC is in flight → fails closed with `live_turn_in_progress`. Also confirm an unrelated local room turn on a busy host does not block operator pairing when no cross-host delivery is in flight.
- **`AT-13` Encryption downgrade & mutual cert-pinning refusal (client `secureConnect` + server `secureConnection`):** Send plaintext HTTP/JSON, TLS 1.2 ClientHello, non-pinned cipher suite, a **wrong but valid self-signed Ed25519 server certificate** (confirming the client destroys the socket in `secureConnect` before sending any bytes without relying on `checkServerIdentity`), a missing or unmatched client cert to the TLS listener (`secureConnection` check before reading any request), a TLS session-resumption attempt (refused; full mutual handshake required), or a corrupted AEAD record → socket immediately terminated (`encryption_required`), zero plaintext processing. Also verify fresh-session rekeying cleanly opens a new authenticated TLS 1.3 session at the record/age limit.
- **`AT-14` Mid-turn key rotation fencing:** Rotate `host_key_epoch` or `grant_key_epoch` while a cross-host keeper turn/RPC is in flight → in-flight operation fails cleanly (`key_epoch_rotated` / `ambiguous`) without mixing keys from epoch `N` and `N+1`.
- **`AT-15` Ungranted room isolation, re-grant & room deletion:** Pair `HostA` and `HostB`, grant `room:read` only for Room R1 → request from `HostA` for Room R2 on `HostB` is rejected (`room_not_authorized`) and never appears in `HostA`'s portal snapshot. Also verify (a) revoking then re-granting R1 succeeds via the partial unique active index while preserving history, and (b) deleting a previously granted room R1 succeeds cleanly in `src/service.ts` while atomically revoking active grants and preserving `peer_grant_revocations` tombstones.
- **`AT-16` Read vs. write separation:** Grant `room:read` only → `HostA` portal renders Room R on `HostB`'s host terrain, but `room.message` / `blocker.answer` / `goal.close` fail closed server-side on `HostB`.
- **`AT-17` Single-use action token & URL/log hygiene:** Execute a remote `room:write` action over HTTPS, verify replay returns `409 action_token_replayed`, verify HSTS omits `includeSubDomains`, and assert zero occurrences of session tokens or action tokens in request URLs, query strings, SSE URLs, server logs, or audit rows.
- **`AT-18a/b` Cross-host worker control refusal & stopped-worker preservation:**
  - `AT-18a` (Phase 1 — enforced from first peer RPC): Send raw RPC requests for `worker.restart`, `worker.stop`, `worker.resume`, `worker.set_model`, `room.down`, `keeper.restart` from `HostA` to `HostB` → all rejected server-side (`remote_worker_control_forbidden`).
  - `AT-18b` (Phase 2 & 4): Verify `HostA` portal omits/disables lifecycle controls on `HostB` workers; keep one worker `desired = 'stopped'` on `HostB` and one on `HostA`; restart `HostB`'s daemon → `HostA`'s running sessions stay live, both stopped workers remain `stopped`, no session dropped or revived.
- **`AT-19` Remote restart, offline stability & reconnect recovery:** Take `HostB` offline cleanly (including past `PEER_CACHE_MAX_STALE_MS`) while `HostA` portal is open with an active pairing and visible grant → `HostA` local rooms stay interactive throughout, Orrery stays smoothly in `MAP_LAYOUT_VERSION = 2` with **no layout jump** back to v1 (rendering `HostB`'s island as offline), and restarting `HostB` transitions `HostB`'s island `offline → live` cleanly with valid `host_incarnations` and `host_security_log` continuity.
- **`AT-20` Migration ledger version skew:** Present mismatched `protocol_version`, `rooms_schema_version`, or `rooms_ledger_digest` in `PeerHello` → handshake refuses link (`version_skew_refused`); assert neither host's SQLite schema was altered.
- **`AT-22` Portal fail-closed on unrecognized peer:** Inject a peer snapshot with unknown `host_id` or incompatible `portal_api_version` into both a v1 portal reader and a v2 unified portal → fails closed without partially applying any rooms or mutating local patches.
- **`AT-23` Ambiguous cross-host send, late-arrival tombstone & pruned receipt execute refusal:**
  1. Drop TCP connection via fault proxy *after* `HostA` receives bytes of `peer.keeper.deliver` and *before* the signed receipt reaches `HostB` → delivery on `HostB` transitions to `ambiguous`, zero automatic retries occur, and post-reconnect `rpc.receipt_status(delivery_id, client_seq)` reconciles committed outcome from the same-transaction receipt without duplicate execution.
  2. Drop the request *before* `HostA` receives it, run `rpc.receipt_status` (returns `never_landed_tombstoned`), then deliver a **late-arriving copy** of the original RPC to `HostA` → refused cleanly by the atomic tombstone (`request_tombstoned_by_probe`) without executing.
  3. Advance `peer_rpc_receipt_watermarks.pruned_through_seq` past an old committed `client_seq`, then: (a) query `rpc.receipt_status` → returns `unknown_pruned` and verify the automatic sender leaves it unresolved without issuing a fresh `request_id` for that same mutation; and (b) deliver a **late-arriving copy** of that pruned mutating RPC (`client_seq <= pruned_through_seq`) to the execute path → refused cleanly (`request_pruned_seq_refused`) so it never runs a second time.
- **`AT-24` Live-room non-duplication guard:** Verify no Phase 0–4 CLI, RPC, or portal action can instantiate a second writable `path_rooms` row for a remote `room_id` on a non-authoritative host.
- **`AT-27` Overlapping workspace paths & sibling-room isolation:** Seed `HostA` and `HostB` with four matching `canonical_path` directories producing eight distinct `room_id`s; grant `room:read` for one room only → verify (a) all eight `room_id`s remain distinct, (b) zero path-based merging/retargeting/overwriting occurs, (c) path-based CLI commands (`tt room brief`, `tt msg send`, `tt claim`, `tt room ensure`) run in any of those local paths **always resolve strictly to the local room and never pick the remote one**, (d) UI/CLI disambiguates matching names by host provenance, and (e) the three sibling projects on each host remain unabsorbed.
- **`AT-28` Mutable `.local` hostname & address spoofing refusal:** Rename `HostB`, change its port/IP, and start a third host `HostC` with a distinct Ed25519 keypair answering `HostB`'s former `.local` hostname/port → pinned static-key verification fails closed; `HostC` cannot inherit `HostB`'s rooms, grants, or workers.
- **`AT-29` Legacy host upgrade gate & rollback verification (`Gate U`):** Seed a scratch legacy host at `v0.51.6` (`rooms 61`, `server 14`) with existing rooms, running and stopped workers, and unreachable keeper registrations: (a) before upgrade, a `v0.52.0+` peer refuses the link (`version_skew_refused`) while both hosts work independently; (b) verify every writer of both `rooms.sqlite` and `server.sqlite` is stopped before the first `VACUUM INTO` and remains stopped until both snapshots, `PRAGMA quick_check`, and the roster manifest are verified; (c) inject a partial migration failure during the quiesced gate → verify rollback restores the `v0.51.6` binary and verified backup (no down-migration) with identical `worker_id`s, stopped workers still stopped, identical `room_id`s, and unreachable keeper registrations untouched (any missing/changed worker fails the gate); (d) run clean local upgrade → verify identical `room_id`s, worker IDs/states, and untouched unreachable keeper registrations before enabling cross-host link.
- **`AT-30` Reversible transition, offline unpairing & cache expiry:** Pair `HostA` and `HostB`, grant scoped access, disconnect `HostB`, run `tt peer revoke` / `tt peer unpair` and `tt host listen --off` on `HostA` while `HostB` is offline → verify `HostB`'s cached read-only slice marks stale and drops after `PEER_CACHE_MAX_STALE_MS` (not recalled remotely while offline); reconnect `HostB` and attempt a write/RPC using its old grant → fails closed (`unpaired_peer` / `grant_revoked` / `grant_generation_stale`); verify both hosts remain independently usable (including keeper-free local use), Orrery returns to single-host `MAP_LAYOUT_VERSION = 1` with original saved keeper patches, all overlapping-path `room_id`s, workers, and unreachable keeper registrations are unchanged, and zero listeners remain open.

### 13.3 Real Two-Host LAN & Remote HTTPS Acceptance Tests (Operator-Executed)

- **`AT-25a` Real two-host read-only LAN walkthrough (End of Phase 2, before keepers cross hosts):** Two physical machines on a LAN (no Tailscale/VPN required, after `Gate U`): pair via SAS, grant `room:read` only for one room, verify Orrery host terrain displays two distinct host islands with keeper-free rooms staying on their local host island, verify overlapping-path sibling rooms stay distinct and unabsorbed, verify `tt chat` `/rooms` and `/go` show host provenance and read-only scope, verify all write/worker controls are refused, and verify clean reversible unpair returns both hosts to single-host `MAP_LAYOUT_VERSION = 1` with zero listening sockets.
- **`AT-25b` Real two-host cross-host keeper walkthrough (End of Phase 3):** Grant `room:keeper` for one room, verify cross-host keeper routing arc and notice/reply flow, pull network cable mid-delivery to confirm `ambiguous` hold (zero auto-retry) and clean post-reconnect tombstone/receipt reconciliation.
- **`AT-26` Real Remote HTTPS browser walkthrough (End of Phase 4):** Start Phase 4 portal with TLS 1.3 HTTPS, open in desktop + mobile browser, verify TLS 1.3 active, HSTS without `includeSubDomains`, read-only vs write token scoping, zero tokens in browser URL bar/history/logs, and cross-host worker controls disabled and refused server-side.

---

## 14. Open Decisions for Operator Approval

These five product/security choices should be confirmed by the operator before Phase 1 implementation begins (both sides are presented fairly, with recommended defaults marked):

| ID | Decision | Options | Recommendation & Trade-offs |
|----|----------|---------|-----------------------------|
| **D1** | **Peer-to-peer transport protocol** | **(A) Mutual TLS 1.3 (`node:tls`)** with self-signed Ed25519 certs pinned by raw key hash on both client (`secureConnect`, never `checkServerIdentity`) and listening server (`secureConnection`), TLS session resumption disabled, single pinned AEAD `TLS_AES_256_GCM_SHA384`, fresh-session rekeying at limit, and `tlsSocket.exportKeyingMaterial()` for SAS binding. *Cost:* `node:crypto` parses X.509 certs (`X509Certificate`) but cannot synthesize them, so cert generation requires a small vetted X.509 library or an `openssl` step during host init/rekey.<br>**(B) Noise_IK / Noise_XXpsk3** over length-prefixed TCP with pinned Ed25519/X25519 keys and single AEAD `ChaCha20-Poly1305`. *Cost:* `node:crypto` supplies only primitives (not a Noise state machine), so Noise requires adopting an audited Noise library and ensuring nothing acts on replayable `PeerHello` in IK message 1. | **(A) Mutual TLS 1.3 (`node:tls`)** — avoids hand-writing a crypto state machine and record framing while shipping built-in OpenSSL TLS 1.3 and `exportKeyingMaterial` in Node `>=22`, accepting the small one-time cert-generation dependency. Choose (B) only if we adopt an audited Noise library and want to avoid X.509 leaf encoding altogether. |
| **D2** | **Cross-host worker lifecycle control policy** | **(A) Permanently local-only** (remote portal is read-only for remote workers; restart/stop/model changes always run on the worker's host).<br>**(B) Default-deny now, optional per-host opt-in grant in a later phase**. | **(A) Local-only through Phase 4** (strictly satisfies Failure Scenario #6); revisit opt-in host-level grants only if real multi-host workflows later prove a need. |
| **D3** | **Remote HTTPS certificate model** | **(A) Reverse-proxy-first** (loopback portal behind Caddy/Tailscale Serve/nginx) + **manual `--cert/--key` TLS 1.3** built in.<br>**(B) Built-in ACME client** inside Shrooms. | **(A) Reverse-proxy + manual `--cert/--key` TLS 1.3** — avoids embedding an ACME server/DNS-challenge engine inside the coordinator binary while supporting both LAN private CAs and public HTTPS proxies cleanly. |
| **D4** | **Optional LAN mDNS discovery** | **(A) Off by default, explicit opt-in** (advisory address hint only, opaque host hash).<br>**(B) Omit mDNS entirely** (explicit `host:port` or LAN/VPN IP in pairing offer only). | **(B) Omit mDNS in Phase 1** (simpler, zero multicast surface, pairing offer already carries the address hint); keep opt-in mDNS as a small additive follow-up if manual address entry proves annoying. |
| **D5** | **Cross-host schema compatibility policy (lockstep ledgers vs. versioned wire contract)** | **(A) Exact migration-ledger match in v1** (fail closed whenever `rooms_ledger_digest` or advertised `server_ledger_digest` differs).<br>**(B) Versioned wire contract independent of internal SQLite migration IDs** (peers interoperate across internal DB migrations as long as `protocol_version` matches). | **(A) Exact migration-ledger match in v1** — simplest fail-closed safety guarantee with zero cross-version translation bugs, **provided the operator knowingly accepts lockstep upgrades** (for reference, `v0.51.6` → `v0.52.0` added 7 `rooms.sqlite` and 7 `server.sqlite` migrations, so any migration on one host drops the peer link until both upgrade). Choose **(B)** if the two hosts are expected to upgrade on independent cadences. |

---

## 15. Summary of Planning Boundary Compliance

- **No cross-host code written.**
- **No network listeners started, no ports opened, no mDNS/LAN advertisements emitted, no pairing tokens generated.**
- **No live configuration or shared checkout modified.**
- **Whole-room migration explicitly deferred to Phase 5 (separate future plan).**
