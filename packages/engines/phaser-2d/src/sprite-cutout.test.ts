import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { AssetsManifestSchema } from "@pressmake/protocol";
import {
  chromaKeyCutoutRgba,
  inspectSpriteComponents,
  normalizeSpriteFrameRgba,
  removeDisconnectedDebrisRgba,
  type RgbaImage,
} from "./sprite-cutout.js";
import pixelConfig from "../templates/pixel-dash/src/config.json";
import {
  PixelDashSim,
  PLAYER_HALF_H,
  SPRING_TOTAL_ANIM_TICKS,
  getJumpPadVisualState,
  type DashTuningValues,
} from "../templates/pixel-dash/src/game/sim.js";
import {
  HERO_MAX_TILT_RAD,
  resolveHeroAnimState,
  resolveJumpPadTextureKey,
} from "../templates/pixel-dash/src/game/phaserScene.js";

vi.mock("phaser", () => ({ default: { Scene: class {} } }));

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PIXEL_DASH_DIR = path.resolve(THIS_DIR, "../templates/pixel-dash");

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgba8Png(buf: Buffer): RgbaImage {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error("Not a PNG");
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error(`Unsupported PNG colorType ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + x]!;
      const a = x >= bpp ? recon[dstRow + x - bpp]! : 0;
      const b = y > 0 ? recon[dstRow - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp]! : 0;
      let outVal = val;
      if (f === 1) outVal = (val + a) & 0xff;
      else if (f === 2) outVal = (val + b) & 0xff;
      else if (f === 3) outVal = (val + ((a + b) >> 1)) & 0xff;
      else if (f === 4) outVal = (val + paeth(a, b, c)) & 0xff;
      recon[dstRow + x] = outVal;
    }
  }
  if (bpp === 4) return { width, height, rgba: recon };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i]!;
    rgba[j + 1] = recon[i + 1]!;
    rgba[j + 2] = recon[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

function makeSolidImage(w: number, h: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return { width: w, height: h, rgba };
}

function fillRect(
  img: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const i = (y * img.width + x) * 4;
      img.rgba[i] = r;
      img.rgba[i + 1] = g;
      img.rgba[i + 2] = b;
      img.rgba[i + 3] = a;
    }
  }
}

describe("@pressmake/engine-phaser-2d — sprite chroma-key cutout, interior holes & debris denoise", () => {
  it("clears both border magenta and enclosed interior magenta holes while preserving crimson scarf and orange fur", () => {
    const img = makeSolidImage(32, 32, 255, 0, 255, 255);
    // Hollow orange + crimson frame with an enclosed 6x6 magenta interior hole
    fillRect(img, 6, 6, 20, 20, 240, 128, 42, 255); // orange fox fur
    fillRect(img, 8, 8, 16, 4, 210, 32, 48, 255);   // crimson scarf
    fillRect(img, 13, 13, 6, 6, 255, 0, 255, 255);  // enclosed interior magenta hole
    // Add 1px magenta JPEG halo pixel on the outer rim
    fillRect(img, 5, 10, 1, 1, 205, 42, 198, 255);

    const cut = chromaKeyCutoutRgba(img, { removeInteriorHoles: true, despill: true });
    expect(cut.borderRemovedPixels).toBeGreaterThan(400);
    expect(cut.interiorHoleCount).toBe(1);
    expect(cut.interiorHolePixelsRemoved).toBe(36);

    const alphaAt = (x: number, y: number) => cut.image.rgba[(y * img.width + x) * 4 + 3]!;
    const rgbAt = (x: number, y: number) => {
      const i = (y * img.width + x) * 4;
      return [cut.image.rgba[i]!, cut.image.rgba[i + 1]!, cut.image.rgba[i + 2]!];
    };

    // Exterior corner and enclosed interior hole are both 100% transparent
    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(15, 15)).toBe(0);
    // Magenta rim fringe was cleaned
    expect(alphaAt(5, 10)).toBe(0);
    // Crimson scarf and orange fur survived completely intact!
    expect(alphaAt(10, 9)).toBe(255);
    expect(rgbAt(10, 9)).toEqual([210, 32, 48]);
    expect(alphaAt(8, 20)).toBe(255);
    expect(rgbAt(8, 20)).toEqual([240, 128, 42]);
  });

  it("removes floating disconnected debris (<1.5% of main component) and preserves main subject", () => {
    const img = makeSolidImage(64, 64, 0, 0, 0, 0);
    // Main subject: 24x24 = 576 px
    fillRect(img, 20, 20, 24, 24, 230, 110, 40, 255);
    // Floating red scarf speck in sky: 2x3 = 6 px (~1.04% < 1.5%)
    fillRect(img, 4, 3, 2, 3, 210, 30, 45, 255);
    // Tiny 2px chroma speck
    fillRect(img, 58, 8, 2, 1, 200, 40, 190, 255);

    const before = inspectSpriteComponents(img, { minComponentAreaRatio: 0.015 });
    expect(before.componentCount).toBe(3);
    expect(before.debrisComponents).toHaveLength(2);

    const cleaned = removeDisconnectedDebrisRgba(img, { minComponentAreaRatio: 0.015 });
    expect(cleaned.removedComponentCount).toBe(2);
    expect(cleaned.removedPixelCount).toBe(8);
    expect(cleaned.remainingComponentCount).toBe(1);

    const after = inspectSpriteComponents(cleaned.image, { minComponentAreaRatio: 0.015 });
    expect(after.componentCount).toBe(1);
    expect(after.debrisComponents).toEqual([]);
    expect(after.largestComponentArea).toBe(576);
  });

  it("normalizes frames of different raw sizes onto an identical canvas and bottom-center baseline", () => {
    const tall = makeSolidImage(60, 80, 0, 0, 0, 0);
    fillRect(tall, 15, 10, 30, 60, 240, 120, 40, 255);
    const short = makeSolidImage(40, 50, 0, 0, 0, 0);
    fillRect(short, 10, 5, 20, 30, 240, 120, 40, 255);

    const normA = normalizeSpriteFrameRgba(tall, {
      canvasWidth: 64,
      canvasHeight: 64,
      targetSubjectHeight: 48,
      anchor: "bottom-center",
      bottomMargin: 2,
    });
    const normB = normalizeSpriteFrameRgba(short, {
      canvasWidth: 64,
      canvasHeight: 64,
      targetSubjectHeight: 48,
      anchor: "bottom-center",
      bottomMargin: 2,
    });

    expect(normA.placedBBox?.maxY).toBe(61);
    expect(normB.placedBBox?.maxY).toBe(61);
    expect(normA.placedBBox?.height).toBe(48);
    expect(normB.placedBBox?.height).toBe(48);
  });
});

describe("Pixel Dash — sprite quality, spring bounce physics & hero animation state machine", () => {
  it("ships zero-debris, hole-free, manifest-verified sprites with unified hero and jump-pad baselines", async () => {
    const manifestRaw = await readFile(path.join(PIXEL_DASH_DIR, "src/assets.manifest.json"), "utf8");
    const manifest = AssetsManifestSchema.parse(JSON.parse(manifestRaw));

    const heroBBoxes: Array<{ slotId: string; maxY: number; height: number; width: number }> = [];
    const padBBoxes: Record<string, { minX: number; maxX: number; maxY: number; height: number; width: number }> = {};

    for (const slot of manifest.slots) {
      const absPath = path.join(PIXEL_DASH_DIR, slot.adoptedPath);
      const bytes = await readFile(absPath);
      const sha = createHash("sha256").update(bytes).digest("hex");
      expect(sha, `SHA-256 mismatch for ${slot.slotId}`).toBe(slot.adoptedHash);

      if (slot.kind !== "sprite") continue;

      const decoded = decodeRgba8Png(bytes);
      expect(decoded.width, `Width mismatch for ${slot.slotId}`).toBe(slot.expectedWidth);
      expect(decoded.height, `Height mismatch for ${slot.slotId}`).toBe(slot.expectedHeight);

      // Zero disconnected floating debris (<1.5% primary component area)
      const compReport = inspectSpriteComponents(decoded, { minComponentAreaRatio: 0.015 });
      expect(compReport.debrisComponents, `Floating debris in ${slot.slotId}`).toEqual([]);
      expect(compReport.componentCount, `Disconnected fragments in ${slot.slotId}`).toBe(1);
      expect(compReport.opaqueBBox).not.toBeNull();

      // Zero pure-magenta interior cutout leaks remaining
      let pureMagentaPixels = 0;
      for (let i = 0; i < decoded.rgba.length; i += 4) {
        const a = decoded.rgba[i + 3]!;
        if (a <= 16) continue;
        const r = decoded.rgba[i]!;
        const g = decoded.rgba[i + 1]!;
        const b = decoded.rgba[i + 2]!;
        if (Math.min(r, b) >= 150 && Math.min(r, b) - g >= 70 && Math.abs(r - b) <= 60) {
          pureMagentaPixels++;
        }
      }
      expect(pureMagentaPixels, `Residual magenta pixels in ${slot.slotId}`).toBe(0);

      if (slot.slotId.startsWith("hero-fox")) {
        expect(decoded.width).toBe(192);
        expect(decoded.height).toBe(128);
        heroBBoxes.push({
          slotId: slot.slotId,
          maxY: compReport.opaqueBBox!.maxY,
          height: compReport.opaqueBBox!.height,
          width: compReport.opaqueBBox!.width,
        });
      }

      if (slot.slotId.startsWith("jump-pad")) {
        expect(decoded.width).toBe(88);
        expect(decoded.height).toBe(140);
        padBBoxes[slot.slotId] = {
          minX: compReport.opaqueBBox!.minX,
          maxX: compReport.opaqueBBox!.maxX,
          maxY: compReport.opaqueBBox!.maxY,
          height: compReport.opaqueBBox!.height,
          width: compReport.opaqueBBox!.width,
        };
      }
    }

    // All 11 hero frames (idle-0..1, run-0..5, jump, fall, dash) share exact bottom baseline
    expect(heroBBoxes).toHaveLength(11);
    const heroBaselines = new Set(heroBBoxes.map((b) => b.maxY));
    expect(heroBaselines.size).toBe(1);
    expect([...heroBaselines][0]).toBe(125);

    // All 3 jump-pad frames share identical baseplate width, horizontal alignment & bottom baseline
    expect(Object.keys(padBBoxes).sort()).toEqual(["jump-pad", "jump-pad-compressed", "jump-pad-extended"]);
    const idlePad = padBBoxes["jump-pad"]!;
    const compPad = padBBoxes["jump-pad-compressed"]!;
    const extPad = padBBoxes["jump-pad-extended"]!;
    expect(compPad.maxY).toBe(idlePad.maxY);
    expect(extPad.maxY).toBe(idlePad.maxY);
    expect(compPad.minX).toBe(idlePad.minX);
    expect(extPad.minX).toBe(idlePad.minX);
    expect(compPad.maxX).toBe(idlePad.maxX);
    expect(extPad.maxX).toBe(idlePad.maxX);
    expect(compPad.height).toBeLessThan(idlePad.height);
    expect(extPad.height).toBeGreaterThan(idlePad.height * 1.5);
  });

  it("launches the hero high and upright off a jump pad (even without holding Jump) and cycles compressed -> extended -> idle", () => {
    const sim = new PixelDashSim(pixelConfig.values as DashTuningValues, 42);
    sim.start();

    const pad = sim.state.jumpPads[0]!;
    // Place hero walking right onto spring-1 without pressing Jump
    sim.state.player.x = pad.x - 4;
    sim.state.player.y = pad.y - PLAYER_HALF_H;
    sim.state.player.vx = 180;
    sim.state.player.vy = 0;
    sim.state.player.grounded = true;

    const startY = sim.state.player.y;
    const hitEvents = sim.step({ left: false, right: false, jump: false, dash: false });
    expect(hitEvents).toContainEqual(expect.objectContaining({ event: "boost", cue: "spring" }));
    expect(sim.state.player.grounded).toBe(false);
    expect(sim.state.player.vy).toBe(-pad.power);
    expect(sim.state.player.flipTicksLeft).toBe(0);
    expect(pad.compressTicks).toBe(SPRING_TOTAL_ANIM_TICKS);
    expect(getJumpPadVisualState(pad)).toBe("compressed");
    expect(resolveJumpPadTextureKey(getJumpPadVisualState(pad))).toBe("jump-pad-compressed");

    const seenPadStates = new Set<string>([getJumpPadVisualState(pad)]);
    let highestY = sim.state.player.y;
    let sawJumpPose = false;
    let sawFallPose = false;

    // Step 60 ticks with NO jump key held — spring must still rocket the hero >160px upward!
    for (let i = 0; i < 60; i++) {
      sim.step({ left: false, right: false, jump: false, dash: false });
      seenPadStates.add(getJumpPadVisualState(pad));
      if (sim.state.player.y < highestY) highestY = sim.state.player.y;
      const anim = resolveHeroAnimState(sim.state.player, i / 60, 0);
      expect(Math.abs(anim.rotationRad)).toBeLessThanOrEqual(HERO_MAX_TILT_RAD);
      if (anim.state === "jump") {
        expect(anim.textureKey).toBe("hero-fox-jump");
        sawJumpPose = true;
      }
      if (anim.state === "fall") {
        expect(anim.textureKey).toBe("hero-fox-fall");
        sawFallPose = true;
      }
    }

    const verticalGainPx = startY - highestY;
    expect(verticalGainPx).toBeGreaterThan(180);
    expect(seenPadStates).toEqual(new Set(["compressed", "extended", "idle"]));
    expect(sawJumpPose).toBe(true);
    expect(sawFallPose).toBe(true);
  });

  it("drives Idle (2-frame), Run (6-frame), Jump, Fall, and Dash hero animation states cleanly", () => {
    const basePlayer = {
      vx: 0,
      vy: 0,
      facing: 1 as const,
      grounded: true,
      dashTicksLeft: 0,
      dashDirY: 0,
      wallSlideDir: 0 as const,
    };

    // Idle alternates hero-fox <-> hero-fox-idle-1 with 0 rotation
    const idleA = resolveHeroAnimState(basePlayer, 0.0, 0);
    const idleB = resolveHeroAnimState(basePlayer, 0.45, 0);
    expect(idleA).toEqual({ state: "idle", textureKey: "hero-fox", frameIndex: 0, rotationRad: 0 });
    expect(idleB).toEqual({ state: "idle", textureKey: "hero-fox-idle-1", frameIndex: 1, rotationRad: 0 });

    // Run cycles through all 6 distinct frames hero-fox-run-0..5
    const runKeys = [0, 1, 2, 3, 4, 5].map(
      (phase) => resolveHeroAnimState({ ...basePlayer, vx: 260 }, 0, phase).textureKey,
    );
    expect(runKeys).toEqual([
      "hero-fox-run-0",
      "hero-fox-run-1",
      "hero-fox-run-2",
      "hero-fox-run-3",
      "hero-fox-run-4",
      "hero-fox-run-5",
    ]);

    // Jump, Fall, Dash states stay upright within ±0.12 rad
    const jumpAnim = resolveHeroAnimState({ ...basePlayer, grounded: false, vx: 240, vy: -520 }, 0, 0);
    expect(jumpAnim.state).toBe("jump");
    expect(jumpAnim.textureKey).toBe("hero-fox-jump");
    expect(Math.abs(jumpAnim.rotationRad)).toBeLessThanOrEqual(HERO_MAX_TILT_RAD);

    const fallAnim = resolveHeroAnimState({ ...basePlayer, grounded: false, vx: -240, vy: 360 }, 0, 0);
    expect(fallAnim.state).toBe("fall");
    expect(fallAnim.textureKey).toBe("hero-fox-fall");
    expect(Math.abs(fallAnim.rotationRad)).toBeLessThanOrEqual(HERO_MAX_TILT_RAD);

    const dashAnim = resolveHeroAnimState({ ...basePlayer, grounded: false, dashTicksLeft: 6, dashDirY: -1 }, 0, 0);
    expect(dashAnim.state).toBe("dash");
    expect(dashAnim.textureKey).toBe("hero-fox-dash");
    expect(Math.abs(dashAnim.rotationRad)).toBeLessThanOrEqual(HERO_MAX_TILT_RAD);
  });
});
