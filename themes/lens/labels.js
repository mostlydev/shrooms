(function (root) {
  const KNOWN_KINDS = {
    blocker: "Blocker",
    held_worker: "Held worker",
    reconfirm: "Reconfirm",
    lost_agent: "Lost"
  };

  function username(id) {
    const parts = String(id || "").split(":");
    if (parts[0] !== "human" || !parts[1]) return null;
    return parts[1];
  }

  function hexTail(id) {
    const match = String(id || "").match(/[0-9a-f]{4,}$/i);
    return match ? match[0].toLowerCase() : "";
  }

  function uniqueSuffix(id, peers) {
    const tail = hexTail(id);
    if (!tail) return "";
    const others = peers
      .filter(peer => peer.id !== id)
      .map(peer => hexTail(peer.id))
      .filter(Boolean);
    for (let length = 4; length <= tail.length; length += 1) {
      const cut = tail.slice(0, length);
      if (!others.some(other => other.slice(0, length) === cut)) return cut;
    }
    return tail;
  }

  function harnessOf(agent) {
    if (agent && typeof agent.harness === "string" && agent.harness) return agent.harness;
    return String(agent && agent.id || "").split(":")[0] || "unknown";
  }

  function memberLabel(agent, peers) {
    const group = Array.isArray(peers) ? peers : [];
    const human = username(agent && agent.id);
    if (human) {
      const same = group.filter(peer => username(peer.id) === human);
      if (same.length < 2) return human;
      const suffix = uniqueSuffix(agent.id, same);
      return suffix ? `${human} ${suffix}` : human;
    }
    const harness = harnessOf(agent);
    const same = group.filter(peer => harnessOf(peer) === harness);
    if (same.length < 2) return harness;
    const suffix = uniqueSuffix(agent.id, same);
    return suffix ? `${harness} ${suffix}` : harness;
  }

  function subjectLabel(subjectId, agents) {
    const list = Array.isArray(agents) ? agents : [];
    const agent = list.find(item => item && item.id === subjectId);
    if (agent) return memberLabel(agent, list);
    return subjectId == null || subjectId === "" ? "unknown" : String(subjectId);
  }

  function holdBits(hold) {
    if (!hold || typeof hold !== "object") return [];
    const bits = [];
    if (hold.reason) bits.push(String(hold.reason));
    if (hold.folder_missing || hold.stale === "folder_missing") bits.push("folder missing");
    if (hold.stale && hold.stale !== "folder_missing") bits.push(String(hold.stale).replaceAll("_", " "));
    return bits;
  }

  function needLine(need, agents, roomName) {
    const title = KNOWN_KINDS[need && need.kind];
    if (!title) return (need && (need.summary || need.id)) || "unknown";
    const parts = [title, subjectLabel(need.subject_id, agents), ...holdBits(need && need.hold)];
    if (roomName) parts.push(String(roomName));
    return parts.filter(Boolean).join(" · ");
  }

  function roomsInNeed(needs) {
    const order = [];
    const seen = new Set();
    for (const need of needs || []) {
      if (!need || need.room_id == null || need.room_id === "") continue;
      if (seen.has(need.room_id)) continue;
      seen.add(need.room_id);
      order.push(need.room_id);
    }
    return order;
  }

  function catalogueEntry(name, catalogue) {
    for (const entry of catalogue || []) {
      if (typeof entry === "string" && entry === name) return { name, confirm: false };
      if (entry && typeof entry === "object" && entry.name === name) {
        return { name, confirm: entry.confirm === true };
      }
    }
    return null;
  }

  root.lensLabels = {
    memberLabel,
    subjectLabel,
    needLine,
    roomsInNeed,
    catalogueEntry
  };
})(globalThis);
