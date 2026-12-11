import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyMacApp } from "./verify-mac-app.mjs";

function scrubSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (s) {
      out = out.split(s).join("[REDACTED_SECRET]");
    }
  }
  return out;
}

/**
 * Runs a subprocess via `spawn` (NEVER `execFile`, which embeds raw argv `--password` into `err.cmd` / `err.message`)
 * and scrubs all secrets from stderr/stdout before throwing a sanitized Error on non-zero exit.
 */
function runRedactedCommand(command, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const secrets = opts.secrets ?? [];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`[notarize] ${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-8000);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8000);
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`[notarize] Failed to launch ${command}: ${scrubSecrets(err.message, secrets)}`));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout: scrubSecrets(stdout, secrets), stderr: scrubSecrets(stderr, secrets) });
        return;
      }
      const tail = scrubSecrets(`${stderr}\n${stdout}`, secrets).trim().slice(-600);
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      reject(
        new Error(
          `[notarize] ${command} failed (${reason})${tail ? `: ${tail}` : ""}`,
        ),
      );
    });
  });
}

export const MAC_SKIP_NOTARIZE_ENV = "PRESSMAKE_MAC_SKIP_NOTARIZE";

export function isTruthyEnvFlag(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveMacNotarizationConfig(env = process.env) {
  const keychainProfile = env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim() || "";
  const appleId = env.APPLE_ID?.trim() || "";
  const password = env.APPLE_APP_SPECIFIC_PASSWORD?.trim() || "";
  const teamId = env.APPLE_TEAM_ID?.trim() || "";
  const hasCredentials = Boolean(keychainProfile || (appleId && password && teamId));
  const skipNotarize = isTruthyEnvFlag(env[MAC_SKIP_NOTARIZE_ENV]);
  const shouldNotarize = hasCredentials && !skipNotarize;
  return {
    keychainProfile,
    appleId,
    password,
    teamId,
    hasCredentials,
    skipNotarize,
    shouldNotarize,
  };
}

/**
 * Single authoritative env-gated macOS notarization hook for `electron-builder` (`afterSign`).
 * (`mac.notarize: false` is set in `electron-builder.yml` so electron-builder never runs a duplicate pass.)
 *
 * Preferred credential path (zero secrets in argv):
 *   - `APPLE_NOTARY_KEYCHAIN_PROFILE` (stored via `xcrun notarytool store-credentials`)
 * Fallback credential path (for CI environments without pre-stored Keychain profile):
 *   - `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` (strictly redacted on failure; never exposed in Error.cmd/Error.message)
 * Explicit local opt-out (keeps Developer ID deep verification intact while skipping Apple notarization):
 *   - `PRESSMAKE_MAC_SKIP_NOTARIZE=1`
 */
export default async function notarizeMacApp(context) {
  if (context.electronPlatformName !== "darwin") return;
  // electron-builder 26 can call afterSign even when macOS signing was skipped.
  const isUnsignedSmoke = !context.packager.forceCodeSigning &&
    process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false" &&
    !process.env.CSC_LINK && !process.env.CSC_NAME;
  if (isUnsignedSmoke) return;

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  await verifyMacApp(appPath, process.env.PRESSMAKE_MAC_EXPECTED_TEAM);
  console.log("[macOS signing] Verified Developer ID signature and designated requirement");

  const {
    keychainProfile,
    appleId,
    password,
    teamId,
    hasCredentials,
    skipNotarize,
    shouldNotarize,
  } = resolveMacNotarizationConfig(process.env);

  if (skipNotarize) {
    console.log(
      `[notarize] Skipping macOS notarization (${MAC_SKIP_NOTARIZE_ENV}=1)`,
    );
    return;
  }

  if (!hasCredentials || !shouldNotarize) {
    console.log(
      "[notarize] Skipping macOS notarization (APPLE_NOTARY_KEYCHAIN_PROFILE or APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set)",
    );
    return;
  }

  const secrets = [password, appleId, teamId, keychainProfile].filter(Boolean);
  const tmpZip = path.join(os.tmpdir(), `${appName}-${Date.now()}.notarize.zip`);
  try {
    console.log(`[notarize] Archiving ${appPath} for Apple notarization...`);
    await runRedactedCommand("ditto", ["-c", "-k", "--keepParent", appPath, tmpZip], {
      timeoutMs: 180_000,
      secrets,
    });
    const notaryArgs = keychainProfile
      ? ["notarytool", "submit", tmpZip, "--keychain-profile", keychainProfile, "--wait"]
      : [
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
        ];
    console.log("[notarize] Submitting to Apple notarytool...");
    await runRedactedCommand("xcrun", notaryArgs, {
      timeoutMs: 900_000,
      secrets,
    });
    console.log(`[notarize] Stapling ticket to ${appPath}...`);
    await runRedactedCommand("xcrun", ["stapler", "staple", appPath], {
      timeoutMs: 120_000,
      secrets,
    });
    console.log("[notarize] macOS notarization & stapling succeeded.");
  } finally {
    await rm(tmpZip, { force: true }).catch(() => {});
  }
}
