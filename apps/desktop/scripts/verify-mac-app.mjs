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

export async function verifyMacApp(appPath, expectedTeam) {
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
    if (!team || (expectedTeam && team !== expectedTeam)) throw new Error("Signing team mismatch");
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
    const identity = await readLocalSigningIdentity();
    if (!identity) throw new Error("Configure the Press Make Developer ID certificate on this install host first");
    await verifyMacApp(path.resolve(appPath), identity.team);
    console.log("Verified Press Make Developer ID signature, designated requirement and nested code");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
