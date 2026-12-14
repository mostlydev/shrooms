import { displayText } from "../server/approval-detail.js";
import { ProtocolError } from "../errors.js";
import type { Harness } from "../server/adapter.js";
import { applyModels, modelResults, previewModels, type ModelEdit, type ModelEnvironment,
  type ModelPlan, type ModelScope } from "../server/model-plan.js";
import type { ServerStore } from "../server/state.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";

function invalid(message: string): never { throw new ProtocolError("invalid_input", message); }

export function modelsCommand(parsed: ParsedCommand, store: ServerStore, environment: () => ModelEnvironment,
  actor: string, operator: boolean) {
  for (const [key, value] of parsed.options) {
    if (!["text", "json", "reset-model", "reset-effort"].includes(key) && (value === true || !value.trim())) {
      invalid("Missing value for --" + key);
    }
  }
  const opt = (key: string) => getStringOption(parsed, key);
  const result = opt("result");
  if (result) {
    if (parsed.positionals.length !== 1 || [...parsed.options.keys()].some(k => !["result", "text", "json"].includes(k))) {
      invalid("--result takes only a confirmation ID.");
    }
    return modelResults(store, result);
  }
  const worker = parsed.positionals[1];
  const harness = opt("harness") === "agy" ? "antigravity" : opt("harness");
  if (parsed.positionals.length > 2 || !!worker === !!harness ||
      (harness && !["codex", "claude", "grok", "opencode", "antigravity"].includes(harness))) {
    invalid("Choose one worker ID or --harness claude|codex|grok|agy|opencode.");
  }
  const scope: ModelScope = worker ? { worker } : { harness: harness as Harness };
  const edit: ModelEdit = {};
  for (const key of ["model", "effort"] as const) {
    if (hasOption(parsed, "reset-" + key)) {
      if (opt(key)) invalid("Choose a value or reset for " + key + ".");
      edit[key] = null;
    } else if (opt(key)) edit[key] = opt(key);
  }
  if (opt("except")) edit.except = opt("except")!.split(",");
  if (opt("retry")) edit.retry = opt("retry");
  const id = opt("confirm");
  if ((id || edit.retry) && edit.model === undefined && edit.effort === undefined) invalid("Specify the requested settings.");
  if (!id) return previewModels(store, environment(), scope, edit);
  if (!operator) invalid("Confirm model plans from an operator shell.");
  return applyModels(store, environment, scope, edit, id, actor, new Date().toISOString());
}

export function formatModels(report: ModelPlan | ReturnType<typeof modelResults>): string {
  const render = (rows: string[]) => rows.map(line => displayText(line, Number.MAX_SAFE_INTEGER)).join("\n");
  if ("results" in report) return render([report.id, ...report.results.map(r =>
    r.worker + " · " + r.status + (r.error ? " · " + r.error : ""))]);
  const lines = report.targets.flatMap(t => {
    const s = t.snapshot;
    const observed = s?.thread_source === "observed" ? s.thread : null;
    const change = s?.change;
    const choices = s?.choices.map(c => c.id + (c.efforts?.length ? " [" + c.efforts.join(", ") + "]" : "")).join(", ");
    return [
      [t.worker, t.keeper ? "keeper" : t.harness, t.session ?? "no session", t.rooms.join(", "), t.state].join(" · "),
      "  observed " + (observed ?? "unknown") + " · " + (s?.thread_effort ?? "unknown") +
        " · pins " + (s?.configured ?? "none") + " / " + (s?.configured_effort ?? "none"),
      ...(change ? ["  " + change.status + " " + (change.target_model ?? "default") + " / " +
        (change.target_effort ?? "unchanged") + (change.error ? " · " + change.error : "")] : []),
      ...(t.reason ? ["  skip · " + t.reason] : t.timing ? ["  → " + (t.target_model ?? "default") +
        " / " + (t.target_effort ?? "unchanged") + " · " + t.timing + " · no restart" +
        (t.overrides?.length ? " · replaces " + t.overrides.join(", ") : "")] : []),
      ...(choices ? ["  " + s?.catalog_fetched_at + " · " + choices + (s?.default_model ? " · default " + s.default_model : "")] : [])
    ];
  });
  if (report.confirmation) lines.push("Repeat with --confirm " + report.confirmation);
  return render(lines) || "No matching sessions.";
}
