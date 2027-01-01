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
  var KNOWN_AGENT_STATES = { working: true, idle: true, stick: true, held: true, lost: true, restarting: true, recovering: true };
  var KNOWN_ROOM_STATES = { open: true, down: true, moving: true };
  // A distinct silhouette for each kind. Color is secondary to shape.
  var NEED_KINDS = {
    blocker: { tag: "Blocker", cls: "blocker", path: "M8 1 15 8 8 15 1 8Z" },
    held_worker: { tag: "Held", cls: "held", path: "M3 2h4v12H3zM9 2h4v12H9z" },
    reconfirm: { tag: "Reconfirm", cls: "reconfirm", path: "M8 1 15 14H1Z" },
    lost_agent: { tag: "Lost", cls: "lost", path: "M2 6h12v4H2z" },
    long_tool: { tag: "Long tool", cls: "long-tool", path: "M5 1h6l4 4v6l-4 4H5l-4-4V5z" },
    model_silence: { tag: "Model silent", cls: "model-silence", path: "M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm-1 3h2v5H7zm0 6h2v2H7z" },
    queued_input: { tag: "Waiting input", cls: "queued-input", path: "M1 2h14v3H1zM1 7h10v3H1zM1 12h6v3H1z" },
    held_delivery: { tag: "Delivery held", cls: "held-delivery", path: "M1 3h14v10H1zM1 3l7 6 7-6" }
  };
  var UNKNOWN_NEED = { tag: "Unknown", cls: "unknown", path: "M3 3h10v10H3z" };
  var ACTION_LABELS = {
    "blocker.answer": "Answer",
    "blocker.confirm": "Keep",
    "goal.confirm": "Keep",
    "goal.close": "Close goal",
    "room.message": "Send",
    "keeper.message": "Send",
    "keeper.assign": "Assign",
    "map.place_patch": "Place patch",
    "worker.resume": "Resume",
    "worker.restart": "Restart…",
    "worker.ack_reminder": "Send ack reminder…",
    "room.up": "Bring room up",
    "worker.pause": "Pause…",
    "worker.stop": "Stop…",
    "worker.remove": "Remove…",
    "worker.interrupt": "Interrupt…"
  };
  // The catalogue's own "confirm" decides; this list only adds caution, never removes it.
  var ALWAYS_CONFIRM = {
    "room.up": true, "worker.restart": true, "worker.ack_reminder": true,
    "worker.pause": true, "worker.stop": true, "worker.remove": true, "worker.interrupt": true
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
  var KEEPER_TALK_SCOPE = "Shows messages sent to the keeper’s inbox and replies. Chat typed directly in the keeper’s desktop or Remote Control session stays there.";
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
          var topLane = Math.min(CAPTION_H, h);
          var orbitH = Math.max(0, h - topLane);
          var radius = Math.min(w, orbitH) / 2 - pad;
          cells[i2] = { cx: x + w / 2, cy: y + topLane + orbitH / 2, R: radius, w: w, x: x, y: y, h: h, topLane: topLane };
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

  function startSlotDiameter(orbD) {
    return Math.min(48, Math.max(34, orbD * 0.72));
  }

  function orbitMinCenterWidth(isKeeper) {
    return isKeeper ? 76 : 64;
  }

  function singleRingRadius(count, spacing, minR) {
    if (count <= 0) return minR;
    return Math.max(minR, Math.ceil((count * spacing) / (2 * Math.PI) + 1e-6));
  }

  function keeperLabelNeedWidth(label, isKeeper, compact) {
    if (typeof label !== "string" || !label) return 0;
    var perChar = compact ? 6.8 : 8.0;
    var chrome = isKeeper ? (compact ? 24 : 30) : (compact ? 12 : 16);
    return Math.min(220, Math.ceil(label.length * perChar + chrome));
  }

  function labelFitRadius(label, isKeeper, orbD) {
    var needW = keeperLabelNeedWidth(label, isKeeper, false);
    if (!needW) return 0;
    // Grow small rings just enough that the full keeper label fits centered
    // with clear air inside the ring and clear of orbs (including their 116% SVG halo).
    return Math.ceil(needW / 2 + orbD * 0.58 + 10);
  }

  function computeOrbitDecoration(cell, r, chosenD, ringItems, isKeeper, label) {
    var topMost = ringItems.reduce(function (top, room) {
      return Math.min(top, room.y - cell.cy - chosenD / 2);
    }, -r);
    var captionTop = topMost - 32;
    var hasLabel = typeof label === "string" && label.length > 0;
    var fullNeedW = hasLabel ? keeperLabelNeedWidth(label, isKeeper, false) : 132;
    var compactNeedW = hasLabel ? keeperLabelNeedWidth(label, isKeeper, true) : orbitMinCenterWidth(isKeeper);
    var capHalfW = hasLabel ? chosenD * 0.58 : chosenD / 2;
    var roomGap = hasLabel ? 8 : 5;
    var bestCenter = { y: 0, w: 0, compact: false };
    if (ringItems.length === 0 && r >= 44) {
      var innerW = Math.floor(Math.min(220, Math.max(0, r * 2 - 24)));
      bestCenter = { y: 0, w: innerW, compact: hasLabel ? innerW < fullNeedW : innerW < 156 };
    } else if (r >= 48) {
      var findCenter = function (chipHalfH, edgePad, maxShiftRatio, targetW) {
        var best = { y: 0, w: 0 };
        var maxShiftY = Math.max(0, Math.floor(r * maxShiftRatio));
        var candidatesY = [0];
        for (var sy = 4; sy <= maxShiftY; sy += 4) {
          candidatesY.push(sy);
          candidatesY.push(-sy);
        }
        for (var ci = 0; ci < candidatesY.length; ci++) {
          var cy = candidatesY[ci];
          var farY = Math.abs(cy) + chipHalfH;
          if (farY >= r - edgePad) continue;
          var clearHalfW = Math.sqrt(Math.max(0, (r - edgePad) * (r - edgePad) - farY * farY));
          for (var ri = 0; ri < ringItems.length; ri++) {
            var rx = ringItems[ri].x - cell.cx;
            var ry = ringItems[ri].y - cell.cy;
            var roomTop = ry - capHalfW - 3;
            var roomDialBottom = ry + capHalfW + 2;
            var roomBottom = ry + chosenD / 2 + LABEL_H + 3;
            if (roomBottom > cy - chipHalfH && roomTop < cy + chipHalfH) {
              var inLabelBand = hasLabel && (cy + chipHalfH > roomDialBottom) && (cy - chipHalfH < roomBottom);
              var blockerHalfW = inLabelBand ? Math.max(capHalfW, 44) : capHalfW;
              var gap = Math.abs(rx) - blockerHalfW - roomGap;
              if (gap < clearHalfW) clearHalfW = Math.max(0, gap);
            }
          }
          var cw = Math.floor(Math.min(220, clearHalfW * 2));
          if (cw > best.w + 6 || (cw >= targetW && Math.abs(cy) < Math.abs(best.y) && best.w >= targetW)) {
            best = { y: cy, w: cw };
          }
          if (cy === 0 && cw >= targetW) break;
        }
        return best;
      };
      var normalFit = findCenter(15, 10, 0.36, fullNeedW);
      if (normalFit.w >= fullNeedW) {
        bestCenter = { y: normalFit.y, w: normalFit.w, compact: false };
      } else {
        var compactFit = findCenter(12, 8, 0.44, compactNeedW);
        if (hasLabel) {
          if (compactFit.w >= compactNeedW) bestCenter = { y: compactFit.y, w: compactFit.w, compact: true };
          else bestCenter = { y: normalFit.y, w: Math.max(normalFit.w, compactFit.w), compact: true };
        } else if (compactFit.w > normalFit.w) {
          bestCenter = { y: compactFit.y, w: compactFit.w, compact: true };
        } else {
          bestCenter = { y: normalFit.y, w: normalFit.w, compact: normalFit.w < 132 };
        }
      }
    }
    var captionWidth = Math.max(0, Math.min(220, cell.w - 12));
    var isCentered = hasLabel
      ? (bestCenter.compact ? bestCenter.w >= compactNeedW : bestCenter.w >= fullNeedW)
      : bestCenter.w >= orbitMinCenterWidth(isKeeper);
    return {
      captionTop: captionTop,
      captionWidth: captionWidth,
      isCentered: isCentered,
      centerWidth: bestCenter.w,
      centerY: bestCenter.y,
      centerCompact: bestCenter.compact
    };
  }

  function orbitCaptionBox(cell, deco) {
    return deco.isCentered
      ? { left: cell.cx - deco.centerWidth / 2, right: cell.cx + deco.centerWidth / 2,
        top: cell.cy + deco.centerY - 15, bottom: cell.cy + deco.centerY + 15 }
      : { left: cell.cx - deco.captionWidth / 2, right: cell.cx + deco.captionWidth / 2,
        top: cell.cy + deco.captionTop, bottom: cell.cy + deco.captionTop + 26 };
  }

  function pointClearsRooms(pt, rooms, minGap) {
    for (var i = 0; i < rooms.length; i++) {
      if (Math.hypot(pt.x - rooms[i].x, pt.y - rooms[i].y) < minGap) return false;
    }
    return true;
  }

  function circleBoxClearance(cx, cy, radius, box) {
    if (!box) return Infinity;
    var nearestX = Math.max(box.left, Math.min(cx, box.right));
    var nearestY = Math.max(box.top, Math.min(cy, box.bottom));
    return Math.hypot(cx - nearestX, cy - nearestY) - radius;
  }

  function placeDetachedStartSlot(cell, r, rooms, orbHalf, slotR, W, H, captionBox) {
    var minX = Math.max(slotR + 6, cell.x + slotR + 4);
    var maxX = Math.min(W - slotR - 6, cell.x + cell.w - slotR - 4);
    var minY = Math.max(slotR + 6, cell.y + slotR + 4);
    var maxY = Math.min(H - slotR - 6, cell.y + cell.h - slotR - 4);
    var clampPt = function (pt) {
      return {
        x: minX <= maxX ? Math.max(minX, Math.min(maxX, pt.x)) : (minX + maxX) / 2,
        y: minY <= maxY ? Math.max(minY, Math.min(maxY, pt.y)) : (minY + maxY) / 2
      };
    };
    var outerDist = r + orbHalf + slotR + 8;
    var tightDist = r + orbHalf + slotR + 4;
    var candidates = [];
    [45, 135, 315, 225, 90, 270].forEach(function (deg) {
      candidates.push(clampPt(polar(cell.cx, cell.cy, outerDist, deg)));
      candidates.push(clampPt(polar(cell.cx, cell.cy, tightDist, deg)));
    });
    candidates.push(clampPt({ x: cell.x + cell.w - slotR - 4, y: cell.y + cell.topLane + slotR + 4 }));
    candidates.push(clampPt({ x: cell.x + cell.w - slotR - 4, y: cell.y + cell.h - slotR - 4 }));
    candidates.push(clampPt({ x: cell.x + slotR + 4, y: cell.y + cell.topLane + slotR + 4 }));
    candidates.push(clampPt({ x: cell.x + slotR + 4, y: cell.y + cell.h - slotR - 4 }));

    var best = null;
    candidates.forEach(function (pt, idx) {
      var minRoomClear = Infinity;
      for (var i = 0; i < rooms.length; i++) {
        var clear = Math.hypot(pt.x - rooms[i].x, pt.y - rooms[i].y) - (orbHalf + slotR);
        if (clear < minRoomClear) minRoomClear = clear;
        var labelClear = circleBoxClearance(pt.x, pt.y, slotR, {
          left: rooms[i].x - Math.max(orbHalf, 38),
          right: rooms[i].x + Math.max(orbHalf, 38),
          top: rooms[i].y + orbHalf,
          bottom: rooms[i].y + orbHalf + LABEL_H
        });
        if (labelClear < minRoomClear) minRoomClear = labelClear;
      }
      var capClear = circleBoxClearance(pt.x, pt.y, slotR, captionBox);
      var minClear = Math.min(minRoomClear, capClear);
      var avoidsTopLeft = !(pt.x - slotR < 220 && pt.y - slotR < 110);
      var clearOk = minClear >= 8;
      var tightOk = minClear >= 4;
      if (!best ||
        (clearOk && !best.clearOk) ||
        (clearOk && best.clearOk && avoidsTopLeft && !best.avoidsTopLeft) ||
        (!clearOk && !best.clearOk && (
          (tightOk && !best.tightOk) ||
          (tightOk === best.tightOk && minClear > best.minClear + 0.5)
        ))) {
        best = { x: pt.x, y: pt.y, minClear: minClear, clearOk: clearOk, tightOk: tightOk, avoidsTopLeft: avoidsTopLeft };
      }
    });
    return { x: best.x, y: best.y, detached: true };
  }

  /**
   * Places orbits and their rooms inside a width x height stage.
   * orbits: [{ id, count, hasStartSlot? }]. Returns positions relative to the stage's top left.
   */
  function computeFleetLayout(orbits, width, height) {
    var W = Math.max(0, Number(width) || 0);
    var H = Math.max(0, Number(height) || 0);
    var list = Array.isArray(orbits) ? orbits : [];
    if (list.length === 0) return { scale: 1, orbD: ORB_D, spacing: ORB_D + ORB_GAP, orbits: [] };
    var tryPack = function (singleRing, withLabelFit, requireFit) {
      var fallback = null;
      for (var step = 0; step <= 5; step++) {
        var scale = 1 - step * 0.1;
        var D = ORB_D * scale;
        var S = D + ORB_GAP * scale;
        var pad = D / 2 + LABEL_H;
        var minR = Math.max(S * 0.85, 68 * scale);
        var emptyMinR = Math.max(minR, 88 * scale);
        var needs = list.map(function (orbit) {
          var count = Math.max(0, orbit.count | 0) + (orbit.hasStartSlot ? 1 : 0);
          var isKeeper = orbit.isKeeper !== undefined ? Boolean(orbit.isKeeper) : orbit.id !== UNASSIGNED;
          var baseMinR = count === 0 ? emptyMinR : minR;
          var targetMinR = withLabelFit ? Math.max(baseMinR, labelFitRadius(orbit.label, isKeeper, D)) : baseMinR;
          return singleRing ? singleRingRadius(count, S, targetMinR) : neededRadius(count, S, targetMinR);
        });
        var packed = packOrbits(needs, W, H, pad);
        var candidate = { scale: scale, D: D, S: S, needs: needs, packed: packed };
        if (packed.score >= 1) return candidate;
        fallback = candidate;
        if (scale <= MIN_SCALE + 1e-9) break;
      }
      return requireFit ? null : fallback;
    };
    // Prefer a single evenly-spaced ring with room for centered keeper labels when it fits cleanly.
    // Never let label-fit radii crowd dials below base clearance: fall back to caption layout instead.
    var chosen =
      tryPack(true, true, true) ||
      tryPack(true, false, true) ||
      tryPack(false, true, true) ||
      tryPack(false, false, false);
    var result = { scale: chosen.scale, orbD: chosen.D, spacing: chosen.S, orbits: [] };
    list.forEach(function (orbit, index) {
      var cell = chosen.packed.cells[index];
      var baseCount = Math.max(0, orbit.count | 0);
      var hasSlot = Boolean(orbit.hasStartSlot);
      var r = Math.max(0, Math.min(cell.R, chosen.needs[index] * 1.15));
      var orbHalf = chosen.D / 2;
      var slotD = startSlotDiameter(chosen.D);
      var slotR = slotD / 2;
      var minSlotGap = orbHalf + slotR + 4;
      var placeRingPoints = function (countToPlace) {
        var placed = ringsFor(countToPlace, r, chosen.S);
        var overflow = placed.overflow;
        if (placed.overflow > 0 && placed.rings.length > 0) placed.rings[placed.rings.length - 1].n += placed.overflow;
        var pts = [];
        placed.rings.forEach(function (ring, ringIndex) {
          var startDeg = ring.n === 1 ? (ringIndex === 0 ? 0 : 180) : -180 / ring.n + (ringIndex % 2 ? 180 / ring.n : 0);
          for (var j = 0; j < ring.n; j++) {
            var point = polar(cell.cx, cell.cy, ring.r, startDeg + 360 * j / ring.n);
            pts.push({ x: point.x, y: point.y });
          }
        });
        return { points: pts, overflow: overflow };
      };
      var restRooms = placeRingPoints(baseCount).points;
      var rooms = restRooms;
      var startSlot = null;
      var needsDetachedSlot = false;
      if (hasSlot) {
        var withSlot = placeRingPoints(baseCount + 1);
        var slotPt = withSlot.points[baseCount] || null;
        var candidateRooms = withSlot.points.slice(0, baseCount);
        var fitsOnRing = withSlot.overflow === 0 && withSlot.points.length === baseCount + 1 &&
          Boolean(slotPt && pointClearsRooms(slotPt, candidateRooms, minSlotGap));
        if (fitsOnRing) {
          rooms = candidateRooms;
          startSlot = { x: slotPt.x, y: slotPt.y, detached: false };
        } else {
          rooms = restRooms;
          needsDetachedSlot = true;
        }
      }
      var openItems = startSlot && !startSlot.detached ? rooms.concat([startSlot]) : rooms;
      var decoItems = startSlot && !startSlot.detached && restRooms.length > 0 ? openItems.concat(restRooms) : openItems;
      var isKeeper = orbit.isKeeper !== undefined ? Boolean(orbit.isKeeper) : orbit.id !== UNASSIGNED;
      var deco = computeOrbitDecoration(cell, r, chosen.D, decoItems, isKeeper, orbit.label);
      if (needsDetachedSlot) {
        startSlot = placeDetachedStartSlot(cell, r, rooms, orbHalf, slotR, W, H, orbitCaptionBox(cell, deco));
      }
      result.orbits.push({ id: orbit.id, x: cell.cx, y: cell.cy, r: r, rooms: rooms, restRooms: restRooms, startSlot: startSlot,
        captionTop: deco.captionTop, captionWidth: deco.captionWidth, isCentered: deco.isCentered,
        centerWidth: deco.centerWidth, centerY: deco.centerY, centerCompact: deco.centerCompact });
    });
    return result;
  }

  var CORE_D = 148;
  var FOCUS_CAP_H = 26;
  var FOCUS_EDGE_PAD = 8;

  /** The room core and its member satellites inside a width x height area. */
  function computeFocusLayout(count, width, height) {
    var W = Math.max(0, Number(width) || 0);
    var H = Math.max(0, Number(height) || 0);
    var n = Math.max(0, count | 0);
    var startDeg = n === 1 ? 0 : n === 2 ? -35 : n === 3 ? -30 : n % 4 === 0 ? -180 / n : n % 2 === 0 ? 0 : -32;
    var dirs = [];
    var maxAbsX = 0;
    var topSpan = 0;
    var botSpan = 0;
    for (var i = 0; i < n; i++) {
      var rad = (startDeg + 360 * i / n) * Math.PI / 180;
      var dx = Math.cos(rad);
      var dy = Math.sin(rad);
      dirs.push({ dx: dx, dy: dy });
      if (Math.abs(dx) > maxAbsX) maxAbsX = Math.abs(dx);
      if (-dy > topSpan) topSpan = -dy;
      if (dy > botSpan) botSpan = dy;
    }
    var vSpan = topSpan + botSpan;
    var sinHalf = n >= 2 ? Math.sin(Math.PI / n) : 1;

    function fitAt(s) {
      var coreD = CORE_D * s;
      var satD = SAT_D * s;
      var satOuterR = satD * 0.57;
      var coreGap = Math.max(10, 20 * s);
      var peerGap = Math.max(8, 12 * s);
      var capH = FOCUS_CAP_H * Math.max(0.82, s);
      var satHalfW = Math.max(satOuterR, 56 * Math.max(0.8, s));
      var rMinCore = coreD / 2 + satOuterR + coreGap;
      var rMinPeer = n >= 2 ? (2 * satOuterR + peerGap) / (2 * sinHalf) : 0;
      var rMin = n > 0 ? Math.max(rMinCore, rMinPeer) : 0;
      var topPad = topSpan > 0 ? satOuterR + capH + FOCUS_EDGE_PAD : coreD / 2 + FOCUS_EDGE_PAD;
      var botPad = botSpan > 0 ? satOuterR + capH + FOCUS_EDGE_PAD : coreD / 2 + FOCUS_EDGE_PAD;
      var rMaxV = vSpan > 0 ? (H - topPad - botPad) / vSpan : 210;
      var rMaxH = maxAbsX > 0 ? (W / 2 - satHalfW - FOCUS_EDGE_PAD) / maxAbsX : 210;
      var coreFits = coreD + 2 * FOCUS_EDGE_PAD <= H && coreD + 2 * FOCUS_EDGE_PAD <= W;
      var rMax = Math.min(210, rMaxV, rMaxH);
      return {
        s: s, coreD: coreD, satD: satD, satOuterR: satOuterR,
        topPad: topPad, botPad: botPad, rMin: rMin, rMax: rMax,
        fits: coreFits && rMax >= rMin
      };
    }

    var chosen = fitAt(1);
    if (!chosen.fits) {
      var lo = 0.42;
      var hi = 1;
      if (fitAt(lo).fits) {
        for (var step = 0; step < 18; step++) {
          var mid = (lo + hi) / 2;
          if (fitAt(mid).fits) lo = mid;
          else hi = mid;
        }
        chosen = fitAt(lo);
      } else {
        chosen = fitAt(lo);
      }
    }

    var maxRForBounds = Math.max(0, Math.min(
      maxAbsX > 0 ? (W / 2) / maxAbsX : 210,
      vSpan > 0 ? H / vSpan : 210
    ));
    var r = chosen.fits
      ? Math.min(chosen.rMax, Math.max(chosen.rMin, Math.min(190, chosen.rMax)))
      : Math.max(0, Math.min(chosen.rMax, maxRForBounds));
    if (!(r >= 0)) r = 0;
    var cx = W / 2;
    var cy = H / 2;
    if (n > 0 && vSpan > 0) {
      var topNeed = chosen.fits ? Math.max(chosen.coreD / 2 + FOCUS_EDGE_PAD, r * topSpan + chosen.topPad) : r * topSpan;
      var botNeed = chosen.fits ? Math.max(chosen.coreD / 2 + FOCUS_EDGE_PAD, r * botSpan + chosen.botPad) : r * botSpan;
      cy = (H + topNeed - botNeed) / 2;
      var minCy = Math.min(H / 2, r * topSpan);
      var maxCy = Math.max(H / 2, H - r * botSpan);
      cy = Math.max(minCy, Math.min(maxCy, cy));
    }
    var captionMaxW = n >= 2
      ? Math.max(76, Math.min(150, Math.floor(2 * r * sinHalf - 12)))
      : 150;
    var members = [];
    for (var j = 0; j < n; j++) {
      members.push({ x: cx + r * dirs[j].dx, y: cy + r * dirs[j].dy });
    }
    return {
      cx: cx, cy: cy, r: r,
      coreD: chosen.coreD, satD: chosen.satD, scale: chosen.s,
      captionMaxW: captionMaxW,
      members: members
    };
  }

  /**
   * True when a room has no keeper, no joined/lost members, no configured workers,
   * no goals/blockers, and no message/event history (e.g. an auto-created empty
   * session directory). Kept off the world map while remaining accessible via
   * Find room, direct open, Reopen, and the collapsed tray.
   */
  function isEmptyUnassignedRoom(room) {
    if (!room || room.empty_unassigned !== true) return false;
    if (typeof room.keeper === "string" && room.keeper) return false;
    if (room.state === "moving") return false;
    if (Array.isArray(room.agents) && room.agents.length > 0) return false;
    if (Array.isArray(room.management_workers) && room.management_workers.length > 0) return false;
    if (Array.isArray(room.goals) && room.goals.length > 0) return false;
    if (Array.isArray(room.blockers) && room.blockers.length > 0) return false;
    if (room.last_message || room.last_activity_at) return false;
    return true;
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
      if (!alias) {
        if (!isEmptyUnassignedRoom(room)) unassigned.rooms.push(room);
        return;
      }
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

  // ── Regions geometry & free invertible world camera (pure, exported) ──
  var WORLD_MIN_ZOOM = 0.25;
  var WORLD_MAX_ZOOM = 2.6;
  var WORLD_DEFAULT_MAX_ZOOM = 1.15;
  var WORLD_FIT_PAD = 72;
  var REGION_CAP_D = 37;
  var REGION_PALETTE = [
    "#7acdf2", "#f0b37e", "#bca6f7", "#7de0bc", "#f29cb6",
    "#92b6fb", "#a9dc8e", "#f2cf7e", "#79d8de", "#e6a0e6"
  ];
  var REGION_UNASSIGNED_COLOR = "#849ab2";
  var REGION_NEIGHBOR_MARGIN = 148;
  var REGION_FOREIGN_ARM_CLEARANCE = 54;
  var REGION_TERRAIN_TILE = 600;

  function regionColorForKey(key, isKeeper) {
    if (!isKeeper || !key || key === UNASSIGNED) return REGION_UNASSIGNED_COLOR;
    var hash = 2166136261 >>> 0;
    for (var i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b) >>> 0;
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
    hash = (hash ^ (hash >>> 16)) >>> 0;
    return REGION_PALETTE[hash % REGION_PALETTE.length];
  }

  function clampCameraScale(scale) {
    var n = Number(scale);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return Math.max(WORLD_MIN_ZOOM, Math.min(WORLD_MAX_ZOOM, n));
  }

  function worldCameraStorageKey(worldId) {
    var raw = String(worldId || "").trim();
    if (!raw) return "orrery.cam.default";
    if (/^[a-z0-9-]{1,28}$/.test(raw)) return "orrery.cam." + raw;
    // Collision-free 16-hex digest for long or non-alphanumeric world IDs (29 chars <= 41 limit).
    var h1 = 2166136261 >>> 0;
    var h2 = 3735928559 >>> 0;
    for (var i = 0; i < raw.length; i++) {
      var ch = raw.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (ch + i + 1), 2246822519) >>> 0;
    }
    h1 ^= h1 >>> 16; h1 = Math.imul(h1, 0x85ebca6b) >>> 0; h1 = (h1 ^ (h1 >>> 16)) >>> 0;
    h2 ^= h2 >>> 15; h2 = Math.imul(h2, 0xc2b2ae35) >>> 0; h2 = (h2 ^ (h2 >>> 16)) >>> 0;
    return "orrery.cam.h" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function lerpNum(a, b, t) {
    return a + (b - a) * t;
  }

  function effectivePoseScale(cam) {
    var raw = Number(cam && cam.scale);
    if (!Number.isFinite(raw) || raw <= 0) return 1;
    return Math.max(0.25, Math.min(6, raw));
  }

  function projectWorldPoint(wx, wy, cam, vw, vh) {
    var scale = effectivePoseScale(cam);
    var cx = cam && Number.isFinite(cam.x) ? cam.x : 0;
    var cy = cam && Number.isFinite(cam.y) ? cam.y : 0;
    return {
      x: (wx - cx) * scale + vw / 2,
      y: (wy - cy) * scale + vh / 2
    };
  }

  function unprojectScreenPoint(sx, sy, cam, vw, vh) {
    var scale = effectivePoseScale(cam);
    var cx = cam && Number.isFinite(cam.x) ? cam.x : 0;
    var cy = cam && Number.isFinite(cam.y) ? cam.y : 0;
    return {
      x: (sx - vw / 2) / scale + cx,
      y: (sy - vh / 2) / scale + cy
    };
  }

  function capDiameterForScale(scale) {
    var clamped = clampCameraScale(scale);
    return Math.max(22, Math.min(48, Math.round(REGION_CAP_D * Math.max(0.60, Math.min(1.25, clamped)))));
  }

  function worldToScreen(wx, wy, cam, vw, vh) {
    var scale = clampCameraScale(cam && cam.scale);
    var cx = cam && Number.isFinite(cam.x) ? cam.x : 0;
    var cy = cam && Number.isFinite(cam.y) ? cam.y : 0;
    return {
      x: (wx - cx) * scale + vw / 2,
      y: (wy - cy) * scale + vh / 2
    };
  }

  function screenToWorld(sx, sy, cam, vw, vh) {
    var scale = clampCameraScale(cam && cam.scale);
    var cx = cam && Number.isFinite(cam.x) ? cam.x : 0;
    var cy = cam && Number.isFinite(cam.y) ? cam.y : 0;
    return {
      x: (sx - vw / 2) / scale + cx,
      y: (sy - vh / 2) / scale + cy
    };
  }

  function zoomCameraAt(cam, nextScale, sx, sy, vw, vh) {
    var clamped = clampCameraScale(nextScale);
    var anchor = screenToWorld(sx, sy, cam, vw, vh);
    return {
      x: anchor.x - (sx - vw / 2) / clamped,
      y: anchor.y - (sy - vh / 2) / clamped,
      scale: clamped
    };
  }

  function smin(a, b, k) {
    var h = Math.max(k - Math.abs(a - b), 0);
    return Math.min(a, b) - (h * h) / (4 * k);
  }

  function pointToSegDist(px, py, ax, ay, bx, by) {
    var dx = bx - ax, dy = by - ay;
    var lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
    var t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function sortRoomCoords(rooms) {
    return (rooms || []).slice().sort(function (a, b) {
      return (a.x - b.x) || (a.y - b.y);
    });
  }

  function groupGeometryKey(group) {
    var r = function (v) { return Math.round(v * 10) / 10; };
    var sorted = sortRoomCoords(group.rooms);
    var anchor = group.isKeeper ? (r(group.x) + "," + r(group.y)) : "none";
    return (group.isKeeper ? "k:" : "u:") + anchor + "|" + sorted.map(function (pt) {
      return r(pt.x) + "," + r(pt.y);
    }).join(";");
  }

  function buildRegionField(group, foreignNodes) {
    var sorted = sortRoomCoords(group.rooms);
    var foreign = foreignNodes || [];
    if (!group.isKeeper) {
      if (sorted.length === 0) return null;
      return function (x, y) {
        var d = Infinity;
        for (var i = 0; i < sorted.length; i++) {
          var rm = sorted[i];
          var c = Math.hypot(x - rm.x, y - (rm.y + 10)) - 60;
          d = i === 0 ? c : smin(d, c, 72);
        }
        return d;
      };
    }
    var u = group.x, v = group.y;
    // Empty registered keeper keeps a generous compact boundary enclosing its diamond + label.
    if (sorted.length === 0) {
      return function (x, y) {
        return Math.hypot(x - u, y - (v + 10)) - 76;
      };
    }
    var arms = [];
    var lobes = [];
    for (var i = 0; i < sorted.length; i++) {
      var rx = sorted[i].x, ry = sorted[i].y;
      var blocked = false;
      for (var f = 0; f < foreign.length; f++) {
        if (pointToSegDist(foreign[f].x, foreign[f].y, u, v, rx, ry) < REGION_FOREIGN_ARM_CLEARANCE) {
          blocked = true;
          break;
        }
      }
      var ax = rx - u, ay = ry + 11 - v;
      var lenSq = ax * ax + ay * ay;
      if (blocked || lenSq < 1e-4) {
        lobes.push([rx, ry + 11]);
      } else {
        arms.push([ax, ay, 1 / lenSq]);
      }
    }
    return function (x, y) {
      var dx = x - u, dy = y - v;
      var d = Math.hypot(dx, dy) - 62;
      for (var i = 0; i < arms.length; i++) {
        var arm = arms[i];
        var t = Math.max(0, Math.min(1, (arm[0] * dx + arm[1] * dy) * arm[2]));
        var rad = 46 + 24 * t;
        var dist = Math.hypot(dx - t * arm[0], dy - t * arm[1]) - rad;
        d = smin(d, dist, 102);
      }
      for (var j = 0; j < lobes.length; j++) {
        var lobe = Math.hypot(x - lobes[j][0], y - lobes[j][1]) - 62;
        d = Math.min(d, lobe);
      }
      return d;
    };
  }

  // World-aligned lattice isoline tracer (strictly independent of camera pan/zoom).
  function traceRegionIsoline(fn, step, minX, minY, maxX, maxY, levels) {
    var s = Math.max(1, step || 4);
    var lvls = levels || [0];
    var x0 = Math.floor(minX / s) * s;
    var y0 = Math.floor(minY / s) * s;
    var x1 = Math.ceil(maxX / s) * s;
    var y1 = Math.ceil(maxY / s) * s;
    var cols = Math.max(2, Math.round((x1 - x0) / s) + 1);
    var rows = Math.max(2, Math.round((y1 - y0) / s) + 1);
    var segments = [];
    var row = new Float64Array(cols);
    var last = new Float64Array(cols);
    function cross(ax, ay, a, bx, by, b, h) {
      var denom = b - a;
      var f = Math.abs(denom) < 1e-12 ? 0.5 : (h - a) / denom;
      return [ax + (bx - ax) * f, ay + (by - ay) * f];
    }
    function tri(x, y, a, u, v, b, r, sv, c, h) {
      var al = a < h, bl = b < h, cl = c < h;
      if (al === bl && bl === cl) return;
      var pts = [];
      if (al !== bl) { var p1 = cross(x, y, a, u, v, b, h); pts.push(p1[0], p1[1]); }
      if (bl !== cl) { var p2 = cross(u, v, b, r, sv, c, h); pts.push(p2[0], p2[1]); }
      if (cl !== al) { var p3 = cross(r, sv, c, x, y, a, h); pts.push(p3[0], p3[1]); }
      if (pts.length === 4) segments.push(pts);
    }
    for (var rIdx = 0; rIdx < rows; rIdx++) {
      var y = y0 + rIdx * s;
      for (var cIdx = 0; cIdx < cols; cIdx++) {
        var x = x0 + cIdx * s;
        var a = row[cIdx] = fn(x, y);
        if (cIdx === 0 || rIdx === 0) continue;
        var b = row[cIdx - 1], c = last[cIdx - 1], d = last[cIdx];
        var lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
        for (var l = 0; l < lvls.length; l++) {
          var h = lvls[l];
          if (lo < h && h <= hi) {
            tri(x, y, a, x - s, y, b, x - s, y - s, c, h);
            tri(x, y, a, x, y - s, d, x - s, y - s, c, h);
          }
        }
      }
      var tmp = last; last = row; row = tmp;
    }
    return segments;
  }

  function groupWorldBounds(group) {
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    if (group.isKeeper) {
      minX = maxX = group.x;
      minY = maxY = group.y;
    }
    var rooms = group.rooms || [];
    for (var i = 0; i < rooms.length; i++) {
      if (rooms[i].x < minX) minX = rooms[i].x;
      if (rooms[i].x > maxX) maxX = rooms[i].x;
      if (rooms[i].y < minY) minY = rooms[i].y;
      if (rooms[i].y > maxY) maxY = rooms[i].y;
    }
    if (!Number.isFinite(minX)) return null;
    var pad = 96;
    return { minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
  }

  function boxesOverlapWithMargin(a, b, margin) {
    return !(a.maxX + margin < b.minX || b.maxX + margin < a.minX ||
             a.maxY + margin < b.minY || b.maxY + margin < a.minY);
  }

  // Chain unordered marching-squares segments into continuous polylines so
  // dashed strokes (e.g. No keeper) and rounded joins render smoothly.
  function chainSegments(segments) {
    if (!segments || segments.length === 0) return [];
    var adj = new Map();
    var ptKey = function (x, y) { return Math.round(x * 20) + "," + Math.round(y * 20); };
    var addEdge = function (k, idx, end) {
      var list = adj.get(k);
      if (!list) { list = []; adj.set(k, list); }
      list.push({ idx: idx, end: end });
    };
    for (var i = 0; i < segments.length; i++) {
      var s = segments[i];
      addEdge(ptKey(s[0], s[1]), i, 0);
      addEdge(ptKey(s[2], s[3]), i, 1);
    }
    var used = new Uint8Array(segments.length);
    var chains = [];
    for (var start = 0; start < segments.length; start++) {
      if (used[start]) continue;
      used[start] = 1;
      var seg = segments[start];
      var pts = [[seg[0], seg[1]], [seg[2], seg[3]]];
      var extend = function (atFront) {
        for (;;) {
          var tip = atFront ? pts[0] : pts[pts.length - 1];
          var edges = adj.get(ptKey(tip[0], tip[1]));
          if (!edges) break;
          var found = false;
          for (var e = 0; e < edges.length; e++) {
            var edge = edges[e];
            if (used[edge.idx]) continue;
            used[edge.idx] = 1;
            var next = segments[edge.idx];
            var np = edge.end === 0 ? [next[2], next[3]] : [next[0], next[1]];
            if (atFront) pts.unshift(np);
            else pts.push(np);
            found = true;
            break;
          }
          if (!found) break;
        }
      };
      extend(false);
      extend(true);
      chains.push(pts);
    }
    return chains;
  }

  function buildPath2DFromChains(chains) {
    if (typeof root.Path2D !== "function") return null;
    var p2d = new root.Path2D();
    for (var c = 0; c < chains.length; c++) {
      var pts = chains[c];
      if (!pts || pts.length < 2) continue;
      p2d.moveTo(pts[0][0], pts[0][1]);
      for (var p = 1; p < pts.length; p++) {
        p2d.lineTo(pts[p][0], pts[p][1]);
      }
    }
    return p2d;
  }

  function computeRegionsGeometry(groups, cache) {
    var memo = cache || new Map();
    var prepared = groups.map(function (group) {
      return {
        group: group,
        selfKey: groupGeometryKey(group),
        bounds: groupWorldBounds(group),
        nodes: (group.isKeeper ? [{ x: group.x, y: group.y }] : []).concat(sortRoomCoords(group.rooms))
      };
    });
    // First pass: find each group's direct neighbors and foreign nodes so every raw field
    // uses its ACTUAL foreign-node arm exclusions before pairwise repulsion is evaluated.
    var neighborIndices = prepared.map(function (entry, idx) {
      var list = [];
      if (!entry.bounds) return list;
      for (var k = 0; k < prepared.length; k++) {
        if (k === idx || !prepared[k].bounds) continue;
        if (boxesOverlapWithMargin(entry.bounds, prepared[k].bounds, REGION_NEIGHBOR_MARGIN)) {
          list.push(k);
        }
      }
      return list;
    });
    var foreignNodesOf = neighborIndices.map(function (indices) {
      var nodes = [];
      for (var i = 0; i < indices.length; i++) {
        var nbNodes = prepared[indices[i]].nodes;
        for (var n = 0; n < nbNodes.length; n++) nodes.push(nbNodes[n]);
      }
      return nodes;
    });
    var rawFields = new Array(prepared.length);
    function getRawField(k) {
      if (rawFields[k] !== undefined) return rawFields[k];
      rawFields[k] = buildRegionField(prepared[k].group, foreignNodesOf[k]);
      return rawFields[k];
    }
    return prepared.map(function (entry, idx) {
      if (!entry.bounds) {
        return { key: entry.group.key, cacheKey: entry.selfKey, segments: [], chains: [], spokes: [], cacheHit: true };
      }
      var nbIdxList = neighborIndices[idx];
      var foreignNodes = foreignNodesOf[idx];
      // Include each direct neighbor's own arm-exclusion dependencies so warm cache invalidates
      // whenever a foreign node enters or leaves a neighbor's blocked-arm zone, while distant
      // groups with no shared neighbor bounds keep 100% cache hits.
      var neighborKeys = nbIdxList.map(function (nbIdx) {
        var nbDeps = neighborIndices[nbIdx].map(function (depIdx) { return prepared[depIdx].selfKey; }).sort();
        return prepared[nbIdx].selfKey + "@" + nbDeps.join(",");
      }).sort();
      var compositeKey = entry.selfKey + "||" + neighborKeys.join("::");
      var cached = memo.get(compositeKey);
      if (cached) {
        return { key: entry.group.key, cacheKey: compositeKey, segments: cached.segments, chains: cached.chains, spokes: cached.spokes, path2d: cached.path2d, cacheHit: true };
      }
      var ownFn = getRawField(idx);
      var segments = [];
      if (ownFn) {
        var otherFns = [];
        for (var j = 0; j < nbIdxList.length; j++) {
          var nbFn = getRawField(nbIdxList[j]);
          if (nbFn) otherFns.push(nbFn);
        }
        var constrained = function (x, y) {
          var own = ownFn(x, y);
          if (own > 4) return own;
          var d = own;
          for (var m = 0; m < otherFns.length; m++) {
            d = Math.max(d, (own - otherFns[m](x, y)) / 2 + 5);
          }
          return d;
        };
        segments = traceRegionIsoline(constrained, 4, entry.bounds.minX, entry.bounds.minY, entry.bounds.maxX, entry.bounds.maxY, [0]);
      }
      var spokes = [];
      if (entry.group.isKeeper) {
        var sortedRooms = sortRoomCoords(entry.group.rooms);
        for (var rIdx = 0; rIdx < sortedRooms.length; rIdx++) {
          var rm = sortedRooms[rIdx];
          var blocked = false;
          for (var fIdx = 0; fIdx < foreignNodes.length; fIdx++) {
            if (pointToSegDist(foreignNodes[fIdx].x, foreignNodes[fIdx].y, entry.group.x, entry.group.y, rm.x, rm.y) < REGION_FOREIGN_ARM_CLEARANCE) {
              blocked = true;
              break;
            }
          }
          if (!blocked) spokes.push([entry.group.x, entry.group.y, rm.x, rm.y]);
        }
      }
      var chains = chainSegments(segments);
      var path2d = buildPath2DFromChains(chains);
      if (memo.size > 256) memo.clear();
      memo.set(compositeKey, { segments: segments, chains: chains, spokes: spokes, path2d: path2d });
      return { key: entry.group.key, cacheKey: compositeKey, segments: segments, chains: chains, spokes: spokes, path2d: path2d, cacheHit: false };
    });
  }

  function hashSeedNumber(seed) {
    var s = String(seed || "shrooms-terrain");
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return (h % 10000) / 1000;
  }

  // Smooth continuous world-space elevation field (camera-independent, seamless across tiles).
  function worldTerrainHeight(wx, wy, seedPhase) {
    var p = seedPhase || 0;
    var a = wx + 18 * Math.sin(wy / 72 + wx / 120 + p) + 8 * Math.cos(wy / 36 - p);
    var b = wy + 22 * Math.sin(wx / 96 - p) + 8 * Math.cos(wx / 41 + wy / 68 + p);
    var v1 = 0.5 + 0.5 * Math.sin(a / 155 + p) * Math.cos(b / 135 - p * 0.7);
    var v2 = 0.5 + 0.5 * Math.sin((a * 0.65 - b * 0.75) / 118 + p * 1.3);
    var v3 = 0.5 + 0.5 * Math.cos((a * 0.8 + b * 0.55) / 210 - p * 0.5);
    return 0.48 * v1 + 0.30 * v2 + 0.22 * v3;
  }

  function traceTerrainTile(tileX, tileY, terrainSeed) {
    var phase = hashSeedNumber(terrainSeed);
    var minX = tileX * REGION_TERRAIN_TILE;
    var minY = tileY * REGION_TERRAIN_TILE;
    return traceRegionIsoline(
      function (x, y) { return worldTerrainHeight(x, y, phase); },
      12,
      minX, minY,
      minX + REGION_TERRAIN_TILE, minY + REGION_TERRAIN_TILE,
      [0.24, 0.34, 0.44, 0.54, 0.64, 0.74, 0.84]
    );
  }

  function worldPatchMap(world) {
    var byKey = new Map();
    var byAlias = new Map();
    var unassigned = null;
    if (!world || !Array.isArray(world.patches)) return { byKey: byKey, byAlias: byAlias, unassigned: unassigned };
    world.patches.forEach(function (patch) {
      if (!patch || !Number.isFinite(patch.x) || !Number.isFinite(patch.y)) return;
      if (patch.kind === "unassigned") {
        unassigned = patch;
        byKey.set("unassigned", patch);
      } else if (typeof patch.key === "string" && patch.key) {
        byKey.set(patch.key, patch);
        if (typeof patch.alias === "string" && patch.alias) byAlias.set(patch.alias, patch);
      }
    });
    return { byKey: byKey, byAlias: byAlias, unassigned: unassigned };
  }

  function fitWorldCamera(world, area, viewW, viewH) {
    var vw = Math.max(320, Number(viewW) || (area ? area.w : 1280));
    var vh = Math.max(240, Number(viewH) || (area ? area.h : 800));
    var ax = area && Number.isFinite(area.x) ? area.x : 0;
    var ay = area && Number.isFinite(area.y) ? area.y : 0;
    var aw = area && Number.isFinite(area.w) ? area.w : vw;
    var ah = area && Number.isFinite(area.h) ? area.h : vh;
    var patches = world && Array.isArray(world.patches) ? world.patches : [];
    var roomsObj = world && world.rooms && typeof world.rooms === "object" ? world.rooms : {};
    var roomEntries = Object.keys(roomsObj).map(function (id) { return roomsObj[id]; });
    if (patches.length === 0 && roomEntries.length === 0) return { x: 0, y: 0, scale: 1 };
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    patches.forEach(function (patch) {
      if (!patch || !Number.isFinite(patch.x) || !Number.isFinite(patch.y)) return;
      if (patch.kind === "unassigned" && !roomEntries.some(function (s) { return s && s.patch_key === "unassigned"; })) return;
      var r = 90;
      minX = Math.min(minX, patch.x - r);
      maxX = Math.max(maxX, patch.x + r);
      minY = Math.min(minY, patch.y - r);
      maxY = Math.max(maxY, patch.y + r + 16);
    });
    roomEntries.forEach(function (slot) {
      if (!slot || !Number.isFinite(slot.x) || !Number.isFinite(slot.y)) return;
      minX = Math.min(minX, slot.x - 84);
      maxX = Math.max(maxX, slot.x + 84);
      minY = Math.min(minY, slot.y - 80);
      maxY = Math.max(maxY, slot.y + (slot.patch_key === "unassigned" ? 106 : 92));
    });
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return { x: 0, y: 0, scale: 1 };
    var spanW = Math.max(240, maxX - minX);
    var spanH = Math.max(200, maxY - minY);
    var fitPad = vw < 640 ? 20 : WORLD_FIT_PAD;
    var availW = Math.max(160, aw - fitPad * 2);
    var availH = Math.max(140, ah - fitPad * 2);
    var scale = Math.max(WORLD_MIN_ZOOM, Math.min(WORLD_DEFAULT_MAX_ZOOM, Math.min(availW / spanW, availH / spanH)));
    var worldCx = (minX + maxX) / 2;
    var worldCy = (minY + maxY) / 2;
    var targetScreenX = ax + aw / 2;
    var targetScreenY = ay + ah / 2;
    return {
      x: worldCx - (targetScreenX - vw / 2) / scale,
      y: worldCy - (targetScreenY - vh / 2) / scale,
      scale: scale
    };
  }

  function worldSlotWorldOffset(slotIndex, ringRadius) {
    var ring = Math.floor(slotIndex / 6);
    var pos = slotIndex % 6;
    var count = 6 * (ring + 1);
    var angle = -Math.PI / 2 + (pos / count) * Math.PI * 2 + (ring % 2 ? Math.PI / count : 0);
    var dist = Math.max(120, ringRadius) + ring * 112;
    return {
      dx: Math.round(Math.cos(angle) * dist * 100) / 100,
      dy: Math.round(Math.sin(angle) * dist * 100) / 100
    };
  }

  function computeWorldFleetLayout(orbits, orderedByOrbit, world, cam, area, viewW, viewH, startable) {
    var scale = clampCameraScale(cam && cam.scale);
    var orbD = capDiameterForScale(scale);
    var spacing = orbD + 22;
    var byPatch = worldPatchMap(world);
    var roomsObj = world && world.rooms && typeof world.rooms === "object" ? world.rooms : {};
    var result = { scale: scale, orbD: orbD, spacing: spacing, orbits: [], regionGroups: [] };
    orbits.forEach(function (orbit, index) {
      var items = orderedByOrbit[index] || [];
      var inbox = orbit.keeper && orbit.keeper.inbox ? orbit.keeper.inbox : null;
      var patch = orbit.alias
        ? ((inbox && byPatch.byKey.get(inbox)) || byPatch.byAlias.get(orbit.alias) || null)
        : byPatch.unassigned;
      if (!patch) {
        patch = { x: (index - (orbits.length - 1) / 2) * 420, y: 0, radius: 136 };
      }
      var color = regionColorForKey(inbox || orbit.alias || UNASSIGNED, Boolean(orbit.alias));
      var worldR = Math.max(96, Number(patch.radius) || 136);
      var r = Math.max(60, worldR * scale);
      var usedSlots = new Set();
      var rooms = [];
      var worldRoomPts = [];
      items.forEach(function (entry, itemIndex) {
        var slot = entry.kind === "room" ? roomsObj[entry.id] : null;
        var wx, wy, dx, dy;
        if (slot && Number.isFinite(slot.x) && Number.isFinite(slot.y)) {
          wx = slot.x;
          wy = slot.y;
          dx = Number.isFinite(slot.dx) ? slot.dx : wx - patch.x;
          dy = Number.isFinite(slot.dy) ? slot.dy : wy - patch.y;
          if (Number.isInteger(slot.slot_index) && slot.slot_index >= 0) usedSlots.add(slot.slot_index);
        } else {
          var fallbackSlot = itemIndex;
          while (usedSlots.has(fallbackSlot)) fallbackSlot += 1;
          usedSlots.add(fallbackSlot);
          var off = worldSlotWorldOffset(fallbackSlot, worldR);
          dx = off.dx;
          dy = off.dy;
          wx = patch.x + dx;
          wy = patch.y + dy;
        }
        if (entry.kind === "room") worldRoomPts.push({ id: entry.id, x: wx, y: wy });
        var pt = worldToScreen(wx, wy, cam, viewW, viewH);
        rooms.push({ x: pt.x - area.x, y: pt.y - area.y, angle: Math.atan2(dy, dx), wx: wx, wy: wy });
      });
      var anchorWx = patch.x, anchorWy = patch.y;
      if (!orbit.alias && worldRoomPts.length > 0) {
        // Place the "No keeper" caption cleanly below its dashed contour and the
        // lowest room's >=48px touch hit area (plus caption half-height) at any zoom.
        var sumX = 0, maxY = -Infinity;
        worldRoomPts.forEach(function (pt) { sumX += pt.x; if (pt.y > maxY) maxY = pt.y; });
        var capHitR = Math.max(24, (orbD + 12) / 2);
        var minCaptionClearPx = capHitR + 24;
        anchorWx = sumX / worldRoomPts.length;
        anchorWy = maxY + Math.max(86, minCaptionClearPx / scale);
      }
      var center = worldToScreen(anchorWx, anchorWy, cam, viewW, viewH);
      var cx = center.x - area.x;
      var cy = center.y - area.y;
      var startSlot = null;
      result.regionGroups.push({
        key: inbox || orbit.id,
        isKeeper: Boolean(orbit.alias),
        color: color,
        x: patch.x,
        y: patch.y,
        rooms: worldRoomPts
      });
      result.orbits.push({
        id: orbit.id, x: cx, y: cy, wx: anchorWx, wy: anchorWy, r: r, color: color, rooms: rooms, restRooms: rooms, startSlot: startSlot,
        isCentered: true, centerCompact: false, centerWidth: 160,
        centerY: 0, captionTop: 0, captionWidth: 160
      });
    });
    return result;
  }

  root.RoomsOrrery = {
    computeFleetLayout: computeFleetLayout,
    computeFocusLayout: computeFocusLayout,
    fleetOrbits: fleetOrbits,
    isEmptyUnassignedRoom: isEmptyUnassignedRoom,
    clampCameraScale: clampCameraScale,
    worldCameraStorageKey: worldCameraStorageKey,
    worldToScreen: worldToScreen,
    screenToWorld: screenToWorld,
    effectivePoseScale: effectivePoseScale,
    projectWorldPoint: projectWorldPoint,
    unprojectScreenPoint: unprojectScreenPoint,
    capDiameterForScale: capDiameterForScale,
    zoomCameraAt: zoomCameraAt,
    fitWorldCamera: fitWorldCamera,
    computeWorldFleetLayout: computeWorldFleetLayout,
    regionColorForKey: regionColorForKey,
    smin: smin,
    buildRegionField: buildRegionField,
    traceRegionIsoline: traceRegionIsoline,
    computeRegionsGeometry: computeRegionsGeometry,
    worldTerrainHeight: worldTerrainHeight,
    traceTerrainTile: traceTerrainTile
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
  var portalBuildEl = byId("portal-build");
  var portalVersionEl = byId("portal-version");
  var backBtn = byId("back-btn");
  var clearingCanvas = byId("clearing");
  var cameraControlsEl = byId("camera-controls");
  var cameraZoomInBtn = byId("camera-zoom-in");
  var cameraZoomOutBtn = byId("camera-zoom-out");
  var cameraZoomReadout = byId("camera-zoom-readout");
  var cameraFitBtn = byId("camera-fit");
  var overlapChooserEl = byId("overlap-chooser");

  var regionContourCache = new Map();
  var terrainTileCache = new Map();

  function getTerrainTilePath(tileX, tileY, terrainSeed) {
    var key = terrainSeed + ":" + tileX + ":" + tileY;
    var cached = terrainTileCache.get(key);
    if (cached) return cached;
    var segs = traceTerrainTile(tileX, tileY, terrainSeed);
    var chains = chainSegments(segs);
    var p2d = buildPath2DFromChains(chains);
    var entry = { segments: segs, chains: chains, path2d: p2d };
    if (terrainTileCache.size > 64) terrainTileCache.clear();
    terrainTileCache.set(key, entry);
    return entry;
  }

  function strokeSegments(ctx, entry) {
    if (entry.path2d) { ctx.stroke(entry.path2d); return; }
    ctx.beginPath();
    var segs = entry.segments || [];
    for (var i = 0; i < segs.length; i++) {
      ctx.moveTo(segs[i][0], segs[i][1]);
      ctx.lineTo(segs[i][2], segs[i][3]);
    }
    ctx.stroke();
  }

  function drawRegionsCanvas(canvas) {
    if (!canvas) return;
    var ctx = canvas?.getContext?.("2d");
    if (!ctx) return;
    var view = typeof viewport === "function" ? viewport() : { w: 1360, h: 850 };
    var vw = Math.max(1, Math.round(view.w || 1360));
    var vh = Math.max(1, Math.round(view.h || 850));
    var dpr = Math.min(2, Math.max(1, Number(root.devicePixelRatio) || 1));
    var targetW = Math.round(vw * dpr);
    var targetH = Math.round(vh * dpr);

    var isWorld = Boolean(ui && ui.camera && ui.camera.initialized && isWorldMode());
    var cam = isWorld ? (typeof activeRenderCamera === "function" ? activeRenderCamera() : ui.camera) : null;
    var scale = isWorld ? effectivePoseScale(cam) : 1;
    var focusDim = isWorld ? (typeof activeFocusDim === "function" ? activeFocusDim() : 0) : 0;
    var focusRoomId = isWorld ? (typeof activeFocusRoomId === "function" ? activeFocusRoomId() : null) : null;
    var regionGroupsList = (ui && ui.regionGroups && ui.regionGroups.length) ? ui.regionGroups : [];
    var terrainSeed = (data && data.world && data.world.terrain_seed) || "shrooms-terrain";
    var hasTraffic = Boolean(ui && (!ui.roomId || ui.showMap) && !ui.focusTransition && ui.trafficPackets && ui.trafficPackets.length > 0);
    var canvasSig = (!isWorld || hasTraffic) ? "" : [
      vw, vh, dpr,
      Math.round(cam.x * 100), Math.round(cam.y * 100), Math.round(scale * 10000),
      Math.round(focusDim * 1000), focusRoomId || "", terrainSeed,
      regionGroupsList.length,
      regionGroupsList.map(function (g) {
        return g.key + ":" + Math.round(g.cx || 0) + "," + Math.round(g.cy || 0) + "," + Math.round(g.r || 0) + "," + (g.rooms ? g.rooms.length : 0);
      }).join(";")
    ].join("|");
    if (canvasSig && canvas._orreryLastSig === canvasSig && canvas.width === targetW && canvas.height === targetH) {
      return;
    }

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#080f19";
    ctx.fillRect(0, 0, vw, vh);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (!isWorld) {
      canvas._orreryLastSig = "";
      ctx.restore();
      return;
    }
    canvas._orreryLastSig = canvasSig;
    var invScale = 1 / Math.max(0.25, scale);
    var topLeft = unprojectScreenPoint(0, 0, cam, vw, vh);
    var botRight = unprojectScreenPoint(vw, vh, cam, vw, vh);

    ctx.save();
    ctx.translate(vw / 2, vh / 2);
    ctx.scale(scale, scale);
    ctx.translate(-cam.x, -cam.y);

    // 1. Fine stable world-space topographic contours (cached per tile, camera-independent).
    var phase = hashSeedNumber(terrainSeed);
    var txMin = Math.floor(topLeft.x / REGION_TERRAIN_TILE);
    var txMax = Math.floor(botRight.x / REGION_TERRAIN_TILE);
    var tyMin = Math.floor(topLeft.y / REGION_TERRAIN_TILE);
    var tyMax = Math.floor(botRight.y / REGION_TERRAIN_TILE);
    ctx.strokeStyle = "#769aba";
    ctx.globalAlpha = lerpNum(0.285, 0.24, focusDim);
    ctx.lineWidth = Math.max(0.65, 0.84 * invScale);
    var terrainNow = function () {
      return (typeof root.performance !== "undefined" && typeof root.performance.now === "function")
        ? root.performance.now() : Date.now();
    };
    var terrainBudgetStart = terrainNow();
    var terrainDeferred = false;
    for (var tx = txMin; tx <= txMax; tx++) {
      for (var ty = tyMin; ty <= tyMax; ty++) {
        var tileKey = terrainSeed + ":" + tx + ":" + ty;
        if (!terrainTileCache.has(tileKey) && typeof root.requestAnimationFrame === "function" &&
            (terrainNow() - terrainBudgetStart) > 12) {
          terrainDeferred = true;
          continue;
        }
        strokeSegments(ctx, getTerrainTilePath(tx, ty, terrainSeed));
      }
    }
    if (terrainDeferred) {
      canvas._orreryLastSig = "";
      if (!ui.terrainFillRaf) {
        ui.terrainFillRaf = root.requestAnimationFrame(function () {
          ui.terrainFillRaf = null;
          if (!ui.settingsOpen && !ui.focusTransition) {
            try { drawRegionsCanvas(clearingCanvas); } catch (_ignored) {}
          }
        });
      }
    }

    // 2. Narrow parallel world-space channel threads (river contour lines).
    ctx.strokeStyle = "#75a5c1";
    ctx.globalAlpha = lerpNum(0.33, 0.26, focusDim);
    ctx.lineWidth = Math.max(0.7, 0.9 * invScale);
    var ryStart = Math.floor((topLeft.y - 60) / 8) * 8;
    var ryEnd = Math.ceil((botRight.y + 60) / 8) * 8;
    var riverCenterX = Math.round(((phase * 47) % 180) - 90);
    var riverOffsets = [-14, -6, 0, 5, 13];
    for (var oi = 0; oi < riverOffsets.length; oi++) {
      var off = riverOffsets[oi];
      ctx.beginPath();
      var started = false;
      for (var wy = ryStart; wy <= ryEnd; wy += 8) {
        var wx = riverCenterX +
          62 * Math.exp(-Math.pow((wy - 120) / 140, 2)) +
          78 * Math.sin((wy - 31) / 138 + phase) +
          18 * Math.sin((wy + 13) / 47) +
          off * (1 + 0.42 * Math.sin(wy / 42));
        if (!started) { ctx.moveTo(wx, wy); started = true; }
        else ctx.lineTo(wx, wy);
      }
      ctx.stroke();
    }

    // 3. Cached world-space unfilled colored region contours + thin solid ownership spokes.
    // Projected from the exact same camera pose in Map, bidirectional transition, and settled Focus.
    var regionGroups = (ui.regionGroups && ui.regionGroups.length) ? ui.regionGroups : [];
    if (regionGroups.length > 0) {
      var geoms = computeRegionsGeometry(regionGroups, regionContourCache);
      for (var gi = 0; gi < regionGroups.length; gi++) {
        var grp = regionGroups[gi];
        var geom = geoms[gi];
        if (!geom) continue;
        var isSelectedGroup = Boolean(focusRoomId && grp.rooms && grp.rooms.some(function (r) { return r && r.id === focusRoomId; }));
        var baseContourAlpha = grp.isKeeper ? 0.76 : 0.52;
        var focusContourAlpha = isSelectedGroup ? (grp.isKeeper ? 0.44 : 0.34) : (grp.isKeeper ? 0.16 : 0.12);
        // Unfilled region border
        ctx.strokeStyle = grp.color;
        ctx.globalAlpha = lerpNum(baseContourAlpha, focusContourAlpha, focusDim);
        ctx.lineWidth = Math.max(0.85, 1.28 * invScale);
        ctx.setLineDash(grp.isKeeper ? [] : [5 * invScale, 5 * invScale]);
        strokeSegments(ctx, geom);
        ctx.setLineDash([]);
        // Thin solid ownership spokes (keepers only, omitted when crossing a foreign node; never fabricated)
        if (grp.isKeeper && geom.spokes && geom.spokes.length > 0) {
          var focusSpokeAlpha = isSelectedGroup ? 0.38 : 0.10;
          ctx.strokeStyle = grp.color;
          ctx.globalAlpha = lerpNum(0.49, focusSpokeAlpha, focusDim);
          ctx.lineWidth = Math.max(0.75, 1.12 * invScale);
          ctx.beginPath();
          for (var si = 0; si < geom.spokes.length; si++) {
            var sp = geom.spokes[si];
            ctx.moveTo(sp[0], sp[1]);
            ctx.lineTo(sp[2], sp[3]);
          }
          ctx.stroke();
        }
        // Subtle keeper anchor diamond on canvas during Focus/transition so the ownership spoke terminates visibly.
        if (focusDim > 0.02 && isSelectedGroup && grp.isKeeper && Number.isFinite(grp.x) && Number.isFinite(grp.y)) {
          var dr = 5.5 * invScale;
          ctx.save();
          ctx.fillStyle = "#080f19";
          ctx.globalAlpha = focusDim * 0.72;
          ctx.beginPath();
          ctx.arc(grp.x, grp.y, 9.5 * invScale, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = grp.color;
          ctx.globalAlpha = focusDim * 0.56;
          ctx.beginPath();
          ctx.moveTo(grp.x, grp.y - dr);
          ctx.lineTo(grp.x + dr, grp.y);
          ctx.lineTo(grp.x, grp.y + dr);
          ctx.lineTo(grp.x - dr, grp.y);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    }
    // 3b. Live keeper-patch placement preview (outline, ghost diamond, ghost own rooms, guide line).
    if (ui.placePatch && (!ui.roomId || ui.showMap)) {
      var pp = ui.placePatch;
      var ppCheck = evaluatePlacePatchCollision(pp);
      var ppValid = Boolean(ppCheck.ok && !pp.staleReason);
      var ppColor = ppValid ? "#7ce0c3" : "#ffbe6b";
      ctx.save();
      // Dashed guide line from original anchor to candidate anchor.
      ctx.strokeStyle = ppColor;
      ctx.globalAlpha = 0.52;
      ctx.lineWidth = Math.max(1.0, 1.3 * invScale);
      ctx.setLineDash([6 * invScale, 5 * invScale]);
      ctx.beginPath();
      ctx.moveTo(pp.origX, pp.origY);
      ctx.lineTo(pp.x, pp.y);
      ctx.stroke();

      // Ghost outer footprint outline (anchor + own rooms).
      var maxDist = 96;
      for (var ppi = 0; ppi < pp.ownOffsets.length; ppi++) {
        var o = pp.ownOffsets[ppi];
        maxDist = Math.max(maxDist, Math.hypot(o.dx, o.dy) + 56);
      }
      ctx.strokeStyle = ppColor;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = Math.max(1.4, 1.8 * invScale);
      ctx.setLineDash([8 * invScale, 6 * invScale]);
      ctx.beginPath();
      ctx.arc(pp.x, pp.y, maxDist, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Ghost spokes + ghost own-room circles.
      ctx.globalAlpha = 0.58;
      ctx.lineWidth = Math.max(0.9, 1.15 * invScale);
      for (var ppr = 0; ppr < pp.ownOffsets.length; ppr++) {
        var off = pp.ownOffsets[ppr];
        var rx = pp.x + off.dx;
        var ry = pp.y + off.dy;
        ctx.beginPath();
        ctx.moveTo(pp.x, pp.y);
        ctx.lineTo(rx, ry);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(rx, ry, 24, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Ghost keeper anchor diamond at candidate (x, y).
      var dm = Math.max(8, 10 * invScale);
      ctx.fillStyle = ppColor;
      ctx.globalAlpha = 0.92;
      ctx.beginPath();
      ctx.moveTo(pp.x, pp.y - dm);
      ctx.lineTo(pp.x + dm, pp.y);
      ctx.lineTo(pp.x, pp.y + dm);
      ctx.lineTo(pp.x - dm, pp.y);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();

    // 4. Dashed curved routes ONLY for real authorized traffic exchanges (never ambient, never fabricated in Focus).
    if ((!ui.roomId || ui.showMap) && !ui.focusTransition) {
      var activeTraffic = [];
      if (!prefersReducedMotion()) {
        for (var ti = 0; ti < ui.trafficPackets.length; ti++) {
          activeTraffic.push(ui.trafficPackets[ti].item);
        }
      }
      if (ui.trafficInspectId && ui.trafficOpen) {
        var inspected = trafficItems().find(function (it) { return it && it.id === ui.trafficInspectId; });
        if (inspected && !activeTraffic.some(function (it) { return it.id === inspected.id; })) {
          activeTraffic.push(inspected);
        }
      }
      if (activeTraffic.length > 0) {
        ctx.save();
        ctx.strokeStyle = "#dcf2ff";
        ctx.globalAlpha = 0.84;
        ctx.lineWidth = 1.28;
        ctx.setLineDash([4, 5]);
        for (var ai = 0; ai < activeTraffic.length; ai++) {
          var anchors = resolveTrafficAnchors(activeTraffic[ai]);
          if (!anchors) continue;
          var fx = anchors.from.x, fy = anchors.from.y;
          var tx = anchors.to.x, ty = anchors.to.y;
          var mx = (fx + tx) / 2, my = (fy + ty) / 2;
          var ddx = tx - fx, ddy = ty - fy;
          var dist = Math.hypot(ddx, ddy) || 1;
          var lift = Math.min(72, Math.max(24, dist * 0.24));
          var cx = mx - (ddy / dist) * lift;
          var cy = my + (ddx / dist) * lift;
          ctx.beginPath();
          ctx.moveTo(fx, fy);
          ctx.quadraticCurveTo(cx, cy, tx, ty);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  try { drawRegionsCanvas(clearingCanvas); }
  catch (error) { /* Night ink CSS background and DOM controls still work. */ }

  var dockEl = byId("needs");
  var beaconEl = byId("needs-beacon");
  var needsHeading = byId("needs-heading");
  var needsReason = byId("needs-reason");
  var needsList = byId("needs-list");
  var sheetEl = byId("sheet");
  var sheetTitle = byId("sheet-title");
  var sheetSub = byId("sheet-sub");
  var sheetBody = byId("sheet-body");
  var roomBadgesEl = byId("room-badges");
  var sheetGoals = byId("sheet-goals");
  var sheetActions = byId("sheet-actions");
  var sheetClose = byId("sheet-close");
  var composeForm = byId("compose");
  var composeCompletions = byId("compose-completions");
  var composeDeliveries = byId("compose-deliveries");
  var composeBody = byId("compose-body");
  var composeSend = byId("compose-send");
  var composeReason = byId("compose-reason");
  var composeScope = byId("compose-scope");
  var composeRoom = byId("compose-room");
  var composePrivate = byId("compose-private");
  var composeScopeNote = byId("compose-scope-note");
  var sessionsBtn = byId("sessions-btn");
  var sessionsPanelEl = byId("sessions-panel");
  var trafficBtn = byId("traffic-btn");
  var trafficLayerEl = byId("traffic-layer");
  var trafficPreviewEl = byId("traffic-preview");
  var trafficPanelEl = byId("traffic-panel");
  var trafficHeadingEl = byId("traffic-heading");
  var trafficSubEl = byId("traffic-sub");
  var trafficCloseBtn = byId("traffic-close");
  var trafficDetailEl = byId("traffic-detail");
  var trafficListEl = byId("traffic-list");
  var trafficOlderBtn = byId("traffic-older");
  var trafficStatusEl = byId("traffic-status");
  // The SVG namespace, read from the inline glyph so no address appears in this file.
  var glyph = byId("brand-glyph");
  var SVG_NS = glyph && glyph.namespaceURI;

  var data = Portal.emptyState();
  var ui = {
    manage: null,
    managementNotice: "",
    managementViews: new Map(),
    movePreview: null,
    archiveOpen: false,
    archivePanelEl: null,
    archiveViews: new Map(),
    inviteRoom: null,
    inviteOpener: null,
    inviteViews: new Map(),
    modelViews: new Map(),
    modelPopover: null,
    rolePopover: null,
    settingsOpen: false,
    settingsState: null,
    settingsPopover: null,
    settingsPopoverListEl: null,
    settingsPopoverScroll: 0,
    settingsPopoverScrollKey: "",
    lastSettingsGridSig: "",
    settingsGridKeyed: new Map(),
    settingsBatches: new Map(),
    settingsBatchExpanded: false,
    settingsBatchDismissed: new Set(),
    settingsBatchUncertain: null,
    settingsActiveSubmission: null,
    settingsOpSeq: 0,
    renderMetrics: null,
    pendingThreadPin: null,
    lastNeedsSig: "",
    bodyVars: {},
    keeperOpen: false,
    keeperPanelEl: null,
    keeperOpenView: {},
    phase: "connecting",
    detail: "",
    loaded: false,
    handoff: typeof Portal.takeHandoff === "function" ? Portal.takeHandoff() : null,
    handoffApplied: false,
    themeError: "",
    portalRestart: { pending: false, launch: null, note: "", confirm: null },
    portalUpdate: { pending: false, note: "", confirm: null, dismissedFailure: null },
    roomId: null,
    roomPanel: null,
    selectedGoalKey: null,
    goalListScroll: 0,
    goalCriteriaOpen: new Set(),
    roomOpenEpoch: 0,
    keeperAlias: null,
    memberId: null,
    // The draft key currently shown in the compose box ("compose|room:<id>" or "compose|keeper:<alias>|<inbox>").
    composeShown: null,
    // The box changed recipient under the operator's hands and has not been touched since.
    composeMoved: false,
    // Inline composer note (parse/resolution error or slash command feedback) cleared on next edit.
    composeNote: "",
    // Completion popup state for @mentions and /commands above #compose-body.
    completions: [],
    completionIndex: 0,
    completionDismissed: false,
    // Blocker cards expanded past the 3-line clamp, and blocker inline fields where the operator has typed.
    expandedBlockers: new Set(),
    blockerTouched: new Set(),
    dockAnswer: null,
    dockConfirm: null,
    // Room-draft keeper inbox bindings (roomId -> { alias, inbox, addressKey, stale }) so private notes
    // never follow a reused keeper alias without explicit re-addressing.
    roomKeeperBindings: new Map(),
    // Last send intent key per room so outcomes stay visible after the composer clears.
    roomLastSendKey: new Map(),
    // G59 PR-B: exact-request pending/failed/unconfirmed composer and blocker sends, isolated per destination.
    composeSends: [],
    composeSendSeq: 0,
    blockerSends: new Map(),
    blockerSendSeq: 0,
    // Per-view composer status notes ({ text, passing }), isolated by view so rooms never bleed.
    viewNotes: new Map(),
    // Intents in flight or waiting to be tried again, and the last word about each, by intent key.
    intents: new Map(),
    // Recently accepted worker lifecycle actions awaiting live snapshot verification.
    acceptedWorkers: new Map(),
    // Single-worker model confirmations restored from tab session state after reload.
    persistedModelPending: new Map(),
    notes: new Map(),
    // Notes that only report what a finished send did; typing or sending again clears them.
    passing: new Set(),
    // Pointer-down render guard + fleet/focus render signatures to keep clicks & pans rock-solid.
    pointersDown: new Set(),
    pointerFlushTimer: null,
    pointerSafetyTimer: null,
    memberOrders: new Map(),
    fleetPanX: 0,
    fleetDockH: null,
    fleetDockViewportW: 0,
    fleetDockNeedsCount: -1,
    lastStageSig: "",
    lastFocusSig: "",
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
    messageLoadSeq: new Map(),
    openGoals: new Set(),
    roomThread: null,
    startRoom: null,
    startRoomPanelEl: null,
    startRoomQueryTimer: null,
    startingSlots: new Map(),
    orbitRoomOrder: new Map(),
    fleetPositions: null,
    hoveredStartOrbit: null,
    startHoverOpenTarget: null,
    startHoverOpenTimer: null,
    startHoverCloseTimer: null,
    cancelGlide: null,
    dragging: false,
    placePatch: null,
    camera: { worldId: null, x: 0, y: 0, scale: 1, initialized: false, userMoved: false },
    savedUserCamera: null,
    focusCamera: null,
    focusTransition: null,
    motionToken: 0,
    motionClock: null,
    renderCount: 0,
    stageRenderCount: 0,
    framingOverride: false,
    suppressFocusPan: false,
    sheetExpanded: false,
    focusOrigin: null,
    focusEnterRoomId: null,
    cameraSaveTimer: null,
    cameraPanning: false,
    regionGroups: [],
    layout: null,
    area: null,
    trafficOpen: false,
    trafficInspectId: null,
    trafficInspectOpener: null,
    trafficHoverId: null,
    trafficUnread: 0,
    trafficLoadingOlder: false,
    trafficRetrying: false,
    trafficLoadError: "",
    trafficPackets: [],
    trafficRaf: null,
    sessionsOpen: false,
    sessionsOpenerKey: null
  };

  // Hydrate persisted compose drafts and uncertain batch reconciliation state from session state.
  var ORRERY_DRAFT_PREFIX = "orrery:draft:";
  var ORRERY_SETTINGS_DRAFTS_KEY = "orrery:settings:drafts";
  var ORRERY_SETTINGS_UNCERTAIN_KEY = "orrery:settings:uncertain";
  var ORRERY_MODEL_PENDING_PREFIX = "orrery:model:pending:";
  var lastSavedSettingsDraftJson = "";

  function persistComposeDraft(key, value) {
    if (!key || typeof Portal.saveState !== "function") return;
    var textVal = typeof value === "string" ? value : "";
    if (textVal.length > 0) Portal.saveState(ORRERY_DRAFT_PREFIX + key, textVal);
    else if (typeof Portal.clearState === "function") Portal.clearState(ORRERY_DRAFT_PREFIX + key);
  }

  function restorePersistedState() {
    if (typeof Portal.listState === "function") {
      var savedDrafts = Portal.listState(ORRERY_DRAFT_PREFIX);
      Object.keys(savedDrafts).forEach(function (k) {
        if (typeof savedDrafts[k] === "string" && savedDrafts[k].length > 0) {
          ui.drafts.set(k, savedDrafts[k]);
        }
      });
      var savedPendingModels = Portal.listState(ORRERY_MODEL_PENDING_PREFIX);
      Object.keys(savedPendingModels).forEach(function (wId) {
        var rec = savedPendingModels[wId];
        if (rec && typeof rec === "object" && typeof rec.confirmation === "string" && rec.confirmation) {
          ui.persistedModelPending.set(wId, rec);
        }
      });
    }
    if (typeof Portal.loadState === "function") {
      var savedUncertain = Portal.loadState(ORRERY_SETTINGS_UNCERTAIN_KEY);
      if (savedUncertain && typeof savedUncertain.operationId === "string" && savedUncertain.operationId && savedUncertain.payload) {
        ui.settingsBatchUncertain = {
          operationId: savedUncertain.operationId,
          payload: savedUncertain.payload,
          modelPlans: [],
          roleBatch: [],
          reloaded: true,
          notReceived: Boolean(savedUncertain.notReceived),
          error: typeof savedUncertain.error === "string" ? savedUncertain.error : "Batch submission status uncertain after reload — reconcile without duplicating."
        };
      }
    }
  }

  function persistSettingsBatchUncertain() {
    if (typeof Portal.saveState !== "function") return;
    var ub = ui.settingsBatchUncertain;
    if (!ub || !ub.operationId || !ub.payload) {
      if (typeof Portal.clearState === "function") Portal.clearState(ORRERY_SETTINGS_UNCERTAIN_KEY);
      return;
    }
    Portal.saveState(ORRERY_SETTINGS_UNCERTAIN_KEY, {
      operationId: ub.operationId,
      payload: ub.payload,
      notReceived: Boolean(ub.notReceived),
      error: ub.error || ""
    });
  }

  function suppressedBatchTargets(st) {
    var workers = new Set();
    var roleAgents = new Set();
    var roleDefaults = new Set();
    var roleRooms = new Set();
    var addPayload = function (payload) {
      if (!payload || typeof payload !== "object") return;
      list(payload.items).forEach(function (it) {
        if (it && it.worker_id) workers.add(str(it.worker_id));
      });
      list(payload.role_batches).forEach(function (rb) {
        if (!rb || !rb.room_id) return;
        var rid = str(rb.room_id);
        var changes = list(rb.changes);
        if (!changes.length) { roleRooms.add(rid); return; }
        changes.forEach(function (ch) {
          var subj = str(ch && ch.subject);
          if (subj.indexOf("agent:") === 0) roleAgents.add(rid + "|" + subj.slice(6));
          else if (subj.indexOf("harness:") === 0) roleDefaults.add(rid + "|" + subj.slice(8));
        });
      });
    };
    if (ui.settingsActiveSubmission) addPayload(ui.settingsActiveSubmission.payload);
    if (ui.settingsBatchUncertain) addPayload(ui.settingsBatchUncertain.payload);
    if (st && st.inFlightBatchWorkers instanceof Set) {
      st.inFlightBatchWorkers.forEach(function (wId) { if (wId) workers.add(str(wId)); });
    }
    if (st && st.inFlightRoleRooms instanceof Set) {
      st.inFlightRoleRooms.forEach(function (rid) { if (rid) roleRooms.add(str(rid)); });
    }
    return { workers: workers, roleAgents: roleAgents, roleDefaults: roleDefaults, roleRooms: roleRooms };
  }

  function serializeSettingsDrafts(st) {
    if (!st || !st.drafts) return null;
    var sup = suppressedBatchTargets(st);
    var out = {};
    var count = 0;
    st.drafts.forEach(function (d, rowId) {
      var skipModel = Boolean(d.baseWorkerId && sup.workers.has(str(d.baseWorkerId)));
      var rid = str(d.roomId);
      var skipRole = Boolean(rid && (sup.roleRooms.has(rid) || (d.agentId && sup.roleAgents.has(rid + "|" + str(d.agentId)))));
      var skipRoomDefault = Boolean(rid && (sup.roleRooms.has(rid) || (d.harness && sup.roleDefaults.has(rid + "|" + str(d.harness)))));
      var modelVal = skipModel ? undefined : d.model;
      var effortVal = skipModel ? undefined : d.effort;
      var rolesTouched = skipRole ? false : Boolean(d.rolesTouched);
      var roomDefaultTouched = skipRoomDefault ? false : Boolean(d.roomDefaultTouched);
      if (modelVal === undefined && effortVal === undefined && !rolesTouched && !roomDefaultTouched) return;
      count += 1;
      out[rowId] = {
        baseWorkerId: d.baseWorkerId || null,
        baseKeeperInbox: str(d.baseKeeperInbox),
        model: modelVal === undefined ? "__unset__" : modelVal,
        effort: effortVal === undefined ? "__unset__" : effortVal,
        rolesTouched: rolesTouched,
        roles: rolesTouched ? (d.roles === null ? null : (Array.isArray(d.roles) ? d.roles.slice() : null)) : null,
        roomDefaultTouched: roomDefaultTouched,
        roomDefault: roomDefaultTouched ? (d.roomDefault === null ? null : (Array.isArray(d.roomDefault) ? d.roomDefault.slice() : null)) : null
      };
    });
    return count > 0 ? out : null;
  }

  function persistSettingsDrafts(st) {
    if (typeof Portal.saveState !== "function") return;
    var serialized = serializeSettingsDrafts(st);
    var encoded = serialized ? JSON.stringify(serialized) : "";
    if (encoded === lastSavedSettingsDraftJson) return;
    lastSavedSettingsDraftJson = encoded;
    if (serialized) Portal.saveState(ORRERY_SETTINGS_DRAFTS_KEY, serialized);
    else if (typeof Portal.clearState === "function") Portal.clearState(ORRERY_SETTINGS_DRAFTS_KEY);
  }

  function clearPersistedSettingsDrafts() {
    lastSavedSettingsDraftJson = "";
    if (typeof Portal.clearState === "function") Portal.clearState(ORRERY_SETTINGS_DRAFTS_KEY);
  }

  function restorePersistedSettingsDrafts(groups, st) {
    if (!st || typeof Portal.loadState !== "function") return false;
    var saved = Portal.loadState(ORRERY_SETTINGS_DRAFTS_KEY);
    if (!saved || typeof saved !== "object") return false;
    var sup = suppressedBatchTargets(st);
    var restoredAny = false;
    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        var entry = saved[r.rowId];
        var d = st.drafts.get(r.rowId);
        if (!entry || !d) return;
        var sameWorker = (!entry.baseWorkerId && !r.workerId) ||
          (entry.baseWorkerId && r.workerId && entry.baseWorkerId === r.workerId && str(entry.baseKeeperInbox) === str(r.keeperInbox));
        if (!sameWorker) {
          if (entry.model !== "__unset__" || entry.effort !== "__unset__") {
            d.replaced = true;
            d.modelDrifted = true;
            d.modelDriftReason = "Worker changed while page reloaded — review before applying.";
          }
          return;
        }
        var skipModel = Boolean(r.workerId && sup.workers.has(str(r.workerId)));
        var rid = str(r.roomId);
        var skipRole = Boolean(rid && (sup.roleRooms.has(rid) || (r.agentId && sup.roleAgents.has(rid + "|" + str(r.agentId)))));
        var skipRoomDefault = Boolean(rid && (sup.roleRooms.has(rid) || (r.harness && sup.roleDefaults.has(rid + "|" + str(r.harness)))));
        if (!skipModel && entry.model !== "__unset__") { d.model = entry.model; restoredAny = true; }
        if (!skipModel && entry.effort !== "__unset__") { d.effort = entry.effort; restoredAny = true; }
        if (!skipRole && entry.rolesTouched) {
          d.rolesTouched = true;
          d.roles = entry.roles === null ? null : (Array.isArray(entry.roles) ? entry.roles.slice() : d.roles);
          restoredAny = true;
        }
        if (!skipRoomDefault && entry.roomDefaultTouched) {
          d.roomDefaultTouched = true;
          d.roomDefault = entry.roomDefault === null ? null : (Array.isArray(entry.roomDefault) ? entry.roomDefault.slice() : d.roomDefault);
          restoredAny = true;
        }
      });
    });
    return restoredAny;
  }

  function persistModelPending(workerId, record) {
    if (!workerId) return;
    if (record) ui.persistedModelPending.set(workerId, record);
    else ui.persistedModelPending.delete(workerId);
    if (typeof Portal.saveState !== "function") return;
    var key = ORRERY_MODEL_PENDING_PREFIX + workerId;
    if (record) Portal.saveState(key, record);
    else if (typeof Portal.clearState === "function") Portal.clearState(key);
  }

  function attachPersistedUnknownAdmission(state, saved, workerId) {
    var settled = false;
    var confirmation = str(saved.confirmation);
    var activeTimer = null;
    var activeAbort = null;
    var clearLookup = function () {
      if (activeTimer !== null) {
        if (typeof root.clearTimeout === "function") root.clearTimeout(activeTimer);
        activeTimer = null;
      }
      if (activeAbort && typeof activeAbort.abort === "function") {
        try { activeAbort.abort(); } catch (_ignored) {}
      }
      activeAbort = null;
    };
    var settleAdmitted = function (receipt, skipRender) {
      if (settled) return;
      settled = true;
      clearLookup();
      persistModelPending(workerId, null);
      state.unknownAdmission = null;
      state.phase = null;
      state.pending = false;
      state.error = "";
      state.requestedModel = undefined;
      state.requestedEffort = undefined;
      state.note = receipt && receipt.status === "applied" ? "Applied." : "Queued.";
      if (!skipRender) render();
    };
    var settleFailed = function (message, skipRender) {
      if (settled) return;
      settled = true;
      clearLookup();
      persistModelPending(workerId, null);
      state.unknownAdmission = null;
      state.phase = null;
      state.pending = false;
      state.note = "";
      state.requestedModel = undefined;
      state.requestedEffort = undefined;
      state.error = message || "Model change did not apply.";
      if (!skipRender) render();
    };
    var dismiss = function () {
      if (settled || state.pending) return;
      settled = true;
      clearLookup();
      persistModelPending(workerId, null);
      state.unknownAdmission = null;
      state.phase = null;
      state.pending = false;
      state.note = "";
      state.error = "";
      state.requestedModel = undefined;
      state.requestedEffort = undefined;
      render();
    };
    var checkStatus = function () {
      if (settled || state.pending) return;
      if (!confirmation || !actionAvailable("models.result")) {
        state.phase = "unknown";
        state.error = "Submission status could not be confirmed — models.result is unavailable. Dismiss once verified.";
        render();
        return;
      }
      clearLookup();
      state.phase = "reconciling";
      state.pending = true;
      state.error = "";
      state.note = "Checking model status…";
      render();
      var lookupDone = false;
      activeAbort = typeof root.AbortController === "function" ? new root.AbortController() : null;
      if (typeof root.setTimeout === "function") {
        activeTimer = root.setTimeout(function () {
          activeTimer = null;
          if (lookupDone || settled) return;
          lookupDone = true;
          if (activeAbort && typeof activeAbort.abort === "function") {
            try { activeAbort.abort(); } catch (_ignored) {}
          }
          activeAbort = null;
          state.phase = "unknown";
          state.pending = false;
          state.note = "";
          state.error = "Status check timed out — check status or dismiss once verified.";
          render();
        }, MODEL_INLINE_RESULT_TIMEOUT_MS);
      }
      var actOpts = activeAbort ? { signal: activeAbort.signal, dismissOnAbort: true } : undefined;
      Promise.resolve(Portal.act("models.result", { confirmation: confirmation }, actOpts)).then(function (reconciled) {
        clearLookup();
        if (lookupDone || settled) return;
        lookupDone = true;
        var recReceipt = extractWorkerModelReceipt(reconciled, workerId);
        if (isExactAdmittedReceipt(recReceipt, confirmation, workerId)) {
          settleAdmitted(recReceipt);
          return;
        }
        if (isExactTerminalFailureReceipt(recReceipt, confirmation, workerId)) {
          settleFailed(recReceipt.error || (recReceipt.status === "superseded" ? "Model change was superseded." : "Could not apply model change."));
          return;
        }
        state.phase = "unknown";
        state.pending = false;
        state.note = "";
        state.error = "Submission status could not be confirmed — check status or dismiss before making another change.";
        render();
      }, function () {
        clearLookup();
        if (lookupDone || settled) return;
        lookupDone = true;
        state.phase = "unknown";
        state.pending = false;
        state.note = "";
        state.error = "Connection lost while checking status — check status or dismiss once verified.";
        render();
      });
    };
    state.phase = "unknown";
    state.pending = false;
    state.note = "";
    state.requestedModel = saved.requestedModel === "__unset__" ? undefined : saved.requestedModel;
    state.requestedEffort = saved.requestedEffort === "__unset__" ? undefined : saved.requestedEffort;
    state.error = "Previous model change status is uncertain after reload — check status before making another change.";
    state.unknownAdmission = {
      confirmation: confirmation,
      workerId: workerId,
      persisted: true,
      settleAdmitted: settleAdmitted,
      settleFailed: settleFailed,
      checkStatus: checkStatus,
      dismiss: dismiss
    };
  }

  function workerRecoveryOf(workerId) {
    if (!workerId || !data || !data.workers || typeof data.workers.get !== "function") return null;
    var w = data.workers.get(workerId);
    return w && w.recovery && typeof w.recovery === "object" ? w.recovery : null;
  }

  function isServerRunningForRecovery() {
    if (!data || !data.workers_problem) return true;
    return !/stopped|unavailable/i.test(str(data.workers_problem));
  }

  function applyRecoveryAttrs(node, recovery) {
    if (!node || !recovery || typeof recovery !== "object") return;
    if (recovery.phase) node.setAttribute("data-recovery-phase", str(recovery.phase));
    if (recovery.cause) node.setAttribute("data-recovery-cause", str(recovery.cause));
    if (recovery.conversation) node.setAttribute("data-recovery-conversation", str(recovery.conversation));
    if (typeof recovery.ahead === "number") node.setAttribute("data-recovery-ahead", String(recovery.ahead));
    if (recovery.next_at) node.setAttribute("data-recovery-next-at", str(recovery.next_at));
    if (recovery.overdue === true) node.setAttribute("data-recovery-overdue", "true");
  }

  function applySettingsAttrs(node, modelSnap, requestedModel, requestedEffort) {
    if (!node) return;
    var currentModel = modelSnap && (modelSnap.thread || modelSnap.configured || modelSnap.default_model || modelSnap.observed_model || modelSnap.configured_model);
    var currentEffort = modelSnap && (modelSnap.thread_effort || modelSnap.configured_effort || modelSnap.observed_effort);
    if (currentModel) node.setAttribute("data-current-model", str(currentModel));
    if (currentEffort) node.setAttribute("data-current-effort", str(currentEffort));
    if (requestedModel !== undefined) node.setAttribute("data-requested-model", requestedModel === null ? "default" : str(requestedModel));
    if (requestedEffort !== undefined) node.setAttribute("data-requested-effort", requestedEffort === null ? "default" : str(requestedEffort));
  }

  function canonicalBatchItemState(item) {
    if (!item) return "unknown";
    var st = str(item.status);
    if (st === "applied" || st === "already_applied") return "verified";
    if (st === "waiting_busy" || (st === "queued" && str(item.worker_state) === "busy")) return "waiting_for_turn";
    if (st === "applying") return "running";
    if (st === "queued") return "accepted";
    if (st === "uncertain") return "uncertain";
    if (st === "blocked") return "blocked";
    return "failed";
  }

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

  function svgPlusIcon() {
    var svg = svgEl("svg", { "class": "icon-glyph icon-plus", width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: "M8 3.25V12.75M3.25 8H12.75", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round" }));
    return svg;
  }

  function svgCloseIcon() {
    var svg = svgEl("svg", { "class": "icon-glyph", width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: "M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round" }));
    return svg;
  }

  function svgMoreIcon() {
    var svg = svgEl("svg", { "class": "icon-glyph", width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" });
    svg.appendChild(svgEl("circle", { cx: "3.5", cy: "8", r: "1.35", fill: "currentColor" }));
    svg.appendChild(svgEl("circle", { cx: "8", cy: "8", r: "1.35", fill: "currentColor" }));
    svg.appendChild(svgEl("circle", { cx: "12.5", cy: "8", r: "1.35", fill: "currentColor" }));
    return svg;
  }

  var DESTRUCTIVE_MENU_ACTIONS = {
    "room.delete": true,
    "room.down": true,
    "room.close": true,
    "room.archive": true,
    "worker.remove": true,
    "worker.stop": true,
    "keeper.remove": true
  };

  function isDestructiveMenuButton(node) {
    if (!node || typeof node.getAttribute !== "function") return false;
    var key = node.getAttribute("data-key") || "";
    var marker = key.lastIndexOf("|");
    // key format: "manage:<targetKey>:<action>|<jsonArgs>"
    var match = /:([a-z]+\.[a-z_]+)\|/.exec(key);
    return Boolean(match && marker >= 0 && DESTRUCTIVE_MENU_ACTIONS[match[1]]);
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
    if (hold.folder_missing) lines.push({ text: "Folder missing: the worker's folder is gone, so it cannot run.", cls: "is-folder-missing" });
    var parts = [];
    if (hold.reason) parts.push(hold.reason);
    if (hold.stale) parts.push(staleText(hold).replace(/^stale:\s*/i, ""));
    if (parts.length) lines.push({ text: parts.join(" · "), cls: "is-held" });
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
    return queued.count + " waiting" + (age ? " · oldest " + age : "") +
      (queued.unknown ? " · receipt state unknown" : "") + (queued.idle_only ? " · delivery on idle" : "");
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

  function workerFor(agent) {
    return agent && agent.worker_id ? data.workers.get(agent.worker_id) || null : null;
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
  function roomMessageArgs(roomId, body, toAgentId, toAgentIds, deliveryHint) {
    var args = { room_id: roomId, body: body };
    if (Array.isArray(toAgentIds) && toAgentIds.length === 1) args.to_agent_id = toAgentIds[0];
    else if (Array.isArray(toAgentIds) && toAgentIds.length > 1) args.to_agent_ids = toAgentIds.slice();
    else if (toAgentId) args.to_agent_id = toAgentId;
    if (deliveryHint === "interrupt") args.delivery_hint = "interrupt";
    return args;
  }
  function keeperMessageArgs(alias, body, inbox) {
    var args = { alias: alias, body: body };
    var resolved = inbox !== undefined ? inbox : keeperInbox(alias);
    if (resolved) args.inbox = resolved;
    return args;
  }
  function keeperAssignArgs(roomId, alias) { return { room_id: roomId, alias: alias || null }; }
  function goalConfirmArgs(roomId, goalId) { return { room_id: roomId, goal_id: goalId }; }
  function goalCloseArgs(roomId, goalId, status, evidence) {
    return { room_id: roomId, goal_id: goalId, status: status, evidence: evidence };
  }
  function workerArgs(workerId) { return { worker_id: workerId }; }

  var WORKER_NEED_KINDS = { held_worker: true, long_tool: true, model_silence: true, queued_input: true, held_delivery: true };

  /** Arguments for a one-click action named by a need, or null when the need does not say enough. */
  function needArgs(need, name) {
    var subject = str(need.subject_id);
    if (!subject) return null;
    if (name === "room.up") return need.room_id && need.kind === "held_worker"
      ? { room_id: need.room_id, worker_id: subject } : null;
    if (name === "worker.ack_reminder") {
      var hd = need.kind === "held_delivery" && need.held_delivery && typeof need.held_delivery === "object"
        ? need.held_delivery : null;
      var token = hd ? str(hd.token) : "";
      var roomId = (hd && str(hd.room_id)) || str(need.room_id);
      return token && roomId ? { room_id: roomId, worker_id: subject, token: token } : null;
    }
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
    "room.message": ["room_id", "to_agent_id", "to_agent_ids"],
    "keeper.message": ["alias", "inbox"],
    "keeper.assign": ["room_id"],
    "keeper.unassign": ["room_id"],
    "goal.confirm": ["room_id", "goal_id"],
    "goal.close": ["room_id", "goal_id"],
    "worker.ack_reminder": ["room_id", "worker_id", "token"]
  };

  function intentKey(name, args) {
    var fields = INTENT_FIELDS[name] || (name.indexOf("worker.") === 0 ? ["worker_id"] : Object.keys(args || {}).sort());
    if (name === "keeper.message") {
      var alias = args && args.alias ? String(args.alias) : "";
      var inbox = args && typeof args.inbox === "string" && args.inbox ? args.inbox : keeperInbox(alias);
      // A keeper is the inbox behind its alias: another inbox under the same alias is another subject.
      return name + "|" + alias + "|" + inbox;
    }
    return name + "|" + fields.map(function (field) {
      var value = args ? args[field] : null;
      return value === null || value === undefined ? "" : String(value);
    }).join("|");
  }

  /** The portal's opaque mark for the inbox now registered under an alias, or "" when it gives none. */
  function keeperInbox(alias) {
    var keeper = alias ? data.keepers.get(alias) : null;
    return keeper && typeof keeper.inbox === "string" ? keeper.inbox : "";
  }

  /** A private message can be sent only to a keeper whose inbox the portal identifies. */
  function canSend(planned) {
    if (!planned || !actionAvailable(planned.name)) return false;
    if (planned.name !== "keeper.message") return true;
    var current = keeperInbox(planned.args.alias);
    if (!current) return false;
    return !planned.args.inbox || planned.args.inbox === current;
  }

  function sameArgs(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every(function (v, i) { return sameArgs(v, b[i]); });
    }
    var keys = Object.keys(a).sort();
    if (keys.join("|") !== Object.keys(b).sort().join("|")) return false;
    return keys.every(function (key) { return sameArgs(a[key], b[key]); });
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
      if (!result || typeof result.event_seq !== "number") return { sent: false, uncertain: true, note: POSTED_UNKNOWN_TEXT, passing: false };
      var posted = delivery === "refused" ? (args && args.to_agent_id ? POSTED_UNWOKEN_TEXT : POSTED_NOBODY_WOKEN_TEXT) :
        POSTED_TEXT[delivery] || "Posted";
      return { sent: true, note: posted, passing: true };
    }
    if (name === "keeper.message") {
      if (delivery === "refused") return { sent: false, uncertain: false, note: KEEPER_REFUSED_TEXT, passing: false };
      if (delivery === "held") return { sent: false, uncertain: true, note: KEEPER_HELD_TEXT, passing: false };
      return { sent: true, note: KEEPER_SENT_TEXT[delivery] || "Sent", passing: true };
    }
    if (name === "worker.ack_reminder") {
      if (result && result.status === "queued") {
        return { sent: true, note: "Ack reminder queued for " + str(args && args.worker_id) + ".", passing: true };
      }
      return { sent: true, note: "", passing: true };
    }
    if (delivery === "held") return { sent: false, uncertain: true, note: HELD_TEXT, passing: false };
    if (delivery === "refused") return { sent: false, uncertain: false, note: REFUSED_TEXT, passing: false };
    return { sent: true, note: "", passing: false };
  }

  function shortLabel(name) { return actionLabel(name).replace(/…$/, ""); }

  function confirmPrompt(name, args) {
    if (name === "worker.ack_reminder" && args && str(args.worker_id) && str(args.token)) {
      return 'Steer ' + str(args.worker_id) + ' with "Run: tt ack ' + str(args.token) + '"?';
    }
    return shortLabel(name) + "?";
  }

  /**
   * Runs an action once per intent. While it is in flight every control for
   * the same intent renders disabled. An answer that may be retried keeps its
   * request id, and "Try again" repeats it only while the arguments on screen
   * are exactly the ones that were sent; anything else is a new request. A sent
   * message is never echoed here: it arrives on the stream. onSent runs only
   * when the action took effect, with the arguments that were sent.
   */
  var REQUEST_ACTION_TIMEOUT_MS = 8000;
  var WORKER_LIFECYCLE_ACTIONS = {
    "worker.restart": true,
    "worker.resume": true,
    "worker.stop": true,
    "worker.pause": true
  };

  function acceptedWorkerActive(name, args) {
    if (!WORKER_LIFECYCLE_ACTIONS[name] || !args || !args.worker_id) return null;
    var key = intentKey(name, args);
    var rec = ui.acceptedWorkers.get(key);
    if (!rec) return null;
    var w = data && data.workers && typeof data.workers.get === "function" ? data.workers.get(args.worker_id) : null;
    var observed = Boolean(w && (
      (name === "worker.resume" && !w.hold_reason && w.desired === "running") ||
      (name === "worker.stop" && w.desired === "stopped") ||
      (name === "worker.pause" && w.desired === "paused") ||
      (name === "worker.restart" && Boolean(w.recovery && (w.recovery.phase === "starting" || w.recovery.phase === "queued")))
    ));
    if (observed || (Date.now() - rec.at) > 2500) {
      ui.acceptedWorkers.delete(key);
      return null;
    }
    return rec;
  }

  function requestAction(name, args, onSent, actionOptions) {
    if (!actionAvailable(name) || !args) return;
    var key = intentKey(name, args);
    var stored = ui.intents.get(key) || null;
    if (stored && stored.pending) return;
    if (acceptedWorkerActive(name, args)) return;
    var retrying = Boolean(retryFor(name, args));
    var sendArgs = args;
    var confirmed = retrying ? stored.confirmed : false;
    if (!retrying && actionNeedsConfirm(name)) {
      if (actionOptions && actionOptions.preconfirmed === true) {
        confirmed = true;
      } else {
        if (typeof root.confirm !== "function" || !root.confirm(confirmPrompt(name, sendArgs))) return;
        confirmed = true;
      }
    }
    var intent = {
      pending: true,
      state: "submitting",
      args: sendArgs,
      confirmed: confirmed,
      requestId: retrying ? stored.requestId : null
    };
    ui.intents.set(key, intent);
    setNote(key, "");
    render();
    var abortCtrl = typeof root.AbortController === "function" ? new root.AbortController() : null;
    var timedOut = false;
    var timeoutId = typeof root.setTimeout === "function" ? root.setTimeout(function () {
      timedOut = true;
      if (abortCtrl && typeof abortCtrl.abort === "function") {
        try { abortCtrl.abort(); } catch (_ignored) {}
      }
      var cur = ui.intents.get(key);
      if (cur === intent && cur.pending) {
        if (intent.requestId) {
          ui.intents.set(key, { pending: false, state: "uncertain", args: sendArgs, confirmed: confirmed, requestId: intent.requestId });
          setNote(key, "Timed out waiting for portal response — status uncertain. " + UNKNOWN_OUTCOME);
        } else {
          // Wait for the aborted Portal.act call to return its exact request_id; never unlock as a fresh duplicate send.
          setNote(key, "Timed out waiting for portal response — status uncertain.");
        }
        render();
      }
    }, REQUEST_ACTION_TIMEOUT_MS) : null;
    var clearTimer = function () {
      if (timeoutId !== null && typeof root.clearTimeout === "function") {
        root.clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    var options = { confirmed: confirmed };
    if (retrying && stored && stored.requestId) options.requestId = stored.requestId;
    if (abortCtrl) options.signal = abortCtrl.signal;
    var keepForRetry = function (requestId, text) {
      ui.intents.set(key, { pending: false, state: "uncertain", args: sendArgs, confirmed: confirmed, requestId: requestId });
      setNote(key, text);
    };
    Promise.resolve()
      .then(function () { return Portal.act(name, sendArgs, options); })
      .then(function (answer) {
        clearTimer();
        answer = answer || {};
        var why = str(answer.message) || str(answer.code) || "no answer";
        if (answer.code === "theme_changed") {
          ui.intents.delete(key);
          return;
        }
        if (answer.ok === true) {
          ui.intents.delete(key);
          if (WORKER_LIFECYCLE_ACTIONS[name] && sendArgs && sendArgs.worker_id &&
              answer.result && typeof answer.result.desired_version === "number") {
            var acceptedRec = {
              requestId: str(answer.request_id || intent.requestId),
              desiredVersion: answer.result.desired_version,
              at: Date.now()
            };
            ui.acceptedWorkers.set(key, acceptedRec);
            if (typeof root.setTimeout === "function") {
              root.setTimeout(function () {
                if (ui.acceptedWorkers.get(key) === acceptedRec) {
                  ui.acceptedWorkers.delete(key);
                  render();
                }
              }, 2600);
            }
          }
          var outcome = acceptedOutcome(name, sendArgs, answer.result);
          if (outcome.passing) setPassingNote(key, outcome.note);
          else setNote(key, outcome.note);
          if (outcome.sent && onSent) onSent(sendArgs);
          return;
        }
        var requestId = str(answer.request_id) || intent.requestId;
        if (timedOut && answer.code === "aborted" && requestId) {
          keepForRetry(requestId, "Timed out waiting for portal response — status uncertain. " + UNKNOWN_OUTCOME);
          return;
        }
        if (answer.retry === true && requestId) {
          keepForRetry(requestId, "It is not known whether this went through (" + why + "). " + UNKNOWN_OUTCOME);
          return;
        }
        ui.intents.delete(key);
        setNote(key, answer.code === "retry_expired" ? RETRY_EXPIRED_TEXT : shortLabel(name) + " failed: " + why);
        if (actionOptions && typeof actionOptions.onFailure === "function") actionOptions.onFailure(answer, why);
      })
      .catch(function (error) {
        clearTimer();
        var why = str(error && error.message) || "unknown error";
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
    var accepted = acceptedWorkerActive(name, args);
    button.textContent = idleLabel;
    button.removeAttribute("aria-busy");
    button.removeAttribute("data-action-state");
    button.removeAttribute("data-action-id");
    button.setAttribute("data-action-name", name);
    if (args && args.worker_id) button.setAttribute("data-action-target", str(args.worker_id));
    if (intent && intent.pending) {
      button.disabled = true;
      button.textContent = "Sending…";
      button.setAttribute("aria-busy", "true");
      button.setAttribute("data-action-state", "submitting");
      if (intent.requestId) button.setAttribute("data-action-id", str(intent.requestId));
    } else if (accepted) {
      button.disabled = true;
      button.textContent = "Accepted…";
      button.setAttribute("aria-busy", "true");
      button.setAttribute("data-action-state", "accepted");
      if (accepted.requestId) button.setAttribute("data-action-id", str(accepted.requestId));
    } else if (retryFor(name, args)) {
      button.disabled = false;
      button.textContent = "Try again";
      button.setAttribute("data-action-state", "uncertain");
      if (intent && intent.requestId) button.setAttribute("data-action-id", str(intent.requestId));
    }
    var note = noteFor(name, args);
    if (note) {
      button.title = note;
      if (!button.getAttribute("data-action-state") && /failed:/i.test(note)) {
        button.setAttribute("data-action-state", "failed");
      }
    }
    return button;
  }

  function disable(button, reason) {
    button.disabled = true;
    button.title = reason || ACTIONS_LATER;
    return button;
  }

  /** A button for a one-click action, or one that opens the inline field for an action that needs words. */
  function actionButton(name, args, primary, openField, label) {
    label = label || actionLabel(name);
    var button = el("button", "pill-btn" + (primary ? " is-primary" : ""), label);
    button.type = "button";
    button.setAttribute("data-action", name);
    if (!actionAvailable(name)) return disable(button);
    if (NEEDS_TEXT[name]) {
      if (!openField) return disable(button, "Open the room to write it");
      button.addEventListener("click", openField);
      return button;
    }
    if (!args) return disable(button, "This entry does not say which item to act on");
    showIntent(button, name, args, label);
    button.addEventListener("click", function () { requestAction(name, args); });
    return button;
  }

  /** Opens the room sheet with its inline goal field, and focuses it. */
  function openField(kind, roomId, itemId) {
    var key = kind + ":" + itemId;
    if (ui.roomId !== roomId) openRoom(roomId);
    ui.field = key;
    if (kind === "goal") ui.openGoals.add(roomId);
    render();
    focusKey("field:" + key);
  }

  // ── Spatial Focus transition controller (G50 continuity) ──────────────
  var flightDiskEl = el("div", "focus-flight-disk");
  flightDiskEl.id = "focus-flight-disk";
  flightDiskEl.hidden = true;
  flightDiskEl.setAttribute("aria-hidden", "true");
  flightDiskEl.inert = true;
  if (body && typeof body.appendChild === "function") body.appendChild(flightDiskEl);

  function motionNow() {
    if (ui.motionClock && typeof ui.motionClock.now === "function") return ui.motionClock.now();
    if (root.performance && typeof root.performance.now === "function") return root.performance.now();
    return Date.now();
  }

  function motionRaf(cb) {
    if (ui.motionClock && typeof ui.motionClock.raf === "function") return ui.motionClock.raf(cb);
    if (typeof root.requestAnimationFrame === "function") return root.requestAnimationFrame(cb);
    return null;
  }

  function motionCaf(id) {
    if (id === null || id === undefined) return;
    if (ui.motionClock && typeof ui.motionClock.caf === "function") { ui.motionClock.caf(id); return; }
    if (typeof root.cancelAnimationFrame === "function") root.cancelAnimationFrame(id);
  }

  function motionSetTimeout(cb, ms) {
    if (ui.motionClock && typeof ui.motionClock.setTimeout === "function") return ui.motionClock.setTimeout(cb, ms);
    if (typeof root.setTimeout === "function") return root.setTimeout(cb, ms);
    return null;
  }

  function motionClearTimeout(id) {
    if (id === null || id === undefined) return;
    if (ui.motionClock && typeof ui.motionClock.clearTimeout === "function") { ui.motionClock.clearTimeout(id); return; }
    if (typeof root.clearTimeout === "function") root.clearTimeout(id);
  }

  function shouldAnimateFocusTransition() {
    if (!isWorldMode() || !ui.camera.initialized) return false;
    if (prefersReducedMotion()) return false;
    if (doc && doc.visibilityState === "hidden") return false;
    if (ui.motionClock) return typeof ui.motionClock.raf === "function";
    return typeof root.requestAnimationFrame === "function";
  }

  function cloneCam(cam) {
    if (!cam) return { x: 0, y: 0, scale: 1 };
    return {
      x: Number.isFinite(cam.x) ? cam.x : 0,
      y: Number.isFinite(cam.y) ? cam.y : 0,
      scale: effectivePoseScale(cam)
    };
  }

  function isWorldFocusSettled() {
    return Boolean(isWorldMode() && ui.camera.initialized && ui.roomId && !ui.showMap && !(viewport().w < 900 && ui.sheetExpanded));
  }

  function activeRenderCamera() {
    if (ui.focusTransition && ui.focusTransition.cam) return ui.focusTransition.cam;
    if (isWorldFocusSettled() && ui.focusCamera) return ui.focusCamera;
    return ui.camera;
  }

  function activeFocusDim() {
    if (ui.focusTransition && Number.isFinite(ui.focusTransition.focusDim)) return ui.focusTransition.focusDim;
    if (isWorldFocusSettled()) return 1;
    return 0;
  }

  function activeFocusRoomId() {
    if (ui.focusTransition && ui.focusTransition.roomId) return ui.focusTransition.roomId;
    if (isWorldFocusSettled()) return ui.roomId;
    return null;
  }

  function worldRoomSlot(roomId) {
    if (!roomId || !data || !data.world || !data.world.rooms) return null;
    var slot = data.world.rooms[roomId];
    if (!slot || !Number.isFinite(slot.x) || !Number.isFinite(slot.y)) return null;
    return slot;
  }

  function roomRegionColor(room) {
    if (!room) return REGION_UNASSIGNED_COLOR;
    if (!room.keeper) return REGION_UNASSIGNED_COLOR;
    var inbox = keeperInbox(room.keeper);
    return regionColorForKey(inbox || room.keeper, true);
  }

  function settledSheetRect(forMapMode) {
    var view = viewport();
    if (view.w >= 900) {
      var sw = Math.min(sheetWidth(), Math.max(0, view.w - 32));
      var left = Math.max(16, view.w - 20 - sw);
      return { left: left, top: 20, right: left + sw, bottom: Math.max(20, view.h - 20), width: sw, height: Math.max(0, view.h - 40) };
    }
    var topBarH = measureTopBarBottom();
    if (ui.sheetExpanded) {
      return { left: 0, top: 0, right: view.w, bottom: view.h, width: view.w, height: view.h };
    }
    var top = forMapMode ? Math.round(view.h * 0.44) : (topBarH + computeNarrowFocusBandH(view.h, topBarH));
    return { left: 0, top: top, right: view.w, bottom: view.h, width: view.w, height: Math.max(0, view.h - top) };
  }

  function freeAreaForFocus(roomId) {
    var view = viewport();
    var topBarH = measureTopBarBottom();
    if (view.w < 900 && isWorldMode() && !ui.sheetExpanded) {
      return { x: 0, y: 0, w: view.w, h: computeNarrowFocusBandH(view.h, topBarH), topOffset: topBarH };
    }
    var otherAlerts = ui.alerts.size - (ui.alerts.has(roomId) ? 1 : 0);
    var top = !ui.visit && otherAlerts > 0 ? Math.max(108, topBarH + 44) : Math.max(70, topBarH + 14);
    var settled = settledSheetRect(false);
    var sheetW = view.w >= 900 ? Math.max(0, view.w - settled.left + 12) : 0;
    var dockH = measureDockH();
    return { x: 0, y: top, w: Math.max(0, view.w - sheetW), h: Math.max(0, view.h - top - dockH), topOffset: 0 };
  }

  function computeFocusCoreTarget(roomId, explicitArea) {
    var room = roomById(roomId);
    if (!room) return null;
    var view = viewport();
    var area = explicitArea || freeAreaForFocus(roomId);
    var topOffset = explicitArea
      ? (view.w < 900 && isWorldMode() ? measureTopBarBottom() : 0)
      : (area.topOffset || 0);
    var agents = orderedSeats(room);
    var add = roomInviteMenu(room);
    var layout = computeFocusLayout(agents.length + (add ? 1 : 0), area.w, area.h);
    return {
      x: area.x + layout.cx,
      y: topOffset + area.y + layout.cy,
      d: layout.coreD,
      layout: layout,
      area: area,
      topOffset: topOffset
    };
  }

  function projectionViewport() {
    var view = typeof viewport === "function" ? viewport() : { w: 1360, h: 850 };
    return {
      w: Math.max(1, Math.round(view.w || 1360)),
      h: Math.max(1, Math.round(view.h || 850))
    };
  }

  function computeFocusTargetCamera(roomId, fromCam, targetCore, startD) {
    var slot = worldRoomSlot(roomId);
    if (!slot || !targetCore) return null;
    var view = projectionViewport();
    var s0 = effectivePoseScale(fromCam || ui.camera);
    var capD = Math.max(22, Number(startD) || capDiameterForScale(s0));
    // Target genuine zoom >= max(1.35 * s0, 1.35) subject to keeper-boundary context fit,
    // while always keeping a clear zoom-in above s0 even when Map started at CAMERA_MAX_SCALE.
    var floorZoom = Math.min(4.2, Math.max(s0 * 1.25, 1.25));
    var targetMinZoom = Math.min(4.2, Math.max(s0 * 1.35, 1.35));
    var ratioScale = s0 * Math.min(2.6, Math.max(1.45, (targetCore.d / capD) * 0.56));
    var desired = Math.max(targetMinZoom, Math.min(4.2, ratioScale));
    var contextCap = Infinity;
    var byPatch = worldPatchMap(data.world);
    var ownerPatch = slot.patch_key ? byPatch.byKey.get(slot.patch_key) : null;
    if (ownerPatch && ownerPatch.kind === "keeper" && Number.isFinite(ownerPatch.x) && Number.isFinite(ownerPatch.y)) {
      var distToKeeper = Math.hypot(slot.x - ownerPatch.x, slot.y - ownerPatch.y);
      if (distToKeeper > 10) {
        var minSpan = Math.min(targetCore.area.w, targetCore.area.h) * 0.48;
        contextCap = minSpan / (distToKeeper * 0.85);
      }
    }
    var s1 = Math.max(floorZoom, Math.min(4.2, Math.min(desired, Math.max(floorZoom, contextCap))));
    return {
      x: slot.x - (targetCore.x - view.w / 2) / s1,
      y: slot.y - (targetCore.y - view.h / 2) / s1,
      scale: s1
    };
  }

  function computeMapSelectionCamera(roomId) {
    var base = cloneCam(ui.savedUserCamera || ui.camera);
    if (!isWorldMode() || !ui.camera.initialized || !data.world) return base;
    if (ui.framingOverride) return cloneCam(ui.camera);
    var world = data.world;
    var slot = worldRoomSlot(roomId);
    if (!slot) return base;
    var byPatch = worldPatchMap(world);
    var minX = slot.x - 82, maxX = slot.x + 82, minY = slot.y - 58, maxY = slot.y + 68;
    var ownerPatch = slot.patch_key ? byPatch.byKey.get(slot.patch_key) : null;
    if (ownerPatch && ownerPatch.kind === "keeper" && Number.isFinite(ownerPatch.x) && Number.isFinite(ownerPatch.y)) {
      minX = Math.min(minX, ownerPatch.x - 112);
      maxX = Math.max(maxX, ownerPatch.x + 112);
      minY = Math.min(minY, ownerPatch.y - 42);
      maxY = Math.max(maxY, ownerPatch.y + 56);
    }
    var avail = unobscuredMapRectFor(true);
    var view = viewport();
    var boxW = Math.max(1, maxX - minX);
    var boxH = Math.max(1, maxY - minY);
    var scale = clampCameraScale(base.scale);
    if (boxW * scale > avail.w || boxH * scale > avail.h) {
      scale = clampCameraScale(Math.min(scale, avail.w / boxW, avail.h / boxH));
    }
    var tl = worldToScreen(minX, minY, { x: base.x, y: base.y, scale: scale }, view.w, view.h);
    var br = worldToScreen(maxX, maxY, { x: base.x, y: base.y, scale: scale }, view.w, view.h);
    var dx = 0, dy = 0;
    if (br.x - tl.x > avail.w) dx = (avail.left + avail.w / 2) - (tl.x + br.x) / 2;
    else if (tl.x < avail.left) dx = avail.left - tl.x;
    else if (br.x > avail.right) dx = avail.right - br.x;
    if (br.y - tl.y > avail.h) dy = (avail.top + avail.h / 2) - (tl.y + br.y) / 2;
    else if (tl.y < avail.top) dy = avail.top - tl.y;
    else if (br.y > avail.bottom) dy = avail.bottom - br.y;
    return { x: base.x - dx / scale, y: base.y - dy / scale, scale: scale };
  }

  function syncFocusContextCamera() {
    if (!isWorldFocusSettled()) {
      if (!ui.focusTransition) ui.focusCamera = null;
      return;
    }
    var targetCore = computeFocusCoreTarget(ui.roomId, ui.area || null);
    if (!targetCore) return;
    var baseCam = ui.savedUserCamera || ui.camera;
    ui.focusCamera = computeFocusTargetCamera(ui.roomId, baseCam, targetCore, capDiameterForScale(baseCam.scale));
  }

  function capturePaintedRoomDisk(roomId) {
    if (!roomId) return null;
    if (ui.focusTransition && ui.focusTransition.roomId === roomId && ui.focusTransition.disk) {
      return {
        x: ui.focusTransition.disk.x,
        y: ui.focusTransition.disk.y,
        d: ui.focusTransition.disk.d,
        cam: cloneCam(ui.focusTransition.cam),
        focusDim: ui.focusTransition.focusDim
      };
    }
    var view = viewport();
    var cam = cloneCam(activeRenderCamera());
    try {
      var capBtn = keyed.get("room:" + roomId) ||
        (typeof stageEl.querySelector === "function" ? stageEl.querySelector('.room-orb[data-room-id="' + roomId + '"]') : null);
      var ringEl = capBtn && typeof capBtn.querySelector === "function" ? capBtn.querySelector(".region-cap-ring") : null;
      var measureEl = ringEl || capBtn;
      if (measureEl && typeof measureEl.getBoundingClientRect === "function") {
        var r = measureEl.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          var d = ringEl ? r.width : capDiameterForScale(cam.scale);
          var cy = ringEl ? (r.top + r.height / 2) : (r.top + d / 2);
          return { x: r.left + r.width / 2, y: cy, d: d, cam: cam, focusDim: 0 };
        }
      }
    } catch (error) { /* ignore */ }
    var slot = worldRoomSlot(roomId);
    if (slot) {
      var pView = projectionViewport();
      var pt = projectWorldPoint(slot.x, slot.y, cam, pView.w, pView.h);
      return { x: pt.x, y: pt.y, d: capDiameterForScale(cam.scale), cam: cam, focusDim: 0 };
    }
    var pos = ui.fleetPositions && ui.fleetPositions.rooms ? ui.fleetPositions.rooms.get(roomId) : null;
    return pos ? { x: pos.x, y: pos.y, d: capDiameterForScale(cam.scale), cam: cam, focusDim: 0 } : null;
  }

  function capturePaintedFocusCore(roomId) {
    if (ui.focusTransition && ui.focusTransition.disk) {
      return {
        x: ui.focusTransition.disk.x,
        y: ui.focusTransition.disk.y,
        d: ui.focusTransition.disk.d,
        cam: cloneCam(ui.focusTransition.cam),
        focusDim: ui.focusTransition.focusDim
      };
    }
    var cam = cloneCam(ui.focusCamera || ui.camera);
    try {
      var coreEl = typeof focusLayer.querySelector === "function" ? focusLayer.querySelector(".focus-core") : null;
      if (coreEl && typeof coreEl.getBoundingClientRect === "function") {
        var r = coreEl.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, d: r.width, cam: cam, focusDim: 1 };
        }
      }
    } catch (error) { /* ignore */ }
    var target = computeFocusCoreTarget(roomId, ui.area || null);
    if (target) return { x: target.x, y: target.y, d: target.d, cam: cam, focusDim: 1 };
    return null;
  }

  function populateFlightDisk(room) {
    if (!flightDiskEl || !room) return;
    flightDiskEl.textContent = "";
    var color = roomRegionColor(room);
    var counts = roomCounts(room);
    var agents = orderedSeats(room);
    var totalMembers = list(room.agents).length;
    var busyMembers = counts.working || 0;
    flightDiskEl.style.setProperty("--flight-tone", color);
    var capFace = el("div", "flight-cap-face");
    capFace.appendChild(regionCapGraphic(totalMembers, busyMembers, color));
    flightDiskEl.appendChild(capFace);
    var coreFace = el("div", "flight-core-face");
    coreFace.appendChild(el("span", "core-name", str(room.name) || "room"));
    coreFace.appendChild(el("span", "core-keeper", room.keeper ? room.keeper : "no keeper"));
    var statusText = counts.blockers
      ? plural(counts.blockers, "open blocker", "open blockers")
      : counts.held
        ? (counts.held + " held")
        : plural(agents.length, "member", "members");
    coreFace.appendChild(el("span", "core-status", statusText));
    flightDiskEl.appendChild(coreFace);
  }

  function cancelFocusTransitionTimers(tr) {
    if (!tr) return;
    if (tr.rafId !== null && tr.rafId !== undefined) {
      motionCaf(tr.rafId);
      tr.rafId = null;
    }
    if (tr.deadlineId !== null && tr.deadlineId !== undefined) {
      motionClearTimeout(tr.deadlineId);
      tr.deadlineId = null;
    }
  }

  function syncInFlightOrbClass(roomId) {
    if (!stageEl || typeof stageEl.querySelectorAll !== "function") return;
    var existing = stageEl.querySelectorAll(".room-orb.is-in-flight");
    for (var i = 0; i < existing.length; i += 1) {
      if (!roomId || existing[i].getAttribute("data-room-id") !== roomId) {
        existing[i].classList.remove("is-in-flight");
      }
    }
    if (roomId && typeof stageEl.querySelector === "function") {
      var target = stageEl.querySelector('.room-orb[data-room-id="' + roomId + '"]');
      if (target) target.classList.add("is-in-flight");
    }
  }

  function clearTransitionInlineStyles() {
    syncInFlightOrbClass(null);
    if (body && body.classList) {
      body.classList.remove("is-focus-transitioning", "is-focus-exiting");
    }
    if (sheetEl) {
      sheetEl.style.transform = "";
      sheetEl.inert = false;
    }
    if (stageEl) {
      stageEl.style.opacity = "";
    }
    if (focusLayer) {
      focusLayer.style.removeProperty("--focus-reveal");
      focusLayer.style.removeProperty("--focus-reveal-scale");
      focusLayer.style.removeProperty("--focus-backdrop-alpha");
    }
    if (flightDiskEl) {
      flightDiskEl.hidden = true;
      flightDiskEl.style.transform = "";
      flightDiskEl.style.opacity = "";
    }
  }

  function cancelFocusTransitionHard() {
    var tr = ui.focusTransition;
    if (!tr) return;
    ui.motionToken += 1;
    cancelFocusTransitionTimers(tr);
    ui.focusTransition = null;
    clearTransitionInlineStyles();
  }

  function applyFocusTransitionFrame(tr, rawT) {
    var viewNow = projectionViewport();
    if (!tr._inRetarget && (viewNow.w !== tr.viewW || viewNow.h !== tr.viewH)) {
      retargetActiveTransition();
      return;
    }
    var t = Math.max(0, Math.min(1, Number(rawT) || 0));
    var e = 1 - Math.pow(1 - t, 3);
    var vw = viewNow.w;
    var vh = viewNow.h;
    var x = lerpNum(tr.from.x, tr.to.x, e);
    var y = lerpNum(tr.from.y, tr.to.y, e);
    var d = lerpNum(tr.from.d, tr.to.d, e);
    var s0 = Math.max(0.25, tr.from.scale);
    var s1 = Math.max(0.25, tr.to.scale);
    var s = Math.exp(lerpNum(Math.log(s0), Math.log(s1), e));
    var wx = lerpNum(tr.fromWorldPt.x, tr.worldPt.x, e);
    var wy = lerpNum(tr.fromWorldPt.y, tr.worldPt.y, e);
    tr.currentWorldPt = { x: wx, y: wy };
    var cam = {
      x: wx - (x - vw / 2) / s,
      y: wy - (y - vh / 2) / s,
      scale: s
    };
    var focusDim = lerpNum(tr.from.focusDim, tr.to.focusDim, e);
    tr.progress = t;
    tr.cam = cam;
    tr.disk = { x: x, y: y, d: d };
    tr.focusDim = focusDim;

    if (flightDiskEl) {
      var dKey = d.toFixed(1);
      if (tr._lastFlightHidden !== false) {
        flightDiskEl.hidden = false;
        tr._lastFlightHidden = false;
      }
      if (tr._lastFlightOp !== "1") {
        flightDiskEl.style.opacity = "1";
        tr._lastFlightOp = "1";
      }
      if (tr._lastFlightD !== dKey) {
        tr._lastFlightD = dKey;
        var dPx = px(d);
        flightDiskEl.style.width = dPx;
        flightDiskEl.style.height = dPx;
        flightDiskEl.style.setProperty("--orb-d", dPx);
        flightDiskEl.style.setProperty("--core-d", dPx);
      }
      var flightTx = "translate3d(" + (x - d / 2).toFixed(2) + "px, " + (y - d / 2).toFixed(2) + "px, 0)";
      if (tr._lastFlightTx !== flightTx) {
        tr._lastFlightTx = flightTx;
        flightDiskEl.style.transform = flightTx;
      }
      var capOp = 0, coreOp = 1;
      if (tr.mode === "enter") {
        capOp = Math.max(0, Math.min(1, 1 - e * 1.85));
        coreOp = Math.max(0, Math.min(1, (e - 0.22) / 0.55));
      } else if (tr.mode === "exit-back" || tr.mode === "to-map") {
        coreOp = Math.max(0, Math.min(1, 1 - e * 1.85));
        capOp = Math.max(0, Math.min(1, (e - 0.22) / 0.55));
      } else if (tr.mode === "switch") {
        capOp = Math.max(0, Math.min(1, (1 - e) * 0.45));
        coreOp = Math.max(0.55, Math.min(1, 0.55 + e * 0.45));
      }
      var capOpStr = capOp.toFixed(3);
      var coreOpStr = coreOp.toFixed(3);
      var mixStr = focusDim.toFixed(3);
      if (tr._lastCapOp !== capOpStr) { tr._lastCapOp = capOpStr; flightDiskEl.style.setProperty("--flight-cap-op", capOpStr); }
      if (tr._lastCoreOp !== coreOpStr) { tr._lastCoreOp = coreOpStr; flightDiskEl.style.setProperty("--flight-core-op", coreOpStr); }
      if (tr._lastMix !== mixStr) { tr._lastMix = mixStr; flightDiskEl.style.setProperty("--flight-core-mix", mixStr); }
    }

    if (focusLayer) {
      var reveal = 0;
      if (tr.mode === "enter" || tr.mode === "switch") {
        reveal = Math.max(0, Math.min(1, (e - 0.34) / 0.66));
      } else {
        reveal = Math.max(0, Math.min(1, 1 - e * 2.4));
      }
      var revStr = reveal.toFixed(3);
      var revScaleStr = lerpNum(0.88, 1, reveal).toFixed(3);
      var backdropStr = (focusDim * 0.26).toFixed(3);
      if (tr._lastReveal !== revStr) { tr._lastReveal = revStr; focusLayer.style.setProperty("--focus-reveal", revStr); }
      if (tr._lastRevealScale !== revScaleStr) { tr._lastRevealScale = revScaleStr; focusLayer.style.setProperty("--focus-reveal-scale", revScaleStr); }
      if (tr._lastBackdrop !== backdropStr) { tr._lastBackdrop = backdropStr; focusLayer.style.setProperty("--focus-backdrop-alpha", backdropStr); }
    }

    if (stageEl) {
      var stageOp = 0;
      if (tr.mode === "enter") {
        stageOp = Math.max(0, Math.min(1, 1 - e * 2.1));
      } else {
        // Keep stage DOM hidden during reverse/switch motion so no stale-coordinate caps ghost;
        // canvas projects contours/spokes/terrain continuously until exact handoff at t=1.
        stageOp = 0;
      }
      var stageOpStr = stageOp.toFixed(3);
      if (tr._lastStageOp !== stageOpStr) {
        tr._lastStageOp = stageOpStr;
        stageEl.style.opacity = stageOpStr;
      }
    }

    if (sheetEl && tr.animateSheet && tr.sheetSettled) {
      var settled = tr.sheetSettled;
      var targetHiddenFrac = lerpNum(tr.fromSheetHiddenFrac, tr.toSheetHiddenFrac, e);
      var nextSheetTx = "";
      if (vw >= 900) {
        var travelX = Math.max(1, vw - settled.left + 24);
        var naturalTx = targetHiddenFrac * travelX;
        var minClearTx = Math.max(0, (x + d / 2 + 12) - settled.left);
        var tx = Math.max(naturalTx, minClearTx);
        tr.sheetHiddenFrac = Math.max(0, Math.min(1, tx / travelX));
        nextSheetTx = tx > 0.1 ? ("translate3d(" + tx.toFixed(2) + "px, 0, 0)") : "";
      } else {
        var travelY = Math.max(1, vh - settled.top + 24);
        var naturalTy = targetHiddenFrac * travelY;
        var minClearTy = Math.max(0, (y + d / 2 + 12) - settled.top);
        var ty = Math.max(naturalTy, minClearTy);
        tr.sheetHiddenFrac = Math.max(0, Math.min(1, ty / travelY));
        nextSheetTx = ty > 0.1 ? ("translate3d(0, " + ty.toFixed(2) + "px, 0)") : "";
      }
      if (tr._lastSheetTx !== nextSheetTx) {
        tr._lastSheetTx = nextSheetTx;
        sheetEl.style.transform = nextSheetTx;
      }
    } else if (sheetEl) {
      tr.sheetHiddenFrac = 0;
      if (tr._lastSheetTx !== "") {
        tr._lastSheetTx = "";
        sheetEl.style.transform = "";
      }
    }

    try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
  }

  function settleFocusTransition(tr) {
    if (!tr || ui.focusTransition !== tr || tr.token !== ui.motionToken) return;
    cancelFocusTransitionTimers(tr);
    // Paint exact t=1 pose first so the final handoff frame matches endpoint <= 1 CSS px.
    applyFocusTransitionFrame(tr, 1);
    ui.focusTransition = null;
    if (tr.mode === "enter" || tr.mode === "switch") {
      ui.focusCamera = cloneCam(tr.targetCam);
      syncInFlightOrbClass(null);
      if (ui.renderAfterTransition) {
        ui.renderAfterTransition = false;
        render();
      }
      if (body && body.classList) body.classList.remove("is-focus-transitioning", "is-focus-exiting");
      if (sheetEl) { sheetEl.style.transform = ""; sheetEl.inert = false; }
      if (stageEl) stageEl.style.opacity = "";
      if (focusLayer) {
        focusLayer.style.removeProperty("--focus-reveal");
        focusLayer.style.removeProperty("--focus-reveal-scale");
        focusLayer.style.removeProperty("--focus-backdrop-alpha");
      }
      if (flightDiskEl) {
        flightDiskEl.hidden = true;
        flightDiskEl.style.transform = "";
      }
      try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
      if (tr.returnFocusKey) {
        var active = activeKey();
        if (!active || active === "room:" + tr.roomId || active === tr.returnFocusKey) {
          focusKey(tr.returnFocusKey);
        }
      }
      return;
    }
    if (tr.mode === "to-map") {
      ui.showMap = true;
      ui.focusCamera = null;
      syncInFlightOrbClass(null);
      if (tr.targetCam) {
        ui.camera.x = tr.targetCam.x;
        ui.camera.y = tr.targetCam.y;
        ui.camera.scale = clampCameraScale(tr.targetCam.scale);
      }
      if (body && body.classList) body.classList.remove("is-focus-transitioning", "is-focus-exiting");
      if (sheetEl) { sheetEl.style.transform = ""; sheetEl.inert = false; }
      if (stageEl) stageEl.style.opacity = "";
      if (focusLayer) {
        focusLayer.style.removeProperty("--focus-reveal");
        focusLayer.style.removeProperty("--focus-reveal-scale");
        focusLayer.style.removeProperty("--focus-backdrop-alpha");
      }
      ui.renderAfterTransition = false;
      render();
      if (flightDiskEl) {
        flightDiskEl.hidden = true;
        flightDiskEl.style.transform = "";
      }
      focusKey("tab-map");
      return;
    }
    if (tr.mode === "exit-back") {
      syncInFlightOrbClass(null);
      if (body && body.classList) body.classList.remove("is-focus-transitioning", "is-focus-exiting");
      if (sheetEl) { sheetEl.style.transform = ""; sheetEl.inert = false; }
      if (stageEl) stageEl.style.opacity = "";
      if (focusLayer) {
        focusLayer.style.removeProperty("--focus-reveal");
        focusLayer.style.removeProperty("--focus-reveal-scale");
        focusLayer.style.removeProperty("--focus-backdrop-alpha");
      }
      ui.renderAfterTransition = false;
      commitCloseAll(tr.exitState || null);
      if (flightDiskEl) {
        flightDiskEl.hidden = true;
        flightDiskEl.style.transform = "";
      }
    }
  }

  function startFocusTransition(spec) {
    cancelFocusTransitionTimers(ui.focusTransition);
    var token = ++ui.motionToken;
    var startTime = motionNow();
    var viewNow = projectionViewport();
    var fromWorld = spec.fromWorldPt
      ? { x: spec.fromWorldPt.x, y: spec.fromWorldPt.y }
      : { x: spec.worldPt.x, y: spec.worldPt.y };
    var defaultFromSheetFrac = spec.mode === "exit-back" ? 0 : (spec.animateSheet ? 1 : 0);
    var defaultToSheetFrac = spec.mode === "exit-back" ? 1 : 0;
    var fromSheetFrac = Number.isFinite(spec.fromSheetHiddenFrac) ? Math.max(0, Math.min(1, spec.fromSheetHiddenFrac)) : defaultFromSheetFrac;
    var toSheetFrac = Number.isFinite(spec.toSheetHiddenFrac) ? Math.max(0, Math.min(1, spec.toSheetHiddenFrac)) : defaultToSheetFrac;
    var tr = {
      token: token,
      mode: spec.mode,
      roomId: spec.roomId,
      fromWorldPt: fromWorld,
      worldPt: { x: spec.worldPt.x, y: spec.worldPt.y },
      currentWorldPt: { x: fromWorld.x, y: fromWorld.y },
      viewW: viewNow.w,
      viewH: viewNow.h,
      dockH: measureDockH(),
      startTime: startTime,
      duration: Math.max(120, Number(spec.duration) || 300),
      from: spec.from,
      to: spec.to,
      targetCam: cloneCam(spec.targetCam),
      cam: cloneCam(spec.fromCam),
      disk: { x: spec.from.x, y: spec.from.y, d: spec.from.d },
      focusDim: spec.from.focusDim,
      progress: 0,
      animateSheet: Boolean(spec.animateSheet),
      fromSheetHiddenFrac: fromSheetFrac,
      toSheetHiddenFrac: toSheetFrac,
      sheetHiddenFrac: fromSheetFrac,
      sheetSettled: spec.sheetSettled || settledSheetRect(spec.mode === "to-map"),
      returnFocusKey: spec.returnFocusKey || null,
      exitState: spec.exitState || null,
      rafId: null,
      deadlineId: null,
      _inRetarget: false
    };
    ui.focusTransition = tr;
    ui.renderAfterTransition = false;
    if (body && body.classList) {
      body.classList.add("is-focus-transitioning");
      body.classList.toggle("is-focus-exiting", tr.mode === "exit-back");
    }
    if (sheetEl) sheetEl.inert = tr.mode === "exit-back";
    syncInFlightOrbClass(tr.roomId);
    populateFlightDisk(roomById(tr.roomId));
    if (spec.preRender) {
      ui.inPreRender = true;
      try { render(); } finally { ui.inPreRender = false; }
      syncInFlightOrbClass(tr.roomId);
    }
    // Apply frame t=0 synchronously BEFORE first paint so there is zero 1-frame hole or sheet jump.
    applyFocusTransitionFrame(tr, 0);

    var step = function () {
      if (ui.focusTransition !== tr || tr.token !== ui.motionToken) return;
      tr.rafId = null;
      var elapsed = motionNow() - tr.startTime;
      var t = tr.duration > 0 ? Math.max(0, Math.min(1, elapsed / tr.duration)) : 1;
      if (t >= 1) {
        settleFocusTransition(tr);
        return;
      }
      applyFocusTransitionFrame(tr, t);
      tr.rafId = motionRaf(step);
    };
    tr.rafId = motionRaf(step);
    tr.deadlineId = motionSetTimeout(function () {
      if (ui.focusTransition === tr && tr.token === ui.motionToken) {
        settleFocusTransition(tr);
      }
    }, tr.duration + 180);
  }

  function retargetActiveTransition() {
    var tr = ui.focusTransition;
    if (!tr || tr.token !== ui.motionToken || tr._inRetarget) return;
    var slot = worldRoomSlot(tr.roomId);
    if (!slot || !roomById(tr.roomId)) {
      settleFocusTransition(tr);
      return;
    }
    tr._inRetarget = true;
    try {
      var view = projectionViewport();
      // Keep CSS vars aligned with the new viewport before measuring settledSheetRect / computeFocusCoreTarget.
      var topBarHNow = measureTopBarBottom();
      if (body && body.style) {
        setBodyVarIfChanged("--top-bar-h", px(topBarHNow));
        setBodyVarIfChanged("--focus-band-h", px(computeNarrowFocusBandH(view.h, topBarHNow)));
      }
      tr.fromWorldPt = tr.currentWorldPt ? { x: tr.currentWorldPt.x, y: tr.currentWorldPt.y } : { x: slot.x, y: slot.y };
      tr.worldPt = { x: slot.x, y: slot.y };
      tr.currentWorldPt = { x: tr.fromWorldPt.x, y: tr.fromWorldPt.y };
      tr.viewW = view.w;
      tr.viewH = view.h;
      tr.dockH = measureDockH();
      tr.from = {
        x: tr.disk.x,
        y: tr.disk.y,
        d: tr.disk.d,
        scale: effectivePoseScale(tr.cam),
        focusDim: tr.focusDim
      };
      // Carry the actual painted sheet fraction across retarget/breakpoint change (never restarting from 0 or 1).
      tr.fromSheetHiddenFrac = Number.isFinite(tr.sheetHiddenFrac) ? tr.sheetHiddenFrac : tr.fromSheetHiddenFrac;
      tr.startTime = motionNow();
      tr.duration = Math.max(140, Math.round(tr.duration * Math.max(0.35, 1 - tr.progress)));
      // Re-arm safety deadline to match the retargeted duration (Claude #51053 R1).
      if (tr.deadlineId !== null && tr.deadlineId !== undefined) {
        motionClearTimeout(tr.deadlineId);
        tr.deadlineId = null;
      }
      tr.deadlineId = motionSetTimeout(function () {
        if (ui.focusTransition === tr && tr.token === ui.motionToken) {
          settleFocusTransition(tr);
        }
      }, tr.duration + 180);

      if (tr.mode === "enter" || tr.mode === "switch") {
        var targetCore = computeFocusCoreTarget(tr.roomId, null);
        if (!targetCore) { settleFocusTransition(tr); return; }
        var baseCam = ui.savedUserCamera || ui.camera;
        var nextCam = computeFocusTargetCamera(tr.roomId, baseCam, targetCore, capDiameterForScale(baseCam.scale));
        if (!nextCam) { settleFocusTransition(tr); return; }
        tr.to = { x: targetCore.x, y: targetCore.y, d: targetCore.d, scale: nextCam.scale, focusDim: 1 };
        tr.targetCam = nextCam;
        tr.sheetSettled = settledSheetRect(false);
      } else if (tr.mode === "to-map") {
        var mapCam = computeMapSelectionCamera(tr.roomId);
        var mapPt = projectWorldPoint(slot.x, slot.y, mapCam, view.w, view.h);
        tr.to = { x: mapPt.x, y: mapPt.y, d: capDiameterForScale(mapCam.scale), scale: mapCam.scale, focusDim: 0 };
        tr.targetCam = mapCam;
        tr.sheetSettled = settledSheetRect(true);
      } else if (tr.mode === "exit-back") {
        var destCam = tr.exitState && tr.exitState.preserveExplicitCamera
          ? cloneCam(ui.camera)
          : cloneCam(ui.savedUserCamera || ui.camera);
        var destPt = projectWorldPoint(slot.x, slot.y, destCam, view.w, view.h);
        tr.to = { x: destPt.x, y: destPt.y, d: capDiameterForScale(destCam.scale), scale: destCam.scale, focusDim: 0 };
        tr.targetCam = destCam;
        tr.sheetSettled = settledSheetRect(false);
      }
      applyFocusTransitionFrame(tr, 0);
    } finally {
      tr._inRetarget = false;
    }
  }

  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", function () {
      if (doc.visibilityState === "hidden" && ui.focusTransition) {
        settleFocusTransition(ui.focusTransition);
      }
    });
  }

  root.RoomsOrrery.setMotionClock = function (clock) {
    ui.motionClock = clock || null;
  };
  root.RoomsOrrery.getMotionState = function () {
    var tr = ui.focusTransition;
    return {
      active: Boolean(tr),
      mode: tr ? tr.mode : null,
      roomId: activeFocusRoomId(),
      progress: tr ? tr.progress : (isWorldFocusSettled() ? 1 : 0),
      cam: cloneCam(activeRenderCamera()),
      disk: tr && tr.disk ? { x: tr.disk.x, y: tr.disk.y, d: tr.disk.d } : null,
      focusDim: activeFocusDim(),
      renderCount: ui.renderCount,
      stageRenderCount: ui.stageRenderCount
    };
  };

  // ── Navigation ────────────────────────────────────────────────────────
  function cancelInFlightModelPreviews() {
    ui.modelViews.forEach(function (st) {
      if (st && st.phase === "previewing") {
        st.submitToken = (st.submitToken || 0) + 1;
        if (st.previewTimer !== null && st.previewTimer !== undefined) {
          if (typeof root.clearTimeout === "function") root.clearTimeout(st.previewTimer);
          st.previewTimer = null;
        }
        if (st.previewAbort && typeof st.previewAbort.abort === "function") {
          try { st.previewAbort.abort(); } catch (_ignored) {}
          st.previewAbort = null;
        }
        st.phase = null;
        st.pending = false;
        st.note = "";
      }
    });
  }

  function openRoom(roomId) {
    // Capture clean layout measurements once before any openRoom/transition/render DOM writes.
    var openMetrics = captureRenderMetrics();
    var prevMetrics = ui.renderMetrics;
    ui.renderMetrics = openMetrics;
    try {
      var prevRoomId = ui.roomId;
      if (prevRoomId !== roomId) {
        closeModelPopover(false);
        cancelInFlightModelPreviews();
      }
      var prevTr = ui.focusTransition;
      var wasExit = Boolean(prevTr && prevTr.mode === "exit-back");
      var wasWorldFocus = Boolean(isWorldMode() && ui.camera.initialized && prevRoomId && !ui.showMap && !wasExit);
      var wasSameRoom = prevRoomId === roomId;
      var wasSheetOpen = sheetOpen() && !wasExit;
      var startDisk = null;
      var fromWorldPt = null;
      if (isWorldMode() && ui.camera.initialized && worldRoomSlot(roomId)) {
        if (wasWorldFocus && !wasSameRoom) {
          // Focus A -> Focus B: keep the single disk on screen starting from the exact painted Focus disk,
          // interpolate world anchor A -> B so terrain & boundaries glide continuously with explicit B identity handoff.
          startDisk = capturePaintedFocusCore(prevRoomId);
          var prevSlot = (prevTr && prevTr.currentWorldPt)
            ? { x: prevTr.currentWorldPt.x, y: prevTr.currentWorldPt.y }
            : worldRoomSlot(prevRoomId);
          if (prevSlot) fromWorldPt = { x: prevSlot.x, y: prevSlot.y };
        } else {
          startDisk = capturePaintedRoomDisk(roomId);
          if (prevTr && prevTr.currentWorldPt) {
            fromWorldPt = { x: prevTr.currentWorldPt.x, y: prevTr.currentWorldPt.y };
          }
        }
      }
      if (ui.focusTransition) cancelFocusTransitionHard();
      ui.placePatch = null;
      captureSavedUserCamera();
      closeManagement();
      ui.inviteRoom = null;
      ui.inviteOpener = null;
      ui.startRoom = null;
      ui.startRoomPanelEl = null;
      ui.roomId = roomId;
      ui.roomOpenEpoch = (ui.roomOpenEpoch || 0) + 1;
      ui.roomPanel = null;
      ui.selectedGoalKey = null;
      ui.goalListScroll = 0;
      ui.goalCriteriaOpen.clear();
      ui.showRoster = false;
      clearNoticesScopedState();
      // G59: fresh open or reopen evicts ordinary saved pause/page and starts Following at newest.
      readingPositions.delete(roomId);
      // G50: Focus by default on all viewports, with Map one click away.
      ui.showMap = false;
      ui.framingOverride = false;
      ui.sheetExpanded = false;
      ui.focusOrigin = null;
      ui.focusEnterRoomId = null;
      ui.keeperAlias = null;
      ui.memberId = null;
      ui.keeperChoice = null;
      ui.field = null;
      ui.composeNote = "";
      ui.completionDismissed = false;

      var slot = worldRoomSlot(roomId);
      var targetCore = slot ? computeFocusCoreTarget(roomId, null) : null;
      // Always derive settled Focus zoom from the stable Map baseline camera, never compounding prior Focus zoom.
      var baseCam = ui.savedUserCamera || ui.camera;
      var targetCam = slot && targetCore
        ? computeFocusTargetCamera(roomId, baseCam, targetCore, capDiameterForScale(baseCam.scale))
        : null;
      ui.focusCamera = targetCam;

      var prevSheetHiddenFrac = prevTr && Number.isFinite(prevTr.sheetHiddenFrac) ? prevTr.sheetHiddenFrac : (wasSheetOpen ? 0 : 1);
      if (shouldAnimateFocusTransition() && slot && startDisk && targetCore && targetCam) {
        var mode = (wasWorldFocus && !wasSameRoom) ? "switch" : "enter";
        startFocusTransition({
          mode: mode,
          roomId: roomId,
          fromWorldPt: fromWorldPt || { x: slot.x, y: slot.y },
          worldPt: { x: slot.x, y: slot.y },
          duration: mode === "switch" ? 150 : 200,
          from: {
            x: startDisk.x,
            y: startDisk.y,
            d: startDisk.d,
            scale: effectivePoseScale(startDisk.cam),
            focusDim: mode === "switch" ? 1 : (startDisk.focusDim || 0)
          },
          to: {
            x: targetCore.x,
            y: targetCore.y,
            d: targetCore.d,
            scale: targetCam.scale,
            focusDim: 1
          },
          fromCam: startDisk.cam,
          targetCam: targetCam,
          animateSheet: !wasSheetOpen,
          fromSheetHiddenFrac: !wasSheetOpen ? Math.min(prevSheetHiddenFrac, 0.2) : 0,
          toSheetHiddenFrac: 0,
          sheetSettled: settledSheetRect(false),
          returnFocusKey: "back",
          preRender: true
        });
        if (ui.pendingThreadPin) {
          var runOpenPin = ui.pendingThreadPin;
          ui.pendingThreadPin = null;
          runOpenPin();
        }
      } else {
        render();
        focusKey("back");
      }

      if (!ui.messagesLoaded.has(roomId)) {
        loadRoomHistory(roomId);
      }
    } finally {
      ui.pendingThreadPin = null;
      ui.renderMetrics = prevMetrics;
    }
  }

  function loadRoomHistory(roomId) {
    if (!portal || typeof portal.loadMessages !== "function") return Promise.resolve();
    var reqSeq = (ui.messageLoadSeq.get(roomId) || 0) + 1;
    ui.messageLoadSeq.set(roomId, reqSeq);
    return Promise.resolve(portal.loadMessages(roomId)).then(function () {
      if (ui.messageLoadSeq.get(roomId) !== reqSeq) return;
      ui.messagesLoaded.add(roomId);
      ui.messageErrors.delete(roomId);
      if (ui.roomId === roomId &&
          ui.roomThread && ui.roomThread.roomId === roomId &&
          !ui.roomThread.paused && !ui.roomThread.end) {
        ui.roomThread.jump = true;
      }
      scheduleRender();
    }).catch(function (error) {
      if (ui.messageLoadSeq.get(roomId) !== reqSeq) return;
      ui.messageErrors.set(roomId, str(error && error.message) || "unknown error");
      scheduleRender();
    });
  }

  function toggleRoomMapMode() {
    if (!ui.roomId) return;
    var roomId = ui.roomId;
    var goingToMap = !ui.showMap;
    if (ui.focusTransition && ui.focusTransition.mode === "to-map") goingToMap = false;
    else if (ui.focusTransition && ui.focusTransition.mode === "enter") goingToMap = true;
    var slot = worldRoomSlot(roomId);

    if (goingToMap) {
      ui.sheetExpanded = false;
      ui.framingOverride = false;
      captureSavedUserCamera();
      var startCore = slot ? capturePaintedFocusCore(roomId) : null;
      var prevAnchor = ui.focusTransition && ui.focusTransition.currentWorldPt
        ? { x: ui.focusTransition.currentWorldPt.x, y: ui.focusTransition.currentWorldPt.y }
        : { x: slot.x, y: slot.y };
      if (ui.focusTransition) cancelFocusTransitionHard();
      var mapCam = slot ? computeMapSelectionCamera(roomId) : null;
      if (shouldAnimateFocusTransition() && slot && startCore && mapCam) {
        var view = projectionViewport();
        var mapPt = projectWorldPoint(slot.x, slot.y, mapCam, view.w, view.h);
        startFocusTransition({
          mode: "to-map",
          roomId: roomId,
          fromWorldPt: prevAnchor,
          worldPt: { x: slot.x, y: slot.y },
          duration: 300,
          from: {
            x: startCore.x,
            y: startCore.y,
            d: startCore.d,
            scale: effectivePoseScale(startCore.cam),
            focusDim: startCore.focusDim
          },
          to: {
            x: mapPt.x,
            y: mapPt.y,
            d: capDiameterForScale(mapCam.scale),
            scale: mapCam.scale,
            focusDim: 0
          },
          fromCam: startCore.cam,
          targetCam: mapCam,
          animateSheet: false,
          sheetSettled: settledSheetRect(true),
          returnFocusKey: "tab-map",
          preRender: false
        });
        return;
      }
      ui.showMap = true;
      ui.focusCamera = null;
      render();
      focusKey("tab-map");
      return;
    }

    // Returning from Map -> Focus with sheet already open & settled.
    var startCap = slot ? capturePaintedRoomDisk(roomId) : null;
    if (ui.focusTransition) cancelFocusTransitionHard();
    ui.showMap = false;
    ui.sheetExpanded = false;
    ui.framingOverride = false;
    var mapBaseCam = ui.savedUserCamera || ui.camera;
    var targetCore = slot ? computeFocusCoreTarget(roomId, null) : null;
    var targetCam = slot && targetCore
      ? computeFocusTargetCamera(roomId, mapBaseCam, targetCore, capDiameterForScale(mapBaseCam.scale))
      : null;
    ui.focusCamera = targetCam;
    if (shouldAnimateFocusTransition() && slot && startCap && targetCore && targetCam) {
      startFocusTransition({
        mode: "enter",
        roomId: roomId,
        worldPt: { x: slot.x, y: slot.y },
        duration: 300,
        from: {
          x: startCap.x,
          y: startCap.y,
          d: startCap.d,
          scale: effectivePoseScale(startCap.cam),
          focusDim: startCap.focusDim || 0
        },
        to: {
          x: targetCore.x,
          y: targetCore.y,
          d: targetCore.d,
          scale: targetCam.scale,
          focusDim: 1
        },
        fromCam: startCap.cam,
        targetCam: targetCam,
        animateSheet: false,
        sheetSettled: settledSheetRect(false),
        returnFocusKey: "tab-map",
        preRender: true
      });
      return;
    }
    render();
    focusKey("tab-map");
  }

  function openKeeper(alias) {
    if (ui.focusTransition) cancelFocusTransitionHard();
    ui.focusCamera = null;
    ui.placePatch = null;
    captureSavedUserCamera();
    closeManagement();
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    ui.startRoom = null;
    ui.startRoomPanelEl = null;
    var from = ui.roomId;
    ui.roomId = null;
    ui.showMap = false;
    ui.framingOverride = false;
    ui.sheetExpanded = false;
    ui.focusOrigin = null;
    ui.focusEnterRoomId = null;
    ui.keeperAlias = alias;
    ui.memberId = null;
    ui.field = null;
    ui.composeNote = "";
    ui.completionDismissed = false;
    render();
    focusKey(from ? "back" : "sheet-close");
  }

  // ── Renaming a keeper, in place of its name in the sheet ──────────────
  function startRename(item) {
    var alias = str(item.args && item.args.alias);
    if (!alias) return;
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    ui.roomId = null;
    ui.memberId = null;
    ui.keeperAlias = alias;
    ui.rename = { alias: alias, inbox: item.args.inbox, value: alias, note: "", pending: false, select: true };
    render();
    focusKey("keeper-rename");
  }

  function cancelRename() {
    if (!ui.rename || ui.rename.pending) return;
    ui.rename = null;
    render();
    focusKey("manage-trigger:" + managementKey({ kind: "keeper", id: ui.keeperAlias }));
  }

  async function submitRename() {
    var rename = ui.rename;
    if (!rename || rename.pending) return;
    var name = str(rename.value).trim().toLowerCase();
    if (name === rename.alias) { cancelRename(); return; }
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) {
      rename.note = "Use up to 48 lowercase letters, digits, - or _";
      render();
      focusKey("keeper-rename");
      return;
    }
    if (data.keepers.has(name)) {
      rename.note = name + " is already a keeper";
      render();
      focusKey("keeper-rename");
      return;
    }
    rename.pending = true;
    rename.note = "";
    render();
    var args = { alias: rename.alias, new_alias: name };
    if (typeof rename.inbox === "string") args.inbox = rename.inbox;
    var result;
    try {
      result = await Portal.act("keeper.rename", args, { confirmed: false });
    } catch (e) {
      result = { ok: false, message: "Not confirmed \u00b7 check the keeper's name" };
    }
    if (ui.rename !== rename) return;
    if (result && result.ok) {
      // The sheet follows the keeper to its new name; the map catches up from the stream.
      ui.rename = null;
      if (ui.keeperAlias === rename.alias) { ui.keeperAlias = name; ui.keeperSeen = null; }
      render();
      focusKey("sheet-close");
      return;
    }
    rename.pending = false;
    rename.note = (result && result.message) || "The keeper was not renamed";
    render();
    focusKey("keeper-rename");
  }

  function renameField(alias) {
    var rename = ui.rename;
    var field = el("input", "keeper-rename");
    field.type = "text";
    field.value = rename.value;
    field.maxLength = 48;
    field.autocomplete = "off";
    field.spellcheck = false;
    field.disabled = rename.pending;
    field.setAttribute("aria-label", "New name for " + alias + ". Enter renames, Escape cancels");
    if (rename.note) field.setAttribute("aria-invalid", "true");
    keep(field, "keeper-rename");
    field.addEventListener("input", function () { rename.value = field.value; });
    field.addEventListener("keydown", function (event) {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        rename.value = field.value;
        submitRename();
      }
    });
    field.addEventListener("blur", function () {
      // Leaving the field without Enter leaves the name as it was. A redraw that replaces the field is not leaving it.
      setTimeout(function () { if (ui.rename === rename && !rename.pending && keyed.get("keeper-rename") === field) cancelRename(); }, 0);
    });
    if (rename.select) {
      rename.select = false;
      setTimeout(function () { if (typeof field.select === "function") field.select(); }, 0);
    }
    return field;
  }

  // ── Explicit keeper-patch placement mode (operator-only, fenced) ──────
  var PLACE_PATCH_CLEARANCE = 360;
  var PLACE_PATCH_ROOM_CLEARANCE = 186;
  var PLACE_ROOM_CLEARANCE = 112;
  var PLACE_ANCHOR_CLEARANCE = 76;
  var PLACE_COORD_LIMIT = 50000;
  var placePatchBarEl = null;

  function roundWorldCoord(v) {
    var r = Math.round(Number(v) * 100) / 100;
    return Object.is(r, -0) ? 0 : r;
  }

  function findKeeperWorldPatch(alias) {
    if (!isWorldMode() || !alias || !data.world) return null;
    var byPatch = worldPatchMap(data.world);
    var inbox = keeperInbox(alias);
    var patch = inbox
      ? (byPatch.byKey.get(inbox) || null)
      : (byPatch.byAlias.get(alias) || null);
    if (!patch || patch.kind !== "keeper" || patch.alias !== alias) return null;
    return patch;
  }

  function canPlacePatch(alias) {
    if (!isWorldMode() || !actionAvailable("map.place_patch")) return false;
    return Boolean(findKeeperWorldPatch(alias));
  }

  function evaluatePlacePatchCollision(p) {
    if (!p || !data.world) return { ok: false, message: "Map world state is unavailable." };
    var nx = roundWorldCoord(p.x);
    var ny = roundWorldCoord(p.y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || Math.abs(nx) > PLACE_COORD_LIMIT || Math.abs(ny) > PLACE_COORD_LIMIT) {
      return { ok: false, message: "Choose finite coordinates within map bounds." };
    }
    var patches = list(data.world.patches);
    var otherPatches = [];
    for (var i = 0; i < patches.length; i++) {
      var entry = patches[i];
      if (entry && entry.key !== p.conversationInbox) otherPatches.push(entry);
    }
    var roomsObj = data.world.rooms || {};
    var otherRooms = [];
    var rids = Object.keys(roomsObj);
    for (var j = 0; j < rids.length; j++) {
      var slot = roomsObj[rids[j]];
      if (slot && slot.patch_key !== p.conversationInbox && Number.isFinite(slot.x) && Number.isFinite(slot.y)) {
        otherRooms.push(slot);
      }
    }
    for (var a = 0; a < otherPatches.length; a++) {
      var other = otherPatches[a];
      if (Math.hypot(nx - other.x, ny - other.y) < PLACE_PATCH_CLEARANCE) {
        return { ok: false, message: "Too close to " + (other.alias || "No keeper") + "." };
      }
    }
    for (var b = 0; b < otherRooms.length; b++) {
      if (Math.hypot(nx - otherRooms[b].x, ny - otherRooms[b].y) < PLACE_PATCH_ROOM_CLEARANCE) {
        return { ok: false, message: "Overlaps another patch's rooms." };
      }
    }
    for (var c = 0; c < p.ownOffsets.length; c++) {
      var off = p.ownOffsets[c];
      var rx = nx + off.dx;
      var ry = ny + off.dy;
      for (var d = 0; d < otherRooms.length; d++) {
        if (Math.hypot(rx - otherRooms[d].x, ry - otherRooms[d].y) < PLACE_ROOM_CLEARANCE) {
          return { ok: false, message: "Moving this patch here would overlap another room." };
        }
      }
      for (var e = 0; e < otherPatches.length; e++) {
        if (Math.hypot(rx - otherPatches[e].x, ry - otherPatches[e].y) < PLACE_ANCHOR_CLEARANCE) {
          return { ok: false, message: "Moving this patch here would overlap another patch anchor." };
        }
      }
    }
    return { ok: true, message: "" };
  }

  function placePatchArgsFor(p) {
    return {
      world_id: p.worldId,
      layout_version: p.layoutVersion,
      topology_revision: p.topologyRevision,
      conversation_inbox: p.conversationInbox,
      expected_version: p.expectedVersion,
      x: roundWorldCoord(p.x),
      y: roundWorldCoord(p.y)
    };
  }

  function syncPlacePatchDrift() {
    var p = ui.placePatch;
    if (!p || p.pending) return;
    if (!isWorldMode() || !data.world) {
      p.staleReason = "Map world state changed. Cancel and start again to refresh.";
      return;
    }
    if (
      data.world.world_id !== p.worldId ||
      data.world.layout_version !== p.layoutVersion ||
      data.world.topology_revision !== p.topologyRevision
    ) {
      p.staleReason = "The map changed while placing. Cancel and start again to refresh.";
      return;
    }
    var patches = list(data.world.patches);
    var live = null;
    for (var i = 0; i < patches.length; i++) {
      if (patches[i] && patches[i].key === p.conversationInbox) { live = patches[i]; break; }
    }
    if (!live) {
      p.staleReason = "That keeper changed or is no longer registered. Cancel to refresh.";
      return;
    }
    if (live.version !== p.expectedVersion) {
      // Allow exact unchanged request-ID replay when the live patch matches v+1 at the exact
      // target with all world/topology/identity fences intact, so the server can confirm whether
      // this request committed or reject if another client raced to the same coordinates.
      var exactReplayMatch = Boolean(
        p.requestId &&
        p.requestArgsKey === JSON.stringify(placePatchArgsFor(p)) &&
        live.version === p.expectedVersion + 1 &&
        roundWorldCoord(live.x) === roundWorldCoord(p.x) &&
        roundWorldCoord(live.y) === roundWorldCoord(p.y)
      );
      if (exactReplayMatch) {
        p.staleReason = "";
        return;
      }
      p.staleReason = "That keeper patch moved elsewhere. Cancel and start again to refresh.";
    }
  }

  function startPlacePatch(alias, openerKey) {
    if (!canPlacePatch(alias)) return false;
    var patch = findKeeperWorldPatch(alias);
    if (!patch || !data.world) return false;
    if (ui.focusTransition) cancelFocusTransitionHard();
    ui.focusCamera = null;
    closeManagement();
    dismissFleetPanel(false);
    ui.rename = null;
    ui.movePreview = null;
    if (ui.trafficOpen) closeTrafficPanel(false);
    var ownOffsets = [];
    var roomsObj = data.world.rooms || {};
    Object.keys(roomsObj).forEach(function (rid) {
      var slot = roomsObj[rid];
      if (slot && slot.patch_key === patch.key) {
        var dx = Number.isFinite(slot.dx) ? slot.dx : (slot.x - patch.x);
        var dy = Number.isFinite(slot.dy) ? slot.dy : (slot.y - patch.y);
        ownOffsets.push({ roomId: rid, dx: roundWorldCoord(dx), dy: roundWorldCoord(dy) });
      }
    });
    var returnAlias = ui.keeperAlias === alias ? alias : null;
    ui.roomId = null;
    ui.roomPanel = null;
    ui.selectedGoalKey = null;
    ui.goalListScroll = 0;
    ui.goalCriteriaOpen.clear();
    ui.showRoster = false;
    clearNoticesScopedState();
    ui.keeperAlias = null;
    ui.memberId = null;
    ui.showMap = false;
    ui.sheetExpanded = false;
    ui.framingOverride = false;
    restoreSavedUserCamera();
    ui.placePatch = {
      alias: patch.alias || alias,
      conversationInbox: patch.key,
      worldId: data.world.world_id,
      layoutVersion: data.world.layout_version,
      topologyRevision: data.world.topology_revision,
      expectedVersion: patch.version,
      origX: roundWorldCoord(patch.x),
      origY: roundWorldCoord(patch.y),
      x: roundWorldCoord(patch.x),
      y: roundWorldCoord(patch.y),
      ownOffsets: ownOffsets,
      openerKey: openerKey || ("keeper-place-patch:" + alias),
      returnKeeperAlias: returnAlias,
      pending: false,
      requestId: null,
      requestArgsKey: null,
      staleReason: "",
      note: "",
      pointerId: null,
      pointerSnapshot: null
    };
    render();
    focusKey("place-patch-confirm");
    return true;
  }

  function setPlacePatchWorldPos(wx, wy) {
    var p = ui.placePatch;
    if (!p || p.pending) return;
    var nx = roundWorldCoord(wx);
    var ny = roundWorldCoord(wy);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
    if (nx === p.x && ny === p.y) return;
    p.x = nx;
    p.y = ny;
    p.note = "";
    p.requestId = null;
    p.requestArgsKey = null;
    renderPlacePatchBar();
    try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
  }

  function restorePlacePatchPointerSnapshot(expectedPointerId) {
    var p = ui.placePatch;
    if (!p || p.pending || !p.pointerSnapshot) return false;
    var snap = p.pointerSnapshot;
    if (expectedPointerId !== undefined && expectedPointerId !== null && snap.pointerId !== expectedPointerId) return false;
    p.pointerSnapshot = null;
    p.pointerId = null;
    p.x = snap.x;
    p.y = snap.y;
    p.note = snap.note;
    p.requestId = snap.requestId;
    p.requestArgsKey = snap.requestArgsKey;
    renderPlacePatchBar();
    try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
    return true;
  }

  function nudgePlacePatch(dx, dy) {
    var p = ui.placePatch;
    if (!p || p.pending) return;
    setPlacePatchWorldPos(p.x + dx, p.y + dy);
  }

  function cancelPlacePatch(restoreFocus) {
    var p = ui.placePatch;
    if (!p || p.pending) return false;
    ui.placePatch = null;
    if (p.returnKeeperAlias && data.keepers.has(p.returnKeeperAlias)) {
      openKeeper(p.returnKeeperAlias);
      if (restoreFocus && p.openerKey) focusKey(p.openerKey);
      return true;
    }
    render();
    if (restoreFocus) focusKey(keyed.has("orbit:" + p.alias) ? "orbit:" + p.alias : "camera-fit");
    return true;
  }

  async function confirmPlacePatch() {
    var p = ui.placePatch;
    if (!p || p.pending || p.pointerId !== null) return;
    syncPlacePatchDrift();
    if (p.staleReason) {
      renderPlacePatchBar();
      return;
    }
    var check = evaluatePlacePatchCollision(p);
    if (!check.ok) {
      p.note = check.message;
      renderPlacePatchBar();
      return;
    }
    var args = placePatchArgsFor(p);
    var argsKey = JSON.stringify(args);
    var options = { confirmed: false };
    if (p.requestId && p.requestArgsKey === argsKey) options.requestId = p.requestId;
    else {
      p.requestId = null;
      p.requestArgsKey = null;
    }
    p.pending = true;
    p.note = "";
    renderPlacePatchBar();
    var answer;
    try {
      answer = await Portal.act("map.place_patch", args, options);
    } catch (error) {
      answer = { ok: false, retry: true, message: "Could not reach the portal." };
    }
    if (ui.placePatch !== p) return;
    p.pending = false;
    if (answer && answer.ok) {
      var res = answer.result || args;
      ui.placePatch = null;
      ui.managementNotice = "Placed " + p.alias + " patch at (" + roundWorldCoord(res.x) + ", " + roundWorldCoord(res.y) + ").";
      render();
      focusKey(keyed.has("orbit:" + p.alias) ? "orbit:" + p.alias : "camera-fit");
      return;
    }
    if (answer && answer.retry === true && answer.request_id) {
      p.requestId = answer.request_id;
      p.requestArgsKey = argsKey;
      p.note = "It is not known whether this placement went through. Check the map or press Confirm to retry safely.";
    } else if (answer && (answer.code === "stale_world" || answer.code === "stale_patch")) {
      p.staleReason = str(answer.message) || "The map changed. Cancel and start again to refresh.";
    } else {
      p.note = str(answer && answer.message) || "Could not place this keeper patch.";
    }
    renderPlacePatchBar();
  }

  function ensurePlacePatchBar() {
    if (placePatchBarEl) return placePatchBarEl;
    placePatchBarEl = el("section", "place-patch-bar");
    placePatchBarEl.id = "place-patch-bar";
    placePatchBarEl.setAttribute("role", "region");
    placePatchBarEl.setAttribute("aria-label", "Place keeper patch");
    placePatchBarEl.hidden = true;
    placePatchBarEl.addEventListener("pointerdown", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    placePatchBarEl.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    body.appendChild(placePatchBarEl);
    return placePatchBarEl;
  }

  function renderPlacePatchBar() {
    var p = ui.placePatch;
    if (body && body.classList) body.classList.toggle("is-placing-patch", Boolean(p));
    if (!p) {
      if (placePatchBarEl) {
        placePatchBarEl.hidden = true;
        placePatchBarEl.textContent = "";
      }
      return;
    }
    syncPlacePatchDrift();
    var prevBarKey = activeKey();
    var hadBarFocus = Boolean(prevBarKey && prevBarKey.indexOf("place-patch-") === 0);
    var bar = ensurePlacePatchBar();
    var check = evaluatePlacePatchCollision(p);
    var blocked = Boolean(p.pending || p.staleReason || !check.ok || p.pointerId !== null);
    bar.hidden = false;
    bar.textContent = "";
    bar.classList.toggle("is-stale", Boolean(p.staleReason));
    bar.classList.toggle("is-blocked", !check.ok || Boolean(p.staleReason));

    var info = el("div", "place-patch-info");
    info.appendChild(el("strong", "place-patch-title", "Place " + p.alias));
    info.appendChild(el("span", "place-patch-coords", "(" + Math.round(p.x) + ", " + Math.round(p.y) + ")"));
    var statusText = p.staleReason || p.note || (!check.ok ? check.message : "Tap, drag, or use arrow keys to position, then Confirm.");
    var statusElNode = el("span", "place-patch-status" + (p.staleReason || !check.ok || p.note ? " is-warn" : ""), statusText);
    if (p.staleReason || !check.ok || p.note) statusElNode.setAttribute("role", "alert");
    info.appendChild(statusElNode);
    bar.appendChild(info);

    var controls = el("div", "place-patch-actions");
    var nudges = [
      { key: "left", label: "←", title: "Move left", dx: -40, dy: 0 },
      { key: "up", label: "↑", title: "Move up", dx: 0, dy: -40 },
      { key: "down", label: "↓", title: "Move down", dx: 0, dy: 40 },
      { key: "right", label: "→", title: "Move right", dx: 40, dy: 0 }
    ];
    nudges.forEach(function (n) {
      var btn = el("button", "pill-btn place-patch-nudge", n.label);
      btn.type = "button";
      btn.disabled = Boolean(p.pending || p.staleReason);
      btn.setAttribute("aria-label", n.title);
      keep(btn, "place-patch-nudge:" + n.key);
      btn.addEventListener("click", function () { nudgePlacePatch(n.dx, n.dy); });
      controls.appendChild(btn);
    });
    var cancelBtn = el("button", "pill-btn place-patch-cancel", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = Boolean(p.pending);
    keep(cancelBtn, "place-patch-cancel");
    cancelBtn.addEventListener("click", function () { cancelPlacePatch(true); });
    controls.appendChild(cancelBtn);

    var confirmBtn = el("button", "pill-btn place-patch-confirm", p.pending ? "Placing…" : (p.requestId ? "Retry confirm" : "Confirm"));
    confirmBtn.id = "place-patch-confirm";
    confirmBtn.type = "button";
    confirmBtn.disabled = blocked;
    keep(confirmBtn, "place-patch-confirm");
    confirmBtn.addEventListener("click", function () { confirmPlacePatch(); });
    controls.appendChild(confirmBtn);

    bar.appendChild(controls);
    if (hadBarFocus) {
      var retained = keyed.get(prevBarKey);
      if (retained && !retained.disabled) focusKey(prevBarKey);
      else focusKey("place-patch-cancel");
    }
  }

  function isReturnTargetOnScreen(returnKey) {
    if (!returnKey) return false;
    var node = keyed.get(returnKey);
    if (!node || node.hidden || node.disabled) return false;
    if (!isWorldMode() || !ui.camera.initialized || !data.world) return true;
    var view = viewport();
    var safe = safeWorldArea(ui.fleetArea || fleetArea());
    var wx = NaN, wy = NaN;
    if (returnKey.indexOf("room:") === 0) {
      var rid = returnKey.slice(5);
      var slot = data.world.rooms ? data.world.rooms[rid] : null;
      if (slot && Number.isFinite(slot.x) && Number.isFinite(slot.y)) {
        wx = slot.x;
        wy = slot.y;
      }
    } else if (returnKey.indexOf("orbit:") === 0) {
      var alias = returnKey.slice(6);
      var byPatch = worldPatchMap(data.world);
      var inbox = keeperInbox(alias);
      var patch = (inbox && byPatch.byKey.get(inbox)) || byPatch.byAlias.get(alias) || null;
      if (patch && Number.isFinite(patch.x) && Number.isFinite(patch.y)) {
        wx = patch.x;
        wy = patch.y;
      }
    }
    if (Number.isFinite(wx) && Number.isFinite(wy)) {
      var pt = worldToScreen(wx, wy, ui.camera, view.w, view.h);
      var pad = 12;
      if (pt.x < safe.x + pad || pt.x > safe.x + safe.w - pad || pt.y < safe.y + pad || pt.y > safe.y + safe.h - pad) {
        return false;
      }
    }
    if (typeof node.getBoundingClientRect === "function") {
      var rect = node.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        if (rect.right <= 0 || rect.left >= view.w || rect.bottom <= 0 || rect.top >= view.h) return false;
      }
    }
    return true;
  }

  function focusVisibleFallback() {
    var candidates = [
      cameraControlsEl && !cameraControlsEl.hidden ? cameraFitBtn : null,
      finder,
      trafficBtn
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var elNode = candidates[i];
      if (elNode && !elNode.hidden && !elNode.disabled && typeof elNode.focus === "function") {
        elNode.focus();
        return true;
      }
    }
    return false;
  }

  function commitCloseAll(exitState) {
    ui.placePatch = null;
    if (ui.visit) {
      ui.visit = null;
      ui.dockAnswer = null;
      ui.dockConfirm = null;
    }
    closeManagement();
    ui.rename = null;
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    var returnKey = exitState && exitState.returnKey
      ? exitState.returnKey
      : (ui.roomId ? "room:" + ui.roomId : ui.keeperAlias ? "orbit:" + ui.keeperAlias : null);
    var preserveExplicitCamera = exitState
      ? Boolean(exitState.preserveExplicitCamera)
      : Boolean(ui.framingOverride);
    ui.roomId = null;
    ui.roomPanel = null;
    ui.selectedGoalKey = null;
    ui.goalListScroll = 0;
    ui.goalCriteriaOpen.clear();
    ui.showRoster = false;
    clearNoticesScopedState();
    ui.keeperAlias = null;
    ui.memberId = null;
    ui.showMap = false;
    ui.framingOverride = false;
    ui.sheetExpanded = false;
    ui.focusCamera = null;
    ui.focusOrigin = null;
    ui.focusEnterRoomId = null;
    ui.field = null;
    ui.composeNote = "";
    ui.completions = [];
    ui.completionDismissed = false;
    restoreSavedUserCamera();
    render();
    if (returnKey) {
      if (isWorldMode() && preserveExplicitCamera && !isReturnTargetOnScreen(returnKey)) {
        focusVisibleFallback();
      } else {
        ui.suppressFocusPan = true;
        try {
          if (!focusKey(returnKey) && isWorldMode()) focusVisibleFallback();
        } finally {
          ui.suppressFocusPan = false;
        }
      }
    }
  }

  function closeAll() {
    ui.placePatch = null;
    closeModelPopover(false);
    cancelInFlightModelPreviews();
    closeRolePopover(false);
    var activeRoomId = ui.focusTransition && ui.focusTransition.roomId
      ? ui.focusTransition.roomId
      : ui.roomId;
    var inWorldFocusOrTransition = Boolean(
      isWorldMode() &&
      ui.camera.initialized &&
      activeRoomId &&
      (!ui.showMap || (ui.focusTransition && ui.focusTransition.mode !== "exit-back")) &&
      !(viewport().w < 900 && ui.sheetExpanded)
    );
    var slot = activeRoomId ? worldRoomSlot(activeRoomId) : null;
    if (inWorldFocusOrTransition && slot && shouldAnimateFocusTransition()) {
      if (ui.focusTransition && ui.focusTransition.mode === "exit-back") return;
      var startCore = capturePaintedFocusCore(activeRoomId);
      var preserveExplicit = Boolean(ui.framingOverride);
      var destCam = preserveExplicit ? cloneCam(ui.camera) : cloneCam(ui.savedUserCamera || ui.camera);
      var view = projectionViewport();
      var destPt = projectWorldPoint(slot.x, slot.y, destCam, view.w, view.h);
      var returnKey = "room:" + activeRoomId;
      var exitFromWorld = ui.focusTransition && ui.focusTransition.currentWorldPt
        ? { x: ui.focusTransition.currentWorldPt.x, y: ui.focusTransition.currentWorldPt.y }
        : { x: slot.x, y: slot.y };
      var exitFromSheetFrac = ui.focusTransition && Number.isFinite(ui.focusTransition.sheetHiddenFrac)
        ? ui.focusTransition.sheetHiddenFrac
        : 0;
      if (ui.focusTransition) cancelFocusTransitionHard();
      if (startCore) {
        startFocusTransition({
          mode: "exit-back",
          roomId: activeRoomId,
          fromWorldPt: exitFromWorld,
          worldPt: { x: slot.x, y: slot.y },
          duration: 280,
          from: {
            x: startCore.x,
            y: startCore.y,
            d: startCore.d,
            scale: effectivePoseScale(startCore.cam),
            focusDim: startCore.focusDim
          },
          to: {
            x: destPt.x,
            y: destPt.y,
            d: capDiameterForScale(destCam.scale),
            scale: destCam.scale,
            focusDim: 0
          },
          fromCam: startCore.cam,
          targetCam: destCam,
          animateSheet: true,
          fromSheetHiddenFrac: exitFromSheetFrac,
          toSheetHiddenFrac: 1,
          sheetSettled: settledSheetRect(false),
          exitState: { returnKey: returnKey, preserveExplicitCamera: preserveExplicit },
          preRender: false
        });
        return;
      }
    }
    if (ui.focusTransition) cancelFocusTransitionHard();
    commitCloseAll(null);
  }

  function memberMentionName(agent, room) {
    if (!agent) return "";
    if (typeof Portal.memberMentionName === "function") return Portal.memberMentionName(agent, room);
    var shortName = Portal.memberLabel(agent, room);
    return shortName && shortName.indexOf(" ") < 0 ? shortName : str(agent.id);
  }

  function mentionMember(memberId, room) {
    if (!room) return;
    var agent = list(room.agents).find(function (entry) { return entry.id === memberId; });
    if (!agent || typeof Portal.addLeadingMention !== "function") return;
    if (ui.roomPanel) {
      ui.roomPanel = null;
      ui.selectedGoalKey = null;
      ui.showRoster = false;
      ui.inviteRoom = null;
      ui.inviteOpener = null;
      clearNoticesScopedState();
    }
    var view = composeView();
    var draftKey = view ? composeDraftKey(view) : null;
    var current = draftKey ? str(ui.drafts.get(draftKey) || composeBody.value) : str(composeBody.value);
    var updated = Portal.addLeadingMention(current, memberMentionName(agent, room));
    if (draftKey) ui.drafts.set(draftKey, updated);
    composeBody.value = updated;
    syncRoomKeeperBinding(room, updated, false);
    ui.composeNote = "";
    ui.composeMoved = false;
    ui.completionDismissed = false;
    render();
    if (composeBody && !composeBody.disabled && typeof composeBody.focus === "function") {
      composeBody.focus();
      if (typeof composeBody.setSelectionRange === "function") {
        var len = str(composeBody.value).length;
        try { composeBody.setSelectionRange(len, len); } catch (error) { /* ignore */ }
      }
    }
  }

  function selectMember(memberId) {
    var selecting = ui.memberId !== memberId;
    ui.memberId = selecting ? memberId : null;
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
    var node = key === "compose-body" ? composeBody : (key ? keyed.get(key) : null);
    if (node && !node.hidden && !node.disabled && typeof node.focus === "function") {
      node.focus();
      return true;
    }
    return false;
  }

  // ── Rendering ─────────────────────────────────────────────────────────
  function retainKeys(node) {
    if (!node) return;
    var key = typeof node.getAttribute === "function" ? node.getAttribute("data-key") : null;
    if (key) keyed.set(key, node);
    var kids = node.children || [];
    for (var i = 0; i < kids.length; i++) retainKeys(kids[i]);
  }

  function flushDeferredRender() {
    if (ui.pointerFlushTimer !== null) {
      if (typeof root.clearTimeout === "function") root.clearTimeout(ui.pointerFlushTimer);
      ui.pointerFlushTimer = null;
    }
    if (ui.renderDeferred && !ui.dragging && ui.pointersDown.size === 0) {
      ui.renderDeferred = false;
      render();
    }
  }

  function clearPointerGuard(pointerId) {
    if (pointerId !== undefined) ui.pointersDown.delete(pointerId);
    else ui.pointersDown.clear();
    if (ui.pointersDown.size === 0) {
      if (ui.pointerSafetyTimer !== null) {
        if (typeof root.clearTimeout === "function") root.clearTimeout(ui.pointerSafetyTimer);
        ui.pointerSafetyTimer = null;
      }
      if (ui.renderDeferred && !ui.dragging && ui.pointerFlushTimer === null) {
        // Flush on the next macrotask so mouseup + click land on the live DOM node first.
        if (typeof root.setTimeout === "function") ui.pointerFlushTimer = root.setTimeout(flushDeferredRender, 0);
        else flushDeferredRender();
      }
    }
  }

  var renderQueued = false;
  // A page that is not being painted, such as a background tab or some headless
  // browsers, is given no animation frames. It is still drawn, after this wait.
  var FRAME_WAIT_MS = 150;
  function scheduleRender() {
    if (ui.dragging || ui.pointersDown.size > 0) {
      ui.renderDeferred = true;
      return;
    }
    if (ui.focusTransition) {
      var tr = ui.focusTransition;
      var viewNow = projectionViewport();
      var slotNow = worldRoomSlot(tr.roomId);
      var dockNow = measureDockH();
      var structuralChange = !slotNow ||
        viewNow.w !== tr.viewW ||
        viewNow.h !== tr.viewH ||
        Math.abs(dockNow - (tr.dockH || 0)) > 1 ||
        Math.abs(slotNow.x - tr.worldPt.x) > 0.5 ||
        Math.abs(slotNow.y - tr.worldPt.y) > 0.5;
      if (!structuralChange) {
        ui.renderAfterTransition = true;
        return;
      }
    }
    if (typeof root.requestAnimationFrame !== "function") { render(); return; }
    if (renderQueued) return;
    renderQueued = true;
    var timer = null;
    var frame = null;
    var drawn = false;
    // Whichever of the frame and the timer comes first draws; the other is cancelled and does nothing.
    var draw = function () {
      if (drawn) return;
      drawn = true;
      renderQueued = false;
      if (timer !== null && typeof root.clearTimeout === "function") root.clearTimeout(timer);
      if (frame !== null && typeof root.cancelAnimationFrame === "function") root.cancelAnimationFrame(frame);
      if (ui.dragging || ui.pointersDown.size > 0) {
        ui.renderDeferred = true;
        return;
      }
      render();
    };
    frame = root.requestAnimationFrame(draw);
    if (drawn) frame = null;
    if (!drawn && typeof root.setTimeout === "function") timer = root.setTimeout(draw, FRAME_WAIT_MS);
  }

  function viewport() {
    return { w: Number(root.innerWidth) || 1280, h: Number(root.innerHeight) || 800 };
  }

  function sheetOpen() { return Boolean(ui.roomId || ui.keeperAlias); }

  // ── Side sheet width ──────────────────────────────────────────────────
  // The sheet is dragged wider or narrower by its left edge. The width is kept for this tab and
  // always leaves room for the map beside it.
  var SHEET_WIDTH = 444;
  var SHEET_MIN = 360;
  var SHEET_MAX = 960;
  var SHEET_STEP = 24;
  var SHEET_WIDTH_PREF = "orrery.sheet-width";
  var sheetWide = null;

  function sheetLimits() {
    var most = Math.max(SHEET_MIN, Math.min(SHEET_MAX, viewport().w - 460));
    return { min: SHEET_MIN, max: most };
  }

  function clampSheetWidth(value) {
    var limits = sheetLimits();
    var width = Number(value);
    if (!isFinite(width)) width = SHEET_WIDTH;
    return Math.round(Math.max(limits.min, Math.min(limits.max, width)));
  }

  function savedSheetWidth() {
    var saved = Portal.preference(SHEET_WIDTH_PREF);
    return /^\d{3,4}$/.test(saved) ? Number(saved) : SHEET_WIDTH;
  }

  /** The sheet's width now: what the operator chose, held within what this window allows. */
  function sheetWidth() {
    if (ui.reading && ui.reading === composeView()) return sheetLimits().max;
    if (sheetWide === null) sheetWide = savedSheetWidth();
    return clampSheetWidth(sheetWide);
  }

  function setSheetWidth(value, save) {
    ui.reading = null;
    sheetWide = clampSheetWidth(value);
    if (save) Portal.setPreference(SHEET_WIDTH_PREF, String(sheetWide));
    applySheetWidth();
    scheduleRender();
  }

  function setBodyVarIfChanged(name, value) {
    if (ui.bodyVars[name] === value) return;
    ui.bodyVars[name] = value;
    body.style.setProperty(name, value);
  }

  function applySheetWidth() {
    var width = sheetWidth();
    var limits = sheetLimits();
    setBodyVarIfChanged("--sheet-w", width + "px");
    if (!sheetGrip) return;
    var minStr = String(limits.min);
    var maxStr = String(limits.max);
    var valStr = String(width);
    if (sheetGrip._orreryWidthKey === minStr + "|" + maxStr + "|" + valStr) return;
    sheetGrip._orreryWidthKey = minStr + "|" + maxStr + "|" + valStr;
    sheetGrip.setAttribute("aria-valuemin", minStr);
    sheetGrip.setAttribute("aria-valuemax", maxStr);
    sheetGrip.setAttribute("aria-valuenow", valStr);
    sheetGrip.setAttribute("aria-valuetext", width + " pixels wide");
  }

  var sheetGrip = null;
  function installSheetGrip() {
    sheetGrip = el("div", "sheet-grip");
    sheetGrip.setAttribute("role", "separator");
    sheetGrip.setAttribute("aria-orientation", "vertical");
    sheetGrip.setAttribute("aria-label", "Panel width");
    sheetGrip.setAttribute("tabindex", "0");
    sheetGrip.title = "Drag to resize. Arrow keys also work; double-click resets.";
    var drag = null;
    sheetGrip.addEventListener("pointerdown", function (event) {
      if (!event || (typeof event.button === "number" && event.button !== 0)) return;
      drag = { x: Number(event.clientX) || 0, width: sheetWidth() };
      sheetGrip.classList.add("is-dragging");
      if (typeof sheetGrip.setPointerCapture === "function" && event.pointerId !== undefined) {
        try { sheetGrip.setPointerCapture(event.pointerId); } catch (error) { /* the drag still follows the grip */ }
      }
      if (typeof event.preventDefault === "function") event.preventDefault();
    });
    sheetGrip.addEventListener("pointermove", function (event) {
      if (drag) setSheetWidth(drag.width + drag.x - (Number(event && event.clientX) || 0), false);
    });
    var drop = function () {
      if (!drag) return;
      drag = null;
      sheetGrip.classList.remove("is-dragging");
      setSheetWidth(sheetWidth(), true);
    };
    sheetGrip.addEventListener("pointerup", drop);
    sheetGrip.addEventListener("pointercancel", drop);
    sheetGrip.addEventListener("dblclick", function () { setSheetWidth(SHEET_WIDTH, true); });
    sheetGrip.addEventListener("keydown", function (event) {
      var key = event && event.key;
      var limits = sheetLimits();
      // The sheet sits on the right, so Left widens it and Right narrows it, as the edge itself moves.
      var next = key === "ArrowLeft" ? sheetWidth() + SHEET_STEP : key === "ArrowRight" ? sheetWidth() - SHEET_STEP :
        key === "Home" ? limits.max : key === "End" ? limits.min : null;
      if (next === null) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      setSheetWidth(next, true);
    });
    sheetEl.appendChild(sheetGrip);
    applySheetWidth();
  }

  var cachedTopBarEl = null;
  function getTopBarEl() {
    if (cachedTopBarEl && cachedTopBarEl.isConnected !== false) return cachedTopBarEl;
    cachedTopBarEl = typeof doc.querySelector === "function" ? doc.querySelector(".top-bar") : null;
    return cachedTopBarEl;
  }

  function readDockRectRaw() {
    if (dockEl && !dockEl.hidden && typeof dockEl.getBoundingClientRect === "function") {
      return dockEl.getBoundingClientRect();
    }
    return null;
  }

  function readTopBarRectRaw() {
    var topBarEl = getTopBarEl();
    if (topBarEl && typeof topBarEl.getBoundingClientRect === "function") {
      return topBarEl.getBoundingClientRect();
    }
    return null;
  }

  function captureRenderMetrics() {
    var topBarRect = readTopBarRectRaw();
    var dockRect = readDockRectRaw();
    var sheetRect = !ui.focusTransition && sheetEl && !sheetEl.hidden && !sheetEl.style.transform &&
      typeof sheetEl.getBoundingClientRect === "function"
      ? sheetEl.getBoundingClientRect()
      : null;
    var capturedThread = ui.roomThread;
    var threadPos = capturedThread && capturedThread.node ? threadPosition(capturedThread) : null;
    var sheetScrollTop = sheetBody ? (sheetBody.scrollTop || 0) : 0;
    var flyScrollTop = capturedThread && ui.roomFlyListEl ? (ui.roomFlyListEl.scrollTop || 0) : 0;
    return {
      topBarRect: topBarRect,
      topBarBottom: topBarRect && topBarRect.bottom > 0 ? Math.ceil(topBarRect.bottom) : 56,
      dockRect: dockRect,
      dockH: dockRect && dockRect.height > 0 ? dockRect.height + 26 + 14 : 0,
      dockDirty: false,
      sheetRect: sheetRect,
      capturedThread: capturedThread,
      threadPos: threadPos,
      sheetScrollTop: sheetScrollTop,
      flyScrollTop: flyScrollTop
    };
  }

  function measureDockH() {
    if (ui.renderMetrics && !ui.renderMetrics.dockDirty) return ui.renderMetrics.dockH;
    var rect = readDockRectRaw();
    var h = rect && rect.height > 0 ? rect.height + 26 + 14 : 0;
    if (ui.renderMetrics) {
      ui.renderMetrics.dockRect = rect;
      ui.renderMetrics.dockH = h;
      ui.renderMetrics.dockDirty = false;
    }
    return h;
  }

  /** Full-viewport stage area so opening or closing a sheet never re-flows the fleet rings. */
  function fleetArea() {
    var view = viewport();
    var top = 70;
    var needsCount = list(data.needs).length;
    var dockH;
    if (sheetOpen() && ui.fleetDockH !== null &&
        ui.fleetDockViewportW === view.w && ui.fleetDockNeedsCount === needsCount) {
      dockH = ui.fleetDockH;
    } else {
      dockH = measureDockH();
      if (!sheetOpen()) {
        ui.fleetDockH = dockH;
        ui.fleetDockViewportW = view.w;
        ui.fleetDockNeedsCount = needsCount;
      }
    }
    return { x: 0, y: top, w: Math.max(0, view.w), h: Math.max(0, view.h - top - dockH) };
  }

  function measureTopBarBottom() {
    if (ui.renderMetrics) return ui.renderMetrics.topBarBottom;
    var rect = readTopBarRectRaw();
    if (rect && rect.bottom > 0) return Math.ceil(rect.bottom);
    return 56;
  }

  function computeNarrowFocusBandH(viewH, topBarH) {
    var avail = Math.max(220, viewH - topBarH);
    return Math.max(188, Math.min(340, Math.round(avail * 0.42)));
  }

  function freeArea() {
    var view = viewport();
    var topBarH = measureTopBarBottom();
    if (view.w < 900 && isWorldMode() && ui.roomId && !ui.showMap && !ui.sheetExpanded) {
      return { x: 0, y: 0, w: view.w, h: computeNarrowFocusBandH(view.h, topBarH) };
    }
    var otherAlerts = ui.alerts.size - (ui.alerts.has(ui.roomId) ? 1 : 0);
    var top = ui.roomId && !ui.visit && otherAlerts > 0 ? Math.max(108, topBarH + 44) : Math.max(70, topBarH + 14);
    var sheetW = 0;
    if (sheetOpen() && view.w >= 900) {
      var sRect = ui.renderMetrics
        ? ui.renderMetrics.sheetRect
        : (!ui.focusTransition && sheetEl && !sheetEl.hidden && !sheetEl.style.transform && typeof sheetEl.getBoundingClientRect === "function"
          ? sheetEl.getBoundingClientRect()
          : null);
      sheetW = sRect && sRect.width > 0 && sRect.left > 0
        ? Math.max(0, view.w - sRect.left + 12)
        : Math.max(0, view.w - settledSheetRect(false).left + 12);
    }
    var dockH = measureDockH();
    return { x: 0, y: top, w: Math.max(0, view.w - sheetW), h: Math.max(0, view.h - top - dockH) };
  }

  var fleetOverlaysEl = el("div", "fleet-overlays");
  fleetOverlaysEl.hidden = true;
  body.appendChild(fleetOverlaysEl);

  var managementBox = el("section", "object-menu");
  managementBox.hidden = true;
  managementBox.setAttribute("aria-label", "Object actions");
  body.appendChild(managementBox);
  var movePreviewBox = el("section", "move-preview-dialog");
  movePreviewBox.hidden = true;
  movePreviewBox.setAttribute("role", "dialog");
  movePreviewBox.setAttribute("aria-label", "Move room");
  body.appendChild(movePreviewBox);
  var modelPopoverEl = el("section", "model-popover");
  modelPopoverEl.id = "model-popover";
  modelPopoverEl.hidden = true;
  modelPopoverEl.setAttribute("role", "dialog");
  modelPopoverEl.setAttribute("aria-label", "Model choices");
  body.appendChild(modelPopoverEl);
  var rolePopoverEl = el("section", "role-popover");
  rolePopoverEl.id = "role-popover";
  rolePopoverEl.hidden = true;
  rolePopoverEl.setAttribute("role", "dialog");
  rolePopoverEl.setAttribute("aria-label", "Room roles");
  body.appendChild(rolePopoverEl);
  var settingsShadeEl = el("div", "settings-shade");
  settingsShadeEl.id = "settings-shade";
  settingsShadeEl.hidden = true;
  var settingsGridEl = el("section", "settings-grid");
  settingsGridEl.id = "settings-grid";
  settingsGridEl.setAttribute("role", "dialog");
  settingsGridEl.setAttribute("aria-modal", "true");
  settingsGridEl.setAttribute("aria-label", "Settings");
  settingsShadeEl.appendChild(settingsGridEl);
  body.appendChild(settingsShadeEl);
  var settingsPopoverEl = el("section", "settings-popover");
  settingsPopoverEl.id = "settings-popover";
  settingsPopoverEl.hidden = true;
  settingsPopoverEl.setAttribute("role", "dialog");
  settingsPopoverEl.setAttribute("aria-label", "Settings picker");
  body.appendChild(settingsPopoverEl);
  var portalToastEl = el("div", "portal-toast");
  portalToastEl.id = "portal-toast";
  portalToastEl.setAttribute("role", "status");
  portalToastEl.setAttribute("aria-live", "polite");
  portalToastEl.hidden = true;
  body.appendChild(portalToastEl);
  var settingsGearBtn = typeof doc.getElementById === "function" ? doc.getElementById("settings-gear") : null;
  if (settingsGearBtn) {
    keep(settingsGearBtn, "settings-gear");
    settingsGearBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      openSettingsGrid();
    });
  }
  settingsShadeEl.addEventListener("click", function (event) {
    if (event && event.target === settingsShadeEl) requestCloseSettingsGrid();
  });
  var managementNotice = el("p", "management-notice");
  managementNotice.setAttribute("role", "status");
  managementNotice.hidden = true;
  body.appendChild(managementNotice);

  function readCompleteMoveState(room) {
    if (!room || !room.keeper_move || typeof room.keeper_move !== "object") return null;
    var km = room.keeper_move;
    var roomAlias = typeof room.keeper === "string" && room.keeper ? room.keeper : null;
    var kmAlias = km.keeper_alias === null ? null : (typeof km.keeper_alias === "string" && km.keeper_alias ? km.keeper_alias : undefined);
    var kmInbox = km.keeper_inbox === null ? null : (typeof km.keeper_inbox === "string" && km.keeper_inbox ? km.keeper_inbox : undefined);
    if (kmAlias === undefined || kmInbox === undefined) return null;
    if (kmAlias !== roomAlias) return null;
    if (roomAlias !== null && kmInbox === null) return null;
    if (roomAlias === null && kmInbox !== null) return null;
    var currentKeeper = roomAlias ? data.keepers.get(roomAlias) || null : null;
    if (currentKeeper && typeof currentKeeper.inbox === "string" && currentKeeper.inbox && currentKeeper.inbox !== kmInbox) return null;
    if (km.revision !== null && (typeof km.revision !== "number" || !Number.isInteger(km.revision) || km.revision < 0)) return null;
    if (typeof km.pending_deliveries !== "number" || !Number.isInteger(km.pending_deliveries) || km.pending_deliveries < 0) return null;
    if (typeof km.dispatching_deliveries !== "number" || !Number.isInteger(km.dispatching_deliveries) || km.dispatching_deliveries < 0) return null;
    if (typeof km.pending_digest !== "string" || !km.pending_digest) return null;
    return {
      keeperAlias: kmAlias,
      keeperInbox: kmInbox,
      revision: km.revision,
      pendingDeliveries: km.pending_deliveries,
      dispatchingDeliveries: km.dispatching_deliveries,
      pendingDigest: km.pending_digest
    };
  }

  var INCOMPLETE_MOVE_MESSAGE = "Move preview data is incomplete. Refresh or upgrade the portal before confirming this move.";

  function buildMovePreviewState(roomId, targetAlias, opener, composeDraft, opts) {
    var room = roomById(roomId);
    if (!room) return null;
    var action = opts && opts.action === "keeper.unassign" ? "keeper.unassign" : "keeper.assign";
    var expectedAlias = opts && typeof opts.expectedAlias === "string" && opts.expectedAlias ? opts.expectedAlias : null;
    var target = action === "keeper.unassign" ? null : (typeof targetAlias === "string" && targetAlias ? targetAlias : null);
    var currentAlias = typeof room.keeper === "string" && room.keeper ? room.keeper : null;
    var targetKeeper = target ? data.keepers.get(target) || null : null;
    var targetInbox = targetKeeper && typeof targetKeeper.inbox === "string" && targetKeeper.inbox ? targetKeeper.inbox : null;
    var km = readCompleteMoveState(room);

    // If unassigning from a specific keeper menu item and the room's keeper already changed, disclose staleness without dispatching.
    if (expectedAlias && currentAlias !== expectedAlias) {
      return {
        action: action,
        expectedAlias: expectedAlias,
        roomId: room.id,
        roomName: str(room.name) || room.id,
        currentAlias: currentAlias,
        currentInbox: km ? km.keeperInbox : null,
        revision: km ? km.revision : null,
        pendingDigest: km ? km.pendingDigest : null,
        pendingCount: km ? km.pendingDeliveries : null,
        dispatchingCount: km ? km.dispatchingDeliveries : null,
        targetAlias: null,
        targetInbox: null,
        targetReachable: true,
        moveFence: null,
        args: null,
        opener: opener || null,
        composeDraft: composeDraft || null,
        incomplete: false,
        incompleteMessage: "",
        stale: true,
        staleMessage: "This room is no longer assigned to " + expectedAlias + ". Review current state before changing its keeper."
      };
    }

    // Suppress no-op moves onto the room's current keeper (or unassigned -> unassigned) when the identity matches.
    if (target === currentAlias && (target === null || !km || !targetInbox || targetInbox === km.keeperInbox)) return null;
    if (target && !targetKeeper) return null;

    if (!km || (target !== null && !targetInbox)) {
      return {
        action: action,
        expectedAlias: expectedAlias,
        roomId: room.id,
        roomName: str(room.name) || room.id,
        currentAlias: currentAlias,
        currentInbox: null,
        revision: null,
        pendingDigest: null,
        pendingCount: null,
        dispatchingCount: null,
        targetAlias: target,
        targetInbox: targetInbox,
        targetReachable: targetKeeper ? targetKeeper.reachable !== false : true,
        moveFence: null,
        args: null,
        opener: opener || null,
        composeDraft: composeDraft || null,
        incomplete: true,
        incompleteMessage: INCOMPLETE_MOVE_MESSAGE,
        stale: false,
        staleMessage: ""
      };
    }

    var moveFence = {
      v: 1,
      current_inbox: km.keeperInbox,
      revision: km.revision,
      pending_digest: km.pendingDigest
    };
    var args = action === "keeper.unassign"
      ? { room_id: room.id, alias: currentAlias, move_fence: moveFence }
      : (target !== null
        ? { room_id: room.id, alias: target, inbox: targetInbox, move_fence: moveFence }
        : { room_id: room.id, alias: null, move_fence: moveFence });
    return {
      action: action,
      expectedAlias: expectedAlias,
      roomId: room.id,
      roomName: str(room.name) || room.id,
      currentAlias: currentAlias,
      currentInbox: km.keeperInbox,
      revision: km.revision,
      pendingDigest: km.pendingDigest,
      pendingCount: km.pendingDeliveries,
      dispatchingCount: km.dispatchingDeliveries,
      targetAlias: target,
      targetInbox: targetInbox,
      targetReachable: targetKeeper ? targetKeeper.reachable !== false : true,
      moveFence: moveFence,
      args: args,
      opener: opener || null,
      composeDraft: composeDraft || null,
      incomplete: false,
      incompleteMessage: "",
      stale: false,
      staleMessage: ""
    };
  }

  function movePreviewDrift(preview) {
    if (!preview || preview.incomplete) return null;
    var room = roomById(preview.roomId);
    if (!room) return "This room is no longer available.";
    var km = readCompleteMoveState(room);
    if (!km) return INCOMPLETE_MOVE_MESSAGE;
    var targetKeeper = preview.targetAlias ? data.keepers.get(preview.targetAlias) || null : null;
    var targetInbox = targetKeeper && typeof targetKeeper.inbox === "string" && targetKeeper.inbox ? targetKeeper.inbox : null;
    if (km.keeperAlias !== preview.currentAlias || km.keeperInbox !== preview.currentInbox || km.revision !== preview.revision) {
      return "The room's keeper changed since this preview opened. Review and confirm again.";
    }
    if (km.pendingDigest !== preview.pendingDigest) {
      return "Pending keeper deliveries changed since this preview opened. Review and confirm again.";
    }
    if (preview.targetAlias && !targetKeeper) {
      return "Keeper " + preview.targetAlias + " is no longer registered.";
    }
    if (preview.targetAlias && !targetInbox) {
      return INCOMPLETE_MOVE_MESSAGE;
    }
    if (preview.targetAlias && targetInbox !== preview.targetInbox) {
      return "Keeper " + preview.targetAlias + " now belongs to a different session. Review and confirm again.";
    }
    return null;
  }

  function openMovePreview(roomId, targetAlias, opener, composeDraft, opts) {
    var action = opts && opts.action === "keeper.unassign" ? "keeper.unassign" : "keeper.assign";
    if (!actionAvailable(action)) return false;
    var next = buildMovePreviewState(roomId, targetAlias, opener, composeDraft, opts);
    if (!next) return false;
    closeManagement();
    ui.keeperChoice = null;
    ui.movePreview = next;
    render();
    focusKey(next.incomplete || next.stale ? "move-preview:cancel" : "move-preview:confirm");
    return true;
  }

  function closeMovePreview(restoreFocus) {
    if (!ui.movePreview) return;
    var opener = ui.movePreview.opener;
    ui.movePreview = null;
    ui.keeperChoice = null;
    render();
    if (restoreFocus && opener) focusKey(opener);
  }

  function renderMovePreview() {
    movePreviewBox.textContent = "";
    var p = ui.movePreview;
    if (!p) { movePreviewBox.hidden = true; return; }
    var room = roomById(p.roomId);
    if (!room) {
      ui.movePreview = null;
      movePreviewBox.hidden = true;
      return;
    }
    var action = p.action || "keeper.assign";
    var intent = p.args ? intentOf(action, p.args) : null;
    var pending = Boolean(intent && intent.pending);
    if (!pending && !p.stale && !p.incomplete) {
      var drift = movePreviewDrift(p);
      if (drift) {
        p.stale = true;
        p.staleMessage = drift;
      }
    }
    var retryIntent = !p.stale && !p.incomplete && p.args ? retryFor(action, p.args) : null;
    var canRetry = Boolean(retryIntent);
    movePreviewBox.hidden = false;
    movePreviewBox.setAttribute("aria-label", "Move " + p.roomName);

    var head = el("div", "move-preview-head");
    head.appendChild(el("h3", "move-preview-title", "Move " + p.roomName));
    head.appendChild(el("p", "move-preview-route",
      "From " + (p.currentAlias || "No keeper") + " → " + (p.targetAlias || "No keeper")));
    movePreviewBox.appendChild(head);

    if (p.incomplete) {
      var incompleteEl = el("p", "reason move-preview-error", p.incompleteMessage || INCOMPLETE_MOVE_MESSAGE);
      incompleteEl.setAttribute("role", "alert");
      movePreviewBox.appendChild(incompleteEl);
    } else {
      if (typeof p.pendingCount === "number") {
        var pendingText = p.pendingCount > 0
          ? p.pendingCount + " pending keeper " + (p.pendingCount === 1 ? "delivery" : "deliveries") + " will fail."
          : "No pending keeper deliveries will fail.";
        movePreviewBox.appendChild(el("p", "move-preview-impact" + (p.pendingCount > 0 ? " is-warn" : ""), pendingText));
      }
      if (typeof p.dispatchingCount === "number" && p.dispatchingCount > 0) {
        movePreviewBox.appendChild(el("p", "move-preview-detail",
          p.dispatchingCount + " in-flight " + (p.dispatchingCount === 1 ? "delivery continues" : "deliveries continue") +
          " on " + (p.currentAlias || "the previous keeper") + "."));
      }
      if (p.targetAlias && !p.targetReachable) {
        movePreviewBox.appendChild(el("p", "move-preview-detail is-warn", p.targetAlias + " is currently unreachable."));
      }
      if (p.stale) {
        var staleEl = el("p", "reason move-preview-error", p.staleMessage || "Room state changed — review the updated preview.");
        staleEl.setAttribute("role", "alert");
        movePreviewBox.appendChild(staleEl);
      } else if (p.args) {
        var note = pending ? "Moving…" : noteFor(action, p.args);
        if (note) movePreviewBox.appendChild(el("p", "reason move-preview-note", note));
      }
    }

    var actions = el("div", "move-preview-actions");
    var liveKm = readCompleteMoveState(room);
    var liveCurrent = typeof room.keeper === "string" && room.keeper ? room.keeper : null;
    var liveTarget = p.targetAlias ? data.keepers.get(p.targetAlias) || null : null;
    var liveTargetInbox = liveTarget && typeof liveTarget.inbox === "string" && liveTarget.inbox ? liveTarget.inbox : null;
    var expectedMatches = !p.expectedAlias || liveCurrent === p.expectedAlias;
    var canRefresh = Boolean(
      p.stale &&
      !p.incomplete &&
      liveKm &&
      expectedMatches &&
      (p.targetAlias === null || (liveTarget && liveTargetInbox)) &&
      (liveCurrent !== p.targetAlias || (p.targetAlias !== null && liveTargetInbox !== liveKm.keeperInbox))
    );

    if (p.incomplete) {
      // Incomplete preview data: never dispatch; only offer Close.
    } else if (p.stale) {
      if (canRefresh) {
        var refreshBtn = el("button", "pill-btn is-primary", "Review updated move");
        refreshBtn.type = "button";
        keep(refreshBtn, "move-preview:refresh");
        refreshBtn.addEventListener("click", function () {
          var fresh = buildMovePreviewState(p.roomId, p.targetAlias, p.opener, p.composeDraft, {
            action: action,
            expectedAlias: p.expectedAlias
          });
          if (!fresh) { closeMovePreview(true); return; }
          ui.movePreview = fresh;
          render();
          focusKey(fresh.incomplete || fresh.stale ? "move-preview:cancel" : "move-preview:confirm");
        });
        actions.appendChild(refreshBtn);
      }
    } else if (p.args) {
      var confirmBtn = el("button", "pill-btn is-primary", canRetry ? "Try again" : "Confirm move");
      confirmBtn.type = "button";
      confirmBtn.disabled = pending;
      keep(confirmBtn, canRetry ? "move-preview:retry" : "move-preview:confirm");
      if (pending) {
        confirmBtn.textContent = "Moving…";
        confirmBtn.setAttribute("aria-busy", "true");
      }
      confirmBtn.addEventListener("click", function () {
        if (ui.movePreview !== p || pending || !p.args) return;
        var driftNow = movePreviewDrift(p);
        if (driftNow) {
          p.stale = true;
          p.staleMessage = driftNow;
          render();
          return;
        }
        requestAction(action, p.args, function () {
          if (p.composeDraft) {
            clearCurrentComposeDraft(p.composeDraft.draftKey, p.composeDraft.rawText);
            showComposeSend();
          }
          ui.managementNotice = "Moved " + p.roomName + " to " + (p.targetAlias || "No keeper") + ".";
          if (ui.movePreview === p) closeMovePreview(true);
        }, {
          onFailure: function (_answer, why) {
            if (ui.movePreview === p) {
              p.stale = true;
              p.staleMessage = why || "Move failed — review the updated state before trying again.";
            }
          }
        });
      });
      actions.appendChild(confirmBtn);
    }

    var cancelBtn = el("button", "pill-btn", p.incomplete || (p.stale && !canRefresh) ? "Close" : "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = pending;
    keep(cancelBtn, "move-preview:cancel");
    cancelBtn.addEventListener("click", function () {
      closeMovePreview(true);
    });
    actions.appendChild(cancelBtn);
    movePreviewBox.appendChild(actions);
  }

  function renderManagementNotice() {
    managementNotice.textContent = ui.managementNotice;
    managementNotice.hidden = !ui.managementNotice || Boolean(ui.manage);
  }

  function roomStopItems(room, view) {
    var status = room.shutdown;
    if (!room.shutdown_allowed) return [];
    if (status) {
      if (status.phase !== "closing" || !catalogueEntry("room.down.cancel")?.confirm) return [];
      return [{ action: "room.down.cancel", args: { room_id: room.id, attempt: status.attempt },
        enabled: true, label: "Cancel stop", effect: "Keep room open", note: "Cancel before workers begin stopping." }];
    }
    if (!actionAvailable("room.down.preview") || !catalogueEntry("room.down")?.confirm) return [];
    var preview = view && view.stopPreview;
    if (preview && (str(view.confirm).startsWith("room.down|") || str(view.retry?.key).startsWith("room.down|"))) {
      return [{ action: "room.down", args: { room_id: room.id, confirmation: preview.confirmation },
        enabled: true, label: "Stop room", effect: "Stop " + room.name, note: view.note }];
    }
    return [{ action: "room.down.preview", args: { room_id: room.id }, enabled: !view?.checkingStop,
      label: view?.checkingStop ? "Checking…" : "Stop room" }];
  }

  function previewRoomStop(room, key, view) {
    if (view.checkingStop) return;
    var menu = ui.manage;
    view.checkingStop = true;
    view.note = "";
    renderManagement();
    Promise.resolve(Portal.act("room.down.preview", { room_id: room.id })).catch(function () {
      return null;
    }).then(function (reply) {
      view.checkingStop = false;
      if (ui.manage !== menu || ui.managementViews.get(key) !== view || view.confirm || view.pending || view.retry) return;
      var current = roomById(room.id);
      var p = reply && reply.ok && reply.result;
      if (!current?.shutdown_allowed || current.shutdown || p?.room_id !== room.id ||
          !p.confirmation || !Array.isArray(p.members) || !Array.isArray(p.unmatched)) {
        view.note = reply?.message || "Stop unavailable. Check the room and try again.";
        renderManagement();
        return;
      }
      var lines = ["Wait up to " + Math.ceil(p.timeout_ms / 60000) + " min for check-ins. Stop verified workers and sessions. Keep files and history."];
      if (p.owner) lines.push("Stick · " + p.owner);
      if (p.reserved) lines.push("Reservation released · " + p.reserved);
      if (!p.members.length) lines.push("No members to stop.");
      p.members.forEach(function (m) {
        lines.push(m.agent + " · " + (m.worker || (m.method === "none" ? "manual check" : m.method)));
      });
      if (p.unmatched.length) lines.push("Left running if active · " + p.unmatched.join(", "));
      view.stopPreview = p;
      view.note = lines.join("\n");
      view.confirm = "room.down|" + JSON.stringify({ room_id: room.id, confirmation: p.confirmation });
      renderManagement();
      // Keep an extra Enter from accepting the destructive choice.
      focusKey("manage:" + key + ":cancel");
    });
  }

  function renderRoomStop(room) {
    var status = room.shutdown;
    if (!status) return;
    var block = el("div", "room-stop-progress");
    block.setAttribute("role", "status");
    var collecting = status.phase === "closing";
    var done = status.phase === "down";
    block.appendChild(el("strong", "", collecting ? "Collecting check-ins" : done ? "Room down" : "Stopping"));
    list(status.members).forEach(function (member) {
      var outcome = collecting ? member.park : member.stop;
      block.appendChild(el("div", "", member.agent + " · " + str(outcome).replace(/_/g, " ")));
    });
    if (!done) block.appendChild(el("div", "reach", "If interrupted, inspect with tt down --print in the room folder, then run tt down to continue."));
    managementBox.appendChild(block);
  }


  function managementItems(target) {
    if (target.kind === "keeper") {
      var keeper = data.keepers.get(target.id);
      if (!keeper) return [];
      if (typeof target.inbox === "string" && str(keeper.inbox) !== target.inbox) return [];
      return list(keeper.menu);
    }
    var room = roomById(target.room);
    if (!room) return [];
    if (target.kind === "room") {
      var stops = roomStopItems(room, ui.managementViews.get(managementKey(target)));
      if (stops[0]?.action === "room.down") return stops;
      return stops.concat(list(room.management_menu));
    }
    var objects = target.kind === "member" ? room.agents : room.management_workers;
    return list(list(objects).find(function (entry) { return entry.id === target.id; })?.menu);
  }

  function managementRemedy(target) {
    if (!target) return "";
    if (target.kind === "member") {
      var room = roomById(target.room);
      var agent = room ? list(room.agents).find(function (entry) { return entry.id === target.id; }) : null;
      var worker = agent ? workerFor(agent) : null;
      return agent && worker && (agent.hold || worker.hold) && str(worker.remedy) ? str(worker.remedy) : "";
    }
    if (target.kind === "worker") {
      var w = data.workers.get(target.id) || null;
      return w && w.hold && str(w.remedy) ? str(w.remedy) : "";
    }
    return "";
  }

  function hasManagement(target) {
    if (managementItems(target).length > 0 || Boolean(managementRemedy(target))) return true;
    var room = target && target.room ? roomById(target.room) : null;
    if (!room) return false;
    if (target.kind === "member") return list(room.agents).some(function (entry) { return entry.id === target.id; });
    if (target.kind === "worker") return list(room.management_workers).some(function (entry) { return entry.id === target.id; });
    return target.kind === "room" && Boolean(target.sheet);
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
    var stopReview = items[0]?.action === "room.down";
    var remedyCmd = managementRemedy(target);
    var targetRoom = target.room ? roomById(target.room) : null;
    var room = target.kind === "room" && (items.length || target.sheet) ? targetRoom : null;
    var memberCtx = target.kind === "member" && targetRoom
      ? list(targetRoom.agents).find(function (entry) { return entry.id === target.id; }) || null
      : null;
    var workerCtx = target.kind === "worker" && targetRoom
      ? list(targetRoom.management_workers).find(function (entry) { return entry.id === target.id; }) || null
      : null;
    var opener = keyed.get(ui.manage.opener);
    var staleKeeper = target.kind === "keeper" && typeof ui.manage.keeperInbox === "string" &&
      (!data.keepers.has(target.id) || str(data.keepers.get(target.id)?.inbox) !== ui.manage.keeperInbox);
    if (staleKeeper || (!items.length && !room && !remedyCmd && !memberCtx && !workerCtx) || (ui.manage.opener && !opener)) {
      closeManagement();
      managementBox.hidden = true;
      renderManagementNotice();
      return;
    }
    if (!ui.managementViews.has(key)) ui.managementViews.set(key, {});
    // Route keeper.unassign menu items through the same fenced Move preview instead of direct dispatch.
    ui.managementViews.get(key).intercept = function (item) {
      if (item?.action === "room.down.preview") {
        if (room && ui.manage && managementKey(ui.manage.target) === key) previewRoomStop(room, key, ui.managementViews.get(key));
        return true;
      }
      if (item && item.action === "keeper.unassign" && item.args && typeof item.args.room_id === "string") {
        var expectedAlias = typeof item.args.alias === "string" && item.args.alias ? item.args.alias : null;
        openMovePreview(item.args.room_id, null, ui.manage ? (ui.manage.focusKey || ui.manage.opener) : null, null, {
          action: "keeper.unassign",
          expectedAlias: expectedAlias
        });
        return true;
      }
      return false;
    };
    // Rename is typed in place, where the keeper's name is shown.
    if (target.kind === "keeper") ui.managementViews.get(key).ask = function (item) { closeManagement(); startRename(item); };
    managementBox.setAttribute("aria-label", target.label + " actions");
    var actions = items.length ? Portal.managementActions(items, ui.managementViews.get(key), render, function (node, id) {
      keep(node, "manage:" + key + ":" + id);
    }, function (result, note) {
      ui.managementNotice = result?.retry ? "" : note;
      if (result?.ok && ui.manage && managementKey(ui.manage.target) === key) closeManagement();
    }) : null;
    renderManagementNotice();
    managementBox.hidden = !actions && !room && !remedyCmd && !memberCtx && !workerCtx;
    if (memberCtx) {
      var quickRow = el("div", "management-actions management-quick-row");
      var detBtn = el("button", "pill-btn", ui.manage.showDetails ? "Hide details" : "Details");
      detBtn.type = "button";
      detBtn.setAttribute("aria-expanded", ui.manage.showDetails ? "true" : "false");
      keep(detBtn, "manage-details:" + key);
      detBtn.addEventListener("click", function () {
        if (!ui.manage || managementKey(ui.manage.target) !== key) return;
        ui.manage.showDetails = !ui.manage.showDetails;
        renderManagement();
        focusKey("manage-details:" + key);
      });
      quickRow.appendChild(detBtn);
      var menBtn = el("button", "pill-btn", "Mention");
      menBtn.type = "button";
      keep(menBtn, "manage-mention:" + key);
      menBtn.addEventListener("click", function () {
        closeManagement();
        mentionMember(memberCtx.id, targetRoom);
      });
      quickRow.appendChild(menBtn);
      managementBox.appendChild(quickRow);
      if (ui.manage.showDetails) {
        managementBox.appendChild(memberDetailBlock(targetRoom, memberCtx));
      }
    } else if (workerCtx) {
      var wQuickRow = el("div", "management-actions management-quick-row");
      var wDetBtn = el("button", "pill-btn", ui.manage.showDetails ? "Hide details" : "Details");
      wDetBtn.type = "button";
      wDetBtn.setAttribute("aria-expanded", ui.manage.showDetails ? "true" : "false");
      keep(wDetBtn, "manage-details:" + key);
      wDetBtn.addEventListener("click", function () {
        if (!ui.manage || managementKey(ui.manage.target) !== key) return;
        ui.manage.showDetails = !ui.manage.showDetails;
        renderManagement();
        focusKey("manage-details:" + key);
      });
      wQuickRow.appendChild(wDetBtn);
      managementBox.appendChild(wQuickRow);
      if (ui.manage.showDetails) {
        var wInfo = el("section", "detail");
        wInfo.appendChild(el("p", "detail-title", str(workerCtx.id)));
        wInfo.appendChild(el("p", "detail-line", "Status: " + unlinkedWorkerLabel(workerCtx)));
        wInfo.appendChild(el("p", "detail-line", "Desired: " + str(workerCtx.desired || "unknown") +
          (workerCtx.actual_state ? " · Actual: " + str(workerCtx.actual_state) : "")));
        if (workerCtx.hold_reason) wInfo.appendChild(el("p", "detail-line", "Hold: " + str(workerCtx.hold_reason)));
        if (workerCtx.last_turn_error_label) wInfo.appendChild(el("p", "detail-line", "Last turn failed: " + str(workerCtx.last_turn_error_label)));
        managementBox.appendChild(wInfo);
      }
    }
    var primaryRows = [];
    var destructiveGroup = null;
    if (actions) {
      var children = Array.from(actions.children || []);
      var keptNormal = [];
      var destructiveNodes = [];
      var trailingNodes = [];
      children.forEach(function (child) {
        if (isDestructiveMenuButton(child)) {
          child.classList.add("is-destructive");
          destructiveNodes.push(child);
        } else if (child.classList && (child.classList.contains("management-note") || (child.getAttribute && /:cancel$/.test(child.getAttribute("data-key") || "")))) {
          trailingNodes.push(child);
        } else {
          keptNormal.push(child);
        }
      });
      if (destructiveNodes.length) {
        actions.textContent = "";
        keptNormal.forEach(function (node) { actions.appendChild(node); });
        if (keptNormal.length) primaryRows.push(actions);
        destructiveGroup = el("div", "management-actions is-destructive-group");
        if (stopReview) {
          destructiveGroup.classList.add("room-stop-review");
          trailingNodes.reverse().forEach(function (node) { destructiveGroup.appendChild(node); });
        }
        destructiveNodes.forEach(function (node) { destructiveGroup.appendChild(node); });
        if (!stopReview) trailingNodes.forEach(function (node) { destructiveGroup.appendChild(node); });
      } else {
        primaryRows.push(actions);
      }
    }
    if (room) renderRoomStop(room);
    primaryRows.forEach(function (node) { managementBox.appendChild(node); });
    if (remedyCmd) {
      var copyBtn = el("button", "pill-btn", "Copy CLI command");
      copyBtn.type = "button";
      copyBtn.title = remedyCmd;
      copyBtn.setAttribute("aria-label", "Copy CLI command: " + remedyCmd);
      keep(copyBtn, "copy-remedy:" + key);
      copyBtn.addEventListener("click", function () {
        var startedMenu = ui.manage;
        var focusTarget = startedMenu ? (startedMenu.focusKey || startedMenu.opener) : null;
        function finish(notice) {
          ui.managementNotice = notice;
          if (startedMenu && ui.manage === startedMenu) {
            closeManagement();
            renderManagement();
            if (focusTarget) focusKey(focusTarget);
          } else {
            renderManagementNotice();
          }
        }
        var clip = root.navigator && root.navigator.clipboard;
        if (clip && typeof clip.writeText === "function") {
          Promise.resolve(clip.writeText(remedyCmd)).then(function () {
            finish("Copied CLI command");
          }, function () {
            finish("CLI command: " + remedyCmd);
          });
        } else {
          finish("CLI command: " + remedyCmd);
        }
      });
      managementBox.appendChild(copyBtn);
    }
    if (room && ui.roomId !== target.room && items.some(function (item) {
      return (item.action === "room.delete" || item.action === "room.archive") && /members?|workers?/.test(item.reason || "");
    })) {
      var members = el("button", "pill-btn", "Manage members");
      members.type = "button";
      members.addEventListener("click", function () {
        openRoom(target.room);
        ui.roomPanel = "members";
        ui.selectedGoalKey = null;
        ui.showRoster = true;
        render();
        focusKey("tab-members");
      });
      managementBox.appendChild(members);
    }
    if (room && !stopReview) {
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
    if (target.kind === "keeper" && canPlacePatch(target.id)) {
      var placeMenuBtn = el("button", "pill-btn", "Place patch");
      placeMenuBtn.type = "button";
      keep(placeMenuBtn, "manage:" + key + ":place-patch");
      placeMenuBtn.addEventListener("click", function () {
        var openerKey = ui.manage ? (ui.manage.focusKey || ui.manage.opener) : null;
        startPlacePatch(target.id, openerKey);
      });
      managementBox.appendChild(placeMenuBtn);
    }
    if (destructiveGroup) {
      if ((managementBox.children || []).length > 0) {
        var sep = el("div", "menu-sep");
        sep.setAttribute("role", "separator");
        managementBox.appendChild(sep);
      }
      managementBox.appendChild(destructiveGroup);
    }
    var padding = 8;
    var w = root.innerWidth || 800;
    var h = root.innerHeight || 640;
    var rect = typeof managementBox.getBoundingClientRect === "function" && managementBox.getBoundingClientRect();
    // Use layout dimensions so an entry scale transform never under-clamps the viewport edge.
    var menuW = Number(managementBox.offsetWidth) || rect?.width || 240;
    var menuH = Number(managementBox.offsetHeight) || rect?.height || 96;
    var anchor = opener?.getBoundingClientRect?.();
    var x = anchor ? anchor.left + ui.manage.dx : ui.manage.x;
    var y = anchor ? anchor.top + ui.manage.dy : ui.manage.y;
    var clampedX = Math.max(padding, Math.min(x, w - menuW - padding));
    var clampedY = Math.max(padding, Math.min(y, h - menuH - padding));
    place(managementBox, clampedX, clampedY);
    managementBox.style.setProperty("transform-origin", (anchor && clampedX < anchor.left ? "top right" : "top left"));
  }

  function wireManagement(node, targetOrRef, focusTarget) {
    var hasRef = Boolean(targetOrRef && typeof targetOrRef === "object" && Object.prototype.hasOwnProperty.call(targetOrRef, "current"));
    var resolveTarget = hasRef
      ? function () { return targetOrRef.current; }
      : function () { return targetOrRef; };
    var isTargetActive = hasRef && typeof targetOrRef.isActive === "function"
      ? targetOrRef.isActive
      : null;
    var initialTarget = resolveTarget();
    if (typeof Portal.managementActions !== "function" || !initialTarget || !hasManagement(initialTarget)) return;
    var timer = null;
    var press = null;
    var held = false;
    function clear() {
      if (timer !== null) root.clearTimeout(timer);
      timer = null;
      press = null;
    }
    node._clearManagementTouch = clear;
    function show(event, keyboard) {
      var currentTarget = resolveTarget();
      if (!currentTarget || node.isConnected === false || (isTargetActive && !isTargetActive()) || !hasManagement(currentTarget)) return false;
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      var rect = typeof node.getBoundingClientRect === "function" && node.getBoundingClientRect();
      if (!ui.manage || managementKey(ui.manage.target) !== managementKey(currentTarget)) {
        closeManagement();
        ui.keeperChoice = null;
      }
      ui.managementNotice = "";
      var x = keyboard ? rect?.left || 8 : event.clientX;
      var y = keyboard ? rect?.bottom || 8 : event.clientY;
      var keeperInbox = currentTarget.kind === "keeper"
        ? (typeof currentTarget.inbox === "string" ? currentTarget.inbox : str(data.keepers.get(currentTarget.id)?.inbox))
        : null;
      ui.manage = { target: currentTarget, opener: node.getAttribute("data-key"),
        openerNode: node,
        keeperInbox: keeperInbox,
        focusKey: focusTarget || node.getAttribute("data-key"),
        x: x, y: y, dx: x - (rect?.left || 0), dy: y - (rect?.top || 0) };
      // A touch menu can open before the touch ends. Do not rebuild the
      // pressed orb (which may hold pointer capture) just to show the menu.
      renderManagement();
      var first = managementBox.querySelector ? managementBox.querySelector("button:not(:disabled)") : null;
      if (first && typeof first.focus === "function") first.focus();
      return true;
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
      timer = root.setTimeout(function () { timer = null; if (show(event, false)) held = true; }, 500);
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

  function managementTrigger(target, keyPrefix) {
    var button = el("button", "pill-btn management-trigger");
    button.type = "button";
    button.appendChild(svgMoreIcon());
    button.title = target.label + " actions";
    button.setAttribute("aria-label", button.title);
    var show = wireManagement(button, target);
    if (!show) return null;
    keep(button, (keyPrefix || "manage-trigger:") + managementKey(target));
    button.addEventListener("click", function (event) {
      if (ui.manage?.opener === button.getAttribute("data-key")) {
        closeManagement();
        renderManagement();
      } else show(event, true);
    });
    return button;
  }

  function captureThemeHandoff() {
    var draft = composeBody && str(composeBody.value).length > 0 ? str(composeBody.value) : null;
    if (ui.roomId) {
      var handoff = { roomId: ui.roomId, standing: false, draft: draft };
      if (ui.memberId) handoff.memberId = ui.memberId;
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
      var targetMatched = !handoff.memberId && !handoff.keeperAlias;
      var restoredDraft = handoff.draft || "";
      if (handoff.memberId) {
        var matchedAgent = list(room.agents).find(function (agent) { return agent.id === handoff.memberId; });
        if (matchedAgent) {
          ui.memberId = handoff.memberId;
          targetMatched = true;
          if (restoredDraft && !/^!?@/.test(restoredDraft.trimStart()) && typeof Portal.addLeadingMention === "function") {
            restoredDraft = Portal.addLeadingMention(restoredDraft, memberMentionName(matchedAgent, room));
          }
        } else {
          ui.memberId = null;
        }
      } else if (handoff.keeperAlias && room.keeper === handoff.keeperAlias &&
          handoff.keeperInbox && keeperInbox(handoff.keeperAlias) === handoff.keeperInbox) {
        ui.memberId = null;
        targetMatched = true;
        if (restoredDraft && !/^!?@/.test(restoredDraft.trimStart()) && typeof Portal.addLeadingMention === "function") {
          restoredDraft = Portal.addLeadingMention(restoredDraft, handoff.keeperAlias);
        }
        ui.roomKeeperBindings.set(handoff.roomId, {
          alias: handoff.keeperAlias,
          inbox: handoff.keeperInbox,
          addressKey: "at:" + handoff.keeperAlias.toLowerCase(),
          stale: false
        });
      } else {
        ui.memberId = null;
      }
      if (restoredDraft && targetMatched) {
        ui.drafts.set(composeDraftKey("room:" + handoff.roomId), restoredDraft);
      }
      if (!ui.messagesLoaded.has(handoff.roomId)) {
        loadRoomHistory(handoff.roomId);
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
        ui.drafts.set(composeDraftKey(viewKey), handoff.draft);
      }
    }
  }

  function renderPortalVersion(build) {
    if (!portalVersionEl) return;
    var text = build ? str(build.label) : "";
    if (!text) {
      portalVersionEl.hidden = true;
      portalVersionEl.textContent = "";
      return;
    }
    portalVersionEl.hidden = false;
    portalVersionEl.textContent = text;
    portalVersionEl.title = "The build this portal is running";
    keep(portalVersionEl, "portal-build:label");
  }

  function closePortalConfirm(restoreFocus) {
    var focusTarget = ui.portalUpdate.confirm ? "portal-update:trigger"
      : ui.portalRestart.confirm ? "portal-build:restart" : null;
    if (!focusTarget) return false;
    ui.portalUpdate.confirm = null;
    ui.portalRestart.confirm = null;
    render();
    if (restoreFocus) focusKey(focusTarget);
    return true;
  }

  // The portal itself: quiet version in the bottom-left, Update only when available, and confirmed Restart portal.
  function renderPortalBuild() {
    var info = data && data.portal;
    var build = info && info.build;
    renderPortalVersion(build);
    if (!portalBuildEl) return;
    if (!info) {
      ui.portalUpdate.confirm = null;
      ui.portalRestart.confirm = null;
      portalBuildEl.hidden = true;
      portalBuildEl.textContent = "";
      return;
    }
    portalBuildEl.textContent = "";
    var restart = ui.portalRestart;
    var updateView = ui.portalUpdate;
    var update = info.update;
    var updatePhase = update ? str(update.phase) : "";
    if (updatePhase !== "failed") updateView.dismissedFailure = null;
    if (updatePhase === "building" || updatePhase === "installing" || updatePhase === "failed") updateView.note = "";
    var failedMsg = updatePhase === "failed" && str(update.message) && updateView.dismissedFailure !== str(update.message)
      ? str(update.message) : "";
    var reconfirmMsg = updatePhase === "ready" && update.reconfirm === true && str(update.message)
      ? str(update.message) : "";
    var noteText = restart.note || updateView.note || failedMsg || reconfirmMsg;
    // Everything that comes and goes or changes width sits to the left of the Restart button, so the
    // button never moves under the pointer.
    if (noteText) {
      var noteWrap = el("span", "portal-build-note-wrap");
      var note = el("span", "portal-build-note", noteText);
      note.setAttribute("role", "status");
      note.title = noteText;
      noteWrap.appendChild(note);
      if (failedMsg && noteText === failedMsg) {
        var dismiss = el("button", "portal-note-dismiss", "×");
        dismiss.type = "button";
        dismiss.setAttribute("aria-label", "Dismiss update error");
        keep(dismiss, "portal-update:dismiss");
        dismiss.addEventListener("click", function () {
          updateView.dismissedFailure = failedMsg;
          render();
        });
        noteWrap.appendChild(dismiss);
      }
      portalBuildEl.appendChild(noteWrap);
    }

    var updateConfirmEl = renderPortalUpdate(update);

    var item = list(info.menu).find(function (entry) { return entry && entry.action === "portal.restart"; });
    // A restart on the same build keeps this page: the new portal's first snapshot ends the wait.
    if (restart.pending && restart.launch && data.launch && data.launch !== restart.launch) restart.pending = false;
    var restartBuild = item && item.args ? str(item.args.build) : "";
    if (restart.confirm && (!item || item.enabled !== true || restart.confirm !== restartBuild)) {
      restart.confirm = null;
    }
    var restartConfirmEl = null;
    if (item && catalogueEntry("portal.restart")) {
      var newer = info.disk_build && str(info.disk_build.label);
      var button = el("button", "portal-build-btn" + (newer ? " is-newer" : ""),
        restart.pending ? "Restarting…" : newer ? "Restart on " + newer : "Restart portal");
      button.type = "button";
      button.disabled = restart.pending || item.enabled !== true;
      button.title = [str(item.effect), str(item.reason) || str(item.note)].filter(Boolean).join(". ");
      button.setAttribute("aria-expanded", restart.confirm ? "true" : "false");
      keep(button, "portal-build:restart");
      button.addEventListener("click", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        if (restart.pending || button.disabled) return;
        if (restart.confirm === restartBuild) {
          restart.confirm = null;
          render();
          return;
        }
        updateView.confirm = null;
        restart.confirm = restartBuild;
        restart.note = "";
        render();
        focusKey("portal-build:restart-confirm");
      });
      portalBuildEl.appendChild(button);
      if (restart.confirm === restartBuild && !restart.pending) {
        restartConfirmEl = el("div", "portal-confirm");
        restartConfirmEl.setAttribute("role", "dialog");
        restartConfirmEl.setAttribute("aria-label", "Confirm portal restart");
        restartConfirmEl.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        restartConfirmEl.appendChild(el("p", "portal-confirm-title",
          (str(item.effect) || "Restart the portal") + "?"));
        restartConfirmEl.appendChild(el("p", "portal-confirm-note",
          "This interrupts the open view briefly." + (str(item.note) ? " " + str(item.note) : "")));
        var row = el("div", "portal-confirm-actions");
        var yes = el("button", "portal-update-btn is-primary", newer ? "Restart on " + newer : "Restart portal");
        yes.type = "button";
        yes.disabled = restart.pending || item.enabled !== true;
        keep(yes, "portal-build:restart-confirm");
        yes.addEventListener("click", function () {
          if (restart.pending) return;
          restart.confirm = null;
          restart.pending = true;
          restart.launch = data.launch || null;
          restart.note = "";
          render();
          Promise.resolve(Portal.act("portal.restart", item.args, { confirmed: true })).then(function (answer) {
            // An accepted restart closes this connection; the page reconnects, and loads again on a new build.
            if (answer && answer.ok === true) return;
            restart.pending = false;
            restart.note = (answer && str(answer.message)) || "The portal did not answer.";
            render();
          });
        });
        var no = el("button", "portal-update-btn", "Cancel");
        no.type = "button";
        keep(no, "portal-build:restart-cancel");
        no.addEventListener("click", function () {
          restart.confirm = null;
          render();
          focusKey("portal-build:restart");
        });
        row.appendChild(yes);
        row.appendChild(no);
        restartConfirmEl.appendChild(row);
      }
    }
    if (updateConfirmEl) portalBuildEl.appendChild(updateConfirmEl);
    else if (restartConfirmEl) portalBuildEl.appendChild(restartConfirmEl);
    portalBuildEl.hidden = portalBuildEl.children.length === 0;
  }

  var UPDATE_SUBJECTS = 5;

  /**
   * Update control: hidden while idle/current/checking/unavailable. Appears only when
   * an update is available (or actively running) and completes in one confirmed click.
   */
  function renderPortalUpdate(update) {
    var view = ui.portalUpdate;
    if (!update || !catalogueEntry("portal.update.install")) {
      view.confirm = null;
      return null;
    }
    var phase = str(update.phase);
    var menu = list(update.menu).filter(Boolean);
    var install = menu.find(function (entry) { return entry && entry.action === "portal.update.install"; });
    var installToken = install && install.args ? str(install.args.confirm) : "";
    // The confirmation is for exactly what was shown: when the target or busy workers change, ask again.
    if (view.confirm && (!install || install.enabled !== true || installToken !== view.confirm)) {
      view.confirm = null;
    }

    if (phase === "building" || phase === "installing") {
      view.confirm = null;
      var busy = el("button", "portal-build-btn is-newer", phase === "installing" ? "Installing…" : "Updating…");
      busy.type = "button";
      busy.disabled = true;
      busy.setAttribute("aria-busy", "true");
      busy.title = str(update.message) || "Updating shrooms and restarting the portal";
      keep(busy, "portal-update:trigger");
      portalBuildEl.appendChild(busy);
      return null;
    }

    if ((phase !== "available" && phase !== "ready") || !install || install.enabled !== true) {
      view.confirm = null;
      return null;
    }

    var target = str(update.target) || (str(update.to) ? str(update.to).slice(0, 7) : "");
    var trigger = el("button", "portal-build-btn is-newer", target ? "Update to " + target : "Update");
    trigger.type = "button";
    trigger.disabled = view.pending;
    trigger.title = [str(install.effect), str(install.note)].filter(Boolean).join(". ");
    trigger.setAttribute("aria-expanded", view.confirm ? "true" : "false");
    keep(trigger, "portal-update:trigger");
    trigger.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (view.pending) return;
      if (view.confirm === installToken) {
        view.confirm = null;
        render();
        return;
      }
      ui.portalRestart.confirm = null;
      view.confirm = installToken;
      view.note = "";
      render();
      focusKey("portal-update:confirm");
    });
    portalBuildEl.appendChild(trigger);

    if (!view.confirm) return null;

    var dialog = el("div", "portal-confirm");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", "Confirm update");
    dialog.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    var question = target
      ? "Update to " + target + " and restart the portal?"
      : (str(install.effect) || "Update and restart the portal") + "?";
    dialog.appendChild(el("p", "portal-confirm-title", question));

    if (str(update.from) && str(update.to)) {
      var count = Number(update.commits) || 0;
      dialog.appendChild(el("p", "portal-update-range", str(update.from).slice(0, 7) + " → " + str(update.to).slice(0, 7) +
        (count ? " · " + plural(count, "commit", "commits") : "")));
      var subjects = list(update.subjects).map(str).filter(Boolean);
      if (subjects.length) {
        var ul = el("ul", "portal-update-subjects");
        subjects.slice(0, UPDATE_SUBJECTS).forEach(function (subject) { ul.appendChild(el("li", null, subject)); });
        if (count > UPDATE_SUBJECTS) ul.appendChild(el("li", "is-more", "and " + (count - UPDATE_SUBJECTS) + " more"));
        dialog.appendChild(ul);
      }
    }
    if (str(install.note)) {
      dialog.appendChild(el("p", "portal-confirm-note", "Restarts the rooms server and this portal. " + str(install.note)));
    }
    var row = el("div", "portal-confirm-actions");
    var yes = el("button", "portal-update-btn is-primary", "Update and restart");
    yes.type = "button";
    yes.disabled = view.pending || install.enabled !== true;
    keep(yes, "portal-update:confirm");
    yes.addEventListener("click", function () {
      if (view.pending) return;
      view.confirm = null;
      view.pending = true;
      view.note = "";
      render();
      Promise.resolve(Portal.act("portal.update.install", install.args || {}, { confirmed: true })).then(function (answer) {
        view.pending = false;
        view.note = answer && answer.ok === true ? "" : (answer && str(answer.message)) || "The portal did not answer.";
        render();
      });
    });
    var no = el("button", "portal-update-btn", "Cancel");
    no.type = "button";
    keep(no, "portal-update:cancel");
    no.addEventListener("click", function () {
      view.confirm = null;
      render();
      focusKey("portal-update:trigger");
    });
    row.appendChild(yes);
    row.appendChild(no);
    dialog.appendChild(row);
    return dialog;
  }

  var finder = byId("room-find");
  var finderItems = "";
  finder.addEventListener("change", function () {
    var id = finder.value;
    finder.value = "";
    if (roomById(id)) openRoom(id);
  });

  function renderRoomFinder() {
    var rooms = roomsList();
    finder.hidden = !rooms.length || Boolean(ui.visit);
    keep(finder, "room-find");
    var items = rooms.map(function (room) {
      var suffix = room.keeper || (isEmptyUnassignedRoom(room) ? "No keeper · empty" : "No keeper");
      return [room.id, room.name + " · " + suffix];
    }).sort(function (a, b) { return a[1].localeCompare(b[1]); });
    var signature = JSON.stringify(items);
    if (signature === finderItems) return;
    finderItems = signature;
    finder.textContent = "";
    var label = el("option", null, "Find room");
    label.value = "";
    finder.appendChild(label);
    items.forEach(function (pair, index) {
      var same = items[index - 1]?.[1] === pair[1] || items[index + 1]?.[1] === pair[1];
      var option = el("option", null, pair[1] + (same ? " · " + pair[0].slice(-8) : ""));
      option.value = pair[0];
      finder.appendChild(option);
    });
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
    var ownMetrics = !ui.renderMetrics;
    if (ownMetrics) ui.renderMetrics = captureRenderMetrics();
    ui.pendingThreadPin = null;
    try {
      ui.renderDeferred = false;
      ui.renderCount += 1;
      applyThemeHandoff();
      // Explicit navigation away from a decision ends its room filter.
      if (ui.visit && (ui.keeperAlias || (ui.roomId && ui.roomId !== ui.visit.target))) ui.visit = null;
      var previous = activeKey();
      var caret = activeCaret();
      keyed = new Map();
      var hadSelection = Boolean(ui.roomId || ui.keeperAlias);
      if (ui.roomId && !data.rooms.has(ui.roomId)) {
        if (ui.focusTransition) cancelFocusTransitionHard();
        ui.roomId = null; ui.memberId = null; ui.showMap = false; ui.sheetExpanded = false; ui.focusCamera = null;
      }
      // Re-validate any pinned private keeper draft against live room roster and keeper inboxes.
      ui.roomKeeperBindings.forEach(function (binding, roomId) {
        validateRoomKeeperBinding(roomById(roomId), binding);
      });
      if (ui.rename && (ui.roomId || ui.keeperAlias !== ui.rename.alias)) ui.rename = null;
      // A keeper that was here and is now removed or stopped takes its sheet with it. One being renamed is about to return under its new name.
      if (ui.keeperAlias && data.keepers.has(ui.keeperAlias)) ui.keeperSeen = ui.keeperAlias;
      else if (ui.keeperAlias && ui.keeperSeen === ui.keeperAlias && !(ui.rename && ui.rename.pending)) {
        closeManagement();
        ui.keeperAlias = null;
        ui.keeperSeen = null;
        ui.sheetExpanded = false;
        ui.field = null;
      } else if (!ui.keeperAlias) ui.keeperSeen = null;
      if (hadSelection && !ui.roomId && !ui.keeperAlias) {
        ui.framingOverride = false;
        restoreSavedUserCamera();
      }
      if (ui.memberId) {
        var openRoomNow = roomById(ui.roomId);
        if (!openRoomNow || !list(openRoomNow.agents).some(function (a) { return a.id === ui.memberId; })) ui.memberId = null;
      }
      body.classList.toggle("is-focused", Boolean(ui.roomId));
      body.classList.toggle("map-open", Boolean(ui.roomId && ui.showMap));
      body.classList.toggle("keeper-open", Boolean(!ui.roomId && ui.keeperAlias));
      body.classList.toggle("sheet-expanded", Boolean(ui.sheetExpanded && sheetOpen()));
      body.classList.toggle("has-sheet", sheetOpen());
      applySheetWidth();
      var topBarHNow = measureTopBarBottom();
      setBodyVarIfChanged("--top-bar-h", px(topBarHNow));
      setBodyVarIfChanged("--focus-band-h", px(computeNarrowFocusBandH(viewport().h, topBarHNow)));
      backBtn.hidden = !sheetOpen() || Boolean(ui.visit);
      keep(backBtn, "back");
      keep(sheetClose, "sheet-close");
      renderRoomFinder();
      renderThemeSwitch();
      renderPortalBuild();

      ui.memberOrders.forEach(function (_, id) { if (!roomById(id)) ui.memberOrders.delete(id); });
      ui.alerts = attentionByRoom();
      renderNeeds();
      syncDockClearance();
      syncKeeperThread();
      renderSheet();
      ui.fleetArea = fleetArea();
      ui.area = freeArea();
      // Apply temporary non-destructive framing against measured sheet/dock/toolbar before painting stage & canvas.
      syncSelectionFraming();
      syncFocusContextCamera();
      renderStage(ui.fleetArea);
      renderFocus(ui.area);
      renderEdges();
      syncTrafficMotion();
      renderTrafficUi();
      renderSessionsTray();
      if (ui.focusTransition && !ui.inPreRender) {
        // External data, slot move, dock change, or resize arrived mid-flight: retarget smoothly from current pose.
        retargetActiveTransition();
      } else if (!ui.focusTransition && !ui.settingsOpen) {
        try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
      }
      renderPlacePatchBar();
      renderManagement();
      renderModelPopover();
      renderRolePopover();
      renderSettingsGrid();
      renderSettingsPopover();
      renderMovePreview();
      if (ui.pendingThreadPin && !ui.inPreRender) {
        var runThreadPin = ui.pendingThreadPin;
        ui.pendingThreadPin = null;
        runThreadPin();
      }
      // The field that had the focus may have been rebuilt: the node now kept under its key is the one to focus.
      if (previous && keyed.get(previous) !== doc.activeElement) {
        focusKey(previous);
        restoreCaret(previous, caret);
      }
    } finally {
      if (!ui.inPreRender) ui.pendingThreadPin = null;
      if (ownMetrics) ui.renderMetrics = null;
    }
  }

  function syncDockClearance() {
    var vp = viewport();
    var dockRect;
    if (ui.renderMetrics && !ui.renderMetrics.dockDirty) {
      dockRect = ui.renderMetrics.dockRect;
    } else {
      dockRect = readDockRectRaw();
      if (ui.renderMetrics) {
        ui.renderMetrics.dockRect = dockRect;
        ui.renderMetrics.dockH = dockRect && dockRect.height > 0 ? dockRect.height + 26 + 14 : 0;
        ui.renderMetrics.dockDirty = false;
      }
    }
    if (ui.visit && vp.w < 900) {
      setBodyVarIfChanged("--decision-height", px(dockRect ? dockRect.height || 0 : 0));
    }
    var topBarRect = ui.renderMetrics ? ui.renderMetrics.topBarRect : readTopBarRectRaw();
    var topClear = vp.w >= 900 && topBarRect && topBarRect.bottom > 0
      ? Math.max(64, Math.ceil(topBarRect.bottom + 10))
      : 64;
    var bottomClear = 16;
    if (vp.w >= 900 && dockRect && dockRect.height > 0 && dockRect.bottom > 0) {
      var aboveDock = Math.max(16, Math.ceil(vp.h - dockRect.top + 12));
      var maxClear = Math.max(16, vp.h - topClear - 120);
      bottomClear = Math.min(aboveDock, maxClear);
    }
    setBodyVarIfChanged("--traffic-top", px(topClear));
    setBodyVarIfChanged("--traffic-bottom", px(bottomClear));
  }

  // One entry per room. The dock owns all action arguments, drafts and confirmations.
  function attentionByRoom() {
    var groups = new Map();
    list(data.needs).forEach(function (need) {
      if (!need || need.informational || !roomById(need.room_id)) return;
      if (!groups.has(need.room_id)) groups.set(need.room_id, []);
      groups.get(need.room_id).push(need);
    });
    return groups;
  }

  function visitNeeds(roomId, key) {
    var targets = attentionByRoom().get(roomId);
    if (!targets || ui.visit) return;
    ui.visit = {
      target: roomId, ids: new Set(targets.map(function (n) { return n.id; })),
      room: ui.roomId, roomPanel: ui.roomPanel, keeper: ui.keeperAlias, member: ui.memberId, map: ui.showMap, roster: ui.showRoster,
      inbox: ui.keeperAlias ? keeperInbox(ui.keeperAlias) : null, key: key, y: root.scrollY || 0, page: body.scrollTop, edge: edges.scrollLeft,
      dock: needsList.scrollTop, sheet: sheetBody.scrollTop,
      reading: ui.reading, tools: ui.roomThread?.tools?.scrollTop, position: threadPosition(ui.roomThread),
      camera: ui.camera.initialized ? { x: ui.camera.x, y: ui.camera.y, scale: ui.camera.scale } : null
    };
    ui.dockConfirm = null;
    ui.dockAnswer = null;
    if (ui.roomId !== roomId) openRoom(roomId);
    else render();
    needsList.scrollTop = 0;
    focusKey("needs-heading");
  }

  function returnFromNeeds() {
    var saved = ui.visit;
    if (!saved) return;
    ui.visit = null;
    ui.dockConfirm = null;
    ui.dockAnswer = null;
    closeManagement();
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    ui.roomId = roomById(saved.room) ? saved.room : null;
    if (ui.roomId) ui.roomOpenEpoch = (ui.roomOpenEpoch || 0) + 1;
    ui.keeperAlias = data.keepers.has(saved.keeper) && keeperInbox(saved.keeper) === saved.inbox ? saved.keeper : null;
    ui.memberId = saved.member;
    ui.showMap = saved.map;
    ui.roomPanel = saved.roomPanel || (saved.roster ? "members" : null);
    ui.selectedGoalKey = null;
    ui.showRoster = ui.roomPanel === "members";
    ui.field = null;
    ui.reading = saved.reading;
    ui.returnPosition = saved.position;
    if (saved.camera && isWorldMode()) {
      ui.camera.x = saved.camera.x;
      ui.camera.y = saved.camera.y;
      ui.camera.scale = saved.camera.scale;
      ui.camera.initialized = true;
      if (!ui.roomId && !ui.keeperAlias) ui.savedUserCamera = null;
    }
    render();
    ui.returnPosition = null;
    needsList.scrollTop = saved.dock;
    sheetBody.scrollTop = saved.sheet;
    if (ui.roomThread?.tools) ui.roomThread.tools.scrollTop = saved.tools || 0;
    root.scrollTo?.(0, saved.y);
    body.scrollTop = saved.page;
    syncEdges();
    edges.scrollLeft = saved.edge;
    var opener = keyed.get(saved.key);
    if (opener && !opener.hidden && !opener.classList.contains("off-map")) opener.focus({ preventScroll: true });
    else focusKey(sheetOpen() ? "back" : roomById(saved.target) ? "room:" + saved.target : "needs-heading");
  }

  function attentionButton(room, needs, edge) {
    var key = (edge ? "edge:" : "attention:") + room.id;
    var urgent = needs.some(function (need) { return need.kind === "blocker"; });
    var button = el("button", "map-alert" + (urgent ? " is-blocker" : "") + (edge ? " at-edge" : ""));
    button.type = "button";
    button.title = room.name + " · " + plural(needs.length, "decision", "decisions");
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-controls", "needs");
    keep(button, key);
    if (edge) button.appendChild(el("span", "edge-name", room.name));
    button.appendChild(el("span", "alert-count", needs.length));
    button.addEventListener("click", function () { visitNeeds(room.id, key); });
    return button;
  }

  // The wide fleet fits its viewport. Focus or a keeper sheet can conceal
  // other rooms. On narrow screens the fleet is a scrolling list.
  var edges = byId("map-edges");
  function renderEdges() {
    var hasExisting = (edges.children || []).length > 0;
    if (ui.visit || (sheetOpen() && viewport().w < 900)) {
      if (hasExisting) edges.textContent = "";
      return;
    }
    var wanted = [];
    ui.alerts.forEach(function (needs, id) {
      if (id !== ui.roomId) wanted.push([id, needs]);
    });
    if (wanted.length === 0) {
      if (hasExisting) edges.textContent = "";
      return;
    }
    var offset = hasExisting ? edges.scrollLeft : 0;
    edges.textContent = "";
    wanted.forEach(function (entry) {
      edges.appendChild(attentionButton(roomById(entry[0]), entry[1], true));
    });
    syncEdges();
    if (offset > 0) edges.scrollLeft = offset;
  }

  function syncEdges() {
    var narrow = viewport().w < 900;
    var view = ui.area;
    if (!view) return;
    var origin = ui.fleetPositions?.rooms.get(ui.roomId);
    ui.alerts.forEach(function (_, id) {
      var edge = keyed.get("edge:" + id);
      if (!edge) return;
      var marker = keyed.get("attention:" + id);
      var rect = marker?.getBoundingClientRect?.();
      var point = ui.fleetPositions?.rooms.get(id);
      var arrow = "";
      if (origin && point && (!ui.showMap || !rect)) {
        var dx = point.x - origin.x;
        var dy = point.y - origin.y;
        arrow = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "←" : "→") : (dy < 0 ? "↑" : "↓");
      } else if (rect) {
        if (rect.top < (narrow ? 0 : view.y)) arrow = "↑";
        else if (rect.bottom > (narrow ? viewport().h - 56 : view.y + view.h)) arrow = "↓";
        else if (rect.left < 0) arrow = "←";
        else if (rect.right > view.w) arrow = "→";
      }
      edge.hidden = !arrow;
      edge.setAttribute("data-direction", arrow);
      if (marker) marker.classList.toggle("off-map", Boolean(arrow) && !ui.roomId);
    });
  }

  byId("attention-back").addEventListener("click", returnFromNeeds);
  root.addEventListener?.("scroll", syncEdges, { passive: true });
  body.addEventListener("scroll", syncEdges, { passive: true });
  stageEl.addEventListener("transitionend", syncEdges);

  var needsToggle = byId("needs-toggle");
  var needsChevron = byId("needs-chevron");
  needsToggle.addEventListener("click", function () {
    if (needsToggle.disabled) return;
    ui.showNeeds = !ui.showNeeds;
    render();
    focusKey("needs-toggle");
  });

  function autoGrowTextarea(textarea) {
    if (!textarea || !textarea.style) return;
    var val = typeof textarea.value === "string" ? textarea.value : "";
    // Far past full height already; measuring would lay all of it out again on every key.
    if (val.length > 10000) {
      textarea.style.height = "160px";
      textarea._orreryAutoGrowKey = null;
      return;
    }
    var placeholder = !val && typeof textarea.placeholder === "string" ? textarea.placeholder : "";
    var sendLabel = textarea === composeBody && composeSend ? str(composeSend.textContent) : "";
    var hasSheet = body && body.classList && body.classList.contains("has-sheet") ? "1" : "0";
    var key = [val, placeholder, sheetWidth(), viewport().w, hasSheet, sendLabel].join("\0");
    if (textarea._orreryAutoGrowKey === key) return;
    textarea.style.height = "auto";
    var sh = typeof textarea.scrollHeight === "number" ? textarea.scrollHeight : 0;
    if (sh > 0) {
      textarea.style.height = Math.min(160, Math.max(40, sh + 2)) + "px";
      textarea._orreryAutoGrowKey = key;
    } else {
      textarea._orreryAutoGrowKey = null;
    }
  }

  function blockerMetaLine(room, blocker, includeRoom) {
    var meta = el("div", "need-meta");
    var left = el("span", "need-meta-who");
    if (includeRoom && room) {
      left.appendChild(el("span", "need-room-name", str(room.name)));
    }
    var authorLabel = blocker && blocker.author_id
      ? Portal.memberLabel(blocker.author_id, room)
      : "";
    if (authorLabel) {
      if (includeRoom && room) left.appendChild(el("span", "need-meta-sep", " · "));
      left.appendChild(el("span", "need-meta-author", authorLabel));
    }
    meta.appendChild(left);
    var whenText = "";
    if (blocker && blocker.overdue) {
      var parts = [];
      if (blocker.overdue.age_label) parts.push("open " + str(blocker.overdue.age_label));
      if (blocker.overdue.state_label) parts.push(str(blocker.overdue.state_label));
      whenText = parts.join(" · ");
    } else if (blocker && blocker.created_at) {
      var a = ago(blocker.created_at, data.now ? Date.parse(data.now) : undefined);
      if (a) whenText = a + " ago";
    }
    if (whenText) meta.appendChild(el("span", "need-meta-age", whenText));
    return meta;
  }

  // Needs dock
  function renderNeeds() {
    var visit = ui.visit;
    var needs = visit ? list(ui.alerts.get(visit.target)).filter(function (need) {
      return visit.ids.has(need.id);
    }) : list(data.needs);
    var pressing = needs.filter(function (need) { return need && !need.informational; });
    var informational = needs.length - pressing.length;
    var hasBlocker = pressing.some(function (need) { return need.kind === "blocker"; });
    var hasHeld = pressing.some(function (need) { return need.kind === "held_worker"; });
    var back = byId("attention-back");
    back.hidden = !visit;
    var heading;
    if (visit) {
      keep(back, "attention-back");
      heading = (roomById(visit.target)?.name || "Room") + " · " +
        (needs.length ? plural(needs.length, "decision", "decisions") : "No longer pending");
    } else {
      heading = pressing.length === 0 ? "Nothing needs you" :
        pressing.length === 1 ? "1 thing needs you" : pressing.length + " things need you";
      if (informational > 0) heading += " · " + informational + " for information";
    }
    var active = activeKey();
    var answer = ui.dockAnswer;
    var validAnswer = answer && needs.some(function (need) {
      var room = roomById(need?.room_id);
      return need && need.id === answer.needId && need.room_id === answer.roomId &&
        dockBlocker(need, room) && list(need.actions).includes("blocker.answer");
    });
    if (answer && !validAnswer) {
      ui.drafts.delete(fieldDraftKey(answer.roomId, answer.key));
      ui.blockerTouched.delete(answer.key);
      ui.blockerSends.delete(answer.key);
      ui.dockAnswer = null;
    }
    ui.blockerSends.forEach(function (entry, key) {
      var r = roomById(entry.roomId);
      var open = r && (list(r.blockers).some(function (b) { return b.id === entry.blockerId; }) ||
        list(data.needs).some(function (n) { return n && n.id === key; }));
      if (!open) ui.blockerSends.delete(key);
    });
    var pendingConfirm = ui.dockConfirm;
    var confirmSurfaceOk = !pendingConfirm || pendingConfirm.surface !== "notices" ||
      (Boolean(ui.roomId) && ui.roomId === pendingConfirm.roomId && ui.roomPanel === "needs");
    var confirmPool = pendingConfirm && pendingConfirm.surface === "notices" ? list(data.needs) : needs;
    var validConfirm = pendingConfirm && confirmSurfaceOk && actionAvailable(pendingConfirm.action) && confirmPool.some(function (need) {
      if (!need || need.id !== pendingConfirm.needId || !list(need.actions).includes(pendingConfirm.action)) return false;
      var currentArgs = needArgs(need, pendingConfirm.action);
      return Boolean(currentArgs && sameArgs(currentArgs, pendingConfirm.args));
    });
    if (pendingConfirm && !validConfirm) ui.dockConfirm = null;

    var dockAnswering = Boolean(ui.dockAnswer && ui.dockAnswer.surface !== "notices");
    var dockConfirming = Boolean(ui.dockConfirm && ui.dockConfirm.surface !== "notices");
    if (!visit && (dockAnswering || dockConfirming)) ui.showNeeds = true;
    var canFold = !visit && needs.length > 0 && !dockAnswering && !dockConfirming;
    var nextListHidden = canFold && !ui.showNeeds;
    var needsSig = !visit && !dockAnswering && !dockConfirming && !answer && !pendingConfirm && needs.length === 0
      ? "empty|" + Number(ui.loaded) + "|" + data.rooms.size + "|" + (ui.actionError || "") + "|" + Number(actionsOffered()) + "|" + Number(nextListHidden)
      : null;
    if (needsSig !== null && needsSig === ui.lastNeedsSig && (needsList.children || []).length > 0) {
      retainKeys(dockEl);
      return;
    }
    ui.lastNeedsSig = needsSig || "";
    if (ui.renderMetrics) ui.renderMetrics.dockDirty = true;

    needsHeading.textContent = heading;
    beaconEl.className = "beacon" + (hasBlocker ? " is-blocker" : hasHeld ? " is-held" : "");
    dockEl.className = "dock" + (hasBlocker ? " has-blocker" : "") + (hasHeld ? " has-held" : "");
    needsReason.textContent = ui.actionError || (actionsOffered() || needs.length === 0 ? "" : ACTIONS_LATER + ".");
    var scroll = !needsList.hidden && (needsList.children || []).length > 0 ? needsList.scrollTop : 0;
    needsToggle.hidden = false;
    needsToggle.disabled = !canFold;
    if (needsChevron) needsChevron.hidden = !canFold;
    needsList.hidden = nextListHidden;
    needsToggle.setAttribute("aria-expanded", String(!needsList.hidden));
    needsToggle.setAttribute("aria-label", canFold ? (ui.showNeeds ? "Collapse attention items" : "Expand attention items") : heading);
    keep(needsToggle, "needs-toggle");
    dockEl.classList.toggle("is-folded", needsList.hidden);
    dockEl.classList.toggle("is-answering", dockAnswering);
    dockEl.classList.toggle("is-visit", Boolean(visit));
    keep(needsHeading, "needs-heading");
    needsList.textContent = "";
    if (!visit && needs.length === 0) {
      var empty = el("li", "need need-empty");
      empty.appendChild(el("span", "need-text", ui.loaded
        ? "No open blockers, held workers or items to reconfirm across " + plural(data.rooms.size, "room", "rooms") + "."
        : "Waiting for the portal…"));
      needsList.appendChild(empty);
    }
    needs.forEach(function (need, index) {
      if (!need) return;
      var kind = NEED_KINDS[need.kind] || UNKNOWN_NEED;
      var item = el("li", "need is-" + kind.cls + (need.informational ? " is-informational" : ""));
      item.setAttribute("data-need", String(index));
      keep(item, "need-row:" + need.id);
      var room = roomById(need.room_id);
      var blocker = dockBlocker(need, room);
      var summary = Portal.needText(need, data);
      if (blocker) item.appendChild(blockerMetaLine(room, blocker, true));
      var row = el(room ? "button" : "div", "need-summary");
      var glyph = svgEl("svg", { "class": "need-glyph", "viewBox": "0 0 16 16", "role": "img", "aria-label": kind.tag });
      glyph.appendChild(svgEl("path", { d: kind.path }));
      row.appendChild(glyph);
      var caption = el("span", "need-caption");
      if (room && !blocker && (need.kind === "blocker" || need.kind === "reconfirm")) {
        caption.appendChild(el("span", "need-room-name", str(room.name) + " · "));
      }
      var heldCommand = splitHeldDeliveryCommand(need, summary);
      if (blocker) {
        caption.appendChild(el("span", "need-text need-headline", str(blocker.title) || summary));
      } else if (heldCommand) {
        if (heldCommand.before) caption.appendChild(el("span", "need-text", heldCommand.before));
        var commandChip = el("code", "need-cmd", heldCommand.command);
        commandChip.title = heldCommand.command;
        caption.appendChild(commandChip);
        if (heldCommand.after) caption.appendChild(el("span", "need-text", heldCommand.after));
      } else {
        caption.appendChild(el("span", "need-text", summary));
      }
      row.appendChild(caption);
      if (room) {
        row.type = "button";
        row.setAttribute("aria-label", kind.tag + " · " + (blocker ? str(blocker.title) || summary : summary) + " · Open room " + str(room.name));
        row.addEventListener("click", function () {
          openRoom(room.id);
          focusKey("sheet-close");
        });
        keep(row, "need-open:" + need.id);
      }
      item.appendChild(row);

      var heldWorker = need.kind === "held_worker" ? data.workers.get(need.subject_id) || null : null;
      if (heldWorker && str(heldWorker.remedy)) item.title = str(heldWorker.remedy);
      var fieldKey = blocker ? need.id : null;
      var answering = blocker && ui.dockAnswer?.key === fieldKey && ui.dockAnswer.surface === "dock" && actionAvailable("blocker.answer");
      var confirming = ui.dockConfirm && ui.dockConfirm.surface !== "notices" && ui.dockConfirm.needId === need.id ? ui.dockConfirm : null;
      var actions = el("span", "need-actions");
      var destructive = [];
      list(need.actions).forEach(function (name, actionIndex) {
        if (typeof name !== "string" || (name === "blocker.answer" && answering)) return;
        if (confirming && confirming.action === name) return;
        var field = null;
        if (blocker && name === "blocker.answer") {
          field = function () {
            ui.dockConfirm = null;
            ui.dockAnswer = { key: fieldKey, roomId: room.id, needId: need.id, surface: "dock" };
            render();
            focusKey("field:" + fieldKey);
          };
        }
        if (room && need.subject_id && name === "goal.close") field = function () { openField("goal", room.id, need.subject_id); };
        var args = needArgs(need, name);
        var button;
        if (name === "worker.ack_reminder" && args && actionAvailable(name) && !retryFor(name, args)) {
          button = el("button", "pill-btn" + (actionIndex === 0 ? " is-primary" : ""), actionLabel(name));
          button.type = "button";
          button.setAttribute("data-action", name);
          showIntent(button, name, args, actionLabel(name));
          button.addEventListener("click", function () {
            if (button.disabled || button.isConnected === false) return;
            ui.dockAnswer = null;
            ui.dockConfirm = { needId: need.id, action: name, args: args, surface: "dock", roomId: room ? room.id : null };
            render();
            focusKey("need-confirm:" + need.id);
          });
        } else {
          var holdReason = need.hold && need.hold.reason;
          var afterSignIn = name === "worker.resume" && (holdReason === "auth_required" || holdReason === "wrong_auth_mode");
          button = actionButton(name, args, actionIndex === 0 && !DESTRUCTIVE_MENU_ACTIONS[name], field, afterSignIn ? "Resume after signing in" : null);
        }
        keep(button, name === "blocker.answer" && fieldKey ? "open-" + fieldKey : "need-action:" + need.id + ":" + name);
        if (DESTRUCTIVE_MENU_ACTIONS[name]) {
          button.classList.add("is-destructive");
          destructive.push(button);
        } else actions.appendChild(button);
      });
      if (heldWorker) {
        var heldAgent = room ? list(room.agents).find(function (agent) {
          return agent.worker_id === heldWorker.id;
        }) || null : null;
        var heldTarget = heldAgent
          ? { kind: "member", room: room.id, id: heldAgent.id, label: Portal.memberLabel(heldAgent, room) }
          : { kind: "worker", room: room ? room.id : "", id: heldWorker.id, label: heldWorker.id };
        var heldMenu = managementRemedy(heldTarget) ? managementTrigger(heldTarget, "dock-manage:") : null;
        if (heldMenu) actions.appendChild(heldMenu);
      }
      destructive.forEach(function (button) { actions.appendChild(button); });
      if (actions.children.length) item.appendChild(actions);
      if (confirming) item.appendChild(dockConfirmBox(need, confirming, "dock"));
      if (blocker) {
        var detail = dockBlockerBody(fieldKey, blocker, summary);
        if (detail) item.appendChild(detail);
        if (answering) item.appendChild(blockerAnswerBox(fieldKey, room.id, blocker.id, "dock"));
      }
      needsList.appendChild(item);
    });
    if (scroll > 0) needsList.scrollTop = scroll;
    if (answer && !validAnswer && active === "field:" + answer.key) focusKey("needs-heading");
    if (pendingConfirm && !validConfirm) {
      if (pendingConfirm.surface === "notices") {
        if (active === "room-notice-confirm:" + pendingConfirm.needId || active === "room-notice-cancel:" + pendingConfirm.needId) {
          focusKey("tab-notices");
        }
      } else if (active === "need-confirm:" + pendingConfirm.needId || active === "need-cancel:" + pendingConfirm.needId) {
        focusKey("needs-heading");
      }
    }
  }

  /**
   * Splits a held-delivery summary around its CLI remedy so the command stays
   * unbroken in a code chip instead of wrapping mid-worker-id.
   */
  function splitHeldDeliveryCommand(need, summary) {
    if (!need || need.kind !== "held_delivery") return null;
    var command = need.held_delivery && typeof need.held_delivery === "object" ? str(need.held_delivery.command) : "";
    if (!command) {
      var match = summary.match(/tt server steer \S+ "Run: tt ack \S+"/);
      if (match) command = match[0];
    }
    if (!command) return null;
    var at = summary.indexOf(command);
    if (at >= 0) {
      return { before: summary.slice(0, at), command: command, after: summary.slice(at + command.length) };
    }
    return { before: summary ? summary + " " : "", command: command, after: "" };
  }

  function isLiveDockConfirm(confirm, expectedSurface) {
    if (!confirm || ui.dockConfirm !== confirm) return false;
    var surface = confirm.surface || "dock";
    if (expectedSurface && surface !== expectedSurface) return false;
    if (surface === "notices") {
      if (!ui.roomId || ui.roomId !== confirm.roomId || ui.roomPanel !== "needs") return false;
    } else if (!ui.visit && sheetOpen() && viewport().w < 900) {
      return false;
    }
    if (!actionAvailable(confirm.action)) return false;
    return list(data.needs).some(function (liveNeed) {
      if (!liveNeed || liveNeed.id !== confirm.needId || !list(liveNeed.actions).includes(confirm.action)) return false;
      var currentArgs = needArgs(liveNeed, confirm.action);
      return Boolean(currentArgs && sameArgs(currentArgs, confirm.args));
    });
  }

  function dockConfirmBox(need, confirm, surface) {
    var boxSurface = surface || confirm.surface || "dock";
    var confirmKey = boxSurface === "notices" ? "room-notice-confirm:" + need.id : "need-confirm:" + need.id;
    var cancelKey = boxSurface === "notices" ? "room-notice-cancel:" + need.id : "need-cancel:" + need.id;
    var returnKey = boxSurface === "notices"
      ? "room-notice-action:" + need.id + ":" + confirm.action
      : "need-action:" + need.id + ":" + confirm.action;
    var box = el("div", "need-detail need-confirm");
    box.appendChild(el("p", "need-confirm-text", confirmPrompt(confirm.action, confirm.args)));
    var row = el("div", "need-confirm-actions");
    var go = el("button", "pill-btn is-primary", shortLabel(confirm.action));
    go.type = "button";
    go.setAttribute("data-confirm-action", confirm.action);
    keep(go, confirmKey);
    go.addEventListener("click", function () {
      if (go.disabled || go.isConnected === false || !isLiveDockConfirm(confirm, boxSurface)) return;
      var args = confirm.args;
      var action = confirm.action;
      ui.dockConfirm = null;
      requestAction(action, args, null, { preconfirmed: true });
      if (!focusKey(returnKey) && boxSurface === "notices") focusKey("tab-notices");
    });
    var cancel = el("button", "pill-btn", "Cancel");
    cancel.type = "button";
    keep(cancel, cancelKey);
    cancel.addEventListener("click", function () {
      if (cancel.disabled || cancel.isConnected === false || ui.dockConfirm !== confirm || (confirm.surface || "dock") !== boxSurface) return;
      ui.dockConfirm = null;
      render();
      if (!focusKey(returnKey) && boxSurface === "notices") focusKey("tab-notices");
    });
    row.appendChild(go);
    row.appendChild(cancel);
    box.appendChild(row);
    return box;
  }

  function dockBlocker(need, room) {
    if (need.kind !== "blocker" || !room) return null;
    return list(room.blockers).find(function (blocker) { return blocker.id === need.subject_id; }) || null;
  }

  function stripDuplicateFirstLine(bodyText, heading) {
    var head = str(heading).trim();
    if (!head) return null;
    if (bodyText === head) return "";
    if (bodyText.indexOf(head) !== 0) return null;
    var tail = bodyText.slice(head.length);
    if (!/^[ \t]*\r?\n/.test(tail)) return null;
    return tail.replace(/^[ \t]*(?:\r?\n)+/, "");
  }

  function dockBlockerBody(key, blocker, summary) {
    var bodyText = str(blocker.body).trim();
    if (!bodyText) return null;
    // Deduplicate at most once, only when the heading matches an actual whole first line,
    // preserving mid-line continuations and leading code/punctuation verbatim.
    var stripped = stripDuplicateFirstLine(bodyText, blocker.title);
    if (stripped === null) stripped = stripDuplicateFirstLine(bodyText, summary);
    if (stripped !== null) bodyText = stripped;
    if (!bodyText) return null;
    // G59 PR-B: show full authorized text inline inside the single scrolling area; no secondary 180-char clamp or Show more.
    var detail = el("div", "need-detail");
    detail.appendChild(el("p", "need-body", bodyText));
    return detail;
  }

  function roomNeedsLink(room) {
    var needs = list(data.needs).filter(function (need) { return need && need.room_id === room.id; });
    if (!needs.length) return null;
    var count = needs.filter(function (need) { return !need.informational; }).length;
    var button = el("button", "room-needs-link", count ? "Needs attention (" + count + ") →" : "Room notices →");
    button.type = "button";
    button.setAttribute("aria-controls", "needs");
    keep(button, "room-needs");
    button.addEventListener("click", function () {
      if (!ui.visit) {
        ui.showNeeds = true;
        if (viewport().w < 900) closeAll();
        else render();
      }
      var need = needs.find(function (item) { return !item.informational; }) || needs[0];
      var target = "need-open:" + need.id;
      var row = keyed.get(target);
      row?.scrollIntoView?.({ block: "nearest" });
      focusKey(row ? target : "needs-heading");
    });
    return button;
  }

  // Fleet stage
  function arcPath(cx, cy, r, startDeg, endDeg) {
    var a = polar(cx, cy, r, startDeg);
    var b = polar(cx, cy, r, endDeg);
    var large = endDeg - startDeg > 180 ? 1 : 0;
    return "M " + a.x.toFixed(2) + " " + a.y.toFixed(2) + " A " + r + " " + r + " 0 " + large + " 1 " + b.x.toFixed(2) + " " + b.y.toFixed(2);
  }

  function capTone(id) {
    var seed = 0;
    for (var i = 0; i < id.length; i++) seed = (seed * 31 + id.charCodeAt(i)) >>> 0;
    return ["#9d5234", "#8260a1", "#416ea5", "#277c72", "#a48140", "#ae5268"][((seed ^ (seed >>> 5)) >>> 0) % 6];
  }

  function orderedSeats(room) {
    var agents = list(room.agents).slice();
    var order = ui.memberOrders.get(room.id) || [];
    var ranks = new Map(order.map(function (id, index) { return [id, index]; }));
    agents.sort(function (a, b) { return (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length); });
    ui.memberOrders.set(room.id, agents.map(function (agent) { return agent.id; }));
    return agents;
  }

  // Siblings of the room button so each member has its own keyboard target.
  function capSeats(room, diameter) {
    var agents = orderedSeats(room);
    if (!agents.length) return null;
    var seats = el("div", "cap-seats");
    seats.style.setProperty("--orb-d", px(diameter));
    var visible = agents.length > 4 ? 3 : agents.length;
    var n = Math.min(4, agents.length);
    var points = n === 1 ? [[50, 50]] : n === 2 ? [[33, 50], [67, 50]] :
      n === 3 ? [[33, 36], [67, 36], [50, 67]] : [[33, 33], [67, 33], [33, 67], [67, 67]];
    points.forEach(function (point, i) {
      var more = i >= visible;
      var agent = agents[i];
      var name = more ? "Show all " + agents.length + " members" :
        Portal.memberLabel(agent, room) + " · " + agentState(agent) + (agent.doing ? " · " + agent.doing : "");
      var seat = el("button", "cap-seat" + (more ? "" : " is-" + agentState(agent)));
      seat.type = "button";
      seat.title = name;
      seat.setAttribute("aria-label", room.name + " · " + name);
      keep(seat, "seat:" + room.id + ":" + (more ? "more" : agent.id));
      seat.style.setProperty("left", point[0] + "%");
      seat.style.setProperty("top", point[1] + "%");
      if (more) seat.textContent = "+" + (agents.length - visible);
      else seat.appendChild(harnessMark(agent));
      seat.addEventListener("click", function (event) {
        event.stopPropagation?.();
        var current = roomById(room.id);
        if (!current || (!more && !list(current.agents).some(function (a) { return a.id === agent.id; }))) return;
        openRoom(room.id);
        if (!more) {
          selectMember(agent.id);
        } else {
          ui.roomPanel = "members";
          ui.selectedGoalKey = null;
          ui.showRoster = true;
          render();
          focusKey("tab-members");
        }
      });
      seats.appendChild(seat);
    });
    return seats;
  }

  function roomDial(room, healthy) {
    var svg = svgEl("svg", { "class": "orb-svg", viewBox: "0 0 94 94", "aria-hidden": "true" });
    var agents = orderedSeats(room);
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
      if (state === "working" && healthy) {
        // Group healthy working arcs separately from rooms with a pending alert.
        if (!workingArcs) workingArcs = svgEl("g", { "class": "orb-working-arcs" });
        workingArcs.appendChild(arc);
      } else svg.appendChild(arc);
    });
    if (workingArcs) svg.appendChild(workingArcs);
    return svg;
  }

  // An open goal is room context, not proof of what a particular worker is doing.
  function roomWork(room, counts) {
    var goals = list(room.goals).filter(function (goal) { return goal.status === "open" && goal.title; });
    var phase = roomState(room) !== "open" ? roomState(room) : counts.blockers ? "Blocked" :
      counts.held ? "Held" : counts.working ? "Working" : "Idle";
    if (!counts.agents && !goals.length && phase === "Idle") return "";
    var task = goals.length === 1 ? str(goals[0].title).slice(0, 160) :
      goals.length ? plural(goals.length, "open goal", "open goals") : "";
    return task ? phase + " · " + task : phase;
  }

  function harnessMark(agent) {
    var shapes = {
      codex: "M8 6 2 12 8 18M16 6 22 12 16 18M14 3 10 21",
      claude: "M12 2V22M2 12H22M7 3.34 17 20.66M3.34 7 20.66 17M3.34 17 20.66 7M7 20.66 17 3.34",
      grok: "M18 12A6 6 0 1 1 12 6 6 6 0 0 1 18 12ZM2 22 22 2 15 13",
      agy: "M2 18C8 18 7 5 12 5S16 18 22 18M8 18 12 11 16 18",
      opencode: "M3 5H21V19H3ZM7 9 10 12 7 15M13 15H17"
    };
    var name = agent.harness === "antigravity" ? "agy" : agent.harness;
    var known = Object.hasOwn(shapes, name);
    var mark = svgEl("svg", { "class": "harness-mark", viewBox: "0 0 24 24", "aria-hidden": "true" });
    if (known) mark.style.setProperty("color", "var(--who-" + name + ")");
    mark.appendChild(svgEl("path", { d: known ? shapes[name] : "M12 3 21 12 12 21 3 12Z" }));
    return mark;
  }

  function roomSummary(room, counts) {
    var owner = str(room.keeper) ? "Keeper " + str(room.keeper) : "No keeper";
    var parts = [str(room.name) || "room", owner, plural(counts.agents, "member", "members")];
    if (counts.working) parts.push(counts.working + " working");
    if (counts.held) parts.push(counts.held + " held");
    if (counts.folderMissing) parts.push(counts.folderMissing + " missing a folder");
    if (counts.lost) parts.push(counts.lost + " lost");
    if (counts.blockers) parts.push(plural(counts.blockers, "open blocker", "open blockers"));
    var state = roomState(room);
    if (state !== "open") parts.push("room " + state);
    return parts.join(", ");
  }

  function regionCapGraphic(total, busy, color) {
    var wrap = el("span", "region-cap-ring");
    var svg = svgEl("svg", { "class": "region-cap-svg", viewBox: "-22 -22 44 44", "aria-hidden": "true" });
    svg.appendChild(svgEl("circle", { cx: 0, cy: 0, r: 19.5, fill: "#080f19" }));
    svg.appendChild(svgEl("circle", {
      "class": "region-cap-outline", cx: 0, cy: 0, r: 18.5, fill: "none",
      stroke: color, "stroke-width": 1.25, "stroke-opacity": busy > 0 && total > 0 ? 0.49 : 0.86
    }));
    // Active fraction arc: strictly omitted when count === 0 or busy === 0.
    if (total > 0 && busy > 0) {
      var frac = Math.min(1, busy / total);
      if (frac >= 0.999) {
        svg.appendChild(svgEl("circle", {
          "class": "region-cap-active", cx: 0, cy: 0, r: 18.5, fill: "none", stroke: color, "stroke-width": 3, "stroke-opacity": 1
        }));
      } else {
        var r = 18.5;
        var a0 = -Math.PI / 2;
        var a1 = a0 + Math.PI * 2 * frac;
        var x0 = r * Math.cos(a0), y0 = r * Math.sin(a0);
        var x1 = r * Math.cos(a1), y1 = r * Math.sin(a1);
        var large = frac > 0.5 ? 1 : 0;
        svg.appendChild(svgEl("path", {
          "class": "region-cap-active",
          d: "M " + x0.toFixed(2) + " " + y0.toFixed(2) + " A " + r + " " + r + " 0 " + large + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2),
          fill: "none", stroke: color, "stroke-width": 3, "stroke-linecap": "round", "stroke-opacity": 1
        }));
      }
    }
    wrap.appendChild(svg);
    wrap.appendChild(el("span", "region-cap-count", String(total)));
    return wrap;
  }

  // Redrawing a live snapshot should continue the orbit, even for freshly created nodes.
  function activityPhase(node, id) {
    var period = 2400;
    var offset = Math.round(hashSeedNumber(id) * 1000);
    node.style.setProperty("--work-phase", -((Date.now() + offset) % period) + "ms");
  }

  function roomOrb(room, layout, attentionRooms, regionColor) {
    var counts = roomCounts(room);
    var state = roomState(room);
    var isRegion = Boolean(regionColor);
    // A room with a really working member, open and with nobody held: light tracks the existing ring.
    var working = state === "open" && counts.working > 0 && !counts.held;
    var orb = el("button", "room-orb" + (isRegion ? " is-region-cap" : "") + (counts.blockers ? " has-blocker" : "") + (counts.held ? " has-held" : "") +
      (state === "down" ? " is-down" : "") + (!isRegion && layout.scale < 0.75 ? " is-small" : "") + (working ? " is-working" : ""));
    orb.type = "button";
    orb.style.setProperty("--orb-d", px(layout.orbD));
    orb.style.setProperty("--label-w", px(Math.max(36, layout.spacing - 10)));
    var work = roomWork(room, counts);
    var summary = roomSummary(room, counts) + (work ? ", " + work : "");
    orb.setAttribute("aria-label", summary);
    orb.title = summary;
    keep(orb, "room:" + room.id);
    orb.setAttribute("data-room-id", room.id);
    if (isRegion) {
      if (working) activityPhase(orb, room.id);
      var totalMembers = list(room.agents).length;
      var busyMembers = counts.working || 0;
      orb.appendChild(regionCapGraphic(totalMembers, busyMembers, regionColor));
      var nameLabel = el("span", "orb-label", str(room.name) || "room");
      nameLabel.title = str(room.name) || "room";
      orb.appendChild(nameLabel);
      return orb;
    }
    var dial = el("span", "orb-dial");
    dial.style.setProperty("--cap-tone", capTone(room.id));
    dial.appendChild(roomDial(room, state === "open" && !counts.held && !attentionRooms.has(room.id)));
    orb.appendChild(dial);
    orb.appendChild(el("span", "orb-label", str(room.name) || "room"));
    if (work) {
      var caption = el("span", "orb-work", work);
      if (work.includes(" · ")) {
        var task = work.slice(work.indexOf(" · ") + 3);
        caption.textContent = task;
        caption.title = work;
      }
      orb.appendChild(caption);
    }
    return orb;
  }

  function keeperStateInfo(keeper) {
    if (!keeper) return { tone: "is-unknown", label: "not registered", server: false };
    var server = keeper.server || null;
    var state = server ? str(server.state)
      : keeper.reachable === false && keeper.delivery_state === "not_enabled" ? "not enabled"
      : keeper.reachable === false && keeper.delivery_state === "catch_up_only" ? "catch-up only"
      : keeper.reachable === false ? "unreachable"
      : keeper.reachable === true ? "reachable"
      : "unknown";
    if (state === "busy" || state === "working") return { tone: "is-working", label: "working", server: Boolean(server) };
    if (state === "held") {
      var reason = server && server.hold_reason ? String(server.hold_reason).replace(/_/g, " ") : "";
      return { tone: "is-held", label: reason ? "held: " + reason : "held", server: Boolean(server) };
    }
    if (state === "paused") return { tone: "is-held", label: "paused", server: Boolean(server) };
    if (state === "not enabled" || state === "catch-up only" || state === "unreachable") {
      return { tone: "is-held", label: state, server: Boolean(server) };
    }
    if (state === "idle" || state === "reachable") return { tone: "is-live", label: "", server: Boolean(server) };
    return { tone: "is-unknown", label: state && state !== "unknown" ? state : "", server: Boolean(server) };
  }

  function orbitMeta(orbit) {
    var count = plural(orbit.rooms.length, "room", "rooms");
    if (!orbit.alias) return count;
    var state = keeperStateInfo(orbit.keeper);
    var parts = [];
    if (state.label) parts.push(state.label);
    var harness = orbit.keeper ? str(orbit.keeper.harness) : "";
    if (harness) parts.push(harness);
    parts.push(count);
    return parts.join(" · ");
  }

  function orbitMark(orbit) {
    var state = keeperStateInfo(orbit.keeper);
    var mark = el("span", "orbit-mark " + state.tone + (state.server ? " is-server" : ""));
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  function isWorldMode() {
    return Boolean(data && data.world && typeof data.world.world_id === "string");
  }

  function cameraKey(cam) {
    if (!cam || !cam.initialized) return "";
    return cam.worldId + ":" + cam.x.toFixed(1) + ":" + cam.y.toFixed(1) + ":" + cam.scale.toFixed(4);
  }

  function loadSavedCamera(worldId) {
    if (!worldId) return null;
    try {
      if (!Portal || typeof Portal.preference !== "function") return null;
      var raw = Portal.preference(worldCameraStorageKey(worldId));
      if (!raw) return null;
      var parts = String(raw).split(",");
      if (parts.length !== 3) return null;
      var x = Number(parts[0]), y = Number(parts[1]), scale = Number(parts[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(scale)) return null;
      return { x: x, y: y, scale: clampCameraScale(scale) };
    } catch (error) {
      return null;
    }
  }

  function flushPendingWorldCamera() {
    if (ui.cameraSaveTimer !== null && typeof root.clearTimeout === "function") {
      root.clearTimeout(ui.cameraSaveTimer);
      ui.cameraSaveTimer = null;
    }
    // Never serialize temporary selection framing coordinates; always persist the user's true camera.
    var src = ui.savedUserCamera || ui.camera;
    if (!ui.camera.initialized || !ui.camera.worldId || !src.userMoved) return;
    try {
      if (!Portal || typeof Portal.setPreference !== "function") return;
      var val = (Math.round(src.x * 100) / 100) + "," +
        (Math.round(src.y * 100) / 100) + "," +
        (Math.round(src.scale * 10000) / 10000);
      Portal.setPreference(worldCameraStorageKey(ui.camera.worldId), val);
    } catch (error) { /* ignore storage errors */ }
  }

  function captureSavedUserCamera() {
    if (!isWorldMode() || !ui.camera.initialized || ui.savedUserCamera) return;
    if (ui.cameraSaveTimer !== null) flushPendingWorldCamera();
    ui.savedUserCamera = {
      x: ui.camera.x,
      y: ui.camera.y,
      scale: ui.camera.scale,
      userMoved: Boolean(ui.camera.userMoved)
    };
  }

  function restoreSavedUserCamera() {
    if (!ui.savedUserCamera) return;
    ui.camera.x = ui.savedUserCamera.x;
    ui.camera.y = ui.savedUserCamera.y;
    ui.camera.scale = ui.savedUserCamera.scale;
    ui.camera.userMoved = ui.savedUserCamera.userMoved;
    ui.savedUserCamera = null;
  }

  function unobscuredMapRectFor(forMapMode) {
    var view = viewport();
    var top = measureTopBarBottom() + 10;
    var left = 12;
    var right = view.w - 12;
    var bottom = view.h - 14;
    if (dockEl && !dockEl.hidden && !dockEl.classList.contains("is-empty") && typeof dockEl.getBoundingClientRect === "function") {
      var dRect = dockEl.getBoundingClientRect();
      if (dRect && dRect.height > 0 && dRect.top > top + 60) {
        bottom = Math.min(bottom, dRect.top - 12);
      }
    }
    if (sheetOpen() || forMapMode) {
      var useMeasured = !ui.focusTransition && sheetEl && !sheetEl.hidden && !sheetEl.style.transform && typeof sheetEl.getBoundingClientRect === "function";
      var sRect = useMeasured ? sheetEl.getBoundingClientRect() : null;
      if (view.w >= 900) {
        var settledLeft = settledSheetRect(true).left;
        var sheetLeft = sRect && sRect.width > 0 && sRect.left > 0
          ? Math.min(sRect.left, settledLeft)
          : settledLeft;
        right = Math.min(right, sheetLeft - 14);
      } else {
        var settledTop = Math.round(view.h * 0.44);
        var sheetTop = sRect && sRect.height > 0 && sRect.top > top + 40
          ? Math.min(sRect.top, settledTop)
          : settledTop;
        bottom = Math.min(bottom, sheetTop - 12);
      }
    }
    var w = Math.max(80, right - left);
    var h = Math.max(80, bottom - top);
    return { left: left, top: top, right: left + w, bottom: top + h, w: w, h: h };
  }

  function unobscuredMapRect() {
    return unobscuredMapRectFor(false);
  }

  function selectedWorldBounds() {
    if (!isWorldMode() || !data.world) return null;
    var world = data.world;
    var byPatch = worldPatchMap(world);
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    function include(x, y, padX, padTop, padBottom) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x - padX < minX) minX = x - padX;
      if (x + padX > maxX) maxX = x + padX;
      if (y - padTop < minY) minY = y - padTop;
      if (y + padBottom > maxY) maxY = y + padBottom;
    }
    if (ui.keeperAlias && !ui.roomId) {
      var inbox = keeperInbox(ui.keeperAlias);
      var patch = (inbox && byPatch.byKey.get(inbox)) || byPatch.byAlias.get(ui.keeperAlias) || null;
      if (!patch) return null;
      // Include keeper diamond, name, inline +, and contour padding.
      include(patch.x, patch.y, 128, 52, 68);
      Object.keys(world.rooms || {}).forEach(function (rid) {
        var slot = world.rooms[rid];
        if (slot && slot.patch_key === patch.key) {
          include(slot.x, slot.y, 72, 54, 66);
        }
      });
    } else if (ui.roomId && ui.showMap) {
      var rSlot = world.rooms ? world.rooms[ui.roomId] : null;
      if (!rSlot) return null;
      include(rSlot.x, rSlot.y, 82, 58, 68);
      var ownerPatch = rSlot.patch_key ? byPatch.byKey.get(rSlot.patch_key) : null;
      if (ownerPatch && ownerPatch.kind === "keeper") {
        include(ownerPatch.x, ownerPatch.y, 112, 42, 56);
      }
    } else {
      return null;
    }
    if (!Number.isFinite(minX)) return null;
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
  }

  function syncSelectionFraming() {
    if (!isWorldMode() || !ui.camera.initialized || ui.sheetExpanded || ui.framingOverride) return;
    if (!ui.keeperAlias && !(ui.roomId && ui.showMap)) return;
    var bounds = selectedWorldBounds();
    if (!bounds) return;
    var avail = unobscuredMapRect();
    var view = viewport();
    var base = ui.savedUserCamera || ui.camera;
    var boxW = Math.max(1, bounds.maxX - bounds.minX);
    var boxH = Math.max(1, bounds.maxY - bounds.minY);
    // Start from user's baseline zoom; zoom out ONLY as needed to fit the selected region bounds.
    var scale = base.scale;
    if (boxW * scale > avail.w || boxH * scale > avail.h) {
      scale = clampCameraScale(Math.min(base.scale, avail.w / boxW, avail.h / boxH));
    }
    // Minimal pan from baseline camera so the entire bounding box sits inside the unobscured rect.
    var tl = worldToScreen(bounds.minX, bounds.minY, { x: base.x, y: base.y, scale: scale }, view.w, view.h);
    var br = worldToScreen(bounds.maxX, bounds.maxY, { x: base.x, y: base.y, scale: scale }, view.w, view.h);
    var dx = 0;
    var dy = 0;
    if (br.x - tl.x > avail.w) {
      dx = (avail.left + avail.w / 2) - (tl.x + br.x) / 2;
    } else if (tl.x < avail.left) {
      dx = avail.left - tl.x;
    } else if (br.x > avail.right) {
      dx = avail.right - br.x;
    }
    if (br.y - tl.y > avail.h) {
      dy = (avail.top + avail.h / 2) - (tl.y + br.y) / 2;
    } else if (tl.y < avail.top) {
      dy = avail.top - tl.y;
    } else if (br.y > avail.bottom) {
      dy = avail.bottom - br.y;
    }
    ui.camera.x = base.x - dx / scale;
    ui.camera.y = base.y - dy / scale;
    ui.camera.scale = scale;
    syncCameraControls(false);
  }

  function persistWorldCamera(immediate) {
    if (!ui.camera.initialized || !ui.camera.worldId) return;
    if (ui.cameraSaveTimer !== null && typeof root.clearTimeout === "function") {
      root.clearTimeout(ui.cameraSaveTimer);
      ui.cameraSaveTimer = null;
    }
    if (immediate || typeof root.setTimeout !== "function") flushPendingWorldCamera();
    else ui.cameraSaveTimer = root.setTimeout(flushPendingWorldCamera, 120);
  }
  root.addEventListener?.("pagehide", flushPendingWorldCamera);
  root.addEventListener?.("beforeunload", flushPendingWorldCamera);
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", function () {
      if (doc.visibilityState === "hidden" && ui.cameraSaveTimer !== null) flushPendingWorldCamera();
    });
  }

  function safeWorldArea(area) {
    var view = viewport();
    var base = area || fleetArea();
    var top = Math.max(58, Number(base.y) || 64);
    var bottom = Math.min(view.h - 14, top + Math.max(120, Number(base.h) || (view.h - top)));
    var measuredBottomOverlay = false;
    if (dockEl && !dockEl.hidden && !dockEl.classList.contains("is-empty") && typeof dockEl.getBoundingClientRect === "function") {
      var dRect = dockEl.getBoundingClientRect();
      if (dRect && dRect.height > 0 && dRect.top > top + 80) {
        bottom = Math.min(bottom, dRect.top - 12);
        measuredBottomOverlay = true;
      }
    }
    if (cameraControlsEl && !cameraControlsEl.hidden && typeof cameraControlsEl.getBoundingClientRect === "function") {
      var cRect = cameraControlsEl.getBoundingClientRect();
      if (cRect && cRect.height > 0 && cRect.top > top + 80 && view.w < 640) {
        bottom = Math.min(bottom, cRect.top - 12);
        measuredBottomOverlay = true;
      }
    }
    if (!measuredBottomOverlay && view.w < 640) {
      var fallbackReserve = list(data.needs).length > 0 ? 156 : 72;
      bottom = Math.min(bottom, view.h - fallbackReserve);
    }
    return {
      x: Number(base.x) || 0,
      y: top,
      w: Math.max(200, Number(base.w) || view.w),
      h: Math.max(160, bottom - top)
    };
  }

  function ensureWorldCamera(area) {
    if (!isWorldMode()) return;
    var world = data.world;
    if (ui.camera.initialized && ui.camera.worldId === world.world_id) return;
    ui.savedUserCamera = null;
    ui.framingOverride = false;
    var view = viewport();
    var safe = safeWorldArea(area);
    var saved = loadSavedCamera(world.world_id);
    if (saved) {
      ui.camera.worldId = world.world_id;
      ui.camera.x = saved.x;
      ui.camera.y = saved.y;
      ui.camera.scale = saved.scale;
      ui.camera.initialized = true;
      ui.camera.userMoved = true;
    } else {
      var fitted = fitWorldCamera(world, safe, view.w, view.h);
      ui.camera.worldId = world.world_id;
      ui.camera.x = fitted.x;
      ui.camera.y = fitted.y;
      ui.camera.scale = fitted.scale;
      ui.camera.initialized = true;
      ui.camera.userMoved = false;
    }
  }

  function syncCameraControls(hasEmptyState) {
    if (body && body.classList) {
      var activeWorld = isWorldMode() && ui.camera.initialized;
      body.classList.toggle("is-zoom-overview", activeWorld && ui.camera.scale < 0.62);
      body.classList.toggle("is-zoom-far", activeWorld && ui.camera.scale < 0.46);
    }
    if (!cameraControlsEl) return;
    var show = isWorldMode() && ui.loaded && !hasEmptyState && (!ui.roomId || ui.showMap);
    cameraControlsEl.hidden = !show;
    if (show && cameraZoomReadout && ui.camera.initialized) {
      cameraZoomReadout.textContent = Math.round(ui.camera.scale * 100) + "%";
    }
  }

  function closeOverlapChooser() {
    ui.overlapOpen = false;
    if (!overlapChooserEl) return;
    overlapChooserEl.hidden = true;
    overlapChooserEl.textContent = "";
  }

  function openOverlapChooser(rooms, clientX, clientY) {
    if (!overlapChooserEl) return;
    overlapChooserEl.textContent = "";
    overlapChooserEl.appendChild(el("div", "overlap-chooser-title", "Choose room"));
    rooms.forEach(function (room) {
      var btn = el("button", "overlap-chooser-btn");
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.appendChild(el("span", "", str(room.name) || "room"));
      btn.appendChild(el("span", "overlap-chooser-owner", room.keeper ? room.keeper : "No keeper"));
      btn.addEventListener("click", function (ev) {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        closeOverlapChooser();
        openRoom(room.id);
      });
      overlapChooserEl.appendChild(btn);
    });
    var zoomBtn = el("button", "overlap-chooser-btn");
    zoomBtn.type = "button";
    zoomBtn.setAttribute("role", "menuitem");
    zoomBtn.appendChild(el("span", "", "Zoom in here"));
    zoomBtn.addEventListener("click", function (ev) {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      closeOverlapChooser();
      zoomCameraByFactor(1.45, clientX, clientY, true);
    });
    overlapChooserEl.appendChild(zoomBtn);
    var view = viewport();
    var left = Math.max(12, Math.min(view.w - 220, Math.round(clientX) + 10));
    var top = Math.max(56, Math.min(view.h - 180, Math.round(clientY) + 10));
    overlapChooserEl.style.left = px(left);
    overlapChooserEl.style.top = px(top);
    overlapChooserEl.hidden = false;
    ui.overlapOpen = true;
    var first = overlapChooserEl.querySelector("button");
    if (first && typeof first.focus === "function") first.focus();
  }

  function applyCameraChange(immediatePersist) {
    if (!isWorldMode() || !ui.camera.initialized) return;
    closeOverlapChooser();
    // Explicit user camera manipulation overrides temporary selection framing and becomes the new saved camera.
    if (ui.keeperAlias || (ui.roomId && ui.showMap)) {
      ui.framingOverride = true;
      ui.savedUserCamera = null;
    }
    ui.camera.userMoved = true;
    persistWorldCamera(Boolean(immediatePersist));
    if (ui.fleetArea) {
      renderStage(ui.fleetArea);
      renderEdges();
      syncTrafficMotion();
      try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
    } else {
      render();
    }
  }

  function fitCameraNow() {
    if (!isWorldMode()) return;
    var view = viewport();
    var safe = safeWorldArea(ui.fleetArea || fleetArea());
    var fitted = fitWorldCamera(data.world, safe, view.w, view.h);
    ui.camera.x = fitted.x;
    ui.camera.y = fitted.y;
    ui.camera.scale = fitted.scale;
    ui.camera.initialized = true;
    applyCameraChange(true);
  }

  function panCameraToWorldPoint(wx, wy, immediatePersist) {
    if (!isWorldMode() || !ui.camera.initialized) return;
    if (!Number.isFinite(wx) || !Number.isFinite(wy)) return;
    var view = viewport();
    var safe = safeWorldArea(ui.fleetArea || fleetArea());
    var targetScreenX = safe.x + safe.w / 2;
    var targetScreenY = safe.y + safe.h / 2;
    ui.camera.x = wx - (targetScreenX - view.w / 2) / ui.camera.scale;
    ui.camera.y = wy - (targetScreenY - view.h / 2) / ui.camera.scale;
    applyCameraChange(Boolean(immediatePersist));
  }

  function ensureTargetInSafeViewport(wx, wy) {
    if (ui.suppressFocusPan || !isWorldMode() || !ui.camera.initialized || !Number.isFinite(wx) || !Number.isFinite(wy)) return;
    var view = viewport();
    var safe = safeWorldArea(ui.fleetArea || fleetArea());
    var pt = worldToScreen(wx, wy, ui.camera, view.w, view.h);
    var pad = 28;
    if (pt.x < safe.x + pad || pt.x > safe.x + safe.w - pad ||
        pt.y < safe.y + pad || pt.y > safe.y + safe.h - pad) {
      panCameraToWorldPoint(wx, wy, false);
    }
  }

  function zoomCameraByFactor(factor, clientX, clientY, immediatePersist) {
    if (!isWorldMode() || !ui.camera.initialized) return;
    var view = viewport();
    var area = ui.fleetArea || fleetArea();
    var ax = typeof clientX === "number" && Number.isFinite(clientX) ? clientX : area.x + area.w / 2;
    var ay = typeof clientY === "number" && Number.isFinite(clientY) ? clientY : area.y + area.h / 2;
    var next = zoomCameraAt(ui.camera, ui.camera.scale * factor, ax, ay, view.w, view.h);
    ui.camera.x = next.x;
    ui.camera.y = next.y;
    ui.camera.scale = next.scale;
    applyCameraChange(immediatePersist);
  }

  function computeFleetPan() {
    if (isWorldMode()) return 0;
    var view = viewport();
    if (ui.roomId && ui.showMap && view.w >= 900) {
      var point = ui.fleetPositions?.rooms.get(ui.roomId);
      return point ? Math.min(0, Math.round(view.w - sheetWidth() - 136 - point.x)) : 0;
    }
    if (!ui.keeperAlias || ui.roomId || view.w < 900 || !ui.layout) return 0;
    var selected = null;
    for (var i = 0; i < ui.layout.orbits.length; i++) {
      if (ui.layout.orbits[i].alias === ui.keeperAlias) { selected = ui.layout.orbits[i]; break; }
    }
    if (!selected) return 0;
    var sheetW = Math.min(460, Math.max(0, view.w - 32));
    var safeRight = view.w - sheetW - 16 - 24;
    if (selected.right <= safeRight) return 0;
    var needed = selected.right - safeRight;
    var maxShift = Math.max(0, selected.left - 16);
    return -Math.round(Math.min(needed, maxShift));
  }

  var START_HOVER_OPEN_MS = 110;
  var START_HOVER_CLOSE_MS = 180;

  function clearStartHoverOpenTimer() {
    if (ui.startHoverOpenTimer) {
      clearTimeout(ui.startHoverOpenTimer);
      ui.startHoverOpenTimer = null;
    }
    ui.startHoverOpenTarget = null;
  }

  function clearStartHoverCloseTimer() {
    if (ui.startHoverCloseTimer) {
      clearTimeout(ui.startHoverCloseTimer);
      ui.startHoverCloseTimer = null;
    }
  }

  function orbitHasPendingStart(orbitKey) {
    var found = false;
    ui.startingSlots.forEach(function (slot) {
      if ((slot.keeper || UNASSIGNED) === orbitKey) found = true;
    });
    return found;
  }

  function isOrbitStartOpen(orbitKey, collapsible) {
    if (!collapsible) return true;
    if (ui.startRoom && ui.startRoom.orbitKey === orbitKey) return true;
    if (orbitHasPendingStart(orbitKey)) return true;
    return ui.hoveredStartOrbit === orbitKey;
  }

  function syncStartOpenClasses() {
    var kids = stageEl.children || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (!child || typeof child.getAttribute !== "function") continue;
      var orbitKey = child.getAttribute("data-orbit");
      if (!orbitKey || !child.classList || typeof child.classList.toggle !== "function") continue;
      var collapsible = typeof child.classList.contains === "function" && child.classList.contains("is-start-collapsible");
      if (!collapsible) continue;
      var open = isOrbitStartOpen(orbitKey, true);
      child.classList.toggle("is-start-open", open);
      if (ui.fleetPositions && ui.fleetPositions.orbitOpen) {
        var focused = typeof child.matches === "function" && child.matches(":focus-within");
        ui.fleetPositions.orbitOpen.set(orbitKey, open || focused);
      }
    }
  }

  function syncFleetSelectionAndPan() {
    ui.fleetPanX = computeFleetPan();
    stageEl.style.setProperty("--fleet-pan-x", px(ui.fleetPanX));
    var wide = viewport().w >= 900;
    var kids = stageEl.children || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (!child || typeof child.getAttribute !== "function") continue;
      var alias = child.getAttribute("data-orbit");
      if (alias && child.classList && typeof child.classList.toggle === "function") {
        child.classList.toggle("is-selected", Boolean(ui.keeperAlias) && alias === ui.keeperAlias);
      }
      var panLeft = child.getAttribute("data-pan-left");
      if (panLeft !== null) {
        var left = Number(panLeft) || 0;
        var width = Number(child.offsetWidth) || (child.classList?.contains?.("keeper-plus") ? 44 : 110);
        child.inert = wide && ui.fleetPanX < 0 && left + width + ui.fleetPanX <= 0;
      }
    }
    ui.fleetPositions?.rooms.forEach(function (_, id) {
      var button = keyed.get("room:" + id);
      if (button) button.setAttribute("aria-current", String(ui.roomId === id));
    });
    syncStartOpenClasses();
  }

  function canStartRooms() {
    return actionAvailable("room.start") && Boolean(portal && typeof portal.loadFolders === "function");
  }

  function pruneStartingSlots() {
    var now = Date.now();
    ui.startingSlots.forEach(function (slot, roomId) {
      if (data.rooms.has(roomId) || now - slot.startedAt > 15000) ui.startingSlots.delete(roomId);
    });
  }

  function stageSignature(area, orbits, attentionRooms) {
    if (ui.archiveOpen || ui.keeperOpen || ui.startRoom) return null;
    var worldMode = isWorldMode();
    return JSON.stringify([
      ui.phase, ui.detail, ui.loaded, area.w, area.h,
      worldMode ? [
        data.world.world_id,
        data.world.layout_version,
        data.world.topology_revision,
        cameraKey(ui.camera),
        ui.trafficPackets.length,
        ui.trafficOpen ? ui.trafficInspectId : null
      ] : null,
      list(data.needs).map(function (n) {
        return n && [n.room_id, n.kind, n.informational];
      }),
      actionAvailable("keeper.assign"),
      canStartRooms(),
      supportsFineHover(),
      Array.from(ui.startingSlots.keys()),
      list(data.archived_rooms).length,
      typeof Portal.keeperOpenMenu === "function" ? Boolean(Portal.keeperOpenMenu(data)) : false,
      list(data.actions),
      orbits.map(function (o) {
        return [
          o.alias,
          o.keeper,
          o.rooms.map(function (r) {
            return [r, attentionRooms.has(r.id)];
          })
        ];
      })
    ]);
  }

  function prefersReducedMotion() {
    try {
      return Boolean(typeof root.matchMedia === "function" && root.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (error) {
      return false;
    }
  }

  function supportsFineHover() {
    try {
      if (typeof root.matchMedia !== "function") return true;
      if (root.matchMedia("(hover: none)").matches || root.matchMedia("(pointer: coarse)").matches) return false;
      var fineHover = root.matchMedia("(hover: hover) and (pointer: fine)");
      if (fineHover && fineHover.matches) return true;
      return !root.matchMedia("(hover: none), (pointer: coarse)").matches;
    } catch (error) {
      return true;
    }
  }

  /**
   * Preserves the settled order of existing rooms on an orbit and appends newly
   * added rooms at the end (right before the + slot) so adding or removing a
   * room never reshuffles existing orbs.
   */
  function orderOrbitItems(orbitId, rooms, pendingHere) {
    var byId = new Map();
    var incomingOrder = [];
    rooms.forEach(function (room) {
      byId.set(room.id, { kind: "room", id: room.id, room: room });
      incomingOrder.push(room.id);
    });
    pendingHere.forEach(function (slot) {
      if (!byId.has(slot.roomId)) {
        byId.set(slot.roomId, { kind: "pending", id: slot.roomId, slot: slot });
        incomingOrder.push(slot.roomId);
      }
    });
    var prevOrder = ui.orbitRoomOrder.get(orbitId) || [];
    var orderedIds = [];
    var seen = new Set();
    prevOrder.forEach(function (id) {
      if (byId.has(id) && !seen.has(id)) {
        orderedIds.push(id);
        seen.add(id);
      }
    });
    incomingOrder.forEach(function (id) {
      if (!seen.has(id)) {
        orderedIds.push(id);
        seen.add(id);
      }
    });
    return {
      orderedIds: orderedIds,
      items: orderedIds.map(function (id) { return byId.get(id); })
    };
  }

  function cancelPendingGlide() {
    if (typeof ui.cancelGlide === "function") {
      var fn = ui.cancelGlide;
      ui.cancelGlide = null;
      fn();
    }
  }

  function releaseGlides(nodes) {
    cancelPendingGlide();
    if (!nodes.length) return;
    if (typeof stageEl.offsetWidth === "number") void stageEl.offsetWidth;
    var released = false;
    var frame = null;
    var timer = null;
    var release = function () {
      if (released) return;
      released = true;
      ui.cancelGlide = null;
      if (timer !== null && typeof root.clearTimeout === "function") root.clearTimeout(timer);
      if (frame !== null && typeof root.cancelAnimationFrame === "function") root.cancelAnimationFrame(frame);
      nodes.forEach(function (node) {
        node.classList.remove("is-glide-prep");
        node.style.removeProperty("--glide-x");
        node.style.removeProperty("--glide-y");
      });
    };
    ui.cancelGlide = function () {
      if (timer !== null && typeof root.clearTimeout === "function") root.clearTimeout(timer);
      if (frame !== null && typeof root.cancelAnimationFrame === "function") root.cancelAnimationFrame(frame);
    };
    if (typeof root.requestAnimationFrame === "function") {
      frame = root.requestAnimationFrame(release);
      if (released) frame = null;
      if (!released && typeof root.setTimeout === "function") timer = root.setTimeout(release, 32);
    } else {
      release();
    }
  }

  function renderStage(area) {
    ui.stageRenderCount += 1;
    var rooms = roomsList();
    var keepers = keepersList();
    var startable = canStartRooms();
    pruneStartingSlots();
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
    } else if (rooms.length === 0 && keepers.length === 0 && !startable) {
      emptyTitle = "No rooms yet.";
      emptyDetail = "Rooms appear here when an agent joins one.";
    } else if (rooms.length > 0 && keepers.length === 0 && !startable && rooms.every(isEmptyUnassignedRoom)) {
      emptyTitle = "No active rooms on map.";
      emptyDetail = "Empty keeper-free rooms are available in Find room and the Sessions tray.";
    }
    stageEmpty.hidden = !emptyTitle;
    stageEmptyTitle.textContent = emptyTitle;
    stageEmptyDetail.textContent = emptyDetail;
    var worldMode = isWorldMode();
    body.classList.toggle("has-world", worldMode);
    if (worldMode) ensureWorldCamera(area);
    syncCameraControls(Boolean(emptyTitle));
    stageEl.inert = Boolean(ui.roomId && !body.classList.contains("map-open"));
    fleetOverlaysEl.inert = Boolean(ui.roomId && !body.classList.contains("map-open")) && !ui.startRoom;
    if (emptyTitle && (ui.phase === "no_token" || ui.phase === "failed" || !ui.loaded)) {
      stageEl.textContent = "";
      fleetOverlaysEl.textContent = "";
      fleetOverlaysEl.hidden = true;
      ui.layout = null;
      ui.orbitRoomOrder = new Map();
      ui.fleetPositions = null;
      cancelPendingGlide();
      ui.lastStageSig = "";
      ui.fleetPanX = 0;
      stageEl.style.setProperty("--fleet-pan-x", "0px");
      return;
    }

    // While Focus covers the map and no fleet overlay is open, the stage DOM is inert and hidden;
    // skip full 20-room/70-worker signature serialization and DOM teardown until returning to Map.
    if (ui.roomId && !ui.showMap && !ui.startRoom && !ui.archiveOpen && !ui.keeperOpen &&
        ui.layout && (stageEl.children || []).length > 0) {
      retainKeys(stageEl);
      retainKeys(fleetOverlaysEl);
      fleetOverlaysEl.classList.toggle("has-start-panel", false);
      fleetOverlaysEl.hidden = true;
      return;
    }
    var orbits = fleetOrbits(rooms, keepers);
    var prior = Array.from(ui.orbitRoomOrder.keys());
    var ranks = new Map(prior.map(function (id, index) { return [id, index]; }));
    orbits.sort(function (a, b) { return (ranks.get(a.id) ?? prior.length) - (ranks.get(b.id) ?? prior.length); });
    if (orbits.length === 0 && startable) {
      orbits.push({ id: UNASSIGNED, alias: null, keeper: null, rooms: [] });
    }
    var draggable = actionAvailable("keeper.assign");
    // A hold can belong to a worker that has not joined yet. A long tool can still look busy in the roster.
    var attentionRooms = new Set(list(data.needs).filter(function (need) {
      return need && need.room_id && (need.kind === "held_worker" || need.kind === "long_tool" || need.kind === "model_silence" || need.kind === "queued_input" || need.kind === "held_delivery");
    }).map(function (need) { return need.room_id; }));
    var sig = stageSignature(area, orbits, attentionRooms);
    if (sig !== null && sig === ui.lastStageSig && ui.layout && (stageEl.children || []).length > 0) {
      retainKeys(stageEl);
      retainKeys(fleetOverlaysEl);
      fleetOverlaysEl.classList.toggle("has-start-panel", Boolean(ui.startRoom));
      fleetOverlaysEl.hidden = fleetOverlaysEl.children.length === 0 || (Boolean(ui.roomId && !ui.showMap) && !ui.startRoom);
      syncFleetSelectionAndPan();
      return;
    }

    var archiveScroll = ui.archiveOpen && ui.archivePanelEl ? (ui.archivePanelEl.scrollTop || 0) : 0;
    var keeperScroll = ui.keeperOpen && ui.keeperPanelEl ? (ui.keeperPanelEl.scrollTop || 0) : 0;
    var startScroll = ui.startRoom && ui.startRoomPanelEl ? (ui.startRoomPanelEl.scrollTop || 0) : 0;
    if (ui.fleetPositions && ui.fleetPositions.orbitOpen) {
      var prevKids = stageEl.children || [];
      for (var pki = 0; pki < prevKids.length; pki++) {
        var pk = prevKids[pki];
        if (!pk || typeof pk.getAttribute !== "function") continue;
        var pOrbit = pk.getAttribute("data-orbit");
        if (!pOrbit) continue;
        var pColl = Boolean(pk.classList && typeof pk.classList.contains === "function" && pk.classList.contains("is-start-collapsible"));
        var pOpen = !pColl ||
          Boolean(pk.classList && typeof pk.classList.contains === "function" && pk.classList.contains("is-start-open")) ||
          Boolean(typeof pk.matches === "function" && pk.matches(":focus-within"));
        ui.fleetPositions.orbitOpen.set(pOrbit, pOpen);
      }
    }
    ui.archivePanelEl = null;
    ui.keeperPanelEl = null;
    ui.startRoomPanelEl = null;
    stageEl.textContent = "";
    fleetOverlaysEl.textContent = "";
    fleetOverlaysEl.hidden = true;
    ui.layout = null;

    var startingByOrbit = new Map();
    ui.startingSlots.forEach(function (slot) {
      var k = slot.keeper || UNASSIGNED;
      if (!startingByOrbit.has(k)) startingByOrbit.set(k, []);
      startingByOrbit.get(k).push(slot);
    });
    var nextOrbitRoomOrder = new Map();
    var orderedByOrbit = orbits.map(function (orbit) {
      var orbitKey = orbit.alias || UNASSIGNED;
      var ordered = orderOrbitItems(orbit.id, orbit.rooms, startingByOrbit.get(orbitKey) || []);
      nextOrbitRoomOrder.set(orbit.id, ordered.orderedIds);
      return ordered.items;
    });
    ui.orbitRoomOrder = nextOrbitRoomOrder;

    var view = viewport();
    var activeCamKey = worldMode ? cameraKey(ui.camera) : "";
    var layout = worldMode
      ? computeWorldFleetLayout(orbits, orderedByOrbit, data.world, ui.camera, area, view.w, view.h, startable)
      : computeFleetLayout(orbits.map(function (orbit, index) {
          return {
            id: orbit.id, count: orderedByOrbit[index].length, hasStartSlot: startable,
            isKeeper: Boolean(orbit.alias), label: orbit.alias || "No keeper"
          };
        }), area.w, area.h);
    ui.regionGroups = worldMode ? (layout.regionGroups || []) : [];
    var stageAllCapRects = [];
    var stageRegionGeoms = [];
    if (worldMode) {
      var stageCapHalfW = Math.max(26, layout.orbD / 2 + 4);
      var stageCapTopPad = Math.max(26, layout.orbD / 2 + 4);
      var stageCapBotPad = Math.max(40, layout.orbD / 2 + 22);
      layout.orbits.forEach(function (oPos) {
        (oPos.rooms || []).forEach(function (rPt) {
          var rx = area.x + rPt.x;
          var ry = area.y + rPt.y;
          stageAllCapRects.push({ left: rx - stageCapHalfW, top: ry - stageCapTopPad, right: rx + stageCapHalfW, bottom: ry + stageCapBotPad });
        });
      });
      if (ui.regionGroups.length) {
        stageRegionGeoms = computeRegionsGeometry(ui.regionGroups, regionContourCache);
      }
    }
    // Stagger groups only in legacy auto-layout mode (world mode uses persistent coordinates).
    if (!worldMode && layout.orbits.length > 1 && view.w >= 900) {
      layout.orbits.forEach(function (orbit, index) {
        var margin = orbit.r + layout.orbD / 2 + 50;
        var slack = Math.min(orbit.y, area.h - orbit.y) - margin;
        if (slack <= 0 || layout.orbits.some(function (other) {
          return other !== orbit && Math.abs(orbit.x - other.x) < orbit.r + other.r + layout.orbD;
        })) return;
        var dy = Math.min(65, slack * .66) * (index % 2 ? 1 : -.85);
        orbit.y += dy;
        var points = new Set(orbit.rooms.concat(orbit.restRooms || [], orbit.startSlot || []));
        points.forEach(function (point) { point.y += dy; });
      });
    }
    var prevPositions = ui.fleetPositions;
    var allowGlide = Boolean(
      prevPositions &&
      Math.abs(prevPositions.w - area.w) < 1 &&
      Math.abs(prevPositions.h - area.h) < 1 &&
      (!worldMode || prevPositions.camKey === activeCamKey) &&
      view.w >= 900 &&
      !prefersReducedMotion()
    );
    var nextPositions = { w: area.w, h: area.h, camKey: activeCamKey, rooms: new Map(), startSlots: new Map(), orbitOpen: new Map() };
    var gliding = [];
    var prepGlide = function (node, from, toX, toY) {
      if (!allowGlide || !from) return;
      var dx = from.x - toX;
      var dy = from.y - toY;
      if (Math.hypot(dx, dy) <= 0.5) return;
      node.classList.add("is-glide-prep");
      node.style.setProperty("--glide-x", px(dx));
      node.style.setProperty("--glide-y", px(dy));
      gliding.push(node);
    };
    ui.layout = { orbits: [], rooms: new Map() };
    orbits.forEach(function (orbit, index) {
      var pos = layout.orbits[index];
      var x = area.x + pos.x;
      var y = area.y + pos.y;
      var orbHalf = layout.orbD / 2;
      var leftBound = x - pos.r - 8;
      var rightBound = x + pos.r + 8;
      for (var ri = 0; ri < pos.rooms.length; ri++) {
        var rSpot = pos.rooms[ri];
        leftBound = Math.min(leftBound, area.x + rSpot.x - orbHalf - 8);
        rightBound = Math.max(rightBound, area.x + rSpot.x + orbHalf + 8);
      }
      if (pos.startSlot) {
        var slotHalf = startSlotDiameter(layout.orbD) / 2;
        leftBound = Math.min(leftBound, area.x + pos.startSlot.x - slotHalf - 8);
        rightBound = Math.max(rightBound, area.x + pos.startSlot.x + slotHalf + 8);
      }
      ui.layout.orbits.push({
        alias: orbit.alias,
        inbox: orbit.keeper && orbit.keeper.inbox ? orbit.keeper.inbox : null,
        x: x, y: y, r: pos.r, left: leftBound, right: rightBound
      });
      var orbitKey = orbit.alias || UNASSIGNED;
      var orderedItems = orderedByOrbit[index];
      var collapsible = Boolean(startable && orderedItems.length > 0 && pos.startSlot && supportsFineHover());
      var startOpen = isOrbitStartOpen(orbitKey, collapsible);
      nextPositions.orbitOpen.set(orbitKey, startOpen);
      var group = el("section", "orbit-group" +
        (orbit.alias ? " is-keeper" : " is-unassigned") +
        (orbit.keeper && orbit.keeper.reachable === false ? " is-offline" : "") +
        (orbit.alias && orbit.alias === ui.keeperAlias ? " is-selected" : "") +
        (collapsible ? " is-start-collapsible" : "") +
        (collapsible && startOpen ? " is-start-open" : ""));
      group.setAttribute("data-orbit", orbitKey);
      if (worldMode && pos.color) group.style.setProperty("--patch-tone", pos.color);
      if (orbit.keeper && orbit.keeper.inbox) group.setAttribute("data-keeper-inbox", orbit.keeper.inbox);
      group.setAttribute("aria-label", orbit.alias ? "Keeper " + orbit.alias : "Rooms with no keeper");
      if (collapsible) {
        group.addEventListener("pointerenter", function (event) {
          if (event && event.pointerType === "touch") return;
          if (ui.dragging || viewport().w < 900) return;
          if (ui.hoveredStartOrbit === orbitKey) {
            clearStartHoverCloseTimer();
            clearStartHoverOpenTimer();
            return;
          }
          clearStartHoverOpenTimer();
          ui.startHoverOpenTarget = orbitKey;
          ui.startHoverOpenTimer = setTimeout(function () {
            ui.startHoverOpenTimer = null;
            ui.startHoverOpenTarget = null;
            if (ui.dragging || viewport().w < 900) return;
            clearStartHoverCloseTimer();
            ui.hoveredStartOrbit = orbitKey;
            syncStartOpenClasses();
          }, START_HOVER_OPEN_MS);
        });
        group.addEventListener("pointerleave", function (event) {
          if (event && event.pointerType === "touch") return;
          if (ui.startHoverOpenTarget === orbitKey) clearStartHoverOpenTimer();
          if (ui.hoveredStartOrbit !== orbitKey) return;
          clearStartHoverCloseTimer();
          ui.startHoverCloseTimer = setTimeout(function () {
            ui.startHoverCloseTimer = null;
            if (ui.hoveredStartOrbit === orbitKey) {
              ui.hoveredStartOrbit = null;
              syncStartOpenClasses();
            }
          }, START_HOVER_CLOSE_MS);
        });
      }
      place(group, x - pos.r, y - pos.r);
      group.style.setProperty("width", px(pos.r * 2));
      group.style.setProperty("height", px(pos.r * 2));
      var ring = el("span", "orbit-ring");
      ring.setAttribute("aria-hidden", "true");
      if (orbit.alias) {
        ring.title = orbit.alias + " · " + orbitMeta(orbit);
        keep(ring, "orbit-ring:" + orbit.alias);
        wireManagement(ring, { kind: "keeper", id: orbit.alias, label: orbit.alias }, "orbit:" + orbit.alias);
        ring.addEventListener("click", function () {
          if (ui.dragging) return;
          openKeeper(orbit.alias);
        });
      }
      group.appendChild(ring);

      var labelText = orbit.alias || "No keeper";
      var isCentered = worldMode ? true : Boolean(pos.isCentered);
      var isCompact = isCentered && !worldMode && Boolean(pos.centerCompact);
      var label;
      if (orbit.alias) {
        label = el("button", "orbit-label" + (isCentered ? " is-centered" : "") + (isCompact ? " is-compact" : ""));
        label.type = "button";
        label.title = orbit.alias + " · " + orbitMeta(orbit);
        label.setAttribute("aria-label", "Keeper " + orbit.alias + ", " + orbitMeta(orbit) + ". Open keeper view");
        label.addEventListener("click", function () { openKeeper(orbit.alias); });
        keep(label, "orbit:" + orbit.alias);
        if (orbit.keeper?.inbox) label.setAttribute("data-keeper-inbox", orbit.keeper.inbox);
        wireManagement(label, { kind: "keeper", id: orbit.alias, label: orbit.alias });
        if (worldMode) {
          (function (wx, wy, node) {
            node.addEventListener("focus", function () {
              if (typeof node.matches === "function") {
                try { if (!node.matches(":focus-visible")) return; } catch (e) { /* ignore */ }
              }
              ensureTargetInSafeViewport(wx, wy);
            });
          })(pos.wx, pos.wy, label);
        } else {
          label.appendChild(orbitMark(orbit));
        }
      } else {
        label = el("div", "orbit-label" + (isCentered ? " is-centered" : "") + (isCompact ? " is-compact" : ""));
        label.title = "No keeper · " + orbitMeta(orbit);
      }
      label.style.setProperty("--caption-top", px(pos.r + pos.captionTop));
      label.style.setProperty("--caption-w", px(pos.captionWidth));
      label.style.setProperty("--center-w", px(pos.centerWidth));
      label.style.setProperty("--center-y", px(pos.r + (pos.centerY || 0)));
      label.appendChild(el("span", "orbit-title", labelText));

      if (worldMode) {
        var myGroupKey = (orbit.keeper && orbit.keeper.inbox) || orbit.id;
        var myGeom = null;
        for (var gi = 0; gi < stageRegionGeoms.length; gi++) {
          if (stageRegionGeoms[gi] && stageRegionGeoms[gi].key === myGroupKey) { myGeom = stageRegionGeoms[gi]; break; }
        }
        function pointInsideContourWithMargin(wx, wy, segs, minDistWorld) {
          var crossings = 0;
          var minDistSq = Infinity;
          for (var si = 0; si < segs.length; si++) {
            var s = segs[si];
            var x1 = s[0], y1 = s[1], x2 = s[2], y2 = s[3];
            if (((y1 > wy) !== (y2 > wy))) {
              var xInt = x1 + ((wy - y1) * (x2 - x1)) / (y2 - y1);
              if (wx < xInt) crossings += 1;
            }
            var dx = x2 - x1, dy = y2 - y1;
            var lenSq = dx * dx + dy * dy;
            var t = lenSq > 0 ? Math.max(0, Math.min(1, ((wx - x1) * dx + (wy - y1) * dy) / lenSq)) : 0;
            var pxDist = wx - (x1 + t * dx);
            var pyDist = wy - (y1 + t * dy);
            var dSq = pxDist * pxDist + pyDist * pyDist;
            if (dSq < minDistSq) minDistSq = dSq;
          }
          return (crossings % 2 === 1) && minDistSq >= minDistWorld * minDistWorld;
        }
        function joinedControlFits() {
          if (!startable) return false;
          if (ui.camera.scale < 0.46) return false;
          var compactZoom = ui.camera.scale < 0.62;
          var fontPx = compactZoom ? 11 : 12.5;
          var textW = Math.min(132, Math.max(36, str(labelText).length * (fontPx * 0.62)));
          var pillW = textW + 18 + (compactZoom ? 22 : 24);
          var pillH = compactZoom ? 22 : 26;
          var pillTop = orbit.alias ? (y + (compactZoom ? 11 : 13)) : (y - pillH / 2);
          var pillRect = {
            left: x - pillW / 2 - 2,
            top: pillTop - 2,
            right: x + pillW / 2 + 2,
            bottom: pillTop + pillH + 2
          };
          for (var ri = 0; ri < stageAllCapRects.length; ri++) {
            var cr = stageAllCapRects[ri];
            if (!(pillRect.right <= cr.left || cr.right <= pillRect.left || pillRect.bottom <= cr.top || cr.bottom <= pillRect.top)) {
              return false;
            }
          }
          if (orbit.alias && myGeom && Array.isArray(myGeom.segments) && myGeom.segments.length > 0) {
            var minMarginWorld = 5 / Math.max(0.35, ui.camera.scale);
            var cxP = (pillRect.left + pillRect.right) / 2;
            var cyP = (pillRect.top + pillRect.bottom) / 2;
            var samples = [
              [pillRect.left, pillRect.top],
              [cxP, pillRect.top],
              [pillRect.right, pillRect.top],
              [pillRect.right, cyP],
              [pillRect.right, pillRect.bottom],
              [cxP, pillRect.bottom],
              [pillRect.left, pillRect.bottom],
              [pillRect.left, cyP],
              [cxP, cyP]
            ];
            for (var sp = 0; sp < samples.length; sp++) {
              var wPt = screenToWorld(samples[sp][0], samples[sp][1], ui.camera, view.w, view.h);
              if (!pointInsideContourWithMargin(wPt.x, wPt.y, myGeom.segments, minMarginWorld)) {
                return false;
              }
            }
          }
          return true;
        }
        var showJoinedStart = joinedControlFits();
        var isUnassignedAction = !orbit.alias && startable && !showJoinedStart;
        if (isUnassignedAction) {
          // Far zoom or tight cap clearance omitted the joined +: keep No keeper discoverable and
          // directly actionable via its own caption button (zero detached +; no action when unauthorized).
          var isFallbackOpen = Boolean(ui.startRoom && ui.startRoom.orbitKey === UNASSIGNED);
          label = el("button", "orbit-label is-centered is-unassigned-action" + (isFallbackOpen ? " is-open" : ""));
          label.type = "button";
          label.title = "Start room with no keeper";
          label.setAttribute("aria-label", "Rooms with no keeper. Start room with no keeper");
          label.setAttribute("aria-expanded", isFallbackOpen ? "true" : "false");
          label.setAttribute("aria-controls", "room-start-panel");
          label.setAttribute("data-orbit-start", UNASSIGNED);
          label.style.setProperty("--caption-top", px(pos.r + pos.captionTop));
          label.style.setProperty("--caption-w", px(pos.captionWidth));
          label.style.setProperty("--center-w", px(pos.centerWidth));
          label.style.setProperty("--center-y", px(pos.r + (pos.centerY || 0)));
          label.appendChild(el("span", "orbit-title", labelText));
          keep(label, "room-start:" + UNASSIGNED);
          nextPositions.startSlots.set(UNASSIGNED, { x: x, y: y });
          if (isFallbackOpen) {
            ui.startRoom.anchorX = x;
            ui.startRoom.anchorY = y;
          }
          (function (boundOrbit, fallbackX, fallbackY, btn) {
            btn.addEventListener("pointerdown", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            });
            btn.addEventListener("click", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
              if (ui.startRoom && ui.startRoom.orbitKey === UNASSIGNED) {
                dismissFleetPanel(true);
                return;
              }
              var ax = fallbackX, ay = fallbackY;
              if (typeof btn.getBoundingClientRect === "function") {
                var br = btn.getBoundingClientRect();
                if (br && (br.width > 0 || br.height > 0)) {
                  ax = br.left + br.width / 2;
                  ay = br.top + br.height / 2;
                }
              }
              openStartRoom(boundOrbit, ax, ay, "room-start:" + UNASSIGNED);
            });
          })(orbit, x, y, label);
        }
        var anchorStack = el("div", "orbit-anchor-stack" + (orbit.alias ? " is-keeper-anchor" : " is-unassigned-anchor") + (showJoinedStart ? " has-inline-start" : "") + (isUnassignedAction ? " has-actionable-caption" : ""));
        anchorStack.style.setProperty("--center-y", px(pos.r + (pos.centerY || 0)));
        if (orbit.alias) {
          var dPin = el("span", "orbit-diamond-pin");
          dPin.setAttribute("aria-hidden", "true");
          var dWrap = el("span", "region-diamond-wrap");
          dWrap.appendChild(el("span", "region-diamond"));
          dPin.appendChild(dWrap);
          dPin.addEventListener("click", function () {
            if (ui.dragging || ui.cameraPanning) return;
            openKeeper(orbit.alias);
          });
          anchorStack.appendChild(dPin);
        }
        var controlPill = el("div", "orbit-control-pill" + (showJoinedStart ? " has-inline-start" : ""));
        controlPill.appendChild(label);
        if (showJoinedStart) {
          var isInlineOpen = Boolean(ui.startRoom && ui.startRoom.orbitKey === orbitKey);
          var inlineStart = el("button", "room-start-inline" + (isInlineOpen ? " is-open" : ""));
          inlineStart.type = "button";
          inlineStart.appendChild(svgPlusIcon());
          var inlineLabel = orbit.alias ? "Start room under " + orbit.alias : "Start room with no keeper";
          if (!isInlineOpen) inlineStart.title = inlineLabel;
          inlineStart.setAttribute("aria-label", inlineLabel);
          inlineStart.setAttribute("aria-expanded", isInlineOpen ? "true" : "false");
          inlineStart.setAttribute("aria-controls", "room-start-panel");
          inlineStart.setAttribute("data-orbit-start", orbitKey);
          keep(inlineStart, "room-start:" + orbitKey);
          var inlineAnchorX = x + 36;
          var inlineAnchorY = orbit.alias ? (y + 26) : y;
          nextPositions.startSlots.set(orbitKey, { x: inlineAnchorX, y: inlineAnchorY });
          if (isInlineOpen) {
            ui.startRoom.anchorX = inlineAnchorX;
            ui.startRoom.anchorY = inlineAnchorY;
          }
          (function (boundOrbit, boundKey, fallbackX, fallbackY, btn) {
            btn.addEventListener("pointerdown", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            });
            btn.addEventListener("click", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
              if (ui.startRoom && ui.startRoom.orbitKey === boundKey) {
                dismissFleetPanel(true);
                return;
              }
              var ax = fallbackX, ay = fallbackY;
              if (typeof btn.getBoundingClientRect === "function") {
                var br = btn.getBoundingClientRect();
                if (br && (br.width > 0 || br.height > 0)) {
                  ax = br.left + br.width / 2;
                  ay = br.top + br.height / 2;
                }
              }
              openStartRoom(boundOrbit, ax, ay, "room-start:" + boundKey);
            });
          })(orbit, orbitKey, inlineAnchorX, inlineAnchorY, inlineStart);
          controlPill.appendChild(inlineStart);
        }
        anchorStack.appendChild(controlPill);
        group.appendChild(anchorStack);
      } else {
        group.appendChild(label);
      }

      var roomsUl = el("ul", "orbit-rooms");
      if (orbit.alias) {
        group.addEventListener("click", function (event) {
          if (ui.dragging || viewport().w >= 900) return;
          if (event.target === group || event.target === roomsUl) openKeeper(orbit.alias);
        });
      }
      var prevWasOpen = Boolean(prevPositions && prevPositions.orbitOpen && prevPositions.orbitOpen.get(orbitKey));
      orderedItems.forEach(function (entry, itemIndex) {
        var openSpot = pos.rooms[itemIndex];
        if (!openSpot) return;
        var restSpot = collapsible && pos.restRooms && pos.restRooms[itemIndex] ? pos.restRooms[itemIndex] : openSpot;
        var visSpot = startOpen ? openSpot : restSpot;
        var toX = area.x + visSpot.x;
        var toY = area.y + visSpot.y;
        if (entry.kind === "room" && ui.layout && ui.layout.rooms) {
          ui.layout.rooms.set(entry.id, { x: toX, y: toY });
        }
        nextPositions.rooms.set(entry.id, {
          x: area.x + restSpot.x, y: area.y + restSpot.y,
          openX: area.x + openSpot.x, openY: area.y + openSpot.y,
          orbitId: orbit.id
        });
        var prevRoom = prevPositions ? prevPositions.rooms.get(entry.id) : null;
        var from = prevRoom
          ? (prevRoom.orbitId === orbit.id
            ? { x: prevWasOpen && prevRoom.openX !== undefined ? prevRoom.openX : prevRoom.x,
              y: prevWasOpen && prevRoom.openY !== undefined ? prevRoom.openY : prevRoom.y }
            : null)
          : (prevPositions ? prevPositions.startSlots.get(orbitKey) || null : null);
        var item = el("li", "orbit-room");
        if (entry.kind === "room") {
          var orb = roomOrb(entry.room, layout, attentionRooms, worldMode ? (pos.color || REGION_UNASSIGNED_COLOR) : null);
          if (ui.focusTransition && ui.focusTransition.roomId === entry.id) orb.classList.add("is-in-flight");
          // Use the same caption density around the entire ring.
          if (!worldMode && orderedItems.length > 8) orb.classList.add("is-tight");
          place(orb, restSpot.x - pos.x + pos.r, restSpot.y - pos.y + pos.r);
          if (collapsible) {
            orb.style.setProperty("--reveal-x", px(openSpot.x - restSpot.x));
            orb.style.setProperty("--reveal-y", px(openSpot.y - restSpot.y));
          }
          if (!ui.focusTransition) prepGlide(orb, from, toX, toY);
          wireOrb(orb, entry.room, draggable);
          if (worldMode && Number.isFinite(restSpot.wx) && Number.isFinite(restSpot.wy)) {
            (function (wx, wy, node) {
              node.addEventListener("focus", function () {
                if (typeof node.matches === "function") {
                  try { if (!node.matches(":focus-visible")) return; } catch (e) { /* ignore */ }
                }
                ensureTargetInSafeViewport(wx, wy);
              });
            })(restSpot.wx, restSpot.wy, orb);
          }
          item.appendChild(orb);
          // In Regions world mode, room caps open Focus without surprise member clicks on the map.
          var seats = worldMode ? null : capSeats(entry.room, layout.orbD);
          if (seats) {
            place(seats, restSpot.x - pos.x + pos.r, restSpot.y - pos.y + pos.r);
            seats.style.setProperty("--reveal-x", px(openSpot.x - restSpot.x));
            seats.style.setProperty("--reveal-y", px(openSpot.y - restSpot.y));
            prepGlide(seats, from, toX, toY);
            item.appendChild(seats);
          }
          var alerts = ui.alerts.get(entry.id);
          if (alerts) {
            var marker = attentionButton(entry.room, alerts, false);
            if (worldMode) marker.classList.add("is-region-alert");
            if (!worldMode && orderedItems.length > 8 && restSpot.x < pos.x) marker.classList.add("left-side");
            place(marker, restSpot.x - pos.x + pos.r, restSpot.y - pos.y + pos.r);
            marker.style.setProperty("--orb-d", px(layout.orbD));
            marker.style.setProperty("--reveal-x", px(openSpot.x - restSpot.x));
            marker.style.setProperty("--reveal-y", px(openSpot.y - restSpot.y));
            prepGlide(marker, from, toX, toY);
            item.appendChild(marker);
          }
        } else {
          var badge = el("div", "room-start-pending", "Starting " + entry.slot.name + "…");
          badge.setAttribute("role", "status");
          badge.style.setProperty("--orb-d", px(layout.orbD));
          place(badge, restSpot.x - pos.x + pos.r, restSpot.y - pos.y + pos.r);
          if (collapsible) {
            badge.style.setProperty("--reveal-x", px(openSpot.x - restSpot.x));
            badge.style.setProperty("--reveal-y", px(openSpot.y - restSpot.y));
          }
          prepGlide(badge, from, toX, toY);
          item.appendChild(badge);
        }
        roomsUl.appendChild(item);
      });
      if (startable) {
        var startSpot = pos.startSlot;
        if (startSpot) {
          var isOpenHere = Boolean(ui.startRoom && ui.startRoom.orbitKey === orbitKey);
          var startLi = el("li", "orbit-room orbit-room-start");
          var startBtn = el("button", "invite-orb room-start-orb" +
            (layout.scale < 0.75 ? " is-small" : "") + (isOpenHere ? " is-open" : "") +
            (startSpot.detached ? " is-detached" : ""));
          startBtn.type = "button";
          var plusWrap = el("span", "room-start-plus-glyph");
          plusWrap.appendChild(svgPlusIcon());
          startBtn.appendChild(plusWrap);
          startBtn.appendChild(el("span", "room-start-narrow-label", "Start room"));
          var startLabel = orbit.alias ? "Start room under " + orbit.alias : "Start room with no keeper";
          if (!isOpenHere) startBtn.title = startLabel;
          startBtn.setAttribute("aria-label", startLabel);
          startBtn.setAttribute("aria-expanded", isOpenHere ? "true" : "false");
          startBtn.setAttribute("aria-controls", "room-start-panel");
          startBtn.setAttribute("data-orbit-start", orbitKey);
          if (startSpot.detached) startBtn.setAttribute("data-detached", "true");
          startBtn.style.setProperty("--orb-d", px(startSlotDiameter(layout.orbD)));
          keep(startBtn, "room-start:" + orbitKey);
          place(startBtn, startSpot.x - pos.x + pos.r, startSpot.y - pos.y + pos.r);
          var anchorX = area.x + startSpot.x;
          var anchorY = area.y + startSpot.y;
          nextPositions.startSlots.set(orbitKey, { x: anchorX, y: anchorY });
          prepGlide(startBtn, prevPositions ? prevPositions.startSlots.get(orbitKey) || null : null, anchorX, anchorY);
          if (isOpenHere) {
            ui.startRoom.anchorX = anchorX;
            ui.startRoom.anchorY = anchorY;
          }
          startBtn.addEventListener("click", function (event) {
            if (typeof event.stopPropagation === "function") event.stopPropagation();
            if (ui.startRoom && ui.startRoom.orbitKey === orbitKey) {
              dismissFleetPanel(true);
              return;
            }
            openStartRoom(orbit, anchorX, anchorY);
          });
          startLi.appendChild(startBtn);
          roomsUl.appendChild(startLi);
        }
      }
      group.appendChild(roomsUl);
      if (ui.startRoom && ui.startRoom.orbitKey === orbitKey && viewport().w < 900 && !worldMode) {
        var narrowPanel = renderStartRoomPanel(keepers);
        if (narrowPanel) {
          group.appendChild(narrowPanel);
          ui.startRoomPanelEl = narrowPanel;
        }
      }
      stageEl.appendChild(group);
    });
    if (ui.startRoom && (viewport().w >= 900 || worldMode)) {
      var widePanel = renderStartRoomPanel(keepers);
      if (widePanel) {
        fleetOverlaysEl.appendChild(widePanel);
        ui.startRoomPanelEl = widePanel;
      }
    }
    renderNewKeeper(area, rooms);
    renderArchive(area);
    fleetOverlaysEl.classList.toggle("has-start-panel", Boolean(ui.startRoom));
    fleetOverlaysEl.hidden = fleetOverlaysEl.children.length === 0 || (Boolean(ui.roomId && !ui.showMap) && !ui.startRoom);
    if (ui.archivePanelEl && archiveScroll) ui.archivePanelEl.scrollTop = archiveScroll;
    if (ui.keeperPanelEl && keeperScroll) ui.keeperPanelEl.scrollTop = keeperScroll;
    if (ui.startRoomPanelEl && startScroll) ui.startRoomPanelEl.scrollTop = startScroll;
    ui.fleetPositions = nextPositions;
    releaseGlides(gliding);
    ui.lastStageSig = sig || "";
    syncFleetSelectionAndPan();
  }

  function clearStartRoomQueryTimer() {
    if (ui.startRoomQueryTimer !== null) {
      if (typeof root.clearTimeout === "function") root.clearTimeout(ui.startRoomQueryTimer);
      ui.startRoomQueryTimer = null;
    }
  }

  function openStartRoom(orbit, anchorX, anchorY, openerKey) {
    clearStartRoomQueryTimer();
    ui.archiveOpen = false;
    ui.keeperOpen = false;
    ui.archivePanelEl = null;
    ui.keeperPanelEl = null;
    var orbitKey = orbit.alias || UNASSIGNED;
    ui.startRoom = {
      orbitKey: orbitKey,
      openerKey: openerKey || ("room-start:" + orbitKey),
      keeper: orbit.alias || null,
      keeperInbox: orbit.alias ? keeperInbox(orbit.alias) : "",
      path: "",
      agents: null,
      restricted: false,
      restrictedTouched: false,
      defaultsLoaded: false,
      createFolder: false,
      listing: null,
      listingQuery: null,
      loading: true,
      error: "",
      pending: false,
      requestId: null,
      requestArgsKey: "",
      activeIndex: -1,
      querySeq: 0,
      anchorX: anchorX,
      anchorY: anchorY
    };
    render();
    focusKey("room-start:path");
    revealNarrowPanel(ui.startRoomPanelEl);
    queryStartRoomFolders("", true);
  }

  function queryStartRoomFolders(query, immediate) {
    var state = ui.startRoom;
    if (!state || !portal || typeof portal.loadFolders !== "function") return;
    clearStartRoomQueryTimer();
    state.loading = true;
    syncStartRoomSubmitButton();
    var run = function () {
      var current = ui.startRoom;
      if (!current) return;
      var seq = ++current.querySeq;
      current.loading = true;
      portal.loadFolders(query).then(function (result) {
        if (!ui.startRoom || ui.startRoom !== current || current.querySeq !== seq) return;
        current.loading = false;
        current.listing = result || null;
        current.listingQuery = query;
        if (!current.defaultsLoaded && result && typeof result === "object") {
          current.defaultsLoaded = true;
          if (current.agents === null) {
            var defAgents = list(result && result.defaults && result.defaults.agents);
            current.agents = new Set(defAgents);
          }
          if (!current.restrictedTouched && result && result.defaults && typeof result.defaults.restricted === "boolean") {
            current.restricted = result.defaults.restricted;
          }
        }
        if (!result || !result.creatable) current.createFolder = false;
        current.activeIndex = -1;
        render();
      }).catch(function (error) {
        if (!ui.startRoom || ui.startRoom !== current || current.querySeq !== seq) return;
        current.loading = false;
        current.error = str(error && error.message) || "Could not load folders.";
        render();
      });
    };
    if (immediate || typeof root.setTimeout !== "function" || typeof root.clearTimeout !== "function") {
      run();
    } else {
      ui.startRoomQueryTimer = root.setTimeout(function () {
        ui.startRoomQueryTimer = null;
        run();
      }, 100);
    }
  }

  function matchingExistingRoom(state) {
    var folders = list(state && state.listing && state.listing.folders);
    var typed = str(state && state.path).trim().replace(/^~\//, "").replace(/\/+$/, "");
    if (!typed) return null;
    for (var i = 0; i < folders.length; i++) {
      var entry = folders[i];
      if (!entry || !entry.existing_room) continue;
      if (entry.path === typed || entry.display === str(state.path).trim()) return entry;
    }
    return null;
  }

  function availableStartHarnesses(listing) {
    var harnessesRaw = list(listing && listing.harnesses);
    var defaultOrder = [
      { harness: "claude", label: "Claude", available: true, reason: null },
      { harness: "codex", label: "Codex", available: true, reason: null },
      { harness: "grok", label: "Grok", available: true, reason: null },
      { harness: "antigravity", label: "Agy", available: true, reason: null }
    ];
    var byHarness = new Map();
    harnessesRaw.forEach(function (h) { if (h && h.harness) byHarness.set(h.harness, h); });
    var choices = defaultOrder.map(function (base) {
      var liveH = byHarness.get(base.harness);
      return liveH ? { harness: base.harness, label: base.label, available: Boolean(liveH.available), reason: liveH.reason || null } : base;
    });
    var opencode = byHarness.get("opencode");
    if (opencode && opencode.available) {
      choices.push({ harness: "opencode", label: "OpenCode", available: true, reason: null });
    }
    return choices;
  }

  function selectedAvailableAgents(state) {
    var choices = availableStartHarnesses(state && state.listing);
    var availableSet = new Set(choices.filter(function (c) { return c.available; }).map(function (c) { return c.harness; }));
    var chosen = state && state.agents ? Array.from(state.agents) : ["claude", "codex"];
    return chosen.filter(function (h) { return availableSet.has(h); });
  }

  function startRoomSubmitState(state) {
    if (!state || state.pending) return { allowed: false, reason: "" };
    var trimmedPath = str(state.path).trim();
    if (!trimmedPath) return { allowed: false, reason: "Choose or type a folder path." };
    if (!state.defaultsLoaded || !state.listing || state.loading || state.listingQuery !== state.path) {
      return { allowed: false, reason: "" };
    }
    var listing = state.listing;
    if (listing.server_running === false) {
      return { allowed: false, reason: str(listing.server_reason) || "Start the rooms server from a terminal first." };
    }
    if (state.keeper && !state.keeperInbox) {
      return { allowed: false, reason: "Selected keeper has no pinned inbox — choose a keeper again or No keeper." };
    }
    var existing = matchingExistingRoom(state);
    if (!existing && listing.creatable && !state.createFolder) {
      return { allowed: false, reason: "Confirm folder creation before starting." };
    }
    var selectedAgents = selectedAvailableAgents(state);
    if (!existing && selectedAgents.length === 0) {
      return { allowed: false, reason: "Choose at least one available agent." };
    }
    return {
      allowed: true,
      reason: "",
      trimmedPath: trimmedPath,
      existing: existing,
      selectedAgents: selectedAgents
    };
  }

  function syncStartRoomSubmitButton() {
    var btn = keyed.get("room-start:submit");
    if (btn && ui.startRoom) btn.disabled = !startRoomSubmitState(ui.startRoom).allowed;
  }

  async function submitStartRoom() {
    var state = ui.startRoom;
    var check = startRoomSubmitState(state);
    if (!check.allowed) {
      if (state && !state.pending && check.reason) {
        state.error = check.reason;
        render();
        if (!str(state.path).trim()) focusKey("room-start:path");
      }
      return;
    }
    var args = {
      path: check.trimmedPath,
      restricted: Boolean(state.restricted),
      create_folder: Boolean(state.createFolder)
    };
    if (check.selectedAgents.length > 0) args.agents = check.selectedAgents;
    if (state.keeper) {
      args.keeper = state.keeper;
      args.keeper_inbox = state.keeperInbox;
    }
    var argsKey = JSON.stringify(args);
    if (state.requestArgsKey !== argsKey) {
      state.requestId = null;
      state.requestArgsKey = argsKey;
    }
    state.pending = true;
    state.error = "";
    render();
    try {
      var options = state.requestId ? { requestId: state.requestId } : {};
      var reply = await Portal.act("room.start", args, options);
      if (reply && reply.code === "theme_changed") return;
      if (!reply || !reply.ok) {
        if (ui.startRoom === state) {
          state.pending = false;
          if (reply && reply.retry && reply.request_id) state.requestId = reply.request_id;
          state.error = str(reply && reply.message) || "Could not start room.";
          render();
        }
        return;
      }
      var res = reply.result || {};
      clearStartRoomQueryTimer();
      ui.startRoom = null;
      ui.startRoomPanelEl = null;
      if (res.status === "started" && res.room_id && !data.rooms.has(res.room_id)) {
        ui.startingSlots.set(res.room_id, {
          roomId: res.room_id,
          name: str(res.room) || "room",
          keeper: res.keeper || null,
          startedAt: Date.now()
        });
        if (typeof root.setTimeout === "function") {
          root.setTimeout(function () {
            if (ui.startingSlots.has(res.room_id)) {
              pruneStartingSlots();
              scheduleRender();
            }
          }, 15500);
        }
      }
      if (str(res.note)) {
        ui.managementNotice = str(res.note);
        renderManagementNotice();
      }
      if ((res.status === "existing" || res.status === "restored") && res.room_id && data.rooms.has(res.room_id)) {
        openRoom(res.room_id);
        return;
      }
      render();
    } catch (error) {
      if (ui.startRoom === state) {
        state.pending = false;
        state.error = str(error && error.message) || "Could not start room.";
        render();
      }
    }
  }

  function renderStartRoomPanel(keepers) {
    var state = ui.startRoom;
    if (!state) return null;
    var view = viewport();
    var panelW = Math.min(360, Math.max(260, view.w - 24));
    var panel = el("section", "room-start-panel");
    panel.id = "room-start-panel";
    panel.setAttribute("aria-labelledby", "room-start-panel-title");
    if (view.w >= 900) {
      var panX = computeFleetPan();
      var desiredLeft = state.anchorX + panX + 28;
      var openedLeft = false;
      if (desiredLeft + panelW > view.w - 12) { desiredLeft = state.anchorX + panX - panelW - 28; openedLeft = true; }
      var clampedLeft = Math.max(12, Math.min(view.w - panelW - 12, desiredLeft));
      var estH = Math.min(440, Math.max(240, view.h - 24));
      var clampedTop = Math.max(12, Math.min(view.h - estH - 12, state.anchorY - 36));
      place(panel, clampedLeft, clampedTop);
      panel.style.setProperty("transform-origin", openedLeft ? "right top" : "left top");
      panel.style.setProperty("max-height", px(Math.max(160, view.h - clampedTop - 12)));
    }
    panel.appendChild(fleetPanelHeader("room-start-panel", "Start room"));

    var listing = state.listing;
    var serverDown = Boolean(listing && listing.server_running === false);
    if (serverDown) {
      panel.appendChild(el("p", "room-start-error", str(listing.server_reason) || "Start the rooms server from a terminal first."));
    }

    // Part 1: folder field + typeahead + explicit create opt-in
    var fieldWrap = el("div", "room-start-field-wrap");
    var pathInput = el("input", "room-start-path");
    pathInput.type = "text";
    pathInput.value = state.path;
    pathInput.placeholder = "~/project-folder";
    pathInput.autocomplete = "off";
    pathInput.spellcheck = false;
    pathInput.disabled = state.pending;
    pathInput.setAttribute("aria-label", "Project folder");
    keep(pathInput, "room-start:path");
    pathInput.addEventListener("input", function () {
      state.path = pathInput.value;
      state.createFolder = false;
      state.error = "";
      queryStartRoomFolders(state.path, false);
    });
    pathInput.addEventListener("keydown", function (event) {
      var folders = list(state.listing && state.listing.folders);
      if (event.key === "ArrowDown" && folders.length) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        state.activeIndex = (state.activeIndex + 1) % folders.length;
        render();
        return;
      }
      if (event.key === "ArrowUp" && folders.length) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        state.activeIndex = state.activeIndex <= 0 ? folders.length - 1 : state.activeIndex - 1;
        render();
        return;
      }
      if (event.key === "Enter") {
        if (event.isComposing || event.keyCode === 229) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        if (state.activeIndex >= 0 && folders[state.activeIndex]) {
          state.path = folders[state.activeIndex].display;
          state.createFolder = false;
          state.activeIndex = -1;
          state.error = "";
          render();
          focusKey("room-start:path");
          queryStartRoomFolders(state.path, true);
          return;
        }
        if (startRoomSubmitState(state).allowed) void submitStartRoom();
      }
    });
    fieldWrap.appendChild(pathInput);

    if (listing && str(listing.error)) {
      fieldWrap.appendChild(el("p", "room-start-error", listing.error));
    }

    var folders = list(listing && listing.folders);
    if (folders.length) {
      var ul = el("ul", "room-start-list");
      ul.setAttribute("role", "listbox");
      ul.setAttribute("aria-label", "Folders");
      folders.slice(0, 12).forEach(function (entry, idx) {
        var li = el("li");
        var btn = el("button", "room-start-option" + (idx === state.activeIndex ? " is-active" : ""));
        btn.type = "button";
        btn.disabled = state.pending;
        keep(btn, "room-start:folder:" + entry.path);
        btn.appendChild(el("span", "room-start-option-path", entry.display));
        var tag = entry.existing_room
          ? (entry.existing_room.archived ? "archived" : "room")
          : entry.source === "set" ? "set"
          : entry.source === "launch" ? "recent" : "folder";
        btn.appendChild(el("span", "room-start-option-tag", tag));
        btn.addEventListener("click", function () {
          state.path = entry.display;
          state.createFolder = false;
          state.activeIndex = -1;
          state.error = "";
          render();
          focusKey("room-start:path");
          queryStartRoomFolders(state.path, true);
        });
        li.appendChild(btn);
        ul.appendChild(li);
      });
      fieldWrap.appendChild(ul);
    }

    var existing = matchingExistingRoom(state);
    if (existing && existing.existing_room) {
      fieldWrap.appendChild(el("p", "room-start-note", existing.existing_room.archived
        ? "Archived room #" + existing.existing_room.name + " exists here — Restore will bring it back."
        : "Room #" + existing.existing_room.name + " already exists here — Open will jump to it."));
    } else if (listing && listing.creatable) {
      var createBox = el("div", "room-start-create");
      var createBtn = el("button", "room-start-create-btn",
        (state.createFolder ? "✓ Creating " : "+ Create ") + listing.creatable.display);
      createBtn.type = "button";
      createBtn.disabled = state.pending;
      createBtn.setAttribute("aria-pressed", state.createFolder ? "true" : "false");
      keep(createBtn, "room-start:create");
      createBtn.addEventListener("click", function () {
        state.createFolder = !state.createFolder;
        state.error = "";
        render();
        focusKey("room-start:create");
      });
      createBox.appendChild(createBtn);
      createBox.appendChild(el("p", "room-start-create-path", "Will create: " + listing.creatable.full_path));
      fieldWrap.appendChild(createBox);
    }
    panel.appendChild(fieldWrap);

    // Part 2: agent toggles (+ Restricted on the same row when it fits; otherwise toggled via the footer access pill)
    var harnessChoices = availableStartHarnesses(listing);
    var showRestrictedOnRow = harnessChoices.length <= 4 && panelW >= 340;
    var agentsRow = el("div", "room-start-agents");
    var availableSelected = selectedAvailableAgents(state);
    var selectedSet = new Set(availableSelected);
    harnessChoices.forEach(function (choice) {
      var pressed = selectedSet.has(choice.harness) && choice.available;
      var chip = el("button", "room-start-chip", choice.label);
      chip.type = "button";
      chip.disabled = state.pending || !state.defaultsLoaded || !choice.available;
      chip.setAttribute("aria-pressed", pressed ? "true" : "false");
      if (!choice.available && choice.reason) chip.title = choice.reason;
      keep(chip, "room-start:agent:" + choice.harness);
      chip.addEventListener("click", function () {
        if (!state.agents) state.agents = new Set(selectedSet);
        if (state.agents.has(choice.harness)) state.agents.delete(choice.harness);
        else state.agents.add(choice.harness);
        state.error = "";
        render();
        focusKey("room-start:agent:" + choice.harness);
      });
      agentsRow.appendChild(chip);
    });
    if (showRestrictedOnRow) {
      var resChip = el("button", "room-start-chip is-restricted", "Restricted");
      resChip.type = "button";
      resChip.disabled = state.pending || !state.defaultsLoaded;
      resChip.setAttribute("aria-pressed", state.restricted ? "true" : "false");
      resChip.title = state.restricted ? "Restricted permissions" : "Full access (click for restricted)";
      keep(resChip, "room-start:restricted");
      resChip.addEventListener("click", function () {
        state.restricted = !state.restricted;
        state.restrictedTouched = true;
        render();
        focusKey("room-start:restricted");
      });
      agentsRow.appendChild(resChip);
    }
    panel.appendChild(agentsRow);

    // Part 3: keeper choice + explicit access summary (interactive toggle when Restricted didn't fit on the agent row) + Start button
    var footer = el("div", "room-start-footer");
    var meta = el("div", "room-start-meta");
    if (keepers.length > 0) {
      var select = el("select", "room-start-keeper");
      select.disabled = state.pending;
      select.setAttribute("aria-label", "Keeper");
      keep(select, "room-start:keeper");
      var noneOpt = el("option", "", "No keeper");
      noneOpt.value = "";
      noneOpt.selected = !state.keeper;
      select.appendChild(noneOpt);
      keepers.forEach(function (k) {
        var opt = el("option", "", k.alias);
        opt.value = k.alias;
        opt.selected = state.keeper === k.alias;
        select.appendChild(opt);
      });
      select.addEventListener("change", function () {
        state.keeper = select.value || null;
        state.keeperInbox = state.keeper ? keeperInbox(state.keeper) : "";
        render();
      });
      meta.appendChild(select);
    }
    var accessText = state.restricted ? "Restricted" : "Full access";
    if (showRestrictedOnRow) {
      if (keepers.length === 0) meta.appendChild(el("span", "room-start-summary", "No keeper"));
    } else {
      if (keepers.length === 0) meta.appendChild(el("span", "room-start-summary", "No keeper"));
      var accessBtn = el("button", "room-start-summary-btn", accessText);
      accessBtn.type = "button";
      accessBtn.disabled = state.pending || !state.defaultsLoaded;
      accessBtn.setAttribute("aria-pressed", state.restricted ? "true" : "false");
      accessBtn.title = state.restricted ? "Restricted permissions (click for full access)" : "Full access (click for restricted)";
      keep(accessBtn, "room-start:restricted");
      accessBtn.addEventListener("click", function () {
        state.restricted = !state.restricted;
        state.restrictedTouched = true;
        render();
        focusKey("room-start:restricted");
      });
      meta.appendChild(accessBtn);
    }
    footer.appendChild(meta);

    var submitLabel = state.pending ? "Starting…"
      : existing && existing.existing_room ? (existing.existing_room.archived ? "Restore" : "Open")
      : "Start";
    var submitDisabled = !startRoomSubmitState(state).allowed;
    var submit = el("button", "room-start-submit", submitLabel);
    submit.type = "button";
    submit.disabled = submitDisabled;
    keep(submit, "room-start:submit");
    submit.addEventListener("click", function () { void submitStartRoom(); });
    footer.appendChild(submit);
    panel.appendChild(footer);

    if (state.error) {
      panel.appendChild(el("p", "room-start-error", state.error));
    } else if (state.keeper && !state.keeperInbox) {
      panel.appendChild(el("p", "room-start-error", "Selected keeper has no pinned inbox — choose a keeper again or No keeper."));
    }
    return panel;
  }

  function dismissFleetPanel(returnFocus) {
    if (!ui.archiveOpen && !ui.keeperOpen && !ui.startRoom) return;
    var opener = ui.startRoom ? (ui.startRoom.openerKey || ("room-start:" + ui.startRoom.orbitKey))
      : ui.archiveOpen ? "archive:toggle" : "keeper-plus";
    var fallbackOpener = ui.startRoom && ui.startRoom.keeper ? ("orbit:" + ui.startRoom.keeper) : null;
    clearStartRoomQueryTimer();
    ui.archiveOpen = false;
    ui.keeperOpen = false;
    ui.startRoom = null;
    ui.archivePanelEl = null;
    ui.keeperPanelEl = null;
    ui.startRoomPanelEl = null;
    render();
    if (returnFocus) {
      if (!focusKey(opener) && fallbackOpener) focusKey(fallbackOpener);
    }
  }

  function fleetPanelHeader(id, title) {
    var header = el("div", "fleet-panel-head");
    var heading = el("h3", "fleet-panel-title", title);
    heading.id = id + "-title";
    header.appendChild(heading);
    var close = el("button", "icon-btn fleet-panel-close");
    close.type = "button";
    close.appendChild(svgCloseIcon());
    close.setAttribute("aria-label", "Close " + title);
    keep(close, id + ":close");
    close.addEventListener("click", function () { dismissFleetPanel(true); });
    header.appendChild(close);
    return header;
  }

  function revealNarrowPanel(panel) {
    if (!panel || viewport().w >= 900 || typeof panel.scrollIntoView !== "function") return;
    var rect = typeof panel.getBoundingClientRect === "function" ? panel.getBoundingClientRect() : null;
    panel.scrollIntoView({ block: rect && rect.height > viewport().h - 80 ? "start" : "nearest" });
  }

  function renderArchive(area) {
    var archived = list(data.archived_rooms);
    if (!archived.length) return;
    var box = el("section", "archive-box");
    box.setAttribute("data-pan-left", String(area.x + 74));
    place(box, area.x + 74, area.y + 20);
    var toggle = el("button", "pill-btn", "Archived (" + archived.length + ")");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", ui.archiveOpen ? "true" : "false");
    toggle.setAttribute("aria-controls", "archive-panel");
    toggle.addEventListener("click", function () {
      if (ui.archiveOpen) { dismissFleetPanel(true); return; }
      ui.archiveOpen = true;
      ui.keeperOpen = false;
      ui.startRoom = null;
      ui.archivePanelEl = null;
      ui.keeperPanelEl = null;
      ui.startRoomPanelEl = null;
      render();
      focusKey("archive:toggle");
      revealNarrowPanel(ui.archivePanelEl);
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
      if (viewport().w >= 900) {
        place(panel, Math.max(18, area.x + 74 + computeFleetPan()), area.y + 56);
        fleetOverlaysEl.appendChild(panel);
      } else {
        box.appendChild(panel);
      }
      ui.archivePanelEl = panel;
    }
    stageEl.appendChild(box);
  }

  // A dashed plus where keepers live, in the manner of a room's add-member orb.
  function renderNewKeeper(area, rooms) {
    if (typeof Portal.keeperOpenMenu !== "function" || !Portal.keeperOpenMenu(data)) return;
    var plus = el("button", "invite-orb keeper-plus");
    plus.type = "button";
    plus.appendChild(svgPlusIcon());
    plus.appendChild(el("span", "keeper-plus-label", "Keeper"));
    if (!ui.keeperOpen) plus.title = "New keeper";
    plus.setAttribute("aria-label", "New keeper");
    plus.setAttribute("aria-expanded", ui.keeperOpen ? "true" : "false");
    plus.setAttribute("aria-controls", "keeper-open-panel");
    keep(plus, "keeper-plus");
    plus.setAttribute("data-pan-left", String(area.x + 18));
    place(plus, area.x + 18, area.y + 18);
    plus.addEventListener("click", function () {
      if (ui.keeperOpen) { dismissFleetPanel(true); return; }
      ui.keeperOpen = true;
      ui.archiveOpen = false;
      ui.startRoom = null;
      ui.archivePanelEl = null;
      ui.keeperPanelEl = null;
      ui.startRoomPanelEl = null;
      render();
      focusKey("keeper-open:name");
      revealNarrowPanel(ui.keeperPanelEl);
    });
    stageEl.appendChild(plus);
    if (!ui.keeperOpen) return;
    var panel = el("section", "keeper-open-panel");
    panel.id = "keeper-open-panel";
    panel.setAttribute("aria-labelledby", "keeper-open-panel-title");
    place(panel, Math.max(18, area.x + 18 + computeFleetPan()), area.y + 72);
    panel.appendChild(fleetPanelHeader("keeper-open-panel", "New keeper"));
    panel.appendChild(Portal.keeperOpenPicker(data, ui.keeperOpenView, rooms, render, function (node, key) {
      keep(node, "keeper-open:" + key);
    }));
    if (viewport().w >= 900) fleetOverlaysEl.appendChild(panel);
    else stageEl.appendChild(panel);
    ui.keeperPanelEl = panel;
  }

  function hitOrbit(x, y) {
    var best = null;
    var bestDistance = Infinity;
    var panX = ui.fleetPanX || 0;
    list(ui.layout && ui.layout.orbits).forEach(function (orbit) {
      var ox = orbit.x + panX;
      var distance = Math.sqrt((x - ox) * (x - ox) + (y - orbit.y) * (y - orbit.y));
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
    orb.addEventListener("click", function (event) {
      if (swallowClick) { swallowClick = false; return; }
      if (isWorldMode() && ui.layout && ui.layout.rooms && event && event.detail > 0) {
        var selfPt = ui.layout.rooms.get(room.id);
        if (selfPt) {
          var nearby = [];
          ui.layout.rooms.forEach(function (pt, id) {
            if (Math.hypot(pt.x - selfPt.x, pt.y - selfPt.y) <= 40) {
              var candidate = roomById(id);
              if (candidate) nearby.push(candidate);
            }
          });
          if (nearby.length > 1) {
            if (typeof event.stopPropagation === "function") event.stopPropagation();
            openOverlapChooser(nearby, event.clientX || selfPt.x, event.clientY || selfPt.y);
            return;
          }
        }
      }
      closeOverlapChooser();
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
      clearPointerGuard(event.pointerId);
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
          openMovePreview(room.id, target.alias || null, "room:" + room.id);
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

  function memberOrbStateText(agent, state) {
    if ((state === "working" || state === "lost" || state === "restarting" || state === "recovering" || (state === "stick" && str(agent && agent.doing))) && agent.since) {
      var age = ago(agent.since);
      if (age) return state + " " + age;
    }
    return state;
  }

  function memberActivityKind(agent, state) {
    if (state === "held") return "held";
    if (state === "lost") return "lost";
    if (state === "restarting" || state === "recovering") return "restarting";
    if (state === "unknown") return "unknown";
    var doing = str(agent && agent.doing);
    if (state === "working" || (state === "stick" && doing)) {
      if (/tool/i.test(doing)) return "tool";
      if (/generat|model|think|writ/i.test(doing)) return "generating";
      if (/permission|denying/i.test(doing)) return "permission";
      if (state === "stick") return "stick";
      return "working";
    }
    if (state === "stick") return "stick";
    return "idle";
  }

  function svgActivityGlyph(kind) {
    var svg = svgEl("svg", { "class": "activity-glyph is-" + kind, viewBox: "0 0 16 16", "aria-hidden": "true" });
    if (kind === "tool") {
      svg.appendChild(svgEl("path", { d: "M10.4 3.2a2.6 2.6 0 0 0-3.3 3.3L3.3 10.3a1.4 1.4 0 0 0 2 2l3.8-3.8a2.6 2.6 0 0 0 3.3-3.3l-1.5 1.5-1.6-1.6z" }));
    } else if (kind === "generating") {
      svg.appendChild(svgEl("path", { d: "M8 2.2v11.6M2.2 8h11.6M4.1 4.1l7.8 7.8M11.9 4.1l-7.8 7.8" }));
    } else if (kind === "permission") {
      svg.appendChild(svgEl("path", { d: "M8 2.2l4.8 2v3.6c0 2.9-2 5-4.8 6-2.8-1-4.8-3.1-4.8-6V4.2z" }));
    } else if (kind === "stick") {
      svg.appendChild(svgEl("path", { d: "M3 13l7.2-7.2M10.8 3.2l2 2M12.2 2.4l1.4 1.4" }));
    } else if (kind === "held") {
      svg.appendChild(svgEl("rect", { x: 4, y: 7.4, width: 8, height: 5.8, rx: 1.4 }));
      svg.appendChild(svgEl("path", { d: "M5.8 7.4V5.6a2.2 2.2 0 0 1 4.4 0v1.8" }));
    } else if (kind === "working") {
      svg.appendChild(svgEl("path", { d: "M9.2 2.2L4.4 8.6h3.4L6.8 13.8l4.8-6.4H8.2z" }));
    } else if (kind === "lost") {
      svg.appendChild(svgEl("circle", { cx: 8, cy: 8, r: 4.8 }));
      svg.appendChild(svgEl("path", { d: "M4.6 11.4l6.8-6.8" }));
    } else if (kind === "restarting") {
      svg.appendChild(svgEl("path", { d: "M12.6 8a4.6 4.6 0 1 1-1.4-3.3" }));
      svg.appendChild(svgEl("path", { d: "M11.6 2.4v2.6H9" }));
    } else if (kind === "unknown") {
      svg.appendChild(svgEl("path", { d: "M6.1 6.1a2 2 0 1 1 3.1 1.7c-.8.5-1.2 1-1.2 1.9" }));
      svg.appendChild(svgEl("circle", { cx: 8, cy: 12.2, r: 0.7 }));
    } else {
      svg.appendChild(svgEl("circle", { cx: 8, cy: 8, r: 3.2 }));
    }
    return svg;
  }

  function memberOrbCompactStateText(agent, state) {
    if ((state === "working" || state === "lost" || state === "restarting" || (state === "stick" && str(agent && agent.doing))) && agent.since) {
      var age = ago(agent.since);
      if (age) return age;
    }
    return state;
  }

  function memberOrbAriaLabel(label, state, stateText, line, queued) {
    var text = label + ", " + stateText;
    if (line && line !== state && line !== stateText) text += ": " + line;
    if (queued) text += ", " + queuedText(queued);
    return text;
  }

  function memberOrbTooltip(agent, stateText, line, isHeld) {
    var detail = Portal.memberDetail(agent);
    if (isHeld) return detail + (line ? " · " + line : "");
    var parts = [detail, stateText];
    if (line && line !== stateText && line !== agentState(agent)) parts.push(line);
    return parts.join(" · ");
  }

  function observedEffortOf(model) {
    if (!model || typeof model !== "object") return "";
    if (typeof model.thread_effort === "string" && model.thread_effort.trim() &&
        (!model.thread_effort_source || model.thread_effort_source === "observed")) {
      return model.thread_effort.trim();
    }
    return "";
  }

  function hasExplicitEffortSchema(model) {
    if (!model || typeof model !== "object") return false;
    var change = model.change || null;
    return Object.prototype.hasOwnProperty.call(model, "thread_effort") ||
      Object.prototype.hasOwnProperty.call(model, "configured_effort") ||
      Object.prototype.hasOwnProperty.call(model, "default_effort") ||
      Boolean(change && Object.prototype.hasOwnProperty.call(change, "requested_effort"));
  }

  function workerIdOfAgent(agent) {
    if (!agent || typeof agent !== "object") return "";
    if (agent.model && typeof agent.model.worker_id === "string" && agent.model.worker_id.trim()) {
      return agent.model.worker_id.trim();
    }
    return typeof agent.worker_id === "string" && agent.worker_id.trim() ? agent.worker_id.trim() : "";
  }

  function workerIdOfKeeper(keeper) {
    if (!keeper || typeof keeper !== "object" || !keeper.model) return "";
    return typeof keeper.model.worker_id === "string" && keeper.model.worker_id.trim()
      ? keeper.model.worker_id.trim()
      : "";
  }

  function modelTargetIdentityKey(model, workerId, fallbackKey) {
    var wid = (model && typeof model.worker_id === "string" && model.worker_id.trim())
      ? model.worker_id.trim()
      : (typeof workerId === "string" && workerId.trim() ? workerId.trim() : "");
    return wid ? "worker:" + wid : fallbackKey;
  }

  function compactModelSummary(model, targetLabel, workerId) {
    var who = targetLabel ? " for " + targetLabel : "";
    if (!model) {
      return {
        text: "Model unknown",
        ariaLabel: "Model unknown" + who + " — open model choices",
        title: "Model unknown" + who,
        isPending: false,
        isFailed: false,
        isUnknown: true,
        isUnsupported: true
      };
    }
    var observedModel = (model.thread && model.thread_source === "observed")
      ? str(model.thread)
      : (model.last_turn ? str(model.last_turn) : "");
    var resolvedForEffort = resolvedChoiceForModel(model);
    var observedEffort = compatibleEffortValue(model, resolvedForEffort, observedEffortOf(model));
    var effortExplicit = hasExplicitEffortSchema(model);
    var change = model.change || null;
    var wid = workerId || (typeof model.worker_id === "string" ? model.worker_id : "");
    var viewSt = wid ? ui.modelViews.get("worker:" + wid) : null;
    var admitted = viewSt && viewSt.admittedReceipt ? viewSt.admittedReceipt : null;
    if (admitted && change && (str(change.request_id) === admitted.id || (typeof model.revision === "number" && admitted.baseRevision !== null && model.revision > admitted.baseRevision))) {
      viewSt.admittedReceipt = null;
      admitted = null;
    }
    var isPending = Boolean(
      (change && (change.status === "queued" || change.status === "applying")) ||
      (admitted && (admitted.status === "queued" || admitted.status === "applying"))
    );
    var isFailed = Boolean(!isPending && change && change.status === "failed");
    var pendingModelId = change && (change.status === "queued" || change.status === "applying")
      ? (change.requested_model === null ? "" : (str(change.requested_model) || str(change.target_model) || ""))
      : "";
    var pendingEffort = change && (change.status === "queued" || change.status === "applying") && typeof change.requested_effort === "string"
      ? change.requested_effort.trim()
      : "";
    var pendingTargetLabel = "";
    if (change && (change.status === "queued" || change.status === "applying")) {
      if (change.requested_model === null) {
        pendingTargetLabel = "Default";
      } else if (pendingModelId) {
        pendingTargetLabel = choiceDisplayLabel(model, pendingModelId);
      }
      if (pendingEffort) {
        pendingTargetLabel = pendingTargetLabel ? (pendingTargetLabel + " · " + pendingEffort) : ("effort " + pendingEffort);
      }
      if (!pendingTargetLabel) pendingTargetLabel = "default";
    } else if (admitted) {
      pendingTargetLabel = admitted.targetLabel || "default";
    }
    var timingLabel = "";
    if (change && change.status === "applying") {
      timingLabel = "applying";
    } else if (change && change.status === "queued") {
      var catTiming = model.catalog && typeof model.catalog.timing === "string" ? model.catalog.timing : "";
      timingLabel = catTiming === "when_idle" ? "when idle"
        : modelTimingKindOf(model) === "next_start" ? "next start" : "next turn";
    } else if (admitted) {
      timingLabel = admitted.status === "applying" ? "applying" : (admitted.timingLabel || "next turn");
    }
    var isUnsupported = model.supported === false;
    var isUnknown = !observedModel && !isPending;
    var effortPart = observedEffort ? " · " + observedEffort : "";
    var pendingSuffix = isPending
      ? (" · → " + pendingTargetLabel + (timingLabel ? " (" + timingLabel + ")" : ""))
      : isFailed
        ? " · switch failed"
        : "";
    var text = observedModel
      ? observedModel + effortPart + pendingSuffix
      : isPending
        ? ("Model → " + pendingTargetLabel + (timingLabel ? " (" + timingLabel + ")" : ""))
        : isFailed
          ? "Model switch failed"
          : "Model unknown";
    var pendingNote = isPending
      ? (", pending " + pendingTargetLabel + (timingLabel ? " (" + timingLabel + ")" : ""))
      : isFailed
        ? (", switch failed" + (change && change.error ? ": " + str(change.error) : ""))
        : (change && change.status === "applied" ? ", applied" : "");
    var effSettingForSummary = resolvedForEffort ? effortSettingForModel(model, resolvedForEffort) : null;
    var effortUnsupported = Boolean(
      (model.catalog && model.catalog.capabilities && model.catalog.capabilities.effort === "unsupported") ||
      (resolvedForEffort && !effSettingForSummary && (model.catalog || Object.prototype.hasOwnProperty.call(resolvedForEffort, "efforts") || Object.prototype.hasOwnProperty.call(resolvedForEffort, "settings")))
    );
    var effortDetail = observedEffort
      ? " · effort " + observedEffort
      : (effortUnsupported ? " · effort not supported" : " · effort unknown");
    var detailBase = observedModel
      ? "Model " + observedModel + effortDetail + " (observed)" + pendingNote
      : isPending
        ? "Model unknown, pending " + pendingTargetLabel + (timingLabel ? " (" + timingLabel + ")" : "")
        : isFailed
          ? "Model switch failed" + (change && change.error ? ": " + str(change.error) : "")
          : "Model unknown";
    var actionHint = isUnsupported ? "inspect model details" : "choose model";
    return {
      text: text,
      ariaLabel: detailBase + who + " — " + actionHint,
      title: detailBase + (isUnsupported && model.unsupported_reason ? " · " + str(model.unsupported_reason) : ""),
      isPending: isPending,
      isFailed: isFailed,
      isUnknown: isUnknown,
      isUnsupported: isUnsupported
    };
  }

  function renderSuffixSafePillText(node, text) {
    var full = str(text);
    if (full.length <= 14) {
      node.textContent = full;
      return;
    }
    var splitAt = -1;
    var arrowIdx = full.lastIndexOf(" · → ");
    if (arrowIdx > 0) {
      // Preserve the distinguishing suffix of the pending target (e.g. "-mini (next turn)") without overflowing.
      var targetPart = full.slice(arrowIdx + 5);
      var noteIdx = targetPart.indexOf(" (");
      var targetName = noteIdx > 0 ? targetPart.slice(0, noteIdx) : targetPart;
      var targetTailAt = -1;
      for (var ti = targetName.length - 2; ti >= 4; ti -= 1) {
        var tch = targetName.charAt(ti);
        if (tch === "-" || tch === "/" || tch === ":" || tch === "_" || tch === " ") {
          var cand = targetName.slice(ti);
          if (cand.length >= 4 && cand.length <= 16) {
            targetTailAt = ti;
            break;
          }
        }
      }
      splitAt = arrowIdx + 5 + (targetTailAt > 0 ? targetTailAt : Math.max(0, targetName.length - 8));
    } else {
      var dotIdx = full.indexOf(" · ");
      var primary = dotIdx > 0 ? full.slice(0, dotIdx) : full;
      var suffixRest = dotIdx > 0 ? full.slice(dotIdx) : "";
      if (primary.length > 10) {
        for (var i = primary.length - 2; i >= 4; i -= 1) {
          var ch = primary.charAt(i);
          if (ch === "-" || ch === "/" || ch === ":" || ch === "_" || ch === "[" || ch === " ") {
            var tailCandidate = primary.slice(i);
            if (tailCandidate.length >= 4 && tailCandidate.length <= 18) {
              splitAt = i;
              break;
            }
          }
        }
        if (splitAt < 0) splitAt = Math.max(4, primary.length - 8);
      } else if (suffixRest) {
        splitAt = primary.length;
      }
    }
    if (splitAt <= 0 || splitAt >= full.length) {
      node.textContent = full;
      return;
    }
    var headText = full.slice(0, splitAt);
    var tailText = full.slice(splitAt);
    if (!tailText || !headText) {
      node.textContent = full;
      return;
    }
    node.textContent = "";
    node.appendChild(el("span", "model-pill-head", headText));
    node.appendChild(el("span", "model-pill-tail", tailText));
  }

  var portalToastTimer = null;
  function showPortalToast(message, undoFn) {
    if (!portalToastEl) return;
    if (portalToastTimer) {
      clearTimeout(portalToastTimer);
      portalToastTimer = null;
    }
    portalToastEl.textContent = "";
    if (!message) {
      portalToastEl.hidden = true;
      return;
    }
    portalToastEl.appendChild(el("span", "portal-toast-text", message));
    if (typeof undoFn === "function") {
      var undoBtn = el("button", "pill-btn portal-toast-undo", "Undo");
      undoBtn.type = "button";
      keep(undoBtn, "portal-toast:undo");
      undoBtn.addEventListener("click", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        showPortalToast("");
        undoFn();
      });
      portalToastEl.appendChild(undoBtn);
    }
    portalToastEl.hidden = false;
    portalToastTimer = setTimeout(function () {
      portalToastTimer = null;
      portalToastEl.hidden = true;
      portalToastEl.textContent = "";
    }, 5000);
  }

  function catalogMetaOf(model) {
    if (!model || typeof model !== "object" || !model.catalog || typeof model.catalog !== "object") return null;
    return model.catalog;
  }

  function catalogDigestOf(model) {
    var meta = catalogMetaOf(model);
    if (meta && typeof meta.digest === "string" && meta.digest) return meta.digest;
    return model && typeof model.fence === "string" ? model.fence : "";
  }

  function catalogFailureDetail(model) {
    var meta = catalogMetaOf(model);
    if (!meta || !meta.refresh_error) return "";
    var detail = str(meta.refresh_error).trim();
    if (!list(model && model.choices).length) {
      detail = detail.replace(/\s*Showing last known catalog\.?/gi, "").trim();
    }
    return detail;
  }

  function catalogWriteBlockedReason(model) {
    var meta = catalogMetaOf(model);
    if (!meta) return null;
    if (meta.refresh_status === "failed") {
      var detail = catalogFailureDetail(model);
      return detail
        ? "Catalog refresh failed (" + detail + "). Refresh before applying."
        : "Catalog refresh failed. Refresh before applying.";
    }
    if (meta.refresh_status === "stale") {
      return "Catalog is stale. Refresh before applying.";
    }
    return null;
  }

  /** Exact choice match for the current/configured/default model, with no fallback to choices[0]. */
  function resolvedChoiceForModel(model) {
    if (!model) return null;
    var choices = list(model.choices);
    var observed = (model.thread && model.thread_source === "observed")
      ? str(model.thread)
      : (model.last_turn ? str(model.last_turn) : "");
    var configured = model.configured ? str(model.configured) : "";
    var defId = model.default_model ? str(model.default_model) : "";
    // Stop on the highest-precedence known model ID; never fall through from an unmatched observed
    // or configured model to a configured/default choice schema.
    var target = observed || configured || defId;
    if (!target) return null;
    return choices.find(function (c) { return str(c.id) === target || str(c.resolved_model) === target; }) || null;
  }

  /** Returns rawEffort only when it is compatible with choice's declared effort schema (or no schema contradicts it). */
  function compatibleEffortValue(model, choice, rawEffort) {
    var eff = str(rawEffort).trim();
    if (!eff) return "";
    if (!choice) return eff;
    var effSetting = effortSettingForModel(model, choice);
    if (!effSetting) {
      var explicitNoEffort = Boolean(
        (model && model.catalog && model.catalog.capabilities && model.catalog.capabilities.effort === "unsupported") ||
        (Array.isArray(choice.efforts) && choice.efforts.length === 0) ||
        choiceDeclaresNoEffort(model, choice) ||
        (model && model.catalog && !hasExplicitEffortSchema(model))
      );
      return explicitNoEffort ? "" : eff;
    }
    if (Array.isArray(effSetting.values) && effSetting.values.length > 0) {
      if (!effSetting.values.some(function (v) { return str(v.id) === eff; })) return "";
    }
    return eff;
  }

  function activeChoiceForModel(model) {
    var exact = resolvedChoiceForModel(model);
    if (exact) return exact;
    return model ? (list(model.choices)[0] || null) : null;
  }

  function choiceDeclaresNoEffort(model, choice) {
    if (!choice) return true;
    if (Array.isArray(choice.efforts) && choice.efforts.length === 0) return true;
    var choiceHasEffort = list(choice.settings).some(function (s) { return s && s.id === "effort"; }) ||
      (Array.isArray(choice.efforts) && choice.efforts.length > 0);
    if (choiceHasEffort) return false;
    var anyOtherDefinesPerChoiceEffort = list(model && model.choices).some(function (c) {
      if (!c) return false;
      return list(c.settings).some(function (s) { return s && s.id === "effort"; }) ||
        (Array.isArray(c.efforts) && c.efforts.length > 0);
    });
    return anyOtherDefinesPerChoiceEffort;
  }

  function settingsForModel(model, choice) {
    var out = [];
    var seen = new Set();
    var add = function (entry) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id || seen.has(entry.id)) return;
      seen.add(entry.id);
      out.push(entry);
    };
    list(choice && choice.settings).forEach(add);
    var suppressCatalogEffort = choiceDeclaresNoEffort(model, choice);
    var meta = catalogMetaOf(model);
    list(meta && meta.settings).forEach(function (entry) {
      if (suppressCatalogEffort && entry && entry.id === "effort") return;
      add(entry);
    });
    // Back-compat with #571 snapshots that expose choice.efforts without catalog.settings
    if (!seen.has("effort") && choice && Array.isArray(choice.efforts) && choice.efforts.length > 0) {
      add({
        id: "effort",
        label: "Effort",
        kind: "ordered",
        writable: true,
        values: choice.efforts.map(function (v) { return { id: str(v), label: str(v) }; }),
        default_id: choice.default_effort ? str(choice.default_effort) : null,
        current_id: observedEffortOf(model) || null
      });
    }
    return out;
  }

  function effortSettingForModel(model, choice) {
    var targetChoice = choice !== undefined ? choice : resolvedChoiceForModel(model);
    if (!targetChoice) return null;
    return settingsForModel(model, targetChoice).find(function (s) { return s.id === "effort"; }) || null;
  }

  function missingPinsOf(model) {
    if (!model || typeof model !== "object") return { model: null, effort: null };
    var choices = list(model.choices);
    var missingModel = null;
    if (model.configured && choices.length > 0) {
      var cfg = str(model.configured);
      var found = choices.some(function (c) { return str(c.id) === cfg || str(c.resolved_model) === cfg; });
      if (!found) missingModel = cfg;
    }
    var missingEffort = null;
    if (model.configured_effort) {
      var cfgEff = str(model.configured_effort);
      var effSetting = effortSettingForModel(model, activeChoiceForModel(model));
      if (effSetting && Array.isArray(effSetting.values) && effSetting.values.length > 0) {
        var foundEff = effSetting.values.some(function (v) { return str(v.id) === cfgEff; });
        if (!foundEff) missingEffort = cfgEff;
      }
    }
    return { model: missingModel, effort: missingEffort };
  }

  function choiceDisplayLabel(model, id) {
    if (!id) return "unknown";
    var choices = list(model && model.choices);
    var hit = choices.find(function (c) { return str(c.id) === id || str(c.resolved_model) === id; });
    return hit ? str(hit.label || hit.id) : str(id);
  }

  function settingValueLabel(setting, valueId) {
    if (!valueId) return "unknown";
    var vals = list(setting && setting.values);
    var hit = vals.find(function (v) { return str(v.id) === valueId; });
    return hit ? str(hit.label || hit.id) : str(valueId);
  }

  function canUseModelPlanActions(model) {
    return Boolean(actionAvailable("models.preview") && actionAvailable("models.apply") &&
      (catalogMetaOf(model) || Boolean(effortSettingForModel(model, activeChoiceForModel(model)))));
  }

  function extractWorkerModelReceipt(answer, workerId) {
    if (!answer || !answer.ok || !answer.result || !Array.isArray(answer.result.results)) return null;
    var row = answer.result.results.find(function (entry) { return entry && entry.worker === workerId; }) || null;
    if (!row) return null;
    return {
      id: str(answer.result.id),
      worker: str(row.worker),
      status: str(row.status),
      error: str(row.error)
    };
  }

  function eligibleRestartSameSessionMode(model) {
    if (!model || !model.supported) return null;
    return list(model.modes).find(function (m) {
      return m && m.mode === "restart_same_session" && m.enabled === true;
    }) || null;
  }

  // Server preview reasons the popover can act on get a next step instead of the bare label.
  function actionableModelPlanReason(reason) {
    var text = str(reason);
    if (text === "Pending model change") return "A model change is already pending. Cancel it above before choosing another.";
    if (text === "Already applied") return "Already applied. That choice is the current model.";
    return text;
  }

  var MODEL_INLINE_PREVIEW_TIMEOUT_MS = 10000;
  var MODEL_INLINE_APPLY_TIMEOUT_MS = 10000;
  var MODEL_INLINE_RESULT_TIMEOUT_MS = 8000;

  function isKnownAdmittedStatus(status) {
    return status === "queued" || status === "applying" || status === "applied";
  }

  function isExactAdmittedReceipt(receipt, expectedConfirmation, expectedWorkerId) {
    if (!receipt || !expectedConfirmation) return false;
    var recId = str(receipt.id || receipt.request_id);
    if (!recId || recId !== expectedConfirmation) return false;
    if (expectedWorkerId && str(receipt.worker) && str(receipt.worker) !== expectedWorkerId) return false;
    return isKnownAdmittedStatus(receipt.status);
  }

  function isExactTerminalFailureReceipt(receipt, expectedConfirmation, expectedWorkerId) {
    if (!receipt || !expectedConfirmation) return false;
    var recId = str(receipt.id || receipt.request_id);
    if (!recId || recId !== expectedConfirmation) return false;
    if (expectedWorkerId && str(receipt.worker) && str(receipt.worker) !== expectedWorkerId) return false;
    return receipt.status === "failed" || receipt.status === "superseded";
  }

  function reconcileModelStateWithSnapshot(state, model, skipRender) {
    if (!state || !model) return;
    var active = state.pendingApply || state.unknownAdmission;
    if (!active || !active.confirmation) return;
    var ch = model.change || null;
    if (!ch || str(ch.request_id) !== active.confirmation) return;
    if (isKnownAdmittedStatus(ch.status)) {
      if (typeof active.settleAdmitted === "function") {
        active.settleAdmitted({ id: str(ch.request_id), worker: active.workerId, status: str(ch.status), error: "" }, skipRender);
      }
      return;
    }
    if (ch.status === "failed" || ch.status === "superseded") {
      if (typeof active.settleFailed === "function") {
        active.settleFailed(str(ch.error) || (ch.status === "superseded" ? "Model change was superseded." : "Could not apply model change."), skipRender);
      }
    }
  }

  function submitModelPlanInline(state, target, edit, undoEdit) {
    if (!target || !target.workerId || !target.model || !target.model.fence) return;
    if (state.pending || state.unknownAdmission) return;
    var blocked = catalogWriteBlockedReason(target.model);
    if (blocked) {
      state.error = blocked;
      render();
      return;
    }
    var myToken = (state.submitToken || 0) + 1;
    state.submitToken = myToken;
    state.phase = "previewing";
    state.pending = true;
    state.error = "";
    state.note = "Submitting change…";
    state.requestedModel = edit.model;
    state.requestedEffort = edit.effort;
    if (state.previewTimer !== null && state.previewTimer !== undefined) {
      if (typeof root.clearTimeout === "function") root.clearTimeout(state.previewTimer);
      state.previewTimer = null;
    }
    var startRoomId = ui.roomId;
    var startKeeperAlias = ui.keeperAlias;
    var baseRevision = typeof target.model.revision === "number" ? target.model.revision : null;
    var chosenTargetLabel = edit.effort !== undefined && edit.model === undefined
      ? ("effort " + (edit.effort === null ? "default" : str(edit.effort)))
      : (edit.model === null ? "Default" : choiceDisplayLabel(target.model, str(edit.model)));
    render();
    var expected = {
      worker_id: target.workerId,
      fence: str(target.model.fence)
    };
    if (target.roomId) expected.room_id = target.roomId;
    if (target.inbox) expected.keeper_inbox = target.inbox;
    var scopedEdit = Object.assign({}, edit, { expected: expected });
    var scope = { worker: target.workerId };
    // Request-local timer & AbortController handles: a stale completion can only clean up its own request.
    var createAbort = function () {
      return typeof root.AbortController === "function" ? new root.AbortController() : null;
    };
    var safeAbort = function (ctrl) {
      if (ctrl && typeof ctrl.abort === "function") {
        try { ctrl.abort(); } catch (_ignored) {}
      }
    };
    var myPreviewAbort = createAbort();
    state.previewAbort = myPreviewAbort;
    var myPreviewTimer = null;
    var clearMyPreviewTimer = function () {
      if (myPreviewTimer !== null) {
        if (typeof root.clearTimeout === "function") root.clearTimeout(myPreviewTimer);
        if (state.previewTimer === myPreviewTimer) state.previewTimer = null;
        myPreviewTimer = null;
      }
      if (state.previewAbort === myPreviewAbort) state.previewAbort = null;
    };
    if (typeof root.setTimeout === "function") {
      myPreviewTimer = root.setTimeout(function () {
        var expiredTimer = myPreviewTimer;
        myPreviewTimer = null;
        if (state.previewTimer === expiredTimer) state.previewTimer = null;
        if (state.previewAbort === myPreviewAbort) state.previewAbort = null;
        safeAbort(myPreviewAbort);
        if (state.submitToken !== myToken || (state.phase !== "previewing" && state.phase !== "submitting")) return;
        state.submitToken = myToken + 1;
        state.phase = null;
        state.pending = false;
        state.note = "";
        state.error = "Model preview timed out — try again.";
        render();
      }, MODEL_INLINE_PREVIEW_TIMEOUT_MS);
      state.previewTimer = myPreviewTimer;
    }

    var finalizeAdmitted = function (receipt, row, appliedConfirmation, appliedGeneration, appliedSession, skipRender) {
      persistModelPending(target.workerId, null);
      state.pendingApply = null;
      state.unknownAdmission = null;
      state.phase = null;
      state.pending = false;
      state.error = "";
      state.requestedModel = undefined;
      state.requestedEffort = undefined;
      var timingLabel = row && row.timing === "when_idle" ? "when idle" : "next turn";
      var isApplied = receipt.status === "applied";
      state.note = isApplied ? "Applied." : ("Queued (" + timingLabel + ").");
      var appliedId = str(receipt.id || appliedConfirmation);
      state.noteChangeStatus = isApplied ? null : { requestId: appliedId, seen: false };
      state.admittedReceipt = {
        id: appliedId,
        targetLabel: chosenTargetLabel,
        timingLabel: timingLabel,
        status: receipt.status,
        baseRevision: baseRevision
      };
      var desc = edit.effort !== undefined && edit.model === undefined
        ? target.label + " · effort " + (edit.effort === null ? "default" : str(edit.effort)) + (isApplied ? " (applied)" : " (queued · " + timingLabel + ")")
        : target.label + " · " + (edit.model === null ? "Default" : choiceDisplayLabel(target.model, str(edit.model))) + (isApplied ? " (applied)" : " (queued · " + timingLabel + ")");
      var canUndo = Boolean(undoEdit && (undoEdit.model !== undefined || undoEdit.effort !== undefined));
      var origAgentId = target.agentId || null;
      var origJoinedAt = str(target.joinedAt);
      showPortalToast(desc, canUndo ? function () {
        var latestTarget = null;
        if (target.roomId) {
          var r = roomById(target.roomId);
          var a = r ? list(r.agents).find(function (entry) { return workerIdOfAgent(entry) === target.workerId; }) : null;
          var mRole = r && r.roles && r.roles.members && a ? r.roles.members[a.id] : null;
          var liveJoinedAt = mRole ? str(mRole.joined_at) : "";
          if (r && a && a.model && a.model.fence &&
              (!origAgentId || a.id === origAgentId) &&
              (!origJoinedAt || liveJoinedAt === origJoinedAt)) {
            latestTarget = {
              workerId: target.workerId,
              roomId: r.id,
              agentId: a.id,
              joinedAt: liveJoinedAt,
              alias: null,
              inbox: "",
              label: target.label,
              model: a.model
            };
          }
        } else if (target.alias) {
          var k = data.keepers.get(target.alias);
          if (k && workerIdOfKeeper(k) === target.workerId && (!target.inbox || str(k.inbox) === target.inbox) && k.model && k.model.fence) {
            latestTarget = { workerId: target.workerId, roomId: null, agentId: null, joinedAt: "", alias: target.alias, inbox: str(k.inbox), label: target.label, model: k.model };
          }
        }
        if (!latestTarget) {
          showPortalToast("Cannot undo — target session changed.");
          return;
        }
        var liveChange = latestTarget.model && latestTarget.model.change ? latestTarget.model.change : null;
        if (!liveChange || str(liveChange.request_id) !== appliedId) {
          showPortalToast("Cannot undo — model change was superseded or replaced.");
          return;
        }
        if (liveChange.plan) {
          if (appliedGeneration !== null && typeof liveChange.plan.generation === "number" && liveChange.plan.generation !== appliedGeneration) {
            showPortalToast("Cannot undo — worker incarnation changed.");
            return;
          }
          if (appliedSession && liveChange.plan.session && str(liveChange.plan.session) !== appliedSession) {
            showPortalToast("Cannot undo — worker session changed.");
            return;
          }
        }
        if (liveChange.status !== "applied") {
          showPortalToast(liveChange.status === "queued" || liveChange.status === "applying"
            ? "Cannot undo while the model change is still queued."
            : "Cannot undo — model change did not complete.");
          return;
        }
        var latestState = modelViewState("worker:" + latestTarget.workerId, latestTarget.model, latestTarget.workerId);
        submitModelPlanInline(latestState, latestTarget, undoEdit, null);
      } : null);
      // Promptly free the interface once durable admission is confirmed.
      var sameView = ui.roomId === startRoomId && ui.keeperAlias === startKeeperAlias;
      if (sameView && ui.modelPopover && ui.modelPopover.workerId === target.workerId) {
        closeModelPopover(true);
      }
      ui.lastFocusSig = "";
      if (!skipRender) render();
    };

    var previewActOpts = myPreviewAbort ? { signal: myPreviewAbort.signal, dismissOnAbort: true } : undefined;
    Promise.resolve(Portal.act("models.preview", { scope: scope, edit: scopedEdit }, previewActOpts)).then(function (prev) {
      clearMyPreviewTimer();
      if (state.submitToken !== myToken) return;
      if (ui.roomId !== startRoomId || ui.keeperAlias !== startKeeperAlias) {
        state.phase = null;
        state.pending = false;
        state.note = "";
        state.requestedModel = undefined;
        state.requestedEffort = undefined;
        return;
      }
      if (!prev || !prev.ok) {
        state.phase = null;
        state.pending = false;
        state.note = "";
        state.requestedModel = undefined;
        state.requestedEffort = undefined;
        state.error = str(prev && prev.message) || "Could not preview model change.";
        render();
        return;
      }
      var plan = prev.result || {};
      var row = list(plan.targets).find(function (t) { return t.worker === target.workerId; }) || null;
      if (!plan.confirmation) {
        state.phase = null;
        state.pending = false;
        state.note = "";
        state.requestedModel = undefined;
        state.requestedEffort = undefined;
        state.error = (row && row.reason) ? actionableModelPlanReason(row.reason) : "No eligible change to apply.";
        render();
        return;
      }
      state.phase = "applying";
      state.note = (row && row.timing === "when_idle") ? "Queueing for when idle…" : "Queueing for next turn…";
      render();
      var appliedConfirmation = str(plan.confirmation);
      var appliedGeneration = row && typeof row.generation === "number" ? row.generation : null;
      var appliedSession = row && row.session ? str(row.session) : null;
      persistModelPending(target.workerId, {
        confirmation: appliedConfirmation,
        workerId: target.workerId,
        fence: str(target.model.fence),
        session: appliedSession,
        generation: appliedGeneration,
        roomId: target.roomId || null,
        keeperInbox: target.inbox || null,
        requestedModel: edit.model === undefined ? "__unset__" : edit.model,
        requestedEffort: edit.effort === undefined ? "__unset__" : edit.effort,
        at: Date.now()
      });
      var applySettled = false;
      var myApplyTimer = null;
      var myApplyAbort = createAbort();
      var activeLookupCleanups = [];
      var clearMyApplyTimer = function () {
        if (myApplyTimer !== null) {
          if (typeof root.clearTimeout === "function") root.clearTimeout(myApplyTimer);
          myApplyTimer = null;
        }
      };
      var cleanupAllInFlight = function () {
        clearMyApplyTimer();
        safeAbort(myApplyAbort);
        var listCopy = activeLookupCleanups.slice();
        activeLookupCleanups.length = 0;
        for (var c = 0; c < listCopy.length; c++) {
          try { listCopy[c](); } catch (_ignored) {}
        }
      };
      var settleAdmitted = function (receipt, skipRender) {
        if (applySettled) return;
        applySettled = true;
        cleanupAllInFlight();
        finalizeAdmitted(receipt, row, appliedConfirmation, appliedGeneration, appliedSession, skipRender);
      };
      var settleFailed = function (message, skipRender) {
        if (applySettled) return;
        applySettled = true;
        cleanupAllInFlight();
        persistModelPending(target.workerId, null);
        state.pendingApply = null;
        state.unknownAdmission = null;
        state.phase = null;
        state.pending = false;
        state.note = "";
        state.requestedModel = undefined;
        state.requestedEffort = undefined;
        state.error = message || "Could not apply model change.";
        if (!skipRender) render();
      };
      var enterUnknownAdmission = function (message) {
        if (applySettled) return;
        clearMyApplyTimer();
        state.pendingApply = null;
        state.phase = "unknown";
        state.pending = false;
        state.note = "";
        state.error = message || "Submission status unknown — check status before making another change.";
        state.unknownAdmission = {
          confirmation: appliedConfirmation,
          workerId: target.workerId,
          settleAdmitted: settleAdmitted,
          settleFailed: settleFailed,
          checkStatus: function () {
            if (applySettled || state.pending) return;
            runBoundedResultLookup("Checking model status…");
          }
        };
        render();
      };
      var runBoundedResultLookup = function (noteText) {
        if (applySettled) return;
        if (!appliedConfirmation || !actionAvailable("models.result")) {
          enterUnknownAdmission("Submission status unknown — refresh or reopen to check status.");
          return;
        }
        state.phase = "reconciling";
        state.pending = true;
        state.error = "";
        state.note = noteText || "Checking submission status…";
        state.pendingApply = {
          token: myToken,
          confirmation: appliedConfirmation,
          workerId: target.workerId,
          settleAdmitted: settleAdmitted,
          settleFailed: settleFailed
        };
        render();
        // Per-invocation timer & AbortController ownership: a late completion from lookup A can never clear lookup B's timer.
        var lookupDone = false;
        var myLookupTimer = null;
        var myLookupAbort = createAbort();
        var clearMyLookupTimer = function () {
          if (myLookupTimer !== null) {
            if (typeof root.clearTimeout === "function") root.clearTimeout(myLookupTimer);
            myLookupTimer = null;
          }
        };
        var cleanupThisLookup = function () {
          lookupDone = true;
          clearMyLookupTimer();
          safeAbort(myLookupAbort);
        };
        activeLookupCleanups.push(cleanupThisLookup);
        var removeCleanup = function () {
          var idx = activeLookupCleanups.indexOf(cleanupThisLookup);
          if (idx >= 0) activeLookupCleanups.splice(idx, 1);
        };
        if (typeof root.setTimeout === "function") {
          myLookupTimer = root.setTimeout(function () {
            myLookupTimer = null;
            if (lookupDone || applySettled) return;
            lookupDone = true;
            removeCleanup();
            safeAbort(myLookupAbort);
            enterUnknownAdmission("Status check timed out — check status before making another change.");
          }, MODEL_INLINE_RESULT_TIMEOUT_MS);
        }
        var resultActOpts = myLookupAbort ? { signal: myLookupAbort.signal, dismissOnAbort: true } : undefined;
        Promise.resolve(Portal.act("models.result", { confirmation: appliedConfirmation }, resultActOpts)).then(function (reconciled) {
          clearMyLookupTimer();
          removeCleanup();
          if (lookupDone || applySettled) return;
          lookupDone = true;
          var recReceipt = extractWorkerModelReceipt(reconciled, target.workerId);
          if (isExactAdmittedReceipt(recReceipt, appliedConfirmation, target.workerId)) {
            settleAdmitted(recReceipt);
            return;
          }
          if (isExactTerminalFailureReceipt(recReceipt, appliedConfirmation, target.workerId)) {
            settleFailed(recReceipt.error || (recReceipt.status === "superseded" ? "Model change was superseded." : "Could not apply model change."));
            return;
          }
          enterUnknownAdmission("Submission status could not be confirmed — check status before making another change.");
        }, function () {
          clearMyLookupTimer();
          removeCleanup();
          if (lookupDone || applySettled) return;
          lookupDone = true;
          enterUnknownAdmission("Connection lost while checking status — check status before making another change.");
        });
      };

      state.pendingApply = {
        token: myToken,
        confirmation: appliedConfirmation,
        workerId: target.workerId,
        settleAdmitted: settleAdmitted,
        settleFailed: settleFailed
      };
      var applyResponseHandled = false;
      if (typeof root.setTimeout === "function") {
        myApplyTimer = root.setTimeout(function () {
          myApplyTimer = null;
          if (applyResponseHandled || applySettled) return;
          applyResponseHandled = true;
          safeAbort(myApplyAbort);
          runBoundedResultLookup("Apply timed out — checking status…");
        }, MODEL_INLINE_APPLY_TIMEOUT_MS);
      }

      var applyActOpts = myApplyAbort ? { signal: myApplyAbort.signal, dismissOnAbort: true } : undefined;
      return Promise.resolve(Portal.act("models.apply", {
        scope: scope,
        edit: scopedEdit,
        confirmation: appliedConfirmation
      }, applyActOpts)).then(function (applied) {
        clearMyApplyTimer();
        if (applyResponseHandled || applySettled) return;
        applyResponseHandled = true;
        var isUncertain = Boolean(applied && !applied.ok && (applied.code === "unreachable" || applied.code === "uncertain"));
        if (!applied || isUncertain) {
          runBoundedResultLookup("Connection lost — checking status…");
          return;
        }
        var receipt = extractWorkerModelReceipt(applied, target.workerId);
        if (isExactAdmittedReceipt(receipt, appliedConfirmation, target.workerId)) {
          settleAdmitted(receipt);
          return;
        }
        if (!applied.ok || isExactTerminalFailureReceipt(receipt, appliedConfirmation, target.workerId)) {
          settleFailed(
            (receipt && receipt.error) ||
            (receipt && receipt.status === "superseded" ? "Model change was superseded." : "") ||
            str(applied && applied.message) ||
            "Could not apply model change."
          );
          return;
        }
        // Applied returned ok:true but with missing/mismatched receipt ID or unknown status -> do NOT assume admitted.
        runBoundedResultLookup("Receipt unconfirmed — checking status…");
      }, function () {
        clearMyApplyTimer();
        if (applyResponseHandled || applySettled) return;
        applyResponseHandled = true;
        runBoundedResultLookup("Connection lost — checking status…");
      });
    }, function (error) {
      clearMyPreviewTimer();
      if (state.submitToken !== myToken) return;
      state.phase = null;
      state.pending = false;
      state.note = "";
      state.error = str(error && error.message) || "Could not update model.";
      render();
    });
  }

  function submitCatalogRefresh(state, workerId, fence) {
    if (!workerId || !fence || state.pending || !actionAvailable("models.refresh")) return;
    state.pending = true;
    state.error = "";
    state.note = "Refreshing harness catalog…";
    render();
    Promise.resolve(Portal.act("models.refresh", { worker_id: workerId, fence: fence })).then(function (answer) {
      state.pending = false;
      if (answer && answer.ok) {
        state.error = "";
        state.note = "Catalog refresh requested.";
      } else {
        state.note = "";
        state.error = str(answer && answer.message) || "Could not refresh catalog.";
      }
      render();
    }, function (error) {
      state.pending = false;
      state.note = "";
      state.error = str(error && error.message) || "Could not refresh catalog.";
      render();
    });
  }

  var modelPopoverState = {
    scope: null,
    workerId: null,
    renderedDigest: null,
    headEl: null,
    titleEl: null,
    subEl: null,
    closeBtn: null,
    missingPinEl: null,
    refreshEl: null,
    refreshTextEl: null,
    refreshEntry: null,
    statusEl: null,
    statusTextEl: null,
    cancelQueuedEntry: null,
    listEl: null,
    choiceEntries: new Map(),
    settingsEl: null,
    timingCapEl: null,
    emptyEl: null,
    confirmEntry: null,
    noteEl: null,
    errorEl: null,
    feedbackSig: ""
  };

  function clearModelPopoverState() {
    modelPopoverState.scope = null;
    modelPopoverState.workerId = null;
    modelPopoverState.renderedDigest = null;
    modelPopoverState.listScrollInitialized = false;
    modelPopoverState.choiceEntries.forEach(function (entry) { entry.active = false; });
    modelPopoverState.choiceEntries.clear();
    if (modelPopoverState.confirmEntry) {
      modelPopoverState.confirmEntry.active = false;
      modelPopoverState.confirmEntry = null;
    }
    if (modelPopoverState.cancelQueuedEntry) {
      modelPopoverState.cancelQueuedEntry.active = false;
      modelPopoverState.cancelQueuedEntry = null;
    }
    if (modelPopoverState.refreshEntry) {
      modelPopoverState.refreshEntry.active = false;
      modelPopoverState.refreshEntry = null;
    }
    modelPopoverState.headEl = null;
    modelPopoverState.titleEl = null;
    modelPopoverState.subEl = null;
    modelPopoverState.closeBtn = null;
    modelPopoverState.missingPinEl = null;
    modelPopoverState.refreshEl = null;
    modelPopoverState.refreshTextEl = null;
    modelPopoverState.statusEl = null;
    modelPopoverState.statusTextEl = null;
    modelPopoverState.listEl = null;
    modelPopoverState.settingsEl = null;
    modelPopoverState.timingCapEl = null;
    modelPopoverState.emptyEl = null;
    modelPopoverState.noteEl = null;
    modelPopoverState.errorEl = null;
    modelPopoverState.feedbackSig = "";
    modelPopoverState.checkStatusBtn = null;
    modelPopoverState.dismissUnknownBtn = null;
    if (modelPopoverEl) modelPopoverEl.textContent = "";
  }

  function modelPopoverScopeOf(target) {
    if (!target) return null;
    if (target.roomId) return "room:" + target.roomId + "|w:" + target.workerId;
    return "keeper:" + target.alias + "|" + str(target.inbox) + "|w:" + target.workerId;
  }

  function modelPopoverChoiceKey(workerId, choiceValue) {
    return "model-pop:" + workerId + ":choice:" + choiceValue;
  }

  function modelPopoverFirstFocusKey(workerId) {
    var pendingKey = null;
    var currentKey = null;
    var firstKey = null;
    modelPopoverState.choiceEntries.forEach(function (entry) {
      if (!entry || !entry.key || !keyed.has(entry.key)) return;
      if (!firstKey) firstKey = entry.key;
      if (!pendingKey && entry.node && entry.node.className && entry.node.className.indexOf("is-pending") >= 0) {
        pendingKey = entry.key;
      }
      if (!currentKey && entry.node && entry.node.className && entry.node.className.indexOf("is-current") >= 0) {
        currentKey = entry.key;
      }
    });
    if (pendingKey) return pendingKey;
    if (currentKey) return currentKey;
    if (firstKey) return firstKey;
    var closeKey = "model-pop:" + workerId + ":close";
    return keyed.has(closeKey) ? closeKey : null;
  }

  function isMountedModelPopoverControl(expectedScope, entry, node) {
    if (!ui.modelPopover || !modelPopoverEl || modelPopoverEl.hidden) return false;
    if (!entry || !entry.active || !node || node.isConnected === false) return false;
    return modelPopoverState.scope === expectedScope;
  }

  function modelTimingKindOf(model) {
    var nextTurnModeObj = list(model && model.modes).find(function (m) { return m.mode === "next_turn"; }) || null;
    return (nextTurnModeObj && typeof nextTurnModeObj.applies === "string" && nextTurnModeObj.applies)
      ? nextTurnModeObj.applies
      : nextTurnModeObj && nextTurnModeObj.label === "Now" ? "now"
      : nextTurnModeObj && nextTurnModeObj.label === "Next start" ? "next_start" : "next_turn";
  }

  function modelChoiceAppliesLive(model, selectedVal) {
    var choices = list(model && model.choices);
    var currentDefault = model && model.default_model ? str(model.default_model) : null;
    if (selectedVal === MODEL_DEFAULT_VALUE) {
      if (!currentDefault) return true;
      var defEntry = choices.find(function (c) { return c.id === currentDefault; }) || null;
      return defEntry ? defEntry.applies_live !== false : true;
    }
    var picked = choices.find(function (c) { return c.id === selectedVal; }) || null;
    return picked ? picked.applies_live !== false : true;
  }

  function modelChoiceVariant(model, selectedVal) {
    if (selectedVal === MODEL_DEFAULT_VALUE) return null;
    var picked = list(model && model.choices).find(function (c) { return c.id === selectedVal; }) || null;
    return picked && typeof picked.variant === "string" ? picked.variant : null;
  }

  function modelEffectiveModes(model, selectedVal) {
    var rawModes = list(model && model.modes);
    var timingKind = modelTimingKindOf(model);
    if (modelChoiceAppliesLive(model, selectedVal) || timingKind === "next_start") return rawModes;
    return rawModes.map(function (m) {
      if (m.mode !== "next_turn") return m;
      return Object.assign({}, m, { enabled: false, reason: "Requires restart under this worker's current provider policy." });
    });
  }

  function modelChoiceExists(model, selectedVal) {
    if (!model) return false;
    if (selectedVal === MODEL_DEFAULT_VALUE) return Boolean(model.default_model);
    return list(model.choices).some(function (c) { return str(c.id) === selectedVal; });
  }

  function selectSingleCurrentChoiceValue(model) {
    if (!model) return null;
    var observedCurrent = (model.thread && model.thread_source === "observed")
      ? str(model.thread)
      : (model.last_turn ? str(model.last_turn) : "");
    if (!observedCurrent) return null;
    var choices = list(model.choices);
    var currentDefault = model.default_model ? str(model.default_model) : null;
    if (!model.configured && currentDefault) {
      var defEntry = choices.find(function (c) { return c.id === currentDefault; }) || null;
      var defResolved = defEntry ? str(defEntry.resolved_model || defEntry.id) : currentDefault;
      if (observedCurrent === currentDefault || observedCurrent === defResolved) {
        return MODEL_DEFAULT_VALUE;
      }
    }
    if (model.configured) {
      var cfgEntry = choices.find(function (c) {
        return c.id === model.configured && (c.id === observedCurrent || c.resolved_model === observedCurrent);
      }) || null;
      if (cfgEntry) return str(cfgEntry.id);
    }
    var exactEntry = choices.find(function (c) { return c.id === observedCurrent; }) || null;
    if (exactEntry) return str(exactEntry.id);
    var aliasEntry = choices.find(function (c) { return c.resolved_model === observedCurrent; }) || null;
    if (aliasEntry) return str(aliasEntry.id);
    return null;
  }

  function closeModelPopover(restoreFocus) {
    var prev = ui.modelPopover;
    ui.modelPopover = null;
    if (prev && prev.openerKey) {
      var prevBtn = keyed.get(prev.openerKey);
      if (prevBtn) setNodeAttrIfChanged(prevBtn, "aria-expanded", "false");
    }
    clearModelPopoverState();
    if (modelPopoverEl) modelPopoverEl.hidden = true;
    if (restoreFocus && prev && prev.openerKey) {
      focusKey(prev.openerKey);
    }
  }

  function openModelPopover(opts) {
    if (!opts || !opts.workerId) return;
    if (ui.modelPopover && ui.modelPopover.workerId === opts.workerId && ui.modelPopover.openerKey === opts.openerKey) {
      closeModelPopover(true);
      return;
    }
    if (ui.modelPopover && ui.modelPopover.openerKey) {
      var oldBtn = keyed.get(ui.modelPopover.openerKey);
      if (oldBtn) setNodeAttrIfChanged(oldBtn, "aria-expanded", "false");
    }
    closeManagement();
    var initialInbox = "";
    if (!opts.roomId && opts.alias) {
      var initKeeper = data.keepers.get(opts.alias) || null;
      initialInbox = initKeeper ? str(initKeeper.inbox) : "";
    }
    // An error or settled note from an earlier visit is stale; an in-flight, uncertain, or unsettled queued request keeps its own.
    var openState = ui.modelViews.get("worker:" + opts.workerId);
    if (openState && !openState.pending && !openState.unknownAdmission) {
      openState.error = "";
      if (!openState.noteChangeStatus) openState.note = "";
    }
    ui.modelPopover = {
      workerId: opts.workerId,
      roomId: opts.roomId || null,
      alias: opts.alias || null,
      inbox: initialInbox,
      openerKey: opts.openerKey || null
    };
    if (opts.openerKey) {
      var nextBtn = keyed.get(opts.openerKey);
      if (nextBtn) setNodeAttrIfChanged(nextBtn, "aria-expanded", "true");
    }
    renderModelPopover();
    var firstKey = modelPopoverFirstFocusKey(opts.workerId);
    if (firstKey) focusKey(firstKey);
  }

  function resolveModelPopoverTarget() {
    var pop = ui.modelPopover;
    if (!pop || !pop.workerId) return null;
    if (pop.roomId) {
      if (ui.roomId !== pop.roomId) return null;
      var room = roomById(pop.roomId);
      if (!room) return null;
      var agent = list(room.agents).find(function (a) { return workerIdOfAgent(a) === pop.workerId; }) || null;
      if (!agent) return null;
      var mRole = room.roles && room.roles.members ? room.roles.members[agent.id] : null;
      return {
        workerId: pop.workerId,
        roomId: room.id,
        agentId: agent.id,
        joinedAt: mRole ? str(mRole.joined_at) : "",
        alias: null,
        inbox: "",
        label: Portal.memberLabel(agent, room),
        model: agent.model || null
      };
    }
    if (pop.alias) {
      if (ui.roomId || ui.keeperAlias !== pop.alias) return null;
      var keeper = data.keepers.get(pop.alias) || null;
      if (!keeper || workerIdOfKeeper(keeper) !== pop.workerId) return null;
      if (pop.inbox && str(keeper.inbox) !== pop.inbox) return null;
      return {
        workerId: pop.workerId,
        roomId: null,
        alias: pop.alias,
        inbox: str(keeper.inbox),
        label: pop.alias,
        model: keeper.model || null
      };
    }
    return null;
  }

  function positionModelPopover() {
    if (!ui.modelPopover || modelPopoverEl.hidden) return;
    var vp = viewport();
    var pad = 8;
    var opener = ui.modelPopover.openerKey ? keyed.get(ui.modelPopover.openerKey) : null;
    var anchor = opener && typeof opener.getBoundingClientRect === "function" ? opener.getBoundingClientRect() : null;
    var popRect = typeof modelPopoverEl.getBoundingClientRect === "function" ? modelPopoverEl.getBoundingClientRect() : null;
    var popW = popRect && popRect.width > 0 ? popRect.width : Math.min(360, Math.max(180, vp.w - 2 * pad));
    var popH = popRect && popRect.height > 0 ? popRect.height : 220;
    var left = anchor ? anchor.left : Math.round((vp.w - popW) / 2);
    var top = anchor ? anchor.bottom + 6 : 80;
    if (anchor && top + popH > vp.h - pad && anchor.top - popH - 6 >= pad) {
      top = anchor.top - popH - 6;
    }
    left = Math.max(pad, Math.min(left, vp.w - popW - pad));
    top = Math.max(pad, Math.min(top, vp.h - popH - pad));
    modelPopoverEl.style.setProperty("left", px(Math.round(left)));
    modelPopoverEl.style.setProperty("top", px(Math.round(top)));
  }

  function renderModelPopover() {
    if (!modelPopoverEl) return;
    var target = resolveModelPopoverTarget();
    if (!target) {
      closeModelPopover(false);
      return;
    }
    var nextScope = modelPopoverScopeOf(target);
    var sameScope = modelPopoverState.scope === nextScope;
    var savedScroll = sameScope ? (modelPopoverEl.scrollTop || 0) : 0;
    var savedListScroll = sameScope && modelPopoverState.listEl ? (modelPopoverState.listEl.scrollTop || 0) : 0;
    if (!sameScope) {
      clearModelPopoverState();
      modelPopoverState.scope = nextScope;
      modelPopoverState.workerId = target.workerId;
    }
    var model = target.model;
    var workerId = target.workerId;
    var roomId = target.roomId;
    var summary = compactModelSummary(model, target.label, workerId);
    var stateKey = "worker:" + workerId;
    var state = modelViewState(stateKey, model, workerId);
    if (!ui.modelPopover) return;
    setNodeAttrIfChanged(modelPopoverEl, "aria-label", "Model choices for " + target.label);
    modelPopoverEl.hidden = false;

    var desiredChildren = [];
    if (!modelPopoverState.headEl) {
      var head = el("div", "model-pop-head");
      var meta = el("div", "model-pop-meta");
      var titleEl = el("span", "model-pop-title", target.label);
      var subEl = el("span", "model-pop-sub", summary.text);
      meta.appendChild(titleEl);
      meta.appendChild(subEl);
      head.appendChild(meta);
      var closeBtn = el("button", "icon-btn detail-close-btn");
      closeBtn.type = "button";
      closeBtn.setAttribute("aria-label", "Close model choices");
      closeBtn.appendChild(svgCloseIcon());
      var closeScope = nextScope;
      closeBtn.addEventListener("click", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        if (modelPopoverState.scope !== closeScope || !ui.modelPopover) return;
        closeModelPopover(true);
      });
      head.appendChild(closeBtn);
      modelPopoverState.headEl = head;
      modelPopoverState.titleEl = titleEl;
      modelPopoverState.subEl = subEl;
      modelPopoverState.closeBtn = closeBtn;
    }
    setNodeTextIfChanged(modelPopoverState.titleEl, target.label);
    setNodeTextIfChanged(modelPopoverState.subEl, summary.text);
    modelPopoverState.subEl.title = summary.title || summary.text;
    keep(modelPopoverState.closeBtn, "model-pop:" + workerId + ":close");
    desiredChildren.push(modelPopoverState.headEl);

    function showEmptyMessage(msg) {
      modelPopoverState.choiceEntries.forEach(function (entry) { entry.active = false; });
      modelPopoverState.choiceEntries.clear();
      if (modelPopoverState.confirmEntry) {
        modelPopoverState.confirmEntry.active = false;
        modelPopoverState.confirmEntry = null;
      }
      if (!modelPopoverState.emptyEl) {
        modelPopoverState.emptyEl = el("p", "detail-line model-muted", msg);
      } else {
        setNodeTextIfChanged(modelPopoverState.emptyEl, msg);
      }
      desiredChildren.push(modelPopoverState.emptyEl);
      reconcileChildren(modelPopoverEl, desiredChildren);
      modelPopoverEl.scrollTop = savedScroll;
      positionModelPopover();
    }

    if (!model) {
      if (modelPopoverState.cancelQueuedEntry) {
        modelPopoverState.cancelQueuedEntry.active = false;
        modelPopoverState.cancelQueuedEntry = null;
      }
      showEmptyMessage("Model: unknown");
      return;
    }

    var change = model.change || null;
    var nextTurnTimingKind = modelTimingKindOf(model);

    // A queued note from this popover stays until its change settles, then the status row takes over.
    // Its own request reaching a terminal status settles it, even if no queued frame was ever seen.
    // A snapshot that has not caught up yet (no change, or another request) keeps the note, unless
    // this request was already seen pending and has since been cleared or replaced.
    var noteWatch = state.noteChangeStatus;
    if (noteWatch && !state.pending) {
      var watchedChange = change && str(change.request_id) === noteWatch.requestId ? change : null;
      var watchedPending = Boolean(watchedChange && (watchedChange.status === "queued" || watchedChange.status === "applying"));
      if (watchedPending) noteWatch.seen = true;
      else if (watchedChange || noteWatch.seen) {
        state.note = "";
        state.noteChangeStatus = null;
      }
    }

    if (change) {
      var statusMeta = catalogMetaOf(model);
      // With a live catalog, name the choice by its label and the catalog's own timing; a busy
      // when-idle harness queues rather than "applying now".
      var targetLabel = change.requested_model
        ? (statusMeta ? choiceDisplayLabel(model, str(change.requested_model)) : str(change.requested_model))
        : "default";
      var pendingTiming = statusMeta && statusMeta.timing === "when_idle" ? "when idle"
        : nextTurnTimingKind === "now" ? "applying now" : nextTurnTimingKind === "next_start" ? "next start" : "next turn";
      var statusText = change.status === "queued"
        ? "Pending: " + targetLabel + " (" + pendingTiming + ")"
        : change.status === "applying" ? "Applying: " + targetLabel
        : change.status === "applied" ? "Applied: " + targetLabel
        : "Failed: " + (str(change.error) || "could not switch to " + targetLabel);
      var statusCls = "model-status is-" + str(change.status);
      if (!modelPopoverState.statusEl) {
        modelPopoverState.statusEl = el("div", statusCls);
        modelPopoverState.statusTextEl = el("span", "model-status-text", statusText);
      }
      if (modelPopoverState.statusEl.className !== statusCls) modelPopoverState.statusEl.className = statusCls;
      setNodeTextIfChanged(modelPopoverState.statusTextEl, statusText);
      var statusChildren = [modelPopoverState.statusTextEl];
      var canCancelQueued = Boolean(change.status === "queued" && change.mode === "next_turn" &&
        model.supported && model.fence && actionAvailable("worker.set_model"));
      if (canCancelQueued) {
        var cancelEntry = modelPopoverState.cancelQueuedEntry;
        if (!cancelEntry) {
          var cancelQueuedBtn = el("button", "pill-btn model-inline-btn", "Cancel");
          cancelQueuedBtn.type = "button";
          cancelEntry = { node: cancelQueuedBtn, active: true, ctx: { scope: nextScope, renderedFence: str(model.fence) } };
          cancelQueuedBtn.addEventListener("click", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            if (!isMountedModelPopoverControl(cancelEntry.ctx.scope, cancelEntry, cancelQueuedBtn)) return;
            var live = resolveModelPopoverTarget();
            var liveModel = live && live.model;
            var liveChange = liveModel && liveModel.change;
            if (!live || modelPopoverScopeOf(live) !== cancelEntry.ctx.scope || !liveModel || !liveModel.supported ||
                !liveModel.fence || str(liveModel.fence) !== cancelEntry.ctx.renderedFence ||
                !liveChange || liveChange.status !== "queued" || liveChange.mode !== "next_turn" ||
                !actionAvailable("worker.set_model")) {
              renderModelPopover();
              return;
            }
            var liveState = modelViewState("worker:" + live.workerId, liveModel, live.workerId);
            if (liveState.pending || liveState.unknownAdmission) return;
            submitModelChange(liveState, "model-pop:" + live.workerId, live.workerId, live.roomId, str(liveModel.fence), null, "cancel_queued", false);
          });
          modelPopoverState.cancelQueuedEntry = cancelEntry;
        }
        cancelEntry.active = true;
        cancelEntry.ctx.renderedFence = str(model.fence);
        cancelEntry.node.disabled = state.pending;
        keep(cancelEntry.node, "model-pop:" + workerId + ":cancel-queued");
        statusChildren.push(cancelEntry.node);
      } else if (modelPopoverState.cancelQueuedEntry) {
        modelPopoverState.cancelQueuedEntry.active = false;
        modelPopoverState.cancelQueuedEntry = null;
      }
      reconcileChildren(modelPopoverState.statusEl, statusChildren);
      desiredChildren.push(modelPopoverState.statusEl);
    } else if (modelPopoverState.cancelQueuedEntry) {
      modelPopoverState.cancelQueuedEntry.active = false;
      modelPopoverState.cancelQueuedEntry = null;
    }

    if (!model.supported) {
      showEmptyMessage(str(model.unsupported_reason) || "Model switching is not supported for this session.");
      return;
    }
    var canWriteModel = Boolean(model.fence && (actionAvailable("worker.set_model") || canUseModelPlanActions(model)));
    if (!canWriteModel) {
      showEmptyMessage("Model changes are currently read-only.");
      return;
    }

    var choices = list(model.choices);
    var currentFence = str(model.fence);
    var currentDigest = catalogDigestOf(model);
    var currentDefault = model.default_model ? str(model.default_model) : null;
    var catalogMeta = catalogMetaOf(model);
    var writeBlockedReason = catalogWriteBlockedReason(model);

    if (modelPopoverState.renderedDigest && currentDigest && modelPopoverState.renderedDigest !== currentDigest) {
      invalidateModelSelection(state, "Live model catalog changed — review updated options before applying.");
    }
    modelPopoverState.renderedDigest = currentDigest;

    var missingPins = missingPinsOf(model);
    if (missingPins.model || missingPins.effort) {
      var missingParts = [];
      if (missingPins.model) missingParts.push("model " + missingPins.model);
      if (missingPins.effort) missingParts.push("effort " + missingPins.effort);
      var missingMsg = "Saved pin missing from live catalog: " + missingParts.join(", ") + " (kept untouched).";
      if (!modelPopoverState.missingPinEl) modelPopoverState.missingPinEl = el("div", "model-pop-missing-pin", missingMsg);
      else setNodeTextIfChanged(modelPopoverState.missingPinEl, missingMsg);
      desiredChildren.push(modelPopoverState.missingPinEl);
    }

    if (catalogMeta) {
      var refreshCls = "model-pop-refresh" + (writeBlockedReason ? " is-warn" : "");
      var refreshInfo = writeBlockedReason
        ? writeBlockedReason
        : catalogMeta.refresh_status === "pending"
          ? "Refreshing catalog…"
          : catalogMeta.refresh_mode === "restart_same_session"
            ? "Catalog reloads on same-session restart"
            : "Catalog live";
      if (!modelPopoverState.refreshEl) {
        modelPopoverState.refreshEl = el("div", refreshCls);
        modelPopoverState.refreshTextEl = el("span", "model-pop-refresh-text", refreshInfo);
      }
      if (modelPopoverState.refreshEl.className !== refreshCls) modelPopoverState.refreshEl.className = refreshCls;
      setNodeTextIfChanged(modelPopoverState.refreshTextEl, refreshInfo);
      var refreshChildren = [modelPopoverState.refreshTextEl];
      if (catalogMeta.refresh_mode === "live" && actionAvailable("models.refresh") && currentFence) {
        var refEntry = modelPopoverState.refreshEntry;
        if (!refEntry) {
          var refBtn = el("button", "pill-btn model-inline-btn", "Refresh");
          refBtn.type = "button";
          refEntry = { node: refBtn, active: true, ctx: { scope: nextScope, workerId: workerId, renderedFence: currentFence } };
          refBtn.addEventListener("pointerdown", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          });
          refBtn.addEventListener("click", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            if (!isMountedModelPopoverControl(refEntry.ctx.scope, refEntry, refBtn)) return;
            var live = resolveModelPopoverTarget();
            var liveModel = live && live.model;
            var liveMeta = catalogMetaOf(liveModel);
            if (!live || modelPopoverScopeOf(live) !== refEntry.ctx.scope || live.workerId !== refEntry.ctx.workerId ||
                !liveModel || str(liveModel.fence) !== refEntry.ctx.renderedFence ||
                !liveMeta || liveMeta.refresh_mode !== "live" || liveMeta.refresh_status === "pending" ||
                !actionAvailable("models.refresh")) {
              renderModelPopover();
              return;
            }
            submitCatalogRefresh(modelViewState("worker:" + live.workerId, liveModel, live.workerId), live.workerId, str(liveModel.fence));
          });
          modelPopoverState.refreshEntry = refEntry;
        }
        refEntry.active = true;
        refEntry.ctx.workerId = workerId;
        refEntry.ctx.renderedFence = currentFence;
        refEntry.node.disabled = state.pending || catalogMeta.refresh_status === "pending";
        keep(refEntry.node, "model-pop:" + workerId + ":refresh");
        refreshChildren.push(refEntry.node);
      } else if (modelPopoverState.refreshEntry) {
        modelPopoverState.refreshEntry.active = false;
        modelPopoverState.refreshEntry = null;
      }
      reconcileChildren(modelPopoverState.refreshEl, refreshChildren);
      desiredChildren.push(modelPopoverState.refreshEl);
    } else if (modelPopoverState.refreshEntry) {
      modelPopoverState.refreshEntry.active = false;
      modelPopoverState.refreshEntry = null;
    }

    if (state.targetWorkerId && state.targetWorkerId !== workerId) {
      state.targetWorkerId = workerId;
      invalidateModelSelection(state, "Worker changed — review and select again.");
    } else {
      state.targetWorkerId = workerId;
    }
    if (state.confirmation) {
      var conf = state.confirmation;
      var confModes = modelEffectiveModes(model, conf.selectedModel);
      var confModeObj = confModes.find(function (m) { return m.mode === conf.mode; }) || null;
      var confValid =
        conf.workerId === workerId &&
        conf.fence === currentFence &&
        modelChoiceExists(model, conf.selectedModel) &&
        conf.resolvedModel === resolvedModelForChoice(model, conf.selectedModel) &&
        conf.appliesLive === modelChoiceAppliesLive(model, conf.selectedModel) &&
        conf.variant === modelChoiceVariant(model, conf.selectedModel) &&
        Boolean(confModeObj && confModeObj.enabled && confModeObj.requires_confirmation) &&
        (conf.selectedModel !== MODEL_DEFAULT_VALUE || conf.defaultModel === currentDefault);
      if (!confValid) {
        invalidateModelSelection(state, "Worker state or model options changed — review and select again before confirming.");
      }
    }

    var currentChoiceValue = selectSingleCurrentChoiceValue(model);
    // The choice a queued or applying change targets; an effort-only plan targets no new choice.
    var pendingChoiceValue = null;
    var pendingChoiceTag = "";
    if (change && (change.status === "queued" || change.status === "applying") &&
        !(change.plan && change.plan.model_omitted)) {
      pendingChoiceValue = change.requested_model ? str(change.requested_model) : MODEL_DEFAULT_VALUE;
      pendingChoiceTag = change.status === "applying" ? "Applying" : "Queued";
    }
    var options = [];
    if (currentDefault) {
      options.push({
        value: MODEL_DEFAULT_VALUE,
        label: "Default (" + currentDefault + ")",
        isCurrent: currentChoiceValue === MODEL_DEFAULT_VALUE
      });
    }
    choices.forEach(function (choice) {
      var cid = str(choice.id);
      options.push({
        value: cid,
        label: str(choice.label || choice.id),
        isCurrent: currentChoiceValue === cid
      });
    });

    if (!options.length) {
      showEmptyMessage(
        writeBlockedReason
          ? "No live model options available."
          : catalogMeta && catalogMeta.refresh_status === "pending"
            ? "Refreshing live model list…"
            : "Waiting for live model list…"
      );
      return;
    }

    if (!modelPopoverState.listEl) {
      modelPopoverState.listEl = el("div", "model-pop-list");
      modelPopoverState.listEl.setAttribute("role", "menu");
    }
    var activeValues = new Set();
    var desiredChoiceNodes = [];
    options.forEach(function (opt) {
      activeValues.add(opt.value);
      var key = modelPopoverChoiceKey(workerId, opt.value);
      var entry = modelPopoverState.choiceEntries.get(opt.value);
      if (!entry) {
        var btn = el("button", "model-pop-choice");
        btn.type = "button";
        btn.setAttribute("role", "menuitemradio");
        var labelSpan = el("span", "model-pop-choice-label", opt.label);
        var tagSpan = el("span", "model-pop-choice-tag", "✓");
        var pendingSpan = el("span", "model-pop-choice-pending", "");
        btn.appendChild(labelSpan);
        entry = {
          node: btn,
          labelEl: labelSpan,
          tagEl: tagSpan,
          pendingEl: pendingSpan,
          key: key,
          active: true,
          ctx: {
            scope: nextScope,
            choiceValue: opt.value,
            renderedFence: currentFence,
            renderedDigest: currentDigest,
            renderedResolved: resolvedModelForChoice(model, opt.value),
            renderedAppliesLive: modelChoiceAppliesLive(model, opt.value),
            renderedVariant: modelChoiceVariant(model, opt.value),
            renderedDefault: currentDefault
          }
        };
        btn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        btn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedModelPopoverControl(entry.ctx.scope, entry, btn)) return;
          var live = resolveModelPopoverTarget();
          var liveModel = live && live.model;
          var liveWritable = Boolean(liveModel && liveModel.supported && liveModel.fence &&
            (actionAvailable("worker.set_model") || canUseModelPlanActions(liveModel)));
          if (!live || modelPopoverScopeOf(live) !== entry.ctx.scope || !liveWritable) {
            renderModelPopover();
            return;
          }
          var liveBlocked = catalogWriteBlockedReason(liveModel);
          var liveState = modelViewState("worker:" + live.workerId, liveModel, live.workerId);
          if (liveBlocked) {
            liveState.error = liveBlocked;
            renderModelPopover();
            return;
          }
          if (liveState.pending || liveState.unknownAdmission) return;
          var liveFence = str(liveModel.fence);
          var liveDigest = catalogDigestOf(liveModel);
          var liveDefault = liveModel.default_model ? str(liveModel.default_model) : null;
          var val = entry.ctx.choiceValue;
          var liveResolved = resolvedModelForChoice(liveModel, val);
          var liveAppliesLive = modelChoiceAppliesLive(liveModel, val);
          var liveVariant = modelChoiceVariant(liveModel, val);
          // Pre-paint drift guard: if fence, catalog digest, binding, default, or choice changed before click, invalidate with zero POSTs.
          if (liveFence !== entry.ctx.renderedFence ||
              liveDigest !== entry.ctx.renderedDigest ||
              !modelChoiceExists(liveModel, val) ||
              liveResolved !== entry.ctx.renderedResolved ||
              liveAppliesLive !== entry.ctx.renderedAppliesLive ||
              liveVariant !== entry.ctx.renderedVariant ||
              (val === MODEL_DEFAULT_VALUE && liveDefault !== entry.ctx.renderedDefault)) {
            invalidateModelSelection(liveState, "Worker state or model options changed — review and select again.");
            renderModelPopover();
            return;
          }
          var liveModes = modelEffectiveModes(liveModel, val);
          var liveTiming = modelTimingKindOf(liveModel);
          var directMode = liveModes.find(function (m) { return m.mode === "next_turn" && m.enabled && !m.requires_confirmation; }) || null;
          var fallbackMode = liveModes.find(function (m) { return m.enabled; }) || null;
          var nextTurnMode = liveModes.find(function (m) { return m.mode === "next_turn"; }) || null;
          // A confirmed plan queues for the next turn even while the worker is busy, where the
          // legacy next_turn mode is disabled. Restart and confirmation paths stay on the legacy flow.
          var planEligible = canUseModelPlanActions(liveModel) && liveAppliesLive && liveTiming !== "next_start" &&
            !(nextTurnMode && nextTurnMode.requires_confirmation);
          liveState.selectedModel = val;
          liveState.userTouchedModel = true;
          liveState.selectedWorkerId = live.workerId;
          liveState.selectedFence = liveFence;
          liveState.selectedDefaultModel = liveDefault;
          liveState.selectedResolvedModel = liveResolved;
          liveState.error = "";
          liveState.note = "";
          liveState.noteChangeStatus = null;
          var modelArg = val === MODEL_DEFAULT_VALUE ? null : val;
          if (planEligible && (directMode || !fallbackMode)) {
            liveState.mode = "next_turn";
            liveState.confirmation = null;
            var prevModelVal = liveModel.configured !== undefined ? liveModel.configured : (liveModel.thread_source === "observed" ? liveModel.thread : null);
            var planEdit = { model: modelArg };
            var undoEdit = prevModelVal !== undefined ? { model: prevModelVal } : null;
            // A compound choice (base model + effort) must name both axes.
            var picked = val === MODEL_DEFAULT_VALUE ? null
              : list(liveModel.choices).find(function (c) { return str(c.id) === val; }) || null;
            if (picked && picked.base_model && picked.effort) {
              planEdit.effort = str(picked.effort);
              // Undo must restore both prior axes exactly, or it is not an undo. Only a saved model pin
              // plus a saved effort pin round-trips: the planner refuses a compound effort reset, and
              // pinning the observed effort would not restore an unpinned default. Otherwise no Undo.
              var prevModelPin = liveModel.configured;
              var prevEffortPin = liveModel.configured_effort;
              if (typeof prevModelPin === "string" && prevModelPin && typeof prevEffortPin === "string" && prevEffortPin) {
                undoEdit = { model: prevModelPin, effort: prevEffortPin };
              } else {
                undoEdit = null;
              }
            }
            submitModelPlanInline(liveState, live, planEdit, undoEdit);
            return;
          }
          if (directMode) {
            liveState.mode = directMode.mode;
            liveState.confirmation = null;
            submitModelChange(liveState, "model-pop:" + live.workerId, live.workerId, live.roomId, liveFence, modelArg, directMode.mode, false, liveTiming);
            return;
          }
          if (fallbackMode) {
            liveState.mode = fallbackMode.mode;
            liveState.userTouchedMode = true;
            liveState.confirmation = {
              workerId: live.workerId,
              fence: liveFence,
              selectedModel: val,
              mode: fallbackMode.mode,
              resolvedModel: liveResolved,
              appliesLive: liveAppliesLive,
              variant: liveVariant,
              defaultModel: liveDefault
            };
            renderModelPopover();
            focusKey("model-pop:" + live.workerId + ":confirm");
          } else {
            var firstModeReason = (liveModes.find(function (m) { return m && m.reason; }) || {}).reason;
            liveState.error = str((nextTurnMode && nextTurnMode.reason) || firstModeReason) ||
              "No switch mode is currently available for that model.";
            renderModelPopover();
          }
        });
        modelPopoverState.choiceEntries.set(opt.value, entry);
      }
      entry.active = true;
      entry.key = key;
      entry.ctx.renderedFence = currentFence;
      entry.ctx.renderedDigest = currentDigest;
      entry.ctx.renderedResolved = resolvedModelForChoice(model, opt.value);
      entry.ctx.renderedAppliesLive = modelChoiceAppliesLive(model, opt.value);
      entry.ctx.renderedVariant = modelChoiceVariant(model, opt.value);
      entry.ctx.renderedDefault = currentDefault;
      var isPendingChoice = pendingChoiceValue !== null && opt.value === pendingChoiceValue;
      var cls = "model-pop-choice" + (opt.isCurrent ? " is-current" : "") + (isPendingChoice ? " is-pending" : "");
      if (entry.node.className !== cls) entry.node.className = cls;
      entry.node.disabled = state.pending || Boolean(state.unknownAdmission) || Boolean(writeBlockedReason);
      entry.node.title = opt.label;
      setNodeAttrIfChanged(entry.node, "aria-checked", opt.isCurrent ? "true" : "false");
      setNodeTextIfChanged(entry.labelEl, opt.label);
      setNodeTextIfChanged(entry.pendingEl, isPendingChoice ? pendingChoiceTag : "");
      var choiceChildren = [entry.labelEl];
      if (isPendingChoice) choiceChildren.push(entry.pendingEl);
      if (opt.isCurrent) choiceChildren.push(entry.tagEl);
      reconcileChildren(entry.node, choiceChildren);
      keep(entry.node, key);
      desiredChoiceNodes.push(entry.node);
    });
    Array.from(modelPopoverState.choiceEntries.keys()).forEach(function (k) {
      if (!activeValues.has(k)) {
        var staleEntry = modelPopoverState.choiceEntries.get(k);
        if (staleEntry) staleEntry.active = false;
        modelPopoverState.choiceEntries.delete(k);
      }
    });
    reconcileChildren(modelPopoverState.listEl, desiredChoiceNodes);
    // Feedback (error, note, confirmation) is inserted here, above the choices and settings, so it
    // stays inside the popover's scroll window.
    var feedbackAt = desiredChildren.length;
    desiredChildren.push(modelPopoverState.listEl);

    // Dynamic catalog setting descriptors: never borrow choices[0] when the model is unknown,
    // name the model effort belongs to, explain unsupported/unknown states, and disable effort while a switch is pending.
    var exactChoice = resolvedChoiceForModel(model);
    var observedModelId = (model.thread && model.thread_source === "observed")
      ? str(model.thread)
      : (model.last_turn ? str(model.last_turn) : "");
    var observedVerified = Boolean(model.thread && model.thread_source === "observed");
    var knownModelId = exactChoice
      ? str(exactChoice.id)
      : (observedModelId || (model.configured ? str(model.configured) : (model.default_model ? str(model.default_model) : "")));
    var knownModelName = exactChoice
      ? str(exactChoice.label || exactChoice.id)
      : (knownModelId ? choiceDisplayLabel(model, knownModelId) : "");
    var isPendingSwitch = Boolean(
      (change && (change.status === "queued" || change.status === "applying")) ||
      summary.isPending
    );
    var pendingSwitchTarget = "";
    if (change && (change.status === "queued" || change.status === "applying")) {
      if (change.plan && change.plan.model_omitted) pendingSwitchTarget = "";
      else if (change.requested_model === null) pendingSwitchTarget = "Default";
      else if (change.requested_model) pendingSwitchTarget = choiceDisplayLabel(model, str(change.requested_model));
    }
    var pendingEffortNote = isPendingSwitch
      ? (change && change.status === "applying"
        ? (pendingSwitchTarget ? ("Applying switch to " + pendingSwitchTarget + "…") : "Applying pending change…")
        : (pendingSwitchTarget
          ? ("Available after the switch to " + pendingSwitchTarget + ", or cancel it.")
          : "Available after the pending change completes, or cancel it."))
      : (!observedVerified
        ? "Select a model first to set effort — current model is unknown."
        : "");
    var activeSettings = exactChoice ? settingsForModel(model, exactChoice) : [];
    var hasEffortSetting = activeSettings.some(function (s) { return s && s.id === "effort"; });
    var settingsWrap = el("div", "model-pop-settings");
    var canPlanApply = Boolean(actionAvailable("models.preview") && actionAvailable("models.apply"));
    if (!exactChoice) {
      var unkBlock = el("div", "model-pop-setting");
      unkBlock.setAttribute("data-setting-id", "effort");
      unkBlock.setAttribute("data-effort-state", knownModelName ? "model-outside-catalog" : "model-unknown");
      var unkRow = el("div", "model-pop-effort-status");
      unkRow.appendChild(el("span", "model-pop-setting-label", "Effort"));
      unkRow.appendChild(el("span", null, knownModelName
        ? ("Effort unavailable: " + knownModelName + " is not in the model list")
        : "Effort unavailable: model unknown"));
      unkBlock.appendChild(unkRow);
      settingsWrap.appendChild(unkBlock);
    } else {
      if (!hasEffortSetting) {
        var unsupBlock = el("div", "model-pop-setting");
        unsupBlock.setAttribute("data-setting-id", "effort");
        unsupBlock.setAttribute("data-effort-state", "unsupported");
        var unsupRow = el("div", "model-pop-effort-status");
        unsupRow.appendChild(el("span", "model-pop-setting-label", "Effort"));
        unsupRow.appendChild(el("span", null, "Not supported by " + knownModelName));
        unsupBlock.appendChild(unsupRow);
        settingsWrap.appendChild(unsupBlock);
      }
      activeSettings.forEach(function (setting) {
        var sBlock = el("div", "model-pop-setting");
        sBlock.setAttribute("data-setting-id", setting.id);
        var values = list(setting.values);
        var isEffort = setting.id === "effort";
        var settingTitle = isEffort
          ? (str(setting.label || "Effort") + " for " + knownModelName)
          : str(setting.label || setting.id);
        var currentValId = isEffort
          ? compatibleEffortValue(model, exactChoice, observedEffortOf(model) || str(setting.current_id) || "")
          : str(setting.current_id);
        var writableEffort = Boolean(isEffort && setting.writable === true && canPlanApply && !writeBlockedReason && !isPendingSwitch && observedVerified && values.length > 0);
        if (setting.kind === "ordered" && setting.writable === true && values.length > 0) {
          var currentIdx = values.findIndex(function (v) { return str(v.id) === currentValId; });
          var safeIdx = currentIdx >= 0 ? currentIdx : 0;
          var headRow = el("div", "model-pop-setting-head");
          headRow.appendChild(el("label", "model-pop-setting-label", settingTitle));
          var outEl = el("output", "model-pop-setting-out", currentIdx >= 0 ? str(values[currentIdx].label || values[currentIdx].id) : "unknown");
          headRow.appendChild(outEl);
          sBlock.appendChild(headRow);
          var range = el("input", "model-pop-slider");
          range.type = "range";
          range.min = "0";
          range.max = String(Math.max(0, values.length - 1));
          range.step = "1";
          range.value = String(safeIdx);
          range.disabled = state.pending || Boolean(state.unknownAdmission) || !writableEffort;
          range.setAttribute("aria-label", settingTitle);
          range.setAttribute("aria-valuetext", currentIdx >= 0 ? str(values[currentIdx].label || values[currentIdx].id) : "unknown");
          range.setAttribute("data-effort-observed", currentIdx >= 0 ? "true" : "false");
          var pct = currentIdx >= 0 && values.length > 1 ? Math.round((safeIdx / (values.length - 1)) * 100) : 0;
          range.style.setProperty("--done", pct + "%");
          keep(range, "model-pop:" + workerId + ":setting:" + setting.id);
          var levelsRow = el("div", "model-pop-levels");
          var levelBtns = [];
          var renderFenceSnap = currentFence;
          var renderDigestSnap = currentDigest;
          var renderScopeSnap = nextScope;
          var commitSettingValue = function (valObj) {
            if (!valObj || !writableEffort) return;
            var live = resolveModelPopoverTarget();
            var liveModel = live && live.model;
            var liveCh = liveModel && liveModel.change;
            if (!live || modelPopoverScopeOf(live) !== renderScopeSnap || !liveModel ||
                str(liveModel.fence) !== renderFenceSnap || catalogDigestOf(liveModel) !== renderDigestSnap ||
                catalogWriteBlockedReason(liveModel) ||
                (liveCh && (liveCh.status === "queued" || liveCh.status === "applying"))) {
              renderModelPopover();
              return;
            }
            var liveState = modelViewState("worker:" + live.workerId, liveModel, live.workerId);
            if (liveState.pending || liveState.unknownAdmission) return;
            var liveChoice = resolvedChoiceForModel(liveModel);
            var rawPrevEff = liveModel.configured_effort !== undefined ? liveModel.configured_effort : (observedEffortOf(liveModel) || null);
            var prevEff = rawPrevEff ? (compatibleEffortValue(liveModel, liveChoice, rawPrevEff) || null) : null;
            submitModelPlanInline(liveState, live, { effort: str(valObj.id) }, prevEff ? { effort: str(prevEff) } : null);
          };
          var syncPreview = function (idx) {
            var item = values[idx];
            if (!item) return;
            outEl.textContent = str(item.label || item.id);
            range.setAttribute("aria-valuetext", str(item.label || item.id));
            range.setAttribute("data-effort-observed", "true");
            var p = values.length > 1 ? Math.round((idx / (values.length - 1)) * 100) : 0;
            range.style.setProperty("--done", p + "%");
            levelBtns.forEach(function (b, bIdx) { b.classList.toggle("is-chosen", bIdx === idx); });
          };
          range.addEventListener("pointerdown", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          });
          // Dragging/keyboard input updates readout ONLY; commits strictly on release (change).
          range.addEventListener("input", function () {
            if (!writableEffort) return;
            syncPreview(Number(range.value) || 0);
          });
          range.addEventListener("change", function () {
            if (!writableEffort) return;
            var idx = Number(range.value) || 0;
            syncPreview(idx);
            commitSettingValue(values[idx]);
          });
          values.forEach(function (valObj, vIdx) {
            var lvlBtn = el("button", "model-pop-level-btn" + (vIdx === currentIdx ? " is-chosen" : ""), str(valObj.label || valObj.id));
            lvlBtn.type = "button";
            lvlBtn.disabled = state.pending || Boolean(state.unknownAdmission) || !writableEffort;
            if (valObj.description) lvlBtn.title = str(valObj.description);
            keep(lvlBtn, "model-pop:" + workerId + ":setting:" + setting.id + ":" + str(valObj.id));
            lvlBtn.addEventListener("pointerdown", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            });
            lvlBtn.addEventListener("click", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
              if (!writableEffort) return;
              range.value = String(vIdx);
              syncPreview(vIdx);
              commitSettingValue(valObj);
            });
            levelBtns.push(lvlBtn);
            levelsRow.appendChild(lvlBtn);
          });
          sBlock.appendChild(range);
          sBlock.appendChild(levelsRow);
          if (isEffort && pendingEffortNote) {
            sBlock.appendChild(el("p", "model-pop-effort-note", pendingEffortNote));
          }
        } else if (setting.kind === "choice" && setting.writable === true && values.length > 0) {
          var cHead = el("div", "model-pop-setting-head");
          cHead.appendChild(el("span", "model-pop-setting-label", settingTitle));
          sBlock.appendChild(cHead);
          var cList = el("div", "model-pop-list");
          cList.setAttribute("role", "menu");
          var cFenceSnap = currentFence;
          var cDigestSnap = currentDigest;
          var cScopeSnap = nextScope;
          values.forEach(function (valObj) {
            var isCur = str(valObj.id) === currentValId;
            var cBtn = el("button", "model-pop-choice is-setting-choice" + (isCur ? " is-current" : ""));
            cBtn.type = "button";
            cBtn.setAttribute("role", "menuitemradio");
            cBtn.setAttribute("aria-checked", isCur ? "true" : "false");
            cBtn.disabled = state.pending || Boolean(state.unknownAdmission) || !writableEffort;
            cBtn.title = valObj.description ? str(valObj.description) : str(valObj.label || valObj.id);
            cBtn.appendChild(el("span", "model-pop-choice-label", str(valObj.label || valObj.id)));
            if (isCur) cBtn.appendChild(el("span", "model-pop-choice-tag", "✓"));
            keep(cBtn, "model-pop:" + workerId + ":setting:" + setting.id + ":" + str(valObj.id));
            cBtn.addEventListener("pointerdown", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            });
            cBtn.addEventListener("click", function (event) {
              if (event && typeof event.stopPropagation === "function") event.stopPropagation();
              if (!writableEffort) return;
              var live = resolveModelPopoverTarget();
              var liveModel = live && live.model;
              var liveCh = liveModel && liveModel.change;
              if (!live || modelPopoverScopeOf(live) !== cScopeSnap || !liveModel ||
                  str(liveModel.fence) !== cFenceSnap || catalogDigestOf(liveModel) !== cDigestSnap ||
                  catalogWriteBlockedReason(liveModel) ||
                  (liveCh && (liveCh.status === "queued" || liveCh.status === "applying"))) {
                renderModelPopover();
                return;
              }
              var liveState = modelViewState("worker:" + live.workerId, liveModel, live.workerId);
              if (liveState.pending || liveState.unknownAdmission) return;
              var prevEff = liveModel.configured_effort !== undefined ? liveModel.configured_effort : (observedEffortOf(liveModel) || null);
              submitModelPlanInline(liveState, live, { effort: str(valObj.id) }, prevEff ? { effort: str(prevEff) } : null);
            });
            cList.appendChild(cBtn);
          });
          sBlock.appendChild(cList);
          if (isEffort && pendingEffortNote) {
            sBlock.appendChild(el("p", "model-pop-effort-note", pendingEffortNote));
          }
        } else {
          // Unknown or non-writable setting: strictly read-only, zero write permission.
          var roRow = el("div", "model-pop-readonly");
          roRow.setAttribute("data-readonly", "true");
          roRow.appendChild(el("span", "model-pop-setting-label", settingTitle));
          roRow.appendChild(el("span", "model-pop-setting-out", settingValueLabel(setting, currentValId) + " (read-only)"));
          sBlock.appendChild(roRow);
        }
        settingsWrap.appendChild(sBlock);
      });
    }
    modelPopoverState.settingsEl = settingsWrap;
    desiredChildren.push(settingsWrap);

    if (catalogMeta && catalogMeta.timing) {
      var capMsg = catalogMeta.timing === "when_idle" ? "Applies when idle" : "Applies next turn";
      if (!modelPopoverState.timingCapEl) modelPopoverState.timingCapEl = el("div", "model-pop-cap", capMsg);
      else setNodeTextIfChanged(modelPopoverState.timingCapEl, capMsg);
      desiredChildren.push(modelPopoverState.timingCapEl);
    }

    var confirmNode = null;
    if (state.confirmation && state.confirmation.workerId === workerId) {
      var confirmModes = modelEffectiveModes(model, state.confirmation.selectedModel);
      var confirmModeObj = confirmModes.find(function (m) { return m.mode === state.confirmation.mode; }) || null;
      var warnText = (confirmModeObj && confirmModeObj.warning) || "This change requires restarting the worker.";
      var confirmLabel = confirmModeObj && confirmModeObj.mode === "restart_fresh" ? "Confirm new session" : "Confirm restart";
      var confirmEntry = modelPopoverState.confirmEntry;
      if (!confirmEntry) {
        var confirmBox = el("div", "model-pop-confirm");
        var warnEl = el("p", "detail-line", warnText);
        var actions = el("div", "model-pop-actions");
        var confirmBtn = el("button", "pill-btn", confirmLabel);
        confirmBtn.type = "button";
        var cancelBtn = el("button", "pill-btn", "Cancel");
        cancelBtn.type = "button";
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
        confirmBox.appendChild(warnEl);
        confirmBox.appendChild(actions);
        confirmEntry = {
          node: confirmBox,
          warnEl: warnEl,
          confirmBtn: confirmBtn,
          cancelBtn: cancelBtn,
          active: true,
          ctx: { scope: nextScope, renderedFence: currentFence }
        };
        confirmBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        confirmBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedModelPopoverControl(confirmEntry.ctx.scope, confirmEntry, confirmBtn)) return;
          var live = resolveModelPopoverTarget();
          var liveModel = live && live.model;
          if (!live || modelPopoverScopeOf(live) !== confirmEntry.ctx.scope || !liveModel || !liveModel.supported ||
              !liveModel.fence || !actionAvailable("worker.set_model")) {
            renderModelPopover();
            return;
          }
          var liveState = modelViewState("worker:" + live.workerId, liveModel, live.workerId);
          var c = liveState.confirmation;
          if (!c || liveState.pending) return;
          var liveFence = str(liveModel.fence);
          var liveDefault = liveModel.default_model ? str(liveModel.default_model) : null;
          var liveModes = modelEffectiveModes(liveModel, c.selectedModel);
          var liveModeObj = liveModes.find(function (m) { return m.mode === c.mode; }) || null;
          var stillValid =
            c.workerId === live.workerId &&
            c.fence === liveFence &&
            confirmEntry.ctx.renderedFence === liveFence &&
            modelChoiceExists(liveModel, c.selectedModel) &&
            c.resolvedModel === resolvedModelForChoice(liveModel, c.selectedModel) &&
            c.appliesLive === modelChoiceAppliesLive(liveModel, c.selectedModel) &&
            c.variant === modelChoiceVariant(liveModel, c.selectedModel) &&
            Boolean(liveModeObj && liveModeObj.enabled && liveModeObj.requires_confirmation) &&
            (c.selectedModel !== MODEL_DEFAULT_VALUE || c.defaultModel === liveDefault);
          if (!stillValid) {
            invalidateModelSelection(liveState, "Worker state or model options changed — review and select again before confirming.");
            renderModelPopover();
            return;
          }
          var modelArg = c.selectedModel === MODEL_DEFAULT_VALUE ? null : c.selectedModel;
          submitModelChange(liveState, "model-pop:" + live.workerId, live.workerId, live.roomId, liveFence, modelArg, c.mode, true, modelTimingKindOf(liveModel));
        });
        cancelBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedModelPopoverControl(confirmEntry.ctx.scope, confirmEntry, cancelBtn)) return;
          var live = resolveModelPopoverTarget();
          if (!live) { closeModelPopover(false); return; }
          var liveState = modelViewState("worker:" + live.workerId, live.model, live.workerId);
          liveState.confirmation = null;
          renderModelPopover();
          var fk = modelPopoverFirstFocusKey(live.workerId);
          if (fk) focusKey(fk);
        });
        modelPopoverState.confirmEntry = confirmEntry;
      }
      confirmEntry.active = true;
      confirmEntry.ctx.renderedFence = currentFence;
      setNodeTextIfChanged(confirmEntry.warnEl, warnText);
      setNodeTextIfChanged(confirmEntry.confirmBtn, confirmLabel);
      confirmEntry.confirmBtn.disabled = state.pending || Boolean(state.unknownAdmission);
      keep(confirmEntry.confirmBtn, "model-pop:" + workerId + ":confirm");
      keep(confirmEntry.cancelBtn, "model-pop:" + workerId + ":cancel-confirm");
      var confirmNode = confirmEntry.node;
    } else if (modelPopoverState.confirmEntry) {
      modelPopoverState.confirmEntry.active = false;
      modelPopoverState.confirmEntry = null;
    }

    var feedbackNodes = [];
    if (state.error) {
      if (!modelPopoverState.errorEl) modelPopoverState.errorEl = el("p", "reason model-pop-feedback", state.error);
      else setNodeTextIfChanged(modelPopoverState.errorEl, state.error);
      modelPopoverState.errorEl.setAttribute("role", "alert");
      feedbackNodes.push(modelPopoverState.errorEl);
    }
    if (state.note) {
      if (!modelPopoverState.noteEl) modelPopoverState.noteEl = el("p", "detail-line model-muted model-pop-feedback", state.note);
      else setNodeTextIfChanged(modelPopoverState.noteEl, state.note);
      modelPopoverState.noteEl.setAttribute("role", "status");
      feedbackNodes.push(modelPopoverState.noteEl);
    }
    if (state.unknownAdmission && actionAvailable("models.result")) {
      if (!modelPopoverState.checkStatusBtn) {
        var csBtn = el("button", "pill-btn model-inline-btn", "Check status");
        csBtn.type = "button";
        csBtn.addEventListener("click", function (ev) {
          if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
          var live = resolveModelPopoverTarget();
          if (!live) return;
          var liveState = modelViewState("worker:" + live.workerId, live.model, live.workerId);
          if (liveState.unknownAdmission && typeof liveState.unknownAdmission.checkStatus === "function") {
            liveState.unknownAdmission.checkStatus();
          }
        });
        modelPopoverState.checkStatusBtn = csBtn;
      }
      modelPopoverState.checkStatusBtn.disabled = Boolean(state.pending);
      keep(modelPopoverState.checkStatusBtn, "model-pop:" + workerId + ":check-status");
      feedbackNodes.push(modelPopoverState.checkStatusBtn);
    }
    if (state.unknownAdmission && typeof state.unknownAdmission.dismiss === "function") {
      if (!modelPopoverState.dismissUnknownBtn) {
        var disBtn = el("button", "pill-btn model-inline-btn", "Dismiss");
        disBtn.type = "button";
        disBtn.addEventListener("click", function (ev) {
          if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
          var live = resolveModelPopoverTarget();
          if (!live) return;
          var liveState = modelViewState("worker:" + live.workerId, live.model, live.workerId);
          if (liveState.unknownAdmission && typeof liveState.unknownAdmission.dismiss === "function") {
            liveState.unknownAdmission.dismiss();
          }
        });
        modelPopoverState.dismissUnknownBtn = disBtn;
      }
      modelPopoverState.dismissUnknownBtn.disabled = Boolean(state.pending);
      keep(modelPopoverState.dismissUnknownBtn, "model-pop:" + workerId + ":dismiss-unknown");
      feedbackNodes.push(modelPopoverState.dismissUnknownBtn);
    }
    if (confirmNode) feedbackNodes.push(confirmNode);
    desiredChildren.splice.apply(desiredChildren, [feedbackAt, 0].concat(feedbackNodes));

    reconcileChildren(modelPopoverEl, desiredChildren);
    // New feedback scrolls the popover back to the top so it is seen; otherwise keep the user's place.
    var feedbackSig = [state.error, state.note, confirmNode ? "confirm" : ""].join("\u0000");
    var freshFeedback = feedbackNodes.length > 0 && feedbackSig !== modelPopoverState.feedbackSig;
    modelPopoverState.feedbackSig = feedbackSig;
    modelPopoverEl.scrollTop = freshFeedback ? 0 : savedScroll;
    positionModelPopover();
    if (modelPopoverState.listEl) {
      if (!modelPopoverState.listScrollInitialized) {
        modelPopoverState.listScrollInitialized = true;
        var focusChoiceVal = pendingChoiceValue !== null ? pendingChoiceValue : currentChoiceValue;
        var focusChoiceEntry = focusChoiceVal ? modelPopoverState.choiceEntries.get(focusChoiceVal) : null;
        var focusChoiceNode = focusChoiceEntry && focusChoiceEntry.node ? focusChoiceEntry.node : null;
        var listNode = modelPopoverState.listEl;
        if (focusChoiceNode && typeof focusChoiceNode.offsetTop === "number" &&
            typeof listNode.clientHeight === "number" && listNode.clientHeight > 0) {
          var itemTop = focusChoiceNode.offsetTop;
          var itemH = typeof focusChoiceNode.offsetHeight === "number" ? focusChoiceNode.offsetHeight : 28;
          if (itemTop + itemH > listNode.clientHeight) {
            listNode.scrollTop = Math.max(0, Math.round(itemTop - Math.max(0, (listNode.clientHeight - itemH) / 2)));
          } else {
            listNode.scrollTop = 0;
          }
        } else {
          listNode.scrollTop = 0;
        }
      } else {
        modelPopoverState.listEl.scrollTop = savedListScroll;
      }
    }
  }

  // ---- G55: In-place Room Role Multi-Select Popover ----
  function rolePaletteForRoom(room) {
    var r = room && room.roles;
    if (r && Array.isArray(r.palette) && r.palette.length > 0) return r.palette;
    return [];
  }

  function roleDisplayLabel(room, roleId) {
    var pal = rolePaletteForRoom(room);
    var entry = pal.find(function (p) { return p.id === roleId; });
    if (entry && entry.label) return str(entry.label);
    return roleId === "visual-designer" ? "Visual Designer" : str(roleId);
  }

  function shortRoleSummary(room, roleList) {
    var items = list(roleList);
    if (!items.length) return "No roles";
    var labels = items.map(function (id) { return roleDisplayLabel(room, id); });
    if (labels.length === 1) return labels[0];
    var lead = labels.indexOf("Visual Designer") >= 0 ? "Designer" : labels[0];
    return lead + " +" + (labels.length - 1);
  }

  function fullRoleText(room, roleList) {
    var items = list(roleList);
    return items.length ? items.map(function (id) { return roleDisplayLabel(room, id); }).join(", ") : "None";
  }

  function inheritedSourceLabel(source) {
    if (source === "room") return "Room default";
    if (source === "user") return "User default";
    if (source === "bundled") return "Built-in default";
    return "Inherited";
  }

  function roleSourceCaption(room, selected, memberState) {
    if (selected === null) {
      var inhText = fullRoleText(room, memberState && memberState.inherited);
      return inheritedSourceLabel(memberState && memberState.inherited_source) + " · " + inhText;
    }
    if (!selected.length) return "Individual · No roles";
    return "Individual · " + selected.length + " selected";
  }

  function sameRoleSelection(a, b) {
    if (a === null || b === null) return a === b;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    var sa = a.slice().sort();
    var sb = b.slice().sort();
    for (var i = 0; i < sa.length; i += 1) {
      if (sa[i] !== sb[i]) return false;
    }
    return true;
  }

  function closeRolePopover(restoreFocus) {
    var prev = ui.rolePopover;
    ui.rolePopover = null;
    if (prev && prev.openerKey) {
      var btn = keyed.get(prev.openerKey);
      if (btn) setNodeAttrIfChanged(btn, "aria-expanded", "false");
    }
    if (rolePopoverEl) {
      rolePopoverEl.hidden = true;
      rolePopoverEl.textContent = "";
    }
    if (restoreFocus && prev && prev.openerKey) {
      focusKey(prev.openerKey);
    }
  }

  function openRolePopover(opts) {
    if (!opts || !opts.roomId || !opts.agentId) return;
    if (ui.rolePopover && ui.rolePopover.roomId === opts.roomId && ui.rolePopover.agentId === opts.agentId &&
        ui.rolePopover.openerKey === opts.openerKey) {
      closeRolePopover(true);
      return;
    }
    closeModelPopover(false);
    closeManagement();
    if (ui.rolePopover && ui.rolePopover.openerKey) {
      var oldBtn = keyed.get(ui.rolePopover.openerKey);
      if (oldBtn) setNodeAttrIfChanged(oldBtn, "aria-expanded", "false");
    }
    var room = roomById(opts.roomId);
    var mState = room && room.roles && room.roles.members ? room.roles.members[opts.agentId] : null;
    if (!room || !room.roles || !mState) return;
    ui.rolePopover = {
      roomId: room.id,
      agentId: opts.agentId,
      openerKey: opts.openerKey || null,
      baseVersion: room.roles.version,
      baseJoinedAt: str(mState.joined_at),
      originalAssigned: mState.assigned === null ? null : mState.assigned.slice(),
      selected: mState.assigned === null ? null : mState.assigned.slice(),
      pending: false,
      error: ""
    };
    if (opts.openerKey) {
      var opener = keyed.get(opts.openerKey);
      if (opener) setNodeAttrIfChanged(opener, "aria-expanded", "true");
    }
    renderRolePopover();
    var firstBtn = rolePopoverEl.querySelector ? (rolePopoverEl.querySelector(".role-pick.is-on") || rolePopoverEl.querySelector(".role-pick")) : null;
    if (firstBtn && typeof firstBtn.focus === "function") firstBtn.focus({ preventScroll: true });
  }

  function positionAnchoredPopover(popEl, openerKey, fallbackW) {
    if (!popEl || popEl.hidden) return;
    var vp = viewport();
    var pad = 8;
    var opener = openerKey ? keyed.get(openerKey) : null;
    var anchor = opener && typeof opener.getBoundingClientRect === "function" ? opener.getBoundingClientRect() : null;
    var rect = typeof popEl.getBoundingClientRect === "function" ? popEl.getBoundingClientRect() : null;
    var w = rect && rect.width > 0 ? rect.width : Math.min(fallbackW || 256, Math.max(180, vp.w - 2 * pad));
    var h = rect && rect.height > 0 ? rect.height : 260;
    var left = anchor ? anchor.left : Math.round((vp.w - w) / 2);
    var top = anchor ? anchor.bottom + 6 : 80;
    if (anchor && top + h > vp.h - pad && anchor.top - h - 6 >= pad) top = anchor.top - h - 6;
    left = Math.max(pad, Math.min(left, vp.w - w - pad));
    top = Math.max(pad, Math.min(top, vp.h - h - pad));
    popEl.style.setProperty("left", px(Math.round(left)));
    popEl.style.setProperty("top", px(Math.round(top)));
  }

  function submitInlineRoleChange(pop, room, agentLabel) {
    if (!pop || pop.pending || !room || !room.roles) return;
    var liveMember = room.roles.members ? room.roles.members[pop.agentId] : null;
    if (!liveMember || room.roles.version !== pop.baseVersion || str(liveMember.joined_at) !== pop.baseJoinedAt) {
      pop.error = "Room roles or membership changed — reopen roles to review before applying.";
      renderRolePopover();
      return;
    }
    if (!actionAvailable("room.set_roles") || roomState(room) !== "open") {
      pop.error = "Room roles cannot be edited right now.";
      renderRolePopover();
      return;
    }
    var oldAssigned = pop.originalAssigned === null ? null : pop.originalAssigned.slice();
    var nextAssigned = pop.selected === null ? null : pop.selected.slice();
    var targetRoomId = room.id;
    var targetAgentId = pop.agentId;
    var targetJoinedAt = pop.baseJoinedAt;
    pop.pending = true;
    pop.error = "";
    renderRolePopover();
    Promise.resolve(Portal.act("room.set_roles", {
      rooms: [{
        room_id: targetRoomId,
        expected_version: pop.baseVersion,
        changes: [{
          subject: "agent:" + targetAgentId,
          roles: nextAssigned,
          expected_joined_at: targetJoinedAt
        }]
      }]
    })).then(function (answer) {
      if (answer && answer.ok) {
        var appliedRoom = answer.result && Array.isArray(answer.result.rooms) ? answer.result.rooms[0] : null;
        var nextVersion = appliedRoom && typeof appliedRoom.version === "number" ? appliedRoom.version : null;
        closeRolePopover(true);
        showPortalToast(agentLabel + " · Roles updated", nextVersion !== null ? function () {
          var r = roomById(targetRoomId);
          var m = r && r.roles && r.roles.members ? r.roles.members[targetAgentId] : null;
          if (!r || !r.roles || !m || str(m.joined_at) !== targetJoinedAt) {
            showPortalToast("Cannot undo — room membership changed.");
            return;
          }
          if (typeof r.roles.version === "number" && r.roles.version > nextVersion) {
            showPortalToast("Cannot undo — roles changed since this edit.");
            return;
          }
          if (r.roles.version === nextVersion && !sameRoleSelection(m.assigned, nextAssigned)) {
            showPortalToast("Cannot undo — roles changed since this edit.");
            return;
          }
          Promise.resolve(Portal.act("room.set_roles", {
            rooms: [{
              room_id: targetRoomId,
              expected_version: nextVersion,
              changes: [{
                subject: "agent:" + targetAgentId,
                roles: oldAssigned,
                expected_joined_at: targetJoinedAt
              }]
            }]
          })).then(function (undoAns) {
            if (!undoAns || !undoAns.ok) {
              showPortalToast(str(undoAns && undoAns.message) || "Undo refused — roles changed.");
            } else {
              showPortalToast(agentLabel + " · Roles restored");
            }
          });
        } : null);
        render();
      } else {
        pop.pending = false;
        pop.error = str(answer && answer.message) || "Could not update roles.";
        renderRolePopover();
      }
    }, function (error) {
      pop.pending = false;
      pop.error = str(error && error.message) || "Could not update roles.";
      renderRolePopover();
    });
  }

  function renderRolePopover() {
    if (!rolePopoverEl) return;
    var pop = ui.rolePopover;
    if (!pop) {
      rolePopoverEl.hidden = true;
      rolePopoverEl.textContent = "";
      return;
    }
    var room = roomById(pop.roomId);
    if (!room || ui.roomId !== pop.roomId || !room.roles || !room.roles.members || !room.roles.members[pop.agentId]) {
      closeRolePopover(false);
      return;
    }
    var agent = list(room.agents).find(function (a) { return a.id === pop.agentId; }) || null;
    if (!agent) {
      closeRolePopover(false);
      return;
    }
    var memberState = room.roles.members[pop.agentId];
    var agentLabel = Portal.memberLabel(agent, room);
    var drifted = room.roles.version !== pop.baseVersion || str(memberState.joined_at) !== pop.baseJoinedAt;
    var palette = rolePaletteForRoom(room);
    var currentEffective = pop.selected === null ? list(memberState.inherited) : pop.selected;
    var canWrite = Boolean(actionAvailable("room.set_roles") && roomState(room) === "open" && !drifted);

    rolePopoverEl.textContent = "";
    rolePopoverEl.hidden = false;
    setNodeAttrIfChanged(rolePopoverEl, "aria-label", "Edit roles for " + agentLabel + " in " + str(room.name));

    var head = el("div", "role-pop-head");
    head.appendChild(harnessMark(agent));
    head.appendChild(el("b", null, agentLabel));
    head.appendChild(el("span", "grow"));
    head.appendChild(el("small", null, str(room.name)));
    rolePopoverEl.appendChild(head);

    var cap = el("div", "role-pop-cap", roleSourceCaption(room, pop.selected, memberState));
    cap.id = "role-source-label";
    rolePopoverEl.appendChild(cap);

    palette.forEach(function (entry) {
      var on = currentEffective.indexOf(entry.id) >= 0;
      var btn = el("button", "role-pick" + (on ? " is-on" : ""));
      btn.type = "button";
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.setAttribute("data-role-id", entry.id);
      if (entry.description) btn.title = str(entry.description);
      btn.disabled = pop.pending || !canWrite;
      btn.appendChild(el("span", "grow", str(entry.label || entry.id)));
      if (on) btn.appendChild(el("span", "role-tick", "✓"));
      keep(btn, "role-pop:" + pop.agentId + ":role:" + entry.id);
      btn.addEventListener("pointerdown", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      });
      btn.addEventListener("click", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        if (pop.pending || !canWrite) return;
        var baseList = pop.selected === null ? list(memberState.inherited).slice() : pop.selected.slice();
        var idx = baseList.indexOf(entry.id);
        if (idx >= 0) baseList.splice(idx, 1);
        else baseList.push(entry.id);
        pop.selected = baseList;
        pop.error = "";
        renderRolePopover();
        focusKey("role-pop:" + pop.agentId + ":role:" + entry.id);
      });
      rolePopoverEl.appendChild(btn);
    });

    rolePopoverEl.appendChild(el("div", "role-divider"));

    var noRolesOn = pop.selected !== null && pop.selected.length === 0;
    var noRolesBtn = el("button", "role-pick" + (noRolesOn ? " is-on" : ""));
    noRolesBtn.type = "button";
    noRolesBtn.setAttribute("aria-pressed", noRolesOn ? "true" : "false");
    noRolesBtn.disabled = pop.pending || !canWrite;
    noRolesBtn.appendChild(el("span", "grow", "No roles"));
    if (noRolesOn) noRolesBtn.appendChild(el("span", "role-tick", "✓"));
    keep(noRolesBtn, "role-pop:" + pop.agentId + ":none");
    noRolesBtn.addEventListener("pointerdown", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    noRolesBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (pop.pending || !canWrite) return;
      pop.selected = [];
      pop.error = "";
      renderRolePopover();
      focusKey("role-pop:" + pop.agentId + ":none");
    });
    rolePopoverEl.appendChild(noRolesBtn);

    var inheritOn = pop.selected === null;
    var inheritBtn = el("button", "role-pick" + (inheritOn ? " is-on" : ""));
    inheritBtn.type = "button";
    inheritBtn.setAttribute("aria-pressed", inheritOn ? "true" : "false");
    inheritBtn.disabled = pop.pending || !canWrite;
    inheritBtn.appendChild(el("span", "grow", "Use inherited roles"));
    if (inheritOn) inheritBtn.appendChild(el("span", "role-tick", "✓"));
    keep(inheritBtn, "role-pop:" + pop.agentId + ":inherit");
    inheritBtn.addEventListener("pointerdown", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    inheritBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (pop.pending || !canWrite) return;
      pop.selected = null;
      pop.error = "";
      renderRolePopover();
      focusKey("role-pop:" + pop.agentId + ":inherit");
    });
    rolePopoverEl.appendChild(inheritBtn);

    if (drifted) {
      rolePopoverEl.appendChild(el("p", "reason", "Room roles or membership changed — reopen to review."));
    } else if (pop.error) {
      rolePopoverEl.appendChild(el("p", "reason", pop.error));
    }

    var foot = el("div", "role-inline-foot");
    var cancelBtn = el("button", "pill-btn", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = pop.pending;
    keep(cancelBtn, "role-pop:" + pop.agentId + ":cancel");
    cancelBtn.addEventListener("pointerdown", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    cancelBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      closeRolePopover(true);
    });
    var applyBtn = el("button", "pill-btn settings-apply-btn", pop.pending ? "Applying…" : "Apply");
    applyBtn.type = "button";
    applyBtn.disabled = pop.pending || !canWrite || sameRoleSelection(pop.originalAssigned, pop.selected);
    keep(applyBtn, "role-pop:" + pop.agentId + ":apply");
    applyBtn.addEventListener("pointerdown", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    applyBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      submitInlineRoleChange(pop, room, agentLabel);
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(applyBtn);
    rolePopoverEl.appendChild(foot);

    positionAnchoredPopover(rolePopoverEl, pop.openerKey, 256);
  }

  // ---- G54.3 + G55: Single Top-Gear Settings Modal Grid ----
  function canonicalHarnessKey(name) {
    var h = str(name).trim().toLowerCase();
    return h === "agy" ? "antigravity" : h;
  }

  function settingsHarnessLabel(harness) {
    var h = canonicalHarnessKey(harness);
    if (h === "claude") return "Claude";
    if (h === "codex") return "Codex";
    if (h === "grok") return "Grok";
    if (h === "antigravity") return "Antigravity";
    if (h === "opencode") return "OpenCode";
    return h ? h.charAt(0).toUpperCase() + h.slice(1) : "Harness";
  }

  function buildLiveSettingsSnapshot() {
    var groupsMap = new Map();
    var ensureGroup = function (rawHarness) {
      var h = canonicalHarnessKey(rawHarness);
      if (!groupsMap.has(h)) {
        groupsMap.set(h, { harness: h, label: settingsHarnessLabel(h), rows: [] });
      }
      return groupsMap.get(h);
    };
    roomsList().forEach(function (room) {
      var agents = orderedSeats(room);
      var harnessCount = new Map();
      agents.forEach(function (a) {
        var hk = canonicalHarnessKey(a.harness);
        harnessCount.set(hk, (harnessCount.get(hk) || 0) + 1);
      });
      agents.forEach(function (agent) {
        var hk = canonicalHarnessKey(agent.harness);
        var group = ensureGroup(hk);
        var wid = workerIdOfAgent(agent);
        var model = agent.model || null;
        var isForeignShared = false;
        var hostedByRoomName = "";
        var hostedWorker = null;
        // Settings-only attribution: when portal-model proves a foreign-hosted seat belongs to a
        // specific live worker (exact host/PID/start/session/delivery-token proof), show it as a
        // shared membership of that worker inside Settings while keeping room ownership/menus intact.
        if (!wid && agent.pairing === "foreign" && agent.hosted_by && typeof agent.hosted_by.worker_id === "string") {
          var hostedWid = agent.hosted_by.worker_id.trim();
          var candidateWorker = hostedWid && data.workers instanceof Map ? data.workers.get(hostedWid) : null;
          if (candidateWorker && candidateWorker.model && candidateWorker.model.supported &&
              candidateWorker.model.fence && canonicalHarnessKey(candidateWorker.harness) === hk) {
            wid = hostedWid;
            model = candidateWorker.model;
            hostedWorker = candidateWorker;
            isForeignShared = true;
            hostedByRoomName = str(agent.hosted_by.room_name);
          }
        }
        var mRole = room.roles && room.roles.members ? room.roles.members[agent.id] : null;
        var roomDef = room.roles && room.roles.room_defaults && Object.prototype.hasOwnProperty.call(room.roles.room_defaults, hk)
          ? room.roles.room_defaults[hk]
          : null;
        var isExternal = !wid || !model || !model.supported;
        var multi = (harnessCount.get(hk) || 0) > 1;
        var rowId = "room:" + room.id + ":agent:" + agent.id;
        group.rows.push({
          rowId: rowId,
          kind: "room_member",
          harness: hk,
          roomId: room.id,
          roomName: str(room.name) + (multi ? " · " + Portal.memberLabel(agent, room) : ""),
          roomObj: room,
          agentId: agent.id,
          agentLabel: Portal.memberLabel(agent, room),
          workerId: wid || null,
          isForeignShared: isForeignShared,
          hostedByRoomName: hostedByRoomName,
          keeperAlias: null,
          keeperInbox: "",
          isExternal: isExternal,
          stateText: isExternal ? "External" : (isForeignShared && hostedWorker && hostedWorker.state ? str(hostedWorker.state) : agentState(agent)),
          modelSnapshot: model,
          catalogDigest: catalogDigestOf(model),
          workerFence: model && model.fence ? str(model.fence) : "",
          observedModel: model && model.thread_source === "observed" ? str(model.thread) : "",
          configuredModel: model && model.configured ? str(model.configured) : "",
          observedEffort: observedEffortOf(model),
          configuredEffort: model && model.configured_effort ? str(model.configured_effort) : "",
          rolesVersion: room.roles ? room.roles.version : null,
          joinedAt: mRole ? str(mRole.joined_at) : "",
          assignedRoles: mRole ? (mRole.assigned === null ? null : mRole.assigned.slice()) : null,
          inheritedRoles: mRole ? list(mRole.inherited).slice() : [],
          inheritedSource: mRole ? str(mRole.inherited_source) : "none",
          roomDefaultRoles: roomDef === null ? null : roomDef.slice()
        });
      });
    });
    Array.from(data.keepers.values()).forEach(function (keeper) {
      if (!keeper) return;
      var hk = canonicalHarnessKey(keeper.harness);
      var group = ensureGroup(hk);
      var wid = workerIdOfKeeper(keeper);
      var model = keeper.model || null;
      var isExternal = !wid || !model || !model.supported;
      var rowId = "keeper:" + keeper.alias + ":" + str(keeper.inbox);
      group.rows.push({
        rowId: rowId,
        kind: "keeper",
        harness: hk,
        roomId: null,
        roomName: "Keeper · " + str(keeper.alias),
        roomObj: null,
        agentId: null,
        agentLabel: str(keeper.alias),
        workerId: wid || null,
        keeperAlias: str(keeper.alias),
        keeperInbox: str(keeper.inbox),
        isExternal: isExternal,
        stateText: isExternal ? "External" : (keeper.server ? str(keeper.server.state) : "idle"),
        modelSnapshot: model,
        catalogDigest: catalogDigestOf(model),
        workerFence: model && model.fence ? str(model.fence) : "",
        observedModel: model && model.thread_source === "observed" ? str(model.thread) : "",
        configuredModel: model && model.configured ? str(model.configured) : "",
        observedEffort: observedEffortOf(model),
        configuredEffort: model && model.configured_effort ? str(model.configured_effort) : "",
        rolesVersion: null,
        joinedAt: "",
        assignedRoles: null,
        inheritedRoles: [],
        inheritedSource: "none",
        roomDefaultRoles: null
      });
    });
    var groups = Array.from(groupsMap.values());
    groups.sort(function (a, b) { return a.label.localeCompare(b.label); });
    return groups;
  }

  function setSettingsBackgroundInert(inert) {
    ["stage", "focus-layer", "sheet", "needs"].forEach(function (id) {
      var node = typeof doc.getElementById === "function" ? doc.getElementById(id) : null;
      if (node) node.inert = Boolean(inert);
    });
    var hdr = typeof doc.querySelector === "function" ? doc.querySelector(".top-bar") : null;
    if (hdr) hdr.inert = Boolean(inert);
  }

  var SETTINGS_PREVIEW_CONCURRENCY = 6;
  var SETTINGS_BATCH_PREVIEW_CHUNK = 50;
  var SETTINGS_APPLY_CONCURRENCY = 6;
  var SETTINGS_PREVIEW_TIMEOUT_MS = 12000;
  var SETTINGS_BATCH_APPLY_TIMEOUT_MS = 15000;
  var SETTINGS_RESULT_TIMEOUT_MS = 8000;
  var KNOWN_SETTINGS_RECEIPT_STATUSES = { applied: true, queued: true, applying: true, failed: true, superseded: true };
  var SETTINGS_ADMITTED_BATCH_STATUSES = { queued: true, waiting_busy: true, applying: true, applied: true, already_applied: true };

  function settingsBatchItemRank(status) {
    if (status === "applied" || status === "already_applied" || status === "failed" ||
        status === "superseded" || status === "blocked" || status === "drifted" || status === "conflict") return 3;
    if (status === "applying" || status === "uncertain") return 2;
    if (status === "queued" || status === "waiting_busy") return 1;
    return 0;
  }

  function recomputeSettingsBatchSummary(batch) {
    var items = list(batch && batch.items);
    var counts = {
      total: items.length,
      queued: 0,
      waiting_busy: 0,
      applying: 0,
      applied: 0,
      failed: 0,
      drifted: 0,
      blocked: 0,
      conflict: 0,
      superseded: 0,
      uncertain: 0
    };
    items.forEach(function (it) {
      var st = str(it && it.status);
      if (st === "waiting_busy") {
        counts.waiting_busy += 1;
      } else if (st === "queued") {
        if (str(it.worker_state) === "busy") counts.waiting_busy += 1;
        else counts.queued += 1;
      } else if (st === "applying") counts.applying += 1;
      else if (st === "applied" || st === "already_applied") counts.applied += 1;
      else if (st === "failed") counts.failed += 1;
      else if (st === "drifted") counts.drifted += 1;
      else if (st === "blocked") counts.blocked += 1;
      else if (st === "conflict") counts.conflict += 1;
      else if (st === "superseded") counts.superseded += 1;
      else if (st === "uncertain") counts.uncertain += 1;
    });
    var active = counts.queued + counts.waiting_busy + counts.applying;
    var status = active > 0 ? "active" : "complete";
    return Object.assign({}, batch, { status: status, counts: counts, items: items });
  }

  function reconcileSettingsBatchWithLiveWorkers(batch) {
    if (!batch || !batch.operation_id) return null;
    var workersMap = data && data.workers instanceof Map ? data.workers : new Map();
    var nextItems = list(batch.items).map(function (it) {
      if (!it || it.kind !== "model" || !it.worker_id) return it;
      var w = workersMap.get(it.worker_id);
      if (!w) return it;
      var liveState = str(w.state || w.generation_state || "");
      var next = Object.assign({}, it, { worker_state: liveState || it.worker_state || null });
      if ((it.status === "queued" || it.status === "waiting_busy" || it.status === "applying") && it.confirmation) {
        var mc = w.model_change || (w.model && (w.model.change || w.model.model_change));
        if (mc && str(mc.request_id) === str(it.confirmation)) {
          var liveMcStatus = str(mc.status);
          if (liveMcStatus === "queued") {
            next.status = liveState === "busy" ? "waiting_busy" : "queued";
          } else if (KNOWN_SETTINGS_RECEIPT_STATUSES[liveMcStatus] && settingsBatchItemRank(liveMcStatus) >= settingsBatchItemRank(it.status)) {
            next.status = liveMcStatus;
            next.error = mc.error ? str(mc.error) : next.error;
            if (mc.updated_at) next.updated_at = str(mc.updated_at);
          }
        }
      }
      return next;
    });
    return recomputeSettingsBatchSummary(Object.assign({}, batch, { items: nextItems }));
  }

  function allSettingsBatches() {
    var byId = new Map();
    ui.settingsBatches.forEach(function (b, id) {
      if (b && id) byId.set(id, b);
    });
    list(data && data.settings_batches).forEach(function (sb) {
      if (!sb || !sb.operation_id) return;
      var prev = byId.get(sb.operation_id);
      if (!prev || str(sb.updated_at) >= str(prev.updated_at)) {
        byId.set(sb.operation_id, sb);
        ui.settingsBatches.set(sb.operation_id, sb);
      }
    });
    var result = [];
    byId.forEach(function (b) {
      var rec = reconcileSettingsBatchWithLiveWorkers(b);
      if (!rec) return;
      var active = rec.status === "active" || rec.status === "queued" || rec.status === "running";
      if (!active && ui.settingsBatchDismissed.has(rec.operation_id)) return;
      result.push(rec);
    });
    result.sort(function (a, b) {
      return str(b.created_at).localeCompare(str(a.created_at)) || str(b.operation_id).localeCompare(str(a.operation_id));
    });
    return result;
  }

  function ownBatchConfirmationsByWorker() {
    var map = new Map();
    allSettingsBatches().forEach(function (b) {
      list(b.items).forEach(function (it) {
        if (it && it.kind === "model" && it.worker_id && it.confirmation) {
          if (!map.has(it.worker_id)) map.set(it.worker_id, new Set());
          map.get(it.worker_id).add(str(it.confirmation));
        }
      });
    });
    return map;
  }

  function formatSettingsBatchSummary(batch) {
    if (!batch || !batch.counts) return "";
    var c = batch.counts;
    var parts = [];
    var queuedTotal = c.queued + c.waiting_busy;
    var active = queuedTotal + c.applying;
    if (c.applied > 0) parts.push(c.applied + " applied");
    if (c.applying > 0) parts.push(c.applying + " applying");
    if (queuedTotal > 0) {
      parts.push(queuedTotal + " queued" + (c.waiting_busy > 0 ? " (" + c.waiting_busy + " waiting busy)" : ""));
    }
    var uncertainCount = c.uncertain || 0;
    if (uncertainCount > 0) parts.push(uncertainCount + " uncertain (check before retrying)");
    var issueCount = c.failed + c.drifted + c.blocked + c.conflict + c.superseded;
    if (issueCount > 0) parts.push(issueCount + " need attention");
    var totalIssues = issueCount + uncertainCount;
    var prefix = active > 0
      ? "Applying in background"
      : (totalIssues > 0 ? "Batch finished with issues" : "Batch complete");
    return prefix + " (" + c.total + "): " + (parts.length ? parts.join(" · ") : batch.status);
  }

  function validWorkerModelReceipt(rec, expectedId, workerId) {
    return Boolean(
      rec &&
      expectedId &&
      rec.id === expectedId &&
      rec.worker === workerId &&
      KNOWN_SETTINGS_RECEIPT_STATUSES[rec.status]
    );
  }

  function makeSettingsDraftRow(r) {
    return {
      roomId: r.roomId || null,
      agentId: r.agentId || null,
      harness: str(r.harness),
      baseWorkerId: r.workerId || null,
      baseKeeperInbox: str(r.keeperInbox),
      baseCatalogDigest: r.catalogDigest,
      baseWorkerFence: r.workerFence,
      baseRolesVersion: r.rolesVersion,
      baseJoinedAt: r.joinedAt,
      baseAssignedRoles: r.assignedRoles === null ? null : r.assignedRoles.slice(),
      baseRoomDefaultRoles: r.roomDefaultRoles === null ? null : r.roomDefaultRoles.slice(),
      model: undefined, // undefined = untouched, null = default, string = model id
      effort: undefined, // undefined = untouched, null = default, string = effort id
      roles: r.assignedRoles === null ? null : r.assignedRoles.slice(),
      rolesTouched: false,
      roomDefault: r.roomDefaultRoles === null ? null : r.roomDefaultRoles.slice(),
      roomDefaultTouched: false,
      modelDrifted: false,
      modelDriftReason: "",
      replaced: false,
      roleDrifted: false,
      roleDriftReason: "",
      preview: null, // mirrored from worker preview entry for row impact display
      applyError: ""
    };
  }

  function initSettingsDraft(groups) {
    var drafts = new Map();
    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        drafts.set(r.rowId, makeSettingsDraftRow(r));
      });
    });
    return {
      folded: new Set(),
      drafts: drafts,
      workerPreviews: new Map(), // workerId -> { workerId, key, token, status, preview, error, abortCtrl, timerId, uncertainWrite }
      previewQueue: [],
      previewInFlight: 0,
      previewTokenSeq: 0,
      applyProgress: { done: 0, total: 0 },
      inFlightBatchWorkers: null,
      activeBatchSubmission: null,
      batchPreviewControllers: new Set(),
      confirmExit: false,
      confirmRestart: null, // null or exact canonical signature string of displayed restart subset
      driftDetected: false,
      driftReason: "",
      previewPending: false,
      applying: false,
      applyError: "",
      lastApplySummary: "",
      issuesExpanded: false,
      previewSeq: 0
    };
  }

  function settingsSetTimeout(fn, ms) {
    if (typeof root.setTimeout === "function") return root.setTimeout(fn, ms);
    if (typeof setTimeout === "function") return setTimeout(fn, ms);
    return null;
  }

  function settingsClearTimeout(id) {
    if (id === null || id === undefined) return;
    if (typeof root.clearTimeout === "function") { root.clearTimeout(id); return; }
    if (typeof clearTimeout === "function") clearTimeout(id);
  }

  function settingsNewAbortController() {
    var AC = typeof root.AbortController === "function" ? root.AbortController
      : (typeof AbortController === "function" ? AbortController : null);
    return AC ? new AC() : null;
  }

  function cancelWorkerPreviewEntry(entry) {
    if (!entry) return;
    entry.token += 1;
    if (entry.timerId !== null && entry.timerId !== undefined) {
      settingsClearTimeout(entry.timerId);
      entry.timerId = null;
    }
    if (entry.batchRec) {
      var rec = entry.batchRec;
      entry.batchRec = null;
      rec.activeCount = Math.max(0, (rec.activeCount || 0) - 1);
      if (rec.activeCount <= 0 && rec.abortCtrl && typeof rec.abortCtrl.abort === "function") {
        try { rec.abortCtrl.abort(); } catch (_e) { /* ignore */ }
      }
    }
    if (entry.abortCtrl && typeof entry.abortCtrl.abort === "function") {
      try { entry.abortCtrl.abort(); } catch (_e) { /* ignore */ }
      entry.abortCtrl = null;
    }
  }

  function abortAllSettingsPreviews(st) {
    if (!st) return;
    st.previewQueue = [];
    if (st.batchPreviewControllers) {
      st.batchPreviewControllers.forEach(function (rec) {
        if (rec.timerId !== null && rec.timerId !== undefined) settingsClearTimeout(rec.timerId);
        if (rec.abortCtrl && typeof rec.abortCtrl.abort === "function") {
          try { rec.abortCtrl.abort(); } catch (_e) { /* ignore */ }
        }
      });
      st.batchPreviewControllers.clear();
    }
    if (st.workerPreviews) {
      st.workerPreviews.forEach(function (entry) { cancelWorkerPreviewEntry(entry); });
    }
    st.previewInFlight = 0;
    st.previewPending = false;
  }

  function rowHasRoleEdit(d) {
    if (!d) return false;
    return Boolean((d.rolesTouched && !sameRoleSelection(d.roles, d.baseAssignedRoles)) ||
      (d.roomDefaultTouched && !sameRoleSelection(d.roomDefault, d.baseRoomDefaultRoles)));
  }

  function rowHasModelEdit(d) {
    return Boolean(d && (d.model !== undefined || d.effort !== undefined));
  }

  function rowIsDirty(d) {
    return rowHasRoleEdit(d) || rowHasModelEdit(d);
  }

  function openSettingsGrid() {
    closeModelPopover(false);
    closeRolePopover(false);
    closeManagement();
    var groups = buildLiveSettingsSnapshot();
    ui.settingsOpen = true;
    ui.settingsState = initSettingsDraft(groups);
    ui.lastSettingsGridSig = "";
    ui.settingsGridKeyed.clear();
    var restoredDrafts = !ui.settingsActiveSubmission && restorePersistedSettingsDrafts(groups, ui.settingsState);
    ui.settingsPopover = null;
    if (settingsGearBtn) setNodeAttrIfChanged(settingsGearBtn, "aria-expanded", "true");
    setSettingsBackgroundInert(true);
    renderSettingsGrid();
    if (restoredDrafts) refreshSettingsPreviews(false);
    focusKey("settings:close");
  }

  function closeSettingsPopover(restoreFocus) {
    var prev = ui.settingsPopover;
    ui.settingsPopover = null;
    if (settingsPopoverEl) {
      settingsPopoverEl.hidden = true;
      settingsPopoverEl.textContent = "";
    }
    if (restoreFocus && prev && prev.openerKey) {
      focusKey(prev.openerKey);
    }
  }

  function closeSettingsGrid(clearSavedDrafts) {
    closeSettingsPopover(false);
    abortAllSettingsPreviews(ui.settingsState);
    if (clearSavedDrafts) clearPersistedSettingsDrafts();
    ui.settingsOpen = false;
    ui.settingsState = null;
    ui.lastSettingsGridSig = "";
    ui.settingsGridKeyed.clear();
    if (settingsShadeEl) settingsShadeEl.hidden = true;
    if (settingsGearBtn) setNodeAttrIfChanged(settingsGearBtn, "aria-expanded", "false");
    setSettingsBackgroundInert(false);
    focusKey("settings-gear");
  }

  function requestCloseSettingsGrid() {
    var st = ui.settingsState;
    if (!st || st.applying) return;
    var hasDirty = false;
    st.drafts.forEach(function (d) { if (rowIsDirty(d)) hasDirty = true; });
    if (hasDirty && !st.confirmExit) {
      st.confirmExit = true;
      renderSettingsGrid();
      return;
    }
    closeSettingsGrid(hasDirty);
  }

  function syncSettingsDrift(groups, st) {
    if (!st) return;
    var ownConfirmations = ownBatchConfirmationsByWorker();
    var inFlightWorkers = st.inFlightBatchWorkers instanceof Set ? st.inFlightBatchWorkers : null;
    var seenIds = new Set();
    var anyDrift = false;
    var driftReasons = [];
    var noteDrift = function (msg) {
      anyDrift = true;
      if (msg && driftReasons.indexOf(msg) < 0) driftReasons.push(msg);
    };
    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        seenIds.add(r.rowId);
        var d = st.drafts.get(r.rowId);
        if (!d) {
          st.drafts.set(r.rowId, makeSettingsDraftRow(r));
          return;
        }
        if (rowHasModelEdit(d)) {
          var workerReplaced = Boolean(
            (d.baseWorkerId && r.workerId && d.baseWorkerId !== r.workerId) ||
            (d.baseWorkerId && !r.workerId) ||
            (d.baseKeeperInbox && d.baseKeeperInbox !== str(r.keeperInbox))
          );
          var liveMc = r.modelSnapshot && (r.modelSnapshot.change || r.modelSnapshot.model_change);
          var liveMcReq = liveMc ? str(liveMc.request_id) : "";
          var isOwnWrite = Boolean(
            !workerReplaced &&
            r.workerId &&
            d.baseCatalogDigest === r.catalogDigest &&
            ((inFlightWorkers && inFlightWorkers.has(r.workerId)) ||
              (liveMcReq && ownConfirmations.get(r.workerId)?.has(liveMcReq)))
          );
          if (workerReplaced) {
            d.replaced = true;
            d.modelDrifted = true;
            d.modelDriftReason = "Target worker was replaced — discard or re-select on the new session.";
            d.preview = null;
            st.confirmRestart = null;
            noteDrift(d.modelDriftReason);
          } else if (isOwnWrite) {
            // Own write reflected over SSE counts as progress, never false global drift.
            d.baseWorkerFence = r.workerFence;
          } else if (d.baseCatalogDigest !== r.catalogDigest || d.baseWorkerFence !== r.workerFence) {
            d.modelDrifted = true;
            d.modelDriftReason = "Live model catalog or worker state changed — refresh preview before applying.";
            d.preview = null;
            st.confirmRestart = null;
            noteDrift(d.modelDriftReason);
          } else if (d.modelDrifted) {
            noteDrift(d.modelDriftReason || "Live model catalog or worker state changed — refresh preview before applying.");
          }
          if (d.modelDrifted && r.workerId) {
            var wp = st.workerPreviews.get(r.workerId);
            if (wp && (wp.status === "ready" || wp.status === "checking" || wp.status === "queued")) {
              cancelWorkerPreviewEntry(wp);
              wp.status = "drifted";
              wp.preview = null;
              wp.error = d.modelDriftReason || "Target changed — refresh preview.";
            }
          }
        } else {
          d.baseWorkerId = r.workerId || null;
          d.baseKeeperInbox = str(r.keeperInbox);
          d.baseCatalogDigest = r.catalogDigest;
          d.baseWorkerFence = r.workerFence;
          d.modelDrifted = false;
          d.modelDriftReason = "";
          d.replaced = false;
        }
        if (rowHasRoleEdit(d)) {
          if (d.baseRolesVersion !== r.rolesVersion || d.baseJoinedAt !== r.joinedAt) {
            d.roleDrifted = true;
            d.roleDriftReason = "Room roles or membership changed — refresh preview before applying.";
            noteDrift(d.roleDriftReason);
          } else if (d.roleDrifted) {
            noteDrift(d.roleDriftReason || "Room roles or membership changed — refresh preview before applying.");
          }
        } else {
          d.baseRolesVersion = r.rolesVersion;
          d.baseJoinedAt = r.joinedAt;
          d.baseAssignedRoles = r.assignedRoles === null ? null : r.assignedRoles.slice();
          d.roles = r.assignedRoles === null ? null : r.assignedRoles.slice();
          d.baseRoomDefaultRoles = r.roomDefaultRoles === null ? null : r.roomDefaultRoles.slice();
          d.roomDefault = r.roomDefaultRoles === null ? null : r.roomDefaultRoles.slice();
          d.roleDrifted = false;
          d.roleDriftReason = "";
        }
      });
    });
    st.drafts.forEach(function (d, rowId) {
      if (!seenIds.has(rowId) && rowIsDirty(d)) {
        d.modelDrifted = rowHasModelEdit(d) ? true : d.modelDrifted;
        d.roleDrifted = rowHasRoleEdit(d) ? true : d.roleDrifted;
        d.modelDriftReason = "A staged target session left — refresh preview before applying.";
        d.preview = null;
        st.confirmRestart = null;
        if (d.baseWorkerId) {
          var wp = st.workerPreviews.get(d.baseWorkerId);
          if (wp && (wp.status === "ready" || wp.status === "checking" || wp.status === "queued")) {
            cancelWorkerPreviewEntry(wp);
            wp.status = "drifted";
            wp.preview = null;
            wp.error = d.modelDriftReason;
          }
        }
        noteDrift(d.modelDriftReason);
      }
    });
    if (anyDrift) {
      st.driftDetected = true;
      st.driftReason = driftReasons[0] || "Live options changed — refresh preview before applying.";
    } else if (!st.applyError) {
      st.driftDetected = false;
      st.driftReason = "";
    }
  }

  function settingsContributingSnapshot(allRows, drafts) {
    return allRows
      .slice()
      .sort(function (a, b) { return a.rowId.localeCompare(b.rowId); })
      .map(function (r) {
        var d = drafts.get(r.rowId);
        return {
          rowId: r.rowId,
          workerId: r.workerId,
          roomId: r.roomId || null,
          keeperAlias: r.keeperAlias || null,
          keeperInbox: str(r.keeperInbox),
          workerFence: str(r.workerFence),
          catalogDigest: str(r.catalogDigest),
          model: d ? d.model : undefined,
          effort: d ? d.effort : undefined
        };
      });
  }

  function settingsWorkerPreviewKey(wid, edit, expected, contributing) {
    return JSON.stringify([
      wid,
      edit.model === undefined ? "__omit__" : edit.model,
      edit.effort === undefined ? "__omit__" : edit.effort,
      expected,
      contributing
    ]);
  }

  /**
   * Builds deduplicated unique worker plans + room-local role plans from live groups and drafts.
   * Shared worker memberships coalesce identical intent and isolate conflicting edits to that worker only.
   */
  function analyzeSettingsTargets(groups, st) {
    var workerRowsAll = new Map(); // workerId -> Row[] (every live non-external row for that worker)
    var liveRowById = new Map();
    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        liveRowById.set(r.rowId, r);
        if (!r.isExternal && r.workerId) {
          var bucket = workerRowsAll.get(r.workerId);
          if (!bucket) { bucket = []; workerRowsAll.set(r.workerId, bucket); }
          bucket.push(r);
        }
      });
    });

    var dirtyWorkers = new Map(); // workerId -> Row[] (live rows with model/effort edit)
    var leftDirtyModelRows = [];
    var readyRoleRooms = new Map();
    var skippedRoleRows = [];
    var dirtyRowCount = 0;

    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        var d = st.drafts.get(r.rowId);
        if (!d) return;
        if (rowIsDirty(d)) dirtyRowCount += 1;
        if (rowHasRoleEdit(d) && r.roomId) {
          if (d.roleDrifted) {
            skippedRoleRows.push({ row: r, draft: d, reason: d.roleDriftReason || "Room roles changed — refresh preview." });
          } else {
            var entry = readyRoleRooms.get(r.roomId) || { room_id: r.roomId, expected_version: r.rolesVersion, changes: [], rows: [] };
            if (d.rolesTouched && !sameRoleSelection(d.roles, d.baseAssignedRoles)) {
              entry.changes.push({
                subject: "agent:" + r.agentId,
                roles: d.roles === null ? null : d.roles.slice(),
                expected_joined_at: r.joinedAt
              });
              entry.rows.push({ row: r, draft: d, kind: "agent" });
            }
            if (d.roomDefaultTouched && !sameRoleSelection(d.roomDefault, d.baseRoomDefaultRoles)) {
              var subj = "harness:" + r.harness;
              if (!entry.changes.some(function (c) { return c.subject === subj; })) {
                entry.changes.push({
                  subject: subj,
                  roles: d.roomDefault === null ? null : d.roomDefault.slice()
                });
              }
              entry.rows.push({ row: r, draft: d, kind: "default" });
            }
            if (entry.changes.length) readyRoleRooms.set(r.roomId, entry);
          }
        }
        if (rowHasModelEdit(d) && !r.isExternal && r.workerId) {
          var arr = dirtyWorkers.get(r.workerId);
          if (!arr) { arr = []; dirtyWorkers.set(r.workerId, arr); }
          arr.push(r);
        }
      });
    });

    st.drafts.forEach(function (d, rowId) {
      if (!liveRowById.has(rowId) && rowIsDirty(d)) {
        dirtyRowCount += 1;
        leftDirtyModelRows.push({ rowId: rowId, draft: d });
      }
    });

    var workerPlans = []; // one per unique dirty workerId
    var workerPlanById = new Map();
    dirtyWorkers.forEach(function (dirtyRows, wid) {
      var allRows = (workerRowsAll.get(wid) || dirtyRows).slice().sort(function (a, b) { return a.rowId.localeCompare(b.rowId); });
      var primaryRow = allRows.find(function (r) { return !r.isForeignShared; }) || allRows[0];
      var sharedCount = allRows.length;
      var label = sharedCount > 1
        ? (primaryRow.roomName + " (+" + (sharedCount - 1) + " shared)")
        : primaryRow.roomName;

      // Check for conflicting model or effort edits across shared memberships of this exact worker.
      var chosenModel = undefined;
      var chosenEffort = undefined;
      var conflictMsg = "";
      for (var i = 0; i < dirtyRows.length; i += 1) {
        var dr = dirtyRows[i];
        var dd = st.drafts.get(dr.rowId);
        if (!dd) continue;
        if (dd.model !== undefined) {
          if (chosenModel === undefined) chosenModel = dd.model;
          else if (chosenModel !== dd.model) {
            conflictMsg = "Conflicting model edits across shared rooms (" + allRows.map(function (x) { return x.roomName; }).join(", ") + ")";
            break;
          }
        }
        if (dd.effort !== undefined) {
          if (chosenEffort === undefined) chosenEffort = dd.effort;
          else if (chosenEffort !== dd.effort) {
            conflictMsg = "Conflicting effort edits across shared rooms (" + allRows.map(function (x) { return x.roomName; }).join(", ") + ")";
            break;
          }
        }
      }

      var edit = {};
      if (chosenModel !== undefined) edit.model = chosenModel;
      if (chosenEffort !== undefined) edit.effort = chosenEffort;
      if (!conflictMsg && chosenEffort !== undefined) {
        var effConflict = settingsStagedEffortConflict(primaryRow, { model: chosenModel, effort: chosenEffort });
        if (effConflict) conflictMsg = effConflict;
      }
      var contributingRooms = Array.from(new Set(allRows.map(function (r) { return r.roomId; }).filter(Boolean))).sort();
      var expected = { worker_id: wid, fence: primaryRow.workerFence };
      if (primaryRow.roomId) expected.room_id = primaryRow.roomId;
      if (primaryRow.keeperInbox) expected.keeper_inbox = primaryRow.keeperInbox;
      if (contributingRooms.length > 1) expected.contributing_rooms = contributingRooms;
      var batchExpected = Object.assign({}, expected);
      if (contributingRooms.length > 0) batchExpected.contributing_rooms = contributingRooms;
      var contributing = settingsContributingSnapshot(allRows, st.drafts);
      var key = settingsWorkerPreviewKey(wid, edit, batchExpected, contributing);

      var anyReplaced = dirtyRows.some(function (r) { return Boolean(st.drafts.get(r.rowId)?.replaced); });
      var anyDrifted = dirtyRows.some(function (r) { return Boolean(st.drafts.get(r.rowId)?.modelDrifted); }) ||
        leftDirtyModelRows.some(function (x) { return x.draft.baseWorkerId === wid; });
      var driftRow = dirtyRows.find(function (r) { return Boolean(st.drafts.get(r.rowId)?.modelDrifted); });
      var blockedReason = null;
      for (var bIdx = 0; bIdx < allRows.length; bIdx += 1) {
        var br = catalogWriteBlockedReason(allRows[bIdx].modelSnapshot);
        if (br) { blockedReason = br; break; }
      }

      var entry = st.workerPreviews.get(wid) || null;
      var status = "needs_preview";
      var reason = "";
      var preview = null;
      var uncertainWrite = entry && entry.uncertainWrite && entry.uncertainWrite.key === key ? entry.uncertainWrite : null;

      if (conflictMsg) {
        status = "conflict";
        reason = conflictMsg;
      } else if (anyReplaced) {
        status = "replaced";
        reason = "Target worker was replaced — discard or re-select on the new session.";
      } else if (anyDrifted) {
        status = "drifted";
        reason = (driftRow && st.drafts.get(driftRow.rowId)?.modelDriftReason) || "Target changed — refresh preview.";
      } else if (blockedReason) {
        status = "blocked";
        reason = blockedReason;
      } else if (uncertainWrite) {
        status = "uncertain";
        reason = uncertainWrite.message || "Write status uncertain — reconcile before retrying.";
      } else if (entry && entry.key === key) {
        if (entry.status === "ready" && entry.preview) {
          if (entry.preview.confirmation || (entry.preview.requiresRestart && entry.preview.restartTarget)) {
            status = "ready";
            preview = entry.preview;
          } else {
            status = "blocked";
            preview = entry.preview;
            reason = entry.preview.reason || "No live change available.";
          }
        } else if (entry.status === "queued" || entry.status === "checking") {
          status = "checking";
          reason = "Checking preview…";
        } else if (entry.status === "error") {
          status = "error";
          reason = entry.error || "Preview failed — retry.";
        } else if (entry.status === "blocked") {
          status = "blocked";
          preview = entry.preview;
          reason = entry.error || (entry.preview && entry.preview.reason) || "Blocked.";
        }
      }

      // Mirror status/preview back onto contributing dirty drafts for compact row rendering.
      dirtyRows.forEach(function (r) {
        var d = st.drafts.get(r.rowId);
        if (!d) return;
        if (status === "ready" && preview) {
          d.preview = preview;
        } else if (status === "blocked" && preview) {
          d.preview = preview;
        } else if (status === "conflict") {
          d.preview = { confirmation: null, timing: null, reason: conflictMsg, requiresRestart: false, error: conflictMsg };
        } else if (status === "error" || status === "uncertain") {
          d.preview = { confirmation: null, timing: null, reason: reason, requiresRestart: false, error: reason };
        } else if (status === "checking" || status === "needs_preview" || status === "drifted" || status === "replaced") {
          d.preview = null;
        }
      });

      var planObj = {
        workerId: wid,
        harness: primaryRow.harness,
        label: label,
        primaryRow: primaryRow,
        allRows: allRows,
        dirtyRows: dirtyRows,
        sharedCount: sharedCount,
        edit: edit,
        expected: expected,
        batchExpected: batchExpected,
        contributing: contributing,
        key: key,
        status: status,
        reason: reason,
        preview: preview,
        uncertainWrite: uncertainWrite,
        isQueueable: Boolean(status === "ready" && preview && preview.timing === "when_idle"),
        requiresRestart: Boolean(status === "ready" && preview && preview.requiresRestart)
      };
      workerPlans.push(planObj);
      workerPlanById.set(wid, planObj);
    });

    var readyWorkerPlans = workerPlans.filter(function (p) { return p.status === "ready"; });
    var readyLiveWorkerPlans = readyWorkerPlans.filter(function (p) { return !p.requiresRestart; });
    var readyRestartPlans = readyWorkerPlans.filter(function (p) { return p.requiresRestart; });
    var checkingWorkerPlans = workerPlans.filter(function (p) { return p.status === "checking" || p.status === "needs_preview"; });
    var failedWorkerPlans = workerPlans.filter(function (p) { return p.status === "error"; });
    var conflictedWorkerPlans = workerPlans.filter(function (p) { return p.status === "conflict"; });
    var driftedWorkerPlans = workerPlans.filter(function (p) { return p.status === "drifted" || p.status === "replaced"; });
    var blockedWorkerPlans = workerPlans.filter(function (p) { return p.status === "blocked"; });
    var uncertainWorkerPlans = workerPlans.filter(function (p) { return p.status === "uncertain"; });
    var queueableCount = readyLiveWorkerPlans.filter(function (p) { return p.isQueueable; }).length;

    var readyRoleChangesCount = 0;
    readyRoleRooms.forEach(function (b) { readyRoleChangesCount += b.rows.length; });
    var readyLiveTargetCount = readyLiveWorkerPlans.length + readyRoleChangesCount;
    var useLiveBatchOnly = readyLiveTargetCount > 0 && actionAvailable("models.batch_apply");
    var applyMode = readyLiveTargetCount > 0 ? "live" : (readyRestartPlans.length > 0 ? "restart" : "none");
    // Under durable batch mode, same-session restarts are excluded from the batch eligible count and require separate consent.
    var readyTargetCount = useLiveBatchOnly
      ? readyLiveTargetCount
      : (readyLiveTargetCount > 0 ? (readyWorkerPlans.length + readyRoleChangesCount) : readyRestartPlans.length);
    var totalUniqueTargets = workerPlans.length + readyRoleChangesCount + skippedRoleRows.length;
    var retryableWorkers = failedWorkerPlans.concat(
      driftedWorkerPlans.filter(function (p) { return p.status === "drifted"; })
    );
    var issues = []
      .concat(conflictedWorkerPlans)
      .concat(uncertainWorkerPlans)
      .concat(failedWorkerPlans)
      .concat(driftedWorkerPlans)
      .concat(blockedWorkerPlans)
      .concat(skippedRoleRows.map(function (item) {
        return {
          workerId: null,
          harness: item.row.harness,
          label: item.row.roomName,
          status: "drifted",
          reason: item.reason
        };
      }));

    return {
      workerRowsAll: workerRowsAll,
      workerPlans: workerPlans,
      workerPlanById: workerPlanById,
      readyWorkerPlans: readyWorkerPlans,
      readyLiveWorkerPlans: readyLiveWorkerPlans,
      checkingWorkerPlans: checkingWorkerPlans,
      failedWorkerPlans: failedWorkerPlans,
      conflictedWorkerPlans: conflictedWorkerPlans,
      driftedWorkerPlans: driftedWorkerPlans,
      blockedWorkerPlans: blockedWorkerPlans,
      uncertainWorkerPlans: uncertainWorkerPlans,
      retryableWorkers: retryableWorkers,
      issues: issues,
      readyRoleRooms: readyRoleRooms,
      skippedRoleRows: skippedRoleRows,
      readyRoleChangesCount: readyRoleChangesCount,
      readyLiveTargetCount: readyLiveTargetCount,
      applyMode: applyMode,
      useLiveBatchOnly: useLiveBatchOnly,
      readyTargetCount: readyTargetCount,
      totalUniqueTargets: totalUniqueTargets,
      dirtyRowCount: dirtyRowCount,
      queueableCount: queueableCount,
      readyRestartPlans: readyRestartPlans,
      leftDirtyModelRows: leftDirtyModelRows
    };
  }

  function settingsConfirmSignature(analysis) {
    var restarts = analysis.readyRestartPlans
      .map(function (p) {
        var rt = p.preview.restartTarget;
        return [p.workerId, rt.model, rt.fence, "restart_same_session", rt.room_id || "", rt.keeper_inbox || "", p.primaryRow.catalogDigest, p.key];
      })
      .sort(function (a, b) { return a[0].localeCompare(b[0]); });
    if (analysis.useLiveBatchOnly || analysis.applyMode === "restart") {
      return JSON.stringify({ restarts: restarts });
    }
    var live = analysis.readyLiveWorkerPlans
      .map(function (p) { return [p.workerId, p.preview.confirmation || "", p.key]; })
      .sort(function (a, b) { return a[0].localeCompare(b[0]); });
    return JSON.stringify({ restarts: restarts, live: live, roles: analysis.readyRoleChangesCount });
  }

  function buildFrozenPreviewFromTarget(task, confirmation, targetReason, targetTiming) {
    var r = task.primaryRow;
    var nonLiveReason = "Requires a provider change outside the live session";
    var isNonLiveProviderChange = Boolean(
      !confirmation &&
      targetReason === nonLiveReason &&
      task.edit.model !== undefined &&
      task.edit.model !== null &&
      r.modelSnapshot &&
      !modelChoiceAppliesLive(r.modelSnapshot, str(task.edit.model)) &&
      eligibleRestartSameSessionMode(r.modelSnapshot)
    );
    var requiresRestart = Boolean(isNonLiveProviderChange && task.edit.effort === undefined);
    var effectiveReason = targetReason;
    if (isNonLiveProviderChange && task.edit.effort !== undefined) {
      effectiveReason = "Restart model separately before changing effort";
    }
    return {
      confirmation: confirmation ? str(confirmation) : null,
      timing: targetTiming ? str(targetTiming) : null,
      reason: effectiveReason,
      requiresRestart: requiresRestart,
      restartTarget: requiresRestart ? {
        worker_id: task.workerId,
        model: str(task.edit.model),
        fence: r.workerFence,
        room_id: r.roomId || null,
        keeper_alias: r.keeperAlias || null,
        keeper_inbox: r.keeperInbox || null
      } : null,
      expected: task.expected,
      batchExpected: task.batchExpected || task.expected,
      contributing: task.contributing,
      key: task.key,
      error: ""
    };
  }

  function runBatchSettingsPreview(st, chunk) {
    var abortCtrl = settingsNewAbortController();
    var settled = false;
    var batchRec = { abortCtrl: abortCtrl, timerId: null, activeCount: chunk.length };
    if (st.batchPreviewControllers) st.batchPreviewControllers.add(batchRec);

    var finishAll = function (applyPerTask) {
      if (settled) return;
      settled = true;
      if (batchRec.timerId !== null) {
        settingsClearTimeout(batchRec.timerId);
        batchRec.timerId = null;
      }
      if (st.batchPreviewControllers) st.batchPreviewControllers.delete(batchRec);
      st.previewInFlight = Math.max(0, st.previewInFlight - 1);
      chunk.forEach(function (item) {
        var entry = st.workerPreviews.get(item.task.workerId);
        if (!entry) return;
        if (entry.batchRec === batchRec) entry.batchRec = null;
        if (ui.settingsOpen && ui.settingsState === st && entry.token === item.task.token && entry.key === item.task.key) {
          applyPerTask(item, entry);
        }
      });
      if (ui.settingsOpen && ui.settingsState === st) {
        pumpSettingsPreviewPool(st);
        renderSettingsGrid();
      }
    };

    chunk.forEach(function (item) {
      item.entry.batchRec = batchRec;
    });

    batchRec.timerId = settingsSetTimeout(function () {
      if (settled) return;
      if (abortCtrl) {
        try { abortCtrl.abort(); } catch (_e) { /* ignore */ }
      }
      finishAll(function (_item, entry) {
        entry.status = "error";
        entry.preview = null;
        entry.error = "Preview timed out — retry.";
      });
    }, SETTINGS_PREVIEW_TIMEOUT_MS);

    var payloadItems = chunk.map(function (item) {
      return {
        worker_id: item.task.workerId,
        edit: Object.assign({}, item.task.edit, { expected: item.task.batchExpected || item.task.expected })
      };
    });
    var actOpts = abortCtrl ? { signal: abortCtrl.signal } : undefined;
    Promise.resolve(Portal.act("models.batch_preview", { items: payloadItems }, actOpts)).then(function (ans) {
      if (settled) return;
      if (!ans || !ans.ok) {
        if (ans && ans.code === "aborted") {
          finishAll(function (_item, entry) {
            entry.status = "idle";
            entry.preview = null;
            entry.error = "";
          });
          return;
        }
        var err = str(ans && ans.message) || "Preview failed";
        finishAll(function (_item, entry) {
          entry.status = "error";
          entry.preview = null;
          entry.error = err;
        });
        return;
      }
      var resByWorker = new Map();
      list(ans.result && ans.result.items).forEach(function (row) {
        if (row && row.worker_id) resByWorker.set(str(row.worker_id), row);
      });
      finishAll(function (item, entry) {
        var row = resByWorker.get(item.task.workerId);
        if (!row) {
          entry.status = "error";
          entry.preview = null;
          entry.error = "Missing preview result — retry.";
          return;
        }
        var stName = str(row.status);
        var reason = row.reason ? str(row.reason) : null;
        var confirmation = row.confirmation ? str(row.confirmation) : null;
        var timing = row.timing ? str(row.timing) : null;
        var frozen = buildFrozenPreviewFromTarget(item.task, stName === "ready" ? confirmation : null, reason, timing);
        if (stName === "conflict") {
          entry.status = "conflict";
          entry.preview = frozen;
          entry.error = reason || "Conflicting edits for this worker.";
        } else if (stName === "drifted") {
          entry.status = "drifted";
          entry.preview = null;
          entry.error = reason || "Target changed — refresh preview.";
        } else if (frozen.confirmation || frozen.requiresRestart) {
          entry.status = "ready";
          entry.preview = frozen;
          entry.error = "";
        } else {
          entry.status = "blocked";
          entry.preview = frozen;
          entry.error = reason || "No live change available.";
        }
      });
    }, function (error) {
      if (settled) return;
      var msg = str(error && error.message) || "Preview failed";
      finishAll(function (_item, entry) {
        entry.status = "error";
        entry.preview = null;
        entry.error = msg;
      });
    });
  }

  function pumpSettingsPreviewPool(st) {
    if (!ui.settingsOpen || ui.settingsState !== st) return;
    if (actionAvailable("models.batch_preview")) {
      while (st.previewInFlight < SETTINGS_PREVIEW_CONCURRENCY && st.previewQueue.length > 0) {
        var chunk = [];
        while (chunk.length < SETTINGS_BATCH_PREVIEW_CHUNK && st.previewQueue.length > 0) {
          var bTask = st.previewQueue.shift();
          var bEntry = st.workerPreviews.get(bTask.workerId);
          if (!bEntry || bEntry.token !== bTask.token || bEntry.key !== bTask.key) continue;
          var bBlocked = catalogWriteBlockedReason(bTask.primaryRow.modelSnapshot);
          if (bBlocked) {
            bEntry.status = "blocked";
            bEntry.preview = { confirmation: null, timing: null, reason: bBlocked, requiresRestart: false, error: bBlocked };
            bEntry.error = bBlocked;
            continue;
          }
          bEntry.status = "checking";
          bEntry.error = "";
          chunk.push({ task: bTask, entry: bEntry });
        }
        if (!chunk.length) break;
        st.previewInFlight += 1;
        st.previewPending = true;
        runBatchSettingsPreview(st, chunk);
      }
      var bStillPending = st.previewInFlight > 0 || st.previewQueue.length > 0;
      if (st.previewPending !== bStillPending) st.previewPending = bStillPending;
      return;
    }
    while (st.previewInFlight < SETTINGS_PREVIEW_CONCURRENCY && st.previewQueue.length > 0) {
      var task = st.previewQueue.shift();
      var entry = st.workerPreviews.get(task.workerId);
      if (!entry || entry.token !== task.token || entry.key !== task.key) continue;
      entry.status = "checking";
      entry.error = "";
      st.previewInFlight += 1;
      st.previewPending = true;
      runOneSettingsPreview(st, entry, task);
    }
    var stillPending = st.previewInFlight > 0 || st.previewQueue.length > 0;
    if (st.previewPending !== stillPending) {
      st.previewPending = stillPending;
    }
  }

  function runOneSettingsPreview(st, entry, task) {
    var settled = false;
    var finish = function (nextStatus, nextPreview, nextError) {
      if (settled) return;
      settled = true;
      if (entry.timerId !== null && entry.timerId !== undefined) {
        settingsClearTimeout(entry.timerId);
        entry.timerId = null;
      }
      entry.abortCtrl = null;
      st.previewInFlight = Math.max(0, st.previewInFlight - 1);
      if (ui.settingsOpen && ui.settingsState === st && entry.token === task.token && entry.key === task.key) {
        entry.status = nextStatus;
        entry.preview = nextPreview;
        entry.error = nextError || "";
      }
      if (ui.settingsOpen && ui.settingsState === st) {
        pumpSettingsPreviewPool(st);
        renderSettingsGrid();
      }
    };

    var r = task.primaryRow;
    var blocked = catalogWriteBlockedReason(r.modelSnapshot);
    if (blocked) {
      finish("blocked", { confirmation: null, timing: null, reason: blocked, requiresRestart: false, error: blocked }, blocked);
      return;
    }
    if (!actionAvailable("models.preview")) {
      finish("error", null, "Model preview unavailable");
      return;
    }

    var abortCtrl = settingsNewAbortController();
    entry.abortCtrl = abortCtrl;
    entry.timerId = settingsSetTimeout(function () {
      if (settled) return;
      if (abortCtrl) {
        try { abortCtrl.abort(); } catch (_e) { /* ignore */ }
      }
      finish("error", null, "Preview timed out — retry.");
    }, SETTINGS_PREVIEW_TIMEOUT_MS);

    var editPayload = Object.assign({}, task.edit, { expected: task.expected });
    var actOpts = abortCtrl ? { signal: abortCtrl.signal } : undefined;
    Promise.resolve(Portal.act("models.preview", { scope: { worker: task.workerId }, edit: editPayload }, actOpts)).then(function (ans) {
      if (settled || !ui.settingsOpen || ui.settingsState !== st || entry.token !== task.token || entry.key !== task.key) {
        if (!settled) finish("idle", null, "");
        return;
      }
      if (!ans || !ans.ok) {
        if (ans && ans.code === "aborted") {
          finish("idle", null, "");
          return;
        }
        var err = str(ans && ans.message) || "Preview failed";
        finish("error", null, err);
        return;
      }
      var plan = ans.result || {};
      var target = list(plan.targets).find(function (t) { return t && t.worker === task.workerId; }) || null;
      var nonLiveReason = "Requires a provider change outside the live session";
      var targetReason = target && target.reason ? str(target.reason) : null;
      var isNonLiveProviderChange = Boolean(
        !plan.confirmation &&
        target &&
        targetReason === nonLiveReason &&
        task.edit.model !== undefined &&
        task.edit.model !== null &&
        r.modelSnapshot &&
        !modelChoiceAppliesLive(r.modelSnapshot, str(task.edit.model)) &&
        eligibleRestartSameSessionMode(r.modelSnapshot)
      );
      var requiresRestart = Boolean(isNonLiveProviderChange && task.edit.effort === undefined);
      var effectiveReason = targetReason;
      if (isNonLiveProviderChange && task.edit.effort !== undefined) {
        effectiveReason = "Restart model separately before changing effort";
      }
      var frozenPreview = {
        confirmation: plan.confirmation ? str(plan.confirmation) : null,
        timing: target && target.timing ? str(target.timing) : null,
        reason: effectiveReason,
        requiresRestart: requiresRestart,
        restartTarget: requiresRestart ? {
          worker_id: task.workerId,
          model: str(task.edit.model),
          fence: r.workerFence,
          room_id: r.roomId || null,
          keeper_alias: r.keeperAlias || null,
          keeper_inbox: r.keeperInbox || null
        } : null,
        expected: task.expected,
        contributing: task.contributing,
        key: task.key,
        error: ""
      };
      if (frozenPreview.confirmation || requiresRestart) {
        finish("ready", frozenPreview, "");
      } else {
        finish("blocked", frozenPreview, effectiveReason || "No live change available.");
      }
    }, function (error) {
      if (settled || !ui.settingsOpen || ui.settingsState !== st || entry.token !== task.token || entry.key !== task.key) {
        if (!settled) finish("idle", null, "");
        return;
      }
      var msg = str(error && error.message) || "Preview failed";
      finish("error", null, msg);
    });
  }

  function refreshSettingsPreviews(resetDrift, onlyWorkerIds) {
    var st = ui.settingsState;
    if (!ui.settingsOpen || !st) return;
    var groups = buildLiveSettingsSnapshot();
    var targetSet = onlyWorkerIds ? new Set(onlyWorkerIds) : null;

    if (resetDrift) {
      st.confirmRestart = null;
      st.applyError = "";
      groups.forEach(function (g) {
        g.rows.forEach(function (r) {
          var d = st.drafts.get(r.rowId);
          if (!d) return;
          if (targetSet && (!r.workerId || !targetSet.has(r.workerId))) return;
          // Never rebind a replacement worker on refresh.
          var isReplacement = Boolean(
            d.replaced ||
            (d.baseWorkerId && r.workerId && d.baseWorkerId !== r.workerId) ||
            (d.baseWorkerId && !r.workerId) ||
            (d.baseKeeperInbox && d.baseKeeperInbox !== str(r.keeperInbox))
          );
          if (!isReplacement) {
            d.baseCatalogDigest = r.catalogDigest;
            d.baseWorkerFence = r.workerFence;
            d.modelDrifted = false;
            d.modelDriftReason = "";
            d.applyError = "";
            if (!targetSet) {
              d.baseRolesVersion = r.rolesVersion;
              d.baseJoinedAt = r.joinedAt;
              d.roleDrifted = false;
              d.roleDriftReason = "";
            }
            if (r.workerId) {
              var wp = st.workerPreviews.get(r.workerId);
              if (wp && (wp.status === "drifted" || wp.status === "error" || !wp.preview)) {
                cancelWorkerPreviewEntry(wp);
                wp.status = "idle";
                wp.preview = null;
                wp.error = "";
              }
            }
          }
        });
      });
    }

    syncSettingsDrift(groups, st);
    var analysis = analyzeSettingsTargets(groups, st);

    // Abort and clean up previews for workers that are no longer dirty or became conflicted/drifted/blocked/replaced.
    st.workerPreviews.forEach(function (entry, wid) {
      var plan = analysis.workerPlanById.get(wid);
      if (!plan) {
        cancelWorkerPreviewEntry(entry);
        st.workerPreviews.delete(wid);
        return;
      }
      if (plan.status === "conflict" || plan.status === "drifted" || plan.status === "replaced" || plan.status === "blocked") {
        if (entry.status === "queued" || entry.status === "checking") {
          cancelWorkerPreviewEntry(entry);
          entry.status = plan.status;
          entry.preview = null;
          entry.error = plan.reason;
        }
      }
    });

    // Enqueue ONLY unique workers whose preview is missing, key-mismatched, or explicitly retried.
    analysis.workerPlans.forEach(function (plan) {
      if (targetSet && !targetSet.has(plan.workerId)) return;
      if (plan.status === "conflict" || plan.status === "drifted" || plan.status === "replaced" ||
          plan.status === "blocked" || plan.status === "uncertain") {
        return;
      }
      var entry = st.workerPreviews.get(plan.workerId);
      if (entry && entry.key === plan.key && (entry.status === "ready" || entry.status === "checking" || entry.status === "queued")) {
        // Already validated or already in flight for this exact key — do NOT duplicate!
        return;
      }
      if (entry && entry.key === plan.key && entry.status === "error" && !resetDrift && !targetSet) {
        // Preserve error state until user explicitly retries or edits this worker.
        return;
      }
      if (!entry) {
        entry = {
          workerId: plan.workerId,
          key: plan.key,
          token: 0,
          status: "queued",
          preview: null,
          error: "",
          abortCtrl: null,
          timerId: null,
          uncertainWrite: null
        };
        st.workerPreviews.set(plan.workerId, entry);
      } else {
        cancelWorkerPreviewEntry(entry);
        entry.key = plan.key;
        entry.status = "queued";
        entry.preview = null;
        entry.error = "";
      }
      entry.token = ++st.previewTokenSeq;
      st.previewQueue.push({
        workerId: plan.workerId,
        token: entry.token,
        key: plan.key,
        primaryRow: plan.primaryRow,
        edit: plan.edit,
        expected: plan.expected,
        batchExpected: plan.batchExpected,
        contributing: plan.contributing
      });
    });

    pumpSettingsPreviewPool(st);
    renderSettingsGrid();
  }

  function settingsGroupChoices(group) {
    var map = new Map();
    group.rows.forEach(function (r) {
      if (r.isExternal || !r.modelSnapshot) return;
      list(r.modelSnapshot.choices).forEach(function (c) {
        var cid = str(c.id);
        if (!map.has(cid)) map.set(cid, { id: cid, label: str(c.label || c.id) });
      });
    });
    return Array.from(map.values());
  }

  /** Resolves the effective choice for a Settings row, honoring any staged model without falling back to choices[0]. */
  function settingsRowChoice(row, draft) {
    if (!row || row.isExternal || !row.modelSnapshot) return null;
    var model = row.modelSnapshot;
    var choices = list(model.choices);
    if (draft && draft.model !== undefined) {
      if (draft.model === null) {
        var defId = model.default_model ? str(model.default_model) : "";
        return defId
          ? choices.find(function (c) { return str(c.id) === defId || str(c.resolved_model) === defId; }) || null
          : null;
      }
      var stagedId = str(draft.model);
      return choices.find(function (c) { return str(c.id) === stagedId || str(c.resolved_model) === stagedId; }) || null;
    }
    return resolvedChoiceForModel(model);
  }

  /** Resolves the effort setting for a Settings row using its staged or actual model choice (never borrowing choices[0]). */
  function settingsRowEffortSetting(row, draft) {
    if (!row || row.isExternal || !row.modelSnapshot) return null;
    var choice = settingsRowChoice(row, draft);
    if (!choice) return null;
    var eff = settingsForModel(row.modelSnapshot, choice).find(function (s) { return s.id === "effort"; }) || null;
    if (!eff) return null;
    // Server model-plan refuses effort-only changes when the current model is not observed;
    // keep effort read-only until a model is staged alongside it.
    var hasStagedModel = Boolean(draft && draft.model !== undefined);
    var hasObservedModel = Boolean(row.modelSnapshot.thread && row.modelSnapshot.thread_source === "observed");
    if (!hasStagedModel && !hasObservedModel) {
      return Object.assign({}, eff, { writable: false, requires_model_first: true });
    }
    return eff;
  }

  /** Returns a clear reason when a row's staged effort is incompatible with its staged/current model. */
  function settingsStagedEffortConflict(row, draft) {
    if (!row || row.isExternal || !draft || draft.effort === undefined) return "";
    var effSetting = settingsRowEffortSetting(row, draft);
    var targetModelName = settingsDisplayedModel(row, draft);
    var effLabel = draft.effort === null ? "default" : str(draft.effort);
    if (!effSetting || !Array.isArray(effSetting.values) || effSetting.values.length === 0) {
      return "Staged effort \"" + effLabel + "\" is not supported by " + targetModelName + " — clear or change effort.";
    }
    if (effSetting.writable !== true || effSetting.kind === "unknown") {
      return "Effort is read-only for " + targetModelName + " — clear staged effort.";
    }
    if (draft.effort !== null) {
      var stagedEff = str(draft.effort);
      var supported = effSetting.values.some(function (v) { return str(v.id) === stagedEff; });
      if (!supported) {
        return "Staged effort \"" + stagedEff + "\" is not available for " + targetModelName + " — pick a supported level or clear it.";
      }
    }
    return "";
  }

  function settingsGroupEffortSetting(group, drafts) {
    var mergedValues = [];
    var seen = new Set();
    var baseSetting = null;
    var writableCount = 0;
    for (var i = 0; i < group.rows.length; i += 1) {
      var r = group.rows[i];
      if (r.isExternal || !r.modelSnapshot) continue;
      var eff = settingsRowEffortSetting(r, drafts ? drafts.get(r.rowId) : null);
      if (!eff || !Array.isArray(eff.values) || eff.values.length === 0) continue;
      if (!baseSetting) baseSetting = eff;
      if (eff.writable === true && eff.kind !== "unknown") writableCount += 1;
      eff.values.forEach(function (v) {
        var vid = str(v.id);
        if (!seen.has(vid)) {
          seen.add(vid);
          mergedValues.push(v);
        }
      });
    }
    if (!baseSetting || !mergedValues.length) return null;
    return Object.assign({}, baseSetting, {
      writable: writableCount > 0,
      values: mergedValues
    });
  }

  function settingsEffectiveValueKey(row, draft, field) {
    if (field === "model") {
      if (draft && draft.model !== undefined) {
        return draft.model === null ? "staged:default" : "staged:" + str(draft.model);
      }
      if (row.observedModel) return "obs:" + row.observedModel;
      if (row.configuredModel) return "cfg:" + row.configuredModel;
      return "unknown";
    }
    var effChoice = settingsRowChoice(row, draft);
    var effSetting = settingsRowEffortSetting(row, draft);
    if (draft && draft.effort !== undefined) {
      var conflict = settingsStagedEffortConflict(row, draft);
      return (conflict ? "conflict:" : "staged:") + (draft.effort === null ? "default" : str(draft.effort));
    }
    if (!effSetting) return effChoice ? "unsupported" : "unavailable";
    var compatObs = compatibleEffortValue(row.modelSnapshot, effChoice, row.observedEffort);
    var compatCfg = compatibleEffortValue(row.modelSnapshot, effChoice, row.configuredEffort);
    if (draft && draft.model !== undefined) {
      if (compatObs) return "obs:" + compatObs;
      return "unset";
    }
    if (compatObs) return "obs:" + compatObs;
    if (compatCfg) return "cfg:" + compatCfg;
    return "unknown";
  }

  function settingsDisplayedModel(row, draft) {
    if (draft && draft.model !== undefined) {
      return draft.model === null ? "Default" : choiceDisplayLabel(row.modelSnapshot, str(draft.model));
    }
    if (row.observedModel) return choiceDisplayLabel(row.modelSnapshot, row.observedModel);
    if (row.configuredModel) return "Pinned: " + choiceDisplayLabel(row.modelSnapshot, row.configuredModel);
    return "unknown";
  }

  function settingsNoEffortLabel(row, draft) {
    if (settingsRowChoice(row, draft)) return "Not supported";
    var knownId = (draft && draft.model !== undefined)
      ? (draft.model === null ? (row.modelSnapshot && row.modelSnapshot.default_model ? str(row.modelSnapshot.default_model) : "") : str(draft.model))
      : (row.observedModel || row.configuredModel || "");
    return knownId ? "Unavailable" : "Model unknown";
  }

  function settingsDisplayedEffort(row, draft) {
    var effChoice = settingsRowChoice(row, draft);
    var effSetting = settingsRowEffortSetting(row, draft);
    if (draft && draft.effort !== undefined) {
      var stagedText = draft.effort === null ? "Default" : settingValueLabel(effSetting, str(draft.effort));
      var conflict = settingsStagedEffortConflict(row, draft);
      return conflict ? (stagedText + " (incompatible)") : stagedText;
    }
    if (!effSetting) return settingsNoEffortLabel(row, draft);
    var compatObs = compatibleEffortValue(row.modelSnapshot, effChoice, row.observedEffort);
    var compatCfg = compatibleEffortValue(row.modelSnapshot, effChoice, row.configuredEffort);
    if (draft && draft.model !== undefined) {
      if (compatObs) return settingValueLabel(effSetting, compatObs);
      return "Not set";
    }
    if (compatObs) return settingValueLabel(effSetting, compatObs);
    if (compatCfg) return "Pinned: " + settingValueLabel(effSetting, compatCfg);
    return "unknown";
  }

  function settingsGroupSummaryValue(group, drafts, field) {
    var managed = group.rows.filter(function (r) { return !r.isExternal; });
    if (!managed.length) return "—";
    var keys = managed.map(function (r) {
      return settingsEffectiveValueKey(r, drafts.get(r.rowId), field);
    });
    var firstKey = keys[0];
    if (!keys.every(function (k) { return k === firstKey; })) return "Mixed";
    var firstRow = managed[0];
    var firstDraft = drafts.get(firstRow.rowId);
    return field === "model" ? settingsDisplayedModel(firstRow, firstDraft) : settingsDisplayedEffort(firstRow, firstDraft);
  }

  function settingsGroupActiveValueId(group, drafts, field) {
    var managed = group.rows.filter(function (r) { return !r.isExternal; });
    if (!managed.length) return null;
    var keys = managed.map(function (r) {
      return settingsEffectiveValueKey(r, drafts.get(r.rowId), field);
    });
    var firstKey = keys[0];
    if (!keys.every(function (k) { return k === firstKey; })) return null;
    var firstRow = managed[0];
    var d = drafts.get(firstRow.rowId);
    if (field === "model") {
      if (d && d.model !== undefined) return d.model === null ? null : str(d.model);
      return firstRow.observedModel || firstRow.configuredModel || null;
    }
    if (d && d.effort !== undefined) return d.effort === null ? null : str(d.effort);
    var firstChoice = settingsRowChoice(firstRow, d);
    return compatibleEffortValue(firstRow.modelSnapshot, firstChoice, firstRow.observedEffort) ||
      compatibleEffortValue(firstRow.modelSnapshot, firstChoice, firstRow.configuredEffort) || null;
  }

  function settingsPendingChangeSummary(row) {
    var model = row && row.modelSnapshot ? row.modelSnapshot : null;
    var ch = model && model.change ? model.change : null;
    if (!ch || (ch.status !== "queued" && ch.status !== "applying")) return "";
    var target = ch.requested_model === null
      ? "Default"
      : ch.requested_model
        ? choiceDisplayLabel(model, str(ch.requested_model))
        : (ch.requested_effort !== undefined ? ("effort " + (ch.requested_effort === null ? "default" : str(ch.requested_effort))) : "model");
    if (ch.status === "applying") return "Applying: " + target;
    var timing = ch.mode === "restart_same_session" || ch.mode === "restart_fresh"
      ? "restart"
      : (row && row.harness === "codex" ? "next turn" : "when idle");
    return "Pending: " + target + " (" + timing + ")";
  }

  function settingsRowImpact(row, draft, workerPlan, sharedCount) {
    if (!draft) return "";
    var parts = [];
    if (rowHasModelEdit(draft)) {
      if (draft.applyError) parts.push("Error: " + draft.applyError);
      else if (workerPlan) {
        if (workerPlan.status === "conflict") parts.push("Conflict: " + workerPlan.reason);
        else if (workerPlan.status === "replaced") parts.push("Replaced — restage or discard");
        else if (workerPlan.status === "drifted") parts.push("Changed — refresh preview");
        else if (workerPlan.status === "uncertain") parts.push("Uncertain — reconcile");
        else if (workerPlan.status === "error") parts.push("Preview error: " + workerPlan.reason);
        else if (workerPlan.status === "checking" || workerPlan.status === "needs_preview") parts.push("Checking preview…");
        else if (workerPlan.preview) {
          if (workerPlan.preview.requiresRestart) parts.push("Restart · same chat");
          else if (workerPlan.preview.reason) parts.push(workerPlan.preview.reason);
          else if (workerPlan.preview.timing === "when_idle") parts.push("When idle");
          else parts.push("Next turn");
        }
      } else if (draft.preview) {
        if (draft.preview.requiresRestart) parts.push("Restart · same chat");
        else if (draft.preview.reason) {
          if (draft.preview.reason === "Pending model change") {
            var pendingDesc = settingsPendingChangeSummary(row);
            parts.push((pendingDesc || "Pending model change") + " — wait or cancel before editing");
          } else {
            parts.push(draft.preview.reason);
          }
        }
        else if (draft.preview.timing === "when_idle") parts.push("When idle");
        else parts.push("Next turn");
      } else {
        parts.push("Checking preview…");
      }
      if (sharedCount && sharedCount > 1) parts.push("Shared (" + sharedCount + " rooms)");
    }
    if (draft.rolesTouched && !sameRoleSelection(draft.roles, draft.baseAssignedRoles)) parts.push(draft.roleDrifted ? "Roles (changed)" : "Roles");
    if (draft.roomDefaultTouched && !sameRoleSelection(draft.roomDefault, draft.baseRoomDefaultRoles)) parts.push(draft.roleDrifted ? "Room default (changed)" : "Room default");
    return parts.join(" + ");
  }

  function settingsTargetBindingOf(r) {
    return {
      rowId: r.rowId,
      kind: r.kind,
      harness: r.harness,
      roomId: r.roomId || null,
      agentId: r.agentId || null,
      joinedAt: str(r.joinedAt),
      rolesVersion: r.rolesVersion,
      workerId: r.workerId || null,
      keeperAlias: r.keeperAlias || null,
      keeperInbox: str(r.keeperInbox),
      workerFence: str(r.workerFence),
      catalogDigest: str(r.catalogDigest)
    };
  }

  function settingsRowMatchesBinding(r, b, field) {
    if (!r || !b || r.rowId !== b.rowId || r.kind !== b.kind || r.harness !== b.harness) return false;
    if (field === "roles") {
      return r.kind === "room_member" &&
        r.roomId === b.roomId &&
        r.agentId === b.agentId &&
        str(r.joinedAt) === b.joinedAt &&
        r.rolesVersion === b.rolesVersion;
    }
    return !r.isExternal &&
      !catalogWriteBlockedReason(r.modelSnapshot) &&
      r.workerId === b.workerId &&
      r.roomId === b.roomId &&
      r.keeperAlias === b.keeperAlias &&
      str(r.keeperInbox) === b.keeperInbox &&
      str(r.workerFence) === b.workerFence &&
      str(r.catalogDigest) === b.catalogDigest;
  }

  function resolveSettingsPopoverTargets(pop) {
    if (!pop) return null;
    var groups = buildLiveSettingsSnapshot();
    var group = groups.find(function (g) { return g.harness === pop.harness; }) || null;
    if (!group) return null;
    var bound = Array.isArray(pop.boundTargets) ? pop.boundTargets : [];
    if (pop.rowId) {
      if (bound.length !== 1 || bound[0].rowId !== pop.rowId) return null;
      var row = group.rows.find(function (r) { return r.rowId === pop.rowId; }) || null;
      if (!row || !settingsRowMatchesBinding(row, bound[0], pop.field)) return null;
      return { group: group, row: row, targetRows: [row] };
    }
    var eligible = group.rows.filter(function (r) {
      if (pop.field === "roles") return r.kind === "room_member";
      return !r.isExternal && !catalogWriteBlockedReason(r.modelSnapshot);
    });
    if (eligible.length === 0 || eligible.length !== bound.length) return null;
    var byId = new Map();
    eligible.forEach(function (r) { byId.set(r.rowId, r); });
    var matched = [];
    for (var i = 0; i < bound.length; i += 1) {
      var candidate = byId.get(bound[i].rowId) || null;
      if (!settingsRowMatchesBinding(candidate, bound[i], pop.field)) return null;
      matched.push(candidate);
    }
    return { group: group, row: null, targetRows: matched };
  }

  function openSettingsPopover(opts) {
    if (!ui.settingsOpen || !ui.settingsState) return;
    if (ui.settingsPopover && ui.settingsPopover.openerKey === opts.openerKey) {
      closeSettingsPopover(true);
      return;
    }
    var groups = buildLiveSettingsSnapshot();
    var group = groups.find(function (g) { return g.harness === opts.harness; }) || null;
    if (!group) return;
    var initialTargets = [];
    if (opts.rowId) {
      var r = group.rows.find(function (entry) { return entry.rowId === opts.rowId; }) || null;
      if (!r) return;
      if (opts.field === "roles" && r.kind !== "room_member") return;
      if (opts.field !== "roles" && (r.isExternal || catalogWriteBlockedReason(r.modelSnapshot))) return;
      initialTargets = [r];
    } else {
      initialTargets = group.rows.filter(function (entry) {
        if (opts.field === "roles") return entry.kind === "room_member";
        return !entry.isExternal && !catalogWriteBlockedReason(entry.modelSnapshot);
      });
      if (!initialTargets.length) return;
    }
    ui.settingsPopover = Object.assign({
      editDefault: false,
      boundTargets: initialTargets.map(settingsTargetBindingOf)
    }, opts);
    renderSettingsPopover();
    var firstBtn = settingsPopoverEl.querySelector ? settingsPopoverEl.querySelector("button:not([disabled]), input:not([disabled])") : null;
    if (firstBtn && typeof firstBtn.focus === "function") firstBtn.focus({ preventScroll: true });
  }

  function renderSettingsPopover() {
    if (!settingsPopoverEl) return;
    var pop = ui.settingsPopover;
    var st = ui.settingsState;
    if (!ui.settingsOpen || !st || !pop) {
      settingsPopoverEl.hidden = true;
      settingsPopoverEl.textContent = "";
      ui.settingsPopoverListEl = null;
      ui.settingsPopoverScroll = 0;
      ui.settingsPopoverScrollKey = "";
      return;
    }
    var resolved = resolveSettingsPopoverTargets(pop);
    if (!resolved) {
      closeSettingsPopover(false);
      return;
    }
    var group = resolved.group;
    var row = resolved.row;
    var targetRows = resolved.targetRows;
    var scrollKey = str(pop.openerKey) + "|" + str(pop.field) + "|" + str(pop.rowId || "group");
    var isFirstOpenForKey = ui.settingsPopoverScrollKey !== scrollKey;
    var savedListScroll = !isFirstOpenForKey && ui.settingsPopoverListEl ? (ui.settingsPopoverListEl.scrollTop || 0) : 0;
    ui.settingsPopoverScrollKey = scrollKey;
    ui.settingsPopoverListEl = null;
    var recheckLive = function () {
      if (ui.settingsPopover !== pop || ui.settingsState !== st || !ui.settingsOpen) return null;
      var fresh = resolveSettingsPopoverTargets(pop);
      if (!fresh) {
        closeSettingsPopover(false);
        renderSettingsGrid();
        return null;
      }
      return fresh;
    };
    settingsPopoverEl.textContent = "";
    settingsPopoverEl.hidden = false;
    setNodeAttrIfChanged(settingsPopoverEl, "aria-label", group.label + " " + pop.field);

    var popListEl = null;
    var activeChoiceNode = null;
    if (pop.field === "roles") {
      var capText = row ? (row.roomName + " · " + row.agentLabel) : ("All " + group.label + " · " + targetRows.length + " seats");
      settingsPopoverEl.appendChild(el("div", "role-pop-cap", capText));
      popListEl = el("div", "settings-pop-list");
      var paletteMap = new Map();
      targetRows.forEach(function (tr) {
        rolePaletteForRoom(tr.roomObj).forEach(function (entry) {
          if (!paletteMap.has(entry.id)) paletteMap.set(entry.id, entry);
        });
      });
      var palette = Array.from(paletteMap.values());
      var currentLists = targetRows.map(function (tr) {
        var d = st.drafts.get(tr.rowId);
        if (pop.editDefault && row) {
          return d && d.roomDefault !== null ? d.roomDefault : (tr.roomDefaultRoles || tr.inheritedRoles);
        }
        return d && d.roles !== null ? d.roles : tr.inheritedRoles;
      });
      palette.forEach(function (entry) {
        var count = currentLists.filter(function (l) { return l.indexOf(entry.id) >= 0; }).length;
        var stateAttr = count === 0 ? "false" : count === targetRows.length ? "true" : "mixed";
        var btn = el("button", "role-pick" + (count > 0 ? " is-on" : ""));
        btn.type = "button";
        btn.setAttribute("aria-pressed", stateAttr);
        btn.title = entry.description ? str(entry.description) : str(entry.label || entry.id);
        btn.appendChild(el("span", "grow", str(entry.label || entry.id)));
        if (count > 0) btn.appendChild(el("span", "role-tick", count === targetRows.length ? "✓" : "−"));
        keep(btn, "settings-pop:role:" + entry.id);
        btn.addEventListener("pointerdown", function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
        btn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          var live = recheckLive();
          if (!live) return;
          var liveLists = live.targetRows.map(function (tr) {
            var d = st.drafts.get(tr.rowId);
            if (pop.editDefault && live.row) {
              return d && d.roomDefault !== null ? d.roomDefault : (tr.roomDefaultRoles || tr.inheritedRoles);
            }
            return d && d.roles !== null ? d.roles : tr.inheritedRoles;
          });
          var liveCount = liveLists.filter(function (l) { return l.indexOf(entry.id) >= 0; }).length;
          var clear = liveCount === live.targetRows.length;
          live.targetRows.forEach(function (tr, idx) {
            var d = st.drafts.get(tr.rowId);
            if (!d) return;
            var next = liveLists[idx].slice();
            if (clear) next = next.filter(function (x) { return x !== entry.id; });
            else if (next.indexOf(entry.id) < 0) next.push(entry.id);
            if (pop.editDefault && live.row) {
              d.roomDefault = next;
              d.roomDefaultTouched = true;
            } else {
              d.roles = next;
              d.rolesTouched = true;
            }
          });
          st.folded.delete(live.group.harness);
          st.confirmExit = false;
          renderSettingsGrid();
          renderSettingsPopover();
          focusKey("settings-pop:role:" + entry.id);
        });
        popListEl.appendChild(btn);
      });
      settingsPopoverEl.appendChild(popListEl);
      settingsPopoverEl.appendChild(el("div", "role-divider"));
      if (row) {
        var defLabel = el("label", "role-default-toggle");
        var cb = el("input");
        cb.type = "checkbox";
        cb.checked = Boolean(pop.editDefault);
        keep(cb, "settings-pop:edit-default");
        cb.addEventListener("change", function () {
          if (!recheckLive()) return;
          pop.editDefault = Boolean(cb.checked);
          renderSettingsPopover();
        });
        defLabel.appendChild(cb);
        defLabel.appendChild(el("span", null, "Edit room default"));
        settingsPopoverEl.appendChild(defLabel);
      }
      var noneBtn = el("button", "role-pick", "No roles");
      noneBtn.type = "button";
      keep(noneBtn, "settings-pop:roles-none");
      noneBtn.addEventListener("click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var live = recheckLive();
        if (!live) return;
        live.targetRows.forEach(function (tr) {
          var d = st.drafts.get(tr.rowId);
          if (!d) return;
          if (pop.editDefault && live.row) { d.roomDefault = []; d.roomDefaultTouched = true; }
          else { d.roles = []; d.rolesTouched = true; }
        });
        st.folded.delete(live.group.harness);
        st.confirmExit = false;
        renderSettingsGrid();
        closeSettingsPopover(true);
      });
      settingsPopoverEl.appendChild(noneBtn);
      if (!pop.editDefault) {
        var inhBtn = el("button", "role-pick", "Use inherited roles");
        inhBtn.type = "button";
        keep(inhBtn, "settings-pop:roles-inherit");
        inhBtn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          var live = recheckLive();
          if (!live) return;
          live.targetRows.forEach(function (tr) {
            var d = st.drafts.get(tr.rowId);
            if (!d) return;
            d.roles = null;
            d.rolesTouched = true;
          });
          st.folded.delete(live.group.harness);
          st.confirmExit = false;
          renderSettingsGrid();
          closeSettingsPopover(true);
        });
        settingsPopoverEl.appendChild(inhBtn);
      }
      var doneBtn = el("button", "pill-btn", "Done");
      doneBtn.type = "button";
      keep(doneBtn, "settings-pop:done");
      doneBtn.addEventListener("click", function () { closeSettingsPopover(true); });
      settingsPopoverEl.appendChild(doneBtn);
    } else if (pop.field === "model") {
      var modelDraft = row ? st.drafts.get(row.rowId) : null;
      var summaryModelText = row ? settingsDisplayedModel(row, modelDraft) : settingsGroupSummaryValue(group, st.drafts, "model");
      var summaryEffortText = row ? settingsDisplayedEffort(row, modelDraft) : settingsGroupSummaryValue(group, st.drafts, "effort");
      var sumEl = el("div", "settings-pop-summary", "Model: " + summaryModelText + " · Effort: " + summaryEffortText);
      sumEl.title = sumEl.textContent;
      settingsPopoverEl.appendChild(sumEl);
      var choices = row && row.modelSnapshot
        ? list(row.modelSnapshot.choices).map(function (c) { return { id: str(c.id), label: str(c.label || c.id) }; })
        : settingsGroupChoices(group);
      var currentModelId = row
        ? (modelDraft?.model !== undefined
          ? (modelDraft.model === null ? null : str(modelDraft.model))
          : (row.observedModel || row.configuredModel || null))
        : settingsGroupActiveValueId(group, st.drafts, "model");
      if (!choices.length) {
        settingsPopoverEl.appendChild(el("p", "role-pop-cap", "No live model choices discovered."));
      } else {
        popListEl = el("div", "settings-pop-list");
        choices.forEach(function (c) {
          var on = currentModelId !== null && currentModelId === c.id;
          var btn = el("button", "role-pick" + (on ? " is-on" : ""));
          btn.type = "button";
          btn.setAttribute("aria-pressed", on ? "true" : "false");
          btn.title = c.label;
          btn.appendChild(el("span", "grow", c.label));
          if (on) {
            btn.appendChild(el("span", "role-tick", "✓"));
            if (!activeChoiceNode) activeChoiceNode = btn;
          }
          keep(btn, "settings-pop:model:" + c.id);
          btn.addEventListener("click", function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            var live = recheckLive();
            if (!live) return;
            live.targetRows.forEach(function (tr) {
              var d = st.drafts.get(tr.rowId);
              if (!d) return;
              if (d.replaced || d.modelDrifted) {
                d.baseWorkerId = tr.workerId || null;
                d.baseKeeperInbox = str(tr.keeperInbox);
                d.baseCatalogDigest = tr.catalogDigest;
                d.baseWorkerFence = tr.workerFence;
                d.replaced = false;
                d.modelDrifted = false;
                d.modelDriftReason = "";
              }
              d.model = c.id;
              d.preview = null;
              d.applyError = "";
            });
            st.confirmExit = false;
            st.confirmRestart = null;
            st.lastApplySummary = "";
            closeSettingsPopover(true);
            refreshSettingsPreviews(false);
          });
          popListEl.appendChild(btn);
        });
        settingsPopoverEl.appendChild(popListEl);
      }
    } else if (pop.field === "effort") {
      var rowDraft = row ? st.drafts.get(row.rowId) : null;
      var effSetting = row
        ? settingsRowEffortSetting(row, rowDraft)
        : settingsGroupEffortSetting(group, st.drafts);
      var effModelSummary = row ? settingsDisplayedModel(row, rowDraft) : settingsGroupSummaryValue(group, st.drafts, "model");
      var effCurSummary = row ? settingsDisplayedEffort(row, rowDraft) : settingsGroupSummaryValue(group, st.drafts, "effort");
      var effScopeLabel = row ? effModelSummary : "selected workers";
      var effSumEl = el("div", "settings-pop-summary", (row ? "Model: " : "Models: ") + effModelSummary + " · Effort: " + effCurSummary);
      effSumEl.title = effSumEl.textContent;
      settingsPopoverEl.appendChild(effSumEl);
      var rowEffortConflict = row ? settingsStagedEffortConflict(row, rowDraft) : "";
      if (rowEffortConflict) {
        settingsPopoverEl.appendChild(el("p", "role-pop-cap", rowEffortConflict));
      }
      var effVals = list(effSetting && effSetting.values);
      if (!effSetting || !effVals.length) {
        settingsPopoverEl.appendChild(el("p", "role-pop-cap", "Effort is not supported for " + effScopeLabel + "."));
      } else if (effSetting.requires_model_first) {
        settingsPopoverEl.appendChild(el("p", "role-pop-cap", "Select a model first to set effort — current model is unknown."));
      } else if (!effSetting.writable || effSetting.kind === "unknown") {
        settingsPopoverEl.appendChild(el("p", "role-pop-cap", str(effSetting.label || "Effort") + " is read-only for " + effScopeLabel + "."));
      } else if (effSetting.kind === "ordered") {
        var rowEffChoice = row ? settingsRowChoice(row, rowDraft) : null;
        var rowCompatObs = row ? compatibleEffortValue(row.modelSnapshot, rowEffChoice, row.observedEffort) : "";
        var rowCompatCfg = row ? compatibleEffortValue(row.modelSnapshot, rowEffChoice, row.configuredEffort) : "";
        var curEffId = row
          ? (rowDraft?.effort !== undefined
            ? (rowDraft.effort === null ? null : str(rowDraft.effort))
            : (rowDraft && rowDraft.model !== undefined
              ? (rowCompatObs || null)
              : (rowCompatObs || rowCompatCfg || null)))
          : settingsGroupActiveValueId(group, st.drafts, "effort");
        var curIdx = curEffId !== null ? effVals.findIndex(function (v) { return str(v.id) === curEffId; }) : -1;
        var safeIdx = curIdx >= 0 ? curIdx : 0;
        var head = el("div", "model-pop-setting-head");
        head.appendChild(el("label", "model-pop-setting-label", str(effSetting.label || "Effort") + " for " + effScopeLabel));
        var out = el("output", "model-pop-setting-out", curIdx >= 0 ? str(effVals[curIdx].label || effVals[curIdx].id) : (row ? "unknown" : "Mixed"));
        head.appendChild(out);
        settingsPopoverEl.appendChild(head);
        var slider = el("input", "model-pop-slider");
        slider.type = "range";
        slider.min = "0";
        slider.max = String(Math.max(0, effVals.length - 1));
        slider.step = "1";
        slider.value = String(safeIdx);
        slider.setAttribute("aria-label", str(effSetting.label || "Effort") + " for " + effScopeLabel);
        slider.setAttribute("aria-valuetext", curIdx >= 0 ? str(effVals[curIdx].label || effVals[curIdx].id) : "unknown");
        slider.setAttribute("data-effort-observed", curIdx >= 0 ? "true" : "false");
        slider.style.setProperty("--done", (curIdx >= 0 && effVals.length > 1 ? Math.round((safeIdx / (effVals.length - 1)) * 100) : 0) + "%");
        keep(slider, "settings-pop:effort-slider");
        var lvlWrap = el("div", "model-pop-levels");
        var lvlBtns = [];
        var sync = function (idx) {
          var v = effVals[idx];
          if (!v) return;
          out.textContent = str(v.label || v.id);
          slider.setAttribute("aria-valuetext", str(v.label || v.id));
          slider.setAttribute("data-effort-observed", "true");
          slider.style.setProperty("--done", (effVals.length > 1 ? Math.round((idx / (effVals.length - 1)) * 100) : 0) + "%");
          lvlBtns.forEach(function (b, bIdx) { b.classList.toggle("is-chosen", bIdx === idx); });
        };
        var stageEff = function (valObj) {
          if (!valObj) return;
          var live = recheckLive();
          if (!live) return;
          live.targetRows.forEach(function (tr) {
            var d = st.drafts.get(tr.rowId);
            if (!d) return;
            if (d.replaced || d.modelDrifted) {
              d.baseWorkerId = tr.workerId || null;
              d.baseKeeperInbox = str(tr.keeperInbox);
              d.baseCatalogDigest = tr.catalogDigest;
              d.baseWorkerFence = tr.workerFence;
              d.replaced = false;
              d.modelDrifted = false;
              d.modelDriftReason = "";
            }
            d.effort = str(valObj.id);
            d.preview = null;
            d.applyError = "";
          });
          st.confirmExit = false;
          st.confirmRestart = null;
          st.lastApplySummary = "";
          closeSettingsPopover(true);
          refreshSettingsPreviews(false);
        };
        slider.addEventListener("input", function () { sync(Number(slider.value) || 0); });
        slider.addEventListener("change", function () {
          var idx = Number(slider.value) || 0;
          sync(idx);
          stageEff(effVals[idx]);
        });
        effVals.forEach(function (v, idx) {
          var b = el("button", "model-pop-level-btn" + (idx === curIdx ? " is-chosen" : ""), str(v.label || v.id));
          b.type = "button";
          if (v.description) b.title = str(v.description);
          keep(b, "settings-pop:effort:" + str(v.id));
          b.addEventListener("click", function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            slider.value = String(idx);
            sync(idx);
            stageEff(v);
          });
          lvlBtns.push(b);
          lvlWrap.appendChild(b);
        });
        settingsPopoverEl.appendChild(slider);
        settingsPopoverEl.appendChild(lvlWrap);
      } else {
        var cEffHead = el("div", "model-pop-setting-head");
        cEffHead.appendChild(el("span", "model-pop-setting-label", str(effSetting.label || "Effort") + " for " + effScopeLabel));
        settingsPopoverEl.appendChild(cEffHead);
        popListEl = el("div", "settings-pop-list");
        effVals.forEach(function (v) {
          var btn = el("button", "role-pick");
          btn.type = "button";
          btn.title = str(v.label || v.id);
          btn.appendChild(el("span", "grow", str(v.label || v.id)));
          keep(btn, "settings-pop:effort:" + str(v.id));
          btn.addEventListener("click", function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            var live = recheckLive();
            if (!live) return;
            live.targetRows.forEach(function (tr) {
              var d = st.drafts.get(tr.rowId);
              if (!d) return;
              if (d.replaced || d.modelDrifted) {
                d.baseWorkerId = tr.workerId || null;
                d.baseKeeperInbox = str(tr.keeperInbox);
                d.baseCatalogDigest = tr.catalogDigest;
                d.baseWorkerFence = tr.workerFence;
                d.replaced = false;
                d.modelDrifted = false;
                d.modelDriftReason = "";
              }
              d.effort = str(v.id);
              d.preview = null;
              d.applyError = "";
            });
            st.confirmExit = false;
            st.confirmRestart = null;
            st.lastApplySummary = "";
            closeSettingsPopover(true);
            refreshSettingsPreviews(false);
          });
          popListEl.appendChild(btn);
        });
        settingsPopoverEl.appendChild(popListEl);
      }
      var hasStagedEffort = targetRows.some(function (tr) {
        var d = st.drafts.get(tr.rowId);
        return Boolean(d && d.effort !== undefined);
      });
      if (hasStagedEffort) {
        settingsPopoverEl.appendChild(el("div", "role-divider"));
        var clearEffBtn = el("button", "role-pick", "Clear staged effort");
        clearEffBtn.type = "button";
        keep(clearEffBtn, "settings-pop:effort:clear");
        clearEffBtn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          var live = recheckLive();
          if (!live) return;
          live.targetRows.forEach(function (tr) {
            var d = st.drafts.get(tr.rowId);
            if (!d) return;
            d.effort = undefined;
            d.preview = null;
            d.applyError = "";
          });
          st.confirmExit = false;
          st.confirmRestart = null;
          st.lastApplySummary = "";
          closeSettingsPopover(true);
          refreshSettingsPreviews(false);
        });
        settingsPopoverEl.appendChild(clearEffBtn);
      }
    }
    ui.settingsPopoverListEl = popListEl;
    positionAnchoredPopover(settingsPopoverEl, pop.openerKey, 360);
    if (popListEl) {
      if (isFirstOpenForKey && activeChoiceNode &&
          typeof activeChoiceNode.offsetTop === "number" &&
          typeof popListEl.clientHeight === "number" && popListEl.clientHeight > 0) {
        var actTop = activeChoiceNode.offsetTop;
        var actH = typeof activeChoiceNode.offsetHeight === "number" ? activeChoiceNode.offsetHeight : 30;
        if (actTop + actH > popListEl.clientHeight) {
          popListEl.scrollTop = Math.max(0, Math.round(actTop - Math.max(0, (popListEl.clientHeight - actH) / 2)));
        } else {
          popListEl.scrollTop = 0;
        }
      } else {
        popListEl.scrollTop = savedListScroll;
      }
    }
  }

  function boundedModelResultCheck(confirmation, workerId) {
    if (!confirmation || !actionAvailable("models.result")) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var settled = false;
      var abortCtrl = settingsNewAbortController();
      var finish = function (val) {
        if (settled) return;
        settled = true;
        settingsClearTimeout(timer);
        resolve(val);
      };
      var timer = settingsSetTimeout(function () {
        if (abortCtrl) {
          try { abortCtrl.abort(); } catch (_e) { /* ignore */ }
        }
        finish(null);
      }, SETTINGS_RESULT_TIMEOUT_MS);
      var opts = abortCtrl ? { signal: abortCtrl.signal } : undefined;
      Promise.resolve(Portal.act("models.result", { confirmation: confirmation }, opts)).then(function (resAns) {
        var tracked = extractWorkerModelReceipt(resAns, workerId);
        finish(validWorkerModelReceipt(tracked, confirmation, workerId) ? tracked : null);
      }, function () {
        finish(null);
      });
    });
  }

  function settingsWorkerStillMatchesContributing(freshGroups, freshDrafts, plan) {
    var liveById = new Map();
    var allLiveForWorker = [];
    freshGroups.forEach(function (g) {
      g.rows.forEach(function (r) {
        liveById.set(r.rowId, r);
        if (!r.isExternal && r.workerId === plan.workerId) allLiveForWorker.push(r);
      });
    });
    if (allLiveForWorker.length !== plan.contributing.length) return false;
    for (var i = 0; i < plan.contributing.length; i += 1) {
      var snap = plan.contributing[i];
      var liveRow = liveById.get(snap.rowId);
      var d = freshDrafts.get(snap.rowId);
      if (!liveRow || !d) return false;
      if (liveRow.isExternal || catalogWriteBlockedReason(liveRow.modelSnapshot)) return false;
      if (liveRow.workerId !== snap.workerId ||
          (liveRow.roomId || null) !== snap.roomId ||
          str(liveRow.keeperInbox) !== snap.keeperInbox ||
          str(liveRow.workerFence) !== snap.workerFence ||
          str(liveRow.catalogDigest) !== snap.catalogDigest) {
        return false;
      }
      if (d.model !== snap.model || d.effort !== snap.effort || d.modelDrifted || d.replaced) return false;
    }
    return true;
  }

  function clearWorkerModelDrafts(st, workerId, rowIds) {
    rowIds.forEach(function (rowId) {
      var d = st.drafts.get(rowId);
      if (!d) return;
      d.model = undefined;
      d.effort = undefined;
      d.preview = null;
      d.applyError = "";
      d.modelDrifted = false;
      d.modelDriftReason = "";
    });
    var entry = st.workerPreviews.get(workerId);
    if (entry) {
      cancelWorkerPreviewEntry(entry);
      st.workerPreviews.delete(workerId);
    }
  }

  function reconcileUncertainSettingsWorkers(workerIds) {
    var st = ui.settingsState;
    if (!ui.settingsOpen || !st || st.applying) return;
    var targets = workerIds.filter(function (wid) {
      var e = st.workerPreviews.get(wid);
      return Boolean(e && e.uncertainWrite);
    });
    if (!targets.length) return;
    st.applying = true;
    st.applyProgress = { done: 0, total: targets.length };
    st.applyError = "";
    renderSettingsGrid();

    var cursor = 0;
    var active = 0;
    var resolvedCount = 0;
    var stillUncertain = 0;
    var toRePreview = [];

    var runNext = function () {
      if (ui.settingsState !== st) return;
      if (cursor >= targets.length && active === 0) {
        st.applying = false;
        st.applyProgress = { done: 0, total: 0 };
        if (toRePreview.length) refreshSettingsPreviews(true, toRePreview);
        if (stillUncertain > 0) {
          st.applyError = stillUncertain + " write" + (stillUncertain === 1 ? "" : "s") +
            " still uncertain — check worker status before retrying.";
        } else if (resolvedCount > 0) {
          st.lastApplySummary = plural(resolvedCount, "uncertain write reconciled", "uncertain writes reconciled") + ".";
        }
        renderSettingsGrid();
        return;
      }
      while (active < SETTINGS_APPLY_CONCURRENCY && cursor < targets.length) {
        var wid = targets[cursor++];
        active += 1;
        (function (workerId) {
          var entry = st.workerPreviews.get(workerId);
          var uw = entry && entry.uncertainWrite;
          if (!uw) {
            active -= 1;
            st.applyProgress.done += 1;
            runNext();
            return;
          }
          var finishOne = function () {
            active -= 1;
            st.applyProgress.done += 1;
            if (ui.settingsState === st) renderSettingsGrid();
            runNext();
          };
          // First try read-only models.result reconciliation when we have a confirmation ID.
          var checkPromise = uw.confirmation
            ? boundedModelResultCheck(uw.confirmation, workerId)
            : Promise.resolve(null);
          checkPromise.then(function (rec) {
            if (ui.settingsState !== st) return;
            if (rec) {
              if (rec.status === "applied" || rec.status === "queued" || rec.status === "applying") {
                clearWorkerModelDrafts(st, workerId, uw.rowIds);
                resolvedCount += 1;
                finishOne();
                return;
              }
              if (rec.status === "failed" || rec.status === "superseded") {
                entry.uncertainWrite = null;
                entry.status = "error";
                entry.error = rec.error || "Previous write did not apply — preview refreshed.";
                uw.rowIds.forEach(function (rid) {
                  var d = st.drafts.get(rid);
                  if (d) d.applyError = entry.error;
                });
                toRePreview.push(workerId);
                finishOne();
                return;
              }
            }
            // If read-only result did not confirm and we hold the exact prior requestId, replay idempotently with that SAME requestId (never a fresh ID).
            if (uw.requestId && uw.actionName && uw.actionArgs) {
              var retryOpts = { requestId: uw.requestId };
              if (uw.confirmed) retryOpts.confirmed = true;
              Promise.resolve(Portal.act(uw.actionName, uw.actionArgs, retryOpts)).then(function (ans) {
                if (ui.settingsState !== st) return;
                if (ans && ans.ok) {
                  if (uw.actionName === "worker.set_model") {
                    clearWorkerModelDrafts(st, workerId, uw.rowIds);
                    resolvedCount += 1;
                    finishOne();
                    return;
                  }
                  var rec2 = extractWorkerModelReceipt(ans, workerId);
                  if (validWorkerModelReceipt(rec2, uw.confirmation, workerId)) {
                    if (rec2.status === "applied" || rec2.status === "queued" || rec2.status === "applying") {
                      clearWorkerModelDrafts(st, workerId, uw.rowIds);
                      resolvedCount += 1;
                    } else {
                      entry.uncertainWrite = null;
                      entry.status = "error";
                      entry.error = rec2.error || "Model change failed.";
                      toRePreview.push(workerId);
                    }
                    finishOne();
                    return;
                  }
                } else if (ans && !ans.retry && ans.code !== "unreachable" && ans.code !== "retry_expired") {
                  entry.uncertainWrite = null;
                  entry.status = "error";
                  entry.error = str(ans.message) || "Apply failed";
                  uw.rowIds.forEach(function (rid) {
                    var d = st.drafts.get(rid);
                    if (d) d.applyError = entry.error;
                  });
                  toRePreview.push(workerId);
                  finishOne();
                  return;
                }
                stillUncertain += 1;
                if (ans && ans.code === "retry_expired") {
                  uw.requestId = null;
                  uw.message = str(ans.message) || "Retry expired — check worker status before staging again.";
                }
                finishOne();
              }, function () {
                stillUncertain += 1;
                finishOne();
              });
              return;
            }
            stillUncertain += 1;
            finishOne();
          });
        })(wid);
      }
    };
    runNext();
  }

  function applyDurableBatchReceipt(st, receipt, modelPlans, roleBatch) {
    if (!receipt || !receipt.operation_id) return;
    var activeSub = ui.settingsActiveSubmission;
    if (activeSub && activeSub.operationId === receipt.operation_id) {
      settingsClearTimeout(activeSub.timerId);
      var activeCtrl = activeSub.abortCtrl;
      ui.settingsActiveSubmission = null;
      if (st && st.activeBatchSubmission === activeSub) st.activeBatchSubmission = null;
      // Abort the still-pending HTTP waiter when SSE proves admission first so Portal.act releases session.inFlight.
      if (activeCtrl && typeof activeCtrl.abort === "function") {
        try { activeCtrl.abort(); } catch (_e) { /* ignore */ }
      }
    } else if (st && st.activeBatchSubmission && st.activeBatchSubmission.operationId === receipt.operation_id) {
      settingsClearTimeout(st.activeBatchSubmission.timerId);
      var stCtrl = st.activeBatchSubmission.abortCtrl;
      st.activeBatchSubmission = null;
      if (stCtrl && typeof stCtrl.abort === "function") {
        try { stCtrl.abort(); } catch (_e) { /* ignore */ }
      }
    }
    if (typeof Portal.dismissRetry === "function") Portal.dismissRetry(receipt.operation_id);
    ui.settingsBatches.set(receipt.operation_id, receipt);
    ui.settingsBatchDismissed.delete(receipt.operation_id);
    if (ui.settingsBatchUncertain && ui.settingsBatchUncertain.operationId === receipt.operation_id) {
      ui.settingsBatchUncertain = null;
    }
    persistSettingsBatchUncertain();

    var planByWorker = new Map();
    list(modelPlans).forEach(function (p) { planByWorker.set(p.workerId, p); });
    var roleByRoom = new Map();
    list(roleBatch).forEach(function (b) { roleByRoom.set(b.room_id, b); });

    var admittedModels = 0;
    var admittedRoles = 0;
    var isolatedIssues = 0;

    list(receipt.items).forEach(function (it) {
      if (!it) return;
      if (it.kind === "model" && it.worker_id) {
        var p = planByWorker.get(it.worker_id);
        if (!p) return;
        var frozenRows = Array.isArray(p.frozenRowIntents)
          ? p.frozenRowIntents
          : list(p.dirtyRows).map(function (r) {
            return {
              rowId: r.rowId,
              model: p.edit ? p.edit.model : undefined,
              effort: p.edit ? p.edit.effort : undefined,
              baseWorkerId: p.workerId,
              baseKeeperInbox: str(r.keeperInbox)
            };
          });
        var matchingRowIds = [];
        var allRowsStillMatch = true;
        if (st && st.drafts) {
          frozenRows.forEach(function (fr) {
            var d = st.drafts.get(fr.rowId);
            if (!d) { allRowsStillMatch = false; return; }
            var sameIntent = d.model === fr.model &&
              d.effort === fr.effort &&
              d.baseWorkerId === fr.baseWorkerId &&
              d.baseKeeperInbox === fr.baseKeeperInbox;
            if (sameIntent) matchingRowIds.push(fr.rowId);
            else allRowsStillMatch = false;
          });
        }
        if (SETTINGS_ADMITTED_BATCH_STATUSES[str(it.status)]) {
          admittedModels += 1;
          if (st && st.drafts) {
            // Clear ONLY rows whose current draft still matches the frozen submitted intent; preserve newer drafts!
            matchingRowIds.forEach(function (rid) {
              var d = st.drafts.get(rid);
              if (!d) return;
              d.model = undefined;
              d.effort = undefined;
              d.preview = null;
              d.applyError = "";
              d.modelDrifted = false;
              d.modelDriftReason = "";
            });
            var prevEntry = st.workerPreviews.get(it.worker_id);
            if (allRowsStillMatch && prevEntry && prevEntry.key === p.key) {
              cancelWorkerPreviewEntry(prevEntry);
              st.workerPreviews.delete(it.worker_id);
            }
          }
        } else {
          isolatedIssues += 1;
          var errMsg = str(it.error) || ("Target " + str(it.status || "failed") + " — review and retry.");
          if (st && st.drafts) {
            matchingRowIds.forEach(function (rid) {
              var d = st.drafts.get(rid);
              if (!d) return;
              d.preview = null;
              d.applyError = errMsg;
              if (it.status === "drifted") {
                d.modelDrifted = true;
                d.modelDriftReason = errMsg;
              }
            });
            var entry = st.workerPreviews.get(it.worker_id);
            if (allRowsStillMatch && entry && entry.key === p.key) {
              entry.status = it.status === "conflict" ? "conflict"
                : it.status === "drifted" ? "drifted"
                : it.status === "blocked" ? "blocked"
                : "error";
              entry.preview = null;
              entry.error = errMsg;
            }
          }
        }
      } else if (it.kind === "role" && it.room_id) {
        var rb = roleByRoom.get(it.room_id);
        if (!rb) return;
        var frozenRoles = Array.isArray(rb.frozenRoleItems)
          ? rb.frozenRoleItems
          : list(rb.rows).map(function (item) {
            return {
              rowId: item.row.rowId,
              kind: item.kind,
              roles: item.draft.roles === null ? null : item.draft.roles.slice(),
              roomDefault: item.draft.roomDefault === null ? null : item.draft.roomDefault.slice()
            };
          });
        if (it.status === "applied" || it.status === "already_applied") {
          admittedRoles += frozenRoles.length;
          if (st && st.drafts) {
            frozenRoles.forEach(function (fr) {
              var d = st.drafts.get(fr.rowId);
              if (!d) return;
              if (fr.kind === "agent") {
                d.baseAssignedRoles = fr.roles === null ? null : fr.roles.slice();
                if (sameRoleSelection(d.roles, fr.roles)) {
                  d.rolesTouched = false;
                  d.roleDrifted = false;
                  d.roleDriftReason = "";
                  d.applyError = "";
                }
              } else {
                d.baseRoomDefaultRoles = fr.roomDefault === null ? null : fr.roomDefault.slice();
                if (sameRoleSelection(d.roomDefault, fr.roomDefault)) {
                  d.roomDefaultTouched = false;
                  d.roleDrifted = false;
                  d.roleDriftReason = "";
                  d.applyError = "";
                }
              }
            });
          }
        } else {
          isolatedIssues += 1;
          var rMsg = str(it.error) || "Role update failed.";
          if (st && st.drafts) {
            frozenRoles.forEach(function (fr) {
              var d = st.drafts.get(fr.rowId);
              if (!d) return;
              var stillSame = fr.kind === "agent"
                ? sameRoleSelection(d.roles, fr.roles)
                : sameRoleSelection(d.roomDefault, fr.roomDefault);
              if (!stillSame) return;
              d.applyError = rMsg;
              if (it.status === "drifted") {
                d.roleDrifted = true;
                d.roleDriftReason = rMsg;
              }
            });
          }
        }
      }
    });

    var totalAdmitted = admittedModels + admittedRoles;
    if (st && ui.settingsState === st) {
      st.applying = false;
      st.inFlightBatchWorkers = null;
      st.applyProgress = { done: 0, total: 0 };
      st.confirmRestart = null;
      if (isolatedIssues > 0) {
        st.applyError = isolatedIssues + " target" + (isolatedIssues === 1 ? "" : "s") +
          " needed attention" + (totalAdmitted > 0 ? " (" + totalAdmitted + " queued)" : "") + ".";
      } else {
        st.applyError = "";
        st.lastApplySummary = totalAdmitted > 0
          ? plural(totalAdmitted, "change queued", "changes queued") + " in background."
          : "Batch recorded.";
      }
      renderSettingsGrid();
    } else if (ui.settingsOpen) {
      renderSettingsGrid();
    }
    if (totalAdmitted > 0) {
      showPortalToast(plural(totalAdmitted, "change queued", "changes queued"));
    }
  }

  function boundedBatchStatusCheck(operationId) {
    if (!operationId || !actionAvailable("models.batch_status")) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var settled = false;
      var abortCtrl = settingsNewAbortController();
      var finish = function (ans) {
        if (settled) return;
        settled = true;
        settingsClearTimeout(timer);
        resolve(ans);
      };
      var timer = settingsSetTimeout(function () {
        if (abortCtrl) {
          try { abortCtrl.abort(); } catch (_e) { /* ignore */ }
        }
        finish({ ok: false, code: "aborted", message: "Batch status check timed out.", retry: true });
      }, SETTINGS_RESULT_TIMEOUT_MS);
      var opts = abortCtrl ? { signal: abortCtrl.signal } : undefined;
      Promise.resolve(Portal.act("models.batch_status", { operation_id: operationId }, opts)).then(finish, function (err) {
        finish({ ok: false, code: "unreachable", message: str(err && err.message) || "Status check failed.", retry: true });
      });
    });
  }

  function refreshSettingsBatchStatus(operationId) {
    if (!operationId || !actionAvailable("models.batch_status")) return;
    boundedBatchStatusCheck(operationId).then(function (ans) {
      if (ans && ans.ok && ans.result && ans.result.operation_id === operationId) {
        ui.settingsBatches.set(operationId, ans.result);
        if (ui.settingsOpen) renderSettingsGrid();
      }
    });
  }

  function reconcileUncertainBatchFromStream(st) {
    var streamBatches = list(data && data.settings_batches);
    if (!streamBatches.length) return false;
    var ub = ui.settingsBatchUncertain;
    if (ub) {
      var matched = streamBatches.find(function (b) { return b && b.operation_id === ub.operationId; });
      if (matched) {
        applyDurableBatchReceipt(st, matched, ub.modelPlans, ub.roleBatch);
        return true;
      }
    }
    var sub = ui.settingsActiveSubmission || (st && st.activeBatchSubmission);
    if (sub) {
      var activeMatch = streamBatches.find(function (b) { return b && b.operation_id === sub.operationId; });
      if (activeMatch) {
        applyDurableBatchReceipt(st, activeMatch, sub.modelPlans, sub.roleBatch);
        return true;
      }
    }
    return false;
  }

  function sendDurableBatchApply(st, operationId, payload, modelPlans, roleBatch) {
    var abortCtrl = settingsNewAbortController();
    var settled = false;
    var sub = {
      operationId: operationId,
      payload: payload,
      modelPlans: modelPlans,
      roleBatch: roleBatch,
      total: modelPlans.length + roleBatch.length,
      abortCtrl: abortCtrl,
      timerId: null
    };
    ui.settingsActiveSubmission = sub;
    if (typeof Portal.saveState === "function") {
      Portal.saveState(ORRERY_SETTINGS_UNCERTAIN_KEY, {
        operationId: operationId,
        payload: payload,
        error: "Batch submission was in progress during reload — reconcile without duplicating."
      });
    }
    if (st && ui.settingsState === st) {
      st.applying = true;
      st.inFlightBatchWorkers = new Set(modelPlans.map(function (p) { return p.workerId; }));
      st.inFlightRoleRooms = new Set(roleBatch.map(function (r) { return r.room_id; }));
      st.activeBatchSubmission = sub;
      st.applyError = "";
      persistSettingsDrafts(st);
      renderSettingsGrid();
    } else {
      clearPersistedSettingsDrafts();
    }

    var markBatchUncertain = function (msg) {
      if (ui.settingsActiveSubmission === sub) ui.settingsActiveSubmission = null;
      if (ui.settingsBatches.has(operationId)) return;
      ui.settingsBatchUncertain = {
        operationId: operationId,
        payload: payload,
        modelPlans: modelPlans,
        roleBatch: roleBatch,
        error: msg
      };
      persistSettingsBatchUncertain();
      if (st && ui.settingsState === st) {
        if (st.activeBatchSubmission === sub) st.activeBatchSubmission = null;
        st.applying = false;
        st.inFlightBatchWorkers = null;
        st.applyProgress = { done: 0, total: 0 };
        st.applyError = msg;
        renderSettingsGrid();
      } else if (ui.settingsOpen) {
        renderSettingsGrid();
      }
    };

    sub.timerId = settingsSetTimeout(function () {
      if (settled) return;
      settled = true;
      sub.timerId = null;
      if (abortCtrl) {
        try { abortCtrl.abort(); } catch (_e) { /* ignore */ }
      }
      if (reconcileUncertainBatchFromStream(st)) return;
      markBatchUncertain("Batch submission timed out — reconcile without duplicating.");
    }, SETTINGS_BATCH_APPLY_TIMEOUT_MS);

    var actOpts = { requestId: operationId, durable: true };
    if (abortCtrl) actOpts.signal = abortCtrl.signal;

    Promise.resolve(Portal.act("models.batch_apply", payload, actOpts)).then(function (ans) {
      var wasTimedOut = settled;
      settled = true;
      if (sub.timerId !== null) {
        settingsClearTimeout(sub.timerId);
        sub.timerId = null;
      }
      if (ui.settingsActiveSubmission === sub) ui.settingsActiveSubmission = null;
      if (st && st.activeBatchSubmission === sub) st.activeBatchSubmission = null;

      // Late reply after SSE or batch_status already reconciled this operationId: merge only if fresher.
      if (ui.settingsBatches.has(operationId)) {
        if (ans && ans.ok && ans.result && ans.result.operation_id === operationId) {
          var prev = ui.settingsBatches.get(operationId);
          if (!prev || str(ans.result.updated_at) >= str(prev.updated_at)) {
            ui.settingsBatches.set(operationId, ans.result);
            if (ui.settingsOpen) renderSettingsGrid();
          }
        }
        return;
      }
      if (ans && ans.ok && ans.result && ans.result.operation_id === operationId) {
        applyDurableBatchReceipt(st, ans.result, modelPlans, roleBatch);
        return;
      }
      // Late abort caused by our own deadline timer must keep the uncertain record intact.
      if (wasTimedOut && ans && ans.code === "aborted") {
        return;
      }
      if (ans && !ans.retry && ans.code !== "unreachable" && ans.code !== "uncertain" &&
          ans.code !== "aborted" && ans.code !== "retry_expired") {
        if (typeof Portal.dismissRetry === "function") Portal.dismissRetry(operationId);
        if (ui.settingsBatchUncertain && ui.settingsBatchUncertain.operationId === operationId) {
          ui.settingsBatchUncertain = null;
        }
        persistSettingsBatchUncertain();
        if (st && ui.settingsState === st) {
          st.applying = false;
          st.inFlightBatchWorkers = null;
          st.inFlightRoleRooms = null;
          st.applyProgress = { done: 0, total: 0 };
          st.applyError = str(ans.message) || "Batch apply rejected.";
          renderSettingsGrid();
        }
        return;
      }
      markBatchUncertain(str(ans && ans.message) || "Batch submission uncertain — reconcile without duplicating.");
    }, function (err) {
      var wasTimedOut = settled;
      settled = true;
      if (sub.timerId !== null) {
        settingsClearTimeout(sub.timerId);
        sub.timerId = null;
      }
      if (ui.settingsActiveSubmission === sub) ui.settingsActiveSubmission = null;
      if (st && st.activeBatchSubmission === sub) st.activeBatchSubmission = null;
      if (ui.settingsBatches.has(operationId)) return;
      if (wasTimedOut && ui.settingsBatchUncertain && ui.settingsBatchUncertain.operationId === operationId) return;
      markBatchUncertain(str(err && err.message) || "Batch submission uncertain — reconcile without duplicating.");
    });
  }

  function reconcileUncertainSettingsBatch() {
    var st = ui.settingsState;
    var ub = ui.settingsBatchUncertain;
    if (!ub || (st && st.applying)) return;
    // 1. Check live server snapshot first — zero writes if SSE already proved admission!
    if (reconcileUncertainBatchFromStream(st)) return;
    if (st) {
      st.applying = true;
      st.applyError = "";
      renderSettingsGrid();
    }
    var finishErr = function (msg) {
      if (ui.settingsBatchUncertain === ub) ub.error = msg;
      if (st && ui.settingsState === st) {
        st.applying = false;
        st.inFlightBatchWorkers = null;
        st.inFlightRoleRooms = null;
        st.applyError = msg;
        renderSettingsGrid();
      }
    };
    // 2. Bounded durable batch_status check before any replay.
    boundedBatchStatusCheck(ub.operationId).then(function (statusAns) {
      if (reconcileUncertainBatchFromStream(st)) return;
      if (statusAns && statusAns.ok && statusAns.result && statusAns.result.operation_id === ub.operationId) {
        applyDurableBatchReceipt(st, statusAns.result, ub.modelPlans, ub.roleBatch);
        return;
      }
      // 3. Replay with the EXACT SAME operationId + payload ONLY when server confirmed unknown (or transport retry).
      var confirmedNotFound = Boolean(statusAns && !statusAns.ok &&
        (statusAns.code === "operation_not_found" || statusAns.code === "not_found"));
      if (statusAns && !confirmedNotFound && statusAns.code !== "invalid_input" &&
          statusAns.code !== "unreachable" && !statusAns.retry) {
        finishErr(str(statusAns.message) || "Batch status still uncertain — check again.");
        return;
      }
      if (statusAns && (statusAns.code === "aborted" || statusAns.code === "unreachable" || statusAns.retry) &&
          !confirmedNotFound) {
        finishErr(str(statusAns.message) || "Could not verify batch status — reconcile again before retrying.");
        return;
      }
      if (confirmedNotFound && ub.reloaded) {
        // After a tab reload the browser no longer holds the original reservation; server proved the batch was never received.
        ub.notReceived = true;
        ub.error = "This batch was never received by the server — discard and return your edits to apply cleanly.";
        persistSettingsBatchUncertain();
        if (st && ui.settingsState === st) {
          st.applying = false;
          st.inFlightBatchWorkers = null;
          st.inFlightRoleRooms = null;
          st.applyError = ub.error;
          renderSettingsGrid();
        }
        return;
      }
      sendDurableBatchApply(st, ub.operationId, ub.payload, ub.modelPlans, ub.roleBatch);
    }, function (err) {
      finishErr(str(err && err.message) || "Batch status still uncertain — reconcile again.");
    });
  }

  function discardUnreceivedSettingsBatch() {
    var st = ui.settingsState;
    var ub = ui.settingsBatchUncertain;
    if (!ub || !ub.notReceived || (st && st.applying)) return;
    var payload = ub.payload;
    ui.settingsBatchUncertain = null;
    persistSettingsBatchUncertain();
    if (st && ui.settingsState === st && payload && typeof payload === "object") {
      var groups = buildLiveSettingsSnapshot();
      var itemByWorker = new Map();
      list(payload.items).forEach(function (it) {
        if (it && it.worker_id && it.edit) itemByWorker.set(str(it.worker_id), it.edit);
      });
      var roleByAgent = new Map();
      var roleByDefault = new Map();
      list(payload.role_batches).forEach(function (rb) {
        if (!rb || !rb.room_id) return;
        var rid = str(rb.room_id);
        list(rb.changes).forEach(function (ch) {
          var subj = str(ch && ch.subject);
          if (subj.indexOf("agent:") === 0) roleByAgent.set(rid + "|" + subj.slice(6), ch.roles === null ? null : list(ch.roles).slice());
          else if (subj.indexOf("harness:") === 0) roleByDefault.set(rid + "|" + subj.slice(8), ch.roles === null ? null : list(ch.roles).slice());
        });
      });
      var restored = false;
      groups.forEach(function (g) {
        g.rows.forEach(function (r) {
          var d = st.drafts.get(r.rowId);
          if (!d) return;
          if (r.workerId && itemByWorker.has(str(r.workerId))) {
            var ed = itemByWorker.get(str(r.workerId));
            if (d.model === undefined && Object.prototype.hasOwnProperty.call(ed, "model")) { d.model = ed.model; restored = true; }
            if (d.effort === undefined && Object.prototype.hasOwnProperty.call(ed, "effort")) { d.effort = ed.effort; restored = true; }
          }
          var rid = str(r.roomId);
          if (rid && r.agentId && !d.rolesTouched && roleByAgent.has(rid + "|" + str(r.agentId))) {
            d.roles = roleByAgent.get(rid + "|" + str(r.agentId));
            d.rolesTouched = true;
            restored = true;
          }
          if (rid && r.harness && !d.roomDefaultTouched && roleByDefault.has(rid + "|" + str(r.harness))) {
            d.roomDefault = roleByDefault.get(rid + "|" + str(r.harness));
            d.roomDefaultTouched = true;
            restored = true;
          }
        });
      });
      st.applyError = "";
      persistSettingsDrafts(st);
      renderSettingsGrid();
      if (restored) refreshSettingsPreviews(false);
    } else if (ui.settingsOpen) {
      renderSettingsGrid();
    }
  }

  function applySettingsGrid(forceRestartsOnly) {
    var st = ui.settingsState;
    if (!ui.settingsOpen || !st || st.applying) return;
    // Fence overlapping fresh Apply whenever a batch submission is in flight or awaits reconciliation.
    if (ui.settingsActiveSubmission) {
      if (!reconcileUncertainBatchFromStream(st)) {
        st.applyError = "A settings batch submission is already in flight.";
        renderSettingsGrid();
      }
      return;
    }
    if (ui.settingsBatchUncertain) {
      if (!reconcileUncertainBatchFromStream(st)) {
        st.applyError = "Reconcile the uncertain batch before applying again.";
        renderSettingsGrid();
      }
      return;
    }
    var groups = buildLiveSettingsSnapshot();
    syncSettingsDrift(groups, st);
    var analysis = analyzeSettingsTargets(groups, st);
    var restartsOnly = Boolean(forceRestartsOnly || (analysis.applyMode === "restart" && analysis.readyRestartPlans.length > 0));
    if (!restartsOnly && analysis.readyTargetCount === 0) {
      renderSettingsGrid();
      return;
    }
    if (restartsOnly && analysis.readyRestartPlans.length === 0) {
      renderSettingsGrid();
      return;
    }

    // Durable one-click batch admission path for live model + role changes (never includes restarts).
    if (!restartsOnly && analysis.useLiveBatchOnly && actionAvailable("models.batch_apply")) {
      st.confirmRestart = null;
      var frozenLivePlans = analysis.readyLiveWorkerPlans.map(function (plan) {
        return Object.assign({}, plan, {
          frozenRowIntents: plan.dirtyRows.map(function (r) {
            var d = st.drafts.get(r.rowId);
            return {
              rowId: r.rowId,
              model: d ? d.model : undefined,
              effort: d ? d.effort : undefined,
              baseWorkerId: d ? d.baseWorkerId : null,
              baseKeeperInbox: d ? d.baseKeeperInbox : ""
            };
          })
        });
      });
      var frozenBatchRoles = analysis.readyRoleRooms.size > 0
        ? Array.from(analysis.readyRoleRooms.values()).map(function (b) {
          return Object.assign({}, b, {
            frozenRoleItems: b.rows.map(function (item) {
              return {
                rowId: item.row.rowId,
                kind: item.kind,
                roles: item.draft.roles === null ? null : item.draft.roles.slice(),
                roomDefault: item.draft.roomDefault === null ? null : item.draft.roomDefault.slice()
              };
            })
          });
        })
        : [];
      var liveGroupsNow = buildLiveSettingsSnapshot();
      var validLivePlans = [];
      var preDriftCount = 0;
      frozenLivePlans.forEach(function (plan) {
        if (!settingsWorkerStillMatchesContributing(liveGroupsNow, st.drafts, plan)) {
          preDriftCount += 1;
          var msg = "Target or shared membership changed — refresh preview.";
          plan.dirtyRows.forEach(function (r) {
            var d = st.drafts.get(r.rowId);
            if (d) { d.preview = null; d.modelDrifted = true; d.modelDriftReason = msg; d.applyError = msg; }
          });
          var entry = st.workerPreviews.get(plan.workerId);
          if (entry) { entry.status = "drifted"; entry.preview = null; entry.error = msg; }
          return;
        }
        validLivePlans.push(plan);
      });
      if (!validLivePlans.length && !frozenBatchRoles.length) {
        if (preDriftCount > 0) {
          st.driftDetected = true;
          st.driftReason = "Target or shared membership changed — refresh preview.";
        }
        renderSettingsGrid();
        return;
      }

      var payload = {
        items: validLivePlans.map(function (p) {
          return {
            worker_id: p.workerId,
            confirmation: p.preview.confirmation,
            edit: Object.assign({}, p.edit, { expected: p.batchExpected || p.expected })
          };
        }),
        role_batches: frozenBatchRoles.map(function (b) {
          return { room_id: b.room_id, expected_version: b.expected_version, changes: b.changes };
        }),
        confirmed_restart_workers: []
      };

      var operationId = typeof Portal.reserveAction === "function"
        ? Portal.reserveAction("models.batch_apply", payload, { durable: true })
        : ("sb-" + Date.now() + "-" + (++ui.settingsOpSeq));
      if (!operationId) {
        st.applyError = "Portal is not ready to submit settings — check connection and try again.";
        renderSettingsGrid();
        return;
      }

      st.applyProgress = { done: 0, total: validLivePlans.length + analysis.readyRoleChangesCount };
      st.lastApplySummary = "";
      sendDurableBatchApply(st, operationId, payload, validLivePlans, frozenBatchRoles);
      return;
    }

    // Bind restart confirmation strictly to the exact displayed restart subset (or legacy mixed set).
    if (restartsOnly || analysis.readyRestartPlans.length > 0) {
      var sig = settingsConfirmSignature(analysis);
      if (st.confirmRestart !== sig) {
        st.confirmRestart = sig;
        renderSettingsGrid();
        focusKey(restartsOnly && analysis.useLiveBatchOnly ? "settings:apply-restarts" : "settings:apply");
        return;
      }
    }
    st.confirmRestart = null;

    // Freeze the exact ready subset at click time: no later automatic additions while Apply runs.
    var frozenRoleBatch = !restartsOnly && analysis.readyRoleRooms.size > 0 && actionAvailable("room.set_roles")
      ? Array.from(analysis.readyRoleRooms.values())
      : [];
    var frozenWorkerPlans = restartsOnly
      ? analysis.readyRestartPlans.slice()
      : analysis.readyWorkerPlans.slice();
    var totalOps = frozenWorkerPlans.length + (frozenRoleBatch.length > 0 ? 1 : 0);
    if (totalOps === 0) {
      renderSettingsGrid();
      return;
    }

    st.applying = true;
    st.applyProgress = { done: 0, total: frozenWorkerPlans.length + (restartsOnly ? 0 : analysis.readyRoleChangesCount) };
    st.applyError = "";
    st.lastApplySummary = "";
    renderSettingsGrid();

    var failures = 0;
    var uncertainFailures = 0;
    var appliedCount = 0;
    var queuedCount = 0;

    var runRoleStep = function () {
      if (!frozenRoleBatch.length) return Promise.resolve();
      return Promise.resolve(Portal.act("room.set_roles", {
        rooms: frozenRoleBatch.map(function (b) {
          return { room_id: b.room_id, expected_version: b.expected_version, changes: b.changes };
        })
      })).then(function (ans) {
        if (ui.settingsState !== st) return;
        if (ans && ans.ok) {
          frozenRoleBatch.forEach(function (b) {
            b.rows.forEach(function (item) {
              if (item.kind === "agent") {
                item.draft.baseAssignedRoles = item.draft.roles === null ? null : item.draft.roles.slice();
                item.draft.rolesTouched = false;
              } else {
                item.draft.baseRoomDefaultRoles = item.draft.roomDefault === null ? null : item.draft.roomDefault.slice();
                item.draft.roomDefaultTouched = false;
              }
              item.draft.roleDrifted = false;
              item.draft.roleDriftReason = "";
              item.draft.applyError = "";
              appliedCount += 1;
              st.applyProgress.done += 1;
            });
          });
        } else {
          failures += frozenRoleBatch.length;
          var msg = str(ans && ans.message) || "Role update failed";
          frozenRoleBatch.forEach(function (b) {
            b.rows.forEach(function (item) {
              item.draft.applyError = msg;
              st.applyProgress.done += 1;
            });
          });
        }
        renderSettingsGrid();
      }, function (err) {
        if (ui.settingsState !== st) return;
        failures += frozenRoleBatch.length;
        var msg = str(err && err.message) || "Role update failed";
        frozenRoleBatch.forEach(function (b) {
          b.rows.forEach(function (item) {
            item.draft.applyError = msg;
            st.applyProgress.done += 1;
          });
        });
        renderSettingsGrid();
      });
    };

    var runOneWorkerApply = function (plan) {
      var wid = plan.workerId;
      var rowIds = plan.dirtyRows.map(function (r) { return r.rowId; });
      var entry = st.workerPreviews.get(wid);
      var setWorkerErr = function (msg, nextStatus) {
        failures += 1;
        rowIds.forEach(function (rid) {
          var d = st.drafts.get(rid);
          if (d) {
            d.preview = null;
            d.applyError = msg;
          }
        });
        if (entry) {
          entry.status = nextStatus || "error";
          entry.preview = null;
          entry.error = msg;
        }
      };
      var markUncertain = function (actionName, actionArgs, confirmed, confirmation, requestId, msg) {
        failures += 1;
        uncertainFailures += 1;
        if (!entry) {
          entry = {
            workerId: wid, key: plan.key, token: ++st.previewTokenSeq,
            status: "uncertain", preview: null, error: msg, abortCtrl: null, timerId: null, uncertainWrite: null
          };
          st.workerPreviews.set(wid, entry);
        }
        entry.status = "uncertain";
        entry.preview = null;
        entry.error = msg;
        entry.uncertainWrite = {
          requestId: requestId || null,
          confirmation: confirmation || null,
          actionName: actionName,
          actionArgs: actionArgs,
          confirmed: Boolean(confirmed),
          workerId: wid,
          rowIds: rowIds,
          key: plan.key,
          message: msg
        };
        rowIds.forEach(function (rid) {
          var d = st.drafts.get(rid);
          if (d) {
            d.preview = null;
            d.applyError = msg;
          }
        });
      };

      // Revalidate EVERY contributing membership, fence, catalog, and draft immediately before dispatch.
      var liveGroups = buildLiveSettingsSnapshot();
      if (!settingsWorkerStillMatchesContributing(liveGroups, st.drafts, plan)) {
        setWorkerErr("Target or shared membership changed — refresh preview.", "drifted");
        rowIds.forEach(function (rid) {
          var d = st.drafts.get(rid);
          if (d) { d.modelDrifted = true; d.modelDriftReason = "Target or shared membership changed — refresh preview."; }
        });
        return Promise.resolve();
      }

      var frozenPrev = plan.preview;
      var rt = frozenPrev && frozenPrev.requiresRestart ? frozenPrev.restartTarget : null;
      if (frozenPrev && frozenPrev.requiresRestart && rt && actionAvailable("worker.set_model") && plan.edit.model !== undefined) {
        var r = plan.primaryRow;
        var restartStillValid = Boolean(
          plan.edit.effort === undefined &&
          rt.worker_id === wid &&
          rt.model === str(plan.edit.model) &&
          rt.fence === r.workerFence &&
          rt.room_id === (r.roomId || null) &&
          rt.keeper_inbox === (r.keeperInbox || null) &&
          !catalogWriteBlockedReason(r.modelSnapshot) &&
          eligibleRestartSameSessionMode(r.modelSnapshot)
        );
        if (!restartStillValid) {
          setWorkerErr("Restart target or eligibility changed — refresh preview.", "drifted");
          return Promise.resolve();
        }
        var restartArgs = { worker_id: rt.worker_id, model: rt.model, mode: "restart_same_session", fence: rt.fence };
        if (rt.room_id) restartArgs.room_id = rt.room_id;
        return Promise.resolve(Portal.act("worker.set_model", restartArgs, { confirmed: true })).then(function (ans) {
          if (ui.settingsState !== st) return;
          if (ans && ans.ok) {
            clearWorkerModelDrafts(st, wid, rowIds);
            queuedCount += 1;
          } else if (!ans || ans.retry || ans.code === "unreachable") {
            markUncertain("worker.set_model", restartArgs, true, null, ans && ans.request_id,
              str(ans && ans.message) || "Restart request status uncertain — reconcile before retrying.");
          } else {
            setWorkerErr(str(ans.message) || "Restart failed", "error");
          }
        }, function (err) {
          if (ui.settingsState !== st) return;
          markUncertain("worker.set_model", restartArgs, true, null, null,
            str(err && err.message) || "Restart request status uncertain — reconcile before retrying.");
        });
      }

      if (!frozenPrev || !frozenPrev.confirmation || !actionAvailable("models.apply")) {
        setWorkerErr((frozenPrev && frozenPrev.reason) || "No valid confirmation — refresh preview.", "error");
        return Promise.resolve();
      }
      var confirmation = frozenPrev.confirmation;
      var applyArgs = {
        scope: { worker: wid },
        edit: Object.assign({}, plan.edit, { expected: frozenPrev.expected }),
        confirmation: confirmation
      };
      return Promise.resolve(Portal.act("models.apply", applyArgs)).then(function (ans) {
        if (ui.settingsState !== st) return;
        if (!ans || !ans.ok) {
          if (!ans || ans.retry || ans.code === "unreachable") {
            markUncertain("models.apply", applyArgs, false, confirmation, ans && ans.request_id,
              str(ans && ans.message) || "Apply status uncertain — reconcile before retrying.");
            return;
          }
          setWorkerErr(str(ans.message) || "Apply failed", "error");
          return;
        }
        var receipt = extractWorkerModelReceipt(ans, wid);
        if (!validWorkerModelReceipt(receipt, confirmation, wid)) {
          markUncertain("models.apply", applyArgs, false, confirmation, ans.request_id,
            "Unverified receipt — reconcile before retrying.");
          return;
        }
        var finalizeReceipt = function (rec) {
          if (!validWorkerModelReceipt(rec, confirmation, wid)) {
            markUncertain("models.apply", applyArgs, false, confirmation, ans.request_id,
              "Unverified receipt — reconcile before retrying.");
            return;
          }
          if (rec.status === "failed" || rec.status === "superseded") {
            setWorkerErr(rec.error || (rec.status === "superseded" ? "Model change was superseded." : "Model change failed."), "error");
            return;
          }
          clearWorkerModelDrafts(st, wid, rowIds);
          if (rec.status === "applied") appliedCount += 1;
          else queuedCount += 1;
        };
        if ((receipt.status === "queued" || receipt.status === "applying") && actionAvailable("models.result")) {
          return boundedModelResultCheck(confirmation, wid).then(function (tracked) {
            if (ui.settingsState !== st) return;
            finalizeReceipt(tracked || receipt);
          });
        }
        finalizeReceipt(receipt);
      }, function (err) {
        if (ui.settingsState !== st) return;
        markUncertain("models.apply", applyArgs, false, confirmation, null,
          str(err && err.message) || "Apply status uncertain — reconcile before retrying.");
      });
    };

    var runWorkerPool = function () {
      if (!frozenWorkerPlans.length) return Promise.resolve();
      return new Promise(function (resolve) {
        var idx = 0;
        var active = 0;
        var step = function () {
          if (ui.settingsState !== st) { resolve(); return; }
          if (idx >= frozenWorkerPlans.length && active === 0) { resolve(); return; }
          while (active < SETTINGS_APPLY_CONCURRENCY && idx < frozenWorkerPlans.length) {
            var plan = frozenWorkerPlans[idx++];
            active += 1;
            runOneWorkerApply(plan).then(function () {
              active -= 1;
              if (ui.settingsState === st) {
                st.applyProgress.done += 1;
                renderSettingsGrid();
              }
              step();
            });
          }
        };
        step();
      });
    };

    Promise.all([runRoleStep(), runWorkerPool()]).then(function () {
      if (ui.settingsState !== st) return;
      st.applying = false;
      st.applyProgress = { done: 0, total: 0 };
      st.confirmRestart = null;

      var postGroups = buildLiveSettingsSnapshot();
      syncSettingsDrift(postGroups, st);
      var postAnalysis = analyzeSettingsTargets(postGroups, st);

      if (failures === 0 && postAnalysis.dirtyRowCount === 0) {
        closeSettingsGrid();
        var summaryParts = [];
        if (appliedCount > 0) summaryParts.push(plural(appliedCount, "change applied", "changes applied"));
        if (queuedCount > 0) summaryParts.push(plural(queuedCount, "change queued", "changes queued"));
        showPortalToast(summaryParts.length ? summaryParts.join(", ") : "No changes applied");
        render();
        return;
      }

      var doneParts = [];
      if (appliedCount > 0) doneParts.push(appliedCount + " applied");
      if (queuedCount > 0) doneParts.push(queuedCount + " queued");
      if (failures > 0) {
        var needsRePreview = false;
        st.drafts.forEach(function (d) {
          if (rowHasModelEdit(d) && !d.preview) needsRePreview = true;
        });
        if (needsRePreview && uncertainFailures < failures) {
          st.driftDetected = true;
          st.driftReason = "Refresh preview before retrying outstanding model changes.";
        }
        st.applyError = failures + " failed" + (doneParts.length ? " (" + doneParts.join(", ") + ")" : "") +
          (uncertainFailures > 0 ? " (" + uncertainFailures + " uncertain — reconcile)" : "") +
          " — only outstanding targets remain staged.";
      } else {
        // Partial apply succeeded cleanly while checking/skipped/conflicted rows remain staged!
        var waitingParts = [];
        if (postAnalysis.checkingWorkerPlans.length) waitingParts.push(postAnalysis.checkingWorkerPlans.length + " checking");
        if (postAnalysis.issues.length) waitingParts.push(postAnalysis.issues.length + " skipped/needs attention");
        st.lastApplySummary = (doneParts.length ? doneParts.join(", ") : "Changes submitted") +
          (waitingParts.length ? " · " + waitingParts.join(", ") + " preserved." : ".");
      }
      renderSettingsGrid();
    });
  }

  function settingsActiveFocusKey() {
    var active = doc && doc.activeElement;
    if (!active || !settingsGridEl) return null;
    // Walk keyed entries to see if activeElement is one of the Settings Grid buttons.
    var found = null;
    keyed.forEach(function (node, k) {
      if (found) return;
      if (node === active && k.indexOf("settings:") === 0) found = k;
    });
    return found;
  }

  function renderSettingsGrid() {
    if (!settingsShadeEl || !settingsGridEl) return;
    var st = ui.settingsState;
    if (!ui.settingsOpen || !st) {
      settingsShadeEl.hidden = true;
      return;
    }
    if (reconcileUncertainBatchFromStream(st)) return;
    persistSettingsDrafts(st);
    var restoreKey = !ui.settingsPopover ? settingsActiveFocusKey() : null;
    var groups = buildLiveSettingsSnapshot();
    syncSettingsDrift(groups, st);
    var analysis = analyzeSettingsTargets(groups, st);
    if (st.confirmRestart && analysis.readyRestartPlans.length > 0 && st.confirmRestart !== settingsConfirmSignature(analysis)) {
      st.confirmRestart = null;
    } else if (st.confirmRestart && analysis.readyRestartPlans.length === 0) {
      st.confirmRestart = null;
    }

    var batches = allSettingsBatches();
    var uncertainBatch = ui.settingsBatchUncertain;
    var activeSub = ui.settingsActiveSubmission;
    var gridSig = JSON.stringify([
      groups.map(function (g) {
        return [g.harness, g.rows.map(function (r) {
          var w = r.workerId ? data.workers.get(r.workerId) : null;
          return [
            r.rowId, r.workerId, r.roomId, r.roomName, r.agentLabel, r.stateText, r.keeperAlias,
            r.isExternal, r.isKeeper, r.liveState, r.foreignHost, r.hostedByRoomName,
            r.observedModel, r.configuredModel,
            r.modelSnapshot ? [r.modelSnapshot.fence, r.modelSnapshot.configured, r.modelSnapshot.observed, r.modelSnapshot.thread, r.modelSnapshot.thread_source, r.modelSnapshot.thread_effort, r.modelSnapshot.configured_effort, r.modelSnapshot.default_model, r.modelSnapshot.catalog, r.modelSnapshot.change, r.modelSnapshot.unsupported_reason] : null,
            r.effectiveRoles, r.selectedRoles, r.inheritedRoles, r.inheritedSource, r.rolesVersion, r.roleFence,
            w ? [w.desired, w.hold_reason, w.generation_state, w.recovery] : null
          ];
        })];
      }),
      Array.from(st.drafts.entries()),
      Array.from(st.workerPreviews.entries()).map(function (e) {
        var p = e[1];
        return [e[0], p && p.status, p && p.key, p && p.error, Boolean(p && p.uncertainWrite),
          p && p.preview ? [p.preview.confirmation, p.preview.timing, p.preview.reason, p.preview.drifted, p.preview.alreadyApplied] : null];
      }),
      Array.from(st.folded.values()).sort(),
      Boolean(st.issuesExpanded),
      Boolean(st.applying),
      st.applyProgress,
      st.applyError,
      st.lastApplySummary,
      Boolean(st.driftDetected),
      st.driftReason,
      Boolean(st.confirmExit),
      st.confirmRestart,
      Boolean(ui.settingsBatchExpanded),
      activeSub ? [activeSub.operationId, activeSub.total] : null,
      uncertainBatch ? [uncertainBatch.operationId, uncertainBatch.error, Boolean(uncertainBatch.notReceived)] : null,
      batches,
      ui.settingsPopover ? ui.settingsPopover.openerKey : null,
      actionAvailable("models.batch_apply"),
      actionAvailable("models.apply"),
      actionAvailable("models.refresh"),
      actionAvailable("room.set_roles")
    ]);
    var gridKids = settingsGridEl.children || settingsGridEl.childNodes || [];
    if (!settingsShadeEl.hidden && ui.lastSettingsGridSig === gridSig && gridKids.length > 0) {
      ui.settingsGridKeyed.forEach(function (node, k) { keyed.set(k, node); });
      return;
    }
    ui.lastSettingsGridSig = gridSig;
    ui.settingsGridKeyed.clear();
    var prevKeepCount = keyed.size;
    var keysBeforeGrid = new Set(keyed.keys());

    settingsShadeEl.hidden = false;
    settingsGridEl.textContent = "";

    var totalRows = groups.reduce(function (n, g) { return n + g.rows.length; }, 0);
    var bar = el("div", "settings-bar");
    bar.appendChild(el("h2", null, "Settings"));
    bar.appendChild(el("small", null, plural(groups.length, "harness", "harnesses") + " · " + plural(totalRows, "session", "sessions")));
    bar.appendChild(el("div", "grow"));
    var closeBtn = el("button", "icon-btn", "✕");
    closeBtn.type = "button";
    closeBtn.disabled = Boolean(st.applying);
    closeBtn.setAttribute("aria-label", "Close settings");
    keep(closeBtn, "settings:close");
    closeBtn.addEventListener("click", requestCloseSettingsGrid);
    bar.appendChild(closeBtn);
    settingsGridEl.appendChild(bar);

    var showDriftBanner = Boolean(
      st.driftDetected ||
      analysis.driftedWorkerPlans.length > 0 ||
      analysis.skippedRoleRows.length > 0 ||
      (!actionAvailable("models.batch_apply") && analysis.failedWorkerPlans.length > 0)
    );
    var driftEl = el("div", "settings-drift");
    driftEl.id = "settings-drift";
    driftEl.hidden = !showDriftBanner;
    if (showDriftBanner) {
      var driftCount = analysis.driftedWorkerPlans.length + analysis.skippedRoleRows.length;
      var driftMsg = driftCount > 0 && analysis.readyTargetCount > 0
        ? plural(driftCount, "target changed", "targets changed") + " — refresh changed previews, or apply " + analysis.readyTargetCount + " ready now."
        : (st.driftReason || "Live options changed — refresh preview before applying.");
      driftEl.appendChild(el("span", null, driftMsg));
      var refBtn = el("button", "pill-btn", "Refresh preview");
      refBtn.type = "button";
      refBtn.disabled = st.applying;
      keep(refBtn, "settings:refresh-preview");
      refBtn.addEventListener("click", function () { refreshSettingsPreviews(true); });
      driftEl.appendChild(refBtn);
    }
    settingsGridEl.appendChild(driftEl);

    // Persistent durable batch progress bar (survives closing/reopening Settings and full reload).
    var showActiveSub = Boolean(activeSub && !batches.some(function (b) { return b.operation_id === activeSub.operationId; }));
    var showBatchBar = Boolean(uncertainBatch || showActiveSub || batches.length > 0);
    var batchEl = el("div", "settings-batch-bar" + (uncertainBatch ? " is-warn" : ""));
    batchEl.id = "settings-batch-bar";
    batchEl.hidden = !showBatchBar;
    keep(batchEl, "settings:batch-bar");
    if (showBatchBar) {
      if (showActiveSub) {
        batchEl.setAttribute("data-batch-op", str(activeSub.operationId));
        batchEl.setAttribute("data-batch-state", "submitting");
        batchEl.setAttribute("data-batch-total", String(activeSub.total || 0));
        batchEl.setAttribute("data-batch-verified", "0");
        batchEl.setAttribute("data-batch-failed", "0");
        batchEl.setAttribute("data-batch-uncertain", "0");
        batchEl.setAttribute("data-batch-remaining", String(activeSub.total || 0));
        batchEl.setAttribute("data-action-state", "submitting");
        batchEl.setAttribute("data-action-name", "models.batch_apply");
        batchEl.setAttribute("data-action-id", str(activeSub.operationId));
        var sHead = el("div", "settings-batch-head");
        sHead.appendChild(el("span", "grow", "Submitting settings batch (" + activeSub.total + ")…"));
        batchEl.appendChild(sHead);
      }
      if (uncertainBatch) {
        batchEl.setAttribute("data-batch-op", str(uncertainBatch.operationId));
        batchEl.setAttribute("data-batch-state", "uncertain");
        batchEl.setAttribute("data-action-state", "uncertain");
        batchEl.setAttribute("data-action-name", "models.batch_apply");
        batchEl.setAttribute("data-action-id", str(uncertainBatch.operationId));
        var uHead = el("div", "settings-batch-head");
        uHead.appendChild(el("span", "grow", "Submission uncertain (" + uncertainBatch.operationId + "): " + (uncertainBatch.error || "check status before retrying.")));
        var recBatchBtn = el("button", "pill-btn", "Reconcile batch");
        recBatchBtn.type = "button";
        recBatchBtn.disabled = st.applying;
        keep(recBatchBtn, "settings:reconcile-batch");
        recBatchBtn.addEventListener("click", reconcileUncertainSettingsBatch);
        uHead.appendChild(recBatchBtn);
        if (uncertainBatch.notReceived) {
          var discardBatchBtn = el("button", "pill-btn", "Discard and return my edits");
          discardBatchBtn.type = "button";
          discardBatchBtn.disabled = st.applying;
          keep(discardBatchBtn, "settings:discard-unreceived-batch");
          discardBatchBtn.addEventListener("click", discardUnreceivedSettingsBatch);
          uHead.appendChild(discardBatchBtn);
        }
        batchEl.appendChild(uHead);
      }
      if (batches.length > 0) {
        var latest = batches[0];
        var lc = latest.counts || {};
        var lVerified = lc.applied || 0;
        var lUncertain = lc.uncertain || 0;
        var lFailed = (lc.failed || 0) + (lc.drifted || 0) + (lc.blocked || 0) + (lc.conflict || 0) + (lc.superseded || 0);
        var lRemaining = (lc.queued || 0) + (lc.waiting_busy || 0) + (lc.applying || 0);
        batchEl.setAttribute("data-batch-op", str(latest.operation_id));
        batchEl.setAttribute("data-batch-state", lRemaining > 0 ? "active" : (lUncertain > 0 ? "uncertain" : (lFailed > 0 ? "failed" : "complete")));
        batchEl.setAttribute("data-batch-total", String(lc.total || 0));
        batchEl.setAttribute("data-batch-verified", String(lVerified));
        batchEl.setAttribute("data-batch-failed", String(lFailed));
        batchEl.setAttribute("data-batch-uncertain", String(lUncertain));
        batchEl.setAttribute("data-batch-remaining", String(lRemaining));
        batchEl.setAttribute("data-action-state", lRemaining > 0 ? "running" : (lUncertain > 0 ? "uncertain" : (lFailed > 0 ? "failed" : "verified")));
        batchEl.setAttribute("data-action-name", "models.batch_apply");
        batchEl.setAttribute("data-action-id", str(latest.operation_id));
        var bHead = el("div", "settings-batch-head");
        bHead.appendChild(el("span", "grow", formatSettingsBatchSummary(latest)));
        if (actionAvailable("models.batch_status")) {
          var checkBtn = el("button", "pill-btn", "Check status");
          checkBtn.type = "button";
          checkBtn.disabled = st.applying;
          keep(checkBtn, "settings:batch-check");
          var latestOpId = latest.operation_id;
          checkBtn.addEventListener("click", function () { refreshSettingsBatchStatus(latestOpId); });
          bHead.appendChild(checkBtn);
        }
        var bDetBtn = el("button", "pill-btn", ui.settingsBatchExpanded ? "Hide batch" : "Details");
        bDetBtn.type = "button";
        bDetBtn.setAttribute("aria-expanded", ui.settingsBatchExpanded ? "true" : "false");
        keep(bDetBtn, "settings:batch-details");
        bDetBtn.addEventListener("click", function () {
          ui.settingsBatchExpanded = !ui.settingsBatchExpanded;
          renderSettingsGrid();
          focusKey("settings:batch-details");
        });
        bHead.appendChild(bDetBtn);
        if (latest.status !== "active" && latest.status !== "queued" && latest.status !== "running") {
          var dismissBtn = el("button", "pill-btn", "Dismiss");
          dismissBtn.type = "button";
          keep(dismissBtn, "settings:batch-dismiss");
          var dismissOpId = latest.operation_id;
          dismissBtn.addEventListener("click", function () {
            ui.settingsBatchDismissed.add(dismissOpId);
            renderSettingsGrid();
          });
          bHead.appendChild(dismissBtn);
        }
        batchEl.appendChild(bHead);
        if (ui.settingsBatchExpanded) {
          var bList = el("ul", "settings-batch-list");
          list(latest.items).forEach(function (it) {
            var label = it.kind === "role" ? ("Room " + str(it.room_id)) : str(it.worker_id || it.item_key);
            var stLabel = (str(it.status) === "waiting_busy" || (str(it.status) === "queued" && str(it.worker_state) === "busy"))
              ? "waiting (busy)"
              : str(it.status) === "uncertain"
                ? "uncertain (check before retrying)"
                : str(it.status);
            var line = label + " — " + stLabel + (it.target_model ? " (" + it.target_model + ")" : "") + (it.error ? ": " + it.error : "");
            var li = el("li", null, line);
            if (it.worker_id) li.setAttribute("data-batch-item-worker", str(it.worker_id));
            li.setAttribute("data-action-state", canonicalBatchItemState(it));
            bList.appendChild(li);
          });
          batchEl.appendChild(bList);
        }
      }
    }
    settingsGridEl.appendChild(batchEl);

    var scrollWrap = el("div", "settings-scroll");
    var table = el("table", "settings-table");
    var thead = el("thead");
    var hRow = el("tr");
    ["Harness / Room", "Roles", "Model", "Effort", "Session"].forEach(function (col) {
      hRow.appendChild(el("th", null, col));
    });
    thead.appendChild(hRow);
    table.appendChild(thead);

    var tbody = el("tbody");
    tbody.id = "settings-rows";
    groups.forEach(function (group) {
      var groupDirtyRows = 0;
      var managedCount = 0;
      var externalCount = 0;
      var groupWorkerSet = new Set();
      var groupReadyWorkers = 0;
      var groupCheckingWorkers = 0;
      var groupIssueWorkers = 0;
      group.rows.forEach(function (r) {
        if (r.isExternal) externalCount += 1;
        else managedCount += 1;
        var d = st.drafts.get(r.rowId);
        if (rowIsDirty(d)) groupDirtyRows += 1;
        if (!r.isExternal && r.workerId && !groupWorkerSet.has(r.workerId)) {
          var wp = analysis.workerPlanById.get(r.workerId);
          if (wp) {
            groupWorkerSet.add(r.workerId);
            if (wp.status === "ready") groupReadyWorkers += 1;
            else if (wp.status === "checking" || wp.status === "needs_preview") groupCheckingWorkers += 1;
            else groupIssueWorkers += 1;
          }
        }
      });
      var isFolded = st.folded.has(group.harness);
      var gTr = el("tr", "is-group");
      var tdName = el("td");
      var foldBtn = el("button", "settings-group-btn");
      foldBtn.type = "button";
      foldBtn.setAttribute("aria-expanded", isFolded ? "false" : "true");
      keep(foldBtn, "settings:fold:" + group.harness);
      foldBtn.appendChild(harnessMark({ harness: group.harness }));
      foldBtn.appendChild(el("span", null, group.label + " (" + group.rows.length + ")"));
      foldBtn.addEventListener("click", function () {
        if (st.folded.has(group.harness)) st.folded.delete(group.harness);
        else st.folded.add(group.harness);
        renderSettingsGrid();
        focusKey("settings:fold:" + group.harness);
      });
      tdName.appendChild(foldBtn);
      gTr.appendChild(tdName);

      var tdGRole = el("td");
      tdGRole.setAttribute("data-col", "Roles");
      var roomRows = group.rows.filter(function (r) { return r.kind === "room_member"; });
      if (roomRows.length > 0) {
        var gRoleKey = "settings:cell:" + group.harness + ":group:roles";
        var gRoleBtn = el("button", "settings-cell-btn", "All roles\u00a0▾");
        gRoleBtn.type = "button";
        gRoleBtn.setAttribute("aria-haspopup", "dialog");
        keep(gRoleBtn, gRoleKey);
        gRoleBtn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          openSettingsPopover({ harness: group.harness, rowId: null, field: "roles", openerKey: gRoleKey });
        });
        tdGRole.appendChild(gRoleBtn);
      } else {
        tdGRole.appendChild(el("span", "settings-status", "—"));
      }
      gTr.appendChild(tdGRole);

      var tdGModel = el("td");
      tdGModel.setAttribute("data-col", "Model");
      var writableManagedCount = group.rows.filter(function (r) { return !r.isExternal && !catalogWriteBlockedReason(r.modelSnapshot); }).length;
      if (managedCount > 0) {
        var gModelKey = "settings:cell:" + group.harness + ":group:model";
        var gModelVal = settingsGroupSummaryValue(group, st.drafts, "model");
        var gModelBtn = el("button", "settings-cell-btn", gModelVal + "\u00a0▾");
        gModelBtn.type = "button";
        gModelBtn.title = gModelVal;
        gModelBtn.setAttribute("aria-haspopup", "dialog");
        if (writableManagedCount === 0) {
          gModelBtn.disabled = true;
          gModelBtn.title = "Refresh failed or stale catalogs before editing models.";
        }
        keep(gModelBtn, gModelKey);
        gModelBtn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          if (writableManagedCount === 0) return;
          openSettingsPopover({ harness: group.harness, rowId: null, field: "model", openerKey: gModelKey });
        });
        tdGModel.appendChild(gModelBtn);
      } else {
        tdGModel.appendChild(el("span", "settings-status", "—"));
      }
      gTr.appendChild(tdGModel);

      var tdGEffort = el("td");
      tdGEffort.setAttribute("data-col", "Effort");
      var gEffSetting = settingsGroupEffortSetting(group, st.drafts);
      var gAnyStagedEffort = group.rows.some(function (r) {
        var rd = st.drafts.get(r.rowId);
        return Boolean(!r.isExternal && rd && rd.effort !== undefined);
      });
      if (managedCount > 0 && (gEffSetting || gAnyStagedEffort)) {
        var gEffKey = "settings:cell:" + group.harness + ":group:effort";
        var gEffVal = settingsGroupSummaryValue(group, st.drafts, "effort");
        var gEffBtn = el("button", "settings-cell-btn", gEffVal + "\u00a0▾");
        gEffBtn.type = "button";
        gEffBtn.title = gEffVal;
        gEffBtn.setAttribute("aria-haspopup", "dialog");
        if (writableManagedCount === 0) {
          gEffBtn.disabled = true;
          gEffBtn.title = "Refresh failed or stale catalogs before editing effort.";
        }
        keep(gEffBtn, gEffKey);
        gEffBtn.addEventListener("click", function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          if (writableManagedCount === 0) return;
          openSettingsPopover({ harness: group.harness, rowId: null, field: "effort", openerKey: gEffKey });
        });
        tdGEffort.appendChild(gEffBtn);
      } else {
        tdGEffort.appendChild(el("span", "settings-status", managedCount > 0 ? "Not supported" : "—"));
      }
      gTr.appendChild(tdGEffort);

      var gStatusText;
      if (groupDirtyRows > 0) {
        var gParts = [];
        if (groupWorkerSet.size > 0 && groupWorkerSet.size !== groupDirtyRows) {
          gParts.push(groupDirtyRows + " rows (" + groupWorkerSet.size + " workers)");
        } else {
          gParts.push(groupDirtyRows + " edited");
        }
        if (groupReadyWorkers > 0) gParts.push(groupReadyWorkers + " ready");
        if (groupCheckingWorkers > 0) gParts.push(groupCheckingWorkers + " checking");
        if (groupIssueWorkers > 0) gParts.push(groupIssueWorkers + " skipped");
        gStatusText = gParts.join(" · ");
      } else {
        gStatusText = [managedCount ? managedCount + " managed" : "", externalCount ? externalCount + " external" : ""].filter(Boolean).join(" · ");
      }
      gTr.appendChild(el("td", "settings-status" + (groupIssueWorkers ? " is-error" : groupDirtyRows ? " is-changed" : ""), gStatusText));
      tbody.appendChild(gTr);

      if (!isFolded) {
        group.rows.forEach(function (r) {
          var d = st.drafts.get(r.rowId);
          var wp = !r.isExternal && r.workerId ? analysis.workerPlanById.get(r.workerId) || null : null;
          var sharedCount = !r.isExternal && r.workerId ? (analysis.workerRowsAll.get(r.workerId)?.length || 1) : 1;
          var tr = el("tr");
          if (r.workerId) tr.setAttribute("data-worker-id", str(r.workerId));
          if (r.roomId) tr.setAttribute("data-room-id", str(r.roomId));
          applySettingsAttrs(tr, r.modelSnapshot, d ? d.model : undefined, d ? d.effort : undefined);
          var rowRecovery = r.workerId ? workerRecoveryOf(r.workerId) : null;
          if (rowRecovery) applyRecoveryAttrs(tr, rowRecovery);
          var tdRoom = el("td");
          tdRoom.appendChild(el("span", null, r.roomName));
          if (sharedCount > 1) {
            var sTag = el("span", "settings-shared-tag", "Shared · " + sharedCount);
            sTag.title = r.isForeignShared && r.hostedByRoomName
              ? ("Hosted in " + r.hostedByRoomName + " — shared session across " + sharedCount + " rooms (model edits apply once to the session; roles stay room-local).")
              : ("Shared session across " + sharedCount + " rooms (model edits apply once to the session; roles stay room-local).");
            tdRoom.appendChild(sTag);
          } else if (r.isForeignShared && r.hostedByRoomName) {
            var hTag = el("span", "settings-shared-tag", "Hosted in " + r.hostedByRoomName);
            hTag.title = "Worker hosted in " + r.hostedByRoomName + " (model edits apply to the shared session; roles stay room-local).";
            tdRoom.appendChild(hTag);
          }
          tr.appendChild(tdRoom);

          var tdRole = el("td");
          tdRole.setAttribute("data-col", "Roles");
          if (r.kind === "room_member") {
            var rRoleKey = "settings:cell:" + r.rowId + ":roles";
            var rEffRoles = d && d.roles !== null ? d.roles : r.inheritedRoles;
            var rRoleDirty = rowHasRoleEdit(d);
            var rRoleLabel = fullRoleText(r.roomObj, rEffRoles);
            var rRoleBtn = el("button", "settings-cell-btn" + (rRoleDirty ? " is-dirty" : ""), rRoleLabel + "\u00a0▾");
            rRoleBtn.type = "button";
            rRoleBtn.title = rRoleLabel;
            rRoleBtn.setAttribute("aria-haspopup", "dialog");
            keep(rRoleBtn, rRoleKey);
            rRoleBtn.addEventListener("click", function (ev) {
              if (ev && ev.stopPropagation) ev.stopPropagation();
              openSettingsPopover({ harness: group.harness, rowId: r.rowId, field: "roles", openerKey: rRoleKey });
            });
            tdRole.appendChild(rRoleBtn);
            if (!d || d.roles === null) {
              tdRole.appendChild(el("small", "settings-cell-sub", inheritedSourceLabel(r.inheritedSource)));
            }
          } else {
            tdRole.appendChild(el("span", "settings-status", "—"));
          }
          tr.appendChild(tdRole);

          var rCatalogMeta = !r.isExternal ? catalogMetaOf(r.modelSnapshot) : null;
          var rCatalogBlocked = !r.isExternal ? catalogWriteBlockedReason(r.modelSnapshot) : null;

          var tdModel = el("td");
          tdModel.setAttribute("data-col", "Model");
          if (r.isExternal) {
            tdModel.appendChild(el("span", "settings-status", "—"));
          } else {
            var rModelKey = "settings:cell:" + r.rowId + ":model";
            var rModelDirty = Boolean(d && d.model !== undefined);
            var rModelLabel = settingsDisplayedModel(r, d);
            var rModelBtn = el("button", "settings-cell-btn" + (rModelDirty ? " is-dirty" : ""), rModelLabel + "\u00a0▾");
            rModelBtn.type = "button";
            rModelBtn.title = rModelLabel;
            rModelBtn.setAttribute("aria-haspopup", "dialog");
            if (rCatalogBlocked) {
              rModelBtn.disabled = true;
              rModelBtn.title = rCatalogBlocked;
            }
            keep(rModelBtn, rModelKey);
            rModelBtn.addEventListener("click", function (ev) {
              if (ev && ev.stopPropagation) ev.stopPropagation();
              if (rCatalogBlocked) return;
              openSettingsPopover({ harness: group.harness, rowId: r.rowId, field: "model", openerKey: rModelKey });
            });
            tdModel.appendChild(rModelBtn);
            if (!rModelDirty && r.observedModel && r.configuredModel && r.configuredModel !== r.observedModel) {
              tdModel.appendChild(el("small", "settings-cell-sub", "Pinned: " + choiceDisplayLabel(r.modelSnapshot, r.configuredModel)));
            }
          }
          tr.appendChild(tdModel);

          var tdEff = el("td");
          tdEff.setAttribute("data-col", "Effort");
          var rEffSetting = settingsRowEffortSetting(r, d);
          var rEffConflict = settingsStagedEffortConflict(r, d);
          if (r.isExternal || (!rEffConflict && (!rEffSetting || rEffSetting.requires_model_first))) {
            var noEffText = r.isExternal ? "—" : (rEffSetting && rEffSetting.requires_model_first ? "Model unknown" : settingsNoEffortLabel(r, d));
            var noEffEl = el("span", "settings-status", noEffText);
            if (rEffSetting && rEffSetting.requires_model_first) {
              noEffEl.title = "Select a model first to set effort — current model is unknown.";
            }
            tdEff.appendChild(noEffEl);
          } else {
            var rEffKey = "settings:cell:" + r.rowId + ":effort";
            var rEffDirty = Boolean(d && d.effort !== undefined);
            var rEffLabel = settingsDisplayedEffort(r, d);
            var rEffBtn = el("button", "settings-cell-btn" + (rEffConflict ? " is-conflict" : rEffDirty ? " is-dirty" : ""), rEffLabel + "\u00a0▾");
            rEffBtn.type = "button";
            rEffBtn.title = rEffConflict || rEffLabel;
            rEffBtn.setAttribute("aria-haspopup", "dialog");
            if (rCatalogBlocked) {
              rEffBtn.disabled = true;
              rEffBtn.title = rCatalogBlocked;
            }
            keep(rEffBtn, rEffKey);
            rEffBtn.addEventListener("click", function (ev) {
              if (ev && ev.stopPropagation) ev.stopPropagation();
              if (rCatalogBlocked) return;
              openSettingsPopover({ harness: group.harness, rowId: r.rowId, field: "effort", openerKey: rEffKey });
            });
            tdEff.appendChild(rEffBtn);
            if (!rEffDirty && !rModelDirty && r.observedEffort && r.configuredEffort && r.configuredEffort !== r.observedEffort) {
              tdEff.appendChild(el("small", "settings-cell-sub", "Pinned: " + settingValueLabel(rEffSetting, r.configuredEffort)));
            }
          }
          tr.appendChild(tdEff);

          var info = settingsRowImpact(r, d, wp, sharedCount);
          var hasModelDraft = Boolean(d && rowHasModelEdit(d));
          var hasErr = Boolean(
            (d && d.applyError) ||
            rCatalogBlocked ||
            (wp && (wp.status === "error" || wp.status === "conflict" || wp.status === "drifted" || wp.status === "replaced" || wp.status === "uncertain"))
          );
          var rFailDetail = rCatalogBlocked ? catalogFailureDetail(r.modelSnapshot) : "";
          var catalogBlockedText = rCatalogBlocked
            ? (rCatalogMeta && rCatalogMeta.refresh_status === "failed"
              ? ("Catalog failed" + (rFailDetail ? ": " + rFailDetail : ""))
              : "Catalog stale")
            : "";
          var pendingSummary = settingsPendingChangeSummary(r);
          var recoverySummary = rowRecovery && typeof Portal.formatRecoverySummary === "function"
            ? Portal.formatRecoverySummary(rowRecovery, isServerRunningForRecovery()) : "";
          var statusLabel = rCatalogBlocked
            ? (hasModelDraft
              ? (catalogBlockedText + " · Draft kept (refresh to apply)")
              : info
                ? (info + " · " + catalogBlockedText)
                : catalogBlockedText)
            : (rCatalogMeta && rCatalogMeta.refresh_status === "pending")
              ? (hasModelDraft
                ? "Refreshing catalog… · Draft kept"
                : info
                  ? (info + " · Refreshing catalog…")
                  : "Refreshing catalog…")
              : info
                ? info
                : pendingSummary
                  ? pendingSummary
                  : recoverySummary
                    ? recoverySummary
                    : r.stateText;
          var tdStatus = el("td", "settings-status" + (hasErr ? " is-error" : (info || pendingSummary) ? " is-changed" : ""));
          tdStatus.appendChild(el("span", null, statusLabel));
          if (rCatalogMeta && rCatalogMeta.refresh_mode === "live" &&
              (rCatalogBlocked || rCatalogMeta.refresh_status === "pending") &&
              actionAvailable("models.refresh") && r.workerId && r.modelSnapshot && r.modelSnapshot.fence) {
            var sRefBtn = el("button", "pill-btn model-inline-btn", "Refresh");
            sRefBtn.type = "button";
            sRefBtn.disabled = st.applying || rCatalogMeta.refresh_status === "pending";
            keep(sRefBtn, "settings:refresh:" + r.workerId);
            var sRefWorkerId = r.workerId;
            var sRefFence = str(r.modelSnapshot.fence);
            sRefBtn.addEventListener("click", function (ev) {
              if (ev && ev.stopPropagation) ev.stopPropagation();
              if (st.applying) return;
              Promise.resolve(Portal.act("models.refresh", { worker_id: sRefWorkerId, fence: sRefFence })).then(function (ans) {
                if (!ans || !ans.ok) {
                  st.applyError = str(ans && ans.message) || "Could not refresh catalog.";
                  renderSettingsGrid();
                }
              });
            });
            tdStatus.appendChild(sRefBtn);
          }
          tr.appendChild(tdStatus);
          tbody.appendChild(tr);
        });
      }
    });
    table.appendChild(tbody);
    scrollWrap.appendChild(table);
    settingsGridEl.appendChild(scrollWrap);

    // Compact skipped/failed/checking strip (visible even when all harness groups are collapsed).
    var issueItems = analysis.issues;
    var checkingItems = analysis.checkingWorkerPlans;
    var showIssuesStrip = issueItems.length > 0 || checkingItems.length > 0;
    var issuesEl = el("div", "settings-issues");
    issuesEl.id = "settings-issues";
    issuesEl.hidden = !showIssuesStrip;
    if (showIssuesStrip) {
      var iHead = el("div", "settings-issues-head");
      var headParts = [];
      if (checkingItems.length > 0) headParts.push(checkingItems.length + " checking");
      if (analysis.failedWorkerPlans.length > 0) headParts.push(analysis.failedWorkerPlans.length + " failed");
      if (analysis.conflictedWorkerPlans.length > 0) headParts.push(analysis.conflictedWorkerPlans.length + " conflict");
      if (analysis.uncertainWorkerPlans.length > 0) headParts.push(analysis.uncertainWorkerPlans.length + " uncertain");
      if (analysis.driftedWorkerPlans.length > 0) headParts.push(analysis.driftedWorkerPlans.length + " changed");
      if (analysis.blockedWorkerPlans.length > 0) headParts.push(analysis.blockedWorkerPlans.length + " blocked");
      var inlineNamed = issueItems.slice(0, 2).map(function (it) { return it.label + " (" + it.reason + ")"; });
      var headText = "Not in ready set: " + headParts.join(" · ") + (inlineNamed.length ? " — " + inlineNamed.join("; ") : "");
      if (issueItems.length > 2) headText += " (+" + (issueItems.length - 2) + " more)";
      iHead.appendChild(el("span", "grow", headText));
      if (analysis.retryableWorkers.length > 0) {
        var retryBtn = el("button", "pill-btn", "Retry " + analysis.retryableWorkers.length);
        retryBtn.type = "button";
        retryBtn.disabled = st.applying;
        keep(retryBtn, "settings:retry-issues");
        retryBtn.addEventListener("click", function () {
          refreshSettingsPreviews(true, analysis.retryableWorkers.map(function (p) { return p.workerId; }));
        });
        iHead.appendChild(retryBtn);
      }
      if (analysis.uncertainWorkerPlans.length > 0) {
        var recBtn = el("button", "pill-btn", "Reconcile " + analysis.uncertainWorkerPlans.length);
        recBtn.type = "button";
        recBtn.disabled = st.applying;
        keep(recBtn, "settings:reconcile");
        recBtn.addEventListener("click", function () {
          reconcileUncertainSettingsWorkers(analysis.uncertainWorkerPlans.map(function (p) { return p.workerId; }));
        });
        iHead.appendChild(recBtn);
      }
      if (issueItems.length + checkingItems.length > 2) {
        var detBtn = el("button", "pill-btn", st.issuesExpanded ? "Hide list" : "Details");
        detBtn.type = "button";
        detBtn.setAttribute("aria-expanded", st.issuesExpanded ? "true" : "false");
        keep(detBtn, "settings:issues-toggle");
        detBtn.addEventListener("click", function () {
          st.issuesExpanded = !st.issuesExpanded;
          renderSettingsGrid();
          focusKey("settings:issues-toggle");
        });
        iHead.appendChild(detBtn);
      }
      issuesEl.appendChild(iHead);
      if (st.issuesExpanded) {
        var iList = el("ul", "settings-issues-list");
        issueItems.forEach(function (it) {
          iList.appendChild(el("li", null, it.label + " — " + it.reason));
        });
        checkingItems.forEach(function (it) {
          iList.appendChild(el("li", null, it.label + " — Checking preview…"));
        });
        issuesEl.appendChild(iList);
      }
    }
    settingsGridEl.appendChild(issuesEl);

    var changedCount = analysis.dirtyRowCount;
    var readyCount = analysis.readyTargetCount;
    var restartCount = analysis.readyRestartPlans.length;
    var checkingCount = analysis.checkingWorkerPlans.length;
    var failedCount = analysis.failedWorkerPlans.length;
    var otherSkippedCount = analysis.issues.length - failedCount;
    var totalUnique = analysis.totalUniqueTargets;

    var bottom = el("footer", "settings-bottom");
    bottom.id = "settings-bottom";
    keep(bottom, "settings:bottom");
    var summaryMsg;
    if (st.confirmExit) {
      summaryMsg = "Close again to discard pending changes.";
    } else if (st.applying) {
      summaryMsg = "Applying " + st.applyProgress.done + "/" + st.applyProgress.total + "…";
    } else if (st.applyError) {
      summaryMsg = st.applyError;
    } else if (st.confirmRestart) {
      summaryMsg = "Confirm restarting " + plural(restartCount, "session", "sessions") + " (same chat)" +
        (analysis.useLiveBatchOnly ? " separately." : " to apply " + readyCount + " ready.");
    } else if (changedCount > 0) {
      var parts = [];
      if (totalUnique !== changedCount && totalUnique > 0) {
        parts.push(plural(changedCount, "row", "rows") + " (" + plural(totalUnique, "target", "targets") + ")");
      }
      if (readyCount > 0) {
        parts.push(readyCount + " ready" + (analysis.queueableCount > 0 ? " (" + analysis.queueableCount + " on idle)" : ""));
      } else {
        parts.push("0 ready");
      }
      if (checkingCount > 0) parts.push(checkingCount + " checking");
      if (failedCount > 0) parts.push(failedCount + " failed");
      if (otherSkippedCount > 0) parts.push(otherSkippedCount + " skipped");
      parts.push(restartCount > 0 && analysis.useLiveBatchOnly
        ? plural(restartCount, "restart (separate consent)", "restarts (separate consent)")
        : plural(restartCount, "restart", "restarts"));
      parts.push("Same chats");
      if (readyCount === 0) {
        if (checkingCount > 0) parts.push("Waiting for previews");
        else if (analysis.driftedWorkerPlans.length || analysis.skippedRoleRows.length) parts.push("Refresh preview before applying");
        else if (analysis.uncertainWorkerPlans.length) parts.push("Reconcile uncertain writes before retrying");
        else if (failedCount > 0) parts.push("Retry failed previews before applying");
        else parts.push("Resolve conflicts or blocked targets");
      }
      summaryMsg = parts.join(" · ");
      if (st.lastApplySummary) summaryMsg = st.lastApplySummary + " " + summaryMsg;
    } else {
      summaryMsg = st.lastApplySummary || "Group edits affect existing sessions only.";
    }
    bottom.appendChild(el("small", null, summaryMsg));

    var discardBtn = el("button", "pill-btn", changedCount ? "Discard" : "Close");
    discardBtn.type = "button";
    discardBtn.disabled = st.applying;
    keep(discardBtn, "settings:discard");
    discardBtn.addEventListener("click", function () {
      if (!changedCount) {
        closeSettingsGrid();
        return;
      }
      abortAllSettingsPreviews(st);
      clearPersistedSettingsDrafts();
      ui.settingsState = initSettingsDraft(buildLiveSettingsSnapshot());
      closeSettingsPopover(false);
      renderSettingsGrid();
    });

    var partial = readyCount > 0 && (checkingCount > 0 || analysis.issues.length > 0 || (analysis.useLiveBatchOnly && restartCount > 0));
    var applyLabel;
    if (st.applying) {
      applyLabel = "Applying " + st.applyProgress.done + "/" + st.applyProgress.total + "…";
    } else if (st.confirmRestart && !analysis.useLiveBatchOnly) {
      applyLabel = "Confirm restart & apply";
    } else if (readyCount > 0) {
      applyLabel = partial ? ("Apply to " + readyCount + " ready") : ("Apply to " + readyCount);
    } else if (checkingCount > 0) {
      var checkedDone = Math.max(0, totalUnique - checkingCount);
      applyLabel = "Checking " + checkedDone + "/" + totalUnique + "…";
    } else if (totalUnique > 0) {
      applyLabel = "Apply to " + totalUnique;
    } else {
      applyLabel = "Apply";
    }
    var batchUncertainActive = Boolean(ui.settingsBatchUncertain);
    var batchSubmittingActive = Boolean(ui.settingsActiveSubmission);
    var applyBtn = el("button", "pill-btn settings-apply-btn", applyLabel);
    applyBtn.type = "button";
    applyBtn.disabled = st.applying || readyCount === 0 || batchUncertainActive || batchSubmittingActive;
    if (applyBtn.disabled && (changedCount > 0 || batchUncertainActive || batchSubmittingActive)) {
      applyBtn.title = batchUncertainActive
        ? "Reconcile the uncertain batch before applying again."
        : (batchSubmittingActive ? "A settings batch submission is already in flight." : summaryMsg);
    }
    keep(applyBtn, "settings:apply");
    applyBtn.addEventListener("click", function () { applySettingsGrid(false); });
    bottom.appendChild(discardBtn);
    if (analysis.useLiveBatchOnly && restartCount > 0) {
      var restBtn = el("button", "pill-btn", st.confirmRestart
        ? ("Confirm restart (" + restartCount + ")")
        : ("Restart " + restartCount + " separately"));
      restBtn.type = "button";
      restBtn.disabled = st.applying || batchUncertainActive || batchSubmittingActive;
      keep(restBtn, "settings:apply-restarts");
      restBtn.addEventListener("click", function () { applySettingsGrid(true); });
      bottom.appendChild(restBtn);
    }
    bottom.appendChild(applyBtn);
    settingsGridEl.appendChild(bottom);

    void prevKeepCount;
    keyed.forEach(function (node, k) {
      if (!keysBeforeGrid.has(k) || k.indexOf("settings:") === 0) ui.settingsGridKeyed.set(k, node);
    });

    if (restoreKey) {
      var targetNode = keyed.get(restoreKey);
      if (targetNode && !targetNode.disabled && typeof targetNode.focus === "function") {
        targetNode.focus({ preventScroll: true });
      }
    }
  }

  function memberLine(agent) {
    if (agent.hold) return holdSummary(agent.hold);
    var doing = str(agent.doing);
    var state = agentState(agent);
    if (state === "working" && (!doing || doing === "working")) return "";
    if (state === "stick" || state === "lost") return doing && doing !== state ? doing : "";
    return doing;
  }

  // A restart that ran past its recovery window: the member's own state shows, with this as the reason.
  function stalledRestartLine(agent) {
    return agent && agent.restart && agent.restart.overdue ? str(agent.doing) : "";
  }

  function focusSignature(area, room, keeper, add) {
    return JSON.stringify([
      area.x, area.y, area.w, area.h,
      ui.memberId,
      Boolean(add),
      list(data.actions),
      room,
      keeper
    ]);
  }

  function renderFocus(area) {
    var room = roomById(ui.roomId);
    var showFocus = Boolean(room && !ui.showMap && !(viewport().w < 900 && ui.sheetExpanded));
    focusLayer.hidden = !showFocus;
    if (!showFocus) {
      if (!room && (focusLayer.children || []).length > 0) focusLayer.textContent = "";
      if (!room) ui.lastFocusSig = "";
      return;
    }
    ui.focusEnterRoomId = null;
    focusLayer.classList.remove("is-entering");
    var agents = orderedSeats(room);
    var add = roomInviteMenu(room);
    var counts = roomCounts(room);
    var keeper = room.keeper ? data.keepers.get(room.keeper) : null;
    var holder = stickHolder(room);
    var sig = focusSignature(area, room, keeper, add);
    if (sig === ui.lastFocusSig && (focusLayer.children || []).length > 0) {
      retainKeys(focusLayer);
      return;
    }
    focusLayer.textContent = "";
    ui.lastFocusSig = sig;
    var layout = computeFocusLayout(agents.length + (add ? 1 : 0), area.w, area.h);
    var cx = area.x + layout.cx;
    var cy = area.y + layout.cy;
    focusLayer.style.setProperty("--focus-cx", px(cx));
    focusLayer.style.setProperty("--focus-cy", px(cy));

    var backdrop = el("button", "focus-backdrop");
    backdrop.type = "button";
    backdrop.setAttribute("aria-label", "Return to all rooms");
    backdrop.addEventListener("click", closeAll);
    focusLayer.appendChild(backdrop);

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

    var core = el("div", "focus-core" + (layout.coreD < 126 ? " is-compact" : ""));
    core.style.setProperty("--core-d", px(layout.coreD));
    place(core, cx, cy);
    core.style.setProperty("--cap-tone", capTone(room.id));
    core.style.setProperty("--region-tone", roomRegionColor(room));
    core.appendChild(el("span", "core-name", str(room.name) || "room"));
    if (room.keeper) {
      var kState = keeperStateInfo(keeper);
      var keeperBtn = el("button", "core-keeper is-clickable" + (kState.tone === "is-held" ? " is-offline" : ""));
      keeperBtn.type = "button";
      keeperBtn.title = "Open keeper " + room.keeper + (kState.label ? " · " + kState.label : "");
      keeperBtn.setAttribute("aria-label", "Open keeper " + room.keeper + (kState.label ? ", " + kState.label : ""));
      keep(keeperBtn, "core-keeper:" + room.id);
      keeperBtn.appendChild(orbitMark({ keeper: keeper }));
      keeperBtn.appendChild(el("span", "core-keeper-text", room.keeper));
      keeperBtn.addEventListener("click", function (event) {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        openKeeper(room.keeper);
      });
      core.appendChild(keeperBtn);
    } else {
      core.appendChild(el("span", "core-keeper", "no keeper"));
    }
    var status = el("span", "core-status");
    if (counts.blockers) {
      status.className = "core-status is-blocker";
      status.textContent = plural(counts.blockers, "open blocker", "open blockers");
    } else if (counts.held) {
      status.className = "core-status is-held";
      status.textContent = counts.held + " held";
    } else if (!holder && room.stick_holder) {
      // Keep one stick cue in the core when the holder has no member orb (for example, a human CLI operator).
      labelled(status, "stick: " + Portal.memberLabel(room.stick_holder, room), Portal.memberDetail(room.stick_holder));
    } else {
      status.textContent = plural(agents.length, "member", "members");
    }
    if (roomState(room) !== "open") status.textContent += " · room " + roomState(room);
    core.appendChild(status);
    var work = roomWork(room, counts);
    core.title = work;
    if (work.includes(" · ")) core.appendChild(el("span", "core-work", work.slice(work.indexOf(" · ") + 3)));
    // Keep "← All rooms", Escape, and the backdrop for leaving the room; the core does not navigate.
    core.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    wireManagement(core, { kind: "room", room: room.id, id: room.id, label: room.name });
    focusLayer.appendChild(core);

    agents.forEach(function (agent, i) {
      var spot = layout.members[i];
      var state = agentState(agent);
      var hold = agent.hold || null;
      var isHeld = state === "held" || Boolean(hold);
      var label = Portal.memberLabel(agent, room);
      var stateText = memberOrbStateText(agent, state);
      var compactStateText = memberOrbCompactStateText(agent, state);
      var activityKind = memberActivityKind(agent, state);
      var line = memberLine(agent);
      var queued = queuedOf(agent);
      var upper = spot.y < layout.cy - 1;
      var compact = layout.satD < 64;
      var seatStateClasses = " is-" + state + (upper ? " is-upper" : "") + (compact ? " is-compact" : "") +
        (hold && hold.folder_missing ? " is-folder-missing" : "") +
        (ui.memberId === agent.id ? " is-selected" : "");
      var seat = el("div", "member-seat" + seatStateClasses);
      seat.style.setProperty("--sat-d", px(layout.satD));
      seat.style.setProperty("--caption-max-w", px(layout.captionMaxW));
      place(seat, area.x + spot.x, area.y + spot.y);

      var orb = el("button", "member-orb" + seatStateClasses);
      orb.type = "button";
      orb.title = memberOrbTooltip(agent, stateText, line, isHeld);
      orb.setAttribute("aria-pressed", ui.memberId === agent.id ? "true" : "false");
      orb.setAttribute("aria-label", memberOrbAriaLabel(label, state, stateText, line, queued));
      keep(orb, "member:" + agent.id);
      wireManagement(orb, { kind: "member", room: room.id, id: agent.id, label: label });
      var disc = el("span", "member-disc");
      if (state === "working") activityPhase(disc, agent.id);
      disc.appendChild(memberRing(agent));
      disc.appendChild(harnessMark(agent));
      disc.appendChild(el("span", "member-label", label));
      // For a held member, the amber ring and static held glyph carry the state on the orbit; the reason lives in the sheet.
      var stateBadge = el("span", "member-state");
      stateBadge.appendChild(svgActivityGlyph(activityKind));
      if (!isHeld) stateBadge.appendChild(el("span", "member-state-text", compactStateText));
      disc.appendChild(stateBadge);
      if (queued) {
        var badge = el("span", "queued-badge", queued.count);
        badge.title = queuedText(queued);
        disc.appendChild(badge);
      }
      orb.appendChild(disc);
      orb.addEventListener("click", function () { selectMember(agent.id); });
      seat.appendChild(orb);

      var seatRoleState = room.roles && room.roles.members ? room.roles.members[agent.id] : null;
      if (seatRoleState) {
        var seatRoleKey = "focus-role:" + room.id + ":" + agent.id;
        var seatRoleShort = shortRoleSummary(room, seatRoleState.effective);
        var seatRoleFull = fullRoleText(room, seatRoleState.effective);
        var seatRoleBtn = el("button", "member-role-btn");
        seatRoleBtn.type = "button";
        seatRoleBtn.appendChild(el("span", "member-role-text", seatRoleShort));
        seatRoleBtn.appendChild(el("span", "role-chev", "▾"));
        seatRoleBtn.title = label + " · Edit roles · " + seatRoleFull;
        seatRoleBtn.setAttribute("aria-label", label + " roles in " + str(room.name) + ": " + seatRoleFull);
        seatRoleBtn.setAttribute("aria-haspopup", "dialog");
        seatRoleBtn.setAttribute("aria-expanded", Boolean(ui.rolePopover && ui.rolePopover.roomId === room.id && ui.rolePopover.agentId === agent.id && ui.rolePopover.openerKey === seatRoleKey) ? "true" : "false");
        keep(seatRoleBtn, seatRoleKey);
        seatRoleBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        seatRoleBtn.addEventListener("keydown", function (event) {
          if (event && (event.key === "Enter" || event.key === " ") && typeof event.stopPropagation === "function") {
            event.stopPropagation();
          }
        });
        seatRoleBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          openRolePopover({ roomId: room.id, agentId: agent.id, openerKey: seatRoleKey });
        });
        seat.appendChild(seatRoleBtn);
      }

      var seatWorkerId = workerIdOfAgent(agent);
      if (seatWorkerId) {
        seat.setAttribute("data-worker-id", str(seatWorkerId));
        seat.setAttribute("data-room-id", str(room.id));
        var seatModelState = ui.modelViews ? ui.modelViews.get("worker:" + seatWorkerId) : null;
        var seatChange = agent.model && agent.model.change ? agent.model.change : null;
        var seatReqModel = seatModelState && seatModelState.requestedModel !== undefined
          ? seatModelState.requestedModel
          : (seatChange && (seatChange.status === "queued" || seatChange.status === "applying") ? seatChange.requested_model : undefined);
        var seatReqEffort = seatModelState && seatModelState.requestedEffort !== undefined
          ? seatModelState.requestedEffort
          : (seatChange && (seatChange.status === "queued" || seatChange.status === "applying") ? seatChange.requested_effort : undefined);
        applySettingsAttrs(seat, agent.model || null, seatReqModel, seatReqEffort);
        if (seatModelState && seatModelState.phase === "submitting") {
          seat.setAttribute("data-action-state", "submitting");
          seat.setAttribute("data-action-name", "models.apply");
          seat.setAttribute("data-action-target", str(seatWorkerId));
        } else if (seatModelState && (seatModelState.phase === "unknown" || seatModelState.phase === "reconciling")) {
          seat.setAttribute("data-action-state", "uncertain");
          seat.setAttribute("data-action-name", "models.apply");
          seat.setAttribute("data-action-target", str(seatWorkerId));
        } else if (seatChange) {
          var seatState = seatChange.status === "applied" ? "verified"
            : seatChange.status === "applying" ? "running"
            : seatChange.status === "queued" ? (state === "working" ? "waiting_for_turn" : "accepted")
            : seatChange.status === "failed" || seatChange.status === "superseded" ? "failed"
            : "";
          if (seatState) {
            seat.setAttribute("data-action-state", seatState);
            seat.setAttribute("data-action-name", "models.apply");
            seat.setAttribute("data-action-target", str(seatWorkerId));
            if (seatChange.request_id) seat.setAttribute("data-action-id", str(seatChange.request_id));
            if (seatState === "verified" && seatChange.plan && typeof seatChange.plan.generation === "number") {
              seat.setAttribute("data-verified-generation", String(seatChange.plan.generation));
            }
          }
        }
        var modelInfo = compactModelSummary(agent.model || null, label, seatWorkerId);
        var modelKey = "focus-model:worker:" + seatWorkerId;
        var modelStatus = el("span", "member-model-status" +
          (modelInfo.isPending ? " is-pending" : "") +
          (modelInfo.isFailed ? " is-failed" : "") +
          (modelInfo.isUnknown ? " is-unknown" : "") +
          (modelInfo.isUnsupported ? " is-unsupported" : ""));
        renderSuffixSafePillText(modelStatus, (seatModelState && seatModelState.phase === "submitting") ? "Submitting…" : modelInfo.text);
        modelStatus.title = modelInfo.title;
        modelStatus.setAttribute("aria-label", modelInfo.ariaLabel);
        keep(modelStatus, modelKey);
        seat.appendChild(modelStatus);
      }
      var seatRecovery = (agent.recovery && typeof agent.recovery === "object")
        ? agent.recovery
        : (seatWorkerId ? workerRecoveryOf(seatWorkerId) : null);
      if (seatRecovery) {
        applyRecoveryAttrs(seat, seatRecovery);
        var seatRecText = typeof Portal.formatRecoverySummary === "function"
          ? Portal.formatRecoverySummary(seatRecovery, isServerRunningForRecovery()) : "";
        if (seatRecText) {
          var recEl = el("span", "member-recovery-status", seatRecText);
          applyRecoveryAttrs(recEl, seatRecovery);
          seat.appendChild(recEl);
        }
      }
      focusLayer.appendChild(seat);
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

  function keeperControls(room) {
    var section = el("div", "room-keeper-controls");
    var change = el("div", "s-row");
    var selectId = "keeper-choice";
    var selectLabel = el("label", "reach", "Move to keeper");
    selectLabel.setAttribute("for", selectId);
    var select = el("select", "keeper-select");
    select.id = selectId;
    keep(select, "keeper-choice");
    var current = room.keeper || "";
    keepersList().forEach(function (keeper) {
      var suffix = keeper.reachable === false
        ? (keeper.delivery_state === "not_enabled" ? " · not enabled" : keeper.delivery_state === "catch_up_only" ? " · catch-up only" : " · unreachable")
        : "";
      var option = el("option", null, keeper.alias + suffix);
      option.value = keeper.alias;
      select.appendChild(option);
    });
    var none = el("option", null, "none");
    none.value = "";
    select.appendChild(none);
    select.value = current;
    var allowed = actionAvailable("keeper.assign");
    if (allowed) {
      var roomIntent = intentOf("keeper.assign", keeperAssignArgs(room.id, null));
      select.disabled = Boolean(roomIntent && roomIntent.pending);
      select.addEventListener("change", function () {
        var nextAlias = select.value || null;
        if (nextAlias === (room.keeper || null)) {
          ui.keeperChoice = null;
          renderManagement();
          return;
        }
        var opener = ui.manage ? (ui.manage.focusKey || ui.manage.opener) : null;
        openMovePreview(room.id, nextAlias, opener || "room:" + room.id);
      });
      change.appendChild(selectLabel);
      change.appendChild(select);
      section.appendChild(change);
    } else {
      select.disabled = true;
      select.title = ACTIONS_LATER;
      change.appendChild(selectLabel);
      change.appendChild(select);
      section.appendChild(change);
      section.appendChild(el("p", "reason", ACTIONS_LATER + "."));
    }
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
    persistComposeDraft(draftKey, "");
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

  function canActivateBlockerSendButton(btn, entry, expectedStatus, expectedRequestId, expectedSurface) {
    if (!btn || btn.disabled || btn.isConnected === false) return false;
    if (!ui.dockAnswer || ui.dockAnswer.key !== entry.fieldKey || ui.dockAnswer.surface !== expectedSurface) return false;
    var live = ui.blockerSends.get(entry.fieldKey);
    if (!live || live !== entry) return false;
    if (live.inFlight || live.status === "sending" || live.status !== expectedStatus) return false;
    if ((live.requestId || null) !== (expectedRequestId || null)) return false;
    var room = roomById(entry.roomId);
    if (!room) return false;
    var stillOpen = list(room.blockers).some(function (b) { return b.id === entry.blockerId; }) ||
      list(data.needs).some(function (n) { return n && n.id === entry.fieldKey; });
    return stillOpen;
  }

  function runBlockerSend(entry, retryRequestId) {
    if (!entry || entry.inFlight) return;
    if (!actionAvailable("blocker.answer")) return;
    entry.inFlight = true;
    entry.status = "sending";
    entry.reason = "";
    if (retryRequestId) entry.requestId = retryRequestId;
    render();
    var options = { confirmed: false };
    if (retryRequestId) options.requestId = retryRequestId;
    Promise.resolve()
      .then(function () { return Portal.act("blocker.answer", blockerAnswerArgs(entry.roomId, entry.blockerId, entry.text), options); })
      .then(function (answer) {
        entry.inFlight = false;
        answer = answer || {};
        if (ui.blockerSends.get(entry.fieldKey) !== entry) return;
        if (answer.code === "theme_changed") {
          ui.blockerSends.delete(entry.fieldKey);
          return;
        }
        var why = str(answer.message) || str(answer.code) || "no answer";
        if (answer.ok === true) {
          var bOutcome = acceptedOutcome("blocker.answer", blockerAnswerArgs(entry.roomId, entry.blockerId, entry.text), answer.result);
          if (!bOutcome.sent) {
            if (bOutcome.uncertain) {
              entry.status = "expired";
              entry.requestId = null;
              entry.reason = bOutcome.note;
              return;
            }
            entry.status = "failed";
            entry.requestId = null;
            entry.reason = bOutcome.note;
            if (str(ui.drafts.get(entry.draftKey)).length === 0) {
              ui.drafts.set(entry.draftKey, entry.rawText);
              ui.blockerSends.delete(entry.fieldKey);
              setNote(intentKey("blocker.answer", blockerAnswerArgs(entry.roomId, entry.blockerId, "")), entry.reason);
            }
            return;
          }
          ui.blockerSends.delete(entry.fieldKey);
          if (str(ui.drafts.get(entry.draftKey)).length > 0) return;
          ui.blockerTouched.delete(entry.fieldKey);
          if (ui.dockAnswer?.key === entry.fieldKey) {
            var active = activeKey();
            ui.dockAnswer = null;
            if (active === "field:" + entry.fieldKey || doc.activeElement === doc.body) {
              render();
              focusKey(keyed.has("need-open:" + entry.fieldKey) ? "need-open:" + entry.fieldKey : "needs-heading");
            }
          }
          return;
        }
        var requestId = str(answer.request_id) || entry.requestId;
        if (answer.retry === true && requestId) {
          entry.status = "unconfirmed";
          entry.requestId = requestId;
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          return;
        }
        if (answer.code === "retry_expired" || answer.retry === true) {
          entry.status = "expired";
          entry.requestId = null;
          entry.reason = answer.code === "retry_expired"
            ? RETRY_EXPIRED_TEXT
            : "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          return;
        }
        entry.status = "failed";
        entry.requestId = null;
        entry.reason = "Not sent: " + why;
        if (str(ui.drafts.get(entry.draftKey)).length === 0) {
          ui.drafts.set(entry.draftKey, entry.rawText);
          ui.blockerSends.delete(entry.fieldKey);
          setNote(intentKey("blocker.answer", blockerAnswerArgs(entry.roomId, entry.blockerId, "")), entry.reason);
        }
      })
      .catch(function (error) {
        entry.inFlight = false;
        if (ui.blockerSends.get(entry.fieldKey) !== entry) return;
        var why = str(error && error.message) || "unknown error";
        if (entry.requestId) {
          entry.status = "unconfirmed";
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
        } else {
          entry.status = "expired";
          entry.requestId = null;
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
        }
      })
      .then(function () { render(); });
  }

  function blockerAnswerBox(fieldKey, roomId, blockerId, surface) {
    var boxSurface = surface || "dock";
    var draftKey = fieldDraftKey(roomId, fieldKey);
    var room = roomById(roomId);
    var blocker = room ? list(room.blockers).find(function (b) { return b.id === blockerId; }) || null : null;
    var authorLabel = blocker && blocker.author_id ? Portal.memberLabel(blocker.author_id, room) : "";
    var targetLabel = (room ? str(room.name) : roomId) + (authorLabel ? " · " + authorLabel : "");
    var probe = blockerAnswerArgs(roomId, blockerId, "");
    var sendEntry = ui.blockerSends.get(fieldKey) || null;
    if (sendEntry && (sendEntry.roomId !== roomId || sendEntry.blockerId !== blockerId)) sendEntry = null;
    var pending = Boolean(sendEntry && sendEntry.status === "sending");
    var hasPriorSend = Boolean(sendEntry);
    var box = el("div", "need-detail blocker-answer-box");
    var row = el("div", "blocker-answer-row");
    var area = el("textarea", "compose-body blocker-answer-input");
    area.rows = 1;
    area.placeholder = "Write a reply…";
    area.setAttribute("aria-label", "Reply to " + targetLabel + " (" + blockerId + ")");
    area.value = ui.drafts.get(draftKey) || "";
    area.disabled = pending;
    keep(area, "field:" + fieldKey);
    var restoreBtnRef = null;
    var sendBtnRef = null;
    var isLiveEditor = function () {
      return area.isConnected !== false &&
        (!sendBtnRef || sendBtnRef.isConnected !== false) &&
        Boolean(ui.dockAnswer && ui.dockAnswer.key === fieldKey && ui.dockAnswer.surface === boxSurface);
    };
    var cancel = function () {
      if (pending || !isLiveEditor()) return;
      ui.drafts.delete(draftKey);
      ui.blockerTouched.delete(fieldKey);
      if (ui.dockAnswer?.key === fieldKey) ui.dockAnswer = null;
      render();
      focusKey("open-" + fieldKey);
    };
    var sendReply = function () {
      if (pending || !isLiveEditor()) return;
      // Recheck action availability BEFORE clearing draft or installing a sending entry.
      if (!actionAvailable("blocker.answer")) return;
      // Preserve newer typing and block a second fresh send until any prior unresolved outcome is settled, restored, or dismissed.
      if (ui.blockerSends.has(fieldKey)) return;
      ui.drafts.set(draftKey, area.value);
      var text = str(area.value).trim();
      if (!text) { cancel(); return; }
      var rawBeforeClear = area.value;
      ui.drafts.delete(draftKey);
      area.value = "";
      autoGrowTextarea(area);
      setNote(intentKey("blocker.answer", probe), "");
      var entry = {
        sendId: "blocker-send-" + (++ui.blockerSendSeq),
        fieldKey: fieldKey,
        roomId: roomId,
        blockerId: blockerId,
        draftKey: draftKey,
        rawText: rawBeforeClear,
        text: text,
        status: "sending",
        inFlight: false,
        requestId: null,
        reason: ""
      };
      ui.blockerSends.set(fieldKey, entry);
      runBlockerSend(entry, null);
    };
    var sendBtn = el("button", "compose-send blocker-answer-send", pending ? "Sending…" : "Send");
    sendBtn.type = "button";
    sendBtn.disabled = pending || hasPriorSend || !str(area.value).trim();
    if (hasPriorSend && !pending) sendBtn.title = "Resolve or dismiss the previous reply before sending another";
    sendBtnRef = sendBtn;
    keep(sendBtn, "field-send:" + fieldKey);
    sendBtn.addEventListener("click", sendReply);
    area.addEventListener("input", function () {
      if (!isLiveEditor()) return;
      ui.drafts.set(draftKey, area.value);
      sendBtn.disabled = pending || ui.blockerSends.has(fieldKey) || !str(area.value).trim();
      if (restoreBtnRef) restoreBtnRef.disabled = area.value.length > 0;
      autoGrowTextarea(area);
      if (area.value.length > 0) ui.blockerTouched.add(fieldKey);
      else if (ui.blockerTouched.has(fieldKey) && !ui.blockerSends.has(fieldKey)) cancel();
    });
    area.addEventListener("keydown", function (event) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        if (typeof event.stopPropagation === "function") event.stopPropagation();
        cancel();
        return;
      }
      if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      if (event.repeat || pending || !isLiveEditor() || ui.blockerSends.has(fieldKey)) return;
      sendReply();
    });
    row.appendChild(area);
    row.appendChild(sendBtn);
    box.appendChild(row);
    if (sendEntry && sendEntry.status !== "sending") {
      var chip = el("div", "compose-delivery is-" + sendEntry.status);
      keep(chip, "blocker-delivery:" + fieldKey);
      var info = el("div", "compose-delivery-info");
      var badgeText = sendEntry.status === "unconfirmed" ? "Delivery unconfirmed"
        : sendEntry.status === "expired" ? "Check conversation"
        : "Not sent";
      info.appendChild(el("span", "compose-delivery-badge", badgeText));
      info.appendChild(el("span", "compose-delivery-preview", composeSendPreview(sendEntry.rawText)));
      if (sendEntry.reason) info.appendChild(el("span", "compose-delivery-reason", sendEntry.reason));
      chip.appendChild(info);
      var actions = el("div", "compose-delivery-actions");
      var capturedStatus = sendEntry.status;
      var capturedReqId = sendEntry.requestId;
      if (capturedStatus === "unconfirmed" && capturedReqId) {
        var bRetry = el("button", "pill-btn is-primary", "Try again");
        bRetry.type = "button";
        keep(bRetry, "blocker-retry:" + fieldKey);
        bRetry.addEventListener("click", function () {
          if (!canActivateBlockerSendButton(bRetry, sendEntry, capturedStatus, capturedReqId, boxSurface)) return;
          runBlockerSend(sendEntry, capturedReqId);
        });
        actions.appendChild(bRetry);
      } else if (capturedStatus === "failed") {
        var bResend = el("button", "pill-btn is-primary", "Retry");
        bResend.type = "button";
        keep(bResend, "blocker-retry:" + fieldKey);
        bResend.addEventListener("click", function () {
          if (!canActivateBlockerSendButton(bResend, sendEntry, capturedStatus, null, boxSurface)) return;
          runBlockerSend(sendEntry, null);
        });
        actions.appendChild(bResend);
      }
      var bRestore = el("button", "pill-btn", "Restore");
      bRestore.type = "button";
      var occupied = area.value.length > 0;
      bRestore.disabled = occupied;
      if (occupied) bRestore.title = "Clear current reply before restoring";
      keep(bRestore, "blocker-restore:" + fieldKey);
      restoreBtnRef = bRestore;
      bRestore.addEventListener("click", function () {
        if (!canActivateBlockerSendButton(bRestore, sendEntry, capturedStatus, capturedReqId, boxSurface)) return;
        if (str(area.value).length > 0 || str(ui.drafts.get(draftKey)).length > 0) return;
        ui.drafts.set(draftKey, sendEntry.rawText);
        area.value = sendEntry.rawText;
        ui.blockerSends.delete(fieldKey);
        render();
        focusKey("field:" + fieldKey);
      });
      actions.appendChild(bRestore);
      var bDismiss = el("button", "pill-btn", "Dismiss");
      bDismiss.type = "button";
      keep(bDismiss, "blocker-dismiss:" + fieldKey);
      bDismiss.addEventListener("click", function () {
        if (!canActivateBlockerSendButton(bDismiss, sendEntry, capturedStatus, capturedReqId, boxSurface)) return;
        ui.blockerSends.delete(fieldKey);
        render();
      });
      actions.appendChild(bDismiss);
      chip.appendChild(actions);
      box.appendChild(chip);
    }
    var foot = el("div", "blocker-answer-foot");
    foot.appendChild(el("span", "blocker-answer-target", "Reply to " + targetLabel));
    var cancelBtn = el("button", "pill-btn blocker-answer-cancel", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.disabled = pending;
    keep(cancelBtn, "field-cancel:" + fieldKey);
    cancelBtn.addEventListener("click", cancel);
    foot.appendChild(cancelBtn);
    box.appendChild(foot);
    var note = pending ? "Sending…" : noteFor("blocker.answer", probe);
    if (note) box.appendChild(el("p", "reason field-note", note));
    autoGrowTextarea(area);
    return box;
  }

  var MODEL_DEFAULT_VALUE = "__shrooms_default__";

  function modelDefaultSelection(model) {
    if (!model) return "";
    var choices = list(model.choices);
    if (model.configured && choices.some(function (c) { return c.id === model.configured; })) return model.configured;
    if (!model.configured && model.thread && choices.some(function (c) { return c.id === model.thread; })) return model.thread;
    if (model.default_model) return MODEL_DEFAULT_VALUE;
    return choices.length ? str(choices[0].id) : "";
  }

  function resolvedModelForChoice(model, selectedValue) {
    if (!model || !selectedValue) return null;
    if (selectedValue === MODEL_DEFAULT_VALUE) return model.default_model ? str(model.default_model) : null;
    var choice = list(model.choices).find(function (c) { return c.id === selectedValue; });
    return choice ? str(choice.resolved_model || choice.id) : null;
  }

  function modelViewState(key, model, workerId) {
    var current = ui.modelViews.get(key);
    if (!current) {
      current = {
        targetWorkerId: workerId || null,
        selectedWorkerId: null,
        selectedFence: null,
        selectedDefaultModel: null,
        selectedResolvedModel: null,
        selectedModel: modelDefaultSelection(model),
        mode: "next_turn",
        userTouchedModel: false,
        userTouchedMode: false,
        confirmation: null,
        pending: false,
        note: "",
        noteChangeStatus: null,
        error: ""
      };
      ui.modelViews.set(key, current);
    }
    if (workerId && !current.pending && !current.unknownAdmission && ui.persistedModelPending.has(workerId)) {
      var savedPending = ui.persistedModelPending.get(workerId);
      var liveChange = model && model.change ? model.change : null;
      var alreadySettled = Boolean(
        liveChange && str(liveChange.request_id) === str(savedPending.confirmation) &&
        (isKnownAdmittedStatus(liveChange.status) || liveChange.status === "failed" || liveChange.status === "superseded")
      );
      var fenceChanged = Boolean(savedPending.fence && model && model.fence && str(savedPending.fence) !== str(model.fence));
      if (alreadySettled || fenceChanged) {
        persistModelPending(workerId, null);
      } else if (model && model.supported) {
        attachPersistedUnknownAdmission(current, savedPending, workerId);
      }
    }
    reconcileModelStateWithSnapshot(current, model, true);
    return current;
  }

  function invalidateModelSelection(state, message) {
    state.confirmation = null;
    state.selectedWorkerId = null;
    state.selectedFence = null;
    state.selectedDefaultModel = null;
    state.selectedResolvedModel = null;
    state.selectedModel = "";
    state.userTouchedModel = true;
    state.note = "";
    state.error = message;
  }

  function submitModelChange(state, key, workerId, roomId, fence, modelValue, mode, confirmed, timingKind) {
    if (!actionsReady() || state.pending) return;
    state.pending = true;
    state.error = "";
    state.note = mode === "cancel_queued" ? "Cancelling…"
      : timingKind === "now" ? "Applying to thread now…" : "Updating model…";
    render();
    var args = {
      worker_id: workerId,
      model: modelValue,
      mode: mode,
      fence: fence
    };
    if (roomId) args.room_id = roomId;
    Promise.resolve(Portal.act("worker.set_model", args, { confirmed: Boolean(confirmed) })).then(function (answer) {
      state.pending = false;
      state.confirmation = null;
      if (answer && answer.ok) {
        state.selectedWorkerId = null;
        state.selectedFence = null;
        state.selectedDefaultModel = null;
        state.selectedResolvedModel = null;
        state.userTouchedModel = false;
        state.userTouchedMode = false;
        state.error = "";
        var immediate = Boolean(timingKind === "now" || (answer.result && answer.result.applies_immediately));
        var nextStart = Boolean(timingKind === "next_start" || (answer.result && answer.result.running === false));
        state.note = mode === "cancel_queued" ? "Cancelled queued switch."
          : mode === "next_turn" ? (immediate ? "Switching thread now (same session)." : nextStart ? "Queued for next start." : "Queued for the next turn.")
          : mode === "restart_same_session" ? "Graceful restart queued (same session)."
          : "Fresh session restart queued.";
      } else {
        state.note = "";
        state.error = str(answer && answer.message) || "Could not update model.";
      }
      render();
      if (key.indexOf("model-pop:") === 0) {
        var popWorkerId = key.slice("model-pop:".length);
        var fk = modelPopoverFirstFocusKey(popWorkerId);
        if (fk) focusKey(fk);
      } else {
        focusKey(key + ":apply");
      }
    }, function (error) {
      state.pending = false;
      state.confirmation = null;
      state.note = "";
      state.error = str(error && error.message) || "Could not update model.";
      render();
    });
  }

  function modelControlBlock(model, workerId, roomId, keyPrefix) {
    var wrap = el("div", "model-box");
    wrap.tabIndex = -1;
    keep(wrap, keyPrefix + ":box");
    if (!model) {
      wrap.appendChild(el("p", "detail-line model-muted", "Model: unknown"));
      return wrap;
    }
    var threadRow = el("p", "detail-line model-kv");
    threadRow.appendChild(el("span", "model-k", "Thread model: "));
    threadRow.appendChild(el("span", "model-v", model.thread ? str(model.thread) : "unknown"));
    if (model.thread_source) {
      threadRow.appendChild(el("span", "model-source", str(model.thread_source)));
    }
    wrap.appendChild(threadRow);

    var observedEffort = observedEffortOf(model);
    if (observedEffort) {
      var effortRow = el("p", "detail-line model-kv");
      effortRow.appendChild(el("span", "model-k", "Effort: "));
      effortRow.appendChild(el("span", "model-v", observedEffort));
      wrap.appendChild(effortRow);
    }

    var turnRow = el("p", "detail-line model-kv");
    turnRow.appendChild(el("span", "model-k", "Last turn: "));
    turnRow.appendChild(el("span", "model-v", model.last_turn ? str(model.last_turn) : "none observed yet"));
    if (model.last_turn && model.last_turn_source) {
      turnRow.appendChild(el("span", "model-source", str(model.last_turn_source)));
    }
    wrap.appendChild(turnRow);

    var nextTurnModeObj = list(model.modes).find(function (m) { return m.mode === "next_turn"; }) || null;
    var nextTurnTimingKind = (nextTurnModeObj && typeof nextTurnModeObj.applies === "string" && nextTurnModeObj.applies)
      ? nextTurnModeObj.applies
      : nextTurnModeObj && nextTurnModeObj.label === "Now" ? "now"
      : nextTurnModeObj && nextTurnModeObj.label === "Next start" ? "next_start" : "next_turn";

    var stateKey = modelTargetIdentityKey(model, workerId, keyPrefix);
    var state = modelViewState(stateKey, model, workerId);
    var change = model.change || null;
    if (change) {
      var statusCls = "model-status is-" + str(change.status);
      var statusRow = el("div", statusCls);
      var resolvedNote = change.expected_resolved_model || change.target_model || null;
      var pinnedResetNote = Boolean(model.default_pinned && change.mode !== "restart_fresh");
      var targetLabel = change.requested_model ? str(change.requested_model)
        : "default" + (resolvedNote ? " (" + str(resolvedNote) + (pinnedResetNote ? " · pinned" : "") + ")" : "");
      var applyingLabel = change.mode === "restart_fresh" ? "new session"
        : change.mode === "restart_same_session" ? "same session"
        : change.applying_phase === "control" ? "applying now" : "current turn";
      var appliedText = change.applied_evidence === "config_cleared"
        ? "Configuration cleared; thread model unknown."
        : ((change.applied_evidence === "thread_settings" || change.applied_evidence === "startup")
          ? "Applied to thread: " : "Applied: ") + targetLabel;
      var queuedText = nextTurnTimingKind === "now" ? "Pending: " + targetLabel + " (applying now)"
        : nextTurnTimingKind === "next_start" ? "Queued: " + targetLabel + " (next start)"
        : "Queued: " + targetLabel + " (next turn)";
      var text = change.status === "queued" ? queuedText
        : change.status === "applying" ? "Applying: " + targetLabel + " (" + applyingLabel + ")"
        : change.status === "applied" ? appliedText
        : "Failed: " + (str(change.error) || "could not switch to " + targetLabel);
      statusRow.appendChild(el("span", "model-status-text", text));
      if (change.status === "queued" && change.mode === "next_turn" && model.supported && workerId && model.fence && actionAvailable("worker.set_model")) {
        var cancelFence = model.fence;
        var cancelWorker = workerId;
        var cancelBtn = el("button", "pill-btn model-inline-btn", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.disabled = state.pending;
        keep(cancelBtn, keyPrefix + ":cancel-queued");
        cancelBtn.addEventListener("click", function () {
          submitModelChange(state, keyPrefix, cancelWorker, roomId, cancelFence, null, "cancel_queued", false);
        });
        statusRow.appendChild(cancelBtn);
      }
      if (change.status === "failed" && model.supported && workerId && model.fence && actionAvailable("worker.set_model")) {
        var prevChoice = change.previous_model ? list(model.choices).find(function (c) { return c.id === change.previous_model; }) : null;
        var expectedPrev = (prevChoice && prevChoice.resolved_model) || change.previous_model || model.default_model || null;
        var needsRevert = (model.configured || null) !== (change.previous_model || null) ||
          Boolean(expectedPrev && model.thread && model.thread !== expectedPrev);
        if (expectedPrev && needsRevert) {
          var revertFence = model.fence;
          var revertWorker = workerId;
          var revertBtn = el("button", "pill-btn model-inline-btn", "Revert to " + (change.previous_model || "default"));
          revertBtn.type = "button";
          revertBtn.disabled = state.pending;
          keep(revertBtn, keyPrefix + ":revert");
          revertBtn.addEventListener("click", function () {
            submitModelChange(state, keyPrefix, revertWorker, roomId, revertFence, change.previous_model, "next_turn", false, nextTurnTimingKind);
          });
          statusRow.appendChild(revertBtn);
        }
      }
      wrap.appendChild(statusRow);
    }

    if (!model.supported) {
      wrap.appendChild(el("p", "detail-line model-muted", str(model.unsupported_reason) || "Model switching is not supported for this session."));
      return wrap;
    }
    if (!workerId || !model.fence || !actionAvailable("worker.set_model")) {
      return wrap;
    }

    var choices = list(model.choices);
    var rawModes = list(model.modes);
    var currentFence = str(model.fence);
    var currentDefault = model.default_model ? str(model.default_model) : null;
    var currentResolved = resolvedModelForChoice(model, state.selectedModel);
    function choiceAppliesLive(selectedVal) {
      if (selectedVal === MODEL_DEFAULT_VALUE) {
        if (!currentDefault) return true;
        var defEntry = choices.find(function (c) { return c.id === currentDefault; }) || null;
        return defEntry ? defEntry.applies_live !== false : true;
      }
      var picked = choices.find(function (c) { return c.id === selectedVal; }) || null;
      return picked ? picked.applies_live !== false : true;
    }
    function choiceVariant(selectedVal) {
      if (selectedVal === MODEL_DEFAULT_VALUE) return null;
      var picked = choices.find(function (c) { return c.id === selectedVal; }) || null;
      return picked && typeof picked.variant === "string" ? picked.variant : null;
    }
    function effectiveModesFor(selectedVal) {
      var liveAllowed = choiceAppliesLive(selectedVal);
      if (liveAllowed || nextTurnTimingKind === "next_start") return rawModes;
      return rawModes.map(function (m) {
        if (m.mode !== "next_turn") return m;
        return Object.assign({}, m, {
          enabled: false,
          reason: "Requires restart under this worker's current provider policy."
        });
      });
    }
    var modes = effectiveModesFor(state.selectedModel);

    var selectedStillValid = (state.selectedModel === MODEL_DEFAULT_VALUE && Boolean(currentDefault)) ||
      choices.some(function (c) { return c.id === state.selectedModel; });
    var selectedModeObj = modes.find(function (m) { return m.mode === state.mode; }) || null;

    // Detect worker identity replacement or fence/option/default/alias-binding drift since selection or confirmation.
    if (state.targetWorkerId && state.targetWorkerId !== workerId) {
      var hadPinned = Boolean(state.confirmation || state.selectedFence);
      state.targetWorkerId = workerId;
      if (hadPinned) {
        invalidateModelSelection(state, "Worker changed — review and select again.");
      } else {
        state.selectedModel = modelDefaultSelection(model);
        state.mode = "next_turn";
        state.userTouchedModel = false;
        state.userTouchedMode = false;
        state.note = "";
        state.error = "";
      }
      currentResolved = resolvedModelForChoice(model, state.selectedModel);
      selectedStillValid = (state.selectedModel === MODEL_DEFAULT_VALUE && Boolean(currentDefault)) ||
        choices.some(function (c) { return c.id === state.selectedModel; });
      modes = effectiveModesFor(state.selectedModel);
      selectedModeObj = modes.find(function (m) { return m.mode === state.mode; }) || null;
    } else {
      state.targetWorkerId = workerId;
    }

    if (state.confirmation) {
      var conf = state.confirmation;
      var confValid =
        conf.workerId === workerId &&
        conf.fence === currentFence &&
        conf.selectedModel === state.selectedModel &&
        conf.mode === state.mode &&
        conf.resolvedModel === currentResolved &&
        conf.appliesLive === choiceAppliesLive(state.selectedModel) &&
        conf.variant === choiceVariant(state.selectedModel) &&
        selectedStillValid &&
        Boolean(selectedModeObj && selectedModeObj.enabled && selectedModeObj.requires_confirmation) &&
        (conf.selectedModel !== MODEL_DEFAULT_VALUE || conf.defaultModel === currentDefault);
      if (!confValid) {
        invalidateModelSelection(state, "Worker state or model options changed — review and select again before confirming.");
        selectedStillValid = false;
      }
    } else if (state.selectedFence && state.selectedFence !== currentFence) {
      invalidateModelSelection(state, "Worker state changed — review and select again.");
      selectedStillValid = false;
    } else if (state.userTouchedModel && state.selectedResolvedModel !== null && state.selectedResolvedModel !== currentResolved) {
      invalidateModelSelection(state, "Model catalog binding changed — review and select again.");
      selectedStillValid = false;
    } else if (state.userTouchedModel && state.selectedModel === MODEL_DEFAULT_VALUE &&
      state.selectedDefaultModel !== null && state.selectedDefaultModel !== currentDefault) {
      invalidateModelSelection(state, "Harness default model changed — review and select again.");
      selectedStillValid = false;
    } else if (state.userTouchedModel && state.selectedModel !== "" && !selectedStillValid) {
      invalidateModelSelection(state, "Previously selected model is no longer available — choose another model.");
      selectedStillValid = false;
    }

    if (!state.userTouchedModel && !selectedStillValid) {
      state.selectedModel = modelDefaultSelection(model);
      selectedStillValid = (state.selectedModel === MODEL_DEFAULT_VALUE && Boolean(currentDefault)) ||
        choices.some(function (c) { return c.id === state.selectedModel; });
      modes = effectiveModesFor(state.selectedModel);
      selectedModeObj = modes.find(function (m) { return m.mode === state.mode; }) || null;
    }

    var activeMode = selectedModeObj || (!state.userTouchedMode && modes.length ? modes[0] : null);
    if (!state.userTouchedMode && activeMode && !activeMode.enabled) {
      var fallbackEnabled = modes.find(function (m) { return m.enabled; }) || null;
      if (fallbackEnabled) activeMode = fallbackEnabled;
    }
    if (!state.userTouchedMode && activeMode) state.mode = activeMode.mode;

    var form = el("div", "model-form");
    var selectRow = el("div", "model-selects");

    var modelSelect = el("select", "model-select");
    modelSelect.setAttribute("aria-label", "Choose model");
    keep(modelSelect, keyPrefix + ":model");
    if (!choices.length && !currentDefault) {
      var emptyOpt = el("option", null, "Waiting for live model list…");
      emptyOpt.value = "";
      modelSelect.appendChild(emptyOpt);
      modelSelect.disabled = true;
    } else {
      if (!selectedStillValid) {
        var chooseOpt = el("option", null, "Choose a model…");
        chooseOpt.value = "";
        chooseOpt.disabled = true;
        modelSelect.appendChild(chooseOpt);
      }
      if (currentDefault) {
        var freshModeActive = Boolean(activeMode && activeMode.mode === "restart_fresh");
        var defLabel = "Harness default" + (model.default_pinned
          ? (freshModeActive ? " (new session default)" : " (" + currentDefault + " · pinned)")
          : " (" + currentDefault + ")");
        var defOpt = el("option", null, defLabel);
        defOpt.value = MODEL_DEFAULT_VALUE;
        modelSelect.appendChild(defOpt);
      }
      choices.forEach(function (choice) {
        var suffix = (choice.is_default ? " · default" : "") + (choice.applies_live === false && nextTurnTimingKind !== "next_start" ? " · restart" : "");
        var opt = el("option", null, str(choice.label || choice.id) + suffix);
        opt.value = str(choice.id);
        modelSelect.appendChild(opt);
      });
      modelSelect.value = selectedStillValid ? state.selectedModel : "";
    }
    modelSelect.addEventListener("change", function () {
      state.selectedModel = modelSelect.value;
      state.userTouchedModel = true;
      state.selectedWorkerId = workerId;
      state.selectedFence = currentFence;
      state.selectedDefaultModel = currentDefault;
      state.selectedResolvedModel = resolvedModelForChoice(model, modelSelect.value);
      if (!state.userTouchedMode && !choiceAppliesLive(modelSelect.value) && state.mode === "next_turn") {
        var nextEnabled = effectiveModesFor(modelSelect.value).find(function (m) { return m.enabled; }) || null;
        if (nextEnabled) state.mode = nextEnabled.mode;
      }
      state.confirmation = null;
      state.error = "";
      render();
      focusKey(keyPrefix + ":model");
    });
    selectRow.appendChild(modelSelect);

    var modeSelect = el("select", "model-select model-mode-select");
    modeSelect.setAttribute("aria-label", "Switch timing");
    keep(modeSelect, keyPrefix + ":mode");
    if (!activeMode) {
      var chooseModeOpt = el("option", null, "Choose timing…");
      chooseModeOpt.value = "";
      chooseModeOpt.disabled = true;
      modeSelect.appendChild(chooseModeOpt);
    }
    modes.forEach(function (mode) {
      var opt = el("option", null, str(mode.label));
      opt.value = str(mode.mode);
      if (!mode.enabled) opt.disabled = true;
      modeSelect.appendChild(opt);
    });
    modeSelect.value = activeMode ? activeMode.mode : "";
    modeSelect.addEventListener("change", function () {
      state.mode = modeSelect.value;
      state.userTouchedMode = true;
      state.selectedWorkerId = workerId;
      state.selectedFence = currentFence;
      state.selectedDefaultModel = currentDefault;
      state.selectedResolvedModel = resolvedModelForChoice(model, state.selectedModel);
      state.confirmation = null;
      state.error = "";
      render();
      focusKey(keyPrefix + ":mode");
    });
    selectRow.appendChild(modeSelect);
    form.appendChild(selectRow);

    if (activeMode) {
      var resetDisclosure = (activeMode.enabled && state.selectedModel === MODEL_DEFAULT_VALUE && model.default_pinned && currentDefault)
        ? (activeMode.mode === "restart_fresh"
          ? "Uses the new session's harness default without pinning " + currentDefault
          : "Pins this session to " + currentDefault)
        : "";
      var previewText = activeMode.enabled
        ? str(activeMode.timing) + (resetDisclosure ? " · " + resetDisclosure : "") + " · " + str(activeMode.continuity)
        : str(activeMode.reason) || "Unavailable right now.";
      form.appendChild(el("p", "model-preview" + (activeMode.enabled ? "" : " is-disabled"), previewText));
      if (activeMode.enabled && activeMode.warning) {
        form.appendChild(el("p", "model-warning", str(activeMode.warning)));
      }
    }

    var canCommit = Boolean(activeMode && activeMode.enabled && selectedStillValid && state.selectedModel !== "");
    var commitValue = state.selectedModel === MODEL_DEFAULT_VALUE ? null : state.selectedModel;

    var btnRow = el("div", "model-actions");
    if (state.confirmation && activeMode && activeMode.requires_confirmation) {
      var confirmBtn = el("button", "pill-btn " + (activeMode.mode === "restart_fresh" ? "is-danger" : "is-primary"),
        activeMode.mode === "restart_fresh" ? "Confirm new session" : "Confirm restart");
      confirmBtn.type = "button";
      confirmBtn.disabled = state.pending || !canCommit;
      keep(confirmBtn, keyPrefix + ":confirm");
      confirmBtn.addEventListener("click", function () {
        var pinned = state.confirmation;
        var resolvedNow = resolvedModelForChoice(model, state.selectedModel);
        if (
          !pinned ||
          pinned.workerId !== workerId ||
          pinned.fence !== currentFence ||
          pinned.selectedModel !== state.selectedModel ||
          pinned.mode !== state.mode ||
          pinned.resolvedModel !== resolvedNow ||
          pinned.appliesLive !== choiceAppliesLive(state.selectedModel) ||
          pinned.variant !== choiceVariant(state.selectedModel) ||
          (pinned.selectedModel === MODEL_DEFAULT_VALUE && pinned.defaultModel !== currentDefault) ||
          !canCommit
        ) {
          invalidateModelSelection(state, "Worker state or model options changed — review and select again before confirming.");
          render();
          return;
        }
        submitModelChange(state, keyPrefix, pinned.workerId, roomId, pinned.fence, pinned.commitValue, pinned.mode, true);
      });
      var backBtnModel = el("button", "pill-btn", "Cancel");
      backBtnModel.type = "button";
      backBtnModel.disabled = state.pending;
      keep(backBtnModel, keyPrefix + ":cancel-confirm");
      backBtnModel.addEventListener("click", function () {
        state.confirmation = null;
        render();
        focusKey(keyPrefix + ":apply");
      });
      btnRow.appendChild(confirmBtn);
      btnRow.appendChild(backBtnModel);
    } else {
      var applyLabel = !activeMode ? "Switch model"
        : activeMode.mode === "next_turn"
          ? (nextTurnTimingKind === "now" ? "Apply now" : nextTurnTimingKind === "next_start" ? "Apply on next start" : "Apply on next turn")
        : activeMode.mode === "restart_same_session" ? "Restart for model…"
        : "Start new session…";
      var applyBtn = el("button", "pill-btn is-primary", applyLabel);
      applyBtn.type = "button";
      applyBtn.disabled = state.pending || !canCommit;
      keep(applyBtn, keyPrefix + ":apply");
      applyBtn.addEventListener("click", function () {
        if (!activeMode || !canCommit) return;
        if (state.selectedFence && state.selectedFence !== currentFence) {
          invalidateModelSelection(state, "Worker state changed — review and select again.");
          render();
          return;
        }
        if (activeMode.requires_confirmation) {
          var resolvedAtConfirm = resolvedModelForChoice(model, state.selectedModel);
          state.confirmation = {
            workerId: workerId,
            fence: currentFence,
            selectedModel: state.selectedModel,
            commitValue: commitValue,
            defaultModel: currentDefault,
            resolvedModel: resolvedAtConfirm,
            appliesLive: choiceAppliesLive(state.selectedModel),
            variant: choiceVariant(state.selectedModel),
            mode: activeMode.mode
          };
          state.selectedWorkerId = workerId;
          state.selectedFence = currentFence;
          state.selectedDefaultModel = currentDefault;
          state.selectedResolvedModel = resolvedAtConfirm;
          state.error = "";
          render();
          focusKey(keyPrefix + ":confirm");
        } else {
          submitModelChange(state, keyPrefix, workerId, roomId, currentFence, commitValue, activeMode.mode, false, nextTurnTimingKind);
        }
      });
      btnRow.appendChild(applyBtn);
    }
    form.appendChild(btnRow);
    if (state.note) form.appendChild(el("p", "reason model-note", state.note));
    if (state.error) {
      var errEl = el("p", "reason model-error", state.error);
      errEl.setAttribute("role", "alert");
      form.appendChild(errEl);
    }
    wrap.appendChild(form);
    return wrap;
  }

  function memberModelStatusBlock(model, workerId, roomId, keyPrefix) {
    var wrap = el("div", "model-box is-readonly-status");
    wrap.tabIndex = -1;
    keep(wrap, keyPrefix + ":box");
    if (!model) {
      wrap.appendChild(el("p", "detail-line model-muted", "Model: unknown"));
      return wrap;
    }
    var threadRow = el("p", "detail-line model-kv");
    threadRow.appendChild(el("span", "model-k", "Thread model: "));
    threadRow.appendChild(el("span", "model-v", model.thread ? str(model.thread) : "unknown"));
    if (model.thread_source) {
      threadRow.appendChild(el("span", "model-source", str(model.thread_source)));
    }
    wrap.appendChild(threadRow);

    var observedEffort = observedEffortOf(model);
    if (observedEffort) {
      var effortRow = el("p", "detail-line model-kv");
      effortRow.appendChild(el("span", "model-k", "Effort: "));
      effortRow.appendChild(el("span", "model-v", observedEffort));
      wrap.appendChild(effortRow);
    }

    var turnRow = el("p", "detail-line model-kv");
    turnRow.appendChild(el("span", "model-k", "Last turn: "));
    turnRow.appendChild(el("span", "model-v", model.last_turn ? str(model.last_turn) : "none observed yet"));
    if (model.last_turn && model.last_turn_source) {
      turnRow.appendChild(el("span", "model-source", str(model.last_turn_source)));
    }
    wrap.appendChild(turnRow);

    var nextTurnTimingKind = modelTimingKindOf(model);
    var catTiming = model.catalog && typeof model.catalog.timing === "string" ? model.catalog.timing : "";
    var stateKey = modelTargetIdentityKey(model, workerId, keyPrefix);
    var state = modelViewState(stateKey, model, workerId);
    var change = model.change || null;
    if (change) {
      var statusCls = "model-status is-" + str(change.status);
      var statusRow = el("div", statusCls);
      var resolvedNote = change.expected_resolved_model || change.target_model || null;
      var pinnedResetNote = Boolean(model.default_pinned && change.mode !== "restart_fresh");
      var targetLabel = change.requested_model ? choiceDisplayLabel(model, str(change.requested_model))
        : "default" + (resolvedNote ? " (" + str(resolvedNote) + (pinnedResetNote ? " · pinned" : "") + ")" : "");
      var applyingLabel = change.mode === "restart_fresh" ? "new session"
        : change.mode === "restart_same_session" ? "same session"
        : change.applying_phase === "control" ? "applying now" : "current turn";
      var appliedText = change.applied_evidence === "config_cleared"
        ? "Configuration cleared; thread model unknown."
        : "Applied: " + targetLabel;
      var queuedTiming = catTiming === "when_idle" ? "when idle"
        : nextTurnTimingKind === "now" ? "applying now"
        : nextTurnTimingKind === "next_start" ? "next start" : "next turn";
      var text = change.status === "queued" ? ("Pending: " + targetLabel + " (" + queuedTiming + ")")
        : change.status === "applying" ? ("Applying: " + targetLabel + " (" + applyingLabel + ")")
        : change.status === "applied" ? appliedText
        : "Failed: " + (str(change.error) || "could not switch to " + targetLabel);
      statusRow.appendChild(el("span", "model-status-text", text));
      if (change.status === "queued" && change.mode === "next_turn" && model.supported && workerId && model.fence && actionAvailable("worker.set_model")) {
        var cancelFence = model.fence;
        var cancelWorker = workerId;
        var cancelBtn = el("button", "pill-btn model-inline-btn", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.disabled = state.pending;
        keep(cancelBtn, keyPrefix + ":cancel-queued");
        cancelBtn.addEventListener("click", function () {
          submitModelChange(state, keyPrefix, cancelWorker, roomId, cancelFence, null, "cancel_queued", false);
        });
        statusRow.appendChild(cancelBtn);
      }
      if (change.status === "failed" && model.supported && workerId && model.fence && actionAvailable("worker.set_model")) {
        var prevChoice = change.previous_model ? list(model.choices).find(function (c) { return c.id === change.previous_model; }) : null;
        var expectedPrev = (prevChoice && prevChoice.resolved_model) || change.previous_model || model.default_model || null;
        var needsRevert = (model.configured || null) !== (change.previous_model || null) ||
          Boolean(expectedPrev && model.thread && model.thread !== expectedPrev);
        if (expectedPrev && needsRevert) {
          var revertFence = model.fence;
          var revertWorker = workerId;
          var revertBtn = el("button", "pill-btn model-inline-btn", "Revert to " + (change.previous_model || "default"));
          revertBtn.type = "button";
          revertBtn.disabled = state.pending;
          keep(revertBtn, keyPrefix + ":revert");
          revertBtn.addEventListener("click", function () {
            submitModelChange(state, keyPrefix, revertWorker, roomId, revertFence, change.previous_model, "next_turn", false, nextTurnTimingKind);
          });
          statusRow.appendChild(revertBtn);
        }
      }
      wrap.appendChild(statusRow);
    }
    if (!model.supported) {
      wrap.appendChild(el("p", "detail-line model-muted", str(model.unsupported_reason) || "Model switching is not supported for this session."));
    }
    return wrap;
  }

  function memberDetailBlock(room, agent) {
    var section = el("section", "detail");
    var head = el("div", "detail-head");
    var title = el("p", "detail-title");
    labelled(title, Portal.memberLabel(agent, room), Portal.memberDetail(agent));
    head.appendChild(title);
    var actions = el("div", "detail-actions");
    var mentionBtn = el("button", "pill-btn detail-mention-btn", "Mention");
    mentionBtn.type = "button";
    mentionBtn.setAttribute("aria-label", "Mention " + Portal.memberLabel(agent, room) + " in message");
    keep(mentionBtn, "member-mention:" + agent.id);
    mentionBtn.addEventListener("click", function () { mentionMember(agent.id, room); });
    actions.appendChild(mentionBtn);
    var closeBtn = el("button", "icon-btn detail-close-btn");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close member details");
    closeBtn.appendChild(svgCloseIcon());
    keep(closeBtn, "member-close:" + agent.id);
    closeBtn.addEventListener("click", function () {
      if (ui.manage && ui.manage.showDetails) {
        ui.manage.showDetails = false;
        renderManagement();
        focusKey("manage-details:" + managementKey(ui.manage.target));
        return;
      }
      ui.memberId = null;
      render();
      var origin = ui.showRoster ? "row:" + agent.id : ui.showMap ? "seat:" + room.id + ":" + agent.id : "member:" + agent.id;
      focusKey(viewport().w < 900 && !ui.showRoster ? "tab-members" : origin);
    });
    actions.appendChild(closeBtn);
    head.appendChild(actions);
    section.appendChild(head);
    var state = agentState(agent);
    section.appendChild(el("p", "detail-line", "State: " + state + (agent.since && state !== "idle" ? " · since " + clock(agent.since) : "")));
    if (agent.doing) section.appendChild(el("p", "detail-line", "Doing: " + agent.doing));
    holdLines(agent.hold).forEach(function (line) {
      section.appendChild(el("p", "detail-line " + line.cls, line.text));
    });
    var queued = queuedOf(agent);
    if (queued) section.appendChild(el("p", "detail-line", queuedText(queued)));
    section.appendChild(memberModelStatusBlock(agent.model || null, (agent.model && agent.model.worker_id) || agent.worker_id || null, room.id, "member-model:" + agent.id));
    return section;
  }

  function roomInviteMenu(room) {
    return typeof Portal.memberInviteMenu === "function" ? Portal.memberInviteMenu(room) : null;
  }

  function inviteToggle(room, className, label, key) {
    var button = el("button", className, label === "+" ? null : label);
    button.type = "button";
    if (label === "+") button.appendChild(svgPlusIcon());
    button.setAttribute("aria-label", "Add member");
    button.setAttribute("aria-expanded", ui.inviteRoom === room.id ? "true" : "false");
    button.setAttribute("aria-controls", "room-invite-picker");
    keep(button, key);
    button.addEventListener("click", function () {
      var opening = ui.inviteRoom !== room.id;
      ui.reading = null;
      ui.inviteRoom = opening ? room.id : null;
      ui.inviteOpener = opening ? key : null;
      render();
      if (opening) focusInvitePicker(room); else focusKey(key);
    });
    return button;
  }

  function inviteView(room) {
    if (!ui.inviteViews.has(room.id)) ui.inviteViews.set(room.id, {});
    return ui.inviteViews.get(room.id);
  }

  // Closes only the Add member popover and returns focus to whatever opened it.
  function closeInvitePicker() {
    var back = ui.inviteOpener || "invite-sheet";
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    render();
    if (!focusKey(back)) focusKey("invite-sheet");
  }

  // Focus lands on the chosen harness, else the first one that can start, else the popover's close button.
  function focusInvitePicker(room) {
    var menu = roomInviteMenu(room);
    var view = inviteView(room);
    var choices = menu ? menu.choices : [];
    var first = choices.find(function (choice) { return choice.args.harness === view.harness && choice.enabled === true; }) ||
      choices.find(function (choice) { return choice.enabled === true; });
    if (first && focusKey("invite:harness:" + first.args.harness)) return;
    focusKey("invite:close");
  }

  function renderInvitePicker(room) {
    if (!roomInviteMenu(room) || ui.inviteRoom !== room.id) return null;
    var picker = Portal.memberInvitePicker(room, inviteView(room), render, function (node, key) {
      keep(node, "invite:" + key);
    }, {
      layout: "popover",
      glyph: function (harness) { return harnessMark({ harness: harness }); },
      onClose: closeInvitePicker,
      isOpen: function () { return ui.inviteRoom === room.id; },
      currentRoom: function () { return roomById(room.id); }
    });
    picker.id = "room-invite-picker";
    return picker;
  }

  function unlinkedWorkerLabel(worker) {
    if (!worker) return "Unlinked";
    if (worker.recovery && typeof Portal.formatRecoverySummary === "function") {
      var recText = Portal.formatRecoverySummary(worker.recovery, isServerRunningForRecovery());
      if (recText) return recText;
    }
    if (worker.status_label) return str(worker.status_label);
    if (worker.hold_reason) return "Held: " + str(worker.hold_reason);
    if (worker.desired === "stopped") return worker.running ? "Stopping" : "Stopped";
    if (worker.desired === "paused") return worker.running ? "Pausing" : "Paused";
    if (worker.running === true) return "Waiting to join";
    if (worker.actual_state === "ended") return "Ended (configured to run)";
    return "Configured: " + str(worker.desired || "unknown") + " · Unlinked";
  }

  function memberPairingLabel(agent) {
    if (!agent) return "";
    if (agent.pairing === "recovering") {
      var rec = agent.recovery && typeof agent.recovery === "object" ? agent.recovery : null;
      if (rec && rec.overdue === true) return "Needs attention";
      if (!isServerRunningForRecovery()) return "Server stopped";
      if (rec && rec.phase === "rejoining") return "Rejoining";
      if (rec && rec.phase === "starting") return "Starting";
      if (rec && rec.phase === "retrying") return "Retrying";
      if (rec && typeof rec.ahead === "number" && rec.ahead > 0) return "Queued · " + rec.ahead + " ahead";
      return "Recovering";
    }
    if (agent.pairing === "foreign" && agent.hosted_by && agent.hosted_by.room_name) {
      return "Hosted in " + str(agent.hosted_by.room_name);
    }
    if (agent.pairing === "external" || (agent.model && /^External session\b/.test(str(agent.model.unsupported_reason)))) {
      return "External";
    }
    if (agent.pairing === "unlinked") {
      if (agent.unlinked_reason === "stopped") return "Stopped";
      if (agent.unlinked_reason === "paused") return "Paused";
      if (agent.unlinked_reason === "blocked") return "Blocked";
      if (agent.unlinked_reason === "server_unavailable" || agent.unlinked_reason === "ambiguous" || agent.unlinked_reason === "liveness_unknown") {
        return "Unknown";
      }
      return "Unlinked";
    }
    if (agentState(agent) === "lost") return "Disconnected";
    if (agentState(agent) === "restarting") return "Restarting";
    if (agentState(agent) === "recovering") return "Recovering";
    return "Model unavailable";
  }

  function computeRoomRecoverySummary(room, agents, mgmtWorkers) {
    if (room && room.recovery && typeof room.recovery === "object" && room.recovery.total > 0) {
      return room.recovery;
    }
    var summary = { total: 0, queued: 0, starting: 0, retrying: 0, rejoining: 0, overdue: 0, next_at: null };
    var add = function (rec) {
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
    agents.forEach(function (a) { if (a && a.pairing === "recovering" && a.recovery) add(a.recovery); });
    mgmtWorkers.forEach(function (w) { if (w && (w.category === "recovering" || (w.recovery && w.recovery.phase !== "blocked")) && w.recovery) add(w.recovery); });
    return summary.total > 0 ? summary : null;
  }

  function managementWorkerBucket(worker) {
    if (!worker || typeof worker !== "object") return "unlinked";
    if (worker.category) return str(worker.category);
    if (worker.hold_reason || (worker.recovery && worker.recovery.phase === "blocked")) return "blocked";
    if (worker.recovery && worker.recovery.phase !== "blocked") return "recovering";
    if (worker.desired === "stopped") return "stopped";
    if (worker.desired === "paused") return "paused";
    return "unlinked";
  }

  function membersBlock(room, picker) {
    var agents = orderedSeats(room);
    var mgmtWorkers = list(room.management_workers);
    var section = el("section", "s-block room-members-pane");
    if (picker) section.appendChild(picker);
    var roomRec = computeRoomRecoverySummary(room, agents, mgmtWorkers);
    if (roomRec && typeof Portal.formatRoomRecoverySummary === "function") {
      var roomRecText = Portal.formatRoomRecoverySummary(roomRec, isServerRunningForRecovery());
      if (roomRecText) {
        var recBanner = el("div", "room-recovery-summary" + (roomRec.overdue > 0 ? " is-overdue" : ""), roomRecText);
        recBanner.setAttribute("data-room-recovery-summary", "true");
        recBanner.setAttribute("data-recovering-count", String(roomRec.total));
        if (roomRec.next_at) recBanner.setAttribute("data-recovery-next-at", str(roomRec.next_at));
        section.appendChild(recBanner);
      }
    }
    if (!agents.length && !mgmtWorkers.length) {
      section.appendChild(emptyNote("No agents in this room."));
    }
    var holder = stickHolder(room);
    agents.forEach(function (agent) {
      var state = agentState(agent);
      var hold = agent.hold || null;
      var rowWorker = workerFor(agent);
      var agentRecovery = (agent.recovery && typeof agent.recovery === "object")
        ? agent.recovery
        : (rowWorker && rowWorker.recovery ? rowWorker.recovery : null);
      var row = el("button", "member-row" + (ui.memberId === agent.id ? " is-selected" : ""));
      row.type = "button";
      row.title = Portal.memberDetail(agent);
      row.setAttribute("aria-pressed", ui.memberId === agent.id ? "true" : "false");
      keep(row, "row:" + agent.id);
      var left = el("span", "row-left");
      left.appendChild(el("span", "dot dot-" + state + (hold && hold.folder_missing ? " is-folder-missing" : "")));
      left.appendChild(harnessMark(agent));
      var nameCol = el("span", "row-name-col");
      nameCol.appendChild(el("span", "row-name", Portal.memberLabel(agent, room)));
      var activity = !hold && memberLine(agent);
      var queued = queuedOf(agent);
      var recoveryLine = agent.pairing === "recovering" && agentRecovery && typeof Portal.formatRecoverySummary === "function"
        ? Portal.formatRecoverySummary(agentRecovery, isServerRunningForRecovery())
        : "";
      var statusSub = recoveryLine
        ? recoveryLine
        : agent.pairing === "unlinked" && agent.unlinked_reason === "stopped"
          ? "Stopped"
          : agent.pairing === "unlinked" && agent.unlinked_reason === "paused"
            ? "Paused"
            : agent.pairing === "unlinked" && agent.unlinked_reason === "blocked" && agentRecovery && typeof Portal.formatRecoverySummary === "function"
              ? Portal.formatRecoverySummary(agentRecovery, isServerRunningForRecovery())
              : state === "lost"
                ? (stalledRestartLine(agent) || "Disconnected")
                : hold
                  ? (memberLine(agent) || memberOrbStateText(agent, state))
                  : (activity || memberOrbStateText(agent, state));
      if (holder && holder.id === agent.id && state !== "stick") {
        statusSub = statusSub + " · holds stick";
      }
      if (queued) statusSub = statusSub + " · " + queuedText(queued);
      if (!hold && agent.last_turn_error_label) {
        statusSub = statusSub + " · last turn failed: " + str(agent.last_turn_error_label);
      }
      if (agent.auto_interrupt_stalled || (rowWorker && rowWorker.auto_interrupt_stalled)) {
        statusSub = statusSub + " · auto-interrupt";
      }
      nameCol.appendChild(el("span", "row-state is-" + state, statusSub));
      left.appendChild(nameCol);
      row.appendChild(left);
      row.addEventListener("click", function () { selectMember(agent.id); });
      var target = { kind: "member", room: room.id, id: agent.id, label: Portal.memberLabel(agent, room) };
      wireManagement(row, target);
      var line = el("div", "management-member" + (ui.memberId === agent.id ? " is-selected" : ""));
      if (agent.pairing) line.setAttribute("data-pairing", str(agent.pairing));
      if (agent.unlinked_reason) line.setAttribute("data-unlinked-reason", str(agent.unlinked_reason));
      if (agentRecovery) applyRecoveryAttrs(line, agentRecovery);
      line.appendChild(row);
      var rowControls = el("div", "member-row-tools");
      var rowRoleState = room.roles && room.roles.members ? room.roles.members[agent.id] : null;
      if (rowRoleState) {
        var rowRoleKey = "row-role:" + room.id + ":" + agent.id;
        var rowRoleShort = shortRoleSummary(room, rowRoleState.effective);
        var rowRoleFull = fullRoleText(room, rowRoleState.effective);
        var rowRoleBtn = el("button", "pill-btn member-row-role-btn", rowRoleShort + " ▾");
        rowRoleBtn.type = "button";
        rowRoleBtn.title = Portal.memberLabel(agent, room) + " · Edit roles · " + rowRoleFull;
        rowRoleBtn.setAttribute("aria-label", Portal.memberLabel(agent, room) + " roles in " + str(room.name) + ": " + rowRoleFull);
        rowRoleBtn.setAttribute("aria-haspopup", "dialog");
        rowRoleBtn.setAttribute("aria-expanded", Boolean(ui.rolePopover && ui.rolePopover.roomId === room.id && ui.rolePopover.agentId === agent.id && ui.rolePopover.openerKey === rowRoleKey) ? "true" : "false");
        keep(rowRoleBtn, rowRoleKey);
        rowRoleBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        rowRoleBtn.addEventListener("keydown", function (event) {
          if (event && (event.key === "Enter" || event.key === " ") && typeof event.stopPropagation === "function") {
            event.stopPropagation();
          }
        });
        rowRoleBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          openRolePopover({ roomId: room.id, agentId: agent.id, openerKey: rowRoleKey });
        });
        rowControls.appendChild(rowRoleBtn);
      }
      var rowWorkerId = workerIdOfAgent(agent);
      if (rowWorkerId) {
        var rowModelInfo = compactModelSummary(agent.model || null, Portal.memberLabel(agent, room), rowWorkerId);
        var rowModelKey = "row-model:worker:" + rowWorkerId;
        var rowModelBtn = el("button", "pill-btn member-row-model-btn" +
          (rowModelInfo.isPending ? " is-pending" : "") +
          (rowModelInfo.isFailed ? " is-failed" : "") +
          (rowModelInfo.isUnknown ? " is-unknown" : "") +
          (rowModelInfo.isUnsupported ? " is-unsupported" : ""), rowModelInfo.text);
        rowModelBtn.type = "button";
        rowModelBtn.title = rowModelInfo.title;
        rowModelBtn.setAttribute("aria-label", rowModelInfo.ariaLabel);
        rowModelBtn.setAttribute("aria-haspopup", "dialog");
        rowModelBtn.setAttribute("aria-expanded", Boolean(ui.modelPopover && ui.modelPopover.workerId === rowWorkerId && ui.modelPopover.openerKey === rowModelKey) ? "true" : "false");
        keep(rowModelBtn, rowModelKey);
        rowModelBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        rowModelBtn.addEventListener("keydown", function (event) {
          if (event && (event.key === "Enter" || event.key === " ") && typeof event.stopPropagation === "function") {
            event.stopPropagation();
          }
        });
        rowModelBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          openModelPopover({ workerId: rowWorkerId, roomId: room.id, openerKey: rowModelKey });
        });
        rowControls.appendChild(rowModelBtn);
      } else {
        rowControls.appendChild(el("span", "row-model-unavail", memberPairingLabel(agent)));
      }
      var trigger = managementTrigger(target);
      if (trigger) rowControls.appendChild(trigger);
      line.appendChild(rowControls);
      section.appendChild(line);
    });
    if (mgmtWorkers.length > 0) {
      var groupsOrder = [
        { key: "recovering", heading: "Recovering workers" },
        { key: "blocked", heading: "Blocked workers" },
        { key: "stopped", heading: "Stopped workers" },
        { key: "paused", heading: "Paused workers" },
        { key: "unknown", heading: "Worker status unknown" },
        { key: "unlinked", heading: "Unlinked workers" }
      ];
      var grouped = new Map();
      mgmtWorkers.forEach(function (worker) {
        var bucket = managementWorkerBucket(worker);
        if (!grouped.has(bucket)) grouped.set(bucket, []);
        grouped.get(bucket).push(worker);
      });
      groupsOrder.forEach(function (grp) {
        var items = grouped.get(grp.key);
        if (!items || !items.length) return;
        section.appendChild(el("div", "unlinked-workers-label", grp.heading));
        items.forEach(function (worker) {
          var line = el("div", "management-member is-unlinked-worker" +
            (worker.desired === "stopped" ? " is-stopped" : "") +
            (grp.key === "recovering" ? " is-recovering-worker" : ""));
          line.setAttribute("data-worker-id", str(worker.id));
          line.setAttribute("data-worker-category", grp.key);
          if (worker.recovery) applyRecoveryAttrs(line, worker.recovery);
          var info = el("div", "row-left");
          info.appendChild(harnessMark({ harness: worker.harness || "" }));
          var col = el("span", "row-name-col");
          col.appendChild(el("span", "row-name", str(worker.id)));
          col.appendChild(el("span", "row-state", unlinkedWorkerLabel(worker) + (worker.auto_interrupt_stalled ? " · auto-interrupt" : "")));
          info.appendChild(col);
          line.appendChild(info);
          var target = { kind: "worker", room: room.id, id: worker.id, label: worker.id };
          wireManagement(line, target);
          var trigger = managementTrigger(target);
          if (trigger) line.appendChild(trigger);
          section.appendChild(line);
        });
      });
    }
    return section;
  }

  function roomNoticesSplit(room) {
    var actionable = [];
    var informational = [];
    if (!room) return { actionable: actionable, informational: informational };
    list(data.needs).forEach(function (need) {
      if (!need || need.room_id !== room.id) return;
      if (need.informational) informational.push(need);
      else actionable.push(need);
    });
    return { actionable: actionable, informational: informational };
  }

  function roomAllOpenGoals(room) {
    if (!room) return [];
    var items = [];
    list(data.shared_goals).forEach(function (goal) {
      if (goal && goal.status === "open" && list(goal.rooms).indexOf(room.id) >= 0) {
        items.push({ key: "shared:" + str(goal.id), kind: "shared", goal: goal });
      }
    });
    list(room.goals).forEach(function (goal) {
      if (goal && goal.status === "open") {
        items.push({ key: "local:" + str(goal.id), kind: "local", goal: goal });
      }
    });
    return items;
  }

  function roomOpenGoalCount(room) {
    return roomAllOpenGoals(room).length;
  }

  function badgeKeyForPanel(panel) {
    if (panel === "goals") return "tab-goals";
    if (panel === "needs") return "tab-notices";
    if (panel === "members") return "tab-members";
    return null;
  }

  function clearNoticesScopedState() {
    if (ui.dockAnswer && ui.dockAnswer.surface === "notices") ui.dockAnswer = null;
    if (ui.dockConfirm && ui.dockConfirm.surface === "notices") ui.dockConfirm = null;
  }

  function hideRoomPanel(restoreFocus) {
    var prev = ui.roomPanel;
    if (!prev) return false;
    ui.roomPanel = null;
    ui.selectedGoalKey = null;
    ui.showRoster = false;
    ui.field = null;
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    if (!ui.visit) clearNoticesScopedState();
    else {
      if (ui.dockConfirm && ui.dockConfirm.surface === "notices") ui.dockConfirm = null;
    }
    render();
    if (restoreFocus) {
      var targetKey = badgeKeyForPanel(prev);
      if (targetKey) focusKey(targetKey);
    }
    return true;
  }

  function toggleRoomPanel(panel) {
    if (ui.roomPanel === panel) {
      hideRoomPanel(true);
      return;
    }
    if (panel !== "needs") {
      if (!ui.visit) clearNoticesScopedState();
      else if (ui.dockConfirm && ui.dockConfirm.surface === "notices") ui.dockConfirm = null;
    }
    ui.roomPanel = panel;
    ui.selectedGoalKey = null;
    ui.goalListScroll = 0;
    ui.field = null;
    ui.inviteRoom = null;
    ui.inviteOpener = null;
    ui.showRoster = panel === "members";
    render();
    var targetKey = badgeKeyForPanel(panel);
    if (targetKey) focusKey(targetKey);
  }

  function backToGoalList() {
    var prevKey = ui.selectedGoalKey;
    if (!prevKey) return false;
    ui.selectedGoalKey = null;
    ui.field = null;
    render();
    if (ui.roomFlyListEl) ui.roomFlyListEl.scrollTop = ui.goalListScroll || 0;
    if (!focusKey("goal-row:" + prevKey)) focusKey("tab-goals");
    return true;
  }

  function svgBadgeIcon(kind) {
    var d = kind === "goals"
      ? "M5 21V4m0 1Q10 1 13 5T21 4V14Q17 17 13 14T5 14"
      : kind === "needs"
        ? "M3 17h18l-2-3v-4a7 7 0 0 0-14 0v4zM10 20q2 3 4 0"
        : kind === "members"
          ? "M3 20v-2a6 5 0 0 1 12 0v2M5 7a4 4 0 1 0 8 0 4 4 0 0 0-8 0M16 4q6 4 0 8M17 14q5 1 4 6"
          : kind === "right"
            ? "M9 6l6 6-6 6"
            : kind === "back"
              ? "M10 6l-6 6 6 6M4 12h16"
              : "M5 15l7-7 7 7";
    var svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: d }));
    return svg;
  }

  function renderGoalDetail(room, entry) {
    var wrap = el("div", "room-goal-detail");
    var goal = entry.goal;
    var meta = el("div", "room-goal-detail-meta");
    if (entry.kind === "shared") {
      meta.appendChild(el("span", "gid is-shared", "Shared" + (goal.set ? " · " + goal.set : "")));
      if (typeof goal.total_goals === "number") {
        meta.appendChild(el("span", null, (goal.closed_goals || 0) + "/" + goal.total_goals + " closed"));
      }
    } else {
      meta.appendChild(el("span", "gid", str(goal.id)));
      if (goal.needs_reconfirm) meta.appendChild(el("span", null, "reconfirm"));
    }
    wrap.appendChild(meta);
    wrap.appendChild(el("h3", "room-goal-detail-title", str(goal.title)));
    if (goal.done_when) {
      var details = doc.createElement("details");
      details.className = "goal-criteria";
      var criteriaKey = room.id + "|" + entry.key;
      if (ui.goalCriteriaOpen.has(criteriaKey)) details.open = true;
      var summary = el("summary", null, "Done when");
      keep(summary, "goal-criteria:" + entry.key);
      details.appendChild(summary);
      details.appendChild(el("p", "goal-criteria-body", str(goal.done_when)));
      details.addEventListener("toggle", function () {
        if (details.open) ui.goalCriteriaOpen.add(criteriaKey);
        else ui.goalCriteriaOpen.delete(criteriaKey);
      });
      wrap.appendChild(details);
    }
    if (entry.kind === "local") {
      goalActions(room, goal, wrap);
    }
    return wrap;
  }

  function buildGoalsFly(room, subhead, listEl) {
    var all = roomAllOpenGoals(room);
    if (!all.length) {
      ui.selectedGoalKey = null;
      if (ui.field && ui.field.indexOf("goal:") === 0) ui.field = null;
      listEl.appendChild(emptyNote("No open goals in this room."));
      return "empty";
    }
    var selected = ui.selectedGoalKey
      ? all.find(function (entry) { return entry.key === ui.selectedGoalKey; }) || null
      : null;
    if (ui.selectedGoalKey && !selected) {
      ui.selectedGoalKey = null;
      if (ui.field && ui.field.indexOf("goal:") === 0) ui.field = null;
    }
    var activeEntry = selected || (all.length === 1 ? all[0] : null);
    if (activeEntry) {
      if (!selected) ui.selectedGoalKey = activeEntry.key;
      var expectedField = activeEntry.kind === "local" ? "goal:" + activeEntry.goal.id : null;
      if (ui.field && ui.field.indexOf("goal:") === 0 && ui.field !== expectedField) {
        ui.field = null;
      }
      if (all.length > 1) {
        subhead.hidden = false;
        var back = el("button", "room-fly-back");
        back.type = "button";
        back.appendChild(svgBadgeIcon("back"));
        back.appendChild(el("span", null, "All goals"));
        keep(back, "goal-back");
        back.addEventListener("click", function () { backToGoalList(); });
        subhead.appendChild(back);
      }
      listEl.appendChild(renderGoalDetail(room, activeEntry));
      return "detail:" + activeEntry.key;
    }
    if (ui.field && ui.field.indexOf("goal:") === 0) ui.field = null;
    all.forEach(function (entry) {
      var row = el("button", "room-goal-row");
      row.type = "button";
      keep(row, "goal-row:" + entry.key);
      if (entry.kind === "shared") {
        row.appendChild(el("span", "gid is-shared", "Shared"));
        row.appendChild(el("span", "goal-row-title", str(entry.goal.title)));
        if (typeof entry.goal.total_goals === "number") {
          row.appendChild(el("span", "goal-row-meta", (entry.goal.closed_goals || 0) + "/" + entry.goal.total_goals));
        }
      } else {
        row.appendChild(el("span", "gid", str(entry.goal.id)));
        row.appendChild(el("span", "goal-row-title", str(entry.goal.title)));
        if (entry.goal.needs_reconfirm) row.appendChild(el("span", "goal-row-meta", "reconfirm"));
      }
      var chev = svgBadgeIcon("right");
      chev.setAttribute("class", "goal-row-chevron");
      row.appendChild(chev);
      row.addEventListener("click", function () {
        ui.goalListScroll = listEl.scrollTop || 0;
        ui.selectedGoalKey = entry.key;
        ui.field = null;
        render();
        if (!focusKey("goal-back")) focusKey("goal-criteria:" + entry.key);
      });
      listEl.appendChild(row);
    });
    return "list";
  }

  function renderNoticeItem(room, need, index) {
    var kind = NEED_KINDS[need.kind] || UNKNOWN_NEED;
    var item = el("li", "need is-" + kind.cls + (need.informational ? " is-informational" : ""));
    item.setAttribute("data-need", String(index));
    keep(item, "room-notice-row:" + need.id);
    var blocker = dockBlocker(need, room);
    var summary = Portal.needText(need, data);
    if (blocker) item.appendChild(blockerMetaLine(room, blocker, false));
    var row = el("div", "need-summary");
    var glyph = svgEl("svg", { "class": "need-glyph", "viewBox": "0 0 16 16", "role": "img", "aria-label": kind.tag });
    glyph.appendChild(svgEl("path", { d: kind.path }));
    row.appendChild(glyph);
    var caption = el("span", "need-caption");
    var heldCommand = splitHeldDeliveryCommand(need, summary);
    if (blocker) {
      caption.appendChild(el("span", "need-text need-headline", str(blocker.title) || summary));
    } else if (heldCommand) {
      if (heldCommand.before) caption.appendChild(el("span", "need-text", heldCommand.before));
      var commandChip = el("code", "need-cmd", heldCommand.command);
      commandChip.title = heldCommand.command;
      caption.appendChild(commandChip);
      if (heldCommand.after) caption.appendChild(el("span", "need-text", heldCommand.after));
    } else {
      caption.appendChild(el("span", "need-text", summary));
    }
    row.appendChild(caption);
    item.appendChild(row);
    var heldWorker = need.kind === "held_worker" ? data.workers.get(need.subject_id) || null : null;
    if (heldWorker && str(heldWorker.remedy)) item.title = str(heldWorker.remedy);
    var fieldKey = blocker ? need.id : null;
    var answering = blocker && ui.dockAnswer?.key === fieldKey && ui.dockAnswer.surface === "notices" && actionAvailable("blocker.answer");
    var confirming = ui.dockConfirm && ui.dockConfirm.surface === "notices" && ui.dockConfirm.roomId === room.id && ui.dockConfirm.needId === need.id
      ? ui.dockConfirm
      : null;
    var actions = el("span", "need-actions");
    var destructive = [];
    list(need.actions).forEach(function (name, actionIndex) {
      if (typeof name !== "string" || (name === "blocker.answer" && answering)) return;
      if (confirming && confirming.action === name) return;
      var field = null;
      if (blocker && name === "blocker.answer") {
        field = function () {
          ui.dockConfirm = null;
          ui.dockAnswer = { key: fieldKey, roomId: room.id, needId: need.id, surface: "notices" };
          render();
          focusKey("field:" + fieldKey);
        };
      }
      if (need.subject_id && name === "goal.close") {
        field = function () {
          ui.roomPanel = "goals";
          ui.selectedGoalKey = "local:" + need.subject_id;
          ui.showRoster = false;
          openField("goal", room.id, need.subject_id);
        };
      }
      var args = needArgs(need, name);
      var button;
      if (name === "worker.ack_reminder" && args && actionAvailable(name) && !retryFor(name, args)) {
        button = el("button", "pill-btn" + (actionIndex === 0 ? " is-primary" : ""), actionLabel(name));
        button.type = "button";
        button.setAttribute("data-action", name);
        showIntent(button, name, args, actionLabel(name));
        button.addEventListener("click", function () {
          if (button.disabled || button.isConnected === false) return;
          ui.dockAnswer = null;
          ui.dockConfirm = { needId: need.id, action: name, args: args, surface: "notices", roomId: room.id };
          render();
          focusKey("room-notice-confirm:" + need.id);
        });
      } else {
        var holdReason = need.hold && need.hold.reason;
        var afterSignIn = name === "worker.resume" && (holdReason === "auth_required" || holdReason === "wrong_auth_mode");
        button = actionButton(name, args, actionIndex === 0 && !DESTRUCTIVE_MENU_ACTIONS[name], field, afterSignIn ? "Resume after signing in" : null);
      }
      keep(button, name === "blocker.answer" && fieldKey ? "room-notice-open-" + fieldKey : "room-notice-action:" + need.id + ":" + name);
      if (DESTRUCTIVE_MENU_ACTIONS[name]) {
        button.classList.add("is-destructive");
        destructive.push(button);
      } else actions.appendChild(button);
    });
    destructive.forEach(function (button) { actions.appendChild(button); });
    if (actions.children.length) item.appendChild(actions);
    if (confirming) item.appendChild(dockConfirmBox(need, confirming, "notices"));
    if (blocker) {
      var detail = dockBlockerBody(fieldKey, blocker, summary);
      if (detail) item.appendChild(detail);
      if (answering) item.appendChild(blockerAnswerBox(fieldKey, room.id, blocker.id, "notices"));
    }
    return item;
  }

  function noticesTabBlock(room) {
    var split = roomNoticesSplit(room);
    var section = el("section", "s-block room-notices-pane");
    if (!split.actionable.length && !split.informational.length) {
      section.appendChild(emptyNote("No active notices in this room."));
      return section;
    }
    var idx = 0;
    if (split.actionable.length) {
      var actList = el("ol", "needs-list room-notices-list");
      split.actionable.forEach(function (need) {
        if (need) actList.appendChild(renderNoticeItem(room, need, idx++));
      });
      section.appendChild(actList);
    }
    if (split.informational.length) {
      if (split.actionable.length) {
        section.appendChild(el("div", "room-fly-section-label", "Informational"));
      }
      var infoList = el("ol", "needs-list room-notices-list is-informational-list");
      split.informational.forEach(function (need) {
        if (need) infoList.appendChild(renderNoticeItem(room, need, idx++));
      });
      section.appendChild(infoList);
    }
    return section;
  }

  /** Keep (after a restart) and close, with the closing outcome and evidence written inline. */
  function goalActions(room, goal, card) {
    var fieldKey = "goal:" + goal.id;
    var actions = el("div", "alert-actions");
    if (goal.needs_reconfirm) actions.appendChild(actionButton("goal.confirm", goalConfirmArgs(room.id, goal.id), true));
    var close = actionButton("goal.close", null, false, function () { openField("goal", room.id, goal.id); }, "Resolve…");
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

  // ── Message text ──────────────────────────────────────────────────────
  // The shared client parses a message into a tree; these build elements from it. Text reaches the
  // page only through text nodes and attributes set here, so nothing a member writes runs or loads.
  function textNode(value) {
    return typeof doc.createTextNode === "function" ? doc.createTextNode(String(value)) : el("span", null, value);
  }

  /**
   * `links` numbers the links of one message, so each keeps its own key across redraws: a stream frame
   * rebuilds the conversation, and the link that had the focus is found again by thread, message and place.
   */
  function inlineInto(parent, parts, room, links) {
    list(parts).forEach(function (part) {
      if (!part) return;
      if (part.t === "text") parent.appendChild(textNode(str(part.v)));
      else if (part.t === "br") parent.appendChild(el("br"));
      else if (part.t === "code") parent.appendChild(el("code", "md-code", str(part.v)));
      else if (part.t === "b" || part.t === "i") inlineInto(parent.appendChild(el(part.t === "b" ? "strong" : "em")), part.c, room, links);
      else if (part.t === "mention") {
        // A mention takes the colour of the member it names here. One that names nobody stays plain.
        var tone = room ? Portal.mentionTone(str(part.name), room) : "";
        parent.appendChild(tone ? el("span", "msg-mention tone-" + tone, str(part.v)) : textNode(str(part.v)));
      } else if (part.t === "link") {
        var href = Portal.safeLinkHref(part.href);
        if (!href) { inlineInto(parent, part.c, room, links); return; }
        var link = el("a", "md-link");
        link.setAttribute("href", href);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
        if (links && links.key) keep(link, links.key + ":" + links.count++);
        inlineInto(link, part.c, room, links);
        parent.appendChild(link);
      }
    });
  }

  function readerButton(label, key, run) {
    var button = el("button", "reader-button", label);
    button.type = "button";
    if (key) keep(button, key);
    button.addEventListener("click", run);
    return button;
  }

  /** `value` is the text, or a function that fetches it. */
  function copyButton(value, key, label) {
    var button = readerButton("Copy", key, async function () {
      try {
        await navigator.clipboard.writeText(typeof value === "function" ? await value() : value);
        button.textContent = "Copied";
      } catch (error) {
        button.textContent = "Copy failed";
      }
    });
    button.setAttribute("aria-label", label);
    return button;
  }

  var openSnippet = null;

  function codeLine(value, diff) {
    var tone = diff && value.startsWith("+") ? " plus" : diff && value.startsWith("-") ? " minus" : "";
    return el("span", "code-line" + tone, value);
  }

  // A native modal keeps keyboard navigation inside the reader. Only materialize
  // one page of the block, even when searching the entire original snippet.
  function inspectCode(lines, language, diff, key) {
    var dialog = el("dialog", "snippet");
    dialog.setAttribute("aria-label", language + " · " + lines.length + " lines");
    var bar = el("div", "reader-bar");
    var find = el("input", "snippet-find");
    find.type = "search";
    find.placeholder = "Find in block";
    find.setAttribute("aria-label", find.placeholder);
    var count = el("span", "snippet-count");
    count.setAttribute("role", "status");
    var pre = el("pre", "snippet-lines");
    pre.setAttribute("tabindex", "0");
    var page = 0, size = 200, hits = [], hit = -1;
    var range = el("span", "snippet-count");
    var back = readerButton("Previous", null, function () { page--; draw(); });
    var next = readerButton("Next", null, function () { page++; draw(); });
    var prevHit = readerButton("↑", null, function () { visit(-1); });
    var nextHit = readerButton("↓", null, function () { visit(1); });
    prevHit.setAttribute("aria-label", "Previous matching line");
    nextHit.setAttribute("aria-label", "Next matching line");
    function draw() {
      var start = page * size;
      var end = Math.min(start + size, lines.length);
      back.disabled = !page;
      next.disabled = end === lines.length;
      range.textContent = (start + 1) + "–" + end + " of " + lines.length;
      pre.textContent = "";
      for (var i = start; i < end; i++) {
        var line = codeLine(lines[i], diff);
        line.setAttribute("data-line", String(i + 1));
        if (hits[hit] === i) line.classList.add("match");
        pre.appendChild(line);
      }
      pre.scrollTop = 0;
      pre.querySelector(".match")?.scrollIntoView({ block: "center" });
    }
    function visit(delta) {
      prevHit.disabled = nextHit.disabled = !hits.length;
      if (hits.length) {
        hit = (hit + delta + hits.length) % hits.length;
        page = Math.floor(hits[hit] / size);
      }
      count.textContent = !find.value ? "" : hits.length ? (hit + 1) + "/" + hits.length : "No matches";
      draw();
    }
    find.addEventListener("input", function () {
      var needle = find.value.toLowerCase();
      hits = [];
      hit = -1;
      if (needle) lines.forEach(function (row, i) { if (row.toLowerCase().includes(needle)) hits.push(i); });
      visit(1);
    });
    find.addEventListener("keydown", function (event) {
      if (event.key === "Enter") { event.preventDefault(); visit(event.shiftKey ? -1 : 1); }
    });
    var wrap = readerButton("Wrap", null, function () {
      wrap.setAttribute("aria-pressed", String(pre.classList.toggle("wrap")));
    });
    // Prose often comes as one long line per paragraph.
    wrap.setAttribute("aria-pressed", String(pre.classList.toggle("wrap", language === "Message")));
    var close = readerButton("Close", null, function () { dialog.close(); });
    bar.append(el("strong", null, language), wrap, copyButton(lines.join("\n"), null, "Copy block"), close);
    var search = el("div", "reader-bar");
    search.append(find, count, prevHit, nextHit);
    var footer = el("div", "reader-bar");
    footer.append(back, range, next);
    dialog.append(bar, search, pre, footer);
    openSnippet = { dialog: dialog, view: composeView() };
    dialog.addEventListener("keydown", function (event) {
      if (event && event.key === "Escape") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        if (typeof event.stopPropagation === "function") event.stopPropagation();
        dialog.close();
        return;
      }
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
    dialog.addEventListener("close", function () {
      dialog.remove();
      if (openSnippet?.dialog === dialog) { openSnippet = null; focusKey(key); }
    });
    doc.body.appendChild(dialog);
    dialog.showModal();
    visit(1);
    find.focus();
  }

  function codePreview(block, key) {
    var lines = block.text.split("\n");
    var language = block.lang || "Code";
    var diff = /^(diff|patch)$/i.test(language);
    var box = el("div", "code-preview");
    var bar = el("div", "reader-bar");
    bar.appendChild(el("span", "code-language", language));
    bar.appendChild(copyButton(block.text, key + ":copy", "Copy block"));
    bar.appendChild(readerButton(lines.length > 5 ? "View all " + lines.length + " lines" : "Expand", key,
      function () { inspectCode(lines, language, diff, key); }));
    box.appendChild(bar);
    var pre = keep(el("pre", "md-pre"), key + ":preview");
    var code = el("code");
    lines.slice(0, 5).forEach(function (line, i) {
      if (i) code.appendChild(textNode("\n"));
      code.appendChild(codeLine(line, diff));
    });
    pre.appendChild(code);
    box.appendChild(pre);
    return box;
  }

  function messageTable(rows, room, links) {
    var scroller = el("div", "reader-table");
    scroller.setAttribute("tabindex", "0");
    var table = el("table");
    rows.forEach(function (cells, index) {
      var row = el("tr");
      cells.forEach(function (parts) {
        var cell = el(index ? "td" : "th");
        inlineInto(cell, parts, room, links);
        row.appendChild(cell);
      });
      table.appendChild(row);
    });
    scroller.appendChild(table);
    return scroller;
  }

  function messageBody(text, room, linkKey) {
    var body = el("div", "msg-body");
    var links = { key: linkKey || "", count: 0 };
    Portal.markdown(text, { tables: true }).forEach(function (block, index) {
      if (block.type === "code") {
        body.appendChild(codePreview(block, linkKey + ":block:" + index));
      } else if (block.type === "table") {
        body.appendChild(keep(messageTable(block.rows, room, links), linkKey + ":table:" + index));
      } else if (block.type === "ul" || block.type === "ol") {
        var listEl = el(block.type, "md-list");
        if (block.start) listEl.setAttribute("start", String(block.start));
        list(block.items).forEach(function (item) {
          var row = el("li", item.depth ? "md-d" + item.depth : null);
          inlineInto(row, item.inline, room, links);
          listEl.appendChild(row);
        });
        body.appendChild(listEl);
      } else {
        // A heading in a message is a bold line, not a heading of the page.
        var line = el(block.type === "quote" ? "blockquote" : "p",
          block.type === "h" ? "md-h" + (block.level <= 2 ? " md-h-major" : "") : block.type === "quote" ? "md-quote" : "md-p");
        inlineInto(line, block.inline, room, links);
        body.appendChild(line);
      }
    });
    return body;
  }

  /** A message and its Copy button. A long one arrives cut; its full text opens in the reader. */
  function messageParts(kind, id, message, room, linkKey) {
    var text = str(message.body);
    var full = message.body_truncated ? function () { return portal.fullMessage(kind, id, message.seq); } : null;
    var copy = copyButton(full || text, "copy:" + (kind === "keepers" ? "keeper:" : "") + id + ":" + message.seq, "Copy message");
    var body = messageBody(text, room, linkKey);
    if (full) {
      var key = "full:" + kind + ":" + id + ":" + message.seq;
      var label = "Show all " + Portal.sizeLabel(message.body_bytes);
      var open = readerButton(label, key, async function () {
        open.disabled = true;
        open.textContent = "Loading…";
        try {
          var lines = (await full()).split("\n");
          open.textContent = label;
          inspectCode(lines, "Message", false, key);
        } catch (error) {
          open.textContent = "Could not load it. Try again";
        }
        open.disabled = false;
      });
      body.appendChild(open);
    }
    return { copy: copy, body: body };
  }

  /** A message row tinted for its sender. The operator's own keeps its filled look instead of a colour bar. */
  function messageRow(from, extra) {
    var mine = from.indexOf("human:") === 0;
    var tone = from ? Portal.senderTone(from) : "";
    return el("div", "msg" + (extra ? " " + extra : "") + (mine ? " is-human" : "") + (tone ? " tone-" + tone : ""));
  }

  function isInlineRoomComposeSend(entry) {
    return Boolean(entry && entry.name === "room.message" && entry.roomId);
  }

  function reconcileRoomComposeSends(roomId, extraMessages) {
    if (!roomId || !ui.composeSends.length) return;
    var msgs = list(data.messages.get(roomId));
    var serverSeqs = new Set();
    var serverReqIds = new Set();
    var scan = function (arr) {
      for (var i = 0; i < arr.length; i++) {
        var m = arr[i];
        if (!m) continue;
        if (typeof m.seq === "number") serverSeqs.add(m.seq);
        var cid = str(m.client_request_id);
        if (cid) serverReqIds.add(cid);
      }
    };
    scan(msgs);
    if (Array.isArray(extraMessages) && extraMessages.length) scan(extraMessages);
    if (!serverSeqs.size && !serverReqIds.size) return;
    ui.composeSends = ui.composeSends.filter(function (entry) {
      if (!isInlineRoomComposeSend(entry) || entry.roomId !== roomId) return true;
      if (typeof entry.confirmedSeq === "number" && serverSeqs.has(entry.confirmedSeq)) return false;
      var corrId = entry.correlationId || entry.requestId;
      if (corrId && serverReqIds.has(corrId)) return false;
      return true;
    });
  }

  function buildComposeDeliveryActions(entry, view) {
    var actions = el("div", "compose-delivery-actions");
    var capturedStatus = entry.status;
    var capturedReqId = entry.requestId;
    if (capturedStatus === "unconfirmed" && capturedReqId) {
      var retryBtn = el("button", "pill-btn is-primary", "Try again");
      retryBtn.type = "button";
      keep(retryBtn, "compose-retry:" + entry.sendId);
      retryBtn.addEventListener("click", function () {
        if (!canActivateComposeDeliveryButton(retryBtn, entry, view, capturedStatus, capturedReqId)) return;
        runComposeSend(entry, capturedReqId);
      });
      actions.appendChild(retryBtn);
    } else if (capturedStatus === "failed") {
      var resendBtn = el("button", "pill-btn is-primary", "Retry");
      resendBtn.type = "button";
      keep(resendBtn, "compose-retry:" + entry.sendId);
      resendBtn.addEventListener("click", function () {
        if (!canActivateComposeDeliveryButton(resendBtn, entry, view, capturedStatus, null)) return;
        runComposeSend(entry, null);
      });
      actions.appendChild(resendBtn);
    }
    var restoreBtn = el("button", "pill-btn", "Restore");
    restoreBtn.type = "button";
    var draftOccupied = currentDraftTextForKey(entry.draftKey).length > 0;
    restoreBtn.disabled = draftOccupied;
    if (draftOccupied) {
      restoreBtn.title = "Clear current draft before restoring";
      restoreBtn.setAttribute("aria-label", "Restore disabled while composer has text");
    }
    keep(restoreBtn, "compose-restore:" + entry.sendId);
    restoreBtn.addEventListener("click", function () {
      if (!canActivateComposeDeliveryButton(restoreBtn, entry, view, capturedStatus, capturedReqId)) return;
      if (!restoreComposeSendDraft(entry)) return;
      removeComposeSend(entry.sendId);
      render();
      if (composeBody && typeof composeBody.focus === "function") composeBody.focus();
    });
    actions.appendChild(restoreBtn);
    var dismissBtn = el("button", "pill-btn", "Dismiss");
    dismissBtn.type = "button";
    keep(dismissBtn, "compose-dismiss:" + entry.sendId);
    dismissBtn.addEventListener("click", function () {
      if (!canActivateComposeDeliveryButton(dismissBtn, entry, view, capturedStatus, capturedReqId)) return;
      removeComposeSend(entry.sendId);
      render();
    });
    actions.appendChild(dismissBtn);
    return actions;
  }

  // A message on its way shows no more than the portal will show once it is stored.
  var PENDING_PREVIEW = 4096;

  function inlinePendingRoomMessageRow(room, entry) {
    var from = str(data.operator || "human:operator");
    var bubble = messageRow(from);
    bubble.classList.add("is-compose-pending", "is-" + entry.status);
    keep(bubble, "compose-delivery:" + entry.sendId);
    var meta = el("div", "msg-meta");
    var who = el("span", "msg-from");
    var to = str(entry.args && entry.args.to_agent_id);
    var toList = Array.isArray(entry.args && entry.args.to_agent_ids) ? entry.args.to_agent_ids : [];
    var toLabel = to
      ? Portal.memberLabel(to, room)
      : toList.length
        ? toList.map(function (id) { return Portal.memberLabel(id, room); }).join(", ")
        : "";
    labelled(who, Portal.memberLabel(from, room) + (toLabel ? " → " + toLabel : ""),
      [from, toLabel].filter(Boolean).join(" → "));
    meta.appendChild(who);
    if (entry.status !== "sent") {
      var badgeText = entry.status === "sending" ? "Sending…"
        : entry.status === "unconfirmed" ? "Delivery unconfirmed"
        : entry.status === "expired" ? "Check conversation"
        : "Not sent";
      meta.appendChild(el("span", "compose-delivery-badge is-" + entry.status, badgeText));
    }
    bubble.appendChild(meta);
    var sending = str((entry.args && entry.args.body) || entry.rawText);
    bubble.appendChild(messageBody(sending.length > PENDING_PREVIEW ? sending.slice(0, PENDING_PREVIEW) + "…" : sending, room, ""));
    if (entry.reason && entry.status !== "sent") {
      bubble.appendChild(el("div", "compose-delivery-reason", entry.reason));
    }
    if (entry.status !== "sending" && entry.status !== "sent") {
      bubble.appendChild(buildComposeDeliveryActions(entry, entry.view));
    }
    return bubble;
  }

  function messagesBlock(room, recent) {
    reconcileRoomComposeSends(room.id, recent);
    var pendingForRoom = ui.composeSends.filter(function (entry) {
      return isInlineRoomComposeSend(entry) && entry.roomId === room.id;
    });
    var section = el("div", "room-messages");
    section.setAttribute("role", "region");
    section.setAttribute("aria-label", "Conversation");
    section.setAttribute("tabindex", "0");
    keep(section, "room-messages");
    var error = ui.messageErrors.get(room.id);
    if (error) section.appendChild(el("p", "reason", "Could not load messages: " + error));
    if (!recent.length && !pendingForRoom.length) {
      section.appendChild(emptyNote(ui.messagesLoaded.has(room.id) || error ? "No messages yet." : "Loading messages…"));
      return section;
    }
    recent.forEach(function (message) {
      var from = str(message.from);
      var bubble = messageRow(from);
      if (typeof message.seq === "number") bubble.setAttribute("data-message-seq", String(message.seq));
      var meta = el("div", "msg-meta");
      var who = el("span", "msg-from");
      var to = str(message.to);
      labelled(who, (from ? Portal.memberLabel(from, room) : "system") + (to ? " → " + Portal.memberLabel(to, room) : ""),
        [from, to].filter(Boolean).join(" → "));
      meta.appendChild(who);
      meta.appendChild(el("span", "msg-time", clock(message.at)));
      var parts = messageParts("rooms", room.id, message, room,
        typeof message.seq === "number" ? "msg-link:room:" + room.id + ":" + message.seq : "");
      meta.appendChild(parts.copy);
      bubble.appendChild(meta);
      bubble.appendChild(parts.body);
      section.appendChild(bubble);
    });
    pendingForRoom.forEach(function (entry) {
      section.appendChild(inlinePendingRoomMessageRow(room, entry));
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
    // Narrowing the sheet wraps messages. Widening it can also clamp scrollTop
    // down even as the viewport shrinks. Reflow alone must not pause Follow.
    if (thread.roomId && !thread.paused && !thread.end && !thread.pageTop &&
        (node.clientWidth !== thread.readerWidth || node.scrollTop >= thread.scroll - 2)) return { pinned: true };
    var top = node.getBoundingClientRect?.().top;
    var anchor = typeof top === "number" ? Array.from(node.children).find(function (row) {
      return row.hasAttribute?.("data-message-seq") && row.getBoundingClientRect().bottom > top;
    }) : null;
    return { pinned: false, top: node.scrollTop, seq: anchor?.getAttribute("data-message-seq"),
      offset: anchor ? anchor.getBoundingClientRect().top - top : 0 };
  }

  // Keep offsets only for public rooms. A private thread is discarded on exit.
  var readingPositions = new Map();

  function saveReadingPosition(thread, preCapturedPos) {
    if (!thread?.roomId || !thread.node) return;
    var position = preCapturedPos || threadPosition(thread);
    readingPositions.delete(thread.roomId);
    if (thread.paused || thread.end || !position.pinned) {
      readingPositions.set(thread.roomId, {
        position: position, end: thread.end || thread.last, seen: thread.seen
      });
      if (readingPositions.size > 32) readingPositions.delete(readingPositions.keys().next().value);
    }
  }

  // A paused page owns its last sequence. New arrivals never evict the row
  // being read. Only an explicit jump or a scroll to the live end follows.
  function renderThread(room, alias, harness, position) {
    var kind = room ? "rooms" : "keepers";
    var id = room ? room.id : alias;
    var view = composeView();
    var thread = ui.roomThread;
    var currentEpoch = ui.roomOpenEpoch || 0;
    if (thread?.view !== view || (room && thread.openEpoch !== currentEpoch)) {
      thread = ui.roomThread = { view: view, roomId: room?.id, openEpoch: currentEpoch, seen: 0, node: null };
      // G59: ordinary saved reading positions are evicted on fresh open/reopen;
      // only an explicit targeted Back (ui.returnPosition) restores a paused position.
      if (room) readingPositions.delete(id);
      if (ui.returnPosition && !ui.returnPosition.pinned) {
        position = ui.returnPosition;
        thread.paused = true;
      } else if (room) {
        position = { pinned: true, top: 0 };
        thread.paused = false;
        thread.end = null;
        thread.jump = true;
      }
    }
    function rows() { return room ? portal.messages(id) : portal.keeperMessages(id); }
    var all = rows();
    if (thread.paused && !thread.end && all.length) thread.end = all[all.length - 1].seq;
    var newest = all[all.length - 1]?.seq || 0;
    if (thread.jump) {
      thread.paused = false;
      thread.end = null;
    } else if (!position.pinned && !thread.end) thread.end = thread.last;
    if (thread.pageTop) position = { pinned: false, top: 0 };
    var stop = thread.end ? all.findIndex(function (row) { return row.seq === thread.end; }) + 1 : all.length;
    if (!stop) stop = all.length;
    var start = Math.max(0, stop - 50);
    var page = all.slice(start, stop);
    thread.last = page[page.length - 1]?.seq || 0;
    var wrapper = el("div", "room-thread" + (room ? "" : " keeper-thread"));
    var bar = el("div", "reader-bar");
    var node = room ? messagesBlock(room, page) : keeperTalkBlock(alias, harness, page);
    var offsets = new Map();
    if (thread.node && !thread.pageTop && !thread.jump) {
      thread.node.querySelectorAll?.(".md-pre, .reader-table").forEach(function (item) {
        if (item.scrollLeft) offsets.set(item.getAttribute("data-key"), item.scrollLeft);
      });
    }
    thread.node = node;
    function showPage(seq) {
      if (thread !== ui.roomThread) return;
      thread.end = seq;
      thread.paused = true;
      thread.pageTop = true;
      render();
      focusKey("room-messages");
    }
    var older = readerButton(thread.loading ? "Loading…" : thread.error ? "Retry older" : "Older", "reader-older", async function () {
      var first = page[0]?.seq;
      if (!first || thread.loading) return;
      thread.paused = true;
      thread.end = thread.last;
      thread.loading = true;
      thread.error = false;
      older.disabled = true;
      older.textContent = "Loading…";
      try {
        if (!start) await portal.loadOlder(kind, id);
        if (ui.roomThread !== thread || thread.end !== page[page.length - 1].seq) return;
        var history = rows();
        var index = history.findIndex(function (row) { return row.seq === first; });
        if (index > 0) { thread.loading = false; showPage(history[index - 1].seq); }
      } catch (error) { thread.error = true; }
      finally { thread.loading = false; scheduleRender(); }
    });
    older.disabled = Boolean(thread.loading || (!start && !portal.hasOlder?.(kind, id)));
    var newer = readerButton("Newer", "reader-newer", function () {
      showPage(all[Math.min(all.length, stop + 50) - 1].seq);
    });
    newer.disabled = stop >= all.length;
    var pill, follow, expandBtn, roomHeaderControls = null;
    var followLabel = null;
    if (room) {
      var actStore = sheetHeaderState.actionNodes;
      var nextScope = "room:" + room.id;
      if (sheetHeaderState.scope !== nextScope) {
        clearSheetHeaderState();
        sheetHeaderState.scope = nextScope;
      }
      var pillEntry = actStore.get("room-new-messages");
      if (!pillEntry) {
        var pillBtn = el("button", "reader-button new-messages sheet-follow-btn", "");
        pillBtn.type = "button";
        pillBtn.setAttribute("title", "Jump to latest and resume following");
        pillEntry = { node: pillBtn, onClick: null };
        pillBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "room-new-messages", pillBtn, nextScope)) return;
          if (pillEntry.onClick) pillEntry.onClick();
        });
        actStore.set("room-new-messages", pillEntry);
      }
      pillEntry.onClick = jump;
      pill = pillEntry.node;
      keep(pill, "new-messages");

      var followEntry = actStore.get("room-reader-follow");
      if (!followEntry) {
        var followBtn = el("button", "reader-button sheet-follow-btn", "");
        followBtn.type = "button";
        var followText = el("span", "sheet-control-label", "");
        followBtn.appendChild(followText);
        followEntry = { node: followBtn, label: followText, onClick: null };
        followBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "room-reader-follow", followBtn, nextScope)) return;
          if (followEntry.onClick) followEntry.onClick();
        });
        actStore.set("room-reader-follow", followEntry);
      }
      followEntry.onClick = function () {
        if (thread.end || thread.paused || !atThreadEnd(node)) jump();
        else { thread.paused = true; thread.end = thread.last; update(); }
      };
      follow = followEntry.node;
      followLabel = followEntry.label;
      keep(follow, "reader-follow");

      var expandEntry = actStore.get("room-reader-expand");
      if (!expandEntry) {
        var expBtn = el("button", "reader-button sheet-reader-expand");
        expBtn.type = "button";
        var expIcon = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", "class": "sheet-control-glyph" });
        var expPath = svgEl("path", { d: "" });
        expIcon.appendChild(expPath);
        var expText = el("span", "sheet-control-label", "Expand");
        expBtn.appendChild(expIcon);
        expBtn.appendChild(expText);
        expandEntry = { node: expBtn, label: expText, path: expPath, onClick: null };
        expBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "room-reader-expand", expBtn, nextScope)) return;
          if (expandEntry.onClick) expandEntry.onClick();
        });
        actStore.set("room-reader-expand", expandEntry);
      }
      expandEntry.onClick = function () {
        ui.reading = ui.reading === view ? null : view;
        render();
        focusKey("reader-expand");
      };
      expandBtn = expandEntry.node;
      var restoring = ui.reading === view;
      setNodeTextIfChanged(expandEntry.label, restoring ? "Restore" : "Expand");
      setNodeAttrIfChanged(expandBtn, "title", restoring ? "Restore the panel" : "Expand the conversation");
      setNodeAttrIfChanged(expandEntry.path, "d", restoring
        ? "M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6"
        : "M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6");
      keep(expandBtn, "reader-expand");

      roomHeaderControls = [pill, follow, expandBtn];
      var topPager = el("div", "room-thread-pager");
      topPager.hidden = older.disabled && !thread.error;
      topPager.appendChild(older);
      if (node.firstChild) node.insertBefore(topPager, node.firstChild);
      else node.appendChild(topPager);
      var botPager = el("div", "room-thread-pager");
      botPager.hidden = newer.disabled;
      botPager.appendChild(newer);
      node.appendChild(botPager);
      node.addEventListener("pointerdown", function () {
        if (ui.roomPanel) hideRoomPanel(false);
      });
    } else {
      pill = readerButton("", "new-messages", jump);
      pill.setAttribute("title", "Jump to latest and resume following");
      pill.className = "reader-button new-messages";
      follow = readerButton("", "reader-follow", function () {
        if (thread.end || thread.paused || !atThreadEnd(node)) jump();
        else { thread.paused = true; thread.end = thread.last; update(); }
      });
      expandBtn = readerButton(ui.reading === view ? "Restore" : "Expand", "reader-expand", function () {
        ui.reading = ui.reading === view ? null : view;
        render();
        focusKey("reader-expand");
      });
      bar.appendChild(pill);
      bar.appendChild(follow);
      bar.appendChild(older);
      bar.appendChild(newer);
      bar.appendChild(expandBtn);
      wrapper.appendChild(bar);
    }
    if (portal.historyFailed?.(kind, id) || (room ? ui.messageErrors.has(id) : ui.keeperThreadState === "failed")) {
      wrapper.appendChild(readerButton("History incomplete · Retry", "reader-retry", async function () {
        if (room) {
          await loadRoomHistory(id);
          return;
        }
        try {
          await portal.loadKeeperMessages(id);
          if (thread === ui.roomThread) ui.keeperThreadState = "loaded";
        } catch (error) { /* Keep retry available. */ }
        scheduleRender();
      }));
    }
    wrapper.appendChild(node);
    sheetBody.appendChild(wrapper);

    function update() {
      var paused = Boolean(thread.paused || thread.end);
      setNodeTextIfChanged(followLabel || follow, paused ? (room ? "↓ Latest" : "Paused") : "Following");
      setNodeAttrIfChanged(follow, "aria-label", paused ? "Resume at latest message" : "Pause live following");
      if (followLabel) setNodeAttrIfChanged(follow, "title", paused ? "Resume at latest message" : "Following live · click to pause");
      setNodeAttrIfChanged(follow, "aria-pressed", paused ? "false" : "true");
      follow.classList.toggle("paused", paused);
      if (!paused) thread.seen = newest;
      pill.hidden = newest <= thread.seen;
      follow.hidden = !pill.hidden;
      if (!pill.hidden) setNodeTextIfChanged(pill, all.filter(function (row) { return row.seq > thread.seen; }).length + " new ↓");
    }
    function jump() {
      thread.jump = true;
      render();
      focusKey("room-messages");
    }
    node.addEventListener("scroll", function () {
      if (thread.node !== node || thread.paused || thread !== ui.roomThread) return;
      if (thread.pinning && node.scrollTop >= (thread.scroll || 0) - 2) {
        thread.scroll = node.scrollTop;
        return;
      }
      thread.pinning = false;
      if (!atThreadEnd(node)) thread.end = thread.last;
      else if (thread.last === newest) thread.end = null;
      else if (node.scrollTop > thread.scroll && thread.scroll !== undefined) return jump();
      thread.scroll = node.scrollTop;
      update();
    });
    if (offsets.size) node.querySelectorAll?.(".md-pre, .reader-table").forEach(function (item) {
      item.scrollLeft = offsets.get(item.getAttribute("data-key")) || 0;
    });
    if (position.pinned) {
      thread.pinning = true;
      var applyInitialPin = function () {
        node.scrollTop = node.scrollHeight || 0;
        thread.scroll = node.scrollTop;
        thread.readerWidth = node.clientWidth;
        if (room && !thread.paused && !thread.end && typeof root.requestAnimationFrame === "function") {
          var pinRoomId = room.id;
          root.requestAnimationFrame(function () {
            if (ui.roomId !== pinRoomId) return;
            if (ui.roomThread !== thread || thread.node !== node || thread.paused || thread.end || !thread.pinning) return;
            node.scrollTop = node.scrollHeight || 0;
            thread.scroll = node.scrollTop;
            thread.readerWidth = node.clientWidth;
            thread.pinning = false;
            update();
          });
        } else {
          thread.pinning = false;
        }
        update();
      };
      if (ui.renderMetrics) {
        // Defer scrollHeight/clientWidth read to the end of render() after all DOM writes complete.
        ui.pendingThreadPin = applyInitialPin;
      } else {
        applyInitialPin();
      }
    } else {
      thread.pinning = false;
      var anchor = position.seq ? node.querySelector?.('[data-message-seq="' + position.seq + '"]') : null;
      node.scrollTop = anchor ? anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - position.offset
        : position.seq ? 0 : position.top;
      thread.scroll = node.scrollTop;
      thread.readerWidth = node.clientWidth;
      update();
    }
    thread.jump = thread.pageTop = false;
    return roomHeaderControls;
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

  /** The keeper's private conversation with the operator, oldest first. */
  function keeperTalkBlock(alias, keeperHarness, messages) {
    var section = keep(block("Conversation"), "room-messages");
    section.classList.add("room-messages");
    section.setAttribute("tabindex", "0");
    if (!keeperThreadsReady()) {
      section.appendChild(emptyNote(KEEPER_TALK_LATER));
      return section;
    }
    section.appendChild(el("p", "keeper-talk-scope", KEEPER_TALK_SCOPE));
    var failed = ui.keeperThread === alias && ui.keeperThreadState === "failed";
    if (failed) section.appendChild(el("p", "reason keeper-talk-error", KEEPER_TALK_FAILED));
    if (!messages.length) {
      if (!failed) section.appendChild(emptyNote(ui.keeperThreadState === "loading" ? KEEPER_TALK_LOADING : KEEPER_TALK_EMPTY));
      return section;
    }
    // A keeper's replies take its harness's colour, as a member's do. One whose harness is not known keeps the accent.
    var keeperTone = Portal.harnessTone(keeperHarness) || "keeper";
    messages.forEach(function (message) {
      var mine = message.direction === "question";
      var bubble = el("div", "msg keeper-msg" + (mine ? " is-human" : " tone-" + keeperTone));
      var meta = el("div", "msg-meta");
      meta.appendChild(el("span", "msg-from", mine ? "you" : alias));
      var when = el("span", "msg-when");
      when.appendChild(el("span", "msg-time", clock(message.at)));
      // How far the operator's own question got. No word yet is not a failure.
      var delivery = mine ? str(message.delivery) : "";
      if (delivery) when.appendChild(el("span", "msg-delivery" + (DELIVERY_WORDS[delivery] ? " is-" + delivery : ""), delivery));
      meta.appendChild(when);
      var parts = messageParts("keepers", alias, message, null,
        typeof message.seq === "number" ? "msg-link:keeper:" + alias + ":" + message.seq : "");
      meta.appendChild(parts.copy);
      bubble.setAttribute("data-message-seq", String(message.seq));
      bubble.appendChild(meta);
      bubble.appendChild(parts.body);
      section.appendChild(bubble);
    });
    return section;
  }

  /** The view the compose panel belongs to: an open room or a keeper. */
  function composeView() {
    if (ui.roomId) return "room:" + ui.roomId;
    // A keeper view is the inbox behind the alias, so drafts do not follow a reused alias.
    return ui.keeperAlias ? "keeper:" + ui.keeperAlias + "|" + keeperInbox(ui.keeperAlias) : null;
  }

  /** The draft of one open room or keeper inbox. */
  function composeDraftKey(view) { return "compose|" + str(view); }

  function availableActionSet() {
    var names = new Set();
    if (typeof Portal.actions === "function") {
      list(Portal.actions()).forEach(function (action) {
        if (action && typeof action.name === "string") names.add(action.name);
      });
    }
    return names;
  }

  function composeContext() {
    return {
      room: roomById(ui.roomId),
      keeperAlias: ui.roomId ? null : ui.keeperAlias,
      rooms: roomsList(),
      archivedRooms: list(data.archived_rooms),
      keepers: data.keepers,
      availableActions: availableActionSet()
    };
  }

  function parseSlashKeeperMessage(rawText) {
    var trimmed = str(rawText).trim();
    if (!/^\/keeper\s+message(?:\s+|$)/i.test(trimmed)) return null;
    var rest = trimmed.replace(/^\/keeper\s+message\s*/i, "").trim();
    var match = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/);
    if (!match) return { kind: "usage", aliasToken: "", body: "" };
    return {
      kind: match[2] && match[2].trim() ? "ready" : "usage",
      aliasToken: match[1],
      body: match[2] ? match[2].trim() : ""
    };
  }

  function extractDraftAddressKey(rawText) {
    var slash = parseSlashKeeperMessage(rawText);
    if (slash && slash.aliasToken) return "slash:" + slash.aliasToken.toLowerCase();
    var trimmed = str(rawText).trimStart();
    var parsed = Portal.parseChatInput(rawText);
    if (parsed.kind !== "send" && (/^!?@/.test(trimmed) || /^\/(?:to|dm|msg|interrupt|int)\s+/i.test(trimmed))) {
      parsed = Portal.parseChatInput(str(rawText) + " x");
    }
    if (parsed.kind === "send" && parsed.to.length === 1) {
      return "at:" + String(parsed.to[0]).toLowerCase();
    }
    return null;
  }

  function validateRoomKeeperBinding(room, binding) {
    if (!binding) return null;
    if (binding.stale) return binding.reason || (binding.alias + " now belongs to a different session. Re-address before sending.");
    if (binding.addressKey.indexOf("at:") === 0) {
      var check = room ? Portal.resolveChatTargets([binding.alias.toLowerCase()], room, data.keepers) : null;
      if (!check || check.kind !== "keeper" || check.alias !== binding.alias) {
        binding.stale = true;
        binding.reason = check && check.kind === "members"
          ? "@" + binding.alias + " now matches a room member instead of the private keeper. Re-address before sending."
          : binding.alias + " is no longer available as that private keeper. Re-address before sending.";
        return binding.reason;
      }
    }
    var current = keeperInbox(binding.alias);
    if (!current || current !== binding.inbox) {
      binding.stale = true;
      binding.reason = binding.alias + " now belongs to a different session. Re-address before sending.";
      return binding.reason;
    }
    return null;
  }

  function keeperDraftTarget(room, rawText) {
    if (!room) return null;
    var slash = parseSlashKeeperMessage(rawText);
    if (slash && slash.aliasToken) {
      var kBySlash = keepersList().find(function (k) { return str(k.alias).toLowerCase() === slash.aliasToken.toLowerCase(); });
      if (kBySlash) return { alias: kBySlash.alias, addressKey: "slash:" + kBySlash.alias.toLowerCase() };
      return null;
    }
    var trimmed = str(rawText).trimStart();
    var parsed = Portal.parseChatInput(rawText);
    if (parsed.kind !== "send" && (/^!?@/.test(trimmed) || /^\/(?:to|dm|msg|interrupt|int)\s+/i.test(trimmed))) {
      parsed = Portal.parseChatInput(str(rawText) + " x");
    }
    if (parsed.kind === "send") {
      var resolved = Portal.resolveChatTargets(parsed.to, room, data.keepers);
      if (resolved.kind === "keeper") {
        return { alias: resolved.alias, addressKey: "at:" + resolved.alias.toLowerCase() };
      }
    }
    return null;
  }

  function syncRoomKeeperBinding(room, rawText, explicitReaddress) {
    if (!room) return null;
    var existing = ui.roomKeeperBindings.get(room.id) || null;
    var addressKey = extractDraftAddressKey(rawText);
    // Preserve a private binding as long as the draft keeps the same address token,
    // even if live resolution now points at a room member or a different keeper session.
    if (existing && !explicitReaddress && addressKey === existing.addressKey) {
      validateRoomKeeperBinding(room, existing);
      return existing;
    }
    var target = keeperDraftTarget(room, rawText);
    if (!target) {
      ui.roomKeeperBindings.delete(room.id);
      return null;
    }
    var fresh = {
      alias: target.alias,
      inbox: keeperInbox(target.alias),
      addressKey: target.addressKey,
      stale: false,
      reason: ""
    };
    ui.roomKeeperBindings.set(room.id, fresh);
    return fresh;
  }

  /** Plans what sending the current compose box text will do, mirroring tt chat addressing. */
  function planCompose(rawText) {
    var room = roomById(ui.roomId);
    var alias = room ? null : ui.keeperAlias;
    var trimmed = str(rawText).trim();
    if (!trimmed) return { kind: "empty" };
    if (alias) {
      if (trimmed.charAt(0) === "/" && trimmed.indexOf("//") !== 0) {
        var kParsed = Portal.parseChatInput(trimmed);
        if (kParsed.kind === "command") return kParsed;
        if (kParsed.kind === "error") return kParsed;
      }
      var kBody = trimmed.indexOf("//") === 0 ? trimmed.slice(1) : trimmed;
      return { kind: "action", name: "keeper.message", args: keeperMessageArgs(alias, kBody) };
    }
    if (!room) return { kind: "empty" };
    // Check an existing private keeper binding BEFORE fresh resolution so a roster change
    // can never silently redirect a private keeper draft into room.message.
    var existingBinding = ui.roomKeeperBindings.get(room.id) || null;
    if (existingBinding && extractDraftAddressKey(rawText) === existingBinding.addressKey) {
      var staleReason = validateRoomKeeperBinding(room, existingBinding);
      if (staleReason) {
        return { kind: "error", staleKeeper: true, alias: existingBinding.alias, message: staleReason };
      }
    }
    var slashKeeper = parseSlashKeeperMessage(rawText);
    if (slashKeeper) {
      if (slashKeeper.kind !== "ready") {
        return { kind: "error", message: "Usage: /keeper message <alias> <text>" };
      }
      var kmMatch = keepersList().find(function (k) {
        return str(k.alias).toLowerCase() === slashKeeper.aliasToken.toLowerCase();
      });
      if (!kmMatch) return { kind: "error", message: "No registered keeper matches '" + slashKeeper.aliasToken + "'." };
      var slashBinding = syncRoomKeeperBinding(room, rawText, false);
      var slashStale = validateRoomKeeperBinding(room, slashBinding);
      if (slashStale) {
        return { kind: "error", staleKeeper: true, alias: kmMatch.alias, message: slashStale };
      }
      return {
        kind: "action",
        name: "keeper.message",
        args: keeperMessageArgs(kmMatch.alias, slashKeeper.body, slashBinding ? slashBinding.inbox : keeperInbox(kmMatch.alias))
      };
    }
    var parsed = Portal.parseChatInput(rawText);
    if (parsed.kind !== "send") return parsed;
    var resolved = Portal.resolveChatTargets(parsed.to, room, data.keepers);
    if (resolved.error) return { kind: "error", message: resolved.error };
    if (resolved.kind === "keeper") {
      var binding = syncRoomKeeperBinding(room, rawText, false);
      var bindingStale = validateRoomKeeperBinding(room, binding);
      if (bindingStale) {
        return { kind: "error", staleKeeper: true, alias: resolved.alias, message: bindingStale };
      }
      return {
        kind: "action",
        name: "keeper.message",
        args: keeperMessageArgs(resolved.alias, parsed.body, binding ? binding.inbox : keeperInbox(resolved.alias))
      };
    }
    if (resolved.kind === "members") {
      return { kind: "action", name: "room.message",
        args: roomMessageArgs(room.id, parsed.body, null, resolved.agent_ids, parsed.interrupt ? "interrupt" : "normal") };
    }
    return { kind: "action", name: "room.message",
      args: roomMessageArgs(room.id, parsed.body, null, null, parsed.interrupt ? "interrupt" : "normal") };
  }

  function composeAccessibleLabel(room, alias, planned) {
    if (alias) return "Private message to keeper " + alias;
    var roomName = room ? str(room.name) || "room" : "room";
    if (planned && planned.kind === "command") return "Command in " + roomName;
    if (planned && planned.kind === "action") {
      if (planned.name === "keeper.message") return "Private message to keeper " + planned.args.alias;
      if (planned.args.to_agent_id) return "Message " + Portal.memberLabel(planned.args.to_agent_id, room) + " in " + roomName;
      if (Array.isArray(planned.args.to_agent_ids) && planned.args.to_agent_ids.length) {
        return "Message " + planned.args.to_agent_ids.map(function (id) { return Portal.memberLabel(id, room); }).join(", ") + " in " + roomName;
      }
    }
    return "Message room " + roomName;
  }

  function completionOpen() {
    return ui.completions.length > 0 && !ui.completionDismissed;
  }

  function applyCompletion(item) {
    if (!item || !item.draft) return;
    var view = composeView();
    var draftKey = view ? composeDraftKey(view) : null;
    composeBody.value = item.draft.line;
    if (draftKey) {
      ui.drafts.set(draftKey, item.draft.line);
      persistComposeDraft(draftKey, item.draft.line);
    }
    var room = roomById(ui.roomId);
    if (room) syncRoomKeeperBinding(room, item.draft.line, true);
    ui.composeNote = "";
    ui.composeMoved = false;
    ui.completionDismissed = false;
    if (typeof composeBody.focus === "function") composeBody.focus();
    if (typeof composeBody.setSelectionRange === "function") {
      try { composeBody.setSelectionRange(item.draft.cursor, item.draft.cursor); } catch (error) { /* ignore */ }
    }
    updateCompletions();
    showComposeSend();
  }

  function renderCompletions() {
    if (!composeCompletions) return;
    composeCompletions.textContent = "";
    var visible = completionOpen();
    composeCompletions.hidden = !visible;
    composeBody.setAttribute("aria-expanded", visible ? "true" : "false");
    if (!visible) return;
    ui.completions.forEach(function (item, index) {
      var selected = index === ui.completionIndex;
      var button = el("button", "compose-completion is-" + (item.kind || "command") + (selected ? " is-selected" : ""));
      button.type = "button";
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", selected ? "true" : "false");
      keep(button, "completion:" + index);
      button.appendChild(el("span", "compose-completion-label", str(item.label)));
      if (item.description) button.appendChild(el("span", "compose-completion-desc", str(item.description)));
      button.addEventListener("mousedown", function (event) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
      });
      button.addEventListener("click", function () { applyCompletion(item); });
      composeCompletions.appendChild(button);
    });
  }

  function updateCompletions() {
    if (!composeCompletions || typeof Portal.getChatCompletions !== "function") return;
    var view = composeView();
    if (!view || composeBody.disabled) {
      ui.completions = [];
      ui.completionIndex = 0;
      renderCompletions();
      return;
    }
    var line = str(composeBody.value);
    var cursor = typeof composeBody.selectionStart === "number" ? composeBody.selectionStart : line.length;
    var next = Portal.getChatCompletions({ line: line, cursor: cursor }, composeContext());
    ui.completions = next;
    if (ui.completionIndex >= next.length) ui.completionIndex = 0;
    if (!next.length) ui.completionDismissed = false;
    renderCompletions();
  }

  function clearCurrentComposeDraft(draftKey, rawText) {
    if (str(ui.drafts.get(draftKey)).trim() !== str(rawText).trim()) return false;
    ui.drafts.delete(draftKey);
    if (ui.composeShown === draftKey) composeBody.value = "";
    return true;
  }

  function findByName(items, query, nameOf) {
    var needle = str(query).trim().toLowerCase().replace(/^#/, "");
    if (!needle) return { error: "Name a room." };
    var exact = items.filter(function (item) { return str(nameOf(item)).toLowerCase() === needle; });
    if (exact.length === 1) return { item: exact[0] };
    var prefixed = items.filter(function (item) {
      var n = str(nameOf(item)).toLowerCase();
      return n.indexOf(needle) === 0 || n.split("/").some(function (part) { return part.indexOf(needle) === 0; });
    });
    if (prefixed.length === 1) return { item: prefixed[0] };
    if (prefixed.length > 1) return { error: "More than one room matches '" + query + "'." };
    return { error: "No room matches '" + query + "'." };
  }

  /** Runs a portal-supported slash command using the same catalogue and confirmation rules as the menus. */
  function runSlashCommand(name, args, draftKey, rawText) {
    var room = roomById(ui.roomId);
    var clear = function () {
      clearCurrentComposeDraft(draftKey, rawText);
      ui.completions = [];
      ui.completionDismissed = false;
      renderCompletions();
    };
    var say = function (message) {
      ui.composeNote = message;
      showComposeSend();
    };
    if (name === "rooms") {
      clear();
      closeAll();
      return;
    }
    if (name === "go") {
      var found = findByName(roomsList(), args, function (r) { return r.name; });
      if (found.error) { say(found.error); return; }
      clear();
      openRoom(found.item.id);
      return;
    }
    if (name === "help") {
      var names = Portal.portalChatCommands(composeContext()).map(function (c) { return "/" + c.name; }).join(" ");
      clear();
      say((room ? "@name directs, !@name interrupts, @everyone reaches all. Commands: " : "Commands: ") + names);
      return;
    }
    if (!room) {
      say("/" + name + " is available in a room or in tt chat.");
      return;
    }
    if (name === "bottom") {
      clear();
      if (ui.roomThread?.node) {
        ui.roomThread.jump = true;
        render();
      }
      return;
    }
    if (name === "resolve") {
      if (!actionAvailable("blocker.answer")) { say(ACTIONS_LATER + "."); return; }
      var parts = str(args).trim().match(/^(\S+)\s+([\s\S]+)$/);
      if (!parts) { say("Usage: /resolve <ID> <answer>"); return; }
      var blocker = list(room.blockers).find(function (b) { return str(b.id).toLowerCase() === parts[1].toLowerCase(); });
      if (!blocker) { say("No open blocker matches '" + parts[1] + "'."); return; }
      ui.composeNote = "";
      requestAction("blocker.answer", blockerAnswerArgs(room.id, blocker.id, parts[2].trim()), function () {
        clearCurrentComposeDraft(draftKey, rawText);
        showComposeSend();
      });
      return;
    }
    if (name === "invite") {
      if (!actionAvailable("room.invite")) { say(ACTIONS_LATER + "."); return; }
      var catInvite = catalogueEntry("room.invite");
      if (catInvite && catInvite.confirm) { say("Adding members requires confirmation not supported here."); return; }
      var inviteMenu = typeof Portal.memberInviteMenu === "function" ? Portal.memberInviteMenu(room) : null;
      if (!inviteMenu) { say("Adding members is not available here."); return; }
      var wanted = str(args).trim().toLowerCase();
      if (!wanted) {
        clear();
        ui.reading = null;
        ui.inviteRoom = room.id;
        ui.inviteOpener = "compose-body";
        render();
        focusInvitePicker(room);
        return;
      }
      var choice = inviteMenu.choices.find(function (c) {
        return str(c.args && c.args.harness).toLowerCase() === wanted || str(c.label).toLowerCase() === wanted;
      });
      if (!choice) { say("Choose a supported harness: " + inviteMenu.choices.map(function (c) { return c.args.harness; }).join(", ") + "."); return; }
      if (!choice.enabled) { say(choice.reason || "That harness is unavailable here."); return; }
      // Open the room-scoped picker focused on the chosen harness so access mode and any new-session reuse effect
      // stay visible before explicit operator selection (never dispatch directly from /invite <harness>).
      clear();
      ui.reading = null;
      if (!inviteView(room).retry) inviteView(room).harness = choice.args.harness;
      ui.inviteRoom = room.id;
      ui.inviteOpener = "compose-body";
      render();
      focusInvitePicker(room);
      return;
    }
    if (name === "keeper") {
      var kParts = str(args).trim().match(/^(\S+)(?:\s+([\s\S]+))?$/);
      if (!kParts) {
        if (room.keeper) { clear(); openKeeper(room.keeper); return; }
        say("This room has no keeper. Use /keeper set <alias>.");
        return;
      }
      var sub = kParts[1].toLowerCase();
      var subArgs = str(kParts[2]).trim();
      if (sub === "set") {
        if (!actionAvailable("keeper.assign")) { say(ACTIONS_LATER + "."); return; }
        if (!subArgs) { say("Usage: /keeper set <alias>"); return; }
        var kMatch = keepersList().find(function (k) { return str(k.alias).toLowerCase() === subArgs.toLowerCase(); });
        if (!kMatch) { say("No registered keeper matches '" + subArgs + "'."); return; }
        if (kMatch.alias === (room.keeper || null)) { say("Already kept by " + kMatch.alias + "."); return; }
        ui.composeNote = "";
        openMovePreview(room.id, kMatch.alias, "compose-body", { draftKey: draftKey, rawText: rawText });
        return;
      }
      if (sub === "clear") {
        if (!room.keeper) { say("This room already has no keeper."); return; }
        if (actionAvailable("keeper.assign")) {
          ui.composeNote = "";
          openMovePreview(room.id, null, "compose-body", { draftKey: draftKey, rawText: rawText });
          return;
        }
        if (actionAvailable("keeper.unassign")) {
          ui.composeNote = "";
          openMovePreview(room.id, null, "compose-body", { draftKey: draftKey, rawText: rawText }, {
            action: "keeper.unassign",
            expectedAlias: room.keeper
          });
          return;
        }
        say(ACTIONS_LATER + ".");
        return;
      }
      if (sub === "message") {
        say("Usage: /keeper message <alias> <text>");
        return;
      }
      say("Usage: /keeper [set <alias>|clear|message <alias> <text>]");
      return;
    }
    if (name === "archive") {
      // Archiving a room is closing it: its workers are stopped and its members removed first, after one confirmation.
      var archiveItem = list(room.management_menu).find(function (item) {
        return item.action === "room.archive" || (item.action === "room.close" && item.args && item.args.then === "archive");
      });
      if (!archiveItem || !actionAvailable(archiveItem.action)) { say(archiveItem ? ACTIONS_LATER + "." : "Archiving is not available for this room."); return; }
      if (!archiveItem.enabled) { say(archiveItem.reason || "This room cannot be archived right now."); return; }
      var catArchive = catalogueEntry(archiveItem.action);
      if (catArchive && catArchive.confirm) {
        clear();
        openRoomMenuConfirm(room, archiveItem);
        return;
      }
      ui.composeNote = "";
      requestAction(archiveItem.action, archiveItem.args || { room_id: room.id }, function () {
        clearCurrentComposeDraft(draftKey, rawText);
        showComposeSend();
      });
      return;
    }
    if (name === "restore") {
      if (!actionAvailable("room.restore")) { say(ACTIONS_LATER + "."); return; }
      var archived = list(data.archived_rooms);
      var rFound = findByName(archived, args, function (r) { return r.name; });
      if (rFound.error) { say(rFound.error); return; }
      ui.composeNote = "";
      requestAction("room.restore", { room_id: rFound.item.id }, function () {
        clearCurrentComposeDraft(draftKey, rawText);
        showComposeSend();
      });
      return;
    }
    if (name === "kick") {
      if (!actionAvailable("member.remove")) { say(ACTIONS_LATER + "."); return; }
      var kickSel = str(args).trim().replace(/^@/, "");
      if (!kickSel) { say("Usage: /kick <member>"); return; }
      var resolved = Portal.resolveChatTargets([kickSel.toLowerCase()], room, []);
      if (resolved.error || resolved.kind !== "members" || resolved.agent_ids.length !== 1) {
        say(resolved.error || "No room member matches '" + kickSel + "'.");
        return;
      }
      var member = list(room.agents).find(function (a) { return a.id === resolved.agent_ids[0]; });
      var kickItem = member && list(member.menu).find(function (item) { return item.action === "member.remove"; });
      if (!kickItem) { say("Use the member's menu (⋯) to stop or remove managed workers."); return; }
      if (!kickItem.enabled) { say(kickItem.reason || "That member cannot be removed."); return; }
      // Always honor confirmation parity with the member menu (never bypass confirm: true or overwrite pending/retry state).
      var mTarget = { kind: "member", room: room.id, id: member.id, label: Portal.memberLabel(member, room) };
      var mKey = managementKey(mTarget);
      var confirmKey = kickItem.action + "|" + JSON.stringify(kickItem.args);
      var existingView = ui.managementViews.get(mKey);
      if (existingView && existingView.pending) {
        ui.completions = [];
        ui.completionDismissed = true;
        renderCompletions();
        ui.manage = { target: mTarget, opener: "compose", focusKey: "compose-body", x: 48, y: 120, dx: 0, dy: 0 };
        renderManagement();
        say("Removal is already in progress.");
        return;
      }
      if (existingView && existingView.retry) {
        clear();
        ui.manage = { target: mTarget, opener: "compose", focusKey: "compose-body", x: 48, y: 120, dx: 0, dy: 0 };
        renderManagement();
        if (!focusKey("manage:" + mKey + ":cancel")) {
          var retryBtn = managementBox.querySelector ? managementBox.querySelector("button:not(:disabled)") : null;
          if (retryBtn && typeof retryBtn.focus === "function") retryBtn.focus();
        }
        return;
      }
      clear();
      ui.managementViews.set(mKey, {
        confirm: confirmKey,
        note: typeof kickItem.note === "string" ? kickItem.note : ""
      });
      ui.manage = { target: mTarget, opener: "compose", focusKey: "compose-body", x: 48, y: 120, dx: 0, dy: 0 };
      renderManagement();
      // Focus Cancel first so pressing Enter to submit /kick never clicks through destructive confirmation.
      if (!focusKey("manage:" + mKey + ":cancel")) {
        var firstBtn = managementBox.querySelector ? managementBox.querySelector("button:not(:disabled)") : null;
        if (firstBtn && typeof firstBtn.focus === "function") firstBtn.focus();
      }
      return;
    }
    if (name === "up") {
      if (!actionAvailable("room.up")) { say(ACTIONS_LATER + "."); return; }
      var upNeed = list(data.needs).find(function (n) {
        return n && n.room_id === room.id && list(n.actions).indexOf("room.up") >= 0 &&
          (!args || str(n.subject_id).toLowerCase().indexOf(str(args).trim().toLowerCase()) === 0);
      });
      var upArgs = upNeed ? needArgs(upNeed, "room.up") : null;
      if (!upArgs) { say("No down-room worker here needs bringing up."); return; }
      ui.composeNote = "";
      requestAction("room.up", upArgs, function () {
        clearCurrentComposeDraft(draftKey, rawText);
        showComposeSend();
      });
      return;
    }
    say("/" + name + " is available in tt chat.");
  }

  function openRoomMenuConfirm(room, item) {
    var target = { kind: "room", room: room.id, id: room.id, label: room.name, sheet: true };
    var key = managementKey(target);
    // The same state a first click on the entry leaves: its confirming control and what it will do.
    ui.managementViews.set(key, { confirm: item.action + "|" + JSON.stringify(item.args), note: typeof item.note === "string" ? item.note : "" });
    ui.manage = { target: target, opener: "manage-trigger:" + key, x: 48, y: 80, dx: 0, dy: 0 };
    renderManagement();
  }

  /** The room's keeper, when the words in the box can be sent to it privately; otherwise null. */
  function roomPrivateKeeper(room) {
    var alias = room && typeof room.keeper === "string" && room.keeper ? room.keeper : null;
    return alias && data.keepers.get(alias) ? alias : null;
  }

  /** Whether the words in the box are already addressed to this keeper's inbox by /keeper message. */
  function draftIsPrivateTo(alias, rawText) {
    var slash = parseSlashKeeperMessage(rawText);
    return Boolean(slash && slash.aliasToken && slash.aliasToken.toLowerCase() === alias.toLowerCase());
  }

  /**
   * The visible way to write to the room's keeper without posting in the room.
   * It puts /keeper message <alias> in front of the words, so the message goes
   * the one checked way a typed command does. A room with no keeper shows nothing.
   */
  function showComposePrivate(room) {
    if (!composePrivate) return;
    var alias = roomPrivateKeeper(room);
    if (composeScope) composeScope.hidden = !alias;
    composePrivate.hidden = !alias;
    if (!alias) {
      if (composeScopeNote) composeScopeNote.hidden = true;
      return;
    }
    var on = draftIsPrivateTo(alias, composeBody.value);
    var usable = actionAvailable("keeper.message") && keeperInbox(alias) !== "";
    if (composeRoom) {
      composeRoom.setAttribute("aria-pressed", on ? "false" : "true");
      composeRoom.classList.toggle("is-active", !on);
    }
    composePrivate.disabled = !on && !usable;
    composePrivate.setAttribute("aria-pressed", on ? "true" : "false");
    composePrivate.classList.toggle("is-active", on);
    composePrivate.textContent = alias;
    composePrivate.setAttribute("aria-label", on ? "Private to " + alias + " · not posted in the room" : "Message " + alias + " privately");
    composePrivate.title = on ? "Only " + alias + " receives this. Choose Room to write to the room instead."
      : usable ? "Write to this room's keeper without posting in the room."
        : alias + " cannot be messaged right now.";
    if (composeScopeNote) composeScopeNote.hidden = !on;
  }

  function selectComposeRoom() {
    var alias = roomPrivateKeeper(roomById(ui.roomId));
    if (!alias) return;
    if (draftIsPrivateTo(alias, str(composeBody.value))) toggleComposePrivate();
    else if (typeof composeBody.focus === "function") composeBody.focus();
  }

  function selectComposePrivate() {
    var alias = roomPrivateKeeper(roomById(ui.roomId));
    if (!alias) return;
    if (!draftIsPrivateTo(alias, str(composeBody.value))) toggleComposePrivate();
    else if (typeof composeBody.focus === "function") composeBody.focus();
  }

  function toggleComposePrivate() {
    var alias = roomPrivateKeeper(roomById(ui.roomId));
    if (!alias) return;
    var raw = str(composeBody.value);
    if (draftIsPrivateTo(alias, raw)) {
      var slash = parseSlashKeeperMessage(raw);
      composeBody.value = slash ? slash.body : "";
      ui.composeNote = "";
    } else if (/^\s*\//.test(raw)) {
      ui.composeNote = "Edit or clear the existing command before switching to Private.";
      showComposeSend();
      if (typeof composeBody.focus === "function") composeBody.focus();
      return;
    } else {
      // Plain prose already written becomes the private message.
      var words = raw.trim();
      composeBody.value = "/keeper message " + alias + " " + words;
      ui.composeNote = "";
    }
    composeEdited();
    if (typeof composeBody.focus === "function") composeBody.focus();
  }

  /** Shows on Send what a click would do with the words now in the box. */
  function showComposeSend() {
    var view = composeView();
    var room = roomById(ui.roomId);
    var alias = room ? null : ui.keeperAlias;
    var baseAvailable = room
      ? actionAvailable("room.message") || actionAvailable("keeper.message")
      : Boolean(alias && actionAvailable("keeper.message") && keeperInbox(alias) !== "");
    var raw = str(composeBody.value);
    var planned = view ? planCompose(raw) : { kind: "empty" };
    showComposePrivate(room);
    composeBody.setAttribute("aria-label", composeAccessibleLabel(room, alias, planned));
    composeBody.placeholder = alias
      ? "Message " + alias + "…"
      : "Message room, @mention, or /command…";
    if (!baseAvailable) {
      composeBody.disabled = true;
      composeSend.disabled = true;
      composeSend.title = SEND_LATER;
      composeSend.textContent = "Send";
      composeReason.textContent = ui.composeMoved ? COMPOSE_MOVED_TEXT : SEND_LATER + ".";
      return;
    }
    composeBody.disabled = false;
    if (planned.kind === "command") {
      composeSend.disabled = false;
      composeSend.title = "";
      composeSend.textContent = "Run";
      composeReason.textContent = ui.composeMoved ? COMPOSE_MOVED_TEXT : ui.composeNote || "";
      return;
    }
    if (planned.kind === "error") {
      composeSend.disabled = false;
      composeSend.title = planned.staleKeeper ? planned.message : "";
      composeSend.textContent = "Send";
      composeReason.textContent = ui.composeMoved ? COMPOSE_MOVED_TEXT : (ui.composeNote || (planned.staleKeeper ? planned.message : ""));
      return;
    }
    var actionPlan = planned.kind === "action"
      ? planned
      : (room ? { name: "room.message", args: roomMessageArgs(room.id, "", null) }
        : alias ? { name: "keeper.message", args: keeperMessageArgs(alias, "") } : null);
    var sendable = canSend(actionPlan);
    composeSend.disabled = !sendable;
    composeSend.title = sendable ? "" : SEND_LATER;
    if (sendable) showIntent(composeSend, actionPlan.name, actionPlan.args, "Send");
    else composeSend.textContent = "Send";
    var lastRoomKey = room && planned.kind === "empty" ? ui.roomLastSendKey.get(room.id) || null : null;
    var lastRoomNote = lastRoomKey ? ui.notes.get(lastRoomKey) || "" : "";
    var viewNoteEntry = view ? ui.viewNotes.get(view) || null : null;
    var viewNote = viewNoteEntry ? viewNoteEntry.text : "";
    var actionNote = sendable
      ? (noteFor(actionPlan.name, actionPlan.args) || viewNote || lastRoomNote)
      : (actionPlan && actionPlan.name === "keeper.message" ? "This keeper cannot be messaged right now." : SEND_LATER + ".");
    composeReason.textContent = ui.composeMoved ? COMPOSE_MOVED_TEXT : ui.composeNote || actionNote;
  }

  function composeSendPreview(rawText) {
    var line = str(rawText).replace(/\s+/g, " ").trim();
    return line.length > 64 ? line.slice(0, 61) + "…" : line;
  }

  function removeComposeSend(sendId) {
    ui.composeSends = ui.composeSends.filter(function (entry) { return entry.sendId !== sendId; });
  }

  function findComposeSend(sendId) {
    return ui.composeSends.find(function (entry) { return entry.sendId === sendId; }) || null;
  }

  function currentDraftTextForKey(draftKey) {
    return ui.composeShown === draftKey
      ? str(composeBody.value)
      : str(ui.drafts.get(draftKey));
  }

  function restoreComposeSendDraft(entry) {
    if (!entry) return false;
    // Never overwrite any existing text (including whitespace or indentation).
    if (currentDraftTextForKey(entry.draftKey).length > 0) return false;
    ui.drafts.set(entry.draftKey, entry.rawText);
    if (entry.roomId && entry.bindingSnapshot) {
      ui.roomKeeperBindings.set(entry.roomId, entry.bindingSnapshot);
    }
    if (ui.composeShown === entry.draftKey) {
      composeBody.value = entry.rawText;
      autoGrowTextarea(composeBody);
      updateCompletions();
    }
    return true;
  }

  function canActivateComposeDeliveryButton(btn, entry, expectedView, expectedStatus, expectedRequestId) {
    if (!btn || btn.disabled || btn.isConnected === false) return false;
    if (composeView() !== expectedView || composeDraftKey(expectedView) !== entry.draftKey) return false;
    var live = findComposeSend(entry.sendId);
    if (!live || live !== entry) return false;
    if (live.view !== expectedView || live.draftKey !== entry.draftKey) return false;
    if (live.inFlight || live.status === "sending" || live.status !== expectedStatus) return false;
    if ((live.requestId || null) !== (expectedRequestId || null)) return false;
    return true;
  }

  function runComposeSend(entry, retryRequestId) {
    if (!entry || entry.inFlight) return;
    entry.inFlight = true;
    entry.status = "sending";
    entry.reason = "";
    var isRoomSend = isInlineRoomComposeSend(entry);
    if (retryRequestId) {
      entry.requestId = retryRequestId;
      if (!entry.correlationId) entry.correlationId = retryRequestId;
    }
    var existingNote = ui.viewNotes.get(entry.view);
    if (existingNote && existingNote.passing) ui.viewNotes.delete(entry.view);
    if (isRoomSend && ui.roomId === entry.roomId && ui.roomThread?.roomId === entry.roomId) {
      ui.roomThread.jump = true;
    }
    render();
    var options = { confirmed: false };
    if (retryRequestId) options.requestId = retryRequestId;
    if (isRoomSend) {
      options.onRequestId = function (issuedId) {
        if (issuedId) {
          var idStr = str(issuedId);
          entry.requestId = idStr;
          entry.correlationId = idStr;
        }
      };
    }
    Promise.resolve()
      .then(function () { return Portal.act(entry.name, entry.args, options); })
      .then(function (answer) {
        entry.inFlight = false;
        answer = answer || {};
        if (isRoomSend && answer.request_id && !entry.correlationId) {
          entry.correlationId = str(answer.request_id);
        }
        if (isRoomSend) reconcileRoomComposeSends(entry.roomId);
        if (!findComposeSend(entry.sendId)) return;
        var why = str(answer.message) || str(answer.code) || "no answer";
        if (answer.code === "theme_changed") {
          removeComposeSend(entry.sendId);
          return;
        }
        if (answer.ok === true) {
          var outcome = acceptedOutcome(entry.name, entry.args, answer.result);
          if (outcome.sent) {
            ui.viewNotes.set(entry.view, { text: outcome.note, passing: outcome.passing });
            if (isRoomSend) {
              var seq = answer.result && typeof answer.result.event_seq === "number" ? answer.result.event_seq : null;
              entry.confirmedSeq = seq;
              entry.status = "sent";
              entry.reason = "";
              reconcileRoomComposeSends(entry.roomId);
              if (ui.roomId === entry.roomId && ui.roomThread?.roomId === entry.roomId) {
                ui.roomThread.jump = true;
              }
              return;
            }
            removeComposeSend(entry.sendId);
            return;
          }
          if (outcome.uncertain) {
            // Unconfirmed outcome (held keeper delivery or missing room event_seq): never claim "Not sent" or offer fresh-ID Retry.
            // For room sends, keep the inline Check conversation row and immutable correlationId so a late matching SSE event reconciles it
            // without auto-restoring the text into an empty composer (which could invite a duplicate fresh-ID send).
            entry.status = "expired";
            entry.requestId = null;
            entry.reason = outcome.note;
            if (!isRoomSend && restoreComposeSendDraft(entry)) {
              removeComposeSend(entry.sendId);
            }
            ui.viewNotes.set(entry.view, { text: outcome.note, passing: false });
            return;
          }
          // Definitive refusal inside accepted response (e.g. keeper delivery_status === "refused").
          entry.status = "failed";
          entry.requestId = null;
          entry.reason = outcome.note;
          if (restoreComposeSendDraft(entry)) {
            removeComposeSend(entry.sendId);
            ui.viewNotes.set(entry.view, { text: outcome.note, passing: false });
          }
          return;
        }
        var requestId = str(answer.request_id) || entry.requestId;
        if (answer.retry === true && requestId) {
          entry.status = "unconfirmed";
          entry.requestId = requestId;
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          ui.viewNotes.set(entry.view, { text: entry.reason, passing: false });
          return;
        }
        if (answer.code === "retry_expired" || answer.retry === true) {
          entry.status = "expired";
          entry.requestId = null;
          entry.reason = answer.code === "retry_expired"
            ? RETRY_EXPIRED_TEXT
            : "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          ui.viewNotes.set(entry.view, { text: entry.reason, passing: false });
          return;
        }
        // Definitive server refusal: safe to offer fresh-ID Retry.
        entry.status = "failed";
        entry.requestId = null;
        entry.reason = "Not sent: " + why;
        if (restoreComposeSendDraft(entry)) {
          removeComposeSend(entry.sendId);
          ui.viewNotes.set(entry.view, { text: entry.reason, passing: false });
        }
      })
      .catch(function (error) {
        entry.inFlight = false;
        if (isRoomSend) reconcileRoomComposeSends(entry.roomId);
        if (!findComposeSend(entry.sendId)) return;
        var why = str(error && error.message) || "unknown error";
        if (entry.requestId) {
          entry.status = "unconfirmed";
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          ui.viewNotes.set(entry.view, { text: entry.reason, passing: false });
        } else {
          // Unexpected throw lacks proof of non-delivery: require checking the conversation, never fresh-ID Retry.
          entry.status = "expired";
          entry.requestId = null;
          entry.reason = "Delivery unconfirmed (" + why + "). " + UNKNOWN_OUTCOME;
          ui.viewNotes.set(entry.view, { text: entry.reason, passing: false });
        }
      })
      .then(function () { render(); });
  }

  function renderComposeDeliveries(view) {
    if (view) {
      ui.composeSends.forEach(function (entry) {
        if (entry.view !== view || !isInlineRoomComposeSend(entry)) return;
        var btn = keyed.get("compose-restore:" + entry.sendId);
        if (!btn) return;
        var draftOccupied = currentDraftTextForKey(entry.draftKey).length > 0;
        btn.disabled = draftOccupied;
        if (draftOccupied) {
          btn.title = "Clear current draft before restoring";
          btn.setAttribute("aria-label", "Restore disabled while composer has text");
        } else {
          btn.title = "";
          if (typeof btn.removeAttribute === "function") btn.removeAttribute("aria-label");
        }
      });
    }
    if (!composeDeliveries) return;
    composeDeliveries.textContent = "";
    var items = view ? ui.composeSends.filter(function (entry) {
      return entry.view === view && !isInlineRoomComposeSend(entry);
    }) : [];
    composeDeliveries.hidden = items.length === 0;
    if (!items.length) return;
    items.forEach(function (entry) {
      var row = el("div", "compose-delivery is-" + entry.status);
      keep(row, "compose-delivery:" + entry.sendId);
      var info = el("div", "compose-delivery-info");
      var badgeText = entry.status === "sending" ? "Sending…"
        : entry.status === "unconfirmed" ? "Delivery unconfirmed"
        : entry.status === "expired" ? "Check conversation"
        : "Not sent";
      info.appendChild(el("span", "compose-delivery-badge", badgeText));
      info.appendChild(el("span", "compose-delivery-preview", composeSendPreview(entry.rawText)));
      if (entry.reason) info.appendChild(el("span", "compose-delivery-reason", entry.reason));
      row.appendChild(info);
      if (entry.status !== "sending") {
        row.appendChild(buildComposeDeliveryActions(entry, view));
      }
      composeDeliveries.appendChild(row);
    });
  }

  function renderCompose(room, alias) {
    if (composeForm) keep(composeForm, "compose");
    var view = composeView();
    var draftKey = composeDraftKey(view);
    var moved = false;
    if (ui.composeShown !== draftKey) {
      // The box now belongs to another room or keeper inbox. If the cursor was in it,
      // blur so the next keystroke cannot land in the new draft unasked.
      var focused = ui.composeShown !== null && doc.activeElement === composeBody;
      if (focused && typeof composeBody.blur === "function") composeBody.blur();
      // The warning is for words left behind unsent. An empty box, as after a
      // message that went out, had nothing in it to go to the wrong place.
      moved = focused && str(composeBody.value).trim() !== "";
      composeBody.value = ui.drafts.get(draftKey) || "";
      ui.composeShown = draftKey;
      ui.composeMoved = moved;
      ui.composeNote = "";
      ui.completionDismissed = false;
    }
    showComposeSend();
    autoGrowTextarea(composeBody);
    renderComposeDeliveries(view);
    updateCompletions();
  }

  var sheetHeaderState = {
    scope: null,
    subNodes: new Map(),
    actionNodes: new Map(),
    badgeNodes: new Map()
  };

  function clearHeaderEntry(entry) {
    if (!entry) return;
    if (entry.targetRef) entry.targetRef.current = null;
    var node = entry.node || entry;
    if (node && typeof node._clearManagementTouch === "function") node._clearManagementTouch();
    if (node && ui.manage && ui.manage.openerNode === node) closeManagement();
  }

  function isLiveHeaderScope(expectedScope) {
    if (!expectedScope || sheetEl.hidden || sheetHeaderState.scope !== expectedScope) return false;
    if (expectedScope.indexOf("keeper:") === 0) {
      if (ui.roomId || !ui.keeperAlias) return false;
      var liveKeeper = data.keepers.get(ui.keeperAlias);
      return Boolean(liveKeeper && ("keeper:" + ui.keeperAlias + "|" + str(liveKeeper.inbox)) === expectedScope);
    }
    if (expectedScope.indexOf("room:") === 0) {
      var rid = expectedScope.slice(5);
      return Boolean(ui.roomId === rid && roomById(rid));
    }
    return false;
  }

  function isMountedHeaderControl(store, slotKey, node, expectedScope) {
    if (!node || node.isConnected === false || !isLiveHeaderScope(expectedScope)) return false;
    var entry = store.get(slotKey);
    if (!entry) return false;
    return entry === node || entry.node === node;
  }

  function clearSheetHeaderState() {
    sheetHeaderState.subNodes.forEach(clearHeaderEntry);
    sheetHeaderState.actionNodes.forEach(clearHeaderEntry);
    sheetHeaderState.badgeNodes.forEach(clearHeaderEntry);
    sheetHeaderState.subNodes.clear();
    sheetHeaderState.actionNodes.clear();
    sheetHeaderState.badgeNodes.clear();
    sheetHeaderState.scope = null;
    if (sheetSub) sheetSub.textContent = "";
    if (sheetActions) sheetActions.textContent = "";
    if (roomBadgesEl) roomBadgesEl.textContent = "";
  }

  function reconcileChildren(parent, desired) {
    if (!parent) return;
    var cur = parent.children;
    if (cur && cur.length === desired.length) {
      var same = true;
      for (var s = 0; s < desired.length; s++) {
        if (cur[s] !== desired[s]) { same = false; break; }
      }
      if (same) return;
    }
    if (typeof parent.removeChild === "function" && typeof parent.insertBefore === "function") {
      var keepSet = new Set(desired);
      var existing = Array.from(parent.children || []);
      for (var r = 0; r < existing.length; r++) {
        if (!keepSet.has(existing[r])) parent.removeChild(existing[r]);
      }
      for (var i = 0; i < desired.length; i++) {
        var wanted = desired[i];
        var current = parent.children[i] || null;
        if (current !== wanted) parent.insertBefore(wanted, current);
      }
      return;
    }
    parent.textContent = "";
    for (var j = 0; j < desired.length; j++) parent.appendChild(desired[j]);
  }

  function setNodeTextIfChanged(node, text) {
    if (!node) return;
    if ((node.children && node.children.length > 0) || node.textContent !== text) node.textContent = text;
  }

  function setNodeAttrIfChanged(node, attr, value) {
    if (!node) return;
    if (value === null || value === undefined) {
      if (node.getAttribute(attr) !== null) node.removeAttribute(attr);
      return;
    }
    var next = String(value);
    if (node.getAttribute(attr) !== next) node.setAttribute(attr, next);
  }

  function syncHeaderManagementTrigger(store, slotKey, target, expectedScope, keyPrefix) {
    var existing = store.get(slotKey);
    if (!target || typeof Portal.managementActions !== "function" || !hasManagement(target)) {
      if (existing) {
        clearHeaderEntry(existing);
        store.delete(slotKey);
      }
      return null;
    }
    var dataKey = (keyPrefix || "manage-trigger:") + managementKey(target);
    var label = target.label + " actions";
    if (existing && existing.dataKey === dataKey) {
      existing.targetRef.current = target;
      if (existing.node.title !== label) existing.node.title = label;
      setNodeAttrIfChanged(existing.node, "aria-label", label);
      keep(existing.node, dataKey);
      return existing.node;
    }
    if (existing) {
      clearHeaderEntry(existing);
      store.delete(slotKey);
    }
    var button = el("button", "pill-btn management-trigger");
    button.type = "button";
    button.appendChild(svgMoreIcon());
    button.title = label;
    button.setAttribute("aria-label", label);
    var targetRef = {
      current: target,
      isActive: function () {
        return isMountedHeaderControl(store, slotKey, button, expectedScope);
      }
    };
    var show = wireManagement(button, targetRef);
    if (!show) return null;
    keep(button, dataKey);
    button.addEventListener("click", function (event) {
      var curTarget = targetRef.current;
      if (!curTarget || !targetRef.isActive() || !hasManagement(curTarget)) return;
      if (ui.manage?.opener === button.getAttribute("data-key")) {
        closeManagement();
        renderManagement();
      } else show(event, true);
    });
    store.set(slotKey, { node: button, targetRef: targetRef, dataKey: dataKey });
    return button;
  }

  function reconcileKeeperMark(existing, fresh) {
    if (!existing || !fresh) return fresh;
    if (existing.className !== fresh.className) existing.className = fresh.className;
    function slotOf(n) {
      var cls = String(n && n.className || "").split(/\s+/);
      if (cls.indexOf("dot") >= 0) return "dot";
      if (cls.indexOf("keeper-hold") >= 0) return "keeper-hold";
      if (cls.indexOf("keeper-lock") >= 0) return "keeper-lock";
      if (cls.indexOf("keeper-remote") >= 0) return "keeper-remote";
      return null;
    }
    var bySlot = new Map();
    Array.from(existing.children || []).forEach(function (ch) {
      var s = slotOf(ch);
      if (s) bySlot.set(s, ch);
    });
    var desired = [];
    Array.from(fresh.children || []).forEach(function (fch) {
      var s = slotOf(fch);
      var cur = s ? bySlot.get(s) : null;
      if (cur && cur.tagName === fch.tagName && cur.tag === fch.tag) {
        if (cur.className !== fch.className) cur.className = fch.className;
        if (cur.title !== fch.title) cur.title = fch.title;
        setNodeAttrIfChanged(cur, "aria-label", fch.getAttribute("aria-label"));
        setNodeAttrIfChanged(cur, "aria-hidden", fch.getAttribute("aria-hidden"));
        setNodeAttrIfChanged(cur, "role", fch.getAttribute("role"));
        if (s === "keeper-hold" || s === "keeper-remote") {
          setNodeTextIfChanged(cur, fch.textContent);
        }
        if (s === "keeper-remote") {
          var nextHref = fch.getAttribute("href") || fch.href || "";
          var curHref = cur.getAttribute("href") || cur.href || "";
          if (curHref !== nextHref) {
            cur.href = nextHref;
            cur.setAttribute("href", nextHref);
          }
        }
        desired.push(cur);
      } else {
        desired.push(fch);
      }
    });
    reconcileChildren(existing, desired);
    return existing;
  }

  function renderRoomHeader(room, narrow, threadControls) {
    var nextScope = "room:" + room.id;
    if (sheetHeaderState.scope !== nextScope) {
      clearSheetHeaderState();
      sheetHeaderState.scope = nextScope;
    }
    var subStore = sheetHeaderState.subNodes;
    var actStore = sheetHeaderState.actionNodes;
    var desiredSub = [];
    var activeSubKeys = new Set();
    var sameKeeper = Boolean(room.keeper && str(room.keeper).trim().toLowerCase() === str(room.name).trim().toLowerCase());
    sheetEl.classList.toggle("is-same-keeper", sameKeeper);

    if (!room.keeper) {
      var noKeeper = subStore.get("no-keeper");
      if (!noKeeper) {
        noKeeper = el("span", "reach", "No keeper");
        subStore.set("no-keeper", noKeeper);
      }
      desiredSub.push(noKeeper);
      activeSubKeys.add("no-keeper");
    } else {
      var keeper = data.keepers.get(room.keeper);
      var linkKey = "keeper-link:" + room.keeper;
      var linkEntry = subStore.get(linkKey);
      if (!linkEntry) {
        var link = el("button", "keeper-link", room.keeper);
        link.type = "button";
        link.setAttribute("aria-label", "Open keeper " + room.keeper);
        var ctx = { roomId: room.id, alias: room.keeper, scope: nextScope, slotKey: linkKey };
        link.addEventListener("click", function () {
          if (!isMountedHeaderControl(subStore, ctx.slotKey, link, ctx.scope)) return;
          var curRoom = roomById(ctx.roomId);
          if (!curRoom || ui.roomId !== ctx.roomId || curRoom.keeper !== ctx.alias) return;
          openKeeper(ctx.alias);
        });
        linkEntry = { node: link, ctx: ctx };
        subStore.set(linkKey, linkEntry);
      }
      linkEntry.ctx.roomId = room.id;
      linkEntry.ctx.alias = room.keeper;
      linkEntry.node.className = "keeper-link" + (sameKeeper ? " is-same-identity" : "");
      linkEntry.node.title = "Keeper · " + room.keeper;
      setNodeTextIfChanged(linkEntry.node, room.keeper);
      setNodeAttrIfChanged(linkEntry.node, "aria-label", "Open keeper " + room.keeper);
      keep(linkEntry.node, "keeper-link");
      desiredSub.push(linkEntry.node);
      activeSubKeys.add(linkKey);

      if (!keeper || keeper.reachable === false) {
        var statusText = keeper ? " · unreachable" : " · not registered";
        var statusNode = subStore.get("keeper-offline");
        if (!statusNode) {
          statusNode = el("span", "reach is-offline sheet-status-note", statusText);
          subStore.set("keeper-offline", statusNode);
        }
        setNodeTextIfChanged(statusNode, statusText);
        setNodeAttrIfChanged(statusNode, "title", "Keeper " + room.keeper + statusText);
        desiredSub.push(statusNode);
        activeSubKeys.add("keeper-offline");
      }
    }

    if (room.shutdown?.phase === "closing" || room.shutdown?.phase === "stopping") {
      var progress = room.shutdown;
      var count = list(progress.members).filter(function (m) { return m.park === "parked"; }).length;
      var progressNode = el("span", "reach", progress.phase === "closing"
        ? " · Checking in " + count + "/" + progress.members.length : " · Stopping");
      desiredSub.push(progressNode);
    }
    if (roomState(room) === "down") {
      var offered = list(room.management_menu).some(function (item) {
        return item && item.action === "room.reopen" && item.enabled === true;
      }) && actionAvailable("room.reopen");
      var downText = " · Room down" + (offered ? " · Reopen room in the ⋯ menu" : "");
      var downNode = subStore.get("room-down-note");
      if (!downNode) {
        downNode = el("span", "reach is-offline sheet-status-note", downText);
        subStore.set("room-down-note", downNode);
      }
      setNodeTextIfChanged(downNode, downText);
      setNodeAttrIfChanged(downNode, "title", downText.replace(/^ · /, ""));
      keep(downNode, "room-down-note");
      desiredSub.push(downNode);
      activeSubKeys.add("room-down-note");
    }

    Array.from(subStore.keys()).forEach(function (k) {
      if (!activeSubKeys.has(k)) {
        clearHeaderEntry(subStore.get(k));
        subStore.delete(k);
      }
    });
    reconcileChildren(sheetSub, desiredSub);

    var desiredActions = [];
    if (actStore.has("invite-sheet")) {
      clearHeaderEntry(actStore.get("invite-sheet"));
      actStore.delete("invite-sheet");
    }
    if (Array.isArray(threadControls)) {
      threadControls.forEach(function (ctrl) { if (ctrl) desiredActions.push(ctrl); });
    }

    if (isWorldMode()) {
      var mapBtn = actStore.get("tab-map");
      var mapLabel = ui.showMap ? "Focus" : "Map";
      if (!mapBtn) {
        var mapScope = nextScope;
        mapBtn = el("button", "pill-btn sheet-map-btn", mapLabel);
        mapBtn.type = "button";
        mapBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "tab-map", mapBtn, mapScope)) return;
          ui.reading = null;
          toggleRoomMapMode();
        });
        actStore.set("tab-map", mapBtn);
      }
      setNodeTextIfChanged(mapBtn, mapLabel);
      setNodeAttrIfChanged(mapBtn, "aria-pressed", ui.showMap ? "true" : "false");
      keep(mapBtn, "tab-map");
      desiredActions.push(mapBtn);
    } else if (actStore.has("tab-map")) {
      clearHeaderEntry(actStore.get("tab-map"));
      actStore.delete("tab-map");
    }

    if (narrow && isWorldMode()) {
      var expandBtn = actStore.get("sheet-expand");
      var expandLabel = ui.sheetExpanded ? (ui.showMap ? "Show map" : "Show room") : "Expand";
      if (!expandBtn) {
        var expandRoomId = room.id;
        var expandRoomScope = nextScope;
        expandBtn = el("button", "pill-btn sheet-expand-btn", expandLabel);
        expandBtn.type = "button";
        expandBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "sheet-expand", expandBtn, expandRoomScope)) return;
          if (ui.roomId !== expandRoomId || !roomById(expandRoomId) || viewport().w >= 900 || !isWorldMode()) return;
          if (ui.focusTransition) settleFocusTransition(ui.focusTransition);
          ui.sheetExpanded = !ui.sheetExpanded;
          render();
          focusKey("sheet-expand");
        });
        actStore.set("sheet-expand", expandBtn);
      }
      setNodeTextIfChanged(expandBtn, expandLabel);
      setNodeAttrIfChanged(expandBtn, "aria-pressed", ui.sheetExpanded ? "true" : "false");
      keep(expandBtn, "sheet-expand");
      desiredActions.push(expandBtn);
    } else if (actStore.has("sheet-expand")) {
      clearHeaderEntry(actStore.get("sheet-expand"));
      actStore.delete("sheet-expand");
    }

    var menu = syncHeaderManagementTrigger(actStore, "room-menu", { kind: "room", room: room.id, id: room.id, label: room.name, sheet: true }, nextScope);
    if (menu) desiredActions.push(menu);
    reconcileChildren(sheetActions, desiredActions);
  }

  function renderRoomBadges(room) {
    if (!roomBadgesEl) return;
    if (!room) {
      roomBadgesEl.hidden = true;
      roomBadgesEl.textContent = "";
      return;
    }
    var expectedScope = "room:" + room.id;
    var badgeStore = sheetHeaderState.badgeNodes;
    roomBadgesEl.hidden = false;
    var goalCount = roomOpenGoalCount(room);
    var noticesSplit = roomNoticesSplit(room);
    var actionableCount = noticesSplit.actionable.length;
    var infoCount = noticesSplit.informational.length;
    var memberCount = list(room.agents).length;
    var noticeLabel = actionableCount > 0 ? "Needs you" : "Notices";
    var noticeCount = actionableCount > 0 ? actionableCount : infoCount;
    var desired = [];

    function syncBadge(panel, key, iconKind, label, count, warn) {
      var entry = badgeStore.get(key);
      if (!entry) {
        var btn = el("button", "room-badge");
        btn.type = "button";
        btn.appendChild(svgBadgeIcon(iconKind));
        var lbl = el("span", "room-badge-label", label);
        var cnt = el("b", null, String(count));
        btn.appendChild(lbl);
        btn.appendChild(cnt);
        btn.setAttribute("aria-controls", "room-fly");
        entry = { node: btn, lbl: lbl, cnt: cnt };
        btn.addEventListener("click", function () {
          if (!isMountedHeaderControl(badgeStore, key, btn, expectedScope)) return;
          toggleRoomPanel(panel);
        });
        badgeStore.set(key, entry);
      }
      entry.node.className = "room-badge" + (warn ? " is-warn" : "");
      setNodeTextIfChanged(entry.lbl, label);
      setNodeTextIfChanged(entry.cnt, String(count));
      // A narrow panel shows only the glyph and count, so the name and tooltip carry the label.
      setNodeAttrIfChanged(entry.node, "aria-label", label + ", " + count);
      setNodeAttrIfChanged(entry.node, "title", label + " (" + count + ")");
      setNodeAttrIfChanged(entry.node, "aria-expanded", ui.roomPanel === panel ? "true" : "false");
      keep(entry.node, key);
      desired.push(entry.node);
    }

    syncBadge("goals", "tab-goals", "goals", "Goals", goalCount, false);
    syncBadge("needs", "tab-notices", "needs", noticeLabel, noticeCount, actionableCount > 0);
    syncBadge("members", "tab-members", "members", "Members", memberCount, false);

    var hideEntry = badgeStore.get("room-fly-hide");
    if (!hideEntry) {
      var hideBtn = el("button", "room-fly-hide");
      hideBtn.type = "button";
      hideBtn.title = "Hide panel (Esc)";
      hideBtn.setAttribute("aria-label", "Hide panel");
      hideBtn.appendChild(svgBadgeIcon("hide"));
      hideBtn.appendChild(el("span", null, "Hide"));
      hideEntry = { node: hideBtn };
      hideBtn.addEventListener("click", function () {
        if (!isMountedHeaderControl(badgeStore, "room-fly-hide", hideBtn, expectedScope)) return;
        hideRoomPanel(true);
      });
      badgeStore.set("room-fly-hide", hideEntry);
    }
    hideEntry.node.hidden = !ui.roomPanel;
    keep(hideEntry.node, "room-fly-hide");
    desired.push(hideEntry.node);

    reconcileChildren(roomBadgesEl, desired);
  }

  function renderKeeperHeader(alias, keeper) {
    var kInbox = keeper ? str(keeper.inbox) : "";
    var nextScope = "keeper:" + alias + "|" + kInbox;
    if (sheetHeaderState.scope !== nextScope) {
      clearSheetHeaderState();
      sheetHeaderState.scope = nextScope;
    }
    var subStore = sheetHeaderState.subNodes;
    var actStore = sheetHeaderState.actionNodes;
    var desiredSub = [];
    var activeSubKeys = new Set();

    var harnessText = keeper ? str(keeper.harness) : "";
    if (harnessText) {
      var harnessNode = subStore.get("harness");
      if (!harnessNode) {
        harnessNode = el("span", "reach", harnessText);
        subStore.set("harness", harnessNode);
      }
      setNodeTextIfChanged(harnessNode, harnessText);
      desiredSub.push(harnessNode);
      activeSubKeys.add("harness");
    }

    var freshMark = keeper ? Portal.keeperMark(keeper, true) : null;
    if (freshMark) {
      var markNode = reconcileKeeperMark(subStore.get("mark"), freshMark);
      subStore.set("mark", markNode);
      desiredSub.push(markNode);
      activeSubKeys.add("mark");
    } else {
      var unregNode = subStore.get("unregistered");
      if (!unregNode) {
        unregNode = el("span", "reach is-offline", "not registered");
        subStore.set("unregistered", unregNode);
      }
      desiredSub.push(unregNode);
      activeSubKeys.add("unregistered");
    }

    var keeperMenu = keeper ? syncHeaderManagementTrigger(subStore, "keeper-menu", { kind: "keeper", id: alias, label: alias, inbox: kInbox }, nextScope) : null;
    if (keeperMenu) {
      desiredSub.push(keeperMenu);
      activeSubKeys.add("keeper-menu");
    } else if (subStore.has("keeper-menu")) {
      clearHeaderEntry(subStore.get("keeper-menu"));
      subStore.delete("keeper-menu");
    }

    if (keeper && canStartRooms()) {
      var startEntry = subStore.get("keeper-start");
      if (!startEntry) {
        var sheetStartBtn = el("button", "pill-btn keeper-sheet-start", "+ Start room");
        sheetStartBtn.type = "button";
        sheetStartBtn.setAttribute("aria-controls", "room-start-panel");
        var startCtx = { alias: alias, inbox: kInbox, scope: nextScope };
        sheetStartBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        sheetStartBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedHeaderControl(subStore, "keeper-start", sheetStartBtn, startCtx.scope)) return;
          var liveKeeper = data.keepers.get(startCtx.alias);
          if (ui.roomId || ui.keeperAlias !== startCtx.alias || !liveKeeper || str(liveKeeper.inbox) !== startCtx.inbox || !canStartRooms()) return;
          if (ui.startRoom && ui.startRoom.orbitKey === startCtx.alias) {
            dismissFleetPanel(true);
            return;
          }
          var br = typeof sheetStartBtn.getBoundingClientRect === "function" ? sheetStartBtn.getBoundingClientRect() : null;
          var ax = br && br.width > 0 ? br.left : Math.max(24, viewport().w - sheetWidth() - 36);
          var ay = br && br.height > 0 ? br.bottom + 8 : 110;
          openStartRoom({ id: startCtx.alias, alias: startCtx.alias, keeper: liveKeeper }, ax, ay, "keeper-start-room:" + startCtx.alias);
        });
        startEntry = { node: sheetStartBtn, ctx: startCtx };
        subStore.set("keeper-start", startEntry);
      }
      startEntry.ctx.alias = alias;
      startEntry.ctx.inbox = kInbox;
      setNodeAttrIfChanged(startEntry.node, "aria-label", "Start room under " + alias);
      setNodeAttrIfChanged(startEntry.node, "aria-expanded", Boolean(ui.startRoom && ui.startRoom.orbitKey === alias) ? "true" : "false");
      keep(startEntry.node, "keeper-start-room:" + alias);
      desiredSub.push(startEntry.node);
      activeSubKeys.add("keeper-start");
    }

    if (keeper && canPlacePatch(alias)) {
      var placeEntry = subStore.get("keeper-place");
      if (!placeEntry) {
        var sheetPlaceBtn = el("button", "pill-btn keeper-sheet-place", "Place patch");
        sheetPlaceBtn.type = "button";
        var placeCtx = { alias: alias, inbox: kInbox, scope: nextScope };
        sheetPlaceBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        sheetPlaceBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedHeaderControl(subStore, "keeper-place", sheetPlaceBtn, placeCtx.scope)) return;
          var liveKeeper = data.keepers.get(placeCtx.alias);
          if (ui.roomId || ui.keeperAlias !== placeCtx.alias || !liveKeeper || str(liveKeeper.inbox) !== placeCtx.inbox || !canPlacePatch(placeCtx.alias)) return;
          startPlacePatch(placeCtx.alias, "keeper-place-patch:" + placeCtx.alias);
        });
        placeEntry = { node: sheetPlaceBtn, ctx: placeCtx };
        subStore.set("keeper-place", placeEntry);
      }
      placeEntry.ctx.alias = alias;
      placeEntry.ctx.inbox = kInbox;
      setNodeAttrIfChanged(placeEntry.node, "aria-label", "Place " + alias + " patch on map");
      keep(placeEntry.node, "keeper-place-patch:" + alias);
      desiredSub.push(placeEntry.node);
      activeSubKeys.add("keeper-place");
    }

    var keeperModelWorkerId = workerIdOfKeeper(keeper);
    if (keeper && keeper.model && keeperModelWorkerId) {
      var keeperModelInfo = compactModelSummary(keeper.model, alias);
      var keeperModelCls = "pill-btn keeper-sheet-model" +
        (keeperModelInfo.isPending ? " is-pending" : "") +
        (keeperModelInfo.isUnknown ? " is-unknown" : "") +
        (keeperModelInfo.isUnsupported ? " is-unsupported" : "");
      var keeperModelKey = "keeper-header-model:worker:" + keeperModelWorkerId;
      var modelEntry = subStore.get("keeper-model");
      if (!modelEntry) {
        var modelBtn = el("button", keeperModelCls, keeperModelInfo.text);
        modelBtn.type = "button";
        modelBtn.setAttribute("aria-haspopup", "dialog");
        var modelCtx = { alias: alias, inbox: kInbox, scope: nextScope, workerId: keeperModelWorkerId, key: keeperModelKey };
        modelBtn.addEventListener("pointerdown", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        });
        modelBtn.addEventListener("keydown", function (event) {
          if (event && (event.key === "Enter" || event.key === " ") && typeof event.stopPropagation === "function") {
            event.stopPropagation();
          }
        });
        modelBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          if (!isMountedHeaderControl(subStore, "keeper-model", modelBtn, modelCtx.scope)) return;
          var liveKeeper = data.keepers.get(modelCtx.alias);
          if (ui.roomId || ui.keeperAlias !== modelCtx.alias || !liveKeeper || str(liveKeeper.inbox) !== modelCtx.inbox || workerIdOfKeeper(liveKeeper) !== modelCtx.workerId) return;
          openModelPopover({ workerId: modelCtx.workerId, alias: modelCtx.alias, openerKey: modelCtx.key });
        });
        modelEntry = { node: modelBtn, ctx: modelCtx };
        subStore.set("keeper-model", modelEntry);
      }
      modelEntry.ctx.alias = alias;
      modelEntry.ctx.inbox = kInbox;
      modelEntry.ctx.workerId = keeperModelWorkerId;
      modelEntry.ctx.key = keeperModelKey;
      if (modelEntry.node.className !== keeperModelCls) modelEntry.node.className = keeperModelCls;
      setNodeTextIfChanged(modelEntry.node, keeperModelInfo.text);
      if (modelEntry.node.title !== keeperModelInfo.title) modelEntry.node.title = keeperModelInfo.title;
      setNodeAttrIfChanged(modelEntry.node, "aria-label", keeperModelInfo.ariaLabel);
      setNodeAttrIfChanged(modelEntry.node, "aria-expanded", Boolean(ui.modelPopover && ui.modelPopover.workerId === keeperModelWorkerId && ui.modelPopover.openerKey === keeperModelKey) ? "true" : "false");
      keep(modelEntry.node, keeperModelKey);
      desiredSub.push(modelEntry.node);
      activeSubKeys.add("keeper-model");
    }

    if (ui.rename && ui.rename.note) {
      var renameNote = subStore.get("rename-note");
      if (!renameNote) {
        renameNote = el("span", "keeper-rename-note", ui.rename.note);
        renameNote.setAttribute("role", "alert");
        subStore.set("rename-note", renameNote);
      }
      setNodeTextIfChanged(renameNote, ui.rename.note);
      desiredSub.push(renameNote);
      activeSubKeys.add("rename-note");
    }

    Array.from(subStore.keys()).forEach(function (k) {
      if (!activeSubKeys.has(k)) {
        clearHeaderEntry(subStore.get(k));
        subStore.delete(k);
      }
    });
    reconcileChildren(sheetSub, desiredSub);

    var desiredActions = [];
    if (viewport().w < 900 && isWorldMode()) {
      var expandKeeperBtn = actStore.get("sheet-expand");
      var expandLabel = ui.sheetExpanded ? "Show map" : "Expand";
      if (!expandKeeperBtn) {
        var expandKeeperAlias = alias;
        var expandKeeperScope = nextScope;
        expandKeeperBtn = el("button", "pill-btn sheet-expand-btn", expandLabel);
        expandKeeperBtn.type = "button";
        expandKeeperBtn.addEventListener("click", function () {
          if (!isMountedHeaderControl(actStore, "sheet-expand", expandKeeperBtn, expandKeeperScope)) return;
          if (ui.roomId || ui.keeperAlias !== expandKeeperAlias || viewport().w >= 900 || !isWorldMode()) return;
          ui.sheetExpanded = !ui.sheetExpanded;
          render();
          focusKey("sheet-expand");
        });
        actStore.set("sheet-expand", expandKeeperBtn);
      }
      setNodeTextIfChanged(expandKeeperBtn, expandLabel);
      setNodeAttrIfChanged(expandKeeperBtn, "aria-pressed", ui.sheetExpanded ? "true" : "false");
      keep(expandKeeperBtn, "sheet-expand");
      desiredActions.push(expandKeeperBtn);
    } else if (actStore.has("sheet-expand")) {
      clearHeaderEntry(actStore.get("sheet-expand"));
      actStore.delete("sheet-expand");
    }
    reconcileChildren(sheetActions, desiredActions);
  }

  function renderSheet() {
    var room = roomById(ui.roomId);
    var alias = room ? null : ui.keeperAlias;
    var view = composeView();
    if (openSnippet && (openSnippet.view !== view || (!room && !data.keepers.has(alias)))) { openSnippet.dialog.close(); openSnippet = null; }
    if (ui.reading !== view) ui.reading = null;
    readingPositions.forEach(function (_, id) { if (!data.rooms.has(id)) readingPositions.delete(id); });
    sheetEl.classList.toggle("reading", Boolean(ui.reading));
    var currentThread = ui.roomThread?.view === view ? ui.roomThread : null;
    var metricsHasThread = Boolean(ui.renderMetrics && ui.renderMetrics.capturedThread === ui.roomThread);
    if (!currentThread) saveReadingPosition(ui.roomThread, metricsHasThread ? ui.renderMetrics.threadPos : null);
    var position = ui.returnPosition || (currentThread && metricsHasThread && ui.renderMetrics.threadPos ? ui.renderMetrics.threadPos : threadPosition(currentThread));
    var prevFlyList = currentThread ? ui.roomFlyListEl : null;
    var prevFlyScope = currentThread ? ui.roomFlyScope : null;
    var flyScroll = prevFlyList ? (metricsHasThread ? ui.renderMetrics.flyScrollTop : (prevFlyList.scrollTop || 0)) : 0;
    ui.roomFlyListEl = null;
    ui.roomFlyScope = null;
    var prevSheetScroll = ui.renderMetrics ? ui.renderMetrics.sheetScrollTop : (sheetBody.scrollTop || 0);
    var sheetScroll = currentThread ? prevSheetScroll : 0;
    sheetEl.hidden = !room && !alias;
    sheetEl.classList.toggle("is-room-chat", Boolean(room));
    if (!room) sheetEl.classList.remove("is-same-keeper");
    sheetBody.textContent = "";
    sheetGoals.textContent = "";
    if (!room && !alias) clearSheetHeaderState();
    // A narrow panel truncates the title, so its tooltip carries the full name as well as the folder.
    sheetTitle.title = room ? [str(room.name), str(room.path)].filter(Boolean).join("\n") : "";
    if (room) {
      sheetEl.setAttribute("aria-label", "Room " + str(room.name));
      setNodeTextIfChanged(sheetTitle, str(room.name) || "room");
      var narrow = viewport().w < 900;
      if (ui.roomPanel !== "goals" && ui.roomPanel !== "needs" && ui.roomPanel !== "members") {
        ui.roomPanel = ui.showRoster ? "members" : null;
      }
      ui.showRoster = ui.roomPanel === "members";
      if (composeForm) composeForm.hidden = false;
      renderCompose(room, null);
      var threadControls = renderThread(room, null, null, position);
      renderRoomHeader(room, narrow, threadControls);
      renderRoomBadges(room);

      if (ui.roomPanel) {
        var fly = el("aside", "room-fly");
        fly.id = "room-fly";
        fly.setAttribute("aria-label", ui.roomPanel === "goals" ? "Goals" : ui.roomPanel === "needs" ? "Room notices" : "Members");
        var subhead = el("div", "room-fly-subhead");
        subhead.hidden = true;
        var flyList = el("div", "room-fly-list");
        var flySubScope = ui.roomPanel;
        if (ui.roomPanel === "goals") {
          flySubScope = buildGoalsFly(room, subhead, flyList);
        } else if (ui.roomPanel === "needs") {
          flyList.appendChild(noticesTabBlock(room));
        } else if (ui.roomPanel === "members") {
          var picker = renderInvitePicker(room);
          if (roomInviteMenu(room)) {
            var mHead = el("div", "room-fly-members-head");
            var addBtn = el("button", "pill-btn invite-sheet-toggle", "+ Add");
            addBtn.type = "button";
            addBtn.setAttribute("aria-label", "Add member");
            addBtn.setAttribute("aria-controls", "room-invite-picker");
            addBtn.setAttribute("aria-expanded", ui.inviteRoom === room.id ? "true" : "false");
            keep(addBtn, "invite-sheet");
            addBtn.addEventListener("click", function () {
              var opening = ui.inviteRoom !== room.id;
              ui.inviteRoom = opening ? room.id : null;
              ui.inviteOpener = opening ? "invite-sheet" : null;
              render();
              if (opening) focusInvitePicker(room); else focusKey("invite-sheet");
            });
            mHead.appendChild(addBtn);
            flyList.appendChild(mHead);
            // The picker is a small card anchored directly under + Add. The members panel already lies over
            // the conversation, so opening it never pushes the chat down.
            if (picker) flyList.appendChild(picker);
          }
          flyList.appendChild(membersBlock(room, roomInviteMenu(room) ? null : picker));
        }
        fly.appendChild(subhead);
        fly.appendChild(flyList);
        sheetBody.appendChild(fly);
        var nextFlyScope = room.id + "|" + ui.roomPanel + "|" + flySubScope;
        ui.roomFlyListEl = flyList;
        ui.roomFlyScope = nextFlyScope;
        flyList.scrollTop = prevFlyScope === nextFlyScope ? flyScroll : 0;
        if (ui.roomThread) ui.roomThread.tools = flyList;
      } else {
        var inlinePicker = renderInvitePicker(room);
        if (inlinePicker) {
          var pickerFly = el("aside", "room-fly is-invite-only");
          pickerFly.id = "room-fly";
          pickerFly.setAttribute("aria-label", "Add member");
          var pickerList = el("div", "room-fly-list");
          pickerList.appendChild(inlinePicker);
          pickerFly.appendChild(pickerList);
          sheetBody.appendChild(pickerFly);
        }
      }
      if (!currentThread) {
        if (prevSheetScroll > 0 || !ui.renderMetrics) sheetBody.scrollTop = 0;
      } else if (sheetScroll > 0) {
        sheetBody.scrollTop = sheetScroll;
      }
      return;
    }
    renderRoomBadges(null);
    if (composeForm) composeForm.hidden = !alias;
    if (!alias) ui.roomThread = null;
    if (alias) {
      var keeper = data.keepers.get(alias) || null;
      sheetEl.setAttribute("aria-label", "Keeper " + alias);
      if (ui.rename && ui.rename.alias !== alias) ui.rename = null;
      if (ui.rename) {
        sheetTitle.textContent = "";
        sheetTitle.appendChild(renameField(alias));
      } else {
        setNodeTextIfChanged(sheetTitle, alias);
      }
      // One line says who this is: the harness, a state mark, and the keeper's own menu.
      // The ring on the map already shows its rooms.
      renderKeeperHeader(alias, keeper);
      if (keeperThreadsReady()) renderThread(null, alias, keeper ? str(keeper.harness) : "", position);
      else sheetBody.appendChild(keeperTalkBlock(alias, "", []));
      if (keeper && keeper.model) {
        var keeperModelSection = block("Model");
        keeperModelSection.appendChild(modelControlBlock(
          keeper.model,
          keeper.model.worker_id || null,
          null,
          "keeper-model:" + alias
        ));
        sheetBody.appendChild(keeperModelSection);
      }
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
  // Completion keys run before bindComposerSend so Enter accepts a suggestion without sending,
  // and Escape closes only the popup without closing the room sheet.
  composeBody.addEventListener("keydown", function (event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (!completionOpen()) return;
    if (event.key === "ArrowDown") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      ui.completionIndex = (ui.completionIndex + 1) % ui.completions.length;
      renderCompletions();
      return;
    }
    if (event.key === "ArrowUp") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      ui.completionIndex = (ui.completionIndex - 1 + ui.completions.length) % ui.completions.length;
      renderCompletions();
      return;
    }
    if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.altKey)) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      applyCompletion(ui.completions[ui.completionIndex]);
      return;
    }
    if (event.key === "Escape") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      ui.completionDismissed = true;
      renderCompletions();
    }
  });
  Portal.bindComposerSend(composeBody, composeSend);
  /** The words in the box changed, by typing or by a control that writes them. */
  function composeEdited() {
    ui.composeMoved = false;
    ui.composeNote = "";
    ui.completionDismissed = false;
    if (ui.composeShown) {
      ui.drafts.set(ui.composeShown, composeBody.value);
      persistComposeDraft(ui.composeShown, composeBody.value);
    }
    var activeRoom = roomById(ui.roomId);
    if (activeRoom) {
      syncRoomKeeperBinding(activeRoom, composeBody.value, false);
      var prevKey = ui.roomLastSendKey.get(activeRoom.id);
      if (prevKey && ui.passing.has(prevKey)) {
        ui.passing.delete(prevKey);
        ui.notes.delete(prevKey);
      }
      ui.roomLastSendKey.delete(activeRoom.id);
    }
    // A line about the last send is done with once the operator writes the next words.
    var view = composeView();
    if (view) {
      var prevViewNote = ui.viewNotes.get(view);
      if (prevViewNote && prevViewNote.passing) ui.viewNotes.delete(view);
    }
    var planned = view ? planCompose(composeBody.value) : null;
    if (planned && planned.kind === "action") clearPassingNote(planned.name, planned.args);
    else if (ui.roomId) clearPassingNote("room.message", roomMessageArgs(ui.roomId, "", null));
    else if (ui.keeperAlias) clearPassingNote("keeper.message", keeperMessageArgs(ui.keeperAlias, ""));
    showComposeSend();
    autoGrowTextarea(composeBody);
    updateCompletions();
    renderComposeDeliveries(view);
  }
  composeBody.addEventListener("input", composeEdited);
  composeBody.addEventListener("focus", function () {
    if (ui.roomPanel) hideRoomPanel(false);
  });
  if (composeRoom) composeRoom.addEventListener("click", selectComposeRoom);
  if (composePrivate) composePrivate.addEventListener("click", selectComposePrivate);
  composeBody.addEventListener("click", function () { updateCompletions(); });
  composeBody.addEventListener("keyup", function (event) {
    if (event && (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End")) {
      updateCompletions();
    }
  });
  composeForm.addEventListener("submit", function (event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    var view = composeView();
    if (!view) return;
    var draftKey = composeDraftKey(view);
    var rawText = str(composeBody.value);
    ui.drafts.set(draftKey, rawText);
    persistComposeDraft(draftKey, rawText);
    var planned = planCompose(rawText);
    if (planned.kind === "empty") return;
    if (planned.kind === "error") {
      ui.composeNote = planned.message;
      showComposeSend();
      return;
    }
    if (planned.kind === "command") {
      ui.composeMoved = false;
      runSlashCommand(planned.name, planned.args, draftKey, rawText);
      return;
    }
    if (!canSend(planned)) {
      if (planned.name === "keeper.message") {
        ui.composeNote = "This keeper cannot be messaged right now.";
        showComposeSend();
      }
      return;
    }
    ui.composeMoved = false;
    ui.composeNote = "";
    ui.completions = [];
    ui.completionDismissed = false;
    renderCompletions();
    // G59 PR-B: clear ONLY the submitted draft immediately on valid dispatch and track strictly by sendId/requestId,
    // never matching by text or overwriting new typing.
    var roomAtSend = ui.roomId;
    var bindingSnapshot = roomAtSend ? (ui.roomKeeperBindings.get(roomAtSend) || null) : null;
    if (roomAtSend) ui.roomKeeperBindings.delete(roomAtSend);
    ui.drafts.delete(draftKey);
    composeBody.value = "";
    autoGrowTextarea(composeBody);
    updateCompletions();
    ui.viewNotes.delete(view);
    var entry = {
      sendId: "send-" + (++ui.composeSendSeq),
      view: view,
      draftKey: draftKey,
      roomId: roomAtSend,
      rawText: rawText,
      bindingSnapshot: bindingSnapshot,
      name: planned.name,
      args: planned.args,
      status: "sending",
      inFlight: false,
      requestId: null,
      reason: ""
    };
    ui.composeSends.push(entry);
    runComposeSend(entry, null);
  });
  // Defer background stream redraws while a pointer is held down so clicks never straddle a DOM swap.
  doc.addEventListener("pointerdown", function (event) {
    var pid = event && event.pointerId !== undefined ? event.pointerId : 0;
    ui.pointersDown.add(pid);
    if (ui.pointerSafetyTimer !== null && typeof root.clearTimeout === "function") root.clearTimeout(ui.pointerSafetyTimer);
    if (typeof root.setTimeout === "function") {
      ui.pointerSafetyTimer = root.setTimeout(function () {
        ui.pointerSafetyTimer = null;
        if (!ui.dragging) clearPointerGuard();
      }, 1500);
    }
  }, true);
  ["pointerup", "pointercancel"].forEach(function (name) {
    doc.addEventListener(name, function (event) {
      clearPointerGuard(event && event.pointerId !== undefined ? event.pointerId : 0);
    }, true);
  });
  if (typeof root.addEventListener === "function") {
    root.addEventListener("blur", function () {
      if (!ui.dragging) clearPointerGuard();
    });
  }
  var suppressNextOutsideClick = false;
  var suppressOutsideClickTimer = null;
  function armOutsideClickSuppression(event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    suppressNextOutsideClick = true;
    if (suppressOutsideClickTimer !== null && typeof root.clearTimeout === "function") {
      root.clearTimeout(suppressOutsideClickTimer);
      suppressOutsideClickTimer = null;
    }
    if (typeof root.setTimeout === "function") {
      suppressOutsideClickTimer = root.setTimeout(function () {
        suppressOutsideClickTimer = null;
        suppressNextOutsideClick = false;
      }, 400);
    }
  }
  // When an outside pointerdown dismisses the topmost overlay/menu, consume its paired click
  // so underlying controls (such as .focus-backdrop's closeAll) never fire and leave the room.
  doc.addEventListener("click", function (event) {
    if (!suppressNextOutsideClick) return;
    suppressNextOutsideClick = false;
    if (suppressOutsideClickTimer !== null && typeof root.clearTimeout === "function") {
      root.clearTimeout(suppressOutsideClickTimer);
      suppressOutsideClickTimer = null;
    }
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
    else if (event && typeof event.stopPropagation === "function") event.stopPropagation();
  }, true);

  doc.addEventListener("pointerdown", function (event) {
    if (ui.settingsPopover) {
      var spOpener = ui.settingsPopover.openerKey ? keyed.get(ui.settingsPopover.openerKey) : null;
      if (!containsNode(settingsPopoverEl, event.target) && !containsNode(spOpener, event.target)) {
        closeSettingsPopover(true);
        armOutsideClickSuppression(event);
      }
      return;
    }
    if (ui.rolePopover) {
      var rpOpener = ui.rolePopover.openerKey ? keyed.get(ui.rolePopover.openerKey) : null;
      if (!containsNode(rolePopoverEl, event.target) && !containsNode(rpOpener, event.target)) {
        closeRolePopover(true);
        armOutsideClickSuppression(event);
      }
      return;
    }
    if (ui.modelPopover) {
      var popOpener = ui.modelPopover.openerKey ? keyed.get(ui.modelPopover.openerKey) : null;
      if (!containsNode(modelPopoverEl, event.target) && !containsNode(popOpener, event.target)) {
        closeModelPopover(true);
        armOutsideClickSuppression(event);
      }
      return;
    }
    if (ui.manage) {
      var manageOpener = ui.manage.opener ? keyed.get(ui.manage.opener) : null;
      if (!containsNode(managementBox, event.target) && !containsNode(manageOpener, event.target)) {
        var manageReturnKey = ui.manage.focusKey || ui.manage.opener;
        closeManagement();
        managementBox.hidden = true;
        renderManagementNotice();
        if (manageReturnKey) focusKey(manageReturnKey);
        armOutsideClickSuppression(event);
      }
      return;
    }
  });
  // Use click rather than pointerdown: a redraw on pointerdown would
  // replace the room cap (or other control) before its own click can run.
  doc.addEventListener("click", function (event) {
    if ((ui.portalUpdate.confirm || ui.portalRestart.confirm) && !containsNode(portalBuildEl, event.target)) {
      closePortalConfirm(false);
    }
    if (ui.trafficOpen && !containsNode(trafficPanelEl, event.target) && !containsNode(trafficBtn, event.target) &&
        !(event.target && event.target.closest && event.target.closest(".traffic-packet"))) {
      closeTrafficPanel(false);
    }
    if (ui.sessionsOpen && !containsNode(sessionsPanelEl, event.target) && !containsNode(sessionsBtn, event.target)) {
      closeSessionsTray(false);
    }
    if ((!ui.archiveOpen && !ui.keeperOpen && !ui.startRoom) || ui.dragging ||
        event.target?.closest?.(".keeper-plus, .keeper-open-panel, .archive-box, .archive-panel, .room-start-orb, .room-start-inline, .is-unassigned-action, .keeper-sheet-start, .room-start-panel")) return;
    if (ui.keeperOpen && Portal.hasKeeperNameDraft(ui.keeperOpenView)) return;
    if (ui.startRoom && (ui.startRoom.pending || str(ui.startRoom.path).trim())) return;
    dismissFleetPanel(false);
  });
  function containsNode(container, node) {
    if (!container || !node) return false;
    if (container === node) return true;
    if (typeof container.contains === "function") return container.contains(node);
    var kids = container.children;
    if (!kids) return false;
    for (var i = 0; i < kids.length; i += 1) {
      if (containsNode(kids[i], node)) return true;
    }
    return false;
  }

  function dockConfirmOwnsEscape(event) {
    var c = ui.dockConfirm;
    if (!c) return false;
    if (c.surface === "notices") {
      return Boolean(ui.roomId && ui.roomId === c.roomId && ui.roomPanel === "needs" && keyed.get("room-notice-row:" + c.needId));
    }
    if (!ui.visit && sheetOpen() && viewport().w < 900) return false;
    var row = keyed.get("need-row:" + c.needId);
    if (!row) return false;
    if (ui.roomId && ui.roomPanel) {
      var source = (event && event.target && event.target !== doc && event.target !== body)
        ? event.target
        : doc.activeElement;
      return containsNode(row, source);
    }
    return true;
  }

  function dockAnswerOwnsEscape(event) {
    var ans = ui.dockAnswer;
    if (!ans) return false;
    if (ans.surface === "notices") {
      var roomRow = keyed.get("room-notice-row:" + ans.needId);
      return Boolean(roomRow && ui.roomPanel === "needs");
    }
    if (!ui.visit && sheetOpen() && viewport().w < 900) return false;
    var row = keyed.get("need-row:" + ans.needId);
    if (!row) return false;
    var source = (event && event.target && event.target !== doc && event.target !== body)
      ? event.target
      : doc.activeElement;
    return containsNode(row, source);
  }

  function dismissDockAnswer() {
    var ans = ui.dockAnswer;
    if (!ans) return false;
    var sendEntry = ui.blockerSends.get(ans.key);
    if (sendEntry && sendEntry.status === "sending") return false;
    ui.drafts.delete(fieldDraftKey(ans.roomId, ans.key));
    ui.blockerTouched.delete(ans.key);
    ui.dockAnswer = null;
    render();
    if (ans.surface === "notices") {
      if (!focusKey("room-notice-open-" + ans.key)) focusKey("tab-notices");
    } else {
      focusKey("open-" + ans.key);
    }
    return true;
  }

  doc.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || ui.dragging) return;
    if (event.key === "Tab" && (ui.settingsPopover || ui.rolePopover || ui.settingsOpen)) {
      var trapRoot = ui.settingsPopover ? settingsPopoverEl : ui.rolePopover ? rolePopoverEl : settingsGridEl;
      if (trapRoot && typeof trapRoot.querySelectorAll === "function") {
        var focusables = Array.from(trapRoot.querySelectorAll("button:not([disabled]), input:not([disabled])"));
        if (focusables.length > 0) {
          if (event.shiftKey && doc.activeElement === focusables[0]) {
            if (typeof event.preventDefault === "function") event.preventDefault();
            focusables[focusables.length - 1].focus();
            return;
          }
          if (!event.shiftKey && doc.activeElement === focusables[focusables.length - 1]) {
            if (typeof event.preventDefault === "function") event.preventDefault();
            focusables[0].focus();
            return;
          }
        }
      }
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && (ui.rolePopover || ui.settingsPopover)) {
      var listRoot = ui.settingsPopover ? settingsPopoverEl : rolePopoverEl;
      if (listRoot && typeof listRoot.querySelectorAll === "function" && containsNode(listRoot, event.target)) {
        var picks = Array.from(listRoot.querySelectorAll(".role-pick:not([disabled])"));
        var idx = picks.indexOf(event.target);
        if (idx >= 0 && picks.length > 0) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          var nextIdx = (idx + (event.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length;
          if (typeof picks[nextIdx].focus === "function") picks[nextIdx].focus();
          return;
        }
      }
    }
    if (event.key !== "Escape") return;
    if (openSnippet?.dialog?.open) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      openSnippet.dialog.close();
      return;
    }
    if (ui.overlapOpen && overlapChooserEl && !overlapChooserEl.hidden) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeOverlapChooser();
      return;
    }
    if (completionOpen()) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      ui.completionDismissed = true;
      renderCompletions();
      return;
    }
    if (ui.rename) {
      // Escape gives up the rename and leaves the keeper's sheet open.
      if (typeof event.preventDefault === "function") event.preventDefault();
      cancelRename();
      return;
    }
    if (ui.portalUpdate.confirm || ui.portalRestart.confirm) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closePortalConfirm(true);
      return;
    }
    if (ui.placePatch) {
      if (!ui.placePatch.pending) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        cancelPlacePatch(true);
      }
      return;
    }
    if (ui.movePreview) {
      var moveIntent = ui.movePreview.args ? intentOf(ui.movePreview.action || "keeper.assign", ui.movePreview.args) : null;
      if (!(moveIntent && moveIntent.pending)) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        closeMovePreview(true);
      }
      return;
    }
    if (ui.settingsPopover) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeSettingsPopover(true);
      return;
    }
    if (ui.settingsOpen) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      requestCloseSettingsGrid();
      return;
    }
    if (ui.sessionsOpen) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeSessionsTray(true);
      return;
    }
    if (ui.rolePopover) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeRolePopover(true);
      return;
    }
    if (ui.modelPopover) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeModelPopover(true);
      return;
    }
    if (ui.manage) {
      var opener = ui.manage.focusKey || ui.manage.opener;
      closeManagement();
      renderManagement();
      if (opener) focusKey(opener);
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      return;
    }
    if (ui.inviteRoom) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      closeInvitePicker();
      return;
    }
    if (ui.field) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      var fieldKey = ui.field;
      ui.field = null;
      render();
      focusKey("open-" + fieldKey);
      return;
    }
    if (dockConfirmOwnsEscape(event)) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      var dismissed = ui.dockConfirm;
      ui.dockConfirm = null;
      render();
      if (dismissed.surface === "notices") {
        if (!focusKey("room-notice-action:" + dismissed.needId + ":" + dismissed.action)) focusKey("tab-notices");
      } else {
        if (!focusKey("need-action:" + dismissed.needId + ":" + dismissed.action)) focusKey("needs-heading");
      }
      return;
    }
    if (dockAnswerOwnsEscape(event)) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      dismissDockAnswer();
      return;
    }
    if (ui.roomId && ui.roomPanel) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      var activeRoom = roomById(ui.roomId);
      var allGoals = activeRoom ? roomAllOpenGoals(activeRoom) : [];
      var detailEntry = ui.roomPanel === "goals"
        ? (ui.selectedGoalKey
          ? allGoals.find(function (entry) { return entry.key === ui.selectedGoalKey; }) || null
          : (allGoals.length === 1 ? allGoals[0] : null))
        : null;
      var criteriaSummary = detailEntry ? keyed.get("goal-criteria:" + detailEntry.key) : null;
      var openCriteria = criteriaSummary && criteriaSummary.parentNode && criteriaSummary.parentNode.open
        ? criteriaSummary.parentNode
        : null;
      if (openCriteria) {
        openCriteria.open = false;
        if (activeRoom && detailEntry) ui.goalCriteriaOpen.delete(activeRoom.id + "|" + detailEntry.key);
        if (criteriaSummary && typeof criteriaSummary.focus === "function") criteriaSummary.focus();
        return;
      }
      if (ui.roomPanel === "goals" && ui.selectedGoalKey && allGoals.length > 1) {
        backToGoalList();
        return;
      }
      hideRoomPanel(true);
      return;
    }
    if (ui.trafficHoverId && !ui.trafficOpen) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      var dismissedHover = ui.trafficHoverId;
      ui.trafficHoverId = null;
      ui.trafficPackets.forEach(function (pkt) {
        if (pkt.item && pkt.item.id === dismissedHover) {
          pkt.paused = false;
          if (pkt.el) pkt.el.classList.remove("is-paused");
        }
      });
      renderTrafficPreview();
      return;
    }
    if (ui.trafficOpen) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (ui.trafficInspectId) {
        var inspectOpener = ui.trafficInspectOpener;
        ui.trafficInspectId = null;
        ui.trafficInspectOpener = null;
        renderTrafficUi();
        focusKey(inspectOpener || "traffic-close");
      } else {
        closeTrafficPanel(true);
      }
      return;
    }
    if (ui.startRoom || ((ui.archiveOpen || ui.keeperOpen) && (!ui.roomId || ui.showMap) && (!ui.keeperAlias || viewport().w >= 900))) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      dismissFleetPanel(true);
      return;
    }
    // G59: bare Esc in an open room chat stays in the room (explicit Map or Close leaves).
    // Keeper sheets still dismiss on bare Esc.
    if (!ui.roomId && ui.keeperAlias) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeAll();
    }
  });
  if (typeof root.addEventListener === "function") {
    root.addEventListener("resize", function () {
      if (ui.focusTransition) {
        // Remap axis & sheet clearance synchronously BEFORE the browser paints the resized frame (#51055).
        retargetActiveTransition();
      }
      scheduleRender();
    });
  }
  if (typeof root.ResizeObserver === "function") {
    var dockClearObserver = new root.ResizeObserver(function () {
      syncDockClearance();
      if (isWorldMode() && (ui.keeperAlias || ui.roomId || ui.focusTransition) && !ui.sheetExpanded) {
        scheduleRender();
      }
    });
    if (dockEl) dockClearObserver.observe(dockEl);
    if (sheetEl) dockClearObserver.observe(sheetEl);
    var headerEl = typeof doc.querySelector === "function" ? doc.querySelector(".top-bar") : null;
    if (headerEl) dockClearObserver.observe(headerEl);
  }
  if (sheetEl && typeof sheetEl.addEventListener === "function") {
    sheetEl.addEventListener("transitionend", function (event) {
      if (event && event.target && event.target !== sheetEl) return;
      if (isWorldMode() && (ui.keeperAlias || (ui.roomId && ui.showMap)) && !ui.sheetExpanded) {
        scheduleRender();
      }
    });
  }
  installSheetGrip();

  var STATUS_TEXT = {
    connecting: "Connecting…",
    live: "Live",
    reconnecting: "Reconnecting… what you see may be out of date",
    failed: "Not connected",
    no_token: "No portal token"
  };

  // ── Authorized room ↔ keeper traffic (history, pinned inspection, live packets) ──
  var MAX_TRAFFIC_PACKETS = 8;
  var TRAFFIC_FLIGHT_MS = 2600;

  function trafficItems() {
    if (portal && typeof portal.traffic === "function") return list(portal.traffic());
    return list(data.traffic);
  }

  function findLiveKeeperByInbox(inbox) {
    if (!inbox || !data.keepers) return null;
    var matched = null;
    data.keepers.forEach(function (keeper) {
      if (!matched && keeper && keeper.inbox && keeper.inbox === inbox) matched = keeper;
    });
    return matched;
  }

  function trafficEventLabel(item) {
    if (!item) return "Exchange";
    if (item.route_kind === "keeper_ask") return item.event_type === "message_sent" && item.request_id ? "Ask" : "Resolution";
    if (item.route_kind === "visitor_reply") return "Reply";
    switch (item.event_type) {
      case "blocker_added": return "Blocker";
      case "blocker_withdrawn": return "Blocker withdrawn";
      case "goal_closed": return "Goal closed";
      case "worker_held": return "Worker held";
      case "room_reopened": return "Room reopened";
      case "room_resumed": return "Room resumed";
      default: return "Notice";
    }
  }

  function trafficDeliveryLabel(item) {
    if (!item) return "";
    if (item.delivery_state === "acknowledged") return "Acknowledged";
    if (item.delivery_state === "woken") return "Delivered";
    return "Posted";
  }

  function trafficEndpointText(endpoint) {
    if (!endpoint) return "Unknown";
    if (endpoint.kind === "keeper") {
      var alias = endpoint.alias || (endpoint.label && endpoint.label !== "Keeper" ? endpoint.label : "");
      return alias ? "Keeper " + alias : "Keeper";
    }
    var roomName = endpoint.label && endpoint.label !== "Room" ? endpoint.label : "";
    return roomName ? "Room " + roomName : "Room";
  }

  function trafficKeeperEndpoint(item) {
    if (!item) return null;
    if (item.from && item.from.kind === "keeper") return item.from;
    if (item.to && item.to.kind === "keeper") return item.to;
    return null;
  }

  function isCrossGroupExchange(item) {
    return Boolean(item && item.cross_group === true);
  }

  function resolveTrafficAnchors(item) {
    if (!item || item.routable !== true || !ui.layout || !ui.layout.rooms || !Array.isArray(ui.layout.orbits)) return null;
    if ((!isWorldMode() && viewport().w < 900) || (ui.roomId && !ui.showMap)) return null;
    if (!data.rooms.has(item.room_id)) return null;
    var roomSpot = ui.layout.rooms.get(item.room_id);
    var kEnd = trafficKeeperEndpoint(item);
    if (!roomSpot || !kEnd || typeof kEnd.inbox !== "string" || !kEnd.inbox) return null;
    if (!findLiveKeeperByInbox(kEnd.inbox)) return null;
    var orbitSpot = null;
    for (var i = 0; i < ui.layout.orbits.length; i += 1) {
      if (ui.layout.orbits[i].inbox === kEnd.inbox) { orbitSpot = ui.layout.orbits[i]; break; }
    }
    if (!orbitSpot) return null;
    var panX = ui.fleetPanX || 0;
    var roomPt = { x: roomSpot.x + panX, y: roomSpot.y };
    var keeperPt = { x: orbitSpot.x + panX, y: orbitSpot.y };
    return item.from && item.from.kind === "keeper"
      ? { from: keeperPt, to: roomPt }
      : { from: roomPt, to: keeperPt };
  }

  function renderTrafficPreview() {
    if (!trafficPreviewEl) return;
    if (!ui.trafficHoverId || ui.trafficOpen) {
      trafficPreviewEl.hidden = true;
      trafficPreviewEl.textContent = "";
      return;
    }
    var pkt = ui.trafficPackets.find(function (entry) { return entry && entry.item && entry.item.id === ui.trafficHoverId; });
    var item = pkt ? pkt.item : null;
    if (!item) {
      ui.trafficHoverId = null;
      trafficPreviewEl.hidden = true;
      trafficPreviewEl.textContent = "";
      return;
    }
    trafficPreviewEl.hidden = false;
    trafficPreviewEl.textContent = "";
    var route = trafficEndpointText(item.from) + " → " + trafficEndpointText(item.to);
    trafficPreviewEl.appendChild(el("p", "traffic-preview-route", route));
    var metaParts = [
      "#" + item.event_seq,
      trafficEventLabel(item),
      trafficDeliveryLabel(item)
    ];
    if (isCrossGroupExchange(item)) metaParts.push("cross-group");
    trafficPreviewEl.appendChild(el("p", "traffic-preview-meta", metaParts.join(" · ")));
    trafficPreviewEl.appendChild(el("p", "traffic-preview-body", item.summary || item.body || "(no text)"));
    trafficPreviewEl.appendChild(el("p", "traffic-preview-hint", "Click or press Enter to pin full detail"));
    var vp = viewport();
    var pxX = parseFloat(pkt.el && pkt.el.style && pkt.el.style.left) || (vp.w / 2);
    var pxY = parseFloat(pkt.el && pkt.el.style && pkt.el.style.top) || (vp.h / 2);
    var left = Math.max(12, Math.min(vp.w - 300, pxX + 18));
    var top = Math.max(64, Math.min(vp.h - 150, pxY - 12));
    trafficPreviewEl.style.left = px(left);
    trafficPreviewEl.style.top = px(top);
  }

  function clearTrafficPackets() {
    if (ui.trafficRaf !== null && typeof root.cancelAnimationFrame === "function") {
      root.cancelAnimationFrame(ui.trafficRaf);
      ui.trafficRaf = null;
    }
    ui.trafficPackets.forEach(function (pkt) {
      if (pkt.el && pkt.el.parentNode) pkt.el.parentNode.removeChild(pkt.el);
    });
    ui.trafficPackets = [];
    ui.trafficHoverId = null;
    renderTrafficPreview();
  }

  function removeTrafficPacket(pkt) {
    if (pkt.el && pkt.el.parentNode) pkt.el.parentNode.removeChild(pkt.el);
    ui.trafficPackets = ui.trafficPackets.filter(function (entry) { return entry !== pkt; });
    if (ui.trafficPackets.length === 0 && ui.trafficRaf !== null && typeof root.cancelAnimationFrame === "function") {
      root.cancelAnimationFrame(ui.trafficRaf);
      ui.trafficRaf = null;
    }
  }

  function positionTrafficPacket(pkt, t) {
    var anchors = resolveTrafficAnchors(pkt.item);
    if (!anchors) return false;
    var fx = anchors.from.x, fy = anchors.from.y;
    var tx = anchors.to.x, ty = anchors.to.y;
    var mx = (fx + tx) / 2;
    var my = (fy + ty) / 2;
    var dx = tx - fx, dy = ty - fy;
    var dist = Math.hypot(dx, dy) || 1;
    var lift = Math.min(72, Math.max(24, dist * 0.24));
    var cx = mx - (dy / dist) * lift;
    var cy = my + (dx / dist) * lift;
    var inv = 1 - t;
    var x = inv * inv * fx + 2 * inv * t * cx + t * t * tx;
    var y = inv * inv * fy + 2 * inv * t * cy + t * t * ty;
    pkt.el.style.left = px(x);
    pkt.el.style.top = px(y);
    return true;
  }

  function tickTrafficPackets(now) {
    ui.trafficRaf = null;
    if (prefersReducedMotion() || (!isWorldMode() && viewport().w < 900) || ui.roomId) {
      clearTrafficPackets();
      return;
    }
    var remaining = [];
    for (var i = 0; i < ui.trafficPackets.length; i += 1) {
      var pkt = ui.trafficPackets[i];
      var pinned = pkt.paused || ui.trafficInspectId === pkt.item.id;
      if (pkt.el) pkt.el.classList.toggle("is-paused", pinned);
      if (!pinned) {
        var dt = pkt.lastTick ? Math.max(0, Math.min(100, now - pkt.lastTick)) : 16;
        pkt.elapsed += dt;
      }
      pkt.lastTick = now;
      var t = Math.min(1, pkt.elapsed / TRAFFIC_FLIGHT_MS);
      if (!positionTrafficPacket(pkt, t) || (!pinned && t >= 1)) {
        if (pkt.el && pkt.el.parentNode) pkt.el.parentNode.removeChild(pkt.el);
        continue;
      }
      remaining.push(pkt);
    }
    ui.trafficPackets = remaining;
    if (ui.trafficPackets.length > 0 && typeof root.requestAnimationFrame === "function") {
      ui.trafficRaf = root.requestAnimationFrame(tickTrafficPackets);
    } else if (isWorldMode()) {
      try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
    }
  }

  function spawnTrafficPacket(item) {
    if (!trafficLayerEl || prefersReducedMotion()) return false;
    var anchors = resolveTrafficAnchors(item);
    if (!anchors) return false;
    if (ui.trafficPackets.some(function (pkt) { return pkt.item.id === item.id; })) return true;
    while (ui.trafficPackets.length >= MAX_TRAFFIC_PACKETS) {
      var victim = ui.trafficPackets.find(function (pkt) { return !pkt.paused && ui.trafficInspectId !== pkt.item.id; });
      if (!victim) break;
      removeTrafficPacket(victim);
    }
    var btn = el("button", "traffic-packet" +
      (item.from && item.from.kind === "keeper" ? " is-from-keeper" : " is-to-keeper") +
      (item.delivery_state === "acknowledged" ? " is-acknowledged" : ""));
    btn.type = "button";
    btn.setAttribute("data-traffic-id", item.id);
    var routeDesc = trafficEndpointText(item.from) + " to " + trafficEndpointText(item.to) + " · " +
      trafficEventLabel(item) + " · " + trafficDeliveryLabel(item);
    btn.setAttribute("aria-label", "Inspect exchange: " + routeDesc);
    btn.title = routeDesc;
    btn.appendChild(el("span", "traffic-packet-dot"));
    var pkt = { item: item, el: btn, elapsed: 0, lastTick: 0, paused: false };
    var showPreview = function () {
      pkt.paused = true;
      btn.classList.add("is-paused");
      btn.setAttribute("aria-describedby", "traffic-preview");
      ui.trafficHoverId = pkt.item.id;
      renderTrafficPreview();
    };
    var hidePreview = function () {
      pkt.paused = false;
      btn.removeAttribute("aria-describedby");
      if (ui.trafficHoverId === pkt.item.id) {
        ui.trafficHoverId = null;
        renderTrafficPreview();
      }
    };
    btn.addEventListener("mouseenter", showPreview);
    btn.addEventListener("mouseleave", hidePreview);
    btn.addEventListener("focus", showPreview);
    btn.addEventListener("blur", hidePreview);
    btn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      ui.trafficHoverId = null;
      renderTrafficPreview();
      inspectTraffic(pkt.item.id, "traffic-btn");
    });
    trafficLayerEl.appendChild(btn);
    positionTrafficPacket(pkt, 0);
    ui.trafficPackets.push(pkt);
    if (ui.trafficRaf === null && typeof root.requestAnimationFrame === "function") {
      ui.trafficRaf = root.requestAnimationFrame(tickTrafficPackets);
    }
    return true;
  }

  function syncTrafficMotion() {
    if (!portal || typeof portal.takeTrafficMotion !== "function") return;
    if (ui.trafficPackets.length > 0) {
      var latest = trafficItems();
      var byIdMap = new Map();
      latest.forEach(function (entry) { if (entry && entry.id) byIdMap.set(entry.id, entry); });
      var keptPackets = [];
      ui.trafficPackets.forEach(function (pkt) {
        var updated = byIdMap.get(pkt.item.id);
        if (!updated) {
          if (pkt.el && pkt.el.parentNode) pkt.el.parentNode.removeChild(pkt.el);
          if (ui.trafficHoverId === pkt.item.id) ui.trafficHoverId = null;
          return;
        }
        pkt.item = updated;
        if (pkt.el) pkt.el.classList.toggle("is-acknowledged", updated.delivery_state === "acknowledged");
        keptPackets.push(pkt);
      });
      ui.trafficPackets = keptPackets;
      if (ui.trafficPackets.length === 0 && ui.trafficRaf !== null && typeof root.cancelAnimationFrame === "function") {
        root.cancelAnimationFrame(ui.trafficRaf);
        ui.trafficRaf = null;
      }
      renderTrafficPreview();
    }
    var fresh = portal.takeTrafficMotion();
    if (!fresh.length) {
      if (prefersReducedMotion() || (!isWorldMode() && viewport().w < 900) || (ui.roomId && !ui.showMap)) clearTrafficPackets();
      return;
    }
    if (prefersReducedMotion()) {
      clearTrafficPackets();
      if (!ui.trafficOpen) ui.trafficUnread += fresh.length;
      return;
    }
    for (var i = 0; i < fresh.length; i += 1) {
      var item = fresh[i];
      var spawned = spawnTrafficPacket(item);
      if (!spawned && !ui.trafficOpen) ui.trafficUnread += 1;
    }
  }

  function openTrafficPanel(inspectId, openerKey) {
    ui.trafficOpen = true;
    ui.trafficUnread = 0;
    ui.trafficHoverId = null;
    renderTrafficPreview();
    if (inspectId !== undefined) {
      ui.trafficInspectId = inspectId;
      ui.trafficInspectOpener = openerKey || null;
    }
    renderTrafficUi();
    if (inspectId && trafficDetailEl && !trafficDetailEl.hidden) {
      focusKey("traffic-detail-close");
    } else if (trafficHeadingEl && typeof trafficHeadingEl.focus === "function") {
      trafficHeadingEl.focus();
    }
  }

  function closeTrafficPanel(restoreFocus) {
    if (!ui.trafficOpen) return;
    ui.trafficOpen = false;
    ui.trafficInspectId = null;
    ui.trafficInspectOpener = null;
    renderTrafficUi();
    if (restoreFocus) focusKey("traffic-btn");
  }

  function inspectTraffic(itemId, openerKey) {
    openTrafficPanel(itemId, openerKey || ("traffic-row:" + itemId));
  }

  function renderTrafficDetail(items) {
    if (!trafficDetailEl) return;
    var selected = ui.trafficInspectId
      ? items.find(function (entry) { return entry && entry.id === ui.trafficInspectId; })
      : null;
    if (!selected) {
      ui.trafficInspectId = null;
      trafficDetailEl.hidden = true;
      trafficDetailEl.textContent = "";
      return;
    }
    trafficDetailEl.hidden = false;
    trafficDetailEl.textContent = "";
    var head = el("div", "traffic-detail-head");
    var titleWrap = el("div", "traffic-detail-titles");
    var routeHeading = trafficEndpointText(selected.from) + " → " + trafficEndpointText(selected.to);
    titleWrap.appendChild(el("h3", "traffic-detail-title", routeHeading));
    var metaParts = [
      "#" + selected.event_seq,
      trafficEventLabel(selected),
      trafficDeliveryLabel(selected)
    ];
    if (isCrossGroupExchange(selected)) metaParts.push("cross-group");
    if (!selected.routable) metaParts.push("historical alias");
    titleWrap.appendChild(el("p", "traffic-detail-meta", metaParts.join(" · ")));
    head.appendChild(titleWrap);
    var closeDetail = el("button", "pill-btn", "Close detail");
    closeDetail.type = "button";
    keep(closeDetail, "traffic-detail-close");
    closeDetail.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      var opener = ui.trafficInspectOpener;
      ui.trafficInspectId = null;
      ui.trafficInspectOpener = null;
      renderTrafficUi();
      focusKey(opener || "traffic-close");
    });
    head.appendChild(closeDetail);
    trafficDetailEl.appendChild(head);

    var timings = el("dl", "traffic-detail-grid");
    var addField = function (term, value) {
      if (!value) return;
      timings.appendChild(el("dt", "", term));
      timings.appendChild(el("dd", "", value));
    };
    addField("From", trafficEndpointText(selected.from));
    addField("To", trafficEndpointText(selected.to));
    if (selected.actor) addField("Actor", selected.actor);
    addField("Recorded", selected.at);
    if (selected.attempted_at) addField("Transport", selected.attempted_at);
    if (selected.acknowledged_at) addField("Acknowledged", selected.acknowledged_at);
    trafficDetailEl.appendChild(timings);

    var bodyBox = el("p", "traffic-detail-body", selected.body || selected.summary || "(no text)");
    trafficDetailEl.appendChild(bodyBox);

    var actionsRow = el("div", "traffic-detail-actions");
    var hasRoom = Boolean(selected.room_id && data.rooms.has(selected.room_id));
    if (hasRoom) {
      var openRoomBtn = el("button", "pill-btn", "Open room");
      openRoomBtn.type = "button";
      openRoomBtn.addEventListener("click", function () {
        ui.trafficOpen = false;
        ui.trafficInspectId = null;
        openRoom(selected.room_id);
      });
      actionsRow.appendChild(openRoomBtn);
    }
    var kEnd = trafficKeeperEndpoint(selected);
    var liveKeeper = kEnd && kEnd.inbox ? findLiveKeeperByInbox(kEnd.inbox) : null;
    if (liveKeeper) {
      var openKeeperBtn = el("button", "pill-btn", "Open keeper " + liveKeeper.alias);
      openKeeperBtn.type = "button";
      openKeeperBtn.addEventListener("click", function () {
        ui.trafficOpen = false;
        ui.trafficInspectId = null;
        openKeeper(liveKeeper.alias);
      });
      actionsRow.appendChild(openKeeperBtn);
    } else if (kEnd) {
      actionsRow.appendChild(el("span", "traffic-detail-note",
        selected.routable ? "Original keeper session is not currently on the map." : "Legacy alias-only record (not routed on map)."));
    }
    if (actionsRow.childNodes.length > 0) trafficDetailEl.appendChild(actionsRow);
  }

  function renderTrafficUi() {
    if (!trafficBtn || !trafficPanelEl) return;
    var supported = Boolean(portal && typeof portal.loadTraffic === "function");
    var items = trafficItems();
    trafficBtn.hidden = !supported;
    if (!supported) {
      trafficPanelEl.hidden = true;
      return;
    }
    keep(trafficBtn, "traffic-btn");
    trafficBtn.setAttribute("aria-expanded", ui.trafficOpen ? "true" : "false");
    trafficBtn.textContent = ui.trafficUnread > 0 ? "Messages · " + ui.trafficUnread + " new" : "Messages";
    trafficBtn.classList.toggle("is-active", ui.trafficOpen);
    trafficBtn.classList.toggle("has-unread", ui.trafficUnread > 0);
    if (trafficCloseBtn) keep(trafficCloseBtn, "traffic-close");

    trafficPanelEl.hidden = !ui.trafficOpen;
    if (!ui.trafficOpen) return;
    syncDockClearance();

    if (trafficSubEl) {
      trafficSubEl.textContent = items.length > 0
        ? items.length + " confirmed keeper–room exchange" + (items.length === 1 ? "" : "s")
        : "Confirmed keeper–room exchanges";
    }
    renderTrafficDetail(items);

    if (trafficListEl) {
      trafficListEl.textContent = "";
      var initialError = ui.trafficLoadError || data.traffic_error;
      if (items.length === 0) {
        if (initialError) {
          var errItem = el("li", "traffic-empty traffic-empty-error");
          errItem.appendChild(el("p", "traffic-error-msg", "Could not load message history (" + initialError + ")."));
          var retryBtn = el("button", "pill-btn", ui.trafficRetrying ? "Retrying…" : "Retry");
          retryBtn.type = "button";
          retryBtn.disabled = ui.trafficRetrying;
          keep(retryBtn, "traffic-retry");
          retryBtn.addEventListener("click", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            if (ui.trafficRetrying || !portal || typeof portal.loadTraffic !== "function") return;
            ui.trafficRetrying = true;
            ui.trafficLoadError = "";
            renderTrafficUi();
            portal.loadTraffic({ limit: 50 }).then(function () {
              ui.trafficRetrying = false;
              renderTrafficUi();
            }).catch(function (error) {
              ui.trafficRetrying = false;
              ui.trafficLoadError = error && error.message ? error.message : "Could not load message history.";
              renderTrafficUi();
            });
          });
          errItem.appendChild(retryBtn);
          trafficListEl.appendChild(errItem);
        } else if (data.traffic_loaded === false) {
          trafficListEl.appendChild(el("li", "traffic-empty", "Loading confirmed keeper–room exchanges…"));
        } else {
          var empty = el("li", "traffic-empty",
            "No confirmed keeper–room exchanges yet. Private operator conversations stay in the keeper sheet.");
          trafficListEl.appendChild(empty);
        }
      } else {
        items.forEach(function (item) {
          var li = el("li", "traffic-item");
          var btn = el("button", "traffic-row" +
            (ui.trafficInspectId === item.id ? " is-selected" : "") +
            (item.delivery_state === "acknowledged" ? " is-acknowledged" : ""));
          btn.type = "button";
          btn.setAttribute("data-traffic-id", item.id);
          keep(btn, "traffic-row:" + item.id);
          var top = el("div", "traffic-row-top");
          var routeText = trafficEndpointText(item.from) + " → " + trafficEndpointText(item.to);
          top.appendChild(el("span", "traffic-row-route", routeText));
          var badges = el("span", "traffic-row-badges");
          badges.appendChild(el("span", "traffic-badge", trafficEventLabel(item)));
          badges.appendChild(el("span", "traffic-badge is-state-" + item.delivery_state, trafficDeliveryLabel(item)));
          if (isCrossGroupExchange(item)) badges.appendChild(el("span", "traffic-badge is-cross", "cross-group"));
          top.appendChild(badges);
          btn.appendChild(top);
          if (item.summary) btn.appendChild(el("p", "traffic-row-summary", item.summary));
          var foot = el("p", "traffic-row-meta",
            "#" + item.event_seq + " · " + clock(item.updated_at || item.at) +
            (!item.routable ? " · historical alias" : ""));
          btn.appendChild(foot);
          btn.addEventListener("click", function (event) {
            if (event && typeof event.stopPropagation === "function") event.stopPropagation();
            inspectTraffic(item.id, "traffic-row:" + item.id);
          });
          li.appendChild(btn);
          trafficListEl.appendChild(li);
        });
      }
    }

    if (trafficOlderBtn) {
      keep(trafficOlderBtn, "traffic-older");
      var hasMore = Boolean(portal && typeof portal.trafficHasMore === "function" && portal.trafficHasMore() && portal.trafficNextBefore());
      trafficOlderBtn.hidden = !hasMore;
      trafficOlderBtn.disabled = ui.trafficLoadingOlder;
      trafficOlderBtn.textContent = ui.trafficLoadingOlder ? "Loading…" : "Older messages";
    }
    if (trafficStatusEl) {
      trafficStatusEl.textContent = ui.trafficLoadError || (
        items.length > 0 && portal && typeof portal.trafficHasMore === "function" && !portal.trafficHasMore()
          ? "Beginning of history"
          : ""
      );
    }
    if (isWorldMode() && (!ui.roomId || ui.showMap)) {
      try { drawRegionsCanvas(clearingCanvas); } catch (error) { /* ignore */ }
    }
  }

  // ── Collapsed Available sessions & Empty rooms tray (read-only) ───────
  function availableSessionsList() {
    return list(data.available_sessions).filter(function (item) { return item && typeof item.id === "string"; });
  }

  function emptyUnassignedRoomsList() {
    return roomsList().filter(isEmptyUnassignedRoom);
  }

  function openSessionsTray(openerKey) {
    ui.sessionsOpen = true;
    ui.sessionsOpenerKey = openerKey || "sessions-btn";
    renderSessionsTray();
    if (sessionsPanelEl && typeof sessionsPanelEl.querySelector === "function") {
      var focusTarget = sessionsPanelEl.querySelector("#sessions-heading, button:not([disabled])");
      if (focusTarget && typeof focusTarget.focus === "function") focusTarget.focus();
    }
  }

  function closeSessionsTray(restoreFocus) {
    if (!ui.sessionsOpen) return;
    var opener = ui.sessionsOpenerKey || "sessions-btn";
    ui.sessionsOpen = false;
    renderSessionsTray();
    if (restoreFocus) focusKey(opener);
  }

  function renderSessionsTray() {
    if (!sessionsBtn || !sessionsPanelEl) return;
    var sessions = availableSessionsList();
    var emptyRooms = emptyUnassignedRoomsList();
    var hasAny = sessions.length > 0 || emptyRooms.length > 0;
    sessionsBtn.hidden = !hasAny || Boolean(ui.visit);
    if (!hasAny) {
      ui.sessionsOpen = false;
      sessionsPanelEl.hidden = true;
      sessionsPanelEl.textContent = "";
      return;
    }
    keep(sessionsBtn, "sessions-btn");
    sessionsBtn.setAttribute("aria-expanded", ui.sessionsOpen ? "true" : "false");
    sessionsBtn.classList.toggle("is-active", ui.sessionsOpen);
    var labelParts = [];
    if (sessions.length > 0) labelParts.push("Sessions (" + sessions.length + ")");
    if (emptyRooms.length > 0) labelParts.push("Empty rooms (" + emptyRooms.length + ")");
    sessionsBtn.textContent = labelParts.join(" · ");
    sessionsPanelEl.hidden = !ui.sessionsOpen;
    if (!ui.sessionsOpen) return;

    sessionsPanelEl.textContent = "";
    var head = el("div", "sessions-panel-head");
    var titleWrap = el("div");
    var heading = el("h2", "sessions-heading", "Available sessions");
    heading.id = "sessions-heading";
    heading.tabIndex = -1;
    titleWrap.appendChild(heading);
    titleWrap.appendChild(el("p", "sessions-sub", "Unattached sessions stay off maps until explicitly joined."));
    var closeBtn = el("button", "icon-btn sessions-close", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close sessions tray");
    keep(closeBtn, "sessions-close");
    closeBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      closeSessionsTray(true);
    });
    head.append(titleWrap, closeBtn);
    sessionsPanelEl.appendChild(head);

    if (sessions.length > 0) {
      var sec = el("section", "sessions-section");
      var secHead = el("div", "sessions-section-head");
      secHead.append(el("h3", "sessions-section-title", "Unattached sessions"), el("span", "sessions-count", String(sessions.length)));
      sec.appendChild(secHead);
      sec.appendChild(el("p", "sessions-sub", "Read-only inventory: exact-session attach is unavailable in this portal. Use a room's + menu to start or add a member, or join from the session's terminal."));
      var ul = el("ul", "sessions-list");
      sessions.forEach(function (session) {
        var li = el("li", "session-row is-readonly");
        li.setAttribute("data-session-id", session.id);
        var meta = el("div", "session-row-meta");
        var topLine = el("div", "session-row-top");
        topLine.append(
          el("span", "session-harness", str(session.harness) || "agent"),
          el("span", "session-label", str(session.label) || session.id)
        );
        var subLine = el("div", "session-row-sub");
        subLine.append(
          el("span", "session-host", "host: " + (str(session.host) || "local")),
          el("span", "session-state", str(session.state) || "Unattached")
        );
        meta.append(topLine, subLine);
        var roTag = el("span", "session-readonly", "Read-only");
        roTag.title = str(session.attach_reason) || "Exact-session attach is unavailable in this portal.";
        li.append(meta, roTag);
        ul.appendChild(li);
      });
      sec.appendChild(ul);
      sessionsPanelEl.appendChild(sec);
    }

    if (emptyRooms.length > 0) {
      var emptySec = el("section", "sessions-section");
      var emptyHead = el("div", "sessions-section-head");
      emptyHead.append(el("h3", "sessions-section-title", "Empty rooms (No keeper)"), el("span", "sessions-count", String(emptyRooms.length)));
      emptySec.appendChild(emptyHead);
      var emptyUl = el("ul", "sessions-list is-empty-rooms");
      emptyRooms.forEach(function (room) {
        var li = el("li", "session-row is-empty-room");
        var meta = el("div", "session-row-meta");
        meta.append(
          el("span", "session-label", str(room.name) || room.id),
          el("span", "session-state", (room.state === "down" ? "Down · " : "") + "0 members · No keeper")
        );
        var openBtn = el("button", "pill-btn", "Open");
        openBtn.type = "button";
        openBtn.setAttribute("aria-label", "Open empty room " + str(room.name));
        keep(openBtn, "empty-room-open:" + room.id);
        openBtn.addEventListener("click", function (event) {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          closeSessionsTray(false);
          openRoom(room.id);
        });
        li.append(meta, openBtn);
        emptyUl.appendChild(li);
      });
      emptySec.appendChild(emptyUl);
      sessionsPanelEl.appendChild(emptySec);
    }
  }

  if (sessionsPanelEl) {
    sessionsPanelEl.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
  }
  if (sessionsBtn) {
    sessionsBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (ui.sessionsOpen) closeSessionsTray(true);
      else openSessionsTray("sessions-btn");
    });
  }

  if (trafficPanelEl) {
    trafficPanelEl.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    });
  }
  if (trafficBtn) {
    trafficBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (ui.trafficOpen) closeTrafficPanel(true);
      else openTrafficPanel(undefined, "traffic-btn");
    });
  }
  if (trafficCloseBtn) {
    trafficCloseBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      closeTrafficPanel(true);
    });
  }
  if (trafficOlderBtn) {
    trafficOlderBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (ui.trafficLoadingOlder || !portal || typeof portal.loadTraffic !== "function") return;
      var cursor = typeof portal.trafficNextBefore === "function" ? portal.trafficNextBefore() : null;
      if (!cursor) return;
      ui.trafficLoadingOlder = true;
      ui.trafficLoadError = "";
      renderTrafficUi();
      portal.loadTraffic({ limit: 50, before: cursor, append: true }).then(function () {
        ui.trafficLoadingOlder = false;
        renderTrafficUi();
      }).catch(function (error) {
        ui.trafficLoadingOlder = false;
        ui.trafficLoadError = error && error.message ? error.message : "Could not load older messages.";
        renderTrafficUi();
      });
    });
  }

  // ── Free world camera interactions ──────────────────────────────────────────
  if (cameraZoomInBtn) {
    cameraZoomInBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      zoomCameraByFactor(1.2, null, null, true);
    });
  }
  if (cameraZoomOutBtn) {
    cameraZoomOutBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      zoomCameraByFactor(1 / 1.2, null, null, true);
    });
  }
  if (cameraFitBtn) {
    cameraFitBtn.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      fitCameraNow();
    });
  }

  var cameraPointers = new Map();
  var cameraPinch = null;
  var cameraPinchMoved = false;
  var cameraPanAnchor = null;
  function makeCameraPinchAnchor() {
    var pts = Array.from(cameraPointers.values());
    if (pts.length !== 2) return null;
    return {
      dist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2
    };
  }
  function isCameraGroundTarget(target) {
    if (!target || typeof target.closest !== "function") return true;
    return !target.closest(
      "button, a, input, select, textarea, .orbit-ring, .orbit-label, .orbit-anchor-stack, .orbit-control-pill, .orbit-diamond-pin, .room-start-inline, .room-orb, .cap-seat, " +
      ".map-alert, .room-start-orb, .keeper-plus, .archive-box, .keeper-open-panel, .archive-panel, .room-start-panel, .overlap-chooser, .place-patch-bar"
    );
  }
  if (stageEl && typeof stageEl.addEventListener === "function") {
    stageEl.addEventListener("pointerdown", function (event) {
      if (ui.overlapOpen && overlapChooserEl && !overlapChooserEl.hidden && (!event.target || !event.target.closest || !event.target.closest(".overlap-chooser"))) {
        closeOverlapChooser();
      }
      if (!isWorldMode() || (ui.roomId && !ui.showMap) || ui.dragging) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (ui.placePatch) {
        if (event.target && typeof event.target.closest === "function" && event.target.closest(".place-patch-bar, .camera-controls")) return;
        cameraPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (typeof stageEl.setPointerCapture === "function") {
          try { stageEl.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
        }
        if (cameraPointers.size === 1 && !ui.placePatch.pending) {
          ui.placePatch.pointerId = event.pointerId;
          ui.placePatch.pointerSnapshot = {
            pointerId: event.pointerId,
            x: ui.placePatch.x,
            y: ui.placePatch.y,
            note: ui.placePatch.note,
            requestId: ui.placePatch.requestId,
            requestArgsKey: ui.placePatch.requestArgsKey
          };
          var pView = projectionViewport();
          var wp = screenToWorld(event.clientX, event.clientY, ui.camera, pView.w, pView.h);
          var prevX = ui.placePatch.x;
          var prevY = ui.placePatch.y;
          setPlacePatchWorldPos(wp.x, wp.y);
          if (ui.placePatch && ui.placePatch.x === prevX && ui.placePatch.y === prevY) renderPlacePatchBar();
          cameraPanAnchor = null;
          cameraPinch = null;
          cameraPinchMoved = false;
        } else if (cameraPointers.size === 2) {
          restorePlacePatchPointerSnapshot();
          ui.placePatch.pointerId = null;
          cameraPinch = makeCameraPinchAnchor();
          cameraPinchMoved = false;
          cameraPanAnchor = null;
          ui.cameraPanning = true;
          body.classList.add("is-camera-panning");
        } else if (cameraPointers.size > 2) {
          ui.placePatch.pointerId = null;
          cameraPinch = null;
        }
        return;
      }
      if (!isCameraGroundTarget(event.target)) return;
      cameraPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (typeof stageEl.setPointerCapture === "function") {
        try { stageEl.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      }
      if (cameraPointers.size === 1) {
        cameraPanAnchor = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          moved: false
        };
        cameraPinch = null;
        cameraPinchMoved = false;
      } else if (cameraPointers.size === 2) {
        cameraPinch = makeCameraPinchAnchor();
        cameraPinchMoved = false;
        cameraPanAnchor = null;
        ui.cameraPanning = true;
        body.classList.add("is-camera-panning");
      } else if (cameraPointers.size > 2) {
        cameraPinch = null;
      }
    });
    stageEl.addEventListener("pointermove", function (event) {
      if (!cameraPointers.has(event.pointerId)) return;
      cameraPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!isWorldMode() || !ui.camera.initialized) return;
      if (cameraPointers.size === 2 && cameraPinch) {
        var pts = Array.from(cameraPointers.values());
        var dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        var midX = (pts[0].x + pts[1].x) / 2;
        var midY = (pts[0].y + pts[1].y) / 2;
        if (dist === cameraPinch.dist && midX === cameraPinch.midX && midY === cameraPinch.midY) return;
        var view = viewport();
        ui.camera.x -= (midX - cameraPinch.midX) / ui.camera.scale;
        ui.camera.y -= (midY - cameraPinch.midY) / ui.camera.scale;
        var ratio = dist / cameraPinch.dist;
        var next = zoomCameraAt(ui.camera, ui.camera.scale * ratio, midX, midY, view.w, view.h);
        ui.camera.x = next.x;
        ui.camera.y = next.y;
        ui.camera.scale = next.scale;
        cameraPinch = { dist: dist, midX: midX, midY: midY };
        cameraPinchMoved = true;
        applyCameraChange(false);
        return;
      }
      if (ui.placePatch && ui.placePatch.pointerId === event.pointerId && cameraPointers.size === 1) {
        var pmView = projectionViewport();
        var pmWorld = screenToWorld(event.clientX, event.clientY, ui.camera, pmView.w, pmView.h);
        setPlacePatchWorldPos(pmWorld.x, pmWorld.y);
        return;
      }
      if (cameraPanAnchor && cameraPanAnchor.pointerId === event.pointerId) {
        var dx = event.clientX - cameraPanAnchor.lastX;
        var dy = event.clientY - cameraPanAnchor.lastY;
        if (!cameraPanAnchor.moved && Math.hypot(event.clientX - cameraPanAnchor.startX, event.clientY - cameraPanAnchor.startY) >= 4) {
          cameraPanAnchor.moved = true;
          ui.cameraPanning = true;
          body.classList.add("is-camera-panning");
        }
        if (cameraPanAnchor.moved && (dx !== 0 || dy !== 0)) {
          cameraPanAnchor.lastX = event.clientX;
          cameraPanAnchor.lastY = event.clientY;
          ui.camera.x -= dx / ui.camera.scale;
          ui.camera.y -= dy / ui.camera.scale;
          applyCameraChange(false);
        }
      }
    });
    var endCameraPointer = function (event, cancelled) {
      if (!cameraPointers.has(event.pointerId)) return;
      cameraPointers.delete(event.pointerId);
      if (ui.placePatch && ui.placePatch.pointerId === event.pointerId) {
        if (cancelled) {
          restorePlacePatchPointerSnapshot(event.pointerId);
        } else {
          ui.placePatch.pointerId = null;
          ui.placePatch.pointerSnapshot = null;
          renderPlacePatchBar();
        }
      }
      if (cameraPanAnchor && cameraPanAnchor.pointerId === event.pointerId) {
        if (cameraPanAnchor.moved) persistWorldCamera(true);
        cameraPanAnchor = null;
      }
      if (cameraPointers.size === 2) {
        cameraPinch = makeCameraPinchAnchor();
      } else if (cameraPointers.size < 2) {
        if (cameraPinchMoved) persistWorldCamera(true);
        cameraPinch = null;
        cameraPinchMoved = false;
      }
      if (cameraPointers.size === 0) {
        ui.cameraPanning = false;
        body.classList.remove("is-camera-panning");
      }
    };
    stageEl.addEventListener("pointerup", function (event) { endCameraPointer(event, false); });
    stageEl.addEventListener("pointercancel", function (event) { endCameraPointer(event, true); });
    stageEl.addEventListener("lostpointercapture", function (event) { endCameraPointer(event, true); });
    stageEl.addEventListener("wheel", function (event) {
      if (!isWorldMode() || (ui.roomId && !ui.showMap) || !ui.camera.initialized) return;
      if (event.target && typeof event.target.closest === "function" &&
          event.target.closest(".archive-panel, .keeper-open-panel, .room-start-panel")) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      var deltaY = Number(event.deltaY) || 0;
      if (!deltaY) return;
      var factor = Math.exp(-deltaY * (event.ctrlKey ? 0.008 : 0.0018));
      zoomCameraByFactor(factor, event.clientX, event.clientY, false);
    }, { passive: false });
  }

  doc.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!isWorldMode() || !ui.camera.initialized || ui.roomId || ui.manage || ui.movePreview || ui.trafficOpen) return;
    var active = doc.activeElement;
    if (ui.placePatch) {
      if (active && typeof active.closest === "function" &&
          active.closest("input, textarea, select, [contenteditable], dialog")) return;
      var pKey = event.key;
      var pStep = event.shiftKey ? 160 : 40;
      if (pKey === "ArrowLeft") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        nudgePlacePatch(-pStep, 0);
        return;
      }
      if (pKey === "ArrowRight") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        nudgePlacePatch(pStep, 0);
        return;
      }
      if (pKey === "ArrowUp") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        nudgePlacePatch(0, -pStep);
        return;
      }
      if (pKey === "ArrowDown") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        nudgePlacePatch(0, pStep);
        return;
      }
      if (pKey === "Enter") {
        if (event.repeat) return;
        var isBtnOrControl = function (node) {
          if (!node) return false;
          var rawTag = typeof node.tagName === "string" ? node.tagName : (typeof node.tag === "string" ? node.tag : "");
          var tag = rawTag.toUpperCase();
          if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
          return Boolean(typeof node.closest === "function" && node.closest("button, a, input, textarea, select"));
        };
        if (isBtnOrControl(active) || isBtnOrControl(event.target)) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        confirmPlacePatch();
        return;
      }
      if (pKey === "+" || pKey === "=") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        zoomCameraByFactor(1.2, null, null, true);
        return;
      }
      if (pKey === "-" || pKey === "_") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        zoomCameraByFactor(1 / 1.2, null, null, true);
        return;
      }
      if (pKey === "0") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        fitCameraNow();
        return;
      }
      return;
    }
    if (active && typeof active.closest === "function" &&
        active.closest("input, textarea, select, [contenteditable], dialog, .sheet, .dock, .traffic-panel, .manage-menu, .move-preview, .overlap-chooser")) return;
    var key = event.key;
    if (key === "+" || key === "=") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      zoomCameraByFactor(1.2, null, null, true);
    } else if (key === "-" || key === "_") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      zoomCameraByFactor(1 / 1.2, null, null, true);
    } else if (key === "0") {
      if (typeof event.preventDefault === "function") event.preventDefault();
      fitCameraNow();
    } else if (
      (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") &&
      (!active || active === body || active === stageEl || active === doc.documentElement)
    ) {
      if (typeof event.preventDefault === "function") event.preventDefault();
      var step = 80 / ui.camera.scale;
      if (key === "ArrowLeft") ui.camera.x -= step;
      else if (key === "ArrowRight") ui.camera.x += step;
      else if (key === "ArrowUp") ui.camera.y -= step;
      else if (key === "ArrowDown") ui.camera.y += step;
      applyCameraChange(true);
    }
  });

  restorePersistedState();

  var portal = Portal.connect({
    pagedHistory: true,
    traffic: true,
    theme: "orrery",
    handoff: function () { return captureThemeHandoff(); },
    onChange: function (next) {
      data = next;
      ui.loaded = true;
      reconcileUncertainBatchFromStream(ui.settingsState);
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
