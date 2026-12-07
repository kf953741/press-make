import type { I18nKey, I18nParams, WorkbenchLocale } from "../i18n.js";
import type { StudioProjectSnapshot } from "../types.js";
import { isSafeImageDataUrl } from "../live-growth/types.js";

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface AnchoredPopoverPosition {
  left: number;
  top: number;
  maxHeight: number;
}

export function computeVersionPopoverPosition(
  anchorRect: RectLike,
  popoverWidth: number,
  viewportWidth: number,
  viewportHeight: number,
  opts?: { margin?: number; gap?: number; maxPanelHeight?: number },
): AnchoredPopoverPosition {
  const margin = opts?.margin ?? 8;
  const gap = opts?.gap ?? 6;
  const maxPanelHeight = opts?.maxPanelHeight ?? 460;
  const effectiveWidth = Math.min(popoverWidth, Math.max(0, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(anchorRect.left, margin), maxLeft));
  const bottomLimit = Math.max(margin, viewportHeight - margin);
  const belowTop = Math.round(Math.max(margin, Math.min(anchorRect.bottom + gap, bottomLimit)));
  const aboveBottom = Math.round(Math.max(margin, Math.min(anchorRect.top - gap, bottomLimit)));
  const belowSpace = Math.max(0, bottomLimit - belowTop);
  const aboveSpace = aboveBottom - margin;
  const placeAbove = belowSpace < maxPanelHeight && belowSpace < aboveSpace;
  const maxHeight = Math.min(maxPanelHeight, placeAbove ? aboveSpace : belowSpace);
  const top = placeAbove ? aboveBottom - maxHeight : belowTop;
  return { left, top, maxHeight };
}

export interface VersionPillStateInput {
  hasProject: boolean;
  mountedRev: number | null;
  hasDirty: boolean;
  isBlankPreV1: boolean;
  revisionCount: number;
  syncPending: boolean;
  needsRepair: boolean;
  locale: WorkbenchLocale;
  t: (key: I18nKey, params?: I18nParams) => string;
}

export interface VersionPillDisplay {
  label: string;
  disabled: boolean;
  tone: "empty" | "clean" | "unsaved" | "repair";
  showDot: boolean;
  dotClass: string;
  title: string;
}

export function deriveVersionPillState(input: VersionPillStateInput): VersionPillDisplay {
  const {
    hasProject,
    mountedRev,
    hasDirty,
    isBlankPreV1,
    syncPending,
    needsRepair,
    t,
  } = input;

  if (!hasProject) {
    return {
      label: t("ver.pill.history"),
      disabled: true,
      tone: "empty",
      showDot: false,
      dotClass: "status-dot is-clean hidden",
      title: t("titlebar.versionHistoryTitle"),
    };
  }

  let label: string;
  let isUnsavedSurface = false;
  if (mountedRev !== null) {
    if (hasDirty) {
      label = t("ver.pill.revUnsaved", { version: mountedRev });
      isUnsavedSurface = true;
    } else {
      label = `v${mountedRev}`;
    }
  } else if (isBlankPreV1) {
    label = t("ver.pill.blank");
  } else {
    label = t("ver.pill.draftUnsaved");
    isUnsavedSurface = true;
  }

  if (syncPending || needsRepair) {
    return {
      label,
      disabled: false,
      tone: "repair",
      showDot: true,
      dotClass: "status-dot rose",
      title: t("titlebar.versionHistoryTitle"),
    };
  }

  if (isUnsavedSurface) {
    return {
      label,
      disabled: false,
      tone: "unsaved",
      showDot: true,
      dotClass: "status-dot amber",
      title: t("ver.pill.unsavedTitle"),
    };
  }

  return {
    label,
    disabled: false,
    tone: "clean",
    showDot: false,
    dotClass: "status-dot is-clean hidden",
    title: t("titlebar.versionHistoryTitle"),
  };
}

export function resolveQuickRollbackTarget(
  snap: StudioProjectSnapshot | null,
  mountedRev: number | null,
): number | null {
  if (!snap || snap.revisions.length < 2) return null;
  const activeRev = snap.pointers.previewRev ?? mountedRev;
  if (activeRev === null) return null;
  const validRevs = new Set(snap.revisions.map((r) => r.revision));
  const activeRecord = snap.revisions.find((r) => r.revision === activeRev);
  if (
    activeRecord?.parentRevision &&
    activeRecord.parentRevision !== activeRev &&
    validRevs.has(activeRecord.parentRevision)
  ) {
    return activeRecord.parentRevision;
  }
  const older = snap.revisions
    .map((r) => r.revision)
    .filter((rev) => rev < activeRev)
    .sort((a, b) => b - a);
  return older[0] ?? null;
}

export interface VersionHistoryControllerDeps {
  verBtn: HTMLButtonElement;
  verBtnDot: HTMLElement;
  verBtnLabel: HTMLElement;
  verPopover: HTMLElement;
  verList: HTMLElement;
  rollbackLatencyBadge: HTMLElement;
  getSnapshot(): StudioProjectSnapshot | null;
  getMountedRevision(): number | null;
  getRevisionThumbnail?(revision: number, artifactDigestHex: string | undefined): string | undefined;
  hasUnsavedDraft(): boolean;
  isBlankPreV1(): boolean;
  isSyncPending(): boolean;
  isWriteRunning(): boolean;
  isProjectSwitching(): boolean;
  isInAbCompare(): boolean;
  canSaveTemplateV1(): boolean;
  getLastRollbackBadge(): string;
  getLocale(): WorkbenchLocale;
  t(key: I18nKey, params?: I18nParams): string;
  onDiscardUnsavedDraft(snapshot: StudioProjectSnapshot): Promise<void>;
  onRollbackToRevision(targetRevision: number, snapshot: StudioProjectSnapshot): Promise<void>;
  onMountRevision(targetRevision: number, snapshot: StudioProjectSnapshot): Promise<void>;
  onStartAbCompare(revA: number, revB: number): Promise<void>;
  onSaveTemplateAsV1(snapshot: StudioProjectSnapshot): Promise<void>;
  onCloseSiblingPopovers?(): void;
  showToast(message: string): void;
}

export interface VersionHistoryController {
  syncPill(): void;
  positionPopover(): void;
  renderPopover(): void;
  openPopover(): void;
  closePopover(opts?: { restoreFocus?: boolean }): void;
  togglePopover(): void;
  isOpen(): boolean;
  hasActionInFlight(): boolean;
  dispose(): void;
}

export function createVersionHistoryController(
  deps: VersionHistoryControllerDeps,
): VersionHistoryController {
  let actionInFlight = false;
  let openedSessionId: string | null = null;

  const getHeaderTitleEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-title");
  const getHeaderSubEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-sub");
  const getQuickActionsEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-quick-actions");
  const getDividerEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-divider");
  const getListLabelEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-list-label");

  function syncPill(): void {
    const snap = deps.getSnapshot();
    const hasProject = Boolean(snap);
    const display = deriveVersionPillState({
      hasProject,
      mountedRev: deps.getMountedRevision(),
      hasDirty: deps.hasUnsavedDraft(),
      isBlankPreV1: deps.isBlankPreV1(),
      revisionCount: snap?.revisions.length ?? 0,
      syncPending: deps.isSyncPending(),
      needsRepair: Boolean(snap?.needsRepair),
      locale: deps.getLocale(),
      t: deps.t,
    });

    const switching = deps.isProjectSwitching();
    deps.verBtn.disabled = display.disabled || switching;
    deps.verBtnLabel.textContent = display.label;
    deps.verBtnDot.className = display.dotClass;
    deps.verBtn.title = display.title;
    deps.verBtn.classList.toggle("is-unsaved", display.tone === "unsaved");
    deps.verBtn.classList.toggle("is-repair", display.tone === "repair");
    deps.verBtn.setAttribute("aria-haspopup", "dialog");
    deps.verBtn.setAttribute("aria-expanded", String(isOpen()));

    if (isOpen() && (deps.verBtn.disabled || openedSessionId !== snap?.projectSessionId)) {
      closePopover();
    } else if (isOpen()) {
      renderPopover();
      positionPopover();
    }
  }

  function positionPopover(): void {
    if (typeof window === "undefined") return;
    const anchorRect = deps.verBtn.getBoundingClientRect();
    const measuredWidth = deps.verPopover.offsetWidth || 352;
    const pos = computeVersionPopoverPosition(
      anchorRect,
      measuredWidth,
      window.innerWidth,
      window.innerHeight,
    );
    // Keep the panel inside the new viewport even before the browser delivers resize.
    const top = `clamp(8px, ${pos.top}px, calc(100vh - 8px))`;
    deps.verPopover.style.left = `clamp(8px, ${pos.left}px, calc(100vw - var(--pm-version-popover-width) - 8px))`;
    deps.verPopover.style.top = top;
    deps.verPopover.style.right = "auto";
    deps.verPopover.style.maxHeight = `min(${pos.maxHeight}px, max(0px, calc(100vh - ${top} - 8px)))`;
  }

  function mutationsBlocked(snap: StudioProjectSnapshot): boolean {
    return actionInFlight || deps.isWriteRunning() || deps.isProjectSwitching() || deps.isSyncPending() ||
      deps.isInAbCompare() || Boolean(snap.needsRepair || snap.busyByOtherProcess || snap.activeTurn);
  }

  async function runGuardedAction(
    button: HTMLButtonElement,
    expected: StudioProjectSnapshot,
    fn: () => Promise<void>,
  ): Promise<void> {
    const current = deps.getSnapshot();
    if (!isOpen() || openedSessionId !== expected.projectSessionId || !deps.verPopover.contains(button) ||
        !current || mutationsBlocked(current) ||
        current.projectSessionId !== expected.projectSessionId ||
        current.pointers.casVersion !== expected.pointers.casVersion ||
        current.pointers.previewRev !== expected.pointers.previewRev) return;
    actionInFlight = true;
    closePopover({ restoreFocus: true });
    try {
      await fn();
    } catch (error) {
      if (!deps.isProjectSwitching() && deps.getSnapshot()?.projectSessionId === expected.projectSessionId) {
        deps.showToast(deps.t("ver.pop.actionFailed", { error: error instanceof Error ? error.message : String(error) }));
      }
    } finally {
      actionInFlight = false;
      syncPill();
    }
  }

  function createUndoIconSvg(): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.65");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M3.2 6.2H9.6a3.4 3.4 0 1 1 0 6.8H6.4");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M5.6 3.8L3 6.2l2.6 2.4");
    svg.append(p1, p2);
    return svg;
  }

  function createSaveIconSvg(): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.65");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M3 13h10M8 2.8v7.2M5.2 7.4L8 10.2l2.8-2.8");
    svg.append(p1);
    return svg;
  }

  function renderPopover(): void {
    const focused = document.activeElement as HTMLElement | null;
    const action = focused?.dataset.verAction;
    const targetRev = focused?.dataset.targetRev;
    const restoreFocus = Boolean(action && deps.verPopover.contains(focused));
    renderPopoverContent();
    if (isOpen() && restoreFocus) {
      const buttons = actionButtons();
      const replacement = buttons.find((button) => button.dataset.verAction === action && button.dataset.targetRev === targetRev);
      (replacement ?? buttons[0] ?? deps.verPopover).focus({ preventScroll: true });
    }
  }

  function renderPopoverContent(): void {
    const { t } = deps;
    const snap = deps.getSnapshot();
    const mountedRev = deps.getMountedRevision();
    const hasDirty = deps.hasUnsavedDraft();
    const isBlankPreV1 = deps.isBlankPreV1();
    const blocked = snap ? mutationsBlocked(snap) : true;

    deps.rollbackLatencyBadge.textContent = deps.getLastRollbackBadge();
    deps.verList.replaceChildren();

    const titleEl = getHeaderTitleEl();
    const subEl = getHeaderSubEl();
    const quickEl = getQuickActionsEl();
    const dividerEl = getDividerEl();
    const listLabelEl = getListLabelEl();

    if (listLabelEl) {
      listLabelEl.textContent = t("ver.pop.historyListTitle");
    }

    if (!snap) {
      if (titleEl) titleEl.textContent = t("ver.pop.title");
      if (subEl) subEl.textContent = t("ver.pop.noProject");
      if (quickEl) {
        quickEl.replaceChildren();
        quickEl.classList.add("hidden");
      }
      if (dividerEl) dividerEl.classList.add("hidden");
      if (listLabelEl) listLabelEl.classList.add("hidden");
      return;
    }

    const activeRev = snap.pointers.previewRev ?? mountedRev;
    const prevRollbackRev = resolveQuickRollbackTarget(snap, mountedRev);

    // 1. Status header
    if (titleEl && subEl) {
      if (snap.revisions.length === 0) {
        if (isBlankPreV1) {
          titleEl.textContent = t("ver.pop.statusBlankTitle");
          subEl.textContent = t("ver.pop.statusBlankSub");
        } else {
          titleEl.textContent = t("ver.pop.statusTemplateDraftTitle");
          subEl.textContent = t("ver.pop.statusTemplateDraftSub");
        }
      } else if (hasDirty && activeRev !== null) {
        titleEl.textContent = t("ver.pop.statusUnsavedTitle", { version: activeRev });
        subEl.textContent = t("ver.pop.statusUnsavedSub", { version: activeRev });
      } else if (mountedRev === null && snap.pointers.previewRev !== null) {
        titleEl.textContent = t("ver.pop.statusDraftOverRevTitle", { version: snap.pointers.previewRev });
        subEl.textContent = t("ver.pop.statusDraftOverRevSub", { version: snap.pointers.previewRev });
      } else if (activeRev !== null) {
        titleEl.textContent = t("ver.pop.statusCleanTitle", { version: activeRev });
        subEl.textContent =
          prevRollbackRev !== null
            ? t("ver.pop.statusCleanSubWithPrev", { prev: prevRollbackRev })
            : t("ver.pop.statusFirstRevSub", { version: activeRev });
      } else {
        titleEl.textContent = t("ver.pop.title");
        subEl.textContent = "";
      }
    }

    if (quickEl) {
      const btnRow = document.createElement("div");
      btnRow.className = "pm-ver-quick-btn-row";

      const addQuickAction = (
        action: string,
        label: string,
        fn: () => Promise<void>,
        opt?: { icon?: "undo" | "save"; targetRev?: number },
      ) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = opt?.icon ? "pm-ver-quick-primary" : "pm-ver-quick-secondary";
        button.dataset.verAction = action;
        if (opt?.targetRev !== undefined) button.dataset.targetRev = String(opt.targetRev);
        button.disabled = blocked;
        if (opt?.icon) {
          const content = document.createElement("span");
          content.className = "pm-ver-quick-primary-left";
          const text = document.createElement("span");
          text.textContent = label;
          content.append(opt.icon === "save" ? createSaveIconSvg() : createUndoIconSvg(), text);
          button.appendChild(content);
        } else {
          button.textContent = label;
        }
        button.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void runGuardedAction(button, snap, fn);
        });
        btnRow.appendChild(button);
      };

      const canSaveV1 = snap.revisions.length === 0 && !isBlankPreV1 && deps.canSaveTemplateV1();
      if (canSaveV1) {
        addQuickAction("save-template-v1", t("ver.pop.saveTemplateV1"), async () => {
          if (deps.canSaveTemplateV1()) await deps.onSaveTemplateAsV1(snap);
        }, { icon: "save" });
      }
      if (hasDirty && !isBlankPreV1) {
        addQuickAction("discard-unsaved", t("ver.pop.discardUnsaved"), async () => {
          if (deps.hasUnsavedDraft()) await deps.onDiscardUnsavedDraft(snap);
        }, canSaveV1 ? undefined : { icon: "undo" });
      }
      if (prevRollbackRev !== null) {
        addQuickAction(
          "quick-rollback",
          t(hasDirty ? "ver.pop.rollbackShort" : "ver.pop.quickRollbackTo", { version: prevRollbackRev }),
          () => deps.onRollbackToRevision(prevRollbackRev, snap),
          { targetRev: prevRollbackRev, ...(!hasDirty ? { icon: "undo" } : {}) },
        );
      }
      const hasActions = btnRow.childElementCount > 0;
      quickEl.replaceChildren(...(hasActions ? [btnRow] : []));
      quickEl.classList.toggle("hidden", !hasActions);
    }

    // 3. Revision list
    if (snap.revisions.length === 0) {
      if (dividerEl) dividerEl.classList.add("hidden");
      if (listLabelEl) listLabelEl.classList.add("hidden");
      const empty = document.createElement("div");
      empty.className = "pm-ver-empty-note";
      empty.textContent = isBlankPreV1 ? t("ver.pop.emptyBlank") : t("ver.pop.emptyTemplate");
      deps.verList.appendChild(empty);
      return;
    }

    if (dividerEl) dividerEl.classList.remove("hidden");
    if (listLabelEl) listLabelEl.classList.remove("hidden");

    const sorted = [...snap.revisions].sort((a, b) => b.revision - a.revision);
    for (const rev of sorted) {
      const isCurrentPointer = rev.revision === snap.pointers.previewRev;
      const isMounted = rev.revision === mountedRev;
      const row = document.createElement("div");
      row.className = "pop-row";
      row.dataset.revision = String(rev.revision);
      if (isMounted) row.classList.add("current");

      const main = document.createElement("div");
      main.className = "pop-main";
      const thumbnailUrl = deps.getRevisionThumbnail?.(rev.revision, rev.artifactDigestHex);
      if (isSafeImageDataUrl(thumbnailUrl)) {
        const thumbnail = document.createElement("img");
        thumbnail.className = "pm-lg-revision-thumb";
        thumbnail.src = thumbnailUrl;
        thumbnail.alt = "";
        row.appendChild(thumbnail);
      }

      const titleLine = document.createElement("div");
      titleLine.className = "pm-ver-row-title-line";
      const strong = document.createElement("strong");
      strong.textContent = `v${rev.revision} · ${rev.summary}`;
      titleLine.appendChild(strong);

      if (isMounted) {
        const badge = document.createElement("span");
        badge.className = "pm-ver-current-badge";
        badge.textContent = t("ver.pop.currentBadge");
        titleLine.appendChild(badge);
      }

      const sub = document.createElement("span");
      sub.className = "pm-ver-row-sub";
      const digest = rev.artifactDigestLabel ? ` · ${rev.artifactDigestLabel}` : "";
      sub.textContent = isCurrentPointer
        ? mountedRev === null
          ? `${t("ver.pop.readyWhileDraft")}${digest}`
          : `${t("ver.pop.liveRevision")}${digest}`
        : `${t("ver.pop.verifiedRevision")}${digest}`;
      main.append(titleLine, sub);

      const actions = document.createElement("div");
      actions.className = "pop-actions";

      if (snap.revisions.length >= 2 && !isCurrentPointer && snap.pointers.previewRev !== null) {
        const abBtn = document.createElement("button");
        abBtn.type = "button";
        abBtn.className = "pm-ver-row-btn is-ghost";
        abBtn.dataset.verAction = "ab-compare";
        abBtn.dataset.targetRev = String(rev.revision);
        abBtn.textContent = t("ver.pop.abCompare");
        abBtn.disabled = blocked;
        abBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const currentPtr = snap.pointers.previewRev;
          if (currentPtr === null) return;
          void runGuardedAction(abBtn, snap, () => deps.onStartAbCompare(rev.revision, currentPtr));
        });
        actions.appendChild(abBtn);
      }

      if (isCurrentPointer) {
        if (mountedRev === null) {
          const mountBtn = document.createElement("button");
          mountBtn.type = "button";
          mountBtn.className = "pm-ver-row-btn";
          mountBtn.dataset.verAction = "mount-rev";
          mountBtn.dataset.targetRev = String(rev.revision);
          mountBtn.textContent = t("ver.pop.switchToRev", { version: rev.revision });
          mountBtn.disabled = blocked;
          mountBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void runGuardedAction(mountBtn, snap, () => deps.onMountRevision(rev.revision, snap));
          });
          actions.appendChild(mountBtn);
        }
      } else {
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "pm-ver-row-btn";
        rbBtn.dataset.verAction = "rollback-row";
        rbBtn.dataset.targetRev = String(rev.revision);
        rbBtn.textContent = t("ver.pop.rollbackHere");
        rbBtn.disabled = blocked;
        rbBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void runGuardedAction(rbBtn, snap, () => deps.onRollbackToRevision(rev.revision, snap));
        });
        actions.appendChild(rbBtn);
      }

      row.append(main, actions);
      deps.verList.appendChild(row);
    }
  }

  function isOpen(): boolean {
    return deps.verPopover.classList.contains("open");
  }

  function handleWindowResize(): void {
    if (isOpen()) {
      positionPopover();
    }
  }

  function openPopover(): void {
    const snap = deps.getSnapshot();
    if (deps.verBtn.disabled || deps.isProjectSwitching() || !snap) return;
    openedSessionId = snap.projectSessionId;
    deps.onCloseSiblingPopovers?.();
    renderPopover();
    deps.verPopover.classList.add("open");
    deps.verBtn.classList.add("open");
    deps.verBtn.setAttribute("aria-expanded", "true");
    positionPopover();
    if (document.activeElement === deps.verBtn) {
      (actionButtons()[0] ?? deps.verPopover).focus({ preventScroll: true });
    }
    document.addEventListener("click", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
    }
  }

  function closePopover(opts?: { restoreFocus?: boolean }): void {
    const wasOpen = isOpen();
    const focusedInside = wasOpen && deps.verPopover.contains(document.activeElement);
    openedSessionId = null;
    deps.verPopover.classList.remove("open");
    deps.verBtn.classList.remove("open");
    deps.verBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", dismissOutside, true);
    document.removeEventListener("focusin", dismissOutside);
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
    if (opts?.restoreFocus && focusedInside && !deps.verBtn.disabled) {
      deps.verBtn.focus({ preventScroll: true });
    }
  }

  function togglePopover(): void {
    if (isOpen()) {
      closePopover();
    } else {
      openPopover();
    }
  }

  function dispose(): void {
    closePopover();
    deps.verPopover.removeEventListener("keydown", navigateActions);
    deps.verBtn.removeEventListener("keydown", navigateActions);
  }

  function dismissOutside(event: Event): void {
    const target = event.target as Node | null;
    if (target && !deps.verPopover.contains(target) && !deps.verBtn.contains(target)) closePopover();
  }

  function actionButtons(): HTMLButtonElement[] {
    return [...deps.verPopover.querySelectorAll<HTMLButtonElement>("button[data-ver-action]:not(:disabled)")];
  }

  function navigateActions(event: KeyboardEvent): void {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
        (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    if (!isOpen()) {
      openPopover();
      return;
    }
    const choices = actionButtons();
    if (!choices.length) return;
    const activeIndex = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown"
      ? (activeIndex + 1) % choices.length
      : (activeIndex <= 0 ? choices.length - 1 : activeIndex - 1);
    choices[next]?.focus();
  }

  deps.verPopover.addEventListener("keydown", navigateActions);
  deps.verBtn.addEventListener("keydown", navigateActions);

  return {
    syncPill,
    positionPopover,
    renderPopover,
    openPopover,
    closePopover,
    togglePopover,
    isOpen,
    hasActionInFlight: () => actionInFlight,
    dispose,
  };
}
