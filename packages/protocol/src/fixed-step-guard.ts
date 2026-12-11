export interface FixedStepInterpolationDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: "UNINTERPOLATED_FIXED_STEP_LOOP";
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const FIXED_STEP_LOOP_RE =
  /\bwhile\s*\([^)]*(?:\b(?:accumulator|acc|accumSec|fixedAccum(?:ulator)?)\b[^)]*>=|>=\s*(?:FIXED_DT|FIXED_STEP|STEP|DT|HARBOR_FIXED_DT|dt0)\b)[^)]*\)/;
const RAF_RE = /\brequestAnimationFrame\b/;
const INTERPOLATION_EVIDENCE_RE =
  /\bcreateFixedStepPresentation\b|\blerpPresentation(?:Value|Angle)\b|\.\s*present\s*\(|\b(?:accumulator|acc|accumSec|fixedAccum(?:ulator)?)\s*\/\s*(?:[A-Za-z_$][\w$.()]*|\(\s*1\s*\/\s*\d+(?:\.\d+)?\s*\))/;
const STEP_OR_ACCUM_IDENT_SRC =
  "(?:accumulator|accumSec|accumulated|accum|acc|fixedAccum(?:ulator)?|simAccum|stepAccum|timeAccum|remainder|FIXED_DT|FIXED_STEP|FIXED_TIMESTEP|HARBOR_FIXED_DT|STEP_DT|STEP_SEC|SIM_DT|SIM_STEP|TICK_DT|STEP|DT|fixedDt|fixedStep|fixedTimestep|stepDt|stepSec|simDt|simStep|tickDt|dt0)";
const ALPHA_RATIO_RE = new RegExp(
  `\\b(?:alpha|interp(?:olation)?)\\s*=\\s*[^;\\n]*(?:\\b${STEP_OR_ACCUM_IDENT_SRC}\\b\\s*\\)?\\s*\\/|\\/\\s*\\(?\\s*(?:[\\w$]+\\.)*${STEP_OR_ACCUM_IDENT_SRC}\\b)`,
);
const COMMENT_BLOCK_RE = /\/\*[\s\S]*?\*\//g;
const COMMENT_LINE_RE = /\/\/[^\n]*/g;
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|mjs|mts)$/i;

function stripCommentsPreservingLines(sourceText: string): string {
  return sourceText
    .replace(COMMENT_BLOCK_RE, (block) => block.replace(/[^\n]/g, " "))
    .replace(COMMENT_LINE_RE, (line) => " ".repeat(line.length));
}

function lineNumberAtIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function hasFixedStepInterpolationEvidence(sourceText: string): boolean {
  const stripped = stripCommentsPreservingLines(sourceText);
  return INTERPOLATION_EVIDENCE_RE.test(stripped) || ALPHA_RATIO_RE.test(stripped);
}

export function inspectFixedStepInterpolationSource(
  sourceText: string,
  file = "src/main.ts",
  options?: { readonly severity?: "warning" | "error" },
): FixedStepInterpolationDiagnostic | null {
  const stripped = stripCommentsPreservingLines(sourceText);
  const loopMatch = FIXED_STEP_LOOP_RE.exec(stripped);
  if (!loopMatch || !RAF_RE.test(stripped)) {
    return null;
  }
  if (hasFixedStepInterpolationEvidence(stripped)) {
    return null;
  }
  const line = lineNumberAtIndex(stripped, loopMatch.index);
  return {
    severity: options?.severity ?? "warning",
    code: "UNINTERPOLATED_FIXED_STEP_LOOP",
    file,
    line,
    message:
      `Fixed-step accumulator loop with requestAnimationFrame has no render interpolation; ` +
      `use @pressmake/game-sdk createFixedStepPresentation (capture() per step, reset() on spawn/restart, ` +
      `sample(accumulator, FIXED_DT) once per frame for actor, rivals, camera, and VFX) to prevent 120Hz cadence jitter.`,
  };
}

function normalizeFilesInput(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): Array<[string, string]> {
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  return entries
    .filter(([rel]) => {
      const normalized = rel.replace(/\\/g, "/");
      if (!SOURCE_FILE_RE.test(normalized) || normalized.toLowerCase().endsWith(".d.ts")) return false;
      if (normalized.startsWith(".pressmake/") || normalized.startsWith("node_modules/") || normalized.includes("/node_modules/")) {
        return false;
      }
      return true;
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

export function auditProjectFixedStepInterpolation(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  options?: { readonly severity?: "warning" | "error" },
): FixedStepInterpolationDiagnostic[] {
  const normalized = normalizeFilesInput(files);
  const diagnostics: FixedStepInterpolationDiagnostic[] = [];
  const projectHasInterpolation = normalized.some(([, text]) => hasFixedStepInterpolationEvidence(text));
  const projectHasRaf = normalized.some(([, text]) => RAF_RE.test(stripCommentsPreservingLines(text)));

  for (const [file, text] of normalized) {
    const single = inspectFixedStepInterpolationSource(text, file, options);
    if (single) {
      diagnostics.push(single);
      continue;
    }
    if (!projectHasInterpolation && projectHasRaf) {
      const stripped = stripCommentsPreservingLines(text);
      const loopMatch = FIXED_STEP_LOOP_RE.exec(stripped);
      if (loopMatch) {
        diagnostics.push({
          severity: options?.severity ?? "warning",
          code: "UNINTERPOLATED_FIXED_STEP_LOOP",
          file,
          line: lineNumberAtIndex(stripped, loopMatch.index),
          message:
            `Fixed-step accumulator loop drives a requestAnimationFrame renderer with no project-wide render interpolation; ` +
            `use @pressmake/game-sdk createFixedStepPresentation (capture() per step, reset() on spawn/restart, ` +
            `sample(accumulator, FIXED_DT) once per frame for actor, rivals, camera, and VFX) to prevent 120Hz cadence jitter.`,
        });
      }
    }
  }
  return diagnostics;
}
