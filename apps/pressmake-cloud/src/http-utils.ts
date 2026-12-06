/**
 * Shared HTTP response envelope & safe JSON body helpers built directly on `@pressmake/cloud-contract`.
 */

import {
  cloudFail,
  cloudOk,
  getHttpStatusForCloudError,
  type CloudErrorCode,
  type CloudErrorPayload,
} from "@pressmake/cloud-contract";

export function jsonOk<T>(
  data: T,
  options: {
    readonly status?: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly setCookies?: readonly string[];
  } = {},
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...(options.headers ?? {}),
  });
  for (const cookie of options.setCookies ?? []) {
    headers.append("set-cookie", cookie);
  }
  return new Response(JSON.stringify(cloudOk(data)), {
    status: options.status ?? 200,
    headers,
  });
}

export function jsonFail(
  code: CloudErrorCode,
  message: string,
  options: {
    readonly details?: Readonly<Record<string, unknown>>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly setCookies?: readonly string[];
  } = {},
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...(options.headers ?? {}),
  });
  for (const cookie of options.setCookies ?? []) {
    headers.append("set-cookie", cookie);
  }
  return new Response(JSON.stringify(cloudFail(code, message, options.details)), {
    status: getHttpStatusForCloudError(code),
    headers,
  });
}

export function jsonFailFromPayload(
  error: CloudErrorPayload,
  options: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly setCookies?: readonly string[];
  } = {},
): Response {
  return jsonFail(error.code, error.message, {
    ...(error.details !== undefined ? { details: error.details } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.setCookies !== undefined ? { setCookies: options.setCookies } : {}),
  });
}

export async function readJsonBody(
  request: Request,
  options: { readonly allowEmpty?: boolean; readonly maxBytes?: number } = {},
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly response: Response }> {
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const text = await request.text();
  if (text.length > maxBytes) {
    return {
      ok: false,
      response: jsonFail("INVALID_REQUEST", `JSON body exceeds maximum allowed size (${maxBytes} bytes)`),
    };
  }
  if (text.trim().length === 0) {
    if (options.allowEmpty) {
      return { ok: true, value: {} };
    }
    return {
      ok: false,
      response: jsonFail("INVALID_REQUEST", "Request body must be valid JSON"),
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: jsonFail("INVALID_REQUEST", "Malformed JSON request body"),
    };
  }
}
