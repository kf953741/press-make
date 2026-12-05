import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  createElectronSharedVerificationTransport,
  ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION,
  type ElectronSharedVerificationPageLike,
} from "./electron-shared-verification.js";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  session: { fromPartition: () => ({}) },
}));

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeMinimalArtifact(root: string): Promise<BuiltArtifact> {
  const html = Buffer.from("<!doctype html><html><body>ok</body></html>", "utf8");
  await writeFile(path.join(root, "index.html"), html);
  const fileHash = sha256Hex(html);
  const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    servingProfile: "standard-static",
    entry: "index.html",
    totalBytes: html.byteLength,
    files: [
      {
        path: "index.html",
        bytes: html.byteLength,
        sha256Hex: fileHash,
        contentType: "text/html; charset=utf-8",
      },
    ],
  });
  return {
    artifactDigestHex,
    artifactDigestLabel,
    outDir: root,
    manifest: canonicalManifest,
    durationMs: 1,
    warnings: [],
  };
}

describe("createElectronSharedVerificationTransport", () => {
  it("runs dual-viewport milestones with idle baseline, bookmark restore, real key/touch dispatch, and egress enforcement without Playwright", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-verify-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

    const dispatchedKeys: string[] = [];
    const dispatchedTaps: Array<{ x: number; y: number }> = [];
    const visitedUrls: string[] = [];
    let closedCount = 0;

    const transport = createElectronSharedVerificationTransport({
      createPage: async ({ viewport, callbacks }) => {
        let tick = 0;
        let score = 0;
        let deterministicFrozen = false;
        let bookmarkRestored = false;

        const page: ElectronSharedVerificationPageLike = {
          async goto(url) {
            visitedUrls.push(`${viewport.id}:${url}`);
            // Verify the sealed artifact server is actually serving index.html over HTTP
            const res = await fetch(url);
            expect(res.status).toBe(200);
          },
          async evaluate<T>(expr: string): Promise<T> {
            if (expr.includes("typeof hook.isReady")) return true as T;
            if (expr.includes("beginDeterministicVerification")) {
              deterministicFrozen = true;
              return undefined as T;
            }
            if (expr.includes("restoreBookmark")) {
              bookmarkRestored = true;
              tick = 12;
              return undefined as T;
            }
            if (expr.includes("game.step(")) {
              const match = /let remaining = (\d+);/.exec(expr);
              const delta = match ? Number(match[1]) : 0;
              tick += delta;
              return true as T;
            }
            if (expr.includes("document.querySelector")) {
              return { visible: true, x: 195, y: 700 } as T;
            }
            return {
              tick,
              elapsedSec: tick / 60,
              phase: "playing",
              metrics: {
                score,
                deterministicFrozen,
                bookmarkRestored,
                viewportId: viewport.id,
              },
              events: score > 0 ? [{ kind: "scored", tick }] : [],
            } as T;
          },
          async dispatchKey(key) {
            dispatchedKeys.push(key);
            score += 25;
          },
          async dispatchMouseClick() {
            score += 10;
          },
          async dispatchTouchTap(x, y) {
            dispatchedTaps.push({ x, y });
            score += 25;
          },
          async close() {
            closedCount += 1;
          },
        };

        // Ensure callback plumbing works cleanly without spurious errors on valid runs
        expect(typeof callbacks.onOfflineBlocked).toBe("function");
        return page;
      },
    });

    expect(transport.driverKind).toBe("browser_electron");
    expect(transport.driverVersion).toBe(ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION);

    const env = await transport.resolveEnvironmentProfile({ requiresWebGL: false });
    expect(env.driverKind).toBe("browser_electron");
    expect(env.isRealTargetDevice).toBe(false);
    expect(env.deviceClass).toBe("desktop_viewport_emulation");
    expect(env.viewport).toBe("desktop_and_mobile");

    const observations = await transport.runMilestones({
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 42,
      bookmarksByMilestone: {
        core_action: { bookmarkId: "bm-start", tick: 12 },
      },
      suite: {
        schemaVersion: 1,
        suiteId: "electron-unit-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-1",
        milestones: [
          {
            milestone: "core_action",
            label: "Core action",
            applicable: true,
            bookmarkId: "bm-start",
            entityIds: [],
            requirementIds: ["REQ-1"],
            actionTrace: {
              schemaVersion: 1,
              seed: 42,
              fixedDt: 1 / 60,
              totalTicks: 20,
              events: [{ tick: 18, actionId: "act", value: 1, sourceDevice: "keyboard" }],
            },
            assertions: [
              {
                assertionId: "score_changed",
                milestone: "core_action",
                label: "Score diverged from idle",
                metricPath: "metrics.score",
                operator: "changed_from_idle",
                severity: "requirement",
              },
            ],
          },
        ],
      },
      milestones: [
        {
          milestone: "core_action",
          label: "Core action",
          applicable: true,
          bookmarkId: "bm-start",
          entityIds: [],
          requirementIds: ["REQ-1"],
          actionTrace: {
            schemaVersion: 1,
            seed: 42,
            fixedDt: 1 / 60,
            totalTicks: 20,
            events: [{ tick: 18, actionId: "act", value: 1, sourceDevice: "keyboard" }],
          },
          assertions: [
            {
              assertionId: "score_changed",
              milestone: "core_action",
              label: "Score diverged from idle",
              metricPath: "metrics.score",
              operator: "changed_from_idle",
              severity: "requirement",
            },
          ],
        },
      ],
    });

    expect(observations).toHaveLength(1);
    const obs = observations[0]!;
    expect(obs.driverKind).toBe("browser_electron");
    expect(obs.tick).toBe(32);
    expect(obs.idleMetrics).toMatchObject({ score: 0 });
    expect(obs.metrics).toMatchObject({
      score: 25,
      deterministicFrozen: true,
      bookmarkRestored: true,
      mobileViewportVerified: true,
      mobileTick: 32,
      viewportsVerified: 2,
    });
    expect(obs.mobileObservation?.driverKind).toBe("browser_electron");
    expect(obs.mobileObservation?.metrics).toMatchObject({ score: 25, viewportId: "mobile" });
    expect(obs.mobileObservation?.idleMetrics).toMatchObject({ score: 0 });
    expect(dispatchedKeys).toEqual(["Space"]);
    expect(dispatchedTaps).toEqual([{ x: 195, y: 700 }]);
    // 2 passes (idle + active) x 2 viewports = 4 isolated pages opened & closed
    expect(visitedUrls).toHaveLength(4);
    expect(closedCount).toBe(4);
  });

  it("propagates offline egress blocks and aborts cleanly", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-egress-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

    const transport = createElectronSharedVerificationTransport({
      createPage: async ({ callbacks }) => ({
        async goto() {
          callbacks.onOfflineBlocked("blocked external request: https://evil.example/leak");
        },
        async evaluate<T>(expr: string): Promise<T> {
          if (expr.includes("typeof hook.isReady")) return true as T;
          if (expr.includes("game.step(")) return true as T;
          return { tick: 5, elapsedSec: 0.1, metrics: { ok: true }, events: [] } as T;
        },
        async dispatchKey() {},
        async dispatchMouseClick() {},
        async dispatchTouchTap() {},
        async close() {},
      }),
    });

    const [obs] = await transport.runMilestones({
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 1,
      suite: {
        schemaVersion: 1,
        suiteId: "egress-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-1",
        milestones: [
          {
            milestone: "first_impression",
            label: "Boot",
            applicable: true,
            entityIds: [],
            requirementIds: [],
            actionTrace: { schemaVersion: 1, seed: 1, fixedDt: 1 / 60, totalTicks: 5, events: [] },
            assertions: [],
          },
        ],
      },
      milestones: [
        {
          milestone: "first_impression",
          label: "Boot",
          applicable: true,
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 1, fixedDt: 1 / 60, totalTicks: 5, events: [] },
          assertions: [],
        },
      ],
    });
    expect(obs?.offlineBlocked).toBe(true);
    expect(obs?.consoleErrors?.some((e) => e.includes("blocked external request"))).toBe(true);

    const ac = new AbortController();
    ac.abort();
    await expect(transport.resolveEnvironmentProfile({ requiresWebGL: false }, ac.signal)).rejects.toThrow();
  });
});
