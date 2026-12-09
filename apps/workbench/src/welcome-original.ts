import type { AiSettings, ArtRecipeFamilyId } from "@pressmake/protocol";
import { ART_RECIPE_SHORT_NAMES } from "./studio-ux/fast-brief-bar.js";
import type { ManagedProjectSummary, StudioProjectSnapshot } from "./types.js";

export const WELCOME_ORIGINAL_DRAFT_STORAGE_KEY = "pressmake.welcomeOriginalDraft.v1";
export const WELCOME_ORIGINAL_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const WELCOME_ORIGINAL_PREPARATION_TTL_MS = 15 * 60 * 1000;
export const WELCOME_ORIGINAL_SLOW_HINT_MS = 10_000;

export type WelcomeOriginalPhase =
  | "idle"
  | "received"
  | "preparing"
  | "creating"
  | "handoff"
  | "cancelled"
  | "failed";

export type WelcomeOriginalCancelReason =
  | "button"
  | "input"
  | "style"
  | "attachments"
  | "project_switch"
  | "ai_config"
  | "leave"
  | "other";

export type WelcomeOriginalRecoveryStage =
  | "preparing"
  | "cancelled"
  | "failed"
  | "prepared"
  | "reprepare_required"
  | "creating"
  | "disk_recovery"
  | "created"
  | "handed_off";

export type WelcomeOriginalCreateErrorKind =
  | "expired"
  | "incomplete"
  | "mismatch"
  | "disk_unverified"
  | "other";

export type WelcomeOriginalRecoveryAction =
  | "retry"
  | "reprepare"
  | "continue_create"
  | "verify_create"
  | "open_project"
  | "restore_input"
  | "dismiss";

export interface WelcomeOriginalDraftRecord {
  readonly schemaVersion: 1;
  readonly rawPrompt: string;
  readonly decoratedPrompt: string;
  readonly style: ArtRecipeFamilyId | null;
  readonly stage: WelcomeOriginalRecoveryStage;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
  readonly aiFingerprint?: string;
  readonly hostSignature?: string;
  readonly preparationId?: string;
  readonly creationId?: string;
  readonly preparedAtMs?: number;
  readonly preparationExpiresAtMs?: number;
  readonly engineId?: "phaser-2d" | "three-3d" | "godot-4";
  readonly projectName?: string;
  readonly projectId?: string;
  readonly workspaceDir?: string;
  readonly expectedWorkspaceDir?: string;
  readonly lastErrorCode?: string;
  readonly lastErrorMessage?: string;
  readonly attachmentDraftKey?: string;
  readonly attachmentCount?: number;
  readonly attemptId?: string;
}

export interface WelcomeOriginalCopy {
  readonly stageReceived: string;
  readonly stagePreparing: string;
  readonly stagePreparingStreaming: string;
  readonly stagePreparingSlow: string;
  readonly stageCreating: string;
  readonly stageSaving: string;
  readonly stageVerifying: string;
  readonly stageHandoff: string;
  readonly stageCancelled: string;
  readonly stageSavingCancelled: string;
  readonly stagePrepareFailedPrefix: string;
  readonly stageCreateFailedPrefix: string;
  readonly stagePlanExpired: string;
  readonly needsAi: string;
  readonly btnCancel: string;
  readonly btnRetry: string;
  readonly btnReprepare: string;
  readonly btnContinueCreate: string;
  readonly btnVerifyAndContinue: string;
  readonly btnReverify: string;
  readonly btnOpenAndContinue: string;
  readonly btnOpenAndPlay: string;
  readonly btnRestoreInput: string;
  readonly btnDismiss: string;
  readonly recoveryRegionLabel: string;
  readonly recoveryTitle: string;
  readonly recoveryPreparing: string;
  readonly recoveryCancelled: string;
  readonly recoveryFailed: string;
  readonly recoveryPreparedValid: string;
  readonly recoveryPreparedExpired: string;
  readonly recoveryCreating: string;
  readonly recoveryDiskIncomplete: string;
  readonly recoveryV0: string;
  readonly recoveryV1: string;
  readonly badgeV0: string;
  readonly badgeV1: string;
  readonly badgeDraft: string;
  readonly badgeReady: string;
  readonly badgeRecovery: string;
  readonly formatElapsed: (elapsedSec: number) => string;
}

const VALID_STAGES = new Set<WelcomeOriginalRecoveryStage>([
  "preparing",
  "cancelled",
  "failed",
  "prepared",
  "reprepare_required",
  "creating",
  "disk_recovery",
  "created",
  "handed_off",
]);

const VALID_STYLES = new Set<ArtRecipeFamilyId>([
  "sunlit-craft-ceramic",
  "kinetic-arcade-coastal",
  "tactile-clockwork-diorama",
  "atmospheric-twilight-noir",
]);

const VALID_ENGINES = new Set<"phaser-2d" | "three-3d" | "godot-4">([
  "phaser-2d",
  "three-3d",
  "godot-4",
]);

function isEnglishLocale(locale?: string): boolean {
  if (locale) return /^en/i.test(locale);
  if (typeof document !== "undefined") {
    const lang = document.documentElement?.lang;
    if (lang) return /^en/i.test(lang);
  }
  return false;
}

export function getWelcomeOriginalCopy(locale?: string): WelcomeOriginalCopy {
  if (isEnglishLocale(locale)) {
    return {
      stageReceived: "Received",
      stagePreparing: "Preparing game plan",
      stagePreparingStreaming: "Preparing game plan · Model has started responding",
      stagePreparingSlow: "Preparing game plan · Model is taking longer than usual, still waiting…",
      stageCreating: "Creating project",
      stageSaving: "Creating project · Saving project",
      stageVerifying: "Verifying saved project",
      stageHandoff: "Handed off to creator stream",
      stageCancelled: "Cancelled · Input is ready to edit",
      stageSavingCancelled: "Auto-open stopped · If saved, open it from Recovery below",
      stagePrepareFailedPrefix: "Plan preparation failed: ",
      stageCreateFailedPrefix: "Project creation failed: ",
      stagePlanExpired: "The prepared plan has expired or was evicted. Click Prepare again.",
      needsAi: "Connect AI to prepare the game plan again.",
      btnCancel: "Cancel",
      btnRetry: "Retry",
      btnReprepare: "Prepare again",
      btnContinueCreate: "Continue creating",
      btnVerifyAndContinue: "Verify & continue",
      btnReverify: "Re-verify",
      btnOpenAndContinue: "Open & continue",
      btnOpenAndPlay: "Open & play",
      btnRestoreInput: "Restore input",
      btnDismiss: "Dismiss",
      recoveryRegionLabel: "Unfinished original idea recovery",
      recoveryTitle: "Unfinished original idea",
      recoveryPreparing: "Previous preparation did not finish. Restore input or click Retry.",
      recoveryCancelled: "Preparation was cancelled. Your prompt and style were kept.",
      recoveryFailed: "Preparation failed. Click Retry or edit your idea.",
      recoveryPreparedValid: "Game plan is ready. Click Continue creating to reuse it without another AI call.",
      recoveryPreparedExpired: "Cached plan expired or AI/host changed. Click Prepare again to create a fresh plan.",
      recoveryCreating: "Project save response was interrupted. Click Verify & continue to check disk first without duplicating.",
      recoveryDiskIncomplete: "Target folder looks incomplete or unreadable. Creation paused to avoid overwriting.",
      recoveryV0: "Project created (v0). Click Open & continue to resume the first turn with the sealed plan.",
      recoveryV1: "Playable version (v1) is ready. Click Open & play without re-running the first AI turn.",
      badgeV0: "v0 · Draft",
      badgeV1: "v1 · Playable",
      badgeDraft: "Draft",
      badgeReady: "Plan ready",
      badgeRecovery: "Needs verification",
      formatElapsed: (elapsedSec: number) => `${Math.max(0, Math.floor(elapsedSec))}s`,
    };
  }
  return {
    stageReceived: "已收到",
    stagePreparing: "正在准备方案",
    stagePreparingStreaming: "正在准备方案 · 模型已开始返回",
    stagePreparingSlow: "正在准备方案 · 模型响应较慢，仍在等待方案…",
    stageCreating: "正在创建项目",
    stageSaving: "正在创建项目 · 正在保存项目",
    stageVerifying: "正在核验已保存的项目",
    stageHandoff: "已转交创作流",
    stageCancelled: "已取消，输入框已恢复可编辑",
    stageSavingCancelled: "已停止自动切换；项目若保存完成可从下方恢复区打开",
    stagePrepareFailedPrefix: "准备方案失败：",
    stageCreateFailedPrefix: "创建项目失败：",
    stagePlanExpired: "上次准备的游戏方案已过期或被清理，请点击「重新准备」。",
    needsAi: "连接 AI 后即可重试创作方案。",
    btnCancel: "取消",
    btnRetry: "重试",
    btnReprepare: "重新准备",
    btnContinueCreate: "继续创建",
    btnVerifyAndContinue: "检查并继续",
    btnReverify: "重新核验",
    btnOpenAndContinue: "打开并继续",
    btnOpenAndPlay: "打开试玩",
    btnRestoreInput: "恢复输入",
    btnDismiss: "放弃",
    recoveryRegionLabel: "未完成创意恢复",
    recoveryTitle: "上次未完成的原创创意",
    recoveryPreparing: "上次方案尚未准备完成，可恢复输入或点击重试。",
    recoveryCancelled: "上次准备已取消，已保留原句与画风。",
    recoveryFailed: "上次准备失败，可点击重试或修改创意。",
    recoveryPreparedValid: "游戏方案已就绪，点击「继续创建」将复用当前方案，不重复调用 AI。",
    recoveryPreparedExpired: "上次方案缓存已过期或连接/宿主已变更，点击「重新准备」生成新方案。",
    recoveryCreating: "上次建项响应中断，点击「检查并继续」先核对磁盘落盘状态，绝不重复建项。",
    recoveryDiskIncomplete: "检测到目标目录存在半成品残留或状态无法判定，已暂停建项避免覆盖。",
    recoveryV0: "项目已创建（v0），点击「打开并继续」沿用已封存方案继续首轮创作。",
    recoveryV1: "项目已封存可玩版本（v1），点击「打开试玩」直接进入，不再重发首轮 AI。",
    badgeV0: "v0 · 待生成",
    badgeV1: "v1 · 可试玩",
    badgeDraft: "草稿",
    badgeReady: "方案已就绪",
    badgeRecovery: "待核验",
    formatElapsed: (elapsedSec: number) => `${Math.max(0, Math.floor(elapsedSec))}s`,
  };
}

function getAiConnection(settings: AiSettings, aiReady: boolean) {
  const engine = settings.activeEngine;
  if (!aiReady) return { ready: false, engine };
  if (engine === "codex-cli") {
    return {
      ready: true,
      engine,
      enabled: Boolean(settings.codex?.enabled),
      modelId: settings.codex?.modelId ?? "",
      binaryPath: settings.codex?.binaryPath ?? "",
      reasoningEffort: settings.codex?.reasoningEffort ?? "",
      serviceTier: settings.codex?.serviceTier ?? "",
    };
  }
  if (engine === "claude-code") {
    return {
      ready: true,
      engine,
      enabled: Boolean(settings.claudeCode?.enabled),
      modelId: settings.claudeCode?.modelId ?? "",
      binaryPath: settings.claudeCode?.binaryPath ?? "",
      effort: settings.claudeCode?.effort ?? "",
    };
  }
  if (engine === "acp-cli") {
    const agentId = settings.acp?.activeAgentId || "antigravity";
    const agent = settings.acp?.agents?.[agentId];
    return {
      ready: true,
      engine,
      agentId,
      enabled: Boolean(agent?.enabled),
      modelId: agent?.modelId ?? "",
      binaryPath: agent?.binaryPath ?? "",
      effort: agent?.effort ?? "",
    };
  }
  const providerId = settings.byok.providerId || settings.byok.presetId;
  const custom = (settings.customProviders ?? []).find((c) => c.id === providerId);
  const override = settings.providers?.[settings.byok.presetId];
  return {
    ready: true,
    engine,
    presetId: settings.byok.presetId,
    providerId,
    modelId: settings.byok.modelId ?? "",
    enabled: custom?.enabled ?? override?.enabled ?? true,
    baseUrl: custom?.baseUrl ?? (settings.byok.presetId === "custom-openai" ? settings.byok.baseUrl : override?.baseUrl) ?? "",
    apiProtocol: custom?.llmProtocol ?? settings.byok.apiProtocol ?? "",
    thinkingLevel: settings.byok.thinkingLevel ?? "",
  };
}

export function computeAiConnectionFingerprint(settings: AiSettings, aiReady: boolean): string {
  // The local cache needs an equality key without retaining raw endpoint or binary paths.
  // This hash is a cache discriminator. Host still verifies the plan and disk identity.
  const connection = JSON.stringify(getAiConnection(settings, aiReady));
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < connection.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(connection.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16);
}

export function createWelcomeOriginalRequestId(epoch: number): string {
  const random = globalThis.crypto;
  if (typeof random?.randomUUID === "function") return random.randomUUID();
  if (typeof random?.getRandomValues === "function") {
    const bytes = random.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `welcome-orig-${Date.now()}-${epoch}-${Math.random().toString(36).slice(2)}`;
}

export function sanitizeManagedProjectSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "sunlit-cove";
}

export function computeExpectedManagedWorkspaceDir(
  managedProjectsRoot: string | null | undefined,
  projectName: string,
  preparationId: string,
): string | undefined {
  const root = managedProjectsRoot?.trim();
  const prep = preparationId.trim();
  if (!root || !prep) return undefined;
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmedRoot = root.replace(/[\\/]+$/, "");
  return `${trimmedRoot}${sep}${sanitizeManagedProjectSlug(projectName)}-${prep}`;
}

function getDefaultStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readWelcomeOriginalDraft(
  storage: Storage | null = getDefaultStorage(),
  nowMs: number = Date.now(),
): WelcomeOriginalDraftRecord | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(WELCOME_ORIGINAL_DRAFT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearWelcomeOriginalDraft(storage);
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    clearWelcomeOriginalDraft(storage);
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.schemaVersion !== 1 ||
    typeof rec.rawPrompt !== "string" ||
    !rec.rawPrompt.trim() ||
    typeof rec.decoratedPrompt !== "string" ||
    !rec.decoratedPrompt.trim() ||
    typeof rec.stage !== "string" ||
    !VALID_STAGES.has(rec.stage as WelcomeOriginalRecoveryStage) ||
    typeof rec.createdAtMs !== "number" ||
    !Number.isFinite(rec.createdAtMs) ||
    typeof rec.updatedAtMs !== "number" ||
    !Number.isFinite(rec.updatedAtMs) ||
    typeof rec.expiresAtMs !== "number" ||
    !Number.isFinite(rec.expiresAtMs)
  ) {
    clearWelcomeOriginalDraft(storage);
    return null;
  }
  if (nowMs >= rec.expiresAtMs) {
    clearWelcomeOriginalDraft(storage);
    return null;
  }
  const style =
    rec.style === null
      ? null
      : typeof rec.style === "string" && VALID_STYLES.has(rec.style as ArtRecipeFamilyId)
        ? (rec.style as ArtRecipeFamilyId)
        : null;
  const engineId =
    typeof rec.engineId === "string" && VALID_ENGINES.has(rec.engineId as "phaser-2d" | "three-3d" | "godot-4")
      ? (rec.engineId as "phaser-2d" | "three-3d" | "godot-4")
      : undefined;
  const stage = rec.stage === "prepared" && rec.lastErrorCode === "PREPARATION_EXPIRED"
    ? "reprepare_required"
    : rec.stage as WelcomeOriginalRecoveryStage;
  return {
    schemaVersion: 1,
    rawPrompt: rec.rawPrompt,
    decoratedPrompt: rec.decoratedPrompt,
    style,
    stage,
    createdAtMs: rec.createdAtMs,
    updatedAtMs: rec.updatedAtMs,
    expiresAtMs: rec.expiresAtMs,
    ...(typeof rec.aiFingerprint === "string" && /^[0-9a-f]{1,16}$/.test(rec.aiFingerprint)
      ? { aiFingerprint: rec.aiFingerprint } : {}),
    ...(typeof rec.hostSignature === "string" ? { hostSignature: rec.hostSignature } : {}),
    ...(typeof rec.preparationId === "string" && rec.preparationId.trim() ? { preparationId: rec.preparationId } : {}),
    ...(typeof rec.creationId === "string" && rec.creationId.trim() ? { creationId: rec.creationId } : {}),
    ...(typeof rec.preparedAtMs === "number" && Number.isFinite(rec.preparedAtMs) ? { preparedAtMs: rec.preparedAtMs } : {}),
    ...(typeof rec.preparationExpiresAtMs === "number" && Number.isFinite(rec.preparationExpiresAtMs)
      ? { preparationExpiresAtMs: rec.preparationExpiresAtMs }
      : {}),
    ...(engineId ? { engineId } : {}),
    ...(typeof rec.projectName === "string" && rec.projectName.trim() ? { projectName: rec.projectName } : {}),
    ...(typeof rec.projectId === "string" && rec.projectId.trim() ? { projectId: rec.projectId } : {}),
    ...(typeof rec.workspaceDir === "string" && rec.workspaceDir.trim() ? { workspaceDir: rec.workspaceDir } : {}),
    ...(typeof rec.expectedWorkspaceDir === "string" && rec.expectedWorkspaceDir.trim()
      ? { expectedWorkspaceDir: rec.expectedWorkspaceDir }
      : {}),
    ...(typeof rec.lastErrorCode === "string" && rec.lastErrorCode.trim() ? { lastErrorCode: rec.lastErrorCode } : {}),
    ...(typeof rec.lastErrorMessage === "string" && rec.lastErrorMessage.trim()
      ? { lastErrorMessage: rec.lastErrorMessage }
      : {}),
    ...(typeof rec.attachmentDraftKey === "string" && rec.attachmentDraftKey.trim() && rec.attachmentDraftKey.trim().length <= 128
      ? { attachmentDraftKey: rec.attachmentDraftKey.trim() }
      : {}),
    ...(typeof rec.attachmentCount === "number" && Number.isSafeInteger(rec.attachmentCount) && rec.attachmentCount >= 1 && rec.attachmentCount <= 4
      ? { attachmentCount: rec.attachmentCount }
      : {}),
    ...(typeof rec.attemptId === "string" && rec.attemptId.trim() && rec.attemptId.trim().length <= 128
      ? { attemptId: rec.attemptId.trim() }
      : {}),
  };
}

export function writeWelcomeOriginalDraft(
  draft: WelcomeOriginalDraftRecord,
  storage: Storage | null = getDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(WELCOME_ORIGINAL_DRAFT_STORAGE_KEY, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function clearWelcomeOriginalDraft(storage: Storage | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(WELCOME_ORIGINAL_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore restricted storage environments.
  }
}

export function canReusePreparedOriginalDraft(
  draft: WelcomeOriginalDraftRecord | null,
  params: {
    rawPrompt: string;
    style: ArtRecipeFamilyId | null;
    aiFingerprint: string;
    hostSignature?: string | null;
    nowMs?: number;
  },
): boolean {
  if (!draft) return false;
  if (!draft.preparationId || !draft.engineId) return false;
  if (draft.rawPrompt.trim() !== params.rawPrompt.trim()) return false;
  if (draft.style !== params.style) return false;
  if (draft.aiFingerprint !== params.aiFingerprint) return false;
  if (draft.hostSignature && params.hostSignature && draft.hostSignature !== params.hostSignature) return false;
  const now = params.nowMs ?? Date.now();
  return draft.preparationExpiresAtMs !== undefined && now < draft.preparationExpiresAtMs;
}

export function classifyWelcomeOriginalCreateError(err: unknown): WelcomeOriginalCreateErrorKind {
  const code = typeof (err as { code?: unknown } | null)?.code === "string"
    ? String((err as { code: string }).code)
    : "";
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (code === "PREPARATION_EXPIRED" || /游戏方案需要重新准备/.test(msg)) {
    return "expired";
  }
  if (code === "PREPARED_PROJECT_DISK_UNVERIFIED" || code === "PREPARED_PROJECT_MISSING" || /无法确认.*落盘状态/i.test(msg)) {
    return "disk_unverified";
  }
  if (code === "PREPARED_PROJECT_INCOMPLETE" || /半成品|残留|未完成|不完整|already an initialized/i.test(msg)) {
    return "incomplete";
  }
  if (code === "PREPARED_PROJECT_MISMATCH" || /不匹配|不一致/i.test(msg)) {
    return "mismatch";
  }
  return "other";
}

function normalizePathForCompare(p: string | undefined): string {
  if (!p) return "";
  const trimmed = p.replace(/[\\/]+$/, "");
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(p) ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed;
}

export function needsWelcomeOriginalDiskCheck(draft: WelcomeOriginalDraftRecord): boolean {
  return Boolean(
    draft.creationId || draft.stage === "creating" || draft.stage === "disk_recovery" ||
    draft.stage === "created" || draft.stage === "handed_off" || draft.stage === "reprepare_required"
  );
}

export function hasWelcomeOriginalDiskTarget(draft: WelcomeOriginalDraftRecord): draft is WelcomeOriginalDraftRecord & {
  preparationId: string;
  engineId: NonNullable<WelcomeOriginalDraftRecord["engineId"]>;
  projectName: string;
} {
  return Boolean(draft.preparationId && draft.engineId && draft.projectName && needsWelcomeOriginalDiskCheck(draft));
}

export function findManagedProjectForDraft(
  draft: WelcomeOriginalDraftRecord,
  managedProjects: readonly ManagedProjectSummary[],
): ManagedProjectSummary | undefined {
  const exactWorkspace = normalizePathForCompare(draft.workspaceDir);
  const expectedWorkspace = normalizePathForCompare(draft.expectedWorkspaceDir);
  for (const proj of managedProjects) {
    if (proj.missing || proj.engineId !== draft.engineId || proj.skeletonId !== "blank" ||
        (draft.projectId && proj.projectId !== draft.projectId)) continue;
    const norm = normalizePathForCompare(proj.workspaceDir);
    if (exactWorkspace && norm === exactWorkspace) return proj;
    if (draft.projectId && proj.projectId === draft.projectId) return proj;
    if (expectedWorkspace && norm === expectedWorkspace) return proj;
  }
  return undefined;
}

function clearNodeChildren(node: HTMLElement): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export interface WelcomeOriginalDomRefs {
  statusEl: HTMLElement | null;
  statusTextEl: HTMLElement | null;
  statusElapsedEl: HTMLElement | null;
  cancelBtn: HTMLButtonElement | null;
  recoveryEl: HTMLElement | null;
}

export interface WelcomeOriginalControllerOptions {
  readonly anchorForm?: HTMLElement | null;
  readonly inputEl?: HTMLInputElement | HTMLTextAreaElement | null;
  readonly submitBtn?: HTMLButtonElement | null;
  readonly getLocale: () => string;
  readonly getAiFingerprint: () => string;
  readonly getHostSignature: () => string | null;
  readonly getManagedProjects: () => readonly ManagedProjectSummary[];
  readonly onCancelClick: () => void;
  readonly onRecoveryAction: (
    action: WelcomeOriginalRecoveryAction,
    draft: WelcomeOriginalDraftRecord,
    opts?: { forceReplace?: boolean; dropMissingAttachments?: boolean },
  ) => void;
  readonly onDraftCleared?: (prev: WelcomeOriginalDraftRecord) => void;
  readonly hasConflictingDraftOptions?: (draft: WelcomeOriginalDraftRecord) => boolean;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly slowThresholdMs?: number;
}

export interface WelcomeOriginalStateSnapshot {
  readonly epoch: number;
  readonly phase: WelcomeOriginalPhase;
  readonly saving: boolean;
  readonly requestId: string | null;
  readonly firstDeltaReceived: boolean;
  readonly slowHintActive: boolean;
  readonly elapsedSec: number;
  readonly statusText: string;
}

export function createWelcomeOriginalController(options: WelcomeOriginalControllerOptions) {
  const nowFn = options.now ?? (() => Date.now());
  const slowThresholdMs = options.slowThresholdMs ?? WELCOME_ORIGINAL_SLOW_HINT_MS;
  const resolveStorage = () => (options.storage === undefined ? getDefaultStorage() : options.storage);

  let refs: WelcomeOriginalDomRefs = {
    statusEl: null,
    statusTextEl: null,
    statusElapsedEl: null,
    cancelBtn: null,
    recoveryEl: null,
  };
  let boundCancelBtn: HTMLButtonElement | null = null;
  const onCancelDomClick = () => options.onCancelClick();

  function resolveDomRefs(): WelcomeOriginalDomRefs {
    const canGetById = typeof document !== "undefined" && typeof document.getElementById === "function";
    if (!refs.statusEl && canGetById) {
      refs = {
        statusEl: document.getElementById("welcome-original-status"),
        statusTextEl: document.getElementById("welcome-original-status-text"),
        statusElapsedEl: document.getElementById("welcome-original-status-elapsed"),
        cancelBtn: document.getElementById("btn-welcome-original-cancel") as HTMLButtonElement | null,
        recoveryEl: document.getElementById("welcome-original-recovery"),
      };
    }
    if (!refs.statusEl && typeof document !== "undefined" && typeof document.createElement === "function") {
      const parent = options.anchorForm?.parentElement ?? null;
      if (parent) {
        const statusEl = document.createElement("div");
        statusEl.id = "welcome-original-status";
        statusEl.className = "welcome-original-status hidden";
        statusEl.classList.add("hidden");
        statusEl.setAttribute("role", "status");
        statusEl.setAttribute("aria-live", "polite");
        statusEl.setAttribute("aria-atomic", "true");
        statusEl.dataset.stage = "idle";

        const main = document.createElement("div");
        main.className = "welcome-original-status-main";
        const dot = document.createElement("span");
        dot.className = "welcome-original-status-dot";
        dot.setAttribute("aria-hidden", "true");
        const textEl = document.createElement("span");
        textEl.id = "welcome-original-status-text";
        textEl.className = "welcome-original-status-text";
        const elapsedEl = document.createElement("span");
        elapsedEl.id = "welcome-original-status-elapsed";
        elapsedEl.className = "welcome-original-status-elapsed";
        main.append(dot, textEl, elapsedEl);

        const cancelBtn = document.createElement("button");
        cancelBtn.id = "btn-welcome-original-cancel";
        cancelBtn.type = "button";
        cancelBtn.className = "outline-btn welcome-original-cancel-btn hidden";
        cancelBtn.classList.add("hidden");
        cancelBtn.textContent = getWelcomeOriginalCopy(options.getLocale()).btnCancel;
        statusEl.append(main, cancelBtn);

        const recoveryEl = document.createElement("div");
        recoveryEl.id = "welcome-original-recovery";
        recoveryEl.className = "welcome-original-recovery hidden";
        recoveryEl.classList.add("hidden");
        recoveryEl.setAttribute("role", "region");
        recoveryEl.setAttribute("aria-label", getWelcomeOriginalCopy(options.getLocale()).recoveryRegionLabel);

        parent.appendChild(statusEl);
        parent.appendChild(recoveryEl);
        refs = {
          statusEl,
          statusTextEl: textEl,
          statusElapsedEl: elapsedEl,
          cancelBtn,
          recoveryEl,
        };
      }
    }
    if (refs.cancelBtn && boundCancelBtn !== refs.cancelBtn) {
      refs.cancelBtn.addEventListener("click", onCancelDomClick);
      boundCancelBtn = refs.cancelBtn;
    }
    return refs;
  }

  let epoch = 0;
  let phase: WelcomeOriginalPhase = "idle";
  let saving = false;
  let verifying = false;
  let activeRequestId: string | null = null;
  let startedAtMs = 0;
  let preparingStartedAtMs: number | null = null;
  let firstDeltaReceived = false;
  let slowHintActive = false;
  let savingCancelled = false;
  let errorPrefixKind: "preparing" | "creating" | "expired" = "preparing";
  let errorMessage: string | null = null;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  let cachedDraft: WelcomeOriginalDraftRecord | null = null;
  let pendingConflictAction: { action: WelcomeOriginalRecoveryAction; draft: WelcomeOriginalDraftRecord } | null = null;
  let pendingAttachmentIssue: { action: WelcomeOriginalRecoveryAction; draft: WelcomeOriginalDraftRecord; reason: string } | null = null;

  function stopElapsedTimer(): void {
    if (elapsedTimer !== null) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function startElapsedTimer(): void {
    stopElapsedTimer();
    elapsedTimer = setInterval(() => {
      if (!isBusy()) {
        stopElapsedTimer();
        return;
      }
      if (
        phase === "preparing" &&
        !firstDeltaReceived &&
        preparingStartedAtMs !== null &&
        nowFn() - preparingStartedAtMs >= slowThresholdMs
      ) {
        slowHintActive = true;
      }
      renderStatus();
    }, 1000);
  }

  function isBusy(): boolean {
    return phase === "received" || phase === "preparing" || phase === "creating";
  }

  function computeElapsedSec(): number {
    if (!startedAtMs) return 0;
    return Math.max(0, Math.floor((nowFn() - startedAtMs) / 1000));
  }

  function formatStatusText(copy: WelcomeOriginalCopy): string {
    switch (phase) {
      case "received":
        return copy.stageReceived;
      case "preparing":
        if (firstDeltaReceived) return copy.stagePreparingStreaming;
        if (slowHintActive) return copy.stagePreparingSlow;
        return copy.stagePreparing;
      case "creating":
        return verifying ? copy.stageVerifying : saving ? copy.stageSaving : copy.stageCreating;
      case "handoff":
        return copy.stageHandoff;
      case "cancelled":
        return savingCancelled ? copy.stageSavingCancelled : copy.stageCancelled;
      case "failed":
        if (errorPrefixKind === "expired") return copy.stagePlanExpired;
        return `${errorPrefixKind === "creating" ? copy.stageCreateFailedPrefix : copy.stagePrepareFailedPrefix}${errorMessage ?? ""}`;
      default:
        return "";
    }
  }

  function syncInputBusyChrome(): void {
    const busy = isBusy();
    if (options.submitBtn) {
      options.submitBtn.disabled = busy;
    }
    if (options.inputEl) {
      options.inputEl.disabled = false;
      options.inputEl.setAttribute("aria-busy", busy ? "true" : "false");
    }
  }

  function renderStatus(): void {
    const domRefs = resolveDomRefs();
    syncInputBusyChrome();
    if (!domRefs.statusEl) return;
    const copy = getWelcomeOriginalCopy(options.getLocale());
    const visible = phase !== "idle";
    domRefs.statusEl.classList.toggle("hidden", !visible);
    domRefs.statusEl.dataset.stage = phase;
    domRefs.statusEl.dataset.busy = isBusy() ? "true" : "false";
    domRefs.statusEl.dataset.streaming = firstDeltaReceived ? "true" : "false";
    domRefs.statusEl.dataset.slow = slowHintActive ? "true" : "false";
    domRefs.statusEl.dataset.saving = saving ? "true" : "false";

    if (domRefs.statusTextEl) {
      domRefs.statusTextEl.textContent = visible ? formatStatusText(copy) : "";
    }
    if (domRefs.statusElapsedEl) {
      const showElapsed = isBusy();
      domRefs.statusElapsedEl.classList.toggle("hidden", !showElapsed);
      domRefs.statusElapsedEl.textContent = showElapsed ? copy.formatElapsed(computeElapsedSec()) : "";
    }
    if (domRefs.cancelBtn) {
      const showCancel = isBusy();
      domRefs.cancelBtn.classList.toggle("hidden", !showCancel);
      domRefs.cancelBtn.disabled = !showCancel;
      domRefs.cancelBtn.textContent = copy.btnCancel;
    }
  }

  function saveDraft(draft: WelcomeOriginalDraftRecord): boolean {
    const prev = cachedDraft;
    cachedDraft = draft;
    const saved = writeWelcomeOriginalDraft(draft, resolveStorage());
    if (saved && prev?.attachmentDraftKey && prev.attachmentDraftKey !== draft.attachmentDraftKey) {
      options.onDraftCleared?.(prev);
    }
    return saved;
  }

  function loadDraft(): WelcomeOriginalDraftRecord | null {
    const loaded = readWelcomeOriginalDraft(resolveStorage(), nowFn());
    if (!loaded && cachedDraft?.attachmentDraftKey) {
      const expiredPrev = cachedDraft;
      cachedDraft = null;
      options.onDraftCleared?.(expiredPrev);
      return null;
    }
    cachedDraft = loaded;
    return loaded;
  }

  function renderRecovery(): void {
    const domRefs = resolveDomRefs();
    if (!domRefs.recoveryEl) return;
    const draft = loadDraft();
    if (!draft || isBusy()) {
      domRefs.recoveryEl.classList.add("hidden");
      clearNodeChildren(domRefs.recoveryEl);
      return;
    }
    const copy = getWelcomeOriginalCopy(options.getLocale());
    const matched = findManagedProjectForDraft(draft, options.getManagedProjects());
    const hasV1 = Boolean(matched && matched.previewRev != null && matched.previewRev >= 1);
    const hasOpenableProject = Boolean(matched || draft.workspaceDir);
    const isPreparedReusable =
      draft.stage === "prepared" &&
      canReusePreparedOriginalDraft(draft, {
        rawPrompt: draft.rawPrompt,
        style: draft.style,
        aiFingerprint: options.getAiFingerprint(),
        hostSignature: options.getHostSignature(),
        nowMs: nowFn(),
      });

    let stageKey: string = draft.stage;
    let badgeText = copy.badgeDraft;
    let detailText = copy.recoveryPreparing;
    const buttons: Array<{
      action: WelcomeOriginalRecoveryAction;
      label: string;
      variant: "primary-btn" | "outline-btn" | "text-link";
    }> = [];

    if (needsWelcomeOriginalDiskCheck(draft) && !hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "disk_recovery";
      badgeText = copy.badgeRecovery;
      detailText = copy.recoveryDiskIncomplete;
      buttons.push({ action: "dismiss", label: copy.btnDismiss, variant: "text-link" });
    } else if (draft.stage === "disk_recovery" && hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "disk_recovery";
      badgeText = copy.badgeRecovery;
      detailText = draft.lastErrorMessage || copy.recoveryDiskIncomplete;
      buttons.push(
        { action: "verify_create", label: copy.btnReverify, variant: "outline-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else if (draft.stage === "reprepare_required" && hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "prepared_expired";
      detailText = draft.lastErrorMessage || copy.recoveryPreparedExpired;
      buttons.push(
        { action: "reprepare", label: copy.btnReprepare, variant: "primary-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else if (hasV1 && hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "v1";
      badgeText = copy.badgeV1;
      detailText = copy.recoveryV1;
      buttons.push(
        { action: "open_project", label: copy.btnOpenAndPlay, variant: "primary-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else if (hasOpenableProject && hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "v0";
      badgeText = copy.badgeV0;
      detailText = copy.recoveryV0;
      buttons.push(
        { action: "open_project", label: copy.btnOpenAndContinue, variant: "primary-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else if (hasWelcomeOriginalDiskTarget(draft)) {
      stageKey = "creating";
      badgeText = copy.badgeRecovery;
      detailText = copy.recoveryCreating;
      buttons.push(
        { action: "verify_create", label: copy.btnVerifyAndContinue, variant: "primary-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else if (draft.stage === "prepared") {
      stageKey = isPreparedReusable ? "prepared" : "prepared_expired";
      badgeText = isPreparedReusable ? copy.badgeReady : copy.badgeDraft;
      detailText = isPreparedReusable ? copy.recoveryPreparedValid : copy.recoveryPreparedExpired;
      buttons.push(
        isPreparedReusable
          ? { action: "continue_create", label: copy.btnContinueCreate, variant: "primary-btn" }
          : { action: "reprepare", label: copy.btnReprepare, variant: "primary-btn" },
        { action: "restore_input", label: copy.btnRestoreInput, variant: "outline-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    } else {
      stageKey = draft.stage;
      badgeText = copy.badgeDraft;
      detailText =
        draft.stage === "cancelled"
          ? copy.recoveryCancelled
          : draft.stage === "failed"
            ? draft.lastErrorMessage
              ? `${copy.recoveryFailed}（${draft.lastErrorMessage}）`
              : copy.recoveryFailed
            : copy.recoveryPreparing;
      buttons.push(
        { action: "retry", label: copy.btnRetry, variant: "primary-btn" },
        { action: "restore_input", label: copy.btnRestoreInput, variant: "outline-btn" },
        { action: "dismiss", label: copy.btnDismiss, variant: "text-link" },
      );
    }

    domRefs.recoveryEl.classList.remove("hidden");
    domRefs.recoveryEl.setAttribute("aria-label", copy.recoveryRegionLabel);
    domRefs.recoveryEl.dataset.recoveryStage = stageKey;
    clearNodeChildren(domRefs.recoveryEl);

    const head = document.createElement("div");
    head.className = "welcome-original-recovery-head";
    const titleEl = document.createElement("strong");
    titleEl.className = "welcome-original-recovery-title";
    titleEl.textContent = matched?.name ?? draft.projectName ?? copy.recoveryTitle;
    const badge = document.createElement("span");
    badge.className = "welcome-original-recovery-badge";
    badge.textContent = badgeText;
    head.append(titleEl, badge);

    const promptRow = document.createElement("div");
    promptRow.className = "welcome-original-recovery-prompt";
    const promptText = document.createElement("span");
    promptText.className = "welcome-original-recovery-prompt-text";
    promptText.textContent = draft.rawPrompt;
    promptText.title = draft.rawPrompt;
    promptRow.appendChild(promptText);
    if (draft.style) {
      const styleChip = document.createElement("span");
      styleChip.className = "welcome-original-recovery-style";
      styleChip.textContent = ART_RECIPE_SHORT_NAMES[draft.style] ?? draft.style;
      promptRow.appendChild(styleChip);
    }
    if (draft.attachmentCount && draft.attachmentCount > 0) {
      const attChip = document.createElement("span");
      attChip.className = "welcome-original-recovery-style";
      attChip.textContent = isEnglishLocale(options.getLocale())
        ? `${draft.attachmentCount} ref image${draft.attachmentCount > 1 ? "s" : ""}`
        : `${draft.attachmentCount} 张参考图`;
      promptRow.appendChild(attChip);
    }

    const descEl = document.createElement("div");
    descEl.className = "welcome-original-recovery-desc";
    descEl.textContent = detailText;

    const actions = document.createElement("div");
    actions.className = "welcome-original-recovery-actions";

    const isEn = isEnglishLocale(options.getLocale());
    if (pendingConflictAction && pendingConflictAction.draft.updatedAtMs === draft.updatedAtMs) {
      const conflictAction = pendingConflictAction.action;
      descEl.textContent = isEn
        ? "Your current input has unsent text. Keep it or replace it with this unfinished draft?"
        : "输入框中已有未发送内容，是否用这条旧稿替换当前内容？";
      const replaceBtn = document.createElement("button");
      replaceBtn.type = "button";
      replaceBtn.className = "primary-btn welcome-original-recovery-btn";
      replaceBtn.dataset.welcomeRecoveryAction = "confirm_replace";
      replaceBtn.textContent = isEn ? "Replace current draft" : "用旧稿替换当前内容";
      replaceBtn.addEventListener("click", () => {
        pendingConflictAction = null;
        options.onRecoveryAction(conflictAction, draft, { forceReplace: true });
        renderRecovery();
      });
      const keepBtn = document.createElement("button");
      keepBtn.type = "button";
      keepBtn.className = "outline-btn welcome-original-recovery-btn";
      keepBtn.dataset.welcomeRecoveryAction = "cancel_replace";
      keepBtn.textContent = isEn ? "Keep current input" : "保留当前内容";
      keepBtn.addEventListener("click", () => {
        pendingConflictAction = null;
        renderRecovery();
      });
      actions.append(replaceBtn, keepBtn);
    } else if (pendingAttachmentIssue && pendingAttachmentIssue.draft.updatedAtMs === draft.updatedAtMs) {
      const issueAction = pendingAttachmentIssue.action;
      descEl.textContent = isEn
        ? "Saved reference images for this draft could not be read. Re-attach images or continue with text only?"
        : "上次附带的参考图暂存不可读或已失效。你可以恢复文字后重新添加参考图，或明确仅用文字继续。";
      const reattachBtn = document.createElement("button");
      reattachBtn.type = "button";
      reattachBtn.className = "primary-btn welcome-original-recovery-btn";
      reattachBtn.dataset.welcomeRecoveryAction = "reattach_images";
      reattachBtn.textContent = isEn ? "Restore text to re-attach" : "恢复文字并重新添加参考图";
      reattachBtn.addEventListener("click", () => {
        pendingAttachmentIssue = null;
        options.onRecoveryAction("restore_input", draft, { forceReplace: true, dropMissingAttachments: true });
        renderRecovery();
      });
      const textOnlyBtn = document.createElement("button");
      textOnlyBtn.type = "button";
      textOnlyBtn.className = "outline-btn welcome-original-recovery-btn";
      textOnlyBtn.dataset.welcomeRecoveryAction = "continue_without_images";
      textOnlyBtn.textContent = isEn ? "Continue without images" : "仅用文字继续";
      textOnlyBtn.addEventListener("click", () => {
        pendingAttachmentIssue = null;
        const stripped: WelcomeOriginalDraftRecord = {
          ...draft,
          updatedAtMs: nowFn(),
        };
        delete (stripped as { attachmentDraftKey?: string }).attachmentDraftKey;
        delete (stripped as { attachmentCount?: number }).attachmentCount;
        saveDraft(stripped);
        options.onRecoveryAction(issueAction, stripped, { forceReplace: true, dropMissingAttachments: true });
        renderRecovery();
      });
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "text-link welcome-original-recovery-btn";
      cancelBtn.textContent = copy.btnCancel;
      cancelBtn.addEventListener("click", () => {
        pendingAttachmentIssue = null;
        renderRecovery();
      });
      actions.append(reattachBtn, textOnlyBtn, cancelBtn);
    } else {
      for (const def of buttons) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `${def.variant} welcome-original-recovery-btn`;
        btn.dataset.welcomeRecoveryAction = def.action;
        btn.textContent = def.label;
        btn.addEventListener("click", () => {
          const currentInput = options.inputEl?.value.trim() ?? "";
          const overwritesInput =
            def.action === "restore_input" ||
            def.action === "retry" ||
            def.action === "reprepare" ||
            def.action === "continue_create" ||
            def.action === "verify_create" || (def.action === "open_project" && !hasV1);
          if (overwritesInput && ((currentInput.length > 0 && currentInput !== draft.rawPrompt.trim()) ||
              options.hasConflictingDraftOptions?.(draft))) {
            pendingConflictAction = { action: def.action, draft };
            renderRecovery();
            return;
          }
          options.onRecoveryAction(def.action, draft);
        });
        actions.appendChild(btn);
      }
    }

    domRefs.recoveryEl.append(head, promptRow, descEl, actions);
  }

  function render(): void {
    renderStatus();
    renderRecovery();
  }

  function beginSubmit(): { epoch: number } {
    epoch += 1;
    phase = "received";
    saving = false;
    verifying = false;
    activeRequestId = null;
    startedAtMs = nowFn();
    preparingStartedAtMs = null;
    firstDeltaReceived = false;
    slowHintActive = false;
    savingCancelled = false;
    errorMessage = null;
    startElapsedTimer();
    render();
    return { epoch };
  }

  function rememberSubmittedIdea(
    idea: Pick<WelcomeOriginalDraftRecord, "rawPrompt" | "decoratedPrompt" | "style" | "attachmentDraftKey" | "attachmentCount">,
  ): boolean {
    const now = nowFn();
    pendingConflictAction = null;
    pendingAttachmentIssue = null;
    return saveDraft({
      schemaVersion: 1,
      ...idea,
      stage: "preparing",
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
    });
  }

  function replaceDraftAttachments(key?: string, count?: number): boolean {
    const current = loadDraft();
    if (!current) return false;
    const next = { ...current };
    delete next.attachmentDraftKey;
    delete next.attachmentCount;
    if (key) next.attachmentDraftKey = key;
    if (count) next.attachmentCount = count;
    return saveDraft(next);
  }

  function enterPreparing(
    targetEpoch: number,
    params: {
      requestId: string;
      rawPrompt: string;
      decoratedPrompt: string;
      style: ArtRecipeFamilyId | null;
      aiFingerprint: string;
      hostSignature?: string;
      attachmentDraftKey?: string;
      attachmentCount?: number;
      recoveryTarget?: WelcomeOriginalDraftRecord;
    },
  ): boolean {
    if (targetEpoch !== epoch) return false;
    const now = nowFn();
    phase = "preparing";
    saving = false;
    activeRequestId = params.requestId;
    preparingStartedAtMs = now;
    firstDeltaReceived = false;
    slowHintActive = false;
    savingCancelled = false;
    errorMessage = null;
    const attachmentKey = params.attachmentDraftKey ?? params.recoveryTarget?.attachmentDraftKey ?? cachedDraft?.attachmentDraftKey;
    const attachmentCount = params.attachmentCount ?? params.recoveryTarget?.attachmentCount ?? cachedDraft?.attachmentCount;
    saveDraft(params.recoveryTarget
      ? {
          ...params.recoveryTarget,
          ...(attachmentKey ? { attachmentDraftKey: attachmentKey } : {}),
          ...(attachmentCount ? { attachmentCount } : {}),
        }
      : {
          schemaVersion: 1,
          rawPrompt: params.rawPrompt,
          decoratedPrompt: params.decoratedPrompt,
          style: params.style,
          stage: "preparing",
          createdAtMs: now,
          updatedAtMs: now,
          expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
          aiFingerprint: params.aiFingerprint,
          ...(params.hostSignature ? { hostSignature: params.hostSignature } : {}),
          ...(attachmentKey ? { attachmentDraftKey: attachmentKey } : {}),
          ...(attachmentCount ? { attachmentCount } : {}),
        });
    startElapsedTimer();
    render();
    return true;
  }

  function handleEnhanceDelta(requestId: string, delta: string, _totalChars: number): boolean {
    if (phase !== "preparing" || !activeRequestId || requestId !== activeRequestId) return false;
    if (typeof delta !== "string" || delta.trim().length === 0) return false;
    if (!firstDeltaReceived) {
      firstDeltaReceived = true;
      slowHintActive = false;
      renderStatus();
    }
    return true;
  }

  function markPrepared(
    targetEpoch: number,
    params: {
      preparationId: string;
      engineId: "phaser-2d" | "three-3d" | "godot-4";
      projectName: string;
      rawPrompt: string;
      decoratedPrompt: string;
      style: ArtRecipeFamilyId | null;
      aiFingerprint: string;
      hostSignature?: string;
      expectedWorkspaceDir?: string;
      creationId?: string;
      attachmentDraftKey?: string;
      attachmentCount?: number;
    },
  ): boolean {
    if (targetEpoch !== epoch) return false;
    const now = nowFn();
    const prev = cachedDraft;
    const attachmentKey = params.attachmentDraftKey ?? (prev?.rawPrompt === params.rawPrompt ? prev.attachmentDraftKey : undefined);
    const attachmentCount = params.attachmentCount ?? (prev?.rawPrompt === params.rawPrompt ? prev.attachmentCount : undefined);
    saveDraft({
      schemaVersion: 1,
      rawPrompt: params.rawPrompt,
      decoratedPrompt: params.decoratedPrompt,
      style: params.style,
      stage: "prepared",
      createdAtMs: prev?.rawPrompt === params.rawPrompt ? prev.createdAtMs : now,
      updatedAtMs: now,
      expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
      aiFingerprint: params.aiFingerprint,
      ...(params.hostSignature ? { hostSignature: params.hostSignature } : {}),
      preparationId: params.preparationId,
      ...(params.creationId ? { creationId: params.creationId } : {}),
      preparedAtMs: now,
      preparationExpiresAtMs: now + WELCOME_ORIGINAL_PREPARATION_TTL_MS,
      engineId: params.engineId,
      projectName: params.projectName,
      ...(params.expectedWorkspaceDir ? { expectedWorkspaceDir: params.expectedWorkspaceDir } : {}),
      ...(attachmentKey ? { attachmentDraftKey: attachmentKey } : {}),
      ...(attachmentCount ? { attachmentCount } : {}),
    });
    return true;
  }

  function enterCreating(
    targetEpoch: number,
    params: {
      saving: boolean;
      verifying?: boolean;
      persistOriginal?: {
        preparationId?: string;
        engineId: "phaser-2d" | "three-3d" | "godot-4";
        projectName: string;
        rawPrompt: string;
        decoratedPrompt: string;
        style: ArtRecipeFamilyId | null;
        aiFingerprint?: string;
        hostSignature?: string;
        expectedWorkspaceDir?: string;
        creationId?: string;
        projectId?: string;
        attachmentDraftKey?: string;
        attachmentCount?: number;
      };
    },
  ): boolean {
    if (targetEpoch !== epoch) return false;
    phase = "creating";
    saving = params.saving;
    verifying = params.verifying === true;
    activeRequestId = null;
    savingCancelled = false;
    errorMessage = null;
    if (params.persistOriginal) {
      const p = params.persistOriginal;
      const now = nowFn();
      const prev = cachedDraft;
      const sameTarget = Boolean(p.preparationId && (p.creationId ?? p.preparationId) === (prev?.creationId ?? prev?.preparationId));
      const attachmentKey = p.attachmentDraftKey ?? (sameTarget || prev?.rawPrompt === p.rawPrompt ? prev?.attachmentDraftKey : undefined);
      const attachmentCount = p.attachmentCount ?? (sameTarget || prev?.rawPrompt === p.rawPrompt ? prev?.attachmentCount : undefined);
      saveDraft({
        schemaVersion: 1,
        rawPrompt: p.rawPrompt,
        decoratedPrompt: p.decoratedPrompt,
        style: p.style,
        stage: "creating",
        createdAtMs: prev?.rawPrompt === p.rawPrompt ? prev.createdAtMs : now,
        updatedAtMs: now,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        ...(p.aiFingerprint ? { aiFingerprint: p.aiFingerprint } : {}),
        ...(p.hostSignature ? { hostSignature: p.hostSignature } : {}),
        ...(p.preparationId ? { preparationId: p.preparationId } : {}),
        ...(sameTarget && prev?.preparedAtMs !== undefined ? { preparedAtMs: prev.preparedAtMs } : {}),
        ...(sameTarget && prev?.preparationExpiresAtMs !== undefined ? { preparationExpiresAtMs: prev.preparationExpiresAtMs } : {}),
        ...(p.creationId ? { creationId: p.creationId } : {}),
        ...(p.projectId ? { projectId: p.projectId } : {}),
        ...(sameTarget && prev?.workspaceDir ? { workspaceDir: prev.workspaceDir } : {}),
        engineId: p.engineId,
        projectName: p.projectName,
        ...(p.expectedWorkspaceDir ? { expectedWorkspaceDir: p.expectedWorkspaceDir } : {}),
        ...(attachmentKey ? { attachmentDraftKey: attachmentKey } : {}),
        ...(attachmentCount ? { attachmentCount } : {}),
      });
    }
    render();
    return true;
  }

  function markCreatedAfterCancel(params: {
    projectId: string;
    workspaceDir: string;
    preparationId: string;
  }): void {
    const prev = loadDraft();
    if (!prev || prev.preparationId !== params.preparationId || prev.stage !== "creating") return;
    saveDraft({
      ...prev,
      stage: "created",
      updatedAtMs: nowFn(),
      projectId: params.projectId,
      workspaceDir: params.workspaceDir,
    });
    renderRecovery();
  }

  function markHandedOff(
    targetEpoch: number,
    params?: {
      isOriginal: boolean;
      projectId?: string;
      workspaceDir?: string;
      previewRev?: number | null;
    },
  ): boolean {
    if (targetEpoch !== epoch) return false;
    stopElapsedTimer();
    activeRequestId = null;
    saving = false;
    savingCancelled = false;
    errorMessage = null;
    if (params?.isOriginal) {
      phase = "handoff";
      if (params.previewRev != null && params.previewRev >= 1) {
        const prev = loadDraft();
        clearWelcomeOriginalDraft(resolveStorage());
        cachedDraft = null;
        if (prev) options.onDraftCleared?.(prev);
      } else if (params.workspaceDir && params.projectId) {
        const prev = loadDraft();
        if (prev) saveDraft({
          ...prev,
          stage: "handed_off",
          updatedAtMs: nowFn(),
          projectId: params.projectId,
          workspaceDir: params.workspaceDir,
        });
      }
      renderStatus();
    } else {
      phase = "idle";
      render();
    }
    return true;
  }

  function markPreparedCacheExpired(draft: WelcomeOriginalDraftRecord): void {
    const now = nowFn();
    stopElapsedTimer();
    activeRequestId = null;
    saving = false;
    phase = "failed";
    errorPrefixKind = "expired";
    errorMessage = null;
    saveDraft({
      ...draft,
      stage: "reprepare_required",
      updatedAtMs: now,
      preparationExpiresAtMs: 0,
      lastErrorCode: "PREPARATION_EXPIRED",
      lastErrorMessage: getWelcomeOriginalCopy(options.getLocale()).stagePlanExpired,
    });
    render();
  }

  function markFailed(
    targetEpoch: number,
    params: {
      stage: "preparing" | "creating";
      message: string;
      errorKind?: WelcomeOriginalCreateErrorKind;
      isOriginal: boolean;
    },
  ): void {
    if (targetEpoch !== epoch) return;
    stopElapsedTimer();
    activeRequestId = null;
    saving = false;
    savingCancelled = false;
    const now = nowFn();
    const prev = loadDraft();
    if (params.isOriginal && prev) {
      if (params.stage === "creating" && params.errorKind === "expired") {
        errorPrefixKind = "expired";
        errorMessage = params.message;
        saveDraft({
          ...prev,
          stage: "reprepare_required",
          updatedAtMs: now,
          preparationExpiresAtMs: 0,
          lastErrorCode: "PREPARATION_EXPIRED",
          lastErrorMessage: params.message,
        });
      } else if (
        params.stage === "creating" &&
        (params.errorKind === "incomplete" || params.errorKind === "mismatch" || params.errorKind === "disk_unverified")
      ) {
        errorPrefixKind = "creating";
        errorMessage = params.message;
        saveDraft({
          ...prev,
          stage: "disk_recovery",
          updatedAtMs: now,
          lastErrorCode: params.errorKind,
          lastErrorMessage: params.message,
        });
      } else if (params.stage === "creating") {
        // Keep stage === "creating" so retry verifies disk with deterministic preparationId first.
        errorPrefixKind = "creating";
        errorMessage = params.message;
        saveDraft({
          ...prev,
          stage: "creating",
          updatedAtMs: now,
          lastErrorCode: "CREATE_INTERRUPTED",
          lastErrorMessage: params.message,
        });
      } else {
        errorPrefixKind = "preparing";
        errorMessage = params.message;
        saveDraft({
          ...prev,
          stage: hasWelcomeOriginalDiskTarget(prev) ? "reprepare_required" : "failed",
          updatedAtMs: now,
          lastErrorCode: "PREPARE_FAILED",
          lastErrorMessage: params.message,
        });
      }
    } else {
      errorPrefixKind = params.stage;
      errorMessage = params.message;
    }
    phase = "failed";
    render();
  }

  function cancel(reason: WelcomeOriginalCancelReason = "other"): {
    cancelledRequestId: string | null;
    wasBusy: boolean;
    wasSaving: boolean;
  } {
    const wasBusy = isBusy();
    const wasSaving = phase === "creating" && saving;
    const cancelledRequestId = activeRequestId;
    epoch += 1;
    stopElapsedTimer();
    activeRequestId = null;
    saving = false;
    firstDeltaReceived = false;
    slowHintActive = false;
    errorMessage = null;

    if (wasBusy) {
      const prev = loadDraft();
      if (!wasSaving && prev && prev.stage === "preparing") {
        saveDraft({
          ...prev,
          stage: "cancelled",
          updatedAtMs: nowFn(),
        });
      }
      if (wasSaving) {
        phase = reason === "leave" || reason === "project_switch" ? "idle" : "cancelled";
        savingCancelled = true;
      } else if (reason === "button" || reason === "ai_config") {
        phase = "cancelled";
        savingCancelled = false;
      } else {
        phase = "idle";
        savingCancelled = false;
      }
    } else if (reason === "leave" || reason === "project_switch") {
      phase = "idle";
      savingCancelled = false;
    }

    render();
    if (reason === "button") {
      options.inputEl?.focus?.();
    }
    return { cancelledRequestId, wasBusy, wasSaving };
  }

  function reconcileWithSnapshot(snap: StudioProjectSnapshot | null): void {
    if (!snap || snap.pointers.previewRev == null || snap.pointers.previewRev < 1) return;
    const draft = loadDraft();
    if (!draft) return;
    const snapNorm = normalizePathForCompare(snap.workspaceDir);
    const matches = snap.project.preparedOriginal && snap.project.engineId === draft.engineId && (
      draft.projectId
        ? draft.projectId === snap.project.projectId
        : snap.constraints?.creatorRequest === draft.decoratedPrompt && snapNorm &&
          (normalizePathForCompare(draft.workspaceDir) === snapNorm ||
           normalizePathForCompare(draft.expectedWorkspaceDir) === snapNorm)
    );
    if (matches) {
      clearWelcomeOriginalDraft(resolveStorage());
      cachedDraft = null;
      pendingConflictAction = null;
      pendingAttachmentIssue = null;
      options.onDraftCleared?.(draft);
      renderRecovery();
    }
  }

  function recordFirstTurnAttemptId(projectId: string, attemptId: string): void {
    const cleanAttempt = attemptId.trim();
    if (!projectId || !cleanAttempt) return;
    const draft = loadDraft();
    if (!draft || draft.projectId !== projectId) return;
    if (draft.attemptId === cleanAttempt) return;
    saveDraft({
      ...draft,
      attemptId: cleanAttempt,
      updatedAtMs: nowFn(),
    });
  }

  function reportRecoveryAttachmentIssue(
    action: WelcomeOriginalRecoveryAction,
    draft: WelcomeOriginalDraftRecord,
    reason: string,
  ): void {
    pendingConflictAction = null;
    pendingAttachmentIssue = { action, draft, reason };
    renderRecovery();
  }

  function dismissDraft(): void {
    const prev = loadDraft();
    clearWelcomeOriginalDraft(resolveStorage());
    cachedDraft = null;
    pendingConflictAction = null;
    pendingAttachmentIssue = null;
    if (prev) options.onDraftCleared?.(prev);
    if (!isBusy() && (phase === "failed" || phase === "cancelled")) {
      phase = "idle";
    }
    render();
  }

  function getState(): WelcomeOriginalStateSnapshot {
    return {
      epoch,
      phase,
      saving,
      requestId: activeRequestId,
      firstDeltaReceived,
      slowHintActive,
      elapsedSec: computeElapsedSec(),
      statusText: formatStatusText(getWelcomeOriginalCopy(options.getLocale())),
    };
  }

  return {
    getEpoch: () => epoch,
    isBusy,
    getPhase: () => phase,
    getActiveRequestId: () => activeRequestId,
    getDraft: () => loadDraft(),
    getState,
    beginSubmit,
    rememberSubmittedIdea,
    replaceDraftAttachments,
    enterPreparing,
    handleEnhanceDelta,
    markPrepared,
    enterCreating,
    markCreatedAfterCancel,
    markHandedOff,
    markPreparedCacheExpired,
    markFailed,
    cancel,
    reconcileWithSnapshot,
    recordFirstTurnAttemptId,
    reportRecoveryAttachmentIssue,
    dismissDraft,
    refreshRecoveryView: () => renderRecovery(),
    render,
    dispose: () => stopElapsedTimer(),
  };
}
