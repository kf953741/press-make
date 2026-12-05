import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { sealVerificationEvidence } from "./evidence-auth.js";
import {
  canonicalJson,
  resolveSessionVerificationPolicy,
  type BehaviorModuleContractInput,
  type CapabilityDomain,
  type EditImpactScope,
  type ModuleVerificationPolicy,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type {
  RuntimeBehaviorModuleContract,
  RuntimeReplayBookmark,
  RuntimeSession,
} from "@pressmake/three-runtime/runtime-session";
import {
  VERIFICATION_MILESTONE_KINDS,
  SharedVerificationSuiteSchema,
  VerificationEvidenceRecordSchema,
  VerificationEnvironmentProfileSchema,
  computeActionTraceHash,
  computeEvidenceDigest,
  computeVerificationCacheKey,
  evaluateSharedMilestoneAssertions,
  verifyEvidenceIntegrity,
  type SharedVerificationSuite,
  type VerificationAssertionResult,
  type VerificationCacheKeyInput,
  type VerificationDriver,
  type VerificationEnvironmentProfile,
  type VerificationEvidenceRecord,
  type VerificationMilestoneKind,
  type VerificationMilestoneObservation,
  type VerificationMilestoneResult,
  type VerificationMilestoneSpec,
  type VerificationTaskScope,
} from "./verification-contract.js";

export type VerificationRoutingMode =
  | "fast_controlled_replay"
  | "controlled_asset_contract"
  | "full_integration"
  | "conservative_full_integration";

export type ScheduledVerificationTaskKind =
  | "instant_schema_and_range"
  | "simulation_bookmark_replay"
  | "background_browser_integration"
  | "full_browser_integration";

export interface ScheduledVerificationTask {
  readonly taskKind: ScheduledVerificationTaskKind;
  readonly taskScope: VerificationTaskScope;
  readonly blocking: boolean;
  readonly milestones: readonly VerificationMilestoneKind[];
  readonly reason: string;
}

export interface VerificationSchedulePlanInput {
  readonly impactScopes: readonly EditImpactScope[];
  readonly moduleContracts: readonly (BehaviorModuleContractInput | RuntimeBehaviorModuleContract)[];
  readonly changedDomains?: readonly CapabilityDomain[];
  readonly affectedMilestones?: readonly VerificationMilestoneKind[];
  readonly forceFullIntegration?: boolean;
}

export interface VerificationSchedulePlan {
  readonly routingMode: VerificationRoutingMode;
  readonly verificationPolicy: ModuleVerificationPolicy;
  readonly simulationReplayTrusted: boolean;
  readonly requiresFullBrowserIntegration: boolean;
  readonly browserIntegrationDeferred: boolean;
  readonly tasks: readonly ScheduledVerificationTask[];
  readonly reasons: readonly string[];
}

export interface VerificationContentIdentity {
  readonly documentHash: string;
  readonly codeHash: string;
  readonly runtimePackVersion: string;
  readonly assetSetHash: string;
  readonly artifactDigest?: string | undefined;
  readonly requirementVersion?: string | undefined;
  readonly compilationReceiptId?: string | undefined;
  readonly sourceRev?: string | undefined;
}

export interface InstantSchemaCheckResult {
  readonly ok: boolean;
  readonly hardDefects: readonly string[];
  readonly missingAssets?: readonly string[];
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface VerificationSchedulerExecuteInput {
  readonly suite: SharedVerificationSuite;
  readonly contentIdentity: VerificationContentIdentity;
  readonly seed: number;
  readonly planInput: VerificationSchedulePlanInput;
  readonly bookmarkDigest?: string;
  readonly instantChecker?: () => Promise<InstantSchemaCheckResult> | InstantSchemaCheckResult;
  readonly simulationDriver?: VerificationDriver;
  readonly browserDriver?: VerificationDriver;
  readonly runDeferredBrowserTasks?: boolean;
  readonly signal?: AbortSignal;
}

export interface VerificationSchedulerExecuteResult {
  readonly plan: VerificationSchedulePlan;
  readonly instantCheck: InstantSchemaCheckResult;
  readonly simulationEvidence: VerificationEvidenceRecord | null;
  readonly browserEvidence: VerificationEvidenceRecord | null;
  readonly allEvidence: readonly VerificationEvidenceRecord[];
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly passed: boolean;
  readonly missingCoverage: readonly string[];
}

export interface VerificationCacheStats {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly rejectedTampered: number;
}

export interface VerificationEvidencePersistenceAdapter {
  saveEvidence(
    record: VerificationEvidenceRecord,
    metadata?: { readonly driverVersion?: string },
  ): Promise<unknown>;
  loadVerifiedByCacheKey(
    cacheKey: string,
  ): Promise<{ readonly valid: boolean; readonly evidence?: VerificationEvidenceRecord; readonly reason?: string }>;
}

export interface VerificationSchedulerOptions {
  readonly maxCacheEntries?: number;
  readonly evidenceStore?: VerificationEvidencePersistenceAdapter;
}

const DEFAULT_CONTROLLED_REPLAY_MILESTONES: readonly VerificationMilestoneKind[] = [
  "first_impression",
  "core_action",
  "success",
];

function uniqueMilestones(
  list: readonly VerificationMilestoneKind[] | undefined,
  fallback: readonly VerificationMilestoneKind[],
): readonly VerificationMilestoneKind[] {
  const source = list && list.length > 0 ? list : fallback;
  return Array.from(new Set(source));
}

function selectSuiteMilestones(
  suite: SharedVerificationSuite,
  requested: readonly VerificationMilestoneKind[],
): readonly VerificationMilestoneSpec[] {
  const wanted = new Set(requested);
  return suite.milestones.filter((m) => wanted.has(m.milestone));
}

function buildEvidenceRecord(params: {
  readonly cacheKey: string;
  readonly keyInput: VerificationCacheKeyInput;
  readonly taskScope: VerificationTaskScope;
  readonly driverKind: VerificationEvidenceRecord["driverKind"];
  readonly milestoneResults: readonly VerificationMilestoneResult[];
  readonly extraHardDefects?: readonly string[];
  readonly missingCoverage: readonly string[];
  readonly durationMs: number;
}): VerificationEvidenceRecord {
  const assertionResults: VerificationAssertionResult[] = params.milestoneResults.flatMap(
    (m) => m.assertionResults,
  );
  const hardDefects = [
    ...(params.extraHardDefects ?? []),
    ...params.milestoneResults.flatMap((m) => m.hardDefects),
  ];
  const passed =
    hardDefects.length === 0 &&
    params.milestoneResults.some((m) => m.status === "passed" && m.assertionResults.some((a) => a.severity !== "diagnostic")) &&
    params.milestoneResults.every((m) => m.status === "passed" || m.status === "not_applicable") &&
    assertionResults.filter((a) => a.severity !== "diagnostic").every((a) => a.passed);
  const createdAt = new Date().toISOString();
  const evidenceId = sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      cacheKey: params.cacheKey,
      taskScope: params.taskScope,
      driverKind: params.driverKind,
      milestoneResults: params.milestoneResults,
      hardDefects,
      missingCoverage: params.missingCoverage,
      passed,
      createdAt,
    }),
  );
  const base = {
    schemaVersion: 1 as const,
    evidenceId,
    cacheKey: params.cacheKey,
    keyInput: structuredClone(params.keyInput),
    taskScope: params.taskScope,
    driverKind: params.driverKind,
    milestoneResults: structuredClone([...params.milestoneResults]),
    assertionResults: structuredClone(assertionResults),
    hardDefects: [...hardDefects],
    missingCoverage: [...params.missingCoverage],
    passed,
    createdAt,
  };
  const evidenceDigest = computeEvidenceDigest(base);
  return VerificationEvidenceRecordSchema.parse({
    ...base,
    reusedFromCache: false,
    durationMs: Math.max(0, Number(params.durationMs.toFixed(3))),
    evidenceDigest,
    evidenceSeal: sealVerificationEvidence(evidenceDigest),
  });
}

/**
 * Shared VerificationScheduler (Phase 3 / ADR-004).
 *
 * - Routes verification intensity strictly from `EditCommand.impactScope` and `BehaviorModule.capabilityMode`:
 *   * Controlled declarative edits (`declared_param`, `object_prop`) -> instant schema/range check + fixed-bookmark pure simulation fast replay;
 *   * Controlled `asset_slot` edits -> instant contract check + simulation replay + background browser check;
 *   * `behavior_code`, `unknown`, or ANY `opaque_unknown` module -> conservative full integration verification (never trusts simulation shortcut alone).
 * - Content-addressed evidence cache binds ALL 8 ADR-004 dimensions (`documentHash`, `codeHash`, `runtimePackVersion`,
 *   `assetSetHash`, `testVersion`, `seed`, `actionTraceHash`, `environmentProfile`) plus `taskScope` & `milestones`.
 */
export class VerificationScheduler {
  private readonly maxCacheEntries: number;
  private readonly evidenceStore: VerificationEvidencePersistenceAdapter | undefined;
  private readonly cache = new Map<string, VerificationEvidenceRecord>();
  private readonly inFlight = new Map<string, Promise<VerificationEvidenceRecord>>();
  private hits = 0;
  private misses = 0;
  private rejectedTampered = 0;

  constructor(options?: VerificationSchedulerOptions) {
    this.maxCacheEntries = Math.max(8, options?.maxCacheEntries ?? 128);
    this.evidenceStore = options?.evidenceStore;
  }

  getCacheStats(): VerificationCacheStats {
    return {
      entries: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      rejectedTampered: this.rejectedTampered,
    };
  }

  /**
   * Read-only lookup into the content-addressed evidence cache.
   * Re-verifies cryptographic integrity before returning a deep clone.
   */
  getCachedEvidence(cacheKey: string): VerificationEvidenceRecord | null {
    const stored = this.cache.get(cacheKey);
    if (!stored) return null;
    const integrity = verifyEvidenceIntegrity(stored);
    if (!integrity.valid) {
      this.cache.delete(cacheKey);
      this.rejectedTampered += 1;
      return null;
    }
    return structuredClone(stored);
  }

  /**
   * Reuse an immutable record authenticated by this host process.
   */
  putVerifiedEvidence(record: VerificationEvidenceRecord): boolean {
    const integrity = verifyEvidenceIntegrity(record);
    if (!integrity.valid) {
      this.rejectedTampered += 1;
      return false;
    }
    this.storeCacheEntry(record.cacheKey, record);
    return true;
  }

  private storeCacheEntry(cacheKey: string, record: VerificationEvidenceRecord): void {
    this.cache.set(cacheKey, structuredClone(record));
    while (this.cache.size > this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }
  }

  planTasks(input: VerificationSchedulePlanInput): VerificationSchedulePlan {
    const verificationPolicy = resolveSessionVerificationPolicy(
      input.moduleContracts as readonly Parameters<typeof resolveSessionVerificationPolicy>[0][number][],
    );
    const scopes = new Set(input.impactScopes);
    const reasons: string[] = [...verificationPolicy.reasons];

    // 1. Fail-closed: ANY opaque_unknown escape hatch forces conservative full integration!
    if (verificationPolicy.capabilityMode === "opaque_unknown") {
      reasons.push(
        "Session contains opaque_unknown behavior module(s); pure simulation fast-path disabled, full browser integration required.",
      );
      return {
        routingMode: "conservative_full_integration",
        verificationPolicy,
        simulationReplayTrusted: false,
        requiresFullBrowserIntegration: true,
        browserIntegrationDeferred: false,
        tasks: [
          {
            taskKind: "instant_schema_and_range",
            taskScope: "instant_schema",
            blocking: true,
            milestones: [...VERIFICATION_MILESTONE_KINDS],
            reason: "Deterministic schema, parameter range, and asset existence preflight",
          },
          {
            taskKind: "full_browser_integration",
            taskScope: "full_integration",
            blocking: true,
            milestones: [...VERIFICATION_MILESTONE_KINDS],
            reason: "Conservative full Playwright/Electron integration required by opaque_unknown escape hatch",
          },
        ],
        reasons,
      };
    }

    // 2. Behavior code, unknown impact, empty scope (initial build), or explicit full request -> full integration
    if (
      input.forceFullIntegration === true ||
      scopes.size === 0 ||
      [...scopes].some((scope) => scope !== "declared_param" && scope !== "object_prop" && scope !== "asset_slot")
    ) {
      const reasonText = input.forceFullIntegration
        ? "Full integration explicitly requested (e.g., checkpoint release or ship check)."
        : scopes.has("behavior_code")
          ? "Behavior module code changed; running controlled simulation replay plus full browser integration."
          : "Unknown or full-document impact scope; running conservative full integration.";
      reasons.push(reasonText);
      return {
        routingMode: "full_integration",
        verificationPolicy,
        simulationReplayTrusted: true,
        requiresFullBrowserIntegration: true,
        browserIntegrationDeferred: false,
        tasks: [
          {
            taskKind: "instant_schema_and_range",
            taskScope: "instant_schema",
            blocking: true,
            milestones: [...VERIFICATION_MILESTONE_KINDS],
            reason: "Instant schema, parameter range, dependency, and asset integrity check",
          },
          {
            taskKind: "simulation_bookmark_replay",
            taskScope: "simulation_replay",
            blocking: true,
            milestones: [...VERIFICATION_MILESTONE_KINDS],
            reason: "Deterministic simulation replay across all applicable milestones",
          },
          {
            taskKind: "full_browser_integration",
            taskScope: "full_integration",
            blocking: true,
            milestones: [...VERIFICATION_MILESTONE_KINDS],
            reason: reasonText,
          },
        ],
        reasons,
      };
    }

    // 3. Controlled asset slot swap -> instant contract + simulation replay + background browser load check
    if (scopes.has("asset_slot")) {
      const targetMilestones = uniqueMilestones(input.affectedMilestones, [
        "first_impression",
        "core_action",
        "success",
        "restart_continue",
      ]);
      reasons.push(
        "Controlled asset_slot adoption: verifying slot bounds/collision invariants via simulation and scheduling background browser WebGL/load check.",
      );
      return {
        routingMode: "controlled_asset_contract",
        verificationPolicy,
        simulationReplayTrusted: true,
        requiresFullBrowserIntegration: false,
        browserIntegrationDeferred: true,
        tasks: [
          {
            taskKind: "instant_schema_and_range",
            taskScope: "instant_schema",
            blocking: true,
            milestones: targetMilestones,
            reason: "Instant asset slot digest, bounds, and schema validation",
          },
          {
            taskKind: "simulation_bookmark_replay",
            taskScope: "simulation_replay",
            blocking: true,
            milestones: targetMilestones,
            reason: "Fixed-bookmark simulation check confirming adopted asset did not alter gameplay/feel invariants",
          },
          {
            taskKind: "background_browser_integration",
            taskScope: "browser_integration",
            blocking: false,
            milestones: targetMilestones,
            reason: "Non-blocking real browser texture/GLB/render check for adopted asset slot",
          },
        ],
        reasons,
      };
    }

    // 4. Controlled declarative parameter / object property patch -> instant schema/range + fixed-bookmark pure simulation replay!
    const targetMilestones = uniqueMilestones(
      input.affectedMilestones,
      input.changedDomains?.includes("puzzle_logic")
        ? ["first_impression", "core_action", "intentional_error", "success", "failure_recovery", "restart_continue"]
        : DEFAULT_CONTROLLED_REPLAY_MILESTONES,
    );
    reasons.push(
      `Controlled declarative edit (${[...scopes].join(", ")}): running instant schema/range validation + fixed-bookmark simulation fast replay; full browser integration deferred until checkpoint/release.`,
    );
    return {
      routingMode: "fast_controlled_replay",
      verificationPolicy,
      simulationReplayTrusted: true,
      requiresFullBrowserIntegration: false,
      browserIntegrationDeferred: true,
      tasks: [
        {
          taskKind: "instant_schema_and_range",
          taskScope: "instant_schema",
          blocking: true,
          milestones: targetMilestones,
          reason: "Instant schema, range, and dependency check for declared parameter/object patch",
        },
        {
          taskKind: "simulation_bookmark_replay",
          taskScope: "simulation_replay",
          blocking: true,
          milestones: targetMilestones,
          reason: "Fixed-bookmark pure simulation fast replay over affected milestones",
        },
      ],
      reasons,
    };
  }

  private async runDriverWithCache(params: {
    readonly suite: SharedVerificationSuite;
    readonly task: ScheduledVerificationTask;
    readonly driver: VerificationDriver;
    readonly contentIdentity: VerificationContentIdentity;
    readonly seed: number;
    readonly bookmarkDigest?: string;
    readonly missingCoverage: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<{ readonly evidence: VerificationEvidenceRecord; readonly cacheHit: boolean }> {
    const selectedSpecs = selectSuiteMilestones(params.suite, params.task.milestones);
    if (selectedSpecs.some((spec) => spec.applicable && spec.actionTrace.seed !== params.seed)) {
      throw new Error("Verification action trace seed does not match the requested run seed");
    }
    if (params.driver.artifactDigest && (
      params.contentIdentity.artifactDigest?.toLowerCase() !== params.driver.artifactDigest.toLowerCase() ||
      !params.contentIdentity.requirementVersion?.trim()
    )) {
      throw new Error("Browser verification requires the served artifact digest and requirement version");
    }
    const prepared = params.driver.prepareRun?.(selectedSpecs);
    const actionTraceHash = computeActionTraceHash(
      selectedSpecs.map((m) => m.actionTrace),
      sha256Hex(canonicalJson([params.bookmarkDigest ?? null, prepared?.bookmarkDigest ?? null])),
    );
    const testVersion = sha256Hex(canonicalJson({
      suite: params.suite,
      driverVersion: params.driver.driverVersion,
      missingCoverage: params.missingCoverage,
    }));
    const envProfile = VerificationEnvironmentProfileSchema.parse(params.driver.resolveEnvironmentProfile
      ? await params.driver.resolveEnvironmentProfile(params.signal)
      : params.driver.environmentProfile);
    if (envProfile.driverKind !== params.driver.driverKind) {
      throw new Error("Verification driver does not match its environment profile");
    }

    const { cacheKey, normalizedInput } = computeVerificationCacheKey({
      projectId: params.suite.projectId,
      documentHash: params.contentIdentity.documentHash,
      codeHash: params.contentIdentity.codeHash,
      runtimePackVersion: params.contentIdentity.runtimePackVersion,
      assetSetHash: params.contentIdentity.assetSetHash,
      ...(params.contentIdentity.artifactDigest !== undefined
        ? { artifactDigest: params.contentIdentity.artifactDigest }
        : {}),
      ...(params.contentIdentity.requirementVersion !== undefined
        ? { requirementVersion: params.contentIdentity.requirementVersion }
        : {}),
      ...(params.contentIdentity.compilationReceiptId !== undefined
        ? { compilationReceiptId: params.contentIdentity.compilationReceiptId }
        : {}),
      ...(params.contentIdentity.sourceRev !== undefined ? { sourceRev: params.contentIdentity.sourceRev } : {}),
      testVersion,
      seed: params.seed,
      actionTraceHash,
      environmentProfile: envProfile,
      taskScope: params.task.taskScope,
      milestones: selectedSpecs.map((m) => m.milestone),
    });

    const inFlight = params.signal ? undefined : this.inFlight.get(cacheKey);
    let cached = this.getCachedEvidence(cacheKey) ?? (inFlight ? await inFlight : undefined);
    if (!cached && this.evidenceStore) {
      const persisted = await this.evidenceStore.loadVerifiedByCacheKey(cacheKey);
      if (persisted.valid && persisted.evidence) {
        if (persisted.evidence.cacheKey === cacheKey && this.putVerifiedEvidence(persisted.evidence)) {
          cached = persisted.evidence;
        } else if (persisted.evidence.cacheKey !== cacheKey) {
          this.rejectedTampered += 1;
        }
      } else if (persisted.reason && persisted.reason !== "not_found") {
        this.rejectedTampered += 1;
      }
    }
    params.signal?.throwIfAborted();
    if (!cached && !params.signal) {
      const pending = this.inFlight.get(cacheKey);
      cached = this.getCachedEvidence(cacheKey) ?? (pending ? await pending : undefined);
    }
    if (cached) {
      this.hits += 1;
      const reused: VerificationEvidenceRecord = VerificationEvidenceRecordSchema.parse({
        ...cached,
        reusedFromCache: true,
        reusedSourceEvidenceId: cached.evidenceId,
        durationMs: 0,
      });
      return { evidence: reused, cacheHit: true };
    }

    this.misses += 1;
    const run = this.runDriver(params, selectedSpecs, cacheKey, normalizedInput, prepared?.runMilestones);
    if (!params.signal) this.inFlight.set(cacheKey, run);
    try {
      return { evidence: await run, cacheHit: false };
    } finally {
      if (this.inFlight.get(cacheKey) === run) this.inFlight.delete(cacheKey);
    }
  }

  private async runDriver(
    params: Parameters<VerificationScheduler["runDriverWithCache"]>[0],
    selectedSpecs: readonly VerificationMilestoneSpec[],
    cacheKey: string,
    normalizedInput: VerificationCacheKeyInput,
    preparedRun?: VerificationDriver["runMilestones"],
  ): Promise<VerificationEvidenceRecord> {
    const startedAt = performance.now();
    const observations = await (preparedRun ?? params.driver.runMilestones.bind(params.driver))({
      suite: params.suite,
      milestones: selectedSpecs,
      seed: params.seed,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    params.signal?.throwIfAborted();
    if (observations.some((o) => o.driverKind !== params.driver.driverKind || !selectedSpecs.some((m) => m.milestone === o.milestone)) ||
        new Set(observations.map((o) => o.milestone)).size !== observations.length) {
      throw new Error("Verification driver returned unexpected, duplicate or mismatched observations");
    }
    const obsByMilestone = new Map<VerificationMilestoneKind, VerificationMilestoneObservation>(
      observations.map((o) => [o.milestone, o]),
    );

    const milestoneResults: VerificationMilestoneResult[] = [];
    const extraHardDefects: string[] = [];
    for (const spec of selectedSpecs) {
      const obs = obsByMilestone.get(spec.milestone);
      if (!obs) {
        if (!spec.applicable) {
          milestoneResults.push({
            milestone: spec.milestone,
            label: spec.label,
            applicable: false,
            status: "not_applicable",
            driverKind: params.driver.driverKind,
            tick: 0,
            elapsedSec: 0,
            requirementIds: [...spec.requirementIds],
            assertionResults: [],
            hardDefects: [],
            eventCount: 0,
          });
        } else {
          const msg = `Driver "${params.driver.driverKind}" returned no observation for applicable milestone "${spec.milestone}"`;
          extraHardDefects.push(msg);
          milestoneResults.push({
            milestone: spec.milestone,
            label: spec.label,
            applicable: true,
            status: "failed",
            driverKind: params.driver.driverKind,
            tick: 0,
            elapsedSec: 0,
            requirementIds: [...spec.requirementIds],
            assertionResults: [],
            hardDefects: [msg],
            eventCount: 0,
          });
        }
        continue;
      }
      const desktop = evaluateSharedMilestoneAssertions(spec, obs);
      if (!obs.mobileObservation) {
        milestoneResults.push(desktop);
        continue;
      }
      // Cross-viewport aggregate metrics are evaluated once. Gameplay checks must pass in both viewports.
      const mobile = evaluateSharedMilestoneAssertions({
        ...spec,
        assertions: spec.assertions.filter(({ metricPath }) => !/^(?:metrics\.)?(?:mobileMetrics\.|mobileViewportVerified$|mobileTick$|viewportsVerified$)/.test(metricPath)),
      }, obs.mobileObservation);
      milestoneResults.push({
        ...desktop,
        status: desktop.status === "failed" || mobile.status === "failed" ? "failed" : desktop.status,
        assertionResults: [
          ...desktop.assertionResults,
          ...mobile.assertionResults.map((assertion) => ({ ...assertion, message: `[mobile] ${assertion.message}`.slice(0, 400) })),
        ],
        hardDefects: [...desktop.hardDefects, ...mobile.hardDefects],
        eventCount: desktop.eventCount + mobile.eventCount,
      });
    }

    const evidence = buildEvidenceRecord({
      cacheKey,
      keyInput: normalizedInput,
      taskScope: params.task.taskScope,
      driverKind: params.driver.driverKind,
      milestoneResults,
      extraHardDefects,
      missingCoverage: params.missingCoverage,
      durationMs: performance.now() - startedAt,
    });

    if (this.evidenceStore) {
      await this.evidenceStore.saveEvidence(evidence, {
        driverVersion: params.driver.driverVersion,
      });
    }
    this.storeCacheEntry(cacheKey, evidence);
    return evidence;
  }

  async executePlan(input: VerificationSchedulerExecuteInput): Promise<VerificationSchedulerExecuteResult> {
    const suite = SharedVerificationSuiteSchema.parse(input.suite);
    const plan = this.planTasks(input.planInput);
    input.signal?.throwIfAborted();
    if (input.simulationDriver && input.simulationDriver.driverKind !== "simulation") {
      throw new Error("The simulation slot requires a simulation driver");
    }
    if (input.browserDriver?.driverKind === "simulation") {
      throw new Error("Browser integration requires a Playwright or Electron driver");
    }

    const instantCheck: InstantSchemaCheckResult = input.instantChecker
      ? await input.instantChecker()
      : { ok: true, hardDefects: [] };

    let simulationEvidence: VerificationEvidenceRecord | null = null;
    let browserEvidence: VerificationEvidenceRecord | null = null;
    const allEvidence: VerificationEvidenceRecord[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;
    const missingCoverage: string[] = [];

    if (!input.instantChecker) missingCoverage.push("instant_schema_check_not_executed");
    const requestedMilestones = new Set(plan.tasks.flatMap((task) => task.milestones));
    for (const milestone of requestedMilestones) {
      if (!suite.milestones.some((spec) => spec.milestone === milestone)) missingCoverage.push(`missing_milestone:${milestone}`);
    }
    if (!instantCheck.ok || instantCheck.hardDefects.length || instantCheck.missingAssets?.length || missingCoverage.some((m) => m.startsWith("missing_milestone:"))) {
      if (!instantCheck.ok || instantCheck.hardDefects.length || instantCheck.missingAssets?.length) missingCoverage.push("instant_schema_check_failed");
      return {
        plan,
        instantCheck,
        simulationEvidence: null,
        browserEvidence: null,
        allEvidence: [],
        cacheHits: 0,
        cacheMisses: 0,
        passed: false,
        missingCoverage,
      };
    }

    for (const task of plan.tasks) {
      input.signal?.throwIfAborted();
      if (task.taskKind === "instant_schema_and_range") continue;

      if (task.taskKind === "simulation_bookmark_replay") {
        if (!input.simulationDriver) {
          missingCoverage.push("missing_simulation_driver");
          continue;
        }
        const taskMissing: string[] = [];
        if (plan.browserIntegrationDeferred) {
          taskMissing.push("browser_integration_deferred_for_controlled_edit");
        }
        const res = await this.runDriverWithCache({
          suite,
          task,
          driver: input.simulationDriver,
          contentIdentity: input.contentIdentity,
          seed: input.seed,
          ...(input.bookmarkDigest ? { bookmarkDigest: input.bookmarkDigest } : {}),
          missingCoverage: taskMissing,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        simulationEvidence = res.evidence;
        allEvidence.push(res.evidence);
        if (res.cacheHit) cacheHits += 1;
        else cacheMisses += 1;
        continue;
      }

      if (task.taskKind === "background_browser_integration" && !input.runDeferredBrowserTasks) {
        missingCoverage.push("background_browser_integration_not_yet_executed");
        continue;
      }

      if (
        task.taskKind === "full_browser_integration" ||
        task.taskKind === "background_browser_integration"
      ) {
        if (!input.browserDriver) {
          missingCoverage.push("missing_browser_integration_driver");
          continue;
        }
        const taskMissing: string[] = [];
        if (!input.instantChecker) taskMissing.push("instant_schema_check_not_executed");
        if (!input.browserDriver.environmentProfile.isRealTargetDevice) {
          taskMissing.push("real_target_device_unverified");
        }
        const res = await this.runDriverWithCache({
          suite,
          task,
          driver: input.browserDriver,
          contentIdentity: input.contentIdentity,
          seed: input.seed,
          ...(input.bookmarkDigest ? { bookmarkDigest: input.bookmarkDigest } : {}),
          missingCoverage: taskMissing,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        browserEvidence = res.evidence;
        allEvidence.push(res.evidence);
        if (res.cacheHit) cacheHits += 1;
        else cacheMisses += 1;
      }
    }

    if (plan.browserIntegrationDeferred && !browserEvidence) {
      missingCoverage.push("browser_integration_deferred");
    }

    const simulationOk = !plan.tasks.some((t) => t.taskKind === "simulation_bookmark_replay")
      ? true
      : Boolean(simulationEvidence?.passed);
    const browserOk = !plan.requiresFullBrowserIntegration
      ? browserEvidence
        ? browserEvidence.passed
        : true
      : Boolean(browserEvidence?.passed && input.instantChecker);

    return {
      plan,
      instantCheck,
      simulationEvidence,
      browserEvidence,
      allEvidence,
      cacheHits,
      cacheMisses,
      passed: instantCheck.ok && simulationOk && browserOk,
      missingCoverage: Array.from(new Set(missingCoverage)),
    };
  }
}

// --- Built-In Pure Simulation Driver backed by Phase 2 RuntimeSession ---

export interface RuntimeSessionVerificationDriverOptions {
  readonly session: RuntimeSession;
  readonly driverVersion?: string;
  readonly bookmarksByMilestone?: Readonly<Partial<Record<VerificationMilestoneKind, RuntimeReplayBookmark>>>;
  readonly extractMetrics?: (session: RuntimeSession, milestone: VerificationMilestoneKind) => Record<string, unknown>;
}

function flattenRuntimeMetrics(session: RuntimeSession): Record<string, unknown> {
  const diag = session.getDiagnostics();
  const snap = session.snapshot();
  const flat: Record<string, unknown> = {
    tick: diag.tick,
    elapsedSec: diag.elapsedSec,
    mispressCount: diag.mispressCount,
    bufferedInputHits: diag.bufferedInputHits,
    capabilityMode: diag.capabilityMode,
    documentRevision: snap.documentRevision,
    activeRuntimeRevision: snap.activeRuntimeRevision,
    moduleMetrics: structuredClone(diag.moduleMetrics),
    eventCounts: structuredClone(diag.eventCounts),
  };
  // Also expose leaf module metrics by moduleId for concise assertion metricPaths
  for (const [modId, metrics] of Object.entries(diag.moduleMetrics)) {
    flat[modId] = structuredClone(metrics);
    for (const [k, v] of Object.entries(metrics)) {
      if (!(k in flat)) flat[k] = v;
    }
  }
  return flat;
}

/**
 * Adapts a deterministic Phase 2 `RuntimeSession` into a `VerificationDriver` consuming the EXACT
 * same `SharedVerificationSuite` and `evaluateSharedMilestoneAssertions()` used by Playwright/Electron.
 * Runs replays in isolated restored state without mutating the creator's live session pointer!
 */
export function createRuntimeSessionVerificationDriver(
  options: RuntimeSessionVerificationDriverOptions,
): VerificationDriver {
  const envProfile: VerificationEnvironmentProfile = VerificationEnvironmentProfileSchema.parse({
    driverKind: "simulation",
    os: process.platform,
    browserVersion: "node-simulation-runtime",
    deviceClass: "simulation_headless",
    viewport: "none",
    renderMode: "none",
    gpuRenderer: "none",
    inputMode: "semantic_trace",
    isRealTargetDevice: false,
  });

  const driver: VerificationDriver = {
    driverKind: "simulation",
    driverVersion: options.driverVersion ?? (options.extractMetrics ? `runtime-session-custom@${randomUUID()}` : "runtime-session-sim@3.1.0"),
    environmentProfile: envProfile,
    prepareRun(milestones) {
      const bookmarks = new Map<VerificationMilestoneKind, RuntimeReplayBookmark>();
      for (const spec of milestones) {
        if (!spec.applicable) continue;
        const bookmark = options.bookmarksByMilestone?.[spec.milestone] ??
          (spec.bookmarkId
            ? options.session.getBookmark(spec.bookmarkId)
            : options.session.captureBookmark("custom", "Verification start"));
        if (!bookmark || (spec.bookmarkId && bookmark.bookmarkId !== spec.bookmarkId)) {
          throw new Error(`Missing verification bookmark "${spec.bookmarkId}"`);
        }
        bookmarks.set(spec.milestone, structuredClone(bookmark));
      }
      return {
        bookmarkDigest: sha256Hex(canonicalJson([...bookmarks])),
        async runMilestones({ signal }) {
          const observations: VerificationMilestoneObservation[] = [];
          for (const spec of milestones) {
            signal?.throwIfAborted();
            const bookmark = bookmarks.get(spec.milestone);
            if (!bookmark) continue;
            const { actionTrace } = spec;
            if (actionTrace.seed !== bookmark.seed || actionTrace.events.some((event) =>
              event.tick <= bookmark.tick || event.tick > bookmark.tick + actionTrace.totalTicks)) {
              observations.push({ driverKind: "simulation", milestone: spec.milestone, tick: bookmark.tick,
                elapsedSec: 0, metrics: {}, events: [], pageErrors: ["Action trace seed or tick range does not match its replay bookmark"] });
              continue;
            }

            const readMetrics = (replayedSession: RuntimeSession) => ({
              ...flattenRuntimeMetrics(replayedSession),
              ...options.extractMetrics?.(replayedSession, spec.milestone),
            });
            let idleMetrics: Record<string, unknown> | undefined;
            if (spec.assertions.some((a) => a.operator === "changed_from_idle")) {
              options.session.replayFromBookmark(bookmark, { ...spec.actionTrace, events: [] }, {
                inspectFinalSession: (session) => { idleMetrics = readMetrics(session); },
              });
            }
            let metrics: Record<string, unknown> = {};
            const trace = { ...spec.actionTrace, events: spec.actionTrace.events.map(({ pressed, released, x, y, ...event }) => ({
              ...event,
              ...(pressed !== undefined ? { pressed } : {}),
              ...(released !== undefined ? { released } : {}),
              ...(x !== undefined ? { x } : {}),
              ...(y !== undefined ? { y } : {}),
            })) };
            const replay = options.session.replayFromBookmark(bookmark, trace, {
              inspectFinalSession: (session) => { metrics = readMetrics(session); },
            });
            observations.push({
              driverKind: "simulation",
              milestone: spec.milestone,
              tick: replay.finalTick,
              elapsedSec: replay.elapsedSec,
              metrics,
              ...(idleMetrics ? { idleMetrics } : {}),
              events: replay.events,
              paramValues: replay.finalSnapshot.paramValues,
              entityProps: replay.finalSnapshot.entityProps,
              assetSlots: Object.fromEntries((replay.finalSnapshot.assetSlots ?? []).map((slot) => [slot.slotId, { ...slot }])),
            });
          }
          return observations;
        },
      };
    },
    async runMilestones(input) {
      return driver.prepareRun!(input.milestones).runMilestones(input);
    },
  };
  return driver;
}
