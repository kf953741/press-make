import { z } from "zod";
import {
  assertSafeRelativePosixPath,
  canonicalArtifactRoute,
  hexToBase32Digest,
  isValidBase32Digest,
  isValidSha256Hex,
} from "./codec.js";

export const ServingProfileSchema = z.enum([
  "standard-static",
  "cross-origin-isolated",
]);
export type ServingProfile = z.infer<typeof ServingProfileSchema>;

/**
 * Frozen HTTP response headers implied by each serving profile (v1).
 */
export const SERVING_PROFILE_HEADERS: Record<ServingProfile, Readonly<Record<string, string>>> = {
  "standard-static": {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  },
  "cross-origin-isolated": {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-resource-policy": "same-origin",
  },
};

const MIME_TYPE_RE =
  /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;\s*[a-z0-9._-]+=[a-z0-9._-]+)*$/;

const ARTIFACT_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ktx2": "image/ktx2",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".pck": "application/octet-stream",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".u8z": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Single authoritative MIME inference shared across all EngineAdapters and LocalCasStore
 * so builder manifests and sealed CAS manifests never drift on any file extension.
 */
export function inferArtifactContentType(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = relPath.slice(dot).toLowerCase();
  return ARTIFACT_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export const SafeNonNegativeIntSchema = z
  .number()
  .int()
  .nonnegative()
  .refine(Number.isSafeInteger, "Must be a safe integer");

export const ArtifactFileEntrySchema = z.object({
  path: z.string().min(1).superRefine((val, ctx) => {
    try {
      assertSafeRelativePosixPath(val);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid relative POSIX path",
      });
    }
  }),
  bytes: SafeNonNegativeIntSchema,
  sha256Hex: z.string().refine(isValidSha256Hex, "Must be 64-char lowercase SHA-256 hex"),
  contentType: z.string().regex(MIME_TYPE_RE, "Invalid normalized lowercase MIME type"),
});
export type ArtifactFileEntry = z.infer<typeof ArtifactFileEntrySchema>;

export const ArtifactManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    engineId: z.string().min(1),
    entry: z.string().min(1).superRefine((val, ctx) => {
      try {
        assertSafeRelativePosixPath(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : "Invalid entry path",
        });
      }
    }),
    servingProfile: ServingProfileSchema,
    files: z.array(ArtifactFileEntrySchema).min(1),
    totalBytes: SafeNonNegativeIntSchema,
  })
  .superRefine((manifest, ctx) => {
    const seenPaths = new Set<string>();
    const seenRoutes = new Set<string>();
    let sumBytes = 0;
    let hasEntry = false;

    for (const file of manifest.files) {
      if (seenPaths.has(file.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate file path in manifest: ${file.path}`,
        });
      }
      seenPaths.add(file.path);

      try {
        const route = canonicalArtifactRoute(file.path);
        const lowerRoute = route.toLowerCase();
        if (seenRoutes.has(lowerRoute)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Served route collision (case-insensitive): ${route}`,
          });
        }
        seenRoutes.add(lowerRoute);
      } catch {
        // Already reported by file.path superRefine
      }

      sumBytes += file.bytes;
      if (!Number.isSafeInteger(sumBytes)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Cumulative manifest byte count exceeds MAX_SAFE_INTEGER",
        });
        return;
      }
      if (file.path === manifest.entry) hasEntry = true;
    }

    if (!hasEntry) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Manifest entry "${manifest.entry}" is missing from files[]`,
      });
    }
    if (sumBytes !== manifest.totalBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `totalBytes (${manifest.totalBytes}) does not match sum of file bytes (${sumBytes})`,
      });
    }
  });
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

export const BuildErrorCodeSchema = z.enum([
  "SYNTAX_ERROR",
  "TYPE_ERROR",
  "BUNDLE_ERROR",
  "MISSING_ENTRY",
  "TIMEOUT",
  "CANCELLED",
  "ENGINE_MISSING",
  "SANDBOX_VIOLATION",
  "ASSET_INTEGRITY_ERROR",
  "UNKNOWN",
]);
export type BuildErrorCode = z.infer<typeof BuildErrorCodeSchema>;

export const BuildErrorSchema = z.object({
  code: BuildErrorCodeSchema,
  message: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  details: z.string().optional(),
  retryable: z.boolean(),
});
export type BuildError = z.infer<typeof BuildErrorSchema>;

export const BuiltArtifactSchema = z
  .object({
    manifest: ArtifactManifestSchema,
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    artifactDigestLabel: z.string().refine(isValidBase32Digest, "Invalid Base32 SHA-256 label"),
    outDir: z.string().min(1),
    durationMs: SafeNonNegativeIntSchema,
    bundleDurationMs: SafeNonNegativeIntSchema.optional(),
    warnings: z.array(z.string()),
    builtFromSourceRev: z.string().refine(isValidSha256Hex, "Invalid sourceRev SHA-256 hex").optional(),
  })
  .superRefine((artifact, ctx) => {
    try {
      const expectedLabel = hexToBase32Digest(artifact.artifactDigestHex);
      if (artifact.artifactDigestLabel !== expectedLabel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `artifactDigestLabel (${artifact.artifactDigestLabel}) does not match artifactDigestHex (${artifact.artifactDigestHex})`,
        });
      }
    } catch {
      // Handled by field refinements
    }
  });
export type BuiltArtifact = z.infer<typeof BuiltArtifactSchema>;

export interface RunLimits {
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
}

export const ValidationIssueSchema = z.object({
  severity: z.enum(["error", "warning"]),
  code: z.string().min(1),
  message: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const ValidationReportSchema = z.object({
  ok: z.boolean(),
  issues: z.array(ValidationIssueSchema),
  durationMs: SafeNonNegativeIntSchema,
});
export type ValidationReport = z.infer<typeof ValidationReportSchema>;
