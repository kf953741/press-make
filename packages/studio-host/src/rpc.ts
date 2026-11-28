import { z } from "zod";
import { SafeNonNegativeIntSchema } from "@pressmake/protocol";

const TuningValueSchema = z.union([z.number().finite(), z.boolean()]);

export const CreateProjectRequestSchema = z
  .object({
    targetDir: z.string().min(1).max(1024),
    name: z.string().trim().min(1).max(80),
    skeletonId: z.string().trim().min(1).max(64).default("sunlit-cove"),
    autoBootstrapV1: z.boolean().default(true),
  })
  .strict();
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const OpenProjectRequestSchema = z
  .object({
    projectDir: z.string().min(1).max(1024),
    autoBootstrapV1: z.boolean().default(false),
  })
  .strict();
export type OpenProjectRequest = z.infer<typeof OpenProjectRequestSchema>;

export const StartPreviewRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    revision: z.number().int().positive().optional(),
    frameAncestorsOrigin: z.string().min(1).max(256),
    seed: z.number().int().optional(),
    sceneId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type StartPreviewRequest = z.infer<typeof StartPreviewRequestSchema>;

export const SubmitTuningSaveRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    tuningPatch: z
      .record(z.string().min(1).max(80), TuningValueSchema)
      .refine((v) => Object.keys(v).length > 0, "tuningPatch must be non-empty"),
  })
  .strict();
export type SubmitTuningSaveRequest = z.infer<typeof SubmitTuningSaveRequestSchema>;

export const SubmitRollbackRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    targetRevision: z.number().int().positive(),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
  })
  .strict();
export type SubmitRollbackRequest = z.infer<typeof SubmitRollbackRequestSchema>;

export const ImportLocalAssetRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    slotId: z.string().min(1).max(128),
    sourceFilePath: z.string().min(1).max(1024),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
  })
  .strict();
export type ImportLocalAssetRequest = z.infer<typeof ImportLocalAssetRequestSchema>;

export const GetRevisionEvidenceRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    revision: z.number().int().positive(),
  })
  .strict();
export type GetRevisionEvidenceRequest = z.infer<typeof GetRevisionEvidenceRequestSchema>;

export const ExportRevisionZipRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    revision: z.number().int().positive(),
    outZipPath: z.string().min(1).max(1024),
  })
  .strict();
export type ExportRevisionZipRequest = z.infer<typeof ExportRevisionZipRequestSchema>;

export const SetProviderSecretRequestSchema = z
  .object({
    providerId: z.string().min(1).max(64),
    secret: z.string().min(1).max(4096),
  })
  .strict();
export type SetProviderSecretRequest = z.infer<typeof SetProviderSecretRequestSchema>;

export const DeleteProviderSecretRequestSchema = z
  .object({
    providerId: z.string().min(1).max(64),
  })
  .strict();
export type DeleteProviderSecretRequest = z.infer<typeof DeleteProviderSecretRequestSchema>;
