import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { isValidSha256Hex } from "./codec.js";
import { StableObjectRefSchema } from "./creative.js";
import type { PlaytestProfile } from "./engine.js";

export const VerificationLevelSchema = z.enum([
  "gameplay_verified",
  "boot_smoke_only",
  "failed",
]);
export type VerificationLevel = z.infer<typeof VerificationLevelSchema>;

export const RenderModeSchema = z.enum(["hardware", "software", "unknown"]);
export type RenderMode = z.infer<typeof RenderModeSchema>;

export const ViewportIdSchema = z.enum(["desktop", "mobile"]);
export type ViewportId = z.infer<typeof ViewportIdSchema>;

export const RuntimeEnvironmentInfoSchema = z.object({
  browserName: z.string().min(1),
  browserVersion: z.string().min(1),
  gpuBackend: z.string().min(1),
  gpuVendor: z.string().optional(),
  gpuRenderer: z.string().optional(),
  renderMode: RenderModeSchema,
  webgl2Available: z.boolean(),
  viewportId: ViewportIdSchema,
  viewportWidth: z.number().int().positive(),
  viewportHeight: z.number().int().positive(),
});
export type RuntimeEnvironmentInfo = z.infer<typeof RuntimeEnvironmentInfoSchema>;

export const InputTraceStepSchema = z.discriminatedUnion("action", [
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("key_down"),
    key: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("key_up"),
    key: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("click_selector"),
    selector: z.string().min(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("pointer_tap"),
    xRatio: z.number().finite().min(0).max(1),
    yRatio: z.number().finite().min(0).max(1),
  }),
  z.object({
    tick: SafeNonNegativeIntSchema,
    action: z.literal("wait_ms"),
    durationMs: SafeNonNegativeIntSchema,
  }),
]);
export type InputTraceStep = z.infer<typeof InputTraceStepSchema>;

export const AssertionResultSchema = z.object({
  id: z.string().min(1),
  viewportId: ViewportIdSchema,
  name: z.string().min(1),
  mandatory: z.boolean(),
  passed: z.boolean(),
  message: z.string().optional(),
  screenshotPath: z.string().optional(),
  tick: SafeNonNegativeIntSchema.optional(),
});
export type AssertionResult = z.infer<typeof AssertionResultSchema>;

export const PlaytestEvidenceSchema = z
  .object({
    evidenceId: z.string().min(1),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    testSuiteVersion: z.string().min(1),
    seed: z.number().int().refine(Number.isSafeInteger),
    startSceneId: z.string().min(1),
    hookDetected: z.boolean(),
    smokePromotionAuthorized: z.boolean().default(false),
    verificationLevel: VerificationLevelSchema,
    promotable: z.boolean(),
    environments: z.array(RuntimeEnvironmentInfoSchema).min(1),
    assertions: z.array(AssertionResultSchema),
    contactSheetPaths: z.array(z.string()),
    tracePath: z.string().optional(),
    consoleErrors: z.array(z.string()),
    waivedConsoleErrors: z.array(z.string()).default([]),
    pageErrors: z.array(z.string()),
    durationMs: SafeNonNegativeIntSchema,
    createdAt: z.string().datetime(),
  })
  .superRefine((ev, ctx) => {
    const seenAssertions = new Set<string>();
    const seenViewports = new Set<string>();

    for (const env of ev.environments) {
      if (seenViewports.has(env.viewportId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate viewport in environments[]: ${env.viewportId}`,
        });
      }
      seenViewports.add(env.viewportId);
    }

    for (const a of ev.assertions) {
      const key = `${a.viewportId}:${a.id}`;
      if (seenAssertions.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate assertion key in evidence: ${key}`,
        });
      }
      seenAssertions.add(key);
    }

    if (ev.promotable) {
      if (ev.verificationLevel === "failed") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when verificationLevel is 'failed'",
        });
      }
      if (ev.verificationLevel === "boot_smoke_only" && !ev.smokePromotionAuthorized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "boot_smoke_only cannot be promotable without explicit smokePromotionAuthorized",
        });
      }
      if (ev.verificationLevel === "gameplay_verified" && !ev.hookDetected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "gameplay_verified requires hookDetected=true",
        });
      }
      if (ev.assertions.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true with empty assertions[]",
        });
      }
      if (ev.assertions.some((a) => a.mandatory && !a.passed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true when any mandatory assertion failed",
        });
      }
      if (ev.pageErrors.length > 0 || ev.consoleErrors.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "promotable cannot be true with pageErrors or unwaived consoleErrors",
        });
      }
    }
  });
export type PlaytestEvidence = z.infer<typeof PlaytestEvidenceSchema>;

export interface PromotionGateDecision {
  promotable: boolean;
  reasons: string[];
}

/**
 * Evaluates whether a console error message matches any trusted waiver pattern
 * from `PlaytestProfile.waivedConsolePatterns` (strict non-empty literal substring match).
 */
export function isConsoleErrorWaived(
  message: string,
  patterns?: readonly string[],
): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pat) => pat.length > 0 && message.includes(pat));
}

/**
 * Authoritative promotion gate evaluated against the trusted EngineAdapter PlaytestProfile
 * and mandatory candidate binding (`artifactDigestHex`, `testSuiteVersion`, `seed`, `startSceneId`).
 */
export function evaluatePromotionGate(
  evidence: PlaytestEvidence,
  profile: PlaytestProfile,
  expected: {
    artifactDigestHex: string;
    testSuiteVersion: string;
    seed: number;
    startSceneId: string;
  },
): PromotionGateDecision {
  const reasons: string[] = [];

  if (!expected.testSuiteVersion.trim()) {
    reasons.push("Expected testSuiteVersion must be non-empty");
  }
  if (!expected.startSceneId.trim()) {
    reasons.push("Expected startSceneId must be non-empty");
  }

  const parsed = PlaytestEvidenceSchema.safeParse(evidence);
  if (!parsed.success) {
    return {
      promotable: false,
      reasons: parsed.error.issues.map((i) => `Invalid evidence schema: ${i.message}`),
    };
  }
  const ev = parsed.data;

  if (ev.artifactDigestHex !== expected.artifactDigestHex) {
    reasons.push(
      `Artifact digest mismatch: evidence=${ev.artifactDigestHex}, expected=${expected.artifactDigestHex}`,
    );
  }
  if (ev.testSuiteVersion !== expected.testSuiteVersion) {
    reasons.push(
      `Test suite version mismatch: evidence=${ev.testSuiteVersion}, expected=${expected.testSuiteVersion}`,
    );
  }
  if (ev.seed !== expected.seed) {
    reasons.push(`Seed mismatch: evidence=${ev.seed}, expected=${expected.seed}`);
  }
  if (ev.startSceneId !== expected.startSceneId) {
    reasons.push(
      `Start scene mismatch: evidence=${ev.startSceneId}, expected=${expected.startSceneId}`,
    );
  }

  if (ev.pageErrors.length > 0) {
    reasons.push(`Uncaught pageErrors (${ev.pageErrors.length})`);
  }
  if (ev.consoleErrors.length > 0) {
    reasons.push(`Unwaived consoleErrors (${ev.consoleErrors.length})`);
  }
  for (const waived of ev.waivedConsoleErrors) {
    if (!isConsoleErrorWaived(waived, profile.waivedConsolePatterns)) {
      reasons.push(`Console error waiver not authorized by PlaytestProfile: ${waived.slice(0, 120)}`);
    }
  }

  if (ev.verificationLevel === "failed") {
    reasons.push("Verification level is failed");
  } else if (ev.verificationLevel === "boot_smoke_only") {
    if (!profile.allowSmokePromotion || !ev.smokePromotionAuthorized) {
      reasons.push("boot_smoke_only is not authorized by PlaytestProfile");
    }
  }

  if (profile.requiresPressMakeHook && !ev.hookDetected) {
    reasons.push("Profile requires window.__PRESSMAKE__ hook, which was not detected");
  }

  const envByViewport = new Map(ev.environments.map((e) => [e.viewportId, e]));
  const assertionByKey = new Map(ev.assertions.map((a) => [`${a.viewportId}:${a.id}`, a]));

  // Older evidence remains readable. New promotions require a listed frame associated
  // with each required viewport and cannot use the same frame to cover two viewports.
  const listedFrames = new Set(ev.contactSheetPaths.filter((frame) => /\.png$/i.test(frame.trim())));
  const frameOwners = new Map<string, Set<string>>();
  for (const assertion of ev.assertions) {
    const frame = assertion.screenshotPath;
    if (!frame || !listedFrames.has(frame)) continue;
    const owners = frameOwners.get(frame) ?? new Set<string>();
    owners.add(assertion.viewportId);
    frameOwners.set(frame, owners);
  }

  for (const vp of profile.viewports) {
    if (![...frameOwners.values()].some((owners) => owners.size === 1 && owners.has(vp.id))) {
      reasons.push(`Missing contact sheet frame for required viewport: ${vp.id}`);
    }
    const env = envByViewport.get(vp.id);
    if (!env) {
      reasons.push(`Missing required viewport environment: ${vp.id}`);
      continue;
    }
    if (env.viewportWidth !== vp.width || env.viewportHeight !== vp.height) {
      reasons.push(
        `Viewport "${vp.id}" dimensions mismatch: got ${env.viewportWidth}x${env.viewportHeight}, expected ${vp.width}x${vp.height}`,
      );
    }
    if (profile.requiresWebGL && !env.webgl2Available) {
      reasons.push(`WebGL2 unavailable on required viewport: ${vp.id}`);
    }
    for (const mandatoryId of profile.mandatoryAssertions) {
      const result = assertionByKey.get(`${vp.id}:${mandatoryId}`);
      if (!result) {
        reasons.push(`Missing mandatory assertion "${mandatoryId}" on viewport "${vp.id}"`);
      } else if (!result.passed) {
        reasons.push(
          `Failed mandatory assertion "${mandatoryId}" on viewport "${vp.id}"${result.message ? `: ${result.message}` : ""}`,
        );
      }
    }
  }

  if (reasons.length === 0 && !ev.promotable) {
    reasons.push("Evidence marked itself non-promotable");
  }

  return {
    promotable: reasons.length === 0 && ev.promotable,
    reasons,
  };
}

/**
 * Engine-agnostic diagnostic snapshot exposed optionally on `window.__PRESSMAKE__`.
 * Game-specific telemetry (e.g. Sunlit Cove rings/upgrades/2D speed) lives in `metrics`
 * validated by each game skeleton's own versioned schema, keeping `@pressmake/protocol` clean.
 */
export const GameSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  phase: z.enum(["menu", "playing", "upgrade", "cleared", "failed", "paused"]),
  sceneId: z.string().min(1),
  tick: SafeNonNegativeIntSchema,
  seed: z.number().int().refine(Number.isSafeInteger),
  metrics: z.record(z.union([z.number().finite(), z.string(), z.boolean()])),
  recentEvents: z.array(z.string()),
  objects: z.array(StableObjectRefSchema),
});
export type GameSnapshot = z.infer<typeof GameSnapshotSchema>;
