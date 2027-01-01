import type { KeeperApprovalRequest, SetKeeperFolder } from "./types.js";

const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]!);
}

export function requestLabel(request: KeeperApprovalRequest): string {
  if (request.set) return `${request.previous ? "Replace the keeper" : "Designate a keeper"} for set ${clean(request.set.name)}`;
  if (request.same_session && request.previous) return "Reattach keeper after process restart";
  return request.previous ? "Move a keeper designation" : "Designate a keeper";
}

function folderEffect(folder: SetKeeperFolder): string {
  switch (folder.action) {
    case "designate": return "gets this keeper";
    case "designated":
    case "already": return "already has this keeper";
    case "kept": return `keeps keeper ${clean(folder.keeper_alias ?? "")} (left unchanged)`;
    case "member": return "this session is a member here (left unchanged)";
    case "not_open": return "not open yet; gets this keeper when a set start opens it";
  }
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const MUSHROOM_MARK_SVG = `<svg class="mark" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true" focusable="false">
  <rect class="mark-bg" x="1" y="1" width="30" height="30" rx="9" />
  <path class="mark-stem" d="M13 17.5h6l.7 6.3a2.2 2.2 0 0 1-2.18 2.45h-3.04a2.2 2.2 0 0 1-2.18-2.45L13 17.5Z" />
  <path class="mark-cap" d="M6.5 17.5C6.5 11.4 10.7 6.8 16 6.8s9.5 4.6 9.5 10.7c0 .8-.65 1.45-1.45 1.45H7.95c-.8 0-1.45-.65-1.45-1.45Z" />
  <circle class="mark-spot" cx="12.2" cy="12.4" r="1.55" />
  <circle class="mark-spot" cx="18.8" cy="11.2" r="1.25" />
  <circle class="mark-spot" cx="16.4" cy="15.3" r="1.15" />
</svg>`;

const APPROVAL_STYLES = `:root {
  color-scheme: dark;
  --bg: #080f19;
  --surface: #0a1422;
  --inset: #172331;
  --border: #263545;
  --border-strong: #40576c;
  --text: #e2effa;
  --text-secondary: #b4c8da;
  --text-muted: #98aec2;
  --shadow: 0 16px 48px rgba(0,0,0,.36);
  --mark-bg: var(--inset);
  --mark-cap: #83d3f3;
  --mark-spot: var(--bg);
  --mark-stem: var(--mark-cap);
  --pill-bg: var(--inset);
  --pill-text: var(--text-secondary);
  --warn-bg: #302923;
  --warn-border: #ffbf69;
  --warn-text: #ffd598;
  --new-bg: var(--warn-bg);
  --new-border: var(--warn-border);
  --new-text: var(--warn-text);
  --new-row-bg: #242427;
  --ok-bg: #123030;
  --ok-border: #468e7a;
  --ok-text: #7fddbf;
  --approve-bg: #83d3f3;
  --approve-hover: #a2e4ff;
  --approve-active: #65bbdf;
  --approve-text: var(--bg);
  --decline-bg: var(--inset);
  --decline-border: var(--border-strong);
  --decline-text: var(--text);
  --decline-hover-bg: #352332;
  --decline-hover-border: #ff8787;
  --decline-hover-text: #ffb0b0;
  --focus: var(--approve-bg);
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
}

body {
  min-height: 100vh;
  background: var(--bg);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 40px 20px 56px;
}

.card {
  width: 100%;
  max-width: 660px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  box-shadow: var(--shadow);
  padding: 28px 32px 30px;
}

.brand-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-secondary);
}

.mark {
  display: block;
  flex-shrink: 0;
}

.mark-bg { fill: var(--mark-bg); }
.mark-cap { fill: var(--mark-cap); }
.mark-spot { fill: var(--mark-spot); }
.mark-stem { fill: var(--mark-stem); }

.origin-tag {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  background: var(--inset);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 3px 10px;
}

h1 {
  margin: 0 0 18px;
  font-size: 1.45rem;
  font-weight: 650;
  line-height: 1.25;
  letter-spacing: -0.02em;
  color: var(--text);
}

.lead {
  margin: 0;
  font-size: 0.98rem;
  color: var(--text-secondary);
}

.callout {
  margin: 0 0 18px;
  padding: 12px 15px;
  border-radius: 10px;
  border: 1px solid var(--warn-border);
  border-left-width: 4px;
  background: var(--warn-bg);
  color: var(--warn-text);
  font-size: 0.93rem;
}

.callout p {
  margin: 0;
}

.callout p + p {
  margin-top: 6px;
}

.callout-label {
  display: inline-block;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  margin-bottom: 3px;
}

.section {
  margin-top: 20px;
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-muted);
}

.section-summary {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.meta-card {
  background: var(--inset);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin: 0;
  display: grid;
  grid-template-columns: minmax(100px, 128px) minmax(0, 1fr);
  gap: 8px 14px;
}

.meta-card dt {
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-muted);
}

.meta-card dd {
  margin: 0;
  font-size: 14px;
  color: var(--text);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.alias {
  font-weight: 600;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 0.88em;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  background: var(--pill-bg);
  color: var(--pill-text);
  white-space: nowrap;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  line-height: 1.4;
  border: 1px solid transparent;
  white-space: nowrap;
  flex-shrink: 0;
}

.badge-new {
  background: var(--new-bg);
  border-color: var(--new-border);
  color: var(--new-text);
}

.badge-approved {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok-text);
}

.badge-neutral {
  background: var(--pill-bg);
  border-color: var(--border);
  color: var(--pill-text);
}

.badge-status {
  margin-bottom: 12px;
}

.scope-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.scope-item {
  background: var(--inset);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 11px 14px;
}

.scope-item-new {
  background: var(--new-row-bg);
  border-color: var(--new-border);
}

.scope-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.scope-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 13.5px;
  font-weight: 550;
  color: var(--text);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.scope-meta {
  margin-top: 5px;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 13px;
  color: var(--text-secondary);
}

.scope-sep {
  color: var(--text-muted);
  user-select: none;
}

.room-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 12px;
  color: var(--text-muted);
  overflow-wrap: anywhere;
}

.effect-muted {
  color: var(--text-muted);
}

.empty-scope {
  margin: 0;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--inset);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 14px;
}

.scope-note {
  margin: 12px 0 0;
  font-size: 13px;
  color: var(--text-muted);
}

.actions {
  margin-top: 26px;
  padding-top: 20px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.btn {
  appearance: none;
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  min-height: 44px;
  padding: 10px 24px;
  border-radius: 10px;
  border: 1px solid transparent;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}

.btn:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}

.btn-approve {
  background: var(--approve-bg);
  color: var(--approve-text);
  min-width: 136px;
}

.btn-approve:hover {
  background: var(--approve-hover);
}

.btn-approve:active {
  background: var(--approve-active);
}

.btn-decline {
  background: var(--decline-bg);
  border-color: var(--decline-border);
  color: var(--decline-text);
  min-width: 118px;
}

.btn-decline:hover {
  background: var(--decline-hover-bg);
  border-color: var(--decline-hover-border);
  color: var(--decline-hover-text);
}

@media (max-width: 520px) {
  body {
    padding: 18px 12px 32px;
  }
  .card {
    padding: 20px 18px 22px;
    border-radius: 14px;
  }
  .meta-card {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .meta-card dt {
    margin-top: 8px;
  }
  .meta-card dt:first-child {
    margin-top: 0;
  }
  .actions {
    flex-direction: column;
    align-items: stretch;
  }
  .scope-meta {
    flex-direction: column;
    gap: 2px;
  }
  .scope-sep {
    display: none;
  }
  .btn {
    width: 100%;
  }
}`;

function renderDocument(title: string, badge: string, styleNonce: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style nonce="${escapeHtml(styleNonce)}">${APPROVAL_STYLES}</style>
</head>
<body>
<main class="card">
<header class="brand-bar">
  <span class="brand">${MUSHROOM_MARK_SVG}<span>shrooms</span></span>
  <span class="origin-tag">${escapeHtml(badge)}</span>
</header>
${body}
</main>
</body>
</html>`;
}

function renderScopeSection(request: KeeperApprovalRequest): string {
  if (request.set) {
    const { set } = request;
    const approved = set.folders.filter(folder => folder.approved).length;
    const fresh = set.folders.length - approved;
    const summary = `Set ${clean(set.name)} · ${count(set.folders.length, "folder")}${approved ? ` · ${fresh} new, ${approved} already approved` : ""}`;
    const items = set.folders.map(folder => {
      const badge = approved
        ? folder.approved
          ? `<span class="badge badge-approved">already approved</span>`
          : `<span class="badge badge-new">NEW</span>`
        : "";
      const isNew = approved > 0 && !folder.approved;
      const mutedEffect = folder.action === "kept" || folder.action === "member";
      return `<li class="scope-item${isNew ? " scope-item-new" : ""}">
  <div class="scope-row"><code class="scope-path">${escapeHtml(clean(folder.canonical_path))}</code>${badge}</div>
  <div class="scope-meta"><code class="room-id">${escapeHtml(clean(folder.room_id ?? "no room yet"))}</code><span class="scope-sep" aria-hidden="true">·</span><span class="${mutedEffect ? "effect-muted" : ""}">${escapeHtml(folderEffect(folder))}</span></div>
</li>`;
    }).join("\n");
    return `<section class="section" aria-labelledby="scope-heading">
<div class="section-head">
  <h2 id="scope-heading" class="section-title">Set folders</h2>
  <p class="section-summary">${escapeHtml(summary)}</p>
</div>
<ul class="scope-list">
${items}
</ul>
<p class="scope-note">Approving covers exactly these folders. Adding a folder or moving one to a new path asks again.</p>
</section>`;
  }

  const heading = request.rooms.length === 1 ? "Target room" : "Rooms";
  if (!request.rooms.length) {
    return `<section class="section" aria-labelledby="scope-heading">
<div class="section-head"><h2 id="scope-heading" class="section-title">${heading}</h2></div>
<p class="empty-scope">No rooms currently use this inbox.</p>
</section>`;
  }
  const items = request.rooms.map(room => `<li class="scope-item">
  <div class="scope-row"><code class="scope-path">${escapeHtml(clean(room.canonical_path))}</code></div>
  <div class="scope-meta"><code class="room-id">${escapeHtml(clean(room.room_id))}</code></div>
</li>`).join("\n");
  return `<section class="section" aria-labelledby="scope-heading">
<div class="section-head"><h2 id="scope-heading" class="section-title">${heading}</h2></div>
<ul class="scope-list">
${items}
</ul>
</section>`;
}

function renderWarnings(request: KeeperApprovalRequest): string {
  const lines: string[] = [];
  if (request.same_session && request.previous) {
    const subject = request.caller.transport === "codex_queue"
      ? "Codex thread"
      : request.caller.transport === "antigravity_app"
        ? "Antigravity Desktop chat"
        : "session";
    const pidChange = request.previous.pid !== undefined
      ? `Previous process <code class="mono">PID ${escapeHtml(String(request.previous.pid))}</code> (gone) → <code class="mono">PID ${escapeHtml(String(request.caller.pid))}</code>.`
      : `Previous process is gone; requesting process is <code class="mono">PID ${escapeHtml(String(request.caller.pid))}</code>.`;
    lines.push(`<p>The caller reports the same ${subject} (<code class="mono">${escapeHtml(clean(request.previous.agent_id))}</code>) on a new process. Shrooms cannot independently verify that continuity across a process restart, so operator approval is required.</p>`);
    lines.push(`<p>${pidChange} Approving preserves room assignments${request.sets?.length ? ", set approvals," : ""} and pending deliveries without duplicates.</p>`);
  } else if (request.previous) {
    lines.push(`<p>Replacing <code class="mono">${escapeHtml(clean(request.previous.agent_id))}</code> (${request.previous.reachable ? "live" : "unverified"})</p>`);
  }
  if (request.sets?.length) {
    const label = request.sets.length === 1 ? "set" : "sets";
    const names = request.sets.map(name => `<code class="mono">${escapeHtml(clean(name))}</code>`).join(", ");
    lines.push(`<p>${request.same_session ? "Preserves" : "Also moves"} the keeper approval of ${label} ${names}</p>`);
  }
  if (!lines.length) return "";
  const label = request.same_session && request.previous
    ? "Process restart — approval required"
    : request.previous
      ? "Replacement warning"
      : "Scope warning";
  return `<div class="callout" role="note">
<span class="callout-label">${label}</span>
${lines.join("\n")}
</div>`;
}

export function renderKeeperApprovalPage(
  request: KeeperApprovalRequest,
  options: { route: string; token: string; styleNonce: string }
): string {
  const { caller } = request;
  const transport = caller.transport === "codex_queue"
    ? "Codex"
    : caller.transport === "antigravity_app"
      ? "Antigravity Desktop"
      : "Claude";
  const body = `<h1>${escapeHtml(requestLabel(request))}</h1>
${renderWarnings(request)}
<section class="section" aria-labelledby="session-heading">
<div class="section-head"><h2 id="session-heading" class="section-title">Requesting session</h2></div>
<dl class="meta-card">
  <dt>Alias</dt>
  <dd><span class="alias">${escapeHtml(clean(caller.alias))}</span><span class="pill">${transport}</span></dd>
  <dt>Agent ID</dt>
  <dd><code class="mono">${escapeHtml(clean(caller.agent_id))}</code></dd>
  <dt>Process</dt>
  <dd><code class="mono">PID ${escapeHtml(String(caller.pid))}</code></dd>
</dl>
</section>
${renderScopeSection(request)}
<form class="actions" method="post" action="${escapeHtml(options.route)}">
  <input type="hidden" name="token" value="${escapeHtml(options.token)}">
  <button class="btn btn-approve" type="submit" name="decision" value="approve">Approve</button>
  <button class="btn btn-decline" type="submit" name="decision" value="decline">Decline</button>
</form>`;
  return renderDocument("Rooms approval", "Local approval", options.styleNonce, body);
}

export function renderApprovalNoticePage(options: {
  title: string;
  badge: string;
  heading: string;
  message: string;
  styleNonce: string;
  statusPill?: { label: string; tone: "approved" | "neutral" };
}): string {
  const pill = options.statusPill
    ? `<span class="badge badge-status ${options.statusPill.tone === "approved" ? "badge-approved" : "badge-neutral"}">${escapeHtml(options.statusPill.label)}</span>\n`
    : "";
  const body = `${pill}<h1>${escapeHtml(options.heading)}</h1>
<p class="lead">${escapeHtml(options.message)}</p>`;
  return renderDocument(options.title, options.badge, options.styleNonce, body);
}
