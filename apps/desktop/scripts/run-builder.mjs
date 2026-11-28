import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const stageDir = path.join(desktopDir, "build-stage");

const args = process.argv.slice(2);
const isDirOnly = args.includes("--dir");
const archFlagIndex = args.indexOf("--arch");
const arch = archFlagIndex >= 0 && args[archFlagIndex + 1] ? args[archFlagIndex + 1] : process.arch;
const platform = process.platform;

async function runNodeScript(scriptPath, scriptArgs, cwd, env) {
  const child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
    cwd,
    env,
    stdio: "inherit",
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(scriptPath)} exited with code ${code}`));
    });
  });
}

// Always stage with the EXACT target `--platform` + `--arch` passed to electron-builder
// and verify `stage-meta.json` matches before building so Electron & esbuild arch NEVER diverge!
await runNodeScript(
  path.join(desktopDir, "scripts", "stage-app.mjs"),
  ["--platform", platform, "--arch", arch],
  desktopDir,
  process.env,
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
const builderArgs = ["--config", "electron-builder.yml", "--publish", "never"];

if (platform === "darwin") {
  builderArgs.push("--mac", ...(isDirOnly ? ["dir"] : ["dmg", "zip"]), `--${arch}`);
} else if (platform === "win32") {
  builderArgs.push("--win", ...(isDirOnly ? ["dir"] : ["nsis"]), `--${arch}`);
} else {
  builderArgs.push("--linux", ...(isDirOnly ? ["dir"] : ["AppImage"]), `--${arch}`);
}

const env = { ...process.env };
if (!env.CSC_LINK && !env.WIN_CSC_LINK) {
  env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
}

await runNodeScript(builderCli, builderArgs, stageDir, env);
