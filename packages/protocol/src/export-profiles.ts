import type { EngineId } from "./engine.js";

export type ExportTargetId =
  | "mraid"
  | "applovin"
  | "unity-ads"
  | "google-ads"
  | "meta"
  | "tiktok-pangle"
  | "mintegral"
  | "moloco"
  | "liftoff"
  | "itch-zip"
  | "wechat-minigame"
  | "douyin-minigame"
  | "telegram-miniapp"
  | "discord-activity"
  | "desktop-launcher-zip";

export type ExportTargetCategory = "playable-ad" | "platform" | "desktop";
export type ExportTargetFormat = "html" | "zip";
export type ExportTargetSurfaceTier = "core_web" | "quarantined_extension";
export type ExportTargetMaturity = "production" | "scaffold";
export type ExportCtaHook =
  | "mraid.open"
  | "ExitApi.exit"
  | "FbPlayableAd.onCTAClick"
  | "window.openAppStore"
  | "window.install"
  | "none";

export interface ExportTargetProfile {
  readonly id: ExportTargetId;
  readonly version: string;
  readonly label: string;
  readonly category: ExportTargetCategory;
  readonly format: ExportTargetFormat;
  /** ADR-006 tiering: separates standard Web core delivery from quarantined advanced extensions. */
  readonly surfaceTier: ExportTargetSurfaceTier;
  /** ADR-006 honesty label: distinguishes production formatters from unverified platform scaffolds. */
  readonly maturity: ExportTargetMaturity;
  readonly quarantineReason?: string;
  readonly outputKind?: "scaffold";
  readonly maxBytes: number;
  readonly allowWasmOrPck: boolean;
  readonly forbidXhr: boolean;
  readonly forbidMraidTag: boolean;
  readonly injectMraidHead: boolean;
  readonly ctaHook: ExportCtaHook;
  readonly requiredManifestFiles: readonly string[];
  readonly supportedEngines: readonly EngineId[];
}

export type CoreWebExportTargetProfile = ExportTargetProfile & {
  readonly surfaceTier: "core_web";
};

export type QuarantinedExportTargetProfile = ExportTargetProfile & {
  readonly surfaceTier: "quarantined_extension";
};

export type CoreWebExportTargetId = "fixed-link-qr" | "itch-zip" | "single-file-html";

export interface CoreWebExportTarget {
  readonly id: CoreWebExportTargetId;
  readonly label: string;
  readonly labelZh: string;
  readonly format: "url_qr" | "zip" | "html";
  readonly surfaceTier: "core_web";
  readonly maturity: "production";
  readonly supportedEngines: readonly EngineId[];
  readonly profileId?: ExportTargetId;
  readonly unsupportedEngineNotice?: string;
}

const MB = 1024 * 1024;
const WEB_JS_ENGINES: readonly EngineId[] = Object.freeze(["phaser-2d", "three-3d"]);
const ALL_WEB_ENGINES: readonly EngineId[] = Object.freeze(["phaser-2d", "three-3d", "godot-4"]);

const AD_EXTENSION_QUARANTINE_REASON =
  "Frozen playable-ad formatter under ADR-006. Network acceptance remains unverified.";
const PLATFORM_SCAFFOLD_QUARANTINE_REASON =
  "Platform scaffold isolated in advanced extension tier per ADR-006; requires platform runtime, input/audio, bundle budget, and review verification before store submission.";
const DESKTOP_LAUNCHER_QUARANTINE_REASON =
  "Advanced desktop loopback launcher extension isolated per ADR-006; not equivalent to native desktop distribution.";

const exportTargetProfiles = {
  mraid: {
    id: "mraid",
    version: "1.0.0",
    label: "MRAID 3.0 Playable Ad",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: true,
    ctaHook: "mraid.open",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  applovin: {
    id: "applovin",
    version: "1.0.0",
    label: "AppLovin Playable Ad",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: true,
    ctaHook: "mraid.open",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  "unity-ads": {
    id: "unity-ads",
    version: "1.0.0",
    label: "Unity Ads Playable",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "mraid.open",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  "google-ads": {
    id: "google-ads",
    version: "1.0.0",
    label: "Google App Campaigns (ExitApi)",
    category: "playable-ad",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "ExitApi.exit",
    requiredManifestFiles: ["index.html"],
    supportedEngines: WEB_JS_ENGINES,
  },
  meta: {
    id: "meta",
    version: "1.0.0",
    label: "Meta Playable Ad (2 MB HTML)",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 2 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "FbPlayableAd.onCTAClick",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  "tiktok-pangle": {
    id: "tiktok-pangle",
    version: "1.0.0",
    label: "TikTok / Pangle Playable ZIP",
    category: "playable-ad",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "window.openAppStore",
    requiredManifestFiles: ["index.html", "config.json"],
    supportedEngines: WEB_JS_ENGINES,
  },
  mintegral: {
    id: "mintegral",
    version: "1.0.0",
    label: "Mintegral Playable Ad",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "window.install",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  moloco: {
    id: "moloco",
    version: "1.0.0",
    label: "Moloco Playable (Strict No-XHR)",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: true,
    forbidMraidTag: true,
    injectMraidHead: false,
    ctaHook: "FbPlayableAd.onCTAClick",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  liftoff: {
    id: "liftoff",
    version: "1.0.0",
    label: "Liftoff / Vungle Playable Ad",
    category: "playable-ad",
    format: "html",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: AD_EXTENSION_QUARANTINE_REASON,
    maxBytes: 5 * MB,
    allowWasmOrPck: false,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: true,
    ctaHook: "mraid.open",
    requiredManifestFiles: [],
    supportedEngines: WEB_JS_ENGINES,
  },
  "itch-zip": {
    id: "itch-zip",
    version: "1.0.0",
    label: "itch.io / Web Portal HTML5 ZIP",
    category: "platform",
    format: "zip",
    surfaceTier: "core_web",
    maturity: "production",
    maxBytes: 500 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: ["index.html"],
    supportedEngines: ALL_WEB_ENGINES,
  },
  "wechat-minigame": {
    id: "wechat-minigame",
    version: "1.0.0",
    label: "WeChat Mini Game Scaffold",
    category: "platform",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: PLATFORM_SCAFFOLD_QUARANTINE_REASON,
    outputKind: "scaffold",
    maxBytes: 20 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: ["index.html", "game.json", "project.config.json", "game.js", "README-PLATFORM.txt"],
    supportedEngines: WEB_JS_ENGINES,
  },
  "douyin-minigame": {
    id: "douyin-minigame",
    version: "1.0.0",
    label: "Douyin Mini Game Scaffold",
    category: "platform",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: PLATFORM_SCAFFOLD_QUARANTINE_REASON,
    outputKind: "scaffold",
    maxBytes: 20 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: ["index.html", "game.json", "project.tt.json", "game.js", "README-PLATFORM.txt"],
    supportedEngines: WEB_JS_ENGINES,
  },
  "telegram-miniapp": {
    id: "telegram-miniapp",
    version: "1.0.0",
    label: "Telegram Mini App Scaffold",
    category: "platform",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: PLATFORM_SCAFFOLD_QUARANTINE_REASON,
    outputKind: "scaffold",
    maxBytes: 50 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: ["index.html", "telegram-miniapp.json", "README-PLATFORM.txt"],
    supportedEngines: ALL_WEB_ENGINES,
  },
  "discord-activity": {
    id: "discord-activity",
    version: "1.0.0",
    label: "Discord Activity Scaffold",
    category: "platform",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: PLATFORM_SCAFFOLD_QUARANTINE_REASON,
    outputKind: "scaffold",
    maxBytes: 50 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: ["index.html", "discord-activity.json", "README-PLATFORM.txt", "discord-sdk-bootstrap.js"],
    supportedEngines: ALL_WEB_ENGINES,
  },
  "desktop-launcher-zip": {
    id: "desktop-launcher-zip",
    version: "1.0.0",
    label: "Desktop Double-Click Launcher ZIP",
    category: "desktop",
    format: "zip",
    surfaceTier: "quarantined_extension",
    maturity: "scaffold",
    quarantineReason: DESKTOP_LAUNCHER_QUARANTINE_REASON,
    maxBytes: 500 * MB,
    allowWasmOrPck: true,
    forbidXhr: false,
    forbidMraidTag: false,
    injectMraidHead: false,
    ctaHook: "none",
    requiredManifestFiles: [
      "index.html",
      "Launch-macOS.command",
      "Launch-Windows.bat",
      "Launch-Linux.sh",
      "README-PLAY.txt",
    ],
    supportedEngines: ALL_WEB_ENGINES,
  },
} as const satisfies Readonly<Record<ExportTargetId, ExportTargetProfile>>;

export const EXPORT_TARGET_PROFILES: Readonly<Record<ExportTargetId, ExportTargetProfile>> = exportTargetProfiles;

export const EXPORT_TARGET_PROFILE_LIST: readonly ExportTargetProfile[] = Object.freeze(
  Object.values(EXPORT_TARGET_PROFILES).map((profile) => {
    Object.freeze(profile.requiredManifestFiles);
    return Object.freeze(profile);
  }),
);
Object.freeze(EXPORT_TARGET_PROFILES);

const itchZipProfile = exportTargetProfiles["itch-zip"];

/**
 * Default Web-first core delivery options per ADR-006:
 * 1. Fixed Checkpoint Link / QR (`lan_qr` zero-config or credentialed `public_static`)
 * 2. Standard HTML5 ZIP (`itch-zip`)
 * 3. Portable Single-File HTML (for JS Web engines; explicitly refuses unsupported `.wasm`/`.pck` bundles)
 */
export const CORE_WEB_EXPORT_TARGETS: readonly CoreWebExportTarget[] = Object.freeze([
  Object.freeze({
    id: "fixed-link-qr",
    label: "Fixed-Version Link & QR Code",
    labelZh: "固定版本链接 / 扫码即玩 (QR)",
    format: "url_qr",
    surfaceTier: "core_web",
    maturity: "production",
    supportedEngines: ALL_WEB_ENGINES,
  }),
  Object.freeze({
    id: itchZipProfile.id,
    label: itchZipProfile.label,
    labelZh: "标准 HTML5 ZIP 导出包",
    format: itchZipProfile.format,
    surfaceTier: itchZipProfile.surfaceTier,
    maturity: itchZipProfile.maturity,
    supportedEngines: itchZipProfile.supportedEngines,
    profileId: itchZipProfile.id,
  }),
  Object.freeze({
    id: "single-file-html",
    label: "Portable Single-File HTML",
    labelZh: "单文件便携 HTML (.html)",
    format: "html",
    surfaceTier: "core_web",
    maturity: "production",
    supportedEngines: WEB_JS_ENGINES,
    unsupportedEngineNotice:
      "Single-file HTML does not support Godot .wasm/.pck bundles; use Standard HTML5 ZIP or Fixed-Version Link instead.",
  }),
]);

export function isExportTargetId(value: string): value is ExportTargetId {
  return Object.prototype.hasOwnProperty.call(EXPORT_TARGET_PROFILES, value);
}

export function getExportTargetProfile(id: ExportTargetId): ExportTargetProfile {
  return EXPORT_TARGET_PROFILES[id];
}

/**
 * Returns the default Web mainline delivery targets only:
 * Fixed-Version Link/QR, Standard HTML5 ZIP, and Single-File HTML.
 */
export function listCoreExportTargets(): readonly CoreWebExportTarget[] {
  return CORE_WEB_EXPORT_TARGETS;
}

/**
 * Returns the subset of the 15 versioned `ExportTargetProfile` records classified as `core_web`.
 */
export function listCoreExportTargetProfiles(): readonly CoreWebExportTargetProfile[] {
  return EXPORT_TARGET_PROFILE_LIST.filter(
    (p): p is CoreWebExportTargetProfile => p.surfaceTier === "core_web",
  );
}

/**
 * Returns all 14 quarantined advanced extension profiles (9 ad networks + 4 platform scaffolds +
 * desktop launcher wrapper), preserving backward-compatible IDs while isolating them out of default Web delivery.
 */
export function listQuarantinedExtensionTargets(): readonly QuarantinedExportTargetProfile[] {
  return EXPORT_TARGET_PROFILE_LIST.filter(
    (p): p is QuarantinedExportTargetProfile => p.surfaceTier === "quarantined_extension",
  );
}

export function isQuarantinedExtensionTarget(id: ExportTargetId): boolean {
  return EXPORT_TARGET_PROFILES[id].surfaceTier === "quarantined_extension";
}
