import path from "node:path";
import type { LocalCasStore, VerifiedSourceSnapshot } from "@pressmake/core";
export { extractChatHistoryFromSnapshot } from "@pressmake/core";
import type {
  RevisionCodeDiff,
  RevisionDiffLine,
  RevisionFileDiffEntry,
} from "@pressmake/protocol";

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".bmp",
  ".wav",
  ".mp3",
  ".ogg",
  ".m4a",
  ".flac",
  ".glb",
  ".blend",
  ".zip",
  ".wasm",
  ".pck",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

const MAX_DIFF_FILES = 60;
const MAX_DIFF_FILE_BYTES = 256 * 1024;
const MAX_LCS_LINES_PER_SIDE = 900;
const MAX_OUTPUT_LINES_PER_FILE = 360;
const MAX_DIFF_OUTPUT_LINES = 1_200;
const MAX_DIFF_LINE_BYTES = 1_024;
const MAX_DIFF_PAYLOAD_BYTES = 512 * 1024;
const CONTEXT_LINES = 3;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeDiffText(bytes: Buffer | null): string | null {
  if (!bytes) return "";
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

function splitLinesNormalized(text: string): string[] {
  // Include the terminator in equality comparisons so adding it at EOF changes the last line.
  return text.replace(/\r\n/g, "\n").match(/[^\n]*\n|[^\n]+/g) ?? [];
}

type RawOp = {
  kind: "context" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
};

/**
 * Pure TypeScript unified line diff using prefix/suffix trimming + bounded LCS.
 * Falls back cleanly to a bounded block replacement if a single file exceeds
 * `MAX_LCS_LINES_PER_SIDE` so large generated JSON/assets never stall the host.
 */
export function computeUnifiedTextDiff(
  oldText: string,
  newText: string,
  opts?: { maxOutputLines?: number; contextLines?: number },
): {
  addedLines: number;
  removedLines: number;
  truncated: boolean;
  approximate?: boolean;
  lines: RevisionDiffLine[];
} {
  const maxOutputLines = Math.min(opts?.maxOutputLines ?? MAX_OUTPUT_LINES_PER_FILE, MAX_OUTPUT_LINES_PER_FILE);
  const ctxLines = Math.max(0, opts?.contextLines ?? CONTEXT_LINES);
  const oldLines = splitLinesNormalized(oldText);
  const newLines = splitLinesNormalized(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  if (oldMid.length === 0 && newMid.length === 0) {
    return { addedLines: 0, removedLines: 0, truncated: false, lines: [] };
  }

  const ops: RawOp[] = [];
  for (let i = Math.max(0, prefix - ctxLines); i < prefix; i++) {
    ops.push({ kind: "context", text: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  let addedLines = 0;
  let removedLines = 0;
  const approximate = oldMid.length > 0 && newMid.length > 0 &&
    (oldMid.length > MAX_LCS_LINES_PER_SIDE || newMid.length > MAX_LCS_LINES_PER_SIDE);

  if (!approximate && oldMid.length > 0 && newMid.length > 0) {
    const m = oldMid.length;
    const n = newMid.length;
    // Uint32 DP table for LCS length
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      const a = oldMid[i]!;
      for (let j = n - 1; j >= 0; j--) {
        if (a === newMid[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        ops.push({
          kind: "context",
          text: oldMid[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: "del", text: oldMid[i]!, oldLine: prefix + i + 1 });
        removedLines++;
        i++;
      } else {
        ops.push({ kind: "add", text: newMid[j]!, newLine: prefix + j + 1 });
        addedLines++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: oldMid[i]!, oldLine: prefix + i + 1 });
      removedLines++;
      i++;
    }
    while (j < n) {
      ops.push({ kind: "add", text: newMid[j]!, newLine: prefix + j + 1 });
      addedLines++;
      j++;
    }
  } else {
    // Reserve room for both sides when approximating a large replacement window.
    removedLines = oldMid.length;
    addedLines = newMid.length;
    const available = Math.max(0, maxOutputLines - 1);
    const shownOld = Math.min(removedLines, approximate ? Math.floor(available / 2) : available);
    const shownNew = Math.min(addedLines, available - shownOld);
    for (let i = 0; i < shownOld; i++) {
      ops.push({ kind: "del", text: oldMid[i]!, oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < shownNew; j++) {
      ops.push({ kind: "add", text: newMid[j]!, newLine: prefix + j + 1 });
    }
    if (approximate || shownOld < removedLines || shownNew < addedLines) {
      return {
        addedLines,
        removedLines,
        truncated: true,
        ...(approximate ? { approximate: true } : {}),
        lines: maxOutputLines > 0 ? [
          { kind: "hunk", text: `@@ -${prefix + 1},${removedLines} +${prefix + 1},${addedLines} @@` },
          ...ops.filter((op) => op.kind !== "context").map(formatDiffLine),
        ] : [],
      };
    }
  }

  for (let k = 0; k < Math.min(suffix, ctxLines); k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    ops.push({
      kind: "context",
      text: oldLines[oldIdx]!,
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  // Group into compact unified hunks with `ctxLines` surrounding changes
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind !== "context") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) {
    return { addedLines: 0, removedLines: 0, truncated: false, lines: [] };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctxLines);
    const end = Math.min(ops.length - 1, idx + ctxLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: RevisionDiffLine[] = [];
  let truncated = false;

  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const firstOld = slice.find((op) => op.oldLine !== undefined)?.oldLine ?? prefix;
    const firstNew = slice.find((op) => op.newLine !== undefined)?.newLine ?? prefix;
    const oldCount = slice.filter((op) => op.kind !== "add").length;
    const newCount = slice.filter((op) => op.kind !== "del").length;

    if (out.length >= maxOutputLines) {
      truncated = true;
      break;
    }
    out.push({
      kind: "hunk",
      text: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
    });

    for (const op of slice) {
      if (out.length >= maxOutputLines) {
        truncated = true;
        break;
      }
      const line = formatDiffLine(op);
      if (line.text.length < op.text.length - Number(!line.noNewlineAtEnd)) truncated = true;
      out.push(line);
    }
  }

  return { addedLines, removedLines, truncated, lines: out };
}

function formatDiffLine(op: RawOp): RevisionDiffLine {
  const terminated = op.text.endsWith("\n");
  const text = terminated ? op.text.slice(0, -1) : op.text;
  const encoded = Buffer.from(text);
  let end = MAX_DIFF_LINE_BYTES - Buffer.byteLength("…");
  while (encoded[end] !== undefined && (encoded[end]! & 0xc0) === 0x80) end--;
  return {
    ...op,
    text: encoded.length > MAX_DIFF_LINE_BYTES ? `${encoded.subarray(0, end).toString("utf8")}…` : text,
    ...(!terminated ? { noNewlineAtEnd: true } : {}),
  };
}

/**
 * Computes a deterministic, zero-conflict file-level and line-level code diff directly from
 * Press Make's immutable sealed CAS source snapshots (`baseSourceRev` -> `targetSourceRev`).
 */
export async function computeRevisionFileDiff(
  store: LocalCasStore,
  baseSourceRev: string | null,
  targetSourceRev: string,
): Promise<RevisionCodeDiff> {
  const target = store.openSourceSnapshot(targetSourceRev);
  const base = baseSourceRev === targetSourceRev ? target :
    baseSourceRev ? store.openSourceSnapshot(baseSourceRev) : null;
  const [before, after] = await Promise.all([base, target]);
  return diffSourceSnapshots(before, after);
}

export async function diffSourceSnapshots(
  base: VerifiedSourceSnapshot | null,
  target: VerifiedSourceSnapshot,
): Promise<RevisionCodeDiff> {
  const baseByPath = new Map((base?.files ?? []).map((f) => [f.path, f]));
  const targetByPath = new Map(target.files.map((f) => [f.path, f]));
  const allPaths = [...new Set([...baseByPath.keys(), ...targetByPath.keys()])].sort();

  const changedPaths: Array<{
    path: string;
    status: "added" | "modified" | "deleted";
    oldBytes: number;
    newBytes: number;
  }> = [];

  for (const relPath of allPaths) {
    const oldEnt = baseByPath.get(relPath);
    const newEnt = targetByPath.get(relPath);
    if (oldEnt && newEnt) {
      if (oldEnt.sha256Hex === newEnt.sha256Hex && oldEnt.bytes === newEnt.bytes) {
        continue;
      }
      changedPaths.push({
        path: relPath,
        status: "modified",
        oldBytes: oldEnt.bytes,
        newBytes: newEnt.bytes,
      });
    } else if (!oldEnt && newEnt) {
      changedPaths.push({
        path: relPath,
        status: "added",
        oldBytes: 0,
        newBytes: newEnt.bytes,
      });
    } else if (oldEnt && !newEnt) {
      changedPaths.push({
        path: relPath,
        status: "deleted",
        oldBytes: oldEnt.bytes,
        newBytes: 0,
      });
    }
  }

  const result: RevisionCodeDiff = {
    filesChanged: changedPaths.length,
    totalAdded: 0,
    totalRemoved: 0,
    truncatedFiles: changedPaths.length > MAX_DIFF_FILES,
    files: [],
  };
  // Reserve the envelope and use the UTF-8 JSON size, including escaped text and separators.
  let remainingBytes = MAX_DIFF_PAYLOAD_BYTES - jsonBytes({
    ...result, totalAdded: Number.MAX_SAFE_INTEGER, totalRemoved: Number.MAX_SAFE_INTEGER, truncatedFiles: false,
  });
  let remainingLines = MAX_DIFF_OUTPUT_LINES;
  for (const item of changedPaths.slice(0, MAX_DIFF_FILES)) {
    const file: RevisionFileDiffEntry = {
      ...item,
      addedLines: 0,
      removedLines: 0,
      isBinary: BINARY_EXTS.has(path.posix.extname(item.path).toLowerCase()),
      truncated: item.oldBytes > MAX_DIFF_FILE_BYTES || item.newBytes > MAX_DIFF_FILE_BYTES,
      lines: [],
    };
    let lines: RevisionDiffLine[] = [];
    if (!file.isBinary && !file.truncated) {
      const [oldBytes, newBytes] = await Promise.all([
        item.status === "added" ? null : base!.readFile(item.path, MAX_DIFF_FILE_BYTES),
        item.status === "deleted" ? null : target.readFile(item.path, MAX_DIFF_FILE_BYTES),
      ]);
      const oldText = decodeDiffText(oldBytes);
      const newText = decodeDiffText(newBytes);
      file.isBinary = oldText === null || newText === null;
      if (oldText !== null && newText !== null) {
        const { lines: diffLines, ...stats } = computeUnifiedTextDiff(oldText, newText);
        Object.assign(file, stats);
        lines = diffLines;
      }
    }

    const fileBytes = jsonBytes({ ...file, isBinary: false, truncated: false }) + Number(result.files.length > 0);
    if (fileBytes > remainingBytes) {
      result.truncatedFiles = true;
      break;
    }
    remainingBytes -= fileBytes;
    for (const line of lines) {
      const lineBytes = jsonBytes(line) + Number(file.lines.length > 0);
      if (remainingLines === 0 || lineBytes > remainingBytes) {
        file.truncated = true;
        break;
      }
      file.lines.push(line);
      remainingBytes -= lineBytes;
      remainingLines--;
    }
    result.files.push(file);
    result.totalAdded += file.addedLines;
    result.totalRemoved += file.removedLines;
  }
  return result;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

