import type { CatalogCapabilities, Harness, ModelSetting, WorkerModelCatalog, WorkerModelOption } from "../adapter.js";

// Legacy snapshots and adapters that only advertise models retain their native semantics.
const native: Record<Harness, CatalogCapabilities> = {
  codex: { allow_fresh_clear: true, timing: "next_turn", refresh_mode: "live", effort: "turn", reset: "concrete" },
  claude: { timing: "when_idle", refresh_mode: "restart_same_session", effort: "unsupported", reset: "native" },
  opencode: { timing: "when_idle", refresh_mode: "restart_same_session", effort: "unsupported", reset: "concrete" },
  grok: { timing: "when_idle", refresh_mode: "restart_same_session", effort: "unsupported", reset: "pinned" },
  antigravity: { timing: "when_idle", refresh_mode: "restart_same_session", effort: "compound", reset: "pinned" }
};

export function capabilitiesFor(harness: Harness, catalog?: WorkerModelCatalog | null): CatalogCapabilities {
  return catalog?.capabilities ?? native[harness];
}

export function catalogId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function catalogLabel(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim()
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().slice(0, 160) || fallback
    : fallback;
}

export function describeModel(model: WorkerModelOption, capabilities: CatalogCapabilities): WorkerModelOption {
  const supplied = model.settings?.find(s => s.id === "effort");
  const ids = model.efforts ?? [];
  const supported = capabilities.effort === "turn" || capabilities.effort === "compound";
  const settings: ModelSetting[] = (model.settings ?? []).filter(s => s.id !== "effort").map(s => ({ ...s, writable: false }));
  if (supplied || ids.length) {
    const values = supplied?.values.filter(v => ids.includes(v.id)) ?? ids.map(id => ({ id, label: id }));
    settings.push({
      id: "effort", label: supplied?.label ?? "Effort", kind: supplied?.kind ?? "ordered",
      writable: supported && values.length > 0 && (!supplied || (supplied.writable && ["ordered", "choice"].includes(supplied.kind))),
      default_id: model.default_effort ?? null, values
    });
  }
  return { ...model, label: catalogLabel(model.label, model.id), ...(settings.length ? { settings } : {}) };
}

/** ACP model IDs are opaque. Match only a unique advertised tuple to an existing wire ID. */
export function matchAcpModel(id: string, bases: Set<string>, efforts: Set<string>) {
  const matches: { baseModel: string; thoughtLevel: string | null }[] = [];
  if (bases.has(id)) matches.push({ baseModel: id, thoughtLevel: null });
  for (const baseModel of bases) {
    if (!id.startsWith(baseModel + "-")) continue;
    const thoughtLevel = id.slice(baseModel.length + 1);
    if (efforts.has(thoughtLevel)) matches.push({ baseModel, thoughtLevel });
  }
  return matches.length === 1 ? matches[0]! : null;
}

export function acpModels(models: WorkerModelOption[], settings: Map<string, ModelSetting>): WorkerModelOption[] {
  const base = settings.get("model");
  const thought = settings.get("thought_level");
  const bases = new Set(base?.kind === "choice" ? base.values.map(v => v.id) : []);
  const efforts = new Set(thought?.kind === "choice" ? thought.values.map(v => v.id) : []);
  const pairs = models.map(m => matchAcpModel(m.id, bases, efforts));
  return models.map((model, index) => {
    const pair = pairs[index];
    if (!pair) return { ...model, applies_live: false };
    if (!pair.thoughtLevel || !thought) return model;
    const values = thought.values.filter(v => pairs.some(other =>
      other?.baseModel === pair.baseModel && other.thoughtLevel === v.id));
    return { ...model, base_model: pair.baseModel, effort: pair.thoughtLevel, efforts: values.map(v => v.id),
      settings: [{ id: "effort", label: thought.label, kind: "ordered", writable: true, values, default_id: null }] };
  });
}
