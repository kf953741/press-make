import type { SessionSnapshot } from "@pressmake/protocol";
import { redactSecrets } from "./redact.js";

export interface PortableTranscriptEntry {
  role: "user" | "assistant";
  text: string;
  at: string;
}

/**
 * Extracts bounded, redacted chronological conversation turns from any Press Make
 * SessionSnapshot (`pi-sdk`, `codex-cli`, `claude-code`, `acp-cli`, `opencode`) so
 * switching engines or recovering after compaction/expiry preserves continuity safely.
 */
export function extractPortableTranscript(
  snapshot: SessionSnapshot | undefined,
  opts?: { maxEntries?: number; maxEntryChars?: number },
): PortableTranscriptEntry[] {
  if (!snapshot) return [];
  const maxEntries = opts?.maxEntries ?? 12;
  const maxEntryChars = opts?.maxEntryChars ?? 800;

  if (snapshot.adapterKind === "pi-sdk") {
    if (snapshot.activeLeafId === null) return [];
    try {
      const entries = JSON.parse(snapshot.entriesJson) as Array<{
        type?: string;
        id?: string;
        parentId?: string | null;
        message?: { role?: string; content?: unknown };
      }>;
      const byId = new Map<string, (typeof entries)[number]>();
      for (const e of entries) {
        if (typeof e.id === "string") byId.set(e.id, e);
      }
      const branch: typeof entries = [];
      let cursor: string | null = snapshot.activeLeafId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = byId.get(cursor);
        if (!node) break;
        branch.push(node);
        cursor = typeof node.parentId === "string" ? node.parentId : null;
      }
      branch.reverse();

      const out: PortableTranscriptEntry[] = [];
      for (const e of branch) {
        if (e.type !== "message" || !e.message) continue;
        const role = e.message.role;
        if (role !== "user" && role !== "assistant") continue;
        let text = "";
        if (typeof e.message.content === "string") {
          text = e.message.content;
        } else if (Array.isArray(e.message.content)) {
          text = e.message.content
            .map((b) =>
              b && typeof b === "object" && (b as { type?: unknown }).type === "text"
                ? String((b as { text?: unknown }).text ?? "")
                : "",
            )
            .filter(Boolean)
            .join("\n");
        }
        const safeText = redactSecrets(text.trim(), []);
        if (safeText) {
          out.push({ role, text: safeText.slice(0, maxEntryChars), at: snapshot.savedAt });
        }
      }
      return out.slice(-maxEntries);
    } catch {
      return [];
    }
  }

  if (
    snapshot.adapterKind === "codex-cli" ||
    snapshot.adapterKind === "claude-code" ||
    snapshot.adapterKind === "acp-cli" ||
    snapshot.adapterKind === "opencode"
  ) {
    try {
      const parsed = JSON.parse(snapshot.payloadJson) as {
        summary?: unknown;
        transcript?: Array<{ role?: string; text?: string; at?: string }>;
      };
      const out: PortableTranscriptEntry[] = [];
      let topLevelSummaryText: string | null = null;
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        const redactedSummary = redactSecrets(parsed.summary.trim(), []).slice(0, maxEntryChars);
        if (redactedSummary) {
          topLevelSummaryText = redactedSummary;
          out.push({
            role: "assistant",
            text: redactedSummary,
            at: snapshot.savedAt,
          });
        }
      }
      if (Array.isArray(parsed.transcript)) {
        let dedupedTopSummary = false;
        for (const item of parsed.transcript) {
          if (
            item &&
            (item.role === "user" || item.role === "assistant") &&
            typeof item.text === "string" &&
            item.text.trim()
          ) {
            const entryText = redactSecrets(item.text.trim(), []).slice(0, maxEntryChars);
            if (!entryText) continue;
            const entryAt = typeof item.at === "string" && item.at ? item.at : snapshot.savedAt;
            // Backwards-compatible dedup: legacy compacted snapshots stored identical text
            // in both top-level `summary` and `transcript[0]`.
            if (
              !dedupedTopSummary &&
              topLevelSummaryText !== null &&
              out.length === 1 &&
              item.role === "assistant" &&
              entryText === topLevelSummaryText
            ) {
              dedupedTopSummary = true;
              out[0] = { role: "assistant", text: topLevelSummaryText, at: entryAt };
              continue;
            }
            out.push({
              role: item.role,
              text: entryText,
              at: entryAt,
            });
          }
        }
      }
      return out.slice(-maxEntries);
    } catch {
      return [];
    }
  }

  return [];
}

export function formatTranscriptHandoffPrefix(
  transcript: readonly PortableTranscriptEntry[],
  opts?: { heading?: string; maxTurns?: number; maxCharsPerTurn?: number },
): string {
  if (transcript.length === 0) return "";
  const maxTurns = opts?.maxTurns ?? 8;
  const maxCharsPerTurn = opts?.maxCharsPerTurn ?? 400;
  const heading =
    opts?.heading ?? "Recent verified project conversation summary (for continuity):";
  const lines = transcript
    .slice(-maxTurns)
    .map(
      (t) =>
        `[${t.role === "user" ? "Creator" : "Assistant"}]: ${redactSecrets(t.text, []).slice(0, maxCharsPerTurn)}`,
    );
  return `${heading}\n${lines.join("\n")}\n\nCurrent creator request:\n`;
}
