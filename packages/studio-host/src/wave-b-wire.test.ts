import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import type { CodingSession, PlaytestEvidence } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  InMemorySecretStore,
  StudioHost,
  makeInitialEmptySessionSnapshot,
  type SequencedStudioEvent,
} from "./index.js";

async function makeFakePlaytest(
  calls: Array<{ fastSmoke: boolean | undefined; digest: string }>,
  opts?: { fastSmokeWidth: number | undefined },
): Promise<PlaytestExecutor> {
  return {
    suiteVersion: "1.0.0",
    async run(params): Promise<PlaytestEvidence> {
      calls.push({ fastSmoke: params.fastSmoke, digest: params.artifact.artifactDigestHex });
      const framesDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(framesDir, { recursive: true });
      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(tracePath, JSON.stringify({ seed: params.seed, fastSmoke: Boolean(params.fastSmoke) }), "utf8");
      const vp0 = params.profile.viewports[0]!;
      if (params.fastSmoke) {
        const absoluteFrame = path.join(framesDir, `01-${vp0.id}-smoke.png`);
        const framePath = path.relative(params.evidenceBaseDir!, absoluteFrame).split(path.sep).join("/");
        const width = opts?.fastSmokeWidth ?? vp0.width;
        const png = encodePngRgba({ width, height: vp0.height, rgba: Buffer.alloc(width * vp0.height * 4, 255) });
        await writeFile(absoluteFrame, png);
        return {
          evidenceId: `ev-smoke-${calls.length}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: true,
          verificationLevel: "boot_smoke_only",
          verificationTrack: "fast_tweak",
          needsFullShipCheck: true,
          promotable: true,
          environments: [
            {
              browserName: "chromium",
              browserVersion: "130",
              gpuBackend: "canvas2d",
              renderMode: "software" as const,
              webgl2Available: true,
              viewportId: vp0.id,
              viewportWidth: vp0.width,
              viewportHeight: vp0.height,
            },
          ],
          assertions: [
            { id: "boot_no_errors", viewportId: vp0.id, name: "Smoke boot", mandatory: true, passed: true, screenshotPath: framePath },
            { id: "fast_smoke_render", viewportId: vp0.id, name: "Non blank", mandatory: true, passed: true, screenshotPath: framePath, screenshotSha256Hex: sha256Hex(png) },
          ],
          contactSheetPaths: [framePath],
          tracePath,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 42,
          createdAt: new Date().toISOString(),
        };
      }
      const frames: string[] = [];
      const environments = [];
      const assertions = [];
      for (const vp of params.profile.viewports) {
        const framePath = path.join(framesDir, `01-${vp.id}-action.png`);
        await writeFile(framePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), "utf8");
        frames.push(framePath);
        environments.push({
          browserName: "chromium",
          browserVersion: "130",
          gpuBackend: "canvas2d",
          renderMode: "software" as const,
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        });
        for (const id of params.profile.mandatoryAssertions) {
          assertions.push({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: framePath,
          });
        }
      }
      return {
        evidenceId: `ev-full-${calls.length}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        needsFullShipCheck: false,
        promotable: true,
        environments,
        assertions,
        contactSheetPaths: frames,
        tracePath,
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 120,
        createdAt: new Date().toISOString(),
      };
    },
  };
}

describe("Wave B StudioHost wiring — Dual-Track, Share Summary, Godot Plugin Registry & Onboarding", () => {
  it("keeps v1 when a promotable fast smoke returns a clipped PNG and commits v2 after a correctly sized capture", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-tune-frame-"));
    const capture: { fastSmokeWidth: number | undefined } = { fastSmokeWidth: 1024 };
    const host = new StudioHost({
      playtest: await makeFakePlaytest([], capture),
      secretStore: new InMemorySecretStore(),
    });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "cove"),
        name: "Window Size Regression",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
      const baseline = await host.getProjectState();
      const submit = () => host.submitTuningSave({
        ...ids, expectedRevision: 1, expectedCasVersion: baseline.pointers.casVersion,
        tuningPatch: { runSpeed: 310, jumpVelocity: 560 },
      });
      const events: SequencedStudioEvent["event"][] = [];
      const unsubscribe = host.subscribe(({ event }) => events.push(event));
      try {
        const failed = await submit();
        expect(events.filter((event) => event.type === "playtest_finished" || event.type === "turn_failed"))
          .toMatchObject([
            { type: "playtest_finished", promotable: true },
            { type: "turn_failed", code: "PROMOTION_GATE_FAILED" },
          ]);
        expect(failed).toMatchObject({ committed: false, keptRevision: 1, errorCode: "PROMOTION_GATE_FAILED" });
        expect(failed.errorMessage).toContain("PNG dimensions 1024x720 do not match 1280x720");
        const afterFailure = await host.getProjectState();
        expect(afterFailure.pointers).toMatchObject({ previewRev: 1, casVersion: baseline.pointers.casVersion });
        expect(afterFailure.revisions.map((revision) => revision.revision)).toEqual([1]);

        capture.fastSmokeWidth = undefined;
        expect(await submit()).toMatchObject({ committed: true, revision: { revision: 2 }, verificationTrack: "fast_tweak" });
      } finally {
        unsubscribe();
      }
    } finally {
      await host.closeProject();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("forwards verificationTrack, upgrades fast-track revisions via runFullShipVerification, and builds share readiness summaries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-waveb-host-"));
    const playtestCalls: Array<{ fastSmoke: boolean | undefined; digest: string }> = [];
    const secretStore = new InMemorySecretStore();
    await secretStore.setSecret("deploy:cloudflare-pages", JSON.stringify({ secret: "tok-cf" }));

    const codingSessionFactory = (): CodingSession => {
      let snap = makeInitialEmptySessionSnapshot();
      return {
        adapterKind: "mock",
        async run(req) {
          const cfgPath = path.join(req.workspaceDir, "src", "config.json");
          const raw = JSON.parse(await readFile(cfgPath, "utf8")) as {
            specs?: Array<{ key: string; step?: number }>;
            values: Record<string, number | boolean>;
          };
          const firstNumericKey = Object.keys(raw.values).find((k) => typeof raw.values[k] === "number");
          if (firstNumericKey) {
            const step = raw.specs?.find((s) => s.key === firstNumericKey)?.step ?? 1;
            raw.values[firstNumericKey] = Number(raw.values[firstNumericKey]) + step;
            await writeFile(cfgPath, JSON.stringify(raw, null, 2), "utf8");
          }
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Tweaked parameter",
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0,
            provider: "mock",
            modelId: "mock",
            snapshot: snap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() { return snap; },
        async restore(next) { snap = next; },
      };
    };

    const host = new StudioHost({
      playtest: await makeFakePlaytest(playtestCalls),
      secretStore,
      codingSessionFactory,
    });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "proj-dual"),
        name: "Dual Track Demo",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };

      const draftShare = await host.getShareSummary(ids);
      expect(draftShare.revision).toBeNull();
      expect(draftShare.readiness.readyForInstantShare).toBe(false);
      expect(draftShare.readiness.status).toBe("unverified");

      const v1 = await host.ensureV1Bootstrapped(ids);
      expect(v1?.committed).toBe(true);
      expect(playtestCalls.at(-1)?.fastSmoke).toBe(false);

      const v1Share = await host.getShareSummary(ids);
      expect(v1Share.revision).toBe(1);
      expect(v1Share.readiness.readyForInstantShare).toBe(true);
      expect(v1Share.readiness.recommendsFullShipCheck).toBe(false);
      expect(v1Share.readiness.status).toBe("gameplay_verified");
      expect(v1Share.options.oneClickCloudReady).toBe(true);
      expect(v1Share.options.configuredProviders).toEqual(["cloudflare-pages"]);
      expect(v1Share.options.primary.map((o) => o.id)).toEqual(["cloud-link", "lan-qr", "single-html"]);
      expect(v1Share.options.primary[0]?.labelZh).toBeTruthy();

      const afterV1 = await host.getProjectState();
      const fastTurn = await host.submitAgentTurn({
        ...ids,
        prompt: "把移动速度微调快一点",
        expectedRevision: afterV1.pointers.previewRev!,
        expectedCasVersion: afterV1.pointers.casVersion,
        verificationTrack: "fast_tweak",
      });
      expect(fastTurn.committed).toBe(true);
      expect(fastTurn.verificationTrack).toBe("fast_tweak");
      expect(fastTurn.needsFullShipCheck).toBe(true);
      expect(playtestCalls.at(-1)?.fastSmoke).toBe(true);

      const fastShare = await host.getShareSummary({
        ...ids,
        deployedUrl: "https://demo.pages.dev/play",
      });
      expect(fastShare.revision).toBe(2);
      expect(fastShare.readiness.readyForInstantShare).toBe(true);
      expect(fastShare.readiness.recommendsFullShipCheck).toBe(true);
      expect(fastShare.readiness.status).toBe("boot_smoke_only");
      expect(fastShare.latestPublishedLink?.normalizedUrl).toBe("https://demo.pages.dev/play");
      expect(fastShare.latestPublishedLink?.verifiedLive).toBe(false);
      expect(fastShare.latestPublishedLink?.verified).toBe(false);
      expect(fastShare.latestPublishedLink?.publishedAt).toBeUndefined();
      expect(fastShare.latestPublishedLink?.deploymentId).toBeUndefined();
      expect(fastShare.latestPublishedLink?.qrPayload.svg).toContain("<svg");

      const events: string[] = [];
      const unsub = host.subscribe((ev) => events.push(ev.event.type));
      const shipCheck = await host.runFullShipVerification(ids);
      unsub();
      expect(shipCheck.ok).toBe(true);
      expect(shipCheck.revision).toBe(2);
      expect(shipCheck.verificationLevel).toBe("gameplay_verified");
      expect(shipCheck.needsFullShipCheck).toBe(false);
      expect(playtestCalls.at(-1)?.fastSmoke).toBe(false);
      expect(events).toContain("project_state_changed");

      const callsBeforeSkip = playtestCalls.length;
      const skipped = await host.runFullShipVerification({ ...ids, skipIfAlreadyVerified: true });
      expect(skipped.ok).toBe(true);
      expect(skipped.alreadyFullVerified).toBe(true);
      expect(playtestCalls.length).toBe(callsBeforeSkip);

      const verifiedShare = await host.getShareSummary(ids);
      expect(verifiedShare.readiness.recommendsFullShipCheck).toBe(false);
      expect(verifiedShare.readiness.status).toBe("gameplay_verified");
      expect(verifiedShare.latestPublishedLink).toBeUndefined();

      // Persisted verified deployment receipt surfaces exact publishedAt & verified=true,
      // and an arbitrary caller-supplied deployedUrl CANNOT forge verification or overwrite it!
      const v2Record = (await host.getProjectState()).revisions.find((r) => r.revision === 2)!;
      await writeFile(
        path.join(created.workspaceDir, ".pressmake", "deploy-receipts.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            receipts: [
              {
                revision: 2,
                artifactDigestHex: v2Record.artifactDigestHex,
                provider: "cloudflare-pages",
                liveUrl: "https://real-release.pages.dev/",
                verifiedLive: true,
                publishedAt: "2026-12-04T10:15:00.000Z",
                deploymentId: "cf-dep-999",
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
      const persistedShare = await host.getShareSummary(ids);
      expect(persistedShare.latestPublishedLink).toMatchObject({
        normalizedUrl: "https://real-release.pages.dev",
        verifiedLive: true,
        verified: true,
        publishedAt: "2026-12-04T10:15:00.000Z",
        deploymentId: "cf-dep-999",
      });
      const spoofedShare = await host.getShareSummary({
        ...ids,
        deployedUrl: "https://attacker.example/fake",
      });
      expect(spoofedShare.latestPublishedLink).toMatchObject({
        normalizedUrl: "https://real-release.pages.dev",
        verifiedLive: true,
        verified: true,
        publishedAt: "2026-12-04T10:15:00.000Z",
        deploymentId: "cf-dep-999",
      });
    } finally {
      await host.closeProject().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  it("manages Godot 4 optional plugin registry, auto-enables on existing Godot project open, and reports onboarding capabilities", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-waveb-plugins-"));
    const secretStore = new InMemorySecretStore();
    await secretStore.setSecret("deploy:github-pages", JSON.stringify({ secret: "ghp-123" }));
    const host = new StudioHost({
      playtest: await makeFakePlaytest([]),
      secretStore,
    });
    try {
      expect(host.getEnginePlugins().enabledPlugins).toEqual([]);
      expect(host.getEnginePlugins().plugins.find((p) => p.id === "godot-4")?.enabled).toBe(false);
      expect((await host.getHostStatus()).enginePlugins.enabledPlugins).toEqual([]);

      const enabled = host.setEnginePluginEnabled({ pluginId: "godot-4", enabled: true });
      expect(enabled.enabledPlugins).toEqual(["godot-4"]);
      const disabled = host.setEnginePluginEnabled({ pluginId: "godot-4", enabled: false });
      expect(disabled.enabledPlugins).toEqual([]);
      expect(() => host.setEnginePluginEnabled({ pluginId: "nonexistent", enabled: true })).toThrow(/Unknown engine plugin/);

      const caps = await host.getOnboardingCapabilities({
        env: { PRESSMAKE_MANAGED_GATEWAY_URL: "https://gateway.pressmake.example/v1" },
      });
      expect(caps.aiReady).toBe(true);
      expect(caps.recommendedEngine).toBe("managed-cloud");
      expect(caps.managedCloudConfigured).toBe(true);
      expect(caps.threeDAssetPipeline.needsSetup).toBe(false);
      expect(caps.optionalPlugins.godotEnabled).toBe(false);
      expect(caps.shareHosting.configuredProviders).toEqual(["github-pages"]);

      // Creating & reopening a Godot 4 project auto-enables the optional godot-4 plugin
      const godotDir = path.join(root, "godot-existing");
      const created = await host.createProject({
        targetDir: godotDir,
        name: "Godot Existing",
        engineId: "godot-4",
        autoBootstrapV1: false,
      });
      expect(created.project.engineId).toBe("godot-4");
      expect(host.getEnginePlugins().enabledPlugins).toEqual(["godot-4"]);
      await host.closeProject();

      // Fresh host with default disabled godot-4 auto-enables on openProject
      const host2 = new StudioHost({ playtest: await makeFakePlaytest([]), secretStore });
      expect(host2.getEnginePlugins().enabledPlugins).toEqual([]);
      await host2.openProject({ projectDir: godotDir, autoBootstrapV1: false });
      expect(host2.getEnginePlugins().enabledPlugins).toEqual(["godot-4"]);
      await host2.closeProject();
    } finally {
      await host.closeProject().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  it("holds an exclusive maintenance lease during runFullShipVerification, blocks concurrent GC/turns, and supports turnToken cancellation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-waveb-shiplock-"));
    const basePlaytest = await makeFakePlaytest([]);
    let blockShipCheck = false;
    let markShipStarted!: () => void;
    const shipStarted = new Promise<void>((resolve) => {
      markShipStarted = resolve;
    });
    let observedShipAborted = false;

    const controlledPlaytest: PlaytestExecutor = {
      suiteVersion: basePlaytest.suiteVersion,
      async run(params) {
        if (blockShipCheck && !params.fastSmoke) {
          markShipStarted();
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              observedShipAborted = true;
              const err = new Error("Ship check aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (params.signal?.aborted) {
              onAbort();
              return;
            }
            params.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return basePlaytest.run(params);
      },
    };

    const host = new StudioHost({
      playtest: controlledPlaytest,
      secretStore: new InMemorySecretStore(),
    });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "proj-ship-lease"),
        name: "Ship Lease Demo",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const ids = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);

      blockShipCheck = true;
      const shipPromise = host.runFullShipVerification({ ...ids, turnToken: "ship-tok-1" });
      await shipStarted;

      // Concurrent GC, second ship check, and tuning write are all blocked while ship lease is held
      await expect(host.pruneProjectCache(ids)).rejects.toThrow(/running|busy/i);
      await expect(host.runFullShipVerification({ ...ids, turnToken: "ship-tok-2" })).rejects.toThrow(
        /busy|active operation/i,
      );
      const stateDuringShip = await host.getProjectState();
      await expect(
        host.submitTuningSave({
          ...ids,
          expectedRevision: stateDuringShip.pointers.previewRev!,
          expectedCasVersion: stateDuringShip.pointers.casVersion,
          tuningPatch: { speed: 10 },
        }),
      ).rejects.toThrow(/already in progress|busy/i);

      // Mismatched turnToken does NOT cancel the running ship check
      expect(await host.cancelActiveTurn({ ...ids, turnToken: "unrelated-tok" })).toEqual({
        outcome: "no_active_turn",
      });
      expect(observedShipAborted).toBe(false);

      // Matching turnToken cleanly aborts the in-flight ship check and releases its maintenance lease
      const cancelRes = await host.cancelActiveTurn({ ...ids, turnToken: "ship-tok-1" });
      expect(cancelRes).toEqual({ outcome: "cancelled" });
      expect(observedShipAborted).toBe(true);
      await expect(shipPromise).rejects.toThrow(/abort/i);

      // Lease is cleanly released: subsequent GC and ship verification succeed
      blockShipCheck = false;
      const gcAfterCancel = await host.pruneProjectCache(ids);
      expect(gcAfterCancel).toBeTruthy();
      const rerun = await host.runFullShipVerification({ ...ids, turnToken: "ship-tok-3" });
      expect(rerun.ok).toBe(true);
      expect(rerun.verificationLevel).toBe("gameplay_verified");
    } finally {
      await host.closeProject().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });
});
