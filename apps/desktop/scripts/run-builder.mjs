import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readLocalSigningIdentity } from "./verify-mac-app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const stageDir = path.join(desktopDir, "build-stage");

const args = process.argv.slice(2);
const isDirOnly = args.includes("--dir");
const archFlagIndex = args.indexOf("--arch");
const arch = archFlagIndex >= 0 && args[archFlagIndex + 1] ? args[archFlagIndex + 1] : process.arch;
const platform = process.platform;

async function runNodeScript(scriptPath, scriptArgs, cwd, env, hideMacIdentity = false) {
  const child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
    cwd,
    env,
    stdio: hideMacIdentity ? ["inherit", "pipe", "pipe"] : "inherit",
  });
  if (hideMacIdentity) {
    const signingValues = [
      env.CSC_NAME, env.CSC_LINK, env.CSC_KEY_PASSWORD, env.PRESSMAKE_MAC_EXPECTED_TEAM,
      env.APPLE_ID, env.APPLE_TEAM_ID, env.APPLE_APP_SPECIFIC_PASSWORD, env.APPLE_NOTARY_KEYCHAIN_PROFILE,
    ].filter((value) => value?.length >= 4);
    for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      createInterface({ input }).on("line", (line) => {
        if (/\bidentity(?:Name|Hash)?=|Developer ID Application:|\b[0-9a-f]{40}\b/i.test(line) ||
            signingValues.some((value) => line.includes(value))) {
          output.write("[macOS signing] Certificate details hidden\n");
        } else {
          output.write(`${line}\n`);
        }
      });
    }
  }
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(scriptPath)} exited with code ${code}`));
    });
  });
}

const builderArgs = ["--config", "electron-builder.yml", "--publish", "never"];
const env = { ...process.env };
let signedMacBuild = false;
if (platform === "darwin") {
  const explicitIdentity = env.CSC_LINK || env.CSC_NAME;
  // The public packaging smoke already disables discovery and finds its DMG in release/.
  signedMacBuild = Boolean(explicitIdentity) || env.CSC_IDENTITY_AUTO_DISCOVERY !== "false";
  if (signedMacBuild) {
    const identity = await readLocalSigningIdentity();
    if (identity) env.PRESSMAKE_MAC_EXPECTED_TEAM = identity.team;
    if (!explicitIdentity) {
      if (!identity) {
        throw new Error("Configure a Press Make Developer ID Application identity before packaging for macOS installation");
      }
      env.CSC_NAME = identity.certificate;
    }
    builderArgs.push("--config.forceCodeSigning=true", "--config.directories.output=../release/signed");
  }
  builderArgs.push("--mac", ...(isDirOnly ? ["dir"] : ["dmg", "zip"]), `--${arch}`);
} else if (platform === "win32") {
  builderArgs.push("--win", ...(isDirOnly ? ["dir"] : ["nsis"]), `--${arch}`);
} else {
  builderArgs.push("--linux", ...(isDirOnly ? ["dir"] : ["AppImage"]), `--${arch}`);
}
if (!env.CSC_LINK && !env.WIN_CSC_LINK) {
  env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
}

// Always stage with the EXACT target `--platform` + `--arch` passed to electron-builder
// and verify `stage-meta.json` matches before building so Electron & esbuild arch NEVER diverge!
await runNodeScript(
  path.join(desktopDir, "scripts", "stage-app.mjs"),
  ["--platform", platform, "--arch", arch],
  desktopDir,
  env,
);

const metaPath = path.join(stageDir, "stage-meta.json");
if (!existsSync(metaPath)) {
  throw new Error(`Missing staged metadata at ${metaPath}`);
}
const meta = JSON.parse(await readFile(metaPath, "utf8"));
if (meta.platform !== platform || meta.arch !== arch) {
  throw new Error(
    `Staged runtime arch mismatch: staged=${meta.platform}/${meta.arch}, builder=${platform}/${arch}`,
  );
}
const expectedSubPkgDir = path.join(stageDir, "extra-runtime", "worker", "node_modules", meta.esbuildSubPkg);
if (!existsSync(expectedSubPkgDir)) {
  throw new Error(`Missing target-arch esbuild package in stage: ${expectedSubPkgDir}`);
}

const builderCli = path.join(desktopDir, "node_modules", "electron-builder", "cli.js");
await runNodeScript(builderCli, builderArgs, stageDir, env, signedMacBuild);
