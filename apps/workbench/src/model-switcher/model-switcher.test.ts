import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiSettingsSchema, type AiSettings } from "@pressmake/protocol";
import { createAiSettingsState, enqueueAiSettingsWrite, waitForAiSettingsWrites } from "../settings/ai-settings-sync.js";
import type { SettingsLocalState, SettingsModalContext } from "../settings/types.js";
import {
  MODEL_SWITCHER_DISMISS_EVENT,
  computeModelSwitcherPosition,
  createCompactModelSwitcherController,
  formatCompactEffortLabel,
  loadRecentModels,
  RECENT_MODELS_STORAGE_KEY,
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
  parentElement: SafeDomNode | null = null;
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
    for (const node of nodes) this.appendChild(node);
  }
  appendChild(node: SafeDomNode): SafeDomNode {
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: SafeDomNode[]): void {
    for (const node of this.children) node.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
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
    Object.assign(document, { activeElement: this });
  }
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return this.rect;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  querySelectorAll<T extends SafeDomNode = SafeDomNode>(_selector: string): T[] {
    return this.findAll((node) => node.tagName === "BUTTON" && !node.disabled) as T[];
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
    expect(resolveCodexModelEfforts("gpt-6.2-sol", { models: [
      { id: "gpt-6.2-sol", reasoningEfforts: [] },
    ] } as never)).toEqual([]);
    expect(resolveCodexModelEfforts("gpt-6.2-astra", { models: [
      { id: "gpt-6.2-astra", reasoningEfforts: ["high", "garbage", "  ", "high"] },
    ] } as never)).toEqual(["high"]);
    expect(resolveAntigravityModelEfforts("unknown-or-private-model", null)).toEqual([]);

    // Claude Code: strictly matches ClaudeCodeEffortSchema ("low" | "medium" | "high" | "max")
    expect(resolveClaudeCodeModelEfforts("claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(resolveClaudeCodeModelEfforts("claude-3-5-haiku")).toEqual([]);
    expect(resolveClaudeCodeModelEfforts("claude-haiku-4-5-20251001")).toEqual([]);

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
    expect(resolveByokModelEfforts("gpt-5-pro", { protocol: "openai-responses" })).toEqual(["high"]);
    expect(resolveByokModelEfforts("gpt-6.2-astra", { catalogItem: {
      reasoning: true, thinkingLevels: ["medium", "high"],
    } })).toEqual(["medium", "high"]);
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

  it("ignores unreadable, corrupt and quota-limited storage", () => {
    const storage = createMemoryStorage();
    storage.setItem(RECENT_MODELS_STORAGE_KEY, "{invalid JSON");
    expect(loadRecentModels(storage)).toEqual([]);
    storage.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify([null, { engine: "unknown", modelId: "bad" }]));
    expect(loadRecentModels(storage)).toEqual([]);
    expect(loadRecentModels({ ...storage, getItem: () => { throw new DOMException("Storage disabled"); } })).toEqual([]);
    expect(() => saveRecentModels([], { ...storage, setItem: () => { throw new DOMException("Storage full", "QuotaExceededError"); } })).not.toThrow();
  });
});

describe("createCompactModelSwitcherController DOM interactions (zero innerHTML)", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  beforeEach(() => {
    (globalThis as unknown as { document: unknown }).document = {
      documentElement: { lang: "zh-CN" },
      activeElement: null,
      addEventListener() {},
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

  function buildControllerHarness(stored?: unknown[]) {
    const storage = createMemoryStorage();
    if (stored) storage.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(stored));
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
      saveAiSettings: vi.fn(async (next: Partial<AiSettings>) => {
        aiSettings = AiSettingsSchema.parse({ ...aiSettings, ...structuredClone(next) });
        savedLog.push(aiSettings);
        return aiSettings;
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
      codexProbeSequence: 0,
      claudeProbeSequence: 0,
      antigravityProbeSequence: 0,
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
      desktop,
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
    expect(h.nodes.thinkingPills.children.map((b) => b.textContent)).toEqual(["自动", "低", "中", "高", "极高"]);
    expect(h.nodes.list.textContent).toContain("最近");
    expect(h.nodes.list.textContent).toContain("全部模型");

    // Click thinking "中" -> persists immediately and updates pill
    const medBtn = h.nodes.thinkingPills.querySelector('[data-thinking-value="medium"]')!;
    medBtn.click();
    await vi.waitFor(() => expect(h.nodes.modelEffort.textContent).toBe("中"));
    expect(h.getAiSettings().acp?.agents.antigravity?.effort).toBe("medium");
    expect(h.nodes.modelEffort.textContent).toBe("中");

    // Expand "全部模型 >" -> switch to Codex GPT-6.2-Sol (xhigh)
    const allModelsBtn = h.nodes.list.querySelector('[data-switcher-action="all-models"]')!;
    allModelsBtn.click();
    expect(h.nodes.list.querySelector('[data-switcher-action="back"]')).not.toBeNull();
    const codexBtn = h.nodes.list.querySelector('[data-switcher-model="gpt-6.2-sol"]')!;
    codexBtn.click();
    await vi.waitFor(() => expect(h.nodes.modelName.textContent).toBe("GPT-6.2-Sol"));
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
    await vi.waitFor(() => expect(h.nodes.modelName.textContent).toBe("Gemini 4 Neon"));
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
    await vi.waitFor(() => expect(h.nodes.modelName.textContent).toBe("Orchestrator"));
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
    expect(h.nodes.thinkingPills.children.map((b) => b.textContent)).toEqual(["Auto", "Low", "Med", "High", "XHigh"]);
    expect(h.nodes.list.textContent).toContain("Recent");
    expect(h.nodes.list.textContent).toContain("All models");

    // ArrowDown twice -> lands on "All models", Enter expands All models view
    h.nodes.popover.dispatch("keydown", { key: "ArrowDown" });
    h.nodes.popover.dispatch("keydown", { key: "ArrowDown" });
    const focused = document.activeElement as unknown as SafeDomNode;
    expect(focused.dataset.switcherAction).toBe("all-models");
    focused.click();
    expect(h.nodes.list.querySelector('[data-switcher-action="back"]')).not.toBeNull();
  });

  it("serializes rapid engine switches, keeps newer settings and omits removed models from recents", async () => {
    const h = buildControllerHarness([{ engine: "codex-cli", providerId: "codex-cli", modelId: "removed", effort: "max" }]);
    h.controller.openModelSwitcher();
    expect(h.nodes.list.querySelector('[data-switcher-model="removed"]')).toBeNull();
    const first = h.controller.quickSwitchCodexModel("gpt-6.2-sol", "Codex", "max");
    const last = h.controller.quickSwitchAntigravityModel("gemini-pro-orchestrator-neon", "Orchestrator", "high");
    await Promise.all([first, last]);
    expect(h.savedLog).toHaveLength(2);
    expect(h.savedLog[0]?.codex.reasoningEffort).toBe("xhigh");
    expect(h.getAiSettings().activeEngine).toBe("acp-cli");
    expect(h.getAiSettings().codex.reasoningEffort).toBe("xhigh");
    expect(h.getAiSettings().acp?.agents.antigravity?.effort).toBeUndefined();
  });

  it("writes an explicit BYOK effort clear on both settings and provider profile", async () => {
    const h = buildControllerHarness([{ engine: "pi-byok", providerId: "google", modelId: "gemini-4-neon", effort: "xhigh" }]);
    const preset = {
      id: "google", providerId: "google", displayName: "Google", defaultModelId: "gemini-4-neon",
      suggestedModels: [], defaultBaseUrl: "https://generativelanguage.googleapis.com", defaultApiProtocol: "google-generative-ai", requiresBaseUrl: false,
    } as const;
    h.localState.configuredProviders = ["google"];
    h.localState.byokPresets = [{ ...preset, suggestedModels: [] }];
    const saved = h.getAiSettings();
    saved.byok.providerProfiles = { google: { modelId: "gemini-4-neon", thinkingLevel: "xhigh" } };
    const target = { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", providerId: "google", source: "live" } as const;
    await h.controller.quickSwitchByokModel({ ...preset, suggestedModels: [] }, target, "max");
    const final = AiSettingsSchema.parse(h.getAiSettings());
    expect(final.byok).toMatchObject({ providerId: "google", modelId: target.id });
    expect(final.byok.thinkingLevel).toBeUndefined();
    expect(final.byok.providerProfiles?.google?.thinkingLevel).toBeUndefined();
    expect(Object.hasOwn(h.desktop.saveAiSettings.mock.calls[0]![0].byok!, "thinkingLevel")).toBe(true);
  });

  it("persists only schema-valid Claude Code effort when recalling a stale cross-engine tier", async () => {
    const h = buildControllerHarness();
    await h.controller.quickSwitchClaudeCodeModel("claude-opus-4-6", "Opus", "xhigh");
    expect(h.getAiSettings().claudeCode?.effort).toBe("max");
    await h.controller.quickSwitchClaudeCodeModel("claude-haiku-4-5", "Haiku", "max");
    expect(h.getAiSettings().claudeCode?.effort).toBeUndefined();
    expect(h.nodes.modelEffort.classList.contains("hidden")).toBe(true);
  });

  it("closes an open model switcher popover when MODEL_SWITCHER_DISMISS_EVENT fires", () => {
    const listeners = new Map<string, Array<() => void>>();
    const win = globalThis.window as unknown as {
      addEventListener: (ev: string, fn: () => void) => void;
    };
    win.addEventListener = (ev: string, fn: () => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    };
    const h = buildControllerHarness();
    h.controller.openModelSwitcher();
    expect(h.localState.modelSwitcherOpen).toBe(true);
    expect(h.nodes.popover.classList.contains("hidden")).toBe(false);
    expect(h.nodes.btnComposerAi.getAttribute("aria-expanded")).toBe("true");

    for (const fn of listeners.get(MODEL_SWITCHER_DISMISS_EVENT) ?? []) fn();

    expect(h.localState.modelSwitcherOpen).toBe(false);
    expect(h.nodes.popover.classList.contains("hidden")).toBe(true);
    expect(h.nodes.btnComposerAi.getAttribute("aria-expanded")).toBe("false");
  });

  it("handles minimal mock DOM without modelSwitcher* elements safely", () => {
    const storage = createMemoryStorage();
    const aiSettings = AiSettingsSchema.parse({});
    const context = {
      dom: {
        composerModeLabel: new SafeDomNode("span"),
      },
      desktop: { saveAiSettings: vi.fn(async (next: AiSettings) => next) },
      shell: { showToast: vi.fn() },
      state: { settings: { aiSettings } },
    } as unknown as SettingsModalContext;
    const localState = {
      byokPresets: [],
      byokModelsByPreset: new Map(),
      customLlmModelsById: new Map(),
      configuredProviders: [],
      codexProbeSequence: 0,
      claudeProbeSequence: 0,
      antigravityProbeSequence: 0,
      modelSwitcherOpen: false,
      modelSwitcherSearch: "",
      codexStatus: null,
      claudeStatus: null,
      antigravityStatus: null,
    } as unknown as SettingsLocalState;
    const callbacks = {
      getFallbackCatalogForPreset: vi.fn(),
      loadByokModelsForPreset: vi.fn(),
      refreshMediaCapabilities: vi.fn(async () => {}),
      updateAiFooterChrome: vi.fn(),
      openAiSettingsModal: vi.fn(async () => {}),
    };

    expect(() => {
      const controller = createCompactModelSwitcherController(context, localState, callbacks, { storage });
      controller.syncTriggerPill();
      controller.openModelSwitcher();
      controller.renderModelSwitcherList();
      controller.closeModelSwitcher();
    }).not.toThrow();
  });

  it("sends full AiSettings on Codex speed and BYOK thinking updates so replace-style save hosts keep activeEngine and codex state", async () => {
    const h = buildControllerHarness();
    let replaced: AiSettings = {
      ...h.getAiSettings(),
      activeEngine: "codex-cli",
      codex: {
        ...h.getAiSettings().codex,
        enabled: true,
        modelId: "gpt-6.2-sol",
        reasoningEffort: "medium",
      },
    };
    h.localState.codexStatus = {
      found: true,
      compatible: true,
      signedIn: true,
      models: [
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol",
          reasoningEfforts: ["medium", "high"],
          serviceTiers: [
            { id: "priority", name: "Fast", description: "2x speed" },
            { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
          ],
        },
      ],
    } as never;
    h.desktop.saveAiSettings = vi.fn(async (next: AiSettings) => {
      replaced = next;
      return next;
    }) as never;

    // Point controller settings state at `replaced` via a fresh replace-style controller.
    const storage = createMemoryStorage();
    const speedPills = h.nodes.popover.querySelector("#model-switcher-speed-pills")!;
    const speedRow = h.nodes.popover.querySelector("#model-switcher-speed-row")!;
    const modelSpeed = h.nodes.btnComposerAi.querySelector("#composer-model-speed")!;
    const modeLabel = h.nodes.btnComposerAi.querySelector("#composer-mode-label")!;
    const updateAiFooterChrome = vi.fn(() => {
      expect(replaced.activeEngine).toBeDefined();
      expect(replaced.byok).toBeDefined();
      expect(replaced.codex).toBeDefined();
      const tier = replaced.codex.serviceTier;
      modeLabel.textContent = tier === "ultrafast"
        ? "本机 Codex · GPT-6.2-Sol · ⚡ Ultra Fast"
        : tier === "priority"
          ? "本机 Codex · GPT-6.2-Sol · ⚡ Fast"
          : "本机 Codex · GPT-6.2-Sol";
    });
    const controller = createCompactModelSwitcherController(
      {
        dom: {
          btnComposerAi: h.nodes.btnComposerAi,
          composerModeLabel: modeLabel,
          modelSwitcherPopover: h.nodes.popover,
          inpSwitcherSearch: h.nodes.inpSearch,
          btnSwitcherRefresh: h.nodes.popover.querySelector("#btn-switcher-refresh")!,
          btnSwitcherOpenSettings: h.nodes.popover.querySelector("#btn-switcher-open-settings")!,
          modelSwitcherList: h.nodes.list,
          modelSwitcherThinkingPills: h.nodes.thinkingPills,
          modelSwitcherSpeedRow: speedRow,
          modelSwitcherSpeedPills: speedPills,
        },
        desktop: h.desktop,
        shell: { showToast: vi.fn() },
        state: {
          settings: {
            get aiSettings() { return replaced; },
            set aiSettings(v: AiSettings) { replaced = v; },
          },
        },
      } as unknown as SettingsModalContext,
      h.localState,
      {
        getFallbackCatalogForPreset: vi.fn(),
        loadByokModelsForPreset: vi.fn(),
        refreshMediaCapabilities: vi.fn(async () => {}),
        updateAiFooterChrome,
        openAiSettingsModal: vi.fn(async () => {}),
      },
      { storage },
    );

    controller.openModelSwitcher();
    speedPills.querySelector('[data-speed-value="priority"]')!.click();
    await vi.waitFor(() => expect(modeLabel.textContent).toContain("Fast"));
    expect(replaced.activeEngine).toBe("codex-cli");
    expect(replaced.codex.serviceTier).toBe("priority");
    expect(modelSpeed.textContent).toBe("⚡ Fast");

    speedPills.querySelector('[data-speed-value="ultrafast"]')!.click();
    await vi.waitFor(() => expect(modeLabel.textContent).toContain("Ultra Fast"));
    expect(replaced.activeEngine).toBe("codex-cli");
    expect(replaced.codex.serviceTier).toBe("ultrafast");
    expect(modelSpeed.textContent).toBe("⚡ Ultra");

    // Switch to BYOK, toggle thinking pill, then search for another BYOK model -> search renders cleanly.
    const googlePreset = {
      id: "google" as const,
      providerId: "google",
      displayName: "Google Gemini",
      defaultModelId: "gemini-3.8-flash",
      suggestedModels: ["gemini-4-argon", "gemini-3.8-flash"],
      defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
      defaultApiProtocol: "google-generative-ai" as const,
      requiresBaseUrl: false,
    };
    h.localState.configuredProviders = ["google"];
    h.localState.byokPresets = [googlePreset];
    h.localState.byokModelsByPreset.set("google", {
      presetId: "google",
      providerId: "google",
      source: "live",
      fetchedAt: new Date().toISOString(),
      models: [
        { id: "gemini-4-argon", name: "Gemini 4 Argon", providerId: "google", reasoning: true, source: "live" },
        { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", providerId: "google", reasoning: true, source: "live" },
      ],
    });
    replaced = {
      ...replaced,
      activeEngine: "pi-byok",
      byok: { presetId: "google", providerId: "google", modelId: "gemini-3.8-flash", thinkingLevel: "medium" },
      codex: { ...replaced.codex, enabled: false },
    };

    controller.openModelSwitcher();
    h.nodes.thinkingPills.querySelector('[data-thinking-value="high"]')!.click();
    await vi.waitFor(() => expect(replaced.byok.thinkingLevel).toBe("high"));
    expect(replaced.codex).toBeDefined();

    h.localState.modelSwitcherSearch = "argon";
    controller.renderModelSwitcherList();
    const argonBtn = h.nodes.list.querySelector('[data-switcher-model="gemini-4-argon"]');
    expect(argonBtn).not.toBeNull();
    expect(argonBtn!.textContent).toContain("Gemini 4 Argon");
    argonBtn!.click();
    await vi.waitFor(() => expect(replaced.byok.modelId).toBe("gemini-4-argon"));
    expect(replaced.byok.thinkingLevel).toBe("high");
  });
});

describe("settings write and hydration order", () => {
  it("lets a second save read the first and rejects a late Settings hydration result", async () => {
    const initial = AiSettingsSchema.parse({});
    const state = createAiSettingsState(initial);
    let finishRead!: (settings: AiSettings) => void;
    const beforeWrite = state.readAiSettings(() => new Promise((resolve) => { finishRead = resolve; }));
    await vi.waitFor(() => expect(finishRead).toBeTypeOf("function"));
    const first = enqueueAiSettingsWrite(state, async () => {
      state.aiSettings = { ...state.aiSettings, activeEngine: "codex-cli" };
    });
    const second = enqueueAiSettingsWrite(state, async () => {
      expect(state.aiSettings.activeEngine).toBe("codex-cli");
      state.aiSettings = { ...state.aiSettings, codex: { ...initial.codex, modelId: "gpt-6.2-sol" } };
    });
    const duringWrite = state.readAiSettings(async () => state.aiSettings);
    await waitForAiSettingsWrites(state);
    finishRead(initial);
    state.aiSettings = await beforeWrite;
    expect(state.aiSettings.codex.modelId).toBe("gpt-6.2-sol");
    expect((await duringWrite).activeEngine).toBe("codex-cli");
    await Promise.all([first, second]);
  });
});
