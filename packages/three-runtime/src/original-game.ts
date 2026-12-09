import * as THREE from "three";
import { CLEAN_COVER_CAPTURE_EVENTS, mountCleanCoverBridge } from "./clean-cover-bridge.js";
import {
  applyCameraEditablePatch,
  applyObject3dEditablePatch,
  extractCameraEditableState,
  extractInitialEntityOverrides,
  extractObject3dEditableState,
  mergeEditablePropSpecs,
  readInitialEditableDocument,
  sanitizeRuntimePropPatch,
  type RuntimeEditApplyPolicy,
  type RuntimeEditableDocumentLike,
  type RuntimeEditablePropSpec,
  type RuntimeEditablePropValue,
  type RuntimeObjectPatchAck,
  type RuntimeObjectPatchMeta,
} from "./editable-props.js";
import {
  SHELL_FRAME_ERROR_CODE,
  createThreeGameShell,
  resolveStageSelectable,
  type ThreeGameShellFrameError,
  type ThreeGameShellHandle,
  type ThreeGameShellOptions,
} from "./game-shell.js";
import { computeVisibleObjectBounds } from "./manifest-model-loader.js";
export { computeVisibleObjectBounds };
import {
  coerceBoundArtRecipe,
  resolveShellOptionsFromArtRecipe,
  type BoundArtRecipe,
  type BoundArtRecipeFamilyId,
  type BoundThreeLookSpecInput,
} from "./look-spec-adapter.js";
import { bindSceneLiveArtRecipe, LIVE_ART_RECIPE_OBJECT_ID, type LiveArtRecipeBinding } from "./live-art-recipe.js";
import type { CraftCameraStagerHandle } from "./craft/camera-staging.js";
import type { CraftObjectFinishHandle } from "./craft/procedural-materials.js";
import {
  applyStarterFocusMaterialTuning,
  applyStarterHudTheme,
  createStarterCameraStager,
  createStarterEventAudio,
  resolveStarterAudioCue,
  resolveStarterCraftQuality,
  resolveStarterHudStyle,
  type StarterAudioEventKind,
  type StarterEventAudioHandle,
} from "./craft/starter-presentation.js";
import { FIXED_DT, createSeededRng } from "./physics.js";
import type {
  RuntimeInputActionFrameEvent,
  RuntimeReplayBookmark,
  RuntimeSession,
} from "./runtime-session.js";
import { createRuntimeShellInput } from "./runtime-shell-input.js";

export { CLEAN_COVER_CAPTURE_EVENTS };

export type OriginalGamePhase = "menu" | "playing" | "paused" | "upgrade" | "cleared" | "failed";

export interface OriginalGameAudioTelemetry {
  readonly audioMuted: boolean;
  readonly audioUnlocked: boolean;
  readonly audioContextState: AudioContextState | "unavailable" | (string & {});
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
}

export interface OriginalGameTuningSpec {
  readonly key: string;
  readonly label?: string;
  readonly type: "number" | "boolean" | (string & {});
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface OriginalGameConfigInput<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
> {
  readonly schemaVersion?: number;
  readonly playtestMode?: string;
  readonly specs?: readonly OriginalGameTuningSpec[];
  readonly values?: TConfig;
}

export interface OriginalGameTouchAction {
  readonly id: string;
  readonly label: string;
  readonly kind?: "button" | "hold";
  readonly side?: "left" | "right";
  readonly accent?: boolean;
}

export interface OriginalGameUiSurfaceCallbacks {
  readonly start: () => void;
  readonly pause: () => void;
  readonly resume: () => void;
  readonly restart: (seed?: number, autoPlay?: boolean) => void;
}

export interface OriginalGameUiSurfaceState {
  readonly phase: OriginalGamePhase;
  readonly title: string;
  readonly subtitle?: string;
  readonly statusText: string;
  readonly outcomeTitle?: string;
  readonly outcomeSummary?: string;
}

/** Structural opt-in UI surface adapter (compatible with `@pressmake/game-sdk` `mountUniversalUiSurface`). */
export interface OriginalGameUiSurfaceAdapter {
  mount(container: HTMLElement, callbacks: OriginalGameUiSurfaceCallbacks): HTMLElement | void;
  sync(state: OriginalGameUiSurfaceState): void;
  step?(dtMs: number): void;
  setCleanCoverHidden?(hidden: boolean): void;
  getRootElement?(): HTMLElement | null;
  dispose(): void;
}

export interface OriginalGameMobileControlEvent {
  readonly actionId: string;
  readonly value: number;
  readonly pressed?: boolean;
  readonly released?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly cancelled?: boolean;
  readonly phase?: string;
  readonly pointerId?: number;
  readonly clientX?: number;
  readonly clientY?: number;
}

/** Structural opt-in mobile-native control adapter (compatible with `@pressmake/game-sdk` `mountMobileControls`). */
export interface OriginalGameMobileControlsAdapter {
  drainTickActions(): readonly OriginalGameMobileControlEvent[];
  setGameplayActive?(active: boolean): void;
  setCleanCoverHidden?(hidden: boolean): void;
  getUiLayoutEntries?(): readonly object[];
  reset?(): void;
  dispose(): void;
}

export interface OriginalGameNormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface OriginalGameObjectDescriptor {
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly object3d?: THREE.Object3D | null;
  readonly assetSlotId?: string;
  readonly screenBounds?: OriginalGameNormalizedRect;
  readonly tuningKeys?: readonly string[];
  readonly editableProps?: readonly RuntimeEditablePropSpec[];
  readonly props?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly aliases?: readonly string[];
  readonly visible?: boolean;
  readonly pickable?: boolean;
  readonly parentId?: string;
}

export interface OriginalGameSnapshotObject {
  readonly sceneId: string;
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly screenBounds?: OriginalGameNormalizedRect;
}

export interface OriginalGameProjectionObject {
  readonly sceneId: string;
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly screenBounds?: OriginalGameNormalizedRect;
  readonly assetSlotId?: string;
  readonly tuningKeys?: readonly string[];
  readonly editableProps?: readonly RuntimeEditablePropSpec[];
  readonly props?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly aliases?: readonly string[];
  readonly visible?: boolean;
  readonly pickable?: boolean;
  readonly parentId?: string;
  readonly worldPos?: { readonly x: number; readonly y: number; readonly z: number };
  readonly depth?: number;
}

export interface OriginalGameSnapshot {
  readonly schemaVersion: 1;
  readonly phase: OriginalGamePhase;
  readonly sceneId: string;
  readonly tick: number;
  readonly elapsedSec?: number;
  readonly seed: number;
  readonly metrics: Record<string, number | string | boolean>;
  readonly recentEvents: string[];
  readonly objects: OriginalGameSnapshotObject[];
  readonly paramValues?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly entityProps?: Readonly<Record<string, Readonly<Record<string, RuntimeEditablePropValue>>>>;
  readonly assetSlots?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly events?: readonly Readonly<Record<string, unknown>>[];
}

export interface OriginalGameStateContribution {
  readonly metrics?: Record<string, number | string | boolean>;
  readonly recentEvents?: readonly string[];
  readonly objects?: readonly OriginalGameObjectDescriptor[];
}

export interface OriginalGameSelfTestEntry {
  readonly name: string;
  readonly passed: boolean;
  readonly message?: string;
}

export type OriginalGameSelfTestResult =
  | boolean
  | readonly OriginalGameSelfTestEntry[]
  | {
      readonly ok: boolean;
      readonly passed?: boolean;
      readonly message?: string;
      readonly results?: readonly OriginalGameSelfTestEntry[];
    };

export interface OriginalGameOutcomeDetail {
  readonly title?: string;
  readonly subtitle?: string;
  readonly summary?: string;
}

export interface OriginalGameStateSummary {
  readonly sceneId: string;
  readonly seed: number;
  readonly phase: OriginalGamePhase;
  readonly tick: number;
  readonly viewport: { readonly cssWidth: number; readonly cssHeight: number; readonly dpr: number };
}

export type OriginalGameOutcomePresentation = "shell" | "custom";

export interface OriginalGameCustomOutcomeAdapter {
  /** Returns the game's single visible outcome root element while phase is cleared/failed. */
  readonly getRootElement: () => HTMLElement | null;
  /** Returns the real restart button inside the custom outcome root. */
  readonly getRestartButton?: () => HTMLElement | null;
  /** Synchronizes custom outcome presentation when phase or reset state changes. */
  readonly sync?: (state: {
    readonly phase: OriginalGamePhase;
    readonly detail: OriginalGameOutcomeDetail | null;
    readonly restart: (seed?: number, autoPlay?: boolean) => OriginalGameSnapshot;
  }) => void;
}

export interface OriginalGameOutcomeOwnerInfo {
  readonly presentation: OriginalGameOutcomePresentation;
  readonly rootElement: HTMLElement | null;
  readonly restartButton: HTMLElement | null;
}

export interface OriginalThreeGameContext<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
> {
  readonly shell: ThreeGameShellHandle;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly container: HTMLElement | null;
  readonly phase: OriginalGamePhase;
  readonly seed: number;
  readonly sceneId: string;
  readonly tick: number;
  readonly elapsed: number;
  readonly rng: () => number;
  readonly tuning: Readonly<TConfig>;
  readonly reducedMotion: boolean;
  readonly audioContext: AudioContext | null;
  readonly artRecipe: BoundArtRecipe | null;
  getTuning(): TConfig;
  setTuning(patch: Partial<TConfig> | Record<string, unknown>): TConfig;
  setFocalObject(hero: THREE.Object3D | null, opts?: { readonly occluders?: readonly THREE.Object3D[] }): void;
  getOccluders(): readonly THREE.Object3D[];
  setPhase(phase: OriginalGamePhase, detail?: OriginalGameOutcomeDetail): void;
  setStatusText(text: string): void;
  registerCustomOutcome(adapter: OriginalGameCustomOutcomeAdapter | null): void;
  getOutcomeOwner(): OriginalGameOutcomeOwnerInfo;
  pushEvent(event: string): void;
  isTouchActionActive(actionId: string): boolean;
  unlockAudio(): AudioContext | null;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  triggerAudioEvent(
    eventKind: StarterAudioEventKind | string,
    opts?: { readonly intensity?: number; readonly pitchScale?: number },
  ): boolean;
  start(): void;
  pause(): void;
  resume(): void;
  restart(seed?: number, autoPlay?: boolean): OriginalGameSnapshot;
  reset(seed?: number, autoPlay?: boolean): OriginalGameSnapshot;
}

export interface OriginalThreeGameOptions<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
> {
  readonly container?: HTMLElement | null;
  readonly lookSpec?: BoundThreeLookSpecInput | null;
  /** Optional static `src/art-recipe.json` runtime binding driving default HUD styling, focus material tuning, safe-frame camera, and event audio. */
  readonly artRecipe?: BoundArtRecipe | BoundArtRecipeFamilyId | Record<string, unknown> | null;
  /** Optional configured external audio tracks (starter procedural synth yields to any configured track). */
  readonly configuredAudioTracks?:
    | readonly string[]
    | ReadonlySet<string>
    | Readonly<Record<string, string | boolean | null | undefined>>
    | null;
  /** Opt-in/out for built-in starter procedural event audio (auto-enabled when `artRecipe` is supplied and `audioTelemetry` is absent). */
  readonly starterAudio?: boolean | { readonly enabled?: boolean; readonly masterVolume?: number };
  readonly config?: OriginalGameConfigInput<TConfig> | null;
  readonly title: string;
  readonly subtitle?: string;
  readonly controlsHintDesktop?: string;
  readonly controlsHintMobile?: string;
  readonly startButtonLabel?: string;
  readonly restartButtonLabel?: string;
  readonly replayButtonLabel?: string;
  readonly defaultSceneId?: string;
  readonly defaultSeed?: number;
  readonly touchActions?: readonly OriginalGameTouchAction[];
  /** Hide virtual touch action buttons on non-touch desktop devices (defaults to `true`; pass `false` only for explicit debug/accessibility). */
  readonly touchActionsMobileOnly?: boolean;
  /** Single outcome UI owner: `"shell"` (default) renders shell `.pm-orig-outcome` + `#btn-restart`; `"custom"` hides shell outcome while keeping shell HUD/lifecycle. */
  readonly outcomePresentation?: OriginalGameOutcomePresentation;
  /** Required when `outcomePresentation: "custom"` (or register later via `ctx.registerCustomOutcome`). */
  readonly customOutcome?: OriginalGameCustomOutcomeAdapter;
  /** Optional opt-in high-craft UI surface replacing the default legacy HUD while reusing shell callbacks. */
  readonly uiSurface?: OriginalGameUiSurfaceAdapter;
  /** Optional opt-in mobile-native gesture/analog controls feeding buffered actions into the fixed tick. */
  readonly mobileControls?: OriginalGameMobileControlsAdapter;
  readonly shellOptions?: ThreeGameShellOptions;
  readonly onInit?: (ctx: OriginalThreeGameContext<TConfig>) => void;
  readonly onReset?: (ctx: OriginalThreeGameContext<TConfig>, seed: number) => void;
  readonly onStart?: (ctx: OriginalThreeGameContext<TConfig>) => void;
  readonly onFixedStep?: (ctx: OriginalThreeGameContext<TConfig>, dt: number, elapsed: number) => void;
  readonly onFrame?: (ctx: OriginalThreeGameContext<TConfig>, dt: number, elapsed: number) => void;
  readonly onTuningChange?: (values: TConfig, changedKeys: string[]) => void;
  readonly onObjectPatch?: (
    entityId: string,
    patch: Record<string, RuntimeEditablePropValue>,
    ctx: OriginalThreeGameContext<TConfig>,
    meta: RuntimeObjectPatchMeta & { readonly applyPolicy: RuntimeEditApplyPolicy },
  ) => void | Record<string, RuntimeEditablePropValue>;
  readonly cameraEntityId?: string;
  readonly cameraLabel?: string;
  readonly cameraTuningKeys?: readonly string[];
  readonly cameraEditableProps?: readonly RuntimeEditablePropSpec[];
  readonly exposeCameraEntity?: boolean;
  readonly autoExposeObjectEditableProps?: boolean;
  /** Optional pre-loaded `src/editable-document.json`; defaults to `#pm-editable-document` in DOM when present. */
  readonly editableDocument?: RuntimeEditableDocumentLike | null;
  /** Optional Phase 2 RuntimeSession bound to this shell for decoupled simulation & EditCommand bridge. */
  readonly runtimeSession?: RuntimeSession;
  /** Optional controlled handler invoked when `window.__PRESSMAKE__.step(ticks, actions)` supplies deterministic actions. */
  readonly onDeterministicActions?: (
    actions: readonly RuntimeInputActionFrameEvent[],
    ctx: OriginalThreeGameContext<TConfig>,
  ) => void;
  /** Optional controlled handler invoked by `window.__PRESSMAKE__.restoreBookmark(bookmark)` (return `false` to reject). */
  readonly onRestoreBookmark?: (
    bookmark: RuntimeReplayBookmark | Record<string, unknown>,
    ctx: OriginalThreeGameContext<TConfig>,
  ) => boolean | void;
  readonly onTouchAction?: (actionId: string, active: boolean) => void;
  readonly onAudioUnlock?: (audioCtx?: AudioContext) => void;
  /** Optional 6-field audio telemetry provider (e.g. `() => combatJuice.getAudioTelemetry()`) auto-merged into snapshot `metrics`. */
  readonly audioTelemetry?: (() => OriginalGameAudioTelemetry | null | undefined) | null;
  /** Optional callback invoked when `pressmake:capture-clean-cover` hides (`true`) or restores (`false`) HUD chrome. */
  readonly onCleanCoverToggle?: (hidden: boolean) => void;
  /** Optional supplier of custom game HUD elements to hide/restore during `pressmake:capture-clean-cover`. */
  readonly cleanCoverHudElements?: () => readonly (HTMLElement | null | undefined)[];
  /**
   * Optional async asset-readiness hook (e.g. `() => preloadManifestModels(...)` or awaiting GLB swaps).
   * While pending, `window.__PRESSMAKE__.isReady()` returns `false` until this settles or
   * `assetsReadyTimeoutMs` elapses, preventing cold-start playtest baselines from racing async GLB loads.
   */
  readonly awaitAssetsReady?: (ctx: OriginalThreeGameContext<TConfig>, signal: AbortSignal) => Promise<unknown> | void;
  /** Safety timeout in milliseconds for `awaitAssetsReady` (default 8000ms) to prevent indefinite hangs. */
  readonly assetsReadyTimeoutMs?: number;
  readonly getState?: (ctx: OriginalThreeGameContext<TConfig>) => OriginalGameStateContribution | void;
  readonly runSelfTests?: (
    ctx: OriginalThreeGameContext<TConfig>,
  ) => OriginalGameSelfTestResult | Promise<OriginalGameSelfTestResult>;
}

export interface PressMakeOriginalGameHook<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
> {
  readonly schemaVersion: 1;
  getSnapshot(): OriginalGameSnapshot;
  getProjectionObjects(): OriginalGameProjectionObject[];
  pickAtNormalized(normX: number, normY: number): OriginalGameProjectionObject | null;
  start(): void;
  reset(seed?: number): void;
  restart(seed?: number, autoPlay?: boolean): OriginalGameSnapshot;
  /** Pause automatic simulation ticks for an isolated verification page. */
  beginDeterministicVerification(): void;
  setAutomaticStep?(enabled: boolean): void;
  /** Available after selecting the controlled verification clock. */
  readonly step?: ((ticks?: number, actions?: readonly RuntimeInputActionFrameEvent[]) => OriginalGameSnapshot) | undefined;
  /** Controlled bookmark restore; returns `false` on legacy games without `runtimeSession` or `onRestoreBookmark`. */
  restoreBookmark(bookmark: RuntimeReplayBookmark | Record<string, unknown>): boolean;
  setTuning(patch: Partial<TConfig> | Record<string, unknown>): TConfig;
  applyConfigPatch(patch: Partial<TConfig> | Record<string, unknown>): TConfig;
  applyObjectPatch(
    entityId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: RuntimeObjectPatchMeta,
  ): RuntimeObjectPatchAck;
  getAppliedRevision(): number;
  getUiLayout?(): readonly object[];
  runSelfTests(): OriginalGameSelfTestResult | Promise<OriginalGameSelfTestResult>;
  isReady(): boolean;
}

export interface OriginalThreeGameHandle<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
> {
  readonly shell: ThreeGameShellHandle;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly phase: OriginalGamePhase;
  readonly seed: number;
  readonly sceneId: string;
  readonly tick: number;
  readonly rng: () => number;
  readonly artRecipe: BoundArtRecipe | null;
  readonly context: OriginalThreeGameContext<TConfig>;
  start(): void;
  pause(): void;
  resume(): void;
  restart(seed?: number, autoPlay?: boolean): OriginalGameSnapshot;
  reset(seed?: number, autoPlay?: boolean): OriginalGameSnapshot;
  step(ticks?: number, actions?: readonly RuntimeInputActionFrameEvent[]): OriginalGameSnapshot;
  restoreBookmark(bookmark: RuntimeReplayBookmark | Record<string, unknown>): boolean;
  setPhase(phase: OriginalGamePhase, detail?: OriginalGameOutcomeDetail): void;
  setStatusText(text: string): void;
  registerCustomOutcome(adapter: OriginalGameCustomOutcomeAdapter | null): void;
  getOutcomeOwner(): OriginalGameOutcomeOwnerInfo;
  getFrameError(): ThreeGameShellFrameError | null;
  setFocalObject(hero: THREE.Object3D | null, opts?: { readonly occluders?: readonly THREE.Object3D[] }): void;
  getOccluders(): readonly THREE.Object3D[];
  getTuning(): TConfig;
  getTuningSpecs(): readonly OriginalGameTuningSpec[];
  setTuning(patch: Partial<TConfig> | Record<string, unknown>): TConfig;
  applyObjectPatch(
    entityId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: RuntimeObjectPatchMeta,
  ): RuntimeObjectPatchAck;
  getAppliedRevision(): number;
  isTouchActionActive(actionId: string): boolean;
  unlockAudio(): AudioContext | null;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  triggerAudioEvent(
    eventKind: StarterAudioEventKind | string,
    opts?: { readonly intensity?: number; readonly pitchScale?: number },
  ): boolean;
  getSnapshot(): OriginalGameSnapshot;
  getProjectionObjects(): OriginalGameProjectionObject[];
  pickAtNormalized(normX: number, normY: number): OriginalGameProjectionObject | null;
  getStateSummary(): OriginalGameStateSummary;
  runSelfTests(): OriginalGameSelfTestResult | Promise<OriginalGameSelfTestResult>;
  /** Resolves once `awaitAssetsReady` completes (or falls back after `assetsReadyTimeoutMs`). */
  readonly assetsReady: Promise<void>;
  isReady(): boolean;
  dispose(): void;
}

const DEFAULT_ASSETS_READY_TIMEOUT_MS = 8_000;

function observeAssetReadiness(
  pending: Promise<unknown> | void,
  onSettled: () => void,
): () => void {
  let listener: (() => void) | undefined = onSettled;
  const settle = () => listener?.();
  // Promise assimilation also handles a throwing then getter and a rejecting thenable.
  void Promise.resolve(pending).then(settle, settle);
  return () => { listener = undefined; };
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STYLE_ELEMENT_ID = "pm-original-game-styles";
const MAX_RECENT_EVENTS = 24;
const MAX_FIXED_SUBSTEPS = 4;
const PICK_FALLBACK_PADDING = 0.016;
const mountedStyles = new WeakMap<Document, { count: number; style: HTMLStyleElement }>();
const installedHooks = new WeakMap<object, { previous: unknown; hadPrevious: boolean; disposed: boolean }>();
const RESERVED_SNAPSHOT_METRICS = new Set([
  "renderer", "rendererBackend", "degraded", "lookPreset", "postProcessActive", "iblLoaded",
  "renderCapabilityTier", "heroAssetKind", "foregroundBoxCityRatio",
]);

const HUD_CSS = `
.pm-orig-hud {
  position: absolute;
  inset: 0;
  z-index: 20;
  pointer-events: none;
  overflow: hidden;
  font-family: var(--pm-hud-font-body, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif);
  color: var(--pm-hud-ink, #f8fafc);
  box-sizing: border-box;
  user-select: none;
  -webkit-user-select: none;
}
.pm-orig-hud *, .pm-orig-hud *::before, .pm-orig-hud *::after {
  box-sizing: border-box;
}
.pm-orig-hud button:focus-visible {
  outline: 2px solid var(--pm-hud-focus, #38bdf8);
  outline-offset: 2px;
}
.pm-orig-menu, .pm-orig-outcome {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  padding: max(64px, env(safe-area-inset-top), var(--pm-safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right), var(--pm-safe-area-inset-right, 0px)) max(24px, env(safe-area-inset-bottom), var(--pm-safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left), var(--pm-safe-area-inset-left, 0px));
  pointer-events: none;
}
.pm-orig-menu[hidden], .pm-orig-outcome[hidden], .pm-orig-error[hidden], .pm-orig-topbar[hidden], .pm-orig-status[hidden], .pm-orig-touchbar[hidden] {
  display: none !important;
}
.pm-orig-error {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, env(safe-area-inset-top), var(--pm-safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right), var(--pm-safe-area-inset-right, 0px)) max(24px, env(safe-area-inset-bottom), var(--pm-safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left), var(--pm-safe-area-inset-left, 0px));
  background: rgba(11, 18, 34, 0.88);
  pointer-events: auto;
}
.pm-orig-error-card {
  border-color: var(--pm-hud-danger-border, rgba(239, 68, 68, 0.65));
  background: var(--pm-hud-surface-elevated, rgba(15, 23, 42, 0.96));
}
.pm-orig-card {
  pointer-events: auto;
  width: min(360px, 100%);
  max-width: 100%;
  padding: 16px 20px;
  border-radius: var(--pm-hud-radius-card, 16px);
  background: var(--pm-hud-surface-elevated, rgba(11, 18, 34, 0.72));
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.16));
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: var(--pm-hud-shadow, 0 12px 32px rgba(0, 0, 0, 0.28));
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.pm-orig-hud[data-pm-hud-frame="brass-plaque"] .pm-orig-card {
  border-top: 3px solid var(--pm-hud-cta-bg, #c69749);
}
.pm-orig-hud[data-pm-hud-frame="arcade-bezel"] .pm-orig-card {
  border-width: 2px;
}
.pm-orig-hud[data-pm-hud-frame="noir-hairline"] .pm-orig-card {
  border-top: 2px solid var(--pm-hud-cta-bg, #38bdf8);
}
.pm-orig-title {
  margin: 0;
  font-family: var(--pm-hud-font-display, inherit);
  font-size: 20px;
  font-weight: 700;
  line-height: 1.25;
  color: var(--pm-hud-ink, #f8fafc);
}
.pm-orig-subtitle {
  margin: 0;
  font-size: 13px;
  line-height: 1.4;
  color: var(--pm-hud-ink-muted, rgba(241, 245, 249, 0.88));
}
.pm-orig-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.35;
  color: var(--pm-hud-ink-muted, rgba(203, 213, 225, 0.88));
}
.pm-orig-hint-mobile { display: none; }
@media (max-width: 768px), (pointer: coarse) {
  .pm-orig-hint-desktop { display: none; }
  .pm-orig-hint-mobile { display: block; }
}
.pm-orig-btn-primary {
  appearance: none;
  pointer-events: auto;
  min-width: 148px;
  min-height: 46px;
  padding: 11px 24px;
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.24));
  border-radius: var(--pm-hud-radius-pill, 999px);
  background: linear-gradient(135deg, var(--pm-hud-cta-bg, #38bdf8) 0%, var(--pm-hud-cta-bg-end, #2563eb) 100%);
  color: var(--pm-hud-cta-ink, #ffffff);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.2;
  cursor: pointer;
  touch-action: manipulation;
  box-shadow: var(--pm-hud-shadow, 0 6px 18px rgba(37, 99, 235, 0.36));
}
.pm-orig-btn-primary:active { transform: scale(0.97); }
.pm-orig-topbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 25;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: max(12px, env(safe-area-inset-top), var(--pm-safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right), var(--pm-safe-area-inset-right, 0px)) 0 max(12px, env(safe-area-inset-left), var(--pm-safe-area-inset-left, 0px));
  pointer-events: none;
}
.pm-orig-status {
  pointer-events: none;
  flex: 0 1 auto;
  min-width: 0;
  min-height: 36px;
  padding: 8px 14px;
  border-radius: var(--pm-hud-radius-pill, 999px);
  background: var(--pm-hud-surface, rgba(11, 18, 34, 0.68));
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.14));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: var(--pm-hud-ink, #f8fafc);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  word-break: break-word;
}
.pm-orig-topbar-spacer { flex: 1 1 auto; min-width: 4px; }
.pm-orig-btn-mute {
  appearance: none;
  pointer-events: auto;
  flex: 0 0 auto;
  min-width: 44px;
  min-height: 44px;
  padding: 8px 12px;
  border-radius: var(--pm-hud-radius-pill, 999px);
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.22));
  background: var(--pm-hud-surface, rgba(15, 23, 42, 0.78));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: var(--pm-hud-ink, #f8fafc);
  font-size: 16px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pm-orig-btn-mute[aria-pressed="true"] {
  background: var(--pm-hud-danger-bg, rgba(127, 29, 29, 0.94));
  border-color: var(--pm-hud-danger-border, rgba(239, 68, 68, 0.85));
  color: var(--pm-hud-danger-ink, #fee2e2);
}
.pm-orig-btn-restart {
  appearance: none;
  pointer-events: auto;
  flex: 0 0 auto;
  min-width: 60px;
  min-height: 44px;
  padding: 10px 16px;
  border-radius: var(--pm-hud-radius-pill, 999px);
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.22));
  background: var(--pm-hud-surface, rgba(15, 23, 42, 0.78));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: var(--pm-hud-ink, #f8fafc);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  touch-action: manipulation;
}
.pm-orig-touchbar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 24;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  padding: 0 max(12px, env(safe-area-inset-right), var(--pm-safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom), var(--pm-safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left), var(--pm-safe-area-inset-left, 0px));
  pointer-events: none;
}
.pm-orig-touch-group {
  display: flex;
  flex-wrap: wrap;
  flex: 0 1 auto;
  min-width: 0;
  gap: 10px;
  max-width: 100%;
  pointer-events: none;
}
.pm-orig-touch-group-left { justify-content: flex-start; }
.pm-orig-touch-group-right { justify-content: flex-end; margin-left: auto; }
.pm-orig-touch-btn {
  appearance: none;
  pointer-events: auto;
  min-width: 52px;
  min-height: 48px;
  max-width: 100%;
  padding: 10px 16px;
  border-radius: var(--pm-hud-radius-control, 14px);
  border: 1px solid var(--pm-hud-border, rgba(255, 255, 255, 0.24));
  background: var(--pm-hud-surface, rgba(15, 23, 42, 0.78));
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: var(--pm-hud-ink, #f8fafc);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.2;
  cursor: pointer;
  touch-action: none;
  white-space: nowrap;
}
.pm-orig-touch-btn[data-accent="true"] {
  background: linear-gradient(135deg, var(--pm-hud-cta-bg, rgba(56, 189, 248, 0.92)), var(--pm-hud-cta-bg-end, rgba(37, 99, 235, 0.92)));
  color: var(--pm-hud-cta-ink, #ffffff);
  border-color: var(--pm-hud-border, rgba(186, 230, 253, 0.55));
}
.pm-orig-touch-btn[data-active="true"] {
  transform: scale(0.95);
}
.pm-orig-hud:not([data-pm-art-recipe]) .pm-orig-touch-btn[data-active="true"] {
  filter: brightness(1.12);
}
.pm-orig-hud[data-pm-art-recipe] .pm-orig-touch-btn[data-active="true"] {
  border-color: var(--pm-hud-focus);
}
.pm-orig-hud[data-reduced-motion="true"] .pm-orig-btn-primary:active,
.pm-orig-hud[data-reduced-motion="true"] .pm-orig-touch-btn[data-active="true"] {
  transform: none;
}
@media (prefers-reduced-motion: reduce) {
  .pm-orig-btn-primary:active,
  .pm-orig-touch-btn[data-active="true"] {
    transform: none;
  }
}
`;

function parseUrlSeed(search: string | undefined, fallback: number): number {
  const safeFallback = Number.isSafeInteger(fallback) ? fallback : 42;
  if (!search) return safeFallback;
  const raw = new URLSearchParams(search).get("seed");
  if (raw === null) return safeFallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return safeFallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : safeFallback;
}

function parseUrlSceneId(search: string | undefined, fallback: string): string {
  const safeFallback = fallback.trim() || "main";
  if (!search) return safeFallback;
  const raw = new URLSearchParams(search).get("scene");
  if (raw === null) return safeFallback;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : safeFallback;
}

function samplePlaytestTick(): void {
  const fn = (globalThis as { __pmSampleNow?: () => void }).__pmSampleNow;
  if (typeof fn === "function") fn();
}

function snapToStepGrid(
  value: number,
  min: number | undefined,
  max: number | undefined,
  step: number | undefined,
): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    const steps = Math.round((clamped - origin) / step);
    const snapped = origin + steps * step;
    if (Number.isFinite(snapped)) clamped = Number(snapped.toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function sanitizeNormalizedRect(rect: OriginalGameNormalizedRect | undefined): OriginalGameNormalizedRect | undefined {
  if (!rect) return undefined;
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) {
    return undefined;
  }
  const x0 = Math.max(0, Math.min(1, rect.x));
  const y0 = Math.max(0, Math.min(1, rect.y));
  const x1 = Math.max(0, Math.min(1, rect.x + rect.w));
  const y1 = Math.max(0, Math.min(1, rect.y + rect.h));
  const x = Number(x0.toFixed(4));
  const y = Number(y0.toFixed(4));
  const w = Number(Math.min(1 - x, x1 - x0).toFixed(4));
  const h = Number(Math.min(1 - y, y1 - y0).toFixed(4));
  if (!(w > 0 && h > 0)) return undefined;
  return { x, y, w, h };
}

function isTreeVisible(obj: THREE.Object3D, scene: THREE.Scene): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
    if (cur === scene) return true;
  }
  return false;
}

function resolveAssetSlotIdFromObject(obj: THREE.Object3D | null | undefined): string | undefined {
  for (let cur: THREE.Object3D | null | undefined = obj; cur; cur = cur.parent) {
    const ud = cur.userData;
    if (typeof ud?.assetSlotId === "string" && ud.assetSlotId.trim()) return ud.assetSlotId.trim();
    const pmSlot = (ud?.pm as { assetSlotId?: unknown } | undefined)?.assetSlotId;
    if (typeof pmSlot === "string" && pmSlot.trim()) return pmSlot.trim();
    const selSlot = (ud?.pressmakeSelectable as { assetSlotId?: unknown } | undefined)?.assetSlotId;
    if (typeof selSlot === "string" && selSlot.trim()) return selSlot.trim();
  }
  return undefined;
}

function resolveDescriptorAssetSlotId(desc: OriginalGameObjectDescriptor): string | undefined {
  if (typeof desc.assetSlotId === "string" && desc.assetSlotId.trim()) {
    return desc.assetSlotId.trim();
  }
  return resolveAssetSlotIdFromObject(desc.object3d);
}

const projBox = new THREE.Box3();
const projVec = new THREE.Vector3();
const projViewVec = new THREE.Vector3();
const projWorldPos = new THREE.Vector3();
const projCamPos = new THREE.Vector3();

function projectVisibleBoxToNormalizedRect(
  box: THREE.Box3,
  worldPos: THREE.Vector3,
  camera: THREE.Camera,
): OriginalGameNormalizedRect | undefined {
  if (box.isEmpty()) {
    projViewVec.copy(worldPos).applyMatrix4(camera.matrixWorldInverse);
    if (projViewVec.z >= 0) return undefined;
    projVec.copy(worldPos).project(camera);
    if (projVec.z < -1 || projVec.z > 1) return undefined;
    return sanitizeNormalizedRect({
      x: (projVec.x + 1) * 0.5 - 0.02,
      y: (1 - projVec.y) * 0.5 - 0.02,
      w: 0.04,
      h: 0.04,
    });
  }

  if (![...box.min, ...box.max].every(Number.isFinite)) return undefined;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let inFrontCount = 0;

  const xs = [box.min.x, box.max.x];
  const ys = [box.min.y, box.max.y];
  const zs = [box.min.z, box.max.z];
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        projViewVec.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
        if (projViewVec.z >= 0) continue;
        inFrontCount += 1;
        projVec.set(x, y, z).project(camera);
        if (projVec.z < -1 || projVec.z > 1) continue;
        const nx = (projVec.x + 1) * 0.5;
        const ny = (1 - projVec.y) * 0.5;
        if (nx < minX) minX = nx;
        if (nx > maxX) maxX = nx;
        if (ny < minY) minY = ny;
        if (ny > maxY) maxY = ny;
      }
    }
  }
  if (inFrontCount === 0) {
    box.getCenter(projViewVec);
    projViewVec.applyMatrix4(camera.matrixWorldInverse);
    if (projViewVec.z >= 0) return undefined;
    box.getCenter(projVec).project(camera);
    return sanitizeNormalizedRect({
      x: (projVec.x + 1) * 0.5 - 0.02,
      y: (1 - projVec.y) * 0.5 - 0.02,
      w: 0.04,
      h: 0.04,
    });
  }

  return sanitizeNormalizedRect({
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
  });
}

/**
 * Projects the visible renderable geometry of `object3d` into normalized viewport coordinates `[0, 1]`,
 * strictly skipping `visible === false` subtrees (including invisible ancestors) and nodes tagged
 * with `userData.ignoreBounds === true`.
 */
export function computeScreenBounds(
  object3d: THREE.Object3D,
  camera: THREE.Camera,
  scene?: THREE.Scene,
): OriginalGameNormalizedRect | undefined {
  camera.updateWorldMatrix(true, false);
  if (scene && !isTreeVisible(object3d, scene)) return undefined;
  for (let cur: THREE.Object3D | null = object3d; cur; cur = cur.parent) {
    if (!cur.visible || cur.userData?.ignoreBounds === true) return undefined;
  }
  object3d.getWorldPosition(projWorldPos);
  computeVisibleObjectBounds(object3d, projBox);
  return projectVisibleBoxToNormalizedRect(projBox, projWorldPos, camera);
}

function projectObject3d(
  object3d: THREE.Object3D,
  camera: THREE.Camera,
  scene: THREE.Scene,
): {
  readonly screenBounds?: OriginalGameNormalizedRect;
  readonly worldPos: { readonly x: number; readonly y: number; readonly z: number };
  readonly depth: number;
  readonly visible: boolean;
} {
  camera.updateWorldMatrix(true, false);
  object3d.getWorldPosition(projWorldPos);
  camera.getWorldPosition(projCamPos);
  const worldPos = {
    x: Number(projWorldPos.x.toFixed(4)),
    y: Number(projWorldPos.y.toFixed(4)),
    z: Number(projWorldPos.z.toFixed(4)),
  };
  const depth = Number(projWorldPos.distanceTo(projCamPos).toFixed(4));
  const visible = isTreeVisible(object3d, scene);
  if (!visible) return { worldPos, depth, visible: false };

  const bounds = computeScreenBounds(object3d, camera, scene);
  return { ...(bounds ? { screenBounds: bounds } : {}), worldPos, depth, visible: true };
}

function mountHudStyles(doc: Document): () => void {
  if (!doc.head || typeof doc.createElement !== "function") return () => {};
  let entry = mountedStyles.get(doc);
  if (!entry) {
    if (doc.getElementById?.(STYLE_ELEMENT_ID)) return () => {};
    const style = doc.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = HUD_CSS;
    doc.head.appendChild(style);
    entry = { count: 0, style };
    mountedStyles.set(doc, entry);
  }
  entry.count += 1;
  const mounted = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    mounted.count -= 1;
    if (mounted.count === 0) {
      mountedStyles.delete(doc);
      mounted.style.parentNode?.removeChild(mounted.style);
    }
  };
}

function hasTouchInputCapability(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 0) {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(pointer: coarse)").matches) return true;
      if (window.matchMedia("(any-pointer: coarse)").matches) return true;
    } catch {
      // Ignore partial matchMedia mocks
    }
  }
  return false;
}

/**
 * Genre-agnostic Three.js 3D game lifecycle runtime.
 *
 * Shares LookSpec auto-binding, deterministic `?seed=` / `?scene=` & seeded RNG, fixed 60 Hz
 * simulation stepping, non-intrusive responsive desktop/mobile HUD (`#btn-start`, `#btn-hud-restart`,
 * `#btn-restart`, `>=44px` `data-pm-action` touch controls), one-shot Web Audio unlock, and the
 * authoritative `window.__PRESSMAKE__` + stage-bridge projection/picking contract — while keeping
 * the game 100% in charge of its rules, camera composition, level geometry, and player decisions.
 */
export function createOriginalThreeGame<
  TConfig extends Record<string, number | boolean> = Record<string, number | boolean>,
>(options: OriginalThreeGameOptions<TConfig>): OriginalThreeGameHandle<TConfig> {
  const search = typeof window !== "undefined" ? window.location?.search : undefined;
  let seed = parseUrlSeed(search, options.defaultSeed ?? 42);
  const sceneId = parseUrlSceneId(search, options.defaultSceneId ?? "main");
  const initialDoc =
    options.editableDocument !== undefined ? options.editableDocument : readInitialEditableDocument();
  const initialOverrides = extractInitialEntityOverrides(initialDoc);
  const scaffoldRecipe = coerceBoundArtRecipe(options.artRecipe);
  const declaredRecipeId = typeof initialDoc?.artRecipeId === "string" ? initialDoc.artRecipeId.trim() : undefined;
  const declaredRecipe = coerceBoundArtRecipe(declaredRecipeId);
  const savedEntityRecipeId = initialOverrides.get(LIVE_ART_RECIPE_OBJECT_ID)?.artRecipeId;
  const savedRecipeId = declaredRecipe || declaredRecipeId === "original" ? declaredRecipeId : savedEntityRecipeId;
  const persistedRecipe = scaffoldRecipe ? coerceBoundArtRecipe(savedRecipeId) : declaredRecipe;
  const baseArtRecipe = scaffoldRecipe ?? persistedRecipe;
  let activeArtRecipe = persistedRecipe?.family === scaffoldRecipe?.family ? baseArtRecipe : persistedRecipe ?? scaffoldRecipe;
  if (initialDoc && (initialDoc.artRecipeId !== undefined || initialDoc.assetSlots?.length)) {
    options.runtimeSession?.hydratePersistedPresentation(initialDoc);
  }
  let rng = createSeededRng(seed);
  const random = () => rng();

  const tuningSpecs: readonly OriginalGameTuningSpec[] = [...(options.config?.specs ?? [])];
  const specByKey = new Map<string, OriginalGameTuningSpec>(tuningSpecs.map((s) => [s.key, s]));
  const tuningValues: Record<string, number | boolean> = {
    ...((options.config?.values ?? {}) as Record<string, number | boolean>),
  };

  const container = options.shellOptions?.container === undefined
    ? options.container ?? null
    : options.shellOptions.container;
  const lookSpec = options.shellOptions?.lookSpec === undefined ? options.lookSpec : options.shellOptions.lookSpec;
  const bindStarterLiveRecipe = Boolean(scaffoldRecipe && !options.runtimeSession);
  let activeFrameError: ThreeGameShellFrameError | null = null;
  let handleShellFrameError: ((info: ThreeGameShellFrameError) => void) | null = null;
  const shell = createThreeGameShell({
    ...(options.lookSpec !== undefined ? { lookSpec: options.lookSpec } : {}),
    ...(options.shellOptions ?? {}),
    ...(scaffoldRecipe && lookSpec == null ? {
      world: { ...resolveShellOptionsFromArtRecipe(scaffoldRecipe), ...options.shellOptions?.world },
    } : {}),
    // Starter live edits start over the authored world so "original" can restore it after reopening.
    ...(!bindStarterLiveRecipe && persistedRecipe ? resolveShellOptionsFromArtRecipe(persistedRecipe) : {}),
    container,
    auditOriginalGeometry: true,
    onFrameError: (info) => {
      handleShellFrameError?.(info);
      options.shellOptions?.onFrameError?.(info);
    },
  });

  const starterCraftQuality = resolveStarterCraftQuality(shell.renderer);
  const hasExplicitCamera = Boolean(
    options.shellOptions?.camera ||
    options.shellOptions?.cameraPosition ||
    options.shellOptions?.cameraLookAt ||
    options.shellOptions?.fov !== undefined,
  );
  const readViewportDims = (): { width: number; height: number } => ({
    width:
      Math.max(
        1,
        options.shellOptions?.width ||
        container?.clientWidth ||
        shell.domElement?.clientWidth ||
        (typeof window !== "undefined" ? window.innerWidth : 1280) ||
        1280,
      ),
    height:
      Math.max(
        1,
        options.shellOptions?.height ||
        container?.clientHeight ||
        shell.domElement?.clientHeight ||
        (typeof window !== "undefined" ? window.innerHeight : 720) ||
        720,
      ),
  });
  const motionPreference = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
  const effectiveReducedMotion = () => Boolean(tuningValues.reducedMotion ?? options.shellOptions?.reducedMotion) || Boolean(motionPreference?.matches);
  const starterCameraStager: CraftCameraStagerHandle | null =
    scaffoldRecipe && activeArtRecipe && !hasExplicitCamera
      ? createStarterCameraStager(activeArtRecipe, {
          initialShot: "opening",
          viewport: readViewportDims(),
          reducedMotion: effectiveReducedMotion(),
        })
      : null;
  let cameraOwnedByStarter = Boolean(starterCameraStager);
  let hasAppliedStarterCamera = false;
  const lastStarterCamPos = new THREE.Vector3();
  const lastStarterCamRotation = new THREE.Quaternion();
  let lastStarterCamFov = shell.camera.fov;
  let currentFocalObject: THREE.Object3D | null = null;
  let focalCraftFinish: CraftObjectFinishHandle | null = null;

  const checkStarterCameraOwnership = (): boolean => {
    if (hasAppliedStarterCamera && (
      shell.camera.position.distanceToSquared(lastStarterCamPos) > 1e-3 ||
      shell.camera.quaternion.angleTo(lastStarterCamRotation) > 1e-3 ||
      Math.abs(shell.camera.fov - lastStarterCamFov) > 1e-3
    )) cameraOwnedByStarter = false;
    return cameraOwnedByStarter;
  };

  const syncStarterCamera = (dt = 0): void => {
    if (!starterCameraStager || !checkStarterCameraOwnership()) return;
    const pose = dt > 0 ? starterCameraStager.step(dt) : starterCameraStager.evaluatePose();
    starterCameraStager.applyToCamera(shell.camera, pose);
    lastStarterCamPos.copy(shell.camera.position);
    lastStarterCamRotation.copy(shell.camera.quaternion);
    lastStarterCamFov = shell.camera.fov;
    hasAppliedStarterCamera = true;
  };
  if (cameraOwnedByStarter) {
    syncStarterCamera(0);
  }

  let phase: OriginalGamePhase = "menu";
  let tick = 0;
  let playElapsed = 0;
  let frameElapsed = 0;
  let accumSec = 0;
  let manualVerificationClock = false;
  let disposed = false;
  let ready = false;
  let assetsReadyFlag = !options.awaitAssetsReady;
  let stopWaitingForAssets: (() => void) | undefined;
  let assetsReadyPromise: Promise<void> = Promise.resolve();
  let statusText = "";
  let outcomeDetail: OriginalGameOutcomeDetail | null = null;
  const pushedEvents: string[] = [];
  const entityPropOverrides = new Map<string, Record<string, RuntimeEditablePropValue>>();
  const pendingEntityOverrides = new Map<string, Record<string, RuntimeEditablePropValue>>();
  let lastAppliedRevision = 0;
  const cameraEntityId = options.cameraEntityId?.trim() || "main-camera";
  const autoExposeEditableProps = options.autoExposeObjectEditableProps !== false;
  const exposeCameraEntity = options.exposeCameraEntity !== false;
  let liveArtRecipe: LiveArtRecipeBinding | null = null;

  const starterAudioEnabled =
    typeof options.starterAudio === "boolean"
      ? options.starterAudio
      : typeof options.starterAudio === "object" && options.starterAudio !== null
        ? options.starterAudio.enabled !== false
        : Boolean(scaffoldRecipe) && typeof options.audioTelemetry !== "function";
  const starterAudio: StarterEventAudioHandle | null = starterAudioEnabled
    ? createStarterEventAudio({
        recipe: activeArtRecipe,
        seed,
        ...(typeof options.starterAudio === "object" && options.starterAudio?.masterVolume !== undefined
          ? { masterVolume: options.starterAudio.masterVolume }
          : {}),
        ...(options.configuredAudioTracks !== undefined
          ? { configuredTracks: options.configuredAudioTracks }
          : {}),
      })
    : null;
  let starterMuted = false;
  let firstActionAudioFired = false;
  let clearedAudioFired = false;
  let failedAudioFired = false;
  const outcomePresentation: OriginalGameOutcomePresentation = options.outcomePresentation ?? (options.uiSurface ? "custom" : "shell");
  let customOutcomeAdapter: OriginalGameCustomOutcomeAdapter | null = options.customOutcome ?? null;
  let unsubRuntimeSessionEffects: (() => void) | undefined;

  const triggerTouchActionAudio = (actionId: string): void => {
    if (!starterAudio || starterAudio.hasExternalTrack(actionId)) return;
    if (resolveStarterAudioCue(actionId, activeArtRecipe)) starterAudio.triggerEvent(actionId);
    else if (!firstActionAudioFired) starterAudio.triggerEvent("first_action");
    firstActionAudioFired = true;
  };

  // --- Touch Action State ---
  const activeTouchActions = new Set<string>();
  const mobileTouchActions = new Map<string, Map<number, RuntimeInputActionFrameEvent>>();
  const runtimeInput = options.runtimeSession
    ? createRuntimeShellInput(options.runtimeSession, typeof window === "undefined" ? undefined : window)
    : null;
  const touchButtonById = new Map<string, HTMLButtonElement>();
  const touchPointerById = new Map<string, number>();

  const setTouchActionState = (actionId: string, active: boolean): void => {
    if (active && (disposed || phase !== "playing")) return;
    const currentlyActive = activeTouchActions.has(actionId);
    if (active === currentlyActive) return;
    if (active) {
      activeTouchActions.add(actionId);
      triggerTouchActionAudio(actionId);
    } else {
      activeTouchActions.delete(actionId);
    }
    const btn = touchButtonById.get(actionId);
    if (btn) {
      if (active) btn.setAttribute("data-active", "true");
      else btn.removeAttribute("data-active");
    }
    options.onTouchAction?.(actionId, active);
  };

  const releaseAllTouchActions = (): void => {
    touchPointerById.clear();
    for (const id of [...activeTouchActions]) {
      setTouchActionState(id, false);
    }
    for (const id of mobileTouchActions.keys()) options.onTouchAction?.(id, false);
    mobileTouchActions.clear();
    options.mobileControls?.reset?.();
  };

  const isTouchActionActive = (id: string) => activeTouchActions.has(id) || mobileTouchActions.has(id);

  // --- First-Gesture Web Audio Unlock ---
  let audioContext: AudioContext | null = null;
  let audioUnlockedOnce = false;
  let audioGestureCleanups: Array<() => void> = [];

  const removeAudioGestureListeners = (): void => {
    for (const fn of audioGestureCleanups) fn();
    audioGestureCleanups = [];
  };

  const unlockAudio = (): AudioContext | null => {
    if (disposed) return audioContext;
    if (!audioContext || audioContext.state === "closed") {
      const g = globalThis as unknown as {
        AudioContext?: new () => AudioContext;
        webkitAudioContext?: new () => AudioContext;
      };
      const Ctor = g.AudioContext ?? g.webkitAudioContext;
      if (typeof Ctor === "function") {
        try {
          audioContext = new Ctor();
        } catch {
          audioContext = null;
        }
      }
    }
    if (starterAudio && audioContext) {
      starterAudio.unlock(audioContext);
    } else if (audioContext && audioContext.state === "suspended" && typeof audioContext.resume === "function") {
      try {
        void Promise.resolve(audioContext.resume()).catch(() => {});
      } catch {
        // Ignore headless resume failures
      }
    }
    if (!audioUnlockedOnce) {
      audioUnlockedOnce = true;
      removeAudioGestureListeners();
      options.onAudioUnlock?.(audioContext ?? undefined);
    }
    return audioContext;
  };

  const setMuted = (nextMuted: boolean): void => {
    if (disposed) return;
    starterMuted = Boolean(nextMuted);
    starterAudio?.setMuted(starterMuted);
    if (muteBtnEl) {
      muteBtnEl.setAttribute("aria-pressed", String(starterMuted));
      muteBtnEl.textContent = starterMuted ? "×" : "♪";
    }
  };

  const isMuted = (): boolean => (starterAudio ? starterAudio.isMuted() : starterMuted);

  const triggerAudioEvent = (
    eventKind: StarterAudioEventKind | string,
    opts?: { readonly intensity?: number; readonly pitchScale?: number },
  ): boolean => {
    if (disposed || !starterAudio) return false;
    if (eventKind === "first_action" || eventKind === "action") {
      firstActionAudioFired = true;
    }
    return starterAudio.triggerEvent(eventKind, opts);
  };

  const attachAudioGestureListeners = (): void => {
    const target: EventTarget | null =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : container && typeof container.addEventListener === "function"
          ? container
          : null;
    if (!target) return;
    const onGesture = () => { unlockAudio(); };
    const events = ["pointerdown", "touchstart", "keydown"] as const;
    for (const ev of events) {
      target.addEventListener(ev, onGesture, { passive: true, capture: true } as AddEventListenerOptions);
      audioGestureCleanups.push(() => {
        target.removeEventListener(ev, onGesture, { capture: true } as EventListenerOptions);
      });
    }
  };

  // --- Tuning Management ---
  const getTuning = (): TConfig => ({ ...tuningValues }) as TConfig;

  const setTuning = (patch: Partial<TConfig> | Record<string, unknown>): TConfig => {
    if (disposed || !patch || typeof patch !== "object" || Array.isArray(patch)) return getTuning();
    const changedKeys: string[] = [];
    const runtimePatch: Record<string, number | boolean> = {};
    const hasSpecs = specByKey.size > 0;
    const hasInitialValues = Object.keys(tuningValues).length > 0;
    for (const [key, raw] of Object.entries(patch as Record<string, unknown>)) {
      if (!key || FORBIDDEN_KEYS.has(key)) continue;
      const spec = specByKey.get(key);
      let next: number | boolean | undefined;
      if (spec) {
        if (spec.type === "boolean") {
          if (typeof raw === "boolean") next = raw;
        } else if (spec.type === "number") {
          if (typeof raw === "number" && Number.isFinite(raw)) {
            next = snapToStepGrid(raw, spec.min, spec.max, spec.step);
          }
        }
      } else if (Object.prototype.hasOwnProperty.call(tuningValues, key)) {
        const existing = tuningValues[key];
        if (typeof existing === "boolean" && typeof raw === "boolean") next = raw;
        else if (typeof existing === "number" && typeof raw === "number" && Number.isFinite(raw)) next = raw;
      } else if (!hasSpecs && !hasInitialValues) {
        if (typeof raw === "boolean" || (typeof raw === "number" && Number.isFinite(raw))) next = raw;
      }
      if (next !== undefined && !Object.is(tuningValues[key], next)) {
        if (options.runtimeSession) runtimePatch[key] = next;
        else tuningValues[key] = next;
        changedKeys.push(key);
      }
    }
    if (changedKeys.length > 0) {
      if (options.runtimeSession) {
        const outcome = options.runtimeSession.applyEditCommand({
          operationId: `orig-tuning-${tick}-${changedKeys.join(",")}`,
          projectSessionEpoch: options.runtimeSession.getProjectSessionEpoch(),
          expectedDocumentRevision: options.runtimeSession.getDocumentRevision(),
          target: { kind: "param" },
          patch: runtimePatch,
          applyPolicy: "live",
          source: "slider",
        });
        if (!outcome.ack.ok || outcome.ack.applyPolicy !== "live") return getTuning();
        for (const [key, value] of Object.entries(outcome.ack.appliedProps)) {
          if (typeof value === "number" || typeof value === "boolean") tuningValues[key] = value;
        }
      }
      if (scaffoldRecipe && changedKeys.includes("reducedMotion")) syncReducedMotion();
      options.onTuningChange?.(getTuning(), changedKeys);
    }
    return getTuning();
  };

  const focalBoundsBox = new THREE.Box3();
  const focalBoundsSphere = new THREE.Sphere();
  const setFocalObject = (
    hero: THREE.Object3D | null,
    focalOpts?: { readonly occluders?: readonly THREE.Object3D[] },
  ): void => {
    focalCraftFinish?.dispose();
    focalCraftFinish = null;
    currentFocalObject = hero;
    shell.setFocalObject(hero, focalOpts);
    if (hero && scaffoldRecipe && activeArtRecipe) {
      focalCraftFinish = applyStarterFocusMaterialTuning(hero, activeArtRecipe, {
        scene: shell.scene,
        quality: starterCraftQuality,
        seed,
      });
    }
    if (hero && starterCameraStager && checkStarterCameraOwnership()) {
      computeVisibleObjectBounds(hero, focalBoundsBox);
      if (!focalBoundsBox.isEmpty()) {
        focalBoundsBox.getBoundingSphere(focalBoundsSphere);
        if (Number.isFinite(focalBoundsSphere.radius) && focalBoundsSphere.radius > 0) {
          starterCameraStager.setAnchor({
            position: [focalBoundsSphere.center.x, focalBoundsSphere.center.y, focalBoundsSphere.center.z],
            subjectRadius: Math.max(0.55, Math.min(3.2, focalBoundsSphere.radius)),
          });
          syncStarterCamera(0);
        }
      }
    }
  };

  // --- Floating Responsive HUD Overlay ---
  const domCleanups: Array<() => void> = [];
  let hudRoot: HTMLDivElement | null = null;
  let menuEl: HTMLDivElement | null = null;
  let topBarEl: HTMLDivElement | null = null;
  let statusEl: HTMLDivElement | null = null;
  let muteBtnEl: HTMLButtonElement | null = null;
  let outcomeEl: HTMLDivElement | null = null;
  let outcomeTitleEl: HTMLHeadingElement | null = null;
  let outcomeSummaryEl: HTMLParagraphElement | null = null;
  let outcomeReplayBtnEl: HTMLButtonElement | null = null;
  let errorEl: HTMLDivElement | null = null;
  let errorDetailEl: HTMLParagraphElement | null = null;
  let errorRestartBtnEl: HTMLButtonElement | null = null;
  let touchBarEl: HTMLDivElement | null = null;

  const syncReducedMotion = (): void => {
    const reduced = effectiveReducedMotion();
    shell.setReducedMotion(reduced);
    starterCameraStager?.setReducedMotion(reduced);
    hudRoot?.setAttribute("data-reduced-motion", String(reduced));
  };

  const syncStarterHudTheme = (): void => {
    if (!hudRoot || !scaffoldRecipe || !activeArtRecipe) return;
    applyStarterHudTheme(hudRoot, resolveStarterHudStyle(activeArtRecipe));
    hudRoot.setAttribute("data-reduced-motion", String(effectiveReducedMotion()));
  };

  let customUiSurfaceRoot: HTMLElement | null = null;
  const syncErrorDom = (): void => {
    if (!errorEl) return;
    if (!activeFrameError) {
      errorEl.hidden = true;
      errorEl.removeAttribute("data-pm-error-code");
      return;
    }
    errorEl.hidden = false;
    errorEl.setAttribute("data-pm-error-code", activeFrameError.code);
    if (errorDetailEl) {
      errorDetailEl.textContent = `[${activeFrameError.code}] ${activeFrameError.message}`;
    }
  };

  const syncHudDom = (): void => {
    container?.setAttribute("data-phase", phase);
    options.mobileControls?.setGameplayActive?.(phase === "playing" && !activeFrameError);
    syncErrorDom();
    const isEnd = phase === "cleared" || phase === "failed";
    if (outcomePresentation === "custom") {
      customOutcomeAdapter?.sync?.({
        phase,
        detail: outcomeDetail,
        restart,
      });
      const customRoot = customOutcomeAdapter?.getRootElement?.() ?? null;
      if (customRoot) {
        customRoot.setAttribute("data-pm-outcome-owner", "custom");
        if (!customRoot.getAttribute("data-pm-outcome")) {
          customRoot.setAttribute("data-pm-outcome", "true");
        }
      }
    }
    if (options.uiSurface) {
      const outTitle = isEnd ? (outcomeDetail?.title ?? (phase === "cleared" ? "挑战完成" : "本局结束")) : undefined;
      const outSummary = isEnd ? (outcomeDetail?.summary ?? outcomeDetail?.subtitle ?? undefined) : undefined;
      options.uiSurface.sync({
        phase,
        title: options.title,
        ...(options.subtitle ? { subtitle: options.subtitle } : {}),
        statusText: statusText.trim(),
        ...(outTitle ? { outcomeTitle: outTitle } : {}),
        ...(outSummary ? { outcomeSummary: outSummary } : {}),
      });
      return;
    }
    if (!hudRoot) return;
    hudRoot.setAttribute("data-phase", phase);
    if (menuEl) menuEl.hidden = phase !== "menu" || Boolean(activeFrameError);
    if (topBarEl) topBarEl.hidden = phase === "menu" || Boolean(activeFrameError);
    if (statusEl) {
      const trimmed = statusText.trim();
      statusEl.textContent = trimmed;
      statusEl.hidden = trimmed.length === 0;
    }
    if (outcomeEl) {
      outcomeEl.hidden = outcomePresentation !== "shell" || !isEnd || Boolean(activeFrameError);
    }
    if (isEnd && outcomePresentation === "shell") {
      if (outcomeTitleEl) {
        outcomeTitleEl.textContent =
          outcomeDetail?.title ?? (phase === "cleared" ? "挑战完成" : "本局结束");
      }
      if (outcomeSummaryEl) {
        const detailText = outcomeDetail?.summary ?? outcomeDetail?.subtitle ?? "";
        outcomeSummaryEl.textContent = detailText;
        outcomeSummaryEl.hidden = detailText.trim().length === 0;
      }
    }
    if (touchBarEl) {
      const mobileOnly = options.touchActionsMobileOnly !== false;
      const showTouch =
        phase === "playing" &&
        !activeFrameError &&
        (!mobileOnly || hasTouchInputCapability());
      const wasVisible = !touchBarEl.hidden;
      touchBarEl.hidden = !showTouch;
      if (wasVisible && !showTouch) {
        releaseAllTouchActions();
      }
    }
  };

  handleShellFrameError = (info: ThreeGameShellFrameError): void => {
    if (info.source === "render" && !info.renderHalted) return;
    const firstFault = activeFrameError === null;
    activeFrameError = info;
    accumSec = 0;
    syncErrorDom();
    if (firstFault) errorRestartBtnEl?.focus?.({ preventScroll: true });
    releaseAllTouchActions();
    runtimeInput?.reset();
    syncHudDom();
  };

  const registerCustomOutcome = (adapter: OriginalGameCustomOutcomeAdapter | null): void => {
    customOutcomeAdapter = adapter;
    syncHudDom();
  };

  const getOutcomeOwner = (): OriginalGameOutcomeOwnerInfo => {
    if (outcomePresentation === "custom") {
      const rootElement = customOutcomeAdapter?.getRootElement() ?? customUiSurfaceRoot?.querySelector<HTMLElement>(
        '[data-pm-outcome="true"], [data-pm-outcome-owner="custom"], [role="dialog"][aria-modal="true"]',
      ) ?? null;
      return {
        presentation: "custom",
        rootElement,
        restartButton: customOutcomeAdapter?.getRestartButton?.() ?? rootElement?.querySelector<HTMLElement>(
          '#btn-restart, [data-pm-control="restart"], [data-pressmake-restart]',
        ) ?? null,
      };
    }
    return {
      presentation: "shell",
      rootElement: outcomeEl,
      restartButton: outcomeReplayBtnEl,
    };
  };

  const mountHud = (): void => {
    const doc = container?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!container || !doc || typeof doc.createElement !== "function") return;

    const previousPhase = container.getAttribute("data-phase");
    domCleanups.push(() => {
      if (container.getAttribute("data-phase") !== phase) return;
      if (previousPhase === null) container.removeAttribute("data-phase");
      else container.setAttribute("data-phase", previousPhase);
    });
    const position = container.ownerDocument.defaultView?.getComputedStyle(container).position;
    if (container.style && (position === "static" || (!position && !container.style.position))) {
      container.style.position = "relative";
      domCleanups.push(() => {
        if (container.style.position === "relative") container.style.position = "";
      });
    }
    const buildErrorOverlay = (parent: HTMLElement): void => {
      errorEl = doc.createElement("div");
      errorEl.className = "pm-orig-error";
      errorEl.setAttribute("role", "alert");
      errorEl.setAttribute("aria-live", "assertive");
      errorEl.setAttribute("data-pm-error", "true");
      errorEl.hidden = true;

      const errorCard = doc.createElement("div");
      errorCard.className = "pm-orig-card pm-orig-error-card";

      const errorHeading = doc.createElement("h2");
      errorHeading.className = "pm-orig-title";
      errorHeading.textContent = "运行发生异常";
      errorCard.appendChild(errorHeading);

      errorDetailEl = doc.createElement("p");
      errorDetailEl.className = "pm-orig-subtitle";
      errorDetailEl.setAttribute("data-pm-error-message", "true");
      errorCard.appendChild(errorDetailEl);

      const errorRestartBtn = doc.createElement("button");
      errorRestartBtn.id = "btn-error-restart";
      errorRestartBtn.type = "button";
      errorRestartBtn.className = "pm-orig-btn-primary";
      errorRestartBtn.setAttribute("data-pm-control", "error-restart");
      errorRestartBtn.textContent = options.replayButtonLabel?.trim() || "重新开始";
      errorRestartBtn.style.minHeight = "46px";
      errorRestartBtn.style.minWidth = "148px";
      const onErrorRestartClick = () => {
        unlockAudio();
        restart(undefined, true);
        errorRestartBtn.blur?.();
      };
      errorRestartBtn.addEventListener("click", onErrorRestartClick);
      domCleanups.push(() => errorRestartBtn.removeEventListener("click", onErrorRestartClick));
      errorCard.appendChild(errorRestartBtn);
      errorRestartBtnEl = errorRestartBtn;

      errorEl.appendChild(errorCard);
      parent.appendChild(errorEl);
      domCleanups.push(() => {
        errorEl?.parentNode?.removeChild(errorEl);
        errorEl = null;
        errorDetailEl = null;
        errorRestartBtnEl = null;
      });
    };

    if (options.uiSurface) {
      domCleanups.push(mountHudStyles(doc));
      const mountedRoot = options.uiSurface.mount(container, {
        start: () => {
          unlockAudio();
          start();
        },
        pause,
        resume,
        restart: (nextSeed, autoPlay = true) => {
          unlockAudio();
          restart(nextSeed, autoPlay);
        },
      });
      customUiSurfaceRoot = mountedRoot ?? options.uiSurface.getRootElement?.() ?? null;
      buildErrorOverlay(container);
      domCleanups.push(() => {
        options.uiSurface?.dispose();
        customUiSurfaceRoot = null;
      });
      return;
    }
    domCleanups.push(mountHudStyles(doc));

    hudRoot = doc.createElement("div");
    hudRoot.className = "pm-orig-hud";
    hudRoot.setAttribute("data-pm-original-hud", "true");
    hudRoot.style.position = "absolute";
    hudRoot.style.inset = "0";
    hudRoot.style.pointerEvents = "none";
    hudRoot.style.overflow = "hidden";
    syncStarterHudTheme();

    // 1. Menu Overlay (non-intrusive bottom card, zero dark scrim blocking the focal 3D scene)
    menuEl = doc.createElement("div");
    menuEl.className = "pm-orig-menu";
    menuEl.setAttribute("data-pm-menu", "true");
    const menuCard = doc.createElement("div");
    menuCard.className = "pm-orig-card";

    const titleEl = doc.createElement("h1");
    titleEl.className = "pm-orig-title";
    titleEl.textContent = options.title;
    menuCard.appendChild(titleEl);

    if (options.subtitle && options.subtitle.trim()) {
      const subEl = doc.createElement("p");
      subEl.className = "pm-orig-subtitle";
      subEl.textContent = options.subtitle.trim();
      menuCard.appendChild(subEl);
    }

    if (options.controlsHintDesktop && options.controlsHintDesktop.trim()) {
      const hintDesktop = doc.createElement("p");
      hintDesktop.className = "pm-orig-hint pm-orig-hint-desktop";
      hintDesktop.textContent = options.controlsHintDesktop.trim();
      menuCard.appendChild(hintDesktop);
    }
    if (options.controlsHintMobile && options.controlsHintMobile.trim()) {
      const hintMobile = doc.createElement("p");
      hintMobile.className = "pm-orig-hint pm-orig-hint-mobile";
      hintMobile.textContent = options.controlsHintMobile.trim();
      menuCard.appendChild(hintMobile);
    }

    const startBtn = doc.createElement("button");
    startBtn.id = "btn-start";
    startBtn.type = "button";
    startBtn.className = "pm-orig-btn-primary";
    startBtn.setAttribute("data-pressmake-start", "true");
    startBtn.setAttribute("data-pm-control", "start");
    startBtn.textContent = options.startButtonLabel?.trim() || "开始游戏";
    startBtn.style.minHeight = "46px";
    startBtn.style.minWidth = "148px";
    const onStartClick = () => {
      unlockAudio();
      start();
      startBtn.blur?.();
    };
    startBtn.addEventListener("click", onStartClick);
    domCleanups.push(() => startBtn.removeEventListener("click", onStartClick));
    menuCard.appendChild(startBtn);
    menuEl.appendChild(menuCard);
    hudRoot.appendChild(menuEl);

    // 2. Top-Right HUD Bar (status pill + always-reachable >=44px #btn-hud-restart)
    topBarEl = doc.createElement("div");
    topBarEl.className = "pm-orig-topbar";
    topBarEl.hidden = true;

    statusEl = doc.createElement("div");
    statusEl.className = "pm-orig-status";
    statusEl.setAttribute("data-pm-status", "true");
    statusEl.setAttribute("data-pm-hud", "status");
    statusEl.hidden = true;
    topBarEl.appendChild(statusEl);

    const spacer = doc.createElement("div");
    spacer.className = "pm-orig-topbar-spacer";
    topBarEl.appendChild(spacer);

    if (starterAudio) {
      const muteBtn = doc.createElement("button");
      muteBtn.id = "btn-mute";
      muteBtn.type = "button";
      muteBtn.className = "pm-orig-btn-mute";
      muteBtn.setAttribute("data-pm-control", "mute");
      muteBtn.setAttribute("aria-label", "静音切换");
      muteBtn.setAttribute("aria-pressed", String(starterMuted));
      muteBtn.textContent = starterMuted ? "×" : "♪";
      muteBtn.style.minWidth = "44px";
      muteBtn.style.minHeight = "44px";
      const onMuteClick = () => {
        unlockAudio();
        setMuted(!isMuted());
        muteBtn.blur?.();
      };
      muteBtn.addEventListener("click", onMuteClick);
      domCleanups.push(() => muteBtn.removeEventListener("click", onMuteClick));
      topBarEl.appendChild(muteBtn);
      muteBtnEl = muteBtn;
    }

    const hudRestartBtn = doc.createElement("button");
    hudRestartBtn.id = "btn-hud-restart";
    hudRestartBtn.type = "button";
    hudRestartBtn.className = "pm-orig-btn-restart";
    hudRestartBtn.setAttribute("data-pm-control", "hud-restart");
    hudRestartBtn.textContent = options.restartButtonLabel?.trim() || "重开";
    hudRestartBtn.style.minWidth = "60px";
    hudRestartBtn.style.minHeight = "44px";
    const onHudRestartClick = () => {
      unlockAudio();
      restart(undefined, true);
      hudRestartBtn.blur?.();
    };
    hudRestartBtn.addEventListener("click", onHudRestartClick);
    domCleanups.push(() => hudRestartBtn.removeEventListener("click", onHudRestartClick));
    topBarEl.appendChild(hudRestartBtn);
    hudRoot.appendChild(topBarEl);

    // 3. Outcome Card (cleared / failed with #btn-restart)
    outcomeEl = doc.createElement("div");
    outcomeEl.className = "pm-orig-outcome";
    outcomeEl.setAttribute("role", "dialog");
    outcomeEl.setAttribute("aria-modal", "false");
    outcomeEl.setAttribute("data-pm-outcome", "true");
    outcomeEl.setAttribute("data-pm-outcome-owner", "shell");
    outcomeEl.hidden = true;

    const outcomeCard = doc.createElement("div");
    outcomeCard.className = "pm-orig-card";

    outcomeTitleEl = doc.createElement("h2");
    outcomeTitleEl.className = "pm-orig-title";
    outcomeTitleEl.textContent = "挑战完成";
    outcomeCard.appendChild(outcomeTitleEl);

    outcomeSummaryEl = doc.createElement("p");
    outcomeSummaryEl.className = "pm-orig-subtitle";
    outcomeSummaryEl.hidden = true;
    outcomeCard.appendChild(outcomeSummaryEl);

    const replayBtn = doc.createElement("button");
    replayBtn.id = "btn-restart";
    replayBtn.type = "button";
    replayBtn.className = "pm-orig-btn-primary";
    replayBtn.setAttribute("data-pm-control", "restart");
    replayBtn.textContent = options.replayButtonLabel?.trim() || "再来一局";
    replayBtn.style.minHeight = "46px";
    replayBtn.style.minWidth = "148px";
    const onReplayClick = () => {
      unlockAudio();
      restart(undefined, true);
      replayBtn.blur?.();
    };
    replayBtn.addEventListener("click", onReplayClick);
    domCleanups.push(() => replayBtn.removeEventListener("click", onReplayClick));
    outcomeCard.appendChild(replayBtn);
    outcomeReplayBtnEl = replayBtn;
    outcomeEl.appendChild(outcomeCard);
    hudRoot.appendChild(outcomeEl);

    buildErrorOverlay(hudRoot);

    // 4. Responsive Touch Action Buttons (>=44x44px, data-pm-action="<id>")
    const actions = options.touchActions ?? [];
    if (actions.length > 0) {
      touchBarEl = doc.createElement("div");
      touchBarEl.className = "pm-orig-touchbar touch-controls";
      touchBarEl.setAttribute("data-pm-touchbar", "true");
      touchBarEl.hidden = true;

      const leftGroup = doc.createElement("div");
      leftGroup.className = "pm-orig-touch-group pm-orig-touch-group-left";
      const rightGroup = doc.createElement("div");
      rightGroup.className = "pm-orig-touch-group pm-orig-touch-group-right";
      let leftCount = 0;
      let rightCount = 0;

      for (const action of actions) {
        if (touchButtonById.has(action.id)) continue;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "pm-orig-touch-btn";
        btn.setAttribute("data-pm-action", action.id);
        btn.setAttribute("data-pm-control", action.id);
        btn.setAttribute("data-pm-kind", action.kind ?? "button");
        if (action.accent) btn.setAttribute("data-accent", "true");
        btn.textContent = action.label;
        btn.style.minWidth = "52px";
        btn.style.minHeight = "48px";
        btn.style.touchAction = "none";
        touchButtonById.set(action.id, btn);

        const onPointerDown = (ev: PointerEvent) => {
          if (ev.button !== 0 || phase !== "playing" || touchPointerById.has(action.id)) return;
          unlockAudio();
          if (action.kind === "hold") ev.preventDefault?.();
          touchPointerById.set(action.id, ev.pointerId);
          try { btn.setPointerCapture?.(ev.pointerId); } catch { /* A window-level release still applies. */ }
          setTouchActionState(action.id, true);
        };
        const onPointerUp = (ev: PointerEvent) => {
          if (touchPointerById.get(action.id) !== ev.pointerId) return;
          touchPointerById.delete(action.id);
          setTouchActionState(action.id, false);
        };
        const onClick = (ev: MouseEvent) => {
          if (ev.detail !== 0 || phase !== "playing" || activeTouchActions.has(action.id)) return;
          unlockAudio();
          setTouchActionState(action.id, true);
          setTouchActionState(action.id, false);
        };

        btn.addEventListener("pointerdown", onPointerDown);
        btn.addEventListener("pointerup", onPointerUp);
        btn.addEventListener("pointercancel", onPointerUp);
        btn.addEventListener("lostpointercapture", onPointerUp);
        btn.addEventListener("click", onClick);
        domCleanups.push(() => {
          btn.removeEventListener("pointerdown", onPointerDown);
          btn.removeEventListener("pointerup", onPointerUp);
          btn.removeEventListener("pointercancel", onPointerUp);
          btn.removeEventListener("lostpointercapture", onPointerUp);
          btn.removeEventListener("click", onClick);
        });

        if (action.side === "left") {
          leftGroup.appendChild(btn);
          leftCount += 1;
        } else {
          rightGroup.appendChild(btn);
          rightCount += 1;
        }
      }

      if (leftCount > 0) touchBarEl.appendChild(leftGroup);
      if (rightCount > 0) touchBarEl.appendChild(rightGroup);
      hudRoot.appendChild(touchBarEl);
    }

    container.appendChild(hudRoot);
    domCleanups.push(() => {
      hudRoot?.parentNode?.removeChild(hudRoot);
      hudRoot = null;
      menuEl = null;
      topBarEl = null;
      statusEl = null;
      muteBtnEl = null;
      outcomeEl = null;
      outcomeTitleEl = null;
      outcomeSummaryEl = null;
      outcomeReplayBtnEl = null;
      touchBarEl = null;
      touchButtonById.clear();
    });

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onBlur = () => releaseAllTouchActions();
      const onPointerCapabilityChange = () => {
        syncHudDom();
      };
      const coarsePointerQuery = typeof window.matchMedia === "function"
        ? window.matchMedia("(pointer: coarse)")
        : undefined;
      const anyCoarsePointerQuery = typeof window.matchMedia === "function"
        ? window.matchMedia("(any-pointer: coarse)")
        : undefined;
      coarsePointerQuery?.addEventListener?.("change", onPointerCapabilityChange);
      anyCoarsePointerQuery?.addEventListener?.("change", onPointerCapabilityChange);
      const onResize = () => {
        syncHudDom();
        if (touchBarEl?.hidden) releaseAllTouchActions();
        if (starterCameraStager && cameraOwnedByStarter) {
          const dims = readViewportDims();
          starterCameraStager.setViewport(dims.width, dims.height);
          syncStarterCamera(0);
        }
      };
      const onKeyMute = (ev: KeyboardEvent) => {
        if (!starterAudio || ev.repeat || ev.code !== "KeyM") return;
        const target = ev.target as { tagName?: string } | null;
        if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
        unlockAudio();
        setMuted(!isMuted());
      };
      const onVisibilityChange = () => {
        if (doc.hidden) releaseAllTouchActions();
      };
      const onPointerRelease = (event: PointerEvent) => {
        for (const [id, pointer] of touchPointerById) {
          if (pointer !== event.pointerId) continue;
          touchPointerById.delete(id);
          setTouchActionState(id, false);
        }
      };
      window.addEventListener("blur", onBlur);
      window.addEventListener("resize", onResize);
      window.addEventListener("pointerup", onPointerRelease);
      window.addEventListener("pointercancel", onPointerRelease);
      if (starterAudio) window.addEventListener("keydown", onKeyMute);
      doc.addEventListener?.("visibilitychange", onVisibilityChange);
      domCleanups.push(() => {
        coarsePointerQuery?.removeEventListener?.("change", onPointerCapabilityChange);
        anyCoarsePointerQuery?.removeEventListener?.("change", onPointerCapabilityChange);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("resize", onResize);
        window.removeEventListener("pointerup", onPointerRelease);
        window.removeEventListener("pointercancel", onPointerRelease);
        if (starterAudio) window.removeEventListener("keydown", onKeyMute);
        doc.removeEventListener?.("visibilitychange", onVisibilityChange);
      });
    }
  };

  // --- Projection, Picking & Snapshot ---
  const collectProjectedEntries = (
    descriptors: readonly OriginalGameObjectDescriptor[] = [],
  ): Array<{
    readonly desc: OriginalGameObjectDescriptor;
    readonly projected: OriginalGameProjectionObject;
  }> => {
    const entries: Array<{ desc: OriginalGameObjectDescriptor; projected: OriginalGameProjectionObject }> = [];

    const declared: readonly OriginalGameObjectDescriptor[] =
      liveArtRecipe && !descriptors.some((item) => item.objectId === LIVE_ART_RECIPE_OBJECT_ID)
      ? [...descriptors, liveArtRecipe.descriptor]
      : descriptors;
    for (let i = 0; i < declared.length; i++) {
      const desc = declared[i]!;
      const objectId = desc.objectId.trim() || `object-${i}`;
      const kind = desc.kind.trim() || "prop";
      const label = desc.label.trim() || objectId;
      const assetSlotId = resolveDescriptorAssetSlotId(desc);

      let screenBounds = sanitizeNormalizedRect(desc.screenBounds);
      let worldPos: { readonly x: number; readonly y: number; readonly z: number } | undefined;
      let depth: number | undefined;
      let visible = desc.visible;

      if (desc.object3d) {
        const proj = projectObject3d(desc.object3d, shell.camera, shell.scene);
        worldPos = proj.worldPos;
        depth = proj.depth;
        visible = visible !== false && proj.visible;
        if (visible) {
          screenBounds ??= proj.screenBounds;
        } else {
          screenBounds = undefined;
        }
      }

      let editableProps: RuntimeEditablePropSpec[] | undefined;
      let props: Record<string, RuntimeEditablePropValue> | undefined;

      if (desc.object3d && autoExposeEditableProps) {
        const extracted = extractObject3dEditableState(desc.object3d);
        editableProps = mergeEditablePropSpecs(desc.editableProps, extracted.editableProps);
        props = {
          ...extracted.props,
          ...(desc.props ?? {}),
          ...(entityPropOverrides.get(objectId) ?? {}),
          ...(pendingEntityOverrides.get(objectId) ?? {}),
        };
      } else if (desc.editableProps || desc.props || entityPropOverrides.has(objectId) || pendingEntityOverrides.has(objectId)) {
        editableProps = desc.editableProps ? mergeEditablePropSpecs(desc.editableProps, []) : undefined;
        props = {
          ...(desc.props ?? {}),
          ...(entityPropOverrides.get(objectId) ?? {}),
          ...(pendingEntityOverrides.get(objectId) ?? {}),
        };
      }

      const projected: OriginalGameProjectionObject = {
        sceneId,
        objectId,
        kind,
        label,
        ...(screenBounds ? { screenBounds } : {}),
        ...(assetSlotId ? { assetSlotId } : {}),
        ...(desc.tuningKeys && desc.tuningKeys.length > 0 ? { tuningKeys: [...desc.tuningKeys] } : {}),
        ...(editableProps && editableProps.length > 0 ? { editableProps } : {}),
        ...(props && Object.keys(props).length > 0 ? { props } : {}),
        ...(desc.aliases && desc.aliases.length > 0 ? { aliases: [...desc.aliases] } : {}),
        ...(visible !== undefined ? { visible } : {}),
        ...(desc.pickable !== undefined ? { pickable: desc.pickable } : {}),
        ...(desc.parentId ? { parentId: desc.parentId } : {}),
        ...(worldPos ? { worldPos } : {}),
        ...(depth !== undefined ? { depth } : {}),
      };
      entries.push({ desc, projected });
    }
    return entries;
  };

  const buildCameraProjectionObject = (): OriginalGameProjectionObject => {
    const inferredCameraTuningKeys =
      options.cameraTuningKeys && options.cameraTuningKeys.length > 0
        ? [...options.cameraTuningKeys]
        : tuningSpecs
            .filter((spec) => /camera|chase|fov|orbit|zoom|reducedMotion/i.test(spec.key))
            .map((spec) => spec.key);
    const extraCameraProps: Record<string, RuntimeEditablePropValue> = {
      ...(entityPropOverrides.get(cameraEntityId) ?? {}),
    };
    const cameraState = extractCameraEditableState(
      shell.camera,
      options.cameraEditableProps,
      extraCameraProps,
    );
    return {
      sceneId,
      objectId: cameraEntityId,
      kind: "camera",
      label: options.cameraLabel?.trim() || "主镜头",
      pickable: false,
      visible: true,
      worldPos: {
        x: shell.camera.position.x,
        y: shell.camera.position.y,
        z: shell.camera.position.z,
      },
      ...(inferredCameraTuningKeys.length > 0 ? { tuningKeys: inferredCameraTuningKeys } : {}),
      editableProps: cameraState.editableProps,
      props: cameraState.props,
      aliases: ["camera", "lens", "镜头", "相机", "主镜头"],
    };
  };

  const getProjectionObjects = (): OriginalGameProjectionObject[] => {
    const entries = collectProjectedEntries(options.getState?.(ctx)?.objects).map((entry) => entry.projected);
    if (
      exposeCameraEntity &&
      !entries.some((entry) => entry.objectId === cameraEntityId || entry.kind === "camera")
    ) {
      entries.push(buildCameraProjectionObject());
    }
    return entries;
  };

  const applyObjectPatch = (
    entityId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    meta: RuntimeObjectPatchMeta = {},
  ): RuntimeObjectPatchAck => {
    const requestedRev =
      typeof meta.documentRevision === "number" &&
      Number.isSafeInteger(meta.documentRevision) &&
      meta.documentRevision >= 0
        ? meta.documentRevision
        : undefined;
    const operationId =
      typeof meta.operationId === "string" && meta.operationId.trim()
        ? meta.operationId.trim()
        : undefined;
    const requestedPolicy: RuntimeEditApplyPolicy = meta.applyPolicy ?? "live";

    if (disposed) {
      return {
        ok: false,
        ...(operationId ? { operationId } : {}),
        appliedRevision: lastAppliedRevision,
        entityId,
        appliedProps: {},
        props: {},
        applyPolicy: requestedPolicy,
        error: "Runtime instance has been disposed",
      };
    }

    if (requestedRev !== undefined && requestedRev < lastAppliedRevision) {
      return { ok: false, ...(operationId ? { operationId } : {}), appliedRevision: lastAppliedRevision,
        entityId, appliedProps: {}, props: {}, applyPolicy: requestedPolicy, error: "Stale runtime revision" };
    }
    const entries = collectProjectedEntries(options.getState?.(ctx)?.objects);
    const matchedEntry = entries.find((entry) => entry.projected.objectId === entityId);
    const isSyntheticCamera = !matchedEntry && exposeCameraEntity && entityId === cameraEntityId;
    const targetProjected = matchedEntry?.projected ?? (isSyntheticCamera ? buildCameraProjectionObject() : null);

    if (!targetProjected) {
      return {
        ok: false,
        ...(operationId ? { operationId } : {}),
        appliedRevision: lastAppliedRevision,
        entityId,
        appliedProps: {},
        props: {},
        applyPolicy: requestedPolicy,
        error: `Unknown runtime entity: ${entityId}`,
      };
    }

    const specs = targetProjected.editableProps ?? [];
    const { clean, rejectedKeys, effectivePolicy } = sanitizeRuntimePropPatch(rawPatch, specs);
    let applyPolicy: RuntimeEditApplyPolicy =
      requestedPolicy === "next_restart" || effectivePolicy === "next_restart" ? "next_restart" : "live";
    const appliedKeys = Object.keys(clean);

    if (appliedKeys.length === 0 || rejectedKeys.length > 0) {
      return {
        ok: false,
        ...(operationId ? { operationId } : {}),
        appliedRevision: lastAppliedRevision,
        entityId,
        appliedProps: {},
        props: { ...(targetProjected.props ?? {}) },
        applyPolicy,
        error:
          rejectedKeys.length > 0
            ? `Rejected undeclared or invalid props on "${entityId}": ${rejectedKeys.join(", ")}`
            : `No declared editable props matched on "${entityId}"`,
      };
    }

    if (options.runtimeSession) {
      const outcome = options.runtimeSession.applyEditCommand({
        operationId: operationId ?? `orig-obj-${entityId}-${tick}`,
        projectSessionEpoch: options.runtimeSession.getProjectSessionEpoch(),
        expectedDocumentRevision: requestedRev !== undefined ? requestedRev - 1 : options.runtimeSession.getDocumentRevision(),
        target: isSyntheticCamera ? { kind: "camera", entityId } : { kind: "entity_prop", entityId },
        patch: clean, applyPolicy, source: "stage_direct",
      });
      if (!outcome.ack.ok) return { ...outcome.ack, entityId, props: { ...(targetProjected.props ?? {}) } };
      applyPolicy = outcome.ack.applyPolicy;
      lastAppliedRevision = outcome.ack.appliedRevision;
      Object.assign(clean, outcome.ack.appliedProps);
    }
    const overrides = applyPolicy === "live" ? entityPropOverrides : pendingEntityOverrides;
    const prevOverrides = overrides.get(entityId) ?? {};
    const nextOverrides: Record<string, RuntimeEditablePropValue> = { ...prevOverrides, ...clean };
    overrides.set(entityId, nextOverrides);
    const recipeBinding = matchedEntry?.desc === liveArtRecipe?.descriptor ? liveArtRecipe : null;
    const switchesRecipe = recipeBinding && recipeBinding.getCurrentId() !== clean.artRecipeId;

    // Apply live directly to 3D scene / camera without restarting the active run!
    if (applyPolicy === "live") {
      const pending = pendingEntityOverrides.get(entityId);
      if (pending) {
        for (const key of appliedKeys) delete pending[key];
        if (Object.keys(pending).length === 0) pendingEntityOverrides.delete(entityId);
      }
      if (recipeBinding) {
        if (switchesRecipe) recipeBinding.apply(clean.artRecipeId);
      } else if (isSyntheticCamera || targetProjected.kind === "camera") {
        cameraOwnedByStarter = false;
        applyCameraEditablePatch(shell.camera, clean);
      } else if (matchedEntry?.desc.object3d) {
        applyObject3dEditablePatch(matchedEntry.desc.object3d, clean);
      }
    }

    // Mirror any patch keys that are also declared tuning parameters without restarting.
    const tuningMirror: Record<string, number | boolean> = {};
    for (const [k, v] of Object.entries(clean)) {
      if (applyPolicy === "live" && targetProjected.tuningKeys?.includes(k) && specByKey.has(k) && (typeof v === "number" || typeof v === "boolean")) {
        tuningMirror[k] = v;
      }
    }
    if (Object.keys(tuningMirror).length > 0) {
      if (options.runtimeSession) Object.assign(tuningValues, tuningMirror);
      else setTuning(tuningMirror);
    }

    const customReturned = applyPolicy === "live" ? options.onObjectPatch?.(entityId, clean, ctx, {
      ...(requestedRev !== undefined ? { documentRevision: requestedRev } : {}),
      ...(operationId ? { operationId } : {}),
      applyPolicy,
    }) : undefined;
    if (customReturned && typeof customReturned === "object") {
      entityPropOverrides.set(entityId, { ...nextOverrides, ...customReturned });
    }

    if (requestedRev !== undefined && requestedRev > lastAppliedRevision) {
      lastAppliedRevision = requestedRev;
    }

    if (applyPolicy === "live") {
      if (switchesRecipe && scaffoldRecipe) {
        const objects = options.getState?.(ctx)?.objects ?? [];
        for (const { objectId, object3d } of objects) {
          const override = entityPropOverrides.get(objectId);
          if (!object3d || !override) continue;
          const materialPatch: Record<string, RuntimeEditablePropValue> = {};
          for (const key of ["color", "roughness", "metalness", "opacity", "emissive"]) {
            if (Object.hasOwn(override, key)) materialPatch[key] = override[key]!;
          }
          applyObject3dEditablePatch(object3d, materialPatch);
        }
      }
      options.onFrame?.(ctx, 0, frameElapsed);
      shell.render(0);
    }

    const updatedTarget = isSyntheticCamera
      ? buildCameraProjectionObject()
      : collectProjectedEntries(options.getState?.(ctx)?.objects).find((e) => e.projected.objectId === entityId)?.projected;
    const finalProps: Record<string, RuntimeEditablePropValue> = {
      ...(updatedTarget?.props ?? targetProjected.props ?? {}),
      ...(entityPropOverrides.get(entityId) ?? {}),
      ...(pendingEntityOverrides.get(entityId) ?? {}),
    };

    return {
      ok: true,
      ...(operationId ? { operationId } : {}),
      appliedRevision: lastAppliedRevision,
      entityId,
      appliedProps: { ...clean },
      props: finalProps,
      applyPolicy,
    };
  };

  const pickAtNormalized = (normX: number, normY: number): OriginalGameProjectionObject | null => {
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
    if (normX < 0 || normX > 1 || normY < 0 || normY > 1) return null;

    const entries = collectProjectedEntries(options.getState?.(ctx)?.objects);
    const entriesById = new Map(entries.map(entry => [entry.projected.objectId, entry.projected]));
    const entriesByObject = new Map(entries.map(entry => [entry.desc.object3d, entry.projected]));
    const matchByObject = (obj: THREE.Object3D): OriginalGameProjectionObject | undefined => {
      for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
        const found = entriesByObject.get(cur);
        if (found) return found;
      }
      return undefined;
    };

    for (const hit of shell.pickAllAtNormalized(normX, normY, { includeUntagged: true })) {
      const tagged = resolveStageSelectable(hit.hitObject);
      const declared = matchByObject(hit.hitObject) ?? (tagged ? entriesById.get(tagged.objectId) : undefined);
      if (declared) {
        if (declared.pickable !== false && declared.visible !== false) return declared;
        continue;
      }
      if (!tagged) continue;
      const metaSlot = typeof tagged.metadata.assetSlotId === "string" && tagged.metadata.assetSlotId.trim()
        ? tagged.metadata.assetSlotId.trim()
        : resolveAssetSlotIdFromObject(hit.hitObject);
      const proj = projectObject3d(tagged.object, shell.camera, shell.scene);
      return {
        sceneId,
        objectId: tagged.objectId,
        kind: tagged.kind,
        label: tagged.label,
        ...(proj.screenBounds ? { screenBounds: proj.screenBounds } : {}),
        ...(metaSlot ? { assetSlotId: metaSlot } : {}),
        visible: proj.visible,
        worldPos: proj.worldPos,
        depth: proj.depth,
      };
    }

    // Fallback for projected overlays and taps just outside a small selectable.
    const candidates: Array<{
      readonly obj: OriginalGameProjectionObject;
      readonly exact: boolean;
      readonly depth: number;
      readonly area: number;
    }> = [];
    for (const { projected } of entries) {
      if (projected.pickable === false || projected.visible === false) continue;
      const b = projected.screenBounds;
      if (!b || b.w <= 0 || b.h <= 0) continue;
      const exact = normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
      const padded =
        exact ||
        (normX >= b.x - PICK_FALLBACK_PADDING &&
          normX <= b.x + b.w + PICK_FALLBACK_PADDING &&
          normY >= b.y - PICK_FALLBACK_PADDING &&
          normY <= b.y + b.h + PICK_FALLBACK_PADDING);
      if (!padded) continue;
      candidates.push({
        obj: projected,
        exact,
        depth: projected.depth ?? Number.POSITIVE_INFINITY,
        area: b.w * b.h,
      });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      if (Math.abs(a.depth - b.depth) > 1e-4) return a.depth - b.depth;
      return a.area - b.area;
    });
    return candidates[0]!.obj;
  };

  const getSnapshot = (): OriginalGameSnapshot => {
    const worldTel = shell.getTelemetry();
    const state = options.getState?.(ctx) ?? undefined;
    const metrics: Record<string, number | string | boolean> = {
      rendererBackend: shell.renderer.capabilities?.isWebGL2 ? "webgl2" : "unknown",
      degraded: disposed || !worldTel.postProcessActive || shell.renderer.getContext?.()?.isContextLost?.() === true,
      lookPreset: worldTel.lookPreset,
      postProcessActive: worldTel.postProcessActive,
      iblLoaded: worldTel.iblLoaded && shell.scene.environmentIntensity > 0,
      renderCapabilityTier: worldTel.tier,
    };
    if (options.runtimeSession) {
      const rtDiag = options.runtimeSession.getDiagnostics();
      metrics.runtimeCapabilityMode = rtDiag.capabilityMode;
      metrics.runtimeVerificationCoverage = rtDiag.verificationCoverage;
    }
    if (state?.metrics) {
      for (const [key, val] of Object.entries(state.metrics)) {
        if (FORBIDDEN_KEYS.has(key) || RESERVED_SNAPSHOT_METRICS.has(key)) continue;
        if (typeof val === "boolean" || typeof val === "string") {
          metrics[key] = val;
        } else if (typeof val === "number" && Number.isFinite(val)) {
          metrics[key] = val;
        }
      }
    }
    const audioTelemetryProvider =
      typeof options.audioTelemetry === "function"
        ? options.audioTelemetry
        : starterAudio
          ? () => starterAudio.getAudioTelemetry()
          : null;
    if (audioTelemetryProvider) {
      try {
        const audioTel = audioTelemetryProvider();
        if (audioTel && typeof audioTel === "object") {
          if (typeof audioTel.audioMuted === "boolean") metrics.audioMuted = audioTel.audioMuted;
          if (typeof audioTel.audioUnlocked === "boolean") metrics.audioUnlocked = audioTel.audioUnlocked;
          if (typeof audioTel.audioContextState === "string" && audioTel.audioContextState.length > 0) {
            metrics.audioContextState = audioTel.audioContextState;
          }
          if (typeof audioTel.audioCueCount === "number" && Number.isFinite(audioTel.audioCueCount)) {
            metrics.audioCueCount = audioTel.audioCueCount;
          }
          if (typeof audioTel.audioPeakDelta === "number" && Number.isFinite(audioTel.audioPeakDelta)) {
            metrics.audioPeakDelta = audioTel.audioPeakDelta;
          }
          if (typeof audioTel.audioOutputPeak === "number" && Number.isFinite(audioTel.audioOutputPeak)) {
            metrics.audioOutputPeak = audioTel.audioOutputPeak;
          }
        }
      } catch {
        // Keep snapshots resilient if audio telemetry provider throws
      }
    }

    const recentEvents: string[] = [...pushedEvents];
    if (state?.recentEvents) {
      for (const ev of state.recentEvents) {
        if (typeof ev === "string") recentEvents.push(ev);
      }
    }
    const trimmedEvents =
      recentEvents.length > MAX_RECENT_EVENTS
        ? recentEvents.slice(recentEvents.length - MAX_RECENT_EVENTS)
        : recentEvents;

    const objects: OriginalGameSnapshotObject[] = collectProjectedEntries(state?.objects).map(({ projected }) => ({
      sceneId: projected.sceneId,
      objectId: projected.objectId,
      kind: projected.kind,
      label: projected.label,
      ...(projected.screenBounds ? { screenBounds: projected.screenBounds } : {}),
    }));

    const rtSnap = options.runtimeSession?.snapshot();
    const assetSlotsMap: Record<string, Record<string, unknown>> | undefined = rtSnap?.assetSlots
      ? Object.fromEntries(Object.entries(rtSnap.assetSlots).map(([k, v]) => [k, { ...v }]))
      : undefined;

    return {
      schemaVersion: 1,
      phase,
      sceneId,
      tick,
      elapsedSec: Number(playElapsed.toFixed(4)),
      seed,
      metrics,
      recentEvents: trimmedEvents,
      objects,
      ...(rtSnap ? {
        paramValues: rtSnap.paramValues,
        entityProps: rtSnap.entityProps,
        ...(assetSlotsMap ? { assetSlots: assetSlotsMap } : {}),
      } : {}),
    };
  };

  const getStateSummary = (): OriginalGameStateSummary => {
    const dom = shell.domElement;
    const cssWidth =
      container?.clientWidth ||
      dom?.clientWidth ||
      (typeof window !== "undefined" ? window.innerWidth : 1280) ||
      1280;
    const cssHeight =
      container?.clientHeight ||
      dom?.clientHeight ||
      (typeof window !== "undefined" ? window.innerHeight : 720) ||
      720;
    const dpr =
      typeof shell.renderer.getPixelRatio === "function" ? shell.renderer.getPixelRatio() : 1;
    return {
      sceneId,
      seed,
      phase,
      tick,
      viewport: { cssWidth, cssHeight, dpr },
    };
  };

  const runSelfTests = (): OriginalGameSelfTestResult | Promise<OriginalGameSelfTestResult> => {
    if (options.runSelfTests) {
      return options.runSelfTests(ctx);
    }
    const snap = getSnapshot();
    const checks: OriginalGameSelfTestEntry[] = [
      { name: "runtime_ready", passed: ready && !disposed },
      {
        name: "snapshot_schema_valid",
        passed:
          snap.schemaVersion === 1 &&
          typeof snap.sceneId === "string" &&
          snap.sceneId.length > 0 &&
          Number.isSafeInteger(snap.seed) &&
          Number.isSafeInteger(snap.tick) &&
          snap.tick >= 0,
      },
    ];
    const ok = checks.every((c) => c.passed);
    return { ok, passed: ok, results: checks };
  };

  // --- Lifecycle Phase Machine ---
  const setPhase = (next: OriginalGamePhase, detail?: OriginalGameOutcomeDetail): void => {
    if (disposed) return;
    const prevPhase = phase;
    if (next !== "playing") {
      releaseAllTouchActions();
    }
    phase = next;
    if (next === "cleared" || next === "failed") {
      outcomeDetail = detail ?? null;
      if (starterCameraStager && cameraOwnedByStarter) {
        starterCameraStager.setShot("climax_result", { durationSec: 0.75 });
      }
      if (starterAudio && prevPhase !== next) {
        if (next === "cleared" && !clearedAudioFired) {
          clearedAudioFired = true;
          starterAudio.triggerEvent("success");
        } else if (next === "failed" && !failedAudioFired) {
          failedAudioFired = true;
          starterAudio.triggerEvent("failure");
        }
      }
    } else {
      outcomeDetail = null;
      if (starterCameraStager && cameraOwnedByStarter && prevPhase !== next) {
        starterCameraStager.setShot(next === "menu" ? "opening" : "core_action", { durationSec: 0.55 });
      }
    }
    syncHudDom();
    if ((next === "cleared" || next === "failed") && prevPhase !== next && !activeFrameError) {
      const focusTarget = getOutcomeOwner().restartButton;
      if (focusTarget && typeof focusTarget.focus === "function") {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch {
          // Ignore focus failures in headless or mock DOM environments
        }
      }
    }
  };

  const setStatusText = (text: string): void => {
    statusText = text;
    syncHudDom();
  };

  const pushEvent = (event: string): void => {
    if (!event) return;
    pushedEvents.push(event);
    if (pushedEvents.length > MAX_RECENT_EVENTS) {
      pushedEvents.splice(0, pushedEvents.length - MAX_RECENT_EVENTS);
    }
    if (starterAudio && phase === "playing") {
      starterAudio.triggerEvent(event);
    }
  };

  const applyPersistedOverridesToScene = (): void => {
    if (entityPropOverrides.size === 0) return;
    const currentEntries = collectProjectedEntries(options.getState?.(ctx)?.objects);
    const overrides = [...entityPropOverrides];
    // Apply the world style first so authored object edits retain their priority.
    const worldIndex = overrides.findIndex(([id]) => id === LIVE_ART_RECIPE_OBJECT_ID);
    if (worldIndex > 0) overrides.unshift(overrides.splice(worldIndex, 1)[0]!);
    for (const [entityId, rawPatch] of overrides) {
      const entry = currentEntries.find((item) => item.projected.objectId === entityId);
      const isCam = entityId === cameraEntityId || entry?.projected.kind === "camera";
      if (!isCam && !entry) continue;
      const targetProjected = isCam ? (entry?.projected ?? buildCameraProjectionObject()) : entry!.projected;
      const specs = targetProjected.editableProps ?? [];
      const sanitized = sanitizeRuntimePropPatch(rawPatch, specs).clean;
      entityPropOverrides.set(entityId, { ...sanitized });
      if (Object.keys(sanitized).length === 0) continue;
      if (entry?.desc === liveArtRecipe?.descriptor && liveArtRecipe) {
        if (liveArtRecipe.getCurrentId() !== sanitized.artRecipeId) liveArtRecipe.apply(sanitized.artRecipeId);
      } else if (isCam) {
        cameraOwnedByStarter = false;
        applyCameraEditablePatch(shell.camera, sanitized);
      } else if (entry?.desc.object3d) applyObject3dEditablePatch(entry.desc.object3d, sanitized);
      const keys = targetProjected.tuningKeys;
      const tuningPatch: Record<string, number | boolean> = {};
      for (const [key, value] of Object.entries(sanitized)) {
        if (keys?.includes(key) && specByKey.has(key) && (typeof value === "number" || typeof value === "boolean")) {
          tuningPatch[key] = value;
        }
      }
      if (Object.keys(tuningPatch).length > 0) setTuning(tuningPatch);
      const customReturned = options.onObjectPatch?.(entityId, sanitized, ctx, { applyPolicy: "live" });
      if (customReturned && typeof customReturned === "object") {
        entityPropOverrides.set(entityId, { ...sanitized, ...customReturned });
      }
    }
  };

  const performReset = (nextSeed: number | undefined, autoPlay: boolean): OriginalGameSnapshot => {
    if (disposed) return getSnapshot();
    const hadError = activeFrameError !== null || shell.getFrameError() !== null;
    if (typeof nextSeed === "number" && Number.isSafeInteger(nextSeed)) {
      seed = nextSeed;
    }
    releaseAllTouchActions();
    tick = 0;
    playElapsed = 0;
    frameElapsed = 0;
    accumSec = 0;
    pushedEvents.length = 0;
    outcomeDetail = null;
    statusText = "";
    firstActionAudioFired = false;
    clearedAudioFired = false;
    failedAudioFired = false;
    starterAudio?.reset(seed);
    rng = createSeededRng(seed);
    phase = autoPlay ? "playing" : "menu";
    if (starterCameraStager && cameraOwnedByStarter) {
      starterCameraStager.setShot(autoPlay ? "core_action" : "opening", { immediate: true });
      syncStarterCamera(0);
    }
    try {
      options.runtimeSession?.restart({ seed });
      runtimeInput?.reset();
      if (options.runtimeSession) for (const key of Object.keys(tuningValues)) {
        const value = options.runtimeSession.getParam(key);
        if (typeof value === "number" || typeof value === "boolean") tuningValues[key] = value;
      }
      if (scaffoldRecipe) syncReducedMotion();
      options.onReset?.(ctx, seed);
      // Reapply declared overrides after reset; queued patches must not affect the old run.
      for (const [id, patch] of pendingEntityOverrides) {
        entityPropOverrides.set(id, { ...entityPropOverrides.get(id), ...patch });
      }
      pendingEntityOverrides.clear();
      applyPersistedOverridesToScene();
      if (autoPlay && phase === "playing") {
        options.onStart?.(ctx);
      }
      options.onFrame?.(ctx, 0, 0);
      shell.render(0);
      activeFrameError = null;
      shell.clearFrameError();
      syncHudDom();
      samplePlaytestTick();
      return getSnapshot();
    } catch (err) {
      if (!ready && !hadError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const info: ThreeGameShellFrameError = {
        code: SHELL_FRAME_ERROR_CODE,
        source: "frame",
        message,
        error: err,
        consecutiveRenderErrors: activeFrameError?.consecutiveRenderErrors ?? 0,
        renderHalted: activeFrameError?.renderHalted ?? false,
        timestamp: Date.now(),
      };
      activeFrameError = info;
      accumSec = 0;
      releaseAllTouchActions();
      console.error(`[${SHELL_FRAME_ERROR_CODE}] Recovery reset failed: ${message}`, err);
      syncHudDom();
      return getSnapshot();
    }
  };

  const start = (): void => {
    if (disposed) return;
    if (phase === "playing") return;
    if (phase === "paused") {
      phase = "playing";
      accumSec = 0;
      syncHudDom();
      return;
    }
    performReset(undefined, true);
  };

  const pause = (): void => {
    if (disposed || phase !== "playing") return;
    releaseAllTouchActions();
    phase = "paused";
    syncHudDom();
  };

  const resume = (): void => {
    if (disposed || phase !== "paused") return;
    phase = "playing";
    accumSec = 0;
    syncHudDom();
  };

  const restart = (nextSeed?: number, autoPlay = true): OriginalGameSnapshot =>
    performReset(nextSeed, autoPlay);

  const reset = (nextSeed?: number, autoPlay = false): OriginalGameSnapshot =>
    performReset(nextSeed, autoPlay);

  const supportsDeterministicStep = Boolean(options.runtimeSession || options.onFixedStep &&
    (options.onDeterministicActions || options.onRestoreBookmark || options.mobileControls || options.uiSurface));
  const supportsBookmarkRestore = Boolean(options.runtimeSession || options.onRestoreBookmark);

  const normalizeStepActions = (
    rawActions?: readonly RuntimeInputActionFrameEvent[],
  ): RuntimeInputActionFrameEvent[] => {
    if (!Array.isArray(rawActions) || rawActions.length === 0) return [];
    const out: RuntimeInputActionFrameEvent[] = [];
    for (const item of rawActions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (typeof item.actionId !== "string" || item.actionId.trim().length === 0) continue;
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) continue;
      out.push({
        tick: typeof item.tick === "number" && Number.isSafeInteger(item.tick) ? item.tick : tick + 1,
        actionId: item.actionId.trim(),
        value: item.value,
        ...(typeof item.pressed === "boolean" ? { pressed: item.pressed } : {}),
        ...(typeof item.released === "boolean" ? { released: item.released } : {}),
        ...(typeof item.x === "number" && Number.isFinite(item.x) ? { x: item.x } : {}),
        ...(typeof item.y === "number" && Number.isFinite(item.y) ? { y: item.y } : {}),
        ...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : { sourceDevice: "replay" as const }),
      });
    }
    return out;
  };

  const drainMobileControlFrames = (forTick: number, endOfTick: Array<() => void>): RuntimeInputActionFrameEvent[] => {
    const frames: RuntimeInputActionFrameEvent[] = [];
    const pressedThisTick = new Set<string>();
    for (const ev of options.mobileControls?.drainTickActions() ?? []) {
      if (!ev || ev.phase === "aiming" || (ev.cancelled && !ev.released)) continue;
      if (typeof ev.actionId !== "string" || !ev.actionId.trim()) continue;
      const frame: RuntimeInputActionFrameEvent = {
        tick: forTick,
        actionId: ev.actionId.trim(),
        value: Number.isFinite(ev.value) ? ev.value : 0,
        ...(typeof ev.pressed === "boolean" ? { pressed: ev.pressed } : {}),
        ...(typeof ev.released === "boolean" ? { released: ev.released } : {}),
        ...(typeof ev.x === "number" && Number.isFinite(ev.x) ? { x: ev.x } : {}),
        ...(typeof ev.y === "number" && Number.isFinite(ev.y) ? { y: ev.y } : {}),
        ...(Number.isSafeInteger(ev.pointerId) ? { pointerId: ev.pointerId! } : {}),
        ...(typeof ev.clientX === "number" && Number.isFinite(ev.clientX) ? { clientX: ev.clientX } : {}),
        ...(typeof ev.clientY === "number" && Number.isFinite(ev.clientY) ? { clientY: ev.clientY } : {}),
        sourceDevice: "touch",
      };
      frames.push(frame);
      const id = frame.actionId;
      const pointerId = ev.pointerId ?? -1;
      if (ev.pressed) {
        const previous = mobileTouchActions.get(id);
        if (previous) previous.set(pointerId, frame);
        else {
          mobileTouchActions.set(id, new Map([[pointerId, frame]]));
          if (phase === "playing") triggerTouchActionAudio(id);
          options.onTouchAction?.(id, true);
        }
        pressedThisTick.add(id);
      } else if (ev.released) {
        const pressed = mobileTouchActions.get(id)?.get(pointerId);
        const release = () => {
          const active = mobileTouchActions.get(id);
          if (!pressed || active?.get(pointerId) !== pressed) return;
          active.delete(pointerId);
          if (active.size > 0) return;
          mobileTouchActions.delete(id);
          options.onTouchAction?.(id, false);
        };
        // Legacy fixed-step callbacks sample held booleans. Keep a fast pulse active for this tick.
        if (pressedThisTick.has(id)) endOfTick.push(release);
        else release();
      }
    }
    return frames;
  };

  const step = (ticks = 1, rawActions?: readonly RuntimeInputActionFrameEvent[]): OriginalGameSnapshot => {
    if (disposed || activeFrameError || shell.isSimulationLocked()) return getSnapshot();
    const count = Number.isFinite(ticks) ? Math.max(0, Math.min(600, Math.floor(ticks))) : 0;
    const normalizedActions = normalizeStepActions(rawActions);
    let advanced = 0;
    for (; advanced < count; advanced++) {
      if (phase !== "playing" || disposed) break;
      tick += 1;
      playElapsed += FIXED_DT;
      const tickActions = normalizedActions.filter((a) => a.tick === tick);
      const endOfTick: Array<() => void> = [];
      const mobileFrames = drainMobileControlFrames(tick, endOfTick);
      if (options.runtimeSession) {
        const liveSample = runtimeInput?.sample(activeTouchActions, mobileFrames) ?? mobileFrames;
        const merged = tickActions.length > 0 ? [...liveSample, ...tickActions] : liveSample;
        options.runtimeSession.step(merged, FIXED_DT);
      }
      const dispatchedActions = mobileFrames.length > 0 ? [...mobileFrames, ...tickActions] : tickActions;
      if (dispatchedActions.length > 0) {
        options.onDeterministicActions?.(dispatchedActions, ctx);
      }
      options.uiSurface?.step?.(FIXED_DT * 1000);
      options.onFixedStep?.(ctx, FIXED_DT, playElapsed);
      for (const release of endOfTick) release();
      samplePlaytestTick();
    }
    const frameDelta = advanced * FIXED_DT;
    frameElapsed += frameDelta;
    options.runtimeSession?.present(1);
    syncStarterCamera(frameDelta);
    options.onFrame?.(ctx, frameDelta, frameElapsed);
    shell.render(frameDelta);
    return getSnapshot();
  };

  const restoreBookmark = (bookmark: RuntimeReplayBookmark | Record<string, unknown>): boolean => {
    if (disposed || activeFrameError || shell.isSimulationLocked() || !supportsBookmarkRestore) return false;
    if (!bookmark || typeof bookmark !== "object" || Array.isArray(bookmark)) return false;
    const rec = bookmark as Record<string, unknown>;
    const targetTick = rec.tick;
    if (typeof targetTick !== "number" || !Number.isSafeInteger(targetTick) || targetTick < 0) {
      return false;
    }

    if (options.runtimeSession) {
      const registered =
        typeof rec.bookmarkId === "string" && rec.bookmarkId.trim().length > 0
          ? options.runtimeSession.getBookmark(rec.bookmarkId.trim())
          : undefined;
      if (registered && (registered.tick !== targetTick || registered.seed !== seed ||
        registered.documentRevision !== options.runtimeSession.getDocumentRevision())) return false;
      const rawSessionSnapshot = registered?.sessionSnapshot;
      if (!rawSessionSnapshot) {
        if (!options.onRestoreBookmark) return false;
      } else {
        try {
          options.runtimeSession.forkFromBookmark(registered!);
          if (options.onRestoreBookmark?.(bookmark, ctx) === false) return false;
          options.runtimeSession.restore(rawSessionSnapshot);
        } catch {
          return false;
        }
        const restored = options.runtimeSession.snapshot();
        if (restored.tick !== targetTick) {
          return false;
        }
        releaseAllTouchActions();
        runtimeInput?.reset();
        tick = restored.tick;
        playElapsed = restored.elapsedSec;
        seed = restored.seed;
        rng = createSeededRng(seed);
        accumSec = 0;
        outcomeDetail = null;
        phase = "playing";
        for (const key of Object.keys(tuningValues)) {
          const val = options.runtimeSession.getParam(key);
          if (typeof val === "number" || typeof val === "boolean") tuningValues[key] = val;
        }
        syncHudDom();
        options.runtimeSession.present(1);
        options.onFrame?.(ctx, 0, frameElapsed);
        shell.render(0);
        return true;
      }
    }

    if (!options.onRestoreBookmark) return false;
    if (options.onRestoreBookmark(bookmark, ctx) === false) {
      return false;
    }
    releaseAllTouchActions();
    runtimeInput?.reset();
    tick = targetTick;
    playElapsed =
      typeof rec.elapsedSec === "number" && Number.isFinite(rec.elapsedSec) && rec.elapsedSec >= 0
        ? rec.elapsedSec
        : targetTick * FIXED_DT;
    if (typeof rec.seed === "number" && Number.isSafeInteger(rec.seed)) {
      seed = rec.seed;
      rng = createSeededRng(seed);
    }
    accumSec = 0;
    outcomeDetail = null;
    phase = "playing";
    syncHudDom();
    options.onFrame?.(ctx, 0, frameElapsed);
    shell.render(0);
    return true;
  };

  const ctx: OriginalThreeGameContext<TConfig> = {
    shell,
    scene: shell.scene,
    camera: shell.camera,
    renderer: shell.renderer,
    container,
    get phase() {
      return phase;
    },
    get seed() {
      return seed;
    },
    get sceneId() {
      return sceneId;
    },
    get tick() {
      return tick;
    },
    get elapsed() {
      return playElapsed;
    },
    rng: random,
    get tuning() {
      return getTuning();
    },
    get reducedMotion() {
      return effectiveReducedMotion();
    },
    get audioContext() {
      return audioContext;
    },
    get artRecipe() {
      return activeArtRecipe;
    },
    getTuning,
    setTuning,
    setFocalObject,
    getOccluders: () => shell.getOccluders(),
    setPhase,
    setStatusText,
    registerCustomOutcome,
    getOutcomeOwner,
    pushEvent,
    isTouchActionActive,
    unlockAudio,
    setMuted,
    isMuted,
    triggerAudioEvent,
    start,
    pause,
    resume,
    restart,
    reset,
  };

  // --- Install Authoritative window.__PRESSMAKE__ Hook ---
  const hookHost: Record<string, unknown> =
    typeof window !== "undefined"
      ? (window as unknown as Record<string, unknown>)
      : (globalThis as unknown as Record<string, unknown>);
  const hookState = {
    hadPrevious: Object.hasOwn(hookHost, "__PRESSMAKE__"),
    previous: hookHost.__PRESSMAKE__,
    disposed: false,
  };

  const beginDeterministicVerification = (): void => {
    if (!supportsDeterministicStep) {
      throw new Error(
        "Deterministic window.__PRESSMAKE__.step() is unsupported for legacy games without a controlled runtime declaration",
      );
    }
    manualVerificationClock = true;
  };

  const installedHook: PressMakeOriginalGameHook<TConfig> = {
    schemaVersion: 1,
    getSnapshot,
    getProjectionObjects,
    pickAtNormalized,
    start,
    reset: (nextSeed?: number) => {
      reset(nextSeed, false);
    },
    restart,
    beginDeterministicVerification,
    ...((options.uiSurface || options.mobileControls) && supportsDeterministicStep ? {
      setAutomaticStep: (enabled: boolean) => {
        manualVerificationClock = !enabled;
        accumSec = 0;
      },
    } : {}),
    get step() { return manualVerificationClock ? step : undefined; },
    restoreBookmark,
    setTuning,
    applyConfigPatch: setTuning,
    applyObjectPatch,
    getAppliedRevision: () => lastAppliedRevision,
    ...(options.mobileControls?.getUiLayoutEntries
      ? { getUiLayout: () => options.mobileControls?.getUiLayoutEntries?.() ?? [] }
      : {}),
    runSelfTests,
    isReady: () => ready && assetsReadyFlag && !disposed,
  };
  installedHooks.set(installedHook, hookState);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubRuntimeSessionEffects?.();
    unsubRuntimeSessionEffects = undefined;
    runtimeInput?.dispose();
    for (const id of mobileTouchActions.keys()) {
      try { options.onTouchAction?.(id, false); } catch { /* Gameplay callbacks cannot interrupt teardown. */ }
    }
    mobileTouchActions.clear();
    options.mobileControls?.dispose();
    ready = false;
    stopWaitingForAssets?.();
    touchPointerById.clear();
    for (const id of activeTouchActions) {
      try { setTouchActionState(id, false); } catch { /* A game callback cannot interrupt teardown. */ }
    }
    removeAudioGestureListeners();
    shell.stop();
    for (let i = domCleanups.length - 1; i >= 0; i--) {
      try {
        domCleanups[i]!();
      } catch {
        // Ignore teardown failures in partial DOM mocks
      }
    }
    domCleanups.length = 0;
    hookState.disposed = true;
    if (hookHost.__PRESSMAKE__ === installedHook) {
      let restore = hookState;
      while (restore.previous && typeof restore.previous === "object") {
        const prior = installedHooks.get(restore.previous);
        if (!prior?.disposed) break;
        restore = prior;
      }
      if (restore.hadPrevious) {
        hookHost.__PRESSMAKE__ = restore.previous;
      } else {
        delete hookHost.__PRESSMAKE__;
      }
    }
    starterAudio?.dispose();
    focalCraftFinish?.dispose();
    focalCraftFinish = null;
    currentFocalObject = null;
    liveArtRecipe?.dispose();
    liveArtRecipe = null;
    if (audioContext && typeof audioContext.close === "function") {
      try {
        void Promise.resolve(audioContext.close()).catch(() => {});
      } catch {
        // Ignore mock AudioContext close failures
      }
    }
    audioContext = null;
    shell.dispose();
  };

  try {
    hookHost.__PRESSMAKE__ = installedHook;
    mountHud();
    if (scaffoldRecipe) {
      syncReducedMotion();
      motionPreference?.addEventListener?.("change", syncReducedMotion);
      domCleanups.push(() => motionPreference?.removeEventListener?.("change", syncReducedMotion));
    }
    domCleanups.push(mountCleanCoverBridge({
      container,
      getHudRoot: () => customUiSurfaceRoot ?? options.uiSurface?.getRootElement?.() ?? hudRoot,
      ...(options.cleanCoverHudElements ? { getCustomHud: options.cleanCoverHudElements } : {}),
      onToggle: (hidden) => {
        options.uiSurface?.setCleanCoverHidden?.(hidden);
        options.mobileControls?.setCleanCoverHidden?.(hidden);
        options.onCleanCoverToggle?.(hidden);
      },
    }));
    attachAudioGestureListeners();
    if (starterAudio && options.runtimeSession) {
      unsubRuntimeSessionEffects = options.runtimeSession.effects.subscribe((ev) => {
        if (phase === "playing") {
          starterAudio.triggerEvent(ev.kind, { intensity: ev.intensity ?? 1 });
        }
      });
    }
    options.onInit?.(ctx);
    rng = createSeededRng(seed);
    options.onReset?.(ctx, seed);
    if ((lookSpec || scaffoldRecipe) && !options.runtimeSession) {
      liveArtRecipe = bindSceneLiveArtRecipe({
        scene: shell.scene,
        world: shell.world,
        tintMaterials: false,
        fogMode: "exp2",
        exactWorldRigIntensities: true,
        onApply: (nextRecipe) => {
          const next = nextRecipe?.family === scaffoldRecipe?.family ? baseArtRecipe : nextRecipe ?? baseArtRecipe;
          if (next?.family === activeArtRecipe?.family) return;
          activeArtRecipe = next;
          syncStarterHudTheme();
          if (activeArtRecipe) {
            starterCameraStager?.setRecipe(activeArtRecipe);
            starterAudio?.setRecipe(activeArtRecipe);
            if (currentFocalObject && focalCraftFinish) {
              focalCraftFinish.dispose();
              focalCraftFinish = applyStarterFocusMaterialTuning(currentFocalObject, activeArtRecipe, {
                scene: shell.scene,
                quality: starterCraftQuality,
                seed,
              });
            }
          }
        },
      });
    }
    // Hydrate persisted src/editable-document.json overrides on cold boot before the first rendered frame.
    if (bindStarterLiveRecipe && (persistedRecipe || savedRecipeId === "original")) {
      const id = persistedRecipe?.family ?? "original";
      if (savedEntityRecipeId !== undefined || id !== scaffoldRecipe?.family) {
        initialOverrides.set(LIVE_ART_RECIPE_OBJECT_ID, { artRecipeId: id });
      }
    }
    for (const [entityId, patch] of initialOverrides) {
      entityPropOverrides.set(entityId, { ...(entityPropOverrides.get(entityId) ?? {}), ...patch });
    }
    applyPersistedOverridesToScene();
    syncStarterCamera(0);
    syncHudDom();
    options.onFrame?.(ctx, 0, 0);
    shell.render(0);
    ready = true;

    if (options.awaitAssetsReady) {
      const timeoutMs =
        typeof options.assetsReadyTimeoutMs === "number" &&
        Number.isFinite(options.assetsReadyTimeoutMs) &&
        options.assetsReadyTimeoutMs >= 0
          ? options.assetsReadyTimeoutMs
          : DEFAULT_ASSETS_READY_TIMEOUT_MS;
      const controller = new AbortController();
      const awaitAssetsReady = options.awaitAssetsReady;
      assetsReadyPromise = new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let detach: (() => void) | undefined;
        const finish = (refreshFrame: boolean, abort: boolean) => {
          stopWaitingForAssets = undefined;
          clearTimeout(timer);
          detach?.();
          if (abort) controller.abort();
          if (!disposed && refreshFrame) {
            try {
              applyPersistedOverridesToScene();
              options.onFrame?.(ctx, 0, frameElapsed);
              shell.render(0);
            } catch {
              // Keep the fallback frame available if scene hooks fail on a half-loaded asset.
            }
          }
          assetsReadyFlag = !disposed;
          resolve();
        };
        stopWaitingForAssets = () => finish(false, true);
        try {
          const pending = awaitAssetsReady(ctx, controller.signal);
          if (pending === undefined) {
            finish(true, false);
          } else {
            detach = observeAssetReadiness(pending, () => finish(true, false));
            timer = setTimeout(() => finish(true, true), Math.min(timeoutMs, 2_147_483_647));
          }
        } catch {
          finish(true, true);
        }
      });
    }

    shell.start((dt) => {
      if (disposed) return false;
      if (activeFrameError !== null) return activeFrameError.renderHalted ? false : undefined;
      if (manualVerificationClock || !assetsReadyFlag) return undefined;
      frameElapsed += dt;
      if (phase === "playing") {
        accumSec += Math.min(0.1, Math.max(0, dt));
        let subSteps = 0;
        while (accumSec >= FIXED_DT && subSteps < MAX_FIXED_SUBSTEPS && phase === "playing" && !disposed) {
          accumSec -= FIXED_DT;
          tick += 1;
          playElapsed += FIXED_DT;
          const endOfTick: Array<() => void> = [];
          const mobileFrames = drainMobileControlFrames(tick, endOfTick);
          if (options.runtimeSession) {
            options.runtimeSession.step(runtimeInput?.sample(activeTouchActions, mobileFrames) ?? mobileFrames, FIXED_DT);
          }
          if (mobileFrames.length > 0) {
            options.onDeterministicActions?.(mobileFrames, ctx);
          }
          options.uiSurface?.step?.(FIXED_DT * 1000);
          options.onFixedStep?.(ctx, FIXED_DT, playElapsed);
          for (const release of endOfTick) release();
          samplePlaytestTick();
          subSteps += 1;
        }
        if (subSteps >= MAX_FIXED_SUBSTEPS && accumSec >= FIXED_DT) accumSec %= FIXED_DT;
      }
      options.runtimeSession?.present(Math.min(1, accumSec / FIXED_DT));
      syncStarterCamera(dt);
      if (starterAudio && !starterMuted) {
        starterAudio.getAudioTelemetry();
      }
      options.onFrame?.(ctx, dt, frameElapsed);
      return undefined;
    });
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    shell,
    scene: shell.scene,
    camera: shell.camera,
    renderer: shell.renderer,
    get phase() {
      return phase;
    },
    get seed() {
      return seed;
    },
    get sceneId() {
      return sceneId;
    },
    get tick() {
      return tick;
    },
    rng: random,
    get artRecipe() {
      return activeArtRecipe;
    },
    context: ctx,
    start,
    pause,
    resume,
    restart,
    reset,
    step,
    restoreBookmark,
    setPhase,
    setStatusText,
    registerCustomOutcome,
    getOutcomeOwner,
    getFrameError: () => activeFrameError ?? shell.getFrameError(),
    setFocalObject,
    getOccluders: () => shell.getOccluders(),
    getTuning,
    getTuningSpecs: () => tuningSpecs,
    setTuning,
    applyObjectPatch,
    getAppliedRevision: () => lastAppliedRevision,
    isTouchActionActive,
    unlockAudio,
    setMuted,
    isMuted,
    triggerAudioEvent,
    getSnapshot,
    getProjectionObjects,
    pickAtNormalized,
    getStateSummary,
    runSelfTests,
    assetsReady: assetsReadyPromise,
    isReady: () => ready && assetsReadyFlag && !disposed,
    dispose,
  };
}
