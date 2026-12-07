/*
 * Orrery theme. Keepers are fairy-ring orbits, rooms are domed caps on their
 * keeper's orbit, and a room opens into its members around a core with a
 * spoke to the stick holder. Every label comes from the shared client
 * (/portal.js): members are named by harness, full ids stay in tooltips.
 *
 * Plain browser script: no modules, no build step, no network beyond the
 * portal, nothing stored. Data is written with textContent and
 * createElement / createElementNS only.
 */
(function (root) {
  "use strict";

  // ── Constants ─────────────────────────────────────────────────────────
  var KNOWN_AGENT_STATES = { working: true, idle: true, stick: true, held: true, lost: true };
  var KNOWN_ROOM_STATES = { open: true, down: true, moving: true };
  // Each need kind's tag and class. Any other kind shows "unknown", with the shared client's sentence.
  var NEED_KINDS = {
    blocker: { tag: "blocker", cls: "blocker" },
    held_worker: { tag: "held", cls: "held" },
    reconfirm: { tag: "reconfirm", cls: "reconfirm" },
    lost_agent: { tag: "lost", cls: "lost" },
    long_tool: { tag: "long tool", cls: "long-tool" },
    queued_input: { tag: "waiting input", cls: "queued-input" }
  };
  var UNKNOWN_NEED = { tag: "unknown", cls: "unknown" };
  var ACTION_LABELS = {
    "blocker.answer": "Answer",
    "blocker.confirm": "Keep",
    "goal.confirm": "Keep",
    "goal.close": "Close goal",
    "room.message": "Send",
    "keeper.message": "Send",
    "keeper.assign": "Assign",
    "worker.resume": "Resume",
    "worker.restart": "Restart…",
    "room.up": "Bring room up",
    "worker.pause": "Pause…",
    "worker.stop": "Stop…",
    "worker.remove": "Remove…",
    "worker.interrupt": "Interrupt…"
  };
  // The catalogue's own "confirm" decides; this list only adds caution, never removes it.
  var ALWAYS_CONFIRM = {
    "room.up": true, "worker.restart": true, "worker.pause": true, "worker.stop": true, "worker.remove": true, "worker.interrupt": true
  };
  // Actions that need words from the operator open an inline field instead of acting on one click.
  var NEEDS_TEXT = { "blocker.answer": true, "goal.close": true };
  var GOAL_OUTCOMES = ["done", "failed", "withdrawn"];
  var STALE_TEXT = { folder_missing: "folder missing", room_missing: "no open room" };
  var ACTIONS_LATER = "Actions arrive with the next portal update";
  var SEND_LATER = "Sending arrives with the next portal update";
  var HELD_TEXT = "Held: the recipient cannot take it right now";
  var REFUSED_TEXT = "Refused: the recipient could not be reached";
  var RETRY_EXPIRED_TEXT = "Not sent again. Check the conversation before sending it once more.";
  // What an accepted message did. A room message is posted to the room whatever its delivery says.
  var POSTED_TEXT = { queued: "Posted · waiting for delivery", held: "Posted · delivery held" };
  var COMPOSE_MOVED_TEXT = "The recipient changed while you were typing. Check \"To\" before you go on.";
  var POSTED_UNWOKEN_TEXT = "Posted · recipient not woken";
  var POSTED_UNKNOWN_TEXT = "Not confirmed: check the room before sending again";
  var POSTED_NOBODY_WOKEN_TEXT = "Posted · no recipient was woken";
  // A private keeper message went out only when it was queued or delivered.
  var KEEPER_SENT_TEXT = { queued: "Sent · waiting for delivery" };
  var KEEPER_REFUSED_TEXT = "Not sent: the keeper could not be reached";
  var KEEPER_HELD_TEXT = "Not confirmed: check the conversation before sending again";
  var DELIVERY_WORDS = { queued: true, delivered: true, held: true, refused: true };
  var KEEPER_TALK_LATER = "The conversation with this keeper appears here once the portal supports it.";
  var KEEPER_TALK_LOADING = "Reading the conversation…";
  var KEEPER_TALK_FAILED = "The conversation could not be read.";
  var KEEPER_TALK_EMPTY = "No messages with this keeper yet.";
  var UNASSIGNED = "unassigned";

  // Room orbs and fleet spacing at full size.
  var ORB_D = 78;
  var ORB_GAP = 40;
  var LABEL_H = 24;
  // Leave each row a caption lane below its lowest possible room label.
  var CAPTION_H = 30;
  var MIN_SCALE = 0.5;
  // Member satellites in the focus layer.
  var SAT_D = 72;
  var SAT_SPACING = 132;

  // ── Pure layout (exported for tests) ─────────────────────────────────
  function polar(cx, cy, r, deg) {
    var rad = (deg - 90) * Math.PI / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function ringCapacity(r, spacing) {
    if (!(r > 0)) return 1;
    return Math.max(1, Math.floor(2 * Math.PI * r / spacing));
  }

  /** Concentric rings from the outside in, each as full as it can be. The centre stays free for the keeper's name. */
  function ringsFor(count, outer, spacing) {
    var rings = [];
    var left = count;
    var r = outer;
    var inner = Math.max(spacing * 0.9, outer * 0.38);
    do {
      var take = Math.min(ringCapacity(r, spacing), left);
      if (take > 0) rings.push({ r: Math.max(0, r), n: take });
      left -= take;
      r -= spacing;
    } while (left > 0 && r >= inner);
    return { rings: rings, overflow: left };
  }

  function neededRadius(count, spacing, minR) {
    if (count <= 0) return minR;
    for (var r = minR; r < 6000; r += 4) {
      if (ringsFor(count, r, spacing).overflow === 0) return r;
    }
    return 6000;
  }

  /** Splits the stage into rows of cells sized by what each orbit needs and keeps the split that fits best. */
  function packOrbits(needs, width, height, pad) {
    var n = needs.length;
    var best = null;
    for (var rows = 1; rows <= n; rows++) {
      var perRow = Math.ceil(n / rows);
      var rowList = [];
      for (var start = 0; start < n; start += perRow) {
        var row = [];
        for (var index = start; index < Math.min(n, start + perRow); index++) row.push(index);
        rowList.push(row);
      }
      var rowWeights = rowList.map(function (items) {
        return Math.max.apply(null, items.map(function (i) { return needs[i] + pad; }));
      });
      var sumRows = rowWeights.reduce(function (a, b) { return a + b; }, 0);
      var cells = new Array(n);
      var y = 0;
      var score = Infinity;
      var spare = 0;
      for (var j = 0; j < rowList.length; j++) {
        var h = height * rowWeights[j] / sumRows;
        var sumW = rowList[j].reduce(function (a, i) { return a + needs[i] + pad; }, 0);
        var x = 0;
        for (var k = 0; k < rowList[j].length; k++) {
          var i2 = rowList[j][k];
          var w = width * (needs[i2] + pad) / sumW;
          var orbitH = Math.max(0, h - CAPTION_H);
          var radius = Math.min(w, orbitH) / 2 - pad;
          cells[i2] = { cx: x + w / 2, cy: y + orbitH / 2, R: radius, w: w };
          score = Math.min(score, radius / needs[i2]);
          spare += Math.min(radius / needs[i2], 3);
          x += w;
        }
        y += h;
      }
      if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && spare > best.spare)) {
        best = { cells: cells, score: score, spare: spare };
      }
    }
    return best;
  }

  /**
   * Places orbits and their rooms inside a width x height stage.
   * orbits: [{ id, count }]. Returns positions relative to the stage's top left.
   */
  function computeFleetLayout(orbits, width, height) {
    var W = Math.max(0, Number(width) || 0);
    var H = Math.max(0, Number(height) || 0);
    var list = Array.isArray(orbits) ? orbits : [];
    if (list.length === 0) return { scale: 1, orbD: ORB_D, spacing: ORB_D + ORB_GAP, orbits: [] };
    var chosen = null;
    for (var step = 0; step <= 5; step++) {
      var scale = 1 - step * 0.1;
      var D = ORB_D * scale;
      var S = D + ORB_GAP * scale;
      var pad = D / 2 + LABEL_H;
      var minR = Math.max(S * 0.75, 56 * scale);
      var needs = list.map(function (orbit) { return neededRadius(Math.max(0, orbit.count | 0), S, minR); });
      var packed = packOrbits(needs, W, H, pad);
      chosen = { scale: scale, D: D, S: S, needs: needs, packed: packed };
      if (packed.score >= 1 || scale <= MIN_SCALE + 1e-9) break;
    }
    var result = { scale: chosen.scale, orbD: chosen.D, spacing: chosen.S, orbits: [] };
    list.forEach(function (orbit, index) {
      var cell = chosen.packed.cells[index];
      var count = Math.max(0, orbit.count | 0);
      var r = Math.max(0, Math.min(cell.R, chosen.needs[index] * 1.15));
      var placed = ringsFor(count, r, chosen.S);
      if (placed.overflow > 0 && placed.rings.length > 0) placed.rings[placed.rings.length - 1].n += placed.overflow;
      var rooms = [];
      placed.rings.forEach(function (ring, ringIndex) {
        var startDeg = ring.n === 1 ? (ringIndex === 0 ? 0 : 180) : -180 / ring.n + (ringIndex % 2 ? 180 / ring.n : 0);
        for (var j = 0; j < ring.n; j++) {
          var point = polar(cell.cx, cell.cy, ring.r, startDeg + 360 * j / ring.n);
          rooms.push({ x: point.x, y: point.y });
        }
      });
      var captionTop = rooms.reduce(function (bottom, room) {
        return Math.max(bottom, room.y - cell.cy + chosen.D / 2 + LABEL_H);
      }, r + 6);
      result.orbits.push({ id: orbit.id, x: cell.cx, y: cell.cy, r: r, rooms: rooms,
        captionTop: captionTop, captionWidth: Math.max(0, Math.min(170, cell.w - 12)) });
    });
    return result;
  }

  /** The room core and its member satellites inside a width x height area. */
  function computeFocusLayout(count, width, height) {
    var W = Math.max(0, Number(width) || 0);
    var H = Math.max(0, Number(height) || 0);
    var n = Math.max(0, count | 0);
    var cx = W / 2;
    var cy = H / 2;
    var limit = Math.max(0, Math.min(W / 2 - 90, H / 2 - 70));
    var r = Math.min(limit, Math.max(Math.min(110, limit), Math.min(210, (W - 220) / 2, (H - 160) / 2)));
    if (!(r >= 0)) r = 0;
    var spacing = n > 0 ? 2 * Math.PI * r / n : SAT_SPACING;
    var scale = Math.max(0.55, Math.min(1, spacing / SAT_SPACING));
    var members = [];
    var startDeg = n === 1 ? 0 : n === 2 ? -52 : n === 3 ? -32 : -45;
    for (var i = 0; i < n; i++) {
      var point = polar(cx, cy, r, startDeg + 360 * i / n);
      members.push({ x: point.x, y: point.y });
    }
    return { cx: cx, cy: cy, r: r, satD: SAT_D * scale, scale: scale, members: members };
  }

  /** Orbits in snapshot order: each keeper, any alias a room names that is not a known keeper, then unassigned rooms. */
  function fleetOrbits(rooms, keepers) {
    var orbits = [];
    var byAlias = new Map();
    (keepers || []).forEach(function (keeper) {
      if (!keeper || typeof keeper.alias !== "string" || byAlias.has(keeper.alias)) return;
      var orbit = { id: "keeper:" + keeper.alias, alias: keeper.alias, keeper: keeper, rooms: [] };
      byAlias.set(keeper.alias, orbit);
      orbits.push(orbit);
    });
    var unassigned = { id: UNASSIGNED, alias: null, keeper: null, rooms: [] };
    (rooms || []).forEach(function (room) {
      if (!room) return;
      var alias = typeof room.keeper === "string" && room.keeper ? room.keeper : null;
      if (!alias) { unassigned.rooms.push(room); return; }
      if (!byAlias.has(alias)) {
        var orbit = { id: "keeper:" + alias, alias: alias, keeper: null, rooms: [] };
        byAlias.set(alias, orbit);
        orbits.push(orbit);
      }
      byAlias.get(alias).rooms.push(room);
    });
    if (unassigned.rooms.length > 0) orbits.push(unassigned);
    return orbits;
  }

  root.RoomsOrrery = {
    computeFleetLayout: computeFleetLayout,
    computeFocusLayout: computeFocusLayout,
    fleetOrbits: fleetOrbits
  };

  var doc = root.document;
  var Portal = root.RoomsPortal;
  if (!doc || !Portal) return;

  // ── Page elements ─────────────────────────────────────────────────────
  function byId(id) { return doc.getElementById(id); }
  var body = doc.body;
  var stageEl = byId("stage");
  var stageEmpty = byId("stage-empty");
  var stageEmptyTitle = byId("stage-empty-title");
  var stageEmptyDetail = byId("stage-empty-detail");
  var focusLayer = byId("focus-layer");
  var statusEl = byId("status");
  var themeSwitchEl = byId("theme-switch");
  var backBtn = byId("back-btn");
  var dockEl = byId("needs");
  var beaconEl = byId("needs-beacon");
  var needsHeading = byId("needs-heading");
  var needsReason = byId("needs-reason");
  var needsList = byId("needs-list");
  var sheetEl = byId("sheet");
  var sheetTitle = byId("sheet-title");
  var sheetSub = byId("sheet-sub");
  var sheetBody = byId("sheet-body");
  var sheetGoals = byId("sheet-goals");
  var sheetActions = byId("sheet-actions");
  var sheetClose = byId("sheet-close");
  var composeForm = byId("compose");
  var composeTarget = byId("compose-target");
  var composeBody = byId("compose-body");
  var composeSend = byId("compose-send");
  var composeReason = byId("compose-reason");
  // The SVG namespace, read from the inline glyph so no address appears in this file.
  var glyph = byId("brand-glyph");
  var SVG_NS = glyph && glyph.namespaceURI;

  var data = Portal.emptyState();
  var ui = {
    manage: null,
    managementNotice: "",
    managementViews: new Map(),
    archiveOpen: false,
    archiveViews: new Map(),
    inviteRoom: null,
    inviteViews: new Map(),
    keeperOpen: false,
    keeperOpenView: {},
    phase: "connecting",
    detail: "",
    loaded: false,
    handoff: typeof Portal.takeHandoff === "function" ? Portal.takeHandoff() : null,
    handoffApplied: false,
    themeError: "",
    roomId: null,
    keeperAlias: null,
    memberId: null,
    // The "To" choice of each view ("room:<id>" or "keeper:<alias>"), and the draft key shown in the compose box.
    targets: new Map(),
    composeShown: null,
    // The box changed recipient under the operator's hands and has not been touched since.
    composeMoved: false,
    // Intents in flight or waiting to be tried again, and the last word about each, by intent key.
    intents: new Map(),
    notes: new Map(),
    // Notes that only report what a finished send did; typing or sending again clears them.
    passing: new Set(),
    // The keeper conversation the sheet has open, and how reading it went ("loading", "loaded", "failed").
    keeperThread: null,
    keeperThreadState: null,
    keeperThreadTicket: 0,
    renderDeferred: false,
    keeperChoice: null,
    actionError: "",
    // The open inline field ("blocker:<id>" or "goal:<id>") and what has been typed into each.
    field: null,
    drafts: new Map(),
    messageErrors: new Map(),
    messagesLoaded: new Set(),
    openGoals: new Set(),
    roomThread: null,
    dragging: false,
    layout: null,
    area: null
  };

  // ── Small helpers ─────────────────────────────────────────────────────
  function el(tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    var node = doc.createElementNS(SVG_NS, tag);
    for (var key in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, key)) node.setAttribute(key, String(attrs[key]));
    }
    return node;
  }

  function px(value) { return Math.round(value * 10) / 10 + "px"; }

  function place(node, x, y) {
    node.style.setProperty("left", px(x));
    node.style.setProperty("top", px(y));
  }

  /** A main label, with the full id only as a tooltip. */
  function labelled(node, label, detail) {
    node.textContent = label;
    if (detail && detail !== label) node.title = detail;
    return node;
  }

  function str(value) { return typeof value === "string" ? value : ""; }
  function list(value) { return Array.isArray(value) ? value : []; }

  function agentState(agent) {
    var state = agent && agent.state;
    return typeof state === "string" && KNOWN_AGENT_STATES[state] ? state : "unknown";
  }

  function roomState(room) {
    var state = room && room.state;
    return typeof state === "string" && KNOWN_ROOM_STATES[state] ? state : "unknown";
  }

  function plural(count, one, many) { return count + " " + (count === 1 ? one : many); }

  function ago(iso, now) {
    var at = Date.parse(str(iso));
    if (!isFinite(at)) return "";
    var seconds = Math.max(0, Math.floor(((now || Date.now()) - at) / 1000));
    // Under a minute the age is in seconds, so a new wait does not read "0m".
    if (seconds < 60) return seconds + "s";
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "m";
    if (minutes < 60 * 24) return Math.floor(minutes / 60) + "h";
    return Math.floor(minutes / (60 * 24)) + "d";
  }

  function clock(iso) {
    var at = new Date(str(iso));
    if (!isFinite(at.getTime())) return "";
    var hours = String(at.getHours());
    var minutes = String(at.getMinutes());
    return (hours.length < 2 ? "0" + hours : hours) + ":" + (minutes.length < 2 ? "0" + minutes : minutes);
  }

  function staleText(hold) {
    if (!hold || !hold.stale) return "";
    if (hold.stale === "held_across_restarts") {
      return "stale: held across " + plural(Number(hold.boots_held) || 0, "restart", "restarts");
    }
    return "stale: " + (STALE_TEXT[hold.stale] || "unknown");
  }

  /** One short line for a satellite or a list row. */
  function holdSummary(hold) {
    if (!hold) return "";
    if (hold.folder_missing) return "folder missing";
    if (hold.stale) return staleText(hold);
    return hold.reason ? "held: " + hold.reason : "held";
  }

  /** Every fact about a hold, for the detail view. */
  function holdLines(hold) {
    if (!hold) return [];
    var lines = [];
    if (hold.reason) lines.push({ text: "Held: " + hold.reason, cls: "is-held" });
    if (hold.folder_missing) lines.push({ text: "Folder missing: the worker's folder is gone, so it cannot run.", cls: "is-folder-missing" });
    if (hold.stale) lines.push({ text: "Stale: " + staleText(hold).replace(/^stale: /, ""), cls: "is-held" });
    if (!lines.length) lines.push({ text: "Held", cls: "is-held" });
    return lines;
  }

  function queuedOf(agent) {
    var queued = agent && agent.queued;
    if (!queued || typeof queued.count !== "number" || !(queued.count > 0)) return null;
    return queued;
  }

  function queuedText(queued) {
    var age = ago(queued.oldest_at);
    return queued.count + " waiting" + (age ? " · oldest " + age : "");
  }

  function roomsList() { return Array.from(data.rooms.values()); }
  function keepersList() { return Array.from(data.keepers.values()); }
  function workersList() { return Array.from(data.workers.values()); }
  function roomById(id) { return id ? data.rooms.get(id) || null : null; }

  function roomCounts(room) {
    var agents = list(room.agents);
    var counts = room.counts || {};
    var count = function (key, fallback) { return typeof counts[key] === "number" ? counts[key] : fallback(); };
    return {
      agents: agents.length,
      working: count("working", function () {
        return agents.filter(function (a) { return a.state === "working" || a.state === "stick"; }).length;
      }),
      held: count("held", function () { return agents.filter(function (a) { return a.state === "held"; }).length; }),
      lost: count("lost", function () { return agents.filter(function (a) { return a.state === "lost"; }).length; }),
      folderMissing: count("folder_missing", function () { return 0; }),
      blockers: count("open_blockers", function () { return list(room.blockers).length; })
    };
  }

  function stickHolder(room) {
    var agents = list(room.agents);
    var holderId = str(room.stick_holder);
    for (var i = 0; i < agents.length; i++) if (holderId && agents[i].id === holderId) return agents[i];
    for (var j = 0; j < agents.length; j++) if (agentState(agents[j]) === "stick") return agents[j];
    return null;
  }

  /** Workers routed to a room that are not (yet) members, and cannot run. */
  function strayHeldWorkers(room) {
    return workersList().filter(function (worker) {
      return worker && worker.room_id === room.id && !worker.agent_id && worker.hold;
    });
  }

  function workerFor(agent) {
    return agent && agent.worker_id ? data.workers.get(agent.worker_id) || null : null;
  }

  function needFor(kind, subjectId) {
    var needs = list(data.needs);
    for (var i = 0; i < needs.length; i++) {
      if (needs[i] && needs[i].kind === kind && needs[i].subject_id === subjectId) return needs[i];
    }
    return null;
  }

  // ── Actions (wired once the portal has them) ──────────────────────────
  // RoomsPortal.actions() lists { name, confirm } already limited to this theme's manifest;
  // RoomsPortal.act(name, args, { confirmed }) answers { ok: true, result } or { ok: false, code, message }.
  function actionsReady() { return typeof Portal.act === "function" && typeof Portal.actions === "function"; }

  /** Whether the portal offers this theme any action at all. A client that can act but is offered nothing is read-only. */
  function actionsOffered() {
    if (!actionsReady()) return false;
    try { return list(Portal.actions()).length > 0; } catch (error) { return false; }
  }

  function catalogueEntry(name) {
    if (!actionsReady()) return null;
    var entries;
    try { entries = list(Portal.actions()); } catch (error) { return null; }
    for (var i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].name === name) return entries[i];
    }
    return null;
  }

  function actionAvailable(name) { return Boolean(catalogueEntry(name)); }

  function actionNeedsConfirm(name) {
    var entry = catalogueEntry(name);
    return Boolean((entry && entry.confirm === true) || ALWAYS_CONFIRM[name]);
  }

  function actionLabel(name) { return ACTION_LABELS[name] || name; }

  // One argument builder per action, from the object at hand.
  function blockerAnswerArgs(roomId, blockerId, body) { return { room_id: roomId, blocker_id: blockerId, body: body }; }
  function blockerConfirmArgs(roomId, blockerId) { return { room_id: roomId, blocker_id: blockerId }; }
  function roomMessageArgs(roomId, body, toAgentId) {
    var args = { room_id: roomId, body: body };
    if (toAgentId) args.to_agent_id = toAgentId;
    return args;
  }
  function keeperMessageArgs(alias, body) { return { alias: alias, body: body }; }
  function keeperAssignArgs(roomId, alias) { return { room_id: roomId, alias: alias || null }; }
  function goalConfirmArgs(roomId, goalId) { return { room_id: roomId, goal_id: goalId }; }
  function goalCloseArgs(roomId, goalId, status, evidence) {
    return { room_id: roomId, goal_id: goalId, status: status, evidence: evidence };
  }
  function workerArgs(workerId) { return { worker_id: workerId }; }

  var WORKER_NEED_KINDS = { held_worker: true, long_tool: true, queued_input: true };

  /** Arguments for a one-click action named by a need, or null when the need does not say enough. */
  function needArgs(need, name) {
    var subject = str(need.subject_id);
    if (!subject) return null;
    if (name === "room.up") return need.room_id && need.kind === "held_worker"
      ? { room_id: need.room_id, worker_id: subject } : null;
    if (name === "worker.remove") return null; // Removal needs an exact room and a stopped worker menu.
    if (name.indexOf("worker.") === 0) return WORKER_NEED_KINDS[need.kind] ? workerArgs(subject) : null;
    if (name === "goal.confirm") return need.room_id ? goalConfirmArgs(need.room_id, subject) : null;
    if (name === "blocker.confirm") return need.room_id ? blockerConfirmArgs(need.room_id, subject) : null;
    return null;
  }

  // What identifies an intent: the action and the thing it acts on, never the words sent.
  var INTENT_FIELDS = {
    "blocker.answer": ["room_id", "blocker_id"],
    "blocker.confirm": ["room_id", "blocker_id"],
    "room.message": ["room_id", "to_agent_id"],
    "keeper.message": ["alias"],
    "keeper.assign": ["room_id"],
    "goal.confirm": ["room_id", "goal_id"],
    "goal.close": ["room_id", "goal_id"]
  };

  function intentKey(name, args) {
    var fields = INTENT_FIELDS[name] || (name.indexOf("worker.") === 0 ? ["worker_id"] : Object.keys(args || {}).sort());
    var key = name + "|" + fields.map(function (field) {
      var value = args ? args[field] : null;
      return value === null || value === undefined ? "" : String(value);
    }).join("|");
    // A keeper is the inbox behind its alias: another inbox under the same alias is another subject.
    return name === "keeper.message" ? key + "|" + keeperInbox(args && args.alias) : key;
  }

  /** The portal's opaque mark for the inbox now registered under an alias, or "" when it gives none. */
  function keeperInbox(alias) {
    var keeper = alias ? data.keepers.get(alias) : null;
    return keeper && typeof keeper.inbox === "string" ? keeper.inbox : "";
  }

  /** A private message can be sent only to a keeper whose inbox the portal identifies. */
  function canSend(planned) {
    if (!planned || !actionAvailable(planned.name)) return false;
    return planned.name !== "keeper.message" || keeperInbox(planned.args.alias) !== "";
  }

  function sameArgs(a, b) {
    var keys = Object.keys(a || {}).sort();
    if (keys.join("|") !== Object.keys(b || {}).sort().join("|")) return false;
    return keys.every(function (key) { return a[key] === b[key]; });
  }

  /** The stored request that "Try again" would repeat: only one for exactly these arguments. */
  function retryFor(name, args) {
    var intent = intentOf(name, args);
    return intent && !intent.pending && intent.requestId && sameArgs(intent.args, args) ? intent : null;
  }

  var UNKNOWN_OUTCOME = "Try again repeats exactly that request. A changed one is sent as new.";

  /** The intent in flight, or waiting to be tried again, for this action and subject. */
  function intentOf(name, args) { return args ? ui.intents.get(intentKey(name, args)) || null : null; }

  function noteFor(name, args) { return args ? ui.notes.get(intentKey(name, args)) || "" : ""; }

  function setNote(key, text) {
    if (text) ui.notes.set(key, text); else ui.notes.delete(key);
    ui.passing.delete(key);
    // A message's outcome is shown by its compose box; the needs dock speaks only for other actions.
    var composed = key.indexOf("room.message|") === 0 || key.indexOf("keeper.message|") === 0;
    if (!composed) ui.actionError = text || "";
  }

  /** A short line about what a finished send did. It is not a warning, so the dock does not repeat it. */
  function setPassingNote(key, text) {
    setNote(key, "");
    if (!text) return;
    ui.notes.set(key, text);
    ui.passing.add(key);
  }

  /** Clears a passing line for this action and subject, if that is what its note is. */
  function clearPassingNote(name, args) {
    var key = args ? intentKey(name, args) : null;
    if (!key || !ui.passing.has(key)) return;
    ui.passing.delete(key);
    ui.notes.delete(key);
  }

  /**
   * What an accepted answer means. A room message was posted to the room for
   * every delivery status; the status only says whether anyone was woken. A
   * private keeper message went out only when queued or delivered: refused
   * did not go out, and held is unconfirmed. Neither of those is offered
   * again under its old id. sent says whether the draft may be cleared.
   */
  function acceptedOutcome(name, args, result) {
    var delivery = result ? result.delivery_status : undefined;
    if (name === "room.message") {
      // Posted means the portal named the room event. Without one the answer proves nothing: the words stay.
      if (!result || typeof result.event_seq !== "number") return { sent: false, note: POSTED_UNKNOWN_TEXT, passing: false };
      var posted = delivery === "refused" ? (args && args.to_agent_id ? POSTED_UNWOKEN_TEXT : POSTED_NOBODY_WOKEN_TEXT) :
        POSTED_TEXT[delivery] || "Posted";
      return { sent: true, note: posted, passing: true };
    }
    if (name === "keeper.message") {
      if (delivery === "refused") return { sent: false, note: KEEPER_REFUSED_TEXT, passing: false };
      if (delivery === "held") return { sent: false, note: KEEPER_HELD_TEXT, passing: false };
      return { sent: true, note: KEEPER_SENT_TEXT[delivery] || "Sent", passing: true };
    }
    if (delivery === "held") return { sent: false, note: HELD_TEXT, passing: false };
    if (delivery === "refused") return { sent: false, note: REFUSED_TEXT, passing: false };
    return { sent: true, note: "", passing: false };
  }

  function shortLabel(name) { return actionLabel(name).replace(/…$/, ""); }

  /**
   * Runs an action once per intent. While it is in flight every control for
   * the same intent renders disabled. An answer that may be retried keeps its
   * request id, and "Try again" repeats it only while the arguments on screen
   * are exactly the ones that were sent; anything else is a new request. A sent
   * message is never echoed here: it arrives on the stream. onSent runs only
   * when the action took effect, with the arguments that were sent.
   */
  function requestAction(name, args, onSent) {
    if (!actionAvailable(name) || !args) return;
    var key = intentKey(name, args);
    var stored = ui.intents.get(key) || null;
    if (stored && stored.pending) return;
    var retrying = Boolean(retryFor(name, args));
    var sendArgs = args;
    var confirmed = retrying ? stored.confirmed : false;
    if (!retrying && actionNeedsConfirm(name)) {
      if (typeof root.confirm !== "function" || !root.confirm(shortLabel(name) + "?")) return;
      confirmed = true;
    }
    var intent = { pending: true, args: sendArgs, confirmed: confirmed, requestId: retrying ? stored.requestId : null };
    ui.intents.set(key, intent);
    setNote(key, "");
    render();
    var options = { confirmed: confirmed };
    if (intent.requestId) options.requestId = intent.requestId;
    var keepForRetry = function (requestId, text) {
      ui.intents.set(key, { pending: false, args: sendArgs, confirmed: confirmed, requestId: requestId });
      setNote(key, text);
    };
    Promise.resolve()
      .then(function () { return Portal.act(name, sendArgs, options); })
      .then(function (answer) {
        answer = answer || {};
        var why = str(answer.message) || str(answer.code) || "no answer";
        if (answer.code === "theme_changed") {
          ui.intents.delete(key);
          return;
        }
        if (answer.ok === true) {
          // A definite answer ends the intent: nothing about it is offered again.
          ui.intents.delete(key);
          var outcome = acceptedOutcome(name, sendArgs, answer.result);
          if (outcome.passing) setPassingNote(key, outcome.note);
          else setNote(key, outcome.note);
          if (outcome.sent && onSent) onSent(sendArgs);
          return;
        }
        var requestId = str(answer.request_id) || intent.requestId;
        if (answer.retry === true && requestId) {
          keepForRetry(requestId, "It is not known whether this went through (" + why + "). " + UNKNOWN_OUTCOME);
          return;
        }
        ui.intents.delete(key);
        setNote(key, answer.code === "retry_expired" ? RETRY_EXPIRED_TEXT : shortLabel(name) + " failed: " + why);
      })
      .catch(function (error) {
        var why = str(error && error.message) || "unknown error";
        // Whether it was sent is unknown; a known request id may still be tried again.
        if (intent.requestId) keepForRetry(intent.requestId, "It is not known whether this went through (" + why + "). " + UNKNOWN_OUTCOME);
        else {
          ui.intents.delete(key);
          setNote(key, shortLabel(name) + " failed: " + why);
        }
      })
      .then(function () { render(); });
  }

  /** Shows an intent's state on its control: disabled while in flight, "Try again" when it may be retried. */
  function showIntent(button, name, args, idleLabel) {
    var intent = intentOf(name, args);
    button.textContent = idleLabel;
    button.removeAttribute("aria-busy");
    if (intent && intent.pending) {
      button.disabled = true;
      button.textContent = "Sending…";
      button.setAttribute("aria-busy", "true");
    } else if (retryFor(name, args)) {
      button.disabled = false;
      button.textContent = "Try again";
    }
    var note = noteFor(name, args);
    if (note) button.title = note;
    return button;
  }

  function disable(button, reason) {
    button.disabled = true;
    button.title = reason || ACTIONS_LATER;
    return button;
  }

  /** A button for a one-click action, or one that opens the inline field for an action that needs words. */
  function actionButton(name, args, primary, openField) {
    var button = el("button", "pill-btn" + (primary ? " is-primary" : ""), actionLabel(name));
    button.type = "button";
    button.setAttribute("data-action", name);
    if (!actionAvailable(name)) return disable(button);
    if (NEEDS_TEXT[name]) {
      if (!openField) return disable(button, "Open the room to write it");
      button.addEventListener("click", openField);
      return button;
    }
    if (!args) return disable(button, "This entry does not say which item to act on");
    showIntent(button, name, args, actionLabel(name));
    button.addEventListener("click", function () { requestAction(name, args); });
    return button;
  }

  /** Opens the room sheet with the inline field for a blocker answer or a goal closure, and focuses it. */
  function openField(kind, roomId, itemId) {
    var key = kind + ":" + itemId;
    if (ui.roomId !== roomId) openRoom(roomId);
    ui.field = key;
    if (kind === "goal") ui.openGoals.add(roomId);
    render();
    focusKey("field:" + key);
  }

  // ── Navigation ────────────────────────────────────────────────────────
  function openRoom(roomId) {
    closeManagement();
    ui.inviteRoom = null;
    ui.roomId = roomId;
    ui.keeperAlias = null;
    var target = str(ui.targets.get("room:" + roomId));
    ui.memberId = target.indexOf("member:") === 0 ? target.slice(7) : null;
    ui.keeperChoice = null;
    ui.field = null;
    render();
    if (!ui.messagesLoaded.has(roomId)) {
      portal.loadMessages(roomId).then(function () {
        ui.messagesLoaded.add(roomId);
        ui.messageErrors.delete(roomId);
        scheduleRender();
      }).catch(function (error) {
        ui.messageErrors.set(roomId, str(error && error.message) || "unknown error");
        scheduleRender();
      });
    }
    focusKey("back");
  }

  function openKeeper(alias) {
    closeManagement();
    ui.inviteRoom = null;
    var from = ui.roomId;
    ui.roomId = null;
    ui.keeperAlias = alias;
    ui.memberId = null;
    ui.field = null;
    render();
    focusKey(from ? "back" : "sheet-close");
  }

  function closeAll() {
    closeManagement();
    ui.inviteRoom = null;
    var returnKey = ui.roomId ? "room:" + ui.roomId : ui.keeperAlias ? "orbit:" + ui.keeperAlias : null;
    ui.roomId = null;
    ui.keeperAlias = null;
    ui.memberId = null;
    ui.field = null;
    render();
    if (returnKey) focusKey(returnKey);
  }

  function selectMember(memberId) {
    ui.memberId = ui.memberId === memberId ? null : memberId;
    if (ui.roomId) ui.targets.set("room:" + ui.roomId, ui.memberId ? "member:" + ui.memberId : "room");
    render();
  }

  // ── Focus keeping across re-renders ──────────────────────────────────
  var keyed = new Map();

  function keep(node, key) {
    node.setAttribute("data-key", key);
    keyed.set(key, node);
    return node;
  }

  function activeKey() {
    var active = doc.activeElement;
    return active && typeof active.getAttribute === "function" ? active.getAttribute("data-key") : null;
  }

  /** Where the operator is typing in the focused field, so a redraw that rebuilds the field does not move it. */
  function activeCaret() {
    var active = doc.activeElement;
    if (!active || typeof active.selectionStart !== "number" || typeof active.selectionEnd !== "number") return null;
    return { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection || "none", scroll: active.scrollTop || 0 };
  }

  /** Puts the caret back in the rebuilt field, if it still holds the same words. */
  function restoreCaret(key, caret) {
    var node = key ? keyed.get(key) : null;
    if (!caret || !node || typeof node.setSelectionRange !== "function") return;
    var length = String(node.value || "").length;
    if (caret.end > length) return;
    try { node.setSelectionRange(caret.start, caret.end, caret.direction); } catch (error) { return; }
    node.scrollTop = caret.scroll;
  }

  function focusKey(key) {
    var node = key ? keyed.get(key) : null;
    if (node && typeof node.focus === "function") node.focus();
  }

  // ── Rendering ─────────────────────────────────────────────────────────
  var renderQueued = false;
  function scheduleRender() {
    if (typeof root.requestAnimationFrame !== "function") { render(); return; }
    if (renderQueued) return;
    renderQueued = true;
    root.requestAnimationFrame(function () { renderQueued = false; render(); });
  }

  function viewport() {
    return { w: Number(root.innerWidth) || 1280, h: Number(root.innerHeight) || 800 };
  }

  function sheetOpen() { return Boolean(ui.roomId || ui.keeperAlias); }

  function freeArea() {
    var view = viewport();
    var top = 70;
    var sheetW = sheetOpen() && view.w >= 900 ? 484 : 0;
    var dockH = 0;
    if (dockEl && typeof dockEl.getBoundingClientRect === "function") {
      var rect = dockEl.getBoundingClientRect();
      if (rect && rect.height > 0) dockH = rect.height + 22 + 14;
    }
    return { x: 0, y: top, w: Math.max(0, view.w - sheetW), h: Math.max(0, view.h - top - dockH) };
  }

  var managementBox = el("section", "object-menu");
  managementBox.hidden = true;
  managementBox.setAttribute("aria-label", "Object actions");
  body.appendChild(managementBox);
  var managementNotice = el("p", "management-notice");
  managementNotice.setAttribute("role", "status");
  managementNotice.hidden = true;
  body.appendChild(managementNotice);

  function renderManagementNotice() {
    managementNotice.textContent = ui.managementNotice;
    managementNotice.hidden = !ui.managementNotice || Boolean(ui.manage);
  }

  function managementItems(target) {
    if (target.kind === "keeper") return list(data.keepers.get(target.id)?.menu);
    var room = roomById(target.room);
    if (!room) return [];
    if (target.kind === "room") return list(room.management_menu);
    var objects = target.kind === "member" ? room.agents : room.management_workers;
    return list(list(objects).find(function (entry) { return entry.id === target.id; })?.menu);
  }

  function hasManagement(target) {
    return managementItems(target).length > 0 || (target.kind === "room" && target.sheet && Boolean(roomById(target.room)));
  }

  function managementKey(target) {
    return [target.kind, target.room || "", target.id].join("|");
  }

  function closeManagement() {
    if (!ui.manage) return;
    var key = managementKey(ui.manage.target);
    var view = ui.managementViews.get(key);
    if (view && !view.pending && !view.retry) ui.managementViews.delete(key);
    ui.manage = null;
  }

  function renderManagement() {
    managementBox.textContent = "";
    if (!ui.manage) { managementBox.hidden = true; renderManagementNotice(); return; }
    var target = ui.manage.target;
    var key = managementKey(target);
    var items = managementItems(target);
    var room = target.kind === "room" && (items.length || target.sheet) ? roomById(target.room) : null;
    var opener = keyed.get(ui.manage.opener);
    if ((!items.length && !room) || (ui.manage.opener && !opener)) {
      closeManagement();
      managementBox.hidden = true;
      renderManagementNotice();
      return;
    }
    if (!ui.managementViews.has(key)) ui.managementViews.set(key, {});
    managementBox.setAttribute("aria-label", target.label + " actions");
    var actions = items.length ? Portal.managementActions(items, ui.managementViews.get(key), render, function (node, id) {
      keep(node, "manage:" + key + ":" + id);
    }, function (result, note) {
      ui.managementNotice = result?.retry ? "" : note;
      if (result?.ok && ui.manage && managementKey(ui.manage.target) === key) closeManagement();
    }) : null;
    renderManagementNotice();
    managementBox.hidden = !actions && !room;
    if (actions) managementBox.appendChild(actions);
    if (room && ui.roomId !== target.room && items.some(function (item) {
      return (item.action === "room.delete" || item.action === "room.archive") && /members?|workers?/.test(item.reason || "");
    })) {
      var members = el("button", "pill-btn", "Manage members");
      members.type = "button";
      members.addEventListener("click", function () { openRoom(target.room); });
      managementBox.appendChild(members);
    }
    if (room) {
      managementBox.appendChild(keeperControls(room));
      if (viewport().w >= 900) list(room.management_workers).forEach(function (worker) {
        if (!list(worker.menu).length) return;
        var workerTarget = { kind: "worker", room: room.id, id: worker.id, label: worker.id };
        var workerMenu = el("button", "pill-btn room-worker-menu", worker.id + " · " + worker.desired + " ›");
        workerMenu.type = "button";
        keep(workerMenu, "room-worker:" + worker.id);
        workerMenu.addEventListener("click", function () {
          var anchor = ui.manage;
          closeManagement();
          ui.manage = { ...anchor, target: workerTarget };
          renderManagement();
          managementBox.querySelector?.("button:not(:disabled)")?.focus();
        });
        managementBox.appendChild(workerMenu);
      });
    }
    var padding = 8;
    var w = root.innerWidth || 800;
    var h = root.innerHeight || 640;
    var rect = typeof managementBox.getBoundingClientRect === "function" && managementBox.getBoundingClientRect();
    var anchor = opener?.getBoundingClientRect?.();
    var x = anchor ? anchor.left + ui.manage.dx : ui.manage.x;
    var y = anchor ? anchor.top + ui.manage.dy : ui.manage.y;
    place(managementBox, Math.max(padding, Math.min(x, w - (rect?.width || 240) - padding)),
      Math.max(padding, Math.min(y, h - (rect?.height || 96) - padding)));
  }

  function wireManagement(node, target) {
    if (typeof Portal.managementActions !== "function" || !hasManagement(target)) return;
    var timer = null;
    var press = null;
    var held = false;
    function clear() {
      if (timer !== null) root.clearTimeout(timer);
      timer = null;
      press = null;
    }
    function show(event, keyboard) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      var rect = typeof node.getBoundingClientRect === "function" && node.getBoundingClientRect();
      if (!ui.manage || managementKey(ui.manage.target) !== managementKey(target)) {
        closeManagement();
        ui.keeperChoice = null;
      }
      ui.managementNotice = "";
      var x = keyboard ? rect?.left || 8 : event.clientX;
      var y = keyboard ? rect?.bottom || 8 : event.clientY;
      ui.manage = { target: target, opener: node.getAttribute("data-key"), x: x, y: y,
        dx: x - (rect?.left || 0), dy: y - (rect?.top || 0) };
      // A touch menu can open before the touch ends. Do not rebuild the
      // pressed orb (which may hold pointer capture) just to show the menu.
      renderManagement();
      var first = managementBox.querySelector ? managementBox.querySelector("button:not(:disabled)") : null;
      if (first && typeof first.focus === "function") first.focus();
    }
    node.addEventListener("contextmenu", function (event) {
      clear();
      if (event.pointerType === "touch") held = true;
      show(event, false);
    });
    node.addEventListener("keydown", function (event) {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) show(event, true);
    });
    node.addEventListener("pointerdown", function (event) {
      held = false;
      if (event.pointerType !== "touch" || event.isPrimary === false) return;
      clear();
      press = { x: event.clientX, y: event.clientY };
      timer = root.setTimeout(function () { timer = null; held = true; show(event, false); }, 500);
    });
    node.addEventListener("pointermove", function (event) {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 7) clear();
    });
    ["pointerup", "pointercancel", "lostpointercapture", "pointerleave"].forEach(function (name) {
      node.addEventListener(name, clear);
    });
    node.addEventListener("click", function (event) {
      if (!held) return;
      held = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    return show;
  }

  function managementTrigger(target) {
    var button = el("button", "pill-btn management-trigger", "⋯");
    button.type = "button";
    button.title = target.label + " actions";
    button.setAttribute("aria-label", button.title);
    keep(button, "manage-trigger:" + managementKey(target));
    var show = wireManagement(button, target);
    if (!show) return null;
    button.addEventListener("click", function (event) {
      if (ui.manage?.opener === button.getAttribute("data-key")) {
        closeManagement();
        renderManagement();
      } else show(event, true);
    });
    return button;
  }

  function captureThemeHandoff() {
    var view = composeView();
    var target = view ? str(ui.targets.get(view)) : "";
    var draft = composeBody && str(composeBody.value).length > 0 ? str(composeBody.value) : null;
    if (ui.roomId) {
      var handoff = { roomId: ui.roomId, standing: false, draft: draft };
      if (target.indexOf("member:") === 0) handoff.memberId = target.slice(7);
      else if (ui.memberId) handoff.memberId = ui.memberId;
      else if (target.indexOf("keeper:") === 0) {
        var roomKeeper = target.slice(7);
        handoff.keeperAlias = roomKeeper;
        handoff.keeperInbox = keeperInbox(roomKeeper) || null;
      }
      return handoff;
    }
    if (ui.keeperAlias) {
      return {
        keeperAlias: ui.keeperAlias,
        keeperInbox: keeperInbox(ui.keeperAlias) || null,
        standing: false,
        draft: draft
      };
    }
    return { standing: true };
  }

  function applyThemeHandoff() {
    if (ui.handoffApplied || !ui.loaded) return;
    ui.handoffApplied = true;
    var handoff = ui.handoff;
    ui.handoff = null;
    if (!handoff) return;
    if (handoff.roomId && data.rooms.has(handoff.roomId)) {
      var room = data.rooms.get(handoff.roomId);
      ui.roomId = handoff.roomId;
      ui.keeperAlias = null;
      var chosen = "room";
      var targetMatched = !handoff.memberId && !handoff.keeperAlias;
      if (handoff.memberId && list(room.agents).some(function (agent) { return agent.id === handoff.memberId; })) {
        ui.memberId = handoff.memberId;
        chosen = "member:" + handoff.memberId;
        targetMatched = true;
      } else if (handoff.keeperAlias && room.keeper === handoff.keeperAlias &&
          handoff.keeperInbox && keeperInbox(handoff.keeperAlias) === handoff.keeperInbox) {
        ui.memberId = null;
        chosen = "keeper:" + handoff.keeperAlias;
        targetMatched = true;
      } else {
        ui.memberId = null;
      }
      ui.targets.set("room:" + handoff.roomId, chosen);
      if (handoff.draft && targetMatched) {
        ui.drafts.set(composeDraftKey("room:" + handoff.roomId, chosen), handoff.draft);
      }
      if (!ui.messagesLoaded.has(handoff.roomId) && portal && typeof portal.loadMessages === "function") {
        portal.loadMessages(handoff.roomId).then(function () {
          ui.messagesLoaded.add(handoff.roomId);
          ui.messageErrors.delete(handoff.roomId);
          scheduleRender();
        }).catch(function (error) {
          ui.messageErrors.set(handoff.roomId, str(error && error.message) || "unknown error");
          scheduleRender();
        });
      }
      return;
    }
    if (!handoff.roomId && handoff.keeperAlias && handoff.keeperInbox &&
        data.keepers.has(handoff.keeperAlias) && keeperInbox(handoff.keeperAlias) === handoff.keeperInbox) {
      ui.roomId = null;
      ui.memberId = null;
      ui.keeperAlias = handoff.keeperAlias;
      if (handoff.draft) {
        var viewKey = "keeper:" + handoff.keeperAlias + "|" + handoff.keeperInbox;
        ui.drafts.set(composeDraftKey(viewKey, "keeper:" + handoff.keeperAlias), handoff.draft);
      }
    }
  }

  function renderThemeSwitch() {
    if (!themeSwitchEl || typeof Portal.themes !== "function") return;
    var available = list(Portal.themes());
    if (available.length < 2) {
      themeSwitchEl.hidden = true;
      themeSwitchEl.textContent = "";
      return;
    }
    themeSwitchEl.hidden = false;
    themeSwitchEl.textContent = "";
    var current = typeof Portal.activeTheme === "function" ? Portal.activeTheme() : "orrery";
    var busy = typeof Portal.busyReason === "function" ? Portal.busyReason() : "";
    available.forEach(function (entry) {
      var active = entry.name === current;
      var button = el("button", "theme-switch-btn" + (active ? " is-active" : ""), entry.title);
      button.type = "button";
      button.setAttribute("aria-pressed", active ? "true" : "false");
      if (!active && busy) button.title = busy;
      keep(button, "theme:" + entry.name);
      button.addEventListener("click", function () {
        if (active || typeof Portal.switchTheme !== "function") return;
        ui.themeError = "";
        Promise.resolve(Portal.switchTheme(entry.name, captureThemeHandoff())).then(function (answer) {
          if (answer && answer.ok === false) {
            ui.themeError = str(answer.message) || "Could not switch theme.";
            render();
          }
        });
      });
      themeSwitchEl.appendChild(button);
    });
    var note = ui.themeError || busy;
    if (note) {
      var label = el("span", "theme-switch-note", note);
      label.setAttribute("role", "status");
      label.title = note;
      themeSwitchEl.appendChild(label);
    }
  }

  function render() {
    // A drag holds pointer capture on its orb: rebuilding the stage now would orphan it.
    if (ui.dragging) {
      ui.renderDeferred = true;
      return;
    }
    applyThemeHandoff();
    var previous = activeKey();
    var caret = activeCaret();
    keyed = new Map();
    if (ui.roomId && !data.rooms.has(ui.roomId)) { ui.roomId = null; ui.memberId = null; }
    if (ui.memberId) {
      var openRoomNow = roomById(ui.roomId);
      if (!openRoomNow || !list(openRoomNow.agents).some(function (a) { return a.id === ui.memberId; })) ui.memberId = null;
    }
    body.classList.toggle("is-focused", Boolean(ui.roomId));
    body.classList.toggle("has-sheet", sheetOpen());
    backBtn.hidden = !sheetOpen();
    keep(backBtn, "back");
    keep(sheetClose, "sheet-close");
    renderThemeSwitch();

    renderNeeds();
    ui.area = freeArea();
    renderStage(ui.area);
    renderFocus(ui.area);
    syncKeeperThread();
    renderSheet();
    renderManagement();
    // The field that had the focus may have been rebuilt: the node now kept under its key is the one to focus.
    if (previous && keyed.get(previous) !== doc.activeElement) {
      focusKey(previous);
      restoreCaret(previous, caret);
    }
  }

  // Needs dock
  function renderNeeds() {
    var needs = list(data.needs);
    var pressing = needs.filter(function (need) { return need && !need.informational; });
    var informational = needs.length - pressing.length;
    var hasBlocker = pressing.some(function (need) { return need.kind === "blocker"; });
    var hasHeld = pressing.some(function (need) { return need.kind === "held_worker"; });
    var heading = pressing.length === 0 ? "Nothing needs you" :
      pressing.length === 1 ? "1 thing needs you" : pressing.length + " things need you";
    if (informational > 0) heading += " · " + informational + " for information";
    needsHeading.textContent = heading;
    beaconEl.className = "beacon" + (hasBlocker ? " is-blocker" : hasHeld ? " is-held" : "");
    dockEl.className = "dock" + (hasBlocker ? " has-blocker" : "") + (hasHeld ? " has-held" : "");
    needsReason.textContent = ui.actionError || (actionsOffered() || needs.length === 0 ? "" : ACTIONS_LATER + ".");

    needsList.textContent = "";
    if (needs.length === 0) {
      var empty = el("li", "need need-empty");
      empty.appendChild(el("span", "need-text", ui.loaded
        ? "No open blockers, held workers or items to reconfirm across " + plural(data.rooms.size, "room", "rooms") + "."
        : "Waiting for the portal…"));
      needsList.appendChild(empty);
      return;
    }
    needs.forEach(function (need, index) {
      if (!need) return;
      var kind = NEED_KINDS[need.kind] || UNKNOWN_NEED;
      var item = el("li", "need is-" + kind.cls + (need.informational ? " is-informational" : ""));
      item.setAttribute("data-need", String(index));
      item.appendChild(el("span", "need-kind", kind.tag));
      item.appendChild(el("span", "need-text", Portal.needText(need, data)));
      var actions = el("span", "need-actions");
      var room = roomById(need.room_id);
      list(need.actions).forEach(function (name, actionIndex) {
        if (typeof name !== "string") return;
        var field = null;
        if (room && need.subject_id && name === "blocker.answer") field = function () { openField("blocker", room.id, need.subject_id); };
        if (room && need.subject_id && name === "goal.close") field = function () { openField("goal", room.id, need.subject_id); };
        actions.appendChild(actionButton(name, needArgs(need, name), actionIndex === 0, field));
      });
      if (room) {
        var open = el("button", "pill-btn", "Open");
        open.type = "button";
        open.setAttribute("aria-label", "Open room " + str(room.name));
        open.addEventListener("click", function () { openRoom(room.id); });
        keep(open, "need-open:" + str(need.id || String(index)));
        actions.appendChild(open);
      }
      item.appendChild(actions);
      needsList.appendChild(item);
    });
  }

  // Fleet stage
  function arcPath(cx, cy, r, startDeg, endDeg) {
    var a = polar(cx, cy, r, startDeg);
    var b = polar(cx, cy, r, endDeg);
    var large = endDeg - startDeg > 180 ? 1 : 0;
    return "M " + a.x.toFixed(2) + " " + a.y.toFixed(2) + " A " + r + " " + r + " 0 " + large + " 1 " + b.x.toFixed(2) + " " + b.y.toFixed(2);
  }

  /** The thin band of gills just under a cap's rim. */
  function gillBand(cx, cy, innerR, outerR, ringR, count) {
    var group = svgEl("g", { "class": "gill-band" });
    var d = "";
    for (var i = 0; i < count; i++) {
      var a = polar(cx, cy, innerR, i * 360 / count);
      var b = polar(cx, cy, outerR, i * 360 / count);
      d += "M " + a.x.toFixed(1) + " " + a.y.toFixed(1) + " L " + b.x.toFixed(1) + " " + b.y.toFixed(1) + " ";
    }
    group.appendChild(svgEl("path", { "class": "gills", d: d }));
    group.appendChild(svgEl("circle", { "class": "gill-ring", cx: cx, cy: cy, r: ringR }));
    return group;
  }

  function roomDial(room, canPulse) {
    var svg = svgEl("svg", { "class": "orb-svg", viewBox: "0 0 94 94", "aria-hidden": "true" });
    svg.appendChild(gillBand(47, 47, 30.5, 37.5, 28.5, 40));
    var agents = list(room.agents);
    if (agents.length === 0) {
      svg.appendChild(svgEl("circle", { "class": "arc arc-empty", cx: 47, cy: 47, r: 43 }));
      return svg;
    }
    var n = agents.length;
    var gap = n === 1 ? 24 : Math.min(18, 180 / n);
    var span = (360 - gap * n) / n;
    var workingArcs = null;
    agents.forEach(function (agent, i) {
      var state = agentState(agent);
      var start = i * (span + gap) + gap / 2;
      var cls = "arc arc-" + state + (agent.hold && agent.hold.folder_missing ? " is-folder-missing" : "");
      var arc = svgEl("path", { "class": cls, d: arcPath(47, 47, 43, start, start + span) });
      if (state === "working" && canPulse) {
        // One opacity animation per room, even when several members are working.
        if (!workingArcs) workingArcs = svgEl("g", { "class": "orb-working-arcs" });
        workingArcs.appendChild(arc);
      } else svg.appendChild(arc);
    });
    if (workingArcs) svg.appendChild(workingArcs);
    return svg;
  }

  function roomSummary(room, counts) {
    var parts = [str(room.name) || "room", plural(counts.agents, "member", "members")];
    if (counts.working) parts.push(counts.working + " working");
    if (counts.held) parts.push(counts.held + " held");
    if (counts.folderMissing) parts.push(counts.folderMissing + " missing a folder");
    if (counts.lost) parts.push(counts.lost + " lost");
    if (counts.blockers) parts.push(plural(counts.blockers, "open blocker", "open blockers"));
    var state = roomState(room);
    if (state !== "open") parts.push("room " + state);
    return parts.join(", ");
  }

  function roomOrb(room, layout, attentionRooms) {
    var counts = roomCounts(room);
    var state = roomState(room);
    var cue = counts.blockers ? plural(counts.blockers, "blocker", "blockers") :
      counts.held ? counts.held + " held" :
      state !== "open" ? state :
      counts.lost ? counts.lost + " lost" : "";
    var orb = el("button", "room-orb" + (counts.blockers ? " has-blocker" : "") + (counts.held ? " has-held" : "") +
      (state === "down" ? " is-down" : "") + (layout.scale < 0.75 ? " is-small" : ""));
    orb.type = "button";
    orb.style.setProperty("--orb-d", px(layout.orbD));
    orb.style.setProperty("--label-w", px(Math.max(36, layout.spacing - 10)));
    var summary = roomSummary(room, counts);
    orb.setAttribute("aria-label", summary);
    orb.title = summary;
    keep(orb, "room:" + room.id);
    var dial = el("span", "orb-dial");
    dial.appendChild(roomDial(room, state === "open" && !counts.held && !attentionRooms.has(room.id)));
    if (counts.agents || cue) {
      var center = el("span", "orb-center");
      if (counts.agents) center.appendChild(el("span", "orb-count", counts.agents));
      if (cue) center.appendChild(el("span", "orb-cue", cue));
      dial.appendChild(center);
    }
    if (counts.blockers) dial.appendChild(el("span", "orb-badge is-blocker", counts.blockers));
    if (counts.held) dial.appendChild(el("span", "orb-badge is-held", counts.held));
    orb.appendChild(dial);
    orb.appendChild(el("span", "orb-label", str(room.name) || "room"));
    return orb;
  }

  function orbitMeta(orbit) {
    var count = plural(orbit.rooms.length, "room", "rooms");
    if (!orbit.alias) return count;
    if (!orbit.keeper) return "not registered · " + count;
    var harness = str(orbit.keeper.harness);
    if (orbit.keeper.reachable === false) return "unreachable" + (harness ? " · " + harness : "") + " · " + count;
    return (harness ? harness + " · " : "") + count;
  }

  function renderStage(area) {
    stageEl.textContent = "";
    ui.layout = null;
    var rooms = roomsList();
    var keepers = keepersList();
    var emptyTitle = "";
    var emptyDetail = "";
    if (ui.phase === "no_token") {
      emptyTitle = "This tab has no portal token.";
      emptyDetail = ui.detail || "Run rooms portal and open the private launch page it prints.";
    } else if (ui.phase === "failed") {
      emptyTitle = "Could not reach the portal.";
      emptyDetail = (ui.detail ? ui.detail + ". " : "") + "Check that rooms portal is still running, then reload.";
    } else if (!ui.loaded) {
      emptyTitle = "Connecting to the portal…";
    } else if (rooms.length === 0 && keepers.length === 0) {
      emptyTitle = "No rooms yet.";
      emptyDetail = "Rooms appear here when an agent joins one.";
    }
    stageEmpty.hidden = !emptyTitle;
    stageEmptyTitle.textContent = emptyTitle;
    stageEmptyDetail.textContent = emptyDetail;
    stageEl.inert = Boolean(ui.roomId);
    if (emptyTitle && (ui.phase === "no_token" || ui.phase === "failed" || !ui.loaded)) return;

    var orbits = fleetOrbits(rooms, keepers);
    var layout = computeFleetLayout(orbits.map(function (orbit) {
      return { id: orbit.id, count: orbit.rooms.length };
    }), area.w, area.h);
    var draggable = actionAvailable("keeper.assign");
    // A hold can belong to a worker that has not joined yet. A long tool can still look busy in the roster.
    var attentionRooms = new Set(list(data.needs).filter(function (need) {
      return need && need.room_id && (need.kind === "held_worker" || need.kind === "long_tool" || need.kind === "queued_input");
    }).map(function (need) { return need.room_id; }));
    ui.layout = { orbits: [] };
    orbits.forEach(function (orbit, index) {
      var pos = layout.orbits[index];
      var x = area.x + pos.x;
      var y = area.y + pos.y;
      ui.layout.orbits.push({ alias: orbit.alias, x: x, y: y, r: pos.r });
      var group = el("section", "orbit-group" +
        (!orbit.alias ? " is-unassigned" : "") +
        (orbit.keeper && orbit.keeper.reachable === false ? " is-offline" : "") +
        (orbit.alias && orbit.alias === ui.keeperAlias ? " is-selected" : ""));
      group.setAttribute("data-orbit", orbit.alias || UNASSIGNED);
      group.setAttribute("aria-label", orbit.alias ? "Keeper " + orbit.alias : "Rooms with no keeper");
      place(group, x - pos.r, y - pos.r);
      group.style.setProperty("width", px(pos.r * 2));
      group.style.setProperty("height", px(pos.r * 2));
      group.appendChild(el("span", "orbit-ring"));

      var label;
      if (orbit.alias) {
        label = el("button", "orbit-label");
        label.type = "button";
        label.title = orbit.alias + " · " + orbitMeta(orbit);
        label.setAttribute("aria-label", "Keeper " + orbit.alias + ", " + orbitMeta(orbit) + ". Open keeper view");
        label.addEventListener("click", function () { openKeeper(orbit.alias); });
        keep(label, "orbit:" + orbit.alias);
        wireManagement(label, { kind: "keeper", id: orbit.alias, label: orbit.alias });
      } else {
        label = el("div", "orbit-label");
        label.title = "No keeper · " + orbitMeta(orbit);
      }
      label.style.setProperty("--caption-top", px(pos.r + pos.captionTop));
      label.style.setProperty("--caption-w", px(pos.captionWidth));
      label.appendChild(el("span", "orbit-title", orbit.alias || "No keeper"));
      group.appendChild(label);

      var roomsUl = el("ul", "orbit-rooms");
      orbit.rooms.forEach(function (room, roomIndex) {
        var spot = pos.rooms[roomIndex];
        var item = el("li", "orbit-room");
        var orb = roomOrb(room, layout, attentionRooms);
        place(orb, spot.x - pos.x + pos.r, spot.y - pos.y + pos.r);
        wireOrb(orb, room, draggable);
        item.appendChild(orb);
        roomsUl.appendChild(item);
      });
      group.appendChild(roomsUl);
      stageEl.appendChild(group);
    });
    renderNewKeeper(area, rooms);
    renderArchive(area);
  }

  function dismissFleetPanel(returnFocus) {
    if (!ui.archiveOpen && !ui.keeperOpen) return;
    var opener = ui.archiveOpen ? "archive:toggle" : "keeper-plus";
    ui.archiveOpen = false;
    ui.keeperOpen = false;
    render();
    if (returnFocus) focusKey(opener);
  }

  function fleetPanelHeader(id, title) {
    var header = el("div", "fleet-panel-head");
    var heading = el("h3", "fleet-panel-title", title);
    heading.id = id + "-title";
    header.appendChild(heading);
    var close = el("button", "fleet-panel-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close " + title);
    keep(close, id + ":close");
    close.addEventListener("click", function () { dismissFleetPanel(true); });
    header.appendChild(close);
    return header;
  }

  function renderArchive(area) {
    var archived = list(data.archived_rooms);
    if (!archived.length) return;
    var box = el("section", "archive-box");
    place(box, area.x + 74, area.y + 20);
    var toggle = el("button", "pill-btn", "Archived (" + archived.length + ")");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", ui.archiveOpen ? "true" : "false");
    toggle.setAttribute("aria-controls", "archive-panel");
    toggle.addEventListener("click", function () {
      if (ui.archiveOpen) { dismissFleetPanel(true); return; }
      ui.archiveOpen = true;
      ui.keeperOpen = false;
      render();
      focusKey("archive:toggle");
    });
    keep(toggle, "archive:toggle");
    box.appendChild(toggle);
    if (ui.archiveOpen) {
      var panel = el("section", "archive-panel");
      panel.id = "archive-panel";
      panel.setAttribute("aria-labelledby", "archive-panel-title");
      panel.appendChild(fleetPanelHeader("archive-panel", "Archived rooms"));
      var rows = el("ul", "archive-rows");
      archived.forEach(function (room) {
        var row = el("li", "archive-row", room.name);
        if (!ui.archiveViews.has(room.id)) ui.archiveViews.set(room.id, {});
        var actions = Portal.managementActions(room.management_menu, ui.archiveViews.get(room.id), render,
          function (node, key) { keep(node, "archive:" + room.id + ":" + key); });
        if (actions) row.appendChild(actions);
        rows.appendChild(row);
      });
      panel.appendChild(rows);
      box.appendChild(panel);
    }
    stageEl.appendChild(box);
  }

  // A dashed plus where keepers live, in the manner of a room's add-member orb.
  function renderNewKeeper(area, rooms) {
    if (typeof Portal.keeperOpenMenu !== "function" || !Portal.keeperOpenMenu(data)) return;
    var plus = el("button", "invite-orb keeper-plus", "+");
    plus.type = "button";
    if (!ui.keeperOpen) plus.title = "New keeper";
    plus.setAttribute("aria-label", "New keeper");
    plus.setAttribute("aria-expanded", ui.keeperOpen ? "true" : "false");
    plus.setAttribute("aria-controls", "keeper-open-panel");
    keep(plus, "keeper-plus");
    place(plus, area.x + 18, area.y + 18);
    plus.addEventListener("click", function () {
      if (ui.keeperOpen) { dismissFleetPanel(true); return; }
      ui.keeperOpen = true;
      ui.archiveOpen = false;
      render();
      focusKey("keeper-open:name");
    });
    stageEl.appendChild(plus);
    if (!ui.keeperOpen) return;
    var panel = el("section", "keeper-open-panel");
    panel.id = "keeper-open-panel";
    panel.setAttribute("aria-labelledby", "keeper-open-panel-title");
    place(panel, area.x + 18, area.y + 72);
    panel.appendChild(fleetPanelHeader("keeper-open-panel", "New keeper"));
    panel.appendChild(Portal.keeperOpenPicker(data, ui.keeperOpenView, rooms, render, function (node, key) {
      keep(node, "keeper-open:" + key);
    }));
    stageEl.appendChild(panel);
  }

  function hitOrbit(x, y) {
    var best = null;
    var bestDistance = Infinity;
    list(ui.layout && ui.layout.orbits).forEach(function (orbit) {
      var distance = Math.sqrt((x - orbit.x) * (x - orbit.x) + (y - orbit.y) * (y - orbit.y));
      if (distance <= orbit.r + 36 && distance < bestDistance) {
        bestDistance = distance;
        best = orbit;
      }
    });
    return best;
  }

  function markDropTarget(target) {
    var groups = stageEl.children || [];
    for (var i = 0; i < groups.length; i++) {
      var alias = groups[i].getAttribute("data-orbit");
      groups[i].classList.toggle("is-drop-target", Boolean(target) && alias === (target.alias || UNASSIGNED));
    }
  }

  /**
   * Click or Enter opens the room. Dragging onto another orbit is offered only
   * when the portal can assign keepers; the sheet's "Change keeper" does the same.
   */
  function wireOrb(orb, room, draggable) {
    wireManagement(orb, { kind: "room", room: room.id, id: room.id, label: room.name });
    var drag = null;
    var swallowClick = false;
    orb.addEventListener("click", function () {
      if (swallowClick) { swallowClick = false; return; }
      openRoom(room.id);
    });
    if (!draggable) return;
    orb.classList.add("is-draggable");
    orb.addEventListener("pointerdown", function (event) {
      if (event.button !== 0) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
      if (typeof orb.setPointerCapture === "function") orb.setPointerCapture(event.pointerId);
    });
    orb.addEventListener("pointermove", function (event) {
      if (!drag || event.pointerId !== drag.id) return;
      var dx = event.clientX - drag.x;
      var dy = event.clientY - drag.y;
      if (!drag.moved && Math.sqrt(dx * dx + dy * dy) > 7) {
        drag.moved = true;
        ui.dragging = true;
        orb.classList.add("is-dragging");
      }
      if (!drag.moved) return;
      orb.style.setProperty("translate", px(dx) + " " + px(dy));
      markDropTarget(hitOrbit(event.clientX, event.clientY));
    });
    // Ends a drag. Renders that arrived during the drag were held back; one runs now.
    var finish = function (event, cancelled) {
      if (!drag || event.pointerId !== drag.id) return;
      var moved = drag.moved;
      drag = null;
      ui.dragging = false;
      if (moved) {
        // A drop is followed by a click on the same orb, which must not open the room.
        swallowClick = !cancelled;
        orb.classList.remove("is-dragging");
        orb.style.removeProperty("translate");
        markDropTarget(null);
        var target = cancelled ? null : hitOrbit(event.clientX, event.clientY);
        var current = typeof room.keeper === "string" && room.keeper ? room.keeper : null;
        if (target && target.alias !== current) {
          ui.renderDeferred = false;
          requestAction("keeper.assign", keeperAssignArgs(room.id, target.alias));
          return;
        }
      }
      if (ui.renderDeferred) {
        ui.renderDeferred = false;
        render();
      }
    };
    orb.addEventListener("pointerup", function (event) { finish(event, false); });
    orb.addEventListener("pointercancel", function (event) { finish(event, true); });
    orb.addEventListener("lostpointercapture", function (event) { finish(event, true); });
  }

  // Focus layer
  function memberRing(agent) {
    var state = agentState(agent);
    var hold = agent.hold || null;
    var svg = svgEl("svg", { "class": "member-svg", viewBox: "0 0 82 82", "aria-hidden": "true" });
    svg.appendChild(gillBand(41, 41, 26.5, 32.5, 24.8, 36));
    var ring = { "class": "ring ring-" + state, cx: 41, cy: 41, r: 37.5 };
    if (state === "working") {
      svg.appendChild(svgEl("circle", { "class": "ring ring-working-track", cx: 41, cy: 41, r: 37.5 }));
      svg.appendChild(svgEl("path", { "class": "ring ring-working", d: arcPath(41, 41, 37.5, 0, 108) }));
      return svg;
    }
    if (hold && hold.folder_missing) ring["class"] = "ring ring-folder-missing";
    svg.appendChild(svgEl("circle", ring));
    if (hold && hold.stale) svg.appendChild(svgEl("circle", { "class": "ring ring-stale", cx: 41, cy: 41, r: 41.5 }));
    return svg;
  }

  function memberLine(agent) {
    if (agent.hold) return holdSummary(agent.hold);
    var doing = str(agent.doing);
    var state = agentState(agent);
    if (state === "working" && agent.since) {
      var age = ago(agent.since);
      return (doing || "working") + (age ? " · " + age : "");
    }
    if (state === "stick" && !doing) return "holds the stick";
    if (state === "lost" && agent.since) return "lost · " + ago(agent.since);
    return doing;
  }

  function renderFocus(area) {
    focusLayer.textContent = "";
    var room = roomById(ui.roomId);
    focusLayer.hidden = !room;
    if (!room) return;
    var agents = list(room.agents);
    var add = roomInviteMenu(room);
    var layout = computeFocusLayout(agents.length + (add ? 1 : 0), area.w, area.h);
    var cx = area.x + layout.cx;
    var cy = area.y + layout.cy;
    var counts = roomCounts(room);

    var backdrop = el("button", "focus-backdrop");
    backdrop.type = "button";
    backdrop.title = "Return to all rooms";
    backdrop.setAttribute("aria-label", "Return to all rooms");
    backdrop.addEventListener("click", closeAll);
    focusLayer.appendChild(backdrop);

    var holder = stickHolder(room);
    var spokes = svgEl("svg", { "class": "focus-spokes", "aria-hidden": "true" });
    var positions = new Map();
    agents.forEach(function (agent, i) {
      positions.set(agent.id, { x: area.x + layout.members[i].x, y: area.y + layout.members[i].y });
    });
    if (holder && positions.has(holder.id)) {
      var target = positions.get(holder.id);
      spokes.appendChild(svgEl("line", { "class": "spoke spoke-stick", x1: cx, y1: cy, x2: target.x, y2: target.y }));
    }
    if (ui.memberId && positions.has(ui.memberId) && (!holder || holder.id !== ui.memberId)) {
      var chosen = positions.get(ui.memberId);
      spokes.appendChild(svgEl("line", { "class": "spoke spoke-selected", x1: cx, y1: cy, x2: chosen.x, y2: chosen.y }));
    }
    focusLayer.appendChild(spokes);

    var ring = el("div", "focus-ring" + (counts.blockers ? " has-blocker" : "") + (counts.held ? " has-held" : ""));
    place(ring, cx, cy);
    ring.style.setProperty("width", px(layout.r * 2));
    ring.style.setProperty("height", px(layout.r * 2));
    focusLayer.appendChild(ring);

    var core = el("div", "focus-core");
    place(core, cx, cy);
    var coreSvg = svgEl("svg", { "class": "core-svg", viewBox: "0 0 136 136", "aria-hidden": "true" });
    coreSvg.appendChild(gillBand(68, 68, 53.5, 62.5, 51, 56));
    core.appendChild(coreSvg);
    core.appendChild(el("span", "core-name", str(room.name) || "room"));
    var keeper = room.keeper ? data.keepers.get(room.keeper) : null;
    var keeperText = !room.keeper ? "no keeper" : keeper && keeper.reachable === false ? room.keeper + " · unreachable" : room.keeper;
    core.appendChild(el("span", "core-keeper" + (keeper && keeper.reachable === false ? " is-offline" : ""), keeperText));
    var status = el("span", "core-status");
    if (counts.blockers) {
      status.className = "core-status is-blocker";
      status.textContent = plural(counts.blockers, "open blocker", "open blockers");
    } else if (counts.held) {
      status.className = "core-status is-held";
      status.textContent = counts.held + " held";
    } else if (holder) {
      status.textContent = "stick: " + Portal.memberLabel(holder, room);
    } else if (room.stick_holder) {
      labelled(status, "stick: " + Portal.memberLabel(room.stick_holder, room), Portal.memberDetail(room.stick_holder));
    } else {
      status.textContent = plural(agents.length, "member", "members");
    }
    if (roomState(room) !== "open") status.textContent += " · room " + roomState(room);
    core.appendChild(status);
    wireManagement(core, { kind: "room", room: room.id, id: room.id, label: room.name });
    focusLayer.appendChild(core);

    agents.forEach(function (agent, i) {
      var spot = layout.members[i];
      var state = agentState(agent);
      var hold = agent.hold || null;
      var label = Portal.memberLabel(agent, room);
      var line = memberLine(agent);
      var orb = el("button", "member-orb is-" + state + (hold && hold.folder_missing ? " is-folder-missing" : "") +
        (ui.memberId === agent.id ? " is-selected" : ""));
      orb.type = "button";
      orb.title = Portal.memberDetail(agent);
      orb.setAttribute("aria-pressed", ui.memberId === agent.id ? "true" : "false");
      orb.setAttribute("aria-label", label + ", " + state + (line ? ": " + line : ""));
      orb.style.setProperty("--sat-d", px(layout.satD));
      place(orb, area.x + spot.x, area.y + spot.y);
      keep(orb, "member:" + agent.id);
      wireManagement(orb, { kind: "member", room: room.id, id: agent.id, label: label });
      var disc = el("span", "member-disc");
      disc.appendChild(memberRing(agent));
      disc.appendChild(el("span", "member-label", label));
      disc.appendChild(el("span", "member-state", state));
      var queued = queuedOf(agent);
      if (queued) {
        var badge = el("span", "queued-badge", queued.count);
        badge.title = queuedText(queued);
        disc.appendChild(badge);
      }
      orb.appendChild(disc);
      if (line) orb.appendChild(el("span", "member-doing", line));
      orb.addEventListener("click", function () { selectMember(agent.id); });
      focusLayer.appendChild(orb);
    });
    if (add) {
      var spot = layout.members[agents.length];
      var plus = inviteToggle(room, "member-orb invite-orb", "+", "invite-orbit");
      plus.style.setProperty("--sat-d", px(layout.satD));
      place(plus, area.x + spot.x, area.y + spot.y);
      focusLayer.appendChild(plus);
    }
  }

  // Sheet
  function block(label, aside) {
    var section = el("section", "s-block");
    var head = el("h3", "s-label");
    head.appendChild(el("span", null, label));
    if (aside !== undefined && aside !== null) head.appendChild(el("span", null, aside));
    section.appendChild(head);
    return section;
  }

  function emptyNote(text) { return el("p", "s-empty", text); }

  function renderRoomKeeper(room) {
    sheetSub.textContent = "";
    if (!room.keeper) {
      sheetSub.appendChild(el("span", "reach", "No keeper"));
      return;
    }
    var keeper = data.keepers.get(room.keeper);
    var link = el("button", "keeper-link", room.keeper);
    link.type = "button";
    link.setAttribute("aria-label", "Open keeper " + room.keeper);
    link.addEventListener("click", function () { openKeeper(room.keeper); });
    keep(link, "keeper-link");
    sheetSub.appendChild(link);
    if (!keeper || keeper.reachable === false) {
      sheetSub.appendChild(el("span", "reach is-offline", keeper ? " · unreachable" : " · not registered"));
    }
  }

  function keeperControls(room) {
    var section = el("div", "room-keeper-controls");
    var change = el("div", "s-row");
    var selectId = "keeper-choice";
    var selectLabel = el("label", "reach", "Change keeper");
    selectLabel.setAttribute("for", selectId);
    var select = el("select", "keeper-select");
    select.id = selectId;
    keep(select, "keeper-choice");
    var current = room.keeper || "";
    keepersList().forEach(function (keeper) {
      var option = el("option", null, keeper.alias + (keeper.reachable === false ? " · unreachable" : ""));
      option.value = keeper.alias;
      select.appendChild(option);
    });
    var none = el("option", null, "none");
    none.value = "";
    select.appendChild(none);
    select.value = ui.keeperChoice !== null ? ui.keeperChoice : current;
    var chosenArgs = function () { return keeperAssignArgs(room.id, select.value || null); };
    var allowed = actionAvailable("keeper.assign");
    var assign = el("button", "pill-btn", "Assign");
    assign.type = "button";
    keep(assign, "keeper-assign");
    if (allowed) {
      showIntent(assign, "keeper.assign", chosenArgs(), "Assign");
      select.addEventListener("change", function () {
        ui.keeperChoice = select.value;
        // "Try again" is offered only for the keeper that was asked for.
        showIntent(assign, "keeper.assign", chosenArgs(), "Assign");
      });
      assign.addEventListener("click", function () {
        var args = chosenArgs();
        if (args.alias === (room.keeper || null) && !retryFor("keeper.assign", args)) return;
        requestAction("keeper.assign", args, function () { ui.keeperChoice = null; });
      });
      var assignNote = noteFor("keeper.assign", chosenArgs());
      if (assignNote) section.appendChild(el("p", "reason", assignNote));
    } else {
      select.disabled = true;
      assign.disabled = true;
      assign.title = ACTIONS_LATER;
    }
    change.appendChild(selectLabel);
    change.appendChild(select);
    change.appendChild(assign);
    section.appendChild(change);
    if (!allowed) section.appendChild(el("p", "reason", ACTIONS_LATER + "."));
    return section;
  }

  /**
   * A field with its own Send, for an action that needs words. What is typed
   * survives re-renders; it is cleared only when the action succeeds.
   */
  function fieldDraftKey(roomId, fieldKey) { return "field|" + roomId + "|" + fieldKey; }

  /**
   * Clears a draft after its action took effect, but only if it still holds
   * exactly the words that were sent: the operator may have typed more since.
   */
  function clearDraftIfSent(draftKey, sentText) {
    if (str(ui.drafts.get(draftKey)).trim() !== sentText) return false;
    ui.drafts.delete(draftKey);
    return true;
  }

  /**
   * A field with its own Send, for an action that needs words (plan.name,
   * plan.args(text)). What is typed survives re-renders and navigation; it is
   * cleared only when the action took effect with exactly that text.
   */
  function inlineField(fieldKey, roomId, label, placeholder, extra, plan, onSent) {
    var draftKey = fieldDraftKey(roomId, fieldKey);
    var form = el("div", "inline-field");
    if (extra) form.appendChild(extra);
    var area = el("textarea", "inline-text");
    area.rows = 3;
    area.placeholder = placeholder;
    area.setAttribute("aria-label", label);
    area.value = ui.drafts.get(draftKey) || "";
    var typed = function () { return plan.args(str(area.value).trim()); };
    area.addEventListener("input", function () {
      ui.drafts.set(draftKey, area.value);
      showIntent(send, plan.name, typed(), "Send");
    });
    keep(area, "field:" + fieldKey);
    form.appendChild(area);
    var row = el("div", "alert-actions");
    var send = el("button", "pill-btn is-primary", "Send");
    send.type = "button";
    keep(send, "field-send:" + fieldKey);
    var probe = plan.args("");
    showIntent(send, plan.name, typed(), "Send");
    send.addEventListener("click", function () {
      ui.drafts.set(draftKey, area.value);
      var text = str(area.value).trim();
      if (!text) { if (typeof area.focus === "function") area.focus(); return; }
      requestAction(plan.name, plan.args(text), function (sent) {
        var sentText = str(sent.body || sent.evidence);
        if (clearDraftIfSent(draftKey, sentText)) {
          if (ui.roomId === roomId && ui.field === fieldKey) ui.field = null;
          if (onSent) onSent();
        }
      });
    });
    var cancel = el("button", "pill-btn", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", function () {
      ui.field = null;
      render();
      focusKey("open-" + fieldKey);
    });
    row.appendChild(send);
    row.appendChild(cancel);
    form.appendChild(row);
    var note = noteFor(plan.name, probe);
    if (note) form.appendChild(el("p", "reason field-note", note));
    return form;
  }

  function heldAlert(label, detail, hold, remedy, need, since) {
    var alert = el("div", "alert is-held");
    var head = el("div", "alert-head");
    labelled(head.appendChild(el("span")), label + " cannot run", detail);
    if (since) head.appendChild(el("span", null, since));
    alert.appendChild(head);
    holdLines(hold).forEach(function (line) { alert.appendChild(el("p", "alert-text", line.text)); });
    if (remedy) alert.appendChild(el("p", "alert-text", "Next: " + remedy));
    if (need && list(need.actions).length) {
      var actions = el("div", "alert-actions");
      list(need.actions).forEach(function (name, i) {
        if (typeof name === "string") actions.appendChild(actionButton(name, needArgs(need, name), i === 0));
      });
      alert.appendChild(actions);
    }
    return alert;
  }

  function alertsBlock(room) {
    var blockers = list(room.blockers);
    var heldAgents = list(room.agents).filter(function (agent) { return agentState(agent) === "held" || agent.hold; });
    var strays = strayHeldWorkers(room);
    var other = list(data.needs).filter(function (need) {
      return need && need.room_id === room.id && !need.informational &&
        need.kind !== "blocker" && need.kind !== "held_worker";
    });
    if (!blockers.length && !heldAgents.length && !strays.length && !other.length) return null;
    var section = block("Needs you here");
    blockers.forEach(function (blocker) {
      var alert = el("div", "alert");
      var head = el("div", "alert-head");
      var who = el("span");
      var author = str(blocker.author_id);
      labelled(who, "Blocker" + (author ? " · raised by " + Portal.memberLabel(author, room) : ""), author);
      head.appendChild(who);
      head.appendChild(el("span", null, clock(blocker.created_at)));
      alert.appendChild(head);
      alert.appendChild(el("p", "alert-text", str(blocker.body) || str(blocker.title)));
      var actions = el("div", "alert-actions");
      var fieldKey = "blocker:" + blocker.id;
      var answer = actionButton("blocker.answer", null, true, function () { openField("blocker", room.id, blocker.id); });
      keep(answer, "open-" + fieldKey);
      actions.appendChild(answer);
      if (blocker.needs_reconfirm) actions.appendChild(actionButton("blocker.confirm", blockerConfirmArgs(room.id, blocker.id), false));
      alert.appendChild(actions);
      if (ui.field === fieldKey && actionAvailable("blocker.answer")) {
        alert.appendChild(inlineField(fieldKey, room.id, "Answer to the blocker", "Write the answer…", null, {
          name: "blocker.answer",
          args: function (text) { return blockerAnswerArgs(room.id, blocker.id, text); }
        }));
      }
      section.appendChild(alert);
    });
    heldAgents.forEach(function (agent) {
      var worker = workerFor(agent);
      var need = agent.worker_id ? needFor("held_worker", agent.worker_id) : null;
      section.appendChild(heldAlert(Portal.memberLabel(agent, room), Portal.memberDetail(agent), agent.hold,
        worker && str(worker.remedy), need, agent.since ? ago(agent.since) : ""));
    });
    strays.forEach(function (worker) {
      section.appendChild(heldAlert(Portal.workerLabel(worker, data), str(worker.id), worker.hold,
        str(worker.remedy), needFor("held_worker", worker.id), ""));
    });
    other.forEach(function (need) {
      var card = el("div", "alert is-attention");
      card.appendChild(el("p", "alert-text", Portal.needText(need, data)));
      var actions = el("div", "alert-actions");
      list(need.actions).forEach(function (name, index) {
        var field = need.subject_id && name === "goal.close" ? function () { openField("goal", room.id, need.subject_id); } : null;
        actions.appendChild(actionButton(name, needArgs(need, name), index === 0, field));
      });
      if (actions.children.length) card.appendChild(actions);
      section.appendChild(card);
    });
    return section;
  }

  function memberDetailBlock(room, agent) {
    var section = el("section", "detail");
    var title = el("p", "detail-title");
    labelled(title, Portal.memberLabel(agent, room), Portal.memberDetail(agent));
    section.appendChild(title);
    var state = agentState(agent);
    section.appendChild(el("p", "detail-line", "State: " + state + (agent.since && state !== "idle" ? " · since " + clock(agent.since) : "")));
    if (agent.doing) section.appendChild(el("p", "detail-line", "Doing: " + agent.doing));
    holdLines(agent.hold).forEach(function (line) {
      section.appendChild(el("p", "detail-line " + line.cls, line.text));
    });
    var worker = workerFor(agent);
    if (agent.hold && worker && worker.remedy) section.appendChild(el("p", "detail-line", "Next: " + worker.remedy));
    var queued = queuedOf(agent);
    if (queued) section.appendChild(el("p", "detail-line", queuedText(queued)));
    return section;
  }

  function roomInviteMenu(room) {
    return typeof Portal.memberInviteMenu === "function" ? Portal.memberInviteMenu(room) : null;
  }

  function inviteToggle(room, className, label, key) {
    var button = el("button", className, label);
    button.type = "button";
    button.setAttribute("aria-label", "Add member");
    button.setAttribute("aria-expanded", ui.inviteRoom === room.id ? "true" : "false");
    button.setAttribute("aria-controls", "room-invite-picker");
    keep(button, key);
    button.addEventListener("click", function () {
      var opening = ui.inviteRoom !== room.id;
      ui.inviteRoom = opening ? room.id : null;
      render();
      focusKey(opening ? "invite:mode" : key);
    });
    return button;
  }

  function renderInvitePicker(room) {
    if (!roomInviteMenu(room) || ui.inviteRoom !== room.id) return null;
    if (!ui.inviteViews.has(room.id)) ui.inviteViews.set(room.id, {});
    var picker = Portal.memberInvitePicker(room, ui.inviteViews.get(room.id), render, function (node, key) {
      keep(node, "invite:" + key);
    });
    picker.id = "room-invite-picker";
    return picker;
  }

  function membersBlock(room, picker) {
    var agents = list(room.agents);
    var section = block("Members", agents.length ? "select one to message it" : null);
    if (roomInviteMenu(room)) {
      section.appendChild(inviteToggle(room, "pill-btn invite-sheet-toggle", "+ Add member", "invite-sheet"));
    }
    if (picker) section.appendChild(picker);
    if (!agents.length) {
      section.appendChild(emptyNote("No agents in this room."));
    }
    var holder = stickHolder(room);
    agents.forEach(function (agent) {
      var state = agentState(agent);
      var hold = agent.hold || null;
      var row = el("button", "member-row" + (ui.memberId === agent.id ? " is-selected" : ""));
      row.type = "button";
      row.title = Portal.memberDetail(agent);
      row.setAttribute("aria-pressed", ui.memberId === agent.id ? "true" : "false");
      keep(row, "row:" + agent.id);
      var left = el("span", "row-left");
      left.appendChild(el("span", "dot dot-" + state + (hold && hold.folder_missing ? " is-folder-missing" : "")));
      left.appendChild(el("span", "row-name", Portal.memberLabel(agent, room)));
      left.appendChild(el("span", "row-state is-" + state, state));
      var queued = queuedOf(agent);
      if (queued) left.appendChild(el("span", "row-state", "· " + queued.count + " waiting"));
      row.appendChild(left);
      var note = holder && holder.id === agent.id && state !== "stick" ? "holds the stick" : memberLine(agent);
      row.appendChild(el("span", "row-note", note));
      row.addEventListener("click", function () { selectMember(agent.id); });
      var target = { kind: "member", room: room.id, id: agent.id, label: Portal.memberLabel(agent, room) };
      wireManagement(row, target);
      var line = el("div", "management-member");
      line.appendChild(row);
      var trigger = managementTrigger(target);
      if (trigger) line.appendChild(trigger);
      section.appendChild(line);
    });
    list(room.management_workers).forEach(function (worker) {
      var line = el("div", "management-member" + (worker.desired === "stopped" ? " is-stopped" : ""));
      line.appendChild(el("span", "row-state", worker.id + " · " + worker.desired));
      var target = { kind: "worker", room: room.id, id: worker.id, label: worker.id };
      wireManagement(line, target);
      var trigger = managementTrigger(target);
      if (trigger) line.appendChild(trigger);
      section.appendChild(line);
    });
    return section;
  }

  function goalsBlock(room) {
    var goals = list(room.goals).filter(function (goal) { return goal.status === "open"; });
    var shared = list(data.shared_goals).filter(function (goal) {
      return goal && goal.status === "open" && list(goal.rooms).indexOf(room.id) >= 0;
    });
    var count = goals.length + shared.length;
    var section = el("section", "s-block room-goals");
    var toggle = el("button", "quiet-goals", plural(count, "open goal", "open goals"));
    toggle.type = "button";
    toggle.disabled = count === 0;
    var expanded = count > 0 && ui.openGoals.has(room.id);
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    keep(toggle, "room-goals");
    toggle.addEventListener("click", function () {
      if (expanded) ui.openGoals.delete(room.id);
      else ui.openGoals.add(room.id);
      render();
    });
    section.appendChild(toggle);
    if (!expanded) return section;
    var cards = el("div", "room-goal-cards");
    cards.id = "room-goal-cards";
    toggle.setAttribute("aria-controls", cards.id);
    section.appendChild(cards);
    shared.forEach(function (goal) {
      var card = el("div", "goal is-shared");
      var top = el("div", "goal-top");
      top.appendChild(el("span", null, "Shared goal" + (goal.set ? " · " + goal.set : "")));
      if (typeof goal.total_goals === "number") top.appendChild(el("span", null, (goal.closed_goals || 0) + "/" + goal.total_goals + " closed"));
      card.appendChild(top);
      card.appendChild(el("p", "goal-body", str(goal.title)));
      if (goal.done_when) card.appendChild(el("p", "goal-done", "Done when: " + goal.done_when));
      cards.appendChild(card);
    });
    goals.forEach(function (goal) {
      var card = el("div", "goal");
      var top = el("div", "goal-top");
      top.appendChild(el("span", null, str(goal.id)));
      top.appendChild(el("span", null, (str(goal.status) || "unknown") + (goal.needs_reconfirm ? " · reconfirm" : "")));
      card.appendChild(top);
      card.appendChild(el("p", "goal-body", str(goal.title)));
      if (goal.done_when) card.appendChild(el("p", "goal-done", "Done when: " + goal.done_when));
      goalActions(room, goal, card);
      cards.appendChild(card);
    });
    return section;
  }

  /** Keep (after a restart) and close, with the closing outcome and evidence written inline. */
  function goalActions(room, goal, card) {
    var fieldKey = "goal:" + goal.id;
    var actions = el("div", "alert-actions");
    if (goal.needs_reconfirm) actions.appendChild(actionButton("goal.confirm", goalConfirmArgs(room.id, goal.id), true));
    var close = actionButton("goal.close", null, false, function () { openField("goal", room.id, goal.id); });
    keep(close, "open-" + fieldKey);
    actions.appendChild(close);
    card.appendChild(actions);
    if (ui.field !== fieldKey || !actionAvailable("goal.close")) return;
    var statusKey = "field|" + room.id + "|goal-status:" + goal.id;
    var outcome = el("div", "s-row");
    var outcomeLabel = el("label", "reach", "Outcome");
    var select = el("select", "keeper-select");
    select.id = "goal-outcome-" + goal.id;
    outcomeLabel.setAttribute("for", select.id);
    GOAL_OUTCOMES.forEach(function (status) {
      var option = el("option", null, status);
      option.value = status;
      select.appendChild(option);
    });
    select.value = ui.drafts.get(statusKey) || "done";
    select.addEventListener("change", function () { ui.drafts.set(statusKey, select.value); });
    keep(select, "field-status:" + fieldKey);
    outcome.appendChild(outcomeLabel);
    outcome.appendChild(select);
    card.appendChild(inlineField(fieldKey, room.id, "Evidence for closing the goal", "What shows the outcome…", outcome, {
      name: "goal.close",
      args: function (text) {
        var status = GOAL_OUTCOMES.indexOf(select.value) >= 0 ? select.value : "done";
        return goalCloseArgs(room.id, goal.id, status, text);
      }
    }, function () { ui.drafts.delete(statusKey); }));
  }

  function messagesBlock(room) {
    var messages = portal.messages(room.id);
    var recent = messages.slice(-30);
    var section = el("div", "room-messages");
    section.setAttribute("role", "region");
    section.setAttribute("aria-label", "Conversation");
    section.setAttribute("tabindex", "0");
    keep(section, "room-messages");
    var error = ui.messageErrors.get(room.id);
    if (error) section.appendChild(el("p", "reason", "Could not load messages: " + error));
    if (!recent.length) {
      section.appendChild(emptyNote(ui.messagesLoaded.has(room.id) || error ? "No messages yet." : "Loading messages…"));
      return section;
    }
    recent.forEach(function (message) {
      var from = str(message.from);
      var bubble = el("div", "msg" + (from.indexOf("human:") === 0 ? " is-human" : ""));
      if (typeof message.seq === "number") bubble.setAttribute("data-message-seq", String(message.seq));
      var meta = el("div", "msg-meta");
      var who = el("span", "msg-from");
      var to = str(message.to);
      labelled(who, (from ? Portal.memberLabel(from, room) : "system") + (to ? " → " + Portal.memberLabel(to, room) : ""),
        [from, to].filter(Boolean).join(" → "));
      meta.appendChild(who);
      meta.appendChild(el("span", null, clock(message.at)));
      bubble.appendChild(meta);
      bubble.appendChild(el("p", "msg-body", str(message.body)));
      section.appendChild(bubble);
    });
    return section;
  }

  function atThreadEnd(node) {
    return (node.scrollHeight || 0) - (node.clientHeight || 0) - (node.scrollTop || 0) <= 16;
  }

  // Capture before the sheet is rebuilt. An anchor survives old messages
  // falling out of the rolling window, whereas a raw scrollTop would drift.
  function threadPosition(thread) {
    if (!thread || !thread.node || thread.jump || atThreadEnd(thread.node)) return { pinned: true };
    var node = thread.node;
    var top = node.getBoundingClientRect?.().top;
    var anchor = typeof top === "number" ? Array.from(node.children).find(function (row) {
      return row.hasAttribute?.("data-message-seq") && row.getBoundingClientRect().bottom > top;
    }) : null;
    return { pinned: false, top: node.scrollTop, seq: anchor?.getAttribute("data-message-seq"),
      offset: anchor ? anchor.getBoundingClientRect().top - top : 0 };
  }

  function renderRoomThread(room, position) {
    var thread = ui.roomThread;
    if (thread?.roomId !== room.id) {
      thread = ui.roomThread = { roomId: room.id, seen: 0, jump: false, node: null };
    }
    var wrapper = el("div", "room-thread");
    var node = messagesBlock(room);
    thread.node = node;
    wrapper.appendChild(node);
    var newest = Number(node.children[node.children.length - 1]?.getAttribute("data-message-seq") || 0);
    var pill = el("button", "pill-btn new-messages", "New messages ↓");
    pill.type = "button";
    keep(pill, "new-messages");
    wrapper.appendChild(pill);
    sheetBody.appendChild(wrapper);

    function markRead() {
      thread.seen = Math.max(thread.seen, newest);
      pill.hidden = true;
    }
    function jump() {
      node.scrollTop = node.scrollHeight || 0;
      markRead();
    }
    pill.addEventListener("click", function () { jump(); focusKey("room-messages"); });
    node.addEventListener("scroll", function () { if (thread.node === node && atThreadEnd(node)) markRead(); });
    if (position.pinned) jump();
    else {
      var anchor = position.seq ? node.querySelector?.('[data-message-seq="' + position.seq + '"]') : null;
      node.scrollTop = anchor ? anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - position.offset
        : position.seq ? 0 : position.top;
      pill.hidden = newest <= thread.seen;
    }
    thread.jump = false;
  }

  function keeperRoomsBlock(alias) {
    var keeper = data.keepers.get(alias) || null;
    var ids = keeper ? list(keeper.rooms) : [];
    var rooms = roomsList().filter(function (room) { return room.keeper === alias || ids.indexOf(room.id) >= 0; });
    var section = block("Rooms", String(rooms.length));
    if (!rooms.length) section.appendChild(emptyNote("This keeper keeps no open rooms."));
    rooms.forEach(function (room) {
      var counts = roomCounts(room);
      var link = el("button", "room-link");
      link.type = "button";
      link.setAttribute("aria-label", "Open " + roomSummary(room, counts));
      keep(link, "keeper-room:" + room.id);
      link.appendChild(el("span", null, str(room.name) || "room"));
      var meta = counts.blockers ? plural(counts.blockers, "blocker", "blockers") :
        counts.held ? counts.held + " held" : plural(counts.agents, "member", "members");
      link.appendChild(el("span", "room-link-meta" + (counts.blockers ? " is-blocker" : counts.held ? " is-held" : ""), meta));
      link.addEventListener("click", function () { openRoom(room.id); });
      section.appendChild(link);
    });
    return section;
  }

  // Keeper conversation. An older shared client has no keeper threads; the view then keeps a quiet placeholder.
  function keeperThreadsReady() {
    return Boolean(portal) && typeof portal.loadKeeperMessages === "function" && typeof portal.keeperMessages === "function";
  }

  /**
   * Opens the conversation of the keeper the sheet shows, once on entering
   * that view, and closes the one it stops showing: on closing the sheet,
   * opening a room or opening another keeper. Re-renders of the same keeper
   * view neither read it again nor close it.
   */
  function syncKeeperThread() {
    var wanted = !ui.roomId && ui.keeperAlias ? ui.keeperAlias : null;
    if (wanted === ui.keeperThread) return;
    var left = ui.keeperThread;
    ui.keeperThread = wanted;
    ui.keeperThreadState = null;
    var ticket = ++ui.keeperThreadTicket;
    if (left !== null && portal && typeof portal.closeKeeperMessages === "function") {
      try { portal.closeKeeperMessages(left); } catch (error) { /* nothing more to let go of */ }
    }
    if (wanted === null || !keeperThreadsReady()) return;
    ui.keeperThreadState = "loading";
    var reading;
    try { reading = Promise.resolve(portal.loadKeeperMessages(wanted)); } catch (error) { reading = Promise.reject(error); }
    var settle = function (state) {
      // A read for a view already left says nothing about the one shown now.
      if (ui.keeperThreadTicket !== ticket) return;
      ui.keeperThreadState = state;
      scheduleRender();
    };
    reading.then(function () { settle("loaded"); }, function () { settle("failed"); });
  }

  function bySeq(left, right) {
    var a = typeof left.seq === "number" ? left.seq : 0;
    var b = typeof right.seq === "number" ? right.seq : 0;
    return a - b;
  }

  /** The keeper's private conversation with the operator, oldest first. */
  function keeperTalkBlock(alias) {
    var section = block("Conversation");
    if (!keeperThreadsReady()) {
      section.appendChild(emptyNote(KEEPER_TALK_LATER));
      return section;
    }
    var messages = list(portal.keeperMessages(alias)).filter(Boolean).slice().sort(bySeq);
    var failed = ui.keeperThread === alias && ui.keeperThreadState === "failed";
    if (failed) section.appendChild(el("p", "reason keeper-talk-error", KEEPER_TALK_FAILED));
    if (!messages.length) {
      if (!failed) section.appendChild(emptyNote(ui.keeperThreadState === "loading" ? KEEPER_TALK_LOADING : KEEPER_TALK_EMPTY));
      return section;
    }
    messages.forEach(function (message) {
      var mine = message.direction === "question";
      var bubble = el("div", "msg keeper-msg" + (mine ? " is-human" : ""));
      var meta = el("div", "msg-meta");
      meta.appendChild(el("span", "msg-from", mine ? "you" : alias));
      var when = el("span", "msg-when");
      when.appendChild(el("span", "msg-time", clock(message.at)));
      // How far the operator's own question got. No word yet is not a failure.
      var delivery = mine ? str(message.delivery) : "";
      if (delivery) when.appendChild(el("span", "msg-delivery" + (DELIVERY_WORDS[delivery] ? " is-" + delivery : ""), delivery));
      meta.appendChild(when);
      bubble.appendChild(meta);
      bubble.appendChild(el("p", "msg-body", str(message.body)));
      section.appendChild(bubble);
    });
    return section;
  }

  function composeOptions(room, alias) {
    var options = [];
    if (room) {
      options.push({ value: "room", text: "Room · " + (str(room.name) || "room") });
      list(room.agents).forEach(function (agent) {
        options.push({ value: "member:" + agent.id, text: Portal.memberLabel(agent, room), title: Portal.memberDetail(agent) });
      });
      if (room.keeper) options.push({ value: "keeper:" + room.keeper, text: "Keeper · " + room.keeper });
    } else if (alias) {
      options.push({ value: "keeper:" + alias, text: "Keeper · " + alias });
    }
    return options;
  }

  /** The action and arguments a message to the chosen target takes. */
  function composeAction(target, body) {
    var value = str(target);
    if (value.indexOf("keeper:") === 0) return { name: "keeper.message", args: keeperMessageArgs(value.slice(7), body) };
    if (!ui.roomId) return null;
    if (value.indexOf("member:") === 0) return { name: "room.message", args: roomMessageArgs(ui.roomId, body, value.slice(7)) };
    if (value === "room") return { name: "room.message", args: roomMessageArgs(ui.roomId, body, null) };
    return null;
  }

  /** The view the compose panel belongs to: an open room or a keeper. */
  function composeView() {
    if (ui.roomId) return "room:" + ui.roomId;
    // A keeper view is the inbox behind the alias, so drafts do not follow a reused alias.
    return ui.keeperAlias ? "keeper:" + ui.keeperAlias + "|" + keeperInbox(ui.keeperAlias) : null;
  }

  /** The draft of one target in one view. A keeper target is scoped to its inbox as well. */
  function composeDraftKey(view, target) {
    var value = str(target);
    var scope = value.indexOf("keeper:") === 0 ? "|" + keeperInbox(value.slice(7)) : "";
    return "compose|" + view + "|" + value + scope;
  }

  /** Shows on Send what a click would do with the words now in the box. */
  function showComposeSend() {
    var view = composeView();
    var planned = view ? composeAction(ui.targets.get(view), str(composeBody.value).trim()) : null;
    var sendable = canSend(planned);
    composeBody.disabled = !sendable;
    composeSend.disabled = !sendable;
    composeSend.title = sendable ? "" : SEND_LATER;
    if (sendable) showIntent(composeSend, planned.name, planned.args, "Send");
    else composeSend.textContent = "Send";
    composeReason.textContent = ui.composeMoved ? COMPOSE_MOVED_TEXT :
      sendable ? noteFor(planned.name, planned.args) : SEND_LATER + ".";
  }

  function renderCompose(room, alias) {
    var view = composeView();
    var options = composeOptions(room, alias);
    var values = options.map(function (option) { return option.value; });
    var target = ui.targets.get(view);
    if (values.indexOf(target) < 0) {
      target = values[0] || "";
      ui.targets.set(view, target);
    }
    composeTarget.textContent = "";
    options.forEach(function (option) {
      var node = el("option", null, option.text);
      node.value = option.value;
      if (option.title) node.title = option.title;
      composeTarget.appendChild(node);
    });
    composeTarget.value = target;
    // Each view and target keeps its own words; switching shows that target's draft.
    var draftKey = composeDraftKey(view, target);
    var moved = false;
    if (ui.composeShown !== draftKey) {
      // The box now belongs to another recipient. If the operator was typing in it, that was
      // not their doing (they would be on the "To" list or elsewhere): a recipient went away
      // or its inbox was replaced. The next keystroke must not land in the new draft unasked.
      moved = ui.composeShown !== null && doc.activeElement === composeBody;
      if (moved && typeof composeBody.blur === "function") composeBody.blur();
      composeBody.value = ui.drafts.get(draftKey) || "";
      ui.composeShown = draftKey;
      // Said until the operator types, picks a recipient or sends; later redraws do not wipe it.
      ui.composeMoved = moved;
    }
    showComposeSend();
  }

  function renderSheet() {
    var room = roomById(ui.roomId);
    var alias = room ? null : ui.keeperAlias;
    var currentThread = room && ui.roomThread?.roomId === room.id ? ui.roomThread : null;
    var position = threadPosition(currentThread);
    var toolsScroll = currentThread?.tools?.scrollTop || 0;
    var sheetScroll = currentThread ? sheetBody.scrollTop : 0;
    var goalScroll = currentThread ? sheetGoals.querySelector?.(".room-goal-cards")?.scrollTop || 0 : 0;
    sheetEl.hidden = !room && !alias;
    sheetEl.classList.toggle("is-room-chat", Boolean(room));
    sheetBody.textContent = "";
    sheetGoals.textContent = "";
    sheetActions.textContent = "";
    sheetTitle.title = room ? str(room.path) : "";
    if (room) {
      sheetEl.setAttribute("aria-label", "Room " + str(room.name));
      sheetTitle.textContent = str(room.name) || "room";
      renderRoomKeeper(room);
      sheetGoals.appendChild(goalsBlock(room));
      var goalCards = sheetGoals.querySelector?.(".room-goal-cards");
      if (goalCards) goalCards.scrollTop = goalScroll;
      var menu = managementTrigger({ kind: "room", room: room.id, id: room.id, label: room.name, sheet: true });
      if (menu) sheetActions.appendChild(menu);
      var tools = el("div", "room-sheet-tools");
      var narrow = viewport().w < 900;
      var picker = renderInvitePicker(room);
      var alerts = alertsBlock(room);
      if (alerts) tools.appendChild(alerts);
      if (narrow) {
        tools.appendChild(membersBlock(room, picker));
        var selected = list(room.agents).find(function (agent) { return agent.id === ui.memberId; });
        if (selected) tools.appendChild(memberDetailBlock(room, selected));
      }
      if (!narrow && picker) tools.appendChild(picker);
      // Wide tools and narrow sheet reading positions are separate from the conversation.
      if (tools.children.length) sheetBody.appendChild(tools);
      tools.scrollTop = toolsScroll;
      renderRoomThread(room, position);
      ui.roomThread.tools = tools;
      renderCompose(room, null);
      sheetBody.scrollTop = sheetScroll;
      return;
    }
    ui.roomThread = null;
    if (alias) {
      var keeper = data.keepers.get(alias) || null;
      sheetEl.setAttribute("aria-label", "Keeper " + alias);
      sheetTitle.textContent = alias;
      var reach = !keeper ? "not registered" : keeper.reachable === false ? "unreachable" : keeper.reachable === true ? "reachable" : "unknown";
      sheetSub.textContent = ["Keeper", keeper && str(keeper.harness), reach].filter(Boolean).join(" · ");
      var reachBlock = block("Reachability");
      reachBlock.appendChild(el("p", "reach" + (reach === "reachable" ? "" : " is-offline"),
        reach === "reachable" ? "Reachable" : reach === "unreachable" ? "Unreachable" :
        reach === "not registered" ? "Not registered on this machine" : "Unknown"));
      var serverLine = keeper ? Portal.serverKeeperLine(keeper, "s-row keeper-server") : null;
      if (serverLine) reachBlock.appendChild(serverLine);
      var keeperMenu = managementTrigger({ kind: "keeper", id: alias, label: alias });
      if (keeperMenu) reachBlock.appendChild(keeperMenu);
      sheetBody.appendChild(reachBlock);
      sheetBody.appendChild(keeperRoomsBlock(alias));
      sheetBody.appendChild(keeperTalkBlock(alias));
      var sets = keeper ? list(keeper.sets).filter(function (name) { return typeof name === "string"; }) : [];
      if (sets.length) {
        var setsBlock = block("Saved sets");
        setsBlock.appendChild(el("p", "s-row", sets.join(", ")));
        sheetBody.appendChild(setsBlock);
      }
      renderCompose(null, alias);
    }
  }

  // ── Events ────────────────────────────────────────────────────────────
  backBtn.addEventListener("click", closeAll);
  sheetClose.addEventListener("click", closeAll);
  Portal.bindComposerSend(composeBody, composeSend);
  composeBody.addEventListener("input", function () {
    ui.composeMoved = false;
    if (ui.composeShown) ui.drafts.set(ui.composeShown, composeBody.value);
    // A line about the last send is done with once the operator writes the next words.
    var view = composeView();
    var planned = view ? composeAction(ui.targets.get(view), "") : null;
    if (planned) clearPassingNote(planned.name, planned.args);
    showComposeSend();
  });
  composeTarget.addEventListener("change", function () {
    var view = composeView();
    if (!view) return;
    var value = str(composeTarget.value);
    ui.targets.set(view, value);
    if (ui.roomId) ui.memberId = value.indexOf("member:") === 0 ? value.slice(7) : null;
    // The operator chose this recipient: the box follows without giving up the focus.
    ui.composeShown = null;
    ui.composeMoved = false;
    render();
  });
  composeForm.addEventListener("submit", function (event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    var view = composeView();
    if (!view) return;
    var draftKey = composeDraftKey(view, str(ui.targets.get(view)));
    ui.drafts.set(draftKey, composeBody.value);
    var text = str(composeBody.value).trim();
    var planned = composeAction(ui.targets.get(view), text);
    if (!text || !canSend(planned)) return;
    ui.composeMoved = false;
    // The message shows when it arrives on the stream. Only this target's draft is cleared,
    // and only if it still holds exactly what was sent.
    var roomAtSend = ui.roomId;
    requestAction(planned.name, planned.args, function (sent) {
      var sentText = str(sent.body);
      if (clearDraftIfSent(draftKey, sentText) && ui.composeShown === draftKey) composeBody.value = "";
      if (roomAtSend && ui.roomThread?.roomId === roomAtSend) ui.roomThread.jump = true;
    });
  });
  doc.addEventListener("pointerdown", function (event) {
    if (!ui.manage || managementBox.contains?.(event.target) || keyed.get(ui.manage.opener)?.contains?.(event.target)) return;
    closeManagement();
    managementBox.hidden = true;
    renderManagementNotice();
  });
  // Use click rather than pointerdown: a redraw on pointerdown would
  // replace the room cap (or other control) before its own click can run.
  doc.addEventListener("click", function (event) {
    if ((!ui.archiveOpen && !ui.keeperOpen) || ui.dragging ||
        event.target?.closest?.(".keeper-plus, .keeper-open-panel, .archive-box")) return;
    if (ui.keeperOpen && Portal.hasKeeperNameDraft(ui.keeperOpenView)) return;
    dismissFleetPanel(false);
  });
  doc.addEventListener("keydown", function (event) {
    if (event.key !== "Escape" || ui.dragging) return;
    if (ui.manage) {
      var opener = ui.manage.opener;
      closeManagement();
      renderManagement();
      if (opener) focusKey(opener);
      if (typeof event.preventDefault === "function") event.preventDefault();
      return;
    }
    if ((ui.archiveOpen || ui.keeperOpen) && !ui.roomId && (!ui.keeperAlias || viewport().w >= 900)) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      dismissFleetPanel(true);
      return;
    }
    if (ui.roomId || ui.keeperAlias) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeAll();
    }
  });
  if (typeof root.addEventListener === "function") root.addEventListener("resize", scheduleRender);

  var STATUS_TEXT = {
    connecting: "Connecting…",
    live: "Live",
    reconnecting: "Reconnecting… what you see may be out of date",
    failed: "Not connected",
    no_token: "No portal token"
  };

  var portal = Portal.connect({
    theme: "orrery",
    onChange: function (next) {
      data = next;
      ui.loaded = true;
      scheduleRender();
    },
    onStatus: function (status) {
      ui.phase = status && typeof status.phase === "string" ? status.phase : "unknown";
      ui.detail = str(status && status.detail);
      statusEl.textContent = STATUS_TEXT[ui.phase] || "Status unknown";
      statusEl.title = ui.detail;
      statusEl.className = "status" + (ui.phase === "live" ? " is-live" : ui.phase === "reconnecting" ? " is-warn" :
        ui.phase === "failed" || ui.phase === "no_token" ? " is-bad" : "");
      scheduleRender();
    }
  });

  render();
})(typeof globalThis !== "undefined" ? globalThis : this);
