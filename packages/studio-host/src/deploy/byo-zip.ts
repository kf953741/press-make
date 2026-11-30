import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import { writeAtomicExportFile, type ExportDestinationOptions } from "../export-destination.js";
import { buildDeterministicZip, type ZipFileInput } from "../zip-export.js";
import { appendDoubleClickLaunchers, buildDoubleClickLauncherFiles } from "../export-targets/launchers.js";
import {
  assertStrictHttpsUrl,
  auditPublishDirectory,
  buildReleaseMarker,
  renderDeployQrSvg,
} from "./audit.js";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  type DeployProviderAdapter,
  type DeployReceipt,
  type DeployTargetInput,
} from "./types.js";

export interface ByoZipDeployConfig extends ExportDestinationOptions {
  /** Destination `.zip` file path written atomically via `writeAtomicExportFile`. */
  outZipPath: string;
  /** Include double-click loopback HTTP launcher scripts (`Launch-macOS.command`, `Launch-Windows.bat`, `Launch-Linux.sh`, `README-PLAY.txt`). */
  includeDoubleClickLaunchers?: boolean;
  /** Preferred loopback port for optional launchers (default `4173`). */
  launcherPortHint?: number;
  /** Optional planned HTTPS URL where the user intends to host this ZIP (used only for QR preview). */
  plannedLiveUrl?: string;
}

export class ByoZipDeployAdapter implements DeployProviderAdapter<ByoZipDeployConfig> {
  readonly id = "byo-zip" as const;
  readonly label = "Deployable Static ZIP (BYO Host)";

  validateConfig(config: ByoZipDeployConfig): void {
    if (!config.outZipPath || !config.outZipPath.trim()) {
      throw new Error("BYO ZIP outZipPath is required");
    }
    if (config.plannedLiveUrl !== undefined) {
      assertStrictHttpsUrl(config.plannedLiveUrl, "BYO ZIP plannedLiveUrl");
    }
  }

  async deploy(input: DeployTargetInput, config: ByoZipDeployConfig): Promise<DeployReceipt> {
    this.validateConfig(config);
    input.signal?.throwIfAborted();

    const entry = assertSafeRelativePosixPath(input.entry ?? "index.html");
    const audit = await auditPublishDirectory(input.artifactDir, {
      entry,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    const artifactDigestHex = input.artifactDigestHex ?? audit.contentFingerprint;
    const releaseMarker = buildReleaseMarker({
      provider: this.id,
      artifactDigestHex,
      ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
      contentFingerprint: audit.contentFingerprint,
      entry,
      fileCount: audit.fileCount,
      totalBytes: audit.totalBytes,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
    });

    const zipEntries: ZipFileInput[] = [];
    for (const file of audit.files) {
      input.signal?.throwIfAborted();
      const data = await readFile(path.join(input.artifactDir, file.path));
      zipEntries.push({ path: file.path, data });
    }

    const markerBytes = Buffer.from(`${JSON.stringify(releaseMarker, null, 2)}\n`, "utf8");
    zipEntries.push({ path: PUBLISH_RELEASE_MARKER_PATH, data: markerBytes });

    if (config.includeDoubleClickLaunchers) {
      const launchers = buildDoubleClickLauncherFiles({
        title: input.projectTitle ?? "PressMake Game",
        entryHtml: entry,
        ...(config.launcherPortHint !== undefined ? { portHint: config.launcherPortHint } : {}),
      });
      appendDoubleClickLaunchers(zipEntries, launchers);
    }

    const zipBuf = buildDeterministicZip(zipEntries);
    const destOpts: ExportDestinationOptions = {
      ...(config.authorizedRoot !== undefined ? { authorizedRoot: config.authorizedRoot } : {}),
      ...(config.driveHelperPath !== undefined ? { driveHelperPath: config.driveHelperPath } : {}),
      ...(config.signal !== undefined
        ? { signal: config.signal }
        : input.signal !== undefined
          ? { signal: input.signal }
          : {}),
    };
    const resolvedOutPath = await writeAtomicExportFile(config.outZipPath, zipBuf, destOpts);
    const liveUrl = config.plannedLiveUrl
      ? assertStrictHttpsUrl(config.plannedLiveUrl, "BYO ZIP plannedLiveUrl").toString()
      : "";

    return {
      provider: this.id,
      deploymentId: releaseMarker.releaseId,
      ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
      artifactDigestHex,
      contentFingerprint: audit.contentFingerprint,
      releaseMarker,
      verifiedLive: false,
      liveUrl,
      ...(liveUrl ? { qrSvg: renderDeployQrSvg(liveUrl) } : {}),
      localOutputPath: resolvedOutPath,
      uploadedFileCount: zipEntries.length,
      skippedFileCount: 0,
      totalBytes: zipBuf.byteLength,
      publishedAt: releaseMarker.publishedAt,
      warnings: audit.warnings,
    };
  }
}
