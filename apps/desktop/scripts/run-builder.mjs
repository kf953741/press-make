import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isTruthyEnvFlag, resolveMacNotarizationConfig } from "./notarize-mac.mjs";
import { resolveMacSigning } from "./verify-mac-app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");

// Non-Mach-O static assets sealed inside bundle CodeResources; skipping per-file codesign on local --dir
// builds avoids hundreds of redundant codesign invocations while preserving Mach-O/bundle signing and Team ID.
export const MAC_DIR_NON_MACHO_SIGN_IGNORE = String.raw`\.(?:pak|dat|bin|nib|icns|hdr|glb|jpe?g|png|webp|ttf|wasm)$`;

export function parseBuilderCliArgs(argv) {
  const isDirOnly = argv.includes("--dir");
  const archFlagIndex = argv.indexOf("--arch");
  const arch = archFlagIndex >= 0 && argv[archFlagIndex + 1] ? argv[archFlagIndex + 1] : process.arch;
  return { isDirOnly, arch };
}

export function createBuilderInvocation({
  platform = process.platform,
  arch = process.arch,
  isDirOnly = false,
  signing = null,
  env = process.env,
} = {}) {
  const builderArgs = ["--config", "electron-builder.yml", "--publish", "never"];
  const nextEnv = { ...env };
  const stageDir = path.join(desktopDir, signing ? "build-stage-signed" : "build-stage");
  const notarization = resolveMacNotarizationConfig(nextEnv);
  const shouldNotarize = Boolean(platform === "darwin" && signing && notarization.shouldNotarize);
  const requireMacTimestamp =
    !isDirOnly ||
    shouldNotarize ||
    isTruthyEnvFlag(nextEnv.PRESSMAKE_MAC_TIMESTAMP);

  if (platform === "darwin") {
    if (signing) {
      if (signing.name) nextEnv.CSC_NAME = signing.name;
      nextEnv.PRESSMAKE_MAC_EXPECTED_TEAM = signing.team;
      builderArgs.push("--config.forceCodeSigning=true", "--config.directories.output=../release/signed");
      if (!requireMacTimestamp) {
        builderArgs.push(
          "--config.mac.timestamp=none",
          `--config.mac.signIgnore=${MAC_DIR_NON_MACHO_SIGN_IGNORE}`,
        );
      }
    }
    builderArgs.push("--mac", ...(isDirOnly ? ["dir"] : ["dmg", "zip"]), `--${arch}`);
  } else if (platform === "win32") {
    builderArgs.push("--win", ...(isDirOnly ? ["dir"] : ["nsis"]), `--${arch}`);
  } else {
    builderArgs.push("--linux", ...(isDirOnly ? ["dir"] : ["AppImage"]), `--${arch}`);
  }

  if (!nextEnv.CSC_LINK && !nextEnv.WIN_CSC_LINK) {
    nextEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  }

  const stageEnv = platform === "darwin"
    ? Object.fromEntries(
        Object.entries(nextEnv).filter(([name]) => !/^(?:(?:WIN_)?CSC_|APPLE_|PRESSMAKE_MAC_EXPECTED_TEAM$)/.test(name)),
      )
    : nextEnv;
  const stageArgs = ["--platform", platform, "--arch", arch];
  if (signing) stageArgs.push("--signed-mac");

  const builderEnv = platform === "darwin" && !signing
    ? { ...stageEnv, CSC_IDENTITY_AUTO_DISCOVERY: "false" }
    : nextEnv;

  return {
    stageDir,
    stageArgs,
    stageEnv,
    builderArgs,
    builderEnv,
    requireMacTimestamp,
    shouldNotarize,
  };
}

async function runNodeScript(scriptPath, scriptArgs, cwd, env, hideMacIdentity = false) {
  const child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
    cwd,
    env,
    stdio: hideMacIdentity ? ["inherit", "pipe", "pipe"] : "inherit",
  });
  if (hideMacIdentity) {
    const signingValues = [
      env.CSC_NAME, env.CSC_LINK, env.CSC_KEY_PASSWORD, env.CSC_KEYCHAIN,
      env.CSC_INSTALLER_LINK, env.CSC_INSTALLER_KEY_PASSWORD, env.PRESSMAKE_MAC_EXPECTED_TEAM,
      env.APPLE_ID, env.APPLE_TEAM_ID, env.APPLE_APP_SPECIFIC_PASSWORD, env.APPLE_NOTARY_KEYCHAIN_PROFILE,
    ].flatMap((value) => value?.trim().split(/\r?\n/) ?? []).filter(Boolean);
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

async function main() {
  const { isDirOnly, arch } = parseBuilderCliArgs(process.argv.slice(2));
  const platform = process.platform;
  const signing = platform === "darwin" ? await resolveMacSigning(process.env) : null;
  const { stageDir, stageArgs, stageEnv, builderArgs, builderEnv } = createBuilderInvocation({
    platform,
    arch,
    isDirOnly,
    signing,
    env: process.env,
  });

  // Always stage with the EXACT target `--platform` + `--arch` passed to electron-builder
  // and verify `stage-meta.json` matches before building so Electron & esbuild arch NEVER diverge!
  await runNodeScript(
    path.join(desktopDir, "scripts", "stage-app.mjs"),
    stageArgs,
    desktopDir,
    stageEnv,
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
  await runNodeScript(builderCli, builderArgs, stageDir, builderEnv, Boolean(signing));
}

async function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (await isMainModule()) {
  await main();
}
