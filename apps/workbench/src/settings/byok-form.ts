import type {
  AiEngineMode,
  ByokApiProtocol,
  ByokPresetId,
  ByokThinkingLevel,
} from "@pressmake/protocol";
import { resolveByokProfileForPreset } from "../ai-config.js";
import { resolveByokModelEfforts, sanitizeEffortForModel } from "../model-switcher/effort-catalog.js";
import type { ByokModelCatalogItem, ByokModelDiscoveryResult } from "../types.js";
import { hasConfiguredByokProviderFrom } from "./agent-persistence.js";
import {
  BYOK_KEY_GUIDES,
  type SettingsLocalState,
  type SettingsModalContext,
} from "./types.js";

export function formatContextBadge(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 2 || Math.abs(m - Math.round(m)) < 0.08 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

export interface ByokFormCallbacks {
  isAiReady(): boolean;
  triggerImmediateAgentAutosave(opts?: {
    overrideActiveEngine?: AiEngineMode;
    promoteSelectedByok?: boolean;
    refreshCaps?: boolean;
    toast?: string;
  }): void;
  renderModelSwitcherList(): void;
  updateAiFooterChrome(): void;
  syncAgentDetailHeader(): void;
  updateSettingsFooterButton(): void;
  updateSettingsNavBadges(): void;
  refreshMediaCapabilities(): Promise<void>;
}

export function createByokFormController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: ByokFormCallbacks,
) {
  const { dom, desktop, state } = context;
  const { settings: settingsState } = state;
  const modelRequests = new Map<ByokPresetId, number>();

  function getFallbackCatalogForPreset(presetId: ByokPresetId): ByokModelDiscoveryResult {
    const preset = localState.byokPresets.find((p) => p.id === presetId) ?? localState.byokPresets[0];
    const models: ByokModelCatalogItem[] = (preset?.suggestedModels ?? []).map((id) => ({
      id,
      name: id,
      providerId: preset?.providerId ?? presetId,
      source: "preset",
      recommended: true,
    }));
    return {
      presetId,
      providerId: preset?.providerId ?? presetId,
      source: "preset",
      models,
      fetchedAt: "",
    };
  }

  function syncByokFeedbackVisibility(): void {
    const hasTest = dom.byokTestStatus.textContent?.trim().length ?? 0;
    const hasWarn = dom.byokModelsWarning.textContent?.trim().length ?? 0;
    dom.byokFeedbackLine.classList.toggle("hidden", hasTest === 0 && hasWarn === 0);
  }

  function syncByokSelectedSummary(presetId: ByokPresetId): void {
    const selectedId = dom.inpByokModel.value.trim();
    const catalog = localState.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
    const found = catalog.models.find((m) => m.id === selectedId);
    const preset = localState.byokPresets.find((item) => item.id === presetId);
    const protocol = (presetId === "custom-openai" ? dom.selByokProtocol.value as ByokApiProtocol : undefined) ||
      preset?.defaultApiProtocol;
    const levels = resolveByokModelEfforts(selectedId, {
      ...(protocol ? { protocol } : {}),
      catalogItem: found ?? null,
    });
    const select = dom.selByokThinking;
    if (select?.options) {
      const selectedEffort = sanitizeEffortForModel(select.value, levels);
      for (const option of select.options) {
        option.disabled = Boolean(option.value) && !levels.some((level) => level === option.value);
      }
      select.value = selectedEffort ?? "";
    }
    dom.byokSelectedModelName.textContent = found?.name ?? (selectedId || "未选择");
    dom.byokSelectedModelId.textContent =
      selectedId && found && found.name !== selectedId ? selectedId : selectedId ? "" : "";
    if (selectedId && (!found || found.name !== selectedId)) {
      dom.byokSelectedModelId.textContent = selectedId;
    }
  }

  function renderByokModelPicker(presetId: ByokPresetId): void {
    const catalog = localState.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
    const loading = localState.byokModelsLoadingPreset === presetId;
    const selectedId = dom.inpByokModel.value.trim();
    const query = localState.byokModelSearch.trim();
    const qLower = query.toLowerCase();

    if (loading) {
      dom.byokModelsSource.textContent = "正在拉取模型…";
      dom.byokModelsSource.classList.remove("saved");
    } else if (catalog.source === "live") {
      dom.byokModelsSource.textContent = `在线同步 · ${catalog.models.length} 个模型`;
      dom.byokModelsSource.classList.add("saved");
    } else if (catalog.source === "builtin") {
      dom.byokModelsSource.textContent = `内置目录 · ${catalog.models.length} 个模型`;
      dom.byokModelsSource.classList.remove("saved");
    } else {
      dom.byokModelsSource.textContent = `预设推荐 · ${catalog.models.length} 个`;
      dom.byokModelsSource.classList.remove("saved");
    }
    dom.btnByokRefreshModels.disabled = loading;
    dom.byokModelsWarning.textContent = catalog.warning ?? "";
    syncByokFeedbackVisibility();
    syncByokSelectedSummary(presetId);

    const listItems: ByokModelCatalogItem[] = [...catalog.models];
    if (selectedId && !listItems.some((m) => m.id === selectedId)) {
      listItems.unshift({
        id: selectedId,
        name: selectedId,
        providerId: catalog.providerId,
        source: "preset",
      });
    }

    const filtered = qLower
      ? listItems.filter(
          (m) => m.id.toLowerCase().includes(qLower) || m.name.toLowerCase().includes(qLower),
        )
      : listItems;

    dom.byokModelList.innerHTML = "";
    const capped = filtered.slice(0, 150);

    for (const model of capped) {
      const isSelected = model.id === selectedId;
      const isCustomPinned = !catalog.models.some((m) => m.id === model.id);
      const row = document.createElement("button");
      row.type = "button";
      row.role = "option";
      row.className = "byok-model-row";
      row.classList.toggle("selected", isSelected);
      row.setAttribute("aria-selected", String(isSelected));
      row.dataset.modelId = model.id;

      const main = document.createElement("div");
      main.className = "byok-model-row-main";
      const top = document.createElement("div");
      top.className = "byok-model-row-top";
      const nameSpan = document.createElement("span");
      nameSpan.className = "byok-model-row-name";
      nameSpan.textContent = model.name;
      top.appendChild(nameSpan);
      if (model.recommended) {
        const rec = document.createElement("span");
        rec.className = "byok-model-pill rec";
        rec.textContent = "推荐";
        top.appendChild(rec);
      } else if (isCustomPinned) {
        const cust = document.createElement("span");
        cust.className = "byok-model-pill custom";
        cust.textContent = "自定义";
        top.appendChild(cust);
      }
      main.appendChild(top);
      if (model.name !== model.id) {
        const idSpan = document.createElement("span");
        idSpan.className = "byok-model-row-id";
        idSpan.textContent = model.id;
        main.appendChild(idSpan);
      }

      const meta = document.createElement("div");
      meta.className = "byok-model-row-meta";
      const ctx = formatContextBadge(model.contextWindow);
      if (ctx) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = ctx;
        meta.appendChild(p);
      }
      if (model.reasoning) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = "思考";
        meta.appendChild(p);
      }
      if (model.supportsImages) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = "视觉";
        meta.appendChild(p);
      }
      const check = document.createElement("span");
      check.className = "byok-model-check";
      check.textContent = isSelected ? "✓" : "";
      meta.appendChild(check);

      row.append(main, meta);
      row.addEventListener("click", () => {
        dom.inpByokModel.value = model.id;
        dom.byokTestStatus.textContent = "";
        renderByokModelPicker(presetId);
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const pid = preset?.providerId ?? presetId;
        const configured = hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, pid);
        const shouldPromote = configured && (settingsState.aiSettings.activeEngine === "pi-byok" || !callbacks.isAiReady());
        callbacks.triggerImmediateAgentAutosave({
          ...(configured && !callbacks.isAiReady() ? { overrideActiveEngine: "pi-byok", refreshCaps: true } : {}),
          promoteSelectedByok: shouldPromote,
        });
      });
      dom.byokModelList.appendChild(row);
    }

    // Allow 1-click custom model ID entry whenever user's search query isn't an exact match
    if (query && !listItems.some((m) => m.id.toLowerCase() === qLower)) {
      const customRow = document.createElement("button");
      customRow.type = "button";
      customRow.className = "byok-model-row custom-entry";
      const main = document.createElement("div");
      main.className = "byok-model-row-main";
      const nameSpan = document.createElement("span");
      nameSpan.className = "byok-model-row-name";
      nameSpan.textContent = `使用自定义模型 ID：「${query}」`;
      const idSpan = document.createElement("span");
      idSpan.className = "byok-model-row-id";
      idSpan.textContent = "列表未收录的预览版或私有中转模型也可直接使用";
      main.append(nameSpan, idSpan);
      customRow.appendChild(main);
      customRow.addEventListener("click", () => {
        dom.inpByokModel.value = query;
        localState.byokModelSearch = "";
        dom.inpByokModelSearch.value = "";
        dom.byokTestStatus.textContent = "";
        renderByokModelPicker(presetId);
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const pid = preset?.providerId ?? presetId;
        const configured = hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, pid);
        const shouldPromote = configured && (settingsState.aiSettings.activeEngine === "pi-byok" || !callbacks.isAiReady());
        callbacks.triggerImmediateAgentAutosave({
          ...(configured && !callbacks.isAiReady() ? { overrideActiveEngine: "pi-byok", refreshCaps: true } : {}),
          promoteSelectedByok: shouldPromote,
        });
      });
      dom.byokModelList.appendChild(customRow);
    } else if (capped.length === 0) {
      const empty = document.createElement("div");
      empty.className = "byok-model-empty";
      empty.textContent = loading ? "正在从服务商拉取模型列表…" : "暂无匹配模型";
      dom.byokModelList.appendChild(empty);
    } else if (filtered.length > capped.length) {
      const more = document.createElement("div");
      more.className = "byok-model-empty";
      more.textContent = `仅展示前 ${capped.length} 个（共 ${filtered.length} 个），请输入关键词快速筛选`;
      dom.byokModelList.appendChild(more);
    }
  }

  async function loadByokModelsForPreset(
    presetId: ByokPresetId,
    opts?: { forceRefresh?: boolean; silent?: boolean },
  ): Promise<ByokModelDiscoveryResult | null> {
    if (typeof desktop.listByokModels !== "function") {
      return null;
    }
    const preset = localState.byokPresets.find((p) => p.id === presetId);
    const isCustom = presetId === "custom-openai";
    const seq = ++localState.byokModelLoadSeq;
    modelRequests.set(presetId, seq);
    const useForm = dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId;
    const profile = resolveByokProfileForPreset(settingsState.aiSettings, localState.byokPresets, presetId);
    const url = isCustom ? (useForm ? dom.inpByokBaseUrl.value.trim() : profile.baseUrl) : "";
    const protocol = (isCustom ? (useForm ? dom.selByokProtocol.value as ByokApiProtocol : profile.apiProtocol) : "") ||
      preset?.defaultApiProtocol;
    if (!opts?.silent) {
      localState.byokModelsLoadingPreset = presetId;
      if (dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
    }
    try {
      const res = await desktop.listByokModels({
        presetId,
        ...(preset ? { providerId: preset.providerId } : {}),
        ...(url ? { baseUrl: url } : {}),
        ...(protocol ? { apiProtocol: protocol } : {}),
        ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
      });
      if (modelRequests.get(presetId) !== seq) return null;
      localState.byokModelsByPreset.set(presetId, res);
      if (seq === localState.byokModelLoadSeq && localState.byokModelsLoadingPreset === presetId) {
        localState.byokModelsLoadingPreset = null;
      }
      if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
      if (localState.modelSwitcherOpen) {
        callbacks.renderModelSwitcherList();
      }
      callbacks.updateAiFooterChrome();
      return res;
    } catch {
      if (seq === localState.byokModelLoadSeq && localState.byokModelsLoadingPreset === presetId) {
        localState.byokModelsLoadingPreset = null;
      }
      if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
      return null;
    }
  }

  function snapshotCurrentByokProfileDraft(): void {
    const curId = dom.selByokPreset.value as ByokPresetId;
    if (!curId) return;
    const isCustom = curId === "custom-openai";
    const modelId = dom.inpByokModel.value.trim();
    const baseUrl = isCustom ? dom.inpByokBaseUrl.value.trim() : "";
    const apiProtocol = isCustom ? (dom.selByokProtocol.value as ByokApiProtocol | "") : "";
    const thinkingLevel = dom.selByokThinking.value as ByokThinkingLevel | "";
    localState.byokProfileDrafts[curId] = {
      ...(modelId ? { modelId } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiProtocol ? { apiProtocol } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
  }

  function renderByokProviderCards(selectedId: ByokPresetId): void {
    dom.byokProviderGrid.innerHTML = "";
    for (const preset of localState.byokPresets) {
      const hasKey = localState.configuredProviders.includes(preset.providerId);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "byok-provider-card";
      card.dataset.presetId = preset.id;
      card.classList.toggle("selected", preset.id === selectedId);
      const nameEl = document.createElement("span");
      nameEl.className = "byok-provider-name";
      nameEl.textContent = preset.displayName;
      const statusEl = document.createElement("span");
      statusEl.className = hasKey ? "byok-provider-status saved" : "byok-provider-status";
      statusEl.textContent = hasKey ? "已存 Key" : "未配置";
      card.append(nameEl, statusEl);
      card.addEventListener("click", () => {
        if (dom.selByokPreset.value === preset.id) return;
        snapshotCurrentByokProfileDraft();
        dom.selByokPreset.value = preset.id;
        dom.inpByokSecret.value = "";
        dom.byokTestStatus.textContent = "";
        localState.byokModelSearch = "";
        dom.inpByokModelSearch.value = "";
        renderByokPresetFields(preset.id, false);
        void loadByokModelsForPreset(preset.id, { forceRefresh: false });
        if (
          hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, preset.providerId) &&
          settingsState.aiSettings.activeEngine === "pi-byok"
        ) {
          callbacks.triggerImmediateAgentAutosave({ promoteSelectedByok: true, refreshCaps: true });
        }
      });
      dom.byokProviderGrid.appendChild(card);
    }
  }

  function renderByokPresetFields(presetId: ByokPresetId, keepExistingValues = false): void {
    const preset = localState.byokPresets.find((p) => p.id === presetId) ?? localState.byokPresets[0];
    if (!preset) return;
    if (!keepExistingValues) {
      const profile = resolveByokProfileForPreset(
        settingsState.aiSettings,
        localState.byokPresets,
        preset.id,
        localState.byokProfileDrafts,
      );
      dom.inpByokModel.value = profile.modelId;
      dom.inpByokBaseUrl.value = preset.id === "custom-openai" ? profile.baseUrl : "";
      dom.selByokProtocol.value = preset.id === "custom-openai" ? profile.apiProtocol : "";
      dom.selByokThinking.value = profile.thinkingLevel;
    }
    const isCustom = preset.id === "custom-openai";
    dom.byokCustomEndpointBox.classList.toggle("hidden", !isCustom);
    dom.inpByokBaseUrl.placeholder = preset.defaultBaseUrl || "https://your-endpoint.example/v1";

    renderByokProviderCards(preset.id);
    renderByokModelPicker(preset.id);

    const hasKey = localState.configuredProviders.includes(preset.providerId);
    dom.byokSecretSectionTitle.textContent = `2. ${preset.displayName} API Key`;
    dom.byokKeyBadge.textContent = hasKey ? "已存 Key（加密）" : "未保存";
    dom.byokKeyBadge.classList.toggle("saved", hasKey);
    dom.btnByokDeleteKey.classList.toggle("hidden", !hasKey);
    dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
    dom.inpByokSecret.placeholder = hasKey
      ? "已独立加密保存（如需更换，粘贴新 Key 后点右侧保存覆盖）"
      : `粘贴 ${preset.displayName} API Key，点右侧保存并自动拉取全部模型…`;
    dom.byokKeyGuide.textContent = BYOK_KEY_GUIDES[preset.id] ?? "";
    callbacks.syncAgentDetailHeader();
    callbacks.updateSettingsFooterButton();
    callbacks.updateSettingsNavBadges();
  }

  async function persistPendingByokSecretIfPresent(providerId: string): Promise<boolean> {
    const pendingSecret = dom.inpByokSecret.value.trim();
    if (!pendingSecret) return false;
    const res = await desktop.setProviderSecret({ providerId, secret: pendingSecret });
    localState.configuredProviders = res.configuredProviders;
    dom.inpByokSecret.value = "";
    dom.btnByokSaveFetch.classList.add("hidden");
    renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
    await callbacks.refreshMediaCapabilities();
    callbacks.updateAiFooterChrome();
    return true;
  }

  return {
    getFallbackCatalogForPreset,
    loadByokModelsForPreset,
    persistPendingByokSecretIfPresent,
    renderByokModelPicker,
    renderByokPresetFields,
    renderByokProviderCards,
    snapshotCurrentByokProfileDraft,
    syncByokFeedbackVisibility,
    syncByokSelectedSummary,
  };
}
