import { describe, expect, it } from "vitest";
import type { WorkspaceFileEntry } from "../types.js";
import type { PersistedMediaTask } from "../workshop-helpers.js";
import { extractLanHostLabel, formatQrSvgDataUrl, resolveLanQrSvgForUrl } from "../preview-stage.js";
import {
  LARGE_GLB_PREVIEW_THRESHOLD_BYTES,
  filterVisibleMediaTasks,
  formatPlain3dModelOptionLabels,
  formatPlain3dTaskLabel,
  isLargeGlbPreviewFile,
  isRawSourceModelPath,
  partitionStudio3dFiles,
  pickDefaultStudio3dSelection,
} from "./studio3d-models.js";

function glb(path: string, bytes: number): WorkspaceFileEntry {
  return { path, bytes, kind: "model3d", editable: false };
}

describe("3D Assets Workshop model partitioning, RAW hiding, zombie task cleanup & LAN QR lookup", () => {
  it("classifies art-source/ and *_raw / *-raw GLBs as raw backups without false-positives", () => {
    expect(isRawSourceModelPath("art-source/char_bear_raw.glb")).toBe(true);
    expect(isRawSourceModelPath("art-source/hero.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char_bear_raw.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char-bear-raw.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char bear raw.glb")).toBe(true);

    expect(isRawSourceModelPath("assets/models/char_bear.glb")).toBe(false);
    expect(isRawSourceModelPath("assets/models/strawberry.glb")).toBe(false);
    expect(isRawSourceModelPath("assets/models/crawler.glb")).toBe(false);
  });

  it("partitions game models ahead of RAW source backups and never auto-selects 71 MB RAW models", () => {
    const files: WorkspaceFileEntry[] = [
      glb("art-source/char_bear_raw.glb", 74_448_896),
      glb("art-source/char_cat_raw.glb", 69_730_304),
      glb("art-source/char_duck_raw.glb", 68_052_582),
      glb("art-source/char_shiba_raw.glb", 72_037_171),
      glb("assets/models/char_bear.glb", 1_677_721),
      glb("assets/models/char_cat.glb", 1_572_864),
      glb("assets/models/char_duck.glb", 1_468_006),
      glb("assets/models/char_shiba.glb", 3_670_016),
    ];

    const { gameModels, rawSourceModels } = partitionStudio3dFiles(files, [
      { kind: "model3d", adoptedPath: "assets/models/char_shiba.glb" },
      { kind: "model3d", adoptedPath: "assets/models/char_bear.glb" },
    ]);

    expect(gameModels.map((f) => f.path)).toEqual([
      "assets/models/char_shiba.glb",
      "assets/models/char_bear.glb",
      "assets/models/char_cat.glb",
      "assets/models/char_duck.glb",
    ]);
    expect(rawSourceModels).toHaveLength(4);
    expect(rawSourceModels.every((f) => f.path.startsWith("art-source/"))).toBe(true);

    const autoSelected = pickDefaultStudio3dSelection({
      gameModels,
      currentSelectedKey: null,
      hasActiveModel: false,
    });
    expect(autoSelected?.path).toBe("assets/models/char_shiba.glb");

    // When ONLY raw backups exist, NEVER auto-select a 71 MB raw model!
    const onlyRawSelected = pickDefaultStudio3dSelection({
      gameModels: [],
      currentSelectedKey: null,
      hasActiveModel: false,
    });
    expect(onlyRawSelected).toBeNull();
  });

  it("gates GLB files strictly larger than 20 MB behind manual confirmation", () => {
    expect(isLargeGlbPreviewFile(1_600_000)).toBe(false);
    expect(isLargeGlbPreviewFile(LARGE_GLB_PREVIEW_THRESHOLD_BYTES)).toBe(false);
    expect(isLargeGlbPreviewFile(LARGE_GLB_PREVIEW_THRESHOLD_BYTES + 1)).toBe(true);
    expect(isLargeGlbPreviewFile(71 * 1024 * 1024)).toBe(true);
  });

  it("formats 3D style options in plain language with zero internal vendor jargon", () => {
    const labels = formatPlain3dModelOptionLabels([
      { providerId: "voxa3d", modelId: "textured", displayName: "PBR 材质 (textured)" },
      { providerId: "voxa3d", modelId: "mesh", displayName: "白模网格 (mesh)" },
      { providerId: "voxa3d", modelId: "lowpoly_textured", displayName: "低面材质 (lowpoly_textured)" },
      { providerId: "voxa3d", modelId: "lowpoly", displayName: "低面白模 (lowpoly)" },
    ]);
    expect(labels.get("voxa3d::textured")).toBe("带贴图（推荐）");
    expect(labels.get("voxa3d::mesh")).toBe("纯白模");
    expect(labels.get("voxa3d::lowpoly_textured")).toBe("轻量带贴图");
    expect(labels.get("voxa3d::lowpoly")).toBe("轻量白模");
    for (const label of labels.values()) {
      expect(label).not.toMatch(/Voxa|Tripo|Meshy|\(textured\)|\(mesh\)/i);
    }
  });

  it("archives verified collected tasks and keeps recoverable tasks even when their destination exists", () => {
    const now = Date.now();
    const tasks: PersistedMediaTask[] = [
      { operationId: "z1", kind: "model3d", label: "后台 3D 模型", status: "completed", outputPath: "art-source/char_bear_raw.glb", createdAt: now, updatedAt: now },
      { operationId: "z2", kind: "model3d", label: "后台 3D 模型", status: "ready", outputPath: "assets/models/char_bear.glb", createdAt: now, updatedAt: now },
      { operationId: "z3", kind: "model3d", label: "后台 3D 模型", status: "ready", outputPath: "art-source/char_cat_raw.glb", createdAt: now, updatedAt: now },
      { operationId: "active-1", kind: "model3d", label: "可爱柴犬", status: "pending", progressPct: 45, createdAt: now, updatedAt: now },
      { operationId: "ready-new", kind: "model3d", label: "后台 3D 模型", status: "ready", createdAt: now, updatedAt: now },
      { operationId: "legacy-preview", kind: "music", label: "未保存的音乐", status: "completed", createdAt: now, updatedAt: now },
      { operationId: "different-content", kind: "model3d", label: "不同文件", status: "ready", outputPath: "assets/models/char_bear.glb", createdAt: now, updatedAt: now },
    ];
    const collected = new Set(["model3d:z1", "model3d:z2", "sfx:active-1"]);
    const { visibleTasks, obsoleteTasks } = filterVisibleMediaTasks(tasks, collected);

    expect(obsoleteTasks.map((t) => t.operationId)).toEqual(["z1", "z2"]);
    expect(visibleTasks.map((t) => [t.operationId, t.status])).toEqual([
      ["z3", "ready"],
      ["active-1", "pending"],
      ["ready-new", "ready"],
      ["legacy-preview", "ready"],
      ["different-content", "ready"],
    ]);
    expect(formatPlain3dTaskLabel("后台 3D 模型")).toBe("");
    expect(formatPlain3dTaskLabel("可爱柴犬")).toBe("可爱柴犬");
  });

  it("extracts clean LAN host labels and resolves distinct QR SVGs per selected LAN URL", () => {
    const urlA = "http://192.168.31.239:45123/s/abcdef1234567890/?seed=42&scene=main";
    const urlB = "http://10.0.0.18:45123/s/abcdef1234567890/?seed=42&scene=main";
    expect(extractLanHostLabel(urlA)).toBe("192.168.31.239");
    expect(extractLanHostLabel(urlB)).toBe("10.0.0.18");

    const info = {
      url: urlA,
      qrSvg: "<svg id='qr-a'/>",
      qrSvgByUrl: {
        [urlA]: "<svg id='qr-a'/>",
        [urlB]: "<svg id='qr-b'/>",
      },
    };
    const dataUrlA = formatQrSvgDataUrl(resolveLanQrSvgForUrl(info, urlA)!);
    const dataUrlB = formatQrSvgDataUrl(resolveLanQrSvgForUrl(info, urlB)!);
    expect(dataUrlA).toContain("qr-a");
    expect(dataUrlB).toContain("qr-b");
    expect(dataUrlB).not.toBe(dataUrlA);
    expect(resolveLanQrSvgForUrl({ url: urlA, qrSvg: info.qrSvg }, urlA)).toBe(info.qrSvg);
    expect(resolveLanQrSvgForUrl({ url: urlA, qrSvg: info.qrSvg }, urlB)).toBeNull();
  });
});
