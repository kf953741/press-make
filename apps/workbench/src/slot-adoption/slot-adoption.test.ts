import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { AssetSlotEntry } from "@pressmake/protocol";
import {
  getExplicitSelectedObjectAssetSlot,
  resolveComposerQuickSlotApplyState,
} from "../creator-flow.js";
import {
  SLOT_ADOPT_MAX_IMAGE_BYTES,
  canMutateSlotAdoption,
  computeSlotAdoptionPopoverLayout,
  extractSessionReferenceImages,
  formatShortHash,
  formatSlotBytes,
  isUnverifiedInlineRejection,
  resolveExplicitStageSlot,
  validateReferenceImageDataUrlForSlot,
} from "./index.js";

const VALID_1X1_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const HERO_DRONE_SLOT: AssetSlotEntry = {
  slotId: "hero-drone",
  kind: "sprite",
  label: "主角霓虹战机",
  adoptedHash: "bb16769a2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c",
  adoptedPath: "assets/hero-drone.png",
  expectedWidth: 64,
  expectedHeight: 64,
  maxAspectDelta: 0.15,
  provenance: { source: "procedural", license: "MIT" },
};

const POSTER_SLOT: AssetSlotEntry = {
  slotId: "title-backdrop",
  kind: "poster",
  label: "开局霓虹矩阵海报",
  adoptedHash: "e48a20becd2a6976bb6bfab4579c08cb6ca04ef403c65da6d705b90cd6e32a41",
  adoptedPath: "assets/title-backdrop.png",
  expectedWidth: 160,
  expectedHeight: 90,
  maxAspectDelta: 0.25,
  provenance: { source: "procedural", license: "MIT" },
};

describe("Wave 2A-1 Slot Adoption Model, Validation, Anchoring & Craft Guardrails", () => {
  it("resolves explicit assetSlotId strictly and never guesses when assetSlotId is absent", () => {
    const explicitObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
      assetSlotId: "hero-drone",
    };
    const heuristicOnlyObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
    };

    expect(getExplicitSelectedObjectAssetSlot(explicitObj, [HERO_DRONE_SLOT, POSTER_SLOT])?.slotId).toBe("hero-drone");
    expect(getExplicitSelectedObjectAssetSlot(heuristicOnlyObj, [HERO_DRONE_SLOT, POSTER_SLOT])).toBeNull();
    expect(
      resolveExplicitStageSlot({
        selectedObject: explicitObj,
        manifestSlots: [HERO_DRONE_SLOT],
      })?.slotId,
    ).toBe("hero-drone");
    expect(
      resolveExplicitStageSlot({
        selectedObject: heuristicOnlyObj,
        manifestSlots: [HERO_DRONE_SLOT],
      }),
    ).toBeNull();
  });

  it("exposes Composer quick-apply shortcut ONLY when explicit assetSlotId is selected AND reference attachments exist", () => {
    const selectedObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
      assetSlotId: "hero-drone",
    };
    const att = {
      id: "att-1",
      name: "neon-ship.png",
      mediaType: "image/png" as const,
      dataUrl: VALID_1X1_PNG_DATA_URL,
    };

    const hiddenNoAtt = resolveComposerQuickSlotApplyState({
      selectedObject: selectedObj,
      slots: [HERO_DRONE_SLOT],
      attachments: [],
    });
    expect(hiddenNoAtt.visible).toBe(false);

    const visible = resolveComposerQuickSlotApplyState({
      selectedObject: selectedObj,
      slots: [HERO_DRONE_SLOT],
      attachments: [att],
    });
    expect(visible.visible).toBe(true);
    expect(visible.slot?.slotId).toBe("hero-drone");
    expect(visible.primaryAttachment?.id).toBe("att-1");
    expect(visible.attachmentCount).toBe(1);
  });

  it("validates static PNG/JPEG/WebP data URLs and blocks SVG/script disguises, oversized payloads, and aspect violations", () => {
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, HERO_DRONE_SLOT, { width: 64, height: 64 }),
    ).toMatchObject({ ok: true, mediaType: "image/png" });

    // SVG disguised with data:image/png;base64 prefix
    const disguisedSvg = `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64")}`;
    expect(validateReferenceImageDataUrlForSlot(disguisedSvg, HERO_DRONE_SLOT)).toEqual({
      ok: false,
      code: "invalid_format",
    });

    // Direct SVG data URL
    expect(
      validateReferenceImageDataUrlForSlot("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", HERO_DRONE_SLOT),
    ).toEqual({ ok: false, code: "invalid_format" });

    // Aspect ratio mismatch on sprite (200x50 = 4:1 vs 1:1)
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, HERO_DRONE_SLOT, { width: 200, height: 50 }),
    ).toMatchObject({
      ok: false,
      code: "aspect_mismatch",
      actualWidth: 200,
      actualHeight: 50,
      expectedWidth: 64,
      expectedHeight: 64,
    });

    // Poster allows wide 16:9 ratio
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, POSTER_SLOT, { width: 320, height: 180 }),
    ).toMatchObject({ ok: true });

    // Oversized base64 exceeding 16 MiB limit
    const hugeBase64 = "A".repeat(Math.ceil(((SLOT_ADOPT_MAX_IMAGE_BYTES + 1024) * 4) / 3));
    expect(
      validateReferenceImageDataUrlForSlot(`data:image/png;base64,${hugeBase64}`, HERO_DRONE_SLOT),
    ).toMatchObject({ ok: false, code: "too_large", maxMb: 16 });
  });

  it("clamps popover coordinates inside viewport at 1440x900 and narrow 960x720 edges without clipping", () => {
    const standard = computeSlotAdoptionPopoverLayout(
      { top: 56, bottom: 88, left: 460, right: 720, width: 260, height: 32 },
      { width: 324, height: 360 },
      { width: 1440, height: 900 },
    );
    expect(standard.placement).toBe("below");
    expect(standard.left).toBe(460);
    expect(standard.top).toBe(96);
    expect(standard.left + standard.width).toBeLessThanOrEqual(1440 - 12);
    expect(standard.top + 360).toBeLessThanOrEqual(900 - 12);

    // Near bottom-right corner -> flips above and clamps left edge
    const bottomRight = computeSlotAdoptionPopoverLayout(
      { top: 660, bottom: 690, left: 820, right: 940, width: 120, height: 30 },
      { width: 324, height: 360 },
      { width: 960, height: 720 },
    );
    expect(bottomRight.placement).toBe("above");
    expect(bottomRight.left).toBeLessThanOrEqual(960 - 324 - 12);
    expect(bottomRight.top).toBeGreaterThanOrEqual(12);
  });

  it("extracts and deduplicates session reference images from composer attachments and chat stream", () => {
    const makeContainer = (items: Array<{ src: string; alt: string }>) => ({
      querySelectorAll: () =>
        items.map((item) => ({
          getAttribute: (name: string) => (name === "src" ? item.src : name === "alt" ? item.alt : null),
          src: item.src,
          alt: item.alt,
        })),
    });

    const refs = extractSessionReferenceImages(
      makeContainer([{ src: VALID_1X1_PNG_DATA_URL, alt: "ref-ship.png" }]),
      makeContainer([
        { src: VALID_1X1_PNG_DATA_URL, alt: "duplicate.png" },
        { src: "data:image/svg+xml;base64,PHN2Zz4=", alt: "unsafe.svg" },
      ]),
    );
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ name: "ref-ship.png", source: "composer", mediaType: "image/png" });
  });

  it("enforces mutation guards, formatting helpers, Apple Craft CSS tokens, and zero innerHTML", async () => {
    expect(
      canMutateSlotAdoption({
        snapshot: null,
        projectSwitching: false,
        isAnyWriteRunning: false,
        isAbCompareActive: false,
        isSyncPending: false,
      }),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      canMutateSlotAdoption({
        snapshot: null,
        projectSwitching: false,
        isAnyWriteRunning: true,
        isAbCompareActive: false,
        isSyncPending: false,
      }),
    ).toEqual({ ok: false, reason: "busy" });

    expect(formatSlotBytes(2048)).toBe("2.0 KB");
    expect(formatShortHash("bb16769a2199f934")).toBe("bb16769a");
    expect(isUnverifiedInlineRejection("Inline image digest was not produced by a verified AI turn")).toBe(true);

    const css = await readFile(new URL("./slot-adoption.css", import.meta.url), "utf8");
    expect(css).toContain("backdrop-filter: blur(24px) saturate(180%)");
    expect(css).toContain("tabular-nums");
    expect(css).toContain('[data-theme="light"]');
    expect(css).not.toMatch(/#a855f7|#9333ea|#c026d3|#8b5cf6/i);

    const popoverTs = await readFile(new URL("./slot-adoption-popover.ts", import.meta.url), "utf8");
    const modelTs = await readFile(new URL("./slot-adoption-model.ts", import.meta.url), "utf8");
    expect(popoverTs).not.toMatch(/\.innerHTML\s*=/);
    expect(modelTs).not.toMatch(/\.innerHTML\s*=/);
  });
});
