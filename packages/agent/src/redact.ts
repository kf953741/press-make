import type { SessionSnapshot } from "@pressmake/protocol";

const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(x-api-key|api[_-]?key|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts explicit secret values (raw, URL-encoded, base64-encoded) AND common API key patterns
 * so provider errors, stream deltas, or persisted session snapshots can NEVER leak BYOK secrets
 * over IPC, into UtilityProcess, or into SQLite `attempts.error_message`.
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  if (!text) return text;
  let out = text;
  const variants = new Set<string>();
  for (const raw of secrets) {
    const s = raw?.trim();
    if (!s || s.length < 4) continue;
    variants.add(s);
    try {
      const enc = encodeURIComponent(s);
      if (enc !== s) variants.add(enc);
    } catch {
      // ignore
    }
    const b64 = Buffer.from(s, "utf8").toString("base64");
    if (b64.length >= 8) variants.add(b64);
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED_SECRET]");
  }
  for (const pat of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pat, (match) => {
      const idx = match.search(/[:=\s]/);
      if (idx > 0 && /^(?:bearer|x-api-key|api[_-]?key|authorization)/i.test(match)) {
        return `${match.slice(0, idx + 1)}[REDACTED_SECRET]`;
      }
      return "[REDACTED_SECRET]";
    });
  }
  return out;
}

export function redactSessionSnapshot(
  snapshot: SessionSnapshot,
  secrets: readonly (string | null | undefined)[] = [],
): SessionSnapshot {
  if (snapshot.adapterKind === "pi-sdk" || snapshot.adapterKind === "mock") {
    return {
      ...snapshot,
      headerJson: redactSecrets(snapshot.headerJson, secrets),
      entriesJson: redactSecrets(snapshot.entriesJson, secrets),
    };
  }
  return {
    ...snapshot,
    payloadJson: redactSecrets(snapshot.payloadJson, secrets),
  };
}
