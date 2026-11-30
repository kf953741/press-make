import { createHash } from "node:crypto";
import { lstat, opendir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import {
  SandboxViolationError,
  assertNoSymlinkPath,
  isOutsideRoot,
  readRegularFileBounded,
} from "./sandbox.js";

export const PLUGIN_MANIFEST_FILENAME = "pressmake-plugin.json";
export const PLUGIN_SCHEMA_VERSION = 1 as const;
export const MAX_PLUGIN_MANIFEST_BYTES = 128 * 1024;
export const MAX_DISCOVERED_PLUGINS = 64;
const MAX_CONTRIBUTION_TREE_DEPTH = 16;
const MAX_CONTRIBUTION_ENTRIES = 4096;

export const PLUGIN_PERMISSIONS = [
  "read:workspace",
  "read:assets",
  "network:export",
  "network:deploy",
  "network:media",
  "ui:panel",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export type PluginEngineId = "phaser-2d" | "three-3d" | "godot-4";
export type PluginAssetGeneratorKind = "image" | "sfx" | "music" | "tts" | "model3d";

export interface PluginTemplateContribution {
  id: string;
  name: string;
  engine: PluginEngineId;
  entryPath: string;
  description?: string;
  tags?: string[];
}

export interface PluginSkillContribution {
  slug: string;
  entryPath: string;
  description?: string;
}

export interface PluginExportTargetContribution {
  id: string;
  name: string;
  entryPath: string;
  description?: string;
}

export interface PluginDeployProviderContribution {
  id: string;
  name: string;
  entryPath: string;
  description?: string;
}

export interface PluginAssetGeneratorContribution {
  id: string;
  name: string;
  kind: PluginAssetGeneratorKind;
  entryPath: string;
  description?: string;
}

export interface PluginContributes {
  templates?: PluginTemplateContribution[];
  skills?: PluginSkillContribution[];
  exportTargets?: PluginExportTargetContribution[];
  deployProviders?: PluginDeployProviderContribution[];
  assetGenerators?: PluginAssetGeneratorContribution[];
}

export interface PluginManifestV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  license?: string;
  homepage?: string;
  minPressMakeVersion?: string;
  permissions: PluginPermission[];
  contributes: PluginContributes;
}

export interface LoadedPluginManifest {
  manifest: PluginManifestV1;
  pluginDir: string;
  manifestPath: string;
  manifestSha256: string;
  resolvedEntries: Readonly<Record<string, string>>;
}

export interface PluginDiscoveryIssue {
  rootDir: string;
  pluginDir?: string;
  pluginId?: string;
  code: "invalid_manifest" | "sandbox_violation" | "missing_entry" | "duplicate_id" | "io_error";
  message: string;
}

export interface DiscoverPluginManifestsResult {
  plugins: LoadedPluginManifest[];
  issues: PluginDiscoveryIssue[];
}

export class PluginManifestValidationError extends Error {
  readonly code: "INVALID_PLUGIN_MANIFEST" | "PLUGIN_ENTRY_INVALID";
  readonly issues: readonly string[];

  constructor(
    message: string,
    issues: readonly string[],
    code: "INVALID_PLUGIN_MANIFEST" | "PLUGIN_ENTRY_INVALID" = "INVALID_PLUGIN_MANIFEST",
  ) {
    super(message);
    this.name = "PluginManifestValidationError";
    this.code = code;
    this.issues = issues;
  }
}

const KEBAB_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const ALLOWED_PERMISSIONS = new Set<string>(PLUGIN_PERMISSIONS);
const ALLOWED_ENGINES = new Set<string>(["phaser-2d", "three-3d", "godot-4"]);
const ALLOWED_ASSET_GEN_KINDS = new Set<string>(["image", "sfx", "music", "tts", "model3d"]);
const ALLOWED_TOP_KEYS = new Set<string>([
  "schemaVersion",
  "id",
  "name",
  "version",
  "description",
  "author",
  "license",
  "homepage",
  "minPressMakeVersion",
  "permissions",
  "contributes",
]);
const ALLOWED_CONTRIB_KEYS = new Set<string>([
  "templates",
  "skills",
  "exportTargets",
  "deployProviders",
  "assetGenerators",
]);
const FORBIDDEN_PROTO_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PATH_SEGMENTS = new Set<string>([".git", ".pressmake", "node_modules"]);
const EXECUTABLE_EXTENSIONS = new Set<string>([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".sh",
  ".bash",
  ".zsh",
  ".bat",
  ".cmd",
  ".command",
  ".ps1",
  ".psm1",
  ".com",
  ".msi",
  ".vbs",
  ".wsf",
  ".gd",
  ".gdextension",
  ".jar",
  ".scr",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".node",
  ".wasm",
  ".py",
  ".rb",
  ".php",
  ".pl",
]);
const DECLARATIVE_CONFIG_EXTENSIONS = new Set<string>([".json", ".yaml", ".yml"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function scanForForbiddenKeys(value: unknown, pathLabel: string, errors: string[]): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanForForbiddenKeys(value[i], `${pathLabel}[${i}]`, errors);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        errors.push(`Forbidden prototype key "${key}" at ${pathLabel}`);
        continue;
      }
      scanForForbiddenKeys((value as Record<string, unknown>)[key], `${pathLabel}.${key}`, errors);
    }
  }
}

function validateKebabId(raw: unknown, fieldPath: string, errors: string[]): string {
  if (typeof raw !== "string") {
    errors.push(`${fieldPath} must be a string`);
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 64 || !KEBAB_ID_RE.test(trimmed)) {
    errors.push(`${fieldPath} must be 2..64 lowercase kebab-case characters (got "${raw}")`);
    return "";
  }
  return trimmed;
}

function validateSafeDeclarativeEntryPath(
  raw: unknown,
  fieldPath: string,
  opts: { allowedExtensions?: ReadonlySet<string>; allowDirectory?: boolean },
  errors: string[],
): string {
  if (typeof raw !== "string" || !raw.trim()) {
    errors.push(`${fieldPath} must be a non-empty relative path string`);
    return "";
  }
  if (raw.includes("\\") || raw.startsWith("/") || raw.includes("\u0000")) {
    errors.push(`${fieldPath} must be a relative POSIX path without backslashes or leading slash`);
    return "";
  }
  let normalized: string;
  try {
    normalized = assertSafeRelativePosixPath(raw);
  } catch (err) {
    errors.push(`${fieldPath} is unsafe: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
  for (const seg of normalized.split("/")) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg.toLowerCase())) {
      errors.push(`${fieldPath} cannot reference reserved segment "${seg}"`);
      return "";
    }
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  if (ext && EXECUTABLE_EXTENSIONS.has(ext)) {
    errors.push(
      `${fieldPath} references executable file extension "${ext}"; Press Make plugins are strictly declarative and never execute code`,
    );
    return "";
  }
  if (opts.allowedExtensions && opts.allowedExtensions.size > 0) {
    if (!ext && opts.allowDirectory) {
      return normalized;
    }
    if (!opts.allowedExtensions.has(ext)) {
      errors.push(
        `${fieldPath} must use one of [${[...opts.allowedExtensions].join(", ")}]${opts.allowDirectory ? " or a directory path" : ""} (got "${normalized}")`,
      );
      return "";
    }
  }
  return normalized;
}

function validateOptionalShortString(
  raw: unknown,
  fieldPath: string,
  maxLen: number,
  errors: string[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    errors.push(`${fieldPath} must be a string`);
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    errors.push(`${fieldPath} exceeds maximum length of ${maxLen} characters`);
    return undefined;
  }
  return trimmed || undefined;
}

export function validatePluginManifest(
  input: unknown,
): { ok: true; manifest: PluginManifestV1 } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["Plugin manifest root must be a JSON object"] };
  }

  scanForForbiddenKeys(input, "manifest", errors);

  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_KEYS.has(key) && !FORBIDDEN_PROTO_KEYS.has(key)) {
      errors.push(`Unknown top-level field "${key}"`);
    }
  }

  if (input.schemaVersion !== PLUGIN_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${PLUGIN_SCHEMA_VERSION}`);
  }

  const id = validateKebabId(input.id, "id", errors);

  let name = "";
  if (typeof input.name !== "string" || !input.name.trim()) {
    errors.push("name must be a non-empty string");
  } else if (input.name.trim().length > 100) {
    errors.push("name exceeds maximum length of 100 characters");
  } else {
    name = input.name.trim();
  }

  let version = "";
  if (typeof input.version !== "string" || !SEMVER_RE.test(input.version.trim())) {
    errors.push(`version must be a valid SemVer 2.0 string (got "${String(input.version)}")`);
  } else {
    version = input.version.trim();
  }

  const description = validateOptionalShortString(input.description, "description", 500, errors);
  const author = validateOptionalShortString(input.author, "author", 120, errors);
  const license = validateOptionalShortString(input.license, "license", 64, errors);

  let homepage: string | undefined;
  if (input.homepage !== undefined) {
    if (typeof input.homepage !== "string") {
      errors.push("homepage must be a string");
    } else {
      try {
        const parsed = new URL(input.homepage);
        if (parsed.protocol !== "https:") {
          errors.push("homepage must use https://");
        } else {
          homepage = parsed.toString();
        }
      } catch {
        errors.push("homepage must be a valid https:// URL");
      }
    }
  }

  let minPressMakeVersion: string | undefined;
  if (input.minPressMakeVersion !== undefined) {
    if (typeof input.minPressMakeVersion !== "string" || !SEMVER_RE.test(input.minPressMakeVersion.trim())) {
      errors.push("minPressMakeVersion must be a valid SemVer 2.0 string");
    } else {
      minPressMakeVersion = input.minPressMakeVersion.trim();
    }
  }

  const permissions: PluginPermission[] = [];
  if (!Array.isArray(input.permissions)) {
    errors.push("permissions must be explicitly declared as an array (use [] for zero permissions)");
  } else {
    const seenPerms = new Set<string>();
    for (let i = 0; i < input.permissions.length; i++) {
      const perm = input.permissions[i];
      if (typeof perm !== "string" || !ALLOWED_PERMISSIONS.has(perm)) {
        errors.push(`permissions[${i}] is not an allowed permission: "${String(perm)}"`);
        continue;
      }
      if (!seenPerms.has(perm)) {
        seenPerms.add(perm);
        permissions.push(perm as PluginPermission);
      }
    }
  }

  const contributes: PluginContributes = {};
  if (!isPlainObject(input.contributes)) {
    errors.push("contributes must be a JSON object");
  } else {
    for (const key of Object.keys(input.contributes)) {
      if (!ALLOWED_CONTRIB_KEYS.has(key) && !FORBIDDEN_PROTO_KEYS.has(key)) {
        errors.push(`Unknown contributes key "${key}"`);
      }
    }

    if (input.contributes.templates !== undefined) {
      if (!Array.isArray(input.contributes.templates)) {
        errors.push("contributes.templates must be an array");
      } else {
        const out: PluginTemplateContribution[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < input.contributes.templates.length; i++) {
          const item = input.contributes.templates[i];
          const p = `contributes.templates[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${p} must be an object`);
            continue;
          }
          const tid = validateKebabId(item.id, `${p}.id`, errors);
          if (tid && seen.has(tid)) errors.push(`Duplicate template id "${tid}"`);
          if (tid) seen.add(tid);
          const tname = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 100) : "";
          if (!tname) errors.push(`${p}.name must be a non-empty string`);
          const engine = typeof item.engine === "string" && ALLOWED_ENGINES.has(item.engine) ? item.engine : "";
          if (!engine) errors.push(`${p}.engine must be one of phaser-2d, three-3d, godot-4`);
          const entryPath = validateSafeDeclarativeEntryPath(
            item.entryPath,
            `${p}.entryPath`,
            { allowedExtensions: DECLARATIVE_CONFIG_EXTENSIONS, allowDirectory: true },
            errors,
          );
          const desc = validateOptionalShortString(item.description, `${p}.description`, 300, errors);
          let tags: string[] | undefined;
          if (item.tags !== undefined) {
            if (!Array.isArray(item.tags) || item.tags.some((t) => typeof t !== "string" || !t.trim())) {
              errors.push(`${p}.tags must be an array of non-empty strings`);
            } else {
              tags = item.tags.map((t) => t.trim().slice(0, 32)).slice(0, 12);
            }
          }
          out.push({
            id: tid,
            name: tname,
            engine: engine as PluginEngineId,
            entryPath,
            ...(desc !== undefined ? { description: desc } : {}),
            ...(tags !== undefined ? { tags } : {}),
          });
        }
        contributes.templates = out;
      }
    }

    if (input.contributes.skills !== undefined) {
      if (!Array.isArray(input.contributes.skills)) {
        errors.push("contributes.skills must be an array");
      } else {
        const out: PluginSkillContribution[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < input.contributes.skills.length; i++) {
          const item = input.contributes.skills[i];
          const p = `contributes.skills[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${p} must be an object`);
            continue;
          }
          const slug = validateKebabId(item.slug, `${p}.slug`, errors);
          if (slug && seen.has(slug)) errors.push(`Duplicate skill slug "${slug}"`);
          if (slug) seen.add(slug);
          const entryPath = validateSafeDeclarativeEntryPath(
            item.entryPath,
            `${p}.entryPath`,
            { allowedExtensions: new Set([".md"]) },
            errors,
          );
          const desc = validateOptionalShortString(item.description, `${p}.description`, 300, errors);
          out.push({
            slug,
            entryPath,
            ...(desc !== undefined ? { description: desc } : {}),
          });
        }
        contributes.skills = out;
      }
    }

    if (input.contributes.exportTargets !== undefined) {
      if (!Array.isArray(input.contributes.exportTargets)) {
        errors.push("contributes.exportTargets must be an array");
      } else {
        const out: PluginExportTargetContribution[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < input.contributes.exportTargets.length; i++) {
          const item = input.contributes.exportTargets[i];
          const p = `contributes.exportTargets[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${p} must be an object`);
            continue;
          }
          const eid = validateKebabId(item.id, `${p}.id`, errors);
          if (eid && seen.has(eid)) errors.push(`Duplicate exportTarget id "${eid}"`);
          if (eid) seen.add(eid);
          const ename = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 100) : "";
          if (!ename) errors.push(`${p}.name must be a non-empty string`);
          const entryPath = validateSafeDeclarativeEntryPath(
            item.entryPath,
            `${p}.entryPath`,
            { allowedExtensions: DECLARATIVE_CONFIG_EXTENSIONS },
            errors,
          );
          const desc = validateOptionalShortString(item.description, `${p}.description`, 300, errors);
          out.push({
            id: eid,
            name: ename,
            entryPath,
            ...(desc !== undefined ? { description: desc } : {}),
          });
        }
        contributes.exportTargets = out;
      }
    }

    if (input.contributes.deployProviders !== undefined) {
      if (!Array.isArray(input.contributes.deployProviders)) {
        errors.push("contributes.deployProviders must be an array");
      } else {
        const out: PluginDeployProviderContribution[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < input.contributes.deployProviders.length; i++) {
          const item = input.contributes.deployProviders[i];
          const p = `contributes.deployProviders[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${p} must be an object`);
            continue;
          }
          const did = validateKebabId(item.id, `${p}.id`, errors);
          if (did && seen.has(did)) errors.push(`Duplicate deployProvider id "${did}"`);
          if (did) seen.add(did);
          const dname = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 100) : "";
          if (!dname) errors.push(`${p}.name must be a non-empty string`);
          const entryPath = validateSafeDeclarativeEntryPath(
            item.entryPath,
            `${p}.entryPath`,
            { allowedExtensions: DECLARATIVE_CONFIG_EXTENSIONS },
            errors,
          );
          const desc = validateOptionalShortString(item.description, `${p}.description`, 300, errors);
          out.push({
            id: did,
            name: dname,
            entryPath,
            ...(desc !== undefined ? { description: desc } : {}),
          });
        }
        contributes.deployProviders = out;
      }
    }

    if (input.contributes.assetGenerators !== undefined) {
      if (!Array.isArray(input.contributes.assetGenerators)) {
        errors.push("contributes.assetGenerators must be an array");
      } else {
        const out: PluginAssetGeneratorContribution[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < input.contributes.assetGenerators.length; i++) {
          const item = input.contributes.assetGenerators[i];
          const p = `contributes.assetGenerators[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${p} must be an object`);
            continue;
          }
          const aid = validateKebabId(item.id, `${p}.id`, errors);
          if (aid && seen.has(aid)) errors.push(`Duplicate assetGenerator id "${aid}"`);
          if (aid) seen.add(aid);
          const aname = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 100) : "";
          if (!aname) errors.push(`${p}.name must be a non-empty string`);
          const kind = typeof item.kind === "string" && ALLOWED_ASSET_GEN_KINDS.has(item.kind) ? item.kind : "";
          if (!kind) errors.push(`${p}.kind must be one of image, sfx, music, tts, model3d`);
          const entryPath = validateSafeDeclarativeEntryPath(
            item.entryPath,
            `${p}.entryPath`,
            { allowedExtensions: DECLARATIVE_CONFIG_EXTENSIONS },
            errors,
          );
          const desc = validateOptionalShortString(item.description, `${p}.description`, 300, errors);
          out.push({
            id: aid,
            name: aname,
            kind: kind as PluginAssetGeneratorKind,
            entryPath,
            ...(desc !== undefined ? { description: desc } : {}),
          });
        }
        contributes.assetGenerators = out;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      id,
      name,
      version,
      ...(description !== undefined ? { description } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(license !== undefined ? { license } : {}),
      ...(homepage !== undefined ? { homepage } : {}),
      ...(minPressMakeVersion !== undefined ? { minPressMakeVersion } : {}),
      permissions,
      contributes,
    },
  };
}

function collectContributionEntries(
  manifest: PluginManifestV1,
): Array<{ key: string; entryPath: string; allowDirectory: boolean }> {
  const out: Array<{ key: string; entryPath: string; allowDirectory: boolean }> = [];
  for (const t of manifest.contributes.templates ?? []) {
    out.push({ key: `template:${t.id}`, entryPath: t.entryPath, allowDirectory: true });
  }
  for (const s of manifest.contributes.skills ?? []) {
    out.push({ key: `skill:${s.slug}`, entryPath: s.entryPath, allowDirectory: false });
  }
  for (const e of manifest.contributes.exportTargets ?? []) {
    out.push({ key: `exportTarget:${e.id}`, entryPath: e.entryPath, allowDirectory: false });
  }
  for (const d of manifest.contributes.deployProviders ?? []) {
    out.push({ key: `deployProvider:${d.id}`, entryPath: d.entryPath, allowDirectory: false });
  }
  for (const a of manifest.contributes.assetGenerators ?? []) {
    out.push({ key: `assetGenerator:${a.id}`, entryPath: a.entryPath, allowDirectory: false });
  }
  return out;
}

async function verifyContributionDirectory(directory: string, pluginRoot: string): Promise<void> {
  let count = 0;
  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > MAX_CONTRIBUTION_TREE_DEPTH) {
      throw new SandboxViolationError("Plugin contribution directory exceeds the maximum depth");
    }
    const children = await opendir(currentDir);
    for await (const child of children) {
      if (++count > MAX_CONTRIBUTION_ENTRIES) {
        throw new SandboxViolationError("Plugin contribution directory contains too many entries");
      }
      const fullPath = path.join(currentDir, child.name);
      const relative = path.relative(pluginRoot, fullPath).split(path.sep).join("/");
      const errors: string[] = [];
      validateSafeDeclarativeEntryPath(relative, "Plugin contribution descendant", { allowDirectory: true }, errors);
      if (errors.length) throw new SandboxViolationError(errors.join("; "));
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
        throw new SandboxViolationError(`Symlink or special file forbidden in plugin contribution: ${relative}`);
      }
      const canonical = await realpath(fullPath);
      if (isOutsideRoot(path.relative(directory, canonical))) {
        throw new SandboxViolationError(`Plugin contribution descendant escapes its directory: ${relative}`);
      }
      if (info.isDirectory()) await walk(canonical, depth + 1);
    }
  };
  await walk(directory, 0);
}

/**
 * Loads and validates a declarative Schema v1 `pressmake-plugin.json` manifest from `pluginDir`.
 * Enforces symlink-free paths and containment; NEVER imports or executes plugin code.
 */
export async function loadPluginManifestFromDir(
  pluginDir: string,
  opts?: { verifyEntries?: boolean },
): Promise<LoadedPluginManifest> {
  await assertNoSymlinkPath(pluginDir, { leaf: "directory" });
  const canonicalPluginDir = await realpath(pluginDir);
  const manifestPath = path.join(canonicalPluginDir, PLUGIN_MANIFEST_FILENAME);

  const bytes = await readRegularFileBounded(manifestPath, MAX_PLUGIN_MANIFEST_BYTES);
  if (bytes.includes(0)) {
    throw new PluginManifestValidationError("Plugin manifest cannot contain NUL bytes", [
      "NUL byte detected",
    ]);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new PluginManifestValidationError(
      `Invalid JSON in ${PLUGIN_MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
      ["Invalid JSON syntax"],
    );
  }

  const validated = validatePluginManifest(parsed);
  if (!validated.ok) {
    throw new PluginManifestValidationError(
      `Invalid plugin manifest in ${canonicalPluginDir}: ${validated.errors.join("; ")}`,
      validated.errors,
    );
  }

  const resolvedEntries: Record<string, string> = {};
  if (opts?.verifyEntries !== false) {
    for (const entry of collectContributionEntries(validated.manifest)) {
      const candidate = path.resolve(canonicalPluginDir, entry.entryPath);
      const rel = path.relative(canonicalPluginDir, candidate);
      if (isOutsideRoot(rel)) {
        throw new SandboxViolationError(`Plugin entry escapes plugin directory: ${entry.entryPath}`);
      }
      await assertNoSymlinkPath(candidate);
      const st = await lstat(candidate);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(`Symlink forbidden for plugin entry: ${entry.entryPath}`);
      }
      if (!entry.allowDirectory && !st.isFile()) {
        throw new PluginManifestValidationError(
          `Plugin entry "${entry.entryPath}" must be a regular file`,
          [`${entry.key}: expected file at ${entry.entryPath}`],
          "PLUGIN_ENTRY_INVALID",
        );
      }
      if (entry.allowDirectory && !st.isFile() && !st.isDirectory()) {
        throw new PluginManifestValidationError(
          `Plugin entry "${entry.entryPath}" must be a file or directory`,
          [`${entry.key}: expected file or directory at ${entry.entryPath}`],
          "PLUGIN_ENTRY_INVALID",
        );
      }
      const realEntry = await realpath(candidate);
      if (isOutsideRoot(path.relative(canonicalPluginDir, realEntry))) {
        throw new SandboxViolationError(`Resolved plugin entry escapes plugin directory: ${entry.entryPath}`);
      }
      if (st.isDirectory()) await verifyContributionDirectory(realEntry, canonicalPluginDir);
      resolvedEntries[entry.key] = realEntry;
    }
  }

  return {
    manifest: validated.manifest,
    pluginDir: canonicalPluginDir,
    manifestPath,
    manifestSha256: createHash("sha256").update(bytes).digest("hex"),
    resolvedEntries,
  };
}

/**
 * Discovers declarative Schema v1 plugins across one or more root directories.
 * Missing roots are skipped; symlinked/malformed plugins are reported in `issues` without crashing.
 */
export async function discoverPluginManifests(
  roots: readonly string[],
  opts?: { maxPlugins?: number; verifyEntries?: boolean },
): Promise<DiscoverPluginManifestsResult> {
  const maxPlugins = opts?.maxPlugins ?? MAX_DISCOVERED_PLUGINS;
  const plugins: LoadedPluginManifest[] = [];
  const issues: PluginDiscoveryIssue[] = [];
  const seenIds = new Set<string>();

  for (const rootDir of roots) {
    if (plugins.length >= maxPlugins) break;

    try {
      await assertNoSymlinkPath(rootDir, { leaf: "directory" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      issues.push({
        rootDir,
        code: err instanceof SandboxViolationError ? "sandbox_violation" : "io_error",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    let dirEntries;
    try {
      dirEntries = await readdir(rootDir, { withFileTypes: true });
    } catch (err) {
      issues.push({
        rootDir,
        code: "io_error",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      if (plugins.length >= maxPlugins) break;
      const pluginDir = path.join(rootDir, entry.name);
      if (entry.isSymbolicLink()) {
        issues.push({
          rootDir,
          pluginDir,
          code: "sandbox_violation",
          message: `Symlinked plugin directory rejected: ${entry.name}`,
        });
        continue;
      }
      if (!entry.isDirectory()) continue;

      const manifestCandidate = path.join(pluginDir, PLUGIN_MANIFEST_FILENAME);
      try {
        await lstat(manifestCandidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        issues.push({
          rootDir,
          pluginDir,
          code: "io_error",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      try {
        const loaded = await loadPluginManifestFromDir(pluginDir, {
          ...(opts?.verifyEntries !== undefined ? { verifyEntries: opts.verifyEntries } : {}),
        });
        if (seenIds.has(loaded.manifest.id)) {
          issues.push({
            rootDir,
            pluginDir,
            pluginId: loaded.manifest.id,
            code: "duplicate_id",
            message: `Duplicate plugin id "${loaded.manifest.id}" skipped (first root takes precedence)`,
          });
          continue;
        }
        seenIds.add(loaded.manifest.id);
        plugins.push(loaded);
      } catch (err) {
        if (err instanceof SandboxViolationError) {
          issues.push({
            rootDir,
            pluginDir,
            code: "sandbox_violation",
            message: err.message,
          });
        } else if (err instanceof PluginManifestValidationError) {
          issues.push({
            rootDir,
            pluginDir,
            code: err.code === "PLUGIN_ENTRY_INVALID" ? "missing_entry" : "invalid_manifest",
            message: err.message,
          });
        } else if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          issues.push({
            rootDir,
            pluginDir,
            code: "missing_entry",
            message: err instanceof Error ? err.message : String(err),
          });
        } else {
          issues.push({
            rootDir,
            pluginDir,
            code: "io_error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  return { plugins, issues };
}
