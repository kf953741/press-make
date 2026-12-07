import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import { parseGlbDocumentJson, readGlbLayout } from "@pressmake/protocol/node";
import type {
  BuiltArtifact,
  PlaytestEvidence,
  ViewportId,
  ViewportPreset,
} from "@pressmake/protocol";

export type DeliveryHealthCategory =
  | "blank_frame"
  | "startup_crash"
  | "missing_asset";

export type CanvasFrameClassification =
  | "rendered"
  | "dark_scene_valid"
  | "blank_black"
  | "blank_white"
  | "uniform_solid"
  | "context_lost"
  | "zero_dimension"
  | "no_canvas"
  | "offscreen_canvas"
  | "never_drawn";

export type CriticalAssetKind =
  | "texture"
  | "model"
  | "audio"
  | "script"
  | "stylesheet"
  | "shader"
  | "font"
  | "data"
  | "other";

export interface DeliveryCanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
  backingWidth: number;
  backingHeight: number;
}

export interface DeliveryFrameStats {
  readonly sampledPixels: number;
  readonly distinctColorBins: number;
  readonly channelSpread: number;
  readonly maxChannelDelta: number;
  readonly meanLuma: number;
  readonly lumaStdDev: number;
  readonly rgbStdDev: number;
  readonly dominantBinRatio: number;
  readonly nonDominantPixels: number;
  readonly meaningfulDiffPixels: number;
  readonly brightAccentPixels: number;
  readonly sparseDetailVerified?: true;
}

export interface CanvasHealthAssessment {
  readonly nonBlank: boolean;
  readonly distinctColorBins: number;
  readonly channelSpread: number;
  readonly sampledPixels: number;
  readonly classification: CanvasFrameClassification;
  readonly isDarkScene: boolean;
  readonly webglContextLost: boolean;
  readonly stats: DeliveryFrameStats;
  readonly reason?: string;
}

export interface InPageResourceErrorRecord {
  readonly tag: string;
  readonly url: string;
  readonly reason: string;
}

export interface InPageRuntimeErrorRecord {
  readonly kind: "error" | "unhandledrejection";
  readonly name?: string;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly stack?: string;
}

export interface InPageAudioDecodeErrorRecord {
  readonly message: string;
  readonly name?: string;
}

export interface InPageDeliveryHealthSnapshot {
  readonly __pmDeliveryHealthProbe: true;
  readonly webglContextLost: boolean;
  readonly webglContextLostCount: number;
  readonly webglContextRestored: boolean;
  readonly hasCanvasContext: boolean;
  readonly webglDrawCalls: number;
  readonly canvas2dDrawCalls: number;
  readonly rafFrames: number;
  readonly resourceErrors: readonly InPageResourceErrorRecord[];
  readonly runtimeErrors: readonly InPageRuntimeErrorRecord[];
  readonly audioDecodeErrors: readonly InPageAudioDecodeErrorRecord[];
  readonly brokenImages: readonly string[];
  readonly brokenMedia: readonly string[];
}

export interface CdpCallFrameLike {
  readonly functionName?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
}

export interface CdpExceptionDetailsLike {
  readonly text?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly exception?: {
    readonly type?: string;
    readonly subtype?: string;
    readonly className?: string;
    readonly description?: string;
    readonly value?: unknown;
  };
  readonly stackTrace?: {
    readonly callFrames?: readonly CdpCallFrameLike[];
  };
}

export interface HttpAssetCheckInput {
  readonly url: string;
  readonly statusCode: number;
  readonly contentType?: string | undefined;
  readonly contentLength?: number | undefined;
  readonly resourceType?: string | undefined;
  readonly allowedOrigin?: string | undefined;
}

export interface AssetFailureClassification {
  readonly blocking: boolean;
  readonly kind: CriticalAssetKind | "harmless";
  readonly url: string;
  readonly statusCode?: number;
  readonly reason: string;
  readonly formatted: string;
}

export interface DeliveryHealthDiagnostic {
  readonly category: DeliveryHealthCategory;
  readonly severity: "blocking";
  readonly code: string;
  readonly summary: string;
  readonly detail: string;
  readonly actionableFix: string;
  readonly viewportId?: ViewportId;
  readonly assetUrl?: string;
  readonly location?: string;
  readonly frameStats?: DeliveryFrameStats;
}

export interface DeliveryHealthReport {
  readonly ok: boolean;
  readonly passed: boolean;
  readonly categories: readonly DeliveryHealthCategory[];
  readonly diagnostics: readonly DeliveryHealthDiagnostic[];
  readonly nonBlockingWarnings: readonly string[];
  readonly canvasClassification?: CanvasFrameClassification;
  readonly frameStats?: DeliveryFrameStats;
  readonly repairSummary: string;
  readonly repairLines: readonly string[];
  readonly repairPromptContext: string;
}

const HARMLESS_EXACT_PATHS = new Set([
  "/favicon.ico",
  "/robots.txt",
  "/site.webmanifest",
  "/manifest.webmanifest",
  "/browserconfig.xml",
  "/__vite_ping",
]);

const TEXTURE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".svg",
  ".ktx2", ".dds", ".hdr", ".exr", ".bmp", ".tga",
]);
const MODEL_EXTS = new Set([
  ".glb", ".gltf", ".bin", ".obj", ".mtl", ".fbx", ".dae", ".usdz",
]);
const AUDIO_EXTS = new Set([
  ".mp3", ".ogg", ".wav", ".m4a", ".aac", ".flac", ".webm", ".opus",
]);
const SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs", ".wasm"]);
const STYLESHEET_EXTS = new Set([".css"]);
const SHADER_EXTS = new Set([".glsl", ".vert", ".frag", ".wgsl"]);
const FONT_EXTS = new Set([".woff", ".woff2", ".ttf", ".otf"]);
const DATA_EXTS = new Set([".json", ".atlas", ".fnt", ".tmx", ".tmj", ".pck"]);

const HARMLESS_WARNING_PATTERNS: readonly RegExp[] = [
  /DevTools failed to load source map/i,
  /\.map\b/i,
  /favicon\.ico/i,
  /AudioContext was not allowed to start/i,
  /The AudioContext was not allowed to start/i,
  /SwiftShader/i,
  /deprecated/i,
  /Download the React DevTools/i,
  /Phaser v\d/i,
];

const CRITICAL_CONSOLE_ASSET_PATTERNS: ReadonlyArray<{
  readonly kind: CriticalAssetKind;
  readonly code: string;
  readonly pattern: RegExp;
}> = [
  {
    kind: "audio",
    code: "AUDIO_DECODE_ERROR",
    pattern: /EncodingError|Unable to decode audio data|decodeAudioData|MEDIA_ERR_DECODE|MEDIA_ERR_SRC_NOT_SUPPORTED|Failed to decode audio/i,
  },
  {
    kind: "model",
    code: "BROKEN_MODEL_ASSET",
    pattern: /GLTFLoader|Unsupported glTF|Invalid glTF|Unexpected token.*(?:gltf|glb)|Failed to load (?:glb|gltf|model)|corrupt glb/i,
  },
  {
    kind: "texture",
    code: "MISSING_TEXTURE_ASSET",
    pattern: /TextureLoader|Error loading texture|Failed to load (?:image|texture|sprite)|Image failed to load|404.*\.(?:png|jpe?g|webp|ktx2|svg|gif)\b/i,
  },
  {
    kind: "other",
    code: "MISSING_ASSET_HTTP",
    pattern: /Failed to load resource: the server responded with a status of (?:4\d\d|5\d\d)/i,
  },
];

const EMPTY_FRAME_STATS: DeliveryFrameStats = Object.freeze({
  sampledPixels: 0,
  distinctColorBins: 0,
  channelSpread: 0,
  maxChannelDelta: 0,
  meanLuma: 0,
  lumaStdDev: 0,
  rgbStdDev: 0,
  dominantBinRatio: 1,
  nonDominantPixels: 0,
  meaningfulDiffPixels: 0,
  brightAccentPixels: 0,
});

/** Select the same visible canvas for both screenshot bounds and renderer telemetry. */
export const IN_PAGE_PRIMARY_CANVAS_FN = `() => {
  let best = null;
  let bestArea = 0;
  for (const canvas of document.querySelectorAll("canvas")) {
    if (typeof canvas.checkVisibility === "function" &&
        !canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const rect = canvas.getBoundingClientRect();
    const area = Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) *
      Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
    if (area > bestArea) {
      bestArea = area;
      best = canvas;
    }
  }
  return best;
}`;

/**
 * Lightweight, read-only init script installed before game code executes in Playwright,
 * ElectronPlaytestRunner, and Electron shared verification windows.
 * Captures WebGL context loss, draw activity, DOM resource errors (img/script/link/audio/video),
 * AudioContext.decodeAudioData failures, and uncaught runtime errors / unhandled rejections.
 */
export const IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN = `(() => {
  if (globalThis.__pmReadDeliveryHealth) return;
  const MAX_RECORDS = 24;
  const state = {
    rafFrames: 0,
    resourceErrors: [],
    runtimeErrors: [],
    audioDecodeErrors: [],
  };
  const canvasHealth = new WeakMap();
  const findPrimaryCanvas = ${IN_PAGE_PRIMARY_CANVAS_FN};

  const pushLimited = (arr, item) => {
    if (arr.length < MAX_RECORDS) arr.push(item);
  };

  const wrapMethod = (proto, key, after) => {
    try {
      const original = proto && proto[key];
      if (typeof original !== "function") return;
      Object.defineProperty(proto, key, {
        configurable: true,
        writable: true,
        value: function (...args) {
          const result = Reflect.apply(original, this, args);
          try { after(this, args, result); } catch {}
          return result;
        },
      });
    } catch {}
  };

  wrapMethod(HTMLCanvasElement.prototype, "getContext", (canvas, args, ctx) => {
    if (!ctx || canvasHealth.has(canvas)) return;
    const kind = String(args[0] || "");
    const health = { kind, ctx, lost: false, lostCount: 0, restored: false, drawCalls: 0 };
    canvasHealth.set(canvas, health);
    if (kind === "webgl" || kind === "webgl2" || kind === "experimental-webgl") {
      canvas.addEventListener("webglcontextlost", () => {
        health.lost = true;
        health.lostCount += 1;
        health.restored = false;
      });
      canvas.addEventListener("webglcontextrestored", () => {
        health.lost = false;
        health.restored = true;
      });
    }
  });

  const countDraw = (ctx) => {
    const health = canvasHealth.get(ctx.canvas);
    if (health) health.drawCalls += 1;
  };

  for (const proto of [globalThis.WebGLRenderingContext?.prototype, globalThis.WebGL2RenderingContext?.prototype]) {
    if (!proto) continue;
    for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements", "blitFramebuffer"]) {
      if (Object.hasOwn(proto, method)) wrapMethod(proto, method, countDraw);
    }
  }

  if (globalThis.CanvasRenderingContext2D?.prototype) {
    for (const method of ["fillRect", "strokeRect", "drawImage", "fill", "stroke", "fillText", "strokeText", "putImageData"]) {
      wrapMethod(globalThis.CanvasRenderingContext2D.prototype, method, countDraw);
    }
  }

  for (const AudioCtor of [globalThis.AudioContext, globalThis.webkitAudioContext, globalThis.OfflineAudioContext]) {
    const proto = AudioCtor && AudioCtor.prototype;
    if (!proto || typeof proto.decodeAudioData !== "function") continue;
    const origDecode = proto.decodeAudioData;
    try {
      Object.defineProperty(proto, "decodeAudioData", {
        configurable: true,
        writable: true,
        value: function (audioData, successCb, errorCb) {
          const recordErr = (err) => {
            const name = err && typeof err === "object" && "name" in err ? String(err.name || "AudioDecodeError") : "AudioDecodeError";
            const msg = err && typeof err === "object" && "message" in err && err.message
              ? String(err.message)
              : String(err || "Unable to decode audio data");
            pushLimited(state.audioDecodeErrors, { name, message: msg });
          };
          const wrappedErrCb = typeof errorCb === "function"
            ? (err) => { recordErr(err); return errorCb(err); }
            : undefined;
          let result;
          try {
            result = wrappedErrCb
              ? Reflect.apply(origDecode, this, [audioData, successCb, wrappedErrCb])
              : Reflect.apply(origDecode, this, arguments);
          } catch (syncErr) {
            recordErr(syncErr);
            throw syncErr;
          }
          if (result && typeof result.then === "function") {
            result.then(undefined, (err) => {
              if (!wrappedErrCb) recordErr(err);
            });
          }
          return result;
        },
      });
    } catch {}
  }

  try {
    const nativeRaf = window.requestAnimationFrame.bind(window);
    const tickCounter = () => {
      state.rafFrames += 1;
      if (state.rafFrames < 180) {
        try { nativeRaf(tickCounter); } catch {}
      }
    };
    nativeRaf(tickCounter);
  } catch {}

  try {
    window.addEventListener("error", (event) => {
      const target = event && event.target;
      if (target && target !== window && typeof target === "object" && "tagName" in target) {
        const tag = String(target.tagName || "").toLowerCase();
        if (tag === "img" || tag === "script" || tag === "link" || tag === "audio" || tag === "video" || tag === "source") {
          const url = String(target.currentSrc || target.src || target.href || "");
          if (url) {
            pushLimited(state.resourceErrors, {
              tag,
              url,
              reason: "Failed to load <" + tag + "> resource",
            });
          }
        }
        return;
      }
      const err = event && event.error;
      pushLimited(state.runtimeErrors, {
        kind: "error",
        name: err && err.name ? String(err.name) : "Error",
        message: String((err && err.message) || (event && event.message) || "Uncaught error"),
        file: event && event.filename ? String(event.filename) : undefined,
        line: event && typeof event.lineno === "number" && event.lineno > 0 ? event.lineno : undefined,
        column: event && typeof event.colno === "number" && event.colno > 0 ? event.colno : undefined,
        stack: err && typeof err.stack === "string" ? err.stack : undefined,
      });
    }, true);
  } catch {}

  try {
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event && event.reason;
      const isErr = reason && typeof reason === "object";
      pushLimited(state.runtimeErrors, {
        kind: "unhandledrejection",
        name: isErr && reason.name ? String(reason.name) : "UnhandledRejection",
        message: isErr && reason.message ? String(reason.message) : String(reason ?? "Unhandled promise rejection"),
        stack: isErr && typeof reason.stack === "string" ? reason.stack : undefined,
      });
    });
  } catch {}

  Object.defineProperty(globalThis, "__pmCanReadCanvasForAudit", {
    value: (canvas) => {
      const health = canvasHealth.get(canvas);
      if (!health) return false;
      if (health.kind === "2d") return true;
      // A composited WebGL frame can already have a cleared drawing buffer.
      return !health.lost && health.ctx.getContextAttributes?.()?.preserveDrawingBuffer === true;
    },
  });

  Object.defineProperty(globalThis, "__pmReadDeliveryHealth", {
    value: () => {
      const health = canvasHealth.get(findPrimaryCanvas());
      let contextLost = health?.lost === true;
      try { contextLost ||= health?.ctx?.isContextLost?.() === true; } catch {}
      const brokenImages = [];
      try {
        for (const img of document.querySelectorAll("img")) {
          const src = img.getAttribute("src") || img.currentSrc || img.src || "";
          if (src && img.complete && img.naturalWidth === 0) {
            brokenImages.push(String(img.currentSrc || img.src || src));
          }
        }
      } catch {}
      const brokenMedia = [];
      try {
        for (const media of document.querySelectorAll("audio, video")) {
          if (media.error) {
            const src = media.currentSrc || media.getAttribute("src") || "<media>";
            brokenMedia.push(String(src) + " (MediaError code=" + String(media.error.code) + ")");
          }
        }
      } catch {}
      return {
        __pmDeliveryHealthProbe: true,
        webglContextLost: contextLost,
        webglContextLostCount: health?.lostCount ?? 0,
        webglContextRestored: health?.restored === true,
        hasCanvasContext: ["2d", "webgl", "webgl2", "experimental-webgl"].includes(health?.kind),
        webglDrawCalls: health && health.kind !== "2d" ? health.drawCalls : 0,
        canvas2dDrawCalls: health?.kind === "2d" ? health.drawCalls : 0,
        rafFrames: state.rafFrames,
        resourceErrors: state.resourceErrors.slice(),
        runtimeErrors: state.runtimeErrors.slice(),
        audioDecodeErrors: state.audioDecodeErrors.slice(),
        brokenImages: brokenImages.slice(0, MAX_RECORDS),
        brokenMedia: brokenMedia.slice(0, MAX_RECORDS),
      };
    },
    configurable: false,
    enumerable: false,
  });
})()`;

export const IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN =
  "globalThis.__pmReadDeliveryHealth ? globalThis.__pmReadDeliveryHealth() : null";

export function parseCanvasFrameRect(raw: unknown): DeliveryCanvasRect | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const nums = ["x", "y", "width", "height", "backingWidth", "backingHeight"] as const;
  for (const key of nums) {
    if (typeof rec[key] !== "number" || !Number.isFinite(rec[key])) return null;
  }
  return {
    x: rec.x as number,
    y: rec.y as number,
    width: rec.width as number,
    height: rec.height as number,
    backingWidth: rec.backingWidth as number,
    backingHeight: rec.backingHeight as number,
  };
}

export function parseInPageDeliveryHealthSnapshot(
  raw: unknown,
): InPageDeliveryHealthSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.__pmDeliveryHealthProbe !== true) return null;
  const resourceErrors: InPageResourceErrorRecord[] = [];
  if (Array.isArray(rec.resourceErrors)) {
    for (const item of rec.resourceErrors) {
      if (item && typeof item === "object") {
        const r = item as Record<string, unknown>;
        if (typeof r.tag === "string" && typeof r.url === "string") {
          resourceErrors.push({
            tag: r.tag,
            url: r.url,
            reason: typeof r.reason === "string" ? r.reason : `Failed to load <${r.tag}>`,
          });
        }
      }
    }
  }
  const runtimeErrors: InPageRuntimeErrorRecord[] = [];
  if (Array.isArray(rec.runtimeErrors)) {
    for (const item of rec.runtimeErrors) {
      if (item && typeof item === "object") {
        const r = item as Record<string, unknown>;
        if (typeof r.message === "string") {
          runtimeErrors.push({
            kind: r.kind === "unhandledrejection" ? "unhandledrejection" : "error",
            ...(typeof r.name === "string" && r.name ? { name: r.name } : {}),
            message: r.message,
            ...(typeof r.file === "string" && r.file ? { file: r.file } : {}),
            ...(typeof r.line === "number" && Number.isFinite(r.line) ? { line: r.line } : {}),
            ...(typeof r.column === "number" && Number.isFinite(r.column) ? { column: r.column } : {}),
            ...(typeof r.stack === "string" && r.stack ? { stack: r.stack } : {}),
          });
        }
      }
    }
  }
  const audioDecodeErrors: InPageAudioDecodeErrorRecord[] = [];
  if (Array.isArray(rec.audioDecodeErrors)) {
    for (const item of rec.audioDecodeErrors) {
      if (item && typeof item === "object") {
        const r = item as Record<string, unknown>;
        if (typeof r.message === "string") {
          audioDecodeErrors.push({
            message: r.message,
            ...(typeof r.name === "string" && r.name ? { name: r.name } : {}),
          });
        }
      }
    }
  }
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((v): v is string => typeof v === "string" && v.length > 0) : [];

  return {
    __pmDeliveryHealthProbe: true,
    webglContextLost: rec.webglContextLost === true,
    webglContextLostCount:
      typeof rec.webglContextLostCount === "number" && Number.isFinite(rec.webglContextLostCount)
        ? Math.max(0, Math.floor(rec.webglContextLostCount))
        : 0,
    webglContextRestored: rec.webglContextRestored === true,
    hasCanvasContext: rec.hasCanvasContext === true,
    webglDrawCalls:
      typeof rec.webglDrawCalls === "number" && Number.isFinite(rec.webglDrawCalls)
        ? Math.max(0, Math.floor(rec.webglDrawCalls))
        : 0,
    canvas2dDrawCalls:
      typeof rec.canvas2dDrawCalls === "number" && Number.isFinite(rec.canvas2dDrawCalls)
        ? Math.max(0, Math.floor(rec.canvas2dDrawCalls))
        : 0,
    rafFrames:
      typeof rec.rafFrames === "number" && Number.isFinite(rec.rafFrames)
        ? Math.max(0, Math.floor(rec.rafFrames))
        : 0,
    resourceErrors,
    runtimeErrors,
    audioDecodeErrors,
    brokenImages: toStringList(rec.brokenImages),
    brokenMedia: toStringList(rec.brokenMedia),
  };
}

/**
 * Strips ephemeral loopback origin prefixes (`http://127.0.0.1:xxxxx/...`) and normalizes
 * slashes so diagnostic paths are clean, portable, and directly readable across OSes.
 */
export function sanitizeDiagnosticUrl(rawUrl: string, allowedOrigin?: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "data:") return "<inline data URL>";
    if (
      parsed.origin === allowedOrigin ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]"
    ) {
      return `${parsed.pathname}${parsed.search}`;
    }
    return trimmed;
  } catch {
    return trimmed.replace(/\\/g, "/");
  }
}

export function extractAssetPathname(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed, "http://127.0.0.1");
    return parsed.pathname.replace(/\\/g, "/");
  } catch {
    return trimmed.split(/[?#]/)[0]?.replace(/\\/g, "/") ?? "";
  }
}

export function isHarmlessAssetPath(rawUrl: string): boolean {
  const pathname = extractAssetPathname(rawUrl).toLowerCase();
  if (!pathname) return false;
  if (HARMLESS_EXACT_PATHS.has(pathname)) return true;
  if (pathname.endsWith(".map")) return true;
  if (pathname.startsWith("/@vite/")) return true;
  if (/\/apple-touch-icon[^/]*\.png$/i.test(pathname)) return true;
  return false;
}

export function classifyAssetUrlKind(rawUrl: string): CriticalAssetKind | "harmless" {
  if (isHarmlessAssetPath(rawUrl)) return "harmless";
  const pathname = extractAssetPathname(rawUrl).toLowerCase();
  const ext = path.posix.extname(pathname);
  if (TEXTURE_EXTS.has(ext)) return "texture";
  if (MODEL_EXTS.has(ext)) return "model";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (SCRIPT_EXTS.has(ext)) return "script";
  if (STYLESHEET_EXTS.has(ext)) return "stylesheet";
  if (SHADER_EXTS.has(ext)) return "shader";
  if (FONT_EXTS.has(ext)) return "font";
  if (DATA_EXTS.has(ext)) return "data";
  return "other";
}

/**
 * Classifies an HTTP response for same-origin game assets, catching 4xx/5xx missing assets,
 * SPA HTML-fallback substitutions for binary/script resources, and 0-byte binary payloads,
 * while cleanly ignoring harmless browser probes (/favicon.ico, *.map, /robots.txt).
 */
export function classifyHttpResponseAssetFailure(
  input: HttpAssetCheckInput,
): AssetFailureClassification | null {
  const kind = classifyAssetUrlKind(input.url);
  const cleanUrl = sanitizeDiagnosticUrl(input.url, input.allowedOrigin);
  if (kind === "harmless") {
    return null;
  }

  if (input.statusCode >= 400) {
    const reason = `HTTP ${input.statusCode} failed to load ${kind} asset ${cleanUrl}`;
    return {
      blocking: true,
      kind,
      url: cleanUrl,
      statusCode: input.statusCode,
      reason,
      formatted: `[MISSING_ASSET:${kind}] ${reason}`,
    };
  }

  if (input.statusCode >= 200 && input.statusCode < 300) {
    const ct = (input.contentType ?? "").toLowerCase();
    const expectsNonHtml =
      kind === "texture" ||
      kind === "model" ||
      kind === "audio" ||
      kind === "script" ||
      kind === "stylesheet" ||
      kind === "font" ||
      kind === "shader";
    if (expectsNonHtml && ct.includes("text/html")) {
      const reason = `Expected ${kind} asset but server returned text/html for ${cleanUrl}`;
      return {
        blocking: true,
        kind,
        url: cleanUrl,
        statusCode: input.statusCode,
        reason,
        formatted: `[MISSING_ASSET:${kind}] ${reason}`,
      };
    }

    const expectsNonEmptyBinary = kind === "texture" || kind === "model" || kind === "audio";
    if (expectsNonEmptyBinary && input.contentLength === 0) {
      const reason = `Empty (0-byte) ${kind} asset served at ${cleanUrl}`;
      return {
        blocking: true,
        kind,
        url: cleanUrl,
        statusCode: input.statusCode,
        reason,
        formatted: `[MISSING_ASSET:${kind}] ${reason}`,
      };
    }
  }

  return null;
}

/**
 * Validates binary headers / structural integrity for critical asset buffers
 * (e.g. catches corrupt/truncated `.glb`, broken `.png`, invalid `.gltf`, or 0-byte audio
 * even when served with HTTP 200).
 */
function corruptGlbFailure(url: string, error: unknown): AssetFailureClassification {
  const reason = `Corrupt GLB asset at ${url}: ${error instanceof Error ? error.message : String(error)}`;
  return { blocking: true, kind: "model", url, reason, formatted: `[MISSING_ASSET:model] ${reason}` };
}

function validateGlbDocument(json: Buffer): void {
  const { asset } = parseGlbDocumentJson(json);
  if (!asset || typeof asset !== "object" || !("version" in asset) || asset.version !== "2.0") {
    throw new Error("GLB JSON must declare glTF asset.version 2.0");
  }
}

export function validateBinaryAssetBuffer(params: {
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly allowedOrigin?: string;
}): AssetFailureClassification | null {
  const kind = classifyAssetUrlKind(params.url);
  if (kind === "harmless") return null;
  const cleanUrl = sanitizeDiagnosticUrl(params.url, params.allowedOrigin);
  const ext = path.posix.extname(extractAssetPathname(params.url).toLowerCase());
  const buf = params.bytes;

  if ((kind === "model" || kind === "texture" || kind === "audio") && buf.byteLength === 0) {
    const reason = `Empty (0-byte) ${kind} asset at ${cleanUrl}`;
    return {
      blocking: true,
      kind,
      url: cleanUrl,
      reason,
      formatted: `[MISSING_ASSET:${kind}] ${reason}`,
    };
  }

  if (ext === ".glb") {
    try {
      const bytes = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      const layout = readGlbLayout(bytes.subarray(0, 12), bytes.length);
      let step = layout.next();
      while (!step.done) step = layout.next(bytes.subarray(step.value, step.value + 8));
      validateGlbDocument(bytes.subarray(20, 20 + step.value.jsonBytes));
    } catch (error) {
      return corruptGlbFailure(cleanUrl, error);
    }
  } else if (ext === ".gltf") {
    const prefix = Buffer.from(buf.subarray(0, Math.min(buf.byteLength, 256)))
      .toString("utf8")
      .trimStart();
    if (!prefix.startsWith("{")) {
      const reason = `Corrupt GLTF JSON asset at ${cleanUrl} (does not start with JSON object)`;
      return {
        blocking: true,
        kind: "model",
        url: cleanUrl,
        reason,
        formatted: `[MISSING_ASSET:model] ${reason}`,
      };
    }
  } else if (ext === ".png") {
    const validPng =
      buf.byteLength >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    if (!validPng) {
      const reason = `Corrupt PNG texture header at ${cleanUrl} (${buf.byteLength} bytes)`;
      return {
        blocking: true,
        kind: "texture",
        url: cleanUrl,
        reason,
        formatted: `[MISSING_ASSET:texture] ${reason}`,
      };
    }
  } else if (ext === ".jpg" || ext === ".jpeg") {
    const validJpg =
      buf.byteLength >= 3 &&
      buf[0] === 0xff &&
      buf[1] === 0xd8 &&
      buf[2] === 0xff;
    if (!validJpg) {
      const reason = `Corrupt JPEG texture header at ${cleanUrl} (${buf.byteLength} bytes)`;
      return {
        blocking: true,
        kind: "texture",
        url: cleanUrl,
        reason,
        formatted: `[MISSING_ASSET:texture] ${reason}`,
      };
    }
  } else if (ext === ".webp") {
    const validWebp =
      buf.byteLength >= 12 &&
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
    if (!validWebp) {
      const reason = `Corrupt WebP texture header at ${cleanUrl} (${buf.byteLength} bytes)`;
      return {
        blocking: true,
        kind: "texture",
        url: cleanUrl,
        reason,
        formatted: `[MISSING_ASSET:texture] ${reason}`,
      };
    }
  }

  return null;
}

/**
 * Checks same-origin binary assets from the sealed manifest. GLB validation reads its chunk
 * headers and JSON without allocating the binary geometry payload.
 */
export async function inspectSealedArtifactBinaryAsset(
  artifact: Pick<BuiltArtifact, "outDir" | "manifest">,
  rawUrl: string,
  allowedOrigin?: string,
): Promise<AssetFailureClassification | null> {
  let relPosix: string;
  try {
    const url = new URL(rawUrl, allowedOrigin ?? "http://127.0.0.1");
    if (allowedOrigin && url.origin !== allowedOrigin) return null;
    relPosix = assertSafeRelativePosixPath(decodeURIComponent(url.pathname).replace(/^\/+/, ""));
  } catch {
    return null;
  }
  const kind = classifyAssetUrlKind(relPosix);
  if (kind !== "model" && kind !== "texture" && kind !== "audio") return null;
  const manifestEntry = artifact.manifest.files.find(
    (f) => f.path.replace(/\\/g, "/") === relPosix,
  );
  if (!manifestEntry) return null;

  const absRoot = path.resolve(artifact.outDir);
  const absFile = path.resolve(absRoot, ...relPosix.split("/"));
  const relCheck = path.relative(absRoot, absFile);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) return null;

  try {
    const fh = await open(absFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    try {
      if (path.posix.extname(relPosix).toLowerCase() === ".glb") {
        try {
          const file = await fh.stat();
          if (!file.isFile() || file.size !== manifestEntry.bytes) throw new Error("File size does not match sealed manifest");
          const readExact = async (offset: number, length: number): Promise<Buffer> => {
            const bytes = Buffer.alloc(length);
            let filled = 0;
            while (filled < length) {
              const { bytesRead } = await fh.read(bytes, filled, length - filled, offset + filled);
              if (bytesRead === 0) throw new Error("Truncated GLB file");
              filled += bytesRead;
            }
            return bytes;
          };
          const layout = readGlbLayout(await readExact(0, 12), file.size);
          let step = layout.next();
          while (!step.done) step = layout.next(await readExact(step.value, 8));
          validateGlbDocument(await readExact(20, step.value.jsonBytes));
          return null;
        } catch (error) {
          return corruptGlbFailure(sanitizeDiagnosticUrl(rawUrl, allowedOrigin), error);
        }
      }
      const probeLen = Math.min(256, Math.max(0, manifestEntry.bytes));
      const buf = Buffer.alloc(probeLen);
      const { bytesRead } = probeLen > 0 ? await fh.read(buf, 0, probeLen, 0) : { bytesRead: 0 };
      return validateBinaryAssetBuffer({
        url: rawUrl,
        bytes: buf.subarray(0, bytesRead),
        ...(allowedOrigin ? { allowedOrigin } : {}),
      });
    } finally {
      await fh.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

export function isHarmlessRuntimeWarning(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return HARMLESS_WARNING_PATTERNS.some((re) => re.test(trimmed));
}

export function classifyConsoleMessageForDelivery(
  text: string,
  level: "error" | "warning" | "info" = "error",
): {
  readonly blocking: boolean;
  readonly category?: DeliveryHealthCategory;
  readonly assetKind?: CriticalAssetKind;
  readonly code: string;
} {
  if (level !== "error") {
    return { blocking: false, code: "NON_BLOCKING_WARNING" };
  }
  if (/webglcontextlost|CONTEXT_LOST_WEBGL|WebGL context was lost/i.test(text)) {
    return { blocking: true, category: "blank_frame", code: "WEBGL_CONTEXT_LOST" };
  }
  for (const rule of CRITICAL_CONSOLE_ASSET_PATTERNS) {
    if (rule.pattern.test(text)) {
      return {
        blocking: true,
        category: "missing_asset",
        assetKind: rule.kind,
        code: rule.code,
      };
    }
  }
  return { blocking: true, category: "startup_crash", code: "CONSOLE_ERROR" };
}

/**
 * Formats a Playwright `pageerror` Error with name, message, and concise sanitized top stack
 * frames (`file:line:col`) so AI self-repair rounds know the exact failing source location.
 */
export function formatPlaywrightPageError(
  err: Error,
  allowedOrigin?: string,
): string {
  const name = (err.name || "Error").trim();
  const message = (err.message || "Uncaught page exception").trim();
  const headline = message.startsWith(`${name}:`) ? message : `${name}: ${message}`;
  const rawStack = typeof err.stack === "string" ? err.stack : "";
  const frames: string[] = [];
  for (const rawLine of rawStack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("at ")) continue;
    const cleaned = allowedOrigin
      ? line.split(allowedOrigin).join("")
      : line.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/g, "");
    frames.push(cleaned);
    if (frames.length >= 3) break;
  }
  return frames.length > 0 ? `${headline} [${frames.join(" <- ")}]` : headline;
}

/**
 * Formats CDP `Runtime.exceptionThrown` `exceptionDetails` into a rich single-line diagnostic
 * capturing Error class/message (including non-Error rejected Promises), exact 1-based
 * `file:line:col`, and top stack call frames.
 */
export function formatCdpExceptionDetails(
  details: CdpExceptionDetailsLike | undefined,
  allowedOrigin?: string,
): string {
  if (!details) return "Uncaught page exception";

  const exc = details.exception;
  const rawDesc = typeof exc?.description === "string" ? exc.description.trim() : "";
  const rawText = typeof details.text === "string" ? details.text.trim() : "";
  const isPromiseRejection = /in promise/i.test(rawText);

  let headline = "";
  const stackLines: string[] = [];

  if (rawDesc) {
    const lines = rawDesc.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    headline = lines[0] ?? rawDesc;
    for (const line of lines.slice(1)) {
      if (line.startsWith("at ")) {
        const cleaned = allowedOrigin
          ? line.split(allowedOrigin).join("")
          : line.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/g, "");
        stackLines.push(cleaned);
        if (stackLines.length >= 3) break;
      }
    }
  } else if (exc && "value" in exc && exc.value !== undefined) {
    const valStr = typeof exc.value === "string" ? exc.value : JSON.stringify(exc.value);
    headline = exc.className ? `${exc.className}: ${valStr}` : valStr;
  } else {
    headline = rawText || "Uncaught page exception";
  }

  if (isPromiseRejection && !/unhandled|promise/i.test(headline)) {
    headline = `UnhandledPromiseRejection: ${headline}`;
  }

  if (stackLines.length === 0 && Array.isArray(details.stackTrace?.callFrames)) {
    for (const frame of details.stackTrace.callFrames) {
      if (!frame.url && !frame.functionName) continue;
      const locUrl = frame.url ? sanitizeDiagnosticUrl(frame.url, allowedOrigin) : "<anonymous>";
      const lineNo = typeof frame.lineNumber === "number" ? frame.lineNumber + 1 : undefined;
      const colNo = typeof frame.columnNumber === "number" ? frame.columnNumber + 1 : undefined;
      const loc = lineNo !== undefined
        ? `${locUrl}:${lineNo}${colNo !== undefined ? `:${colNo}` : ""}`
        : locUrl;
      const fn = frame.functionName?.trim() || "<anonymous>";
      stackLines.push(`at ${fn} (${loc})`);
      if (stackLines.length >= 3) break;
    }
  }

  const locationFromHeader = details.url
    ? (() => {
        const clean = sanitizeDiagnosticUrl(details.url, allowedOrigin);
        const lineNo = typeof details.lineNumber === "number" ? details.lineNumber + 1 : undefined;
        const colNo = typeof details.columnNumber === "number" ? details.columnNumber + 1 : undefined;
        return lineNo !== undefined
          ? `${clean}:${lineNo}${colNo !== undefined ? `:${colNo}` : ""}`
          : clean;
      })()
    : undefined;

  if (stackLines.length > 0) {
    return `${headline} [${stackLines.join(" <- ")}]`;
  }
  if (locationFromHeader && !headline.includes(locationFromHeader)) {
    return `${headline} @ ${locationFromHeader}`;
  }
  return headline;
}

/**
 * Formats an in-page captured runtime error / unhandled rejection into the same structured format.
 */
export function formatInPageRuntimeError(
  record: InPageRuntimeErrorRecord,
  allowedOrigin?: string,
): string {
  const prefix = record.kind === "unhandledrejection"
    ? (record.name && record.name !== "UnhandledRejection" ? `UnhandledPromiseRejection (${record.name})` : "UnhandledPromiseRejection")
    : (record.name || "Error");
  const headline = record.message.startsWith(`${prefix}:`)
    ? record.message
    : `${prefix}: ${record.message}`;
  const frames: string[] = [];
  if (record.stack) {
    for (const rawLine of record.stack.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("at ")) continue;
      const cleaned = allowedOrigin
        ? line.split(allowedOrigin).join("")
        : line.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/g, "");
      frames.push(cleaned);
      if (frames.length >= 3) break;
    }
  }
  if (frames.length > 0) {
    return `${headline} [${frames.join(" <- ")}]`;
  }
  if (record.file) {
    const cleanFile = sanitizeDiagnosticUrl(record.file, allowedOrigin);
    const loc = record.line
      ? `${cleanFile}:${record.line}${record.column ? `:${record.column}` : ""}`
      : cleanFile;
    return `${headline} @ ${loc}`;
  }
  return headline;
}

/**
 * Extracts additional structured missing-asset and runtime-crash diagnostics from an in-page
 * delivery health snapshot, deduplicated against already-recorded messages.
 */
export function collectInPageHealthFailures(params: {
  readonly snapshot: InPageDeliveryHealthSnapshot | null;
  readonly viewportId: ViewportId;
  readonly allowedOrigin?: string;
  readonly existingPageErrors?: readonly string[];
  readonly existingConsoleErrors?: readonly string[];
  readonly existingMissingAssets?: readonly string[];
}): {
  readonly extraPageErrors: string[];
  readonly extraMissingAssets: string[];
} {
  const { snapshot, viewportId, allowedOrigin } = params;
  if (!snapshot) return { extraPageErrors: [], extraMissingAssets: [] };

  const existingPages = (params.existingPageErrors ?? []).join("\n");
  const existingMissing = (params.existingMissingAssets ?? []).join("\n");
  const extraPageErrors: string[] = [];
  const extraMissingAssets: string[] = [];
  const seenMissing = new Set<string>();
  const seenPages = new Set<string>();

  const pushMissing = (formatted: string) => {
    const tagged = `[${viewportId}] ${formatted}`;
    if (seenMissing.has(tagged) || existingMissing.includes(formatted)) return;
    seenMissing.add(tagged);
    extraMissingAssets.push(tagged);
  };

  for (const res of snapshot.resourceErrors) {
    const kind = classifyAssetUrlKind(res.url);
    if (kind === "harmless") continue;
    const clean = sanitizeDiagnosticUrl(res.url, allowedOrigin);
    pushMissing(`[MISSING_ASSET:${kind}] ${res.reason}: ${clean}`);
  }

  for (const imgUrl of snapshot.brokenImages) {
    const kind = classifyAssetUrlKind(imgUrl);
    if (kind === "harmless") continue;
    const clean = sanitizeDiagnosticUrl(imgUrl, allowedOrigin);
    pushMissing(`[MISSING_ASSET:texture] Broken <img> texture (naturalWidth=0): ${clean}`);
  }

  for (const mediaDesc of snapshot.brokenMedia) {
    const clean = sanitizeDiagnosticUrl(mediaDesc, allowedOrigin);
    pushMissing(`[MISSING_ASSET:audio] Broken media element: ${clean}`);
  }

  for (const audioErr of snapshot.audioDecodeErrors) {
    const label = audioErr.name ? `${audioErr.name}: ${audioErr.message}` : audioErr.message;
    pushMissing(`[MISSING_ASSET:audio] AudioContext.decodeAudioData failed: ${label}`);
  }

  for (const rtErr of snapshot.runtimeErrors) {
    const formatted = formatInPageRuntimeError(rtErr, allowedOrigin);
    const coreMessage = rtErr.message.trim();
    if (coreMessage && existingPages.includes(coreMessage)) continue;
    const tagged = `[${viewportId}] ${formatted}`;
    if (seenPages.has(tagged)) continue;
    seenPages.add(tagged);
    extraPageErrors.push(tagged);
  }

  return { extraPageErrors, extraMissingAssets };
}

export function hasSparseCanvasDetail(
  image: { width: number; channels: number; pixels: Uint8Array },
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  background: readonly [number, number, number],
  dark: boolean,
): boolean {
  // Sample every pixel only when the coarse grid is inconclusive. Thin vector strokes
  // can fall entirely between grid lines on one viewport/GPU but intersect on another.
  const lastRow = new Uint8Array(bounds.maxX - bounds.minX + 1);
  const [r, g, b] = background;
  const channelThreshold = dark ? 5 : 10;
  const totalThreshold = dark ? 12 : 18;
  let connectedPixels = 0;
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    let left = 0;
    let upperLeft = 0;
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const idx = (y * image.width + x) * image.channels;
      const alpha = image.channels >= 4 ? image.pixels[idx + 3]! / 255 : 1;
      const dr = Math.abs(image.pixels[idx]! * alpha - r);
      const dg = Math.abs(image.pixels[idx + 1]! * alpha - g);
      const db = Math.abs(image.pixels[idx + 2]! * alpha - b);
      const visible = alpha > 0.02 && (dr + dg + db >= totalThreshold || Math.max(dr, dg, db) >= channelThreshold) ? 1 : 0;
      const col = x - bounds.minX;
      const above = lastRow[col] ?? 0;
      if (visible && (left || upperLeft || above || lastRow[col + 1]) && ++connectedPixels >= 3) return true;
      lastRow[col] = visible;
      left = visible;
      upperLeft = above;
    }
  }
  return false;
}

/**
 * Inspects a decoded RGBA PNG screenshot within the primary `<canvas>` region plus optional
 * in-page WebGL/draw health telemetry to:
 * 1. Accurately reject blank black, blank white, uniform solid, 1-LSB dithered, 1px-bleed dead
 *    frames, zero-size/missing/offscreen canvases, WebGL context loss, and never-drawn buffers;
 * 2. Recognize visible night-scene detail and sparse vector geometry independent of overall brightness.
 */
export function assessCanvasFrameHealth(
  decoded: { width: number; height: number; channels: number; pixels: Uint8Array },
  canvasRect: DeliveryCanvasRect | null,
  viewport: Pick<ViewportPreset, "width" | "height">,
  runtimeHealth?: InPageDeliveryHealthSnapshot | null,
): CanvasHealthAssessment {
  if (!canvasRect || canvasRect.width <= 0 || canvasRect.height <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "no_canvas",
      isDarkScene: false,
      webglContextLost: Boolean(runtimeHealth?.webglContextLost),
      stats: EMPTY_FRAME_STATS,
      reason: "No visible <canvas> element with positive CSS dimensions",
    };
  }
  if (canvasRect.backingWidth <= 0 || canvasRect.backingHeight <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "zero_dimension",
      isDarkScene: false,
      webglContextLost: Boolean(runtimeHealth?.webglContextLost),
      stats: EMPTY_FRAME_STATS,
      reason: `<canvas> backing store has zero dimensions (${canvasRect.backingWidth}x${canvasRect.backingHeight})`,
    };
  }
  if (decoded.width <= 0 || decoded.height <= 0 || decoded.channels < 3) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "never_drawn",
      isDarkScene: false,
      webglContextLost: Boolean(runtimeHealth?.webglContextLost),
      stats: EMPTY_FRAME_STATS,
      reason: "Decoded screenshot image has invalid dimensions",
    };
  }
  if (
    runtimeHealth &&
    (runtimeHealth.webglContextLost ||
      (runtimeHealth.webglContextLostCount > 0 && !runtimeHealth.webglContextRestored))
  ) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "context_lost",
      isDarkScene: false,
      webglContextLost: true,
      stats: EMPTY_FRAME_STATS,
      reason: `WebGL rendering context lost (webglcontextlost count=${Math.max(1, runtimeHealth.webglContextLostCount)}, restored=${runtimeHealth.webglContextRestored})`,
    };
  }

  const scaleX = viewport.width > 0 ? decoded.width / viewport.width : 1;
  const scaleY = viewport.height > 0 ? decoded.height / viewport.height : 1;
  let minX = Math.max(0, Math.floor(canvasRect.x * scaleX));
  let minY = Math.max(0, Math.floor(canvasRect.y * scaleY));
  let maxX = Math.min(decoded.width - 1, Math.ceil((canvasRect.x + canvasRect.width) * scaleX) - 1);
  let maxY = Math.min(decoded.height - 1, Math.ceil((canvasRect.y + canvasRect.height) * scaleY) - 1);

  const rawW = maxX - minX + 1;
  const rawH = maxY - minY + 1;
  if (rawW <= 0 || rawH <= 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "offscreen_canvas",
      isDarkScene: false,
      webglContextLost: false,
      stats: EMPTY_FRAME_STATS,
      reason: "<canvas> region falls completely outside the captured viewport",
    };
  }

  // Inset by 1-2px on real viewports to ignore 1px CSS borders / HiDPI edge subpixel bleed
  // without shrinking tiny unit-test fixtures (<32px).
  const insetX = rawW >= 64 ? 2 : rawW >= 32 ? 1 : 0;
  const insetY = rawH >= 64 ? 2 : rawH >= 32 ? 1 : 0;
  minX += insetX;
  maxX -= insetX;
  minY += insetY;
  maxY -= insetY;

  const regionW = maxX - minX + 1;
  const regionH = maxY - minY + 1;
  const stepX = Math.max(1, Math.floor(regionW / 64));
  const stepY = Math.max(1, Math.floor(regionH / 48));

  const binCounts = new Map<number, number>();
  const binSums = new Map<number, [number, number, number]>();
  const samples: Array<[number, number, number]> = [];

  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  let minLuma = 1;
  let maxLuma = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let sumR = 0;
  let sumRSq = 0;
  let sumG = 0;
  let sumGSq = 0;
  let sumB = 0;
  let sumBSq = 0;
  let brightAccentPixels = 0;
  let opaquePixels = 0;
  let sampledPixels = 0;

  for (let y = minY; y <= maxY; y += stepY) {
    for (let x = minX; x <= maxX; x += stepX) {
      const idx = (y * decoded.width + x) * decoded.channels;
      const alpha = decoded.channels >= 4 ? (decoded.pixels[idx + 3] ?? 255) / 255 : 1;
      if (alpha > 0.02) opaquePixels += 1;
      const r = Math.round((decoded.pixels[idx] ?? 0) * alpha);
      const g = Math.round((decoded.pixels[idx + 1] ?? 0) * alpha);
      const b = Math.round((decoded.pixels[idx + 2] ?? 0) * alpha);
      sampledPixels += 1;
      samples.push([r, g, b]);

      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (g < minG) minG = g;
      if (g > maxG) maxG = g;
      if (b < minB) minB = b;
      if (b > maxB) maxB = b;

      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const luma = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
      if (luma < minLuma) minLuma = luma;
      if (luma > maxLuma) maxLuma = luma;
      sumLuma += luma;
      sumLumaSq += luma * luma;
      sumR += rn;
      sumRSq += rn * rn;
      sumG += gn;
      sumGSq += gn * gn;
      sumB += bn;
      sumBSq += bn * bn;

      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (luma >= 0.18 || chroma >= 40) {
        brightAccentPixels += 1;
      }

      const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      binCounts.set(bin, (binCounts.get(bin) ?? 0) + 1);
      const acc = binSums.get(bin);
      if (acc) {
        acc[0] += r;
        acc[1] += g;
        acc[2] += b;
      } else {
        binSums.set(bin, [r, g, b]);
      }
    }
  }

  if (sampledPixels === 0) {
    return {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      classification: "never_drawn",
      isDarkScene: false,
      webglContextLost: false,
      stats: EMPTY_FRAME_STATS,
      reason: "Zero pixels sampled from <canvas> region",
    };
  }

  let dominantBin = -1;
  let dominantCount = 0;
  for (const [bin, count] of binCounts) {
    if (count > dominantCount) {
      dominantCount = count;
      dominantBin = bin;
    }
  }
  const domSum = binSums.get(dominantBin) ?? [0, 0, 0];
  const domR = dominantCount > 0 ? domSum[0] / dominantCount : 0;
  const domG = dominantCount > 0 ? domSum[1] / dominantCount : 0;
  const domB = dominantCount > 0 ? domSum[2] / dominantCount : 0;

  let meaningfulDiffPixels = 0;
  for (const [r, g, b] of samples) {
    const dr = Math.abs(r - domR);
    const dg = Math.abs(g - domG);
    const db = Math.abs(b - domB);
    if (dr + dg + db >= 18 || Math.max(dr, dg, db) >= 10) {
      meaningfulDiffPixels += 1;
    }
  }

  const meanLuma = sumLuma / sampledPixels;
  const lumaVariance = Math.max(0, sumLumaSq / sampledPixels - meanLuma * meanLuma);
  const lumaStdDev = Math.sqrt(lumaVariance);
  const varR = Math.max(0, sumRSq / sampledPixels - (sumR / sampledPixels) ** 2);
  const varG = Math.max(0, sumGSq / sampledPixels - (sumG / sampledPixels) ** 2);
  const varB = Math.max(0, sumBSq / sampledPixels - (sumB / sampledPixels) ** 2);
  const rgbStdDev = Math.sqrt((varR + varG + varB) / 3);
  const channelSpread = maxR - minR + (maxG - minG) + (maxB - minB);
  const maxChannelDelta = Math.max(maxR - minR, maxG - minG, maxB - minB);
  const distinctColorBins = binCounts.size;
  const dominantBinRatio = dominantCount / sampledPixels;
  const nonDominantPixels = sampledPixels - dominantCount;

  const stats: DeliveryFrameStats = {
    sampledPixels,
    distinctColorBins,
    channelSpread,
    maxChannelDelta,
    meanLuma: Number(meanLuma.toFixed(4)),
    lumaStdDev: Number(lumaStdDev.toFixed(4)),
    rgbStdDev: Number(rgbStdDev.toFixed(4)),
    dominantBinRatio: Number(dominantBinRatio.toFixed(4)),
    nonDominantPixels,
    meaningfulDiffPixels,
    brightAccentPixels,
  };

  const hasColorSeparation = channelSpread >= 12 || maxChannelDelta >= 8;
  const minContentPixels = sampledPixels >= 32 ? 2 : 1;
  const hasSampledContent =
    opaquePixels > 0 && hasColorSeparation &&
    (
      (meaningfulDiffPixels >= minContentPixels && (distinctColorBins >= 2 || channelSpread >= 24)) ||
      (rgbStdDev >= 0.008 && nonDominantPixels >= minContentPixels) ||
      (lumaStdDev >= 0.008 && nonDominantPixels >= minContentPixels) ||
      (distinctColorBins >= 4 && nonDominantPixels >= minContentPixels)
    );

  const isDarkScene = meanLuma <= 0.16;
  const sparseDetailVerified = !hasSampledContent && hasSparseCanvasDetail(
    decoded, { minX, minY, maxX, maxY }, [domR, domG, domB], isDarkScene,
  );
  if (hasSampledContent || sparseDetailVerified) {
    return {
      nonBlank: true,
      distinctColorBins,
      channelSpread,
      sampledPixels,
      classification: isDarkScene ? "dark_scene_valid" : "rendered",
      isDarkScene,
      webglContextLost: false,
      stats: sparseDetailVerified ? { ...stats, sparseDetailVerified: true } : stats,
    };
  }

  // Uniform or dead frame: determine exact classification so AI repair gets crystal-clear diagnosis.
  let classification: CanvasFrameClassification;
  let detailLabel: string;
  if (opaquePixels === 0) {
    classification = "never_drawn";
    detailLabel = "No visible content in the transparent canvas frame";
  } else if (
    runtimeHealth &&
    runtimeHealth.hasCanvasContext &&
    runtimeHealth.webglDrawCalls === 0 &&
    runtimeHealth.canvas2dDrawCalls === 0
  ) {
    classification = "never_drawn";
    detailLabel = "Canvas context initialized but zero draw calls executed (first frame never rendered)";
  } else if (meanLuma <= 0.03 && maxLuma <= 0.06) {
    classification = "blank_black";
    detailLabel = "Canvas rendered a pure black dead frame";
  } else if (meanLuma >= 0.97 && minLuma >= 0.94) {
    classification = "blank_white";
    detailLabel = "Canvas rendered a pure white dead frame";
  } else {
    classification = "uniform_solid";
    detailLabel = "Canvas rendered a uniform solid-color frame with no visible scene geometry";
  }

  return {
    nonBlank: false,
    distinctColorBins,
    channelSpread,
    sampledPixels,
    classification,
    isDarkScene: false,
    webglContextLost: false,
    stats,
    reason:
      `${detailLabel} ` +
      `(classification=${classification}, meanLuma=${stats.meanLuma}, lumaStdDev=${stats.lumaStdDev}, ` +
      `distinctColorBins=${stats.distinctColorBins}, channelSpread=${stats.channelSpread}, ` +
      `meaningfulDiffPixels=${stats.meaningfulDiffPixels}/${stats.sampledPixels})`,
  };
}

export interface BuildDeliveryHealthReportInput {
  readonly viewportId?: ViewportId;
  readonly canvasCheck?: CanvasHealthAssessment | null;
  readonly pageErrors?: readonly string[];
  readonly consoleErrors?: readonly string[];
  readonly missingAssets?: readonly string[];
  readonly nonBlockingWarnings?: readonly string[];
  readonly navigationError?: string | undefined;
  readonly inputError?: string | undefined;
  readonly startTransitionError?: string | undefined;
  readonly seedSceneMismatch?: string | undefined;
}

/**
 * Builds a structured, actionable delivery health report classifying blocking failures into
 * `blank_frame`, `startup_crash`, and `missing_asset`, with concrete frame metrics, file:line
 * locations, and missing asset URLs formatted for upper-layer AI self-repair rounds.
 */
export function buildDeliveryHealthReport(
  input: BuildDeliveryHealthReportInput,
): DeliveryHealthReport {
  const diagnostics: DeliveryHealthDiagnostic[] = [];
  const nonBlockingWarnings: string[] = [...(input.nonBlockingWarnings ?? [])];
  const vp = input.viewportId;

  const canvasCheck = input.canvasCheck;
  if (canvasCheck && !canvasCheck.nonBlank) {
    const code = canvasCheck.classification.toUpperCase();
    const fixByClass: Record<CanvasFrameClassification, string> = {
      rendered: "",
      dark_scene_valid: "",
      no_canvas: "Ensure the game mounts a visible <canvas> element with positive width/height inside the viewport on boot.",
      zero_dimension: "Ensure canvas.width and canvas.height are initialized to positive integers before the first render pass.",
      offscreen_canvas: "Keep the primary game <canvas> positioned inside the visible viewport bounds.",
      context_lost: "Fix WebGL context loss (avoid excessive GPU allocations/oversized textures/dispose leaks and handle webglcontextlost).",
      never_drawn: "Ensure the game's render loop executes at least one draw call after boot instead of leaving an empty clear buffer.",
      blank_black: "Ensure lights, camera framing, shaders, and scene meshes/sprites draw visible foreground content on the first frame (not a solid black clear).",
      blank_white: "Check renderer clearColor/exposure/post-processing and ensure the scene draws visible entities rather than a solid white frame.",
      uniform_solid: "Verify the scene camera, entity spawn coordinates, and draw loop actually paint actors/world geometry over the background clear color.",
    };
    diagnostics.push({
      category: "blank_frame",
      severity: "blocking",
      code,
      summary: `Blank or unrendered canvas (${canvasCheck.classification})`,
      detail: canvasCheck.reason ?? `Canvas failed render health check (${canvasCheck.classification})`,
      actionableFix: fixByClass[canvasCheck.classification],
      ...(vp ? { viewportId: vp } : {}),
      frameStats: canvasCheck.stats,
    });
  }

  if (input.navigationError) {
    diagnostics.push({
      category: "startup_crash",
      severity: "blocking",
      code: "NAVIGATION_FAILED",
      summary: "Game document failed to load",
      detail: input.navigationError,
      actionableFix: "Check index.html entry script paths and ensure the bundle boots within timeout without infinite synchronous loops.",
      ...(vp ? { viewportId: vp } : {}),
    });
  }

  for (const raw of input.pageErrors ?? []) {
    const text = raw.trim();
    if (!text) continue;
    const locMatch = /(?:\(|@\s*)([^\s()]+:\d+(?::\d+)?)\)?/.exec(text);
    const isRejection = /UnhandledPromiseRejection|in promise/i.test(text);
    diagnostics.push({
      category: "startup_crash",
      severity: "blocking",
      code: isRejection ? "UNHANDLED_REJECTION" : "UNCAUGHT_PAGE_ERROR",
      summary: isRejection ? "Unhandled promise rejection during runtime" : "Uncaught JavaScript runtime exception",
      detail: text,
      actionableFix: locMatch?.[1]
        ? `Inspect ${locMatch[1]} and fix the thrown error / rejected promise before returning control to the render loop.`
        : "Fix the uncaught JavaScript exception and add defensive null/init guards in startup & update code.",
      ...(vp ? { viewportId: vp } : {}),
      ...(locMatch?.[1] ? { location: locMatch[1] } : {}),
    });
  }

  const seenAssetUrls = new Set<string>();
  for (const raw of input.missingAssets ?? []) {
    const text = raw.trim();
    if (!text) continue;
    const urlMatch = /(?:https?:\/\/[^\s)]+|\/[^\s)]+\.[a-z0-9]{1,8}(?:\?[^\s)]*)?)/i.exec(text);
    const assetUrl = urlMatch?.[0];
    if (assetUrl) seenAssetUrls.add(assetUrl);
    const tag = /\[MISSING_ASSET:([a-z]+)\]/i.exec(text)?.[1]?.toLowerCase();
    const kind = tag ?? (assetUrl ? classifyAssetUrlKind(assetUrl) : null);
    const isAudio = kind === "audio" || (!kind && /decodeAudioData|MEDIA_ERR/i.test(text));
    const isModel = kind === "model";
    const isTexture = kind === "texture";
    const code = isAudio
      ? "AUDIO_DECODE_OR_LOAD_ERROR"
      : isModel
        ? "BROKEN_OR_MISSING_MODEL"
        : isTexture
          ? "MISSING_OR_BROKEN_TEXTURE"
          : "MISSING_CRITICAL_ASSET";
    diagnostics.push({
      category: "missing_asset",
      severity: "blocking",
      code,
      summary: isAudio
        ? "Audio asset failed to load or decode"
        : isModel
          ? "3D model asset failed to load or parse"
          : isTexture
            ? "Texture/image asset failed to load"
            : "Critical runtime asset failed to load",
      detail: text,
      actionableFix: assetUrl
        ? `Ensure "${assetUrl}" exists in the project bundle with valid non-corrupt bytes, or update the loader path to a valid asset.`
        : "Fix the broken/missing asset path or invalid binary/audio payload so every referenced game resource loads cleanly.",
      ...(vp ? { viewportId: vp } : {}),
      ...(assetUrl ? { assetUrl } : {}),
    });
  }

  for (const raw of input.consoleErrors ?? []) {
    const text = raw.trim();
    if (!text) continue;
    const classified = classifyConsoleMessageForDelivery(text, "error");
    if (!classified.blocking) {
      nonBlockingWarnings.push(text);
      continue;
    }
    if (classified.category === "missing_asset") {
      const urlMatch = /(?:https?:\/\/[^\s)]+|\/[^\s)]+\.[a-z0-9]{1,8}(?:\?[^\s)]*)?)/i.exec(text);
      const assetUrl = urlMatch?.[0];
      if (assetUrl && seenAssetUrls.has(assetUrl)) continue;
      diagnostics.push({
        category: "missing_asset",
        severity: "blocking",
        code: classified.code,
        summary: `Critical ${classified.assetKind ?? "game"} asset error reported in console`,
        detail: text,
        actionableFix: assetUrl
          ? `Fix or replace missing/corrupt asset "${assetUrl}" referenced at runtime.`
          : "Resolve the console asset/media decode error by providing a valid asset or fixing the asset URL.",
        ...(vp ? { viewportId: vp } : {}),
        ...(assetUrl ? { assetUrl } : {}),
      });
    } else if (classified.category === "blank_frame") {
      if (!diagnostics.some((d) => d.category === "blank_frame")) {
        diagnostics.push({
          category: "blank_frame",
          severity: "blocking",
          code: classified.code,
          summary: "WebGL context loss reported in console",
          detail: text,
          actionableFix: "Eliminate WebGL context loss by fixing shader/buffer/texture leaks or invalid GL calls.",
          ...(vp ? { viewportId: vp } : {}),
        });
      }
    } else {
      diagnostics.push({
        category: "startup_crash",
        severity: "blocking",
        code: classified.code,
        summary: "Runtime console.error during boot or smoke interaction",
        detail: text,
        actionableFix: "Resolve the runtime error logged via console.error so boot and initial gameplay execute cleanly.",
        ...(vp ? { viewportId: vp } : {}),
      });
    }
  }

  if (input.inputError) {
    diagnostics.push({
      category: "startup_crash",
      severity: "blocking",
      code: "SMOKE_INPUT_ERROR",
      summary: "Initial smoke input failed",
      detail: input.inputError,
      actionableFix: "Ensure initial Start control and keyboard/touch handlers work cleanly without throwing.",
      ...(vp ? { viewportId: vp } : {}),
    });
  }
  if (input.startTransitionError) {
    diagnostics.push({
      category: "startup_crash",
      severity: "blocking",
      code: "START_TRANSITION_STALLED",
      summary: "Start control did not transition game into playing phase",
      detail: input.startTransitionError,
      actionableFix: "Wire the visible Start button to transition phase from 'menu' to 'playing'.",
      ...(vp ? { viewportId: vp } : {}),
    });
  }
  if (input.seedSceneMismatch) {
    diagnostics.push({
      category: "startup_crash",
      severity: "blocking",
      code: "SEED_SCENE_MISMATCH",
      summary: "Runtime seed/scene query parameters were not honored",
      detail: input.seedSceneMismatch,
      actionableFix: "Parse `seed` (including seed=0!) and `scene` query params and reflect them in window.__PRESSMAKE__.getSnapshot().",
      ...(vp ? { viewportId: vp } : {}),
    });
  }

  const categories = [...new Set(diagnostics.map((d) => d.category))];
  const ok = diagnostics.length === 0;
  const repairLines = diagnostics.map((d) => {
    const tag = `[${d.category.toUpperCase()}:${d.code}]`;
    const extras: string[] = [];
    if (d.location) extras.push(`at=${d.location}`);
    if (d.assetUrl) extras.push(`asset=${d.assetUrl}`);
    if (d.frameStats) {
      extras.push(
        `frame(meanLuma=${d.frameStats.meanLuma},lumaStdDev=${d.frameStats.lumaStdDev},bins=${d.frameStats.distinctColorBins},spread=${d.frameStats.channelSpread})`,
      );
    }
    const meta = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    return `${tag} ${d.detail}${meta} -> Fix: ${d.actionableFix}`;
  });

  const repairSummary = ok
    ? canvasCheck?.classification === "dark_scene_valid"
      ? "Delivery health gate passed (valid dark/nocturnal scene rendered cleanly)"
      : "Delivery health gate passed"
    : `Delivery health gate blocked candidate [${categories.join(", ")}] (${diagnostics.length} blocking issue${diagnostics.length === 1 ? "" : "s"})`;

  const repairPromptContext = formatDeliveryRepairContext({
    ok,
    passed: ok,
    categories,
    diagnostics,
    nonBlockingWarnings,
    ...(canvasCheck ? { canvasClassification: canvasCheck.classification, frameStats: canvasCheck.stats } : {}),
    repairSummary,
    repairLines,
    repairPromptContext: "",
  });

  return {
    ok,
    passed: ok,
    categories,
    diagnostics,
    nonBlockingWarnings,
    ...(canvasCheck ? { canvasClassification: canvasCheck.classification, frameStats: canvasCheck.stats } : {}),
    repairSummary,
    repairLines,
    repairPromptContext,
  };
}

/**
 * Formats a `DeliveryHealthReport` into a concise, structured self-repair context block ready
 * to be fed directly into an AI repair turn.
 */
export function formatDeliveryRepairContext(report: DeliveryHealthReport): string {
  if (report.ok) {
    return report.repairSummary;
  }
  const lines: string[] = [
    `[DELIVERY_HEALTH_GATE_FAILED] ${report.repairSummary}`,
    `Failure Categories: ${report.categories.join(", ")}`,
  ];
  if (report.frameStats && report.canvasClassification) {
    const s = report.frameStats;
    lines.push(
      `Frame Stats: classification=${report.canvasClassification}, meanLuma=${s.meanLuma}, lumaStdDev=${s.lumaStdDev}, rgbStdDev=${s.rgbStdDev}, distinctColorBins=${s.distinctColorBins}, channelSpread=${s.channelSpread}, meaningfulDiffPixels=${s.meaningfulDiffPixels}/${s.sampledPixels}`,
    );
  }
  lines.push("Blocking Diagnostics:");
  for (const line of report.repairLines.slice(0, 8)) {
    lines.push(`- ${line}`);
  }
  return lines.join("\n");
}

export interface GuardedCandidateAttempt<TVersion> {
  readonly candidate: TVersion;
  readonly evidence: PlaytestEvidence;
  readonly healthReport: DeliveryHealthReport;
}

export interface GuardedCandidateDeliveryOptions<TVersion> {
  readonly currentPlayable: TVersion;
  readonly maxRepairRounds?: number;
  readonly produceAndVerify: (params: {
    readonly round: number;
    readonly repairContext?: string;
    readonly previousReport?: DeliveryHealthReport;
  }) => Promise<GuardedCandidateAttempt<TVersion>>;
}

export interface GuardedCandidateDeliveryResult<TVersion> {
  readonly promoted: boolean;
  readonly activeVersion: TVersion;
  readonly repairRoundsUsed: number;
  readonly totalAttempts: number;
  readonly lastReport: DeliveryHealthReport;
  readonly lastEvidence: PlaytestEvidence;
  readonly repairHistory: readonly DeliveryHealthReport[];
}

/**
 * Self-contained candidate isolation & bounded self-repair guard:
 * - Never overwrites `currentPlayable` unless a candidate passes BOTH PlaytestEvidence promotion
 *   AND the delivery health gate.
 * - Caps automatic repair rounds at `maxRepairRounds` (default 2, hard-capped at 2), feeding
 *   the structured `repairPromptContext` to each retry and safely preserving `currentPlayable`
 *   if all retries fail.
 */
export async function runGuardedCandidateDelivery<TVersion>(
  options: GuardedCandidateDeliveryOptions<TVersion>,
): Promise<GuardedCandidateDeliveryResult<TVersion>> {
  const maxRepairRounds = Math.max(0, Math.min(2, Math.floor(options.maxRepairRounds ?? 2)));
  const repairHistory: DeliveryHealthReport[] = [];
  let previousReport: DeliveryHealthReport | undefined;
  let lastAttempt: GuardedCandidateAttempt<TVersion> | undefined;

  for (let round = 0; round <= maxRepairRounds; round++) {
    const attempt = await options.produceAndVerify({
      round,
      ...(previousReport
        ? { repairContext: previousReport.repairPromptContext, previousReport }
        : {}),
    });
    lastAttempt = attempt;
    if (attempt.evidence.promotable && attempt.healthReport.ok) {
      return {
        promoted: true,
        activeVersion: attempt.candidate,
        repairRoundsUsed: round,
        totalAttempts: round + 1,
        lastReport: attempt.healthReport,
        lastEvidence: attempt.evidence,
        repairHistory,
      };
    }
    repairHistory.push(attempt.healthReport);
    previousReport = attempt.healthReport;
  }

  return {
    promoted: false,
    activeVersion: options.currentPlayable,
    repairRoundsUsed: maxRepairRounds,
    totalAttempts: maxRepairRounds + 1,
    lastReport: lastAttempt!.healthReport,
    lastEvidence: lastAttempt!.evidence,
    repairHistory,
  };
}
