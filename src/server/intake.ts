import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensurePrivateSocketDir, privateSocketName } from "./socket-path.js";

// The server's intake socket, where tt hands it envelopes for the
// workers it owns. One JSON line in, one JSON line out.
//
// Each POSIX listener binds under a unique short private name inside its 0700
// directory, applies chmod 0600 there, and atomically renames onto the public
// socket pathname. Because Node's net.Server.close() unlinks the pathname it
// originally bound, closing an old listener never removes a replacement placed
// at the public pathname.

export type IntakeMessage =
  | {
      type: "deliver";
      worker_id: string;
      generation: number;
      token: string;
      batch_token: string;
      text: string;
    }
  | { type: "poke" };

export type IntakeAnswer = { outcome: "queued" } | { outcome: "ok" } | { outcome: "failed"; error: string };

export interface IntakeServer {
  readonly socketPath: string;
  /**
   * Verifies the public socket still points to the bound inode; rebinds if it
   * was reaped or replaced, otherwise refreshes its timestamps periodically so
   * age-based /tmp cleaners do not remove it. Returns true if it rebound.
   */
  ensureListening(): Promise<boolean>;
  close(): Promise<void>;
}

export interface StartIntakeOptions {
  /** Override for tests; defaults to 10 minutes. */
  touchIntervalMs?: number;
  now?: () => number;
  uid?: number;
}

const MAX_LINE_BYTES = 256 * 1024;
export const DEFAULT_SOCKET_TOUCH_INTERVAL_MS = 10 * 60_000;

interface BoundListener {
  server: net.Server;
  connections: Set<net.Socket>;
  publicPath: string;
  dir: string;
  dev: number;
  ino: number;
  isPipe: boolean;
}

function createIntakeNetServer(
  accept: (message: IntakeMessage) => IntakeAnswer | Promise<IntakeAnswer>
): { server: net.Server; connections: Set<net.Socket> } {
  // Connections are tracked so closing the server never waits on an idle client.
  const connections = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    connections.add(connection);
    connection.on("close", () => connections.delete(connection));
    // Decoding on the stream keeps a multibyte character split across chunks intact.
    connection.setEncoding("utf8");
    let buffer = "";
    let accepted = false;
    let answered = false;
    const answer = (reply: IntakeAnswer) => {
      if (answered) return;
      answered = true;
      connection.end(`${JSON.stringify(reply)}\n`);
    };
    connection.on("error", () => {});
    connection.on("data", (chunk: string) => {
      // One request per connection; anything after it is ignored.
      if (accepted || answered) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) return answer({ outcome: "failed", error: "too_large" });
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      accepted = true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, end));
      } catch {
        return answer({ outcome: "failed", error: "bad_request" });
      }
      const message = parsed as Record<string, unknown> | null;
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        return answer({ outcome: "failed", error: "bad_request" });
      }
      if (message.type === "poke") {
        // Content-free wakeup: carries no command, worker id, or authority.
        const keys = Object.keys(message);
        if (keys.length !== 1) return answer({ outcome: "failed", error: "bad_request" });
        Promise.resolve().then(() => accept({ type: "poke" }))
          .then(answer, () => answer({ outcome: "failed", error: "internal" }));
        return;
      }
      if (message.type !== "deliver" || typeof message.worker_id !== "string" ||
          !Number.isInteger(message.generation) || typeof message.token !== "string" ||
          typeof message.batch_token !== "string" || typeof message.text !== "string") {
        return answer({ outcome: "failed", error: "bad_request" });
      }
      // A throw from accept, synchronous or not, answers failed instead of hanging.
      Promise.resolve().then(() => accept(message as unknown as IntakeMessage))
        .then(answer, () => answer({ outcome: "failed", error: "internal" }));
    });
  });
  return { server, connections };
}

function assertSocketOrAbsent(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isSocket()) {
      throw new Error(`Refusing to replace non-socket at ${filePath}.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function closeListenerOnly(listener: BoundListener): Promise<void> {
  return new Promise<void>((done) => {
    listener.server.close(() => done());
    for (const connection of listener.connections) connection.destroy();
  });
}

function unlinkIfSameInode(listener: BoundListener): void {
  if (listener.isPipe) return;
  try {
    const stat = fs.lstatSync(listener.publicPath);
    if (stat.isSocket() && stat.dev === listener.dev && stat.ino === listener.ino) {
      fs.unlinkSync(listener.publicPath);
    }
  } catch { /* already removed or inaccessible */ }
}

function bindIntakeListener(
  socketPath: string,
  accept: (message: IntakeMessage) => IntakeAnswer | Promise<IntakeAnswer>,
  uid?: number
): Promise<BoundListener> {
  if (socketPath.startsWith("\\\\.\\pipe\\")) {
    const { server, connections } = createIntakeNetServer(accept);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        resolve({ server, connections, publicPath: socketPath, dir: "", dev: 0, ino: 0, isPipe: true });
      });
    });
  }

  const dir = ensurePrivateSocketDir(path.dirname(socketPath), { recursive: true, uid });
  const publicName = path.basename(socketPath);
  const publicPath = path.join(dir, publicName);
  assertSocketOrAbsent(publicPath);

  const privatePath = path.join(dir, privateSocketName(publicName, randomBytes(2).toString("hex")));
  const { server, connections } = createIntakeNetServer(accept);

  return new Promise((resolve, reject) => {
    server.once("error", (error) => {
      try { fs.rmSync(privatePath, { force: true }); } catch { /* ignore */ }
      reject(error);
    });
    server.listen(privatePath, () => {
      try {
        fs.chmodSync(privatePath, 0o600);
        assertSocketOrAbsent(publicPath);
        fs.renameSync(privatePath, publicPath);
        const stat = fs.lstatSync(publicPath);
        resolve({ server, connections, publicPath, dir, dev: stat.dev, ino: stat.ino, isPipe: false });
      } catch (error) {
        try { fs.rmSync(privatePath, { force: true }); } catch { /* ignore */ }
        server.close(() => reject(error));
        for (const connection of connections) connection.destroy();
      }
    });
  });
}

export async function startIntakeServer(
  socketPath: string,
  accept: (message: IntakeMessage) => IntakeAnswer | Promise<IntakeAnswer>,
  options: StartIntakeOptions = {}
): Promise<IntakeServer> {
  const now = options.now ?? (() => Date.now());
  const touchIntervalMs = options.touchIntervalMs ?? DEFAULT_SOCKET_TOUCH_INTERVAL_MS;
  let current = await bindIntakeListener(socketPath, accept, options.uid);
  let closed = false;
  let lastTouch = now();

  const touchTimestamps = () => {
    if (current.isPipe) return;
    const timestamp = new Date(now());
    try {
      fs.utimesSync(current.publicPath, timestamp, timestamp);
      fs.utimesSync(current.dir, timestamp, timestamp);
      lastTouch = now();
    } catch { /* rebind on next check if missing */ }
  };

  return {
    get socketPath() {
      return current.publicPath;
    },
    async ensureListening(): Promise<boolean> {
      if (closed || current.isPipe) return false;
      let healthy = false;
      try {
        const stat = fs.lstatSync(current.publicPath);
        healthy = stat.isSocket() && stat.dev === current.dev && stat.ino === current.ino;
      } catch {
        healthy = false;
      }
      if (healthy) {
        if (now() - lastTouch >= touchIntervalMs) touchTimestamps();
        return false;
      }
      const previous = current;
      const next = await bindIntakeListener(previous.publicPath, accept, options.uid);
      if (closed) {
        await closeListenerOnly(next);
        unlinkIfSameInode(next);
        return false;
      }
      current = next;
      lastTouch = now();
      // previous bound a unique private pathname that was already renamed away,
      // so closing previous never unlinks the newly-bound publicPath.
      await closeListenerOnly(previous);
      return true;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const listener = current;
      await closeListenerOnly(listener);
      unlinkIfSameInode(listener);
    }
  };
}

/**
 * Sends a content-free `{ type: "poke" }` wakeup to the live server intake
 * socket so pending durable control requests run immediately instead of
 * waiting for the 30s tick. Best-effort: returns false if unreachable.
 */
export function sendIntakePoke(socketPath: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    socket.once("error", () => finish(false));
    socket.once("connect", () => {
      socket.write('{"type":"poke"}\n');
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end)) as { outcome?: unknown };
        finish(reply.outcome === "ok");
      } catch {
        finish(false);
      }
    });
    socket.once("close", () => finish(false));
  });
}
