(function (root) {
  function queueLine(agent, now) {
    const queued = agent && agent.queued;
    if (!queued || typeof queued !== "object") return null;
    if (typeof queued.count !== "number" || queued.count <= 0) return null;
    const oldest = Date.parse(queued.oldest_at);
    if (Number.isNaN(oldest)) return `${queued.count} waiting`;
    const seconds = Math.max(0, Math.floor(((now || Date.now()) - oldest) / 1000));
    // Under a minute the age is in seconds, so a new wait does not read "0m".
    let age;
    if (seconds < 60) age = `${seconds}s`;
    else {
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) age = `${minutes}m`;
      else if (minutes < 60 * 24) age = `${Math.floor(minutes / 60)}h`;
      else age = `${Math.floor(minutes / (60 * 24))}d`;
    }
    return `${queued.count} waiting · oldest ${age}`;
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

  function catalogueEntry(name, catalogue, declared) {
    if (Array.isArray(declared) && !declared.includes(name)) return null;
    for (const entry of catalogue || []) {
      if (!entry || typeof entry !== "object" || entry.name !== name) continue;
      return { name, confirm: entry.confirm === true };
    }
    return null;
  }

  function actionArgs(name, input) {
    const source = input || {};
    const room_id = source.room_id;
    switch (name) {
      case "blocker.answer":
        if (!source.body) return null;
        return { room_id, blocker_id: source.blocker_id, body: source.body };
      case "room.message": {
        if (!source.body) return null;
        const args = { room_id, body: source.body };
        if (source.to_agent_id) args.to_agent_id = source.to_agent_id;
        return args;
      }
      case "keeper.message":
        if (!source.alias || !source.body) return null;
        return { alias: source.alias, body: source.body };
      case "keeper.assign":
        return { room_id, alias: source.alias == null || source.alias === "" ? null : source.alias };
      case "goal.confirm":
        return { room_id, goal_id: source.goal_id };
      case "goal.close":
        if (!["done", "failed", "withdrawn"].includes(source.status) || !source.evidence) return null;
        return { room_id, goal_id: source.goal_id, status: source.status, evidence: source.evidence };
      case "room.up":
        return room_id && source.worker_id ? { room_id, worker_id: source.worker_id } : null;
      case "worker.resume":
      case "worker.restart":
      case "worker.pause":
      case "worker.stop":
        return { worker_id: source.worker_id };
      default:
        return null;
    }
  }

  function actionRequest(name, input, requestId, confirm) {
    const args = actionArgs(name, input);
    if (!args || !requestId) return null;
    const body = { request_id: requestId, args };
    if (confirm === true) body.confirmed = true;
    return body;
  }

  root.lensLabels = {
    queueLine,
    roomsInNeed,
    catalogueEntry,
    actionArgs,
    actionRequest
  };
})(globalThis);
