import { describe, expect, it } from "vitest";
import { encodePngRgba, type DecodedRgbaImage } from "./media-workshop.js";
import {
  analyzeNineSliceFrame,
  buildUiSkinDescriptor,
  computeNineSliceDrawRects,
  inspectUiAssetAlpha,
  prepareTransparentUiAsset,
} from "./ui-skin-processor.js";

function makeRgba(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): DecodedRgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return { width, height, rgba };
}

function makeCleanNineSliceFrame(width = 64, height = 64, corner = 12, border = 6): DecodedRgbaImage {
  return makeRgba(width, height, (x, y) => {
    const inCorner =
      (x < corner && y < corner) ||
      (x >= width - corner && y < corner) ||
      (x < corner && y >= height - corner) ||
      (x >= width - corner && y >= height - corner);
    const inOuterMargin = x < 2 || y < 2 || x >= width - 2 || y >= height - 2;
    if (inOuterMargin) return [0, 0, 0, 0];
    if (inCorner) {
      // Corner rivets / gold filigree ornament
      const rivet = ((x === 5 || x === width - 6) && (y === 5 || y === height - 6));
      return rivet ? [245, 224, 150, 255] : [200, 162, 84, 255];
    }
    const inBorder = x < border || y < border || x >= width - border || y >= height - border;
    if (inBorder) {
      return [176, 140, 74, 255];
    }
    // Quiet uniform semi-dark interior ready for live localized text
    return [24, 28, 36, 228];
  });
}

describe("ui-skin-processor — Native-Alpha Preservation, Chroma Despill & 9-Slice Validation", () => {
  it("preserves native-alpha PNG verbatim without double-keying semitransparent edges", () => {
    const native = makeRgba(48, 48, (x, y) => {
      const dist = Math.hypot(x - 24, y - 24);
      if (dist > 18) return [0, 0, 0, 0];
      if (dist > 14) return [240, 210, 120, 110]; // soft glow
      return [215, 92, 58, 255];
    });
    const rawPng = encodePngRgba(native);
    const res = prepareTransparentUiAsset(rawPng);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.alphaMode).toBe("native-alpha");
    expect(res.preservedNativeAlpha).toBe(true);
    expect(res.backgroundRemoved).toBe(false);
    // Exact byte-for-byte preservation when trimNativeAlpha is false
    expect(res.pngBuffer.equals(rawPng)).toBe(true);
    // Glow pixel alpha stayed intact (110)
    expect(res.image.rgba[(24 * 48 + 40) * 4 + 3]).toBe(110);
  });

  it("keys opaque green-screen and magenta chroma backdrops with conservative despill & guard trim", () => {
    // Green chroma backdrop with 1px green-tinted fringe on rim
    const green = makeRgba(56, 56, (x, y) => {
      if (x < 10 || x >= 46 || y < 10 || y >= 46) return [0, 255, 0, 255];
      if (x === 10 || x === 45 || y === 10 || y === 45) return [100, 190, 80, 255]; // green spill rim
      return [200, 120, 80, 255];
    });
    const greenRes = prepareTransparentUiAsset(encodePngRgba(green), { guardMarginPx: 2 });
    expect(greenRes.ok).toBe(true);
    if (!greenRes.ok) return;
    expect(greenRes.alphaMode).toBe("chroma-keyed");
    expect(greenRes.backgroundRemoved).toBe(true);
    expect(greenRes.preservedNativeAlpha).toBe(false);
    // Trimmed around 36x36 subject + 2px guard margin on each side -> 40x40
    expect(greenRes.image.width).toBe(40);
    expect(greenRes.image.height).toBe(40);
    // Exterior border is transparent
    expect(greenRes.image.rgba[3]).toBe(0);
    // Rim pixel was despilled (green channel no longer dominates red!)
    const rimIdx = (2 * greenRes.image.width + 20) * 4;
    expect(greenRes.image.rgba[rimIdx + 1]!).toBeLessThanOrEqual(greenRes.image.rgba[rimIdx]! + 15);

    // Magenta chroma backdrop
    const magenta = makeRgba(48, 48, (x, y) => {
      if (x < 8 || x >= 40 || y < 8 || y >= 40) return [255, 0, 255, 255];
      return [48, 164, 196, 255];
    });
    const magRes = prepareTransparentUiAsset(encodePngRgba(magenta));
    expect(magRes.ok).toBe(true);
    if (!magRes.ok) return;
    expect(magRes.alphaMode).toBe("chroma-keyed");
    expect(magRes.image.rgba[3]).toBe(0);
  });

  it("rejects painted gray/white transparency checkerboards cleanly", () => {
    const checker = makeRgba(64, 64, (x, y) => {
      if (x >= 20 && x < 44 && y >= 20 && y < 44) return [210, 65, 48, 255];
      const dark = ((Math.floor(x / 8) + Math.floor(y / 8)) & 1) === 0;
      return dark ? [196, 196, 196, 255] : [250, 250, 250, 255];
    });
    const inspect = inspectUiAssetAlpha(checker);
    expect(inspect.checkerboardSuspected).toBe(true);

    const res = prepareTransparentUiAsset(encodePngRgba(checker));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PAINTED_CHECKERBOARD_REJECTED");
  });

  it("rejects clipped subjects touching edges and degenerate/empty masks cleanly", () => {
    const empty = makeRgba(32, 32, () => [0, 0, 0, 0]);
    const emptyRes = prepareTransparentUiAsset(encodePngRgba(empty));
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.code).toBe("DEGENERATE_EMPTY_MASK");

    const clipped = makeRgba(48, 48, (x, y) => {
      // Subject runs all the way into the right border (x >= 46)
      if (x >= 16 && y >= 10 && y <= 38) return [220, 150, 40, 255];
      return [0, 255, 0, 255];
    });
    const clippedRes = prepareTransparentUiAsset(encodePngRgba(clipped));
    expect(clippedRes.ok).toBe(false);
    if (!clippedRes.ok) expect(clippedRes.code).toBe("CLIPPED_SUBJECT_REJECTED");
  });

  it("auto-scans valid 9-slice frame insets and passes narrow, nominal, 2x-wide, and tall stretch tests", () => {
    const frame = makeCleanNineSliceFrame(64, 64, 12, 6);
    const analysis = analyzeNineSliceFrame(frame);
    expect(analysis.confidence).toBe("validated");
    expect(analysis.reasons).toEqual([]);
    expect(analysis.insets.left).toBeGreaterThanOrEqual(10);
    expect(analysis.insets.right).toBeGreaterThanOrEqual(10);
    expect(analysis.insets.top).toBeGreaterThanOrEqual(10);
    expect(analysis.insets.bottom).toBeGreaterThanOrEqual(10);
    expect(analysis.stretchSamples).toHaveLength(4);
    expect(analysis.stretchSamples.every((s) => s.passed)).toBe(true);

    const { descriptor } = buildUiSkinDescriptor(frame, {
      role: "frame",
      path: "assets/ui/panel-frame.png",
      dpr: 2,
      alphaMode: "native-alpha",
    });
    expect(descriptor.confidence).toBe("validated");
    expect(descriptor.role).toBe("frame");
    expect(descriptor.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(descriptor.dpr).toBe(2);

    const rects = computeNineSliceDrawRects(64, 64, 240, 96, descriptor.insets, 2);
    expect(rects).toHaveLength(9);
  });

  it("rejects frames with center crests, skewed borders, or non-uniform stretch edges to ornament-only", () => {
    // 1. Center crest inside the stretchable center region
    const withCrest = makeCleanNineSliceFrame(64, 64, 12, 6);
    for (let y = 22; y < 42; y++) {
      for (let x = 22; x < 42; x++) {
        const idx = (y * 64 + x) * 4;
        withCrest.rgba[idx] = 245;
        withCrest.rgba[idx + 1] = 210;
        withCrest.rgba[idx + 2] = 60;
        withCrest.rgba[idx + 3] = 255;
      }
    }
    const crestResult = analyzeNineSliceFrame(withCrest, {
      insets: { top: 12, right: 12, bottom: 12, left: 12 },
    });
    expect(crestResult.confidence).toBe("ornament-only");
    expect(crestResult.reasons).toContain("CENTER_ORNAMENT_DETECTED");

    // 2. Skewed / diagonal top border (trapezoidal perspective frame)
    const skewed = makeRgba(64, 64, (x, y) => {
      const topY = Math.round(2 + (x / 63) * 10);
      if (y < topY || y >= 62 || x < 2 || x >= 62) return [0, 0, 0, 0];
      if (y < topY + 4 || y >= 58 || x < 6 || x >= 58) return [190, 150, 80, 255];
      return [24, 28, 36, 230];
    });
    const skewedResult = analyzeNineSliceFrame(skewed, {
      insets: { top: 16, right: 12, bottom: 12, left: 12 },
    });
    expect(skewedResult.confidence).toBe("ornament-only");
    expect(skewedResult.reasons).toContain("SKEWED_FRAME_DETECTED");
  });

  it("rejects a thin clipped edge, buried checkerboard and a mismatched explicit key", () => {
    const clipped = makeRgba(96, 96, (x, y) => (x === 48 && y < 40) || (x >= 24 && x < 72 && y >= 24 && y < 72)
      ? [221, 88, 50, 255] : [209, 7, 221, 0]);
    expect(prepareTransparentUiAsset(encodePngRgba(clipped))).toMatchObject({ ok: false, code: "CLIPPED_SUBJECT_REJECTED" });
    const checker = makeRgba(104, 104, (x, y) => {
      if (x < 4 || y < 4 || x >= 100 || y >= 100) return [0, 0, 0, 0];
      const gray = (Math.floor((x - 4) / 12) + Math.floor((y - 4) / 12)) % 2 ? 230 : 212;
      return [gray, gray, gray, 255];
    });
    expect(prepareTransparentUiAsset(encodePngRgba(checker))).toMatchObject({ ok: false, code: "PAINTED_CHECKERBOARD_REJECTED" });
    const green = makeRgba(56, 56, (x, y) => x >= 10 && x < 46 && y >= 10 && y < 46 ? [220, 44, 50, 255] : [0, 255, 0, 255]);
    expect(prepareTransparentUiAsset(encodePngRgba(green), { keyColor: [0, 0, 255], rejectClippedSubject: false }))
      .toMatchObject({ ok: false, code: "UNIFORM_CHROMA_REQUIRED" });
  });

  it("ignores invisible RGB, rejects a small center ornament and checks opaque bottom-edge skew", () => {
    const frame = makeRgba(64, 64, (x, y) => {
      const d = Math.min(x, y, 63 - x, 63 - y);
      return d >= 2 && d <= 6 ? [235, 172, 90, 255] : [x * 4, y * 4, (x * y) % 256, 0];
    });
    const insets = { top: 14, right: 14, bottom: 14, left: 14 };
    expect(analyzeNineSliceFrame(frame, { insets }).confidence).toBe("validated");
    for (let y = 29; y <= 32; y++) for (let x = 29; x <= 32; x++) frame.rgba.set([249, 249, 249, 255], (y * 64 + x) * 4);
    expect(analyzeNineSliceFrame(frame, { insets }).reasons).toContain("CENTER_ORNAMENT_DETECTED");

    const skewed = makeRgba(64, 64, (x, y) => {
      const baseline = 53 + Math.floor(x / 8);
      return (y >= baseline && y < baseline + 3) || x < 4 || x >= 60 || y < 4 ? [240, 207, 100, 255] : [12, 15, 17, 255];
    });
    expect(analyzeNineSliceFrame(skewed, { insets }).reasons).toContain("SKEWED_FRAME_DETECTED");
    expect(analyzeNineSliceFrame(frame, { insets: { ...insets, left: Infinity } }).reasons).toContain("INVALID_INSETS");
    expect(analyzeNineSliceFrame(frame, { insets: { ...insets, left: 500_000 } }).reasons).toContain("NON_POSITIVE_CENTER");
  });
});
