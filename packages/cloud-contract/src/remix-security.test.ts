import { describe, expect, it } from "vitest";
import {
  CLOUD_API_ROUTES,
  buildPortalProjectUrl,
  inferAllowedRemixContentType,
  isAllowedRemixContentTypeForPath,
  isAllowedRemixFileExtension,
  resolveRemixImportPathSegments,
  validateRemixBundleManifest,
  validateSafeRemixRelativePath,
} from "./index.js";

const SAMPLE_RELEASE_ID = "k9m4p2x7q3n8v5r1";
const SAMPLE_SHA_A = "a".repeat(64);
const SAMPLE_SHA_B = "b".repeat(64);
const SAMPLE_SHA_C = "c".repeat(64);

describe("Cloud Remix security allowlist for custom src/vfx/*.vfx.json recipes", () => {
  it("allows safe declarative src/vfx/*.vfx.json recipe paths with application/json MIME in Remix manifests", () => {
    const vfxPaths = [
      "src/vfx/azure-dragon-slash.vfx.json",
      "src/vfx/sakura-cyclone.vfx.json",
      "src/vfx/cyber-plasma-nova.vfx.json",
    ] as const;

    for (const relPath of vfxPaths) {
      expect(isAllowedRemixFileExtension(relPath), relPath).toBe(true);
      expect(inferAllowedRemixContentType(relPath), relPath).toEqual({
        ok: true,
        value: {
          extension: ".json",
          contentType: "application/json; charset=utf-8",
        },
      });
      expect(isAllowedRemixContentTypeForPath(relPath, "application/json"), relPath).toBe(true);
      expect(isAllowedRemixContentTypeForPath(relPath, "application/json; charset=utf-8"), relPath).toBe(true);
      expect(isAllowedRemixContentTypeForPath(relPath, "text/javascript"), relPath).toBe(false);
      expect(validateSafeRemixRelativePath(relPath), relPath).toEqual({ ok: true, value: relPath });
      expect(resolveRemixImportPathSegments(relPath), relPath).toEqual({
        ok: true,
        value: relPath.split("/"),
      });
    }

    const manifest = validateRemixBundleManifest({
      schemaVersion: 1,
      sourceReleaseId: SAMPLE_RELEASE_ID,
      sourceTitle: "Wuxia Dragon Arena",
      sourceDescription: "3D action arena with custom .vfx.json recipes",
      sourceTags: ["3D", "Wuxia"],
      sourceEngineId: "three-3d",
      sourceServingProfile: "standard-static",
      sourceAuthor: { id: "usr_1", handle: "lin", displayName: "Lin" },
      sourcePlayUrl: buildPortalProjectUrl("wuxia-dragon-arena"),
      sourceProjectSlug: "wuxia-dragon-arena",
      sourceProjectUrl: buildPortalProjectUrl("wuxia-dragon-arena"),
      sourcePublishedAt: "2026-12-07T12:00:00.000Z",
      entry: "index.html",
      artifactDigestHex: SAMPLE_SHA_A,
      fileCount: 3,
      totalBytes: 512 + 2048 + 1480,
      files: [
        {
          path: "index.html",
          bytes: 512,
          sha256Hex: SAMPLE_SHA_A,
          contentType: "text/html; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "index.html"),
        },
        {
          path: "assets/main.js",
          bytes: 2048,
          sha256Hex: SAMPLE_SHA_B,
          contentType: "text/javascript; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "assets/main.js"),
        },
        {
          path: "src/vfx/azure-dragon-slash.vfx.json",
          bytes: 1480,
          sha256Hex: SAMPLE_SHA_C,
          contentType: "application/json; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(
            SAMPLE_RELEASE_ID,
            "src/vfx/azure-dragon-slash.vfx.json",
          ),
        },
      ],
    });
    expect(manifest.ok).toBe(true);
  });

  it("blocks traversal, dotfiles, secrets, and disallowed extensions masquerading near src/vfx/", () => {
    for (const unsafe of [
      "../azure-dragon-slash.vfx.json",
      "src/vfx/../../escape.vfx.json",
      "src\\vfx\\slash.vfx.json",
      "src/vfx/%2e%2e/slash.vfx.json",
      "src/vfx/package.json",
      "src/vfx/CON.vfx.json",
    ]) {
      expect(validateSafeRemixRelativePath(unsafe), unsafe).toMatchObject({
        ok: false,
        error: { code: "PATH_UNSAFE" },
      });
    }

    for (const secret of [
      ".pressmake/vfx/slash.vfx.json",
      "src/vfx/.hidden.vfx.json",
      "src/vfx/credentials.json",
    ]) {
      expect(validateSafeRemixRelativePath(secret), secret).toMatchObject({
        ok: false,
        error: { code: "SECRET_FILE_BLOCKED" },
      });
    }

    for (const badExt of ["src/vfx/shader.glsl", "src/vfx/fx.wasm", "src/vfx/run.sh"]) {
      expect(validateSafeRemixRelativePath(badExt), badExt).toMatchObject({
        ok: false,
        error: { code: "EXTENSION_NOT_ALLOWED" },
      });
    }
  });
});
