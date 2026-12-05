# Worker Hosting and Health Review (G15)

**Status:** Draft for peer challenge (`claude`, `codex`) and operator decision.  
**Scope:** Post-v0.48.0 hosting and health architecture for `shrooms` headless workers and keepers. No implementation, release, or live server changes are part of this review.

---

## Executive Summary

Worker hosting is **not** a binary choice between native processes and containers. Each layer solves a different failure class, and the operator's long-term strategy already puts coding-harness adapters (`claude`, `codex`, `agy`) into Clawdapus with Apple containers as the macOS default while keeping a native/console mode for drop-in and interactive use.

The recommended architecture splits responsibility along **two clean seams**:

1. **Two worker tiers, not one:**
   - **Room workers (headless, Remote Control OFF by default):** stay on native headless workers + G11/G10 today, and add **Clawdapus-managed containers** (Apple `container` default on Apple Silicon, Docker Compose elsewhere) as a second `WorkerRuntime` backend once Clawdapus finishes G3 (`#447`, `#448`) and G1 harness drivers.
   - **Keepers and console drop-in sessions (interactive, Remote Control ON where supported):** stay **native** — and use **Herdr's daemon when installed** for persistent PTY panes, interactive `attach`, and `herdr agent explain`/`wait` visibility, rather than forcing interactive sessions through a container without a TTY or Keychain.
2. **Container runtime owns process health; `shrooms` owns turn semantics:**
   - Depend on Docker / Clawdapus built-in health monitoring, restart policies, and container teardown (`rm -f` kills wedged child trees in `0.16–0.22s`) instead of duplicating container supervision inside `shrooms`.
   - Keep **only** what a container runtime cannot know inside `shrooms`: **turn-level activity and stall recovery** (a container is still "healthy" while an LLM turn hangs at 0% CPU on an open HTTPS socket), **at-most-once input fencing** (never replaying an `uncertain` turn after a container restart), and **room membership / stick / keeper authorization**.

---

## 1. Today's Real Failures: What Hosting Changes (and What It Doesn't)

A hosting rewrite only pays off if we are honest about which recent failures came from **host process isolation** versus **room/daemon coordination logic**:

| Failure observed | Root cause | Mode 1: Native headless + G11/G10 | Mode 2: Herdr daemon (PTY) | Mode 3: Clawdapus containers |
|---|---|---|---|---|
| **1. `agy` vitest startup hang** (wedged `npx`/worker child tree blocking a turn for hours) | Unbounded test runner / orphan child process; no turn-level stall recovery before G10/G11. | **Mitigated by G11/G10:** `tt server turn`/`watch` surfaces the open tool; `interrupt` (`#412`) cancels the turn; G10 detects stalls using `#425` real activity time. Still relies on POSIX process-group cleanup on macOS. | **Partial visibility only:** `herdr agent read`/`attach` lets a human inspect the PTY, but Herdr has no stall watchdog, no structured tool clock, and `herdr agent wait` explicitly warns it cannot tell whether background subagents finished. | **Strongest blast-radius isolation:** per-container PID namespace + `container rm -f` (`0.16s` Apple / `0.22s` Docker) guarantees zero orphan grandchildren; VM memory/CPU caps bound runaway builds. Still needs G11/G10 to detect an idle-CPU model stall. |
| **2. `agy` room endpoint not returning after a same-session restart** | `shrooms` coordination & rebind seam (`recoverMembership` / `rebindSupervisedMember` requires matching `harness_session_id`, prior PID/start-time proof, and live delivery token; a restart mid-turn also leaves an `uncertain` input). | **Solved in `shrooms`**, not by swapping host: G9/G11 fixed same-session resume and endpoint rebinding; G11 interrupt/steer eliminates most restarts altogether. | **Does not solve it:** Herdr `agent_resume.rs` can relaunch `agy --resume <id>` on Herdr session restore, but does not own `shrooms` room delivery tokens or `rebindSupervisedMember`. | **Does not solve it on its own:** container restarts change PID/container ID and break host-PID anchors unless `shrooms` adapts its rebind proof to container-instance identity (e.g., Clawdapus pod/service generation + delivery token). |
| **3. Lost waiting input (`#422`) & frozen `last_model_activity_at` (`#425`)** | `shrooms` SQLite wake-flush query skipped unattempted `last_status IS NULL` wakes after rebind (`#422`); adapters dropped pre-content/metadata frames (`#425`). | **Already fixed in `shrooms` (`#422`, `#425`, `#427`).** | **Worse if PTY-hosted:** Herdr PTY injection (`send-keys`/`prompt`) has no structured delivery fence or `accepted` vs `uncertain` receipt; prompt-loss risk increases. | **Same `shrooms` bridge needed:** container restart policies do not know about `shrooms` wake batches or `native_event_receipts`. Adapting `shrooms` to container workers must reuse the `#422`/`#425`/`#427` bridge semantics, not bypass them. |

**Key takeaway:** Failures #2 and #3 live in the **coordination layer** and would follow `shrooms` into Herdr or containers unchanged. Containers give a **real structural upgrade** on Failure #1 (hard PID/FS/network containment and clean teardown), **contract immutability**, and **resource isolation** — while G11 + G10 remain essential in *every* mode because container healthchecks cannot detect a semantically stalled LLM turn.

---

## 2. Mode-by-Mode Evaluation

### Mode 1: Native Headless Workers + G11/G10 Process Control (Current Baseline)

**What it is today (v0.48.0 + PR `#427`):** `tt server` owns child processes directly over native machine protocols (`agy acp --stdio`, `claude -p --input-format stream-json`, `codex app-server`, `grok` ACP stdio, `opencode serve` HTTP/SSE). It provides:
- Private `0600` turn logs, `tt server turn` / `watch` (`#409`), real per-event activity timestamps (`#425`), confirmed turn `interrupt` (`#412`), and `steer` (`#427`).
- Reboot survival with serialized boot launches and transient retry backoff (G9).
- Zero container overhead (`tsc --noEmit` in **4.49s**, cold `node -v` in **0.02s**), direct access to macOS Keychain subscriptions for all five harnesses, and direct native addons (`better-sqlite3`, `esbuild`).

**What it lacks:**
- **No console drop-in:** you can `watch`, `interrupt`, and `steer`, but you cannot attach a live interactive terminal to a running headless worker's stdio pipe.
- **Weak filesystem/process containment:** a `--dangerously-skip-permissions` / `danger-full-access` worker runs as the host user; contract files (`AGENTS.md`, skills) are advisory rather than kernel-enforced `:ro`, and stick-holder write exclusivity is social rather than OS-enforced.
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
- **Not a reliable primary health authority for headless automation:** Herdr's own skill explicitly documents that screen-scraped `idle`/`done` neither proves background tasks/subagents finished (`agy`/`grok`) nor guarantees an unfamiliar approval dialog was caught, and `herdr` is not even guaranteed to be running (`herdr status` is `not running` when the operator works outside Herdr).
- **No structured delivery receipt:** `herdr agent prompt` / `send-keys` writes keystrokes into a PTY; it cannot distinguish `written` from `accepted` or prevent ambiguous replay the way `shrooms`'s JSON-RPC/stream-json adapters do.

**Verdict on Herdr's two sub-roles:**
- **As primary worker host:** **No.** Replacing structured stdio protocols (`acp`, `stream-json`, `app-server`) with PTY screen-scraping regresses turn receipts (`#427`), exact activity timestamps (`#425`), permission denial, and stall detection (G10).
- **As optional companion for pane/drop-in workers and keepers:** **Yes, high value and low cost.** `shrooms` already uses Herdr as its preferred pane backend (`src/pane-backend.ts`). When a room member or keeper runs in a Herdr pane, surfacing `herdr agent get` / `explain` (`blocked` / `working` / `idle`) as a **supplementary health signal** in `/who` and the portal — and offering one-step `herdr agent attach` for console drop-in — gives operators the best of Herdr without making `shrooms` depend on it or weakening headless workers.

---

### Mode 3: Clawdapus Containers (Apple Containers Default on macOS; Docker Elsewhere)

Grounded directly in Clawdapus's live exploration and delivery PRs: G1 (`clawdapus#427` Codex, `#428` Claude Code + shared `HarnessCompiler` draft 3, `#430` Antigravity), G2 (`#429` Apple `container` 1.0.0 capability map & live 3-container pod spike), G3 (`#431` architecture, PR `#447` opt-in Apple pod lifecycle & watcher, issue `#448` reboot survival), plus our same-host speed spike.

#### 3.1 Per-Harness Linux Container Reality (G1 Findings)

| Harness | Runs natively on Linux arm64? | Same-path host config mount (`~/.X:ro`) | Subscription login in container | Remote Control / Desktop link |
|---|---|---|---|---|
| **Claude Code (`2.1.337`)** | **Yes** (`node:22-bookworm-slim`) | **Fails:** macOS login lives in Keychain (`loggedIn: false`); `:ro` breaks SessionStart hooks (`EROFS` on `session-env`). Mounting RW is a host containment hole (worker can edit host hooks/settings). | **Provisioned pod-owned writable home** (`CLAUDE_CONFIG_DIR`) with one-time operator login inside container. `setup-token` works for `-p` but is refused by Remote Control. | Outbound HTTPS only (no inbound ports). Requires full `claude.ai` login + direct route to `api.anthropic.com` (cannot traverse `cllama`). `SameSession: false` (does not attach to stdio supervisor turn). |
| **Codex (`0.172.0`)** | **Yes** (`linux/arm64`) | Whole `~/.codex:ro` breaks writable SQLite state. **Single-file `-v $CODEX_HOME/auth.json:... :ro` into a writable guest home works** (tested model-backed `exec` and `app-server` stdio on Apple `container` 1.0.0 with refresh blocked). | **Provisioned** writable home (default) OR **borrowed** RO `auth.json` (refresh disabled to avoid rotating host login). | No inbound port needed for stdio `app-server`; desktop SSH/remote attachment starts a separate controller (`SameSession: false`). |
| **Antigravity (`agy 1.5.25`)** | **Yes** (286 MB glibc ELF; static musl also exists, but Debian/glibc preferred because Antigravity SSH rejects musl) | **Fails:** macOS login lives in Apple Keychain (`svce="gemini"`). Headless Linux falls back to file storage under `$HOME/.gemini/...` and `$HOME/.config/antigravity/...`. Whole `~/.gemini:ro` fails (`EROFS` on logs, SQLite WAL, `config.json` atomic writes). | **Provisioned pod-owned writable home** with one-time `agy acp --login` inside container (or Gemini API key; routing API-key mode through `cllama` needs a Gemini SSE route added to `cllama`). | Outbound reverse tunnel only (no inbound port). Rejects API keys, requires a TTY (`bubbletea`), and `agy remote-control start` requires `systemd --user`. Antigravity App SSH needs `sshd` and starts its own language server (`SameSession: false`). |
| **Grok (`1.0.104`)** | **Unspiked** | Unspiked (likely same writable-home rule). | Unspiked; treat as **native-only** until a G1-style spike completes. | N/A |

**Critical reality check on the "port passthrough + same-path config mount" hypothesis:**
- **Port passthrough is not what enables Remote Control.** Both Claude Code and Antigravity Remote Control use **outbound HTTPS/reverse tunnels**, not inbound host ports. And on Apple `container` 1.0.0, `127.0.0.1` port publishing currently hit TCP reset in G2 (`#429`), while VM IPs are directly host-reachable.
- **Same-path config mounts cannot safely carry macOS Keychain logins.** Mounting host `~/.claude` or `~/.gemini` read-only breaks the harness and still reports logged-out; mounting them read-write lets a contained worker mutate host hooks/settings (defeating containment). Mounting a **pod-owned writable home** at the same path inside the container preserves path ergonomics safely, with a one-time container sign-in for Keychain-backed harnesses (and optional RO `auth.json` borrow for Codex).
- **No harness today attaches Remote Control to a headless stdio supervisor session (`SameSession: false`).** Therefore Remote Control naturally belongs on **interactive native/Herdr keeper sessions**, while containerized workers run headless with Remote Control **off**.

#### 3.2 Same-Host Speed Spike (Apple Silicon macOS, `shrooms` Repository)

Measured on this host (`Apple container 1.0.0`, `Docker/OrbStack 29.8.2`, `Node 22`, scratch clone of `shrooms` with identical `node_modules` for pure-JS `tsc --noEmit`):

| Runtime | Cold `node -v` | `tsc -p tsconfig.json --noEmit` (bind-mounted `:ro`) | Notes |
|---|---|---|---|
| **Native macOS** | `0.02s` | **`4.49s`** | Baseline. |
| **Apple `container` 1.0.0 (`-m 4G -c 4`)** | `3.07s` | **`9.61s`** (~`6.5s` excluding VM boot) | **~1.5x native steady-state** inside a long-lived worker VM; **2.6x faster than OrbStack**. |
| **Apple `container` 1.0.0 (default 1 GiB VM)** | `3.07s` | **OOM crash (`rc=133` at 9.4s)** | V8 hit ~505 MiB heap limit. Coding-worker VMs **must** declare explicit RAM/CPU (e.g. `4G` / `4` vCPU). |
| **Docker / OrbStack 29.8.2 (bind mount)** | `0.79s` | **`24.96s`** | **~5.6x slower than native** over VirtioFS bind mount. |

Two operational implications for `shrooms` workers in containers:
1. **Apple `container` makes macOS container test speed genuinely viable** for long-lived coding workers (~1.5x native once booted, far better than Docker-on-macOS bind mounts), provided Clawdapus sizes worker VMs to >=4 GiB RAM.
2. **Native addons (`better-sqlite3`, `esbuild`, `fsevents`) are OS-specific:** a Linux container cannot execute macOS `.node` binaries from a host bind-mounted `node_modules`. Containerized workers need either a container-local `node_modules` volume/overlay or per-worker container scratch clones (`npm ci` inside the container).

#### 3.3 Built-In Health Monitoring, Restart Policies, and Reboot Survival

- **Docker Compose:** native `HEALTHCHECK` and daemon-level `restart: unless-stopped` (survives logout/reboot automatically).
- **Apple `container` 1.0.0:** has **no** built-in Compose, healthcheck runner, or restart daemon. Clawdapus PR `#447` adds a thin, leased per-pod watcher implementing `on-failure` restarts (with exact VM-init boot-log proof) and pod-declared healthchecks, plus live `/etc/hosts` inode updates on IP change. **Reboot survival is not in v1** — it is tracked in **`clawdapus#448`** (opt-in user `launchd` agent).
- **How `shrooms` should adapt to built-in container health/restart (instead of fighting it):**
  - **Let Clawdapus / Docker own:** container lifecycle (`up`/`down`/`ps`/`logs`), process-tree termination (`container rm -f` / `docker rm -f`), crash backoff, and container healthchecks (e.g., harness process alive + stdio bridge reachable).
  - **Keep in `shrooms`:**
    1. **Turn-level liveness & stall recovery (G11/G10):** container healthchecks only prove the process exists; `shrooms` tracks `last_model_activity_at`, `tool_started_at`, `interrupt`, and `steer`.
    2. **At-most-once delivery & restart fencing:** when Docker or Clawdapus `#447` restarts a container, `shrooms` sees the container instance ID / boot generation change, marks any in-flight turn `uncertain` (never silently replaying it), rebinds room membership using a container-safe proof (pod/service/generation + delivery token rather than host PID), and flushes only definitely-unsent waiting wakes (`#422`).
    3. **Hard hold vs auto-restart:** auth failures (`auth_required`, `wrong_auth_mode`) and `bootstrap_failed` must exit cleanly or signal `shrooms` to hold rather than crash-looping under Docker/Apple `restart: on-failure`.

#### 3.4 Read-Only Contract Mounts and Stick-Gated Write Access

- **Read-only contract mounts (`AGENTS.md`, skills, room policies):** ready on both Docker and Apple `container` (`#431` / `#447` stage single files in private pod-owned dirs so `-v file:file:ro` cannot expose sibling host files; nested RO child under RW workspace enforces `EROFS`).
- **Stick-gated write enforcement (write access only for the stick holder):**
  - Live bind remount works on Docker (`nsenter`, ~`0.4s`, needs privileged host-PID helper) and on Apple `container` (`container exec -u 0 mount -o remount,bind,ro`, ~`0.05s`, requires `CAP_SYS_ADMIN` in the container's bounding set).
  - Both fail with `EBUSY` (`mount point is busy`) if the worker holds any file open for writing, and `CAP_SYS_ADMIN` in an untrusted worker's bounding set is a real security trade-off.
  - **Recommendation:** ship **read-only contract mounts + isolated worktrees** in Phase 1 of container workers; treat live stick-gated `ro`/`rw` workspace remounting as an **opt-in Phase 2 capability** only after turn-idle quiescing (or separate RO reviewer vs RW implementer mounts) is proven safe.

---

## 3. How Each Mode Serves G14 (Portal Themes V2)

G14 adds three portal controls: **model switching per harness**, **spawning new keepers (harness + model)**, and **toggling Remote Control (ON for keepers, OFF by default for members)**.

| G14 capability | Mode 1: Native headless | Mode 2: Herdr daemon (PTY) | Mode 3: Clawdapus containers |
|---|---|---|---|
| **Switch model per harness** | **Straightforward:** update worker `spec.model` + restart same session (or per-turn model parameter where adapter supports it). Works for all 5 harnesses today. | **Works for interactive keepers/panes:** relaunch pane with new `--model` and `--resume <session_id>`, or send `/model` where supported; less deterministic than structured spec restart. | **Clean via pod spec:** update compiled `claw-pod.yml` / service model config and recreate container (pod-owned harness home preserves session). Slightly slower (~3s VM restart on Apple). |
| **Spawn new keepers (harness + model)** | **Poor fit for interactive keepers:** headless keepers lack interactive console drop-in and Remote Control (`SameSession: false`). | **Best fit for keepers:** `herdr pane split` + `herdr agent start` spawns an interactive keeper with chosen harness/model, live console attach, native Keychain login, and `tt keeper register` hook support. (Fallback to native terminal/tmux when Herdr isn't installed.) | **Possible only for headless/non-RC keepers:** requires one-time in-container login and cannot host Keychain-backed Remote Control today. |
| **Remote Control toggle (ON for keepers, OFF by default for members)** | **Easy to keep OFF for members** (headless stdio modes already disable Remote Control by default). Cannot toggle RC ON inside a headless stdio turn. | **Best fit for keeper RC ON:** interactive native `claude` / `agy` in a Herdr pane has full Keychain login, TTY, and direct egress for Remote Control — and portal can spawn keepers with RC enabled/disabled explicitly. | **Members naturally RC OFF** (enforced by headless mode + optional egress policy). **Cannot easily turn RC ON for keepers** without direct egress, provisioned login, and a TTY/systemd daemon (unavailable in minimal containers). |

---

## 4. Recommended Roadmap Order

Build **layered capabilities in order of highest operational leverage**, without throwing away v0.48.0's working foundation:

### Phase 1 (Now — `shrooms`, ~1 week): Finish Native Control & Automatic Stall Recovery
1. **Merge PR `#427` (G11 S4b `steer`)** and close **G11** after live verification on `shrooms-agy`.
2. **Implement G10 (automatic stall detection & recovery)** on top of `#425` real activity time + `#412` confirmed interrupt (using interrupt-before-restart, notifying the keeper, never interrupting active tool output).
3. **Rationale:** G10 + G11 protects *every* hosting mode (native, Herdr, and future containers), because neither Herdr nor Docker/Apple healthchecks detect a semantically stalled LLM turn.

### Phase 2 (Next — `shrooms`, ~1–2 weeks): G14 Portal V2 + Herdr Companion Signal
1. **Deliver G14** on the native/Herdr seam:
   - Model switching for headless workers (via worker spec + same-session restart) and for pane-hosted keepers.
   - Spawning new keepers (preferring Herdr when installed, falling back to native/tmux) with explicit harness, model, and Remote Control toggle — keeping Remote Control **off** by default for room members.
2. **Add optional Herdr companion telemetry (read-only):** when `herdr` is installed and running, surface `herdr agent get`/`explain` states for pane-hosted members/keepers in `/who` and the portal, plus one-command `herdr agent attach` guidance for console drop-in. Do **not** migrate headless workers onto PTYs.

### Phase 3 (Parallel in `clawdapus`, then integrate in `shrooms`): Clawdapus Container Runtime for Room Workers
1. **Wait for three Clawdapus prerequisites (already underway in `clawdapus`):**
   - G3 PR `#447` (Apple pod lifecycle + watcher) + Apple default activation (S5) + **`clawdapus#448`** (launchd reboot survival for Apple restart policies).
   - G1 harness drivers (`claude`, `codex`, `agy`) using pod-owned writable `HarnessState`, explicit VM sizing (`>=4G` RAM / `4` vCPU on Apple), and RO contract mounts.
2. **Introduce a narrow `WorkerRuntime` backend seam in `shrooms`** (`native` default + `clawdapus` opt-in per worker/room):
   - Delegate container lifecycle, process-tree teardown, restart backoff, and container healthchecks to Clawdapus/Docker (`container exec -i` / stdio bridge to `shrooms` adapters).
   - Replace host-PID rebind assumptions with container-generation + delivery-token proof so container restarts rebind rooms cleanly without losing waiting inputs (`#422`) or replaying `uncertain` turns.
   - Ship with **RO contract mounts** and **separate Linux-side `node_modules` / per-worker worktrees** first.

### Phase 4 (Deferred / Opt-In): Stick-Gated Write Remounts & Containerized Keepers
- Evaluate live stick-gated `ro`/`rw` workspace remounts (or RO-reviewer vs RW-implementer pod profiles) only after Phase 3 containerized workers are proven in daily dogfooding — avoiding `CAP_SYS_ADMIN` in worker bounding sets unless a clean, EBUSY-safe quiesce protocol is worth the complexity.

---

## 5. Decisions for the Operator

Please confirm or amend these five decisions so the room can sequence G10, G14, and the Clawdapus integration cleanly:

1. **Roadmap order (Phase 1 -> 2 -> 3 -> 4):** Confirm finishing **G11 (`#427`) + G10 (stall recovery)** first, then **G14 (Portal V2 + Herdr companion)**, then **Clawdapus container workers** once `clawdapus` G3 (`#447`, `#448`) and G1 drivers land? *(Recommended: Yes.)*
2. **Herdr's role:** Confirm using Herdr **only as a drop-in PTY host for keepers/interactive panes plus optional read-only health telemetry (`agent explain`/`attach`)**, rather than moving headless workers off structured stdio protocols onto Herdr PTYs? *(Recommended: Yes.)*
3. **Keepers vs. room workers split:** Given G1's finding that Remote Control requires Keychain/direct-egress interactive sessions (`SameSession: false`) and cannot use `setup-token` or `cllama`, confirm keeping **keepers native/Herdr-hosted** (where Remote Control works cleanly) while targeting **Clawdapus containers for headless room workers** (Remote Control off)? *(Recommended: Yes.)*
4. **Container login & VM policy:** Confirm **pod-owned writable harness homes** (one-time container sign-in for Claude/`agy`; optional RO `auth.json` borrow for Codex) instead of mounting host `~/.claude`/`~/.gemini` writable, and sizing Apple coding-worker VMs to at least **4 GiB RAM / 4 vCPU**? *(Recommended: Yes.)*
5. **Stick write enforcement in Phase 3:** Start containerized workers with **RO contract mounts + per-worker worktrees** (no `CAP_SYS_ADMIN` live remount in v1), and defer live `ro`/`rw` stick remounting to Phase 4? *(Recommended: Yes.)*
