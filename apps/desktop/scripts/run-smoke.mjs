import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 && args[modeIdx + 1] ? args[modeIdx + 1] : "dev";
const execIdx = args.indexOf("--executable");
const explicitExec = execIdx >= 0 && args[execIdx + 1] ? path.resolve(args[execIdx + 1]) : null;
const isGpuProbe = args.includes("--gpu-probe");
const forceCanvas2d = args.includes("--force-canvas2d");
// Keep headroom for the full 3D playtest and both shared-verification viewports
// on Windows CI's software renderer. The standalone GPU probe keeps its budget.
const timeoutMs = process.platform === "win32" && mode === "packaged" && !isGpuProbe ? 300_000 : 180_000;

function resolvePackagedExecutable() {
  if (explicitExec) return explicitExec;
  const releaseDir = path.join(desktopDir, "release");
  if (process.platform === "darwin") {
    const candidates = [
      path.join(releaseDir, `mac-${process.arch}`, "Press Make.app", "Contents", "MacOS", "Press Make"),
      path.join(releaseDir, "mac", "Press Make.app", "Contents", "MacOS", "Press Make"),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    throw new Error(`Could not locate packaged macOS app binary in ${releaseDir}`);
  }
  if (process.platform === "win32") {
    const candidates = [
      path.join(releaseDir, `win-${process.arch}-unpacked`, "Press Make.exe"),
      path.join(releaseDir, "win-unpacked", "Press Make.exe"),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    throw new Error(`Could not locate packaged Windows exe in ${releaseDir}`);
  }
  const candidates = [
    path.join(releaseDir, `linux-${process.arch}-unpacked`, "press-make"),
    path.join(releaseDir, "linux-unpacked", "press-make"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Could not locate packaged Linux binary in ${releaseDir}`);
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-smoke-runner-"));
const userDataDir = path.join(tempRoot, "userData");
const projectsRoot = path.join(tempRoot, "projects");
const reportPath = path.join(tempRoot, "smoke-report.json");

try {
  let command;
  let spawnArgs;

  if (mode === "packaged") {
    command = resolvePackagedExecutable();
    spawnArgs = process.platform === "darwin" ? ["--use-mock-keychain"] : [];
  } else {
    command = require("electron");
    spawnArgs = [desktopDir, ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])];
  }

  // Inject poisoned canary secrets & build overrides into the parent Electron environment
  // to verify UtilityProcess (`buildMinimalChildEnv`) strips EVERY SINGLE ONE of them!
  const env = {
    ...process.env,
    PRESSMAKE_SMOKE_TEST: isGpuProbe ? "0" : "1",
    ...(isGpuProbe ? { PRESSMAKE_SMOKE_GPU_PROBE: "1" } : {}),
    ...(forceCanvas2d ? { PRESSMAKE_FORCE_CANVAS2D: "1" } : {}),
    PRESSMAKE_USER_DATA_DIR: userDataDir,
    PRESSMAKE_MANAGED_PROJECTS_ROOT: projectsRoot,
    PRESSMAKE_SMOKE_OUT: reportPath,
    OPENAI_API_KEY: "sk-canary-must-not-leak-into-worker",
    ANTHROPIC_API_KEY: "ant-canary-must-not-leak-into-worker",
    PRESSMAKE_CANARY_SECRET_TOKEN: "tok-canary-must-not-leak",
    ESBUILD_BINARY_PATH: "/nonexistent/poisoned-esbuild-binary",
    HTTPS_PROXY: "http://127.0.0.1:9",
  };
  delete env.ELECTRON_RUN_AS_NODE;

  console.log(`Running Press Make Desktop smoke (${mode}${isGpuProbe ? "/gpu-probe" : ""}${forceCanvas2d ? "/canvas2d" : ""}): ${command}`);
  const child = spawn(command, spawnArgs, {
    cwd: desktopDir,
    env,
    stdio: "inherit",
  });

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Desktop smoke verification timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

  if (!existsSync(reportPath)) {
    throw new Error(`Smoke test exited with code ${exitCode} without writing report ${reportPath}`);
  }
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  if (exitCode !== 0 || !report.ok) {
    throw new Error(`Desktop smoke verification FAILED (exitCode=${exitCode}): ${JSON.stringify(report, null, 2)}`);
  }

  const checkNames = Object.keys(report.checks || {});
  console.log(
    `PASS (${mode}): Electron ${report.electronVersion} (${report.platform}/${report.arch}), ${checkNames.length} checks verified: ${checkNames.join(", ")}`,
  );
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
