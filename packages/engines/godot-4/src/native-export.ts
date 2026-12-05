import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeTrackedSourceDigest, sha256FileStreaming } from "@pressmake/protocol/node";
import {
  findGodotExecutable,
  isSelfContainedGodot,
  parseGodotVersion,
  type ParsedGodotBuild,
} from "./discovery.js";
import {
  copyWorkspaceNoSymlinks,
  OFFLINE_ART_EXPORT_FILTER,
  stripOfflineArtSourceDir,
  extractGodotErrors,
  pinGodotExecutable,
  type GodotExecutablePin,
  runGodotProcess,
  runIsolatedGodotImport,
  scanGodotScriptsForUnsafeApis,
  type GodotProcessResult,
  type GodotSandboxPolicy,
} from "./runner.js";
import { getGodotTemplatesFolder, getGodotTemplatesUrl } from "./templates.js";

export type GodotDesktopPlatform = "macOS" | "Windows Desktop" | "Linux";
export type GodotDesktopArch = "x86_64" | "arm64" | "universal" | "x86_32";

export interface GodotProcessOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (line: string) => void;
  sandbox?: GodotSandboxPolicy;
  keepUserAppData?: boolean;
  requireOsSandbox?: boolean;
  executablePin?: GodotExecutablePin;
}

export type GodotRunProcessFn = (
  executable: string,
  args: string[],
  opts?: GodotProcessOptions,
) => Promise<GodotProcessResult>;

export interface CheckGodotDesktopTemplatesOptions {
  platform: GodotDesktopPlatform;
  arch?: GodotDesktopArch;
  executable?: string;
  executablePin?: GodotExecutablePin | null;
  templatesFolder?: string;
  /** Optional pre-resolved Godot `--version` output (avoids spawning `--version`). */
  godotVersion?: string;
  signal?: AbortSignal;
  /** Optional process runner override for tests. */
  runProcessImpl?: GodotRunProcessFn;
}

export interface GodotDesktopTemplateCheckOk {
  ok: true;
  platform: GodotDesktopPlatform;
  arch: GodotDesktopArch;
  executable: string;
  godotVersion: string;
  build: ParsedGodotBuild;
  templatesFolder: string;
  templateFiles: string[];
}

export type GodotDesktopTemplateCheckErrorCode =
  | "GODOT_DESKTOP_TEMPLATES_MISSING"
  | "GODOT_EXECUTABLE_MISSING"
  | "GODOT_VERSION_UNSUPPORTED";

export interface GodotDesktopTemplateCheckMissing {
  ok: false;
  code: GodotDesktopTemplateCheckErrorCode;
  platform: GodotDesktopPlatform;
  arch: GodotDesktopArch;
  executable: string | null;
  godotVersion: string | null;
  build: ParsedGodotBuild | null;
  templatesFolder: string | null;
  missingFiles: string[];
  downloadUrl: string | null;
  guidance: string;
}

export type GodotDesktopTemplateCheck =
  | GodotDesktopTemplateCheckOk
  | GodotDesktopTemplateCheckMissing;

export type GodotDesktopExportErrorCode =
  | GodotDesktopTemplateCheckErrorCode
  | "GODOT_SOURCE_REV_MISMATCH"
  | "GODOT_UNSAFE_GDSCRIPT"
  | "GODOT_IMPORT_FAILED"
  | "GODOT_EXPORT_FAILED"
  | "GODOT_EXPORT_OUTPUT_MISSING";

export class GodotDesktopExportError extends Error {
  readonly code: GodotDesktopExportErrorCode;
  readonly diagnostic?: GodotDesktopTemplateCheckMissing;

  constructor(
    code: GodotDesktopExportErrorCode,
    message: string,
    diagnostic?: GodotDesktopTemplateCheckMissing,
  ) {
    super(message);
    this.name = "GodotDesktopExportError";
    this.code = code;
    if (diagnostic) {
      this.diagnostic = diagnostic;
    }
  }
}

export interface GenerateGodotDesktopPresetOptions {
  platform: GodotDesktopPlatform;
  presetName: string;
  appName: string;
  exportPath: string;
  bundleIdentifier?: string;
  godotMinor?: number;
  arch?: GodotDesktopArch;
  presetIndex?: number;
  includeFilter?: string;
  excludeFilter?: string;
}

export interface ExportGodotDesktopOptions {
  sourceDir: string;
  outDir: string;
  platform: GodotDesktopPlatform;
  appName?: string;
  arch?: GodotDesktopArch;
  executable?: string;
  executablePin?: GodotExecutablePin | null;
  templatesFolder?: string;
  expectedSourceRev?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (line: string) => void;
  /** Optional process runner override for mocked unit tests. */
  runProcessImpl?: GodotRunProcessFn;
  /** Optional pre-resolved Godot `--version` output (primarily for mocked tests). */
  godotVersion?: string;
  bundleIdentifier?: string;
}

export interface ExportGodotDesktopResult extends GodotProcessResult {
  platform: GodotDesktopPlatform;
  arch: GodotDesktopArch;
  presetName: string;
  outDir: string;
  entryFile: string;
  artifactPath: string;
  artifactBytes: number;
  sha256: string;
  builtFromSourceRev: string;
  godotVersion: string;
  templatesFolder: string;
}

export interface AtomicSwapDirectoryOptions {
  renameImpl?: typeof rename;
  rmImpl?: typeof rm;
}

const GODOT_DOWNLOAD_PAGE_URL = "https://godotengine.org/download/";
const DESKTOP_INCLUDE_FILTER = "*.json, *.png, *.svg, *.webp, *.ogg, *.wav";
const DESKTOP_EXCLUDE_FILTER = `.pressmake/*, .godot/*, ${OFFLINE_ART_EXPORT_FILTER}`;
const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

const desktopExportQueues = new Map<string, Promise<unknown>>();

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isSupportedGodotDesktopBuild(build: ParsedGodotBuild | null | undefined): build is ParsedGodotBuild {
  if (!build) return false;
  return build.major > 4 || (build.major === 4 && build.minor >= 3);
}

async function isRunnableExecutable(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      await access(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves and validates the target architecture for a given Godot desktop export platform.
 */
export function resolveDesktopExportArch(
  platform: GodotDesktopPlatform,
  arch?: GodotDesktopArch,
): GodotDesktopArch {
  switch (platform) {
    case "macOS": {
      const resolved = arch ?? "universal";
      if (resolved !== "universal" && resolved !== "arm64" && resolved !== "x86_64") {
        throw new Error(`Unsupported macOS export architecture: ${resolved}`);
      }
      return resolved;
    }
    case "Windows Desktop": {
      const resolved = arch ?? "x86_64";
      if (resolved !== "x86_64" && resolved !== "arm64" && resolved !== "x86_32") {
        throw new Error(`Unsupported Windows Desktop export architecture: ${resolved}`);
      }
      return resolved;
    }
    case "Linux": {
      const resolved = arch ?? "x86_64";
      if (resolved !== "x86_64" && resolved !== "arm64" && resolved !== "x86_32") {
        throw new Error(`Unsupported Linux export architecture: ${resolved}`);
      }
      return resolved;
    }
  }
}

/**
 * Returns the exact official Godot 4.3+ release export template filenames required for a desktop target.
 */
export function getExpectedDesktopTemplateFiles(
  platform: GodotDesktopPlatform,
  arch?: GodotDesktopArch,
): string[] {
  const resolvedArch = resolveDesktopExportArch(platform, arch);
  switch (platform) {
    case "macOS":
      return ["macos.zip"];
    case "Windows Desktop":
      return [`windows_release_${resolvedArch}.exe`];
    case "Linux":
      return [`linux_release.${resolvedArch}`];
  }
}

/**
 * Sanitizes a string for safe embedding inside a double-quoted Godot INI (`export_presets.cfg`) literal.
 * Prevents INI section/key injection via CR/LF newlines, strips ASCII control bytes, and escapes `\` and `"`.
 */
export function sanitizeGodotIniValue(raw: string): string {
  const singleLine = raw
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "");
  return singleLine.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function sanitizeSingleLineText(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
}

function slugifyAppName(appName: string): string {
  const slug = sanitizeSingleLineText(appName)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "game";
}

function sanitizeBundleIdentifier(raw: string | undefined, appName: string): string {
  const source = raw ? sanitizeSingleLineText(raw) : "";
  if (source) {
    const cleaned = source
      .replace(/[^A-Za-z0-9.-]+/g, "-")
      .split(".")
      .map((seg) => seg.replace(/^-+|-+$/g, ""))
      .filter(Boolean)
      .join(".");
    if (cleaned.includes(".")) {
      return cleaned;
    }
    if (cleaned) {
      return `com.pressmake.${cleaned.toLowerCase()}`;
    }
  }
  const slug = slugifyAppName(appName).replace(/_/g, "-");
  return `com.pressmake.${slug}`;
}

function resolvePresetPlatformName(platform: GodotDesktopPlatform, godotMinor?: number): string {
  if (platform === "Linux") {
    return godotMinor !== undefined && godotMinor < 3 ? "Linux/X11" : "Linux";
  }
  return platform;
}

function getDesktopArtifactFilename(
  platform: GodotDesktopPlatform,
  arch: GodotDesktopArch,
  appName: string,
): string {
  const slug = slugifyAppName(appName);
  switch (platform) {
    case "macOS":
      return `${slug}.zip`;
    case "Windows Desktop":
      return `${slug}.exe`;
    case "Linux":
      return `${slug}.${arch}`;
  }
}

/**
 * Generates a Godot 4.3+ `export_presets.cfg` desktop preset entry with strict INI sanitization.
 * Handles Godot 4.3+ `"Linux"` vs legacy `<4.3` `"Linux/X11"`, sets `runnable=true` and
 * `export_filter="all_resources"`, and disables headless-incompatible codesign/notarization hooks.
 */
export function generateGodotDesktopPresetCfg(
  opts: GenerateGodotDesktopPresetOptions,
): string {
  const presetIndex = opts.presetIndex ?? 0;
  if (!Number.isInteger(presetIndex) || presetIndex < 0) {
    throw new Error(`Invalid Godot export preset index: ${String(presetIndex)}`);
  }

  const resolvedArch = resolveDesktopExportArch(opts.platform, opts.arch);
  const cleanedPresetName = sanitizeSingleLineText(opts.presetName);
  if (!cleanedPresetName) {
    throw new Error("Godot desktop export presetName must not be empty");
  }
  const cleanedAppName = sanitizeSingleLineText(opts.appName) || "PressMakeGame";
  const cleanedExportPath = sanitizeSingleLineText(opts.exportPath);
  if (!cleanedExportPath) {
    throw new Error("Godot desktop export exportPath must not be empty");
  }

  const presetPlatform = resolvePresetPlatformName(opts.platform, opts.godotMinor);
  const safePresetName = sanitizeGodotIniValue(cleanedPresetName);
  const safePlatform = sanitizeGodotIniValue(presetPlatform);
  const safeExportPath = sanitizeGodotIniValue(cleanedExportPath);
  const safeAppName = sanitizeGodotIniValue(cleanedAppName);
  const safeIncludeFilter = sanitizeGodotIniValue(opts.includeFilter ?? DESKTOP_INCLUDE_FILTER);
  const excludePatterns = new Set(
    [opts.excludeFilter, DESKTOP_EXCLUDE_FILTER].flatMap(value => (value ?? "").split(",").map(part => part.trim()).filter(Boolean)),
  );
  const safeExcludeFilter = sanitizeGodotIniValue([...excludePatterns].join(", "));

  const optionLines: string[] = [
    `binary_format/architecture="${sanitizeGodotIniValue(resolvedArch)}"`,
  ];

  if (opts.platform === "macOS") {
    const bundleId = sanitizeBundleIdentifier(opts.bundleIdentifier, cleanedAppName);
    optionLines.push(
      `application/bundle_identifier="${sanitizeGodotIniValue(bundleId)}"`,
      'application/short_version="1.0.0"',
      'application/version="1.0.0"',
      "codesign/codesign=0",
      "notarization/notarization=0",
    );
  } else if (opts.platform === "Windows Desktop") {
    optionLines.push(
      "binary_format/embed_pck=true",
      "codesign/enable=false",
      `application/product_name="${safeAppName}"`,
      `application/file_description="${safeAppName}"`,
    );
  } else {
    optionLines.push("binary_format/embed_pck=true");
  }

  return [
    `[preset.${presetIndex}]`,
    "",
    `name="${safePresetName}"`,
    `platform="${safePlatform}"`,
    "runnable=true",
    "dedicated_server=false",
    'custom_features=""',
    'export_filter="all_resources"',
    `include_filter="${safeIncludeFilter}"`,
    `exclude_filter="${safeExcludeFilter}"`,
    `export_path="${safeExportPath}"`,
    "",
    `[preset.${presetIndex}.options]`,
    "",
    ...optionLines,
    "",
  ].join("\n");
}

async function resolveDesktopExecutablePin(executable?: string): Promise<GodotExecutablePin | null> {
  const candidate = executable?.trim() || await findGodotExecutable();
  return candidate && await isRunnableExecutable(candidate) ? pinGodotExecutable(candidate) : null;
}

async function resolveGodotVersion(
  executable: string,
  opts: Pick<CheckGodotDesktopTemplatesOptions, "signal" | "runProcessImpl" | "executablePin">,
): Promise<string | null> {
  const res = await (opts.runProcessImpl ?? runGodotProcess)(executable, ["--version"], {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.executablePin ? { executablePin: opts.executablePin } : {}),
    timeoutMs: 15_000,
    sandbox: { writableDirs: [] },
    requireOsSandbox: true,
  });
  if (res.exitCode !== 0 || res.errors.length || extractGodotErrors(res.output).length) return null;
  return res.output.trim().split(/\r?\n/).pop()?.trim() || null;
}

/**
 * Resolves the local Godot 4.3+ executable, version, and export templates directory, then checks
 * whether the required desktop release export template files are installed as non-empty regular files.
 */
export async function checkGodotDesktopTemplates(
  opts: CheckGodotDesktopTemplatesOptions,
): Promise<GodotDesktopTemplateCheck> {
  opts.signal?.throwIfAborted();
  const resolvedArch = resolveDesktopExportArch(opts.platform, opts.arch);
  const expectedFiles = getExpectedDesktopTemplateFiles(opts.platform, resolvedArch);

  const executablePin = opts.executablePin !== undefined ? opts.executablePin
    : opts.runProcessImpl ? null : await resolveDesktopExecutablePin(opts.executable);
  const executable = executablePin?.path ?? (opts.runProcessImpl ? opts.executable?.trim() || null : null);

  let godotVersion: string | null = opts.godotVersion?.trim() || null;
  if (!godotVersion && executable) {
    godotVersion = await resolveGodotVersion(executable, { ...opts, executablePin });
  }

  const build = parseGodotVersion(godotVersion) ?? null;

  if (executable && !isSupportedGodotDesktopBuild(build)) {
    const explicitFolder = opts.templatesFolder?.trim() ? path.resolve(opts.templatesFolder.trim()) : null;
    return {
      ok: false,
      code: "GODOT_VERSION_UNSUPPORTED",
      platform: opts.platform,
      arch: resolvedArch,
      executable,
      godotVersion,
      build,
      templatesFolder: explicitFolder,
      missingFiles: [...expectedFiles],
      downloadUrl: GODOT_DOWNLOAD_PAGE_URL,
      guidance: godotVersion
        ? `Detected Godot ${godotVersion}, but sealed desktop export requires Godot 4.3 or newer. Upgrade Godot from ${GODOT_DOWNLOAD_PAGE_URL}.`
        : `Could not read a valid Godot 4.3+ version from "${executable}". Verify the executable path or install Godot 4.3+ from ${GODOT_DOWNLOAD_PAGE_URL}.`,
    };
  }

  let templatesFolder: string | null = null;
  if (opts.templatesFolder?.trim()) {
    templatesFolder = path.resolve(opts.templatesFolder.trim());
  } else if (executable && godotVersion) {
    const selfContained = await isSelfContainedGodot(executable);
    templatesFolder = getGodotTemplatesFolder(godotVersion, {
      executablePath: executable,
      selfContained,
    });
  } else if (godotVersion) {
    templatesFolder = getGodotTemplatesFolder(godotVersion);
  }

  if (!templatesFolder) {
    return {
      ok: false,
      code: "GODOT_EXECUTABLE_MISSING",
      platform: opts.platform,
      arch: resolvedArch,
      executable: null,
      godotVersion,
      build,
      templatesFolder: null,
      missingFiles: [...expectedFiles],
      downloadUrl: GODOT_DOWNLOAD_PAGE_URL,
      guidance:
        `Godot 4.3+ executable was not found for ${opts.platform} desktop export. ` +
        `Install Godot 4.3+ from ${GODOT_DOWNLOAD_PAGE_URL} or pass an explicit executable path.`,
    };
  }

  const missingFiles: string[] = [];
  for (const file of expectedFiles) {
    opts.signal?.throwIfAborted();
    const candidate = path.join(templatesFolder, file);
    const valid = await lstat(candidate).then(
      (st) => !st.isSymbolicLink() && st.isFile() && st.size > 0,
      () => false,
    );
    if (!valid) {
      missingFiles.push(file);
    }
  }

  if (missingFiles.length > 0) {
    const downloadUrl = build
      ? build.official
        ? getGodotTemplatesUrl(build)
        : null
      : GODOT_DOWNLOAD_PAGE_URL;
    const versionLabel = godotVersion ?? "your installed Godot 4.3+ build";
    const downloadHint = downloadUrl
      ? `Download the matching export templates archive from ${downloadUrl} (or open Godot Editor -> Editor -> Manage Export Templates -> Download and Install)`
      : "Install the matching export templates for your custom Godot build via Godot Editor -> Editor -> Manage Export Templates";
    return {
      ok: false,
      code: "GODOT_DESKTOP_TEMPLATES_MISSING",
      platform: opts.platform,
      arch: resolvedArch,
      executable,
      godotVersion,
      build,
      templatesFolder,
      missingFiles,
      downloadUrl,
      guidance:
        `Missing Godot desktop export templates for ${opts.platform} (${resolvedArch}) on ${versionLabel}: ` +
        `${missingFiles.join(", ")} not found in "${templatesFolder}". ` +
        `${downloadHint} and extract the template files into "${templatesFolder}".`,
    };
  }

  if (!executable || !godotVersion || !build) {
    return {
      ok: false,
      code: "GODOT_EXECUTABLE_MISSING",
      platform: opts.platform,
      arch: resolvedArch,
      executable,
      godotVersion,
      build,
      templatesFolder,
      missingFiles: [],
      downloadUrl: GODOT_DOWNLOAD_PAGE_URL,
      guidance:
        `Godot 4.3+ executable was not found for ${opts.platform} desktop export. ` +
        `Install Godot 4.3+ from ${GODOT_DOWNLOAD_PAGE_URL} or pass an explicit executable path.`,
    };
  }

  return {
    ok: true,
    platform: opts.platform,
    arch: resolvedArch,
    executable,
    godotVersion,
    build,
    templatesFolder,
    templateFiles: [...expectedFiles],
  };
}

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden for Godot export path: ${cur}`);
        }
      }
    } catch (err: unknown) {
      if (getErrnoCode(err) !== "ENOENT") throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

async function assertTreeHasNoSymlinks(rootDir: string, signal?: AbortSignal): Promise<void> {
  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside staged Godot desktop export output: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(rootDir);
}

async function readProjectGodotName(projectDir: string): Promise<string | null> {
  const filePath = path.join(projectDir, "project.godot");
  const raw = await readFile(filePath, "utf8").catch((err: unknown) => {
    if (getErrnoCode(err) === "ENOENT") return null;
    throw err;
  });
  if (!raw) return null;
  const match = /^\s*config\/name\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/m.exec(raw);
  if (!match || match[1] === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(`"${match[1]}"`);
    return typeof parsed === "string" ? parsed : match[1];
  } catch {
    return match[1];
  }
}

function parseExistingPresetMetadata(existingCfg: string): { nextIndex: number; existingNames: Set<string> } {
  const existingNames = new Set<string>();
  let maxIndex = -1;
  let inPresetHeader = false;
  for (const rawLine of existingCfg.split(/\r?\n/)) {
    const line = rawLine.trim();
    const sectionMatch = /^\[preset\.(\d+)\]$/.exec(line);
    if (sectionMatch && sectionMatch[1] !== undefined) {
      const idx = Number(sectionMatch[1]);
      if (Number.isInteger(idx) && idx > maxIndex) {
        maxIndex = idx;
      }
      inPresetHeader = true;
      continue;
    }
    if (/^\[[^\]]+\]$/.test(line)) {
      inPresetHeader = false;
      continue;
    }
    if (inPresetHeader) {
      const nameMatch = /^name\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(line);
      if (nameMatch && nameMatch[1] !== undefined) {
        existingNames.add(nameMatch[1]);
      }
    }
  }
  return { nextIndex: maxIndex + 1, existingNames };
}

async function injectDesktopExportPreset(params: {
  buildWorkDir: string;
  platform: GodotDesktopPlatform;
  arch: GodotDesktopArch;
  appName: string;
  exportPath: string;
  godotMinor: number;
  bundleIdentifier?: string;
}): Promise<string> {
  const cfgPath = path.join(params.buildWorkDir, "export_presets.cfg");
  const existingStat = await lstat(cfgPath).catch((err: unknown) => {
    if (getErrnoCode(err) === "ENOENT") return null;
    throw err;
  });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Invalid export_presets.cfg inside isolated Godot workspace: ${cfgPath}`);
  }
  const existing = existingStat ? await readFile(cfgPath, "utf8") : "";
  const { nextIndex, existingNames } = parseExistingPresetMetadata(existing);

  const basePresetName = `Press Make ${params.platform}`;
  let presetName = basePresetName;
  for (let suffix = 1; existingNames.has(presetName); suffix++) {
    presetName = `${basePresetName} ${suffix}`;
  }

  const block = generateGodotDesktopPresetCfg({
    platform: params.platform,
    presetName,
    appName: params.appName,
    exportPath: params.exportPath,
    ...(params.bundleIdentifier ? { bundleIdentifier: params.bundleIdentifier } : {}),
    godotMinor: params.godotMinor,
    arch: params.arch,
    presetIndex: nextIndex,
  });

  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  await writeFile(cfgPath, `${existing}${separator}${block}`, "utf8");
  return presetName;
}

/**
 * Atomically publishes `stageDir` into `targetDir` on the same filesystem.
 * If `targetDir` already exists, moves it to a sibling backup first and rolls back on failure.
 */
export async function atomicSwapDirectory(
  stageDir: string,
  targetDir: string,
  opts: AtomicSwapDirectoryOptions = {},
): Promise<void> {
  const renameFn = opts.renameImpl ?? rename;
  const rmFn = opts.rmImpl ?? rm;
  const resolvedTarget = path.resolve(targetDir);
  const parent = path.dirname(resolvedTarget);
  const base = path.basename(resolvedTarget);
  const backupDir = path.join(parent, `.${base}.bak-${randomUUID().slice(0, 8)}`);

  const targetExists = await lstat(resolvedTarget).then(
    (st) => {
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink export target: ${resolvedTarget}`);
      }
      return true;
    },
    (err: unknown) => {
      if (getErrnoCode(err) === "ENOENT") return false;
      throw err;
    },
  );

  let movedExistingToBackup = false;
  try {
    if (targetExists) {
      await renameFn(resolvedTarget, backupDir);
      movedExistingToBackup = true;
    }
    await renameFn(stageDir, resolvedTarget);
  } catch (err) {
    if (movedExistingToBackup) {
      await renameFn(backupDir, resolvedTarget).catch(() => {});
    }
    throw err;
  }

  if (movedExistingToBackup) {
    await rmFn(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Sealed, OS-sandboxed Godot 4.3+ desktop release export (`macOS`, `Windows Desktop`, `Linux`):
 * - Serializes concurrent exports targeting the same resolved `outDir`.
 * - Verifies desktop export templates before spawning Godot.
 * - Copies verified CAS `sourceDir` into an isolated temp `buildWorkDir` via `copyWorkspaceNoSymlinks`
 *   so live/source workspaces are NEVER mutated.
 * - Verifies `computeTrackedSourceDigest(buildWorkDir)` matches `expectedSourceRev` when supplied.
 * - Runs `scanGodotScriptsForUnsafeApis(buildWorkDir)` and rejects any findings.
 * - Runs OS-sandboxed `--import` and `--export-release` with `keepUserAppData: false`,
 *   `requireOsSandbox: true`, and read-only `templatesFolder`.
 * - Computes streaming SHA-256 of the staged output and atomically swaps `stageOutDir -> outDir`
 *   on the same filesystem with rollback on failure, always cleaning temp directories in `finally`.
 */
export async function exportGodotDesktop(
  opts: ExportGodotDesktopOptions,
): Promise<ExportGodotDesktopResult> {
  const resolvedOutDir = path.resolve(opts.outDir);
  const prev = desktopExportQueues.get(resolvedOutDir) ?? Promise.resolve();

  const task = prev
    .catch(() => {})
    .then(async (): Promise<ExportGodotDesktopResult> => {
      opts.signal?.throwIfAborted();

      const outParent = path.dirname(resolvedOutDir);
      if (outParent === resolvedOutDir) {
        throw new Error(`Refusing to export Godot desktop build into filesystem root: ${resolvedOutDir}`);
      }
      await assertNoSymlinkAncestors(resolvedOutDir);

      const srcStat = await lstat(opts.sourceDir);
      if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
        throw new Error(`Invalid Godot desktop export sourceDir (must be a regular directory): ${opts.sourceDir}`);
      }
      const canonicalSourceDir = await realpath(opts.sourceDir);
      const resolvedSourceDir = path.resolve(opts.sourceDir);
      const relOutToSource = path.relative(resolvedOutDir, resolvedSourceDir);
      const relSourceToOut = path.relative(resolvedSourceDir, resolvedOutDir);
      const outOverlapsSource =
        relOutToSource === "" ||
        (!relOutToSource.startsWith("..") && !path.isAbsolute(relOutToSource)) ||
        relSourceToOut === "" ||
        (!relSourceToOut.startsWith("..") && !path.isAbsolute(relSourceToOut));
      if (outOverlapsSource) {
        throw new Error(
          `Refusing to export Godot desktop build overlapping sourceDir: outDir=${resolvedOutDir}, sourceDir=${resolvedSourceDir}`,
        );
      }

      // Check desktop export templates early before creating build staging directories or spawning Godot.
      const executablePin = opts.executablePin !== undefined ? opts.executablePin
        : opts.runProcessImpl ? null : await resolveDesktopExecutablePin(opts.executable);
      const templateCheck = await checkGodotDesktopTemplates({
        executablePin,
        platform: opts.platform,
        ...(opts.arch ? { arch: opts.arch } : {}),
        ...(opts.executable ? { executable: opts.executable } : {}),
        ...(opts.templatesFolder ? { templatesFolder: opts.templatesFolder } : {}),
        ...(opts.godotVersion ? { godotVersion: opts.godotVersion } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.runProcessImpl ? { runProcessImpl: opts.runProcessImpl } : {}),
      });
      if (!templateCheck.ok) {
        throw new GodotDesktopExportError(templateCheck.code, templateCheck.guidance, templateCheck);
      }

      const { executable, godotVersion, build, templatesFolder, arch: resolvedArch } = templateCheck;

      await mkdir(outParent, { recursive: true });
      const buildWorkDir = await mkdtemp(
        path.join(os.tmpdir(), `pm-godot-native-build-${randomUUID().slice(0, 8)}-`),
      );
      let stageOutDir: string | undefined;
      let stagePromoted = false;

      try {
        const stagedOut = await mkdtemp(
          path.join(outParent, `.pm-godot-native-out-${randomUUID().slice(0, 8)}-`),
        );
        stageOutDir = stagedOut;
        await copyWorkspaceNoSymlinks(canonicalSourceDir, buildWorkDir, opts.signal);

        const projectFileStat = await lstat(path.join(buildWorkDir, "project.godot")).catch(() => null);
        if (!projectFileStat || projectFileStat.isSymbolicLink() || !projectFileStat.isFile()) {
          throw new Error(`Missing required project.godot in Godot export sourceDir: ${opts.sourceDir}`);
        }

        const builtFromSourceRev = await computeTrackedSourceDigest(buildWorkDir, opts.signal);
        if (opts.expectedSourceRev !== undefined && builtFromSourceRev !== opts.expectedSourceRev) {
          throw new GodotDesktopExportError(
            "GODOT_SOURCE_REV_MISMATCH",
            `Godot desktop export sourceRev mismatch: expected ${opts.expectedSourceRev}, got ${builtFromSourceRev}`,
          );
        }
        await stripOfflineArtSourceDir(buildWorkDir, opts.signal);

        const unsafe = await scanGodotScriptsForUnsafeApis(buildWorkDir);
        if (unsafe.length > 0) {
          throw new GodotDesktopExportError(
            "GODOT_UNSAFE_GDSCRIPT",
            `Blocked unsafe GDScript API before Godot desktop export:\n${unsafe
              .map((u) => `- ${u.file}: ${u.message}`)
              .join("\n")}`,
          );
        }

        const detectedProjectName = await readProjectGodotName(buildWorkDir);
        const appName = opts.appName?.trim() || detectedProjectName?.trim() || "PressMakeGame";
        const entryFile = getDesktopArtifactFilename(opts.platform, resolvedArch, appName);
        const stagedArtifact = path.join(stageOutDir, entryFile);

        const presetName = await injectDesktopExportPreset({
          buildWorkDir,
          platform: opts.platform,
          arch: resolvedArch,
          appName,
          exportPath: stagedArtifact,
          godotMinor: build.minor,
          ...(opts.bundleIdentifier ? { bundleIdentifier: opts.bundleIdentifier } : {}),
        });

        const importTimeoutMs = Math.min(opts.timeoutMs ?? 300_000, 300_000);
        const importRes = opts.runProcessImpl
          ? (opts.onProgress?.("Importing Godot project resources..."),
            await opts.runProcessImpl(executable, ["--headless", "--path", buildWorkDir, "--import"], {
              cwd: buildWorkDir,
              ...(opts.signal ? { signal: opts.signal } : {}),
              timeoutMs: importTimeoutMs,
              ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
              sandbox: {
                writableDirs: [buildWorkDir, stageOutDir],
                templatesFolder,
              },
              keepUserAppData: false,
              requireOsSandbox: true,
              ...(executablePin ? { executablePin } : {}),
            }))
          : await runIsolatedGodotImport(executable, buildWorkDir, {
              writableDirs: [buildWorkDir, stageOutDir],
              templatesFolder,
              ...(executablePin ? { executablePin } : {}),
              ...(opts.signal ? { signal: opts.signal } : {}),
              timeoutMs: importTimeoutMs,
              ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
            });

        const importErrors = [...new Set([...importRes.errors, ...extractGodotErrors(importRes.output)])];
        if (importRes.exitCode !== 0 || importErrors.length) {
          throw new GodotDesktopExportError(
            "GODOT_IMPORT_FAILED",
            `Godot --import failed before ${opts.platform} desktop export (exit ${importRes.exitCode}):\n${
              importErrors.join("\n") || importRes.output.slice(-3000)
            }`,
          );
        }

        opts.onProgress?.(`Exporting Godot ${opts.platform} (${resolvedArch}) release build...`);
        const processRunner = opts.runProcessImpl ?? runGodotProcess;
        const exportRes = await processRunner(
          executable,
          ["--headless", "--path", buildWorkDir, "--export-release", presetName, stagedArtifact],
          {
            cwd: buildWorkDir,
            ...(opts.signal ? { signal: opts.signal } : {}),
            timeoutMs: opts.timeoutMs ?? 480_000,
            ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
            sandbox: {
              writableDirs: [buildWorkDir, stageOutDir],
              templatesFolder,
            },
            keepUserAppData: false,
            requireOsSandbox: true,
            ...(executablePin ? { executablePin } : {}),
          },
        );

        const fatalErrors = [...new Set([...exportRes.errors, ...extractGodotErrors(exportRes.output)])];
        if (exportRes.exitCode !== 0 || fatalErrors.length) {
          throw new GodotDesktopExportError(
            "GODOT_EXPORT_FAILED",
            `Godot ${opts.platform} desktop export failed (exit ${exportRes.exitCode}):\n${
              fatalErrors.join("\n") || exportRes.output.slice(-3000)
            }`,
          );
        }

        await assertTreeHasNoSymlinks(stageOutDir, opts.signal);
        const artifactStat = await lstat(stagedArtifact).catch(() => null);
        if (!artifactStat || artifactStat.isSymbolicLink() || !artifactStat.isFile() || artifactStat.size === 0) {
          throw new GodotDesktopExportError(
            "GODOT_EXPORT_OUTPUT_MISSING",
            `Godot ${opts.platform} export completed without producing a non-empty artifact at "${entryFile}".`,
          );
        }

        if (opts.platform === "Linux" && process.platform !== "win32" && !(artifactStat.mode & 0o111)) {
          await chmod(stagedArtifact, 0o755);
        }
        const { sha256Hex, bytes: artifactBytes } = await sha256FileStreaming(stagedArtifact, opts.signal);
        if (artifactBytes === 0) {
          throw new GodotDesktopExportError(
            "GODOT_EXPORT_OUTPUT_MISSING",
            `Godot ${opts.platform} export produced an empty artifact at "${entryFile}".`,
          );
        }

        opts.signal?.throwIfAborted();
        await atomicSwapDirectory(stageOutDir, resolvedOutDir);
        stagePromoted = true;

        return {
          ...exportRes,
          platform: opts.platform,
          arch: resolvedArch,
          presetName,
          outDir: resolvedOutDir,
          entryFile,
          artifactPath: path.join(resolvedOutDir, entryFile),
          artifactBytes,
          sha256: sha256Hex,
          builtFromSourceRev,
          godotVersion,
          templatesFolder,
        };
      } finally {
        await rm(buildWorkDir, { recursive: true, force: true }).catch(() => {});
        if (!stagePromoted && stageOutDir) {
          await rm(stageOutDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    });

  desktopExportQueues.set(resolvedOutDir, task);
  try {
    return await task;
  } finally {
    if (desktopExportQueues.get(resolvedOutDir) === task) {
      desktopExportQueues.delete(resolvedOutDir);
    }
  }
}
