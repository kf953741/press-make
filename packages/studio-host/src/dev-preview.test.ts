import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BuiltArtifact, type EngineAdapter, type PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { LocalCasStore, LocalLedger, SandboxViolationError } from "@pressmake/core";
import { DraftPreviewManager } from "./dev-preview.js";
import { STUDIO_TEMPLATE_CATALOG } from "./engine-catalog.js";
import { deriveProjectPreviewPort } from "./host/project-helpers.js";
import { StudioHost } from "./host.js";
import { createStudioEngineAdapter } from "./project-lifecycle.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const BASE_CONFIG = {
  schemaVersion: 1 as const,
  specs: [
    {
      key: "cruiseSpeed",
      label: "Cruise Speed",
      type: "number" as const,
      unit: "px/s",
      min: 150,
      max: 350,
      step: 10,
      defaultValue: 230,
      category: "feel" as const,
    },
    {
      key: "reducedMotion",
      label: "Reduced Motion",
      type: "boolean" as const,
      defaultValue: false,
      category: "accessibility" as const,
    },
  ],
  values: {
    cruiseSpeed: 230,
    reducedMotion: false,
  },
};

function createDraftTestEngine(opts?: {
  onBuildStart?: () => Promise<void>;
  warnings?: string[];
}): EngineAdapter {
  return {
    id: "phaser-2d",
    displayName: "Phaser 2D Test",
    async scaffold(dir) {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "src", "main.ts"), "export const label = 'baseline-v1';\n", "utf8");
      await writeFile(path.join(dir, "src", "config.json"), JSON.stringify(BASE_CONFIG, null, 2), "utf8");
    },
    async validate(dir) {
      const code = await readFile(path.join(dir, "src", "main.ts"), "utf8");
      if (code.includes("SYNTAX_BROKEN")) {
        return {
          ok: false,
          issues: [{ severity: "error", code: "SYNTAX", message: "Broken draft syntax" }],
          durationMs: 1,
        };
      }
      return {
        ok: true,
        issues: [{ severity: "warning", code: "DRAFT_WARN", message: "Draft advisory" }],
        durationMs: 1,
      };
    },
    async build(stagingDir, outDir): Promise<BuiltArtifact> {
      if (opts?.onBuildStart) {
        await opts.onBuildStart();
      }
      const code = await readFile(path.join(stagingDir, "src", "main.ts"), "utf8");
      const cfg = JSON.parse(await readFile(path.join(stagingDir, "src", "config.json"), "utf8")) as {
        values: { cruiseSpeed: number; reducedMotion: boolean };
      };
      const html = `<!doctype html><html><head><title>Draft</title></head><body><pre data-speed="${cfg.values.cruiseSpeed}" data-reduced="${String(cfg.values.reducedMotion)}">${code}</pre></body></html>`;
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), html, "utf8");
      const bytes = Buffer.byteLength(html, "utf8");
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes,
            sha256Hex: sha256Hex(html),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: bytes,
      });
      return {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir,
        durationMs: 4,
        warnings: opts?.warnings ?? ["engine-warn"],
      };
    },
    playtestProfile(): PlaytestProfile {
      return {
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        bootTimeoutMs: 5000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        mandatoryAssertions: ["boot"],
        defaultSeed: 77,
        defaultSceneId: "garden-glade",
      };
    },
    skillsDir() {
      return "/tmp/skills";
    },
  };
}

async function listDirSafe(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}

describe("DraftPreviewManager", () => {
  const tempRoots: string[] = [];
  const managers: DraftPreviewManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stop();
    }
    while (tempRoots.length > 0) {
      await rm(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  async function setupFixture(engineOpts?: Parameters<typeof createDraftTestEngine>[0]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-dev-preview-"));
    tempRoots.push(root);
    const workspaceDir = path.join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const engine = createDraftTestEngine(engineOpts);
    await engine.scaffold(workspaceDir, "sunlit-cove", "Draft Test");

    const store = new LocalCasStore(path.join(root, ".pressmake", "cas"));
    await store.init();
    const { sourceRev: baseSourceRev } = await store.snapshotSource(workspaceDir);

    const ledger = new LocalLedger(path.join(root, ".pressmake", "ledger.sqlite"));
    ledger.createProject({
      projectId: "proj-draft",
      name: "Draft Test",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });

    return { root, workspaceDir, store, ledger, engine, baseSourceRev };
  }

  it("builds and serves isolated edits drafts without mutating live workspace, CAS, or SQLite ledger", async () => {
    const { workspaceDir, store, ledger, engine, baseSourceRev } = await setupFixture();
    const manager = new DraftPreviewManager();
    managers.push(manager);

    try {
      const liveMainBefore = await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8");
      const sourcesBefore = await listDirSafe(store.sourcesDir);
      const artifactsBefore = await listDirSafe(store.artifactsDir);
      const evidenceBefore = await listDirSafe(store.evidenceDir);
      const pointersBefore = ledger.getProject("proj-draft")!.pointers;
      const revisionsBefore = ledger.listRevisions("proj-draft");

      const res = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-1",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'fast-draft-edit';\n" }],
      });

      expect(res.superseded).toBeUndefined();
      if (res.superseded) throw new Error("Expected active draft");

      expect(res.isDraft).toBe(true);
      expect(res.draftId).toMatch(/^draft-1-/);
      expect(res.draftGeneration).toBe(1);
      expect(res.baseRevision).toBe(1);
      expect(res.baseSourceRev).toBe(baseSourceRev);
      expect(res.projectSessionId).toBe("sess-1");
      expect(res.seed).toBe(77);
      expect(res.sceneId).toBe("garden-glade");
      expect(res.bridgeNonce.length).toBeGreaterThanOrEqual(32);
      expect(res.artifactDigestHex).toMatch(/^[0-9a-f]{64}$/);
      expect(res.artifactDigestLabel.length).toBeGreaterThan(20);
      expect(res.buildDurationMs).toBeGreaterThanOrEqual(0);
      expect(res.warnings).toEqual(["DRAFT_WARN: Draft advisory", "engine-warn"]);
      expect(res.origin).toBe(new URL(res.baseUrl).origin);

      const htmlRes = await fetch(`${res.baseUrl}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-security-policy")).toContain("frame-ancestors pressmake://workbench");
      const html = await htmlRes.text();
      expect(html).toContain("fast-draft-edit");
      expect(html).toContain("__pm_preview_guard.js");

      const nonceRes = await fetch(`${res.baseUrl}/__pm_bridge_nonce`);
      expect(nonceRes.status).toBe(200);
      const noncePayload = (await nonceRes.json()) as { nonce: string; parentOrigin: string };
      expect(noncePayload.nonce).toBe(res.bridgeNonce);
      expect(noncePayload.parentOrigin).toBe("pressmake://workbench");

      // Live workspace, CAS, and SQLite ledger MUST be completely untouched!
      expect(await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8")).toBe(liveMainBefore);
      expect(await listDirSafe(store.sourcesDir)).toEqual(sourcesBefore);
      expect(await listDirSafe(store.artifactsDir)).toEqual(artifactsBefore);
      expect(await listDirSafe(store.evidenceDir)).toEqual(evidenceBefore);
      expect(ledger.getProject("proj-draft")!.pointers).toEqual(pointersBefore);
      expect(ledger.listRevisions("proj-draft")).toEqual(revisionsBefore);

      // Stopping shuts down the server and leaves zero temp staging directories.
      await manager.stop();
      expect(manager.getActiveDraft()).toBeNull();
      await expect(fetch(`${res.baseUrl}/`)).rejects.toThrow();
      expect(await listDirSafe(store.stagingDir)).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("builds strictly validated tuningPatch drafts and rejects invalid tuning patches or escaping edit paths", async () => {
    const { workspaceDir, store, ledger, engine, baseSourceRev } = await setupFixture();
    const manager = new DraftPreviewManager();
    managers.push(manager);

    try {
      const liveConfigBefore = await readFile(path.join(workspaceDir, "src", "config.json"), "utf8");
      const tuned = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-tune",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "http://127.0.0.1:4173",
        seed: 99,
        sceneId: "custom-scene",
        tuningPatch: { cruiseSpeed: 310, reducedMotion: true },
      });

      expect(tuned.superseded).toBeUndefined();
      if (tuned.superseded) throw new Error("Expected tuned draft");
      expect(tuned.seed).toBe(99);
      expect(tuned.sceneId).toBe("custom-scene");

      const html = await (await fetch(`${tuned.baseUrl}/`)).text();
      expect(html).toContain('data-speed="310"');
      expect(html).toContain('data-reduced="true"');

      // Live workspace src/config.json MUST remain unchanged.
      expect(await readFile(path.join(workspaceDir, "src", "config.json"), "utf8")).toBe(liveConfigBefore);
      expect(await listDirSafe(store.artifactsDir)).toEqual([]);

      // Invalid tuning patches (undeclared key, out of range, off step grid, wrong type) MUST be rejected
      await expect(
        manager.buildAndStartDraftPreview({
          projectId: "proj-draft",
          projectSessionId: "sess-tune",
          baseRevision: 1,
          baseSourceRev,
          store,
          engine,
          profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
          frameAncestorsOrigin: "http://127.0.0.1:4173",
          tuningPatch: { unknownParam: 5 },
        }),
      ).rejects.toThrow(/Undeclared tuning key/i);

      await expect(
        manager.buildAndStartDraftPreview({
          projectId: "proj-draft",
          projectSessionId: "sess-tune",
          baseRevision: 1,
          baseSourceRev,
          store,
          engine,
          profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
          frameAncestorsOrigin: "http://127.0.0.1:4173",
          tuningPatch: { cruiseSpeed: 999 },
        }),
      ).rejects.toThrow(/outside \[150, 350\]/i);

      await expect(
        manager.buildAndStartDraftPreview({
          projectId: "proj-draft",
          projectSessionId: "sess-tune",
          baseRevision: 1,
          baseSourceRev,
          store,
          engine,
          profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
          frameAncestorsOrigin: "http://127.0.0.1:4173",
          tuningPatch: { cruiseSpeed: 233 },
        }),
      ).rejects.toThrow(/step grid/i);

      await expect(
        manager.buildAndStartDraftPreview({
          projectId: "proj-draft",
          projectSessionId: "sess-tune",
          baseRevision: 1,
          baseSourceRev,
          store,
          engine,
          profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
          frameAncestorsOrigin: "http://127.0.0.1:4173",
          edits: [{ path: "../escape.ts", content: "bad" }],
        }),
      ).rejects.toThrow(SandboxViolationError);

      // Staging directory MUST be clean after rejected builds.
      expect(await listDirSafe(store.stagingDir)).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it.each(STUDIO_TEMPLATE_CATALOG)("uses the real $skeletonId draft scenario defaults", async template => {
    const { store, ledger, engine, baseSourceRev } = await setupFixture();
    const manager = new DraftPreviewManager();
    managers.push(manager);
    try {
      const profile = createStudioEngineAdapter(template.engineId).playtestProfile({
        projectId: "proj-draft",
        name: template.name,
        engineId: template.engineId,
        skeletonId: template.skeletonId,
        servingProfile: "standard-static",
        createdAt: new Date().toISOString(),
      });
      const draft = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft", projectSessionId: "sess-templates", baseRevision: null,
        baseSourceRev, store, engine, profile, frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(draft).toMatchObject({ seed: 42, sceneId: template.defaultSceneId });
    } finally {
      ledger.close();
    }
  });

  it("serves v0 from the sealed baseline, survives another host's prune and aborts before publishing on stop or close", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-draft-host-"));
    tempRoots.push(root);
    const host = new StudioHost({ playtest: { suiteVersion: "1.0.0", async run() { throw new Error("unused"); } } });
    const workspaceDir = path.join(root, "garden");
    const snap = await host.createProject({
      targetDir: workspaceDir, name: "Garden draft", skeletonId: "cozy-garden", autoBootstrapV1: false,
    });
    const req = {
      projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
      frameAncestorsOrigin: "pressmake://workbench",
    };
    const observer = new LocalCasStore(path.join(workspaceDir, ".pressmake", "cas"));
    await observer.init();
    const before = await readdir(observer.sourcesDir);
    const original = LocalCasStore.prototype.createIsolatedStagingFromSourceRev;
    const gates: Array<{
      started: ReturnType<typeof latch>;
      release: ReturnType<typeof latch>;
      signal: AbortSignal | undefined;
    }> = [];
    const stageSource = vi.spyOn(LocalCasStore.prototype, "createIsolatedStagingFromSourceRev")
      .mockImplementation(async function (this: LocalCasStore, sourceRev, opts) {
        const staged = await original.call(this, sourceRev, opts);
        const gate = gates.shift()!;
        if (opts?.signal) gate.signal = opts.signal;
        gate.started.resolve();
        await gate.release.promise;
        return staged;
      });

    const deferBuild = () => {
      const gate = { started: latch(), release: latch(), signal: undefined as AbortSignal | undefined };
      gates.push(gate);
      const started = host.startDraftPreview(req);
      return { gate, started };
    };
    try {
      const originalPreview = await host.startPreview(req);
      // Drift cannot enter the isolated draft and creates no CAS source records.
      const file = path.join(workspaceDir, "src", "main.ts");
      await writeFile(file, "this is not a valid game module!", "utf8");
      const present = deferBuild();
      await present.gate.started.promise;
      expect((await fetch(originalPreview.baseUrl)).status).toBe(200);
      expect((await readdir(observer.stagingDir)).some(name => name.startsWith("build-"))).toBe(false);
      await observer.pruneCache({
        protectedSourceRevs: new Set(before),
        keepArtifactDigests: new Set(),
        keepEvidenceIds: new Set(),
      });
      present.gate.release.resolve();
      const draft = await present.started;
      expect(draft).toMatchObject({ seed: 42, sceneId: "garden-glade", baseSourceRev: snap.syncState.baselineSourceRev });
      if (draft.superseded) throw new Error("Expected draft");
      expect((await fetch(draft.baseUrl)).status).toBe(200);
      expect(await readdir(observer.sourcesDir)).toEqual(before);

      const halted = deferBuild();
      await halted.gate.started.promise;
      const stop = host.stopPreview();
      expect(halted.gate.signal?.aborted).toBe(true);
      await stop;
      halted.gate.release.resolve();
      await expect(halted.started).resolves.toMatchObject({ superseded: true });
      await expect(fetch(draft.baseUrl)).rejects.toThrow();

      const closed = deferBuild();
      await closed.gate.started.promise;
      const closing = host.closeProject();
      expect(closed.gate.signal?.aborted).toBe(true);
      await closing;
      closed.gate.release.resolve();
      await expect(closed.started).resolves.toMatchObject({ superseded: true });
    } finally {
      gates.forEach(({ release }) => release.resolve());
      stageSource.mockRestore();
      await host.closeProject();
    }
  }, 40_000);

  it("fences superseded/stale builds on invalidate() and newer drafts while closing old servers and cleaning staging dirs", async () => {
    const started1 = latch();
    const release1 = latch();
    let buildCalls = 0;

    const { store, ledger, engine, baseSourceRev } = await setupFixture({
      onBuildStart: async () => {
        buildCalls += 1;
        if (buildCalls === 1 || buildCalls === 2) {
          started1.resolve();
          await release1.promise;
        }
      },
    });
    const manager = new DraftPreviewManager();
    managers.push(manager);

    try {
      // Case A: invalidate(projectSessionId) fences an in-flight build cleanly without deadlocking
      const inFlightInvalidated = manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-stale",
        baseRevision: null,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'stale-1';\n" }],
      });
      await started1.promise;
      await manager.invalidate("sess-stale");
      release1.resolve();

      const staleRes = await inFlightInvalidated;
      expect(staleRes.superseded).toBe(true);
      expect(manager.getActiveDraft()).toBeNull();
      expect(await listDirSafe(store.stagingDir)).toEqual([]);

      // Case B: newer draft supersedes an older slow draft; older draft is discarded while newer stays live
      const startedSlow = latch();
      const releaseSlow = latch();
      let raceCall = 0;
      const raceEngine = createDraftTestEngine({
        onBuildStart: async () => {
          raceCall += 1;
          if (raceCall === 1) {
            startedSlow.resolve();
            await releaseSlow.promise;
          }
        },
      });

      const slowPromise = manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-race",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine: raceEngine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'slow-older-draft';\n" }],
      });
      await startedSlow.promise;

      const fastRes = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-race",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine: raceEngine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'fast-newer-draft';\n" }],
      });
      expect(fastRes.superseded).toBeUndefined();
      if (fastRes.superseded) throw new Error("Expected newer draft to succeed");

      releaseSlow.resolve();
      const slowRes = await slowPromise;
      expect(slowRes.superseded).toBe(true);
      expect(slowRes.draftGeneration).toBeLessThan(fastRes.draftGeneration);

      // Newer draft remains active and serving its own content
      expect(manager.getActiveDraft()?.draftId).toBe(fastRes.draftId);
      const activeHtml = await (await fetch(`${fastRes.baseUrl}/`)).text();
      expect(activeHtml).toContain("fast-newer-draft");

      // Invalidating a different projectSessionId does NOT kill sess-race
      await manager.invalidate("sess-other");
      expect(manager.getActiveDraft()?.draftId).toBe(fastRes.draftId);
      expect((await fetch(`${fastRes.baseUrl}/`)).status).toBe(200);

      // Invalidating sess-race shuts down the active server and leaves zero staging dirs
      await manager.invalidate("sess-race");
      expect(manager.getActiveDraft()).toBeNull();
      await expect(fetch(`${fastRes.baseUrl}/`)).rejects.toThrow();
      expect(await listDirSafe(store.stagingDir)).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("supports deferred prepare/settle for code drafts, digest-checked ACK, rapid supersede cleanup, and timeout lease reclamation", async () => {
    const { store, ledger, engine, baseSourceRev } = await setupFixture();
    const manager = new DraftPreviewManager();
    managers.push(manager);

    try {
      // 1. Establish verified active draft #1
      const active1 = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'verified-v1';\n" }],
      });
      if (active1.superseded) throw new Error("Expected active1");
      expect((await fetch(`${active1.baseUrl}/`)).status).toBe(200);

      // 2. Prepare deferred code draft #2 -> active1 stays alive, onPublish is NOT called yet
      const onPublish2 = vi.fn();
      const pending2 = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'pending-v2';\n" }],
        deferActivation: true,
        onPublish: onPublish2,
      });
      if (pending2.superseded) throw new Error("Expected pending2");
      expect(manager.getActiveDraft()?.draftId).toBe(active1.draftId);
      expect(manager.getPendingDraft()?.draftId).toBe(pending2.draftId);
      expect(onPublish2).not.toHaveBeenCalled();
      expect((await fetch(`${active1.baseUrl}/`)).status).toBe(200);
      expect(await (await fetch(`${pending2.baseUrl}/`)).text()).toContain("pending-v2");

      // Digest mismatch fails closed: reclaims pending2 while preserving active1
      expect(
        await manager.settleCandidate("sess-defer", pending2.draftGeneration, true, "0".repeat(64)),
      ).toBe(false);
      expect(manager.getPendingDraft()).toBeNull();
      expect(onPublish2).not.toHaveBeenCalled();
      await expect(fetch(`${pending2.baseUrl}/`)).rejects.toThrow();
      expect(manager.getActiveDraft()?.draftId).toBe(active1.draftId);
      expect((await fetch(`${active1.baseUrl}/`)).status).toBe(200);

      // 3. Rapid supersede: prepare pending3 then prepare pending4 -> pending3 is closed promptly, active1 stays alive
      const onPublish3 = vi.fn();
      const pending3 = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'pending-v3';\n" }],
        deferActivation: true,
        onPublish: onPublish3,
      });
      if (pending3.superseded) throw new Error("Expected pending3");

      const onPublish4 = vi.fn();
      const pending4 = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'pending-v4';\n" }],
        deferActivation: true,
        onPublish: onPublish4,
      });
      if (pending4.superseded) throw new Error("Expected pending4");
      await expect(fetch(`${pending3.baseUrl}/`)).rejects.toThrow();
      expect(onPublish3).not.toHaveBeenCalled();
      expect(onPublish4).not.toHaveBeenCalled();
      expect((await fetch(`${active1.baseUrl}/`)).status).toBe(200);

      // Confirm pending4 with exact digest -> active1 closes, onPublish4 fires, pending4 becomes active
      expect(
        await manager.settleCandidate("sess-defer", pending4.draftGeneration, true, pending4.artifactDigestHex),
      ).toBe(true);
      expect(onPublish4).toHaveBeenCalledTimes(1);
      expect(manager.getPendingDraft()).toBeNull();
      expect(manager.getActiveDraft()?.draftId).toBe(pending4.draftId);
      await expect(fetch(`${active1.baseUrl}/`)).rejects.toThrow();
      expect(await (await fetch(`${pending4.baseUrl}/`)).text()).toContain("pending-v4");

      // 4. Pending lease timeout cleanup reclaims unconfirmed pending code-draft & keeps active4 alive
      const onPublishTimeout = vi.fn();
      const timedOutDraft = await manager.buildAndStartDraftPreview({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        store,
        engine,
        profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: "export const label = 'pending-timeout';\n" }],
        deferActivation: true,
        mountConfirmationTimeoutMs: 40,
        onPublish: onPublishTimeout,
      });
      if (timedOutDraft.superseded) throw new Error("Expected timedOutDraft");
      expect(manager.getPendingDraft()?.draftId).toBe(timedOutDraft.draftId);

      await new Promise((r) => setTimeout(r, 120));
      expect(manager.getPendingDraft()).toBeNull();
      expect(onPublishTimeout).not.toHaveBeenCalled();
      await expect(fetch(`${timedOutDraft.baseUrl}/`)).rejects.toThrow();
      expect(manager.getActiveDraft()?.draftId).toBe(pending4.draftId);
      expect((await fetch(`${pending4.baseUrl}/`)).status).toBe(200);

      // 5. Built candidate pending lease timeout also invokes onActivated release cleanup hook
      const builtOut = path.join(os.tmpdir(), `pm-cand-timeout-${Date.now()}`);
      tempRoots.push(builtOut);
      const workspaceCopy = path.join(builtOut, "work");
      await engine.scaffold(workspaceCopy, "sunlit-cove", "Cand Timeout");
      const builtArtifact = await engine.build(workspaceCopy, path.join(builtOut, "art"), { timeoutMs: 30_000 });
      const releaseLease = vi.fn();
      const timedOutCand = await manager.startBuiltCandidate({
        projectId: "proj-draft",
        projectSessionId: "sess-defer",
        baseRevision: 1,
        baseSourceRev,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: "11111111-1111-4111-8111-111111111111",
        turnToken: "turn-timeout",
        artifact: builtArtifact,
        seed: 77,
        sceneId: "garden-glade",
        deferActivation: true,
        mountConfirmationTimeoutMs: 40,
        onActivated: () => releaseLease,
      });
      if (timedOutCand.superseded) throw new Error("Expected timedOutCand");
      expect(releaseLease).not.toHaveBeenCalled();

      await new Promise((r) => setTimeout(r, 120));
      expect(releaseLease).toHaveBeenCalledTimes(1);
      expect(manager.getPendingDraft()).toBeNull();
      await expect(fetch(`${timedOutCand.baseUrl}/`)).rejects.toThrow();
      expect(manager.getActiveDraft()?.draftId).toBe(pending4.draftId);
      expect((await fetch(`${pending4.baseUrl}/`)).status).toBe(200);
    } finally {
      ledger.close();
    }
  });

  it("releases an aborted prepared draft and prevents a cancelled lease from winning a queued confirmation", async () => {
    const { store, ledger, engine, baseSourceRev } = await setupFixture();
    const manager = new DraftPreviewManager();
    managers.push(manager);
    const params = {
      projectId: "proj-draft",
      projectSessionId: "sess-defer",
      baseRevision: 1,
      baseSourceRev,
      store,
      engine,
      profile: { defaultSeed: 77, defaultSceneId: "garden-glade" },
      frameAncestorsOrigin: "pressmake://workbench",
    };
    try {
      const formalPort = deriveProjectPreviewPort(params.projectId);
      const active = await manager.buildAndStartDraftPreview({ ...params, preferredPort: formalPort });
      if (active.superseded) throw new Error("Expected active draft");
      expect(new URL(active.baseUrl).port).not.toBe(String(formalPort));

      const controller = new AbortController();
      const aborted = await manager.buildAndStartDraftPreview({ ...params, deferActivation: true, signal: controller.signal });
      if (aborted.superseded) throw new Error("Expected prepared draft");
      controller.abort();
      await vi.waitFor(() => expect(manager.getPendingDraft()).toBeNull());
      await expect(fetch(aborted.baseUrl)).rejects.toThrow();
      expect((await fetch(active.baseUrl)).status).toBe(200);

      const queued = await manager.buildAndStartDraftPreview({ ...params, deferActivation: true });
      if (queued.superseded) throw new Error("Expected prepared draft");
      const confirmation = manager.settleCandidate(params.projectSessionId, queued.draftGeneration, true);
      manager.cancelPending(params.projectSessionId);
      await expect(confirmation).resolves.toBe(false);
      await expect(fetch(queued.baseUrl)).rejects.toThrow();
      expect(manager.getActiveDraft()?.draftId).toBe(active.draftId);
      expect((await fetch(active.baseUrl)).status).toBe(200);
    } finally {
      ledger.close();
    }
  });
});
