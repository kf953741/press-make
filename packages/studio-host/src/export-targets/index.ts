import { createHash } from "node:crypto";
import path from "node:path";
import { transformSync } from "esbuild";
import { gzipSync } from "node:zlib";
import type { EngineId } from "@pressmake/protocol";
import { parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { writeAtomicExportFile, type ExportDestinationOptions } from "../export-destination.js";
import { buildSingleFileHtmlFromEntries } from "../single-file-export.js";
import { buildDeterministicZip, verifyItchHtml5Zip, type ZipFileInput } from "../zip-export.js";
import { appendDoubleClickLaunchers, buildDoubleClickLauncherFiles, sanitizeLauncherTitle } from "./launchers.js";
import { resolveMolocoNoXhrHtml } from "./moloco.js";
import { adElements, assertAdCssUrls, assertAdHtmlUrls, assertAdScriptUrls, attribute, hasMraidTag, isJavaScriptTag } from "./ad-validation.js";
import {
  getExportTargetProfile,
  type ExportTargetFormat,
  type ExportTargetId,
  type ExportTargetProfile,
} from "./profiles.js";

export * from "./profiles.js";
export * from "./moloco.js";
export * from "./launchers.js";

export const GOOGLE_EXITAPI_URL = "https://tpc.googlesyndication.com/pagead/gadgets/html5/api/exitapi.js";
export const TIKTOK_PLAYABLE_SDK_URL = "https://sf16-muse-va.ibytedtos.com/obj/union-fe-nc-i18n/playable/sdk/playable-sdk.js";
export const TELEGRAM_WEB_APP_URL = "https://telegram.org/js/telegram-web-app.js";
const GOOGLE_ADS_MAX_FILES = 512;
const GOOGLE_ASSET_TYPES = new Set([".css", ".gif", ".html", ".jpeg", ".jpg", ".js", ".png", ".svg"]);

function validateGoogleAssets(entries: readonly ZipFileInput[]): void {
  for (const entry of entries) {
    const extension = path.posix.extname(entry.path).toLowerCase();
    if (!GOOGLE_ASSET_TYPES.has(extension) || !/^[a-z0-9._/-]+$/i.test(entry.path)) {
      throw new Error(`Google Ads does not support asset path or file type: ${entry.path}`);
    }
    const data = entry.data;
    if ((extension === ".png" && data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") ||
        ((extension === ".jpeg" || extension === ".jpg") && data.subarray(0, 3).toString("hex") !== "ffd8ff") ||
        (extension === ".gif" && !/^GIF8[79]a$/.test(data.subarray(0, 6).toString("ascii"))) ||
        (extension === ".svg" && !adElements(data.toString("utf8")).some((node) => node.tagName === "svg"))) {
      throw new Error(`Google Ads asset MIME does not match its file extension: ${entry.path}`);
    }
  }
}

function checkPackedAdUrls(entries: readonly ZipFileInput[], allowedScript: string): void {
  const checkJs = (code: string, context: string) => assertAdScriptUrls(
    transformSync(code, { legalComments: "none", minifySyntax: true, logLevel: "silent" }).code,
    context,
  );
  for (const entry of entries) {
    const extension = path.posix.extname(entry.path).toLowerCase();
    if (extension === ".html" || extension === ".svg") {
      assertAdHtmlUrls(entry.data.toString("utf8"), {
        allowedScript,
        checkScript: (code) => checkJs(code, entry.path),
      });
    } else if (extension === ".css") {
      assertAdCssUrls(entry.data.toString("utf8"), entry.path);
    } else if (/^\.[cm]?js$/.test(extension)) {
      checkJs(entry.data.toString("utf8"), entry.path);
    }
  }
}

function injectBeforeBodyScripts(html: string, snippet: string): string {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const htmlNode = doc.childNodes.find((node) => "tagName" in node && node.tagName === "html");
  const body = htmlNode && "childNodes" in htmlNode
    ? htmlNode.childNodes.find((node) => "tagName" in node && node.tagName === "body")
    : undefined;
  const at = (body as DefaultTreeAdapterTypes.Element | undefined)?.sourceCodeLocation?.startTag?.endOffset;
  if (at === undefined) return injectIntoHead(html, snippet, "first");
  return html.slice(0, at) + snippet + html.slice(at);
}


export interface ExportComplianceCheck {
  id: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface BuildExportTargetPackageOptions {
  targetId: ExportTargetId;
  entries: ReadonlyMap<string, Buffer>;
  engineId?: EngineId;
  title?: string;
  ctaUrl?: string;
  orientation?: "portrait" | "landscape";
  languages?: readonly string[];
  appId?: string;
  portHint?: number;
  outPath?: string;
  destinationOptions?: ExportDestinationOptions;
}

export interface BuildExportTargetPackageResult {
  targetId: ExportTargetId;
  profile: ExportTargetProfile;
  format: ExportTargetFormat;
  data: Buffer;
  html?: string;
  bytes: number;
  gzipBytes: number;
  sha256Hex: string;
  files: string[];
  checks: ExportComplianceCheck[];
  compliant: boolean;
  outPath?: string;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function validateOptionalCtaUrl(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512) {
    throw new Error("CTA URL exceeds maximum length of 512 characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("CTA URL must be a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Disallowed CTA URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (!/^https?:\/\/[^/\\\s?#]/i.test(trimmed)) {
    throw new Error("CTA URL must be a valid http:// or https:// URL");
  }
  return parsed.toString();
}

function findFirstElement(
  doc: DefaultTreeAdapterTypes.Document,
  tagName: string,
): DefaultTreeAdapterTypes.Element | null {
  const stack: DefaultTreeAdapterTypes.Node[] = [...doc.childNodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node) {
      if (node.tagName === tagName) return node;
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        stack.push(node.childNodes[i]!);
      }
    }
  }
  return null;
}

function stripMraidScriptTags(html: string): string {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const ranges: Array<{ start: number; end: number }> = [];
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName === "script") {
      const src = node.attrs.find((a) => a.name === "src")?.value ?? "";
      if (/mraid\.js/i.test(src) && node.sourceCodeLocation) {
        ranges.push({
          start: node.sourceCodeLocation.startOffset,
          end: node.sourceCodeLocation.endOffset,
        });
        continue;
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) stack.push(child);
    }
  }
  if (ranges.length === 0) return html;
  ranges.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const r of ranges) {
    parts.push(html.slice(cursor, r.start));
    cursor = r.end;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}

function injectIntoHead(html: string, snippet: string, position: "first" | "last"): string {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const head = findFirstElement(doc, "head");
  if (head?.sourceCodeLocation?.startTag) {
    const offset =
      position === "first"
        ? head.sourceCodeLocation.startTag.endOffset
        : (head.sourceCodeLocation.endTag?.startOffset ?? head.sourceCodeLocation.startTag.endOffset);
    return `${html.slice(0, offset)}\n${snippet}\n${html.slice(offset)}`;
  }
  const doctypeEnd =
    doc.childNodes.find((n) => n.nodeName === "#documentType")?.sourceCodeLocation?.endOffset ?? 0;
  return `${html.slice(0, doctypeEnd)}\n<head>\n${snippet}\n</head>\n${html.slice(doctypeEnd)}`;
}

function isMraidScriptFirstInHead(html: string): boolean {
  const doc = parse(html);
  const head = findFirstElement(doc, "head");
  if (!head) return false;
  for (const child of head.childNodes) {
    if ("tagName" in child) {
      if (child.tagName !== "script") return false;
      const src = child.attrs.find((a) => a.name === "src")?.value?.trim() ?? "";
      return src === "mraid.js";
    }
  }
  return false;
}

function makeCtaButtonMountSnippet(label: string, waitReady: boolean): string {
  return String.raw`
  const mountCta = () => {
    if (typeof document === "undefined" || !document.body) return;
    const cta = document.createElement("button");
    cta.id = "pressmake-playable-cta";
    cta.type = "button";
    cta.textContent = ${scriptJson(label)};
    ${waitReady ? "cta.disabled = true;" : ""}
    Object.assign(cta.style, {
      position: "fixed",
      bottom: "max(88px, calc(env(safe-area-inset-bottom) + 76px))",
      right: "max(12px, env(safe-area-inset-right))",
      zIndex: "2147483647",
      minHeight: "44px",
      padding: "0 16px",
      borderRadius: "22px",
      border: "1px solid #334155",
      background: "#fff",
      color: "#0f172a",
      font: "600 15px/1.2 system-ui, sans-serif",
      cursor: "pointer",
      touchAction: "manipulation",
    });
    cta.addEventListener("click", (event) => {
      event.stopPropagation();
      globalThis.PRESSMAKE_PLAYABLE_CTA.open();
    });
    document.body.appendChild(cta);
    ${waitReady ? "globalThis.PRESSMAKE_PLAYABLE_CTA.ready(() => { cta.disabled = false; });" : ""}
  };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountCta, { once: true });
    } else {
      mountCta();
    }
  }`;
}

function makeMraidNetworkShim(
  mode: "mraid" | "applovin" | "liftoff",
  ctaUrl: string | undefined,
): string {
  const defaultUrlJson = scriptJson(ctaUrl ?? "");
  const allowFallbackOpen = mode === "mraid";
  const requireViewable = mode === "liftoff";
  return String.raw`<script data-pm-ad-shim="${mode}">
(() => {
  const defaultUrl = ${defaultUrlJson};
  const safeUrl = (u) => {
    if (typeof u !== "string" || !u.trim()) return defaultUrl;
    const c = u.trim();
    if (!/^https?:\/\/[^/\\\s?#]/i.test(c)) return "";
    try { return new URL(c).toString(); } catch { return ""; }
  };
  const open = (overrideUrl) => {
    const target = safeUrl(overrideUrl);
    try {
      const m = globalThis.mraid;
      if (target && m && typeof m.open === "function") {
        if (typeof m.getState === "function" && m.getState() === "loading") return false;
        m.open(target);
        return true;
      }
      ${allowFallbackOpen ? 'if (target && typeof globalThis.open === "function") { globalThis.open(target, "_blank", "noopener,noreferrer"); return true; }' : ""}
    } catch {}
    return false;
  };
  const ready = (cb) => {
    if (typeof cb !== "function") return;
    const m = globalThis.mraid;
    const fireWhenViewable = () => {
      ${
        requireViewable
          ? `if (m && typeof m.isViewable === "function" && !m.isViewable()) {
        let done = false;
        const onViewable = (v) => {
          if (!v || done) return;
          done = true;
          m.removeEventListener?.("viewableChange", onViewable);
          cb();
        };
        m.addEventListener?.("viewableChange", onViewable);
        return;
      }`
          : ""
      }
      cb();
    };
    if (!m || typeof m.getState !== "function" || m.getState() !== "loading") {
      fireWhenViewable();
      return;
    }
    let called = false;
    const onReady = () => {
      if (called) return;
      called = true;
      m.removeEventListener?.("ready", onReady);
      fireWhenViewable();
    };
    m.addEventListener?.("ready", onReady);
  };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: ${scriptJson(mode)}, defaultCtaUrl: defaultUrl, open, ready });${makeCtaButtonMountSnippet("Learn more", true)}
})();
</script>`;
}

function buildUnityPlayable(html: string, ctaUrl: string | undefined): string {
  const doc = parse(html);
  const pending: DefaultTreeAdapterTypes.Node[] = [doc];
  while (pending.length) {
    const node = pending.pop()!;
    if ("tagName" in node && node.tagName === "script" && isJavaScriptTag(node)) {
      const type = attribute(node, "type") ?? "text/javascript";
      node.attrs = node.attrs.filter((attr) => attr.name !== "type" && attr.name !== "data-pm-unity-script");
      node.attrs.push({ name: "type", value: "application/x-pressmake-pending" }, { name: "data-pm-unity-script", value: type });
    }
    if ("childNodes" in node) pending.push(...node.childNodes);
  }

  const lifecycle = String.raw`<script data-pm-ad-shim="unity-ads">
(() => {
  const defaultUrl = ${scriptJson(ctaUrl ?? "")};
  const m = globalThis.mraid;
  let readyForAds = false, visible = false, started = false, running = false, starting = false, interacted = false;
  const readyCallbacks = [];
  const emit = (phase) => window.dispatchEvent(new Event("pressmake:game-" + phase));
  const sync = async () => {
    if (!readyForAds || document.readyState === "loading" || starting) return;
    if (!visible) {
      if (running) { running = false; emit("pause"); }
      return;
    }
    if (started) {
      if (!running) { running = true; emit("resume"); }
      return;
    }
    starting = true;
    try {
      for (const placeholder of document.querySelectorAll("script[data-pm-unity-script]")) {
        const script = document.createElement("script");
        script.type = placeholder.getAttribute("data-pm-unity-script");
        for (const { name, value } of placeholder.attributes) {
          if (!["type", "data-pm-unity-script", "async", "defer"].includes(name)) script.setAttribute(name, value);
        }
        script.textContent = placeholder.textContent;
        const loaded = script.src || script.type === "module" ? new Promise((resolve, reject) => {
          script.addEventListener("load", resolve, { once: true });
          script.addEventListener("error", reject, { once: true });
        }) : null;
        placeholder.replaceWith(script);
        if (loaded) await loaded;
      }
      started = true;
      running = visible;
      emit("start");
      if (!visible) emit("pause");
      for (const cb of readyCallbacks.splice(0)) cb();
    } finally { starting = false; }
  };
  const update = (value) => { visible = value === true; void sync(); };
  const onReady = () => {
    if (readyForAds) return;
    readyForAds = true;
    m?.addEventListener?.("viewableChange", update);
    update(m ? m.isViewable?.() === true : true);
  };
  const open = (overrideUrl) => {
    if (!running || !interacted || !m?.open) return false;
    try {
      const url = new URL(overrideUrl || defaultUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") return false;
      m.open(url.href);
      return true;
    } catch { return false; }
  };
  const ready = (cb) => { if (typeof cb === "function") { if (started) cb(); else readyCallbacks.push(cb); } };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: "unity-ads", defaultCtaUrl: defaultUrl, open, ready });
  window.addEventListener("pointerdown", (event) => {
    if (running && event.target?.id !== "pressmake-playable-cta") interacted = true;
  }, true);
  window.addEventListener("keydown", () => { if (running) interacted = true; }, true);
  document.addEventListener("DOMContentLoaded", () => { void sync(); }, { once: true });
  if (m?.getState?.() === "loading") m.addEventListener?.("ready", onReady);
  else onReady();
  ${makeCtaButtonMountSnippet("Learn more", true)}
})();
</script>`;
  return injectIntoHead(serialize(doc), lifecycle, "first");
}

function makeMetaShim(ctaUrl: string | undefined): string {
  const defaultUrlJson = scriptJson(ctaUrl ?? "");
  return String.raw`<script data-pm-ad-shim="meta">
(() => {
  const defaultUrl = ${defaultUrlJson};
  const open = () => {
    try {
      if (globalThis.FbPlayableAd && typeof globalThis.FbPlayableAd.onCTAClick === "function") {
        globalThis.FbPlayableAd.onCTAClick();
        return true;
      }
    } catch {}
    return false;
  };
  const ready = (cb) => { if (typeof cb === "function") cb(); };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: "meta", defaultCtaUrl: defaultUrl, open, ready });${makeCtaButtonMountSnippet("Play Now", false)}
})();
</script>`;
}

function makeGoogleExitApiShim(): string {
  return String.raw`<script data-pm-ad-shim="google-ads">
(() => {
  const open = () => {
    try {
      if (globalThis.ExitApi && typeof globalThis.ExitApi.exit === "function") {
        globalThis.ExitApi.exit();
        return true;
      }
    } catch {}
    return false;
  };
  const ready = (cb) => { if (typeof cb === "function") cb(); };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: "google-ads", defaultCtaUrl: "", open, ready });${makeCtaButtonMountSnippet("Install", false)}
})();
</script>`;
}

function makeTikTokPangleShim(): string {
  return String.raw`<script data-pm-ad-shim="tiktok-pangle">
(() => {
  const open = () => {
    try {
      if (typeof window.playableSDK?.openAppStore === "function") {
        window.playableSDK.openAppStore();
        return true;
      }
    } catch {}
    try {
      if (typeof window.openAppStore === "function") {
        window.openAppStore();
        return true;
      }
    } catch {}
    return false;
  };
  const ready = (cb) => { if (typeof cb === "function") cb(); };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: "tiktok-pangle", defaultCtaUrl: "", open, ready });${makeCtaButtonMountSnippet("Download", false)}
})();
</script>`;
}

function makeMintegralShim(ctaUrl: string | undefined): string {
  const defaultUrlJson = scriptJson(ctaUrl ?? "");
  return String.raw`<script data-pm-ad-shim="mintegral">
(() => {
  const defaultUrl = ${defaultUrlJson};
  const open = () => {
    try {
      if (typeof window.install === "function") {
        window.install();
        return true;
      }
    } catch {}
    return false;
  };
  const gameStart = () => {
    if (typeof window.gameStart === "function") {
      try { window.gameStart(); } catch {}
    }
  };
  const gameEnd = () => {
    if (typeof window.gameEnd === "function") {
      try { window.gameEnd(); } catch {}
    }
  };
  const gameRetry = () => {
    if (typeof window.gameRetry === "function") {
      try { window.gameRetry(); } catch {}
    }
  };
  if (typeof window.gameStart !== "function") window.gameStart = () => {};
  if (typeof window.gameClose !== "function") window.gameClose = () => {};
  const ready = (cb) => {
    if (typeof window.gameReady === "function") {
      try { window.gameReady(); } catch {}
    }
    if (typeof cb === "function") cb();
  };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({
    mode: "mintegral",
    defaultCtaUrl: defaultUrl,
    open,
    ready,
    gameStart,
    gameEnd,
    gameRetry,
  });
  const notifyReady = () => {
    if (typeof window.gameReady === "function") {
      try { window.gameReady(); } catch {}
    }
  };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", notifyReady, { once: true });
    } else {
      notifyReady();
    }
  }${makeCtaButtonMountSnippet("Install", false)}
})();
</script>`;
}

function makeTelegramBridgeScript(): string {
  return String.raw`<script data-pm-platform-bridge="telegram-miniapp">
(() => {
  try {
    const tg = globalThis.Telegram && globalThis.Telegram.WebApp;
    if (tg) {
      if (typeof tg.ready === "function") tg.ready();
      if (typeof tg.expand === "function") tg.expand();
    }
  } catch {}
})();
</script>`;
}

function nativeMiniGameBootstrap(platform: "wx" | "tt"): string {
  return `// Add your platform's browser compatibility adapter and port game code to it.
const api = typeof ${platform} !== "undefined" ? ${platform} : null;
if (!api || typeof api.createCanvas !== "function") throw new Error("Open this scaffold in the mini-game developer tools");
const root = typeof GameGlobal !== "undefined" ? GameGlobal : globalThis;
const canvas = root.canvas || api.createCanvas();
root.canvas = canvas;
const ctx = canvas.getContext("2d");
if (ctx) {
  ctx.fillStyle = "#10253b";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#ffffff";
  ctx.font = "16px sans-serif";
  ctx.fillText("Press Make scaffold: install the game adapter", 12, 32);
}
// Replace this splash with your adapted engine bootstrap, passing canvas and api.
`;
}

function addScaffoldFile(entries: ZipFileInput[], file: string, content: string): void {
  if (entries.some((entry) => entry.path.toLowerCase() === file.toLowerCase())) {
    throw new Error(`Artifact path collides with platform scaffold: ${file}`);
  }
  entries.push({ path: file, data: Buffer.from(content, "utf8") });
}

function addScaffoldNotice(entries: ZipFileInput[], profile: ExportTargetProfile, instructions: string): void {
  addScaffoldFile(entries, "README-PLATFORM.txt", `${profile.label}\n\n${instructions}\n`);
}

function mapEntriesToZipInputs(entries: ReadonlyMap<string, Buffer>): ZipFileInput[] {
  const out: ZipFileInput[] = [];
  for (const [relPath, data] of entries) {
    out.push({ path: relPath, data });
  }
  return out;
}

function upsertZipEntry(list: ZipFileInput[], entry: ZipFileInput, overwrite: boolean): void {
  const idx = list.findIndex((item) => item.path === entry.path);
  if (idx >= 0) {
    if (overwrite) list[idx] = entry;
    return;
  }
  list.push(entry);
}

/**
 * Packages a sealed artifact for any of the 15 versioned PressMake export target profiles
 * (9 playable ad networks + 5 distribution platforms + desktop double-click launcher ZIP).
 */
export async function buildExportTargetPackage(
  opts: BuildExportTargetPackageOptions,
): Promise<BuildExportTargetPackageResult> {
  const profile = getExportTargetProfile(opts.targetId);
  const checks: ExportComplianceCheck[] = [];
  const ctaUrl = validateOptionalCtaUrl(opts.ctaUrl);
  const orientation = opts.orientation ?? "portrait";
  const title = sanitizeLauncherTitle(opts.title ?? "PressMake Game");

  if (!opts.entries.has("index.html")) {
    throw new Error("Artifact entries must include root index.html");
  }

  if (opts.engineId !== undefined) {
    if (profile.supportedEngines.includes(opts.engineId)) {
      checks.push({
        id: "engine_support",
        status: "pass",
        message: `Engine ${opts.engineId} is supported for ${profile.id}.`,
      });
    } else {
      checks.push({
        id: "engine_support",
        status: "warn",
        message: `Engine ${opts.engineId} is outside recommended engines (${profile.supportedEngines.join(", ")}) for ${profile.id}.`,
      });
    }
  }

  const hasWasmOrPck = [...opts.entries.keys()].some((rel) => /\.(?:wasm|pck)$/i.test(rel));
  if (hasWasmOrPck && !profile.allowWasmOrPck) {
    throw new Error(`Export target "${profile.id}" does not support .wasm or .pck binaries`);
  }
  checks.push({
    id: "wasm_pck_policy",
    status: "pass",
    message: profile.allowWasmOrPck
      ? "WASM/PCK assets permitted for target."
      : "No .wasm/.pck binaries present.",
  });

  let data: Buffer;
  let htmlOut: string | undefined;
  let gzipBytes: number;
  let files: string[];

  const hasSourceMraidTag = [...opts.entries].some(([name, bytes]) => /\.html$/i.test(name) && hasMraidTag(bytes.toString("utf8")));
  if (profile.id === "unity-ads" && hasSourceMraidTag) {
    throw new Error("Unity Ads supplies MRAID in the host. Remove the mraid.js script tag before exporting.");
  }
  if (profile.outputKind === "scaffold") {
    checks.push({
      id: "platform_scaffold",
      status: "warn",
      message: "Scaffold for platform integration. Complete the setup in README-PLATFORM.txt before submitting.",
    });
  }

  if (profile.format === "html") {
    if (profile.id === "moloco") {
      const moloco = resolveMolocoNoXhrHtml(opts.entries, {
        ...(ctaUrl !== undefined ? { ctaUrl } : {}),
      });
      htmlOut = moloco.html;
      data = Buffer.from(moloco.html, "utf8");
      gzipBytes = moloco.gzipBytes;
      files = ["index.html"];
      checks.push(
        {
          id: "no_xhr_identifier",
          status: "pass",
          message: `Replaced browser XHR references (${moloco.rewrittenXhrCount} rewritten).`,
        },
        {
          id: "no_fetch_call",
          status: "pass",
          message: `Replaced browser fetch references (${moloco.rewrittenFetchCount} rewritten).`,
        },
        {
          id: "no_mraid_tag",
          status: "pass",
          message: "Verified zero mraid.js references.",
        },
        {
          id: "cta_hook",
          status: "pass",
          message: "Wired FbPlayableAd.onCTAClick() CTA hook.",
        },
      );
    } else {
      const base = buildSingleFileHtmlFromEntries(opts.entries, { playableAdMode: "standard" });
      let html = stripMraidScriptTags(base.html);

      if (profile.id === "mraid") {
        html = injectIntoHead(html, '<script src="mraid.js"></script>', "first");
        html = injectIntoHead(html, makeMraidNetworkShim("mraid", ctaUrl), "last");
        checks.push(
          {
            id: "mraid_head_tag",
            status: /<script\s+src="mraid\.js"/i.test(html) ? "pass" : "fail",
            message: "Injected <script src=\"mraid.js\"></script> into <head>.",
          },
          {
            id: "cta_hook",
            status: "pass",
            message: "Wired mraid.open() CTA hook.",
          },
        );
      } else if (profile.id === "applovin") {
        html = injectIntoHead(html, '<script src="mraid.js"></script>', "first");
        html = injectIntoHead(html, makeMraidNetworkShim("applovin", ctaUrl), "last");
        checks.push(
          {
            id: "mraid_first_in_head",
            status: isMraidScriptFirstInHead(html) ? "pass" : "fail",
            message: "Placed <script src=\"mraid.js\"></script> first in <head>.",
          },
          {
            id: "mraid_ready_gate",
            status: "pass",
            message: "CTA waits for MRAID ready event before calling mraid.open().",
          },
        );
      } else if (profile.id === "liftoff") {
        html = injectIntoHead(html, '<script src="mraid.js"></script>', "first");
        html = injectIntoHead(html, makeMraidNetworkShim("liftoff", ctaUrl), "last");
        const hasWindowOpen = /\b(?:window|globalThis)\.open\s*\(/.test(html);
        checks.push(
          {
            id: "mraid_first_in_head",
            status: isMraidScriptFirstInHead(html) ? "pass" : "fail",
            message: "Placed <script src=\"mraid.js\"></script> first in <head>.",
          },
          {
            id: "viewable_change_gate",
            status: /viewableChange/.test(html) ? "pass" : "fail",
            message: "Gated CTA on MRAID ready + viewableChange.",
          },
          {
            id: "no_window_open",
            status: hasWindowOpen ? "warn" : "pass",
            message: hasWindowOpen
              ? "Detected window.open() call in bundle; Liftoff forbids window.open."
              : "Verified zero window.open() calls.",
          },
        );
      } else if (profile.id === "unity-ads") {
        html = buildUnityPlayable(html, ctaUrl);
        const hasMraidTag = /mraid\.js/i.test(html);
        const hasLocalStorage = /\blocalStorage\b/.test(html);
        checks.push(
          {
            id: "no_mraid_tag",
            status: hasMraidTag ? "fail" : "pass",
            message: hasMraidTag
              ? "Unity Ads forbids <script src=\"mraid.js\"> tag."
              : "Verified no mraid.js script tag.",
          },
          {
            id: "no_local_storage",
            status: hasLocalStorage ? "warn" : "pass",
            message: hasLocalStorage
              ? "Detected localStorage reference; Unity Ads recommends in-memory state only."
              : "No localStorage references detected.",
          },
          {
            id: "cta_hook",
            status: "pass",
            message: "Wired mraid.open() and viewable start, pause, and resume events.",
          },
        );
      } else if (profile.id === "meta") {
        html = injectIntoHead(html, makeMetaShim(ctaUrl), "last");
        const hasMraidTag = /mraid\.js/i.test(html);
        const hasJsRedirect = /\b(?:window\.)?location\.(?:href\s*=|assign\s*\(|replace\s*\()/.test(html);
        checks.push(
          {
            id: "no_mraid_tag",
            status: hasMraidTag ? "fail" : "pass",
            message: hasMraidTag ? "Meta forbids mraid.js tag." : "Verified no mraid.js tag.",
          },
          {
            id: "no_js_redirect",
            status: hasJsRedirect ? "warn" : "pass",
            message: hasJsRedirect
              ? "Detected JS location redirect; Meta forbids automatic JS redirects."
              : "No JS redirects detected.",
          },
          {
            id: "cta_hook",
            status: "pass",
            message: "Wired FbPlayableAd.onCTAClick() CTA hook.",
          },
        );
      } else if (profile.id === "mintegral") {
        html = injectIntoHead(html, makeMintegralShim(ctaUrl), "last");
        const hasMraidTag = /mraid\.js/i.test(html);
        const hasHooks =
          /gameReady/.test(html) && /gameEnd/.test(html) && /window\.install/.test(html);
        checks.push(
          {
            id: "no_mraid_tag",
            status: hasMraidTag ? "fail" : "pass",
            message: hasMraidTag ? "Mintegral forbids mraid.js tag." : "Verified no mraid.js tag.",
          },
          {
            id: "mintegral_lifecycle",
            status: hasHooks ? "pass" : "fail",
            message: "Wired Mintegral window.gameReady/gameEnd/gameRetry and window.install() hooks.",
          },
        );
      }

      htmlOut = html;
      data = Buffer.from(html, "utf8");
      gzipBytes = gzipSync(data, { level: 9 }).byteLength;
      files = ["index.html"];
    }
  } else {
    const zipEntries = mapEntriesToZipInputs(opts.entries);
    const indexBuf = opts.entries.get("index.html")!;
    let indexHtml = indexBuf.toString("utf8");

    if (profile.id === "google-ads") {
      indexHtml = stripMraidScriptTags(indexHtml);
      indexHtml = injectIntoHead(
        indexHtml,
        [
          `<meta name="ad.orientation" content="${orientation}">`,
          `<script type="text/javascript" src="${GOOGLE_EXITAPI_URL}"></script>`,
          makeGoogleExitApiShim(),
        ].join("\n"),
        "last",
      );
      upsertZipEntry(zipEntries, { path: "index.html", data: Buffer.from(indexHtml, "utf8") }, true);
      validateGoogleAssets(zipEntries);
      checkPackedAdUrls(zipEntries, GOOGLE_EXITAPI_URL);
      checks.push({ id: "asset_policy", status: "pass", message: "Validated allowed Google Ads asset types and URLs." });
      const containsMraid = hasMraidTag(indexHtml);
      checks.push(
        {
          id: "exitapi_script",
          status: indexHtml.includes(GOOGLE_EXITAPI_URL) ? "pass" : "fail",
          message: "Injected Google ExitApi script and ExitApi.exit() CTA hook.",
        },
        {
          id: "ad_orientation_meta",
          status: indexHtml.includes(`<meta name="ad.orientation" content="${orientation}">`) ? "pass" : "fail",
          message: `Set <meta name="ad.orientation" content="${orientation}">.`,
        },
        {
          id: "no_mraid_tag",
          status: containsMraid ? "fail" : "pass",
          message: containsMraid ? "Google Ads forbids mraid.js tag." : "Verified no mraid.js tag.",
        },
        {
          id: "file_count_limit",
          status: zipEntries.length <= GOOGLE_ADS_MAX_FILES ? "pass" : "fail",
          message: `ZIP file count ${zipEntries.length} / ${GOOGLE_ADS_MAX_FILES} limit.`,
        },
      );
    } else if (profile.id === "tiktok-pangle") {
      indexHtml = stripMraidScriptTags(indexHtml);
      indexHtml = injectBeforeBodyScripts(indexHtml,
        `<script src="${TIKTOK_PLAYABLE_SDK_URL}"></script>\n${makeTikTokPangleShim()}`,
      );
      upsertZipEntry(zipEntries, { path: "index.html", data: Buffer.from(indexHtml, "utf8") }, true);
      const tiktokConfig = {
        playable_orientation: opts.orientation === "landscape" ? 2 : opts.orientation === "portrait" ? 1 : 0,
      };
      upsertZipEntry(
        zipEntries,
        { path: "config.json", data: Buffer.from(`${JSON.stringify(tiktokConfig, null, 2)}\n`, "utf8") },
        true,
      );
      checkPackedAdUrls(zipEntries, TIKTOK_PLAYABLE_SDK_URL);
      const hasMraidTag = /mraid\.js/i.test(indexHtml);
      checks.push(
        {
          id: "tiktok_config_json",
          status: "pass",
          message: `Generated TikTok/Pangle config.json (orientation=${tiktokConfig.playable_orientation}).`,
        },
        {
          id: "no_mraid_tag",
          status: hasMraidTag ? "fail" : "pass",
          message: hasMraidTag ? "TikTok/Pangle forbids mraid.js tag." : "Verified no mraid.js tag.",
        },
        {
          id: "cta_hook",
          status: "pass",
          message: "Wired window.openAppStore() CTA hook.",
        },
      );
    } else if (profile.id === "wechat-minigame") {
      const gameJson = {
        deviceOrientation: orientation,
        showStatusBar: false,
        networkTimeout: { request: 10_000, connectSocket: 10_000, uploadFile: 10_000, downloadFile: 10_000 },
      };
      const projectConfig = {
        appid: opts.appId?.trim() || "touristappid",
        projectname: title,
        compileType: "game",
        libVersion: "3.0.0",
        setting: { es6: true, minified: true, urlCheck: true },
      };
      addScaffoldFile(zipEntries, "game.json", JSON.stringify(gameJson, null, 2));
      addScaffoldFile(zipEntries, "project.config.json", JSON.stringify(projectConfig, null, 2));
      addScaffoldFile(zipEntries, "game.js", nativeMiniGameBootstrap("wx"));
      addScaffoldNotice(zipEntries, profile, "Set your WeChat app ID and open the package in the official developer tools. game.js creates a native canvas and displays a setup screen. Port input, asset loading and the DOM-dependent engine with the platform adapter. index.html is the browser build and can be hosted separately for an approved WebView integration.");
    } else if (profile.id === "douyin-minigame") {
      const gameJson = {
        deviceOrientation: orientation,
        showStatusBar: false,
      };
      const projectTtJson = {
        appid: opts.appId?.trim() || "tt_placeholder_appid",
        projectname: title,
        setting: { es6: true, minified: true, urlCheck: true },
      };
      addScaffoldFile(zipEntries, "game.json", JSON.stringify(gameJson, null, 2));
      addScaffoldFile(zipEntries, "project.tt.json", JSON.stringify(projectTtJson, null, 2));
      addScaffoldFile(zipEntries, "game.js", nativeMiniGameBootstrap("tt"));
      addScaffoldNotice(zipEntries, profile, "Set your Douyin app ID and open the package in the official developer tools. game.js creates a native canvas and displays a setup screen. Port input, asset loading and the DOM-dependent engine with the platform adapter. index.html is the browser build and can be hosted separately for an approved WebView integration.");
    } else if (profile.id === "telegram-miniapp") {
      indexHtml = injectIntoHead(indexHtml, `<script src="${TELEGRAM_WEB_APP_URL}"></script>\n${makeTelegramBridgeScript()}`, "first");
      upsertZipEntry(zipEntries, { path: "index.html", data: Buffer.from(indexHtml, "utf8") }, true);
      const manifest = {
        schemaVersion: 1,
        platform: "telegram-miniapp",
        title,
        entry: "index.html",
        orientation,
        sdk: "telegram-web-app",
      };
      addScaffoldFile(zipEntries, "telegram-miniapp.json", JSON.stringify(manifest, null, 2));
      addScaffoldNotice(zipEntries, profile, "Host the files over HTTPS, configure the public URL in BotFather, and test it in the Telegram client. Validate Telegram initData on your backend before trusting user identity.");
      checks.push({
        id: "telegram_webapp_ready",
        status: "pass",
        message: "Injected non-blocking Telegram.WebApp ready/expand bridge.",
      });
    } else if (profile.id === "discord-activity") {
      const appId = opts.appId?.trim() || "";
      const manifest = {
        schemaVersion: 1,
        platform: "discord-activity",
        title,
        applicationId: appId,
        entry: "index.html",
        orientation,
        sdk: "@discord/embedded-app-sdk",
        bootstrapSource: "discord-sdk-bootstrap.js",
        urlMappings: [{ prefix: "/", target: "YOUR_HTTPS_HOST" }],
      };
      addScaffoldFile(zipEntries, "discord-activity.json", JSON.stringify(manifest, null, 2));
      addScaffoldFile(zipEntries, "discord-sdk-bootstrap.js", [
        'import { DiscordSDK } from "@discord/embedded-app-sdk";',
        `export async function connectDiscordActivity(applicationId = ${scriptJson(appId)}) {`,
        '  if (!applicationId) throw new Error("Set the Discord application ID");',
        '  const sdk = new DiscordSDK(applicationId);',
        '  await sdk.ready();',
        '  return sdk;',
        '}',
      ].join("\n") + "\n");
      addScaffoldNotice(zipEntries, profile, "Enable Activities in the Discord Developer Portal. Add @discord/embedded-app-sdk to your web build, import connectDiscordActivity from discord-sdk-bootstrap.js, and wait for it before starting Discord-specific features. Host the compiled site and configure the / URL mapping to the HTTPS host. Keep any OAuth client secret on your server and test in the Discord Activity iframe.");
    } else if (profile.id === "desktop-launcher-zip") {
      const launchers = buildDoubleClickLauncherFiles({
        title,
        entryHtml: "index.html",
        ...(opts.portHint !== undefined ? { portHint: opts.portHint } : {}),
      });
      appendDoubleClickLaunchers(zipEntries, launchers);
      checks.push({
        id: "launcher_shell_safety",
        status: "pass",
        message: "Included shell-escaped macOS/Windows/Linux loopback HTTP launchers.",
      });
    }

    data = buildDeterministicZip(zipEntries);
    gzipBytes = data.byteLength;
    files = zipEntries.map((item) => item.path).sort();

    if (profile.id === "itch-zip") {
      verifyItchHtml5Zip(data);
      checks.push({
        id: "itch_subpath_verified",
        status: "pass",
        message: "Passed full PKZIP CRC-32 & itch.io subpath self-containment verification.",
      });
    }

    const missingRequired = profile.requiredManifestFiles.filter((req) => !files.includes(req));
    checks.push({
      id: "required_manifests",
      status: missingRequired.length === 0 ? "pass" : "fail",
      message:
        missingRequired.length === 0
          ? `All required manifest files present (${profile.requiredManifestFiles.join(", ")}).`
          : `Missing required manifest files: ${missingRequired.join(", ")}`,
    });
  }

  const measuredSize = data.byteLength;
  checks.push({
    id: "size_budget",
    status: measuredSize <= profile.maxBytes ? "pass" : "fail",
    message:
      measuredSize <= profile.maxBytes
        ? `Package size (${measuredSize} bytes) is within ${profile.id} limit (${profile.maxBytes} bytes).`
        : `Package size (${measuredSize} bytes) exceeds ${profile.id} limit (${profile.maxBytes} bytes).`,
  });

  const sha256Hex = createHash("sha256").update(data).digest("hex");
  const compliant = checks.every((c) => c.status !== "fail");
  if (opts.outPath && !compliant) {
    throw new Error(checks.filter((check) => check.status === "fail").map((check) => check.message).join("\n"));
  }
  const resolvedOutPath = opts.outPath
    ? await writeAtomicExportFile(opts.outPath, data, opts.destinationOptions)
    : undefined;

  return {
    targetId: opts.targetId,
    profile,
    format: profile.format,
    data,
    ...(htmlOut !== undefined ? { html: htmlOut } : {}),
    bytes: data.byteLength,
    gzipBytes,
    sha256Hex,
    files,
    checks,
    compliant,
    ...(resolvedOutPath !== undefined ? { outPath: resolvedOutPath } : {}),
  };
}
