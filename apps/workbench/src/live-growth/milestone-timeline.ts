import { formatRelativeTime } from "../state.js";
import {
  formatMilestoneStepCode,
  type LiveGrowthStateStore,
} from "./live-growth-state.js";
import {
  isSafeImageDataUrl,
  type GrowthMilestoneEntry,
  type LiveGrowthStageKind,
} from "./types.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const POPOVER_WIDTH = 264;
const POPOVER_HEIGHT = 236;
const VIEWPORT_MARGIN = 12;

export interface MilestoneRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface AnchoredMilestonePopoverPosition {
  left: number;
  top: number;
  placement: "above" | "below";
}

export function computeMilestonePopoverPosition(
  anchor: MilestoneRectLike,
  viewportWidth: number,
  viewportHeight: number,
  popoverWidth = POPOVER_WIDTH,
  popoverHeight = POPOVER_HEIGHT,
): AnchoredMilestonePopoverPosition {
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - popoverWidth - VIEWPORT_MARGIN);
  const centeredLeft = anchor.left + anchor.width / 2 - popoverWidth / 2;
  const left = Math.round(Math.min(Math.max(centeredLeft, VIEWPORT_MARGIN), maxLeft));

  const spaceAbove = anchor.top - VIEWPORT_MARGIN - 8;
  if (spaceAbove >= popoverHeight || anchor.top >= viewportHeight - anchor.bottom) {
    const top = Math.max(VIEWPORT_MARGIN, Math.round(anchor.top - popoverHeight - 8));
    return { left, top, placement: "above" };
  }
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - popoverHeight - VIEWPORT_MARGIN);
  const top = Math.min(maxTop, Math.round(anchor.bottom + 8));
  return { left, top, placement: "below" };
}

export interface MilestoneTimelineDeps {
  container: HTMLElement;
  store: LiveGrowthStateStore;
  isWriteRunning: () => boolean;
  isProjectSwitching: () => boolean;
  getCurrentHeadRevision: () => number | null;
  canCompareRevisions: () => boolean;
  onSelectLiveCandidate: (candidateId: string) => void;
  onMountRevision: (revision: number) => void;
  onStartAbCompare: (revA: number, revB: number) => void;
  onRollbackToRevision: (revision: number) => void;
  onRequestRevisionThumbnail: (revision: number) => void;
}

function stageGlyphPath(stageKind: LiveGrowthStageKind): string {
  switch (stageKind) {
    case "graybox":
      return "M3 4.5h10v7H3zM6 8h4";
    case "gameplay":
      return "M3.5 9.5a2.5 2.5 0 0 1 2.2-2.5h4.6a2.5 2.5 0 0 1 2.2 2.5l.4 2a1.3 1.3 0 0 1-2.2 1l-1.3-1.2H6.6L5.3 12.5a1.3 1.3 0 0 1-2.2-1l.4-2z";
    case "model3d":
      return "M8 2.2L13 5v6L8 13.8 3 11V5L8 2.2zM8 8v5.8M8 8L3 5M8 8l5-3";
    case "vfx_audio":
      return "M8 2.4l1.4 3.6 3.6 1.4-3.6 1.4L8 12.4 6.6 8.8 3 7.4l3.6-1.4L8 2.4z";
    case "polish":
      return "M3.5 8.4l3 3 6-6.2";
    default:
      return "M4 8h8M8 4v8";
  }
}

function createStageGlyph(stageKind: LiveGrowthStageKind): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.45");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", stageGlyphPath(stageKind));
  svg.appendChild(path);
  return svg;
}

function createChevronIcon(expanded: boolean): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", expanded ? "M4 6.2l4 4 4-4" : "M6.2 4l4 4-4 4");
  svg.appendChild(path);
  return svg;
}

export class MilestoneTimelineView {
  private hoveredMilestoneId: string | null = null;
  private popoverAnchorRect: MilestoneRectLike | null = null;
  private closePopoverTimer: ReturnType<typeof setTimeout> | null = null;
  private popoverEl: HTMLElement | null = null;
  private readonly requestedRevisions = new Set<string>();

  constructor(private readonly deps: MilestoneTimelineDeps) {}

  closePopover(): boolean {
    this.clearCloseTimer();
    if (!this.hoveredMilestoneId) return false;
    this.hoveredMilestoneId = null;
    this.popoverAnchorRect = null;
    if (this.popoverEl) {
      this.popoverEl.classList.add("hidden");
      this.popoverEl.replaceChildren();
    }
    return true;
  }

  resetEvidenceRequests(): void {
    this.requestedRevisions.clear();
    this.closePopover();
  }

  private clearCloseTimer(): void {
    if (this.closePopoverTimer !== null) {
      clearTimeout(this.closePopoverTimer);
      this.closePopoverTimer = null;
    }
  }

  private scheduleClosePopover(): void {
    this.clearCloseTimer();
    this.closePopoverTimer = setTimeout(() => {
      this.closePopoverTimer = null;
      this.closePopover();
    }, 140);
  }

  private openPopoverFor(entry: GrowthMilestoneEntry, anchorEl: HTMLElement): void {
    this.clearCloseTimer();
    this.hoveredMilestoneId = entry.id;
    const rect =
      typeof anchorEl.getBoundingClientRect === "function"
        ? anchorEl.getBoundingClientRect()
        : { left: 120, top: 420, right: 240, bottom: 510, width: 120, height: 90 };
    this.popoverAnchorRect = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
    if (entry.source === "revision" && entry.revision !== undefined && !entry.thumbnailDataUrl) {
      this.requestThumbnailIfNeeded(entry.revision);
    }
    this.renderPopover();
  }

  private requestThumbnailIfNeeded(revision: number): void {
    const sessionId = this.deps.store.getSnapshot().projectSessionId;
    if (!sessionId) return;
    const key = `${sessionId}:${revision}`;
    if (this.requestedRevisions.has(key)) return;
    this.requestedRevisions.add(key);
    this.deps.onRequestRevisionThumbnail(revision);
  }

  render(): void {
    const { container, store } = this.deps;
    const snap = store.getSnapshot();
    const milestones = store.getMergedMilestones();
    const visible = store.shouldShowTimeline();

    container.classList.toggle("hidden", !visible);
    if (!visible) {
      this.closePopover();
      container.replaceChildren();
      this.popoverEl = null;
      return;
    }

    const expanded = store.isTimelineExpanded();
    container.classList.toggle("is-expanded", expanded);
    container.classList.toggle("is-collapsed", !expanded);

    const head = document.createElement("div");
    head.className = "pm-lg-timeline-head";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "pm-lg-timeline-toggle";
    toggleBtn.dataset.action = "toggle-timeline";
    toggleBtn.setAttribute("aria-expanded", String(expanded));
    toggleBtn.appendChild(createChevronIcon(expanded));

    if (snap.turnActive && snap.inTurnMilestones.length > 0) {
      const liveDot = document.createElement("span");
      liveDot.className = "pm-lg-timeline-live-dot";
      liveDot.setAttribute("aria-hidden", "true");
      toggleBtn.appendChild(liveDot);
    }

    const hasCommitted = snap.committedMilestones.length > 0;
    const hasLive = snap.inTurnMilestones.length > 0;

    const toggleLabel = document.createElement("span");
    toggleLabel.className = "pm-lg-timeline-title";
    toggleLabel.textContent =
      hasLive && hasCommitted
        ? "本轮试玩进度 · 版本历史"
        : hasLive
          ? "本轮试玩进度"
          : "版本历史";
    toggleBtn.appendChild(toggleLabel);

    const countSpan = document.createElement("span");
    countSpan.className = "pm-lg-timeline-count";
    countSpan.textContent = hasLive && hasCommitted
      ? `${snap.committedMilestones.length} 版 · ${snap.inTurnMilestones.length} 临时`
      : hasLive
        ? `${snap.inTurnMilestones.length} 个临时节点`
        : `${snap.committedMilestones.length} 个已保存版本`;
    toggleBtn.appendChild(countSpan);

    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.closePopover();
      store.toggleTimelineExpanded();
      this.render();
    });
    head.appendChild(toggleBtn);

    const activeEntry =
      milestones.find((item) => item.id === snap.selectedMilestoneId) ?? milestones[milestones.length - 1];
    const headSummary = document.createElement("span");
    headSummary.className = "pm-lg-timeline-summary";
    if (activeEntry) {
      headSummary.textContent = expanded
        ? "点击节点切换试玩 · 悬停预览"
        : `当前 ${formatMilestoneStepCode(activeEntry)} · ${activeEntry.label}`;
    }
    head.appendChild(headSummary);

    const body = document.createElement("div");
    body.className = `pm-lg-timeline-body${expanded ? "" : " hidden"}`;

    if (expanded) {
      const track = document.createElement("div");
      track.className = "pm-lg-timeline-track";
      track.setAttribute("role", "list");

      const writeBusy = this.deps.isWriteRunning() || this.deps.isProjectSwitching();
      // Lazily hydrate up to the latest 8 committed revisions visible in the strip.
      const recentCommitted = snap.committedMilestones.slice(-8);
      for (const revItem of recentCommitted) {
        if (revItem.revision !== undefined && !revItem.thumbnailDataUrl) {
          this.requestThumbnailIfNeeded(revItem.revision);
        }
      }

      const appendGroup = (
        groupKind: "committed" | "live",
        groupLabel: string,
        entries: readonly GrowthMilestoneEntry[],
        showLabel: boolean,
      ) => {
        const group = document.createElement("div");
        group.className = `pm-lg-timeline-group is-${groupKind}`;
        group.dataset.milestoneGroup = groupKind;

        if (showLabel) {
          const labelEl = document.createElement("div");
          labelEl.className = "pm-lg-timeline-group-label";
          labelEl.textContent = groupLabel;
          group.appendChild(labelEl);
        }

        const row = document.createElement("div");
        row.className = "pm-lg-timeline-group-row";
        entries.forEach((entry, index) => {
          if (index > 0) {
            const arrow = document.createElement("span");
            arrow.className = "pm-lg-milestone-arrow";
            arrow.setAttribute("aria-hidden", "true");
            arrow.textContent = "→";
            row.appendChild(arrow);
          }
          row.appendChild(this.buildMilestoneItem(entry, snap.selectedMilestoneId === entry.id, writeBusy));
        });
        group.appendChild(row);
        track.appendChild(group);
      };

      const showGroupLabels = hasCommitted && hasLive;
      if (hasCommitted) {
        appendGroup("committed", "版本历史", snap.committedMilestones, showGroupLabels);
      }
      if (hasCommitted && hasLive) {
        const divider = document.createElement("div");
        divider.className = "pm-lg-timeline-divider";
        divider.setAttribute("aria-hidden", "true");
        track.appendChild(divider);
      }
      if (hasLive) {
        appendGroup("live", "本轮试玩进度", snap.inTurnMilestones, showGroupLabels);
      }
      body.appendChild(track);
    }

    const popover = document.createElement("div");
    popover.className = "pm-lg-milestone-popover hidden";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", "里程碑预览");
    popover.addEventListener("mouseenter", () => {
      this.clearCloseTimer();
    });
    popover.addEventListener("mouseleave", () => {
      this.scheduleClosePopover();
    });
    this.popoverEl = popover;

    container.replaceChildren(head, body, popover);
    if (expanded && this.hoveredMilestoneId) {
      this.renderPopover();
    }
  }

  private buildMilestoneItem(
    entry: GrowthMilestoneEntry,
    isActive: boolean,
    writeBusy: boolean,
  ): HTMLElement {
    const item = document.createElement("div");
    item.className = `pm-lg-milestone-item${isActive ? " is-active" : ""}${entry.source === "live_candidate" ? " is-live" : ""}`;
    item.setAttribute("role", "listitem");
    item.dataset.milestoneId = entry.id;
    item.dataset.milestoneSource = entry.source;
    if (entry.revision !== undefined) {
      item.dataset.revision = String(entry.revision);
    }
    if (entry.candidateId) {
      item.dataset.candidateId = entry.candidateId;
    }

    const cardBtn = document.createElement("button");
    cardBtn.type = "button";
    cardBtn.className = "pm-lg-milestone-card";
    cardBtn.dataset.action = entry.source === "live_candidate" ? "mount-live-candidate" : "mount-revision";
    cardBtn.setAttribute("aria-current", isActive ? "true" : "false");
    cardBtn.title = `${formatMilestoneStepCode(entry)} · ${entry.label}`;

    const thumb = document.createElement("div");
    thumb.className = "pm-lg-milestone-thumb";
    if (isSafeImageDataUrl(entry.thumbnailDataUrl)) {
      const img = document.createElement("img");
      img.className = "pm-lg-milestone-img";
      img.src = entry.thumbnailDataUrl;
      img.alt = entry.label;
      thumb.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "pm-lg-milestone-placeholder";
      placeholder.appendChild(createStageGlyph(entry.stageKind));
      thumb.appendChild(placeholder);
    }
    cardBtn.appendChild(thumb);

    const caption = document.createElement("div");
    caption.className = "pm-lg-milestone-caption";

    const code = document.createElement("span");
    code.className = "pm-lg-milestone-code";
    code.textContent = formatMilestoneStepCode(entry);
    caption.appendChild(code);

    const label = document.createElement("span");
    label.className = "pm-lg-milestone-label";
    label.textContent = entry.label;
    caption.appendChild(label);

    cardBtn.appendChild(caption);

    cardBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.closePopover();
      if (entry.source === "live_candidate" && entry.candidateId) {
        this.deps.onSelectLiveCandidate(entry.candidateId);
      } else if (entry.source === "revision" && entry.revision !== undefined) {
        this.deps.onMountRevision(entry.revision);
      }
    });

    item.appendChild(cardBtn);

    if (entry.source === "revision" && entry.canRollback && entry.revision !== undefined) {
      const revNum = entry.revision;
      const rollbackBtn = document.createElement("button");
      rollbackBtn.type = "button";
      rollbackBtn.className = "pm-lg-milestone-rollback";
      rollbackBtn.dataset.action = "rollback";
      rollbackBtn.dataset.revision = String(revNum);
      rollbackBtn.disabled = writeBusy;
      rollbackBtn.textContent = "回到此版本";
      rollbackBtn.title = `一键回退到 v${revNum}`;
      rollbackBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.closePopover();
        if (!this.deps.isWriteRunning() && !this.deps.isProjectSwitching()) {
          this.deps.onRollbackToRevision(revNum);
        }
      });
      item.appendChild(rollbackBtn);
    }

    item.addEventListener("mouseenter", () => {
      this.openPopoverFor(entry, item);
    });
    item.addEventListener("mouseleave", () => {
      this.scheduleClosePopover();
    });
    item.addEventListener("focusin", () => {
      this.openPopoverFor(entry, item);
    });
    item.addEventListener("focusout", () => {
      this.scheduleClosePopover();
    });

    return item;
  }

  private renderPopover(): void {
    const popover = this.popoverEl;
    if (!popover || !this.hoveredMilestoneId || !this.popoverAnchorRect) {
      if (popover) {
        popover.classList.add("hidden");
        popover.replaceChildren();
      }
      return;
    }

    const snap = this.deps.store.getSnapshot();
    const entry = this.deps.store.getMergedMilestones().find((item) => item.id === this.hoveredMilestoneId);
    if (!entry) {
      this.closePopover();
      return;
    }

    const viewportWidth = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
    const viewportHeight = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    const pos = computeMilestonePopoverPosition(this.popoverAnchorRect, viewportWidth, viewportHeight);
    popover.style.left = `${pos.left}px`;
    popover.style.top = `${pos.top}px`;
    popover.dataset.placement = pos.placement;
    popover.dataset.milestoneId = entry.id;

    const previewBox = document.createElement("div");
    previewBox.className = "pm-lg-popover-media";
    if (isSafeImageDataUrl(entry.thumbnailDataUrl)) {
      const img = document.createElement("img");
      img.className = "pm-lg-popover-img";
      img.src = entry.thumbnailDataUrl;
      img.alt = entry.label;
      previewBox.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "pm-lg-popover-placeholder";
      placeholder.appendChild(createStageGlyph(entry.stageKind));
      const hint = document.createElement("span");
      hint.textContent =
        entry.source === "live_candidate"
          ? "本轮临时画面（未保存为版本）"
          : `已保存正式版本 v${entry.revision ?? entry.order}`;
      placeholder.appendChild(hint);
      previewBox.appendChild(placeholder);
    }

    const metaHead = document.createElement("div");
    metaHead.className = "pm-lg-popover-head";

    const stepTag = document.createElement("span");
    stepTag.className = "pm-lg-popover-code";
    stepTag.textContent =
      entry.source === "live_candidate"
        ? `本轮试玩进度 · ${formatMilestoneStepCode(entry)}`
        : `版本历史 · ${formatMilestoneStepCode(entry)}`;
    metaHead.appendChild(stepTag);

    const timeText = formatRelativeTime(entry.createdAt);
    if (timeText) {
      const timeEl = document.createElement("span");
      timeEl.className = "pm-lg-popover-time";
      timeEl.textContent = timeText;
      metaHead.appendChild(timeEl);
    }

    const title = document.createElement("div");
    title.className = "pm-lg-popover-title";
    title.textContent = entry.label;

    const bodyNodes: HTMLElement[] = [previewBox, metaHead, title];

    if (entry.detail && entry.detail !== entry.label) {
      const detail = document.createElement("div");
      detail.className = "pm-lg-popover-detail";
      detail.textContent = entry.detail;
      bodyNodes.push(detail);
    }

    const actions = document.createElement("div");
    actions.className = "pm-lg-popover-actions";
    const writeBusy = this.deps.isWriteRunning() || this.deps.isProjectSwitching();
    const isSelected = snap.selectedMilestoneId === entry.id;

    if (entry.source === "live_candidate" && entry.candidateId) {
      const candidateId = entry.candidateId;
      const mountBtn = document.createElement("button");
      mountBtn.type = "button";
      mountBtn.className = "pm-lg-popover-btn is-primary";
      mountBtn.dataset.action = "popover-mount-live";
      mountBtn.textContent = isSelected ? "重新加载此节点" : "试玩此节点";
      mountBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.closePopover();
        this.deps.onSelectLiveCandidate(candidateId);
      });
      actions.appendChild(mountBtn);
    } else if (entry.source === "revision" && entry.revision !== undefined) {
      const revNum = entry.revision;
      if (!isSelected) {
        const mountBtn = document.createElement("button");
        mountBtn.type = "button";
        mountBtn.className = "pm-lg-popover-btn";
        mountBtn.dataset.action = "popover-mount-revision";
        mountBtn.textContent = "试玩此版本";
        mountBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.closePopover();
          this.deps.onMountRevision(revNum);
        });
        actions.appendChild(mountBtn);
      }

      const headRev = this.deps.getCurrentHeadRevision();
      if (this.deps.canCompareRevisions() && headRev !== null && headRev !== revNum && !writeBusy) {
        const compareBtn = document.createElement("button");
        compareBtn.type = "button";
        compareBtn.className = "pm-lg-popover-btn";
        compareBtn.dataset.action = "popover-compare";
        compareBtn.textContent = `对比 v${headRev}`;
        compareBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.closePopover();
          this.deps.onStartAbCompare(revNum, headRev);
        });
        actions.appendChild(compareBtn);
      }

      if (entry.canRollback) {
        const rollbackBtn = document.createElement("button");
        rollbackBtn.type = "button";
        rollbackBtn.className = "pm-lg-popover-btn is-primary";
        rollbackBtn.dataset.action = "popover-rollback";
        rollbackBtn.dataset.revision = String(revNum);
        rollbackBtn.disabled = writeBusy;
        rollbackBtn.textContent = "回到此版本";
        rollbackBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.closePopover();
          if (!this.deps.isWriteRunning() && !this.deps.isProjectSwitching()) {
            this.deps.onRollbackToRevision(revNum);
          }
        });
        actions.appendChild(rollbackBtn);
      }
    }

    if (actions.childElementCount > 0) {
      bodyNodes.push(actions);
    }

    popover.replaceChildren(...bodyNodes);
    popover.classList.remove("hidden");
  }

  dispose(): void {
    this.closePopover();
    this.requestedRevisions.clear();
    this.deps.container.replaceChildren();
    this.popoverEl = null;
  }
}
