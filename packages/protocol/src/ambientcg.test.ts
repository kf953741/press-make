import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AmbientCgMaterialManifestSchema,
  AssetProvenanceSchema,
  AssetsManifestSchema,
  FetchPbrMaterialInputSchema,
  SearchPbrMaterialsInputSchema,
  assertSafeAmbientCgOutputDir,
} from "./index.js";

function sha256(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

describe("ambientcg protocol schemas & manifest provenance", () => {
  it("validates search_pbr_materials inputs and rejects out-of-range or unknown fields", () => {
    expect(
      SearchPbrMaterialsInputSchema.parse({
        query: "asphalt road",
        type: "material",
        sort: "popular",
        limit: 10,
        offset: 0,
      }),
    ).toEqual({
      query: "asphalt road",
      type: "material",
      sort: "popular",
      limit: 10,
      offset: 0,
    });

    expect(SearchPbrMaterialsInputSchema.parse({ ids: ["Asphalt033", "EveningSkyHDRI049B"] })).toEqual({
      ids: ["Asphalt033", "EveningSkyHDRI049B"],
    });

    expect(SearchPbrMaterialsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(SearchPbrMaterialsInputSchema.safeParse({ limit: 21 }).success).toBe(false);
    expect(SearchPbrMaterialsInputSchema.safeParse({ type: "video" }).success).toBe(false);
    expect(SearchPbrMaterialsInputSchema.safeParse({ ids: ["../evil"] }).success).toBe(false);
    expect(SearchPbrMaterialsInputSchema.safeParse({ query: "wood", extra: true }).success).toBe(false);
  });

  it("validates fetch_pbr_material inputs and locks outputDir strictly under assets/", () => {
    expect(
      FetchPbrMaterialInputSchema.parse({
        assetId: "Asphalt033",
        resolution: "1K",
        format: "JPG",
        outputDir: "assets/textures/ambientcg/Asphalt033",
        updateManifest: true,
        writeCredits: true,
        slotPrefix: "road-asphalt",
      }),
    ).toMatchObject({
      assetId: "Asphalt033",
      resolution: "1K",
      format: "JPG",
      outputDir: "assets/textures/ambientcg/Asphalt033",
    });

    expect(assertSafeAmbientCgOutputDir("assets/textures/ambientcg/Asphalt033/")).toBe(
      "assets/textures/ambientcg/Asphalt033",
    );
    expect(() => assertSafeAmbientCgOutputDir("src/textures")).toThrow(/inside assets\//i);
    expect(() => assertSafeAmbientCgOutputDir("assets/../src/textures")).toThrow();
    expect(() => assertSafeAmbientCgOutputDir("/etc/passwd")).toThrow();

    expect(FetchPbrMaterialInputSchema.safeParse({ assetId: "Asphalt033", resolution: "4K" }).success).toBe(false);
    expect(FetchPbrMaterialInputSchema.safeParse({ assetId: "Asphalt033", format: "TIFF" }).success).toBe(false);
    expect(FetchPbrMaterialInputSchema.safeParse({ assetId: "../bad" }).success).toBe(false);
    expect(FetchPbrMaterialInputSchema.safeParse({ assetId: "Asphalt033", outputDir: "src/foo" }).success).toBe(false);
  });

  it("validates AmbientCgMaterialManifestSchema and AssetProvenanceSchema.sourceUrl", () => {
    const colorHash = sha256("color");
    const normalHash = sha256("normal");
    const manifest = AmbientCgMaterialManifestSchema.parse({
      schemaVersion: 1,
      provider: "ambientcg",
      assetId: "Asphalt033",
      title: "Asphalt 033",
      type: "material",
      resolution: "1K",
      format: "JPG",
      normalConvention: "OpenGL",
      maps: {
        color: "Asphalt033_1K-JPG_Color.jpg",
        normalGL: "Asphalt033_1K-JPG_NormalGL.jpg",
      },
      sha256s: {
        color: colorHash,
        normalGL: normalHash,
      },
      dimensions: {
        color: { width: 1024, height: 1024 },
        normalGL: { width: 1024, height: 1024 },
      },
      license: "CC0-1.0",
      sourceUrl: "https://ambientcg.com/a/Asphalt033",
      fetchedAt: "2026-12-11T00:00:00.000Z",
    });
    expect(manifest.normalConvention).toBe("OpenGL");

    // Mismatched sha256s/maps rejected
    expect(
      AmbientCgMaterialManifestSchema.safeParse({
        ...manifest,
        sha256s: { color: colorHash },
      }).success,
    ).toBe(false);

    // AssetProvenanceSchema accepts CC0 ambientCG sourceUrl and rejects non-http(s) URLs
    const prov = AssetProvenanceSchema.parse({
      source: "library-cc0",
      license: "CC0-1.0",
      provider: "ambientcg",
      sourceUrl: "https://ambientcg.com/a/Asphalt033",
      referenceHash: colorHash,
    });
    expect(prov.sourceUrl).toBe("https://ambientcg.com/a/Asphalt033");
    expect(
      AssetProvenanceSchema.safeParse({
        source: "library-cc0",
        license: "CC0-1.0",
        sourceUrl: "file:///etc/passwd",
      }).success,
    ).toBe(false);

    // Round-trips cleanly inside AssetsManifestSchema
    const assetsManifest = AssetsManifestSchema.parse({
      schemaVersion: 1,
      slots: [
        {
          slotId: "ambientcg-asphalt033-color",
          kind: "background",
          label: "Asphalt 033 (color, 1K)",
          adoptedHash: colorHash,
          adoptedPath: "assets/textures/ambientcg/Asphalt033/Asphalt033_1K-JPG_Color.jpg",
          expectedWidth: 1024,
          expectedHeight: 1024,
          provenance: prov,
        },
      ],
    });
    expect(assetsManifest.slots[0]?.provenance.sourceUrl).toBe("https://ambientcg.com/a/Asphalt033");
  });
});
