import { scrubCredentialPatterns, type ChatHistoryItem, type SessionSnapshot } from "@pressmake/protocol";

export type ChatSanitizeMode = "storage" | "creator";

export interface CreatorTurnFallbackFacts {
  outcome: "settled" | "failed" | "cancelled" | "rejected";
  projectName?: string;
  engineId?: string;
  /** Only set true when actual verification/playtest passed on this build. */
  gameplayVerified?: boolean;
  /** Actual verified playable highlights if available. */
  playableHighlights?: readonly string[];
  /** Actual verified controls hint if available. */
  controlsHint?: string;
  /** Known limitation or issue (will be sanitized before inclusion). */
  knownIssue?: string;
  /** Output language preference. */
  language?: "zh" | "en";
}

export interface CreatorChatSanitizeOptions {
  fallbackFacts?: CreatorTurnFallbackFacts;
  /** When true (default when fallbackFacts is given), replace empty/engineering-dump output with structured fallback. */
  allowFallback?: boolean;
}

const STAGING_WORK_MARKER_RE =
  /(?:(?:pressmake-staging|candidate-staging)[/\\]run-[A-Za-z0-9._-]+|\.pressmake(?:[/\\]cas)?[/\\]staging[/\\]build-[A-Za-z0-9._-]+)[/\\]work(?:[/\\]|(?=$|[\s)'"\]`<>,;:!?，。；：！？、）]|\.(?=$|\s)))/gi;

const STAGING_TARGET_EXTRACT_RE =
  /(?:^|[/\\])(?:(?:pressmake-staging|candidate-staging)[/\\]run-[A-Za-z0-9._-]+|\.pressmake(?:[/\\]cas)?[/\\]staging[/\\]build-[A-Za-z0-9._-]+)[/\\]work(?:[/\\](.*))?$/i;

const TRUNCATED_STAGING_TARGET_RE =
  /(?:^|[/\\])(?:(?:pressmake-staging|candidate-staging)(?:[/\\](?:run-[A-Za-z0-9._-]*(?:[/\\](?:w|wo|wor))?)?)?|\.pressmake(?:[/\\]cas)?[/\\]staging(?:[/\\](?:build-[A-Za-z0-9._-]*(?:[/\\](?:w|wo|wor))?)?)?|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[A-Za-z0-9._-]*(?:[/\\].*)?)(?:…|\.\.\.)?$/i;

const TRUNCATED_STAGING_MARKER_RE =
  /(?:(?:pressmake-staging|candidate-staging)(?:[/\\](?:run-[A-Za-z0-9._-]*(?:[/\\](?:w|wo|wor))?)?)?|\.pressmake(?:[/\\]cas)?[/\\]staging(?:[/\\](?:build-[A-Za-z0-9._-]*(?:[/\\](?:w|wo|wor))?)?)?|(?:pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills)-[A-Za-z0-9._-]*(?:[/\\][^\s)'"\]`<>,;!?，。；：！？、）]*)?)(?:…|\.\.\.)?(?=$|[\s)'"\]`<>,;:!?，。；：！？、）])/gi;

const STAGING_HARD_STOP_RE = /[\r\n'"`()[\]<>,;!?，。；：！？（）【】《》、]/;
const STAGING_ROOT_BOUNDARY_RE = /[\s(`"'[<=,:;：，。、！？（）【】《》]/;
const PATH_TOKEN_STOP_RE = /[\s)'"\]`<>,;!?，。；：！？、）]/;
const HARD_LINE_STOP_RE = /[\r\n'"`()[\]<>,;!?，。；：！？（）【】《》、]/;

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
] as const;

const POSIX_LOCAL_ROOT_RE = new RegExp(
  `^(?:\\/(?:${POSIX_LOCAL_ROOTS.join("|")})(?:\\/|$)|~\\/|\\$HOME\\/)`,
  "i",
);

const QUICK_STAGING_HINT_RE =
  /pressmake-staging|candidate-staging|\.pressmake|pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills|file:|%70ressmake|%63andidate/i;

const QUICK_LOCAL_PATH_HINT_RE =
  /file:|pressmake-staging|candidate-staging|\.pressmake|pressmake-enhance|pm-inturn-pt-cache|pressmake-acp|pressmake-skills|(?:^|[\s(`"'[<=,:;：，。、！？（）【】《》])(?:\/(?:Users|home|private|var\/folders|var\/tmp|tmp|Applications|Library|System|Volumes|opt|etc|mnt|root|usr)(?:\/|$)|~\/|\$HOME\/|[A-Za-z]:[/\\]|\\\\[^\s\\]+\\|\/\/[^\s/]+\/)/i;

const SAFE_EXTERNAL_URL_RE = /https?:\/\/[^\s)'"\]`<>，。；：！？、）]+/gi;

const MARKDOWN_LINK_RE =
  /\[([^\r\n\]]+)\]\([ \t]*(?:<([^>\r\n]+)>|([^\r\n)]+?))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/g;

const SOURCE_FILE_EXT_PATTERN =
  "(?:ts|tsx|js|jsx|mjs|cjs|json|html|css|scss|gd|tscn|tres|cfg|godot|glsl|gdshader|wgsl|vert|frag|glb|gltf|blend|obj|fbx|png|jpg|jpeg|webp|svg|wav|mp3|ogg|sqlite|md|yaml|yml|toml)";

const RELATIVE_SOURCE_DIR_RE = new RegExp(
  `(?<![A-Za-z0-9_./:-])(?:\\.?\\/)?(?:src|assets|art-source|scripts|packages|apps|templates|docs|public|dist|build)\\/[A-Za-z0-9._/@-]+(?:\\.[A-Za-z0-9]+)?(?:#L\\d+(?:-L?\\d+)?|:\\d+(?::\\d+)?)?`,
  "g",
);

const STANDALONE_SOURCE_FILE_RE = new RegExp(
  `(?<![A-Za-z0-9_./:-])[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\.${SOURCE_FILE_EXT_PATTERN}(?:#L\\d+(?:-L?\\d+)?|:\\d+(?::\\d+)?)?(?![A-Za-z0-9_./-])`,
  "gi",
);

const INTERNAL_GATE_KV_RE =
  /\b(?:promotable|score0to10|score_0_to_10|verificationLevel|verification_level|verificationTrack|verification_track|needsFullShipCheck|passedCount|totalCount|artifactDigestHex|artifactDigestLabel|sourceRev|casVersion|workerEpoch|evidenceId|action|sessionAction|playtestMode)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;)）\]}，。；：！？]+)/gi;

const INTERNAL_TOOL_OR_GATE_TOKEN_RE =
  /\b(?:pressmake_[a-z0-9_]+|playtest_candidate|play_session|process_3d_actor|generate_3d_model|materialize_art_kit|resume_media(?:_operation)?|library_search|image_process|check_pixel_art|generate_image|generate_sfx|generate_music|generate_audio|submit_plan|ask_questionnaire|promotable|score0to10|score_0_to_10|verificationLevel|verification_level|verificationTrack|verification_track|gameplay_verified|boot_smoke_only|fast_tweak|full_gate|needsFullShipCheck|experienceProbe|regressionProbes|sceneAuditPolicy|briefFidelity|directorSpec|lockedRules|sourceRev|artifactDigestHex|artifactDigestLabel|casVersion|workerEpoch|evidenceId|passedCount|totalCount|failedAssertions|waivedConsoleErrors|runSelfTests|__PRESSMAKE_GODOT__|data-pm-action|ContactBus|AudioDirector|Juice2D|FrameTimeTracker|ProceduralHeightfield|SlopeGlideController|mountVehicleWheelRig|deriveRigStatus|buildActorContractFromInspection|create(?:ThreeGameShell|OriginalThreeGame|StageDirectEditBridge|WorldPresentation|ActorAnimationGraph|HumanoidPoseController|HeroPresentation|SignatureEffects|FollowCamera3C|ThirdPersonOrbitCamera|TopDownCamera|LayeredAudioEngine|AudioDirector|Juice2D|PixelDioramaPipeline|CutawayController|MirrorWaterSurface|StylizedCelMaterial|ComicOnomatopoeiaSystem|CheckpointRetryNotice|GameUndoHistory)|PRIMITIVE_DRESSING_SPAM|SHADOWLESS_SUNLIT_WORLD|UNLIT_WORLD_MATERIALS|OFF_BRIEF_THEME_KIT|HERO_OR_FLEET_COHESION|DESKTOP_TOUCH_CONTROLS_LEAKED|TYPECHECK_ERROR|PLAYTEST_REJECTED|PROMOTION_GATE_FAILED|CAS_CONFLICT|LOCKED_RULE_VIOLATION|MANUAL_EDIT_CONFLICT|TS\d{4})\b/gi;

const INTERNAL_WINDOW_OR_BTN_RE =
  /window\.__PRESSMAKE__(?:\.[A-Za-z0-9_$]+(?:\([^)]*\))?)*|#btn-(?:start|restart|hud-restart)\b/gi;

const CODE_CALL_EXPRESSION_RE =
  /\b(?:ctx|shell|scene|renderer|camera|audio|world|player|rig|hud)\.[A-Za-z_][A-Za-z0-9_]*\([^()\r\n]{0,160}\)|\b(?:[a-z][a-zA-Z0-9]*_[a-zA-Z0-9_]+|[a-z]{2,}[A-Z][a-zA-Z0-9]*)\([^()\r\n]{0,160}\)/g;

const SAFE_KEYCAP_CODE_RE =
  /^(?:[A-Z0-9]|WASD|W\/A\/S\/D|Space|Shift|Ctrl|Alt|Enter|Esc|Tab|Up|Down|Left|Right|F[1-9]|F1[0-2]|[\u4e00-\u9fff]{1,6}(?:键)?)$/i;

const ENGINEERING_DUMP_LINE_RE =
  /^\s*(?:at\s+\S+\s+\(|Error:\s*(?:ENOENT|EACCES|EISDIR|EPERM|EEXIST)|TypeError:|ReferenceError:|SyntaxError:|@@\s*-\d+|\+\+\+\s|---\s|diff --git\b|\{\s*"[a-zA-Z0-9_-]+"\s*:)/;

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function stripFileScheme(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^file:/i.test(trimmed)) return null;
  if (/^file:\/\//i.test(trimmed)) {
    const afterScheme = trimmed.replace(/^file:\/\//i, "");
    if (/^(?:localhost|127\.0\.0\.1)(?=[/\\])/i.test(afterScheme)) {
      return afterScheme.replace(/^(?:localhost|127\.0\.0\.1)/i, "");
    }
    // `file:///C:/...` or `file:///Users/...` -> keep leading `/` (or drive root if `/C:/`)
    if (afterScheme.startsWith("/")) {
      return afterScheme;
    }
    // `file://server/share/...` (UNC) -> `//server/share/...`
    return `//${afterScheme}`;
  }
  // `file:/C:/...` or `file:/Users/...`
  return trimmed.replace(/^file:/i, "");
}

function isAbsoluteLocalTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^file:/i.test(trimmed)) return true;
  const decoded = safeDecodeUriComponent(trimmed);
  if (/^(?:\\\\|\/\/)[^/\\\s]+[/\\][^/\\\s]+/.test(decoded)) return true;
  if (/^\/?[A-Za-z]:[/\\]/.test(decoded)) return true;
  if (POSIX_LOCAL_ROOT_RE.test(decoded)) return true;
  return false;
}

function extractStagingRelativeTarget(rawUrlOrPath: string): {
  kind: "relative" | "truncated";
  value: string;
} | null {
  let working = rawUrlOrPath.trim();
  if (/^https?:\/\//i.test(working)) return null;
  const unfiled = stripFileScheme(working);
  const wasFileUrl = unfiled !== null;
  if (wasFileUrl) {
    working = unfiled;
  } else if (!/^(?:\/|\\\\|\/\/|[A-Za-z]:[/\\])/.test(working)) {
    return null;
  }
  const hashIdx = working.indexOf("#");
  const fragment = hashIdx >= 0 ? working.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? working.slice(0, hashIdx) : working;
  const queryIdx = withoutHash.indexOf("?");
  const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const decodedPath = safeDecodeUriComponent(rawPath);

  const fullMatch = STAGING_TARGET_EXTRACT_RE.exec(decodedPath);
  if (fullMatch) {
    const rawRel = (fullMatch[1] ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const normalizedRel = rawRel || ".";
    return { kind: "relative", value: `${normalizedRel}${fragment}` };
  }

  if (TRUNCATED_STAGING_TARGET_RE.test(decodedPath)) {
    return { kind: "truncated", value: "" };
  }
  return null;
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

function findBareRootPrefixStart(text: string, markerStart: number): number | null {
  for (let pos = markerStart - 1; pos >= 0; pos -= 1) {
    const ch = text[pos]!;
    if (STAGING_HARD_STOP_RE.test(ch)) return null;
    if (ch === "/" || ch === "\\") {
      // UNC root: `\\server\share` or `//server/share` (not `https://`)
      if (
        pos >= 1 &&
        text[pos - 1] === ch &&
        !isPrecededByUriScheme(text, pos - 1) &&
        (pos - 1 === 0 || STAGING_ROOT_BOUNDARY_RE.test(text[pos - 2]!))
      ) {
        return pos - 1;
      }
      // Windows drive root: `C:\` or `C:/`
      if (
        pos >= 2 &&
        text[pos - 1] === ":" &&
        /[A-Za-z]/.test(text[pos - 2]!) &&
        (pos === 2 || STAGING_ROOT_BOUNDARY_RE.test(text[pos - 3]!))
      ) {
        return pos - 2;
      }
      // Skip URI schemes reached by the backwards scan (e.g. https://)
      if (isPrecededByUriScheme(text, pos)) {
        return null;
      }
      // POSIX root preceded by start-of-string or a delimiter/whitespace
      if (pos === 0 || STAGING_ROOT_BOUNDARY_RE.test(text[pos - 1]!)) {
        return pos;
      }
    }
  }
  return null;
}

function scanRelativeTailAfterWork(out: string, start: number, normalizeBackslashes: boolean): { end: number; value: string } {
  let relEnd = start;
  while (relEnd < out.length && !/[\s)'"\]`<>.,;:!?，。；：！？、）]/.test(out[relEnd]!)) {
    relEnd += 1;
  }
  while (
    relEnd < out.length &&
    out[relEnd] === "." &&
    relEnd + 1 < out.length &&
    !/[\s)'"\]`<>.,;:!?，。；：！？、）]/.test(out[relEnd + 1]!)
  ) {
    relEnd += 1;
    while (relEnd < out.length && !/[\s)'"\]`<>.,;:!?，。；：！？、）]/.test(out[relEnd]!)) {
      relEnd += 1;
    }
  }
  const raw = out.slice(start, relEnd);
  return { end: relEnd, value: normalizeBackslashes ? raw.replace(/\\/g, "/") : raw };
}

function splitTrailingSentencePunct(raw: string): { core: string; trailing: string } {
  const match = /[.,;:!?]+$/.exec(raw);
  if (!match) return { core: raw, trailing: "" };
  // Keep `...` ellipsis attached if we're checking truncated paths, otherwise split sentence punctuation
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

/**
 * Scans a bare filesystem path starting at `start` (which may contain spaces inside
 * folder names such as `/Users/alice/Library/Application Support/Press Make/foo.ts`
 * or `C:\Program Files\Press Make\src\main.ts`) without consuming normal prose after the path.
 */
function scanBareFilesystemPathEnd(text: string, start: number, sep: "/" | "\\"): number {
  let pos = start;
  const len = text.length;

  const advanceNonSpaceSegment = () => {
    while (pos < len) {
      const ch = text[pos]!;
      if (PATH_TOKEN_STOP_RE.test(ch) || HARD_LINE_STOP_RE.test(ch)) break;
      pos += 1;
    }
  };

  advanceNonSpaceSegment();

  // Allow spaces inside folder names ONLY when another path separator appears before any stop char/newline
  // (e.g., `Library/Application Support/Press Make/src/main.ts` or `App Data\Local\...`),
  // and NEVER cross a file-extension boundary or an English connector before a new root path.
  const currentHasFileExt = () => {
    const seg = text.slice(start, pos);
    const lastSep = Math.max(seg.lastIndexOf("/"), seg.lastIndexOf("\\"));
    const tail = lastSep >= 0 ? seg.slice(lastSep + 1) : seg;
    return /\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/i.test(tail);
  };

  while (pos < len && text[pos] === " ") {
    if (currentHasFileExt()) break;
    const afterSpace = text.slice(pos + 1);
    if (/^(?:\/|\\|file:|[A-Za-z]:[/\\]|(?:and|or|to|from|with|in|on|at|vs)\s+(?:\/|\\|file:|[A-Za-z]:[/\\]))/i.test(afterSpace)) {
      break;
    }
    let probe = pos + 1;
    let sawSep = false;
    let spaceCount = 1;
    while (probe < len && probe - pos <= 48) {
      const ch = text[probe]!;
      if (HARD_LINE_STOP_RE.test(ch) || /[\u4e00-\u9fff]/.test(ch)) break;
      if (ch === sep || (sep === "\\" && ch === "/")) {
        // Space immediately before `/` starts a new root path rather than a folder with a space.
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
    if (!sawSep) break;
    pos = probe + 1;
    advanceNonSpaceSegment();
  }

  // Trim trailing sentence punctuation (but keep `…` / `...` if path ended with truncation ellipsis)
  while (pos > start && /[.,;:!?]/.test(text[pos - 1]!)) {
    if (text.slice(Math.max(start, pos - 3), pos) === "...") break;
    pos -= 1;
  }
  return pos;
}

/**
 * Strips ephemeral candidate staging prefixes (both `file:` links and bare/quoted POSIX,
 * Windows drive, and Windows UNC paths under `pressmake-staging/run-.../work/`,
 * `candidate-staging/run-.../work/`, `.pressmake/staging/build-.../work/`, and truncated
 * staging tails) into durable project-relative paths while preserving backward compatibility
 * for legacy/developer diagnostics.
 */
export function sanitizeStagingPathsInChatText(text: string): string {
  if (!text) return text;
  if (!QUICK_STAGING_HINT_RE.test(text)) {
    return text;
  }

  // 1. Rewrite Markdown links pointing at ephemeral staging locations.
  let out = text.replace(
    MARKDOWN_LINK_RE,
    (full, rawLabel: string, angleUrl: string | undefined, bareUrl: string | undefined) => {
      const extracted = extractStagingRelativeTarget(angleUrl ?? bareUrl ?? "");
      if (!extracted) return full;
      const cleanedLabel = sanitizeStagingPathsInChatText(rawLabel).trim();
      if (extracted.kind === "truncated") {
        return cleanedLabel && !isAbsoluteLocalTarget(cleanedLabel) ? cleanedLabel : "";
      }
      const relTarget = extracted.value;
      const hadBackticks = /^`[^`]+`$/.test(cleanedLabel);
      const unwrapped = hadBackticks ? cleanedLabel.slice(1, -1).trim() : cleanedLabel;
      const relNoFragment = relTarget.replace(/#.*$/, "");
      const relBase = relNoFragment.split("/").pop() ?? relNoFragment;
      if (
        !unwrapped ||
        unwrapped === relTarget ||
        unwrapped === relNoFragment ||
        (unwrapped === relBase && relTarget.includes("/"))
      ) {
        return hadBackticks ? `\`${relTarget}\`` : relTarget;
      }
      return `${cleanedLabel} (${relTarget})`;
    },
  );

  // 2. Rewrite angle-bracket autolinks `<file:...>` or `</.../staging/...>` pointing at staging paths.
  out = out.replace(/<((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\])[^<>\r\n]+)>/gi, (full, rawUrl: string) => {
    const extracted = extractStagingRelativeTarget(rawUrl);
    if (!extracted) return full;
    return extracted.value;
  });

  // 3. Rewrite quoted staging paths/URLs (allowing spaces inside quotes).
  out = out.replace(
    /(["'`])((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\])[^"'`\r\n]+)\1/gi,
    (full, quote: string, inner: string) => {
      const extracted = extractStagingRelativeTarget(inner);
      if (!extracted) return full;
      if (extracted.kind === "truncated") return "";
      return quote === "`" ? `\`${extracted.value}\`` : extracted.value;
    },
  );

  // 4. Rewrite bare `file:` staging URLs (including spaces inside `Application Support` / `Press Make` when followed by `/`).
  out = out.replace(/file:(?:\/\/|\/)[^\r\n'"`()[\]<>，。；：！？、）]+/gi, (rawMatch) => {
    // Bound to path-like extent so we don't eat trailing prose after spaces
    const pathEnd = scanBareFilesystemPathEnd(rawMatch, 0, "/");
    const candidate = rawMatch.slice(0, pathEnd);
    const rest = rawMatch.slice(pathEnd);
    const { core, trailing } = splitTrailingSentencePunct(candidate);
    const extracted = extractStagingRelativeTarget(core);
    if (!extracted) return rawMatch;
    return `${extracted.value}${trailing}${rest}`;
  });

  // 5. Rewrite bare POSIX/Windows/UNC staging filesystem paths with `/work` using a backward-anchored scan.
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  STAGING_WORK_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STAGING_WORK_MARKER_RE.exec(out)) !== null) {
    const markerStart = match.index;
    const markerEnd = markerStart + match[0].length;
    if (markerStart === 0) continue;
    const prevCh = out[markerStart - 1];
    if (prevCh !== "/" && prevCh !== "\\") continue;
    const prefixStart = findBareRootPrefixStart(out, markerStart);
    if (prefixStart === null) continue;
    const lastMatchedChar = match[0][match[0].length - 1];
    const hasTrailingSlash = lastMatchedChar === "/" || lastMatchedChar === "\\";
    if (!hasTrailingSlash) {
      replacements.push({ start: prefixStart, end: markerEnd, value: "." });
      continue;
    }
    if (lastMatchedChar === "\\") {
      const tail = scanRelativeTailAfterWork(out, markerEnd, true);
      replacements.push({ start: prefixStart, end: tail.end, value: tail.value });
    } else {
      replacements.push({ start: prefixStart, end: markerEnd, value: "" });
    }
  }
  out = applyReplacements(out, replacements);

  // 6. Strip truncated bare staging paths that were cut off before `/work/` (e.g. `.../candidate-staging/run-42`).
  const truncReplacements: Array<{ start: number; end: number; value: string }> = [];
  TRUNCATED_STAGING_MARKER_RE.lastIndex = 0;
  while ((match = TRUNCATED_STAGING_MARKER_RE.exec(out)) !== null) {
    const markerStart = match.index;
    const markerEnd = markerStart + match[0].length;
    if (markerStart === 0) continue;
    const prevCh = out[markerStart - 1];
    if (prevCh !== "/" && prevCh !== "\\") continue;
    const prefixStart = findBareRootPrefixStart(out, markerStart);
    if (prefixStart === null) continue;
    truncReplacements.push({ start: prefixStart, end: markerEnd, value: "" });
  }
  out = applyReplacements(out, truncReplacements);

  return out;
}

/**
 * Strips ALL staging prefixes, `file:` URL variants (including truncated tails), and local
 * absolute POSIX / Windows drive / UNC filesystem paths before persisting or reading back
 * assistant chat text, revision summaries, ACP transcripts, and plan display fields.
 * Preserves safe external `http(s)://` URLs and durable project-relative paths.
 */
export function sanitizeLocalPathsForStorage(text: string): string {
  if (!text) return text;
  if (!QUICK_LOCAL_PATH_HINT_RE.test(text)) {
    return text;
  }

  // Protect safe http(s) URLs so absolute-path regexes never match inside external URLs.
  const externalUrls: string[] = [];
  const protectExternalUrls = (input: string): string =>
    input.replace(SAFE_EXTERNAL_URL_RE, (url) => {
      const idx = externalUrls.push(url) - 1;
      return `\u0000PMURL${idx}\u0000`;
    });
  const restoreExternalUrls = (input: string): string =>
    input.replace(/\u0000PMURL(\d+)\u0000/g, (_full, idxStr: string) => externalUrls[Number(idxStr)] ?? "");

  // Step 1: Convert staging paths (and strip truncated staging tails) first.
  let out = sanitizeStagingPathsInChatText(text);
  const beforeLocalStrip = out;

  // Step 2: Protect http(s) URLs before stripping local absolute paths and `file:` URLs.
  out = protectExternalUrls(out);

  // Step 3: Strip Markdown links whose target is any `file:` URL or local absolute path.
  out = out.replace(
    MARKDOWN_LINK_RE,
    (full, rawLabel: string, angleUrl: string | undefined, bareUrl: string | undefined) => {
      const target = (angleUrl ?? bareUrl ?? "").trim();
      if (!isAbsoluteLocalTarget(target)) return full;
      const cleanedLabel = sanitizeLocalPathsForStorage(restoreExternalUrls(rawLabel)).trim();
      if (!cleanedLabel || isAbsoluteLocalTarget(cleanedLabel)) return "";
      return cleanedLabel;
    },
  );

  // Step 4: Strip angle-bracket autolinks `<file:...>` or local absolute paths.
  out = out.replace(/<((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/)[^<>\r\n]+)>/gi, (full, rawTarget: string) => {
    return isAbsoluteLocalTarget(rawTarget) ? "" : full;
  });

  // Step 5: Strip quoted/backticked `file:` URLs and local absolute paths (spaces included).
  out = out.replace(
    /(["'`])((?:file:|\/|\\\\|\/\/|[A-Za-z]:[/\\]|~\/|\$HOME\/)[^"'`\r\n]*)\1/gi,
    (full, _quote: string, inner: string) => {
      if (!isAbsoluteLocalTarget(inner)) return full;
      return "";
    },
  );

  // Step 6: Strip bare `file:` URLs (complete or truncated, including spaces in macOS/Win dirs).
  out = out.replace(/file:(?:\/\/[^\r\n'"`()[\]<>，。；：！？、）]*|\/[^\r\n'"`()[\]<>，。；：！？、）]*)/gi, (rawMatch) => {
    const pathEnd = scanBareFilesystemPathEnd(rawMatch, 0, "/");
    const candidate = rawMatch.slice(0, pathEnd);
    const rest = rawMatch.slice(pathEnd);
    const { trailing } = splitTrailingSentencePunct(candidate);
    return `${trailing}${rest}`;
  });
  // Also catch truncated bare `file://` or `file:` at end of text/ellipsis.
  out = out.replace(/\bfile:(?:\/\/?)?(?:…|\.\.\.)?(?=$|[\s)'"\]`<>,;!?，。；：！？、）])/gi, "");

  // Step 7: Strip bare Windows UNC paths (`\\server\share\...` or `//server/share/...`).
  {
    const uncMatches: Array<{ start: number; end: number; value: string }> = [];
    const uncRe = /(?:\\\\|\/\/)[^\s\\/'`"()[\]<>,;!?，。；：！？、）]+[/\\][^\s\\/'`"()[\]<>,;!?，。；：！？、）]*/g;
    let m: RegExpExecArray | null;
    while ((m = uncRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !STAGING_ROOT_BOUNDARY_RE.test(out[start - 1]!)) continue;
      if (isPrecededByUriScheme(out, start)) continue;
      const sep: "/" | "\\" = out[start] === "\\" ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      uncMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, uncMatches);
  }

  // Step 8: Strip bare Windows drive paths (`C:\...`, `D:/...`).
  {
    const winMatches: Array<{ start: number; end: number; value: string }> = [];
    const winRe = /[A-Za-z]:[/\\]/g;
    let m: RegExpExecArray | null;
    while ((m = winRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !STAGING_ROOT_BOUNDARY_RE.test(out[start - 1]!)) continue;
      const sep: "/" | "\\" = out[start + 2] === "\\" ? "\\" : "/";
      const end = scanBareFilesystemPathEnd(out, start, sep);
      winMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, winMatches);
  }

  // Step 9: Strip bare POSIX local absolute paths (`/Users/...`, `/private/...`, `/tmp/...`, `~/...`, `$HOME/...`).
  {
    const posixMatches: Array<{ start: number; end: number; value: string }> = [];
    const posixRe = new RegExp(
      `(?:\\/(?:${POSIX_LOCAL_ROOTS.join("|")})(?:\\/|$)|~\\/|\\$HOME\\/)`,
      "gi",
    );
    let m: RegExpExecArray | null;
    while ((m = posixRe.exec(out)) !== null) {
      const start = m.index;
      if (start > 0 && !STAGING_ROOT_BOUNDARY_RE.test(out[start - 1]!)) continue;
      const end = scanBareFilesystemPathEnd(out, start, "/");
      posixMatches.push({ start, end, value: "" });
    }
    out = applyReplacements(out, posixMatches);
  }

  out = restoreExternalUrls(out);
  if (out !== beforeLocalStrip) {
    out = cleanupResidualPunctuation(out);
  }
  return out;
}

function cleanupResidualPunctuation(raw: string): string {
  let out = raw;
  // Remove empty or punctuation-only bracket/quote shells left behind when paths/gate fields were stripped
  out = out.replace(/\(\s*[,;:、，；：\s]*\s*\)/g, "");
  out = out.replace(/（\s*[,;:、，；：\s]*\s*）/g, "");
  out = out.replace(/\[\s*\]/g, "");
  out = out.replace(/`\s*`/g, "");
  // Collapse horizontal multi-spaces on each line while preserving newlines
  out = out
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+([,.;:!?，。；：！？、）])/g, "$1")
        .replace(/([（(])[ \t]+/g, "$1")
        .replace(/[ \t]+([）)])/g, "$1")
        .replace(/[,;、，；]+[ \t]*([。！？.!?])/g, "$1")
        .replace(/([：:])[ \t]*[,;、，；]*([。！？.!?])/g, "$2")
        .replace(/^\s*[-*•]\s*$/g, "")
        .replace(/^\s*\d+[.)]\s*$/g, "")
        .trimEnd(),
    )
    .join("\n");
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out;
}

function isEmptyBoilerplateLine(line: string): boolean {
  const substantive = line
    .replace(/https?:\/\/\S+/gi, "link")
    .replace(/[\s\-*•.,;:!?/\\()[\]{}"'`~_+=<>|，。；：！？、（）【】《》—…]+/g, " ")
    .trim();
  if (!substantive) return true;
  const stripped = substantive
    .replace(
      /(?:^|\s)(?:已更新|更新了|已修改|修改了|已调整|调整了|已检查|检查了|已验证|验证了|已完成|完成了|完成检查|通过验证|检查|验证|调用|运行|并|与|和|以及|通过|在|中|对|将|把|updated|modified|edited|checked|verified|fixed|passed|via|with|in|on|at|and|or|the|to|for|from|of|by|a|an)(?=\s|$)/gi,
      " ",
    )
    .replace(
      /^(?:已更新|更新了|已修改|修改了|已调整|调整了|已检查|检查了|已验证|验证了|已完成|完成了|完成检查|通过验证|检查|验证|调用|运行|并|与|和|以及|通过|在|中|对|将|把|\s)+$/g,
      "",
    )
    .trim();
  return !stripped;
}

function detectLanguage(text: string, fallback?: "zh" | "en"): "zh" | "en" {
  if (fallback) return fallback;
  const zhCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return zhCount >= 2 ? "zh" : "en";
}

function looksLikeRelativeSourceOrInternalToken(label: string): boolean {
  const unwrapped = label.trim().replace(/^`|`$/g, "").trim();
  if (!unwrapped) return true;
  if (isAbsoluteLocalTarget(unwrapped)) return true;
  RELATIVE_SOURCE_DIR_RE.lastIndex = 0;
  if (RELATIVE_SOURCE_DIR_RE.test(unwrapped)) return true;
  STANDALONE_SOURCE_FILE_RE.lastIndex = 0;
  const fullFileMatch = new RegExp(`^${STANDALONE_SOURCE_FILE_RE.source}$`, "i");
  if (fullFileMatch.test(unwrapped)) return true;
  INTERNAL_TOOL_OR_GATE_TOKEN_RE.lastIndex = 0;
  if (INTERNAL_TOOL_OR_GATE_TOKEN_RE.test(unwrapped)) return true;
  return false;
}

function looksLikeEngineeringDumpOrEmpty(cleaned: string): boolean {
  const trimmed = cleaned.trim();
  if (!trimmed) return true;
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return true;

  // Check if any line is a raw stack trace / diff hunk / JSON dump / POSIX error
  const dumpLines = lines.filter((line) => ENGINEERING_DUMP_LINE_RE.test(line));
  if (dumpLines.length > 0 && dumpLines.length * 2 >= lines.length) {
    return true;
  }

  // Strip punctuation, bullets, and boilerplate connector words to see if meaningful content remains
  const substantive = trimmed
    .replace(/https?:\/\/\S+/gi, "link")
    .replace(/[\s\-*•.,;:!?/\\()[\]{}"'`~_+=<>|，。；：！？、（）【】《》—…]+/g, " ")
    .trim();
  if (!substantive) return true;

  // Short meaningless fragments left after stripping paths/jargon (e.g. "已更新 并", "Updated and")
  const strippedEmptyShell = substantive
    .replace(
      /^(?:已更新|更新了|已修改|修改了|已调整|调整了|已检查|检查了|已验证|验证了|已完成|完成了|并|与|和|以及|通过|在|中|对|将|把|updated|modified|edited|checked|verified|fixed|in|on|via|with|and|or|the|to|for|from|of|by|a|an|\s)+$/i,
      "",
    )
    .trim();
  if (!strippedEmptyShell) return true;

  // If fewer than 2 CJK chars AND fewer than 2 real Latin words remain, treat as empty fragment
  const zhChars = (strippedEmptyShell.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = strippedEmptyShell.match(/[A-Za-z]{2,}/g) ?? [];
  if (zhChars < 2 && latinWords.length < 2) {
    return true;
  }

  return false;
}

/**
 * Builds a concise, truthful 2-5 sentence player-facing natural-language summary from structured
 * turn facts. Never claims gameplay was verified unless `facts.gameplayVerified === true`.
 */
export function buildCreatorFallbackSummary(facts: CreatorTurnFallbackFacts): string {
  const lang = facts.language ?? "zh";
  const safeName = facts.projectName?.trim()
    ? sanitizeLocalPathsForStorage(facts.projectName.trim())
    : undefined;
  const safeIssue = facts.knownIssue?.trim()
    ? sanitizeVisibleErrorMessage(facts.knownIssue.trim(), "creator")
    : undefined;
  const safeControls = facts.controlsHint?.trim()
    ? sanitizeCreatorChatText(facts.controlsHint.trim(), { allowFallback: false })
    : undefined;
  const highlights = (facts.playableHighlights ?? [])
    .map((h) => sanitizeCreatorChatText(h, { allowFallback: false }).trim())
    .filter(Boolean)
    .slice(0, 2);

  if (facts.outcome === "cancelled") {
    return lang === "zh"
      ? "已取消本轮更新，当前游戏仍保留上一版可玩内容。你可以随时调整想法后重新生成。"
      : "This update was cancelled and your previous playable version has been kept. You can adjust your request and try again anytime.";
  }

  if (facts.outcome === "failed" || facts.outcome === "rejected") {
    if (lang === "zh") {
      const s1 = safeName
        ? `本轮对《${safeName}》的更新尚未应用，游戏已安全保留上一个可用版本。`
        : "本轮游戏更新尚未应用，已安全保留上一个可用版本。";
      const s2 = safeIssue
        ? `当前遇到的问题：${safeIssue.replace(/[。.]$/, "")}。`
        : "本轮修改在自动检查中未能通过，因此没有覆盖现有版本。";
      const s3 = "你可以补充或简化本次需求后再试一次。";
      return [s1, s2, s3].join("");
    }
    const s1 = safeName
      ? `This update for ${safeName} was not applied, and your previous playable version is still intact.`
      : "This update was not applied, and your previous playable version is still intact.";
    const s2 = safeIssue
      ? `Current issue: ${safeIssue.replace(/\.$/, "")}.`
      : "The candidate did not pass automated checks, so the existing version was preserved.";
    const s3 = "Try refining or simplifying your request and run it again.";
    return [s1, s2, s3].join(" ");
  }

  // Settled outcome: truthful 3-5 sentences; never claim verified unless `gameplayVerified === true`
  if (lang === "zh") {
    const sentences: string[] = [];
    sentences.push(
      safeName
        ? `已完成《${safeName}》的本轮内容更新。`
        : "已完成本轮游戏内容更新。",
    );
    if (highlights.length > 0) {
      sentences.push(`现在可以体验：${highlights.join("，").replace(/[。.]$/, "")}。`);
    } else if (facts.gameplayVerified) {
      sentences.push("新版本已完成构建与基础试玩检查，可以直接在右侧舞台点击开始体验。");
    } else {
      sentences.push("修改已整理完毕，待预览就绪后可以直接在舞台点击开始体验。");
    }
    if (safeControls) {
      sentences.push(`操作方式：${safeControls.replace(/[。.]$/, "")}。`);
    } else {
      sentences.push("你可以直接通过画面中的开始按钮和键盘或触屏控件上手游玩，并随时重开测试手感。");
    }
    if (safeIssue) {
      sentences.push(`已知限制：${safeIssue.replace(/[。.]$/, "")}。`);
    }
    return sentences.join("");
  }

  const sentences: string[] = [];
  sentences.push(
    safeName
      ? `Finished updating ${safeName} with your requested changes.`
      : "Finished updating the game with your requested changes.",
  );
  if (highlights.length > 0) {
    sentences.push(`You can now try: ${highlights.join(", ").replace(/\.$/, "")}.`);
  } else if (facts.gameplayVerified) {
    sentences.push("The new build passed basic playable checks and is ready to try on the stage.");
  } else {
    sentences.push("The changes are ready and will appear on the stage once preview checks complete.");
  }
  if (safeControls) {
    sentences.push(`Controls: ${safeControls.replace(/\.$/, "")}.`);
  } else {
    sentences.push("Press Start on the stage to play with keyboard or touch controls, and restart anytime to test the feel.");
  }
  if (safeIssue) {
    sentences.push(`Known limitation: ${safeIssue.replace(/\.$/, "")}.`);
  }
  return sentences.join(" ");
}

/**
 * Full Creator-facing natural-language projection.
 * Removes `file:` links, staging/local absolute paths, relative source filenames, code fences,
 * function calls, and internal tool/gate identifiers while preserving product names, natural
 * player phrasing, and safe external `http(s)://` links.
 * Optionally falls back to truthful 3-5 sentence natural language from structured facts if the
 * remaining text is empty or still looks like an engineering dump.
 */
export function sanitizeCreatorChatText(
  text: string,
  options?: CreatorChatSanitizeOptions,
): string {
  const raw = text ?? "";
  if (!raw.trim()) {
    if (options?.fallbackFacts && options.allowFallback !== false) {
      return buildCreatorFallbackSummary(options.fallbackFacts);
    }
    return "";
  }

  const scrubbed = scrubCredentialPatterns(raw);

  // 1. Protect safe external http(s) URLs (both bare and Markdown links) before stripping code/filenames.
  const externalPlaceholders: string[] = [];
  const stashExternal = (value: string): string => {
    const idx = externalPlaceholders.push(value) - 1;
    return `\u0000PMEXT${idx}\u0000`;
  };
  const restoreExternal = (value: string): string =>
    value.replace(/\u0000PMEXT(\d+)\u0000/g, (_full, idxStr: string) => externalPlaceholders[Number(idxStr)] ?? "");

  // 2. Strip fenced code blocks completely (including unclosed trailing code fences).
  let out = scrubbed.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, "\n");
  out = out.replace(/```[^\n]*/g, "");

  // Protect safe external Markdown links `[label](https://...)` first (cleaning label recursively if needed).
  out = out.replace(
    /\[([^\r\n\]]+)\]\([ \t]*(https?:\/\/[^\s)]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/gi,
    (_full, rawLabel: string, url: string) => {
      const cleanLabel = rawLabel.trim();
      return stashExternal(`[${cleanLabel}](${url})`);
    },
  );
  // Protect bare safe external http(s) URLs.
  out = out.replace(SAFE_EXTERNAL_URL_RE, (url) => stashExternal(url));

  // 3. Rewrite Markdown links pointing to staging/local/source paths: keep ONLY human label (drop path!).
  out = out.replace(
    MARKDOWN_LINK_RE,
    (full, rawLabel: string, angleUrl: string | undefined, bareUrl: string | undefined) => {
      const target = (angleUrl ?? bareUrl ?? "").trim();
      if (/^\u0000PMEXT\d+\u0000$/.test(target)) return full;
      const isStaging = extractStagingRelativeTarget(target) !== null;
      const isLocal = isAbsoluteLocalTarget(target);
      const isSource = looksLikeRelativeSourceOrInternalToken(target);
      if (!isStaging && !isLocal && !isSource) return full;
      const cleanedLabel = sanitizeLocalPathsForStorage(rawLabel).trim();
      if (!cleanedLabel || looksLikeRelativeSourceOrInternalToken(cleanedLabel)) {
        return "";
      }
      return cleanedLabel;
    },
  );

  // 4. Strip all staging paths, `file:` URLs, and local absolute paths (POSIX/Win/UNC/quoted/truncated).
  out = sanitizeLocalPathsForStorage(out);

  // 5. Strip inline code spans that hold paths, filenames, code calls, JSON, or internal identifiers;
  // preserve simple player control keycaps like `WASD` or `Space`.
  out = out.replace(/`([^`\r\n]+)`/g, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return "";
    if (SAFE_KEYCAP_CODE_RE.test(trimmed)) return trimmed;
    if (
      looksLikeRelativeSourceOrInternalToken(trimmed) ||
      /[\\/{}()=:]/.test(trimmed) ||
      /_/.test(trimmed) ||
      /[a-z][A-Z]/.test(trimmed)
    ) {
      return "";
    }
    return trimmed;
  });

  // 6. Strip relative source file paths, standalone source filenames, internal gate k=v, tool/gate names, and code calls.
  out = out.replace(INTERNAL_WINDOW_OR_BTN_RE, "");
  out = out.replace(INTERNAL_GATE_KV_RE, "");
  out = out.replace(CODE_CALL_EXPRESSION_RE, "");
  out = out.replace(RELATIVE_SOURCE_DIR_RE, "");
  out = out.replace(STANDALONE_SOURCE_FILE_RE, "");
  out = out.replace(INTERNAL_TOOL_OR_GATE_TOKEN_RE, "");

  // 7. Restore protected safe external http(s) URLs, drop lines reduced to empty connector shells, and polish whitespace.
  out = restoreExternal(out);
  out = cleanupResidualPunctuation(out);
  out = out
    .split("\n")
    .filter((line) => !isEmptyBoilerplateLine(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 8. If empty or still engineering noise, use truthful structured fallback when allowed.
  if (looksLikeEngineeringDumpOrEmpty(out)) {
    if (options?.fallbackFacts && options.allowFallback !== false) {
      return buildCreatorFallbackSummary({
        ...options.fallbackFacts,
        language: detectLanguage(raw, options.fallbackFacts.language),
      });
    }
    return "";
  }

  return out;
}

/**
 * Sanitizes visible error messages without destroying clean diagnostic messages like
 * `"HTTP 503 unavailable"` or `"Inspected the resumed brief"`.
 */
export function sanitizeVisibleErrorMessage(
  message: string,
  mode: ChatSanitizeMode = "storage",
): string {
  if (!message) return message;
  const scrubbed = scrubCredentialPatterns(message);
  let out = sanitizeLocalPathsForStorage(scrubbed);
  if (mode === "creator") {
    out = out.replace(INTERNAL_WINDOW_OR_BTN_RE, "");
    out = out.replace(INTERNAL_GATE_KV_RE, "");
    out = out.replace(RELATIVE_SOURCE_DIR_RE, "");
    out = out.replace(STANDALONE_SOURCE_FILE_RE, "");
    out = out.replace(INTERNAL_TOOL_OR_GATE_TOKEN_RE, "");
    out = cleanupResidualPunctuation(out);
    if (!out.trim()) {
      const lang = detectLanguage(message);
      return lang === "zh" ? "本轮执行遇到异常，请稍后重试。" : "The turn encountered an error. Please try again.";
    }
  }
  return out;
}

/**
 * Sanitizes a single-line summary BEFORE truncating to `maxChars` so truncation never cuts a
 * `file://` URL or staging path in half.
 */
export function sanitizeVisibleSummaryLine(
  text: string,
  maxChars = 140,
  mode: ChatSanitizeMode = "storage",
): string {
  if (!text) return "";
  const sanitized = mode === "creator"
    ? sanitizeCreatorChatText(text, { allowFallback: false })
    : sanitizeLocalPathsForStorage(text);
  const firstLine = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  if (firstLine.length <= maxChars) return firstLine;
  return firstLine.slice(0, maxChars).trimEnd();
}

/**
 * Sanitizes persisted or displayed `ChatHistoryItem` records.
 * Strictly preserves `role === "user"` messages verbatim.
 */
export function sanitizeVisibleChatItems(
  items: readonly ChatHistoryItem[],
  mode: ChatSanitizeMode = "storage",
): ChatHistoryItem[] {
  return items.map((item) => {
    if (item.role === "user") {
      return item;
    }
    const cleanFn = (val: string) =>
      mode === "creator"
        ? sanitizeCreatorChatText(val, {
            fallbackFacts: {
              outcome: "settled",
              gameplayVerified: false,
              language: detectLanguage(val),
            },
          })
        : sanitizeLocalPathsForStorage(val);
    const cleanedText = cleanFn(item.text);
    const cleanedToolSummary = item.toolSummary
      ? cleanFn(item.toolSummary)
      : undefined;
    if (cleanedText === item.text && cleanedToolSummary === item.toolSummary) {
      return item;
    }
    return {
      ...item,
      text: cleanedText,
      ...(cleanedToolSummary !== undefined ? { toolSummary: cleanedToolSummary } : {}),
    };
  });
}

function sanitizeAssistantTextForSnapshot(
  text: string,
  mode: ChatSanitizeMode,
  maxChars?: number,
): string {
  const cleaned =
    mode === "creator"
      ? sanitizeCreatorChatText(text, {
          fallbackFacts: {
            outcome: "settled",
            gameplayVerified: false,
            language: detectLanguage(text),
          },
        })
      : sanitizeLocalPathsForStorage(text);
  if (maxChars !== undefined && cleaned.length > maxChars) {
    return cleaned.slice(0, maxChars).trimEnd();
  }
  return cleaned;
}

/**
 * Selectively sanitizes known human-visible assistant text fields inside a `SessionSnapshot`
 * (ACP / Codex / Claude / OpenCode `transcript` & `summary`, Pi SDK assistant text blocks &
 * compaction summaries) WITHOUT recursively rewriting arbitrary snapshot fields or breaking
 * `cliSessionId`, `activeLeafId`, `toolCall` payloads, user messages, or fork/restore state.
 */
export function sanitizeSessionSnapshotVisibleText(
  snapshot: SessionSnapshot,
  mode: ChatSanitizeMode = "storage",
): SessionSnapshot {
  if (
    snapshot.adapterKind === "acp-cli" ||
    snapshot.adapterKind === "codex-cli" ||
    snapshot.adapterKind === "claude-code" ||
    snapshot.adapterKind === "opencode"
  ) {
    let payload: unknown;
    try {
      payload = JSON.parse(snapshot.payloadJson);
    } catch {
      return snapshot;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return snapshot;
    }
    const record = payload as Record<string, unknown>;
    let changed = false;
    const nextRecord: Record<string, unknown> = { ...record };

    if (typeof record.summary === "string") {
      const cleanedSummary = sanitizeAssistantTextForSnapshot(record.summary, mode);
      if (cleanedSummary !== record.summary) {
        nextRecord.summary = cleanedSummary;
        changed = true;
      }
    }

    for (const listKey of ["transcript", "messages", "turns", "history"] as const) {
      const list = record[listKey];
      if (!Array.isArray(list)) continue;
      let listChanged = false;
      const nextList = list.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const entryRec = entry as Record<string, unknown>;
        if (entryRec.role !== "assistant") return entry;
        let entryChanged = false;
        const nextEntry: Record<string, unknown> = { ...entryRec };
        for (const textKey of ["text", "content", "summary"] as const) {
          const val = entryRec[textKey];
          if (typeof val === "string") {
            const cleaned = sanitizeAssistantTextForSnapshot(val, mode, 1200);
            if (cleaned !== val) {
              nextEntry[textKey] = cleaned;
              entryChanged = true;
            }
          }
        }
        if (entryChanged) {
          listChanged = true;
          return nextEntry;
        }
        return entry;
      });
      if (listChanged) {
        nextRecord[listKey] = nextList;
        changed = true;
      }
    }

    if (!changed) return snapshot;
    return {
      ...snapshot,
      payloadJson: JSON.stringify(nextRecord),
    };
  }

  if (snapshot.adapterKind === "pi-sdk") {
    let entries: unknown;
    try {
      entries = JSON.parse(snapshot.entriesJson);
    } catch {
      return snapshot;
    }
    if (!Array.isArray(entries)) return snapshot;
    let changed = false;
    const nextEntries = entries.map((rawEntry) => {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return rawEntry;
      const entry = rawEntry as Record<string, unknown>;
      if (entry.type === "compaction" && typeof entry.summary === "string") {
        const cleaned = sanitizeAssistantTextForSnapshot(entry.summary, mode);
        if (cleaned !== entry.summary) {
          changed = true;
          return { ...entry, summary: cleaned };
        }
        return rawEntry;
      }
      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || Array.isArray(entry.message)) {
        return rawEntry;
      }
      const msg = entry.message as Record<string, unknown>;
      if (msg.role !== "assistant") return rawEntry;

      if (typeof msg.content === "string") {
        const cleaned = sanitizeAssistantTextForSnapshot(msg.content, mode);
        if (cleaned !== msg.content) {
          changed = true;
          return { ...entry, message: { ...msg, content: cleaned } };
        }
        return rawEntry;
      }
      if (Array.isArray(msg.content)) {
        let contentChanged = false;
        const nextContent = msg.content.map((blk) => {
          if (!blk || typeof blk !== "object" || Array.isArray(blk)) return blk;
          const b = blk as Record<string, unknown>;
          // Only sanitize assistant text blocks; strictly preserve toolCall / thinking / toolResult payloads!
          if (b.type === "text" && typeof b.text === "string") {
            const cleaned = sanitizeAssistantTextForSnapshot(b.text, mode);
            if (cleaned !== b.text) {
              contentChanged = true;
              return { ...b, text: cleaned };
            }
          }
          return blk;
        });
        if (contentChanged) {
          changed = true;
          return { ...entry, message: { ...msg, content: nextContent } };
        }
      }
      return rawEntry;
    });
    if (!changed) return snapshot;
    return {
      ...snapshot,
      entriesJson: JSON.stringify(nextEntries),
    };
  }

  return snapshot;
}

function isPotentialFileSchemePrefix(token: string): boolean {
  const lower = token.toLowerCase();
  if (!lower) return false;
  if ("file://".startsWith(lower)) return true;
  if (lower.startsWith("file:")) return true;
  return false;
}

function isPotentialPathStarterAt(buf: string, idx: number, mode: ChatSanitizeMode): boolean {
  const ch = buf[idx]!;
  const atBoundary = idx === 0 || STAGING_ROOT_BOUNDARY_RE.test(buf[idx - 1]!);
  if (!atBoundary) return false;

  // `file:` or prefix `f`/`fi`/`fil`/`file`
  const rest = buf.slice(idx);
  if (/^f(?:i(?:l(?:e(?::(?:\/.*)?)?)?)?)?$/i.test(rest)) return true;
  if (/^file:/i.test(rest)) return true;

  // POSIX root `/` or `~` or `$HOME`
  if (ch === "/" || ch === "\\" || ch === "~" || ch === "$") return true;

  // Windows drive letter `C`, `C:`, `C:\`, `C:/`
  if (/^[A-Za-z](?::(?:[/\\].*)?)?$/.test(rest) || /^[A-Za-z]:[/\\]/.test(rest)) return true;

  // Creator mode also holds trailing ASCII tokens that could become source filenames or internal identifiers
  if (mode === "creator" && /^[A-Za-z0-9_.#-]+$/.test(rest)) return true;

  return false;
}

/**
 * Computes the largest prefix index `0..buf.length` that is guaranteed not to contain an unclosed
 * Markdown link/autolink/code span/fence or an in-progress local/staging path token.
 */
function findSafeStreamEmitBoundary(buf: string, mode: ChatSanitizeMode): number {
  let limit = buf.length;

  // 1. Scan structural Markdown / quote constructs from left to right.
  let i = 0;
  let inCodeFence = false;
  let codeFenceStart = -1;
  let inInlineCode = false;
  let inlineCodeStart = -1;
  let openBracketStart = -1;
  let awaitingLinkParenAt = -1;
  let inLinkParen = false;
  let openAngleStart = -1;
  let openQuoteChar: '"' | "'" | null = null;
  let openQuoteStart = -1;

  while (i < buf.length) {
    const ch = buf[i]!;

    // Code fence ```
    if (!inInlineCode && buf.startsWith("```", i)) {
      if (!inCodeFence) {
        inCodeFence = true;
        codeFenceStart = i;
      } else {
        inCodeFence = false;
        codeFenceStart = -1;
      }
      i += 3;
      continue;
    }
    if (inCodeFence) {
      i += 1;
      continue;
    }

    // Trailing 1-2 backticks at very end of buffer might become ```
    if (!inInlineCode && ch === "`" && i >= buf.length - 2 && /^`+$/.test(buf.slice(i))) {
      limit = Math.min(limit, i);
      break;
    }

    // Inline code `...`
    if (ch === "`") {
      if (!inInlineCode) {
        inInlineCode = true;
        inlineCodeStart = i;
      } else {
        inInlineCode = false;
        inlineCodeStart = -1;
      }
      i += 1;
      continue;
    }
    if (inInlineCode) {
      if (ch === "\n") {
        // Inline code doesn't span paragraphs; close safely at newline
        inInlineCode = false;
        inlineCodeStart = -1;
      }
      i += 1;
      continue;
    }

    // Markdown link `[label](url)`
    if (inLinkParen) {
      if (ch === ")" || ch === "\n") {
        inLinkParen = false;
        openBracketStart = -1;
      }
      i += 1;
      continue;
    }
    if (awaitingLinkParenAt >= 0) {
      if (ch === "(") {
        inLinkParen = true;
        awaitingLinkParenAt = -1;
        i += 1;
        continue;
      }
      // Not a markdown link `[foo]` followed by non-`(`
      openBracketStart = -1;
      awaitingLinkParenAt = -1;
    }
    if (openBracketStart >= 0) {
      if (ch === "]") {
        awaitingLinkParenAt = i;
      } else if (ch === "\n") {
        openBracketStart = -1;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      openBracketStart = i;
      i += 1;
      continue;
    }

    // Angle-bracket autolink `<...>`
    if (openAngleStart >= 0) {
      if (ch === ">" || ch === "\n") {
        openAngleStart = -1;
      }
      i += 1;
      continue;
    }
    if (ch === "<") {
      openAngleStart = i;
      i += 1;
      continue;
    }

    // Quoted path `"..."` or `'...'` (only hold if it might be a path/file URL)
    if (openQuoteChar !== null) {
      if (ch === openQuoteChar || ch === "\n") {
        openQuoteChar = null;
        openQuoteStart = -1;
      }
      i += 1;
      continue;
    }
    if (
      (ch === '"' || ch === "'") &&
      (i === 0 || STAGING_ROOT_BOUNDARY_RE.test(buf[i - 1]!))
    ) {
      // Peek ahead: if remaining tail inside quote is empty or looks like a path starter, track it
      const nextSlice = buf.slice(i + 1);
      if (
        !nextSlice ||
        /^(?:f(?:i(?:l(?:e(?::.*)?)?)?)?|[A-Za-z](?::.*)?|[/\\~$])/.test(nextSlice)
      ) {
        openQuoteChar = ch;
        openQuoteStart = i;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  if (inCodeFence && codeFenceStart >= 0) limit = Math.min(limit, codeFenceStart);
  if (inInlineCode && inlineCodeStart >= 0) limit = Math.min(limit, inlineCodeStart);
  if ((openBracketStart >= 0 || awaitingLinkParenAt >= 0 || inLinkParen) && openBracketStart >= 0) {
    limit = Math.min(limit, openBracketStart);
  }
  if (openAngleStart >= 0) limit = Math.min(limit, openAngleStart);
  if (openQuoteChar !== null && openQuoteStart >= 0) limit = Math.min(limit, openQuoteStart);

  // 2. Inspect the current trailing line up to `limit` for any active local/staging path starter
  // that hasn't hit a hard terminator yet (crucial for paths with spaces like `Application Support`).
  const prefix = buf.slice(0, limit);
  const lastHardBreak = Math.max(
    prefix.lastIndexOf("\n"),
    prefix.lastIndexOf("。"),
    prefix.lastIndexOf("，"),
    prefix.lastIndexOf("；"),
    prefix.lastIndexOf("！"),
    prefix.lastIndexOf("？"),
    prefix.lastIndexOf("、"),
    prefix.lastIndexOf("）"),
    prefix.lastIndexOf(","),
    prefix.lastIndexOf(";"),
    prefix.lastIndexOf("!"),
    prefix.lastIndexOf("?"),
    prefix.lastIndexOf(")"),
    prefix.lastIndexOf(">"),
  );
  const lineSegmentStart = lastHardBreak + 1;
  const lineSegment = prefix.slice(lineSegmentStart);

  // Check for an active path starter anywhere inside `lineSegment` (outside `https?://` URLs).
  // Mask `https?://...` tokens inside `lineSegment` first so `https://example.com/Users` doesn't hold.
  const maskedLine = lineSegment.replace(/https?:\/\/[^\s)'"\]`<>，。；：！？、）]+/gi, (m) => " ".repeat(m.length));

  const activeStarterRe =
    /(?:^|[\s(`"'[<=,:;：，。、！？（）【】《》])(file:|\/[A-Za-z0-9._-]+\/|~\/|\$HOME\/|[A-Za-z]:[/\\]|\\\\|\/\/)/gi;
  let starterMatch: RegExpExecArray | null;
  while ((starterMatch = activeStarterRe.exec(maskedLine)) !== null) {
    const tokenOffset = starterMatch.index + starterMatch[0].length - starterMatch[1]!.length;
    const absIdx = lineSegmentStart + tokenOffset;
    if (!isPrecededByUriScheme(prefix, absIdx)) {
      limit = Math.min(limit, absIdx);
      break;
    }
  }

  // 3. Check the immediate trailing non-boundary token at `limit` for partial prefixes
  // (e.g., `f`, `fi`, `fil`, `file`, `file:`, `C`, `C:`, `/`, `\`, `~`, `$`, `/U`, `/Us`, etc.).
  const safePrefix = buf.slice(0, limit);
  let tokenStart = safePrefix.length;
  while (tokenStart > 0) {
    const prev = safePrefix[tokenStart - 1]!;
    if (/[\u4e00-\u9fff)\]>]/.test(prev)) break;
    if (prev === ":") {
      // Keep `:` attached when it belongs to `file:`, `http:`, `https:`, or a Windows drive prefix `C:`
      const beforeColon = safePrefix.slice(0, tokenStart - 1);
      if (/(?:^|[\s(`"'[<=,:;：，。、！？（）【】《》\u4e00-\u9fff])(?:https?|file|[A-Za-z])$/i.test(beforeColon)) {
        tokenStart -= 1;
        continue;
      }
      break;
    }
    if (STAGING_ROOT_BOUNDARY_RE.test(prev)) break;
    tokenStart -= 1;
  }
  const trailingToken = safePrefix.slice(tokenStart);
  if (trailingToken) {
    // Never hold a completed `https://...` URL that doesn't end in a trailing dot/ambiguous char,
    // EXCEPT hold if `trailingToken` could be a prefix of `file:`, drive, POSIX/UNC root, or creator code token.
    if (
      !/^https?:\/\//i.test(trailingToken) &&
      (isPotentialFileSchemePrefix(trailingToken) ||
        isPotentialPathStarterAt(safePrefix, tokenStart, mode) ||
        /^(?:\/[A-Za-z0-9._-]*|\\.*|~.*|\$[A-Za-z_]*|[A-Za-z]:?)$/.test(trailingToken))
    ) {
      limit = Math.min(limit, tokenStart);
    }
  }

  return Math.max(0, limit);
}

/**
 * Deterministic safe-prefix streaming gate for chat/plan/enhance text streams.
 * Holds unclosed Markdown constructs and potential local/staging path prefixes until a safe
 * boundary is reached, sanitizes before emitting, and discards buffered fragments on cancel/abort.
 */
export class SafePrefixStreamBuffer {
  private buffer = "";
  private closed = false;
  private flushed = false;
  private emittedAny = false;

  constructor(private readonly mode: ChatSanitizeMode = "storage") {}

  push(chunk: string): string {
    if (this.closed || !chunk) return "";
    this.buffer += chunk;
    const safeEnd = findSafeStreamEmitBoundary(this.buffer, this.mode);
    if (safeEnd <= 0) return "";
    const rawReady = this.buffer.slice(0, safeEnd);
    this.buffer = this.buffer.slice(safeEnd);
    const sanitized = this.sanitizePiece(rawReady);
    if (sanitized) this.emittedAny = true;
    return sanitized;
  }

  flush(): string {
    if (this.closed || this.flushed) return "";
    this.flushed = true;
    const remaining = this.buffer;
    this.buffer = "";
    if (!remaining) return "";
    const sanitized = this.sanitizePiece(remaining);
    if (sanitized) this.emittedAny = true;
    return sanitized;
  }

  discard(): void {
    this.closed = true;
    this.buffer = "";
  }

  hasEmitted(): boolean {
    return this.emittedAny;
  }

  private sanitizePiece(piece: string): string {
    if (!piece) return "";
    if (this.mode === "creator") {
      return sanitizeCreatorChatText(piece, { allowFallback: false });
    }
    return sanitizeLocalPathsForStorage(piece);
  }
}
