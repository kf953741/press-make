import {
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AiSettings,
  type ByokPresetId,
  type ByokProviderProfile,
  type ByokThinkingLevel,
  type ClaudeCodeEffort,
  type CustomProviderConfig,
} from "@pressmake/protocol";
import {
  resolveByokProfileForPreset,
  resolveByokProfileStorageKey,
  type ProviderCapabilityFilter,
} from "../ai-config.js";
import type {
  ByokModelCatalogItem,
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
} from "../types.js";
import {
  getAntigravitySettingsFrom,
  getAntigravitySupportedEffortsFrom,
  getConnectedCustomLlmProvidersFrom,
} from "./agent-persistence.js";
import {
  FALLBACK_ANTIGRAVITY_MODELS,
  FALLBACK_CLAUDE_CODE_MODELS,
  THINKING_SHORT_LABELS,
  type LegacySettingsModalTarget,
  type SettingsLocalState,
  type SettingsModalContext,
} from "./types.js";

export interface ModelSwitcherCallbacks {
  getFallbackCatalogForPreset(presetId: ByokPresetId): ByokModelDiscoveryResult;
  loadByokModelsForPreset(
    presetId: ByokPresetId,
    opts?: { forceRefresh?: boolean; silent?: boolean },
  ): Promise<ByokModelDiscoveryResult | null>;
  refreshMediaCapabilities(): Promise<void>;
  updateAiFooterChrome(): void;
  openAiSettingsModal(
    preferredTarget?: LegacySettingsModalTarget,
    preferredByokPreset?: ByokPresetId,
    opts?: {
      providerFilter?: ProviderCapabilityFilter;
      expandProviderId?: string;
    },
  ): Promise<void>;
}

export function createModelSwitcherController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: ModelSwitcherCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { settings: settingsState } = state;

  function closeModelSwitcher(): void {
    if (!localState.modelSwitcherOpen) return;
    localState.modelSwitcherOpen = false;
    dom.modelSwitcherPopover.classList.add("hidden");
    dom.btnComposerAi.classList.remove("open");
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
      return res;
    } catch {
      return null;
    }
  }

  function openModelSwitcher(): void {
    localState.modelSwitcherOpen = true;
    localState.modelSwitcherSearch = "";
    dom.inpSwitcherSearch.value = "";
    dom.modelSwitcherPopover.classList.remove("hidden");
    dom.btnComposerAi.classList.add("open");
    renderModelSwitcherList();
    dom.inpSwitcherSearch.focus();
    if (!localState.codexStatus && settingsState.aiSettings.codex.enabled) {
      void desktop.probeCodexStatus().then((st) => {
        localState.codexStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
    }
    if (!localState.claudeStatus && typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop.probeClaudeCodeStatus().then((st) => {
        localState.claudeStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
    }
    if (!localState.antigravityStatus && typeof desktop.probeAcpAgentStatus === "function") {
      void desktop.probeAcpAgentStatus({ agentId: "antigravity" }).then((st) => {
        localState.antigravityStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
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

  async function quickSwitchCustomLlmModel(
    custom: CustomProviderConfig,
    modelId: string,
    modelName: string,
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
    const resolvedThinking =
      settingsState.aiSettings.byok.providerId === custom.id
        ? settingsState.aiSettings.byok.thinkingLevel ?? savedCustomProfile?.thinkingLevel
        : savedCustomProfile?.thinkingLevel;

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
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      shell.showToast(`已切换至 ${custom.displayName} · ${modelName}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchCodexModel(modelId: string, label: string): Promise<void> {
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "codex-cli",
      codex: {
        ...settingsState.aiSettings.codex,
        enabled: true,
        modelId,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      shell.showToast(`已切换至 本机 Codex · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchClaudeCodeModel(modelId: string, label: string): Promise<void> {
    const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "claude-code",
      claudeCode: {
        ...prevClaude,
        enabled: true,
        modelId,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      shell.showToast(`已切换至 Claude Code · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchAntigravityModel(modelId: string, label: string): Promise<void> {
    const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
    const prevAg = getAntigravitySettingsFrom(settingsState.aiSettings);
    const supportedEfforts = getAntigravitySupportedEffortsFrom(settingsState.aiSettings, localState, dom, modelId);
    const keepEffort =
      prevAg.effort && supportedEfforts.includes(prevAg.effort) ? prevAg.effort : undefined;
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
            effort: keepEffort,
          },
        },
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      shell.showToast(`已切换至 Antigravity · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchByokModel(
    preset: ByokPresetDefinition,
    model: ByokModelCatalogItem,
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
    const resolvedThinking = isSameActivePreset
      ? settingsState.aiSettings.byok.thinkingLevel ?? (targetProfile.thinkingLevel || undefined)
      : targetProfile.thinkingLevel || undefined;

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
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await callbacks.refreshMediaCapabilities();
      callbacks.updateAiFooterChrome();
      shell.showToast(`已切换至 ${preset.displayName} · ${model.name}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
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
      !tierId || knownTiers.length === 0 || knownTiers.some((t) => t.id === tierId);

    const speedOptions: Array<{ value: string; label: string; title: string }> = [
      { value: "", label: "普通", title: "标准速度（默认用量）" },
      { value: "priority", label: "Fast", title: "约 2x 响应速度（更高用量）" },
      { value: "ultrafast", label: "Ultra Fast", title: "极速响应（需当前模型支持）" },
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
      btn.title = supported ? opt.title : `${activeModelId || "当前模型"} 暂未声明支持 ${opt.label}`;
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
          renderModelSwitcherSpeedPills();
          shell.showToast(`Codex 速度已设为：${opt.label}`);
        } catch (err) {
          shell.showToast(`更新速度档位失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      dom.modelSwitcherSpeedPills.appendChild(btn);
    }
  }

  function renderModelSwitcherThinkingPills(): void {
    const engine = settingsState.aiSettings.activeEngine;
    const isCodex = engine === "codex-cli";
    const isClaude = engine === "claude-code";
    const isAcp = engine === "acp-cli";
    const agSettings = getAntigravitySettingsFrom(settingsState.aiSettings);
    const acpEfforts = isAcp ? getAntigravitySupportedEffortsFrom(settingsState.aiSettings, localState, dom, agSettings.modelId ?? "") : [];
    const current = isCodex
      ? settingsState.aiSettings.codex.reasoningEffort ?? ""
      : isClaude
        ? settingsState.aiSettings.claudeCode?.effort ?? ""
        : isAcp
          ? (agSettings.effort && acpEfforts.includes(agSettings.effort) ? agSettings.effort : "")
          : settingsState.aiSettings.byok.thinkingLevel ?? "";
    const options: Array<{ value: string; label: string }> = isCodex
      ? [
          { value: "", label: "自动" },
          { value: "low", label: "快速" },
          { value: "medium", label: "均衡" },
          { value: "high", label: "深度" },
          { value: "xhigh", label: "极限" },
          { value: "max", label: "极限" },
        ]
      : isClaude
        ? [
            { value: "", label: "自动" },
            { value: "low", label: "快速" },
            { value: "medium", label: "均衡" },
            { value: "high", label: "深度" },
            { value: "max", label: "极限" },
          ]
        : isAcp
          ? [
              { value: "", label: "自动" },
              ...acpEfforts.map((eff) => ({ value: eff, label: THINKING_SHORT_LABELS[eff] ?? eff })),
            ]
          : [
              { value: "", label: "自动" },
              { value: "off", label: "关闭" },
              { value: "low", label: "快速" },
              { value: "medium", label: "均衡" },
              { value: "high", label: "深度" },
              { value: "xhigh", label: "极限" },
            ];
    dom.modelSwitcherThinkingPills.innerHTML = "";
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "radio";
      btn.className = "switcher-thinking-pill";
      const active = current === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.dataset.thinkingValue = opt.value;
      btn.textContent = opt.label;
      btn.addEventListener("click", async () => {
        if (current === opt.value) return;
        let nextSettings: AiSettings;
        if (isCodex) {
          nextSettings = {
            ...settingsState.aiSettings,
            codex: {
              ...settingsState.aiSettings.codex,
              ...(opt.value ? { reasoningEffort: opt.value } : { reasoningEffort: undefined }),
            },
          };
        } else if (isClaude) {
          const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
          nextSettings = {
            ...settingsState.aiSettings,
            claudeCode: {
              ...prevClaude,
              ...(opt.value ? { effort: opt.value as ClaudeCodeEffort } : { effort: undefined }),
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
                  effort: opt.value || undefined,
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
            ...(opt.value
              ? { thinkingLevel: opt.value as ByokThinkingLevel }
              : { thinkingLevel: undefined }),
          };
          nextSettings = {
            ...settingsState.aiSettings,
            byok: {
              ...settingsState.aiSettings.byok,
              ...(opt.value
                ? { thinkingLevel: opt.value as ByokThinkingLevel }
                : { thinkingLevel: undefined }),
              providerProfiles: prevProfiles,
            },
          };
        }
        try {
          settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
          callbacks.updateAiFooterChrome();
          renderModelSwitcherThinkingPills();
          shell.showToast(`思考强度已设为：${opt.label}`);
        } catch (err) {
          shell.showToast(`更新思考强度失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      dom.modelSwitcherThinkingPills.appendChild(btn);
    }

    renderModelSwitcherSpeedPills();
  }

  function renderModelSwitcherList(): void {
    renderModelSwitcherThinkingPills();
    const q = localState.modelSwitcherSearch.trim().toLowerCase();
    dom.modelSwitcherList.innerHTML = "";
    let totalShown = 0;

    // 1. Local Codex CLI group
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
        codexModels.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [], serviceTiers: [] });
      }
      const matchingCodex = q
        ? codexModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "codex".includes(q),
          )
        : codexModels;
      if (matchingCodex.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Codex CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "本机";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingCodex.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "codex-cli" &&
            settingsState.aiSettings.codex.enabled &&
            (settingsState.aiSettings.codex.modelId === m.id || (!settingsState.aiSettings.codex.modelId && m === matchingCodex[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchCodexModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 2. Local Claude Code CLI group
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
      const matchingClaude = q
        ? claudeModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "claude".includes(q) ||
              "claude code".includes(q),
          )
        : claudeModels;
      if (matchingClaude.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Claude Code CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "本机";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingClaude.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "claude-code" &&
            Boolean(settingsState.aiSettings.claudeCode?.enabled) &&
            (settingsState.aiSettings.claudeCode?.modelId === m.id ||
              (!settingsState.aiSettings.claudeCode?.modelId && m === matchingClaude[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchClaudeCodeModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 2b. Local Antigravity CLI (ACP) group
    const agSettingsForSwitcher = getAntigravitySettingsFrom(settingsState.aiSettings);
    const showAntigravity =
      Boolean(agSettingsForSwitcher.enabled) ||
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
      const currentAgId = agSettingsForSwitcher.modelId ?? "";
      if (currentAgId && !agModels.some((m) => m.id === currentAgId)) {
        agModels.unshift({ id: currentAgId, displayName: currentAgId });
      }
      const matchingAg = q
        ? agModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "antigravity".includes(q) ||
              "agy".includes(q),
          )
        : agModels;
      if (matchingAg.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Antigravity CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "ACP";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingAg.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "acp-cli" &&
            Boolean(agSettingsForSwitcher.enabled) &&
            (agSettingsForSwitcher.modelId === m.id ||
              (!agSettingsForSwitcher.modelId && m === matchingAg[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchAntigravityModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 3. Configured & enabled BYOK providers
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
      const matching = q
        ? items.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              preset.displayName.toLowerCase().includes(q),
          )
        : items;
      if (matching.length === 0) continue;

      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const srcLabel = catalog.source === "live" ? "在线" : catalog.source === "builtin" ? "目录" : "推荐";
      const left = document.createElement("span");
      left.textContent = preset.displayName;
      const right = document.createElement("span");
      right.style.display = "inline-flex";
      right.style.alignItems = "center";
      right.style.gap = "5px";
      const keyBadge = document.createElement("span");
      keyBadge.className = "switcher-key-badge";
      keyBadge.textContent = "已存 Key";
      const countMeta = document.createElement("span");
      countMeta.textContent = `${srcLabel} · ${matching.length}`;
      right.append(keyBadge, countMeta);
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);

      for (const m of matching.slice(0, 30)) {
        const active =
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === preset.providerId &&
          settingsState.aiSettings.byok.presetId === preset.id &&
          settingsState.aiSettings.byok.modelId === m.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.name;
        main.appendChild(nameEl);
        if (m.name !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchByokModel(preset, m));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }

    // 3b. Connected Custom Providers with "llm" capability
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
      const items: Array<{ id: string; name: string }> = [];
      const seenIds = new Set<string>();
      const addModel = (id: string, name?: string) => {
        const trimmed = id.trim();
        if (!trimmed || seenIds.has(trimmed)) return;
        seenIds.add(trimmed);
        items.push({ id: trimmed, name: name?.trim() || trimmed });
      };
      if (settingsState.aiSettings.byok.providerId === custom.id && settingsState.aiSettings.byok.modelId) {
        addModel(settingsState.aiSettings.byok.modelId);
      }
      for (const id of custom.llmModels ?? []) {
        addModel(id);
      }
      for (const m of discovered?.models ?? []) {
        addModel(m.id, m.name);
      }
      if (items.length === 0) continue;

      const matching = q
        ? items.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              custom.displayName.toLowerCase().includes(q) ||
              custom.id.toLowerCase().includes(q),
          )
        : items;
      if (matching.length === 0) continue;

      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const left = document.createElement("span");
      left.textContent = custom.displayName;
      const right = document.createElement("span");
      right.style.display = "inline-flex";
      right.style.alignItems = "center";
      right.style.gap = "5px";
      const badge = document.createElement("span");
      badge.className = "switcher-key-badge";
      badge.textContent = localState.configuredProviders.includes(custom.id) ? "自定义 · 已存 Key" : "自定义 · 本机免 Key";
      const countMeta = document.createElement("span");
      countMeta.textContent = `${matching.length}`;
      right.append(badge, countMeta);
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);

      for (const m of matching.slice(0, 30)) {
        const active =
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === custom.id &&
          settingsState.aiSettings.byok.modelId === m.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.name;
        main.appendChild(nameEl);
        if (m.name !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchCustomLlmModel(custom, m.id, m.name));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }

    // 4. Unconfigured BYOK providers quick-jump
    const unconfiguredPresets = localState.byokPresets.filter(
      (p) =>
        !localState.configuredProviders.includes(p.providerId) &&
        (!q || p.displayName.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)),
    );
    if (unconfiguredPresets.length > 0 && (!q || totalShown === 0)) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      head.textContent = "连接更多服务商";
      dom.modelSwitcherList.appendChild(head);
      for (const preset of unconfiguredPresets) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "model-switcher-setup-row";
        const nameSpan = document.createElement("span");
        nameSpan.textContent = preset.displayName;
        const hintSpan = document.createElement("span");
        hintSpan.textContent = "去配置 →";
        row.append(nameSpan, hintSpan);
        row.addEventListener("click", () => {
          closeModelSwitcher();
          void callbacks.openAiSettingsModal("providers", undefined, { expandProviderId: preset.providerId });
        });
        dom.modelSwitcherList.appendChild(row);
      }
    }

    if (totalShown === 0 && unconfiguredPresets.length === 0) {
      const empty = document.createElement("div");
      empty.className = "model-switcher-empty";
      empty.textContent = q ? "未找到匹配的模型" : "尚未配置可用模型，点击右上角「设置」添加";
      dom.modelSwitcherList.appendChild(empty);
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
      void desktop.probeCodexStatus({ forceRefresh: true }).then((st) => {
        localState.codexStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
    }
    if (typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop.probeClaudeCodeStatus({ forceRefresh: true }).then((st) => {
        localState.claudeStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
    }
    if (typeof desktop.probeAcpAgentStatus === "function") {
      void desktop.probeAcpAgentStatus({ agentId: "antigravity", forceRefresh: true }).then((st) => {
        localState.antigravityStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        callbacks.updateAiFooterChrome();
      }).catch(() => {});
    }
    shell.showToast("正在刷新在线与本机模型列表…");
  }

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
  };
}
