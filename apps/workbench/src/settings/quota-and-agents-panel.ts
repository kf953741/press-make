import type {
  AcpDiscoveryStatus,
  AiEngineMode,
  ByokPresetId,
} from "@pressmake/protocol";
import { resolveClaudeCodeModelEfforts, resolveCodexModelEfforts, sanitizeEffortForModel } from "../model-switcher/effort-catalog.js";
import {
  getActiveConversationModelSummaryFrom,
  getAntigravitySettingsFrom,
  getAntigravitySupportedEffortsFrom,
  getConnectedCustomLlmProvidersFrom,
  hasConfiguredByokProviderFrom,
} from "./agent-persistence.js";
import {
  AGENT_ENGINE_TITLES,
  EFFORT_TOOLTIPS_ZH,
  FALLBACK_ANTIGRAVITY_MODELS,
  FALLBACK_CLAUDE_CODE_MODELS,
  THINKING_SHORT_LABELS,
  type AgentOverviewRowSpec,
  type QuotaBarItem,
  type SettingsLocalState,
  type SettingsModalContext,
  type SettingsModalTab,
} from "./types.js";

export function extractAntigravityQuotaBars(
  st: AcpDiscoveryStatus | null,
  selectedModelId?: string,
  maxItems = 2,
): QuotaBarItem[] {
  const rawGroups = st?.quotas ?? (st as ({ quotaGroups?: AcpDiscoveryStatus["quotas"] } | null))?.quotaGroups;
  if (!rawGroups || rawGroups.length === 0) return [];
  const resolveGroupName = (group: unknown): string => {
    if (!group || typeof group !== "object") return "";
    const record = group as { name?: unknown; groupName?: unknown };
    if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
    if (typeof record.groupName === "string" && record.groupName.trim()) return record.groupName.trim();
    return "Quota";
  };
  const modelLower = (selectedModelId ?? "").toLowerCase();
  const sortedGroups = [...rawGroups].sort((a, b) => {
    const aMatch = modelLower && resolveGroupName(a).toLowerCase().includes(modelLower.split("-")[0] || "") ? -1 : 0;
    const bMatch = modelLower && resolveGroupName(b).toLowerCase().includes(modelLower.split("-")[0] || "") ? -1 : 0;
    return aMatch - bMatch;
  });
  const priority = (w: string): number => {
    const lw = w.toLowerCase();
    if (lw.includes("5h") || lw.includes("hour")) return 0;
    if (lw.includes("week")) return 1;
    return 2;
  };
  const items: QuotaBarItem[] = [];
  const seenWindows = new Set<string>();
  const dedupeByWindow = maxItems <= 2;
  for (const group of sortedGroups) {
    const groupName = resolveGroupName(group);
    const sortedBuckets = [...(group?.buckets ?? [])].sort((a, b) =>
      priority(typeof a?.window === "string" ? a.window : "") -
      priority(typeof b?.window === "string" ? b.window : ""),
    );
    for (const bucket of sortedBuckets) {
      if (!bucket || typeof bucket.window !== "string" || typeof bucket.remainingFraction !== "number") continue;
      const key = dedupeByWindow ? bucket.window.toLowerCase() : `${groupName}:${bucket.window}`;
      if (seenWindows.has(key)) continue;
      seenWindows.add(key);
      items.push({
        groupName,
        window: bucket.window,
        pct: Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100))),
        ...(bucket.resetTime ? { resetTime: bucket.resetTime } : {}),
      });
    }
  }
  return items.slice(0, maxItems);
}

export function formatQuotaWindowShort(rawWindow: unknown): string {
  if (typeof rawWindow !== "string") return "配额";
  const trimmed = rawWindow.trim();
  if (!trimmed) return "配额";
  const lower = trimmed.toLowerCase();
  if (lower.includes("week")) return "周";
  if (lower.includes("5h")) return "5h";
  if (lower.includes("24h") || lower.includes("day")) return "日";
  return trimmed;
}

export function normalizeQuotaItem(item: Partial<QuotaBarItem> | null | undefined): QuotaBarItem {
  const groupName = typeof item?.groupName === "string" && item.groupName.trim() ? item.groupName.trim() : "Quota";
  const windowLabel = typeof item?.window === "string" && item.window.trim() ? item.window.trim() : "配额";
  const pct =
    typeof item?.pct === "number" && Number.isFinite(item.pct)
      ? Math.max(0, Math.min(100, Math.round(item.pct)))
      : 0;
  return {
    groupName,
    window: windowLabel,
    pct,
    ...(typeof item?.resetTime === "string" && item.resetTime.trim() ? { resetTime: item.resetTime.trim() } : {}),
  };
}

export function createQuotaInlineNode(item: QuotaBarItem, includeGroup = false): HTMLDivElement {
  const safe = normalizeQuotaItem(item);
  const wrap = document.createElement("div");
  wrap.className = "quota-inline";
  wrap.title = `${safe.groupName} · ${safe.window} 剩余 ${safe.pct}%${safe.resetTime ? `（重置：${safe.resetTime}）` : ""}`;
  const label = document.createElement("span");
  label.className = "quota-label";
  label.textContent = includeGroup
    ? `${safe.groupName} ${formatQuotaWindowShort(safe.window)} ${safe.pct}%`
    : `${formatQuotaWindowShort(safe.window)} ${safe.pct}%`;
  const track = document.createElement("div");
  track.className = "quota-track";
  const fill = document.createElement("div");
  fill.className = safe.pct <= 15 ? "quota-fill is-low" : safe.pct <= 30 ? "quota-fill is-warn" : "quota-fill";
  fill.style.width = `${safe.pct}%`;
  track.appendChild(fill);
  wrap.append(label, track);
  return wrap;
}

export function createQuotaMeterRightNode(item: QuotaBarItem): HTMLDivElement {
  const safe = normalizeQuotaItem(item);
  const shortWin = formatQuotaWindowShort(safe.window);
  const meter = document.createElement("div");
  meter.className = "quota-meter-right";
  meter.title = `${safe.groupName} · ${safe.window} 剩余 ${safe.pct}%${safe.resetTime ? `（重置：${safe.resetTime}）` : ""}`;
  meter.setAttribute("aria-label", `${shortWin} 配额剩余 ${safe.pct}%`);

  const top = document.createElement("div");
  top.className = "quota-meter-top";
  const lbl = document.createElement("span");
  lbl.className = "quota-meter-label";
  lbl.textContent = shortWin;
  const pctEl = document.createElement("span");
  pctEl.className = "quota-meter-pct";
  pctEl.textContent = `${safe.pct}%`;
  top.append(lbl, pctEl);

  const track = document.createElement("div");
  track.className = "quota-meter-track quota-track";
  const fill = document.createElement("div");
  fill.className =
    safe.pct <= 15
      ? "quota-meter-fill quota-fill is-low"
      : safe.pct <= 30
        ? "quota-meter-fill quota-fill is-warn"
        : "quota-meter-fill quota-fill";
  fill.style.width = `${safe.pct}%`;
  track.appendChild(fill);

  meter.append(top, track);
  return meter;
}

export interface AgentsPanelCallbacks {
  isAiReady(): boolean;
  markInteraction(): void;
  openAgentDetail(engine: AiEngineMode): void;
  setAiModalTab(tab: SettingsModalTab): void;
  persistAgentSettingsNow(opts?: {
    overrideActiveEngine?: AiEngineMode;
    promoteSelectedByok?: boolean;
    refreshCaps?: boolean;
    toast?: string;
  }): Promise<void>;
  triggerImmediateAgentAutosave(opts?: {
    overrideActiveEngine?: AiEngineMode;
    promoteSelectedByok?: boolean;
    refreshCaps?: boolean;
    toast?: string;
  }): void;
  persistPendingByokSecretIfPresent(providerId: string): Promise<boolean>;
  renderByokPresetFields(presetId: ByokPresetId, keepExistingValues?: boolean): void;
  updateSettingsNavBadges(): void;
  renderProvidersIfOpen(): void;
}

export function createAgentsPanelController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: AgentsPanelCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { settings: settingsState } = state;

  let agentBrandGradSeq = 0;

  function createAgentBrandMark(
    brand: "antigravity" | "codex" | "claude" | "byok" | "instructions",
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "brand-mark-bare";
    box.dataset.brand = brand;
    box.setAttribute("aria-hidden", "true");
    switch (brand) {
      case "antigravity": {
        const gid = `pm-ag-grad-a-${++agentBrandGradSeq}`;
        const gid2 = `pm-ag-grad-b-${agentBrandGradSeq}`;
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
      case "byok":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8.5" cy="15.5" r="3.5"/><path d="M11.2 12.8L19.5 4.5"/><path d="M16.5 7.5l2.5 2.5"/><path d="M14 10l2 2"/></svg>';
        break;
      case "instructions":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 3 14 8 19 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/></svg>';
        break;
    }
    return box;
  }

  async function setDefaultConversationEngine(engine: AiEngineMode): Promise<void> {
    if (engine === "codex-cli") {
      if (dom.chkCodexEnabled) dom.chkCodexEnabled.checked = true;
      await callbacks.persistAgentSettingsNow({
        overrideActiveEngine: "codex-cli",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Codex CLI（${dom.selCodexModel?.value || settingsState.aiSettings.codex.modelId || "默认模型"}）`,
      });
      return;
    }
    if (engine === "claude-code") {
      if (dom.chkClaudeEnabled) dom.chkClaudeEnabled.checked = true;
      await callbacks.persistAgentSettingsNow({
        overrideActiveEngine: "claude-code",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Claude Code CLI（${dom.selClaudeModel?.value || settingsState.aiSettings.claudeCode?.modelId || "默认模型"}）`,
      });
      return;
    }
    if (engine === "acp-cli") {
      if (dom.chkAntigravityEnabled) dom.chkAntigravityEnabled.checked = true;
      await callbacks.persistAgentSettingsNow({
        overrideActiveEngine: "acp-cli",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Antigravity CLI（${dom.selAntigravityModel?.value || getAntigravitySettingsFrom(settingsState.aiSettings).modelId || "默认模型"}）`,
      });
      return;
    }
    let targetPresetId = (dom.selByokPreset?.value || settingsState.aiSettings.byok.presetId || "openai") as ByokPresetId;
    let targetPreset = localState.byokPresets.find((p) => p.id === targetPresetId);
    let targetProviderId = targetPreset?.providerId ?? targetPresetId;

    if (localState.agentViewMode === "detail" && localState.agentEngineTab === "pi-byok") {
      try {
        await callbacks.persistPendingByokSecretIfPresent(targetProviderId);
      } catch (err) {
        shell.showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else if (!hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, targetProviderId)) {
      const fallbackPreset = localState.byokPresets.find((p) =>
        hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, p.providerId),
      );
      if (fallbackPreset) {
        targetPresetId = fallbackPreset.id;
        targetPreset = fallbackPreset;
        targetProviderId = fallbackPreset.providerId;
        if (dom.selByokPreset) {
          dom.selByokPreset.value = targetPresetId;
          callbacks.renderByokPresetFields(targetPresetId, false);
        }
      }
    }

    if (!hasConfiguredByokProviderFrom(settingsState.aiSettings, localState.configuredProviders, targetProviderId)) {
      callbacks.openAgentDetail("pi-byok");
      dom.inpByokSecret?.focus();
      shell.showToast("请先粘贴 API Key，再设为默认引擎");
      return;
    }

    await callbacks.persistAgentSettingsNow({
      overrideActiveEngine: "pi-byok",
      promoteSelectedByok: true,
      refreshCaps: true,
      toast: `已设为默认对话大脑：${targetPreset?.displayName ?? targetProviderId}（${dom.inpByokModel?.value.trim() || targetPreset?.defaultModelId || settingsState.aiSettings.byok.modelId}）`,
    });
  }

  function syncAgentDetailHeader(): void {
    const titleEl = document.getElementById("agent-detail-title");
    const setDefaultBtn = document.getElementById("btn-agent-set-default") as HTMLButtonElement | null;
    const engine = localState.agentEngineTab;
    if (titleEl) {
      titleEl.textContent = AGENT_ENGINE_TITLES[engine];
    }
    if (!setDefaultBtn) return;
    const activeEngine = settingsState.aiSettings.activeEngine;
    let isCurrentDefault = false;
    if (engine === "codex-cli") {
      isCurrentDefault = activeEngine === "codex-cli" && Boolean(settingsState.aiSettings.codex.enabled);
    } else if (engine === "claude-code") {
      isCurrentDefault = activeEngine === "claude-code" && Boolean(settingsState.aiSettings.claudeCode?.enabled);
    } else if (engine === "acp-cli") {
      isCurrentDefault = activeEngine === "acp-cli" && Boolean(getAntigravitySettingsFrom(settingsState.aiSettings).enabled);
    } else {
      const viewedPresetId = dom.selByokPreset?.value as ByokPresetId | undefined;
      const viewedPreset = localState.byokPresets.find((p) => p.id === viewedPresetId);
      const viewedProviderId = viewedPreset?.providerId ?? viewedPresetId;
      isCurrentDefault =
        activeEngine === "pi-byok" &&
        callbacks.isAiReady() &&
        (!viewedProviderId || settingsState.aiSettings.byok.providerId === viewedProviderId);
    }
    setDefaultBtn.disabled = isCurrentDefault;
    setDefaultBtn.className = isCurrentDefault ? "outline-btn" : "primary-btn";
    setDefaultBtn.textContent = isCurrentDefault ? "当前默认引擎" : "设为默认引擎";
  }

  function renderAgentOverviewList(): void {
    const listEl = document.getElementById("agent-overview-list");
    if (!listEl) return;
    listEl.replaceChildren();

    const agSettings = getAntigravitySettingsFrom(settingsState.aiSettings);
    const agSt = localState.antigravityStatus;
    const agReady = Boolean(agSt?.found && agSt.compatible && agSt.signedIn);
    const codexSt = localState.codexStatus;
    const codexReady = Boolean(codexSt?.found && codexSt.compatible && codexSt.signedIn);
    const claudeSt = localState.claudeStatus;
    const claudeReady = Boolean(claudeSt?.found && claudeSt.compatible && claudeSt.signedIn);
    const byokConfiguredCount = localState.configuredProviders.filter((id) => {
      const custom = (settingsState.aiSettings.customProviders ?? []).find((c) => c.id === id);
      if (custom) return custom.enabled !== false && custom.capabilities.includes("llm");
      return localState.byokPresets.some((p) => p.providerId === id) && settingsState.aiSettings.providers?.[id]?.enabled !== false;
    }).length + getConnectedCustomLlmProvidersFrom(settingsState.aiSettings, localState.configuredProviders).filter(
      (c) => !localState.configuredProviders.includes(c.id),
    ).length;
    const byokReady = byokConfiguredCount > 0;

    const activeEngine = settingsState.aiSettings.activeEngine;

    const localSubscriptionRows: AgentOverviewRowSpec[] = [
      {
        engine: "acp-cli",
        brand: "antigravity",
        title: "Antigravity CLI",
        isDefault: activeEngine === "acp-cli" && Boolean(agSettings.enabled),
        enabled: Boolean(agSettings.enabled),
        ready: agReady,
        needsLogin: Boolean(agSt?.found && agSt.compatible && !agSt.signedIn),
        statusLine: !agSt
          ? "检测中…"
          : agReady
            ? `${agSt.models.find((m) => m.id === agSettings.modelId)?.displayName ?? agSettings.modelId ?? "默认模型"}${agSettings.effort ? ` · ${THINKING_SHORT_LABELS[agSettings.effort] ?? agSettings.effort}` : ""}${!agSettings.enabled ? " · 已停用" : ""}`
            : agSt.found && !agSt.compatible
              ? `版本不兼容 (${agSt.version ?? ""})`
              : agSt.found && !agSt.signedIn
                ? "待登录 · 在终端运行 agy auth login"
                : "未安装 · 点击查看配置指引",
        quotaItems: extractAntigravityQuotaBars(agSt, agSettings.modelId ?? "", 2),
      },
      {
        engine: "codex-cli",
        brand: "codex",
        title: "Codex CLI",
        isDefault: activeEngine === "codex-cli" && Boolean(settingsState.aiSettings.codex.enabled),
        enabled: Boolean(settingsState.aiSettings.codex.enabled),
        ready: codexReady,
        needsLogin: Boolean(codexSt?.found && codexSt.compatible && !codexSt.signedIn),
        statusLine: !codexSt
          ? "检测中…"
          : codexReady
            ? `${codexSt.models.find((m) => m.id === settingsState.aiSettings.codex.modelId)?.displayName ?? settingsState.aiSettings.codex.modelId ?? "默认模型"}${settingsState.aiSettings.codex.reasoningEffort ? ` · ${THINKING_SHORT_LABELS[settingsState.aiSettings.codex.reasoningEffort] ?? settingsState.aiSettings.codex.reasoningEffort}` : ""}${!settingsState.aiSettings.codex.enabled ? " · 已停用" : " · 本机已就绪"}`
            : codexSt.found && !codexSt.compatible
              ? `版本不兼容 (${codexSt.version ?? ""})`
              : codexSt.found && !codexSt.signedIn
                ? "待登录 · 在终端运行 codex login"
                : "未安装 · 点击查看配置指引",
      },
      {
        engine: "claude-code",
        brand: "claude",
        title: "Claude Code CLI",
        isDefault: activeEngine === "claude-code" && Boolean(settingsState.aiSettings.claudeCode?.enabled),
        enabled: Boolean(settingsState.aiSettings.claudeCode?.enabled),
        ready: claudeReady,
        needsLogin: Boolean(claudeSt?.found && claudeSt.compatible && !claudeSt.signedIn),
        statusLine: !claudeSt
          ? "检测中…"
          : claudeReady
            ? `${claudeSt.models.find((m) => m.id === settingsState.aiSettings.claudeCode?.modelId)?.displayName ?? settingsState.aiSettings.claudeCode?.modelId ?? "默认模型"}${settingsState.aiSettings.claudeCode?.effort ? ` · ${THINKING_SHORT_LABELS[settingsState.aiSettings.claudeCode.effort] ?? settingsState.aiSettings.claudeCode.effort}` : ""}${!settingsState.aiSettings.claudeCode?.enabled ? " · 已停用" : " · 本机已就绪"}`
            : claudeSt.found && !claudeSt.compatible
              ? `版本不兼容 (${claudeSt.version ?? ""})`
              : claudeSt.found && !claudeSt.signedIn
                ? "待登录 · 在终端运行 claude login"
                : "未安装 · 点击查看配置指引",
      },
    ];

    const byokRowSpec: AgentOverviewRowSpec = {
      engine: "pi-byok",
      brand: "byok",
      title: "自带 API Key",
      isDefault: activeEngine === "pi-byok" && callbacks.isAiReady(),
      enabled: activeEngine === "pi-byok" && callbacks.isAiReady(),
      ready: byokReady,
      needsLogin: false,
      statusLine: (() => {
        if (activeEngine === "pi-byok" && callbacks.isAiReady()) {
          return getActiveConversationModelSummaryFrom(settingsState.aiSettings, localState);
        }
        if (byokConfiguredCount > 0) {
          return `已配置 ${byokConfiguredCount} 个服务商 · OpenAI / Gemini / DeepSeek`;
        }
        return "OpenAI / Gemini / Claude / DeepSeek 或自定义网关";
      })(),
    };

    const buildEngineRow = (item: AgentOverviewRowSpec): HTMLDivElement => {
      const row = document.createElement("div");
      row.className = "settings-drill-row settings-group-row";
      row.dataset.overviewEngine = item.engine;
      if (item.isDefault) row.dataset.isDefault = "true";
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.setAttribute("aria-label", `配置 ${item.title}`);

      const left = document.createElement("div");
      left.className = "settings-row-left";
      const mark = createAgentBrandMark(item.brand);

      const text = document.createElement("div");
      text.className = "settings-row-text";
      const titleLine = document.createElement("div");
      titleLine.className = "settings-row-title-line";
      const titleEl = document.createElement("strong");
      titleEl.className = "settings-row-title";
      titleEl.textContent = item.title;
      titleLine.appendChild(titleEl);

      const subLine = document.createElement("span");
      subLine.className = "settings-row-sub";
      subLine.textContent = item.statusLine;
      text.append(titleLine, subLine);
      left.append(mark, text);

      const right = document.createElement("div");
      right.className = "settings-row-right";

      if (item.quotaItems && item.quotaItems.length > 0) {
        const quotaGroup = document.createElement("div");
        quotaGroup.className = "quota-meters-group";
        for (const q of item.quotaItems.slice(0, 2)) {
          quotaGroup.appendChild(createQuotaMeterRightNode(q));
        }
        right.appendChild(quotaGroup);
      }

      const stopKeyBubble = (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") ev.stopPropagation();
      };

      if (item.isDefault) {
        const defPill = document.createElement("span");
        defPill.className = "settings-default-pill";
        defPill.textContent = "默认";
        right.appendChild(defPill);
      } else if (item.ready) {
        const setDefaultBtn = document.createElement("button");
        setDefaultBtn.type = "button";
        setDefaultBtn.className = "settings-set-default-btn";
        setDefaultBtn.textContent = "设为默认";
        setDefaultBtn.setAttribute("aria-label", `将 ${item.title} 设为默认对话大脑`);
        setDefaultBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          callbacks.markInteraction();
          setDefaultBtn.disabled = true;
          void setDefaultConversationEngine(item.engine);
        });
        setDefaultBtn.addEventListener("keydown", stopKeyBubble);
        right.appendChild(setDefaultBtn);
      } else {
        const actBtn = document.createElement("button");
        actBtn.type = "button";
        actBtn.className = "settings-connect-btn";
        actBtn.textContent = item.needsLogin ? "登录" : "配置";
        actBtn.setAttribute("aria-label", item.needsLogin ? `登录 ${item.title}` : `配置 ${item.title}`);
        actBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          callbacks.markInteraction();
          callbacks.openAgentDetail(item.engine);
        });
        actBtn.addEventListener("keydown", stopKeyBubble);
        right.appendChild(actBtn);
      }

      if (!item.needsLogin) {
        const chev = document.createElement("span");
        chev.className = "settings-row-chevron";
        chev.setAttribute("aria-hidden", "true");
        chev.textContent = "›";
        right.appendChild(chev);
      }

      row.append(left, right);
      row.addEventListener("click", () => {
        callbacks.markInteraction();
        callbacks.openAgentDetail(item.engine);
      });
      row.addEventListener("keydown", (ev) => {
        if (ev.target !== ev.currentTarget) return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          callbacks.markInteraction();
          callbacks.openAgentDetail(item.engine);
        }
      });
      return row;
    };

    const subSection = document.createElement("section");
    subSection.className = "settings-section-block";
    const subCaption = document.createElement("div");
    subCaption.className = "settings-section-caption";
    subCaption.textContent = "本机订阅";
    const subCard = document.createElement("div");
    subCard.className = "settings-group-card";
    for (const item of localSubscriptionRows) {
      subCard.appendChild(buildEngineRow(item));
    }
    subSection.append(subCaption, subCard);

    const keySection = document.createElement("section");
    keySection.className = "settings-section-block";
    const keyCaption = document.createElement("div");
    keyCaption.className = "settings-section-caption";
    keyCaption.textContent = "API Key 与指令";
    const keyCard = document.createElement("div");
    keyCard.className = "settings-group-card";
    keyCard.appendChild(buildEngineRow(byokRowSpec));

    const instrRow = document.createElement("div");
    instrRow.className = "settings-drill-row settings-group-row";
    instrRow.dataset.overviewAction = "global-instructions";
    instrRow.tabIndex = 0;
    instrRow.setAttribute("role", "button");
    instrRow.setAttribute("aria-label", "配置全局创作指令");

    const instrLeft = document.createElement("div");
    instrLeft.className = "settings-row-left";
    const instrMark = createAgentBrandMark("instructions");
    const instrText = document.createElement("div");
    instrText.className = "settings-row-text";
    const instrTitle = document.createElement("strong");
    instrTitle.className = "settings-row-title";
    instrTitle.textContent = "全局创作指令";
    const instrSub = document.createElement("span");
    instrSub.className = "settings-row-sub";
    const savedInstr = (settingsState.aiSettings.customInstructions ?? "").trim();
    if (savedInstr) {
      const firstLine = savedInstr.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const preview = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
      instrSub.textContent = `已配置（${savedInstr.length} 字）· ${preview}`;
    } else {
      instrSub.textContent = "设定语言偏好、画风倾向与双端手感规则";
    }
    instrText.append(instrTitle, instrSub);
    instrLeft.append(instrMark, instrText);

    const instrRight = document.createElement("div");
    instrRight.className = "settings-row-right";
    const instrChev = document.createElement("span");
    instrChev.className = "settings-row-chevron";
    instrChev.setAttribute("aria-hidden", "true");
    instrChev.textContent = "›";
    instrRight.appendChild(instrChev);

    const jumpToGlobalInstructions = () => {
      callbacks.markInteraction();
      callbacks.setAiModalTab("studio");
      requestAnimationFrame(() => {
        dom.inpGlobalCustomInstructions?.focus();
        dom.inpGlobalCustomInstructions?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    };
    instrRow.append(instrLeft, instrRight);
    instrRow.addEventListener("click", jumpToGlobalInstructions);
    instrRow.addEventListener("keydown", (ev) => {
      if (ev.target !== ev.currentTarget) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        jumpToGlobalInstructions();
      }
    });
    keyCard.appendChild(instrRow);
    keySection.append(keyCaption, keyCard);

    listEl.append(subSection, keySection);
  }

  function syncAgentViewVisibility(): void {
    const overviewEl = document.getElementById("agent-overview-view");
    const detailEl = document.getElementById("agent-detail-view");
    const isOverview = localState.agentViewMode === "overview";
    overviewEl?.classList.toggle("hidden", !isOverview);
    detailEl?.classList.toggle("hidden", isOverview);
    if (isOverview) {
      renderAgentOverviewList();
    } else {
      syncAgentDetailHeader();
    }
  }

  function renderCodexEffortOptions(modelId: string, preference: string | undefined): void {
    const levels = resolveCodexModelEfforts(modelId, localState.codexStatus);
    const options = ["", ...levels].map((level) => {
      const option = document.createElement("option");
      option.value = level;
      option.textContent = level ? `${THINKING_SHORT_LABELS[level] ?? level} (${level})` : "自动";
      return option;
    });
    dom.selCodexEffort.replaceChildren(...options);
    dom.selCodexEffort.value = sanitizeEffortForModel(preference, levels) ?? "";
  }

  function renderCodexStatusBox(initial?: { modelId: string; allowedMcpServers: readonly string[] }): void {
    const modelId = initial?.modelId ??
      (localState.codexModelEdited ? dom.selCodexModel.value : settingsState.aiSettings.codex.modelId ?? "");
    const renderedMcp = initial ? [] : [...dom.codexMcpList.querySelectorAll<HTMLInputElement>("input")];
    const selectedMcp = new Set(initial?.allowedMcpServers ?? renderedMcp.filter((el) => el.checked).map((el) => el.value));
    const st = localState.codexStatus;
    if (!st) {
      dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
      dom.codexStatusDetail.textContent = "自动复用本机已登录的 Codex / ChatGPT 订阅，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.codexStatusTitle.textContent = "未检测到本机 Codex CLI";
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请先安装 Codex 桌面端或 npm i -g @openai/codex。";
    } else if (!st.compatible) {
      dom.codexStatusTitle.textContent = `检测到 Codex ${st.version ?? ""}（协议不兼容）`;
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请升级 Codex CLI 后点击重新检测。";
    } else if (!st.signedIn) {
      dom.codexStatusTitle.textContent = `已检测到 Codex ${st.version ?? ""}（待登录）`;
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `codex login` 登录后点击重新检测。";
    } else {
      dom.codexStatusTitle.textContent = `已就绪 · Codex ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`;
      dom.codexStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length} 个模型 · 支持原生自动生图`;
    }

    dom.selCodexModel.innerHTML = "";
    const models = [...(st?.models ?? [])];
    if (modelId && !models.some((model) => model.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId, reasoningEfforts: [], serviceTiers: [] });
    }
    if (!models.length) models.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [], serviceTiers: [] });
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.displayName} (${m.id})`;
      dom.selCodexModel.appendChild(opt);
    }
    if (modelId) dom.selCodexModel.value = modelId;
    renderCodexEffortOptions(modelId, initial || !localState.codexModelEdited
      ? settingsState.aiSettings.codex.reasoningEffort : dom.selCodexEffort.value);

    const caps = st?.capabilities;
    const capLabels: string[] = [];
    if (caps?.apps) capLabels.push("Apps");
    if (caps?.hooks) capLabels.push("Hooks");
    if (caps?.multiAgent) capLabels.push("Multi-Agent");
    dom.codexCapabilitiesBadge.textContent = capLabels.length ? capLabels.join(" · ") : "标准能力";

    const allNames = Array.from(new Set([
      ...(st?.discoveredMcpServers ?? []), ...renderedMcp.map((el) => el.value), ...selectedMcp,
    ]));
    dom.codexMcpList.innerHTML = "";
    if (allNames.length === 0) {
      const empty = document.createElement("span");
      empty.className = "agent-muted";
      empty.textContent = "未在本机 Codex 配置中发现外部 MCP 服务器（所有外部 MCP 默认保持关闭）。";
      dom.codexMcpList.appendChild(empty);
    } else {
      for (const name of allNames) {
        const lbl = document.createElement("label");
        lbl.className = "codex-mcp-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = name;
        cb.checked = selectedMcp.has(name);
        cb.disabled = localState.aiModalProjectId === null;
        const txt = document.createElement("span");
        txt.textContent = name;
        lbl.append(cb, txt);
        dom.codexMcpList.appendChild(lbl);
      }
    }
    callbacks.updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeCodexSettings(forceRefresh = false): Promise<void> {
    const sequence = ++localState.codexProbeSequence;
    const binaryPath = dom.inpCodexBinary.value.trim();
    dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
    const isCurrent = () => sequence === localState.codexProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") && dom.inpCodexBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeCodexStatus({
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.codexStatus = status;
      renderCodexStatusBox();
      callbacks.renderProvidersIfOpen();
    } catch (err) {
      if (!isCurrent()) return;
      dom.codexStatusTitle.textContent = "检测失败";
      dom.codexStatusDetail.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function renderClaudeEffortPills(): void {
    const levels = resolveClaudeCodeModelEfforts(dom.selClaudeModel.value);
    localState.claudeEffortDraft = sanitizeEffortForModel(localState.claudeEffortDraft, levels) ?? "";
    for (const btn of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
      const val = btn.dataset.claudeEffort ?? "";
      const active = localState.claudeEffortDraft === val;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.disabled = Boolean(val) && !levels.some((level) => level === val);
    }
  }

  function renderClaudeCodeStatusBox(initialModelId?: string): void {
    const modelId =
      initialModelId ??
      (localState.claudeModelEdited ? dom.selClaudeModel.value : settingsState.aiSettings.claudeCode?.modelId ?? "");
    const st = localState.claudeStatus;
    if (!st) {
      dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
      dom.claudeStatusDetail.textContent = "自动检测本机 `claude` CLI 版本与登录状态，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.claudeStatusTitle.textContent = "未检测到本机 Claude Code CLI";
      dom.claudeStatusDetail.textContent =
        st.diagnostic ?? "请先安装 Claude Code CLI（npm i -g @anthropic-ai/claude-code），或下方填写自定义路径。";
    } else if (!st.compatible) {
      dom.claudeStatusTitle.textContent = `检测到 Claude Code ${st.version ?? ""}（协议不兼容）`;
      dom.claudeStatusDetail.textContent = st.diagnostic ?? "请升级 Claude Code CLI 后点击重新检测。";
    } else if (!st.signedIn) {
      dom.claudeStatusTitle.textContent = `已检测到 Claude Code ${st.version ?? ""}（待登录）`;
      dom.claudeStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `claude login` 登录后点击重新检测。";
    } else {
      const acct = [st.accountEmail, st.subscriptionType].filter(Boolean).join(" · ");
      dom.claudeStatusTitle.textContent = `已就绪 · Claude Code ${st.version ?? ""}${acct ? ` (${acct})` : ""}`;
      dom.claudeStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length || FALLBACK_CLAUDE_CODE_MODELS.length} 个可用模型`;
    }

    dom.selClaudeModel.innerHTML = "";
    const models: Array<{ id: string; displayName: string }> = [
      ...(st?.models?.length ? st.models : FALLBACK_CLAUDE_CODE_MODELS),
    ];
    if (modelId && !models.some((m) => m.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId });
    }
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
      dom.selClaudeModel.appendChild(opt);
    }
    if (modelId) dom.selClaudeModel.value = modelId;
    renderClaudeEffortPills();
    callbacks.updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeClaudeCodeSettings(forceRefresh = false): Promise<void> {
    if (typeof desktop.probeClaudeCodeStatus !== "function") {
      dom.claudeStatusTitle.textContent = "当前宿主暂未启用 Claude Code CLI 检测";
      return;
    }
    const sequence = ++localState.claudeProbeSequence;
    const binaryPath = dom.inpClaudeBinary.value.trim();
    dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
    const isCurrent = () =>
      sequence === localState.claudeProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") &&
      dom.inpClaudeBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeClaudeCodeStatus({
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.claudeStatus = status;
      renderClaudeCodeStatusBox();
      callbacks.renderProvidersIfOpen();
    } catch (err) {
      if (!isCurrent()) return;
      dom.claudeStatusTitle.textContent = "检测失败";
      dom.claudeStatusDetail.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function renderAntigravityEffortPills(): void {
    const supported = getAntigravitySupportedEffortsFrom(
      settingsState.aiSettings,
      localState,
      dom,
      dom.selAntigravityModel.value || getAntigravitySettingsFrom(settingsState.aiSettings).modelId || "",
    );
    if (localState.antigravityEffortDraft && !supported.includes(localState.antigravityEffortDraft)) {
      localState.antigravityEffortDraft = "";
    }
    dom.antigravityEffortPills.innerHTML = "";
    if (supported.length === 0) {
      const note = document.createElement("span");
      note.className = "agent-muted";
      note.textContent = "当前模型不支持调节推理力度";
      dom.antigravityEffortPills.appendChild(note);
      return;
    }
    const opts = [
      { value: "", label: "自动" },
      ...supported.map((v) => ({ value: v, label: THINKING_SHORT_LABELS[v] ?? v })),
    ];
    for (const opt of opts) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "switcher-thinking-pill";
      btn.dataset.antigravityEffort = opt.value;
      btn.title = EFFORT_TOOLTIPS_ZH[opt.value] ?? opt.value;
      const active = localState.antigravityEffortDraft === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.textContent = opt.label;
      btn.addEventListener("click", () => {
        localState.antigravityEffortDraft = opt.value;
        renderAntigravityEffortPills();
        callbacks.triggerImmediateAgentAutosave();
      });
      dom.antigravityEffortPills.appendChild(btn);
    }
  }

  function renderAntigravityStatusBox(initialModelId?: string): void {
    const modelId =
      initialModelId ??
      (localState.antigravityModelEdited
        ? dom.selAntigravityModel.value
        : getAntigravitySettingsFrom(settingsState.aiSettings).modelId ?? "");
    const st = localState.antigravityStatus;
    if (!st) {
      dom.antigravityStatusTitle.textContent = "正在检测本机 Antigravity CLI…";
      dom.antigravityStatusDetail.textContent =
        "自动检测本机 `agy` CLI 版本、ACP 协议与登录状态，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.antigravityStatusTitle.textContent = "未检测到本机 Antigravity CLI";
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请先安装 Google Antigravity CLI（`agy`），或在下方填写自定义可执行路径。";
    } else if (!st.compatible) {
      dom.antigravityStatusTitle.textContent = `检测到 Antigravity ${st.version ?? ""}（协议不兼容）`;
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请升级 Antigravity CLI 至支持 ACP v1 与 `--process-per-session` 的版本后重新检测。";
    } else if (!st.signedIn) {
      dom.antigravityStatusTitle.textContent = `已检测到 Antigravity ${st.version ?? ""}（待登录）`;
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请在终端运行 `agy auth login` 完成登录后点击重新检测。";
    } else {
      const tier = st.tierName ? ` (${st.tierName})` : "";
      dom.antigravityStatusTitle.textContent = `已就绪 · Antigravity ${st.version ?? ""}${tier}`;
      dom.antigravityStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length || FALLBACK_ANTIGRAVITY_MODELS.length} 个可用模型`;
    }

    const quotaBarsEl = document.getElementById("antigravity-quota-bars");
    const quotaItems = extractAntigravityQuotaBars(st, modelId, 4);
    if (quotaBarsEl) {
      quotaBarsEl.replaceChildren();
      for (const q of quotaItems) {
        quotaBarsEl.appendChild(createQuotaInlineNode(q, true));
      }
      quotaBarsEl.classList.toggle("hidden", quotaItems.length === 0);
    }
    if (st?.quotas && st.quotas.length > 0) {
      const parts = st.quotas
        .slice(0, 3)
        .map((group) => {
          const bucketSummary = group.buckets
            .slice(0, 2)
            .map((b) => `${b.window} ${Math.round(b.remainingFraction * 100)}%`)
            .join("/");
          return bucketSummary ? `${group.name} (${bucketSummary})` : group.name;
        })
        .filter(Boolean);
      dom.antigravityQuotaSummary.textContent = parts.length ? `配额剩余：${parts.join(" · ")}` : "";
      dom.antigravityQuotaSummary.classList.toggle("hidden", quotaItems.length > 0 || parts.length === 0);
    } else {
      dom.antigravityQuotaSummary.textContent = "";
      dom.antigravityQuotaSummary.classList.add("hidden");
    }

    dom.selAntigravityModel.innerHTML = "";
    const models: Array<{ id: string; displayName: string }> = [
      ...(st?.models?.length ? st.models : FALLBACK_ANTIGRAVITY_MODELS),
    ];
    if (modelId && !models.some((m) => m.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId });
    }
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
      dom.selAntigravityModel.appendChild(opt);
    }
    if (modelId) dom.selAntigravityModel.value = modelId;
    renderAntigravityEffortPills();
    callbacks.updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeAntigravitySettings(forceRefresh = false): Promise<void> {
    if (typeof desktop.probeAcpAgentStatus !== "function") {
      dom.antigravityStatusTitle.textContent = "当前宿主暂未启用 Antigravity CLI 检测";
      return;
    }
    const sequence = ++localState.antigravityProbeSequence;
    const binaryPath = dom.inpAntigravityBinary.value.trim();
    dom.antigravityStatusTitle.textContent = "正在检测本机 Antigravity CLI…";
    const isCurrent = () =>
      sequence === localState.antigravityProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") &&
      dom.inpAntigravityBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeAcpAgentStatus({
        agentId: "antigravity",
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.antigravityStatus = status;
      renderAntigravityStatusBox();
      callbacks.renderProvidersIfOpen();
    } catch (err) {
      if (!isCurrent()) return;
      dom.antigravityStatusTitle.textContent = "检测失败";
      dom.antigravityStatusDetail.textContent = err instanceof Error ? err.message : String(err);
      renderAgentOverviewList();
    }
  }

  dom?.selCodexModel?.addEventListener("change", () => renderCodexEffortOptions(dom.selCodexModel.value, dom.selCodexEffort.value));
  dom?.selClaudeModel?.addEventListener("change", renderClaudeEffortPills);

  return {
    probeAntigravitySettings,
    probeClaudeCodeSettings,
    probeCodexSettings,
    renderAgentOverviewList,
    renderAntigravityEffortPills,
    renderAntigravityStatusBox,
    renderClaudeCodeStatusBox,
    renderClaudeEffortPills,
    renderCodexStatusBox,
    setDefaultConversationEngine,
    syncAgentDetailHeader,
    syncAgentViewVisibility,
  };
}
