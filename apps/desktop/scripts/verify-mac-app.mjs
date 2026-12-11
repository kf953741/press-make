import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const appId = "com.pressmake.desktop";
const developerIdIntermediate = "1.2.840.113635.100.6.2.6";
const developerIdApplication = "1.2.840.113635.100.6.1.13";
const teamIdPattern = /^[A-Z0-9]{10}$/;

function configuredSigningTeam(env) {
  const team = env.PRESSMAKE_MAC_EXPECTED_TEAM?.trim();
  if (team && !teamIdPattern.test(team)) throw new Error("Invalid Press Make Apple Developer Team ID");
  return team;
}

export async function readLocalSigningIdentity() {
  const pin = path.join(os.homedir(), ".config", "pressmake-signing", "certificate-sha1");
  const fingerprint = await readFile(pin, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!fingerprint) return null;
  const certificate = fingerprint.trim().toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(certificate)) {
    throw new Error("Invalid Press Make Developer ID certificate fingerprint");
  }
  const { stdout } = await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).catch(() => {
    throw new Error("Unable to look up the Press Make Developer ID Application identity");
  });
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*\d+\) ([0-9A-F]{40}) "Developer ID Application: .+ \(([A-Z0-9]{10})\)"\s*$/);
    if (match?.[1] === certificate) return { certificate, team: match[2] };
  }
  throw new Error("The configured Press Make Developer ID Application identity is unavailable");
}

export async function resolveMacSigning(env) {
  const name = env.CSC_NAME?.trim();
  const explicitIdentity = Boolean(env.CSC_LINK?.trim() || name);
  if (!explicitIdentity && env.CSC_IDENTITY_AUTO_DISCOVERY === "false") return null;
  if (name === "-") throw new Error("Press Make macOS installation builds require Developer ID Application signing");

  const configuredTeam = configuredSigningTeam(env);
  const identity = !explicitIdentity || !configuredTeam ? await readLocalSigningIdentity() : null;
  if (!explicitIdentity && !identity) {
    throw new Error("Configure a Press Make Developer ID Application identity before packaging for macOS installation");
  }
  if (configuredTeam && identity && configuredTeam !== identity.team) {
    throw new Error("The local Press Make signing identity belongs to a different Apple Developer team");
  }
  const team = configuredTeam || identity?.team;
  if (!team) throw new Error("Configure the expected Press Make Apple Developer Team ID before signing");
  return { team, name: explicitIdentity ? name : identity.certificate };
}

export async function verifyMacApp(appPath, expectedTeam) {
  if (!expectedTeam || !teamIdPattern.test(expectedTeam)) {
    throw new Error("Configure the expected Press Make Apple Developer Team ID before verifying");
  }
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plistPath]);
    if (stdout.trim() !== appId) throw new Error("Bundle identifier mismatch");
  } catch {
    throw new Error("Expected the com.pressmake.desktop macOS app bundle");
  }

  try {
    const { stderr: signature } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]);
    const team = signature.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
    if (team !== expectedTeam) throw new Error("Signing team mismatch");
    const { stdout: requirements } = await run("/usr/bin/codesign", ["-d", "-r-", appPath]);
    const actual = requirements.match(/^designated => (.+)$/m)?.[1].replaceAll("/* exists */", "exists");
    const expected = [
      `identifier "${appId}"`,
      "anchor apple generic",
      `certificate 1[field.${developerIdIntermediate}] exists`,
      `certificate leaf[field.${developerIdApplication}] exists`,
      `certificate leaf[subject.OU] = "${team}"`,
    ].join(" and ");
    if (actual !== expected) throw new Error("Designated requirement mismatch");

    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", appPath]);
    await run("/usr/bin/codesign", ["--verify", "-R", `=${expected}`, appPath]);
    return team;
  } catch (error) {
    // codesign diagnostics can include the certificate's identity. Report the failed check without it.
    if (error.message === "Signing team mismatch" || error.message === "Designated requirement mismatch") {
      throw new Error(`Invalid Press Make signature. ${error.message}.`);
    }
    throw new Error("Press Make failed macOS signature verification");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [appPath] = process.argv.slice(2);
    if (!appPath) throw new Error("Usage: node verify-mac-app.mjs <Press Make.app>");
    const team = configuredSigningTeam(process.env) || (await readLocalSigningIdentity())?.team;
    await verifyMacApp(path.resolve(appPath), team);
    console.log("Verified Press Make Developer ID signature, designated requirement and nested code");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
