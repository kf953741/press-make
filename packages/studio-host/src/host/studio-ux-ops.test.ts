import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ART_RECIPE_FAMILY_IDS, ReplayBookmarkSchema } from "@pressmake/protocol";
import { createRuntimeSession } from "@pressmake/three-runtime/runtime-session";
import { StudioHost } from "../host.js";
import { createFixedVersionSharePayload, StatefulShareFeedbackService } from "../share/index.js";

describe("StudioHost Phase 2/3 thin Studio UX RPCs", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tmpDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves planFastFirstPlayable, listArtRecipes, and listExportTargetsGrouped statelessly", () => {
    const host = new StudioHost({
      playtest: {
        suiteVersion: "unit-test",
        run: async () => {
          throw new Error("not used");
        },
      },
    });

    const plan = host.planFastFirstPlayable({
      prompt: "做一款海边卡丁车漂移竞速，包含 6 条赛道，不要微交易",
    });
    expect(["capability_composition", "hybrid_new_rules"]).toContain(plan.creationLane);
    expect(plan.matchedCapabilityPacks).toContain("action-driving");
    expect(plan.intentRecord.stagedDelivery.hasDeferredExplicitScope).toBe(true);
    expect(plan.deferredAsyncDoc.blocksFirstPlayable).toBe(false);

    const recipes = host.listArtRecipes();
    expect(recipes.recipes.map((r) => r.family)).toEqual([...ART_RECIPE_FAMILY_IDS]);

    const grouped = host.listExportTargetsGrouped();
    expect(grouped.coreWeb.map((c) => c.id)).toEqual([
      "fixed-link-qr",
      "itch-zip",
      "single-file-html",
    ]);
    expect(grouped.advancedExtensions.playableAds).toHaveLength(9);
    expect(grouped.advancedExtensions.platformScaffolds).toHaveLength(4);
    expect(grouped.advancedExtensions.platformScaffolds.every((p) => p.maturity === "scaffold")).toBe(true);
    expect(grouped.defaultExpandedGroups).toEqual(["core_web"]);
    expect(grouped.defaultCollapsedGroups).toEqual(["advanced_extensions"]);
  });

  it("applies ArtRecipe via Phase 1 EditCommand with undo, runs deterministic zero-wall-clock Feel A/B replay, reports honest 4-layer qualification, and imports stateful feedback", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-ux-ops-"));
    tmpDirs.push(root);
    const projectDir = path.join(root, "coastal-kart");

    const host = new StudioHost({
      playtest: {
        suiteVersion: "unit-test",
        run: async () => {
          throw new Error("not used");
        },
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Coastal Kart",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const scope = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };

      // 1. Apply ArtRecipe via Phase 1 EditCommand + verify real Undo!
      await expect(host.applyArtRecipe({ ...scope, recipeId: "sunlit-craft-ceramic" }))
        .rejects.toThrow(/未声明/);
      const initial = await host.getCreatorSessionState(scope);
      const declared = await host.getCreatorSessionState({
        ...scope,
        projectSessionEpoch: initial.projectSessionEpoch,
        syncEntities: [{
          objectId: "world-art-recipe",
          kind: "art_recipe",
          label: "视觉家族",
          editableProps: [{
            key: "artRecipeId",
            type: "string",
            group: "material",
            defaultValue: "original",
            options: ["original", ...ART_RECIPE_FAMILY_IDS],
            applyPolicy: "live",
          }],
          props: { artRecipeId: "original" },
        }],
      });
      const applied = await host.applyArtRecipe({
        ...scope,
        recipeId: "sunlit-craft-ceramic",
        projectSessionEpoch: declared.projectSessionEpoch,
        expectedDocumentRevision: declared.documentRevision,
      });
      expect(applied.result.status).toBe("accepted");
      expect(applied.recipe.family).toBe("sunlit-craft-ceramic");
      expect(applied.snapshot.canUndo).toBe(true);
      const artEntityAfter = applied.snapshot.documentView.entities.find(
        (e) => e.entityId === "world-art-recipe",
      );
      expect(artEntityAfter?.props.artRecipeId).toBe("sunlit-craft-ceramic");
      const stale = await host.applyArtRecipe({
        ...scope,
        recipeId: "atmospheric-twilight-noir",
        projectSessionEpoch: declared.projectSessionEpoch,
        expectedDocumentRevision: declared.documentRevision,
      });
      expect(stale.result.rejectionCode).toBe("REVISION_CONFLICT");

      const undone = await host.undoEditCommand({ ...scope });
      expect(undone.result.status).toBe("accepted");
      const artEntityUndone = undone.snapshot.documentView.entities.find(
        (e) => e.entityId === "world-art-recipe",
      );
      expect(artEntityUndone?.props.artRecipeId).toBe("original");
      const redone = await host.redoEditCommand(scope);
      expect(redone.result.normalizedPatch?.artRecipeId).toBe("sunlit-craft-ceramic");
      const restored = await host.dispatchEditCommand({ ...scope, command: {
        operationId: "reset-authored-style",
        projectSessionEpoch: declared.projectSessionEpoch,
        expectedDocumentRevision: redone.snapshot.documentRevision,
        target: { kind: "material", entityId: "world-art-recipe" },
        patch: { artRecipeId: "original" },
        applyPolicy: "live",
        source: "inspector",
      } });
      expect(restored.result.normalizedPatch).toEqual({ artRecipeId: "original" });
      expect((await host.undoEditCommand(scope)).result.normalizedPatch).toEqual({ artRecipeId: "sunlit-craft-ceramic" });

      // 2. Zero-wall-clock deterministic Feel A/B replay from fixed bookmark
      const replay = await host.runFeelABReplay({
        ...scope,
        bookmarkId: "bm-corner-drift",
        variantA: { turnRate: 2.0 },
        variantB: { turnRate: 4.5 },
      });
      expect(replay.deterministic).toBe(true);
      expect(replay.totalTicks).toBeGreaterThan(50);
      expect(replay.metrics.length).toBeGreaterThanOrEqual(4);
      expect(replay.metrics.some((m) => Math.abs(m.delta) > 0)).toBe(true);
      const replayAgain = await host.runFeelABReplay({
        ...scope,
        bookmarkId: "bm-corner-drift",
        variantA: { turnRate: 2.0 },
        variantB: { turnRate: 4.5 },
      });
      expect(replayAgain.metrics).toEqual(replay.metrics);
      await expect(host.runFeelABReplay({
        ...scope,
        bookmarkId: "bm-corner-drift",
        variantA: { enemySpawnBudget: 1 },
        variantB: { enemySpawnBudget: 2 },
      })).rejects.toThrow(/没有与书签能力基准对应的声明/);

      // 3. Honest Four-Layer Qualification report (never claims real target device or blind human passed)
      const qual = await host.getQualificationReport({ ...scope });
      expect(qual.layers.target_device_budget.status).toBe("unverified_on_target_device");
      expect(qual.layers.human_preference.status).toBe("unverified");
      expect(qual.highQualityBadge.eligible).toBe(false);

      // 4. public_static share fails closed when no hosting credentials/receipt exist
      await expect(
        host.createStatefulShareBundle({ ...scope, channel: "public_static" }),
      ).rejects.toThrow(/public_static sharing requires/i);

      // 5. Stateful feedback import maps directly to CreatorSession context & editable targets
      const service = new StatefulShareFeedbackService({ workspaceDir: projectDir });
      await service.loadFromDisk();
      const share = await service.registerSharePayload(createFixedVersionSharePayload({
        channel: "lan_qr",
        projectId: scope.projectId,
        projectTitle: "Coastal Kart",
        shareCheckpointId: "v1",
        documentRevision: 0,
        artifactDigest: "a".repeat(64),
        lanUrl: "http://192.168.1.20:4123/preview/",
        targetDeviceProfile: "ios_safari_min",
      }));
      const runtimeSession = createRuntimeSession({ projectSessionEpoch: 1 });
      runtimeSession.load(
        {
          schemaVersion: 1,
          projectId: scope.projectId,
          documentRevision: 0,
          seed: 101,
          entities: [
            {
              entityId: "world-art-recipe",
              sceneId: "main",
              label: "Visual Family",
              kind: "art_recipe",
              props: {},
            },
          ],
        },
        [],
      );
      for (let i = 0; i < 15; i++) runtimeSession.step([]);
      const trustedBookmark = runtimeSession.createBookmark("core_action", "1号弯", "bm-turn-1");
      await service.registerShareBookmark(share.shareId, "main", trustedBookmark.bookmarkId, runtimeSession);
      const feedback = {
          schemaVersion: 1 as const,
          feedbackId: "fb-host-1",
          shareId: share.shareId,
          shareCheckpointId: share.shareCheckpointId,
          artifactDigest: share.artifactDigest,
          sceneId: "main",
          entityId: "world-art-recipe",
          replayBookmark: ReplayBookmarkSchema.parse(trustedBookmark),
          deviceProfile: "ios_safari_min" as const,
          category: "feel_issue" as const,
          note: "转向响应 <em>稍慢</em> & 回正生硬。",
          submittedAt: "2026-12-01T00:00:00.000Z",
      };
      await expect(host.importShareFeedback({ ...scope, feedback: "{broken" })).rejects.toThrow(/JSON/);
      await expect(host.importShareFeedback({ ...scope, feedback: { ...feedback, shareId: "foreign-project-share" } }))
        .rejects.toThrow(/未在当前项目登记/);
      await expect(host.importShareFeedback({ ...scope, feedback: { ...feedback, artifactDigest: "b".repeat(64) } }))
        .rejects.toThrow(/does not match registered share artifactDigest/);
      const imported = await host.importShareFeedback({ ...scope, feedback });
      expect(imported.focusedSceneId).toBe("main");
      expect(imported.focusedEntityId).toBe("world-art-recipe");
      expect(imported.bookmarkId).toBe("bm-turn-1");
      expect(imported.candidateEditableTargets.length).toBeGreaterThan(0);
      expect(imported.stored.feedback.note).toBe(feedback.note);
      await expect(host.importShareFeedback({ ...scope, feedback: { ...feedback, note: "changed" } }))
        .rejects.toThrow(/此反馈编号已用于另一份载荷/);
      const parallel = await Promise.all(["parallel-1", "parallel-2"].map((feedbackId) =>
        host.importShareFeedback({ ...scope, feedback: { ...feedback, feedbackId } })));
      expect(parallel.at(-1)?.allFeedbacks).toHaveLength(3);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});
