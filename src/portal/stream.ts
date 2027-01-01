import { randomUUID } from "node:crypto";
import { MESSAGE_PREVIEW_BYTES, type MessagePreviewMarks } from "../message-limits.js";
import { PORTAL_API, readPortalProfile, readPortalSnapshot } from "../portal-model.js";
import type { KeeperConversationMessage, PortalTrafficItem, RoomEvent } from "../types.js";
import { hasPortalTrafficAccess, hasPortalWorldAccess, type PortalDataSection } from "./theme.js";

export type PortalSnapshot = ReturnType<typeof readPortalSnapshot>;

export interface PortalMessage extends MessagePreviewMarks {
  seq: number;
  room_id: string;
  from: string | null;
  to: string | null;
  recipients: string[] | null;
  at: string;
  body: string;
  keeper_alias: string | null;
  resolves: string | null;
  client_request_id?: string;
}

export type PortalRemovedKind = "room" | "keeper" | "worker" | "set" | "shared_goal";

export type PortalStreamEventKind =
  | "room"
  | "archived_rooms"
  | "available_sessions"
  | "keeper"
  | "keeper_roster"
  | "worker"
  | "settings_batches"
  | "set"
  | "shared_goal"
  | "needs"
  | "portal"
  | "message"
  | "keeper_message"
  | "traffic"
  | "traffic_removed"
  | "world"
  | "removed"
  | "reset";

export interface PortalStreamEnvelope {
  api: typeof PORTAL_API;
  launch: string;
  rev: number;
  kind: PortalStreamEventKind;
  payload: unknown;
}

export interface PortalStreamOptions {
  dataDir: string;
  keeperMessages?: boolean;
  traffic?: boolean;
  eventPollMs?: number;
  modelPollMs?: number;
  maxBuffer?: number;
  launchId?: string;
  /** The portal process itself: its build and what can be done to it. Read on every model poll; omitted when absent. */
  readPortal?: () => unknown;
  readSnapshot?: () => PortalSnapshot;
  readRoomEvents?: (afterEventSeq: number, limit: number) => RoomEvent[];
  readEventCursor?: () => number;
}

export interface PortalSubscribeOptions {
  after?: number;
  launch?: string;
  allowedData: ReadonlySet<PortalDataSection>;
  onEvent: (event: PortalStreamEnvelope) => void;
}

interface Subscriber {
  allowedData: ReadonlySet<PortalDataSection>;
  onEvent: (event: PortalStreamEnvelope) => void;
}

const DEFAULT_EVENT_POLL_MS = 250;
const DEFAULT_MODEL_POLL_MS = 2000;
const DEFAULT_MAX_BUFFER = 1000;
const EVENT_BATCH_SIZE = 500;

export function eventToPortalMessage(event: RoomEvent): PortalMessage {
  return {
    seq: event.event_seq,
    room_id: event.room_id,
    from: event.from_agent_id,
    to: event.to_agent_id,
    recipients: event.payload?.recipients ?? null,
    at: event.created_at,
    body: event.payload?.body ?? "",
    ...(event.payload?.body_truncated ? { body_bytes: event.payload.body_bytes, body_truncated: true } : {}),
    keeper_alias: event.payload?.keeper_alias ?? null,
    resolves: event.payload?.resolves ?? null,
    ...(event.payload?.client_request_id ? { client_request_id: event.payload.client_request_id } : {})
  };
}

export function filterPortalSnapshot(
  snapshot: PortalSnapshot,
  allowedData: ReadonlySet<PortalDataSection>,
  launch: string,
  rev: number,
  portal?: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    api: PORTAL_API,
    launch,
    rev,
    generated_at: snapshot.generated_at,
    operator: snapshot.operator
  };
  // About the portal itself, not a room or worker: every theme receives it.
  if (portal !== undefined) out.portal = portal;
  if (allowedData.has("needs")) out.needs = snapshot.needs;
  if (allowedData.has("keepers")) {
    out.keepers = snapshot.keepers;
    out.keeper_menu = snapshot.keeper_menu;
    out.starting_keepers = snapshot.starting_keepers;
  }
  if (allowedData.has("rooms")) { out.rooms = snapshot.rooms; out.archived_rooms = snapshot.archived_rooms; }
  if (allowedData.has("sets")) out.sets = snapshot.sets;
  if (allowedData.has("shared_goals")) out.shared_goals = snapshot.shared_goals;
  if (allowedData.has("workers")) {
    out.workers = snapshot.workers;
    out.workers_problem = snapshot.workers_problem;
    out.available_sessions = snapshot.available_sessions;
    if (snapshot.settings_batches !== undefined) out.settings_batches = snapshot.settings_batches;
  }
  if (hasPortalWorldAccess(allowedData) && snapshot.world !== undefined) {
    out.world = snapshot.world;
  }
  return out;
}

function sectionForRemovedKind(kind: PortalRemovedKind): PortalDataSection {
  switch (kind) {
    case "room": return "rooms";
    case "keeper": return "keepers";
    case "worker": return "workers";
    case "set": return "sets";
    case "shared_goal": return "shared_goals";
  }
}

export function eventMatchesAllowedData(
  event: PortalStreamEnvelope,
  allowedData: ReadonlySet<PortalDataSection>
): boolean {
  switch (event.kind) {
    case "reset": return true;
    case "portal": return true;
    case "archived_rooms":
    case "room": return allowedData.has("rooms");
    case "keeper_roster":
    case "keeper": return allowedData.has("keepers");
    case "available_sessions":
    case "worker":
    case "settings_batches": return allowedData.has("workers");
    case "set": return allowedData.has("sets");
    case "shared_goal": return allowedData.has("shared_goals");
    case "needs": return allowedData.has("needs");
    case "message": return allowedData.has("messages");
    case "keeper_message": return allowedData.has("keeper_messages");
    case "traffic":
    case "traffic_removed": return hasPortalTrafficAccess(allowedData);
    case "world": return hasPortalWorldAccess(allowedData);
    case "removed": {
      const payload = event.payload as { kind?: PortalRemovedKind } | null;
      return payload?.kind ? allowedData.has(sectionForRemovedKind(payload.kind)) : false;
    }
  }
}

export class PortalStream {
  readonly launch: string;
  private readonly eventPollMs: number;
  private readonly modelPollMs: number;
  private readonly maxBuffer: number;
  private readonly readSnapshotFn: () => PortalSnapshot;
  private readonly readRoomEventsFn: (afterEventSeq: number, limit: number) => RoomEvent[];
  private readonly readEventCursorFn: () => number;

  private rev = 0;
  private evictedUpToRev = 0;
  private readonly ring: PortalStreamEnvelope[] = [];
  private lastSnapshot: PortalSnapshot | null = null;
  private lastPortal: unknown;
  private lastEventCursor: number | null = null;
  private keeperMessageCursor: number | null = null;
  private trafficCursor: number | null = null;
  private readonly subscribers = new Set<Subscriber>();
  private eventTimer: NodeJS.Timeout | null = null;
  private modelTimer: NodeJS.Timeout | null = null;
  private backgroundPolls = 0;
  private closed = false;

  constructor(private readonly options: PortalStreamOptions) {
    this.launch = options.launchId ?? randomUUID();
    this.eventPollMs = options.eventPollMs ?? DEFAULT_EVENT_POLL_MS;
    this.modelPollMs = options.modelPollMs ?? DEFAULT_MODEL_POLL_MS;
    this.maxBuffer = Math.max(1, options.maxBuffer ?? DEFAULT_MAX_BUFFER);
    this.readSnapshotFn = options.readSnapshot ?? (() => readPortalSnapshot(options.dataDir));
    this.readRoomEventsFn = options.readRoomEvents ?? ((afterEventSeq, limit) =>
      readPortalProfile(options.dataDir, service => service?.getHostEvents({ after_event_seq: afterEventSeq, limit, preview_bytes: MESSAGE_PREVIEW_BYTES }) ?? []));
    this.readEventCursorFn = options.readEventCursor ?? (() =>
      readPortalProfile(options.dataDir, service => service?.getHostEventCursor() ?? 0));
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get pollCount(): number {
    return this.backgroundPolls;
  }

  get currentRev(): number {
    return this.rev;
  }

  isPolling(): boolean {
    return this.eventTimer !== null || this.modelTimer !== null;
  }

  getSnapshot(allowedData: ReadonlySet<PortalDataSection>): Record<string, unknown> {
    if (this.lastSnapshot === null) {
      this.initializeBaseline();
    } else {
      this.syncModelAndEvents();
    }
    return filterPortalSnapshot(this.lastSnapshot!, allowedData, this.launch, this.rev, this.lastPortal);
  }

  subscribe(options: PortalSubscribeOptions): () => void {
    if (this.closed) {
      return () => {};
    }

    const wantsResume = options.after !== undefined || options.launch !== undefined;
    const launchMismatch = wantsResume && options.launch !== this.launch;
    if (this.lastSnapshot === null) {
      this.initializeBaseline();
    } else {
      this.syncModelAndEvents();
    }

    const subscriber: Subscriber = {
      allowedData: options.allowedData,
      onEvent: options.onEvent
    };

    if (launchMismatch) {
      this.deliverToSubscriber(subscriber, this.makeResetEnvelope());
    } else if (options.after !== undefined) {
      if (options.after > this.rev || options.after < this.evictedUpToRev) {
        this.deliverToSubscriber(subscriber, this.makeResetEnvelope());
      } else {
        for (const buffered of this.ring) {
          if (buffered.rev > options.after) {
            this.deliverToSubscriber(subscriber, buffered, true);
          }
        }
      }
    }

    this.subscribers.add(subscriber);
    if (this.subscribers.size === 1) {
      this.startPolling();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) {
        this.stopPolling();
      }
    };
  }

  /** Trigger a synchronous poll step (mainly for deterministic testing). */
  syncNow(): void {
    if (this.closed) return;
    if (this.lastSnapshot === null) {
      this.initializeBaseline();
      return;
    }
    this.syncModelAndEvents();
  }

  close(): void {
    this.closed = true;
    this.stopPolling();
    this.subscribers.clear();
  }

  private initializeBaseline(): void {
    const snapshot = this.readSnapshotFn();
    this.lastSnapshot = snapshot;
    this.diffPortal(false);
    this.lastEventCursor = snapshot.rev;
    this.refreshKeeperMessageCursor();
    this.refreshTrafficCursor();
  }

  private startPolling(): void {
    if (this.closed) return;
    if (this.eventTimer === null) {
      this.eventTimer = setInterval(() => {
        if (this.subscribers.size === 0 || this.closed) return;
        this.backgroundPolls += 1;
        try {
          this.pollRoomEvents();
        } catch {
          // Transient read errors (for example SQLITE_BUSY) must not crash the portal.
        }
      }, this.eventPollMs);
      this.eventTimer.unref();
    }
    if (this.modelTimer === null) {
      this.modelTimer = setInterval(() => {
        if (this.subscribers.size === 0 || this.closed) return;
        this.backgroundPolls += 1;
        try {
          this.syncModelAndEvents();
        } catch {
          // Transient read errors must not crash the portal.
        }
      }, this.modelPollMs);
      this.modelTimer.unref();
    }
  }

  private stopPolling(): void {
    if (this.eventTimer !== null) {
      clearInterval(this.eventTimer);
      this.eventTimer = null;
    }
    if (this.modelTimer !== null) {
      clearInterval(this.modelTimer);
      this.modelTimer = null;
    }
  }

  private pollRoomEvents(): void {
    if (this.lastSnapshot === null) {
      this.initializeBaseline();
      return;
    }
    const { sawEvents, overflowed } = this.drainRoomEvents();
    if (overflowed || this.drainKeeperMessages() || this.drainTraffic()) {
      this.handleOverflow();
      return;
    }
    if (sawEvents) {
      this.diffModel();
    }
  }

  private syncModelAndEvents(): void {
    const { overflowed } = this.drainRoomEvents();
    if (overflowed || this.drainKeeperMessages() || this.drainTraffic()) {
      this.handleOverflow();
      return;
    }
    this.diffModel();
  }

  private drainRoomEvents(): { sawEvents: boolean; overflowed: boolean } {
    if (this.lastEventCursor === null) {
      this.lastEventCursor = this.readEventCursorFn();
      return { sawEvents: false, overflowed: false };
    }

    let sawEvents = false;
    let totalFetched = 0;
    const cap = this.maxBuffer + 1;

    while (true) {
      const remainingBudget = Math.min(EVENT_BATCH_SIZE, cap - totalFetched);
      if (remainingBudget <= 0) {
        return { sawEvents, overflowed: true };
      }
      const batch = this.readRoomEventsFn(this.lastEventCursor, remainingBudget);
      if (batch.length === 0) break;
      sawEvents = true;
      totalFetched += batch.length;
      if (totalFetched >= cap) {
        return { sawEvents: true, overflowed: true };
      }
      for (const event of batch) {
        this.lastEventCursor = event.event_seq;
        if (event.event_type === "message_sent") {
          this.pushEvent("message", {
            room_id: event.room_id,
            message: eventToPortalMessage(event)
          });
        }
      }
      if (batch.length < remainingBudget) break;
    }

    return { sawEvents, overflowed: false };
  }

  private refreshKeeperMessageCursor(): void {
    if (!this.options.keeperMessages) return;
    this.keeperMessageCursor = readPortalProfile(this.options.dataDir, service => service?.keeperConversationCursor() ?? 0);
  }

  private drainKeeperMessages(): boolean {
    if (this.keeperMessageCursor === null) return false;
    const cursor = this.keeperMessageCursor;
    const messages: KeeperConversationMessage[] = readPortalProfile(this.options.dataDir, service =>
      service?.listKeeperConversation({ after: cursor, limit: this.maxBuffer + 1, preview_bytes: MESSAGE_PREVIEW_BYTES }) ?? []);
    if (messages.length > this.maxBuffer) return true;
    // Aliases can be reassigned between polls. Publish the keeper's new
    // identity first so the client can fence and reopen its conversation.
    const isCurrent = (message: KeeperConversationMessage) => this.lastSnapshot?.keepers.some(keeper =>
      keeper.alias === message.alias && keeper.inbox === message.inbox);
    if (messages.some(message => !isCurrent(message))) this.diffModel();
    for (const message of messages) {
      this.keeperMessageCursor = message.seq;
      if (isCurrent(message)) this.pushEvent("keeper_message", { alias: message.alias, message });
    }
    return false;
  }

  private refreshTrafficCursor(): void {
    if (!this.options.traffic) return;
    this.trafficCursor = readPortalProfile(this.options.dataDir, service => service?.getPortalTrafficCursor() ?? 0);
  }

  private drainTraffic(): boolean {
    if (this.trafficCursor === null) return false;
    const cursor = this.trafficCursor;
    type TrafficEmit =
      | { kind: "traffic"; item: PortalTrafficItem; animate: boolean }
      | { kind: "traffic_removed"; id: string };
    const result = readPortalProfile(this.options.dataDir, service => {
      if (!service) return { overflow: false, cursor, events: [] as TrafficEmit[] };
      const changes = service.listPortalTrafficChangesSince(cursor, this.maxBuffer + 1);
      if (changes.length > this.maxBuffer) {
        return { overflow: true, cursor, events: [] as TrafficEmit[] };
      }
      let nextCursor = cursor;
      const events: TrafficEmit[] = [];
      for (const change of changes) {
        nextCursor = change.rev;
        if (change.op === "remove") {
          events.push({ kind: "traffic_removed", id: change.item_id });
          continue;
        }
        const item = service.getPortalTrafficItem(change.item_id);
        if (item) {
          const animate = change.first_confirm_rev !== null && change.first_confirm_rev > cursor;
          events.push({ kind: "traffic", item, animate });
        }
      }
      return { overflow: false, cursor: nextCursor, events };
    });
    if (result.overflow) return true;
    this.trafficCursor = result.cursor;
    for (const entry of result.events) {
      if (entry.kind === "traffic_removed") {
        this.pushEvent("traffic_removed", { id: entry.id });
      } else {
        this.pushEvent("traffic", { item: entry.item, animate: entry.animate });
      }
    }
    return false;
  }

  private handleOverflow(): void {
    const snapshot = this.readSnapshotFn();
    this.lastSnapshot = snapshot;
    this.diffPortal(false);
    this.lastEventCursor = snapshot.rev;
    this.refreshKeeperMessageCursor();
    this.refreshTrafficCursor();
    this.rev += 1;
    this.evictedUpToRev = this.rev;
    this.ring.length = 0;
    const resetEnvelope = this.makeResetEnvelope();
    for (const subscriber of this.subscribers) {
      this.deliverToSubscriber(subscriber, resetEnvelope);
    }
  }

  private diffModel(): void {
    const prev = this.lastSnapshot;
    const next = this.readSnapshotFn();
    this.lastSnapshot = next;
    this.diffPortal(prev !== null);
    if (this.lastEventCursor === null) {
      this.lastEventCursor = next.rev;
    }
    if (!prev) return;

    this.diffCollection("room", prev.rooms, next.rooms, item => item.id);
    if (JSON.stringify(prev.archived_rooms) !== JSON.stringify(next.archived_rooms)) {
      this.pushEvent("archived_rooms", next.archived_rooms);
    }
    this.diffCollection("keeper", prev.keepers, next.keepers, item => item.alias);
    // Keepers still starting and the ways to start one change with the server, not with any one keeper.
    const roster = (snapshot: PortalSnapshot) => ({ starting_keepers: snapshot.starting_keepers, keeper_menu: snapshot.keeper_menu });
    if (JSON.stringify(roster(prev)) !== JSON.stringify(roster(next))) this.pushEvent("keeper_roster", roster(next));
    this.diffCollection("worker", prev.workers, next.workers, item => item.id);
    if (JSON.stringify(prev.available_sessions ?? []) !== JSON.stringify(next.available_sessions ?? [])) {
      this.pushEvent("available_sessions", next.available_sessions ?? []);
    }
    if (JSON.stringify(prev.settings_batches ?? []) !== JSON.stringify(next.settings_batches ?? [])) {
      this.pushEvent("settings_batches", next.settings_batches ?? []);
    }
    this.diffCollection("set", prev.sets, next.sets, item => item.name);
    this.diffCollection("shared_goal", prev.shared_goals, next.shared_goals, item => item.id);

    if (JSON.stringify(prev.needs) !== JSON.stringify(next.needs)) {
      this.pushEvent("needs", next.needs);
    }
    if (JSON.stringify(prev.world ?? null) !== JSON.stringify(next.world ?? null)) {
      this.pushEvent("world", next.world ?? null);
    }
  }

  /** The portal's own state is small and read from this process and one file, so it is compared whole. */
  private diffPortal(announce: boolean): void {
    if (!this.options.readPortal) return;
    let next: unknown;
    try { next = this.options.readPortal(); } catch { return; }
    const changed = JSON.stringify(next) !== JSON.stringify(this.lastPortal);
    this.lastPortal = next;
    if (changed && announce) this.pushEvent("portal", next);
  }

  private diffCollection<T>(
    kind: PortalRemovedKind,
    prevItems: T[],
    nextItems: T[],
    keyOf: (item: T) => string
  ): void {
    const prevMap = new Map<string, string>();
    for (const item of prevItems) {
      prevMap.set(keyOf(item), JSON.stringify(item));
    }
    const nextKeys = new Set<string>();
    for (const item of nextItems) {
      const key = keyOf(item);
      nextKeys.add(key);
      const serialized = JSON.stringify(item);
      if (prevMap.get(key) !== serialized) {
        this.pushEvent(kind, item);
      }
    }
    for (const oldKey of prevMap.keys()) {
      if (!nextKeys.has(oldKey)) {
        this.pushEvent("removed", { kind, id: oldKey });
      }
    }
  }

  private pushEvent(kind: Exclude<PortalStreamEventKind, "reset">, payload: unknown): void {
    this.rev += 1;
    const envelope: PortalStreamEnvelope = {
      api: PORTAL_API,
      launch: this.launch,
      rev: this.rev,
      kind,
      payload
    };
    this.ring.push(envelope);
    if (this.ring.length > this.maxBuffer) {
      const dropped = this.ring.shift()!;
      this.evictedUpToRev = dropped.rev;
    }
    for (const subscriber of this.subscribers) {
      this.deliverToSubscriber(subscriber, envelope);
    }
  }

  private makeResetEnvelope(): PortalStreamEnvelope {
    return {
      api: PORTAL_API,
      launch: this.launch,
      rev: this.rev,
      kind: "reset",
      payload: null
    };
  }

  private deliverToSubscriber(subscriber: Subscriber, event: PortalStreamEnvelope, isReplay = false): void {
    if (!eventMatchesAllowedData(event, subscriber.allowedData)) return;
    const delivered = isReplay && event.kind === "traffic" && event.payload && typeof event.payload === "object"
      ? { ...event, payload: { ...(event.payload as Record<string, unknown>), replay: true, animate: false } }
      : event;
    try {
      subscriber.onEvent(delivered);
    } catch {
      // A broken consumer callback must not disrupt other subscribers or polling.
    }
  }
}
