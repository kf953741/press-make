/**
 * Server-side Cloudflare Turnstile `siteverify` client with pluggable test double support.
 * Fails closed whenever Turnstile is unconfigured or verification fails.
 */

import type { CloudErrorCode } from "@pressmake/cloud-contract";
import type { CloudRuntimeDeps, CloudWorkerEnv } from "../env.js";

export const DEFAULT_TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify" as const;

export type TurnstileCheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: CloudErrorCode; readonly message: string };

export async function verifyTurnstileServerSide(params: {
  readonly token: string;
  readonly remoteIp: string;
  readonly portalOrigin: string;
  readonly env: CloudWorkerEnv;
  readonly deps: CloudRuntimeDeps;
}): Promise<TurnstileCheckOutcome> {
  const token = params.token.trim();
  if (token.length < 8) {
    return {
      ok: false,
      code: "TURNSTILE_REQUIRED",
      message: "Turnstile verification token is required",
    };
  }

  const secretKey = params.env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  const verifyUrl = params.env.TURNSTILE_VERIFY_URL?.trim() || DEFAULT_TURNSTILE_VERIFY_URL;

  if (params.deps.verifyTurnstile) {
    try {
      const res = await params.deps.verifyTurnstile({
        token,
        remoteIp: params.remoteIp,
        secretKey,
        verifyUrl,
      });
      if (res.success) return { ok: true };
      return {
        ok: false,
        code: "TURNSTILE_FAILED",
        message: "Turnstile human verification failed",
      };
    } catch {
      return {
        ok: false,
        code: "TURNSTILE_FAILED",
        message: "Turnstile verification error",
      };
    }
  }

  if (!secretKey) {
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "Turnstile server verification secret is not configured",
    };
  }

  const body = new URLSearchParams({
    secret: secretKey,
    response: token,
    remoteip: params.remoteIp,
  });

  try {
    const resp = await params.deps.fetchImpl(verifyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (!resp.ok) {
      return {
        ok: false,
        code: "TURNSTILE_FAILED",
        message: `Turnstile verification service responded with HTTP ${resp.status}`,
      };
    }
    const payload = (await resp.json()) as { success?: boolean; hostname?: string };
    if (payload?.success === true && payload.hostname === new URL(params.portalOrigin).hostname) {
      return { ok: true };
    }
    return {
      ok: false,
      code: "TURNSTILE_FAILED",
      message: "Turnstile human verification failed",
    };
  } catch {
    return {
      ok: false,
      code: "TURNSTILE_FAILED",
      message: "Failed to verify Turnstile challenge",
    };
  }
}
