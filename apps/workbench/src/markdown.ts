/**
 * Zero-dependency, pure-DOM safe Markdown renderer and browser-safe local-path sanitizer
 * for Press Make Workbench chat prose and streaming output.
 *
 * Defense-in-depth goals:
 * - Never assign `innerHTML`.
 * - Only activate safe `http://` / `https://` links via the host callback.
 * - Strip/neutralize `file:` URLs, POSIX local/staging paths, Windows drive/UNC paths,
 *   URL-encoded local paths, and truncated local-path tails in assistant/system display text.
 * - Hold incomplete Markdown links and potential local-path prefixes during streaming so
 *   no local path ever flashes on even a single DOM macrotask frame.
 * - Preserve valid `http(s)://` URLs, project-relative references, and ordinary prose intact.
 */

const SAFE_EXTERNAL_URL_RE = /https?:\/\/(?:\[[^\s()[\]'"<>]*\]|[^\s()[\]'"`<>，。；：！？、）]|\([^\s()<>]*\))+/gi;
const EXTERNAL_URL_AT_CURSOR_RE = new RegExp(SAFE_EXTERNAL_URL_RE.source, "iy");

const POSIX_LOCAL_ROOTS = [
  "Users",
  "home",
  "private",
  "var/folders",
  "var/tmp",
  "tmp",
  "Applications",
  "Library",
  "System",
  "Volumes",
  "opt",
  "etc",
  "mnt",
  "root",
  "usr",
  "proc",
  "dev",
] as const;

const POSIX_LOCAL_ROOT_PREFIX_RE = new RegExp(
  `^(?:\\/(?:${POSIX_LOCAL_ROOTS.join("|")})(?:\\/|$|…|\\.\\.\\.)|~\\/|\\$HOME\\/)`,
  "i",
);

const WIN_ENV_ROOT_RE = /^%(?:USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP)%(?:[/\\]|$|…|\.\.\.)/i;

const STAGING_NAME = /(?:\.pressmake-runtime(?:[/\\]|$|…|\.\.\.)|\.pressmake[/\\](?:cas[/\\])?stag\w*(?:[/\\]|$|…|\.\.\.)|(?:pressmake|candidate)-staging(?:[/\\]|$|…|\.\.\.)|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[\w.-]*|\.pressmake$|(?:\.pressmake(?:-r[\w-]*)?|(?:pressmake|candidate)-stag\w*)(?:…|\.\.\.))/i;
const STAGING_PREFIX_RE = new RegExp(`^${STAGING_NAME.source}`, "i");
const STAGING_ROOT_RE = new RegExp(`(?:^|[/\\\\=:])${STAGING_NAME.source}`, "i");

const MARKDOWN_LINK_OPEN_RE = /\[([^\r\n[\]]+)\]\(/g;

const PATH_CANDIDATE_TOKEN_RE = /[^\s\0"'`*()[\]<>=，。；：！？、）\u2e80-\u9fff]+/g;
const PATH_TOKEN_STOP_RE = /[\s\0*)'"\]`<>,;!?，。；：！？、）]/;
const HARD_LINE_STOP_RE = /[\r\n\0*'"`()[\]<>,;!?，。；：！？（）【】《》、]/;
const ROOT_BOUNDARY_WITH_CJK_RE = /[\s*(`"'[<=,:;：，。、！？（）【】《》\u2e80-\u9fff]/;
const ROOT_BOUNDARY_NO_CJK_RE = /[\s*(`"'[<=,:;：，。、！？（）【】《》]/;
const PARENTHETICAL_PATH_SUFFIX_RE = /\([^\r\n()]*\)(?=[/\\.]|[ \t]+[/\\])/y;
const BRACKETED_LINK_TARGET_PART_RE = /\[[^\r\n[\]]*\](?!\()/y;
const STREAM_PATH_DELIMITER_RE = /[\0*"`\[\]<>;!?，。；：！？、）]/;

const QUICK_LOCAL_PATH_HINT_RE =
  /file:|%|[/\\]|\.pressmake|candidate-stag|pressmake-stag|pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills/i;

const STREAM_STARTER_KEYWORDS = [
  "file:",
  "file%3a",
  ".pressmake-runtime",
  ".pressmake/staging",
  ".pressmake/cas/staging",
  ".pressmake\\staging",
  ".pressmake\\cas\\staging",
  "candidate-staging",
  "pressmake-staging",
  "pressmake-enhance-",
  "pm-inturn-pt-cache-",
  "pressmake-acp-",
  "pressmake-skills-",
  "$home/",
  "%userprofile%",
  "%localappdata%",
  "%appdata%",
  "%temp%",
  "%tmp%",
] as const;

const POSIX_ROOT_KEYWORDS_LOWER = POSIX_LOCAL_ROOTS.map((root) => `/${root.toLowerCase()}`);

const ENGLISH_PROSE_STOP_WORDS_RE =
  /^(?:and|or|but|so|then|for|the|is|are|was|were|to|in|on|at|with|from|by|of|as|vs|if|when|while|that|this|these|those|has|have|had|can|will|now|still|also|already)\b/i;

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/(?:%[\da-f]{2})+/gi, (escapes) => {
      try {
        return decodeURIComponent(escapes);
      } catch {
        return escapes.replace(/%([0-7][\da-f])/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
  }
}

function decodePathToken(raw: string): string {
  return safeDecodeUriComponent(safeDecodeUriComponent(raw));
}

function readMarkdownLinkTarget(text: string, start: number): {
  target: string;
  end: number;
  closed: boolean;
} {
  let depth = 0;
  let i = start;
  while (text[i] === " " || text[i] === "\t") i++;
  const contentStart = i;
  const hasAngleTarget = text[i] === "<";
  let angle = hasAngleTarget;
  let angleEnd = -1;
  let titleStart = -1;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") break;
    if (ch === "[") {
      // Brackets occur in IPv6 hosts, query strings, and filenames.
      // A new Markdown link ends a malformed destination.
      BRACKETED_LINK_TARGET_PART_RE.lastIndex = i;
      if (!BRACKETED_LINK_TARGET_PART_RE.test(text)) break;
      i = BRACKETED_LINK_TARGET_PART_RE.lastIndex - 1;
      continue;
    }
    if (angle) {
      if (ch === ">") {
        angle = false;
        angleEnd = i;
      }
      continue;
    }
    if (depth === 0 && (ch === '"' || ch === "'") && /[ \t]/.test(text[i - 1] ?? "")) {
      let end = i + 1;
      while (end < text.length && text[end] !== ch && !/[\r\n]/.test(text[end]!)) end++;
      if (text[end] === ch) {
        titleStart = i;
        i = end + 1;
        while (text[i] === " " || text[i] === "\t") i++;
        if (text[i] === ")") break;
        i = end;
        titleStart = -1;
      } else {
        i = end;
        break;
      }
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") {
      if (depth === 0) break;
      depth--;
    }
  }
  const closed = text[i] === ")" && !angle && depth === 0;
  const target = angleEnd >= 0
    ? text.slice(contentStart + 1, angleEnd)
    : text.slice(contentStart + Number(hasAngleTarget), titleStart >= 0 ? titleStart : i).trimEnd();
  return { target, end: i + Number(closed), closed };
}

function isAbsoluteOrStagingLocalTarget(raw: string): boolean {
  return isLocalTarget(decodePathToken(raw.trim()));
}

function isLocalTarget(text: string): boolean {
  if (/^https?:\/\/|^\u0000/i.test(text)) return false;
  if (/^file:|^\\\\[^\s\\]|^\/\/[^/\s]|^\/?[A-Za-z]:[/\\]/i.test(text)) return true;
  if (POSIX_LOCAL_ROOT_PREFIX_RE.test(text) || WIN_ENV_ROOT_RE.test(text)) return true;
  if (/^\/[^/\s]+\/|^\/[^/\s]+(?:…|\.\.\.)$/.test(text)) return true;
  return STAGING_ROOT_RE.test(text);
}

function hasFileExtensionAtEnd(segment: string): boolean {
  const lastSep = Math.max(segment.lastIndexOf("/"), segment.lastIndexOf("\\"));
  const tail = lastSep >= 0 ? segment.slice(lastSep + 1) : segment;
  return /\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/i.test(tail.slice(-48));
}

/**
 * Scans a bare filesystem path starting at `start` (allowing spaces inside macOS/Windows
 * folder names like `/Users/alice/Library/Application Support/Press Make/foo.ts` or
 * `C:\Program Files (x86)\Press Make\src\main.ts`, and CJK folder names followed by `/`)
 * without consuming trailing natural prose.
 */
function scanBareFilesystemPathEnd(text: string, start: number, sep: "/" | "\\"): number {
  let pos = /^\\\\[?.]\\/.test(text.slice(start, start + 4)) ? start + 4 : start;
  const len = text.length;

  const advanceNonSpaceSegment = () => {
    let checkedCjkSegmentUntil = pos;
    while (pos < len) {
      const ch = text[pos]!;
      if (ch === "'" && /[\w\u2e80-\u9fff]/.test(text[pos - 1] ?? "") &&
          /[\w\u2e80-\u9fff]/.test(text[pos + 1] ?? "")) {
        pos++;
        continue;
      }
      if (ch === "(") {
        PARENTHETICAL_PATH_SUFFIX_RE.lastIndex = pos;
        if (PARENTHETICAL_PATH_SUFFIX_RE.test(text)) {
          pos = PARENTHETICAL_PATH_SUFFIX_RE.lastIndex;
          continue;
        }
      }
      if (PATH_TOKEN_STOP_RE.test(ch) || HARD_LINE_STOP_RE.test(ch)) break;
      if (pos >= checkedCjkSegmentUntil && /[\u4e00-\u9fff]/.test(ch) &&
          hasFileExtensionAtEnd(text.slice(Math.max(start, pos - 48), pos))) {
        let probe = pos + 1;
        while (probe < len && !PATH_TOKEN_STOP_RE.test(text[probe]!) && !HARD_LINE_STOP_RE.test(text[probe]!)) {
          if (text[probe] === "/" || text[probe] === "\\") break;
          probe++;
        }
        if (text[probe] !== "/" && text[probe] !== "\\") break;
        checkedCjkSegmentUntil = probe;
      }
      pos += 1;
    }
  };

  advanceNonSpaceSegment();

  while (pos < len && /[ \t\u00a0,]/.test(text[pos]!)) {
    const afterExtension = hasFileExtensionAtEnd(text.slice(Math.max(start, pos - 48), pos));
    const afterSpace = text.slice(pos + 1);
    if (
      /^(?:\/|\\|file:|https?:\/\/|[A-Za-z]:[/\\]|(?:and|or|to|from|with|in|on|at|vs)\s+(?:\/|\\|file:|https?:\/\/|[A-Za-z]:[/\\]))/i.test(
        afterSpace,
      )
    ) {
      break;
    }
    let probe = pos + 1;
    let continuation = -1;
    while (probe < len) {
      const ch = text[probe]!;
      if (ch === "(") {
        PARENTHETICAL_PATH_SUFFIX_RE.lastIndex = probe;
        if (PARENTHETICAL_PATH_SUFFIX_RE.test(text)) {
          probe = PARENTHETICAL_PATH_SUFFIX_RE.lastIndex;
          if (text[probe] === ".") {
            continuation = probe;
            break;
          }
          continue;
        }
      }
      if (HARD_LINE_STOP_RE.test(ch) || ch === "\0") break;
      if (ch === sep || (sep === "\\" && ch === "/")) {
        if (/[\s:]/.test(text[probe - 1] ?? "")) break;
        continuation = probe + 1;
        break;
      }
      probe += 1;
    }
    if (continuation < 0) {
      // Bare filenames with spaces (e.g. `My Track.ts`) or truncated folder tails (`Application Supp...`).
      if (afterExtension || text[pos] === ",") break;
      const filenameTail = /^(?:[ \t\u00a0]+[\w\u2e80-\u9fff-]+)+\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?(?=$|[\s.,;:!?)，。；：！？）\u4e00-\u9fff])/.exec(text.slice(pos));
      if (filenameTail) {
        pos += filenameTail[0].length;
        break;
      }
      const folderTail = /^(?:[ \t\u00a0]+[\w.\u2e80-\u9fff…-]+)+(?=$|[\r\n\0)'"`\]<>.,;!?，。；：！？、）])/.exec(text.slice(pos));
      if (folderTail && !ENGLISH_PROSE_STOP_WORDS_RE.test(afterSpace)) {
        pos += folderTail[0].length;
      }
      break;
    }
    pos = continuation;
    advanceNonSpaceSegment();
  }

  // Trim trailing sentence punctuation while keeping `...` / `…` truncation markers attached to stripped paths.
  while (pos > start && /[.,;:!?]/.test(text[pos - 1]!)) {
    if (text.slice(Math.max(start, pos - 3), pos) === "...") break;
    if (/[/\\][a-z]:$/i.test(text.slice(Math.max(start, pos - 3), pos))) break;
    pos -= 1;
  }
  return pos;
}

function applyReplacements(
  text: string,
  replacements: Array<{ start: number; end: number; value: string }>,
): string {
  if (replacements.length === 0) return text;
  replacements.sort((a, b) => a.start - b.start || b.end - a.end);
  let rebuilt = "";
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start < cursor) continue;
    rebuilt += text.slice(cursor, rep.start) + rep.value;
    cursor = rep.end;
  }
  rebuilt += text.slice(cursor);
  return rebuilt;
}

function cleanupResidualPunctuation(raw: string, preserveEdgeWhitespace: boolean): string {
  let out = raw;
  out = out.replace(/\([,;:、，；：\s]*\)/g, "");
  out = out.replace(/（[,;:、，；：\s]*）/g, "");
  out = out.replace(/\[\s*\]/g, "");
  out = out.replace(/(?<!`)`[ \t]*`(?!`)/g, "");
  out = out.replace(/\*\*([^\r\n*]*)\*\*/g, (_full, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `**${trimmed}**` : "";
  });
  const lines = out.split("\n").map((line, idx, arr) => {
    const isLastLine = idx === arr.length - 1;
    let cleaned = line
      .replace(/(\S)[ \t]{2,}/g, "$1 ")
      .replace(/(?<![ \t])[ \t]+([,.;:!?，。；：！？、）])/g, "$1")
      .replace(/([（(])[ \t]+/g, "$1")
      .replace(/(?<![ \t])[ \t]+([）)])/g, "$1")
      .replace(/(?<![,;、，；])[,;、，；]+[ \t]*([。！？.!?])/g, "$1")
      .replace(/([：:])[ \t]*[,;、，；]*([。！？.!?])/g, "$2")
      .replace(/^\s*[-*•]\s*$/g, "")
      .replace(/^\s*\d+[.)]\s*$/g, "");
    if (!preserveEdgeWhitespace || !isLastLine) {
      cleaned = cleaned.trimEnd();
    }
    return cleaned;
  });
  out = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  if (!preserveEdgeWhitespace) {
    out = out.trim();
  }
  return out;
}

/**
 * Browser-safe defense-in-depth local-path sanitizer for Workbench Markdown & stream display.
 * Strips/neutralizes `file:` URLs, POSIX local/staging paths, Windows drive/UNC paths,
 * URL-encoded local paths, and truncated local-path tails while preserving valid `http(s)://`
 * links, project-relative source references, and ordinary prose.
 */
export function sanitizeLocalPathsForDisplay(
  rawText: string,
  options?: { preserveEdgeWhitespace?: boolean },
): string {
  if (!rawText) return rawText;
  if (!QUICK_LOCAL_PATH_HINT_RE.test(rawText)) {
    return rawText;
  }

  // Protect external URLs and clean Markdown destinations before scanning bare paths.
  // NUL cannot occur in a URL. Reserve it for placeholders created in this pass.
  const externalUrls: string[] = [];
  let out = rawText.replaceAll("\u0000", "\ufffd").replace(SAFE_EXTERNAL_URL_RE, (url) => {
    if (!isSafeExternalUrl(url)) return url;
    const idx = externalUrls.push(url) - 1;
    return `\u0000PMURL${idx}\u0000`;
  });
  {
    const openings = new RegExp(MARKDOWN_LINK_OPEN_RE);
    const replacements: Array<{ start: number; end: number; value: string }> = [];
    for (let match = openings.exec(out); match; match = openings.exec(out)) {
      const label = match[1]!;
      const targetStart = openings.lastIndex;
      const { target, end, closed } = readMarkdownLinkTarget(out, targetStart);
      const local = isAbsoluteOrStagingLocalTarget(target);
      const safeLabel = sanitizeLocalPathsForDisplay(label).trim();
      if (local || (closed && safeLabel !== label.trim())) {
        replacements.push({
          start: match.index,
          end,
          value: local ? safeLabel : safeLabel ? `[${safeLabel}](${out.slice(targetStart, end)}` : target,
        });
      }
      openings.lastIndex = end;
    }
    out = applyReplacements(out, replacements);
  }

  // Decode local path tokens only. URLs and ordinary percent-encoded text stay intact.
  if (out.includes("%")) {
    out = out.replace(PATH_CANDIDATE_TOKEN_RE, (token) => {
      if (!/%[a-f\d]{2}/i.test(token)) return token;
      if (isLocalTarget(token)) return token;
      const decoded = decodePathToken(token);
      const placeholderPath = decoded.includes("\\") ? "C:\\redacted" : "file:/redacted";
      if (isLocalTarget(decoded)) return placeholderPath;
      const colon = token.indexOf(":");
      if (colon >= 0 && isLocalTarget(decodePathToken(token.slice(colon + 1)))) {
        return token.slice(0, colon + 1) + placeholderPath;
      }
      return token;
    });
  }

  // An explicit pair of delimiters also covers filenames containing spaces.
  out = out.replace(/<([^<>\r\n]*)>/g, (full, target: string) =>
    isAbsoluteOrStagingLocalTarget(target) ? "" : full,
  );
  out = out.replace(/(["'`])([^"'`\r\n]*)\1/g, (full, _quote: string, target: string) =>
    isAbsoluteOrStagingLocalTarget(target) ? "" : full,
  );
  out = out.replace(/(?:<|["'`])([^<>"'`\r\n]*)$/gm, (full, target: string) =>
    isAbsoluteOrStagingLocalTarget(target) ? "" : full,
  );

  // Strip file URL prefixes even when the URL is cut off at its scheme.
  {
    const fileMatches: Array<{ start: number; end: number; value: string }> = [];
    const fileRe = /(?<![\w.-])file:(?=\S|$)/gim;
    for (let match = fileRe.exec(out); match; match = fileRe.exec(out)) {
      const start = match.index;
      const sep = /^file:\/*(?:[a-z]:)?\\/i.test(out.slice(start, start + 12)) ? "\\" : "/";
      const end = Math.max(fileRe.lastIndex, scanBareFilesystemPathEnd(out, start, sep));
      fileMatches.push({ start, end, value: "" });
      fileRe.lastIndex = end;
    }
    out = applyReplacements(out, fileMatches);
  }

  // 7. Strip bare Windows UNC paths (`\\server\share\...` or `//server/share/...`).
  {
    const uncMatches: Array<{ start: number; end: number; value: string }> = [];
    const uncRe = /(?:\\\\[?.]\\|(?:\\\\|\/\/)(?=[^\s\\/'`"()[\]<>,;!?，。；：！？、）]))/g;
    let m: RegExpExecArray | null;
    while ((m = uncRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      const sep: "/" | "\\" = out[start] === "\\" ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      uncMatches.push({ start, end, value: "" });
      uncRe.lastIndex = end;
    }
    out = applyReplacements(out, uncMatches);
  }

  // 8. Strip bare Windows drive paths (`C:\...`, `D:/...`) and Windows env-var paths (`%LOCALAPPDATA%\...`).
  {
    const winMatches: Array<{ start: number; end: number; value: string }> = [];
    const winRe = /[A-Za-z]:[/\\]|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP)%(?:[/\\]|$|…|\.\.\.)/gi;
    let m: RegExpExecArray | null;
    while ((m = winRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      const matched = m[0];
      const sep: "/" | "\\" = matched.includes("\\") ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      winMatches.push({ start, end, value: "" });
      winRe.lastIndex = end;
    }
    out = applyReplacements(out, winMatches);
  }

  // 9. Strip bare POSIX local absolute paths (known roots even after CJK; generic `/seg/seg` after non-CJK boundaries).
  {
    const posixMatches: Array<{ start: number; end: number; value: string }> = [];
    const knownPosixRe = new RegExp(
      `(?:\\/(?:${POSIX_LOCAL_ROOTS.join("|")})(?=\\/|…|\\.\\.\\.|$|[\\s)'"\\]\`<>,;:!?，。；：！？、）])|~\\/|\\$HOME\\/)`,
      "gi",
    );
    let m: RegExpExecArray | null;
    while ((m = knownPosixRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      const end = scanBareFilesystemPathEnd(out, start, "/");
      posixMatches.push({ start, end, value: "" });
      knownPosixRe.lastIndex = end;
    }
    const genericPosixRe = /\/(?=[\w.\u2e80-\u9fff-]+(?:\/|…|\.\.\.))/g;
    while ((m = genericPosixRe.exec(out)) !== null) {
      const start = m.index;
      const previous = out[start - 1] ?? "";
      const adjacentToCjk = /[\u2e80-\u9fff]/.test(previous);
      if (start > 0 && !adjacentToCjk && !ROOT_BOUNDARY_NO_CJK_RE.test(previous)) continue;
      const end = scanBareFilesystemPathEnd(out, start, "/");
      genericPosixRe.lastIndex = end;
      if (adjacentToCjk && !hasFileExtensionAtEnd(out.slice(Math.max(start, end - 48), end))) continue;
      posixMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, posixMatches);
  }

  // 10. Strip bare relative staging paths (`.pressmake-runtime/...`, `.pressmake/staging/...`, `candidate-staging/...`, etc.).
  {
    const stagingMatches: Array<{ start: number; end: number; value: string }> = [];
    const stagingRe = new RegExp(STAGING_NAME.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = stagingRe.exec(out)) !== null) {
      let start = m.index;
      if (out[start - 1] === "/" || out[start - 1] === "\\") {
        while (start > 0 && /[\w./\\-]/.test(out[start - 1]!)) start--;
      }
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      const sep: "/" | "\\" = m[0].includes("\\") ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      stagingMatches.push({ start, end, value: "" });
      stagingRe.lastIndex = end;
    }
    out = applyReplacements(out, stagingMatches);
  }

  // 11. Restore protected safe external http(s) URLs.
  const restoreUrls = (text: string) =>
    text.replace(/\u0000PMURL(\d+)\u0000/g, (_full, idxStr: string) => externalUrls[Number(idxStr)] ?? "");
  const restored = restoreUrls(out);
  if (restored === rawText) return rawText;

  // Preserve whitespace and markup on unaffected lines, including fenced code.
  const originalLines = rawText.split("\n");
  return out.split("\n").map((line, index, lines) => {
    if (restoreUrls(line) === originalLines[index]) return originalLines[index];
    const keepTrailing = index === lines.length - 1 && Boolean(options?.preserveEdgeWhitespace);
    return restoreUrls(cleanupResidualPunctuation(line, keepTrailing));
  }).join("\n");
}

function isKeywordPrefix(lowerToken: string, keywords: readonly string[]): boolean {
  if (!lowerToken) return false;
  for (const kw of keywords) {
    if (kw.startsWith(lowerToken) && lowerToken.length <= kw.length) {
      return true;
    }
  }
  return false;
}

function couldBeIncompleteLocalPathPrefix(tail: string, precededByCjk: boolean): boolean {
  if (!tail) return false;
  const lower = tail.toLowerCase();

  // Single ASCII letter at the very end could start a Windows drive (`C:\`), `file:`, `candidate-staging`, etc.
  if (/^[a-z]$/.test(lower)) return true;
  if (/^[a-z](?::|%3?a?(?:%(?:[25][fc]?)?)?)$/.test(lower)) return true;

  // `file:` / `file%3a` / staging / env var / `$HOME/` prefixes
  if (isKeywordPrefix(lower, STREAM_STARTER_KEYWORDS)) return true;
  if (/^file(?::|%3?a?(?:%(?:[25][fc]?)?)?)$/i.test(lower)) return true;

  // Backslash or tilde starters
  if (tail === "\\" || tail === "~") return true;

  // Percent-encoded local path starters (`%2F`, `%5C`, `%2E`, `%USERPROFILE%`, ...)
  if (/^%(?:[25][fecc]?|[0-9a-f]?|[a-z]+)?$/i.test(lower)) {
    if (
      lower === "%" ||
      lower === "%2" ||
      lower === "%2f" ||
      lower === "%2e" ||
      lower === "%5" ||
      lower === "%5c" ||
      isKeywordPrefix(lower, STREAM_STARTER_KEYWORDS)
    ) {
      return true;
    }
  }

  // Slash starters: `/` alone (even after CJK) or `/prefix-of-known-posix-root` or any `/...` at non-CJK boundary
  if (tail.startsWith("/")) {
    if (tail === "/") return true;
    if (!precededByCjk) return true;
    if (isKeywordPrefix(lower, POSIX_ROOT_KEYWORDS_LOWER)) return true;
    if (POSIX_LOCAL_ROOT_PREFIX_RE.test(tail)) return true;
  }

  // Dot starter for `.pressmake` / `.pressmake-runtime`
  if (tail === "." || tail === "..") return true;

  // Dollar starter for `$HOME/`
  if (tail === "$") return true;

  return false;
}

function isActiveBareLocalPathStart(line: string, index: number): { sep: "/" | "\\" } | null {
  const rawHead = line.slice(index, index + 96);
  const slice = rawHead.includes("%") ? decodePathToken(rawHead) : rawHead;
  if (/^https?:\/\//i.test(slice)) return null;

  if (/^file:(?:$|[^\s])/i.test(slice)) {
    return { sep: slice.includes("\\") ? "\\" : "/" };
  }
  if (slice.startsWith("\\\\")) {
    return { sep: "\\" };
  }
  if (slice.startsWith("//") && !/^\/\/\s/.test(slice)) {
    return { sep: "/" };
  }
  if (/^[A-Za-z]:[/\\]/.test(slice)) {
    return { sep: slice[2] === "\\" ? "\\" : "/" };
  }
  if (WIN_ENV_ROOT_RE.test(slice)) {
    return { sep: slice.includes("/") && !slice.includes("\\") ? "/" : "\\" };
  }
  if (POSIX_LOCAL_ROOT_PREFIX_RE.test(slice)) {
    return { sep: "/" };
  }
  if (/^\/[\w.\u2e80-\u9fff-]|^\.{1,2}[/\\]/.test(slice)) {
    return { sep: "/" };
  }
  if (STAGING_PREFIX_RE.test(slice)) {
    return { sep: slice.includes("\\") ? "\\" : "/" };
  }
  return null;
}

/**
 * Checks whether a bare local path starting at `start` on `line` could still be extended by
 * upcoming stream chunks (for example, right in the middle of a space-containing directory name
 * like `/Users/alice/Library/Application Support` before `/Press Make/...` arrives).
 */
function isBarePathStillOpenAtEndOfLine(line: string, end: number, lastDelimiter: number): boolean {
  if (end >= line.length) return true;
  // A space, CJK character, or dot can continue a filename. English connective
  // words can also belong to it, so hold until an actual delimiter or URL.
  // A partial parenthetical directory suffix (for example, " (x86") is also ambiguous.
  if (end <= lastDelimiter) return false;
  return !/^(?:[^ \t\u00a0.'\u2e80-\u9fff(,]|[ \t]+https?:\/\/)/i.test(line.slice(end));
}

function findSafeStreamHoldIndex(line: string): number {
  const len = line.length;
  const lastAngleClose = line.lastIndexOf(">");
  let lastDelimiter = len - 1;
  while (lastDelimiter >= 0 && !STREAM_PATH_DELIMITER_RE.test(line[lastDelimiter]!)) lastDelimiter--;
  let tailStart = len;
  while (tailStart > 0 && !/[\s*()[\]<>,;!?，。；：！？、）\u2e80-\u9fff]/.test(line[tailStart - 1]!)) tailStart--;
  let i = 0;

  while (i < len) {
    const ch = line[i]!;

    // 1. Complete or partial Markdown link `[...]` / `[...](...)`
    if (ch === "[") {
      const closeBracket = line.indexOf("]", i + 1);
      if (closeBracket < 0) return i;
      if (closeBracket === len - 1) return i;
      if (line[closeBracket + 1] === "(") {
        const target = readMarkdownLinkTarget(line, closeBracket + 2);
        if (!target.closed) return i;
        i = target.end;
        continue;
      }
      // Standalone `[...]` not followed by `(`: keep scanning inside in case a bare local path is inside.
      i += 1;
      continue;
    }

    // 2. Angle-bracket autolink `<...>`
    if (ch === "<") {
      if (i === len - 1) return i;
      const nextCh = line[i + 1]!;
      if (!/[<\s]/.test(nextCh)) {
        if (i < lastAngleClose) {
          i = line.indexOf(">", i + 1) + 1;
          continue;
        }
        const inner = line.slice(i + 1, i + 97);
        if (
          /^https?:\/\//i.test(inner) ||
          isActiveBareLocalPathStart(line, i + 1) !== null ||
          couldBeIncompleteLocalPathPrefix(inner, false)
        ) {
          return i;
        }
      }
      i += 1;
      continue;
    }

    // 3. Backtick or quote wrapping a potential local path
    if (ch === "`" || ch === '"' || (ch === "'" && (i === 0 || ROOT_BOUNDARY_WITH_CJK_RE.test(line[i - 1]!)))) {
      const closeQuote = line.indexOf(ch, i + 1);
      if (closeQuote >= 0) {
        i = closeQuote + 1;
        continue;
      }
      const inner = line.slice(i + 1, i + 97);
      if (
        inner === "" ||
        isActiveBareLocalPathStart(line, i + 1) !== null ||
        couldBeIncompleteLocalPathPrefix(inner, false)
      ) {
        return i;
      }
      i += 1;
      continue;
    }

    // 4. Token-boundary checks: safe external URL, active bare local path, or incomplete local-path prefix
    const atBoundary = i === 0 || ROOT_BOUNDARY_WITH_CJK_RE.test(line[i - 1]!) ||
      (ch === "." && (line[i - 1] === "/" || line[i - 1] === "\\"));
    if (atBoundary) {
      const prevIsCjk = i > 0 && /[\u2e80-\u9fff]/.test(line[i - 1]!);
      const slice = line.slice(i, i + 8);

      // Skip over safe http(s) URLs completely so their `/` path segments are never mistaken for POSIX roots.
      if (/^https?:\/\//i.test(slice)) {
        EXTERNAL_URL_AT_CURSOR_RE.lastIndex = i;
        if (EXTERNAL_URL_AT_CURSOR_RE.test(line)) {
          i = EXTERNAL_URL_AT_CURSOR_RE.lastIndex;
          continue;
        }
      }

      const activePath = isActiveBareLocalPathStart(line, i);
      if (activePath) {
        if (line.slice(i, i + 4) === "\\\\?") return i;
        const end = scanBareFilesystemPathEnd(line, i, activePath.sep);
        if (isBarePathStillOpenAtEndOfLine(line, end, lastDelimiter)) {
          return i;
        }
        i = Math.max(end, i + 1);
        continue;
      }

      // If no whitespace/stop separates `i` from end-of-line, test whether `slice` is a prefix of any local path starter.
      const relativeDot = ch === "." && (line[i - 1] === "/" || line[i - 1] === "\\");
      if (i === tailStart || (relativeDot && len - i < 32)) {
        const tail = line.slice(i);
        const decodedPrefix = decodePathToken(tail).replace(/%(?:[\da-f])?$/i, "");
        if (couldBeIncompleteLocalPathPrefix(tail, prevIsCjk) ||
          (tail.includes("%") && (!decodedPrefix || couldBeIncompleteLocalPathPrefix(decodedPrefix, prevIsCjk)))) {
          return i;
        }
      }
    }

    i += 1;
  }

  return len;
}

/**
 * Projects accumulated live streaming text into display-safe text for the current macrotask frame.
 * Holds any unresolved trailing Markdown link, autolink, quoted local path, active bare local path,
 * or local-path starter prefix until resolved or finalized, guaranteeing zero local-path flashes
 * across arbitrary chunk split boundaries.
 */
export function projectSafeStreamingText(rawAccumulated: string): string {
  if (!rawAccumulated) return "";
  const normalized = rawAccumulated.replace(/\r\n?/g, "\n");
  const lastNewline = normalized.lastIndexOf("\n");
  const lineStart = lastNewline + 1;
  const currentLine = normalized.slice(lineStart);
  const holdOffset = findSafeStreamHoldIndex(currentLine);
  const safePrefix = normalized.slice(0, lineStart + holdOffset);
  if (!safePrefix) return "";
  return sanitizeLocalPathsForDisplay(safePrefix, { preserveEdgeWhitespace: true });
}

function isSafeExternalUrl(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw) || /[\s\0<>]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function appendInlineMarkdown(
  parent: HTMLElement,
  text: string,
  onOpenExternalUrl?: (url: string) => void,
): void {
  const tokenRe = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\r\n[\]]+)\]\(|<(https?:\/\/[^\s<>]+)>/gi;
  let lastIndex = 0;
  for (let match = tokenRe.exec(text); match !== null; match = tokenRe.exec(text)) {
    const [, bold, inlineCode, linkLabel, autolink] = match;
    let href = autolink;
    if (linkLabel !== undefined) {
      const linkTarget = readMarkdownLinkTarget(text, tokenRe.lastIndex);
      tokenRe.lastIndex = linkTarget.end;
      if (!linkTarget.closed || !isSafeExternalUrl(linkTarget.target)) continue;
      href = linkTarget.target;
    }
    if (href && !isSafeExternalUrl(href)) continue;
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    if (bold !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = bold;
      parent.appendChild(strong);
    } else if (inlineCode !== undefined) {
      const code = document.createElement("code");
      code.className = "md-inline-code";
      code.textContent = inlineCode;
      parent.appendChild(code);
    } else if (href) {
      const url = href;
      const label = linkLabel ?? url;
      if (onOpenExternalUrl) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-link";
        btn.textContent = label;
        btn.title = url;
        btn.addEventListener("click", () => onOpenExternalUrl(url));
        parent.appendChild(btn);
      } else {
        parent.appendChild(document.createTextNode(linkLabel === undefined ? url : `${label} (${url})`));
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

export function renderSafeMarkdown(
  container: HTMLElement,
  rawText: string,
  onOpenExternalUrl?: (url: string) => void,
): void {
  container.replaceChildren();
  const sanitized = sanitizeLocalPathsForDisplay(rawText);
  const normalized = sanitized.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return;

  const lines = normalized.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    if (line.trim().startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const joined = codeLines.join("\n");
      if (!joined.trim()) continue;
      const pre = document.createElement("pre");
      pre.className = "md-code-block";
      const code = document.createElement("code");
      code.textContent = joined;
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement("ul");
      ul.className = "md-list";
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        const itemText = lines[i]!.replace(/^\s*[-*•]\s+/, "").trim();
        if (itemText) {
          const li = document.createElement("li");
          appendInlineMarkdown(li, itemText, onOpenExternalUrl);
          ul.appendChild(li);
        }
        i++;
      }
      if (ul.childElementCount > 0) {
        container.appendChild(ul);
      }
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement("ol");
      ol.className = "md-list";
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        const itemText = lines[i]!.replace(/^\s*\d+[.)]\s+/, "").trim();
        if (itemText) {
          const li = document.createElement("li");
          appendInlineMarkdown(li, itemText, onOpenExternalUrl);
          ol.appendChild(li);
        }
        i++;
      }
      if (ol.childElementCount > 0) {
        container.appendChild(ol);
      }
      continue;
    }

    // Heading (### / ## / #)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const headingText = headingMatch[2]!.trim();
      if (headingText) {
        const h = document.createElement("div");
        h.className = "md-heading";
        appendInlineMarkdown(h, headingText, onOpenExternalUrl);
        container.appendChild(h);
      }
      i++;
      continue;
    }

    // Paragraph (join contiguous plain text lines until blank line or block start)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !lines[i]!.trim().startsWith("```") &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!) &&
      !/^#{1,3}\s+/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    const p = document.createElement("p");
    p.className = "md-para";
    for (let idx = 0; idx < paraLines.length; idx++) {
      if (idx > 0) p.appendChild(document.createElement("br"));
      appendInlineMarkdown(p, paraLines[idx]!, onOpenExternalUrl);
    }
    container.appendChild(p);
  }
}
