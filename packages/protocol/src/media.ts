import { z } from "zod";
import { decodedBase64ByteLength, isValidSha256Hex } from "./codec.js";

const MAX_REFERENCE_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB

export const MediaReferenceImageSchema = z
  .object({
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    bytesBase64: z.string().min(1),
    role: z.enum(["style-reference", "concept-mockup", "character-sheet", "edit-source"]),
  })
  .strict()
  .superRefine((img, ctx) => {
    try {
      const byteLen = decodedBase64ByteLength(img.bytesBase64);
      if (byteLen === 0 || byteLen > MAX_REFERENCE_IMAGE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Reference image size (${byteLen}B) out of allowed bounds (1..${MAX_REFERENCE_IMAGE_BYTES}B)`,
        });
      }
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid Base64 reference image",
      });
    }
  });
export type MediaReferenceImage = z.infer<typeof MediaReferenceImageSchema>;

export const ImageGenerationRequestSchema = z
  .object({
    idempotencyKey: z.string().min(1),
    providerAccountId: z.string().min(1).default("default"),
    slotId: z.string().min(1),
    prompt: z.string().trim().min(1),
    aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4"]).default("1:1"),
    transparentBackground: z.boolean().default(false),
    references: z.array(MediaReferenceImageSchema).max(6).default([]),
  })
  .strict();
export type ImageGenerationRequest = z.infer<typeof ImageGenerationRequestSchema>;

export const MediaJobPollResultSchema = z
  .object({
    status: z.enum(["pending", "completed", "failed", "unknown_outcome"]),
    /** True ONLY when the provider explicitly guarantees the original job never ran / was not billed. */
    confirmedNotExecuted: z.boolean().optional(),
    providerJobId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
    contentHash: z.string().refine(isValidSha256Hex).optional(),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    errorMessage: z.string().optional(),
  })
  .strict();
export type MediaJobPollResult = z.infer<typeof MediaJobPollResultSchema>;

export interface MediaFetchedArtifact {
  bytes: Uint8Array;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  providerJobId?: string;
  costUsd?: number;
}

export type ImageGenerationOutcome =
  | {
      outcome: "completed";
      bytes: Uint8Array;
      mediaType: "image/png" | "image/jpeg" | "image/webp";
      width?: number;
      height?: number;
      provider: string;
      model: string;
      providerJobId?: string;
      costUsd?: number;
    }
  | {
      outcome: "pending";
      provider: string;
      model: string;
      providerJobId: string;
    }
  | {
      outcome: "failed";
      provider: string;
      model: string;
      retryable: boolean;
      errorMessage: string;
      providerJobId?: string;
    }
  | {
      outcome: "unknown_outcome";
      provider: string;
      model: string;
      errorMessage: string;
      providerJobId?: string;
    };

/**
 * Unified local MediaProvider contract (Stage 1: images; Stage 2+: audio/3D extensions).
 * Supports:
 * 1) Fast direct BYOK (Gemini / OpenAI / Seedream / OpenRouter),
 * 2) Local CLI fallback (e.g. Codex isolated image thread),
 * 3) Local/CC0 curated library reuse.
 *
 * Timeout/unknown-outcome recovery:
 * Callers MUST persist `requestFingerprint` before invoking `generateImage`, and when
 * `outcome === "unknown_outcome"`, MUST query `checkJobStatus` (by `providerJobId` or
 * `idempotencyKey`) before deciding whether retrying is safe without double-charging.
 */
export interface MediaProvider {
  readonly id: string;
  readonly displayName: string;
  readonly kind: "byok-http" | "local-cli" | "local-library";
  readonly guaranteesIdempotencyKeyDedup: boolean;
  isAvailable(): Promise<boolean>;
  generateImage(
    request: ImageGenerationRequest,
    signal?: AbortSignal,
  ): Promise<ImageGenerationOutcome>;
  checkJobStatus?(
    query: { providerAccountId: string; providerJobId?: string; idempotencyKey?: string },
    signal?: AbortSignal,
  ): Promise<MediaJobPollResult>;
  fetchJobArtifact?(
    query: { providerAccountId: string; providerJobId?: string; idempotencyKey?: string },
    signal?: AbortSignal,
  ): Promise<MediaFetchedArtifact>;
}
