import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AssetsManifestSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { encodePngRgba, type DecodedRgbaImage } from "./media-workshop.js";
import { createRestrictedWorkspaceOps } from "./sandbox.js";
import {
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  buildUiSkinPrompts,
  processTwoAssetUiSkin,
  retargetUiSkinBundleDescriptor,
  writeTwoAssetUiSkinToWorkspace,
} from "./ui-skin-bundle.js";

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

function makeNativeAlphaEmblem(size = 48): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      const dist = Math.hypot(x - size / 2, y - size / 2);
      if (dist > size * 0.36) return [0, 0, 0, 0];
      if (dist > size * 0.28) return [242, 206, 118, 140];
      return [206, 78, 48, 255];
    }),
  );
}

function makeChromaEmblem(size = 56): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < 10 || x >= size - 10 || y < 10 || y >= size - 10) return [0, 255, 0, 255];
      return [212, 88, 52, 255];
    }),
  );
}

function makeCleanNineSliceFrame(width = 64, height = 64, chromaBackdrop = false): Buffer {
  const corner = 12;
  const border = 6;
  const pad = chromaBackdrop ? 6 : 2;
  return encodePngRgba(
    makeRgba(width, height, (x, y) => {
      if (x < pad || y < pad || x >= width - pad || y >= height - pad) {
        return chromaBackdrop ? [0, 255, 0, 255] : [0, 0, 0, 0];
      }
      const lx = x - pad;
      const ly = y - pad;
      const lw = width - pad * 2;
      const lh = height - pad * 2;
      const inCorner =
        (lx < corner && ly < corner) ||
        (lx >= lw - corner && ly < corner) ||
        (lx < corner && ly >= lh - corner) ||
        (lx >= lw - corner && ly >= lh - corner);
      if (inCorner) {
        const rivet = (lx === 4 || lx === lw - 5) && (ly === 4 || ly === lh - 5);
        return rivet ? [246, 226, 152, 255] : [200, 162, 84, 255];
      }
      const inBorder = lx < border || ly < border || lx >= lw - border || ly >= lh - border;
      if (inBorder) return [176, 140, 74, 255];
      return [24, 28, 36, 232];
    }),
  );
}

function makeOrnamentOnlyCenterCrestFrame(width = 64, height = 64): Buffer {
  const img = makeRgba(width, height, (x, y) => {
    if (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) return [0, 0, 0, 0];
    if (x < 8 || y < 8 || x >= width - 8 || y >= height - 8) return [192, 148, 72, 255];
    // Ornate bright crest baked right in the center -> must classify as ornament-only!
    if (x >= 20 && x < 44 && y >= 20 && y < 44) return [248, 212, 72, 255];
    return [24, 28, 36, 232];
  });
  return encodePngRgba(img);
}

describe("ui-skin-bundle — Shared 2-Asset 9-Slice UI Skin Processor & Atomic Writer", () => {
  it("builds cohesive 2-asset prompts matching native-alpha and chroma-backdrop capabilities", () => {
    const nativePair = buildUiSkinPrompts({
      themePrompt: "Bronze temple lacquer and parchment",
      palette: "#1a1410, #d4a353",
      motif: "ink-seal",
      projectName: "Jade Duel",
      supportsNativeAlpha: true,
    });
    expect(nativePair.emblemPrompt).toContain("Bronze temple lacquer");
    expect(nativePair.emblemPrompt).toContain("true transparent alpha background");
    expect(nativePair.framePrompt).toContain("9-slice UI panel frame");
    expect(nativePair.framePrompt).toContain("four corners");

    const chromaPair = buildUiSkinPrompts({
      themePrompt: "Tactical slate armor",
      supportsNativeAlpha: false,
      chromaKeyLabel: "bright green",
    });
    expect(chromaPair.emblemPrompt).toContain("single solid uniform bright green background color");
    expect(chromaPair.framePrompt).toContain("Never draw a painted checkerboard");
  });

  it("processes native-alpha and chroma-keyed pairs with exact final-PNG SHA-256 parity (never raw pre-cleanup bytes)", () => {
    const rawNativeEmblem = makeNativeAlphaEmblem(48);
    const rawNativeFrame = makeCleanNineSliceFrame(64, 64, false);
    const nativeRes = processTwoAssetUiSkin({
      rawEmblemBytes: rawNativeEmblem,
      rawFrameBytes: rawNativeFrame,
      themePrompt: "Bronze crest and panel",
      provider: "openai",
      model: "gpt-image-2.6",
      dpr: 2,
    });

    expect(nativeRes.ok).toBe(true);
    if (!nativeRes.ok) return;
    expect(nativeRes.emblemAlphaMode).toBe("native-alpha");
    expect(nativeRes.frameAlphaMode).toBe("native-alpha");
    expect(nativeRes.emblemPreservedNativeAlpha).toBe(true);
    expect(nativeRes.framePreservedNativeAlpha).toBe(true);
    expect(nativeRes.emblemPngBuffer.equals(rawNativeEmblem)).toBe(true);
    expect(nativeRes.framePngBuffer.equals(rawNativeFrame)).toBe(true);
    expect(nativeRes.descriptor.emblem.sha256).toBe(sha256Hex(nativeRes.emblemPngBuffer));
    expect(nativeRes.descriptor.frame.sha256).toBe(sha256Hex(nativeRes.framePngBuffer));
    expect(nativeRes.descriptor.frame.confidence).toBe("validated");
    expect(nativeRes.descriptor.frameRenderMode).toBe("nine-slice");
    expect(nativeRes.descriptor.fallbackContract.preserveOfflineBaseFrame).toBe(false);

    // Chroma-keyed raw provider PNGs are cleaned & trimmed; SHA-256 MUST reflect final cleaned PNG bytes!
    const rawChromaEmblem = makeChromaEmblem(56);
    const rawChromaFrame = makeCleanNineSliceFrame(72, 72, true);
    const chromaRes = processTwoAssetUiSkin({
      rawEmblemBytes: rawChromaEmblem,
      rawFrameBytes: rawChromaFrame,
      themePrompt: "Jade chroma emblem and frame",
      provider: "google",
      model: "nano-banana-2.1",
      dpr: 2,
    });

    expect(chromaRes.ok).toBe(true);
    if (!chromaRes.ok) return;
    expect(chromaRes.emblemAlphaMode).toBe("chroma-keyed");
    expect(chromaRes.frameAlphaMode).toBe("chroma-keyed");
    expect(chromaRes.emblemBackgroundRemoved).toBe(true);
    expect(chromaRes.frameBackgroundRemoved).toBe(true);
    // Final kept PNG SHA-256 MUST differ from pre-cleanup raw provider bytes and match final buffers byte-for-byte!
    expect(chromaRes.emblemSha256).not.toBe(sha256Hex(rawChromaEmblem));
    expect(chromaRes.frameSha256).not.toBe(sha256Hex(rawChromaFrame));
    expect(chromaRes.descriptor.emblem.sha256).toBe(sha256Hex(chromaRes.emblemPngBuffer));
    expect(chromaRes.descriptor.frame.sha256).toBe(sha256Hex(chromaRes.framePngBuffer));
    expect(chromaRes.descriptor.frameRenderMode).toBe("nine-slice");
  });

  it("classifies unsuitable frames as ornament-only with explicit offline base-frame fallback contract", () => {
    const emblem = makeNativeAlphaEmblem(48);
    const crestedFrame = makeOrnamentOnlyCenterCrestFrame(64, 64);
    const res = processTwoAssetUiSkin({
      rawEmblemBytes: emblem,
      rawFrameBytes: crestedFrame,
      insets: { top: 12, right: 12, bottom: 12, left: 12 },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.descriptor.frame.confidence).toBe("ornament-only");
    expect(res.descriptor.frameRenderMode).toBe("ornament-only");
    expect(res.descriptor.fallbackContract).toMatchObject({
      preserveOfflineBaseFrame: true,
      ornamentPlacement: "header-crest",
      minTouchHitboxPx: 44,
      preserveLiveTextContrast: true,
      preserveFocusRings: true,
    });
    expect(res.descriptor.fallbackContract.reasons).toContain("CENTER_ORNAMENT_DETECTED");
    expect(res.descriptor.frame.sha256).toBe(sha256Hex(res.framePngBuffer));

    const retargeted = retargetUiSkinBundleDescriptor(res.descriptor, {
      emblemPath: "assets/ui/custom-emblem.png",
      framePath: "assets/ui/custom-frame.png",
    });
    expect(retargeted.descriptor.emblem.path).toBe("assets/ui/custom-emblem.png");
    expect(retargeted.descriptor.frame.path).toBe("assets/ui/custom-frame.png");
    expect(retargeted.descriptor.emblem.sha256).toBe(res.emblemSha256);
    expect(retargeted.descriptor.frame.sha256).toBe(res.frameSha256);
    expect(retargeted.descriptorSha256).toBe(sha256Hex(retargeted.descriptorJsonBuffer));
  });

  it("rejects painted checkerboards without producing a bundle", () => {
    const checker = encodePngRgba(
      makeRgba(64, 64, (x, y) => {
        if (x >= 20 && x < 44 && y >= 20 && y < 44) return [210, 65, 48, 255];
        const dark = ((Math.floor(x / 8) + Math.floor(y / 8)) & 1) === 0;
        return dark ? [196, 196, 196, 255] : [250, 250, 250, 255];
      }),
    );
    const res = processTwoAssetUiSkin({
      rawEmblemBytes: checker,
      rawFrameBytes: makeCleanNineSliceFrame(64, 64, false),
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.failedAsset).toBe("emblem");
    expect(res.code).toBe("PAINTED_CHECKERBOARD_REJECTED");
  });

  it("atomically writes both final PNGs, descriptor JSON, and assets.manifest.json slots with exact SHA-256 parity", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-ui-skin-bundle-ws-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(
      path.join(ws, "src/assets.manifest.json"),
      JSON.stringify({ schemaVersion: 1, slots: [] }, null, 2),
      "utf8",
    );

    const processed = processTwoAssetUiSkin({
      rawEmblemBytes: makeChromaEmblem(56),
      rawFrameBytes: makeCleanNineSliceFrame(72, 72, true),
      themePrompt: "Gilded lantern",
      provider: "google",
      model: "nano-banana-2.1",
    });
    expect(processed.ok).toBe(true);
    if (!processed.ok) return;

    const ops = createRestrictedWorkspaceOps(ws);
    const written = await writeTwoAssetUiSkinToWorkspace(ops, processed, { updateManifest: true });
    expect(written.manifestUpdated).toBe(true);

    const emblemDisk = await readFile(path.join(ws, DEFAULT_UI_SKIN_EMBLEM_PATH));
    const frameDisk = await readFile(path.join(ws, DEFAULT_UI_SKIN_FRAME_PATH));
    const descDisk = await readFile(path.join(ws, DEFAULT_UI_SKIN_DESCRIPTOR_PATH));
    const manifestDisk = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(ws, "src/assets.manifest.json"), "utf8")),
    );

    expect(sha256Hex(emblemDisk)).toBe(processed.emblemSha256);
    expect(sha256Hex(frameDisk)).toBe(processed.frameSha256);
    expect(sha256Hex(descDisk)).toBe(processed.descriptorSha256);

    const emblemSlot = manifestDisk.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID);
    const frameSlot = manifestDisk.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID);
    expect(emblemSlot?.adoptedHash).toBe(sha256Hex(emblemDisk));
    expect(frameSlot?.adoptedHash).toBe(sha256Hex(frameDisk));
  });

  it("restores both previous PNGs and the descriptor when the manifest cannot be published", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-ui-skin-bundle-rollback-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);
    const first = processTwoAssetUiSkin({
      rawEmblemBytes: makeChromaEmblem(56),
      rawFrameBytes: makeCleanNineSliceFrame(72, 72, true),
    });
    const next = processTwoAssetUiSkin({
      rawEmblemBytes: makeChromaEmblem(68),
      rawFrameBytes: makeOrnamentOnlyCenterCrestFrame(64, 64),
    });
    if (!first.ok || !next.ok) throw new Error("Skin fixtures failed processing");
    await writeTwoAssetUiSkinToWorkspace(ops, first);
    const files = [first.emblemPath, first.framePath, first.descriptorPath, "src/assets.manifest.json"];
    const original = await Promise.all(files.map((file) => ops.readBytes(file)));
    const writeFailure = new Error("manifest write interrupted");
    await expect(writeTwoAssetUiSkinToWorkspace({
      readBytes: ops.readBytes,
      deleteFile: ops.deleteFile,
      async writeBytes(file, bytes, options) {
        if (file === "src/assets.manifest.json") throw writeFailure;
        return ops.writeBytes(file, bytes, options);
      },
    }, next)).rejects.toThrow(writeFailure);
    expect(await Promise.all(files.map((file) => ops.readBytes(file)))).toEqual(original);
    await expect(writeTwoAssetUiSkinToWorkspace(ops, {
      ...next,
      descriptor: { ...next.descriptor, frame: { ...next.descriptor.frame, sha256: first.frameSha256 } },
    })).rejects.toThrow(/SHA-256/);
    await Promise.all([
      writeTwoAssetUiSkinToWorkspace(ops, next),
      writeTwoAssetUiSkinToWorkspace(createRestrictedWorkspaceOps(ws), first),
    ]);
    const kept = JSON.parse((await ops.readBytes(first.descriptorPath)).toString("utf8"));
    expect(kept.emblem.sha256).toBe(sha256Hex(await ops.readBytes(first.emblemPath)));
    expect(kept.frame.sha256).toBe(sha256Hex(await ops.readBytes(first.framePath)));
  });
});
