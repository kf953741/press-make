import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeUnifiedHostTool } from "@pressmake/agent";
import {
  createRestrictedWorkspaceOps,
  encodePngRgba,
  type DecodedRgbaImage,
  type PlaytestExecutor,
  type UiSkinBundleDescriptor,
} from "@pressmake/core";
import { PlaytestEvidenceSchema, type MediaProvider } from "@pressmake/protocol";
import { StudioHost } from "@pressmake/studio-host";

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

function makeChromaEmblem(): Buffer {
  return encodePngRgba(
    makeRgba(56, 56, (x, y) => {
      if (x < 10 || x >= 46 || y < 10 || y >= 46) return [0, 255, 0, 255];
      return [214, 86, 48, 255];
    }),
  );
}

function makeChromaValidFrame(): Buffer {
  const size = 72;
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

function makePassingPlaytest(): PlaytestExecutor {
  const tiny = makeChromaEmblem();
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), tiny)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("Agent host-tools <-> StudioHost asset-ops 2-Asset UI Skin Contract Parity", () => {
  it("produces bit-identical final PNG SHA-256 digests, 9-slice insets, confidence, and fallback contracts across Agent and StudioHost", async () => {
    const rawEmblem = makeChromaEmblem();
    const rawFrame = makeChromaValidFrame();

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-parity-uiskin-"));
    tempDirs.push(root);
    const agentWs = path.join(root, "agent-ws");
    const hostProjectDir = path.join(root, "host-proj");
    await mkdir(agentWs, { recursive: true });

    let agentCall = 0;
    const agentRes = await executeUnifiedHostTool(
      {
        workspaceDir: agentWs,
        ops: createRestrictedWorkspaceOps(agentWs),
        mode: "execute",
        toolSurface: "unified",
        callbacks: {
          generateImage: vi.fn(async () => ({
            bytesBase64: (agentCall++ === 0 ? rawEmblem : rawFrame).toString("base64"),
            mediaType: "image/png" as const,
            provider: "google",
            model: "nano-banana-2.1",
          })),
        },
      },
      "pressmake_asset",
      {
        action: "generate_ui_skin",
        prompt: "Gilded bronze & obsidian UI skin",
        dpr: 2,
      },
    );
    expect(agentRes.ok).toBe(true);
    const agentDesc = agentRes.details?.descriptor as UiSkinBundleDescriptor;

    let hostCall = 0;
    const provider: MediaProvider = {
      id: "google",
      displayName: "Mock Google",
      kind: "byok-http",
      guaranteesIdempotencyKeyDedup: true,
      async isAvailable() {
        return true;
      },
      async generateImage() {
        return {
          outcome: "completed",
          bytes: hostCall++ === 0 ? rawEmblem : rawFrame,
          mediaType: "image/png",
          provider: "google",
          model: "nano-banana-2.1",
          costUsd: 0.01,
        };
      },
    };
    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      mediaProviderFactory: () => ({
        provider,
        modelName: "nano-banana-2.1",
        providerAccountId: "google-parity",
      }),
    });
    try {
      const created = await host.createProject({
        targetDir: hostProjectDir,
        name: "Parity Project",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
      const snap = await host.getProjectState();
      const hostRes = await host.produceUiSkin({
        projectId: created.project.projectId,
        projectSessionId: snap.projectSessionId,
        action: "preview",
        themePrompt: "Gilded bronze & obsidian UI skin",
        dpr: 2,
        expectedRevision: snap.pointers.previewRev!,
        expectedCasVersion: snap.pointers.casVersion,
      });

      const hostDesc = hostRes.descriptor!;
      expect(hostDesc.emblem.sha256).toBe(agentDesc.emblem.sha256);
      expect(hostDesc.frame.sha256).toBe(agentDesc.frame.sha256);
      expect(hostDesc.frame.insets).toEqual(agentDesc.frame.insets);
      expect(hostDesc.frame.contentPadding).toEqual(agentDesc.frame.contentPadding);
      expect(hostDesc.frame.edgeMode).toBe(agentDesc.frame.edgeMode);
      expect(hostDesc.frame.confidence).toBe(agentDesc.frame.confidence);
      expect(hostDesc.frameRenderMode).toBe(agentDesc.frameRenderMode);
      expect(hostDesc.fallbackContract).toEqual(agentDesc.fallbackContract);
      expect(hostDesc.bundleSha256).toBe(agentDesc.bundleSha256);
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
