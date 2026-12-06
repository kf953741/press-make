import type { WorkspaceFileEntry } from "../types.js";
import type { PersistedMediaTask } from "../workshop-helpers.js";

/** Files above 20 MB require explicit user confirmation before loading into the 3D previewer. */
export const LARGE_GLB_PREVIEW_THRESHOLD_BYTES = 20 * 1024 * 1024;

const RAW_SOURCE_DIR_RE = /(?:^|\/)art-source\//i;
const RAW_SOURCE_STEM_RE = /(?:^|[_\-\s])raw$/i;
const GENERIC_TASK_LABEL_RE =
  /^(后台\s*3D\s*模型|上次\s*3D\s*生成任务|AI\s*3D\s*模型|新\s*3D\s*模型|后台背景音乐|后台游戏音效|上次\s*AI\s*背景音乐任务|上次\s*AI\s*音效任务)$/i;

export function normalizeWorkshopRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

export function isLargeGlbPreviewFile(bytes: number): boolean {
  return Number.isFinite(bytes) && bytes > LARGE_GLB_PREVIEW_THRESHOLD_BYTES;
}

/**
 * Identifies unoptimized high-poly raw source masters (`art-source/*` or `*_raw.glb` / `*-raw.glb`)
 * that should be tucked into the collapsed backup section rather than shown as default game models.
 */
export function isRawSourceModelPath(relPath: string): boolean {
  const normalized = normalizeWorkshopRelPath(relPath);
  if (!normalized) return false;
  if (RAW_SOURCE_DIR_RE.test(normalized)) return true;
  const fileName = normalized.split("/").pop() ?? normalized;
  const stem = fileName.replace(/\.(glb|gltf|blend)$/i, "").trim();
  return RAW_SOURCE_STEM_RE.test(stem);
}

export interface PartitionedStudio3dFiles {
  readonly gameModels: WorkspaceFileEntry[];
  readonly rawSourceModels: WorkspaceFileEntry[];
}

export function partitionStudio3dFiles(
  files: readonly WorkspaceFileEntry[],
  manifestSlots?: readonly { kind: string; adoptedPath: string }[],
): PartitionedStudio3dFiles {
  const glbFiles = files.filter((f) => f.kind === "model3d" && /\.glb$/i.test(f.path));
  const adoptedSlotOrder = new Map<string, number>();
  for (const slot of manifestSlots ?? []) {
    if (slot.kind !== "model3d") continue;
    const norm = normalizeWorkshopRelPath(slot.adoptedPath);
    if (norm && !isRawSourceModelPath(norm) && !adoptedSlotOrder.has(norm)) {
      adoptedSlotOrder.set(norm, adoptedSlotOrder.size);
    }
  }

  const gameModels: WorkspaceFileEntry[] = [];
  const rawSourceModels: WorkspaceFileEntry[] = [];
  for (const file of glbFiles) {
    if (isRawSourceModelPath(file.path)) {
      rawSourceModels.push(file);
    } else {
      gameModels.push(file);
    }
  }

  gameModels.sort((a, b) => {
    const aNorm = normalizeWorkshopRelPath(a.path);
    const bNorm = normalizeWorkshopRelPath(b.path);
    const aSlot = adoptedSlotOrder.get(aNorm);
    const bSlot = adoptedSlotOrder.get(bNorm);
    if (aSlot !== undefined && bSlot !== undefined) return aSlot - bSlot;
    if (aSlot !== undefined) return -1;
    if (bSlot !== undefined) return 1;
    const aInModels = aNorm.toLowerCase().startsWith("assets/models/") ? 0 : 1;
    const bInModels = bNorm.toLowerCase().startsWith("assets/models/") ? 0 : 1;
    if (aInModels !== bInModels) return aInModels - bInModels;
    return aNorm.localeCompare(bNorm);
  });

  rawSourceModels.sort((a, b) =>
    normalizeWorkshopRelPath(a.path).localeCompare(normalizeWorkshopRelPath(b.path)),
  );

  return { gameModels, rawSourceModels };
}

/**
 * Picks which game-ready model to auto-select when opening or refreshing the 3D Models tab.
 * NEVER auto-selects a raw source high-poly backup file.
 */
export function pickDefaultStudio3dSelection(params: {
  readonly gameModels: readonly WorkspaceFileEntry[];
  readonly currentSelectedKey: string | null;
  readonly hasActiveModel: boolean;
}): WorkspaceFileEntry | null {
  if (params.currentSelectedKey === "__new__") return null;
  if (params.currentSelectedKey?.startsWith("file:")) {
    const targetPath = params.currentSelectedKey.slice("file:".length);
    const matchedGame = params.gameModels.find((f) => f.path === targetPath);
    if (matchedGame) return matchedGame;
    // If the user explicitly opened a raw backup file, don't force-reload or hijack it on refresh.
    if (isRawSourceModelPath(targetPath) && params.hasActiveModel) return null;
  }
  if (!params.hasActiveModel && params.gameModels.length > 0) {
    return params.gameModels[0]!;
  }
  return null;
}

export interface Plain3dModelOptionLike {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string;
}

const KNOWN_3D_STYLE_LABELS: Readonly<Record<string, string>> = {
  textured: "带贴图（推荐）",
  mesh: "纯白模",
  lowpoly_textured: "轻量带贴图",
  lowpoly: "轻量白模",
  "v3.0-20250812": "标准带贴图",
  "v3.1-20260211": "精细带贴图",
  "P2-20260801": "高精带贴图",
  "meshy-6": "标准带贴图",
  "meshy-7": "精细带贴图",
  "meshy-t2.5": "快速带贴图",
};

function basePlain3dModelLabel(option: Plain3dModelOptionLike): string {
  const exact = KNOWN_3D_STYLE_LABELS[option.modelId];
  if (exact) return exact;
  const lowerId = option.modelId.toLowerCase();
  if (lowerId.includes("lowpoly") && (lowerId.includes("tex") || lowerId.includes("pbr"))) {
    return "轻量带贴图";
  }
  if (lowerId.includes("lowpoly") || lowerId.includes("low-poly")) return "轻量白模";
  if (lowerId.includes("mesh") || lowerId.includes("white") || lowerId.includes("untextured")) {
    return "纯白模";
  }
  if (lowerId.includes("tex") || lowerId.includes("pbr")) return "带贴图（推荐）";
  const cleaned = option.displayName
    .replace(/\b(?:Voxa\s*3D|Voxa3D|Tripo(?:\s*3D)?|Meshy(?:\s*3D)?)\b/gi, "")
    .replace(/\s*\((?:MCP|textured|mesh|lowpoly_textured|lowpoly)\)\s*/gi, "")
    .replace(/^[\s·/\-–—]+|[\s·/\-–—]+$/g, "")
    .trim();
  return cleaned || "带贴图模型";
}

/**
 * Formats 3D generation style options in plain creator language (e.g. `带贴图（推荐）`, `纯白模`),
 * keeping internal vendor names tucked away in Provider Settings.
 */
export function formatPlain3dModelOptionLabels(
  options: readonly Plain3dModelOptionLike[],
): Map<string, string> {
  const rawLabels = options.map((opt) => basePlain3dModelLabel(opt));
  const counts = new Map<string, number>();
  for (const label of rawLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const result = new Map<string, string>();
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const base = rawLabels[i]!;
    const total = counts.get(base) ?? 1;
    const key = `${opt.providerId}::${opt.modelId}`;
    if (total <= 1) {
      result.set(key, base);
    } else {
      const idx = (seen.get(base) ?? 0) + 1;
      seen.set(base, idx);
      result.set(key, `${base} · 风格 ${idx}`);
    }
  }
  return result;
}

export function formatPlain3dTaskLabel(rawLabel: string | undefined): string {
  const trimmed = (rawLabel ?? "").trim();
  if (!trimmed || GENERIC_TASK_LABEL_RE.test(trimmed)) return "";
  return trimmed.length > 28 ? `${trimmed.slice(0, 28)}…` : trimmed;
}

export interface FilteredStudio3dTasks {
  readonly visibleTasks: PersistedMediaTask[];
  readonly obsoleteTasks: PersistedMediaTask[];
}

/**
 * Filters persisted media tasks so already-completed / already-adopted tasks silently disappear
 * instead of piling up zombie rows beneath the 3D viewport.
 */
export function filterVisibleMediaTasks(
  tasks: readonly PersistedMediaTask[],
  existingWorkspacePaths: ReadonlySet<string>,
): FilteredStudio3dTasks {
  const normalizedExisting = new Set<string>();
  for (const p of existingWorkspacePaths) {
    const norm = normalizeWorkshopRelPath(p).toLowerCase();
    if (norm) normalizedExisting.add(norm);
  }

  const visibleTasks: PersistedMediaTask[] = [];
  const obsoleteTasks: PersistedMediaTask[] = [];

  for (const task of tasks) {
    if (task.status === "completed") {
      obsoleteTasks.push(task);
      continue;
    }
    if (task.status === "ready" && task.outputPath) {
      const normOut = normalizeWorkshopRelPath(task.outputPath);
      if (
        normalizedExisting.has(normOut.toLowerCase()) ||
        (task.kind === "model3d" && isRawSourceModelPath(normOut))
      ) {
        obsoleteTasks.push(task);
        continue;
      }
    }
    visibleTasks.push(task);
  }

  return { visibleTasks, obsoleteTasks };
}
