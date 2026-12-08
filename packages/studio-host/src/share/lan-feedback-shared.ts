/**
 * Pure URL validation & normalization helper shared by `share-publisher.ts` and
 * `stateful-share-feedback.ts` so `src/share/*` never imports back into `src/host/*`.
 */
export function normalizeDeployedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Share URL cannot be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid share URL: "${trimmed}"`, { cause: err });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported share URL protocol "${parsed.protocol}"; expected https: or http:`);
  }
  if (!parsed.hostname) {
    throw new Error(`Share URL is missing a hostname: "${trimmed}"`);
  }
  parsed.username = "";
  parsed.password = "";
  // Strip default ports and normalize root trailing slash cleanly while preserving subpaths.
  const normalized = parsed.toString();
  return parsed.pathname === "/" && !parsed.search && !parsed.hash
    ? normalized.replace(/\/$/, "")
    : normalized;
}
