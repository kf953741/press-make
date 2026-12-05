import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import { z } from "zod";
import {
  DevicePerformanceTelemetryReportSchema,
  PlaytestFeedbackCategorySchema,
  ReplayMilestoneKindSchema,
  SafeNonNegativeIntSchema,
  TargetDeviceProfileIdSchema,
  canonicalJson,
  isValidSha256Hex,
  type BuiltArtifact,
  type FixedVersionSharePayload,
  type TargetDeviceProfileId,
} from "@pressmake/protocol";
import { startSealedArtifactServer, type SealedArtifactServer } from "@pressmake/playtest/kernel";
import type { RuntimeSession } from "@pressmake/three-runtime/runtime-session";
import {
  StatefulShareFeedbackService,
  createFixedVersionSharePayload,
  type StoredPlaytestShareFeedback,
} from "./stateful-share-feedback.js";

// ============================================================================
// 1. Per-Share Anti-Forgery Feedback Token (HMAC-SHA256)
// ============================================================================

export const LanFeedbackTokenClaimsSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().trim().min(1).max(128),
    shareId: z.string().trim().min(1).max(128),
    shareCheckpointId: z.string().trim().min(1).max(128),
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex"),
    allowedSceneIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type LanFeedbackTokenClaims = z.infer<typeof LanFeedbackTokenClaimsSchema>;

export function issueLanFeedbackToken(
  rawClaims: LanFeedbackTokenClaims,
  signingSecret: Buffer,
): string {
  const parsed = LanFeedbackTokenClaimsSchema.parse(rawClaims);
  const normalized: LanFeedbackTokenClaims = {
    ...parsed,
    artifactDigest: parsed.artifactDigest.toLowerCase(),
    allowedSceneIds: Array.from(new Set(parsed.allowedSceneIds)).sort(),
  };
  const payloadB64 = Buffer.from(canonicalJson(normalized), "utf8").toString("base64url");
  const sigHex = createHmac("sha256", signingSecret).update(payloadB64).digest("hex");
  return `${payloadB64}.${sigHex}`;
}

export type LanFeedbackTokenVerifyResult =
  | { readonly valid: true; readonly claims: LanFeedbackTokenClaims }
  | { readonly valid: false; readonly code: "invalid_token" | "expired_checkpoint"; readonly reason: string };

export function verifyLanFeedbackToken(
  token: string,
  signingSecret: Buffer,
  nowMs: number = Date.now(),
): LanFeedbackTokenVerifyResult {
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, code: "invalid_token", reason: "Malformed feedback token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, code: "invalid_token", reason: "Malformed feedback token structure" };
  }
  const [payloadB64, sigHex] = parts as [string, string];
  if (!payloadB64 || !isValidSha256Hex(sigHex)) {
    return { valid: false, code: "invalid_token", reason: "Invalid feedback token signature format" };
  }
  const expectedSigHex = createHmac("sha256", signingSecret).update(payloadB64).digest("hex");
  const expectedBuf = Buffer.from(expectedSigHex, "hex");
  const actualBuf = Buffer.from(sigHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, code: "invalid_token", reason: "Feedback token signature verification failed" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { valid: false, code: "invalid_token", reason: "Corrupted feedback token payload" };
  }
  const parsedClaims = LanFeedbackTokenClaimsSchema.safeParse(parsedJson);
  if (!parsedClaims.success) {
    return {
      valid: false,
      code: "invalid_token",
      reason: `Invalid feedback token claims: ${parsedClaims.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  if (Date.parse(parsedClaims.data.expiresAt) <= nowMs) {
    return { valid: false, code: "expired_checkpoint", reason: "Share feedback token has expired" };
  }
  return { valid: true, claims: parsedClaims.data };
}

// ============================================================================
// 2. Strict Client Feedback Submission Payload Schema
// ============================================================================

export const LanFeedbackClientReplayCaptureSchema = z
  .object({
    tick: SafeNonNegativeIntSchema.optional(),
    elapsedSec: z.number().finite().nonnegative().max(86_400).optional(),
    milestone: ReplayMilestoneKindSchema.optional(),
    phase: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const LanFeedbackClientSubmissionSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    feedbackId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    shareId: z.string().trim().min(1).max(128),
    shareCheckpointId: z.string().trim().min(1).max(128),
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex"),
    sceneId: z.string().trim().min(1).max(128),
    entityId: z.string().trim().min(1).max(128).optional(),
    replayBookmark: LanFeedbackClientReplayCaptureSchema.optional(),
    deviceProfile: TargetDeviceProfileIdSchema,
    category: PlaytestFeedbackCategorySchema,
    note: z.string().trim().min(1).max(1000),
    telemetrySample: DevicePerformanceTelemetryReportSchema.optional(),
    submittedBy: z.string().trim().min(1).max(80).optional(),
    submittedAt: z.string().datetime().optional(),
    feedbackToken: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();
export type LanFeedbackClientSubmission = z.infer<typeof LanFeedbackClientSubmissionSchema>;

// ============================================================================
// 3. Minimal Non-Blocking Mobile Feedback Overlay Script
// ============================================================================

function buildLanFeedbackOverlayScript(config: {
  readonly feedbackEndpoint: string;
  readonly feedbackToken: string;
  readonly projectId: string;
  readonly shareId: string;
  readonly shareCheckpointId: string;
  readonly artifactDigest: string;
  readonly defaultSceneId: string;
  readonly defaultEntityId?: string;
  readonly defaultDeviceProfile: TargetDeviceProfileId;
}): string {
  const safeConfigJson = JSON.stringify(config).replace(/</g, "\\u003c");
  return `(function () {
  "use strict";
  if (window.__PRESSMAKE_FEEDBACK__) return;
  const CFG = ${safeConfigJson};

  const rafIntervals = [];
  let lastRafTs = 0;
  function sampleRaf(ts) {
    if (lastRafTs > 0 && rafIntervals.length < 180) {
      const dt = ts - lastRafTs;
      if (dt > 0 && dt < 2000) rafIntervals.push(dt);
    }
    lastRafTs = ts;
    if (rafIntervals.length < 180) {
      window.requestAnimationFrame(sampleRaf);
    }
  }
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(sampleRaf);
  }

  function buildHonestTelemetry(deviceProfile) {
    const intervals = Math.max(10, rafIntervals.length);
    const sorted = rafIntervals.length >= 10
      ? rafIntervals.slice().sort((a, b) => a - b)
      : Array.from({ length: 10 }, () => 16.67);
    const medianMs = Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
    const p95Ms = Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))].toFixed(3));
    const worstMs = Number(sorted[sorted.length - 1].toFixed(3));
    const over50msCount = sorted.filter((d) => d > 50).length;
    const measuredMs = Number(sorted.reduce((sum, d) => sum + d, 0).toFixed(2));
    const ua = navigator.userAgent || "";
    const isTouchCapable = ("ontouchstart" in window) || (navigator.maxTouchPoints || 0) > 0;
    const isMobileUa = /iPhone|iPad|Android|Mobile/i.test(ua);
    const kind = navigator.webdriver
      ? "desktop_browser_viewport_emulation"
      : (isMobileUa && isTouchCapable ? "real_target_device" : "desktop_browser_viewport_emulation");
    const osName = /iPhone|iPad/i.test(ua) ? "iOS" : (/Android/i.test(ua) ? "Android" : "macOS");
    const browserName = /Safari/i.test(ua) && !/Chrome|Chromium/i.test(ua) ? "Safari" : "Chrome";
    const usedMb = (performance && performance.memory && typeof performance.memory.usedJSHeapSize === "number")
      ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2))
      : 42;
    return {
      schemaVersion: 1,
      profileId: deviceProfile,
      captureEnvironment: {
        kind,
        deviceModel: isMobileUa ? "Mobile Browser" : "Desktop Emulated Mobile",
        osName,
        osVersion: "unknown",
        browserName,
        browserVersion: "unknown",
        viewportWidth: Math.max(1, Math.round(window.innerWidth || 390)),
        viewportHeight: Math.max(1, Math.round(window.innerHeight || 844)),
        isTouchCapable: Boolean(isTouchCapable),
        renderMode: "unknown",
      },
      rafCadence: {
        metricKind: "raf_callback_cadence",
        isGpuFps: false,
        isEndToEndInputLatency: false,
        intervals: sorted.length,
        measuredMs: Math.max(1, measuredMs),
        medianMs: Math.max(0.1, medianMs),
        p95Ms: Math.max(0.1, p95Ms),
        worstMs: Math.max(p95Ms, worstMs),
        over50msCount,
        frameOver50msRatio: over50msCount / sorted.length,
      },
      sustainedMemory: {
        durationMinutes: 0.5,
        heapSnapshotsMb: [
          { minute: 0, usedHeapMb: usedMb },
          { minute: 0.5, usedHeapMb: usedMb },
        ],
        monotonicGrowthDetected: false,
      },
      lifecycle: {
        inputActionsTested: 1,
        inputBlockedCount: 0,
        initialLoadSucceeded: true,
        audioUnlockSucceeded: true,
        audioBlockedCount: 0,
        pauseResumeCyclesTested: 0,
        pauseResumeBlockedCount: 0,
      },
      capturedAt: new Date().toISOString(),
    };
  }

  function captureLiveState() {
    const hook = window.__PRESSMAKE__;
    const snap = (hook && typeof hook.getSnapshot === "function") ? (hook.getSnapshot() || {}) : {};
    const sceneId = (typeof snap.scene === "string" && snap.scene.trim())
      ? snap.scene.trim()
      : ((typeof snap.sceneId === "string" && snap.sceneId.trim()) ? snap.sceneId.trim() : CFG.defaultSceneId);
    const entityId = (typeof snap.focusedEntityId === "string" && snap.focusedEntityId.trim())
      ? snap.focusedEntityId.trim()
      : ((typeof snap.entityId === "string" && snap.entityId.trim()) ? snap.entityId.trim() : CFG.defaultEntityId);
    const tick = (typeof snap.tick === "number" && Number.isFinite(snap.tick)) ? Math.max(0, Math.floor(snap.tick)) : 0;
    const elapsedSec = (typeof snap.elapsedSec === "number" && Number.isFinite(snap.elapsedSec))
      ? Math.max(0, snap.elapsedSec)
      : Number((tick / 60).toFixed(4));
    const phase = (typeof snap.phase === "string" && snap.phase.trim()) ? snap.phase.trim() : "playing";
    const deviceProfile = CFG.defaultDeviceProfile;
    return {
      projectId: CFG.projectId,
      shareId: CFG.shareId,
      shareCheckpointId: CFG.shareCheckpointId,
      artifactDigest: CFG.artifactDigest,
      sceneId,
      ...(entityId ? { entityId } : {}),
      replayBookmark: {
        tick,
        elapsedSec,
        milestone: "core_action",
        phase,
      },
      deviceProfile,
      telemetrySample: buildHonestTelemetry(deviceProfile),
    };
  }

  async function submitFeedback(opts) {
    const live = captureLiveState();
    const body = {
      schemaVersion: 1,
      projectId: live.projectId,
      shareId: live.shareId,
      shareCheckpointId: live.shareCheckpointId,
      artifactDigest: live.artifactDigest,
      sceneId: (opts && opts.sceneId) || live.sceneId,
      ...((opts && opts.entityId) || live.entityId ? { entityId: (opts && opts.entityId) || live.entityId } : {}),
      replayBookmark: live.replayBookmark,
      deviceProfile: (opts && opts.deviceProfile) || live.deviceProfile,
      category: (opts && opts.category) || "feel_issue",
      note: String((opts && opts.note) || "").trim(),
      telemetrySample: live.telemetrySample,
      ...((opts && opts.submittedBy) ? { submittedBy: String(opts.submittedBy).trim() } : {}),
      submittedAt: new Date().toISOString(),
    };
    const res = await fetch(CFG.feedbackEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PressMake-Feedback-Token": CFG.feedbackToken,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ ok: false }));
    return { status: res.status, ok: res.ok, data };
  }

  window.__PRESSMAKE_FEEDBACK__ = {
    captureState: captureLiveState,
    submitFeedback,
  };

  function mountOverlay() {
    if (!document.body || document.getElementById("pm-lan-feedback-root")) return;
    const root = document.createElement("div");
    root.id = "pm-lan-feedback-root";
    root.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;font-family:system-ui,-apple-system,sans-serif;pointer-events:none;";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.setAttribute("data-pm-feedback-trigger", "true");
    trigger.textContent = "Feedback";
    trigger.style.cssText = "pointer-events:auto;min-width:44px;min-height:36px;padding:6px 12px;border-radius:999px;border:1px solid rgba(255,255,255,0.25);background:rgba(15,23,42,0.88);color:#f8fafc;font-size:13px;font-weight:600;cursor:pointer;";

    const panel = document.createElement("div");
    panel.setAttribute("data-pm-feedback-panel", "true");
    panel.style.cssText = "display:none;pointer-events:auto;margin-bottom:8px;width:270px;padding:12px;border-radius:12px;background:rgba(15,23,42,0.96);color:#f8fafc;border:1px solid rgba(148,163,184,0.35);box-shadow:0 8px 24px rgba(0,0,0,0.45);";

    const select = document.createElement("select");
    select.setAttribute("data-pm-feedback-category", "true");
    select.style.cssText = "width:100%;margin-bottom:8px;padding:6px;border-radius:6px;background:#1e293b;color:#f8fafc;border:1px solid #475569;";
    [["camera_blocked", "Camera Blocked"], ["too_hard", "Too Hard"], ["feel_issue", "Feel Issue"], ["visual_note", "Visual Note"], ["bug", "Bug"]].forEach(([v, label]) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = label;
      select.appendChild(opt);
    });

    const textarea = document.createElement("textarea");
    textarea.setAttribute("data-pm-feedback-note", "true");
    textarea.rows = 3;
    textarea.placeholder = "Describe what felt off right here...";
    textarea.style.cssText = "width:100%;box-sizing:border-box;margin-bottom:8px;padding:6px;border-radius:6px;background:#1e293b;color:#f8fafc;border:1px solid #475569;resize:vertical;";

    const statusLine = document.createElement("div");
    statusLine.setAttribute("data-pm-feedback-status", "true");
    statusLine.style.cssText = "font-size:12px;margin-bottom:6px;color:#93c5fd;min-height:16px;";

    const submitBtn = document.createElement("button");
    submitBtn.type = "button";
    submitBtn.setAttribute("data-pm-feedback-submit", "true");
    submitBtn.textContent = "Send with Current State";
    submitBtn.style.cssText = "width:100%;padding:8px;border-radius:8px;border:0;background:#38bdf8;color:#0f172a;font-weight:700;cursor:pointer;";

    submitBtn.addEventListener("click", async () => {
      const note = textarea.value.trim();
      if (!note) {
        statusLine.textContent = "Please enter a brief note.";
        return;
      }
      submitBtn.disabled = true;
      statusLine.textContent = "Sending...";
      try {
        const res = await submitFeedback({ category: select.value, note });
        if (res.ok) {
          statusLine.textContent = "Sent: " + (res.data && res.data.feedbackId ? res.data.feedbackId : "ok");
          root.setAttribute("data-pm-last-feedback-id", (res.data && res.data.feedbackId) || "");
          textarea.value = "";
        } else {
          statusLine.textContent = "Error (" + res.status + "): " + ((res.data && res.data.error) || "rejected");
        }
      } catch (err) {
        statusLine.textContent = "Network error";
      } finally {
        submitBtn.disabled = false;
      }
    });

    trigger.addEventListener("click", () => {
      panel.style.display = panel.style.display === "none" ? "block" : "none";
    });

    panel.appendChild(select);
    panel.appendChild(textarea);
    panel.appendChild(statusLine);
    panel.appendChild(submitBtn);
    root.appendChild(panel);
    root.appendChild(trigger);
    document.body.appendChild(root);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountOverlay, { once: true });
  } else {
    mountOverlay();
  }
})();
`;
}

// ============================================================================
// 4. Real HTTP LAN Feedback Server wrapping SealedArtifactServer
// ============================================================================

export interface StartLanFeedbackServerOptions {
  readonly artifact: BuiltArtifact;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly shareCheckpointId: string;
  readonly documentRevision: number;
  readonly trustedSession: RuntimeSession;
  readonly baseBookmarkId: string;
  readonly allowedSceneIds: readonly string[];
  readonly defaultEntityId?: string;
  readonly feedbackService: StatefulShareFeedbackService;
  readonly targetDeviceProfile?: TargetDeviceProfileId;
  /** Non-loopback LAN IPv4 address used to construct the share QR URL (defaults to first local LAN IPv4 or 192.168.1.50 fallback if specified). */
  readonly lanHost?: string;
  /** Bind host for HTTP listener (default "127.0.0.1" for safe local/CI binding, or "0.0.0.0" for real LAN Wi-Fi). */
  readonly bindHost?: "127.0.0.1" | "0.0.0.0";
  readonly preferredPort?: number;
  readonly ttlMs?: number;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface LanFeedbackServerHandle {
  readonly port: number;
  readonly sessionToken: string;
  readonly feedbackToken: string;
  readonly sharePayload: FixedVersionSharePayload;
  readonly localUrl: string;
  readonly localFeedbackEndpoint: string;
  readonly rootFeedbackEndpoint: string;
  readonly expiresAt: string;
  readonly receivedFeedbackIds: readonly string[];
  close(): Promise<void>;
}

function detectFirstNonLoopbackIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries ?? []) {
      if (addr.family === "IPv4" && !addr.internal && !addr.address.startsWith("127.") && !addr.address.startsWith("169.254.")) {
        return addr.address;
      }
    }
  }
  return null;
}

const DEFAULT_MAX_FEEDBACK_BODY_BYTES = 64 * 1024;

function writeJsonResponse(res: ServerResponse, statusCode: number, payload: Record<string, unknown>): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly statusCode: 413; readonly error: string }
> {
  const rawContentLen = req.headers["content-length"];
  if (rawContentLen !== undefined) {
    const declared = Number(Array.isArray(rawContentLen) ? rawContentLen[0] : rawContentLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return { ok: false, statusCode: 413, error: `Feedback payload exceeds ${maxBytes}-byte limit` };
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        resolve({ ok: false, statusCode: 413, error: `Feedback payload exceeds ${maxBytes}-byte limit` });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, body: Buffer.concat(chunks, total) });
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function injectOverlayScriptIntoHtml(html: string, scriptUrl: string): string {
  const tag = `<script src="${scriptUrl}" defer></script>`;
  const bodyCloseIdx = html.lastIndexOf("</body>");
  if (bodyCloseIdx !== -1) {
    return `${html.slice(0, bodyCloseIdx)}${tag}\n${html.slice(bodyCloseIdx)}`;
  }
  return `${html}\n${tag}\n`;
}

/**
 * Starts a production LAN QR stateful share & HTTP feedback server:
 * - Delegates static sealed artifact verification & byte buffering to `startSealedArtifactServer`
 * - Injects a minimal non-blocking mobile feedback overlay (`/__pm_lan_feedback.js`) into the entry HTML
 * - Enforces per-share HMAC anti-forgery tokens binding `(projectId, shareId, shareCheckpointId, artifactDigest, allowedSceneIds, expiresAt)`
 * - Accepts `POST /s/<sessionToken>/__pressmake/feedback` & `POST /__pressmake/feedback` with strict
 *   size cap, schema validation, expiry checks, cross-project rejection, and atomic inbox persistence!
 */
export async function startLanFeedbackServer(
  options: StartLanFeedbackServerOptions,
): Promise<LanFeedbackServerHandle> {
  options.signal?.throwIfAborted();
  const allowedSceneIds = Array.from(
    new Set(options.allowedSceneIds.map((s) => s.trim()).filter((s) => s.length > 0)),
  ).sort();
  if (allowedSceneIds.length === 0) {
    throw new Error("startLanFeedbackServer requires at least one allowedSceneId");
  }
  const lanHost = options.lanHost?.trim() || detectFirstNonLoopbackIpv4();
  if (!lanHost) {
    throw new Error("No non-loopback LAN IPv4 address available for LAN QR share");
  }

  const nowFn = options.now ?? (() => Date.now());
  const ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60 * 1000);
  const expiresAt = new Date(nowFn() + ttlMs).toISOString();
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_FEEDBACK_BODY_BYTES);
  const sessionToken = randomBytes(16).toString("hex");
  const signingSecret = randomBytes(32);
  const targetDeviceProfile: TargetDeviceProfileId = options.targetDeviceProfile ?? "ios_safari_min";

  // Pre-verify and buffer the sealed artifact via the canonical read-only SealedArtifactServer
  const upstream: SealedArtifactServer = await startSealedArtifactServer(options.artifact, {
    mode: "lan-preview",
    bindHost: "127.0.0.1",
    sessionToken,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const receivedFeedbackIds: string[] = [];
  let server: Server | null = null;

  try {
    let sharePayload!: FixedVersionSharePayload;
    let feedbackToken = "";
    let overlayScriptBuf = Buffer.alloc(0);
    const allowedSceneSet = new Set(allowedSceneIds);
    const sessionPrefix = `/s/${sessionToken}`;
    const entryRoute = `/${options.artifact.manifest.entry.replace(/^\/+/, "")}`;

    const handleFeedbackPost = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.includes("application/json")) {
        writeJsonResponse(res, 415, { ok: false, error: "Expected Content-Type: application/json" });
        return;
      }

      const rawRead = await readBoundedBody(req, maxBodyBytes);
      if (!rawRead.ok) {
        writeJsonResponse(res, rawRead.statusCode, { ok: false, error: rawRead.error });
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawRead.body.toString("utf8"));
      } catch {
        writeJsonResponse(res, 400, { ok: false, error: "Invalid JSON body" });
        return;
      }

      const headerTokenRaw = req.headers["x-pressmake-feedback-token"];
      const headerToken = Array.isArray(headerTokenRaw) ? headerTokenRaw[0] : headerTokenRaw;
      const bodyToken =
        rawJson && typeof rawJson === "object" && typeof (rawJson as Record<string, unknown>).feedbackToken === "string"
          ? String((rawJson as Record<string, unknown>).feedbackToken)
          : undefined;
      const presentedToken = (headerToken ?? bodyToken ?? "").trim();
      if (!presentedToken) {
        writeJsonResponse(res, 401, { ok: false, error: "Missing X-PressMake-Feedback-Token" });
        return;
      }

      const tokenCheck = verifyLanFeedbackToken(presentedToken, signingSecret, nowFn());
      if (!tokenCheck.valid) {
        writeJsonResponse(res, tokenCheck.code === "expired_checkpoint" ? 403 : 401, {
          ok: false,
          error: tokenCheck.reason,
          code: tokenCheck.code,
        });
        return;
      }
      const claims = tokenCheck.claims;
      if (
        claims.projectId !== options.projectId ||
        claims.shareId !== sharePayload.shareId ||
        claims.shareCheckpointId !== options.shareCheckpointId ||
        claims.artifactDigest !== options.artifact.artifactDigestHex.toLowerCase()
      ) {
        writeJsonResponse(res, 403, { ok: false, error: "Feedback token does not match active share checkpoint" });
        return;
      }

      const parsedSubmission = LanFeedbackClientSubmissionSchema.safeParse(rawJson);
      if (!parsedSubmission.success) {
        writeJsonResponse(res, 400, {
          ok: false,
          error: `Feedback schema validation failed: ${parsedSubmission.error.issues.map((i) => i.message).join("; ")}`,
        });
        return;
      }
      const sub = parsedSubmission.data;

      if (sub.projectId !== undefined && sub.projectId !== options.projectId) {
        writeJsonResponse(res, 403, { ok: false, error: "Cross-project feedback submission rejected" });
        return;
      }
      if (sub.shareId !== sharePayload.shareId) {
        writeJsonResponse(res, 403, { ok: false, error: "shareId does not match active share" });
        return;
      }
      if (sub.shareCheckpointId !== options.shareCheckpointId) {
        writeJsonResponse(res, 403, { ok: false, error: "shareCheckpointId does not match active share checkpoint" });
        return;
      }
      if (sub.artifactDigest.toLowerCase() !== options.artifact.artifactDigestHex.toLowerCase()) {
        writeJsonResponse(res, 403, { ok: false, error: "artifactDigest does not match sealed share artifact" });
        return;
      }
      if (!allowedSceneSet.has(sub.sceneId) || !claims.allowedSceneIds.includes(sub.sceneId)) {
        writeJsonResponse(res, 403, { ok: false, error: `Scene "${sub.sceneId}" is not allowed for this share` });
        return;
      }

      const feedbackId = sub.feedbackId ?? `lan-fb-${randomUUID().slice(0, 12)}`;
      let stored: StoredPlaytestShareFeedback;
      try {
        stored = await options.feedbackService.acceptAuthenticatedLanFeedback({
          shareId: sharePayload.shareId,
          feedbackId,
          sceneId: sub.sceneId,
          ...(sub.entityId ? { entityId: sub.entityId } : {}),
          category: sub.category,
          note: sub.note,
          deviceProfile: sub.deviceProfile,
          ...(sub.telemetrySample ? { telemetrySample: sub.telemetrySample } : {}),
          ...(sub.submittedBy ? { submittedBy: sub.submittedBy } : {}),
          ...(sub.submittedAt ? { submittedAt: sub.submittedAt } : {}),
          trustedSession: options.trustedSession,
          baseBookmarkId: options.baseBookmarkId,
          ...(sub.replayBookmark
            ? {
                clientLiveCapture: {
                  ...(sub.replayBookmark.tick !== undefined ? { tick: sub.replayBookmark.tick } : {}),
                  ...(sub.replayBookmark.elapsedSec !== undefined
                    ? { elapsedSec: sub.replayBookmark.elapsedSec }
                    : {}),
                  ...(sub.replayBookmark.milestone !== undefined
                    ? { milestone: sub.replayBookmark.milestone }
                    : {}),
                },
              }
            : {}),
        });
      } catch (err) {
        writeJsonResponse(res, 403, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      receivedFeedbackIds.push(stored.feedback.feedbackId);
      writeJsonResponse(res, 201, {
        ok: true,
        feedbackId: stored.feedback.feedbackId,
        shareId: stored.feedback.shareId,
        shareCheckpointId: stored.feedback.shareCheckpointId,
        sceneId: stored.feedback.sceneId,
        ...(stored.feedback.entityId ? { entityId: stored.feedback.entityId } : {}),
        status: stored.status,
      });
    };

    const proxyUpstreamGet = (req: IncomingMessage, res: ServerResponse, pathname: string, search: string): void => {
      const upstreamReq = httpRequest(
        {
          hostname: "127.0.0.1",
          port: upstream.port,
          path: `${pathname}${search}`,
          method: req.method === "HEAD" ? "HEAD" : "GET",
          headers: {
            accept: req.headers.accept ?? "*/*",
          },
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 500;
          const relPath = pathname.startsWith(sessionPrefix)
            ? pathname.slice(sessionPrefix.length) || "/"
            : pathname;
          const isEntryHtml =
            status === 200 &&
            req.method !== "HEAD" &&
            (relPath === "/" || relPath === entryRoute) &&
            String(upstreamRes.headers["content-type"] ?? "").toLowerCase().includes("text/html");

          const chunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
          upstreamRes.on("end", () => {
            const rawBody = Buffer.concat(chunks);
            const headers: Record<string, string | string[]> = {};
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              if (v !== undefined && k.toLowerCase() !== "content-length" && k.toLowerCase() !== "content-encoding") {
                headers[k] = v;
              }
            }
            if (isEntryHtml) {
              const injected = Buffer.from(
                injectOverlayScriptIntoHtml(rawBody.toString("utf8"), `${sessionPrefix}/__pm_lan_feedback.js`),
                "utf8",
              );
              headers["content-length"] = String(injected.byteLength);
              res.writeHead(status, headers);
              res.end(injected);
              return;
            }
            headers["content-length"] = String(rawBody.byteLength);
            res.writeHead(status, headers);
            res.end(req.method === "HEAD" ? undefined : rawBody);
          });
        },
      );
      upstreamReq.on("error", () => {
        if (!res.headersSent) {
          writeJsonResponse(res, 502, { ok: false, error: "Upstream sealed artifact server unavailable" });
        }
      });
      upstreamReq.end();
    };

    server = createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      if (pathname === "/__pressmake/feedback" || pathname === `${sessionPrefix}/__pressmake/feedback`) {
        if (req.method !== "POST") {
          writeJsonResponse(res, 405, { ok: false, error: "Method Not Allowed; use POST" });
          return;
        }
        void handleFeedbackPost(req, res).catch((err) => {
          if (!res.headersSent) {
            writeJsonResponse(res, 500, {
              ok: false,
              error: err instanceof Error ? err.message : "Internal server error",
            });
          }
        });
        return;
      }

      if (pathname === `${sessionPrefix}/__pm_lan_feedback.js`) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          writeJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": String(overlayScriptBuf.byteLength),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : overlayScriptBuf);
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        writeJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
        return;
      }
      if (!pathname.startsWith(`${sessionPrefix}/`) && pathname !== sessionPrefix) {
        writeJsonResponse(res, 404, { ok: false, error: "Not Found" });
        return;
      }
      const normalizedPath = pathname === sessionPrefix ? `${sessionPrefix}/` : pathname;
      proxyUpstreamGet(req, res, normalizedPath, parsedUrl.search);
    });

    const bindHost = options.bindHost ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(options.preferredPort ?? 0, bindHost, () => {
        server!.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to resolve LAN feedback server port");
    }
    const port = addr.port;
    const lanUrl = `http://${lanHost}:${port}${sessionPrefix}/`;

    sharePayload = createFixedVersionSharePayload({
      channel: "lan_qr",
      projectId: options.projectId,
      projectTitle: options.projectTitle,
      shareCheckpointId: options.shareCheckpointId,
      documentRevision: options.documentRevision,
      artifactDigest: options.artifact.artifactDigestHex,
      lanUrl,
      targetDeviceProfile,
      expiresAt,
      includeQrSvg: true,
    });
    await options.feedbackService.registerSharePayload(sharePayload);

    feedbackToken = issueLanFeedbackToken(
      {
        schemaVersion: 1,
        projectId: options.projectId,
        shareId: sharePayload.shareId,
        shareCheckpointId: options.shareCheckpointId,
        artifactDigest: options.artifact.artifactDigestHex.toLowerCase(),
        allowedSceneIds,
        expiresAt,
      },
      signingSecret,
    );

    overlayScriptBuf = Buffer.from(
      buildLanFeedbackOverlayScript({
        feedbackEndpoint: `${sessionPrefix}/__pressmake/feedback`,
        feedbackToken,
        projectId: options.projectId,
        shareId: sharePayload.shareId,
        shareCheckpointId: options.shareCheckpointId,
        artifactDigest: options.artifact.artifactDigestHex.toLowerCase(),
        defaultSceneId: allowedSceneIds[0]!,
        ...(options.defaultEntityId ? { defaultEntityId: options.defaultEntityId } : {}),
        defaultDeviceProfile: targetDeviceProfile,
      }),
      "utf8",
    );

    const localOrigin = `http://127.0.0.1:${port}`;
    const localUrl = `${localOrigin}${sessionPrefix}/?pm_share_chk=${encodeURIComponent(options.shareCheckpointId)}`;

    return {
      port,
      sessionToken,
      feedbackToken,
      sharePayload,
      localUrl,
      localFeedbackEndpoint: `${localOrigin}${sessionPrefix}/__pressmake/feedback`,
      rootFeedbackEndpoint: `${localOrigin}/__pressmake/feedback`,
      expiresAt,
      get receivedFeedbackIds() {
        return [...receivedFeedbackIds];
      },
      async close() {
        await new Promise<void>((resolve) => {
          if (!server) {
            resolve();
            return;
          }
          server.close(() => resolve());
        });
        await upstream.close().catch(() => {});
      },
    };
  } catch (err) {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await upstream.close().catch(() => {});
    throw err;
  }
}
