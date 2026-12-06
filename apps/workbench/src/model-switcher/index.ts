import {
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AiEngineMode,
  type AiSettings,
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

export const AI_SETTINGS_UPDATED_EVENT = "pressmake:ai-settings-updated";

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
  const effectiveWidth = Math.min(popoverWidth, Math.max(200, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(anchorRect.left, margin), maxLeft));
  const availableAbove = Math.max(120, Math.round(anchorRect.top - gap - margin));
  const bottom = Math.max(margin, Math.round(viewportHeight - anchorRect.top + gap));
  const maxHeight = Math.min(maxPanelHeight, availableAbove);
  return { left, bottom, maxHeight };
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
    const effortSpec = resolveActiveModelEffortSpec({
      aiSettings: ai,
      codexStatus: localState.codexStatus,
      antigravityStatus: localState.antigravityStatus,
      byokModelsByPreset: localState.byokModelsByPreset,
      customLlmModelsById: localState.customLlmModelsById,
    });

    if (ai.activeEngine === "codex-cli") {
      const modelId = ai.codex.modelId || localState.codexStatus?.models[0]?.id || "gpt-6.2-sol";
      const found = localState.codexStatus?.models.find((m) => m.id === modelId);
      return {
        ready,
        engine: "codex-cli",
        providerId: "codex-cli",
        modelId,
        displayName: found?.displayName ?? (ai.codex.modelId || t("ms.defaultModel")),
        vendor: "codex",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: ai.codex.serviceTier ?? "",
      };
    }

    if (ai.activeEngine === "claude-code") {
      const cc = ai.claudeCode;
      const modelId = cc?.modelId || localState.claudeStatus?.models[0]?.id || FALLBACK_CLAUDE_CODE_MODELS[0].id;
      const found =
        localState.claudeStatus?.models.find((m) => m.id === modelId) ??
        FALLBACK_CLAUDE_CODE_MODELS.find((m) => m.id === modelId);
      return {
        ready,
        engine: "claude-code",
        providerId: "claude-code",
        modelId,
        displayName: found?.displayName ?? modelId,
        vendor: "claude",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: "",
      };
    }

    if (ai.activeEngine === "acp-cli") {
      const ag = getAntigravitySettingsFrom(ai);
      const modelId = ag.modelId || localState.antigravityStatus?.models[0]?.id || FALLBACK_ANTIGRAVITY_MODELS[0].id;
      const found =
        localState.antigravityStatus?.models.find((m) => m.id === modelId) ??
        FALLBACK_ANTIGRAVITY_MODELS.find((m) => m.id === modelId);
      return {
        ready,
        engine: "acp-cli",
        providerId: "antigravity-cli",
        modelId,
        displayName: found?.displayName ?? modelId,
        vendor: "antigravity",
        effort: effortSpec.current,
        effortSupported: effortSpec.supported,
        speedTier: "",
      };
    }

    const custom = (ai.customProviders ?? []).find((c) => c.id === ai.byok.providerId);
    const modelId = ai.byok.modelId;
    const displayName = custom
      ? localState.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === modelId)?.name ?? modelId
      : localState.byokModelsByPreset.get(ai.byok.presetId)?.models.find((m) => m.id === modelId)?.name ?? modelId;
    return {
      ready,
      engine: "pi-byok",
      providerId: ai.byok.providerId,
      presetId: ai.byok.presetId,
      modelId,
      displayName,
      vendor: resolveVendorIconKey({
        engine: "pi-byok",
        providerId: ai.byok.providerId,
        presetId: ai.byok.presetId,
        modelId,
      }),
      effort: effortSpec.current,
      effortSupported: effortSpec.supported,
      speedTier: "",
    };
  }

  function recordActiveToRecent(explicit?: {
    engine: AiEngineMode;
    providerId: string;
    presetId?: ByokPresetId;
    modelId: string;
    displayName: string;
    effort?: string;
  }): void {
    if (explicit) {
      recentEntries = upsertRecentModel(recentEntries, explicit);
      saveRecentModels(recentEntries, options?.storage);
      return;
    }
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
    if (typeof window === "undefined") return;
    const anchorRect = dom.btnComposerAi.getBoundingClientRect();
    const measuredWidth = dom.modelSwitcherPopover.offsetWidth || 352;
    const pos = computeModelSwitcherPosition(
      anchorRect,
      measuredWidth,
      window.innerWidth,
      window.innerHeight,
    );
    dom.modelSwitcherPopover.style.left = `${pos.left}px`;
    dom.modelSwitcherPopover.style.right = "auto";
    dom.modelSwitcherPopover.style.bottom = `${pos.bottom}px`;
    dom.modelSwitcherPopover.style.top = "auto";
    dom.modelSwitcherPopover.style.maxHeight = `${pos.maxHeight}px`;
  }

  function handleWindowResize(): void {
    if (localState.modelSwitcherOpen) {
      positionPopover();
    }
  }

  function closeModelSwitcher(opts?: { restoreFocus?: boolean }): void {
    if (!localState.modelSwitcherOpen) return;
    localState.modelSwitcherOpen = false;
    viewMode = "home";
    highlightedIndex = -1;
    navButtons = [];
    dom.modelSwitcherPopover.classList.add("hidden");
    dom.btnComposerAi.classList.remove("open");
    dom.btnComposerAi.setAttribute("aria-expanded", "false");
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", handleWindowResize);
    }
    if (opts?.restoreFocus) {
      dom.btnComposerAi.focus();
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
  }

  async function loadCustomLlmModels(
    custom: CustomProviderConfig,
    opts?: { forceRefresh?: boolean },
  ): Promise<ByokModelDiscoveryResult | null> {
    if (typeof desktop.listByokModels !== "function") return null;
    try {
      const res = await desktop.listByokModels({
        presetId: "custom-openai",
        providerId: custom.id,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
        ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
      });
      localState.customLlmModelsById.set(custom.id, res);
      if (localState.modelSwitcherOpen) renderModelSwitcherList();
      callbacks.updateAiFooterChrome();
      syncTriggerPill();
      return res;
    } catch {
      return null;
    }
  }

  function bindKeyboardNavigationOnce(): void {
    if (keyListenerBound) return;
    keyListenerBound = true;
    dom.modelSwitcherPopover.addEventListener("keydown", (ev) => {
      if (!localState.modelSwitcherOpen) return;
      if (ev.key === "ArrowDown") {
        if (navButtons.length === 0) return;
        ev.preventDefault();
        setHighlight(highlightedIndex < 0 ? 0 : (highlightedIndex + 1) % navButtons.length);
        return;
      }
      if (ev.key === "ArrowUp") {
        if (navButtons.length === 0) return;
        ev.preventDefault();
        setHighlight(
          highlightedIndex < 0 ? navButtons.length - 1 : (highlightedIndex - 1 + navButtons.length) % navButtons.length,
        );
        return;
      }
      if (ev.key === "Enter") {
        const activeEl = document.activeElement as { tagName?: string } | null;
        if (
          activeEl &&
          activeEl.tagName === "BUTTON" &&
          activeEl !== (dom.btnComposerAi as unknown) &&
          dom.modelSwitcherPopover.contains(activeEl as unknown as Node)
        ) {
          return;
        }
        const target =
          (highlightedIndex >= 0 ? navButtons[highlightedIndex] : undefined) ??
          (localState.modelSwitcherSearch.trim() ? navButtons[0] : undefined);
        if (target) {
          ev.preventDefault();
          target.click();
        }
        return;
      }
      if (ev.key === "ArrowRight" && viewMode === "home" && !localState.modelSwitcherSearch.trim()) {
        const target = highlightedIndex >= 0 ? navButtons[highlightedIndex] : undefined;
        if (target?.dataset.switcherAction === "all-models") {
          ev.preventDefault();
          viewMode = "all";
          highlightedIndex = -1;
          renderModelSwitcherList();
        }
        return;
      }
      if (ev.key === "ArrowLeft" && viewMode === "all" && !localState.modelSwitcherSearch.trim()) {
        if (document.activeElement === dom.inpSwitcherSearch && (dom.inpSwitcherSearch.selectionStart ?? 0) > 0) {
          return;
        }
        ev.preventDefault();
        viewMode = "home";
        highlightedIndex = -1;
        renderModelSwitcherList();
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

  function openModelSwitcher(): void {
    bindKeyboardNavigationOnce();
    localState.modelSwitcherOpen = true;
    localState.modelSwitcherSearch = "";
    viewMode = "home";
    highlightedIndex = -1;
    dom.inpSwitcherSearch.value = "";
    syncStaticPopoverLabels();
    recordActiveToRecent();
    dom.modelSwitcherPopover.classList.remove("hidden");
    dom.btnComposerAi.classList.add("open");
    dom.btnComposerAi.setAttribute("aria-expanded", "true");
    renderModelSwitcherList();
    positionPopover();
    dom.inpSwitcherSearch.focus();
    if (typeof window !== "undefined") {
      window.addEventListener("resize", handleWindowResize);
    }

    if (!localState.codexStatus && settingsState.aiSettings.codex.enabled) {
      void desktop
        .probeCodexStatus()
        .then((st) => {
          localState.codexStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
    if (!localState.claudeStatus && typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop
        .probeClaudeCodeStatus()
        .then((st) => {
          localState.claudeStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
    if (!localState.antigravityStatus && typeof desktop.probeAcpAgentStatus === "function") {
      void desktop
        .probeAcpAgentStatus({ agentId: "antigravity" })
        .then((st) => {
          localState.antigravityStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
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

  async function persistQuickSwitch(
    nextSettings: AiSettings,
    recentRecord: {
      engine: AiEngineMode;
      providerId: string;
      presetId?: ByokPresetId;
      modelId: string;
      displayName: string;
      effort?: string;
    },
    toastTarget: string,
  ): Promise<void> {
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      recordActiveToRecent(recentRecord);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      syncTriggerPill();
      shell.showToast(t("ms.switchedToast", { target: toastTarget }));
    } catch (err) {
      shell.showToast(t("ms.switchFailedToast", { error: err instanceof Error ? err.message : String(err) }));
    }
  }

  async function quickSwitchCustomLlmModel(
    custom: CustomProviderConfig,
    modelId: string,
    modelName: string,
    overrideEffort?: string,
  ): Promise<void> {
    const prevProfiles: Record<string, ByokProviderProfile> = {
      ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
    };
    const currentKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
    prevProfiles[currentKey] = {
      ...prevProfiles[currentKey],
      modelId: settingsState.aiSettings.byok.modelId,
      ...(settingsState.aiSettings.byok.baseUrl ? { baseUrl: settingsState.aiSettings.byok.baseUrl } : {}),
      ...(settingsState.aiSettings.byok.apiProtocol ? { apiProtocol: settingsState.aiSettings.byok.apiProtocol } : {}),
      ...(settingsState.aiSettings.byok.thinkingLevel ? { thinkingLevel: settingsState.aiSettings.byok.thinkingLevel } : {}),
    };

    const savedCustomProfile = prevProfiles[custom.id];
    const recentMatch = findRecentModelEntry(recentEntries, {
      engine: "pi-byok",
      providerId: custom.id,
      modelId,
    });
    const catalogItem = localState.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === modelId) ?? null;
    const supported = resolveSupportedEffortsForTarget({
      engine: "pi-byok",
      providerId: custom.id,
      presetId: "custom-openai",
      modelId,
      apiProtocol: custom.llmProtocol,
      byokCatalogItem: catalogItem,
    });
    const rawCandidate =
      overrideEffort !== undefined
        ? overrideEffort
        : recentMatch?.effort ??
          (settingsState.aiSettings.byok.providerId === custom.id
            ? settingsState.aiSettings.byok.thinkingLevel ?? savedCustomProfile?.thinkingLevel
            : savedCustomProfile?.thinkingLevel);
    const resolvedThinking = sanitizeEffortForModel(rawCandidate, supported) as ByokThinkingLevel | undefined;

    prevProfiles[custom.id] = {
      ...prevProfiles[custom.id],
      modelId,
      baseUrl: custom.baseUrl,
      apiProtocol: custom.llmProtocol,
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
    };

    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "pi-byok",
      byok: {
        presetId: "custom-openai",
        providerId: custom.id,
        modelId,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
        ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        providerProfiles: prevProfiles,
      },
    };
    await persistQuickSwitch(
      nextSettings,
      {
        engine: "pi-byok",
        providerId: custom.id,
        presetId: "custom-openai",
        modelId,
        displayName: modelName,
        ...(resolvedThinking ? { effort: resolvedThinking } : {}),
      },
      `${custom.displayName} · ${modelName}`,
    );
  }

  async function quickSwitchCodexModel(
    modelId: string,
    label: string,
    overrideEffort?: string,
  ): Promise<void> {
    const recentMatch = findRecentModelEntry(recentEntries, {
      engine: "codex-cli",
      providerId: "codex-cli",
      modelId,
    });
    const supported = resolveSupportedEffortsForTarget({
      engine: "codex-cli",
      modelId,
      codexStatus: localState.codexStatus,
    });
    const rawCandidate =
      overrideEffort !== undefined ? overrideEffort : recentMatch?.effort ?? settingsState.aiSettings.codex.reasoningEffort;
    const resolvedEffort = sanitizeEffortForModel(rawCandidate, supported);
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "codex-cli",
      codex: {
        ...settingsState.aiSettings.codex,
        enabled: true,
        modelId,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : { reasoningEffort: undefined }),
      },
    };
    await persistQuickSwitch(
      nextSettings,
      {
        engine: "codex-cli",
        providerId: "codex-cli",
        modelId,
        displayName: label,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      },
      `Codex · ${label}`,
    );
  }

  async function quickSwitchClaudeCodeModel(
    modelId: string,
    label: string,
    overrideEffort?: string,
  ): Promise<void> {
    const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
    const recentMatch = findRecentModelEntry(recentEntries, {
      engine: "claude-code",
      providerId: "claude-code",
      modelId,
    });
    const supported = resolveSupportedEffortsForTarget({
      engine: "claude-code",
      modelId,
    });
    const rawCandidate = overrideEffort !== undefined ? overrideEffort : recentMatch?.effort ?? prevClaude.effort;
    const resolvedEffort = sanitizeEffortForModel(rawCandidate, supported) as ClaudeCodeEffort | undefined;
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "claude-code",
      claudeCode: {
        ...prevClaude,
        enabled: true,
        modelId,
        ...(resolvedEffort ? { effort: resolvedEffort } : { effort: undefined }),
      },
    };
    await persistQuickSwitch(
      nextSettings,
      {
        engine: "claude-code",
        providerId: "claude-code",
        modelId,
        displayName: label,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      },
      `Claude Code · ${label}`,
    );
  }

  async function quickSwitchAntigravityModel(
    modelId: string,
    label: string,
    overrideEffort?: string,
  ): Promise<void> {
    const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
    const prevAg = getAntigravitySettingsFrom(settingsState.aiSettings);
    const recentMatch = findRecentModelEntry(recentEntries, {
      engine: "acp-cli",
      providerId: "antigravity-cli",
      modelId,
    });
    const supported = resolveSupportedEffortsForTarget({
      engine: "acp-cli",
      modelId,
      antigravityStatus: localState.antigravityStatus,
    });
    const rawCandidate = overrideEffort !== undefined ? overrideEffort : recentMatch?.effort ?? prevAg.effort;
    const keepEffort = sanitizeEffortForModel(rawCandidate, supported);
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "acp-cli",
      acp: {
        activeAgentId: "antigravity",
        agents: {
          ...(prevAcp.agents ?? {}),
          antigravity: {
            ...prevAg,
            enabled: true,
            modelId,
            ...(keepEffort ? { effort: keepEffort } : { effort: undefined }),
          },
        },
      },
    };
    await persistQuickSwitch(
      nextSettings,
      {
        engine: "acp-cli",
        providerId: "antigravity-cli",
        modelId,
        displayName: label,
        ...(keepEffort ? { effort: keepEffort } : {}),
      },
      `Antigravity · ${label}`,
    );
  }

  async function quickSwitchByokModel(
    preset: ByokPresetDefinition,
    model: ByokModelCatalogItem,
    overrideEffort?: string,
  ): Promise<void> {
    const prevProfiles: Record<string, ByokProviderProfile> = {
      ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
    };
    const currentProfileKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
    prevProfiles[currentProfileKey] = {
      ...prevProfiles[currentProfileKey],
      modelId: settingsState.aiSettings.byok.modelId,
      ...(settingsState.aiSettings.byok.baseUrl ? { baseUrl: settingsState.aiSettings.byok.baseUrl } : {}),
      ...(settingsState.aiSettings.byok.apiProtocol ? { apiProtocol: settingsState.aiSettings.byok.apiProtocol } : {}),
      ...(settingsState.aiSettings.byok.thinkingLevel ? { thinkingLevel: settingsState.aiSettings.byok.thinkingLevel } : {}),
    };

    const targetProfile = resolveByokProfileForPreset(settingsState.aiSettings, localState.byokPresets, preset.id);
    const resolvedBaseUrl = preset.id === "custom-openai" ? targetProfile.baseUrl : "";
    const resolvedProtocol =
      (preset.id === "custom-openai" && targetProfile.apiProtocol ? targetProfile.apiProtocol : undefined) ??
      preset.defaultApiProtocol;
    const isSameActivePreset =
      preset.id === settingsState.aiSettings.byok.presetId &&
      preset.providerId === settingsState.aiSettings.byok.providerId;
    const recentMatch = findRecentModelEntry(recentEntries, {
      engine: "pi-byok",
      providerId: preset.providerId,
      modelId: model.id,
    });
    const supported = resolveSupportedEffortsForTarget({
      engine: "pi-byok",
      presetId: preset.id,
      providerId: preset.providerId,
      modelId: model.id,
      apiProtocol: resolvedProtocol,
      byokCatalogItem: model,
    });
    const rawCandidate =
      overrideEffort !== undefined
        ? overrideEffort
        : recentMatch?.effort ??
          (isSameActivePreset
            ? settingsState.aiSettings.byok.thinkingLevel ?? (targetProfile.thinkingLevel || undefined)
            : targetProfile.thinkingLevel || undefined);
    const resolvedThinking = sanitizeEffortForModel(rawCandidate, supported) as ByokThinkingLevel | undefined;

    prevProfiles[preset.id] = {
      ...prevProfiles[preset.id],
      modelId: model.id,
      ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
      ...(resolvedProtocol ? { apiProtocol: resolvedProtocol } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
    };

    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "pi-byok",
      byok: {
        presetId: preset.id,
        providerId: preset.providerId,
        modelId: model.id,
        ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
        apiProtocol: resolvedProtocol,
        ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        providerProfiles: prevProfiles,
      },
    };
    await persistQuickSwitch(
      nextSettings,
      {
        engine: "pi-byok",
        providerId: preset.providerId,
        presetId: preset.id,
        modelId: model.id,
        displayName: model.name,
        ...(resolvedThinking ? { effort: resolvedThinking } : {}),
      },
      `${preset.displayName} · ${model.name}`,
    );
  }

  function renderModelSwitcherSpeedPills(): void {
    const isCodex = settingsState.aiSettings.activeEngine === "codex-cli";
    dom.modelSwitcherSpeedRow.classList.toggle("hidden", !isCodex);
    if (!isCodex) return;

    const current = settingsState.aiSettings.codex.serviceTier ?? "";
    const activeModelId = settingsState.aiSettings.codex.modelId ?? "";
    const probedModel = localState.codexStatus?.models.find((m) => m.id === activeModelId);
    const knownTiers = probedModel?.serviceTiers ?? [];
    const supportsTier = (tierId: string): boolean =>
      !tierId || knownTiers.length === 0 || knownTiers.some((tier) => tier.id === tierId);

    const speedOptions: Array<{ value: string; label: string; title: string }> = [
      { value: "", label: t("ms.speedNormal"), title: t("ms.speedNormalTitle") },
      { value: "priority", label: "Fast", title: t("ms.speedFastTitle") },
      { value: "ultrafast", label: "Ultra Fast", title: t("ms.speedUltraTitle") },
    ];
    dom.modelSwitcherSpeedPills.replaceChildren();
    for (const opt of speedOptions) {
      const supported = supportsTier(opt.value);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "radio";
      btn.className = "switcher-thinking-pill";
      const active = current === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.dataset.speedValue = opt.value;
      btn.disabled = !supported && !active;
      btn.title = supported ? opt.title : t("ms.speedUnsupportedTitle", { model: activeModelId || t("ms.defaultModel"), tier: opt.label });
      btn.textContent = opt.label;
      btn.addEventListener("click", async () => {
        if (current === opt.value) return;
        const nextSettings: AiSettings = {
          ...settingsState.aiSettings,
          codex: {
            ...settingsState.aiSettings.codex,
            ...(opt.value ? { serviceTier: opt.value } : { serviceTier: undefined }),
          },
        };
        try {
          settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
          renderModelSwitcherSpeedPills();
          shell.showToast(t("ms.speedUpdatedToast", { label: opt.label }));
        } catch (err) {
          shell.showToast(t("ms.speedFailedToast", { error: err instanceof Error ? err.message : String(err) }));
        }
      });
      dom.modelSwitcherSpeedPills.appendChild(btn);
    }
  }

  function renderModelSwitcherThinkingPills(): void {
    const locale = readDocumentLocale();
    const engine = settingsState.aiSettings.activeEngine;
    const isCodex = engine === "codex-cli";
    const isClaude = engine === "claude-code";
    const isAcp = engine === "acp-cli";
    const effortSpec = resolveActiveModelEffortSpec({
      aiSettings: settingsState.aiSettings,
      codexStatus: localState.codexStatus,
      antigravityStatus: localState.antigravityStatus,
      byokModelsByPreset: localState.byokModelsByPreset,
      customLlmModelsById: localState.customLlmModelsById,
    });

    const thinkingRow = dom.modelSwitcherPopover.querySelector<HTMLElement>("#model-switcher-thinking-row");
    const controlsContainer = dom.modelSwitcherPopover.querySelector<HTMLElement>("#model-switcher-foot");

    dom.modelSwitcherThinkingPills.replaceChildren();
    if (thinkingRow) {
      thinkingRow.classList.toggle("hidden", !effortSpec.supported);
    }

    if (effortSpec.supported) {
      for (const level of effortSpec.levels) {
        const label = formatCompactEffortLabel(level, locale);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "radio";
        btn.className = "switcher-thinking-pill";
        const active = effortSpec.current === level;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        btn.dataset.thinkingValue = level;
        btn.textContent = label;
        btn.addEventListener("click", async () => {
          if (effortSpec.current === level) return;
          let nextSettings: AiSettings;
          if (isCodex) {
            nextSettings = {
              ...settingsState.aiSettings,
              codex: {
                ...settingsState.aiSettings.codex,
                reasoningEffort: level,
              },
            };
          } else if (isClaude) {
            const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
            nextSettings = {
              ...settingsState.aiSettings,
              claudeCode: {
                ...prevClaude,
                effort: level as ClaudeCodeEffort,
              },
            };
          } else if (isAcp) {
            const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
            const prevAg = getAntigravitySettingsFrom(settingsState.aiSettings);
            nextSettings = {
              ...settingsState.aiSettings,
              acp: {
                activeAgentId: prevAcp.activeAgentId || "antigravity",
                agents: {
                  ...(prevAcp.agents ?? {}),
                  antigravity: {
                    ...prevAg,
                    effort: level,
                  },
                },
              },
            };
          } else {
            const profileKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
            const prevProfiles: Record<string, ByokProviderProfile> = {
              ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
            };
            prevProfiles[profileKey] = {
              ...prevProfiles[profileKey],
              modelId: settingsState.aiSettings.byok.modelId,
              thinkingLevel: level as ByokThinkingLevel,
            };
            nextSettings = {
              ...settingsState.aiSettings,
              byok: {
                ...settingsState.aiSettings.byok,
                thinkingLevel: level as ByokThinkingLevel,
                providerProfiles: prevProfiles,
              },
            };
          }
          try {
            settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
            recordActiveToRecent();
            callbacks.updateAiFooterChrome();
            syncTriggerPill();
            renderModelSwitcherList();
            shell.showToast(t("ms.thinkingUpdatedToast", { label }));
          } catch (err) {
            shell.showToast(t("ms.thinkingFailedToast", { error: err instanceof Error ? err.message : String(err) }));
          }
        });
        dom.modelSwitcherThinkingPills.appendChild(btn);
      }
    }

    renderModelSwitcherSpeedPills();

    if (controlsContainer) {
      const hasAnyControlRow = effortSpec.supported || isCodex;
      controlsContainer.classList.toggle("hidden", !hasAnyControlRow);
    }
  }

  function collectAllProviderGroups(query: string): {
    groups: ProviderGroup[];
    candidateByKey: Map<string, CatalogCandidate>;
  } {
    const q = query.trim().toLowerCase();
    const groups: ProviderGroup[] = [];
    const candidateByKey = new Map<string, CatalogCandidate>();

    const register = (item: CatalogCandidate) => {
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
      const allItems: CatalogCandidate[] = agModels.map((m, idx) => ({
        engine: "acp-cli",
        providerId: "antigravity-cli",
        providerLabel: "Antigravity CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "antigravity",
        active:
          settingsState.aiSettings.activeEngine === "acp-cli" &&
          Boolean(agSettings.enabled) &&
          (agSettings.modelId === m.id || (!agSettings.modelId && idx === 0)),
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
      settingsState.aiSettings.codex.enabled ||
      Boolean(localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn);
    if (showCodex) {
      const codexModels = [...(localState.codexStatus?.models ?? [])];
      const currentCodexId = settingsState.aiSettings.codex.modelId ?? "";
      if (currentCodexId && !codexModels.some((m) => m.id === currentCodexId)) {
        codexModels.unshift({ id: currentCodexId, displayName: currentCodexId, reasoningEfforts: [], serviceTiers: [] });
      }
      if (codexModels.length === 0) {
        codexModels.push({ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: [], serviceTiers: [] });
      }
      const allItems: CatalogCandidate[] = codexModels.map((m, idx) => ({
        engine: "codex-cli",
        providerId: "codex-cli",
        providerLabel: "Codex CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "codex",
        active:
          settingsState.aiSettings.activeEngine === "codex-cli" &&
          settingsState.aiSettings.codex.enabled &&
          (settingsState.aiSettings.codex.modelId === m.id || (!settingsState.aiSettings.codex.modelId && idx === 0)),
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
      const allItems: CatalogCandidate[] = claudeModels.map((m, idx) => ({
        engine: "claude-code",
        providerId: "claude-code",
        providerLabel: "Claude Code CLI",
        modelId: m.id,
        displayName: m.displayName,
        vendor: "claude",
        active:
          settingsState.aiSettings.activeEngine === "claude-code" &&
          Boolean(settingsState.aiSettings.claudeCode?.enabled) &&
          (settingsState.aiSettings.claudeCode?.modelId === m.id ||
            (!settingsState.aiSettings.claudeCode?.modelId && idx === 0)),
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
        addModel(settingsState.aiSettings.byok.modelId);
      }
      for (const id of custom.llmModels ?? []) addModel(id);
      for (const m of discovered?.models ?? []) addModel(m.id, m.name);
      if (modelList.length === 0) continue;

      const allItems: CatalogCandidate[] = modelList.map((m) => ({
        engine: "pi-byok",
        providerId: custom.id,
        presetId: "custom-openai",
        providerLabel: custom.displayName,
        modelId: m.id,
        displayName: m.name,
        vendor: "custom",
        active:
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === custom.id &&
          settingsState.aiSettings.byok.modelId === m.id,
        onSelect: (eff) => quickSwitchCustomLlmModel(custom, m.id, m.name, eff),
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
    btn.role = "menuitemradio";
    btn.className = "model-switcher-item";
    btn.classList.toggle("active", candidate.active);
    btn.setAttribute("aria-checked", String(candidate.active));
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
    btn.addEventListener("click", onClick);
    const navIdx = navButtons.length;
    navButtons.push(btn);
    btn.addEventListener("mouseenter", () => {
      if (highlightedIndex !== navIdx) setHighlight(navIdx);
    });
    return btn;
  }

  function renderModelSwitcherList(): void {
    const locale = readDocumentLocale();
    syncStaticPopoverLabels();
    renderModelSwitcherThinkingPills();

    const q = localState.modelSwitcherSearch.trim();
    const showingAllOrSearch = viewMode === "all" || q.length > 0;
    dom.btnSwitcherRefresh.classList.toggle("is-compact-hidden", !showingAllOrSearch);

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
          const supportedEfforts = resolveSupportedEffortsForTarget({
            engine: candidate.engine,
            modelId: candidate.modelId,
            ...(candidate.presetId ? { presetId: candidate.presetId } : {}),
            providerId: candidate.providerId,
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
            onClick: () => void candidate.onSelect(validRememberedEffort ?? ""),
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
          positionPopover();
          dom.inpSwitcherSearch.focus();
        });
        const allIdx = navButtons.length;
        navButtons.push(allModelsBtn);
        allModelsBtn.addEventListener("mouseenter", () => {
          if (highlightedIndex !== allIdx) setHighlight(allIdx);
        });
        dom.modelSwitcherList.appendChild(allModelsBtn);
        return;
      }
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
        positionPopover();
        dom.inpSwitcherSearch.focus();
      });
      backBar.appendChild(backBtn);
      dom.modelSwitcherList.appendChild(backBar);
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
    if (settingsState.aiSettings.codex.enabled) {
      void desktop
        .probeCodexStatus({ forceRefresh: true })
        .then((st) => {
          localState.codexStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
    if (typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop
        .probeClaudeCodeStatus({ forceRefresh: true })
        .then((st) => {
          localState.claudeStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
    if (typeof desktop.probeAcpAgentStatus === "function") {
      void desktop
        .probeAcpAgentStatus({ agentId: "antigravity", forceRefresh: true })
        .then((st) => {
          localState.antigravityStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          callbacks.updateAiFooterChrome();
          syncTriggerPill();
        })
        .catch(() => {});
    }
    shell.showToast(t("ms.refreshingToast"));
  }

  // Bidirectional sync observers: react immediately whenever Settings modal or i18n updates state
  if (typeof MutationObserver !== "undefined") {
    if (dom.composerModeLabel) {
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

    if (typeof document !== "undefined" && document.documentElement) {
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
