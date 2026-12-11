import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import {
  AmbientCgMaterialManifestSchema,
  AssetsManifestSchema,
  PlaytestEvidenceSchema,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import { buildDeterministicZip } from "../zip-export.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makePng(r: number, g: number, b: number, size = 16): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba({ width: size, height: size, rgba });
}

function makePassingPlaytest(): PlaytestExecutor {
  const tinyPng = makePng(100, 120, 140, 16);
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), tinyPng)));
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

describe("StudioHost CC0 ambientCG PBR search & CAS-verified fetch", () => {
  it("searches, fetches into assets/, writes material.json + assets.manifest.json, rejects unsafe paths/stale CAS, and reuses local cache", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-host-acg-"));
    tempDirs.push(tmpRoot);
    const projectDir = path.join(tmpRoot, "pbr-game");
    const cacheDir = path.join(tmpRoot, "acg-cache");

    const colorPng = makePng(80, 84, 90);
    const normalGlPng = makePng(128, 128, 255);
    const normalDxPng = makePng(128, 120, 255);
    const roughPng = makePng(196, 196, 196);

    const zipBuf = buildDeterministicZip([
      { path: "Asphalt033_1K-PNG_Color.png", data: colorPng },
      { path: "Asphalt033_1K-PNG_NormalGL.png", data: normalGlPng },
      { path: "Asphalt033_1K-PNG_NormalDX.png", data: normalDxPng },
      { path: "Asphalt033_1K-PNG_Roughness.png", data: roughPng },
    ]);

    const ambientCgFetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://ambientcg.com/api/v3/assets")) {
        return new Response(
          JSON.stringify({
            totalResults: 1,
            assets: [
              {
                id: "Asphalt033",
                type: "material",
                title: "Asphalt 033",
                url: "https://ambientcg.com/a/Asphalt033",
                tags: ["asphalt", "road"],
                maps: ["color", "normal", "roughness"],
                downloads: [
                  {
                    attributes: "1K-PNG",
                    extension: "zip",
                    url: "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip",
                    size: zipBuf.byteLength,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip") {
        return new Response(new Uint8Array(zipBuf), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      ambientCgCacheDir: cacheDir,
      ambientCgFetch: ambientCgFetchSpy as unknown as typeof fetch,
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "AmbientCG Host Test",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const ids = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);

      // 1. Read-only search
      const searchRes = await host.searchAmbientCgPbr({
        query: "asphalt",
        type: "material",
        limit: 5,
      });
      expect(searchRes.assets).toHaveLength(1);
      expect(searchRes.assets[0]).toMatchObject({
        id: "Asphalt033",
        license: "CC0-1.0",
        sourceUrl: "https://ambientcg.com/a/Asphalt033",
      });

      const state1 = await host.getProjectState();
      const baseReq = {
        ...ids,
        expectedRevision: 1,
        expectedCasVersion: state1.pointers.casVersion,
        turnToken: "acg-adopt-1",
      };

      // 2. Rejects stale CAS version and unsafe outputDir
      await expect(
        host.fetchAmbientCgPbr({
          ...baseReq,
          expectedCasVersion: state1.pointers.casVersion + 1,
          assetId: "Asphalt033",
        }),
      ).rejects.toThrow(/Stale revision\/CAS/);

      await expect(
        host.fetchAmbientCgPbr({
          ...baseReq,
          assetId: "Asphalt033",
          outputDir: "src/escape",
        }),
      ).rejects.toThrow(/inside assets\//i);

      // 3. Verified CAS adoption into assets/textures/ambientcg/Asphalt033
      const adopted = await host.fetchAmbientCgPbr({
        ...baseReq,
        assetId: "Asphalt033",
        resolution: "1K",
        format: "PNG",
      });
      expect(adopted.committed).toBe(true);
      expect(adopted.assetResult).toMatchObject({
        assetId: "Asphalt033",
        cacheHit: false,
        normalConvention: "OpenGL",
        license: "CC0-1.0",
        outputDir: "assets/textures/ambientcg/Asphalt033",
        materialJsonPath: "assets/textures/ambientcg/Asphalt033/material.json",
        manifestUpdated: true,
        creditsUpdated: true,
      });

      const diskMaterial = AmbientCgMaterialManifestSchema.parse(
        JSON.parse(
          await readFile(path.join(projectDir, "assets/textures/ambientcg/Asphalt033/material.json"), "utf8"),
        ),
      );
      expect(diskMaterial.maps.color).toBe("Asphalt033_1K-PNG_Color.png");
      expect(diskMaterial.maps.normalGL).toBe("Asphalt033_1K-PNG_NormalGL.png");
      await expect(
        readFile(path.join(projectDir, "assets/textures/ambientcg/Asphalt033/Asphalt033_1K-PNG_NormalDX.png")),
      ).rejects.toHaveProperty("code", "ENOENT");

      const manifest = AssetsManifestSchema.parse(
        JSON.parse(await readFile(path.join(projectDir, "src/assets.manifest.json"), "utf8")),
      );
      const colorSlot = manifest.slots.find((s) => s.slotId === "ambientcg-asphalt033-color");
      expect(colorSlot).toMatchObject({
        adoptedHash: sha256Hex(colorPng),
        adoptedPath: "assets/textures/ambientcg/Asphalt033/Asphalt033_1K-PNG_Color.png",
        provenance: {
          source: "library-cc0",
          license: "CC0-1.0",
          provider: "ambientcg",
          sourceUrl: "https://ambientcg.com/a/Asphalt033",
        },
      });

      // 4. Second fetch into another assets/ subdir hits local cache (0 extra fetch calls)
      const callsBefore = ambientCgFetchSpy.mock.calls.length;
      const state2 = await host.getProjectState();
      const cached = await host.fetchAmbientCgPbr({
        ...ids,
        expectedRevision: 2,
        expectedCasVersion: state2.pointers.casVersion,
        turnToken: "acg-adopt-2",
        assetId: "Asphalt033",
        resolution: "1K",
        format: "PNG",
        outputDir: "assets/textures/track-asphalt",
        slotPrefix: "track-asphalt",
      });
      expect(cached.committed).toBe(true);
      expect(cached.assetResult?.cacheHit).toBe(true);
      expect(ambientCgFetchSpy.mock.calls.length).toBe(callsBefore);
    } finally {
      await host.closeProject();
    }
  });
});
