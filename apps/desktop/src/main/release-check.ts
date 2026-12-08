import { verifyOfflineArtKit } from "@pressmake/core";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_GITHUB_REPO_SLUG = "kf953741/press-make";
export const DEFAULT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_UPDATE_TIMEOUT_MS = 8_000;
export const MAX_STAGED_ART_KIT_BYTES = 12 * 1024 * 1024;
export const MAX_STAGED_ENGINE_LIBS_BYTES = 40 * 1024 * 1024;
export const MAX_STAGED_PHASER_BYTES = 16 * 1024 * 1024;
export const MAX_STAGED_THREE_BYTES = 20 * 1024 * 1024;

const REPO_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

function isValidRepoSlug(slug: string): boolean {
  if (!REPO_SLUG_RE.test(slug) || slug.includes("..")) return false;
  const [owner, repo] = slug.split("/");
  if (!owner || !repo) return false;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return false;
  return true;
}
const SEMVER_PARSE_RE =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
  build?: string;
  normalized: string;
}

export function parseSemver(version: string): ParsedSemver {
  const m = SEMVER_PARSE_RE.exec(version.trim());
  if (!m) {
    throw new Error(`Invalid SemVer string: "${version}"`);
  }
  const major = Number.parseInt(m[1]!, 10);
  const minor = Number.parseInt(m[2]!, 10);
  const patch = Number.parseInt(m[3]!, 10);
  const prerelease = m[4] ? m[4].split(".") : [];
  const build = m[5];
  const normalized =
    `${major}.${minor}.${patch}` + (prerelease.length > 0 ? `-${prerelease.join(".")}` : "");
  return {
    major,
    minor,
    patch,
    prerelease,
    ...(build !== undefined ? { build } : {}),
    normalized,
  };
}

export function isValidSemver(version: string): boolean {
  try {
    parseSemver(version);
    return true;
  } catch {
    return false;
  }
}

/**
 * Compares two SemVer 2.0 versions (strips optional leading "v", handles prerelease precedence).
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      // Numeric identifiers always have lower precedence than non-numeric identifiers (SemVer §11.4.3).
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export type UpdateFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CheckForAppUpdatesOptions {
  currentVersion: string;
  repoSlug?: string;
  cacheFilePath: string;
  optOut?: boolean;
  isSmokeTest?: boolean;
  fetchImpl?: UpdateFetchLike;
  nowMs?: number;
  ttlMs?: number;
  timeoutMs?: number;
  forceRefresh?: boolean;
}

export interface AppUpdateCheckResult {
  status: "disabled" | "up_to_date" | "update_available" | "error";
  reason?: "smoke_test" | "opt_out";
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  updateAvailable: boolean;
  fromCache: boolean;
  checkedAtMs: number;
  error?: string;
}

interface UpdateCacheRecord {
  schemaVersion: 1;
  repoSlug: string;
  latestVersion: string;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  checkedAtMs: number;
}

function sanitizeReleaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.hostname !== "github.com" && !parsed.hostname.endsWith(".github.com")) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

async function readCacheFileSafe(
  cacheFilePath: string,
  expectedRepoSlug: string,
): Promise<UpdateCacheRecord | null> {
  try {
    const st = await lstat(cacheFilePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) return null;
    const raw = await readFile(cacheFilePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<UpdateCacheRecord>;
    if (
      rec.schemaVersion !== 1 ||
      rec.repoSlug !== expectedRepoSlug ||
      typeof rec.latestVersion !== "string" ||
      !isValidSemver(rec.latestVersion) ||
      typeof rec.checkedAtMs !== "number" ||
      !Number.isFinite(rec.checkedAtMs)
    ) {
      return null;
    }
    const releaseUrl = sanitizeReleaseUrl(rec.releaseUrl);
    return {
      schemaVersion: 1,
      repoSlug: rec.repoSlug,
      latestVersion: rec.latestVersion,
      checkedAtMs: rec.checkedAtMs,
      ...(releaseUrl !== undefined ? { releaseUrl } : {}),
      ...(typeof rec.publishedAt === "string" ? { publishedAt: rec.publishedAt } : {}),
      ...(typeof rec.notes === "string" ? { notes: rec.notes.slice(0, 1500) } : {}),
    };
  } catch {
    return null;
  }
}

async function writeCacheFileAtomic(cacheFilePath: string, record: UpdateCacheRecord): Promise<void> {
  try {
    const dir = path.dirname(cacheFilePath);
    await mkdir(dir, { recursive: true });
    try {
      const existing = await lstat(cacheFilePath);
      if (existing.isSymbolicLink()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const tmp = path.join(dir, `.pm-update-${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
    try {
      await rename(tmp, cacheFilePath);
    } catch {
      await unlink(tmp).catch(() => {});
    }
  } catch {
    // Cache persistence failures must never fail an update check.
  }
}

/**
 * Non-blocking, cached GitHub Releases update check.
 * Strictly disabled under smoke tests or user opt-out, HTTPS-only with redirect: "manual".
 */
export async function checkForAppUpdates(
  options: CheckForAppUpdatesOptions,
): Promise<AppUpdateCheckResult> {
  const nowMs = options.nowMs ?? Date.now();
  const currentVersion = options.currentVersion.trim();

  if (options.isSmokeTest === true) {
    return {
      status: "disabled",
      reason: "smoke_test",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
    };
  }

  if (options.optOut === true) {
    return {
      status: "disabled",
      reason: "opt_out",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
    };
  }

  if (!isValidSemver(currentVersion)) {
    return {
      status: "error",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
      error: `Invalid currentVersion "${currentVersion}"`,
    };
  }

  const repoSlug = (options.repoSlug ?? DEFAULT_GITHUB_REPO_SLUG).trim();
  if (!isValidRepoSlug(repoSlug)) {
    return {
      status: "error",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
      error: `Invalid GitHub repository slug "${repoSlug}"`,
    };
  }

  const ttlMs = options.ttlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS;
  if (!options.forceRefresh) {
    const cached = await readCacheFileSafe(options.cacheFilePath, repoSlug);
    if (cached && nowMs - cached.checkedAtMs >= 0 && nowMs - cached.checkedAtMs < ttlMs) {
      const updateAvailable = compareSemver(cached.latestVersion, currentVersion) > 0;
      return {
        status: updateAvailable ? "update_available" : "up_to_date",
        currentVersion,
        latestVersion: cached.latestVersion,
        ...(cached.releaseUrl !== undefined ? { releaseUrl: cached.releaseUrl } : {}),
        ...(cached.publishedAt !== undefined ? { publishedAt: cached.publishedAt } : {}),
        ...(cached.notes !== undefined ? { notes: cached.notes } : {}),
        updateAvailable,
        fromCache: true,
        checkedAtMs: cached.checkedAtMs,
      };
    }
  }

  const endpoint = new URL(`https://api.github.com/repos/${repoSlug}/releases/latest`);
  if (endpoint.protocol !== "https:" || endpoint.hostname !== "api.github.com") {
    return {
      status: "error",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
      error: "Update endpoint must be https://api.github.com",
    };
  }

  const fetchFn: UpdateFetchLike =
    options.fetchImpl ??
    ((input, init) => {
      return globalThis.fetch(input, init);
    });

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new Error("Timed out checking GitHub Releases");
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, options.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS);
    timer.unref?.();
  });
  timeout.catch(() => {});
  const failure = (error: string): AppUpdateCheckResult => ({
    status: "error", currentVersion, updateAvailable: false, fromCache: false, checkedAtMs: nowMs, error,
  });
  let body: unknown;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchFn(endpoint.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `PressMake/${currentVersion}`,
        },
      }),
    );
    fetchPromise.catch(() => {});
    const response = await Promise.race([fetchPromise, timeout]);
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      return failure(`Blocked redirect response (${response.status}) from update endpoint`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return failure(`GitHub Releases API returned HTTP ${response.status}`);
    }
    try {
      const jsonPromise = Promise.resolve().then(() => response.json());
      jsonPromise.catch(() => {});
      body = await Promise.race([jsonPromise, timeout]);
    } catch {
      return failure(controller.signal.aborted ? timeoutError.message : "Invalid JSON payload from GitHub Releases API");
    }
  } catch (err) {
    return failure(err instanceof Error ? err.message : "Network error while checking updates");
  } finally {
    clearTimeout(timer);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: "error",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
      error: "Unexpected release response format",
    };
  }

  const release = body as {
    tag_name?: unknown;
    html_url?: unknown;
    published_at?: unknown;
    body?: unknown;
    draft?: unknown;
  };

  if (release.draft === true || typeof release.tag_name !== "string" || !isValidSemver(release.tag_name)) {
    return {
      status: "error",
      currentVersion,
      updateAvailable: false,
      fromCache: false,
      checkedAtMs: nowMs,
      error: `Release tag_name is missing or not valid SemVer: "${String(release.tag_name)}"`,
    };
  }

  const latestVersion = parseSemver(release.tag_name).normalized;
  const releaseUrl = sanitizeReleaseUrl(release.html_url);
  const publishedAt = typeof release.published_at === "string" ? release.published_at : undefined;
  const notes = typeof release.body === "string" ? release.body.trim().slice(0, 1500) : undefined;

  const cacheRecord: UpdateCacheRecord = {
    schemaVersion: 1,
    repoSlug,
    latestVersion,
    checkedAtMs: nowMs,
    ...(releaseUrl !== undefined ? { releaseUrl } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(notes !== undefined && notes.length > 0 ? { notes } : {}),
  };
  await writeCacheFileAtomic(options.cacheFilePath, cacheRecord);

  const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
  return {
    status: updateAvailable ? "update_available" : "up_to_date",
    currentVersion,
    latestVersion,
    ...(releaseUrl !== undefined ? { releaseUrl } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(notes !== undefined && notes.length > 0 ? { notes } : {}),
    updateAvailable,
    fromCache: false,
    checkedAtMs: nowMs,
  };
}

export interface ReleaseReadinessCheck {
  id: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface StagedDirectoryMetrics {
  bytes: number;
  files: number;
}

export interface StagedEngineLibsBreakdown {
  total: StagedDirectoryMetrics;
  phaser: StagedDirectoryMetrics;
  three: StagedDirectoryMetrics;
  gameSdk: StagedDirectoryMetrics;
  threeRuntime: StagedDirectoryMetrics;
  other: StagedDirectoryMetrics;
}

export interface DesktopReleaseCheckOptions {
  appVersion: string;
  desktopDir: string;
  repoRoot?: string;
  stageDir?: string;
  verifySharedVerificationBundle?: boolean;
  maxArtKitBytes?: number;
  maxEngineLibsBytes?: number;
  maxPhaserBytes?: number;
  maxThreeBytes?: number;
  requiredFiles?: readonly string[];
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  requireSigning?: boolean;
}

export interface DesktopReleaseCheckReport {
  ok: boolean;
  appVersion: string;
  checks: ReleaseReadinessCheck[];
  errors: string[];
  warnings: string[];
  engineLibsBreakdown?: StagedEngineLibsBreakdown;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function measureDirectoryNoSymlinks(
  rootDir: string,
  label: string,
): Promise<{ ok: true; totalBytes: number; fileCount: number } | { ok: false; error: string }> {
  let totalBytes = 0;
  let fileCount = 0;
  async function walk(dir: string): Promise<string | null> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      return `Unable to read staged directory ${dir}: ${err instanceof Error ? err.message : String(err)}`;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        return `Symlink forbidden inside staged ${label}: ${full}`;
      }
      if (st.isDirectory()) {
        const err = await walk(full);
        if (err) return err;
      } else if (st.isFile()) {
        totalBytes += st.size;
        fileCount += 1;
      } else {
        return `Unexpected non-regular file inside staged ${label}: ${full}`;
      }
    }
    return null;
  }
  const rootStat = await lstat(rootDir).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, error: `Missing staged ${label} directory: ${rootDir}` };
  }
  const walkErr = await walk(rootDir);
  if (walkErr) return { ok: false, error: walkErr };
  return { ok: true, totalBytes, fileCount };
}

/**
 * Runs a pure-Node desktop release readiness audit (version parity, required staged/built artifacts,
 * smoke-flag hygiene, and signing env readiness).
 */
export async function runDesktopReleaseCheck(
  options: DesktopReleaseCheckOptions,
): Promise<DesktopReleaseCheckReport> {
  const checks: ReleaseReadinessCheck[] = [];
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  let engineLibsBreakdown: StagedEngineLibsBreakdown | undefined;

  if (isValidSemver(options.appVersion)) {
    checks.push({
      id: "semver",
      status: "pass",
      message: `Release version ${options.appVersion} is valid SemVer 2.0`,
    });
  } else {
    checks.push({
      id: "semver",
      status: "fail",
      message: `Invalid release SemVer: "${options.appVersion}"`,
    });
  }

  // Verify desktop package.json version alignment
  const pkgPath = path.join(options.desktopDir, "package.json");
  try {
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version === options.appVersion) {
      checks.push({
        id: "desktop_package_version",
        status: "pass",
        message: `desktop package.json version matches (${pkg.version})`,
      });
    } else {
      checks.push({
        id: "desktop_package_version",
        status: "fail",
        message: `desktop package.json version ("${String(pkg.version)}") does not match appVersion ("${options.appVersion}")`,
      });
    }
  } catch (err) {
    checks.push({
      id: "desktop_package_version",
      status: "fail",
      message: `Unable to read ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // Ensure smoke test mode is NOT left enabled for a release build
  if (env.PRESSMAKE_SMOKE_TEST === "1" || env.IS_SMOKE_TEST === "1") {
    checks.push({
      id: "smoke_flag_clean",
      status: "fail",
      message: "Smoke test environment flag is enabled during release check",
    });
  } else {
    checks.push({
      id: "smoke_flag_clean",
      status: "pass",
      message: "Smoke test flags are clear",
    });
  }

  // Required built files inside desktopDir
  const required = options.requiredFiles ?? ["dist/main/index.js", "dist/preload/index.cjs"];
  for (const rel of required) {
    const abs = path.join(options.desktopDir, rel);
    const present = await fileExists(abs);
    checks.push({
      id: `artifact:${rel}`,
      status: present ? "pass" : "fail",
      message: present ? `Found required artifact ${rel}` : `Missing required artifact: ${rel}`,
    });
  }

  // Optional staged app verification
  if (options.stageDir) {
    const repoRoot = options.repoRoot ?? path.resolve(options.desktopDir, "../..");
    const stagedRequired = [
      "dist/main.mjs",
      "dist/packaged-smoke.mjs",
      "dist/preload.cjs",
      "renderer/index.html",
      "renderer/app.js",
      "renderer/glb-webgl.js",
      "extra-runtime/worker/studio-worker.mjs",
      "extra-runtime/worker/pressmake-mcp.mjs",
      "extra-runtime/worker/acp-stdio-relay.mjs",
      "extra-runtime/worker/behavior-module-quickjs.wasm",
      "extra-runtime/engine-libs/phaser/package.json",
      "extra-runtime/engine-libs/three/package.json",
      "extra-runtime/engine-libs/three/build/three.module.js",
      "extra-runtime/engine-libs/three/build/three.core.js",
      "extra-runtime/engine-libs/@pressmake/game-sdk/dist/index.js",
      "extra-runtime/engine-libs/@pressmake/three-runtime/dist/index.js",
      "extra-runtime/scripts/process_actor_glb.py",
      "extra-runtime/art-kit/manifest.json",
      "extra-runtime/kitbash/build_kitbash.py",
    ];
    for (const rel of stagedRequired) {
      const abs = path.join(options.stageDir, rel);
      const present = await fileExists(abs);
      checks.push({
        id: `staged:${rel}`,
        status: present ? "pass" : "fail",
        message: present ? `Found staged file ${rel}` : `Missing staged file: ${rel}`,
      });
    }

    const duplicateMainWasm = await lstat(
      path.join(options.stageDir, "dist", "behavior-module-quickjs.wasm"),
    ).then(() => true, () => false);
    checks.push({
      id: "staged_hygiene:no_duplicate_main_quickjs_wasm",
      status: duplicateMainWasm ? "fail" : "pass",
      message: duplicateMainWasm
        ? "Redundant dist/behavior-module-quickjs.wasm found in staged app.asar payload (only extra-runtime/worker/behavior-module-quickjs.wasm is needed)"
        : "No redundant dist/behavior-module-quickjs.wasm in staged app.asar payload",
    });

    if (options.verifySharedVerificationBundle) {
      const bundleSpecs: ReadonlyArray<{
        readonly rel: string;
        readonly requiredMarker: string;
        readonly forbiddenMarker?: string;
      }> = [
        {
          rel: "dist/main.mjs",
          requiredMarker: "electron-shared-verification@",
          forbiddenMarker: "safe_storage_byok_canary_zero_leak",
        },
        { rel: "extra-runtime/worker/studio-worker.mjs", requiredMarker: "run_shared_verification" },
      ];
      for (const spec of bundleSpecs) {
        const abs = path.join(options.stageDir, spec.rel);
        if (!(await fileExists(abs))) {
          checks.push({
            id: `staged_shared_verification:${spec.rel}`,
            status: "fail",
            message: `Missing staged bundle for shared verification check: ${spec.rel}`,
          });
          continue;
        }
        const source = await readFile(abs, "utf8");
        const hasPlaywrightImport = /(?:from|require\s*\(|import\s*\()\s*["']playwright(?:-core)?["']/.test(source);
        const hasRequiredMarker = source.includes(spec.requiredMarker);
        const hasForbiddenMarker = spec.forbiddenMarker ? source.includes(spec.forbiddenMarker) : false;
        checks.push({
          id: `staged_shared_verification:${spec.rel}`,
          status: !hasPlaywrightImport && hasRequiredMarker && !hasForbiddenMarker ? "pass" : "fail",
          message: hasPlaywrightImport
            ? `Staged ${spec.rel} illegally imports playwright-core`
            : !hasRequiredMarker
              ? `Staged ${spec.rel} is missing required shared verification marker "${spec.requiredMarker}"`
              : hasForbiddenMarker
                ? `Staged ${spec.rel} illegally embeds extracted smoke harness marker "${spec.forbiddenMarker}"`
                : `Staged ${spec.rel} bundles shared verification transport with zero playwright-core imports`,
        });
      }
    }

    // Byte-for-byte parity between source and staged offline Art Kit manifest & Kitbash builder
    const parityPairs: ReadonlyArray<{ id: string; sourceRel: string; stagedRel: string }> = [
      {
        id: "staged_parity:art-kit/manifest.json",
        sourceRel: "packages/core/assets/art-kit/manifest.json",
        stagedRel: "extra-runtime/art-kit/manifest.json",
      },
      {
        id: "staged_parity:kitbash/build_kitbash.py",
        sourceRel: "packages/core/scripts/kitbash/build_kitbash.py",
        stagedRel: "extra-runtime/kitbash/build_kitbash.py",
      },
    ];
    for (const pair of parityPairs) {
      const srcPath = path.join(repoRoot, pair.sourceRel);
      const stagedPath = path.join(options.stageDir, pair.stagedRel);
      const [srcOk, stagedOk] = await Promise.all([fileExists(srcPath), fileExists(stagedPath)]);
      if (!srcOk || !stagedOk) {
        checks.push({
          id: pair.id,
          status: "fail",
          message: !srcOk
            ? `Missing source file for parity check: ${pair.sourceRel}`
            : `Missing staged file for parity check: ${pair.stagedRel}`,
        });
        continue;
      }
      const [srcBuf, stagedBuf] = await Promise.all([readFile(srcPath), readFile(stagedPath)]);
      const identical = srcBuf.equals(stagedBuf);
      checks.push({
        id: pair.id,
        status: identical ? "pass" : "fail",
        message: identical
          ? `Staged ${pair.stagedRel} matches ${pair.sourceRel} byte-for-byte (${stagedBuf.byteLength} bytes)`
          : `Staged ${pair.stagedRel} differs from source ${pair.sourceRel}`,
      });
    }

    // Enforce strict <= 12 MB size budget for staged offline art-kit
    const maxArtKitBytes = options.maxArtKitBytes ?? MAX_STAGED_ART_KIT_BYTES;
    const artKitDir = path.join(options.stageDir, "extra-runtime", "art-kit");
    try {
      const manifest = await verifyOfflineArtKit(artKitDir);
      checks.push({
        id: "staged_integrity:art-kit",
        status: "pass",
        message: `Verified size and SHA-256 for all ${manifest.entries.length} staged art-kit payloads`,
      });
    } catch (error) {
      checks.push({
        id: "staged_integrity:art-kit",
        status: "fail",
        message: `Staged art-kit manifest or payload verification failed: ${String(error)}`,
      });
    }
    const measured = await measureDirectoryNoSymlinks(artKitDir, "art-kit");
    if (!measured.ok) {
      checks.push({
        id: "staged_budget:art-kit",
        status: "fail",
        message: measured.error,
      });
    } else if (measured.totalBytes > maxArtKitBytes) {
      checks.push({
        id: "staged_budget:art-kit",
        status: "fail",
        message: `Staged art-kit size (${formatMb(measured.totalBytes)}) exceeds ${formatMb(maxArtKitBytes)} budget`,
      });
    } else {
      checks.push({
        id: "staged_budget:art-kit",
        status: "pass",
        message: `Staged art-kit size (${formatMb(measured.totalBytes)}) is within ${formatMb(maxArtKitBytes)} budget`,
      });
    }

    // Enforce strict engine-libs size ceilings and emit size/file-count breakdown telemetry
    const maxEngineLibsBytes = options.maxEngineLibsBytes ?? MAX_STAGED_ENGINE_LIBS_BYTES;
    const maxPhaserBytes = options.maxPhaserBytes ?? MAX_STAGED_PHASER_BYTES;
    const maxThreeBytes = options.maxThreeBytes ?? MAX_STAGED_THREE_BYTES;
    const engineLibsDir = path.join(options.stageDir, "extra-runtime", "engine-libs");
    const [
      engineLibsMeasured,
      phaserMeasured,
      threeMeasured,
      gameSdkMeasured,
      threeRuntimeMeasured,
    ] = await Promise.all([
      measureDirectoryNoSymlinks(engineLibsDir, "engine-libs"),
      measureDirectoryNoSymlinks(path.join(engineLibsDir, "phaser"), "engine-libs/phaser"),
      measureDirectoryNoSymlinks(path.join(engineLibsDir, "three"), "engine-libs/three"),
      measureDirectoryNoSymlinks(path.join(engineLibsDir, "@pressmake", "game-sdk"), "engine-libs/@pressmake/game-sdk"),
      measureDirectoryNoSymlinks(path.join(engineLibsDir, "@pressmake", "three-runtime"), "engine-libs/@pressmake/three-runtime"),
    ]);

    if (!phaserMeasured.ok) {
      checks.push({
        id: "staged_budget:engine-libs/phaser",
        status: "fail",
        message: phaserMeasured.error,
      });
    } else if (phaserMeasured.totalBytes > maxPhaserBytes) {
      checks.push({
        id: "staged_budget:engine-libs/phaser",
        status: "fail",
        message: `Staged engine-libs/phaser size (${formatMb(phaserMeasured.totalBytes)}, ${phaserMeasured.fileCount} files) exceeds ${formatMb(maxPhaserBytes)} budget`,
      });
    } else {
      checks.push({
        id: "staged_budget:engine-libs/phaser",
        status: "pass",
        message: `Staged engine-libs/phaser size (${formatMb(phaserMeasured.totalBytes)}, ${phaserMeasured.fileCount} files) is within ${formatMb(maxPhaserBytes)} budget`,
      });
    }

    if (!threeMeasured.ok) {
      checks.push({
        id: "staged_budget:engine-libs/three",
        status: "fail",
        message: threeMeasured.error,
      });
    } else if (threeMeasured.totalBytes > maxThreeBytes) {
      checks.push({
        id: "staged_budget:engine-libs/three",
        status: "fail",
        message: `Staged engine-libs/three size (${formatMb(threeMeasured.totalBytes)}, ${threeMeasured.fileCount} files) exceeds ${formatMb(maxThreeBytes)} budget`,
      });
    } else {
      checks.push({
        id: "staged_budget:engine-libs/three",
        status: "pass",
        message: `Staged engine-libs/three size (${formatMb(threeMeasured.totalBytes)}, ${threeMeasured.fileCount} files) is within ${formatMb(maxThreeBytes)} budget`,
      });
    }

    if (!engineLibsMeasured.ok) {
      checks.push({
        id: "staged_budget:engine-libs",
        status: "fail",
        message: engineLibsMeasured.error,
      });
    } else {
      const phaserMetrics: StagedDirectoryMetrics = phaserMeasured.ok
        ? { bytes: phaserMeasured.totalBytes, files: phaserMeasured.fileCount }
        : { bytes: 0, files: 0 };
      const threeMetrics: StagedDirectoryMetrics = threeMeasured.ok
        ? { bytes: threeMeasured.totalBytes, files: threeMeasured.fileCount }
        : { bytes: 0, files: 0 };
      const gameSdkMetrics: StagedDirectoryMetrics = gameSdkMeasured.ok
        ? { bytes: gameSdkMeasured.totalBytes, files: gameSdkMeasured.fileCount }
        : { bytes: 0, files: 0 };
      const threeRuntimeMetrics: StagedDirectoryMetrics = threeRuntimeMeasured.ok
        ? { bytes: threeRuntimeMeasured.totalBytes, files: threeRuntimeMeasured.fileCount }
        : { bytes: 0, files: 0 };
      const accountedBytes =
        phaserMetrics.bytes + threeMetrics.bytes + gameSdkMetrics.bytes + threeRuntimeMetrics.bytes;
      const accountedFiles =
        phaserMetrics.files + threeMetrics.files + gameSdkMetrics.files + threeRuntimeMetrics.files;
      const otherMetrics: StagedDirectoryMetrics = {
        bytes: Math.max(0, engineLibsMeasured.totalBytes - accountedBytes),
        files: Math.max(0, engineLibsMeasured.fileCount - accountedFiles),
      };
      engineLibsBreakdown = {
        total: { bytes: engineLibsMeasured.totalBytes, files: engineLibsMeasured.fileCount },
        phaser: phaserMetrics,
        three: threeMetrics,
        gameSdk: gameSdkMetrics,
        threeRuntime: threeRuntimeMetrics,
        other: otherMetrics,
      };
      const breakdownDetail =
        `[phaser=${formatMb(phaserMetrics.bytes)}/${phaserMetrics.files} files, ` +
        `three=${formatMb(threeMetrics.bytes)}/${threeMetrics.files} files, ` +
        `game-sdk=${formatMb(gameSdkMetrics.bytes)}/${gameSdkMetrics.files} files, ` +
        `three-runtime=${formatMb(threeRuntimeMetrics.bytes)}/${threeRuntimeMetrics.files} files` +
        (otherMetrics.files > 0 || otherMetrics.bytes > 0
          ? `, other=${formatMb(otherMetrics.bytes)}/${otherMetrics.files} files`
          : "") +
        "]";
      if (engineLibsMeasured.totalBytes > maxEngineLibsBytes) {
        checks.push({
          id: "staged_budget:engine-libs",
          status: "fail",
          message: `Staged engine-libs size (${formatMb(engineLibsMeasured.totalBytes)}, ${engineLibsMeasured.fileCount} files) exceeds ${formatMb(maxEngineLibsBytes)} budget ${breakdownDetail}`,
        });
      } else {
        checks.push({
          id: "staged_budget:engine-libs",
          status: "pass",
          message: `Staged engine-libs size (${formatMb(engineLibsMeasured.totalBytes)}, ${engineLibsMeasured.fileCount} files) is within ${formatMb(maxEngineLibsBytes)} budget ${breakdownDetail}`,
        });
      }
    }
  }

  // Code signing readiness advisory
  const hasSigning =
    platform === "darwin"
      ? Boolean(env.CSC_LINK || env.CSC_NAME || env.APPLE_ID)
      : platform === "win32"
        ? Boolean(env.WIN_CSC_LINK || env.CSC_LINK)
        : true;
  if (hasSigning) {
    checks.push({
      id: "code_signing",
      status: "pass",
      message: `Signing credentials configured for ${platform}`,
    });
  } else {
    checks.push({
      id: "code_signing",
      status: options.requireSigning ? "fail" : "warn",
      message: `Code signing credentials not configured for ${platform}`,
    });
  }

  const errors = checks.filter((c) => c.status === "fail").map((c) => c.message);
  const warnings = checks.filter((c) => c.status === "warn").map((c) => c.message);

  return {
    ok: errors.length === 0,
    appVersion: options.appVersion,
    checks,
    errors,
    warnings,
    ...(engineLibsBreakdown ? { engineLibsBreakdown } : {}),
  };
}
