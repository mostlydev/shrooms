# Worker Hosting and Health Review (G15)

**Status:** Peer-challenged by `claude` (`#45533`, confirmed `#45536`) and `codex` (`#45550`). Ready for operator review and decisions.

**Scope:** Post-v0.48.0 hosting and health architecture for `shrooms` headless workers and keepers. No implementation, release, or live server changes are part of this review.

---

## Executive Summary

Worker hosting is **not** a binary choice between native processes and containers. Each layer solves a different failure class, and the operator's long-term strategy already puts coding-harness adapters (`claude`, `codex`, `agy`) into Clawdapus with Apple containers as the macOS default while keeping a native/console mode for drop-in and interactive use.

The recommended architecture splits responsibility along **two clean seams**:

1. **Two worker tiers, not one:**
   - **Room workers (headless, Remote Control OFF by default):** stay on native headless workers + G11/G10 today, and add **Clawdapus-managed containers** (Apple `container` default on Apple Silicon once reboot/reconciliation gates pass; Docker Compose elsewhere and for early opt-in pilots) as a second `WorkerRuntime` backend alongside a **host-side room RPC socket** so containerized workers can run `tt` safely without mounting host SQLite.
   - **Keepers and console drop-in sessions (interactive, Remote Control ON where supported):** stay **native** — today's live Claude keepers run in **Claude Desktop** (not terminal panes), while **Herdr's daemon** (selected from active pane context, not merely installation) and/or a supervised `claude remote-control` server (pending one quick probe) serve interactive console/phone drop-in. Containerized Claude keepers are blocked today because `claude_inbox` proof is host-anchored.
2. **Container runtime owns container lifecycle; `shrooms` owns writer fencing and turn semantics:**
   - Depend on Docker / Clawdapus built-in container lifecycle, process-tree cleanup (`rm -f` in `0.16–0.22s`), restart policies (triggered on **container exit**, not health failure — requiring one worker per lifecycle unit with explicit harness-exit propagation), and container health checks.
   - Keep **three health signals distinct** — **runtime health**, **bridge readiness**, and **turn stall** — and keep inside `shrooms` what no container runtime can know: **desired run/stop/hold control** (blocking writes during transitions), **turn-level activity & stall recovery** (G11/G10), **writer-level generation fencing** (not just container ID, since Docker reuses container IDs across restarts), and **room/keeper authorization**.

---

## 1. Today's Real Failures: What Hosting Changes (and What It Doesn't)

A hosting rewrite only pays off if we separate failures caused by **host process isolation** from failures in **room/daemon coordination logic**:

| Failure observed | Root cause | Mode 1: Native headless + G11/G10 | Mode 2: Herdr daemon (PTY) | Mode 3: Clawdapus containers |
|---|---|---|---|---|
| **1. `agy` vitest startup hang** (wedged `npx`/worker child tree blocking a turn for hours) | Unbounded test runner / orphan child process; no turn-level stall recovery before G10/G11. | **Mitigated by G11/G10:** `tt server turn`/`watch` surfaces the open tool; `interrupt` (`#412`) cancels the turn; G10 detects stalls using `#425` real activity time. Still relies on POSIX PGID cleanup on macOS. | **Partial visibility only:** `herdr agent read`/`attach` lets a human inspect the PTY, but Herdr has no stall watchdog, no structured tool clock, and `herdr agent wait` explicitly warns it cannot tell whether background subagents finished. | **Strongest blast-radius isolation:** per-container PID namespace + `container rm -f` (`0.16s` Apple / `0.22s` Docker) guarantees zero orphan grandchildren; VM memory/CPU caps bound runaway builds. Still needs G11/G10 to detect a 0%-CPU stalled LLM turn. |
| **2. `agy` room endpoint not returning after a same-session restart** | `shrooms` coordination & rebind seam (`recoverMembership` / `rebindSupervisedMember` requires matching `harness_session_id`, prior PID/start-time proof, and live delivery token; a mid-turn restart leaves an `uncertain` input). | **Solved in `shrooms`**, not by swapping host: G9/G11 fixed same-session resume and endpoint rebinding; G11 interrupt/steer avoids most restarts. | **Does not solve it:** Herdr `agent_resume.rs` can relaunch `agy --resume <id>` on Herdr session restore, but does not own `shrooms` room delivery tokens or `rebindSupervisedMember`. | **Does not solve it on its own:** container restarts change guest PID/incarnation (and Docker can reuse the same container ID). Requires binding host-observed runtime incarnation + `shrooms` generation + exact `harness_session_id` + room, fencing old-generation writers/acks. |
| **3. Lost waiting input (`#422`) & frozen `last_model_activity_at` (`#425`)** | `shrooms` SQLite wake-flush query skipped unattempted `last_status IS NULL` wakes after rebind (`#422`); adapters dropped pre-content/metadata frames (`#425`). | **Already fixed in `shrooms` (`#422`, `#425`; `#427` steer pending rebase onto `#429`).** | **Worse if PTY-hosted:** Herdr PTY injection (`send-keys`/`prompt`) has no structured delivery fence or `accepted` vs `uncertain` receipt; prompt-loss risk increases. | **Same `shrooms` bridge needed:** container restart policies do not know about `shrooms` wake batches or `native_event_receipts`. Container workers must reuse the `#422`/`#425`/`#427` bridge semantics. |

**Key takeaway:** Failures #2 and #3 live in the **coordination layer** and would follow `shrooms` into Herdr or containers unchanged. Containers give a **real structural upgrade** on Failure #1 (hard PID/FS/network containment and clean teardown), **contract immutability**, and **resource isolation** — while G11 + G10 remain essential in *every* mode because container healthchecks cannot detect a semantically stalled LLM turn.

---

## 2. Mode-by-Mode Evaluation

### Mode 1: Native Headless Workers + G11/G10 Process Control (Current Baseline)

**What it is today (v0.48.0; PR `#427` steer pending rebase onto `#429`):** `tt server` owns child processes directly over native machine protocols (`agy acp --stdio`, `claude -p --input-format stream-json`, `codex app-server`, `grok` ACP stdio, `opencode serve` HTTP/SSE). It provides:
- Private `0600` turn logs, `tt server turn` / `watch` (`#409`), real per-event activity timestamps (`#425`), confirmed turn `interrupt` (`#412`), and `steer` (`#427`, pending rebase).
- Reboot survival with serialized boot launches and transient retry backoff (G9).
- Zero container overhead (`tsc --noEmit` median **4.45s**, `vitest` 2-suite median **3.25s**), direct access to macOS Keychain subscriptions for all five harnesses, and direct host SQLite access for `tt`.

**What it lacks:**
- **No console drop-in:** you can `watch`, `interrupt`, and `steer`, but you cannot attach an interactive terminal to a running headless worker's stdio pipe.
- **Weak filesystem/process containment:** an unrestricted worker runs as the host user; contract files (`AGENTS.md`, skills) are advisory rather than kernel-enforced `:ro`, and stick-holder write exclusivity is social rather than OS-enforced.
- **Single-host process-group cleanup:** relies on POSIX PGIDs rather than a Linux PID namespace.

---

### Mode 2: Herdr's Daemon (`herdr` 0.9.5) — Health Signal vs. Worker Host

Inspected from the installed binary (`herdr 0.9.5`, protocol 22) and source (`src/pane/agent_detection.rs`, `src/detect/manifests/*.toml`, `src/agent_resume.rs`, `src/persist/restore.rs`), plus `shrooms`'s existing integration (`src/herdr.ts`, `src/pane-backend.ts`).

**What Herdr's daemon actually does:**
- **Persistent PTY panes & interactive drop-in:** owns long-lived PTYs across client detach/reattach, live TUI `herdr agent attach`, `herdr agent read`, `send-keys`, `prompt`, and SSH `--machine` forwarding.
- **Manifest-driven state detection for all 5 harnesses:** ships TOML screen/OSC-title detection rules (`claude.toml`, `codex.toml`, `antigravity.toml`, `grok.toml`, `opencode.toml`) producing `idle`, `working`, `blocked`, `done`, and `unknown`, inspected via `herdr agent wait` and `herdr agent explain --json`.
- **Session snapshot & agent resume on Herdr restore:** `agent_resume.rs` can relaunch `claude --resume`, `codex resume`, `agy --resume`, `grok --resume`, and `opencode` when restoring a Herdr session.

**What Herdr's daemon does *not* do (verified in source and `herdr --skill`):**
- **No crash-restart watchdog or health supervisor:** Herdr records `pane_exited` when a child exits; it does not auto-restart crashed workers, enforce backoff, or detect 0%-CPU stalled turns.
- **Not a reliable primary health authority for headless automation:** Herdr's own skill explicitly warns that screen-scraped `idle`/`done` neither proves background tasks/subagents finished (`agy`/`grok`) nor guarantees an unfamiliar approval dialog was caught; a retained identity does not mean the agent is in the foreground; and `herdr` is not guaranteed to be running outside a Herdr session (`herdr status` is `not running`).
- **No structured delivery receipt:** `herdr agent prompt` / `send-keys` writes keystrokes into a PTY; it cannot distinguish `written` from `accepted` or prevent ambiguous replay the way `shrooms`'s JSON-RPC/stream-json adapters do.

**Verdict on Herdr's two sub-roles:**
- **As primary worker host:** **No.** Replacing structured stdio protocols (`acp`, `stream-json`, `app-server`) with PTY screen-scraping regresses turn receipts (`#427`), exact activity timestamps (`#425`), permission denial, and stall detection (G10).
- **As optional companion for pane/drop-in sessions:** **Yes, with strict boundaries.** `shrooms` selects Herdr from **active pane context** (`HERDR_ENV` / pane session), not merely because `herdr` is installed on PATH. Advisory `herdr agent get` / `explain` state must be tied to the **current pane occupant and freshness**, treating `unknown` or unavailable as *not* idle. `herdr agent attach` remains strictly explicit operator navigation — never authentication, health gating, or prompt injection.

---

### Mode 3: Clawdapus Containers (Apple Containers Default on macOS; Docker Elsewhere)

Grounded directly in Clawdapus's live exploration and delivery PRs: G1 (`clawdapus#427` Codex, `#428` Claude Code + shared `HarnessCompiler` draft 3, `#430` Antigravity), G2 (`#429` Apple `container` 1.0.0 capability map & live 3-container pod spike), G3 (`#431` architecture, PR `#447` opt-in Apple pod lifecycle & watcher, issue `#448` reboot survival), Claude's host-verified Claude Code challenge (`#45533`), Codex's runtime/auth challenge (`#45550`), and our multi-run `arm64` speed benchmarks.

#### 3.1 Per-Harness Linux Container Reality (G1 Findings + Peer Challenges)

| Harness | Runs natively on Linux arm64? | Same-path host config mount (`~/.X:ro`) | Subscription login in container | Remote Control / Desktop link |
|---|---|---|---|---|
| **Claude Code (`2.1.337`)** | **Yes** (`node:24-bookworm` / `node:22-bookworm-slim`) | **Fails:** macOS login lives in Keychain (`loggedIn: false`); `:ro` breaks SessionStart hooks (`EROFS` on `session-env`). Mounting RW is a host containment hole (worker can edit host hooks/settings). | **Provisioned pod-owned writable home** (`CLAUDE_CONFIG_DIR`) with one-time operator login per worker. `setup-token` works for `-p` but is refused by Remote Control. Sharing one writable home across concurrent containers risks OAuth token-refresh races. | Outbound HTTPS only (no inbound ports); refuses API keys, `setup-token`, and `cllama`. `claude remote-control` is a **persistent server** (up to 32 sessions, `--spawn same-dir\|worktree\|session`, runs `"with no terminal to ask on"` — does **not** require a TTY). Still `SameSession: false` for our `sdk-cli` stream-json turns. |
| **Codex (`0.172.0`)** | **Yes** (`linux/arm64`) | Whole `~/.codex:ro` breaks writable SQLite state; keep a **stable guest worktree path and persistent single-writer guest `CODEX_HOME`**. Single-file `-v $CODEX_HOME/auth.json:... :ro` worked in a short no-refresh spike (`refreshToken: false`), **but** RO `auth.json` is still a readable account credential and does not prove token rotation is safe under normal long-running use. | **Prefer provisioned per-worker login** (persistent single-writer `CODEX_HOME`). Treat RO `auth.json` borrowing as opt-in for trusted short rehearsals only, with expiry holding as `auth_required` rather than restart-looping. API keys are **not** drop-in for `shrooms`'s managed Codex adapter (which requires ChatGPT login). | Keep dedicated `app-server` stdio, exact thread/turn checks, and explicit sandbox/approval-policy verification. No inbound port needed; desktop SSH/remote attachment starts a separate controller (`SameSession: false`). |
| **Antigravity (`agy 1.5.25`)** | **Yes** (286 MB glibc ELF; static musl also exists, but Debian/glibc preferred because Antigravity SSH rejects musl) | **Fails:** macOS login lives in Apple Keychain (`svce="gemini"`). Headless Linux falls back to file storage under `$HOME/.gemini/...` and `$HOME/.config/antigravity/...`. Whole `~/.gemini:ro` fails (`EROFS` on logs, SQLite WAL, `config.json` atomic writes). | **Provisioned pod-owned writable home** with one-time `agy acp --login` per worker (avoiding token/SQLite contention), or Gemini API key (routing API-key mode through `cllama` needs a Gemini SSE route in `cllama`). | Outbound reverse tunnel only (no inbound port). Rejects API keys; `agy --remote-control` requires a TTY (`bubbletea`), and `agy remote-control start` requires `systemd --user`. Antigravity App SSH needs `sshd` and starts its own language server (`SameSession: false`). |
| **Grok (`1.0.104`)** | **Unspiked** | Unspiked (likely same writable-home rule). | Unspiked; treat as **native-only** until a G1-style spike completes. | N/A |

**Critical reality check on "port passthrough + same-path config mounts":**
- **Port passthrough is not what enables Remote Control.** Both Claude Code and Antigravity Remote Control use **outbound HTTPS/reverse tunnels**, not inbound host ports. On Apple `container` 1.0.0, `127.0.0.1` port publishing hit TCP reset in G2 (`#429`), while VM IPs are directly host-reachable.
- **Same-path config mounts cannot safely carry macOS Keychain logins.** Mounting host `~/.claude` or `~/.gemini` read-only breaks the harness and still reports logged-out; mounting them read-write lets a contained worker mutate host hooks/settings. Mounting a **pod-owned writable home** at the same path preserves path ergonomics safely, with a provisioned per-worker sign-in (avoiding concurrent token-refresh races).
- **No harness attaches Remote Control to a headless stdio supervisor turn (`SameSession: false`).** However, `claude remote-control` *is* a headless-capable server that could serve phone/web drop-in without a TTY — making it worth a small pre-G14 probe alongside Herdr and Claude Desktop.

#### 3.2 Same-Host `arm64` Speed Benchmarks (`n=3`, Node 24, `shrooms` Repository)

Measured on this host (`Apple container 1.0.0`, `Docker/OrbStack 29.8.2`, `Node 24`, native `linux/arm64` on both runtimes; `n=3` runs each, reporting median and min–max spread):

| Workload (`shrooms`, `arm64`, `n=3`) | Native macOS (`v24.15.0`) | Apple `container` 1.0.0 (`-m 4G -c 4`, `v24.23.0`) | Docker / OrbStack 29.8.2 (`linux/arm64`, `v24.22.3`) |
|---|---|---|---|
| Cold startup (`node -v`, `n=1`) | `0.02s` | `3.07s` (per-container VM boot) | `0.79s` |
| `tsc --noEmit` over `:ro` bind mount | **`4.45s`** (`4.23–4.57s`) | **`8.18s`** (`8.13–8.38s`; ~`5.1s` steady-state) | **`7.58s`** (`7.56–8.09s`; **`23.31s`** if accidental `amd64`/Rosetta!) |
| `npm ci` (container-local FS, `n=1`) | — | `9.64s` | `8.96s` |
| **Vitest** (`server-antigravity` + `restart-survival`, 39 SQLite + child-process tests, container-local FS) | **`3.25s`** (`3.24–3.36s`) | **`1.79s`** (`1.72–1.85s` — **1.8x faster than native**) | **`3.96s`** (`3.81–4.09s` — 1.2x native) |
| Apple `container` default 1 GiB VM (`tsc`) | — | **OOM crash (`rc=133` at 9.4s)** | — |

Four concrete engineering conclusions from the pilot comparison:
1. **Container test speed on Apple Silicon is NOT a blocker** when images are native `linux/arm64` and `node_modules` + test scratch live on container-local Linux storage: Apple `container` ran the 39-test SQLite/child-process Vitest workload **faster than native macOS** (`1.79s` vs `3.25s`), and OrbStack `linux/arm64` was within 1.2x (`3.96s`).
2. **Enforce `linux/arm64` strictly (as Clawdapus G3 already does):** an accidental `linux/amd64` image under Rosetta degraded `tsc` by **3x** (`23.31s` vs `7.58s`).
3. **Explicit VM sizing is required for Node/TS worker workloads on Apple `container`:** the default 1 GiB VM OOM-killed `tsc --noEmit` (`rc=133`). These runs establish **`4 GiB` RAM / `4` vCPU as a pilot baseline for `shrooms`-sized Node/TS workloads** (not a universal minimum for every project — pods should declare resource sizing per workload).
4. **Base image & native-addon hygiene:** `node:24-bookworm-slim` omits `procps` (`/usr/bin/ps`), failing 10/39 `shrooms` process-liveness tests until `procps` is installed; and macOS `.node` addons (`better-sqlite3`, `esbuild`) cannot be shared from a host bind mount — container workers need container-local `node_modules`.

#### 3.3 Major Prerequisite: In-Container `tt` Room RPC & Writer Fencing

`shrooms` room state lives in host SQLite (`src/db.ts` asserts a local filesystem; concurrent SQLite WAL access across a Linux-VM-to-macOS VirtioFS share is unsafe), and `tt` CLI identity currently derives from host env and host PID ancestry. **A containerized worker cannot safely open host `rooms.sqlite` over a bind mount or prove identity via host PIDs or guest paths.**

Before Phase 3 ships containerized room workers, `shrooms` needs a **host-side room RPC/proxy endpoint** with strict writer fencing:
- **Separate credentials:** keep **room-RPC credentials separate from delivery tokens**, and never trust a guest path or self-claimed identity as authority.
- **Fence the writer, not just the container ID:** Docker can restart the **same container ID** (and a bridge reconnect can occur without any container reboot). Bind **host-observed runtime incarnation (container instance + boot/start timestamp) + `shrooms` generation + exact `harness_session_id` + room**. Note that Codex internal threads inherit process env, so a process-wide env token alone cannot prove which Codex thread is bound — exact thread/session correlation remains mandatory.
- **Required Phase 3 acceptance tests:** crash before vs. after the write fence, stale endpoint refusal, daemon reconnect/restart, `pause`/`stop` racing a runtime restart, only definitely-unsent input continues (`#422`), and a fresh session never inherits prior room membership.

#### 3.4 Built-In Health Monitoring, Restart Policies, and Reboot Survival

- **What built-in restart policies actually trigger on:**
  - **Docker Compose:** `restart: unless-stopped` / `on-failure` triggers on **container exit** (NOT on `HEALTHCHECK` failure) and survives reboot only when the Docker engine itself starts back up.
  - **Apple `container` 1.0.0 + Clawdapus PR `#447`:** `#447` explicitly states **health failure does not restart a container**, and `on-failure` requires proven VM-init exit. **Reboot survival is not in v1** (deferred to **`clawdapus#448`** opt-in `launchd` agent).
  - **Critical consequence:** if a harness runs as an `exec` child inside a persistent pod container, the harness exiting does **not** necessarily trigger Docker or Apple restart policies! **Use one worker per container lifecycle unit with explicit harness-exit propagation** (so harness exit == container exit), or name a single explicit owner of child restart.
- **How `shrooms` adapts to built-in container lifecycle (instead of duplicating it):**
  - **Let Clawdapus / Docker own:** container lifecycle (`up`/`down`/`ps`/`logs`), process-tree termination (`container rm -f` / `docker rm -f`), exit-driven restart backoff, and container health checks.
  - **Keep three signals distinct and keep `shrooms` in charge of coordination:**
    1. **Runtime health** (container/VM alive and healthy) vs. **bridge readiness** (stdio/RPC channel attached and verified) vs. **turn stall** (G11/G10 activity clock — the only signal that catches a 0%-CPU hung LLM turn).
    2. **Desired `run`/`stop`/`hold` ownership:** `shrooms` blocks writes during transitions, fences old-generation intake/writes/acks before proving new readiness, and ensures auth/bootstrap holds (`auth_required`, `wrong_auth_mode`, `bootstrap_failed`) stop/hold cleanly rather than fighting runtime restart loops.

#### 3.5 Read-Only Contract Mounts and Stick-Gated Write Access

- **Read-only contract mounts (`AGENTS.md`, skills, room policies):** ready on both Docker and Apple `container` (`#431` / `#447` stage single files in private pod-owned dirs so `-v file:file:ro` cannot expose sibling host files; nested RO child under RW workspace enforces `EROFS`).
- **Stick-gated write enforcement (write access only for the stick holder):**
  - Live bind remount works on Docker (`nsenter`, ~`0.4s`, needs privileged host-PID helper) and on Apple `container` (`container exec -u 0 mount -o remount,bind,ro`, ~`0.05s`, requires `CAP_SYS_ADMIN` in the container's bounding set).
  - Both fail with `EBUSY` (`mount point is busy`) if the worker holds any file open for writing, and `CAP_SYS_ADMIN` in a worker's bounding set is a meaningful security trade-off.
  - **Recommendation:** ship **read-only contract mounts + isolated worktrees** in Phase 3; treat live stick-gated `ro`/`rw` workspace remounting as an **opt-in Phase 4 capability** only after turn-idle quiescing (or separate RO reviewer vs RW implementer mounts) is proven safe.

---

## 3. How Each Mode Serves G14 (Portal Themes V2)

G14 adds three portal controls: **model switching per harness**, **spawning new keepers (harness + model)**, and **toggling Remote Control (ON for keepers, OFF by default for members)**.

**Important baseline fact from this host (`#45533`):** all four live keeper-class Claude sessions today run inside **Claude Desktop** (`entrypoint: claude-desktop` with bridge session IDs), *not* in terminal or Herdr panes. No CLI to spawn a new Claude Desktop session has been verified; spawning keepers via Herdr or `claude remote-control` creates a *different* kind of keeper than the operator currently uses.

| G14 capability | Mode 1: Native headless | Mode 2: Native interactive (Claude Desktop / Herdr PTY / `claude remote-control`) | Mode 3: Clawdapus containers |
|---|---|---|---|
| **Switch model per harness** | **Works today via `spec.model` + same-session restart** (`--model` + `--resume`). **Pre-G14 probe:** installed Claude binary contains `set_model` / `set_permission_mode` control-request strings (unproven); if `set_model` works live over stream-json, Claude needs no restart. | **Works for Herdr/terminal panes** (relaunch with `--model` + `--resume`, or `/model`). Claude Desktop sessions are controlled in-app. | **Works via pod spec recreate** (pod-owned harness home preserves session; ~3s VM restart on Apple), or live `set_model` if supported. |
| **Spawn new keepers (harness + model)** | Headless Claude stream-json workers *do* write `sessions/<pid>.json` (`messagingSocketPath`, `peerProtocol: 1`), so inbox registration is structurally possible (untested whether an inbox write wakes an idle `-p` session), **but they lack console/desktop drop-in and Remote Control**. | **Best fit for interactive keepers:** Herdr (`herdr pane split` + `agent start`, when in Herdr pane context) gives terminal drop-in + Keychain login; **`claude remote-control`** server could give phone/web drop-in without Herdr (needs pre-G14 probe on whether its spawned sessions write `sessions/<pid>.json` + socket + ancestry). Neither spawns inside Claude Desktop. | **Blocked today for Claude keepers:** `claude_inbox` proof is host-anchored (host PID, start time, host Unix socket, host profile file, OS PID check, and legacy rows refuse `CLAUDE_CONFIG_DIR`). Needs a new container-safe keeper transport & session-bound proof. |
| **Remote Control toggle (ON for keepers, OFF by default for members)** | **Easy to keep OFF for members** (headless `sdk-cli` / ACP / app-server modes have no bridge ID). Cannot turn RC ON inside a headless turn (`SameSession: false`). | **Best fit for keeper RC ON:** Claude Desktop (native), interactive Herdr panes, or a supervised `claude remote-control` server (direct egress + host Keychain login). | **Members naturally RC OFF.** Keeper RC ON requires direct egress (no `cllama`), one-time container sign-in, and (for `agy`) TTY/`systemd --user`, plus solving the host-anchored `claude_inbox` blocker. |

---

## 4. Recommended Roadmap Order

Sequence work for **highest operational leverage without artificial blocking** — keeping interactive control (G11/G10) before G14, while allowing the room-RPC design and an opt-in Docker/Apple scratch pilot to advance in parallel with G14 instead of waiting for full G14 or `clawdapus#448`:

### Phase 1 (Now — `shrooms`): Finish Native Control & Automatic Stall Recovery
1. **Rebase and merge PR `#427` (G11 S4b `steer`)** onto `master` (`150c322`+) and close **G11** after live verification on `shrooms-agy`.
2. **Implement G10 (automatic stall detection & recovery)** on top of `#425` real activity time + `#412` confirmed interrupt (interrupt-before-restart, keeper notice, never interrupting active tool output).
3. **Rationale:** G10 + G11 protects *every* hosting mode (native, Herdr, and future containers), because neither Herdr nor Docker/Apple healthchecks detect a semantically stalled LLM turn.

### Phase 1.5 (Before Locking G14 Scope — ~1 day of spikes): Two Claude Probes + Room-RPC Design
1. **Claude probe A (`set_model` over stream-json):** test whether Claude's `set_model` control request switches model live without a same-session restart.
2. **Claude probe B (`claude remote-control` server):** test whether sessions spawned by `claude remote-control` write `sessions/<pid>.json` with a working `messagingSocketPath` and what their process ancestry looks like (informs G14 keeper spawn).
3. **Design the in-container `tt` host-RPC & writer-fencing seam** (separate room-RPC credentials from delivery tokens; runtime-incarnation + generation + session binding). This design does **not** need to wait for G14 or `clawdapus#448`.

### Phase 2 (`shrooms`, in parallel with Phase 3a opt-in container pilot): G14 Portal V2 + Advisory Herdr Companion
1. **Deliver G14** using Phase 1.5 probe results:
   - Model switching for headless workers (live `set_model` where proven, else `spec.model` + same-session restart) and pane-hosted keepers.
   - Spawning new keepers (Herdr panes when in Herdr context and/or `claude remote-control` server, with native/tmux fallback; explicitly noting Claude Desktop sessions remain app-launched) with harness, model, and Remote Control toggle — keeping Remote Control **off** by default for room members.
2. **Add optional advisory Herdr telemetry (read-only):** selected from pane context (not merely installed), tied to current pane occupant and freshness (`unknown`/unavailable is never `idle`), with `herdr agent attach` strictly as explicit operator navigation (never auth, health gating, or prompt injection). Do **not** migrate headless workers onto PTYs.

### Phase 3 (Two clear gates: 3a Opt-In Pilot -> 3b Unattended Apple Default): Clawdapus Container Workers
- **Phase 3a — Opt-in Docker / Apple scratch pilot (does NOT wait on full G14 or `clawdapus#448`):**
  - Build on `shrooms`'s host-side room RPC socket + writer-fencing seam and Clawdapus G1 harness drivers (`claude`, `codex`, `agy`) + PR `#447`.
  - Enforce **one worker per container lifecycle unit** with explicit harness-exit propagation, separate runtime health / bridge readiness / turn stall signals, provisioned per-worker writable homes (with `procps` + container-local `node_modules` + RO contract mounts + stable worktrees), and the full writer-fencing crash/race test suite.
- **Phase 3b — Promote Apple `container` to unattended default:**
  - Gate strictly on **`clawdapus#448`** (reboot survival & reconciliation evidence), Docker/Apple runtime parity, and sustained real worker workload evidence from the Phase 3a pilot.

### Phase 4 (Deferred / Opt-In): Stick-Gated Write Remounts & Containerized Keepers
- Evaluate live stick-gated `ro`/`rw` workspace remounts (avoiding `CAP_SYS_ADMIN` in worker bounding sets unless an EBUSY-safe quiesce protocol justifies it) and a new container-safe keeper inbox transport/proof only after Phase 3 containerized workers are proven in daily use.

---

## 5. Decisions for the Operator

Please confirm or amend these five decisions so the room can sequence G10, G14, and the Clawdapus integration cleanly:

1. **Roadmap order (Phase 1 -> 1.5 probes -> Phase 2 G14 in parallel with Phase 3a opt-in container pilot -> Phase 3b unattended Apple default gated on `#448` -> Phase 4):** Confirm finishing **G11 (`#427`) + G10 (stall recovery)** first, running the two quick **Claude probes** before locking G14, allowing an **opt-in Docker/Apple pilot + room-RPC design** without waiting for full G14 or `#448`, and gating **unattended Apple-default promotion** on `clawdapus#448` reboot/reconciliation evidence? *(Recommended: Yes.)*
2. **Herdr's role:** Confirm keeping Herdr **optional and pane-context-selected** — for interactive terminal drop-in (`attach`) and advisory occupant/freshness telemetry (`unknown` is not `idle`) — rather than moving headless workers off structured stdio protocols onto Herdr PTYs? *(Recommended: Yes.)*
3. **Keepers vs. room workers split:** Given that live keepers today run in **Claude Desktop** and `claude_inbox` is host-anchored (blocking containerized Claude keepers without a new transport), confirm keeping **keepers native** (Claude Desktop today; Herdr and/or `claude remote-control` for G14-spawned keepers) while targeting **Clawdapus containers for headless room workers** (Remote Control off)? *(Recommended: Yes.)*
4. **Container lifecycle, login, & sizing policy:** Confirm **one worker per container lifecycle unit** (explicit exit propagation, writer-fenced on runtime incarnation + generation + session, separate room-RPC vs delivery tokens), **provisioned per-worker writable homes** (RO `auth.json` borrow opt-in for trusted short Codex rehearsals only), `procps` + container-local `node_modules` in native `linux/arm64` images, and workload-declared VM sizing (using `4 GiB / 4 vCPU` as the pilot baseline for `shrooms`-sized Node/TS repos)? *(Recommended: Yes.)*
5. **Stick write enforcement in Phase 3:** Start containerized workers with **RO contract mounts + per-worker worktrees** (no `CAP_SYS_ADMIN` live remount in v1), and defer live `ro`/`rw` stick remounting to Phase 4? *(Recommended: Yes.)*
