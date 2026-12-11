import {
  collectUiCraftFindings,
  hasCompleteFightingUiCraftFrames,
  resolveCanonicalUiCraftReport,
  type UiCraftFindingCode,
} from "@pressmake/protocol";
import type { RevisionEvidenceResponse } from "./types.js";

export const MAX_EVIDENCE_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_EVIDENCE_CACHE_ENTRIES = 16;
const QUALITY_CHECK_LABELS: Record<NonNullable<RevisionEvidenceResponse["evidence"]["qualityAssessment"]>["checks"][number]["id"], string> = {
  visual_non_graybox_variance: "实玩画面与动作",
  visual_craft_pipeline: "3D 材质、灯光与后期",
  visual_scene_craft_audit: "操作时的真实场景",
  runtime_backend_verified: "硬件渲染",
  actor_animation_and_contact: "角色动画与接触",
  surface_feedback_and_trails: "地面痕迹与反馈",
  audio_responsiveness: "交互音效",
  tuning_slider_sensitivity: "手感参数的实际变化",
};

const UI_CRAFT_FINDING_LABELS: Record<UiCraftFindingCode, string> = {
  GAME_CONTROL_EMOJI: "控件使用了 Emoji 图标",
  GENERIC_PRIMARY_CHROME: "主操作按钮样式过于通用",
  IN_GAME_SAAS_CARD_SLOP: "游戏内卡片呈廉价 SaaS 灰框风格",
  TITLE_FIGHTER_OCCLUSION: "标题界面遮挡了角色",
  FIGHTER_HUD_RESPONSE_MISSING: "血条受击反馈缺失",
  HUMANOID_ACTION_UNRIGGED: "角色缺少骨骼动作驱动",
  ROUND_TIMER_OFF_CENTER: "桌面端回合计时器未居中",
  PORTRAIT_FIGHTER_TOO_SMALL: "竖屏角色可视高度过小",
  FIRST_ACTION_HINT_OVERLAPS_FOCUS: "首操作提示遮挡角色焦点",
};

export interface RevisionEvidenceSummary {
  label: string;
  qualityGaps: string[];
  uiCraftStatus?: "pass" | "fix_first" | "missing" | "advisory";
  uiCraftFindings?: string[];
}

function summarizeUiCraftForEvidence(
  evidence: RevisionEvidenceResponse["evidence"],
): {
  status: NonNullable<RevisionEvidenceSummary["uiCraftStatus"]>;
  blocking: boolean;
  noticeZh: string;
  gapLabels: string[];
  findings: string[];
} | undefined {
  const uiCraft = resolveCanonicalUiCraftReport(evidence);
  if (uiCraft === null) {
    return {
      status: "missing",
      blocking: true,
      noticeZh: "游戏界面未核验",
      gapLabels: ["界面工艺检查报告不一致"],
      findings: [],
    };
  }
  if (!uiCraft) return undefined;
  const allFindings = collectUiCraftFindings(uiCraft);
  const blockingFindings = allFindings.filter((f) => f.severity === "blocking");
  const strictFighting = uiCraft.profile === "fighting-ui-v1";
  const isMissing = uiCraft.status !== "measured" || (
    strictFighting && uiCraft.verdict === "pass" && (
      uiCraft.artifactDigestHex !== evidence.artifactDigestHex ||
      !hasCompleteFightingUiCraftFrames(uiCraft, evidence.environments.map((env) => env.viewportId), {
        seed: evidence.seed,
        startSceneId: evidence.startSceneId,
        requireV2Measurements: uiCraft.policyVersion === "ui-craft-v2",
      })
    )
  );
  const blocking =
    uiCraft.verdict === "fix_first" ||
    (strictFighting && (isMissing || uiCraft.verdict !== "pass")) ||
    blockingFindings.some((f) => f.confidence === "confirmed");
  const status: NonNullable<RevisionEvidenceSummary["uiCraftStatus"]> =
    isMissing && blocking
      ? "missing"
      : blocking
        ? "fix_first"
        : uiCraft.verdict === "pass"
          ? "pass"
          : "advisory";
  const noticeZh = uiCraft.noticeZh ?? (status === "missing" ? "游戏界面未核验" : "游戏界面待调整");
  const relevantFindings = blockingFindings.length > 0 ? blockingFindings : allFindings;
  const gapLabels = blocking
    ? [
        ...new Set(
          relevantFindings.map((f) => UI_CRAFT_FINDING_LABELS[f.code] ?? f.code),
        ),
      ].slice(0, 3)
    : [];
  if (blocking && gapLabels.length === 0) {
    gapLabels.push(noticeZh);
  }
  const findings = relevantFindings
    .slice(0, 4)
    .map((f) => `[${f.viewportId}/${f.phase}] ${UI_CRAFT_FINDING_LABELS[f.code] ?? f.code} (${f.target})`);
  return { status, blocking, noticeZh, gapLabels, findings };
}

/** Boot checks, gameplay, and measured quality are different claims. */
export function summarizeRevisionEvidence(evidence: RevisionEvidenceResponse["evidence"] | undefined): RevisionEvidenceSummary {
  if (!evidence) return { label: "查看试玩记录", qualityGaps: [] };
  const uiCraft = summarizeUiCraftForEvidence(evidence);
  const uiCraftExtra = uiCraft
    ? {
        uiCraftStatus: uiCraft.status,
        ...(uiCraft.findings.length ? { uiCraftFindings: uiCraft.findings } : {}),
      }
    : {};
  if (evidence.verificationLevel === "boot_smoke_only") {
    return { label: "只验证了能启动", qualityGaps: uiCraft?.gapLabels ?? [], ...uiCraftExtra };
  }
  if (evidence.verificationLevel !== "gameplay_verified") {
    return {
      label: "自动试玩未通过",
      qualityGaps: uiCraft?.blocking ? uiCraft.gapLabels : [],
      ...uiCraftExtra,
    };
  }
  const quality = evidence.qualityAssessment?.artifactDigestHex === evidence.artifactDigestHex &&
    evidence.qualityAssessment?.suiteVersion === evidence.testSuiteVersion
    ? evidence.qualityAssessment : undefined;
  if (quality?.tier === "deliverable") {
    if (uiCraft?.blocking) {
      return {
        label: `玩法通过 · ${uiCraft.noticeZh}`,
        qualityGaps: uiCraft.gapLabels,
        ...uiCraftExtra,
      };
    }
    return { label: "玩法与自动质量检查通过", qualityGaps: [], ...uiCraftExtra };
  }
  const baseQualityGaps = quality?.checks.filter(c => c.required && !c.passed).slice(0, 3)
    .map(c => QUALITY_CHECK_LABELS[c.id] ?? c.name) ?? [];
  const mergedGaps = uiCraft?.blocking
    ? [...new Set([...baseQualityGaps, ...uiCraft.gapLabels])]
    : baseQualityGaps;
  const label =
    quality?.tier === "graybox_rejected"
      ? "玩法通过 · 画面检查未通过"
      : quality?.tier === "playable_needs_polish"
        ? "玩法通过 · 还需打磨"
        : uiCraft?.blocking
          ? `玩法通过 · ${uiCraft.noticeZh}`
          : "玩法通过 · 成品质量未验收";
  return {
    label,
    qualityGaps: mergedGaps,
    ...uiCraftExtra,
  };
}

/** Keep one-click polish tied to the exact viewed revision, actual input, and missing evidence. */
export function buildPlaytestPolishPrompt(
  evidence: RevisionEvidenceResponse["evidence"],
  frames: RevisionEvidenceResponse["frames"],
): string {
  const probe = evidence.experienceProbe;
  const { qualityGaps, uiCraftStatus, uiCraftFindings } = summarizeRevisionEvidence(evidence);
  const sizes = (evidence.environments ?? []).flatMap(env => {
    const size = env.gameplayCanvasSize;
    if (!size) return [];
    const target =
      env.viewportId === "desktop"
        ? "桌面"
        : env.viewportId === "mobile-landscape"
          ? "横屏触屏"
          : "模拟触屏";
    return [`${target}：实渲染 ${size.widthPx}×${size.heightPx}，画布显示 ${Math.round(size.cssWidth)}×${Math.round(size.cssHeight)} CSS 像素`];
  });
  const uiCraftLine = uiCraftFindings?.length
    ? "界面工艺检查发现：" + uiCraftFindings.join("；") + "。"
    : uiCraftStatus === "missing"
      ? "界面工艺检查未完成核验，请确认标题页与游玩态控件、角色构图及受击反馈完整可见。"
      : "";
  return [
    "请按这款游戏自己的题意，打磨当前可玩场景。附件依次是 " + frames.map(f => evidenceFrameLabel(f.name)).join("、") + "。",
    probe ? "代表动作：" + probe.action + "。预期可见结果：" + probe.expected + "。复验时尽量重放同一动作。" : "",
    qualityGaps.length
      ? "自动试玩未确认：" + qualityGaps.join("、") + "。请先区分测试没采到证据，还是实际效果不达标；不要为过检查改报分数或伪造证据。"
      : "",
    uiCraftLine,
    sizes.length ? "本次试玩实际尺寸：" + sizes.join("；") + "。" : "",
    "从实玩中找出对构图、可读性或操作反馈影响最大的具体缺陷，改进后在桌面和触屏复验。保留原有规则、作者的美术方向、素材授权和可玩进度。",
  ].filter(Boolean).join("\n");
}

function estimateEvidenceBytes(payload: RevisionEvidenceResponse): number {
  // Budget up to two bytes per JS string character, including the base64 data URLs.
  let bytes = 256 + 2 * JSON.stringify([payload.revision, payload.evidence]).length;
  for (const { name, dataUrl } of [...payload.frames, ...(payload.auditFrames ?? [])]) {
    bytes += 64 + 2 * (name.length + dataUrl.length);
  }
  return bytes;
}

function evidenceObjectUrls(payload: RevisionEvidenceResponse): Set<string> {
  return new Set([...payload.frames, ...(payload.auditFrames ?? [])]
    .map((frame) => frame.dataUrl)
    .filter((url) => url.startsWith("blob:")));
}

interface EvidenceCacheEntry {
  sessionId: string;
  revision: number;
  payload: RevisionEvidenceResponse;
  bytes: number;
}

export class RevisionEvidenceCache {
  private readonly entries = new Map<string, EvidenceCacheEntry>();
  private readonly inFlight = new Map<string, Promise<RevisionEvidenceResponse | null>>();
  private bytes = 0;

  constructor(
    private readonly onEvicted: (entries: ReadonlyArray<Pick<EvidenceCacheEntry, "sessionId" | "revision">>) => void,
    private readonly maxBytes = MAX_EVIDENCE_CACHE_BYTES,
    private readonly maxEntries = MAX_EVIDENCE_CACHE_ENTRIES,
  ) {}

  get entryCount(): number {
    return this.entries.size;
  }

  get currentBytes(): number {
    return this.bytes;
  }

  get budgetBytes(): number {
    return this.maxBytes;
  }

  get budgetEntries(): number {
    return this.maxEntries;
  }

  get(sessionId: string, revision: number): RevisionEvidenceResponse | undefined {
    const key = `${sessionId}:${revision}`;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.payload;
  }

  load(
    sessionId: string,
    revision: number,
    read: () => Promise<RevisionEvidenceResponse>,
  ): Promise<RevisionEvidenceResponse | null> {
    const key = `${sessionId}:${revision}`;
    const cached = this.get(sessionId, revision);
    if (cached) return Promise.resolve(cached);
    const inFlight = this.inFlight.get(key);
    if (inFlight) return inFlight;

    const pending = Promise.resolve().then(async () => {
      if (this.inFlight.get(key) !== pending) return null;
      const payload = await read();
      if (this.inFlight.get(key) !== pending) {
        this.revokeUnusedObjectUrls([payload]);
        return null;
      }
      const bytes = estimateEvidenceBytes(payload);
      if (bytes <= this.maxBytes && this.maxEntries > 0) {
        this.entries.set(key, { sessionId, revision, payload, bytes });
        this.bytes += bytes;
        const evicted: EvidenceCacheEntry[] = [];
        for (const [oldestKey, oldest] of this.entries) {
          if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) break;
          this.entries.delete(oldestKey);
          this.bytes -= oldest.bytes;
          evicted.push(oldest);
        }
        this.notifyEvicted(evicted);
      } else if (evidenceObjectUrls(payload).size > 0) {
        // A blob that cannot enter the cache has no owner to release it later.
        this.revokeUnusedObjectUrls([payload]);
        return null;
      }
      return payload;
    }).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  evictSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    const evicted: EvidenceCacheEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.entries.delete(key);
      this.bytes -= entry.bytes;
      evicted.push(entry);
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
    this.notifyEvicted(evicted);
  }

  clear(): void {
    const evicted = [...this.entries.values()];
    this.entries.clear();
    this.inFlight.clear();
    this.bytes = 0;
    this.revokeUnusedObjectUrls(evicted.map((entry) => entry.payload));
  }

  private notifyEvicted(evicted: readonly EvidenceCacheEntry[]): void {
    if (evicted.length === 0) return;
    try {
      this.onEvicted(evicted);
    } finally {
      this.revokeUnusedObjectUrls(evicted.map((entry) => entry.payload));
    }
  }

  private revokeUnusedObjectUrls(payloads: readonly RevisionEvidenceResponse[]): void {
    const urls = new Set(payloads.flatMap((payload) => [...evidenceObjectUrls(payload)]));
    if (urls.size === 0 || typeof URL.revokeObjectURL !== "function") return;
    for (const { payload } of this.entries.values()) {
      for (const url of evidenceObjectUrls(payload)) urls.delete(url);
    }
    for (const url of urls) URL.revokeObjectURL(url);
  }
}

export function evidenceFrameViewport(name: string): "desktop" | "mobile" | undefined {
  const match = /(?:^|[^a-z0-9])(desktop|mobile)(?=$|[^a-z0-9])/i.exec(name);
  if (match) return match[1]!.toLowerCase() === "desktop" ? "desktop" : "mobile";
  return undefined;
}

const FRAME_PHASE_LABELS: ReadonlyMap<string, string> = new Map([
  ["menu", "菜单"],
  ["playing", "游戏中"],
  ["input", "输入"],
  ["action", "动作"],
  ["restart", "重开"],
  ["restarted", "重开"],
]);

export function evidenceFrameLabel(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "");
  const viewport = evidenceFrameViewport(stem);
  const viewportLabel = viewport === "desktop" ? "桌面" : viewport === "mobile" ? "模拟触屏" : undefined;
  if (viewportLabel && stem.endsWith("-before-input")) return viewportLabel + " · 操作前";
  for (const token of stem.toLowerCase().split(/[^a-z0-9]+/)) {
    const phase = FRAME_PHASE_LABELS.get(token);
    if (phase) return viewportLabel ? `${viewportLabel} · ${phase}` : phase;
  }
  return viewportLabel ?? stem;
}

/** A menu, restart or poster cannot substitute for the scene the player actually interacts with. */
export function selectPlayableEvidenceFrames(frames: RevisionEvidenceResponse["frames"]) {
  return (["desktop", "mobile"] as const).flatMap(viewport => {
    const pick = (phase: string) => frames.find(f => f.name.endsWith(viewport + "-" + phase + ".png"));
    return [pick("before-input") ?? pick("playing"), pick("action")].flatMap(f => f ? [f] : []);
  });
}

/** Distinguish the exact image scored by the 3D scene audit from an ordinary gameplay screenshot. */
export function auditedActionEvidenceFrames(evidence: RevisionEvidenceResponse) {
  return (evidence.auditFrames ?? []).flatMap(({ name, tick, dataUrl }) => {
    const viewport = evidenceFrameViewport(name);
    if (!viewport || name !== `quality-${viewport}-action.png` || !Number.isSafeInteger(tick) || tick < 0) return [];
    return [{ dataUrl, label: (viewport === "desktop" ? "桌面" : "模拟触屏") + " · 3D 画面检查（第 " + tick + " 帧）" }];
  });
}
