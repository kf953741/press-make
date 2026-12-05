import { z } from "zod";
import {
  BehaviorModuleContractSchema,
  type BehaviorModuleContractInput,
  type BuiltArtifact,
  type CompilationReceipt,
  type PlaytestEvidence,
  type RevisionRecord,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession } from "../host/types.js";
import type { CompilationReceiptCache } from "../session/compilation-receipt-cache.js";
import {
  CasVerificationEvidenceStore,
  createPlaywrightVerificationDriver,
  type BrowserActionBinding,
} from "./browser-verification-adapter.js";
import {
  createTransportBrowserVerificationDriver,
  type SharedBrowserVerificationTransport,
} from "./desktop-browser-transport.js";
import {
  buildFourLayerQualificationReport,
  type ExplicitRequirementEvidenceItem,
  type FourLayerQualificationReport,
} from "./qualification-report.js";
import {
  SharedVerificationSuiteSchema,
  VerificationMilestoneKindSchema,
  type VerificationMilestoneKind,
} from "./verification-contract.js";
import {
  VerificationScheduler,
  type VerificationContentIdentity,
  type VerificationSchedulerExecuteResult,
} from "./verification-scheduler.js";

export const VERIFICATION_SUITE_REL_PATH = "src/verification-suite.json";
export const SHARED_SHIP_ASSERTION_ID = "pressmake.shared-ship-verification";

const BrowserActionBindingSchema = z
  .object({
    key: z.string().trim().min(1).max(64).optional(),
    selector: z.string().trim().min(1).max(256).optional(),
    normalizedPoint: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]).optional(),
  })
  .strict();

export const DeclaredProjectVerificationContractSchema = z
  .object({
    schemaVersion: z.literal(1),
    suite: SharedVerificationSuiteSchema,
    seed: z.number().int().optional(),
    startSceneId: z.string().trim().min(1).max(128).optional(),
    requiresWebGL: z.boolean().optional(),
    requirementVersion: z.string().trim().min(1).max(128).optional(),
    bookmarksByMilestone: z
      .record(VerificationMilestoneKindSchema, z.record(z.string(), z.unknown()))
      .optional(),
    actionBindings: z.record(z.string().trim().min(1), BrowserActionBindingSchema).optional(),
    moduleContracts: z.array(BehaviorModuleContractSchema).optional(),
  })
  .strict();

export type DeclaredProjectVerificationContract = z.infer<
  typeof DeclaredProjectVerificationContractSchema
>;

export interface HostSharedVerificationResult {
  readonly declared: true;
  readonly revision: number;
  readonly sourceRev: string;
  readonly artifactDigestHex: string;
  readonly compilationReceipt: CompilationReceipt;
  readonly contentIdentity: VerificationContentIdentity;
  readonly schedulerResult: VerificationSchedulerExecuteResult;
  readonly qualificationReport: FourLayerQualificationReport;
  readonly evidenceStoreDir: string;
  readonly passed: boolean;
  readonly reasons: readonly string[];
}

export type HostSharedVerificationOutcome =
  | { readonly declared: false }
  | HostSharedVerificationResult;

export interface RunHostSharedVerificationInput {
  readonly ctx: OpenProjectSession;
  readonly revision: RevisionRecord;
  readonly compilationCache: CompilationReceiptCache;
  readonly loadVerifiedBuiltArtifact: (
    ctx: OpenProjectSession,
    rev: RevisionRecord,
  ) => Promise<BuiltArtifact>;
  readonly executablePath?: string;
  readonly headless?: boolean;
  readonly browserVerificationTransport?: SharedBrowserVerificationTransport;
  readonly signal?: AbortSignal;
}

async function resolveCompilationReceiptForSealedSource(
  ctx: OpenProjectSession,
  sourceRev: string,
  compilationCache: CompilationReceiptCache,
  signal?: AbortSignal,
): Promise<CompilationReceipt> {
  const limits = {
    timeoutMs: 60_000,
    maxOutputBytes: 64 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  };
  const staging = await ctx.store.createIsolatedStagingFromSourceRev(sourceRev, signal ? { signal } : undefined);
  try {
    const validated = await compilationCache.validateWithReceipt(
      ctx.engine,
      staging.stagingWorkspace,
      limits,
    );
    return validated.receipt;
  } finally {
    await staging.cleanup().catch(() => {});
  }
}

function collectExplicitRequirements(
  contract: DeclaredProjectVerificationContract,
): ExplicitRequirementEvidenceItem[] {
  const byId = new Map<string, ExplicitRequirementEvidenceItem>();
  for (const milestone of contract.suite.milestones) {
    if (!milestone.applicable) continue;
    for (const assertion of milestone.assertions) {
      if (!assertion.requirementId || byId.has(assertion.requirementId)) continue;
      byId.set(assertion.requirementId, {
        requirementId: assertion.requirementId,
        text: assertion.label,
        mustPreserve: true,
      });
    }
    for (const reqId of milestone.requirementIds) {
      if (byId.has(reqId)) continue;
      byId.set(reqId, {
        requirementId: reqId,
        text: `${milestone.label} (${reqId})`,
        mustPreserve: true,
      });
    }
  }
  return Array.from(byId.values());
}

/**
 * Production bridge mounting `VerificationScheduler` + `createPlaywrightVerificationDriver` +
 * `CasVerificationEvidenceStore` onto `StudioHost.runFullShipVerification`.
 *
 * - Traditional projects without `src/verification-suite.json` return `{ declared: false }`
 *   immediately so `StudioHost` seamlessly falls back to `PlaytestExecutor`.
 * - Projects declaring `src/verification-suite.json` run dual-viewport verification bound to a
 *   real `CompilationReceipt`, `requirementVersion`, and sealed `artifactDigest`, persist signed
 *   evidence in `<storeRoot>/evidence/verification/`, and compute an honest Four-Layer Qualification
 *   Report (`target_device_budget: "unverified_on_target_device"`, `human_preference: "unverified"`).
 */
export async function runHostSharedVerificationIfDeclared(
  input: RunHostSharedVerificationInput,
): Promise<HostSharedVerificationOutcome> {
  const { ctx, revision, compilationCache, signal } = input;
  const rawSuiteText = await ctx.store.readSourceFile(revision.sourceRev, VERIFICATION_SUITE_REL_PATH);
  if (rawSuiteText === null) {
    return { declared: false };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawSuiteText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in sealed ${VERIFICATION_SUITE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const contract = DeclaredProjectVerificationContractSchema.parse(parsedJson);
  if (contract.suite.projectId !== ctx.project.projectId) {
    throw new Error(
      `Declared verification suite projectId "${contract.suite.projectId}" does not match active project "${ctx.project.projectId}"`,
    );
  }

  const [artifact, compilationReceipt, rawConstraints] = await Promise.all([
    input.loadVerifiedBuiltArtifact(ctx, revision),
    resolveCompilationReceiptForSealedSource(ctx, revision.sourceRev, compilationCache, signal),
    ctx.store.readSourceFile(revision.sourceRev, "design-constraints.json"),
  ]);
  if (compilationReceipt.sourceRev !== revision.sourceRev ||
      artifact.artifactDigestHex !== revision.artifactDigestHex ||
      compilationReceipt.artifactDigestHex !== artifact.artifactDigestHex) {
    throw new Error("Shared ship verification compilation receipt does not match the sealed revision and artifact");
  }

  const requirementVersion =
    contract.requirementVersion ??
    (rawConstraints ? sha256Hex(rawConstraints) : revision.sourceRev);

  const contentIdentity: VerificationContentIdentity = {
    documentHash: compilationReceipt.inputIdentity.documentHash,
    codeHash: compilationReceipt.inputIdentity.codeHash,
    runtimePackVersion: compilationReceipt.inputIdentity.runtimePackVersion,
    assetSetHash: compilationReceipt.inputIdentity.assetSetHash,
    artifactDigest: artifact.artifactDigestHex,
    requirementVersion,
    compilationReceiptId: compilationReceipt.receiptId,
    sourceRev: revision.sourceRev,
  };

  const profile = ctx.engine.playtestProfile(ctx.project);
  const seed = contract.seed ?? profile.defaultSeed;
  const startSceneId = contract.startSceneId ?? profile.defaultSceneId;
  const requiresWebGL = contract.requiresWebGL ?? profile.requiresWebGL;

  const evidenceStore = new CasVerificationEvidenceStore({
    store: ctx.store,
    projectId: ctx.project.projectId,
  });
  const scheduler = new VerificationScheduler({ evidenceStore });

  const actionBindings: Record<string, BrowserActionBinding> | undefined = contract.actionBindings
    ? Object.fromEntries(
        Object.entries(contract.actionBindings).map(([k, v]) => [
          k,
          {
            ...(v.key !== undefined ? { key: v.key } : {}),
            ...(v.selector !== undefined ? { selector: v.selector } : {}),
            ...(v.normalizedPoint !== undefined ? { normalizedPoint: v.normalizedPoint } : {}),
          },
        ]),
      )
    : undefined;

  const bookmarksByMilestone: Partial<Record<VerificationMilestoneKind, Readonly<Record<string, unknown>>>> | undefined =
    contract.bookmarksByMilestone
      ? (contract.bookmarksByMilestone as Partial<Record<VerificationMilestoneKind, Readonly<Record<string, unknown>>>>)
      : undefined;

  const browserDriver = input.browserVerificationTransport
    ? createTransportBrowserVerificationDriver({
        transport: input.browserVerificationTransport,
        artifact,
        startSceneId,
        requiresWebGL,
        ...(profile.requireHardware3D === true ? { requireHardware3D: true } : {}),
        ...(bookmarksByMilestone ? { bookmarksByMilestone } : {}),
        ...(actionBindings ? { actionBindings } : {}),
      })
    : createPlaywrightVerificationDriver({
        artifact,
        startSceneId,
        requiresWebGL,
        ...(bookmarksByMilestone ? { bookmarksByMilestone } : {}),
        ...(actionBindings ? { actionBindings } : {}),
        ...(input.executablePath ? { executablePath: input.executablePath } : {}),
        ...(input.headless !== undefined ? { headless: input.headless } : {}),
      });

  const moduleContracts: readonly BehaviorModuleContractInput[] =
    contract.moduleContracts && contract.moduleContracts.length > 0
      ? contract.moduleContracts
      : [
          {
            id: `bundle.${ctx.project.engineId}`,
            version: compilationReceipt.inputIdentity.runtimePackVersion,
            stateSchemaVersion: 1,
            capabilityMode: "opaque_unknown",
            declaredCapabilities: ["browser.bundle"],
            declaredEditableProps: [],
            declaredParameters: [],
            conservativeReason:
              "Full ship verification runs against the sealed browser artifact in real dual-viewport Chromium",
          },
        ];
  const schedulerResult = await scheduler.executePlan({
    suite: contract.suite,
    contentIdentity,
    seed,
    planInput: {
      impactScopes: ["behavior_code"],
      moduleContracts,
      forceFullIntegration: true,
    },
    instantChecker: () => {
      const defects: string[] = [];
      if (!compilationReceipt.validation.ok) {
        const errors = compilationReceipt.validation.issues
          .filter((issue) => issue.severity === "error")
          .slice(0, 5)
          .map((issue) => issue.message);
        defects.push(
          errors.length > 0
            ? `Compilation validation failed: ${errors.join("; ")}`
            : "Compilation validation failed",
        );
      }
      if (!artifact.manifest.entry) {
        defects.push("Sealed artifact manifest missing entry file");
      }
      return {
        ok: defects.length === 0,
        hardDefects: defects,
      };
    },
    browserDriver,
    runDeferredBrowserTasks: true,
    ...(signal ? { signal } : {}),
  });

  const browserEvidence = schedulerResult.browserEvidence;
  const hardDefects: string[] = [];
  if (!compilationReceipt.validation.ok) {
    hardDefects.push("CompilationReceipt validation did not pass");
  }
  const missingAssetCount = (browserEvidence?.hardDefects ?? []).filter((d) =>
    d.toLowerCase().includes("missing asset"),
  ).length;
  const offlineViolation = (browserEvidence?.hardDefects ?? []).some((d) =>
    d.toLowerCase().includes("offline") || d.toLowerCase().includes("egress"),
  );
  const applicableMilestones = contract.suite.milestones
    .filter((m) => m.applicable)
    .map((m) => m.milestone);

  const qualificationReport = buildFourLayerQualificationReport({
    projectId: ctx.project.projectId,
    checkpointId: `rev-${revision.revision}`,
    contentIdentity,
    engineering: {
      buildSucceeded: compilationReceipt.validation.ok,
      assetIntegrityOk: missingAssetCount === 0,
      offlineCompliant: !offlineViolation,
      ...(hardDefects.length > 0 ? { hardDefects } : {}),
      evidenceRecords: schedulerResult.allEvidence,
    },
    explicitRequirements: {
      requirements: collectExplicitRequirements(contract),
      evidenceRecords: schedulerResult.allEvidence,
      applicableMilestones,
    },
    targetDeviceBudget: {
      measurements: [],
    },
    humanPreference: null,
  });

  const reasons: string[] = [];
  if (!schedulerResult.passed) {
    for (const cov of schedulerResult.missingCoverage) {
      reasons.push(`shared_verification: ${cov}`);
    }
    for (const m of browserEvidence?.milestoneResults ?? []) {
      if (m.status === "failed") {
        const failedIds = (browserEvidence?.assertionResults ?? [])
          .filter((a) => a.milestone === m.milestone && !a.passed)
          .map((a) => `${a.assertionId}: ${a.message}`);
        reasons.push(
          `shared_verification[${m.milestone}]: ${failedIds.join("; ") || m.label}`,
        );
      }
    }
    if (reasons.length === 0) {
      reasons.push("shared_verification: VerificationScheduler did not pass");
    }
  }

  return {
    declared: true,
    revision: revision.revision,
    sourceRev: revision.sourceRev,
    artifactDigestHex: artifact.artifactDigestHex,
    compilationReceipt,
    contentIdentity,
    schedulerResult,
    qualificationReport,
    evidenceStoreDir: evidenceStore.verificationDir,
    passed: schedulerResult.passed && compilationReceipt.validation.ok,
    reasons,
  };
}

export async function hasVerifiedSharedShipEvidence(
  ctx: OpenProjectSession,
  revision: RevisionRecord,
  evidence: PlaytestEvidence | null,
): Promise<boolean> {
  const raw = await ctx.store.readSourceFile(revision.sourceRev, VERIFICATION_SUITE_REL_PATH);
  if (raw === null) return true;
  const assertion = evidence?.assertions.find((item) => item.id === SHARED_SHIP_ASSERTION_ID);
  if (!assertion?.passed || !assertion.message || evidence?.verificationLevel !== "gameplay_verified") return false;
  const store = new CasVerificationEvidenceStore({ store: ctx.store, projectId: ctx.project.projectId });
  const verified = await store.loadAndVerifyEvidence(assertion.message);
  const record = verified.evidence;
  const isRealBrowserDriver =
    record?.driverKind === "browser_playwright" || record?.driverKind === "browser_electron";
  return Boolean(verified.valid && record?.passed && isRealBrowserDriver &&
    record.keyInput.artifactDigest === revision.artifactDigestHex && record.keyInput.sourceRev === revision.sourceRev &&
    record.keyInput.compilationReceiptId);
}
