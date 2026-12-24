import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SqliteDatabase } from "./sqlite.js";
import { withImmediateTransaction } from "./db.js";

export interface BridgeConfig {
  alias: string;
  inbox: string;
  origin: string;
  mailbox: string;
  token: string;
}

interface OutgoingFile {
  name: string;
  media_type: string;
  base64: string;
}

interface Mail {
  id: string;
  from: string;
  to: string;
  authority: "none";
  body: string;
  created_at: string | number;
  thread: string;
  reply_to: string | null;
  artifacts: { id: string; size: number; sha256: string; name: string; media_type: string }[];
}

interface Row {
  seq: number;
  inbox: string;
  origin: string;
  mailbox: string;
  remote_id: string;
  payload: Uint8Array;
  response: Uint8Array | null;
  state: string;
  failure: string | null;
}

function privateFile(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 16_384 ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    ) {
      throw new Error("Use a private, owner-only Canopy file.");
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function bridgeConfig(file: string): BridgeConfig {
  let config: BridgeConfig;
  try {
    config = JSON.parse(privateFile(file).toString());
  } catch {
    throw new Error("Cannot read private Canopy config. Check JSON, ownership and mode 0600.");
  }
  if (
    !config ||
    ![config.alias, config.inbox, config.origin, config.mailbox, config.token].every(
      (x) => typeof x === "string" && x.length && !/\s/.test(x)
    )
  )
    throw new Error("Invalid Canopy config.");
  let url: URL;
  try {
    url = new URL(config.origin);
  } catch {
    throw new Error("Invalid Canopy origin.");
  }
  if (
    url.origin !== config.origin ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  ) {
    throw new Error("Use an HTTPS origin without path or credentials. Only 127.0.0.1 allows lab HTTP.");
  }
  return config;
}

// Local cache encryption is independent of rotating network credentials.
function cacheKey(dir: string, create: boolean) {
  const file = path.join(dir, "canopy.key");
  if (create) {
    try {
      fs.writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const key = privateFile(file);
  if (key.length !== 32) throw new Error("Invalid Canopy cache key.");
  return key;
}

function context(row: Pick<Row, "origin" | "mailbox" | "remote_id" | "inbox">, field: string) {
  return Buffer.from(JSON.stringify([row.origin, row.mailbox, row.remote_id, row.inbox, field]));
}

function fileContext(origin: string, mailbox: string, artifact: Mail["artifacts"][number]) {
  return Buffer.from(JSON.stringify(["attachment", origin, mailbox, artifact.id, artifact.sha256, artifact.size]));
}

function seal(key: Buffer, aad: Buffer, text: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]);
}

function open(key: Buffer, aad: Buffer, data: Uint8Array) {
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(aad);
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
}

export type KeeperCall = (
  operation: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<{
  sha256?: string;
  principal?: string;
  text?: string;
  base64?: string;
  authority?: string;
  id?: string;
  item?: Mail | null;
  items?: Mail[];
  state?: string;
  error?: string;
}>;

export class CanopyUnauthorized extends Error {}
export class CanopyUnavailable extends Error {}

export function keeperClient(config: BridgeConfig): KeeperCall {
  return async (operation, input, signal) => {
    const response = await fetch(
      config.origin +
        (["whoami", "get_artifact", "put_artifact"].includes(operation) ? "/v1/" : "/keeper/") +
        operation,
      {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35_000)]) : AbortSignal.timeout(35_000),
        headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
        body: JSON.stringify(input)
      }
    ).catch(() => {
      throw new CanopyUnavailable("Connection unavailable.");
    });
    if (response.status >= 500) throw new CanopyUnavailable("Service busy.");
    if (response.status === 401) throw new CanopyUnauthorized("Canopy credential refused (HTTP 401).");
    if (response.status === 404 && ["receive", "complete", "get_artifact"].includes(operation))
      return { error: "not_found" };
    if (!response.ok && response.status !== 409 && response.status !== 429)
      throw new Error(`Canopy ${operation} refused (HTTP ${response.status}).`);
    // Bound decompressed bytes even for a bad endpoint. The largest valid
    // responses are a 50-item pending page and a 256 KiB text artifact.
    const chunks: Buffer[] = [];
    let bytes = 0;
    if (!response.body) throw new CanopyUnavailable("Missing response.");
    try {
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) throw new Error("Canopy response too large.");
        chunks.push(Buffer.from(chunk));
      }
    } catch {
      throw new CanopyUnavailable("Incomplete or oversized Canopy response.");
    }
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new CanopyUnavailable("Incomplete Canopy response.");
    }
    if (response.status === 429 && !(operation === "put_artifact" && value?.error === "artifact_quota"))
      throw new CanopyUnavailable("Service busy.");
    if (!response.ok && !value?.error) throw new Error("Unexpected Canopy conflict.");
    return value;
  };
}

export class CanopyMailbox {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly dir: string,
    readonly inbox: string,
    private readonly current: () => void,
    private readonly notify: (claim: () => boolean) => Promise<"offline" | "held" | "sent">
  ) {}

  private atomic<T>(fn: () => T) {
    return withImmediateTransaction(this.db, () => {
      this.current();
      return fn();
    });
  }

  list() {
    return this.atomic(() =>
      this.db
        .prepare<[string], Row>(
          "SELECT * FROM canopy_mail WHERE inbox=? AND (state='received' OR failure='service_restored') ORDER BY seq LIMIT 50"
        )
        .all(this.inbox)
        .map((row) => {
          const { mail, unavailable } = JSON.parse(
            open(cacheKey(this.dir, false), context(row, "message"), row.payload)
          );
          return {
            seq: row.seq,
            mailbox: row.mailbox,
            origin: row.origin,
            external: { ...mail, state: "received" } as Mail,
            unavailable,
            failure: row.failure
          };
        })
    );
  }

  status() {
    return this.atomic(() =>
      this.db
        .prepare<
          [string],
          { state: string; count: number }
        >("SELECT state, count(*) AS count FROM canopy_mail WHERE inbox=? AND state IN ('received','answered','staged','failed') GROUP BY state")
        .all(this.inbox)
    );
  }

  failures() {
    return this.atomic(() =>
      this.db
        .prepare<
          [string],
          { seq: number; failure: string }
        >("SELECT seq,failure FROM canopy_mail WHERE inbox=? AND state='failed' ORDER BY seq DESC LIMIT 50")
        .all(this.inbox)
    );
  }

  // Explicit local operator handoff. Alias reuse alone cannot release prior mail.
  rebind(config: BridgeConfig, previous: string) {
    if (config.inbox !== this.inbox || previous === this.inbox || !/^[a-f0-9]{64}$/.test(previous))
      throw new Error("Check old and current Canopy bindings.");
    return this.atomic(() => {
      const rows = this.db
        .prepare<[string, string, string], Row>(
          `SELECT * FROM canopy_mail
        WHERE origin=? AND mailbox=? AND inbox=? AND state IN ('staged','received','answered','failed')`
        )
        .all(config.origin, config.mailbox, previous);
      if (!rows.length) return { moved: 0 };
      const key = cacheKey(this.dir, false);
      for (const row of rows) {
        const move = (field: string, bytes: Uint8Array) =>
          seal(key, context({ ...row, inbox: this.inbox }, field), open(key, context(row, field), bytes));
        this.db
          .prepare("UPDATE canopy_mail SET inbox=?,payload=?,response=? WHERE seq=?")
          .run(this.inbox, move("message", row.payload), row.response ? move("reply", row.response) : null, row.seq);
      }
      return { moved: rows.length };
    });
  }

  private file(origin: string, mailbox: string, artifact: Mail["artifacts"][number]) {
    const row = this.db
      .prepare<
        [string, string, string],
        { ciphertext: Uint8Array }
      >("SELECT ciphertext FROM canopy_files WHERE origin=? AND mailbox=? AND artifact=?")
      .get(origin, mailbox, artifact.id);
    if (!row) return;
    return open(cacheKey(this.dir, false), fileContext(origin, mailbox, artifact), row.ciphertext);
  }

  private releaseFiles(seq: number) {
    this.db.prepare("DELETE FROM canopy_attachments WHERE seq=?").run(seq);
    this.db
      .prepare(
        `DELETE FROM canopy_files WHERE NOT EXISTS (
      SELECT 1 FROM canopy_attachments a WHERE a.origin=canopy_files.origin AND a.mailbox=canopy_files.mailbox
      AND a.artifact=canopy_files.artifact)`
      )
      .run();
  }

  artifact(seq: number, id: string) {
    return this.atomic(() => {
      const row = this.db
        .prepare<[string, number], Row>("SELECT * FROM canopy_mail WHERE inbox=? AND seq=? AND state='received'")
        .get(this.inbox, seq);
      if (!row) throw new Error("No received message for this keeper.");
      const payload = JSON.parse(open(cacheKey(this.dir, false), context(row, "message"), row.payload));
      const artifact = (payload.mail as Mail).artifacts.find((item) => item.id === id);
      if (!artifact) throw new Error("No such attachment on this message.");
      if (!this.db.prepare("SELECT 1 FROM canopy_attachments WHERE seq=? AND artifact=?").get(seq, id))
        throw new Error("Attachment unavailable.");
      const base64 = this.file(row.origin, row.mailbox, artifact);
      if (base64 === undefined) throw new Error("Attachment unavailable.");
      return { ...artifact, authority: "none", base64 };
    });
  }

  replyFile(seq: number, json: string) {
    let input;
    try {
      input = JSON.parse(json);
    } catch {
      throw new Error("Expected JSON with result, name, media_type, base64.");
    }
    const { name, media_type, base64, result } = input ?? {};
    if (
      typeof result !== "string" ||
      typeof name !== "string" ||
      !/^[^\p{Cc}/\\]{1,120}$/u.test(name) ||
      name === "." ||
      name === ".." ||
      typeof media_type !== "string" ||
      !/^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,60}$/.test(media_type) ||
      typeof base64 !== "string" ||
      base64.length > 349528 ||
      Buffer.byteLength(base64, "base64") > 262144 ||
      Buffer.from(base64, "base64").toString("base64") !== base64
    )
      throw new Error("Invalid Canopy reply file. Use a safe name, media type and canonical base64 up to 256 KiB.");
    return this.reply(seq, result, { name, media_type, base64 });
  }

  reply(seq: number, text: string, file?: OutgoingFile) {
    const serialized = JSON.stringify({ text, file });
    if (!text.trim() || Buffer.byteLength(text) > 4096) throw new Error("Supply a reply of 1–4096 bytes.");
    return this.atomic(() => {
      const row = this.db
        .prepare<
          [string, number],
          Row
        >("SELECT * FROM canopy_mail WHERE inbox=? AND seq=? AND (state IN ('received','answered','sent') OR failure='service_restored')")
        .get(this.inbox, seq);
      if (!row) throw new Error("No received message for this keeper.");
      const key = cacheKey(this.dir, false);
      const aad = context(row, "reply");
      if (row.response) {
        const previous = open(key, aad, row.response);
        const expected = row.state === "sent" ? createHash("sha256").update(serialized).digest("hex") : serialized;
        if (previous !== expected) throw new Error("A different reply is already recorded.");
        return { seq, state: row.state };
      }
      this.db
        .prepare("UPDATE canopy_mail SET state='answered', failure=NULL, response=? WHERE seq=?")
        .run(seal(key, aad, serialized), seq);
      if (
        file &&
        this.db
          .prepare(
            "SELECT 1 FROM (SELECT SUM(length(response)) AS bytes FROM canopy_mail WHERE state='answered') WHERE bytes>16777216"
          )
          .get()
      )
        throw new Error("Pending Canopy reply files exceed 16 MiB. Sync the outbox first.");
      return { seq, state: "answered" };
    });
  }

  // No network waits inside SQLite transactions. A staged row is invisible
  // until the remote receipt wins its race with revocation.
  async sync(config: BridgeConfig, call = keeperClient(config), wait = false) {
    this.current();
    if (config.inbox !== this.inbox) throw new Error("Canopy binding changed. Re-enroll the keeper.");
    const { origin, mailbox } = config;
    if ((await call("whoami", {})).principal !== mailbox || !mailbox.startsWith("keeper:")) {
      throw new Error("Unexpected Canopy credential. Check the bound mailbox.");
    }
    const scope = [origin, mailbox, this.inbox] as const;
    const result = { received: 0, sent: 0, cancelled: 0, failed: 0, deferred: 0, other_binding: 0, wake: "none" };

    const fail = (seq: number, reason: string) =>
      this.atomic(() => {
        result.failed += this.db
          .prepare(
            "UPDATE canopy_mail SET state='failed', failure=? WHERE seq=? AND inbox=? AND state IN ('answered','staged','received')"
          )
          .run(reason, seq, this.inbox).changes;
        this.releaseFiles(seq);
      });
    const confirm = async (id: string, seq: number, alreadyReceived: boolean) => {
      this.current();
      const receipt = alreadyReceived ? { id, state: "received" } : await call("receive", { id });
      if (receipt.error === "not_found") return fail(seq, "not_found");
      if (receipt.state === "completed") return fail(seq, "already_answered");
      const cancelled = receipt.error === "cancelled";
      if (!cancelled && (receipt.error || receipt.id !== id || receipt.state !== "received")) {
        throw new Error("Receipt not confirmed.");
      }
      this.atomic(() => {
        if (cancelled) {
          result.cancelled += this.db
            .prepare(
              "UPDATE canopy_mail SET state='cancelled' WHERE seq=? AND inbox=? AND state IN ('staged','received','answered')"
            )
            .run(seq, this.inbox).changes;
          this.releaseFiles(seq);
        } else
          result.received += this.db
            .prepare("UPDATE canopy_mail SET state='received' WHERE seq=? AND inbox=? AND state='staged'")
            .run(seq, this.inbox).changes;
      });
      return !cancelled;
    };

    const accept = async (mail: Mail, alreadyReceived: boolean) => {
      if (
        !mail ||
        mail.authority !== "none" ||
        mail.to !== mailbox ||
        typeof mail.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(mail.id) ||
        typeof mail.from !== "string" ||
        typeof mail.body !== "string" ||
        Buffer.byteLength(mail.body) > 4096 ||
        !Array.isArray(mail.artifacts)
      ) {
        throw new Error("Unexpected Canopy mail or recipient.");
      }
      const priorRow = this.db
        .prepare<
          [string, string, string],
          Row
        >("SELECT inbox,state FROM canopy_mail WHERE origin=? AND mailbox=? AND remote_id=?")
        .get(origin, mailbox, mail.id);
      if (priorRow && priorRow.inbox !== this.inbox) {
        result.other_binding++;
        return false;
      }
      if (priorRow && !["staged", "sent"].includes(priorRow.state) && alreadyReceived) return;
      if (mail.artifacts.length > 8) throw new Error("Too many attachments.");
      const files: (string | null)[] = [];
      for (const artifact of mail.artifacts) {
        if (priorRow) break;
        const cached = this.file(origin, mailbox, artifact);
        if (cached !== undefined) {
          files.push(cached);
          continue;
        }
        const value = await call("get_artifact", { id: artifact.id });
        if ((typeof value.text === "string") === (typeof value.base64 === "string")) {
          files.push(null);
          continue;
        }
        const data = value.text !== undefined ? Buffer.from(value.text) : Buffer.from(value.base64 ?? "", "base64");
        if (
          value.id !== artifact.id ||
          value.authority !== "none" ||
          data.length > 262144 ||
          data.length !== artifact.size ||
          createHash("sha256").update(data).digest("hex") !== artifact.sha256
        ) {
          files.push(null);
          continue;
        }
        files.push(data.toString("base64"));
      }
      const staged = this.atomic(() => {
        const row = this.db
          .prepare<
            [string, string, string],
            Row
          >("SELECT * FROM canopy_mail WHERE origin=? AND mailbox=? AND remote_id=?")
          .get(origin, mailbox, mail.id);
        if (row) {
          if (row.inbox !== this.inbox) throw new Error("Message belongs to another keeper binding.");
          if (!["staged", "sent"].includes(row.state) && alreadyReceived) return null;
          const prior = JSON.parse(open(cacheKey(this.dir, false), context(row, "message"), row.payload)).mail;
          if (
            prior.from !== mail.from ||
            prior.body !== mail.body ||
            prior.thread !== mail.thread ||
            JSON.stringify(prior.artifacts) !== JSON.stringify(mail.artifacts)
          ) {
            throw new Error("Canopy message changed during receipt.");
          }
          return row.seq;
        }
        const key = cacheKey(this.dir, !this.db.prepare("SELECT 1 FROM canopy_mail LIMIT 1").get());
        const aad = context({ origin, mailbox, remote_id: mail.id, inbox: this.inbox }, "message");
        // File availability must never hold up the mailbox. Make this decision
        // under the same lock as the insert, even with two concurrent syncs.
        const unavailable: { id: string; reason: string }[] = [];
        const linked: string[] = [];
        let total = mail.artifacts.length
          ? this.db
              .prepare<[], { bytes: number }>("SELECT COALESCE(SUM(length(ciphertext)),0) AS bytes FROM canopy_files")
              .get()!.bytes
          : 0;
        mail.artifacts.forEach((item, index) => {
          const file = files[index];
          if (file == null) {
            unavailable.push({ id: item.id, reason: "missing_or_invalid" });
            return;
          }
          if (
            !this.db
              .prepare("SELECT 1 FROM canopy_files WHERE origin=? AND mailbox=? AND artifact=?")
              .get(origin, mailbox, item.id)
          ) {
            const data = seal(key, fileContext(origin, mailbox, item), file);
            if (total + data.length > 96 * 1024 * 1024) {
              unavailable.push({ id: item.id, reason: "cache_full" });
              return;
            }
            total += data.length;
            this.db.prepare("INSERT INTO canopy_files VALUES(?,?,?,?)").run(origin, mailbox, item.id, data);
          }
          linked.push(item.id);
        });
        const payload = seal(key, aad, JSON.stringify({ mail, unavailable }));
        const seq = Number(
          this.db
            .prepare(
              `INSERT INTO canopy_mail (origin,mailbox,inbox,remote_id,payload,state)
           VALUES (?,?,?,?,?,'staged')`
            )
            .run(...scope, mail.id, payload).lastInsertRowid
        );
        for (const id of linked)
          this.db.prepare("INSERT OR IGNORE INTO canopy_attachments VALUES(?,?,?,?)").run(seq, origin, mailbox, id);
        return seq;
      });
      if (staged !== null) {
        // A pending page can predate completion by a concurrent sync.
        // Confirm the current server state before inferring a rollback.
        const sent = priorRow?.state === "sent";
        const received = await confirm(mail.id, staged, alreadyReceived && !sent);
        if (sent && received) {
          // Never re-run the work or submit a second answer automatically.
          result.failed += this.atomic(
            () =>
              this.db
                .prepare(
                  `UPDATE canopy_mail SET state='failed',
            failure='service_restored',wake=NULL,response=NULL WHERE seq=? AND inbox=? AND state='sent'`
                )
                .run(staged, this.inbox).changes
          );
        }
      }
    };

    // A successful receipt can lose its response. Recover by exact ID even
    // if that message falls outside the server's oldest pending page.
    const interrupted = this.db
      .prepare<[string, string, string], Row>(
        `SELECT * FROM canopy_mail
      WHERE origin=? AND mailbox=? AND inbox=? AND state='staged' ORDER BY seq LIMIT 20`
      )
      .all(...scope);
    for (const row of interrupted) {
      open(cacheKey(this.dir, false), context(row, "message"), row.payload);
      await confirm(row.remote_id, row.seq, false);
    }

    const replies = this.db
      .prepare<[string, string, string], Row>(
        `SELECT * FROM canopy_mail
      WHERE origin=? AND mailbox=? AND inbox=? AND state='answered' ORDER BY seq LIMIT 20`
      )
      .all(...scope);
    for (const row of replies) {
      this.current();
      const key = cacheKey(this.dir, false);
      const aad = context(row, "reply");
      const serialized = open(key, aad, row.response!);
      const { text, file } = JSON.parse(serialized) as { text: string; file?: OutgoingFile };
      let completed;
      try {
        const input: Record<string, unknown> = { id: row.remote_id, result: text };
        if (file) {
          const upload = await call("put_artifact", {
            request_key: "reply." + createHash("sha256").update(row.remote_id).digest("hex"),
            ...file
          });
          if (upload.error === "artifact_quota") {
            fail(row.seq, "artifact_quota");
            continue;
          }
          if (upload.error === "request_key_conflict") {
            fail(row.seq, "artifact_conflict");
            continue;
          }
          if (
            !upload.id ||
            upload.error ||
            upload.sha256 !== createHash("sha256").update(Buffer.from(file.base64, "base64")).digest("hex")
          )
            throw new Error("Canopy upload not confirmed.");
          this.current();
          input.artifacts = [upload.id];
        }
        completed = await call("complete", input);
      } catch (error) {
        if (!(error instanceof CanopyUnavailable)) throw error;
        result.deferred++;
        continue;
      }
      if (completed.error === "not_received") {
        result.deferred++;
        continue;
      }
      if (
        completed.error &&
        ["already_answered", "result_conflict", "not_found", "cancelled"].includes(completed.error)
      ) {
        fail(row.seq, completed.error);
        continue;
      }
      if (completed.error || completed.id !== row.remote_id || completed.state !== "completed")
        throw new Error("Reply not confirmed.");
      this.atomic(() => {
        result.sent += this.db
          .prepare("UPDATE canopy_mail SET state='sent',response=? WHERE seq=? AND state='answered'")
          .run(seal(key, aad, createHash("sha256").update(serialized).digest("hex")), row.seq).changes;
        this.releaseFiles(row.seq);
      });
    }

    const ready =
      "origin=? AND mailbox=? AND inbox=? AND (state='received' OR failure='service_restored') AND wake IS NULL";
    const needsWake = () => this.db.prepare(`SELECT 1 FROM canopy_mail WHERE ${ready} LIMIT 1`).get(...scope);
    try {
      const pending = await call("pending", {});
      if (!Array.isArray(pending.items)) throw new Error("Invalid Canopy pending response.");
      for (const mail of pending.items) await accept(mail, true);
      const waitForMail = async () => {
        // Only interrupt a read. The service retains unacknowledged items.
        const controller = new AbortController();
        const outbox = this.db.prepare(
          "SELECT 1 FROM canopy_mail WHERE origin=? AND mailbox=? AND inbox=? AND state='answered' LIMIT 1"
        );
        let localError: unknown;
        const timer = setInterval(() => {
          try {
            this.current();
            if (outbox.get(...scope)) controller.abort();
          } catch (error) {
            localError = error;
            controller.abort();
          }
        }, 1000);
        try {
          return await call("next", { wait: true }, controller.signal);
        } catch (error) {
          if (localError) throw localError;
          if (controller.signal.aborted && error instanceof CanopyUnavailable) return { item: null };
          throw error;
        } finally {
          clearInterval(timer);
        }
      };
      for (let n = 0; n < 20; n++) {
        const next =
          !n && wait && !result.received && !result.sent && !result.deferred && !result.failed
            ? await waitForMail()
            : await call("next", {});
        if (next.item === null) break;
        if (!next.item) throw new Error("Invalid Canopy next response.");
        if ((await accept(next.item, false)) === false) break;
      }
    } finally {
      if (needsWake()) {
        // Claim before attempting delivery. A crash or ambiguous write leaves
        // the hint held. The durable inbox is still readable without the hint.
        let claimed: { seq: number }[] = [];
        result.wake = await this.notify(() =>
          this.atomic(() => {
            claimed = this.db
              .prepare<
                [string, string, string],
                { seq: number }
              >(`UPDATE canopy_mail SET wake='held' WHERE ${ready} RETURNING seq`)
              .all(...scope);
            return claimed.length > 0;
          })
        );
        if (result.wake === "sent")
          this.atomic(() => {
            const sent = this.db.prepare("UPDATE canopy_mail SET wake='sent' WHERE seq=? AND wake='held'");
            for (const row of claimed) sent.run(row.seq);
          });
      }
    }
    return result;
  }
}
