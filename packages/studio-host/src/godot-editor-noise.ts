import path from "node:path";
import { createRestrictedWorkspaceOps, type VerifiedSourceSnapshot } from "@pressmake/core";
import { decodeUtf8, listTrackedSourceFiles, sha256FileStreaming } from "@pressmake/protocol/node";

const MAX_IMPORT_SIDECAR_BYTES = 64 * 1024;
const MAX_UID_SIDECAR_BYTES = 512;
const MAX_PROJECT_GODOT_BYTES = 256 * 1024;
const GODOT_UID_RE = /^uid:\/\/[A-Za-z0-9_-]{3,128}\s*$/;
const GODOT_MINOR_VERSION_RE = /^"4\.\d+"$/;
const ALLOWED_COMPAT_SECTIONS = new Set(["animation", "rendering", "editor", "physics", "gui"]);

interface ParsedGodotIni {
  topLevel: Map<string, string>;
  sections: Map<string, Map<string, string>>;
}

function parseGodotProjectIni(text: string): ParsedGodotIni | null {
  const topLevel = new Map<string, string>();
  const sections = new Map<string, Map<string, string>>();
  let currentSection: Map<string, string> | null = null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1).trim();
      if (!name) return null;
      let sec = sections.get(name);
      if (!sec) {
        sec = new Map<string, string>();
        sections.set(name, sec);
      }
      currentSection = sec;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) return null;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key) return null;
    if (currentSection) {
      currentSection.set(key, value);
    } else {
      topLevel.set(key, value);
    }
  }
  return { topLevel, sections };
}

function isFeaturesOnlyMinorVersionBump(baseVal: string, liveVal: string): boolean {
  const matchBase = /^PackedStringArray\((.*)\)$/.exec(baseVal.trim());
  const matchLive = /^PackedStringArray\((.*)\)$/.exec(liveVal.trim());
  if (!matchBase || !matchLive) return false;
  const parseItems = (raw: string): string[] =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const baseItems = parseItems(matchBase[1]!);
  const liveItems = parseItems(matchLive[1]!);
  if (baseItems.length !== liveItems.length || baseItems.length === 0) return false;
  let versionBumps = 0;
  for (let i = 0; i < baseItems.length; i++) {
    if (baseItems[i] === liveItems[i]) continue;
    if (GODOT_MINOR_VERSION_RE.test(baseItems[i]!) && GODOT_MINOR_VERSION_RE.test(liveItems[i]!)) {
      versionBumps++;
      continue;
    }
    return false;
  }
  return versionBumps <= 1;
}

/**
 * Returns true strictly when two `project.godot` files differ ONLY in harmless metadata
 * that Godot 4.x Editor automatically rewrites on project open (editor header comments,
 * `config/features` Godot 4.x minor version bump, or auto-added `compatibility/*` defaults).
 * Any functional change (project name, main scene, icon, display, renderer, input, autoload)
 * returns false so genuine user edits are NEVER ignored.
 */
export function isHarmlessGodotProjectMetadataOnlyDiff(
  baselineText: string,
  liveText: string,
): boolean {
  const base = parseGodotProjectIni(baselineText);
  const live = parseGodotProjectIni(liveText);
  if (!base || !live) return false;

  if (base.topLevel.size !== live.topLevel.size) return false;
  for (const [k, v] of base.topLevel) {
    if (live.topLevel.get(k) !== v) return false;
  }

  for (const [secName, baseSec] of base.sections) {
    const liveSec = live.sections.get(secName);
    if (!liveSec) return false;
    for (const [k, baseVal] of baseSec) {
      const liveVal = liveSec.get(k);
      if (liveVal === undefined) return false;
      if (liveVal === baseVal) continue;
      if (secName === "application" && k === "config/features") {
        if (!isFeaturesOnlyMinorVersionBump(baseVal, liveVal)) return false;
        continue;
      }
      return false;
    }
  }

  for (const [secName, liveSec] of live.sections) {
    const baseSec = base.sections.get(secName);
    for (const [k] of liveSec) {
      if (baseSec?.has(k)) continue;
      if (ALLOWED_COMPAT_SECTIONS.has(secName) && k.startsWith("compatibility/")) {
        continue;
      }
      return false;
    }
  }

  return true;
}

/**
 * Inspects a Godot 4 workspace against a committed baseline snapshot and returns true ONLY
 * if EVERY single difference on disk is a harmless Godot Editor auto-generated side-effect:
 *   1) Newly added `<existingFile>.import` starting with `[remap]`
 *   2) Newly added `<existingFile>.uid` containing a single `uid://...` token
 *   3) `project.godot` metadata-only upgrade (comments / 4.x version bump / compatibility/* defaults)
 *
 * Deletions, symlinks, unknown files, or ANY edit to game scenes/scripts/assets return false.
 */
export async function isPureGodotEditorSideEffect(
  workspaceDir: string,
  baselineSnapshot: VerifiedSourceSnapshot,
  signal?: AbortSignal,
): Promise<boolean> {
  const baselineByPath = new Map(baselineSnapshot.files.map((f) => [f.path, f]));
  let livePaths: string[];
  try {
    livePaths = await listTrackedSourceFiles(workspaceDir, signal);
  } catch {
    return false;
  }

  const liveSet = new Set(livePaths);
  for (const basePath of baselineByPath.keys()) {
    if (!liveSet.has(basePath)) {
      return false;
    }
  }

  const ops = createRestrictedWorkspaceOps(workspaceDir);
  let foundAnyDiff = false;

  for (const relPath of livePaths) {
    signal?.throwIfAborted();
    const baseEntry = baselineByPath.get(relPath);
    if (!baseEntry) {
      foundAnyDiff = true;
      if (relPath.endsWith(".import")) {
        const sibling = relPath.slice(0, -".import".length);
        if (!baselineByPath.has(sibling)) return false;
        const bytes = await ops
          .readBytes(relPath, { maxFileBytes: MAX_IMPORT_SIDECAR_BYTES, ...(signal ? { signal } : {}) })
          .catch(() => null);
        if (!bytes) return false;
        const text = decodeUtf8(bytes).trimStart();
        if (!text.startsWith("[remap]")) return false;
        continue;
      }
      if (relPath.endsWith(".uid")) {
        const sibling = relPath.slice(0, -".uid".length);
        if (!baselineByPath.has(sibling)) return false;
        const bytes = await ops
          .readBytes(relPath, { maxFileBytes: MAX_UID_SIDECAR_BYTES, ...(signal ? { signal } : {}) })
          .catch(() => null);
        if (!bytes) return false;
        const text = decodeUtf8(bytes).trim();
        if (!GODOT_UID_RE.test(text)) return false;
        continue;
      }
      return false;
    }

    const liveHash = await sha256FileStreaming(path.join(workspaceDir, relPath), signal).catch(() => null);
    if (!liveHash) return false;
    if (liveHash.sha256Hex === baseEntry.sha256Hex && liveHash.bytes === baseEntry.bytes) {
      continue;
    }

    foundAnyDiff = true;
    if (relPath.endsWith(".import")) {
      const sibling = relPath.slice(0, -".import".length);
      if (!baselineByPath.has(sibling)) return false;
      const bytes = await ops
        .readBytes(relPath, { maxFileBytes: MAX_IMPORT_SIDECAR_BYTES, ...(signal ? { signal } : {}) })
        .catch(() => null);
      if (!bytes || !decodeUtf8(bytes).trimStart().startsWith("[remap]")) return false;
      continue;
    }
    if (relPath.endsWith(".uid")) {
      const sibling = relPath.slice(0, -".uid".length);
      if (!baselineByPath.has(sibling)) return false;
      const bytes = await ops
        .readBytes(relPath, { maxFileBytes: MAX_UID_SIDECAR_BYTES, ...(signal ? { signal } : {}) })
        .catch(() => null);
      if (!bytes || !GODOT_UID_RE.test(decodeUtf8(bytes).trim())) return false;
      continue;
    }
    if (relPath !== "project.godot") {
      return false;
    }
    const baseBytes = await baselineSnapshot.readFile("project.godot", MAX_PROJECT_GODOT_BYTES).catch(() => null);
    const liveBytes = await ops
      .readBytes("project.godot", { maxFileBytes: MAX_PROJECT_GODOT_BYTES, ...(signal ? { signal } : {}) })
      .catch(() => null);
    if (!baseBytes || !liveBytes) return false;
    if (!isHarmlessGodotProjectMetadataOnlyDiff(decodeUtf8(baseBytes), decodeUtf8(liveBytes))) {
      return false;
    }
  }

  return foundAnyDiff;
}
