/*
 * The shared portal client, served to every theme at /portal.js.
 *
 * It does the transport (snapshot, live stream with resume and reset, room
 * messages) and holds the one implementation of how a room member is named.
 * A theme that loads it contains only presentation. Using it is optional;
 * the naming rule is not.
 */
(function (root) {
  "use strict";

  var TOKEN_KEY = "rooms.portal.token";
  var MIN_SUFFIX = 4;

  function text(value) {
    return typeof value === "string" ? value : "";
  }

  /** "claude:1a2b3c4d" -> { kind: "claude", rest: "1a2b3c4d" }. */
  function splitId(id) {
    var value = text(id);
    var colon = value.indexOf(":");
    return colon < 0 ? { kind: value, rest: "" } : { kind: value.slice(0, colon), rest: value.slice(colon + 1) };
  }

  function memberId(member) {
    return typeof member === "string" ? member : text(member && member.id);
  }

  /** The short name a harness is shown by. */
  var HARNESS_LABELS = { antigravity: "agy" };

  function shortHarness(name) {
    var value = text(name);
    return Object.prototype.hasOwnProperty.call(HARNESS_LABELS, value) ? HARNESS_LABELS[value] : value;
  }

  /**
   * The harness part of a label. It comes from the id, so a member given as
   * an object and the same member given as a bare id (a message's sender, a
   * need's subject) are always named alike. The declared harness is used only
   * for an id that has no harness part.
   */
  function harnessOf(member) {
    var parts = splitId(memberId(member));
    if (parts.rest) return shortHarness(parts.kind);
    var declared = typeof member === "string" ? "" : text(member && member.harness);
    return shortHarness(declared || parts.kind);
  }

  function roomAgents(room) {
    return room && Array.isArray(room.agents) ? room.agents : [];
  }

  /**
   * The main label for a member of a room.
   *
   * A member is named by its harness; the room is the context. Only when
   * another member of the same harness is in the room does it gain the
   * shortest part of its id that tells the two apart. A person is named by
   * their username alone, whatever follows it in the id. The full id is for
   * a tooltip or detail view: memberDetail.
   */
  function memberLabel(member, room) {
    var id = memberId(member);
    var parts = splitId(id);
    if (parts.kind === "human") return parts.rest.split(":")[0] || id;
    var harness = harnessOf(member);
    if (!harness) return id;
    var peers = [];
    var agents = roomAgents(room);
    for (var index = 0; index < agents.length; index++) {
      var other = agents[index];
      var otherId = memberId(other);
      if (otherId && otherId !== id && harnessOf(other) === harness) peers.push(splitId(otherId).rest);
    }
    if (peers.length === 0 || !parts.rest) return harness;
    for (var length = Math.min(MIN_SUFFIX, parts.rest.length); length < parts.rest.length; length++) {
      var prefix = parts.rest.slice(0, length);
      var clash = false;
      for (var peer = 0; peer < peers.length; peer++) {
        if (peers[peer].slice(0, length) === prefix) { clash = true; break; }
      }
      if (!clash) return harness + " " + prefix;
    }
    return harness + " " + parts.rest;
  }

  /** The label for a list that spans rooms, where the room is not the context. */
  function memberLabelAcrossRooms(member, room) {
    var label = memberLabel(member, room);
    var name = text(room && room.name);
    return name ? label + " · " + name : label;
  }

  /** The full id, for a tooltip or a detail view only. */
  function memberDetail(member) {
    return memberId(member);
  }

  function lookup(collection, id) {
    if (!collection || !id) return null;
    if (typeof collection.get === "function") return collection.get(id) || null;
    if (Array.isArray(collection)) {
      for (var index = 0; index < collection.length; index++) {
        if (collection[index] && collection[index].id === id) return collection[index];
      }
    }
    return null;
  }

  function values(collection) {
    if (!collection) return [];
    if (typeof collection.values === "function" && !Array.isArray(collection)) return Array.from(collection.values());
    return Array.isArray(collection) ? collection : [];
  }

  /**
   * The label for a server worker. A worker that is a member of its room is
   * named as that member. One that is not yet a member is named by its
   * harness, and by its own id as well only when another such worker of the
   * same harness sits in the same room.
   */
  function workerLabel(worker, state) {
    if (!worker) return "";
    var room = lookup(state && state.rooms, worker.room_id);
    if (worker.agent_id) return memberLabel({ id: worker.agent_id, harness: worker.harness }, room);
    var harness = shortHarness(worker.harness) || text(worker.id);
    var all = values(state && state.workers);
    for (var index = 0; index < all.length; index++) {
      var other = all[index];
      if (other && other.id !== worker.id && !other.agent_id && other.harness === worker.harness &&
          (other.room_id || null) === (worker.room_id || null)) {
        return harness + " " + text(worker.id);
      }
    }
    return harness;
  }

  function workerLabelAcrossRooms(worker, state) {
    var label = workerLabel(worker, state);
    var room = lookup(state && state.rooms, worker && worker.room_id);
    var name = text(room && room.name);
    return name ? label + " · " + name : label;
  }

  /**
   * The sentence for one entry of the needs list. The snapshot's own summary
   * names members by full id, so for the kinds this client knows it builds
   * the sentence from the entry's subject instead; any other kind keeps the
   * summary as sent.
   */
  function needText(need, state) {
    if (!need) return "";
    var room = lookup(state && state.rooms, need.room_id);
    if (need.kind === "lost_agent" && need.subject_id) {
      return memberLabelAcrossRooms(need.subject_id, room) + " is lost";
    }
    if (need.kind === "held_worker") {
      // A worker that is a member of its room is named as that member, which
      // needs only the room. Otherwise the workers section names it, when the
      // theme asked for that section.
      var label = "";
      var agents = roomAgents(room);
      for (var index = 0; index < agents.length; index++) {
        if (agents[index] && agents[index].worker_id === need.subject_id) {
          label = memberLabelAcrossRooms(agents[index], room);
          break;
        }
      }
      var worker = lookup(state && state.workers, need.subject_id);
      if (!label && worker) label = workerLabelAcrossRooms(worker, state);
      if (label) {
        var hold = need.hold || (worker && worker.hold) || null;
        var reason = text(hold ? hold.reason : worker && worker.hold_reason);
        var parts = [];
        if (reason) parts.push("held: " + reason);
        if (hold && hold.folder_missing) parts.push("missing its folder");
        return label + " is " + (parts.length ? parts.join(" and ") : "held");
      }
    }
    // Any other need about a worker of this room: the snapshot's sentence
    // opens with the worker's id, which gives way to the member's label.
    var summary = text(need.summary);
    var subject = text(need.subject_id);
    if (subject && summary.indexOf(subject + " ") === 0) {
      var members = roomAgents(room);
      for (var member = 0; member < members.length; member++) {
        if (members[member] && members[member].worker_id === subject) {
          return memberLabelAcrossRooms(members[member], room) + summary.slice(subject.length);
        }
      }
    }
    return summary || text(need.id);
  }

  function mergeMessages(existing, incoming) {
    var bySeq = new Map();
    var lists = [existing || [], incoming || []];
    for (var list = 0; list < lists.length; list++) {
      for (var index = 0; index < lists[list].length; index++) {
        var message = lists[list][index];
        if (message && typeof message.seq === "number") bySeq.set(message.seq, message);
      }
    }
    return Array.from(bySeq.values()).sort(function (left, right) { return left.seq - right.seq; });
  }

  function emptyState() {
    return {
      launch: null, rev: 0, operator: null, needs: [], rooms: new Map(), keepers: new Map(), workers: new Map(),
      sets: [], shared_goals: [], workers_problem: null, messages: new Map()
    };
  }

  function applySnapshot(state, snapshot) {
    state.launch = snapshot.launch || null;
    state.rev = snapshot.rev || 0;
    state.operator = snapshot.operator || null;
    state.needs = snapshot.needs || [];
    state.rooms = new Map((snapshot.rooms || []).map(function (room) { return [room.id, room]; }));
    state.keepers = new Map((snapshot.keepers || []).map(function (keeper) { return [keeper.alias, keeper]; }));
    state.workers = new Map((snapshot.workers || []).map(function (worker) { return [worker.id, worker]; }));
    state.sets = snapshot.sets || [];
    state.shared_goals = snapshot.shared_goals || [];
    state.workers_problem = snapshot.workers_problem || null;
  }

  /** Replaces the entry with the same key in a list, or adds it, keeping the list's order. */
  function upsert(list, key, entry) {
    var next = (list || []).slice();
    for (var index = 0; index < next.length; index++) {
      if (next[index] && next[index][key] === entry[key]) { next[index] = entry; return next; }
    }
    next.push(entry);
    return next;
  }

  function without(list, key, value) {
    return (list || []).filter(function (entry) { return !entry || entry[key] !== value; });
  }

  /**
   * Applies one stream event to the state. Returns "reset" when the snapshot
   * must be loaded again, "stale" for an event at or before the position the
   * state already holds (a frame read before a reset, or sent twice), and
   * "applied" otherwise.
   */
  function applyEvent(state, envelope) {
    if (!envelope || envelope.kind === "reset") return "reset";
    if (envelope.launch && state.launch && envelope.launch !== state.launch) return "reset";
    if (typeof envelope.rev === "number") {
      if (envelope.rev <= state.rev) return "stale";
      state.rev = envelope.rev;
    }
    var payload = envelope.payload;
    switch (envelope.kind) {
      case "room":
        if (payload && payload.id) state.rooms.set(payload.id, payload);
        break;
      case "keeper":
        if (payload && payload.alias) state.keepers.set(payload.alias, payload);
        break;
      case "worker":
        if (payload && payload.id) state.workers.set(payload.id, payload);
        break;
      case "set":
        if (payload && payload.name) state.sets = upsert(state.sets, "name", payload);
        break;
      case "shared_goal":
        if (payload && payload.id) state.shared_goals = upsert(state.shared_goals, "id", payload);
        break;
      case "needs":
        state.needs = Array.isArray(payload) ? payload : [];
        break;
      case "message":
        if (payload && payload.room_id && payload.message) {
          state.messages.set(payload.room_id, mergeMessages(state.messages.get(payload.room_id), [payload.message]));
        }
        break;
      case "removed":
        if (payload && payload.kind === "room") state.rooms.delete(payload.id);
        if (payload && payload.kind === "keeper") state.keepers.delete(payload.id);
        if (payload && payload.kind === "worker") state.workers.delete(payload.id);
        if (payload && payload.kind === "set") state.sets = without(state.sets, "name", payload.id);
        if (payload && payload.kind === "shared_goal") state.shared_goals = without(state.shared_goals, "id", payload.id);
        break;
      default:
        break;
    }
    return "applied";
  }

  /**
   * Connects a theme to the portal.
   *
   *   var portal = RoomsPortal.connect({
   *     onChange: function (state) { ... },   // after the snapshot and after every event
   *     onStatus: function (status) { ... }   // { phase, detail }
   *   });
   *
   * phase is one of "no_token", "connecting", "live", "reconnecting", "failed".
   */
  function connect(handlers) {
    var onChange = handlers && typeof handlers.onChange === "function" ? handlers.onChange : function () {};
    var onStatus = handlers && typeof handlers.onStatus === "function" ? handlers.onStatus : function () {};
    var retryMs = handlers && typeof handlers.retryMs === "number" ? handlers.retryMs : 1000;
    var state = emptyState();
    var stopped = false;
    var token = null;
    try { token = root.sessionStorage.getItem(TOKEN_KEY); } catch (error) { token = null; }

    function status(phase, detail) { onStatus({ phase: phase, detail: detail || "" }); }

    async function get(path) {
      var response = await root.fetch(path, { headers: { "X-Portal-Token": token } });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    }

    async function loadSnapshot() {
      applySnapshot(state, await get("/api/v1/snapshot"));
      onChange(state);
    }

    async function loadMessages(roomId, limit) {
      var data = await get("/api/v1/rooms/" + encodeURIComponent(roomId) + "/messages?limit=" + (limit || 50));
      state.messages.set(roomId, mergeMessages(state.messages.get(roomId), data.messages || []));
      onChange(state);
      return state.messages.get(roomId);
    }

    /** After a reset the stream may have skipped messages, so rooms already opened are read again. */
    async function reload() {
      await loadSnapshot();
      var opened = Array.from(state.messages.keys());
      for (var index = 0; index < opened.length; index++) {
        if (state.rooms.has(opened[index])) await loadMessages(opened[index]);
        else state.messages.delete(opened[index]);
      }
    }

    async function follow() {
      while (!stopped) {
        try {
          var params = new URLSearchParams({ after: String(state.rev) });
          if (state.launch) params.set("launch", state.launch);
          var response = await root.fetch("/api/v1/events?" + params.toString(), { headers: { "X-Portal-Token": token } });
          if (!response.ok || !response.body) throw new Error("Stream HTTP " + response.status);
          status("live");
          var reader = response.body.getReader();
          var decoder = new TextDecoder();
          var buffer = "";
          while (!stopped) {
            var chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            var frames = buffer.split("\n\n");
            buffer = frames.pop() || "";
            for (var index = 0; index < frames.length; index++) {
              var lines = frames[index].split("\n")
                .filter(function (line) { return line.startsWith("data:"); })
                .map(function (line) { return line.slice(5).trim(); });
              if (lines.length === 0) continue;
              var outcome = applyEvent(state, JSON.parse(lines.join("\n")));
              if (outcome === "reset") await reload();
              else if (outcome === "applied") onChange(state);
            }
          }
        } catch (error) {
          if (!stopped) status("reconnecting", error && error.message);
        }
        if (!stopped) await new Promise(function (resolve) { root.setTimeout(resolve, retryMs); });
      }
    }

    var portal = {
      state: state,
      loadMessages: loadMessages,
      messages: function (roomId) { return state.messages.get(roomId) || []; },
      stop: function () { stopped = true; }
    };

    if (!token) {
      status("no_token", "No portal token in this tab. Open the portal from the private launch page.");
      return portal;
    }
    status("connecting");
    loadSnapshot().then(follow).catch(function (error) { status("failed", error && error.message); });
    return portal;
  }

  root.RoomsPortal = {
    connect: connect,
    memberLabel: memberLabel,
    memberLabelAcrossRooms: memberLabelAcrossRooms,
    memberDetail: memberDetail,
    workerLabel: workerLabel,
    workerLabelAcrossRooms: workerLabelAcrossRooms,
    needText: needText,
    mergeMessages: mergeMessages,
    applySnapshot: applySnapshot,
    applyEvent: applyEvent,
    emptyState: emptyState
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
