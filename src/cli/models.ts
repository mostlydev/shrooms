import { requestCatalogRefresh } from "../server/worker-model.js";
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
    if (!["refresh-catalog", "text", "json", "model", "effort", "reset-model", "reset-effort", "harness", "confirm", "result", "except", "retry"].includes(key)) invalid("Unknown model option.");
    if (!["refresh-catalog", "text", "json", "reset-model", "reset-effort"].includes(key) && (value === true || !value.trim())) {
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
  if (hasOption(parsed, "refresh-catalog")) {
    if (!operator || !worker || [...parsed.options.keys()].some(k => !["json", "text", "refresh-catalog"].includes(k))) {
      invalid("Use --refresh-catalog alone with one worker from an operator shell.");
    }
    const env = environment();
    if (!env.available) invalid("Start or upgrade the Shrooms worker server for catalog refresh.");
    const target = previewModels(store, env, scope).targets[0];
    if (!target?.snapshot?.fence) invalid("Worker unavailable.");
    return requestCatalogRefresh(store, worker, target.snapshot.fence);
  }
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

export function formatModels(report: ModelPlan | ReturnType<typeof modelResults> | ReturnType<typeof requestCatalogRefresh>): string {
  const render = (rows: string[]) => rows.map(line => displayText(line, Number.MAX_SAFE_INTEGER)).join("\n");
  if ("worker_id" in report) return render([report.worker_id + " · catalog reload pending (same session)"]);
  if ("results" in report) return render([report.id, ...report.results.map(r =>
    r.worker + " · " + r.status + (r.error ? " · " + r.error : ""))]);
  const lines = report.targets.flatMap(t => {
    const s = t.snapshot;
    const observed = s?.thread_source === "observed" ? s.thread : null;
    const change = s?.change;
    const choices = s?.choices.map(c => {
      const effort = c.settings?.find(setting => setting.id === "effort");
      const values = effort?.values.map(v => v.id + (v.label !== v.id ? " (" + v.label + ")" : "") +
        (v.id === effort.default_id ? " default" : "")).join(", ");
      return c.id + (c.label !== c.id ? " (" + c.label + ")" : "") + (values ? " [" + values + "]" : "");
    }).join(", ");
    const pin = s?.choices.find(c => c.id === s.configured || (s.configured && c.resolved_model === s.configured));
    const selected = pin ?? s?.choices.find(c => c.id === observed);
    const catalog = s?.catalog;
    return [
      [t.worker, t.keeper ? "keeper" : t.harness, t.session ?? "no session", t.rooms.join(", "), t.state].join(" · "),
      "  observed " + (observed ?? "unknown") + " · " + (s?.thread_effort ?? "unknown") +
        " · pins " + (s?.configured ?? "none") + " / " + (s?.configured_effort ?? "none"),
      ...(s?.configured && !pin ? ["  missing model pin · " + s.configured] : []),
      ...(s?.configured_effort && !selected?.efforts?.includes(s.configured_effort)
        ? ["  missing effort pin · " + s.configured_effort] : []),
      ...(catalog ? ["  catalog " + catalog.refresh_status + " · " + catalog.refresh_mode +
        (catalog.refresh_error ? " · " + catalog.refresh_error : ""),
        ...catalog.settings.map(setting => "  " + setting.label + " · read-only · " + (setting.current_id ?? "unknown") +
          " [" + setting.values.map(v => v.label).join(", ") + "]")] : []),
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

/** Completions stage an ID only. A subsequent preview binds the live catalog and membership. */
export function modelCompletions(draft: { line: string; cursor: number },
  workers: readonly Pick<import("./chat-server.js").HeadlessWorker, "worker_id" | "harness" | "model">[]) {
  const before = draft.line.slice(0, draft.cursor);
  if (!before.startsWith("/model ")) return undefined;
  const words = before.split(/\s+/).slice(1);
  const prefix = words.pop()!;
  const options = new Map<string, string>();
  const last = words.at(-1);
  if (!words.length) {
    for (const w of workers) options.set(w.worker_id, w.harness);
    options.set("--harness", "All sessions of a harness");
    options.set("--result", "Check confirmation");
  } else if (last === "--harness") {
    for (const w of workers) options.set(w.harness, "Fleet preview");
  } else if (last === "--model" || last === "--effort") {
    const modelIndex = words.indexOf("--model");
    for (const worker of workers) {
      if (words[0] === "--harness" ? worker.harness !== words[1] : worker.worker_id !== words[0]) continue;
      const snapshot = worker.model;
      if (!snapshot || snapshot.catalog?.refresh_status !== "fresh") continue;
      for (const choice of snapshot.choices) {
        if (choice.applies_live === false) continue;
        if (last === "--model") options.set(choice.id, choice.label);
        else if (choice.id === (modelIndex < 0 ? snapshot.thread : words[modelIndex + 1])) {
          const effort = choice.settings?.find(s => s.id === "effort" && s.writable);
          for (const value of effort?.values ?? []) options.set(value.id, value.label);
        }
      }
    }
  } else if (words.length === (words[0] === "--harness" ? 2 : 1)) {
    for (const key of ["--model", "--effort", "--reset-model", "--reset-effort"]) options.set(key, "Preview change");
    if (words[0] !== "--harness") options.set("--refresh-catalog", "Reload from harness");
  } else return undefined;
  return [...options].flatMap(([id, label]) => {
    if (!id.startsWith(prefix) || /\s/.test(id)) return [];
    const text = before.slice(0, before.length - prefix.length) + id + " ";
    return [{ label: displayText(id, 256), description: displayText(label, 160),
      draft: { line: text + draft.line.slice(draft.cursor).replace(/^\S*/, ""), cursor: text.length } }];
  });
}

/** A cursor index in a displayed picker must never silently switch to another ID. */
export function createModelPicker() {
  let displayed: { key: string; options: string } | undefined;
  return (...args: Parameters<typeof modelCompletions>) => {
    const choices = modelCompletions(...args);
    if (!choices) { displayed = undefined; return undefined; }
    const [draft] = args;
    const key = JSON.stringify([draft.line, draft.cursor]);
    const options = JSON.stringify(choices);
    if (!choices.length && !displayed) return choices;
    if (displayed?.key === key && displayed.options !== options) return [];
    displayed = { key, options };
    return choices;
  };
}
