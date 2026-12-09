import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOVICE_JOURNEY_THRESHOLDS,
  buildNoviceJourneyReport,
  buildRenderBackendInfo,
  classifySoftwareRendering,
  computePercentile,
  computeRegressionAllowanceMs,
  evaluateRegressionCheck,
  formatNoviceJourneyMarkdown,
  installNoviceNodeOfflineGuard,
  isLoopbackHostOrUrl,
  summarizeLatencies,
  summarizeOutboundAudit,
  summarizeZeroCallAudit,
  type CreateFlowSampleRecord,
  type JourneyPresetVerification,
  type OutboundRequestAttempt,
  type StartupSampleRecord,
  type WarmEditSampleRecord,
} from "./novice-journey-metrics.js";

function makePassingJourney(presetId: "puzzle-box" | "brass-clock"): JourneyPresetVerification {
  const digest = (presetId === "puzzle-box" ? "a" : "b").repeat(64);
  return {
    presetId,
    prompt:
      presetId === "puzzle-box"
        ? "make a game where you rotate gears to open a puzzle box"
        : "做个转动齿轮修好黄铜座钟的游戏",
    projectId: `proj-${presetId}`,
    projectSessionId: `sess-${presetId}-1`,
    workspaceDir: `/tmp/pm-${presetId}`,
    v1Revision: 1,
    ledgerRevisionCount: 1,
    v1ArtifactDigestHex: digest,
    seed: 42,
    sceneId: "main",
    bridgeMode: "connected",
    frameReady: true,
    dualViewportMandatoryGatesPassed: true,
    playStartVerified: true,
    gearInputChangedState: true,
    pointEdits: [
      {
        kind: "color",
        prompt: "把这个改成红色",
        targetEntityId: "gear-a",
        expectedValue: "#ef4444",
        observedValue: "#ef4444",
        operationId: "op-color-1",
        documentRevision: 1,
        hostAckConfirmed: true,
        pixelDeltaVerified: true,
        siblingUntouched: true,
        visibleFeedbackVerified: true,
        latencyMs: 28.4,
      },
      {
        kind: "scale",
        prompt: "把这个尺寸调到 1.25",
        targetEntityId: "gear-a",
        expectedValue: 1.25,
        observedValue: 1.25,
        operationId: "op-scale-2",
        documentRevision: 2,
        hostAckConfirmed: true,
        pixelDeltaVerified: true,
        siblingUntouched: true,
        visibleFeedbackVerified: true,
        latencyMs: 24.1,
      },
      {
        kind: "camera_zoom",
        prompt: "镜头拉近一点",
        targetEntityId: "main-camera",
        expectedValue: 1.1,
        observedValue: 1.1,
        operationId: "op-cam-3",
        documentRevision: 3,
        hostAckConfirmed: true,
        pixelDeltaVerified: true,
        siblingUntouched: true,
        visibleFeedbackVerified: true,
        latencyMs: 21.8,
      },
    ],
    undoVerified: true,
    redoVerified: true,
    inGameRestartVerified: true,
    staleSelectionRejected: true,
    postSwitchLateAckRejected: true,
    reopenVerification: {
      relaunchedProcess: true,
      reopenedFromRecentProjects: true,
      previousProjectSessionId: `sess-${presetId}-1`,
      reopenedProjectSessionId: `sess-${presetId}-2`,
      newSessionIdConfirmed: true,
      previousV1DigestHex: digest,
      reopenedV1DigestHex: digest,
      sameV1Digest: true,
      ledgerRevisionCount: 1,
      draftReplayedAllAcked: true,
      activeRuntimeRevision: 5,
      lastStageAckRevision: 5,
      documentRevision: 5,
      editedPropsPreserved: true,
      renderedPixelsVerified: true,
      stillPlayableAfterReopen: true,
    },
    zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0, passed: true },
    passed: true,
    failures: [],
  };
}

function makeStartupSamples(values: readonly number[], software = false): StartupSampleRecord[] {
  const renderBackend = buildRenderBackendInfo({
    backend: "webgl2",
    renderer: software ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)" : "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
  });
  return values.map((ms, i) => ({
    sampleIndex: i + 1,
    ok: true,
    processStartToWelcomeInteractiveMs: ms,
    renderBackend,
  }));
}

function makeCreateSamples(count: number, opts?: { planningMs?: number; firstFrameMs?: number; firstInputMs?: number; software?: boolean }): CreateFlowSampleRecord[] {
  const renderBackend = buildRenderBackendInfo({
    backend: "webgl2",
    renderer: opts?.software ? "Google SwiftShader" : "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
  });
  return Array.from({ length: count }, (_, i) => ({
    sampleIndex: i + 1,
    presetId: i % 2 === 0 ? "puzzle-box" : "brass-clock",
    prompt: i % 2 === 0 ? "make a game where you rotate gears to open a puzzle box" : "做个转动齿轮修好黄铜座钟的游戏",
    ok: true,
    submitToPlanningMs: (opts?.planningMs ?? 8) + (i % 5),
    submitToHostSealedV1Ms: 2800 + i * 10,
    submitToFirstFrameMs: (opts?.firstFrameMs ?? 3200) + i * 10,
    submitToFirstEffectiveInputMs: (opts?.firstInputMs ?? 3500) + i * 10,
    renderBackend,
  }));
}

function makeWarmEditSamples(count: number, baseMs = 25, software = false): WarmEditSampleRecord[] {
  const renderBackend = buildRenderBackendInfo({
    backend: "webgl2",
    renderer: software ? "Google SwiftShader" : "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
  });
  return Array.from({ length: count }, (_, i) => ({
    sampleIndex: i + 1,
    prompt: "把这个改成红色",
    entityId: "gear-a",
    ok: true,
    submitToHostAckMs: baseMs + (i % 10),
    documentRevision: i + 1,
    operationId: `op-${i + 1}`,
    renderBackend,
  }));
}

describe("novice-journey-metrics", () => {
  it("computes nearest-rank p50/p95 and distribution stats accurately and ignores invalid values", () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([Number.NaN, -5, Number.POSITIVE_INFINITY], 95)).toBeNull();
    expect(computePercentile([42.126], 50)).toBe(42.13);
    expect(computePercentile([42.126], 95)).toBe(42.13);

    // 20 sorted values 1..20 => p50 = index 9 (10), p95 = index 18 (19)
    const twenty = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(computePercentile(twenty, 50)).toBe(10);
    expect(computePercentile(twenty, 95)).toBe(19);

    // 30 sorted values 1..30 => p50 = index 14 (15), p95 = index 28 (29)
    const thirty = Array.from({ length: 30 }, (_, i) => i + 1);
    const dist = summarizeLatencies(thirty);
    expect(dist.count).toBe(30);
    expect(dist.minMs).toBe(1);
    expect(dist.p50Ms).toBe(15);
    expect(dist.p95Ms).toBe(29);
    expect(dist.maxMs).toBe(30);
    expect(dist.meanMs).toBe(15.5);

    expect(summarizeLatencies([0, 0, 0])).toEqual({
      count: 3, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0, samplesMs: [0, 0, 0],
    });
    expect(summarizeLatencies([Number.MAX_VALUE, Number.MAX_VALUE]).meanMs).toBe(Number.MAX_VALUE);

    expect(() => computePercentile([1, 2], 0)).toThrow(RangeError);
    expect(() => computePercentile([1, 2], 101)).toThrow(RangeError);
  });

  it("classifies loopback vs external hosts/URLs fail-closed and rejects spoofed hostnames", () => {
    expect(isLoopbackHostOrUrl("http://127.0.0.1:41234/")).toBe(true);
    expect(isLoopbackHostOrUrl("http://localhost:3000/api")).toBe(true);
    expect(isLoopbackHostOrUrl("http://[::1]:5173/")).toBe(true);
    expect(isLoopbackHostOrUrl("ws://127.0.0.1:9000/ws")).toBe(true);
    expect(isLoopbackHostOrUrl("pressmake://workbench/index.html")).toBe(true);
    expect(isLoopbackHostOrUrl("data:image/png;base64,AAAA")).toBe(true);
    expect(isLoopbackHostOrUrl("blob:pressmake://workbench/abc")).toBe(true);
    expect(isLoopbackHostOrUrl("127.0.0.1")).toBe(true);
    expect(isLoopbackHostOrUrl("localhost")).toBe(true);
    expect(isLoopbackHostOrUrl("::1")).toBe(true);
    expect(isLoopbackHostOrUrl("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHostOrUrl("http://[::ffff:7f00:1]:41234/")).toBe(true);
    expect(isLoopbackHostOrUrl("http://127.0.0.2:41234/")).toBe(true);

    expect(isLoopbackHostOrUrl("https://api.github.com/repos/kf953741/press-make/releases/latest")).toBe(false);
    expect(isLoopbackHostOrUrl("https://api.openai.com/v1/responses")).toBe(false);
    expect(isLoopbackHostOrUrl("http://127.0.0.1.evil.test/steal")).toBe(false);
    expect(isLoopbackHostOrUrl("http://localhost.evil.test/steal")).toBe(false);
    expect(isLoopbackHostOrUrl("http://192.168.1.10:8080/")).toBe(false);
    expect(isLoopbackHostOrUrl("https://localhost@remote.example/")).toBe(false);
    expect(isLoopbackHostOrUrl("file://remote.example/share/file")).toBe(false);
    expect(isLoopbackHostOrUrl("api.anthropic.com")).toBe(false);
    expect(isLoopbackHostOrUrl("")).toBe(false);
  });

  it("audits direct fetches, Node's normalized socket options, and external redirects from loopback", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/redirect") res.writeHead(302, { Location: "http://redirect.invalid/" });
      res.end("local");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as net.AddressInfo;
    const attempts: string[] = [];
    const originalConnect = net.Socket.prototype.connect;
    const restore = installNoviceNodeOfflineGuard((transport, target) => attempts.push(`${transport} ${target}`));
    try {
      const local = await fetch(`http://localhost:${address.port}/`);
      expect(await local.text()).toBe("local");
      await expect(fetch("https://external.invalid/private?token=canary")).rejects.toThrow("non-loopback fetch");
      const socket = net.createConnection({
        host: "normalized.invalid", port: address.port,
        lookup: (_host, _options, callback) => callback(null, "127.0.0.1", 4),
      });
      try {
        const [error] = await once(socket, "error");
        expect(error.message).toContain("non-loopback socket");
      } finally {
        socket.destroy();
      }
      await expect(fetch(`http://127.0.0.1:${address.port}/redirect`)).rejects.toThrow();
      expect(attempts).toEqual([
        "node_fetch https://external.invalid", "node_net normalized.invalid", "node_net redirect.invalid",
      ]);
    } finally {
      restore();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    expect(net.Socket.prototype.connect).toBe(originalConnect);
  });

  it("detects software rendering across SwiftShader, llvmpipe, WARP, Canvas2D, and GPU feature flags", () => {
    expect(classifySoftwareRendering({ renderer: "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)" })).toBe(false);
    expect(classifySoftwareRendering({ renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4080, Direct3D11)" })).toBe(false);
    expect(classifySoftwareRendering({ renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader)" })).toBe(true);
    expect(classifySoftwareRendering({ renderer: "llvmpipe (LLVM 15.0.7, 256 bits)" })).toBe(true);
    expect(classifySoftwareRendering({ renderer: "Microsoft Basic Render Driver" })).toBe(true);
    expect(classifySoftwareRendering({ backend: "canvas2d" })).toBe(true);
    expect(classifySoftwareRendering({ gpuFeatureStatus: { webgl2: "unavailable_software" } })).toBe(true);
    expect(classifySoftwareRendering({
      backend: "webgl2", renderer: "ANGLE (Apple)", gpuFeatureStatus: { webgl: "unavailable_software", "2d_canvas": "unavailable_off" },
    })).toBe(false);
  });

  it("distinguishes blocked boot discovery probes from post-submit external requests in outbound audit", () => {
    const bootOnly: OutboundRequestAttempt[] = [
      { timestampMs: 100, phase: "boot", transport: "node_fetch", target: "https://api.github.com/releases", blocked: true },
    ];
    const bootAudit = summarizeOutboundAudit(bootOnly);
    expect(bootAudit.passed).toBe(true);
    expect(bootAudit.bootDiscoveryCount).toBe(1);
    expect(bootAudit.postSubmitExternalCount).toBe(0);
    expect(bootAudit.allNonLoopbackRejected).toBe(true);

    const postSubmitLeak: OutboundRequestAttempt[] = [
      ...bootOnly,
      { timestampMs: 500, phase: "post_submit", transport: "electron_session", target: "https://cdn.example.com/asset.glb", blocked: true },
    ];
    const leakAudit = summarizeOutboundAudit(postSubmitLeak);
    expect(leakAudit.passed).toBe(false);
    expect(leakAudit.postSubmitExternalCount).toBe(1);

    const unblockedBoot: OutboundRequestAttempt[] = [
      { timestampMs: 100, phase: "boot", transport: "node_net", target: "api.github.com:443", blocked: false },
    ];
    expect(summarizeOutboundAudit(unblockedBoot).passed).toBe(false);
    expect(summarizeOutboundAudit(unblockedBoot).allNonLoopbackRejected).toBe(false);
  });

  it("enforces exact baseline regression allowances max(10%, 150ms) for startup and max(10%, 250ms) for first frame/input", () => {
    // Low baseline uses floor: 1000 * 10% = 100 < 150 => allowance = 1150
    expect(computeRegressionAllowanceMs(1000, 0.1, 150)).toBe(1150);
    // High baseline uses 10%: 2500 * 10% = 250 > 150 => allowance = 2750
    expect(computeRegressionAllowanceMs(2500, 0.1, 150)).toBe(2750);
    // First frame / input floor 250ms: 1800 * 10% = 180 < 250 => 2050; 4000 * 10% = 400 > 250 => 4400
    expect(computeRegressionAllowanceMs(1800, 0.1, 250)).toBe(2050);
    expect(computeRegressionAllowanceMs(4000, 0.1, 250)).toBe(4400);

    expect(evaluateRegressionCheck("startup_welcome_interactive_p95", 1149, 1000, 0.1, 150).passed).toBe(true);
    expect(evaluateRegressionCheck("startup_welcome_interactive_p95", 1151, 1000, 0.1, 150).passed).toBe(false);
    expect(evaluateRegressionCheck("create_first_frame_p95", 4400, 4000, 0.1, 250).passed).toBe(true);
    expect(evaluateRegressionCheck("create_first_frame_p95", 4401, 4000, 0.1, 250).passed).toBe(false);
    expect(evaluateRegressionCheck("create_first_frame_p95", -1, 0, 0.1, 250).passed).toBe(false);
    expect(evaluateRegressionCheck("create_first_frame_p95", 0, 0, 0.1, 250).deltaMs).toBe(0);
  });

  it("builds passing JSON + Markdown reports and fails gates on threshold breaches, zero-call violations, failed samples, or regressions", () => {
    const hwBackend = buildRenderBackendInfo({
      backend: "webgl2",
      renderer: "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
      vendor: "Apple",
    });
    const env = {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M3 Max",
      cpuCount: 16,
      electronVersion: "45.5.0",
      nodeVersion: "22.20.0",
      appVersion: "0.1.0",
      mode: "packaged" as const,
      executablePath: "/Applications/Press Make.app/Contents/MacOS/Press Make",
    };

    const baseline = buildNoviceJourneyReport({
      generatedAt: "2026-12-09T00:00:00.000Z",
      environment: env,
      osFileCacheState: "warm",
      renderBackend: hwBackend,
      startupSamples: makeStartupSamples(Array.from({ length: 20 }, (_, i) => 950 + i * 10)),
      createSamples: makeCreateSamples(20),
      warmEditSamples: makeWarmEditSamples(32, 22),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [
        { timestampMs: 120, phase: "boot", transport: "node_fetch", target: "https://api.github.com/releases/latest", blocked: true },
      ],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.thresholds).toEqual(DEFAULT_NOVICE_JOURNEY_THRESHOLDS);
    expect(baseline.softwareRenderingDetected).toBe(false);
    expect(baseline.outboundAudit.passed).toBe(true);
    expect(baseline.zeroCallAudit.passed).toBe(true);

    const md = formatNoviceJourneyMarkdown(baseline);
    expect(md).toContain("# Press Make Packaged Desktop Novice Journey Report");
    expect(md).toContain("**Overall Verdict**: PASS");
    expect(md).toContain("`puzzle-box`");
    expect(md).toContain("`brass-clock`");
    expect(md).toContain("Warm 2nd-Sentence Point-to-Edit -> Host ACK");
    expect(md).toContain("**Post-Submit External Requests**: 0");
    expect(md).toContain("**Boot Discovery Probes Blocked**: 1");

    // Candidate with software rendering sample segregated + baseline regression breach + warm latency breach + side call + failed sample
    const swBackend = buildRenderBackendInfo({ backend: "webgl2", renderer: "Google SwiftShader" });
    const failingCandidate = buildNoviceJourneyReport({
      generatedAt: "2026-12-09T01:00:00.000Z",
      environment: env,
      osFileCacheState: "mixed",
      renderBackend: hwBackend,
      startupSamples: [
        ...makeStartupSamples(Array.from({ length: 19 }, () => 1600)),
        { sampleIndex: 20, ok: false, processStartToWelcomeInteractiveMs: null, error: "timed out" },
      ],
      createSamples: [
        ...makeCreateSamples(19, { planningMs: 28, firstFrameMs: 4200, firstInputMs: 4600 }),
        ...makeCreateSamples(1, { planningMs: 15, software: true }),
      ],
      warmEditSamples: makeWarmEditSamples(30, 105),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [
        { timestampMs: 800, phase: "post_submit", transport: "node_net", target: "api.openai.com:443", blocked: true },
      ],
      zeroCallAudit: { builds: 1, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
      baselineReport: baseline,
    });

    expect(failingCandidate.ok).toBe(false);
    expect(failingCandidate.softwareRenderingDetected).toBe(true);
    expect(failingCandidate.createFlow.softwareSampleCount).toBe(1);
    expect(failingCandidate.createFlow.hardware.submitToPlanning.count).toBe(19);
    expect(failingCandidate.failedSamples.total).toBe(1);
    expect(failingCandidate.gates.find((g) => g.id === "zero_failed_samples")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "outbound_network_audit")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "zero_local_edit_side_calls")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "planning_p95")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "warm_point_edit_ack_p95")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "regression_startup_welcome_interactive_p95")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "regression_create_first_frame_p95")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "regression_create_first_input_p95")?.status).toBe("fail");
    expect(failingCandidate.gates.find((g) => g.id === "software_rendering_flagged")?.status).toBe("warn");

    const failMd = formatNoviceJourneyMarkdown(failingCandidate);
    expect(failMd).toContain("**Overall Verdict**: FAIL");
    expect(failMd).toContain("SOFTWARE RENDERING DETECTED");
    expect(failMd).toContain("## Hardware vs Software Rendering Breakdown");
    expect(failMd).toContain("## Baseline Regression Comparison");

    // Verify zeroCallAudit helper directly
    expect(summarizeZeroCallAudit({ builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 }).passed).toBe(true);
    expect(summarizeZeroCallAudit({ builds: 0, agentCalls: 1, remoteMediaCalls: 0, modelCalls: 0 }).passed).toBe(false);
    expect(swBackend.softwareRendering).toBe(true);
  });

  it("regresses like-for-like rendering samples and fails incomplete evidence without corrupting JSON or Markdown", () => {
    const hardware = buildRenderBackendInfo({ backend: "webgl2", renderer: "ANGLE (Apple)" });
    const unknown = buildRenderBackendInfo({ backend: "unknown" });
    const fixtures = {
      environment: { platform: "darwin", arch: "arm64", electronVersion: "45.5.0", nodeVersion: "22", mode: "packaged" as const },
      osFileCacheState: "unknown" as const,
      renderBackend: hardware,
      startupSamples: makeStartupSamples([0]),
      createSamples: makeCreateSamples(1),
      warmEditSamples: makeWarmEditSamples(30),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
    };
    const baseline = buildNoviceJourneyReport(fixtures);
    const mixed = buildNoviceJourneyReport({
      ...fixtures,
      baselineReport: baseline,
      startupSamples: [...fixtures.startupSamples, ...makeStartupSamples([9999], true)],
      createSamples: [...fixtures.createSamples, ...makeCreateSamples(1, { firstFrameMs: 9999, software: true })],
    });
    expect(mixed.ok).toBe(true);
    expect(mixed.baselineComparison).toHaveLength(3);
    expect(mixed.baselineComparison.every((check) => check.rendering === "hardware" && check.deltaMs === 0)).toBe(true);
    expect(mixed.startup.processStartToWelcomeInteractive.p95Ms).toBe(9999);

    const incomplete = buildNoviceJourneyReport({
      ...fixtures,
      baselineReport: baseline,
      startupSamples: [
        { ...fixtures.startupSamples[0]!, renderBackend: unknown },
        { ...fixtures.startupSamples[0]!, processStartToWelcomeInteractiveMs: Infinity, error: "bad | timing\n<script>" },
      ],
      createSamples: [{ ...fixtures.createSamples[0]!, submitToFirstEffectiveInputMs: null }],
      warmEditSamples: [...fixtures.warmEditSamples, { ...fixtures.warmEditSamples[0]!, submitToHostAckMs: NaN }],
      zeroCallAudit: { ...fixtures.zeroCallAudit, builds: -1, modelCalls: NaN },
      journeyError: "reopen failed",
    });
    expect(incomplete.ok).toBe(false);
    expect(incomplete.startup.unclassifiedSampleCount).toBe(1);
    expect(incomplete.failedSamples.total).toBe(3);
    expect(incomplete.createFlow.all.submitToPlanning.count).toBe(0);
    expect(incomplete.startup.hardware.count).toBe(0);
    expect(incomplete.baselineComparison.every((check) => check.candidateP95Ms === null && !check.passed)).toBe(true);
    expect(incomplete.zeroCallAudit).toMatchObject({ passed: false, builds: null, modelCalls: null });
    expect(JSON.parse(JSON.stringify(incomplete))).toEqual(incomplete);
    expect(formatNoviceJourneyMarkdown(incomplete)).toContain("bad \\| timing &lt;script&gt;");
    expect(formatNoviceJourneyMarkdown(incomplete)).toContain("reopen failed");
  });

  it("keeps default Clockwork reports free of harbor fields and supports opt-in --novice-harbor bucket with relative first-frame and zero-call gates", () => {
    const hwBackend = buildRenderBackendInfo({
      backend: "webgl2",
      renderer: "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
      vendor: "Apple",
    });
    const env = {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M3 Max",
      cpuCount: 16,
      electronVersion: "45.5.0",
      nodeVersion: "22.20.0",
      appVersion: "0.1.0",
      mode: "packaged" as const,
      executablePath: "/Applications/Press Make.app/Contents/MacOS/Press Make",
    };

    const makeHarborJourney = (): JourneyPresetVerification => {
      const digest = "c".repeat(64);
      return {
        presetId: "harbor-delivery",
        skeletonId: "harbor-post-pilot",
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        projectId: "proj-harbor",
        projectSessionId: "sess-harbor-1",
        workspaceDir: "/tmp/pm-harbor",
        v1Revision: 1,
        ledgerRevisionCount: 1,
        v1ArtifactDigestHex: digest,
        seed: 42,
        sceneId: "main",
        bridgeMode: "connected",
        frameReady: true,
        dualViewportMandatoryGatesPassed: true,
        playStartVerified: true,
        gearInputChangedState: true,
        buoysPassedVerified: true,
        deliveryVerified: true,
        pointEdits: [
          {
            kind: "color",
            prompt: "把这个改成蓝色",
            targetEntityId: "boat-hull",
            expectedValue: "#3b82f6",
            observedValue: "#3b82f6",
            operationId: "op-harbor-color-1",
            documentRevision: 1,
            hostAckConfirmed: true,
            pixelDeltaVerified: true,
            siblingUntouched: true,
            visibleFeedbackVerified: true,
            latencyMs: 26.2,
          },
          {
            kind: "camera_distance",
            prompt: "把镜头拉远一点",
            targetEntityId: "main-camera",
            expectedValue: 11,
            observedValue: 11,
            operationId: "op-harbor-cam-2",
            documentRevision: 2,
            hostAckConfirmed: true,
            pixelDeltaVerified: true,
            siblingUntouched: true,
            visibleFeedbackVerified: true,
            latencyMs: 22.8,
          },
        ],
        undoVerified: true,
        redoVerified: true,
        inGameRestartVerified: true,
        staleSelectionRejected: true,
        postSwitchLateAckRejected: true,
        reopenVerification: {
          relaunchedProcess: true,
          reopenedFromRecentProjects: true,
          previousProjectSessionId: "sess-harbor-1",
          reopenedProjectSessionId: "sess-harbor-2",
          newSessionIdConfirmed: true,
          previousV1DigestHex: digest,
          reopenedV1DigestHex: digest,
          sameV1Digest: true,
          ledgerRevisionCount: 1,
          draftReplayedAllAcked: true,
          activeRuntimeRevision: 4,
          lastStageAckRevision: 4,
          documentRevision: 4,
          editedPropsPreserved: true,
          renderedPixelsVerified: true,
          stillPlayableAfterReopen: true,
        },
        zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0, passed: true },
        passed: true,
        failures: [],
      };
    };

    const makeHarborCreateSamples = (count: number, opts?: { planningMs?: number; firstFrameMs?: number }): CreateFlowSampleRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        sampleIndex: i + 1,
        presetId: "harbor-delivery" as const,
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        ok: true,
        submitToPlanningMs: (opts?.planningMs ?? 6) + (i % 4),
        submitToHostSealedV1Ms: 2900 + i * 10,
        submitToFirstFrameMs: (opts?.firstFrameMs ?? 3500) + i * 10,
        submitToFirstEffectiveInputMs: 3800 + i * 10,
        renderBackend: hwBackend,
      }));

    const makeHarborWarmSamples = (count: number, baseMs = 24): WarmEditSampleRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        sampleIndex: i + 1,
        prompt: "把这个改成蓝色",
        entityId: "boat-hull",
        ok: true,
        submitToHostAckMs: baseMs + (i % 8),
        documentRevision: i + 1,
        operationId: `op-harbor-${i + 1}`,
        renderBackend: hwBackend,
      }));

    // 1. Default Clockwork-only report MUST NOT include harbor bucket or harbor gates
    const clockworkOnly = buildNoviceJourneyReport({
      generatedAt: "2026-12-09T02:00:00.000Z",
      environment: env,
      osFileCacheState: "warm",
      renderBackend: hwBackend,
      startupSamples: makeStartupSamples(Array.from({ length: 10 }, (_, i) => 900 + i * 10)),
      createSamples: makeCreateSamples(10, { firstFrameMs: 3200 }),
      warmEditSamples: makeWarmEditSamples(30, 20),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
    });
    expect(clockworkOnly.ok).toBe(true);
    expect(clockworkOnly.harbor).toBeUndefined();
    expect(clockworkOnly.gates.some((g) => g.id.includes("harbor"))).toBe(false);
    expect(formatNoviceJourneyMarkdown(clockworkOnly)).not.toContain("Harbor Post Pilot Bucket");
    const unrequestedHarbor = buildNoviceJourneyReport({
      generatedAt: clockworkOnly.generatedAt,
      environment: env,
      osFileCacheState: "warm",
      renderBackend: hwBackend,
      startupSamples: makeStartupSamples(Array.from({ length: 10 }, (_, i) => 900 + i * 10)),
      createSamples: makeCreateSamples(10, { firstFrameMs: 3200 }),
      warmEditSamples: makeWarmEditSamples(30, 20),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
      harborJourneyError: "Harbor was not selected",
      harborCreateSamples: makeHarborCreateSamples(10, { firstFrameMs: 3600 }),
    });
    expect(unrequestedHarbor).toEqual(clockworkOnly);

    // 2. Opt-in --novice-harbor passing report (Clockwork p95 = 3290ms -> allowed harbor <= 1.25*3290 + 1000 = 5112.5ms)
    const withHarbor = buildNoviceJourneyReport({
      generatedAt: "2026-12-09T02:10:00.000Z",
      environment: env,
      osFileCacheState: "warm",
      renderBackend: hwBackend,
      startupSamples: makeStartupSamples(Array.from({ length: 10 }, (_, i) => 900 + i * 10)),
      createSamples: makeCreateSamples(10, { firstFrameMs: 3200 }),
      warmEditSamples: makeWarmEditSamples(30, 20),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
      includeHarbor: true,
      harborCreateSamples: makeHarborCreateSamples(10, { firstFrameMs: 3600 }),
      harborWarmEditSamples: makeHarborWarmSamples(30, 22),
      harborJourneyVerification: makeHarborJourney(),
      harborZeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
    });
    expect(withHarbor.ok).toBe(true);
    expect(withHarbor.harbor).toBeDefined();
    expect(withHarbor.harbor!.relativeFirstFrameComparison).toHaveLength(1);
    expect(withHarbor.harbor!.relativeFirstFrameComparison[0]).toMatchObject({
      metric: "harbor_first_frame_vs_clockwork_p95",
      rendering: "hardware",
      passed: true,
    });
    expect(withHarbor.gates.find((g) => g.id === "e2e_harbor_preset")?.status).toBe("pass");
    expect(withHarbor.gates.find((g) => g.id === "harbor_first_frame_vs_clockwork")?.status).toBe("pass");
    expect(withHarbor.gates.find((g) => g.id === "harbor_warm_point_edit_ack_p95")?.status).toBe("pass");

    const harborMd = formatNoviceJourneyMarkdown(withHarbor);
    expect(harborMd).toContain("## Harbor Post Pilot Bucket (`--novice-harbor`)");
    expect(harborMd).toContain("`harbor-delivery`");
    expect(harborMd).toContain("camera_distance");
    expect(harborMd).toContain("buoysPassed=true, delivered=true");

    // 3. Failing opt-in Harbor bucket (first-frame > 1.25x + 1000ms, warm edit p95 > 100ms, missing reopen, side call, failed sample)
    const failingHarbor = buildNoviceJourneyReport({
      generatedAt: "2026-12-09T02:20:00.000Z",
      environment: env,
      osFileCacheState: "warm",
      renderBackend: hwBackend,
      startupSamples: makeStartupSamples(Array.from({ length: 10 }, (_, i) => 900 + i * 10)),
      createSamples: makeCreateSamples(10, { firstFrameMs: 3200 }),
      warmEditSamples: makeWarmEditSamples(30, 20),
      journeyVerifications: [makePassingJourney("puzzle-box"), makePassingJourney("brass-clock")],
      outboundAttempts: [],
      zeroCallAudit: { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 },
      includeHarbor: true,
      harborCreateSamples: [
        ...makeHarborCreateSamples(9, { planningMs: 29, firstFrameMs: 5600 }),
        {
          sampleIndex: 10,
          presetId: "harbor-delivery",
          prompt: "做个开小艇穿过浮标把信送到码头的游戏",
          ok: false,
          submitToPlanningMs: null,
          submitToHostSealedV1Ms: null,
          submitToFirstFrameMs: null,
          submitToFirstEffectiveInputMs: null,
          error: "harbor timeout",
        },
      ],
      harborWarmEditSamples: makeHarborWarmSamples(30, 112),
      harborJourneyVerification: { ...makeHarborJourney(), reopenVerification: null },
      harborZeroCallAudit: { builds: 0, agentCalls: 1, remoteMediaCalls: 0, modelCalls: 0 },
    });
    expect(failingHarbor.ok).toBe(false);
    expect(failingHarbor.gates.find((g) => g.id === "e2e_harbor_preset")?.status).toBe("fail");
    expect(failingHarbor.gates.find((g) => g.id === "harbor_zero_failed_samples")?.status).toBe("fail");
    expect(failingHarbor.gates.find((g) => g.id === "harbor_zero_local_edit_side_calls")?.status).toBe("fail");
    expect(failingHarbor.gates.find((g) => g.id === "harbor_planning_p95")?.status).toBe("fail");
    expect(failingHarbor.gates.find((g) => g.id === "harbor_warm_point_edit_ack_p95")?.status).toBe("fail");
    expect(failingHarbor.gates.find((g) => g.id === "harbor_first_frame_vs_clockwork")?.status).toBe("fail");
  });
});
