import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { MediaOperationIdSchema } from "./media.js";
import { UiSkinOutputsSchema } from "./ui-skin.js";

export const UiSkinInsetsSchema = z
  .object({
    top: SafeNonNegativeIntSchema.refine((value) => value > 0),
    right: SafeNonNegativeIntSchema.refine((value) => value > 0),
    bottom: SafeNonNegativeIntSchema.refine((value) => value > 0),
    left: SafeNonNegativeIntSchema.refine((value) => value > 0),
  })
  .strict();

export const UiSkinGenerationInputSchema = z.object({
  themePrompt: z.string().trim().min(1).refine(
    (prompt) => prompt.length <= 8000 && [...prompt].length <= 4000 && !/[\uD800-\uDFFF]/u.test(prompt),
    "UI skin theme prompt must contain at most 4,000 Unicode characters",
  ),
  palette: z.string().trim().max(400).optional(),
  motif: z.string().trim().max(120).optional(),
  providerId: z.string().trim().min(1).max(64).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
  ...UiSkinOutputsSchema.shape,
  dpr: z.number().finite().min(1).max(4).optional(),
  insets: UiSkinInsetsSchema.optional(),
  edgeMode: z.enum(["stretch", "repeat", "round"]).optional(),
});

const projectSession = {
  projectId: z.string().min(1).max(128),
  projectSessionId: z.string().uuid(),
};

export const ProduceUiSkinRequestSchema = z.union([
  z
    .object({
      ...projectSession,
      action: z.enum(["preview", "generate_and_adopt"]).default("preview"),
      ...UiSkinGenerationInputSchema.shape,
      idempotencyKey: MediaOperationIdSchema.optional(),
      expectedRevision: SafeNonNegativeIntSchema,
      expectedCasVersion: SafeNonNegativeIntSchema,
      promoteToRevision: z.boolean().optional(),
      turnToken: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      ...projectSession,
      action: z.literal("adopt"),
      previewCandidateId: z.string().min(1).max(128),
      expectedRevision: SafeNonNegativeIntSchema,
      expectedCasVersion: SafeNonNegativeIntSchema,
      promoteToRevision: z.boolean().optional(),
      turnToken: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      ...projectSession,
      action: z.literal("discard"),
      previewCandidateId: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      ...projectSession,
      action: z.literal("rollback"),
      candidateId: z.string().min(1).max(128).optional(),
      targetRevision: SafeNonNegativeIntSchema.refine((revision) => revision > 0).optional(),
      expectedRevision: SafeNonNegativeIntSchema,
      expectedCasVersion: SafeNonNegativeIntSchema,
      turnToken: z.string().min(1).max(128).optional(),
    })
    .strict(),
]);
export type ProduceUiSkinRequest = z.infer<typeof ProduceUiSkinRequestSchema>;
