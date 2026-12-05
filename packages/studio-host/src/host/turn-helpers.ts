import { renameSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { startDirectorArtwork } from "./director-artwork.js";
import type { CompilationReceiptCache } from "../session/compilation-receipt-cache.js";
import { SHARED_SHIP_ASSERTION_ID, VERIFICATION_SUITE_REL_PATH, runHostSharedVerificationIfDeclared,
  type HostSharedVerificationResult } from "../verification/host-verification-bridge.js";
import {
  DesignConstraintsSchema,
  EnhancePromptRequestSchema,
  EnhancePromptResultSchema,
  ExecutionPlanProposalSchema,
  ExternalCliSnapshotSchema,
  PiSessionSnapshotSchema,
  PlaytestEvidenceSchema,
  buildDirectorPromptEnhancerMessages,
  canonicalJson,
  evaluatePromotionGate,
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  resolveLookSpecForPrompt,
  resolveWorldThemeForPrompt,
  type ArtDirection,
  type BriefFidelityPolicy,
  type BuiltArtifact,
  type CodingSession,
  type CodingSkill,
  type DesignConstraints,
  type EngineId,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type MultiSeedSimulationReport,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type ProjectSkillSummary,
  type SessionSnapshot,
  type WorldThemeId,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  SandboxViolationError,
  TurnOrchestrator,
  WorkspaceEditConflictError,
  copyTrackedWorkspace,
  createRestrictedWorkspaceOps,
  createVisibleChatTurn,
  formatDesignConstraintsPromptBlock,
  readDesignConstraintsFromSourceRev,
  readPlaytestFailedFrames,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
  withExclusiveWorkspaceLock,
  type LoadedSkillEntry,
  type PlaytestExecutor,
  type TurnExecutionResult,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  createDeterministicStudioSession,
  formatArtDirectionHint,
  resolveBlank3dProjectPolicyBinding,
} from "../project-lifecycle.js";
import {
  RunFullShipVerificationRequestSchema,
  SubmitAgentTurnRequestSchema,
  SubmitPlanTurnRequestSchema,
  UpdateArtDirectionRequestSchema,
  UpdateLockedRulesRequestSchema,
  type CompactChatSessionResult,
  type RunFullShipVerificationRequest,
  type RunFullShipVerificationRpcResult,
  type SubmitAgentTurnRequest,
  type SubmitPlanTurnRequest,
  type UpdateArtDirectionRequest,
  type UpdateLockedRulesRequest,
} from "../rpc.js";
import {
  DEFAULT_PLAY_SESSION_MAX_CONCURRENT,
  PlanStaleError,
  type BuiltInteractiveCandidate,
  type CachedVerifiedCandidatePlaytest,
  type OpenProjectSession,
  type PendingPlan,
  type SimulateGameRequest,
  type StudioCandidatePlaytestResult,
  type StudioHostOpsContext,
  type StudioHostOptions,
  type StudioPlanTurnResult,
  type StudioPlaySessionActionRequest,
  type InteractiveTurnContext,
  type StudioPlaySessionActionResult,
} from "./types.js";

export function resolveHostToolSurface(explicit?: "unified" | "legacy"): "unified" | "legacy" {
  if (explicit === "unified" || explicit === "legacy") return explicit;
  const envVal = process.env.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase();
  return envVal === "legacy" ? "legacy" : "unified";
}

export function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  if (!match) return trimmed;
  const inner = match[1]!;
  if (/^```/m.test(inner)) return trimmed;
  return inner.trim();
}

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

export function toCodingSkills(skills: readonly LoadedSkillEntry[]): CodingSkill[] {
  return skills.map(({ slug, description, body, disableModelInvocation }) => ({
    slug, description, body, disableModelInvocation,
  }));
}

export function toProjectSkillSummary(
  { filePath: _path, disableModelInvocation: _flag, ...summary }: LoadedSkillEntry,
): ProjectSkillSummary {
  return summary;
}

export function estimateTokensFromText(text: string): number {
  return Math.max(0, Math.ceil(text.length / 4));
}

export function extractPiMessageSnippet(entry: Record<string, unknown>): string | null {
  if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
    return `[历史压缩摘要] ${entry.summary.trim().slice(0, 260)}`;
  }
  if (entry.type !== "message") return null;
  const msg = entry.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return null;
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    return `[工具:${toolName}${msg.isError ? "(error)" : ""}]`;
  }
  if (typeof msg.content === "string") {
    const text = msg.content.trim().replace(/\s+/g, " ");
    return text ? `[${role}] ${text.slice(0, 180)}` : null;
  }
  if (Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      const b = blk as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        textParts.push(b.text.trim().replace(/\s+/g, " "));
      } else if (b.type === "toolCall" && typeof b.name === "string") {
        textParts.push(`调用工具 ${b.name}`);
      }
    }
    const joined = textParts.join(" ").trim();
    return joined ? `[${role}] ${joined.slice(0, 180)}` : null;
  }
  return null;
}

export function compactPiSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "pi-sdk" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  const entries = JSON.parse(snap.entriesJson) as Array<Record<string, unknown>>;
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);

  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "pi-sdk",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简（≤ 6 条记录），无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (typeof e.id === "string") byId.set(e.id, e);
  }
  let branch: Array<Record<string, unknown>> = [];
  if (snap.activeLeafId && byId.has(snap.activeLeafId)) {
    const seen = new Set<string>();
    let cur: string | null = snap.activeLeafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      branch.push(node);
      cur = typeof node.parentId === "string" ? node.parentId : null;
    }
    branch.reverse();
  } else {
    branch = [...entries];
  }

  // Keep latest essential metadata entries (model_change, thinking_level_change, session_info)
  const latestMetaByType = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    const t = String(branch[i]!.type ?? "");
    if (t === "model_change" || t === "thinking_level_change" || t === "session_info") {
      latestMetaByType.set(t, i);
    }
  }
  const essentialMetaIndices = new Set(latestMetaByType.values());
  const essentialMeta = branch.filter((_, i) => essentialMetaIndices.has(i));

  const messages = branch.filter((e) => e.type === "message");
  let splitIdx = Math.max(0, messages.length - 4);
  // Avoid starting kept messages on an orphaned toolResult whose assistant toolCall was dropped
  while (
    splitIdx < messages.length - 1 &&
    (messages[splitIdx]?.message as { role?: string } | undefined)?.role === "toolResult"
  ) {
    splitIdx += 1;
  }
  const keptMessages = messages.slice(splitIdx);
  const keptMessageIds = new Set(keptMessages.map((m) => String(m.id)));
  const droppedEntries = branch.filter(
    (e, i) => !essentialMetaIndices.has(i) && !keptMessageIds.has(String(e.id)),
  );

  const snippets: string[] = [];
  for (const dropped of droppedEntries) {
    const s = extractPiMessageSnippet(dropped);
    if (s) snippets.push(s);
  }
  const summaryLines: string[] = [
    `已压缩 ${droppedEntries.length} 条较早对话记录，保留最近 ${keptMessages.length} 条关键消息。`,
  ];
  if (customInstructions?.trim()) {
    summaryLines.push(`保留重点：${customInstructions.trim()}`);
  }
  if (snippets.length > 0) {
    summaryLines.push("关键历史摘要：");
    for (const s of snippets.slice(-8)) {
      summaryLines.push(`- ${s}`);
    }
  }
  const summary = summaryLines.join("\n").slice(0, 2400);

  const now = new Date().toISOString();
  const nextEntries: Array<Record<string, unknown>> = [];
  const usedIds = new Set<string>();
  let prevId: string | null = null;
  for (const entry of [...essentialMeta, ...keptMessages]) {
    const id = String(entry.id);
    usedIds.add(id);
    nextEntries.push({
      ...entry,
      parentId: prevId,
    });
    prevId = id;
  }

  let compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  while (usedIds.has(compactionId)) {
    compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  }
  const firstKeptEntryId = keptMessages.length > 0 ? String(keptMessages[0]!.id) : null;
  nextEntries.push({
    type: "compaction",
    id: compactionId,
    parentId: prevId,
    timestamp: now,
    summary,
    firstKeptEntryId,
    tokensBefore: estimatedTokensBefore,
  });

  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot = PiSessionSnapshotSchema.parse({
    ...snap,
    entriesJson: nextEntriesJson,
    activeLeafId: compactionId,
    savedAt: now,
  });
  const estimatedTokensAfter = estimateTokensFromText(nextEntriesJson);
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "pi-sdk",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter,
    },
  };
}

export function compactExternalCliSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "claude-code" | "codex-cli" | "acp-cli" | "opencode" }>,
  targetRev: number,
  customInstructions?: string,
): { nextSnapshot: SessionSnapshot; result: CompactChatSessionResult } {
  const estimatedTokensBefore = estimateTokensFromText(snap.payloadJson);
  let beforeEntries = snap.cliSessionId ? 1 : 0;
  const snippets: string[] = [];
  let preservedAgentId: string | undefined;

  try {
    const parsed = JSON.parse(snap.payloadJson) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.agentId === "string" && parsed.agentId.trim()) {
        preservedAgentId = parsed.agentId.trim();
      }
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        snippets.push(parsed.summary.trim().slice(0, 320));
      }
      const listCandidate =
        (Array.isArray(parsed.transcript) && parsed.transcript) ||
        (Array.isArray(parsed.messages) && parsed.messages) ||
        (Array.isArray(parsed.turns) && parsed.turns) ||
        (Array.isArray(parsed.history) && parsed.history) ||
        null;
      if (listCandidate) {
        beforeEntries = Math.max(beforeEntries, listCandidate.length);
        for (const item of listCandidate.slice(-8)) {
          if (typeof item === "string" && item.trim()) {
            snippets.push(item.trim().slice(0, 200));
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const role = typeof rec.role === "string" ? `[${rec.role}] ` : "";
            const text =
              (typeof rec.content === "string" && rec.content) ||
              (typeof rec.text === "string" && rec.text) ||
              (typeof rec.prompt === "string" && rec.prompt) ||
              (typeof rec.summary === "string" && rec.summary) ||
              "";
            if (text.trim()) {
              snippets.push(`${role}${text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
            }
          }
        }
      }
      if (typeof parsed.lastPrompt === "string" && parsed.lastPrompt.trim()) {
        snippets.push(`[lastPrompt] ${parsed.lastPrompt.trim().slice(0, 200)}`);
      }
    }
  } catch {
    if (snap.payloadJson.trim()) {
      snippets.push(snap.payloadJson.trim().slice(0, 240));
    }
  }

  const lines: string[] = [
    `已压缩 ${snap.adapterKind} 会话上下文，下一轮将以精简摘要开启干净线程（保留代码与版本历史）。`,
  ];
  if (customInstructions?.trim()) {
    lines.push(`保留重点：${customInstructions.trim()}`);
  }
  if (snippets.length > 0) {
    lines.push("提炼摘要：");
    for (const s of snippets.slice(-8)) {
      lines.push(`- ${s}`);
    }
  }
  const summary = lines.join("\n").slice(0, 2000);
  const now = new Date().toISOString();
  const nextPayloadJson = JSON.stringify({
    compacted: true,
    compactedAt: now,
    ...(preservedAgentId ? { agentId: preservedAgentId } : {}),
    ...(targetRev > 0 ? { revision: targetRev } : {}),
    ...(customInstructions?.trim() ? { customInstructions: customInstructions.trim() } : {}),
    summary,
    transcript: [{ role: "assistant", text: summary, at: now }],
  });

  const nextSnapshot = ExternalCliSnapshotSchema.parse({
    formatVersion: 1,
    adapterKind: snap.adapterKind,
    provider: snap.provider,
    modelId: snap.modelId,
    restoreCapability: "transcript-only",
    cliSessionId: null,
    payloadJson: nextPayloadJson,
    activeLeafId: null,
    savedAt: now,
  });

  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: snap.adapterKind,
      beforeEntries,
      afterEntries: 1,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextPayloadJson),
    },
  };
}

export function compactMockSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "mock" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  let entries: unknown[] = [];
  try {
    const parsed = JSON.parse(snap.entriesJson);
    if (Array.isArray(parsed)) entries = parsed;
  } catch {
    entries = [];
  }
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);
  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "mock",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简，无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }
  const kept = entries.slice(-4);
  const summary = [
    `已压缩 ${beforeEntries - kept.length} 条较早记录，保留最近 ${kept.length} 条记录。`,
    ...(customInstructions?.trim() ? [`保留重点：${customInstructions.trim()}`] : []),
  ].join("\n");
  const nextEntries = [{ type: "compaction", summary, timestamp: new Date().toISOString() }, ...kept];
  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot: SessionSnapshot = {
    ...snap,
    entriesJson: nextEntriesJson,
    savedAt: new Date().toISOString(),
  };
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "mock",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextEntriesJson),
    },
  };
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

export async function buildCandidateInspectionOp(
  ctx: Pick<OpenProjectSession, "engine">,
  candidateWorkspaceDir: string,
  tmpBase: string,
  signal?: AbortSignal,
  prepareSnapshot?: (workspaceDir: string) => Promise<void>,
  compilationCache?: CompilationReceiptCache,
): Promise<{ artifact: BuiltArtifact; design: DesignConstraints } | { errors: string[] }> {
  const workCopy = path.join(tmpBase, "work");
  await copyTrackedWorkspace(candidateWorkspaceDir, workCopy, signal);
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
        errors: compiled.validation.issues
          .filter((i) => i.severity === "error")
          .map((i) => `${i.code}: ${i.message}`),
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
      errors: validation.issues.filter((i) => i.severity === "error").map((i) => `${i.code}: ${i.message}`),
    };
  }
  return {
    design: DesignConstraintsSchema.parse(JSON.parse(await readFile(path.join(workCopy, "design-constraints.json"), "utf8"))),
    artifact: await ctx.engine.build(workCopy, outDir, { timeoutMs: 120_000, ...limits }),
  };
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

export async function playtestCandidateWorkspaceOp(
  host: StudioHostOpsContext,
  params: {
    candidateWorkspaceDir: string;
    seed?: number;
    sceneId?: string;
    viewports?: Array<"desktop" | "mobile">;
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

    if (params.retainBootedCandidate && !params.signal?.aborted && evidence.hookDetected &&
        !consoleErrors.length && !pageErrors.length &&
        profile.viewports.every(viewport => evidence.assertions.some(
          item => item.id === "boot_no_errors" && item.viewportId === viewport.id && item.passed,
        ))) {
      retained = params.retainBootedCandidate({ artifact: built, tmpDir: tmpBase, seed: usedSeed, sceneId: usedSceneId });
    }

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
      summary: promotable
        ? `Candidate playtest passed (${passedCount}/${evidence.assertions.length})`
        : `Candidate playtest found issues (${passedCount}/${evidence.assertions.length}): ${issueDetails.join("; ") || "Promotion gate rejected candidate"}`,
      screenshotDataUrls: frames.map((frame) => frame.dataUrl),
      reviewContext: {
        ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
        ...(candidate.design.signatureMoment ? { signatureMoment: candidate.design.signatureMoment } : {}),
        ...(profile.experienceProbe ? { intendedResult: profile.experienceProbe.expected } : {}),
        ...(worldTheme ? { worldTheme } : {}),
        ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
        ...(briefFidelityChecklist.length > 0 ? { briefFidelityChecklist } : {}),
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
          const errs = candidate.errors;
          return {
            ok: false,
            action: "open",
            errorMessage: `Candidate validation failed: ${errs.join("; ")}`,
            summary: `Candidate validation failed: ${errs.join("; ")}`,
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
          viewport: opened.viewport,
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
        viewport: res.viewport,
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
      return {
        ok: true,
        action: "inspect",
        sessionId: res.sessionId,
        viewport: res.viewport,
        url: res.url,
        snapshot: res.snapshot as Record<string, unknown> | null,
        interactiveElements: res.interactiveElements,
        ...(res.uiLayoutAudit ? { uiLayoutAudit: res.uiLayoutAudit as unknown as Record<string, unknown> } : {}),
        ...(res.sceneAudit ? { sceneAudit: res.sceneAudit as unknown as Record<string, unknown> } : {}),
        ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: res.consoleErrors,
        pageErrors: res.pageErrors,
        summary: `Inspected ${res.sessionId} (${res.viewport}): phase=${res.snapshot?.phase ?? "none"}, ${res.interactiveElements.length} interactive element(s)`,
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
      viewport: cap.viewport,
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

export async function enhancePromptOp(
  host: StudioHostOpsContext,
  rawReq: EnhancePromptRequest,
  opts?: { signal?: AbortSignal; turnToken?: string },
): Promise<EnhancePromptResult> {
  const req = EnhancePromptRequestSchema.parse(rawReq);
  if (!host.codingSessionFactory) {
    throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex、Claude Code 或填写模型 API Key。");
  }
  opts?.signal?.throwIfAborted();

  const active = host.getActiveProject();
  const activeCtx = active && !host.closingProjects.has(active) ? active : null;
  const requestedProjectBinding = Boolean(req.projectId || req.projectSessionId);
  const matchedCtx =
    requestedProjectBinding &&
    activeCtx &&
    (!req.projectId || activeCtx.project.projectId === req.projectId) &&
    (!req.projectSessionId || activeCtx.projectSessionId === req.projectSessionId)
      ? activeCtx
      : null;

  let constraints: DesignConstraints | null = null;
  if (matchedCtx) {
    try {
      const current = host.resolveCurrentSourceRev(matchedCtx);
      constraints = await readDesignConstraintsFromSourceRev(matchedCtx.store, current.sourceRev);
    } catch {
      constraints = null;
    }
  }

  const rawEngineId = matchedCtx ? (req.engineId ?? matchedCtx.project.engineId) : (req.engineId ?? "three-3d");
  const engineId: EngineId =
    rawEngineId === "phaser-2d" || rawEngineId === "godot-4" || rawEngineId === "three-3d"
      ? rawEngineId
      : "three-3d";
  const projectName = req.projectName?.trim() || matchedCtx?.project.name || undefined;
  const artDirection = constraints?.artDirection ?? null;
  const artDirectionHint = formatArtDirectionHint(artDirection);

  const is3dOrGodot = engineId === "three-3d" || engineId === "godot-4";
  const preparingOriginal = req.scope === "prepare-original";
  const inferredLookSpec = is3dOrGodot && !preparingOriginal
    ? resolveLookSpecForPrompt(req.prompt, engineId, artDirectionHint)
    : undefined;
  const lookPreset = matchedCtx?.project.lookPreset ?? inferredLookSpec?.presetId;
  const worldTheme =
    matchedCtx?.project.worldTheme ??
    inferredLookSpec?.worldTheme ??
    (is3dOrGodot && !preparingOriginal ? resolveWorldThemeForPrompt(req.prompt, lookPreset, artDirectionHint) : undefined);

  const summaryLines: string[] = [];
  if (constraints?.gameTitle) summaryLines.push(`Game Title: ${constraints.gameTitle}`);
  if (constraints?.coreFantasy) summaryLines.push(`Core Fantasy: ${constraints.coreFantasy}`);
  if (constraints?.coreLoop) summaryLines.push(`Core Loop: ${constraints.coreLoop}`);
  if (constraints?.signatureMoment) summaryLines.push(`Signature Moment: ${constraints.signatureMoment}`);
  if (constraints?.lockedRules?.length) {
    summaryLines.push(
      `Locked Rules:\n${constraints.lockedRules.map((rule) => `- ${rule.statement}`).join("\n")}`,
    );
  }
  const existingSummary = summaryLines.length > 0 ? summaryLines.join("\n") : undefined;

  const { systemPrompt, userPrompt } = buildDirectorPromptEnhancerMessages({
    rawPrompt: req.prompt,
    engineId,
    ...(req.scope ? { scope: "first-playable" as const } : {}),
    ...(preparingOriginal ? { preparingOriginal: true } : {}),
    ...(projectName ? { projectName } : {}),
    ...(lookPreset ? { lookPreset } : {}),
    ...(worldTheme ? { worldTheme } : {}),
    ...(artDirection ? { artDirection } : {}),
    ...(existingSummary ? { existingSummary } : {}),
  });

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-enhance-"));
  const isolatedWorkspaceDir = path.join(tmpRoot, "workspace");
  const isolatedPrivateTmpDir = path.join(tmpRoot, "tmp");
  try {
    await mkdir(isolatedWorkspaceDir, { recursive: true, mode: 0o700 });
    await mkdir(isolatedPrivateTmpDir, { recursive: true, mode: 0o700 });
    opts?.signal?.throwIfAborted();

    const sessionProject: ProjectMeta = matchedCtx
      ? {
          ...matchedCtx.project,
          name: projectName ?? matchedCtx.project.name,
          engineId,
          ...(lookPreset ? { lookPreset } : {}),
          ...(worldTheme ? { worldTheme } : {}),
        }
      : {
          projectId: `enhance-${randomUUID().slice(0, 8)}`,
          name: projectName ?? "Untitled Game",
          engineId,
          skeletonId: "blank",
          ...(lookPreset ? { lookPreset } : {}),
          ...(worldTheme ? { worldTheme } : {}),
          servingProfile: "standard-static",
          createdAt: new Date().toISOString(),
        };

    const session = await host.codingSessionFactory({
      project: sessionProject,
      workspaceDir: isolatedWorkspaceDir,
      ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
    });
    opts?.signal?.throwIfAborted();

    const attemptId = `enhance-${randomUUID().slice(0, 8)}`;
    const commandId = `studio-enhance-${randomUUID().slice(0, 8)}`;
    const enhanceRequestId = req.requestId?.trim() || opts?.turnToken || attemptId;
    let streamedChars = 0;
    const res = await session.run(
      {
        attemptId,
        mode: "text",
        baseRevision: 0,
        baselineArtDirection: artDirection,
        skills: [],
        workspaceDir: isolatedWorkspaceDir,
        privateTmpDir: isolatedPrivateTmpDir,
        systemPrompt,
        userPrompt,
        command: {
          commandId,
          projectId: sessionProject.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "edit",
          prompt: req.prompt,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
      (ev) => {
        if (ev.type === "assistant_delta" && ev.text) {
          streamedChars += ev.text.length;
          host.emit(
            {
              type: "enhance_prompt_delta",
              requestId: enhanceRequestId,
              delta: ev.text,
              totalChars: streamedChars,
            },
            attemptId,
            enhanceRequestId,
          );
        }
      },
    );
    await session.awaitSettled(attemptId);

    if (opts?.signal?.aborted || res.cancelled) {
      const abortErr = new Error("已取消 Prompt 扩写");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (res.errorMessage) {
      throw new Error(res.errorMessage);
    }
    if (!res.settled || res.disposition !== "settled") {
      throw new Error("AI 扩写未完整结束。");
    }

    const enhancedPrompt = stripOuterMarkdownFence(res.finalText);
    if (!enhancedPrompt) {
      throw new Error("AI 未返回扩写结果，请稍后重试。");
    }

    return EnhancePromptResultSchema.parse({
      originalPrompt: req.prompt,
      enhancedPrompt,
      ...(res.provider ? { provider: res.provider } : {}),
      ...(res.modelId ? { modelId: res.modelId } : {}),
      ...(typeof res.costUsd === "number" && Number.isFinite(res.costUsd) && res.costUsd >= 0
        ? { costUsd: res.costUsd }
        : {}),
      ...(typeof res.inputTokens === "number" && Number.isInteger(res.inputTokens) && res.inputTokens >= 0
        ? { inputTokens: res.inputTokens }
        : {}),
      ...(typeof res.outputTokens === "number" && Number.isInteger(res.outputTokens) && res.outputTokens >= 0
        ? { outputTokens: res.outputTokens }
        : {}),
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveInitialTurnProject(
  project: ProjectMeta, revision: number, prompt: string, artDirectionHint?: string,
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

export async function submitPlanTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitPlanTurnRequest,
  turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
): Promise<StudioPlanTurnResult> {
  const toolSurface = resolveHostToolSurface(turnOpts?.toolSurface);
  const req = SubmitPlanTurnRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (!host.codingSessionFactory) {
    throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
  }
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  return host.trackProjectWrite<StudioPlanTurnResult>(ctx, turnToken, async (abortController) => {
    const { revision: baseRevision, sourceRev: baseSourceRev } = assertPlanBaselineOp(
      host, ctx, req.expectedRevision, req.expectedCasVersion,
    );
    const attemptId = `plan-${randomUUID().slice(0, 8)}`;
    const constraints = await readDesignConstraintsFromSourceRev(ctx.store, baseSourceRev);
    const artDirectionHint = formatArtDirectionHint(constraints?.artDirection);
    const planProject = resolveInitialTurnProject(ctx.project, baseRevision, req.prompt, artDirectionHint);
    const skills = await host.listSkillsForProject(ctx);
    const invoked = resolveInvokedSkills(
      req.prompt,
      skills,
      planProject,
      artDirectionHint ? { artDirectionHint } : undefined,
    );

    const staging = await ctx.store.createIsolatedStagingFromSourceRev(
      baseSourceRev,
      host.externalStagingBaseDir ? { externalBaseDir: host.externalStagingBaseDir } : undefined,
    );
    let res: Awaited<ReturnType<CodingSession["run"]>>;
    try {
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const existingSnap = baseRevision > 0
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, baseRevision) ?? undefined)
        : undefined;
      const session = await host.codingSessionFactory!({
        project: planProject,
        workspaceDir: ctx.canonicalWorkspaceDir,
        toolSurface,
        ...(turnToken ? { turnToken } : {}),
        ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
      });
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const commandId = `studio-plan-${randomUUID().slice(0, 8)}`;
      host.emit({
        type: "turn_started", commandId, attemptId, baseRevision, timestamp: new Date().toISOString(),
      }, attemptId, turnToken);
      res = await session.run(
        {
          attemptId,
          mode: "plan",
          ...(req.effortMode ? { effortMode: req.effortMode } : {}),
          baseRevision,
          baseSourceRev,
          baselineArtDirection: constraints?.artDirection ?? null,
          skills: toCodingSkills(skills),
          ...(req.questionnaireAnswers ? { questionnaireAnswers: req.questionnaireAnswers } : {}),
          ...(req.questionnaireQuestions ? { questionnaireQuestions: req.questionnaireQuestions } : {}),
          workspaceDir: staging.stagingWorkspace,
          privateTmpDir: staging.privateTmpDir,
          systemPrompt: [
            `You are planning edits for Press Make project "${ctx.project.name}" (${ctx.project.engineId}).`,
            toolSurface === "unified"
              ? "You are in STRICT READ-ONLY PLAN MODE. Inspect files, optionally ask 1-3 crisp multiple-choice questions via pressmake_plan (action: \"ask_questionnaire\"), and submit a concrete plan via pressmake_plan (action: \"submit_plan\")."
              : "You are in STRICT READ-ONLY PLAN MODE. Inspect files, optionally ask 1-3 crisp multiple-choice questions via pressmake_ask_questionnaire, and submit a concrete plan via pressmake_submit_plan.",
            [
              toolSurface === "unified"
                ? "Whenever planning a new game or any major visual/gameplay feature, populate `directorSpec` thoroughly inside `pressmake_plan` (`action: \"submit_plan\"`) (with NO artificial low word/character limit):"
                : "Whenever planning a new game or any major visual/gameplay feature, populate `directorSpec` thoroughly inside `pressmake_submit_plan` (with NO artificial low word/character limit):",
              "- `openingShot`: Exact first-2-seconds camera framing, foreground hero, moving mid-ground landmark, far horizon silhouette, live attract-mode menu composition, and 9:16 mobile portrait legibility.",
              "- `paletteAndLighting`: Concrete sky/key-light/shadow color triad, surface palette, dynamic lighting, and shading/post-pass recipe.",
              "- `landmarksAndLife`: 3-6 unmistakable landmarks and continuous living ambient motion (trains, crowds, flags, birds, windmills, waterfalls, beacons).",
              "- `distinctSilhouettes`: Distinct silhouettes and liveries for player hero (prioritizing 3rd-person back/shoulder/tail details) and rival/enemy classes.",
              "- `feelAndSecondaryMotion`: Concrete physics/tuning numbers, single-table physics/visual/audio coupling, secondary inertia motion, and impact/feedback cues.",
              "- `moduleContract`: Coordinate conventions, shared state/physics table, and single-source event bus contract.",
              "- `verificationChecklist`: 5-8 game-specific failure-mode QA checks to inspect on desktop and mobile screenshots during candidate playtest.",
            ].join("\n"),
            ...(constraints ? [formatDesignConstraintsPromptBlock(constraints)] : []),
            ...(planProject !== ctx.project && planProject.engineId === "three-3d" && planProject.lookPreset
              ? ["Use the proposed LookSpec below for the plan. The first build applies it to an untouched starter src/look-spec.json."]
              : []),
            invoked.block,
          ].filter(Boolean).join("\n\n"),
          userPrompt: req.prompt,
          ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
          ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
          command: {
            commandId,
            projectId: ctx.project.projectId,
            expectedRevision: baseRevision,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: ctx.ledger.getProject(ctx.project.projectId)?.pointers.workerEpoch ?? 1,
            kind: "edit",
            prompt: req.prompt,
            ...(req.selectedObject ? { selectedObject: req.selectedObject } : {}),
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
          signal: abortController.signal,
        },
        (ev) => host.emit(ev, attemptId),
      );
      await session.awaitSettled(attemptId);

      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, baseSourceRev);
    } finally {
      await staging.cleanup().catch(() => {});
    }

    abortController.signal.throwIfAborted();
    host.assertNotClosing(ctx);
    assertPlanBaselineOp(host, ctx, req.expectedRevision, req.expectedCasVersion);
    const ok = res.settled && !res.cancelled && !res.errorMessage;
    const boundPlan = ok && res.plan
      ? ExecutionPlanProposalSchema.parse({
          ...res.plan, planId: randomUUID(), baseSourceRev, baseRevision, prompt: req.prompt,
        })
      : undefined;
    if (ok) {
      const reply = [
        res.finalText.trim(),
        ...(boundPlan ? [boundPlan.title, boundPlan.summary, ...boundPlan.steps.map((step) => `${step.title} — ${step.detail}`)] : []),
        ...(res.questionnaire?.questions.map((question) => question.question) ?? []),
      ].filter(Boolean).join("\n");
      ctx.ledger.appendVisibleChat(
        ctx.project.projectId, baseRevision, req.expectedCasVersion,
        createVisibleChatTurn(req.prompt, reply || "规划完成（未提出修改步骤）。", res.snapshot.adapterKind),
      );
    }
    if (boundPlan) {
      host.pendingPlans.set(boundPlan.planId, {
        projectId: ctx.project.projectId,
        projectSessionId: ctx.projectSessionId,
        baseCasVersion: req.expectedCasVersion,
        plan: structuredClone(boundPlan),
        invokedSkillsFingerprint: invoked.fingerprint,
        selectedObject: req.selectedObject,
        questionnaireAnswers: req.questionnaireAnswers,
        questionnaireQuestions: req.questionnaireQuestions,
      });
      if (host.pendingPlans.size > 16) {
        const oldest = host.pendingPlans.keys().next().value;
        if (oldest) host.pendingPlans.delete(oldest);
      }
    }

    return {
      attemptId,
      ok,
      ...(res.cancelled ? { cancelled: true } : {}),
      baseRevision,
      baseSourceRev,
      finalText: res.finalText,
      ...(boundPlan ? { plan: boundPlan } : {}),
      ...(ok && res.questionnaire ? { questionnaire: { ...res.questionnaire, baseSourceRev } } : {}),
      usage: {
        provider: res.provider,
        modelId: res.modelId,
        inputTokens: res.inputTokens,
        ...(res.cachedInputTokens ? { cachedInputTokens: res.cachedInputTokens } : {}),
        ...(res.contextInputTokens ? { contextInputTokens: res.contextInputTokens } : {}),
        outputTokens: res.outputTokens,
        costUsd: res.costUsd,
      },
      ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
    };
  });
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

export async function submitAgentTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitAgentTurnRequest,
  turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
): Promise<TurnExecutionResult> {
  const toolSurface = resolveHostToolSurface(turnOpts?.toolSurface);
  const req = SubmitAgentTurnRequestSchema.parse(rawReq);
  if (req.approvedPlanId && !host.getActiveProject()) throw new PlanStaleError();
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  if (!req.approvedPlanId) host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  if (
    req.approvedPlanId &&
    turnToken &&
    [...host.pendingWrites].some((write) => write.turnToken === turnToken)
  ) {
    throw new PlanStaleError();
  }
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const initialApproved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
    if (
      !req.approvedPlanId &&
      req.expectedBaseSourceRev &&
      req.expectedBaseSourceRev !== host.resolveCurrentSourceRev(ctx).sourceRev
    ) {
      throw new PlanStaleError();
    }
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before AI edit: ${ctx.repairReason ?? "unknown"}`);
    }
    if (req.resumeFromCandidateSourceRev && req.resumeCandidateBaseline && req.authorizedRuleChangeIds?.length) {
      const kind = req.expectedRevision === 0 ? "create" : "edit";
      const now = Date.now();
      return host.runOrchestratedTurn({
        ctx,
        kind,
        turnToken,
        abortController,
        toolSurface,
        recordVisibleChat: true,
        visibleUserPrompt: req.originalPrompt ?? req.prompt,
        resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev,
        resumeCandidateBaseline: req.resumeCandidateBaseline,
        authorizedRuleChangeIds: req.authorizedRuleChangeIds,
        command: {
          commandId: `studio-approve-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch,
          ...(kind === "create" ? { kind, expectedRevision: 0 } : { kind, expectedRevision: req.expectedRevision }),
          prompt: req.prompt,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 120 * 60_000).toISOString(),
        },
      });
    }
    if (!host.codingSessionFactory) {
      throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const currentBase = host.resolveCurrentSourceRev(ctx);
    const sealedConstraints = await readDesignConstraintsFromSourceRev(ctx.store, currentBase.sourceRev);
    const originalCreateRequest = req.originalPrompt ?? initialApproved?.plan.prompt ?? req.prompt;
    const preparedPrompt = ctx.project.preparedOriginal && currentBase.revision === 0 &&
      sealedConstraints?.creatorRequest === originalCreateRequest ? sealedConstraints.firstPlayablePrompt : undefined;
    const turnPrompt = initialApproved?.plan.prompt ?? preparedPrompt ?? req.prompt;
    const artDirectionHint = formatArtDirectionHint(sealedConstraints?.artDirection);
    let skills = await host.listSkillsForProject(ctx);
    let invoked = resolveInvokedSkills(
      turnPrompt,
      skills,
      resolveInitialTurnProject(ctx.project, currentBase.revision, turnPrompt, artDirectionHint),
      artDirectionHint ? { artDirectionHint } : undefined,
    );
    if (initialApproved && initialApproved.invokedSkillsFingerprint !== invoked.fingerprint) {
      throw new PlanStaleError();
    }
    const revisionMatches = sync !== null && (sync.previewRev ?? 0) === req.expectedRevision;
    const casMatches = sync !== null && sync.casVersion === req.expectedCasVersion;
    abortController.signal.throwIfAborted();
    if (
      revisionMatches &&
      casMatches &&
      !ctx.project.preparedOriginal &&
      ctx.project.skeletonId === "blank" &&
      (ctx.project.engineId === "three-3d" || ctx.project.engineId === "godot-4") &&
      !ctx.project.lookPreset &&
      !ctx.project.sceneAuditPolicy &&
      sync?.previewRev === null &&
      originalCreateRequest.trim().length > 0
    ) {
      await bindInitialBlankProjectPolicyForTurnOp(
        host,
        ctx,
        originalCreateRequest,
        artDirectionHint,
        { expectedCasVersion: req.expectedCasVersion, signal: abortController.signal },
      );
      invoked = resolveInvokedSkills(
        turnPrompt,
        skills,
        ctx.project,
        artDirectionHint ? { artDirectionHint } : undefined,
      );
    }
    let inTurnVerifiedPlaytest: CachedVerifiedCandidatePlaytest | null = null;
    let inTurnPlaytestCacheRoot: string | null = null;
    const turnPlaySessionIds = new Set<string>();
    const playSessionLifetime = new AbortController();
    let interactiveOrder = 0;
    const retainCandidate = (workspaceDir: string | undefined) => {
      if (!turnToken || !sync || req.expectedRevision !== 0 || !workspaceDir || workspaceDir === ctx.canonicalWorkspaceDir) {
        return undefined;
      }
      const order = ++interactiveOrder;
      return (candidate: BuiltInteractiveCandidate) => host.offerInteractiveCandidate(ctx, {
        ...candidate, order, turnToken, casVersion: currentBase.casVersion, workerEpoch: sync.workerEpoch,
      });
    };
    const pendingPlaySessionActions = new Set<Promise<StudioPlaySessionActionResult>>();
    const cleanupTurnPlaySessions = async () => {
      playSessionLifetime.abort();
      await Promise.allSettled([...pendingPlaySessionActions]);
      const ids = [...turnPlaySessionIds];
      turnPlaySessionIds.clear();
      const manager = host.getPlaySessionManager();
      await Promise.allSettled(ids.map((id) => manager?.close({ sessionId: id })));
      await Promise.allSettled(ids.map((id) => host.cleanupPlaySessionTmpDir(id)));
      await Promise.allSettled([...host.playSessionTmpPendingCleanup]);
    };
    const onAbortPlaySessions = () => {
      if (turnToken) host.discardInteractiveCandidate(turnToken);
      void cleanupTurnPlaySessions();
    };
    abortController.signal.addEventListener("abort", onAbortPlaySessions, { once: true });
    const artwork = preparedPrompt && sealedConstraints && revisionMatches && casMatches
      ? startDirectorArtwork({ host, ctx, constraints: sealedConstraints, turnToken, signal: abortController.signal })
      : undefined;
    const preparePreviewSnapshot = currentBase.revision === 0
      ? async (workspaceDir: string) => {
          await artwork?.apply(workspaceDir);
          await removeUnapprovedInitialLocks(workspaceDir, sealedConstraints, req.authorizedRuleChangeIds);
        }
      : artwork?.apply;
    try {
      const session = await host.codingSessionFactory!({
        project: ctx.project,
        workspaceDir: ctx.canonicalWorkspaceDir,
        toolSurface,
        ...(turnToken ? { turnToken } : {}),
        ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
        ...(host.simulateGame ? {
          simulateGame: (opts: SimulateGameRequest) => simulateCandidateWorkspaceOp(host, {
            ...opts,
            signal: opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
          }),
        } : {}),
        playtestCandidate: (opts) => {
          const retainBootedCandidate = retainCandidate(opts?.candidateWorkspaceDir);
          return playtestCandidateWorkspaceOp(host, {
            candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir,
            ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
            ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
            ...(opts?.viewports ? { viewports: opts.viewports } : {}),
            ...(turnToken ? { turnToken } : {}),
            trustedCreatorRequest: sealedConstraints?.creatorRequest ?? originalCreateRequest,
            ...(initialApproved?.plan.directorSpec?.verificationChecklist?.length
              ? { approvedDirectorChecklist: initialApproved.plan.directorSpec.verificationChecklist }
              : {}),
            signal: opts?.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
            ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
            ...(retainBootedCandidate ? { retainBootedCandidate } : {}),
            onVerifiedEvidence: async (verified) => {
              const nextCacheRoot = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-pt-cache-"));
              const nextEvDir = path.join(nextCacheRoot, "evidence");
              try {
                await cp(verified.evidenceDir, nextEvDir, { recursive: true });
                const prevRoot = inTurnPlaytestCacheRoot;
                inTurnPlaytestCacheRoot = nextCacheRoot;
                inTurnVerifiedPlaytest = {
                  artifactDigestHex: verified.artifactDigestHex,
                  seed: verified.seed,
                  startSceneId: verified.startSceneId,
                  testSuiteVersion: verified.testSuiteVersion,
                  profileFingerprint: canonicalProfileFingerprint(verified.profile),
                  evidenceDir: nextEvDir,
                  evidenceBaseDir: nextCacheRoot,
                  origEvidenceDir: verified.evidenceDir,
                  evidence: structuredClone(verified.evidence),
                };
                if (prevRoot) {
                  await rm(prevRoot, { recursive: true, force: true }).catch(() => {});
                }
              } catch {
                await rm(nextCacheRoot, { recursive: true, force: true }).catch(() => {});
              }
            },
          });
        },
        playSession: (args) => {
          const onCandidate = args.action === "open" ? retainCandidate(args.candidateWorkspaceDir) : undefined;
          const pending = host.handlePlaySessionAction(
            {
              ...args,
              ...(args.action === "open"
                ? { candidateWorkspaceDir: args.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir }
                : {}),
            },
            {
              sessionIds: turnPlaySessionIds,
              signal: playSessionLifetime.signal,
              ...(preparePreviewSnapshot ? { beforeBuild: preparePreviewSnapshot } : {}),
              ...(onCandidate ? { onCandidate } : {}),
            },
          );
          pendingPlaySessionActions.add(pending);
          return pending.finally(() => { pendingPlaySessionActions.delete(pending); });
        },
      });
      if (initialApproved) {
        skills = await host.listSkillsForProject(ctx);
        const rechecked = resolveInvokedSkills(
          turnPrompt,
          skills,
          ctx.project,
          artDirectionHint ? { artDirectionHint } : undefined,
        );
        if (rechecked.fingerprint !== initialApproved.invokedSkillsFingerprint) throw new PlanStaleError();
        invoked = rechecked;
      }
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const approved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
      const selectedObject = approved ? approved.selectedObject : req.selectedObject;
      const approvedPlanContext = approved
        ? [
            "Implement this creator-approved plan.",
            approved.plan.title,
            approved.plan.summary,
            formatDirectorSpecPromptBlock(approved.plan.directorSpec),
            ...approved.plan.steps.map((step, index) => `${index + 1}. ${step.title} — ${step.detail}`),
            formatQuestionnaireAnswers(approved.questionnaireAnswers, approved.questionnaireQuestions),
          ].filter(Boolean).join("\n")
        : undefined;
      const isInitialCreate = req.expectedRevision === 0;
      const workerEpoch = ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch;
      const res = await host.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: session,
        recordVisibleChat: true,
        ...(req.originalPrompt ? { visibleUserPrompt: req.originalPrompt } : {}),
        ...(req.effortMode ? { effortMode: req.effortMode } : {}),
        ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
        toolSurface,
        tryReuseVerifiedEvidence: async (reuseReq) => {
          const cached = inTurnVerifiedPlaytest;
          if (!cached) return null;
          if (
            cached.artifactDigestHex !== reuseReq.artifactDigestHex ||
            cached.seed !== reuseReq.seed ||
            cached.startSceneId !== reuseReq.startSceneId ||
            cached.testSuiteVersion !== reuseReq.testSuiteVersion ||
            cached.profileFingerprint !== canonicalProfileFingerprint(reuseReq.profile)
          ) {
            return null;
          }
          return relocateVerifiedPlaytestEvidence(
            cached,
            reuseReq.evidenceOutDir,
            reuseReq.evidenceBaseDir,
          );
        },
        ...(isInitialCreate && ctx.project.skeletonId === "blank" && ctx.project.archetypeId
          ? { originalRequest: originalCreateRequest } : {}),
        skills: toCodingSkills(skills),
        ...(invoked.block || artwork || preparedPrompt ? { extraSystemPromptBlocks: [
          invoked.block,
          preparedPrompt ? 'Once a small complete gameplay loop runs, use pressmake_verify with action "play_session" and sessionAction "open" (or pressmake_play_session with action "open") before adding optional polish. After opening, use real controls to exercise the primary action and restart. This makes the same build available for the creator to try.' : undefined,
          artwork?.guidance,
        ].filter(
          (block): block is string => Boolean(block),
        ) } : {}),
        ...(artwork ? { applyReadyDirectorArtwork: artwork.apply } : {}),
        ...(approvedPlanContext ? { approvedPlanContext } : {}),
        ...(req.approvedPlanId ? { consumePlanId: req.approvedPlanId } : {}),
        ...(req.authorizedRuleChangeIds ? { authorizedRuleChangeIds: req.authorizedRuleChangeIds } : {}),
        ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
        ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
        ...(req.resumeFromCandidateSourceRev
          ? { resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev }
          : {}),
        ...(req.resumeCandidateBaseline ? { resumeCandidateBaseline: req.resumeCandidateBaseline } : {}),
        ...(req.resumeFailureContext ? { resumeFailureContext: req.resumeFailureContext } : {}),
        maxAiRepairRounds: Math.min(2, req.maxAiRepairRounds ?? 2),
        command: isInitialCreate
          ? {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "create",
              prompt: turnPrompt,
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: req.expectedRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "edit",
              prompt: turnPrompt,
              ...(selectedObject ? { selectedObject } : {}),
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            },
      }).catch((err) => {
        if (approved && err instanceof LedgerConflictError) throw new PlanStaleError();
        throw err;
      });
      if (res.generatedImages?.length) {
        for (const img of res.generatedImages) {
          const clean = img.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
          const hash = sha256Hex(Buffer.from(clean, "base64"));
          host.verifiedInlineImages.set(hash, {
            provider:
              img.source === "gemini-image"
                ? "google"
                : img.source === "codex-inline"
                  ? "codex-cli"
                  : "ai-inline",
            model:
              img.source === "gemini-image"
                ? "gemini-image"
                : img.source === "codex-inline"
                  ? "codex-image"
                  : "inline-image",
            ...(img.prompt ? { prompt: img.prompt } : {}),
          });
          if (host.verifiedInlineImages.size > 64) {
            const first = host.verifiedInlineImages.keys().next().value;
            if (first) host.verifiedInlineImages.delete(first);
          }
        }
      }
      return res;
    } finally {
      abortController.signal.removeEventListener("abort", onAbortPlaySessions);
      artwork?.close();
      await cleanupTurnPlaySessions();
      if (inTurnPlaytestCacheRoot) {
        await rm(inTurnPlaytestCacheRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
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
            const shared = await runHostSharedVerificationIfDeclared({ ctx, revision,
              compilationCache: host.compilationCache, loadVerifiedBuiltArtifact: async () => p.artifact, signal: ac.signal });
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
          return { ...evidence,
            ...(passed ? {} : { promotable: false, verificationLevel: "failed" as const }),
            assertions: [...evidence.assertions.filter((item) => item.id !== SHARED_SHIP_ASSERTION_ID), {
              id: SHARED_SHIP_ASSERTION_ID, viewportId: evidence.environments[0]!.viewportId,
              name: "Signed shared browser verification", mandatory: true, passed, message,
            }],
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

export async function updateBlankProjectConstraintsOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  expectedCasVersion: number,
  updateConstraints: (workspaceDir: string) => Promise<unknown>,
  signal: AbortSignal,
): Promise<TurnExecutionResult> {
  const projectId = ctx.project.projectId;
  const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(projectId);
  let committedVersion: number | undefined;
  try {
    const sync = ctx.ledger.getProjectSyncState(projectId)!;
    if (
      sync.previewRev !== null ||
      sync.casVersion !== expectedCasVersion ||
      !sync.baselineSourceRev
    ) {
      throw new LedgerConflictError("Project baseline changed before saving instructions");
    }
    const previousSourceRev = sync.baselineSourceRev;
    await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
    const staged = await ctx.store.createIsolatedStagingFromSourceRev(previousSourceRev);
    try {
      await updateConstraints(staged.stagingWorkspace);
      signal.throwIfAborted();
      const { sourceRev } = await ctx.store.snapshotSource(staged.stagingWorkspace);
      if (sourceRev === previousSourceRev) return { attemptId: leaseId, committed: true, keptRevision: null };

      await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        try {
          await ctx.store.restoreSource(sourceRev, ctx.canonicalWorkspaceDir, {
            beforeApply: async () => {
              await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
              signal.throwIfAborted();
              host.assertNotClosing(ctx);
              committedVersion = ctx.ledger.commitUpdatedBaseline({
                projectId, leaseId, workerEpoch, expectedCasVersion, previousSourceRev, sourceRev,
              });
            },
          });
        } catch (err) {
          if (committedVersion === undefined && err instanceof SandboxViolationError) {
            await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
          }
          throw err;
        }
        ctx.ledger.completeWorkspaceSync({
          projectId, attemptId: leaseId, expectedWorkerEpoch: workerEpoch, expectedCasVersion: committedVersion!,
        });
      });
    } finally {
      await staged.cleanup().catch(() => {});
    }
    return { attemptId: leaseId, committed: true, keptRevision: null };
  } catch (err) {
    if (err instanceof WorkspaceEditConflictError) {
      const conflict = {
        attemptId: leaseId, keptRevision: null, workspaceConflict: err.workspaceConflict,
      };
      host.emit({
        type: "turn_failed", ...conflict, code: err.code, message: err.message, timestamp: new Date().toISOString(),
      }, leaseId);
      return { ...conflict, committed: false, errorCode: err.code, errorMessage: err.message };
    }
    if (committedVersion === undefined) throw err;
    return { attemptId: leaseId, committed: true, keptRevision: null, workspaceSyncPending: true };
  } finally {
    host.safeReleaseMaintenanceLease(ctx, leaseId);
  }
}

export async function updateLockedRulesOp(
  host: StudioHostOpsContext,
  rawReq: UpdateLockedRulesRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult> {
  const req = UpdateLockedRulesRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before updating rules: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const updateConstraints = (workspaceDir: string) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    return ops.updateJsonFile("design-constraints.json", (parsed) => {
      const current = DesignConstraintsSchema.parse(parsed);
      const next: DesignConstraints = { ...current, lockedRules: req.lockedRules };
      if (req.customInstructions !== undefined) {
        const instructions = req.customInstructions.trim();
        if (instructions) next.customInstructions = instructions;
        else delete next.customInstructions;
      }
      return DesignConstraintsSchema.parse(next);
    });
  };

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    if (req.expectedRevision === 0) {
      return updateBlankProjectConstraintsOp(host, ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
    }
    const prior = ctx.ledger.getRevision(ctx.project.projectId, req.expectedRevision);
    const constraints = prior ? await readDesignConstraintsFromSourceRev(ctx.store, prior.sourceRev) : null;
    const baselineIds = constraints?.lockedRules.map((r) => r.id) ?? [];
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const baseSession = createDeterministicStudioSession(existingSnap);
    const ruleUpdaterSession: CodingSession = {
      adapterKind: baseSession.adapterKind,
      async run(runReq) {
        await updateConstraints(runReq.workspaceDir);
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText:
            req.customInstructions !== undefined
              ? `Updated design constraints (${req.lockedRules.length} pinned rules & project instructions)`
              : `Updated locked design rules (${req.lockedRules.length} pinned)`,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "pressmake-local",
          modelId: "rule-pin",
          snapshot: await baseSession.exportSnapshot(),
        };
      },
      cancel: (id) => baseSession.cancel(id),
      awaitSettled: (id) => baseSession.awaitSettled(id),
      exportSnapshot: () => baseSession.exportSnapshot(),
      restore: (s) => baseSession.restore(s),
    };

    return host.runOrchestratedTurn({
      ctx,
      kind: "edit",
      turnToken,
      abortController,
      sessionOverride: ruleUpdaterSession,
      metadataOnly: true,
      authorizedRuleChangeIds: [...new Set([...baselineIds, ...req.lockedRules.map((r) => r.id)])],
      allowCustomInstructionsChange: req.customInstructions !== undefined,
      maxAiRepairRounds: 0,
      command: {
        commandId: `studio-rules-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "edit",
        prompt: `Update pinned rules (${req.lockedRules.length})`,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
  });
}

export async function updateArtDirectionOp(
  host: StudioHostOpsContext,
  rawReq: UpdateArtDirectionRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult> {
  const req = UpdateArtDirectionRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before updating Art Style Bible: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const nextArtDirection: ArtDirection | null = req.artDirection
    ? { ...req.artDirection, updatedAt: new Date().toISOString() }
    : null;

  const updateConstraints = (workspaceDir: string) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    return ops.updateJsonFile("design-constraints.json", (parsed) => {
      const current = DesignConstraintsSchema.parse(parsed);
      const next: DesignConstraints = { ...current };
      if (nextArtDirection) {
        next.artDirection = nextArtDirection;
      } else {
        delete next.artDirection;
      }
      return DesignConstraintsSchema.parse(next);
    });
  };

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    if (req.expectedRevision === 0) {
      return updateBlankProjectConstraintsOp(host, ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
    }
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const baseSession = createDeterministicStudioSession(existingSnap);
    const artUpdaterSession: CodingSession = {
      adapterKind: baseSession.adapterKind,
      async run(runReq) {
        await updateConstraints(runReq.workspaceDir);
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: nextArtDirection
            ? `Updated Art Style Bible (${nextArtDirection.presetId})`
            : "Cleared Art Style Bible",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "pressmake-local",
          modelId: "art-bible",
          snapshot: await baseSession.exportSnapshot(),
        };
      },
      cancel: (id) => baseSession.cancel(id),
      awaitSettled: (id) => baseSession.awaitSettled(id),
      exportSnapshot: () => baseSession.exportSnapshot(),
      restore: (s) => baseSession.restore(s),
    };

    return host.runOrchestratedTurn({
      ctx,
      kind: "edit",
      turnToken,
      abortController,
      sessionOverride: artUpdaterSession,
      metadataOnly: true,
      allowArtDirectionChange: true,
      maxAiRepairRounds: 0,
      command: {
        commandId: `studio-artbible-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "edit",
        prompt: nextArtDirection
          ? `Update Art Style Bible (${nextArtDirection.presetId})`
          : "Clear Art Style Bible",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
  });
}
