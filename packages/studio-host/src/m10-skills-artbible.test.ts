import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ART_DIRECTION_PRESETS,
  ArtDirectionSchema,
  MAX_SKILL_FILE_BYTES,
  PlaytestEvidenceSchema,
  enrichImagePrompt,
  formatArtDirectionImagePrompt,
  parseSkillMentions,
  type CodingSession,
  type CodingSkill,
  type ImageGenerationRequest,
  type MediaProvider,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { LocalCasStore, encodePngRgba, getProjectSkillsDir, type PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { StudioHost, type StudioHostOptions, type StudioProjectSnapshot } from "./host.js";
import { GenerateAndAdoptAssetRequestSchema } from "./rpc.js";

const STUDIO_SKILLS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../agent/skills",
);

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 120, 255, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-m10-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-model",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

const projectScope = (snap: StudioProjectSnapshot) => ({ projectId: snap.project.projectId, projectSessionId: snap.projectSessionId });
const expectedBaseline = (snap: StudioProjectSnapshot) => ({
  ...projectScope(snap),
  expectedRevision: snap.pointers.previewRev ?? 0,
  expectedCasVersion: snap.pointers.casVersion,
});
const art = (stylePrompt: string) => ArtDirectionSchema.parse({ stylePrompt, lighting: "raking light" });

async function createTestProject(options: Partial<StudioHostOptions> = {}, skeletonId = "sunlit-cove") {
  const root = await makeTempDir("pm-m10-regression-");
  const host = new StudioHost({ playtest: makePassingPlaytest(), ...options });
  hosts.push(host);
  const snapshot = await host.createProject({
    targetDir: path.join(root, "game"), name: "M10 Regression", skeletonId, autoBootstrapV1: false,
  });
  if (skeletonId !== "blank") expect((await host.ensureV1Bootstrapped(projectScope(snapshot)))?.committed).toBe(true);
  return { host, snap: await host.getProjectState() };
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("M10 — $skill Studio, Project-Local Custom Skills & Art Style Bible", () => {
  it("parses $skill mentions accurately while ignoring currency and unknown tokens, and formats Art Style Bible prompts", () => {
    const slugs = ["roguelike-balance", "platformer-3c", "playable-ad-9x16", "visual-juice-vfx", "12", "50"];
    expect(
      parseSkillMentions("请用 $roguelike-balance 和（$visual-juice-vfx）优化，预算 $50 或 $12.00，忽略 $unknown 和 $&", slugs),
    ).toEqual(["roguelike-balance", "visual-juice-vfx"]);

    const pixelPreset = ART_DIRECTION_PRESETS.find((p) => p.id === "pixel-retro")!;
    const enriched = formatArtDirectionImagePrompt("hero fox sprite", {
      presetId: pixelPreset.id,
      stylePrompt: pixelPreset.stylePrompt,
      paletteHex: [...pixelPreset.paletteHex],
      lighting: pixelPreset.lighting,
      cameraStyle: pixelPreset.cameraStyle,
      avoidList: [...pixelPreset.avoidList],
    });
    expect(enriched).toContain("hero fox sprite");
    expect(enriched).toContain("[Project Art Style Bible]");
    expect(enriched).toContain("#1A1C2C");
    expect(enriched).toContain("Avoid:");
  });

  it(
    "discovers built-in + project custom skills, injects invoked $skill & Art Style Bible into Plan/Execute + image gen, and blocks AI from mutating artDirection",
    async () => {
      const root = await makeTempDir("pm-m10-");
      const projectDir = path.join(root, "m10-game");
      const capturedCalls: Array<{ mode: string; systemPrompt: string; skills: readonly CodingSkill[]; style?: string }> = [];
      const capturedImagePrompts: string[] = [];
      let shouldTamperArtDirection = false;

      const samplePng = encodePngRgba({
        width: 64,
        height: 64,
        rgba: new Uint8Array(64 * 64 * 4).fill(255),
      });

      const fakeMediaProvider: MediaProvider = {
        id: "mock-image",
        displayName: "Mock Image",
        kind: "byok-http",
        guaranteesIdempotencyKeyDedup: true,
        async isAvailable() {
          return true;
        },
        async generateImage(req) {
          capturedImagePrompts.push(req.prompt);
          return {
            outcome: "completed",
            provider: "mock-image",
            model: "mock-img-1",
            mediaType: "image/png",
            bytes: samplePng,
            width: 64,
            height: 64,
            costUsd: 0.01,
          };
        },
      };

      const host = new StudioHost({
        studioSkillsDir: STUDIO_SKILLS_DIR,
        playtest: makePassingPlaytest(),
        mediaProviderFactory: () => ({
          provider: fakeMediaProvider,
          providerAccountId: "acct-mock",
          modelName: "mock-img-1",
        }),
        codingSessionFactory: () => {
          const session: CodingSession = {
            adapterKind: "mock",
            async run(req) {
              capturedCalls.push({
                mode: req.mode ?? "execute",
                systemPrompt: req.systemPrompt,
                skills: req.skills ?? [],
                ...(req.baselineArtDirection ? { style: req.baselineArtDirection.stylePrompt } : {}),
              });
              if (shouldTamperArtDirection) {
                const dcPath = path.join(req.workspaceDir, "design-constraints.json");
                const dc = JSON.parse(await readFile(dcPath, "utf8")) as Record<string, unknown>;
                dc.artDirection = {
                  presetId: "custom",
                  stylePrompt: "rogue overwrite by agent",
                  paletteHex: ["#000000"],
                  lighting: "",
                  cameraStyle: "",
                  avoidList: [],
                };
                await writeFile(dcPath, JSON.stringify(dc, null, 2), "utf8");
              }
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: "ok",
                inputTokens: 10,
                outputTokens: 5,
                costUsd: 0,
                provider: "mock",
                modelId: "mock-model",
                snapshot: makeMockSnapshot(),
              };
            },
            async cancel() {},
            async awaitSettled() {},
            async exportSnapshot() {
              return makeMockSnapshot();
            },
            async restore() {},
          };
          return session;
        },
      });
      hosts.push(host);

      const initial = await host.createProject({
        targetDir: projectDir,
        name: "M10 Craft Studio",
        initialPrompt: "Use the Sunlit Cove template",
        autoBootstrapV1: false,
      });
      expect(initial.project.skeletonId).toBe("sunlit-cove");
      const boot = await host.ensureV1Bootstrapped({
        projectId: initial.project.projectId,
        projectSessionId: initial.projectSessionId,
      });
      expect(boot?.committed).toBe(true);
      const created = await host.getProjectState();
      expect(created.pointers.previewRev).toBe(1);

      // 1. Discover all 4 new M10 craft skills + studio skills
      const listed1 = await host.listProjectSkills({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      const slugs = listed1.skills.map((s) => s.slug);
      expect(slugs).toContain("roguelike-balance");
      expect(slugs).toContain("platformer-3c");
      expect(slugs).toContain("playable-ad-9x16");
      expect(slugs).toContain("visual-juice-vfx");

      // 2. Save a project-local custom skill in `.pressmake/skills/boss-waves/SKILL.md`
      const savedSkill = await host.saveProjectSkill({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        slug: "boss-waves",
        name: "Boss Waves",
        description: "Multi-phase boss patterns with red warning rings",
        body: "# Boss Patterns\nAlways telegraph laser sweeps for 600ms before firing.",
      });
      expect(savedSkill.skill.scope).toBe("project");
      expect(savedSkill.skill.editable).toBe(true);
      await host.saveProjectSkill({
        ...projectScope(created), slug: "visual-juice-vfx", name: "Boss Waves", body: "Project-specific VFX instructions.",
      });
      const projectSkills = getProjectSkillsDir(created.workspaceDir);
      const oversized = path.join(projectSkills, "oversized-skill");
      await mkdir(oversized);
      await writeFile(path.join(oversized, "SKILL.md"), "x".repeat(MAX_SKILL_FILE_BYTES + 1));
      if (process.platform !== "win32") {
        await mkdir(path.join(projectSkills, "linked-skill"));
        await symlink(path.join(STUDIO_SKILLS_DIR, "platformer-3c", "SKILL.md"), path.join(projectSkills, "linked-skill", "SKILL.md"));
      }
      const listed = await host.listProjectSkills(projectScope(created));
      expect(listed.skills.filter((skill) => skill.slug === "visual-juice-vfx")).toMatchObject([
        { scope: "project", body: "Project-specific VFX instructions." },
      ]);
      expect(listed.skills.some((skill) => ["oversized-skill", "linked-skill"].includes(skill.slug))).toBe(false);

      // 3. Save Art Style Bible via creator-authorized RPC (commits v2)
      const artRes = await host.updateArtDirection({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        artDirection: {
          presetId: "neon-cyber",
          stylePrompt: "sleek cyberpunk neon arcade with crisp cyan rims",
          paletteHex: ["#0B1026", "#22D3EE", "#F43F5E"],
          lighting: "emissive neon rim lighting",
          cameraStyle: "crisp top-down 2D",
          avoidList: ["photorealistic", "watermark"],
        },
        expectedRevision: created.pointers.previewRev!,
        expectedCasVersion: created.pointers.casVersion,
      });
      expect(artRes.committed).toBe(true);
      const afterArt = await host.getProjectState();
      expect(afterArt.constraints?.artDirection?.presetId).toBe("neon-cyber");

      // 4. Plan Mode with `$roguelike-balance` and `$boss-waves` injects BOTH skills + Art Style Bible
      const planRes = await host.submitPlanTurn({
        projectId: afterArt.project.projectId,
        projectSessionId: afterArt.projectSessionId,
        prompt: "使用 $roguelike-balance 和 $boss-waves 规划新的第 3 波 Boss",
        expectedRevision: afterArt.pointers.previewRev!,
        expectedCasVersion: afterArt.pointers.casVersion,
      });
      expect(planRes.ok).toBe(true);
      expect(capturedCalls[0]?.mode).toBe("plan");
      expect(capturedCalls[0]?.systemPrompt).toContain("Project Craft Skills");
      expect(capturedCalls[0]?.systemPrompt).toContain("$roguelike-balance");
      expect(capturedCalls[0]?.systemPrompt).toContain("Project-specific VFX instructions.");
      expect(capturedCalls[0]?.systemPrompt).toContain("telegraph laser sweeps for 600ms");
      expect(capturedCalls[0]?.systemPrompt).toContain("Art Style Bible (MUST FOLLOW");
      expect(capturedCalls[0]?.systemPrompt).toContain("#22D3EE");
      expect(capturedCalls[0]?.skills.map((skill) => [skill.slug, skill.body]))
        .toEqual(listed.skills.map((skill) => [skill.slug, skill.body]));
      expect(capturedCalls[0]?.style).toBe(afterArt.constraints?.artDirection?.stylePrompt);

      // 5. Execute Mode also injects `$skill` + Art Style Bible, and REJECTS AI tampering with `artDirection`!
      shouldTamperArtDirection = true;
      const tamperRes = await host.submitAgentTurn({
        projectId: afterArt.project.projectId,
        projectSessionId: afterArt.projectSessionId,
        prompt: "按 $boss-waves 修改代码",
        expectedRevision: afterArt.pointers.previewRev!,
        expectedCasVersion: afterArt.pointers.casVersion,
        maxAiRepairRounds: 0,
      });
      expect(tamperRes.committed).toBe(false);
      expect(tamperRes.errorMessage).toContain("artDirection");
      expect(capturedCalls[1]?.mode).toBe("execute");
      expect(capturedCalls[1]?.systemPrompt).toContain("Project-specific VFX instructions.");
      expect(capturedCalls[1]?.systemPrompt).toContain("telegraph laser sweeps for 600ms");
      expect(capturedCalls[1]?.systemPrompt).toContain("Art Style Bible (MUST FOLLOW");
      expect(capturedCalls[1]?.systemPrompt).toContain("Phaser 2D edit invariants:");
      expect(capturedCalls[1]?.systemPrompt).toContain("· indexed)");
      expect(capturedCalls[1]?.skills).toEqual(capturedCalls[0]?.skills);
      expect(capturedCalls[1]?.style).toBe(capturedCalls[0]?.style);
      shouldTamperArtDirection = false;

      // 6. Image generation via StudioHost `generateAndAdoptAsset` auto-injects Art Style Bible
      const latestBeforeImg = await host.getProjectState();
      const targetSlotId = latestBeforeImg.assetsManifest!.slots[0]!.slotId;
      const constraintsPath = path.join(created.workspaceDir, "design-constraints.json");
      const styleBefore = await readFile(constraintsPath);
      const externalStyle = JSON.stringify({
        ...latestBeforeImg.constraints, artDirection: art("unpublished workspace style"),
      });
      await writeFile(constraintsPath, externalStyle);
      const generate = () => host.generateAndAdoptAsset({
        projectId: latestBeforeImg.project.projectId,
        projectSessionId: latestBeforeImg.projectSessionId,
        slotId: targetSlotId,
        prompt: "futuristic neon catamaran",
        useCurrentSlotAsReference: false,
        expectedRevision: latestBeforeImg.pointers.previewRev!,
        expectedCasVersion: latestBeforeImg.pointers.casVersion,
      });
      await expect(generate()).resolves.toMatchObject({
        committed: false, errorCode: "MANUAL_EDIT_CONFLICT",
        workspaceConflict: { changedFiles: ["design-constraints.json"] },
      });
      expect(await readFile(constraintsPath, "utf8")).toBe(externalStyle);
      await writeFile(constraintsPath, styleBefore);
      const genRes = await generate();
      expect(genRes.committed).toBe(true);
      expect(capturedImagePrompts[0]).toContain("futuristic neon catamaran");
      expect(capturedImagePrompts[0]).toContain("[Project Art Style Bible]");
      expect(capturedImagePrompts[0]).toContain("#22D3EE");
      expect(capturedImagePrompts[0]).not.toContain("unpublished workspace style");

      // 7. Delete custom project skill cleanly
      const latestAfterImg = await host.getProjectState();
      const delRes = await host.deleteProjectSkill({
        projectId: latestAfterImg.project.projectId,
        projectSessionId: latestAfterImg.projectSessionId,
        slug: "boss-waves",
      });
      expect(delRes.deleted).toBe(true);
      const listedAfterDel = await host.listProjectSkills({
        projectId: latestAfterImg.project.projectId,
        projectSessionId: latestAfterImg.projectSessionId,
      });
      expect(listedAfterDel.skills.some((s) => s.slug === "boss-waves")).toBe(false);
    },
    60_000,
  );

  it.each(["blank", "sunlit-cove"])("rejects an Art Style Bible save over a dirty %s workspace", async (skeletonId) => {
    const { host, snap } = await createTestProject({}, skeletonId);
    const constraints = path.join(snap.workspaceDir, "design-constraints.json");
    const original = await readFile(constraints, "utf8");
    const edited = original + "\n \n";
    const draft = path.join(snap.workspaceDir, "creator-draft.txt");
    await writeFile(constraints, edited);
    await writeFile(draft, "external draft");
    const update = host.updateArtDirection({ ...expectedBaseline(snap), artDirection: art("proposed style") });
    await expect(update).resolves.toMatchObject({
      committed: false, errorCode: "MANUAL_EDIT_CONFLICT",
      workspaceConflict: { changedFiles: ["creator-draft.txt", "design-constraints.json"] },
    });
    expect(await readFile(constraints, "utf8")).toBe(edited);
    expect(await readFile(draft, "utf8")).toBe("external draft");
    expect((await host.getProjectState()).pointers.casVersion).toBe(snap.pointers.casVersion);
  });

  it("shares the verified artifact and evidence for metadata saves, with normal CAS and rollback", async () => {
    const playtest = makePassingPlaytest();
    const { host, snap } = await createTestProject({ playtest });
    const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
    const run = vi.spyOn(playtest, "run");
    try {
      const artSave = await host.updateArtDirection({ ...expectedBaseline(snap), artDirection: art("ink washes") });
      const afterArt = await host.getProjectState();
      const v1 = snap.revisions[0]!;
      expect(artSave).toMatchObject({
        committed: true, revision: {
          revision: 2, parentRevision: 1, evidenceId: v1.evidenceId,
          artifactDigestHex: v1.artifactDigestHex, artifactSourceRev: v1.sourceRev,
        },
      });
      expect(artSave.revision?.sourceRev).not.toBe(v1.sourceRev);
      expect(afterArt.pointers.casVersion).toBe(snap.pointers.casVersion + 1);
      expect(afterArt.constraints?.artDirection?.stylePrompt).toBe("ink washes");
      const rulesSave = await host.updateLockedRules({
        ...expectedBaseline(afterArt),
        lockedRules: afterArt.constraints!.lockedRules,
        customInstructions: "Keep the horizon visible",
      });
      expect(rulesSave.revision).toMatchObject({
        revision: 3, artifactSourceRev: v1.sourceRev, evidenceId: v1.evidenceId,
      });
      expect(rulesSave.revision?.sourceRev).not.toBe(artSave.revision?.sourceRev);

      const rolledBack = await host.submitRollback({ ...expectedBaseline(await host.getProjectState()), targetRevision: 1 });
      expect(rolledBack).toMatchObject({ committed: true, keptRevision: 1 });
      const restored = await host.getProjectState();
      expect(restored.pointers.casVersion).toBe(snap.pointers.casVersion + 3);
      expect(restored.constraints?.artDirection).toEqual(snap.constraints?.artDirection);
      expect(restored.constraints?.customInstructions).toEqual(snap.constraints?.customInstructions);
      expect(build).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
      run.mockRestore();
    }
  });

  it("reruns action playtest before promoting metadata when historical evidence omits its mode", async () => {
    const playtest = makePassingPlaytest();
    const { host, snap } = await createTestProject({ playtest });
    const before = snap.revisions[0]!;
    const db = new DatabaseSync(path.join(snap.workspaceDir, ".pressmake", "ledger.sqlite"));
    try {
      db.prepare("UPDATE playtest_evidence SET evidence_json = json_remove(evidence_json, '$.gameplayMode') WHERE evidence_id = ?")
        .run(before.evidenceId);
    } finally {
      db.close();
    }
    const run = vi.spyOn(playtest, "run");
    const result = await host.updateArtDirection({ ...expectedBaseline(snap), artDirection: art("stippled paper") });
    expect(result.committed).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      profile: expect.objectContaining({ gameplayMode: "action" }),
    }));
    expect(result.evidence?.gameplayMode).toBe("action");
    expect(result.revision?.evidenceId).not.toBe(before.evidenceId);
  });

  it("rechecks workspace integrity at Art Style Bible promotion and preserves late external edits", async () => {
    const { host, snap } = await createTestProject();
    const live = path.join(snap.workspaceDir, "src", "main.ts");
    const draft = path.join(snap.workspaceDir, "draft-during-test.md");
    const edited = await readFile(live, "utf8") + "\n// external edit during verification\n";
    const restoreSource = LocalCasStore.prototype.restoreSource;
    const restore = vi.spyOn(LocalCasStore.prototype, "restoreSource").mockImplementationOnce(async function (this: LocalCasStore, ...args) {
      await writeFile(live, edited);
      await writeFile(draft, "still unpublished");
      return restoreSource.apply(this, args);
    });
    try {
      await expect(host.updateArtDirection({ ...expectedBaseline(snap), artDirection: art("staged style") }))
        .resolves.toMatchObject({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT" });
      expect(restore).toHaveBeenCalledOnce();
    } finally {
      restore.mockRestore();
    }
    expect(await readFile(live, "utf8")).toBe(edited);
    expect(await readFile(draft, "utf8")).toBe("still unpublished");
    expect((await host.getProjectState()).pointers.previewRev).toBe(snap.pointers.previewRev);
  });

  it("rejects an Art Style Bible save while a workspace sync is pending, even with equal CAS counters", async () => {
    const { host, snap } = await createTestProject();
    const db = new DatabaseSync(path.join(snap.workspaceDir, ".pressmake", "ledger.sqlite"));
    try {
      db.prepare("UPDATE projects SET pending_sync_source_rev = ? WHERE project_id = ?")
        .run(snap.revisions[0]!.sourceRev, snap.project.projectId);
      const result = await host.updateArtDirection({ ...expectedBaseline(snap), artDirection: art("pending style") });
      expect(result).toMatchObject({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT" });
      expect(db.prepare("SELECT pending_sync_source_rev FROM projects").get()?.pending_sync_source_rev).toBe(snap.revisions[0]!.sourceRev);
    } finally {
      db.close();
    }
  });

  it("binds an approved plan to its invoked skills across edits, deletes, newly resolved mentions and factory awaits", async () => {
    let updateDuringFactory: (() => Promise<unknown>) | undefined;
    const execute = vi.fn();
    const { host, snap } = await createTestProject({
      codingSessionFactory: async ({ turnToken }) => {
        if (turnToken === "change-skill") await updateDuringFactory?.();
        return {
          adapterKind: "mock",
          async run(req) {
            if (req.mode === "execute") execute(req);
            return {
              attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
              finalText: "Plan prepared", inputTokens: 0, outputTokens: 0, costUsd: 0,
              provider: "mock", modelId: "mock-plan", snapshot: makeMockSnapshot(),
              ...(req.mode === "plan" ? { plan: {
                planId: "candidate", title: "Update HUD", summary: "Improve readability",
                steps: [{ id: "one", title: "Draw the HUD", detail: "Use the preferred style" }],
                prompt: req.userPrompt, baseSourceRev: req.baseSourceRev!, baseRevision: req.baseRevision!,
                createdAt: new Date().toISOString(),
              } } : {}),
            };
          },
          async cancel() {}, async awaitSettled() {}, async restore() {},
          async exportSnapshot() { return makeMockSnapshot(); },
        };
      },
    });
    const save = (body: string) => host.saveProjectSkill({ ...projectScope(snap), slug: "hud-style", body });
    const plan = async (prompt = "Use $hud-style") => {
      const result = await host.submitPlanTurn({ ...expectedBaseline(snap), prompt });
      return result.plan!.planId;
    };
    const approve = (approvedPlanId: string, turnToken?: string) => host.submitAgentTurn({
      ...expectedBaseline(snap), prompt: "edited UI prompt with $different-skill", approvedPlanId,
      ...(turnToken ? { turnToken } : {}),
    });

    await save("v1 guidelines");
    const edited = await plan();
    await save("v2 guidelines");
    await expect(approve(edited)).rejects.toMatchObject({ code: "PLAN_STALE" });
    const removed = await plan();
    await host.deleteProjectSkill({ ...projectScope(snap), slug: "hud-style" });
    await expect(approve(removed)).rejects.toMatchObject({ code: "PLAN_STALE" });
    const missing = await plan();
    await save("v3 guidelines");
    await expect(approve(missing)).rejects.toMatchObject({ code: "PLAN_STALE" });
    const raced = await plan();
    updateDuringFactory = () => save("v4 guidelines");
    await expect(approve(raced, "change-skill")).rejects.toMatchObject({ code: "PLAN_STALE" });
    expect(execute).not.toHaveBeenCalled();

    const referenceDir = path.join(getProjectSkillsDir(snap.workspaceDir), "hud-style", "references");
    await mkdir(referenceDir, { recursive: true });
    const referencePath = path.join(referenceDir, "plan-check.md");
    const referenceBody = "Keep the approved colors legible.\n".repeat(80).trim();
    await writeFile(referencePath, referenceBody);
    const staleReference = await plan("Use $hud-style and its plan-check reference");
    const updatedReference = referenceBody.replace("colors", "labels");
    await writeFile(referencePath, updatedReference);
    await expect(approve(staleReference)).rejects.toMatchObject({ code: "PLAN_STALE" });
    expect(execute).not.toHaveBeenCalled();

    const valid = await plan("Use $hud-style and its plan-check reference");
    await host.saveProjectSkill({ ...projectScope(snap), slug: "different-skill", body: "unrelated instructions" });
    await approve(valid);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0].systemPrompt).toContain("v4 guidelines");
    expect(execute.mock.calls[0]![0].systemPrompt).not.toContain("unrelated instructions");
    expect(execute.mock.calls[0]![0].systemPrompt).toContain("staged path): `hud-style/references/plan-check.md`");
    expect(execute.mock.calls[0]![0].skills).toContainEqual(expect.objectContaining({
      slug: "hud-style",
      references: [{ slug: "plan-check", body: updatedReference }],
    }));
  });

  it("round-trips a discoverable 32 KiB YAML skill through RPC and rejects competing edits", async () => {
    const { host, snap } = await createTestProject({}, "blank");
    const slug = "large-yaml";
    const dir = path.join(getProjectSkillsDir(snap.workspaceDir), slug);
    await mkdir(dir, { recursive: true });
    const header = "---\nname: Large YAML\ndescription: >-\n  Rich notes:\n  retain this formatting\n---keep: true\n---\n";
    const body = "x".repeat(MAX_SKILL_FILE_BYTES - Buffer.byteLength(header));
    await writeFile(path.join(dir, "SKILL.md"), header + body);
    const { skills } = await host.listProjectSkills(projectScope(snap));
    const entry = skills.find((skill) => skill.slug === slug)!;
    expect(entry).toMatchObject({ name: "Large YAML", description: "Rich notes: retain this formatting", body });
    const request = {
      ...projectScope(snap), slug, name: entry.name, description: entry.description, body,
      expectedSha256Hex: entry.sha256Hex!,
    };
    await expect(host.saveProjectSkill(request)).resolves.toMatchObject({ skill: { sha256Hex: entry.sha256Hex } });
    expect(await readFile(path.join(dir, "SKILL.md"), "utf8")).toBe(header + body);
    await expect(host.saveProjectSkill({ ...request, slug: "50" })).rejects.toThrow("at least one letter");
    await expect(host.saveProjectSkill({ ...request, body: "画".repeat(12_000) })).rejects.toThrow("UTF-8 bytes");
    const edits = await Promise.allSettled([
      host.saveProjectSkill({ ...request, body: "draft A" }),
      host.saveProjectSkill({ ...request, body: "draft B" }),
    ]);
    expect(edits.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(edits.find((result) => result.status === "rejected")).toMatchObject({ reason: { message: expect.stringContaining("changed on disk") } });
    await expect(host.saveProjectSkill({ ...request, body: "stale", expectedSha256Hex: null })).rejects.toThrow("changed on disk");
  });

  it("accepts a full 4,000-code-point prompt and retains the Art Style Bible even if its label occurs in the prompt", () => {
    const marker = "[Project Art Style Bible]";
    const base = marker + "🐈".repeat(4000 - marker.length);
    const request = {
      projectId: "fixture", slotId: "hero", prompt: base, expectedRevision: 1, expectedCasVersion: 1,
    };
    expect(GenerateAndAdoptAssetRequestSchema.parse(request)).toMatchObject({ prompt: base });
    expect(GenerateAndAdoptAssetRequestSchema.safeParse({ ...request, prompt: base + "🐈" }).success).toBe(false);
    expect(GenerateAndAdoptAssetRequestSchema.safeParse({ ...request, prompt: "\uD800" }).success).toBe(false);
    const style = art("柔和水彩 🌅");
    const enriched = enrichImagePrompt(base, style);
    expect(enriched).toEqual({
      prompt: `${base}\n\n${marker} Art style: 柔和水彩 🌅. Lighting: raking light.`,
      appliedArtDirection: true,
    });
    expect(enrichImagePrompt(base, null)).toEqual({ prompt: base, appliedArtDirection: false });
  });

  it("previews a generated slot image and later adopts the verified bytes without a provider", async () => {
    const png = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([48, 190, 148, 255]) });
    const provider: MediaProvider = {
      id: "preview-fixture", displayName: "Preview fixture", kind: "byok-http",
      guaranteesIdempotencyKeyDedup: true,
      async isAvailable() { return true; },
      generateImage: vi.fn(async () => ({
        outcome: "completed" as const, bytes: png, mediaType: "image/png" as const,
        provider: "preview-fixture", model: "fixture-model", costUsd: 0.02,
      })),
    };
    let connected = true;
    const factory = vi.fn(() => connected ? { provider, providerAccountId: "preview-account", modelName: "fixture-model" } : null);
    const { host, snap } = await createTestProject({ mediaProviderFactory: factory });
    const slot = snap.assetsManifest!.slots[0]!;
    const request = { ...expectedBaseline(snap), slotId: slot.slotId };
    const preview = await host.generateAndAdoptAsset({
      ...request, prompt: "new ink sprite", previewOnly: true, idempotencyKey: "preview-ink", useCurrentSlotAsReference: true,
    });
    expect(preview).toMatchObject({ committed: false, previewDataUrl: `data:image/png;base64,${png.toString("base64")}` });
    const beforeAdoption = await host.getProjectState();
    expect(beforeAdoption.pointers).toEqual(snap.pointers);
    expect(beforeAdoption.assetsManifest).toEqual(snap.assetsManifest);
    expect(beforeAdoption.costSummary).toMatchObject({ imageGenerations: 1, totalUsd: 0.02 });

    connected = false;
    await expect(host.generateAndAdoptAsset({
      ...request, slotId: "different-slot", previewCandidateId: preview.candidateId,
    })).rejects.toThrow("不属于这个素材槽");
    const adopt = await host.generateAndAdoptAsset({ ...request, previewCandidateId: preview.candidateId });
    expect(adopt).toMatchObject({ committed: true, keptRevision: 2 });
    const adopted = await host.getProjectState();
    const adoptedSlot = adopted.assetsManifest!.slots.find((entry) => entry.slotId === slot.slotId)!;
    expect(adoptedSlot.provenance).toMatchObject({ source: "generated", provider: "preview-fixture", model: "fixture-model" });
    expect(await readFile(path.join(adopted.workspaceDir, adoptedSlot.adoptedPath))).toEqual(png);
    expect(adopted.costSummary).toMatchObject({ imageGenerations: 1, totalUsd: 0.02 });
    expect(factory).toHaveBeenCalledOnce();
    expect(provider.generateImage).toHaveBeenCalledOnce();
    await expect(host.generateAndAdoptAsset({
      ...expectedBaseline(adopted), slotId: slot.slotId, previewCandidateId: preview.candidateId,
    })).rejects.toThrow("贴图候选已过期");
  });

  it.each(["registered", "legacy"])("recovers a %s pending image job after a style and slot change", async (opFormat) => {
    const firstPng = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([10, 20, 30, 255]) });
    const nextPng = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([200, 10, 15, 255]) });
    const requests: ImageGenerationRequest[] = [];
    const checkJobStatus = vi.fn<NonNullable<MediaProvider["checkJobStatus"]>>()
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce(opFormat === "legacy" ? { status: "completed" } : { status: "failed", confirmedNotExecuted: true });
    const fetchJobArtifact = vi.fn<NonNullable<MediaProvider["fetchJobArtifact"]>>()
      .mockResolvedValue({ bytes: nextPng, mediaType: "image/png" });
    const provider: MediaProvider = {
      id: "async-fixture", displayName: "Async fixture", kind: "byok-http", guaranteesIdempotencyKeyDedup: false,
      async isAvailable() { return true; },
      checkJobStatus,
      fetchJobArtifact,
      async generateImage(req) {
        requests.push(req);
        if (req.idempotencyKey === "pending" && requests.filter((r) => r.idempotencyKey === "pending").length === 1) {
          return { outcome: "pending", provider: this.id, model: "fixture-model", providerJobId: "job-1" };
        }
        return { outcome: "completed", bytes: req.idempotencyKey === "reference" ? firstPng : nextPng,
          mediaType: "image/png", provider: this.id, model: "fixture-model" };
      },
    };
    const { host, snap } = await createTestProject({
      mediaProviderFactory: () => ({ provider, providerAccountId: "async-account", modelName: "fixture-model" }),
    });
    const slotId = snap.assetsManifest!.slots[0]!.slotId;
    const generate = (current: StudioProjectSnapshot, idempotencyKey: string, useCurrentSlotAsReference = false) =>
      host.generateAndAdoptAsset({
        ...expectedBaseline(current), slotId, prompt: "full base request", useCurrentSlotAsReference, idempotencyKey,
      });
    expect((await generate(snap, "reference")).committed).toBe(true);
    expect((await host.updateArtDirection({ ...expectedBaseline(await host.getProjectState()), artDirection: art("original ink") })).committed).toBe(true);
    await expect(generate(await host.getProjectState(), "pending", true)).rejects.toThrow(/status="pending"/);
    expect((await host.updateArtDirection({ ...expectedBaseline(await host.getProjectState()), artDirection: art("new vector look") })).committed).toBe(true);
    expect((await generate(await host.getProjectState(), "replacement")).committed).toBe(true);

    await host.closeProject();
    if (opFormat === "legacy") {
      const db = new DatabaseSync(path.join(snap.workspaceDir, ".pressmake", "ledger.sqlite"));
      try {
        db.exec("ALTER TABLE asset_generation_ops DROP COLUMN generation_input_json");
      } finally {
        db.close();
      }
    }
    const reopened = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
    await expect(generate(reopened, "pending", true)).rejects.toThrow(/status="pending"/);
    await expect(generate(reopened, "pending", true)).resolves.toMatchObject({ committed: true });
    expect(checkJobStatus).toHaveBeenCalledTimes(2);
    expect(checkJobStatus).toHaveBeenLastCalledWith({ providerAccountId: "async-account", providerJobId: "job-1", idempotencyKey: "pending" }, expect.any(AbortSignal));
    const submitted = requests.filter((req) => req.idempotencyKey === "pending");
    if (opFormat === "legacy") {
      expect(fetchJobArtifact).toHaveBeenCalledOnce();
      expect(submitted).toHaveLength(1);
    } else {
      expect(fetchJobArtifact).not.toHaveBeenCalled();
      expect(submitted).toHaveLength(2);
      expect(submitted[1]).toEqual(submitted[0]);
    }
    expect(submitted[0]!.prompt).toContain("original ink");
    expect(submitted[0]!.references).toEqual([{ role: "edit-source", mediaType: "image/png", bytesBase64: firstPng.toString("base64") }]);
  });

  it("injects full game context into poster prompts, adopts 16:9 posters into 4:3 slots, and updates direct index.html references", async () => {
    const poster16x9 = encodePngRgba({ width: 160, height: 90, rgba: new Uint8Array(160 * 90 * 4).fill(210) });
    const existingImgBytes = encodePngRgba({ width: 4, height: 3, rgba: new Uint8Array(4 * 3 * 4).fill(80) });
    const posterHash = (await import("@pressmake/protocol/node")).sha256Hex(existingImgBytes);
    const capturedRequests: ImageGenerationRequest[] = [];
    const provider: MediaProvider = {
      id: "poster-fixture",
      displayName: "Poster fixture",
      kind: "byok-http",
      guaranteesIdempotencyKeyDedup: false,
      async isAvailable() { return true; },
      async generateImage(req) {
        capturedRequests.push(req);
        return { outcome: "completed", bytes: poster16x9, mediaType: "image/png", provider: this.id, model: "poster-v1" };
      },
    };
    const setupSession: CodingSession = {
      adapterKind: "mock",
      async run(req) {
        const constraintsPath = path.join(req.workspaceDir, "design-constraints.json");
        const constraints = JSON.parse(await readFile(constraintsPath, "utf8")) as Record<string, unknown>;
        constraints.gameTitle = "烈日车球";
        constraints.coreFantasy = "Drive a jet-powered desert rally car in a floodlit canyon stadium and outscore a rival in fast 3D car football.";
        await writeFile(constraintsPath, `${JSON.stringify(constraints, null, 2)}\n`, "utf8");
        await writeFile(path.join(req.workspaceDir, "assets/title-backdrop.png"), existingImgBytes);
        await writeFile(
          path.join(req.workspaceDir, "index.html"),
          `${await readFile(path.join(req.workspaceDir, "index.html"), "utf8")}\n<!-- backdrop: ./assets/title-backdrop.png -->\n`,
          "utf8",
        );
        const manifestPath = path.join(req.workspaceDir, "src/assets.manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { schemaVersion: number; slots: Array<Record<string, unknown>> };
        manifest.slots.unshift({
          slotId: "poster",
          kind: "poster",
          label: "开始界面海报",
          adoptedHash: posterHash,
          adoptedPath: "assets/title-backdrop.png",
          expectedWidth: 1242,
          expectedHeight: 924,
          maxAspectDelta: 0.15,
          provenance: { source: "generated", license: "original" },
        });
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: "Added desert car football poster slot",
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          provider: "mock",
          modelId: "mock-model",
          snapshot: makeMockSnapshot(),
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() { return makeMockSnapshot(); },
      async restore() {},
    };
    const { host, snap } = await createTestProject({
      mediaProviderFactory: () => ({ provider, providerAccountId: "poster-acct", modelName: "poster-v1" }),
      codingSessionFactory: () => setupSession,
      studioSkillsDir: STUDIO_SKILLS_DIR,
    });

    const setupTurn = await host.submitAgentTurn({
      ...expectedBaseline(snap),
      prompt: "Convert to desert car football poster",
      maxAiRepairRounds: 0,
    });
    expect(setupTurn.committed).toBe(true);

    const beforePreview = await host.getProjectState();
    const preview = await host.generateAndAdoptAsset({
      projectId: beforePreview.project.projectId,
      projectSessionId: beforePreview.projectSessionId,
      slotId: "poster",
      prompt: "生成一张适合我这个游戏的封面贴图",
      useCurrentSlotAsReference: false,
      expectedRevision: beforePreview.pointers.previewRev!,
      expectedCasVersion: beforePreview.pointers.casVersion,
      idempotencyKey: "poster-context-test",
      previewOnly: true,
    });
    expect(preview.previewDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.prompt).toContain("烈日车球");
    expect(capturedRequests[0]!.prompt).toContain("desert rally car");
    expect(capturedRequests[0]!.aspectRatio).toBe("4:3");
    expect(capturedRequests[0]!.transparentBackground).toBe(false);

    // Adopt the 16:9 (160x90) candidate into the 4:3 (1242x924) poster slot — must succeed cleanly!
    const adopted = await host.generateAndAdoptAsset({
      projectId: beforePreview.project.projectId,
      projectSessionId: beforePreview.projectSessionId,
      slotId: "poster",
      expectedRevision: beforePreview.pointers.previewRev!,
      expectedCasVersion: beforePreview.pointers.casVersion,
      previewCandidateId: preview.candidateId,
    });
    expect(adopted.committed).toBe(true);
    expect(capturedRequests).toHaveLength(1);

    const updatedHtml = await readFile(path.join(snap.workspaceDir, "index.html"), "utf8");
    expect(updatedHtml).not.toContain("./assets/title-backdrop.png");
    expect(updatedHtml).toMatch(/\.\/assets\/poster-[0-9a-f]{10}\.png/);
    const afterAdopt = await host.getProjectState();
    const posterSlot = afterAdopt.assetsManifest!.slots.find((s) => s.slotId === "poster")!;
    expect(posterSlot.expectedWidth).toBe(160);
    expect(posterSlot.expectedHeight).toBe(90);
  });
});
