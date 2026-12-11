import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssetsManifestSchema,
  INFLATE_3D_PRESETS,
  INFLATE_3D_PROFILES,
  INFLATE_3D_PROVIDER,
  type Inflate3DPresetId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  assessGlbRuntimeIntake,
  createRestrictedWorkspaceOps,
  inflateImageToGlb,
  inspectGlbBuffer,
  inspectGlbTextures,
  readGlbDocument,
  writeInflated3DPropToWorkspace,
} from "./index.js";

// ============================================================================
// Synthetic Procedural Test Images (Deterministic via sharp)
// ============================================================================

async function makeCircleBadgePng(size = 160): Promise<Buffer> {
  const rgba = new Uint8Array(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.38;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= r) {
        // Vivid red-orange badge so 8px edge bleed is easily distinguishable from black/white.
        rgba[idx] = 232;
        rgba[idx + 1] = 74;
        rgba[idx + 2] = 48;
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeConcaveStarPng(size = 192): Promise<Buffer> {
  const rgba = new Uint8Array(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const outerR = size * 0.42;
  const innerR = size * 0.18;
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < 10; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 === 0 ? outerR : innerR;
    pts.push([cx + Math.cos(angle) * rad, cy + Math.sin(angle) * rad]);
  }
  const inside = (px: number, py: number) => {
    let hit = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i]!;
      const [xj, yj] = pts[j]!;
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
        hit = !hit;
      }
    }
    return hit;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      if (inside(x + 0.5, y + 0.5)) {
        rgba[idx] = 250;
        rgba[idx + 1] = 204;
        rgba[idx + 2] = 21;
        rgba[idx + 3] = 255;
      }
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeDonutRingPng(size = 160): Promise<Buffer> {
  const rgba = new Uint8Array(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const outerR = size * 0.42;
  const innerR = size * 0.18;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= outerR && d >= innerR) {
        rgba[idx] = 56;
        rgba[idx + 1] = 189;
        rgba[idx + 2] = 248;
        rgba[idx + 3] = 255;
      }
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeOpaqueSolidBgSignPng(w = 200, h = 140): Promise<Buffer> {
  // Opaque white backdrop (#FFFFFF) with a bright cyan/magenta rounded-ish neon sign in the center.
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inSign = x >= 32 && x < w - 32 && y >= 26 && y < h - 26;
      if (inSign) {
        rgba[idx] = 236;
        rgba[idx + 1] = 72;
        rgba[idx + 2] = 153;
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 250;
        rgba[idx + 1] = 250;
        rgba[idx + 2] = 250;
        rgba[idx + 3] = 255;
      }
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

async function makeSlenderRoadSignPng(w = 96, h = 240): Promise<Buffer> {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inPost = x >= 22 && x < w - 22 && y >= 14 && y < h - 14;
      if (inPost) {
        rgba[idx] = 34;
        rgba[idx + 1] = 197;
        rgba[idx + 2] = 94;
        rgba[idx + 3] = 255;
      }
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

async function makeWideCardPng(w = 240, h = 120): Promise<Buffer> {
  // Full-bleed gradient card (opaque, varying border colors -> auto resolves to "none").
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = Math.round((x / w) * 240);
      rgba[idx + 1] = Math.round((y / h) * 220);
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  return sharp(Buffer.from(rgba.buffer), { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

// ============================================================================
// Independent Raw Binary GLB Geometric & Topological Verifier
// ============================================================================

interface RawGlbMeshAudit {
  readonly totalTriangles: number;
  readonly totalVertices: number;
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  readonly signedVolume: number;
  readonly degenerateTriangles: number;
  readonly nonUnitNormals: number;
  readonly outOfRangeUvs: number;
  readonly unmatchedHalfEdges: number;
  readonly duplicateHalfEdges: number;
  readonly embeddedPngBuffer: Buffer | null;
}

function auditRawGlbGeometry(glbBuffer: Buffer): RawGlbMeshAudit {
  const { doc, binary } = readGlbDocument(glbBuffer);
  if (!binary) throw new Error("Missing GLB BIN chunk");

  const bufferViews = doc.bufferViews as Array<{ byteOffset?: number; byteLength: number }>;
  const accessors = doc.accessors as Array<{
    bufferView: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
  }>;
  const meshes = doc.meshes as Array<{
    primitives: Array<{ attributes: Record<string, number>; indices: number }>;
  }>;

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let totalTriangles = 0;
  let totalVertices = 0;
  let signedVolume6 = 0;
  let degenerateTriangles = 0;
  let nonUnitNormals = 0;
  let outOfRangeUvs = 0;

  // Quantize 3D positions to 1e-4m grid for geometric closed-manifold half-edge check across primitives.
  const posKey = (x: number, y: number, z: number) =>
    `${Math.round(x * 10000)},${Math.round(y * 10000)},${Math.round(z * 10000)}`;
  const halfEdgeCounts = new Map<string, number>();

  for (const mesh of meshes) {
    for (const prim of mesh.primitives) {
      const posAcc = accessors[prim.attributes.POSITION!]!;
      const normAcc = accessors[prim.attributes.NORMAL!]!;
      const uvAcc = accessors[prim.attributes.TEXCOORD_0!]!;
      const idxAcc = accessors[prim.indices]!;

      const posView = bufferViews[posAcc.bufferView]!;
      const normView = bufferViews[normAcc.bufferView]!;
      const uvView = bufferViews[uvAcc.bufferView]!;
      const idxView = bufferViews[idxAcc.bufferView]!;

      const posOff = posView.byteOffset ?? 0;
      const normOff = normView.byteOffset ?? 0;
      const uvOff = uvView.byteOffset ?? 0;
      const idxOff = idxView.byteOffset ?? 0;

      const positions: Array<[number, number, number]> = [];
      const pMin: [number, number, number] = [Infinity, Infinity, Infinity];
      const pMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

      for (let i = 0; i < posAcc.count; i++) {
        const x = binary.readFloatLE(posOff + i * 12);
        const y = binary.readFloatLE(posOff + i * 12 + 4);
        const z = binary.readFloatLE(posOff + i * 12 + 8);
        expect(Number.isFinite(x)).toBe(true);
        expect(Number.isFinite(y)).toBe(true);
        expect(Number.isFinite(z)).toBe(true);
        positions.push([x, y, z]);
        if (x < pMin[0]) pMin[0] = x;
        if (y < pMin[1]) pMin[1] = y;
        if (z < pMin[2]) pMin[2] = z;
        if (x > pMax[0]) pMax[0] = x;
        if (y > pMax[1]) pMax[1] = y;
        if (z > pMax[2]) pMax[2] = z;
        if (x < min[0]) min[0] = x;
        if (y < min[1]) min[1] = y;
        if (z < min[2]) min[2] = z;
        if (x > max[0]) max[0] = x;
        if (y > max[1]) max[1] = y;
        if (z > max[2]) max[2] = z;

        const nx = binary.readFloatLE(normOff + i * 12);
        const ny = binary.readFloatLE(normOff + i * 12 + 4);
        const nz = binary.readFloatLE(normOff + i * 12 + 8);
        const nLen = Math.hypot(nx, ny, nz);
        if (!Number.isFinite(nLen) || Math.abs(nLen - 1) > 1e-3) {
          nonUnitNormals++;
        }

        const u = binary.readFloatLE(uvOff + i * 8);
        const v = binary.readFloatLE(uvOff + i * 8 + 4);
        if (!Number.isFinite(u) || !Number.isFinite(v) || u < -1e-6 || u > 1 + 1e-6 || v < -1e-6 || v > 1 + 1e-6) {
          outOfRangeUvs++;
        }
      }

      // Exact Float32 accessor min/max parity check.
      expect(posAcc.min).toEqual(pMin);
      expect(posAcc.max).toEqual(pMax);
      totalVertices += posAcc.count;

      const readIdx = (k: number) =>
        idxAcc.componentType === 5125
          ? binary.readUInt32LE(idxOff + k * 4)
          : binary.readUInt16LE(idxOff + k * 2);

      for (let i = 0; i < idxAcc.count; i += 3) {
        const i0 = readIdx(i);
        const i1 = readIdx(i + 1);
        const i2 = readIdx(i + 2);
        const a = positions[i0]!;
        const b = positions[i1]!;
        const c = positions[i2]!;

        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
        const cx = uy * vz - uz * vy;
        const cy = uz * vx - ux * vz;
        const cz = ux * vy - uy * vx;
        const area2 = Math.hypot(cx, cy, cz);
        if (!Number.isFinite(area2) || area2 <= 1e-10) {
          degenerateTriangles++;
        }

        const bCrossCx = b[1] * c[2] - b[2] * c[1];
        const bCrossCy = b[2] * c[0] - b[0] * c[2];
        const bCrossCz = b[0] * c[1] - b[1] * c[0];
        signedVolume6 += a[0] * bCrossCx + a[1] * bCrossCy + a[2] * bCrossCz;

        const ka = posKey(a[0], a[1], a[2]);
        const kb = posKey(b[0], b[1], b[2]);
        const kc = posKey(c[0], c[1], c[2]);
        for (const [p, q] of [[ka, kb], [kb, kc], [kc, ka]] as const) {
          const edge = `${p}->${q}`;
          halfEdgeCounts.set(edge, (halfEdgeCounts.get(edge) ?? 0) + 1);
        }
        totalTriangles++;
      }
    }
  }

  let unmatchedHalfEdges = 0;
  let duplicateHalfEdges = 0;
  for (const [edge, count] of halfEdgeCounts) {
    if (count !== 1) duplicateHalfEdges++;
    const [p, q] = edge.split("->") as [string, string];
    if (halfEdgeCounts.get(`${q}->${p}`) !== 1) {
      unmatchedHalfEdges++;
    }
  }

  const images = (doc.images as Array<{ bufferView?: number }> | undefined) ?? [];
  let embeddedPngBuffer: Buffer | null = null;
  if (images[0]?.bufferView !== undefined) {
    const view = bufferViews[images[0].bufferView]!;
    const start = view.byteOffset ?? 0;
    embeddedPngBuffer = binary.subarray(start, start + view.byteLength);
  }

  return {
    totalTriangles,
    totalVertices,
    min,
    max,
    signedVolume: signedVolume6 / 6,
    degenerateTriangles,
    nonUnitNormals,
    outOfRangeUvs,
    unmatchedHalfEdges,
    duplicateHalfEdges,
    embeddedPngBuffer,
  };
}

// ============================================================================
// Tests
// ============================================================================

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Pure-TS 2D Image -> 3D Inflated GLB Generator (glb-inflate)", () => {
  it.each(INFLATE_3D_PRESETS)(
    "generates a valid, watertight, grounded, runtime-intake-eligible GLB for preset '%s' on a circular badge",
    async (preset: Inflate3DPresetId) => {
      const badge = await makeCircleBadgePng(160);
      const res = await inflateImageToGlb(badge, { preset, heightMeters: 1.0, maxTriangles: 2500 });

      // Report & runtime intake checks
      const report = inspectGlbBuffer(res.glbBuffer);
      const intake = assessGlbRuntimeIntake(res.glbBuffer);
      expect(report.valid).toBe(true);
      expect(report.selfContained).toBe(true);
      expect(report.textureCount).toBeGreaterThanOrEqual(1);
      expect(report.pivotGrounded).toBe(true);
      expect(report.warnings).toEqual([]);
      expect(intake.status).toBe("eligible-for-scene-review");
      expect(intake.issues).toEqual([]);
      expect(res.intake.status).toBe("eligible-for-scene-review");
      expect(res.intake.issues).toEqual([]);

      // Strict triangle cap
      expect(res.triangleCount).toBeGreaterThan(0);
      expect(res.triangleCount).toBeLessThanOrEqual(2500);
      expect(res.bytes).toBe(res.glbBuffer.byteLength);

      // Independent raw BIN geometry & closed-manifold check
      const audit = auditRawGlbGeometry(res.glbBuffer);
      expect(audit.totalTriangles).toBe(res.triangleCount);
      expect(audit.degenerateTriangles).toBe(0);
      expect(audit.nonUnitNormals).toBe(0);
      expect(audit.outOfRangeUvs).toBe(0);
      expect(audit.unmatchedHalfEdges).toBe(0);
      expect(audit.duplicateHalfEdges).toBe(0);
      expect(audit.signedVolume).toBeGreaterThan(0);

      // Grounding (minY === 0) & X/Z centering & heightMeters ≈ 1.0
      expect(Math.abs(audit.min[1])).toBeLessThanOrEqual(1e-4);
      expect(Math.abs((audit.min[0] + audit.max[0]) / 2)).toBeLessThanOrEqual(1e-3);
      expect(Math.abs((audit.min[2] + audit.max[2]) / 2)).toBeLessThanOrEqual(1e-3);
      expect(res.dimensionsMeters.y).toBeCloseTo(1.0, 2);
      expect(res.dimensionsMeters.x).toBeCloseTo(1.0, 1);

      // Preset-specific physical depth & material verification
      if (preset === "sign") {
        expect(res.dimensionsMeters.z).toBeCloseTo(0.03, 3);
        expect(report.materialCount).toBe(2); // front textured + back solid color
      } else if (preset === "sticker") {
        expect(res.dimensionsMeters.z).toBeCloseTo(0.006, 3);
        expect(report.materialCount).toBe(2);
      } else if (preset === "plush") {
        expect(res.dimensionsMeters.z).toBeGreaterThan(0.5);
        expect(report.materialCount).toBe(1);
      } else if (preset === "food") {
        expect(res.dimensionsMeters.z).toBeGreaterThan(0.45);
        expect(report.materialCount).toBe(1);
      } else if (preset === "pillow") {
        expect(res.dimensionsMeters.z).toBeGreaterThan(0.25);
        expect(report.materialCount).toBe(1);
      }

      // 8px edge bleed verification: pixels 4px outside the circle silhouette carry red badge RGB, not black!
      expect(audit.embeddedPngBuffer).not.toBeNull();
      const texInfo = inspectGlbTextures(res.glbBuffer);
      expect(texInfo.images.length).toBe(1);
      const decodedTex = await sharp(audit.embeddedPngBuffer!).raw().toBuffer({ resolveWithObject: true });
      const tw = decodedTex.info.width;
      const th = decodedTex.info.height;
      const ch = decodedTex.info.channels;
      // Right edge of circle is at x = tw/2 + tw*0.38; sample 4px outside it.
      const sampleX = Math.min(tw - 1, Math.round(tw * 0.5 + tw * 0.38) + 4);
      const sampleY = Math.round(th * 0.5);
      const off = (sampleY * tw + sampleX) * ch;
      expect(decodedTex.data[off]!).toBeGreaterThan(180); // bled red channel
      expect(decodedTex.data[off + 1]!).toBeLessThan(120);
    },
  );

  it("handles concave 5-pointed star and donut ring with interior hole across bulged and flat profiles", async () => {
    const star = await makeConcaveStarPng(192);
    const donut = await makeDonutRingPng(160);

    for (const [label, buf, preset] of [
      ["star-plush", star, "plush"],
      ["star-sign", star, "sign"],
      ["donut-pillow", donut, "pillow"],
      ["donut-sign", donut, "sign"],
    ] as const) {
      const res = await inflateImageToGlb(buf, { preset, maxTriangles: 2200 });
      const audit = auditRawGlbGeometry(res.glbBuffer);
      expect(res.report.valid, label).toBe(true);
      expect(res.intake.status, label).toBe("eligible-for-scene-review");
      expect(res.intake.issues, label).toEqual([]);
      expect(res.triangleCount, label).toBeLessThanOrEqual(2200);
      expect(audit.degenerateTriangles, label).toBe(0);
      expect(audit.unmatchedHalfEdges, label).toBe(0);
      expect(audit.signedVolume, label).toBeGreaterThan(0);
      expect(Math.abs(audit.min[1]), label).toBeLessThanOrEqual(1e-4);
    }
  });

  it("supports all 5 height profiles (round, soft, pillow, flat, cone) with positive volume", async () => {
    const badge = await makeCircleBadgePng(128);
    for (const profile of INFLATE_3D_PROFILES) {
      const res = await inflateImageToGlb(badge, { preset: "plush", profile, maxTriangles: 1500 });
      const audit = auditRawGlbGeometry(res.glbBuffer);
      expect(res.profile).toBe(profile);
      expect(res.intake.status).toBe("eligible-for-scene-review");
      expect(audit.signedVolume).toBeGreaterThan(0);
      expect(audit.unmatchedHalfEdges).toBe(0);
      expect(audit.degenerateTriangles).toBe(0);
    }
  });

  it("supports orient='flat' (front facing +Y, grounded minY=0) and backScale=0 (flat back)", async () => {
    const badge = await makeCircleBadgePng(160);

    const flatOrient = await inflateImageToGlb(badge, {
      preset: "food",
      widthMeters: 0.6,
      orient: "flat",
    });
    const flatAudit = auditRawGlbGeometry(flatOrient.glbBuffer);
    expect(flatOrient.orient).toBe("flat");
    expect(flatOrient.intake.status).toBe("eligible-for-scene-review");
    expect(flatAudit.signedVolume).toBeGreaterThan(0);
    expect(flatAudit.unmatchedHalfEdges).toBe(0);
    expect(Math.abs(flatAudit.min[1])).toBeLessThanOrEqual(1e-4);
    expect(Math.abs((flatAudit.min[0] + flatAudit.max[0]) / 2)).toBeLessThanOrEqual(1e-3);
    expect(Math.abs((flatAudit.min[2] + flatAudit.max[2]) / 2)).toBeLessThanOrEqual(1e-3);
    // In flat orientation, X and Z carry the 2D shape (~0.6m) and Y carries the inflated thickness (~0.42m).
    expect(flatOrient.dimensionsMeters.x).toBeCloseTo(0.6, 1);
    expect(flatOrient.dimensionsMeters.z).toBeCloseTo(0.6, 1);
    expect(flatOrient.dimensionsMeters.y).toBeGreaterThan(0.25);

    const flatBack = await inflateImageToGlb(badge, {
      preset: "plush",
      heightMeters: 1.0,
      backScale: 0,
    });
    const fullBack = await inflateImageToGlb(badge, {
      preset: "plush",
      heightMeters: 1.0,
      backScale: 1,
    });
    const backAudit = auditRawGlbGeometry(flatBack.glbBuffer);
    expect(flatBack.intake.status).toBe("eligible-for-scene-review");
    expect(backAudit.signedVolume).toBeGreaterThan(0);
    expect(backAudit.unmatchedHalfEdges).toBe(0);
    // Flat back has roughly half the Z depth of symmetric backScale=1.
    expect(flatBack.dimensionsMeters.z).toBeCloseTo(fullBack.dimensionsMeters.z * 0.5, 1);
  });

  it("handles opaque corner-keyed signs, slender road signs, wide rectangular cards, WebP, JPEG, and file paths", async () => {
    const opaqueSign = await makeOpaqueSolidBgSignPng(200, 140);
    const roadSign = await makeSlenderRoadSignPng(96, 240);
    const wideCard = await makeWideCardPng(240, 120);

    // 1. Opaque solid-bg sign with auto & explicit corner flood-fill removes backdrop cleanly
    const autoSign = await inflateImageToGlb(opaqueSign, { preset: "sign", widthMeters: 2.0, backgroundMode: "auto" });
    expect(autoSign.backgroundModeResolved).toBe("corner");
    expect(autoSign.dimensionsMeters.x).toBeCloseTo(2.0, 2);
    // Foreground sign aspect is (200-64)/(140-52) = 136/88 ≈ 1.545 -> height ≈ 1.29m
    expect(autoSign.dimensionsMeters.y).toBeCloseTo(2.0 * (88 / 136), 1);
    expect(autoSign.intake.status).toBe("eligible-for-scene-review");

    const cornerSign = await inflateImageToGlb(opaqueSign, {
      preset: "sign",
      backgroundMode: "corner",
      backColorHex: "#1E293B",
    });
    expect(cornerSign.backgroundModeResolved).toBe("corner");
    expect(cornerSign.intake.status).toBe("eligible-for-scene-review");

    // 2. Slender road sign preserves tall narrow aspect ratio
    const roadRes = await inflateImageToGlb(roadSign, { preset: "sign", heightMeters: 2.4 });
    expect(roadRes.dimensionsMeters.y).toBeCloseTo(2.4, 2);
    expect(roadRes.dimensionsMeters.x).toBeLessThan(0.8);
    expect(roadRes.intake.status).toBe("eligible-for-scene-review");

    // 3. Wide rectangular card with backgroundMode="none" -> exact 2:1 aspect, ultra-clean 12-triangle box!
    const cardRes = await inflateImageToGlb(wideCard, {
      preset: "sticker",
      widthMeters: 0.4,
      backgroundMode: "none",
      maxTriangles: 12,
    });
    expect(cardRes.backgroundModeResolved).toBe("none");
    expect(cardRes.dimensionsMeters.x).toBeCloseTo(0.4, 2);
    expect(cardRes.dimensionsMeters.y).toBeCloseTo(0.2, 2);
    expect(cardRes.triangleCount).toBe(12);
    expect(cardRes.intake.status).toBe("eligible-for-scene-review");

    // 4. WebP + JPEG + File path inputs + Determinism check
    const webpBuf = await sharp(opaqueSign).webp({ quality: 90 }).toBuffer();
    const jpgBuf = await sharp(wideCard).jpeg({ quality: 90 }).toBuffer();
    const webpRes = await inflateImageToGlb(webpBuf, { preset: "sign" });
    const jpgRes = await inflateImageToGlb(jpgBuf, { preset: "pillow", backgroundMode: "none", maxTriangles: 400 });
    expect(webpRes.intake.status).toBe("eligible-for-scene-review");
    expect(jpgRes.intake.status).toBe("eligible-for-scene-review");
    expect(jpgRes.triangleCount).toBeLessThanOrEqual(400);

    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-inflate-file-"));
    tempDirs.push(tmp);
    const pngPath = path.join(tmp, "badge.png");
    const badgeBuf = await makeCircleBadgePng(128);
    await writeFile(pngPath, badgeBuf);
    const fromFileA = await inflateImageToGlb(pngPath, { preset: "plush", maxTriangles: 600 });
    const fromFileB = await inflateImageToGlb(pngPath, { preset: "plush", maxTriangles: 600 });
    expect(fromFileA.glbBuffer.equals(fromFileB.glbBuffer)).toBe(true);
    expect(fromFileA.triangleCount).toBeLessThanOrEqual(600);
  });

  it("supports multi-island logos, solid-color back on bulged profiles, tight triangle budgets, and rejects invalid/blank inputs", async () => {
    // Multi-island logo: two disjoint colored circles on transparent background
    const w = 200;
    const h = 120;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d1 = Math.hypot(x - 55, y - 60);
        const d2 = Math.hypot(x - 145, y - 60);
        if (d1 <= 34 || d2 <= 28) {
          const idx = (y * w + x) * 4;
          rgba[idx] = d1 <= 34 ? 99 : 16;
          rgba[idx + 1] = d1 <= 34 ? 102 : 185;
          rgba[idx + 2] = d1 <= 34 ? 241 : 129;
          rgba[idx + 3] = 255;
        }
      }
    }
    const multiIslandPng = await sharp(Buffer.from(rgba.buffer), { raw: { width: w, height: h, channels: 4 } })
      .png()
      .toBuffer();

    for (const preset of ["sign", "plush", "pillow"] as const) {
      const res = await inflateImageToGlb(multiIslandPng, { preset, maxTriangles: 1800 });
      const audit = auditRawGlbGeometry(res.glbBuffer);
      expect(res.intake.status, `multi-${preset}`).toBe("eligible-for-scene-review");
      expect(res.intake.issues, `multi-${preset}`).toEqual([]);
      expect(audit.unmatchedHalfEdges, `multi-${preset}`).toBe(0);
      expect(audit.degenerateTriangles, `multi-${preset}`).toBe(0);
      expect(audit.signedVolume, `multi-${preset}`).toBeGreaterThan(0);
    }

    // Solid-color back on round plush (2 primitives sharing contour positions) + pillow with flat back
    const badge = await makeCircleBadgePng(144);
    const plushColorBack = await inflateImageToGlb(badge, {
      preset: "plush",
      back: "color",
      backColorHex: "#334155",
      maxTriangles: 1200,
    });
    const plushColorAudit = auditRawGlbGeometry(plushColorBack.glbBuffer);
    expect(plushColorBack.report.materialCount).toBe(2);
    expect(plushColorAudit.unmatchedHalfEdges).toBe(0);
    expect(plushColorAudit.signedVolume).toBeGreaterThan(0);

    const pillowFlatBack = await inflateImageToGlb(badge, {
      preset: "pillow",
      backScale: 0,
      maxTriangles: 1200,
    });
    const pillowFlatAudit = auditRawGlbGeometry(pillowFlatBack.glbBuffer);
    expect(pillowFlatAudit.unmatchedHalfEdges).toBe(0);
    expect(pillowFlatAudit.signedVolume).toBeGreaterThan(0);

    // Tight triangle budget on concave star
    const star = await makeConcaveStarPng(160);
    const lowPolyStar = await inflateImageToGlb(star, { preset: "plush", maxTriangles: 200 });
    expect(lowPolyStar.triangleCount).toBeLessThanOrEqual(200);
    expect(lowPolyStar.intake.status).toBe("eligible-for-scene-review");
    expect(auditRawGlbGeometry(lowPolyStar.glbBuffer).signedVolume).toBeGreaterThan(0);

    // Fully transparent PNG & corrupt bytes are rejected cleanly
    const blankPng = await sharp(Buffer.alloc(64 * 64 * 4, 0), { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    await expect(inflateImageToGlb(blankPng, { backgroundMode: "alpha" })).rejects.toThrow(/no opaque foreground/i);
    await expect(inflateImageToGlb(blankPng, { backgroundMode: "auto" })).rejects.toThrow(/transparent/i);
    await expect(inflateImageToGlb(Buffer.from("not-an-image"))).rejects.toThrow();
  });

  it("rejects conflicting or non-positive dimensions and writes + registers src/assets.manifest.json atomically", async () => {
    const badge = await makeCircleBadgePng(128);
    await expect(inflateImageToGlb(badge, { widthMeters: 1, heightMeters: 1 })).rejects.toThrow(/widthMeters|heightMeters/i);
    await expect(inflateImageToGlb(badge, { widthMeters: 0 })).rejects.toThrow();
    await expect(inflateImageToGlb(badge, { heightMeters: -2 })).rejects.toThrow();
    await expect(inflateImageToGlb(badge, { thicknessMeters: 0.05, relativeThickness: 0.5 })).rejects.toThrow(/thickness/i);

    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-inflate-ws-"));
    tempDirs.push(ws);
    const ops = createRestrictedWorkspaceOps(ws);
    const inflated = await inflateImageToGlb(badge, { preset: "sign", widthMeters: 1.2 });

    // Paths outside assets/models/ are strictly rejected
    await expect(
      writeInflated3DPropToWorkspace(ops, inflated, { outputPath: "assets/badge.glb" }),
    ).rejects.toThrow(/assets\/models\//i);
    await expect(
      writeInflated3DPropToWorkspace(ops, inflated, { outputPath: "assets/models/badge.png" }),
    ).rejects.toThrow(/\.glb/i);

    // Valid write under assets/models/ registers slot in src/assets.manifest.json
    const inputHash = sha256Hex(badge);
    const written = await writeInflated3DPropToWorkspace(ops, inflated, {
      outputPath: "assets/models/neon-badge.glb",
      inputPath: "assets/props/neon-badge.png",
      inputSha256: inputHash,
    });
    expect(written.outputPath).toBe("assets/models/neon-badge.glb");
    expect(written.slotId).toBe("neon-badge");
    expect(written.manifestUpdated).toBe(true);
    expect(written.intake.status).toBe("eligible-for-scene-review");
    expect(written.provenance).toMatchObject({
      source: "procedural",
      provider: INFLATE_3D_PROVIDER,
      referenceHash: inputHash,
    });

    const onDiskGlb = await readFile(path.join(ws, "assets/models/neon-badge.glb"));
    expect(sha256Hex(onDiskGlb)).toBe(written.adoptedHash);
    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(ws, "src/assets.manifest.json"), "utf8")),
    );
    expect(manifest.slots).toHaveLength(1);
    expect(manifest.slots[0]).toMatchObject({
      slotId: "neon-badge",
      kind: "model3d",
      adoptedPath: "assets/models/neon-badge.glb",
      adoptedHash: written.adoptedHash,
      provenance: {
        source: "procedural",
        provider: INFLATE_3D_PROVIDER,
      },
    });
  });
});
