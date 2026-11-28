import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Env-gated macOS notarization hook for `electron-builder` (`afterSign`).
 * - No-ops cleanly in unsigned local / daily CI builds when Apple notarization credentials are absent.
 * - When `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` are set, zips the signed
 *   `.app`, submits via `xcrun notarytool submit --wait`, and staples the ticket via `xcrun stapler`.
 */
export default async function notarizeMacApp(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appleId = process.env.APPLE_ID?.trim();
  const password = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  if (!appleId || !password || !teamId) {
    console.log("[notarize] Skipping macOS notarization (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set)");
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const tmpZip = path.join(os.tmpdir(), `${appName}-${Date.now()}.notarize.zip`);
  try {
    console.log(`[notarize] Archiving ${appPath} for Apple notarization...`);
    await execFileAsync("ditto", ["-c", "-k", "--keepParent", appPath, tmpZip], { timeout: 180_000 });
    console.log(`[notarize] Submitting to Apple notarytool (team=${teamId})...`);
    await execFileAsync(
      "xcrun",
      [
        "notarytool",
        "submit",
        tmpZip,
        "--apple-id",
        appleId,
        "--password",
        password,
        "--team-id",
        teamId,
        "--wait",
      ],
      { timeout: 900_000 },
    );
    console.log(`[notarize] Stapling ticket to ${appPath}...`);
    await execFileAsync("xcrun", ["stapler", "staple", appPath], { timeout: 120_000 });
    console.log("[notarize] macOS notarization & stapling succeeded.");
  } finally {
    await rm(tmpZip, { force: true }).catch(() => {});
  }
}
