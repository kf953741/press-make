import {
  formatAudioDurationLabel,
  formatModel3dMetrics,
  type LiveGrowthBubbleItem,
  type LiveGrowthStateStore,
} from "./live-growth-state.js";
import { isSafeAudioDataUrl, isSafeHexColor, isSafeImageDataUrl } from "./types.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface AuditionAudioHandle {
  src: string;
  currentTime: number;
  play(): Promise<void> | void;
  pause(): void;
  removeAttribute?(name: string): void;
  load?(): void;
  addEventListener(type: "ended" | "error" | "pause", listener: () => void): void;
  removeEventListener(type: "ended" | "error" | "pause", listener: () => void): void;
}

export interface LiveGrowthOverlayDeps {
  hudContainer: HTMLElement;
  bubblesContainer: HTMLElement;
  store: LiveGrowthStateStore;
  onToggleMute: () => void;
  onApplyPendingCandidate: () => void;
  resolveBubbleAudioUrl: (item: LiveGrowthBubbleItem) => Promise<string | null>;
  onAuditionChange?: (playing: boolean) => void;
  createAudio?: (src: string) => AuditionAudioHandle;
}

function createSvgIcon(
  viewBox: string,
  width: number,
  height: number,
  build: (svg: SVGSVGElement) => void,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  build(svg);
  return svg;
}

function svgPath(d: string): SVGPathElement {
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", d);
  return p;
}

function createSpeakerIcon(muted: boolean): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 13, 13, (svg) => {
    svg.appendChild(svgPath("M2.8 6.2h2.5L8.6 3.5v9l-3.3-2.7H2.8V6.2z"));
    if (muted) {
      svg.appendChild(svgPath("M11 6l3 4"));
      svg.appendChild(svgPath("M14 6l-3 4"));
    } else {
      svg.appendChild(svgPath("M10.9 5.8a3.2 3.2 0 0 1 0 4.4"));
      svg.appendChild(svgPath("M12.7 4.2a5.4 5.4 0 0 1 0 7.6"));
    }
  });
}

function createCubeIcon(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 15, 15, (svg) => {
    svg.appendChild(svgPath("M8 2.1L13.1 5v6L8 13.9 2.9 11V5L8 2.1z"));
    svg.appendChild(svgPath("M8 8v5.9"));
    svg.appendChild(svgPath("M8 8L2.9 5"));
    svg.appendChild(svgPath("M8 8l5.1-3"));
  });
}

function createPlayPauseIcon(playing: boolean): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 12, 12, (svg) => {
    if (playing) {
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("stroke", "none");
      const r1 = document.createElementNS(SVG_NS, "rect");
      r1.setAttribute("x", "4");
      r1.setAttribute("y", "3.2");
      r1.setAttribute("width", "2.8");
      r1.setAttribute("height", "9.6");
      r1.setAttribute("rx", "0.8");
      const r2 = document.createElementNS(SVG_NS, "rect");
      r2.setAttribute("x", "9.2");
      r2.setAttribute("y", "3.2");
      r2.setAttribute("width", "2.8");
      r2.setAttribute("height", "9.6");
      r2.setAttribute("rx", "0.8");
      svg.appendChild(r1);
      svg.appendChild(r2);
    } else {
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("stroke", "none");
      svg.appendChild(svgPath("M4.6 3.2l8.2 4.8-8.2 4.8V3.2z"));
    }
  });
}

function defaultCreateAudio(src: string): AuditionAudioHandle {
  if (typeof Audio !== "undefined") {
    return new Audio(src) as unknown as AuditionAudioHandle;
  }
  const el = document.createElement("audio");
  el.src = src;
  return el as unknown as AuditionAudioHandle;
}

export class LiveGrowthOverlay {
  private activeAudio: AuditionAudioHandle | null = null;
  private activeAudioCleanup: (() => void) | null = null;
  private activeAudioBubbleId: string | null = null;
  private audioRequestSeq = 0;

  constructor(private readonly deps: LiveGrowthOverlayDeps) {}

  stopAudio(): void {
    this.audioRequestSeq += 1;
    const audio = this.activeAudio;
    const cleanup = this.activeAudioCleanup;
    this.activeAudio = null;
    this.activeAudioCleanup = null;
    this.activeAudioBubbleId = null;
    cleanup?.();
    if (audio) {
      try {
        audio.pause();
      } catch {
        // Ignore media pause failures on teardown.
      }
      try {
        if (audio.removeAttribute) audio.removeAttribute("src");
        else audio.src = "";
        audio.load?.();
      } catch {
        // Ignore read-only stub failures.
      }
      this.deps.onAuditionChange?.(false);
    }
    this.deps.store.setPlayingAudio(null);
    this.deps.store.setLoadingAudio(null);
  }

  private async handleToggleBubbleAudio(item: LiveGrowthBubbleItem): Promise<void> {
    const { store } = this.deps;
    const bubbleId = item.payload.bubbleId;

    // Clicking the currently playing bubble pauses it cleanly.
    if (this.activeAudioBubbleId === bubbleId && store.getSnapshot().playingBubbleId === bubbleId) {
      this.stopAudio();
      this.renderBubbles();
      return;
    }

    // Always pause any previously playing bubble audio first.
    this.stopAudio();
    const reqSeq = ++this.audioRequestSeq;

    let safeUrl: string | null = null;
    const inlineCandidate = item.resolvedAudioDataUrl ?? item.payload.audioDataUrl;
    if (isSafeAudioDataUrl(inlineCandidate)) {
      safeUrl = inlineCandidate.trim();
    } else {
      store.setLoadingAudio(bubbleId);
      this.renderBubbles();
      try {
        const fetched = await this.deps.resolveBubbleAudioUrl(item);
        if (reqSeq !== this.audioRequestSeq) return;
        if (isSafeAudioDataUrl(fetched)) {
          safeUrl = fetched.trim();
          store.cacheBubbleAudioDataUrl(bubbleId, safeUrl);
        }
      } catch {
        if (reqSeq !== this.audioRequestSeq) return;
      } finally {
        if (reqSeq === this.audioRequestSeq && store.getSnapshot().loadingAudioBubbleId === bubbleId) {
          store.setLoadingAudio(null);
        }
      }
    }

    if (reqSeq !== this.audioRequestSeq || !store.getSnapshot().bubbles.some((entry) => entry.payload.bubbleId === bubbleId)) return;
    if (!safeUrl) {
      this.renderBubbles();
      return;
    }

    const factory = this.deps.createAudio ?? defaultCreateAudio;
    const audio = factory(safeUrl);
    if (!audio.src) {
      audio.src = safeUrl;
    }

    const onEndedOrError = () => {
      if (this.activeAudio !== audio) return;
      this.stopAudio();
      this.renderBubbles();
    };
    audio.addEventListener("ended", onEndedOrError);
    audio.addEventListener("error", onEndedOrError);

    this.activeAudio = audio;
    this.activeAudioBubbleId = bubbleId;
    this.activeAudioCleanup = () => {
      audio.removeEventListener("ended", onEndedOrError);
      audio.removeEventListener("error", onEndedOrError);
    };

    store.setPlayingAudio(bubbleId);
    this.deps.onAuditionChange?.(true);
    this.renderBubbles();

    try {
      await audio.play();
    } catch {
      if (this.activeAudio === audio) {
        this.stopAudio();
        this.renderBubbles();
      }
    }
  }

  render(): void {
    this.renderHud();
    this.renderBubbles();
  }

  renderHud(): void {
    const snap = this.deps.store.getSnapshot();
    const hud = this.deps.hudContainer;
    const isBuilding = snap.probeState === "probing" || snap.probeState === "editing_in_progress";
    const hasPending = Boolean(snap.pendingCandidate);
    const hasLiveCandidate = snap.turnActive && Boolean(snap.activeLiveCandidateId);
    const shouldShow =
      (snap.turnActive && (isBuilding || Boolean(snap.latestBadgeLabel))) ||
      hasPending;

    hud.classList.toggle("hidden", !shouldShow);
    if (!shouldShow) {
      hud.replaceChildren();
      return;
    }

    const pill = document.createElement("div");
    pill.className = "pm-lg-pill";
    if (snap.pendingCandidate) {
      pill.classList.add("is-ready", "pm-lg-pill-pending");
      pill.dataset.probeState = "pending_swap";
      const swapBtn = document.createElement("button");
      swapBtn.type = "button";
      swapBtn.className = "pm-lg-swap-btn";
      swapBtn.dataset.action = "apply-pending-candidate";
      swapBtn.dataset.candidateId = snap.pendingCandidate.candidateId;
      swapBtn.textContent = "✨ 有新画面 · 点击切换";
      swapBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.deps.onApplyPendingCandidate();
      });
      pill.appendChild(swapBtn);
      hud.replaceChildren(pill);
      return;
    }
    if (isBuilding) {
      pill.classList.add("is-building");
      pill.dataset.probeState = snap.probeState;
    } else {
      pill.classList.add("is-ready");
      pill.dataset.probeState = "live_ready";
    }

    const dot = document.createElement("span");
    dot.className = `pm-lg-dot ${isBuilding ? "is-building" : "is-ready"}`;
    dot.setAttribute("aria-hidden", "true");
    pill.appendChild(dot);

    const copy = document.createElement("div");
    copy.className = "pm-lg-pill-copy";

    const title = document.createElement("span");
    title.className = "pm-lg-pill-title";
    title.textContent =
      isBuilding && snap.statusMessage
        ? snap.statusMessage
        : snap.latestBadgeLabel ?? "新画面可查看";
    copy.appendChild(title);

    if (isBuilding && snap.keepingLastGood) {
      const sub = document.createElement("span");
      sub.className = "pm-lg-pill-sub";
      sub.textContent = "当前画面保持运行";
      copy.appendChild(sub);
    }

    pill.appendChild(copy);

    if (hasLiveCandidate) {
      const muteBtn = document.createElement("button");
      muteBtn.type = "button";
      muteBtn.className = `pm-lg-mute-btn${snap.autoMuted ? " is-muted" : ""}${!snap.autoMuted && snap.muteAwaitingGesture ? " is-awaiting-gesture" : ""}`;
      muteBtn.dataset.action = "toggle-mute";
      muteBtn.setAttribute("aria-pressed", String(snap.autoMuted));
      muteBtn.title = snap.autoMuted
        ? "当前自动静音，点此实时开启游戏声音"
        : snap.muteAwaitingGesture
          ? "浏览器需要一次点击手势，请点一下游戏画面开启声音"
          : "点击静音当前实时画面";

      muteBtn.appendChild(createSpeakerIcon(snap.autoMuted));
      const muteLabel = document.createElement("span");
      muteLabel.className = "pm-lg-mute-label";
      muteLabel.textContent = snap.autoMuted
        ? "已静音 · 点此开启声音"
        : snap.muteAwaitingGesture
          ? "点一下画面开启声音"
          : "静音";
      muteBtn.appendChild(muteLabel);

      muteBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.deps.onToggleMute();
      });
      pill.appendChild(muteBtn);
    }

    hud.replaceChildren(pill);
  }

  renderBubbles(): void {
    const snap = this.deps.store.getSnapshot();
    const container = this.deps.bubblesContainer;
    const items = snap.bubbles;
    const auditionId = this.activeAudioBubbleId ?? snap.loadingAudioBubbleId;
    if (auditionId && !items.some((item) => item.payload.bubbleId === auditionId)) this.stopAudio();

    container.classList.toggle("hidden", items.length === 0);
    if (items.length === 0) {
      container.replaceChildren();
      return;
    }

    const head = document.createElement("div");
    head.className = "pm-lg-bubbles-head";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "pm-lg-bubbles-toggle";
    toggleBtn.dataset.action = "toggle-bubbles";
    toggleBtn.setAttribute("aria-expanded", String(!snap.bubblesCollapsed));

    const toggleTitle = document.createElement("span");
    toggleTitle.textContent = `实时动态 · ${items.length}`;
    toggleBtn.appendChild(toggleTitle);

    const toggleChevron = document.createElement("span");
    toggleChevron.className = "pm-lg-bubbles-chevron";
    toggleChevron.textContent = snap.bubblesCollapsed ? "展开" : "收起";
    toggleBtn.appendChild(toggleChevron);

    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.deps.store.toggleBubblesCollapsed();
      this.renderBubbles();
    });
    head.appendChild(toggleBtn);

    if (!snap.bubblesCollapsed) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "pm-lg-bubbles-clear";
      clearBtn.dataset.action = "clear-bubbles";
      clearBtn.textContent = "清空";
      clearBtn.title = "清空当前动态卡片";
      clearBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.stopAudio();
        this.deps.store.dismissAllBubbles();
        this.renderBubbles();
      });
      head.appendChild(clearBtn);
    }

    if (snap.bubblesCollapsed) {
      container.replaceChildren(head);
      return;
    }

    const list = document.createElement("div");
    list.className = "pm-lg-bubbles-list";

    for (const item of items) {
      list.appendChild(this.buildBubbleCard(item, snap.playingBubbleId, snap.loadingAudioBubbleId));
    }

    container.replaceChildren(head, list);
  }

  private buildBubbleCard(
    item: LiveGrowthBubbleItem,
    playingBubbleId: string | null,
    loadingAudioBubbleId: string | null,
  ): HTMLElement {
    const { payload } = item;
    const card = document.createElement("article");
    card.className = "pm-lg-bubble-card";
    card.dataset.bubbleId = payload.bubbleId;
    card.dataset.bubbleKind = payload.kind;

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "pm-lg-bubble-dismiss";
    dismissBtn.dataset.action = "dismiss-bubble";
    dismissBtn.setAttribute("aria-label", "关闭动态");
    dismissBtn.textContent = "×";
    dismissBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this.activeAudioBubbleId === payload.bubbleId || loadingAudioBubbleId === payload.bubbleId) {
        this.stopAudio();
      }
      this.deps.store.dismissBubble(payload.bubbleId);
      this.renderBubbles();
    });

    if (payload.kind === "image" || payload.kind === "playtest_screenshot") {
      if (isSafeImageDataUrl(payload.thumbnailDataUrl)) {
        const media = document.createElement("div");
        media.className = "pm-lg-bubble-media";
        const img = document.createElement("img");
        img.className = "pm-lg-bubble-thumb";
        img.src = payload.thumbnailDataUrl;
        img.alt = payload.title;
        media.appendChild(img);
        card.appendChild(media);
      }
      const meta = this.buildBubbleTextBlock(payload.title, payload.subtitle);
      card.appendChild(meta);
      card.appendChild(dismissBtn);
      return card;
    }

    if (payload.kind === "model3d") {
      const row = document.createElement("div");
      row.className = "pm-lg-bubble-row";

      const glyph = document.createElement("span");
      glyph.className = "pm-lg-bubble-glyph";
      glyph.appendChild(createCubeIcon());
      row.appendChild(glyph);

      const subtitle = payload.model3dSummary
        ? formatModel3dMetrics(payload.model3dSummary)
        : payload.subtitle;
      row.appendChild(this.buildBubbleTextBlock(payload.title, subtitle));
      card.appendChild(row);
      card.appendChild(dismissBtn);
      return card;
    }

    if (payload.kind === "vfx") {
      const safePalette = (payload.vfxSummary?.palette ?? []).filter((hex) => isSafeHexColor(hex)).slice(0, 6);
      const layerSubtitle = payload.vfxSummary
        ? `${payload.vfxSummary.layerCount} 层特效${payload.subtitle ? ` · ${payload.subtitle}` : ""}`
        : payload.subtitle;
      card.appendChild(this.buildBubbleTextBlock(payload.title, layerSubtitle));

      if (safePalette.length > 0) {
        const swatches = document.createElement("div");
        swatches.className = "pm-lg-vfx-swatches";
        swatches.setAttribute("aria-label", "特效配色");
        for (const hex of safePalette) {
          const dot = document.createElement("span");
          dot.className = "pm-lg-vfx-swatch";
          dot.style.backgroundColor = hex;
          dot.title = hex;
          swatches.appendChild(dot);
        }
        card.appendChild(swatches);
      }

      card.appendChild(dismissBtn);
      return card;
    }

    // audio_sfx / audio_music
    const row = document.createElement("div");
    row.className = "pm-lg-bubble-row";

    const isPlaying = playingBubbleId === payload.bubbleId;
    const isLoading = loadingAudioBubbleId === payload.bubbleId;
    const audioBtn = document.createElement("button");
    audioBtn.type = "button";
    audioBtn.className = `pm-lg-audio-btn${isPlaying ? " is-playing" : ""}`;
    audioBtn.dataset.action = "play-audio";
    audioBtn.dataset.audioState = isLoading ? "loading" : isPlaying ? "playing" : "idle";
    audioBtn.disabled = isLoading;
    audioBtn.setAttribute("aria-label", isPlaying ? "暂停试听" : "试听音频");
    audioBtn.appendChild(createPlayPauseIcon(isPlaying));

    const btnText = document.createElement("span");
    btnText.textContent = isLoading ? "加载…" : isPlaying ? "暂停" : "试听";
    audioBtn.appendChild(btnText);

    audioBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.handleToggleBubbleAudio(item);
    });

    const durationText = formatAudioDurationLabel(payload.durationSec);
    const kindTag = payload.kind === "audio_music" ? "背景音乐" : "音效";
    const subParts = [kindTag, durationText, payload.subtitle].filter(Boolean);
    row.appendChild(audioBtn);
    row.appendChild(this.buildBubbleTextBlock(payload.title, subParts.join(" · ")));

    card.appendChild(row);
    card.appendChild(dismissBtn);
    return card;
  }

  private buildBubbleTextBlock(titleText: string, subtitleText?: string): HTMLElement {
    const block = document.createElement("div");
    block.className = "pm-lg-bubble-copy";

    const title = document.createElement("div");
    title.className = "pm-lg-bubble-title";
    title.textContent = titleText;
    block.appendChild(title);

    if (subtitleText) {
      const sub = document.createElement("div");
      sub.className = "pm-lg-bubble-sub";
      sub.textContent = subtitleText;
      block.appendChild(sub);
    }
    return block;
  }

  dispose(): void {
    this.stopAudio();
    this.deps.hudContainer.replaceChildren();
    this.deps.bubblesContainer.replaceChildren();
  }
}
