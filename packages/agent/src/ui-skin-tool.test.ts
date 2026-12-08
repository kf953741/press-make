import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  createRestrictedWorkspaceOps,
  encodePngRgba,
  processTwoAssetUiSkin,
  type DecodedRgbaImage,
  type UiSkinBundleDescriptor,
} from "@pressmake/core";
import { AssetsManifestSchema, MediaOperationIdSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { executeUnifiedHostTool, type UnifiedHostGenerateImageArgs } from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeRgba(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): DecodedRgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return { width, height, rgba };
}

function makeChromaEmblemPng(size = 56): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < 10 || x >= size - 10 || y < 10 || y >= size - 10) return [0, 255, 0, 255];
      return [216, 86, 48, 255];
    }),
  );
}

function makeChromaValidFramePng(size = 72): Buffer {
  const pad = 6;
  const corner = 12;
  const border = 6;
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < pad || y < pad || x >= size - pad || y >= size - pad) return [0, 255, 0, 255];
      const lx = x - pad;
      const ly = y - pad;
      const lw = size - pad * 2;
      const lh = size - pad * 2;
      const inCorner =
        (lx < corner && ly < corner) ||
        (lx >= lw - corner && ly < corner) ||
        (lx < corner && ly >= lh - corner) ||
        (lx >= lw - corner && ly >= lh - corner);
      if (inCorner) return [214, 174, 92, 255];
      if (lx < border || ly < border || lx >= lw - border || ly >= lh - border) return [184, 146, 78, 255];
      return [22, 26, 34, 236];
    }),
  );
}

function makeOrnamentOnlyFramePng(size = 64): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) return [0, 0, 0, 0];
      if (x < 8 || y < 8 || x >= size - 8 || y >= size - 8) return [192, 148, 74, 255];
      if (x >= 20 && x < 44 && y >= 20 && y < 44) return [245, 210, 62, 255];
      return [24, 28, 36, 232];
    }),
  );
}

describe("Agent tool pressmake_asset(action='generate_ui_skin') — Shared 2-Asset Skin Contract", () => {
  it("generates emblem + frame, cleans chroma alpha, runs buildUiSkinDescriptor, and matches exact final-PNG SHA-256 on disk & manifest", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-agent-uiskin-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/assets.manifest.json"),
      JSON.stringify({ schemaVersion: 1, slots: [] }, null, 2),
      "utf8",
    );

    const rawEmblem = makeChromaEmblemPng(56);
    const rawFrame = makeChromaValidFramePng(72);
    const calls: UnifiedHostGenerateImageArgs[] = [];

    const generateImage = vi.fn(async (args: UnifiedHostGenerateImageArgs) => {
      MediaOperationIdSchema.parse(args.operationId);
      calls.push(args);
      const bytes = calls.length === 1 ? rawEmblem : rawFrame;
      return {
        bytesBase64: bytes.toString("base64"),
        mediaType: "image/png" as const,
        provider: "google",
        model: "nano-banana-2.1",
        costUsd: 0.02,
      };
    });

    const ops = createRestrictedWorkspaceOps(ws);
    const res = await executeUnifiedHostTool(
      {
        workspaceDir: ws,
        ops,
        mode: "execute",
        toolSurface: "unified",
        callbacks: { generateImage },
      },
      "pressmake_asset",
      {
        action: "generate_ui_skin",
        prompt: "Gilded lacquer and obsidian UI theme",
        motif: "ink-seal",
        providerId: "google",
        modelId: "nano-banana-2.1",
        dpr: 2,
      },
    );

    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.aspectRatio).toBe("1:1");
    expect(calls[1]!.aspectRatio).toBe("4:3");
    // Call 2 MUST receive cleaned transparent emblem PNG as style-reference
    expect(calls[1]!.referenceImages).toHaveLength(1);
    expect(calls[1]!.referenceImages![0]!.role).toBe("style-reference");
    expect(calls[1]!.collectionOptions?.outputPath).toBeUndefined();
    expect(calls[0]!.collectionOptions?.outputPath).toBeUndefined();

    const emblemDisk = await readFile(path.join(ws, DEFAULT_UI_SKIN_EMBLEM_PATH));
    const frameDisk = await readFile(path.join(ws, DEFAULT_UI_SKIN_FRAME_PATH));
    const descDisk = JSON.parse(
      await readFile(path.join(ws, DEFAULT_UI_SKIN_DESCRIPTOR_PATH), "utf8"),
    ) as UiSkinBundleDescriptor;
    const manifestDisk = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(ws, "src/assets.manifest.json"), "utf8")),
    );

    // Final kept PNG SHA-256 parity (strictly NOT raw pre-cleanup chroma bytes!)
    expect(sha256Hex(emblemDisk)).not.toBe(sha256Hex(rawEmblem));
    expect(sha256Hex(frameDisk)).not.toBe(sha256Hex(rawFrame));
    expect(descDisk.emblem.sha256).toBe(sha256Hex(emblemDisk));
    expect(descDisk.frame.sha256).toBe(sha256Hex(frameDisk));
    expect(descDisk.frameRenderMode).toBe("nine-slice");
    expect(descDisk.frame.confidence).toBe("validated");

    const emblemSlot = manifestDisk.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID);
    const frameSlot = manifestDisk.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID);
    expect(emblemSlot?.adoptedHash).toBe(sha256Hex(emblemDisk));
    expect(frameSlot?.adoptedHash).toBe(sha256Hex(frameDisk));

    // Exact shared-processor contract parity with @pressmake/core processTwoAssetUiSkin
    const directCore = processTwoAssetUiSkin({
      rawEmblemBytes: rawEmblem,
      rawFrameBytes: rawFrame,
      dpr: 2,
    });
    expect(directCore.ok).toBe(true);
    if (!directCore.ok) return;
    expect(descDisk.emblem.sha256).toBe(directCore.emblemSha256);
    expect(descDisk.frame.sha256).toBe(directCore.frameSha256);
    expect(descDisk.frame.insets).toEqual(directCore.descriptor.frame.insets);
    expect(descDisk.frame.contentPadding).toEqual(directCore.descriptor.frame.contentPadding);
    expect(descDisk.frame.edgeMode).toBe(directCore.descriptor.frame.edgeMode);
    expect(descDisk.frameRenderMode).toBe(directCore.descriptor.frameRenderMode);
  });

  it("classifies unsuitable generated frame as ornament-only with safe fallback contract and avoids partial writes on failure", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-agent-uiskin-ornament-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);

    const rawEmblem = makeChromaEmblemPng(56);
    const rawCrestedFrame = makeOrnamentOnlyFramePng(64);
    let idx = 0;

    const ornamentRes = await executeUnifiedHostTool(
      {
        workspaceDir: ws,
        ops,
        mode: "execute",
        toolSurface: "unified",
        callbacks: {
          generateImage: vi.fn(async () => ({
            bytesBase64: (idx++ === 0 ? rawEmblem : rawCrestedFrame).toString("base64"),
            mediaType: "image/png" as const,
            provider: "openai",
            model: "gpt-image-2.6",
          })),
        },
      },
      "pressmake_asset",
      {
        action: "generate_ui_skin",
        prompt: "Ornate crest panel",
        insets: { top: 12, right: 12, bottom: 12, left: 12 },
      },
    );

    expect(ornamentRes.ok).toBe(true);
    expect(ornamentRes.details?.frameRenderMode).toBe("ornament-only");
    expect(ornamentRes.details?.fallbackContract).toMatchObject({
      preserveOfflineBaseFrame: true,
      ornamentPlacement: "header-crest",
      minTouchHitboxPx: 44,
      preserveLiveTextContrast: true,
      preserveFocusRings: true,
    });

    // If Call 2 fails/pends, zero files are written to a clean workspace
    const wsClean = await mkdtemp(path.join(os.tmpdir(), "pm-agent-uiskin-fail-"));
    tempDirs.push(wsClean);
    let failIdx = 0;
    const failedRes = await executeUnifiedHostTool(
      {
        workspaceDir: wsClean,
        ops: createRestrictedWorkspaceOps(wsClean),
        mode: "execute",
        toolSurface: "unified",
        callbacks: {
          generateImage: vi.fn(async () => {
            if (failIdx++ === 0) {
              return {
                bytesBase64: rawEmblem.toString("base64"),
                mediaType: "image/png" as const,
                provider: "openai",
                model: "gpt-image-2.6",
              };
            }
            return {
              outcome: "failed" as const,
              provider: "openai",
              model: "gpt-image-2.6",
              retryable: true,
              errorMessage: "upstream timeout",
            };
          }),
        },
      },
      "pressmake_asset",
      {
        action: "generate_ui_skin",
        prompt: "Failing frame test",
      },
    );
    expect(failedRes.ok).toBe(false);
    await expect(readFile(path.join(wsClean, DEFAULT_UI_SKIN_EMBLEM_PATH))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(wsClean, DEFAULT_UI_SKIN_DESCRIPTOR_PATH))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
