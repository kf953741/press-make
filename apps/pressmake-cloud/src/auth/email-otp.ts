/**
 * Passwordless Email 6-Digit OTP authentication (`/api/v1/auth/email/request-otp` & `/verify-otp`).
 * Enforces Turnstile server-side verification, cooldown, per-email & per-IP hourly quotas,
 * salted SHA-256 hash storage, max verification attempts, and Resend HTTP delivery.
 */

import {
  CLOUD_LIMITS,
  validateEmailOtpRequest,
  validateEmailOtpVerifyRequest,
  type CloudEmailOtpRequestResponse,
  type CloudEmailOtpVerifyResponse,
} from "@pressmake/cloud-contract";
import {
  extractClientIp,
  utcHourKey,
  type CloudRuntimeDeps,
  type CloudWorkerEnv,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";
import {
  generateOpaqueId,
  generateRandomToken,
  generateSixDigitOtp,
  hashWithPepper,
  timingSafeEqualText,
} from "./pkce.js";
import { issueDesktopAuthCode, issueWebSessionCookie } from "./session.js";
import { verifyTurnstileServerSide } from "./turnstile.js";

const DEFAULT_RESEND_API_URL = "https://api.resend.com/emails";

async function sendViaResendHttp(
  deps: CloudRuntimeDeps,
  input: {
    readonly to: string;
    readonly from: string;
    readonly subject: string;
    readonly text: string;
    readonly html: string;
    readonly apiKey: string;
    readonly apiUrl: string;
  },
): Promise<void> {
  if (deps.sendEmail) {
    await deps.sendEmail(input);
    return;
  }

  const resp = await deps.fetchImpl(input.apiUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: input.from,
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Resend HTTP error ${resp.status}`);
  }
}

export async function handleEmailRequestOtp(
  request: Request,
  env: CloudWorkerEnv,
  config: ResolvedCloudConfig,
  deps: CloudRuntimeDeps,
  repo: CloudD1Repo,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const validated = validateEmailOtpRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const req = validated.value;
  const clientIp = extractClientIp(request);

  const turnstile = await verifyTurnstileServerSide({
    portalOrigin: config.origins.portalOrigin,
    token: req.turnstileToken,
    remoteIp: clientIp,
    env,
    deps,
  });
  if (!turnstile.ok) {
    return jsonFail(turnstile.code, turnstile.message);
  }

  if (!config.emailOtpConfigured && !deps.sendEmail) {
    return jsonFail("SERVICE_UNAVAILABLE", "Email OTP delivery service is not configured");
  }

  const now = deps.now();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const hourKey = utcHourKey(now);
  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const emailHash = await hashWithPepper(config.hashPepper, "email", req.email);

  // Enforce resend cooldown
  const latest = await repo.getLatestEmailOtp(req.email);
  if (latest) {
    const elapsedSeconds = (nowMs - Date.parse(latest.created_at)) / 1000;
    if (elapsedSeconds < CLOUD_LIMITS.emailOtpResendCooldownSeconds) {
      const retryAfterSeconds = Math.ceil(
        CLOUD_LIMITS.emailOtpResendCooldownSeconds - elapsedSeconds,
      );
      return jsonFail(
        "OTP_COOLDOWN",
        `Please wait ${retryAfterSeconds}s before requesting another verification code`,
        { details: { retryAfterSeconds } },
      );
    }
  }

  // Enforce hourly per-email and per-IP rate limits
  const [emailHourCount, ipHourCount] = await Promise.all([
    repo.getQuotaCounter(`otp_email:${emailHash}`, "otp_requests", hourKey),
    repo.getQuotaCounter(`otp_ip:${ipHash}`, "otp_requests", hourKey),
  ]);

  if (emailHourCount >= config.quotas.otpRequestsPerEmailPerHour) {
    return jsonFail("RATE_LIMITED", "Too many verification codes requested for this email address");
  }
  if (ipHourCount >= config.quotas.otpRequestsPerIpPerHour) {
    return jsonFail("RATE_LIMITED", "Too many verification code requests from this IP address");
  }

  const otpCode = generateSixDigitOtp();
  const salt = generateRandomToken(12);
  const codeHash = await hashWithPepper(
    config.hashPepper,
    `email_otp:${salt}`,
    `${req.email}:${otpCode}`,
  );
  const otpId = generateOpaqueId("otp");
  const expiresAt = new Date(nowMs + CLOUD_LIMITS.emailOtpTtlSeconds * 1000).toISOString();

  const cooldownCutoff = new Date(nowMs - CLOUD_LIMITS.emailOtpResendCooldownSeconds * 1000).toISOString();
  const created = await repo.createEmailOtp({
    id: otpId,
    email: req.email,
    codeHash,
    salt,
    maxAttempts: CLOUD_LIMITS.emailOtpMaxAttempts,
    expiresAt,
    requestIpHash: ipHash,
    nowIso,
    cooldownCutoff,
    requestHour: hourKey,
    emailScope: `otp_email:${emailHash}`,
    emailLimit: config.quotas.otpRequestsPerEmailPerHour,
    ipLimit: config.quotas.otpRequestsPerIpPerHour,
  });
  if (!created) {
    const recent = await repo.getLatestEmailOtp(req.email);
    if (recent && recent.created_at > cooldownCutoff) {
      return jsonFail("OTP_COOLDOWN", "Please wait before requesting another verification code");
    }
    return jsonFail("RATE_LIMITED", "Too many verification codes requested");
  }

  try {
    await sendViaResendHttp(deps, {
      to: req.email,
      from: env.EMAIL_FROM?.trim() || "PressMake Cloud <noreply@bigsmart.cc>",
      subject: `Your PressMake Cloud sign-in code: ${otpCode}`,
      text: `Your PressMake Cloud verification code is ${otpCode}. It expires in ${Math.floor(CLOUD_LIMITS.emailOtpTtlSeconds / 60)} minutes. Do not share this code with anyone.`,
      html: `<p>Your PressMake Cloud verification code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;font-family:monospace">${otpCode}</p><p>This code expires in ${Math.floor(CLOUD_LIMITS.emailOtpTtlSeconds / 60)} minutes.</p>`,
      apiKey: env.RESEND_API_KEY?.trim() || "",
      apiUrl: env.RESEND_API_URL?.trim() || DEFAULT_RESEND_API_URL,
    });
  } catch {
    await repo.deleteEmailOtpById(otpId);
    return jsonFail("EMAIL_DELIVERY_FAILED", "Failed to deliver verification email; please retry");
  }
  const payload: CloudEmailOtpRequestResponse = {
    sent: true,
    cooldownSeconds: CLOUD_LIMITS.emailOtpResendCooldownSeconds,
    expiresInSeconds: CLOUD_LIMITS.emailOtpTtlSeconds,
  };
  return jsonOk(payload);
}

export async function handleEmailVerifyOtp(
  request: Request,
  config: ResolvedCloudConfig,
  deps: CloudRuntimeDeps,
  repo: CloudD1Repo,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const validated = validateEmailOtpVerifyRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const req = validated.value;
  const now = deps.now();
  const nowIso = now.toISOString();

  const record = await repo.getLatestUnconsumedEmailOtp(req.email);
  if (!record) {
    return jsonFail("OTP_INVALID", "Invalid or unknown verification code");
  }
  if (record.expires_at <= nowIso) {
    return jsonFail("OTP_EXPIRED", "Verification code has expired; please request a new one");
  }
  if (record.attempts >= record.max_attempts) {
    return jsonFail(
      "OTP_TOO_MANY_ATTEMPTS",
      "Maximum verification attempts exceeded; please request a new code",
    );
  }

  const candidateHash = await hashWithPepper(
    config.hashPepper,
    `email_otp:${record.salt}`,
    `${req.email}:${req.code}`,
  );
  if (!timingSafeEqualText(candidateHash, record.code_hash)) {
    const newAttempts = await repo.incrementEmailOtpAttempts(record.id, nowIso);
    if (newAttempts >= record.max_attempts) {
      return jsonFail(
        "OTP_TOO_MANY_ATTEMPTS",
        "Maximum verification attempts exceeded; please request a new code",
      );
    }
    return jsonFail("OTP_INVALID", "Incorrect verification code", {
      details: { attemptsRemaining: Math.max(0, record.max_attempts - newAttempts) },
    });
  }

  const consumed = await repo.consumeEmailOtp(record.id, nowIso);
  if (!consumed) {
    return jsonFail("OTP_INVALID", "Verification code has already been used");
  }

  const localPart = req.email.split("@")[0] || "creator";
  const displayName = localPart.slice(0, 32);
  const userRes = await repo.findOrCreateUserByIdentity({
    provider: "email",
    providerSubject: req.email,
    email: req.email,
    preferredHandle: localPart,
    displayName,
    newUserId: generateOpaqueId("usr"),
    newIdentityId: generateOpaqueId("idn"),
    uniqueHandleSuffix: generateRandomToken(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "1",
    nowIso,
  });

  if (userRes.suspendedAt) {
    return jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended");
  }

  const webSession = await issueWebSessionCookie({
    repo,
    userId: userRes.profile.id,
    now,
  });

  if (req.intent === "desktop" && req.desktopState && req.codeChallenge) {
    const issued = await issueDesktopAuthCode({
      repo,
      userId: userRes.profile.id,
      desktopState: req.desktopState,
      codeChallenge: req.codeChallenge,
      ...(req.desktopCallbackPort !== undefined
        ? { desktopCallbackPort: req.desktopCallbackPort }
        : {}),
      now,
    });

    const payload: CloudEmailOtpVerifyResponse = {
      user: userRes.profile,
      expiresAt: issued.expiresAt,
      desktopAuthCode: issued.code,
      desktopState: req.desktopState,
      ...(issued.redirectUrl !== undefined ? { desktopRedirectUrl: issued.redirectUrl } : {}),
    };
    return jsonOk(payload, { setCookies: [webSession.setCookie] });
  }

  const payload: CloudEmailOtpVerifyResponse = {
    user: userRes.profile,
    expiresAt: webSession.expiresAt,
  };
  return jsonOk(payload, { setCookies: [webSession.setCookie] });
}
