import type { SessionSnapshot } from "@pressmake/protocol";
import { redactSecrets } from "./redact.js";

export interface PortableTranscriptEntry {
  role: "user" | "assistant";
  text: string;
  at: string;
  kind?: "compaction";
}

function isLegacySummaryDuplicate(summary: string, text: string): boolean {
  return summary.trim().replace(/\s+/g, " ") === text.trim().replace(/\s+/g, " ");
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
      const parsed = JSON.parse(snapshot.payloadJson) as Record<string, unknown>;
      const out: PortableTranscriptEntry[] = [];
      const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
      if (summary) {
        out.push({ role: "assistant", text: redactSecrets(summary, []).slice(0, maxEntryChars), at: snapshot.savedAt,
          ...(parsed.compacted === true ? { kind: "compaction" } : {}) });
      }
      const transcript = [parsed.transcript, parsed.messages, parsed.turns, parsed.history]
        .find((list): list is unknown[] => Array.isArray(list) && list.length > 0) ?? [];
      for (const [index, item] of transcript.entries()) {
        if (!item || typeof item !== "object") continue;
        const { role, at, ...entry } = item as Record<string, unknown>;
        if (role !== "user" && role !== "assistant") continue;
        const rawText = [entry.text, entry.content, entry.prompt, entry.summary]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
        if (!rawText) continue;
        const timestamp = typeof at === "string" && at ? at : snapshot.savedAt;
        // Compare the full original messages before truncation and redaction.
        if (index === 0 && summary && role === "assistant" && isLegacySummaryDuplicate(summary, rawText)) {
          out[0]!.at = timestamp;
          out[0]!.kind = "compaction";
          continue;
        }
        const isCompaction = role === "assistant" && (entry.kind === "compaction" ||
          (parsed.compacted === true && !summary && index === 0));
        out.push({ role, text: redactSecrets(rawText.trim(), []).slice(0, maxEntryChars), at: timestamp,
          ...(isCompaction ? { kind: "compaction" } : {}) });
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
    .map((entry) => {
      const label = entry.role === "user" ? "Creator" : "Assistant";
      const limit = entry.kind === "compaction" ? 2000 : maxCharsPerTurn;
      return `[${label}]: ${redactSecrets(entry.text, []).slice(0, limit)}`;
    });
  return `${heading}\n${lines.join("\n")}\n\nCurrent creator request:\n`;
}
