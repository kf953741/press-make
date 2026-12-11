import { renameSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CompilationReceiptCache } from "../../session/compilation-receipt-cache.js";
import {
  DesignConstraintsSchema,
  GameConfigSchema,
  formatCreatorJsonFileSchemaHint,
  type BuiltArtifact,
  type DesignConstraints,
  type MultiSeedSimulationReport,
  type PlaytestEvidence,
  type ProjectMeta,
  type UiLayoutAuditIssue,
  type ValidationIssue,
} from "@pressmake/protocol";
import { copyTrackedWorkspace } from "@pressmake/core";
import {
  UI_LAYOUT_REPAIR_GUARDRAIL,
  rankAndCapUiLayoutFixHints,
  type PlaySessionViewportId,
  type UiLayoutAuditReport,
} from "@pressmake/playtest/kernel";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  resolveBlank3dProjectPolicyBinding,
} from "../../project-lifecycle.js";
import type { SubmitAgentTurnRequest } from "../../rpc.js";
import {
  DEFAULT_PLAY_SESSION_MAX_CONCURRENT,
  PlanStaleError,
  type InteractiveTurnContext,
  type OpenProjectSession,
  type PendingPlan,
  type SimulateGameRequest,
  type StudioHostOpsContext,
  type StudioHostOptions,
  type StudioPlaySessionActionRequest,
  type StudioPlaySessionActionResult,
} from "../types.js";

function legacySessionViewport(viewport: PlaySessionViewportId): Pick<StudioPlaySessionActionResult, "viewport"> {
  return viewport === "mobile-landscape" ? {} : { viewport };
}

export function formatUiLayoutFixHintLine(hint: UiLayoutAuditIssue): string {
  return (
    `[${hint.viewport}/${hint.code}/${hint.severity}] target="${hint.target}" ` +
    `rect=[${hint.rectCss.join(",")}]` +
    (hint.blocker ? ` blocker="${hint.blocker}"` : "") +
    ` safeRect=[${hint.safeRectCss.join(",")}]` +
    (hint.screenshotRef ? ` frame="${hint.screenshotRef}"` : "") +
    `: ${hint.hint}`
  );
}

export function enrichPlaySessionUiLayoutAudit(
  uiLayoutAudit?: UiLayoutAuditReport,
  explicitHints?: readonly UiLayoutAuditIssue[],
): {
  uiLayoutAudit?: Record<string, unknown>;
  uiLayoutFixHints: UiLayoutAuditIssue[];
  summarySuffix: string;
} {
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    explicitHints?.length ? explicitHints : uiLayoutAudit?.fixHints ?? uiLayoutAudit?.findings ?? [],
    5,
  );
  if (!uiLayoutAudit && uiLayoutFixHints.length === 0) {
    return { uiLayoutFixHints: [], summarySuffix: "" };
  }
  const enriched: Record<string, unknown> = {
    ...(uiLayoutAudit ? (uiLayoutAudit as unknown as Record<string, unknown>) : {}),
    findings: uiLayoutFixHints,
    fixHints: uiLayoutFixHints,
    uiLayoutFixHints,
    ...(uiLayoutFixHints.length > 0 ? { repairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
  };
  if (uiLayoutFixHints.length === 0) {
    return { uiLayoutAudit: enriched, uiLayoutFixHints, summarySuffix: "" };
  }
  const topLines = uiLayoutFixHints.slice(0, 3).map(formatUiLayoutFixHintLine).join("; ");
  const summarySuffix =
    ` | uiLayoutFixHints(${uiLayoutFixHints.length}): ${topLines}` +
    ` | Repair rule: ${UI_LAYOUT_REPAIR_GUARDRAIL}`;
  return { uiLayoutAudit: enriched, uiLayoutFixHints, summarySuffix };
}

export function extractCandidatePlaytestUiLayoutHints(
  evidence: Pick<PlaytestEvidence, "qualityAssessment">,
): {
  uiLayoutFixHints: UiLayoutAuditIssue[];
  repairGuidance?: string;
  checklistLines: string[];
  summaryNote?: string;
} {
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    evidence.qualityAssessment?.uiLayoutFixHints ?? [],
    5,
  );
  if (uiLayoutFixHints.length === 0) {
    return { uiLayoutFixHints: [], checklistLines: [] };
  }
  const repairGuidance = UI_LAYOUT_REPAIR_GUARDRAIL;
  const checklistLines = [
    ...uiLayoutFixHints.map((hint) => `UI Layout Fix Hint: ${formatUiLayoutFixHintLine(hint)}`),
    `UI Layout Repair Guardrail: ${repairGuidance}`,
  ];
  const topSummary = uiLayoutFixHints.slice(0, 3).map(formatUiLayoutFixHintLine).join("; ");
  return {
    uiLayoutFixHints,
    repairGuidance,
    checklistLines,
    summaryNote: `UI layout fix hints (${uiLayoutFixHints.length}): ${topSummary}. ${repairGuidance}`,
  };
}

const MINIMAL_GAME_CONFIG_EXAMPLE = Object.freeze(
  GameConfigSchema.parse({
    schemaVersion: 1,
    specs: [
      {
        key: "moveSpeed",
        label: "Move Speed",
        type: "number",
        min: 100,
        max: 400,
        step: 10,
        defaultValue: 240,
        category: "feel",
      },
    ],
    values: { moveSpeed: 240 },
  }),
);

const MINIMAL_DESIGN_CONSTRAINTS_EXAMPLE = Object.freeze(
  DesignConstraintsSchema.parse({
    schemaVersion: 1,
    gameTitle: "My Game",
    engineId: "phaser-2d",
    coreFantasy: "Core player fantasy",
    coreLoop: "Core gameplay loop",
    keyChoices: ["Primary tactical choice"],
    lockedRules: [],
    visualDirection: {
      palette: ["#0D1117", "#E6EDF3"],
      camera: "2D fixed or follow camera",
      readabilityHierarchy: ["Hero and interactive targets"],
      uiSafeZones: "Keep playfield unobstructed with safe-area HUD.",
      referenceAssetHashes: [],
    },
    audioDirection: {
      mood: "Upbeat arcade",
      eventCues: [],
    },
  }),
);

const KNOWN_JSON_SCHEMA_FILE_RE = /(?:^|[\s("'`])((?:src\/)?(?:config\.json|assets\.manifest\.json)|design-constraints\.json)(?=$|[\s)"'`:,])/i;

function normalizeSchemaFilePath(rawFile?: string, message?: string): string {
  const explicit = rawFile?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (explicit) return explicit;
  const matched = message?.match(KNOWN_JSON_SCHEMA_FILE_RE)?.[1];
  return matched ? matched.replace(/\\/g, "/").replace(/^\.\//, "") : "";
}

function parseSchemaIssuePath(message: string): (string | number)[] {
  const colonIdx = message.indexOf(":");
  if (colonIdx <= 0) return [];
  const head = message.slice(0, colonIdx).trim();
  if (!head || head === "(root)" || /\s/.test(head)) return [];
  return head
    .split(/[/.]/)
    .filter(Boolean)
    .map((part) => (/^(?:0|[1-9][0-9]{0,5})$/.test(part) ? Number(part) : part));
}

function resolveCandidateJsonSchemaHint(relPath: string, issuePath: readonly (string | number)[]): string | null {
  if (!relPath) return null;
  const protocolHint = formatCreatorJsonFileSchemaHint(relPath, issuePath);
  if (protocolHint) return protocolHint;
  if (relPath === "src/config.json" || relPath === "config.json") {
    return (
      `src/config.json requires schemaVersion:1, specs[], and values{} matching every declared spec key ` +
      `(category: feel|difficulty|presentation|accessibility; number values on min+k*step within [min,max]). ` +
      `Minimal valid JSON: ${JSON.stringify(MINIMAL_GAME_CONFIG_EXAMPLE)} (empty: {"schemaVersion":1,"specs":[],"values":{}})`
    );
  }
  if (relPath === "design-constraints.json") {
    return (
      `design-constraints.json: keep existing valid fields; required keys include schemaVersion:1, gameTitle, engineId, ` +
      `coreFantasy, coreLoop, keyChoices[>=1], lockedRules[], visualDirection{palette[>=2],camera,readabilityHierarchy[>=1],uiSafeZones}, ` +
      `audioDirection{mood,eventCues[]}. Minimal valid JSON: ${JSON.stringify(MINIMAL_DESIGN_CONSTRAINTS_EXAMPLE)}`
    );
  }
  return null;
}

function messageAlreadyHasSchemaHint(text: string, relPath: string, hint: string): boolean {
  if (text.includes(hint)) return true;
  if (relPath === "src/assets.manifest.json" || relPath === "assets.manifest.json") {
    return text.includes('empty minimal manifest is {"schemaVersion":1,"slots":[]}');
  }
  if (relPath === "design-constraints.json") {
    if (hint.includes("Minimal experienceProbe:")) {
      return text.includes("Minimal experienceProbe:");
    }
    return text.includes('"visualDirection":{"palette":["#0D1117","#E6EDF3"]');
  }
  if (relPath === "src/config.json" || relPath === "config.json") {
    return text.includes('{"schemaVersion":1,"specs":[],"values":{}}');
  }
  return false;
}

export function formatCandidateValidationErrors(issues: readonly ValidationIssue[]): string[] {
  const errorIssues = issues.filter((i) => i.severity === "error");
  const lines: string[] = [];
  const seenHints = new Set<string>();
  const hintsToAppend: string[] = [];

  for (const issue of errorIssues) {
    const fileLabel = issue.file?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const prefix = fileLabel ? `${issue.code} (${fileLabel})` : issue.code;
    lines.push(`${prefix}: ${issue.message}`);

    if (issue.code === "SCHEMA_INVALID") {
      const relPath = normalizeSchemaFilePath(issue.file, issue.message);
      const issuePath = parseSchemaIssuePath(issue.message);
      const hint = resolveCandidateJsonSchemaHint(relPath, issuePath);
      if (hint && !seenHints.has(hint) && !messageAlreadyHasSchemaHint(issue.message, relPath, hint)) {
        seenHints.add(hint);
        hintsToAppend.push(`Schema hint (${relPath}): ${hint}`);
      }
    }
  }

  return [...lines, ...hintsToAppend];
}

export function formatCandidateValidationFailure(errors: readonly string[]): string {
  const enriched = [...errors];
  const existingText = errors.join("\n");
  const seenHints = new Set<string>();

  for (const err of errors) {
    if (!err.includes("SCHEMA_INVALID")) continue;
    const relPath = normalizeSchemaFilePath(undefined, err);
    if (!relPath) continue;
    const afterCode = err.replace(/^SCHEMA_INVALID(?:\s*\([^)]*\))?:\s*/, "");
    const issuePath = parseSchemaIssuePath(afterCode);
    const hint = resolveCandidateJsonSchemaHint(relPath, issuePath);
    if (hint && !seenHints.has(hint) && !messageAlreadyHasSchemaHint(existingText, relPath, hint)) {
      seenHints.add(hint);
      enriched.push(`Schema hint (${relPath}): ${hint}`);
    }
  }

  return `Candidate validation failed: ${enriched.join("; ")}`;
}

export async function buildCandidateInspectionOp(
  ctx: Pick<OpenProjectSession, "engine" | "store">,
  candidateWorkspaceDir: string,
  tmpBase: string,
  signal?: AbortSignal,
  prepareSnapshot?: (workspaceDir: string) => Promise<void>,
  compilationCache?: CompilationReceiptCache,
): Promise<{ artifact: BuiltArtifact; design: DesignConstraints } | { errors: string[] }> {
  const workCopy = path.join(tmpBase, "work");
  try {
    const before = await ctx.store.computeSourceDigest(candidateWorkspaceDir, signal);
    await copyTrackedWorkspace(candidateWorkspaceDir, workCopy, signal);
    const [copied, after] = await Promise.all([
      ctx.store.computeSourceDigest(workCopy, signal),
      ctx.store.computeSourceDigest(candidateWorkspaceDir, signal),
    ]);
    if (before !== copied || before !== after) return { errors: ["Workspace changed while preparing the preview snapshot"] };
    await prepareSnapshot?.(workCopy);
    await ctx.engine.prepareCandidateWorkspace?.(workCopy);
    signal?.throwIfAborted();
    const limits = signal ? { signal } : {};
    const outDir = path.join(tmpBase, "out");
    if (compilationCache) {
      const compiled = await compilationCache.validateAndBuildWithReceipt(
        ctx.engine,
        workCopy,
        outDir,
        { timeoutMs: 120_000, ...limits },
      );
      if (!compiled.validation.ok || !compiled.artifact) {
        return {
          errors: formatCandidateValidationErrors(compiled.validation.issues),
        };
      }
      return {
        design: DesignConstraintsSchema.parse(JSON.parse(await readFile(path.join(workCopy, "design-constraints.json"), "utf8"))),
        artifact: compiled.artifact,
      };
    }
    const validation = await ctx.engine.validate(workCopy, { timeoutMs: 30_000, ...limits });
    if (!validation.ok) {
      return {
        errors: formatCandidateValidationErrors(validation.issues),
      };
    }
    return {
      design: DesignConstraintsSchema.parse(JSON.parse(await readFile(path.join(workCopy, "design-constraints.json"), "utf8"))),
      artifact: await ctx.engine.build(workCopy, outDir, { timeoutMs: 120_000, ...limits }),
    };
  } finally {
    await rm(workCopy, { recursive: true, force: true }).catch(() => {});
  }
}

export async function simulateCandidateWorkspaceOp(
  host: StudioHostOpsContext,
  params: SimulateGameRequest & { simulateGameOverride?: StudioHostOptions["simulateGame"] },
): Promise<MultiSeedSimulationReport> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  const simulator = params.simulateGameOverride ?? host.simulateGame;
  if (!simulator) throw new Error("Game simulation is not enabled for this host");
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!policy) throw new Error("Project has no trusted playtest policy");
  const signal = params.signal;
  signal?.throwIfAborted();
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-sim-"));
  try {
    const built = await buildCandidateInspectionOp(ctx, params.candidateWorkspaceDir, tmpBase, signal, undefined, host.compilationCache);
    if ("errors" in built) throw new Error(`Candidate validation failed: ${built.errors.join("; ")}`);
    signal?.throwIfAborted();
    return await simulator({
      artifact: built.artifact,
      sceneId: params.sceneId ?? policy.profile.defaultSceneId,
      gameplayMode: policy.profile.gameplayMode ?? "action",
      ...(params.seeds ? { seeds: params.seeds } : {}),
      ...(params.durationMsPerSeed !== undefined ? { durationMsPerSeed: params.durationMsPerSeed } : {}),
      ...(params.strategies ? { strategies: params.strategies } : {}),
      ...(signal ? { signal } : {}),
    });
  } finally {
    await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

export async function handlePlaySessionActionOp(
  host: StudioHostOpsContext,
  params: StudioPlaySessionActionRequest,
  turnContext?: InteractiveTurnContext,
): Promise<StudioPlaySessionActionResult> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  const signal = params.signal && turnContext?.signal
    ? AbortSignal.any([params.signal, turnContext.signal])
    : (params.signal ?? turnContext?.signal);
  try {
    signal?.throwIfAborted();
    const manager = await host.getOrCreatePlaySessionManager();

    if (params.action === "open") {
      const candidateWorkspaceDir = params.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir;
      if (host.getPlaySessionBuildsInFlight() >= DEFAULT_PLAY_SESSION_MAX_CONCURRENT) {
        throw new Error("Too many play session candidates are being built; retry after an open completes");
      }
      host.setPlaySessionBuildsInFlight(host.getPlaySessionBuildsInFlight() + 1);
      let tmpBase: string | undefined;
      try {
        tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-host-playsess-"));
        const candidate = await buildCandidateInspectionOp(ctx, candidateWorkspaceDir, tmpBase, signal, turnContext?.beforeBuild, host.compilationCache);
        if ("errors" in candidate) {
          await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
          const failureText = formatCandidateValidationFailure(candidate.errors);
          return {
            ok: false,
            action: "open",
            errorMessage: failureText,
            summary: failureText,
          };
        }
        host.assertNotClosing(ctx);
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        const usedSeed = params.seed ?? policy?.profile.defaultSeed;
        const usedSceneId = params.sceneId ?? policy?.profile.defaultSceneId;
        const opened = await manager.open({
          artifact: candidate.artifact,
          ...(params.viewport ? { viewport: params.viewport } : {}),
          ...(usedSeed !== undefined ? { seed: usedSeed } : {}),
          ...(usedSceneId ? { sceneId: usedSceneId } : {}),
          ...(policy?.profile.requiresWebGL !== undefined ? { requiresWebGL: policy.profile.requiresWebGL } : {}),
          ...(policy?.profile.waivedConsolePatterns ? { waivedConsolePatterns: policy.profile.waivedConsolePatterns } : {}),
          ...(policy?.profile.sceneAuditPolicy ? { sceneAuditPolicy: policy.profile.sceneAuditPolicy } : {}),
          ...(signal ? { signal } : {}),
        });
        try {
          signal?.throwIfAborted();
          host.assertNotClosing(ctx);
        } catch (err) {
          await manager.close({ sessionId: opened.sessionId }).catch(() => {});
          throw err;
        }
        if (!manager.listSessionIds().includes(opened.sessionId)) {
          throw new Error("Play session closed before its build could be registered");
        }
        host.playSessionTmpDirs.set(opened.sessionId, tmpBase);
        turnContext?.sessionIds?.add(opened.sessionId);
        if (opened.snapshot && !opened.consoleErrors.length && !opened.pageErrors.length) {
          turnContext?.onCandidate?.({
            artifact: candidate.artifact, tmpDir: tmpBase,
            ...(usedSeed !== undefined ? { seed: usedSeed } : {}),
            ...(usedSceneId !== undefined ? { sceneId: usedSceneId } : {}),
          });
        }
        return {
          ok: true,
          action: "open",
          sessionId: opened.sessionId,
          ...legacySessionViewport(opened.viewport),
          url: opened.url,
          snapshot: opened.snapshot as Record<string, unknown> | null,
          interactiveElements: opened.interactiveElements,
          consoleErrors: opened.consoleErrors,
          pageErrors: opened.pageErrors,
          summary: `Opened ${opened.viewport} play session ${opened.sessionId} (${opened.interactiveElements.length} interactive element(s))`,
        };
      } catch (err) {
        if (tmpBase) await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
        throw err;
      } finally {
        host.setPlaySessionBuildsInFlight(host.getPlaySessionBuildsInFlight() - 1);
      }
    }

    if (params.action === "close") {
      const sid = params.sessionId?.trim();
      if (sid) {
        if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
          return {
            ok: false,
            action: "close",
            sessionId: sid,
            errorMessage: `Play session ${sid} does not belong to the active turn`,
          };
        }
        const res = await manager.close({ sessionId: sid });
        turnContext?.sessionIds?.delete(sid);
        await host.cleanupPlaySessionTmpDir(sid);
        return {
          ok: true,
          action: "close",
          sessionId: res.sessionId,
          closed: res.closed,
          summary: res.closed ? `Closed play session ${res.sessionId}` : `Play session ${res.sessionId} was already closed`,
        };
      }
      if (turnContext?.sessionIds) {
        const ids = [...turnContext.sessionIds];
        turnContext.sessionIds.clear();
        await Promise.allSettled(ids.map((id) => manager.close({ sessionId: id })));
        await Promise.allSettled(ids.map((id) => host.cleanupPlaySessionTmpDir(id)));
        return {
          ok: true,
          action: "close",
          closed: true,
          summary: `Closed ${ids.length} turn play session(s)`,
        };
      }
      await host.closeAllPlaySessions();
      return {
        ok: true,
        action: "close",
        closed: true,
        summary: "Closed all active play sessions",
      };
    }

    const sid = params.sessionId?.trim();
    if (!sid) {
      return {
        ok: false,
        action: params.action,
        errorMessage: `sessionId is required for play session action "${params.action}"`,
      };
    }
    if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
      return {
        ok: false,
        action: params.action,
        sessionId: sid,
        errorMessage: `Play session ${sid} does not belong to the active turn`,
      };
    }

    if (params.action === "act") {
      const res = await manager.act({
        sessionId: sid,
        actions: params.actions ?? [],
        ...(signal ? { signal } : {}),
      });
      const failedSteps = res.actionResults.filter((r) => !r.ok).length;
      return {
        ok: true,
        action: "act",
        sessionId: res.sessionId,
        ...legacySessionViewport(res.viewport),
        snapshot: res.snapshot as Record<string, unknown> | null,
        interactiveElements: res.interactiveElements,
        actionResults: res.actionResults,
        ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: res.consoleErrors,
        pageErrors: res.pageErrors,
        summary: `Executed ${res.actionResults.length} action(s) (${failedSteps} failed) on ${res.sessionId}`,
      };
    }

    if (params.action === "inspect") {
      const res = await manager.inspect({
        sessionId: sid,
        ...(signal ? { signal } : {}),
      });
      const enrichedUiLayout = enrichPlaySessionUiLayoutAudit(res.uiLayoutAudit, res.uiLayoutFixHints);
      return {
        ok: true,
        action: "inspect",
        sessionId: res.sessionId,
        ...legacySessionViewport(res.viewport),
        url: res.url,
        snapshot: res.snapshot as Record<string, unknown> | null,
        interactiveElements: res.interactiveElements,
        ...(enrichedUiLayout.uiLayoutAudit ? { uiLayoutAudit: enrichedUiLayout.uiLayoutAudit } : {}),
        ...(res.sceneAudit ? { sceneAudit: res.sceneAudit as unknown as Record<string, unknown> } : {}),
        ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: res.consoleErrors,
        pageErrors: res.pageErrors,
        summary:
          `Inspected ${res.sessionId} (${res.viewport}): phase=${res.snapshot?.phase ?? "none"}, ${res.interactiveElements.length} interactive element(s)` +
          enrichedUiLayout.summarySuffix,
      };
    }

    const cap = await manager.capture({
      sessionId: sid,
      ...(params.burstCount !== undefined ? { burstCount: params.burstCount } : {}),
      ...(params.intervalMs !== undefined ? { intervalMs: params.intervalMs } : {}),
      ...(signal ? { signal } : {}),
    });
    return {
      ok: true,
      action: "capture",
      sessionId: cap.sessionId,
      ...legacySessionViewport(cap.viewport),
      visualMetrics: cap.visualMetrics as unknown as Record<string, unknown>,
      motionDeltas: cap.motionDeltas,
      screenshotDataUrls: cap.frames.map((f) => f.dataUrl),
      snapshot: cap.snapshot as Record<string, unknown> | null,
      ...(cap.hostAudio ? { hostAudio: cap.hostAudio as unknown as Record<string, unknown> } : {}),
      consoleErrors: cap.consoleErrors,
      pageErrors: cap.pageErrors,
      summary: `Captured ${cap.frames.length} frame(s) on ${cap.sessionId} (${cap.viewport})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: params.action,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      errorMessage: msg,
      summary: `Play session ${params.action} failed: ${msg}`,
    };
  }
}

export function assertPlanBaselineOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  expectedRevision: number,
  expectedCasVersion: number,
): { revision: number; sourceRev: string } {
  const current = host.resolveCurrentSourceRev(ctx);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (current.revision !== expectedRevision || sync?.casVersion !== expectedCasVersion) {
    throw new PlanStaleError();
  }
  return current;
}

export function requireApprovedPlanOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  req: SubmitAgentTurnRequest,
): PendingPlan {
  const stored = req.approvedPlanId ? host.pendingPlans.get(req.approvedPlanId) : undefined;
  if (
    !stored ||
    stored.projectId !== ctx.project.projectId || stored.projectId !== req.projectId ||
    stored.projectSessionId !== ctx.projectSessionId || stored.projectSessionId !== req.projectSessionId ||
    stored.baseCasVersion !== req.expectedCasVersion ||
    stored.plan.baseRevision !== req.expectedRevision ||
    (req.expectedBaseSourceRev !== undefined && stored.plan.baseSourceRev !== req.expectedBaseSourceRev)
  ) {
    throw new PlanStaleError();
  }
  const current = assertPlanBaselineOp(host, ctx, req.expectedRevision, req.expectedCasVersion);
  if (stored.plan.baseSourceRev !== current.sourceRev || host.getActiveTurnCtx()) throw new PlanStaleError();
  return stored;
}

export function resolveInitialTurnProject(
  project: ProjectMeta,
  revision: number,
  prompt: string,
  artDirectionHint?: string,
): ProjectMeta {
  if (revision !== 0 || project.preparedOriginal || project.skeletonId !== "blank" ||
      (project.engineId !== "three-3d" && project.engineId !== "godot-4") ||
      project.lookPreset || project.sceneAuditPolicy) return project;
  return {
    ...project,
    ...resolveBlank3dProjectPolicyBinding({
      project, prompt, ...(artDirectionHint ? { artDirectionHint } : {}),
    }),
  };
}

export async function bindInitialBlankProjectPolicyForTurnOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  prompt: string,
  artDirectionHint?: string,
  opts?: { expectedCasVersion?: number; signal?: AbortSignal },
): Promise<boolean> {
  opts?.signal?.throwIfAborted();
  const binding = resolveBlank3dProjectPolicyBinding({
    project: ctx.project,
    prompt,
    ...(artDirectionHint ? { artDirectionHint } : {}),
  });
  if (!binding.lookPreset && !binding.sceneAuditPolicy) return false;

  const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
  const projectJsonPath = path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, PROJECT_JSON);
  const tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
  try {
    opts?.signal?.throwIfAborted();
    const current = ctx.ledger.getProject(ctx.project.projectId);
    const existingPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    if (current?.lookPreset !== undefined || current?.sceneAuditPolicy !== undefined) {
      const { pointers: _pointers, ...boundMeta } = current;
      ctx.project = boundMeta;
      return false;
    }
    if (
      !current ||
      current.skeletonId !== "blank" ||
      current.pointers.previewRev !== null ||
      (opts?.expectedCasVersion !== undefined && current.pointers.casVersion !== opts.expectedCasVersion) ||
      existingPolicy?.profile.lookPreset !== undefined ||
      existingPolicy?.profile.sceneAuditPolicy !== undefined
    ) {
      return false;
    }
    const { pointers: _pointers, ...baseMeta } = current;
    const nextMeta: ProjectMeta = {
      ...baseMeta,
      ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
      ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
      ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
      ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
    };
    const expectedSuiteVersion = existingPolicy?.expectedSuiteVersion ?? host.playtest.suiteVersion;
    const nextPolicy = {
      profile: ctx.engine.playtestProfile(nextMeta),
      expectedSuiteVersion,
    };
    await writeFile(tmpPath, `${JSON.stringify(nextMeta, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    opts?.signal?.throwIfAborted();
    host.assertNotClosing(ctx);
    const updated = ctx.ledger.bindInitialBlankProjectPolicy({
      projectId: ctx.project.projectId,
      projectPatch: {
        ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
        ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
        ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
        ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
      },
      policy: nextPolicy,
      lease,
    });
    const { pointers: _updatedPointers, ...updatedMeta } = updated;
    ctx.project = updatedMeta;
    renameSync(tmpPath, projectJsonPath);
    return true;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
  }
}
