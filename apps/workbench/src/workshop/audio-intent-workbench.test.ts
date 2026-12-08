import { describe, expect, it, vi } from "vitest";
import { MediaCapabilitiesStatusSchema, type MediaCapabilitiesStatus } from "@pressmake/protocol";
import { createAudioWaveformStageController } from "./audio-waveform-stage.js";
import {
  createMediaTasksAndAiGenController,
  formatWorkshopAudioNoticeCopy,
  resolveWorkshopAudioIntent,
  sanitizeWorkshopAudioText,
} from "./media-tasks-and-ai-gen.js";
import {
  formatAudioStageProvenanceBadge,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
} from "./types.js";
import { projectWorkbenchTurnAudioNotice } from "../turns.js";
import { readMediaTaskQueue } from "../workshop-helpers.js";

const CANARIES = [
  "sk_canary_secret_999",
  "canary_key_123",
  "canary_token_456",
  "canary_url_789",
] as const;

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  className = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: FakeElement | null = null;
  textContent = "";
  value = "";
  min = "0.5";
  max = "300";
  get valueAsNumber(): number {
    return Number(this.value);
  }
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  src = "";
  type = "";
  isConnected = true;

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends FakeElement>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb({ target: this });
  }

  findById(id: string): FakeElement | null {
    if (this.id === id) return this;
    for (const child of this.children) {
      const hit = child.findById(id);
      if (hit) return hit;
    }
    return null;
  }

  findButtons(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      if (el.tagName === "BUTTON") out.push(el);
      for (const c of el.children) walk(c);
    };
    walk(this);
    return out;
  }

  allText(): string {
    return [this.textContent, ...this.children.map((c) => c.allText())].filter(Boolean).join(" ");
  }
}

function makeCaps(opts?: {
  sfxResolved?: boolean;
  musicResolved?: boolean;
  configuredElevenLabs?: boolean;
}): MediaCapabilitiesStatus {
  const configuredElevenLabs = opts?.configuredElevenLabs ?? true;
  const sfxResolved = opts?.sfxResolved ?? true;
  const musicResolved = opts?.musicResolved ?? true;
  return MediaCapabilitiesStatusSchema.parse({
    providers: [
      {
        id: "elevenlabs",
        displayName: "ElevenLabs",
        description: "ElevenLabs audio provider",
        kind: "byok-cloud",
        builtIn: true,
        enabled: true,
        requiresSecret: true,
        hasSecret: sfxResolved || musicResolved,
        connected: sfxResolved || musicResolved,
        capabilities: ["speech", "sfx", "music"],
        llmModels: [],
        imageModels: [],
        speechModels: [],
        sfxModels: ["eleven_text_to_sound_v3"],
        musicModels: ["music_v2_5"],
        model3dModels: [],
        sfxProtocol: "elevenlabs-sfx",
        musicProtocol: "elevenlabs-music",
      },
      {
        id: "pressmake-procedural",
        displayName: "内置音频",
        description: "Built-in procedural audio",
        kind: "local-builtin",
        builtIn: true,
        enabled: true,
        requiresSecret: false,
        hasSecret: false,
        connected: true,
        capabilities: ["sfx", "music"],
        llmModels: [],
        imageModels: [],
        speechModels: [],
        sfxModels: ["procedural-sfx"],
        musicModels: ["procedural-bgm"],
        model3dModels: [],
        sfxProtocol: "procedural-wav",
        musicProtocol: "procedural-wav",
      },
    ],
    availableModels: {
      image: [],
      video: [],
      model3d: [],
      speech: [],
      sfx: [
        ...(sfxResolved
          ? [{ providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "eleven_text_to_sound_v3", displayName: "v3", capability: "sfx" as const, protocol: "elevenlabs-sfx" as const }]
          : []),
        { providerId: "pressmake-procedural", providerName: "内置音频", modelId: "procedural-sfx", displayName: "Built-in", capability: "sfx" as const, protocol: "procedural-wav" as const },
      ],
      music: [
        ...(musicResolved
          ? [{ providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "music_v2_5", displayName: "v2.5", capability: "music" as const, protocol: "elevenlabs-music" as const }]
          : []),
        { providerId: "pressmake-procedural", providerName: "内置音频", modelId: "procedural-bgm", displayName: "Built-in", capability: "music" as const, protocol: "procedural-wav" as const },
      ],
    },
    configuredDefaults: {
      ...(configuredElevenLabs
        ? {
            sfx: { providerId: "elevenlabs", modelId: "eleven_text_to_sound_v3" },
            music: { providerId: "elevenlabs", modelId: "music_v2_5" },
          }
        : {}),
    },
    resolvedDefaults: {
      image: null,
      video: null,
      model3d: null,
      speech: null,
      sfx: sfxResolved
        ? { providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "eleven_text_to_sound_v3", displayName: "v3", capability: "sfx", protocol: "elevenlabs-sfx" }
        : null,
      music: musicResolved
        ? { providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "music_v2_5", displayName: "v2.5", capability: "music", protocol: "elevenlabs-music" }
        : null,
    },
    imageAvailable: false,
  });
}

function makeWorkshopAudioHarness(opts?: {
  caps?: MediaCapabilitiesStatus;
  generateSfx?: ReturnType<typeof vi.fn<(req: Record<string, unknown>) => Promise<unknown>>>;
  generateMusic?: ReturnType<typeof vi.fn<(req: Record<string, unknown>) => Promise<unknown>>>;
  resumeMediaOperation?: ReturnType<typeof vi.fn>;
}) {
  const byId = new Map<string, FakeElement>();
  const reg = (tag: string, id: string) => {
    const el = new FakeElement(tag, id);
    byId.set(id, el);
    return el;
  };

  const container = reg("div", "ai-audio-panel");
  const aiAudioKindSelect = reg("select", "ai-audio-kind-select");
  aiAudioKindSelect.value = "sfx";
  const aiAudioPromptInput = reg("textarea", "ai-audio-prompt-input");
  aiAudioPromptInput.value = "metallic sword clash";
  const aiAudioDurationInput = reg("input", "ai-audio-duration-input");
  aiAudioDurationInput.value = "2";
  const aiAudioLoopCheck = reg("input", "ai-audio-loop-check");
  aiAudioLoopCheck.checked = false;
  const aiAudioGenerateBtn = reg("button", "ai-audio-generate-btn");
  const aiAudioResumeBtn = reg("button", "ai-audio-resume-btn");
  const aiAudioStatusHint = reg("div", "ai-audio-status-hint");
  const aiAudioOperationId = reg("input", "ai-audio-operation-id");
  const aiAudioPreviewBox = reg("div", "ai-audio-preview-box");
  const aiAudioPreviewAudio = reg("audio", "ai-audio-preview-audio");
  const aiAudioPreviewMeta = reg("div", "ai-audio-preview-meta");
  const mediaTasksList = reg("div", "media-tasks-list");
  const audioWaveformStage = reg("div", "audio-waveform-stage");
  container.append(aiAudioStatusHint, aiAudioPreviewBox, audioWaveformStage);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const storageMap = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: fakeStorage,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: fakeStorage, addEventListener: () => {}, removeEventListener: () => {} },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      getElementById: (id: string) => byId.get(id) ?? container.findById(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      querySelector: () => null,
    },
  });

  const generateSfx = opts?.generateSfx ?? vi.fn();
  const generateMusic = opts?.generateMusic ?? vi.fn();
  const resumeMediaOperation = opts?.resumeMediaOperation ?? vi.fn();
  const openAiSettings = vi.fn();
  const loadedStageItems: AudioStageItem[] = [];

  const projectState = {
    projectSwitching: false,
    snapshot: {
      project: { projectId: "proj-A" },
      projectSessionId: "11111111-1111-4111-8111-111111111111",
    },
  };

  const localState = {
    aiAudioBusy: false,
    sfxLastPreview: null,
    ttsLastPreview: null,
    aiAudioLastPreview: null,
    collectedMediaOperations: new Set<string>(),
    mediaNotices: new Map(),
    requestSeq: {
      audio: 0,
      model3d: 0,
      blender: 0,
      librarySearch: 0,
      libraryUse: 0,
      libraryImport: 0,
    },
  } as unknown as AssetsWorkshopLocalState;

  const caps = opts?.caps ?? makeCaps();

  const domSeed: Record<string, FakeElement> = {
    aiAudioKindSelect,
    aiAudioPromptInput,
    aiAudioDurationInput,
    aiAudioLoopCheck,
    aiAudioGenerateBtn,
    aiAudioResumeBtn,
    aiAudioStatusHint,
    aiAudioOperationId,
    aiAudioPreviewBox,
    aiAudioPreviewAudio,
    aiAudioPreviewMeta,
    mediaTasksList,
    aiImageResumeBtn: reg("button", "ai-image-resume-btn"),
    ai3dResumeBtn: reg("button", "ai-3d-resume-btn"),
    ttsResumeBtn: reg("button", "tts-resume-btn"),
    aiImageStatusHint: reg("div", "ai-image-status-hint"),
    ai3dStatusHint: reg("div", "ai-3d-status-hint"),
    ttsStatusHint: reg("div", "tts-status-hint"),
  };
  const domProxy = new Proxy(domSeed, {
    get(target, prop: string) {
      if (!(prop in target)) {
        target[prop] = new FakeElement("div", prop);
      }
      return target[prop];
    },
  });

  const context = {
    dom: domProxy,
    desktop: {
      generateSfxAsset: generateSfx,
      generateMusicAsset: generateMusic,
      resumeMediaOperation,
    },
    state: {
      project: projectState,
      settings: {},
      turn: {},
    },
    settings: {
      getEffectiveMediaCapabilities: () => caps,
      openAiSettingsModal: openAiSettings,
    },
    shell: {
      showToast: vi.fn(),
    },
  } as unknown as AssetsWorkshopContext;

  const controller = createMediaTasksAndAiGenController(context, localState, {
    loadModelIntoInlineViewport: vi.fn(),
    loadAudioIntoWaveformStage: vi.fn(async (item: AudioStageItem) => {
      loadedStageItems.push(item);
    }),
    renderStudio3dShelf: vi.fn(),
    renderAudioStudioShelf: vi.fn(),
    resetWorkspaceMedia: vi.fn(),
    renderAssetsPanel: vi.fn(),
    refreshWorkspaceMediaSection: vi.fn(async () => {}),
  });

  return {
    controller,
    container,
    localState,
    loadedStageItems,
    openAiSettings,
    generateSfx,
    generateMusic,
    resumeMediaOperation,
    dom: {
      aiAudioKindSelect,
      aiAudioPromptInput,
      aiAudioDurationInput,
      aiAudioLoopCheck,
      aiAudioStatusHint,
      aiAudioOperationId,
      aiAudioPreviewMeta,
    },
    switchProject(nextProjectId: string, nextSessionId: string) {
      projectState.snapshot = {
        project: { projectId: nextProjectId },
        projectSessionId: nextSessionId,
      };
    },
    cleanup() {
      Object.defineProperty(globalThis, "document", { configurable: true, value: prevDoc });
      Object.defineProperty(globalThis, "window", { configurable: true, value: prevWin });
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    },
  };
}

describe("Item 68 · Workbench Audio Intent, Separate Preview & Turn Notice Redaction", () => {
  it("sends explicit providerId and model on initial Workshop SFX and BGM generation (even when configured external is currently unavailable)", async () => {
    const generateSfx = vi.fn(async (_req: Record<string, unknown>) => ({
      outcome: "completed",
      provider: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      mediaType: "audio/mpeg",
      bytesBase64: "SUQzAw==",
      durationSec: 1.5,
      provenance: {
        actualSource: "external",
        state: "verified",
      },
    }));
    const generateMusic = vi.fn(async (_req: Record<string, unknown>) => ({
      outcome: "completed",
      provider: "elevenlabs",
      model: "music_v2_5",
      mediaType: "audio/mpeg",
      bytesBase64: "SUQzAw==",
      durationSec: 20,
      provenance: {
        actualSource: "external",
        state: "verified",
      },
    }));

    const h = makeWorkshopAudioHarness({ generateSfx, generateMusic });
    try {
      // Initial SFX call sends explicit providerId & model
      h.dom.aiAudioKindSelect.value = "sfx";
      await h.controller.handleAiAudio(false);
      expect(generateSfx).toHaveBeenCalledTimes(1);
      expect(generateSfx.mock.calls[0]?.[0]).toMatchObject({
        providerId: "elevenlabs",
        model: "eleven_text_to_sound_v3",
      });
      expect(h.loadedStageItems[0]?.provenance?.badgeLabel).toBe("ElevenLabs · 已生成");

      // Initial BGM call sends explicit providerId & model
      h.dom.aiAudioKindSelect.value = "music";
      h.dom.aiAudioPromptInput.value = "epic fighting arena bgm";
      h.dom.aiAudioDurationInput.value = "24";
      await h.controller.handleAiAudio(false);
      expect(generateMusic).toHaveBeenCalledTimes(1);
      expect(generateMusic.mock.calls[0]?.[0]).toMatchObject({
        providerId: "elevenlabs",
        model: "music_v2_5",
      });
      expect(h.loadedStageItems[1]?.provenance?.badgeLabel).toBe("ElevenLabs · 已生成");
    } finally {
      h.cleanup();
    }

    // Even when ElevenLabs has missing credentials (resolvedDefaults.sfx === null), resolveWorkshopAudioIntent retains ElevenLabs!
    const unavailableCaps = makeCaps({ sfxResolved: false, musicResolved: false, configuredElevenLabs: true });
    expect(resolveWorkshopAudioIntent(unavailableCaps, "sfx")).toMatchObject({
      providerId: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      isExternal: true,
      isUnavailable: true,
    });
  });

  it("renders persistent actionable notice on external failure, preserves prior preview, and runs built-in preview as a SEPARATE operation with required badge", async () => {
    const generateSfx = vi.fn()
      // 1st call: ElevenLabs fails
      .mockResolvedValueOnce({
        outcome: "failed",
        provider: "elevenlabs",
        model: "eleven_text_to_sound_v3",
        retryable: true,
        errorMessage: "ElevenLabs auth failed sk_canary_secret_999",
        userNotice: "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。",
        canOfferBuiltinPreview: true,
      })
      // 2nd call: User clicks 「试用内置音效」 -> separate built-in operation
      .mockResolvedValueOnce({
        outcome: "completed",
        provider: "pressmake-procedural",
        model: "procedural-sfx",
        mediaType: "audio/wav",
        bytesBase64: "UklGRg==",
        durationSec: 0.6,
        provenance: {
          actualSource: "built-in",
          state: "fallback_preview",
          originExternalProvider: "elevenlabs",
        },
      });

    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      // Seed an existing verified external preview to prove failures don't clobber it
      const existingVerified: AudioStageItem = {
        key: "mem:ai-audio",
        title: "已验证重击",
        operationId: "op-prior-verified",
        dataUrl: "data:audio/mpeg;base64,SUQz",
        durationSec: 1.2,
        meta: "ElevenLabs · 已生成",
        sourceKind: "ai-audio",
      };
      h.localState.aiAudioLastPreview = existingVerified;

      await h.controller.handleAiAudio(false);
      const firstOpId = (generateSfx.mock.calls[0]?.[0] as { idempotencyKey: string }).idempotencyKey;

      // Prior verified preview stays intact
      expect(h.localState.aiAudioLastPreview).toBe(existingVerified);

      // Persistent inline banner shows exact copy + 「检查服务商连接」 + 「试用内置音效」
      const banner = h.container.findById("ai-audio-intent-notice");
      expect(banner).not.toBeNull();
      expect(banner?.allText()).toContain("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
      expect(banner?.allText()).not.toContain("sk_canary_secret_999");

      const buttons = banner?.findButtons() ?? [];
      const checkProviderBtn = buttons.find((b) => b.textContent.includes("检查服务商连接"));
      const tryBuiltinBtn = buttons.find((b) => b.textContent.includes("试用内置音效"));
      expect(checkProviderBtn).toBeDefined();
      expect(tryBuiltinBtn).toBeDefined();

      checkProviderBtn!.click();
      expect(h.openAiSettings).toHaveBeenCalledTimes(1);

      // Clicking 「试用内置音效」 runs a SEPARATE operation with fresh operationId & built-in preview badge
      tryBuiltinBtn!.click();
      await vi.waitFor(() => expect(generateSfx).toHaveBeenCalledTimes(2));

      const secondReq = generateSfx.mock.calls[1]?.[0] as {
        idempotencyKey: string;
        providerId?: string;
        retainForAdoption?: boolean;
      };
      expect(secondReq.idempotencyKey).not.toBe(firstOpId);
      expect(secondReq.idempotencyKey).toMatch(/^builtin-preview-11111111-1111-4111-8111-111111111111-[0-9a-f]{64}$/);
      expect(secondReq.providerId).toBe("pressmake-procedural");
      expect(secondReq.retainForAdoption).toBe(true);

      await vi.waitFor(() => expect(h.loadedStageItems).toHaveLength(1));
      const previewItem = h.loadedStageItems[0]!;
      expect(h.localState.aiAudioLastPreview).toBe(existingVerified);
      expect(previewItem.provenance).toMatchObject({
        actualProvider: "pressmake-procedural",
        actualSource: "built-in",
        state: "fallback_preview",
        badgeLabel: "内置试听 · 原 ElevenLabs 任务未完成",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: firstOpId,
      });

      // Original failed external task is STILL preserved alongside the new preview task
      const tasks = readMediaTaskQueue(window.localStorage, "proj-A");
      expect(tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operationId: firstOpId, status: "failed" }),
          expect.objectContaining({ operationId: secondReq.idempotencyKey, status: "ready" }),
        ]),
      );
    } finally {
      h.cleanup();
    }
  });

  it("isolates A/B project switching and out-of-order async completion", async () => {
    let resolveProjA!: (val: unknown) => void;
    const generateSfx = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveProjA = resolve;
        }),
    );

    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      const inflight = h.controller.handleAiAudio(false);
      // User switches from proj-A to proj-B before proj-A's request settles
      h.switchProject("proj-B", "22222222-2222-4222-8222-222222222222");
      resolveProjA({
        outcome: "completed",
        provider: "elevenlabs",
        model: "eleven_text_to_sound_v3",
        mediaType: "audio/mpeg",
        bytesBase64: "SUQzAw==",
        durationSec: 2.0,
      });
      await inflight;

      // Late proj-A result must NOT load into proj-B's stage or write into proj-B's task list
      expect(h.loadedStageItems).toHaveLength(0);
      expect(readMediaTaskQueue(window.localStorage, "proj-B")).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("keeps a late task failure off the active task banner and ignores stale action buttons after switching", async () => {
    const generateSfx = vi.fn(async () => ({
      outcome: "unknown_outcome",
      provider: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      canOfferBuiltinPreview: true,
    }));
    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      await h.controller.handleAiAudio(false);
      const active = h.dom.aiAudioOperationId.value;
      const session = { projectId: "proj-A", projectSessionId: "11111111-1111-4111-8111-111111111111" };
      h.controller.handleMediaJobReadyNotice({
        ...session,
        kind: "sfx", jobId: "older-job", operationId: "older-operation", outcome: "failed",
        provider: "elevenlabs", model: "eleven_text_to_sound_v3",
        settledAt: new Date().toISOString(), version: 1,
      });
      const banner = h.container.findById("ai-audio-intent-notice");
      expect(banner?.dataset.audioOperationId).toBe(active);
      expect(banner?.allText()).toContain("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");
      expect(readMediaTaskQueue(window.localStorage, "proj-A")).toEqual(expect.arrayContaining([
        expect.objectContaining({ operationId: "older-operation", status: "failed" }),
      ]));
      const button = banner?.findButtons().find((item) => item.textContent === "试用内置音效");
      expect(button).toBeDefined();
      h.switchProject("proj-B", "22222222-2222-4222-8222-222222222222");
      button!.click();
      expect(generateSfx).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it("projects deduplicated Workbench turn audio notices and formats provenance badges while redacting all canary secrets", () => {
    const poisoned =
      "err sk_canary_secret_999 xi-api-key: canary_key_123 Bearer canary_token_456 https://cdn.test/a.mp3?token=canary_url_789";

    const cleanText = sanitizeWorkshopAudioText(poisoned);
    for (const canary of CANARIES) {
      expect(cleanText).not.toContain(canary);
    }

    expect(
      formatWorkshopAudioNoticeCopy({
        kind: "sfx",
        outcome: "pending",
        providerId: "elevenlabs",
        providerName: "ElevenLabs",
      }),
    ).toBe("ElevenLabs 已收到请求。可在音频任务中查看进度。");

    expect(
      formatWorkshopAudioNoticeCopy({
        kind: "music",
        outcome: "unknown_outcome",
        providerId: "elevenlabs",
        providerName: "ElevenLabs",
      }),
    ).toBe("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");

    // Stage provenance badges
    const baseItem: AudioStageItem = {
      key: "mem:ai-audio",
      title: "重击",
      dataUrl: "data:audio/wav;base64,UklGRg==",
      meta: "meta",
      sourceKind: "ai-audio",
    };
    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "elevenlabs",
          actualProvider: "elevenlabs",
          actualProviderName: "ElevenLabs",
          actualSource: "external",
          state: "verified",
        },
      }),
    ).toBe("ElevenLabs · 已生成");

    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "pressmake-procedural",
          actualProvider: "pressmake-procedural",
          actualSource: "built-in",
          state: "verified",
        },
      }),
    ).toBe("内置音频");

    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "pressmake-procedural",
          actualProvider: "pressmake-procedural",
          actualSource: "built-in",
          state: "fallback_preview",
          originExternalProvider: "elevenlabs",
          originExternalProviderName: "ElevenLabs",
        },
      }),
    ).toBe("内置试听 · 原 ElevenLabs 任务未完成");

    // Turn live timeline notice projection + secret redaction
    const failedTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "sfx",
      operationId: "op-hit-1",
      outcome: "failed",
      provider: "elevenlabs",
      errorMessage: poisoned,
    });
    expect(failedTurnNotice.message).toBe("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
    expect(failedTurnNotice.showProviderAction).toBe(true);
    expect(failedTurnNotice.showWorkshopAction).toBe(true);
    for (const canary of CANARIES) {
      expect(JSON.stringify(failedTurnNotice)).not.toContain(canary);
    }

    const pendingTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "music",
      operationId: "op-bgm-1",
      outcome: "pending",
      provider: "elevenlabs",
    });
    expect(pendingTurnNotice.message).toBe("ElevenLabs 已收到请求。可在音频任务中查看进度。");

    const unknownTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "sfx",
      operationId: "op-hit-2",
      outcome: "unknown_outcome",
      provider: "elevenlabs",
    });
    expect(unknownTurnNotice.message).toBe("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");
  });

  it("renders playback fallback warning linked to original task on the audio waveform stage", () => {
    const h = makeWorkshopAudioHarness();
    try {
      const stageHeader = new FakeElement("div", "audio-stage-header");
      const audioStageMeta = new FakeElement("div", "audio-stage-meta");
      stageHeader.appendChild(audioStageMeta);
      const stageDom = new Proxy(
        {
          audioStageMeta,
          audioStageTitle: new FakeElement("div", "audio-stage-title"),
          audioStageTime: new FakeElement("div", "audio-stage-time"),
          audioStagePlayBtn: new FakeElement("button", "audio-stage-play-btn"),
          audioStageLoopBtn: new FakeElement("button", "audio-stage-loop-btn"),
          audioStageRegenBtn: new FakeElement("button", "audio-stage-regen-btn"),
          audioStageToChatBtn: new FakeElement("button", "audio-stage-to-chat-btn"),
          audioStageAdoptBtn: new FakeElement("button", "audio-stage-adopt-btn"),
          aiAudioOperationId: h.dom.aiAudioOperationId,
          aiAudioKindSelect: h.dom.aiAudioKindSelect,
        } as Record<string, FakeElement>,
        {
          get(target, prop: string) {
            if (!(prop in target)) target[prop] = new FakeElement("div", prop);
            return target[prop];
          },
        },
      );
      const handleAiAudio = vi.fn(async () => {});
      const stageController = createAudioWaveformStageController(
        {
          dom: stageDom,
          desktop: {},
          stage: {},
          shell: { showToast: vi.fn(), updateStatusChrome: vi.fn() },
          state: {
            settings: {},
            project: { snapshot: { project: { projectId: "proj-A" }, projectSessionId: "11111111-1111-4111-8111-111111111111" } },
            turn: {},
          },
        } as unknown as AssetsWorkshopContext,
        h.localState,
        {
          isDeveloperMode: () => false,
          collectExistingWorkspacePaths: () => new Set(),
          insertInstructionIntoComposer: vi.fn(),
          readProjectMediaTasks: () => [],
          handleAiAudio,
          renderMediaCapabilitiesUi: vi.fn(),
          resetWorkspaceMedia: vi.fn(),
          renderAssetsPanel: vi.fn(),
          refreshWorkspaceMediaSection: vi.fn(async () => {}),
        },
      );

      stageController.showPlaybackFallbackWarning({
        cueLabel: "重击",
        operationId: "op-ext-heavy-hit",
        kind: "sfx",
      });

      const warningBanner = h.container.findById("audio-stage-playback-warning");
      expect(warningBanner).not.toBeNull();
      expect(warningBanner?.allText()).toContain("本局的「重击」音效读取失败，暂用内置音效。");
      const taskBtn = warningBanner?.findButtons().find((b) => b.textContent.includes("查看原音频任务"));
      expect(taskBtn).toBeDefined();
      taskBtn!.click();
      expect(h.dom.aiAudioOperationId.value).toBe("op-ext-heavy-hit");
      expect(handleAiAudio).toHaveBeenCalledWith(true, "重击");

      stageController.clearPlaybackFallbackWarning();
      expect(warningBanner?.classList.contains("hidden")).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});
