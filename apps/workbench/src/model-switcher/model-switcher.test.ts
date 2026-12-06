import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiSettings } from "@pressmake/protocol";
import type { SettingsLocalState, SettingsModalContext } from "../settings/types.js";
import {
  computeModelSwitcherPosition,
  createCompactModelSwitcherController,
  formatCompactEffortLabel,
  loadRecentModels,
  resolveActiveModelEffortSpec,
  resolveAntigravityModelEfforts,
  resolveByokModelEfforts,
  resolveClaudeCodeModelEfforts,
  resolveCodexModelEfforts,
  sanitizeEffortForModel,
  saveRecentModels,
  upsertRecentModel,
} from "./index.js";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.tokens.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.tokens.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
  setFromString(raw: string) {
    this.tokens.clear();
    for (const part of raw.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString() {
    return [...this.tokens].join(" ");
  }
}

class SafeDomNode {
  readonly tagName: string;
  id = "";
  type = "";
  role = "";
  value = "";
  placeholder = "";
  disabled = false;
  title = "";
  offsetWidth = 352;
  focused = false;
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: SafeDomNode[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  private _text = "";
  rect = { left: 68, top: 820, right: 248, bottom: 848, width: 180, height: 28 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }
  get innerHTML(): string {
    throw new Error("innerHTML read forbidden in model-switcher tests");
  }
  set innerHTML(_val: string) {
    throw new Error("innerHTML write forbidden in model-switcher tests");
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.children.length = 0;
    this._text = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  append(...nodes: SafeDomNode[]): void {
    for (const n of nodes) this.children.push(n);
  }
  appendChild(node: SafeDomNode): SafeDomNode {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: SafeDomNode[]): void {
    this.children.length = 0;
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...ev };
    for (const fn of this.listeners.get(type) ?? []) {
      fn(payload);
    }
  }
  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }
  focus(): void {
    this.focused = true;
  }
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return this.rect;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  querySelector<T extends SafeDomNode = SafeDomNode>(selector: string): T | null {
    if (selector.startsWith("#")) {
      const targetId = selector.slice(1);
      return this.find((el) => el.id === targetId) as T | null;
    }
    const attrMatch = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
    if (attrMatch) {
      const key = attrMatch[1]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      return this.find((el) => el.dataset[key] === attrMatch[2]) as T | null;
    }
    return null;
  }
  find(pred: (el: SafeDomNode) => boolean): SafeDomNode | null {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.find(pred);
      if (nested) return nested;
    }
    return null;
  }
  findAll(pred: (el: SafeDomNode) => boolean, out: SafeDomNode[] = []): SafeDomNode[] {
    for (const child of this.children) {
      if (pred(child)) out.push(child);
      child.findAll(pred, out);
    }
    return out;
  }
}

describe("model-switcher effort catalog & sanitization", () => {
  it("resolves exact per-model efforts across Antigravity, Codex, Claude Code, and BYOK", () => {
    // Antigravity: live per-model efforts including empty array for non-thinking orchestrator
    const agStatus = {
      models: [
        { id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", reasoningEfforts: ["low", "medium", "high"] },
        { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator", reasoningEfforts: [] },
      ],
    } as never;
    expect(resolveAntigravityModelEfforts("gemini-4-neon", agStatus)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveAntigravityModelEfforts("claude-opus-5-5", agStatus)).toEqual(["low", "medium", "high"]);
    expect(resolveAntigravityModelEfforts("gemini-pro-orchestrator-neon", agStatus)).toEqual([]);

    // Codex: uses probed supportedReasoningEfforts and hides non-reasoning legacy models
    const codexStatus = {
      models: [
        { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", reasoningEfforts: ["medium", "high"] },
      ],
    } as never;
    expect(resolveCodexModelEfforts("gpt-6.2-sol", codexStatus)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveCodexModelEfforts("gpt-6.2-astra", codexStatus)).toEqual(["medium", "high"]);
    expect(resolveCodexModelEfforts("gpt-4.1", null)).toEqual([]);

    // Claude Code: strictly matches ClaudeCodeEffortSchema ("low" | "medium" | "high" | "max")
    expect(resolveClaudeCodeModelEfforts("claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(resolveClaudeCodeModelEfforts("claude-3-5-haiku")).toEqual([]);

    // BYOK: mirrors inferFallbackModelCapabilities & respects catalogItem.reasoning === false
    expect(resolveByokModelEfforts("gemini-4-neon", { protocol: "google-generative-ai" })).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(resolveByokModelEfforts("gemini-3.8-flash", { protocol: "google-generative-ai" })).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(resolveByokModelEfforts("gpt-4.1", { protocol: "openai-responses" })).toEqual([]);
    expect(resolveByokModelEfforts("deepseek-chat", { protocol: "openai-completions" })).toEqual([]);
    expect(resolveByokModelEfforts("deepseek-reasoner", { protocol: "openai-completions" })).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(
      resolveByokModelEfforts("gemini-4-neon", {
        protocol: "google-generative-ai",
        catalogItem: { reasoning: false },
      }),
    ).toEqual([]);
  });

  it("never leaks illegal efforts across models and translates xhigh/max only when supported", () => {
    expect(sanitizeEffortForModel("xhigh", ["low", "medium", "high", "max"])).toBe("max");
    expect(sanitizeEffortForModel("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(sanitizeEffortForModel("xhigh", ["low", "medium", "high"])).toBeUndefined();
    expect(sanitizeEffortForModel("high", [])).toBeUndefined();

    expect(formatCompactEffortLabel("xhigh", "zh-CN")).toBe("极高");
    expect(formatCompactEffortLabel("max", "zh-CN")).toBe("极高");
    expect(formatCompactEffortLabel("xhigh", "en-US")).toBe("XHigh");
    expect(formatCompactEffortLabel("max", "en-US")).toBe("Max");
  });

  it("computes upward popover placement directly above trigger pill without viewport clipping", () => {
    const pos = computeModelSwitcherPosition(
      { left: 68, top: 820, right: 248, bottom: 848, width: 180, height: 28 },
      352,
      1440,
      900,
    );
    expect(pos.left).toBe(68);
    expect(pos.bottom).toBe(900 - 820 + 8);
    expect(pos.maxHeight).toBe(440);

    // Narrow viewport right-edge clamp
    const clamped = computeModelSwitcherPosition(
      { left: 300, top: 500, right: 440, bottom: 528, width: 140, height: 28 },
      352,
      460,
      600,
    );
    expect(clamped.left).toBe(460 - 352 - 8);
  });
});

describe("recent models persistence", () => {
  it("deduplicates by engine+provider+model, remembers last effort, and caps at 5", () => {
    const storage = createMemoryStorage();
    let list = loadRecentModels(storage);
    for (let i = 1; i <= 6; i++) {
      list = upsertRecentModel(list, {
        engine: "acp-cli",
        providerId: "antigravity-cli",
        modelId: `model-${i}`,
        displayName: `Model ${i}`,
        effort: i % 2 === 0 ? "xhigh" : "medium",
        updatedAt: i * 1000,
      });
    }
    expect(list).toHaveLength(5);
    expect(list[0]!.modelId).toBe("model-6");

    // Updating model-3 moves it to front and updates its effort
    list = upsertRecentModel(list, {
      engine: "acp-cli",
      providerId: "antigravity-cli",
      modelId: "model-3",
      displayName: "Model 3",
      effort: "low",
      updatedAt: 9999,
    });
    saveRecentModels(list, storage);
    const reloaded = loadRecentModels(storage);
    expect(reloaded[0]).toMatchObject({ modelId: "model-3", effort: "low" });
    expect(reloaded).toHaveLength(5);
  });
});

describe("createCompactModelSwitcherController DOM interactions (zero innerHTML)", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  beforeEach(() => {
    (globalThis as unknown as { document: unknown }).document = {
      documentElement: { lang: "zh-CN" },
      activeElement: null,
      createElement: (tag: string) => new SafeDomNode(tag),
      createElementNS: (_ns: string, tag: string) => new SafeDomNode(tag),
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = prevDoc;
    (globalThis as unknown as { window: unknown }).window = prevWin;
  });

  function buildControllerHarness() {
    const storage = createMemoryStorage();
    const btnComposerAi = new SafeDomNode("button");
    btnComposerAi.id = "btn-composer-ai";
    const vendorIcon = new SafeDomNode("span");
    vendorIcon.id = "composer-model-vendor-icon";
    const modelName = new SafeDomNode("span");
    modelName.id = "composer-model-name";
    const modelEffort = new SafeDomNode("span");
    modelEffort.id = "composer-model-effort";
    const modelSpeed = new SafeDomNode("span");
    modelSpeed.id = "composer-model-speed";
    const modeLabel = new SafeDomNode("span");
    modeLabel.id = "composer-mode-label";
    btnComposerAi.append(vendorIcon, modelName, modelEffort, modelSpeed, modeLabel);

    const popover = new SafeDomNode("div");
    popover.id = "model-switcher-popover";
    popover.classList.add("hidden");
    const inpSearch = new SafeDomNode("input");
    inpSearch.id = "inp-switcher-search";
    const btnRefresh = new SafeDomNode("button");
    btnRefresh.id = "btn-switcher-refresh";
    const btnSettings = new SafeDomNode("button");
    btnSettings.id = "btn-switcher-open-settings";
    const foot = new SafeDomNode("div");
    foot.id = "model-switcher-foot";
    const thinkingRow = new SafeDomNode("div");
    thinkingRow.id = "model-switcher-thinking-row";
    const thinkingLabel = new SafeDomNode("span");
    thinkingLabel.id = "model-switcher-thinking-label";
    const thinkingPills = new SafeDomNode("div");
    thinkingPills.id = "model-switcher-thinking-pills";
    thinkingRow.append(thinkingLabel, thinkingPills);
    const speedRow = new SafeDomNode("div");
    speedRow.id = "model-switcher-speed-row";
    const speedLabel = new SafeDomNode("span");
    speedLabel.id = "model-switcher-speed-label";
    const speedPills = new SafeDomNode("div");
    speedPills.id = "model-switcher-speed-pills";
    speedRow.append(speedLabel, speedPills);
    foot.append(thinkingRow, speedRow);
    const list = new SafeDomNode("div");
    list.id = "model-switcher-list";
    popover.append(inpSearch, btnRefresh, btnSettings, foot, list);

    let aiSettings: AiSettings = {
      activeEngine: "acp-cli",
      byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
      codex: {
        enabled: true,
        modelId: "gpt-6.2-sol",
        reasoningEffort: "xhigh",
        imageGenerationEnabled: true,
        webSearchMode: "cached",
        projectPermissions: {},
      },
      claudeCode: { enabled: false, permissionMode: "acceptEdits" },
      acp: {
        activeAgentId: "antigravity",
        agents: {
          antigravity: {
            enabled: true,
            modelId: "gemini-4-neon",
            effort: "xhigh",
            permissionMode: "accept-edits",
            sandbox: true,
          },
        },
      },
    };

    const savedLog: AiSettings[] = [];
    const desktop = {
      saveAiSettings: vi.fn(async (next: AiSettings) => {
        aiSettings = next;
        savedLog.push(next);
        return next;
      }),
      probeCodexStatus: vi.fn(async () => localState.codexStatus),
      probeClaudeCodeStatus: vi.fn(async () => null),
      probeAcpAgentStatus: vi.fn(async () => localState.antigravityStatus),
    };

    const localState = {
      byokPresets: [],
      byokModelsByPreset: new Map(),
      customLlmModelsById: new Map(),
      configuredProviders: [],
      modelSwitcherOpen: false,
      modelSwitcherSearch: "",
      codexStatus: {
        found: true,
        compatible: true,
        signedIn: true,
        models: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            reasoningEfforts: ["low", "medium", "high", "xhigh"],
            serviceTiers: [],
          },
        ],
      },
      claudeStatus: null,
      antigravityStatus: {
        agentId: "antigravity",
        displayName: "Antigravity",
        found: true,
        compatible: true,
        signedIn: true,
        models: [
          { id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
          { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator", reasoningEfforts: [] },
        ],
      },
    } as unknown as SettingsLocalState;

    const context = {
      dom: {
        btnComposerAi,
        composerModeLabel: modeLabel,
        modelSwitcherPopover: popover,
        inpSwitcherSearch: inpSearch,
        btnSwitcherRefresh: btnRefresh,
        btnSwitcherOpenSettings: btnSettings,
        modelSwitcherList: list,
        modelSwitcherThinkingPills: thinkingPills,
        modelSwitcherSpeedRow: speedRow,
        modelSwitcherSpeedPills: speedPills,
      },
      desktop,
      shell: { showToast: vi.fn() },
      state: {
        settings: {
          get aiSettings() {
            return aiSettings;
          },
          set aiSettings(v: AiSettings) {
            aiSettings = v;
          },
        },
      },
    } as unknown as SettingsModalContext;

    const callbacks = {
      getFallbackCatalogForPreset: vi.fn(),
      loadByokModelsForPreset: vi.fn(),
      refreshMediaCapabilities: vi.fn(async () => {}),
      updateAiFooterChrome: vi.fn(),
      openAiSettingsModal: vi.fn(async () => {}),
    };

    const controller = createCompactModelSwitcherController(context, localState, callbacks, { storage });
    return {
      controller,
      storage,
      savedLog,
      localState,
      getAiSettings: () => aiSettings,
      nodes: { btnComposerAi, modelName, modelEffort, popover, inpSearch, thinkingRow, thinkingPills, list },
    };
  }

  it("renders compact home view (Thinking + Recent + All models), expands all models, remembers per-model effort, and hides thinking for unsupported models", async () => {
    const h = buildControllerHarness();

    // Trigger pill displays model name + compact effort ("极高")
    expect(h.nodes.modelName.textContent).toBe("Gemini 4 Neon");
    expect(h.nodes.modelEffort.textContent).toBe("极高");
    expect(h.nodes.modelEffort.classList.contains("hidden")).toBe(false);

    // Open popover -> auto-focuses search, shows 4 segmented thinking buttons (低/中/高/极高)
    h.controller.openModelSwitcher();
    expect(h.nodes.inpSearch.focused).toBe(true);
    expect(h.nodes.thinkingPills.children.map((b) => b.textContent)).toEqual(["低", "中", "高", "极高"]);
    expect(h.nodes.list.textContent).toContain("最近");
    expect(h.nodes.list.textContent).toContain("全部模型");

    // Click thinking "中" -> persists immediately and updates pill
    const medBtn = h.nodes.thinkingPills.querySelector('[data-thinking-value="medium"]')!;
    medBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.getAiSettings().acp?.agents.antigravity?.effort).toBe("medium");
    expect(h.nodes.modelEffort.textContent).toBe("中");

    // Expand "全部模型 >" -> switch to Codex GPT-6.2-Sol (xhigh)
    const allModelsBtn = h.nodes.list.querySelector('[data-switcher-action="all-models"]')!;
    allModelsBtn.click();
    expect(h.nodes.list.querySelector('[data-switcher-action="back"]')).not.toBeNull();
    const codexBtn = h.nodes.list.querySelector('[data-switcher-model="gpt-6.2-sol"]')!;
    codexBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.getAiSettings().activeEngine).toBe("codex-cli");
    expect(h.getAiSettings().codex.modelId).toBe("gpt-6.2-sol");
    expect(h.nodes.modelName.textContent).toBe("GPT-6.2-Sol");

    // Reopen -> Recent shows BOTH GPT-6.2-Sol and Gemini 4 Neon (with remembered "中")
    h.controller.openModelSwitcher();
    const recentGemini = h.nodes.list.querySelector('[data-switcher-model="gemini-4-neon"]')!;
    expect(recentGemini).not.toBeNull();
    expect(recentGemini.textContent).toContain("中");

    // 1-click recall restores Antigravity + Gemini 4 Neon + medium effort!
    recentGemini.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.getAiSettings().activeEngine).toBe("acp-cli");
    expect(h.getAiSettings().acp?.agents.antigravity?.modelId).toBe("gemini-4-neon");
    expect(h.getAiSettings().acp?.agents.antigravity?.effort).toBe("medium");
    expect(h.nodes.modelEffort.textContent).toBe("中");

    // Search for unsupported thinking model ("orchestrator") -> switches cleanly, hides thinking row & effort badge, sends no illegal effort!
    h.controller.openModelSwitcher();
    h.localState.modelSwitcherSearch = "orchestrator";
    h.controller.renderModelSwitcherList();
    const orchBtn = h.nodes.list.querySelector('[data-switcher-model="gemini-pro-orchestrator-neon"]')!;
    expect(orchBtn).not.toBeNull();
    orchBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.getAiSettings().acp?.agents.antigravity?.modelId).toBe("gemini-pro-orchestrator-neon");
    expect(h.getAiSettings().acp?.agents.antigravity?.effort).toBeUndefined();
    expect(h.nodes.modelEffort.classList.contains("hidden")).toBe(true);
    expect(
      resolveActiveModelEffortSpec({
        aiSettings: h.getAiSettings(),
        antigravityStatus: h.localState.antigravityStatus,
      }).supported,
    ).toBe(false);

    h.controller.openModelSwitcher();
    expect(h.nodes.thinkingRow.classList.contains("hidden")).toBe(true);
  });

  it("supports keyboard ArrowDown + Enter navigation and en-US localization", async () => {
    const h = buildControllerHarness();
    ((globalThis.document as unknown) as { documentElement: { lang: string } }).documentElement.lang = "en-US";
    h.controller.syncTriggerPill();
    expect(h.nodes.modelEffort.textContent).toBe("XHigh");

    h.controller.openModelSwitcher();
    expect(h.nodes.inpSearch.placeholder).toBe("Search models");
    expect(h.nodes.thinkingPills.children.map((b) => b.textContent)).toEqual(["Low", "Med", "High", "XHigh"]);
    expect(h.nodes.list.textContent).toContain("Recent");
    expect(h.nodes.list.textContent).toContain("All models");

    // ArrowDown twice -> lands on "All models", Enter expands All models view
    h.nodes.popover.dispatch("keydown", { key: "ArrowDown" });
    h.nodes.popover.dispatch("keydown", { key: "ArrowDown" });
    h.nodes.popover.dispatch("keydown", { key: "Enter" });
    expect(h.nodes.list.querySelector('[data-switcher-action="back"]')).not.toBeNull();
  });
});
