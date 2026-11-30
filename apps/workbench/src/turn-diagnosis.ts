import type { FailedCandidateBaseline, FailedPlaytestDiagnosis } from "@pressmake/protocol";
import type { StageConsoleEntry } from "./types.js";

export interface FailureDiagnosisRepairPayload {
  prompt: string;
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  resumeFailureContext: {
    stage: "validation" | "build" | "playtest";
    summary: string;
    details: string[];
    screenshotDataUrls?: string[];
  };
}

const MAX_RESUME_SUMMARY_CHARS = 2000;

const MAX_RESUME_DETAIL_ITEMS = 24;

const MAX_RESUME_DETAIL_CHARS = 1000;

const MAX_RESUME_SCREENSHOTS = 4;

const MAX_RESUME_SCREENSHOT_CHARS = 4 * 1024 * 1024;

const MAX_AGENT_PROMPT_CHARS = 12_000;

function truncateBoundedText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildFailureDiagnosisRepairPayload(
  diagnosis: FailedPlaytestDiagnosis,
  resumeCandidate = true,
  originalIntent?: string,
): FailureDiagnosisRepairPayload {
  const details = Array.from(
    new Set(
      [
        ...diagnosis.itemsZh,
        ...diagnosis.rawReasons,
        ...diagnosis.pageErrors,
        ...diagnosis.consoleErrors,
      ]
        .map((line) => truncateBoundedText(line, MAX_RESUME_DETAIL_CHARS))
        .filter(Boolean),
    ),
  ).slice(0, MAX_RESUME_DETAIL_ITEMS);

  const screenshotDataUrls = diagnosis.frames
    .map((f) => f.dataUrl.trim())
    .filter((u) => /^data:image\//i.test(u) && u.length <= MAX_RESUME_SCREENSHOT_CHARS)
    .slice(0, MAX_RESUME_SCREENSHOTS);

  const summary =
    truncateBoundedText(
      diagnosis.summaryZh || diagnosis.headlineZh || "候选版本未通过验收",
      MAX_RESUME_SUMMARY_CHARS,
    ) || "候选版本未通过验收";

  const issueBrief = diagnosis.itemsZh.slice(0, 4).join("；") || summary;
  const stageLabel =
    diagnosis.stage === "build"
      ? "构建编译"
      : diagnosis.stage === "validation"
        ? "静态校验"
        : "自动试玩验收";
  const candidateSourceRev = resumeCandidate && diagnosis.baseline &&
      /^[0-9a-f]{64}$/i.test(diagnosis.candidateSourceRev ?? "")
    ? diagnosis.candidateSourceRev
    : undefined;
  const prompt = truncateBoundedText(
    [
      candidateSourceRev
        ? `请基于上一轮未通过${stageLabel}的候选代码继续定向续修，只修复以下问题并确保桌面端与移动端试玩全部通过：`
        : `请基于当前项目代码处理以下${stageLabel}问题，保留当前版本中与这些问题无关的改动，并验证桌面端与移动端试玩：`,
      ...(!candidateSourceRev && originalIntent ? [`原始需求：${truncateBoundedText(originalIntent, 6000)}`] : []),
      `${diagnosis.headlineZh}：${issueBrief}`,
    ].join("\n"),
    MAX_AGENT_PROMPT_CHARS,
  );

  return {
    prompt,
    ...(candidateSourceRev && diagnosis.baseline
      ? { resumeFromCandidateSourceRev: candidateSourceRev, resumeCandidateBaseline: diagnosis.baseline }
      : {}),
    resumeFailureContext: {
      stage: diagnosis.stage,
      summary,
      details,
      ...(screenshotDataUrls.length > 0 ? { screenshotDataUrls } : {}),
    },
  };
}

export function buildRuntimeConsoleRepairPrompt(
  entries: readonly StageConsoleEntry[],
): string | null {
  const errs = entries.filter((e) => e.level === "error");
  const target = errs.length > 0 ? errs : entries.filter((e) => e.level === "warn");
  if (target.length === 0) return null;

  const seen = new Set<string>();
  const uniqueBlocks: string[] = [];
  for (const item of target) {
    const loc = item.filename
      ? `${item.filename}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`
      : "";
    const sig = `${item.level}|${item.source}|${item.message}|${loc}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const lines = [`[${item.level.toUpperCase()} · ${item.source}] ${item.message}${loc ? ` (${loc})` : ""}`];
    if (item.stack) {
      lines.push(item.stack.split("\n").slice(0, 8).join("\n"));
    }
    uniqueBlocks.push(lines.join("\n"));
    if (uniqueBlocks.length >= 6) break;
  }

  return truncateBoundedText(
    [
      "游戏在试玩舞台运行期间触发了以下实时控制台报错，请定位根因并彻底修复，保持现有玩法不变且通过桌面端与移动端自动试玩检查：",
      ...uniqueBlocks,
    ].join("\n\n"),
    MAX_AGENT_PROMPT_CHARS,
  );
}
