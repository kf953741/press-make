import { AUDIO_ASSET_EXTENSIONS, type CapabilityModelOption } from "@pressmake/protocol";
import {
  CUSTOM_SPEECH_VOICE_SENTINEL,
  decodeMediaModelRef,
  encodeMediaModelRef,
  resolveEffectiveSpeechModel,
  resolveSpeechVoiceOptions,
  resolveTtsVoiceUiSelection,
} from "../ai-config.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type { WorkbenchAudioAssetOutcome, WorkspaceFileEntry, WorkspaceMediaAssetPreview } from "../types.js";
import {
  SFX_STUDIO_PRESETS,
  buildAudioToChatPrompt,
  buildUniqueMediaAssetPath,
  computeWaveformPeaks,
  decodeBase64DataUrlToArrayBuffer,
  extractMediaTaskProgressPct,
  formatAudioStudioDisplayName,
  formatWaveformTimecode,
  readMediaTaskQueue,
  upsertMediaTask,
  writeMediaTaskQueue,
  type PersistedMediaTask,
} from "../workshop-helpers.js";
import type { WorkbenchAppContext } from "../app-context.js";
import {
  allocateFreshAudioOperationId,
  clearAudioRegenMeta,
  formatWorkshopAudioNoticeCopy,
  readAudioRegenMeta,
  rememberAudioRegenMeta,
  resolveWorkshopAudioProviderName,
  sanitizeWorkshopAudioText,
  setAudioRegenResume,
  type AudioRegenSourceMeta,
} from "./media-tasks-and-ai-gen.js";
import { WORKSHOP_AUDIO_PAUSE_EVENT } from "./vfx-preview-stage.js";
import {
  formatAudioDuration,
  formatAudioStageProvenanceBadge,
  mediaCacheKey,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
  mediaOperationStatus,
} from "./types.js";

export interface AudioWaveformStageCallbacks {
  isDeveloperMode(): boolean;
  collectExistingWorkspacePaths(): Set<string>;
  insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void;
  readProjectMediaTasks(projectId: string): PersistedMediaTask[];
  handleAiAudio(resume: boolean, taskLabelOverride?: string): Promise<void>;
  renderMediaCapabilitiesUi(): void;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createAudioWaveformStageController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: AudioWaveformStageCallbacks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { settings: settingsState, project: projectState, turn: turnState } = state;

  let audioWaveformCtx: AudioContext | null = null;
  let audioWaveformBuffer: AudioBuffer | null = null;
  let audioWaveformPeaks: number[] = [];
  let audioWaveformPlaying = false;
  let audioWaveformLoop = false;
  let audioWaveformOffsetSec = 0;
  let audioWaveformStartedAt = 0;
  let audioWaveformSource: AudioBufferSourceNode | null = null;
  let audioWaveformRaf: number | null = null;
  let audioWaveformDecodeFailed = false;
  let audioWaveformScrubbing = false;
  let audioWaveformResizeObserver: ResizeObserver | null = null;
  let audioThemeObserver: MutationObserver | null = null;
  let audioPauseEventBound = false;
  let playbackEpoch = 0;
  let audioRegenBusy = false;
  let audioRegenReqSeq = 0;
  let audioResumeRequested = false;
  let audioRegenAuditioningCandidate = false;
  let pendingAudioJob: {
    operationId: string;
    kind: "sfx" | "music";
    resume(): Promise<unknown>;
  } | null = null;
  let audioRegenOriginalItem: AudioStageItem | null = null;
  let pendingRegenCandidate: {
    readonly item: AudioStageItem;
    readonly baseItem: AudioStageItem;
    readonly operationId: string;
    readonly kind?: "sfx" | "music";
    readonly slotId?: string | undefined;
    readonly outputPath?: string | undefined;
    readonly mediaJobId?: string | undefined;
    readonly extension?: string;
    readonly slotHash?: string | undefined;
    readonly sfxParams?: {
      readonly preset: AssetsWorkshopLocalState["sfxPreset"];
      readonly durationSec: number;
      readonly frequencyHz: number;
      readonly volume: number;
      readonly seed: number;
    };
    readonly ttsParams?: {
      readonly text: string;
      readonly providerId?: string;
      readonly model?: string;
      readonly voice?: string;
      readonly stylePrompt?: string;
      readonly previewCandidateId?: string;
    };
  } | null = null;

  const onExternalAudioPause = () => {
    playbackEpoch++;
    stopAudioStagePlayback(false);
    dom.aiAudioPreviewAudio?.pause();
    dom.sfxPreviewAudio?.pause();
    dom.ttsPreviewAudio?.pause();
  };

  function initWaveformObservers(): void {
    const audioCanvasWrap = document.getElementById("audio-waveform-canvas-wrap");
    if (audioCanvasWrap && typeof ResizeObserver !== "undefined") {
      audioWaveformResizeObserver = new ResizeObserver(() => {
        drawAudioWaveform();
      });
      audioWaveformResizeObserver.observe(audioCanvasWrap);
    }
    if (typeof MutationObserver !== "undefined") {
      audioThemeObserver = new MutationObserver(() => {
        drawAudioWaveform();
      });
      audioThemeObserver.observe(dom.appWindow, { attributes: true, attributeFilter: ["data-theme"] });
    }
  }

  function applyAudioStudioMode(): void {
    const mode = localState.audioStudioMode;
    const tabs = document.getElementById("audio-studio-subtabs");
    if (tabs) {
      for (const btn of tabs.querySelectorAll<HTMLButtonElement>("[data-audio-mode]")) {
        const active = btn.dataset.audioMode === mode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      }
    }
    if (localState.assetsCategory === "audio") {
      dom.assetsSfxSection.classList.toggle("hidden", mode !== "sfx");
      dom.assetsAiAudioSection.classList.toggle("hidden", mode !== "ai-audio");
      dom.assetsTtsSection.classList.toggle("hidden", mode !== "tts");
    }
  }

  function getAudioStageCurrentTime(): number {
    if (!audioWaveformBuffer) return 0;
    const dur = audioWaveformBuffer.duration;
    if (!audioWaveformPlaying || !audioWaveformCtx) {
      return Math.max(0, Math.min(dur, audioWaveformOffsetSec));
    }
    const elapsed = Math.max(0, audioWaveformCtx.currentTime - audioWaveformStartedAt);
    const raw = audioWaveformOffsetSec + elapsed;
    if (audioWaveformLoop && dur > 0) return raw % dur;
    return Math.min(dur, raw);
  }

  function stopAudioStagePlayback(resetPos = false): void {
    if (audioWaveformRaf !== null) {
      cancelAnimationFrame(audioWaveformRaf);
      audioWaveformRaf = null;
    }
    const currentTime = resetPos ? 0 : getAudioStageCurrentTime();
    if (audioWaveformSource) {
      audioWaveformSource.onended = null;
      try {
        audioWaveformSource.stop();
      } catch {
        // Ignore already stopped source nodes.
      }
      try {
        audioWaveformSource.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      audioWaveformSource = null;
    }
    audioWaveformPlaying = false;
    audioWaveformOffsetSec = resetPos ? 0 : currentTime;
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
    if (fallbackAudio && !fallbackAudio.paused) {
      fallbackAudio.pause();
      if (resetPos) fallbackAudio.currentTime = 0;
    }
    syncAudioStageControls();
    drawAudioWaveform();
  }

  function syncAudioStageControls(): void {
    const item = localState.audioStageItem;
    const snap = projectState.snapshot;
    const hasDecoded = Boolean(audioWaveformBuffer);
    const playBtn = document.getElementById("btn-audio-wave-play") as HTMLButtonElement | null;
    const loopBtn = document.getElementById("btn-audio-wave-loop") as HTMLButtonElement | null;
    const regenBtn = document.getElementById("btn-audio-wave-regen") as HTMLButtonElement | null;
    const timeEl = document.getElementById("audio-wave-time");
    const toChatBtn = document.getElementById("btn-audio-stage-to-chat") as HTMLButtonElement | null;
    const canvas = document.getElementById("audio-waveform-canvas");

    if (canvas) {
      canvas.classList.toggle("hidden", !hasDecoded);
    }
    if (playBtn) {
      playBtn.disabled = !hasDecoded;
      playBtn.setAttribute("aria-label", audioWaveformPlaying ? "暂停音频" : "播放音频");
      playBtn.classList.toggle("is-playing", audioWaveformPlaying);
      playBtn.querySelector(".icon-play")?.classList.toggle("hidden", audioWaveformPlaying);
      playBtn.querySelector(".icon-pause")?.classList.toggle("hidden", !audioWaveformPlaying);
    }
    if (loopBtn) {
      loopBtn.disabled = !hasDecoded;
      loopBtn.classList.toggle("active", audioWaveformLoop);
      loopBtn.setAttribute("aria-pressed", String(audioWaveformLoop));
    }
    if (regenBtn) {
      const original = audioRegenOriginalItem ?? item;
      const canRegenerate = Boolean(
        original && resolveAudioRegenMeta(original) &&
        snap && !pendingAudioJob && !audioRegenAuditioningCandidate &&
        !projectState.projectSwitching &&
        !audioRegenBusy &&
        !localState.aiAudioBusy &&
        !localState.ttsBusy && !localState.sfxRequest,
      );
      regenBtn.disabled = !canRegenerate;
      regenBtn.title = original && !resolveAudioRegenMeta(original)
        ? "此音频缺少原始生成设置"
        : "沿用原来的设置生成一份新样品";
      regenBtn.textContent = audioRegenBusy ? "生成中…" : "重新生成";
      regenBtn.setAttribute("aria-label", audioRegenBusy ? "正在重新生成音频" : "重新生成");
      regenBtn.setAttribute("aria-busy", String(audioRegenBusy));
    }
    renderRegenCandidateBar();
    if (timeEl) {
      const total = audioWaveformBuffer?.duration ?? item?.durationSec ?? 0;
      const cur = hasDecoded ? getAudioStageCurrentTime() : 0;
      timeEl.textContent = `${formatWaveformTimecode(cur, total)} / ${formatWaveformTimecode(total, total)}`;
    }
    if (toChatBtn) {
      toChatBtn.disabled = !item || !snap;
      toChatBtn.title = item?.relPath
        ? `将「${item.relPath}」绑定指令添加到 AI 对话输入框`
        : "将此音频绑定指令添加到 AI 对话输入框";
    }
  }

  function drawAudioWaveform(): void {
    const canvas = document.getElementById("audio-waveform-canvas") as HTMLCanvasElement | null;
    if (!canvas || canvas.classList.contains("hidden")) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(160, Math.round(rect.width || 680));
    const cssH = Math.max(64, Math.round(rect.height || 112));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const isLight = dom.appWindow.dataset.theme === "light";
    const playedColor = isLight ? "#18181b" : "#f4f4f5";
    const unplayedColor = isLight ? "rgba(24, 24, 27, 0.2)" : "rgba(255, 255, 255, 0.22)";
    const baselineColor = isLight ? "rgba(24, 24, 27, 0.08)" : "rgba(255, 255, 255, 0.08)";
    const playheadColor = isLight ? "#18181b" : "#ffffff";

    const midY = cssH / 2;
    ctx.fillStyle = baselineColor;
    ctx.fillRect(0, midY - 0.5, cssW, 1);

    const peaks = audioWaveformPeaks;
    const dur = audioWaveformBuffer?.duration ?? 0;
    const progress = dur > 0 ? Math.max(0, Math.min(1, getAudioStageCurrentTime() / dur)) : 0;
    const playheadX = progress * cssW;

    if (peaks.length > 0) {
      const slotW = cssW / peaks.length;
      const barW = Math.max(2, Math.min(4.5, slotW * 0.54));
      const maxBarHalfH = Math.max(8, midY - 8);
      for (let i = 0; i < peaks.length; i++) {
        const amp = peaks[i] ?? 0.1;
        const barHalfH = Math.max(2, amp * maxBarHalfH);
        const x = i * slotW + (slotW - barW) / 2;
        const barCenter = x + barW / 2;
        ctx.fillStyle = barCenter <= playheadX ? playedColor : unplayedColor;
        const y = midY - barHalfH;
        const h = barHalfH * 2;
        const r = Math.min(barW / 2, h / 2);
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, barW, h, r);
        } else {
          ctx.rect(x, y, barW, h);
        }
        ctx.fill();
      }
    }

    if (audioWaveformBuffer && (audioWaveformPlaying || progress > 0)) {
      const headX = Math.max(1, Math.min(cssW - 1, playheadX));
      ctx.fillStyle = playheadColor;
      ctx.fillRect(headX - 0.75, 4, 1.5, cssH - 8);
    }
    ctx.restore();
  }

  function tickAudioWaveformLoop(): void {
    audioWaveformRaf = null;
    if (!audioWaveformPlaying || !audioWaveformBuffer) return;
    syncAudioStageControls();
    drawAudioWaveform();
    audioWaveformRaf = requestAnimationFrame(tickAudioWaveformLoop);
  }

  function ensureAudioWaveformContext(): AudioContext | null {
    if (audioWaveformCtx) return audioWaveformCtx;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      audioWaveformCtx = new Ctor();
      return audioWaveformCtx;
    } catch {
      return null;
    }
  }

  function startAudioStagePlayback(fromOffsetSec?: number): void {
    if (audioWaveformDecodeFailed) {
      const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
      if (fallbackAudio && fallbackAudio.src) {
        if (fallbackAudio.paused) void fallbackAudio.play().catch(() => {});
        else fallbackAudio.pause();
      }
      return;
    }
    if (!audioWaveformBuffer) return;
    const ctx = ensureAudioWaveformContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    if (audioWaveformSource) {
      audioWaveformSource.onended = null;
      try { audioWaveformSource.stop(); } catch {}
      try { audioWaveformSource.disconnect(); } catch {}
      audioWaveformSource = null;
    }
    if (audioWaveformRaf !== null) {
      cancelAnimationFrame(audioWaveformRaf);
      audioWaveformRaf = null;
    }
    const dur = audioWaveformBuffer.duration;
    let offset = fromOffsetSec ?? audioWaveformOffsetSec;
    if (!audioWaveformLoop && offset >= Math.max(0, dur - 0.01)) {
      offset = 0;
    }
    offset = Math.max(0, Math.min(dur, offset));
    const src = ctx.createBufferSource();
    src.buffer = audioWaveformBuffer;
    src.loop = audioWaveformLoop;
    src.connect(ctx.destination);
    audioWaveformSource = src;
    audioWaveformOffsetSec = offset;
    audioWaveformStartedAt = ctx.currentTime;
    audioWaveformPlaying = true;
    src.onended = () => {
      if (audioWaveformSource !== src) return;
      audioWaveformSource = null;
      audioWaveformPlaying = false;
      audioWaveformOffsetSec = 0;
      if (audioWaveformRaf !== null) {
        cancelAnimationFrame(audioWaveformRaf);
        audioWaveformRaf = null;
      }
      syncAudioStageControls();
      drawAudioWaveform();
    };
    try {
      src.start(0, offset);
      syncAudioStageControls();
      drawAudioWaveform();
      audioWaveformRaf = requestAnimationFrame(tickAudioWaveformLoop);
    } catch {
      audioWaveformSource = null;
      audioWaveformPlaying = false;
      syncAudioStageControls();
    }
  }

  function toggleAudioStagePlayback(): void {
    if (audioWaveformPlaying) {
      stopAudioStagePlayback(false);
    } else {
      startAudioStagePlayback();
    }
  }

  function toggleAudioWaveformLoop(): void {
    audioWaveformLoop = !audioWaveformLoop;
    if (audioWaveformSource) audioWaveformSource.loop = audioWaveformLoop;
    syncAudioStageControls();
  }

  function seekAudioStageToNormalized(norm01: number): void {
    if (!audioWaveformBuffer || audioWaveformBuffer.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, norm01));
    const targetSec = clamped * audioWaveformBuffer.duration;
    if (audioWaveformPlaying) {
      startAudioStagePlayback(targetSec);
    } else {
      audioWaveformOffsetSec = targetSec;
      syncAudioStageControls();
      drawAudioWaveform();
    }
  }

  function renderRegenCandidateBar(): void {
    const bar = document.getElementById("audio-regen-candidate-bar");
    const titleEl = document.getElementById("audio-regen-candidate-title");
    const metaEl = document.getElementById("audio-regen-candidate-meta");
    const auditionBtn = document.getElementById("btn-audio-regen-audition") as HTMLButtonElement | null;
    const adoptBtn = document.getElementById("btn-audio-regen-adopt") as HTMLButtonElement | null;
    const dismissBtn = document.getElementById("btn-audio-regen-dismiss") as HTMLButtonElement | null;
    if (!bar) return;

    const resumeBtn = document.getElementById("btn-audio-regen-resume") as HTMLButtonElement | null;
    resumeBtn?.classList.toggle("hidden", !pendingAudioJob);
    auditionBtn?.classList.toggle("hidden", !pendingRegenCandidate);
    adoptBtn?.classList.toggle("hidden", !pendingRegenCandidate);
    if (pendingAudioJob) {
      bar.classList.remove("hidden");
      if (titleEl) titleEl.textContent = "正在生成新样品";
      if (metaEl) metaEl.textContent = "原音频可继续试听";
      if (dismissBtn) dismissBtn.disabled = audioRegenBusy;
      if (resumeBtn) resumeBtn.disabled = audioRegenBusy;
      return;
    }

    if (!pendingRegenCandidate) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    if (titleEl) {
      titleEl.textContent = audioRegenAuditioningCandidate
        ? `正在试听新样品 · ${pendingRegenCandidate.item.title}`
        : `新样品已就绪 · ${pendingRegenCandidate.item.title}`;
    }
    if (metaEl) {
      metaEl.textContent = pendingRegenCandidate.item.meta;
    }
    if (auditionBtn) {
      auditionBtn.disabled = audioRegenBusy;
      auditionBtn.textContent = audioRegenAuditioningCandidate ? "回到原音频" : "试听新样品";
      auditionBtn.setAttribute("aria-label", audioRegenAuditioningCandidate ? "切换回原音频试听" : "试听新生成的音频样品");
    }
    if (adoptBtn) {
      const candidate = pendingRegenCandidate;
      const canSave = Boolean(candidate.sfxParams || candidate.ttsParams?.previewCandidateId);
      const canAdoptSlot = Boolean(candidate.slotId && (candidate.mediaJobId || canSave) && candidate.extension &&
        candidate.outputPath?.toLowerCase().endsWith(candidate.extension));
      adoptBtn.textContent = canAdoptSlot ? "使用" : canSave ? "保存样品" : "用于当前游戏";
      adoptBtn.setAttribute("aria-label", adoptBtn.textContent);
      adoptBtn.disabled = audioRegenBusy || (!candidate.mediaJobId && !canSave);
    }
    if (dismissBtn) {
      dismissBtn.disabled = audioRegenBusy;
    }
  }

  function findDeclaredAudioSlotForPath(
    snap: NonNullable<typeof projectState.snapshot>,
    relPath: string | undefined,
  ) {
    if (!relPath) return null;
    const norm = relPath.replace(/^\.?\//, "");
    const matching = snap.assetsManifest?.slots.filter(
      (slot) => slot.kind === "audio" && slot.adoptedPath.replace(/^\.?\//, "") === norm,
    );
    return matching?.length === 1 ? matching[0] : null;
  }

  function resolveAudioRegenMeta(item: AudioStageItem): AudioRegenSourceMeta | null {
    return readAudioRegenMeta(localState, item.operationId ?? item.key);
  }

  async function handleRegenerateCurrentAudio(): Promise<{ ok: boolean; operationId?: string }> {
    const snap = projectState.snapshot;
    const baseItem = audioRegenAuditioningCandidate && audioRegenOriginalItem
      ? audioRegenOriginalItem
      : localState.audioStageItem;
    if (!snap || !baseItem || audioRegenBusy || pendingAudioJob || audioRegenAuditioningCandidate ||
        localState.ttsBusy || localState.aiAudioBusy || localState.sfxRequest || projectState.projectSwitching) {
      return { ok: false };
    }

    const meta = resolveAudioRegenMeta(baseItem);
    if (!meta) return { ok: false };
    const declaredSlot = findDeclaredAudioSlotForPath(snap, baseItem.relPath);
    const outputPath = declaredSlot?.adoptedPath ?? meta.outputPath ?? baseItem.relPath;
    const freshOperationId = allocateFreshAudioOperationId(baseItem.operationId);
    pendingRegenCandidate = null;
    audioRegenOriginalItem = baseItem;
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const reqSeq = ++audioRegenReqSeq;
    const isStillCurrent = () =>
      reqSeq === audioRegenReqSeq &&
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === projectSessionId &&
      localState.audioStageItem === baseItem && localState.audioStageSelectedKey === baseItem.key;

    audioRegenBusy = true;
    syncAudioStageControls();

    try {
      if (meta.sourceKind === "sfx") {
        if (typeof desktop.synthesizeProceduralAudio !== "function") {
          shell.showToast("当前宿主暂不支持程序化音效重新生成");
          return { ok: false };
        }
        const nextSeed = (meta.seed + 1 + Math.floor(Math.random() * 8999)) % 1_000_000;
        const preset = meta.preset;
        const durationSec = meta.durationSec;
        const frequencyHz = meta.frequencyHz;
        const volume = meta.volume;

        const res = await desktop.synthesizeProceduralAudio({
          projectId,
          projectSessionId,
          preset,
          durationSec,
          frequencyHz,
          volume,
          seed: nextSeed,
          adoptIntoProject: false,
        });
        if (!isStillCurrent()) return { ok: false };
        const candidateItem: AudioStageItem = {
          key: `regen:${freshOperationId}`,
          title: `${baseItem.title}（新样品）`,
          operationId: freshOperationId,
          dataUrl: res.wavDataUrl,
          bytes: res.bytes,
          durationSec: res.durationSec,
          meta: `${res.preset} · Seed ${nextSeed} · ${formatAudioDuration(res.durationSec)} · ${res.sampleRate}Hz · ${formatBytes(res.bytes)}`,
          sourceKind: "sfx",
        };
        rememberAudioRegenMeta(localState, freshOperationId, {
          sourceKind: "sfx",
          preset: res.preset,
          durationSec: res.durationSec,
          frequencyHz,
          volume,
          seed: nextSeed,
          ...(outputPath ? { outputPath } : {}),
        });
        pendingRegenCandidate = {
          item: candidateItem,
          baseItem,
          operationId: freshOperationId,
          slotId: declaredSlot?.slotId,
          outputPath,
          extension: ".wav",
          slotHash: declaredSlot?.adoptedHash,
          sfxParams: { preset: res.preset, durationSec, frequencyHz, volume, seed: nextSeed },
        };
        audioRegenAuditioningCandidate = false;
        audioRegenOriginalItem = baseItem;
        renderRegenCandidateBar();
        shell.showToast("新音效已就绪，可先试听。", 3200);
        return { ok: true, operationId: freshOperationId };
      }

      if (meta.sourceKind === "tts") {
        if (typeof desktop.generateTtsAsset !== "function") {
          shell.showToast("当前宿主暂不支持配音重新生成");
          return { ok: false };
        }
        const text = meta.prompt;
        if (!text) {
          shell.showToast("缺少原始配音台词，无法重新生成");
          return { ok: false };
        }
        const request = {
          text,
          providerId: meta.providerId,
          model: meta.model,
          ...(meta.voice ? { voice: meta.voice } : {}),
          ...(meta.stylePrompt ? { stylePrompt: meta.stylePrompt } : {}),
        };
        const res = await desktop.generateTtsAsset({
          projectId, projectSessionId, ...request,
          idempotencyKey: freshOperationId, adoptIntoProject: false,
        });
        if (!isStillCurrent()) return { ok: false };
        const dataUrl = `data:${res.tts.mediaType};base64,${res.tts.bytesBase64}`;
        const candidateItem: AudioStageItem = {
          key: `regen:${freshOperationId}`,
          title: `${baseItem.title}（新配音）`,
          operationId: freshOperationId,
          dataUrl,
          ...(res.tts.durationSec !== undefined ? { durationSec: res.tts.durationSec } : {}),
          meta: `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatAudioDuration(res.tts.durationSec)}`,
          sourceKind: "tts",
        };
        rememberAudioRegenMeta(localState, freshOperationId, {
          sourceKind: "tts",
          prompt: text,
          providerId: res.tts.provider,
          model: res.tts.model,
          voice: res.tts.voice,
          ...(meta.stylePrompt ? { stylePrompt: meta.stylePrompt } : {}),
          ...(outputPath ? { outputPath } : {}),
        });
        pendingRegenCandidate = {
          item: candidateItem,
          baseItem,
          operationId: freshOperationId,
          slotId: declaredSlot?.slotId,
          outputPath,
          extension: AUDIO_ASSET_EXTENSIONS[res.tts.mediaType],
          slotHash: declaredSlot?.adoptedHash,
          ttsParams: {
            ...request,
            ...(res.previewCandidateId ? { previewCandidateId: res.previewCandidateId } : {}),
          },
        };
        audioRegenAuditioningCandidate = false;
        audioRegenOriginalItem = baseItem;
        renderRegenCandidateBar();
        shell.showToast("新配音已就绪，可先试听。", 3200);
        return { ok: true, operationId: freshOperationId };
      }

      if (meta.sourceKind !== "ai-audio") return { ok: false };
      const kind = meta.kind;
      const generate = kind === "music" ? desktop.generateMusicAsset : desktop.generateSfxAsset;
      if (typeof generate !== "function") {
        shell.showToast("当前宿主暂不支持 AI 音频重新生成");
        return { ok: false };
      }
      const session = { projectId, projectSessionId };
      const recordJob = (status: PersistedMediaTask["status"]) => {
        const tasks = readMediaTaskQueue(window.localStorage, projectId);
        writeMediaTaskQueue(window.localStorage, projectId, upsertMediaTask(tasks, {
          operationId: freshOperationId, kind, label: `${baseItem.title}（新样品）`, status,
          audioSettings: {
            prompt: meta.prompt, durationSec: meta.durationSec, loop: meta.loop,
            providerId: meta.providerId, model: meta.model,
          },
        }));
      };
      const handleResult = (res: WorkbenchAudioAssetOutcome) => {
        if (!isStillCurrent()) return { ok: false };
        const caps = context.settings?.getEffectiveMediaCapabilities();
        const resolvedName = resolveWorkshopAudioProviderName(res.provider, caps);
        if (res.outcome !== "completed") {
          const copy = formatWorkshopAudioNoticeCopy({
            kind,
            outcome: res.outcome === "pending" ? "pending" : res.outcome === "unknown_outcome" ? "unknown_outcome" : "failed",
            providerId: res.provider,
            providerName: resolvedName,
            ...("userNotice" in res && typeof (res as { userNotice?: unknown }).userNotice === "string"
              ? { userNotice: (res as { userNotice: string }).userNotice }
              : {}),
          });
          recordJob(res.outcome === "pending" ? "pending" : "failed");
          if (res.outcome !== "pending" && res.outcome !== "unknown_outcome") clearPendingAudioJob();
          shell.showToast(copy, 3600);
          return { ok: res.outcome === "pending", operationId: freshOperationId };
        }
        recordJob("ready");
        clearPendingAudioJob();
        const isBuiltin = res.provider === "pressmake-procedural";
        const badgeLabel = isBuiltin ? "内置音频" : `${resolvedName} · 已生成`;
        const candidateItem: AudioStageItem = {
          key: `regen:${freshOperationId}`,
          title: `${baseItem.title}（新样品）`,
          operationId: freshOperationId,
          dataUrl: `data:${res.mediaType};base64,${res.bytesBase64}`,
          durationSec: res.durationSec,
          meta: `${badgeLabel} · ${sanitizeWorkshopAudioText(res.model)} · ${formatAudioDuration(res.durationSec)}`,
          sourceKind: "ai-audio",
          provenance: {
            capability: kind,
            actualProvider: res.provider,
            actualProviderName: resolvedName,
            actualModel: res.model,
            actualSource: isBuiltin ? "built-in" : "external",
            state: "verified",
            badgeLabel,
          },
        };
        rememberAudioRegenMeta(localState, freshOperationId, {
          ...meta, providerId: res.provider, model: res.model,
        });
        pendingRegenCandidate = {
          item: candidateItem, baseItem, operationId: freshOperationId, kind,
          outputPath, slotId: declaredSlot?.slotId, slotHash: declaredSlot?.adoptedHash,
          mediaJobId: res.jobId, extension: AUDIO_ASSET_EXTENSIONS[res.mediaType],
        };
        shell.showToast("新音频样品已就绪，可试听后选择使用。", 3200);
        return { ok: true, operationId: freshOperationId };
      };
      const resume = async () => {
        if (!isStillCurrent() || !desktop.resumeMediaOperation) return;
        if (audioRegenBusy) {
          audioResumeRequested = true;
          return;
        }
        audioRegenBusy = true;
        syncAudioStageControls();
        try {
          const res = await desktop.resumeMediaOperation({ ...session, kind, operationId: freshOperationId, waitSeconds: 0 });
          if (res.kind === kind && res.operationId === freshOperationId) handleResult(res.result);
        } catch {
          if (isStillCurrent()) shell.showToast("未能读取新样品，请查看原音频任务。");
        } finally {
          if (isStillCurrent()) finishRegenerationRequest();
        }
      };
      if (desktop.resumeMediaOperation) {
        pendingAudioJob = { operationId: freshOperationId, kind, resume };
        setAudioRegenResume(localState, pendingAudioJob);
      }
      recordJob("pending");
      const res = await generate({
        ...session,
        idempotencyKey: freshOperationId,
        prompt: meta.prompt,
        durationSec: meta.durationSec,
        loop: meta.loop,
        ...(kind === "music" ? { instrumental: meta.loop } : {}),
        providerId: meta.providerId,
        model: meta.model,
        waitSeconds: 0,
        retainForAdoption: true,
      });
      return handleResult(res);
    } catch {
      if (isStillCurrent()) {
        shell.showToast("重新生成音频失败，请查看音频任务。", 3600);
      }
      return { ok: false };
    } finally {
      if (isStillCurrent()) finishRegenerationRequest();
    }
  }

  function finishRegenerationRequest(): void {
    audioRegenBusy = false;
    const recovery = audioResumeRequested ? pendingAudioJob : null;
    audioResumeRequested = false;
    syncAudioStageControls();
    if (recovery) queueMicrotask(() => void recovery.resume());
  }

  function clearPendingAudioJob(): void {
    pendingAudioJob = null;
    audioResumeRequested = false;
    setAudioRegenResume(localState);
  }

  async function toggleRegenCandidateAudition(): Promise<void> {
    if (!pendingRegenCandidate || audioRegenBusy || projectState.projectSwitching) return;
    if (audioRegenAuditioningCandidate && audioRegenOriginalItem) {
      audioRegenAuditioningCandidate = false;
      await loadAudioIntoWaveformStage(audioRegenOriginalItem, { autoPlay: false, preserveRegen: true });
      renderRegenCandidateBar();
    } else {
      audioRegenOriginalItem = audioRegenOriginalItem ?? localState.audioStageItem ?? pendingRegenCandidate.baseItem;
      audioRegenAuditioningCandidate = true;
      await loadAudioIntoWaveformStage(pendingRegenCandidate.item, { autoPlay: true, preserveRegen: true });
      renderRegenCandidateBar();
    }
  }

  async function adoptRegenCandidate(): Promise<boolean> {
    const snap = projectState.snapshot;
    const candidate = pendingRegenCandidate;
    if (!snap || !candidate || audioRegenBusy || projectState.projectSwitching || shell.isAnyWriteRunning()) return false;
    const { projectSessionId } = snap;
    const isCurrent = () => projectState.snapshot?.projectSessionId === projectSessionId && !projectState.projectSwitching;
    const declaredSlot = candidate.slotId
      ? snap.assetsManifest?.slots.find((slot) => slot.slotId === candidate.slotId && slot.kind === "audio")
      : undefined;
    if (candidate.slotId && (!declaredSlot || declaredSlot.adoptedHash !== candidate.slotHash ||
        declaredSlot.adoptedPath !== candidate.outputPath)) {
      shell.showToast("这个音频槽位已变化，请重新选择原音频。");
      return false;
    }
    const slot = candidate.extension && declaredSlot?.adoptedPath.toLowerCase().endsWith(candidate.extension)
      ? declaredSlot : undefined;
    const creatorSession = (context as Partial<Pick<WorkbenchAppContext, "creatorSession">>).creatorSession;
    const outputPath = slot?.adoptedPath ?? buildUniqueMediaAssetPath({
      dir: "assets/audio",
      baseName: candidate.outputPath?.split("/").at(-1)?.replace(/\.[^.]+$/, "") ?? candidate.baseItem.title,
      ext: candidate.extension?.slice(1) ?? "wav",
      existingPaths: callbacks.collectExistingWorkspacePaths(),
    });

    audioRegenBusy = true;
    const seq = audioRegenReqSeq;
    syncAudioStageControls();
    try {
      let adoptedPath: string | undefined;
      if (slot && candidate.mediaJobId && creatorSession?.isSupported()) {
        const adopted = await creatorSession.adoptVerifiedAsset({
          slotId: slot.slotId, mediaJobId: candidate.mediaJobId,
          adoptedPath: slot.adoptedPath, label: slot.label,
        });
        if (!isCurrent() || seq !== audioRegenReqSeq) return false;
        if (!adopted.ok) {
          shell.showToast(`未能应用新音频：${adopted.reason ?? "请检查当前槽位"}`);
          return false;
        }
        adoptedPath = adopted.adoptedPath ?? slot.adoptedPath;
      } else if (candidate.mediaJobId && candidate.kind) {
        callbacks.insertInstructionIntoComposer(
          `请用 asset.resume_media 收集已生成的${candidate.kind === "music" ? "音乐" : "音效"}（operationId=${JSON.stringify(candidate.operationId)}，kind=${candidate.kind}，outputPath=${JSON.stringify(outputPath)}）` +
          (candidate.baseItem.relPath ? `，替换原音频 ${JSON.stringify(candidate.baseItem.relPath)} 的游戏引用。` : "，接到当前游戏的对应触发点。"),
          candidate.operationId,
        );
        dismissRegenCandidate(true);
        shell.showToast("已把新样品加入对话草稿。");
        return true;
      } else {
        const save = {
          projectId: snap.project.projectId, projectSessionId,
          adoptIntoProject: true, outputPath,
          ...(slot ? { slotId: slot.slotId } : {}),
          expectedRevision: snap.pointers.previewRev ?? 0,
          expectedCasVersion: snap.pointers.casVersion,
        };
        if (candidate.sfxParams && desktop.synthesizeProceduralAudio) {
          const res = await desktop.synthesizeProceduralAudio({ ...save, ...candidate.sfxParams });
          if (!isCurrent() || seq !== audioRegenReqSeq) return false;
          if (res.committed && !res.workspaceSyncPending) adoptedPath = res.outputPath;
        } else if (candidate.ttsParams?.previewCandidateId && desktop.generateTtsAsset) {
          const res = await desktop.generateTtsAsset({ ...save, ...candidate.ttsParams, idempotencyKey: candidate.operationId });
          if (!isCurrent() || seq !== audioRegenReqSeq) return false;
          if (res.turnResult?.committed && !res.turnResult.workspaceSyncPending) adoptedPath = res.outputPath;
        }
        if (!adoptedPath) {
          shell.showToast("未能保存新样品，请刷新当前项目后重试。");
          return false;
        }
        await context.projects.refreshSnapshot(projectSessionId);
        if (!isCurrent() || seq !== audioRegenReqSeq) return false;
      }

      const adoptedItem = { ...candidate.item, key: `file:${adoptedPath}`, relPath: adoptedPath };
      const meta = resolveAudioRegenMeta(candidate.item);
      if (meta) rememberAudioRegenMeta(localState, adoptedItem.key, { ...meta, outputPath: adoptedPath });
      resetRegeneration();
      await loadAudioIntoWaveformStage(adoptedItem, { autoPlay: false, preserveRegen: true });
      if (!isCurrent()) return false;
      callbacks.resetWorkspaceMedia();
      void callbacks.refreshWorkspaceMediaSection();
      if (!slot) callbacks.insertInstructionIntoComposer(buildAudioToChatPrompt({ relPath: adoptedPath, label: candidate.item.title }), adoptedPath);
      shell.showToast(slot ? `已采用新音频「${slot.label}」` : "已保存样品并加入对话草稿。");
      return true;
    } catch (err) {
      if (isCurrent()) shell.showToast(`使用新音频失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      if (isCurrent() && seq === audioRegenReqSeq) {
        audioRegenBusy = false;
        syncAudioStageControls();
      }
    }
  }

  function resetRegeneration(): void {
    audioRegenReqSeq++;
    audioRegenBusy = false;
    clearPendingAudioJob();
    pendingRegenCandidate = null;
    audioRegenAuditioningCandidate = false;
    audioRegenOriginalItem = null;
  }

  function dismissRegenCandidate(force = false): void {
    if (audioRegenBusy && !force) return;
    const restore = audioRegenAuditioningCandidate ? audioRegenOriginalItem : null;
    resetRegeneration();
    if (restore) void loadAudioIntoWaveformStage(restore, { autoPlay: false, preserveRegen: true });
    syncAudioStageControls();
  }

  function disposeAudioWaveformStage(): void {
    clearAudioWaveformStage();
    stopAudioStagePlayback(true);
    audioWaveformResizeObserver?.disconnect();
    audioWaveformResizeObserver = null;
    audioThemeObserver?.disconnect();
    audioThemeObserver = null;
    if (audioPauseEventBound && typeof window !== "undefined") {
      window.removeEventListener(WORKSHOP_AUDIO_PAUSE_EVENT, onExternalAudioPause);
      window.removeEventListener("pagehide", disposeAudioWaveformStage);
      audioPauseEventBound = false;
    }
    if (audioWaveformCtx && typeof audioWaveformCtx.close === "function") {
      void audioWaveformCtx.close().catch(() => {});
      audioWaveformCtx = null;
    }
  }

  function bindWaveformCanvasEvents(): void {
    if (!audioPauseEventBound && typeof window !== "undefined") {
      window.addEventListener(WORKSHOP_AUDIO_PAUSE_EVENT, onExternalAudioPause);
      window.addEventListener("pagehide", disposeAudioWaveformStage, { once: true });
      audioPauseEventBound = true;
    }
    document.getElementById("btn-audio-wave-regen")?.addEventListener("click", (event) => {
      if (event.detail > 1) return;
      void handleRegenerateCurrentAudio();
    });
    document.getElementById("btn-audio-regen-resume")?.addEventListener("click", () => {
      void pendingAudioJob?.resume();
    });
    document.getElementById("btn-audio-regen-audition")?.addEventListener("click", () => {
      void toggleRegenCandidateAudition();
    });
    document.getElementById("btn-audio-regen-adopt")?.addEventListener("click", () => {
      void adoptRegenCandidate();
    });
    document.getElementById("btn-audio-regen-dismiss")?.addEventListener("click", () => {
      dismissRegenCandidate();
    });
    const waveformCanvas = document.getElementById("audio-waveform-canvas");
    if (!waveformCanvas) return;
    const seekFromEvent = (ev: PointerEvent) => {
      const rect = waveformCanvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const norm = (ev.clientX - rect.left) / rect.width;
      seekAudioStageToNormalized(norm);
    };
    waveformCanvas.addEventListener("pointerdown", (ev) => {
      if (!audioWaveformBuffer) return;
      audioWaveformScrubbing = true;
      waveformCanvas.setPointerCapture?.(ev.pointerId);
      seekFromEvent(ev);
    });
    waveformCanvas.addEventListener("pointermove", (ev) => {
      if (!audioWaveformScrubbing) return;
      seekFromEvent(ev);
    });
    const stopScrub = () => {
      audioWaveformScrubbing = false;
    };
    waveformCanvas.addEventListener("pointerup", stopScrub);
    waveformCanvas.addEventListener("pointercancel", stopScrub);
  }

  function renderAudioStageProvenanceBadge(item: AudioStageItem | null): void {
    if (typeof document === "undefined") return;
    let badgeEl = document.getElementById("audio-stage-provenance-badge");
    const badgeText = item ? formatAudioStageProvenanceBadge(item) : null;
    if (!badgeText) {
      if (badgeEl) {
        badgeEl.textContent = "";
        badgeEl.classList.add("hidden");
        delete badgeEl.dataset.audioSource;
        delete badgeEl.dataset.audioState;
      }
      return;
    }
    if (!badgeEl) {
      const titleEl = document.getElementById("audio-stage-title");
      const parent = titleEl?.parentElement;
      if (!parent) return;
      badgeEl = document.createElement("span");
      badgeEl.id = "audio-stage-provenance-badge";
      badgeEl.className = "secret-badge";
      parent.appendChild(badgeEl);
    }
    const isExternal = item?.provenance?.actualSource === "external";
    const isFallbackPreview = item?.provenance?.state === "fallback_preview";
    badgeEl.textContent = sanitizeWorkshopAudioText(badgeText);
    badgeEl.classList.remove("hidden");
    badgeEl.classList.toggle("saved", isExternal);
    badgeEl.classList.toggle("warn", isFallbackPreview);
    badgeEl.dataset.audioSource = isExternal ? "external" : "built-in";
    badgeEl.dataset.audioState = item?.provenance?.state ?? "verified";
  }

  function clearPlaybackFallbackWarning(): void {
    if (typeof document === "undefined") return;
    const el = document.getElementById("audio-stage-playback-warning");
    if (!el) return;
    el.replaceChildren();
    el.classList.add("hidden");
    delete el.dataset.originOperationId;
  }

  function showPlaybackFallbackWarning(warning: {
    readonly cueLabel: string;
    readonly message?: string;
    readonly operationId?: string;
    readonly kind?: "sfx" | "music";
  }): void {
    const snap = projectState.snapshot;
    if (typeof document === "undefined" || !snap || projectState.projectSwitching) return;
    const label = sanitizeWorkshopAudioText(warning.cueLabel).slice(0, 100);
    const text = warning.message?.trim()
      ? sanitizeWorkshopAudioText(warning.message).slice(0, 220)
      : `本局的「${label}」音效读取失败，暂用内置音效。`;
    const operationId = warning.operationId && /^[A-Za-z0-9_-]{1,128}$/.test(warning.operationId)
      ? sanitizeWorkshopAudioText(warning.operationId)
      : undefined;
    let banner = document.getElementById("audio-stage-playback-warning");
    if (!banner) {
      const stageEl = document.getElementById("audio-waveform-stage") ?? document.getElementById("audio-stage-title")?.parentElement;
      if (!stageEl) return;
      banner = document.createElement("div");
      banner.id = "audio-stage-playback-warning";
      banner.className = "studio3d-task-row is-failed";
      banner.setAttribute("role", "alert");
      banner.setAttribute("aria-live", "polite");
      stageEl.appendChild(banner);
    }
    banner.replaceChildren();
    banner.classList.remove("hidden");
    if (operationId) banner.dataset.originOperationId = operationId;
    else delete banner.dataset.originOperationId;
    const msgSpan = document.createElement("span");
    msgSpan.className = "studio3d-task-title";
    msgSpan.textContent = text;
    banner.appendChild(msgSpan);
    if (operationId) {
      const linkBtn = document.createElement("button");
      linkBtn.type = "button";
      linkBtn.className = "outline-btn studio3d-task-btn";
      linkBtn.textContent = "查看原音频任务";
      linkBtn.addEventListener("click", () => {
        if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
            projectState.snapshot?.project.projectId !== snap.project.projectId) return;
        localState.audioStudioMode = "ai-audio";
        applyAudioStudioMode();
        dom.aiAudioKindSelect.value = warning.kind === "music" ? "music" : "sfx";
        dom.aiAudioOperationId.value = operationId;
        void callbacks.handleAiAudio(true, label);
      });
      banner.appendChild(linkBtn);
    }
  }

  function clearAudioWaveformStage(emptyTitle?: string, emptySub?: string): void {
    localState.audioStageLoadSeq++;
    resetRegeneration();
    clearAudioRegenMeta(localState);
    stopAudioStagePlayback(true);
    localState.audioStageItem = null;
    renderAudioStageProvenanceBadge(null);
    clearPlaybackFallbackWarning();
    audioWaveformBuffer = null;
    audioWaveformPeaks = [];
    audioWaveformDecodeFailed = false;
    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    const emptyEl = document.getElementById("audio-waveform-empty");
    const emptyTitleEl = document.getElementById("audio-waveform-empty-title");
    const emptySubEl = document.getElementById("audio-waveform-empty-sub");
    const fallbackWrap = document.getElementById("audio-waveform-fallback");
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
    if (titleEl) titleEl.textContent = "音频波形预览台";
    if (metaEl) metaEl.textContent = "选择左侧音频或在下方合成、生成，点击波形任意位置跳转试听";
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? "Web Audio 波形预览台";
    if (emptySubEl) emptySubEl.textContent = emptySub ?? "点击左侧项目音频，或在下方合成音效、生成 AI 音频与配音";
    emptyEl?.classList.remove("hidden");
    fallbackWrap?.classList.add("hidden");
    if (fallbackAudio) {
      fallbackAudio.pause();
      fallbackAudio.removeAttribute("src");
      fallbackAudio.load();
    }
    syncAudioStageControls();
  }

  async function loadAudioIntoWaveformStage(
    item: AudioStageItem,
    opts?: { autoPlay?: boolean; fallbackAudioEl?: HTMLAudioElement; preserveRegen?: boolean },
  ): Promise<void> {
    if (projectState.projectSwitching) return;
    const projectSessionId = projectState.snapshot?.projectSessionId;
    const projectId = projectState.snapshot?.project.projectId;
    if (!opts?.preserveRegen) resetRegeneration();
    stopAudioStagePlayback(true);
    const currentPlaybackEpoch = playbackEpoch;
    const autoPlay = () => opts?.autoPlay && currentPlaybackEpoch === playbackEpoch;
    const loadSeq = ++localState.audioStageLoadSeq;
    const isCurrent = () => loadSeq === localState.audioStageLoadSeq &&
      !projectState.projectSwitching && projectState.snapshot?.projectSessionId === projectSessionId &&
      projectState.snapshot?.project.projectId === projectId;
    localState.audioStageSelectedKey = item.key;
    localState.audioStageItem = item;
    audioWaveformBuffer = null;
    audioWaveformPeaks = [];
    audioWaveformDecodeFailed = false;

    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    const emptyEl = document.getElementById("audio-waveform-empty");
    const emptyTitleEl = document.getElementById("audio-waveform-empty-title");
    const emptySubEl = document.getElementById("audio-waveform-empty-sub");
    const fallbackWrap = document.getElementById("audio-waveform-fallback");
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;

    if (titleEl) {
      titleEl.textContent = item.title;
      titleEl.title = item.relPath ?? item.title;
    }
    if (metaEl) metaEl.textContent = sanitizeWorkshopAudioText(item.meta);
    renderAudioStageProvenanceBadge(item);
    if (item.provenance?.playbackFallbackWarning) {
      showPlaybackFallbackWarning({
        cueLabel: item.title,
        message: item.provenance.playbackFallbackWarning,
        ...(item.provenance.originExternalOperationId || item.operationId
          ? { operationId: item.provenance.originExternalOperationId ?? item.operationId! }
          : {}),
        ...(item.provenance.capability === "music" ? { kind: "music" } : { kind: "sfx" }),
      });
    } else {
      clearPlaybackFallbackWarning();
    }
    fallbackWrap?.classList.add("hidden");
    renderAudioStudioShelf();
    syncAudioStageControls();

    const applyFallback = () => {
      if (!isCurrent()) return;
      audioWaveformBuffer = null;
      audioWaveformPeaks = [];
      audioWaveformDecodeFailed = true;
      if (opts?.fallbackAudioEl) {
        opts.fallbackAudioEl.classList.remove("hidden");
        if (autoPlay()) {
          void opts.fallbackAudioEl.play().catch(() => {});
        }
      }
      if (fallbackAudio && fallbackWrap) {
        fallbackAudio.src = item.dataUrl;
        fallbackWrap.classList.toggle("hidden", Boolean(opts?.fallbackAudioEl));
      }
      if (emptyTitleEl) emptyTitleEl.textContent = item.title;
      if (emptySubEl) emptySubEl.textContent = "波形解码不可用，已切换至原生播放器试听";
      emptyEl?.classList.remove("hidden");
      syncAudioStageControls();
    };

    const arrayBuffer = decodeBase64DataUrlToArrayBuffer(item.dataUrl);
    const ctx = arrayBuffer ? ensureAudioWaveformContext() : null;
    if (!arrayBuffer || !ctx) {
      applyFallback();
      return;
    }
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      if (!isCurrent()) return;
      const chCount = Math.max(1, decoded.numberOfChannels);
      let mono: Float32Array;
      if (chCount === 1) {
        mono = decoded.getChannelData(0);
      } else {
        const left = decoded.getChannelData(0);
        const right = decoded.getChannelData(1);
        mono = new Float32Array(left.length);
        for (let i = 0; i < left.length; i++) {
          mono[i] = (left[i]! + right[i]!) * 0.5;
        }
      }
      audioWaveformBuffer = decoded;
      audioWaveformPeaks = computeWaveformPeaks(mono, 84);
      audioWaveformDecodeFailed = false;
      audioWaveformOffsetSec = 0;
      item.durationSec = decoded.duration;
      emptyEl?.classList.add("hidden");
      fallbackWrap?.classList.add("hidden");
      if (opts?.fallbackAudioEl) {
        opts.fallbackAudioEl.classList.add("hidden");
      }
      if (metaEl) {
        const metaParts = [
          item.relPath ?? null,
          item.provenance?.actualModel ?? null,
          formatAudioDuration(decoded.duration),
          `${decoded.sampleRate}Hz`,
          decoded.numberOfChannels > 1 ? `${decoded.numberOfChannels}ch` : "单声道",
          item.bytes !== undefined ? formatBytes(item.bytes) : null,
        ].filter(Boolean);
        metaEl.textContent = sanitizeWorkshopAudioText(metaParts.join(" · "));
      }
      syncAudioStageControls();
      drawAudioWaveform();
      if (autoPlay()) {
        startAudioStagePlayback(0);
      }
    } catch {
      applyFallback();
    }
  }

  async function selectWorkspaceAudioFile(file: WorkspaceFileEntry): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching) return;
    const key = `file:${file.path}`;
    localState.audioStageSelectedKey = key;
    renderAudioStudioShelf();

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatAudioStudioDisplayName(file.path, friendlyLabel);

    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    if (metaEl) metaEl.textContent = `正在加载 ${file.path}（${formatBytes(file.bytes)}）…`;

    const loadSeq = ++localState.audioStageLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = localState.mediaPreviewCache.get(cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.audioStageLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        clearAudioWaveformStage(displayTitle, `${formatBytes(file.bytes)} · 暂无法读取音频预览`);
        return;
      }
      if (localState.audioStageItem?.key === key && localState.audioStageItem.dataUrl === payload.dataUrl) {
        if (titleEl) titleEl.textContent = localState.audioStageItem.title;
        if (metaEl) metaEl.textContent = localState.audioStageItem.meta;
        return;
      }
      void loadAudioIntoWaveformStage({
        key,
        title: displayTitle,
        relPath: file.path,
        dataUrl: payload.dataUrl,
        bytes: payload.bytes,
        ...(payload.durationSec !== undefined ? { durationSec: payload.durationSec } : {}),
        meta: [file.path, payload.durationSec !== undefined ? formatAudioDuration(payload.durationSec) : null, formatBytes(payload.bytes)].filter(Boolean).join(" · "),
        sourceKind: "workspace",
      });
    };

    if (cached) {
      applyPayload(cached);
      return;
    }

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
      });
      if (loadSeq !== localState.audioStageLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      localState.mediaPreviewCache.set(cacheKey, payload);
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.audioStageLoadSeq) return;
      clearAudioWaveformStage("加载音频失败", "无法读取当前文件的音频预览");
    }
  }

  function createAudioShelfThumbIcon(variant: "audio" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `audio-studio-shelf-thumb${variant === "pending" ? " is-pending" : variant === "ready" ? " is-ready" : ""}`;
    box.setAttribute("aria-hidden", "true");
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", variant === "ready" ? "#34d399" : "currentColor");
    svg.setAttribute("stroke-width", "1.7");
    svg.setAttribute("stroke-linecap", "round");
    if (variant === "pending") {
      const circle = document.createElementNS(ns, "circle");
      circle.setAttribute("cx", "12");
      circle.setAttribute("cy", "12");
      circle.setAttribute("r", "8.5");
      circle.setAttribute("stroke-opacity", "0.24");
      const arc = document.createElementNS(ns, "path");
      arc.setAttribute("d", "M12 3.5a8.5 8.5 0 0 1 7.8 5.2");
      svg.append(circle, arc);
    } else {
      const bars = document.createElementNS(ns, "path");
      bars.setAttribute("d", "M4.5 12h0M8 8.5v7M12 5.5v13M16 8.5v7M19.5 12h0");
      svg.appendChild(bars);
    }
    box.appendChild(svg);
    return box;
  }

  function createAudioShelfCard(params: {
    title: string;
    subtitle: string;
    tooltip: string;
    active: boolean;
    variant: "audio" | "pending" | "ready";
    relPath?: string;
    progressPct?: number | null;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `audio-studio-shelf-item${params.active ? " active" : ""}${params.variant === "pending" ? " is-generating" : ""}`;
    btn.title = params.tooltip;
    if (params.relPath) btn.dataset.relPath = params.relPath;

    const thumb = createAudioShelfThumbIcon(params.variant);
    const metaWrap = document.createElement("div");
    metaWrap.className = "audio-studio-shelf-meta";
    const name = document.createElement("span");
    name.className = "audio-studio-shelf-name";
    name.textContent = params.title;
    const sub = document.createElement("span");
    sub.className = "audio-studio-shelf-sub agent-muted";
    sub.textContent = params.subtitle;
    metaWrap.append(name, sub);

    if (params.variant === "pending") {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null && params.progressPct !== undefined;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      metaWrap.appendChild(track);
    }
    btn.append(thumb, metaWrap);
    btn.addEventListener("click", params.onClick);
    return btn;
  }

  function renderAudioStudioShelf(): void {
    const list = document.getElementById("audio-studio-shelf-list");
    const countEl = document.getElementById("audio-studio-shelf-count");
    const newBtn = document.getElementById("btn-audio-studio-new");
    if (!list) return;
    list.replaceChildren();

    const snap = projectState.snapshot;
    const audioFiles = localState.workspaceAudioFiles;
    const activeTasks = snap
      ? callbacks.readProjectMediaTasks(snap.project.projectId).filter(
          (t) => (t.kind === "sfx" || t.kind === "music") && (t.status === "pending" || t.status === "ready"),
        )
      : [];
    const separatePreview = localState.builtinAudioPreview?.projectSessionId === snap?.projectSessionId
      ? localState.builtinAudioPreview?.item
      : undefined;
    const memPreviews = [localState.sfxLastPreview, localState.aiAudioLastPreview, separatePreview, localState.ttsLastPreview].filter(
      (item): item is AudioStageItem => Boolean(item),
    );
    const totalCount = audioFiles.length + activeTasks.length + memPreviews.length;
    if (countEl) countEl.textContent = totalCount > 0 ? String(totalCount) : "";
    newBtn?.classList.toggle("active", localState.audioStageSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    for (const mem of memPreviews) {
      const provBadge = formatAudioStageProvenanceBadge(mem);
      const subLabel =
        provBadge ??
        (mem.sourceKind === "sfx" ? "内置音频 · 未保存" : mem.sourceKind === "tts" ? "AI 配音 · 试听" : "AI 音频 · 试听");
      list.appendChild(
        createAudioShelfCard({
          title: mem.title,
          subtitle: subLabel,
          tooltip: mem.meta,
          active: localState.audioStageSelectedKey === mem.key,
          variant: "audio",
          onClick: () => {
            if (projectState.snapshot?.projectSessionId !== snap?.projectSessionId) return;
            void loadAudioIntoWaveformStage(mem);
          },
        }),
      );
    }

    for (const file of audioFiles) {
      const key = `file:${file.path}`;
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      const displayName = formatAudioStudioDisplayName(file.path, friendlyLabel);
      const ext = (file.path.split(".").pop() ?? "wav").toUpperCase();
      list.appendChild(
        createAudioShelfCard({
          title: displayName,
          subtitle: `${ext} · ${formatBytes(file.bytes)}`,
          tooltip: file.path,
          active: localState.audioStageSelectedKey === key,
          variant: "audio",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceAudioFile(file);
          },
        }),
      );
    }

    for (const task of activeTasks.slice(0, 4)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const subtitle = isReady
        ? "已就绪 · 点击试听"
        : pct !== null
          ? `生成中 ${pct}%`
          : "生成中…";
      list.appendChild(
        createAudioShelfCard({
          title: task.label,
          subtitle,
          tooltip: `${task.label} (${task.operationId})`,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.aiAudioBusy) return;
            localState.audioStudioMode = "ai-audio";
            applyAudioStudioMode();
            dom.aiAudioKindSelect.value = task.kind === "music" ? "music" : "sfx";
            dom.aiAudioOperationId.value = task.operationId;
            void callbacks.handleAiAudio(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted audio-studio-shelf-empty";
      empty.textContent = snap ? "当前项目暂无音频文件，可在下方合成或生成" : "打开项目后自动扫描音频资产";
      list.appendChild(empty);
    }
  }

  function handleAudioStageToChat(): void {
    const item = localState.audioStageItem;
    if (!item || !projectState.snapshot) return;
    const instruction = buildAudioToChatPrompt({
      relPath: item.relPath ?? null,
      label: item.title,
    });
    callbacks.insertInstructionIntoComposer(instruction, item.relPath ?? null);
    const targetName = item.relPath?.split("/").pop() ?? item.title;
    shell.showToast(`已将「${targetName}」添加到对话栏，点击发送即可绑定到游戏`, 3200);
  }

  function populateTtsModelAndVoiceSelects(): void {
    const caps = context.settings.getEffectiveMediaCapabilities();
    const speechModels = caps.availableModels.speech;

    if (localState.ttsModelOverride) {
      const ref = decodeMediaModelRef(localState.ttsModelOverride);
      const exists = Boolean(
        ref && speechModels.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId),
      );
      if (!exists) {
        localState.ttsModelOverride = "";
      }
    }

    dom.ttsModelSelect.innerHTML = "";
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    const resolvedDef = caps.resolvedDefaults.speech;
    defaultOpt.textContent = resolvedDef
      ? `默认（${resolvedDef.providerName} · ${resolvedDef.displayName}）`
      : "默认（未配置配音模型）";
    dom.ttsModelSelect.appendChild(defaultOpt);
    for (const m of speechModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.textContent = `${m.providerName} · ${m.displayName}`;
      dom.ttsModelSelect.appendChild(opt);
    }
    dom.ttsModelSelect.value = localState.ttsModelOverride;
    dom.ttsModelSelect.disabled = speechModels.length === 0;

    const activeModel = resolveEffectiveSpeechModel(caps, localState.ttsModelOverride);
    const activeModelKey = activeModel
      ? encodeMediaModelRef({ providerId: activeModel.providerId, modelId: activeModel.modelId })
      : "";
    const modelChanged = activeModelKey !== localState.lastTtsVoiceModelKey;
    localState.lastTtsVoiceModelKey = activeModelKey;

    const voiceSpec = resolveSpeechVoiceOptions(activeModel);
    const prevVoice = modelChanged ? "" : dom.ttsVoiceSelect.value;
    const prevCustom = dom.ttsVoiceCustomInput.value.trim();

    const configuredDefaultVoice =
      settingsState.aiSettings.mediaDefaults?.defaultSpeechVoice ||
      caps.providers.find((p) => p.id === activeModel?.providerId)?.defaultSpeechVoice ||
      voiceSpec.defaultVoice;

    const selection = resolveTtsVoiceUiSelection({
      prevVoice,
      configuredDefaultVoice,
      voiceSpec,
    });

    dom.ttsVoiceSelect.innerHTML = "";
    if (voiceSpec.voices.length === 0) {
      dom.ttsVoiceSelect.classList.add("hidden");
      dom.ttsVoiceCustomInput.classList.remove("hidden");
      if (selection.customInputValue && (modelChanged || !prevCustom)) {
        dom.ttsVoiceCustomInput.value = selection.customInputValue;
      } else if (!prevCustom && voiceSpec.defaultVoice) {
        dom.ttsVoiceCustomInput.placeholder = `输入音色 ID（如 ${voiceSpec.defaultVoice}、af_heart）`;
      }
      return;
    }

    dom.ttsVoiceSelect.classList.remove("hidden");
    for (const v of voiceSpec.voices) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.tone ? `${v.label} · ${v.tone}` : v.label;
      dom.ttsVoiceSelect.appendChild(opt);
    }
    if (voiceSpec.supportsFreeform) {
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM_SPEECH_VOICE_SENTINEL;
      customOpt.textContent = "自定义音色名…";
      dom.ttsVoiceSelect.appendChild(customOpt);
    }

    dom.ttsVoiceSelect.value = selection.selectValue;
    dom.ttsVoiceCustomInput.classList.toggle("hidden", !selection.useCustomInput);
    if (selection.useCustomInput && selection.customInputValue && (modelChanged || !prevCustom)) {
      dom.ttsVoiceCustomInput.value = selection.customInputValue;
    }
  }

  function getSelectedTtsVoiceValue(activeModel: CapabilityModelOption | null): string | undefined {
    const voiceSpec = resolveSpeechVoiceOptions(activeModel);
    if (voiceSpec.voices.length === 0 || dom.ttsVoiceSelect.value === CUSTOM_SPEECH_VOICE_SENTINEL) {
      const custom = dom.ttsVoiceCustomInput.value.trim();
      return custom || voiceSpec.defaultVoice || undefined;
    }
    return dom.ttsVoiceSelect.value.trim() || voiceSpec.defaultVoice || undefined;
  }

  async function handleGenerateTts(adoptIntoProject: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    if (typeof desktop.generateTtsAsset !== "function") {
      shell.showToast("当前宿主暂不支持 AI 配音");
      return;
    }
    const caps = context.settings.getEffectiveMediaCapabilities();
    if (!caps.speechAvailable) {
      shell.showToast("先连接一个支持配音的服务商");
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
      return;
    }
    const text = dom.ttsScriptInput.value.trim();
    if (!text) {
      shell.showToast("请先输入配音台词或旁白文本");
      dom.ttsScriptInput.focus();
      return;
    }
    const activeSpeechModel = resolveEffectiveSpeechModel(caps, localState.ttsModelOverride);
    const voice = getSelectedTtsVoiceValue(activeSpeechModel);
    const stylePrompt = dom.ttsStyleInput.value.trim() || undefined;
    const customPath = callbacks.isDeveloperMode() && localState.ttsPathManuallyEdited ? dom.ttsOutputPathInput.value.trim() : "";
    const autoPath = buildUniqueMediaAssetPath({
      dir: "assets/audio",
      baseName: voice ? `voice-${voice}` : "voice",
      ext: "wav",
      existingPaths: callbacks.collectExistingWorkspacePaths(),
    });
    const rawPath = customPath || autoPath;
    const outputPath = /\.(wav|mp3)$/i.test(rawPath) ? rawPath : `${rawPath}.wav`;
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }

    const turnToken = adoptIntoProject ? makeTurnToken("tts") : undefined;
    localState.ttsBusy = true;
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `AI 配音${activeSpeechModel ? `（${activeSpeechModel.displayName}）` : ""}并导入项目`;
      shell.updateStatusChrome();
    }
    callbacks.renderMediaCapabilitiesUi();

    try {
      const res = await desktop.generateTtsAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        text,
        ...(activeSpeechModel ? { providerId: activeSpeechModel.providerId, model: activeSpeechModel.modelId } : {}),
        ...(voice ? { voice } : {}),
        ...(stylePrompt ? { stylePrompt } : {}),
        ...(adoptIntoProject ? {
          outputPath,
          ...(localState.ttsPreviewCandidateId ? { previewCandidateId: localState.ttsPreviewCandidateId } : {}),
        } : {}),
        adoptIntoProject,
        ...(adoptIntoProject
          ? {
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : {}),
      });

      if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching) return;
      localState.ttsPreviewCandidateId = res.previewCandidateId ?? null;
      const ttsDataUrl = `data:${res.tts.mediaType};base64,${res.tts.bytesBase64}`;
      dom.ttsPreviewAudio.src = ttsDataUrl;
      dom.ttsPreviewAudio.classList.remove("hidden");
      const formatBadge = res.tts.mediaType === "audio/mpeg" ? "MP3" : "WAV";
      const ttsMetaText = `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatBadge} · ${formatAudioDuration(res.tts.durationSec)}${res.tts.sampleRate ? ` · ${res.tts.sampleRate}Hz` : ""}${res.outputPath ? ` · ${res.outputPath}` : ""}`;
      dom.ttsPreviewMeta.textContent = ttsMetaText;
      dom.ttsPreviewBox.classList.remove("hidden");
      const ttsStageItem: AudioStageItem = {
        key: adoptIntoProject && res.outputPath ? `file:${res.outputPath}` : "mem:tts",
        title: text.slice(0, 22) || "AI 配音",
        ...(adoptIntoProject && res.outputPath ? { relPath: res.outputPath } : {}),
        dataUrl: ttsDataUrl,
        meta: ttsMetaText,
        ...(res.tts.durationSec !== undefined ? { durationSec: res.tts.durationSec } : {}),
        sourceKind: "tts",
      };
      localState.ttsLastPreview = adoptIntoProject ? null : ttsStageItem;
      rememberAudioRegenMeta(localState, ttsStageItem.key, {
        sourceKind: "tts",
        prompt: text,
        providerId: res.tts.provider,
        model: res.tts.model,
        voice: res.tts.voice,
        ...(stylePrompt ? { stylePrompt } : {}),
        ...(customPath || adoptIntoProject ? { outputPath: res.outputPath ?? outputPath } : {}),
      });
      void loadAudioIntoWaveformStage(ttsStageItem, { autoPlay: false, fallbackAudioEl: dom.ttsPreviewAudio });

      if (adoptIntoProject) {
        localState.ttsPathManuallyEdited = false;
        dom.ttsOutputPathInput.value = "";
        await context.projects.refreshSnapshot(snap.projectSessionId);
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching) return;
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        callbacks.resetWorkspaceMedia();
        void callbacks.refreshWorkspaceMediaSection();
        const tr = res.turnResult;
        if (tr?.workspaceConflict) return;
        if (tr?.committed && tr.revision) {
          context.stream.addNote("agent", `已生成 AI 配音并写入 ${res.outputPath ?? outputPath}（保存为 v${tr.revision.revision}）。`, {
            subtext: `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatAudioDuration(res.tts.durationSec)}`,
          });
          await context.preview.mountPreviewRevision({
            projectSessionId: snap.projectSessionId,
            revision: tr.revision.revision,
            captureFreeze: true,
          });
          if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
            shell.showToast(`配音已导入项目（v${tr.revision.revision}）`);
          }
        } else if (tr && !tr.committed) {
          shell.showToast(`配音已试听，但导入版本未通过校验：${tr.errorMessage ?? "已保留旧版"}`, 4200);
        } else {
          shell.showToast(`配音已写入 ${res.outputPath ?? outputPath}`);
        }
      } else {
        shell.showToast(`已生成试听音频（${formatAudioDuration(res.tts.durationSec)}）`);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        shell.showToast(`AI 配音生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      localState.ttsBusy = false;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        context.turns.drainPromptQueueIfIdle();
      }
      shell.updateStatusChrome();
      callbacks.renderMediaCapabilitiesUi();
    }
  }

  function renderProceduralSfxStudio(): void {
    dom.sfxPresetChips.replaceChildren();
    for (const preset of SFX_STUDIO_PRESETS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sfx-preset-chip${localState.sfxPreset === preset.id ? " active" : ""}`;
      chip.dataset.sfxPreset = preset.id;
      chip.textContent = preset.labelZh;
      chip.addEventListener("click", () => {
        localState.sfxPreset = preset.id;
        dom.sfxFreqInput.value = String(preset.defaultFrequencyHz);
        dom.sfxDurationInput.value = String(preset.defaultDurationSec);
        if (!localState.sfxPathManuallyEdited) {
          dom.sfxOutputPathInput.placeholder = `自动生成 assets/audio/${preset.id}-<id>.wav`;
        }
        renderProceduralSfxStudio();
      });
      dom.sfxPresetChips.appendChild(chip);
    }
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const busy = Boolean(snap && localState.sfxRequest?.projectSessionId === snap.projectSessionId);
    const canPreview = Boolean(snap && !busy);
    const canAdopt = Boolean(
      canPreview &&
        snap &&
        !shell.isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !snap.needsRepair &&
        (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
    );
    dom.btnSfxPreview.disabled = !canPreview;
    dom.btnSfxAdopt.disabled = !canAdopt;
    const activeDesc = SFX_STUDIO_PRESETS.find((p) => p.id === localState.sfxPreset);
    dom.sfxStatusHint.textContent = busy
      ? `正在合成「${activeDesc?.labelZh ?? localState.sfxPreset}」…`
      : "点击「即时试听」不会写入磁盘；满意后点击「保存并接入项目」自动验证入库";
  }

  async function handleSynthesizeProceduralAudio(adoptIntoProject: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    if (projectState.projectSwitching || localState.sfxRequest?.projectSessionId === snap.projectSessionId) return;
    if (typeof desktop.synthesizeProceduralAudio !== "function") {
      shell.showToast("当前宿主暂不支持程序化音效合成");
      return;
    }
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const seq = ++localState.sfxRequestSeq;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === origSessionId &&
      localState.sfxRequest?.seq === seq;
    const durationSec = Math.max(0.05, Math.min(8, Number(dom.sfxDurationInput.value) || 0.22));
    const frequencyHz = Math.max(60, Math.min(4000, Number(dom.sfxFreqInput.value) || 440));
    const volume = Math.max(0.05, Math.min(1, Number(dom.sfxVolumeInput.value) || 0.65));
    const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.sfxSeedInput.value) || 0)));
    const customOut = callbacks.isDeveloperMode() && localState.sfxPathManuallyEdited ? dom.sfxOutputPathInput.value.trim() : "";
    const autoOut = buildUniqueMediaAssetPath({
      dir: "assets/audio",
      baseName: localState.sfxPreset,
      ext: "wav",
      existingPaths: callbacks.collectExistingWorkspacePaths(),
    });
    const rawOut = customOut || autoOut;
    const outputPath = rawOut.toLowerCase().endsWith(".wav") ? rawOut : `${rawOut}.wav`;

    const turnToken = adoptIntoProject ? makeTurnToken("sfx") : undefined;
    localState.sfxRequest = { projectSessionId: origSessionId, seq };
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `保存程序化音效（${localState.sfxPreset}）`;
      shell.updateStatusChrome();
    }
    renderProceduralSfxStudio();

    try {
      const res = await desktop.synthesizeProceduralAudio({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        preset: localState.sfxPreset,
        durationSec,
        frequencyHz,
        volume,
        seed,
        ...(adoptIntoProject
          ? {
              outputPath,
              adoptIntoProject: true,
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : { adoptIntoProject: false }),
      });
      if (!isCurrent()) return;
      const latest = adoptIntoProject ? await context.projects.refreshSnapshot(origSessionId) : null;
      if (!isCurrent()) return;
      const syncPending = Boolean(adoptIntoProject && res.committed &&
        (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)));
      if (syncPending) projectState.workspaceSyncPending = true;

      dom.sfxPreviewAudio.src = res.wavDataUrl;
      dom.sfxPreviewAudio.classList.remove("hidden");
      const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
      const sfxMetaText = `${res.preset} · ${formatAudioDuration(res.durationSec)} · ${res.sampleRate}Hz · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存试听）"}`;
      dom.sfxPreviewMeta.textContent = sfxMetaText;
      dom.sfxPreviewBox.classList.remove("hidden");
      const activePresetLabel = SFX_STUDIO_PRESETS.find((p) => p.id === res.preset)?.labelZh ?? res.preset;
      const sfxStageItem: AudioStageItem = {
        key: savedPath ? `file:${savedPath}` : "mem:sfx",
        title: activePresetLabel,
        ...(savedPath ? { relPath: savedPath } : {}),
        dataUrl: res.wavDataUrl,
        bytes: res.bytes,
        durationSec: res.durationSec,
        meta: sfxMetaText,
        sourceKind: "sfx",
        provenance: {
          capability: "procedural",
          actualProvider: "pressmake-procedural",
          actualProviderName: "内置音频",
          actualSource: "built-in",
          state: "verified",
          badgeLabel: "内置音频",
        },
      };
      localState.sfxLastPreview = savedPath ? null : sfxStageItem;
      rememberAudioRegenMeta(localState, sfxStageItem.key, {
        sourceKind: "sfx",
        preset: res.preset,
        durationSec,
        frequencyHz,
        volume,
        seed,
        ...(customOut || savedPath ? { outputPath: savedPath ?? outputPath } : {}),
      });
      void loadAudioIntoWaveformStage(sfxStageItem, { autoPlay: true, fallbackAudioEl: dom.sfxPreviewAudio });

      if (adoptIntoProject) {
        localState.sfxPathManuallyEdited = false;
        dom.sfxOutputPathInput.value = "";
        callbacks.resetWorkspaceMedia();
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void callbacks.refreshWorkspaceMediaSection();
        if (res.committed && res.revision) {
          if (syncPending) {
            context.stream.addNote("agent", `音效已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
            shell.showToast("音效版本已保存，工作区待恢复同步", 4200);
          } else {
            context.stream.addNote("agent", `已合成程序化音效并写入 ${res.outputPath ?? outputPath}（保存为 v${res.revision.revision}）。`, {
              subtext: `预设 ${res.preset} · ${formatAudioDuration(res.durationSec)} · ${formatBytes(res.bytes)}`,
            });
            await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
            if (isCurrent()) shell.showToast(`音效已保存并接入项目（v${res.revision.revision}）`);
          }
        } else {
          shell.showToast(`音效未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
        }
      } else {
        shell.showToast(`已生成程序化试听音频（${formatAudioDuration(res.durationSec)}）`);
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`程序化音效合成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      const shouldRender = isCurrent();
      if (localState.sfxRequest?.seq === seq) localState.sfxRequest = null;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      if (shouldRender) {
        shell.updateStatusChrome();
        renderProceduralSfxStudio();
      }
    }
  }

  return {
    adoptRegenCandidate,
    applyAudioStudioMode,
    bindWaveformCanvasEvents,
    clearAudioWaveformStage,
    clearPlaybackFallbackWarning,
    dismissRegenCandidate,
    disposeAudioWaveformStage,
    drawAudioWaveform,
    getAudioStageDebugState: () => ({
      playing: audioWaveformPlaying,
      hasBuffer: Boolean(audioWaveformBuffer),
      hasActiveRaf: audioWaveformRaf !== null,
      hasObservers: Boolean(audioWaveformResizeObserver || audioThemeObserver),
      hasPauseListener: audioPauseEventBound,
      regenBusy: audioRegenBusy,
      hasPendingCandidate: Boolean(pendingRegenCandidate),
      pendingCandidateOperationId: pendingRegenCandidate?.operationId ?? null,
      auditioningCandidate: audioRegenAuditioningCandidate,
      currentItemKey: localState.audioStageItem?.key ?? null,
    }),
    handleAudioStageToChat,
    handleGenerateTts,
    handleRegenerateCurrentAudio,
    handleSynthesizeProceduralAudio,
    initWaveformObservers,
    loadAudioIntoWaveformStage,
    populateTtsModelAndVoiceSelects,
    renderAudioStudioShelf,
    renderProceduralSfxStudio,
    selectWorkspaceAudioFile,
    showPlaybackFallbackWarning,
    stopAudioStagePlayback,
    syncAudioStageControls,
    toggleAudioStagePlayback,
    toggleAudioWaveformLoop,
    toggleRegenCandidateAudition,
  };
}
