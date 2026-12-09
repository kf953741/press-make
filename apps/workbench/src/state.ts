import type {
  AiRequestErrorDiagnosis,
  ExecutionPlanProposal,
  FailedPlaytestDiagnosis,
  GeneratedTurnImage,
  MediaCapabilitiesStatus,
  StableObjectRef,
  TurnQuestionnaire,
  UserPromptImageAttachment,
} from "@pressmake/protocol";
import { DEFAULT_AI_SETTINGS } from "./ai-config.js";
import { createAiSettingsState } from "./settings/ai-settings-sync.js";
import type {
  DesktopInfo,
  EnginePluginItem,
  GodotEnvironmentStatus,
  LanPreviewSessionInfo,
  ManagedProjectSummary,
  OnboardingCapabilitiesResponse,
  ProjectedStageObject,
  StudioEngineCatalogItem,
  StudioProjectSnapshot,
  WorkbenchSurface,
  WorkbenchTab,
  WorkbenchTheme,
} from "./types.js";

export interface TurnTimelineStep {
  id: string;
  kind: "phase" | "thinking" | "tool" | "build" | "playtest" | "repair" | "asset";
  label: string;
  target?: string;
  snippet?: string;
  summary?: string;
  status: "running" | "done" | "error";
  callId?: string;
  durationMs?: number;
  startedAtMs: number;
}

export interface StreamNote {
  id: string;
  role: "user" | "agent" | "divider";
  text: string;
  subtext?: string;
  aiRevision?: number;
  images?: GeneratedTurnImage[];
  userAttachments?: UserPromptImageAttachment[];
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
  planPrompt?: string;
  planSelectedObject?: StableObjectRef;
  planUserAttachments?: UserPromptImageAttachment[];
  failedDiagnosis?: FailedPlaytestDiagnosis;
  failedIntent?: string;
  aiErrorDiagnosis?: AiRequestErrorDiagnosis;
  retryAction?: () => void;
  resumeAction?: () => void;
  timeline?: TurnTimelineStep[];
  timelineDurationSec?: number;
  timelineStatus?: "done" | "error" | "cancelled";
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  extraActions?: Array<{
    label: string;
    onClick: () => void;
    variant?: "primary" | "outline" | "quiet";
  }>;
}

export function makeTurnToken(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function formatSpecValue(value: number | boolean, unit?: string): string {
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, "");
  return unit ? `${rounded}${unit === "x" ? "x" : ` ${unit}`}` : rounded;
}

export function formatCompactTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`;
  return String(total);
}

export function isBlankUninitializedProject(snap: StudioProjectSnapshot | null): boolean {
  return Boolean(snap && snap.project.skeletonId === "blank" && snap.pointers.previewRev === null);
}

export function engineDisplayName(engineId: string): string {
  if (engineId === "three-3d") return "Three.js 3D";
  if (engineId === "godot-4") return "Godot 4";
  return "Phaser 2D";
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(iso: string, locale?: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const isEn = typeof locale === "string" && /^en/i.test(locale);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isEn ? "Just now" : "刚刚";
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return isEn ? `${hrs}h ago` : `${hrs} 小时前`;
  }
  if (diffSec < 86400 * 30) {
    const days = Math.floor(diffSec / 86400);
    return isEn ? `${days}d ago` : `${days} 天前`;
  }
  try {
    return new Date(ts).toLocaleDateString(isEn ? "en-US" : "zh-CN");
  } catch {
    return new Date(ts).toLocaleDateString();
  }
}

export function formatAbsoluteTimestamp(iso: string, locale?: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const isEn = typeof locale === "string" && /^en/i.test(locale);
  try {
    return new Date(ts).toLocaleString(isEn ? "en-US" : "zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

export function createWorkbenchState() {
  return {
    shell: {
      theme: "dark" as WorkbenchTheme,
      surface: "home" as WorkbenchSurface,
      surfaceNavGen: 0,
      desktopInfo: null as DesktopInfo | null,
      activeTab: "game" as WorkbenchTab,
    },
    project: {
      managedProjects: [] as ManagedProjectSummary[],
      snapshot: null as StudioProjectSnapshot | null,
      workspaceSyncPending: false,
      engineCatalog: [] as StudioEngineCatalogItem[],
      projectSwitching: false,
    },
    tuning: {
      draftValues: {} as Record<string, number | boolean>,
      dirtyKeys: new Set<string>(),
      savedPreAbDraft: null as {
        draftValues: Record<string, number | boolean>;
        dirtyKeys: string[];
      } | null,
    },
    stage: {
      aiPreviewPending: false,
      aiRevisionDraft: null as { revision: number; unapplied: Record<string, number | boolean> } | null,
      mobileAspect: false,
      stageFullscreen: false,
      theatreMode: false,
      lanPreview: null as LanPreviewSessionInfo | null,
      selectedObject: null as ProjectedStageObject | null,
      creatorTarget: null as { tab: "tuning"; keys: string[] } | { tab: "assets"; slotId: string | null } | null,
      coverCaptureBusy: false,
    },
    turn: {
      activeTurnPhase: null as string | null,
      activeTurnToken: null as string | null,
      activeAttemptId: null as string | null,
      activeTurnStartedAtMs: null as number | null,
      lastActivityAtMs: null as number | null,
      liveWaitState: null as {
        state: "quiet" | "extended";
        phase: "provider" | "tool" | "approval";
        silentForMs: number;
      } | null,
      liveProgressTimerId: null as number | null,
      activeTurnCancelledLocally: false,
      liveStreamText: "",
      liveStreamSteps: [] as string[],
      liveTimeline: [] as TurnTimelineStep[],
      isBootstrapping: false,
      isMutatingTurn: false,
      pendingConflictRetry: null as {
        projectSessionId: string;
        label: string;
        retry: () => void;
      } | null,
    },
    settings: Object.assign(createAiSettingsState({ ...DEFAULT_AI_SETTINGS }), {
      mediaCaps: null as MediaCapabilitiesStatus | null,
      godotStatus: null as GodotEnvironmentStatus | null,
      enginePlugins: [] as EnginePluginItem[],
      godotPluginEnabled: false,
      onboardingCapabilities: null as OnboardingCapabilitiesResponse | null,
    }),
  };
}

export type WorkbenchState = ReturnType<typeof createWorkbenchState>;
