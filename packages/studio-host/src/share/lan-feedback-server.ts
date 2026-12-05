import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import { isIPv4 } from "node:net";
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

  function captureLiveState() {
    const hook = window.__PRESSMAKE__;
    const snap = (hook && typeof hook.getSnapshot === "function") ? (hook.getSnapshot() || {}) : {};
    const sceneId = (typeof snap.scene === "string" && snap.scene.trim())
      ? snap.scene.trim()
      : ((typeof snap.sceneId === "string" && snap.sceneId.trim()) ? snap.sceneId.trim() : CFG.defaultSceneId);
    const entityId = (typeof snap.focusedEntityId === "string" && snap.focusedEntityId.trim())
      ? snap.focusedEntityId.trim()
      : ((typeof snap.entityId === "string" && snap.entityId.trim()) ? snap.entityId.trim() : CFG.defaultEntityId);
    const replayBookmark = {
      ...(Number.isSafeInteger(snap.tick) && snap.tick >= 0 ? { tick: snap.tick } : {}),
      ...(Number.isFinite(snap.elapsedSec) && snap.elapsedSec >= 0 && snap.elapsedSec <= 86400
        ? { elapsedSec: snap.elapsedSec } : {}),
      ...(typeof snap.phase === "string" && snap.phase.trim() && snap.phase.trim().length <= 64
        ? { phase: snap.phase.trim() } : {}),
    };
    const deviceProfile = CFG.defaultDeviceProfile;
    return {
      projectId: CFG.projectId,
      shareId: CFG.shareId,
      shareCheckpointId: CFG.shareCheckpointId,
      artifactDigest: CFG.artifactDigest,
      sceneId,
      ...(entityId ? { entityId } : {}),
      ...(Object.keys(replayBookmark).length ? { replayBookmark } : {}),
      deviceProfile,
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
      ...(live.replayBookmark ? { replayBookmark: live.replayBookmark } : {}),
      deviceProfile: (opts && opts.deviceProfile) || live.deviceProfile,
      category: (opts && opts.category) || "feel_issue",
      note: String((opts && opts.note) || "").trim(),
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
  readonly defaultSceneId?: string;
  readonly defaultEntityId?: string;
  readonly feedbackService: StatefulShareFeedbackService;
  readonly targetDeviceProfile?: TargetDeviceProfileId;
  /** Non-loopback LAN IPv4 address used to construct the share QR URL (defaults to first local LAN IPv4 or 192.168.1.50 fallback if specified). */
  readonly lanHost?: string;
  /** Additional local LAN IPv4 addresses allowed in the HTTP Host header for multi-NIC machines. */
  readonly additionalLanHosts?: readonly string[];
  /** Optional explicit hex session token for the `/s/<token>/` route prefix. */
  readonly sessionToken?: string;
  /** Optional query string (without leading `?`, e.g. `seed=77&scene=cove-main`) preserved on served share URLs. */
  readonly queryString?: string;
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
    req.once("close", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Feedback request closed before the body was received"));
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
  const validLanHost = (host: string): boolean => isIPv4(host) && host !== "0.0.0.0" &&
    !host.startsWith("127.") && !host.startsWith("169.254.");
  const lanHost = options.lanHost?.trim() || detectFirstNonLoopbackIpv4();
  if (!lanHost || !validLanHost(lanHost)) {
    throw new Error("No non-loopback LAN IPv4 address available for LAN QR share");
  }

  const nowFn = options.now ?? (() => Date.now());
  const ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60 * 1000);
  const expiresAt = new Date(nowFn() + ttlMs).toISOString();
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_FEEDBACK_BODY_BYTES);
  const rawSessionToken = options.sessionToken?.trim();
  if (rawSessionToken !== undefined && !/^[a-f0-9]{16,64}$/i.test(rawSessionToken)) {
    throw new Error("startLanFeedbackServer sessionToken must be 16-64 hexadecimal characters");
  }
  const sessionToken = rawSessionToken ? rawSessionToken.toLowerCase() : randomBytes(16).toString("hex");
  const extraLanHosts = Array.from(
    new Set((options.additionalLanHosts ?? []).map((h) => h.trim()).filter((h) => validLanHost(h) && h !== lanHost)),
  );
  const normalizedQuery = options.queryString?.replace(/^\?+/, "").trim() ?? "";
  const defaultSceneId =
    options.defaultSceneId && allowedSceneIds.includes(options.defaultSceneId.trim())
      ? options.defaultSceneId.trim()
      : allowedSceneIds[0]!;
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
  let expiryTimer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (!closing) {
      options.signal?.removeEventListener("abort", onAbort);
      clearTimeout(expiryTimer);
      const listener = server;
      closing = Promise.allSettled([
        listener ? new Promise<void>((resolve) => {
          listener.close(() => resolve());
          listener.closeAllConnections();
        }) : Promise.resolve(),
        upstream.close(),
      ]).then(() => {});
    }
    return closing;
  };
  const onAbort = () => { void close(); };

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
        res.shouldKeepAlive = false;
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
                  ...(sub.replayBookmark.phase !== undefined ? { phase: sub.replayBookmark.phase } : {}),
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

      if (!receivedFeedbackIds.includes(stored.feedback.feedbackId)) {
        receivedFeedbackIds.push(stored.feedback.feedbackId);
        if (receivedFeedbackIds.length > 1024) receivedFeedbackIds.shift();
      }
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
      const relativePath = pathname.slice(sessionPrefix.length) || "/";
      const isEntryRequest = relativePath === "/" || relativePath === entryRoute;
      const upstreamReq = httpRequest(
        {
          hostname: "127.0.0.1",
          port: upstream.port,
          path: `${pathname}${search}`,
          method: req.method === "HEAD" ? "HEAD" : "GET",
          headers: {
            accept: req.headers.accept ?? "*/*",
            ...(!isEntryRequest && req.headers.range ? { range: req.headers.range } : {}),
            ...(!isEntryRequest && req.headers["accept-encoding"] ? { "accept-encoding": req.headers["accept-encoding"] } : {}),
          },
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 500;
          const isEntryHtml =
            status === 200 && isEntryRequest &&
            String(upstreamRes.headers["content-type"] ?? "").toLowerCase().includes("text/html");
          const { connection: _connection, "keep-alive": _keepAlive, "transfer-encoding": _transferEncoding, ...headers } = upstreamRes.headers;
          upstreamRes.once("error", (error) => res.destroy(error));
          if (!isEntryHtml || req.method === "HEAD") {
            if (isEntryHtml) {
              delete headers["content-length"];
              delete headers["accept-ranges"];
            }
            res.writeHead(status, headers);
            upstreamRes.pipe(res);
            return;
          }
          const chunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
          upstreamRes.on("end", () => {
            const injected = Buffer.from(injectOverlayScriptIntoHtml(Buffer.concat(chunks).toString("utf8"),
              `${sessionPrefix}/__pm_lan_feedback.js`), "utf8");
            delete headers["accept-ranges"];
            headers["content-length"] = String(injected.byteLength);
            res.writeHead(status, headers);
            res.end(injected);
          });
        },
      );
      upstreamReq.on("error", () => {
        if (!res.headersSent) {
          writeJsonResponse(res, 502, { ok: false, error: "Upstream sealed artifact server unavailable" });
        }
      });
      res.once("close", () => upstreamReq.destroy());
      upstreamReq.end();
    };

    server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
      let parsedUrl: URL;
      try {
        if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw new Error("Invalid request target");
        parsedUrl = new URL(req.url, "http://127.0.0.1");
      } catch {
        writeJsonResponse(res, 400, { ok: false, error: "Invalid request URL" });
        return;
      }
      const host = req.headers.host;
      const boundPort = server?.address() && typeof server.address() !== "string"
        ? (server.address() as { port: number }).port
        : undefined;
      const localHost = boundPort !== undefined ? `127.0.0.1:${boundPort}` : "";
      const lan = sharePayload ? new URL(sharePayload.shareUrl).host : "";
      const allowedHostSet = new Set<string>([
        ...(localHost ? [localHost] : []),
        ...(lan ? [lan] : []),
        ...(boundPort !== undefined ? extraLanHosts.map((h) => `${h}:${boundPort}`) : []),
      ]);
      if (!sharePayload || !host || !allowedHostSet.has(host) ||
          (req.headers.origin && req.headers.origin !== `http://${host}`)) {
        writeJsonResponse(res, 403, { ok: false, error: "Unrecognized LAN share host or origin" });
        return;
      }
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
        writeJsonResponse(res, 403, { ok: false, error: "Forbidden: valid LAN preview session token required" });
        return;
      }
      const normalizedPath = pathname === sessionPrefix ? `${sessionPrefix}/` : pathname;
      proxyUpstreamGet(req, res, normalizedPath, parsedUrl.search);
    });

    const bindHost = options.bindHost ?? "0.0.0.0";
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
    const querySuffix = normalizedQuery ? `?${normalizedQuery}` : "";
    const lanUrl = `http://${lanHost}:${port}${sessionPrefix}/${querySuffix}`;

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
        defaultSceneId,
        ...(options.defaultEntityId ? { defaultEntityId: options.defaultEntityId } : {}),
        defaultDeviceProfile: targetDeviceProfile,
      }),
      "utf8",
    );
    options.signal?.throwIfAborted();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    expiryTimer = setTimeout(onAbort, Math.max(0, Date.parse(expiresAt) - nowFn()));
    expiryTimer.unref();

    const localOrigin = `http://127.0.0.1:${port}`;
    const localUrlObj = new URL(`${localOrigin}${sessionPrefix}/${querySuffix}`);
    localUrlObj.searchParams.set("pm_share_chk", options.shareCheckpointId);
    const localUrl = localUrlObj.toString();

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
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
