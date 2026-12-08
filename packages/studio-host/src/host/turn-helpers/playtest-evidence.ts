import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  PlaytestEvidenceSchema,
  canonicalJson,
  evaluatePromotionGate,
  type BriefFidelityPolicy,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type ViewportId,
  type WorldThemeId,
} from "@pressmake/protocol";
import {
  TurnOrchestrator,
  readDesignConstraintsFromSourceRev,
  readPlaytestFailedFrames,
  type PlaytestExecutor,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { createDeterministicStudioSession } from "../../project-lifecycle.js";
import {
  RunFullShipVerificationRequestSchema,
  type RunFullShipVerificationRequest,
  type RunFullShipVerificationRpcResult,
} from "../../rpc.js";
import type {
  BuiltInteractiveCandidate,
  CachedVerifiedCandidatePlaytest,
  StudioCandidatePlaytestResult,
  StudioHostOpsContext,
} from "../types.js";
import {
  SHARED_SHIP_ASSERTION_ID,
  VERIFICATION_SUITE_REL_PATH,
  runHostSharedVerificationIfDeclared,
  type HostSharedVerificationResult,
} from "../../verification/host-verification-bridge.js";
import {
  buildCandidateInspectionOp,
  extractCandidatePlaytestUiLayoutHints,
} from "./candidate-build.js";

export function buildBriefFidelityChecklist(params: {
  creatorRequest?: string;
  engineId?: ProjectMeta["engineId"];
  worldTheme?: WorldThemeId;
  briefFidelityPolicy?: BriefFidelityPolicy;
  directorVerificationChecklist?: readonly string[];
}): string[] {
  const directorChecks = (params.directorVerificationChecklist ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const hasBaseSignals = Boolean(params.creatorRequest || params.worldTheme || params.briefFidelityPolicy);
  if (!hasBaseSignals && directorChecks.length === 0) return [];
  const briefExcerpt = params.creatorRequest
    ? ` (${params.creatorRequest.trim().slice(0, 140)})`
    : "";
  const items: string[] = [];
  if (params.briefFidelityPolicy?.requiresVisibleDriver) {
    items.push(
      `Visible driver/character match${briefExcerpt}: verify menu & gameplay chase view show the requested driver cleanly (no unwanted species swap or occluded driver).`,
    );
  } else if (params.creatorRequest) {
    items.push(
      `Primary subject & fantasy match${briefExcerpt}: verify the main player subject and visual style match the creator's request.`,
    );
  }
  if (params.worldTheme) {
    const coastalNote = params.briefFidelityPolicy?.excludeCoastalKit
      ? " (no off-brief coastal villas or gritty dark asphalt on non-coastal circuits)"
      : "";
    items.push(
      `World theme & surface match ("${params.worldTheme}"): verify scenery & surface materials match the brief${coastalNote}.`,
    );
  }
  if (params.briefFidelityPolicy?.requiresCohesiveFleet) {
    items.push(
      "Player-vs-opponent visual cohesion: verify player and rivals share GLB/material craft with distinct livery readability (no primitive-blob rivals).",
    );
  }
  if (hasBaseSignals) {
    items.push(
      "Core mechanic/feel & HUD readability: verify real controls, responsive gameplay feedback, and clean framing without overlapping HUD text or clipped subjects.",
    );
  }
  const seen = new Set(items.map((line) => line.toLowerCase()));
  for (const check of directorChecks) {
    const key = check.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      items.push(check);
    }
  }
  return items.map((line, index) => `${index + 1}. ${line}`);
}

export function canonicalProfileFingerprint(profile: PlaytestProfile): string {
  return canonicalJson(JSON.parse(JSON.stringify(profile)));
}

export async function relocateVerifiedPlaytestEvidence(
  cached: CachedVerifiedCandidatePlaytest,
  targetEvidenceOutDir: string,
  targetEvidenceBaseDir: string,
): Promise<PlaytestEvidence | null> {
  try {
    const resolvedCacheEvDir = path.resolve(cached.evidenceDir);
    const resolvedCacheBaseDir = path.resolve(cached.evidenceBaseDir);
    const resolvedOrigEvDir = path.resolve(cached.origEvidenceDir);
    const resolvedTargetOutDir = path.resolve(targetEvidenceOutDir);
    const resolvedTargetBaseDir = path.resolve(targetEvidenceBaseDir);

    await mkdir(resolvedTargetOutDir, { recursive: true });

    const copiedPaths = new Map<string, string>();
    const copiedHashes = new Map<string, string>();

    const resolveCachedSource = (rawPath: string): { srcAbs: string; relInEvDir: string } | null => {
      if (!rawPath || typeof rawPath !== "string") return null;
      let relInEvDir: string;
      if (path.isAbsolute(rawPath)) {
        const fromOrig = path.relative(resolvedOrigEvDir, path.resolve(rawPath));
        if (fromOrig && !fromOrig.startsWith("..") && !path.isAbsolute(fromOrig)) {
          relInEvDir = fromOrig;
        } else {
          const fromCache = path.relative(resolvedCacheEvDir, path.resolve(rawPath));
          if (!fromCache || fromCache.startsWith("..") || path.isAbsolute(fromCache)) return null;
          relInEvDir = fromCache;
        }
      } else {
        const abs = path.resolve(resolvedCacheBaseDir, rawPath);
        const rel = path.relative(resolvedCacheEvDir, abs);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
        relInEvDir = rel;
      }
      const srcAbs = path.resolve(resolvedCacheEvDir, relInEvDir);
      const verifyRel = path.relative(resolvedCacheEvDir, srcAbs);
      if (!verifyRel || verifyRel.startsWith("..") || path.isAbsolute(verifyRel)) return null;
      return { srcAbs, relInEvDir: verifyRel };
    };

    const relocateFile = async (
      rawPath: string,
      expectedSha256Hex?: string,
    ): Promise<string | null> => {
      const located = resolveCachedSource(rawPath);
      if (!located) return null;
      const existingStored = copiedPaths.get(located.srcAbs);
      if (existingStored !== undefined) {
        if (expectedSha256Hex && copiedHashes.get(located.srcAbs) !== expectedSha256Hex) {
          return null;
        }
        return existingStored;
      }
      const destAbs = path.resolve(resolvedTargetOutDir, located.relInEvDir);
      const destRelInOut = path.relative(resolvedTargetOutDir, destAbs);
      if (!destRelInOut || destRelInOut.startsWith("..") || path.isAbsolute(destRelInOut)) {
        return null;
      }
      const bytes = await readFile(located.srcAbs);
      const actualHash = sha256Hex(bytes);
      if (expectedSha256Hex && actualHash !== expectedSha256Hex) {
        return null;
      }
      await mkdir(path.dirname(destAbs), { recursive: true });
      await writeFile(destAbs, bytes);
      const relToBase = path.relative(resolvedTargetBaseDir, destAbs);
      if (!relToBase || relToBase.startsWith("..") || path.isAbsolute(relToBase)) {
        return null;
      }
      const storedPosix = relToBase.split(path.sep).join("/");
      copiedPaths.set(located.srcAbs, storedPosix);
      copiedHashes.set(located.srcAbs, actualHash);
      return storedPosix;
    };

    const ev = structuredClone(cached.evidence);
    const nextContactSheets: string[] = [];
    for (const p of ev.contactSheetPaths) {
      const relocated = await relocateFile(p);
      if (!relocated) return null;
      nextContactSheets.push(relocated);
    }

    const nextAssertions = [];
    for (const a of ev.assertions) {
      if (a.screenshotPath) {
        const relocated = await relocateFile(a.screenshotPath);
        if (!relocated) return null;
        nextAssertions.push({ ...a, screenshotPath: relocated });
      } else {
        nextAssertions.push(a);
      }
    }

    let nextTracePath = ev.tracePath;
    if (ev.tracePath) {
      const relocated = await relocateFile(ev.tracePath);
      if (!relocated) return null;
      nextTracePath = relocated;
    }

    let nextVisualAssessment = ev.visualAssessment;
    if (ev.visualAssessment?.viewportEvidence) {
      const nextViewportEvidence = [];
      for (const vp of ev.visualAssessment.viewportEvidence) {
        const nextVp = { ...vp };
        if (vp.playing) {
          const relocated = await relocateFile(vp.playing.path, vp.playing.sha256Hex);
          if (!relocated) return null;
          nextVp.playing = { ...vp.playing, path: relocated };
        }
        if (vp.action) {
          const relocated = await relocateFile(vp.action.path, vp.action.sha256Hex);
          if (!relocated) return null;
          nextVp.action = { ...vp.action, path: relocated };
        }
        nextViewportEvidence.push(nextVp);
      }
      nextVisualAssessment = {
        ...ev.visualAssessment,
        viewportEvidence: nextViewportEvidence,
      };
    }

    const candidate = {
      ...ev,
      evidenceId: `ev-${randomUUID().slice(0, 12)}`,
      assertions: nextAssertions,
      contactSheetPaths: nextContactSheets,
      ...(nextTracePath ? { tracePath: nextTracePath } : {}),
      ...(nextVisualAssessment ? { visualAssessment: nextVisualAssessment } : {}),
    };
    return PlaytestEvidenceSchema.parse(candidate);
  } catch {
    return null;
  }
}

export async function playtestCandidateWorkspaceOp(
  host: StudioHostOpsContext,
  params: {
    candidateWorkspaceDir: string;
    seed?: number;
    sceneId?: string;
    viewports?: readonly ViewportId[];
    turnToken?: string;
    trustedCreatorRequest?: string;
    approvedDirectorChecklist?: readonly string[];
    signal?: AbortSignal;
    playtestOverride?: PlaytestExecutor;
    prepareSnapshot?: (workspaceDir: string) => Promise<void>;
    retainBootedCandidate?: (candidate: BuiltInteractiveCandidate) => boolean;
    onVerifiedEvidence?: (verified: {
      artifactDigestHex: string;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      testSuiteVersion: string;
      evidence: PlaytestEvidence;
      evidenceDir: string;
      evidenceBaseDir: string;
    }) => Promise<void> | void;
  },
): Promise<StudioCandidatePlaytestResult> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  params.signal?.throwIfAborted();
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!policy) throw new Error("Project has no trusted playtest policy");
  const baseProfile = policy.profile;
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-pt-"));
  const evDir = path.join(tmpBase, "evidence");
  let retained = false;
  try {
    const candidate = await buildCandidateInspectionOp(ctx, params.candidateWorkspaceDir, tmpBase, params.signal, params.prepareSnapshot, host.compilationCache);
    if ("errors" in candidate) {
      const errs = candidate.errors;
      return {
        ok: false,
        promotable: false,
        passedCount: 0,
        totalCount: errs.length,
        failedAssertions: errs,
        consoleErrors: [],
        summary: `Candidate validation failed: ${errs.join("; ")}`,
        screenshotDataUrls: [],
      };
    }
    const built = candidate.artifact;
    const selectedVps =
      params.viewports && params.viewports.length > 0
        ? baseProfile.viewports.filter((v) => params.viewports!.includes(v.id))
        : baseProfile.viewports;
    const profile = {
      ...baseProfile,
      ...(candidate.design.experienceProbe ? { experienceProbe: candidate.design.experienceProbe } : {}),
      ...(candidate.design.regressionProbes?.length
        ? { regressionProbes: candidate.design.regressionProbes }
        : {}),
      gameplayMode: baseProfile.gameplayMode ?? "action",
      viewports: selectedVps.length > 0 ? selectedVps : baseProfile.viewports,
    };
    const usedSeed = params.seed ?? profile.defaultSeed;
    const usedSceneId = params.sceneId ?? profile.defaultSceneId;
    const runner = params.playtestOverride ?? host.playtest;
    const evidence = await runner.run({
      artifact: built,
      profile,
      seed: usedSeed,
      startSceneId: usedSceneId,
      evidenceOutputDir: evDir,
      evidenceBaseDir: tmpBase,
      ...(params.turnToken ? { turnToken: params.turnToken } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const gate = evaluatePromotionGate(evidence, profile, {
      artifactDigestHex: built.artifactDigestHex,
      testSuiteVersion: runner.suiteVersion,
      seed: usedSeed,
      startSceneId: usedSceneId,
    });
    const failedAssertions = evidence.assertions
      .filter((a) => !a.passed)
      .map((a) => `${a.name}: ${a.message ?? "failed"}`);
    const passedCount = evidence.assertions.filter((a) => a.passed).length;
    const pageErrors = evidence.pageErrors.slice(0, 10);
    const consoleErrors = evidence.consoleErrors.slice(0, 10);
    const promotable = evidence.promotable && gate.promotable;
    const coveredAllBaseViewports =
      profile.viewports.length === baseProfile.viewports.length &&
      baseProfile.viewports.every((vp) => profile.viewports.some((selected) => selected.id === vp.id));
    if (
      promotable &&
      coveredAllBaseViewports &&
      runner.suiteVersion === policy.expectedSuiteVersion &&
      evidence.artifactDigestHex === built.artifactDigestHex &&
      params.onVerifiedEvidence
    ) {
      await Promise.resolve(
        params.onVerifiedEvidence({
          artifactDigestHex: built.artifactDigestHex,
          profile,
          seed: usedSeed,
          startSceneId: usedSceneId,
          testSuiteVersion: runner.suiteVersion,
          evidence,
          evidenceDir: evDir,
          evidenceBaseDir: tmpBase,
        }),
      ).catch(() => {});
    }
    const issueDetails = [
      ...failedAssertions,
      ...gate.reasons,
      ...pageErrors.map((e) => `pageError: ${e}`),
      ...consoleErrors.map((e) => `consoleError: ${e}`),
    ];

    const frames = await readPlaytestFailedFrames(evidence, evDir, tmpBase);
    params.signal?.throwIfAborted();
    const worldTheme = profile.sceneAuditPolicy?.worldTheme ?? profile.worldTheme ?? ctx.project.worldTheme;
    const briefFidelityPolicy = profile.sceneAuditPolicy?.briefFidelity;
    const sealedBase = host.resolveCurrentSourceRev(ctx);
    const sealedDesign = await readDesignConstraintsFromSourceRev(ctx.store, sealedBase.sourceRev);
    const trustedCreatorRequest =
      params.trustedCreatorRequest?.trim() ||
      sealedDesign?.creatorRequest?.trim() ||
      candidate.design.creatorRequest?.trim() ||
      undefined;
    const designDirectorChecks = candidate.design.directorSpec?.verificationChecklist?.length
      ? candidate.design.directorSpec.verificationChecklist
      : (sealedDesign?.directorSpec?.verificationChecklist ?? []);
    const directorVerificationChecklist = [
      ...designDirectorChecks,
      ...(params.approvedDirectorChecklist ?? []),
    ];
    const briefFidelityChecklist = buildBriefFidelityChecklist({
      ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
      engineId: ctx.project.engineId,
      ...(worldTheme ? { worldTheme } : {}),
      ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
      ...(directorVerificationChecklist.length > 0 ? { directorVerificationChecklist } : {}),
    });
    const candidateUiLayoutHints = extractCandidatePlaytestUiLayoutHints(evidence);
    const mergedBriefFidelityChecklist = candidateUiLayoutHints.checklistLines.length > 0
      ? [
          ...briefFidelityChecklist,
          ...candidateUiLayoutHints.checklistLines.map(
            (line, idx) => `${briefFidelityChecklist.length + idx + 1}. ${line}`,
          ),
        ]
      : briefFidelityChecklist;

    if (params.retainBootedCandidate && !params.signal?.aborted && evidence.hookDetected &&
        !consoleErrors.length && !pageErrors.length &&
        profile.viewports.every(viewport => evidence.assertions.some(
          item => item.id === "boot_no_errors" && item.viewportId === viewport.id && item.passed,
        ))) {
      retained = params.retainBootedCandidate({
        artifact: built, tmpDir: tmpBase, seed: usedSeed, sceneId: usedSceneId,
        verified: promotable && coveredAllBaseViewports && runner.suiteVersion === policy.expectedSuiteVersion,
      });
    }

    const baseSummary = promotable
      ? `Candidate playtest passed (${passedCount}/${evidence.assertions.length})`
      : `Candidate playtest found issues (${passedCount}/${evidence.assertions.length}): ${issueDetails.join("; ") || "Promotion gate rejected candidate"}`;
    const summaryWithUiHints = candidateUiLayoutHints.summaryNote
      ? `${baseSummary} | ${candidateUiLayoutHints.summaryNote}`
      : baseSummary;

    return {
      ok: true,
      promotable,
      passedCount,
      totalCount: evidence.assertions.length,
      ...(evidence.qualityAssessment?.artifactDigestHex === built.artifactDigestHex &&
        evidence.qualityAssessment.suiteVersion === runner.suiteVersion ? { qualityAssessment: evidence.qualityAssessment } : {}),
      failedAssertions,
      consoleErrors,
      pageErrors,
      gateReasons: gate.reasons,
      summary: summaryWithUiHints,
      screenshotDataUrls: frames.map((frame) => frame.dataUrl),
      reviewContext: {
        ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
        ...(candidate.design.signatureMoment ? { signatureMoment: candidate.design.signatureMoment } : {}),
        ...(profile.experienceProbe ? { intendedResult: profile.experienceProbe.expected } : {}),
        ...(worldTheme ? { worldTheme } : {}),
        ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
        ...(mergedBriefFidelityChecklist.length > 0 ? { briefFidelityChecklist: mergedBriefFidelityChecklist } : {}),
        frames: frames.map((frame) => frame.name),
        observedActions: evidence.assertions
          .filter((a) => a.id === "representative_action_replayed" || a.id === "regression_probes_replayed")
          .map((a) => ({ viewport: a.viewportId, passed: a.passed, detail: a.message ?? a.name })),
      },
    };
  } catch (err) {
    return {
      ok: false,
      promotable: false,
      passedCount: 0,
      totalCount: 0,
      failedAssertions: [err instanceof Error ? err.message : String(err)],
      consoleErrors: [],
      pageErrors: [],
      gateReasons: [err instanceof Error ? err.message : String(err)],
      summary: `Candidate playtest error: ${err instanceof Error ? err.message : String(err)}`,
      screenshotDataUrls: [],
    };
  } finally {
    if (!retained) await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runFullShipVerificationOp(
  host: StudioHostOpsContext,
  rawReq: RunFullShipVerificationRequest,
  turnOpts?: { turnToken?: string },
  onSharedVerification?: (result: HostSharedVerificationResult) => void,
): Promise<RunFullShipVerificationRpcResult> {
  const req = RunFullShipVerificationRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const activeTurn = host.getActiveTurnCtx();
  if (activeTurn) {
    throw new Error(`Another turn (${activeTurn.state.attemptId}) is already in progress`);
  }
  if (host.refreshBusyFlag(ctx)) {
    throw new Error(
      `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
    );
  }
  const effectiveTurnToken = req.turnToken ?? turnOpts?.turnToken;
  // Register under turnToken-scoped project write tracking so cancelActiveTurn(turnToken),
  // pruneProjectCache (GC), closeProject(), and concurrent turns strictly coordinate!
  return host.trackProjectWrite<RunFullShipVerificationRpcResult>(ctx, effectiveTurnToken, async (ac) => {
    host.assertNotClosing(ctx);
    ac.signal.throwIfAborted();
    const currentTurn = host.getActiveTurnCtx();
    if (currentTurn) {
      throw new Error(`Another turn (${currentTurn.state.attemptId}) is already in progress`);
    }
    if (host.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }
    const target = req.revision ?? ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev;
    const revision = target == null ? null : ctx.ledger.getRevision(ctx.project.projectId, target);
    const declared = revision && await ctx.store.readSourceFile(revision.sourceRev, VERIFICATION_SUITE_REL_PATH) !== null;
    let sharedFailure: string | undefined;
    const orch = new TurnOrchestrator({
      project: ctx.project,
      workspaceDir: ctx.canonicalWorkspaceDir,
      ledger: ctx.ledger,
      store: ctx.store,
      engine: ctx.engine,
      compilationProvider: host.compilationCache.asOrchestratorProvider(),
      session: createDeterministicStudioSession(),
      ...(host.externalStagingBaseDir ? { externalStagingBaseDir: host.externalStagingBaseDir } : {}),
      playtest: {
        suiteVersion: host.playtest.suiteVersion,
        run: async (p) => {
          const evidence = await host.playtest.run({ ...p, ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}) });
          if (!declared || !revision) return evidence;
          let passed = false;
          let message: string;
          try {
            const shared = await runHostSharedVerificationIfDeclared({
              ctx,
              revision,
              compilationCache: host.compilationCache,
              loadVerifiedBuiltArtifact: async () => p.artifact,
              ...(host.browserVerificationTransport
                ? { browserVerificationTransport: host.browserVerificationTransport }
                : {}),
              signal: ac.signal,
            });
            if (!shared.declared) throw new Error("Sealed verification contract disappeared");
            ac.signal.throwIfAborted();
            host.assertNotClosing(ctx);
            onSharedVerification?.(shared);
            const signed = shared.schedulerResult.browserEvidence;
            passed = shared.passed && Boolean(signed);
            message = passed ? signed!.evidenceId : shared.reasons.join(" | ") || "Shared browser evidence missing";
          } catch (error) {
            ac.signal.throwIfAborted();
            message = error instanceof Error ? error.message : String(error);
          }
          if (!passed) sharedFailure = `shared_verification: ${message}`;
          return {
            ...evidence,
            ...(passed ? {} : { promotable: false, verificationLevel: "failed" as const }),
            assertions: [
              ...evidence.assertions.filter((item) => item.id !== SHARED_SHIP_ASSERTION_ID),
              {
                id: SHARED_SHIP_ASSERTION_ID,
                viewportId: evidence.environments[0]!.viewportId,
                name: "Signed shared browser verification",
                mandatory: true,
                passed,
                message,
              },
            ],
          };
        },
      },
    });
    const res = await orch.runFullShipVerification({
      ...(target != null ? { revision: target } : {}),
      ...(declared ? { skipIfAlreadyVerified: false } : req.skipIfAlreadyVerified !== undefined ? { skipIfAlreadyVerified: req.skipIfAlreadyVerified } : {}),
      signal: ac.signal,
      onEvent: (ev) => host.emit(ev, ev.attemptId, effectiveTurnToken),
    });
    ac.signal.throwIfAborted();
    host.assertNotClosing(ctx);
    const snapshot = await host.getProjectState().catch(() => undefined);
    if (!res.alreadyFullVerified && snapshot) {
      host.emit({
        type: "project_state_changed",
        bootstrapState: snapshot.bootstrapState,
        previewRev: snapshot.pointers.previewRev,
        casVersion: snapshot.pointers.casVersion,
      });
    }
    return {
      ok: res.promotable,
      promotable: res.promotable,
      revision: res.revision.revision,
      revisionRecord: res.revision,
      verificationLevel: res.evidence.verificationLevel,
      verificationTrack:
        res.revision.verificationTrack ??
        res.evidence.verificationTrack ??
        "full_gate",
      needsFullShipCheck: !res.promotable ? true : (res.revision.needsFullShipCheck ?? false),
      ...(res.alreadyFullVerified !== undefined
        ? { alreadyFullVerified: res.alreadyFullVerified }
        : {}),
      durationMs: res.evidence.durationMs,
      reasons: sharedFailure ? [...res.reasons, sharedFailure] : res.reasons,
      evidenceId: res.evidence.evidenceId,
      ...(res.failedDiagnosis ? { failedDiagnosis: res.failedDiagnosis } : {}),
      ...(snapshot ? { snapshot } : {}),
    };
  });
}
