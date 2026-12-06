import { randomUUID } from "node:crypto";
import {
  ExternalCliSnapshotSchema,
  PiSessionSnapshotSchema,
  type CodingSkill,
  type ProjectSkillSummary,
  type SessionSnapshot,
} from "@pressmake/protocol";
import type { LoadedSkillEntry } from "@pressmake/core";
import type { CompactChatSessionResult } from "../../rpc.js";

export function resolveHostToolSurface(explicit?: "unified" | "legacy"): "unified" | "legacy" {
  if (explicit === "unified" || explicit === "legacy") return explicit;
  const envVal = process.env.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase();
  return envVal === "legacy" ? "legacy" : "unified";
}

export function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  if (!match) return trimmed;
  const inner = match[1]!;
  if (/^```/m.test(inner)) return trimmed;
  return inner.trim();
}

export function toCodingSkills(skills: readonly LoadedSkillEntry[]): CodingSkill[] {
  return skills.map(({ slug, description, body, disableModelInvocation }) => ({
    slug, description, body, disableModelInvocation,
  }));
}

export function toProjectSkillSummary(
  { filePath: _path, disableModelInvocation: _flag, ...summary }: LoadedSkillEntry,
): ProjectSkillSummary {
  return summary;
}

export function estimateTokensFromText(text: string): number {
  return Math.max(0, Math.ceil(text.length / 4));
}

export function extractPiMessageSnippet(entry: Record<string, unknown>): string | null {
  if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
    return `[历史压缩摘要] ${entry.summary.trim().slice(0, 260)}`;
  }
  if (entry.type !== "message") return null;
  const msg = entry.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return null;
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    return `[工具:${toolName}${msg.isError ? "(error)" : ""}]`;
  }
  if (typeof msg.content === "string") {
    const text = msg.content.trim().replace(/\s+/g, " ");
    return text ? `[${role}] ${text.slice(0, 180)}` : null;
  }
  if (Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      const b = blk as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        textParts.push(b.text.trim().replace(/\s+/g, " "));
      } else if (b.type === "toolCall" && typeof b.name === "string") {
        textParts.push(`调用工具 ${b.name}`);
      }
    }
    const joined = textParts.join(" ").trim();
    return joined ? `[${role}] ${joined.slice(0, 180)}` : null;
  }
  return null;
}

export function compactPiSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "pi-sdk" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  const entries = JSON.parse(snap.entriesJson) as Array<Record<string, unknown>>;
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);

  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "pi-sdk",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简（≤ 6 条记录），无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (typeof e.id === "string") byId.set(e.id, e);
  }
  let branch: Array<Record<string, unknown>> = [];
  if (snap.activeLeafId && byId.has(snap.activeLeafId)) {
    const seen = new Set<string>();
    let cur: string | null = snap.activeLeafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      branch.push(node);
      cur = typeof node.parentId === "string" ? node.parentId : null;
    }
    branch.reverse();
  } else {
    branch = [...entries];
  }

  // Keep latest essential metadata entries (model_change, thinking_level_change, session_info)
  const latestMetaByType = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    const t = String(branch[i]!.type ?? "");
    if (t === "model_change" || t === "thinking_level_change" || t === "session_info") {
      latestMetaByType.set(t, i);
    }
  }
  const essentialMetaIndices = new Set(latestMetaByType.values());
  const essentialMeta = branch.filter((_, i) => essentialMetaIndices.has(i));

  const messages = branch.filter((e) => e.type === "message");
  let splitIdx = Math.max(0, messages.length - 4);
  // Avoid starting kept messages on an orphaned toolResult whose assistant toolCall was dropped
  while (
    splitIdx < messages.length - 1 &&
    (messages[splitIdx]?.message as { role?: string } | undefined)?.role === "toolResult"
  ) {
    splitIdx += 1;
  }
  const keptMessages = messages.slice(splitIdx);
  const keptMessageIds = new Set(keptMessages.map((m) => String(m.id)));
  const droppedEntries = branch.filter(
    (e, i) => !essentialMetaIndices.has(i) && !keptMessageIds.has(String(e.id)),
  );

  const snippets: string[] = [];
  for (const dropped of droppedEntries) {
    const s = extractPiMessageSnippet(dropped);
    if (s) snippets.push(s);
  }
  const summaryLines: string[] = [
    `已压缩 ${droppedEntries.length} 条较早对话记录，保留最近 ${keptMessages.length} 条关键消息。`,
  ];
  if (customInstructions?.trim()) {
    summaryLines.push(`保留重点：${customInstructions.trim()}`);
  }
  if (snippets.length > 0) {
    summaryLines.push("关键历史摘要：");
    for (const s of snippets.slice(-8)) {
      summaryLines.push(`- ${s}`);
    }
  }
  const summary = summaryLines.join("\n").slice(0, 2400);

  const now = new Date().toISOString();
  const nextEntries: Array<Record<string, unknown>> = [];
  const usedIds = new Set<string>();
  let prevId: string | null = null;
  for (const entry of [...essentialMeta, ...keptMessages]) {
    const id = String(entry.id);
    usedIds.add(id);
    nextEntries.push({
      ...entry,
      parentId: prevId,
    });
    prevId = id;
  }

  let compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  while (usedIds.has(compactionId)) {
    compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  }
  const firstKeptEntryId = keptMessages.length > 0 ? String(keptMessages[0]!.id) : null;
  nextEntries.push({
    type: "compaction",
    id: compactionId,
    parentId: prevId,
    timestamp: now,
    summary,
    firstKeptEntryId,
    tokensBefore: estimatedTokensBefore,
  });

  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot = PiSessionSnapshotSchema.parse({
    ...snap,
    entriesJson: nextEntriesJson,
    activeLeafId: compactionId,
    savedAt: now,
  });
  const estimatedTokensAfter = estimateTokensFromText(nextEntriesJson);
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "pi-sdk",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter,
    },
  };
}

export function compactExternalCliSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "claude-code" | "codex-cli" | "acp-cli" | "opencode" }>,
  targetRev: number,
  customInstructions?: string,
): { nextSnapshot: SessionSnapshot; result: CompactChatSessionResult } {
  const estimatedTokensBefore = estimateTokensFromText(snap.payloadJson);
  let beforeEntries = snap.cliSessionId ? 1 : 0;
  const snippets: string[] = [];
  let preservedAgentId: string | undefined;
  let memoryIsolationVersion: number | undefined;
  let previousSummary = "";
  let previousInstructions: string | undefined;

  try {
    const parsed = JSON.parse(snap.payloadJson) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.agentId === "string" && parsed.agentId.trim()) {
        preservedAgentId = parsed.agentId.trim();
      }
      if (snap.adapterKind === "codex-cli" && typeof parsed.memoryIsolationVersion === "number" &&
        Number.isInteger(parsed.memoryIsolationVersion)) {
        memoryIsolationVersion = parsed.memoryIsolationVersion;
      }
      previousSummary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
      previousInstructions = typeof parsed.customInstructions === "string" ? parsed.customInstructions.trim() : undefined;
      const transcript = [parsed.transcript, parsed.messages, parsed.turns, parsed.history]
        .find((list): list is unknown[] => Array.isArray(list) && list.length > 0) ?? [];
      beforeEntries = Math.max(beforeEntries, transcript.length);
      // Inspect the original head even if it falls outside the recent-turn window.
      const head = transcript[0] as { role?: unknown; text?: unknown; content?: unknown; kind?: unknown } | undefined;
      const headText = typeof head === "string" ? head
        : [head?.text, head?.content].find((value): value is string => typeof value === "string" && Boolean(value.trim()));
      const isAssistantHead = typeof head === "string" || head?.role === "assistant";
      let firstTurn = 0;
      if (isAssistantHead && typeof headText === "string" && headText.trim()) {
        if (previousSummary && previousSummary.replace(/\s+/g, " ") === headText.trim().replace(/\s+/g, " ")) {
          firstTurn = 1;
        } else if (!previousSummary && (parsed.compacted === true || head?.kind === "compaction")) {
          previousSummary = headText.trim();
          firstTurn = 1;
        }
      }
      for (const item of transcript.slice(Math.max(firstTurn, transcript.length - 8))) {
        const rec = item && typeof item === "object" ? item as Record<string, unknown> : null;
        const role = typeof rec?.role === "string" ? `[${rec.role}] ` : "";
        const text = [item, rec?.text, rec?.content, rec?.prompt, rec?.summary]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
        if (text) snippets.push(`${role}${text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
      }
      if (typeof parsed.lastPrompt === "string" && parsed.lastPrompt.trim()) {
        snippets.push(`[lastPrompt] ${parsed.lastPrompt.trim().slice(0, 200)}`);
      }
    }
  } catch {
    if (snap.payloadJson.trim()) {
      snippets.push(snap.payloadJson.trim().slice(0, 240));
    }
  }

  const lines: string[] = [
    `已压缩 ${snap.adapterKind} 会话上下文，下一轮将以精简摘要开启干净线程（保留代码与版本历史）。`,
  ];
  const instructions = customInstructions?.trim() || previousInstructions;
  if (instructions) {
    lines.push(`保留重点：${instructions.slice(0, 320)}`);
  }
  if (snippets.length > 0) {
    lines.push("提炼摘要：");
    for (const s of snippets.slice(-8)) {
      lines.push(`- ${s}`);
    }
  }
  const recentSummary = lines.join("\n").slice(0, 2000);
  const historyHeading = "\n- 历史摘要：";
  const historyBudget = 2000 - recentSummary.length - historyHeading.length;
  const summary = previousSummary && snippets.length === 0 && instructions === previousInstructions
    ? previousSummary.slice(0, 2000)
    : previousSummary && historyBudget > 0
      ? `${recentSummary}${historyHeading}${previousSummary.slice(0, historyBudget)}`
      : recentSummary;
  const now = new Date().toISOString();
  const nextPayloadJson = JSON.stringify({
    compacted: true,
    compactedAt: now,
    ...(preservedAgentId ? { agentId: preservedAgentId } : {}),
    ...(memoryIsolationVersion !== undefined ? { memoryIsolationVersion } : {}),
    ...(targetRev > 0 ? { revision: targetRev } : {}),
    ...(instructions ? { customInstructions: instructions } : {}),
    transcript: [{ role: "assistant", text: summary, at: now, kind: "compaction" }],
  });

  const nextSnapshot = ExternalCliSnapshotSchema.parse({
    formatVersion: 1,
    adapterKind: snap.adapterKind,
    provider: snap.provider,
    modelId: snap.modelId,
    restoreCapability: "transcript-only",
    cliSessionId: null,
    payloadJson: nextPayloadJson,
    activeLeafId: null,
    savedAt: now,
  });

  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: snap.adapterKind,
      beforeEntries,
      afterEntries: 1,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextPayloadJson),
    },
  };
}

export function compactMockSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "mock" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  let entries: unknown[] = [];
  try {
    const parsed = JSON.parse(snap.entriesJson);
    if (Array.isArray(parsed)) entries = parsed;
  } catch {
    entries = [];
  }
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);
  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "mock",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简，无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }
  const kept = entries.slice(-4);
  const summary = [
    `已压缩 ${beforeEntries - kept.length} 条较早记录，保留最近 ${kept.length} 条记录。`,
    ...(customInstructions?.trim() ? [`保留重点：${customInstructions.trim()}`] : []),
  ].join("\n");
  const nextEntries = [{ type: "compaction", summary, timestamp: new Date().toISOString() }, ...kept];
  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot: SessionSnapshot = {
    ...snap,
    entriesJson: nextEntriesJson,
    savedAt: new Date().toISOString(),
  };
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "mock",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextEntriesJson),
    },
  };
}
