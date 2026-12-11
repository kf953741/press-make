import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const executable = process.argv[2];
if (!executable || !path.isAbsolute(executable)) throw new Error("An absolute installed executable is required");
const desktop = path.resolve("apps/desktop");
const require = createRequire(path.join(desktop, "package.json"));
const { build } = require("esbuild");
const root = mkdtempSync(path.join(os.tmpdir(), "pressmake-main-first-window-"));

try {
  const home = path.join(root, "home");
  const data = path.join(root, "userData");
  const tmp = path.join(root, "tmp");
  const reportPath = path.join(root, "startup-probe.json");
  for (const dir of [path.join(home, "Documents"), path.join(home, "Library", "Application Support"), tmp]) {
    mkdirSync(dir, { recursive: true });
  }
  await build({
    entryPoints: [path.join(desktop, "src/main/novice-journey-smoke.ts")],
    outfile: path.join(root, "novice-journey-smoke.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
  });
  if (existsSync(data)) throw new Error("First-window userData must be empty before launch");
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|LANG|LC_[A-Z_]+)$/.test(key)));
  const env = {
    ...inherited,
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    PRESSMAKE_USER_DATA_DIR: data,
    PRESSMAKE_MANAGED_PROJECTS_ROOT: path.join(root, "projects"),
    PRESSMAKE_SMOKE_OUT: reportPath,
    PRESSMAKE_NOVICE_STARTUP_PROBE: "1",
  };
  const child = spawnSync(executable, ["--use-mock-keychain", "--pressmake-novice-smoke"], {
    cwd: desktop,
    env,
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const line = child.stdout?.split(/\r?\n/).find((out) => out.startsWith("PRESSMAKE_NOVICE_READY "));
  const marker = line ? JSON.parse(line.slice("PRESSMAKE_NOVICE_READY ".length)) : null;
  const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : null;
  const ok = child.status === 0 && !child.error && marker?.ok === true && report?.ok === true &&
    marker.windowVisible === true && marker.inputFocusable === true && report.windowVisible === true &&
    report.inputFocusable === true && Number.isFinite(marker.readyWallMs) && report.readyWallMs === marker.readyWallMs;
  console.log(`ORIGINAL_WORKBENCH_FIRST_WINDOW ${JSON.stringify({ ok, cleanUserData: true, status: child.status,
    signal: child.signal, windowVisible: report?.windowVisible, inputFocusable: report?.inputFocusable,
    matchNativeReadyMarker: marker !== null && marker.readyWallMs === report?.readyWallMs,
    electronVersion: report?.electronVersion, renderBackend: report?.renderBackend })}`);
  if (!ok) {
    const error = report?.error || child.error?.message || child.stderr?.slice(-2000) || "no readiness marker";
    throw new Error(String(error).replaceAll(root, "[isolated profile]"));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
