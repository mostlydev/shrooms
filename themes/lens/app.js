(() => {
  const labels = globalThis.lensLabels;
  const KNOWN_AGENT_STATES = new Set(["working", "idle", "stick", "held", "lost"]);
  const KNOWN_ROOM_STATES = new Set(["open", "down", "moving"]);

  const standingEl = document.getElementById("standing");
  const statusEl = document.getElementById("status");
  const stepEl = document.getElementById("step");
  const standEl = document.getElementById("stand");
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
        if (key !== "name") node.setAttribute("aria-label", node.textContent);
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

    article.appendChild(text("h2", "", "Here"));
    const agents = document.createElement("ul");
    agents.className = "agents";
    const members = agentsIn(room);
    if (members.length === 0 && !(room.management_workers || []).length) agents.appendChild(text("li", "muted", "No agents."));
    for (const agent of members) {
      const item = document.createElement("li");
      const label = text("span", "", memberName(agent, room));
      label.title = portalNames() ? portalNames().memberDetail(agent) : "";
      const agentState = safeEnum(agent.state, KNOWN_AGENT_STATES);
      const mark = text("span", agentState === "unknown" ? "unknown" : "muted", ` · ${agentState}`);
      item.appendChild(label);
      item.appendChild(mark);
      const waiting = labels.queueLine(agent, Date.now());
      if (waiting) item.appendChild(text("span", "muted", ` · ${waiting}`));
      const pairedWorker = agent.worker_id && state.workers && typeof state.workers.get === "function"
        ? state.workers.get(agent.worker_id) : null;
      if (agent.auto_interrupt_stalled || (pairedWorker && pairedWorker.auto_interrupt_stalled)) {
        item.appendChild(text("span", "muted", " · auto-interrupt"));
      }
      appendManagement(item, room.id + ":member:" + agent.id, agent.menu);
      agents.appendChild(item);
    }
    for (const worker of room.management_workers || []) {
      const item = text("li", worker.desired === "stopped" ? "management-stopped" : "",
        worker.id + " · " + worker.desired + (worker.auto_interrupt_stalled ? " · auto-interrupt" : ""));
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
        if (unchanged) delete state.drafts[key];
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
        if (unchanged) delete state.drafts[key];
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
    const keepers = Array.from(state.keepers.values()).filter(keeper => (keeper.menu || []).length || keeper.server);
    if (keepers.length) {
      section.appendChild(text("h2", "", "Keepers"));
      for (const keeper of keepers) {
        const group = text("div", "row", keeper.alias);
        const serverLine = portalApi()?.serverKeeperLine?.(keeper, "muted keeper-server");
        if (serverLine) group.appendChild(serverLine);
        appendManagement(group, "keeper:" + keeper.alias, keeper.menu);
        section.appendChild(group);
      }
    }
    const newKeeper = newKeeperLine();
    if (newKeeper) section.appendChild(newKeeper);
    return section;
  }

  function labeled(root, label, id) {
    let found = null;
    const walk = (node) => {
      if (!node || found) return;
      if (typeof node.getAttribute === "function" && node.getAttribute("data-focus-id") === id && (id.startsWith("manage|") || node.getAttribute("aria-label") === label)) {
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
    if (label !== "Message" && label !== "Message target" && !(id && (id.startsWith("invite|") || id.startsWith("keeper-open|") || id.startsWith("manage|")))) return null;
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
    applyThemeHandoff();
    ensureRoom();
    const needed = labels.roomsInNeed(state.needs);
    standingEl.textContent = needed.length === 0
      ? "Nothing needs an answer."
      : needed.length === 1 ? "One room needs an answer." : `${needed.length} rooms need an answer.`;
    const room = state.rooms.get(state.roomId);
    stepEl.disabled = state.rooms.size < 2;
    standEl.textContent = state.standing ? "Back to the room" : "How things stand";
    const place = composerPlace();
    pageEl.textContent = "";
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
    if (event.key !== "Escape" || !keeperOpenShown) return;
    event.preventDefault();
    setKeeperOpen(false, true);
  });

  stepEl.addEventListener("click", stepRoom);
  standEl.addEventListener("click", () => {
    state.standing = !state.standing;
    render();
  });

  function showStatus(report) {
    if (!report) return;
    if (report.phase === "no_token") {
      standingEl.textContent = report.detail || "No portal token in this tab. Open the portal from the private launch page.";
      stepEl.hidden = true;
      standEl.hidden = true;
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
      render();
    },
    onStatus: showStatus
  });
  const state = connection.state;
  statusState = state;
  state.roomId = null;
  state.standing = false;
  state.composeTarget = "room";
  state.drafts = {};
  state.statuses = {};
  state.awaiting = {};
  state.statusKey = null;
  state.flights = {};
  state.retries = {};
  state.accepted = {};
  globalThis.lensConnection = connection;
})();
