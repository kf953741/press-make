import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  decodePngRgba,
  encodePngRgba,
  renameWithWindowsRetry,
  resizeRgba,
} from "@pressmake/core";
import { BUILTIN_PROVIDER_IDS } from "@pressmake/agent";
import { AiEngineModeSchema } from "@pressmake/protocol";
import { buildDeterministicZip } from "@pressmake/studio-host/main";

export const MAX_COVER_PNG_INPUT_BYTES = 12 * 1024 * 1024;
export const MAX_COVER_PNG_OUTPUT_BYTES = 190 * 1024; // safely under recent-projects.ts 192 KiB cap
export const MAX_STAGE_CLIP_BYTES = 40 * 1024 * 1024;

export function processProjectCoverPng(pngDataUrl: string): {
  pngBuffer: Buffer;
  width: number;
  height: number;
  coverDataUrl: string;
} {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(pngDataUrl.trim());
  if (!m) {
    throw new Error("封面必须是有效的 PNG Data URL");
  }
  const raw = Buffer.from(m[1]!, "base64");
  if (raw.byteLength === 0 || raw.byteLength > MAX_COVER_PNG_INPUT_BYTES) {
    throw new Error("封面图片体积超出限制");
  }
  const decoded = decodePngRgba(raw);

  for (const side of [480, 384, 320, 240, 192]) {
    const ratio = Math.min(1, side / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const pngBuffer = ratio === 1 && raw.byteLength <= MAX_COVER_PNG_OUTPUT_BYTES
      ? raw
      : encodePngRgba(ratio === 1 ? decoded : resizeRgba(decoded, width, height, "bilinear"));
    if (pngBuffer.byteLength <= MAX_COVER_PNG_OUTPUT_BYTES) {
      return { pngBuffer, width, height, coverDataUrl: `data:image/png;base64,${pngBuffer.toString("base64")}` };
    }
  }
  throw new Error("无法将封面压缩到 190 KiB 以内");
}

export async function writeProjectCoverAtomic(projectDir: string, pngBuffer: Buffer): Promise<string> {
  const metaDir = path.join(path.resolve(projectDir), ".pressmake");
  await assertNoSymlinkPath(metaDir, { leaf: "directory" });
  const realMetaDir = await realpath(metaDir);
  const dirIdentity = await lstat(realMetaDir, { bigint: true });
  const targetPath = path.join(realMetaDir, "cover.png");
  await assertNoSymlinkPath(targetPath, { leaf: "file", allowMissing: true });
  const tmpPath = path.join(realMetaDir, `.cover-${randomUUID()}.tmp`);
  try {
    const fh = await open(tmpPath, "wx");
    try {
      await fh.writeFile(pngBuffer);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await assertNoSymlinkPath(realMetaDir, { leaf: "directory" });
    await assertNoSymlinkPath(targetPath, { leaf: "file", allowMissing: true });
    const currentDir = await lstat(realMetaDir, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
      throw new Error("Project metadata directory changed while writing cover");
    }
    await renameWithWindowsRetry(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return targetPath;
}

export function verifyAndDecodeStageClipWebm(bytesBase64: string): Buffer {
  const clean = bytesBase64.replace(/\s+/g, "");
  if (!clean) throw new Error("录屏内容为空");
  const estimatedBytes = Math.floor((clean.length * 3) / 4);
  if (estimatedBytes > MAX_STAGE_CLIP_BYTES) {
    throw new Error("录屏体积超过 40 MiB 上限");
  }
  const buf = Buffer.from(clean, "base64");
  if (buf.byteLength < 16 || buf.byteLength > MAX_STAGE_CLIP_BYTES) {
    throw new Error("录屏文件体积不合法");
  }
  // WebM / Matroska EBML header magic bytes: 1A 45 DF A3
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    throw new Error("录屏数据不是有效的 WebM 视频流");
  }
  return buf;
}

export async function writeFileAtomicBytes(
  targetPath: string,
  data: Buffer,
  opts?: { driveHelperPath?: string; syncParentDir?: boolean },
): Promise<string> {
  const requested = await assertLocalNonNetworkRootAsync(
    targetPath,
    opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : undefined,
  );
  await assertNoSymlinkPath(requested, { leaf: "file", allowMissing: true });
  await mkdir(path.dirname(requested), { recursive: true });
  const realDir = await realpath(path.dirname(requested));
  const resolved = path.join(realDir, path.basename(requested));
  await assertNoSymlinkPath(realDir, { leaf: "directory" });
  await assertNoSymlinkPath(resolved, { leaf: "file", allowMissing: true });
  const dirIdentity = await lstat(realDir, { bigint: true });
  const tmpPath = path.join(realDir, `.pm-out-${randomUUID()}.tmp`);
  try {
    const fh = await open(tmpPath, "wx");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await assertNoSymlinkPath(realDir, { leaf: "directory" });
    await assertNoSymlinkPath(resolved, { leaf: "file", allowMissing: true });
    const currentDir = await lstat(realDir, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
      throw new Error("Output directory changed while writing file");
    }
    await renameWithWindowsRetry(tmpPath, resolved);
    if (opts?.syncParentDir && process.platform !== "win32") {
      const directory = await open(realDir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return resolved;
}

interface CliDiagnosticStatus {
  found: boolean;
  compatible: boolean;
  signedIn: boolean;
  version: string | null;
}

export interface DiagnosticsBundleInput {
  appVersion: string;
  isPackaged: boolean;
  electronVersion: string;
  chromiumVersion: string;
  encryptionAvailable: boolean;
  activeEngine: string;
  configuredProviderIds: string[];
  customProviderCount: number;
  imageDefaultConfigured: boolean;
  speechDefaultConfigured: boolean;
  codexStatus: CliDiagnosticStatus | null;
  claudeStatus: CliDiagnosticStatus | null;
  antigravityStatus?: CliDiagnosticStatus | null;
  godotStatus: {
    available: boolean;
    found: boolean;
    version: string | null;
    webTemplatesInstalled: boolean;
    problem: string | null;
  } | null;
  activeProject: {
    engineId: string;
    previewRev: number | null;
    revisionCount: number;
    needsRepair: boolean;
  } | null;
  knownSecrets?: readonly string[];
}

const VERSION = /^\d{1,6}(?:\.\d{1,6}){2,3}(?:-(?:alpha|beta|rc|dev|preview|nightly)(?:[.-]?\d{1,6})?)?$/i;
const GODOT_VERSION = /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\.(?:stable|(?:dev|alpha|beta|rc)\d{1,3})\.official(?:\.[a-f0-9]{7,12})?$/i;
const GODOT_PROBLEMS = new Set(["old", "mono", "custom", "unknown"]);
const GAME_ENGINES = new Set(["phaser-2d", "three-3d", "godot-4"]);

export function buildRedactedDiagnosticsZip(input: DiagnosticsBundleInput): {
  zipBuffer: Buffer;
  fileCount: number;
} {
  const secrets = (input.knownSecrets ?? []).flatMap((secret) => [secret, secret.trim()]).filter(Boolean);
  const safeString = (value: string): string | null =>
    secrets.some((secret) => value.includes(secret)) ? null : value;
  const version = (value: string | null, pattern = VERSION): string | null =>
    typeof value === "string" && pattern.test(value.trim()) ? safeString(value.trim()) : null;
  const cliStatus = (status: CliDiagnosticStatus | null) => status ? {
    found: status.found === true,
    compatible: status.compatible === true,
    signedIn: status.signedIn === true,
    available: status.found === true && status.compatible === true && status.signedIn === true,
    version: version(status.version),
  } : null;
  const godot = input.godotStatus;
  const project = input.activeProject;
  const activeEngine = AiEngineModeSchema.safeParse(input.activeEngine);

  const payload = {
    formatVersion: 1,
    generatedAt: safeString(new Date().toISOString()),
    app: {
      name: safeString("Press Make"),
      version: version(input.appVersion),
      isPackaged: input.isPackaged,
    },
    system: {
      platform: safeString(process.platform),
      arch: safeString(process.arch),
      release: version(os.release()),
      cpuCount: os.cpus().length,
      totalMemoryGb: Math.round(os.totalmem() / 1024 ** 3),
    },
    runtime: {
      node: version(process.versions.node),
      electron: version(input.electronVersion),
      chromium: version(input.chromiumVersion),
      uptimeSeconds: Math.round(process.uptime()),
      encryptionAvailable: input.encryptionAvailable,
    },
    ai: {
      activeEngine: activeEngine.success ? safeString(activeEngine.data) : null,
      configuredProviderIds: [...new Set(input.configuredProviderIds)].sort()
        .filter((id) => BUILTIN_PROVIDER_IDS.has(id) && safeString(id) !== null),
      customProviderCount: input.customProviderCount,
      mediaRouting: {
        imageDefaultConfigured: input.imageDefaultConfigured,
        speechDefaultConfigured: input.speechDefaultConfigured,
      },
      codex: cliStatus(input.codexStatus),
      claudeCode: cliStatus(input.claudeStatus),
      antigravity: cliStatus(input.antigravityStatus ?? null),
    },
    engines: {
      godot: godot ? {
        available: godot.available === true,
        found: godot.found === true,
        version: version(godot.version, GODOT_VERSION),
        webTemplatesInstalled: godot.webTemplatesInstalled === true,
        problem: godot.problem && GODOT_PROBLEMS.has(godot.problem) ? safeString(godot.problem) : null,
      } : null,
    },
    activeProject: project ? {
      engineId: GAME_ENGINES.has(project.engineId) ? safeString(project.engineId) : null,
      previewRev: project.previewRev,
      revisionCount: project.revisionCount,
      needsRepair: project.needsRepair,
    } : null,
  };

  const diagJson = `${JSON.stringify(payload, null, 2)}\n`;
  const readme = [
    "Press Make Redacted Diagnostics Bundle",
    "======================================",
    "This archive contains non-sensitive runtime, engine, and capability metadata for troubleshooting.",
    "It intentionally EXCLUDES:",
    "- API keys, Keychain/DPAPI secrets, and CLI login tokens",
    "- Project source code, assets, and absolute local filesystem paths",
    "- AI chat prompts, transcripts, and custom instructions",
    "",
  ].join("\n");

  const entries = [
    { path: "diagnostics.json", data: Buffer.from(diagJson, "utf8") },
    { path: "README.txt", data: Buffer.from(readme, "utf8") },
  ];
  return {
    zipBuffer: buildDeterministicZip(entries),
    fileCount: entries.length,
  };
}
