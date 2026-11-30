import type { EngineId } from "@pressmake/protocol";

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

const MB = 1024 * 1024;
const WEB_JS_ENGINES: readonly EngineId[] = ["phaser-2d", "three-3d"];
const ALL_WEB_ENGINES: readonly EngineId[] = ["phaser-2d", "three-3d", "godot-4"];

export const EXPORT_TARGET_PROFILES: Readonly<Record<ExportTargetId, ExportTargetProfile>> = {
  mraid: {
    id: "mraid",
    version: "1.0.0",
    label: "MRAID 3.0 Playable Ad",
    category: "playable-ad",
    format: "html",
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
};

export const EXPORT_TARGET_PROFILE_LIST: readonly ExportTargetProfile[] =
  Object.values(EXPORT_TARGET_PROFILES);

export function isExportTargetId(value: string): value is ExportTargetId {
  return Object.prototype.hasOwnProperty.call(EXPORT_TARGET_PROFILES, value);
}

export function getExportTargetProfile(id: ExportTargetId): ExportTargetProfile {
  return EXPORT_TARGET_PROFILES[id];
}
