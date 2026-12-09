import { resolvePromptStart, type PromptStartDecision, type StudioEngineId } from "@pressmake/protocol";

export const MAX_AUTO_PROJECT_TITLE_UTF16 = 48;
export const MAX_MANUAL_PROJECT_NAME_UTF16 = 80;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LINE_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const WHITESPACE_CONTROL_RE = /[\r\n\t\u2028\u2029]+/g;
const CJK_CHAR_CLASS = "\\u3400-\\u9fff\\uf900-\\ufaff";
const F1_BEFORE_CJK_RE = new RegExp(`(?<![A-Za-z0-9_])(F1)([${CJK_CHAR_CLASS}])`, "g");
const CJK_BEFORE_F1_RE = new RegExp(`([${CJK_CHAR_CLASS}])(F1)(?![A-Za-z0-9_])`, "g");
const WORD_F1_RE = /(?<![A-Za-z0-9_])f1(?![A-Za-z0-9_])/gi;

const ZH_EXPLICIT_QUOTED_TITLE_RE =
  /(?:游戏)?(?:名字|名称|标题)?\s*(?:叫做|叫作|叫|名为|命名为|取名为|取名|起名为|起名)\s*[《「『“"【]\s*([^》」』”"】]{1,120}?)\s*[》」』”"】]/u;
const EN_EXPLICIT_QUOTED_TITLE_RE =
  /\b(?:called|named|titled)\s+["“'«]\s*([^"”'»]{1,120}?)\s*["”'»]/i;

const ZH_LEADIN_RE =
  /^(?:(?:你好|嗨|hi|hello)\s*[，,!！:：]?\s*)?(?:请帮我|能不能帮我|可以帮我|麻烦帮我|帮我|请|麻烦|给我|替我|我想让你|我想|我要|想要|打算|准备)\s*/iu;

const ZH_VERB_PATTERNS: readonly RegExp[] = [
  /^(?:制作|开发|生成|创建|打造|设计|构建)\s*(?:一?个|一?款|一?部|一?套)?\s*/u,
  /^(?:做|写|来|搞)\s*(?:一?个|一?款|一?部|一?套)\s*/u,
  /^(?:一个|一款|一部|一套)\s*/u,
];

const EN_LEADIN_RE =
  /^(?:(?:hi|hello)[,!\s]+)?(?:please|can\s+you|could\s+you|help\s+me(?:\s+to)?|i\s+want\s+to|i'd\s+like\s+to|i\s+would\s+like\s+to|let's|lets)\s+/i;

const EN_VERB_PATTERNS: readonly RegExp[] = [
  /^(?:make|create|build|generate|design|develop|craft|write)\s+(?:me\s+)?(?:(?:an|a|the)\b\s*)?/i,
  /^(?:an|a)\b\s+/i,
];

const LEADING_PUNCT_RE = /^[\s:：,，;；\-—·•]+/u;
const TRAILING_EDGE_PUNCT_RE = /[\s,，;；:：。\.]+$/u;

const NEGATED_ENGINE_OR_DIM_RE =
  /(?:不要|不用|不是|别用|别做|无需|不需|不想要|非)\s*(?:做?成?|用)?\s*(?:2d|3d|二维|三维|立体|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)|\b(?:not|no|without|avoid|instead\s+of|rather\s+than|don't\s+use|do\s+not\s+use|never\s+use)\s+(?:a\s+|an\s+|in\s+)?(?:2d|3d|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)\b/giu;

const POSITIVE_ENGINE_OR_DIM_RE =
  /\b(?:godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?|gdscript|phaser|three(?:\.?js)?|webgpu|2d|3d)\b|二维|三维|立体/i;

export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function stripLoneSurrogates(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i]!;
  }
  return out;
}

export function truncateUtf16Safe(value: string, maxUtf16: number): string {
  if (maxUtf16 <= 0) return "";
  if (value.length <= maxUtf16) return value;
  let out = "";
  for (const cp of value) {
    if (out.length + cp.length > maxUtf16) break;
    out += cp;
  }
  // Avoid leaving a dangling zero-width joiner at the cut edge.
  return out.replace(/\u200d+$/g, "").trimEnd();
}

function normalizeDisplayTitleText(raw: string): string {
  let text = stripLoneSurrogates(raw)
    .replace(WHITESPACE_CONTROL_RE, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  text = text.replace(WORD_F1_RE, "F1");
  text = text.replace(CJK_BEFORE_F1_RE, "$1 $2");
  text = text.replace(F1_BEFORE_CJK_RE, "$1 $2");
  return text.replace(/\s+/g, " ").trim();
}

function stripAnchoredCommandPrefixes(input: string): string {
  let text = input.trim().replace(LEADING_PUNCT_RE, "");
  // Step 1: strip outer polite/request lead-ins (at most 2 nested lead-ins, e.g. "请 帮我").
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(ZH_LEADIN_RE, "")
      .replace(EN_LEADIN_RE, "")
      .replace(LEADING_PUNCT_RE, "")
      .trim();
    if (next === text) break;
    text = next;
  }
  // Step 2: strip AT MOST ONE anchored creation verb phrase so words like "写实" are never eaten.
  for (const pattern of ZH_VERB_PATTERNS) {
    const next = text.replace(pattern, "").replace(LEADING_PUNCT_RE, "").trim();
    if (next !== text) return next;
  }
  for (const pattern of EN_VERB_PATTERNS) {
    const next = text.replace(pattern, "").replace(LEADING_PUNCT_RE, "").trim();
    if (next !== text) return next;
  }
  return text;
}

function extractFirstMeaningfulClause(input: string): string {
  const sentences = input
    .split(/[。！？!?；;\n]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const firstSentence = sentences[0] ?? input.trim();
  if (!firstSentence) return "";
  const commaParts = firstSentence
    .split(/[，,]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (commaParts.length > 1) {
    const head = commaParts[0]!;
    if ([...head].length >= 2) return head;
  }
  return firstSentence;
}

function defaultOriginalTitle(locale?: string): string {
  return typeof locale === "string" && /^en/i.test(locale) ? "Original Game" : "原创游戏";
}

/**
 * Pure local display-title derivation for one-sentence Home original creation.
 * Never truncates or alters the creator's original prompt sent to the model.
 */
export function deriveInstantOriginalTitle(
  rawPrompt: string,
  opts?: { locale?: string; maxUtf16?: number },
): string {
  const maxUtf16 = Math.max(1, opts?.maxUtf16 ?? MAX_AUTO_PROJECT_TITLE_UTF16);
  const cleanedRaw = stripLoneSurrogates(rawPrompt)
    .replace(WHITESPACE_CONTROL_RE, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .trim();
  if (!cleanedRaw) return defaultOriginalTitle(opts?.locale);

  const zhExplicit = ZH_EXPLICIT_QUOTED_TITLE_RE.exec(cleanedRaw)?.[1];
  const enExplicit = zhExplicit ? undefined : EN_EXPLICIT_QUOTED_TITLE_RE.exec(cleanedRaw)?.[1];
  const explicitCandidate = zhExplicit ?? enExplicit;
  if (explicitCandidate) {
    const normalizedExplicit = normalizeDisplayTitleText(explicitCandidate);
    if (normalizedExplicit) {
      return truncateUtf16Safe(normalizedExplicit, maxUtf16) || defaultOriginalTitle(opts?.locale);
    }
  }

  const firstClause = extractFirstMeaningfulClause(cleanedRaw);
  let stripped = stripAnchoredCommandPrefixes(firstClause).replace(TRAILING_EDGE_PUNCT_RE, "").trim();
  if (!stripped) {
    const firstSentence = cleanedRaw
      .split(/[\n。！？!?]+/)
      .map((part) => part.trim())
      .find(Boolean) ?? cleanedRaw;
    if (firstSentence !== firstClause) {
      stripped = stripAnchoredCommandPrefixes(firstSentence).replace(TRAILING_EDGE_PUNCT_RE, "").trim();
    }
  }
  const normalized = normalizeDisplayTitleText(stripped);
  if (!normalized) {
    return defaultOriginalTitle(opts?.locale);
  }
  return truncateUtf16Safe(normalized, maxUtf16) || defaultOriginalTitle(opts?.locale);
}

export type ProjectNameValidationError = "empty" | "too_long" | "invalid_chars";

export function validateManualProjectName(
  rawName: string,
): { ok: true; name: string } | { ok: false; code: ProjectNameValidationError } {
  if (typeof rawName !== "string") return { ok: false, code: "empty" };
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return { ok: false, code: "empty" };
  if (trimmed.length > MAX_MANUAL_PROJECT_NAME_UTF16) return { ok: false, code: "too_long" };
  if (LINE_CONTROL_CHARS_RE.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return { ok: false, code: "invalid_chars" };
  }
  return { ok: true, name: trimmed };
}

/**
 * Local authoritative engine/template classifier for Home one-sentence creation.
 * Preserves explicit template remixes and catalog routing while resolving explicit
 * negated engine/dimension cues (e.g. "不要 2D，做 3D 机甲赛车" -> three-3d) without
 * allowing art style preferences to alter dimension.
 */
export function resolveInstantOriginalPromptStart(
  rawPrompt: string,
  preferredEngineId?: StudioEngineId,
): PromptStartDecision {
  const base = resolvePromptStart(rawPrompt, preferredEngineId);
  if (base.skeletonId !== "blank" || preferredEngineId) return base;
  const cleaned = rawPrompt.replace(NEGATED_ENGINE_OR_DIM_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned === rawPrompt.trim()) return base;
  if (!POSITIVE_ENGINE_OR_DIM_RE.test(cleaned)) {
    // Even without a second explicit positive cue, stripping negated cues like "不要 3D，做像素跳跃"
    // or "not 2D, build a racing game" lets resolvePromptStart pick the genuine intended engine.
    const reRouted = resolvePromptStart(cleaned);
    return { ...reRouted, skeletonId: "blank" };
  }
  const reRouted = resolvePromptStart(cleaned);
  return { ...reRouted, skeletonId: "blank" };
}
