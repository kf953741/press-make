import { randomUUID } from "node:crypto";
import { scrubCredentialPatterns, type ChatHistoryItem, type SessionSnapshot } from "@pressmake/protocol";

export function createVisibleChatTurn(prompt: string, reply: string, adapterKind: string): ChatHistoryItem[] {
  const timestamp = new Date().toISOString();
  return [
    { id: randomUUID(), role: "user", text: prompt, timestamp, adapterKind },
    { id: randomUUID(), role: "assistant", text: reply.slice(0, 8_000), timestamp, adapterKind },
  ];
}

function cleanUserPromptForDisplay(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Strip trailing internal harness annotations appended by buildUserPrompt
  const cutMarkers = ["\n[Selected Object]\n", "\n[Canvas Annotations]\n", "\nImplement this creator-approved plan.\n"];
  let cleaned = trimmed;
  for (const marker of cutMarkers) {
    const idx = cleaned.indexOf(marker);
    if (idx > 0) {
      cleaned = cleaned.slice(0, idx).trim();
    }
  }
  return scrubCredentialPatterns(cleaned);
}

/**
 * Extracts creator-readable, bounded chronological chat history from any stored
 * SessionSnapshot (`pi-sdk`, `codex-cli`, `claude-code`, or `mock`) so reopening
 * a project or rolling back a revision restores the matching conversation stream!
 */
export function extractChatHistoryFromSnapshot(
  snapshot: SessionSnapshot | null | undefined,
  maxItems = 80,
): ChatHistoryItem[] {
  if (!snapshot) return [];

  if (snapshot.adapterKind === "pi-sdk") {
    let rawEntries: unknown;
    try {
      rawEntries = JSON.parse(snapshot.entriesJson);
    } catch {
      return [];
    }
    if (!Array.isArray(rawEntries)) return [];

    const byId = new Map<string, Record<string, unknown>>();
    for (const item of rawEntries) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.id === "string" && rec.id) byId.set(rec.id, rec);
      }
    }

    const branch: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    let cur: string | null = snapshot.activeLeafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      branch.push(node);
      cur = typeof node.parentId === "string" ? node.parentId : null;
    }
    branch.reverse();

    const out: ChatHistoryItem[] = [];
    let pendingToolCount = 0;
    const pendingToolNames: string[] = [];

    for (const entry of branch) {
      const id = typeof entry.id === "string" ? entry.id : `hist-${out.length}`;
      const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;

      if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
        out.push({
          id,
          role: "compaction",
          text: scrubCredentialPatterns(entry.summary.trim()).slice(0, 4000),
          ...(timestamp ? { timestamp } : {}),
          adapterKind: "pi-sdk",
        });
        pendingToolCount = 0;
        pendingToolNames.length = 0;
        continue;
      }

      if (entry.type !== "message") continue;
      const msg = entry.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;

      if (msg.role === "user") {
        pendingToolCount = 0;
        pendingToolNames.length = 0;
        let text = "";
        if (typeof msg.content === "string") {
          text = msg.content;
        } else if (Array.isArray(msg.content)) {
          text = msg.content
            .filter(
              (blk): blk is { type: "text"; text: string } =>
                Boolean(blk && typeof blk === "object" && (blk as { type?: unknown }).type === "text" && typeof (blk as { text?: unknown }).text === "string"),
            )
            .map((blk) => blk.text)
            .join("\n");
        }
        const cleaned = cleanUserPromptForDisplay(text);
        if (cleaned) {
          out.push({
            id,
            role: "user",
            text: cleaned,
            ...(timestamp ? { timestamp } : {}),
            adapterKind: "pi-sdk",
          });
        }
      } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const texts: string[] = [];
        let toolCalls = 0;
        for (const blk of msg.content) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            texts.push(b.text.trim());
          } else if (b.type === "toolCall") {
            toolCalls++;
            if (typeof b.name === "string" && b.name.trim() && !pendingToolNames.includes(b.name.trim())) {
              pendingToolNames.push(b.name.trim());
            }
          }
        }
        pendingToolCount += toolCalls;
        const joined = texts.join("\n\n").trim();
        if (joined) {
          const toolNameSuffix =
            pendingToolNames.length > 0
              ? `（${pendingToolNames.slice(0, 4).join("、")}${pendingToolNames.length > 4 ? "…" : ""}）`
              : "";
          const toolSummary =
            pendingToolCount > 0 ? `执行了 ${pendingToolCount} 次工具调用${toolNameSuffix}` : undefined;
          pendingToolCount = 0;
          pendingToolNames.length = 0;
          out.push({
            id,
            role: "assistant",
            text: scrubCredentialPatterns(joined).slice(0, 8000),
            ...(timestamp ? { timestamp } : {}),
            ...(toolSummary ? { toolSummary } : {}),
            adapterKind: "pi-sdk",
          });
        }
      }
    }

    return out.slice(-maxItems);
  }

  if (
    snapshot.adapterKind === "codex-cli" ||
    snapshot.adapterKind === "claude-code" ||
    snapshot.adapterKind === "acp-cli" ||
    snapshot.adapterKind === "opencode"
  ) {
    let payload: unknown;
    try {
      payload = JSON.parse(snapshot.payloadJson);
    } catch {
      return [];
    }
    const transcript =
      payload && typeof payload === "object" && Array.isArray((payload as { transcript?: unknown }).transcript)
        ? ((payload as { transcript: unknown[] }).transcript)
        : [];
    const out: ChatHistoryItem[] = [];
    for (let i = 0; i < transcript.length; i++) {
      const entry = transcript[i];
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const role = rec.role === "user" ? "user" : rec.role === "assistant" ? "assistant" : null;
      const rawText = typeof rec.text === "string" ? rec.text : rec.content;
      const text = typeof rawText === "string" ? rawText.trim() : "";
      if (!role || !text) continue;
      const cleaned = role === "user" ? cleanUserPromptForDisplay(text) : scrubCredentialPatterns(text).slice(0, 8000);
      if (!cleaned) continue;
      const ts = typeof rec.at === "string" ? rec.at : undefined;
      const isCompact = role === "assistant" && cleaned.startsWith("已压缩");
      out.push({
        id: `cli-${i}-${snapshot.adapterKind}`,
        role: isCompact ? "compaction" : role,
        text: cleaned,
        ...(ts ? { timestamp: ts } : {}),
        adapterKind: snapshot.adapterKind,
      });
    }
    return out.slice(-maxItems);
  }

  return [];
}
