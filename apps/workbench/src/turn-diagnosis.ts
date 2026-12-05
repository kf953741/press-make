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

const GENERIC_GATE_FALLBACK_ZH =
  "存在 1 项技术门禁检查未通过（可展开下方技术详情查看原文）";

const HUMANIZED_DIAGNOSIS_RULES: ReadonlyArray<{ pattern: RegExp; zh: string }> = [
  {
    pattern: /experience\s*probe|design-constraints\.json/i,
    zh: "这一版缺少操作与体验自检配置（桌面与触屏控制验证），需要 AI 自动补齐。",
  },
  {
    pattern: /\b(?:blank|white\s*screen|black\s*screen|stuck\s*frame|static\s*frame)\b|canvas_renders_non_blank|non_blank_canvas|fast_smoke_render/i,
    zh: "游戏画面未能正常渲染或停留在静止帧。",
  },
  {
    pattern: /^\[(?:PageError|ConsoleError)\]|console\s*error|consoleErrors|page\s*error|pageErrors|\buncaught\b|\b(?:ReferenceError|TypeError|SyntaxError|RangeError)\b/i,
    zh: "试玩运行期间触发了脚本报错，AI 可根据日志自动修复。",
  },
  {
    pattern: /\b(?:tsc|vite|esbuild|rollup|webpack)\b|\b(?:build|compil(?:e|ed|ing|ation))\b|\bTS\d{4}:/i,
    zh: "代码构建未通过语法或依赖检查。",
  },
  {
    pattern: /\b(?:timeout|timed?\s*out)\b/i,
    zh: "试玩启动或交互响应超时。",
  },
  {
    pattern: /\b(?:assets?|404|missing\s+file|enoent|textures?)\b|\.(?:glb|gltf)\b/i,
    zh: "缺少游戏引用的贴图、音频或 3D 模型资源。",
  },
  {
    pattern: /\b(?:mobile|viewport|touch|overflow)\b/i,
    zh: "手机竖屏布局或触控适配未通过检查。",
  },
  {
    pattern: /\b(?:bash|permission|sandbox|denied|eacces|eperm)\b/i,
    zh: "执行命令受到沙箱权限限制，未完成该步骤。",
  },
];

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length;
}

function containsRawCodeOrEnglishWall(text: string): boolean {
  if (/^\[(?:Gate|PageError|ConsoleError|Validation|Build)\]/i.test(text)) return true;
  if (/\b\w*(?:Error|Exception)\s*:/i.test(text)) return true;
  if (/\bat\s+[\w.$<>]+\s*\(/i.test(text)) return true;
  if (/(?:=>|::|https?:\/\/|file:\/\/)/i.test(text)) return true;
  if (/(?:^|[\s(])[\w./-]+\.(?:ts|tsx|js|mjs|cjs|json|gd|tscn)\b/i.test(text)) return true;
  if (/[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){2,}/.test(text)) return true;
  const cjk = countMatches(text, /[\u4e00-\u9fff]/g);
  const latin = countMatches(text, /[A-Za-z]/g);
  if (cjk < 4 && latin >= 3) return true;
  if (cjk > 0 && latin > cjk * 2) return true;
  return false;
}

/**
 * Translates raw English gate/validation/runtime error lines into calm, plain Chinese
 * creator explanations while preserving already-readable Chinese descriptions cleanly.
 */
export function humanizeDiagnosisItemZh(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return "";

  for (const rule of HUMANIZED_DIAGNOSIS_RULES) {
    if (rule.pattern.test(trimmed)) {
      return rule.zh;
    }
  }

  const hadRawTag = /^\[(?:Gate|PageError|ConsoleError|Validation|Build)\]\s*/i.test(trimmed);
  const body = hadRawTag
    ? trimmed.replace(/^\[(?:Gate|PageError|ConsoleError|Validation|Build)\]\s*/i, "").trim()
    : trimmed;
  if (!body) return GENERIC_GATE_FALLBACK_ZH;

  if (!hadRawTag && !containsRawCodeOrEnglishWall(body)) {
    return body;
  }

  // If a protocol helper prefixed a clean Chinese explanation before a raw English tail
  // (e.g. "场景缺少真实日照投射阴影（SHADOWLESS_SUNLIT_WORLD）：..."), keep the clean Chinese prefix.
  if (!hadRawTag) {
    const colonIdx = body.indexOf("：");
    if (colonIdx >= 4) {
      const prefix = body
        .slice(0, colonIdx)
        .replace(/（[A-Z0-9_.\s/-]+）/g, "")
        .replace(/\([A-Z0-9_.\s/-]+\)/g, "")
        .trim();
      if (countMatches(prefix, /[\u4e00-\u9fff]/g) >= 4 && !containsRawCodeOrEnglishWall(prefix)) {
        return /[。！？.!?]$/.test(prefix) ? prefix : `${prefix}。`;
      }
    }
  }

  return GENERIC_GATE_FALLBACK_ZH;
}

/**
 * Produces a deduplicated list of creator-friendly Chinese bullets for a failed playtest
 * or validation diagnosis without leaking raw English gate walls or duplicating logs.
 */
export function buildFriendlyDiagnosisItems(diagnosis: FailedPlaytestDiagnosis): string[] {
  const sources =
    diagnosis.itemsZh.length > 0
      ? diagnosis.itemsZh
      : [...diagnosis.rawReasons, ...diagnosis.pageErrors, ...diagnosis.consoleErrors];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of sources) {
    const friendly = humanizeDiagnosisItemZh(raw);
    if (!friendly || seen.has(friendly)) continue;
    seen.add(friendly);
    result.push(friendly);
    if (result.length >= 6) break;
  }

  if (result.length === 0) {
    if (diagnosis.stage === "build") {
      return ["代码构建未通过语法或依赖检查。"];
    }
    if (diagnosis.stage === "validation") {
      return [GENERIC_GATE_FALLBACK_ZH];
    }
    return ["这一版暂未通过自动试玩验收，可点击下方按钮让 AI 自动修复。"];
  }

  return result;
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
