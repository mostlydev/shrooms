(() => {
  const TOKEN_KEY = "rooms.portal.token";
  const KNOWN_AGENT_STATES = new Set(["working", "idle", "stick", "held", "lost"]);
  const KNOWN_NEED_KINDS = new Set(["blocker", "held_worker", "reconfirm", "lost_agent"]);
  const KNOWN_ROOM_STATES = new Set(["open", "down", "moving"]);

  const statusEl = document.getElementById("status");
  const countsEl = document.getElementById("counts");
  const needsEl = document.getElementById("needs-list");
  const roomsEl = document.getElementById("rooms-list");
  const messagesRoomEl = document.getElementById("messages-room");
  const messagesEl = document.getElementById("messages-list");
  const keepersEl = document.getElementById("keepers-list");
  const workersEl = document.getElementById("workers-list");

  const token = sessionStorage.getItem(TOKEN_KEY);
  if (!token) {
    statusEl.textContent = "No portal token in this tab. Open the portal from the private launch page.";
    return;
  }

  const state = {
    launch: null,
    rev: 0,
    needs: [],
    rooms: new Map(),
    keepers: new Map(),
    workers: new Map(),
    selectedRoomId: null,
    messagesByRoom: new Map()
  };

  function safeEnum(value, known) {
    return typeof value === "string" && known.has(value) ? value : "unknown";
  }

  function mergeMessages(existing, incoming) {
    const bySeq = new Map();
    for (const msg of existing || []) {
      if (msg && typeof msg.seq === "number") bySeq.set(msg.seq, msg);
    }
    for (const msg of incoming || []) {
      if (msg && typeof msg.seq === "number") bySeq.set(msg.seq, msg);
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  async function apiGet(path) {
    const res = await fetch(path, {
      headers: { "X-Portal-Token": token }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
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
        title.textContent = need.summary || need.id;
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
        const agentsSummary = (room.agents || [])
          .map(agent => `${agent.id}: ${safeEnum(agent.state, KNOWN_AGENT_STATES)}`)
          .join(", ");
        const keeperText = room.keeper ? `keeper ${room.keeper}` : "no keeper";
        meta.textContent = agentsSummary ? `${keeperText} · ${agentsSummary}` : keeperText;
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
      badge.textContent = keeper.reachable ? "reachable" : "unreachable";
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
      title.textContent = `${worker.id} (${worker.harness})`;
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
    if (!state.selectedRoomId) {
      messagesRoomEl.textContent = "Select a room to inspect recent messages.";
      return;
    }
    const room = state.rooms.get(state.selectedRoomId);
    messagesRoomEl.textContent = room ? `Room: ${room.name}` : `Room: ${state.selectedRoomId}`;
    const list = state.messagesByRoom.get(state.selectedRoomId) || [];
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
      meta.textContent = `#${msg.seq} ${msg.from || "system"}`;
      const body = document.createElement("div");
      body.textContent = msg.body || "";
      li.appendChild(meta);
      li.appendChild(body);
      messagesEl.appendChild(li);
    }
  }

  async function selectRoom(roomId) {
    state.selectedRoomId = roomId;
    renderMessages();
    try {
      const data = await apiGet(`/api/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=50`);
      const existing = state.messagesByRoom.get(roomId) || [];
      state.messagesByRoom.set(roomId, mergeMessages(existing, data.messages || []));
      renderMessages();
    } catch (err) {
      messagesRoomEl.textContent = `Could not load messages: ${err.message}`;
    }
  }

  async function loadSnapshot() {
    const snap = await apiGet("/api/v1/snapshot");
    state.launch = snap.launch;
    state.rev = snap.rev || 0;
    state.needs = snap.needs || [];
    state.rooms = new Map((snap.rooms || []).map(room => [room.id, room]));
    state.keepers = new Map((snap.keepers || []).map(keeper => [keeper.alias, keeper]));
    state.workers = new Map((snap.workers || []).map(worker => [worker.id, worker]));
    render();
    if (state.selectedRoomId && state.rooms.has(state.selectedRoomId)) {
      await selectRoom(state.selectedRoomId);
    }
  }

  async function applyEnvelope(envelope) {
    if (envelope.kind === "reset") {
      await loadSnapshot();
      return;
    }
    if (typeof envelope.rev === "number") {
      state.rev = envelope.rev;
    }
    const payload = envelope.payload;
    switch (envelope.kind) {
      case "room":
        state.rooms.set(payload.id, payload);
        break;
      case "keeper":
        state.keepers.set(payload.alias, payload);
        break;
      case "worker":
        state.workers.set(payload.id, payload);
        break;
      case "needs":
        state.needs = Array.isArray(payload) ? payload : [];
        break;
      case "message":
        if (payload && payload.room_id && payload.message) {
          const existing = state.messagesByRoom.get(payload.room_id) || [];
          state.messagesByRoom.set(payload.room_id, mergeMessages(existing, [payload.message]));
        }
        break;
      case "removed":
        if (payload && payload.kind === "room") state.rooms.delete(payload.id);
        if (payload && payload.kind === "keeper") state.keepers.delete(payload.id);
        if (payload && payload.kind === "worker") state.workers.delete(payload.id);
        break;
      default:
        break;
    }
    render();
  }

  async function followStream() {
    while (true) {
      try {
        const params = new URLSearchParams({ after: String(state.rev) });
        if (state.launch) params.set("launch", state.launch);
        const res = await fetch(`/api/v1/events?${params.toString()}`, {
          headers: { "X-Portal-Token": token }
        });
        if (!res.ok || !res.body) {
          throw new Error(`Stream HTTP ${res.status}`);
        }
        statusEl.textContent = "Live";
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            const dataLines = frame
              .split("\n")
              .filter(line => line.startsWith("data:"))
              .map(line => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            const envelope = JSON.parse(dataLines.join("\n"));
            await applyEnvelope(envelope);
          }
        }
      } catch (err) {
        statusEl.textContent = `Reconnecting… (${err.message})`;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  loadSnapshot()
    .then(() => followStream())
    .catch(err => {
      statusEl.textContent = `Could not connect: ${err.message}`;
    });
})();
