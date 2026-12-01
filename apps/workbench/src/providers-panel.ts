import {
  DEFAULT_CLAUDE_CODE_SETTINGS,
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
  type ProviderCapability,
  type ProviderCatalogEntry,
  type SpeechAdapterProtocol,
} from "@pressmake/protocol";
import {
  applyMediaDefaultChange,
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
  configuredProviders: string[];
  readonly customLlmModelsById: Map<string, ByokModelDiscoveryResult>;
}

interface ProviderPanelActions {
  getActiveConversationModelSummary(): string;
  getEffectiveMediaCapabilities(): MediaCapabilitiesStatus;
  openAgentTab(engine?: AiEngineMode): void;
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
    probeClaudeCodeSettings,
    probeCodexSettings,
    refreshMediaCapabilities,
    renderByokPresetFields,
    updateAiFooterChrome,
    updateSettingsNavBadges,
  } = actions;

  const localState = {
    providerFilter: "all" as ProviderCapabilityFilter,
    providerSearch: "",
    expandedProviderId: null as string | null,
    providerAddOpen: false,
    customProvIdManuallyEdited: false,
    providerTestStatusById: new Map<string, string>(),
  };

  function getProviderAvatarText(provider: ProviderCatalogEntry): string {
    switch (provider.id) {
      case "openai":
        return "O";
      case "google":
        return "G";
      case "anthropic":
        return "A";
      case "deepseek":
        return "DS";
      case "openrouter":
        return "OR";
      case "codex-cli":
        return "CX";
      case "claude-code":
        return "CC";
      case "pressmake-procedural":
        return "♪";
      default: {
        const cleaned = provider.displayName.trim();
        const ascii = cleaned.replace(/[^A-Za-z0-9]/g, "");
        if (ascii.length >= 2) return ascii.slice(0, 2).toUpperCase();
        return cleaned.slice(0, 1).toUpperCase() || "P";
      }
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
      fallbackAutoLabel?: string;
      subRow?: boolean;
    },
  ): void {
    const row = document.createElement("div");
    row.className = opts.subRow ? "provider-default-row sub-row" : "provider-default-row";

    const labelEl = document.createElement("span");
    labelEl.className = "provider-default-label";
    labelEl.textContent = opts.label;

    const ctrl = document.createElement("div");
    ctrl.className = "provider-default-control";

    const hasBuiltinAuto = Boolean(opts.fallbackAutoLabel);
    if (opts.models.length === 0 && !hasBuiltinAuto) {
      const empty = document.createElement("span");
      empty.className = "provider-default-empty";
      empty.textContent = "先连接一个支持它的服务商";
      ctrl.appendChild(empty);
    } else {
      const sel = document.createElement("select");
      sel.className = "text-field provider-default-select";
      sel.dataset.defaultCapability = opts.capability;

      const autoOpt = document.createElement("option");
      autoOpt.value = "";
      const autoName = opts.resolvedDefault
        ? formatCapabilityModelLabel(opts.resolvedDefault)
        : opts.fallbackAutoLabel ?? "自动";
      autoOpt.textContent = `自动 · ${autoName}`;
      sel.appendChild(autoOpt);

      // Group options cleanly by provider
      const byProvider = new Map<string, { name: string; items: CapabilityModelOption[] }>();
      for (const m of opts.models) {
        let bucket = byProvider.get(m.providerId);
        if (!bucket) {
          bucket = { name: m.providerName, items: [] };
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
            opt.textContent = m.displayName;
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
      ctrl.appendChild(sel);
    }

    row.append(labelEl, ctrl);
    container.appendChild(row);
  }

  function renderDefaultModelsCard(caps: MediaCapabilitiesStatus): void {
    dom.providerDefaultsRows.innerHTML = "";
    const configured = settingsState.aiSettings.mediaDefaults ?? caps.configuredDefaults ?? {};

    // 1. Conversation model row -> jumps directly to Agent tab
    const chatRow = document.createElement("div");
    chatRow.className = "provider-default-row";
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

    appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
      label: "图片",
      capability: "image",
      models: caps.availableModels.image,
      resolvedDefault: caps.resolvedDefaults.image,
      configuredRef: configured.image,
    });

    // 3. Audio subgroup: 配音 / 音效 / 音乐
    const audioHeader = document.createElement("div");
    audioHeader.className = "provider-default-group-header";
    audioHeader.textContent = "音频";
    dom.providerDefaultsRows.appendChild(audioHeader);

    appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
      label: "配音",
      capability: "speech",
      models: caps.availableModels.speech,
      resolvedDefault: caps.resolvedDefaults.speech,
      configuredRef: configured.speech,
      subRow: true,
    });
    appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
      label: "音效",
      capability: "sfx",
      models: caps.availableModels.sfx,
      resolvedDefault: caps.resolvedDefaults.sfx,
      configuredRef: configured.sfx,
      fallbackAutoLabel: "内置程序化音频",
      subRow: true,
    });
    appendCapabilityDefaultSelectRow(dom.providerDefaultsRows, {
      label: "音乐",
      capability: "music",
      models: caps.availableModels.music,
      resolvedDefault: caps.resolvedDefaults.music,
      configuredRef: configured.music,
      fallbackAutoLabel: "内置程序化音频",
      subRow: true,
    });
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
      } else {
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
          } else {
            await probeClaudeCodeSettings(true);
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
      const binSpan = document.createElement("span");
      binSpan.textContent = `自定义 ${provider.displayName} 可执行路径（留空自动发现）`;
      const binInput = document.createElement("input");
      binInput.className = "text-field";
      binInput.type = "text";
      binInput.placeholder = isCodex ? "/opt/homebrew/bin/codex" : "/opt/homebrew/bin/claude";
      binInput.value = isCodex
        ? settingsState.aiSettings.codex.binaryPath ?? ""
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
      jumpBtn.textContent = "在 Agent 中管理模型与权限 →";
      jumpBtn.addEventListener("click", () => {
        openAgentTab(isCodex ? "codex-cli" : "claude-code");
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
      const keyBadge = document.createElement("span");
      keyBadge.className = provider.hasSecret ? "secret-badge saved" : "secret-badge";
      keyBadge.textContent = provider.hasSecret ? "已独立加密保存" : "未保存";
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
        imgModelsInput.placeholder = "例如：gpt-image-1, dall-e-3";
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
        speechModelsInput.placeholder = "例如：gpt-4o-mini-tts, tts-1";
        mLbl.append(mSp, speechModelsInput);

        const vLbl = document.createElement("label");
        vLbl.className = "field-label";
        const vSp = document.createElement("span");
        vSp.textContent = "默认音色（可选）";
        speechVoiceInput = document.createElement("input");
        speechVoiceInput.className = "text-field";
        speechVoiceInput.type = "text";
        speechVoiceInput.value = override?.defaultSpeechVoice ?? provider.defaultSpeechVoice ?? "";
        speechVoiceInput.placeholder = provider.speechProtocol === "gemini-tts" ? "Sadaltager" : "coral";
        vLbl.append(vSp, speechVoiceInput);

        grid.append(mLbl, vLbl);
        drawer.appendChild(grid);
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

      const testBtn = document.createElement("button");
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
          localState.providerTestStatusById.set(provider.id, msg);
          testStatus.textContent = msg;
          if (pendingKey) {
            await refreshMediaCapabilities();
            renderProvidersPanel();
          }
        } catch (err) {
          const msg = `测试异常：${err instanceof Error ? err.message : String(err)}`;
          localState.providerTestStatusById.set(provider.id, msg);
          testStatus.textContent = msg;
        }
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = "保存配置";
      saveBtn.addEventListener("click", async () => {
        try {
          const pendingKey = keyInput.value.trim();
          if (pendingKey) {
            const res = await desktop.setProviderSecret({ providerId: provider.id, secret: pendingKey });
            connections.configuredProviders = res.configuredProviders;
            keyInput.value = "";
          }
          const customBase = baseUrlInput.value.trim();
          if (customBase && !/^https?:\/\//i.test(customBase)) {
            shell.showToast("Base URL 必须以 http:// 或 https:// 开头");
            return;
          }
          const imgList = imgModelsInput ? parseModelIdList(imgModelsInput.value) : undefined;
          const speechList = speechModelsInput ? parseModelIdList(speechModelsInput.value) : undefined;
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
      right.append(testBtn, saveBtn);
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
    for (const cap of ["llm", "image", "speech"] as const) {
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
        localState.providerTestStatusById.set(provider.id, msg);
        statusLine.textContent = msg;
      } catch (err) {
        const msg = `测试异常：${err instanceof Error ? err.message : String(err)}`;
        localState.providerTestStatusById.set(provider.id, msg);
        statusLine.textContent = msg;
      }
    });

    const syncVisibility = () => {
      const hasLlm = Boolean(capInputs.get("llm")?.checked);
      llmGrid.classList.toggle("hidden", !hasLlm);
      testBtn.classList.toggle("hidden", !hasLlm);
      imgGrid.classList.toggle("hidden", !capInputs.get("image")?.checked);
      const hasSp = Boolean(capInputs.get("speech")?.checked);
      speechGrid.classList.toggle("hidden", !hasSp);
      voiceLbl.classList.toggle("hidden", !hasSp);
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
          llmModelsRaw: llmModelsInput.value,
          imageModelsRaw: imgModelsInput.value,
          speechModelsRaw: speechModelsInput.value,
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

  function renderProviderCard(provider: ProviderCatalogEntry): HTMLElement {
    const isExpanded = localState.expandedProviderId === provider.id;
    const wrap = document.createElement("div");
    wrap.className = isExpanded ? "provider-card-wrap expanded" : "provider-card-wrap";
    wrap.dataset.providerId = provider.id;

    const card = document.createElement("div");
    card.className = "provider-card";

    const left = document.createElement("div");
    left.className = "provider-card-left";

    const avatar = document.createElement("div");
    avatar.className = `provider-avatar kind-${provider.kind}`;
    avatar.textContent = getProviderAvatarText(provider);

    const info = document.createElement("div");
    info.className = "provider-card-info";

    const nameRow = document.createElement("div");
    nameRow.className = "provider-card-name-row";
    const nameEl = document.createElement("span");
    nameEl.className = "provider-card-name";
    nameEl.textContent = provider.displayName;
    nameRow.appendChild(nameEl);

    if (provider.statusHint) {
      const statusBadge = document.createElement("span");
      statusBadge.className = provider.connected && provider.enabled ? "secret-badge saved" : "secret-badge";
      statusBadge.textContent = provider.statusHint;
      nameRow.appendChild(statusBadge);
    }

    const desc = document.createElement("div");
    desc.className = "provider-card-desc";
    desc.textContent = provider.description;

    const tags = document.createElement("div");
    tags.className = "provider-cap-tags";
    for (const cap of provider.capabilities) {
      const tag = document.createElement("span");
      tag.className = `provider-cap-tag cap-${cap}`;
      tag.textContent = PROVIDER_CAPABILITY_LABELS[cap] ?? cap;
      tags.appendChild(tag);
    }
    if (!provider.builtIn) {
      const customTag = document.createElement("span");
      customTag.className = "provider-cap-tag cap-custom";
      customTag.textContent = "自定义";
      tags.appendChild(customTag);
    }

    info.append(nameRow, desc, tags);
    left.append(avatar, info);

    const actions = document.createElement("div");
    actions.className = "provider-card-actions";

    // Accessible Toggle Switch
    const switchLabel = document.createElement("label");
    switchLabel.className = "pm-switch";
    switchLabel.title = provider.enabled ? `停用 ${provider.displayName}` : `启用 ${provider.displayName}`;
    const switchInput = document.createElement("input");
    switchInput.type = "checkbox";
    switchInput.checked = provider.connected ? provider.enabled : false;
    switchInput.setAttribute("aria-label", `启用 ${provider.displayName}`);
    switchInput.addEventListener("change", () => {
      void handleToggleProviderEnabled(provider, switchInput.checked);
    });
    const switchTrack = document.createElement("span");
    switchTrack.className = "pm-switch-track";
    switchLabel.append(switchInput, switchTrack);

    // Gear config button
    const gearBtn = document.createElement("button");
    gearBtn.type = "button";
    gearBtn.className = isExpanded ? "provider-gear-btn active" : "provider-gear-btn";
    gearBtn.title = `配置 ${provider.displayName}`;
    gearBtn.setAttribute("aria-label", `配置 ${provider.displayName}`);
    gearBtn.setAttribute("aria-expanded", String(isExpanded));
    gearBtn.textContent = "⚙";
    gearBtn.addEventListener("click", () => {
      localState.expandedProviderId = isExpanded ? null : provider.id;
      renderProvidersPanel();
    });

    actions.append(switchLabel, gearBtn);
    card.append(left, actions);
    wrap.appendChild(card);

    if (isExpanded) {
      wrap.appendChild(buildProviderConfigDrawer(provider));
    }
    return wrap;
  }

  function syncCustomProviderAddFormUi(): void {
    dom.providerAddCard.classList.toggle("hidden", !localState.providerAddOpen);
    const checked = new Set<string>();
    for (const cb of dom.customProvCaps.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      if (cb.checked) checked.add(cb.value);
    }
    dom.customProvLlmFields.classList.toggle("hidden", !checked.has("llm"));
    dom.customProvImageFields.classList.toggle("hidden", !checked.has("image"));
    dom.customProvSpeechFields.classList.toggle("hidden", !checked.has("speech"));

    const url = dom.inpCustomProvBaseUrl.value.trim();
    if (isLoopbackBaseUrl(url)) {
      dom.customProvKeyHint.textContent =
        "检测到本机 loopback 地址（localhost / 127.0.0.1），API Key 可留空直接连接。";
    } else {
      dom.customProvKeyHint.textContent =
        "支持任意 OpenAI 兼容中转或本机开源推理服务（如 Ollama / vLLM / Kokoro / Fish Speech）；填写 Key 将独立加密存储于系统钥匙串。";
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
        llmModelsRaw: dom.inpCustomProvLlmModels.value,
        imageModelsRaw: dom.inpCustomProvImageModels.value,
        speechModelsRaw: dom.inpCustomProvSpeechModels.value,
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

    // Sync capability filter pills active state
    for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
      const active = pill.dataset.capFilter === localState.providerFilter;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-selected", String(active));
    }
    if (dom.inpProviderSearch.value !== localState.providerSearch) {
      dom.inpProviderSearch.value = localState.providerSearch;
    }
    syncCustomProviderAddFormUi();
    renderDefaultModelsCard(caps);

    const { connected, available } = filterProvidersCatalog(caps.providers, {
      filter: localState.providerFilter,
      query: localState.providerSearch,
    });

    dom.providersConnectedCount.textContent = String(connected.length);
    dom.providersConnectedSection.classList.toggle("hidden", connected.length === 0);
    dom.providersConnectedList.innerHTML = "";
    for (const p of connected) {
      dom.providersConnectedList.appendChild(renderProviderCard(p));
    }

    dom.providersAvailableCount.textContent = String(available.length);
    dom.providersAvailableSection.classList.toggle("hidden", available.length === 0);
    dom.providersAvailableList.innerHTML = "";
    for (const p of available) {
      dom.providersAvailableList.appendChild(renderProviderCard(p));
    }

    dom.providersEmptyState.classList.toggle("hidden", connected.length + available.length > 0);
    updateSettingsNavBadges();
  }

  function setSelection(filter?: ProviderCapabilityFilter, expandedProviderId?: string | null): void {
    if (filter) localState.providerFilter = filter;
    if (expandedProviderId !== undefined) localState.expandedProviderId = expandedProviderId;
  }

  function prepareForOpen(filter: ProviderCapabilityFilter | undefined, expandedProviderId: string | null): void {
    setSelection(filter, expandedProviderId);
    localState.providerAddOpen = false;
    resetCustomProviderAddForm();
  }

  function bindEvents(): void {
    dom.inpProviderSearch.addEventListener("input", () => {
      localState.providerSearch = dom.inpProviderSearch.value;
      renderProvidersPanel();
    });
    for (const pill of dom.providerCapFilters.querySelectorAll<HTMLButtonElement>("[data-cap-filter]")) {
      pill.addEventListener("click", () => {
        const filter = pill.dataset.capFilter as ProviderCapabilityFilter | undefined;
        if (!filter) return;
        localState.providerFilter = filter;
        renderProvidersPanel();
      });
    }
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
