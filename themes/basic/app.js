(() => {
  const portalClient = RoomsPortal;
  const KNOWN_AGENT_STATES = new Set(["working", "idle", "stick", "held", "lost", "restarting", "recovering"]);
  const KNOWN_NEED_KINDS = new Set(["blocker", "held_worker", "reconfirm", "lost_agent", "held_delivery"]);
  const KNOWN_ROOM_STATES = new Set(["open", "down", "moving"]);

  const statusEl = document.getElementById("status");
  const countsEl = document.getElementById("counts");
  const needsEl = document.getElementById("needs-list");
  const roomsEl = document.getElementById("rooms-list");
  const messagesRoomEl = document.getElementById("messages-room");
  const messagesEl = document.getElementById("messages-list");
  const keepersEl = document.getElementById("keepers-list");
  const workersEl = document.getElementById("workers-list");

  let state = portalClient.emptyState();
  let selectedRoomId = null;

  function safeEnum(value, known) {
    return typeof value === "string" && known.has(value) ? value : "unknown";
  }

  /** A main label with the full id kept for the tooltip only. */
  function labelled(el, label, detail) {
    el.textContent = label;
    if (detail && detail !== label) el.title = detail;
    return el;
  }

  function render() {
    countsEl.textContent = `${state.rooms.size} rooms · ${state.keepers.size} keepers · ${state.workers.size} workers`;

    needsEl.textContent = "";
    if (state.needs.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "Nothing needs attention.";
      needsEl.appendChild(empty);
    } else {
      for (const need of state.needs) {
        const li = document.createElement("li");
        li.className = "card";
        const kind = safeEnum(need.kind, KNOWN_NEED_KINDS);
        const badge = document.createElement("span");
        badge.className = `badge ${kind === "blocker" || kind === "held_worker" ? "badge-danger" : "badge-warn"}`;
        badge.textContent = kind;
        const title = document.createElement("span");
        title.className = "card-title";
        title.textContent = portalClient.needText(need, state);
        li.appendChild(badge);
        li.appendChild(title);
        needsEl.appendChild(li);
      }
    }

    roomsEl.textContent = "";
    const rooms = [...state.rooms.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (rooms.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No rooms.";
      roomsEl.appendChild(empty);
    } else {
      for (const room of rooms) {
        const li = document.createElement("li");
        li.className = "card";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.addEventListener("click", () => {
          void selectRoom(room.id);
        });
        const header = document.createElement("div");
        header.className = "card-title";
        header.textContent = `${room.name} (${safeEnum(room.state, KNOWN_ROOM_STATES)})`;
        const meta = document.createElement("div");
        meta.className = "card-meta";
        const keeperEl = document.createElement("span");
        keeperEl.textContent = room.keeper ? `keeper ${room.keeper}` : "no keeper";
        meta.appendChild(keeperEl);
        for (const agent of room.agents || []) {
          const agentEl = document.createElement("span");
          labelled(agentEl, `· ${portalClient.memberLabel(agent, room)}: ${safeEnum(agent.state, KNOWN_AGENT_STATES)}`,
            portalClient.memberDetail(agent));
          meta.appendChild(agentEl);
        }
        btn.appendChild(header);
        btn.appendChild(meta);
        li.appendChild(btn);
        roomsEl.appendChild(li);
      }
    }

    keepersEl.textContent = "";
    for (const keeper of state.keepers.values()) {
      const li = document.createElement("li");
      li.className = "card";
      const badge = document.createElement("span");
      badge.className = `badge ${keeper.reachable ? "badge-ok" : "badge-warn"}`;
      badge.textContent = keeper.reachable
        ? "reachable"
        : keeper.delivery_state === "not_enabled"
          ? "not enabled"
          : keeper.delivery_state === "catch_up_only"
            ? "catch-up only"
            : "unreachable";
      const label = document.createElement("span");
      label.className = "card-title";
      label.textContent = `${keeper.alias} (${keeper.harness})`;
      li.appendChild(badge);
      li.appendChild(label);
      keepersEl.appendChild(li);
    }

    workersEl.textContent = "";
    for (const worker of state.workers.values()) {
      const li = document.createElement("li");
      li.className = "card";
      const title = document.createElement("div");
      title.className = "card-title";
      labelled(title, portalClient.workerLabelAcrossRooms(worker, state), worker.id);
      const meta = document.createElement("div");
      meta.className = "card-meta";
      meta.textContent = worker.hold_reason ? `held: ${worker.hold_reason}` : `desired: ${worker.desired}`;
      li.appendChild(title);
      li.appendChild(meta);
      workersEl.appendChild(li);
    }

    renderMessages();
  }

  function renderMessages() {
    messagesEl.textContent = "";
    if (!selectedRoomId) {
      messagesRoomEl.textContent = "Select a room to inspect recent messages.";
      return;
    }
    const room = state.rooms.get(selectedRoomId);
    messagesRoomEl.textContent = room ? `Room: ${room.name}` : "Room: unknown";
    const list = state.messages.get(selectedRoomId) || [];
    if (list.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No messages yet.";
      messagesEl.appendChild(empty);
      return;
    }
    for (const msg of list) {
      const li = document.createElement("li");
      li.className = "card";
      const meta = document.createElement("div");
      meta.className = "card-meta";
      labelled(meta, `#${msg.seq} ${msg.from ? portalClient.memberLabel(msg.from, room) : "system"}`, msg.from || "");
      const body = document.createElement("div");
      body.textContent = msg.body || "";
      li.appendChild(meta);
      li.appendChild(body);
      const full = portalClient.fullMessageButton(portal, "rooms", selectedRoomId, msg);
      if (full) li.appendChild(full);
      messagesEl.appendChild(li);
    }
  }

  async function selectRoom(roomId) {
    selectedRoomId = roomId;
    renderMessages();
    try {
      await portal.loadMessages(roomId, 50);
    } catch (err) {
      messagesRoomEl.textContent = `Could not load messages: ${err.message}`;
    }
  }

  const portal = portalClient.connect({
    theme: "basic",
    onChange(next) {
      state = next;
      render();
    },
    onStatus(status) {
      if (status.phase === "live") statusEl.textContent = "Live";
      else if (status.phase === "connecting") statusEl.textContent = "Connecting…";
      else if (status.phase === "reconnecting") statusEl.textContent = `Reconnecting… (${status.detail})`;
      else if (status.phase === "failed") statusEl.textContent = `Could not connect: ${status.detail}`;
      else statusEl.textContent = status.detail;
    }
  });
})();
