import { scrubMediaProviderText } from "@pressmake/protocol";
import { redactSecrets } from "./redact.js";

export function redactMediaProviderText(text: string, secrets: readonly string[] = []): string {
  return scrubMediaProviderText(redactSecrets(text, secrets));
}

/** HTTP status from the generation request itself, never from reading its artifact. */
export class MediaGenerationHttpError extends Error {
  constructor(message: string, readonly httpStatus: number, apiKey?: string) {
    super(redactMediaProviderText(message, apiKey ? [apiKey] : []));
    this.name = "MediaGenerationHttpError";
  }
}

/** A credentialed generation POST stays on its original provider origin. */
export function rejectImageApiRedirect(response: Response): void {
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Image generation refused an API redirect");
  }
}

export function parseMediaTransportUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username || url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw new Error("Media provider URL must use HTTPS or loopback HTTP and contain no credentials");
  }
  return url;
}

export function normalizeMediaProviderBaseUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = parseMediaTransportUrl(rawUrl.trim());
    if (!url.search && !url.hash) return url.href.replace(/\/+$/, "");
  } catch {
    // The configured URL may itself contain credentials.
  }
  throw new Error("Media provider base URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment");
}
