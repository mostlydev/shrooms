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
  var VIEW_KEY = "rooms.portal.view";
  var MAX_HANDOFF_DRAFT = 4096;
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
      return need.remedy === "room.delete" ? text(need.summary) : memberLabelAcrossRooms(need.subject_id, room) + " is lost";
    }
    if (need.room_down) return text(need.summary);
    if (need.kind === "held_worker" && !need.pin_unavailable) {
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
        var signIn = reason === "auth_required" || reason === "wrong_auth_mode" ? text(worker && worker.remedy) : "";
        return label + " is " + (parts.length ? parts.join(" and ") : "held") + (signIn ? " · " + signIn : "");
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

  var TRAFFIC_ROUTE_RANK = { keeper_ask: 1, keeper_delivery: 2, visitor_reply: 3 };
  var TRAFFIC_DELIVERY_RANK = { posted: 1, woken: 2, acknowledged: 3 };

  function compareTrafficNewestFirst(left, right) {
    if (left.event_seq !== right.event_seq) return right.event_seq - left.event_seq;
    var leftRank = TRAFFIC_ROUTE_RANK[left.route_kind] || 0;
    var rightRank = TRAFFIC_ROUTE_RANK[right.route_kind] || 0;
    if (leftRank !== rightRank) return rightRank - leftRank;
    if (left.id === right.id) return 0;
    return left.id < right.id ? 1 : -1;
  }

  function pickMoreProgressedTraffic(existing, incoming) {
    if (!existing) return incoming;
    if (!incoming) return existing;
    var prevRank = TRAFFIC_DELIVERY_RANK[existing.delivery_state] || 0;
    var nextRank = TRAFFIC_DELIVERY_RANK[incoming.delivery_state] || 0;
    if (prevRank > nextRank) return existing;
    if (prevRank === nextRank && existing.acknowledged_at && !incoming.acknowledged_at) return existing;
    return incoming;
  }

  function mergeTraffic(existing, incoming) {
    var byId = new Map();
    var lists = [existing || [], incoming || []];
    for (var list = 0; list < lists.length; list++) {
      for (var index = 0; index < lists[list].length; index++) {
        var item = lists[list][index];
        if (item && typeof item.id === "string" && item.id) {
          byId.set(item.id, pickMoreProgressedTraffic(byId.get(item.id), item));
        }
      }
    }
    return Array.from(byId.values()).sort(compareTrafficNewestFirst);
  }

  function emptyState() {
    return {
      launch: null, rev: 0, operator: null, portal: null, needs: [], rooms: new Map(), archived_rooms: [], keepers: new Map(), workers: new Map(), available_sessions: [],
      sets: [], shared_goals: [], workers_problem: null, world: null, settings_batches: [], messages: new Map(), keeper_messages: new Map(), keeper_menu: [],
      starting_keepers: [],
      keeper_arrivals: new Map(), keeper_dropped: new Set(),
      traffic: [], traffic_loaded: false, traffic_has_more: false, traffic_next_before: null,
      traffic_seen: new Set(), traffic_motion_queue: [], traffic_error: null,
      traffic_fetch_trackers: new Set()
    };
  }

  /**
   * Whether two keeper entries are the same inbox. An alias can be given up
   * and registered again, or taken over, and the new inbox must not inherit
   * the old one's conversation. The portal may mark an inbox with an opaque
   * value; without one, the alias still being present is all there is to go on.
   */
  function sameInbox(before, after) {
    if (!before || !after) return false;
    if (before.inbox && after.inbox) return before.inbox === after.inbox;
    return true;
  }

  /**
   * Forgets a keeper's conversation, and makes any read of it still under way
   * come to nothing. The alias is noted so a connection that has the thread
   * open can read it again for whoever holds the alias now.
   */
  function dropKeeperConversation(state, alias) {
    state.keeper_messages.delete(alias);
    state.keeper_arrivals.delete(alias);
    state.keeper_dropped.add(alias);
  }

  /** The opaque mark of a keeper's inbox, or null when the portal gives none. */
  function inboxOf(holder) { return holder && holder.inbox ? holder.inbox : null; }

  function applySnapshot(state, snapshot) {
    state.launch = snapshot.launch || null;
    state.rev = snapshot.rev || 0;
    state.operator = snapshot.operator || null;
    state.portal = snapshot.portal || null;
    state.needs = snapshot.needs || [];
    state.archived_rooms = Array.isArray(snapshot.archived_rooms) ? snapshot.archived_rooms : [];
    state.available_sessions = Array.isArray(snapshot.available_sessions) ? snapshot.available_sessions : [];
    state.rooms = new Map((snapshot.rooms || []).map(function (room) { return [room.id, room]; }));
    var keepers = new Map((snapshot.keepers || []).map(function (keeper) { return [keeper.alias, keeper]; }));
    Array.from(state.keeper_messages.keys()).concat(Array.from(state.keeper_arrivals.keys())).forEach(function (alias) {
      if (!sameInbox(state.keepers.get(alias), keepers.get(alias))) dropKeeperConversation(state, alias);
    });
    state.keepers = keepers;
    state.keeper_menu = Array.isArray(snapshot.keeper_menu) ? snapshot.keeper_menu : [];
    state.starting_keepers = Array.isArray(snapshot.starting_keepers) ? snapshot.starting_keepers : [];
    state.workers = new Map((snapshot.workers || []).map(function (worker) { return [worker.id, worker]; }));
    state.sets = snapshot.sets || [];
    state.shared_goals = snapshot.shared_goals || [];
    state.workers_problem = snapshot.workers_problem || null;
    state.world = snapshot.world && typeof snapshot.world === "object" ? snapshot.world : null;
    state.settings_batches = Array.isArray(snapshot.settings_batches) ? snapshot.settings_batches : [];
    if (Array.isArray(state.traffic) && state.traffic.length) {
      state.traffic = state.traffic.filter(function (item) {
        return item && (!item.room_id || state.rooms.has(item.room_id));
      });
    }
    if (Array.isArray(state.traffic_motion_queue) && state.traffic_motion_queue.length) {
      state.traffic_motion_queue = state.traffic_motion_queue.filter(function (item) {
        return item && (!item.room_id || state.rooms.has(item.room_id));
      });
    }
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
      case "archived_rooms":
        state.archived_rooms = Array.isArray(payload) ? payload : [];
        break;
      case "available_sessions":
        state.available_sessions = Array.isArray(payload) ? payload : [];
        break;
      case "keeper":
        if (payload && payload.alias) {
          // A keeper that is new under its alias, or a different inbox, starts with no conversation.
          if (!sameInbox(state.keepers.get(payload.alias), payload)) dropKeeperConversation(state, payload.alias);
          state.keepers.set(payload.alias, payload);
        }
        break;
      case "keeper_roster":
        if (payload) {
          state.keeper_menu = Array.isArray(payload.keeper_menu) ? payload.keeper_menu : [];
          state.starting_keepers = Array.isArray(payload.starting_keepers) ? payload.starting_keepers : [];
        }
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
      case "portal":
        state.portal = payload || null;
        break;
      case "world":
        state.world = payload && typeof payload === "object" ? payload : null;
        break;
      case "settings_batches":
        state.settings_batches = Array.isArray(payload) ? payload : [];
        break;
      case "message":
        if (payload && payload.room_id && payload.message) {
          state.messages.set(payload.room_id, mergeMessages(state.messages.get(payload.room_id), [payload.message]));
        }
        break;
      case "keeper_message":
        if (payload && payload.alias && payload.message) {
          // A marked message belongs to the registered keeper with that same mark, and to
          // nobody else; an unmarked one is taken only when the keeper is unmarked too.
          if (inboxOf(payload.message) !== inboxOf(state.keepers.get(payload.alias))) break;
          state.keeper_messages.set(payload.alias, mergeMessages(state.keeper_messages.get(payload.alias), [payload.message]));
          if (state.keeper_arrivals.has(payload.alias)) state.keeper_arrivals.get(payload.alias).push(payload.message);
        }
        break;
      case "traffic":
        if (payload && payload.item && typeof payload.item.id === "string" && payload.item.id) {
          var item = payload.item;
          var firstSeen = !state.traffic_seen.has(item.id);
          state.traffic_seen.add(item.id);
          state.traffic = mergeTraffic(state.traffic, [item]);
          if (state.traffic_fetch_trackers) {
            state.traffic_fetch_trackers.forEach(function (tracker) {
              tracker.removedIds.delete(item.id);
              tracker.arrivals.set(item.id, pickMoreProgressedTraffic(tracker.arrivals.get(item.id), item));
            });
          }
          var allowMotion = payload.replay !== true && payload.animate !== false;
          if (firstSeen && allowMotion && item.routable === true) {
            state.traffic_motion_queue.push(item);
            if (state.traffic_motion_queue.length > 32) state.traffic_motion_queue.shift();
          }
        }
        break;
      case "traffic_removed":
        if (payload && typeof payload.id === "string" && payload.id) {
          state.traffic = (state.traffic || []).filter(function (entry) { return entry && entry.id !== payload.id; });
          state.traffic_motion_queue = (state.traffic_motion_queue || []).filter(function (entry) { return entry && entry.id !== payload.id; });
          if (state.traffic_fetch_trackers) {
            state.traffic_fetch_trackers.forEach(function (tracker) {
              tracker.removedIds.add(payload.id);
              tracker.arrivals.delete(payload.id);
            });
          }
        }
        break;
      case "removed":
        if (payload && payload.kind === "room") {
          state.rooms.delete(payload.id);
          state.traffic = (state.traffic || []).filter(function (entry) { return entry && entry.room_id !== payload.id; });
          state.traffic_motion_queue = (state.traffic_motion_queue || []).filter(function (entry) { return entry && entry.room_id !== payload.id; });
          if (state.traffic_fetch_trackers) {
            state.traffic_fetch_trackers.forEach(function (tracker) {
              tracker.removedRooms.add(payload.id);
              Array.from(tracker.arrivals.entries()).forEach(function (pair) {
                if (pair[1] && pair[1].room_id === payload.id) tracker.arrivals.delete(pair[0]);
              });
            });
          }
        }
        if (payload && payload.kind === "keeper") {
          state.keepers.delete(payload.id);
          dropKeeperConversation(state, payload.id);
        }
        if (payload && payload.kind === "worker") state.workers.delete(payload.id);
        if (payload && payload.kind === "set") state.sets = without(state.sets, "name", payload.id);
        if (payload && payload.kind === "shared_goal") state.shared_goals = without(state.shared_goals, "id", payload.id);
        break;
      default:
        break;
    }
    return "applied";
  }

  // ── Actions ───────────────────────────────────────────────────────────
  // One page has one connection. It supplies the token and the list of
  // actions the portal offers this theme; until then nothing can be sent.
  var session = {
    token: null,
    theme: null,
    themes: [],
    offered: [],
    issued: new Map(),
    inFlight: 0,
    switching: false,
    switchWaiters: [],
    // The portal build this page's code came from. A portal restarted on another build serves newer code.
    build: null,
    checkThemeChanged: null,
    stopConnection: null
  };

  function finishSwitchWaiters() {
    var waiters = session.switchWaiters.splice(0);
    for (var index = 0; index < waiters.length; index++) waiters[index]();
  }

  function waitSwitchSettled() {
    if (!session.switching) return Promise.resolve();
    return new Promise(function (resolve) { session.switchWaiters.push(resolve); });
  }

  function readThemes(meta) {
    var raw = meta && Array.isArray(meta.themes) ? meta.themes : [];
    var list = [];
    for (var index = 0; index < raw.length; index++) {
      var item = raw[index];
      if (item && typeof item.name === "string" && item.name && typeof item.title === "string" && item.title) {
        list.push({ name: item.name, title: item.title });
      }
    }
    return list;
  }

  function themes() {
    return session.themes.slice();
  }

  function activeTheme() {
    return session.theme;
  }

  /** The id of the build a portal reports, or null from a portal that reports none. */
  function buildOf(meta) {
    return meta && meta.build && typeof meta.build.id === "string" && meta.build.id ? meta.build.id : null;
  }

  function reloadForThemeChange() {
    if (typeof session.stopConnection === "function") {
      try { session.stopConnection(); } catch (error) { /* ignore */ }
    }
    if (root.location && typeof root.location.replace === "function") {
      root.location.replace("/");
    }
  }

  function pruneIssued() {
    var now = root.Date.now();
    session.issued.forEach(function (entry, id) {
      if (!entry.durable && now - entry.first > RETRY_WINDOW_MS) session.issued.delete(id);
    });
  }

  function actionFingerprint(name, args, confirmed) {
    return name + "\n" + (confirmed ? "1" : "0") + "\n" + JSON.stringify(args || {});
  }

  function reserveAction(name, args, options) {
    var confirmed = Boolean(options && options.confirmed === true);
    var offered = offeredAction(name);
    if (!session.token || session.switching || !offered) return null;
    if (offered.confirm && !confirmed) return null;
    pruneIssued();
    var requestId = newRequestId();
    session.issued.set(requestId, {
      fingerprint: actionFingerprint(name, args, confirmed),
      first: root.Date.now(),
      durable: Boolean(options && options.durable)
    });
    return requestId;
  }

  function dismissRetry(requestId) {
    if (typeof requestId === "string" && requestId) session.issued.delete(requestId);
  }

  function busyReason() {
    pruneIssued();
    if (session.switching) return "Switching theme…";
    if (session.inFlight > 0) return "Wait for the current action to finish before switching themes.";
    if (session.issued.size > 0) return "Resolve or dismiss the unconfirmed action before switching themes.";
    return "";
  }

  function boundedId(value, max) {
    return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
  }

  function sanitizeHandoff(raw) {
    if (!raw || typeof raw !== "object") return null;
    var roomId = boundedId(raw.roomId, 256);
    var memberId = boundedId(raw.memberId, 256);
    var keeperAlias = boundedId(raw.keeperAlias, 128);
    var keeperInbox = boundedId(raw.keeperInbox, 128);
    var standing = raw.standing === true;
    var draft = typeof raw.draft === "string" && raw.draft.length > 0
      ? raw.draft.slice(0, MAX_HANDOFF_DRAFT) : null;
    if (!roomId && !memberId && !keeperAlias && !standing && !draft) return null;
    return {
      roomId: roomId,
      memberId: memberId,
      keeperAlias: keeperAlias,
      keeperInbox: keeperInbox,
      standing: standing,
      draft: draft
    };
  }

  // A small display choice a theme keeps, such as a panel width. Themes hold no storage of their
  // own: this is the one place, and it takes short plain values only. It lives where the portal's
  // token does, so it lasts for this tab across reloads, theme switches and portal restarts.
  var PREF_PREFIX = "rooms.portal.pref.";
  var PREF_NAME_RE = /^[a-z][a-z0-9.-]{0,40}$/;
  var STATE_PREFIX = "rooms.portal.state.";
  var STATE_KEY_RE = /^[a-zA-Z0-9:._|@-]{1,160}$/;
  var MAX_STATE_BYTES = 131072;

  function preference(name) {
    if (!PREF_NAME_RE.test(text(name))) return "";
    try {
      var stored = root.sessionStorage && root.sessionStorage.getItem(PREF_PREFIX + name);
      return typeof stored === "string" && stored.length <= 64 ? stored : "";
    } catch (error) { return ""; }
  }

  function setPreference(name, value) {
    if (!PREF_NAME_RE.test(text(name)) || typeof value !== "string" || value.length > 64) return false;
    try {
      if (!root.sessionStorage) return false;
      root.sessionStorage.setItem(PREF_PREFIX + name, value);
      return true;
    } catch (error) { return false; }
  }

  function saveState(key, value) {
    if (!STATE_KEY_RE.test(text(key))) return false;
    try {
      var storage = root.sessionStorage;
      if (!storage || typeof storage.setItem !== "function") return false;
      if (value === null || value === undefined || value === "") {
        if (typeof storage.removeItem === "function") storage.removeItem(STATE_PREFIX + key);
        return true;
      }
      var encoded = JSON.stringify(value);
      if (typeof encoded !== "string" || encoded.length > MAX_STATE_BYTES) return false;
      storage.setItem(STATE_PREFIX + key, encoded);
      return true;
    } catch (error) { return false; }
  }

  function loadState(key) {
    if (!STATE_KEY_RE.test(text(key))) return null;
    try {
      var storage = root.sessionStorage;
      if (!storage || typeof storage.getItem !== "function") return null;
      var raw = storage.getItem(STATE_PREFIX + key);
      if (typeof raw !== "string" || !raw) return null;
      return JSON.parse(raw);
    } catch (error) { return null; }
  }

  function clearState(key) {
    if (!STATE_KEY_RE.test(text(key))) return false;
    try {
      var storage = root.sessionStorage;
      if (!storage || typeof storage.removeItem !== "function") return false;
      storage.removeItem(STATE_PREFIX + key);
      return true;
    } catch (error) { return false; }
  }

  function listState(prefix) {
    var out = {};
    var fullPrefix = STATE_PREFIX + text(prefix);
    try {
      var storage = root.sessionStorage;
      if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") return out;
      for (var index = 0; index < storage.length; index++) {
        var fullKey = storage.key(index);
        if (typeof fullKey !== "string" || fullKey.indexOf(fullPrefix) !== 0) continue;
        var raw = storage.getItem(fullKey);
        if (typeof raw !== "string" || !raw) continue;
        try {
          out[fullKey.slice(fullPrefix.length)] = JSON.parse(raw);
        } catch (_ignored) { /* skip malformed entries */ }
      }
    } catch (error) { /* ignore */ }
    return out;
  }

  /**
   * Formats a server-reported worker.recovery record into truthful operator copy.
   * Never invents time estimates from `ahead`, and prioritizes server-stopped when down.
   */
  function formatRecoverySummary(recovery, daemonRunning) {
    if (!recovery || typeof recovery !== "object") return "";
    var phase = text(recovery.phase);
    var cause = text(recovery.cause);
    var action = text(recovery.action);
    var ahead = typeof recovery.ahead === "number" && recovery.ahead > 0 ? recovery.ahead : 0;
    var conv = text(recovery.conversation);
    var convNote = conv === "same" ? "same chat" : conv === "new" ? "new chat" : "";
    if (phase === "blocked") {
      return "Blocked" + (cause ? ": " + cause : "") + (action ? " — " + action : "");
    }
    if (daemonRunning === false) {
      return "Server stopped — waiting to start" + (convNote ? " (" + convNote + ")" : "");
    }
    if (phase === "rejoining") {
      return recovery.overdue === true
        ? "Rejoining stalled — needs attention"
        : "Rejoining room";
    }
    if (phase === "starting") {
      return "Starting" + (conv === "same" ? " (resuming chat)" : convNote ? " (" + convNote + ")" : "");
    }
    if (phase === "retrying") {
      return "Retrying start" + (cause ? " (" + cause + ")" : "") + (ahead ? " · " + ahead + " ahead" : "");
    }
    if (phase === "queued") {
      return "Waiting to start" +
        (ahead ? " (" + ahead + " ahead)" : "") +
        (cause === "host_rebooted" ? " after reboot" : "") +
        (convNote ? " · " + convNote : "");
    }
    return "";
  }

  /**
   * Formats a room-level recovery summary across recovering seats.
   * Shows queue counts and phases honestly without inventing time estimates.
   */
  function formatRoomRecoverySummary(summary, daemonRunning) {
    if (!summary || typeof summary !== "object") return "";
    var total = typeof summary.total === "number" && summary.total > 0 ? summary.total : 0;
    if (total === 0) return "";
    var seatWord = total === 1 ? "seat" : "seats";
    if (daemonRunning === false) {
      return "Server stopped — " + total + " " + seatWord + " waiting to start";
    }
    var parts = [];
    if (summary.queued > 0) parts.push(summary.queued + " queued");
    if (summary.starting > 0) parts.push(summary.starting + " starting");
    if (summary.retrying > 0) parts.push(summary.retrying + " retrying");
    if (summary.rejoining > 0) parts.push(summary.rejoining + " rejoining");
    if (summary.overdue > 0) parts.push(summary.overdue + " stalled (needs attention)");
    return "Recovering " + total + " " + seatWord + (parts.length ? " · " + parts.join(" · ") : "");
  }

  function takeHandoff() {
    var storage = root.sessionStorage;
    if (!storage || typeof storage.getItem !== "function") return null;
    var raw = null;
    try {
      raw = storage.getItem(VIEW_KEY);
      if (typeof storage.removeItem === "function") storage.removeItem(VIEW_KEY);
    } catch (error) {
      return null;
    }
    if (!raw) return null;
    try {
      return sanitizeHandoff(JSON.parse(raw));
    } catch (error) {
      return null;
    }
  }

  function storeHandoff(handoff) {
    var clean = sanitizeHandoff(handoff);
    if (clean && root.sessionStorage && typeof root.sessionStorage.setItem === "function") {
      try { root.sessionStorage.setItem(VIEW_KEY, JSON.stringify(clean)); } catch (error) { /* ignore */ }
    }
  }

  async function switchTheme(name, handoff) {
    if (!session.token) return { ok: false, code: "no_token", message: "The portal is not connected in this tab." };
    if (typeof name !== "string" || !session.themes.some(function (entry) { return entry.name === name; })) {
      return { ok: false, code: "unknown_theme", message: "That theme is not available." };
    }
    if (name === session.theme) return { ok: true, changed: false, theme: { name: name } };
    var busy = busyReason();
    if (busy) return { ok: false, code: "busy", message: busy };
    session.switching = true;
    try {
      var response = await root.fetch("/api/v1/theme", {
        method: "POST",
        headers: { "X-Portal-Token": session.token, "Content-Type": "application/json" },
        body: JSON.stringify({ theme: name })
      });
      var answer = null;
      try { answer = await response.json(); } catch (error) { answer = null; }
      if (!answer || typeof answer !== "object" || answer.ok !== true) {
        if (typeof session.checkThemeChanged === "function") await session.checkThemeChanged(handoff, true);
        return {
          ok: false,
          code: (answer && typeof answer.code === "string" && answer.code) || "switch_failed",
          message: (answer && typeof answer.message === "string" && answer.message) || "Could not switch theme."
        };
      }
      storeHandoff(handoff);
      reloadForThemeChange();
      return answer;
    } catch (error) {
      if (typeof session.checkThemeChanged === "function") await session.checkThemeChanged(handoff, true);
      return { ok: false, code: "unreachable", message: "The portal did not answer." };
    } finally {
      session.switching = false;
      finishSwitchWaiters();
    }
  }

  /**
   * How long after its first attempt a request may be sent again under the
   * same id. The portal remembers a request for a minute after it finishes,
   * so inside this window a repeat cannot be carried out twice.
   */
  var RETRY_WINDOW_MS = 45000;

  /**
   * The actions this theme may call now: those the portal's catalogue lists
   * that the theme's manifest also declares. Each is { name, confirm }. It
   * is empty until the connection has read the portal's description, and a
   * theme keeps a control disabled for any action that is not in it.
   */
  function actions() {
    return session.offered.slice();
  }

  function offeredAction(name) {
    for (var index = 0; index < session.offered.length; index++) {
      if (session.offered[index].name === name) return session.offered[index];
    }
    return null;
  }

  /** Works out the offered actions from the portal's description of itself. */
  function readOffer(meta) {
    var catalogue = meta && meta.catalogue && Array.isArray(meta.catalogue.actions) ? meta.catalogue.actions : [];
    var theme = meta && meta.theme ? meta.theme : {};
    var declared = {};
    var lists = [theme.uses && theme.uses.actions, theme.optional && theme.optional.actions];
    for (var list = 0; list < lists.length; list++) {
      var names = Array.isArray(lists[list]) ? lists[list] : [];
      for (var index = 0; index < names.length; index++) declared[names[index]] = true;
    }
    var offered = [];
    for (var entry = 0; entry < catalogue.length; entry++) {
      var item = catalogue[entry];
      if (item && typeof item.name === "string" && declared[item.name] === true) {
        offered.push({ name: item.name, confirm: item.confirm === true });
      }
    }
    return offered;
  }

  /** A fresh id for one thing the operator meant to do. A retry of the same intent reuses it. */
  function newRequestId() {
    var bytes = new Uint8Array(16);
    root.crypto.getRandomValues(bytes);
    var out = "";
    for (var index = 0; index < bytes.length; index++) out += (bytes[index] + 256).toString(16).slice(1);
    return out;
  }

  /**
   * Calls one action.
   *
   *   RoomsPortal.act("room.message", { room_id: id, body: text })
   *   RoomsPortal.act("worker.restart", { worker_id: id }, { confirmed: true })
   *
   * Resolves to the portal's answer: { ok: true, result } or
   * { ok: false, code, message }, with request_id added. It never throws for
   * a refusal. An action marked confirm is refused here unless
   * options.confirmed is true; the theme asks the operator first.
   *
   * When it is not known whether the request was carried out (the portal
   * could not be reached, or its answer could not be read), the answer is
   * { ok: false, code: "unreachable" | "uncertain", retry: true }. The theme
   * may then pass that request_id back as options.requestId to try the same
   * intent again. A repeat is sent only for an id this connection issued,
   * with the same action and arguments, within RETRY_WINDOW_MS of the first
   * attempt. Anything else is refused with code "retry_expired" and nothing
   * is sent, because the portal may no longer remember the first attempt:
   * the operator should look at the stream before sending it again.
   *
   * Nothing is echoed locally: a sent message shows when it arrives on the stream.
   */
  async function act(name, args, options) {
    var retrying = Boolean(options && typeof options.requestId === "string" && options.requestId);
    var requestId = retrying ? options.requestId : newRequestId();
    var confirmed = Boolean(options && options.confirmed === true);
    function refused(code, message, retry) {
      var answer = { ok: false, code: code, message: message, request_id: requestId };
      if (retry) answer.retry = true;
      return answer;
    }
    var signal = options && options.signal ? options.signal : null;
    if (signal && signal.aborted) return refused("aborted", "Request cancelled.");
    var offered = offeredAction(name);
    if (!session.token) return refused("no_token", "The portal is not connected in this tab.");
    if (session.switching) return refused("switching", "Theme switch in progress.");
    if (!offered) return refused("not_offered", "The portal does not offer this action to this theme.");
    if (offered.confirm && !confirmed) return refused("confirmation_required", "Confirm this action before running it.");

    pruneIssued();
    var now = root.Date.now();
    var fingerprint = actionFingerprint(name, args, confirmed);
    if (retrying) {
      var issued = session.issued.get(requestId);
      if (!issued || issued.fingerprint !== fingerprint) {
        return refused("retry_expired", "This request can no longer be repeated safely. Check whether it went through before sending it again.");
      }
    } else {
      session.issued.set(requestId, { fingerprint: fingerprint, first: now, durable: Boolean(options && options.durable) });
    }
    if (options && typeof options.onRequestId === "function") {
      try { options.onRequestId(requestId); } catch (_ignored) {}
    }

    var body = { request_id: requestId, args: args || {} };
    if (confirmed) body.confirmed = true;
    var headers = { "X-Portal-Token": session.token, "Content-Type": "application/json" };
    if (session.theme) headers["X-Portal-Theme"] = session.theme;
    var response;
    var fetchOpts = {
      method: "POST",
      headers: headers,
      body: JSON.stringify(body)
    };
    if (options && options.signal) fetchOpts.signal = options.signal;
    session.inFlight += 1;
    try {
      response = await root.fetch("/api/v1/actions/" + encodeURIComponent(name), fetchOpts);
    } catch (error) {
      if (options && options.signal && options.signal.aborted && options.dismissOnAbort) {
        session.issued.delete(requestId);
      } else if ((options && options.signal && options.signal.aborted) || (error && error.name === "AbortError")) {
        return refused("aborted", "Request cancelled.");
      }
      return refused("unreachable", "The portal did not answer. " + text(error && error.message), true);
    } finally {
      session.inFlight = Math.max(0, session.inFlight - 1);
    }
    var answer = null;
    try { answer = await response.json(); } catch (error) { answer = null; }
    if (!answer || typeof answer !== "object" || typeof answer.ok !== "boolean") {
      // An answer that cannot be read proves nothing either way.
      return refused("uncertain", "The portal's answer (HTTP " + response.status + ") could not be read, so it is not known whether this went through.", true);
    }
    // A definite answer ends the intent: its id is not repeated.
    session.issued.delete(requestId);
    answer.request_id = requestId;
    if (!confirmed && answer.code === "headless_access_confirmation_required" &&
        (name === "room.start" || name === "room.invite") && typeof root.confirm === "function") {
      if (root.confirm(answer.message)) return act(name, args, { confirmed: true });
      return refused("cancelled", "Cancelled. Choose Restricted to keep permission checks.");
    }
    if (answer.code === "theme_changed") {
      reloadForThemeChange();
    }
    return answer;
  }

  /**
   * Connects a theme to the portal.
   *
   *   var portal = RoomsPortal.connect({
   *     onChange: function (state) { ... },   // after the snapshot and after every event
   *     onStatus: function (status) { ... },  // { phase, detail }
   *     handoff: function () { ... }          // optional: the view to restore if the page must load again
   *   });
   *
   * state.portal describes the portal itself: { build, disk_build, menu }.
   * disk_build is set when a different build has replaced the running one on
   * disk, and menu holds what can be done about it. When the portal comes back
   * on another build, the page loads again by itself; handoff() says what to
   * reopen, in the shape switchTheme takes.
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
    var servedTheme = (handlers && typeof handlers.theme === "string" && handlers.theme) ||
      (root.document && root.document.documentElement && typeof root.document.documentElement.getAttribute === "function" &&
        root.document.documentElement.getAttribute("data-portal-theme")) ||
      null;
    session.token = token;
    session.theme = servedTheme;
    session.themes = [];
    session.offered = [];
    session.inFlight = 0;
    session.switching = false;
    session.switchWaiters = [];
    session.checkThemeChanged = null;
    session.stopConnection = function () { stopped = true; };
    // Ids issued by an earlier connection are never repeated by this one.
    session.issued.clear();

    function status(phase, detail) { onStatus({ phase: phase, detail: detail || "" }); }

    function apiHeaders(includeTheme) {
      var headers = { "X-Portal-Token": token };
      if (includeTheme && session.theme) headers["X-Portal-Theme"] = session.theme;
      return headers;
    }

    function responseTheme(response) {
      if (!response || !response.headers || typeof response.headers.get !== "function") return null;
      var value = response.headers.get("x-portal-theme");
      return typeof value === "string" && value ? value : null;
    }

    function themeMismatchError() {
      var err = new Error("theme_changed");
      err.code = "theme_changed";
      return err;
    }

    async function get(path, options) {
      var skipTheme = Boolean(options && options.skipTheme);
      var response = await root.fetch(path, { headers: apiHeaders(!skipTheme) });
      if (response.status === 409) {
        var refusedBody = null;
        try { refusedBody = await response.json(); } catch (error) { refusedBody = null; }
        if (refusedBody && refusedBody.code === "theme_changed") {
          if (!session.switching) reloadForThemeChange();
          throw themeMismatchError();
        }
        throw new Error("HTTP 409");
      }
      if (!skipTheme && session.theme) {
        var headerTheme = responseTheme(response);
        if (headerTheme && headerTheme !== session.theme) {
          if (!session.switching) reloadForThemeChange();
          throw themeMismatchError();
        }
      }
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    }

    async function loadSnapshot() {
      var launch = state.launch;
      applySnapshot(state, await get("/api/v1/snapshot"));
      // Another launch of the portal remembers none of this one's requests.
      if (launch && state.launch !== launch) session.issued.clear();
      onChange(state);
    }

    // Threads the theme opened. Kept apart from the messages held, so a
    // conversation can be dropped and still be read again for the new holder.
    var openKeepers = new Set();

    /** Reads again each open thread whose conversation was just dropped, if a keeper holds the alias. */
    function refetchDropped() {
      var dropped = Array.from(state.keeper_dropped);
      state.keeper_dropped.clear();
      dropped.forEach(function (alias) {
        if (openKeepers.has(alias) && state.keepers.has(alias)) {
          var key = historyKey("keepers", alias);
          loadKeeperMessages(alias).catch(function () {
            if (paging && openKeepers.has(alias) && historyKey("keepers", alias) === key) {
              historyErrors.add(key);
              onChange(state);
            }
          });
        }
      });
    }

    // History is opt-in. Retain the legacy load and merge behaviour for other themes.
    var paging = Boolean(handlers && handlers.pagedHistory);
    var trafficEnabled = Boolean(handlers && handlers.traffic);
    var historyEnds = new Map();
    var historyErrors = new Set();
    var recovery = new Map();
    function historyKey(kind, id) {
      return JSON.stringify([kind, id, kind === "keepers" ? inboxOf(state.keepers.get(id)) : null]);
    }

    async function olderPage(kind, id, before) {
      var path = "/api/v1/" + kind + "/" + encodeURIComponent(id) + "/messages?limit=200&before=" + before;
      var page = await get(path);
      if (kind === "keepers" && (!page.inbox || page.inbox !== inboxOf(state.keepers.get(id)) || page.alias !== id)) {
        throw new Error("Keeper changed. Reopen the conversation.");
      }
      if (kind === "rooms" && page.room_id !== id) throw new Error("Room changed.");
      if (!Array.isArray(page.messages) || page.messages.some(function (m) {
        return !Number.isSafeInteger(m.seq) || m.seq >= before ||
          (kind === "keepers" ? m.inbox !== page.inbox : m.room_id !== id);
      }) || (page.has_more && !page.messages.length)) throw new Error("Invalid history page.");
      return page;
    }

    async function loadOlder(kind, id) {
      if (kind !== "rooms" && kind !== "keepers") throw new Error("Unknown conversation");
      var key = historyKey(kind, id);
      var threads = kind === "rooms" ? state.messages : state.keeper_messages;
      var before = threads.get(id)?.[0]?.seq;
      if (!before || historyEnds.get(key) === before) return;
      var page = await olderPage(kind, id, before);
      if (stopped || key !== historyKey(kind, id) || !threads.has(id) ||
          (kind === "keepers" ? !openKeepers.has(id) : !state.rooms.has(id))) return;
      var rows = mergeMessages(page.messages, threads.get(id));
      if (!page.has_more) historyEnds.set(key, rows[0]?.seq);
      threads.set(id, rows);
      onChange(state);
    }

    // On a reset, follow decreasing cursors back to the previous high-water
    // mark. Room event sequences include non-message events and can be sparse.
    async function catchUp(kind, id, page, previous) {
      var key = historyKey(kind, id);
      var high = recovery.get(key) || previous?.[previous.length - 1]?.seq;
      var chunks = [page.messages || []];
      while (!stopped && high && page.has_more && page.messages[0]?.seq > high) {
        page = await olderPage(kind, id, page.messages[0].seq);
        if (key !== historyKey(kind, id) || (kind === "keepers" && !openKeepers.has(id))) return [];
        chunks.push(page.messages);
      }
      if (!page.has_more && page.messages?.length) historyEnds.set(key, page.messages[0].seq);
      recovery.delete(key);
      historyErrors.delete(key);
      return chunks.reverse().flat();
    }

    /** The exact text of one message. Lists and the stream carry only the start of a long one. */
    async function fullMessage(kind, id, seq) {
      var data = await get("/api/v1/" + kind + "/" + encodeURIComponent(id) + "/messages/" + seq);
      return data.message.body;
    }

    async function loadMessages(roomId, limit) {
      var data = await get("/api/v1/rooms/" + encodeURIComponent(roomId) + "/messages?limit=" + (limit || 50));
      var rows = paging ? await catchUp("rooms", roomId, data, state.messages.get(roomId)) : data.messages || [];
      if (paging && !state.rooms.has(roomId)) return [];
      state.messages.set(roomId, mergeMessages(state.messages.get(roomId), rows));
      onChange(state);
      return state.messages.get(roomId);
    }

    async function loadFolders(query) {
      var params = new URLSearchParams();
      if (typeof query === "string" && query.length) params.set("q", query);
      var suffix = params.toString();
      return get("/api/v1/folders" + (suffix ? "?" + suffix : ""));
    }

    var trafficEpoch = 0;

    async function loadTraffic(options) {
      var opts = options || {};
      var params = new URLSearchParams();
      if (opts.limit) params.set("limit", String(opts.limit));
      if (opts.before) params.set("before", String(opts.before));
      if (opts.room_id) params.set("room_id", String(opts.room_id));
      if (opts.keeper_inbox) params.set("keeper_inbox", String(opts.keeper_inbox));
      var suffix = params.toString();
      var filtered = Boolean(opts.room_id || opts.keeper_inbox);
      var tracker = null;
      if (!filtered) {
        if (!opts.append) {
          trafficEpoch += 1;
          state.traffic_fetch_trackers.clear();
        }
        tracker = {
          epoch: trafficEpoch,
          launch: state.launch,
          arrivals: new Map(),
          removedIds: new Set(),
          removedRooms: new Set()
        };
        state.traffic_fetch_trackers.add(tracker);
      }
      var data;
      try {
        data = await get("/api/v1/traffic" + (suffix ? "?" + suffix : ""));
      } catch (error) {
        if (tracker) state.traffic_fetch_trackers.delete(tracker);
        if (!filtered && tracker && !stopped && tracker.epoch === trafficEpoch && state.launch === tracker.launch) {
          state.traffic_error = (error && error.message) || "Could not load message history.";
          onChange(state);
        }
        throw error;
      }
      if (tracker) state.traffic_fetch_trackers.delete(tracker);
      var items = Array.isArray(data && data.items) ? data.items : [];
      if (!filtered && tracker) {
        if (stopped || tracker.epoch !== trafficEpoch || state.launch !== tracker.launch) {
          return { items: [], has_more: Boolean(state.traffic_has_more), next_before: state.traffic_next_before };
        }
        var kept = items.filter(function (entry) {
          if (!entry || typeof entry.id !== "string") return false;
          if (tracker.removedIds.has(entry.id)) return false;
          if (entry.room_id && tracker.removedRooms.has(entry.room_id)) return false;
          if (entry.room_id && state.rooms.size > 0 && !state.rooms.has(entry.room_id)) return false;
          return true;
        });
        for (var index = 0; index < kept.length; index++) {
          state.traffic_seen.add(kept[index].id);
        }
        var arrivalsList = Array.from(tracker.arrivals.values());
        if (opts.append) {
          state.traffic = mergeTraffic(state.traffic, mergeTraffic(kept, arrivalsList));
        } else {
          state.traffic = mergeTraffic(kept, arrivalsList);
        }
        state.traffic_loaded = true;
        state.traffic_has_more = Boolean(data && data.has_more);
        state.traffic_next_before = (data && typeof data.next_before === "string") ? data.next_before : null;
        state.traffic_error = null;
        onChange(state);
      }
      return {
        items: items,
        has_more: Boolean(data && data.has_more),
        next_before: (data && typeof data.next_before === "string") ? data.next_before : null
      };
    }

    var keeperLoads = new Map();

    /**
     * Opens a keeper's private conversation with the operator and reads it,
     * oldest first. Needs the keeper_messages section. The thread stays open
     * until closeKeeperMessages: it follows the stream, and is read again
     * after a reset or when another inbox takes the alias.
     *
     * What the portal returns replaces what was held, so a conversation that
     * no longer exists goes away; only messages that arrived on the stream
     * while the read was under way are kept beside it. A read that the
     * keeper's removal or replacement overtook is discarded. So is a history
     * for another inbox than the one the alias names here: the read ran ahead
     * of the stream, and the thread is read again when the stream catches up.
     */
    function loadKeeperMessages(alias, limit) {
      openKeepers.add(alias);
      var running = keeperLoads.get(alias);
      if (running && state.keeper_arrivals.get(alias) === running.arrivals) return running.promise;
      var arrivals = [];
      state.keeper_arrivals.set(alias, arrivals);
      var entry = { arrivals: arrivals, promise: null };
      var previous = state.keeper_messages.get(alias);
      entry.promise = get("/api/v1/keepers/" + encodeURIComponent(alias) + "/messages?limit=" + (limit || 50))
        .then(async function (data) {
          if (state.keeper_arrivals.get(alias) !== arrivals || !openKeepers.has(alias)) return state.keeper_messages.get(alias) || [];
          var current = inboxOf(state.keepers.get(alias));
          var answered = inboxOf(data);
          // A marked history is shown only under a registered keeper with that
          // same mark. A history marked null says no keeper holds the alias.
          // Only a portal that marks nothing at all is taken as it comes.
          var unmarked = data.inbox === undefined && !current;
          if (!unmarked && (!answered || answered !== current)) {
            state.keeper_messages.delete(alias);
            onChange(state);
            return [];
          }
          var mine = function (message) { return message && inboxOf(message) === answered; };
          var history = Array.isArray(data.messages) ? data.messages : [];
          if (paging && answered) {
            history = await catchUp("keepers", alias, data, previous);
            if (state.keeper_arrivals.get(alias) !== arrivals || !openKeepers.has(alias) ||
                inboxOf(state.keepers.get(alias)) !== answered) return [];
            if (history.length) history = mergeMessages(state.keeper_messages.get(alias), history);
          }
          state.keeper_messages.set(alias, mergeMessages(history.filter(mine), arrivals.filter(mine)));
          onChange(state);
          return state.keeper_messages.get(alias);
        })
        .finally(function () {
          if (state.keeper_arrivals.get(alias) === arrivals) state.keeper_arrivals.delete(alias);
          if (keeperLoads.get(alias) === entry) keeperLoads.delete(alias);
        });
      keeperLoads.set(alias, entry);
      return entry.promise;
    }

    /** Closes a keeper thread: it is no longer followed or read again, and its messages are let go. */
    function closeKeeperMessages(alias) {
      openKeepers.delete(alias);
      var key = historyKey("keepers", alias);
      historyEnds.delete(key);
      historyErrors.delete(key);
      recovery.delete(key);
      state.keeper_messages.delete(alias);
      state.keeper_arrivals.delete(alias);
    }

    /** What the portal offers this theme. An older portal offers no actions, and that is not an error. */
    async function loadOffer() {
      try {
        var meta = await get("/api/v1/meta", { skipTheme: true });
        var active = meta && meta.theme && typeof meta.theme.name === "string" ? meta.theme.name : null;
        if (servedTheme && active && active !== servedTheme) {
          reloadForThemeChange();
          return false;
        }
        session.offered = readOffer(meta);
        session.themes = readThemes(meta);
        if (session.build === null) session.build = buildOf(meta);
        if (!servedTheme && active) session.theme = active;
      } catch (error) {
        session.offered = [];
        session.themes = [];
      }
      return true;
    }

    async function checkThemeChanged(handoff, allowWhileSwitching) {
      if (!session.theme || (session.switching && !allowWhileSwitching)) return false;
      try {
        var meta = await get("/api/v1/meta", { skipTheme: true });
        var current = meta && meta.theme && typeof meta.theme.name === "string" ? meta.theme.name : null;
        if (current && current !== session.theme) {
          if (handoff) storeHandoff(handoff);
          reloadForThemeChange();
          return true;
        }
        // The portal was restarted on another build: load its page, keeping what the operator had open.
        var build = buildOf(meta);
        if (build && session.build && build !== session.build) {
          var view = handoff || null;
          if (!view && handlers && typeof handlers.handoff === "function") {
            try { view = handlers.handoff(); } catch (error) { view = null; }
          }
          if (view) storeHandoff(view);
          reloadForThemeChange();
          return true;
        }
      } catch (error) {
        // Reconnect loop handles transient failures.
      }
      return false;
    }
    session.checkThemeChanged = checkThemeChanged;

    /** After a reset the stream may have skipped messages, so conversations already opened are read again. */
    async function reload() {
      if (await checkThemeChanged()) return;
      if (paging) {
        state.messages.forEach(function (rows, id) { remember("rooms", id, rows); });
        state.keeper_messages.forEach(function (rows, id) { remember("keepers", id, rows); });
      }
      function remember(kind, id, rows) {
        var key = historyKey(kind, id);
        if (rows.length && !recovery.has(key)) recovery.set(key, rows[rows.length - 1].seq);
      }
      if (trafficEnabled) {
        trafficEpoch += 1;
        state.traffic_fetch_trackers.clear();
      }
      await loadSnapshot();
      if (trafficEnabled) {
        try { await loadTraffic({ limit: 50 }); } catch (error) {
          // loadTraffic already recorded state.traffic_error and notified onChange.
        }
      }
      var opened = Array.from(state.messages.keys());
      for (var index = 0; index < opened.length; index++) {
        if (state.rooms.has(opened[index])) {
          try { await loadMessages(opened[index]); }
          catch (error) {
            if (!paging) throw error;
            historyErrors.add(historyKey("rooms", opened[index]));
            onChange(state);
          }
        }
        else state.messages.delete(opened[index]);
      }
      // Every open thread is read again, whether or not anything was held for it.
      state.keeper_dropped.clear();
      var keepers = Array.from(openKeepers);
      for (var keeper = 0; keeper < keepers.length; keeper++) {
        if (!state.keepers.has(keepers[keeper])) { state.keeper_messages.delete(keepers[keeper]); continue; }
        try { await loadKeeperMessages(keepers[keeper]); } catch (error) {
          if (paging) historyErrors.add(historyKey("keepers", keepers[keeper]));
          else state.keeper_messages.delete(keepers[keeper]);
          onChange(state);
        }
      }
      state.keeper_dropped.clear();
    }

    async function follow() {
      while (!stopped) {
        try {
          var params = new URLSearchParams({ after: String(state.rev) });
          if (state.launch) params.set("launch", state.launch);
          var response = await root.fetch("/api/v1/events?" + params.toString(), { headers: apiHeaders(true) });
          if (response.status === 409) {
            if (!session.switching) reloadForThemeChange();
            return;
          }
          if (session.theme) {
            var streamTheme = responseTheme(response);
            if (streamTheme && streamTheme !== session.theme) {
              if (!session.switching) reloadForThemeChange();
              return;
            }
          }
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
              else if (outcome === "applied") {
                onChange(state);
                refetchDropped();
              }
            }
          }
        } catch (error) {
          if (error && error.code === "theme_changed") return;
          if (!stopped && !session.switching) status("reconnecting", error && error.message);
        }
        // If this tab is mid-switch, wait for switchTheme() to write handoff and reload
        // (or settle on failure) rather than racing it with an early reload.
        if (session.switching) await waitSwitchSettled();
        if (!stopped && await checkThemeChanged()) return;
        if (!stopped) await new Promise(function (resolve) { root.setTimeout(resolve, retryMs); });
      }
    }

    var portal = {
      state: state,
      loadMessages: loadMessages,
      fullMessage: fullMessage,
      loadOlder: loadOlder,
      historyFailed: function (kind, id) { return historyErrors.has(historyKey(kind, id)); },
      hasOlder: function (kind, id) {
        var seq = (kind === "rooms" ? state.messages : state.keeper_messages).get(id)?.[0]?.seq;
        return Boolean(seq && historyEnds.get(historyKey(kind, id)) !== seq);
      },
      loadFolders: loadFolders,
      loadTraffic: loadTraffic,
      traffic: function () { return state.traffic || []; },
      trafficHasMore: function () { return Boolean(state.traffic_has_more); },
      trafficNextBefore: function () { return state.traffic_next_before || null; },
      takeTrafficMotion: function () { return (state.traffic_motion_queue || []).splice(0); },
      messages: function (roomId) { return state.messages.get(roomId) || []; },
      loadKeeperMessages: loadKeeperMessages,
      closeKeeperMessages: closeKeeperMessages,
      keeperMessages: function (alias) { return state.keeper_messages.get(alias) || []; },
      stop: function () { stopped = true; }
    };

    if (!token) {
      status("no_token", "No portal token in this tab. Open the portal from the private launch page.");
      return portal;
    }
    status("connecting");
    loadOffer().then(function (matched) {
      if (!matched || stopped) return;
      return loadSnapshot().then(function () {
        if (trafficEnabled && !stopped) {
          loadTraffic({ limit: 50 }).catch(function () { /* error recorded on state.traffic_error */ });
        }
        return follow();
      });
    }).catch(function (error) {
      if (error && error.code === "theme_changed") return;
      if (!stopped) status("failed", error && error.message);
    });
    return portal;
  }

  function memberInviteMenu(room) {
    return room && Array.isArray(room.menu) ? room.menu.find(function (entry) {
      return entry.action === "room.invite" && Array.isArray(entry.choices);
    }) : null;
  }

  // Both themes render the same room-scoped choices and reuse the same intent
  // after an uncertain answer. Selection never enlarges the action's arguments.
  function memberInvitePicker(room, view, redraw, retainFocus, options) {
    var menu = memberInviteMenu(room);
    if (!menu) return null;
    var doc = root.document;
    var popover = Boolean(options && options.layout === "popover");
    if (view.invited && Array.isArray(room.agents) && room.agents.some(function (agent) {
      return agent.worker_id === view.invited.worker && agent.state !== "lost";
    })) {
      view.note = view.invited.label + " joined";
      view.invited = null;
    }
    // A later snapshot can make retrying unnecessary or impossible. Clear
    // the retry fence without asserting that our request created the seat.
    if (view.retry && !view.pending) {
      var retryChoice = menu.choices.find(function (choice) { return choice.args.harness === view.retry.harness; });
      if (!retryChoice || retryChoice.enabled !== true) {
        view.retry = null;
        view.note = retryChoice && retryChoice.reason === "Seat occupied"
          ? retryChoice.label + " seat is occupied · check the member list"
          : "Invite not confirmed · check the room before trying again";
      }
    }
    var values = menu.choices;
    var commonReason = values.length && values[0].reason && values.every(function (choice) { return choice.reason === values[0].reason; })
      ? values[0].reason : "";
    var offered = root.RoomsPortal.actions().find(function (action) { return action.name === "room.invite"; });
    var accessCopy = function () {
      return view.restricted ? "Tools that need permission are refused." : "Starts a worker that can spend tokens and run tools.";
    };

    // Sends one invite. The request, its retry fence and the permission it carries are the same in every layout.
    async function send(choice, continuing, restricted) {
      var harness = choice.args.harness;
      var carried = restricted === undefined ? Boolean(view.restricted) : Boolean(restricted);
      var args = { room_id: room.id, harness: harness, restricted: carried };
      var requestOptions = continuing ? { requestId: view.retry.id } : {};
      view.pending = true;
      view.note = "Requesting " + choice.label + "…";
      redraw();
      try {
        var answer = await root.RoomsPortal.act("room.invite", args, requestOptions);
        if (answer.code === "theme_changed") return;
        view.invited = answer.ok && answer.result && answer.result.worker_id
          ? { worker: answer.result.worker_id, label: choice.label } : null;
        view.retry = answer.retry && answer.request_id ? { harness: harness, id: answer.request_id, restricted: carried } : null;
        if (answer.ok) view.harness = null;
        view.note = answer.ok ? "Invited " + choice.label + " · waiting to join" :
          view.retry ? "Outcome unknown · retry checks the same request" :
            answer.message || "The invite was refused.";
      } catch (error) {
        view.retry = null;
        view.note = "Invite not confirmed. Check the room before trying again.";
      } finally {
        view.pending = false;
        redraw();
      }
    }

    function dismissButton(picker) {
      if (!view.retry || view.pending) return;
      var dismiss = doc.createElement("button");
      dismiss.type = "button";
      dismiss.className = "pill-btn";
      dismiss.textContent = "Dismiss retry";
      if (retainFocus) retainFocus(dismiss, "dismiss");
      dismiss.addEventListener("click", function () {
        if (!view.retry || view.pending) return;
        dismissRetry(view.retry.id);
        view.retry = null;
        view.note = "Invite not confirmed · check the room before trying again";
        redraw();
      });
      picker.appendChild(dismiss);
    }

    function statusLine(picker) {
      var status = doc.createElement("p");
      status.className = "invite-note";
      status.setAttribute("role", "status");
      status.textContent = view.note || commonReason || (!offered ? "Adding members is not available." : "");
      status.hidden = !status.textContent;
      picker.appendChild(status);
    }

    if (popover) return invitePopover();

    var picker = doc.createElement("div");
    picker.className = "invite-picker";
    var mode = doc.createElement("label");
    mode.className = "invite-mode";
    var toggle = doc.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = Boolean(view.restricted);
    toggle.disabled = Boolean(view.pending || view.retry);
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", "Restricted");
    if (retainFocus) retainFocus(toggle, "mode");
    toggle.addEventListener("change", function () {
      view.restricted = toggle.checked;
      redraw();
    });
    mode.appendChild(toggle);
    var modeText = doc.createElement("span");
    modeText.textContent = "Restricted";
    mode.appendChild(modeText);
    picker.appendChild(mode);
    var access = doc.createElement("p");
    access.className = "invite-note";
    access.textContent = accessCopy();
    picker.appendChild(access);
    var choices = doc.createElement("div");
    choices.className = "invite-choices";
    var caption = doc.createElement("span");
    caption.textContent = "Add:";
    choices.appendChild(caption);
    values.forEach(function (choice) {
      var harness = choice.args.harness;
      var continuing = Boolean(view.retry && view.retry.harness === harness);
      var button = doc.createElement("button");
      button.type = "button";
      button.className = "pill-btn";
      button.disabled = !offered || offered.confirm || choice.enabled !== true ||
        Boolean(view.pending || (view.retry && !continuing));
      button.textContent = continuing ? "Retry " + choice.label : choice.label;
      if (retainFocus) retainFocus(button, "harness:" + harness);
      if (!commonReason && choice.reason) button.textContent += " · " + choice.reason;
      if (choice.effect) button.textContent += " · new session";
      var detail = choice.reason || choice.effect;
      if (detail) button.title = detail;
      button.addEventListener("click", function () {
        if (button.disabled || view.pending || continuing !== Boolean(view.retry && view.retry.harness === harness) ||
            (view.retry && !continuing)) return;
        send(choice, continuing);
      });
      choices.appendChild(button);
    });
    picker.appendChild(choices);
    dismissButton(picker);
    statusLine(picker);
    return picker;

    // The popover layout: choose a harness first, then the permission beside one Start button.
    // Choosing never starts anything; only Start sends the invite.
    function invitePopover() {
      // Every drawing of the popover is a new epoch. A control from an earlier drawing never acts.
      view.epoch = (view.epoch || 0) + 1;
      var epoch = view.epoch;
      var locked = Boolean(view.pending || view.retry);
      if (view.retry) view.harness = view.retry.harness;
      var selected = values.find(function (choice) { return choice.args.harness === view.harness; }) || null;
      if (selected && selected.enabled !== true) selected = null;
      if (!selected) view.harness = null;
      var box = doc.createElement("div");
      box.className = "invite-picker is-popover";
      box.setAttribute("role", "group");
      var head = doc.createElement("div");
      head.className = "invite-pop-head";
      var title = doc.createElement("p");
      title.className = "invite-pop-title";
      title.id = "invite-pop-title-" + room.id;
      title.textContent = "Start a new worker";
      box.setAttribute("aria-labelledby", title.id);
      head.appendChild(title);
      if (options.onClose) {
        var close = doc.createElement("button");
        close.type = "button";
        close.className = "invite-pop-close";
        close.setAttribute("aria-label", "Close Add member");
        close.title = "Close (Esc)";
        close.textContent = "×";
        if (retainFocus) retainFocus(close, "close");
        close.addEventListener("click", function () { options.onClose(); });
        head.appendChild(close);
      }
      box.appendChild(head);

      var rows = doc.createElement("div");
      rows.className = "invite-harnesses";
      rows.setAttribute("role", "radiogroup");
      rows.setAttribute("aria-label", "Harness");
      var rowButtons = [];
      values.forEach(function (choice) {
        var harness = choice.args.harness;
        var row = doc.createElement("button");
        row.type = "button";
        var occupied = choice.enabled !== true;
        var picked = Boolean(selected && selected.args.harness === harness);
        row.className = "invite-harness" + (occupied ? " is-occupied" : "") + (picked ? " is-selected" : "");
        row.setAttribute("role", "radio");
        row.setAttribute("aria-checked", picked ? "true" : "false");
        row.disabled = occupied || (locked && !picked);
        if (options.glyph) {
          var glyph = options.glyph(harness);
          if (glyph) row.appendChild(glyph);
        }
        var name = doc.createElement("span");
        name.className = "invite-harness-name";
        name.textContent = choice.label;
        row.appendChild(name);
        var hint = occupied ? (choice.reason === "Seat occupied" ? "Occupied" : choice.reason || "Unavailable") :
          choice.effect ? "new session" : "";
        if (hint) {
          var hintNode = doc.createElement("span");
          hintNode.className = "invite-harness-hint";
          hintNode.textContent = hint;
          row.appendChild(hintNode);
        }
        var detail = choice.reason || choice.effect;
        if (detail) row.title = detail;
        if (retainFocus) retainFocus(row, "harness:" + harness);
        row.addEventListener("click", function () {
          if (row.disabled || view.pending || view.retry) return;
          view.harness = harness;
          view.note = "";
          redraw();
        });
        row.addEventListener("keydown", function (event) {
          var step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 :
            event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
          if (!step) return;
          var live = rowButtons.filter(function (button) { return !button.disabled; });
          var at = live.indexOf(row);
          if (at < 0 || !live.length) return;
          if (typeof event.preventDefault === "function") event.preventDefault();
          live[(at + step + live.length) % live.length].focus();
        });
        rowButtons.push(row);
        rows.appendChild(row);
      });
      box.appendChild(rows);

      var bar = doc.createElement("div");
      bar.className = "invite-start-row";
      var accessGroup = doc.createElement("div");
      accessGroup.className = "invite-access";
      accessGroup.setAttribute("role", "radiogroup");
      accessGroup.setAttribute("aria-label", "Permissions");
      [["full", "Full access", false], ["restricted", "Restricted", true]].forEach(function (entry) {
        var on = Boolean(view.restricted) === entry[2];
        var button = doc.createElement("button");
        button.type = "button";
        button.className = "invite-access-btn" + (on ? " is-active" : "");
        button.setAttribute("role", "radio");
        button.setAttribute("aria-checked", on ? "true" : "false");
        button.textContent = entry[1];
        button.disabled = locked;
        if (retainFocus) retainFocus(button, "access:" + entry[0]);
        button.addEventListener("click", function () {
          if (button.disabled || Boolean(view.restricted) === entry[2]) return;
          view.restricted = entry[2];
          redraw();
        });
        accessGroup.appendChild(button);
      });
      bar.appendChild(accessGroup);
      var continuing = Boolean(view.retry && selected && view.retry.harness === selected.args.harness);
      var start = doc.createElement("button");
      start.type = "button";
      start.className = "invite-start";
      start.textContent = !selected ? "Start" : (continuing ? "Retry " : "Start ") + selected.label;
      start.disabled = !offered || offered.confirm || !selected || Boolean(view.pending) || Boolean(view.retry && !continuing);
      if (retainFocus) retainFocus(start, "start");
      // What this Start shows is exactly what it may send: this room, this harness, this permission and,
      // for a retry, this request id.
      var intent = selected ? {
        room: room.id, harness: selected.args.harness, label: selected.label, restricted: Boolean(view.restricted),
        retry: continuing ? view.retry.id : null
      } : null;
      start.addEventListener("click", function (event) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        if (start.disabled || view.pending || !intent || !currentIntent()) return;
        send(selected, continuing, intent.restricted);
      });
      function currentIntent() {
        if (view.epoch !== epoch) return false;
        if (options.isOpen && !options.isOpen()) return false;
        if (view.harness !== intent.harness || Boolean(view.restricted) !== intent.restricted) return false;
        if (intent.retry ? !(view.retry && view.retry.id === intent.retry && view.retry.harness === intent.harness &&
          view.retry.restricted === intent.restricted) : Boolean(view.retry)) return false;
        // The seat and the action must still be on offer now, not only when the popover was drawn.
        var live = options.currentRoom ? options.currentRoom() : room;
        if (!live || live.id !== intent.room) return false;
        var liveMenu = memberInviteMenu(live);
        var liveChoice = liveMenu && liveMenu.choices.find(function (choice) { return choice.args.harness === intent.harness; });
        if (!liveChoice || liveChoice.enabled !== true || liveChoice.label !== intent.label) return false;
        var liveOffer = root.RoomsPortal.actions().find(function (action) { return action.name === "room.invite"; });
        return Boolean(liveOffer && !liveOffer.confirm);
      }
      bar.appendChild(start);
      box.appendChild(bar);

      var access = doc.createElement("p");
      access.className = "invite-note invite-access-note";
      access.textContent = accessCopy();
      box.appendChild(access);
      dismissButton(box);
      statusLine(box);
      return box;
    }
  }

  function keeperOpenMenu(state) {
    return state && Array.isArray(state.keeper_menu) ? state.keeper_menu.find(function (entry) {
      return entry.action === "keeper.open" && Array.isArray(entry.choices);
    }) || null : null;
  }

  function keeperStartMenu(state) {
    return state && Array.isArray(state.keeper_menu) ? state.keeper_menu.find(function (entry) {
      return entry.action === "keeper.start" && Array.isArray(entry.choices);
    }) || null : null;
  }

  var KEEPER_ALIAS = /^[a-z0-9][a-z0-9_-]{0,47}$/;

  function invalidKeeperModel(value) {
    if (!value) return "";
    if (typeof value !== "string" || value.length > 256 || value.trim() !== value || /\s/.test(value)
        || value.charAt(0) === "-" || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) {
      return "Model ID must be a single token without spaces or a leading '-'";
    }
    return "";
  }

  function hasKeeperNameDraft(view) {
    return !view.intent && (
      (typeof view.alias === "string" && view.alias.length > 0)
      || (typeof view.model === "string" && view.model.length > 0)
    );
  }

  // Both themes start a keeper the same way: a name, then Start or an app,
  // then the new keeper waits until its own session registers. Start has the
  // rooms server run the session; an app opens a desktop session or hands back
  // the line to paste. The portal never registers anything itself.
  // One request is outstanding at a time: until it is settled or the operator
  // starts over, the name and the apps are locked, so a second press cannot
  // open a second session. `rooms` are the rooms offered once it has registered.
  function keeperOpenPicker(state, view, rooms, redraw, retainFocus) {
    var menu = keeperOpenMenu(state);
    var startMenu = keeperStartMenu(state);
    var starting = Array.isArray(state.starting_keepers) ? state.starting_keepers : [];
    if (!menu && !startMenu && !starting.length) return null;
    var doc = root.document;
    var catalogue = root.RoomsPortal.actions();
    var openOffered = catalogue.find(function (action) { return action.name === "keeper.open"; });
    var startOffered = catalogue.find(function (action) { return action.name === "keeper.start"; });
    var offered = openOffered || startOffered;
    // Each way to start one: the server first, then the desktop apps.
    var ways = (startMenu ? startMenu.choices : []).map(function (choice) {
      return { key: choice.args.harness === "codex" ? "server-codex" : "server", server: true, harness: choice.args.harness, choice: choice, catalogue: startOffered };
    }).concat((menu ? menu.choices : []).map(function (choice) {
      return { key: choice.args.harness, server: false, harness: choice.args.harness, choice: choice, catalogue: openOffered };
    }));
    var assign = root.RoomsPortal.actions().find(function (action) { return action.name === "keeper.assign"; });
    var pickerEpoch = (view._renderEpoch = (view._renderEpoch || 0) + 1);
    function isStaleControl(el) {
      return view._renderEpoch !== pickerEpoch || Boolean(el && el.isConnected === false);
    }
    var intent = view.intent || null;
    // A streamed keeper is the one just asked for only if it is a new
    // registration under that name from the app that was chosen.
    if (intent && !view.pending && state.keepers.has(intent.alias)) {
      var arrived = state.keepers.get(intent.alias);
      if (arrived.harness === intent.harness && typeof arrived.inbox === "string" && arrived.inbox) {
        view.registered = { alias: intent.alias, inbox: arrived.inbox };
        view.note = intent.alias + " registered";
      } else {
        view.registered = null;
        view.note = intent.alias + " was registered by another session · check it before using it";
      }
      view.intent = intent = null;
      view.alias = "";
      view.model = "";
    }
    // The rooms are offered to the registration that was shown, not to a later holder of the name.
    if (view.registered) {
      var current = state.keepers.get(view.registered.alias);
      if (!current || current.inbox !== view.registered.inbox) view.registered = null;
    }
    var picker = doc.createElement("div");
    picker.className = "keeper-open";
    var name = doc.createElement("input");
    name.type = "text";
    name.className = "keeper-open-name";
    name.placeholder = "keeper name";
    name.value = intent ? intent.alias : view.alias || "";
    name.maxLength = 48;
    name.disabled = Boolean(view.pending || intent);
    name.setAttribute("aria-label", "Keeper name");
    name.setAttribute("autocomplete", "off");
    name.setAttribute("spellcheck", "false");
    if (retainFocus) retainFocus(name, "name");
    picker.appendChild(name);
    var serverWays = ways.filter(function (w) { return w.server; });
    function harnessDisplay(h) { return h === "codex" ? "Codex" : "Claude"; }
    var activeHarness = null;
    if (intent && (intent.way === "server" || intent.way === "server-codex")) {
      activeHarness = intent.harness;
    } else if (serverWays.length > 0) {
      if (view.serverHarness && serverWays.some(function (w) { return w.harness === view.serverHarness; })) {
        activeHarness = view.serverHarness;
      } else {
        if (view.serverHarness && view.serverHarness !== serverWays[0].harness) {
          view.model = "";
          if (serverWays[0].harness !== "claude") view.full = false;
        }
        activeHarness = serverWays[0].harness;
        view.serverHarness = activeHarness;
      }
    }
    var activeServerWay = activeHarness
      ? serverWays.find(function (w) { return w.harness === activeHarness; }) || null
      : null;
    var harnessSelect = null;
    var modelInput = null;
    var modelSelect = null;
    if (serverWays.length > 0 && activeHarness) {
      var modelWrap = doc.createElement("div");
      modelWrap.className = "keeper-open-model";
      if (serverWays.length > 1) {
        harnessSelect = doc.createElement("select");
        harnessSelect.className = "keeper-open-harness-select";
        harnessSelect.setAttribute("aria-label", "Server keeper harness");
        harnessSelect.title = "Select which server harness the model choice and Enter apply to. Switching harness clears any typed or selected model.";
        serverWays.forEach(function (sw) {
          var opt = doc.createElement("option");
          opt.value = sw.harness;
          opt.textContent = "Server harness: " + harnessDisplay(sw.harness);
          harnessSelect.appendChild(opt);
        });
        harnessSelect.value = activeHarness;
        harnessSelect.disabled = Boolean(view.pending || intent);
        if (retainFocus) retainFocus(harnessSelect, "harness");
        modelWrap.appendChild(harnessSelect);
      }
      var activeLabel = harnessDisplay(activeHarness);
      var advisoryOptions = [];
      var seenAdvisory = new Set();
      var activeList = activeServerWay && Array.isArray(activeServerWay.choice.model_choices)
        ? activeServerWay.choice.model_choices
        : [];
      activeList.forEach(function (entry) {
        if (!entry || typeof entry.id !== "string" || !entry.id || invalidKeeperModel(entry.id)) return;
        if (seenAdvisory.has(entry.id)) return;
        seenAdvisory.add(entry.id);
        advisoryOptions.push({
          id: entry.id,
          label: typeof entry.label === "string" && entry.label ? entry.label : entry.id
        });
      });
      var displayedModel = intent ? (intent.model || "") : (view.model || "");
      if (advisoryOptions.length > 0) {
        modelSelect = doc.createElement("select");
        modelSelect.className = "keeper-open-model-select";
        modelSelect.setAttribute("aria-label", "Suggested " + activeLabel + " model (advisory)");
        modelSelect.title = "Advisory " + activeLabel + " suggestions from fresh catalogs; leave default or type any model ID below.";
        var defaultOpt = doc.createElement("option");
        defaultOpt.value = "";
        defaultOpt.textContent = activeLabel + " default (advisory suggestions)";
        modelSelect.appendChild(defaultOpt);
        advisoryOptions.forEach(function (item) {
          var opt = doc.createElement("option");
          opt.value = item.id;
          opt.textContent = item.label;
          modelSelect.appendChild(opt);
        });
        modelSelect.value = advisoryOptions.some(function (item) { return item.id === displayedModel; }) ? displayedModel : "";
        modelSelect.disabled = Boolean(view.pending || intent);
        if (retainFocus) retainFocus(modelSelect, "model-select");
        modelWrap.appendChild(modelSelect);
      }
      modelInput = doc.createElement("input");
      modelInput.type = "text";
      modelInput.className = "keeper-open-model-input";
      modelInput.placeholder = activeLabel + " model ID (optional · harness default)";
      modelInput.value = displayedModel;
      modelInput.maxLength = 256;
      modelInput.disabled = Boolean(view.pending || intent);
      modelInput.setAttribute("aria-label", activeLabel + " model (optional)");
      modelInput.setAttribute("autocomplete", "off");
      modelInput.setAttribute("spellcheck", "false");
      modelInput.title = "Optional starting model ID for " + activeLabel + " server keepers. Leave blank for the harness default.";
      if (retainFocus) retainFocus(modelInput, "model");
      modelWrap.appendChild(modelInput);
      picker.appendChild(modelWrap);
    }
    var choices = doc.createElement("div");
    choices.className = "keeper-open-choices";
    var status = doc.createElement("p");
    status.className = "keeper-open-note";
    status.setAttribute("role", "status");
    var buttons = [];
    var serverEntries = {};
    function alias() { return String(name.value || "").trim().toLowerCase(); }
    function rawModel() { return modelInput ? String(modelInput.value || "") : String(view.model || ""); }
    function selectedModel() { return rawModel(); }
    function problem() {
      var value = alias();
      if (!offered) return "Starting keepers is not available.";
      if (intent || !value) return "";
      if (!KEEPER_ALIAS.test(value)) return "Letters, digits, hyphens and underscores only";
      if (state.keepers.has(value)) return value + " is already registered";
      return "";
    }
    function modelProblem() {
      if (intent) return "";
      return invalidKeeperModel(rawModel());
    }
    // Typing never redraws the picker, so the field keeps its caret.
    function refresh() {
      var blocked = !alias() || Boolean(problem()) || Boolean(view.pending) || !offered;
      var badModel = Boolean(modelProblem());
      var hasBoundModel = Boolean(!intent && selectedModel());
      buttons.forEach(function (entry) {
        var repeat = Boolean(intent && intent.retry && intent.way === entry.way.key);
        var boundElsewhere = Boolean(entry.way.server && hasBoundModel && activeHarness && entry.way.harness !== activeHarness);
        entry.button.disabled = blocked || (entry.way.server && (badModel || boundElsewhere)) || !entry.way.catalogue
          || Boolean(entry.way.catalogue.confirm) || entry.choice.enabled !== true || Boolean(intent && !repeat);
        if (boundElsewhere) {
          entry.button.title = "Model is bound to " + harnessDisplay(activeHarness) + "; switch server harness to clear it first.";
        } else if (entry.choice.reason || entry.choice.effect) {
          entry.button.title = entry.choice.reason || entry.choice.effect;
        }
      });
      if (full) full.disabled = Boolean(view.pending || intent || (activeHarness && activeHarness !== "claude"));
      if (harnessSelect) harnessSelect.disabled = Boolean(view.pending || intent);
      if (modelInput) modelInput.disabled = Boolean(view.pending || intent);
      if (modelSelect) modelSelect.disabled = Boolean(view.pending || intent);
      status.textContent = problem() || modelProblem() || view.note || "";
      status.hidden = !status.textContent;
    }
    if (harnessSelect) {
      harnessSelect.addEventListener("change", function () {
        if (isStaleControl(harnessSelect) || view.intent) return;
        var nextHarness = harnessSelect.value;
        if (!serverWays.some(function (sw) { return sw.harness === nextHarness; })) return;
        if (nextHarness !== view.serverHarness) {
          view.serverHarness = nextHarness;
          view.model = "";
          if (nextHarness !== "claude") view.full = false;
          view.note = "";
          redraw();
        }
      });
    }
    name.addEventListener("input", function () {
      if (isStaleControl(name) || view.intent) return;
      view.alias = name.value;
      view.note = "";
      refresh();
    });
    if (modelInput) {
      modelInput.addEventListener("input", function () {
        if (isStaleControl(modelInput) || view.intent) return;
        view.model = modelInput.value;
        if (modelSelect) {
          var opts = Array.isArray(modelSelect.children) ? modelSelect.children : Array.from(modelSelect.options || []);
          modelSelect.value = opts.some(function (opt) { return opt && opt.value === modelInput.value; }) ? modelInput.value : "";
        }
        view.note = "";
        refresh();
      });
      modelInput.addEventListener("keydown", function (event) {
        if (isStaleControl(modelInput)) return;
        if (!event || event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
        var targetEntry = activeHarness ? serverEntries[activeHarness] : null;
        if (!targetEntry || targetEntry.button.disabled) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        targetEntry.trigger();
      });
    }
    if (modelSelect) {
      modelSelect.addEventListener("change", function () {
        if (isStaleControl(modelSelect) || view.intent) return;
        view.model = modelSelect.value;
        if (modelInput) modelInput.value = modelSelect.value;
        view.note = "";
        refresh();
      });
    }
    name.addEventListener("keydown", function (event) {
      if (isStaleControl(name)) return;
      if (!event || event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
      var targetEntry = activeHarness ? serverEntries[activeHarness] : null;
      if (!targetEntry || targetEntry.button.disabled) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      targetEntry.trigger();
    });
    var full = null;
    var desktopCaption = false;
    ways.forEach(function (way) {
      var choice = way.choice;
      var harness = way.harness;
      var repeat = Boolean(intent && intent.retry && intent.way === way.key);
      // The desktop apps are the other way once the server can start one.
      if (!way.server && !desktopCaption && ways[0].server) { // ways[0] exists: this runs inside the loop over ways
        desktopCaption = true;
        var caption = doc.createElement("span");
        caption.className = "keeper-open-caption";
        caption.textContent = "Or open in a desktop app:";
        choices.appendChild(caption);
      }
      var button = doc.createElement("button");
      button.type = "button";
      button.className = "pill-btn" + (way.server ? " keeper-open-start" : "");
      // Start says why it is off, since that is the operator's to fix. An app that is never offered is only dimmed:
      // its reason stays in the tooltip and the accessible name.
      button.textContent = repeat ? "Retry " + choice.label : choice.reason && way.server ? choice.label + " · " + choice.reason : choice.label;
      if (choice.reason || choice.effect) button.title = choice.reason || choice.effect;
      if (choice.reason && !way.server) button.setAttribute("aria-label", choice.label + ", " + choice.reason);
      if (retainFocus) retainFocus(button, way.server ? (harness === "codex" ? "start-codex" : "start") : "app:" + harness);
      var triggerWay = async function () {
        var held = view.intent || null;
        // A repeat sends the same name, way, model and request id, so the portal answers
        // for the first request and does not start or open a second session.
        if (isStaleControl(button) || button.disabled || view.pending || (held && !(held.retry && held.way === way.key))) return;
        if (way.server && !held && modelProblem()) return;
        if (way.server && !held && selectedModel() && activeHarness && harness !== activeHarness) return;
        var wanted = held ? held.alias : alias();
        var wantFull = harness === "claude" && (held ? Boolean(held.full) : Boolean(view.full));
        var wantModel = way.server ? (held ? (held.model || null) : (selectedModel() || null)) : null;
        var options = held ? { requestId: held.id } : undefined;
        view.pending = true;
        view.registered = null;
        view.note = way.server ? "Starting " + wanted + " on the server…" : "Opening " + choice.label + "…";
        redraw();
        try {
          var startArgs = harness === "codex"
            ? { alias: wanted, harness: harness, full: false }
            : { alias: wanted, full: wantFull };
          if (wantModel) startArgs.model = wantModel;
          var answer = way.server
            ? await root.RoomsPortal.act("keeper.start", startArgs, options)
            : await root.RoomsPortal.act("keeper.open", { alias: wanted, harness: harness }, options);
          if (answer.code === "theme_changed") return;
          if (answer.ok && answer.result) {
            view.intent = { alias: answer.result.alias, harness: harness, way: way.key, full: wantFull, model: wantModel, id: answer.request_id || null, retry: false,
              setup: answer.result.status === "sign_in_needed",
              line: way.server || answer.result.opened ? null : answer.result.line };
            view.note = way.server && answer.result.status === "sign_in_needed"
              ? "Private Codex sign-in needed · run rooms keeper sign-in " + wanted + " in an operator terminal"
              : way.server ? "Starting on the server · it registers by itself, usually within a minute"
              : answer.result.opened
                ? "Press Enter in the new " + answer.result.app + " session"
                : "Paste this into a new session outside every room";
          } else if (answer.retry && answer.request_id) {
            view.intent = { alias: wanted, harness: harness, way: way.key, full: wantFull, model: wantModel, id: answer.request_id, retry: true, line: null };
            view.note = way.server ? "Outcome unknown · retry the same request or start over"
              : "Outcome unknown · check the app, then retry the same request or start over";
          } else {
            view.intent = null;
            view.note = answer.message || "The keeper could not be started.";
          }
        } catch (error) {
          view.intent = { alias: wanted, harness: harness, way: way.key, full: wantFull, model: wantModel, id: null, retry: false, line: null };
          view.note = way.server ? "Not confirmed · check the keepers below, then start over"
            : "Not confirmed · check whether a session opened, then start over";
        } finally {
          view.pending = false;
          redraw();
        }
      };
      button.addEventListener("click", triggerWay);
      if (way.server && !serverEntries[harness]) serverEntries[harness] = { button: button, trigger: triggerWay };
      buttons.push({ button: button, choice: choice, way: way });
      choices.appendChild(button);
      if (way.server && harness === "claude") {
        // Restricted unless ticked: the keeper runs rooms commands and reads files; anything else is declined.
        var access = doc.createElement("label");
        access.className = "keeper-open-access";
        full = doc.createElement("input");
        full.type = "checkbox";
        full.checked = intent ? Boolean(intent.full) : Boolean(view.full);
        full.addEventListener("change", function () {
          if (!isStaleControl(full) && !view.intent && (!activeHarness || activeHarness === "claude")) {
            view.full = full.checked;
          }
        });
        if (retainFocus) retainFocus(full, "full");
        full.setAttribute("aria-label", "Full access");
        access.appendChild(full);
        var accessText = doc.createElement("span");
        accessText.textContent = "Full access";
        access.appendChild(accessText);
        access.title = "Unticked, the keeper runs rooms commands and reads files, and other tool requests are declined. Ticked, it uses tools without asking.";
        choices.appendChild(access);
      }
    });
    picker.appendChild(choices);
    if (intent && intent.line) {
      var line = doc.createElement("div");
      line.className = "keeper-open-line";
      var code = doc.createElement("code");
      code.textContent = intent.line;
      line.appendChild(code);
      var clipboard = root.navigator && root.navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === "function") {
        var copy = doc.createElement("button");
        copy.type = "button";
        copy.className = "pill-btn";
        copy.textContent = view.copied === intent.line ? "Copied" : "Copy";
        if (retainFocus) retainFocus(copy, "copy");
        copy.addEventListener("click", function () {
          var text = intent.line;
          clipboard.writeText(text).then(function () { view.copied = text; redraw(); }, function () {});
        });
        line.appendChild(copy);
      }
      picker.appendChild(line);
    }
    if (intent && !view.pending) {
      var waiting = doc.createElement("div");
      waiting.className = "keeper-open-waiting";
      var label = doc.createElement("span");
      label.textContent = intent.retry ? intent.alias + " · not confirmed"
        : intent.setup ? intent.alias + " · private sign-in needed"
        : intent.way === "server" || intent.way === "server-codex" ? intent.alias + " · starting on the server" : intent.alias + " · waiting to register";
      waiting.appendChild(label);
      var over = doc.createElement("button");
      over.type = "button";
      over.className = "pill-btn";
      over.textContent = "Start over";
      over.title = intent.way === "server" || intent.way === "server-codex"
        ? "Stop waiting for " + intent.alias + ". A keeper the server already started keeps running; stop it from the list below."
        : "Stop waiting for " + intent.alias + ". A session that already opened is not closed.";
      if (retainFocus) retainFocus(over, "start-over");
      over.addEventListener("click", function () {
        if (isStaleControl(over) || view.pending || !view.intent) return;
        dismissRetry(view.intent.id);
        view.alias = view.intent.alias;
        view.model = view.intent.model || "";
        if (view.intent.way === "server" || view.intent.way === "server-codex") {
          view.serverHarness = view.intent.harness;
        }
        view.intent = null;
        view.note = "";
        redraw();
      });
      waiting.appendChild(over);
      picker.appendChild(waiting);
    }
    var open = view.registered ? (rooms || []).filter(function (room) { return room && !room.keeper; }).slice(0, 8) : [];
    if (open.length) {
      var keep = doc.createElement("div");
      keep.className = "keeper-open-rooms";
      var caption = doc.createElement("span");
      caption.textContent = "Keep:";
      keep.appendChild(caption);
      open.forEach(function (room) {
        var pick = doc.createElement("button");
        pick.type = "button";
        pick.className = "pill-btn";
        pick.textContent = room.name || room.id;
        pick.title = room.path || room.id;
        pick.disabled = !assign || Boolean(assign.confirm) || Boolean(view.pending);
        if (retainFocus) retainFocus(pick, "room:" + room.id);
        pick.addEventListener("click", async function () {
          if (pick.disabled || view.pending || !view.registered) return;
          var keeper = view.registered;
          view.pending = true;
          redraw();
          try {
            // Only a room that still has no keeper, and only the registration that was shown.
            var answer = await root.RoomsPortal.act("keeper.assign",
              { room_id: room.id, alias: keeper.alias, if_unassigned: true, inbox: keeper.inbox });
            view.note = answer.ok ? keeper.alias + " keeps " + (room.name || room.id) : answer.message || "The room was not assigned.";
          } catch (error) {
            view.note = "Not confirmed · check the room's keeper before trying again";
          } finally {
            view.pending = false;
            redraw();
          }
        });
        keep.appendChild(pick);
      });
      picker.appendChild(keep);
    }
    // Keepers the server has started that have not registered yet, each with its own Stop.
    if (starting.length) {
      var list = doc.createElement("div");
      list.className = "keeper-open-starting";
      view.starting = view.starting || {};
      starting.forEach(function (keeper) {
        var row = doc.createElement("div");
        row.className = "keeper-open-starting-row";
        var label = doc.createElement("span");
        label.textContent = keeper.alias + " · not registered yet";
        row.appendChild(label);
        var mark = keeperMark(keeper, false);
        if (mark) row.appendChild(mark);
        var sub = view.starting[keeper.alias] = view.starting[keeper.alias] || {};
        var actions = managementActions(keeper.menu, sub, redraw, retainFocus ? function (node, key) {
          retainFocus(node, "starting:" + keeper.alias + ":" + key);
        } : undefined);
        if (actions) row.appendChild(actions);
        if (sub.note) {
          var said = doc.createElement("span");
          said.className = "keeper-open-starting-note";
          said.textContent = sub.note;
          row.appendChild(said);
        }
        list.appendChild(row);
      });
      picker.appendChild(list);
    }
    picker.appendChild(status);
    refresh();
    return picker;
  }

  // A line about a keeper the rooms server runs, with the link to its Remote
  // Control entry when it has one. Null for any other keeper.
  function serverKeeperLine(keeper, className) {
    var info = serverKeeperInfo(keeper);
    if (!info) return null;
    var doc = root.document;
    var line = doc.createElement("p");
    line.className = className || "keeper-server";
    var words = doc.createElement("span");
    words.textContent = info.url ? info.text + " · " : info.text;
    line.appendChild(words);
    if (info.url) {
      var link = doc.createElement("a");
      link.href = info.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Open in Claude";
      link.setAttribute("aria-label", "Open " + keeper.alias + " in Claude");
      line.appendChild(link);
    }
    return line;
  }

  // A keeper's state as a mark, not a sentence: a dot coloured and moving like
  // a member's, ringed when the rooms server runs the keeper, a lock when it is
  // restricted, and the one control, the link to its Remote Control entry. The
  // words stay as the dot's accessible name and tooltip. `registered` is false
  // for a keeper that has no inbox yet.
  function keeperMark(keeper, registered) {
    if (!keeper) return null;
    var doc = root.document;
    var server = keeper.server || null;
    var info = serverKeeperInfo(keeper);
    var state = server ? server.state : registered === false ? "starting"
      : keeper.reachable === true ? "reachable"
      : keeper.delivery_state === "not_enabled" ? "not enabled"
      : keeper.delivery_state === "catch_up_only" ? "catch-up only"
      : keeper.reachable === false ? "unreachable" : "unknown";
    var tone = state === "busy" || state === "working" ? "dot-working"
      : state === "held" || state === "paused" || state === "unreachable" || state === "not enabled" ? "dot-held"
      : state === "catch-up only" ? "dot-unknown"
      : state === "idle" || state === "reachable" ? "" : "dot-unknown";
    var mark = doc.createElement("span");
    mark.className = "keeper-mark";
    var dot = doc.createElement("span");
    dot.className = ["dot", tone, server ? "dot-server" : ""].filter(Boolean).join(" ");
    var words = info ? info.text.replace(/ · /g, ", ") : state;
    if (server && typeof server.remote_title === "string") words += ", Claude\u2019s session list still shows " + server.remote_title;
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", words);
    dot.title = words;
    mark.appendChild(dot);
    if (server && server.state === "held") {
      // Why it is held is the one thing a colour cannot say.
      var why = doc.createElement("span");
      why.className = "keeper-hold";
      why.textContent = String(server.hold_reason || "held").replace(/_/g, " ");
      mark.appendChild(why);
    }
    if (server && server.restricted) {
      var lock = doc.createElement("span");
      lock.className = "keeper-lock";
      lock.title = "Restricted: tool requests that need approval are declined";
      lock.setAttribute("aria-hidden", "true");
      mark.appendChild(lock);
    }
    if (info && info.url) {
      var link = doc.createElement("a");
      link.className = "keeper-remote";
      link.href = info.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Open in Claude";
      link.setAttribute("aria-label", "Open " + keeper.alias + " in Claude");
      mark.appendChild(link);
    }
    return mark;
  }

  // What to say about a keeper the rooms server runs, and the link that opens
  // its Remote Control entry when there is one. Null for any other keeper.
  function serverKeeperInfo(keeper) {
    var server = keeper && keeper.server;
    if (!server) return null;
    if (keeper.harness === "codex" && (server.hold_reason === "auth_required" || server.hold_reason === "wrong_auth_mode"))
      return { text: "Private Codex sign-in needed · rooms keeper sign-in " + keeper.alias, url: null };
    var state = server.state === "held" ? "held: " + (server.hold_reason || "unknown") : server.state;
    var remote = server.remote === "on" ? "Remote Control on"
      : server.remote === "off" ? "Remote Control off"
        : server.remote === "uncertain"
          ? (server.remote_desired === false ? "Remote Control disable uncertain" : "Remote Control uncertain")
          : server.remote === "unavailable"
            ? (server.remote_desired === false ? "Remote Control disable refused" : "Remote Control unavailable")
            : (server.remote_desired === false ? "Remote Control pending (turning off)" : "Remote Control pending");
    var url = server.remote === "on" && typeof server.remote_url === "string" && /^https:\/\//.test(server.remote_url) ? server.remote_url : null;
    return { text: "server-run · " + state + " · " + (server.restricted ? "restricted" : "full access") + " · " + remote, url: url };
  }

  // The server supplies eligibility, arguments and labels. The catalogue
  // supplies the confirmation level. Both themes render and invoke this list.
  /** One line for a finished one-step close. Empty for any other action's result. */
  function closeSummary(result) {
    if (!result) return "";
    var line = result.outcome === "deleted" ? "Room deleted" : result.outcome === "archived" ? "Room closed" : "";
    // Quiet unless some cleanup did not finish.
    return line && typeof result.note === "string" && result.note ? line + " · " + text(result.note) : line;
  }

  var STALE_CONFIRM_NOTE = "This changed before you confirmed, so nothing was done. Check what is offered now, then choose again.";

  function managementActions(items, view, redraw, retainFocus, settled) {
    var portal = root.RoomsPortal;
    if (!Array.isArray(items) || !items.length || typeof portal.actions !== "function") return null;
    var available = new Map(portal.actions().map(function (entry) { return [entry.name, entry]; }));
    var doc = root.document;
    var row = doc.createElement("div");
    row.className = "management-actions";
    var keyOf = function (item) { return item.action + "|" + JSON.stringify(item.args); };
    var eligible = function (item) { return item.enabled === true && available.has(item.action); };
    function stillEligible(key) {
      return items.some(function (item) { return keyOf(item) === key && eligible(item); });
    }
    if (view.confirm && !stillEligible(view.confirm)) {
      // What was about to be confirmed is no longer what is on offer. Say so, and keep saying it
      // until the menu is opened again, so the question does not just vanish.
      view.confirm = null;
      view.note = STALE_CONFIRM_NOTE;
    }
    if (view.retry && !stillEligible(view.retry.key)) {
      view.retry = null;
      view.note = "";
    }
    items.forEach(function (item) {
      // An entry that needs something typed is shown only where the theme has a place to type it.
      if (item.input && typeof view.ask !== "function") return;
      var key = keyOf(item);
      var catalogue = available.get(item.action);
      var confirmed = view.confirm === key;
      var retry = view.retry && view.retry.key === key;
      var button = doc.createElement("button");
      button.type = "button";
      button.className = "pill-btn" + (confirmed ? " management-confirm" : "");
      var reason = item.reason || (!catalogue ? "Unavailable" : "");
      button.textContent = retry ? "Retry " + item.label : confirmed ? item.effect || item.label :
        reason ? item.label + " · " + reason : item.label;
      if (reason) button.title = reason;
      button.disabled = !eligible(item) || Boolean(view.pending) || Boolean(view.confirm && !confirmed) ||
        Boolean(view.retry && !retry);
      if (retainFocus) retainFocus(button, key);
      button.addEventListener("click", async function () {
        if (view.pending || button.disabled) return;
        if (typeof view.intercept === "function" && view.intercept(item)) return;
        if (item.input) { view.ask(item); return; }
        if (catalogue.confirm && view.confirm !== key && !retry) {
          view.confirm = key;
          view.note = typeof item.note === "string" ? item.note
            : item.action === "room.delete" ? "Messages, notes, goals and blockers are removed. Folder files stay." : "";
          redraw();
          return;
        }
        var options = { confirmed: Boolean(catalogue.confirm) };
        if (retry) options.requestId = view.retry.id;
        view.pending = true;
        view.note = "";
        redraw();
        var result;
        try {
          result = await portal.act(item.action, item.args, options);
          if (result && result.code === "theme_changed") return;
          view.retry = result.retry && result.request_id ? { key: key, id: result.request_id } : null;
          view.note = result.ok ? closeSummary(result.result) : view.retry ? "Not confirmed · retry checks the same request" :
            result.message || "Action refused";
        } catch (e) {
          view.retry = null;
          view.note = "Not confirmed · check the current state";
        } finally {
          view.confirm = null;
          view.pending = false;
          if (settled) settled(result, view.note);
          redraw();
        }
      });
      row.appendChild(button);
    });
    if ((view.confirm || view.retry) && !view.pending) {
      var cancel = doc.createElement("button");
      cancel.type = "button";
      cancel.className = "pill-btn";
      cancel.textContent = view.confirm ? "Cancel" : "Dismiss retry";
      if (retainFocus) retainFocus(cancel, "cancel");
      cancel.addEventListener("click", function () {
        if (view.retry) dismissRetry(view.retry.id);
        view.confirm = view.retry = null;
        view.note = "";
        redraw();
      });
      row.appendChild(cancel);
    }
    if (view.note) {
      var note = doc.createElement("span");
      note.className = "management-note";
      note.setAttribute("role", "status");
      note.textContent = view.note;
      row.appendChild(note);
    }
    return row;
  }

  /** A message's size in words: "812 KB", "1.1 MB". */
  function sizeLabel(bytes) {
    return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
  }

  /**
   * The button a theme puts under a message the portal cut short. It reads the
   * full text and shows it in a dialog, outside the list that redraws. Null
   * for a message that is already whole. `kind` is "rooms" or "keepers".
   */
  function fullMessageButton(connection, kind, id, message) {
    if (!message || !message.body_truncated) return null;
    var doc = root.document;
    var label = "Show all " + sizeLabel(message.body_bytes);
    var button = doc.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", async function () {
      button.disabled = true;
      button.textContent = "Loading…";
      try {
        var full = await connection.fullMessage(kind, id, message.seq);
        var dialog = doc.createElement("dialog");
        dialog.setAttribute("aria-label", "Full message");
        var body = doc.createElement("textarea");
        body.readOnly = true;
        body.rows = 24;
        body.cols = 80;
        body.value = full;
        var copy = doc.createElement("button");
        copy.type = "button";
        copy.textContent = "Copy";
        copy.addEventListener("click", function () {
          root.navigator.clipboard.writeText(full).then(function () { copy.textContent = "Copied"; },
            function () { copy.textContent = "Copy failed"; });
        });
        var close = doc.createElement("button");
        close.type = "button";
        close.textContent = "Close";
        close.addEventListener("click", function () { dialog.close(); });
        dialog.addEventListener("close", function () { dialog.remove(); });
        dialog.append(body, doc.createElement("br"), copy, close);
        doc.body.appendChild(dialog);
        dialog.showModal();
        button.textContent = label;
      } catch (error) {
        button.textContent = "Could not load it. Try again";
      }
      button.disabled = false;
    });
    return button;
  }

  /** Use the same send path as the button, including the theme's submission guards. */
  function bindComposerSend(textarea, sendButton) {
    textarea.addEventListener("keydown", function (event) {
      if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey || event.altKey ||
          event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat && !sendButton.disabled) sendButton.click();
    });
  }

  // ── Console-parity chat addressing and completions (mirrors src/cli/chat-format.ts & chat-view.ts) ──
  var CHAT_NAME = "[\\p{L}\\p{N}_][\\p{L}\\p{N}_:.-]*";
  var CHAT_MENTION_RE = new RegExp("(^|[^\\p{L}\\p{N}_@.!])(!?)@(" + CHAT_NAME + ")?", "gu");
  var CHAT_LEADING_MENTIONS_RE = new RegExp("^(?:!?@(?:" + CHAT_NAME + ")?[,;:]?(?:\\s+|$))+", "u");
  var CHAT_ADJACENT_MENTIONS_RE = new RegExp("(?:^|[^\\p{L}\\p{N}_@.!])!?@" + CHAT_NAME + "!?@", "u");
  var CHAT_COMPLETE_MENTION_RE = /(^|[^\p{L}\p{N}_@])(!?@)([\p{L}\p{N}_:.-]*)$/u;
  var CHAT_COMPLETE_REMAINDER_RE = /^[\p{L}\p{N}_:.-]*/u;
  var CHAT_VALID_NAME_RE = /^[\p{L}\p{N}_:.-]+$/u;
  var CHAT_EVERYONE = ["everyone", "all"];

  function parseChatMessage(text, interrupt, requireRecipient) {
    var withoutCode = text.replace(/`[^`]*`/g, function (span) { return " ".repeat(span.length); });
    if (CHAT_ADJACENT_MENTIONS_RE.test(withoutCode)) {
      return { kind: "error", message: "Separate mentions with spaces, like @claude @codex." };
    }
    var selectors = [];
    var urgent = Boolean(interrupt);
    var mentioned = false;
    CHAT_MENTION_RE.lastIndex = 0;
    var match;
    while ((match = CHAT_MENTION_RE.exec(withoutCode)) !== null) {
      var bang = match[2] === "!";
      var selector = (match[3] || "").replace(/[.:-]+$/, "").toLowerCase();
      if (!bang && !selector) continue;
      mentioned = true;
      if (bang) urgent = true;
      if (selector && selectors.indexOf(selector) < 0) selectors.push(selector);
    }
    if (/^!?@/.test(text) && !mentioned) {
      return { kind: "error", message: "Usage: @agent <message>" };
    }
    if (requireRecipient && selectors.length === 0) {
      return { kind: "error", message: "Usage: /to <agent> <message>" };
    }
    var body = text.replace(CHAT_LEADING_MENTIONS_RE, "").trim();
    if (!body.length) {
      return { kind: "error", message: "Usage: @agent <message>" };
    }
    return { kind: "send", to: selectors, body: body, interrupt: urgent };
  }

  function parseChatInput(line) {
    var trimmed = String(line || "").trim();
    if (!trimmed.length) return { kind: "empty" };
    if (trimmed.charAt(0) !== "/" || trimmed.indexOf("//") === 0) {
      var text = trimmed.indexOf("//") === 0 ? trimmed.slice(1) : trimmed;
      return parseChatMessage(text, false, false);
    }
    var rawName = trimmed.slice(1).split(/\s+/, 1)[0] || "";
    var name = rawName.toLowerCase();
    var args = trimmed.slice(1 + rawName.length).trim();
    if (name === "to" || name === "dm" || name === "msg") {
      var selector = args.split(/\s+/, 1)[0] || "";
      if (!selector || selector.charAt(0) === "@") return parseChatMessage(args, false, true);
      return parseChatMessage("@" + args, false, true);
    }
    if (name === "all" || name === "room") {
      return args.length > 0
        ? { kind: "send", to: [], body: args, interrupt: false }
        : { kind: "error", message: "Usage: /" + name + " <message>" };
    }
    if (name === "interrupt" || name === "int") {
      return args.length > 0
        ? parseChatMessage(args, true, false)
        : { kind: "error", message: "Usage: /interrupt [@agent] <message>" };
    }
    return { kind: "command", name: name, args: args };
  }

  function isBroadcastSelector(name) {
    return CHAT_EVERYONE.indexOf(String(name || "").toLowerCase()) >= 0;
  }

  function agentPrefix(agentId) {
    var id = String(agentId || "");
    var idx = id.indexOf(":");
    return idx > 0 ? id.slice(0, idx) : id;
  }

  function agentMatchesSelector(agent, needle) {
    if (!agent || !needle) return false;
    var id = String(agent.id || "").toLowerCase();
    var display = String(agent.display_name || "").toLowerCase();
    return id.indexOf(needle) === 0 || (display.length > 0 && display.indexOf(needle) === 0);
  }

  // Mirrors src/cli/chat-format.ts (resolveChatRecipient) + src/cli/chat.ts (lost fallback):
  // live matches always win over lost members and can fan out across matching live prefixes;
  // lost members only match when no live member matches and exactly one lost member matches.
  function matchRoomMembers(selector, room) {
    var needle = String(selector || "").toLowerCase();
    if (!needle) return null;
    var agents = room && Array.isArray(room.agents) ? room.agents : [];
    var liveMatches = agents.filter(function (agent) {
      return agent && agent.state !== "lost" && agentMatchesSelector(agent, needle);
    });
    if (liveMatches.length > 0) return { agents: liveMatches, lost: false };
    var lostMatches = agents.filter(function (agent) {
      return agent && agent.state === "lost" && agentMatchesSelector(agent, needle);
    });
    if (lostMatches.length === 1) return { agents: lostMatches, lost: true };
    if (lostMatches.length > 1) return { ambiguousLost: lostMatches };
    return null;
  }

  // Shared member-wins + reserved-broadcast rule used by both completions and routing.
  function keeperBlockedByRoom(alias, room) {
    var text = String(alias || "");
    var lower = text.toLowerCase();
    if (!text || !CHAT_VALID_NAME_RE.test(text)) return true;
    if (isBroadcastSelector(lower)) return true;
    return matchRoomMembers(lower, room) !== null;
  }

  // Returns a mention token whose matchRoomMembers(token, room) resolves to ONLY this agent.
  function memberMentionName(agent, room) {
    if (!agent) return "";
    var exact = String(agent.id || "");
    var candidates = [];
    if (agent.display_name && CHAT_VALID_NAME_RE.test(String(agent.display_name))) {
      candidates.push(String(agent.display_name));
    }
    var prefix = agentPrefix(exact);
    if (prefix && CHAT_VALID_NAME_RE.test(prefix) && candidates.indexOf(prefix) < 0) {
      candidates.push(prefix);
    }
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (isBroadcastSelector(candidate)) continue;
      var hit = matchRoomMembers(candidate, room);
      if (hit && hit.agents && hit.agents.length === 1 && hit.agents[0].id === exact) {
        return candidate;
      }
    }
    return exact;
  }

  function sessionDisambiguator(agentId, baseLabel) {
    var exact = String(agentId || "");
    var parts = splitId(exact);
    var rest = parts.rest || "";
    var baseLower = String(baseLabel || "").toLowerCase();
    var afterBase = rest;
    if (baseLower && rest.toLowerCase() === baseLower) {
      afterBase = "";
    } else if (baseLower && rest.toLowerCase().indexOf(baseLower + ":") === 0) {
      afterBase = rest.slice(baseLabel.length + 1);
    }
    var segs = afterBase ? afterBase.split(":").filter(Boolean) : [];
    var tail = segs.length > 0 ? segs[segs.length - 1] : "";
    return { exact: exact, rest: afterBase, tail: tail };
  }

  function findUniqueLabel(baseLabel, value, peerValues, reserved) {
    if (!value) return "";
    for (var length = Math.min(MIN_SUFFIX, value.length); length <= value.length; length += 1) {
      var prefix = value.slice(0, length);
      var candidate = baseLabel + " " + prefix;
      if (reserved[candidate.toLowerCase()]) continue;
      var clash = false;
      for (var i = 0; i < peerValues.length; i += 1) {
        if (peerValues[i] && peerValues[i].slice(0, length).toLowerCase() === prefix.toLowerCase()) {
          clash = true;
          break;
        }
      }
      if (!clash) return candidate;
    }
    return "";
  }

  function disambiguateMemberLabels(items) {
    var groups = Object.create(null);
    items.forEach(function (item) {
      var key = String(item.baseLabel || "").toLowerCase();
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
    });
    var result = Object.create(null);
    var reserved = Object.create(null);
    var collidingKeys = [];
    // Reserve all stable (non-colliding) labels globally before generating suffixes.
    Object.keys(groups).forEach(function (key) {
      var group = groups[key];
      if (group.length <= 1) {
        if (group[0]) {
          result[group[0].agentId] = group[0].baseLabel;
          reserved[String(group[0].baseLabel || "").toLowerCase()] = true;
        }
      } else {
        collidingKeys.push(key);
      }
    });
    collidingKeys.forEach(function (key) {
      var group = groups[key];
      var infos = group.map(function (item) {
        return { item: item, info: sessionDisambiguator(item.agentId, item.baseLabel) };
      });
      infos.forEach(function (entry, idx) {
        var peers = infos.filter(function (_, otherIdx) { return otherIdx !== idx; });
        var label = findUniqueLabel(
          entry.item.baseLabel,
          entry.info.tail,
          peers.map(function (p) { return p.info.tail; }),
          reserved
        );
        if (!label) {
          label = findUniqueLabel(
            entry.item.baseLabel,
            entry.info.rest,
            peers.map(function (p) { return p.info.rest; }),
            reserved
          );
        }
        if (!label && !reserved[String(entry.item.baseLabel || "").toLowerCase()]) {
          label = entry.item.baseLabel;
        }
        if (!label || reserved[label.toLowerCase()]) {
          label = entry.item.agentId;
        }
        reserved[label.toLowerCase()] = true;
        result[entry.item.agentId] = label;
      });
    });
    return result;
  }

  function memberCompletionNames(room) {
    var agents = room && Array.isArray(room.agents) ? room.agents : [];
    var prepared = [];
    agents.forEach(function (agent) {
      var exact = String(agent.id || "");
      if (!exact) return;
      var token = memberMentionName(agent, room);
      var baseLabel = (agent.display_name && token.toLowerCase() === String(agent.display_name).toLowerCase())
        ? String(agent.display_name)
        : memberLabel(agent, room);
      prepared.push({ agent: agent, exact: exact, token: token, baseLabel: baseLabel || token || exact });
    });
    var labels = disambiguateMemberLabels(prepared.map(function (item) {
      return { agentId: item.exact, baseLabel: item.baseLabel };
    }));
    var entries = [];
    prepared.forEach(function (item) {
      var agent = item.agent;
      var exact = item.exact;
      var token = item.token;
      var displayLabel = labels[exact] || item.baseLabel;
      var desc = agent.state === "lost" ? "lost · message held" : "";
      var hasShort = Boolean(token) && token.toLowerCase() !== exact.toLowerCase();
      if (token) {
        entries.push({ name: token, shortName: token, displayLabel: displayLabel || token, agentId: exact, kind: "member", description: desc });
      }
      if (hasShort && CHAT_VALID_NAME_RE.test(exact)) {
        entries.push({ name: exact, shortName: token, displayLabel: displayLabel || token, agentId: exact, kind: "member", fullOnly: true, description: desc });
      }
    });
    return entries;
  }

  function keepersArray(keepers) {
    if (!keepers) return [];
    if (Array.isArray(keepers)) return keepers.filter(Boolean);
    if (typeof keepers.values === "function") return Array.from(keepers.values()).filter(Boolean);
    return [];
  }

  function resolveChatTargets(selectors, room, keepers) {
    var list = Array.isArray(selectors) ? selectors : [];
    if (!list.length) return { kind: "room", agent_ids: [] };
    var keeperList = keepersArray(keepers);
    var hasBroadcast = false;
    var agentIds = [];
    var keeperAliases = [];
    var unmatched = [];
    for (var i = 0; i < list.length; i += 1) {
      var selector = String(list[i] || "").toLowerCase();
      if (isBroadcastSelector(selector)) {
        hasBroadcast = true;
        continue;
      }
      var memberHit = matchRoomMembers(selector, room);
      if (memberHit && memberHit.ambiguousLost) {
        return {
          error: "More than one lost member matches '@" + selector + "': " +
            memberHit.ambiguousLost.map(function (a) { return String(a.id); }).join(", ") + "."
        };
      }
      if (memberHit && memberHit.agents) {
        memberHit.agents.forEach(function (agent) {
          if (agentIds.indexOf(agent.id) < 0) agentIds.push(agent.id);
        });
        continue;
      }
      // Stated difference from tt chat: a registered keeper alias resolves when no room member matches.
      var keeperHit = keeperList.find(function (k) {
        return String(k.alias || "").toLowerCase() === selector && !keeperBlockedByRoom(k.alias, room);
      });
      if (keeperHit) {
        if (keeperAliases.indexOf(keeperHit.alias) < 0) keeperAliases.push(keeperHit.alias);
        continue;
      }
      unmatched.push(selector);
    }
    if (keeperAliases.length && (agentIds.length || hasBroadcast)) {
      return { error: "Send to the room and a keeper separately; keeper messages are private." };
    }
    if (hasBroadcast) {
      return { kind: "room", agent_ids: [] };
    }
    if (unmatched.length) {
      return { error: "No room member or keeper matches " + unmatched.map(function (s) { return "'@" + s + "'"; }).join(", ") + "." };
    }
    if (keeperAliases.length > 1) {
      return { error: "Message one keeper at a time." };
    }
    if (keeperAliases.length === 1) {
      return { kind: "keeper", alias: keeperAliases[0] };
    }
    return { kind: "members", agent_ids: agentIds };
  }

  function addLeadingMention(text, mentionName) {
    var raw = String(text || "");
    var name = String(mentionName || "").trim();
    if (!name) return raw;
    var trimmedStart = raw.replace(/^\s+/, "");
    var leadingMatch = CHAT_LEADING_MENTIONS_RE.exec(trimmedStart);
    if (leadingMatch) {
      var leading = leadingMatch[0];
      var existing = [];
      CHAT_MENTION_RE.lastIndex = 0;
      var m;
      while ((m = CHAT_MENTION_RE.exec(leading)) !== null) {
        var sel = (m[3] || "").replace(/[.:-]+$/, "").toLowerCase();
        if (sel) existing.push(sel);
      }
      if (existing.indexOf(name.toLowerCase()) >= 0) return raw;
      var rest = trimmedStart.slice(leading.length);
      var prefix = leading.replace(/\s+$/, "");
      return prefix + " @" + name + " " + rest;
    }
    return "@" + name + " " + trimmedStart;
  }

  function portalChatCommands(context) {
    var ctx = context || {};
    var available = ctx.availableActions || {};
    var has = function (name) {
      if (typeof available.has === "function") return available.has(name);
      return Boolean(available[name]);
    };
    if (!ctx.room) {
      return [
        { name: "go", usage: "/go <room>", description: "open another room" },
        { name: "rooms", usage: "/rooms", description: "return to all rooms" },
        { name: "help", usage: "/help", description: "list addressing and commands" }
      ];
    }
    var cmds = [
      { name: "to", usage: "/to <agent> <text>", description: "message matching agents (same as @agent)" },
      { name: "all", usage: "/all <text>", description: "send to the whole room" },
      { name: "interrupt", usage: "/interrupt [@agent] <text>", description: "urgent message that wakes the recipient" },
      { name: "go", usage: "/go <room>", description: "open another room" },
      { name: "rooms", usage: "/rooms", description: "return to all rooms" },
      { name: "bottom", usage: "/bottom", description: "jump to the latest messages" }
    ];
    if (has("blocker.answer")) cmds.push({ name: "resolve", usage: "/resolve <ID> <answer>", description: "post a room message and close a blocker" });
    if (has("room.invite")) cmds.push({ name: "invite", usage: "/invite [harness]", description: "add a headless member to this room" });
    if (has("keeper.assign") || has("keeper.unassign") || has("keeper.message")) {
      cmds.push({ name: "keeper", usage: "/keeper [set <alias>|clear|message <alias> <text>]", description: "assign, clear, or message a keeper" });
    }
    if (has("room.close") || has("room.archive")) cmds.push({ name: "archive", usage: "/archive", description: "close and archive this room" });
    if (has("room.restore")) cmds.push({ name: "restore", usage: "/restore <room>", description: "restore an archived room" });
    if (has("member.remove")) cmds.push({ name: "kick", usage: "/kick <member>", description: "remove an unmanaged member from this room" });
    if (has("room.up")) cmds.push({ name: "up", usage: "/up [worker]", description: "reopen a down room" });
    cmds.push({ name: "help", usage: "/help", description: "list addressing and commands" });
    return cmds;
  }

  function getChatCompletions(draft, context) {
    var line = String((draft && draft.line) || "");
    var cursor = typeof (draft && draft.cursor) === "number" ? Math.max(0, Math.min(draft.cursor, line.length)) : line.length;
    var before = line.slice(0, cursor);
    var after = line.slice(cursor);
    var ctx = context || {};
    var room = ctx.room || null;
    var rooms = Array.isArray(ctx.rooms) ? ctx.rooms : [];
    var archived = Array.isArray(ctx.archivedRooms) ? ctx.archivedRooms : [];
    var keepers = keepersArray(ctx.keepers);

    var go = /^(\/go)(?:\s+#?([^\s]*))?$/i.exec(before);
    if (go && (go[2] !== undefined || /\s$/.test(before))) {
      var goTyped = (go[2] || "").toLowerCase();
      var goTail = after.replace(/^\S*/, "");
      var matchedRooms = rooms.filter(function (r) {
        var n = String(r.name || "").toLowerCase();
        return n.indexOf(goTyped) === 0 || n.split("/").some(function (part) { return part.indexOf(goTyped) === 0; });
      });
      if (goTyped) {
        matchedRooms.sort(function (a, b) {
          return Number(String(b.name || "").toLowerCase() === goTyped) - Number(String(a.name || "").toLowerCase() === goTyped);
        });
      }
      return matchedRooms.map(function (r) {
        var text = "/go " + r.name + (/^\s/.test(goTail) ? "" : " ");
        return { label: "#" + r.name, description: r.keeper ? "keeper " + r.keeper : "open room", kind: "room", draft: { line: text + goTail, cursor: text.length } };
      });
    }

    var restore = /^(\/restore\s+)([^\s]*)$/i.exec(before);
    if (restore) {
      var rTyped = restore[2].toLowerCase();
      var rTail = after.replace(/^\S*/, "");
      return archived.filter(function (r) { return String(r.name || "").toLowerCase().indexOf(rTyped) === 0; }).map(function (r) {
        var text = restore[1] + r.name + (/^\s/.test(rTail) ? "" : " ");
        return { label: r.name, description: "archived room", kind: "room", draft: { line: text + rTail, cursor: text.length } };
      });
    }

    var resolve = /^(\/resolve\s+)([^\s]*)$/i.exec(before);
    if (resolve && room) {
      var bTyped = resolve[2].toLowerCase();
      var bTail = after.replace(/^\S*/, "");
      return (Array.isArray(room.blockers) ? room.blockers : []).filter(function (b) {
        return String(b.id || "").toLowerCase().indexOf(bTyped) === 0;
      }).map(function (b) {
        var text = resolve[1] + b.id + (/^\s/.test(bTail) ? "" : " ");
        var snippet = String(b.title || b.body || "").replace(/\s+/g, " ").slice(0, 60);
        return { label: String(b.id), description: snippet || "open blocker", kind: "blocker", draft: { line: text + bTail, cursor: text.length } };
      });
    }

    var invite = /^(\/invite\s+)([^\s]*)$/i.exec(before);
    if (invite && room) {
      var iTyped = invite[2].toLowerCase();
      var iTail = after.replace(/^\S*/, "");
      var inviteMenu = memberInviteMenu(room);
      var choices = inviteMenu ? inviteMenu.choices : [];
      return choices.filter(function (c) {
        var h = String(c.args && c.args.harness || "").toLowerCase();
        return h.indexOf(iTyped) === 0;
      }).map(function (c) {
        var h = String(c.args.harness);
        var text = invite[1] + h + (/^\s/.test(iTail) ? "" : " ");
        return { label: h, description: c.enabled ? c.label : (c.reason || "unavailable"), kind: "command", draft: { line: text + iTail, cursor: text.length } };
      });
    }

    var keeperArg = /^(\/keeper\s+(?:set|message)\s+)([^\s]*)$/i.exec(before);
    if (keeperArg && room) {
      var kTyped = keeperArg[2].toLowerCase();
      var kTail = after.replace(/^\S*/, "");
      return keepers.filter(function (k) { return String(k.alias || "").toLowerCase().indexOf(kTyped) === 0; }).map(function (k) {
        var text = keeperArg[1] + k.alias + (/^\s/.test(kTail) ? "" : " ");
        var kState = k.reachable === false ? (k.delivery_state === "not_enabled" ? "not enabled" : k.delivery_state === "catch_up_only" ? "catch-up only" : "unreachable") : "";
        return { label: k.alias, description: kState ? "keeper · " + kState : "keeper", kind: "keeper", draft: { line: text + kTail, cursor: text.length } };
      });
    }

    var keeperSub = /^(\/keeper\s+)([^\s]*)$/i.exec(before);
    if (keeperSub && room) {
      var ksTyped = keeperSub[2].toLowerCase();
      var ksTail = after.replace(/^\S*/, "");
      return [
        { name: "set", description: "assign a keeper to this room" },
        { name: "clear", description: "clear this room's keeper" },
        { name: "message", description: "send a private keeper message" }
      ].filter(function (sub) { return sub.name.indexOf(ksTyped) === 0; }).map(function (sub) {
        var text = keeperSub[1] + sub.name + (/^\s/.test(ksTail) ? "" : " ");
        return { label: sub.name, description: sub.description, kind: "command", draft: { line: text + ksTail, cursor: text.length } };
      });
    }

    var kick = /^(\/kick\s+@?)([^\s]*)$/i.exec(before);
    if (kick && room) {
      var kmTyped = kick[2].toLowerCase();
      var kmTail = after.replace(/^\S*/, "");
      var kickAgents = Array.isArray(room.agents) ? room.agents : [];
      var kickLabels = disambiguateMemberLabels(kickAgents.map(function (a) {
        return { agentId: String(a.id || ""), baseLabel: memberLabel(a, room) };
      }));
      return kickAgents.filter(function (a) {
        var id = String(a.id || "");
        var display = String(kickLabels[id] || memberLabel(a, room));
        return id.toLowerCase().indexOf(kmTyped) === 0 || display.toLowerCase().indexOf(kmTyped) === 0;
      }).map(function (a) {
        var id = String(a.id || "");
        var text = kick[1] + id + (/^\s/.test(kmTail) ? "" : " ");
        return { label: kickLabels[id] || memberLabel(a, room), description: a.state === "lost" ? "lost" : "", kind: "member", agentId: id, draft: { line: text + kmTail, cursor: text.length } };
      });
    }

    var toArg = /^(\/(?:to|dm|msg)\s+)([^\s@]*)$/i.exec(before);
    if (toArg && room) {
      var toTyped = toArg[2].toLowerCase();
      var toTail = after.replace(/^\S*/, "");
      var toMembers = memberCompletionNames(room);
      var toOut = [];
      var toSeen = Object.create(null);
      toMembers.forEach(function (entry) {
        if (entry.fullOnly && toTyped.indexOf(":") < 0) return;
        var lower = entry.name.toLowerCase();
        if (toSeen[lower] || lower.indexOf(toTyped) !== 0) return;
        toSeen[lower] = true;
        var text = toArg[1] + entry.name + (/^\s/.test(toTail) ? "" : " ");
        toOut.push({ label: entry.displayLabel, description: entry.description, kind: "member", agentId: entry.agentId, draft: { line: text + toTail, cursor: text.length } });
      });
      keepers.forEach(function (k) {
        var alias = String(k.alias || "");
        var lower = alias.toLowerCase();
        if (keeperBlockedByRoom(alias, room) || toSeen[lower] || lower.indexOf(toTyped) !== 0) return;
        toSeen[lower] = true;
        var text = toArg[1] + alias + (/^\s/.test(toTail) ? "" : " ");
        var toState = k.reachable === false ? (k.delivery_state === "not_enabled" ? "not enabled" : k.delivery_state === "catch_up_only" ? "catch-up only" : "unreachable") : "";
        toOut.push({ label: alias, description: toState ? "keeper · " + toState : "keeper", kind: "keeper", draft: { line: text + toTail, cursor: text.length } });
      });
      return toOut;
    }

    var cmd = /^\/([a-z]*)$/i.exec(before);
    if (cmd) {
      var cTyped = cmd[1].toLowerCase();
      var cTail = after.replace(/^[a-z]*/i, "");
      return portalChatCommands(ctx).filter(function (entry) {
        return entry.name.indexOf(cTyped) === 0;
      }).map(function (entry) {
        var text = "/" + entry.name + (/^\s/.test(cTail) ? "" : " ");
        return { label: entry.usage, description: entry.description, kind: "command", draft: { line: text + cTail, cursor: text.length } };
      });
    }

    if (!room) return [];
    // Skip mentions inside backtick code spans (same rule as chat-view.ts:923).
    if (((before.match(/`/g) || []).length % 2) !== 0) return [];
    var mention = CHAT_COMPLETE_MENTION_RE.exec(before);
    if (!mention) return [];
    var typed = mention[3].toLowerCase();
    var head = before.slice(0, before.length - mention[3].length);
    var remMatch = CHAT_COMPLETE_REMAINDER_RE.exec(after);
    var remainder = (remMatch ? remMatch[0] : "").replace(/[.:-]+$/, "");
    var tail = after.slice(remainder.length);
    var memberEntries = memberCompletionNames(room);
    var results = [];
    var seen = Object.create(null);
    memberEntries.forEach(function (entry) {
      if (entry.fullOnly && typed.indexOf(":") < 0) return;
      var lower = entry.name.toLowerCase();
      if (seen[lower] || lower.indexOf(typed) !== 0) return;
      seen[lower] = true;
      var text = head + entry.name + (/^[\s,.;:!?)-]/.test(tail) ? "" : " ");
      results.push({ label: mention[2] + entry.displayLabel, description: entry.description, kind: "member", agentId: entry.agentId, draft: { line: text + tail, cursor: text.length } });
    });
    // Room's keeper first, then other registered keepers not shadowed by any room member or broadcast word.
    var sortedKeepers = keepers.slice().sort(function (a, b) {
      return Number(b.alias === room.keeper) - Number(a.alias === room.keeper);
    });
    sortedKeepers.forEach(function (k) {
      var alias = String(k.alias || "");
      var lower = alias.toLowerCase();
      if (keeperBlockedByRoom(alias, room) || seen[lower] || lower.indexOf(typed) !== 0) return;
      seen[lower] = true;
      var text = head + alias + (/^[\s,.;:!?)-]/.test(tail) ? "" : " ");
      var dState = k.reachable === false ? (k.delivery_state === "not_enabled" ? "not enabled" : k.delivery_state === "catch_up_only" ? "catch-up only" : "unreachable") : "";
      var desc = k.alias === room.keeper ? (dState ? "room keeper · " + dState : "room keeper") : (dState ? "keeper · " + dState : "keeper");
      results.push({ label: mention[2] + alias, description: desc, kind: "keeper", draft: { line: text + tail, cursor: text.length } });
    });
    if (!seen.everyone && "everyone".indexOf(typed) === 0) {
      var text = head + "everyone" + (/^[\s,.;:!?)-]/.test(tail) ? "" : " ");
      results.push({ label: mention[2] + "everyone", description: "all available agents", kind: "everyone", draft: { line: text + tail, cursor: text.length } });
    }
    return results;
  }

  // ── Message text ────────────────────────────────────────────────────────
  // Message text is untrusted. It is parsed into a small tree of plain objects and a theme builds
  // elements from that tree with createElement and textContent only. Nothing in a message is ever
  // read as HTML: a tag in the text stays text, and a link is kept only for the schemes below.

  var MD_MAX_DEPTH = 6;
  var MD_LINK_RE = /^(?:https?:\/\/|mailto:)[^\s<>"'`\\\u0000-\u001f\u007f]+$/i;
  var MD_BARE_URL_RE = /^https?:\/\/[^\s<>"'`\\\u0000-\u001f\u007f]+/i;
  var MD_MENTION_RE = /^@([A-Za-z0-9][A-Za-z0-9_.:-]*)/;
  var MD_FENCE_RE = /^ {0,3}(```+|~~~+)\s*([A-Za-z0-9_+.#-]*)\s*$/;
  var MD_HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  var MD_BULLET_RE = /^(\s*)(?:[-*+•])\s+(.*)$/;
  var MD_ORDERED_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
  var MD_QUOTE_RE = /^ {0,3}>\s?(.*)$/;

  /** The address a link may open, or "" for anything that is not plain http, https or mailto. */
  function safeLinkHref(value) {
    var href = text(value).trim();
    return MD_LINK_RE.test(href) ? href : "";
  }

  function mdPushText(out, value) {
    if (!value) return;
    var last = out[out.length - 1];
    if (last && last.t === "text") last.v += value;
    else out.push({ t: "text", v: value });
  }

  /** Where a run of `mark` that can close an emphasis begins at or after `from`, or -1. */
  function mdClosing(source, mark, from) {
    for (var at = source.indexOf(mark, from); at >= 0; at = source.indexOf(mark, at + 1)) {
      if (source.charAt(at - 1) === "\\" || /\s/.test(source.charAt(at - 1))) continue;
      if (mark.length === 1 && (source.charAt(at + 1) === mark || source.charAt(at - 1) === mark)) continue;
      if (/[A-Za-z0-9]/.test(source.charAt(at + mark.length))) continue;
      return at;
    }
    return -1;
  }

  /** Inline marks of one run of text: code, bold, italic, links, bare addresses and @mentions. */
  function markdownInline(source, depth) {
    var out = [];
    var level = depth || 0;
    var index = 0;
    while (index < source.length) {
      var ch = source.charAt(index);
      var rest = source.slice(index);
      var before = index > 0 ? source.charAt(index - 1) : "";
      if (ch === "\\" && /[\\`*_\[\]()#@>~-]/.test(source.charAt(index + 1))) {
        mdPushText(out, source.charAt(index + 1));
        index += 2;
        continue;
      }
      if (ch === "\n") { out.push({ t: "br" }); index += 1; continue; }
      if (ch === "`") {
        var ticks = /^`+/.exec(rest)[0];
        var end = source.indexOf(ticks, index + ticks.length);
        while (end >= 0 && source.charAt(end + ticks.length) === "`") end = source.indexOf(ticks, end + ticks.length + 1);
        if (end >= 0) {
          var code = source.slice(index + ticks.length, end).replace(/\n/g, " ");
          if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
          out.push({ t: "code", v: code });
          index = end + ticks.length;
          continue;
        }
        mdPushText(out, ticks);
        index += ticks.length;
        continue;
      }
      if (level < MD_MAX_DEPTH && (ch === "*" || ch === "_")) {
        var mark = rest.slice(0, 2) === ch + ch ? ch + ch : ch;
        // A mark opens at the start of a word and closes at the end of one, so 2*3*4 and snake_case stay as typed.
        var opens = !/\s/.test(source.charAt(index + mark.length)) && source.charAt(index + mark.length) !== "" &&
          !/[A-Za-z0-9]/.test(before);
        var close = opens ? mdClosing(source, mark, index + mark.length + 1) : -1;
        if (close >= 0) {
          out.push({ t: mark.length === 2 ? "b" : "i", c: markdownInline(source.slice(index + mark.length, close), level + 1) });
          index = close + mark.length;
          continue;
        }
        mdPushText(out, mark);
        index += mark.length;
        continue;
      }
      if (level < MD_MAX_DEPTH && ch === "[") {
        var link = /^\[([^\[\]\n]{1,400})\]\(\s*([^\s()]{1,2000})\s*\)/.exec(rest);
        var href = link ? safeLinkHref(link[2]) : "";
        if (href) {
          // A link's words are plain text: nothing inside them is read as a mark or another link.
          out.push({ t: "link", href: href, c: [{ t: "text", v: link[1] }] });
          index += link[0].length;
          continue;
        }
      }
      if ((ch === "h" || ch === "H") && !/[A-Za-z0-9]/.test(before)) {
        var bare = MD_BARE_URL_RE.exec(rest);
        var address = bare ? bare[0].replace(/[.,;:!?)\]}*_]+$/, "") : "";
        if (address && safeLinkHref(address)) {
          out.push({ t: "link", href: address, c: [{ t: "text", v: address }] });
          index += address.length;
          continue;
        }
      }
      if (ch === "@" && !/[A-Za-z0-9_@/.]/.test(before)) {
        var mention = MD_MENTION_RE.exec(rest);
        var name = mention ? mention[1].replace(/[.:-]+$/, "") : "";
        if (name) {
          out.push({ t: "mention", v: "@" + name, name: name });
          index += name.length + 1;
          continue;
        }
      }
      mdPushText(out, ch);
      index += 1;
    }
    return out;
  }

  /**
   * A message as blocks: paragraphs, headings, lists, quotes and code. Single line breaks inside a
   * paragraph are kept, because chat messages are written that way.
   */
  function markdown(source, options) {
    var lines = text(source).replace(/\r\n?/g, "\n").split("\n");
    var blocks = [];
    var paragraph = [];
    function flush() {
      if (paragraph.length) blocks.push({ type: "p", inline: markdownInline(paragraph.join("\n")) });
      paragraph = [];
    }
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index];
      var fence = MD_FENCE_RE.exec(line);
      if (fence) {
        flush();
        var body = [];
        var closed = false;
        for (index += 1; index < lines.length; index++) {
          var end = /^ {0,3}(```+|~~~+)\s*$/.exec(lines[index]);
          if (end && end[1].charAt(0) === fence[1].charAt(0) && end[1].length >= fence[1].length) { closed = true; break; }
          body.push(lines[index]);
        }
        blocks.push({ type: "code", text: body.join("\n"), lang: fence[2] || "" });
        if (!closed) break;
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      if (options?.tables && line.includes("|") && lines[index + 1]?.includes("|")) {
        var cells = function (row) { return row.trim().replace(/^\||\|$/g, "").split("|").map(function (v) { return v.trim(); }); };
        var header = cells(line);
        var separators = cells(lines[index + 1]);
        if (header.length === separators.length && separators.every(function (v) { return /^:?-{3,}:?$/.test(v); })) {
          flush();
          var rows = [header];
          index++;
          while (lines[index + 1]?.includes("|") && !MD_FENCE_RE.test(lines[index + 1])) {
            var row = cells(lines[index + 1]);
            if (row.length !== header.length) break;
            rows.push(row);
            index++;
          }
          blocks.push({ type: "table", rows: rows.map(function (r) {
            return r.map(function (v) { return markdownInline(v); });
          }) });
          continue;
        }
      }
      var heading = MD_HEADING_RE.exec(line);
      if (heading) {
        flush();
        blocks.push({ type: "h", level: heading[1].length, inline: markdownInline(heading[2]) });
        continue;
      }
      var bullet = MD_BULLET_RE.exec(line);
      var ordered = bullet ? null : MD_ORDERED_RE.exec(line);
      if (bullet || ordered) {
        flush();
        var kind = bullet ? "ul" : "ol";
        var list = blocks[blocks.length - 1];
        if (!list || list.type !== kind || list.open !== index - 1) {
          list = { type: kind, items: [], open: index };
          if (ordered) list.start = Number(ordered[2]);
          blocks.push(list);
        }
        var indent = (bullet || ordered)[1].replace(/\t/g, "  ").length;
        var item = { depth: Math.min(3, Math.floor(indent / 2)), lines: [bullet ? bullet[2] : ordered[3]] };
        // A line indented under an item continues it.
        while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1]) &&
            !MD_BULLET_RE.test(lines[index + 1]) && !MD_ORDERED_RE.test(lines[index + 1])) {
          index += 1;
          item.lines.push(lines[index].trim());
        }
        list.items.push(item);
        list.open = index;
        continue;
      }
      var quote = MD_QUOTE_RE.exec(line);
      if (quote) {
        flush();
        var quoted = [quote[1]];
        while (index + 1 < lines.length && MD_QUOTE_RE.test(lines[index + 1])) {
          index += 1;
          quoted.push(MD_QUOTE_RE.exec(lines[index])[1]);
        }
        blocks.push({ type: "quote", inline: markdownInline(quoted.join("\n")) });
        continue;
      }
      paragraph.push(line);
    }
    flush();
    return blocks.map(function (block) {
      if (block.type !== "ul" && block.type !== "ol") return block;
      var clean = { type: block.type, items: block.items.map(function (entry) {
        return { depth: entry.depth, inline: markdownInline(entry.lines.join("\n")) };
      }) };
      if (block.type === "ol" && block.start > 1) clean.start = block.start;
      return clean;
    });
  }

  // Who wrote a message, as one of a few fixed tones. A harness keeps its tone everywhere, as in
  // `tt chat`; anyone else gets one of the spare tones from their id, the same one every time.
  var SENDER_TONES = { claude: "claude", codex: "codex", grok: "grok", agy: "agy", antigravity: "agy", opencode: "opencode", human: "human" };
  var SPARE_TONES = 3;

  function senderTone(member) {
    var id = memberId(member);
    if (!id) return "";
    var known = SENDER_TONES[splitId(id).kind.toLowerCase()];
    if (known) return known;
    var hash = 0;
    for (var index = 0; index < id.length; index++) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
    return "spare-" + (hash % SPARE_TONES + 1);
  }

  /** The tone of a harness named on its own, as a keeper's is: "" when it is not one of the known harnesses. */
  function harnessTone(harness) {
    return SENDER_TONES[text(harness).toLowerCase()] || "";
  }

  /** The tone of the member an @mention names in this room, "all" for everyone, or "" when it names nobody here. */
  function mentionTone(name, room) {
    var needle = text(name).toLowerCase();
    if (!needle) return "";
    if (isBroadcastSelector(needle)) return "all";
    var match = matchRoomMembers(needle, room);
    var agents = match && match.agents ? match.agents : [];
    if (!agents.length) return "";
    var tone = senderTone(agents[0]);
    for (var index = 1; index < agents.length; index++) if (senderTone(agents[index]) !== tone) return "all";
    return tone;
  }

  root.RoomsPortal = {
    markdown: markdown,
    preference: preference,
    setPreference: setPreference,
    saveState: saveState,
    loadState: loadState,
    clearState: clearState,
    listState: listState,
    formatRecoverySummary: formatRecoverySummary,
    formatRoomRecoverySummary: formatRoomRecoverySummary,
    safeLinkHref: safeLinkHref,
    senderTone: senderTone,
    harnessTone: harnessTone,
    mentionTone: mentionTone,
    bindComposerSend: bindComposerSend,
    sizeLabel: sizeLabel,
    fullMessageButton: fullMessageButton,
    parseChatInput: parseChatInput,
    resolveChatTargets: resolveChatTargets,
    memberMentionName: memberMentionName,
    addLeadingMention: addLeadingMention,
    portalChatCommands: portalChatCommands,
    getChatCompletions: getChatCompletions,
    connect: connect,
    keeperOpenMenu: keeperOpenMenu,
    keeperOpenPicker: keeperOpenPicker,
    serverKeeperInfo: serverKeeperInfo,
    serverKeeperLine: serverKeeperLine,
    keeperMark: keeperMark,
    hasKeeperNameDraft: hasKeeperNameDraft,
    actions: actions,
    act: act,
    reserveAction: reserveAction,
    themes: themes,
    activeTheme: activeTheme,
    busyReason: busyReason,
    dismissRetry: dismissRetry,
    switchTheme: switchTheme,
    takeHandoff: takeHandoff,
    managementActions: managementActions,
    memberInviteMenu: memberInviteMenu,
    memberInvitePicker: memberInvitePicker,
    newRequestId: newRequestId,
    memberLabel: memberLabel,
    memberLabelAcrossRooms: memberLabelAcrossRooms,
    memberDetail: memberDetail,
    workerLabel: workerLabel,
    workerLabelAcrossRooms: workerLabelAcrossRooms,
    needText: needText,
    mergeMessages: mergeMessages,
    mergeTraffic: mergeTraffic,
    applySnapshot: applySnapshot,
    applyEvent: applyEvent,
    emptyState: emptyState,
    readOffer: readOffer
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
