import { PRESSMAKE_MCP_SERVER_NAME } from "../mcp/host-mcp-bridge.js";

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function truncateSingleLine(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Strips ACP/Antigravity presentation-only metadata (such as `toolSummary`) and parses
 * stringified JSON arguments (used by lazy `call_mcp_tool` invocations).
 */
export function normalizeAcpToolInput(rawInput: unknown): Record<string, unknown> {
  if (typeof rawInput === "string") {
    try {
      const parsed = JSON.parse(rawInput) as unknown;
      return normalizeAcpToolInput(parsed);
    } catch {
      return {};
    }
  }
  const rec = asRecord(rawInput);
  if (!rec) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === "toolSummary") continue;
    cleaned[key] = value;
  }
  return cleaned;
}

export interface BridgedToolMatch {
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
}

/**
 * Strictly identifies whether an ACP `tool_call` / `session/request_permission` payload
 * refers to an advertised Press Make host MCP tool, supporting BOTH:
 * - Eager ACP/Antigravity names: `Run mcp_pressmake_<tool>`, `mcp_pressmake_<tool>`,
 *   `mcp__pressmake__<tool>`, `pressmake/<tool>`, `pressmake:<tool>`, `pressmake.<tool>`
 * - Lazy Antigravity `call_mcp_tool`: `{ ServerName: "pressmake", ToolName: "<tool>", Arguments: ... }`
 */
export function matchBridgedMcpTool(
  toolCall: Record<string, unknown> | undefined,
  advertisedTools: ReadonlySet<string>,
  serverName = PRESSMAKE_MCP_SERVER_NAME,
): BridgedToolMatch | null {
  if (!toolCall || advertisedTools.size === 0) return null;

  const rawTitle = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const input = normalizeAcpToolInput(toolCall.rawInput);

  // 1. Lazy `call_mcp_tool` format (`ServerName` + `ToolName` + `Arguments`)
  const lazyServer =
    typeof input.ServerName === "string"
      ? input.ServerName.trim()
      : typeof input.serverName === "string"
        ? input.serverName.trim()
        : "";
  const lazyTool =
    typeof input.ToolName === "string"
      ? input.ToolName.trim()
      : typeof input.toolName === "string"
        ? input.toolName.trim()
        : "";
  if (lazyServer === serverName && lazyTool && advertisedTools.has(lazyTool)) {
    const lazyArgs = normalizeAcpToolInput(input.Arguments ?? input.arguments);
    return { serverName, toolName: lazyTool, args: lazyArgs };
  }

  // 2. Eager MCP tool naming patterns (e.g. `Run mcp_pressmake_pressmake_verify`)
  const candidates = [rawName, rawTitle].filter(Boolean);
  for (const raw of candidates) {
    const stripped = raw.replace(/^(?:Run|Call|Execute|Invoke)\s+/i, "").trim();
    for (const toolName of advertisedTools) {
      const prefixes = [
        `mcp_${serverName}_${toolName}`,
        `mcp__${serverName}__${toolName}`,
        `${serverName}__${toolName}`,
        `${serverName}_${toolName}`,
        `${serverName}.${toolName}`,
        `${serverName}/${toolName}`,
        `${serverName}:${toolName}`,
      ];
      if (
        prefixes.some(
          (p) =>
            stripped === p ||
            stripped.startsWith(`${p} `) ||
            stripped.startsWith(`${p}(`),
        ) ||
        stripped.startsWith(`${toolName} (${serverName}`)
      ) {
        return { serverName, toolName, args: input };
      }
    }
  }

  return null;
}

export interface NormalizedNativeAcpTool {
  toolName: string;
  target?: string;
}

export function normalizeNativeAcpTool(call: {
  title: string;
  kind?: string;
  rawInput?: unknown;
  locations: Array<{ path: string }>;
}): NormalizedNativeAcpTool {
  const input = normalizeAcpToolInput(call.rawInput);
  const locationPath = call.locations[0]?.path;
  const pickTarget = (): string | undefined => {
    if (locationPath) return truncateSingleLine(locationPath, 180);
    for (const key of [
      "file_path",
      "path",
      "Path",
      "file",
      "command",
      "CommandLine",
      "pattern",
      "glob",
      "query",
      "url",
    ]) {
      const val = input[key];
      if (typeof val === "string" && val.trim()) {
        return truncateSingleLine(val, 180);
      }
      if (Array.isArray(val) && val.length > 0) {
        return truncateSingleLine(val.map(String).join(" "), 180);
      }
    }
    return undefined;
  };

  const target = pickTarget();
  switch (call.kind) {
    case "execute":
      return { toolName: "bash", ...(target ? { target } : {}) };
    case "read":
      return { toolName: "read", ...(target ? { target } : {}) };
    case "edit":
    case "delete":
    case "move":
      return { toolName: "edit", ...(target ? { target } : {}) };
    default: {
      const cleanTitle = call.title
        .replace(/^(?:Run|Call|Execute)\s+/i, "")
        .trim();
      return {
        toolName: truncateSingleLine(cleanTitle || call.kind || "tool", 64),
        ...(target ? { target } : {}),
      };
    }
  }
}

export function extractAcpToolOutputSummary(update: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const raw of update.content) {
      const item = asRecord(raw);
      if (item?.type === "content") {
        const inner = asRecord(item.content);
        if (inner?.type === "text" && typeof inner.text === "string" && inner.text.trim()) {
          parts.push(inner.text.trim());
        }
      } else if (item?.type === "diff" && typeof item.path === "string") {
        parts.push(item.path);
      }
    }
  }
  if (!parts.length && update.rawOutput !== undefined) {
    if (typeof update.rawOutput === "string") {
      if (update.rawOutput.trim()) parts.push(update.rawOutput.trim());
    } else {
      try {
        parts.push(JSON.stringify(update.rawOutput));
      } catch {
        // ignore unserializable output
      }
    }
  }
  const combined = parts.join(" ").trim();
  return combined ? truncateSingleLine(combined, 200) : undefined;
}

export interface TrackedAcpToolCall {
  id: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  locations: Array<{ path: string }>;
  bridged: boolean;
  announced: boolean;
  finished: boolean;
  startedAt: number;
  normalizedToolName?: string;
}

/**
 * Tracks ACP `tool_call` / `tool_call_update` lifecycle for a single run and suppresses
 * duplicate cards for Press Make bridged MCP calls (owned by `HostMcpBridge`), while
 * keeping every legitimate native tool invocation visible with accurate durations.
 */
export class AcpToolCorrelator {
  private readonly calls = new Map<string, TrackedAcpToolCall>();

  constructor(
    private readonly advertisedTools: ReadonlySet<string>,
    private readonly serverName = PRESSMAKE_MCP_SERVER_NAME,
  ) {}

  mergeUpdate(update: Record<string, unknown>): {
    call: TrackedAcpToolCall;
    emitStart?: { callId: string; toolName: string; target?: string };
    emitFinish?: { callId: string; toolName: string; ok: boolean; durationMs: number; summary?: string };
  } | null {
    const id = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
    if (!id) return null;

    let call = this.calls.get(id);
    if (!call) {
      call = {
        id,
        title: "",
        locations: [],
        bridged: false,
        announced: false,
        finished: false,
        startedAt: Date.now(),
      };
      this.calls.set(id, call);
    }

    if (typeof update.title === "string") call.title = update.title;
    if (typeof update.kind === "string") call.kind = update.kind;
    if (typeof update.status === "string") call.status = update.status;
    if (update.rawInput !== undefined) call.rawInput = update.rawInput;
    if (Array.isArray(update.locations)) {
      call.locations = update.locations.flatMap((raw) => {
        const loc = asRecord(raw);
        return typeof loc?.path === "string" && loc.path.trim()
          ? [{ path: loc.path.trim() }]
          : [];
      });
    }

    if (!call.bridged) {
      const matched = matchBridgedMcpTool(
        {
          title: call.title,
          name: typeof update.name === "string" ? update.name : undefined,
          rawInput: call.rawInput,
        },
        this.advertisedTools,
        this.serverName,
      );
      if (matched) {
        call.bridged = true;
      }
    }

    if (call.bridged || call.finished) {
      return { call };
    }

    const done = call.status === "completed" || call.status === "failed";
    const unclearKind = call.kind === undefined || call.kind === "other" || call.kind === "think";
    const hasTitleOrInput = Boolean(call.title.trim()) || call.rawInput !== undefined;

    let emitStart: { callId: string; toolName: string; target?: string } | undefined;
    let emitFinish:
      | { callId: string; toolName: string; ok: boolean; durationMs: number; summary?: string }
      | undefined;

    if (!call.announced && (!unclearKind || done || hasTitleOrInput)) {
      call.announced = true;
      const shown = normalizeNativeAcpTool(call);
      call.normalizedToolName = shown.toolName;
      emitStart = {
        callId: call.id,
        toolName: shown.toolName,
        ...(shown.target ? { target: shown.target } : {}),
      };
    }

    if (done && call.announced) {
      call.finished = true;
      const summary = extractAcpToolOutputSummary(update);
      emitFinish = {
        callId: call.id,
        toolName: call.normalizedToolName ?? normalizeNativeAcpTool(call).toolName,
        ok: call.status === "completed",
        durationMs: Math.max(0, Date.now() - call.startedAt),
        ...(summary ? { summary } : {}),
      };
    }

    return {
      call,
      ...(emitStart ? { emitStart } : {}),
      ...(emitFinish ? { emitFinish } : {}),
    };
  }
}
