import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ART_RECIPE_FAMILY_IDS } from "@pressmake/protocol";
import { StudioHost } from "../host.js";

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
      const applied = await host.applyArtRecipe({
        ...scope,
        recipeId: "sunlit-craft-ceramic",
      });
      expect(applied.result.status).toBe("accepted");
      expect(applied.recipe.family).toBe("sunlit-craft-ceramic");
      expect(applied.snapshot.canUndo).toBe(true);
      const artEntityAfter = applied.snapshot.documentView.entities.find(
        (e) => e.entityId === "world-art-recipe",
      );
      expect(artEntityAfter?.props.artRecipeId).toBe("sunlit-craft-ceramic");

      const undone = await host.undoEditCommand({ ...scope });
      expect(undone.result.status).toBe("accepted");
      const artEntityUndone = undone.snapshot.documentView.entities.find(
        (e) => e.entityId === "world-art-recipe",
      );
      expect(artEntityUndone?.props.artRecipeId).not.toBe("sunlit-craft-ceramic");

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
      const imported = await host.importShareFeedback({
        ...scope,
        feedback: {
          schemaVersion: 1,
          feedbackId: "fb-host-1",
          shareId: "share-ext-1",
          shareCheckpointId: "chk-draft-r0",
          artifactDigest: "a".repeat(64),
          sceneId: "main",
          entityId: "world-art-recipe",
          replayBookmark: {
            schemaVersion: 1,
            bookmarkId: "bm-turn-1",
            label: "1号弯",
            milestone: "core_action",
            seed: 101,
            rngState: 7,
            tick: 15,
            elapsedSec: 0.25,
            documentRevision: 1,
            paramValues: {},
            entityProps: {},
            moduleSnapshots: {},
          },
          deviceProfile: "ios_safari_min",
          category: "feel_issue",
          note: "转向响应稍微慢了一点",
          submittedAt: "2026-12-01T00:00:00.000Z",
        },
      });
      expect(imported.focusedSceneId).toBe("main");
      expect(imported.focusedEntityId).toBe("world-art-recipe");
      expect(imported.bookmarkId).toBe("bm-turn-1");
      expect(imported.candidateEditableTargets.length).toBeGreaterThan(0);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});
