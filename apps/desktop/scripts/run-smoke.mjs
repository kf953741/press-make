import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const readArgValue = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : null;
};
const readNonNegativeIntArg = (flag, fallback) => {
  if (!args.includes(flag)) return fallback;
  const raw = readArgValue(flag);
  const parsed = Number(raw);
  if (raw === null || !/^\d+$/.test(raw) || !Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid integer value for ${flag}: ${raw}`);
  }
  return parsed;
};

const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 && args[modeIdx + 1] ? args[modeIdx + 1] : "dev";
const execIdx = args.indexOf("--executable");
const explicitExec = execIdx >= 0 && args[execIdx + 1] ? path.resolve(args[execIdx + 1]) : null;
const isGpuProbe = args.includes("--gpu-probe");
const forceCanvas2d = args.includes("--force-canvas2d");
const isNoviceHarbor = args.includes("--novice-harbor");
const isNoviceJourney = args.includes("--novice-journey") || isNoviceHarbor;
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

function resolveLaunchCommand() {
  if (mode === "packaged") {
    return {
      command: resolvePackagedExecutable(),
      spawnArgs: process.platform === "darwin" ? ["--use-mock-keychain"] : [],
    };
  }
  return {
    command: require("electron"),
    spawnArgs: [desktopDir, ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])],
  };
}

const NOVICE_SYSTEM_ENV = /^(?:PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|LANG|LC_[A-Z_]+)$/i;

async function buildNoviceBundles() {
  const { build } = await import("esbuild");
  const options = { bundle: true, write: false, platform: "node", format: "esm", target: "node22" };
  const [harness, worker] = await Promise.all([
    build({
      ...options,
      entryPoints: [path.join(desktopDir, "src", "main", "novice-journey-smoke.ts")],
      external: ["electron"],
    }),
    build({
      ...options,
      stdin: {
        resolveDir: path.join(desktopDir, "src", "main"),
        contents: `
          import { appendFileSync, existsSync, readFileSync } from "node:fs";
          import { installNoviceNodeOfflineGuard } from "./novice-journey-metrics.ts";
          const phaseMarker = new URL("novice-post-submit", import.meta.url);
          const auditLog = new URL("novice-worker-outbound.jsonl", import.meta.url);
          installNoviceNodeOfflineGuard((transport, target) => {
            const phase = existsSync(phaseMarker) ? "post_submit" : "boot";
            const attempt = { timestampMs: Date.now(), phase, transport, target, blocked: true, resourceType: "utility_worker" };
            appendFileSync(auditLog, JSON.stringify(attempt) + "\\n");
          });
          await import(readFileSync(new URL("novice-worker-entry-url", import.meta.url), "utf8"));
        `,
      },
    }),
  ]);
  return { harness: harness.outputFiles[0].contents, worker: worker.outputFiles[0].contents };
}

async function prepareIsolatedHome(homeDir, bundles) {
  const root = path.dirname(homeDir);
  await Promise.all([
    mkdir(path.join(homeDir, "Documents"), { recursive: true }),
    mkdir(path.join(homeDir, "Library", "Application Support"), { recursive: true }),
    mkdir(path.join(homeDir, "Library", "Caches"), { recursive: true }),
    mkdir(path.join(homeDir, "AppData", "Roaming"), { recursive: true }),
    mkdir(path.join(homeDir, "AppData", "Local"), { recursive: true }),
    mkdir(path.join(homeDir, ".config"), { recursive: true }),
    mkdir(path.join(homeDir, ".cache"), { recursive: true }),
    mkdir(path.join(homeDir, ".local", "share"), { recursive: true }),
    mkdir(path.join(root, "tmp"), { recursive: true }),
    writeFile(path.join(root, "novice-journey-smoke.mjs"), bundles.harness),
    writeFile(path.join(root, "novice-worker.mjs"), bundles.worker),
  ]);
}

function buildIsolatedZeroCredEnv({ homeDir, userDataDir, projectsRoot, reportPath, extraEnv = {} }) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && NOVICE_SYSTEM_ENV.test(key)) env[key] = value;
  }
  const tmpDir = path.join(path.dirname(homeDir), "tmp");
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    APPDATA: path.join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(homeDir, "AppData", "Local"),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PRESSMAKE_USER_DATA_DIR: userDataDir,
    PRESSMAKE_MANAGED_PROJECTS_ROOT: projectsRoot,
    PRESSMAKE_SMOKE_OUT: reportPath,
    ...extraEnv,
  };
}

function spawnElectronProcess({ command, spawnArgs, env, stepTimeoutMs, captureReadyMarker = false }) {
  return new Promise((resolve, reject) => {
    const tSpawn = performance.now();
    let readyMarkerElapsedMs = null;
    let readyMarkerData = null;
    let stdoutBuf = "";
    let stderrTail = "";
    let timedOut = false;

    const child = spawn(command, spawnArgs, {
      cwd: desktopDir,
      env,
      stdio: captureReadyMarker ? ["ignore", "pipe", "pipe"] : "inherit",
    });

    if (captureReadyMarker) {
      child.stdout?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdoutBuf += text;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const prefix = "PRESSMAKE_NOVICE_READY ";
          if (line.startsWith(prefix) && readyMarkerElapsedMs === null) {
            const elapsed = performance.now() - tSpawn;
            try {
              const data = JSON.parse(line.slice(prefix.length));
              if (data?.ok === true && data.inputFocusable === true && data.windowVisible === true && Number.isFinite(data.readyWallMs)) {
                readyMarkerElapsedMs = elapsed;
                readyMarkerData = data;
              }
            } catch {
              // Ignore malformed readiness markers.
            }
          }
        }
      });
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
      });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, stepTimeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Electron process timed out after ${stepTimeoutMs / 1000}s${stderrTail ? `\n${stderrTail}` : ""}`));
        return;
      }
      resolve({
        exitCode: code ?? 1,
        readyMarkerElapsedMs,
        readyMarkerData,
        stderrTail,
      });
    });
  });
}

async function runIsolatedItem95({ command, spawnArgs, env, tempRoot }) {
  const root = path.join(tempRoot, "item95-e2e");
  const userData = path.join(root, "userData");
  const projects = path.join(root, "projects");
  await Promise.all([mkdir(userData, { recursive: true }), mkdir(projects, { recursive: true })]);

  const runPhase = async (phase, expectPath) => {
    const reportPath = path.join(root, `${phase}-report.json`);
    console.log(`Starting standalone Item 95 smoke process (${phase})`);
    const { exitCode } = await spawnElectronProcess({
      command,
      spawnArgs,
      stepTimeoutMs: 60_000,
      env: {
        ...env,
        PRESSMAKE_SMOKE_ITEM95_PHASE: phase,
        PRESSMAKE_USER_DATA_DIR: userData,
        PRESSMAKE_MANAGED_PROJECTS_ROOT: projects,
        PRESSMAKE_SMOKE_OUT: reportPath,
        ...(expectPath ? { PRESSMAKE_SMOKE_ITEM95_EXPECT: expectPath } : {}),
      },
    });
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    if (exitCode !== 0 || report.ok !== true) {
      throw new Error(`Item 95 ${phase} failed (exit=${exitCode}): ${report.error ?? "unknown"}`);
    }
    return reportPath;
  };

  const phase1 = await runPhase("phase1");
  await runPhase("phase2", phase1);
  return root;
}

async function runNoviceJourneySuite() {
  if (isGpuProbe || forceCanvas2d) throw new Error("--novice-journey requires the normal rendering path");
  const startupSamplesRequested = readNonNegativeIntArg("--startup-samples", 20);
  const createSamplesRequested = readNonNegativeIntArg("--create-samples", 20);
  const warmEditSamplesRequested = readNonNegativeIntArg("--warm-edit-samples", 32);
  if (warmEditSamplesRequested < 30) throw new Error("--warm-edit-samples requires at least 30 samples");
  const reportDirRaw = readArgValue("--report-dir");
  const reportDir = reportDirRaw ? path.resolve(reportDirRaw) : null;
  const baselinePathRaw = readArgValue("--baseline");
  const baselinePath = baselinePathRaw ? path.resolve(baselinePathRaw) : null;
  const cacheStateArg = readArgValue("--cache-state");
  for (const flag of ["--report-dir", "--baseline", "--cache-state"]) {
    if (args.includes(flag) && !readArgValue(flag)) throw new Error(`${flag} requires a value`);
  }
  const osFileCacheState = cacheStateArg ?? "unknown";
  if (!["cold", "warm", "mixed", "unknown"].includes(osFileCacheState)) {
    throw new Error(`Invalid file cache state: ${osFileCacheState}`);
  }

  const metricsMod = await import("../dist/main/novice-journey-metrics.js");
  const { buildNoviceJourneyReport, buildRenderBackendInfo, formatNoviceJourneyMarkdown } = metricsMod;
  const { command, spawnArgs: baseArgs } = resolveLaunchCommand();
  const spawnArgs = [...baseArgs, "--pressmake-novice-smoke"];
  const baselineReport = baselinePath ? JSON.parse(await readFile(baselinePath, "utf8")) : null;
  if (baselinePath && baselineReport?.schemaVersion !== 1) {
    throw new Error("--baseline requires a version 1 novice journey report");
  }
  const bundles = await buildNoviceBundles();

  const startupSamples = [];
  const createSamples = [];
  const harborCreateSamples = [];
  const allOutboundAttempts = [];
  let primaryRenderBackend = buildRenderBackendInfo({ backend: "unknown" });
  let electronVersion = "unknown";
  let nodeVersion = "unknown";
  let appVersion;

  console.log(
    `Running Press Make Novice Journey (${mode}${isNoviceHarbor ? " + harbor" : ""}): ${command} [startupSamples=${startupSamplesRequested}, createSamples=${createSamplesRequested}, warmEdits=${warmEditSamplesRequested}]`,
  );

  // Stage 1: Startup Timing (normal visible window, clean temp profile, NO smoke hidden/mute/force-render flags)
  for (let i = 1; i <= startupSamplesRequested; i++) {
    const sampleRoot = await mkdtemp(path.join(os.tmpdir(), `pm-novice-startup-${i}-`));
    const homeDir = path.join(sampleRoot, "home");
    const userDataDir = path.join(sampleRoot, "userData");
    const projectsRoot = path.join(sampleRoot, "projects");
    const reportPath = path.join(sampleRoot, "startup-probe.json");
    try {
      await prepareIsolatedHome(homeDir, bundles);
      const env = buildIsolatedZeroCredEnv({
        homeDir,
        userDataDir,
        projectsRoot,
        reportPath,
        extraEnv: { PRESSMAKE_NOVICE_STARTUP_PROBE: "1" },
      });
      const res = await spawnElectronProcess({
        command,
        spawnArgs,
        env,
        stepTimeoutMs: 60_000,
        captureReadyMarker: true,
      });
      const probeJson = existsSync(reportPath) ? JSON.parse(await readFile(reportPath, "utf8")) : null;
      if (probeJson?.electronVersion) electronVersion = probeJson.electronVersion;
      if (probeJson?.nodeVersion) nodeVersion = probeJson.nodeVersion;
      if (probeJson?.appVersion) appVersion = probeJson.appVersion;
      if (probeJson?.renderBackend) primaryRenderBackend = probeJson.renderBackend;
      if (Array.isArray(probeJson?.outboundAttempts)) {
        allOutboundAttempts.push(...probeJson.outboundAttempts);
      }
      const ok = res.exitCode === 0 && probeJson?.ok === true && res.readyMarkerElapsedMs !== null &&
        probeJson.windowVisible === true && probeJson.inputFocusable === true &&
        probeJson.readyWallMs === res.readyMarkerData?.readyWallMs;
      startupSamples.push({
        sampleIndex: i,
        ok,
        processStartToWelcomeInteractiveMs: ok ? Math.round(res.readyMarkerElapsedMs * 100) / 100 : null,
        ...(probeJson?.renderBackend ? { renderBackend: probeJson.renderBackend } : {}),
        ...(ok ? {} : { error: probeJson?.error || `exitCode=${res.exitCode}, missing ready marker` }),
      });
      console.log(
        `  [startup ${i}/${startupSamplesRequested}] ${ok ? `PASS ${Math.round(res.readyMarkerElapsedMs)}ms` : `FAIL (${startupSamples.at(-1).error})`}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      startupSamples.push({
        sampleIndex: i,
        ok: false,
        processStartToWelcomeInteractiveMs: null,
        error: msg,
      });
      console.error(`  [startup ${i}/${startupSamplesRequested}] FAIL (${msg})`);
    } finally {
      await rm(sampleRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Stage 2: Full Real E2E Novice Journey (puzzle-box + brass-clock) + Full Process Quit & Reopen from Recent Projects
  const journeyRoot = await mkdtemp(path.join(os.tmpdir(), "pm-novice-e2e-"));
  const journeyHomeDir = path.join(journeyRoot, "home");
  const journeyUserDataDir = path.join(journeyRoot, "userData");
  const journeyProjectsRoot = path.join(journeyRoot, "projects");
  const journeyStatePath = path.join(journeyRoot, "journey-state.json");
  const journeyOutPath = path.join(journeyRoot, "journey-report.json");
  const reopenOutPath = path.join(journeyRoot, "reopen-report.json");

  let journeyVerifications = [];
  let warmEditSamples = [];
  let zeroCallAudit = { builds: null, agentCalls: null, remoteMediaCalls: null, modelCalls: null };
  let stage2CreateSamples = [];
  let harborJourneyVerification = null;
  let harborWarmEditSamples = [];
  let harborZeroCallAudit = null;
  let stage2HarborCreateSamples = [];
  let harborJourneyError;
  let journeyError;

  try {
    await prepareIsolatedHome(journeyHomeDir, bundles);
    console.log(
      `  [journey 1/2] Launching isolated Electron process for full puzzle-box + brass-clock${isNoviceHarbor ? " + harbor-delivery" : ""} journey + warm edits...`,
    );
    const journeyEnv = buildIsolatedZeroCredEnv({
      homeDir: journeyHomeDir,
      userDataDir: journeyUserDataDir,
      projectsRoot: journeyProjectsRoot,
      reportPath: journeyOutPath,
      extraEnv: {
        PRESSMAKE_NOVICE_JOURNEY: "1",
        PRESSMAKE_NOVICE_JOURNEY_PHASE: "journey",
        PRESSMAKE_NOVICE_STATE_PATH: journeyStatePath,
        PRESSMAKE_NOVICE_WARM_EDIT_SAMPLES: String(warmEditSamplesRequested),
        ...(isNoviceHarbor ? { PRESSMAKE_NOVICE_INCLUDE_HARBOR: "1" } : {}),
      },
    });
    const journeyRes = await spawnElectronProcess({
      command,
      spawnArgs,
      env: journeyEnv,
      stepTimeoutMs: Math.max(timeoutMs, isNoviceHarbor ? 540_000 : 360_000),
    });
    if (!existsSync(journeyOutPath)) {
      throw new Error(`Journey phase exited with code ${journeyRes.exitCode} without writing ${journeyOutPath}`);
    }
    const journeyJson = JSON.parse(await readFile(journeyOutPath, "utf8"));
    if (journeyJson.electronVersion) electronVersion = journeyJson.electronVersion;
    if (journeyJson.nodeVersion) nodeVersion = journeyJson.nodeVersion;
    if (journeyJson.appVersion) appVersion = journeyJson.appVersion;
    if (journeyJson.renderBackend) primaryRenderBackend = journeyJson.renderBackend;
    if (Array.isArray(journeyJson.outboundAttempts)) allOutboundAttempts.push(...journeyJson.outboundAttempts);
    if (Array.isArray(journeyJson.journeyVerifications)) journeyVerifications = journeyJson.journeyVerifications;
    if (Array.isArray(journeyJson.createSamples)) stage2CreateSamples = journeyJson.createSamples;
    if (Array.isArray(journeyJson.warmEditSamples)) warmEditSamples = journeyJson.warmEditSamples;
    if (journeyJson.zeroCallAudit) zeroCallAudit = journeyJson.zeroCallAudit;
    if (isNoviceHarbor) {
      if (journeyJson.harborJourneyVerification) harborJourneyVerification = journeyJson.harborJourneyVerification;
      if (typeof journeyJson.harborJourneyError === "string") harborJourneyError = journeyJson.harborJourneyError;
      if (Array.isArray(journeyJson.harborCreateSamples)) stage2HarborCreateSamples = journeyJson.harborCreateSamples;
      if (Array.isArray(journeyJson.harborWarmEditSamples)) harborWarmEditSamples = journeyJson.harborWarmEditSamples;
      if (journeyJson.harborZeroCallAudit) harborZeroCallAudit = journeyJson.harborZeroCallAudit;
    }
    if (journeyRes.exitCode !== 0 || journeyJson.ok !== true) {
      throw new Error(`Journey phase failed: ${journeyJson.error || JSON.stringify(journeyVerifications.map((j) => ({ preset: j.presetId, failures: j.failures })))}`);
    }

    // Sub-process 2: Relaunch brand-new Electron process against EXACT SAME isolated userDataDir & projectsRoot!
    console.log("  [journey 2/2] Relaunching fresh Electron process against same profile to verify Recent Projects reopen & draft replay...");
    await Promise.all(["novice-post-submit", "novice-worker-outbound.jsonl"].map((file) =>
      rm(path.join(journeyRoot, file), { force: true }),
    ));
    const reopenEnv = buildIsolatedZeroCredEnv({
      homeDir: journeyHomeDir,
      userDataDir: journeyUserDataDir,
      projectsRoot: journeyProjectsRoot,
      reportPath: reopenOutPath,
      extraEnv: {
        PRESSMAKE_NOVICE_JOURNEY: "1",
        PRESSMAKE_NOVICE_JOURNEY_PHASE: "reopen",
        PRESSMAKE_NOVICE_STATE_PATH: journeyStatePath,
      },
    });
    const reopenRes = await spawnElectronProcess({
      command,
      spawnArgs,
      env: reopenEnv,
      stepTimeoutMs: 180_000,
    });
    if (!existsSync(reopenOutPath)) {
      throw new Error(`Reopen phase exited with code ${reopenRes.exitCode} without writing ${reopenOutPath}`);
    }
    const reopenJson = JSON.parse(await readFile(reopenOutPath, "utf8"));
    if (Array.isArray(reopenJson.outboundAttempts)) allOutboundAttempts.push(...reopenJson.outboundAttempts);
    if (isNoviceHarbor && typeof reopenJson.harborReopenError === "string") harborJourneyError = reopenJson.harborReopenError;
    if (reopenRes.exitCode !== 0 || reopenJson.ok !== true) {
      throw new Error(`Reopen phase failed: ${reopenJson.error || "unknown reopen failure"}`);
    }

    const reopenByPreset = reopenJson.reopenByPreset || {};
    journeyVerifications = journeyVerifications.map((j) => {
      const r = reopenByPreset[j.presetId] || null;
      const extraFailures = [];
      if (!r) {
        extraFailures.push("Missing reopen verification result");
      } else {
        if (!r.reopenedFromRecentProjects) extraFailures.push("Not reopened from Recent Projects");
        if (!r.newSessionIdConfirmed) extraFailures.push("Reopened session ID did not change across process relaunch");
        if (!r.sameV1Digest) extraFailures.push("v1 artifact digest changed across process relaunch");
        if (r.ledgerRevisionCount !== 1) extraFailures.push(`Expected 1 revision after reopen, got ${r.ledgerRevisionCount}`);
        if (!r.draftReplayedAllAcked) extraFailures.push("Edited draft replay was not ACKed in new session");
        if (!r.editedPropsPreserved) extraFailures.push("Edited entity props were not preserved after reopen");
        if (!r.renderedPixelsVerified) extraFailures.push("Rendered pixels after reopen did not reflect edited state");
        if (!r.stillPlayableAfterReopen) extraFailures.push("Reopened project was not playable");
      }
      const failures = [...(j.failures || []), ...extraFailures];
      return {
        ...j,
        reopenVerification: r,
        failures,
        passed: j.passed && failures.length === 0,
      };
    });

    if (isNoviceHarbor && harborJourneyVerification) {
      const hr = reopenJson.reopenHarbor || null;
      const extraFailures = [];
      if (!hr) {
        extraFailures.push("Missing harbor reopen verification result");
      } else {
        if (!hr.reopenedFromRecentProjects) extraFailures.push("Harbor not reopened from Recent Projects");
        if (!hr.newSessionIdConfirmed) extraFailures.push("Harbor reopened session ID did not change across process relaunch");
        if (!hr.sameV1Digest) extraFailures.push("Harbor v1 artifact digest changed across process relaunch");
        if (hr.ledgerRevisionCount !== 1) extraFailures.push(`Expected 1 harbor revision after reopen, got ${hr.ledgerRevisionCount}`);
        if (!hr.draftReplayedAllAcked) extraFailures.push("Harbor edited draft replay was not ACKed in new session");
        if (!hr.editedPropsPreserved) extraFailures.push("Harbor edited boat/camera props were not preserved after reopen");
        if (!hr.renderedPixelsVerified) extraFailures.push("Harbor rendered pixels after reopen did not reflect blue hull edit");
        if (!hr.stillPlayableAfterReopen) extraFailures.push("Reopened harbor project was not playable");
      }
      const failures = [...(harborJourneyVerification.failures || []), ...extraFailures];
      harborJourneyVerification = {
        ...harborJourneyVerification,
        reopenVerification: hr,
        failures,
        passed: harborJourneyVerification.passed && failures.length === 0,
      };
    }
  } catch (err) {
    journeyError = err instanceof Error ? err.message : String(err);
    if (isNoviceHarbor && !harborJourneyError) harborJourneyError = journeyError;
    console.error(`  [journey] ${journeyError}`);
  } finally {
    await rm(journeyRoot, { recursive: true, force: true }).catch(() => {});
  }

  // Stage 3: Independent Fresh-Profile Create / First-Playable Samples
  if (createSamplesRequested === 0) {
    createSamples.push(...stage2CreateSamples);
    if (isNoviceHarbor) harborCreateSamples.push(...stage2HarborCreateSamples);
  } else {
    for (let i = 1; i <= createSamplesRequested; i++) {
      const presetId = i % 2 === 1 ? "puzzle-box" : "brass-clock";
      const sampleRoot = await mkdtemp(path.join(os.tmpdir(), `pm-novice-create-${i}-`));
      const homeDir = path.join(sampleRoot, "home");
      const userDataDir = path.join(sampleRoot, "userData");
      const projectsRoot = path.join(sampleRoot, "projects");
      const reportPath = path.join(sampleRoot, "create-sample.json");
      try {
        await prepareIsolatedHome(homeDir, bundles);
        const env = buildIsolatedZeroCredEnv({
          homeDir,
          userDataDir,
          projectsRoot,
          reportPath,
          extraEnv: {
            PRESSMAKE_NOVICE_JOURNEY: "1",
            PRESSMAKE_NOVICE_JOURNEY_PHASE: "create-sample",
            PRESSMAKE_NOVICE_PRESET: presetId,
            PRESSMAKE_NOVICE_SAMPLE_INDEX: String(i),
          },
        });
        const res = await spawnElectronProcess({
          command,
          spawnArgs,
          env,
          stepTimeoutMs: timeoutMs,
        });
        const json = existsSync(reportPath) ? JSON.parse(await readFile(reportPath, "utf8")) : null;
        if (Array.isArray(json?.outboundAttempts)) allOutboundAttempts.push(...json.outboundAttempts);
        if (json?.renderBackend && primaryRenderBackend.backend === "unknown") {
          primaryRenderBackend = json.renderBackend;
        }
        if (res.exitCode === 0 && json?.sample) {
          createSamples.push(json.sample);
          console.log(
            `  [create ${i}/${createSamplesRequested} ${presetId}] ${json.sample.ok ? `PASS plan=${json.sample.submitToPlanningMs}ms v1=${json.sample.submitToHostSealedV1Ms}ms frame=${json.sample.submitToFirstFrameMs}ms input=${json.sample.submitToFirstEffectiveInputMs}ms` : `FAIL (${json.sample.error})`}`,
          );
        } else {
          const errMsg = json?.error || `exitCode=${res.exitCode}`;
          createSamples.push({
            sampleIndex: i,
            presetId,
            prompt: presetId,
            ok: false,
            submitToPlanningMs: null,
            submitToHostSealedV1Ms: null,
            submitToFirstFrameMs: null,
            submitToFirstEffectiveInputMs: null,
            error: errMsg,
          });
          console.error(`  [create ${i}/${createSamplesRequested} ${presetId}] FAIL (${errMsg})`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        createSamples.push({
          sampleIndex: i,
          presetId,
          prompt: presetId,
          ok: false,
          submitToPlanningMs: null,
          submitToHostSealedV1Ms: null,
          submitToFirstFrameMs: null,
          submitToFirstEffectiveInputMs: null,
          error: msg,
        });
        console.error(`  [create ${i}/${createSamplesRequested} ${presetId}] FAIL (${msg})`);
      } finally {
        await rm(sampleRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (isNoviceHarbor) {
      for (let i = 1; i <= createSamplesRequested; i++) {
        const presetId = "harbor-delivery";
        const sampleRoot = await mkdtemp(path.join(os.tmpdir(), `pm-novice-harbor-create-${i}-`));
        const homeDir = path.join(sampleRoot, "home");
        const userDataDir = path.join(sampleRoot, "userData");
        const projectsRoot = path.join(sampleRoot, "projects");
        const reportPath = path.join(sampleRoot, "create-sample.json");
        try {
          await prepareIsolatedHome(homeDir, bundles);
          const env = buildIsolatedZeroCredEnv({
            homeDir,
            userDataDir,
            projectsRoot,
            reportPath,
            extraEnv: {
              PRESSMAKE_NOVICE_JOURNEY: "1",
              PRESSMAKE_NOVICE_JOURNEY_PHASE: "create-sample",
              PRESSMAKE_NOVICE_PRESET: presetId,
              PRESSMAKE_NOVICE_SAMPLE_INDEX: String(i),
            },
          });
          const res = await spawnElectronProcess({
            command,
            spawnArgs,
            env,
            stepTimeoutMs: timeoutMs,
          });
          const json = existsSync(reportPath) ? JSON.parse(await readFile(reportPath, "utf8")) : null;
          if (Array.isArray(json?.outboundAttempts)) allOutboundAttempts.push(...json.outboundAttempts);
          if (res.exitCode === 0 && json?.sample) {
            harborCreateSamples.push(json.sample);
            console.log(
              `  [harbor-create ${i}/${createSamplesRequested}] ${json.sample.ok ? `PASS plan=${json.sample.submitToPlanningMs}ms v1=${json.sample.submitToHostSealedV1Ms}ms frame=${json.sample.submitToFirstFrameMs}ms input=${json.sample.submitToFirstEffectiveInputMs}ms` : `FAIL (${json.sample.error})`}`,
            );
          } else {
            const errMsg = json?.error || `exitCode=${res.exitCode}`;
            harborCreateSamples.push({
              sampleIndex: i,
              presetId,
              prompt: presetId,
              ok: false,
              submitToPlanningMs: null,
              submitToHostSealedV1Ms: null,
              submitToFirstFrameMs: null,
              submitToFirstEffectiveInputMs: null,
              error: errMsg,
            });
            console.error(`  [harbor-create ${i}/${createSamplesRequested}] FAIL (${errMsg})`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          harborCreateSamples.push({
            sampleIndex: i,
            presetId,
            prompt: presetId,
            ok: false,
            submitToPlanningMs: null,
            submitToHostSealedV1Ms: null,
            submitToFirstFrameMs: null,
            submitToFirstEffectiveInputMs: null,
            error: msg,
          });
          console.error(`  [harbor-create ${i}/${createSamplesRequested}] FAIL (${msg})`);
        } finally {
          await rm(sampleRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  const cpus = os.cpus();
  const report = buildNoviceJourneyReport({
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      ...(cpus[0]?.model ? { cpuModel: cpus[0].model } : {}),
      cpuCount: cpus.length,
      electronVersion,
      nodeVersion,
      ...(appVersion ? { appVersion } : {}),
      mode: mode === "packaged" ? "packaged" : "dev",
      executablePath: command,
    },
    osFileCacheState,
    renderBackend: primaryRenderBackend,
    startupSamples,
    createSamples,
    warmEditSamples,
    journeyVerifications,
    outboundAttempts: allOutboundAttempts,
    zeroCallAudit,
    ...(journeyError ? { journeyError } : {}),
    ...(baselineReport ? { baselineReport } : {}),
    ...(isNoviceHarbor
      ? {
          includeHarbor: true,
          harborCreateSamples,
          harborWarmEditSamples,
          harborJourneyVerification,
          ...(harborJourneyError ? { harborJourneyError } : {}),
          ...(harborZeroCallAudit ? { harborZeroCallAudit } : {}),
        }
      : {}),
  });

  const markdown = formatNoviceJourneyMarkdown(report);
  if (reportDir) {
    await mkdir(reportDir, { recursive: true });
    await writeFile(
      path.join(reportDir, "novice-journey-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    await writeFile(path.join(reportDir, "novice-journey-report.md"), markdown, "utf8");
    console.log(`Wrote novice journey reports to ${reportDir}`);
  }

  console.log(
    `NOVICE JOURNEY ${report.ok ? "PASS" : "FAIL"} (${mode}): ` +
      `startup_p50=${report.startup.processStartToWelcomeInteractive.p50Ms ?? "n/a"}ms startup_p95=${report.startup.processStartToWelcomeInteractive.p95Ms ?? "n/a"}ms | ` +
      `plan_p95=${report.createFlow.all.submitToPlanning.p95Ms ?? "n/a"}ms firstFrame_p95=${report.createFlow.all.submitToFirstFrame.p95Ms ?? "n/a"}ms firstInput_p95=${report.createFlow.all.submitToFirstEffectiveInput.p95Ms ?? "n/a"}ms | ` +
      `warmEdit_p50=${report.warmPointEdits.submitToHostAck.p50Ms ?? "n/a"}ms warmEdit_p95=${report.warmPointEdits.submitToHostAck.p95Ms ?? "n/a"}ms (n=${report.warmPointEdits.submitToHostAck.count}) | ` +
      `postSubmitExternal=${report.outboundAudit.postSubmitExternalCount} failedSamples=${report.failedSamples.total} softwareRendering=${report.softwareRenderingDetected}`,
  );

  if (!report.ok) {
    const failedGates = report.gates.filter((g) => g.status === "fail");
    throw new Error(
      `Novice Journey verification FAILED:\n${failedGates.map((g) => `- ${g.label}: actual=${g.actual}, threshold=${g.threshold} (${g.detail})`).join("\n")}`,
    );
  }
}

if (isNoviceJourney) {
  await runNoviceJourneySuite();
} else {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-smoke-runner-"));
  const userDataDir = path.join(tempRoot, "userData");
  const projectsRoot = path.join(tempRoot, "projects");
  const reportPath = path.join(tempRoot, "smoke-report.json");

  try {
    const { command, spawnArgs } = resolveLaunchCommand();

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

    // macOS packaged smoke runs several real dual-viewport workloads in sequence.
    // Bound time without a completed check, independently of the CI job's total deadline.
    const watchCheckProgress = process.platform === "darwin" && mode === "packaged" && !isGpuProbe;
    console.log(`Running Press Make Desktop smoke (${mode}${isGpuProbe ? "/gpu-probe" : ""}${forceCanvas2d ? "/canvas2d" : ""}): ${command}`);
    // Start each cold/reopen phase with no other Electron GPU process alive.
    if ((process.platform === "darwin" || process.platform === "win32") && !isGpuProbe) {
      env.PRESSMAKE_SMOKE_ITEM95_REPORT_DIR = await runIsolatedItem95({ command, spawnArgs, env, tempRoot });
    }
    const child = spawn(command, spawnArgs, {
      cwd: desktopDir,
      env,
      stdio: watchCheckProgress ? ["inherit", "pipe", "inherit"] : "inherit",
    });

    const exitCode = await new Promise((resolve, reject) => {
      const completedChecks = new Set();
      let lastCompletedCheck;
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        child.stdout?.destroy();
        const reason = watchCheckProgress
          ? `made no check progress for ${timeoutMs / 1000}s (last completed: ${lastCompletedCheck ?? "none"})`
          : `timed out after ${timeoutMs / 1000}s`;
        reject(new Error(`Desktop smoke verification ${reason}`));
      }, timeoutMs);
      if (child.stdout) {
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on("line", (line) => {
          console.log(line);
          const checkName = /^\[smoke \+\d+ms\] PASS (\w+):/.exec(line)?.[1];
          if (checkName && !completedChecks.has(checkName)) {
            completedChecks.add(checkName);
            lastCompletedCheck = checkName;
            timer.refresh();
          }
        });
      }
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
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
}
