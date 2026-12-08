import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const readArgValue = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : null;
};
const readNonNegativeIntArg = (flag, fallback) => {
  const raw = readArgValue(flag);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid integer value for ${flag}: ${raw}`);
  }
  return parsed;
};

const mode = readArgValue("--mode") || "dev";
const explicitExecRaw = readArgValue("--executable");
const explicitExec = explicitExecRaw ? path.resolve(explicitExecRaw) : null;
const isGpuProbe = args.includes("--gpu-probe");
const forceCanvas2d = args.includes("--force-canvas2d");
const isNoviceJourney = args.includes("--novice-journey");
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

const STRIP_CRED_ENV_RE =
  /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|DEEPSEEK|XAI|GROQ|MISTRAL|COHERE|TOGETHER|FAL|MINIMAX|ELEVENLABS|TRIPO|MESHY|VOXA|RUNWAY|SUNO|REPLICATE|HUGGINGFACE|HF|AZURE_OPENAI|AWS_ACCESS|AWS_SECRET|CODEX|CLAUDE|PRESSMAKE_CLOUD|PRESSMAKE_MANAGED_GATEWAY|PRESSMAKE_AI|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)/i;

const STRIP_CRED_SUFFIX_RE = /(?:_API_KEY|_SECRET|_TOKEN)$/i;

async function prepareIsolatedHome(homeDir) {
  await Promise.all([
    mkdir(path.join(homeDir, "Documents"), { recursive: true }),
    mkdir(path.join(homeDir, "Library", "Application Support"), { recursive: true }),
    mkdir(path.join(homeDir, "Library", "Caches"), { recursive: true }),
    mkdir(path.join(homeDir, "AppData", "Roaming"), { recursive: true }),
    mkdir(path.join(homeDir, "AppData", "Local"), { recursive: true }),
    mkdir(path.join(homeDir, ".config"), { recursive: true }),
    mkdir(path.join(homeDir, ".cache"), { recursive: true }),
    mkdir(path.join(homeDir, ".local", "share"), { recursive: true }),
  ]);
}

function buildIsolatedZeroCredEnv({ homeDir, userDataDir, projectsRoot, reportPath, extraEnv = {} }) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (STRIP_CRED_ENV_RE.test(key) || STRIP_CRED_SUFFIX_RE.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    APPDATA: path.join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(homeDir, "AppData", "Local"),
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
          const idx = line.indexOf("PRESSMAKE_NOVICE_READY ");
          if (idx >= 0 && readyMarkerElapsedMs === null) {
            readyMarkerElapsedMs = performance.now() - tSpawn;
            try {
              readyMarkerData = JSON.parse(line.slice(idx + "PRESSMAKE_NOVICE_READY ".length).trim());
            } catch {
              readyMarkerData = { ok: true };
            }
          }
        }
      });
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
      });
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Electron process timed out after ${stepTimeoutMs / 1000}s${stderrTail ? `\n${stderrTail}` : ""}`));
    }, stepTimeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        readyMarkerElapsedMs,
        readyMarkerData,
        stderrTail,
      });
    });
  });
}

async function runNoviceJourneySuite() {
  const startupSamplesRequested = readNonNegativeIntArg("--startup-samples", 20);
  const createSamplesRequested = readNonNegativeIntArg("--create-samples", 20);
  const warmEditSamplesRequested = readNonNegativeIntArg("--warm-edit-samples", 32);
  const reportDirRaw = readArgValue("--report-dir");
  const reportDir = reportDirRaw ? path.resolve(reportDirRaw) : null;
  const baselinePathRaw = readArgValue("--baseline");
  const baselinePath = baselinePathRaw ? path.resolve(baselinePathRaw) : null;
  const cacheStateArg = readArgValue("--cache-state");
  const osFileCacheState =
    cacheStateArg === "cold" || cacheStateArg === "warm" || cacheStateArg === "mixed" || cacheStateArg === "unknown"
      ? cacheStateArg
      : startupSamplesRequested > 1
        ? "mixed"
        : startupSamplesRequested === 1
          ? "cold"
          : "unknown";

  const metricsMod = await import("../dist/main/novice-journey-metrics.js");
  const { buildNoviceJourneyReport, buildRenderBackendInfo, formatNoviceJourneyMarkdown } = metricsMod;
  const { command, spawnArgs } = resolveLaunchCommand();
  const baselineReport = baselinePath ? JSON.parse(await readFile(baselinePath, "utf8")) : null;

  const startupSamples = [];
  const createSamples = [];
  const allOutboundAttempts = [];
  let primaryRenderBackend = buildRenderBackendInfo({ backend: "unknown" });
  let electronVersion = "unknown";
  let appVersion;

  console.log(
    `Running Press Make Novice Journey (${mode}): ${command} [startupSamples=${startupSamplesRequested}, createSamples=${createSamplesRequested}, warmEdits=${warmEditSamplesRequested}]`,
  );

  // Stage 1: Startup Timing (normal visible window, clean temp profile, NO smoke hidden/mute/force-render flags)
  for (let i = 1; i <= startupSamplesRequested; i++) {
    const sampleRoot = await mkdtemp(path.join(os.tmpdir(), `pm-novice-startup-${i}-`));
    const homeDir = path.join(sampleRoot, "home");
    const userDataDir = path.join(sampleRoot, "userData");
    const projectsRoot = path.join(sampleRoot, "projects");
    const reportPath = path.join(sampleRoot, "startup-probe.json");
    try {
      await prepareIsolatedHome(homeDir);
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
      if (probeJson?.appVersion) appVersion = probeJson.appVersion;
      if (probeJson?.renderBackend) primaryRenderBackend = probeJson.renderBackend;
      if (Array.isArray(probeJson?.outboundAttempts)) {
        allOutboundAttempts.push(...probeJson.outboundAttempts);
      }
      const ok = res.exitCode === 0 && probeJson?.ok === true && res.readyMarkerElapsedMs !== null;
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
  let zeroCallAudit = { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 };
  let stage2CreateSamples = [];

  try {
    await prepareIsolatedHome(journeyHomeDir);
    console.log("  [journey 1/2] Launching isolated Electron process for full puzzle-box + brass-clock journey + warm edits...");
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
      },
    });
    const journeyRes = await spawnElectronProcess({
      command,
      spawnArgs,
      env: journeyEnv,
      stepTimeoutMs: Math.max(timeoutMs, 360_000),
    });
    if (!existsSync(journeyOutPath)) {
      throw new Error(`Journey phase exited with code ${journeyRes.exitCode} without writing ${journeyOutPath}`);
    }
    const journeyJson = JSON.parse(await readFile(journeyOutPath, "utf8"));
    if (journeyJson.electronVersion) electronVersion = journeyJson.electronVersion;
    if (journeyJson.appVersion) appVersion = journeyJson.appVersion;
    if (journeyJson.renderBackend) primaryRenderBackend = journeyJson.renderBackend;
    if (Array.isArray(journeyJson.outboundAttempts)) allOutboundAttempts.push(...journeyJson.outboundAttempts);
    if (Array.isArray(journeyJson.journeyVerifications)) journeyVerifications = journeyJson.journeyVerifications;
    if (Array.isArray(journeyJson.createSamples)) stage2CreateSamples = journeyJson.createSamples;
    if (Array.isArray(journeyJson.warmEditSamples)) warmEditSamples = journeyJson.warmEditSamples;
    if (journeyJson.zeroCallAudit) zeroCallAudit = journeyJson.zeroCallAudit;
    if (journeyRes.exitCode !== 0 || journeyJson.ok !== true) {
      throw new Error(`Journey phase failed: ${journeyJson.error || JSON.stringify(journeyVerifications.map((j) => ({ preset: j.presetId, failures: j.failures })))}`);
    }

    // Sub-process 2: Relaunch brand-new Electron process against EXACT SAME isolated userDataDir & projectsRoot!
    console.log("  [journey 2/2] Relaunching fresh Electron process against same profile to verify Recent Projects reopen & draft replay...");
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
        passed: failures.length === 0,
      };
    });
  } finally {
    await rm(journeyRoot, { recursive: true, force: true }).catch(() => {});
  }

  // Stage 3: Independent Fresh-Profile Create / First-Playable Samples
  if (createSamplesRequested === 0) {
    createSamples.push(...stage2CreateSamples);
  } else {
    for (let i = 1; i <= createSamplesRequested; i++) {
      const presetId = i % 2 === 1 ? "puzzle-box" : "brass-clock";
      const sampleRoot = await mkdtemp(path.join(os.tmpdir(), `pm-novice-create-${i}-`));
      const homeDir = path.join(sampleRoot, "home");
      const userDataDir = path.join(sampleRoot, "userData");
      const projectsRoot = path.join(sampleRoot, "projects");
      const reportPath = path.join(sampleRoot, "create-sample.json");
      try {
        await prepareIsolatedHome(homeDir);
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
      nodeVersion: process.versions.node,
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
    ...(baselineReport ? { baselineReport } : {}),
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
}
