import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt, type ProcessInspector } from "./process-utils.js";
import { assertNotForbiddenTestHome } from "./test-home-guard.js";
import type { LaunchAgent } from "./workspace-launch.js";

export type FolderTrustStatus =
  | "marked"
  | "would_mark"
  | "already_trusted"
  | "explicitly_untrusted"
  | "not_needed"
  | "skipped"
  | "failed";

export interface FolderTrustEntry {
  agent: LaunchAgent;
  folder: string;
  config_path: string | null;
  status: FolderTrustStatus;
  detail: string;
  undo?: string;
}

export interface FolderTrustRemovalEntry {
  agent: LaunchAgent;
  folder: string;
  config_path: string | null;
  status: "removed" | "already_absent" | "not_needed" | "failed";
  detail: string;
}

export interface FolderTrustOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  lockTimeoutMs?: number;
  maxRetries?: number;
  inspector?: ProcessInspector;
  /** Test hook invoked right before stat re-check and atomic rename. */
  onBeforeRename?: (attempt: number, configPath: string) => void;
  /** Test hook invoked right after atomic rename, before read-back verification. */
  onAfterRename?: (configPath: string) => void;
}

export class FolderTrustRegressionError extends Error {
  readonly configPath: string;
  readonly agent: LaunchAgent;

  constructor(agent: LaunchAgent, configPath: string, message: string) {
    super(message);
    this.name = "FolderTrustRegressionError";
    this.agent = agent;
    this.configPath = configPath;
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES = 3;

export function canonicalTrustFolder(folderPath: string): string {
  try {
    return fs.realpathSync(folderPath);
  } catch {
    return path.resolve(folderPath);
  }
}

function resolveHomeDir(options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}): string {
  return options.homeDir ?? options.env?.HOME?.trim() ?? process.env.HOME?.trim() ?? os.homedir();
}

function isDisallowedScope(canonicalFolder: string, homeDir: string): boolean {
  const root = path.parse(canonicalFolder).root;
  if (canonicalFolder === root) return true;
  const canonicalHome = canonicalTrustFolder(homeDir);
  return canonicalFolder === canonicalHome;
}

export function resolveTrustConfigPath(
  agent: LaunchAgent,
  options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string | null {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(options);
  let target: string | null;
  switch (agent) {
    case "claude": {
      const configDir = env.CLAUDE_CONFIG_DIR?.trim();
      target = path.join(configDir || home, ".claude.json");
      break;
    }
    case "codex": {
      const codexHome = env.CODEX_HOME?.trim();
      target = path.join(codexHome || path.join(home, ".codex"), "config.toml");
      break;
    }
    case "grok": {
      const grokHome = env.GROK_HOME?.trim();
      target = path.join(grokHome || path.join(home, ".grok"), "trusted_folders.toml");
      break;
    }
    case "antigravity": {
      target = path.join(home, ".gemini", "antigravity-cli", "settings.json");
      break;
    }
    case "opencode":
      target = null;
      break;
  }
  return target ? assertNotForbiddenTestHome(target, `folder trust (${agent})`) : null;
}

function displayTrustPath(filePath: string, options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}): string {
  const home = resolveHomeDir(options);
  if (filePath === home) return "~";
  const prefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
  if (filePath.startsWith(prefix)) {
    return `~/${filePath.slice(prefix.length)}`;
  }
  return filePath;
}

export function agentTrustLabel(agent: LaunchAgent): string {
  return agent === "antigravity" ? "agy" : agent;
}

function undoHint(agent: LaunchAgent, folder: string, configPath: string, options: Pick<FolderTrustOptions, "env" | "homeDir">): string {
  const shown = displayTrustPath(configPath, options);
  switch (agent) {
    case "claude":
      return `Remove projects["${folder}"].hasTrustDialogAccepted from ${shown}.`;
    case "codex":
      return `Remove [projects."${folder}"] trust_level from ${shown}.`;
    case "grok":
      return `Remove [folders."${folder}"] from ${shown}.`;
    case "antigravity":
      return `Remove "${folder}" from trustedWorkspaces in ${shown}.`;
    case "opencode":
      return "";
  }
}

interface StatSnapshot {
  exists: boolean;
  isSymlink?: boolean;
  ino?: number;
  mtimeMs?: number;
  size?: number;
}

function readStatSnapshot(filePath: string): StatSnapshot {
  try {
    const stat = fs.lstatSync(filePath);
    return {
      exists: true,
      isSymlink: stat.isSymbolicLink(),
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }
}

function assertNotSymlinkConfig(
  stat: StatSnapshot,
  configPath: string,
  options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): void {
  if (stat.exists && stat.isSymlink) {
    throw new Error(`Refusing to modify symlinked config file ${displayTrustPath(configPath, options)}; update its target directly.`);
  }
}

function sameStat(a: StatSnapshot, b: StatSnapshot): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  return a.isSymlink === b.isSymlink && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function acquireSiblingLock(
  configPath: string,
  options: Pick<FolderTrustOptions, "lockTimeoutMs" | "now" | "inspector"> = {}
): () => void {
  const lockPath = `${configPath}.shrooms.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const now = options.now ?? Date.now;
  const deadline = now() + (options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const inspector = options.inspector ?? createSystemProcessInspector();
  const owner = { pid: process.pid, started_at: getCurrentProcessStartedAt(), token: randomUUID() };
  const ownerPath = path.join(lockPath, "owner.json");

  while (true) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      try {
        writeFileAtomic(ownerPath, JSON.stringify(owner), 0o600);
      } catch (error) {
        fs.rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      return () => {
        try {
          if (JSON.parse(fs.readFileSync(ownerPath, "utf8")).token === owner.token) {
            fs.rmSync(lockPath, { recursive: true, force: true });
          }
        } catch {
          // An absent or replaced lock is not ours to remove.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const reaper = `${lockPath}.reap`;
    let reaping = false;
    try {
      fs.mkdirSync(reaper, { mode: 0o700 });
      reaping = true;
      const previous = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as { pid?: unknown; started_at?: unknown };
      if (Number.isInteger(previous.pid) && typeof previous.started_at === "string") {
        const live = inspector.inspect(previous.pid as number);
        if (live === null || (live?.startTime && live.startTime.trim() !== previous.started_at.trim())) {
          fs.rmSync(lockPath, { recursive: true, force: true });
        }
      }
    } catch {
      // Missing owner evidence is uncertain; never break an uncertain lock.
    } finally {
      if (reaping) fs.rmSync(reaper, { recursive: true, force: true });
    }

    if (!fs.existsSync(lockPath)) continue;
    if (now() >= deadline) {
      throw new Error(`Timed out waiting for folder-trust lock ${lockPath}. Inspect its owner before removing it.`);
    }
    Atomics.wait(sleeper, 0, 0, 25);
  }
}

function writeTempFileSynced(configPath: string, content: string): string {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(configPath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return tempPath;
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

// ============================================================================
// JSON helpers (Claude Code & Antigravity)
// ============================================================================

function detectJsonIndent(raw: string): string | number {
  const match = raw.match(/\r?\n([ \t]+)"/);
  if (!match) return 2;
  const indent = match[1];
  if (indent.startsWith("\t")) return "\t";
  return indent.length > 0 && indent.length <= 8 ? indent.length : 2;
}

function parseJsonObject(raw: string, configPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${configPath}.`);
  }
  return parsed as Record<string, unknown>;
}

function formatJsonLike(raw: string | null, value: Record<string, unknown>): string {
  const indent = raw ? detectJsonIndent(raw) : 2;
  const eol = raw && raw.includes("\r\n") ? "\r\n" : "\n";
  const serialized = JSON.stringify(value, null, indent);
  const normalized = eol === "\r\n" ? serialized.replace(/\n/g, "\r\n") : serialized;
  return `${normalized}${eol}`;
}

interface JsonSnapshot {
  topKeys: string[];
  nestedKeys?: string[];
  arrayValues?: string[];
}

// ============================================================================
// Comment-preserving TOML helpers (Codex & Grok)
// ============================================================================

export function quoteTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

function skipWs(line: string, index: number): number {
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index++;
  return index;
}

function parseTomlBasicString(line: string, start: number): { value: string; next: number } | null {
  if (line[start] !== '"') return null;
  let i = start + 1;
  let out = "";
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === "\\") {
      i++;
      if (i >= line.length) return null;
      const esc = line[i];
      if (esc === '"') { out += '"'; i++; }
      else if (esc === "\\") { out += "\\"; i++; }
      else if (esc === "b") { out += "\b"; i++; }
      else if (esc === "t") { out += "\t"; i++; }
      else if (esc === "n") { out += "\n"; i++; }
      else if (esc === "f") { out += "\f"; i++; }
      else if (esc === "r") { out += "\r"; i++; }
      else if (esc === "u" && i + 4 < line.length) {
        const hex = line.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 5;
      } else if (esc === "U" && i + 8 < line.length) {
        const hex = line.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 9;
      } else {
        return null;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return null;
}

function parseTomlLiteralString(line: string, start: number): { value: string; next: number } | null {
  if (line[start] !== "'") return null;
  const end = line.indexOf("'", start + 1);
  if (end === -1) return null;
  return { value: line.slice(start + 1, end), next: end + 1 };
}

function parseTomlKeySegment(line: string, start: number): { value: string; next: number } | null {
  const i = skipWs(line, start);
  if (i >= line.length) return null;
  if (line[i] === '"') return parseTomlBasicString(line, i);
  if (line[i] === "'") return parseTomlLiteralString(line, i);
  const match = line.slice(i).match(/^[A-Za-z0-9_-]+/);
  if (!match) return null;
  return { value: match[0], next: i + match[0].length };
}

function parseTomlDottedKey(line: string, start: number): { segments: string[]; next: number } | null {
  const first = parseTomlKeySegment(line, start);
  if (!first) return null;
  const segments = [first.value];
  let i = skipWs(line, first.next);
  while (i < line.length && line[i] === ".") {
    const seg = parseTomlKeySegment(line, i + 1);
    if (!seg) return null;
    segments.push(seg.value);
    i = skipWs(line, seg.next);
  }
  return { segments, next: i };
}

interface TomlHeader {
  kind: "table" | "array_table";
  segments: string[];
}

function parseTomlTableHeader(line: string): TomlHeader | null {
  let i = skipWs(line, 0);
  if (line[i] !== "[") return null;
  const isArray = line[i + 1] === "[";
  i += isArray ? 2 : 1;
  const parsed = parseTomlDottedKey(line, i);
  if (!parsed) return null;
  i = skipWs(line, parsed.next);
  if (isArray) {
    if (line[i] !== "]" || line[i + 1] !== "]") return null;
    i += 2;
  } else {
    if (line[i] !== "]") return null;
    i += 1;
  }
  i = skipWs(line, i);
  if (i < line.length && line[i] !== "#") return null;
  return { kind: isArray ? "array_table" : "table", segments: parsed.segments };
}

function stripTomlInlineComment(valuePart: string): string {
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < valuePart.length; i++) {
    const ch = valuePart[i];
    if (inBasic) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') { inBasic = true; continue; }
    if (ch === "'") { inLiteral = true; continue; }
    if (ch === "#") return valuePart.slice(0, i).trim();
  }
  return valuePart.trim();
}

function parseTomlAssignment(line: string): { segments: string[]; rawValue: string } | null {
  const i = skipWs(line, 0);
  if (i >= line.length || line[i] === "#" || line[i] === "[") return null;
  const parsed = parseTomlDottedKey(line, i);
  if (!parsed) return null;
  const eq = skipWs(line, parsed.next);
  if (line[eq] !== "=") return null;
  const rawValue = stripTomlInlineComment(line.slice(eq + 1));
  return { segments: parsed.segments, rawValue };
}

function parseTomlStringValue(rawValue: string): string | null {
  if (rawValue.startsWith('"')) {
    const parsed = parseTomlBasicString(rawValue, 0);
    if (parsed && skipWs(rawValue, parsed.next) === rawValue.length) return parsed.value;
    return null;
  }
  if (rawValue.startsWith("'")) {
    const parsed = parseTomlLiteralString(rawValue, 0);
    if (parsed && skipWs(rawValue, parsed.next) === rawValue.length) return parsed.value;
    return null;
  }
  return null;
}

function parseTomlBooleanValue(rawValue: string): boolean | null {
  if (rawValue === "true") return true;
  if (rawValue === "false") return false;
  return null;
}

function parseInlineTableEntries(rawValue: string): Map<string, string> | null {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  const map = new Map<string, string>();
  if (inner === "") return map;
  const entries: string[] = [];
  let start = 0;
  let depth = 0;
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inBasic) { if (ch === "\\") { i++; continue; } if (ch === '"') inBasic = false; continue; }
    if (inLiteral) { if (ch === "'") inLiteral = false; continue; }
    if (ch === '"') inBasic = true;
    else if (ch === "'") inLiteral = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      entries.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(inner.slice(start));
  for (const entry of entries) {
    const trimmedEntry = entry.trim();
    if (!trimmedEntry) continue;
    const parsed = parseTomlAssignment(trimmedEntry);
    if (!parsed) return null;
    if (parsed.segments.length === 1) {
      map.set(parsed.segments[0], parsed.rawValue);
    } else if (parsed.segments.length >= 2) {
      // Nested dotted key inside an inline table, e.g. "/path".trust_level = "untrusted".
      const head = parsed.segments[0];
      const existing = map.get(head);
      const restKey = parsed.segments.slice(1).map((s) => (/^[A-Za-z0-9_-]+$/.test(s) ? s : quoteTomlBasicString(s))).join(".");
      const nextInline = existing && existing.trim().startsWith("{") && existing.trim().endsWith("}")
        ? `${existing.trim().slice(0, -1)}, ${restKey} = ${parsed.rawValue} }`
        : `{ ${restKey} = ${parsed.rawValue} }`;
      map.set(head, nextInline);
    }
  }
  return map;
}

function parseInlineTableKeyValue(rawValue: string, targetKey: string): string | null {
  const entries = parseInlineTableEntries(rawValue);
  if (!entries) return null;
  return entries.get(targetKey) ?? null;
}

// ============================================================================
// Independent TOML 1.0 structural validator
// Validates full key-tree uniqueness, table/inline-table redeclaration rules,
// and basic value syntax independently of the line-preserving rewriter.
// ============================================================================

interface TomlTableNode {
  kind: "implicit_table" | "explicit_table" | "dotted_table" | "inline_table";
  children: Map<string, TomlTreeNode>;
}

type TomlTreeNode =
  | TomlTableNode
  | { kind: "array_of_tables"; items: TomlTableNode[] }
  | { kind: "value" };

export function validateTomlDocument(source: string): string | null {
  const len = source.length;
  let pos = 0;

  const root: TomlTableNode = {
    kind: "explicit_table",
    children: new Map()
  };
  let currentTable: TomlTableNode = root;

  const isWs = (ch: string) => ch === " " || ch === "\t";
  const skipInlineWs = () => { while (pos < len && isWs(source[pos])) pos++; };
  const skipWsAndComments = () => {
    while (pos < len) {
      const ch = source[pos];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { pos++; continue; }
      if (ch === "#") {
        while (pos < len && source[pos] !== "\n") pos++;
        continue;
      }
      break;
    }
  };
  const skipLineEnd = (): string | null => {
    skipInlineWs();
    if (pos >= len) return null;
    if (source[pos] === "#") {
      while (pos < len && source[pos] !== "\n") pos++;
    }
    if (pos >= len) return null;
    if (source[pos] === "\r" && source[pos + 1] === "\n") { pos += 2; return null; }
    if (source[pos] === "\n") { pos += 1; return null; }
    return `Unexpected trailing token at offset ${pos}.`;
  };

  const readBasicString = (multiline: boolean): { value: string } | { error: string } => {
    const delim = multiline ? '"""' : '"';
    pos += delim.length;
    if (multiline && source[pos] === "\r" && source[pos + 1] === "\n") pos += 2;
    else if (multiline && source[pos] === "\n") pos += 1;
    let out = "";
    while (pos < len) {
      if (multiline && source.startsWith('"""', pos)) {
        pos += 3;
        while (pos < len && source[pos] === '"') { out += '"'; pos++; }
        return { value: out };
      }
      const ch = source[pos];
      if (!multiline && ch === '"') { pos++; return { value: out }; }
      if (!multiline && (ch === "\n" || ch === "\r")) return { error: `Unclosed basic string at offset ${pos}.` };
      if (ch === "\\") {
        pos++;
        if (pos >= len) return { error: `Incomplete escape at offset ${pos}.` };
        const esc = source[pos];
        if (multiline && (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")) {
          while (pos < len && (source[pos] === " " || source[pos] === "\t" || source[pos] === "\r" || source[pos] === "\n")) pos++;
          continue;
        }
        if (esc === '"' || esc === "\\" || esc === "b" || esc === "t" || esc === "n" || esc === "f" || esc === "r") {
          out += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
          pos++;
        } else if (esc === "u" && /^[0-9a-fA-F]{4}/.test(source.slice(pos + 1, pos + 5))) {
          out += String.fromCharCode(parseInt(source.slice(pos + 1, pos + 5), 16));
          pos += 5;
        } else if (esc === "U" && /^[0-9a-fA-F]{8}/.test(source.slice(pos + 1, pos + 9))) {
          out += String.fromCodePoint(parseInt(source.slice(pos + 1, pos + 9), 16));
          pos += 9;
        } else {
          return { error: `Invalid escape \\${esc} at offset ${pos}.` };
        }
        continue;
      }
      out += ch;
      pos++;
    }
    return { error: "Unclosed basic string at end of TOML document." };
  };

  const readLiteralString = (multiline: boolean): { value: string } | { error: string } => {
    const delim = multiline ? "'''" : "'";
    pos += delim.length;
    if (multiline && source[pos] === "\r" && source[pos + 1] === "\n") pos += 2;
    else if (multiline && source[pos] === "\n") pos += 1;
    let out = "";
    while (pos < len) {
      if (multiline && source.startsWith("'''", pos)) {
        pos += 3;
        while (pos < len && source[pos] === "'") { out += "'"; pos++; }
        return { value: out };
      }
      const ch = source[pos];
      if (!multiline && ch === "'") { pos++; return { value: out }; }
      if (!multiline && (ch === "\n" || ch === "\r")) return { error: `Unclosed literal string at offset ${pos}.` };
      out += ch;
      pos++;
    }
    return { error: "Unclosed literal string at end of TOML document." };
  };

  const readKeySegment = (): { value: string } | { error: string } => {
    skipInlineWs();
    if (pos >= len) return { error: `Expected key at offset ${pos}.` };
    if (source[pos] === '"') return readBasicString(false);
    if (source[pos] === "'") return readLiteralString(false);
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(source[pos])) pos++;
    if (pos === start) return { error: `Invalid key character at offset ${pos}.` };
    return { value: source.slice(start, pos) };
  };

  const readDottedKey = (): { segments: string[] } | { error: string } => {
    const first = readKeySegment();
    if ("error" in first) return first;
    const segments = [first.value];
    while (true) {
      skipInlineWs();
      if (source[pos] !== ".") break;
      pos++;
      const next = readKeySegment();
      if ("error" in next) return next;
      segments.push(next.value);
    }
    return { segments };
  };

  const definePathValue = (
    base: { kind: "explicit_table" | "implicit_table" | "dotted_table" | "inline_table"; children: Map<string, TomlTreeNode> },
    segments: string[],
    valueNode: TomlTreeNode
  ): string | null => {
    let cursor = base;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const existing = cursor.children.get(seg);
      if (!existing) {
        const next: { kind: "dotted_table"; children: Map<string, TomlTreeNode> } = { kind: "dotted_table", children: new Map() };
        cursor.children.set(seg, next);
        cursor = next;
      } else if (existing.kind === "implicit_table" || existing.kind === "dotted_table" || existing.kind === "explicit_table") {
        cursor = existing;
      } else if (existing.kind === "inline_table") {
        return `Cannot extend inline table "${seg}" via dotted key.`;
      } else {
        return `Key "${seg}" conflicts with existing non-table entry.`;
      }
    }
    const leaf = segments[segments.length - 1];
    if (cursor.children.has(leaf)) {
      return `Duplicate key "${leaf}" in TOML document.`;
    }
    cursor.children.set(leaf, valueNode);
    return null;
  };

  const readValue = (): { node: TomlTreeNode } | { error: string } => {
    skipInlineWs();
    if (pos >= len) return { error: `Expected value at offset ${pos}.` };
    if (source.startsWith('"""', pos)) {
      const s = readBasicString(true);
      return "error" in s ? s : { node: { kind: "value" } };
    }
    if (source.startsWith("'''", pos)) {
      const s = readLiteralString(true);
      return "error" in s ? s : { node: { kind: "value" } };
    }
    if (source[pos] === '"') {
      const s = readBasicString(false);
      return "error" in s ? s : { node: { kind: "value" } };
    }
    if (source[pos] === "'") {
      const s = readLiteralString(false);
      return "error" in s ? s : { node: { kind: "value" } };
    }
    if (source[pos] === "[") {
      pos++;
      skipWsAndComments();
      while (pos < len && source[pos] !== "]") {
        const item = readValue();
        if ("error" in item) return item;
        skipWsAndComments();
        if (source[pos] === ",") {
          pos++;
          skipWsAndComments();
        } else if (source[pos] !== "]") {
          return { error: `Expected ',' or ']' in array at offset ${pos}.` };
        }
      }
      if (source[pos] !== "]") return { error: "Unclosed array in TOML document." };
      pos++;
      return { node: { kind: "value" } };
    }
    if (source[pos] === "{") {
      pos++;
      const table: { kind: "inline_table"; children: Map<string, TomlTreeNode> } = {
        kind: "inline_table",
        children: new Map()
      };
      skipInlineWs();
      while (pos < len && source[pos] !== "}") {
        const key = readDottedKey();
        if ("error" in key) return key;
        skipInlineWs();
        if (source[pos] !== "=") return { error: `Expected '=' in inline table at offset ${pos}.` };
        pos++;
        const val = readValue();
        if ("error" in val) return val;
        const err = definePathValue(table, key.segments, val.node);
        if (err) return { error: err };
        skipInlineWs();
        if (source[pos] === ",") {
          pos++;
          skipInlineWs();
          if (source[pos] === "}") return { error: `Trailing comma in inline table at offset ${pos}.` };
        } else if (source[pos] !== "}") {
          return { error: `Expected ',' or '}' in inline table at offset ${pos}.` };
        }
      }
      if (source[pos] !== "}") return { error: "Unclosed inline table in TOML document." };
      pos++;
      return { node: table };
    }
    // Bare scalar: boolean, integer, float, or datetime.
    const start = pos;
    while (pos < len && !/[\r\n#,\}\]]/.test(source[pos])) pos++;
    const raw = source.slice(start, pos).trim();
    if (!raw) return { error: `Empty value at offset ${start}.` };
    if (
      raw === "true" ||
      raw === "false" ||
      /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9][0-9_]*)?|inf|nan)$/.test(raw) ||
      /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(raw) ||
      /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ) {
      return { node: { kind: "value" } };
    }
    return { error: `Invalid TOML scalar value "${raw}" at offset ${start}.` };
  };

  const navigateTableHeader = (segments: string[], isArray: boolean): string | null => {
    let cursor: TomlTableNode = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const existing = cursor.children.get(seg);
      if (!existing) {
        const next: { kind: "implicit_table"; children: Map<string, TomlTreeNode> } = { kind: "implicit_table", children: new Map() };
        cursor.children.set(seg, next);
        cursor = next;
      } else if (existing.kind === "implicit_table" || existing.kind === "explicit_table") {
        cursor = existing;
      } else if (existing.kind === "array_of_tables") {
        cursor = existing.items[existing.items.length - 1];
      } else {
        return `Table header cannot traverse existing ${existing.kind} "${seg}".`;
      }
    }
    const leaf = segments[segments.length - 1];
    const existing = cursor.children.get(leaf);
    if (isArray) {
      if (!existing) {
        const elem: { kind: "explicit_table"; children: Map<string, TomlTreeNode> } = { kind: "explicit_table", children: new Map() };
        cursor.children.set(leaf, { kind: "array_of_tables", items: [elem] });
        currentTable = elem;
        return null;
      }
      if (existing.kind === "array_of_tables") {
        const elem: { kind: "explicit_table"; children: Map<string, TomlTreeNode> } = { kind: "explicit_table", children: new Map() };
        existing.items.push(elem);
        currentTable = elem;
        return null;
      }
      return `Cannot redefine "${leaf}" as array of tables.`;
    }
    if (!existing) {
      const next: { kind: "explicit_table"; children: Map<string, TomlTreeNode> } = { kind: "explicit_table", children: new Map() };
      cursor.children.set(leaf, next);
      currentTable = next;
      return null;
    }
    if (existing.kind === "implicit_table") {
      existing.kind = "explicit_table";
      currentTable = existing;
      return null;
    }
    return `Duplicate or conflicting table header [${segments.join(".")}].`;
  };

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;
    if (source[pos] === "[") {
      const isArray = source[pos + 1] === "[";
      pos += isArray ? 2 : 1;
      const key = readDottedKey();
      if ("error" in key) return key.error;
      skipInlineWs();
      if (isArray) {
        if (source[pos] !== "]" || source[pos + 1] !== "]") return `Expected ']]' at offset ${pos}.`;
        pos += 2;
      } else {
        if (source[pos] !== "]") return `Expected ']' at offset ${pos}.`;
        pos += 1;
      }
      const lineErr = skipLineEnd();
      if (lineErr) return lineErr;
      const navErr = navigateTableHeader(key.segments, isArray);
      if (navErr) return navErr;
      continue;
    }
    const key = readDottedKey();
    if ("error" in key) return key.error;
    skipInlineWs();
    if (source[pos] !== "=") return `Expected '=' after key at offset ${pos}.`;
    pos++;
    const val = readValue();
    if ("error" in val) return val.error;
    const defErr = definePathValue(currentTable, key.segments, val.node);
    if (defErr) return defErr;
    const lineErr = skipLineEnd();
    if (lineErr) return lineErr;
  }

  return null;
}

type MultilineState = null | '"""' | "'''";

function advanceMultilineState(line: string, state: MultilineState): MultilineState {
  let current = state;
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < line.length; i++) {
    if (current === '"""') {
      if (line[i] === "\\") { i++; continue; }
      if (line.startsWith('"""', i)) { current = null; i += 2; }
      continue;
    }
    if (current === "'''") {
      if (line.startsWith("'''", i)) { current = null; i += 2; }
      continue;
    }
    const ch = line[i];
    if (inBasic) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === "#") break;
    if (line.startsWith('"""', i)) { current = '"""'; i += 2; continue; }
    if (line.startsWith("'''", i)) { current = "'''"; i += 2; continue; }
    if (ch === '"') { inBasic = true; continue; }
    if (ch === "'") { inLiteral = true; continue; }
  }
  return current;
}

interface TomlSection {
  headerLine: number;
  endLine: number; // exclusive
  header: TomlHeader;
  assignments: Array<{ line: number; segments: string[]; rawValue: string }>;
}

interface ScannedToml {
  eol: string;
  hadTrailingNewline: boolean;
  lines: string[];
  rootAssignments: Array<{ line: number; segments: string[]; rawValue: string }>;
  sections: TomlSection[];
}

function scanToml(raw: string): ScannedToml {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = raw.endsWith("\n");
  const stripped = raw === "" ? "" : raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const lines = stripped === "" ? [] : stripped.split(/\r?\n/);

  const rootAssignments: ScannedToml["rootAssignments"] = [];
  const sections: TomlSection[] = [];
  let currentSection: TomlSection | null = null;
  let multiline: MultilineState = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (multiline === null) {
      const header = parseTomlTableHeader(line);
      if (header) {
        if (currentSection) currentSection.endLine = idx;
        currentSection = { headerLine: idx, endLine: lines.length, header, assignments: [] };
        sections.push(currentSection);
      } else {
        const assignment = parseTomlAssignment(line);
        if (assignment) {
          const entry = { line: idx, ...assignment };
          if (currentSection) currentSection.assignments.push(entry);
          else rootAssignments.push(entry);
        }
      }
    }
    multiline = advanceMultilineState(line, multiline);
  }
  if (currentSection) currentSection.endLine = lines.length;

  return { eol, hadTrailingNewline, lines, rootAssignments, sections };
}

function serializeTomlLines(lines: string[], eol: string): string {
  if (lines.length === 0) return "";
  return `${lines.join(eol)}${eol}`;
}

function headerKey(header: TomlHeader): string {
  return `${header.kind}:${JSON.stringify(header.segments)}`;
}

interface TomlSnapshot {
  rootKeys: string[];
  sectionHeaders: string[];
}

function snapshotToml(scanned: ScannedToml): TomlSnapshot {
  return {
    rootKeys: [...new Set(scanned.rootAssignments.map((a) => JSON.stringify(a.segments)))],
    sectionHeaders: [...new Set(scanned.sections.map((s) => headerKey(s.header)))]
  };
}

function findInsertionLineInSection(lines: string[], section: TomlSection): number {
  let insertAt = section.headerLine + 1;
  for (let i = section.headerLine + 1; i < section.endLine; i++) {
    const trimmed = lines[i].trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      insertAt = i + 1;
    }
  }
  return insertAt;
}

function appendTomlSection(scanned: ScannedToml, sectionLines: string[]): string {
  const next = [...scanned.lines];
  if (next.length > 0 && next[next.length - 1].trim() !== "") {
    next.push("");
  }
  next.push(...sectionLines);
  return serializeTomlLines(next, scanned.eol);
}

// ============================================================================
// Per-harness trust adapters
// ============================================================================

type InspectResult<TSnapshot> =
  | { state: "already_trusted" }
  | { state: "explicitly_untrusted"; detail: string }
  | { state: "needs_trust"; nextContent: string; snapshot: TSnapshot };

type RemoveInspectResult<TSnapshot> =
  | { state: "already_absent" }
  | { state: "needs_remove"; nextContent: string; snapshot: TSnapshot };

interface HarnessTrustAdapter<TSnapshot> {
  inspectAdd: (raw: string | null, folder: string, configPath: string, nowMs: number) => InspectResult<TSnapshot>;
  verifyAfterAdd: (afterRaw: string, folder: string, configPath: string, snapshot: TSnapshot) => string | null;
  inspectRemove: (raw: string | null, folder: string, configPath: string) => RemoveInspectResult<TSnapshot>;
  verifyAfterRemove: (afterRaw: string, folder: string, configPath: string, snapshot: TSnapshot) => string | null;
}

const claudeAdapter: HarnessTrustAdapter<JsonSnapshot> = {
  inspectAdd(raw, folder, configPath) {
    const root = raw === null ? {} : parseJsonObject(raw, configPath);
    const topKeys = Object.keys(root);
    const projectsRaw = root.projects;
    if (projectsRaw !== undefined && (projectsRaw === null || typeof projectsRaw !== "object" || Array.isArray(projectsRaw))) {
      throw new Error(`Unexpected 'projects' field in ${configPath}; expected an object.`);
    }
    const projects = (projectsRaw as Record<string, unknown> | undefined) ?? {};
    const nestedKeys = Object.keys(projects);
    const existingRaw = projects[folder];
    if (existingRaw !== undefined && (existingRaw === null || typeof existingRaw !== "object" || Array.isArray(existingRaw))) {
      throw new Error(`Unexpected project entry for ${folder} in ${configPath}; expected an object.`);
    }
    const existing = existingRaw as Record<string, unknown> | undefined;
    if (existing?.hasTrustDialogAccepted === true) {
      return { state: "already_trusted" };
    }
    if (existing?.hasTrustDialogAccepted === false) {
      return {
        state: "explicitly_untrusted",
        detail: `Preserved existing hasTrustDialogAccepted=false for ${folder} in ${configPath}.`
      };
    }
    const nextRoot: Record<string, unknown> = {
      ...root,
      projects: {
        ...projects,
        [folder]: {
          ...(existing ?? {}),
          hasTrustDialogAccepted: true
        }
      }
    };
    return {
      state: "needs_trust",
      nextContent: formatJsonLike(raw, nextRoot),
      snapshot: { topKeys, nestedKeys }
    };
  },

  verifyAfterAdd(afterRaw, folder, configPath, snapshot) {
    const after = parseJsonObject(afterRaw, configPath);
    const missingTop = snapshot.topKeys.filter((k) => !Object.prototype.hasOwnProperty.call(after, k));
    if (missingTop.length > 0) {
      return `Top-level keys regressed in ${configPath}: missing ${missingTop.join(", ")}.`;
    }
    const projects = after.projects as Record<string, unknown> | undefined;
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
      return `Missing 'projects' object in ${configPath} after write.`;
    }
    const missingProjects = (snapshot.nestedKeys ?? []).filter((k) => !Object.prototype.hasOwnProperty.call(projects, k));
    if (missingProjects.length > 0) {
      return `Existing project entries regressed in ${configPath}: missing ${missingProjects.length} key(s).`;
    }
    const entry = projects[folder] as Record<string, unknown> | undefined;
    if (entry?.hasTrustDialogAccepted !== true) {
      return `Expected projects["${folder}"].hasTrustDialogAccepted=true in ${configPath} after write.`;
    }
    return null;
  },

  inspectRemove(raw, folder, configPath) {
    if (raw === null) return { state: "already_absent" };
    const root = parseJsonObject(raw, configPath);
    const topKeys = Object.keys(root);
    const projectsRaw = root.projects;
    if (projectsRaw === undefined) return { state: "already_absent" };
    if (projectsRaw === null || typeof projectsRaw !== "object" || Array.isArray(projectsRaw)) {
      throw new Error(`Unexpected 'projects' field in ${configPath}; expected an object.`);
    }
    const projects = projectsRaw as Record<string, unknown>;
    const existingRaw = projects[folder];
    if (existingRaw === undefined) return { state: "already_absent" };
    if (existingRaw === null || typeof existingRaw !== "object" || Array.isArray(existingRaw)) {
      throw new Error(`Unexpected project entry for ${folder} in ${configPath}; expected an object.`);
    }
    const existing = existingRaw as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(existing, "hasTrustDialogAccepted")) {
      return { state: "already_absent" };
    }
    const remainingEntry = { ...existing };
    delete remainingEntry.hasTrustDialogAccepted;
    const nextProjects = { ...projects };
    const deletedFolder = Object.keys(remainingEntry).length === 0;
    if (deletedFolder) {
      delete nextProjects[folder];
    } else {
      nextProjects[folder] = remainingEntry;
    }
    const nextRoot = { ...root, projects: nextProjects };
    const nestedKeys = Object.keys(projects).filter((k) => !(deletedFolder && k === folder));
    return {
      state: "needs_remove",
      nextContent: formatJsonLike(raw, nextRoot),
      snapshot: { topKeys, nestedKeys }
    };
  },

  verifyAfterRemove(afterRaw, folder, configPath, snapshot) {
    const after = parseJsonObject(afterRaw, configPath);
    const missingTop = snapshot.topKeys.filter((k) => !Object.prototype.hasOwnProperty.call(after, k));
    if (missingTop.length > 0) {
      return `Top-level keys regressed in ${configPath}: missing ${missingTop.join(", ")}.`;
    }
    const projects = after.projects as Record<string, unknown> | undefined;
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
      return `Missing 'projects' object in ${configPath} after removal.`;
    }
    const missingProjects = (snapshot.nestedKeys ?? []).filter((k) => !Object.prototype.hasOwnProperty.call(projects, k));
    if (missingProjects.length > 0) {
      return `Existing project entries regressed in ${configPath} after removal.`;
    }
    const entry = projects[folder] as Record<string, unknown> | undefined;
    if (entry && Object.prototype.hasOwnProperty.call(entry, "hasTrustDialogAccepted")) {
      return `Expected hasTrustDialogAccepted to be removed for ${folder} in ${configPath}.`;
    }
    return null;
  }
};

const antigravityAdapter: HarnessTrustAdapter<JsonSnapshot> = {
  inspectAdd(raw, folder, configPath) {
    const root = raw === null ? {} : parseJsonObject(raw, configPath);
    const topKeys = Object.keys(root);
    if (Array.isArray(root.untrustedWorkspaces) && root.untrustedWorkspaces.includes(folder)) {
      return {
        state: "explicitly_untrusted",
        detail: `Preserved existing untrustedWorkspaces entry for ${folder} in ${configPath}.`
      };
    }
    const existingRaw = root.trustedWorkspaces;
    if (existingRaw !== undefined && !Array.isArray(existingRaw)) {
      throw new Error(`Unexpected 'trustedWorkspaces' field in ${configPath}; expected an array.`);
    }
    const existing = (existingRaw as unknown[] | undefined) ?? [];
    if (existing.includes(folder)) {
      return { state: "already_trusted" };
    }
    const arrayValues = existing.filter((v): v is string => typeof v === "string");
    const nextRoot: Record<string, unknown> = {
      ...root,
      trustedWorkspaces: [...existing, folder]
    };
    return {
      state: "needs_trust",
      nextContent: formatJsonLike(raw, nextRoot),
      snapshot: { topKeys, arrayValues }
    };
  },

  verifyAfterAdd(afterRaw, folder, configPath, snapshot) {
    const after = parseJsonObject(afterRaw, configPath);
    const missingTop = snapshot.topKeys.filter((k) => !Object.prototype.hasOwnProperty.call(after, k));
    if (missingTop.length > 0) {
      return `Top-level keys regressed in ${configPath}: missing ${missingTop.join(", ")}.`;
    }
    if (!Array.isArray(after.trustedWorkspaces)) {
      return `Missing 'trustedWorkspaces' array in ${configPath} after write.`;
    }
    if (!after.trustedWorkspaces.includes(folder)) {
      return `Expected "${folder}" in trustedWorkspaces in ${configPath} after write.`;
    }
    const missingValues = (snapshot.arrayValues ?? []).filter((v) => !(after.trustedWorkspaces as unknown[]).includes(v));
    if (missingValues.length > 0) {
      return `Pre-existing trustedWorkspaces entries regressed in ${configPath}.`;
    }
    return null;
  },

  inspectRemove(raw, folder, configPath) {
    if (raw === null) return { state: "already_absent" };
    const root = parseJsonObject(raw, configPath);
    const topKeys = Object.keys(root);
    const existingRaw = root.trustedWorkspaces;
    if (existingRaw === undefined) return { state: "already_absent" };
    if (!Array.isArray(existingRaw)) {
      throw new Error(`Unexpected 'trustedWorkspaces' field in ${configPath}; expected an array.`);
    }
    if (!existingRaw.includes(folder)) return { state: "already_absent" };
    const nextWorkspaces = existingRaw.filter((item) => item !== folder);
    const arrayValues = nextWorkspaces.filter((v): v is string => typeof v === "string");
    const nextRoot = { ...root, trustedWorkspaces: nextWorkspaces };
    return {
      state: "needs_remove",
      nextContent: formatJsonLike(raw, nextRoot),
      snapshot: { topKeys, arrayValues }
    };
  },

  verifyAfterRemove(afterRaw, folder, configPath, snapshot) {
    const after = parseJsonObject(afterRaw, configPath);
    const missingTop = snapshot.topKeys.filter((k) => !Object.prototype.hasOwnProperty.call(after, k));
    if (missingTop.length > 0) {
      return `Top-level keys regressed in ${configPath}: missing ${missingTop.join(", ")}.`;
    }
    if (!Array.isArray(after.trustedWorkspaces)) {
      return `Missing 'trustedWorkspaces' array in ${configPath} after removal.`;
    }
    if (after.trustedWorkspaces.includes(folder)) {
      return `Expected "${folder}" to be removed from trustedWorkspaces in ${configPath}.`;
    }
    const missingValues = (snapshot.arrayValues ?? []).filter((v) => !(after.trustedWorkspaces as unknown[]).includes(v));
    if (missingValues.length > 0) {
      return `Pre-existing trustedWorkspaces entries regressed in ${configPath} after removal.`;
    }
    return null;
  }
};

type NonSectionTomlMatch =
  | { kind: "decision"; line: number; rawValue: string; inlineTable: boolean }
  | { kind: "occupied"; reason: string };

function inspectNonSectionTomlEntry(
  scanned: ScannedToml,
  rootTable: string,
  folder: string,
  keyName: string,
  configPath: string
): NonSectionTomlMatch | null {
  const checkAssignments = (
    prefix: string[],
    assignments: Array<{ line: number; segments: string[]; rawValue: string }>
  ): NonSectionTomlMatch | null => {
    for (const a of assignments) {
      const full = [...prefix, ...a.segments];
      if (full.length === 1 && full[0] === rootTable) {
        // Root inline table: e.g. `projects = { "/tmp/room" = { trust_level = "untrusted" } }` or `projects = {}`.
        const outer = parseInlineTableEntries(a.rawValue);
        const folderVal = outer?.get(folder);
        if (folderVal !== undefined) {
          const val = parseInlineTableKeyValue(folderVal, keyName);
          if (val !== null) return { kind: "decision", line: a.line, rawValue: val, inlineTable: true };
        }
        return {
          kind: "occupied",
          reason: `Unsupported inline table for "${rootTable}" in ${configPath}; refusing to append a conflicting [${rootTable}.${quoteTomlBasicString(folder)}] section.`
        };
      }
      if (full.length === 2 && full[0] === rootTable && full[1] === folder) {
        const val = parseInlineTableKeyValue(a.rawValue, keyName);
        if (val !== null) return { kind: "decision", line: a.line, rawValue: val, inlineTable: true };
        return {
          kind: "occupied",
          reason: `Unsupported inline table entry for ${folder} under [${rootTable}] in ${configPath}; refusing to append a duplicate section.`
        };
      }
      if (full.length === 3 && full[0] === rootTable && full[1] === folder && full[2] === keyName) {
        return { kind: "decision", line: a.line, rawValue: a.rawValue, inlineTable: false };
      }
      if (full.length >= 3 && full[0] === rootTable && full[1] === folder) {
        return {
          kind: "occupied",
          reason: `Unsupported dotted-key entry for ${folder} under [${rootTable}] in ${configPath}; refusing to append a conflicting section.`
        };
      }
    }
    return null;
  };

  const fromRoot = checkAssignments([], scanned.rootAssignments);
  if (fromRoot) return fromRoot;
  for (const s of scanned.sections) {
    if (s.header.kind === "table" && s.header.segments.length === 1 && s.header.segments[0] === rootTable) {
      const fromSection = checkAssignments(s.header.segments, s.assignments);
      if (fromSection) return fromSection;
    }
  }
  return null;
}

function assertValidTomlCandidate(content: string, configPath: string): void {
  const err = validateTomlDocument(content);
  if (err) {
    throw new Error(`Refusing to write invalid TOML to ${configPath}: ${err}`);
  }
}

function removeSectionLines(lines: string[], section: TomlSection, keyLinesToRemove: Set<number>): string[] {
  const remainingAssignments = section.assignments.filter((a) => !keyLinesToRemove.has(a.line));
  let hasInnerComments = false;
  for (let i = section.headerLine + 1; i < section.endLine; i++) {
    if (keyLinesToRemove.has(i)) continue;
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("#")) hasInnerComments = true;
  }
  const removeEntireSection = remainingAssignments.length === 0 && !hasInnerComments;

  const drop = new Set<number>(keyLinesToRemove);
  if (removeEntireSection) {
    for (let i = section.headerLine; i < section.endLine; i++) {
      drop.add(i);
    }
    // Also drop a single preceding blank separator line if we are removing the last section
    // or if removing the section would leave consecutive blank lines.
    if (section.headerLine > 0 && lines[section.headerLine - 1].trim() === "") {
      const nextSurviving = section.endLine < lines.length ? lines[section.endLine] : null;
      if (nextSurviving === null || nextSurviving.trim() === "") {
        drop.add(section.headerLine - 1);
      }
    }
  }

  const next = lines.filter((_, idx) => !drop.has(idx));
  while (next.length > 0 && next[0].trim() === "" && removeEntireSection && section.headerLine === 0) {
    next.shift();
  }
  while (next.length > 0 && next[next.length - 1].trim() === "" && removeEntireSection) {
    next.pop();
  }
  return next;
}

function verifyTomlSnapshotPreserved(
  scanned: ScannedToml,
  configPath: string,
  snapshot: TomlSnapshot,
  excludedHeader?: string,
  excludedRootKey?: string
): string | null {
  const afterSnapshot = snapshotToml(scanned);
  const afterRoots = new Set(afterSnapshot.rootKeys);
  const afterSections = new Set(afterSnapshot.sectionHeaders);
  const missingRoots = snapshot.rootKeys.filter((k) => k !== excludedRootKey && !afterRoots.has(k));
  if (missingRoots.length > 0) {
    return `Pre-existing top-level keys regressed in ${configPath}: missing ${missingRoots.length} key(s).`;
  }
  const missingSections = snapshot.sectionHeaders.filter((h) => h !== excludedHeader && !afterSections.has(h));
  if (missingSections.length > 0) {
    return `Pre-existing TOML sections regressed in ${configPath}: missing ${missingSections.length} section(s).`;
  }
  return null;
}

const codexAdapter: HarnessTrustAdapter<TomlSnapshot> = {
  inspectAdd(raw, folder, configPath) {
    if (raw !== null) {
      const inputErr = validateTomlDocument(raw);
      if (inputErr) throw new Error(`Invalid TOML in ${configPath}: ${inputErr}`);
    }
    const scanned = scanToml(raw ?? "");
    const snapshot = snapshotToml(scanned);
    const matching = scanned.sections.filter(
      (s) => s.header.kind === "table" && s.header.segments.length === 2 && s.header.segments[0] === "projects" && s.header.segments[1] === folder
    );
    if (matching.length > 1) {
      throw new Error(`Duplicate [projects.${quoteTomlBasicString(folder)}] sections in ${configPath}; refusing to modify.`);
    }
    const nonSection = inspectNonSectionTomlEntry(scanned, "projects", folder, "trust_level", configPath);
    if (nonSection) {
      if (nonSection.kind === "occupied") throw new Error(nonSection.reason);
      const val = parseTomlStringValue(nonSection.rawValue);
      if (val === "trusted") return { state: "already_trusted" };
      return {
        state: "explicitly_untrusted",
        detail: `Preserved existing trust_level=${nonSection.rawValue} for ${folder} in ${configPath}.`
      };
    }
    if (matching.length === 1) {
      const section = matching[0];
      const existing = section.assignments.find((a) => a.segments.length === 1 && a.segments[0] === "trust_level");
      if (existing) {
        const val = parseTomlStringValue(existing.rawValue);
        if (val === "trusted") return { state: "already_trusted" };
        return {
          state: "explicitly_untrusted",
          detail: `Preserved existing trust_level=${existing.rawValue} for ${folder} in ${configPath}.`
        };
      }
      const nextLines = [...scanned.lines];
      const insertAt = findInsertionLineInSection(nextLines, section);
      nextLines.splice(insertAt, 0, 'trust_level = "trusted"');
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_trust",
        nextContent,
        snapshot
      };
    }
    const nextContent = appendTomlSection(scanned, [
      `[projects.${quoteTomlBasicString(folder)}]`,
      'trust_level = "trusted"'
    ]);
    assertValidTomlCandidate(nextContent, configPath);
    return { state: "needs_trust", nextContent, snapshot };
  },

  verifyAfterAdd(afterRaw, folder, configPath, snapshot) {
    const syntaxErr = validateTomlDocument(afterRaw);
    if (syntaxErr) return `Invalid TOML in ${configPath} after write: ${syntaxErr}`;
    const scanned = scanToml(afterRaw);
    const regressed = verifyTomlSnapshotPreserved(scanned, configPath, snapshot);
    if (regressed) return regressed;
    const check = codexAdapter.inspectAdd(afterRaw, folder, configPath, 0);
    if (check.state !== "already_trusted") {
      return `Expected [projects.${quoteTomlBasicString(folder)}] trust_level = "trusted" in ${configPath} after write.`;
    }
    return null;
  },

  inspectRemove(raw, folder, configPath) {
    if (raw === null) return { state: "already_absent" };
    const inputErr = validateTomlDocument(raw);
    if (inputErr) throw new Error(`Invalid TOML in ${configPath}: ${inputErr}`);
    const scanned = scanToml(raw);
    const snapshot = snapshotToml(scanned);
    const matching = scanned.sections.filter(
      (s) => s.header.kind === "table" && s.header.segments.length === 2 && s.header.segments[0] === "projects" && s.header.segments[1] === folder
    );
    if (matching.length > 1) {
      throw new Error(`Duplicate [projects.${quoteTomlBasicString(folder)}] sections in ${configPath}; refusing to modify.`);
    }
    if (matching.length === 1) {
      const section = matching[0];
      const keyLines = new Set(
        section.assignments.filter((a) => a.segments.length === 1 && a.segments[0] === "trust_level").map((a) => a.line)
      );
      if (keyLines.size === 0) return { state: "already_absent" };
      const nextLines = removeSectionLines(scanned.lines, section, keyLines);
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_remove",
        nextContent,
        snapshot
      };
    }
    const nonSection = inspectNonSectionTomlEntry(scanned, "projects", folder, "trust_level", configPath);
    if (nonSection?.kind === "decision" && !nonSection.inlineTable) {
      const nextLines = scanned.lines.filter((_, idx) => idx !== nonSection.line);
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_remove",
        nextContent,
        snapshot
      };
    }
    return { state: "already_absent" };
  },

  verifyAfterRemove(afterRaw, folder, configPath, snapshot) {
    const syntaxErr = validateTomlDocument(afterRaw);
    if (syntaxErr) return `Invalid TOML in ${configPath} after removal: ${syntaxErr}`;
    const scanned = scanToml(afterRaw);
    const targetHeader = headerKey({ kind: "table", segments: ["projects", folder] });
    const targetRoot = JSON.stringify(["projects", folder, "trust_level"]);
    const regressed = verifyTomlSnapshotPreserved(scanned, configPath, snapshot, targetHeader, targetRoot);
    if (regressed) return regressed;
    const check = codexAdapter.inspectAdd(afterRaw, folder, configPath, 0);
    if (check.state === "already_trusted") {
      return `Expected trust_level to be removed for ${folder} in ${configPath}.`;
    }
    return null;
  }
};

const grokAdapter: HarnessTrustAdapter<TomlSnapshot> = {
  inspectAdd(raw, folder, configPath, nowMs) {
    if (raw !== null) {
      const inputErr = validateTomlDocument(raw);
      if (inputErr) throw new Error(`Invalid TOML in ${configPath}: ${inputErr}`);
    }
    const scanned = scanToml(raw ?? "");
    const snapshot = snapshotToml(scanned);
    const matching = scanned.sections.filter(
      (s) => s.header.kind === "table" && s.header.segments.length === 2 && s.header.segments[0] === "folders" && s.header.segments[1] === folder
    );
    if (matching.length > 1) {
      throw new Error(`Duplicate [folders.${quoteTomlBasicString(folder)}] sections in ${configPath}; refusing to modify.`);
    }
    const nonSection = inspectNonSectionTomlEntry(scanned, "folders", folder, "trusted", configPath);
    if (nonSection) {
      if (nonSection.kind === "occupied") throw new Error(nonSection.reason);
      const val = parseTomlBooleanValue(nonSection.rawValue);
      if (val === true) return { state: "already_trusted" };
      if (val === false) {
        return {
          state: "explicitly_untrusted",
          detail: `Preserved existing trusted=false for ${folder} in ${configPath}.`
        };
      }
      throw new Error(`Unexpected trusted value (${nonSection.rawValue}) for ${folder} in ${configPath}.`);
    }
    const decidedAt = Math.floor(nowMs / 1000);
    if (matching.length === 1) {
      const section = matching[0];
      const existing = section.assignments.find((a) => a.segments.length === 1 && a.segments[0] === "trusted");
      if (existing) {
        const val = parseTomlBooleanValue(existing.rawValue);
        if (val === true) return { state: "already_trusted" };
        if (val === false) {
          return {
            state: "explicitly_untrusted",
            detail: `Preserved existing trusted=false for ${folder} in ${configPath}.`
          };
        }
        throw new Error(`Unexpected trusted value (${existing.rawValue}) for ${folder} in ${configPath}.`);
      }
      const hasDecidedAt = section.assignments.some((a) => a.segments.length === 1 && a.segments[0] === "decided_at");
      const nextLines = [...scanned.lines];
      const insertAt = findInsertionLineInSection(nextLines, section);
      const toInsert = hasDecidedAt ? ["trusted = true"] : ["trusted = true", `decided_at = ${decidedAt}`];
      nextLines.splice(insertAt, 0, ...toInsert);
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_trust",
        nextContent,
        snapshot
      };
    }
    const nextContent = appendTomlSection(scanned, [
      `[folders.${quoteTomlBasicString(folder)}]`,
      "trusted = true",
      `decided_at = ${decidedAt}`
    ]);
    assertValidTomlCandidate(nextContent, configPath);
    return { state: "needs_trust", nextContent, snapshot };
  },

  verifyAfterAdd(afterRaw, folder, configPath, snapshot) {
    const syntaxErr = validateTomlDocument(afterRaw);
    if (syntaxErr) return `Invalid TOML in ${configPath} after write: ${syntaxErr}`;
    const scanned = scanToml(afterRaw);
    const regressed = verifyTomlSnapshotPreserved(scanned, configPath, snapshot);
    if (regressed) return regressed;
    const check = grokAdapter.inspectAdd(afterRaw, folder, configPath, 0);
    if (check.state !== "already_trusted") {
      return `Expected [folders.${quoteTomlBasicString(folder)}] trusted = true in ${configPath} after write.`;
    }
    return null;
  },

  inspectRemove(raw, folder, configPath) {
    if (raw === null) return { state: "already_absent" };
    const inputErr = validateTomlDocument(raw);
    if (inputErr) throw new Error(`Invalid TOML in ${configPath}: ${inputErr}`);
    const scanned = scanToml(raw);
    const snapshot = snapshotToml(scanned);
    const matching = scanned.sections.filter(
      (s) => s.header.kind === "table" && s.header.segments.length === 2 && s.header.segments[0] === "folders" && s.header.segments[1] === folder
    );
    if (matching.length > 1) {
      throw new Error(`Duplicate [folders.${quoteTomlBasicString(folder)}] sections in ${configPath}; refusing to modify.`);
    }
    if (matching.length === 1) {
      const section = matching[0];
      const keyLines = new Set(
        section.assignments
          .filter((a) => a.segments.length === 1 && (a.segments[0] === "trusted" || a.segments[0] === "decided_at"))
          .map((a) => a.line)
      );
      if (keyLines.size === 0) return { state: "already_absent" };
      const nextLines = removeSectionLines(scanned.lines, section, keyLines);
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_remove",
        nextContent,
        snapshot
      };
    }
    const nonSection = inspectNonSectionTomlEntry(scanned, "folders", folder, "trusted", configPath);
    if (nonSection?.kind === "decision" && !nonSection.inlineTable) {
      const nextLines = scanned.lines.filter((_, idx) => idx !== nonSection.line);
      const nextContent = serializeTomlLines(nextLines, scanned.eol);
      assertValidTomlCandidate(nextContent, configPath);
      return {
        state: "needs_remove",
        nextContent,
        snapshot
      };
    }
    return { state: "already_absent" };
  },

  verifyAfterRemove(afterRaw, folder, configPath, snapshot) {
    const syntaxErr = validateTomlDocument(afterRaw);
    if (syntaxErr) return `Invalid TOML in ${configPath} after removal: ${syntaxErr}`;
    const scanned = scanToml(afterRaw);
    const targetHeader = headerKey({ kind: "table", segments: ["folders", folder] });
    const targetRoot = JSON.stringify(["folders", folder, "trusted"]);
    const regressed = verifyTomlSnapshotPreserved(scanned, configPath, snapshot, targetHeader, targetRoot);
    if (regressed) return regressed;
    const check = grokAdapter.inspectAdd(afterRaw, folder, configPath, 0);
    if (check.state === "already_trusted") {
      return `Expected trusted entry to be removed for ${folder} in ${configPath}.`;
    }
    return null;
  }
};

function adapterForAgent(agent: LaunchAgent): HarnessTrustAdapter<unknown> | null {
  switch (agent) {
    case "claude": return claudeAdapter as HarnessTrustAdapter<unknown>;
    case "codex": return codexAdapter as HarnessTrustAdapter<unknown>;
    case "grok": return grokAdapter as HarnessTrustAdapter<unknown>;
    case "antigravity": return antigravityAdapter as HarnessTrustAdapter<unknown>;
    case "opencode": return null;
  }
}

// ============================================================================
// Public API: preview, ensure, remove, and output formatters
// ============================================================================

export function previewHarnessFolderTrust(
  agent: LaunchAgent,
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustEntry {
  const folder = canonicalTrustFolder(folderPath);
  const home = resolveHomeDir(options);
  const adapter = adapterForAgent(agent);
  const configPath = resolveTrustConfigPath(agent, options);

  if (!adapter || !configPath) {
    return {
      agent,
      folder,
      config_path: null,
      status: "not_needed",
      detail: "No folder-trust store to mark (OpenCode v2 unverified)."
    };
  }
  if (isDisallowedScope(folder, home)) {
    return {
      agent,
      folder,
      config_path: configPath,
      status: "skipped",
      detail: "Refusing to pre-trust the home directory or filesystem root."
    };
  }

  try {
    const stat = readStatSnapshot(configPath);
    assertNotSymlinkConfig(stat, configPath, options);
    const raw = stat.exists ? fs.readFileSync(configPath, "utf8") : null;
    const inspection = adapter.inspectAdd(raw, folder, configPath, (options.now ?? Date.now)());
    if (inspection.state === "already_trusted") {
      return {
        agent,
        folder,
        config_path: configPath,
        status: "already_trusted",
        detail: `Already trusted in ${displayTrustPath(configPath, options)}.`
      };
    }
    if (inspection.state === "explicitly_untrusted") {
      return {
        agent,
        folder,
        config_path: configPath,
        status: "explicitly_untrusted",
        detail: inspection.detail
      };
    }
    return {
      agent,
      folder,
      config_path: configPath,
      status: "would_mark",
      detail: `Would mark ${folder} trusted in ${displayTrustPath(configPath, options)}.`,
      undo: undoHint(agent, folder, configPath, options)
    };
  } catch (error) {
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
}

export function previewFolderTrust(
  agents: readonly LaunchAgent[],
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustEntry[] {
  return agents.map((agent) => previewHarnessFolderTrust(agent, folderPath, options));
}

export function ensureHarnessFolderTrust(
  agent: LaunchAgent,
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustEntry {
  const folder = canonicalTrustFolder(folderPath);
  const home = resolveHomeDir(options);
  const adapter = adapterForAgent(agent);
  const configPath = resolveTrustConfigPath(agent, options);

  if (!adapter || !configPath) {
    return {
      agent,
      folder,
      config_path: null,
      status: "not_needed",
      detail: "No folder-trust store to mark (OpenCode v2 unverified)."
    };
  }
  if (isDisallowedScope(folder, home)) {
    return {
      agent,
      folder,
      config_path: configPath,
      status: "skipped",
      detail: "Refusing to pre-trust the home directory or filesystem root."
    };
  }

  const maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const now = options.now ?? Date.now;

  // Fast read-only check before creating a missing parent dir or sibling lock:
  // if the file already records trust or explicit distrust, make zero writes
  // and leave zero lock/directory side effects.
  try {
    const initialStat = readStatSnapshot(configPath);
    assertNotSymlinkConfig(initialStat, configPath, options);
    if (initialStat.exists) {
      const initialRaw = fs.readFileSync(configPath, "utf8");
      const quick = adapter.inspectAdd(initialRaw, folder, configPath, now());
      if (quick.state === "already_trusted") {
        return {
          agent,
          folder,
          config_path: configPath,
          status: "already_trusted",
          detail: `Already trusted in ${displayTrustPath(configPath, options)}.`
        };
      }
      if (quick.state === "explicitly_untrusted") {
        return {
          agent,
          folder,
          config_path: configPath,
          status: "explicitly_untrusted",
          detail: quick.detail
        };
      }
    }
  } catch (error) {
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }

  let release: (() => void) | null = null;
  try {
    release = acquireSiblingLock(configPath, options);
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const beforeStat = readStatSnapshot(configPath);
      assertNotSymlinkConfig(beforeStat, configPath, options);
      const raw = beforeStat.exists ? fs.readFileSync(configPath, "utf8") : null;
      const inspection = adapter.inspectAdd(raw, folder, configPath, now());
      if (inspection.state === "already_trusted") {
        return {
          agent,
          folder,
          config_path: configPath,
          status: "already_trusted",
          detail: `Already trusted in ${displayTrustPath(configPath, options)}.`
        };
      }
      if (inspection.state === "explicitly_untrusted") {
        return {
          agent,
          folder,
          config_path: configPath,
          status: "explicitly_untrusted",
          detail: inspection.detail
        };
      }

      const tempPath = writeTempFileSynced(configPath, inspection.nextContent);
      try {
        options.onBeforeRename?.(attempt, configPath);
        const currentStat = readStatSnapshot(configPath);
        assertNotSymlinkConfig(currentStat, configPath, options);
        if (!sameStat(beforeStat, currentStat)) {
          fs.rmSync(tempPath, { force: true });
          if (attempt + 1 < maxRetries) continue;
          return {
            agent,
            folder,
            config_path: configPath,
            status: "failed",
            detail: `Config file ${displayTrustPath(configPath, options)} changed concurrently during edit (after ${maxRetries} attempts); left untouched.`
          };
        }
        fs.renameSync(tempPath, configPath);
        options.onAfterRename?.(configPath);
      } catch (error) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
        throw error;
      }

      // Post-rename read-back verification: confirm trust entry is present and
      // pre-existing top-level keys/sections did not regress.
      const afterRaw = fs.readFileSync(configPath, "utf8");
      const regression = adapter.verifyAfterAdd(afterRaw, folder, configPath, inspection.snapshot);
      if (regression) {
        throw new FolderTrustRegressionError(agent, configPath, regression);
      }
      return {
        agent,
        folder,
        config_path: configPath,
        status: "marked",
        detail: `Marked ${folder} trusted in ${displayTrustPath(configPath, options)}.`,
        undo: undoHint(agent, folder, configPath, options)
      };
    }
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: `Failed to update ${displayTrustPath(configPath, options)} after ${maxRetries} attempts.`
    };
  } catch (error) {
    if (error instanceof FolderTrustRegressionError) throw error;
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    release?.();
  }
}

export function ensureFolderTrust(
  agents: readonly LaunchAgent[],
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustEntry[] {
  return agents.map((agent) => ensureHarnessFolderTrust(agent, folderPath, options));
}

export function removeHarnessFolderTrust(
  agent: LaunchAgent,
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustRemovalEntry {
  const folder = canonicalTrustFolder(folderPath);
  const adapter = adapterForAgent(agent);
  const configPath = resolveTrustConfigPath(agent, options);

  if (!adapter || !configPath) {
    return {
      agent,
      folder,
      config_path: null,
      status: "not_needed",
      detail: "No folder-trust store for OpenCode."
    };
  }

  const maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_MAX_RETRIES);

  try {
    const initialStat = readStatSnapshot(configPath);
    assertNotSymlinkConfig(initialStat, configPath, options);
    if (!initialStat.exists) {
      return {
        agent,
        folder,
        config_path: configPath,
        status: "already_absent",
        detail: `${displayTrustPath(configPath, options)} does not exist.`
      };
    }
    const initialRaw = fs.readFileSync(configPath, "utf8");
    const quick = adapter.inspectRemove(initialRaw, folder, configPath);
    if (quick.state === "already_absent") {
      return {
        agent,
        folder,
        config_path: configPath,
        status: "already_absent",
        detail: `No trust entry for ${folder} in ${displayTrustPath(configPath, options)}.`
      };
    }
  } catch (error) {
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }

  let release: (() => void) | null = null;
  try {
    release = acquireSiblingLock(configPath, options);
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const beforeStat = readStatSnapshot(configPath);
      assertNotSymlinkConfig(beforeStat, configPath, options);
      const raw = beforeStat.exists ? fs.readFileSync(configPath, "utf8") : null;
      const inspection = adapter.inspectRemove(raw, folder, configPath);
      if (inspection.state === "already_absent") {
        return {
          agent,
          folder,
          config_path: configPath,
          status: "already_absent",
          detail: `No trust entry for ${folder} in ${displayTrustPath(configPath, options)}.`
        };
      }

      const tempPath = writeTempFileSynced(configPath, inspection.nextContent);
      try {
        options.onBeforeRename?.(attempt, configPath);
        const currentStat = readStatSnapshot(configPath);
        assertNotSymlinkConfig(currentStat, configPath, options);
        if (!sameStat(beforeStat, currentStat)) {
          fs.rmSync(tempPath, { force: true });
          if (attempt + 1 < maxRetries) continue;
          return {
            agent,
            folder,
            config_path: configPath,
            status: "failed",
            detail: `Config file ${displayTrustPath(configPath, options)} changed concurrently during removal (after ${maxRetries} attempts); left untouched.`
          };
        }
        fs.renameSync(tempPath, configPath);
        options.onAfterRename?.(configPath);
      } catch (error) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
        throw error;
      }

      const afterRaw = fs.readFileSync(configPath, "utf8");
      const regression = adapter.verifyAfterRemove(afterRaw, folder, configPath, inspection.snapshot);
      if (regression) {
        throw new FolderTrustRegressionError(agent, configPath, regression);
      }
      return {
        agent,
        folder,
        config_path: configPath,
        status: "removed",
        detail: `Removed ${folder} trust entry from ${displayTrustPath(configPath, options)}.`
      };
    }
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: `Failed to remove ${folder} from ${displayTrustPath(configPath, options)} after ${maxRetries} attempts.`
    };
  } catch (error) {
    if (error instanceof FolderTrustRegressionError) throw error;
    return {
      agent,
      folder,
      config_path: configPath,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    release?.();
  }
}

export function removeFolderTrust(
  agents: readonly LaunchAgent[],
  folderPath: string,
  options: FolderTrustOptions = {}
): FolderTrustRemovalEntry[] {
  return agents.map((agent) => removeHarnessFolderTrust(agent, folderPath, options));
}

export function renderFolderTrustPreviewLines(
  entries: readonly FolderTrustEntry[],
  options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string[] {
  if (entries.length === 0) return [];
  const lines: string[] = [];
  for (const entry of entries) {
    const label = agentTrustLabel(entry.agent).padEnd(9);
    const shownPath = entry.config_path ? displayTrustPath(entry.config_path, options) : null;
    if (entry.status === "would_mark") {
      lines.push(`  ${label} would mark ${entry.folder} in ${shownPath}`);
    } else if (entry.status === "already_trusted") {
      lines.push(`  ${label} already trusted in ${shownPath}`);
    } else if (entry.status === "explicitly_untrusted") {
      lines.push(`  ${label} preserved untrusted in ${shownPath}`);
    } else if (entry.status === "not_needed") {
      lines.push(`  ${label} none needed (no folder-trust store; OpenCode v2 unverified)`);
    } else if (entry.status === "skipped") {
      lines.push(`  ${label} skipped (${entry.detail})`);
    } else {
      lines.push(`  ${label} failed (${entry.detail})`);
    }
  }
  return lines;
}

export function renderFolderTrustSummaryLines(
  entries: readonly FolderTrustEntry[],
  options: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string[] {
  if (entries.length === 0) return [];
  const lines: string[] = [];
  const marked = entries.filter((entry) => entry.status === "marked");
  if (marked.length > 0) {
    const folder = marked[0].folder;
    const names = marked.map((entry) => agentTrustLabel(entry.agent)).join(", ");
    const files = marked
      .map((entry) => (entry.config_path ? displayTrustPath(entry.config_path, options) : null))
      .filter((value): value is string => Boolean(value));
    lines.push(
      `Marked ${folder} trusted for ${names}. Undo: remove that folder from ${files.join(", ")} (see docs/skip-permission-prompts.md).`
    );
  }
  for (const entry of entries) {
    if (entry.status === "explicitly_untrusted") {
      const shownPath = entry.config_path ? displayTrustPath(entry.config_path, options) : "config";
      lines.push(`Preserved existing untrusted setting for ${agentTrustLabel(entry.agent)} in ${shownPath}.`);
    } else if (entry.status === "skipped") {
      lines.push(`Skipped folder trust for ${agentTrustLabel(entry.agent)}: ${entry.detail}`);
    } else if (entry.status === "failed") {
      lines.push(`Could not pre-trust ${entry.folder} for ${agentTrustLabel(entry.agent)}: ${entry.detail}`);
    }
  }
  return lines;
}
