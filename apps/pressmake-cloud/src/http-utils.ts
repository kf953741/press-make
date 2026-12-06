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
  const reader = request.body?.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const textChunks: string[] = [];
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            response: jsonFail("INVALID_REQUEST", `JSON body exceeds maximum allowed size (${maxBytes} bytes)`),
          };
        }
        textChunks.push(decoder.decode(value, { stream: true }));
      }
      textChunks.push(decoder.decode());
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false, response: jsonFail("INVALID_REQUEST", "Malformed JSON request body") };
    } finally {
      reader.releaseLock();
    }
  }
  const text = textChunks.join("");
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
