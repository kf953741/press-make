import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LiveGrowthBubbleKindSchema,
  LiveGrowthBubblePayloadSchema,
  LiveGrowthEventSchema,
  LiveGrowthStageKindSchema,
  LivePreviewProbeStateSchema,
  type GrowthMilestoneEntry,
} from "./index.js";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_DIGEST = "a".repeat(64);
const NOW_ISO = "2026-12-08T02:00:00.000Z";

describe("@pressmake/protocol — live-growth contract", () => {
  it("keeps live-growth.ts browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "live-growth.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("validates all stage kinds, probe states, and bubble kinds", () => {
    for (const stage of ["graybox", "gameplay", "model3d", "vfx_audio", "polish", "update"]) {
      expect(LiveGrowthStageKindSchema.parse(stage)).toBe(stage);
    }
    for (const state of ["idle", "probing", "editing_in_progress", "live_ready"]) {
      expect(LivePreviewProbeStateSchema.parse(state)).toBe(state);
    }
    for (const kind of ["image", "model3d", "vfx", "audio_sfx", "audio_music", "playtest_screenshot"]) {
      expect(LiveGrowthBubbleKindSchema.parse(kind)).toBe(kind);
    }
  });

  it("validates all 3 LiveGrowthEventSchema variants", () => {
    const building = LiveGrowthEventSchema.parse({
      type: "live_preview_building",
      probeState: "editing_in_progress",
      message: "正在编写多文件改动...",
      changedFiles: ["src/main.ts", "src/player.ts"],
      keepingLastGood: true,
      timestamp: NOW_ISO,
    });
    expect(building.type).toBe("live_preview_building");

    const updated = LiveGrowthEventSchema.parse({
      type: "live_preview_updated",
      candidateId: VALID_UUID,
      artifactDigestHex: VALID_DIGEST,
      milestoneIndex: 1,
      stageKind: "graybox",
      badgeLabel: "✨ 亮屏骨架已就绪 · 可直接试玩",
      milestoneLabel: "亮屏骨架",
      changedFiles: ["src/main.ts"],
      buildDurationMs: 142,
      muteByDefault: true,
      thumbnailDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      timestamp: NOW_ISO,
    });
    expect(updated.type).toBe("live_preview_updated");

    const vfxBubble = LiveGrowthEventSchema.parse({
      type: "live_growth_bubble",
      bubble: {
        bubbleId: "bubble-vfx-1",
        kind: "vfx",
        title: "技能特效已接入",
        subtitle: "crescent-slash · 3 图层",
        relPath: "src/vfx/slash.vfx.json",
        mimeType: "application/json",
        vfxSummary: {
          recipeId: "crescent-slash",
          surfaceMode: "daylight",
          layerCount: 3,
          palette: ["#2b0d59", "#9b4dff", "#e8c7ff"],
        },
        timestamp: NOW_ISO,
      },
    });
    expect(vfxBubble.type).toBe("live_growth_bubble");

    const modelBubble = LiveGrowthEventSchema.parse({
      type: "live_growth_bubble",
      bubble: {
        bubbleId: "bubble-glb-1",
        kind: "model3d",
        title: "3D 模型已上线",
        subtitle: "hero.glb · 12.4k 三角面",
        relPath: "assets/models/hero.glb",
        mimeType: "model/gltf-binary",
        model3dSummary: {
          triangles: 12400,
          meshes: 4,
          animations: 2,
          bytes: 245000,
        },
        timestamp: NOW_ISO,
      },
    });
    expect(modelBubble.type).toBe("live_growth_bubble");

    const audioBubble = LiveGrowthEventSchema.parse({
      type: "live_growth_bubble",
      bubble: {
        bubbleId: "bubble-sfx-1",
        kind: "audio_sfx",
        title: "交互音效已接入",
        subtitle: "jump.wav · 0.6s · WAV",
        relPath: "assets/audio/jump.wav",
        mimeType: "audio/wav",
        audioDataUrl: "data:audio/wav;base64,UklGRg==",
        durationSec: 0.6,
        timestamp: NOW_ISO,
      },
    });
    expect(audioBubble.type).toBe("live_growth_bubble");

    const entry: GrowthMilestoneEntry = {
      id: `cand:${VALID_UUID}`,
      source: "live_candidate",
      order: 1,
      stageKind: "graybox",
      label: "亮屏骨架",
      candidateId: VALID_UUID,
      turnToken: "turn-1",
      artifactDigestHex: VALID_DIGEST,
      createdAt: NOW_ISO,
      canRollback: false,
    };
    expect(entry.source).toBe("live_candidate");
  });

  it("rejects malformed live-growth payloads", () => {
    // Non-UUID candidateId
    expect(
      LiveGrowthEventSchema.safeParse({
        type: "live_preview_updated",
        candidateId: "not-a-uuid",
        artifactDigestHex: VALID_DIGEST,
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "ok",
        milestoneLabel: "ok",
        changedFiles: [],
        buildDurationMs: 10,
        muteByDefault: true,
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Invalid artifactDigestHex length
    expect(
      LiveGrowthEventSchema.safeParse({
        type: "live_preview_updated",
        candidateId: VALID_UUID,
        artifactDigestHex: "abc",
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "ok",
        milestoneLabel: "ok",
        changedFiles: [],
        buildDurationMs: 10,
        muteByDefault: true,
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Non-positive milestoneIndex
    expect(
      LiveGrowthEventSchema.safeParse({
        type: "live_preview_updated",
        candidateId: VALID_UUID,
        artifactDigestHex: VALID_DIGEST,
        milestoneIndex: 0,
        stageKind: "graybox",
        badgeLabel: "ok",
        milestoneLabel: "ok",
        changedFiles: [],
        buildDurationMs: 10,
        muteByDefault: true,
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Invalid probeState on live_preview_building
    expect(
      LiveGrowthEventSchema.safeParse({
        type: "live_preview_building",
        probeState: "idle",
        message: "bad",
        keepingLastGood: false,
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Oversized thumbnailDataUrl
    expect(
      LiveGrowthBubblePayloadSchema.safeParse({
        bubbleId: "b-oversize",
        kind: "image",
        title: "too big",
        thumbnailDataUrl: `data:image/png;base64,${"A".repeat(320_001)}`,
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Too many palette swatches (> 6)
    expect(
      LiveGrowthBubblePayloadSchema.safeParse({
        bubbleId: "b-vfx-many",
        kind: "vfx",
        title: "vfx",
        vfxSummary: {
          recipeId: "r1",
          layerCount: 2,
          palette: ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666", "#777777"],
        },
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);

    // Negative model3d metrics
    expect(
      LiveGrowthBubblePayloadSchema.safeParse({
        bubbleId: "b-glb-neg",
        kind: "model3d",
        title: "bad model",
        model3dSummary: { triangles: -1, meshes: 1, animations: 0, bytes: 10 },
        timestamp: NOW_ISO,
      }).success,
    ).toBe(false);
  });
});
