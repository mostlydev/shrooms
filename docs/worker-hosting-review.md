# Worker Hosting and Health Review (G15)

**Status:** Draft revision 2 — Claude Code challenge (`#45533`) and multi-run `arm64` Vitest/`tsc` benchmarks incorporated; **Codex challenge pending** (not final until Codex challenges).

**Scope:** Post-v0.48.0 hosting and health architecture for `shrooms` headless workers and keepers. No implementation, release, or live server changes are part of this review.

---

## Executive Summary

Worker hosting is **not** a binary choice between native processes and containers. Each layer solves a different failure class, and the operator's long-term strategy already puts coding-harness adapters (`claude`, `codex`, `agy`) into Clawdapus with Apple containers as the macOS default while keeping a native/console mode for drop-in and interactive use.

The recommended architecture splits responsibility along **two clean seams**:

1. **Two worker tiers, not one:**
   - **Room workers (headless, Remote Control OFF by default):** stay on native headless workers + G11/G10 today, and add **Clawdapus-managed containers** (Apple `container` default on Apple Silicon, Docker Compose elsewhere) as a second `WorkerRuntime` backend once Clawdapus finishes G3 (`#447`, `#448`), G1 harness drivers, and `shrooms` adds a **host-side room RPC socket** so containerized workers can run `tt` safely without mounting host SQLite.
   - **Keepers and console drop-in sessions (interactive, Remote Control ON where supported):** stay **native** — today's live Claude keepers run in **Claude Desktop** (not terminal panes), while **Herdr's daemon** (when installed) and/or a supervised `claude remote-control` server (pending one quick probe) serve interactive console/phone drop-in. Containerized Claude keepers are blocked today because `claude_inbox` proof is host-anchored.
2. **Container runtime owns process health; `shrooms` owns turn semantics:**
   - Depend on Docker / Clawdapus built-in health monitoring, restart policies, and container teardown (`rm -f` kills wedged child trees in `0.16–0.22s`) instead of duplicating container supervision inside `shrooms`.
   - Keep **only** what a container runtime cannot know inside `shrooms`: **turn-level activity and stall recovery** (a container stays "healthy" while an LLM turn hangs at 0% CPU on an open HTTPS socket), **at-most-once input fencing** (never replaying an `uncertain` turn after a container restart), and **room membership / stick / keeper authorization**.

---

## 1. Today's Real Failures: What Hosting Changes (and What It Doesn't)

A hosting rewrite only pays off if we separate failures caused by **host process isolation** from failures in **room/daemon coordination logic**:

| Failure observed | Root cause | Mode 1: Native headless + G11/G10 | Mode 2: Herdr daemon (PTY) | Mode 3: Clawdapus containers |
|---|---|---|---|---|
| **1. `agy` vitest startup hang** (wedged `npx`/worker child tree blocking a turn for hours) | Unbounded test runner / orphan child process; no turn-level stall recovery before G10/G11. | **Mitigated by G11/G10:** `tt server turn`/`watch` surfaces the open tool; `interrupt` (`#412`) cancels the turn; G10 detects stalls using `#425` real activity time. Still relies on POSIX PGID cleanup on macOS. | **Partial visibility only:** `herdr agent read`/`attach` lets a human inspect the PTY, but Herdr has no stall watchdog, no structured tool clock, and `herdr agent wait` explicitly warns it cannot tell whether background subagents finished. | **Strongest blast-radius isolation:** per-container PID namespace + `container rm -f` (`0.16s` Apple / `0.22s` Docker) guarantees zero orphan grandchildren; VM memory/CPU caps bound runaway builds. Still needs G11/G10 to detect a 0%-CPU stalled LLM turn. |
| **2. `agy` room endpoint not returning after a same-session restart** | `shrooms` coordination & rebind seam (`recoverMembership` / `rebindSupervisedMember` requires matching `harness_session_id`, prior PID/start-time proof, and live delivery token; a mid-turn restart leaves an `uncertain` input). | **Solved in `shrooms`**, not by swapping host: G9/G11 fixed same-session resume and endpoint rebinding; G11 interrupt/steer avoids most restarts. | **Does not solve it:** Herdr `agent_resume.rs` can relaunch `agy --resume <id>` on Herdr session restore, but does not own `shrooms` room delivery tokens or `rebindSupervisedMember`. | **Does not solve it on its own:** container restarts change container ID and guest PID, breaking host-PID anchors (`#428` proved process ancestry is brittle even on the host). Requires rebinding on `session_id` + container-generation proof + delivery token. |
| **3. Lost waiting input (`#422`) & frozen `last_model_activity_at` (`#425`)** | `shrooms` SQLite wake-flush query skipped unattempted `last_status IS NULL` wakes after rebind (`#422`); adapters dropped pre-content/metadata frames (`#425`). | **Already fixed in `shrooms` (`#422`, `#425`, `#427`).** | **Worse if PTY-hosted:** Herdr PTY injection (`send-keys`/`prompt`) has no structured delivery fence or `accepted` vs `uncertain` receipt; prompt-loss risk increases. | **Same `shrooms` bridge needed:** container restart policies do not know about `shrooms` wake batches or `native_event_receipts`. Container workers must reuse the `#422`/`#425`/`#427` bridge semantics. |

**Key takeaway:** Failures #2 and #3 live in the **coordination layer** and would follow `shrooms` into Herdr or containers unchanged. Containers give a **real structural upgrade** on Failure #1 (hard PID/FS/network containment and clean teardown), **contract immutability**, and **resource isolation** — while G11 + G10 remain essential in *every* mode because container healthchecks cannot detect a semantically stalled LLM turn.

---

## 2. Mode-by-Mode Evaluation

### Mode 1: Native Headless Workers + G11/G10 Process Control (Current Baseline)

**What it is today (v0.48.0 + PR `#427`):** `tt server` owns child processes directly over native machine protocols (`agy acp --stdio`, `claude -p --input-format stream-json`, `codex app-server`, `grok` ACP stdio, `opencode serve` HTTP/SSE). It provides:
- Private `0600` turn logs, `tt server turn` / `watch` (`#409`), real per-event activity timestamps (`#425`), confirmed turn `interrupt` (`#412`), and `steer` (`#427`).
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
- **Not a reliable primary health authority for headless automation:** Herdr's own skill explicitly warns that screen-scraped `idle`/`done` neither proves background tasks/subagents finished (`agy`/`grok`) nor guarantees an unfamiliar approval dialog was caught, and `herdr` is not guaranteed to be running (`herdr status` is `not running` outside Herdr).
- **No structured delivery receipt:** `herdr agent prompt` / `send-keys` writes keystrokes into a PTY; it cannot distinguish `written` from `accepted` or prevent ambiguous replay the way `shrooms`'s JSON-RPC/stream-json adapters do.

**Verdict on Herdr's two sub-roles:**
- **As primary worker host:** **No.** Replacing structured stdio protocols (`acp`, `stream-json`, `app-server`) with PTY screen-scraping regresses turn receipts (`#427`), exact activity timestamps (`#425`), permission denial, and stall detection (G10).
- **As optional companion for pane/drop-in sessions:** **Yes, high value and low cost.** `shrooms` already uses Herdr as its preferred pane backend (`src/pane-backend.ts`). When a room member or terminal keeper runs in a Herdr pane, surfacing `herdr agent get` / `explain` (`blocked` / `working` / `idle`) as a **supplementary read-only signal** in `/who` and the portal — and offering one-step `herdr agent attach` for console drop-in — adds value without making `shrooms` depend on Herdr or weakening headless workers.

---

### Mode 3: Clawdapus Containers (Apple Containers Default on macOS; Docker Elsewhere)

Grounded directly in Clawdapus's live exploration and delivery PRs: G1 (`clawdapus#427` Codex, `#428` Claude Code + shared `HarnessCompiler` draft 3, `#430` Antigravity), G2 (`#429` Apple `container` 1.0.0 capability map & live 3-container pod spike), G3 (`#431` architecture, PR `#447` opt-in Apple pod lifecycle & watcher, issue `#448` reboot survival), Claude's host-verified Claude Code challenge (`#45533`), and our multi-run `arm64` speed benchmarks.

#### 3.1 Per-Harness Linux Container Reality (G1 Findings + Claude Code Verification)

| Harness | Runs natively on Linux arm64? | Same-path host config mount (`~/.X:ro`) | Subscription login in container | Remote Control / Desktop link |
|---|---|---|---|---|
| **Claude Code (`2.1.337`)** | **Yes** (`node:24-bookworm` / `node:22-bookworm-slim`) | **Fails:** macOS login lives in Keychain (`loggedIn: false`); `:ro` breaks SessionStart hooks (`EROFS` on `session-env`). Mounting RW is a host containment hole (worker can edit host hooks/settings). | **Pod-owned writable home** (`CLAUDE_CONFIG_DIR`) with one-time operator login inside container. `setup-token` works for `-p` but is refused by Remote Control. One home per worker means one login per worker; sharing one writable home across concurrent containers risks OAuth token-refresh races. | Outbound HTTPS only (no inbound ports); refuses API keys, `setup-token`, and `cllama`. `claude remote-control` is a **persistent server** (up to 32 sessions, `--spawn same-dir\|worktree\|session`, runs `"with no terminal to ask on"` — does **not** require a TTY). Still `SameSession: false` for our `sdk-cli` stream-json turns (headless workers have no bridge session ID). |
| **Codex (`0.172.0`)** | **Yes** (`linux/arm64`) | Whole `~/.codex:ro` breaks writable SQLite state. **Single-file `-v $CODEX_HOME/auth.json:... :ro` into a writable guest home works** (verified model-backed `exec` and `app-server` stdio on Apple `container` 1.0.0 with refresh blocked). | **Provisioned** writable home (default, one login per worker) OR **borrowed** RO `auth.json` (refresh disabled to avoid rotating host login). | No inbound port needed for stdio `app-server`; desktop SSH/remote attachment starts a separate controller (`SameSession: false`). |
| **Antigravity (`agy 1.5.25`)** | **Yes** (286 MB glibc ELF; static musl also exists, but Debian/glibc preferred because Antigravity SSH rejects musl) | **Fails:** macOS login lives in Apple Keychain (`svce="gemini"`). Headless Linux falls back to file storage under `$HOME/.gemini/...` and `$HOME/.config/antigravity/...`. Whole `~/.gemini:ro` fails (`EROFS` on logs, SQLite WAL, `config.json` atomic writes). | **Pod-owned writable home** with one-time `agy acp --login` inside container (one login per worker to avoid token/SQLite contention), or Gemini API key (routing API-key mode through `cllama` needs a Gemini SSE route in `cllama`). | Outbound reverse tunnel only (no inbound port). Rejects API keys; `agy --remote-control` requires a TTY (`bubbletea`), and `agy remote-control start` requires `systemd --user`. Antigravity App SSH needs `sshd` and starts its own language server (`SameSession: false`). |
| **Grok (`1.0.104`)** | **Unspiked** | Unspiked (likely same writable-home rule). | Unspiked; treat as **native-only** until a G1-style spike completes. | N/A |

**Critical reality check on "port passthrough + same-path config mounts":**
- **Port passthrough is not what enables Remote Control.** Both Claude Code and Antigravity Remote Control use **outbound HTTPS/reverse tunnels**, not inbound host ports. On Apple `container` 1.0.0, `127.0.0.1` port publishing hit TCP reset in G2 (`#429`), while VM IPs are directly host-reachable.
- **Same-path config mounts cannot safely carry macOS Keychain logins.** Mounting host `~/.claude` or `~/.gemini` read-only breaks the harness and still reports logged-out; mounting them read-write lets a contained worker mutate host hooks/settings. Mounting a **pod-owned writable home** at the same path preserves path ergonomics safely, with a one-time sign-in per worker (avoiding concurrent token-refresh races) or borrowed RO `auth.json` for Codex.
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

Four concrete engineering conclusions from the numbers:
1. **Container test speed on Apple Silicon is NOT a blocker** when images are native `linux/arm64` and `node_modules` + test scratch live on container-local Linux storage: Apple `container` actually ran the 39-test SQLite/child-process Vitest workload **faster than native macOS** (`1.79s` vs `3.25s`), and OrbStack `linux/arm64` was within 1.2x (`3.96s`).
2. **Enforce `linux/arm64` strictly (as Clawdapus G3 already does):** an accidental `linux/amd64` image under Rosetta degraded `tsc` by **3x** (`23.31s` vs `7.58s`).
3. **Explicit VM sizing is mandatory on Apple `container`:** the default 1 GiB VM OOM-killed `tsc --noEmit` (`rc=133`). Coding-worker pods must declare at least **`4G` RAM / `4` vCPU**.
4. **Base image & native-addon hygiene:** `node:24-bookworm-slim` omits `procps` (`/usr/bin/ps`), failing 10/39 `shrooms` process-liveness tests until `procps` is installed; and macOS `.node` addons (`better-sqlite3`, `esbuild`) cannot be shared from a host bind mount — container workers need container-local `node_modules`.

#### 3.3 Major Prerequisite: Running `tt` Inside a Container (Host SQLite & Identity Seam)

`shrooms` room state lives in host SQLite (`src/db.ts` asserts a local filesystem; concurrent SQLite WAL access across a Linux-VM-to-macOS VirtioFS share is unsafe), and `tt` CLI identity currently relies on host environment markers and host PID ancestry. **A containerized worker cannot safely open host `rooms.sqlite` over a bind mount or prove identity via host PIDs.**

Before Phase 3 can ship containerized room workers, `shrooms` needs a **host-side room RPC/proxy endpoint** (e.g., a per-worker Unix socket or authenticated host endpoint mounted/bridged into the container) so `tt` inside the container runs as a thin RPC client authenticated by a container-generation token bound to `(worker_id, generation, harness_session_id)`. This is a **larger engineering prerequisite than container rebinding** and must be designed first.

#### 3.4 Built-In Health Monitoring, Restart Policies, and Reboot Survival

- **Docker Compose:** native `HEALTHCHECK` and daemon-level `restart: unless-stopped` (survives logout/reboot automatically).
- **Apple `container` 1.0.0:** has **no** built-in Compose, healthcheck runner, or restart daemon. Clawdapus PR `#447` adds a thin, leased per-pod watcher implementing `on-failure` restarts (with exact VM-init boot-log proof) and pod-declared healthchecks, plus live `/etc/hosts` inode updates on IP change. **Reboot survival is not in v1** — it is tracked in **`clawdapus#448`** (opt-in user `launchd` agent).
- **How `shrooms` should adapt to built-in container health/restart (instead of duplicating it):**
  - **Let Clawdapus / Docker own:** container lifecycle (`up`/`down`/`ps`/`logs`), process-tree termination (`container rm -f` / `docker rm -f`), crash backoff, and container healthchecks (harness process alive + stdio bridge reachable).
  - **Keep in `shrooms`:**
    1. **Turn-level liveness & stall recovery (G11/G10):** container healthchecks only prove the process exists; `shrooms` tracks `last_model_activity_at`, `tool_started_at`, `interrupt`, and `steer`.
    2. **At-most-once delivery & restart fencing:** when Docker or Clawdapus `#447` restarts a container, `shrooms` observes the new container instance/generation, marks any in-flight turn `uncertain` (never silently replaying it), rebinds room membership using **`harness_session_id` + container-bound proof + delivery token** (not brittle host PID ancestry), and flushes only definitely-unsent waiting wakes (`#422`).
    3. **Hard hold vs auto-restart:** auth failures (`auth_required`, `wrong_auth_mode`) and `bootstrap_failed` must exit cleanly or signal `shrooms` to hold rather than crash-looping under `restart: on-failure`.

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
| **Spawn new keepers (harness + model)** | Headless Claude stream-json workers *do* write `sessions/<pid>.json` (`messagingSocketPath`, `peerProtocol: 1`), so inbox registration is structurally possible (untested whether an inbox write wakes an idle `-p` session), **but they lack console/desktop drop-in and Remote Control**. | **Best fit for interactive keepers:** Herdr (`herdr pane split` + `agent start`) gives terminal drop-in + Keychain login; **`claude remote-control`** server could give phone/web drop-in without Herdr (needs pre-G14 probe on whether its spawned sessions write `sessions/<pid>.json` + socket + ancestry). Neither spawns inside Claude Desktop. | **Blocked today for Claude keepers:** `claude_inbox` proof is host-anchored (host PID, start time, host Unix socket, host profile file, OS PID check, and legacy rows refuse `CLAUDE_CONFIG_DIR`). Needs a new container-safe keeper transport & session-bound proof. |
| **Remote Control toggle (ON for keepers, OFF by default for members)** | **Easy to keep OFF for members** (headless `sdk-cli` / ACP / app-server modes have no bridge ID). Cannot turn RC ON inside a headless turn (`SameSession: false`). | **Best fit for keeper RC ON:** Claude Desktop (native), interactive Herdr panes, or a supervised `claude remote-control` server (direct egress + host Keychain login). | **Members naturally RC OFF.** Keeper RC ON requires direct egress (no `cllama`), one-time container sign-in, and (for `agy`) TTY/`systemd --user`, plus solving the host-anchored `claude_inbox` blocker. |

---

## 4. Recommended Roadmap Order

Build **layered capabilities in order of highest operational leverage**, running two tiny Claude probes before locking G14 scope:

### Phase 1 (Now — `shrooms`): Finish Native Control & Automatic Stall Recovery
1. **Merge PR `#427` (G11 S4b `steer`)** and close **G11** after live verification on `shrooms-agy`.
2. **Implement G10 (automatic stall detection & recovery)** on top of `#425` real activity time + `#412` confirmed interrupt (interrupt-before-restart, keeper notice, never interrupting active tool output).
3. **Rationale:** G10 + G11 protects *every* hosting mode (native, Herdr, and future containers), because neither Herdr nor Docker/Apple healthchecks detect a semantically stalled LLM turn.

### Phase 1.5 (Before Locking G14 Scope — ~1 day of spikes): Two Claude Probes + In-Container `tt` RPC Design
1. **Claude probe A (`set_model` over stream-json):** test whether Claude's `set_model` control request switches model live without a same-session restart.
2. **Claude probe B (`claude remote-control` server):** test whether sessions spawned by `claude remote-control` write `sessions/<pid>.json` with a working `messagingSocketPath` and what their process ancestry looks like (determines whether G14 keeper spawn uses Herdr panes, `claude remote-control`, or both).
3. **Design the in-container `tt` host-RPC seam** (required before Phase 3 coding starts; also clarifies how container workers authenticate to `shrooms`).

### Phase 2 (`shrooms`): G14 Portal V2 + Optional Herdr Companion Signal
1. **Deliver G14** using Phase 1.5 probe results:
   - Model switching for headless workers (live `set_model` where proven, else `spec.model` + same-session restart) and pane-hosted keepers.
   - Spawning new keepers (Herdr panes and/or `claude remote-control` server, with native/tmux fallback; explicitly noting Claude Desktop sessions remain app-launched) with harness, model, and Remote Control toggle — keeping Remote Control **off** by default for room members.
2. **Add optional Herdr companion telemetry (read-only):** when `herdr` is installed and running, surface `herdr agent get`/`explain` states for pane-hosted members/keepers in `/who` and the portal, plus one-command `herdr agent attach` guidance for console drop-in. Do **not** migrate headless workers onto PTYs.

### Phase 3 (Parallel in `clawdapus`, then integrate in `shrooms`): Clawdapus Container Runtime for Room Workers
1. **Clawdapus prerequisites (already underway):**
   - G3 PR `#447` (Apple pod lifecycle + watcher) + Apple default activation (S5) + **`clawdapus#448`** (launchd reboot survival for Apple restart policies).
   - G1 harness drivers (`claude`, `codex`, `agy`) with pod-owned writable `HarnessState`, explicit VM sizing (`>=4G` RAM / `4` vCPU on Apple), `procps` in base images, and RO contract mounts.
2. **`shrooms` prerequisites & `WorkerRuntime` backend seam (`native` default + `clawdapus` opt-in per worker/room):**
   - Ship the **host-side room RPC socket** so `tt` inside a container never opens host `rooms.sqlite` over VirtioFS and authenticates via container-bound session/token proof.
   - Delegate container lifecycle, process-tree teardown, restart backoff, and container healthchecks to Clawdapus/Docker while keeping G10/G11 turn control and at-most-once `uncertain` fencing in `shrooms`.
   - Rebind restarted containers on `harness_session_id` + container-generation proof + delivery token (no host-PID assumptions).
   - Ship with **RO contract mounts**, **container-local `node_modules`**, and **per-worker worktrees**.

### Phase 4 (Deferred / Opt-In): Stick-Gated Write Remounts & Containerized Keepers
- Evaluate live stick-gated `ro`/`rw` workspace remounts (avoiding `CAP_SYS_ADMIN` in worker bounding sets unless an EBUSY-safe quiesce protocol justifies it) and a new container-safe keeper inbox transport/proof only after Phase 3 containerized workers are proven in daily use.

---

## 5. Decisions for the Operator

Please confirm or amend these five decisions (pending Codex's peer challenge):

1. **Roadmap order (Phase 1 -> 1.5 probes -> 2 -> 3 -> 4):** Confirm finishing **G11 (`#427`) + G10 (stall recovery)** first, running the two quick **Claude probes (`set_model`, `claude remote-control`)** before locking **G14**, and integrating **Clawdapus container workers** once `clawdapus` `#447`/`#448` + G1 drivers + `shrooms`'s in-container `tt` host-RPC seam are ready? *(Recommended: Yes.)*
2. **Herdr's role:** Confirm using Herdr **only as a drop-in PTY host for terminal keepers/interactive panes plus optional read-only health telemetry (`agent explain`/`attach`)**, rather than moving headless workers off structured stdio protocols onto Herdr PTYs? *(Recommended: Yes.)*
3. **Keepers vs. room workers split:** Given that live keepers today run in **Claude Desktop** and `claude_inbox` is host-anchored (blocking containerized Claude keepers without a new transport), confirm keeping **keepers native** (Claude Desktop today; Herdr and/or `claude remote-control` for G14-spawned keepers) while targeting **Clawdapus containers for headless room workers** (Remote Control off)? *(Recommended: Yes.)*
4. **Container login, base image, & VM policy:** Confirm **one pod-owned writable harness home per worker** (one-time container sign-in for Claude/`agy` to avoid concurrent token-refresh races; optional RO `auth.json` borrow for Codex), `procps` + container-local `node_modules` in Linux `arm64` worker images, and sizing Apple coding-worker VMs to at least **4 GiB RAM / 4 vCPU**? *(Recommended: Yes.)*
5. **Stick write enforcement in Phase 3:** Start containerized workers with **RO contract mounts + per-worker worktrees** (no `CAP_SYS_ADMIN` live remount in v1), and defer live `ro`/`rw` stick remounting to Phase 4? *(Recommended: Yes.)*
