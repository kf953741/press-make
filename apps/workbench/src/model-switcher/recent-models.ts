import type { AiEngineMode, ByokPresetId } from "@pressmake/protocol";

export const RECENT_MODELS_STORAGE_KEY = "pressmake.modelSwitcher.recent.v1";
export const MAX_RECENT_MODELS = 5;

export interface RecentModelEntry {
  engine: AiEngineMode;
  providerId: string;
  presetId?: ByokPresetId;
  modelId: string;
  displayName: string;
  effort?: string;
  updatedAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const VALID_ENGINES = new Set<string>(["pi-byok", "codex-cli", "claude-code", "acp-cli"]);

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted storage access
  }
  return null;
}

export function makeRecentModelKey(entry: Pick<RecentModelEntry, "engine" | "providerId" | "modelId">): string {
  return `${entry.engine}::${entry.providerId}::${entry.modelId}`;
}

export function loadRecentModels(storage?: StorageLike | null): RecentModelEntry[] {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return [];
  try {
    const raw = store.getItem(RECENT_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RecentModelEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const engine = typeof rec.engine === "string" && VALID_ENGINES.has(rec.engine)
        ? (rec.engine as AiEngineMode)
        : null;
      const providerId = typeof rec.providerId === "string" ? rec.providerId.trim() : "";
      const modelId = typeof rec.modelId === "string" ? rec.modelId.trim() : "";
      const displayName = typeof rec.displayName === "string" && rec.displayName.trim()
        ? rec.displayName.trim()
        : modelId;
      if (!engine || !providerId || !modelId) continue;
      const key = makeRecentModelKey({ engine, providerId, modelId });
      if (seen.has(key)) continue;
      seen.add(key);
      const effort = typeof rec.effort === "string" && rec.effort.trim() ? rec.effort.trim() : undefined;
      const presetId = typeof rec.presetId === "string" && rec.presetId.trim()
        ? (rec.presetId.trim() as ByokPresetId)
        : undefined;
      const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      out.push({
        engine,
        providerId,
        ...(presetId ? { presetId } : {}),
        modelId,
        displayName,
        ...(effort ? { effort } : {}),
        updatedAt,
      });
      if (out.length >= MAX_RECENT_MODELS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveRecentModels(entries: readonly RecentModelEntry[], storage?: StorageLike | null): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return;
  try {
    store.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_RECENT_MODELS)));
  } catch {
    // Ignore storage quota or security errors
  }
}

export function upsertRecentModel(
  existing: readonly RecentModelEntry[],
  next: Omit<RecentModelEntry, "updatedAt"> & { updatedAt?: number },
  maxItems = MAX_RECENT_MODELS,
): RecentModelEntry[] {
  const key = makeRecentModelKey(next);
  const cleanedEffort = next.effort?.trim() || undefined;
  const entry: RecentModelEntry = {
    engine: next.engine,
    providerId: next.providerId.trim(),
    ...(next.presetId ? { presetId: next.presetId } : {}),
    modelId: next.modelId.trim(),
    displayName: next.displayName.trim() || next.modelId.trim(),
    ...(cleanedEffort ? { effort: cleanedEffort } : {}),
    updatedAt: next.updatedAt ?? Date.now(),
  };
  const rest = existing.filter((item) => makeRecentModelKey(item) !== key);
  return [entry, ...rest].slice(0, maxItems);
}

export function findRecentModelEntry(
  entries: readonly RecentModelEntry[],
  target: Pick<RecentModelEntry, "engine" | "providerId" | "modelId">,
): RecentModelEntry | undefined {
  const key = makeRecentModelKey(target);
  return entries.find((item) => makeRecentModelKey(item) === key);
}
