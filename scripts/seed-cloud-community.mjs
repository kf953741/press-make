#!/usr/bin/env node
/**
 * Official curated template publisher for PressMake Cloud Community cold-start seeding.
 *
 * Scaffolds and compiles the 6 flagship static 2D/3D templates (2 Phaser 2D + 4 Three.js 3D,
 * strictly excluding `blank` and `godot-4`), validates SHA-256 manifests + secret scans +
 * 16:9 cover images, supports idempotent `--skip-existing` checks, and publishes via
 * `publishArtifactToPressMakeCloud`.
 *
 * Security:
 * - Reads Bearer token strictly from `PRESSMAKE_CLOUD_TOKEN` env var (never hardcoded or CLI arg).
 * - Redacts secrets from all errors and summary output.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  validateReleaseMetadataInput,
} from "../packages/cloud-contract/dist/index.js";
import {
  decodePngRgba,
  encodePngRgba,
  parseRgbHexColor,
  resizeRgba,
} from "../packages/core/dist/index.js";
import { Phaser2DEngineAdapter } from "../packages/engines/phaser-2d/dist/index.js";
import { Three3DEngineAdapter } from "../packages/engines/three-3d/dist/index.js";
import { CANONICAL_TEMPLATE_CATALOG } from "../packages/protocol/dist/index.js";
import {
  inspectAndValidateCoverFile,
  listMyReleases,
  prepareAndScanCloudPublishManifest,
  publishArtifactToPressMakeCloud,
  redactSecrets,
  resolvePressMakeCloudPortalOrigin,
} from "../packages/studio-host/dist/main.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

export const OFFICIAL_SEED_SKELETON_IDS = Object.freeze([
  // Phaser 2D (2)
  "pixel-dash",
  "gate-rush",
  // Three.js 3D (4)
  "reedlight-post",
  "alpine-drift",
  "toy-warehouse-night-race",
  "unbound-nightline",
]);

const OFFICIAL_SEED_SET = new Set(OFFICIAL_SEED_SKELETON_IDS);
const SUPPORTED_ENGINE_SET = new Set(CLOUD_PHASE1_SUPPORTED_ENGINES);
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}\s_-]{0,23}$/u;
const COVER_TARGET_WIDTH = 640;
const COVER_TARGET_HEIGHT = 360;
const TARGET_16X9_RATIO = 16 / 9;
const MAX_ASPECT_DRIFT = 0.05;

export const SEED_USAGE = [
  "Usage: PRESSMAKE_CLOUD_TOKEN=<token> node scripts/seed-cloud-community.mjs [options]",
  "",
  "Options:",
  "  --dry-run             Scaffold, compile, scan manifest & validate 16:9 covers without uploading",
  "  --portal <origin>     Cloud portal origin override (default: PRESSMAKE_CLOUD_PORTAL_ORIGIN / https://play.bigsmart.cc)",
  "  --only <id1,id2>      Comma-separated subset of official skeleton IDs to process",
  "  --limit <n>           Maximum number of templates to process (positive integer)",
  "  --skip-existing       Skip templates that already have an active public release (default: true)",
  "  --no-skip-existing    Do not check/skip existing releases",
  "  --force               Force publishing a new release even when an active public release exists",
  "  --capture-live        Try headless Playwright 16:9 live screenshot capture via @pressmake/playtest before fallback",
  "  --json                Print machine-readable JSON summary only",
  "  -h, --help            Show this help text",
].join("\n");

/**
 * Computes the canonical idempotent `projectKey` for an official curated seed template.
 * Note: `@pressmake/cloud-contract` enforces `PROJECT_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/`,
 * so `-` is used as the separator instead of `:`.
 */
export function seedProjectKeyFor(skeletonId) {
  return `official-seed-${skeletonId}`;
}

export function isApproximately16x9(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  return Math.abs(width / height - TARGET_16X9_RATIO) <= MAX_ASPECT_DRIFT;
}

export function parseSeedArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      portal: { type: "string" },
      only: { type: "string", multiple: true },
      limit: { type: "string" },
      "skip-existing": { type: "boolean" },
      "no-skip-existing": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "capture-live": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(", ")}`);
  }
  if (values.help) {
    return { help: true };
  }

  let only;
  if (values.only && values.only.length > 0) {
    const parsedIds = values.only
      .flatMap((chunk) => chunk.split(","))
      .map((item) => item.trim())
      .filter(Boolean);
    if (parsedIds.length === 0) {
      throw new Error("--only must contain at least one template skeletonId");
    }
    const deduped = [];
    const seen = new Set();
    for (const id of parsedIds) {
      if (!OFFICIAL_SEED_SET.has(id)) {
        throw new Error(
          `Unsupported or unknown seed template "${id}". Allowed: ${OFFICIAL_SEED_SKELETON_IDS.join(", ")}`,
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        deduped.push(id);
      }
    }
    only = deduped;
  }

  let limit;
  if (values.limit !== undefined) {
    if (!/^[1-9]\d*$/.test(values.limit.trim())) {
      throw new Error(`--limit must be a positive integer (received "${values.limit}")`);
    }
    limit = Number(values.limit.trim());
  }

  const portal = values.portal?.trim() || undefined;
  const force = Boolean(values.force);
  const noSkip = Boolean(values["no-skip-existing"]);
  const skipExisting = force || noSkip ? false : values["skip-existing"] !== false;

  return {
    help: false,
    dryRun: Boolean(values["dry-run"]),
    portal,
    only,
    limit,
    skipExisting,
    force,
    captureLive: Boolean(values["capture-live"]),
    json: Boolean(values.json),
  };
}

export function selectOfficialSeedTemplates(opts = {}) {
  const catalogById = new Map(CANONICAL_TEMPLATE_CATALOG.map((spec) => [spec.skeletonId, spec]));
  const orderedIds = opts.only && opts.only.length > 0 ? opts.only : OFFICIAL_SEED_SKELETON_IDS;
  const selected = [];

  for (const id of orderedIds) {
    if (!OFFICIAL_SEED_SET.has(id)) {
      throw new Error(
        `Unsupported seed template "${id}". Allowed: ${OFFICIAL_SEED_SKELETON_IDS.join(", ")}`,
      );
    }
    const spec = catalogById.get(id);
    if (!spec) {
      throw new Error(`Official seed template "${id}" is missing from CANONICAL_TEMPLATE_CATALOG`);
    }
    if (!SUPPORTED_ENGINE_SET.has(spec.engineId)) {
      throw new Error(
        `Official seed template "${id}" uses unsupported cloud engine "${spec.engineId}"`,
      );
    }
    selected.push(spec);
  }

  if (opts.limit !== undefined) {
    return selected.slice(0, opts.limit);
  }
  return selected;
}

function sanitizeTag(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw
    .trim()
    .replaceAll(":", "x")
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CLOUD_LIMITS.maxTagLength)
    .trim();
  if (!normalized || !TAG_RE.test(normalized)) return null;
  return normalized;
}

export function buildSeedMetadataForTemplate(spec) {
  const projectKey = seedProjectKeyFor(spec.skeletonId);
  const rawTitle = `${spec.nameZh} · ${spec.name}`;
  const title = rawTitle.slice(0, CLOUD_LIMITS.maxTitleLength).trim();
  const highlightsText =
    Array.isArray(spec.highlights) && spec.highlights.length > 0
      ? `｜${spec.highlights.join(" · ")}`
      : "";
  const description = `${spec.tagline}${highlightsText}`
    .slice(0, CLOUD_LIMITS.maxDescriptionLength)
    .trim();

  const rawTags = [
    "官方精选",
    spec.engineId === "three-3d" ? "3D" : "2D",
    spec.engineId,
    spec.genre,
    ...(Array.isArray(spec.coreVerbs) ? spec.coreVerbs.slice(0, 2) : []),
  ];
  const tags = [];
  const seen = new Set();
  for (const candidate of rawTags) {
    const clean = sanitizeTag(candidate);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(clean);
    if (tags.length >= CLOUD_LIMITS.maxTagsPerRelease) break;
  }

  const metadata = {
    title,
    description,
    tags,
    visibility: "public",
    projectKey,
    revisionNumber: 1,
  };
  const check = validateReleaseMetadataInput(metadata);
  if (!check.ok) {
    throw new Error(`Invalid seed metadata for "${spec.skeletonId}": ${check.error.message}`);
  }
  return check.value;
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function lerpChannel(a, b, t) {
  return Math.max(0, Math.min(255, Math.round(a + (b - a) * t)));
}

function createLetterboxed16x9CoverRgba(sourceImg, palette, width = COVER_TARGET_WIDTH, height = COVER_TARGET_HEIGHT) {
  const c0 = parseRgbHexColor(palette?.[0] ?? "#0F172A", "palette[0]");
  const c1 = parseRgbHexColor(palette?.[1] ?? "#38BDF8", "palette[1]");
  const c2 = parseRgbHexColor(palette?.[2] ?? "#FB7185", "palette[2]");

  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      const centerGlow = Math.max(0, 1 - Math.abs(tx - 0.5) * 1.9);
      const diagWave = 0.5 + 0.5 * Math.sin((tx * 5.2 + ty * 2.1) * Math.PI);
      const baseR = lerpChannel(c0[0], c1[0], ty * 0.45 + centerGlow * 0.2);
      const baseG = lerpChannel(c0[1], c1[1], ty * 0.45 + centerGlow * 0.2);
      const baseB = lerpChannel(c0[2], c1[2], ty * 0.45 + centerGlow * 0.2);
      const idx = (y * width + x) * 4;
      out[idx] = lerpChannel(baseR, c2[0], diagWave * 0.08 * (1 - centerGlow));
      out[idx + 1] = lerpChannel(baseG, c2[1], diagWave * 0.08 * (1 - centerGlow));
      out[idx + 2] = lerpChannel(baseB, c2[2], diagWave * 0.08 * (1 - centerGlow));
      out[idx + 3] = 255;
    }
  }

  const scale = Math.min(width / sourceImg.width, height / sourceImg.height);
  const drawW = Math.max(1, Math.round(sourceImg.width * scale));
  const drawH = Math.max(1, Math.round(sourceImg.height * scale));
  const scaled = resizeRgba(sourceImg, drawW, drawH, "nearest");
  const offsetX = Math.floor((width - drawW) / 2);
  const offsetY = Math.floor((height - drawH) / 2);

  for (let y = 0; y < drawH; y++) {
    const dstY = offsetY + y;
    if (dstY < 0 || dstY >= height) continue;
    for (let x = 0; x < drawW; x++) {
      const dstX = offsetX + x;
      if (dstX < 0 || dstX >= width) continue;
      const srcIdx = (y * drawW + x) * 4;
      const dstIdx = (dstY * width + dstX) * 4;
      const alpha = (scaled.rgba[srcIdx + 3] ?? 255) / 255;
      out[dstIdx] = Math.round(scaled.rgba[srcIdx] * alpha + out[dstIdx] * (1 - alpha));
      out[dstIdx + 1] = Math.round(scaled.rgba[srcIdx + 1] * alpha + out[dstIdx + 1] * (1 - alpha));
      out[dstIdx + 2] = Math.round(scaled.rgba[srcIdx + 2] * alpha + out[dstIdx + 2] * (1 - alpha));
      out[dstIdx + 3] = 255;
    }
  }

  return { width, height, rgba: out };
}

function createProceduralPaletteCoverRgba(spec, width = COVER_TARGET_WIDTH, height = COVER_TARGET_HEIGHT) {
  const skyTop = parseRgbHexColor(spec.palette?.[0] ?? "#1D4E89", "palette[0]");
  const horizon = parseRgbHexColor(spec.palette?.[1] ?? "#F9C784", "palette[1]");
  const accent = parseRgbHexColor(spec.palette?.[2] ?? "#F97316", "palette[2]");
  const deepDune = [
    Math.max(0, Math.round(accent[0] * 0.58)),
    Math.max(0, Math.round(accent[1] * 0.48)),
    Math.max(0, Math.round(accent[2] * 0.42)),
  ];

  const out = new Uint8Array(width * height * 4);
  const sunX = width * 0.68;
  const sunY = height * 0.34;
  const sunR = height * 0.16;
  const kiteX = width * 0.36;
  const kiteY = height * 0.28;
  const kiteSize = height * 0.11;

  for (let y = 0; y < height; y++) {
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      // Sky gradient
      let r = lerpChannel(skyTop[0], horizon[0], Math.pow(Math.min(1, ty * 1.45), 1.1));
      let g = lerpChannel(skyTop[1], horizon[1], Math.pow(Math.min(1, ty * 1.45), 1.1));
      let b = lerpChannel(skyTop[2], horizon[2], Math.pow(Math.min(1, ty * 1.45), 1.1));

      // Warm sun & halo
      const distSun = Math.hypot(x - sunX, y - sunY);
      if (distSun < sunR * 2.4) {
        const glow = Math.pow(Math.max(0, 1 - distSun / (sunR * 2.4)), 2.2);
        r = lerpChannel(r, 255, glow * 0.6);
        g = lerpChannel(g, 240, glow * 0.52);
        b = lerpChannel(b, 200, glow * 0.35);
      }
      if (distSun < sunR) {
        r = 255;
        g = 245;
        b = 214;
      }

      // Stylized diamond kite emblem in sky
      const dxKite = Math.abs(x - kiteX);
      const dyKite = Math.abs(y - kiteY);
      if (dxKite / (kiteSize * 1.15) + dyKite / (kiteSize * 0.8) <= 1) {
        const isUpper = y < kiteY;
        r = isUpper ? accent[0] : horizon[0];
        g = isUpper ? accent[1] : horizon[1];
        b = isUpper ? accent[2] : horizon[2];
      }

      // Three layered sweeping dune horizons
      const backRidge = height * (0.58 + 0.055 * Math.sin(tx * Math.PI * 2.1 + 0.4));
      const midRidge = height * (0.69 + 0.065 * Math.sin(tx * Math.PI * 2.6 + 2.1));
      const frontRidge = height * (0.81 + 0.05 * Math.sin(tx * Math.PI * 1.9 + 4.0));

      if (y >= backRidge) {
        const dt = Math.min(1, (y - backRidge) / (height * 0.25));
        r = lerpChannel(horizon[0], accent[0], 0.35 + dt * 0.25);
        g = lerpChannel(horizon[1], accent[1], 0.35 + dt * 0.25);
        b = lerpChannel(horizon[2], accent[2], 0.35 + dt * 0.25);
      }
      if (y >= midRidge) {
        const dt = Math.min(1, (y - midRidge) / (height * 0.22));
        r = lerpChannel(accent[0], deepDune[0], 0.2 + dt * 0.45);
        g = lerpChannel(accent[1], deepDune[1], 0.2 + dt * 0.45);
        b = lerpChannel(accent[2], deepDune[2], 0.2 + dt * 0.45);
      }
      if (y >= frontRidge) {
        const dt = Math.min(1, (y - frontRidge) / (height * 0.18));
        r = lerpChannel(deepDune[0], 26, dt * 0.45);
        g = lerpChannel(deepDune[1], 24, dt * 0.45);
        b = lerpChannel(deepDune[2], 32, dt * 0.45);
      }

      const idx = (y * width + x) * 4;
      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
      out[idx + 3] = 255;
    }
  }

  return { width, height, rgba: out };
}

async function defaultLiveCaptureCover({ spec, artifact, tempDir }) {
  const { PlaytestSessionManager } = await import("../packages/playtest/dist/index.js");
  const manager = new PlaytestSessionManager({ headless: true });
  try {
    const opened = await manager.open({
      artifact,
      viewport: "desktop",
      seed: 42,
      sceneId: spec.defaultSceneId,
      requiresWebGL: spec.engineId === "three-3d",
      bootTimeoutMs: 16_000,
    });
    try {
      await manager.act({
        sessionId: opened.sessionId,
        actions: [{ type: "wait", ms: 450 }],
      });
      const captured = await manager.capture({
        sessionId: opened.sessionId,
        burstCount: 1,
      });
      const outPath = path.join(tempDir, `${spec.skeletonId}-live-cover.png`);
      await writeFile(outPath, captured.buffer);
      return outPath;
    } finally {
      await manager.close({ sessionId: opened.sessionId }).catch(() => {});
    }
  } finally {
    await manager.dispose().catch(() => {});
  }
}

export async function resolveAndValidateTemplateCover({
  spec,
  artifact,
  tempDir,
  repoRoot = DEFAULT_REPO_ROOT,
  captureLive = false,
  liveCaptureImpl,
}) {
  const warnings = [];

  // 1. Optional live headless 16:9 capture via @pressmake/playtest
  if (captureLive && artifact) {
    try {
      const captureFn = liveCaptureImpl ?? defaultLiveCaptureCover;
      const livePath = await captureFn({ spec, artifact, tempDir });
      if (livePath) {
        const inspected = await inspectAndValidateCoverFile(livePath);
        if (isApproximately16x9(inspected.validated.width, inspected.validated.height)) {
          return {
            coverPath: inspected.canonicalPath,
            validated: inspected.validated,
            coverSource: "live_capture",
            warnings,
          };
        }
        warnings.push(
          `Live capture for ${spec.skeletonId} was not 16:9 (${inspected.validated.width}x${inspected.validated.height}); falling back to prebuilt cover`,
        );
      }
    } catch (err) {
      warnings.push(
        `Live capture failed for ${spec.skeletonId} (${err instanceof Error ? err.message : String(err)}); falling back to prebuilt cover`,
      );
    }
  }

  // 2. High-res curated prebuilt workbench cover (`apps/workbench/src/media/tpl-*.{png,webp,jpg}` & `rail-templates-craft/covers/`)
  const mediaDir = path.join(repoRoot, "apps", "workbench", "src", "media");
  const craftCoversDir = path.join(repoRoot, "apps", "workbench", "src", "rail-templates-craft", "covers");
  const prebuiltCandidates = [];
  if (spec.coverImage) {
    prebuiltCandidates.push(path.join(mediaDir, path.basename(spec.coverImage)));
    prebuiltCandidates.push(path.join(craftCoversDir, path.basename(spec.coverImage)));
  }
  for (const dir of [mediaDir, craftCoversDir]) {
    for (const ext of ["png", "webp", "jpg", "jpeg"]) {
      const p = path.join(dir, `tpl-${spec.skeletonId}.${ext}`);
      if (!prebuiltCandidates.includes(p)) prebuiltCandidates.push(p);
    }
  }
  for (const candidate of prebuiltCandidates) {
    if (!(await fileExists(candidate))) continue;
    const inspected = await inspectAndValidateCoverFile(candidate);
    if (isApproximately16x9(inspected.validated.width, inspected.validated.height)) {
      return {
        coverPath: inspected.canonicalPath,
        validated: inspected.validated,
        coverSource: "prebuilt_media",
        warnings,
      };
    }
  }

  // 3. Template `assets/title-backdrop.png` (upscaled or 16:9 letterboxed to >= 640x360)
  const backdropPath = path.join(
    repoRoot,
    "packages",
    "engines",
    spec.engineId,
    "templates",
    spec.skeletonId,
    "assets",
    "title-backdrop.png",
  );
  if (await fileExists(backdropPath)) {
    const rawBuf = await readFile(backdropPath);
    const decoded = decodePngRgba(rawBuf);
    if (
      decoded.width >= 320 &&
      decoded.height >= 180 &&
      isApproximately16x9(decoded.width, decoded.height)
    ) {
      const inspected = await inspectAndValidateCoverFile(backdropPath);
      return {
        coverPath: inspected.canonicalPath,
        validated: inspected.validated,
        coverSource: "title_backdrop_direct",
        warnings,
      };
    }

    const outPath = path.join(tempDir, `${spec.skeletonId}-cover.png`);
    if (isApproximately16x9(decoded.width, decoded.height)) {
      const upscaled = resizeRgba(
        decoded,
        COVER_TARGET_WIDTH,
        COVER_TARGET_HEIGHT,
        spec.engineId === "phaser-2d" ? "nearest" : "bilinear",
      );
      await writeFile(outPath, encodePngRgba(upscaled));
      const inspected = await inspectAndValidateCoverFile(outPath);
      if (!isApproximately16x9(inspected.validated.width, inspected.validated.height)) {
        throw new Error(`Upscaled cover for ${spec.skeletonId} is not 16:9`);
      }
      return {
        coverPath: inspected.canonicalPath,
        validated: inspected.validated,
        coverSource: "title_backdrop_upscaled",
        warnings,
      };
    }

    const letterboxed = createLetterboxed16x9CoverRgba(
      decoded,
      spec.palette,
      COVER_TARGET_WIDTH,
      COVER_TARGET_HEIGHT,
    );
    await writeFile(outPath, encodePngRgba(letterboxed));
    const inspected = await inspectAndValidateCoverFile(outPath);
    if (!isApproximately16x9(inspected.validated.width, inspected.validated.height)) {
      throw new Error(`Letterboxed cover for ${spec.skeletonId} is not 16:9`);
    }
    return {
      coverPath: inspected.canonicalPath,
      validated: inspected.validated,
      coverSource: "title_backdrop_letterboxed",
      warnings,
    };
  }

  // 4. Deterministic 16:9 procedural palette cover fallback (e.g. `sand-kite-rescue` without static backdrop)
  const fallbackPath = path.join(tempDir, `${spec.skeletonId}-procedural-cover.png`);
  const procedural = createProceduralPaletteCoverRgba(spec, COVER_TARGET_WIDTH, COVER_TARGET_HEIGHT);
  await writeFile(fallbackPath, encodePngRgba(procedural));
  const inspected = await inspectAndValidateCoverFile(fallbackPath);
  if (!isApproximately16x9(inspected.validated.width, inspected.validated.height)) {
    throw new Error(`Procedural cover for ${spec.skeletonId} is not 16:9`);
  }
  return {
    coverPath: inspected.canonicalPath,
    validated: inspected.validated,
    coverSource: "procedural_palette",
    warnings,
  };
}

function createEngineAdapters(repoRoot) {
  return {
    "phaser-2d": new Phaser2DEngineAdapter({
      templatesDir: path.join(repoRoot, "packages", "engines", "phaser-2d", "templates"),
      skillsDir: path.join(repoRoot, "packages", "engines", "phaser-2d", "skills"),
      nodeModulesDir: path.join(repoRoot, "packages", "engines", "phaser-2d", "node_modules"),
    }),
    "three-3d": new Three3DEngineAdapter({
      templatesDir: path.join(repoRoot, "packages", "engines", "three-3d", "templates"),
      skillsDir: path.join(repoRoot, "packages", "engines", "three-3d", "skills"),
      nodeModulesDir: path.join(repoRoot, "packages", "engines", "three-3d", "node_modules"),
    }),
  };
}

async function compileOfficialTemplate({ spec, adapter, tempDir }) {
  const workDir = path.join(tempDir, spec.skeletonId);
  const srcDir = path.join(workDir, "src");
  const outDir = path.join(workDir, "dist");

  await adapter.scaffold(srcDir, spec.skeletonId, spec.name);
  const compiled = await adapter.validateAndBuild(srcDir, outDir, {
    timeoutMs: 90_000,
    maxOutputBytes: CLOUD_LIMITS.maxTotalBytes,
  });
  if (!compiled.validation.ok || !compiled.artifact) {
    const errLines = compiled.validation.issues
      .filter((issue) => issue.severity === "error")
      .map((issue) => `${issue.code}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `Failed to compile template "${spec.skeletonId}": ${errLines || "unknown compilation failure"}`,
    );
  }
  if (compiled.artifact.manifest.servingProfile !== "standard-static") {
    throw new Error(
      `Template "${spec.skeletonId}" produced unsupported serving profile "${compiled.artifact.manifest.servingProfile}"`,
    );
  }
  return compiled.artifact;
}

async function findActivePublicSeedRelease({ portalOrigin, accessToken, projectKey, fetchImpl }) {
  const seen = new Set();
  let cursor;
  do {
    const page = await listMyReleases({ portalOrigin, accessToken, projectKey, limit: 20, cursor, fetchImpl });
    const existing = page.items.find((item) =>
      item.status === "active" && item.visibility === "public" &&
      (!item.projectKey || item.projectKey === projectKey),
    );
    if (existing) return existing;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("PressMake Cloud returned a repeated creator-library cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return null;
}

export async function runSeedCloudCommunity(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const parsed = options.parsedArgs ?? parseSeedArgs(options.argv ?? []);
  if (parsed.help) {
    return { help: true, usage: SEED_USAGE };
  }

  const accessToken = env.PRESSMAKE_CLOUD_TOKEN?.trim() || "";
  const secrets = accessToken ? [accessToken] : [];
  if (!parsed.dryRun && !accessToken) {
    throw new Error(
      "Missing PRESSMAKE_CLOUD_TOKEN environment variable. Set PRESSMAKE_CLOUD_TOKEN=<token> or pass --dry-run.",
    );
  }

  const { portalOrigin } = resolvePressMakeCloudPortalOrigin({
    ...(parsed.portal ? { portalOrigin: parsed.portal } : {}),
    env,
  });
  const selectedTemplates = selectOfficialSeedTemplates({
    ...(parsed.only ? { only: parsed.only } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  });

  const adapters = createEngineAdapters(repoRoot);
  const canonicalTmpBase = await realpath(os.tmpdir());
  const tempRoot = await mkdtemp(path.join(canonicalTmpBase, "pressmake-seed-cloud-"));
  const results = [];
  const startedAt = Date.now();

  try {
    for (const spec of selectedTemplates) {
      const templateStart = Date.now();
      const metadata = buildSeedMetadataForTemplate(spec);
      const projectKey = metadata.projectKey;

      try {
        if (!parsed.dryRun && parsed.skipExisting) {
          const activePublic = await findActivePublicSeedRelease({
            portalOrigin,
            accessToken,
            projectKey,
            fetchImpl: options.fetchImpl,
          });
          if (activePublic) {
            results.push({
              skeletonId: spec.skeletonId,
              engineId: spec.engineId,
              projectKey,
              title: metadata.title,
              status: "skipped_existing",
              releaseId: activePublic.releaseId,
              playUrl: activePublic.playUrl,
              ...(activePublic.coverUrl ? { coverUrl: activePublic.coverUrl } : {}),
              durationMs: Date.now() - templateStart,
            });
            continue;
          }
        }

        const adapter = adapters[spec.engineId];
        const artifact = await compileOfficialTemplate({ spec, adapter, tempDir: tempRoot });
        const scanned = await prepareAndScanCloudPublishManifest({
          filesDir: artifact.outDir,
          engineId: spec.engineId,
          servingProfile: "standard-static",
          entry: artifact.manifest.entry,
          artifactDigestHex: artifact.artifactDigestHex,
          expectedFiles: artifact.manifest.files.map((file) => ({
            path: file.path,
            bytes: file.bytes,
            sha256Hex: file.sha256Hex,
            contentType: file.contentType,
          })),
        });

        const cover = await resolveAndValidateTemplateCover({
          spec,
          artifact,
          tempDir: tempRoot,
          repoRoot,
          captureLive: parsed.captureLive,
          ...(options.liveCaptureImpl ? { liveCaptureImpl: options.liveCaptureImpl } : {}),
        });

        if (parsed.dryRun) {
          results.push({
            skeletonId: spec.skeletonId,
            engineId: spec.engineId,
            projectKey,
            title: metadata.title,
            tags: [...metadata.tags],
            status: "dry_run",
            artifactDigestHex: scanned.manifest.artifactDigestHex,
            fileCount: scanned.manifest.files.length,
            totalBytes: scanned.manifest.totalBytes,
            cover: {
              source: cover.coverSource,
              mimeType: cover.validated.mimeType,
              width: cover.validated.width,
              height: cover.validated.height,
              bytes: cover.validated.bytes,
            },
            warnings: cover.warnings.map((w) => redactSecrets(w, secrets)),
            durationMs: Date.now() - templateStart,
          });
          continue;
        }

        const published = await publishArtifactToPressMakeCloud({
          portalOrigin,
          accessToken,
          publishOpId: `seed-${spec.skeletonId}-${randomUUID().slice(0, 8)}`,
          projectId: projectKey,
          revision: 1,
          filesDir: artifact.outDir,
          engineId: spec.engineId,
          servingProfile: "standard-static",
          entry: artifact.manifest.entry,
          artifactDigestHex: scanned.manifest.artifactDigestHex,
          expectedFiles: scanned.manifest.files,
          metadata,
          coverImagePath: cover.coverPath,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });

        results.push({
          skeletonId: spec.skeletonId,
          engineId: spec.engineId,
          projectKey,
          title: published.release.title,
          tags: [...published.release.tags],
          status: "published",
          releaseId: published.release.releaseId,
          playUrl: published.release.playUrl,
          sandboxOrigin: published.release.sandboxOrigin,
          ...(published.release.coverUrl ? { coverUrl: published.release.coverUrl } : {}),
          artifactDigestHex: scanned.manifest.artifactDigestHex,
          fileCount: published.release.fileCount,
          totalBytes: published.release.totalBytes,
          coverUploaded: published.coverUploaded,
          cover: {
            source: cover.coverSource,
            mimeType: cover.validated.mimeType,
            width: cover.validated.width,
            height: cover.validated.height,
            bytes: cover.validated.bytes,
          },
          warnings: [...cover.warnings, ...published.warnings].map((w) => redactSecrets(w, secrets)),
          durationMs: Date.now() - templateStart,
        });
      } catch (err) {
        const safeError = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        results.push({
          skeletonId: spec.skeletonId,
          engineId: spec.engineId,
          projectKey,
          title: metadata.title,
          status: "failed",
          error: safeError,
          durationMs: Date.now() - templateStart,
        });
      }
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  const counts = {
    total: results.length,
    published: results.filter((r) => r.status === "published").length,
    skippedExisting: results.filter((r) => r.status === "skipped_existing").length,
    dryRun: results.filter((r) => r.status === "dry_run").length,
    failed: results.filter((r) => r.status === "failed").length,
  };

  return {
    ok: counts.failed === 0,
    portalOrigin,
    dryRun: parsed.dryRun,
    skipExisting: parsed.skipExisting,
    captureLive: parsed.captureLive,
    durationMs: Date.now() - startedAt,
    counts,
    results,
  };
}

export function formatSeedSummaryTable(summary) {
  const header = `PressMake Cloud Official Seed (${summary.dryRun ? "DRY RUN" : "LIVE"}) -> ${summary.portalOrigin}`;
  const cols = [
    ["TEMPLATE", 26],
    ["ENGINE", 10],
    ["STATUS", 17],
    ["INFO", 48],
  ];
  const pad = (val, width) => {
    const str = String(val ?? "");
    return str.length >= width ? `${str.slice(0, width - 1)}…` : str.padEnd(width, " ");
  };
  const lines = [
    header,
    cols.map(([label, w]) => pad(label, w)).join(" "),
    cols.map(([, w]) => "-".repeat(w)).join(" "),
  ];
  for (const item of summary.results) {
    const info =
      item.status === "failed"
        ? `ERROR: ${item.error}`
        : item.playUrl
          ? `${item.releaseId ?? ""} ${item.playUrl}`.trim()
          : `${item.fileCount ?? 0} files, ${Math.round((item.totalBytes ?? 0) / 1024)} KiB, cover ${item.cover?.width ?? 0}x${item.cover?.height ?? 0}`;
    lines.push(
      [
        pad(item.skeletonId, cols[0][1]),
        pad(item.engineId, cols[1][1]),
        pad(item.status, cols[2][1]),
        info,
      ].join(" "),
    );
  }
  lines.push(
    `Summary: total=${summary.counts.total} published=${summary.counts.published} skipped=${summary.counts.skippedExisting} dryRun=${summary.counts.dryRun} failed=${summary.counts.failed} (${summary.durationMs}ms)`,
  );
  return lines.join("\n");
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH);
  } catch {
    return path.resolve(process.argv[1]) === SCRIPT_PATH;
  }
}

if (isDirectEntrypoint()) {
  const tokenForRedaction = process.env.PRESSMAKE_CLOUD_TOKEN?.trim();
  const secrets = tokenForRedaction ? [tokenForRedaction] : [];
  try {
    const parsed = parseSeedArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${SEED_USAGE}\n`);
    } else {
      const summary = await runSeedCloudCommunity({ parsedArgs: parsed, env: process.env });
      if (parsed.json) {
        process.stdout.write(`${redactSecrets(JSON.stringify(summary, null, 2), secrets)}\n`);
      } else {
        process.stdout.write(`${redactSecrets(formatSeedSummaryTable(summary), secrets)}\n\n`);
        process.stdout.write(`${redactSecrets(JSON.stringify(summary, null, 2), secrets)}\n`);
      }
      if (!summary.ok) {
        process.exitCode = 1;
      }
    }
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    process.stderr.write(`${safeMsg}\n`);
    process.exitCode = 1;
  }
}
