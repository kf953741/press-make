import {
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AiEngineMode,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ByokThinkingLevel,
  type ClaudeCodeEffort,
  type CustomProviderConfig,
} from "@pressmake/protocol";
import {
  isAiReadyForSettings,
  resolveByokProfileForPreset,
  resolveByokProfileStorageKey,
} from "../ai-config.js";
import { I18N_DICTIONARIES, type I18nKey, type I18nParams, type WorkbenchLocale } from "../i18n.js";
import {
  getAntigravitySettingsFrom,
  getConnectedCustomLlmProvidersFrom,
} from "../settings/agent-persistence.js";
import { AI_SETTINGS_UPDATED_EVENT, enqueueAiSettingsWrite } from "../settings/ai-settings-sync.js";
import type { ModelSwitcherCallbacks } from "../settings/model-switcher.js";
import {
  FALLBACK_ANTIGRAVITY_MODELS,
  FALLBACK_CLAUDE_CODE_MODELS,
  type SettingsLocalState,
  type SettingsModalContext,
} from "../settings/types.js";
import type {
  ByokModelCatalogItem,
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
} from "../types.js";
import {
  formatCompactEffortLabel,
  resolveActiveModelEffortSpec,
  resolveAntigravityModelEfforts,
  resolveByokEffortsForSettings,
  resolveClaudeCodeModelEfforts,
  resolveCodexModelEfforts,
  resolveSupportedEffortsForTarget,
  sanitizeEffortForModel,
} from "./effort-catalog.js";
import {
  findRecentModelEntry,
  loadRecentModels,
  makeRecentModelKey,
  saveRecentModels,
  upsertRecentModel,
  type RecentModelEntry,
  type StorageLike,
} from "./recent-models.js";
import {
  createUiIconSvg,
  createVendorIconSvg,
  resolveVendorIconKey,
  type VendorIconKey,
} from "./vendor-icons.js";

export {
  formatCompactEffortLabel,
  resolveActiveModelEffortSpec,
  resolveAntigravityModelEfforts,
  resolveByokModelEfforts,
  resolveClaudeCodeModelEfforts,
  resolveCodexModelEfforts,
  resolveSupportedEffortsForTarget,
  sanitizeEffortForModel,
} from "./effort-catalog.js";
export {
  MAX_RECENT_MODELS,
  RECENT_MODELS_STORAGE_KEY,
  findRecentModelEntry,
  loadRecentModels,
  makeRecentModelKey,
  saveRecentModels,
  upsertRecentModel,
  type RecentModelEntry,
} from "./recent-models.js";
export {
  createUiIconSvg,
  createVendorIconSvg,
  resolveVendorIconKey,
  type VendorIconKey,
} from "./vendor-icons.js";

export const MODEL_SWITCHER_DISMISS_EVENT = "pressmake:dismiss-model-switcher";

export interface PopoverRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface UpwardPopoverPosition {
  left: number;
  bottom: number;
  top?: number;
  placement?: "up" | "down";
  maxHeight: number;
}

export function computeModelSwitcherPosition(
  anchorRect: PopoverRectLike,
  popoverWidth: number,
  viewportWidth: number,
  viewportHeight: number,
  opts?: { margin?: number; gap?: number; maxPanelHeight?: number },
): UpwardPopoverPosition {
  const margin = opts?.margin ?? 8;
  const gap = opts?.gap ?? 8;
  const maxPanelHeight = opts?.maxPanelHeight ?? 440;
  const effectiveWidth = Math.min(popoverWidth, Math.max(0, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(anchorRect.left, margin), maxLeft));
  const anchorTop = Math.max(margin, Math.min(anchorRect.top - gap, viewportHeight - margin));
  const availableAbove = Math.max(0, anchorTop - margin);
  const anchorBottom = Math.max(margin, Math.min(anchorRect.bottom + gap, viewportHeight - margin));
  const availableBelow = Math.max(0, viewportHeight - anchorBottom - margin);
  const preferDown = availableAbove < 240 && availableBelow > availableAbove;
  if (preferDown) {
    return {
      left,
      top: Math.round(anchorBottom),
      bottom: Math.round(viewportHeight - anchorTop),
      placement: "down",
      maxHeight: Math.min(maxPanelHeight, availableBelow),
    };
  }
  const bottom = Math.round(viewportHeight - anchorTop);
  const maxHeight = Math.min(maxPanelHeight, availableAbove);
  return { left, bottom, placement: "up", maxHeight };
}

function readDocumentLocale(): WorkbenchLocale {
  if (typeof document !== "undefined" && document.documentElement?.lang === "en-US") {
    return "en-US";
  }
  return "zh-CN";
}

function translateKey(locale: WorkbenchLocale, key: I18nKey, params?: I18nParams): string {
  const dict = I18N_DICTIONARIES[locale] ?? I18N_DICTIONARIES["zh-CN"];
  const template = dict[key] ?? I18N_DICTIONARIES["zh-CN"][key];
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

function modelIsAvailable(models: readonly { id: string }[] | undefined, modelId: string): boolean {
  return !models?.length || models.some((model) => model.id === modelId);
}

interface CatalogCandidate {
  engine: AiEngineMode;
  providerId: string;
  presetId?: ByokPresetId;
  providerLabel: string;
  providerBadge?: string;
  modelId: string;
  displayName: string;
  vendor: VendorIconKey;
  active: boolean;
  available?: boolean;
  apiProtocol?: ByokApiProtocol;
  onSelect: (overrideEffort?: string) => Promise<void>;
}

interface ProviderGroup {
  title: string;
  meta?: string;
  items: CatalogCandidate[];
}

export interface CompactModelSwitcherOptions {
  storage?: StorageLike | null;
}

export function createCompactModelSwitcherController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: ModelSwitcherCallbacks,
  options?: CompactModelSwitcherOptions,
) {
  const { dom, desktop, shell, state } = context;
  const { settings: settingsState } = state;

  let viewMode: "home" | "all" = "home";
  let recentEntries: RecentModelEntry[] = loadRecentModels(options?.storage);
  let navButtons: HTMLButtonElement[] = [];
  let highlightedIndex = -1;
  let lastSyncedSignature = "";
  let keyListenerBound = false;
  const customModelRequests = new Map<string, object>();

  const t = (key: I18nKey, params?: I18nParams) => translateKey(readDocumentLocale(), key, params);

  function getActiveModelIdentity(): {
    ready: boolean;
    engine: AiEngineMode;
    providerId: string;
    presetId?: ByokPresetId;
    modelId: string;
    displayName: string;
    vendor: VendorIconKey;
    effort: string;
    effortSupported: boolean;
    speedTier: string;
  } {
    const ai = settingsState.aiSettings;
    const ready = isAiReadyForSettings(ai, localState.configuredProviders);
    const effortSpec = getActiveEffortSpec(ai);

    if (ai.activeEngine === "codex-cli") {
      const modelId = ai.codex?.modelId ?? "";
      const found = localState.codexStatus?.models.find((m) => m.id === modelId);
      return {
        ready,
        engine: "codex-cli",
        providerId: "codex-cli",
        modelId,
        displayName: found?.displayName ?? (modelId || t("ms.defaultModel")),
        vendor: "codex",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: ai.codex?.serviceTier ?? "",
      };
    }

    if (ai.activeEngine === "claude-code") {
      const cc = ai.claudeCode;
      const modelId = cc?.modelId ?? "";
      const found =
        localState.claudeStatus?.models.find((m) => m.id === modelId) ??
        FALLBACK_CLAUDE_CODE_MODELS.find((m) => m.id === modelId);
      return {
        ready,
        engine: "claude-code",
        providerId: "claude-code",
        modelId,
        displayName: found?.displayName ?? (modelId || t("ms.defaultModel")),
        vendor: "claude",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: "",
      };
    }

    if (ai.activeEngine === "acp-cli") {
      const agentId = ai.acp?.activeAgentId ?? "antigravity";
      const modelId = ai.acp?.agents[agentId]?.modelId ?? "";
      const found = agentId === "antigravity"
        ? localState.antigravityStatus?.models.find((m) => m.id === modelId) ??
          FALLBACK_ANTIGRAVITY_MODELS.find((m) => m.id === modelId)
        : undefined;
      return {
        ready,
        engine: "acp-cli",
        providerId: agentId === "antigravity" ? "antigravity-cli" : agentId,
        modelId,
        displayName: found?.displayName ?? (modelId || t("ms.defaultModel")),
        vendor: agentId === "antigravity" ? "antigravity" : "custom",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: "",
      };
    }

    const byok = ai.byok;
    const providerId = byok?.providerId ?? "";
    const presetId = byok?.presetId;
    const custom = (ai.customProviders ?? []).find((c) => c.id === providerId);
    const modelId = byok?.modelId ?? "";
    const displayName = custom
      ? localState.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === modelId)?.name ?? modelId
      : (presetId ? localState.byokModelsByPreset.get(presetId)?.models.find((m) => m.id === modelId)?.name : undefined) ?? modelId;
    return {
      ready,
      engine: "pi-byok",
      providerId,
      ...(presetId ? { presetId } : {}),
      modelId,
      displayName,
      vendor: resolveVendorIconKey({
        engine: "pi-byok",
        providerId,
        ...(presetId ? { presetId } : {}),
        modelId,
      }),
      effort: effortSpec.current,
      effortSupported: effortSpec.supported,
      speedTier: "",
    };
  }

  function recordActiveToRecent(): void {
    const active = getActiveModelIdentity();
    if (!active.ready || !active.modelId) return;
    recentEntries = upsertRecentModel(recentEntries, {
      engine: active.engine,
      providerId: active.providerId,
      ...(active.presetId ? { presetId: active.presetId } : {}),
      modelId: active.modelId,
      displayName: active.displayName,
      ...(active.effortSupported && active.effort ? { effort: active.effort } : {}),
    });
    saveRecentModels(recentEntries, options?.storage);
  }

  function syncTriggerPill(): void {
    if (!dom.btnComposerAi) return;
    const locale = readDocumentLocale();
    const active = getActiveModelIdentity();
    const iconSlot = dom.btnComposerAi.querySelector?.<HTMLElement>("#composer-model-vendor-icon") ?? null;
    const nameSlot = dom.btnComposerAi.querySelector?.<HTMLElement>("#composer-model-name") ?? null;
    const effortSlot = dom.btnComposerAi.querySelector?.<HTMLElement>("#composer-model-effort") ?? null;
    const speedSlot = dom.btnComposerAi.querySelector?.<HTMLElement>("#composer-model-speed") ?? null;

    dom.btnComposerAi.setAttribute?.("aria-haspopup", "dialog");
    dom.btnComposerAi.setAttribute?.("aria-expanded", String(localState.modelSwitcherOpen));

    if (!active.ready) {
      dom.btnComposerAi.classList?.remove("has-vendor-icon");
      dom.btnComposerAi.classList?.add("is-disconnected");
      if (iconSlot) {
        iconSlot.replaceChildren();
        iconSlot.classList.add("hidden");
      }
      if (nameSlot) nameSlot.textContent = t("ms.disconnectedPill");
      if (effortSlot) {
        effortSlot.textContent = "";
        effortSlot.classList.add("hidden");
      }
      if (speedSlot) {
        speedSlot.textContent = "";
        speedSlot.classList.add("hidden");
      }
      dom.btnComposerAi.title = t("ms.triggerTitleDisconnected");
      dom.btnComposerAi.setAttribute?.("aria-label", t("ms.disconnectedPill"));
      return;
    }

    dom.btnComposerAi.classList?.add("has-vendor-icon");
    dom.btnComposerAi.classList?.remove("is-disconnected");

    if (iconSlot) {
      iconSlot.replaceChildren(createVendorIconSvg(active.vendor, 15));
      iconSlot.classList.remove("hidden");
    }
    if (nameSlot) {
      nameSlot.textContent = active.displayName;
    }
    if (effortSlot) {
      const compactEffort = active.effortSupported ? formatCompactEffortLabel(active.effort, locale) : "";
      effortSlot.textContent = compactEffort;
      effortSlot.classList.toggle("hidden", !compactEffort);
    }
    if (speedSlot) {
      const speedLabel =
        active.engine === "codex-cli" && active.speedTier === "ultrafast"
          ? "⚡ Ultra"
          : active.engine === "codex-cli" && active.speedTier === "priority"
            ? "⚡ Fast"
            : "";
      speedSlot.textContent = speedLabel;
      speedSlot.classList.toggle("hidden", !speedLabel);
    }

    const summary = dom.composerModeLabel?.textContent?.trim() || active.displayName;
    dom.btnComposerAi.title = t("ms.triggerTitleConnected", { summary });
    const visibleLabel = [active.displayName, formatCompactEffortLabel(active.effort, locale), speedSlot?.textContent]
      .filter(Boolean).join(" · ");
    dom.btnComposerAi.setAttribute?.("aria-label", visibleLabel);

    const sig = `${active.engine}:${active.providerId}:${active.modelId}:${active.effort}`;
    if (sig !== lastSyncedSignature) {
      lastSyncedSignature = sig;
      const existing = findRecentModelEntry(recentEntries, {
        engine: active.engine,
        providerId: active.providerId,
        modelId: active.modelId,
      });
      if (!existing || existing.effort !== (active.effortSupported ? active.effort || undefined : undefined) || existing.displayName !== active.displayName) {
        recordActiveToRecent();
      }
    }
  }

  function positionPopover(): void {
    if (typeof window === "undefined" || !dom.btnComposerAi || !dom.modelSwitcherPopover) return;
    if (typeof dom.btnComposerAi.getBoundingClientRect !== "function") return;
    const anchorRect = dom.btnComposerAi.getBoundingClientRect();
    const measuredWidth = dom.modelSwitcherPopover.offsetWidth || 352;
    const pos = computeModelSwitcherPosition(
      anchorRect,
      measuredWidth,
      window.innerWidth,
      window.innerHeight,
    );
    if (!dom.modelSwitcherPopover.style) return;
    dom.modelSwitcherPopover.style.left = `${pos.left}px`;
    dom.modelSwitcherPopover.style.right = "auto";
    if (pos.placement === "down" && pos.top !== undefined) {
      dom.modelSwitcherPopover.style.top = `${pos.top}px`;
      dom.modelSwitcherPopover.style.bottom = "auto";
    } else {
      dom.modelSwitcherPopover.style.bottom = `${pos.bottom}px`;
      dom.modelSwitcherPopover.style.top = "auto";
    }
    dom.modelSwitcherPopover.style.maxHeight = `${pos.maxHeight}px`;
  }

  function handleWindowResize(): void {
    if (!localState.modelSwitcherOpen) return;
    if (typeof window !== "undefined" && typeof dom.btnComposerAi?.getBoundingClientRect === "function") {
      const rect = dom.btnComposerAi.getBoundingClientRect();
      const hiddenOrOffscreen =
        (rect.width === 0 && rect.height === 0) ||
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth;
      if (hiddenOrOffscreen) {
        closeModelSwitcher({ restoreFocus: false });
        return;
      }
    }
    positionPopover();
  }

  function closeModelSwitcher(opts?: { restoreFocus?: boolean }): void {
    if (!localState.modelSwitcherOpen) return;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusedInside = Boolean(activeEl && dom.modelSwitcherPopover?.contains?.(activeEl));
    localState.modelSwitcherOpen = false;
    viewMode = "home";
    highlightedIndex = -1;
    navButtons = [];
    dom.modelSwitcherPopover?.classList?.add("hidden");
    dom.btnComposerAi?.classList?.remove("open");
    dom.btnComposerAi?.setAttribute?.("aria-expanded", "false");
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
      window.removeEventListener("scroll", handleWindowResize, true);
    }
    if (opts?.restoreFocus && focusedInside) {
      const isTriggerVisible =
        typeof dom.btnComposerAi?.closest !== "function" ||
        !dom.btnComposerAi.closest("[hidden], [inert]");
      if (isTriggerVisible) {
        dom.btnComposerAi?.focus?.({ preventScroll: true });
      }
    }
  }

  function syncStaticPopoverLabels(): void {
    if (dom.inpSwitcherSearch) {
      dom.inpSwitcherSearch.placeholder = t("ms.searchPlaceholder");
      dom.inpSwitcherSearch.setAttribute?.("aria-label", t("ms.searchPlaceholder"));
    }
    if (dom.modelSwitcherPopover) {
      dom.modelSwitcherPopover.setAttribute?.("aria-label", t("ms.popoverAria"));
    }
    if (dom.btnSwitcherOpenSettings) {
      dom.btnSwitcherOpenSettings.title = t("ms.settingsTitle");
      dom.btnSwitcherOpenSettings.setAttribute?.("aria-label", t("ms.settingsTitle"));
    }
    if (dom.btnSwitcherRefresh) {
      dom.btnSwitcherRefresh.title = t("ms.refreshTitle");
      dom.btnSwitcherRefresh.setAttribute?.("aria-label", t("ms.refreshTitle"));
    }
    const thinkingLabelEl = dom.modelSwitcherPopover?.querySelector?.<HTMLElement>("#model-switcher-thinking-label");
    if (thinkingLabelEl) thinkingLabelEl.textContent = t("ms.thinkingLabel");
    const speedLabelEl = dom.modelSwitcherPopover?.querySelector?.<HTMLElement>("#model-switcher-speed-label");
    if (speedLabelEl) speedLabelEl.textContent = t("ms.speedLabel");
    dom.modelSwitcherThinkingPills?.setAttribute?.("aria-label", t("ms.thinkingLabel"));
    dom.modelSwitcherSpeedPills?.setAttribute?.("aria-label", t("ms.speedLabel"));
  }

  async function loadCustomLlmModels(
    custom: CustomProviderConfig,
    opts?: { forceRefresh?: boolean },
  ): Promise<ByokModelDiscoveryResult | null> {
    if (typeof desktop.listByokModels !== "function") return null;
    const request = {};
    customModelRequests.set(custom.id, request);
    try {
      const res = await desktop.listByokModels({
        presetId: "custom-openai",
        providerId: custom.id,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
        ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
      });
      const latest = settingsState.aiSettings.customProviders?.find((provider) => provider.id === custom.id);
      if (customModelRequests.get(custom.id) !== request || latest?.baseUrl !== custom.baseUrl ||
          latest.llmProtocol !== custom.llmProtocol) return null;
      localState.customLlmModelsById.set(custom.id, res);
      if (localState.modelSwitcherOpen) renderModelSwitcherList();
      callbacks.updateAiFooterChrome();
      syncTriggerPill();
      return res;
    } catch {
      return null;
    } finally {
      if (customModelRequests.get(custom.id) === request) customModelRequests.delete(custom.id);
    }
  }

  function bindKeyboardNavigationOnce(): void {
    if (keyListenerBound || typeof document === "undefined") return;
    keyListenerBound = true;

    const dismissOutside = (ev: Event) => {
      const target = ev.target as Node | null;
      if (localState.modelSwitcherOpen && target && !dom.modelSwitcherPopover?.contains?.(target) &&
          !dom.btnComposerAi?.contains?.(target)) closeModelSwitcher();
    };
    document.addEventListener?.("pointerdown", dismissOutside, true);
    document.addEventListener?.("focusin", dismissOutside);
    document.addEventListener?.("keydown", (ev) => {
      if (!localState.modelSwitcherOpen || ev.isComposing) return;
      if (ev.key === "," && (ev.metaKey || ev.ctrlKey)) closeModelSwitcher();
      if (ev.key !== "Escape") return;
      const focusInside = Boolean(dom.modelSwitcherPopover?.contains?.(document.activeElement)) ||
        document.activeElement === dom.btnComposerAi;
      closeModelSwitcher({ restoreFocus: focusInside });
      if (focusInside) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      }
    }, true);

    dom.modelSwitcherPopover?.addEventListener?.("keydown", (ev) => {
      if (!localState.modelSwitcherOpen || ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
      const active = document.activeElement;
      const group = active?.parentElement;
      if (ev.key.startsWith("Arrow") && group &&
          (group === dom.modelSwitcherThinkingPills || group === dom.modelSwitcherSpeedPills)) {
        const choices = [...group.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const delta = ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 1;
        const next = choices[(choices.indexOf(active as HTMLButtonElement) + delta + choices.length) % choices.length];
        if (!next) return;
        ev.preventDefault();
        next.focus();
        next.click();
        return;
      }
      if ((ev.key === "ArrowDown" || ev.key === "ArrowUp") && navButtons.length > 0) {
        const index = navButtons.indexOf(active as HTMLButtonElement);
        const delta = ev.key === "ArrowDown" ? 1 : -1;
        const next = index < 0
          ? (delta === 1 ? 0 : navButtons.length - 1)
          : (index + delta + navButtons.length) % navButtons.length;
        ev.preventDefault();
        setHighlight(next);
        navButtons[next]?.focus({ preventScroll: true });
        return;
      }
      if (ev.key === "Enter" && active === dom.inpSwitcherSearch && localState.modelSwitcherSearch.trim()) {
        const target = navButtons[highlightedIndex] ?? navButtons[0];
        if (target) {
          ev.preventDefault();
          target.click();
        }
        return;
      }
      if (ev.key === "ArrowRight" && (active as HTMLElement | null)?.dataset.switcherAction === "all-models") {
        ev.preventDefault();
        (active as HTMLButtonElement).click();
      } else if (ev.key === "ArrowLeft" && viewMode === "all" && !localState.modelSwitcherSearch.trim() &&
                 active !== dom.inpSwitcherSearch) {
        ev.preventDefault();
        viewMode = "home";
        renderModelSwitcherList();
        dom.inpSwitcherSearch?.focus?.({ preventScroll: true });
      }
    });
  }

  function setHighlight(index: number): void {
    highlightedIndex = index;
    navButtons.forEach((btn, i) => {
      const isHi = i === highlightedIndex;
      btn.classList.toggle("is-highlighted", isHi);
      if (isHi && typeof btn.scrollIntoView === "function") {
        btn.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function refreshLocalModelSources(forceRefresh: boolean): void {
    type StatusKey = "codexStatus" | "claudeStatus" | "antigravityStatus";
    type SequenceKey = "codexProbeSequence" | "claudeProbeSequence" | "antigravityProbeSequence";
    const runProbe = <K extends StatusKey>(
      key: K,
      sequenceKey: SequenceKey,
      load: () => Promise<SettingsLocalState[K]>,
    ) => {
      if (localState[key] && !forceRefresh) return;
      const sequence = ++localState[sequenceKey];
      void load().then((status) => {
        if (localState[sequenceKey] !== sequence) return;
        localState[key] = status;
        callbacks.updateAiFooterChrome();
        syncTriggerPill();
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
      }).catch(() => {});
    };

    if (typeof desktop.probeCodexStatus === "function" && (forceRefresh || settingsState.aiSettings.codex?.enabled)) {
      runProbe("codexStatus", "codexProbeSequence", () => desktop.probeCodexStatus({ forceRefresh }));
    }
    if (desktop.probeClaudeCodeStatus) {
      const probe = desktop.probeClaudeCodeStatus;
      runProbe("claudeStatus", "claudeProbeSequence", () => probe({ forceRefresh }));
    }
    if (desktop.probeAcpAgentStatus) {
      const probe = desktop.probeAcpAgentStatus;
      runProbe("antigravityStatus", "antigravityProbeSequence", () => probe({ agentId: "antigravity", forceRefresh }));
    }
  }

  function openModelSwitcher(): void {
    bindKeyboardNavigationOnce();
    localState.modelSwitcherOpen = true;
    localState.modelSwitcherSearch = "";
    viewMode = "home";
    highlightedIndex = -1;
    if (dom.inpSwitcherSearch) dom.inpSwitcherSearch.value = "";
    syncStaticPopoverLabels();
    recordActiveToRecent();
    dom.modelSwitcherPopover?.classList?.remove("hidden");
    dom.btnComposerAi?.classList?.add("open");
    dom.btnComposerAi?.setAttribute?.("aria-expanded", "true");
    renderModelSwitcherList();
    positionPopover();
    dom.inpSwitcherSearch?.focus?.({ preventScroll: true });
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
      window.addEventListener("scroll", handleWindowResize, true);
    }

    refreshLocalModelSources(false);
    for (const preset of localState.byokPresets) {
      if (localState.configuredProviders.includes(preset.providerId) && !localState.byokModelsByPreset.has(preset.id)) {
        void callbacks.loadByokModelsForPreset(preset.id, { forceRefresh: false, silent: true });
      }
    }
    for (const custom of getConnectedCustomLlmProvidersFrom(settingsState.aiSettings, localState.configuredProviders)) {
      if (!localState.customLlmModelsById.has(custom.id)) {
        void loadCustomLlmModels(custom, { forceRefresh: false });
      }
    }
  }

  function refreshAfterSave(): void {
    recordActiveToRecent();
    callbacks.updateAiFooterChrome();
    syncTriggerPill();
    if (localState.modelSwitcherOpen) renderModelSwitcherList();
  }

  function saveSwitcherSettings(
    update: (saved: AiSettings) => Partial<AiSettings> | undefined,
  ): Promise<boolean> {
    return enqueueAiSettingsWrite(settingsState, async () => {
      const saved = settingsState.aiSettings;
      const patch = update(saved);
      if (!patch) return false;
      const nextSettings: AiSettings = { ...saved, ...patch };
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      refreshAfterSave();
      return true;
    });
  }

  async function persistQuickSwitch(
    update: (saved: AiSettings) => Partial<AiSettings> | undefined,
    toastTarget: string,
  ): Promise<void> {
    closeModelSwitcher({ restoreFocus: true });
    try {
      if (!await saveSwitcherSettings(update)) return;
    } catch (err) {
      shell.showToast(t("ms.switchFailedToast", { error: err instanceof Error ? err.message : String(err) }));
      return;
    }
    shell.showToast(t("ms.switchedToast", { target: toastTarget }));
    void callbacks.refreshMediaCapabilities().catch(() => {});
  }

  function resolveRememberedEffort<T extends string>(
    target: Pick<RecentModelEntry, "engine" | "providerId" | "modelId">,
    supported: readonly T[],
    override: string | undefined,
    fallback: string | undefined,
  ): T | undefined {
    if (override !== undefined) return sanitizeEffortForModel(override, supported);
    const recent = findRecentModelEntry(recentEntries, target);
    return recent
      ? sanitizeEffortForModel(recent.effort, supported)
      : sanitizeEffortForModel(fallback, supported);
  }

  function buildByokSwitch(
    saved: AiSettings,
    target: Omit<AiSettings["byok"], "providerProfiles" | "thinkingLevel">,
    overrideEffort?: string,
  ): Partial<AiSettings> {
    const profileKey = resolveByokProfileStorageKey(target);
    const currentKey = resolveByokProfileStorageKey(saved.byok);
    const profiles: Record<string, ByokProviderProfile> = {
      ...saved.byok.providerProfiles,
      [currentKey]: {
        modelId: saved.byok.modelId,
        baseUrl: saved.byok.baseUrl,
        apiProtocol: saved.byok.apiProtocol,
        thinkingLevel: sanitizeEffortForModel(saved.byok.thinkingLevel, resolveByokEffortsForSettings(saved.byok, localState)),
      },
    };
    const supported = resolveByokEffortsForSettings(target, localState);
    const thinkingLevel = resolveRememberedEffort(
      { ...target, engine: "pi-byok" }, supported, overrideEffort, profiles[profileKey]?.thinkingLevel,
    );
    profiles[profileKey] = {
      modelId: target.modelId,
      baseUrl: target.baseUrl,
      apiProtocol: target.apiProtocol,
      thinkingLevel,
    };
    // An explicit undefined clears inherited thinking when switching provider profiles in the host.
    return {
      activeEngine: "pi-byok",
      byok: { ...target, thinkingLevel, providerProfiles: profiles },
    };
  }

  function quickSwitchCustomLlmModel(
    customId: string,
    modelId: string,
    label: string,
    overrideEffort?: string,
  ): Promise<void> {
    return persistQuickSwitch((saved) => {
      const custom = getConnectedCustomLlmProvidersFrom(saved, localState.configuredProviders)
        .find((provider) => provider.id === customId);
      if (!custom) return undefined;
      const catalog = localState.customLlmModelsById.get(customId);
      if (catalog?.source === "live" && !catalog.models.some((model) => model.id === modelId) &&
          !custom.llmModels.includes(modelId)) return undefined;
      return buildByokSwitch(saved, {
        presetId: "custom-openai",
        providerId: custom.id,
        modelId,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
      }, overrideEffort);
    }, label);
  }

  function quickSwitchCodexModel(modelId: string, label: string, overrideEffort?: string): Promise<void> {
    return persistQuickSwitch((saved) => {
      if (!modelIsAvailable(localState.codexStatus?.models, modelId)) return undefined;
      const supported = resolveCodexModelEfforts(modelId, localState.codexStatus);
      const reasoningEffort = resolveRememberedEffort(
        { engine: "codex-cli", providerId: "codex-cli", modelId }, supported, overrideEffort, saved.codex.reasoningEffort,
      );
      const tiers = localState.codexStatus?.models.find((model) => model.id === modelId)?.serviceTiers;
      const savedTier = saved.codex.serviceTier;
      const serviceTier = savedTier && (!tiers?.length || tiers.some((tier) => tier.id === savedTier))
        ? savedTier
        : undefined;
      return {
        activeEngine: "codex-cli",
        codex: { ...saved.codex, enabled: true, modelId, reasoningEffort, serviceTier },
      };
    }, `Codex · ${label}`);
  }

  function quickSwitchClaudeCodeModel(modelId: string, label: string, overrideEffort?: string): Promise<void> {
    return persistQuickSwitch((saved) => {
      if (!modelIsAvailable(localState.claudeStatus?.models, modelId)) return undefined;
      const prev: NonNullable<AiSettings["claudeCode"]> = saved.claudeCode ?? DEFAULT_CLAUDE_CODE_SETTINGS;
      const effort = resolveRememberedEffort(
        { engine: "claude-code", providerId: "claude-code", modelId },
        resolveClaudeCodeModelEfforts(modelId), overrideEffort, prev.effort,
      );
      return { activeEngine: "claude-code", claudeCode: { ...prev, enabled: true, modelId, effort } };
    }, `Claude Code · ${label}`);
  }

  function quickSwitchAntigravityModel(modelId: string, label: string, overrideEffort?: string): Promise<void> {
    return persistQuickSwitch((saved) => {
      if (!modelIsAvailable(localState.antigravityStatus?.models, modelId)) return undefined;
      const prev = getAntigravitySettingsFrom(saved);
      const effort = resolveRememberedEffort(
        { engine: "acp-cli", providerId: "antigravity-cli", modelId },
        resolveAntigravityModelEfforts(modelId, localState.antigravityStatus), overrideEffort, prev.effort,
      );
      return {
        activeEngine: "acp-cli",
        acp: {
          activeAgentId: "antigravity",
          agents: { ...saved.acp?.agents, antigravity: { ...prev, enabled: true, modelId, effort } },
        },
      };
    }, `Antigravity · ${label}`);
  }

  function quickSwitchByokModel(
    preset: ByokPresetDefinition,
    model: ByokModelCatalogItem,
    overrideEffort?: string,
  ): Promise<void> {
    return persistQuickSwitch((saved) => {
      if (!localState.configuredProviders.includes(preset.providerId) ||
          saved.providers?.[preset.providerId]?.enabled === false) return undefined;
      const profile = resolveByokProfileForPreset(saved, localState.byokPresets, preset.id);
      const custom = preset.id === "custom-openai";
      const catalog = localState.byokModelsByPreset.get(preset.id);
      if (!custom && catalog?.source === "live" && !catalog.models.some((item) => item.id === model.id)) return undefined;
      return buildByokSwitch(saved, {
        presetId: preset.id,
        providerId: preset.providerId,
        modelId: model.id,
        ...(custom && profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
        apiProtocol: (custom && profile.apiProtocol) || preset.defaultApiProtocol,
      }, overrideEffort);
    }, `${preset.displayName} · ${model.name}`);
  }

  function addControlOption(
    group: HTMLElement,
    opt: { value: string; label: string; current: string; title: string; disabled?: boolean },
    update: () => Promise<void>,
  ): void {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "radio";
    btn.className = "switcher-thinking-pill";
    const selected = opt.value === opt.current;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-checked", String(selected));
    if (group === dom.modelSwitcherSpeedPills) btn.dataset.speedValue = opt.value;
    else btn.dataset.thinkingValue = opt.value;
    btn.disabled = opt.disabled ?? false;
    btn.title = opt.title;
    btn.textContent = opt.label;
    btn.addEventListener("click", () => void update());
    group.appendChild(btn);
  }

  function getCodexSpeedTiers(activeModelId: string): readonly { id: string }[] {
    return localState.codexStatus?.models.find((m) => m.id === activeModelId)?.serviceTiers ?? [];
  }

  function renderModelSwitcherSpeedPills(): void {
    const { activeEngine, codex } = settingsState.aiSettings;
    const isCodex = activeEngine === "codex-cli";
    dom.modelSwitcherSpeedRow?.classList?.toggle("hidden", !isCodex);
    if (!dom.modelSwitcherSpeedPills) return;
    dom.modelSwitcherSpeedPills.replaceChildren();
    if (!isCodex) return;

    const modelId = codex?.modelId;
    const knownTiers = getCodexSpeedTiers(modelId ?? "");
    const options = [
      { value: "", label: t("ms.speedNormal"), title: t("ms.speedNormalTitle") },
      { value: "priority", label: "Fast", title: t("ms.speedFastTitle") },
      { value: "ultrafast", label: "Ultra Fast", title: t("ms.speedUltraTitle") },
    ];

    for (const opt of options) {
      const supported = !opt.value || knownTiers.length === 0 || knownTiers.some((tier) => tier.id === opt.value);
      addControlOption(dom.modelSwitcherSpeedPills, {
        ...opt,
        current: codex?.serviceTier ?? "",
        disabled: !supported,
        title: supported ? opt.title : t("ms.speedUnsupportedTitle", { model: modelId || t("ms.defaultModel"), tier: opt.label }),
      }, async () => {
        try {
          const changed = await saveSwitcherSettings((saved) => {
            if (saved.activeEngine !== "codex-cli" || saved.codex?.modelId !== modelId ||
                (saved.codex?.serviceTier ?? "") === opt.value) return undefined;
            const tiers = getCodexSpeedTiers(modelId ?? "");
            if (opt.value && tiers.length > 0 && !tiers.some((tier) => tier.id === opt.value)) return undefined;
            return { codex: { ...saved.codex, serviceTier: opt.value || undefined } };
          });
          if (changed) shell.showToast(t("ms.speedUpdatedToast", { label: opt.label }));
        } catch (err) {
          shell.showToast(t("ms.speedFailedToast", { error: err instanceof Error ? err.message : String(err) }));
        }
      });
    }
  }

  function getActiveEffortSpec(aiSettings: AiSettings) {
    return resolveActiveModelEffortSpec({
      aiSettings,
      codexStatus: localState.codexStatus,
      antigravityStatus: localState.antigravityStatus,
      byokModelsByPreset: localState.byokModelsByPreset,
      customLlmModelsById: localState.customLlmModelsById,
    });
  }

  function buildThinkingPatch(saved: AiSettings, effort: string): Partial<AiSettings> {
    if (saved.activeEngine === "codex-cli") {
      return { codex: { ...saved.codex, reasoningEffort: effort || undefined } };
    }
    if (saved.activeEngine === "claude-code") {
      return {
        claudeCode: { ...(saved.claudeCode ?? DEFAULT_CLAUDE_CODE_SETTINGS), effort: (effort || undefined) as ClaudeCodeEffort | undefined },
      };
    }
    if (saved.activeEngine === "acp-cli") {
      return {
        acp: {
          activeAgentId: "antigravity",
          agents: {
            ...saved.acp?.agents,
            antigravity: { ...getAntigravitySettingsFrom(saved), effort: effort || undefined },
          },
        },
      };
    }
    const byok = saved.byok;
    const thinkingLevel = (effort || undefined) as ByokThinkingLevel | undefined;
    const profileKey = resolveByokProfileStorageKey(byok);
    return {
      byok: {
        ...byok,
        thinkingLevel,
        providerProfiles: {
          ...byok.providerProfiles,
          [profileKey]: { modelId: byok.modelId, baseUrl: byok.baseUrl, apiProtocol: byok.apiProtocol, thinkingLevel },
        },
      },
    };
  }

  function renderModelSwitcherThinkingPills(): void {
    const locale = readDocumentLocale();
    const ai = settingsState.aiSettings;
    const effortSpec = getActiveEffortSpec(ai);
    const target = makeRecentModelKey(getActiveModelIdentity());
    const thinkingRow = dom.modelSwitcherPopover?.querySelector?.<HTMLElement>("#model-switcher-thinking-row") ?? null;
    const controlsContainer = dom.modelSwitcherPopover?.querySelector?.<HTMLElement>("#model-switcher-foot") ?? null;

    dom.modelSwitcherThinkingPills?.replaceChildren();
    thinkingRow?.classList.toggle("hidden", !effortSpec.supported);
    if (effortSpec.supported && dom.modelSwitcherThinkingPills) {
      for (const level of ["", ...effortSpec.levels]) {
        const label = level ? formatCompactEffortLabel(level, locale) : t("ms.thinkingAuto");
        addControlOption(dom.modelSwitcherThinkingPills, { value: level, label, current: effortSpec.current, title: label }, async () => {
          try {
            const changed = await saveSwitcherSettings((saved) => {
              if (target !== makeRecentModelKey(getActiveModelIdentity())) return undefined;
              const current = getActiveEffortSpec(saved);
              if (!current.supported || (level && (current.current === level || !current.levels.includes(level)))) return undefined;
              return buildThinkingPatch(saved, level);
            });
            if (changed) shell.showToast(t("ms.thinkingUpdatedToast", { label }));
          } catch (err) {
            shell.showToast(t("ms.thinkingFailedToast", { error: err instanceof Error ? err.message : String(err) }));
          }
        });
      }
    }

    renderModelSwitcherSpeedPills();
    controlsContainer?.classList.toggle("hidden", !effortSpec.supported && ai.activeEngine !== "codex-cli");
  }

  function collectAllProviderGroups(query: string): {
    groups: ProviderGroup[];
    candidateByKey: Map<string, CatalogCandidate>;
  } {
    const q = query.trim().toLowerCase();
    const groups: ProviderGroup[] = [];
    const candidateByKey = new Map<string, CatalogCandidate>();

    const register = (item: CatalogCandidate) => {
      if (item.available === false) return;
      const key = makeRecentModelKey({
        engine: item.engine,
        providerId: item.providerId,
        modelId: item.modelId,
      });
      if (!candidateByKey.has(key)) {
        candidateByKey.set(key, item);
      }
    };

    // 1. Local Antigravity CLI (ACP)
    const agSettings = getAntigravitySettingsFrom(settingsState.aiSettings);
    const showAntigravity =
      Boolean(agSettings.enabled) ||
      Boolean(
        localState.antigravityStatus?.found &&
          localState.antigravityStatus.compatible &&
          localState.antigravityStatus.signedIn,
      );
    if (showAntigravity) {
      const agModels: Array<{ id: string; displayName: string }> = [
        ...(localState.antigravityStatus?.models?.length
          ? localState.antigravityStatus.models
          : FALLBACK_ANTIGRAVITY_MODELS),
      ];
      const currentAgId = agSettings.modelId ?? "";
      if (currentAgId && !agModels.some((m) => m.id === currentAgId)) {
        agModels.unshift({ id: currentAgId, displayName: currentAgId });
      }
      const discovered = localState.antigravityStatus?.models ?? [];
      const allItems: CatalogCandidate[] = agModels.map((m) => ({
        engine: "acp-cli",
        providerId: "antigravity-cli",
        providerLabel: "Antigravity CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "antigravity",
        available: modelIsAvailable(discovered, m.id),
        active:
          settingsState.aiSettings.activeEngine === "acp-cli" &&
          (settingsState.aiSettings.acp?.activeAgentId ?? "antigravity") === "antigravity" &&
          Boolean(agSettings.enabled) &&
          agSettings.modelId === m.id,
        onSelect: (eff) => quickSwitchAntigravityModel(m.id, m.displayName, eff),
      }));
      for (const item of allItems) register(item);
      const filtered = q
        ? allItems.filter(
            (m) =>
              m.modelId.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "antigravity".includes(q) ||
              "agy".includes(q),
          )
        : allItems;
      if (filtered.length > 0) {
        groups.push({
          title: "Antigravity CLI",
          meta: t("ms.groupLocalAcp"),
          items: filtered.slice(0, 16),
        });
      }
    }

    // 2. Local Codex CLI
    const showCodex =
      Boolean(settingsState.aiSettings.codex?.enabled) ||
      Boolean(localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn);
    if (showCodex) {
      const codexModels = [...(localState.codexStatus?.models ?? [])];
      const currentCodexId = settingsState.aiSettings.codex?.modelId ?? "";
      if (currentCodexId && !codexModels.some((m) => m.id === currentCodexId)) {
        codexModels.unshift({ id: currentCodexId, displayName: currentCodexId, reasoningEfforts: [], serviceTiers: [] });
      }
      if (codexModels.length === 0) {
        codexModels.push({ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: [], serviceTiers: [] });
      }
      const discovered = localState.codexStatus?.models ?? [];
      const allItems: CatalogCandidate[] = codexModels.map((m) => ({
        engine: "codex-cli",
        providerId: "codex-cli",
        providerLabel: "Codex CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "codex",
        available: modelIsAvailable(discovered, m.id),
        active:
          settingsState.aiSettings.activeEngine === "codex-cli" &&
          Boolean(settingsState.aiSettings.codex?.enabled) &&
          settingsState.aiSettings.codex?.modelId === m.id,
        onSelect: (eff) => quickSwitchCodexModel(m.id, m.displayName, eff),
      }));
      for (const item of allItems) register(item);
      const filtered = q
        ? allItems.filter(
            (m) =>
              m.modelId.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "codex".includes(q),
          )
        : allItems;
      if (filtered.length > 0) {
        groups.push({
          title: "Codex CLI",
          meta: t("ms.groupLocalCli"),
          items: filtered.slice(0, 16),
        });
      }
    }

    // 3. Local Claude Code CLI
    const showClaude =
      Boolean(settingsState.aiSettings.claudeCode?.enabled) ||
      Boolean(localState.claudeStatus?.found && localState.claudeStatus.compatible && localState.claudeStatus.signedIn);
    if (showClaude) {
      const claudeModels: Array<{ id: string; displayName: string }> = [
        ...(localState.claudeStatus?.models?.length ? localState.claudeStatus.models : FALLBACK_CLAUDE_CODE_MODELS),
      ];
      const currentClaudeId = settingsState.aiSettings.claudeCode?.modelId ?? "";
      if (currentClaudeId && !claudeModels.some((m) => m.id === currentClaudeId)) {
        claudeModels.unshift({ id: currentClaudeId, displayName: currentClaudeId });
      }
      const discovered = localState.claudeStatus?.models ?? [];
      const allItems: CatalogCandidate[] = claudeModels.map((m) => ({
        engine: "claude-code",
        providerId: "claude-code",
        providerLabel: "Claude Code CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "claude",
        available: modelIsAvailable(discovered, m.id),
        active:
          settingsState.aiSettings.activeEngine === "claude-code" &&
          Boolean(settingsState.aiSettings.claudeCode?.enabled) &&
          settingsState.aiSettings.claudeCode?.modelId === m.id,
        onSelect: (eff) => quickSwitchClaudeCodeModel(m.id, m.displayName, eff),
      }));
      for (const item of allItems) register(item);
      const filtered = q
        ? allItems.filter(
            (m) =>
              m.modelId.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "claude".includes(q) ||
              "claude code".includes(q),
          )
        : allItems;
      if (filtered.length > 0) {
        groups.push({
          title: "Claude Code CLI",
          meta: t("ms.groupLocalCli"),
          items: filtered.slice(0, 16),
        });
      }
    }

    // 4. Configured & enabled BYOK presets
    const configuredPresets = localState.byokPresets
      .filter(
        (p) =>
          localState.configuredProviders.includes(p.providerId) &&
          settingsState.aiSettings.providers?.[p.providerId]?.enabled !== false,
      )
      .sort((a, b) =>
        a.id === settingsState.aiSettings.byok.presetId && a.providerId === settingsState.aiSettings.byok.providerId
          ? -1
          : b.id === settingsState.aiSettings.byok.presetId && b.providerId === settingsState.aiSettings.byok.providerId
            ? 1
            : 0,
      );

    for (const preset of configuredPresets) {
      const catalog = localState.byokModelsByPreset.get(preset.id) ?? callbacks.getFallbackCatalogForPreset(preset.id);
      const profile = resolveByokProfileForPreset(settingsState.aiSettings, localState.byokPresets, preset.id);
      const apiProtocol = (preset.id === "custom-openai" && profile.apiProtocol) || preset.defaultApiProtocol;
      const items = [...catalog.models];
      const savedProfile = settingsState.aiSettings.byok.providerProfiles?.[preset.id];
      const preferredId =
        settingsState.aiSettings.byok.presetId === preset.id &&
        settingsState.aiSettings.byok.providerId === preset.providerId
          ? settingsState.aiSettings.byok.modelId
          : savedProfile?.modelId;
      if (preferredId && !items.some((m) => m.id === preferredId)) {
        items.unshift({
          id: preferredId,
          name: preferredId,
          providerId: preset.providerId,
          source: "preset",
        });
      }
      const allItems: CatalogCandidate[] = items.map((m) => ({
        engine: "pi-byok",
        providerId: preset.providerId,
        presetId: preset.id,
        providerLabel: preset.displayName,
        modelId: m.id,
        displayName: m.name,
        apiProtocol,
        available: preset.id === "custom-openai" || catalog.source !== "live" || catalog.models.some((model) => model.id === m.id),
        vendor: resolveVendorIconKey({
          engine: "pi-byok",
          providerId: preset.providerId,
          presetId: preset.id,
          modelId: m.id,
        }),
        active:
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === preset.providerId &&
          settingsState.aiSettings.byok.presetId === preset.id &&
          settingsState.aiSettings.byok.modelId === m.id,
        onSelect: (eff) => quickSwitchByokModel(preset, m, eff),
      }));
      for (const item of allItems) register(item);
      const filtered = q
        ? allItems.filter(
            (m) =>
              m.modelId.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              preset.displayName.toLowerCase().includes(q) ||
              preset.id.toLowerCase().includes(q),
          )
        : allItems;
      if (filtered.length > 0) {
        groups.push({
          title: preset.displayName,
          meta: `${filtered.length}`,
          items: filtered.slice(0, 30),
        });
      }
    }

    // 5. Connected custom LLM providers
    const connectedCustomLlms = getConnectedCustomLlmProvidersFrom(
      settingsState.aiSettings,
      localState.configuredProviders,
    ).sort((a, b) =>
      a.id === settingsState.aiSettings.byok.providerId
        ? -1
        : b.id === settingsState.aiSettings.byok.providerId
          ? 1
          : 0,
    );
    for (const custom of connectedCustomLlms) {
      const discovered = localState.customLlmModelsById.get(custom.id);
      const modelList: Array<{ id: string; name: string }> = [];
      const seenIds = new Set<string>();
      const addModel = (id: string, name?: string) => {
        const trimmed = id.trim();
        if (!trimmed || seenIds.has(trimmed)) return;
        seenIds.add(trimmed);
        modelList.push({ id: trimmed, name: name?.trim() || trimmed });
      };
      if (settingsState.aiSettings.byok.providerId === custom.id && settingsState.aiSettings.byok.modelId) {
        const modelId = settingsState.aiSettings.byok.modelId;
        addModel(modelId, discovered?.models.find((model) => model.id === modelId)?.name);
      }
      for (const m of discovered?.models ?? []) addModel(m.id, m.name);
      for (const id of custom.llmModels ?? []) addModel(id);
      if (modelList.length === 0) continue;

      const allItems: CatalogCandidate[] = modelList.map((m) => ({
        engine: "pi-byok",
        providerId: custom.id,
        presetId: "custom-openai",
        providerLabel: custom.displayName,
        modelId: m.id,
        displayName: m.name,
        vendor: "custom",
        apiProtocol: custom.llmProtocol,
        available: discovered?.source !== "live" || discovered.models.some((model) => model.id === m.id) ||
          custom.llmModels.includes(m.id),
        active:
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === custom.id &&
          settingsState.aiSettings.byok.modelId === m.id,
        onSelect: (eff) => quickSwitchCustomLlmModel(custom.id, m.id, `${custom.displayName} · ${m.name}`, eff),
      }));
      for (const item of allItems) register(item);
      const filtered = q
        ? allItems.filter(
            (m) =>
              m.modelId.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              custom.displayName.toLowerCase().includes(q) ||
              custom.id.toLowerCase().includes(q),
          )
        : allItems;
      if (filtered.length > 0) {
        groups.push({
          title: custom.displayName,
          meta: `${filtered.length}`,
          items: filtered.slice(0, 30),
        });
      }
    }

    return { groups, candidateByKey };
  }

  function buildModelRowButton(opts: {
    candidate: CatalogCandidate;
    effortBadge?: string;
    showSubId?: boolean;
    source: "recent" | "catalog";
    onClick: () => void;
  }): HTMLButtonElement {
    const { candidate, effortBadge, showSubId, source, onClick } = opts;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "model-switcher-item";
    btn.disabled = candidate.available === false;
    btn.classList.toggle("active", candidate.active);
    if (candidate.active) btn.setAttribute("aria-current", "true");
    btn.dataset.switcherSource = source;
    btn.dataset.switcherEngine = candidate.engine;
    btn.dataset.switcherProvider = candidate.providerId;
    btn.dataset.switcherModel = candidate.modelId;

    const left = document.createElement("div");
    left.className = "pm-ms-item-left";
    const iconWrap = document.createElement("span");
    iconWrap.className = "pm-ms-item-icon";
    iconWrap.appendChild(createVendorIconSvg(candidate.vendor, 16));

    const main = document.createElement("div");
    main.className = "model-switcher-item-main";
    const nameEl = document.createElement("span");
    nameEl.className = "model-switcher-item-name";
    nameEl.textContent = candidate.displayName;
    main.appendChild(nameEl);

    if (showSubId && candidate.displayName !== candidate.modelId) {
      const idEl = document.createElement("span");
      idEl.className = "model-switcher-item-id";
      idEl.textContent = candidate.modelId;
      main.appendChild(idEl);
    }
    left.append(iconWrap, main);

    const right = document.createElement("div");
    right.className = "pm-ms-item-right";
    if (effortBadge) {
      const effEl = document.createElement("span");
      effEl.className = "pm-ms-item-effort";
      effEl.textContent = effortBadge;
      right.appendChild(effEl);
    }
    if (candidate.active) {
      const chk = document.createElement("span");
      chk.className = "model-switcher-check";
      chk.appendChild(createUiIconSvg("check", 13));
      right.appendChild(chk);
    }

    btn.append(left, right);
    btn.addEventListener("click", () => {
      if (localState.modelSwitcherOpen && dom.modelSwitcherList?.contains?.(btn)) onClick();
    });
    if (btn.disabled) return btn;
    const navIdx = navButtons.length;
    navButtons.push(btn);
    btn.addEventListener("mouseenter", () => {
      if (highlightedIndex !== navIdx) setHighlight(navIdx);
    });
    return btn;
  }

  function renderModelSwitcherList(): void {
    const focused = (typeof document !== "undefined" ? document.activeElement : null) as HTMLElement | null;
    const focusKey = focused && modelSwitcherFocusKey(focused);
    renderModelSwitcherContent();
    if (!localState.modelSwitcherOpen) return;
    positionPopover();
    if (focusKey && dom.modelSwitcherPopover && !dom.modelSwitcherPopover.contains?.(focused)) {
      const replacement = [...(dom.modelSwitcherPopover.querySelectorAll?.<HTMLButtonElement>("button:not(:disabled)") ?? [])]
        .find((button) => modelSwitcherFocusKey(button) === focusKey);
      (replacement ?? dom.inpSwitcherSearch)?.focus?.({ preventScroll: true });
    }
  }

  function modelSwitcherFocusKey(target: HTMLElement): string | undefined {
    const { switcherModel, switcherEngine, switcherProvider, switcherAction, thinkingValue, speedValue } = target.dataset;
    if (switcherModel) return JSON.stringify([switcherEngine, switcherProvider, switcherModel]);
    if (thinkingValue !== undefined) return `thinking:${thinkingValue}`;
    if (speedValue !== undefined) return `speed:${speedValue}`;
    return switcherAction;
  }

  function renderModelSwitcherContent(): void {
    const locale = readDocumentLocale();
    syncStaticPopoverLabels();
    renderModelSwitcherThinkingPills();

    const q = localState.modelSwitcherSearch.trim();
    const showingAllOrSearch = viewMode === "all" || q.length > 0;
    dom.btnSwitcherRefresh?.classList?.toggle("is-compact-hidden", !showingAllOrSearch);

    if (!dom.modelSwitcherList) return;
    dom.modelSwitcherList.replaceChildren();
    navButtons = [];
    highlightedIndex = -1;

    const { groups, candidateByKey } = collectAllProviderGroups(q);

    // Compact Home View: Recent + "All models >"
    if (!showingAllOrSearch) {
      const availableRecents: Array<{ entry: RecentModelEntry; candidate: CatalogCandidate }> = [];
      for (const entry of recentEntries) {
        const key = makeRecentModelKey(entry);
        const candidate = candidateByKey.get(key);
        if (candidate) {
          availableRecents.push({ entry, candidate });
        }
        if (availableRecents.length >= 5) break;
      }

      if (availableRecents.length > 0) {
        const caption = document.createElement("div");
        caption.className = "pm-ms-section-caption";
        caption.textContent = t("ms.recentTitle");
        dom.modelSwitcherList.appendChild(caption);

        for (const { entry, candidate } of availableRecents) {
          const supportedEfforts = candidate.presetId ? resolveByokEffortsForSettings({
            presetId: candidate.presetId,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            ...(candidate.apiProtocol ? { apiProtocol: candidate.apiProtocol } : {}),
          }, localState) : resolveSupportedEffortsForTarget({
            engine: candidate.engine,
            modelId: candidate.modelId,
            codexStatus: localState.codexStatus,
            antigravityStatus: localState.antigravityStatus,
          });
          const validRememberedEffort = sanitizeEffortForModel(entry.effort, supportedEfforts);
          const effortBadge = validRememberedEffort
            ? formatCompactEffortLabel(validRememberedEffort, locale)
            : "";

          const row = buildModelRowButton({
            candidate,
            effortBadge,
            showSubId: false,
            source: "recent",
            onClick: () => void candidate.onSelect(entry.effort ?? ""),
          });
          dom.modelSwitcherList.appendChild(row);
        }

        const allModelsBtn = document.createElement("button");
        allModelsBtn.type = "button";
        allModelsBtn.className = "pm-ms-all-models-row";
        allModelsBtn.dataset.switcherAction = "all-models";
        const allLabel = document.createElement("span");
        allLabel.textContent = t("ms.allModels");
        const allChevron = document.createElement("span");
        allChevron.className = "pm-ms-all-models-chevron";
        allChevron.appendChild(createUiIconSvg("chevron-right", 14));
        allModelsBtn.append(allLabel, allChevron);
        allModelsBtn.addEventListener("click", () => {
          viewMode = "all";
          highlightedIndex = -1;
          renderModelSwitcherList();
          dom.inpSwitcherSearch?.focus?.({ preventScroll: true });
        });
        const allIdx = navButtons.length;
        navButtons.push(allModelsBtn);
        allModelsBtn.addEventListener("mouseenter", () => {
          if (highlightedIndex !== allIdx) setHighlight(allIdx);
        });
        dom.modelSwitcherList.appendChild(allModelsBtn);
        return;
      }
      dom.btnSwitcherRefresh?.classList?.remove("is-compact-hidden");
    }

    // Expanded View ("all") or Live Search View
    if (viewMode === "all" && !q) {
      const backBar = document.createElement("div");
      backBar.className = "pm-ms-back-bar";
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "pm-ms-back-btn";
      backBtn.dataset.switcherAction = "back";
      backBtn.append(createUiIconSvg("arrow-left", 14));
      const backText = document.createElement("span");
      backText.textContent = t("ms.back");
      backBtn.appendChild(backText);
      backBtn.addEventListener("click", () => {
        viewMode = "home";
        highlightedIndex = -1;
        renderModelSwitcherList();
        dom.inpSwitcherSearch?.focus?.({ preventScroll: true });
      });
      backBar.appendChild(backBtn);
      dom.modelSwitcherList.appendChild(backBar);
      navButtons.push(backBtn);
    }

    let totalShown = 0;
    for (const group of groups) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const left = document.createElement("span");
      left.textContent = group.title;
      head.appendChild(left);
      if (group.meta) {
        const right = document.createElement("span");
        right.className = "pm-ms-group-meta";
        right.textContent = group.meta;
        head.appendChild(right);
      }
      dom.modelSwitcherList.appendChild(head);

      for (const candidate of group.items) {
        const row = buildModelRowButton({
          candidate,
          showSubId: true,
          source: "catalog",
          onClick: () => void candidate.onSelect(undefined),
        });
        dom.modelSwitcherList.appendChild(row);
        totalShown++;
      }
    }

    // Unconfigured BYOK providers quick-jump
    const qLower = q.toLowerCase();
    const unconfiguredPresets = localState.byokPresets.filter(
      (p) =>
        !localState.configuredProviders.includes(p.providerId) &&
        (!qLower || p.displayName.toLowerCase().includes(qLower) || p.id.toLowerCase().includes(qLower)),
    );
    if (unconfiguredPresets.length > 0 && (!qLower || totalShown === 0)) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      head.textContent = t("ms.connectMore");
      dom.modelSwitcherList.appendChild(head);
      for (const preset of unconfiguredPresets) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "model-switcher-setup-row";
        row.dataset.switcherAction = `configure:${preset.id}`;
        const nameSpan = document.createElement("span");
        nameSpan.textContent = preset.displayName;
        const hintSpan = document.createElement("span");
        hintSpan.textContent = t("ms.configureArrow");
        row.append(nameSpan, hintSpan);
        row.addEventListener("click", () => {
          closeModelSwitcher();
          void callbacks.openAiSettingsModal("providers", undefined, { expandProviderId: preset.providerId });
        });
        const setupIdx = navButtons.length;
        navButtons.push(row);
        row.addEventListener("mouseenter", () => {
          if (highlightedIndex !== setupIdx) setHighlight(setupIdx);
        });
        dom.modelSwitcherList.appendChild(row);
      }
    }

    if (totalShown === 0 && unconfiguredPresets.length === 0) {
      const empty = document.createElement("div");
      empty.className = "model-switcher-empty";
      empty.textContent = q ? t("ms.noMatch") : t("ms.emptyCatalog");
      dom.modelSwitcherList.appendChild(empty);
    }

    if (q && navButtons.length > 0) {
      setHighlight(0);
    }
  }

  function refreshAllSwitcherSources(): void {
    for (const preset of localState.byokPresets) {
      if (localState.configuredProviders.includes(preset.providerId)) {
        void callbacks.loadByokModelsForPreset(preset.id, { forceRefresh: true, silent: true });
      }
    }
    for (const custom of getConnectedCustomLlmProvidersFrom(settingsState.aiSettings, localState.configuredProviders)) {
      void loadCustomLlmModels(custom, { forceRefresh: true });
    }
    refreshLocalModelSources(true);
    shell.showToast(t("ms.refreshingToast"));
  }

  // Bidirectional sync observers: react immediately whenever Settings modal or i18n updates state
  if (typeof MutationObserver !== "undefined") {
    if (dom.composerModeLabel && (typeof Node === "undefined" || dom.composerModeLabel instanceof Node)) {
      const labelObserver = new MutationObserver(() => {
        syncTriggerPill();
        if (localState.modelSwitcherOpen) {
          renderModelSwitcherList();
        }
      });
      labelObserver.observe(dom.composerModeLabel, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }

    if (typeof document !== "undefined" && document.documentElement && (typeof Node === "undefined" || document.documentElement instanceof Node)) {
      const langObserver = new MutationObserver(() => {
        syncStaticPopoverLabels();
        syncTriggerPill();
        if (localState.modelSwitcherOpen) {
          renderModelSwitcherList();
        }
      });
      langObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["lang"],
      });
    }
  }

  if (typeof window !== "undefined") {
    window.addEventListener(AI_SETTINGS_UPDATED_EVENT, () => {
      syncTriggerPill();
      if (localState.modelSwitcherOpen) {
        renderModelSwitcherList();
      }
    });
    window.addEventListener(MODEL_SWITCHER_DISMISS_EVENT, () => {
      closeModelSwitcher();
    });
  }

  syncStaticPopoverLabels();
  syncTriggerPill();

  return {
    closeModelSwitcher,
    loadCustomLlmModels,
    openModelSwitcher,
    quickSwitchAntigravityModel,
    quickSwitchByokModel,
    quickSwitchClaudeCodeModel,
    quickSwitchCodexModel,
    quickSwitchCustomLlmModel,
    refreshAllSwitcherSources,
    renderModelSwitcherList,
    renderModelSwitcherSpeedPills,
    renderModelSwitcherThinkingPills,
    syncTriggerPill,
  };
}
