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

const SAFE_EXTERNAL_URL_RE = /https?:\/\/(?:[^\s()'"\]`<>，。；：！？、）]|\([^\s()<>]*\))+/gi;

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

const STAGING_ROOT_RE =
  /(?:^|[/\\=:])(?:\.pressmake-runtime(?:[/\\]|$|…|\.\.\.)|\.pressmake[/\\](?:cas[/\\])?staging(?:[/\\]|$|…|\.\.\.)|(?:pressmake|candidate)-staging(?:[/\\]|$|…|\.\.\.)|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[\w.-]*)/i;

const TRUNCATED_STAGING_TARGET_RE =
  /(?:^|[/\\=:])(?:\.pressmake-runtime(?:[/\\].*)?|\.pressmake(?:[/\\](?:cas[/\\])?stag\w*(?:[/\\].*)?)?|(?:pressmake|candidate)-staging(?:[/\\].*)?|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[\w.-]*(?:[/\\].*)?)(?:…|\.\.\.)?$/i;

const MARKDOWN_LINK_RE =
  /\[([^\r\n\]]+)\]\([ \t]*(?:<([^>\r\n]+)>|((?:[^\r\n()]|\([^\r\n()]*\))+?))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/g;

const PATH_CANDIDATE_TOKEN_RE = /[^\s"'`*()[\]<>=，。；：！？、）\u2e80-\u9fff]+/g;
const PATH_TOKEN_STOP_RE = /[\s\0*)'"\]`<>,;!?，。；：！？、）]/;
const HARD_LINE_STOP_RE = /[\r\n\0*'"`()[\]<>,;!?，。；：！？（）【】《》、]/;
const ROOT_BOUNDARY_WITH_CJK_RE = /[\s*(`"'[<=,:;：，。、！？（）【】《》\u2e80-\u9fff]/;
const ROOT_BOUNDARY_NO_CJK_RE = /[\s*(`"'[<=,:;：，。、！？（）【】《》]/;

const QUICK_LOCAL_PATH_HINT_RE =
  /file:|%2f|%5c|%3a|%2e|[/\\]|~\/|\$HOME\/|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP)%|\.pressmake|candidate-staging|pressmake-staging|pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills/i;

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

function isPrecededByUriScheme(text: string, slashIndex: number): boolean {
  if (slashIndex >= 1 && text[slashIndex - 1] === ":" && text[slashIndex + 1] === "/") {
    return /[A-Za-z][\w+.-]*:$/.test(text.slice(0, slashIndex));
  }
  if (slashIndex >= 2 && text[slashIndex - 1] === "/" && text[slashIndex - 2] === ":") {
    return /[A-Za-z][\w+.-]*:$/.test(text.slice(0, slashIndex - 1));
  }
  return false;
}

function isAbsoluteOrStagingLocalTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^\u0000PMURL\d+\u0000$/.test(trimmed)) return false;
  const decoded = safeDecodeUriComponent(safeDecodeUriComponent(trimmed));
  if (/^file:/i.test(decoded)) return true;
  if (/^\\\\[^\s\\]/.test(decoded)) return true;
  if (/^\/\/[^/\s]+\//.test(decoded)) return true;
  if (/^\/?[A-Za-z]:[/\\]/.test(decoded)) return true;
  if (POSIX_LOCAL_ROOT_PREFIX_RE.test(decoded)) return true;
  if (WIN_ENV_ROOT_RE.test(decoded)) return true;
  if (/^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]/.test(decoded)) return true;
  if (STAGING_ROOT_RE.test(decoded) || TRUNCATED_STAGING_TARGET_RE.test(decoded)) return true;
  return false;
}

function hasFileExtensionAtEnd(segment: string): boolean {
  const lastSep = Math.max(segment.lastIndexOf("/"), segment.lastIndexOf("\\"));
  const tail = lastSep >= 0 ? segment.slice(lastSep + 1) : segment;
  return /\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/i.test(tail);
}

/**
 * Scans a bare filesystem path starting at `start` (allowing spaces inside macOS/Windows
 * folder names like `/Users/alice/Library/Application Support/Press Make/foo.ts` or
 * `C:\Program Files (x86)\Press Make\src\main.ts`, and CJK folder names followed by `/`)
 * without consuming trailing natural prose.
 */
function scanBareFilesystemPathEnd(text: string, start: number, sep: "/" | "\\"): number {
  let pos = start;
  const len = text.length;

  const advanceNonSpaceSegment = () => {
    while (pos < len) {
      const ch = text[pos]!;
      if (ch === "(") {
        const parenthesized = /^\([^\r\n()]*\)(?=[/\\.]|\s*[/\\])/.exec(text.slice(pos));
        if (parenthesized) {
          pos += parenthesized[0].length;
          continue;
        }
      }
      if (PATH_TOKEN_STOP_RE.test(ch) || HARD_LINE_STOP_RE.test(ch)) break;
      if (/[\u4e00-\u9fff]/.test(ch)) {
        if (hasFileExtensionAtEnd(text.slice(start, pos))) break;
        // Consume CJK characters only if they belong to a CJK directory or filename segment
        // (i.e. followed by a path separator or file extension before whitespace/punctuation).
        let probe = pos;
        let partOfPath = false;
        while (probe < len && probe - pos <= 48) {
          const pCh = text[probe]!;
          if (PATH_TOKEN_STOP_RE.test(pCh) || HARD_LINE_STOP_RE.test(pCh)) break;
          if (pCh === sep || (sep === "\\" && pCh === "/")) {
            partOfPath = true;
            break;
          }
          if (
            pCh === "." &&
            /^\.[A-Za-z0-9]{1,8}(?=$|[\s\0)'"\]`<>,;:!?，。；：！？、）\u4e00-\u9fff])/.test(text.slice(probe))
          ) {
            partOfPath = true;
            break;
          }
          probe += 1;
        }
        if (!partOfPath) break;
      }
      pos += 1;
    }
  };

  advanceNonSpaceSegment();

  while (pos < len && text[pos] === " ") {
    if (hasFileExtensionAtEnd(text.slice(start, pos))) break;
    const afterSpace = text.slice(pos + 1);
    if (
      /^(?:\/|\\|file:|[A-Za-z]:[/\\]|(?:and|or|to|from|with|in|on|at|vs)\s+(?:\/|\\|file:|[A-Za-z]:[/\\]))/i.test(
        afterSpace,
      )
    ) {
      break;
    }
    if (/^\([^\r\n()]*\)(?=[/\\.])/.test(afterSpace)) {
      pos += 1;
      advanceNonSpaceSegment();
      continue;
    }
    let probe = pos + 1;
    let sawSep = false;
    let spaceCount = 1;
    while (probe < len && probe - pos <= 48) {
      const ch = text[probe]!;
      if (HARD_LINE_STOP_RE.test(ch) || /[\u4e00-\u9fff]/.test(ch)) break;
      if (ch === sep || (sep === "\\" && ch === "/")) {
        if (probe > pos + 1 && text[probe - 1] === " ") break;
        sawSep = true;
        break;
      }
      if (ch === " ") {
        spaceCount += 1;
        if (spaceCount > 3) break;
      }
      probe += 1;
    }
    if (!sawSep) {
      // Bare filenames with spaces (e.g. `My Track.ts`) or truncated folder tails (`Application Supp...`).
      const filenameTail =
        /^(?: +[\w-]+){1,8}\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?(?=$|[\s.,;:!?)，。；：！？）\u4e00-\u9fff])/.exec(
          text.slice(pos),
        );
      if (filenameTail) {
        pos += filenameTail[0].length;
        break;
      }
      const truncatedFolderTail = /^(?: +[A-Za-z0-9._-]+){1,3}(?:\.\.\.|…)(?=$|[\s)'"\]`<>，。；：！？）])/.exec(
        text.slice(pos),
      );
      if (truncatedFolderTail && !ENGLISH_PROSE_STOP_WORDS_RE.test(afterSpace)) {
        pos += truncatedFolderTail[0].length;
      }
      break;
    }
    pos = probe + 1;
    advanceNonSpaceSegment();
  }

  // Trim trailing sentence punctuation while keeping `...` / `…` truncation markers attached to stripped paths.
  while (pos > start && /[.,;:!?]/.test(text[pos - 1]!)) {
    if (text.slice(Math.max(start, pos - 3), pos) === "...") break;
    pos -= 1;
  }
  return pos;
}

function splitTrailingSentencePunct(raw: string): { core: string; trailing: string } {
  const match = /[.,;:!?]+$/.exec(raw);
  if (!match) return { core: raw, trailing: "" };
  if (match[0] === "..." && raw.endsWith("...")) {
    return { core: raw, trailing: "" };
  }
  return { core: raw.slice(0, -match[0].length), trailing: match[0] };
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
  out = out.replace(/\(\s*[,;:、，；：\s]*\s*\)/g, "");
  out = out.replace(/（\s*[,;:、，；：\s]*\s*）/g, "");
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
      .replace(/[ \t]+([,.;:!?，。；：！？、）])/g, "$1")
      .replace(/([（(])[ \t]+/g, "$1")
      .replace(/[ \t]+([）)])/g, "$1")
      .replace(/[,;、，；]+[ \t]*([。！？.!?])/g, "$1")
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

  // 1. Protect safe external http(s) URLs so path regexes never touch them.
  const externalUrls: string[] = [];
  let out = rawText.replace(SAFE_EXTERNAL_URL_RE, (url) => {
    const idx = externalUrls.push(url) - 1;
    return `\u0000PMURL${idx}\u0000`;
  });

  // 2. Decode URL-encoded local/staging path tokens so subsequent passes catch them uniformly.
  if (out.includes("%")) {
    out = out.replace(PATH_CANDIDATE_TOKEN_RE, (token) => {
      if (!/%[a-f\d]{2}/i.test(token)) return token;
      const decoded = safeDecodeUriComponent(safeDecodeUriComponent(token));
      const colon = decoded.indexOf(":");
      if (
        isAbsoluteOrStagingLocalTarget(decoded) ||
        (colon >= 0 && isAbsoluteOrStagingLocalTarget(decoded.slice(colon + 1)))
      ) {
        return decoded;
      }
      return token;
    });
  }

  // 3a. Neutralize complete Markdown links pointing to `file:` URLs, local absolute paths, or staging paths.
  out = out.replace(
    MARKDOWN_LINK_RE,
    (full, rawLabel: string, angleUrl: string | undefined, bareUrl: string | undefined) => {
      const target = (angleUrl ?? bareUrl ?? "").trim();
      if (!isAbsoluteOrStagingLocalTarget(target)) {
        // Keep safe external links intact, while still sanitizing any local path embedded inside the label.
        if (QUICK_LOCAL_PATH_HINT_RE.test(rawLabel)) {
          const cleanedLabel = sanitizeLocalPathsForDisplay(rawLabel).trim();
          if (cleanedLabel !== rawLabel.trim()) {
            const hrefPart = angleUrl !== undefined ? `<${angleUrl}>` : (bareUrl ?? "");
            return cleanedLabel ? `[${cleanedLabel}](${hrefPart})` : hrefPart;
          }
        }
        return full;
      }
      const cleanedLabel = sanitizeLocalPathsForDisplay(rawLabel).trim();
      if (!cleanedLabel || isAbsoluteOrStagingLocalTarget(cleanedLabel)) {
        return "";
      }
      return cleanedLabel;
    },
  );

  // 3b. Neutralize truncated/unclosed Markdown link tails pointing to local/staging paths.
  out = out.replace(
    /\[([^\r\n\]]+)\]\([ \t]*<?([^\r\n)]+)$/gm,
    (full, rawLabel: string, rawTarget: string) => {
      const target = rawTarget.trim();
      if (
        !isAbsoluteOrStagingLocalTarget(target) &&
        !/^(?:file:(?:\/\/?)?|\/|\\\\|[A-Za-z]:[/\\]|~\/|\$HOME\/)/i.test(target)
      ) {
        return full;
      }
      const cleanedLabel = sanitizeLocalPathsForDisplay(rawLabel).trim();
      if (!cleanedLabel || isAbsoluteOrStagingLocalTarget(cleanedLabel)) {
        return "";
      }
      return cleanedLabel;
    },
  );

  // 4a. Strip angle-bracket autolinks pointing to local/staging paths.
  out = out.replace(
    /<((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP)%|\.pressmake|candidate-staging|pressmake-staging)[^<>\r\n]*)>/gi,
    (full, rawTarget: string) => (isAbsoluteOrStagingLocalTarget(rawTarget) ? "" : full),
  );

  // 4b. Strip truncated/unclosed angle-bracket autolinks at end of line.
  out = out.replace(
    /<((?:file:(?:\/\/?)?|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/|\.pressmake|candidate-staging|pressmake-staging)[^<>\r\n]*)$/gim,
    (full, rawTarget: string) =>
      isAbsoluteOrStagingLocalTarget(rawTarget) || /^file:(?:\/\/?)?$/i.test(rawTarget.trim()) ? "" : full,
  );

  // 5a. Strip quoted/backticked local/staging paths (spaces included) when the entire quoted body is a local path.
  out = out.replace(
    /(["'`])((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP)%|\.pressmake|candidate-staging|pressmake-staging)[^"'`\r\n]*)\1/gi,
    (full, _quote: string, inner: string) => (isAbsoluteOrStagingLocalTarget(inner) ? "" : full),
  );

  // 5b. Strip truncated unclosed backtick/quote local-path tails at end of line.
  out = out.replace(
    /(["'`])((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/|\.pressmake|candidate-staging|pressmake-staging)[^"'`\r\n]*)$/gim,
    (full, _quote: string, inner: string) => (isAbsoluteOrStagingLocalTarget(inner) ? "" : full),
  );

  // 6. Strip bare `file:` URLs (complete, with spaces, or truncated `file://` / `file:/` / `file:...` / `file:$`).
  out = out.replace(
    /\bfile:(?:\/\/[^\r\n'"`[\]<>，。；：！？、）]*|\/[^\r\n'"`[\]<>，。；：！？、）]*|[^\s'"`[\]<>，。；：！？、）][^\r\n'"`[\]<>，。；：！？、）]*|(?:…|\.\.\.)?(?=$|[\r\n)'"\]`<>,;!?，。；：！？、）]))/gi,
    (rawMatch) => {
      if (/^file:(?:\/\/?)?(?:…|\.\.\.)?$/i.test(rawMatch.trim())) return "";
      const pathEnd = scanBareFilesystemPathEnd(rawMatch, 0, rawMatch.includes("\\") ? "\\" : "/");
      const candidate = rawMatch.slice(0, pathEnd);
      const rest = rawMatch.slice(pathEnd);
      const { trailing } = splitTrailingSentencePunct(candidate);
      return `${trailing}${rest}`;
    },
  );

  // 7. Strip bare Windows UNC paths (`\\server\share\...` or `//server/share/...`).
  {
    const uncMatches: Array<{ start: number; end: number; value: string }> = [];
    const uncRe = /\\\\(?=[^\s\\/'`"()[\]<>,;!?，。；：！？、）])|\/\/(?=[^/\s\\'"()[\]<>,;!?，。；：！？、）]+\/)/g;
    let m: RegExpExecArray | null;
    while ((m = uncRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      if (isPrecededByUriScheme(out, start)) continue;
      const sep: "/" | "\\" = out[start] === "\\" ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      uncMatches.push({ start, end, value: "" });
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
      if (isPrecededByUriScheme(out, start)) continue;
      const end = scanBareFilesystemPathEnd(out, start, "/");
      posixMatches.push({ start, end, value: "" });
    }
    const genericPosixRe = /\/(?=[A-Za-z0-9._-]+\/[A-Za-z0-9._-])/g;
    while ((m = genericPosixRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_NO_CJK_RE.test(out[start - 1]!)) continue;
      if (isPrecededByUriScheme(out, start)) continue;
      const end = scanBareFilesystemPathEnd(out, start, "/");
      posixMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, posixMatches);
  }

  // 10. Strip bare relative staging paths (`.pressmake-runtime/...`, `.pressmake/staging/...`, `candidate-staging/...`, etc.).
  {
    const stagingMatches: Array<{ start: number; end: number; value: string }> = [];
    const stagingRe =
      /(?:\.pressmake-runtime(?:[/\\]|$|…|\.\.\.)|\.pressmake[/\\](?:cas[/\\])?stag\w*(?:[/\\]|$|…|\.\.\.)|(?:pressmake|candidate)-staging(?:[/\\]|$|…|\.\.\.)|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[\w.-]*)/gi;
    let m: RegExpExecArray | null;
    while ((m = stagingRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !ROOT_BOUNDARY_WITH_CJK_RE.test(out[start - 1]!)) continue;
      const sep: "/" | "\\" = m[0].includes("\\") ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      stagingMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, stagingMatches);
  }

  // 11. Restore protected safe external http(s) URLs.
  out = out.replace(/\u0000PMURL(\d+)\u0000/g, (_full, idxStr: string) => externalUrls[Number(idxStr)] ?? "");

  if (out !== rawText) {
    out = cleanupResidualPunctuation(out, Boolean(options?.preserveEdgeWhitespace));
  }
  return out;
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
  if (tail === ".") return true;

  // Dollar starter for `$HOME/`
  if (tail === "$") return true;

  return false;
}

function isActiveBareLocalPathStart(line: string, index: number, precededByCjk: boolean): { sep: "/" | "\\" } | null {
  const slice = line.slice(index);
  if (/^https?:\/\//i.test(slice)) return null;

  if (/^file(?::(?:\/\/?|[^\s'"`[\]<>，。；：！？、）])|%3a)/i.test(slice)) {
    return { sep: slice.includes("\\") ? "\\" : "/" };
  }
  if (/^\\\\[^\s\\/'`"()[\]<>,;!?，。；：！？、）]?/.test(slice)) {
    return { sep: "\\" };
  }
  if (/^\/\/[^\s\\/'`"()[\]<>,;!?，。；：！？、）]?/.test(slice) && !isPrecededByUriScheme(line, index)) {
    return { sep: "/" };
  }
  if (/^[A-Za-z]:[/\\]/.test(slice)) {
    return { sep: slice[2] === "\\" ? "\\" : "/" };
  }
  if (/^[A-Za-z]%3a(?:%5c|%2f)/i.test(slice)) {
    return { sep: /%5c/i.test(slice) ? "\\" : "/" };
  }
  if (WIN_ENV_ROOT_RE.test(slice)) {
    return { sep: slice.includes("/") && !slice.includes("\\") ? "/" : "\\" };
  }
  if (POSIX_LOCAL_ROOT_PREFIX_RE.test(slice) && !isPrecededByUriScheme(line, index)) {
    return { sep: "/" };
  }
  if (!precededByCjk && /^\/[A-Za-z0-9._-]/.test(slice) && !isPrecededByUriScheme(line, index)) {
    return { sep: "/" };
  }
  if (STAGING_ROOT_RE.test(slice)) {
    return { sep: slice.includes("\\") ? "\\" : "/" };
  }
  if (/^(?:%2f|%5c|%2e)/i.test(slice)) {
    return { sep: /^%5c/i.test(slice) ? "\\" : "/" };
  }
  return null;
}

/**
 * Checks whether a bare local path starting at `start` on `line` could still be extended by
 * upcoming stream chunks (for example, right in the middle of a space-containing directory name
 * like `/Users/alice/Library/Application Support` before `/Press Make/...` arrives).
 */
function isBarePathStillOpenAtEndOfLine(line: string, start: number, end: number): boolean {
  if (end >= line.length) return true;
  if (hasFileExtensionAtEnd(line.slice(start, end))) {
    // Only stay open if nothing after the extension could be `#L10` / `:12` (i.e. already hit whitespace/stop -> closed).
    return false;
  }
  const rest = line.slice(end);
  // If only spaces and <=3 short ASCII folder-like words follow without hard stops or CJK,
  // hold the path in case the next chunk appends `/` or `.ext` (e.g. `Application Support` -> `/Press Make`).
  if (/^ +[A-Za-z0-9._()-]+(?: +[A-Za-z0-9._()-]+){0,2} *$/.test(rest) && rest.length <= 48) {
    const trimmedRest = rest.trimStart();
    if (!ENGLISH_PROSE_STOP_WORDS_RE.test(trimmedRest)) {
      return true;
    }
  }
  if (/^ +$/.test(rest)) {
    return true;
  }
  return false;
}

function findSafeStreamHoldIndex(line: string): number {
  const len = line.length;
  let i = 0;

  while (i < len) {
    const ch = line[i]!;

    // 1. Complete or partial Markdown link `[...]` / `[...](...)`
    if (ch === "[") {
      const closeBracket = line.indexOf("]", i + 1);
      if (closeBracket < 0) return i;
      if (closeBracket === len - 1) return i;
      if (line[closeBracket + 1] === "(") {
        let depth = 1;
        let p = closeBracket + 2;
        while (p < len && depth > 0) {
          if (line[p] === "(") depth += 1;
          else if (line[p] === ")") depth -= 1;
          p += 1;
        }
        if (depth > 0) return i;
        i = p;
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
      if (!/\s/.test(nextCh)) {
        const closeAngle = line.indexOf(">", i + 1);
        if (closeAngle >= 0) {
          i = closeAngle + 1;
          continue;
        }
        const inner = line.slice(i + 1);
        if (
          /^https?:\/\//i.test(inner) ||
          isActiveBareLocalPathStart(line, i + 1, false) !== null ||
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
      const inner = line.slice(i + 1);
      if (
        inner === "" ||
        isActiveBareLocalPathStart(line, i + 1, false) !== null ||
        couldBeIncompleteLocalPathPrefix(inner, false)
      ) {
        return i;
      }
      i += 1;
      continue;
    }

    // 4. Token-boundary checks: safe external URL, active bare local path, or incomplete local-path prefix
    const atBoundary = i === 0 || ROOT_BOUNDARY_WITH_CJK_RE.test(line[i - 1]!);
    if (atBoundary) {
      const prevIsCjk = i > 0 && /[\u2e80-\u9fff]/.test(line[i - 1]!);
      const slice = line.slice(i);

      // Skip over safe http(s) URLs completely so their `/` path segments are never mistaken for POSIX roots.
      if (/^https?:\/\//i.test(slice)) {
        SAFE_EXTERNAL_URL_RE.lastIndex = i;
        const urlMatch = SAFE_EXTERNAL_URL_RE.exec(line);
        if (urlMatch && urlMatch.index === i) {
          i = urlMatch.index + urlMatch[0].length;
          continue;
        }
      }

      const activePath = isActiveBareLocalPathStart(line, i, prevIsCjk);
      if (activePath) {
        const end = scanBareFilesystemPathEnd(line, i, activePath.sep);
        if (isBarePathStillOpenAtEndOfLine(line, i, end)) {
          return i;
        }
        i = Math.max(end, i + 1);
        continue;
      }

      // If no whitespace/stop separates `i` from end-of-line, test whether `slice` is a prefix of any local path starter.
      if (!/[\s*()[\]<>,;!?，。；：！？、）]/.test(slice) && couldBeIncompleteLocalPathPrefix(slice, prevIsCjk)) {
        return i;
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
  const tokenRe = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/(?:[^\s)]|\([^\s)]*\))+)\))/g;
  let lastIndex = 0;
  for (let match = tokenRe.exec(text); match !== null; match = tokenRe.exec(text)) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    if (match[2] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[2];
      parent.appendChild(strong);
    } else if (match[3] !== undefined) {
      const code = document.createElement("code");
      code.className = "md-inline-code";
      code.textContent = match[3];
      parent.appendChild(code);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const href = match[5];
      if (isSafeExternalUrl(href) && onOpenExternalUrl) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-link";
        btn.textContent = label;
        btn.title = href;
        btn.addEventListener("click", () => onOpenExternalUrl(href));
        parent.appendChild(btn);
      } else {
        parent.appendChild(document.createTextNode(`${label} (${href})`));
      }
    }
    lastIndex = match.index + match[0].length;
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
