import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const stageDir = path.join(desktopDir, "build-stage");

const args = process.argv.slice(2);
const isDirOnly = args.includes("--dir");
const archFlagIndex = args.indexOf("--arch");
const arch = archFlagIndex >= 0 && args[archFlagIndex + 1] ? args[archFlagIndex + 1] : process.arch;

const builderCli = path.join(desktopDir, "node_modules", "electron-builder", "cli.js");
const builderArgs = ["--config", "electron-builder.yml", "--publish", "never"];

if (process.platform === "darwin") {
  builderArgs.push("--mac", ...(isDirOnly ? ["dir"] : ["dmg", "zip"]), `--${arch}`);
} else if (process.platform === "win32") {
  builderArgs.push("--win", ...(isDirOnly ? ["dir"] : ["nsis"]), `--${arch}`);
} else {
  builderArgs.push("--linux", ...(isDirOnly ? ["dir"] : ["AppImage"]), `--${arch}`);
}

const env = { ...process.env };
if (!env.CSC_LINK && !env.WIN_CSC_LINK) {
  env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
}

// Run electron-builder with cwd=build-stage so it packages ONLY our staged zero-symlink bundle
// and NEVER crawls parent workspace node_modules (zero playwright-core in installers!).
const child = spawn(process.execPath, [builderCli, ...builderArgs], {
  cwd: stageDir,
  env,
  stdio: "inherit",
});

await new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (code) => {
    if (code === 0) resolve();
    else reject(new Error(`electron-builder exited with code ${code}`));
  });
});
