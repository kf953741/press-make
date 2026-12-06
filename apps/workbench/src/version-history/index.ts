import type { I18nKey, I18nParams, WorkbenchLocale } from "../i18n.js";
import type { StudioProjectSnapshot } from "../types.js";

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
  const effectiveWidth = Math.min(popoverWidth, Math.max(180, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(anchorRect.left, margin), maxLeft));
  const rawTop = Math.round(anchorRect.bottom + gap);
  const top = Math.max(margin, Math.min(rawTop, Math.max(margin, viewportHeight - 160)));
  const maxHeight = Math.max(180, Math.min(maxPanelHeight, viewportHeight - top - margin));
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

function isMacPlatform(): boolean {
  if (typeof document !== "undefined") {
    const attr = document.getElementById("appWindow")?.getAttribute("data-platform");
    if (attr) return attr === "darwin";
  }
  if (typeof navigator !== "undefined") {
    return /mac/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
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
  hasUnsavedDraft(): boolean;
  isBlankPreV1(): boolean;
  isSyncPending(): boolean;
  isWriteRunning(): boolean;
  isInAbCompare(): boolean;
  canSaveTemplateV1(): boolean;
  getLastRollbackBadge(): string;
  getLocale(): WorkbenchLocale;
  t(key: I18nKey, params?: I18nParams): string;
  onDiscardUnsavedDraft(): Promise<void>;
  onRollbackToRevision(targetRevision: number): Promise<void>;
  onMountRevision(targetRevision: number): Promise<void>;
  onStartAbCompare(revA: number, revB: number): Promise<void>;
  onSaveTemplateAsV1(): Promise<void>;
  onCloseSiblingPopovers?(): void;
}

export interface VersionHistoryController {
  syncPill(): void;
  positionPopover(): void;
  renderPopover(): void;
  openPopover(): void;
  closePopover(opts?: { restoreFocus?: boolean }): void;
  togglePopover(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function createVersionHistoryController(
  deps: VersionHistoryControllerDeps,
): VersionHistoryController {
  let actionInFlight = false;

  const getHeaderTitleEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-title");
  const getHeaderSubEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-status-sub");
  const getQuickActionsEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-quick-actions");
  const getDividerEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-divider");
  const getListLabelEl = () => deps.verPopover.querySelector<HTMLElement>("#ver-pop-list-label");

  function getUndoShortcutLabel(): string {
    return isMacPlatform() ? "⌘Z" : "Ctrl+Z";
  }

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

    deps.verBtn.disabled = display.disabled;
    deps.verBtnLabel.textContent = display.label;
    deps.verBtnDot.className = display.dotClass;
    deps.verBtn.title = display.title;
    deps.verBtn.classList.toggle("is-unsaved", display.tone === "unsaved");
    deps.verBtn.classList.toggle("is-repair", display.tone === "repair");
    deps.verBtn.setAttribute("aria-haspopup", "dialog");
    deps.verBtn.setAttribute("aria-expanded", String(isOpen()));

    if (display.disabled && isOpen()) {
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
    deps.verPopover.style.left = `${pos.left}px`;
    deps.verPopover.style.top = `${pos.top}px`;
    deps.verPopover.style.right = "auto";
    deps.verPopover.style.maxHeight = `${pos.maxHeight}px`;
  }

  function runGuardedAction(fn: () => Promise<void>): void {
    if (actionInFlight || deps.isWriteRunning()) return;
    actionInFlight = true;
    closePopover();
    void Promise.resolve()
      .then(() => fn())
      .finally(() => {
        actionInFlight = false;
        syncPill();
      });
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
    const { t } = deps;
    const snap = deps.getSnapshot();
    const mountedRev = deps.getMountedRevision();
    const hasDirty = deps.hasUnsavedDraft();
    const isBlankPreV1 = deps.isBlankPreV1();
    const syncPending = deps.isSyncPending();
    const writeBusy = actionInFlight || deps.isWriteRunning();
    const inAb = deps.isInAbCompare();
    const mutationsBlocked = writeBusy || syncPending || inAb || Boolean(snap?.needsRepair);
    const shortcutLabel = getUndoShortcutLabel();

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

    // 2. Quick action bar
    if (quickEl) {
      quickEl.replaceChildren();
      const btnRow = document.createElement("div");
      btnRow.className = "pm-ver-quick-btn-row";

      if (hasDirty && activeRev !== null) {
        const discardBtn = document.createElement("button");
        discardBtn.type = "button";
        discardBtn.className = "pm-ver-quick-primary";
        discardBtn.dataset.verAction = "discard-unsaved";
        discardBtn.disabled = mutationsBlocked;
        const left = document.createElement("span");
        left.className = "pm-ver-quick-primary-left";
        left.append(createUndoIconSvg());
        const txt = document.createElement("span");
        txt.textContent = t("ver.pop.discardUnsaved");
        left.append(txt);
        const kbd = document.createElement("span");
        kbd.className = "pm-ver-kbd";
        kbd.textContent = shortcutLabel;
        discardBtn.append(left, kbd);
        discardBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          runGuardedAction(() => deps.onDiscardUnsavedDraft());
        });
        btnRow.appendChild(discardBtn);

        if (prevRollbackRev !== null) {
          const prevBtn = document.createElement("button");
          prevBtn.type = "button";
          prevBtn.className = "pm-ver-quick-secondary";
          prevBtn.dataset.verAction = "quick-rollback";
          prevBtn.dataset.targetRev = String(prevRollbackRev);
          prevBtn.disabled = mutationsBlocked;
          prevBtn.textContent = t("ver.pop.rollbackShort", { version: prevRollbackRev });
          prevBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            runGuardedAction(() => deps.onRollbackToRevision(prevRollbackRev));
          });
          btnRow.appendChild(prevBtn);
        }
        quickEl.appendChild(btnRow);
        quickEl.classList.remove("hidden");
      } else if (prevRollbackRev !== null) {
        const rbBtn = document.createElement("button");
        rbBtn.type = "button";
        rbBtn.className = "pm-ver-quick-primary";
        rbBtn.dataset.verAction = "quick-rollback";
        rbBtn.dataset.targetRev = String(prevRollbackRev);
        rbBtn.disabled = mutationsBlocked;
        const left = document.createElement("span");
        left.className = "pm-ver-quick-primary-left";
        left.append(createUndoIconSvg());
        const txt = document.createElement("span");
        txt.textContent = t("ver.pop.quickRollbackTo", { version: prevRollbackRev });
        left.append(txt);
        const kbd = document.createElement("span");
        kbd.className = "pm-ver-kbd";
        kbd.textContent = shortcutLabel;
        rbBtn.append(left, kbd);
        rbBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          runGuardedAction(() => deps.onRollbackToRevision(prevRollbackRev));
        });
        btnRow.appendChild(rbBtn);
        quickEl.appendChild(btnRow);
        quickEl.classList.remove("hidden");
      } else if (snap.revisions.length === 0 && !isBlankPreV1 && deps.canSaveTemplateV1()) {
        const saveV1Btn = document.createElement("button");
        saveV1Btn.type = "button";
        saveV1Btn.className = "pm-ver-quick-primary";
        saveV1Btn.dataset.verAction = "save-template-v1";
        saveV1Btn.disabled = writeBusy || syncPending || Boolean(snap.busyByOtherProcess) || Boolean(snap.needsRepair);
        const left = document.createElement("span");
        left.className = "pm-ver-quick-primary-left";
        left.append(createSaveIconSvg());
        const txt = document.createElement("span");
        txt.textContent = t("ver.pop.saveTemplateV1");
        left.append(txt);
        saveV1Btn.append(left);
        saveV1Btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          runGuardedAction(() => deps.onSaveTemplateAsV1());
        });
        btnRow.appendChild(saveV1Btn);
        quickEl.appendChild(btnRow);
        quickEl.classList.remove("hidden");
      } else {
        quickEl.classList.add("hidden");
      }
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
        abBtn.disabled = writeBusy || syncPending;
        abBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const currentPtr = snap.pointers.previewRev;
          if (currentPtr === null) return;
          runGuardedAction(() => deps.onStartAbCompare(rev.revision, currentPtr));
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
          mountBtn.disabled = writeBusy;
          mountBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            runGuardedAction(() => deps.onMountRevision(rev.revision));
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
        rbBtn.disabled = writeBusy || syncPending;
        rbBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          runGuardedAction(() => deps.onRollbackToRevision(rev.revision));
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
    if (deps.verBtn.disabled) return;
    deps.onCloseSiblingPopovers?.();
    renderPopover();
    deps.verPopover.classList.add("open");
    deps.verBtn.classList.add("open");
    deps.verBtn.setAttribute("aria-expanded", "true");
    positionPopover();
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
    }
  }

  function closePopover(opts?: { restoreFocus?: boolean }): void {
    if (!isOpen()) {
      deps.verBtn.classList.remove("open");
      deps.verBtn.setAttribute("aria-expanded", "false");
      return;
    }
    deps.verPopover.classList.remove("open");
    deps.verBtn.classList.remove("open");
    deps.verBtn.setAttribute("aria-expanded", "false");
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
    if (opts?.restoreFocus) {
      deps.verBtn.focus();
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
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
  }

  return {
    syncPill,
    positionPopover,
    renderPopover,
    openPopover,
    closePopover,
    togglePopover,
    isOpen,
    dispose,
  };
}
