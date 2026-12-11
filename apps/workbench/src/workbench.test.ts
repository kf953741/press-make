import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiSettingsSchema,
  GEMINI_TTS_VOICES,
  MINIMAX_SPEECH_VOICES,
  OPENAI_SPEECH_VOICES,
  type AiSettings,
  type CapabilityModelOption,
  type DirectorSpec,
  type ExecutionPlanProposal,
  type FailedPlaytestDiagnosis,
} from "@pressmake/protocol";
import {
  PreviewBridgeClient,
  classifyStageProfilerHealth,
  clientPointToNormalizedStageCoords,
  computeStageProfilerSample,
  parseStageProjectionSnapshot,
  shouldSubmitComposerKeydown,
} from "./bridge-client.js";
import { STAGE_VIEWPORT_PRESETS, isStageViewportPreset } from "./preview-stage.js";
import { parseDirectTuning } from "./creator-flow.js";
import {
  CodeEditorController,
  detectCodeLanguage,
  getCodeLanguageLabel,
} from "./code-editor.js";
import { RevisionEvidenceCache, auditedActionEvidenceFrames, buildPlaytestPolishPrompt, evidenceFrameLabel, summarizeRevisionEvidence } from "./evidence.js";
import { createGodotStatusRequestGate } from "./godot-status.js";
import { decodeGlbDataUrl, parseGlbTrianglesForViewer } from "./glb-viewer.js";
import { SpriteSheetPlayer, computeSpriteFrameRect, guessSpriteSheetGrid } from "./sprite-animator.js";
import {
  PROP_3D_STUDIO_PRESETS,
  SFX_STUDIO_PRESETS,
  applySkillCompletion,
  buildMcpSetupSnippets,
  filterSkillsForQuery,
  findActiveSkillTrigger,
  formatPlayableAdBudgetBadge,
  isComposerImeActive,
  parseAvoidListInput,
  parseHexPaletteInput,
  validatePlayableCtaUrlInput,
} from "./workshop-helpers.js";
import {
  BUILTIN_PROVIDER_IDS,
  CUSTOM_SPEECH_VOICE_SENTINEL,
  MAX_COMPOSER_ATTACHMENTS,
  appendComposerAttachment,
  applyMediaDefaultChange,
  applyStarterPrompt,
  buildFailureDiagnosisRepairPayload,
  buildFallbackMediaCapabilities,
  buildRuntimeConsoleRepairPrompt,
  decodeMediaModelRef,
  encodeMediaModelRef,
  filterProvidersCatalog,
  findCatalogTemplateBySkeleton,
  formatQrSvgDataUrl,
  isAiReadyForSettings,
  isLoopbackBaseUrl,
  isPortraitSkeleton,
  matchesProviderCapabilityFilter,
  parseModelIdList,
  removeCustomProviderFromSettings,
  resolveByokProfileForPreset,
  resolveByokProfileStorageKey,
  resolveEffectiveImageModel,
  resolveEffectiveSpeechModel,
  resolveSpeechVoiceOptions,
  resolveStarterPromptRecipes,
  resolveTemplatesForEngine,
  resolveTtsVoiceUiSelection,
  slugifyProviderId,
  validateComposerAttachment,
  validateCustomProviderDraft,
} from "./main.js";
import { createExportPopover } from "./exports.js";
import { createWorkbenchI18n } from "./i18n.js";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { formatRollbackTiming, measureFirstInteractiveMs } from "./rollback-feedback.js";
import {
  GODOT_PLUGIN_STORAGE_KEY,
  createSettingsModal,
  formatWelcomeOnboardingPill,
} from "./settings-modal.js";
import { CreatorSessionClient } from "./session/creator-session-client.js";
import { buildVerifiedPointEditEntityBinding } from "./stage-point-edit.js";
import { SingleStageController } from "./stage-controller.js";
import { createWorkbenchState } from "./state.js";
import { createPlanDirectorSpecElement, createStreamView } from "./stream-view.js";
import { createTurnController } from "./turns.js";
import { createUiModeController } from "./ui-mode.js";
import type {
  ByokPresetDefinition,
  PreviewSessionInfo,
  RevisionEvidenceResponse,
  StageConsoleEntry,
  StageProjectionSnapshot,
} from "./types.js";

const preview: PreviewSessionInfo = {
  projectSessionId: "session",
  baseUrl: "http://127.0.0.1:45678",
  origin: "http://127.0.0.1:45678",
  revision: 1,
  isPrebuiltSample: false,
  artifactDigestHex: "digest",
  artifactDigestLabel: "digest-label",
  bridgeNonce: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
  frameAncestorsOrigin: "pressmake://workbench",
  seed: 42,
  sceneId: "cove-main",
};

function makeViewerGlb(options: {
  vertexCount?: number;
  indexCount?: number;
  nodeCopies?: number;
  nodes?: Record<string, unknown>[];
  roots?: number[];
} = {}): Buffer {
  const { vertexCount = 3, indexCount = 3, nodeCopies = 1 } = options;
  const posLen = vertexCount * 12;
  const indexLen = indexCount * 2;
  const bin = Buffer.alloc(posLen + indexLen + (4 - indexLen % 4) % 4);
  bin.writeFloatLE(1, 12); // [1, 0, 0]
  bin.writeFloatLE(1, 28); // [0, 1, 0]
  for (let i = 0; i < indexCount; i++) bin.writeUInt16LE(i % 3, posLen + i * 2);
  const nodes = options.nodes ?? Array.from({ length: nodeCopies }, () => ({ mesh: 0, translation: [0, 2, 0] }));
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: options.roots ?? nodes.map((_, i) => i) }],
    nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, mode: 4 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0.25, 0.1, 1] } }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posLen },
      { buffer: 0, byteOffset: posLen, byteLength: indexLen },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertexCount, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: indexCount, type: "SCALAR" },
    ],
  };
  const json = Buffer.from(JSON.stringify(gltf));
  const jsonLen = json.length + (4 - json.length % 4) % 4;
  const binHeader = 20 + jsonLen;
  const glb = Buffer.alloc(binHeader + 8 + bin.length);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonLen, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  json.copy(glb, 20);
  glb.fill(0x20, 20 + json.length, binHeader);
  glb.writeUInt32LE(bin.length, binHeader);
  glb.writeUInt32LE(0x004e4942, binHeader + 4);
  bin.copy(glb, binHeader + 8);
  return glb;
}

function revisionEvidenceFixture(revision: number, frameCharacters: number): RevisionEvidenceResponse {
  return {
    revision: { revision },
    evidence: { promotable: true, assertions: [] },
    frames: [{ name: "03-desktop-action.png", dataUrl: `data:image/png;base64,${"A".repeat(frameCharacters)}` }],
  } as unknown as RevisionEvidenceResponse;
}

it("ignores a late Godot probe or stale generation after applying the newer save", async () => {
  const request = createGodotStatusRequestGate();
  const apply = vi.fn();
  let resolveProbe!: (status: { generation: number; configuredPath: string }) => void;
  const probe = new Promise<{ generation: number; configuredPath: string }>((resolve) => {
    resolveProbe = resolve;
  });
  const previous = request(() => probe, apply);
  const latest = { generation: 2, configuredPath: "/new/godot" };
  expect(await request(async () => latest, apply)).toBe(latest);
  resolveProbe({ generation: 1, configuredPath: "/old/godot" });
  expect(await previous).toBeNull();
  expect(await request(async () => ({ generation: 1, configuredPath: "/old/godot" }), apply)).toBeNull();
  expect(apply.mock.calls).toEqual([[latest]]);
});

describe("@pressmake/workbench — DPI coordinate mapping, IME safety & MessageChannel bridge client", () => {
  it("maps CSS pointer coordinates consistently across 100%, 125%, and 150% DPI viewport rects", () => {
    const rects = [
      { label: "100%", left: 312, top: 74, width: 1024, height: 576 },
      { label: "125%", left: 249.6, top: 59.2, width: 819.2, height: 460.8 },
      { label: "150%", left: 208, top: 49.333, width: 682.667, height: 384 },
    ];
    for (const rect of rects) {
      const center = clientPointToNormalizedStageCoords(
        rect,
        rect.left + rect.width * 0.5,
        rect.top + rect.height * 0.72,
      );
      expect(center.inside).toBe(true);
      expect(center.normX).toBeCloseTo(0.5, 4);
      expect(center.normY).toBeCloseTo(0.72, 4);
    }

    const outside = clientPointToNormalizedStageCoords(
      { left: 100, top: 100, width: 400, height: 300 },
      50,
      450,
    );
    expect(outside.inside).toBe(false);
    expect(outside.normX).toBe(0);
    expect(outside.normY).toBe(1);

    const invalid = clientPointToNormalizedStageCoords(
      { left: 0, top: 0, width: 0, height: 300 },
      10,
      10,
    );
    expect(invalid.inside).toBe(false);
  });

  it("blocks premature Enter submit during CJK IME composition and Shift+Enter", () => {
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: true,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 229,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        imeComposingState: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: true,
        isComposing: false,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(true);
  });

  it("completes MessageChannel handshake on exact nonce, supports tune/pick/restart/teardown, and degrades to legacy on mismatch", async () => {
    const validNonce = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    const expectedOrigin = "http://127.0.0.1:45678";
    const client = new PreviewBridgeClient();

    // Mock iframe contentWindow honoring exact nonce & origin
    const fakeIframeWindow = {
      postMessage(data: Record<string, unknown>, targetOrigin: string, transfer?: MessagePort[]) {
        if (targetOrigin !== expectedOrigin) return;
        if (data.type !== "pm:bridge:connect" || data.nonce !== validNonce || !transfer?.[0]) return;
        const port = transfer[0];
        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>;
          if (msg.type === "pm:bridge:tune") {
            port.postMessage({
              type: "pm:bridge:tuned",
              reqId: msg.reqId,
              appliedKeys: Object.keys((msg.patch as Record<string, unknown>) ?? {}),
              tuning: { turnRate: 4.2, boostMultiplier: 2.0 },
            });
          } else if (msg.type === "pm:bridge:pick") {
            port.postMessage({
              type: "pm:bridge:picked",
              reqId: msg.reqId,
              normX: msg.normX,
              normY: msg.normY,
              object: {
                objectId: "hero-sailboat",
                label: "主角帆船",
                kind: "player",
                screenBounds: { x: 0.46, y: 0.65, w: 0.08, h: 0.1 },
              },
            });
          } else if (msg.type === "pm:bridge:restart") {
            port.postMessage(
              msg.seed === -999
                ? { type: "pm:bridge:restarted", reqId: msg.reqId }
                : {
                    type: "pm:bridge:restarted",
                    reqId: msg.reqId,
                    seed: msg.seed ?? 42,
                    sceneId: "cove-main",
                    phase: "playing",
                    tick: 0,
                  },
            );
          } else if (msg.type === "pm:bridge:teardown") {
            port.postMessage({ type: "pm:bridge:torn_down", reqId: msg.reqId });
            port.close();
          }
        };
        port.start();
        port.postMessage({
          type: "pm:bridge:ready",
          protocolVersion: 1,
          nonce: validNonce,
          sceneId: "cove-main",
          seed: 42,
          phase: "menu",
          tuning: { turnRate: 3.1, boostMultiplier: 1.65 },
        });
      },
    } as unknown as Window;

    // 1. Wrong nonce MUST degrade cleanly to legacy without throwing
    const wrongRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: "wrong-nonce-1111111111111111",
      timeoutMs: 220,
      maxAttempts: 2,
    });
    expect(wrongRes.mode).toBe("legacy");
    expect(client.getMode()).toBe("legacy");

    // 2. Valid nonce connects cleanly & executes RPCs with strict response validation
    const okRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 600,
      maxAttempts: 3,
    });
    expect(okRes.mode).toBe("connected");
    expect(client.getMode()).toBe("connected");

    const tuned = await client.tune({ turnRate: 4.2, boostMultiplier: 2.0 });
    expect(tuned?.appliedKeys).toEqual(["turnRate", "boostMultiplier"]);

    const picked = await client.pick(0.5, 0.7);
    expect(picked?.objectId).toBe("hero-sailboat");

    expect(await client.restart(42, true)).toBe(true);
    // P1-5 regression: incomplete `restarted` reply missing seed/sceneId/phase/tick MUST return false!
    expect(await client.restart(-999, true)).toBe(false);

    // P1-1 regression: immediate teardown acknowledgement resolves well under the 350ms timeout!
    const tdStart = Date.now();
    await client.teardown();
    expect(Date.now() - tdStart).toBeLessThan(150);
    expect(client.getMode()).toBe("disconnected");

    // 3. P1-1 regression: a superseded/timed-out stale handshake MUST NOT disconnect a newer active connection!
    const slowSilentWindow = {
      postMessage() {
        // never responds (simulates slow legacy iframe)
      },
    } as unknown as Window;
    const staleAttempt = client.connect({
      targetWindow: slowSilentWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 260,
      maxAttempts: 2,
    });
    const freshRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 600,
      maxAttempts: 3,
    });
    const staleRes = await staleAttempt;
    expect(staleRes.mode).toBe("superseded");
    expect(freshRes.mode).toBe("connected");
    expect(client.getMode()).toBe("connected");
    const tunedAfterStaleTimeout = await client.tune({ turnRate: 4.0 });
    expect(tunedAfterStaleTimeout?.appliedKeys).toEqual(["turnRate"]);
    await client.teardown();
  });

  it("rejects invalid RPC inputs and malformed pick, tune, select, and restart replies", async () => {
    const client = new PreviewBridgeClient();
    const requests: Record<string, unknown>[] = [];
    let reply: Record<string, unknown> = {};
    const targetWindow = {
      postMessage(_: unknown, _origin: string, [port]: [MessagePort]) {
        port.onmessage = ({ data }) => {
          if (data.type === "pm:bridge:teardown") {
            port.postMessage({ type: "pm:bridge:torn_down", reqId: data.reqId });
            port.close();
            return;
          }
          requests.push(data);
          port.postMessage({ ...reply, reqId: data.reqId });
        };
        port.start();
        port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: preview.bridgeNonce });
      },
    } as unknown as Window;
    try {
      await expect(client.connect({
        targetWindow,
        targetOrigin: preview.origin,
        nonce: preview.bridgeNonce,
        tuningSpecs: [{
          key: "turnRate", label: "Turn", type: "number", category: "feel",
          min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1,
        }],
      })).resolves.toMatchObject({ mode: "connected" });

      expect(await client.pick(NaN, 0.7)).toBeNull();
      expect(await client.pick(0.5, 1.1)).toBeNull();
      expect(await client.tune({ turnRate: Infinity })).toBeNull();
      expect(await client.tune({ turnRate: 9 })).toBeNull();
      expect(await client.select(" ")).toBeNull();
      expect(await client.restart(NaN)).toBe(false);
      expect(await client.restart(42, "yes" as never)).toBe(false);
      expect(requests).toHaveLength(0);

      const hit = {
        objectId: "hero-sailboat", label: "Boat", kind: "player",
        screenBounds: { x: 0.46, y: 0.65, w: 0.08, h: 0.1 },
      };
      for (const normX of [NaN, Infinity, -0.1, 0.8]) {
        reply = { type: "pm:bridge:picked", normX, normY: 0.7, object: hit };
        expect(await client.pick(0.5, 0.7)).toBeNull();
      }
      reply = { type: "pm:bridge:picked", normX: 0.5, normY: 0.7, object: hit };
      expect(await client.pick(0.5, 0.7)).toEqual(hit);

      for (const tuning of [
        { turnRate: NaN }, { turnRate: Infinity }, { turnRate: 9 },
        { turnRate: 4.17 }, { turnRate: { value: 4.2 } }, [], new Map(), {},
      ]) {
        reply = { type: "pm:bridge:tuned", appliedKeys: ["turnRate"], tuning };
        expect(await client.tune({ turnRate: 4.2 })).toBeNull();
      }
      reply = { type: "pm:bridge:tuned", appliedKeys: ["turnRate"], tuning: { turnRate: 4.2 } };
      expect(await client.tune({ turnRate: 4.15 })).toEqual({
        appliedKeys: ["turnRate"], tuning: { turnRate: 4.2 },
      });

      reply = { type: "pm:bridge:selected", selectedObjectId: "" };
      expect(await client.select(hit.objectId)).toBeNull();
      reply = { type: "pm:bridge:selected", selectedObjectId: "other" };
      expect(await client.select(hit.objectId)).toBeNull();
      reply = { type: "pm:bridge:selected", selectedObjectId: hit.objectId };
      expect(await client.select(hit.objectId)).toBe(hit.objectId);

      const restarted = { type: "pm:bridge:restarted", seed: 42, sceneId: "cove-main", phase: "playing", tick: 0 };
      for (const overrides of [
        { phase: "" }, { phase: "unknown" }, { tick: -1 }, { tick: 0.5 }, { tick: Infinity }, { seed: 43 },
      ]) {
        reply = { ...restarted, ...overrides };
        expect(await client.restart(42)).toBe(false);
      }
      reply = restarted;
      expect(await client.restart(42)).toBe(true);
    } finally {
      await client.teardown();
    }
  });
});

describe("@pressmake/workbench preview mount and rollback", () => {
  it("rechecks the stage after asynchronous freeze capture before navigating or committing B", async () => {
    const stage = new SingleStageController();
    const iframe = Object.assign(new EventTarget(), { src: "about:blank" });
    let finishCapture!: (dataUrl: string) => void;
    const capture = new Promise<string>((resolve) => { finishCapture = resolve; });
    const visible = vi.fn(() => true);
    const mount = stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview,
      canMount: visible,
      captureFreezeFrame: true,
      captureRect: () => capture,
      onFreezeFrame: vi.fn(),
      abState: {
        active: true, showing: "B", revA: 1, revB: 2, seed: 42,
        sceneId: "cove-main", displayedConfigValues: { turnRate: 4.2 },
      },
    });
    visible.mockReturnValue(false);
    finishCapture("data:image/png;base64,AA==");
    await expect(mount).resolves.toMatchObject({ mounted: false });
    expect(iframe.src).toBe("about:blank");
    expect(stage.getCurrentPreview()).toBeNull();
    expect(stage.getAbState()).toBeNull();
  });

  it("unloads an in-flight target when its Game tab is hidden during navigation", async () => {
    const stage = new SingleStageController();
    const controller = new AbortController();
    let onNavigate!: () => void;
    const navigated = new Promise<void>((resolve) => { onNavigate = resolve; });
    let src = "about:blank";
    const iframe = Object.defineProperty(new EventTarget(), "src", {
      get: () => src,
      set: (url: string) => {
        src = url;
        if (src !== "about:blank") onNavigate();
      },
    });
    const mounted = stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview,
      enableBridge: false,
      signal: controller.signal,
    });
    await navigated;
    controller.abort();
    expect(src).toBe("about:blank");
    await expect(mounted).resolves.toMatchObject({ mounted: false });
    iframe.dispatchEvent(new Event("load"));
    expect(stage.getCurrentPreview()).toBeNull();
  });

  it("reports first-frame timing only after a live projection with visible objects", async () => {
    vi.useFakeTimers();
    const hostTiming = { sqlCommitMs: 8, totalMs: 20 };
    const projection: StageProjectionSnapshot = {
      sceneId: preview.sceneId,
      seed: preview.seed,
      phase: "menu", tick: 0, score: 0, ringsPassed: 0, totalRings: 4,
      hull: 3, maxHull: 3, boostCharge: 1, selectedObjectId: null,
      viewport: { cssWidth: 800, cssHeight: 450, dpr: 2 },
      objects: [],
    };
    try {
      const zeroProjection = measureFirstInteractiveMs(async () => preview, () => projection);
      await vi.advanceTimersByTimeAsync(800);
      const timeoutMs = await zeroProjection;
      expect(timeoutMs).toBeNull();
      expect(formatRollbackTiming(hostTiming, timeoutMs)).toBe(
        "SQL 8ms · 宿主回退总计 20ms（未收到实时投影，未确认首帧可操作）",
      );
      expect(await measureFirstInteractiveMs(async () => preview, () => undefined)).toBeNull();

      const readProjection = vi.fn(() => projection);
      const pending = measureFirstInteractiveMs(async () => preview, readProjection);
      await vi.advanceTimersByTimeAsync(40);
      readProjection.mockReturnValue({
        ...projection,
        objects: [{ objectId: "boat", label: "Boat", kind: "player", screenBounds: { x: 0.4, y: 0.5, w: 0.1, h: 0.1 } }],
      });
      await vi.advanceTimersByTimeAsync(40);
      expect(formatRollbackTiming(hostTiming, await pending)).toMatch(/首帧可操作 \d+ms$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("@pressmake/workbench M5 — CodeMirror 6, console bridge, attachments, failure diagnosis & multi-provider BYOK", () => {
  it("CodeEditorController detects languages, syncs dark/light themes, enforces read-only, and updates docs cleanly", () => {
    expect(detectCodeLanguage("src/sim.ts")).toBe("typescript");
    expect(detectCodeLanguage("src/App.tsx")).toBe("tsx");
    expect(detectCodeLanguage("scripts/build.mjs")).toBe("javascript");
    expect(detectCodeLanguage("src/config.json")).toBe("json");
    expect(detectCodeLanguage("index.html")).toBe("html");
    expect(detectCodeLanguage("styles.css")).toBe("css");
    expect(detectCodeLanguage("README.md")).toBe("markdown");
    expect(detectCodeLanguage("scripts/main.gd")).toBe("plain");
    expect(getCodeLanguageLabel("plain", "scripts/main.gd")).toBe("GDScript");
    expect(getCodeLanguageLabel("plain", "scenes/main.tscn")).toBe("Godot Scene");

    const changes: string[] = [];
    const cursors: Array<{ line: number; col: number }> = [];
    const editor = new CodeEditorController({
      doc: "const speed = 1;\r\nconst boost = 2;",
      filePath: "src/main.ts",
      theme: "dark",
      readOnly: true,
      onChange: (v) => changes.push(v),
      onCursorChange: (pos) => cursors.push(pos),
    });

    expect(editor.getLanguage()).toBe("typescript");
    expect(editor.getTheme()).toBe("dark");
    expect(editor.isReadOnly()).toBe(true);
    expect(editor.getValue()).toBe("const speed = 1;\nconst boost = 2;");
    expect(cursors[0]).toEqual({ line: 1, col: 1 });

    // Read-only mode blocks edits
    editor.replaceContent("const blocked = true;");
    expect(editor.getValue()).toBe("const speed = 1;\nconst boost = 2;");
    expect(changes).toHaveLength(0);

    // Switching readOnly -> false enables edits and fires onChange
    editor.setReadOnly(false);
    expect(editor.isReadOnly()).toBe(false);
    editor.replaceContent("const speed = 3;\nconst boost = 4;");
    expect(editor.getValue()).toBe("const speed = 3;\nconst boost = 4;");
    expect(changes).toEqual(["const speed = 3;\nconst boost = 4;"]);

    // Switching files updates language and does NOT fire spurious onChange
    editor.setDocument('{"turnRate": 3.1}', "src/config.json");
    expect(editor.getLanguage()).toBe("json");
    expect(editor.getValue()).toBe('{"turnRate": 3.1}');
    expect(changes).toHaveLength(1);

    // Switching theme dark <-> light succeeds
    editor.setTheme("light");
    expect(editor.getTheme()).toBe("light");
    editor.setTheme("dark");
    expect(editor.getTheme()).toBe("dark");

    // Plain-text fallback for GDScript
    editor.setDocument("extends Node2D\nfunc _ready():\n\tpass", "main.gd");
    expect(editor.getLanguage()).toBe("plain");
    expect(editor.getLanguageLabel()).toBe("GDScript");

    editor.destroy();
    expect(editor.getValue()).toBe("");
  });

  it("SingleStageController verifies strict origin + iframe source for pm:preview:console and resets buffer on remount", async () => {
    const stage = new SingleStageController();
    const fakeIframeWindow = { tag: "iframe-window-1" } as unknown as Window;
    const otherWindow = { tag: "spoofed-window" } as unknown as Window;
    let src = "about:blank";
    const iframe = Object.defineProperties(new EventTarget(), {
      src: {
        get: () => src,
        set: (url: string) => {
          src = url;
          queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
        },
      },
      contentWindow: {
        get: () => fakeIframeWindow,
      },
    }) as unknown as HTMLIFrameElement;

    const received: StageConsoleEntry[] = [];
    const resets = vi.fn();
    stage.onConsoleEntry((entry) => received.push(entry));
    stage.onConsoleReset(resets);

    // Before mount: messages are strictly rejected
    expect(
      stage.handleConsoleMessageEvent({
        origin: preview.origin,
        source: fakeIframeWindow,
        data: { type: "pm:preview:console", level: "error", source: "window_error", message: "Early spoof" },
      }),
    ).toBeNull();

    const mounted = await stage.mount(iframe, { preview, enableBridge: false });
    expect(mounted.mounted).toBe(true);

    // Wrong origin rejected
    expect(
      stage.handleConsoleMessageEvent({
        origin: "https://evil.example",
        source: fakeIframeWindow,
        data: { type: "pm:preview:console", level: "error", source: "console", message: "Cross origin" },
      }),
    ).toBeNull();

    // Wrong source window rejected
    expect(
      stage.handleConsoleMessageEvent({
        origin: preview.origin,
        source: otherWindow,
        data: { type: "pm:preview:console", level: "error", source: "console", message: "Wrong iframe" },
      }),
    ).toBeNull();

    // Wrong message type rejected
    expect(
      stage.handleConsoleMessageEvent({
        origin: preview.origin,
        source: fakeIframeWindow,
        data: { type: "pm:bridge:other", level: "error", message: "Not console" },
      }),
    ).toBeNull();

    // Valid origin + exact contentWindow + pm:preview:console accepted
    const accepted = stage.handleConsoleMessageEvent({
      origin: preview.origin,
      source: fakeIframeWindow,
      data: {
        type: "pm:preview:console",
        protocolVersion: 1,
        level: "error",
        source: "window_error",
        message: "TypeError: Cannot read properties of undefined (reading 'x')",
        stack: "TypeError: Cannot read properties of undefined\n    at update (game.js:42:11)",
        filename: "game.js",
        lineno: 42,
        colno: 11,
        timestamp: "2026-11-30T00:00:00.000Z",
      },
    });
    expect(accepted).not.toBeNull();
    expect(accepted?.level).toBe("error");
    expect(accepted?.lineno).toBe(42);
    expect(received).toHaveLength(1);
    expect(stage.getConsoleEntries()).toHaveLength(1);

    // Remounting resets console buffer cleanly
    const preview2: PreviewSessionInfo = { ...preview, revision: 2, origin: "http://127.0.0.1:45679", baseUrl: "http://127.0.0.1:45679" };
    await stage.mount(iframe, { preview: preview2, enableBridge: false });
    expect(stage.getConsoleEntries()).toHaveLength(0);
    expect(resets).toHaveBeenCalled();

    // Old origin is now rejected after remount to new origin
    expect(
      stage.handleConsoleMessageEvent({
        origin: preview.origin,
        source: fakeIframeWindow,
        data: { type: "pm:preview:console", level: "warn", source: "console", message: "Stale origin" },
      }),
    ).toBeNull();

    await stage.unmount(iframe);
    stage.dispose();
  });

  it("validates composer reference image attachments (MIME, data URL, max 4 cap)", () => {
    const validPng = {
      id: "att-1",
      name: "ref.png",
      mediaType: "image/png" as const,
      dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    };
    expect(validateComposerAttachment(validPng).ok).toBe(true);

    // Rejects SVG / XSS payloads
    expect(
      validateComposerAttachment({
        id: "att-svg",
        mediaType: "image/svg+xml",
        dataUrl: "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+",
      }).ok,
    ).toBe(false);

    // Rejects mismatched mediaType vs dataUrl prefix
    expect(
      validateComposerAttachment({
        id: "att-mismatch",
        mediaType: "image/jpeg",
        dataUrl: validPng.dataUrl,
      }).ok,
    ).toBe(false);

    // Enforces MAX_COMPOSER_ATTACHMENTS = 4
    let list: Array<typeof validPng> = [];
    for (let i = 0; i < MAX_COMPOSER_ATTACHMENTS; i++) {
      const res = appendComposerAttachment(list, { ...validPng, id: `att-${i}` });
      expect(res.ok).toBe(true);
      if (res.ok) list = res.next as Array<typeof validPng>;
    }
    expect(list).toHaveLength(4);
    const overflow = appendComposerAttachment(list, { ...validPng, id: "att-5" });
    expect(overflow.ok).toBe(false);
  });

  it("builds targeted resume-from-candidate repair payload from FailedPlaytestDiagnosis without force-saving", () => {
    const candidateRev = "a".repeat(64);
    const desktopShot = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const mobileShot = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC";
    const diagnosis: FailedPlaytestDiagnosis = {
      stage: "playtest",
      headlineZh: "移动端操控或界面未通过试玩验收",
      summaryZh: "移动端操控未响应：虚拟摇杆未触发移动。当前可玩版本已安全保留。",
      itemsZh: [
        "移动端操控未响应：触屏输入后主角未移动",
        "未捕获脚本异常：ReferenceError: touchControls is not defined",
      ],
      rawReasons: [
        "Failed mandatory assertion \"real_input_moves_player\" on viewport \"mobile\"",
        "Uncaught pageErrors: ReferenceError: touchControls is not defined",
      ],
      failedAssertions: [
        {
          viewportId: "mobile",
          id: "real_input_moves_player",
          name: "Real input moves player",
          message: "delta=0",
        },
      ],
      consoleErrors: ["ReferenceError: touchControls is not defined"],
      pageErrors: ["ReferenceError: touchControls is not defined"],
      frames: [
        { name: "desktop-gameplay.png", viewportId: "desktop", dataUrl: desktopShot },
        { name: "mobile-gameplay.png", viewportId: "mobile", dataUrl: mobileShot },
      ],
      candidateSourceRev: candidateRev,
      baseline: { attemptId: "attempt-a", baseRevision: 1, baseCasVersion: 1, baseSourceRev: "c".repeat(64) },
    };

    const payload = buildFailureDiagnosisRepairPayload(diagnosis);
    expect(payload.resumeFromCandidateSourceRev).toBe(candidateRev);
    expect(payload.resumeCandidateBaseline).toEqual(diagnosis.baseline);
    expect(payload.resumeFailureContext.stage).toBe("playtest");
    expect(payload.resumeFailureContext.summary).toBe(diagnosis.summaryZh);
    expect(payload.resumeFailureContext.screenshotDataUrls).toEqual([desktopShot, mobileShot]);
    expect(payload.resumeFailureContext.details).toContain("移动端操控未响应：触屏输入后主角未移动");
    expect(payload.resumeFailureContext.details).toContain("ReferenceError: touchControls is not defined");
    // Deduplicates repeated pageError / consoleError lines
    expect(
      payload.resumeFailureContext.details.filter((d) => d === "ReferenceError: touchControls is not defined"),
    ).toHaveLength(1);
    expect(payload.prompt).toContain("定向续修");
    expect(payload.prompt).toContain(diagnosis.headlineZh);
    const fromCurrent = buildFailureDiagnosisRepairPayload(diagnosis, false);
    expect(fromCurrent.resumeFromCandidateSourceRev).toBeUndefined();
    expect(fromCurrent.resumeCandidateBaseline).toBeUndefined();
    expect(fromCurrent.prompt).toContain("保留当前版本中与这些问题无关的改动");
    expect(fromCurrent.resumeFailureContext).toEqual(payload.resumeFailureContext);
  });

  it("caps oversized multi-error failure diagnoses so repair payloads always satisfy RPC Zod bounds", () => {
    const candidateRev = "b".repeat(64);
    const oversizedItems = Array.from({ length: 12 }, (_, idx) => `item-${idx}-${"x".repeat(1400)}`);
    const oversizedRaw = Array.from({ length: 12 }, (_, idx) => `raw-${idx}-${"y".repeat(1500)}`);
    const oversizedPageErrs = Array.from({ length: 10 }, (_, idx) => `page-${idx}-${"z".repeat(1300)}`);
    const oversizedConsoleErrs = Array.from({ length: 10 }, (_, idx) => `console-${idx}-${"w".repeat(1200)}`);
    const frames = Array.from({ length: 6 }, (_, idx) => ({
      name: `frame-${idx}.png`,
      viewportId: (idx % 2 === 0 ? "desktop" : "mobile") as "desktop" | "mobile",
      dataUrl: `data:image/png;base64,${"A".repeat(64 + idx * 4)}`,
    }));

    const oversizedDiagnosis: FailedPlaytestDiagnosis = {
      stage: "build",
      headlineZh: `编译失败-${"标".repeat(4000)}`,
      summaryZh: `摘要-${"错".repeat(3500)}`,
      itemsZh: oversizedItems,
      rawReasons: oversizedRaw,
      failedAssertions: [],
      pageErrors: oversizedPageErrs,
      consoleErrors: oversizedConsoleErrs,
      frames,
      candidateSourceRev: candidateRev,
      baseline: { attemptId: "attempt-b", baseRevision: 2, baseCasVersion: 3, baseSourceRev: "c".repeat(64) },
    };

    const payload = buildFailureDiagnosisRepairPayload(oversizedDiagnosis);
    expect(payload.resumeFromCandidateSourceRev).toBe(candidateRev);
    expect(payload.prompt.length).toBeGreaterThan(0);
    expect(payload.prompt.length).toBeLessThanOrEqual(12_000);
    expect(payload.resumeFailureContext.summary.length).toBeGreaterThan(0);
    expect(payload.resumeFailureContext.summary.length).toBeLessThanOrEqual(2000);
    expect(payload.resumeFailureContext.details.length).toBeLessThanOrEqual(24);
    expect(payload.resumeFailureContext.details).toHaveLength(24);
    for (const detail of payload.resumeFailureContext.details) {
      expect(detail.length).toBeGreaterThan(0);
      expect(detail.length).toBeLessThanOrEqual(1000);
    }
    expect(payload.resumeFailureContext.screenshotDataUrls).toHaveLength(4);
  });

  it("deduplicates runtime console errors for AI repair, encodes QR SVG safely, and preserves per-provider BYOK profiles", () => {
    const dupErr: StageConsoleEntry = {
      id: "c1",
      level: "error",
      source: "window_error",
      message: "TypeError: ship is null",
      stack: "TypeError: ship is null\n    at tick (sim.ts:12:4)",
      filename: "sim.ts",
      lineno: 12,
      colno: 4,
      timestamp: "2026-11-30T00:00:00.000Z",
    };
    const prompt = buildRuntimeConsoleRepairPrompt([dupErr, { ...dupErr, id: "c2" }]);
    expect(prompt).not.toBeNull();
    expect(prompt!.match(/TypeError: ship is null/g)?.length).toBe(2); // message + stack line once (deduped!)

    const qrUrl = formatQrSvgDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    expect(qrUrl.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(qrUrl).not.toContain("<svg");

    const presets: ByokPresetDefinition[] = [
      {
        id: "google",
        displayName: "Google Gemini",
        providerId: "google",
        defaultModelId: "gemini-2.5-pro",
        suggestedModels: ["gemini-2.5-pro"],
        defaultBaseUrl: "",
        defaultApiProtocol: "google-generative-ai",
        requiresBaseUrl: false,
      },
      {
        id: "anthropic",
        displayName: "Anthropic",
        providerId: "anthropic",
        defaultModelId: "claude-sonnet-4-6",
        suggestedModels: ["claude-sonnet-4-6"],
        defaultBaseUrl: "",
        defaultApiProtocol: "anthropic-messages",
        requiresBaseUrl: false,
      },
    ];
    const settings: AiSettings = {
      activeEngine: "pi-byok",
      byok: {
        presetId: "google",
        providerId: "google",
        modelId: "gemini-3.8-flash",
        thinkingLevel: "high",
        providerProfiles: {
          google: { modelId: "gemini-3.8-flash", thinkingLevel: "high" },
          anthropic: { modelId: "claude-opus-4-6", thinkingLevel: "medium" },
        },
      },
      codex: {
        enabled: false,
        imageGenerationEnabled: true,
        webSearchMode: "cached",
        projectPermissions: {},
      },
    };
    const anthropicProfile = resolveByokProfileForPreset(settings, presets, "anthropic");
    expect(anthropicProfile.modelId).toBe("claude-opus-4-6");
    expect(anthropicProfile.thinkingLevel).toBe("medium");
    const googleProfile = resolveByokProfileForPreset(settings, presets, "google");
    expect(googleProfile.modelId).toBe("gemini-3.8-flash");
    expect(googleProfile.thinkingLevel).toBe("high");
  });
});

describe("@pressmake/workbench M5R — Capability-driven Providers Registry, Default Routing, Custom Providers & Dynamic Voices", () => {
  const baseSettings: AiSettings = {
    activeEngine: "pi-byok",
    byok: {
      presetId: "openai",
      providerId: "openai",
      modelId: "gpt-4.1",
    },
    codex: {
      enabled: false,
      imageGenerationEnabled: true,
      webSearchMode: "cached",
      projectPermissions: {},
    },
    customProviders: [
      {
        id: "local-kokoro",
        displayName: "Local Kokoro TTS",
        enabled: true,
        baseUrl: "http://127.0.0.1:8880/v1",
        capabilities: ["speech"],
        llmProtocol: "openai-completions",
        speechProtocol: "openai-speech",
        llmModels: [],
        imageModels: [],
        speechModels: ["kokoro-v1"],
        sfxModels: [],
        musicModels: [],
        model3dModels: [],
        defaultSpeechVoice: "af_heart",
      },
      {
        id: "local-ollama",
        displayName: "Local Ollama",
        enabled: true,
        baseUrl: "http://localhost:11434/v1",
        capabilities: ["llm"],
        llmProtocol: "openai-completions",
        llmModels: ["qwen2.5-coder:32b"],
        imageModels: [],
        speechModels: [],
        sfxModels: [],
        musicModels: [],
        model3dModels: [],
      },
    ],
    mediaDefaults: {},
  };

  it("filters providers by capability pills (including audio grouping) and search query while partitioning connected vs available", () => {
    const caps = buildFallbackMediaCapabilities(baseSettings, ["openai"]);

    // Audio pill matches speech, sfx, and music providers
    const audio = filterProvidersCatalog(caps.providers, { filter: "audio" });
    expect(audio.connected.map((p) => p.id)).toEqual(
      expect.arrayContaining(["openai", "pressmake-procedural", "local-kokoro"]),
    );
    expect(audio.available.map((p) => p.id)).toContain("google");
    expect(audio.connected.some((p) => p.id === "local-ollama")).toBe(false);

    // Image pill excludes pure LLM/audio providers
    const image = filterProvidersCatalog(caps.providers, { filter: "image" });
    expect(image.connected.map((p) => p.id)).toContain("openai");
    expect(image.available.map((p) => p.id)).toEqual(
      expect.arrayContaining(["google", "openrouter", "codex-cli"]),
    );
    expect(image.connected.some((p) => p.id === "pressmake-procedural")).toBe(false);

    // Search query matches by name, model ID, or capability label
    const byModel = filterProvidersCatalog(caps.providers, { filter: "all", query: "kokoro" });
    expect(byModel.connected.map((p) => p.id)).toEqual(["local-kokoro"]);
    expect(byModel.available).toHaveLength(0);

    // Video/3D filters return empty when no providers declare those capabilities
    const video = filterProvidersCatalog(caps.providers, { filter: "video" });
    expect(video.connected).toHaveLength(0);
    expect(video.available).toHaveLength(0);

    const proc = caps.providers.find((p) => p.id === "pressmake-procedural")!;
    expect(matchesProviderCapabilityFilter(proc, "audio")).toBe(true);
    expect(matchesProviderCapabilityFilter(proc, "llm")).toBe(false);
  });

  it("handles capability default routing, per-request overrides, and cleanup on custom provider removal", () => {
    expect(encodeMediaModelRef({ providerId: "openai", modelId: "gpt-image-1" })).toBe(
      "openai::gpt-image-1",
    );
    expect(encodeMediaModelRef(null)).toBe("");
    expect(decodeMediaModelRef("openai::gpt-image-1")).toEqual({
      providerId: "openai",
      modelId: "gpt-image-1",
    });
    expect(decodeMediaModelRef("")).toBeNull();
    expect(decodeMediaModelRef("malformed")).toBeNull();

    // Update mediaDefaults.image & mediaDefaults.speech
    const withImageDefault = applyMediaDefaultChange(baseSettings, "image", {
      providerId: "openai",
      modelId: "gpt-image-1.5",
    });
    const withBothDefaults = applyMediaDefaultChange(withImageDefault, "speech", {
      providerId: "local-kokoro",
      modelId: "kokoro-v1",
    });
    const caps = buildFallbackMediaCapabilities(withBothDefaults, ["openai", "google"]);

    expect(caps.resolvedDefaults.image?.providerId).toBe("openai");
    expect(caps.resolvedDefaults.image?.modelId).toBe("gpt-image-1.5");
    expect(caps.resolvedDefaults.speech?.providerId).toBe("local-kokoro");
    expect(caps.resolvedDefaults.speech?.modelId).toBe("kokoro-v1");

    // Per-request override takes priority over default; invalid override falls back to default
    const imgOverride = resolveEffectiveImageModel(caps, "google::gemini-2.5-flash-image");
    expect(imgOverride?.providerId).toBe("google");
    expect(imgOverride?.modelId).toBe("gemini-2.5-flash-image");
    expect(resolveEffectiveImageModel(caps, "missing::model")?.modelId).toBe("gpt-image-1.5");
    expect(resolveEffectiveImageModel(caps, "")?.modelId).toBe("gpt-image-1.5");

    const speechOverride = resolveEffectiveSpeechModel(caps, "google::gemini-3.1-flash-tts-preview");
    expect(speechOverride?.providerId).toBe("google");
    expect(resolveEffectiveSpeechModel(caps, "")?.providerId).toBe("local-kokoro");

    // Deleting custom provider removes it from customProviders, clears mediaDefaults references, and resets active byok if targeted
    const activeOnCustom: AiSettings = {
      ...withBothDefaults,
      byok: {
        presetId: "custom-openai",
        providerId: "local-kokoro",
        modelId: "kokoro-v1",
      },
    };
    const cleaned = removeCustomProviderFromSettings(activeOnCustom, "local-kokoro");
    expect(cleaned.customProviders?.some((c) => c.id === "local-kokoro")).toBe(false);
    expect(cleaned.mediaDefaults?.speech).toBeNull();
    expect(cleaned.mediaDefaults?.image).toEqual({ providerId: "openai", modelId: "gpt-image-1.5" });
    expect(cleaned.byok.providerId).toBe("openai");
  });

  it("validates custom provider drafts, slugifies names cleanly, and detects loopback URLs", () => {
    expect(slugifyProviderId("Local ComfyUI Gateway")).toBe("local-comfyui-gateway");
    expect(slugifyProviderId("SiliconFlow / 硅基流动")).toBe("siliconflow");
    expect(slugifyProviderId("纯中文网关")).toBe("custom-provider");
    expect(slugifyProviderId("a")).toBe("a-api");

    expect(isLoopbackBaseUrl("http://127.0.0.1:8880/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://[::1]:8000/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl("not-a-url")).toBe(false);

    expect(parseModelIdList("gpt-image-1, flux-dev，flux-dev\n sdxl")).toEqual([
      "gpt-image-1",
      "flux-dev",
      "sdxl",
    ]);

    // Valid custom provider
    const okRes = validateCustomProviderDraft(
      {
        id: "",
        displayName: "SiliconFlow Studio",
        baseUrl: "https://api.siliconflow.cn/v1/",
        capabilities: ["llm", "image", "speech"],
        llmProtocol: "openai-completions",
        imageProtocol: "openai-images",
        speechProtocol: "openai-speech",
        llmModelsRaw: "deepseek-ai/DeepSeek-V3",
        imageModelsRaw: "black-forest-labs/FLUX.1-schnell, flux-dev",
        speechModelsRaw: "FunAudioLLM/CosyVoice2-0.5B",
        defaultSpeechVoice: "alex",
      },
      ["local-kokoro"],
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.config.id).toBe("siliconflow-studio");
      expect(okRes.config.baseUrl).toBe("https://api.siliconflow.cn/v1");
      expect(okRes.config.imageModels).toEqual(["black-forest-labs/FLUX.1-schnell", "flux-dev"]);
      expect(okRes.config.speechModels).toEqual(["FunAudioLLM/CosyVoice2-0.5B"]);
      expect(okRes.config.defaultSpeechVoice).toBe("alex");
    }

    // Rejects built-in ID collision
    expect(
      validateCustomProviderDraft(
        {
          id: "openai",
          displayName: "My OpenAI",
          baseUrl: "https://mirror.example.com/v1",
          capabilities: ["llm"],
        },
        [],
      ).ok,
    ).toBe(false);

    // Rejects duplicate custom ID unless editing same ID
    expect(
      validateCustomProviderDraft(
        {
          id: "local-kokoro",
          displayName: "Dup",
          baseUrl: "http://127.0.0.1:8880/v1",
          capabilities: ["speech"],
        },
        ["local-kokoro"],
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderDraft(
        {
          id: "local-kokoro",
          displayName: "Edited Kokoro",
          baseUrl: "http://127.0.0.1:8880/v1",
          capabilities: ["speech"],
        },
        ["local-kokoro"],
        "local-kokoro",
      ).ok,
    ).toBe(true);

    // Rejects non-http(s) URL and empty capabilities
    expect(
      validateCustomProviderDraft(
        {
          id: "bad-url",
          displayName: "Bad URL",
          baseUrl: "ftp://example.com/v1",
          capabilities: ["llm"],
        },
        [],
      ).ok,
    ).toBe(false);
    expect(
      validateCustomProviderDraft(
        {
          id: "no-caps",
          displayName: "No Caps",
          baseUrl: "https://example.com/v1",
          capabilities: [],
        },
        [],
      ).ok,
    ).toBe(false);
  });

  it("dynamically selects preset and freeform speech voices per model protocol", () => {
    const openaiModel: CapabilityModelOption = {
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-4o-mini-tts",
      displayName: "gpt-4o-mini-tts",
      capability: "speech",
      protocol: "openai-speech",
    };
    const openaiVoices = resolveSpeechVoiceOptions(openaiModel);
    expect(openaiVoices.voices).toEqual(OPENAI_SPEECH_VOICES);
    expect(openaiVoices.defaultVoice).toBe("coral");
    expect(openaiVoices.supportsFreeform).toBe(true);

    const geminiModel: CapabilityModelOption = {
      providerId: "google",
      providerName: "Google Gemini",
      modelId: "gemini-3.1-flash-tts-preview",
      displayName: "gemini-3.1-flash-tts-preview",
      capability: "speech",
      protocol: "gemini-tts",
    };
    const geminiVoices = resolveSpeechVoiceOptions(geminiModel);
    expect(geminiVoices.voices).toEqual(GEMINI_TTS_VOICES);
    expect(geminiVoices.defaultVoice).toBe("Sadaltager");
    expect(geminiVoices.supportsFreeform).toBe(false);

    // Open-source local TTS gateway with no preset voices -> supportsFreeform = true
    const kokoroModel: CapabilityModelOption = {
      providerId: "local-kokoro",
      providerName: "Local Kokoro",
      modelId: "kokoro-v1",
      displayName: "kokoro-v1",
      capability: "speech",
      protocol: "openai-speech",
      voices: [],
      supportsFreeformVoice: true,
    };
    const kokoroVoices = resolveSpeechVoiceOptions(kokoroModel);
    expect(kokoroVoices.voices).toHaveLength(0);
    expect(kokoroVoices.supportsFreeform).toBe(true);

    const minimaxModel: CapabilityModelOption = {
      providerId: "minimax",
      providerName: "MiniMax 音频",
      modelId: "speech-02-hd",
      displayName: "speech-02-hd",
      capability: "speech",
      protocol: "minimax-tts",
    };
    const minimaxVoices = resolveSpeechVoiceOptions(minimaxModel);
    expect(minimaxVoices.voices).toEqual(MINIMAX_SPEECH_VOICES);
    expect(minimaxVoices.defaultVoice).toBe("male-qn-qingse");
    expect(minimaxVoices.supportsFreeform).toBe(true);
  });

  it("includes MiniMax and fal.ai built-in audio providers and resolves custom OpenAI-compat SFX/Music gateways", () => {
    expect(BUILTIN_PROVIDER_IDS).toContain("minimax");
    expect(BUILTIN_PROVIDER_IDS).toContain("fal");

    const draft = validateCustomProviderDraft(
      {
        id: "local-audio-gw",
        displayName: "本机音效音乐网关",
        baseUrl: "http://127.0.0.1:9500/v1",
        capabilities: ["sfx", "music"],
        sfxProtocol: "openai-compat-sfx",
        musicProtocol: "openai-compat-music",
        sfxModelsRaw: "sfx-pro",
        musicModelsRaw: "bgm-pro",
      },
      [],
    );
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;

    const caps = buildFallbackMediaCapabilities(
      {
        ...baseSettings,
        customProviders: [draft.config],
      },
      ["minimax", "fal"],
    );
    const audioCatalog = filterProvidersCatalog(caps.providers, { filter: "audio" });
    expect(audioCatalog.connected.map((p) => p.id)).toEqual(
      expect.arrayContaining(["minimax", "fal", "local-audio-gw", "pressmake-procedural"]),
    );
    expect(caps.availableModels.sfx.some((m) => m.providerId === "fal" && m.protocol === "fal-sfx")).toBe(true);
    expect(
      caps.availableModels.sfx.some((m) => m.providerId === "local-audio-gw" && m.modelId === "sfx-pro"),
    ).toBe(true);
    expect(caps.availableModels.music.some((m) => m.providerId === "minimax" && m.protocol === "minimax-music")).toBe(
      true,
    );
    expect(
      caps.availableModels.music.some((m) => m.providerId === "local-audio-gw" && m.modelId === "bgm-pro"),
    ).toBe(true);
  });

  it("preserves persisted ElevenLabs defaults and validates new audio-only gateway addresses", () => {
    const settings = AiSettingsSchema.parse({
      ...baseSettings,
      mediaDefaults: { music: "elevenlabs:music_v2_5" },
    });
    const caps = buildFallbackMediaCapabilities(settings, ["fal", "minimax", "elevenlabs"]);
    expect(caps.resolvedDefaults.music).toMatchObject({
      providerId: "elevenlabs", modelId: "music_v2_5", protocol: "elevenlabs-music",
    });
    expect(caps.availableModels.sfx.filter(({ providerId }) => providerId === "pressmake-procedural")).toHaveLength(1);
    const fields = { id: "audio-gateway", displayName: "音效 & BGM <测试>", capabilities: ["sfx", "music"] as const };
    expect(validateCustomProviderDraft({ ...fields, baseUrl: "http://gateway.example.test/v1" }, []))
      .toMatchObject({ ok: false, error: expect.stringContaining("HTTPS") });
    expect(validateCustomProviderDraft({ ...fields, baseUrl: "https://gateway.example.test/v1?account=example" }, []))
      .toMatchObject({ ok: false, error: expect.stringContaining("参数") });
    expect(validateCustomProviderDraft({ ...fields, baseUrl: "http://[::1]:9876/v1" }, []))
      .toMatchObject({ ok: true, config: { displayName: fields.displayName, sfxProtocol: "openai-compat-sfx" } });
  });

  it("enforces disabled provider state, reserves custom-openai ID, preserves custom BYOK profile keys, pre-fills freeform defaultSpeechVoice, and aligns empty custom model defaults", () => {
    // Finding #1: disabled built-in or disabled custom provider is NOT AI-ready even when key is saved
    const disabledBuiltinSettings: AiSettings = {
      ...baseSettings,
      providers: { openai: { enabled: false } },
    };
    expect(isAiReadyForSettings(baseSettings, ["openai"])).toBe(true);
    expect(isAiReadyForSettings(disabledBuiltinSettings, ["openai"])).toBe(false);
    expect(isAiReadyForSettings({
      ...baseSettings,
      byok: { presetId: "custom-openai", providerId: "elevenlabs", modelId: "eleven_v4" },
    }, ["elevenlabs"])).toBe(false);

    const disabledCustomSettings: AiSettings = {
      ...baseSettings,
      byok: { presetId: "custom-openai", providerId: "local-ollama", modelId: "qwen2.5-coder:32b" },
      customProviders: [
        { ...baseSettings.customProviders![1]!, enabled: false },
      ],
    };
    expect(isAiReadyForSettings(disabledCustomSettings, ["local-ollama"])).toBe(false);

    // Finding #2: "custom-openai" is reserved in BUILTIN_PROVIDER_IDS and rejected by validateCustomProviderDraft
    expect(BUILTIN_PROVIDER_IDS).toContain("custom-openai");
    expect(
      validateCustomProviderDraft(
        {
          id: "custom-openai",
          displayName: "Conflict",
          baseUrl: "https://example.com/v1",
          capabilities: ["llm"],
        },
        [],
      ).ok,
    ).toBe(false);

    // Finding #3: profile storage key uses providerId || presetId so custom LLM providers never overwrite providerProfiles["custom-openai"]
    expect(
      resolveByokProfileStorageKey({
        presetId: "custom-openai",
        providerId: "local-ollama",
        modelId: "qwen2.5-coder:32b",
      }),
    ).toBe("local-ollama");
    expect(
      resolveByokProfileStorageKey({
        presetId: "google",
        providerId: "google",
        modelId: "gemini-2.5-pro",
      }),
    ).toBe("google");

    // Finding #4: custom defaultSpeechVoice (e.g. Kokoro "af_heart") not in preset list selects CUSTOM_SPEECH_VOICE_SENTINEL and pre-fills custom input
    const kokoroSelection = resolveTtsVoiceUiSelection({
      prevVoice: "",
      configuredDefaultVoice: "af_heart",
      voiceSpec: {
        voices: OPENAI_SPEECH_VOICES,
        supportsFreeform: true,
        defaultVoice: "coral",
      },
    });
    expect(kokoroSelection).toEqual({
      selectValue: CUSTOM_SPEECH_VOICE_SENTINEL,
      useCustomInput: true,
      customInputValue: "af_heart",
    });

    // When configuredDefaultVoice matches a preset voice, select preset directly without custom input
    const presetSelection = resolveTtsVoiceUiSelection({
      prevVoice: "",
      configuredDefaultVoice: "nova",
      voiceSpec: {
        voices: OPENAI_SPEECH_VOICES,
        supportsFreeform: true,
        defaultVoice: "coral",
      },
    });
    expect(presetSelection).toEqual({
      selectValue: "nova",
      useCustomInput: false,
    });

    // Finding #6: empty imageModels/speechModels on custom providers use backend-aligned protocol defaults
    const emptyModelCustomSettings: AiSettings = {
      ...baseSettings,
      customProviders: [
        {
          id: "local-gemini-mirror",
          displayName: "Gemini Mirror",
          enabled: true,
          baseUrl: "http://127.0.0.1:9001/v1beta",
          capabilities: ["image", "speech"],
          llmProtocol: "google-generative-ai",
          imageProtocol: "gemini-image",
          speechProtocol: "gemini-tts",
          llmModels: [],
          imageModels: [],
          speechModels: [],
          sfxModels: [],
          musicModels: [],
          model3dModels: [],
        },
        {
          id: "local-openai-mirror",
          displayName: "OpenAI Mirror",
          enabled: true,
          baseUrl: "http://127.0.0.1:9002/v1",
          capabilities: ["image", "speech"],
          llmProtocol: "openai-completions",
          imageProtocol: "openai-images",
          speechProtocol: "openai-speech",
          llmModels: [],
          imageModels: [],
          speechModels: [],
          sfxModels: [],
          musicModels: [],
          model3dModels: [],
        },
        {
          id: "local-or-mirror",
          displayName: "OpenRouter Mirror",
          enabled: true,
          baseUrl: "http://127.0.0.1:9003/v1",
          capabilities: ["image"],
          llmProtocol: "openai-completions",
          imageProtocol: "openrouter-chat-image",
          llmModels: [],
          imageModels: [],
          speechModels: [],
          sfxModels: [],
          musicModels: [],
          model3dModels: [],
        },
      ],
    };
    const fallbackCaps = buildFallbackMediaCapabilities(emptyModelCustomSettings, []);
    expect(
      fallbackCaps.availableModels.image.map((m) => `${m.providerId}:${m.modelId}`),
    ).toEqual([
      "local-gemini-mirror:nano-banana-2.1",
      "local-openai-mirror:gpt-image-2.6",
      "local-or-mirror:google/gemini-2.5-flash-image-preview",
    ]);
    expect(
      fallbackCaps.availableModels.speech.map((m) => `${m.providerId}:${m.modelId}`),
    ).toEqual([
      "local-gemini-mirror:gemini-3.1-flash-tts-preview",
      "local-openai-mirror:tts-1",
    ]);
  });

  it("M7: computes crisp sprite frame rects, guesses sheet grids, and exposes all 10 procedural audio presets", () => {
    const f0 = computeSpriteFrameRect({ imageWidth: 128, imageHeight: 64, cols: 4, rows: 2, frameIndex: 0 });
    expect(f0).toEqual({ index: 0, totalFrames: 8, col: 0, row: 0, sx: 0, sy: 0, sw: 32, sh: 32 });
    const f5 = computeSpriteFrameRect({ imageWidth: 128, imageHeight: 64, cols: 4, rows: 2, frameIndex: 5 });
    expect(f5).toEqual({ index: 5, totalFrames: 8, col: 1, row: 1, sx: 32, sy: 32, sw: 32, sh: 32 });
    // Negative and out-of-range indices wrap cleanly
    const fWrap = computeSpriteFrameRect({ imageWidth: 128, imageHeight: 64, cols: 4, rows: 2, frameIndex: -1 });
    expect(fWrap?.index).toBe(7);

    expect(guessSpriteSheetGrid(256, 64)).toEqual({ cols: 4, rows: 1 });
    expect(guessSpriteSheetGrid(256, 256)).toEqual({ cols: 4, rows: 4 });
    expect(guessSpriteSheetGrid(64, 64)).toEqual({ cols: 1, rows: 1 });

    expect(SFX_STUDIO_PRESETS).toHaveLength(10);
    expect(new Set(SFX_STUDIO_PRESETS.map((p) => p.id)).size).toBe(10);
    expect(SFX_STUDIO_PRESETS.some((p) => p.id === "bgm_chiptune" && p.isBgm)).toBe(true);
  });

  it("M7: refuses uneven sprite grids and draws the exact cells when corrected", () => {
    expect(computeSpriteFrameRect({ imageWidth: 10, imageHeight: 6, cols: 3, rows: 2, frameIndex: 0 })).toBeNull();
    expect(computeSpriteFrameRect({ imageWidth: 10, imageHeight: 7, cols: 2, rows: 2, frameIndex: 0 })).toBeNull();
    expect(guessSpriteSheetGrid(52, 10)).toEqual({ cols: 1, rows: 1 });

    const ctx = { imageSmoothingEnabled: true, clearRect: vi.fn(), drawImage: vi.fn() };
    const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const image = { naturalWidth: 10, naturalHeight: 6 } as HTMLImageElement;
    const invalid = vi.fn();
    const drawn = vi.fn();
    const player = new SpriteSheetPlayer(canvas, { onInvalidGrid: invalid, onFrameRendered: drawn });
    player.setImage(image, false);
    ctx.drawImage.mockClear();
    player.setGrid(3, 2);
    player.play();
    expect(player.isPlaying()).toBe(false);
    expect(invalid).toHaveBeenCalledWith({ imageWidth: 10, imageHeight: 6, cols: 3, rows: 2 });
    expect(ctx.drawImage).not.toHaveBeenCalled();
    player.setGrid(2, 3);
    player.step(-1);
    expect(drawn).toHaveBeenLastCalledWith({
      index: 5, totalFrames: 6, col: 1, row: 2, sx: 5, sy: 4, sw: 5, sh: 2,
    });
    expect(ctx.imageSmoothingEnabled).toBe(false);
    player.dispose();
  });

  it("M8: builds cross-platform copy-ready MCP setup snippets for Claude Code, Codex CLI, and mcp.json", () => {
    const posix = buildMcpSetupSnippets({
      workspaceDir: "/Users/dev/My Game's Dir",
      mcpCliPath: "/repo/cli/dist/index.js",
      platform: "darwin",
    });
    expect(posix.command).toBe("node");
    expect(posix.args).toEqual(["/repo/cli/dist/index.js", "mcp", "--workspace", "/Users/dev/My Game's Dir"]);
    expect(posix.claudeCliCommand).toContain("claude mcp add --transport stdio pressmake-studio --");
    expect(posix.claudeCliCommand).toContain("'\\''");
    expect(posix.codexCliCommand).toContain("codex mcp add pressmake-studio --");
    const parsedJson = JSON.parse(posix.mcpJson) as {
      mcpServers: { "pressmake-studio": { command: string; args: string[] } };
    };
    expect(parsedJson.mcpServers["pressmake-studio"]).toEqual({
      command: "node",
      args: ["/repo/cli/dist/index.js", "mcp", "--workspace", "/Users/dev/My Game's Dir"],
    });

    expect(posix.requiresCliInstall).toBe(false);
    const workspaceDir = String.raw`C:\Games\My $Money Game's Folder`;
    const win = buildMcpSetupSnippets({ workspaceDir, mcpCliPath: null, platform: "win32" });
    expect(win.requiresCliInstall).toBe(true);
    expect(win.command).toBe("pressmake");
    expect(win.args).toEqual(["mcp", "--workspace", workspaceDir]);
    for (const command of [win.claudeCliCommand, win.codexCliCommand]) {
      expect(command).toContain(String.raw`'C:\Games\My $Money Game''s Folder'`);
    }
    expect(JSON.parse(win.mcpJson).mcpServers["pressmake-studio"].args).toEqual(win.args);
  });

  it("M9: resolves multi-genre template gallery, 9:16 portrait aspect detection, and starter remix recipes", () => {
    const phaserTemplates = resolveTemplatesForEngine([], "phaser-2d");
    expect(phaserTemplates.map((t) => t.skeletonId)).toEqual([
      "sunlit-cove",
      "neon-survivor",
      "pixel-dash",
      "gate-rush",
      "cozy-garden",
    ]);
    const threeTemplates = resolveTemplatesForEngine([], "three-3d");
    expect(threeTemplates.map((t) => t.skeletonId)).toEqual(["skyward-drift", "voxel-arena", "reedlight-post", "alpine-drift", "sand-kite-rescue", "toy-warehouse-night-race", "unbound-nightline"]);
    const godotTemplates = resolveTemplatesForEngine([], "godot-4");
    expect(godotTemplates.map((t) => t.skeletonId)).toEqual(["lantern-hopper", "puzzle-room-3d", "forward-plus-3d"]);

    expect(isPortraitSkeleton([], "gate-rush")).toBe(true);
    expect(isPortraitSkeleton([], "neon-survivor")).toBe(false);
    expect(isPortraitSkeleton([], "voxel-arena")).toBe(false);
    expect(isPortraitSkeleton([], "sand-kite-rescue")).toBe(false);
    expect(isPortraitSkeleton([], "blank")).toBe(false);

    expect(findCatalogTemplateBySkeleton([], "voxel-arena")?.defaultSceneId).toBe("voxel-bastion");
    expect(findCatalogTemplateBySkeleton([], "reedlight-post")).toMatchObject({
      defaultSceneId: "main",
      coverImage: "./media/tpl-reedlight-post.webp",
    });
    expect(findCatalogTemplateBySkeleton([], "sand-kite-rescue")).toMatchObject({
      defaultSceneId: "dune-basin",
    });
    expect(resolveStarterPromptRecipes([], "pixel-dash").length).toBeGreaterThanOrEqual(3);
    expect(resolveStarterPromptRecipes([], "blank").length).toBeGreaterThanOrEqual(3);
  });

  it("fills or switches starter recipes while preserving an unsent custom draft", () => {
    const recipes = ["Add a rooftop shortcut", "Add a timer"];
    const [first, second] = recipes as [string, string];
    expect(applyStarterPrompt("  ", first, recipes)).toBe(first);
    expect(applyStarterPrompt(first, second, recipes)).toBe(second);
    expect(applyStarterPrompt("My draft  ", first, recipes)).toBe(`My draft  \n${first}`);
    const combined = `First line\nSecond line\n${first}`;
    expect(applyStarterPrompt("First line\nSecond line\n", first, recipes)).toBe(combined);
    expect(applyStarterPrompt(combined, first, recipes)).toBe(combined);
  });

  it("M10: detects $skill composer triggers, filters skills, inserts completions, and parses Art Style Bible inputs", () => {
    expect(findActiveSkillTrigger("用 $rog", 6)).toEqual({ start: 2, end: 6, query: "rog" });
    expect(findActiveSkillTrigger("$", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(findActiveSkillTrigger("价格 $50 美元", 6)).toBeNull();
    expect(findActiveSkillTrigger("$12.00", 2)).toBeNull();
    expect(findActiveSkillTrigger("foo$bar", 7)).toBeNull();
    expect(findActiveSkillTrigger("结合（$pixel", 9)).toEqual({ start: 3, end: 9, query: "pixel" });

    const sampleSkills = [
      { slug: "visual-juice-vfx", name: "Visual Juice", description: "hitstop & shake", scope: "studio" as const, editable: false },
      { slug: "roguelike-balance", name: "Roguelike Balance", description: "wave pacing", scope: "studio" as const, editable: false },
      { slug: "boss-waves", name: "Boss Waves", description: "custom boss script", scope: "project" as const, editable: true },
    ];
    expect(filterSkillsForQuery(sampleSkills, "rog").map((s) => s.slug)).toEqual(["roguelike-balance"]);
    expect(filterSkillsForQuery(sampleSkills, "hitstop").map((s) => s.slug)).toEqual(["visual-juice-vfx"]);

    const completed = applySkillCompletion("请用 $rog 调平衡", { start: 3, end: 7 }, "roguelike-balance");
    expect(completed.nextText).toBe("请用 $roguelike-balance 调平衡");
    expect(completed.nextCursor).toBe(22);
    expect(findActiveSkillTrigger("用 $roguelike 调平衡", 6)).toEqual({ start: 2, end: 12, query: "rog" });
    expect(isComposerImeActive({ keyCode: 229, imeComposingState: false })).toBe(true);

    const completedEnd = applySkillCompletion("用 $boss", { start: 2, end: 7 }, "boss-waves");
    expect(completedEnd.nextText).toBe("用 $boss-waves ");

    expect(parseHexPaletteInput("#1a1c2c, 38B764 #1A1C2C badhex")).toEqual({
      colors: ["#1A1C2C", "#38B764"],
      invalid: ["badhex"],
      excessCount: 0,
    });
    expect(parseHexPaletteInput("111111 222222 333333 444444 555555 666666 777777 888888 typo 999999 #999999 AAAAAA ???"))
      .toMatchObject({ invalid: ["typo", "???"], excessCount: 2 });
    expect(parseAvoidListInput("watermark, 文字，Watermark; blurry\n")).toEqual([
      "watermark",
      "文字",
      "blurry",
    ]);
  });

  it("M11: parses glTF 2.0 binary GLB geometry with node transforms and truncates only the display", () => {
    const dataUrl = `data:model/gltf-binary;base64,${makeViewerGlb().toString("base64")}`;
    const decoded = decodeGlbDataUrl(dataUrl);
    const scene = parseGlbTrianglesForViewer(decoded);
    expect(scene.triangles).toHaveLength(1);
    expect(scene.totalTriangles).toBe(1);
    expect(scene.truncated).toBe(false);
    expect(scene.bounds.min[1]).toBeCloseTo(2, 4);
    expect(scene.bounds.max[1]).toBeCloseTo(3, 4);
    expect(scene.triangles[0]!.colorRgb[0]).toBe(255);

    expect(() => decodeGlbDataUrl("data:image/png;base64,AAAA")).toThrow(/Invalid GLB/i);
    expect(() => parseGlbTrianglesForViewer(new Uint8Array(32))).toThrow(/Invalid glTF/i);
    expect(parseGlbTrianglesForViewer(makeViewerGlb({ nodeCopies: 3 }), { maxTriangles: 1 })).toMatchObject({
      triangles: [expect.any(Object)], totalTriangles: 3, truncated: true,
    });
  });

  it.each([
    { resource: "nodes", opts: { nodeCopies: 10_000 } },
    { resource: "transformed vertices", opts: { nodeCopies: 64, vertexCount: 2048 } },
    { resource: "decoded indices", opts: { nodeCopies: 2, indexCount: 66_000 } },
    { resource: "processed triangles", opts: { nodeCopies: 128, indexCount: 1_200 } },
    {
      resource: "node depth",
      opts: { nodes: Array.from({ length: 40 }, (_, i) => i === 39 ? { mesh: 0 } : { children: [i + 1] }), roots: [0] },
    },
  ])("M11: caps total GLB viewer work for $resource before decoding geometry", ({ resource, opts }) => {
    const glb = makeViewerGlb(opts);
    const started = performance.now();
    expect(() => parseGlbTrianglesForViewer(glb, { maxTriangles: 1 }))
      .toThrow(expect.objectContaining({ name: "GlbViewerBudgetError", resource }));
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("M11: rejects repeated roots, shared children and cycles before processing meshes", () => {
    const repeatedRoots = makeViewerGlb({ roots: [0, 0] });
    expect(() => parseGlbTrianglesForViewer(repeatedRoots)).toThrow(/repeated root/);
    const shared = makeViewerGlb({
      nodes: [{ children: [2] }, { children: [2] }, { mesh: 0 }],
      roots: [0, 1],
    });
    expect(() => parseGlbTrianglesForViewer(shared)).toThrow(/multiple parents/);
    const cycle = makeViewerGlb({ nodes: [{ children: [1] }, { children: [0], mesh: 0 }], roots: [] });
    expect(() => parseGlbTrianglesForViewer(cycle)).toThrow(/node cycle/);
  });

  it("M11: labels evidence images from viewport and phase tokens in their filenames", () => {
    expect(["04-desktop-restarted.png", "02-mobile-playing.png", "01-desktop-menu.png",
      "03-desktop-action.png", "desktop-input.png", "mobile.png", "custom-proof.png"].map(evidenceFrameLabel))
      .toEqual(["桌面 · 重开", "模拟触屏 · 游戏中", "桌面 · 菜单", "桌面 · 动作", "桌面 · 输入", "模拟触屏", "custom-proof"]);
  });

  it("distinguishes startup, gameplay, and quality evidence without trusting the wrong artifact", () => {
    const evidence = { ...revisionEvidenceFixture(1, 1).evidence, artifactDigestHex: "f".repeat(64), testSuiteVersion: "test" };
    expect(summarizeRevisionEvidence(undefined).label).toBe("查看试玩记录");
    expect(summarizeRevisionEvidence({ ...evidence, verificationLevel: "boot_smoke_only" }).label).toBe("只验证了能启动");
    const playable = { ...evidence, verificationLevel: "gameplay_verified" as const };
    expect(summarizeRevisionEvidence(playable).label).toBe("玩法通过 · 成品质量未验收");
    const quality = {
      schemaVersion: 1 as const, artifactDigestHex: playable.artifactDigestHex, suiteVersion: playable.testSuiteVersion,
      archetypeId: "custom-3d-runtime", renderBackend: "webgl2",
      tier: "playable_needs_polish" as const, score0to10: 7, createdAt: "2026-12-02T00:00:00Z",
      rejectionReasons: [], checks: [{ id: "audio_responsiveness" as const, name: "Audio", required: true, passed: false, score: 0, detail: "No cue" }],
    };
    expect(summarizeRevisionEvidence({ ...playable, qualityAssessment: quality })).toEqual({
      label: "玩法通过 · 还需打磨", qualityGaps: ["交互音效"],
    });
    const prompt = buildPlaytestPolishPrompt({ ...playable, qualityAssessment: quality }, revisionEvidenceFixture(1, 1).frames);
    expect(prompt).toContain("桌面 · 动作");
    expect(prompt).toContain("自动试玩未确认：交互音效");
    expect(prompt).toContain("作者的美术方向");
    expect(buildPlaytestPolishPrompt({ ...playable, qualityAssessment: { ...quality, artifactDigestHex: "0".repeat(64) } }, []))
      .not.toContain("自动试玩未确认");
    const passed = { ...quality, tier: "deliverable" as const, score0to10: 10,
      checks: quality.checks.map(c => ({ ...c, passed: true, score: 1 })) };
    expect(summarizeRevisionEvidence({ ...playable, qualityAssessment: passed }).label).toBe("玩法与自动质量检查通过");
    expect(summarizeRevisionEvidence({ ...playable, qualityAssessment: { ...passed, artifactDigestHex: "a".repeat(64) } }).label)
      .toBe("玩法通过 · 成品质量未验收");
  });

  it("labels real 3D audit frames separately from ordinary replay frames", () => {
    const ordinary = revisionEvidenceFixture(1, 1);
    const { dataUrl } = ordinary.frames[0]!;
    expect(auditedActionEvidenceFrames(ordinary)).toEqual([]);
    expect(auditedActionEvidenceFrames({ ...ordinary, auditFrames: [
      { name: "quality-mobile-action.png", dataUrl, tick: 66 },
      { name: "quality-desktop-playing.png", dataUrl, tick: 12 },
      { name: "quality-desktop-action.png", dataUrl, tick: -2 },
    ] })).toEqual([{ dataUrl, label: "模拟触屏 · 3D 画面检查（第 66 帧）" }]);
  });

  it("budgets the real 3D audit frames in the evidence cache", async () => {
    const cache = new RevisionEvidenceCache(vi.fn(), 4_000);
    const ordinary = revisionEvidenceFixture(1, 1);
    const payload = { ...ordinary,
      auditFrames: [{ name: "quality-mobile-action.png", dataUrl: "A".repeat(4_001), tick: 66 }] };
    expect(await cache.load("s", 1, async () => payload)).toBe(payload);
    expect(cache.get("s", 1)).toBeUndefined();
  });

  it("M11: evicts the least recently used evidence by bytes and leaves oversized reads uncached", async () => {
    const onEvicted = vi.fn();
    const cache = new RevisionEvidenceCache(onEvicted, 4_000);
    const one = revisionEvidenceFixture(1, 600);
    const two = revisionEvidenceFixture(2, 600);
    const three = revisionEvidenceFixture(3, 600);
    await cache.load("s", 1, async () => one);
    await cache.load("s", 2, async () => two);
    expect(cache.get("s", 1)).toBe(one);
    await cache.load("s", 3, async () => three);
    expect(cache.get("s", 1)).toBe(one);
    expect(cache.get("s", 2)).toBeUndefined();
    expect(cache.get("s", 3)).toBe(three);
    expect(onEvicted).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ sessionId: "s", revision: 2 })]);
    const big = revisionEvidenceFixture(4, 3_000);
    await expect(cache.load("s", 4, async () => big)).resolves.toBe(big);
    expect(cache.get("s", 4)).toBeUndefined();
    expect(cache.get("s", 1)).toBe(one);
  });

  it("M11: deduplicates pending evidence per session and revision and drops reads cleared during project switch", async () => {
    const cache = new RevisionEvidenceCache(vi.fn(), 4_000);
    const stale = revisionEvidenceFixture(1, 20);
    const next = revisionEvidenceFixture(1, 40);
    let finish!: (evidence: RevisionEvidenceResponse) => void;
    const readOld = vi.fn(() => new Promise<RevisionEvidenceResponse>((resolve) => { finish = resolve; }));
    const readNew = vi.fn().mockResolvedValue(next);
    const pending = cache.load("old", 1, readOld);
    expect(cache.load("old", 1, readOld)).toBe(pending);
    await Promise.resolve();
    expect(readOld).toHaveBeenCalledTimes(1);
    cache.clear();
    await expect(cache.load("new", 1, readNew)).resolves.toBe(next);
    finish(stale);
    await expect(pending).resolves.toBeNull();
    expect(cache.get("old", 1)).toBeUndefined();
    expect(cache.get("new", 1)).toBe(next);
    expect(readNew).toHaveBeenCalledTimes(1);
  });

  it("M11: separates raw HTML bytes from gzip estimates and validates CTA URLs", () => {
    expect(PROP_3D_STUDIO_PRESETS).toHaveLength(6);
    const mib = 1024 * 1024;
    expect(formatPlayableAdBudgetBadge(6 * mib, 2 * mib, "ad_ready_2mb")).toEqual({
      labelZh: "gzip 估算 ≤ 2 MiB", status: "ok", detailZh: "原始 HTML 6.00 MiB · gzip 估算 2.00 MiB",
    });
    expect(formatPlayableAdBudgetBadge(7 * mib, 5 * mib, "ad_ready_5mb"))
      .toMatchObject({ status: "warn", labelZh: expect.stringMatching(/gzip 估算.*2–5 MiB/) });
    expect(formatPlayableAdBudgetBadge(8 * mib, 6 * mib, "web_only"))
      .toMatchObject({ status: "over", labelZh: "gzip 估算 > 5 MiB" });

    expect(validatePlayableCtaUrlInput("")).toEqual({ ok: true });
    expect(validatePlayableCtaUrlInput("https://apps.apple.com/app/id1")).toEqual({
      ok: true,
      url: "https://apps.apple.com/app/id1",
    });
    expect(validatePlayableCtaUrlInput("javascript:alert(1)").ok).toBe(false);
    expect(validatePlayableCtaUrlInput("https:example.com").ok).toBe(false);
    expect(validatePlayableCtaUrlInput("not-a-url").ok).toBe(false);
  });

  it("parses StageProjectionSnapshot with and without optional perf telemetry under strict positive bounds", () => {
    const baseRaw = {
      type: "pm:bridge:projection",
      protocolVersion: 1,
      sceneId: "cove-main",
      seed: 42,
      phase: "playing",
      tick: 120,
      score: 300,
      ringsPassed: 2,
      totalRings: 5,
      hull: 3,
      maxHull: 3,
      boostCharge: 0.75,
      selectedObjectId: null,
      viewport: { cssWidth: 960, cssHeight: 540, dpr: 2 },
      objects: [],
    };

    // Backwards-compatible when `perf` is omitted
    const withoutPerf = parseStageProjectionSnapshot(baseRaw);
    expect(withoutPerf).not.toBeNull();
    expect(withoutPerf?.perf).toBeUndefined();
    expect("perf" in (withoutPerf ?? {})).toBe(false);

    // Full valid `perf` payload
    const withPerf = parseStageProjectionSnapshot({
      ...baseRaw,
      perf: { fps: 59.8, frameTimeMs: 16.7, heapUsedMb: 44.2 },
    });
    expect(withPerf?.perf).toEqual({ fps: 59.8, frameTimeMs: 16.7, heapUsedMb: 44.2 });

    // Mixed valid and invalid fields: invalid/non-positive/out-of-bounds fields dropped cleanly
    const mixedPerf = parseStageProjectionSnapshot({
      ...baseRaw,
      perf: { fps: 55, frameTimeMs: -1, heapUsedMb: Number.POSITIVE_INFINITY },
    });
    expect(mixedPerf?.perf).toEqual({ fps: 55 });

    // All invalid or non-object `perf`: snapshot still parses cleanly without `perf`
    expect(
      parseStageProjectionSnapshot({
        ...baseRaw,
        perf: { fps: 0, frameTimeMs: Number.NaN, heapUsedMb: 999_999 },
      })?.perf,
    ).toBeUndefined();
    expect(
      parseStageProjectionSnapshot({ ...baseRaw, perf: [60, 16.7] })?.perf,
    ).toBeUndefined();
    expect(
      parseStageProjectionSnapshot({ ...baseRaw, perf: null })?.perf,
    ).toBeUndefined();
  });

  it("computes rolling stage profiler samples preferring game-reported perf and falling back to tick-rate estimation", () => {
    const makeSnap = (
      tick: number,
      overrides: Partial<StageProjectionSnapshot> = {},
    ): StageProjectionSnapshot => ({
      sceneId: "cove-main",
      seed: 42,
      phase: "playing",
      tick,
      score: 0,
      ringsPassed: 0,
      totalRings: 5,
      hull: 3,
      maxHull: 3,
      boostCharge: 1,
      selectedObjectId: null,
      viewport: { cssWidth: 960, cssHeight: 540, dpr: 2 },
      objects: [],
      ...overrides,
    });

    // Game-reported perf wins immediately (even on first sample)
    const reported = computeStageProfilerSample(
      null,
      makeSnap(10, { perf: { fps: 60, frameTimeMs: 16.7, heapUsedMb: 38.4 } }),
      1000,
    );
    expect(reported).toMatchObject({
      fps: 60,
      frameTimeMs: 16.7,
      heapUsedMb: 38.4,
      source: "perf",
      health: "good",
    });

    // Derives missing frameTimeMs or fps when only one is provided
    expect(
      computeStageProfilerSample(null, makeSnap(11, { perf: { fps: 40 } }), 1100),
    ).toMatchObject({ fps: 40, frameTimeMs: 25, heapUsedMb: null, source: "perf", health: "warn" });
    expect(
      computeStageProfilerSample(null, makeSnap(12, { perf: { frameTimeMs: 40 } }), 1200),
    ).toMatchObject({ fps: 25, frameTimeMs: 40, heapUsedMb: null, source: "perf", health: "bad" });

    // Estimation fallback when game omits `perf`
    const s0 = computeStageProfilerSample(null, makeSnap(0), 2000);
    expect(s0).toMatchObject({ fps: null, frameTimeMs: null, heapUsedMb: null, source: "none", health: "unknown" });

    // 6 ticks over 100ms -> 60 FPS, 16.7ms
    const s1 = computeStageProfilerSample(s0, makeSnap(6), 2100);
    expect(s1).toMatchObject({ fps: 60, frameTimeMs: 16.7, source: "estimated", health: "good" });

    // Slowdown to 2 ticks over 100ms (20 FPS) blends smoothly via rolling EMA
    const s2 = computeStageProfilerSample(s1, makeSnap(8), 2200);
    expect(s2.source).toBe("estimated");
    expect(s2.fps).toBe(46);
    expect(s2.frameTimeMs).toBeCloseTo(21.7, 1);
    expect(s2.health).toBe("warn");

    // Preserves heapUsedMb when perf only reports memory, while still estimating FPS from ticks
    const s3 = computeStageProfilerSample(s2, makeSnap(14, { perf: { heapUsedMb: 51.2 } }), 2300);
    expect(s3.source).toBe("estimated");
    expect(s3.heapUsedMb).toBe(51.2);
    expect(s3.fps).toBe(50.9);
    expect(s3.health).toBe("good");

    // Brief zero-tick interval holds previous sample; long stall or restart resets cleanly
    const held = computeStageProfilerSample(s1, makeSnap(6), 2500);
    expect(held.fps).toBe(60);
    const stalled = computeStageProfilerSample(s1, makeSnap(6), 4000);
    expect(stalled).toMatchObject({ fps: null, frameTimeMs: null, source: "none", health: "unknown" });
    const heldAgain = computeStageProfilerSample(held, makeSnap(6), 3300);
    expect(heldAgain.timestampMs).toBe(2100);
    expect(computeStageProfilerSample(heldAgain, makeSnap(6), 3650)).toMatchObject({
      timestampMs: 2100, fps: null, source: "none",
    });
    const sameReportedTick = makeSnap(10, { perf: { fps: 60, frameTimeMs: 16.7, heapUsedMb: 38.4 } });
    const heldReport = computeStageProfilerSample(reported, sameReportedTick, 1800);
    expect(computeStageProfilerSample(heldReport, sameReportedTick, 2600)).toMatchObject({
      timestampMs: 1000, fps: null, frameTimeMs: null, heapUsedMb: null,
    });
    const restarted = computeStageProfilerSample(s1, makeSnap(0), 2200);
    expect(restarted).toMatchObject({ fps: null, frameTimeMs: null, source: "none", health: "unknown" });
    const newScene = computeStageProfilerSample(s1, makeSnap(10, { sceneId: "cove-night" }), 2200);
    expect(newScene).toMatchObject({ fps: null, frameTimeMs: null, source: "none", health: "unknown" });

    // Health thresholds & viewport presets
    expect(classifyStageProfilerHealth(50)).toBe("good");
    expect(classifyStageProfilerHealth(49.9)).toBe("warn");
    expect(classifyStageProfilerHealth(30)).toBe("warn");
    expect(classifyStageProfilerHealth(29.9)).toBe("bad");
    expect(classifyStageProfilerHealth(null)).toBe("unknown");

    expect(STAGE_VIEWPORT_PRESETS.map((p) => p.id)).toEqual([
      "desktop-16x9",
      "mobile-9x16",
      "mobile-landscape",
      "square-1x1",
    ]);
    expect(isStageViewportPreset("mobile-landscape")).toBe(true);
    expect(isStageViewportPreset("invalid")).toBe(false);
  });
});

class MockClassList {
  private readonly set = new Set<string>();
  constructor(initial?: string) {
    if (initial) {
      for (const token of initial.split(/\s+/).filter(Boolean)) this.set.add(token);
    }
  }
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? force : !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class MockDomNode {
  readonly tagName: string;
  id = "";
  value = "";
  placeholder = "";
  title = "";
  type = "";
  disabled = false;
  checked = false;
  open = false;
  inert = false;
  scrollTop = 0;
  clientHeight = 300;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  classList = new MockClassList();
  children: MockDomNode[] = [];
  private _text = "";
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  focused = false;
  selectionStart = 0;
  selectionEnd = 0;

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get className(): string {
    return "";
  }
  set className(val: string) {
    this.classList = new MockClassList(val);
  }
  get scrollHeight(): number {
    return Math.max(44, Math.min(480, Math.ceil(this.value.length / 40) * 20));
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._text = v;
    this.children = [];
  }
  set innerHTML(v: string) {
    if (v === "") {
      this._text = "";
      this.children = [];
    }
  }
  get childElementCount(): number {
    return this.children.length;
  }
  append(...nodes: Array<MockDomNode | string>) {
    for (const node of nodes) {
      if (typeof node === "string") {
        const txt = new MockDomNode("#text");
        txt.textContent = node;
        this.children.push(txt);
      } else {
        this.children.push(node);
      }
    }
  }
  appendChild<T extends MockDomNode>(node: T): T {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: MockDomNode[]) {
    this.children = [...nodes];
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, val);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchEvent(ev: { type?: string } & Record<string, unknown>) {
    const type = ev.type ?? "";
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return true;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({
      type: "click",
      target: this,
      stopPropagation: () => {},
      preventDefault: () => {},
    });
  }
  focus() {
    this.focused = true;
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  querySelectorAll(selector: string): MockDomNode[] {
    const out: MockDomNode[] = [];
    const attrMatch = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
    const walk = (node: MockDomNode) => {
      for (const child of node.children) {
        let matches = false;
        if (selector.startsWith(".")) {
          matches = child.classList.contains(selector.slice(1));
        } else if (selector.startsWith("#")) {
          matches = child.id === selector.slice(1);
        } else if (attrMatch) {
          const [, attrName, attrVal] = attrMatch;
          const camel = attrName!.startsWith("data-")
            ? attrName!.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
            : null;
          matches =
            child.getAttribute(attrName!) === attrVal ||
            (camel !== null && child.dataset[camel] === attrVal);
        } else {
          matches = child.tagName.toLowerCase() === selector.toLowerCase();
        }
        if (matches) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MockDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

describe("AI Enhance Prompt UI & Plan Mode DirectorSpec rendering", () => {
  it("routes only a complete, declared slider request to direct tuning", () => {
    const specs = [{
      key: "steeringSensitivity", label: "转向灵敏度", type: "number" as const, category: "feel" as const,
      defaultValue: 1, min: 0.5, max: 2.5, step: 0.1,
    }];
    expect(parseDirectTuning("把转向灵敏度调到 1.3", specs, {})).toEqual({ steeringSensitivity: 1.3 });
    expect(parseDirectTuning("转向灵敏一点", specs, {})).toEqual({ steeringSensitivity: 1.2 });
    expect(parseDirectTuning("把转向灵敏度调到 3", specs, {})).toBeUndefined();
    expect(parseDirectTuning("把转向灵敏度调到 1.3，再加一条赛道", specs, {})).toBeUndefined();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits redundant idea input controls from New Project Modal while keeping composer enhance buttons in index.html", async () => {
    const buildScriptUrl = new URL("../scripts/build.mjs", import.meta.url).href;
    const { assembleHtmlEntry } = (await import(buildScriptUrl)) as {
      assembleHtmlEntry: () => string;
    };
    const html = assembleHtmlEntry();
    expect(html).toContain('id="btn-composer-enhance"');
    expect(html).toContain('id="btn-composer-enhance-undo"');
    expect(html).not.toContain('id="inp-new-proj-prompt"');
    expect(html).not.toContain('id="btn-new-proj-enhance"');
    expect(html).not.toContain('id="btn-new-proj-enhance-undo"');
    expect(html).not.toContain('id="chk-new-proj-auto-enhance"');
    expect(html).not.toContain("Your Game Idea");
    expect(html).not.toContain("一句话从零做");
    expect(html).not.toContain("@pressmake/three-runtime");
    expect(html).toContain('data-i18n="newProj.subtitle"');
    expect(html).toContain('data-i18n="newProj.modeBlank"');
    expect(html).toContain('data-i18n="newProj.modeTemplate"');
  });

  it("wires #btn-composer-enhance and #btn-composer-enhance-undo with full >10k expanded prompt and 1-click undo", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      createTextNode: (text: string) => {
        const n = new MockDomNode("#text");
        n.textContent = text;
        return n;
      },
      getElementById: (id: string) => byId.get(id) ?? null,
    });

    const dom = {
      composerInput: makeEl("textarea", "composer-input"),
      btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
      composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
      btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
      composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
      composerRetryText: makeEl("span", "composer-retry-text"),
      composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
      composerQueueTitle: makeEl("span", "composer-queue-title"),
      composerQueueList: makeEl("div", "composer-queue-list"),
      btnModeExecute: makeEl("button", "btn-mode-execute"),
      btnModePlan: makeEl("button", "btn-mode-plan"),
      composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
      composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
      btnChatCompact: makeEl("button", "btn-chat-compact"),
      btnChatNew: makeEl("button", "btn-chat-new"),
      btnComposerAttach: makeEl("button", "btn-composer-attach"),
      inpComposerFile: makeEl("input", "inp-composer-file"),
      composerBox: makeEl("div", "composer-box"),
      btnCancelTurn: makeEl("button", "btn-cancel-turn"),
      btnComposerSend: makeEl("button", "btn-composer-send"),
      btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
      btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
    };

    const expandedLong = "# 导演级卡丁车 Prompt\n" + "含首帧镜头、配色、地标与自检清单细节。\n".repeat(600);
    expect(expandedLong.length).toBeGreaterThan(10_000);
    let resolveEnhance!: (v: { originalPrompt: string; enhancedPrompt: string }) => void;
    const enhancePrompt = vi.fn(
      () =>
        new Promise<{ originalPrompt: string; enhancedPrompt: string }>((resolve) => {
          resolveEnhance = resolve;
        }),
    );

    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      project: {
        projectId: "proj-kart",
        name: "Sky Kart",
        engineId: "three-3d",
        skeletonId: "blank",
        servingProfile: "standard-static",
        createdAt: "2026-12-03T00:00:00.000Z",
      },
      workspaceDir: "/tmp/sky-kart",
      pointers: { projectId: "proj-kart", previewRev: 0, casVersion: 1, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-03T00:00:00.000Z" },
      syncState: { projectId: "proj-kart", syncedCasVersion: 1, activeAttemptId: null, updatedAt: "2026-12-03T00:00:00.000Z" },
      bootstrapState: "ready",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const showToast = vi.fn();
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });
    let studioEventListeners: Array<(ev: any) => void> = [];
    const cancelEnhancePrompt = vi.fn(async () => ({ cancelled: 1 }));
    const submitAgentTurn = vi.fn(async () => ({
      committed: false,
      summary: "Done",
      cancelled: false,
    }));
    const turns = createTurnController({
      dom: {
        ...dom,
        btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance", "is-active"),
      } as never,
      desktop: {
        enhancePrompt,
        cancelEnhancePrompt,
        submitAgentTurn,
        onStudioEvent: (cb: (ev: any) => void) => {
          studioEventListeners.push(cb);
          return () => {};
        },
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null, getBridgeMode: () => "disconnected" } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast,
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, mountPreviewRevision: vi.fn(async () => {}) } as never,
      projects: {
        refreshSnapshot: vi.fn(async () => state.project.snapshot),
        refreshManagedProjects: vi.fn(async () => {}),
        refreshStorageUsage: vi.fn(async () => {}),
        renderBlankStageBanner: vi.fn(),
      } as never,
      revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
      stream: {
        addNote: vi.fn(),
        renderStream: vi.fn(),
        renderLiveStream: vi.fn(),
        expandLiveTimeline: vi.fn(),
        refreshChatHistory: vi.fn(async () => {}),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      tuning: { renderTuningPanel: vi.fn(), syncDraftFromSnapshot: vi.fn(() => ({})), getDirtyPatch: () => ({}) } as never,
    });
    turns.bindEvents();

    dom.composerInput.value = "做一个 3D 卡通卡丁车漂移游戏";
    dom.btnComposerEnhance.click();
    // Busy state keeps button clickable to cancel and shows streaming char count as deltas arrive
    expect(dom.btnComposerEnhance.disabled).toBe(false);
    expect(dom.btnComposerEnhance.classList.contains("is-busy")).toBe(true);
    expect(dom.composerEnhanceLabel.textContent).toBe("取消扩写");
    expect(enhancePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "做一个 3D 卡通卡丁车漂移游戏",
        requestId: expect.any(String),
        projectId: "proj-kart",
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        engineId: "three-3d",
        projectName: "Sky Kart",
      }),
    );
    const reqId = (enhancePrompt.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId;
    for (const cb of studioEventListeners) {
      cb({
        seq: 1,
        projectId: "proj-kart",
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        timestamp: new Date().toISOString(),
        event: { type: "enhance_prompt_delta", requestId: reqId, delta: "# 首帧镜头\n海岸赛道", totalChars: 11 },
      });
    }
    expect(dom.composerInput.value).toBe("# 首帧镜头\n海岸赛道");
    expect(dom.composerEnhanceLabel.textContent).toBe("取消扩写 · 11 字");

    resolveEnhance({ originalPrompt: "做一个 3D 卡通卡丁车漂移游戏", enhancedPrompt: expandedLong });
    await Promise.resolve();
    await Promise.resolve();

    expect(dom.btnComposerEnhance.disabled).toBe(false);
    expect(dom.btnComposerEnhance.classList.contains("is-busy")).toBe(false);
    expect(dom.composerEnhanceLabel.textContent).toBe("扩写");
    expect(dom.composerInput.value).toBe(expandedLong);
    expect(dom.composerInput.value.length).toBeGreaterThan(10_000);
    expect(dom.composerInput.style.height).toBe("260px");
    expect(dom.btnComposerEnhanceUndo.classList.contains("hidden")).toBe(false);

    // Click Undo -> restores exact original text and hides Undo chip
    dom.btnComposerEnhanceUndo.click();
    expect(dom.composerInput.value).toBe("做一个 3D 卡通卡丁车漂移游戏");
    expect(dom.btnComposerEnhanceUndo.classList.contains("hidden")).toBe(true);

    // Clicking busy enhance button cancels immediately and restores original text
    enhancePrompt.mockImplementationOnce(() => new Promise(() => {}));
    dom.btnComposerEnhance.click();
    expect(dom.btnComposerEnhance.classList.contains("is-busy")).toBe(true);
    dom.btnComposerEnhance.click();
    expect(cancelEnhancePrompt).toHaveBeenCalledTimes(1);
    expect(dom.btnComposerEnhance.classList.contains("is-busy")).toBe(false);
    expect(dom.composerInput.value).toBe("做一个 3D 卡通卡丁车漂移游戏");

    // First-turn short-prompt auto-enhance (default ON) runs automatically on blank project submit
    enhancePrompt.mockResolvedValueOnce({
      originalPrompt: "做一个 3D 卡通卡丁车漂移游戏",
      enhancedPrompt: expandedLong,
    });
    await turns.handleComposerSubmit();
    expect(enhancePrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: "做一个 3D 卡通卡丁车漂移游戏", scope: "first-playable" }),
    );
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: expandedLong, originalPrompt: "做一个 3D 卡通卡丁车漂移游戏" }),
    );
    // Subsequent turns after v1 (previewRev >= 1) skip auto-enhance even when toggle stays ON
    enhancePrompt.mockClear();
    submitAgentTurn.mockClear();
    state.project.snapshot!.pointers.previewRev = 1;
    dom.composerInput.value = "把车速调快 20%";
    await turns.handleComposerSubmit();
    expect(enhancePrompt).not.toHaveBeenCalled();
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "把车速调快 20%" }),
    );
    // Turning auto-enhance OFF skips expansion even on blank first turn
    state.project.snapshot!.pointers.previewRev = null;
    turns.setAutoEnhanceFirstTurn(false);
    enhancePrompt.mockClear();
    submitAgentTurn.mockClear();
    dom.composerInput.value = "再做一个海盗船游戏";
    await turns.handleComposerSubmit();
    expect(enhancePrompt).not.toHaveBeenCalled();
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "再做一个海盗船游戏" }),
    );
  });

  it("creates a blank project directly into the workspace from the simplified New Project Modal with bilingual copy", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    makeEl("span", "new-proj-template-badge");
    makeEl("span", "new-proj-engine-label");
    makeEl("span", "new-proj-template-count");
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
    });

    const dom = {
      newProjectModal: makeEl("div", "new-project-modal"),
      newProjModalBody: makeEl("div", "new-proj-modal-body"),
      newProjCreateError: makeEl("p", "new-proj-create-error", "hidden"),
      newProjLocDetails: makeEl("details", "new-proj-loc-details"),
      btnCloseNewProjModal: makeEl("button", "btn-close-new-proj-modal"),
      inpNewProjName: makeEl("input", "inp-new-proj-name"),
      newProjStarterGrid: makeEl("div", "new-proj-starter-grid"),
      newProjEngineGrid: makeEl("div", "new-proj-engine-grid"),
      newProjTemplateSection: makeEl("div", "new-proj-template-section"),
      newProjTemplateGrid: makeEl("div", "new-proj-template-grid"),
      newProjLocSummary: makeEl("span", "new-proj-loc-summary"),
      radLocManaged: makeEl("input", "rad-loc-managed"),
      radLocCustom: makeEl("input", "rad-loc-custom"),
      inpNewProjDir: makeEl("input", "inp-new-proj-dir"),
      btnPickNewProjDir: makeEl("button", "btn-pick-new-proj-dir"),
      newProjFootHint: makeEl("span", "new-proj-foot-hint"),
      btnCancelNewProj: makeEl("button", "btn-cancel-new-proj"),
      btnConfirmNewProj: makeEl("button", "btn-confirm-new-proj"),
      projectsHubModal: makeEl("div", "projects-hub-modal"),
      exportPopover: makeEl("div", "export-popover"),
      stageFrame: makeEl("iframe", "stage-frame"),
      composerInput: makeEl("textarea", "composer-input"),
      godotStageBanner: makeEl("div", "godot-stage-banner", "hidden"),
      blankStageBanner: makeEl("div", "blank-stage-banner", "hidden"),
      blankStageTitle: makeEl("div", "blank-stage-title"),
      blankStageBadge: makeEl("span", "blank-stage-badge"),
      blankStageDesc: makeEl("p", "blank-stage-desc"),
      bridgeCasSection: makeEl("section", "bridge-cas-section"),
      bridgeCasSize: makeEl("span", "bridge-cas-size"),
      bridgeCasDetail: makeEl("span", "bridge-cas-detail"),
      btnWelcomeStart: makeEl("button", "btn-welcome-start"),
      btnWelcomeNew: makeEl("button", "btn-welcome-new"),
      btnWelcomeHub: makeEl("button", "btn-welcome-hub"),
      btnWelcomeSeeAll: makeEl("button", "btn-welcome-see-all"),
      btnWelcomeHeroCreate: makeEl("button", "btn-welcome-hero-create"),
      welcomeQuickTemplates: makeEl("div", "welcome-quick-templates"),
      blankIdeaChips: makeEl("div", "blank-idea-chips"),
      btnRailHome: makeEl("button", "btn-rail-home"),
      btnHubHome: makeEl("button", "btn-hub-home"),
      btnWelcomeResume: makeEl("button", "btn-welcome-resume"),
      btnRailHub: makeEl("button", "btn-rail-hub"),
      btnRailNew: makeEl("button", "btn-rail-new"),
      btnWelcomeOpen: makeEl("button", "btn-welcome-open"),
      btnRailOpen: makeEl("button", "btn-rail-open"),
      btnOpenProjectTop: makeEl("button", "btn-open-project-top"),
      btnCloseHubModal: makeEl("button", "btn-close-hub-modal"),
      btnHubOpenFolder: makeEl("button", "btn-hub-open-folder"),
      btnHubNewProject: makeEl("button", "btn-hub-new-project"),
      hubSearchInput: makeEl("input", "hub-search-input"),
      hubFilterPills: makeEl("div", "hub-filter-pills"),
      hubSortSelect: makeEl("select", "hub-sort-select"),
      btnBlankStartAi: makeEl("button", "btn-blank-start-ai"),
      btnBlankStartPlan: makeEl("button", "btn-blank-start-plan"),
      btnBlankOpenCode: makeEl("button", "btn-blank-open-code"),
      btnBridgePruneCache: makeEl("button", "btn-bridge-prune-cache"),
    };

    const createdSnap = {
      projectSessionId: "sess-blank-3d",
      workspaceDir: "/tmp/pixel-tennis",
      project: {
        projectId: "proj-blank-3d",
        name: "Pixel Tennis",
        engineId: "three-3d" as const,
        skeletonId: "blank",
      },
      pointers: {
        previewRev: null,
        casVersion: 0,
        updatedAt: new Date().toISOString(),
      },
      syncState: {
        syncedCasVersion: 0,
        pendingSyncSourceRev: null,
      },
      revisions: [],
      config: null,
      activeTurn: null,
      needsRepair: false,
      busyByOtherProcess: false,
    };
    const createManagedProject = vi.fn(async () => createdSnap);
    const enterWorkspace = vi.fn();
    const handleComposerSubmit = vi.fn();
    const addNote = vi.fn();
    const state = createWorkbenchState();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const workspace = createProjectsWorkspace({
      dom: dom as never,
      desktop: {
        createManagedProject,
        listEngineCatalog: vi.fn(async () => []),
        listManagedProjects: vi.fn(async () => []),
        getProjectStorageStats: vi.fn(async () => null),
      } as never,
      stage: {
        getAbState: () => null,
        getCurrentPreview: () => null,
        setAbState: vi.fn(),
        unmount: vi.fn(async () => {}),
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        enterWorkspace,
        getSurfaceNavGen: () => 1,
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: {
        t: i18n.t,
        getLocale: () => i18n.getLocale(),
        isAiReady: () => true,
        openAiSettingsModal: vi.fn(),
        refreshGodotStatus: vi.fn(async () => null),
        refreshStudioForProject: vi.fn(),
        renderGodotUi: vi.fn(),
      } as never,
      assets: {
        syncArtBibleSnapshot: vi.fn(),
        resetWorkspaceAssets: vi.fn(),
        renderAssetsPanel: vi.fn(),
      } as never,
      exporter: {
        invalidateProjectOperations: vi.fn(),
        closeExportFactoryModal: vi.fn(),
        closeCloudPublishModal: vi.fn(),
      } as never,
      preview: {
        cancelStageRecording: vi.fn(),
        resetWave3Tools: vi.fn(),
        setStageMoreOpen: vi.fn(),
        resetLanPreview: vi.fn(),
        closeClipStudioModal: vi.fn(),
        applyStageAspectForSkeleton: vi.fn(),
      } as never,
      revisions: {
        resetRevisionEvidence: vi.fn(),
        resetWorkspaceCode: vi.fn(),
        resetDiffFilmstrip: vi.fn(),
        renderCodeFileTree: vi.fn(),
        updateCodeEditorChrome: vi.fn(),
        clearRevisionDiffs: vi.fn(),
      } as never,
      skills: {
        clearProjectSkillDrafts: vi.fn(),
        resetProjectSkillContext: vi.fn(),
        refreshProjectSkills: vi.fn(async () => {}),
      } as never,
      stream: {
        clearStaleFailureAttempts: vi.fn(),
        clearHistory: vi.fn(),
        clearNotes: vi.fn(),
        renderStream: vi.fn(),
        addNote,
      } as never,
      tuning: {
        syncDraftFromSnapshot: vi.fn(),
        renderTuningPanel: vi.fn(),
      } as never,
      turns: {
        clearPromptQueueAndRetry: vi.fn(),
        resetComposerAttachments: vi.fn(),
        drainPromptQueueIfIdle: vi.fn(),
        handleComposerSubmit,
      } as never,
    });
    workspace.bindEvents();
    await workspace.openNewProjectModal("three-3d", "blank");

    const engineDescriptionsZh = dom.newProjEngineGrid.children.map((card) => card.children[1]?.textContent ?? "");
    expect(engineDescriptionsZh).toEqual([
      "纯净 2D 空白画布，轻快流畅，适合横竖屏与像素游戏",
      "纯净 3D 立体场景，开箱即用，适合赛车、探索与动作游戏",
    ]);
    expect(engineDescriptionsZh.join(" ")).not.toContain("@pressmake/three-runtime");
    expect(dom.btnConfirmNewProj.textContent).toBe("创建空白项目");
    expect(dom.newProjFootHint.textContent).toBe("进入工作台后即可用对话继续创作。");

    i18n.setLocale("en-US");
    workspace.refreshNewProjectModalLocale();
    const engineDescriptionsEn = dom.newProjEngineGrid.children.map((card) => card.children[1]?.textContent ?? "");
    expect(engineDescriptionsEn).toEqual([
      "Clean 2D blank canvas for crisp platformers, arcade, and pixel games",
      "Clean 3D spatial scene ready out of the box for racing, action, and worlds",
    ]);
    expect(dom.btnConfirmNewProj.textContent).toBe("Create Blank Project");
    expect(dom.newProjFootHint.textContent).toBe("Create and iterate via chat once inside the studio.");

    dom.inpNewProjName.value = "Pixel Tennis";
    dom.btnConfirmNewProj.click();
    await vi.waitFor(() => {
      expect(enterWorkspace).toHaveBeenCalledWith({ tab: "game", preserveWelcomePrep: true });
    });

    expect(createManagedProject).toHaveBeenCalledWith({
      name: "Pixel Tennis",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    expect(dom.newProjectModal.classList.contains("open")).toBe(false);
    expect(handleComposerSubmit).not.toHaveBeenCalled();
    expect(addNote).toHaveBeenCalledWith(
      "agent",
      expect.stringContaining("Pixel Tennis"),
      expect.objectContaining({ subtext: expect.stringContaining("在下方输入游戏创意") }),
    );
  });

  it("keeps newer project storage stats when an earlier refresh resolves last", async () => {
    const dom = {
      bridgeCasSection: new MockDomNode("section"),
      bridgeCasSize: new MockDomNode("span"),
      bridgeCasDetail: new MockDomNode("span"),
      btnBridgePruneCache: new MockDomNode("button"),
    };
    const state = createWorkbenchState();
    state.project.snapshot = {
      project: { projectId: "storage-fixture" },
      projectSessionId: "storage-session",
    } as NonNullable<typeof state.project.snapshot>;
    const fresh = { totalBytes: 2048, sourceSnapshotCount: 2, artifactCount: 1, reclaimableBytes: 0 };
    let resolveOlder!: (usage: typeof fresh) => void;
    const earlier = new Promise<typeof fresh>((resolve) => { resolveOlder = resolve; });
    const getProjectStorageStats = vi.fn().mockReturnValueOnce(earlier).mockResolvedValue(fresh);
    const workspace = createProjectsWorkspace({
      dom,
      state,
      desktop: { getProjectStorageStats },
      shell: { isAnyWriteRunning: () => false },
    } as unknown as Parameters<typeof createProjectsWorkspace>[0]);

    const oldRefresh = workspace.refreshStorageUsage();
    await workspace.refreshStorageUsage();
    expect(dom.bridgeCasDetail.textContent).toContain("历史快照 2 个");
    resolveOlder({ ...fresh, sourceSnapshotCount: 1 });
    await oldRefresh;
    expect(dom.bridgeCasDetail.textContent).toContain("历史快照 2 个");
  });

  it("renders structured DirectorSpec inside stream-view Plan Mode cards", () => {
    const chatScroll = new MockDomNode("div", "chat-scroll");
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      createTextNode: (text: string) => {
        const n = new MockDomNode("#text");
        n.textContent = text;
        return n;
      },
    });

    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const spec: DirectorSpec = {
      openingShot: "低角度 3/4 追尾镜头，前景红白卡丁车与远景移动列车",
      paletteAndLighting: "晴空蓝 #6EC6FF + 暖金主光 + 钴蓝发光阴影",
      landmarksAndLife: ["高架桥每 14 秒驶过的红色列车", "山顶旋转风车"],
      distinctSilhouettes: ["主角：敞篷车 + 背面飞扬金围巾", "对手：宽体蓝绿尾翼车"],
      feelAndSecondaryMotion: "极速 34 u/s，三段漂移蓄力，车身侧倾 11 度",
      moduleContract: "surfaces.ts 单一参数表联动抓地力、烟雾与胎响",
      verificationChecklist: ["头盔不穿模防滚架", "拱门净空 >= 3.2 倍车高"],
    };

    // 1. Direct helper check
    const emptyEl = createPlanDirectorSpecElement(undefined, i18n.t);
    expect(emptyEl).toBeNull();
    const specEl = createPlanDirectorSpecElement(spec, i18n.t) as unknown as MockDomNode;
    expect(specEl).not.toBeNull();
    expect(specEl.classList.contains("plan-director-spec")).toBe(true);
    expect(specEl.textContent).toContain("导演级规格书 (Director Spec)");
    expect(specEl.textContent).toContain("低角度 3/4 追尾镜头");
    expect(specEl.textContent).toContain("高架桥每 14 秒驶过的红色列车");
    expect(specEl.textContent).toContain("头盔不穿模防滚架");

    // 2. Full stream-view Plan Card rendering check
    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "22222222-2222-4222-8222-222222222222",
      project: {
        projectId: "proj-plan",
        name: "Viaduct Drift",
        engineId: "three-3d",
        skeletonId: "blank",
        servingProfile: "standard-static",
        createdAt: "2026-12-03T00:00:00.000Z",
      },
      workspaceDir: "/tmp/viaduct",
      pointers: { projectId: "proj-plan", previewRev: 1, casVersion: 2, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-03T00:00:00.000Z" },
      syncState: { projectId: "proj-plan", syncedCasVersion: 2, activeAttemptId: null, updatedAt: "2026-12-03T00:00:00.000Z" },
      bootstrapState: "ready",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };
    const stream = createStreamView({
      dom: { chatScroll, composerInput: new MockDomNode("textarea", "composer-input") } as never,
      desktop: {} as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      assets: {} as never,
      preview: {} as never,
      projects: {} as never,
      revisions: {} as never,
      tuning: {} as never,
      turns: { setComposerMode: vi.fn(), runAiAgentTurn: vi.fn() } as never,
    });
    const plan: ExecutionPlanProposal = {
      planId: "plan-1",
      title: "高架桥漂移赛道升级",
      summary: "按照导演级规格重构赛道、地标与物理手感。",
      directorSpec: spec,
      steps: [{ id: "s1", title: "搭建高架桥与列车", detail: "完成高架桥地标和动态列车循环。" }],
      prompt: "升级赛道",
      baseSourceRev: "a".repeat(64),
      baseRevision: 1,
      createdAt: "2026-12-03T00:00:00.000Z",
    };
    stream.addNote("agent", "已生成规划方案：", { plan });

    const planCard = chatScroll.querySelector(".plan-card");
    expect(planCard).not.toBeNull();
    const renderedSpec = planCard!.querySelector(".plan-director-spec");
    expect(renderedSpec).not.toBeNull();
    expect(renderedSpec!.textContent).toContain("首帧镜头与活世界开场");
    expect(renderedSpec!.textContent).toContain("配色与光影配方");
    expect(renderedSpec!.textContent).toContain("世界地标与动态生机");
    expect(renderedSpec!.textContent).toContain("角色轮廓与背面细节");
    expect(renderedSpec!.textContent).toContain("物理手感与二级动态");
    expect(renderedSpec!.textContent).toContain("模块与状态契约");
    expect(renderedSpec!.textContent).toContain("交付前专项自检清单");
    expect(renderedSpec!.textContent).toContain("拱门净空 >= 3.2 倍车高");
  });

  it("cycles #btn-composer-effort (auto/fast/deep), forwards effortMode, and flags #btn-chat-compact above 180k context tokens", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
    });
    const dom = {
      composerInput: makeEl("textarea", "composer-input"),
      btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
      composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
      btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance", "is-active"),
      btnComposerEffort: makeEl("button", "btn-composer-effort"),
      btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
      btnModeExecute: makeEl("button", "btn-mode-execute", "active"),
      btnModePlan: makeEl("button", "btn-mode-plan"),
      composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
      composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
      composerBox: makeEl("div", "composer-box"),
      btnCancelTurn: makeEl("button", "btn-cancel-turn"),
      btnComposerSend: makeEl("button", "btn-composer-send"),
      btnComposerAttach: makeEl("button", "btn-composer-attach"),
      inpComposerFile: makeEl("input", "inp-composer-file"),
      composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
      composerQueueTitle: makeEl("span", "composer-queue-title"),
      composerQueueList: makeEl("div", "composer-queue-list"),
      btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
      composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
      composerRetryText: makeEl("span", "composer-retry-text"),
      btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
      btnChatCompact: makeEl("button", "btn-chat-compact"),
      btnChatNew: makeEl("button", "btn-chat-new"),
    };
    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "33333333-3333-4333-8333-333333333333",
      project: {
        projectId: "proj-speed",
        name: "Speed Kart",
        engineId: "three-3d",
        skeletonId: "blank",
        servingProfile: "standard-static",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: "/tmp/speed-kart",
      pointers: { projectId: "proj-speed", previewRev: 2, casVersion: 3, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId: "proj-speed", syncedCasVersion: 3, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "ready",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });
    const addNote = vi.fn();
    const submitAgentTurn = vi.fn(async () => ({
      attemptId: "att-1",
      committed: true,
      reusedCandidatePlaytest: true,
      keptRevision: 3,
      revision: { revision: 3, summary: "Boosted drift speed" },
      assistantMessage: "漂移加速已调优",
      usage: {
        provider: "openai",
        modelId: "gpt-6.2-sol",
        inputTokens: 450_000,
        cachedInputTokens: 420_000,
        contextInputTokens: 215_000,
        outputTokens: 3200,
        costUsd: 0,
      },
    }));
    const compactChatSession = vi.fn(async () => ({
      ok: true,
      adapterKind: "codex-cli",
      beforeEntries: 14,
      afterEntries: 2,
      summary: "已压缩早期记忆",
      estimatedTokensBefore: 215_000,
      estimatedTokensAfter: 24_000,
    }));

    const turns = createTurnController({
      dom: dom as never,
      desktop: {
        submitAgentTurn,
        compactChatSession,
        onStudioEvent: () => () => {},
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null, getBridgeMode: () => "disconnected", getLastProjection: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, mountPreviewRevision: vi.fn(async () => ({})) } as never,
      projects: {
        refreshSnapshot: vi.fn(async () => {
          state.project.snapshot!.pointers.previewRev = 3;
          return state.project.snapshot;
        }),
        refreshManagedProjects: vi.fn(async () => {}),
        refreshStorageUsage: vi.fn(async () => {}),
        renderBlankStageBanner: vi.fn(),
      } as never,
      revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
      stream: {
        addNote,
        renderStream: vi.fn(),
        renderLiveStream: vi.fn(),
        expandLiveTimeline: vi.fn(),
        refreshChatHistory: vi.fn(async () => {}),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      tuning: { renderTuningPanel: vi.fn(), syncDraftFromSnapshot: vi.fn(() => ({})), getDirtyPatch: () => ({}) } as never,
    });
    turns.bindEvents();

    // Default mode is "auto"
    expect(turns.getComposerEffortMode()).toBe("auto");
    expect(dom.btnComposerEffort.textContent).toBe("⚡ 智能");

    // Cycle auto -> fast -> deep -> auto
    dom.btnComposerEffort.click();
    expect(turns.getComposerEffortMode()).toBe("fast");
    expect(dom.btnComposerEffort.textContent).toBe("⚡ 快速");

    dom.composerInput.value = "把漂移加速度调大 15%";
    await turns.handleComposerSubmit();
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "把漂移加速度调大 15%", effortMode: "fast" }),
    );
    // 215k context tokens triggers warning badge + one-click compact tip
    expect(dom.btnChatCompact.classList.contains("is-warning")).toBe(true);
    expect(dom.btnChatCompact.textContent).toBe("整理记忆 · 215.0k");
    expect(addNote).toHaveBeenCalledWith(
      "agent",
      expect.stringContaining("215.0k tokens"),
      expect.objectContaining({ actionLabel: "立即整理记忆" }),
    );
    // Compacting memory clears the warning highlight
    await turns.handleCompactChatSession();
    expect(dom.btnChatCompact.classList.contains("is-warning")).toBe(false);
    expect(dom.btnChatCompact.textContent).toBe("整理记忆");

    dom.btnComposerEffort.click();
    expect(turns.getComposerEffortMode()).toBe("deep");
    expect(dom.btnComposerEffort.textContent).toBe("🧠 深度");
    dom.btnComposerEffort.click();
    expect(turns.getComposerEffortMode()).toBe("auto");
  });
});

describe("Wave B Frontend Experience (Cut 1 / Cut 3 / Cut 4 / Cut 5)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("verifies assembled HTML contains all Wave B IDs with zero @include leftovers", async () => {
    const buildScriptUrl = new URL("../scripts/build.mjs", import.meta.url).href;
    const { assembleHtmlEntry } = (await import(buildScriptUrl)) as {
      assembleHtmlEntry: () => string;
    };
    const html = assembleHtmlEntry();
    expect(html).not.toContain("@include");
    for (const id of [
      "chk-studio-dev-mode",
      "btn-export-zip",
      "export-ship-check-banner",
      "btn-export-lan-share",
      "welcome-overlay",
      "welcome-hero-form",
      "inp-welcome-hero-idea",
      "btn-welcome-hero-create",
      "home-composer-tools-slot",
      "home-inspo-row",
      "welcome-remix-filters",
      "welcome-quick-templates",
      "welcome-recents",
      "btn-welcome-see-all",
      "btn-welcome-open",
      "chk-plugin-godot4",
      "plugin-godot4-badge",
      "ai-nav-group-local-engines",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const removedId of [
      "btn-ui-mode-toggle",
      "btn-welcome-ai-pill",
      "welcome-ai-dot",
      "welcome-ai-text",
      "btn-welcome-ai",
      "rail-projects",
    ]) {
      expect(html).not.toContain(`id="${removedId}"`);
    }
  });

  it("enforces Creator Mode background auto-policies (silent enhance, auto track/effort, execute mode, silent auto-compact at >=180k)", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      documentElement: { dataset: {} as Record<string, string> },
      body: { dataset: {} as Record<string, string> },
    });
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });

    const dom = {
      composerInput: makeEl("textarea", "composer-input"),
      btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
      composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
      btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance"),
      btnComposerEffort: makeEl("button", "btn-composer-effort"),
      btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
      btnModeExecute: makeEl("button", "btn-mode-execute", "active"),
      btnModePlan: makeEl("button", "btn-mode-plan"),
      composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
      composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
      composerBox: makeEl("div", "composer-box"),
      btnCancelTurn: makeEl("button", "btn-cancel-turn"),
      btnComposerSend: makeEl("button", "btn-composer-send"),
      btnComposerAttach: makeEl("button", "btn-composer-attach"),
      inpComposerFile: makeEl("input", "inp-composer-file"),
      composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
      composerQueueTitle: makeEl("span", "composer-queue-title"),
      composerQueueList: makeEl("div", "composer-queue-list"),
      btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
      composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
      composerRetryText: makeEl("span", "composer-retry-text"),
      btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
      btnChatCompact: makeEl("button", "btn-chat-compact"),
      btnChatNew: makeEl("button", "btn-chat-new"),
    };
    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "44444444-4444-4444-8444-444444444444",
      project: {
        projectId: "proj-creator",
        name: "Aurora Racer",
        engineId: "three-3d",
        skeletonId: "blank",
        servingProfile: "standard-static",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: "/tmp/aurora-racer",
      pointers: { projectId: "proj-creator", previewRev: null, casVersion: 1, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId: "proj-creator", syncedCasVersion: 1, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "uninitialized",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const uiMode = createUiModeController({ initialMode: "creator", storage: null });
    const addNote = vi.fn();
    const showToast = vi.fn();
    const enhancePrompt = vi.fn(async () => ({
      originalPrompt: "做一个雪山机甲竞速",
      enhancedPrompt: "# 导演级雪山机甲竞速规格书\n含首帧镜头、配色、地标与自检。",
    }));
    const submitAgentTurn = vi.fn(async () => ({
      attemptId: "att-c1",
      committed: true,
      keptRevision: 1,
      revision: { revision: 1, summary: "Initial build" },
      assistantMessage: "首版已生成",
      usage: {
        provider: "openai",
        modelId: "gpt-6.2-sol",
        inputTokens: 210_000,
        contextInputTokens: 195_000,
        outputTokens: 2400,
        costUsd: 0,
      },
    }));
    const compactChatSession = vi.fn(async () => ({
      ok: true,
      adapterKind: "codex-cli",
      beforeEntries: 12,
      afterEntries: 2,
      summary: "已静默压缩早期记忆",
      estimatedTokensBefore: 195_000,
      estimatedTokensAfter: 20_000,
    }));
    const preview = { revision: 1 };
    let hasTunablePreview = false;
    const tune = vi.fn(async () => ({ appliedKeys: ["chaseDistance"], tuning: { chaseDistance: 5.4 } }));
    const setDraftParam = vi.fn();

    const turns = createTurnController({
      dom: dom as never,
      uiMode,
      desktop: {
        enhancePrompt,
        submitAgentTurn,
        compactChatSession,
        onStudioEvent: () => () => {},
      } as never,
      stage: {
        getAbState: () => null,
        getCurrentPreview: () => hasTunablePreview ? preview : null,
        getBridgeMode: () => hasTunablePreview ? "connected" : "disconnected",
        getLastProjection: () => null,
        bridge: { tune },
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast,
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, mountPreviewRevision: vi.fn(async () => ({})) } as never,
      projects: {
        refreshSnapshot: vi.fn(async () => {
          state.project.snapshot!.pointers.previewRev = 1;
          return state.project.snapshot;
        }),
        refreshManagedProjects: vi.fn(async () => {}),
        refreshStorageUsage: vi.fn(async () => {}),
        renderBlankStageBanner: vi.fn(),
      } as never,
      revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
      stream: {
        addNote,
        renderStream: vi.fn(),
        renderLiveStream: vi.fn(),
        expandLiveTimeline: vi.fn(),
        refreshChatHistory: vi.fn(async () => {}),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      tuning: { renderTuningPanel: vi.fn(), syncDraftFromSnapshot: vi.fn(() => ({})), getDirtyPatch: () => ({}), setDraftParam } as never,
    });
    turns.bindEvents();

    // Even if user previously disabled auto-enhance, selected deep effort, or plan mode:
    turns.setAutoEnhanceFirstTurn(false);
    turns.setComposerEffortMode("deep");
    turns.setComposerMode("plan");
    dom.composerInput.value = "做一个雪山机甲竞速";
    await turns.handleComposerSubmit();

    // Creator Mode silently auto-enhances blank first turn, forces execute, and passes auto effort + auto verificationTrack
    expect(enhancePrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt: "做一个雪山机甲竞速",
      scope: "first-playable",
    }));
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "# 导演级雪山机甲竞速规格书\n含首帧镜头、配色、地标与自检。",
        effortMode: "auto",
        verificationTrack: "auto",
      }),
    );
    // 195k context tokens in Creator Mode MUST NOT nag with "立即整理记忆"
    expect(addNote).not.toHaveBeenCalledWith(
      "agent",
      expect.stringContaining("tokens"),
      expect.objectContaining({ actionLabel: "立即整理记忆" }),
    );

    // Next turn in Creator Mode silently compacts chat history in the background before submitting
    submitAgentTurn.mockClear();
    dom.composerInput.value = "把雪山赛道改宽一点";
    await turns.handleComposerSubmit();
    expect(compactChatSession).toHaveBeenCalledTimes(1);
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "把雪山赛道改宽一点",
        effortMode: "auto",
        verificationTrack: "auto",
      }),
    );
    state.project.snapshot!.config = {
      schemaVersion: 1,
      specs: [{ key: "chaseDistance", label: "追尾距离", type: "number", category: "presentation", defaultValue: 5.8, min: 4, max: 8, step: 0.1 }],
      values: { chaseDistance: 5.8 },
    };
    state.tuning.draftValues = { chaseDistance: 5.8 };
    state.stage.aiPreviewPending = false;
    hasTunablePreview = true;
    submitAgentTurn.mockClear();
    dom.composerInput.value = "把镜头拉近一点";
    await turns.handleComposerSubmit();
    expect(tune).toHaveBeenCalledExactlyOnceWith({ chaseDistance: 5.4 });
    expect(setDraftParam).toHaveBeenCalledExactlyOnceWith("chaseDistance", 5.4);
    expect(submitAgentTurn).not.toHaveBeenCalled();

    dom.composerInput.value = "把镜头拉近一点，然后重新设计赛道";
    await turns.handleComposerSubmit();
    expect(submitAgentTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt: "把镜头拉近一点，然后重新设计赛道",
    }));
    expect(tune).toHaveBeenCalledTimes(1);
  });

  it("wires Share-First popover LAN QR button, Pre-Ship Full Check banner, and Cloud Share Link Result Card", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
    });
    makeEl("details", "export-advanced-details");

    const btnLanPreview = makeEl("button", "btn-lan-preview");
    const lanClick = vi.fn();
    btnLanPreview.addEventListener("click", lanClick);

    const dom = {
      btnExportZip: makeEl("button", "btn-export-zip"),
      exportPopover: makeEl("div", "exportPopover"),
      verPopover: makeEl("div", "verPopover"),
      bridgePopover: makeEl("div", "bridgePopover"),
      exportTargetLabel: makeEl("div", "export-target-label"),
      exportShipCheckBanner: makeEl("div", "export-ship-check-banner", "hidden"),
      btnExportVerifyTemplate: makeEl("button", "btn-export-verify-template"),
      btnExportLanShare: makeEl("button", "btn-export-lan-share"),
      btnLanPreview,
      btnExportItchZip: makeEl("button", "btn-export-itch-zip"),
      btnExportSingleHtml: makeEl("button", "btn-export-single-html"),
      exportSingleHtmlSub: makeEl("span", "export-single-html-sub"),
      btnExportMraidHtml: makeEl("button", "btn-export-mraid-html"),
      exportMraidHtmlSub: makeEl("span", "export-mraid-html-sub"),
      exportMraidCtaInput: makeEl("input", "export-mraid-cta-input"),
      btnExportMenuSourceZip: makeEl("button", "btn-export-menu-source-zip"),
      btnExportSourceZip: makeEl("button", "btn-export-source-zip"),
      btnOpenExportFactory: makeEl("button", "btn-open-export-factory"),
      btnOpenCloudPublish: makeEl("button", "btn-open-cloud-publish"),
      exportFactoryModal: makeEl("div", "export-factory-modal"),
      btnCloseExportFactory: makeEl("button", "btn-close-export-factory"),
      btnExportFactoryDone: makeEl("button", "btn-export-factory-done"),
      exportFactoryTargetMeta: makeEl("p", "export-factory-target-meta"),
      exportFactoryFormatBadge: makeEl("span", "export-factory-format-badge"),
      selExportFactoryTarget: makeEl("select", "sel-export-factory-target"),
      exportFactoryProfileMeta: makeEl("p", "export-factory-profile-meta"),
      selExportFactoryOrientation: makeEl("select", "sel-export-factory-orientation"),
      inpExportFactoryAppId: makeEl("input", "inp-export-factory-appid"),
      inpExportFactoryCta: makeEl("input", "inp-export-factory-cta"),
      btnExportFactoryRun: makeEl("button", "btn-export-factory-run"),
      exportFactoryStatus: makeEl("span", "export-factory-status"),
      exportFactoryChecks: makeEl("div", "export-factory-checks"),
      exportFactoryGodotSection: makeEl("section", "export-factory-godot-section"),
      godotDesktopAvailBadge: makeEl("span", "godot-desktop-avail-badge"),
      godotDesktopHint: makeEl("p", "godot-desktop-hint"),
      selGodotDesktopPlatform: makeEl("select", "sel-godot-desktop-platform"),
      selGodotDesktopArch: makeEl("select", "sel-godot-desktop-arch"),
      inpGodotDesktopAppName: makeEl("input", "inp-godot-desktop-appname"),
      inpGodotDesktopBundleId: makeEl("input", "inp-godot-desktop-bundleid"),
      btnCheckGodotDesktopTpl: makeEl("button", "btn-check-godot-desktop-tpl"),
      btnExportGodotDesktop: makeEl("button", "btn-export-godot-desktop"),
      godotDesktopTplStatus: makeEl("div", "godot-desktop-tpl-status"),
      cloudPublishModal: makeEl("div", "cloud-publish-modal"),
      btnCloseCloudPublish: makeEl("button", "btn-close-cloud-publish"),
      btnCloudPublishCancel: makeEl("button", "btn-cloud-publish-cancel"),
      cloudPublishTargetMeta: makeEl("p", "cloud-publish-target-meta"),
      selCloudProvider: makeEl("select", "sel-cloud-provider"),
      cloudFieldsCloudflare: makeEl("div", "cloud-fields-cloudflare"),
      inpCfAccountId: makeEl("input", "inp-cf-account-id"),
      inpCfProjectName: makeEl("input", "inp-cf-project-name"),
      inpCfBranch: makeEl("input", "inp-cf-branch"),
      inpCfCustomUrl: makeEl("input", "inp-cf-custom-url"),
      cloudFieldsS3: makeEl("div", "cloud-fields-s3"),
      inpS3Bucket: makeEl("input", "inp-s3-bucket"),
      inpS3Region: makeEl("input", "inp-s3-region"),
      inpS3Endpoint: makeEl("input", "inp-s3-endpoint"),
      inpS3Prefix: makeEl("input", "inp-s3-prefix"),
      inpS3PublicUrl: makeEl("input", "inp-s3-public-url"),
      inpS3AccessKeyId: makeEl("input", "inp-s3-access-key-id"),
      cloudFieldsGithub: makeEl("div", "cloud-fields-github"),
      inpGhOwner: makeEl("input", "inp-gh-owner"),
      inpGhRepo: makeEl("input", "inp-gh-repo"),
      inpGhBranch: makeEl("input", "inp-gh-branch"),
      inpGhCname: makeEl("input", "inp-gh-cname"),
      cloudFieldsByo: makeEl("div", "cloud-fields-byo"),
      chkByoLaunchers: makeEl("input", "chk-byo-launchers"),
      inpByoPlannedUrl: makeEl("input", "inp-byo-planned-url"),
      cloudSecretSection: makeEl("section", "cloud-secret-section"),
      cloudSecretLabel: makeEl("span", "cloud-secret-label"),
      cloudSecretBadge: makeEl("span", "cloud-secret-badge"),
      inpCloudSecret: makeEl("input", "inp-cloud-secret"),
      btnCloudSaveSecret: makeEl("button", "btn-cloud-save-secret"),
      btnCloudDeleteSecret: makeEl("button", "btn-cloud-delete-secret"),
      cloudSecretHint: makeEl("p", "cloud-secret-hint"),
      cloudVerifyLiveRow: makeEl("label", "cloud-verify-live-row"),
      chkCloudVerifyLive: makeEl("input", "chk-cloud-verify-live"),
      cloudPublishResult: makeEl("div", "cloud-publish-result", "hidden"),
      cloudPublishStatus: makeEl("span", "cloud-publish-status"),
      btnCloudPublishRun: makeEl("button", "btn-cloud-publish-run"),
    };
    dom.selCloudProvider.value = "cloudflare-pages";
    dom.inpCfAccountId.value = "acct1234567890";
    dom.inpCfProjectName.value = "aurora-drift";
    dom.chkCloudVerifyLive.checked = true;

    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "55555555-5555-4555-8555-555555555555",
      project: {
        projectId: "proj-share",
        name: "极光漂移",
        engineId: "three-3d",
        skeletonId: "sand-kite-rescue",
        servingProfile: "standard-static",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: "/tmp/aurora-drift",
      pointers: { projectId: "proj-share", previewRev: 2, casVersion: 3, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId: "proj-share", syncedCasVersion: 3, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "ready",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [
        {
          revision: 2,
          parentRevision: 1,
          summary: "Fast tweak",
          sourceRev: "a".repeat(64),
          artifactDigestHex: "b".repeat(64),
          artifactDigestLabel: "bbbbbbbb",
          createdAt: "2026-12-04T00:00:00.000Z",
          verificationTrack: "fast_tweak",
          needsFullShipCheck: true,
        } as never,
      ],
      config: null,
      assetsManifest: null,
      preview: null,
    };

    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const copyTextWithToast = vi.fn(async () => {});
    const runFullShipVerification = vi.fn(async () => ({
      ok: true,
      revision: 2,
      verificationLevel: "gameplay_verified",
      needsFullShipCheck: false,
    }));
    const getShareSummary = vi.fn(async () => ({
      revision: 2,
      readiness: {
        readyForInstantShare: true,
        recommendsFullShipCheck: true,
        reasonZh: "当前版本经快轨微调生成",
        status: "fast_track",
      },
      options: {
        configuredProviders: ["cloudflare-pages"],
        oneClickCloudReady: true,
        primary: [{ id: "cloud-link", labelZh: "在线试玩链接", ready: true }],
      },
    }));
    const publishProjectToCloud = vi.fn(async () => ({
      ok: true,
      providerId: "cloudflare-pages",
      url: "https://aurora-drift.pages.dev",
      verifiedLive: true,
      uploadedFiles: 8,
      totalBytes: 420_000,
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      warnings: [],
    }));
    const refreshSnapshot = vi.fn(async () => state.project.snapshot);

    const exporter = createExportPopover({
      dom: dom as never,
      desktop: {
        getShareSummary,
        runFullShipVerification,
        listDeploySecrets: vi.fn(async () => ["cloudflare-pages"]),
        publishProjectToCloud,
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => ({ projectSessionId: state.project.snapshot!.projectSessionId, revision: 2 }) } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast,
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isGodotSurfaceVisible: () => false } as never,
      preview: { setStageMoreOpen: vi.fn() } as never,
      projects: { refreshSnapshot, runBackgroundV1Bootstrap: vi.fn() } as never,
      stream: { addNote: vi.fn() } as never,
    });
    exporter.bindEvents();
    exporter.renderExportPopover();

    // Fast-track banner renders immediately with 1-click full ship check button
    expect(dom.exportShipCheckBanner.classList.contains("hidden")).toBe(false);
    expect(dom.exportShipCheckBanner.classList.contains("is-warn")).toBe(true);
    expect(dom.exportShipCheckBanner.textContent).toContain("当前版本经快轨微调生成");
    const runBtn = dom.exportShipCheckBanner.querySelector("#btn-run-full-ship-check");
    expect(runBtn).not.toBeNull();
    expect(runBtn!.textContent).toBe("运行发布前全量体检");

    // Click pre-ship check -> calls desktop.runFullShipVerification and upgrades to green confirmed banner
    runBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(runFullShipVerification).toHaveBeenCalledWith({
      projectId: "proj-share",
      projectSessionId: "55555555-5555-4555-8555-555555555555",
      revision: 2,
    });
    expect(refreshSnapshot).toHaveBeenCalled();
    expect(dom.exportShipCheckBanner.classList.contains("is-pass")).toBe(true);
    expect(dom.exportShipCheckBanner.textContent).toContain("已通过双视口发布体检");

    // Clicking #btn-export-lan-share closes exportPopover and opens LAN QR modal
    dom.exportPopover.classList.add("open");
    dom.btnExportLanShare.click();
    expect(dom.exportPopover.classList.contains("open")).toBe(false);
    expect(lanClick).toHaveBeenCalledTimes(1);

    // Cloud Publish renders prominent Share Link Result Card with 1-click Copy Link & Copy Share Copy buttons
    exporter.openCloudPublishModal();
    await Promise.resolve();
    dom.btnCloudPublishRun.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const shareCard = dom.cloudPublishResult.querySelector(".cloud-share-card");
    expect(shareCard).not.toBeNull();
    const btnCopyLink = shareCard!.querySelector('[data-share-action="copy-link"]');
    const btnCopyCopy = shareCard!.querySelector('[data-share-action="copy-copy"]');
    expect(btnCopyLink?.textContent).toBe("复制分享链接");
    expect(btnCopyCopy?.textContent).toBe("复制分享文案");
    btnCopyLink!.click();
    btnCopyCopy!.click();
    expect(copyTextWithToast).toHaveBeenCalledWith("https://aurora-drift.pages.dev", "线上试玩链接");
    expect(copyTextWithToast).toHaveBeenCalledWith(
      expect.stringContaining("https://aurora-drift.pages.dev"),
      "分享文案",
    );
  });

  it("gates Godot 4 optional plugin UI by default, toggles cleanly via #chk-plugin-godot4, and auto-surfaces for existing Godot projects", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      documentElement: { lang: "zh-CN" },
      querySelectorAll: () => [],
    });

    const aiModalTabs = makeEl("div", "ai-modal-tabs");
    const godotTabBtn = new MockDomNode("button");
    godotTabBtn.dataset.settingsTab = "godot-4";
    godotTabBtn.setAttribute("data-settings-tab", "godot-4");
    aiModalTabs.appendChild(godotTabBtn);

    const dom = {
      aiSettingsModal: makeEl("div", "ai-settings-modal"),
      aiModalTabs,
      aiNavGroupLocalEngines: makeEl("div", "ai-nav-group-local-engines"),
      aiNavDividerLocalEngines: makeEl("div", "ai-nav-divider-local-engines"),
      chkPluginGodot4: makeEl("input", "chk-plugin-godot4"),
      pluginGodot4Badge: makeEl("span", "plugin-godot4-badge"),
      selStudioLocale: makeEl("select", "sel-studio-locale"),
      studioLocaleBadge: makeEl("span", "studio-locale-badge"),
      navBadgeStudio: makeEl("span", "nav-badge-studio"),
      btnRefreshPlugins: makeEl("button", "btn-refresh-plugins"),
      chkGameServicesOptIn: makeEl("input", "chk-game-services-optin"),
      gameServicesStatusBadge: makeEl("span", "game-services-status-badge"),
      gameServicesDetail: makeEl("div", "game-services-detail"),
      pluginsInstalledList: makeEl("div", "plugins-installed-list"),
      pluginsCountBadge: makeEl("span", "plugins-count-badge"),
      pluginsStatusHint: makeEl("span", "plugins-status-hint"),
      composerAiDot: makeEl("span", "composer-ai-dot"),
      composerAiCaret: makeEl("span", "composer-ai-caret"),
      composerModeLabel: makeEl("span", "composer-mode-label"),
      composerCostLabel: makeEl("span", "composer-cost-label"),
      btnWelcomeAiPill: makeEl("button", "btn-welcome-ai-pill"),
      welcomeAiDot: makeEl("span", "welcome-ai-dot"),
      welcomeAiText: makeEl("span", "welcome-ai-text"),
    };

    const state = createWorkbenchState();
    const setEnginePluginEnabled = vi.fn(async (req: { pluginId: string; enabled: boolean }) => ({
      plugins: [
        {
          id: "godot-4",
          engineId: "godot-4",
          name: "Godot 4",
          nameZh: "Godot 4 原生引擎",
          descriptionZh: "可选本机 Godot 4 原生引擎扩展",
          enabled: req.enabled,
          defaultEnabled: false,
          requiresLocalBinary: true,
        },
      ],
      enabledPlugins: req.enabled ? ["godot-4"] : [],
    }));
    const getEnginePlugins = vi.fn(async () => ({
      plugins: [
        {
          id: "godot-4",
          engineId: "godot-4",
          name: "Godot 4",
          nameZh: "Godot 4 原生引擎",
          descriptionZh: "可选本机 Godot 4 原生引擎扩展",
          enabled: false,
          defaultEnabled: false,
          requiresLocalBinary: true,
        },
      ],
      enabledPlugins: [] as string[],
    }));
    const updateWelcomeTemplateCount = vi.fn();
    const renderWelcomeRemixGallery = vi.fn();

    const settings = createSettingsModal({
      dom: dom as never,
      desktop: { getEnginePlugins, setEnginePluginEnabled } as never,
      stage: { getCurrentPreview: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      assets: { renderMediaCapabilitiesUi: vi.fn() } as never,
      preview: { reloadActivePreview: vi.fn() } as never,
      projects: { updateWelcomeTemplateCount, renderWelcomeRemixGallery } as never,
      turns: { renderPromptLocale: vi.fn() } as never,
    });

    await settings.refreshEnginePlugins();
    expect(settings.isGodotPluginEnabled()).toBe(false);
    expect(settings.isGodotSurfaceVisible()).toBe(false);
    expect(godotTabBtn.classList.contains("hidden")).toBe(true);
    expect(dom.chkPluginGodot4.checked).toBe(false);

    // Enable Godot 4 plugin via Studio toggle
    dom.chkPluginGodot4.checked = true;
    await settings.handleToggleGodotPlugin();
    expect(setEnginePluginEnabled).toHaveBeenCalledWith({ pluginId: "godot-4", enabled: true });
    expect(store.get(GODOT_PLUGIN_STORAGE_KEY)).toBe("1");
    expect(settings.isGodotPluginEnabled()).toBe(true);
    expect(settings.isGodotSurfaceVisible()).toBe(true);
    expect(godotTabBtn.classList.contains("hidden")).toBe(false);
    expect(updateWelcomeTemplateCount).toHaveBeenCalled();
    expect(renderWelcomeRemixGallery).toHaveBeenCalled();

    // Turn plugin OFF again, then open an existing Godot 4 project -> controls auto-surface!
    dom.chkPluginGodot4.checked = false;
    await settings.handleToggleGodotPlugin();
    expect(settings.isGodotPluginEnabled()).toBe(false);
    expect(godotTabBtn.classList.contains("hidden")).toBe(true);

    state.project.snapshot = {
      projectSessionId: "66666666-6666-4666-8666-666666666666",
      project: {
        projectId: "proj-godot",
        name: "Lantern Hopper",
        engineId: "godot-4",
        skeletonId: "lantern-hopper",
        servingProfile: "standard-static",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: "/tmp/lantern-hopper",
      pointers: { projectId: "proj-godot", previewRev: 1, casVersion: 1, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId: "proj-godot", syncedCasVersion: 1, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "ready",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };
    settings.syncGodotPluginVisibility();
    expect(settings.isGodotSurfaceVisible()).toBe(true);
    expect(godotTabBtn.classList.contains("hidden")).toBe(false);
  });

  it("formats Zero-Friction Onboarding Pill copy for AI-ready, detected local/cloud, and 1-step connect states without Blender/Godot nags", () => {
    const readyPill = formatWelcomeOnboardingPill({
      aiReady: true,
      activeModelSummary: "Codex · gpt-6.2-sol",
      capabilities: {
        aiReady: true,
        recommendedEngine: "codex-cli",
        detectedLocalAgents: ["codex-cli"],
        managedCloudConfigured: false,
        threeDAssetPipeline: { mode: "node-native", ready: true, blenderInstalled: false, needsSetup: false, summaryZh: "内置 3D 管线就绪" },
        optionalPlugins: { godotInstalled: false, godotEnabled: false },
        shareHosting: { configuredProviders: [], instantLanReady: true, singleHtmlReady: true, oneClickCloudReady: false },
        quickStartSteps: [],
      },
    });
    expect(readyPill.dotClass).toBe("status-dot");
    expect(readyPill.text).toBe("AI 已就绪 · 本地 3D 管线开箱即用");
    expect(readyPill.text).not.toMatch(/Blender|Godot/i);

    const detectedPill = formatWelcomeOnboardingPill({
      aiReady: false,
      capabilities: {
        aiReady: false,
        recommendedEngine: "codex-cli",
        detectedLocalAgents: ["codex-cli"],
        managedCloudConfigured: false,
        threeDAssetPipeline: { mode: "node-native", ready: true, blenderInstalled: false, needsSetup: false, summaryZh: "内置 3D 管线就绪" },
        optionalPlugins: { godotInstalled: false, godotEnabled: false },
        shareHosting: { configuredProviders: [], instantLanReady: true, singleHtmlReady: true, oneClickCloudReady: false },
        quickStartSteps: [],
      },
    });
    expect(detectedPill.dotClass).toBe("status-dot amber");
    expect(detectedPill.text).toBe("⚡ 检测到本机 AI / 云端引擎 · 一键连接");

    const unconfiguredPill = formatWelcomeOnboardingPill({ aiReady: false, capabilities: null });
    expect(unconfiguredPill.dotClass).toBe("status-dot amber");
    expect(unconfiguredPill.text).toBe("🔗 1 步连接 AI 开始创作");
  });

  it("isolates shipCheck from shareSummary so fullShipCheckBusy never strands, shows concrete failed reasons, and recovers on project switch/retry", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
    });
    makeEl("details", "export-advanced-details");

    const dom = {
      btnExportZip: makeEl("button", "btn-export-zip"),
      exportPopover: makeEl("div", "exportPopover"),
      verPopover: makeEl("div", "verPopover"),
      bridgePopover: makeEl("div", "bridgePopover"),
      exportTargetLabel: makeEl("div", "export-target-label"),
      exportShipCheckBanner: makeEl("div", "export-ship-check-banner", "hidden"),
      btnExportVerifyTemplate: makeEl("button", "btn-export-verify-template"),
      btnExportLanShare: makeEl("button", "btn-export-lan-share"),
      btnLanPreview: makeEl("button", "btn-lan-preview"),
      btnExportItchZip: makeEl("button", "btn-export-itch-zip"),
      btnExportSingleHtml: makeEl("button", "btn-export-single-html"),
      exportSingleHtmlSub: makeEl("span", "export-single-html-sub"),
      btnExportMraidHtml: makeEl("button", "btn-export-mraid-html"),
      exportMraidHtmlSub: makeEl("span", "export-mraid-html-sub"),
      exportMraidCtaInput: makeEl("input", "export-mraid-cta-input"),
      btnExportMenuSourceZip: makeEl("button", "btn-export-menu-source-zip"),
      btnExportSourceZip: makeEl("button", "btn-export-source-zip"),
      btnOpenExportFactory: makeEl("button", "btn-open-export-factory"),
      btnOpenCloudPublish: makeEl("button", "btn-open-cloud-publish"),
      exportFactoryModal: makeEl("div", "export-factory-modal"),
      btnCloseExportFactory: makeEl("button", "btn-close-export-factory"),
      btnExportFactoryDone: makeEl("button", "btn-export-factory-done"),
      exportFactoryTargetMeta: makeEl("p", "export-factory-target-meta"),
      exportFactoryFormatBadge: makeEl("span", "export-factory-format-badge"),
      selExportFactoryTarget: makeEl("select", "sel-export-factory-target"),
      exportFactoryProfileMeta: makeEl("p", "export-factory-profile-meta"),
      selExportFactoryOrientation: makeEl("select", "sel-export-factory-orientation"),
      inpExportFactoryAppId: makeEl("input", "inp-export-factory-appid"),
      inpExportFactoryCta: makeEl("input", "inp-export-factory-cta"),
      btnExportFactoryRun: makeEl("button", "btn-export-factory-run"),
      exportFactoryStatus: makeEl("span", "export-factory-status"),
      exportFactoryChecks: makeEl("div", "export-factory-checks"),
      exportFactoryGodotSection: makeEl("section", "export-factory-godot-section"),
      godotDesktopAvailBadge: makeEl("span", "godot-desktop-avail-badge"),
      godotDesktopHint: makeEl("p", "godot-desktop-hint"),
      selGodotDesktopPlatform: makeEl("select", "sel-godot-desktop-platform"),
      selGodotDesktopArch: makeEl("select", "sel-godot-desktop-arch"),
      inpGodotDesktopAppName: makeEl("input", "inp-godot-desktop-appname"),
      inpGodotDesktopBundleId: makeEl("input", "inp-godot-desktop-bundleid"),
      btnCheckGodotDesktopTpl: makeEl("button", "btn-check-godot-desktop-tpl"),
      btnExportGodotDesktop: makeEl("button", "btn-export-godot-desktop"),
      godotDesktopTplStatus: makeEl("div", "godot-desktop-tpl-status"),
      cloudPublishModal: makeEl("div", "cloud-publish-modal"),
      btnCloseCloudPublish: makeEl("button", "btn-close-cloud-publish"),
      btnCloudPublishCancel: makeEl("button", "btn-cloud-publish-cancel"),
      cloudPublishTargetMeta: makeEl("p", "cloud-publish-target-meta"),
      selCloudProvider: makeEl("select", "sel-cloud-provider"),
      cloudFieldsCloudflare: makeEl("div", "cloud-fields-cloudflare"),
      inpCfAccountId: makeEl("input", "inp-cf-account-id"),
      inpCfProjectName: makeEl("input", "inp-cf-project-name"),
      inpCfBranch: makeEl("input", "inp-cf-branch"),
      inpCfCustomUrl: makeEl("input", "inp-cf-custom-url"),
      cloudFieldsS3: makeEl("div", "cloud-fields-s3"),
      inpS3Bucket: makeEl("input", "inp-s3-bucket"),
      inpS3Region: makeEl("input", "inp-s3-region"),
      inpS3Endpoint: makeEl("input", "inp-s3-endpoint"),
      inpS3Prefix: makeEl("input", "inp-s3-prefix"),
      inpS3PublicUrl: makeEl("input", "inp-s3-public-url"),
      inpS3AccessKeyId: makeEl("input", "inp-s3-access-key-id"),
      cloudFieldsGithub: makeEl("div", "cloud-fields-github"),
      inpGhOwner: makeEl("input", "inp-gh-owner"),
      inpGhRepo: makeEl("input", "inp-gh-repo"),
      inpGhBranch: makeEl("input", "inp-gh-branch"),
      inpGhCname: makeEl("input", "inp-gh-cname"),
      cloudFieldsByo: makeEl("div", "cloud-fields-byo"),
      chkByoLaunchers: makeEl("input", "chk-byo-launchers"),
      inpByoPlannedUrl: makeEl("input", "inp-byo-planned-url"),
      cloudSecretSection: makeEl("section", "cloud-secret-section"),
      cloudSecretLabel: makeEl("span", "cloud-secret-label"),
      cloudSecretBadge: makeEl("span", "cloud-secret-badge"),
      inpCloudSecret: makeEl("input", "inp-cloud-secret"),
      btnCloudSaveSecret: makeEl("button", "btn-cloud-save-secret"),
      btnCloudDeleteSecret: makeEl("button", "btn-cloud-delete-secret"),
      cloudSecretHint: makeEl("p", "cloud-secret-hint"),
      cloudVerifyLiveRow: makeEl("label", "cloud-verify-live-row"),
      chkCloudVerifyLive: makeEl("input", "chk-cloud-verify-live"),
      cloudPublishResult: makeEl("div", "cloud-publish-result", "hidden"),
      cloudPublishStatus: makeEl("span", "cloud-publish-status"),
      btnCloudPublishRun: makeEl("button", "btn-cloud-publish-run"),
    };

    const makeSnapshot = (projectSessionId: string, projectId: string) => ({
      projectSessionId,
      project: {
        projectId,
        name: "Race Test",
        engineId: "three-3d" as const,
        skeletonId: "sand-kite-rescue",
        servingProfile: "standard-static" as const,
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: `/tmp/${projectId}`,
      pointers: { projectId, previewRev: 2, casVersion: 3, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId, syncedCasVersion: 3, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "ready" as const,
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [
        {
          revision: 2,
          parentRevision: 1,
          summary: "Fast tweak",
          sourceRev: "a".repeat(64),
          artifactDigestHex: "b".repeat(64),
          artifactDigestLabel: "bbbbbbbb",
          createdAt: "2026-12-04T00:00:00.000Z",
          verificationTrack: "fast_tweak",
          needsFullShipCheck: true,
        } as never,
      ],
      config: null,
      assetsManifest: null,
      preview: null,
    });

    const state = createWorkbenchState();
    const snapA = makeSnapshot("77777777-7777-4777-8777-777777777777", "proj-a");
    const snapB = makeSnapshot("88888888-8888-4888-8888-888888888888", "proj-b");
    state.project.snapshot = snapA;

    const shipResolvers: Array<(res: { ok: boolean; revision: number; verificationLevel: string; needsFullShipCheck: boolean; reasons?: string[] }) => void> = [];
    const summaryResolvers: Array<(res: unknown) => void> = [];
    const runFullShipVerification = vi.fn(
      () =>
        new Promise<{ ok: boolean; revision: number; verificationLevel: string; needsFullShipCheck: boolean; reasons?: string[] }>((resolve) => {
          shipResolvers.push(resolve);
        }),
    );
    const getShareSummary = vi.fn(
      () =>
        new Promise((resolve) => {
          summaryResolvers.push(resolve);
        }),
    );
    const refreshSnapshot = vi.fn(async () => state.project.snapshot);
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });

    const exporter = createExportPopover({
      dom: dom as never,
      desktop: {
        getShareSummary,
        runFullShipVerification,
        listDeploySecrets: vi.fn(async () => []),
      } as never,
      stage: {
        getAbState: () => null,
        getCurrentPreview: () => ({ projectSessionId: state.project.snapshot!.projectSessionId, revision: 2 }),
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(async () => {}),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isGodotSurfaceVisible: () => false } as never,
      preview: { setStageMoreOpen: vi.fn() } as never,
      projects: { refreshSnapshot, runBackgroundV1Bootstrap: vi.fn() } as never,
      stream: { addNote: vi.fn() } as never,
    });
    exporter.bindEvents();

    // 1. Open popover -> starts getShareSummary, click Run Full Ship Check -> starts runFullShipVerification
    exporter.renderExportPopover();
    const initialBtn = dom.exportShipCheckBanner.querySelector("#btn-run-full-ship-check") as unknown as MockDomNode;
    expect(initialBtn.disabled).toBe(false);
    initialBtn.click();
    expect(runFullShipVerification).toHaveBeenCalledTimes(1);

    // 2. Interleave ANOTHER summary refresh WHILE ship check is in flight!
    // Previously this bumped shared requests.share and permanently stranded fullShipCheckBusy=true!
    exporter.renderExportPopover();
    expect(getShareSummary).toHaveBeenCalledTimes(2);
    const busyBtn = dom.exportShipCheckBanner.querySelector("#btn-run-full-ship-check") as unknown as MockDomNode;
    expect(busyBtn.disabled).toBe(true);

    // Resolve interleaved summary refreshes while ship check is still running
    for (const resolveSummary of summaryResolvers.splice(0)) {
      resolveSummary({
        revision: 2,
        readiness: { readyForInstantShare: true, recommendsFullShipCheck: true, reasonZh: "当前版本经快轨微调生成", status: "fast_track" },
        options: { configuredProviders: [], oneClickCloudReady: false, primary: [] },
      });
    }
    await Promise.resolve();

    // 3. Ship check returns { ok: false, reasons } -> MUST clear busy, show concrete red fail banner, and allow retry!
    shipResolvers.shift()!({
      ok: false,
      revision: 2,
      verificationLevel: "boot_smoke_only",
      needsFullShipCheck: true,
      reasons: ["移动端视口触控未响应", "控制台存在未捕获异常"],
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(dom.exportShipCheckBanner.classList.contains("is-fail")).toBe(true);
    expect(dom.exportShipCheckBanner.textContent).toContain("发布前全量体检未通过 · 点击重试");
    expect(dom.exportShipCheckBanner.textContent).toContain("移动端视口触控未响应；控制台存在未捕获异常");
    const retryBtn = dom.exportShipCheckBanner.querySelector("#btn-run-full-ship-check") as unknown as MockDomNode;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.disabled).toBe(false);

    // 4. Start retry, then switch directly to Project B BEFORE it settles -> finally MUST release busy state!
    retryBtn.click();
    expect(runFullShipVerification).toHaveBeenCalledTimes(2);
    state.project.snapshot = snapB;
    shipResolvers.shift()!({
      ok: true,
      revision: 2,
      verificationLevel: "gameplay_verified",
      needsFullShipCheck: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Rendering Project B's popover MUST have an enabled (non-stranded!) ship-check button!
    exporter.renderExportPopover();
    const projBBtn = dom.exportShipCheckBanner.querySelector("#btn-run-full-ship-check") as unknown as MockDomNode;
    expect(projBBtn).not.toBeNull();
    expect(projBBtn.disabled).toBe(false);
    projBBtn.click();
    expect(runFullShipVerification).toHaveBeenCalledTimes(3);
    shipResolvers.shift()!({
      ok: true,
      revision: 2,
      verificationLevel: "gameplay_verified",
      needsFullShipCheck: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(dom.exportShipCheckBanner.classList.contains("is-pass")).toBe(true);
  });

  it("accumulates enhance_prompt_delta in memory during Creator Mode silentAutoEnhance without rewriting #composer-input or bloating the user chat bubble", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      documentElement: { dataset: {} as Record<string, string> },
      body: { dataset: {} as Record<string, string> },
    });
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });

    const dom = {
      composerInput: makeEl("textarea", "composer-input"),
      btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
      composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
      btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance"),
      btnComposerEffort: makeEl("button", "btn-composer-effort"),
      btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
      btnModeExecute: makeEl("button", "btn-mode-execute", "active"),
      btnModePlan: makeEl("button", "btn-mode-plan"),
      composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
      composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
      composerBox: makeEl("div", "composer-box"),
      turnProgressBanner: makeEl("div", "turn-progress-banner"),
      turnProgressLabel: makeEl("span", "turn-progress-label"),
      btnCancelTurn: makeEl("button", "btn-cancel-turn"),
      btnComposerSend: makeEl("button", "btn-composer-send"),
      btnComposerAttach: makeEl("button", "btn-composer-attach"),
      inpComposerFile: makeEl("input", "inp-composer-file"),
      composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
      composerQueueTitle: makeEl("span", "composer-queue-title"),
      composerQueueList: makeEl("div", "composer-queue-list"),
      btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
      composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
      composerRetryText: makeEl("span", "composer-retry-text"),
      btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
      btnChatCompact: makeEl("button", "btn-chat-compact"),
      btnChatNew: makeEl("button", "btn-chat-new"),
    };
    const state = createWorkbenchState();
    state.project.snapshot = {
      projectSessionId: "99999999-9999-4999-8999-999999999999",
      project: {
        projectId: "proj-silent",
        name: "Cloud Glider",
        engineId: "three-3d",
        skeletonId: "blank",
        servingProfile: "standard-static",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      workspaceDir: "/tmp/cloud-glider",
      pointers: { projectId: "proj-silent", previewRev: null, casVersion: 1, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      syncState: { projectId: "proj-silent", syncedCasVersion: 1, activeAttemptId: null, updatedAt: "2026-12-04T00:00:00.000Z" },
      bootstrapState: "uninitialized",
      busyByOtherProcess: false,
      needsRepair: false,
      activeTurn: null,
      revisions: [],
      config: null,
      assetsManifest: null,
      preview: null,
    };

    const studioEventListeners: Array<(ev: Record<string, unknown>) => void> = [];
    let resolveEnhance!: (value: { originalPrompt: string; enhancedPrompt: string }) => void;
    const enhancePrompt = vi.fn(
      () =>
        new Promise<{ originalPrompt: string; enhancedPrompt: string }>((resolve) => {
          resolveEnhance = resolve;
        }),
    );
    const submitAgentTurn = vi.fn(async () => ({
      attemptId: "att-silent-1",
      committed: true,
      keptRevision: 1,
      revision: { revision: 1, summary: "Cloud glider v1" },
      assistantMessage: "已生成云海滑翔首版",
    }));
    const addNote = vi.fn();
    const showToast = vi.fn();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const uiMode = createUiModeController({ initialMode: "creator", storage: null });

    const turns = createTurnController({
      dom: dom as never,
      uiMode,
      desktop: {
        enhancePrompt,
        submitAgentTurn,
        onStudioEvent: (cb: (ev: Record<string, unknown>) => void) => {
          studioEventListeners.push(cb);
          return () => {};
        },
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null, getBridgeMode: () => "disconnected", getLastProjection: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast,
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(),
      },
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, mountPreviewRevision: vi.fn(async () => ({})) } as never,
      projects: {
        refreshSnapshot: vi.fn(async () => {
          state.project.snapshot!.pointers.previewRev = 1;
          return state.project.snapshot;
        }),
        refreshManagedProjects: vi.fn(async () => {}),
        refreshStorageUsage: vi.fn(async () => {}),
        renderBlankStageBanner: vi.fn(),
      } as never,
      revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
      stream: {
        addNote,
        renderStream: vi.fn(),
        renderLiveStream: vi.fn(),
        expandLiveTimeline: vi.fn(),
        refreshChatHistory: vi.fn(async () => {}),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      tuning: { renderTuningPanel: vi.fn(), syncDraftFromSnapshot: vi.fn(() => ({})), getDirtyPatch: () => ({}) } as never,
    });
    turns.bindEvents();

    const shortIdea = "做一个云海滑翔冒险";
    const verboseSpec =
      "# 导演级云海滑翔冒险规格书\n## 首帧镜头\n阳光穿透云层，滑翔翼俯冲穿梭浮空岛屿。\n## 配色光影\n晴空钴蓝 + 暖金边光。";

    dom.composerInput.value = shortIdea;
    const submitPromise = turns.handleComposerSubmit();
    await Promise.resolve();

    expect(enhancePrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt: shortIdea,
      scope: "first-playable",
    }));
    const reqId = (enhancePrompt.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId;
    expect(showToast).toHaveBeenCalledWith("正在理解你的创意…", 3200);
    expect(dom.turnProgressBanner.classList.contains("open")).toBe(true);
    expect(dom.turnProgressLabel.textContent).toBe("正在理解你的创意…");
    expect(dom.composerEnhanceLabel.textContent).toBe("正在理解你的创意…");

    // Stream verbose director spec deltas while silentAutoEnhance is active
    for (const chunk of ["# 导演级云海滑翔冒险规格书\n", "## 首帧镜头\n阳光穿透云层，滑翔翼俯冲穿梭浮空岛屿。"]) {
      for (const cb of studioEventListeners) {
        cb({
          seq: 1,
          projectId: "proj-silent",
          projectSessionId: "99999999-9999-4999-8999-999999999999",
          timestamp: new Date().toISOString(),
          event: { type: "enhance_prompt_delta", requestId: reqId, delta: chunk, totalChars: chunk.length },
        });
      }
      // #composer-input MUST NOT be overwritten with verbose spec deltas in Creator Mode!
      expect(dom.composerInput.value).toBe(shortIdea);
    }

    resolveEnhance({ originalPrompt: shortIdea, enhancedPrompt: verboseSpec });
    await submitPromise;

    // Backend receives the enhanced director spec, while visible user chat bubble stays clean & concise
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: verboseSpec, originalPrompt: shortIdea }),
    );
    expect(addNote).toHaveBeenCalledWith("user", shortIdea, expect.any(Object));
    expect(addNote).not.toHaveBeenCalledWith("user", verboseSpec, expect.anything());
    expect(dom.composerInput.value).toBe("");
    expect(dom.turnProgressBanner.classList.contains("open")).toBe(false);
    expect(dom.btnComposerSend.disabled).toBe(false);
  });

  it("supports acp-cli / antigravity-cli readiness, fallback catalog, and welcome onboarding pill", () => {
    const agSettings: AiSettings = {
      activeEngine: "acp-cli",
      byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
      codex: { enabled: false, imageGenerationEnabled: false, webSearchMode: "cached", projectPermissions: {} },
      acp: {
        activeAgentId: "antigravity",
        agents: {
          antigravity: { enabled: false, permissionMode: "accept-edits", sandbox: true },
        },
      },
    };
    expect(isAiReadyForSettings(agSettings, [])).toBe(false);
    const enabledAg: AiSettings = {
      ...agSettings,
      acp: {
        activeAgentId: "antigravity",
        agents: {
          antigravity: { enabled: true, modelId: "gemini-4-neon", permissionMode: "accept-edits", sandbox: true },
        },
      },
    };
    expect(isAiReadyForSettings(enabledAg, [])).toBe(true);
    expect(BUILTIN_PROVIDER_IDS).toContain("antigravity-cli");

    const caps = buildFallbackMediaCapabilities(enabledAg, [], null, null, {
      agentId: "antigravity",
      displayName: "Antigravity CLI",
      found: true,
      binaryPath: "/opt/homebrew/bin/agy",
      realPath: "/opt/homebrew/bin/agy",
      source: "path",
      version: "1.5.24",
      compatible: true,
      signedIn: true,
      authStatus: "signed-in",
      tierName: "Google AI Ultra",
      supportsHttpMcp: true,
      supportsFork: true,
      supportsImages: true,
      models: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "high", "xhigh"] }],
      modes: ["accept-edits"],
      diagnostic: null,
      checkedAt: "2026-12-05T00:00:00.000Z",
    });
    const agProvider = caps.providers.find((p) => p.id === "antigravity-cli");
    expect(agProvider).toMatchObject({
      id: "antigravity-cli",
      kind: "local-cli",
      connected: true,
      enabled: true,
      capabilities: ["llm"],
    });
    expect(agProvider?.statusHint).toContain("1.5.24");
  });

  it("matches sfxModels, musicModels, and model3dModels in filterProvidersCatalog search queries", () => {
    const caps = buildFallbackMediaCapabilities(
      {
        activeEngine: "pi-byok",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: { enabled: false, imageGenerationEnabled: false, webSearchMode: "cached", projectPermissions: {} },
      },
      ["elevenlabs", "voxa3d"],
      null,
      null,
      null,
    );
    const sfxHit = filterProvidersCatalog(caps.providers, { filter: "all", query: "eleven_text_to_sound_v3" });
    expect([...sfxHit.connected, ...sfxHit.available].some((p) => p.id === "elevenlabs")).toBe(true);
    const musicHit = filterProvidersCatalog(caps.providers, { filter: "all", query: "music_v2_5" });
    expect([...musicHit.connected, ...musicHit.available].some((p) => p.id === "elevenlabs")).toBe(true);
    const model3dHit = filterProvidersCatalog(caps.providers, { filter: "all", query: "lowpoly_textured" });
    expect([...model3dHit.connected, ...model3dHit.available].some((p) => p.id === "voxa3d")).toBe(true);
  });

  it("tracks agent_wait_state without mutating lastActivityAtMs and offers resume for cancelled drafts", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      documentElement: { dataset: {} as Record<string, string> },
      body: { dataset: {} as Record<string, string> },
    });
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });

    try {
      const dom = {
        composerInput: makeEl("textarea", "composer-input"),
        btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
        composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
        btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance"),
        btnComposerEffort: makeEl("button", "btn-composer-effort"),
        btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
        chkNewProjAutoEnhance: makeEl("input", "chk-new-proj-auto-enhance"),
        btnModeExecute: makeEl("button", "btn-mode-execute", "active"),
        btnModePlan: makeEl("button", "btn-mode-plan"),
        composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
        composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
        composerBox: makeEl("div", "composer-box"),
        turnProgressBanner: makeEl("div", "turn-progress-banner"),
        turnProgressLabel: makeEl("span", "turn-progress-label"),
        btnCancelTurn: makeEl("button", "btn-cancel-turn"),
        btnComposerSend: makeEl("button", "btn-composer-send"),
        btnComposerAttach: makeEl("button", "btn-composer-attach"),
        inpComposerFile: makeEl("input", "inp-composer-file"),
        composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
        composerQueueTitle: makeEl("span", "composer-queue-title"),
        composerQueueList: makeEl("div", "composer-queue-list"),
        btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
        composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
        composerRetryText: makeEl("span", "composer-retry-text"),
        btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
        btnChatCompact: makeEl("button", "btn-chat-compact"),
        btnChatNew: makeEl("button", "btn-chat-new"),
      };
      const state = createWorkbenchState();
      const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      state.project.snapshot = {
        projectSessionId: sessionId,
        project: {
          projectId: "proj-wait-resume",
          name: "Wait Resume Demo",
          engineId: "three-3d",
          skeletonId: "blank",
          servingProfile: "standard-static",
          createdAt: "2026-12-05T00:00:00.000Z",
        },
        workspaceDir: "/tmp/wait-resume",
        pointers: {
          projectId: "proj-wait-resume",
          previewRev: 1,
          casVersion: 2,
          workerEpoch: 1,
          publishedRev: null,
          publishedDigestLabel: null,
          updatedAt: "2026-12-05T00:00:00.000Z",
        },
        syncState: {
          projectId: "proj-wait-resume",
          syncedCasVersion: 2,
          activeAttemptId: null,
          updatedAt: "2026-12-05T00:00:00.000Z",
        },
        bootstrapState: "ready",
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
        revisions: [],
        config: null,
        assetsManifest: null,
        preview: null,
      };
      const studioListeners: Array<(ev: Record<string, unknown>) => void> = [];
      const candidateRev = "c".repeat(64);
      const baseRev = "a".repeat(64);
      let resolveTurn!: (v: unknown) => void;
      const submitAgentTurn = vi.fn(() => new Promise((resolve) => { resolveTurn = resolve; }));
      const addNote = vi.fn();
      const renderLiveStream = vi.fn();
      const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
      const uiMode = createUiModeController({ initialMode: "creator", storage: null });

      const turns = createTurnController({
        dom: dom as never,
        uiMode,
        desktop: {
          submitAgentTurn,
          onStudioEvent: (cb: (ev: Record<string, unknown>) => void) => {
            studioListeners.push(cb);
            return () => {};
          },
        } as never,
        stage: { getAbState: () => null, getCurrentPreview: () => null, getBridgeMode: () => "disconnected", getLastProjection: () => null } as never,
        shell: {
          isAnyWriteRunning: () => state.turn.isMutatingTurn,
          showToast: vi.fn(),
          updateStatusChrome: vi.fn(),
          isCurrentWorkspaceRevision: () => true,
          setActiveTab: vi.fn(),
          isSyncPendingSnapshot: () => false,
          copyTextWithToast: vi.fn(),
          writeClipboardText: vi.fn(),
        },
        state,
        settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
        skills: { closeSkillMentionPopover: vi.fn() } as never,
        assets: { renderAssetsPanel: vi.fn() } as never,
        preview: { hasUsableStageBox: () => false, mountPreviewRevision: vi.fn(async () => ({})), stopDraftPreview: vi.fn(async () => {}) } as never,
        projects: {
          refreshSnapshot: vi.fn(async () => state.project.snapshot),
          refreshManagedProjects: vi.fn(async () => {}),
          refreshStorageUsage: vi.fn(async () => {}),
          renderBlankStageBanner: vi.fn(),
        } as never,
        revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
        stream: {
          addNote,
          renderStream: vi.fn(),
          renderLiveStream,
          expandLiveTimeline: vi.fn(),
          refreshChatHistory: vi.fn(async () => {}),
          getCurrentAiErrorContext: () => ({}),
        } as never,
        tuning: { renderTuningPanel: vi.fn(), syncDraftFromSnapshot: vi.fn(() => ({})), getDirtyPatch: () => ({}) } as never,
      });
      turns.bindEvents();

      const runPromise = turns.runAiAgentTurn("增加战术掩体与换弹动画");
      await Promise.resolve();
      const activeTurnToken = state.turn.activeTurnToken!;
      const emitEv = (event: Record<string, unknown>, overrideToken?: string) => {
        for (const cb of studioListeners) {
          cb({
            seq: 1,
            projectId: "proj-wait-resume",
            projectSessionId: sessionId,
            turnToken: overrideToken ?? activeTurnToken,
            timestamp: new Date().toISOString(),
            event,
          });
        }
      };

      emitEv({ type: "turn_started", commandId: "cmd-1", attemptId: "att-1", baseRevision: 1 });
      state.turn.lastActivityAtMs = 123_456;
      const stepCountBefore = state.turn.liveTimeline.length;

      // Stale attemptId or mismatched turnToken must be ignored
      emitEv({ type: "agent_wait_state", attemptId: "att-other", state: "quiet", phase: "provider", silentForMs: 20_000 });
      expect(state.turn.liveWaitState).toBeNull();
      emitEv({ type: "agent_wait_state", attemptId: "att-1", state: "quiet", phase: "provider", silentForMs: 20_000 }, "other-token");
      expect(state.turn.liveWaitState).toBeNull();

      // Matching quiet -> extended updates liveWaitState without mutating lastActivityAtMs or timeline steps
      emitEv({ type: "agent_wait_state", attemptId: "att-1", state: "quiet", phase: "provider", silentForMs: 20_000 });
      expect(state.turn.lastActivityAtMs).toBe(123_456);
      expect(state.turn.liveTimeline.length).toBe(stepCountBefore);
      expect(state.turn.liveWaitState).toEqual({ state: "quiet", phase: "provider", silentForMs: 20_000 });
      expect(renderLiveStream).toHaveBeenCalledWith("wait");

      emitEv({ type: "agent_wait_state", attemptId: "att-1", state: "extended", phase: "tool", silentForMs: 150_000 });
      expect(state.turn.lastActivityAtMs).toBe(123_456);
      expect(state.turn.liveWaitState).toEqual({ state: "extended", phase: "tool", silentForMs: 150_000 });

      // Real delta clears liveWaitState immediately
      emitEv({ type: "assistant_delta", attemptId: "att-1", text: "继续写入" });
      expect(state.turn.liveWaitState).toBeNull();

      // Settling as cancelled with a sealed resumableCandidate offers 「继续上次进度」
      resolveTurn({
        attemptId: "att-1",
        committed: false,
        keptRevision: 1,
        errorCode: "CANCELLED",
        errorMessage: "Turn was cancelled",
        resumableCandidate: {
          attemptId: "att-1",
          baseRevision: 1,
          baseCasVersion: 2,
          baseSourceRev: baseRev,
          candidateSourceRev: candidateRev,
        },
      });
      await runPromise;

      const resumeNote = addNote.mock.calls.find(
        (call) => call[0] === "agent" && (call[2] as { actionLabel?: string } | undefined)?.actionLabel === "继续上次进度",
      );
      expect(resumeNote).toBeTruthy();
      const onResume = (resumeNote![2] as { onAction: () => void }).onAction;
      onResume();
      await Promise.resolve();
      expect(submitAgentTurn).toHaveBeenCalledTimes(2);
      expect((submitAgentTurn.mock.calls[1] as unknown as [Record<string, unknown>])[0]).toMatchObject({
        resumeFromCandidateSourceRev: candidateRev,
        resumeCandidateBaseline: {
          attemptId: "att-1",
          baseRevision: 1,
          baseCasVersion: 2,
          baseSourceRev: baseRev,
        },
      });
      resolveTurn({ attemptId: "att-2", committed: false, keptRevision: 1, errorCode: "CANCELLED" });
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("distinguishes legacy non-CreatorSession bridges from partial/active CreatorSession fail-closed post-commit handoff", async () => {
    const byId = new Map<string, MockDomNode>();
    const makeEl = (tag: string, id: string, initialClass = "") => {
      const node = new MockDomNode(tag, id);
      if (initialClass) node.className = initialClass;
      byId.set(id, node);
      return node;
    };
    vi.stubGlobal("document", {
      createElement: (tag: string) => new MockDomNode(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      documentElement: { dataset: {} as Record<string, string> },
      body: { dataset: {} as Record<string, string> },
      activeElement: null,
      pointerLockElement: null,
    });
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });

    try {
      const makeScenario = async (mode: "legacy" | "partial_ipc" | "active_reopen_failed") => {
        const dom = {
          composerInput: makeEl("textarea", "composer-input"),
          btnComposerEnhance: makeEl("button", "btn-composer-enhance"),
          composerEnhanceLabel: makeEl("span", "composer-enhance-label"),
          btnComposerAutoEnhance: makeEl("button", "btn-composer-auto-enhance"),
          btnComposerEffort: makeEl("button", "btn-composer-effort"),
          btnComposerEnhanceUndo: makeEl("button", "btn-composer-enhance-undo", "hidden"),
          chkNewProjAutoEnhance: makeEl("input", "chk-new-proj-auto-enhance"),
          btnModeExecute: makeEl("button", "btn-mode-execute", "active"),
          btnModePlan: makeEl("button", "btn-mode-plan"),
          composerPlanBanner: makeEl("div", "composer-plan-banner", "hidden"),
          composerAttachmentsRow: makeEl("div", "composer-attachments-row", "hidden"),
          composerBox: makeEl("div", "composer-box"),
          turnProgressBanner: makeEl("div", "turn-progress-banner"),
          turnProgressLabel: makeEl("span", "turn-progress-label"),
          btnCancelTurn: makeEl("button", "btn-cancel-turn"),
          btnComposerSend: makeEl("button", "btn-composer-send"),
          btnComposerAttach: makeEl("button", "btn-composer-attach"),
          inpComposerFile: makeEl("input", "inp-composer-file"),
          composerQueueBar: makeEl("div", "composer-queue-bar", "hidden"),
          composerQueueTitle: makeEl("span", "composer-queue-title"),
          composerQueueList: makeEl("div", "composer-queue-list"),
          btnClearPromptQueue: makeEl("button", "btn-clear-prompt-queue"),
          composerRetryBanner: makeEl("div", "composer-retry-banner", "hidden"),
          composerRetryText: makeEl("span", "composer-retry-text"),
          btnCancelAutoRetry: makeEl("button", "btn-cancel-auto-retry"),
          btnChatCompact: makeEl("button", "btn-chat-compact"),
          btnChatNew: makeEl("button", "btn-chat-new"),
          stageFrame: makeEl("iframe", "stage-frame"),
        };
        const state = createWorkbenchState();
        const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const specs = [
          { key: "runSpeed", label: "屋檐奔跑速度", type: "number" as const, category: "feel" as const, min: 100, max: 300, step: 5, defaultValue: 160 },
          { key: "jumpVelocity", label: "起跳初速度", type: "number" as const, category: "feel" as const, min: 200, max: 500, step: 10, defaultValue: 300 },
        ];
        state.project.snapshot = {
          projectSessionId: sessionId,
          project: {
            projectId: "proj-handoff-modes",
            name: "Handoff Modes",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            servingProfile: "standard-static",
            createdAt: "2026-12-09T00:00:00.000Z",
          },
          workspaceDir: "/tmp/handoff-modes",
          pointers: {
            projectId: "proj-handoff-modes",
            previewRev: 1,
            casVersion: 1,
            workerEpoch: 1,
            publishedRev: null,
            publishedDigestLabel: null,
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
          syncState: {
            projectId: "proj-handoff-modes",
            syncedCasVersion: 1,
            activeAttemptId: null,
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
          bootstrapState: "ready",
          busyByOtherProcess: false,
          needsRepair: false,
          activeTurn: null,
          revisions: [],
          config: { schemaVersion: 1, specs, values: { runSpeed: 160, jumpVelocity: 300 } },
          assetsManifest: null,
          preview: null,
        };
        state.tuning.draftValues = { runSpeed: 210, jumpVelocity: 350 };
        state.tuning.dirtyKeys = new Set(["runSpeed", "jumpVelocity"]);

        const nextSnapshot = {
          ...state.project.snapshot,
          pointers: { ...state.project.snapshot.pointers, previewRev: 2, casVersion: 2 },
          syncState: { ...state.project.snapshot.syncState, syncedCasVersion: 2 },
          config: { schemaVersion: 1 as const, specs: [specs[0]!], values: { runSpeed: 175 } },
        };
        const addNote = vi.fn();
        const syncDraftFromSnapshot = vi.fn((draft: Record<string, number | boolean> = {}) => {
          state.tuning.draftValues = { ...nextSnapshot.config.values };
          state.tuning.dirtyKeys.clear();
          const unapplied: Record<string, number | boolean> = {};
          for (const [k, v] of Object.entries(draft)) {
            if (k === "runSpeed") {
              state.tuning.draftValues[k] = v;
              state.tuning.dirtyKeys.add(k);
            } else {
              unapplied[k] = v;
            }
          }
          return unapplied;
        });
        const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
        const uiMode = createUiModeController({ initialMode: "creator", storage: null });
        const degradedSnap = {
          projectId: "proj-handoff-modes",
          projectSessionId: sessionId,
          projectSessionEpoch: 2,
          documentRevision: 0,
          activeRuntimeRevision: 0,
          lastStageAckRevision: 0,
          dirty: false,
          canUndo: false,
          canRedo: false,
          undoCount: 0,
          redoCount: 0,
          lastCheckpointId: null,
          documentView: {
            schemaVersion: 1,
            projectId: "proj-handoff-modes",
            engineId: "phaser-2d",
            documentRevision: 0,
            specs: [specs[0]!],
            values: { runSpeed: 175 },
            entities: [],
            assetSlots: [],
          },
          postCommitHandoff: {
            status: "reopen_failed" as const,
            committedRevision: 2,
            replayedParamKeys: [],
            replayedStepCount: 0,
            conflicts: [],
            reason: "session reopen failed",
            recordedAt: "2026-12-09T00:00:00.000Z",
          },
        };

        const desktop: Record<string, unknown> = {
          submitAgentTurn: vi.fn(async () => ({
            attemptId: "att-handoff",
            committed: true,
            revision: { revision: 2, summary: "Updated gameplay" },
          })),
          onStudioEvent: () => () => {},
          ...(mode === "partial_ipc" ? { getCreatorSessionState: vi.fn() } : {}),
          ...(mode === "active_reopen_failed"
            ? { getCreatorSessionState: vi.fn(async () => degradedSnap), dispatchEditCommand: vi.fn() }
            : {}),
        };
        const creatorSession =
          mode === "active_reopen_failed"
            ? {
                isSupported: () => true,
                syncFromProject: vi.fn(async () => degradedSnap),
                getLastSyncError: () => null,
                getDirtyParamPatch: () => ({}),
              }
            : { isSupported: () => false };

        const turns = createTurnController({
          dom: dom as never,
          uiMode,
          desktop: desktop as never,
          creatorSession: creatorSession as never,
          stage: { getAbState: () => null, getCurrentPreview: () => null, getBridgeMode: () => "disconnected", getLastProjection: () => ({ phase: "playing" }) } as never,
          shell: {
            isAnyWriteRunning: () => state.turn.isMutatingTurn,
            showToast: vi.fn(),
            updateStatusChrome: vi.fn(),
            isCurrentWorkspaceRevision: () => true,
            setActiveTab: vi.fn(),
            isSyncPendingSnapshot: () => false,
            copyTextWithToast: vi.fn(),
            writeClipboardText: vi.fn(),
          },
          state,
          settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
          skills: { closeSkillMentionPopover: vi.fn() } as never,
          assets: { renderAssetsPanel: vi.fn() } as never,
          preview: {
            hasUsableStageBox: () => false,
            mountPreviewRevision: vi.fn(async () => ({})),
            stopDraftPreview: vi.fn(async () => {}),
            isAnnotatorOpen: () => false,
            isStageRecording: () => false,
            isPickModeActive: () => false,
          } as never,
          projects: {
            refreshSnapshot: vi.fn(async () => {
              state.project.snapshot = nextSnapshot;
              return nextSnapshot;
            }),
            refreshManagedProjects: vi.fn(async () => {}),
            refreshStorageUsage: vi.fn(async () => {}),
            renderBlankStageBanner: vi.fn(),
          } as never,
          revisions: { renderVersionPopover: vi.fn(), loadRevisionDiff: vi.fn(async () => {}), resetDiffComparison: vi.fn() } as never,
          stream: {
            addNote,
            renderStream: vi.fn(),
            renderLiveStream: vi.fn(),
            expandLiveTimeline: vi.fn(),
            refreshChatHistory: vi.fn(async () => {}),
            getCurrentAiErrorContext: () => ({}),
          } as never,
          tuning: {
            renderTuningPanel: vi.fn(),
            syncDraftFromSnapshot,
            getDirtyPatch: () => ({ runSpeed: 210, jumpVelocity: 350 }),
          } as never,
        });

        await turns.runAiAgentTurn("更新画面");
        const agentNote = addNote.mock.calls.find((call) => call[0] === "agent");
        const subtext = (agentNote?.[2] as { subtext?: string } | undefined)?.subtext ?? "";
        return { state, subtext, syncDraftFromSnapshot };
      };

      const legacy = await makeScenario("legacy");
      expect(legacy.syncDraftFromSnapshot).toHaveBeenCalledWith({ runSpeed: 210, jumpVelocity: 350 });
      expect(legacy.state.tuning.draftValues.runSpeed).toBe(210);
      expect(legacy.state.stage.aiRevisionDraft).toEqual({ revision: 2, unapplied: { jumpVelocity: 350 } });
      expect(legacy.subtext).toContain("已保留滑条草稿");
      expect(legacy.subtext).toContain("起跳初速度 350");

      const partial = await makeScenario("partial_ipc");
      expect(partial.syncDraftFromSnapshot).toHaveBeenCalledWith();
      expect(partial.state.tuning.draftValues.runSpeed).toBe(175);
      expect(partial.state.stage.aiRevisionDraft).toEqual({ revision: 2, unapplied: { runSpeed: 210, jumpVelocity: 350 } });
      expect(partial.subtext).toContain("当前编辑器无法验证草稿迁移");
      expect(partial.subtext).not.toContain("已保留滑条草稿");

      const activeFailed = await makeScenario("active_reopen_failed");
      expect(activeFailed.syncDraftFromSnapshot).toHaveBeenCalledWith({});
      expect(activeFailed.state.tuning.draftValues.runSpeed).toBe(175);
      expect(activeFailed.subtext).toContain("未能恢复");
      expect(activeFailed.subtext).not.toContain("已保留滑条草稿");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("Round 3 Lane B: real PreviewBridgeClient MessageChannel + CreatorSessionClient + TurnController handles point-to-edit, zero-attachment path, prebuilt/candidate/project-switch invalidation, and queued Agent fallback", async () => {
    const validNonce = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7";
    const expectedOrigin = "http://127.0.0.1:45699";
    const pngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const bridge = new PreviewBridgeClient();
    const digest = "c".repeat(64);
    let docRev = 0;
    let appliedRev = 0;
    let stageTick = 120;
    let gearTwoX = 0.62;
    let broadcastBeforeFrame: { tick: number; gearTwoX: number } | null = null;
    let entityColors: Record<string, string> = { "gear-1": "#d4a24c", "gear-2": "#94a3b8" };
    let bridgePort: MessagePort | undefined;

    const makeObjects = (gearTwoPosition = gearTwoX) => [
      {
        objectId: "gear-1",
        sceneId: "workshop",
        label: "一号齿轮",
        kind: "mechanism",
        screenBounds: { x: 0.2, y: 0.35, w: 0.16, h: 0.22 },
        editableProps: [
          { key: "color", label: "颜色", group: "material" as const, type: "color" as const, defaultValue: "#d4a24c", applyPolicy: "live" as const },
        ],
        props: { color: entityColors["gear-1"]! },
      },
      {
        objectId: "gear-2",
        sceneId: "workshop",
        label: "二号齿轮",
        kind: "mechanism",
        screenBounds: { x: gearTwoPosition, y: 0.35, w: 0.16, h: 0.22 },
        editableProps: [
          { key: "color", label: "颜色", group: "material" as const, type: "color" as const, defaultValue: "#94a3b8", applyPolicy: "live" as const },
        ],
        props: { color: entityColors["gear-2"]! },
      },
    ];

    const fakeIframeWindow = {
      postMessage(data: Record<string, unknown>, targetOrigin: string, transfer?: MessagePort[]) {
        if (targetOrigin !== expectedOrigin || data.type !== "pm:bridge:connect" || data.nonce !== validNonce || !transfer?.[0]) return;
        const port = transfer[0];
        bridgePort = port;
        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>;
          if (msg.type === "pm:bridge:point_edit_frame") {
            const frame = {
              protocolVersion: 1,
              sceneId: "workshop",
              seed: 42,
              phase: "playing",
              tick: stageTick,
              score: 0,
              ringsPassed: 0,
              totalRings: 0,
              hull: 100,
              maxHull: 100,
              boostCharge: 1,
              selectedObjectId: null,
              appliedRevision: appliedRev,
              viewport: { cssWidth: 960, cssHeight: 540, dpr: 2, contentRect: { x: 0, y: 0, width: 960, height: 540 } },
              objects: makeObjects(),
            };
            if (broadcastBeforeFrame) {
              port.postMessage({
                ...frame,
                type: "pm:bridge:projection",
                tick: broadcastBeforeFrame.tick,
                viewport: { cssWidth: 960, cssHeight: 540, dpr: 2 },
                objects: makeObjects(broadcastBeforeFrame.gearTwoX),
              });
              broadcastBeforeFrame = null;
            }
            port.postMessage({ ...frame, type: "pm:bridge:point_edit_frame", reqId: msg.reqId });
          } else if (msg.type === "pm:bridge:pick") {
            const normX = Number(msg.normX);
            const normY = Number(msg.normY);
            const expectedFrame = msg.expectedFrame as { tick?: number } | undefined;
            const hit =
              expectedFrame?.tick !== undefined && expectedFrame.tick !== stageTick
                ? null
                : makeObjects().find(
                    (o) =>
                      normX >= o.screenBounds.x &&
                      normX <= o.screenBounds.x + o.screenBounds.w &&
                      normY >= o.screenBounds.y &&
                      normY <= o.screenBounds.y + o.screenBounds.h,
                  ) ?? null;
            port.postMessage({
              type: "pm:bridge:picked",
              reqId: msg.reqId,
              normX,
              normY,
              frame: { sceneId: "workshop", seed: 42, tick: stageTick, phase: "playing", appliedRevision: appliedRev },
              object: hit,
            });
          } else if (msg.type === "pm:bridge:patch_object") {
            const objectId = String(msg.objectId);
            const patch = (msg.patch ?? {}) as Record<string, string>;
            if (typeof patch.color === "string") entityColors[objectId] = patch.color;
            appliedRev = Number(msg.documentRevision ?? appliedRev);
            port.postMessage({
              type: "pm:bridge:object_patched",
              reqId: msg.reqId,
              ok: true,
              objectId,
              appliedKeys: Object.keys(patch),
              rejectedKeys: [],
              props: patch,
              appliedRevision: appliedRev,
              applyPolicy: "live",
              ack: {
                ok: true,
                operationId: msg.operationId,
                appliedRevision: appliedRev,
                entityId: objectId,
                appliedProps: patch,
                applyPolicy: "live",
              },
            });
          }
        };
        port.start();
        port.postMessage({
          type: "pm:bridge:ready",
          protocolVersion: 1,
          nonce: validNonce,
          pointEditFrame: true,
          sceneId: "workshop",
          seed: 42,
          phase: "playing",
        });
      },
    } as unknown as Window;

    const connected = await bridge.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 1000,
    });
    expect(connected.mode).toBe("connected");

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", { createElement: () => new MockDomNode("div") });

    try {
      const domNodes = new Map<string, MockDomNode>();
      const dom = new Proxy({}, {
        get(_target, key: string) {
          if (!domNodes.has(key)) domNodes.set(key, new MockDomNode("div"));
          return domNodes.get(key);
        },
      }) as Record<string, MockDomNode>;
      const state = createWorkbenchState();
      let currentPreview: PreviewSessionInfo = {
        projectSessionId: "sess-real-bridge",
        baseUrl: `${expectedOrigin}/`,
        origin: expectedOrigin,
        revision: 1,
        isPrebuiltSample: false,
        artifactDigestHex: digest,
        artifactDigestLabel: "cccccccc",
        bridgeNonce: validNonce,
        frameAncestorsOrigin: "http://127.0.0.1",
        seed: 42,
        sceneId: "workshop",
      };
      state.project.snapshot = {
        projectSessionId: "sess-real-bridge",
        project: { projectId: "proj-rb", name: "RealBridge", engineId: "three-3d", skeletonId: "clockwork-puzzle-pilot" },
        pointers: { previewRev: 1, casVersion: 1 },
        revisions: [{ revision: 1, artifactDigestHex: digest }],
      } as NonNullable<typeof state.project.snapshot>;

      const makeSessionSnap = () => ({
        projectId: "proj-rb",
        projectSessionId: "sess-real-bridge",
        projectSessionEpoch: 2,
        documentRevision: docRev,
        activeRuntimeRevision: appliedRev,
        lastStageAckRevision: appliedRev,
        dirty: docRev > 0,
        canUndo: docRev > 0,
        canRedo: false,
        undoCount: docRev,
        redoCount: 0,
        lastCheckpointId: null,
        documentView: {
          schemaVersion: 1 as const,
          projectId: "proj-rb",
          engineId: "three-3d",
          documentRevision: docRev,
          specs: [],
          values: {},
          assetSlots: [],
          entities: makeObjects().map((o) => ({
            entityId: o.objectId,
            sceneId: o.sceneId,
            label: o.label,
            kind: o.kind,
            tuningKeys: [],
            assetSlotId: null,
            editableProps: o.editableProps,
            props: o.props,
          })),
        },
      });

      const submitAgentTurn = vi.fn(async () => ({ workspaceConflict: true }));
      const dispatchEditCommand = vi.fn(async ({ command }) => {
        docRev += 1;
        if ("entityId" in command.target && typeof command.patch.color === "string") {
          entityColors[command.target.entityId] = command.patch.color;
        }
        return {
          result: {
            status: "accepted" as const,
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "object_prop" as const,
            documentRevision: docRev,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: makeSessionSnap(),
        };
      });
      const desktop = {
        getCreatorSessionState: vi.fn(async () => makeSessionSnap()),
        dispatchEditCommand,
        ackStageRevision: vi.fn(async (req) => ({
          accepted: true,
          ack: { ok: req.ok, operationId: req.operationId, appliedRevision: req.appliedRevision, entityId: req.entityId, appliedProps: req.appliedProps ?? {}, applyPolicy: "live" as const },
          snapshot: makeSessionSnap(),
        })),
        resolveDeclaredNaturalLanguageEdit: vi.fn(async ({ text, selectedEntityId }: { text: string; selectedEntityId?: string | null }) => {
          if (text.includes("蓝色") || text.includes("blue")) {
            return {
              kind: "edit_command" as const,
              command: {
                operationId: `op-rb-${docRev + 1}`,
                projectSessionEpoch: 2,
                expectedDocumentRevision: docRev,
                target: { kind: "material" as const, entityId: selectedEntityId ?? "gear-1" },
                patch: { color: "#3b82f6" },
                applyPolicy: "live" as const,
                source: "chat" as const,
              },
              summary: "已更新颜色为蓝色",
              matchedField: `${selectedEntityId ?? "gear-1"}.color`,
              confidence: "exact" as const,
              usedRemoteModel: false as const,
            };
          }
          return { kind: "not_declared" as const, reason: "unsupported", impactScope: "unknown" as const, suggestedPath: "coding_agent" as const };
        }),
        submitAgentTurn,
      } as unknown as Parameters<typeof createTurnController>[0]["desktop"];

      let mountGeneration = 5;
      let busy = false;
      const stage = {
        bridge,
        getCurrentPreview: () => currentPreview,
        getMountGeneration: () => mountGeneration,
        getBridgeMode: () => bridge.getMode(),
        getAbState: () => null,
        isCandidatePreview: () => Boolean(currentPreview.isDraft || currentPreview.candidateId),
      } as unknown as SingleStageController;

      const creatorSession = new CreatorSessionClient({
        desktop,
        stage,
        getProjectSnapshot: () => state.project.snapshot,
      });
      await creatorSession.syncFromProject(state.project.snapshot);

      const notes: Array<{ role: string; text: string }> = [];
      const showToast = vi.fn();
      const turns = createTurnController({
        dom: dom as never,
        desktop,
        creatorSession,
        stage,
        state,
        shell: {
          isAnyWriteRunning: () => busy,
          isSyncPendingSnapshot: () => false,
          isCurrentWorkspaceRevision: () => true,
          showToast,
          updateStatusChrome: vi.fn(),
        } as never,
        settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
        skills: { closeSkillMentionPopover: vi.fn() } as never,
        assets: { renderAssetsPanel: vi.fn() } as never,
        tuning: { renderTuningPanel: vi.fn() } as never,
        preview: { hasUsableStageBox: () => true, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
        projects: { refreshSnapshot: vi.fn(async () => state.project.snapshot) } as never,
        revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
        stream: {
          expandLiveTimeline: vi.fn(),
          renderStream: vi.fn(),
          addNote: (role: string, text: string) => notes.push({ role, text }),
          getCurrentAiErrorContext: () => ({}),
        } as never,
      });

      async function attachGearTwo() {
        const captureStartedAtMs = performance.now();
        const frame = await bridge.readPointEditFrame();
        if (!frame) throw new Error("Missing point-edit frame");
        const point = { x: 0.7, y: 0.45 };
        const picked = await bridge.pick(point.x, point.y, {
          sceneId: frame.sceneId,
          seed: frame.seed,
          tick: frame.tick,
          phase: frame.phase,
          ...(frame.appliedRevision !== undefined ? { appliedRevision: frame.appliedRevision } : {}),
        });
        expect(picked?.objectId).toBe("gear-2");
        const stableObjectRef = { sceneId: "workshop", objectId: "gear-2", kind: "mechanism", label: "二号齿轮", screenBounds: picked!.screenBounds };
        const verifiedEntityBinding = buildVerifiedPointEditEntityBinding({
          hit: picked,
          stableObjectRef,
          projectSessionId: currentPreview.projectSessionId,
          preview: currentPreview,
          mountGeneration,
          coordSpace: "game-content",
          normalizedPoint: point,
          projection: frame,
        })!;

        expect(
          turns.attachPointEditSample({
            captureStartedAtMs,
            croppedPngDataUrl: pngDataUrl,
            sample: {
              projectSessionId: currentPreview.projectSessionId,
              mountGeneration,
              revision: 1,
              artifactDigestHex: digest,
              sceneId: frame.sceneId,
              seed: frame.seed,
              snapshotTick: frame.tick,
              phase: frame.phase,
              ...(frame.appliedRevision !== undefined ? { appliedRevision: frame.appliedRevision } : {}),
              coordSpace: "game-content",
              interactionKind: "point",
              viewportCss: { width: 960, height: 540, dpr: 2, pageZoom: 1 },
              imagePx: { width: 1920, height: 1080 },
              normalizedRect: { x: 0.66, y: 0.41, w: 0.08, h: 0.08 },
              normalizedPoint: point,
              selectedObject: { stableObjectId: "gear-2", label: "二号齿轮", kind: "mechanism", sceneId: "workshop" },
            },
            stableObjectRef,
            verifiedEntityBinding,
          }),
        ).toEqual({ ok: true });

        return frame;
      }

      try {
        // 1. An earlier broadcast and a newer exact frame both confirm the stationary target.
        expect((await attachGearTwo()).appliedRevision).toBe(0);
        stageTick = 145;
        broadcastBeforeFrame = { tick: 144, gearTwoX };
        dom.composerInput!.value = "把这个改成蓝色";
        await turns.handleComposerSubmit();
        expect(entityColors["gear-2"]).toBe("#3b82f6");
        expect(entityColors["gear-1"]).toBe("#d4a24c");
        expect(notes.at(-1)?.text).toContain("舞台已更新");
        expect(submitAgentTurn).not.toHaveBeenCalled();

        // 2. Existing zero-attachment path stays intact and uses real MessageChannel ACK
        dom.composerInput!.value = "把一号齿轮改成蓝色";
        await turns.handleComposerSubmit();
        expect(entityColors["gear-1"]).toBe("#3b82f6");
        expect(notes.at(-1)?.text).toContain("舞台已更新");

        // 3. Prebuilt sample preview invalidates point-edit cleanly with zero writes
        dispatchEditCommand.mockClear();
        await attachGearTwo();
        const committedPreview = currentPreview;
        const committedProject = state.project.snapshot!;
        for (const change of [
          () => { currentPreview = { ...committedPreview, isPrebuiltSample: true }; },
          () => { currentPreview = { ...committedPreview, isDraft: true, candidateId: "candidate-1" }; },
          () => { currentPreview = { ...committedPreview, revision: 2 }; },
          () => { state.project.snapshot = { ...committedProject, projectSessionId: "new-project-session" }; },
        ]) {
          change();
          dom.composerInput!.value = "把这个改成蓝色";
          await turns.handleComposerSubmit();
          expect(dispatchEditCommand).not.toHaveBeenCalled();
          expect(submitAgentTurn).not.toHaveBeenCalled();
          expect(dom.composerInput!.value).toBe("把这个改成蓝色");
          expect(dom.composerAttachmentsRow!.classList.contains("hidden")).toBe(false);
          currentPreview = committedPreview;
          state.project.snapshot = committedProject;
        }

        // 4. Queued turn stays on full Agent flow (never bypasses queue into local fast path)
        busy = true;
        gearTwoX = 0.4;
        dom.composerInput!.value = "把这个改成蓝色";
        await turns.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).not.toHaveBeenCalled();
        expect(dom.composerInput!.value).toBe("把这个改成蓝色");
        expect(dom.composerAttachmentsRow!.classList.contains("hidden")).toBe(false);
        gearTwoX = 0.62;
        dom.composerInput!.value = "把这个改成蓝色";
        await turns.handleComposerSubmit();
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        busy = false;
        turns.drainPromptQueueIfIdle();
        await vi.waitFor(() => expect(submitAgentTurn).toHaveBeenCalledTimes(1));
        expect(dispatchEditCommand).not.toHaveBeenCalled();

        // 5. An earlier broadcast of a moved target invalidates even a matching exact reply.
        await attachGearTwo();
        showToast.mockClear();
        stageTick += 2;
        broadcastBeforeFrame = { tick: stageTick - 1, gearTwoX: 0.4 };
        dom.composerInput!.value = "把这个改成蓝色";
        await turns.handleComposerSubmit();
        expect(showToast).toHaveBeenCalledWith(expect.stringContaining("请重新点选"), expect.any(Number));
        expect(dispatchEditCommand).not.toHaveBeenCalled();
        expect(submitAgentTurn).toHaveBeenCalledTimes(1);
        expect(dom.composerInput!.value).toBe("把这个改成蓝色");
      } finally {
        turns.disposePromptQueueAndRetry();
        bridge.disconnectImmediate();
        if (bridgePort) bridgePort.close();
      }
    } finally {
      if (prevWindow === undefined) vi.unstubAllGlobals();
      else {
        vi.stubGlobal("window", prevWindow);
        vi.stubGlobal("document", prevDoc);
      }
    }
  });
});
