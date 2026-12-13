import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PORTAL_API } from "../portal-model.js";
import { isStandalone, standaloneRoot } from "../standalone-mode.js";

export const PORTAL_DATA_SECTIONS = [
  "needs",
  "rooms",
  "keepers",
  "sets",
  "shared_goals",
  "workers",
  "messages",
  "keeper_messages",
  "folders",
  "traffic",
  "world"
] as const;

export type PortalDataSection = (typeof PORTAL_DATA_SECTIONS)[number];

/** Traffic projects room identities, keeper identities, and room message excerpts, so all four sections are required. */
export function hasPortalTrafficAccess(allowedData: ReadonlySet<PortalDataSection>): boolean {
  return (
    allowedData.has("traffic") &&
    allowedData.has("rooms") &&
    allowedData.has("keepers") &&
    allowedData.has("messages")
  );
}

/** World geometry projects room and keeper positions, so all three sections are required. */
export function hasPortalWorldAccess(allowedData: ReadonlySet<PortalDataSection>): boolean {
  return (
    allowedData.has("world") &&
    allowedData.has("rooms") &&
    allowedData.has("keepers")
  );
}

const DATA_SECTION_SET = new Set<string>(PORTAL_DATA_SECTIONS);
const THEME_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const ALLOWED_THEME_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff"
};

export interface PortalThemeManifest {
  name: string;
  title: string;
  api: typeof PORTAL_API;
  entry: string;
  uses: {
    data: PortalDataSection[];
    actions: string[];
  };
  optional: {
    data: PortalDataSection[];
    actions: string[];
  };
}

export interface LoadedPortalTheme {
  manifest: PortalThemeManifest;
  rootDir: string;
  realRootDir: string;
  entryRelativePath: string;
  allowedData: ReadonlySet<PortalDataSection>;
}

export type ThemeAssetResolution =
  | { ok: true; filePath: string; contentType: string }
  | { ok: false; status: 400 | 403 | 404; message: string };

export function resolvePackageRoot(moduleUrl = import.meta.url): string {
  if (isStandalone()) return standaloneRoot();
  // src/portal/theme.ts or dist/portal/theme.js -> two levels up is repo root.
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..", "..");
}

export function resolveBuiltinThemesDir(moduleUrl = import.meta.url): string {
  return path.join(resolvePackageRoot(moduleUrl), "themes");
}

function assertDataSections(raw: unknown, label: string, themeLabel: string): PortalDataSection[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Theme ${themeLabel} manifest has an invalid ${label} list.`);
  }
  const unique: PortalDataSection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !DATA_SECTION_SET.has(item)) {
      throw new Error(`Theme ${themeLabel} asks for unknown data section ${JSON.stringify(item)}.`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item as PortalDataSection);
    }
  }
  return unique;
}

function assertActionNames(raw: unknown, label: string, themeLabel: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`Theme ${themeLabel} manifest has an invalid ${label} list.`);
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(item)) {
      throw new Error(`Theme ${themeLabel} declares invalid action name ${JSON.stringify(item)}.`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique;
}

function validateRelativeSegments(relPath: string): string[] | null {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return null;
  const trimmed = relPath.replace(/^\/+/, "");
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) {
      return null;
    }
  }
  return segments;
}

function isInsideRealRoot(realRootDir: string, candidatePath: string): boolean {
  const prefix = realRootDir.endsWith(path.sep) ? realRootDir : `${realRootDir}${path.sep}`;
  return candidatePath.startsWith(prefix);
}

export function loadPortalTheme(themeDir: string): LoadedPortalTheme {
  const resolvedRoot = path.resolve(themeDir);
  let realRootDir: string;
  try {
    realRootDir = fs.realpathSync(resolvedRoot);
  } catch {
    throw new Error(`Theme folder does not exist: ${themeDir}`);
  }
  if (!fs.statSync(realRootDir).isDirectory()) {
    throw new Error(`Theme path is not a folder: ${themeDir}`);
  }

  const manifestPath = path.join(realRootDir, "theme.json");
  let manifestStat: fs.Stats;
  try {
    manifestStat = fs.lstatSync(manifestPath);
  } catch {
    throw new Error(`Theme folder is missing theme.json: ${themeDir}`);
  }
  const realManifestPath = fs.realpathSync(manifestPath);
  if (manifestStat.isSymbolicLink() && !isInsideRealRoot(realRootDir, realManifestPath)) {
    throw new Error(`Theme manifest escapes the theme folder: ${themeDir}`);
  }
  if (!fs.statSync(realManifestPath).isFile()) {
    throw new Error(`Theme manifest is not a regular file: ${themeDir}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(realManifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Could not read theme.json in ${themeDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Theme manifest in ${themeDir} must be a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.name !== "string" || !THEME_NAME_PATTERN.test(obj.name)) {
    throw new Error(`Theme manifest in ${themeDir} must have a lowercase name (letters, digits, hyphens).`);
  }
  const themeLabel = `"${obj.name}"`;

  if (typeof obj.title !== "string" || obj.title.trim().length === 0) {
    throw new Error(`Theme ${themeLabel} manifest must have a non-empty title.`);
  }

  if (typeof obj.api !== "number" || !Number.isInteger(obj.api) || obj.api < 1) {
    throw new Error(`Theme ${themeLabel} manifest must declare a positive integer api version.`);
  }
  if (obj.api !== PORTAL_API) {
    throw new Error(`Theme ${themeLabel} requires portal API v${obj.api}, but this build serves v${PORTAL_API}.`);
  }

  const entryRaw = obj.entry === undefined ? "index.html" : obj.entry;
  if (typeof entryRaw !== "string") {
    throw new Error(`Theme ${themeLabel} manifest must declare a string entry path.`);
  }
  const entrySegments = validateRelativeSegments(entryRaw);
  if (!entrySegments) {
    throw new Error(`Theme ${themeLabel} entry path must stay inside the theme folder.`);
  }
  const entryRelativePath = entrySegments.join("/");
  if (path.extname(entryRelativePath).toLowerCase() !== ".html") {
    throw new Error(`Theme ${themeLabel} entry file must be an .html file.`);
  }

  const usesRaw = obj.uses;
  if (!usesRaw || typeof usesRaw !== "object" || Array.isArray(usesRaw)) {
    throw new Error(`Theme ${themeLabel} manifest must declare a uses object.`);
  }
  const usesObj = usesRaw as Record<string, unknown>;
  const usesData = assertDataSections(usesObj.data, "uses.data", themeLabel);
  const usesActions = assertActionNames(usesObj.actions, "uses.actions", themeLabel);

  let optionalData: PortalDataSection[] = [];
  let optionalActions: string[] = [];
  if (obj.optional !== undefined) {
    if (!obj.optional || typeof obj.optional !== "object" || Array.isArray(obj.optional)) {
      throw new Error(`Theme ${themeLabel} manifest has an invalid optional section.`);
    }
    const optionalObj = obj.optional as Record<string, unknown>;
    if (optionalObj.data !== undefined) {
      optionalData = assertDataSections(optionalObj.data, "optional.data", themeLabel);
    }
    optionalActions = assertActionNames(optionalObj.actions, "optional.actions", themeLabel);
  }

  const allowedData = new Set<PortalDataSection>([...usesData, ...optionalData]);

  const theme: LoadedPortalTheme = {
    manifest: {
      name: obj.name,
      title: obj.title.trim(),
      api: PORTAL_API,
      entry: entryRelativePath,
      uses: { data: usesData, actions: usesActions },
      optional: { data: optionalData, actions: optionalActions }
    },
    rootDir: resolvedRoot,
    realRootDir,
    entryRelativePath,
    allowedData
  };

  const entryCheck = resolveThemeAsset(theme, `/${entryRelativePath}`);
  if (!entryCheck.ok) {
    throw new Error(`Theme ${themeLabel} entry file "${entryRelativePath}" is not a readable file inside the theme folder.`);
  }

  return theme;
}

export function resolveThemeAsset(theme: LoadedPortalTheme, rawPathname: string): ThemeAssetResolution {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, status: 400, message: "Malformed path." };
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { ok: false, status: 403, message: "Forbidden path." };
  }

  const normalizedPath = decoded === "/" || decoded === "" ? `/${theme.entryRelativePath}` : decoded;
  const segments = validateRelativeSegments(normalizedPath);
  if (!segments) {
    return { ok: false, status: 403, message: "Path must stay inside the theme folder." };
  }

  const relPath = segments.join("/");
  if (relPath === "theme.json") {
    return { ok: false, status: 403, message: "Theme manifest is not served as an asset." };
  }

  const ext = path.extname(relPath).toLowerCase();
  const contentType = ALLOWED_THEME_MIME_TYPES[ext];
  if (!contentType) {
    return { ok: false, status: 403, message: "Disallowed asset type." };
  }

  const candidate = path.resolve(theme.realRootDir, ...segments);
  if (!isInsideRealRoot(theme.realRootDir, candidate)) {
    return { ok: false, status: 403, message: "Path escapes the theme folder." };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, status: 404, message: "Asset not found." };
    }
    return { ok: false, status: 403, message: "Asset cannot be read." };
  }

  let realFile: string;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    // Dangling symlink (possibly pointing outside the theme folder).
    return { ok: false, status: lstat.isSymbolicLink() ? 403 : 404, message: "Asset cannot be resolved." };
  }

  if (!isInsideRealRoot(theme.realRootDir, realFile)) {
    return { ok: false, status: 403, message: "Symlink escapes the theme folder." };
  }

  try {
    if (!fs.statSync(realFile).isFile()) {
      return { ok: false, status: 403, message: "Path is not a regular file." };
    }
  } catch {
    return { ok: false, status: 404, message: "Asset not found." };
  }

  return { ok: true, filePath: realFile, contentType };
}

export function discoverBuiltinThemes(themesRoot = resolveBuiltinThemesDir()): LoadedPortalTheme[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(themesRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const themes: LoadedPortalTheme[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const candidateDir = path.join(themesRoot, entry.name);
    if (!fs.existsSync(path.join(candidateDir, "theme.json"))) continue;
    themes.push(loadPortalTheme(candidateDir));
  }
  return themes.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

export function resolveBuiltinThemeByName(name: string, themesRoot = resolveBuiltinThemesDir()): LoadedPortalTheme {
  if (!THEME_NAME_PATTERN.test(name)) {
    throw new Error(`Unknown built-in theme "${name}". Built-in theme names use lowercase letters, digits and hyphens only.`);
  }
  const themeDir = path.join(themesRoot, name);
  if (!fs.existsSync(themeDir)) {
    const available = discoverBuiltinThemes(themesRoot).map(theme => theme.manifest.name);
    const suffix = available.length > 0 ? ` Available themes: ${available.join(", ")}.` : "";
    throw new Error(`Unknown built-in theme "${name}".${suffix}`);
  }
  return loadPortalTheme(themeDir);
}

// Lens stays available by explicit name, not as a switcher option.
export const SWITCHABLE_BUILTIN_THEME_NAMES = ["orrery"] as const;

export function discoverSwitchableBuiltinThemes(themesRoot = resolveBuiltinThemesDir()): LoadedPortalTheme[] {
  const byName = new Map(discoverBuiltinThemes(themesRoot).map(theme => [theme.manifest.name, theme]));
  return SWITCHABLE_BUILTIN_THEME_NAMES
    .map(name => byName.get(name))
    .filter((theme): theme is LoadedPortalTheme => theme !== undefined);
}

export function formatThemeSummary(theme: LoadedPortalTheme, switchable: readonly string[] = []): string {
  const { manifest } = theme;
  const lines = [
    `Theme: ${manifest.name} (${manifest.title})`,
    `API: v${manifest.api}`,
    `Entry: ${manifest.entry}`,
    `Data: ${manifest.uses.data.length > 0 ? manifest.uses.data.join(", ") : "none"}`,
    `Actions: ${manifest.uses.actions.length > 0 ? manifest.uses.actions.join(", ") : "none (read-only)"}`
  ];
  if (manifest.optional.data.length > 0) {
    lines.push(`Optional data: ${manifest.optional.data.join(", ")}`);
  }
  if (manifest.optional.actions.length > 0) {
    lines.push(`Optional actions: ${manifest.optional.actions.join(", ")}`);
  }
  if (switchable.length >= 2) {
    lines.push(`Switchable in page: ${switchable.join(", ")} (manifest enforced per active theme)`);
  }
  return lines.join("\n");
}

function portalStatePath(dataDir: string): string {
  return path.join(dataDir, "portal-state.json");
}

export function readLastPortalTheme(dataDir: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(portalStatePath(dataDir), "utf8")) as { theme?: unknown };
    return typeof raw.theme === "string" && THEME_NAME_PATTERN.test(raw.theme) ? raw.theme : null;
  } catch {
    return null;
  }
}

export function saveLastPortalTheme(dataDir: string, themeName: string): void {
  if (!THEME_NAME_PATTERN.test(themeName)) return;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = portalStatePath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ theme: themeName }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
}
