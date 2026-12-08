import {
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AcpDiscoveryStatus,
  type AiEngineMode,
  type AiSettings,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type CapabilityModelOption,
  type ClaudeCodeDiscoveryStatus,
  type CodexDiscoveryStatus,
  type ImageAdapterProtocol,
  type MediaCapabilitiesStatus,
  type MediaModelRef,
  type Model3dAdapterProtocol,
  type MusicAdapterProtocol,
  type ProviderCapability,
  type ProviderCatalogEntry,
  type SfxAdapterProtocol,
  type SpeechAdapterProtocol,
} from "@pressmake/protocol";
import {
  applyMediaDefaultChange,
  audioProviderUrlError,
  decodeMediaModelRef,
  encodeMediaModelRef,
  filterProvidersCatalog,
  isLoopbackBaseUrl,
  parseModelIdList,
  PROVIDER_CAPABILITY_LABELS,
  removeCustomProviderFromSettings,
  slugifyProviderId,
  validateCustomProviderDraft,
  type MediaDefaultCapabilityKey,
  type ProviderCapabilityFilter,
} from "./ai-config.js";
import type { WorkbenchAppContext } from "./app-context.js";
import type { ByokModelDiscoveryResult, ByokPresetDefinition } from "./types.js";

interface ProviderConnections {
  readonly byokPresets: readonly ByokPresetDefinition[];
  readonly codexStatus: CodexDiscoveryStatus | null;
  readonly claudeStatus: ClaudeCodeDiscoveryStatus | null;
  readonly antigravityStatus: AcpDiscoveryStatus | null;
  configuredProviders: string[];
  readonly customLlmModelsById: Map<string, ByokModelDiscoveryResult>;
}

interface ProviderPanelActions {
  getActiveConversationModelSummary(): string;
  getEffectiveMediaCapabilities(): MediaCapabilitiesStatus;
  openAgentTab(engine?: AiEngineMode): void;
  probeAntigravitySettings(forceRefresh?: boolean): Promise<void>;
  probeClaudeCodeSettings(forceRefresh?: boolean): Promise<void>;
  probeCodexSettings(forceRefresh?: boolean): Promise<void>;
  refreshMediaCapabilities(): Promise<void>;
  renderByokPresetFields(presetId: ByokPresetId, keepExistingValues?: boolean): void;
  updateAiFooterChrome(): void;
  updateSettingsNavBadges(): void;
}

export function createProvidersPanel(
  context: Pick<WorkbenchAppContext, "assets" | "desktop" | "dom" | "shell" | "state">,
  connections: ProviderConnections,
  actions: ProviderPanelActions,
) {
  const { desktop, dom, shell, state } = context;
  const settingsState = state.settings;
  const {
    getActiveConversationModelSummary,
    getEffectiveMediaCapabilities,
    openAgentTab,
    probeAntigravitySettings,
    probeClaudeCodeSettings,
    probeCodexSettings,
    refreshMediaCapabilities,
    renderByokPresetFields,
    updateAiFooterChrome,
    updateSettingsNavBadges,
  } = actions;

  const localState = {
    providerFilter: "all" as ProviderCapabilityFilter,
    connectedOnly: false,
    providerSearch: "",
    expandedProviderId: null as string | null,
    providerAddOpen: false,
    customProvIdManuallyEdited: false,
    providerTestStatusById: new Map<string, string>(),
    providerTestStateById: new Map<string, "untested" | "ok" | "fail">(),
  };

  function resolveProviderBrandKey(providerId: string): string {
    switch (providerId) {
      case "voxa3d":
        return "voxa3d";
      case "tripo":
        return "tripo";
      case "meshy":
        return "meshy";
      case "pressmake-procedural-3d":
        return "procedural3d";
      case "google":
        return "google";
      case "openai":
        return "openai";
      case "anthropic":
        return "anthropic";
      case "deepseek":
        return "deepseek";
      case "openrouter":
        return "openrouter";
      case "elevenlabs":
        return "elevenlabs";
      case "minimax":
        return "minimax";
      case "fal":
        return "fal";
      case "codex-cli":
        return "codex";
      case "claude-code":
        return "claude";
      case "antigravity-cli":
        return "antigravity";
      case "pressmake-procedural":
        return "procedural-audio";
      default:
        return "custom";
    }
  }

  let providerBrandGradSeq = 0;

  function createProviderBrandMark(providerId: string): HTMLDivElement {
    const brand = resolveProviderBrandKey(providerId);
    const box = document.createElement("div");
    box.className = "brand-mark-bare";
    box.dataset.brand = brand;
    box.setAttribute("aria-hidden", "true");
    switch (brand) {
      case "voxa3d":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true"><rect x="0.5" y="0.5" width="21" height="21" rx="5.5" fill="#2563EB"/><path d="M6.2 6.3h2.45L11 13.15 13.35 6.3h2.45l-3.65 9.8h-2.3L6.2 6.3Z" fill="#FFFFFF"/></svg>';
        break;
      case "antigravity": {
        const gid = `pm-prov-ag-a-${++providerBrandGradSeq}`;
        const gid2 = `pm-prov-ag-b-${providerBrandGradSeq}`;
        box.innerHTML =
          `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><defs><linearGradient id="${gid}" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#34A853"/><stop offset="34%" stop-color="#06B6D4"/><stop offset="68%" stop-color="#4285F4"/><stop offset="100%" stop-color="#A855F7"/></linearGradient><linearGradient id="${gid2}" x1="8" y1="15" x2="16.5" y2="16.5" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FBBC05"/><stop offset="100%" stop-color="#EA4335"/></linearGradient></defs><path d="M5.2 19.6L10.95 4.4c.42-1.08 1.68-1.08 2.1 0l5.75 15.2c.24.64-.46 1.18-1.02.8-2.2-1.5-4.08-2.25-5.78-2.25s-3.58.75-5.78 2.25c-.56.38-1.26-.16-1.02-.8Z" stroke="url(#${gid})" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.6 15.2c2.1-1.15 4.7-1.15 6.8 0" stroke="url(#${gid2})" stroke-width="2.1" stroke-linecap="round"/></svg>`;
        break;
      }
      case "codex":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true"><rect x="0.5" y="0.5" width="21" height="21" rx="5.5" fill="#4F46E5"/><path d="M6.2 8.2l3.3 2.8-3.3 2.8" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M11.6 13.8h4.2" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round"/></svg>';
        break;
      case "claude":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7M8.3 3.2l7.4 17.6M20.8 8.3L3.2 15.7" stroke="#D97757" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="2.2" fill="#D97757"/></svg>';
        break;
      case "google":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M21.8 12.23c0-.72-.06-1.42-.18-2.09H12v3.96h5.5a4.7 4.7 0 0 1-2.04 3.08v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.51Z" fill="#4285F4"/><path d="M12 22.2c2.76 0 5.07-.91 6.76-2.46l-3.3-2.56c-.91.61-2.08.98-3.46.98-2.66 0-4.92-1.8-5.72-4.21H2.87v2.64A10.2 10.2 0 0 0 12 22.2Z" fill="#34A853"/><path d="M6.28 13.95A6.12 6.12 0 0 1 5.96 12c0-.68.12-1.33.32-1.95V7.41H2.87A10.2 10.2 0 0 0 1.8 12c0 1.65.4 3.21 1.07 4.59l3.41-2.64Z" fill="#FBBC05"/><path d="M12 5.84c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 2.78 14.75 1.8 12 1.8A10.2 10.2 0 0 0 2.87 7.41l3.41 2.64C7.08 7.64 9.34 5.84 12 5.84Z" fill="#EA4335"/></svg>';
        break;
      case "deepseek":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M19.8 10.2c-.8-3.5-4.1-5.8-7.9-5.4-3.1.3-5.6 2.5-6.4 5.4-.4 1.3-.4 2.7.1 4-1.3-.3-2.2-1.1-2.9-2.2-.3-.5-1.1-.2-1 .4.4 2.2 1.8 3.9 3.8 4.7 1.6 1.5 3.9 2.3 6.5 2.1 4.4-.3 7.8-3.4 8.2-7.3.1-.6-.1-1.2-.4-1.7Zm-9.9 2.3a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4Zm5.2 2.4c-1.4.8-3.1.9-4.5.3-.5-.2-.2-1 .3-.8 1.1.4 2.5.4 3.6-.3.5-.3 1 .5.6.8Z" fill="#4D6BFE"/><path d="M17.2 6.8c.9-.9 2.2-1.3 3.5-1.1-.4 1.2-1.3 2.1-2.5 2.6" fill="#4D6BFE"/></svg>';
        break;
      case "tripo":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.8L20.5 7.7v8.6L12 21.2 3.5 16.3V7.7L12 2.8Z" stroke="#F59E0B" stroke-width="1.9" stroke-linejoin="round"/><path d="M7.5 9.2h9M12 9.2v8.2" stroke="#F59E0B" stroke-width="2.1" stroke-linecap="round"/></svg>';
        break;
      case "meshy":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><polygon points="12 2.6 20.4 7.4 20.4 16.6 12 21.4 3.6 16.6 3.6 7.4" stroke="#84CC16" stroke-width="1.9" stroke-linejoin="round"/><path d="M3.6 7.4L12 12l8.4-4.6M12 12v9.4M12 2.6L7.8 14.2M12 2.6l4.2 11.6" stroke="#84CC16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        break;
      case "openai":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2a4.2 4.2 0 0 1 3.9 2.6 4.2 4.2 0 0 1 4.4 2.8 4.2 4.2 0 0 1-.8 4.8 4.2 4.2 0 0 1-1.6 4.9 4.2 4.2 0 0 1-4.8.7A4.2 4.2 0 0 1 8.1 18.2a4.2 4.2 0 0 1-4.4-2.8 4.2 4.2 0 0 1 .8-4.8A4.2 4.2 0 0 1 6.1 5.7 4.2 4.2 0 0 1 12 3.2Z"/><polygon points="12 8.4 15.1 10.2 15.1 13.8 12 15.6 8.9 13.8 8.9 10.2"/><path d="M12 8.4V4.5M15.1 10.2l3.4-1.9M15.1 13.8l3.4 1.9M12 15.6v3.9M8.9 13.8l-3.4 1.9M8.9 10.2L5.5 8.3"/></svg>';
        break;
      case "anthropic":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9.1 5.2h2.35l4.95 13.6h-2.3l-1.15-3.35H7.6L6.45 18.8H4.2L9.1 5.2Zm-.85 8.2h4.05L10.28 7.6 8.25 13.4Z"/><path d="M14.35 5.2h2.25l4.2 13.6h-2.25L14.35 5.2Z"/></svg>';
        break;
      case "minimax":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#EC4899" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 16V8l4 5 4-6 4 6 4-5v8"/></svg>';
        break;
      case "fal":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#6366F1" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 14v-4M9 17V7M13 19V5M17 16V8M21 13v-2"/></svg>';
        break;
      case "elevenlabs":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7.5" y="4.5" width="3.2" height="15" rx="1"/><rect x="13.3" y="4.5" width="3.2" height="15" rx="1"/></svg>';
        break;
      case "openrouter":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.5" cy="12" r="2.2"/><circle cx="18.5" cy="6.5" r="2.2"/><circle cx="18.5" cy="17.5" r="2.2"/><path d="M7.6 11.1l8.7-3.7M7.6 12.9l8.7 3.7"/></svg>';
        break;
      case "procedural3d":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.8L20 7.4v9.2L12 21.2 4 16.6V7.4L12 2.8z"/><path d="M12 12l8-4.6M12 12v9.2M12 12L4 7.4"/></svg>';
        break;
      case "procedural-audio":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" aria-hidden="true"><path d="M4 12v0M8 8v8M12 5v14M16 9v6M20 12v0"/></svg>';
        break;
      default:
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="6.5" rx="2"/><rect x="4" y="13.5" width="16" height="6.5" rx="2"/><circle cx="8" cy="7.25" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="16.75" r="1" fill="currentColor" stroke="none"/></svg>';
        break;
    }
    return box;
  }

  function formatProviderDisplayTitle(provider: ProviderCatalogEntry): string {
    if (provider.id === "voxa3d") return "Voxa3D";
    if (provider.id === "anthropic") return "Anthropic Claude";
    return provider.displayName;
  }

  function isProviderReferencedAsDefault(providerId: string): boolean {
    const defaults = settingsState.aiSettings.mediaDefaults;
    if (!defaults) return false;
    return (
      defaults.model3d?.providerId === providerId ||
      defaults.image?.providerId === providerId ||
      defaults.speech?.providerId === providerId ||
      defaults.sfx?.providerId === providerId ||
      defaults.music?.providerId === providerId
    );
  }

  function formatProviderConciseDesc(provider: ProviderCatalogEntry): string {
    switch (provider.id) {
      case "voxa3d":
        return "高精 PBR 模型 · MCP 服务";
      case "tripo":
        return "文生 / 图生游戏就绪 3D 资产";
      case "meshy":
        return "文本 / 图片转 PBR 贴图模型";
      case "openai":
        return "GPT 对话、生图与语音合成";
      case "google":
        return "Gemini 对话、原生生图与多音色配音";
      case "anthropic":
        return "Claude 编程与游戏创作模型";
      case "deepseek":
        return "高性价比代码与逻辑推理模型";
      case "openrouter":
        return "统一聚合多家对话与生图模型";
      case "elevenlabs":
        return "高保真游戏配音、音效与配乐";
      case "minimax":
        return "中文 / 英文配音与原创背景音乐";
      case "fal":
        return "文字生成游戏音效和背景音乐";
      case "codex-cli":
      case "claude-code":
      case "antigravity-cli":
        return "本机已登录订阅 · 免 API Key";
      case "pressmake-procedural":
        return "免 Key · 免费离线合成音效与配乐";
      default:
        return provider.description;
    }
  }

  async function persistMediaDefaultChange(
    capability: MediaDefaultCapabilityKey,
    ref: MediaModelRef | null,
  ): Promise<void> {
    const nextSettings = applyMediaDefaultChange(settingsState.aiSettings, capability, ref);
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      shell.showToast(ref ? `已更新默认模型：${ref.modelId}` : "已切换为自动选择默认模型");
    } catch (err) {
      shell.showToast(`保存默认模型失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      renderProvidersPanel();
    }
  }

  function formatCapabilityModelLabel(m: CapabilityModelOption): string {
    if (m.providerId === "voxa3d") {
      const voxaModeNames: Record<string, string> = {
        textured: "高精 PBR 贴图",
        mesh: "精细白模网格",
        lowpoly_textured: "低模 PBR 贴图",
        lowpoly: "轻量低模网格",
      };
      const prettyMode = voxaModeNames[m.modelId];
      if (prettyMode) return `Voxa3D · ${prettyMode}`;
      return `Voxa3D · ${m.displayName}`;
    }
    if (m.displayName === m.providerName || m.displayName.startsWith(m.providerName)) {
      return m.displayName;
    }
    if (m.providerId === "pressmake-procedural") {
      return m.displayName;
    }
    return `${m.providerName} · ${m.displayName}`;
  }

  function appendCapabilityDefaultSelectRow(
    container: HTMLElement,
    opts: {
      label: string;
      capability: MediaDefaultCapabilityKey;
      models: readonly CapabilityModelOption[];
      resolvedDefault: CapabilityModelOption | null;
      configuredRef: MediaModelRef | null | undefined;
      providers?: readonly ProviderCatalogEntry[];
      fallbackAutoLabel?: string;
    },
  ): void {
    const row = document.createElement("div");
    row.className = "settings-group-row provider-default-row";

    const labelEl = document.createElement("span");
    labelEl.className = "provider-default-label";
    labelEl.textContent = opts.label;

    const ctrl = document.createElement("div");
    ctrl.className = "provider-default-control";

    const configuredProvider = opts.configuredRef
      ? opts.providers?.find((p) => p.id === opts.configuredRef?.providerId)
      : undefined;
    const configuredDisabled = Boolean(configuredProvider && configuredProvider.connected && !configuredProvider.enabled);

    const hasBuiltinAuto = Boolean(opts.fallbackAutoLabel);
    if (opts.models.length === 0 && !hasBuiltinAuto) {
      const empty = document.createElement("span");
      empty.className = configuredDisabled ? "provider-default-state is-warn" : "provider-default-empty";
      empty.textContent = configuredDisabled ? "默认服务已停用" : "先连接对应服务商";
      ctrl.appendChild(empty);
    } else {
      if (configuredDisabled) {
        const warnBadge = document.createElement("span");
        warnBadge.className = "provider-default-state is-warn";
        warnBadge.textContent = "默认服务已停用";
        ctrl.appendChild(warnBadge);
      }
      const wrap = document.createElement("div");
      wrap.className = "settings-inline-select-wrap";

      const sel = document.createElement("select");
      sel.className = "settings-inline-select provider-default-select";
      sel.dataset.defaultCapability = opts.capability;

      const autoOpt = document.createElement("option");
      autoOpt.value = "";
      const autoName = opts.resolvedDefault
        ? formatCapabilityModelLabel(opts.resolvedDefault)
        : opts.fallbackAutoLabel ?? "自动";
      autoOpt.textContent = opts.resolvedDefault ? autoName : `自动 · ${autoName}`;
      sel.appendChild(autoOpt);

      // Group options cleanly by provider
      const byProvider = new Map<string, { name: string; items: CapabilityModelOption[] }>();
      for (const m of opts.models) {
        let bucket = byProvider.get(m.providerId);
        if (!bucket) {
          bucket = { name: m.providerId === "voxa3d" ? "Voxa3D" : m.providerName, items: [] };
          byProvider.set(m.providerId, bucket);
        }
        bucket.items.push(m);
      }
      if (byProvider.size <= 1) {
        for (const m of opts.models) {
          const opt = document.createElement("option");
          opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
          opt.textContent = formatCapabilityModelLabel(m);
          sel.appendChild(opt);
        }
      } else {
        for (const bucket of byProvider.values()) {
          const group = document.createElement("optgroup");
          group.label = bucket.name;
          for (const m of bucket.items) {
            const opt = document.createElement("option");
            opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
            opt.textContent = formatCapabilityModelLabel(m);
            group.appendChild(opt);
          }
          sel.appendChild(group);
        }
      }

      const encodedConfigured = encodeMediaModelRef(opts.configuredRef);
      const hasMatch = Boolean(
        encodedConfigured &&
          opts.models.some(
            (m) =>
              m.providerId === opts.configuredRef?.providerId &&
              m.modelId === opts.configuredRef?.modelId,
          ),
      );
      sel.value = hasMatch ? encodedConfigured : "";
      sel.addEventListener("change", () => {
        void persistMediaDefaultChange(opts.capability, decodeMediaModelRef(sel.value));
      });
      wrap.appendChild(sel);
      ctrl.appendChild(wrap);
    }

    row.append(labelEl, ctrl);
    container.appendChild(row);
  }

  function renderDefaultModelsCard(caps: MediaCapabilitiesStatus): void {
    dom.providerDefaultsRows.innerHTML = "";
    const configured = settingsState.aiSettings.mediaDefaults ?? caps.configuredDefaults ?? {};
    const filter = localState.connectedOnly ? "all" : localState.providerFilter;

    // 1. 3D model default row (first-class 3D capability — row #1!)
    if (filter === "all" || filter === "model3d") {
      appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
        label: "3D 模型",
        capability: "model3d",
        models: caps.availableModels.model3d,
        resolvedDefault: caps.resolvedDefaults.model3d,
        configuredRef: configured.model3d,
        providers: caps.providers,
        fallbackAutoLabel: "内置程序化 3D",
      });
    }

    // 2. Image generation default row
    if (filter === "all" || filter === "image") {
      appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
        label: "图片生成",
        capability: "image",
        models: caps.availableModels.image,
        resolvedDefault: caps.resolvedDefaults.image,
        configuredRef: configured.image,
        providers: caps.providers,
      });
    }

    // 3. Audio defaults: 配音 (TTS) / 音效 / 配乐
    if (filter === "all" || filter === "audio") {
      appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
        label: "配音 (TTS)",
        capability: "speech",
        models: caps.availableModels.speech,
        resolvedDefault: caps.resolvedDefaults.speech,
        configuredRef: configured.speech,
        providers: caps.providers,
      });
      appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
        label: "音效",
        capability: "sfx",
        models: caps.availableModels.sfx,
        resolvedDefault: caps.resolvedDefaults.sfx,
        configuredRef: configured.sfx,
        providers: caps.providers,
        fallbackAutoLabel: "内置程序化音频",
      });
      appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
        label: "配乐",
        capability: "music",
        models: caps.availableModels.music,
        resolvedDefault: caps.resolvedDefaults.music,
        configuredRef: configured.music,
        providers: caps.providers,
        fallbackAutoLabel: "内置程序化音频",
      });
    }

    // 4. Conversation model row (shown under 语言 tab -> jumps directly to Agent tab)
    if (filter === "llm") {
      const chatRow = document.createElement("div");
      chatRow.className = "settings-group-row provider-default-row";
      const chatLabel = document.createElement("span");
      chatLabel.className = "provider-default-label";
      chatLabel.textContent = "对话模型";
      const chatCtrl = document.createElement("div");
      chatCtrl.className = "provider-default-control";
      const chatBtn = document.createElement("button");
      chatBtn.type = "button";
      chatBtn.id = "btn-default-chat-jump";
      chatBtn.className = "provider-default-chat-btn";
      const chatSummary = document.createElement("span");
      chatSummary.className = "provider-default-chat-summary";
      chatSummary.textContent = getActiveConversationModelSummary();
      const chatChevron = document.createElement("span");
      chatChevron.className = "provider-default-chat-chevron";
      chatChevron.setAttribute("aria-hidden", "true");
      chatChevron.textContent = "›";
      chatBtn.append(chatSummary, chatChevron);
      chatBtn.addEventListener("click", () => {
        openAgentTab();
      });
      chatCtrl.appendChild(chatBtn);
      chatRow.append(chatLabel, chatCtrl);
      dom.providerDefaultsRows.appendChild(chatRow);
    }
  }

  async function handleToggleProviderEnabled(
    provider: ProviderCatalogEntry,
    nextEnabled: boolean,
  ): Promise<void> {
    if (provider.id === "codex-cli") {
      const nextSettings: AiSettings = {
        ...settingsState.aiSettings,
        codex: { ...settingsState.aiSettings.codex, enabled: nextEnabled },
      };
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      dom.chkCodexEnabled.checked = nextEnabled;
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      shell.showToast(nextEnabled ? "已启用本机 Codex CLI" : "已停用本机 Codex CLI");
      return;
    }
    if (provider.id === "claude-code") {
      const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
      const nextSettings: AiSettings = {
        ...settingsState.aiSettings,
        claudeCode: { ...prevClaude, enabled: nextEnabled },
      };
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      dom.chkClaudeEnabled.checked = nextEnabled;
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      shell.showToast(nextEnabled ? "已启用本机 Claude Code CLI" : "已停用本机 Claude Code CLI");
      return;
    }
    if (provider.id === "antigravity-cli") {
      const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
      const prevAg = prevAcp.agents?.antigravity ?? { ...DEFAULT_ACP_AGENT_SETTINGS };
      const nextSettings: AiSettings = {
        ...settingsState.aiSettings,
        acp: {
          activeAgentId: prevAcp.activeAgentId || "antigravity",
          agents: {
            ...(prevAcp.agents ?? {}),
            antigravity: { ...prevAg, enabled: nextEnabled },
          },
        },
      };
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      dom.chkAntigravityEnabled.checked = nextEnabled;
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      shell.showToast(nextEnabled ? "已启用本机 Antigravity CLI" : "已停用本机 Antigravity CLI");
      return;
    }
    if (!provider.builtIn) {
      const nextCustom = (settingsState.aiSettings.customProviders ?? []).map((c) =>
        c.id === provider.id ? { ...c, enabled: nextEnabled } : c,
      );
      const nextSettings: AiSettings = {
        ...settingsState.aiSettings,
        customProviders: nextCustom,
      };
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      if (nextEnabled && !provider.connected) {
        localState.expandedProviderId = provider.id;
        renderProvidersPanel();
        shell.showToast(`请为「${provider.displayName}」填写 API Key 或本地地址`);
      } else {
        shell.showToast(`${nextEnabled ? "已启用" : "已停用"} ${provider.displayName}`);
      }
      return;
    }

    // Built-in cloud BYOK or local-builtin override
    const prevProviders: Record<string, BuiltinProviderOverride> = {
      ...(settingsState.aiSettings.providers ?? {}),
    };
    prevProviders[provider.id] = {
      ...prevProviders[provider.id],
      enabled: nextEnabled,
    };
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      providers: prevProviders,
    };
    settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
    await refreshMediaCapabilities();
    if (nextEnabled && provider.requiresSecret && !provider.hasSecret) {
      localState.expandedProviderId = provider.id;
      shell.showToast(`请展开配置为「${provider.displayName}」填写 API Key`);
    } else {
      shell.showToast(`${nextEnabled ? "已启用" : "已停用"} ${provider.displayName}`);
    }
    renderProvidersPanel();
    context.assets.renderAssetsPanel();
    updateAiFooterChrome();
  }

  function buildProviderConfigDrawer(provider: ProviderCatalogEntry): HTMLElement {
    const drawer = document.createElement("div");
    drawer.className = "provider-config-drawer";

    if (provider.kind === "local-builtin") {
      const note = document.createElement("p");
      note.className = "agent-muted";
      note.textContent =
        "Press Make 内置零依赖程序化音频合成器（procedural-sfx / procedural-bgm），离线即开即用。如需外部音效或音乐模型，连接对应服务商后可在上方「默认模型」切换。";
      drawer.appendChild(note);
      return drawer;
    }

    if (provider.kind === "local-cli") {
      const isCodex = provider.id === "codex-cli";
      const isClaude = provider.id === "claude-code";
      const isAntigravity = provider.id === "antigravity-cli";
      const statusRow = document.createElement("div");
      statusRow.className = "codex-status-row";
      const statusTitle = document.createElement("strong");
      const statusDetail = document.createElement("p");
      statusDetail.className = "agent-muted";

      if (isCodex) {
        const st = connections.codexStatus;
        statusTitle.textContent = !st
          ? "等待检测本机 Codex CLI"
          : st.found && st.compatible && st.signedIn
            ? `已就绪 · Codex ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`
            : st.found
              ? `已检测到 Codex ${st.version ?? ""}（未登录或版本不兼容）`
              : "未检测到本机 Codex CLI";
        statusDetail.textContent =
          st?.diagnostic ?? (st?.binaryPath ? `路径：${st.binaryPath}` : "复用本机已登录的 Codex CLI，免 API Key。");
      } else if (isClaude) {
        const st = connections.claudeStatus;
        statusTitle.textContent = !st
          ? "等待检测本机 Claude Code CLI"
          : st.found && st.compatible && st.signedIn
            ? `已就绪 · Claude Code ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`
            : st.found
              ? `已检测到 Claude Code ${st.version ?? ""}（未登录或版本不兼容）`
              : "未检测到本机 Claude Code CLI";
        statusDetail.textContent =
          st?.diagnostic ?? (st?.binaryPath ? `路径：${st.binaryPath}` : "复用本机已登录的 Claude Code CLI，免 API Key。");
      } else if (isAntigravity) {
        const st = connections.antigravityStatus;
        statusTitle.textContent = !st
          ? "等待检测本机 Antigravity CLI"
          : st.found && st.compatible && st.signedIn
            ? `已就绪 · Antigravity ${st.version ?? ""}${st.tierName ? ` (${st.tierName})` : ""}`
            : st.found
              ? `已检测到 Antigravity ${st.version ?? ""}（未登录或协议不兼容）`
              : "未检测到本机 Antigravity CLI";
        statusDetail.textContent =
          st?.diagnostic ?? (st?.binaryPath ? `路径：${st.binaryPath}` : "复用本机已登录的 Google Antigravity CLI（ACP），免 API Key。");
      } else {
        statusTitle.textContent = provider.displayName;
        statusDetail.textContent = provider.description;
      }

      const recheckBtn = document.createElement("button");
      recheckBtn.type = "button";
      recheckBtn.className = "outline-btn";
      recheckBtn.textContent = "重新检测";
      recheckBtn.addEventListener("click", async () => {
        recheckBtn.disabled = true;
        recheckBtn.textContent = "检测中…";
        try {
          if (isCodex) {
            await probeCodexSettings(true);
          } else if (isClaude) {
            await probeClaudeCodeSettings(true);
          } else if (isAntigravity) {
            await probeAntigravitySettings(true);
          }
          await refreshMediaCapabilities();
        } finally {
          renderProvidersPanel();
        }
      });
      statusRow.append(statusTitle, recheckBtn);
      drawer.append(statusRow, statusDetail);

      const binLabel = document.createElement("label");
      binLabel.className = "field-label";
      binLabel.setAttribute("data-dev-only", "true");
      const binSpan = document.createElement("span");
      binSpan.textContent = `自定义 ${provider.displayName} 可执行路径（留空自动发现）`;
      const binInput = document.createElement("input");
      binInput.className = "text-field";
      binInput.type = "text";
      binInput.placeholder = isCodex
        ? "/opt/homebrew/bin/codex"
        : isAntigravity
          ? "/opt/homebrew/bin/agy"
          : "/opt/homebrew/bin/claude";
      binInput.value = isCodex
        ? settingsState.aiSettings.codex.binaryPath ?? ""
        : isAntigravity
          ? settingsState.aiSettings.acp?.agents?.antigravity?.binaryPath ?? ""
          : settingsState.aiSettings.claudeCode?.binaryPath ?? "";
      binLabel.append(binSpan, binInput);
      drawer.appendChild(binLabel);

      let imgCheck: HTMLInputElement | null = null;
      if (isCodex) {
        const imgLbl = document.createElement("label");
        imgLbl.className = "toggle-row";
        imgCheck = document.createElement("input");
        imgCheck.type = "checkbox";
        imgCheck.checked = Boolean(settingsState.aiSettings.codex.imageGenerationEnabled);
        const imgTxt = document.createElement("span");
        imgTxt.textContent = "开放 Codex 图片生成能力供画布与 Agent 使用";
        imgLbl.append(imgCheck, imgTxt);
        drawer.appendChild(imgLbl);
      }

      const actions = document.createElement("div");
      actions.className = "provider-config-actions";
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "outline-btn";
      jumpBtn.textContent = "在对话大脑中管理模型 →";
      jumpBtn.addEventListener("click", () => {
        openAgentTab(isCodex ? "codex-cli" : isAntigravity ? "acp-cli" : "claude-code");
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = "保存配置";
      saveBtn.addEventListener("click", async () => {
        const pathVal = binInput.value.trim();
        let nextSettings: AiSettings;
        if (isCodex) {
          dom.inpCodexBinary.value = pathVal;
          dom.chkCodexImage.checked = Boolean(imgCheck?.checked);
          nextSettings = {
            ...settingsState.aiSettings,
            codex: {
              ...settingsState.aiSettings.codex,
              binaryPath: pathVal || undefined,
              imageGenerationEnabled: Boolean(imgCheck?.checked),
            },
          };
        } else if (isAntigravity) {
          const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
          const prevAg = prevAcp.agents?.antigravity ?? { ...DEFAULT_ACP_AGENT_SETTINGS };
          dom.inpAntigravityBinary.value = pathVal;
          nextSettings = {
            ...settingsState.aiSettings,
            acp: {
              activeAgentId: prevAcp.activeAgentId || "antigravity",
              agents: {
                ...(prevAcp.agents ?? {}),
                antigravity: {
                  ...prevAg,
                  binaryPath: pathVal || undefined,
                },
              },
            },
          };
        } else {
          const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
          dom.inpClaudeBinary.value = pathVal;
          nextSettings = {
            ...settingsState.aiSettings,
            claudeCode: {
              ...prevClaude,
              binaryPath: pathVal || undefined,
            },
          };
        }
        try {
          settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
          if (isCodex) await probeCodexSettings(true);
          else if (isAntigravity) await probeAntigravitySettings(true);
          else await probeClaudeCodeSettings(true);
          await refreshMediaCapabilities();
          renderProvidersPanel();
          shell.showToast(`已保存 ${provider.displayName} 配置`);
        } catch (err) {
          shell.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });

      const right = document.createElement("div");
      right.className = "provider-config-actions-right";
      right.appendChild(saveBtn);
      actions.append(jumpBtn, right);
      drawer.appendChild(actions);
      return drawer;
    }

    if (provider.kind === "byok-cloud") {
      const override = settingsState.aiSettings.providers?.[provider.id];

      // API Key Row (independent per provider.id!)
      const keySection = document.createElement("div");
      keySection.className = "field-label";
      const keyHead = document.createElement("div");
      keyHead.className = "settings-section-head";
      const keyTitle = document.createElement("span");
      keyTitle.textContent = `${provider.displayName} API Key`;
      const savedTestState = localState.providerTestStateById.get(provider.id);
      const keyBadge = document.createElement("span");
      keyBadge.className = provider.hasSecret ? "secret-badge saved" : "secret-badge";
      keyBadge.textContent = !provider.hasSecret
        ? "未保存"
        : savedTestState === "untested"
          ? "已保存 Key（待测试）"
          : savedTestState === "fail"
            ? "连接失败"
            : "已独立加密保存";
      keyHead.append(keyTitle, keyBadge);

      const keyRow = document.createElement("div");
      keyRow.className = "secret-row";
      const keyInput = document.createElement("input");
      keyInput.className = "text-field";
      keyInput.type = "password";
      keyInput.autocomplete = "off";
      keyInput.placeholder = provider.hasSecret
        ? "已保存在系统钥匙串（粘贴新 Key 可覆盖）"
        : `粘贴 ${provider.displayName} API Key…`;
      const saveKeyBtn = document.createElement("button");
      saveKeyBtn.type = "button";
      saveKeyBtn.className = "primary-btn";
      saveKeyBtn.textContent = "保存 Key";
      saveKeyBtn.addEventListener("click", async () => {
        const secret = keyInput.value.trim();
        if (!secret) {
          shell.showToast("请先粘贴 API Key");
          keyInput.focus();
          return;
        }
        try {
          const res = await desktop.setProviderSecret({ providerId: provider.id, secret });
          connections.configuredProviders = res.configuredProviders;
          keyInput.value = "";
          localState.providerTestStateById.set(provider.id, "untested");
          localState.providerTestStatusById.set(provider.id, "已保存 Key（待测试）");
          if (settingsState.aiSettings.providers?.[provider.id]?.enabled === false) {
            const prevProviders: Record<string, BuiltinProviderOverride> = {
              ...(settingsState.aiSettings.providers ?? {}),
            };
            prevProviders[provider.id] = { ...prevProviders[provider.id], enabled: true };
            settingsState.aiSettings = await desktop.saveAiSettings({
              ...settingsState.aiSettings,
              providers: prevProviders,
            });
          }
          await refreshMediaCapabilities();
          renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
          renderProvidersPanel();
          context.assets.renderAssetsPanel();
          updateAiFooterChrome();
          shell.showToast(`已加密保存 ${provider.displayName} API Key`);
        } catch (err) {
          shell.showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      keyRow.append(keyInput, saveKeyBtn);
      if (provider.hasSecret) {
        const clearKeyBtn = document.createElement("button");
        clearKeyBtn.type = "button";
        clearKeyBtn.className = "outline-btn";
        clearKeyBtn.textContent = "清除 Key";
        clearKeyBtn.addEventListener("click", async () => {
          try {
            const res = await desktop.deleteProviderSecret({ providerId: provider.id });
            connections.configuredProviders = res.configuredProviders;
            localState.providerTestStateById.delete(provider.id);
            localState.providerTestStatusById.delete(provider.id);
            await refreshMediaCapabilities();
            renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
            renderProvidersPanel();
            context.assets.renderAssetsPanel();
            updateAiFooterChrome();
            shell.showToast(`已清除 ${provider.displayName} API Key`);
          } catch (err) {
            shell.showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
          }
        });
        keyRow.appendChild(clearKeyBtn);
      }
      keySection.append(keyHead, keyRow);
      drawer.appendChild(keySection);

      // Optional Base URL override
      const baseUrlLabel = document.createElement("label");
      baseUrlLabel.className = "field-label";
      const baseUrlSpan = document.createElement("span");
      baseUrlSpan.textContent =
        provider.model3dProtocol === "voxa-3d-mcp"
          ? "MCP 端点地址（留空使用 https://voxa3d.ai/mcp，支持本机 http://127.0.0.1:.../mcp）"
          : "自定义 Base URL（可选，用于代理或镜像覆盖，留空使用官方地址）";
      const baseUrlInput = document.createElement("input");
      baseUrlInput.className = "text-field";
      baseUrlInput.type = "text";
      baseUrlInput.value = override?.baseUrl ?? "";
      baseUrlInput.placeholder = provider.baseUrl ?? "https://api.example.com/v1";
      baseUrlLabel.append(baseUrlSpan, baseUrlInput);
      drawer.appendChild(baseUrlLabel);

      let imgModelsInput: HTMLInputElement | null = null;
      if (provider.capabilities.includes("image")) {
        const lbl = document.createElement("label");
        lbl.className = "field-label";
        const sp = document.createElement("span");
        sp.textContent = "生图模型列表（逗号分隔，留空使用内置列表）";
        imgModelsInput = document.createElement("input");
        imgModelsInput.className = "text-field";
        imgModelsInput.type = "text";
        imgModelsInput.value = (override?.imageModels ?? provider.imageModels).join(", ");
        imgModelsInput.placeholder = "例如：gpt-image-2.6, gpt-image-1.5";
        lbl.append(sp, imgModelsInput);
        drawer.appendChild(lbl);
      }

      let speechModelsInput: HTMLInputElement | null = null;
      let speechVoiceInput: HTMLInputElement | null = null;
      if (provider.capabilities.includes("speech")) {
        const grid = document.createElement("div");
        grid.className = "field-grid";

        const mLbl = document.createElement("label");
        mLbl.className = "field-label";
        const mSp = document.createElement("span");
        mSp.textContent = "配音模型列表（逗号分隔）";
        speechModelsInput = document.createElement("input");
        speechModelsInput.className = "text-field";
        speechModelsInput.type = "text";
        speechModelsInput.value = (override?.speechModels ?? provider.speechModels).join(", ");
        speechModelsInput.placeholder =
          provider.speechProtocol === "gemini-tts"
            ? "例如：gemini-3.1-flash-tts-preview"
            : provider.speechProtocol === "minimax-tts"
              ? "例如：speech-02-hd, speech-02-turbo"
              : provider.speechProtocol === "elevenlabs-tts"
                ? "例如：eleven_flash_v2_5, eleven_multilingual_v2"
                : "例如：gpt-4o-mini-tts, tts-1";
        mLbl.append(mSp, speechModelsInput);

        const vLbl = document.createElement("label");
        vLbl.className = "field-label";
        const vSp = document.createElement("span");
        vSp.textContent = "默认音色（可选）";
        speechVoiceInput = document.createElement("input");
        speechVoiceInput.className = "text-field";
        speechVoiceInput.type = "text";
        speechVoiceInput.value = override?.defaultSpeechVoice ?? provider.defaultSpeechVoice ?? "";
        speechVoiceInput.placeholder =
          provider.speechProtocol === "gemini-tts"
            ? "Sadaltager"
            : provider.speechProtocol === "minimax-tts"
              ? "male-qn-qingse"
              : provider.speechProtocol === "elevenlabs-tts"
                ? "JBFqnCBsd6RMkjVDRZzb"
                : "coral";
        vLbl.append(vSp, speechVoiceInput);

        grid.append(mLbl, vLbl);
        drawer.appendChild(grid);
      }

      let sfxModelsInput: HTMLInputElement | null = null;
      if (provider.capabilities.includes("sfx")) {
        const lbl = document.createElement("label");
        lbl.className = "field-label";
        const sp = document.createElement("span");
        sp.textContent = "音效模型列表（逗号分隔，留空使用内置列表）";
        sfxModelsInput = document.createElement("input");
        sfxModelsInput.className = "text-field";
        sfxModelsInput.type = "text";
        sfxModelsInput.value = (override?.sfxModels ?? provider.sfxModels).join(", ");
        sfxModelsInput.placeholder =
          provider.sfxProtocol === "fal-sfx"
            ? "fal-ai/stable-audio-25/text-to-audio"
            : "eleven_text_to_sound_v3";
        lbl.append(sp, sfxModelsInput);
        drawer.appendChild(lbl);
      }

      let musicModelsInput: HTMLInputElement | null = null;
      if (provider.capabilities.includes("music")) {
        const lbl = document.createElement("label");
        lbl.className = "field-label";
        const sp = document.createElement("span");
        sp.textContent = "音乐模型列表（逗号分隔，留空使用内置列表）";
        musicModelsInput = document.createElement("input");
        musicModelsInput.className = "text-field";
        musicModelsInput.type = "text";
        musicModelsInput.value = (override?.musicModels ?? provider.musicModels).join(", ");
        musicModelsInput.placeholder =
          provider.musicProtocol === "minimax-music"
            ? "music-3.0, music-2.6"
            : provider.musicProtocol === "fal-music"
              ? "fal-ai/stable-audio-25/text-to-audio"
              : "music_v2_5";
        lbl.append(sp, musicModelsInput);
        drawer.appendChild(lbl);
      }

      let model3dModelsInput: HTMLInputElement | null = null;
      if (provider.capabilities.includes("model3d")) {
        const lbl = document.createElement("label");
        lbl.className = "field-label";
        const sp = document.createElement("span");
        sp.textContent =
          provider.model3dProtocol === "voxa-3d-mcp"
            ? "3D 生成模式列表（逗号分隔，例如 textured, mesh, lowpoly_textured, lowpoly）"
            : "3D 模型列表（逗号分隔，留空使用内置列表）";
        model3dModelsInput = document.createElement("input");
        model3dModelsInput.className = "text-field";
        model3dModelsInput.type = "text";
        model3dModelsInput.value = (override?.model3dModels ?? provider.model3dModels).join(", ");
        model3dModelsInput.placeholder =
          provider.model3dProtocol === "voxa-3d-mcp" ? "textured, mesh, lowpoly_textured, lowpoly" : "v3.0-20250812";
        lbl.append(sp, model3dModelsInput);
        drawer.appendChild(lbl);
      }

      const testStatus = document.createElement("span");
      testStatus.className = "agent-muted";
      testStatus.textContent = localState.providerTestStatusById.get(provider.id) ?? "";

      const actions = document.createElement("div");
      actions.className = "provider-config-actions";

      const supportsConnectionTest =
        provider.capabilities.includes("llm") || provider.model3dProtocol === "voxa-3d-mcp";
      const testBtn = supportsConnectionTest ? document.createElement("button") : null;
      if (testBtn) {
        testBtn.type = "button";
        testBtn.className = "outline-btn";
        testBtn.textContent = "测试连接";
        testBtn.addEventListener("click", async () => {
          const pendingKey = keyInput.value.trim();
          localState.providerTestStatusById.set(provider.id, "正在测试连接…");
          testStatus.textContent = "正在测试连接…";
          try {
            if (pendingKey) {
              const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
              connections.configuredProviders = res.configuredProviders;
              keyInput.value = "";
            }
            const preset = connections.byokPresets.find((p) => p.providerId === provider.id);
            const testRes = await desktop.testByokConnection({
              ...(preset ? { presetId: preset.id } : {}),
              providerId: provider.id,
              modelId: preset?.defaultModelId ?? provider.llmModels[0] ?? provider.model3dModels[0] ?? "gpt-4.1",
              ...(baseUrlInput.value.trim() ? { baseUrl: baseUrlInput.value.trim() } : {}),
              ...(provider.llmProtocol ? { apiProtocol: provider.llmProtocol } : {}),
            });
            const msg = testRes.ok
              ? `连接成功（${testRes.latencyMs}ms）${testRes.replyPreview ? ` · ${testRes.replyPreview}` : ""}`
              : `连接失败：${testRes.errorMessage ?? "请检查 API Key 或网络"}`;
            localState.providerTestStateById.set(provider.id, testRes.ok ? "ok" : "fail");
            localState.providerTestStatusById.set(provider.id, msg);
            testStatus.textContent = msg;
            if (pendingKey) {
              await refreshMediaCapabilities();
            }
            renderProvidersPanel();
          } catch (err) {
            const msg = `连接失败：${err instanceof Error ? err.message : String(err)}`;
            localState.providerTestStateById.set(provider.id, "fail");
            localState.providerTestStatusById.set(provider.id, msg);
            testStatus.textContent = msg;
            renderProvidersPanel();
          }
        });
      }

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = "保存配置";
      saveBtn.addEventListener("click", async () => {
        try {
          const customBase = baseUrlInput.value.trim();
          if (customBase) {
            const audio = provider.speechProtocol || provider.sfxProtocol || provider.musicProtocol;
            const addressError = audio
              ? audioProviderUrlError(customBase)
              : /^https?:\/\//i.test(customBase) ? null : "接口地址须以 http:// 或 https:// 开头";
            if (addressError) {
              shell.showToast(addressError);
              return;
            }
          }
          const pendingKey = keyInput.value.trim();
          if (pendingKey) {
            const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
            connections.configuredProviders = res.configuredProviders;
            keyInput.value = "";
            localState.providerTestStateById.set(provider.id, "untested");
            localState.providerTestStatusById.set(provider.id, supportsConnectionTest ? "已保存 API Key，可测试连接" : "已保存 API Key");
          }
          const imgList = imgModelsInput ? parseModelIdList(imgModelsInput.value) : undefined;
          const speechList = speechModelsInput ? parseModelIdList(speechModelsInput.value) : undefined;
          const sfxList = sfxModelsInput ? parseModelIdList(sfxModelsInput.value) : undefined;
          const musicList = musicModelsInput ? parseModelIdList(musicModelsInput.value) : undefined;
          const model3dList = model3dModelsInput ? parseModelIdList(model3dModelsInput.value) : undefined;
          const voiceVal = speechVoiceInput?.value.trim() || undefined;
          const prevProviders: Record<string, BuiltinProviderOverride> = {
            ...(settingsState.aiSettings.providers ?? {}),
          };
          prevProviders[provider.id] = {
            ...prevProviders[provider.id],
            enabled: prevProviders[provider.id]?.enabled ?? true,
            ...(customBase ? { baseUrl: customBase.replace(/\/+$/, "") } : { baseUrl: undefined }),
            ...(imgList && imgList.length > 0 ? { imageModels: imgList } : { imageModels: undefined }),
            ...(speechList && speechList.length > 0 ? { speechModels: speechList } : { speechModels: undefined }),
            ...(sfxList && sfxList.length > 0 ? { sfxModels: sfxList } : { sfxModels: undefined }),
            ...(musicList && musicList.length > 0 ? { musicModels: musicList } : { musicModels: undefined }),
            ...(model3dList && model3dList.length > 0 ? { model3dModels: model3dList } : { model3dModels: undefined }),
            ...(voiceVal ? { defaultSpeechVoice: voiceVal } : { defaultSpeechVoice: undefined }),
          };
          settingsState.aiSettings = await desktop.saveAiSettings({
            ...settingsState.aiSettings,
            providers: prevProviders,
          });
          await refreshMediaCapabilities();
          renderProvidersPanel();
          context.assets.renderAssetsPanel();
          updateAiFooterChrome();
          shell.showToast(`已保存 ${provider.displayName} 配置`);
        } catch (err) {
          shell.showToast(`保存配置失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });

      const right = document.createElement("div");
      right.className = "provider-config-actions-right";
      if (testBtn) right.append(testBtn, saveBtn);
      else right.append(saveBtn);
      actions.append(testStatus, right);
      drawer.appendChild(actions);
      return drawer;
    }

    // Case: User-added Custom Provider (full edit + key + test + delete!)
    const customCfg = (settingsState.aiSettings.customProviders ?? []).find((c) => c.id === provider.id);
    const gridTop = document.createElement("div");
    gridTop.className = "field-grid";

    const nameLbl = document.createElement("label");
    nameLbl.className = "field-label";
    const nameSp = document.createElement("span");
    nameSp.textContent = "服务商名称";
    const nameInput = document.createElement("input");
    nameInput.className = "text-field";
    nameInput.type = "text";
    nameInput.value = customCfg?.displayName ?? provider.displayName;
    nameLbl.append(nameSp, nameInput);

    const urlLbl = document.createElement("label");
    urlLbl.className = "field-label";
    const urlSp = document.createElement("span");
    urlSp.textContent = "Base URL";
    const urlInput = document.createElement("input");
    urlInput.className = "text-field";
    urlInput.type = "text";
    urlInput.value = customCfg?.baseUrl ?? provider.baseUrl ?? "";
    urlLbl.append(urlSp, urlInput);

    gridTop.append(nameLbl, urlLbl);
    drawer.appendChild(gridTop);

    // Key row
    const keySection = document.createElement("div");
    keySection.className = "field-label";
    const keyHead = document.createElement("div");
    keyHead.className = "settings-section-head";
    const keySp = document.createElement("span");
    keySp.textContent = "API Key（本地 127.0.0.1 / localhost 网关可留空）";
    const keyBadge = document.createElement("span");
    keyBadge.className = provider.hasSecret ? "secret-badge saved" : "secret-badge";
    keyBadge.textContent = provider.hasSecret
      ? "已独立加密保存"
      : isLoopbackBaseUrl(urlInput.value)
        ? "本地免 Key"
        : "未保存";
    keyHead.append(keySp, keyBadge);

    const keyRow = document.createElement("div");
    keyRow.className = "secret-row";
    const keyInput = document.createElement("input");
    keyInput.className = "text-field";
    keyInput.type = "password";
    keyInput.autocomplete = "off";
    keyInput.placeholder = provider.hasSecret ? "已保存（粘贴新 Key 可覆盖）" : "可选：粘贴 API Key…";
    keyRow.appendChild(keyInput);
    if (provider.hasSecret) {
      const clearKeyBtn = document.createElement("button");
      clearKeyBtn.type = "button";
      clearKeyBtn.className = "outline-btn";
      clearKeyBtn.textContent = "清除 Key";
      clearKeyBtn.addEventListener("click", async () => {
        try {
          const res = await desktop.deleteProviderSecret({ providerId: provider.id });
          connections.configuredProviders = res.configuredProviders;
          localState.providerTestStateById.delete(provider.id);
          localState.providerTestStatusById.delete(provider.id);
          await refreshMediaCapabilities();
          renderProvidersPanel();
          updateAiFooterChrome();
          shell.showToast(`已清除 ${provider.displayName} API Key`);
        } catch (err) {
          shell.showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      keyRow.appendChild(clearKeyBtn);
    }
    keySection.append(keyHead, keyRow);
    drawer.appendChild(keySection);

    // Capabilities checkboxes
    const capWrap = document.createElement("div");
    capWrap.className = "field-label";
    const capLabel = document.createElement("span");
    capLabel.textContent = "支持能力";
    const capChecksRow = document.createElement("div");
    capChecksRow.className = "provider-cap-checks";
    const activeCaps = new Set<ProviderCapability>(customCfg?.capabilities ?? provider.capabilities);
    const capInputs = new Map<ProviderCapability, HTMLInputElement>();
    for (const cap of ["llm", "model3d", "image", "speech", "sfx", "music"] as const) {
      const pill = document.createElement("label");
      pill.className = "cap-check-pill";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = cap;
      cb.checked = activeCaps.has(cap);
      capInputs.set(cap, cb);
      const txt = document.createElement("span");
      txt.textContent = PROVIDER_CAPABILITY_LABELS[cap];
      pill.append(cb, txt);
      capChecksRow.appendChild(pill);
    }
    capWrap.append(capLabel, capChecksRow);
    drawer.appendChild(capWrap);

    // Protocol & Model rows (LLM, Image, Speech)
    const llmGrid = document.createElement("div");
    llmGrid.className = "field-grid";
    const llmProtoLbl = document.createElement("label");
    llmProtoLbl.className = "field-label";
    llmProtoLbl.setAttribute("data-dev-only", "true");
    const llmProtoSp = document.createElement("span");
    llmProtoSp.textContent = "语言协议";
    const llmProtoSel = document.createElement("select");
    llmProtoSel.className = "text-field";
    for (const [val, text] of [
      ["openai-completions", "OpenAI Chat Completions"],
      ["openai-responses", "OpenAI Responses"],
      ["anthropic-messages", "Anthropic Messages"],
      ["google-generative-ai", "Google Gemini"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      llmProtoSel.appendChild(o);
    }
    llmProtoSel.value = customCfg?.llmProtocol ?? "openai-completions";
    llmProtoLbl.append(llmProtoSp, llmProtoSel);

    const llmModelsLbl = document.createElement("label");
    llmModelsLbl.className = "field-label";
    const llmModelsSp = document.createElement("span");
    llmModelsSp.textContent = "语言模型 ID（逗号分隔）";
    const llmModelsInput = document.createElement("input");
    llmModelsInput.className = "text-field";
    llmModelsInput.type = "text";
    llmModelsInput.value = (customCfg?.llmModels ?? []).join(", ");
    llmModelsInput.placeholder = "例如：qwen2.5-coder:32b, deepseek-chat";
    llmModelsLbl.append(llmModelsSp, llmModelsInput);
    llmGrid.append(llmProtoLbl, llmModelsLbl);
    drawer.appendChild(llmGrid);

    const imgGrid = document.createElement("div");
    imgGrid.className = "field-grid";
    const imgProtoLbl = document.createElement("label");
    imgProtoLbl.className = "field-label";
    imgProtoLbl.setAttribute("data-dev-only", "true");
    const imgProtoSp = document.createElement("span");
    imgProtoSp.textContent = "生图协议";
    const imgProtoSel = document.createElement("select");
    imgProtoSel.className = "text-field";
    for (const [val, text] of [
      ["openai-images", "OpenAI Images (/images/generations)"],
      ["gemini-image", "Gemini Image (:generateContent)"],
      ["openrouter-chat-image", "OpenRouter Chat Image"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      imgProtoSel.appendChild(o);
    }
    imgProtoSel.value = customCfg?.imageProtocol ?? "openai-images";
    imgProtoLbl.append(imgProtoSp, imgProtoSel);

    const imgModelsLbl = document.createElement("label");
    imgModelsLbl.className = "field-label";
    const imgModelsSp = document.createElement("span");
    imgModelsSp.textContent = "生图模型 ID（逗号分隔）";
    const imgModelsInput = document.createElement("input");
    imgModelsInput.className = "text-field";
    imgModelsInput.type = "text";
    imgModelsInput.value = (customCfg?.imageModels ?? []).join(", ");
    imgModelsInput.placeholder = "例如：gpt-image-1, flux-dev";
    imgModelsLbl.append(imgModelsSp, imgModelsInput);
    imgGrid.append(imgProtoLbl, imgModelsLbl);
    drawer.appendChild(imgGrid);

    const speechGrid = document.createElement("div");
    speechGrid.className = "field-grid";
    const speechProtoLbl = document.createElement("label");
    speechProtoLbl.className = "field-label";
    const speechProtoSp = document.createElement("span");
    speechProtoSp.textContent = "配音协议";
    const speechProtoSel = document.createElement("select");
    speechProtoSel.className = "text-field";
    for (const [val, text] of [
      ["openai-speech", "OpenAI Speech (/audio/speech)"],
      ["gemini-tts", "Gemini TTS (:generateContent)"],
      ["elevenlabs-tts", "ElevenLabs 配音"],
      ["minimax-tts", "MiniMax 配音"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      speechProtoSel.appendChild(o);
    }
    speechProtoSel.value = customCfg?.speechProtocol ?? "openai-speech";
    speechProtoLbl.append(speechProtoSp, speechProtoSel);

    const speechModelsLbl = document.createElement("label");
    speechModelsLbl.className = "field-label";
    const speechModelsSp = document.createElement("span");
    speechModelsSp.textContent = "配音模型 ID（逗号分隔）";
    const speechModelsInput = document.createElement("input");
    speechModelsInput.className = "text-field";
    speechModelsInput.type = "text";
    speechModelsInput.value = (customCfg?.speechModels ?? []).join(", ");
    speechModelsInput.placeholder = "例如：kokoro-v1, tts-1";
    speechModelsLbl.append(speechModelsSp, speechModelsInput);
    speechGrid.append(speechProtoLbl, speechModelsLbl);
    drawer.appendChild(speechGrid);

    const voiceLbl = document.createElement("label");
    voiceLbl.className = "field-label";
    const voiceSp = document.createElement("span");
    voiceSp.textContent = "默认音色（可选）";
    const voiceInput = document.createElement("input");
    voiceInput.className = "text-field";
    voiceInput.type = "text";
    voiceInput.value = customCfg?.defaultSpeechVoice ?? "";
    voiceInput.placeholder = "例如：coral、af_heart";
    voiceLbl.append(voiceSp, voiceInput);
    drawer.appendChild(voiceLbl);

    const sfxGrid = document.createElement("div");
    sfxGrid.className = "field-grid";
    const sfxProtoLbl = document.createElement("label");
    sfxProtoLbl.className = "field-label";
    const sfxProtoSp = document.createElement("span");
    sfxProtoSp.textContent = "音效接口类型";
    const sfxProtoSel = document.createElement("select");
    sfxProtoSel.className = "text-field";
    for (const [val, text] of [
      ["openai-compat-sfx", "通用音频网关 (/audio/sound-effects)"],
      ["fal-sfx", "fal.ai 音效接口"],
      ["elevenlabs-sfx", "ElevenLabs 音效接口"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      sfxProtoSel.appendChild(o);
    }
    sfxProtoSel.value = customCfg?.sfxProtocol ?? "openai-compat-sfx";
    sfxProtoLbl.append(sfxProtoSp, sfxProtoSel);

    const sfxModelsLbl = document.createElement("label");
    sfxModelsLbl.className = "field-label";
    const sfxModelsSp = document.createElement("span");
    sfxModelsSp.textContent = "音效模型 ID（逗号分隔，可留空）";
    const sfxModelsInput = document.createElement("input");
    sfxModelsInput.className = "text-field";
    sfxModelsInput.type = "text";
    sfxModelsInput.value = (customCfg?.sfxModels ?? []).join(", ");
    sfxModelsInput.placeholder = "例如：sfx-1, fal-ai/stable-audio-25/text-to-audio";
    sfxModelsLbl.append(sfxModelsSp, sfxModelsInput);
    sfxGrid.append(sfxProtoLbl, sfxModelsLbl);
    drawer.appendChild(sfxGrid);

    const musicGrid = document.createElement("div");
    musicGrid.className = "field-grid";
    const musicProtoLbl = document.createElement("label");
    musicProtoLbl.className = "field-label";
    const musicProtoSp = document.createElement("span");
    musicProtoSp.textContent = "音乐接口类型";
    const musicProtoSel = document.createElement("select");
    musicProtoSel.className = "text-field";
    for (const [val, text] of [
      ["openai-compat-music", "通用音频网关 (/audio/music)"],
      ["minimax-music", "MiniMax 音乐接口"],
      ["fal-music", "fal.ai 音乐接口"],
      ["elevenlabs-music", "ElevenLabs 音乐接口"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      musicProtoSel.appendChild(o);
    }
    musicProtoSel.value = customCfg?.musicProtocol ?? "openai-compat-music";
    musicProtoLbl.append(musicProtoSp, musicProtoSel);

    const musicModelsLbl = document.createElement("label");
    musicModelsLbl.className = "field-label";
    const musicModelsSp = document.createElement("span");
    musicModelsSp.textContent = "音乐模型 ID（逗号分隔，可留空）";
    const musicModelsInput = document.createElement("input");
    musicModelsInput.className = "text-field";
    musicModelsInput.type = "text";
    musicModelsInput.value = (customCfg?.musicModels ?? []).join(", ");
    musicModelsInput.placeholder = "例如：music-1, music-3.0";
    musicModelsLbl.append(musicModelsSp, musicModelsInput);
    musicGrid.append(musicProtoLbl, musicModelsLbl);
    drawer.appendChild(musicGrid);

    const model3dGrid = document.createElement("div");
    model3dGrid.className = "field-grid";
    const model3dProtoLbl = document.createElement("label");
    model3dProtoLbl.className = "field-label";
    model3dProtoLbl.setAttribute("data-dev-only", "true");
    const model3dProtoSp = document.createElement("span");
    model3dProtoSp.textContent = "3D 协议";
    const model3dProtoSel = document.createElement("select");
    model3dProtoSel.className = "text-field";
    for (const [val, text] of [
      ["voxa-3d-mcp", "Voxa3D MCP"],
      ["tripo-3d", "Tripo 3D API"],
      ["meshy-3d", "Meshy 3D API"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = text;
      model3dProtoSel.appendChild(o);
    }
    model3dProtoSel.value = customCfg?.model3dProtocol ?? "voxa-3d-mcp";
    model3dProtoLbl.append(model3dProtoSp, model3dProtoSel);

    const model3dModelsLbl = document.createElement("label");
    model3dModelsLbl.className = "field-label";
    const model3dModelsSp = document.createElement("span");
    model3dModelsSp.textContent = "3D 模型 / 模式 ID（逗号分隔）";
    const model3dModelsInput = document.createElement("input");
    model3dModelsInput.className = "text-field";
    model3dModelsInput.type = "text";
    model3dModelsInput.value = (customCfg?.model3dModels ?? []).join(", ");
    model3dModelsInput.placeholder = "例如：textured, v3.0-20250812, meshy-6";
    model3dModelsLbl.append(model3dModelsSp, model3dModelsInput);
    model3dGrid.append(model3dProtoLbl, model3dModelsLbl);
    drawer.appendChild(model3dGrid);

    const errBox = document.createElement("div");
    errBox.className = "provider-form-error hidden";
    drawer.appendChild(errBox);

    const statusLine = document.createElement("span");
    statusLine.className = "agent-muted";
    statusLine.textContent = localState.providerTestStatusById.get(provider.id) ?? "";

    const actions = document.createElement("div");
    actions.className = "provider-config-actions";

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "provider-danger-btn";
    deleteBtn.textContent = "删除服务商";
    deleteBtn.addEventListener("click", async () => {
      try {
        const nextSettings = removeCustomProviderFromSettings(settingsState.aiSettings, provider.id);
        settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
        if (connections.configuredProviders.includes(provider.id)) {
          const res = await desktop.deleteProviderSecret({ providerId: provider.id }).catch(() => null);
          if (res) connections.configuredProviders = res.configuredProviders;
        }
        connections.customLlmModelsById.delete(provider.id);
        localState.expandedProviderId = null;
        await refreshMediaCapabilities();
        renderProvidersPanel();
        context.assets.renderAssetsPanel();
        updateAiFooterChrome();
        shell.showToast(`已删除自定义服务商「${provider.displayName}」并清理相关默认配置`);
      } catch (err) {
        shell.showToast(`删除服务商失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    const testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.className = "outline-btn";
    testBtn.textContent = "测试连接";
    testBtn.addEventListener("click", async () => {
      const pendingKey = keyInput.value.trim();
      statusLine.textContent = "正在测试连接…";
      try {
        if (pendingKey) {
          const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
          connections.configuredProviders = res.configuredProviders;
          keyInput.value = "";
        }
        const models = parseModelIdList(llmModelsInput.value);
        const res = await desktop.testByokConnection({
          presetId: "custom-openai",
          providerId: provider.id,
          modelId: models[0] ?? "gpt-4.1",
          baseUrl: urlInput.value.trim(),
          apiProtocol: llmProtoSel.value as ByokApiProtocol,
        });
        const msg = res.ok
          ? `连接成功（${res.latencyMs}ms）`
          : `连接失败：${res.errorMessage ?? "请检查地址或 API Key"}`;
        localState.providerTestStateById.set(provider.id, res.ok ? "ok" : "fail");
        localState.providerTestStatusById.set(provider.id, msg);
        statusLine.textContent = msg;
        renderProvidersPanel();
      } catch (err) {
        const msg = `连接失败：${err instanceof Error ? err.message : String(err)}`;
        localState.providerTestStateById.set(provider.id, "fail");
        localState.providerTestStatusById.set(provider.id, msg);
        statusLine.textContent = msg;
        renderProvidersPanel();
      }
    });

    const syncVisibility = () => {
      const hasLlm = Boolean(capInputs.get("llm")?.checked);
      llmGrid.classList.toggle("hidden", !hasLlm);
      testBtn.classList.toggle("hidden", !hasLlm);
      model3dGrid.classList.toggle("hidden", !capInputs.get("model3d")?.checked);
      imgGrid.classList.toggle("hidden", !capInputs.get("image")?.checked);
      const hasSp = Boolean(capInputs.get("speech")?.checked);
      speechGrid.classList.toggle("hidden", !hasSp);
      voiceLbl.classList.toggle("hidden", !hasSp);
      sfxGrid.classList.toggle("hidden", !capInputs.get("sfx")?.checked);
      musicGrid.classList.toggle("hidden", !capInputs.get("music")?.checked);
    };
    for (const cb of capInputs.values()) {
      cb.addEventListener("change", syncVisibility);
    }
    syncVisibility();

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "primary-btn";
    saveBtn.textContent = "保存修改";
    saveBtn.addEventListener("click", async () => {
      const selectedCaps: ProviderCapability[] = [];
      for (const [cap, cb] of capInputs.entries()) {
        if (cb.checked) selectedCaps.push(cap);
      }
      const existingIds = (settingsState.aiSettings.customProviders ?? []).map((c) => c.id);
      const validated = validateCustomProviderDraft(
        {
          id: provider.id,
          displayName: nameInput.value,
          enabled: customCfg?.enabled ?? true,
          baseUrl: urlInput.value,
          capabilities: selectedCaps,
          llmProtocol: llmProtoSel.value as ByokApiProtocol,
          imageProtocol: imgProtoSel.value as ImageAdapterProtocol,
          speechProtocol: speechProtoSel.value as SpeechAdapterProtocol,
          sfxProtocol: sfxProtoSel.value as SfxAdapterProtocol,
          musicProtocol: musicProtoSel.value as MusicAdapterProtocol,
          model3dProtocol: model3dProtoSel.value as Model3dAdapterProtocol,
          llmModelsRaw: llmModelsInput.value,
          imageModelsRaw: imgModelsInput.value,
          speechModelsRaw: speechModelsInput.value,
          sfxModelsRaw: sfxModelsInput.value,
          musicModelsRaw: musicModelsInput.value,
          model3dModelsRaw: model3dModelsInput.value,
          defaultSpeechVoice: voiceInput.value,
        },
        existingIds,
        provider.id,
      );
      if (!validated.ok) {
        errBox.textContent = validated.error;
        errBox.classList.remove("hidden");
        return;
      }
      errBox.classList.add("hidden");
      try {
        const pendingKey = keyInput.value.trim();
        if (pendingKey) {
          const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
          connections.configuredProviders = res.configuredProviders;
          keyInput.value = "";
        }
        const nextCustom = (settingsState.aiSettings.customProviders ?? []).map((c) =>
          c.id === provider.id ? validated.config : c,
        );
        settingsState.aiSettings = await desktop.saveAiSettings({
          ...settingsState.aiSettings,
          customProviders: nextCustom,
        });
        await refreshMediaCapabilities();
        renderProvidersPanel();
        context.assets.renderAssetsPanel();
        updateAiFooterChrome();
        shell.showToast(`已更新服务商「${validated.config.displayName}」`);
      } catch (err) {
        shell.showToast(`保存修改失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });

    const right = document.createElement("div");
    right.className = "provider-config-actions-right";
    right.append(testBtn, saveBtn);
    actions.append(deleteBtn, statusLine, right);
    drawer.appendChild(actions);
    return drawer;
  }

  function toggleProviderExpanded(providerId: string, focusInput = false): void {
    const nextExpanded = localState.expandedProviderId === providerId ? null : providerId;
    localState.expandedProviderId = nextExpanded;
    renderProvidersPanel();
    if (focusInput && nextExpanded) {
      requestAnimationFrame(() => {
        const drawerInput = document.querySelector<HTMLInputElement>(
          `.provider-card-wrap[data-provider-id="${providerId}"] .provider-config-drawer input`,
        );
        drawerInput?.focus();
      });
    }
  }

  function renderBuiltinProcedural3dRow(): HTMLElement {
    const isExpanded = localState.expandedProviderId === "pressmake-procedural-3d";
    const wrap = document.createElement("div");
    wrap.className = isExpanded ? "provider-card-wrap expanded" : "provider-card-wrap";
    wrap.dataset.providerId = "pressmake-procedural-3d";

    const row = document.createElement("div");
    row.className = "provider-row-item settings-group-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", "查看内置程序化 3D 说明");

    const left = document.createElement("div");
    left.className = "settings-row-left";
    const icon = createProviderBrandMark("pressmake-procedural-3d");
    const text = document.createElement("div");
    text.className = "settings-row-text";
    const nameEl = document.createElement("strong");
    nameEl.className = "provider-card-name settings-row-title";
    nameEl.textContent = "内置程序化 3D";
    const descEl = document.createElement("span");
    descEl.className = "provider-card-desc settings-row-sub";
    descEl.textContent = "免 Key · 免费离线低模";
    text.append(nameEl, descEl);
    left.append(icon, text);

    const actions = document.createElement("div");
    actions.className = "settings-row-right provider-card-actions";
    const badge = document.createElement("span");
    badge.className = "settings-builtin-badge";
    badge.textContent = "内置";
    actions.appendChild(badge);

    row.append(left, actions);
    row.addEventListener("click", () => toggleProviderExpanded("pressmake-procedural-3d"));
    row.addEventListener("keydown", (ev) => {
      if (ev.target !== ev.currentTarget) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggleProviderExpanded("pressmake-procedural-3d");
      }
    });
    wrap.appendChild(row);

    if (isExpanded) {
      const drawer = document.createElement("div");
      drawer.className = "provider-config-drawer";
      const note = document.createElement("p");
      note.className = "agent-muted";
      note.textContent =
        "Press Make 内置离线程序化 3D 道具与低模管线，免 API Key 即开即用；连接 Voxa3D / Tripo / Meshy 后可在上方「默认生成模型」切换高精 PBR 3D 生成。";
      drawer.appendChild(note);
      wrap.appendChild(drawer);
    }
    return wrap;
  }

  function renderProviderCard(provider: ProviderCatalogEntry): HTMLElement {
    const isExpanded = localState.expandedProviderId === provider.id;
    const wrap = document.createElement("div");
    wrap.className = isExpanded ? "provider-card-wrap expanded" : "provider-card-wrap";
    wrap.dataset.providerId = provider.id;

    const displayTitle = formatProviderDisplayTitle(provider);
    const row = document.createElement("div");
    row.className = "provider-row-item settings-group-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `配置 ${displayTitle}`);
    row.setAttribute("aria-expanded", String(isExpanded));

    const left = document.createElement("div");
    left.className = "settings-row-left";

    const avatar = createProviderBrandMark(provider.id);

    const info = document.createElement("div");
    info.className = "settings-row-text";

    const nameRow = document.createElement("div");
    nameRow.className = "provider-card-name-row";
    const nameEl = document.createElement("strong");
    nameEl.className = "provider-card-name settings-row-title";
    nameEl.textContent = displayTitle;
    nameRow.appendChild(nameEl);

    if (!provider.builtIn) {
      const customTag = document.createElement("span");
      customTag.className = "settings-default-pill";
      customTag.textContent = "自定义";
      nameRow.appendChild(customTag);
    }
    const testState = localState.providerTestStateById.get(provider.id);
    if (testState === "fail") {
      const failTag = document.createElement("span");
      failTag.className = "provider-status-pill is-error";
      failTag.textContent = "连接失败";
      nameRow.appendChild(failTag);
    } else if (provider.hasSecret && testState === "untested") {
      const pendingTag = document.createElement("span");
      pendingTag.className = "provider-status-pill is-pending";
      pendingTag.textContent = "已保存 Key（待测试）";
      nameRow.appendChild(pendingTag);
    } else if (provider.connected && !provider.enabled) {
      const disabledTag = document.createElement("span");
      const isDefaultDisabled = isProviderReferencedAsDefault(provider.id);
      disabledTag.className = isDefaultDisabled ? "provider-status-pill is-warn" : "provider-status-pill is-muted";
      disabledTag.textContent = isDefaultDisabled ? "默认服务已停用" : "已停用";
      nameRow.appendChild(disabledTag);
    }

    const desc = document.createElement("span");
    desc.className = "provider-card-desc settings-row-sub";
    desc.textContent = formatProviderConciseDesc(provider);

    info.append(nameRow, desc);
    left.append(avatar, info);

    const actions = document.createElement("div");
    actions.className = "settings-row-right provider-card-actions";

    const stopKeyBubble = (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") ev.stopPropagation();
    };

    if (provider.kind === "local-builtin") {
      const builtinBadge = document.createElement("span");
      builtinBadge.className = "settings-builtin-badge";
      builtinBadge.textContent = "内置";
      actions.appendChild(builtinBadge);
    } else if (provider.connected) {
      const switchChecked = provider.enabled;
      const switchLabel = document.createElement("label");
      switchLabel.className = switchChecked ? "pm-switch is-on" : "pm-switch";
      switchLabel.title = provider.enabled ? `停用 ${displayTitle}` : `启用 ${displayTitle}`;
      switchLabel.addEventListener("click", (ev) => ev.stopPropagation());
      switchLabel.addEventListener("keydown", stopKeyBubble);
      const switchInput = document.createElement("input");
      switchInput.type = "checkbox";
      switchInput.checked = switchChecked;
      switchInput.setAttribute("aria-label", `启用 ${displayTitle}`);
      switchInput.addEventListener("keydown", stopKeyBubble);
      switchInput.addEventListener("change", () => {
        void handleToggleProviderEnabled(provider, switchInput.checked);
      });
      const switchTrack = document.createElement("span");
      switchTrack.className = "pm-switch-track";
      switchLabel.append(switchInput, switchTrack);

      const chevBtn = document.createElement("button");
      chevBtn.type = "button";
      chevBtn.className = isExpanded ? "settings-row-chevron-btn is-expanded" : "settings-row-chevron-btn";
      chevBtn.title = `展开配置 ${displayTitle}`;
      chevBtn.setAttribute("aria-label", `配置 ${displayTitle}`);
      chevBtn.setAttribute("aria-expanded", String(isExpanded));
      chevBtn.textContent = "›";
      chevBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleProviderExpanded(provider.id);
      });
      chevBtn.addEventListener("keydown", stopKeyBubble);

      actions.append(switchLabel, chevBtn);
    } else {
      const connectBtn = document.createElement("button");
      connectBtn.type = "button";
      connectBtn.className = "settings-connect-btn";
      connectBtn.textContent = "连接";
      connectBtn.setAttribute("aria-label", `连接 ${displayTitle}`);
      connectBtn.setAttribute("aria-expanded", String(isExpanded));
      connectBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleProviderExpanded(provider.id, true);
      });
      connectBtn.addEventListener("keydown", stopKeyBubble);
      actions.appendChild(connectBtn);
    }

    row.append(left, actions);
    row.addEventListener("click", () => {
      toggleProviderExpanded(provider.id, !provider.connected);
    });
    row.addEventListener("keydown", (ev) => {
      if (ev.target !== ev.currentTarget) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggleProviderExpanded(provider.id, !provider.connected);
      }
    });
    wrap.appendChild(row);

    if (isExpanded) {
      wrap.appendChild(buildProviderConfigDrawer(provider));
    }
    return wrap;
  }

  function ensureCustomAudioAddFormControls(): void {
    const existingCaps = new Set<string>();
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      existingCaps.add(cb.value);
    }
    for (const [cap, label] of [
      ["sfx", PROVIDER_CAPABILITY_LABELS.sfx],
      ["music", PROVIDER_CAPABILITY_LABELS.music],
    ] as const) {
      if (existingCaps.has(cap)) continue;
      const pill = document.createElement("label");
      pill.className = "cap-check-pill";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = cap;
      const txt = document.createElement("span");
      txt.textContent = label;
      pill.append(cb, txt);
      dom.customProvCaps.appendChild(pill);
    }

    const existingSpeechOpts = new Set(
      Array.from(dom.selCustomProvSpeechProto.options).map((o) => o.value),
    );
    dom.selCustomProvSpeechProto.closest("label")?.removeAttribute("data-dev-only");
    for (const [val, text] of [
      ["elevenlabs-tts", "ElevenLabs 配音"],
      ["minimax-tts", "MiniMax 配音"],
    ] as const) {
      if (existingSpeechOpts.has(val)) continue;
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      dom.selCustomProvSpeechProto.appendChild(opt);
    }

    let anchor: Element = dom.customProvSpeechFields;
    if (!document.getElementById("custom-prov-sfx-fields")) {
      const sfxSection = document.createElement("div");
      sfxSection.className = "provider-proto-section hidden";
      sfxSection.id = "custom-prov-sfx-fields";
      const grid = document.createElement("div");
      grid.className = "field-grid";

      const protoLbl = document.createElement("label");
      protoLbl.className = "field-label";
      const protoSp = document.createElement("span");
      protoSp.textContent = "音效接口类型";
      const protoSel = document.createElement("select");
      protoSel.id = "sel-custom-prov-sfx-proto";
      protoSel.className = "text-field";
      for (const [val, text] of [
        ["openai-compat-sfx", "通用音频网关 (/audio/sound-effects)"],
        ["fal-sfx", "fal.ai 音效接口"],
        ["elevenlabs-sfx", "ElevenLabs 音效接口"],
      ] as const) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        protoSel.appendChild(opt);
      }
      protoLbl.append(protoSp, protoSel);

      const modelsLbl = document.createElement("label");
      modelsLbl.className = "field-label";
      const modelsSp = document.createElement("span");
      modelsSp.textContent = "音效模型 ID（逗号分隔，可留空）";
      const modelsInput = document.createElement("input");
      modelsInput.id = "inp-custom-prov-sfx-models";
      modelsInput.className = "text-field";
      modelsInput.type = "text";
      modelsInput.placeholder = "例如：sfx-1, fal-ai/stable-audio-25/text-to-audio";
      modelsLbl.append(modelsSp, modelsInput);

      grid.append(protoLbl, modelsLbl);
      sfxSection.appendChild(grid);
      anchor.insertAdjacentElement("afterend", sfxSection);
      anchor = sfxSection;
    } else {
      anchor = document.getElementById("custom-prov-sfx-fields")!;
    }

    if (!document.getElementById("custom-prov-music-fields")) {
      const musicSection = document.createElement("div");
      musicSection.className = "provider-proto-section hidden";
      musicSection.id = "custom-prov-music-fields";
      const grid = document.createElement("div");
      grid.className = "field-grid";

      const protoLbl = document.createElement("label");
      protoLbl.className = "field-label";
      const protoSp = document.createElement("span");
      protoSp.textContent = "音乐接口类型";
      const protoSel = document.createElement("select");
      protoSel.id = "sel-custom-prov-music-proto";
      protoSel.className = "text-field";
      for (const [val, text] of [
        ["openai-compat-music", "通用音频网关 (/audio/music)"],
        ["minimax-music", "MiniMax 音乐接口"],
        ["fal-music", "fal.ai 音乐接口"],
        ["elevenlabs-music", "ElevenLabs 音乐接口"],
      ] as const) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        protoSel.appendChild(opt);
      }
      protoLbl.append(protoSp, protoSel);

      const modelsLbl = document.createElement("label");
      modelsLbl.className = "field-label";
      const modelsSp = document.createElement("span");
      modelsSp.textContent = "音乐模型 ID（逗号分隔，可留空）";
      const modelsInput = document.createElement("input");
      modelsInput.id = "inp-custom-prov-music-models";
      modelsInput.className = "text-field";
      modelsInput.type = "text";
      modelsInput.placeholder = "例如：music-1, music-3.0";
      modelsLbl.append(modelsSp, modelsInput);

      grid.append(protoLbl, modelsLbl);
      musicSection.appendChild(grid);
      anchor.insertAdjacentElement("afterend", musicSection);
    }
  }

  function syncCustomProviderAddFormUi(): void {
    dom.providerAddCard.classList.toggle("hidden", !localState.providerAddOpen);
    const checked = new Set<string>();
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      if (cb.checked) checked.add(cb.value);
    }
    dom.customProvLlmFields.classList.toggle("hidden", !checked.has("llm"));
    document.getElementById("custom-prov-model3d-fields")?.classList.toggle("hidden", !checked.has("model3d"));
    dom.customProvImageFields.classList.toggle("hidden", !checked.has("image"));
    dom.customProvSpeechFields.classList.toggle("hidden", !checked.has("speech"));
    document.getElementById("custom-prov-sfx-fields")?.classList.toggle("hidden", !checked.has("sfx"));
    document.getElementById("custom-prov-music-fields")?.classList.toggle("hidden", !checked.has("music"));

    const url = dom.inpCustomProvBaseUrl.value.trim();
    if (isLoopbackBaseUrl(url)) {
      dom.customProvKeyHint.textContent =
        "检测到本机地址（localhost / 127.0.0.1），API Key 可留空直接连接。";
    } else {
      dom.customProvKeyHint.textContent =
        "支持任意兼容对话、生图、配音、音效或音乐的中转接口与本机服务；填写 Key 将独立加密存储于系统钥匙串。";
    }
  }

  function resetCustomProviderAddForm(): void {
    localState.customProvIdManuallyEdited = false;
    dom.inpCustomProvName.value = "";
    dom.inpCustomProvId.value = "";
    dom.inpCustomProvBaseUrl.value = "";
    dom.inpCustomProvKey.value = "";
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      cb.checked = cb.value === "llm";
    }
    dom.selCustomProvLlmProto.value = "openai-completions";
    dom.inpCustomProvLlmModels.value = "";
    dom.selCustomProvImageProto.value = "openai-images";
    dom.inpCustomProvImageModels.value = "";
    dom.selCustomProvSpeechProto.value = "openai-speech";
    dom.inpCustomProvSpeechModels.value = "";
    dom.inpCustomProvSpeechVoice.value = "";
    const selSfxProto = document.getElementById("sel-custom-prov-sfx-proto") as HTMLSelectElement | null;
    const inpSfxModels = document.getElementById("inp-custom-prov-sfx-models") as HTMLInputElement | null;
    if (selSfxProto) selSfxProto.value = "openai-compat-sfx";
    if (inpSfxModels) inpSfxModels.value = "";
    const selMusicProto = document.getElementById("sel-custom-prov-music-proto") as HTMLSelectElement | null;
    const inpMusicModels = document.getElementById("inp-custom-prov-music-models") as HTMLInputElement | null;
    if (selMusicProto) selMusicProto.value = "openai-compat-music";
    if (inpMusicModels) inpMusicModels.value = "";
    const selModel3dProto = document.getElementById("sel-custom-prov-model3d-proto") as HTMLSelectElement | null;
    const inpModel3dModels = document.getElementById("inp-custom-prov-model3d-models") as HTMLInputElement | null;
    if (selModel3dProto) selModel3dProto.value = "voxa-3d-mcp";
    if (inpModel3dModels) inpModel3dModels.value = "";
    dom.customProvError.textContent = "";
    dom.customProvError.classList.add("hidden");
    syncCustomProviderAddFormUi();
  }

  async function handleSubmitCustomProviderAdd(): Promise<void> {
    const selectedCaps: ProviderCapability[] = [];
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      if (cb.checked) selectedCaps.push(cb.value as ProviderCapability);
    }
    const existingIds = (settingsState.aiSettings.customProviders ?? []).map((c) => c.id);
    const validated = validateCustomProviderDraft(
      {
        id: dom.inpCustomProvId.value,
        displayName: dom.inpCustomProvName.value,
        baseUrl: dom.inpCustomProvBaseUrl.value,
        capabilities: selectedCaps,
        llmProtocol: dom.selCustomProvLlmProto.value as ByokApiProtocol,
        imageProtocol: dom.selCustomProvImageProto.value as ImageAdapterProtocol,
        speechProtocol: dom.selCustomProvSpeechProto.value as SpeechAdapterProtocol,
        sfxProtocol: ((document.getElementById("sel-custom-prov-sfx-proto") as HTMLSelectElement | null)?.value || "openai-compat-sfx") as SfxAdapterProtocol,
        musicProtocol: ((document.getElementById("sel-custom-prov-music-proto") as HTMLSelectElement | null)?.value || "openai-compat-music") as MusicAdapterProtocol,
        model3dProtocol: ((document.getElementById("sel-custom-prov-model3d-proto") as HTMLSelectElement | null)?.value || "voxa-3d-mcp") as Model3dAdapterProtocol,
        llmModelsRaw: dom.inpCustomProvLlmModels.value,
        imageModelsRaw: dom.inpCustomProvImageModels.value,
        speechModelsRaw: dom.inpCustomProvSpeechModels.value,
        sfxModelsRaw: (document.getElementById("inp-custom-prov-sfx-models") as HTMLInputElement | null)?.value ?? "",
        musicModelsRaw: (document.getElementById("inp-custom-prov-music-models") as HTMLInputElement | null)?.value ?? "",
        model3dModelsRaw: (document.getElementById("inp-custom-prov-model3d-models") as HTMLInputElement | null)?.value ?? "",
        defaultSpeechVoice: dom.inpCustomProvSpeechVoice.value,
      },
      existingIds,
    );
    if (!validated.ok) {
      dom.customProvError.textContent = validated.error;
      dom.customProvError.classList.remove("hidden");
      return;
    }
    dom.customProvError.classList.add("hidden");
    const cfg = validated.config;

    try {
      const rawKey = dom.inpCustomProvKey.value.trim();
      const nextSettings: AiSettings = {
        ...settingsState.aiSettings,
        customProviders: [...(settingsState.aiSettings.customProviders ?? []), cfg],
      };
      // Save & validate custom provider settings BEFORE persisting any keychain secret
      // so a rejected or conflicting provider ID can never overwrite an existing secret.
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      if (rawKey) {
        const secretRes = await desktop.setProviderSecret({ providerId: cfg.id, secret: rawKey });
        connections.configuredProviders = secretRes.configuredProviders;
      }
      localState.providerAddOpen = false;
      resetCustomProviderAddForm();
      await refreshMediaCapabilities();
      renderProvidersPanel();
      context.assets.renderAssetsPanel();
      updateAiFooterChrome();
      shell.showToast(`已添加服务商「${cfg.displayName}」`);
    } catch (err) {
      dom.customProvError.textContent = `添加失败：${err instanceof Error ? err.message : String(err)}`;
      dom.customProvError.classList.remove("hidden");
    }
  }

  function renderProvidersPanel(): void {
    const caps = getEffectiveMediaCapabilities();

    // Sync capability filter tabs & connected status tab
    for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
      const active = !localState.connectedOnly && pill.dataset.capFilter === localState.providerFilter;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-selected", String(active));
    }
    const connectedTab = dom.providerCapFilters.querySelector<HTMLButtonElement>(
      '[data-provider-status-filter="connected"]',
    );
    if (connectedTab) {
      connectedTab.classList.toggle("active", localState.connectedOnly);
      connectedTab.setAttribute("aria-selected", String(localState.connectedOnly));
    }
    if (dom.inpProviderSearch.value !== localState.providerSearch) {
      dom.inpProviderSearch.value = localState.providerSearch;
    }
    syncCustomProviderAddFormUi();
    renderDefaultModelsCard(caps);

    const filtered = filterProvidersCatalog(caps.providers, {
      filter: localState.connectedOnly ? "all" : localState.providerFilter,
      query: localState.providerSearch,
    });
    const connected = filtered.connected;
    const available = localState.connectedOnly ? [] : filtered.available;

    const q = localState.providerSearch.trim().toLowerCase();
    const includeBuiltin3d =
      !localState.connectedOnly &&
      localState.providerFilter === "model3d" &&
      (!q || "内置程序化 3d 免 key 免费离线低模 procedural 3d".includes(q));

    dom.providersConnectedCount.textContent = String(connected.length);
    dom.providersConnectedList.innerHTML = "";
    for (const p of connected) {
      dom.providersConnectedList.appendChild(renderProviderCard(p));
    }

    dom.providersAvailableCount.textContent = String(available.length + (includeBuiltin3d ? 1 : 0));
    dom.providersAvailableList.innerHTML = "";
    for (const p of available) {
      dom.providersAvailableList.appendChild(renderProviderCard(p));
    }
    if (includeBuiltin3d) {
      if (available.length > 0) {
        dom.providersAvailableList.appendChild(renderBuiltinProcedural3dRow());
      } else {
        dom.providersConnectedList.appendChild(renderBuiltinProcedural3dRow());
      }
    }

    const connectedVisible = dom.providersConnectedList.childElementCount > 0;
    const availableVisible = dom.providersAvailableList.childElementCount > 0;
    dom.providersConnectedSection.classList.toggle("hidden", !connectedVisible);
    dom.providersConnectedSection.classList.toggle("has-next-group", connectedVisible && availableVisible);
    dom.providersAvailableSection.classList.toggle("hidden", !availableVisible);

    const totalVisible = dom.providersConnectedList.childElementCount + dom.providersAvailableList.childElementCount;
    document.getElementById("providers-unified-card")?.classList.toggle("hidden", totalVisible === 0);
    dom.providersEmptyState.classList.toggle("hidden", totalVisible > 0);
    updateSettingsNavBadges();
  }

  function setSelection(filter?: ProviderCapabilityFilter, expandedProviderId?: string | null): void {
    if (filter) {
      localState.providerFilter = filter;
      localState.connectedOnly = false;
    }
    if (expandedProviderId !== undefined) localState.expandedProviderId = expandedProviderId;
  }

  function prepareForOpen(filter: ProviderCapabilityFilter | undefined, expandedProviderId: string | null): void {
    localState.connectedOnly = false;
    setSelection(filter, expandedProviderId);
    localState.providerAddOpen = false;
    resetCustomProviderAddForm();
  }

  function bindEvents(): void {
    ensureCustomAudioAddFormControls();
    dom.inpProviderSearch.addEventListener("input", () => {
      localState.providerSearch = dom.inpProviderSearch.value;
      renderProvidersPanel();
    });
    for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
      pill.addEventListener("click", () => {
        const filter = pill.dataset.capFilter as ProviderCapabilityFilter | undefined;
        if (!filter) return;
        localState.connectedOnly = false;
        localState.providerFilter = filter;
        renderProvidersPanel();
      });
    }
    const connectedTab = dom.providerCapFilters.querySelector<HTMLButtonElement>(
      '[data-provider-status-filter="connected"]',
    );
    connectedTab?.addEventListener("click", () => {
      localState.connectedOnly = true;
      localState.providerFilter = "all";
      renderProvidersPanel();
    });
    dom.btnProviderAdd.addEventListener("click", () => {
      localState.providerAddOpen = !localState.providerAddOpen;
      if (localState.providerAddOpen) {
        resetCustomProviderAddForm();
        syncCustomProviderAddFormUi();
        dom.inpCustomProvName.focus();
      } else {
        syncCustomProviderAddFormUi();
      }
    });
    dom.btnProviderAddClose.addEventListener("click", () => {
      localState.providerAddOpen = false;
      syncCustomProviderAddFormUi();
    });
    dom.btnCustomProvCancel.addEventListener("click", () => {
      localState.providerAddOpen = false;
      resetCustomProviderAddForm();
      syncCustomProviderAddFormUi();
    });
    dom.inpCustomProvName.addEventListener("input", () => {
      if (!localState.customProvIdManuallyEdited) {
        dom.inpCustomProvId.value = dom.inpCustomProvName.value.trim()
          ? slugifyProviderId(dom.inpCustomProvName.value)
          : "";
      }
    });
    dom.inpCustomProvId.addEventListener("input", () => {
      localState.customProvIdManuallyEdited = dom.inpCustomProvId.value.trim().length > 0;
    });
    dom.inpCustomProvBaseUrl.addEventListener("input", () => {
      syncCustomProviderAddFormUi();
    });
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      cb.addEventListener("change", () => syncCustomProviderAddFormUi());
    }
    dom.btnCustomProvSubmit.addEventListener("click", () => void handleSubmitCustomProviderAdd());
  }

  return {
    bindEvents,
    render: renderProvidersPanel,
    prepareForOpen,
    setSelection,
  };
}
