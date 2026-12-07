import type { ListManagedProjectsOptions, ManagedProjectSummary } from "./types.js";

export const RAIL_PROJECTS_CACHE_KEY = "pressmake:rail-projects-cache:v1";
export const MAX_CACHED_RAIL_PROJECTS = 8;
export const MAX_RAIL_PROJECTS_CACHE_BYTES = 7_500;

export interface CachedRailProjectEntry {
  projectId: string;
  name: string;
  engineId: string;
  skeletonId: string;
  workspaceDir: string;
  updatedAt: string;
  previewRev: number | null;
  hasCover: boolean;
}

interface CachedRailProjectsPayload {
  version: 1;
  entries: CachedRailProjectEntry[];
}

function resolveDefaultStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 2;
}

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

function sanitizeCachedEntry(raw: unknown): CachedRailProjectEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(obj.projectId, 128) ||
    !isNonEmptyString(obj.name, 160) ||
    !isNonEmptyString(obj.engineId, 64) ||
    !isNonEmptyString(obj.skeletonId, 64) ||
    !isNonEmptyString(obj.workspaceDir, 1024) ||
    typeof obj.updatedAt !== "string" ||
    obj.updatedAt.length > 64
  ) {
    return null;
  }
  const previewRev =
    obj.previewRev === null || obj.previewRev === undefined
      ? null
      : typeof obj.previewRev === "number" && Number.isFinite(obj.previewRev)
        ? obj.previewRev
        : null;
  return {
    projectId: obj.projectId,
    name: obj.name,
    engineId: obj.engineId,
    skeletonId: obj.skeletonId,
    workspaceDir: obj.workspaceDir,
    updatedAt: obj.updatedAt,
    previewRev,
    hasCover: Boolean(obj.hasCover),
  };
}

export function readCachedRailProjects(storage?: Storage | null): ManagedProjectSummary[] {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return [];
  try {
    const raw = target.getItem(RAIL_PROJECTS_CACHE_KEY);
    if (!raw || raw.length > MAX_RAIL_PROJECTS_CACHE_BYTES * 2) return [];
    const parsed = JSON.parse(raw) as Partial<CachedRailProjectsPayload>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
    const out: ManagedProjectSummary[] = [];
    const seen = new Set<string>();
    for (const item of parsed.entries) {
      if (out.length >= MAX_CACHED_RAIL_PROJECTS) break;
      const clean = sanitizeCachedEntry(item);
      if (!clean || seen.has(clean.workspaceDir)) continue;
      seen.add(clean.workspaceDir);
      out.push({
        projectId: clean.projectId,
        name: clean.name,
        engineId: clean.engineId,
        skeletonId: clean.skeletonId,
        workspaceDir: clean.workspaceDir,
        updatedAt: clean.updatedAt,
        previewRev: clean.previewRev,
        missing: false,
        coverDataUrl: null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeCachedRailProjects(
  projects: readonly ManagedProjectSummary[],
  storage?: Storage | null,
): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return;
  try {
    const entries: CachedRailProjectEntry[] = [];
    const seen = new Set<string>();
    for (const proj of projects) {
      if (entries.length >= MAX_CACHED_RAIL_PROJECTS) break;
      if (!proj || proj.missing) continue;
      const clean = sanitizeCachedEntry({
        projectId: proj.projectId,
        name: proj.name,
        engineId: proj.engineId,
        skeletonId: proj.skeletonId,
        workspaceDir: proj.workspaceDir,
        updatedAt: proj.updatedAt,
        previewRev: proj.previewRev ?? null,
        hasCover: Boolean(proj.coverDataUrl),
      });
      if (!clean || seen.has(clean.workspaceDir)) continue;
      seen.add(clean.workspaceDir);
      entries.push(clean);
    }

    if (entries.length === 0) {
      target.removeItem(RAIL_PROJECTS_CACHE_KEY);
      return;
    }

    while (entries.length > 0) {
      const payload: CachedRailProjectsPayload = { version: 1, entries };
      const json = JSON.stringify(payload);
      if (measureUtf8Bytes(json) <= MAX_RAIL_PROJECTS_CACHE_BYTES) {
        target.setItem(RAIL_PROJECTS_CACHE_KEY, json);
        return;
      }
      entries.pop();
    }
    target.removeItem(RAIL_PROJECTS_CACHE_KEY);
  } catch {
    // Restricted storage environment (private mode, quota, disabled storage) -> ignore.
  }
}

export function clearCachedRailProjects(storage?: Storage | null): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return;
  try {
    target.removeItem(RAIL_PROJECTS_CACHE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export interface StartupHydrationHooks<TDesktopInfo, TEngineCatalogItem> {
  hydrateRailFromCache: () => boolean;
  applyTheme: () => Promise<unknown>;
  getDesktopInfo: () => Promise<TDesktopInfo | null>;
  refreshAiConfiguration: () => Promise<void>;
  isAiReady: () => boolean;
  refreshOnboardingCapabilities: () => Promise<void>;
  refreshEnginePlugins: () => Promise<void>;
  listEngineCatalog: () => Promise<TEngineCatalogItem[]>;
  refreshManagedProjects: (opts: ListManagedProjectsOptions) => Promise<void>;
}

export async function runWorkbenchStartupHydration<TDesktopInfo, TEngineCatalogItem>(
  hooks: StartupHydrationHooks<TDesktopInfo, TEngineCatalogItem>,
): Promise<{
  hydratedFromCache: boolean;
  desktopInfo: TDesktopInfo | null;
  engineCatalog: TEngineCatalogItem[];
}> {
  const hydratedFromCache = hooks.hydrateRailFromCache();
  const aiConfigPromise = hooks.refreshAiConfiguration().then(() => {
    if (!hooks.isAiReady()) {
      void hooks.refreshOnboardingCapabilities().catch(() => {});
    }
  });
  const [, desktopInfo, , , engineCatalog] = await Promise.all([
    hooks.applyTheme().catch(() => {}),
    hooks.getDesktopInfo().catch(() => null),
    aiConfigPromise,
    hooks.refreshEnginePlugins(),
    hooks.listEngineCatalog().catch(() => [] as TEngineCatalogItem[]),
    hooks.refreshManagedProjects({ mode: "rail", includeDiskBytes: false, coverLimit: 8 }),
  ]);
  return { hydratedFromCache, desktopInfo, engineCatalog };
}
