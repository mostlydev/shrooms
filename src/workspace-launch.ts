import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { previewFolderTrust, type FolderTrustEntry } from "./folder-trust.js";
import type { HarnessId } from "./harness-model.js";
import {
  listHerdrAgents,
  paneExists,
  readPaneLayout,
  type HerdrAgent,
  type HerdrContext,
  type HerdrRunner
} from "./herdr.js";
import {
  findHerdrAgentForMember,
  isLiveMember,
  proveMemberInPane,
  proveOpencodeV2MemberInPane,
  proveChatMemberInPane,
  type StartTimeReader
} from "./launch-identity.js";
import type { LaunchRecord } from "./launch-record.js";
import type { PaneBackend } from "./pane-backend.js";
import { resolveContextPath } from "./path-resolution.js";
import type { ProcessInspector } from "./process-utils.js";
import type { SeatOccupant } from "./seat-census.js";
import { resolvePrimarySkillTargetPath } from "./skill-install.js";
import type { RoomMember } from "./types.js";

export type LaunchTopology = "here" | "new-tab" | "new-workspace";
export type LaunchAgent = "claude" | "codex" | "grok" | "opencode" | "antigravity";
export type CheckStatus = "ok" | "uncertain" | "failed";

export interface LaunchAdapter {
  herdr_kind: string;
  harness: HarnessId;
  executable: string;
  // Interactive positional prompt accepted after Herdr's `--`.
  initial_prompt: boolean;
  cli_args: string[];
  experimental: boolean;
  default_enabled: boolean;
}

// Explicit per-harness adapters; other Herdr kinds are not implied support.
const LAUNCH_ADAPTERS: Record<LaunchAgent, LaunchAdapter> = {
  claude: { herdr_kind: "claude", harness: "claude-code", executable: "claude", initial_prompt: true, cli_args: [], experimental: false, default_enabled: true },
  // With the shared daemon, Codex tools and hooks inherit the daemon's stale
  // Herdr pane and PID, so neither Herdr nor tt can prove the new pane joined.
  codex: { herdr_kind: "codex", harness: "codex", executable: "codex", initial_prompt: true, cli_args: ["--no-daemon"], experimental: false, default_enabled: true },
  grok: { herdr_kind: "grok", harness: "grok", executable: "grok", initial_prompt: true, cli_args: [], experimental: true, default_enabled: false },
  opencode: { herdr_kind: "opencode", harness: "opencode", executable: "opencode", initial_prompt: true, cli_args: ["--prompt"], experimental: true, default_enabled: false },
  antigravity: { herdr_kind: "agy", harness: "antigravity", executable: "agy", initial_prompt: true, cli_args: ["--prompt-interactive"], experimental: true, default_enabled: true }
};

export const LAUNCH_AGENTS = Object.keys(LAUNCH_ADAPTERS) as LaunchAgent[];

/**
 * How a pane reopens a headless worker's own conversation. `verified` means
 * the interactive flag and the id the server adapter records were checked to
 * be the same thing; an unverified harness gets a fresh pane and says why.
 */
export type PaneResumeSupport = { verified: true } | { verified: false; reason: string };

const PANE_RESUME: Record<LaunchAgent, PaneResumeSupport> = {
  // `claude --resume <session-id>`; the adapter starts with --session-id/--resume of that same id.
  claude: { verified: true },
  // `codex resume [SESSION_ID]` takes the thread id the app-server adapter opens with thread/start.
  codex: { verified: true },
  // `opencode --session <id>`; the adapter opens that same conversation over its own API.
  opencode: { verified: true },
  grok: { verified: false, reason: "grok --resume is not proven to accept the session id of a headless (ACP) worker" },
  antigravity: { verified: false, reason: "agy --conversation is not proven to accept the session id of a headless (ACP) worker" }
};

export function paneResumeSupport(agent: LaunchAgent): PaneResumeSupport {
  return PANE_RESUME[agent];
}

/**
 * The agent arguments after Herdr's `--`, before the prompt. A resume names
 * the exact session; Codex takes it through its `resume` subcommand.
 */
export function paneStartArgs(agent: LaunchAgent, options: { model?: string; resumeSessionId?: string } = {}): string[] {
  const model = options.model ? ["--model", options.model] : [];
  const resume = options.resumeSessionId;
  if (!resume) return [...model, ...LAUNCH_ADAPTERS[agent].cli_args];
  switch (agent) {
    case "codex": return ["resume", "--no-daemon", ...model, resume];
    case "antigravity": return [...model, "--conversation", resume, "--prompt-interactive"];
    case "claude":
    case "grok": return [...model, "--resume", resume];
    case "opencode": return [...model, "--session", resume, "--prompt"];
  }
}

export function launchAdapter(agent: LaunchAgent): LaunchAdapter {
  return LAUNCH_ADAPTERS[agent];
}

const CHAT_MEMBER_PATTERN = /^human:[^:]+:chat:/;

export interface LaunchCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  remedy?: string;
}

export interface LaunchAgentPlan {
  agent: LaunchAgent;
  action: "launch" | "skip" | "inspect";
  reason?: string;
  experimental: boolean;
  herdr_name: string;
  skill_path: string;
  prompt_delivery: "initial_argument" | "agent_prompt";
  prompt: string;
  model?: string;
  /** The exact session this pane reopens. */
  resume_session_id?: string;
  opencode_v2?: { executable: string; session_id: string };
}

export type LaunchStepKind = "anchor" | "chat" | "split" | "start" | "prompt" | "focus";

// Steps are the single description of a launch: --print renders them and the
// executor runs them, substituting <placeholders> with pane IDs Herdr returns.
export interface LaunchStep {
  kind: LaunchStepKind;
  agent?: LaunchAgent;
  produces?: string;
  description: string;
  argv: string[];
}

export const AGENT_START_TIMEOUT_MS = 60_000;
export const AGENT_PROMPT_TIMEOUT_MS = 120_000;

export interface WorkspaceLaunchPlan {
  status: "ready" | "needs_confirmation" | "blocked";
  canonical_path: string;
  room_id: string | null;
  topology: LaunchTopology;
  herdr: HerdrContext | null;
  // Which pane manager runs the steps; tmux performs Herdr's verbs itself.
  backend: PaneBackend | null;
  checks: LaunchCheck[];
  chat: { action: "launch" | "skip" | "inspect"; reason?: string };
  agents: LaunchAgentPlan[];
  folder_trust?: FolderTrustEntry[];
  steps: LaunchStep[];
}

export interface PlanWorkspaceLaunchInput {
  agents: LaunchAgent[];
  context_path: string;
  topology: LaunchTopology;
  herdr: HerdrContext | null;
  backend?: PaneBackend | null;
  runner: HerdrRunner;
  room: { room_id: string; members: RoomMember[] } | null;
  /**
   * Room every launched pane is pinned to through TT_ROOM, independent of the
   * panes' cwd (a linked worktree checkout may not contain the room path).
   * A preview of a room that does not exist yet shows a placeholder.
   */
  pin_room_id?: string | null;
  readStartTime: StartTimeReader;
  inspector?: ProcessInspector;
  hostId?: string;
  record?: LaunchRecord | null;
  /** An explicit up treats previous pane attempts as diagnostics. */
  recover_stale_launches?: boolean;
  /** Seats a headless worker already holds in this room; those agents are skipped. */
  occupied_seats?: Partial<Record<LaunchAgent, SeatOccupant>>;
  /** Caller checks that count toward the plan's status, e.g. an unreadable worker roster. */
  preflight_checks?: LaunchCheck[];
  /** Skip opening a chat console (used by single-agent invite). */
  skip_chat?: boolean;
  /** Optional per-agent --model overrides for pane launches. */
  agent_models?: Partial<Record<LaunchAgent, string>>;
  /** Sessions to reopen instead of starting fresh: the pane resumes each exact id. */
  agent_resume?: Partial<Record<LaunchAgent, string>>;
  /** Optional extra environment variables passed to each agent's pane split. */
  agent_env?: Partial<Record<LaunchAgent, Record<string, string>>>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function parseLaunchAgents(value: string | undefined): LaunchAgent[] {
  if (!value) {
    throw new Error(`--agents is required, e.g. --agents claude,codex (supported: ${LAUNCH_AGENTS.join(", ")}).`);
  }
  const agents: LaunchAgent[] = [];
  for (const raw of value.split(",")) {
    const label = raw.trim();
    if (!label) continue;
    const name = label === "agy" ? "antigravity" : label;
    if (!(LAUNCH_AGENTS as string[]).includes(name)) {
      throw new Error(`Unsupported agent "${label}". Supported: ${LAUNCH_AGENTS.join(", ")}.`);
    }
    if (agents.includes(name as LaunchAgent)) {
      throw new Error(`Agent "${name}" is listed more than once.`);
    }
    agents.push(name as LaunchAgent);
  }
  if (agents.length === 0) throw new Error("--agents must name at least one agent.");
  return agents;
}

// An omitted --agents selects launchers that can run and read their installed
// Talking Stick skill on this machine. Explicit --agents keeps the usual
// preflight behavior so a missing pane-shell binary can still be diagnosed.
export function installedLaunchAgents(env: NodeJS.ProcessEnv = process.env, homeDir?: string, includeExperimental = false,
  platform: NodeJS.Platform = process.platform): LaunchAgent[] {
  return LAUNCH_AGENTS.filter((agent) => {
    if (!LAUNCH_ADAPTERS[agent].default_enabled && !includeExperimental) return false;
    return launchUnavailableReason(agent, env, homeDir, platform) === null;
  });
}

/** Why an omitted --agents could not start this launcher here, or null when it can. */
export function launchUnavailableReason(agent: LaunchAgent, env: NodeJS.ProcessEnv = process.env, homeDir?: string,
  platform: NodeJS.Platform = process.platform): string | null {
  const adapter = LAUNCH_ADAPTERS[agent];
  if (findOnPath(adapter.executable, env, platform) === null) return "not installed";
  const skillPath = resolvePrimarySkillTargetPath(adapter.harness as HarnessId, { homeDir });
  return fs.existsSync(path.join(skillPath, "SKILL.md")) ? null : `skill missing · tt install ${adapter.harness}`;
}

/** The first message of a conversation reopened in a pane: rejoin, then carry on. */
export function buildResumePrompt(skillPath: string, canonicalPath: string): string {
  return [
    "Your headless session was reopened in a terminal pane and its server worker has stopped.",
    `Use the rooms skill (${path.join(skillPath, "SKILL.md")}).`,
    `Rejoin the Talking Stick room for ${canonicalPath} with \`tt join --json\` and load \`tt instructions show --json\`.`,
    "Then carry on where you left off. If you had no task, follow the skill's taskless path."
  ].join(" ");
}

export function buildBootstrapPrompt(skillPath: string, canonicalPath: string): string {
  return [
    `Use the rooms skill (${path.join(skillPath, "SKILL.md")}).`,
    `Join the Talking Stick room for ${canonicalPath} with \`tt join --json\` and load \`tt instructions show --json\`.`,
    "You have no task yet: follow the skill's taskless path (`tt standby --json`, or one `tt wait --park --json` if it cannot self-wake).",
    "Do not claim the stick or start work; wait for instructions from the operator in tt chat or from this room's designated keeper."
  ].join(" ");
}

// Read-only: inspects Herdr layout, the filesystem, and room membership, then
// describes the side effects a launch would perform. Nothing is created here.
export function planWorkspaceLaunch(input: PlanWorkspaceLaunchInput): WorkspaceLaunchPlan {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const checks: LaunchCheck[] = [...(input.preflight_checks ?? [])];
  const resolved = resolveContextPath(input.context_path);
  const canonicalPath = resolved.canonical_context_path;

  const backend = input.herdr ? input.backend ?? "herdr" : null;
  const manager = backend ?? "herdr";
  if (!input.herdr) {
    checks.push({
      name: "herdr",
      status: "failed",
      detail: "Not running inside a Herdr or tmux pane (HERDR_ENV=1 and HERDR_PANE_ID, or TMUX and TMUX_PANE, are required).",
      remedy: "Run tt up from a shell pane inside Herdr or tmux."
    });
  }
  if (input.topology === "new-tab" && input.herdr && !input.herdr.workspace_id) {
    checks.push({ name: manager, status: "failed", detail: backend === "tmux"
      ? "The caller's tmux session is unknown, so a window cannot be created in it."
      : "HERDR_WORKSPACE_ID is missing, so a tab cannot be created in this workspace." });
  }

  let herdrAgents: HerdrAgent[] = [];
  if (input.herdr) {
    try {
      const layout = readPaneLayout(input.runner, input.herdr.pane_id);
      checks.push({ name: manager, status: "ok", detail: `Caller pane ${layout.pane_id} is ${layout.rect.width}x${layout.rect.height}.` });
      herdrAgents = listHerdrAgents(input.runner);
    } catch (error) {
      checks.push({ name: manager, status: "failed", detail: error instanceof Error ? error.message : String(error) });
    }
  }

  if (!isDirectory(canonicalPath)) {
    checks.push({ name: "path", status: "failed", detail: `${canonicalPath} is not a directory.` });
  } else {
    checks.push({ name: "path", status: "ok", detail: canonicalPath });
  }

  const ttCheck = executableCheck("tt", env, platform);
  if (ttCheck.status === "uncertain") {
    ttCheck.status = "failed";
    ttCheck.detail = "tt is missing from the launcher's PATH; bootstrap commands cannot rely on it.";
    ttCheck.remedy = "Install or link Talking Stick and run this command from a shell where tt is on PATH.";
  }
  checks.push(ttCheck);

  const agents = input.agents.map((agent): LaunchAgentPlan => {
    const adapter = LAUNCH_ADAPTERS[agent];
    const previous = input.record?.agents?.[agent];
    const live = input.recover_stale_launches
      ? input.room?.members.find(member => isLiveMember(member, agent) && member.process_liveness !== "gone")
      : undefined;
    if (input.recover_stale_launches && !live && previous?.pane_id && previous.state !== "failed" &&
        paneExists(input.runner, previous.pane_id) !== false) {
      checks.push({ name: "leftover pane", status: "uncertain",
        detail: `Earlier ${agent} pane ${previous.pane_id} has no live room member.` });
    }
    const seat = live ? undefined : input.occupied_seats?.[agent];
    const skillPath = resolvePrimarySkillTargetPath(adapter.harness as HarnessId, { homeDir: input.homeDir });
    const skillFile = path.join(skillPath, "SKILL.md");
    if (!live && !seat) {
      if (fs.existsSync(skillFile)) checks.push({ name: `${agent} skill`, status: "ok", detail: skillFile });
      else checks.push({ name: `${agent} skill`, status: "failed", detail: `${skillFile} is missing.`, remedy: `tt install ${adapter.harness}` });
    }
    // Herdr launches inside an interactive pane shell whose PATH may differ
    // from ours, so local absence is uncertainty and agent start decides.
    const executable = executableCheck(adapter.executable, env, platform);
    checks.push(executable);
    const v2Executable = agent === "opencode" && (platform === "darwin" || platform === "linux") &&
      executable.status === "ok" ? path.resolve(executable.detail) : null;
    const resume = input.agent_resume?.[agent];
    const opencodeV2 = v2Executable && usesOpencodeV2(v2Executable, env) ? {
      executable: v2Executable, session_id: resume ?? `ses_${randomUUID().replace(/-/g, "")}`
    } : null;
    if (resume && agent === "opencode" && !opencodeV2) {
      checks.push({ name: "opencode resume", status: "failed",
        detail: "Reopening an OpenCode conversation in a pane needs OpenCode 2.4 or newer on this PATH." });
    }
    const prompt = resume ? buildResumePrompt(skillPath, canonicalPath) : buildBootstrapPrompt(skillPath, canonicalPath);
    if (opencodeV2 && /[\r\n]/.test(opencodeV2.executable + prompt)) {
      checks.push({ name: "opencode launch mode", status: "failed",
        detail: "OpenCode V2 pane startup cannot use an executable, skill or checkout path containing a line break." });
    } else if (opencodeV2) {
      checks.push({ name: "opencode launch mode", status: "ok", detail: "OpenCode V2 uses a private server and verifies the exact pane session." });
    }

    const baseName = herdrAgentName(agent, canonicalPath);
    const clash = herdrAgents.find(candidate => candidate.name === baseName);
    const herdrName = input.recover_stale_launches && clash
      ? `${baseName.slice(0, -8)}${randomUUID().slice(0, 8)}`
      : baseName;
    let decision: Pick<LaunchAgentPlan, "action" | "reason">;
    if (live) decision = { action: "skip", reason: `${live.agent_id} is already live in this room.` };
    else if (seat) decision = { action: "skip", reason: seat.detail };
    else if (input.recover_stale_launches) decision = { action: "launch" };
    else decision = decideAgent(agent, adapter, herdrName, input, herdrAgents);
    const model = input.agent_models?.[agent];
    return {
      agent,
      ...decision,
      experimental: adapter.experimental,
      herdr_name: herdrName,
      skill_path: skillPath,
      prompt_delivery: adapter.initial_prompt ? "initial_argument" : "agent_prompt",
      prompt,
      ...(model ? { model } : {}),
      ...(resume ? { resume_session_id: resume } : {}),
      ...(opencodeV2 ? { opencode_v2: opencodeV2 } : {})
    };
  });

  if (backend === "herdr") {
    let integrationStatus = "";
    try {
      integrationStatus = input.runner(["integration", "status"]);
    } catch {
      // Older Herdr builds may not support this diagnostic.
    }
    for (const agent of input.agents) {
      const plan = agents.find(candidate => candidate.agent === agent);
      if (plan?.opencode_v2 || (input.recover_stale_launches || input.occupied_seats?.[agent]) && plan?.action === "skip") continue;
      const kind = agent === "antigravity" ? "antigravity-cli" : agent;
      const line = integrationStatus.split(/\r?\n/).find((value) => value.startsWith(`${kind}: `));
      const state = line?.slice(kind.length + 2) ?? "";
      const current = /^current\b/.test(state);
      const missing = /^not installed\b/.test(state);
      checks.push({ name: `${agent} herdr integration`,
        status: current ? "ok" : missing && platform === "win32" ? "failed" : "uncertain",
        detail: current ? line! : missing
          ? `Herdr's ${kind} integration is not installed; pane session identity cannot be confirmed.`
          : `Could not verify a current Herdr ${kind} integration${line ? `: ${state}` : "."}`,
        ...(!current ? { remedy: `herdr integration install ${kind}` } : {}) });
    }
  }

  const chatMembers = input.room?.members.filter((member) =>
    member.status === "active" && member.session_kind === "human_chat" && CHAT_MEMBER_PATTERN.test(member.agent_id)
  ) ?? [];
  // A console elsewhere in the room does not supply the requested layout.
  // The invoking pane is running `tt up`, so it cannot already host chat.
  const chatMember = input.topology === "here" ? undefined
    : input.record?.chat_pane_id ? chatMembers.find((member) => proveChatMemberInPane(member, input.record!.chat_pane_id!, input)) : undefined;
  let chat: WorkspaceLaunchPlan["chat"] = input.skip_chat
    ? { action: "skip", reason: "Single-agent invite does not open a new chat console." }
    : chatMember
    ? chatMember.process_liveness === "alive"
      ? { action: "skip", reason: `${chatMember.agent_id} is a live chat console in this room.` }
      : input.recover_stale_launches ? { action: "launch" }
      : { action: "inspect", reason: `${chatMember.agent_id} has unconfirmed console liveness.` }
    : { action: "launch" };
  const oldAgentOnlyAnchor = input.topology !== "here" && input.record?.anchor?.state === "created" &&
    !input.record.chat_state && !input.record.chat_pane_id &&
    Object.values(input.record.agents ?? {}).some((agent) => agent.pane_id === input.record!.anchor!.pane_id);
  if (!input.recover_stale_launches && !input.skip_chat && input.topology !== "here" && !chatMember && !oldAgentOnlyAnchor && input.record?.anchor && input.record.anchor.state !== "failed" &&
      (!input.record.anchor.pane_id || paneExists(input.runner, input.record.anchor.pane_id) !== false)) {
    chat = { action: "inspect", reason: `An earlier launch created or may have created an anchor${input.record.anchor.pane_id ? ` in pane ${input.record.anchor.pane_id}` : ""}; inspect it before opening another console. Use --forget only after checking the old panes.` };
  }
  if (!input.recover_stale_launches && !input.skip_chat && input.topology !== "here" && !chatMember && input.record?.chat_state && input.record.chat_state !== "failed" &&
      (!input.record.chat_pane_id || paneExists(input.runner, input.record.chat_pane_id) !== false)) {
    chat = { action: "inspect", reason: `An earlier chat submission (${input.record.chat_state}) is still unconfirmed${input.record.chat_pane_id ? ` in pane ${input.record.chat_pane_id}` : ""}. Inspect it; use --forget only after checking the old panes.` };
  }
  if (!input.skip_chat && input.topology !== "here" && chat.action === "launch" && !agents.some((agent) => agent.action === "launch")) {
    chat = input.recover_stale_launches ? { action: "skip", reason: "No agents need launching." }
      : { action: "inspect", reason: "No agents need launching, so a new layout would contain only a console. Run tt chat in the existing agents' tab, or close the old agents and use --forget for a fresh layout." };
  }
  const blocked = checks.some((check) => check.status === "failed");
  const agentsToLaunch = blocked ? [] : agents.filter((agent) => agent.action === "launch").map((agent) => agent.agent);
  const folderTrust = agentsToLaunch.length > 0
    ? previewFolderTrust(agentsToLaunch, canonicalPath, { env: input.env, homeDir: input.homeDir })
    : [];
  const steps = input.herdr && !blocked
    ? planSteps(input.topology, input.herdr, canonicalPath, chat.action === "launch", agents,
        input.pin_room_id ?? input.room?.room_id ?? "<room-id>", input.agent_env, paneStateEnv(env))
    : [];

  return {
    status: blocked ? "blocked"
      : chat.action === "inspect" || agents.some((agent) => agent.action === "inspect") ? "needs_confirmation" : "ready",
    canonical_path: canonicalPath,
    room_id: input.room?.room_id ?? null,
    topology: input.topology,
    herdr: input.herdr,
    backend,
    checks,
    chat,
    agents,
    ...(folderTrust.length > 0 ? { folder_trust: folderTrust } : {}),
    steps
  };
}

// Launch only when nothing live could already be this agent. Anything that
// might be ours but cannot be proven is surfaced, never relaunched over.
function decideAgent(
  agent: LaunchAgent,
  adapter: LaunchAdapter,
  herdrName: string,
  input: PlanWorkspaceLaunchInput,
  herdrAgents: HerdrAgent[]
): { action: LaunchAgentPlan["action"]; reason?: string } {
  const deps = { runner: input.runner, readStartTime: input.readStartTime, inspector: input.inspector, hostId: input.hostId };
  const previous = input.record?.agents[agent];
  const candidates = (input.room?.members ?? []).filter((member) => isLiveMember(member, agent));
  let unproven: string | null = null;
  for (const member of candidates) {
    if (agent === "opencode" && previous?.opencode_session_id && previous.pane_id) {
      const proof = proveOpencodeV2MemberInPane(member, previous.pane_id, previous.opencode_session_id, deps);
      if (proof.confirmed) return { action: "skip", reason: proof.reason };
      unproven ??= proof.reason;
      continue;
    }
    const herdrAgent = findHerdrAgentForMember(member, herdrAgents);
    if (!herdrAgent) {
      unproven ??= `${member.agent_id} is active in this room but no Herdr pane reports its session.`;
      continue;
    }
    const proof = proveMemberInPane(member, herdrAgent, adapter.executable, deps);
    if (proof.confirmed) return { action: "skip", reason: proof.reason };
    // The launch recorded this exact member joining this pane unverified; it
    // is still there, so it is ours and not a leftover to inspect.
    if (proof.unrecordedStart && previous?.state === "joined_unverified" &&
        previous.member_id === member.agent_id && previous.pane_id === herdrAgent.pane_id) {
      return { action: "skip", reason: proof.reason };
    }
    unproven ??= proof.reason;
  }
  if (unproven) return { action: "inspect", reason: unproven };

  if (previous && previous.state !== "failed" && !previous.pane_id) {
    return { action: "inspect", reason: `An earlier ${agent} launch (${previous.state}) may have created a pane whose ID was not recorded; inspect it before relaunching. Use --forget only after checking the old panes.` };
  }
  if (previous?.pane_id && previous.state !== "failed" && paneExists(input.runner, previous.pane_id) !== false) {
    return { action: "inspect", reason: `An earlier launch left ${agent} in pane ${previous.pane_id} (${previous.state}) without a confirmed join. Inspect it; use --forget after confirming the old agent has exited.` };
  }
  const clash = herdrAgents.find((candidate) => candidate.name === herdrName);
  if (clash) {
    return { action: "inspect", reason: `Herdr name ${herdrName} is already used by pane ${clash.pane_id}.` };
  }
  return { action: "launch" };
}

/** Where tt keeps its rooms and finds its server. A pane must agree with the command that opened it. */
const PANE_STATE_ENV = ["TALKING_STICK_DATA_DIR", "TT_SERVER_STATE_DIR", "TT_SERVER_SOCKET_DIR"] as const;

/**
 * A pane takes its environment from the tmux or Herdr session, not from the
 * shell that ran the launch. So a launcher pointed at its own data directory or
 * server passes that on; without it the pane's agent and its hooks would use
 * the defaults and join a different room database.
 */
export function paneStateEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const name of PANE_STATE_ENV) {
    const value = env[name]?.trim();
    if (!value) continue;
    // tt resolves a relative data directory against the launcher's folder; the pane
    // starts in the room's folder, so it gets the resolved path. The server
    // locations are only valid when absolute and pass through as they are.
    forwarded[name] = name === "TALKING_STICK_DATA_DIR" ? path.resolve(value) : value;
  }
  return forwarded;
}

function planSteps(
  topology: LaunchTopology,
  herdr: HerdrContext,
  canonicalPath: string,
  openChat: boolean,
  agents: LaunchAgentPlan[],
  pinRoomId: string,
  agentEnv?: Partial<Record<LaunchAgent, Record<string, string>>>,
  stateEnv: Record<string, string> = {}
): LaunchStep[] {
  const steps: LaunchStep[] = [];
  // Every tt command in a launched pane inherits the pinned room, and the
  // launcher's own data and server locations when it was pointed at them.
  const pin = ["--env", `TT_ROOM=${pinRoomId}`,
    ...Object.entries(stateEnv).flatMap(([key, value]) => ["--env", `${key}=${value}`])];
  const launching = agents.filter((agent) => agent.action === "launch");
  if (!openChat && launching.length === 0) return steps;
  // New tabs/workspaces get a fresh anchor. In the current tab, the caller
  // remains chat and every agent gets a pane beside it.
  const anchorPane = openChat ? "<chat-pane>" : "<anchor-pane>";
  if (topology === "new-workspace") {
    steps.push({
      kind: "anchor",
      produces: anchorPane,
      description: `Create a workspace; its root pane (${anchorPane}) anchors the layout.`,
      argv: ["herdr", "workspace", "create", "--cwd", canonicalPath, "--label", path.basename(canonicalPath), ...pin, "--no-focus"]
    });
  } else if (topology === "new-tab") {
    steps.push({
      kind: "anchor",
      produces: anchorPane,
      description: `Create a tab in the caller's workspace; its root pane (${anchorPane}) anchors the layout.`,
      argv: ["herdr", "tab", "create", "--workspace", herdr.workspace_id ?? "<workspace>", "--cwd", canonicalPath, "--label", "talking-stick", ...pin, "--no-focus"]
    });
  }
  if (openChat && topology !== "here") {
    steps.push({ kind: "chat", description: "Open the operator chat console.", argv: ["herdr", "pane", "run", anchorPane, `tt chat --in ${pinRoomId}`] });
  }

  let previous = topology === "here" ? herdr.pane_id : anchorPane;
  let first = true;
  for (const [index, agent] of launching.entries()) {
    // Only a fresh tab/workspace anchor can host an agent directly.
    const reuseAnchor = topology !== "here" && first && !openChat;
    const pane = reuseAnchor ? anchorPane : `<${agent.agent}-pane>`;
    // The first agent sits to the right of chat; the rest stack below it.
    const direction = first ? "right" : "down";
    // Splitting the bottom pane at 50% each time makes later agents tiny.
    // The old pane takes one equal share of the remaining column instead.
    const ratio = first ? [] : ["--ratio", String(1 / (launching.length - index + 1))];
    const extraEnv = Object.entries(agentEnv?.[agent.agent] ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    if (!reuseAnchor) {
      steps.push({
        kind: "split",
        agent: agent.agent,
        produces: pane,
        description: `Create a fresh shell pane for ${agent.agent}.`,
        argv: ["herdr", "pane", "split", "--pane", previous, "--direction", direction, ...ratio, "--cwd", canonicalPath, ...pin, ...extraEnv, "--no-focus"]
      });
    }
    const start = [
      "herdr", "agent", "start", agent.herdr_name, "--kind", LAUNCH_ADAPTERS[agent.agent].herdr_kind,
      "--pane", pane, "--timeout", String(AGENT_START_TIMEOUT_MS)
    ];
    const modelArgs = agent.model ? ["--model", agent.model] : [];
    const cliArgs = paneStartArgs(agent.agent, { model: agent.model, resumeSessionId: agent.resume_session_id });
    if (agent.opencode_v2) {
      const v2 = agent.opencode_v2;
      const command = [v2.executable, "--standalone", "--session", v2.session_id, ...modelArgs, "--prompt", agent.prompt]
        .map(quotePosixArgument).join(" ");
      // Herdr agent start uses a canonical executable from the pane's PATH.
      // Submit the exact binary that passed preflight instead.
      steps.push({ kind: "start", agent: agent.agent, description: agent.resume_session_id
        ? `Reopen OpenCode session ${v2.session_id} with a private server.` : "Start OpenCode V2 with a private server.",
        argv: ["herdr", "pane", "run", pane, command] });
    } else if (agent.prompt_delivery === "initial_argument") {
      steps.push({ kind: "start", agent: agent.agent, description: agent.resume_session_id
        ? `Reopen ${agent.agent} session ${agent.resume_session_id} with the rejoin prompt.`
        : `Start ${agent.agent} with the bootstrap prompt.`, argv: [...start, "--", ...cliArgs, agent.prompt] });
    } else {
      steps.push({ kind: "start", agent: agent.agent, description: `Start ${agent.agent}.`, argv: cliArgs.length ? [...start, "--", ...cliArgs] : start });
      steps.push({
        kind: "prompt",
        agent: agent.agent,
        description: `Submit the bootstrap prompt to ${agent.agent} once ready.`,
        argv: ["herdr", "agent", "prompt", agent.herdr_name, agent.prompt, "--wait", "--timeout", String(AGENT_PROMPT_TIMEOUT_MS)]
      });
    }
    previous = pane;
    first = false;
  }
  if (topology !== "here") {
    const group = topology === "new-tab" ? "tab" : "workspace";
    steps.push({ kind: "focus", description: `Show the new ${group} after startup calls.`,
      argv: ["herdr", group, "focus", `<launch-${group}>`] });
  }
  return steps;
}

function herdrAgentName(agent: LaunchAgent, canonicalPath: string): string {
  const base = path.basename(canonicalPath).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "");
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 8);
  return `${agent}-${base || "room"}`.slice(0, 23).replace(/-+$/, "") + `-${hash}`;
}

function executableCheck(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): LaunchCheck {
  const found = findOnPath(name, env, platform);
  return found
    ? { name: `${name} executable`, status: "ok", detail: found }
    : { name: `${name} executable`, status: "uncertain", detail: `${name} is not on this process's PATH; the pane shell may still resolve it.` };
}

function usesOpencodeV2(executable: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const version = execFileSync(executable, ["--version"], {
      env, encoding: "utf8", timeout: 1_500, maxBuffer: 4_096, stdio: ["ignore", "pipe", "ignore"]
    });
    const match = /^(?:opencode\s+)?v?2\.(\d+)\.\d+(?:[-+][\w.-]+)?$/i.exec(version.trim());
    return match !== null && Number(match[1]) >= 4;
  } catch {
    // Retain the existing path for old wrappers without a usable version command.
    return false;
  }
}

function quotePosixArgument(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Windows resolves a bare command through PATHEXT (tt.exe, codex.cmd), and a
// copied environment keeps its original "Path" spelling.
export function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === "win32";
  const searchPath = env.PATH ?? (windows ? env.Path : undefined) ?? "";
  const extensions = windows ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of searchPath.split(windows ? ";" : ":")) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, name + extension);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here; keep searching.
      }
    }
  }
  return null;
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
