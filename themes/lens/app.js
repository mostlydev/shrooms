(() => {
  const labels = globalThis.lensLabels;
  const KNOWN_AGENT_STATES = new Set(["working", "idle", "stick", "held", "lost", "restarting", "recovering"]);
  const KNOWN_ROOM_STATES = new Set(["open", "down", "moving"]);

  const standingEl = document.getElementById("standing");
  const statusEl = document.getElementById("status");
  const stepEl = document.getElementById("step");
  const standEl = document.getElementById("stand");
  const modelsEl = document.getElementById("models");
  const pageEl = document.getElementById("page");
  const themeBarEl = document.getElementById("theme-bar");

  if (!globalThis.RoomsPortal || typeof globalThis.RoomsPortal.connect !== "function") {
    standingEl.textContent = "unknown";
    return;
  }

  function text(tag, className, value) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    el.textContent = value;
    return el;
  }

  function safeEnum(value, known) {
    return typeof value === "string" && known.has(value) ? value : "unknown";
  }

  function agentsIn(room) {
    return room && Array.isArray(room.agents) ? room.agents : [];
  }

  function orderedRooms() {
    const ids = labels.roomsInNeed(state.needs);
    for (const room of state.rooms.values()) {
      if (!ids.includes(room.id)) ids.push(room.id);
    }
    return ids.map(id => state.rooms.get(id)).filter(Boolean);
  }

  function ensureRoom() {
    const needed = labels.roomsInNeed(state.needs).filter(id => state.rooms.has(id));
    if (state.roomId && state.rooms.has(state.roomId)) return;
    state.roomId = needed[0] || (state.rooms.size ? [...state.rooms.keys()][0] : null);
  }

  function stepRoom() {
    const needed = labels.roomsInNeed(state.needs).filter(id => state.rooms.has(id));
    const cycle = needed.length > 0 ? needed : [...state.rooms.keys()];
    if (cycle.length === 0) return;
    const index = Math.max(0, cycle.indexOf(state.roomId));
    state.roomId = cycle[(index + 1) % cycle.length];
    state.standing = false;
    state.modelsOpen = false;
    render();
  }

  function portalNames() {
    const portal = globalThis.RoomsPortal;
    if (!portal || typeof portal.memberLabel !== "function" || typeof portal.memberDetail !== "function" || typeof portal.needText !== "function") {
      return null;
    }
    return portal;
  }

  function portalApi() {
    const portal = globalThis.RoomsPortal;
    if (!portal || typeof portal.actions !== "function" || typeof portal.act !== "function") return null;
    return portal;
  }

  function memberName(agent, room) {
    const portal = portalNames();
    return portal ? portal.memberLabel(agent, room) : "unknown";
  }

  function namedSubject(need) {
    const room = state.rooms.get(need && need.room_id);
    const agent = agentsIn(room).find(item => item && (item.id === need.subject_id || item.worker_id === need.subject_id));
    return agent ? memberName(agent, room) : (need && need.subject_id) || "unknown";
  }

  function needSentence(need) {
    const portal = portalNames();
    if (!portal) return "unknown";
    return portal.needText(need, { rooms: state.rooms });
  }

  function enabled(name) {
    const portal = portalApi();
    if (!portal) return null;
    const listed = portal.actions();
    return labels.catalogueEntry(name, Array.isArray(listed) ? listed : []);
  }

  function effectLabel(name, need) {
    if (name === "room.up") return "Bring room up";
    if (name === "worker.resume" && ["auth_required", "wrong_auth_mode"].includes(need?.hold?.reason)) {
      return "Resume after signing in";
    }
    const verb = {
      "worker.restart": "Restart",
      "worker.resume": "Resume",
      "worker.pause": "Pause",
      "worker.stop": "Stop"
    }[name];
    if (!verb) return name;
    const worker = need && need.subject_id ? String(need.subject_id) : "";
    return worker ? `${verb} ${worker}` : verb;
  }

  function inputFor(need, name) {
    if (name === "room.up") return need.room_id ? { room_id: need.room_id, worker_id: need.subject_id } : null;
    if (name === "blocker.answer") return { room_id: need.room_id, blocker_id: need.subject_id };
    if (name === "goal.confirm" || name === "goal.close") return { room_id: need.room_id, goal_id: need.subject_id };
    if (name === "worker.resume" || name === "worker.restart" || name === "worker.pause" || name === "worker.stop") {
      return { worker_id: need.subject_id };
    }
    return null;
  }

  function actionFlightKey(name, input) {
    const source = input || {};
    return [name, source.room_id, source.blocker_id, source.goal_id, source.worker_id, source.to_agent_id, source.alias]
      .map(part => part == null ? "" : String(part)).join(":");
  }

  async function postAction(name, input, confirmText) {
    const entry = enabled(name);
    const key = actionFlightKey(name, input);
    if (!entry || state.flights[key]) return;
    const args = labels.actionArgs(name, input);
    if (!args) {
      releaseStatus("That action is missing a field.");
      return;
    }
    const portal = portalApi();
    if (!portal) return;
    if (entry.confirm && !window.confirm(confirmText)) return;
    const retry = state.retries[key];
    const options = {};
    if (entry.confirm) options.confirmed = true;
    if (retry && retry.args === JSON.stringify(args)) options.requestId = retry.requestId;
    state.flights[key] = true;
    releaseStatus("Sending…");
    render();
    try {
      const answer = await portal.act(name, args, options);
      if (answer && answer.code === "theme_changed") {
        delete state.retries[key];
        return;
      }
      if (answer && answer.retry && answer.request_id) state.retries[key] = { args: JSON.stringify(args), requestId: answer.request_id };
      else delete state.retries[key];
      releaseStatus(answer && answer.ok
        ? ((answer.result && answer.result.delivery_status) || "Live")
        : ((answer && (answer.message || answer.code)) || "unknown"));
    } catch (error) {
      releaseStatus(error.message);
    } finally {
      delete state.flights[key];
      render();
    }
  }

  function field(tag, className, label) {
    const el = document.createElement(tag);
    el.className = className;
    if (label) el.setAttribute("aria-label", label);
    return el;
  }

  function actionButtons(need) {
    const row = document.createElement("div");
    row.className = "actions";
    const names = Array.isArray(need.actions) ? need.actions : [];
    if (names.length === 0) {
      if (need.remedy === "room.delete") return row;
      row.appendChild(text("span", "muted", "No action from here."));
      return row;
    }
    for (const name of names) {
      const entry = enabled(name);
      const known = inputFor(need, name);
      const flightKey = actionFlightKey(name, { ...known, room_id: need.room_id });
      const label = effectLabel(name, need);
      if (!entry || !known) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.disabled = true;
        button.title = "Not in this portal's action catalogue.";
        row.appendChild(button);
        continue;
      }
      const subject = namedSubject(need);
      const confirmText = label === name ? `${name} for ${subject}?` : `${label}?`;
      if (name === "blocker.answer") {
        const body = field("textarea", "composer", "Answer");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = name;
        button.disabled = Boolean(state.flights[flightKey]);
        button.addEventListener("click", () => {
          void postAction(name, { ...known, body: body.value }, confirmText);
        });
        row.appendChild(body);
        row.appendChild(button);
        continue;
      }
      if (name === "goal.close") {
        const status = field("input", "composer", "Status");
        status.value = "done";
        const evidence = field("input", "composer", "Evidence");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.disabled = Boolean(state.flights[flightKey]);
        button.addEventListener("click", () => {
          void postAction(name, { ...known, status: status.value, evidence: evidence.value }, confirmText);
        });
        row.appendChild(status);
        row.appendChild(evidence);
        row.appendChild(button);
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.disabled = Boolean(state.flights[flightKey]);
      button.addEventListener("click", () => {
        void postAction(name, known, confirmText);
      });
      row.appendChild(button);
    }
    return row;
  }

  function renderNeed(need) {
    const item = document.createElement("li");
    const known = ["blocker", "held_worker", "reconfirm", "lost_agent"];
    const line = needSentence(need);
    const title = text("div", "need", line);
    if (!known.includes(need.kind)) title.classList.add("unknown");
    item.appendChild(title);
    if (need.kind === "blocker" || need.kind === "held_worker" || !known.includes(need.kind)) {
      item.classList.add("cannot-miss");
    }
    item.appendChild(actionButtons(need));
    return item;
  }

  const inviteViews = new Map();
  const keeperOpenView = {};
  let keeperOpenShown = false;

  function setKeeperOpen(shown, returnFocus) {
    keeperOpenShown = shown;
    render();
    if (returnFocus) restoreComposer(shown
      ? { label: "Keeper name", id: "keeper-open|name" }
      : { label: "New keeper", id: "keeper-open|toggle" });
  }

  // One line that opens the shared New keeper picker in place.
  function newKeeperLine() {
    const portal = portalApi();
    if (!portal || typeof portal.keeperOpenMenu !== "function" || !portal.keeperOpenMenu(state)) return null;
    const box = document.createElement("div");
    box.className = "keeper-open-box";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.textContent = keeperOpenShown ? "− New keeper" : "+ New keeper";
    toggle.setAttribute("aria-label", "New keeper");
    toggle.setAttribute("aria-expanded", keeperOpenShown ? "true" : "false");
    toggle.setAttribute("aria-controls", "lens-keeper-open");
    toggle.setAttribute("data-focus-id", "keeper-open|toggle");
    toggle.addEventListener("click", () => setKeeperOpen(!keeperOpenShown, true));
    box.appendChild(toggle);
    if (keeperOpenShown) {
      const picker = portal.keeperOpenPicker(state, keeperOpenView, Array.from(state.rooms.values()), render, (node, key) => {
        node.setAttribute("data-focus-id", "keeper-open|" + key);
        if (key !== "name" && key !== "harness" && key !== "model" && key !== "model-select" && key !== "full") {
          node.setAttribute("aria-label", node.textContent);
        }
      });
      picker.id = "lens-keeper-open";
      const cancel = text("button", "keeper-open-cancel", "Cancel");
      cancel.type = "button";
      cancel.setAttribute("aria-label", "Cancel New keeper");
      cancel.setAttribute("data-focus-id", "keeper-open|cancel");
      cancel.addEventListener("click", () => setKeeperOpen(false, true));
      picker.appendChild(cancel);
      box.appendChild(picker);
    }
    return box;
  }

  const managementViews = new Map();

  function appendManagement(parent, key, items) {
    const portal = portalApi();
    if (!portal || typeof portal.managementActions !== "function" || !Array.isArray(items) || !items.length) return;
    if (!managementViews.has(key)) managementViews.set(key, {});
    const row = portal.managementActions(items, managementViews.get(key), render, (node, id) => {
      const focus = "manage|" + key + "|" + id;
      node.setAttribute("data-focus-id", focus);
    });
    if (row) parent.appendChild(row);
  }

  const LENS_DRAFT_PREFIX = "lens:draft:";
  const LENS_MODEL_DRAFTS_KEY = "lens:model:drafts";
  let lastSavedLensModelDraftJson = "";
  let lensModelDraftsRestored = false;

  function persistLensChatDraft(key, value) {
    const portal = portalApi();
    if (!portal || typeof portal.saveState !== "function" || !key) return;
    if (typeof value === "string" && value.length > 0) portal.saveState(LENS_DRAFT_PREFIX + key, value);
    else if (typeof portal.clearState === "function") portal.clearState(LENS_DRAFT_PREFIX + key);
  }

  function restoreLensChatDrafts() {
    const portal = portalApi();
    if (!portal || typeof portal.listState !== "function") return;
    const saved = portal.listState(LENS_DRAFT_PREFIX);
    for (const [k, v] of Object.entries(saved)) {
      if (typeof v === "string" && v.length > 0) state.drafts[k] = v;
    }
  }

  function persistLensModelDrafts() {
    const portal = portalApi();
    if (!portal || typeof portal.saveState !== "function") return;
    const entries = {};
    let count = 0;
    for (const [rowId, draft] of modelDrafts.entries()) {
      if (!draftHasEdit(draft)) continue;
      count += 1;
      entries[rowId] = {
        kind: draft.kind,
        workerId: draft.workerId,
        roomId: draft.roomId,
        keeperAlias: draft.keeperAlias,
        keeperInbox: draft.keeperInbox,
        baseFence: draft.baseFence,
        baseCatalogDigest: draft.baseCatalogDigest,
        model: draft.model === undefined ? "__unset__" : draft.model,
        effort: draft.effort === undefined ? "__unset__" : draft.effort
      };
    }
    const payload = count > 0
      ? { openModelRowId, modelsOpen: Boolean(state.modelsOpen), entries }
      : null;
    const encoded = payload ? JSON.stringify(payload) : "";
    if (encoded === lastSavedLensModelDraftJson) return;
    lastSavedLensModelDraftJson = encoded;
    if (payload) portal.saveState(LENS_MODEL_DRAFTS_KEY, payload);
    else if (typeof portal.clearState === "function") portal.clearState(LENS_MODEL_DRAFTS_KEY);
  }

  function restoreLensModelDrafts() {
    if (lensModelDraftsRestored) return;
    const portal = portalApi();
    if (!portal || typeof portal.loadState !== "function") return;
    const saved = portal.loadState(LENS_MODEL_DRAFTS_KEY);
    lensModelDraftsRestored = true;
    if (!saved || typeof saved !== "object" || !saved.entries) return;
    const snap = buildModelSnapshot();
    const toPreview = [];
    for (const [rowId, entry] of Object.entries(saved.entries)) {
      const live = snap.byRowId.get(rowId) || null;
      if (!live) continue;
      const draft = ensureDraft(live);
      const sameIdentity = draft.workerId === entry.workerId
        && draft.roomId === entry.roomId
        && draft.keeperInbox === entry.keeperInbox;
      const fenceDrifted = Boolean(
        (entry.baseFence && live.fence && entry.baseFence !== live.fence) ||
        (entry.baseCatalogDigest && live.catalogDigest && entry.baseCatalogDigest !== live.catalogDigest)
      );
      if (entry.model !== "__unset__") draft.model = entry.model;
      if (entry.effort !== "__unset__") draft.effort = entry.effort;
      if (!sameIdentity) {
        draft.replaced = true;
        draft.driftDetected = true;
        draft.driftReason = "Worker changed while page reloaded — discard and stage anew.";
      } else if (fenceDrifted) {
        draft.driftDetected = true;
        draft.driftReason = "Worker model or catalog changed while page reloaded — review before applying.";
      } else {
        draft.effortConflict = stagedEffortConflict(live, draft);
        if (!draft.effortConflict && !live.blockedReason) toPreview.push(rowId);
      }
    }
    if (typeof saved.openModelRowId === "string" && snap.byRowId.has(saved.openModelRowId)) {
      openModelRowId = saved.openModelRowId;
    }
    if (saved.modelsOpen === true) state.modelsOpen = true;
    for (const rowId of toPreview) void previewModelRow(rowId);
  }

  function lensServerRunning() {
    return !(state.workers_problem && /stopped|unavailable/i.test(String(state.workers_problem)));
  }

  function applyLensRecoveryAttrs(node, recovery) {
    if (!node || !recovery || typeof recovery !== "object") return;
    if (recovery.phase) node.setAttribute("data-recovery-phase", String(recovery.phase));
    if (recovery.cause) node.setAttribute("data-recovery-cause", String(recovery.cause));
    if (recovery.conversation) node.setAttribute("data-recovery-conversation", String(recovery.conversation));
    if (typeof recovery.ahead === "number") node.setAttribute("data-recovery-ahead", String(recovery.ahead));
    if (recovery.next_at) node.setAttribute("data-recovery-next-at", String(recovery.next_at));
    if (recovery.overdue === true) node.setAttribute("data-recovery-overdue", "true");
  }

  function lensRoomRecoverySummary(room, members, mgmtWorkers) {
    if (room && room.recovery && typeof room.recovery === "object" && room.recovery.total > 0) {
      return room.recovery;
    }
    const summary = { total: 0, queued: 0, starting: 0, retrying: 0, rejoining: 0, overdue: 0, next_at: null };
    const add = (rec) => {
      if (!rec || typeof rec !== "object" || rec.phase === "blocked") return;
      summary.total += 1;
      if (rec.phase === "queued") summary.queued += 1;
      else if (rec.phase === "starting") summary.starting += 1;
      else if (rec.phase === "retrying") summary.retrying += 1;
      else if (rec.phase === "rejoining") summary.rejoining += 1;
      if (rec.overdue === true) summary.overdue += 1;
      if (rec.next_at && (!summary.next_at || Date.parse(rec.next_at) < Date.parse(summary.next_at))) {
        summary.next_at = rec.next_at;
      }
    };
    for (const a of members) { if (a && a.pairing === "recovering" && a.recovery) add(a.recovery); }
    for (const w of mgmtWorkers) { if (w && (w.category === "recovering" || (w.recovery && w.recovery.phase !== "blocked")) && w.recovery) add(w.recovery); }
    return summary.total > 0 ? summary : null;
  }

  const KEEP_SENTINEL = "__keep__";
  const DEFAULT_SENTINEL = "__default__";
  const ACCEPTED_APPLY_STATUSES = new Set(["applied", "queued", "applying"]);
  const KNOWN_RESULT_STATUSES = new Set(["applied", "queued", "applying", "failed", "superseded"]);
  const modelDrafts = new Map();
  const modelRefreshFlights = new Set();
  const modelResultFlights = new Set();
  const modelGroupErrors = new Map();
  const modelRowErrors = new Map();
  let modelRenderEpoch = 0;
  let nextOutcomeToken = 0;
  let openModelRowId = null;
  let modelPanelSummary = "";
  let modelPanelApplying = false;

  function catalogMetaOf(model) {
    return model && typeof model === "object" && model.catalog && typeof model.catalog === "object"
      ? model.catalog
      : null;
  }

  function catalogDigestOf(model) {
    const meta = catalogMetaOf(model);
    if (meta && typeof meta.digest === "string" && meta.digest) return meta.digest;
    return model && typeof model.fence === "string" ? model.fence : "";
  }

  function catalogFailureDetail(model) {
    const meta = catalogMetaOf(model);
    if (!meta || typeof meta.refresh_error !== "string" || !meta.refresh_error.trim()) return "";
    let detail = meta.refresh_error.trim();
    if (!Array.isArray(model?.choices) || model.choices.length === 0) {
      detail = detail.replace(/\s*Showing last known catalog\.?/gi, "").trim();
    }
    return detail;
  }

  function catalogWriteBlockedReason(model) {
    const meta = catalogMetaOf(model);
    if (!meta) return null;
    if (meta.refresh_status === "failed") {
      const detail = catalogFailureDetail(model);
      return detail
        ? `Catalog refresh failed (${detail}). Refresh before applying.`
        : "Catalog refresh failed. Refresh before applying.";
    }
    if (meta.refresh_status === "stale") return "Model catalog is stale. Refresh before applying.";
    if (meta.refresh_status === "pending") return "Refreshing model catalog…";
    return null;
  }

  function observedEffortOf(model) {
    if (!model || typeof model !== "object") return "";
    if (typeof model.thread_effort === "string" && model.thread_effort) return model.thread_effort;
    const meta = catalogMetaOf(model);
    const metaEffort = Array.isArray(meta?.settings)
      ? meta.settings.find(s => s && s.id === "effort")
      : null;
    if (metaEffort && typeof metaEffort.current_id === "string" && metaEffort.current_id) return metaEffort.current_id;
    return "";
  }

  function activeChoiceForModel(model, stagedModel) {
    if (!model || !Array.isArray(model.choices)) return null;
    const choices = model.choices;
    if (typeof stagedModel === "string" && stagedModel) {
      return choices.find(c => c && (c.id === stagedModel || c.resolved_model === stagedModel)) || null;
    }
    if (stagedModel === null && model.default_model) {
      const def = choices.find(c => c && (c.id === model.default_model || c.resolved_model === model.default_model));
      if (def) return def;
    }
    const candidates = [
      model.thread_source === "observed" ? model.thread : "",
      model.configured || "",
      model.default_model || ""
    ].filter(Boolean);
    for (const candidate of candidates) {
      const hit = choices.find(c => c && (c.id === candidate || c.resolved_model === candidate));
      if (hit) return hit;
    }
    return choices[0] || null;
  }

  function effortSettingForModel(model, choice) {
    const sources = [choice?.settings, catalogMetaOf(model)?.settings];
    for (const entries of sources) {
      if (!Array.isArray(entries)) continue;
      const found = entries.find(s => s && typeof s === "object" && s.id === "effort");
      if (found) {
        return {
          id: "effort",
          label: typeof found.label === "string" && found.label ? found.label : "Effort",
          writable: found.writable !== false,
          values: Array.isArray(found.values) ? found.values.filter(v => v && typeof v.id === "string") : [],
          default_id: typeof found.default_id === "string" ? found.default_id : null,
          current_id: typeof found.current_id === "string" ? found.current_id : null
        };
      }
    }
    if (choice && Array.isArray(choice.efforts) && choice.efforts.length > 0) {
      return {
        id: "effort",
        label: "Effort",
        writable: true,
        values: choice.efforts.map(v => ({ id: String(v), label: String(v) })),
        default_id: typeof choice.default_effort === "string" ? choice.default_effort : null,
        current_id: observedEffortOf(model) || null
      };
    }
    return null;
  }

  function choiceLabel(model, id) {
    if (!id) return "unknown";
    const choices = Array.isArray(model?.choices) ? model.choices : [];
    const hit = choices.find(c => c && (c.id === id || c.resolved_model === id));
    return hit ? String(hit.label || hit.id) : String(id);
  }

  function settingValueLabel(setting, id) {
    if (!id) return "unknown";
    const values = Array.isArray(setting?.values) ? setting.values : [];
    const hit = values.find(v => v && v.id === id);
    return hit ? String(hit.label || hit.id) : String(id);
  }

  function currentModelDisplay(model) {
    if (!model || typeof model !== "object") return "unknown";
    if (!model.supported) return "external";
    if (model.thread_source === "observed" && model.thread) return choiceLabel(model, model.thread);
    if (model.configured) return `pinned: ${choiceLabel(model, model.configured)}`;
    return "unknown";
  }

  function currentEffortDisplay(model, choice) {
    const eff = effortSettingForModel(model, choice);
    const observed = observedEffortOf(model);
    if (observed) return settingValueLabel(eff, observed);
    if (model?.configured_effort) return `pinned: ${settingValueLabel(eff, model.configured_effort)}`;
    return "unknown";
  }

  function liveModelChangeBadge(model) {
    const change = model && typeof model.change === "object" ? model.change : null;
    if (!change || typeof change.status !== "string") return "";
    if (change.status === "queued") return "queued";
    if (change.status === "applying") return "applying";
    if (change.status === "failed") return change.error ? `failed: ${change.error}` : "failed";
    if (change.status === "applied") return "applied";
    return "";
  }

  function targetBlockedReason(model, workerId, kind, keeperInbox) {
    if (!model || typeof model !== "object") return "Model state unavailable.";
    if (!workerId || model.supported !== true) {
      return model.unsupported_reason
        || (kind === "keeper"
          ? "External keeper — model switching unavailable."
          : "External session — model switching unavailable.");
    }
    if (kind === "keeper" && !keeperInbox) return "Keeper inbox unavailable — cannot fence model switch.";
    if (typeof model.fence !== "string" || !model.fence) return "Worker fence unavailable.";
    const catBlocked = catalogWriteBlockedReason(model);
    if (catBlocked) return catBlocked;
    const meta = catalogMetaOf(model);
    if (!meta || !Array.isArray(model.choices) || model.choices.length === 0) return "No live model catalog.";
    return null;
  }

  function buildModelSnapshot() {
    const rows = [];
    const byRowId = new Map();
    const groupsMap = new Map();
    const addRow = (row) => {
      rows.push(row);
      byRowId.set(row.rowId, row);
      let group = groupsMap.get(row.harness);
      if (!group) {
        group = { harness: row.harness, rows: [] };
        groupsMap.set(row.harness, group);
      }
      group.rows.push(row);
    };
    for (const room of orderedRooms()) {
      for (const agent of agentsIn(room)) {
        if (!agent || !agent.model || typeof agent.model !== "object") continue;
        const model = agent.model;
        const workerId = (typeof agent.worker_id === "string" && agent.worker_id)
          || (typeof model.worker_id === "string" && model.worker_id)
          || "";
        const harness = String(agent.harness || "unknown").toLowerCase();
        const fence = typeof model.fence === "string" ? model.fence : "";
        const meta = catalogMetaOf(model);
        const choices = Array.isArray(model.choices) ? model.choices.filter(c => c && typeof c.id === "string") : [];
        const liveChoices = choices.filter(c => c.applies_live !== false);
        const nonLiveChoices = choices.filter(c => c.applies_live === false);
        const isManaged = Boolean(workerId && model.supported === true && fence);
        const blockedReason = targetBlockedReason(model, workerId, "room_member", "");
        addRow({
          rowId: `member:${room.id}:${agent.id}`,
          kind: "room_member",
          harness,
          roomId: room.id,
          roomName: room.name || room.id,
          agentId: agent.id,
          keeperAlias: null,
          keeperInbox: "",
          label: `${memberName(agent, room)} · ${room.name || room.id}`,
          shortLabel: memberName(agent, room),
          workerId,
          fence,
          catalogDigest: catalogDigestOf(model),
          catalogMeta: meta,
          model,
          isManaged,
          blockedReason,
          liveChoices,
          nonLiveChoices,
          canResetModel: Boolean(meta && meta.reset_model === true),
          canResetEffort: Boolean(meta && meta.reset_effort === true),
          canRefreshCatalog: Boolean(meta && meta.refresh_mode === "live" && workerId && fence)
        });
      }
    }
    for (const keeper of state.keepers.values()) {
      if (!keeper || !keeper.model || typeof keeper.model !== "object") continue;
      const model = keeper.model;
      const inbox = typeof keeper.inbox === "string" ? keeper.inbox : "";
      const workerId = (keeper.server && typeof keeper.server.worker_id === "string" && keeper.server.worker_id)
        || (typeof model.worker_id === "string" && model.worker_id)
        || "";
      const harness = String(keeper.harness || "unknown").toLowerCase();
      const fence = typeof model.fence === "string" ? model.fence : "";
      const meta = catalogMetaOf(model);
      const choices = Array.isArray(model.choices) ? model.choices.filter(c => c && typeof c.id === "string") : [];
      const liveChoices = choices.filter(c => c.applies_live !== false);
      const nonLiveChoices = choices.filter(c => c.applies_live === false);
      const isManaged = Boolean(workerId && model.supported === true && fence && inbox);
      const blockedReason = targetBlockedReason(model, workerId, "keeper", inbox);
      addRow({
        rowId: `keeper:${keeper.alias}:${inbox}`,
        kind: "keeper",
        harness,
        roomId: null,
        roomName: `Keeper · ${keeper.alias}`,
        agentId: null,
        keeperAlias: keeper.alias,
        keeperInbox: inbox,
        label: `Keeper · ${keeper.alias}`,
        shortLabel: keeper.alias,
        workerId,
        fence,
        catalogDigest: catalogDigestOf(model),
        catalogMeta: meta,
        model,
        isManaged,
        blockedReason,
        liveChoices,
        nonLiveChoices,
        canResetModel: Boolean(meta && meta.reset_model === true),
        canResetEffort: Boolean(meta && meta.reset_effort === true),
        canRefreshCatalog: Boolean(meta && meta.refresh_mode === "live" && workerId && fence && inbox)
      });
    }
    const groups = Array.from(groupsMap.values()).sort((a, b) => a.harness.localeCompare(b.harness));
    return { rows, byRowId, groups };
  }

  function controlIsDetached(boundEpoch, control) {
    return boundEpoch !== modelRenderEpoch || Boolean(control && control.isConnected === false);
  }

  function targetBindingOf(target) {
    return {
      epoch: modelRenderEpoch,
      rowId: target.rowId,
      kind: target.kind,
      harness: target.harness,
      workerId: target.workerId,
      roomId: target.roomId,
      keeperAlias: target.keeperAlias,
      keeperInbox: target.keeperInbox,
      fence: target.fence,
      catalogDigest: target.catalogDigest
    };
  }

  function sameWorkerIdentity(expected, live) {
    return Boolean(
      live && expected
      && live.kind === expected.kind
      && live.workerId
      && live.workerId === expected.workerId
      && live.roomId === expected.roomId
      && live.keeperAlias === expected.keeperAlias
      && live.keeperInbox === expected.keeperInbox
      && (live.kind !== "keeper" || Boolean(live.keeperInbox))
    );
  }

  function targetMatchesBinding(live, binding) {
    return Boolean(
      sameWorkerIdentity(binding, live)
      && live.isManaged
      && !live.blockedReason
      && live.rowId === binding.rowId
      && live.harness === binding.harness
      && live.fence === binding.fence
      && live.catalogDigest === binding.catalogDigest
    );
  }

  function groupMemberSignature(group) {
    if (!group || !Array.isArray(group.rows)) return "";
    return JSON.stringify(
      group.rows.map(r => [r.rowId, r.kind, r.workerId, r.roomId, r.keeperAlias, r.keeperInbox]).sort()
    );
  }

  function groupBindingOf(group) {
    return {
      epoch: modelRenderEpoch,
      harness: group.harness,
      members: group.rows.map(targetBindingOf),
      memberSignature: groupMemberSignature(group)
    };
  }

  function stagedEffortConflict(live, draft) {
    if (!draft || draft.effort === undefined || !live) return "";
    const choice = activeChoiceForModel(live.model, draft.model);
    const eff = effortSettingForModel(live.model, choice);
    const effortLabel = draft.effort === null ? "default" : draft.effort;
    if (!eff || !eff.writable) {
      return `Staged effort (${effortLabel}) is not supported for the selected model — keep it or click Drop effort edit.`;
    }
    if (draft.effort === null && !live.canResetEffort) {
      return "Staged effort reset is not supported for the selected model — keep it or click Drop effort edit.";
    }
    if (typeof draft.effort === "string" && !eff.values.some(v => v.id === draft.effort)) {
      return `Staged effort (${effortLabel}) is not available for the selected model — keep it or click Drop effort edit.`;
    }
    return "";
  }

  function draftHasEdit(draft) {
    return Boolean(draft && (draft.model !== undefined || draft.effort !== undefined));
  }

  function ensureDraft(target) {
    let draft = modelDrafts.get(target.rowId);
    if (!draft) {
      draft = {
        rowId: target.rowId,
        kind: target.kind,
        workerId: target.workerId,
        roomId: target.roomId,
        keeperAlias: target.keeperAlias,
        keeperInbox: target.keeperInbox,
        baseFence: target.fence,
        baseCatalogDigest: target.catalogDigest,
        model: undefined,
        effort: undefined,
        effortConflict: "",
        groupScope: null,
        replaced: false,
        preview: null,
        previewSeq: 0,
        applySeq: 0,
        previewing: false,
        applying: false,
        applyError: "",
        outcome: null,
        driftDetected: false,
        driftReason: ""
      };
      modelDrafts.set(target.rowId, draft);
    }
    return draft;
  }

  function syncModelDrift(snapshot) {
    const snap = snapshot || buildModelSnapshot();
    for (const draft of modelDrafts.values()) {
      const live = snap.byRowId.get(draft.rowId) || null;
      const sameIdentity = sameWorkerIdentity(draft, live);
      if (!sameIdentity) {
        if (draft.outcome) draft.outcome = null;
        if (!draftHasEdit(draft)) {
          if (live) {
            draft.kind = live.kind;
            draft.workerId = live.workerId;
            draft.roomId = live.roomId;
            draft.keeperAlias = live.keeperAlias;
            draft.keeperInbox = live.keeperInbox;
            draft.baseFence = live.fence;
            draft.baseCatalogDigest = live.catalogDigest;
            draft.applyError = "";
            draft.effortConflict = "";
            draft.replaced = false;
            draft.groupScope = null;
          }
          continue;
        }
        draft.replaced = true;
        draft.driftDetected = true;
        draft.driftReason = !live
          ? "Target session is no longer available — discard this edit."
          : "Worker or session was replaced — discard this edit and stage anew on the current session.";
        draft.preview = null;
        draft.previewSeq += 1;
        draft.previewing = false;
        continue;
      }
      if (!draftHasEdit(draft)) {
        draft.baseFence = live.fence;
        draft.baseCatalogDigest = live.catalogDigest;
        draft.replaced = false;
        draft.effortConflict = "";
        draft.groupScope = null;
        continue;
      }
      const stateChanged = live.fence !== draft.baseFence
        || live.catalogDigest !== draft.baseCatalogDigest
        || !live.isManaged
        || Boolean(live.blockedReason);
      if (stateChanged) {
        draft.driftDetected = true;
        draft.driftReason = live.blockedReason
          || "Live model catalog or worker state changed — refresh preview before applying.";
        draft.preview = null;
      }
      if (draft.groupScope) {
        const liveGroup = snap.groups.find(g => g.harness === draft.groupScope.harness) || null;
        const liveSig = liveGroup ? groupMemberSignature(liveGroup) : "";
        if (!liveGroup || liveSig !== draft.groupScope.memberSignature) {
          draft.driftDetected = true;
          draft.driftReason = "Harness group membership changed — refresh preview before applying.";
          draft.preview = null;
        }
      }
      const conflict = stagedEffortConflict(live, draft);
      draft.effortConflict = conflict;
      if (conflict) draft.preview = null;
    }
    return snap;
  }

  function evaluateGroupModelCaps(group) {
    const rows = group.rows;
    const hasPreview = Boolean(enabled("models.preview"));
    const hasApply = Boolean(enabled("models.apply"));
    if (!rows.length) {
      return {
        modelBlockedReason: "No sessions in group.",
        effortBlockedReason: "No sessions in group.",
        commonChoices: [],
        commonEfforts: [],
        canResetModel: false,
        canResetEffort: false
      };
    }
    const unsupported = rows.filter(r => !r.isManaged || Boolean(r.blockedReason));
    let modelBlockedReason = null;
    if (!hasPreview || !hasApply) {
      modelBlockedReason = !hasPreview
        ? "models.preview is not in this portal's action catalogue."
        : "models.apply is not in this portal's action catalogue.";
    } else if (unsupported.length > 0) {
      modelBlockedReason = unsupported.length === rows.length
        ? (unsupported[0].blockedReason || "No supported sessions in this harness group.")
        : `Group edit blocked: mixed group (${unsupported.length} of ${rows.length} unsupported or blocked) — switch individual supported sessions.`;
    }
    let commonChoices = [];
    let canResetModel = false;
    if (!modelBlockedReason) {
      canResetModel = rows.every(r => r.canResetModel);
      commonChoices = rows[0].liveChoices.filter(choice =>
        rows.every(r => r.liveChoices.some(other => other.id === choice.id))
      );
      if (commonChoices.length === 0 && !canResetModel) {
        modelBlockedReason = "Group edit blocked: no common live model choice across this group.";
      }
    }
    let effortBlockedReason = modelBlockedReason;
    let commonEfforts = [];
    let canResetEffort = false;
    if (!effortBlockedReason) {
      const settings = rows.map(r => {
        const draft = modelDrafts.get(r.rowId);
        const choice = activeChoiceForModel(r.model, draft ? draft.model : undefined);
        return effortSettingForModel(r.model, choice);
      });
      if (!settings.every(s => s && s.writable && Array.isArray(s.values) && s.values.length > 0)) {
        effortBlockedReason = "Group effort blocked: not all sessions in this group support writable effort.";
      } else {
        canResetEffort = rows.every(r => r.canResetEffort);
        commonEfforts = settings[0].values.filter(val =>
          settings.every(s => s.values.some(other => other.id === val.id))
        );
        if (commonEfforts.length === 0 && !canResetEffort) {
          effortBlockedReason = "Group effort blocked: no common effort values across this group.";
        }
      }
    }
    return {
      modelBlockedReason,
      effortBlockedReason,
      commonChoices,
      commonEfforts,
      canResetModel,
      canResetEffort
    };
  }

  function buildExpectedForTarget(target) {
    const expected = { worker_id: target.workerId, fence: target.fence };
    if (target.roomId) expected.room_id = target.roomId;
    if (target.keeperInbox) expected.keeper_inbox = target.keeperInbox;
    return expected;
  }

  function extractWorkerReceipt(answer, workerId, expectedReceiptId) {
    if (!answer || !answer.ok || !answer.result || !Array.isArray(answer.result.results)) return null;
    if (typeof expectedReceiptId !== "string" || !expectedReceiptId) return null;
    const answerId = typeof answer.result.id === "string" ? answer.result.id : "";
    if (!answerId || answerId !== expectedReceiptId) return null;
    const row = answer.result.results.find(entry => entry && entry.worker === workerId) || null;
    if (!row) return null;
    return {
      id: answerId,
      worker: String(row.worker || workerId),
      status: String(row.status || ""),
      error: typeof row.error === "string" ? row.error : ""
    };
  }

  function formatOutcomeText(outcome) {
    if (!outcome) return "";
    if (outcome.status === "applied") return "Applied";
    if (outcome.status === "queued") {
      return outcome.timing === "when_idle" ? "Queued (when idle)" : "Queued (next turn)";
    }
    if (outcome.status === "applying") return "Applying…";
    if (outcome.status === "superseded") return "Superseded — model change did not apply.";
    return outcome.error ? `Failed: ${outcome.error}` : "Failed";
  }

  async function previewModelRow(rowId, initialSnap) {
    const snap = initialSnap || buildModelSnapshot();
    const live = snap.byRowId.get(rowId) || null;
    const draft = modelDrafts.get(rowId);
    if (!draft || !draftHasEdit(draft) || draft.replaced || draft.effortConflict) return;
    if (!live || !sameWorkerIdentity(draft, live) || !live.isManaged || live.blockedReason) {
      draft.preview = {
        confirmation: null,
        timing: null,
        reason: !live ? "Target session is no longer available."
          : !sameWorkerIdentity(draft, live) ? "Worker or session was replaced."
          : live.blockedReason,
        error: !live ? "Target session is no longer available."
          : !sameWorkerIdentity(draft, live) ? "Worker or session was replaced."
          : live.blockedReason,
        workerId: live ? live.workerId : "",
        fence: live ? live.fence : "",
        catalogDigest: live ? live.catalogDigest : "",
        roomId: live ? live.roomId : null,
        keeperInbox: live ? live.keeperInbox : ""
      };
      draft.previewing = false;
      render();
      return;
    }
    const previewEntry = enabled("models.preview");
    const portal = portalApi();
    if (!previewEntry || !portal) {
      draft.preview = {
        confirmation: null,
        timing: null,
        reason: "models.preview is not in this portal's action catalogue.",
        error: "models.preview is not in this portal's action catalogue.",
        workerId: live.workerId,
        fence: live.fence,
        catalogDigest: live.catalogDigest,
        roomId: live.roomId,
        keeperInbox: live.keeperInbox
      };
      draft.previewing = false;
      render();
      return;
    }
    const seq = ++draft.previewSeq;
    const sentKind = live.kind;
    const sentWorkerId = live.workerId;
    const sentFence = live.fence;
    const sentDigest = live.catalogDigest;
    const sentRoomId = live.roomId;
    const sentKeeperAlias = live.keeperAlias;
    const sentKeeperInbox = live.keeperInbox;
    const sentGroupScope = draft.groupScope ? { ...draft.groupScope } : null;
    draft.baseFence = sentFence;
    draft.baseCatalogDigest = sentDigest;
    draft.driftDetected = false;
    draft.driftReason = "";
    draft.previewing = true;
    draft.preview = null;
    if (!patchModelRowInPlace(live)) render();
    const edit = {};
    if (draft.model !== undefined) edit.model = draft.model;
    if (draft.effort !== undefined) edit.effort = draft.effort;
    edit.expected = buildExpectedForTarget(live);
    try {
      const answer = await portal.act("models.preview", { scope: { worker: sentWorkerId }, edit }, {});
      if (draft.previewSeq !== seq) return;
      draft.previewing = false;
      if (answer && answer.code === "theme_changed") return;
      const latestSnap = buildModelSnapshot();
      const latest = latestSnap.byRowId.get(rowId) || null;
      const groupDrifted = Boolean(
        sentGroupScope && (() => {
          const g = latestSnap.groups.find(entry => entry.harness === sentGroupScope.harness) || null;
          return !g || groupMemberSignature(g) !== sentGroupScope.memberSignature;
        })()
      );
      if (!latest || latest.kind !== sentKind || latest.workerId !== sentWorkerId
          || latest.fence !== sentFence || latest.catalogDigest !== sentDigest
          || latest.roomId !== sentRoomId || latest.keeperAlias !== sentKeeperAlias
          || latest.keeperInbox !== sentKeeperInbox || latest.blockedReason || groupDrifted) {
        if (!latest || !sameWorkerIdentity({
          kind: sentKind, workerId: sentWorkerId, roomId: sentRoomId, keeperAlias: sentKeeperAlias, keeperInbox: sentKeeperInbox
        }, latest)) {
          draft.replaced = true;
        }
        draft.driftDetected = true;
        draft.driftReason = groupDrifted
          ? "Harness group membership changed — refresh preview before applying."
          : draft.replaced
            ? "Worker or session was replaced — discard this edit and stage anew on the current session."
            : (latest?.blockedReason || "Live model catalog or worker state changed — refresh preview before applying.");
        draft.preview = null;
        render();
        return;
      }
      if (!answer || !answer.ok) {
        const msg = (answer && (answer.message || answer.code)) || "Preview failed.";
        draft.preview = {
          confirmation: null,
          timing: null,
          reason: msg,
          error: msg,
          workerId: sentWorkerId,
          fence: sentFence,
          catalogDigest: sentDigest,
          roomId: sentRoomId,
          keeperInbox: sentKeeperInbox
        };
        render();
        return;
      }
      const plan = answer.result || {};
      const target = Array.isArray(plan.targets)
        ? plan.targets.find(t => t && t.worker === sentWorkerId) || null
        : null;
      const reason = target && typeof target.reason === "string" ? target.reason : null;
      const confirmation = typeof plan.confirmation === "string" && plan.confirmation ? plan.confirmation : null;
      draft.preview = {
        confirmation,
        timing: target && typeof target.timing === "string" ? target.timing : null,
        reason,
        alreadyApplied: Boolean(!confirmation && reason === "Already applied"),
        targetModel: target ? (target.target_model ?? null) : null,
        targetEffort: target ? (target.target_effort ?? null) : null,
        overrides: Array.isArray(target?.overrides) ? target.overrides : [],
        workerId: sentWorkerId,
        fence: sentFence,
        catalogDigest: sentDigest,
        roomId: sentRoomId,
        keeperInbox: sentKeeperInbox,
        error: ""
      };
      render();
    } catch (error) {
      if (draft.previewSeq !== seq) return;
      draft.previewing = false;
      const msg = error?.message || "Preview failed.";
      draft.preview = {
        confirmation: null,
        timing: null,
        reason: msg,
        error: msg,
        workerId: sentWorkerId,
        fence: sentFence,
        catalogDigest: sentDigest,
        roomId: sentRoomId,
        keeperInbox: sentKeeperInbox
      };
      render();
    }
  }

  function applyDraftStage(live, patch, groupScope) {
    const existing = modelDrafts.get(live.rowId);
    if (existing && !sameWorkerIdentity(existing, live)) {
      modelDrafts.delete(live.rowId);
    }
    const draft = ensureDraft(live);
    if ("model" in patch) draft.model = patch.model;
    if ("effort" in patch) draft.effort = patch.effort;
    draft.kind = live.kind;
    draft.workerId = live.workerId;
    draft.roomId = live.roomId;
    draft.keeperAlias = live.keeperAlias;
    draft.keeperInbox = live.keeperInbox;
    draft.baseFence = live.fence;
    draft.baseCatalogDigest = live.catalogDigest;
    draft.groupScope = groupScope ? { ...groupScope } : null;
    draft.replaced = false;
    draft.applyError = "";
    draft.outcome = null;
    draft.preview = null;
    draft.driftDetected = false;
    draft.driftReason = "";
    draft.effortConflict = stagedEffortConflict(live, draft);
    modelRowErrors.delete(live.rowId);
    modelPanelSummary = "";
    if (!draftHasEdit(draft) || draft.effortConflict) {
      draft.previewSeq += 1;
      draft.previewing = false;
      return false;
    }
    return true;
  }

  function stageTargetEdit(rowId, patch, binding, control) {
    if (!binding || controlIsDetached(binding.epoch, control)) return;
    const snap = buildModelSnapshot();
    const live = snap.byRowId.get(rowId) || null;
    if (!targetMatchesBinding(live, binding)) {
      modelRowErrors.set(rowId, "Displayed session changed — review updated options before editing.");
      render();
      return;
    }
    const shouldPreview = applyDraftStage(live, patch, null);
    if (shouldPreview) void previewModelRow(rowId, snap);
    else render();
  }

  function stageGroupEdit(harness, field, value, groupBinding, control) {
    if (!groupBinding || controlIsDetached(groupBinding.epoch, control)) return;
    const snap = buildModelSnapshot();
    const group = snap.groups.find(g => g.harness === harness) || null;
    if (!group || group.rows.length !== groupBinding.members.length
        || groupMemberSignature(group) !== groupBinding.memberSignature) {
      modelGroupErrors.set(harness, "Displayed group sessions changed — review updated sessions before editing.");
      render();
      return;
    }
    const livePairs = [];
    for (const boundMember of groupBinding.members) {
      const liveRow = group.rows.find(r => r.rowId === boundMember.rowId) || null;
      if (!targetMatchesBinding(liveRow, boundMember)) {
        modelGroupErrors.set(harness, "Displayed group sessions changed — review updated sessions before editing.");
        render();
        return;
      }
      livePairs.push(liveRow);
    }
    const caps = evaluateGroupModelCaps(group);
    const blocked = field === "effort" ? caps.effortBlockedReason : caps.modelBlockedReason;
    if (blocked) {
      modelGroupErrors.set(harness, blocked);
      render();
      return;
    }
    if (field === "model") {
      if (value === null && !caps.canResetModel) {
        modelGroupErrors.set(harness, "Group model reset is not supported by all sessions.");
        render();
        return;
      }
      if (typeof value === "string" && !caps.commonChoices.some(c => c.id === value)) {
        modelGroupErrors.set(harness, "Chosen model is not supported by all sessions in this group.");
        render();
        return;
      }
    }
    if (field === "effort") {
      if (value === null && !caps.canResetEffort) {
        modelGroupErrors.set(harness, "Group effort reset is not supported by all sessions.");
        render();
        return;
      }
      if (typeof value === "string" && !caps.commonEfforts.some(v => v.id === value)) {
        modelGroupErrors.set(harness, "Chosen effort is not supported by all sessions in this group.");
        render();
        return;
      }
    }
    modelGroupErrors.delete(harness);
    const patch = field === "model" ? { model: value } : { effort: value };
    const groupScope = { harness, memberSignature: groupBinding.memberSignature };
    const toPreview = [];
    for (const liveRow of livePairs) {
      if (applyDraftStage(liveRow, patch, groupScope)) toPreview.push(liveRow.rowId);
    }
    render();
    for (const id of toPreview) void previewModelRow(id);
  }

  function dropStagedEffort(rowId, binding, control) {
    if (!binding || controlIsDetached(binding.epoch, control)) return;
    const snap = buildModelSnapshot();
    const live = snap.byRowId.get(rowId) || null;
    const draft = modelDrafts.get(rowId);
    if (!draft || !targetMatchesBinding(live, binding) || !sameWorkerIdentity(draft, live)) {
      modelRowErrors.set(rowId, "Displayed session changed — review updated options before editing.");
      render();
      return;
    }
    draft.effort = undefined;
    draft.effortConflict = "";
    draft.applyError = "";
    draft.preview = null;
    modelPanelSummary = "";
    if (!draftHasEdit(draft)) {
      draft.previewSeq += 1;
      draft.previewing = false;
      render();
      return;
    }
    render();
    void previewModelRow(rowId);
  }

  function refreshModelPreviews(rowIds, boundEpoch, control) {
    if (boundEpoch !== undefined && controlIsDetached(boundEpoch, control)) return;
    const snap = buildModelSnapshot();
    const targets = [];
    for (const draft of modelDrafts.values()) {
      if (!draftHasEdit(draft)) continue;
      if (Array.isArray(rowIds) && !rowIds.includes(draft.rowId)) continue;
      const live = snap.byRowId.get(draft.rowId) || null;
      draft.applyError = "";
      draft.preview = null;
      if (draft.replaced || !sameWorkerIdentity(draft, live)) {
        draft.replaced = true;
        draft.driftDetected = true;
        draft.driftReason = !live
          ? "Target session is no longer available — discard this edit."
          : "Worker or session was replaced — old edit cannot be refreshed onto the new worker; discard and stage anew.";
        continue;
      }
      draft.baseFence = live.fence;
      draft.baseCatalogDigest = live.catalogDigest;
      draft.groupScope = null;
      draft.driftDetected = false;
      draft.driftReason = "";
      draft.effortConflict = stagedEffortConflict(live, draft);
      if (!draft.effortConflict) targets.push(draft.rowId);
    }
    modelPanelSummary = "";
    render();
    for (const id of targets) void previewModelRow(id);
  }

  function discardModelDrafts(rowIds, boundEpoch, control) {
    if (boundEpoch !== undefined && controlIsDetached(boundEpoch, control)) return;
    for (const draft of modelDrafts.values()) {
      if (Array.isArray(rowIds) && !rowIds.includes(draft.rowId)) continue;
      draft.model = undefined;
      draft.effort = undefined;
      draft.effortConflict = "";
      draft.groupScope = null;
      draft.replaced = false;
      draft.preview = null;
      draft.previewSeq += 1;
      draft.previewing = false;
      draft.applyError = "";
      draft.driftDetected = false;
      draft.driftReason = "";
    }
    modelPanelSummary = "";
    modelGroupErrors.clear();
    modelRowErrors.clear();
    render();
  }

  function draftReadyToApply(draft, live) {
    if (!draft || !draftHasEdit(draft) || !live) return false;
    if (draft.replaced || draft.driftDetected || draft.effortConflict || draft.previewing || draft.applying) return false;
    if (!sameWorkerIdentity(draft, live) || !live.isManaged || live.blockedReason) return false;
    const prev = draft.preview;
    if (!prev || typeof prev.confirmation !== "string" || !prev.confirmation) return false;
    return prev.workerId === live.workerId
      && prev.fence === live.fence
      && prev.catalogDigest === live.catalogDigest
      && prev.roomId === live.roomId
      && prev.keeperInbox === live.keeperInbox;
  }

  async function applyModelTargets(rowIds, boundEpoch, control) {
    if (boundEpoch !== undefined && controlIsDetached(boundEpoch, control)) return;
    const applyEntry = enabled("models.apply");
    const portal = portalApi();
    if (!applyEntry || !portal || modelPanelApplying) return;
    const snap = syncModelDrift();
    const candidates = [];
    const alreadyAppliedDrafts = [];
    let previewRefusedCount = 0;
    let blockedByDrift = false;
    let blockedByConflict = false;
    for (const draft of modelDrafts.values()) {
      if (!draftHasEdit(draft)) continue;
      if (Array.isArray(rowIds) && !rowIds.includes(draft.rowId)) continue;
      const live = snap.byRowId.get(draft.rowId) || null;
      if (draft.effortConflict) {
        blockedByConflict = true;
        continue;
      }
      if (draft.preview && draft.preview.alreadyApplied && !draft.driftDetected && !draft.replaced
          && sameWorkerIdentity(draft, live) && draft.preview.fence === live.fence
          && draft.preview.catalogDigest === live.catalogDigest) {
        alreadyAppliedDrafts.push(draft);
        continue;
      }
      if (!draftReadyToApply(draft, live)) {
        if (draft.replaced || draft.driftDetected || !live || !sameWorkerIdentity(draft, live)
            || (draft.preview && (draft.preview.fence !== live.fence || draft.preview.catalogDigest !== live.catalogDigest))) {
          draft.driftDetected = true;
          if (!draft.replaced) {
            draft.driftReason = live?.blockedReason || "Live model catalog or worker state changed — refresh preview before applying.";
          }
          draft.preview = null;
          blockedByDrift = true;
        } else if (draft.preview && !draft.preview.confirmation) {
          previewRefusedCount += 1;
        }
        continue;
      }
      candidates.push({ draft, live, preview: draft.preview });
    }
    if (blockedByDrift || blockedByConflict || candidates.length === 0) {
      render();
      return;
    }
    if (applyEntry.confirm && !window.confirm(`Apply model changes to ${candidates.length} session${candidates.length === 1 ? "" : "s"}?`)) {
      return;
    }
    const actOptions = applyEntry.confirm ? { confirmed: true } : {};
    modelPanelApplying = true;
    modelPanelSummary = "Applying…";
    for (const item of candidates) {
      item.draft.applying = true;
      item.draft.applyError = "";
    }
    render();

    let appliedCount = 0;
    let queuedCount = 0;
    let failedCount = 0;
    let themeChanged = false;
    const hasResultAction = Boolean(enabled("models.result"));

    await Promise.all(candidates.map(async ({ draft, live, preview }) => {
      const applyToken = ++draft.applySeq;
      const expectedIdentity = {
        kind: live.kind,
        workerId: live.workerId,
        roomId: live.roomId,
        keeperAlias: live.keeperAlias,
        keeperInbox: live.keeperInbox
      };
      const expectedModel = draft.model;
      const expectedEffort = draft.effort;
      const edit = {};
      if (expectedModel !== undefined) edit.model = expectedModel;
      if (expectedEffort !== undefined) edit.effort = expectedEffort;
      edit.expected = buildExpectedForTarget(live);
      const stillOwned = () => {
        if (modelDrafts.get(draft.rowId) !== draft) return false;
        if (draft.applySeq !== applyToken) return false;
        if (draft.model !== expectedModel || draft.effort !== expectedEffort) return false;
        const curLive = buildModelSnapshot().byRowId.get(draft.rowId) || null;
        return sameWorkerIdentity(expectedIdentity, curLive);
      };
      const recordFailure = (message, status, receiptId) => {
        if (!stillOwned()) return;
        failedCount += 1;
        draft.preview = null;
        draft.applyError = message;
        draft.driftDetected = true;
        draft.driftReason = "Refresh preview before retrying failed model change.";
        draft.outcome = {
          token: ++nextOutcomeToken,
          ...expectedIdentity,
          status: status || "failed",
          timing: null,
          receiptId: receiptId || null,
          error: message
        };
      };
      try {
        const answer = await portal.act("models.apply", {
          scope: { worker: live.workerId },
          edit,
          confirmation: preview.confirmation
        }, actOptions);
        if (answer && answer.code === "theme_changed") {
          themeChanged = true;
          return;
        }
        if (!stillOwned()) return;
        if (!answer || !answer.ok) {
          recordFailure((answer && (answer.message || answer.code)) || "Model apply failed.", "failed", null);
          return;
        }
        const expectedReceiptId = preview.confirmation;
        let receipt = extractWorkerReceipt(answer, live.workerId, expectedReceiptId);
        if (!receipt || !KNOWN_RESULT_STATUSES.has(receipt.status)) {
          recordFailure("Unconfirmed model apply receipt — staged edit preserved.", "failed", null);
          return;
        }
        if ((receipt.status === "queued" || receipt.status === "applying") && hasResultAction) {
          try {
            const checked = await portal.act("models.result", { confirmation: expectedReceiptId }, {});
            if (checked && checked.code === "theme_changed") {
              themeChanged = true;
              return;
            }
            if (!stillOwned()) return;
            const tracked = extractWorkerReceipt(checked, live.workerId, expectedReceiptId);
            if (tracked && KNOWN_RESULT_STATUSES.has(tracked.status)) receipt = tracked;
          } catch {
            // Keep the last proven apply receipt if follow-up result check fails.
          }
        }
        if (!stillOwned()) return;
        if (!ACCEPTED_APPLY_STATUSES.has(receipt.status)) {
          const msg = receipt.error
            || (receipt.status === "superseded" ? "Model change was superseded." : "Model change failed.");
          recordFailure(msg, receipt.status, expectedReceiptId);
          return;
        }
        draft.model = undefined;
        draft.effort = undefined;
        draft.effortConflict = "";
        draft.groupScope = null;
        draft.replaced = false;
        draft.preview = null;
        draft.applyError = "";
        draft.driftDetected = false;
        draft.driftReason = "";
        draft.outcome = {
          token: ++nextOutcomeToken,
          ...expectedIdentity,
          status: receipt.status,
          timing: preview.timing || null,
          receiptId: expectedReceiptId,
          error: ""
        };
        if (receipt.status === "applied") appliedCount += 1;
        else queuedCount += 1;
      } catch (error) {
        recordFailure(error?.message || "Model apply failed.", "failed", null);
      } finally {
        if (draft.applySeq === applyToken) draft.applying = false;
      }
    }));

    modelPanelApplying = false;
    if (themeChanged) return;
    if (failedCount === 0) {
      for (const noopDraft of alreadyAppliedDrafts) {
        noopDraft.model = undefined;
        noopDraft.effort = undefined;
        noopDraft.effortConflict = "";
        noopDraft.groupScope = null;
        noopDraft.preview = null;
        noopDraft.applyError = "";
      }
    }
    const parts = [];
    if (appliedCount > 0) parts.push(`${appliedCount} applied`);
    if (queuedCount > 0) parts.push(`${queuedCount} queued`);
    if (previewRefusedCount > 0) parts.push(`${previewRefusedCount} skipped`);
    if (failedCount > 0) {
      modelPanelSummary = `${failedCount} failed${parts.length ? ` (${parts.join(", ")})` : ""} — failed targets stay staged; refresh preview before retrying.`;
    } else {
      modelPanelSummary = parts.length ? parts.join(" · ") : "No changes applied.";
    }
    releaseStatus(modelPanelSummary);
    render();
  }

  async function checkModelResult(rowId, boundOutcome, boundEpoch, control) {
    if (!boundOutcome || controlIsDetached(boundEpoch, control)) return;
    const resultEntry = enabled("models.result");
    const portal = portalApi();
    const draft = modelDrafts.get(rowId);
    if (!resultEntry || !portal || !draft || !draft.outcome) return;
    if (draft.outcome.token !== boundOutcome.token
        || draft.outcome.receiptId !== boundOutcome.receiptId
        || draft.outcome.workerId !== boundOutcome.workerId
        || !boundOutcome.receiptId) {
      return;
    }
    const expectedToken = boundOutcome.token;
    const expectedReceiptId = boundOutcome.receiptId;
    const expectedWorkerId = boundOutcome.workerId;
    const expectedApplySeq = draft.applySeq;
    if (modelResultFlights.has(expectedToken)) return;
    modelResultFlights.add(expectedToken);
    render();
    try {
      const answer = await portal.act("models.result", { confirmation: expectedReceiptId }, {});
      if (answer && answer.code === "theme_changed") return;
      const curDraft = modelDrafts.get(rowId);
      const curLive = buildModelSnapshot().byRowId.get(rowId) || null;
      if (!curDraft || curDraft !== draft || curDraft.applySeq !== expectedApplySeq || draftHasEdit(curDraft)) return;
      if (!curDraft.outcome || curDraft.outcome.token !== expectedToken
          || curDraft.outcome.receiptId !== expectedReceiptId
          || curDraft.outcome.workerId !== expectedWorkerId) {
        return;
      }
      if (!sameWorkerIdentity(boundOutcome, curLive)) {
        curDraft.outcome = null;
        return;
      }
      const receipt = extractWorkerReceipt(answer, expectedWorkerId, expectedReceiptId);
      if (receipt && KNOWN_RESULT_STATUSES.has(receipt.status)) {
        curDraft.outcome = {
          ...curDraft.outcome,
          status: receipt.status,
          error: receipt.error || ""
        };
        if (receipt.status === "failed" || receipt.status === "superseded") {
          curDraft.applyError = receipt.error || (receipt.status === "superseded" ? "Model change was superseded." : "Model change failed.");
        }
        releaseStatus(formatOutcomeText(curDraft.outcome));
      }
    } catch (error) {
      const curDraft = modelDrafts.get(rowId);
      if (curDraft === draft && curDraft.outcome && curDraft.outcome.token === expectedToken) {
        releaseStatus(error?.message || "Could not check model status.");
      }
    } finally {
      modelResultFlights.delete(expectedToken);
      render();
    }
  }

  async function refreshWorkerCatalog(target, binding, control) {
    if (!binding || controlIsDetached(binding.epoch, control)) return;
    const refreshEntry = enabled("models.refresh");
    const portal = portalApi();
    if (!refreshEntry || !portal || !target || !target.workerId || !target.fence) return;
    const live = buildModelSnapshot().byRowId.get(target.rowId) || null;
    if (!sameWorkerIdentity(binding, live) || live.fence !== binding.fence) {
      modelRowErrors.set(target.rowId, "Displayed session changed — reload before refreshing catalog.");
      render();
      return;
    }
    if (modelRefreshFlights.has(target.workerId)) return;
    if (refreshEntry.confirm && !window.confirm(`Refresh model catalog for ${target.shortLabel}?`)) return;
    modelRefreshFlights.add(target.workerId);
    releaseStatus("Refreshing catalog…");
    if (!patchModelRowInPlace(live)) render();
    try {
      const answer = await portal.act("models.refresh", {
        worker_id: target.workerId,
        fence: target.fence
      }, refreshEntry.confirm ? { confirmed: true } : {});
      if (answer && answer.code === "theme_changed") return;
      if (answer && answer.ok) {
        releaseStatus("Catalog refresh requested.");
      } else {
        const msg = (answer && (answer.message || answer.code)) || "Could not refresh catalog.";
        const draft = ensureDraft(target);
        draft.applyError = msg;
        releaseStatus(msg);
      }
    } catch (error) {
      const msg = error?.message || "Could not refresh catalog.";
      const draft = ensureDraft(target);
      draft.applyError = msg;
      releaseStatus(msg);
    } finally {
      modelRefreshFlights.delete(target.workerId);
      render();
    }
  }

  function renderCatalogRefreshButton(target) {
    const meta = target.catalogMeta;
    if (!meta || meta.refresh_mode !== "live" || !target.workerId || !target.fence) return null;
    if (target.kind === "keeper" && !target.keeperInbox) return null;
    if (meta.refresh_status !== "failed" && meta.refresh_status !== "stale" && meta.refresh_status !== "pending") return null;
    const refreshEntry = enabled("models.refresh");
    const binding = targetBindingOf(target);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = meta.refresh_status === "pending" || modelRefreshFlights.has(target.workerId)
      ? "Refreshing catalog…"
      : "Refresh catalog";
    button.setAttribute("data-focus-id", `model|refresh-catalog|${target.rowId}`);
    button.setAttribute("aria-label", `Refresh catalog for ${target.shortLabel}`);
    button.disabled = !refreshEntry || modelRefreshFlights.has(target.workerId) || meta.refresh_status === "pending";
    if (!refreshEntry) button.title = "models.refresh is not in this portal's action catalogue.";
    button.addEventListener("click", () => { void refreshWorkerCatalog(target, binding, button); });
    return button;
  }

  function patchModelRowInPlace(target) {
    if (!state.modelsOpen || !target || !pageEl || typeof pageEl.querySelectorAll !== "function") return false;
    const rows = pageEl.querySelectorAll("[data-model-row-id]");
    let existing = null;
    for (const node of rows) {
      if (node.getAttribute && node.getAttribute("data-model-row-id") === target.rowId) {
        existing = node;
        break;
      }
    }
    if (!existing || !existing.parentNode) return false;
    persistLensModelDrafts();
    const activeFocusId = document.activeElement?.getAttribute?.("data-focus-id") || "";
    const replacement = renderTargetModelEditor(target, false);
    existing.parentNode.replaceChild(replacement, existing);
    if (activeFocusId && typeof replacement.querySelectorAll === "function") {
      for (const el of replacement.querySelectorAll("[data-focus-id]")) {
        if (el.getAttribute("data-focus-id") === activeFocusId && typeof el.focus === "function") {
          el.focus({ preventScroll: true });
          break;
        }
      }
    }
    return true;
  }

  function renderTargetModelEditor(target, inlineMode) {
    const box = document.createElement("div");
    box.className = inlineMode ? "model-editor" : "model-row";
    if (!inlineMode) box.setAttribute("data-model-row-id", String(target.rowId));
    if (target.workerId) box.setAttribute("data-worker-id", String(target.workerId));
    if (target.roomId) box.setAttribute("data-room-id", String(target.roomId));
    const targetWorker = target.workerId && state.workers ? state.workers.get(target.workerId) : null;
    if (targetWorker && targetWorker.recovery) applyLensRecoveryAttrs(box, targetWorker.recovery);
    const draft = modelDrafts.get(target.rowId) || null;
    const curModel = target.model && (target.model.thread || target.model.configured || target.model.default_model || target.model.observed_model || target.model.configured_model);
    const curEffort = target.model && (target.model.thread_effort || target.model.configured_effort);
    if (curModel) box.setAttribute("data-current-model", String(curModel));
    if (curEffort) box.setAttribute("data-current-effort", String(curEffort));
    if (draft && draft.model !== undefined) {
      box.setAttribute("data-requested-model", draft.model === null ? "default" : String(draft.model));
    }
    if (draft && draft.effort !== undefined) {
      box.setAttribute("data-requested-effort", draft.effort === null ? "default" : String(draft.effort));
    }
    const edActionState = draft?.applying ? "submitting"
      : draft?.outcome?.status === "applied" ? "verified"
      : draft?.outcome?.status === "applying" ? "running"
      : draft?.outcome?.status === "queued" ? "accepted"
      : draft?.outcome?.status === "failed" || draft?.outcome?.status === "superseded" || draft?.applyError ? "failed"
      : target.blockedReason ? "blocked" : "";
    if (edActionState) {
      box.setAttribute("data-action-state", edActionState);
      box.setAttribute("data-action-name", "models.apply");
      if (target.workerId) box.setAttribute("data-action-target", String(target.workerId));
      if (draft?.outcome?.receiptId) box.setAttribute("data-action-id", String(draft.outcome.receiptId));
    }
    const hasEdit = draftHasEdit(draft);
    const hasPreview = Boolean(enabled("models.preview"));
    const hasApply = Boolean(enabled("models.apply"));
    const binding = targetBindingOf(target);
    const boundEpoch = modelRenderEpoch;

    const head = document.createElement("div");
    head.className = "model-row-head";
    head.appendChild(text("strong", "", inlineMode ? `Model · ${target.shortLabel}` : target.label));
    const currentChoice = activeChoiceForModel(target.model, draft ? draft.model : undefined);
    const currentSummary = currentModelDisplay(target.model);
    const currentEffort = effortSettingForModel(target.model, currentChoice);
    const effortText = currentEffort ? ` · effort ${currentEffortDisplay(target.model, currentChoice)}` : "";
    const changeBadge = liveModelChangeBadge(target.model);
    head.appendChild(text("span", "muted", `${currentSummary}${effortText}${changeBadge ? ` · ${changeBadge}` : ""}`));
    box.appendChild(head);

    if (!target.isManaged || target.blockedReason) {
      box.appendChild(text("p", "muted model-note", target.blockedReason || "Model switching unavailable."));
      const refBtn = renderCatalogRefreshButton(target);
      if (refBtn) {
        const actions = document.createElement("div");
        actions.className = "model-controls";
        actions.appendChild(refBtn);
        box.appendChild(actions);
      }
    } else {
      const controls = document.createElement("div");
      controls.className = "model-controls";

      const modelLabel = document.createElement("label");
      modelLabel.className = "model-field";
      modelLabel.appendChild(text("span", "muted", "Model"));
      const modelSelect = document.createElement("select");
      modelSelect.setAttribute("aria-label", `Model for ${target.rowId}`);
      modelSelect.setAttribute("data-focus-id", `model|select|${target.rowId}`);
      modelSelect.disabled = !hasPreview || Boolean(draft?.applying);
      if (!hasPreview) modelSelect.title = "models.preview is not in this portal's action catalogue.";
      const keepOpt = document.createElement("option");
      keepOpt.value = KEEP_SENTINEL;
      keepOpt.textContent = `Keep current (${currentSummary})`;
      modelSelect.appendChild(keepOpt);
      if (target.canResetModel) {
        const defOpt = document.createElement("option");
        defOpt.value = DEFAULT_SENTINEL;
        defOpt.textContent = "Default model";
        modelSelect.appendChild(defOpt);
      }
      for (const choice of target.liveChoices) {
        const opt = document.createElement("option");
        opt.value = choice.id;
        opt.textContent = String(choice.label || choice.id);
        modelSelect.appendChild(opt);
      }
      for (const choice of target.nonLiveChoices) {
        const opt = document.createElement("option");
        opt.value = choice.id;
        opt.disabled = true;
        opt.textContent = `${choice.label || choice.id} (requires restart)`;
        modelSelect.appendChild(opt);
      }
      modelSelect.value = draft && draft.model !== undefined
        ? (draft.model === null ? DEFAULT_SENTINEL : draft.model)
        : KEEP_SENTINEL;
      modelSelect.addEventListener("change", () => {
        const val = modelSelect.value;
        const nextModel = val === KEEP_SENTINEL ? undefined : val === DEFAULT_SENTINEL ? null : val;
        stageTargetEdit(target.rowId, { model: nextModel }, binding, modelSelect);
      });
      modelLabel.appendChild(modelSelect);
      controls.appendChild(modelLabel);

      const effSetting = effortSettingForModel(target.model, currentChoice);
      if (effSetting && effSetting.writable && effSetting.values.length > 0) {
        const effLabel = document.createElement("label");
        effLabel.className = "model-field";
        effLabel.appendChild(text("span", "muted", effSetting.label));
        const effSelect = document.createElement("select");
        effSelect.setAttribute("aria-label", `Effort for ${target.rowId}`);
        effSelect.setAttribute("data-focus-id", `model|effort|${target.rowId}`);
        effSelect.disabled = !hasPreview || Boolean(draft?.applying);
        if (!hasPreview) effSelect.title = "models.preview is not in this portal's action catalogue.";
        const keepEff = document.createElement("option");
        keepEff.value = KEEP_SENTINEL;
        keepEff.textContent = `Keep current (${currentEffortDisplay(target.model, currentChoice)})`;
        effSelect.appendChild(keepEff);
        if (target.canResetEffort) {
          const defEff = document.createElement("option");
          defEff.value = DEFAULT_SENTINEL;
          defEff.textContent = "Default effort";
          effSelect.appendChild(defEff);
        }
        for (const val of effSetting.values) {
          const opt = document.createElement("option");
          opt.value = val.id;
          opt.textContent = String(val.label || val.id);
          effSelect.appendChild(opt);
        }
        effSelect.value = draft && draft.effort !== undefined
          ? (draft.effort === null ? DEFAULT_SENTINEL : draft.effort)
          : KEEP_SENTINEL;
        effSelect.addEventListener("change", () => {
          const val = effSelect.value;
          const nextEffort = val === KEEP_SENTINEL ? undefined : val === DEFAULT_SENTINEL ? null : val;
          stageTargetEdit(target.rowId, { effort: nextEffort }, binding, effSelect);
        });
        effLabel.appendChild(effSelect);
        controls.appendChild(effLabel);
      }

      const refBtn = renderCatalogRefreshButton(target);
      if (refBtn) controls.appendChild(refBtn);
      box.appendChild(controls);
    }

    if (modelRowErrors.has(target.rowId)) {
      box.appendChild(text("p", "model-error", modelRowErrors.get(target.rowId)));
    }

    if (draft && hasEdit) {
      if (draft.effortConflict) {
        const conflictBox = document.createElement("div");
        conflictBox.className = "model-drift";
        conflictBox.appendChild(text("span", "", draft.effortConflict));
        const dropBtn = document.createElement("button");
        dropBtn.type = "button";
        dropBtn.textContent = "Drop effort edit";
        dropBtn.setAttribute("data-focus-id", `model|drop-effort|${target.rowId}`);
        dropBtn.setAttribute("aria-label", `Drop effort edit for ${target.shortLabel}`);
        dropBtn.disabled = Boolean(draft.applying);
        dropBtn.addEventListener("click", () => { dropStagedEffort(target.rowId, binding, dropBtn); });
        conflictBox.appendChild(dropBtn);
        box.appendChild(conflictBox);
      } else if (draft.driftDetected) {
        const drift = document.createElement("div");
        drift.className = "model-drift";
        drift.appendChild(text("span", "", draft.driftReason || "Live model catalog or worker state changed — refresh preview before applying."));
        if (!draft.replaced) {
          const refreshPrev = document.createElement("button");
          refreshPrev.type = "button";
          refreshPrev.textContent = "Refresh preview";
          refreshPrev.setAttribute("data-focus-id", `model|refresh-preview|${target.rowId}`);
          refreshPrev.setAttribute("aria-label", `Refresh preview for ${target.shortLabel}`);
          refreshPrev.disabled = !hasPreview || draft.previewing || draft.applying;
          refreshPrev.addEventListener("click", () => { refreshModelPreviews([target.rowId], boundEpoch, refreshPrev); });
          drift.appendChild(refreshPrev);
        }
        box.appendChild(drift);
      } else if (draft.previewing) {
        box.appendChild(text("p", "muted model-note", "Previewing change…"));
      } else if (draft.preview) {
        if (draft.preview.alreadyApplied) {
          box.appendChild(text("p", "muted model-note", "Already applied"));
        } else if (draft.preview.reason) {
          box.appendChild(text("p", "model-error", draft.preview.reason));
        } else if (draft.preview.confirmation) {
          const timing = draft.preview.timing === "when_idle" ? "When idle" : "Next turn";
          box.appendChild(text("p", "muted model-note", `Preview ready · ${timing}`));
        }
      }
    }

    if (draft && draft.applyError) {
      box.appendChild(text("p", "model-error", draft.applyError));
    }

    if (draft && draft.outcome && draft.outcome.status !== "failed" && draft.outcome.status !== "superseded") {
      const outcomeRow = document.createElement("div");
      outcomeRow.className = "model-controls";
      const cls = draft.outcome.status === "applied"
        ? "model-outcome is-applied"
        : "model-outcome is-queued";
      outcomeRow.appendChild(text("p", cls, formatOutcomeText(draft.outcome)));
      if ((draft.outcome.status === "queued" || draft.outcome.status === "applying")
          && draft.outcome.receiptId && enabled("models.result")) {
        const boundOutcome = { ...draft.outcome };
        const checkBtn = document.createElement("button");
        checkBtn.type = "button";
        checkBtn.textContent = modelResultFlights.has(boundOutcome.token) ? "Checking…" : "Check status";
        checkBtn.setAttribute("data-focus-id", `model|check|${target.rowId}`);
        checkBtn.setAttribute("aria-label", `Check model status for ${target.shortLabel}`);
        checkBtn.disabled = modelResultFlights.has(boundOutcome.token);
        checkBtn.addEventListener("click", () => { void checkModelResult(target.rowId, boundOutcome, boundEpoch, checkBtn); });
        outcomeRow.appendChild(checkBtn);
      }
      box.appendChild(outcomeRow);
    }

    if (inlineMode) {
      const footer = document.createElement("div");
      footer.className = "model-footer";
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.textContent = draft?.applying ? "Applying…" : "Apply";
      applyBtn.setAttribute("data-focus-id", `model|apply|${target.rowId}`);
      applyBtn.setAttribute("aria-label", `Apply model for ${target.shortLabel}`);
      const ready = hasApply && draftReadyToApply(draft, target);
      applyBtn.disabled = !ready || modelPanelApplying;
      if (!hasApply) applyBtn.title = "models.apply is not in this portal's action catalogue.";
      else if (draft?.effortConflict) applyBtn.title = "Resolve staged effort conflict before applying.";
      else if (draft?.driftDetected) applyBtn.title = "Refresh preview before applying.";
      applyBtn.addEventListener("click", () => { void applyModelTargets([target.rowId], boundEpoch, applyBtn); });
      footer.appendChild(applyBtn);

      if (hasEdit) {
        const discardBtn = document.createElement("button");
        discardBtn.type = "button";
        discardBtn.textContent = "Discard";
        discardBtn.setAttribute("data-focus-id", `model|discard|${target.rowId}`);
        discardBtn.setAttribute("aria-label", `Discard model edit for ${target.shortLabel}`);
        discardBtn.disabled = Boolean(draft?.applying);
        discardBtn.addEventListener("click", () => { discardModelDrafts([target.rowId], boundEpoch, discardBtn); });
        footer.appendChild(discardBtn);
      }

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "Close";
      closeBtn.setAttribute("data-focus-id", `model|close|${target.rowId}`);
      closeBtn.setAttribute("aria-label", `Close model editor for ${target.shortLabel}`);
      closeBtn.addEventListener("click", () => {
        openModelRowId = null;
        render();
        restoreComposer({ label: `Model for ${target.shortLabel}`, id: `model|open|${target.rowId}` });
      });
      footer.appendChild(closeBtn);
      box.appendChild(footer);
    }

    return box;
  }

  function appendInlineModelControl(parent, target) {
    if (!target) return;
    const summary = currentModelDisplay(target.model);
    const changeBadge = liveModelChangeBadge(target.model);
    const labelText = `Model: ${summary}${changeBadge ? ` (${changeBadge})` : ""}`;
    const isOpen = openModelRowId === target.rowId;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "model-inline-btn";
    toggle.textContent = labelText;
    toggle.setAttribute("aria-label", `Model for ${target.shortLabel}`);
    toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
    toggle.setAttribute("data-focus-id", `model|open|${target.rowId}`);
    if (!target.isManaged) toggle.title = target.blockedReason || "External session";
    toggle.addEventListener("click", () => {
      openModelRowId = isOpen ? null : target.rowId;
      render();
    });
    parent.appendChild(toggle);
    if (isOpen) parent.appendChild(renderTargetModelEditor(target, true));
  }

  function renderModelsPanel() {
    const snap = syncModelDrift();
    const boundEpoch = modelRenderEpoch;
    const section = document.createElement("section");
    section.className = "model-panel";
    section.appendChild(text("h1", "", "Models"));
    const stagedDrafts = [];
    let driftedCount = 0;
    let replacedCount = 0;
    let conflictCount = 0;
    let previewingCount = 0;
    let readyCount = 0;
    for (const draft of modelDrafts.values()) {
      if (!draftHasEdit(draft)) continue;
      stagedDrafts.push(draft);
      if (draft.replaced) replacedCount += 1;
      if (draft.driftDetected) driftedCount += 1;
      if (draft.effortConflict) conflictCount += 1;
      if (draft.previewing) previewingCount += 1;
      if (draftReadyToApply(draft, snap.byRowId.get(draft.rowId) || null)) readyCount += 1;
    }

    const totalSessions = snap.rows.length;
    section.appendChild(text("p", "muted model-note",
      `${snap.groups.length} harness${snap.groups.length === 1 ? "" : "es"} · ${totalSessions} session${totalSessions === 1 ? "" : "s"}`));

    if (driftedCount > 0) {
      const drift = document.createElement("div");
      drift.className = "model-drift";
      const allReplaced = replacedCount === driftedCount;
      drift.appendChild(text("span", "", allReplaced
        ? "A staged worker or session was replaced — discard and stage anew on the current session."
        : "Live model catalog or worker state changed — refresh preview before applying."));
      if (!allReplaced) {
        const refAll = document.createElement("button");
        refAll.type = "button";
        refAll.textContent = "Refresh preview";
        refAll.setAttribute("data-focus-id", "model|refresh-preview|all");
        refAll.setAttribute("aria-label", "Refresh all model previews");
        refAll.disabled = !enabled("models.preview") || previewingCount > 0 || modelPanelApplying;
        refAll.addEventListener("click", () => { refreshModelPreviews(undefined, boundEpoch, refAll); });
        drift.appendChild(refAll);
      }
      section.appendChild(drift);
    }

    if (snap.groups.length === 0) {
      section.appendChild(text("p", "muted model-note", "No sessions with model state."));
    }

    for (const group of snap.groups) {
      const box = document.createElement("div");
      box.className = "model-group";
      const caps = evaluateGroupModelCaps(group);
      const groupBinding = groupBindingOf(group);
      const gHead = document.createElement("div");
      gHead.className = "model-group-head";
      gHead.appendChild(text("h2", "", `${group.harness} (${group.rows.length})`));
      box.appendChild(gHead);

      const gControls = document.createElement("div");
      gControls.className = "model-group-controls";

      const gModelField = document.createElement("label");
      gModelField.className = "model-field";
      gModelField.appendChild(text("span", "muted", "Group model"));
      const gModelSelect = document.createElement("select");
      gModelSelect.setAttribute("aria-label", `Group model for ${group.harness}`);
      gModelSelect.setAttribute("data-focus-id", `model|group|select|${group.harness}`);
      gModelSelect.disabled = Boolean(caps.modelBlockedReason) || modelPanelApplying;
      if (caps.modelBlockedReason) gModelSelect.title = caps.modelBlockedReason;
      const gKeep = document.createElement("option");
      gKeep.value = KEEP_SENTINEL;
      gKeep.textContent = "Set all in group…";
      gModelSelect.appendChild(gKeep);
      if (caps.canResetModel) {
        const gDef = document.createElement("option");
        gDef.value = DEFAULT_SENTINEL;
        gDef.textContent = "Default model (all)";
        gModelSelect.appendChild(gDef);
      }
      for (const choice of caps.commonChoices) {
        const opt = document.createElement("option");
        opt.value = choice.id;
        opt.textContent = String(choice.label || choice.id);
        gModelSelect.appendChild(opt);
      }
      gModelSelect.value = KEEP_SENTINEL;
      gModelSelect.addEventListener("change", () => {
        if (gModelSelect.value === KEEP_SENTINEL) return;
        const val = gModelSelect.value === DEFAULT_SENTINEL ? null : gModelSelect.value;
        stageGroupEdit(group.harness, "model", val, groupBinding, gModelSelect);
      });
      gModelField.appendChild(gModelSelect);
      gControls.appendChild(gModelField);

      const gEffField = document.createElement("label");
      gEffField.className = "model-field";
      gEffField.appendChild(text("span", "muted", "Group effort"));
      const gEffSelect = document.createElement("select");
      gEffSelect.setAttribute("aria-label", `Group effort for ${group.harness}`);
      gEffSelect.setAttribute("data-focus-id", `model|group|effort|${group.harness}`);
      gEffSelect.disabled = Boolean(caps.effortBlockedReason) || modelPanelApplying;
      if (caps.effortBlockedReason) gEffSelect.title = caps.effortBlockedReason;
      const gEffKeep = document.createElement("option");
      gEffKeep.value = KEEP_SENTINEL;
      gEffKeep.textContent = "Set effort for group…";
      gEffSelect.appendChild(gEffKeep);
      if (caps.canResetEffort) {
        const gEffDef = document.createElement("option");
        gEffDef.value = DEFAULT_SENTINEL;
        gEffDef.textContent = "Default effort (all)";
        gEffSelect.appendChild(gEffDef);
      }
      for (const val of caps.commonEfforts) {
        const opt = document.createElement("option");
        opt.value = val.id;
        opt.textContent = String(val.label || val.id);
        gEffSelect.appendChild(opt);
      }
      gEffSelect.value = KEEP_SENTINEL;
      gEffSelect.addEventListener("change", () => {
        if (gEffSelect.value === KEEP_SENTINEL) return;
        const val = gEffSelect.value === DEFAULT_SENTINEL ? null : gEffSelect.value;
        stageGroupEdit(group.harness, "effort", val, groupBinding, gEffSelect);
      });
      gEffField.appendChild(gEffSelect);
      gControls.appendChild(gEffField);
      box.appendChild(gControls);

      if (caps.modelBlockedReason) {
        box.appendChild(text("p", "muted model-note", caps.modelBlockedReason));
      } else if (caps.effortBlockedReason) {
        box.appendChild(text("p", "muted model-note", caps.effortBlockedReason));
      }
      if (modelGroupErrors.has(group.harness)) {
        box.appendChild(text("p", "model-error", modelGroupErrors.get(group.harness)));
      }

      const list = document.createElement("div");
      list.className = "model-list";
      for (const row of group.rows) {
        list.appendChild(renderTargetModelEditor(row, false));
      }
      box.appendChild(list);
      section.appendChild(box);
    }

    if (modelPanelSummary) {
      section.appendChild(text("p", "model-note", modelPanelSummary));
    }

    const footer = document.createElement("div");
    footer.className = "model-footer";
    const applyAll = document.createElement("button");
    applyAll.type = "button";
    applyAll.textContent = modelPanelApplying
      ? "Applying…"
      : readyCount > 0 ? `Apply to ${readyCount}` : "Apply";
    applyAll.setAttribute("data-focus-id", "model|apply|all");
    applyAll.setAttribute("aria-label", "Apply staged model changes");
    const canApplyAll = Boolean(enabled("models.apply"))
      && !modelPanelApplying
      && driftedCount === 0
      && conflictCount === 0
      && previewingCount === 0
      && readyCount > 0;
    applyAll.disabled = !canApplyAll;
    if (!enabled("models.apply")) applyAll.title = "models.apply is not in this portal's action catalogue.";
    else if (conflictCount > 0) applyAll.title = "Resolve staged effort conflicts before applying.";
    else if (driftedCount > 0) applyAll.title = "Refresh preview before applying.";
    applyAll.addEventListener("click", () => { void applyModelTargets(undefined, boundEpoch, applyAll); });
    footer.appendChild(applyAll);

    if (stagedDrafts.length > 0) {
      const discardAll = document.createElement("button");
      discardAll.type = "button";
      discardAll.textContent = "Discard";
      discardAll.setAttribute("data-focus-id", "model|discard|all");
      discardAll.setAttribute("aria-label", "Discard staged model changes");
      discardAll.disabled = modelPanelApplying;
      discardAll.addEventListener("click", () => { discardModelDrafts(undefined, boundEpoch, discardAll); });
      footer.appendChild(discardAll);
    }

    const closePanel = document.createElement("button");
    closePanel.type = "button";
    closePanel.textContent = "Done";
    closePanel.setAttribute("data-focus-id", "model|panel|close");
    closePanel.setAttribute("aria-label", "Close models");
    closePanel.addEventListener("click", () => {
      state.modelsOpen = false;
      render();
    });
    footer.appendChild(closePanel);
    section.appendChild(footer);
    return section;
  }

  function renderRoom(room) {
    const article = document.createElement("article");
    const stateName = safeEnum(room.state, KNOWN_ROOM_STATES);
    const heading = text("h1", "", room.name || room.id);
    heading.title = room.path || room.id;
    article.appendChild(heading);
    const meta = text("p", "muted", stateName === "unknown" ? "unknown" : stateName);
    if (stateName === "unknown") meta.classList.add("unknown");
    article.appendChild(meta);
    appendManagement(article, "room:" + room.id, room.management_menu);

    article.appendChild(text("h2", "", "Needs"));
    const needs = state.needs.filter(need => need.room_id === room.id);
    const list = document.createElement("ul");
    list.className = "needs";
    if (needs.length === 0) list.appendChild(text("li", "muted", "Nothing in this room needs an answer."));
    for (const need of needs) list.appendChild(renderNeed(need));
    article.appendChild(list);

    const modelSnap = syncModelDrift();
    article.appendChild(text("h2", "", "Here"));
    const members = agentsIn(room);
    const mgmtWorkers = room.management_workers || [];
    const roomRec = lensRoomRecoverySummary(room, members, mgmtWorkers);
    if (roomRec) {
      const portalRec = portalApi();
      const roomRecText = portalRec && typeof portalRec.formatRoomRecoverySummary === "function"
        ? portalRec.formatRoomRecoverySummary(roomRec, lensServerRunning()) : "";
      if (roomRecText) {
        const recP = text("p", "muted room-recovery-summary", roomRecText);
        recP.setAttribute("data-room-recovery-summary", "true");
        recP.setAttribute("data-recovering-count", String(roomRec.total));
        if (roomRec.next_at) recP.setAttribute("data-recovery-next-at", String(roomRec.next_at));
        article.appendChild(recP);
      }
    }
    const agents = document.createElement("ul");
    agents.className = "agents";
    if (members.length === 0 && !mgmtWorkers.length) agents.appendChild(text("li", "muted", "No agents."));
    for (const agent of members) {
      const item = document.createElement("li");
      item.setAttribute("data-room-id", String(room.id));
      if (agent.worker_id) item.setAttribute("data-worker-id", String(agent.worker_id));
      if (agent.pairing) item.setAttribute("data-pairing", String(agent.pairing));
      if (agent.unlinked_reason) item.setAttribute("data-unlinked-reason", String(agent.unlinked_reason));
      const label = text("span", "", memberName(agent, room));
      label.title = portalNames() ? portalNames().memberDetail(agent) : "";
      const agentState = safeEnum(agent.state, KNOWN_AGENT_STATES);
      const mark = text("span", agentState === "unknown" ? "unknown" : "muted", ` · ${agentState}`);
      item.appendChild(label);
      item.appendChild(mark);
      const waiting = labels.queueLine(agent, Date.now());
      if (waiting) item.appendChild(text("span", "muted", ` · ${waiting}`));
      const target = modelSnap.byRowId.get(`member:${room.id}:${agent.id}`) || null;
      appendInlineModelControl(item, target);
      if (agent.last_turn_error_label) item.appendChild(text("span", "muted", ` · last turn failed: ${agent.last_turn_error_label}`));
      const pairedWorker = agent.worker_id && state.workers && typeof state.workers.get === "function"
        ? state.workers.get(agent.worker_id) : null;
      const agentRecovery = (agent.recovery && typeof agent.recovery === "object")
        ? agent.recovery
        : (pairedWorker && pairedWorker.recovery) || null;
      if (agentRecovery) {
        applyLensRecoveryAttrs(item, agentRecovery);
        const portal = portalApi();
        const recText = portal && typeof portal.formatRecoverySummary === "function"
          ? portal.formatRecoverySummary(agentRecovery, lensServerRunning()) : "";
        if (recText) {
          const recSpan = text("span", "muted", ` · ${recText}`);
          applyLensRecoveryAttrs(recSpan, agentRecovery);
          item.appendChild(recSpan);
        }
      } else if (agent.pairing === "unlinked" && agent.unlinked_reason) {
        const reasonLabel = agent.unlinked_reason === "stopped" ? "stopped"
          : agent.unlinked_reason === "paused" ? "paused"
          : agent.unlinked_reason === "blocked" ? "blocked"
          : agent.unlinked_reason === "orphan" ? "unlinked"
          : "unknown";
        item.appendChild(text("span", "muted", ` · ${reasonLabel}`));
      }
      if (agent.auto_interrupt_stalled || (pairedWorker && pairedWorker.auto_interrupt_stalled)) {
        item.appendChild(text("span", "muted", " · auto-interrupt"));
      }
      appendManagement(item, room.id + ":member:" + agent.id, agent.menu);
      agents.appendChild(item);
    }
    for (const worker of mgmtWorkers) {
      const liveW = state.workers && typeof state.workers.get === "function" ? state.workers.get(worker.id) : null;
      const wRecovery = worker.recovery || (liveW && liveW.recovery) || null;
      const portal = portalApi();
      const wRecText = wRecovery && portal && typeof portal.formatRecoverySummary === "function"
        ? portal.formatRecoverySummary(wRecovery, lensServerRunning()) : "";
      const workerText = worker.id + " · " + worker.desired +
        (wRecText ? ` · ${wRecText}` : "") +
        (worker.last_turn_error_label ? ` · last turn failed: ${worker.last_turn_error_label}` : "") +
        (worker.auto_interrupt_stalled ? " · auto-interrupt" : "");
      const item = text("li", worker.desired === "stopped" ? "management-stopped" : "", workerText);
      item.setAttribute("data-room-id", String(room.id));
      item.setAttribute("data-worker-id", String(worker.id));
      if (worker.category) item.setAttribute("data-worker-category", String(worker.category));
      if (wRecovery) applyLensRecoveryAttrs(item, wRecovery);
      appendManagement(item, room.id + ":worker:" + worker.id, worker.menu);
      agents.appendChild(item);
    }
    article.appendChild(agents);
    const portal = portalApi();
    if (portal && typeof portal.memberInviteMenu === "function" && portal.memberInviteMenu(room)) {
      if (!inviteViews.has(room.id)) inviteViews.set(room.id, {});
      article.appendChild(portal.memberInvitePicker(room, inviteViews.get(room.id), render, (node, key) => {
        node.setAttribute("data-focus-id", "invite|" + room.id + "|" + key);
        if (key !== "mode") node.setAttribute("aria-label", node.textContent);
      }));
    }

    article.appendChild(text("h2", "", "Keeper"));
    const keeperRow = document.createElement("div");
    keeperRow.className = "row";
    keeperRow.appendChild(text("span", "", room.keeper || "No keeper"));
    const assign = enabled("keeper.assign");
    for (const keeper of state.keepers.values()) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = keeper.alias;
      button.title = keeper.alias;
      if (keeper.alias === room.keeper) button.className = "on";
      if (!assign) {
        button.disabled = true;
        button.title = "keeper.assign is not in this portal's action catalogue.";
      } else {
        button.addEventListener("click", () => {
          void postAction("keeper.assign", { room_id: room.id, alias: keeper.alias }, `Set keeper ${keeper.alias}?`);
        });
      }
      keeperRow.appendChild(button);
    }
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "Clear";
    if (!assign) clear.disabled = true;
    else clear.addEventListener("click", () => {
      void postAction("keeper.assign", { room_id: room.id, alias: null }, "Clear the keeper?");
    });
    const assignedKeeper = state.keepers.get(room.keeper);
    const unassign = (assignedKeeper?.menu || []).filter(item => item.args.room_id === room.id);
    if (room.keeper && !unassign.length) keeperRow.appendChild(clear);
    article.appendChild(keeperRow);
    if (unassign.length) appendManagement(article, "keeper:" + assignedKeeper.alias, unassign);
    const newKeeper = newKeeperLine();
    if (newKeeper) article.appendChild(newKeeper);

    article.appendChild(renderCompose(room));
    return article;
  }

  function selectedTarget(room) {
    const options = new Set(["room"]);
    for (const agent of agentsIn(room)) options.add(`member:${agent.id}`);
    for (const keeper of state.keepers.values()) if (keeper && keeper.alias) options.add(`keeper:${keeper.alias}`);
    const target = state.composeTarget || "room";
    if (options.has(target)) return target;
    state.composeTarget = "room";
    return "room";
  }

  function keeperInbox(alias) {
    for (const keeper of state.keepers.values()) {
      if (keeper && keeper.alias === alias && typeof keeper.inbox === "string" && keeper.inbox) return keeper.inbox;
    }
    return "";
  }

  function keeperReady(target) {
    if (!target || !target.startsWith("keeper:")) return true;
    return keeperInbox(target.slice("keeper:".length)) !== "";
  }

  function composeKey(room, target) {
    const chosen = target || "room";
    if (chosen.startsWith("keeper:")) {
      const alias = chosen.slice("keeper:".length);
      const inbox = keeperInbox(alias);
      return inbox ? `${chosen}:${inbox}` : chosen;
    }
    return `${room.id}:${chosen}`;
  }

  function composeAction(target) {
    return target && target.startsWith("keeper:") ? "keeper.message" : "room.message";
  }

  function composeArgs(target, room, body) {
    if (target && target.startsWith("keeper:")) return { alias: target.slice("keeper:".length), body };
    if (target && target.startsWith("member:")) {
      return { room_id: room.id, body, to_agent_id: target.slice("member:".length) };
    }
    return { room_id: room.id, body };
  }

  function threadFor(target, room) {
    if (target && target.startsWith("keeper:")) {
      const alias = target.slice("keeper:".length);
      return typeof connection.keeperMessages === "function" ? connection.keeperMessages(alias) : [];
    }
    return typeof connection.messages === "function" ? connection.messages(room.id) : [];
  }

  function speaker(from, room) {
    if (!from) return "unknown";
    const portal = portalNames();
    if (!portal) return "unknown";
    return portal.memberLabel(from, room);
  }

  function renderCompose(room) {
    const section = document.createElement("section");
    section.appendChild(text("h2", "", "Message"));
    const target = selectedTarget(room);
    const key = composeKey(room, target);
    const actionName = composeAction(target);
    const entry = enabled(actionName);
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Message target");
    const options = [{ value: "room", label: "Room" }];
    for (const agent of agentsIn(room)) options.push({ value: `member:${agent.id}`, label: memberName(agent, room) });
    for (const keeper of state.keepers.values()) options.push({ value: `keeper:${keeper.alias}`, label: keeper.alias });
    for (const option of options) {
      const item = document.createElement("option");
      item.value = option.value;
      item.textContent = option.label;
      if (option.value === target) item.selected = true;
      select.appendChild(item);
    }
    const focusId = composeKey(room, target);
    select.setAttribute("data-focus-id", focusId);
    select.value = target;
    select.addEventListener("change", () => {
      state.composeTarget = select.value;
      render();
    });
    section.appendChild(select);

    const draft = field("textarea", "composer", "Message");
    draft.setAttribute("data-focus-id", focusId);
    draft.value = state.drafts[key] || "";
    section.appendChild(draft);

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Send";
    const sameQueued = () => state.accepted[key] === (state.drafts[key] || "");
    const ready = keeperReady(target);
    button.disabled = !entry || !ready || Boolean(state.flights[key]) || sameQueued();
    if (!entry) button.title = `${actionName} is not in this portal's action catalogue.`;
    else if (!ready) button.title = "This keeper has no inbox.";
    else if (sameQueued()) button.title = "This text is already queued.";
    draft.addEventListener("input", () => {
      state.drafts[key] = draft.value;
      persistLensChatDraft(key, draft.value);
      button.disabled = !entry || !ready || Boolean(state.flights[key]) || state.accepted[key] === draft.value;
      if (!ready) button.title = "This keeper has no inbox.";
      else if (entry && state.accepted[key] === draft.value) button.title = "This text is already queued.";
      else if (entry) button.title = "";
    });
    button.addEventListener("click", () => { void sendCompose(room); });
    globalThis.RoomsPortal.bindComposerSend(draft, button);
    section.appendChild(button);
    settleWaiting(room, target, key);
    if (state.statuses[key]) section.appendChild(text("p", "muted", state.statuses[key]));

    const list = document.createElement("ul");
    list.className = "thread";
    const items = threadFor(target, room);
    if (items.length === 0) list.appendChild(text("li", "muted", "No replies yet."));
    for (const item of items) {
      const row = document.createElement("li");
      const who = speaker(item.from, room);
      const kind = item.direction ? `${item.direction} · ` : "";
      const knownDelivery = item.direction === "question" && (item.delivery === "queued" || item.delivery === "delivered" || item.delivery === "held" || item.delivery === "refused");
      const meta = text("div", "muted", `#${item.seq} ${kind}${who}${knownDelivery ? ` · ${item.delivery}` : ""}`);
      const detail = portalNames() ? portalNames().memberDetail(item.from) : "";
      if (detail && detail !== who) meta.title = detail;
      row.appendChild(meta);
      row.appendChild(text("div", "", item.body || ""));
      const keeper = target && target.startsWith("keeper:") ? target.slice("keeper:".length) : null;
      const full = globalThis.RoomsPortal.fullMessageButton(connection, keeper ? "keepers" : "rooms", keeper || room.id, item);
      if (full) row.appendChild(full);
      list.appendChild(row);
    }
    section.appendChild(list);
    return section;
  }

  let shownThread = "";

  function closeKeeperThread() {
    if (!shownThread.startsWith("keeper:")) return;
    const alias = shownThread.slice("keeper:".length);
    shownThread = "";
    if (alias && typeof connection.closeKeeperMessages === "function") connection.closeKeeperMessages(alias);
  }

  function followThread(room) {
    const target = selectedTarget(room);
    const mark = target.startsWith("keeper:") ? target : `room:${room.id}`;
    if (shownThread === mark) return;
    const leaving = shownThread.startsWith("keeper:") ? shownThread.slice("keeper:".length) : "";
    shownThread = mark;
    if (leaving && typeof connection.closeKeeperMessages === "function") connection.closeKeeperMessages(leaving);
    void openThread(target, room.id);
  }

  async function openThread(target, roomId) {
    try {
      if (target && target.startsWith("keeper:")) {
        if (typeof connection.loadKeeperMessages === "function") await connection.loadKeeperMessages(target.slice("keeper:".length), 50);
        return;
      }
      if (typeof connection.loadMessages === "function") await connection.loadMessages(roomId, 50);
    } catch (error) {
      releaseStatus(error.message);
    }
  }

  function settleWaiting(room, target, key) {
    const mark = state.awaiting[key];
    if (!mark) return;
    const items = threadFor(target, room);
    if (mark.kind === "room") {
      // The row with this event_seq acknowledges the post. A newer room row is not delivery.
      if (state.statuses[key] !== "Posted · queued at send") return;
      let seen = false;
      for (const item of items) {
        if (item && item.seq === mark.seq) {
          seen = true;
          break;
        }
      }
      if (!seen) return;
      state.statuses[key] = "Posted";
      delete state.awaiting[key];
      if (state.statusKey === key) statusEl.textContent = "Posted";
      return;
    }
    if (mark.kind !== "keeper" || state.statuses[key] !== "Sent · waiting for delivery") return;
    const inbox = keeperInbox(mark.alias);
    if (!inbox) return;
    let replied = false;
    for (const item of items) {
      if (item && item.direction === "reply" && item.request_id === mark.requestId && item.inbox === inbox) {
        replied = true;
        break;
      }
    }
    if (!replied) return;
    state.statuses[key] = "Sent";
    delete state.awaiting[key];
    if (state.statusKey === key) statusEl.textContent = "Sent";
  }

  function claimStatus(key) {
    statusState.statusKey = key;
    statusEl.textContent = statusState.statuses[key];
  }

  function releaseStatus(text) {
    if (statusState) statusState.statusKey = null;
    statusEl.textContent = text;
  }

  function postedStatus(target, delivery) {
    if (delivery === "queued") return "Posted · queued at send";
    if (delivery === "held") return "Posted · delivery held";
    if (delivery === "refused") {
      return target === "room" ? "Posted · no recipient was woken" : "Posted · recipient not woken";
    }
    return "Posted";
  }

  async function sendCompose(room) {
    const target = selectedTarget(room);
    const key = composeKey(room, target);
    const name = composeAction(target);
    const entry = enabled(name);
    const portal = portalApi();
    if (!entry || !portal || !keeperReady(target) || state.flights[key]) return;
    const body = state.drafts[key] || "";
    if (!body.trim()) {
      state.statuses[key] = "Write a message before sending.";
      claimStatus(key);
      render();
      return;
    }
    if (state.accepted[key] === body) return;
    const args = labels.actionArgs(name, composeArgs(target, room, body));
    if (!args) {
      state.statuses[key] = "That action is missing a field.";
      claimStatus(key);
      return;
    }
    const subject = target.startsWith("keeper:")
      ? target.slice("keeper:".length)
      : target.startsWith("member:") ? memberName({ id: target.slice("member:".length) }, room) : "the room";
    if (entry.confirm && !window.confirm(`Send ${name} to ${subject}?`)) return;
    const retry = state.retries[key];
    const options = {};
    if (entry.confirm) options.confirmed = true;
    if (retry && retry.body === body) options.requestId = retry.requestId;
    state.flights[key] = true;
    releaseStatus("Sending…");
    render();
    const answer = await portal.act(name, args, options);
    delete state.flights[key];
    if (answer && answer.code === "theme_changed") {
      delete state.retries[key];
      return;
    }
    const unchanged = (state.drafts[key] || "") === body;
    const delivery = answer && answer.result && answer.result.delivery_status;
    const eventSeq = answer && answer.result ? answer.result.event_seq : undefined;
    const keeperRequest = answer && answer.result ? answer.result.request_id : undefined;
    if (answer && answer.ok && name === "room.message") {
      delete state.retries[key];
      if (typeof eventSeq !== "number") {
        state.statuses[key] = "Not confirmed: check the room before sending again";
      } else {
        state.statuses[key] = postedStatus(target, delivery);
        if (delivery === "queued") {
          state.accepted[key] = body;
          if (typeof eventSeq === "number") state.awaiting[key] = { kind: "room", seq: eventSeq };
          else delete state.awaiting[key];
        } else if (state.accepted[key] === body) delete state.accepted[key];
        if (unchanged) {
          delete state.drafts[key];
          persistLensChatDraft(key, "");
        }
      }
    } else if (answer && answer.ok && name === "keeper.message") {
      delete state.retries[key];
      if (delivery === "refused") state.statuses[key] = "Not sent: the keeper could not be reached";
      else if (delivery === "held") state.statuses[key] = "Not confirmed: check the conversation before sending again";
      else {
        state.statuses[key] = delivery === "queued" ? "Sent · waiting for delivery" : "Sent";
        if (delivery === "queued") {
          state.accepted[key] = body;
          const alias = target.slice("keeper:".length);
          if (typeof keeperRequest === "string" && keeperRequest) {
            state.awaiting[key] = { kind: "keeper", requestId: keeperRequest, alias };
          } else delete state.awaiting[key];
        } else if (state.accepted[key] === body) delete state.accepted[key];
        if (unchanged) {
          delete state.drafts[key];
          persistLensChatDraft(key, "");
        }
      }
    } else if (answer && answer.ok) {
      delete state.retries[key];
      if (name === "keeper.message" && delivery === "refused") state.statuses[key] = "Refused — it did not go out";
      else if (name === "keeper.message" && delivery === "held") {
        state.statuses[key] = "Held — unconfirmed. Check the conversation before sending again.";
      } else if (delivery === "held" || delivery === "refused") state.statuses[key] = `${delivery} — not sent`;
      else state.statuses[key] = delivery || "sent";
      if (delivery === "queued") state.accepted[key] = body;
      if (unchanged && delivery === "delivered") {
        delete state.drafts[key];
        if (state.accepted[key] === body) delete state.accepted[key];
      }
    } else if (answer && answer.code === "retry_expired") {
      delete state.retries[key];
      state.statuses[key] = "The retry was not sent. Check the conversation before sending again.";
    } else {
      state.statuses[key] = (answer && (answer.message || answer.code)) || "unknown";
      if (answer && answer.retry && answer.request_id) state.retries[key] = { body, requestId: answer.request_id };
      else delete state.retries[key];
    }
    claimStatus(key);
    render();
  }

  function renderStand() {
    const section = document.createElement("section");
    section.appendChild(text("h1", "", "How things stand"));
    const spanning = state.needs.filter(need => need.room_id == null);
    if (spanning.length > 0) {
      section.appendChild(text("h2", "", "No open room"));
      const list = document.createElement("ul");
      for (const need of spanning) list.appendChild(renderNeed(need));
      section.appendChild(list);
    }
    section.appendChild(text("h2", "", "Rooms"));
    const rooms = document.createElement("ul");
    rooms.className = "rooms";
    for (const room of orderedRooms()) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const roomNeeds = state.needs.filter(need => need.room_id === room.id);
      const lead = roomNeeds[0]
        ? needSentence(roomNeeds[0])
        : (safeEnum(room.state, KNOWN_ROOM_STATES) === "unknown" ? "unknown" : "Nothing needs an answer");
      button.textContent = `${room.name || room.id} · ${lead}`;
      button.addEventListener("click", () => {
        state.roomId = room.id;
        state.standing = false;
        render();
      });
      item.appendChild(button);
      appendManagement(item, "room:" + room.id, room.management_menu);
      rooms.appendChild(item);
    }
    section.appendChild(rooms);
    if (state.archived_rooms.length) {
      section.appendChild(text("h2", "", `Archived (${state.archived_rooms.length})`));
      const archived = document.createElement("ul");
      for (const room of state.archived_rooms) {
        const item = text("li", "", room.name);
        appendManagement(item, "archived:" + room.id, room.management_menu);
        archived.appendChild(item);
      }
      section.appendChild(archived);
    }
    const modelSnap = syncModelDrift();
    const keepers = Array.from(state.keepers.values()).filter(keeper => (keeper.menu || []).length || keeper.server || keeper.model);
    if (keepers.length) {
      section.appendChild(text("h2", "", "Keepers"));
      for (const keeper of keepers) {
        const group = text("div", "row", keeper.alias);
        const serverLine = portalApi()?.serverKeeperLine?.(keeper, "muted keeper-server");
        if (serverLine) group.appendChild(serverLine);
        const target = modelSnap.byRowId.get(`keeper:${keeper.alias}:${typeof keeper.inbox === "string" ? keeper.inbox : ""}`) || null;
        appendInlineModelControl(group, target);
        appendManagement(group, "keeper:" + keeper.alias, keeper.menu);
        section.appendChild(group);
      }
    }
    if (modelSnap.rows.length > 0) {
      const modelsRow = document.createElement("div");
      modelsRow.className = "row";
      const manageModels = document.createElement("button");
      manageModels.type = "button";
      manageModels.textContent = "Manage models";
      manageModels.setAttribute("data-focus-id", "model|panel|open");
      manageModels.setAttribute("aria-label", "Manage models");
      manageModels.addEventListener("click", () => {
        state.modelsOpen = true;
        render();
      });
      modelsRow.appendChild(manageModels);
      section.appendChild(modelsRow);
    }
    const newKeeper = newKeeperLine();
    if (newKeeper) section.appendChild(newKeeper);
    return section;
  }

  function labeled(root, label, id) {
    let found = null;
    const walk = (node) => {
      if (!node || found) return;
      if (typeof node.getAttribute === "function" && node.getAttribute("data-focus-id") === id
          && (id.startsWith("manage|") || id.startsWith("model|") || node.getAttribute("aria-label") === label)) {
        found = node;
        return;
      }
      for (const child of node.children || []) walk(child);
    };
    walk(root);
    return found;
  }

  function composerPlace() {
    const active = document.activeElement;
    if (!active || typeof active.getAttribute !== "function") return null;
    const label = active.getAttribute("aria-label");
    const id = active.getAttribute("data-focus-id");
    if (label !== "Message" && label !== "Message target"
        && !(id && (id.startsWith("invite|") || id.startsWith("keeper-open|") || id.startsWith("manage|") || id.startsWith("model|")))) {
      return null;
    }
    if (!id) return null;
    return { label, id, start: active.selectionStart, end: active.selectionEnd };
  }

  function restoreComposer(place) {
    if (!place) return;
    const node = labeled(pageEl, place.label, place.id);
    if (!node || typeof node.focus !== "function") return;
    if (typeof node.getAttribute !== "function" || node.getAttribute("data-focus-id") !== place.id) return;
    node.focus();
    if ((place.label === "Message" || place.label === "Keeper name") && typeof place.start === "number") {
      const end = typeof place.end === "number" ? place.end : place.start;
      node.selectionStart = place.start;
      node.selectionEnd = end;
    }
  }

  let handoff = typeof globalThis.RoomsPortal.takeHandoff === "function" ? globalThis.RoomsPortal.takeHandoff() : null;
  let handoffApplied = false;
  let loaded = false;
  let themeNote = "";

  function captureThemeHandoff() {
    if (state.standing || !state.roomId) return { standing: true };
    const room = state.rooms.get(state.roomId);
    if (!room) return { standing: true };
    const target = selectedTarget(room);
    const key = composeKey(room, target);
    const draft = state.drafts[key] || null;
    if (target.startsWith("member:")) {
      return { roomId: room.id, memberId: target.slice("member:".length), standing: false, draft };
    }
    if (target.startsWith("keeper:")) {
      const alias = target.slice("keeper:".length);
      return { roomId: room.id, keeperAlias: alias, keeperInbox: keeperInbox(alias) || null, standing: false, draft };
    }
    return { roomId: room.id, standing: false, draft };
  }

  function applyThemeHandoff() {
    if (handoffApplied || !loaded) return;
    handoffApplied = true;
    const saved = handoff;
    handoff = null;
    if (!saved) return;
    if (saved.roomId) {
      const room = state.rooms.get(saved.roomId);
      if (!room) {
        state.standing = true;
        return;
      }
      state.roomId = room.id;
      state.standing = false;
      let target = "room";
      let targetMatched = !saved.memberId && !saved.keeperAlias;
      if (saved.memberId && agentsIn(room).some(agent => agent && agent.id === saved.memberId)) {
        target = `member:${saved.memberId}`;
        targetMatched = true;
      } else if (saved.keeperAlias && saved.keeperInbox && keeperInbox(saved.keeperAlias) === saved.keeperInbox) {
        target = `keeper:${saved.keeperAlias}`;
        targetMatched = true;
      }
      state.composeTarget = target;
      if (saved.draft && targetMatched) state.drafts[composeKey(room, target)] = saved.draft;
      return;
    }
    if (saved.standing) {
      state.standing = true;
      return;
    }
    if (saved.keeperAlias && saved.keeperInbox && keeperInbox(saved.keeperAlias) === saved.keeperInbox) {
      const match = Array.from(state.rooms.values()).find(room => room && room.keeper === saved.keeperAlias);
      if (match) {
        state.roomId = match.id;
        state.standing = false;
        state.composeTarget = `keeper:${saved.keeperAlias}`;
        if (saved.draft) state.drafts[composeKey(match, state.composeTarget)] = saved.draft;
        return;
      }
      state.standing = true;
    }
  }

  function renderThemeBar() {
    if (!themeBarEl) return;
    const portal = globalThis.RoomsPortal;
    if (!portal || typeof portal.themes !== "function") {
      themeBarEl.hidden = true;
      themeBarEl.textContent = "";
      return;
    }
    const available = portal.themes();
    if (!Array.isArray(available) || available.length < 2) {
      themeBarEl.hidden = true;
      themeBarEl.textContent = "";
      return;
    }
    themeBarEl.hidden = false;
    themeBarEl.textContent = "";
    themeBarEl.appendChild(text("span", "", "Theme:"));
    const current = typeof portal.activeTheme === "function" ? portal.activeTheme() : "lens";
    const busy = typeof portal.busyReason === "function" ? portal.busyReason() : "";
    available.forEach((entry, index) => {
      if (index > 0) themeBarEl.appendChild(text("span", "muted", "·"));
      const active = entry.name === current;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = entry.title;
      if (active) button.className = "on";
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.setAttribute("data-focus-id", `theme|${entry.name}`);
      if (!active && busy) button.title = busy;
      button.addEventListener("click", () => {
        if (active || typeof portal.switchTheme !== "function") return;
        themeNote = "";
        Promise.resolve(portal.switchTheme(entry.name, captureThemeHandoff())).then(answer => {
          if (answer && answer.ok === false) {
            themeNote = answer.message || "Could not switch theme.";
            render();
          }
        });
      });
      themeBarEl.appendChild(button);
    });
    const note = themeNote || busy;
    if (note) {
      const status = text("span", "muted", note);
      status.setAttribute("role", "status");
      themeBarEl.appendChild(status);
    }
  }

  function render() {
    persistLensModelDrafts();
    applyThemeHandoff();
    ensureRoom();
    const needed = labels.roomsInNeed(state.needs);
    standingEl.textContent = needed.length === 0
      ? "Nothing needs an answer."
      : needed.length === 1 ? "One room needs an answer." : `${needed.length} rooms need an answer.`;
    const room = state.rooms.get(state.roomId);
    stepEl.disabled = state.rooms.size < 2;
    standEl.textContent = state.standing ? "Back to the room" : "How things stand";
    if (modelsEl) {
      modelsEl.className = state.modelsOpen ? "on" : "";
      modelsEl.setAttribute("aria-expanded", state.modelsOpen ? "true" : "false");
    }
    const place = composerPlace();
    modelRenderEpoch += 1;
    pageEl.textContent = "";
    if (state.modelsOpen) {
      closeKeeperThread();
      pageEl.appendChild(renderModelsPanel());
      renderThemeBar();
      restoreComposer(place);
      return;
    }
    if (state.standing || !room) {
      closeKeeperThread();
      pageEl.appendChild(renderStand());
      renderThemeBar();
      restoreComposer(place);
      return;
    }
    followThread(room);
    pageEl.appendChild(renderRoom(room));
    restoreComposer(place);
    const outside = state.needs.filter(need => need.room_id !== room.id);
    if (outside.length > 0) {
      const aside = document.createElement("section");
      aside.appendChild(text("h2", "", "Also"));
      const list = document.createElement("ul");
      for (const need of outside) list.appendChild(renderNeed(need));
      aside.appendChild(list);
      pageEl.appendChild(aside);
    }
    renderThemeBar();
  }

  document.addEventListener?.("click", event => {
    if (!keeperOpenShown || event.target?.closest?.(".keeper-open-box") || portalApi().hasKeeperNameDraft(keeperOpenView)) return;
    setKeeperOpen(false, false);
  });
  document.addEventListener?.("keydown", event => {
    if (event.key !== "Escape") return;
    if (keeperOpenShown) {
      event.preventDefault();
      setKeeperOpen(false, true);
      return;
    }
    if (openModelRowId) {
      event.preventDefault();
      const closedId = openModelRowId;
      openModelRowId = null;
      render();
      restoreComposer({ label: "", id: `model|open|${closedId}` });
      return;
    }
    if (state.modelsOpen) {
      event.preventDefault();
      state.modelsOpen = false;
      render();
      if (modelsEl && typeof modelsEl.focus === "function") modelsEl.focus();
    }
  });

  stepEl.addEventListener("click", stepRoom);
  standEl.addEventListener("click", () => {
    state.modelsOpen = false;
    state.standing = !state.standing;
    render();
  });
  if (modelsEl) {
    modelsEl.addEventListener("click", () => {
      state.modelsOpen = !state.modelsOpen;
      render();
    });
  }

  function showStatus(report) {
    if (!report) return;
    if (report.phase === "no_token") {
      standingEl.textContent = report.detail || "No portal token in this tab. Open the portal from the private launch page.";
      stepEl.hidden = true;
      standEl.hidden = true;
      if (modelsEl) modelsEl.hidden = true;
      return;
    }
    if (report.phase === "failed") {
      standingEl.textContent = `Could not connect: ${report.detail || "unknown"}`;
      return;
    }
    if (report.phase === "live") releaseStatus("Live");
    else if (report.phase === "reconnecting") releaseStatus(`Reconnecting… (${report.detail || "unknown"})`);
    else if (report.phase === "connecting") releaseStatus("Connecting…");
  }

  let statusState = null;
  const connection = globalThis.RoomsPortal.connect({
    theme: "lens",
    onChange(next) {
      loaded = true;
      if (state.roomId && next && next.rooms && !next.rooms.has(state.roomId)) state.roomId = null;
      restoreLensModelDrafts();
      render();
    },
    onStatus: showStatus
  });
  const state = connection.state;
  statusState = state;
  state.roomId = null;
  state.standing = false;
  state.modelsOpen = false;
  state.composeTarget = "room";
  state.drafts = {};
  restoreLensChatDrafts();
  state.statuses = {};
  state.awaiting = {};
  state.statusKey = null;
  state.flights = {};
  state.retries = {};
  state.accepted = {};
  globalThis.lensConnection = connection;
})();
