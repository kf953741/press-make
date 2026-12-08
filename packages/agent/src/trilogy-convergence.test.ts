import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRestrictedWorkspaceOps,
  decodeImageRgba,
  encodePngRgba,
  prepareTransparentUiAsset,
} from "@pressmake/core";
import {
  BUILTIN_PROVIDER_DEFINITIONS,
  REFRESHED_PROVIDER_IMAGE_MODEL_LISTS,
  executeUnifiedHostTool,
  isRetiredImageModel,
  resolveImageModelCapability,
} from "./index.js";

function makeNativeAlphaPng(size = 16): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const inSubject = x >= 4 && x < size - 4 && y >= 4 && y < size - 4;
      if (inSubject) {
        rgba[idx] = 240;
        rgba[idx + 1] = 190;
        rgba[idx + 2] = 60;
        rgba[idx + 3] = 255;
      } else if (x === 3 && y >= 4 && y < size - 4) {
        // Intentional soft anti-aliased alpha fringe that must remain verbatim
        rgba[idx] = 240;
        rgba[idx + 1] = 190;
        rgba[idx + 2] = 60;
        rgba[idx + 3] = 128;
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }
  return encodePngRgba({ width: size, height: size, rgba });
}

function makeOpaqueChromaPng(size = 16): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const inSubject = x >= 4 && x < size - 4 && y >= 4 && y < size - 4;
      rgba[idx] = inSubject ? 220 : 0;
      rgba[idx + 1] = inSubject ? 50 : 240;
      rgba[idx + 2] = inSubject ? 45 : 0;
      rgba[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width: size, height: size, rgba });
}

describe("Trilogy convergence wirings", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-trilogy-conv-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it("refreshes built-in stock imageModels with zero retired IDs and exposes barrel helpers", () => {
    expect(typeof prepareTransparentUiAsset).toBe("function");
    expect(resolveImageModelCapability("openai", "gpt-image-2.6").supportsNativeAlpha).toBe(true);

    const byId = new Map(BUILTIN_PROVIDER_DEFINITIONS.map((def) => [def.id, def]));
    expect(byId.get("openai")?.imageModels).toEqual([...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openai]);
    expect(byId.get("google")?.imageModels).toEqual([...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.google]);
    expect(byId.get("openrouter")?.imageModels).toEqual([...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openrouter]);

    for (const def of BUILTIN_PROVIDER_DEFINITIONS) {
      for (const modelId of def.imageModels) {
        expect(isRetiredImageModel(modelId), `${def.id} still lists retired model ${modelId}`).toBe(false);
      }
    }
  });

  it("enforces authorizeProceduralAudio('sfx' | 'music') in audio.procedural and aborts without writing when denied", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    const allowedAuth = vi.fn<(capability: "sfx" | "music") => void>();
    const allowedCtx = {
      workspaceDir,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: { authorizeProceduralAudio: allowedAuth },
    };

    const sfxOk = await executeUnifiedHostTool(allowedCtx, "pressmake_audio", {
      action: "procedural",
      preset: "coin",
      outputPath: "assets/audio/coin.wav",
    });
    expect(sfxOk.ok).toBe(true);
    expect(allowedAuth).toHaveBeenNthCalledWith(1, "sfx");
    await expect(readFile(path.join(workspaceDir, "assets/audio/coin.wav"))).resolves.toBeInstanceOf(Buffer);

    const musicOk = await executeUnifiedHostTool(allowedCtx, "pressmake_audio", {
      action: "procedural",
      preset: "bgm_chiptune",
      outputPath: "assets/audio/theme.wav",
    });
    expect(musicOk.ok).toBe(true);
    expect(allowedAuth).toHaveBeenNthCalledWith(2, "music");
    await expect(readFile(path.join(workspaceDir, "assets/audio/theme.wav"))).resolves.toBeInstanceOf(Buffer);

    const deniedAuth = vi.fn<(capability: "sfx" | "music") => void>((capability) => {
      throw new Error(`Procedural ${capability} blocked because external audio provider is configured`);
    });
    const deniedCtx = {
      workspaceDir,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: { authorizeProceduralAudio: deniedAuth },
    };

    const sfxDenied = await executeUnifiedHostTool(deniedCtx, "pressmake_audio", {
      action: "procedural",
      preset: "coin",
      outputPath: "assets/audio/blocked-sfx.wav",
    });
    expect(sfxDenied.ok).toBe(false);
    expect(sfxDenied.text).toContain("Procedural sfx blocked");
    expect(deniedAuth).toHaveBeenNthCalledWith(1, "sfx");
    await expect(readFile(path.join(workspaceDir, "assets/audio/blocked-sfx.wav"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const musicDenied = await executeUnifiedHostTool(deniedCtx, "pressmake_generate_audio", {
      preset: "bgm_ambient",
      outputPath: "assets/audio/blocked-bgm.wav",
    });
    expect(musicDenied.ok).toBe(false);
    expect(musicDenied.text).toContain("Procedural music blocked");
    expect(deniedAuth).toHaveBeenNthCalledWith(2, "music");
    await expect(readFile(path.join(workspaceDir, "assets/audio/blocked-bgm.wav"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("preserves native-alpha PNG bytes untouched while keying opaque chroma-backdrop PNGs when transparentBackground=true", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const nativeAlphaPng = makeNativeAlphaPng(16);
    const opaqueChromaPng = makeOpaqueChromaPng(16);

    const generateImageNative = vi.fn(async () => ({
      bytesBase64: nativeAlphaPng.toString("base64"),
      mediaType: "image/png" as const,
      provider: "openai",
      model: "gpt-image-2.6",
      costUsd: 0.02,
    }));

    const nativeRes = await executeUnifiedHostTool(
      {
        workspaceDir,
        ops,
        mode: "execute",
        toolSurface: "unified",
        callbacks: { generateImage: generateImageNative },
      },
      "pressmake_asset",
      {
        action: "generate_image",
        prompt: "ornate bronze HUD button",
        outputPath: "assets/ui/button-native.png",
        transparentBackground: true,
      },
    );
    expect(nativeRes.ok).toBe(true);
    expect(nativeRes.details?.backgroundRemoved).toBeUndefined();
    const writtenNative = await readFile(path.join(workspaceDir, "assets/ui/button-native.png"));
    expect(writtenNative.equals(nativeAlphaPng)).toBe(true);

    const generateImageChroma = vi.fn(async () => ({
      bytesBase64: opaqueChromaPng.toString("base64"),
      mediaType: "image/png" as const,
      provider: "google",
      model: "nano-banana-2.1",
      costUsd: 0.02,
    }));

    const chromaRes = await executeUnifiedHostTool(
      {
        workspaceDir,
        ops,
        mode: "execute",
        toolSurface: "unified",
        callbacks: { generateImage: generateImageChroma },
      },
      "pressmake_asset",
      {
        action: "generate_image",
        prompt: "ornate bronze HUD badge on green backdrop",
        outputPath: "assets/ui/badge-chroma.png",
        transparentBackground: true,
      },
    );
    expect(chromaRes.ok).toBe(true);
    expect(chromaRes.details?.backgroundRemoved).toBe(true);
    const writtenChroma = decodeImageRgba(await readFile(path.join(workspaceDir, "assets/ui/badge-chroma.png")));
    expect(writtenChroma.rgba[3]).toBe(0);
    expect(writtenChroma.rgba[(8 * 16 + 8) * 4 + 3]).toBe(255);
  });
});
