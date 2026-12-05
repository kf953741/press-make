import * as THREE from "three";
import { createSeededRng } from "../../physics.js";

export interface NeonColorway {
  readonly primary: number;
  readonly secondary: number;
  readonly tertiary: number;
}

export const URBAN_NEON_THEMES: readonly NeonColorway[] = [
  { primary: 0x00dcff, secondary: 0xff1884, tertiary: 0xff9614 },
  { primary: 0xb8ff2c, secondary: 0xa028ff, tertiary: 0x00e0ff },
  { primary: 0xff8c18, secondary: 0x00d8c8, tertiary: 0xff2266 },
  { primary: 0x3898ff, secondary: 0xff2088, tertiary: 0xb8ff2c },
];

export function mergePartGeometries(
  parts: ReadonlyArray<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const nMat = new THREE.Matrix3();

  for (const part of parts) {
    const nonIdx = part.geo.index ? part.geo.toNonIndexed() : part.geo;
    if (!nonIdx.getAttribute("normal")) nonIdx.computeVertexNormals();
    const posAttr = nonIdx.getAttribute("position");
    const normAttr = nonIdx.getAttribute("normal");
    const uvAttr = nonIdx.getAttribute("uv");
    if (part.matrix) nMat.getNormalMatrix(part.matrix);

    for (let i = 0; i < posAttr.count; i++) {
      v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
      n.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
      if (part.matrix) {
        v.applyMatrix4(part.matrix);
        n.applyMatrix3(nMat).normalize();
      }
      positions.push(v.x, v.y, v.z);
      normals.push(n.x, n.y, n.z);
      if (uvAttr) {
        uvs.push(uvAttr.getX(i), uvAttr.getY(i));
      } else {
        uvs.push(0, 0);
      }
    }
    if (nonIdx !== part.geo) nonIdx.dispose();
    part.geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  merged.computeBoundingSphere();
  return merged;
}

function buildUmbrellaCanopyGeo(radius: number, height: number, radialSegs: number, phase: number): THREE.BufferGeometry {
  const rings = 4;
  const positions: number[] = [];
  const indices: number[] = [];
  const ringProfiles: ReadonlyArray<readonly [number, number]> = [
    [0.12, 0.0],
    [0.86, 0.08],
    [1.0, 0.56],
    [0.58, 0.94],
    [0.0, 1.0],
  ];
  for (let r = 0; r <= rings; r++) {
    const [rFrac, yFrac] = ringProfiles[r]!;
    for (let s = 0; s < radialSegs; s++) {
      const ang = (s / radialSegs) * Math.PI * 2;
      const scallop = 1.0 + Math.sin(ang * 5.0 + phase) * 0.11 + Math.cos(ang * 3.0 - phase) * 0.08;
      const rad = radius * rFrac * (r === 0 || r === rings ? 1 : scallop);
      const yBump = r > 0 && r < rings ? Math.sin(ang * 4.0 + phase) * height * 0.08 : 0;
      positions.push(Math.cos(ang) * rad, yFrac * height + yBump, Math.sin(ang) * rad);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const sNext = (s + 1) % radialSegs;
      const a = r * radialSegs + s;
      const b = r * radialSegs + sNext;
      const c = (r + 1) * radialSegs + s;
      const d = (r + 1) * radialSegs + sNext;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export function buildSculptedVillaPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Mediterranean_Villa";

  const stuccoGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(8.6, 5.2, 6.8), matrix: new THREE.Matrix4().makeTranslation(0, 2.6, 0) },
    { geo: new THREE.BoxGeometry(5.2, 3.2, 4.6), matrix: new THREE.Matrix4().makeTranslation(-1.3, 6.6, -0.4) },
    { geo: new THREE.BoxGeometry(9.4, 2.4, 7.6), matrix: new THREE.Matrix4().makeTranslation(0, -1.1, 0) },
    { geo: new THREE.BoxGeometry(0.9, 2.2, 0.9), matrix: new THREE.Matrix4().makeTranslation(2.4, 6.3, -1.6) },
  ]);
  root.add(new THREE.Mesh(stuccoGeo, new THREE.MeshStandardMaterial({ color: "#f6e9d2", name: "mat_stucco" })));

  const roofGeo = mergePartGeometries([
    { geo: new THREE.ConeGeometry(6.8, 2.1, 4, 2), matrix: new THREE.Matrix4().makeTranslation(0, 6.1, 0).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.25)) },
    { geo: new THREE.ConeGeometry(4.3, 1.65, 4, 2), matrix: new THREE.Matrix4().makeTranslation(-1.3, 8.9, -0.4).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.25)) },
    { geo: new THREE.BoxGeometry(9.2, 0.32, 7.4), matrix: new THREE.Matrix4().makeTranslation(0, 5.15, 0) },
    { geo: new THREE.BoxGeometry(5.8, 0.28, 5.2), matrix: new THREE.Matrix4().makeTranslation(-1.3, 8.15, -0.4) },
    { geo: new THREE.BoxGeometry(1.1, 0.35, 1.1), matrix: new THREE.Matrix4().makeTranslation(2.4, 7.5, -1.6) },
  ]);
  root.add(new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ color: "#d4603a", name: "mat_terracotta" })));

  const winGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(-2.3, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(0.2, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(2.5, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.0, 1.25, 0.16), matrix: new THREE.Matrix4().makeTranslation(-1.3, 6.6, 1.92) },
  ]);
  root.add(new THREE.Mesh(winGeo, new THREE.MeshStandardMaterial({ color: "#ffce78", name: "mat_villa_window" })));
  return root;
}

export function buildSculptedPinePrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Pine_Cluster_A";

  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.24, 0.44, 6.2, 7, 3), matrix: new THREE.Matrix4().makeTranslation(-0.35, 3.0, 0.1).multiply(new THREE.Matrix4().makeRotationZ(-0.07)) },
    { geo: new THREE.CylinderGeometry(0.18, 0.34, 4.8, 7, 2), matrix: new THREE.Matrix4().makeTranslation(0.75, 2.3, -0.35).multiply(new THREE.Matrix4().makeRotationZ(0.11)) },
  ]);
  root.add(new THREE.Mesh(trunkGeo, new THREE.MeshStandardMaterial({ color: "#6d4c3b", name: "mat_pine_bark" })));

  const canopyGeo = mergePartGeometries([
    { geo: buildUmbrellaCanopyGeo(3.2, 1.65, 11, 0.4), matrix: new THREE.Matrix4().makeTranslation(-0.55, 5.4, 0.1) },
    { geo: buildUmbrellaCanopyGeo(2.3, 1.3, 11, 2.1), matrix: new THREE.Matrix4().makeTranslation(1.1, 4.35, -0.45) },
    { geo: buildUmbrellaCanopyGeo(1.9, 1.15, 10, 4.0), matrix: new THREE.Matrix4().makeTranslation(-1.35, 4.8, -0.65) },
  ]);
  root.add(new THREE.Mesh(canopyGeo, new THREE.MeshStandardMaterial({ color: "#326845", name: "mat_pine_foliage" })));
  return root;
}

export function buildSculptedCypressPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Cypress_Tall_B";

  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.16, 0.32, 2.4, 8, 3), matrix: new THREE.Matrix4().makeTranslation(0, 1.1, 0) },
    { geo: new THREE.CylinderGeometry(0.32, 0.52, 0.65, 8, 2), matrix: new THREE.Matrix4().makeTranslation(0, 0.15, 0) },
  ]);
  root.add(new THREE.Mesh(trunkGeo, new THREE.MeshStandardMaterial({ color: "#5f4335", name: "mat_cypress_bark" })));

  const segs = 12;
  const rings = 8;
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.24, 1.1],
    [1.05, 2.0],
    [1.24, 3.4],
    [1.16, 5.1],
    [0.96, 6.8],
    [0.72, 8.4],
    [0.44, 9.9],
    [0.18, 11.1],
    [0.0, 11.8],
  ];
  const pos: number[] = [];
  const idx: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const [radBase, y] = profile[r]!;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const flute = 1.0 + Math.sin(a * 4.0 + r * 0.9) * 0.14;
      const rad = radBase * (r === rings ? 1 : flute);
      pos.push(Math.cos(a) * rad, y, Math.sin(a) * rad);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      const sn = (s + 1) % segs;
      const a = r * segs + s;
      const b = r * segs + sn;
      const c = (r + 1) * segs + s;
      const d = (r + 1) * segs + sn;
      idx.push(a, c, b, b, c, d);
    }
  }
  const spireGeo = new THREE.BufferGeometry();
  spireGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  spireGeo.setIndex(idx);
  spireGeo.computeVertexNormals();
  root.add(new THREE.Mesh(spireGeo, new THREE.MeshStandardMaterial({ color: "#28593d", name: "mat_cypress_foliage" })));
  return root;
}

export function buildSculptedTowerPrefab(name: string, warm: boolean): THREE.Object3D {
  const root = new THREE.Group();
  root.name = name;

  const facadeGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(16, 10, 16), matrix: new THREE.Matrix4().makeTranslation(0, 5, 0) },
    { geo: new THREE.BoxGeometry(13.2, 34, 13.2), matrix: new THREE.Matrix4().makeTranslation(0, 27, 0) },
    { geo: new THREE.BoxGeometry(9.2, 12, 9.2), matrix: new THREE.Matrix4().makeTranslation(0, 50, 0) },
  ]);
  root.add(new THREE.Mesh(facadeGeo, new THREE.MeshStandardMaterial({ color: "#101828", name: warm ? "mat_window_warm" : "mat_window_cool" })));

  const trimGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(13.6, 0.45, 13.6), matrix: new THREE.Matrix4().makeTranslation(0, 44.1, 0) },
    { geo: new THREE.BoxGeometry(9.6, 0.45, 9.6), matrix: new THREE.Matrix4().makeTranslation(0, 56.1, 0) },
    { geo: new THREE.BoxGeometry(0.35, 34, 0.35), matrix: new THREE.Matrix4().makeTranslation(6.75, 27, 6.75) },
    { geo: new THREE.BoxGeometry(0.35, 34, 0.35), matrix: new THREE.Matrix4().makeTranslation(-6.75, 27, 6.75) },
  ]);
  root.add(new THREE.Mesh(trimGeo, new THREE.MeshStandardMaterial({ color: 0x00dcff, name: warm ? "mat_neon_magenta" : "mat_neon_cyan" })));
  return root;
}

function buildLatheProfileGeo(
  profile: ReadonlyArray<readonly [number, number]>,
  radialSegs: number,
  wobble?: (ang: number, ringIdx: number) => readonly [number, number],
  scaleXZ: readonly [number, number] = [1, 1],
): THREE.BufferGeometry {
  const rings = profile.length - 1;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const [radBase, yBase] = profile[r]!;
    const isCap = radBase <= 1e-4;
    for (let s = 0; s < radialSegs; s++) {
      const ang = (s / radialSegs) * Math.PI * 2;
      const [rMul, yOff] = !isCap && wobble ? wobble(ang, r) : ([1, 0] as const);
      const rad = radBase * rMul;
      positions.push(Math.cos(ang) * rad * scaleXZ[0], yBase + yOff, Math.sin(ang) * rad * scaleXZ[1]);
      uvs.push(s / radialSegs, rings > 0 ? r / rings : 0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const sn = (s + 1) % radialSegs;
      const a = r * radialSegs + s;
      const b = r * radialSegs + sn;
      const c = (r + 1) * radialSegs + s;
      const d = (r + 1) * radialSegs + sn;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function buildExtrudedPolygonGeo(
  outline: ReadonlyArray<readonly [number, number]>,
  depth: number,
): THREE.BufferGeometry {
  const n = outline.length;
  const hd = depth * 0.5;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of outline) {
    cx += x;
    cy += y;
  }
  cx /= Math.max(1, n);
  cy /= Math.max(1, n);

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const frontCenter = 0;
  positions.push(cx, cy, hd);
  uvs.push(0.5, 0.5);
  for (let i = 0; i < n; i++) {
    const [x, y] = outline[i]!;
    positions.push(x, y, hd);
    uvs.push(0.5 + x * 0.25, 0.5 + y * 0.25);
  }
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(frontCenter, 1 + i, 1 + next);
  }

  const backCenter = positions.length / 3;
  positions.push(cx, cy, -hd);
  uvs.push(0.5, 0.5);
  const backStart = backCenter + 1;
  for (let i = 0; i < n; i++) {
    const [x, y] = outline[i]!;
    positions.push(x, y, -hd);
    uvs.push(0.5 + x * 0.25, 0.5 + y * 0.25);
  }
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(backCenter, backStart + next, backStart + i);
  }

  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const [x0, y0] = outline[i]!;
    const [x1, y1] = outline[next]!;
    const base = positions.length / 3;
    positions.push(x0, y0, -hd, x1, y1, -hd, x1, y1, hd, x0, y0, hd);
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 2, base + 3, base, base + 1, base + 2);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function buildArchedPanelGeo(width: number, rectHeight: number, depth: number, archSegs = 10): THREE.BufferGeometry {
  const hw = width * 0.5;
  const pts: Array<readonly [number, number]> = [[-hw, 0], [hw, 0]];
  for (let i = 0; i <= archSegs; i++) {
    const ang = (i / archSegs) * Math.PI;
    pts.push([Math.cos(ang) * hw, rectHeight + Math.sin(ang) * hw]);
  }
  return buildExtrudedPolygonGeo(pts, depth);
}

function buildPitchedGableGeo(width: number, height: number, depth: number): THREE.BufferGeometry {
  const hw = width * 0.5;
  return buildExtrudedPolygonGeo([[-hw, 0], [hw, 0], [0, height]], depth);
}

function buildSculptedBalloonGeo(radius: number, height: number, radialSegs = 10): THREE.BufferGeometry {
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.0, 0.0],
    [radius * 0.24, height * 0.02],
    [radius * 0.14, height * 0.09],
    [radius * 0.44, height * 0.26],
    [radius * 0.84, height * 0.46],
    [radius * 1.0, height * 0.64],
    [radius * 0.92, height * 0.8],
    [radius * 0.6, height * 0.93],
    [0.0, height],
  ];
  return buildLatheProfileGeo(profile, radialSegs);
}

function buildPuffyFoliageLobeGeo(
  rx: number,
  ry: number,
  rz: number,
  radialSegs: number,
  phase: number,
): THREE.BufferGeometry {
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.0, 0.0],
    [0.58, ry * 0.08],
    [0.94, ry * 0.28],
    [1.04, ry * 0.52],
    [0.9, ry * 0.76],
    [0.54, ry * 0.93],
    [0.0, ry],
  ];
  return buildLatheProfileGeo(
    profile,
    radialSegs,
    (ang, ring) => {
      const lobe = 1.0 + Math.sin(ang * 5.0 + phase) * 0.09 + Math.cos(ang * 3.0 - phase * 1.3) * 0.06;
      const yWave = ring > 0 && ring < 6 ? Math.sin(ang * 4.0 + phase) * ry * 0.045 : 0;
      return [lobe, yWave] as const;
    },
    [rx, rz],
  );
}

export function buildCartoonTownHousePrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Cartoon_Town_House";

  const stuccoParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.BoxGeometry(6.8, 1.5, 5.8), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.BoxGeometry(6.4, 4.3, 5.4), matrix: new THREE.Matrix4().makeTranslation(0, 2.15, 0) },
    { geo: new THREE.BoxGeometry(2.1, 3.1, 3.0), matrix: new THREE.Matrix4().makeTranslation(3.8, 1.55, -0.3) },
    { geo: buildPitchedGableGeo(6.4, 2.35, 5.36), matrix: new THREE.Matrix4().makeTranslation(0, 4.3, 0) },
    { geo: new THREE.BoxGeometry(0.95, 3.1, 0.95), matrix: new THREE.Matrix4().makeTranslation(-1.95, 5.95, -1.35) },
    { geo: new THREE.BoxGeometry(0.36, 1.8, 0.56), matrix: new THREE.Matrix4().makeTranslation(-0.88, 0.9, 2.74) },
    { geo: new THREE.BoxGeometry(0.36, 1.8, 0.56), matrix: new THREE.Matrix4().makeTranslation(0.88, 0.9, 2.74) },
  ];
  for (let i = 0; i < 7; i++) {
    const ang = ((i + 0.5) / 7) * Math.PI;
    const ax = Math.cos(ang) * 0.88;
    const ay = 1.72 + Math.sin(ang) * 0.88;
    stuccoParts.push({
      geo: new THREE.BoxGeometry(0.42, 0.32, 0.6),
      matrix: new THREE.Matrix4().makeTranslation(ax, ay, 2.74).multiply(new THREE.Matrix4().makeRotationZ(ang - Math.PI * 0.5)),
    });
  }
  root.add(new THREE.Mesh(mergePartGeometries(stuccoParts), new THREE.MeshStandardMaterial({ color: "#fff3dc", name: "mat_cartoon_stucco" })));

  const roofSlopeAngle = Math.atan2(2.35, 3.2);
  const roofParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    {
      geo: new THREE.BoxGeometry(4.65, 0.28, 6.75),
      matrix: new THREE.Matrix4().makeTranslation(-1.82, 5.32, 0).multiply(new THREE.Matrix4().makeRotationZ(roofSlopeAngle)),
    },
    {
      geo: new THREE.BoxGeometry(4.65, 0.28, 6.75),
      matrix: new THREE.Matrix4().makeTranslation(1.82, 5.32, 0).multiply(new THREE.Matrix4().makeRotationZ(-roofSlopeAngle)),
    },
    { geo: new THREE.BoxGeometry(0.46, 0.42, 6.9), matrix: new THREE.Matrix4().makeTranslation(0, 6.68, 0) },
    {
      geo: new THREE.BoxGeometry(2.6, 0.24, 3.7),
      matrix: new THREE.Matrix4().makeTranslation(3.9, 3.32, -0.3).multiply(new THREE.Matrix4().makeRotationZ(-0.32)),
    },
    {
      geo: new THREE.BoxGeometry(2.55, 0.22, 1.15),
      matrix: new THREE.Matrix4().makeTranslation(0, 2.84, 3.05).multiply(new THREE.Matrix4().makeRotationX(0.26)),
    },
    { geo: new THREE.BoxGeometry(1.22, 0.28, 1.22), matrix: new THREE.Matrix4().makeTranslation(-1.95, 7.58, -1.35) },
  ];
  for (let r = -3; r <= 3; r++) {
    const rz = r * 0.94;
    roofParts.push(
      {
        geo: new THREE.BoxGeometry(4.55, 0.14, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(-1.82, 5.46, rz).multiply(new THREE.Matrix4().makeRotationZ(roofSlopeAngle)),
      },
      {
        geo: new THREE.BoxGeometry(4.55, 0.14, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(1.82, 5.46, rz).multiply(new THREE.Matrix4().makeRotationZ(-roofSlopeAngle)),
      },
    );
  }
  root.add(new THREE.Mesh(mergePartGeometries(roofParts), new THREE.MeshStandardMaterial({ color: "#f25444", name: "mat_cartoon_roof" })));

  const trimParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: buildArchedPanelGeo(1.42, 1.65, 0.18, 10), matrix: new THREE.Matrix4().makeTranslation(0, 0.08, 2.66) },
    { geo: new THREE.BoxGeometry(2.1, 0.18, 0.85), matrix: new THREE.Matrix4().makeTranslation(0, 0.09, 2.95) },
  ];
  for (const wx of [-2.12, 2.12]) {
    trimParts.push(
      { geo: new THREE.BoxGeometry(1.38, 0.16, 0.28), matrix: new THREE.Matrix4().makeTranslation(wx, 1.72, 2.78) },
      {
        geo: new THREE.BoxGeometry(0.42, 1.26, 0.12),
        matrix: new THREE.Matrix4().makeTranslation(wx - 0.72, 2.4, 2.78).multiply(new THREE.Matrix4().makeRotationY(0.28)),
      },
      {
        geo: new THREE.BoxGeometry(0.42, 1.26, 0.12),
        matrix: new THREE.Matrix4().makeTranslation(wx + 0.72, 2.4, 2.78).multiply(new THREE.Matrix4().makeRotationY(-0.28)),
      },
    );
  }
  for (const cx of [-3.18, 3.18]) {
    for (const cz of [-2.68, 2.68]) {
      trimParts.push({ geo: new THREE.BoxGeometry(0.28, 4.3, 0.28), matrix: new THREE.Matrix4().makeTranslation(cx, 2.15, cz) });
    }
  }
  root.add(new THREE.Mesh(mergePartGeometries(trimParts), new THREE.MeshStandardMaterial({ color: "#24a8a0", name: "mat_cartoon_trim" })));

  const winGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(1.06, 1.24, 0.14), matrix: new THREE.Matrix4().makeTranslation(-2.12, 2.4, 2.72) },
    { geo: new THREE.BoxGeometry(1.06, 1.24, 0.14), matrix: new THREE.Matrix4().makeTranslation(2.12, 2.4, 2.72) },
    { geo: buildArchedPanelGeo(1.04, 0.78, 0.16, 8), matrix: new THREE.Matrix4().makeTranslation(0, 4.65, 2.72) },
    { geo: new THREE.BoxGeometry(0.14, 1.2, 1.1), matrix: new THREE.Matrix4().makeTranslation(-3.22, 2.4, 0.2) },
    { geo: new THREE.BoxGeometry(0.14, 1.1, 1.05), matrix: new THREE.Matrix4().makeTranslation(4.86, 1.85, -0.3) },
  ]);
  root.add(new THREE.Mesh(winGeo, new THREE.MeshStandardMaterial({ color: "#ffe28a", name: "mat_cartoon_window" })));
  return root;
}

export function buildCandyWindmillPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Candy_Windmill";

  const towerParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.CylinderGeometry(3.25, 3.55, 1.6, 12, 2), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.CylinderGeometry(1.88, 3.15, 10.6, 12, 6), matrix: new THREE.Matrix4().makeTranslation(0, 5.3, 0) },
    { geo: new THREE.CylinderGeometry(2.68, 2.42, 0.36, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 7.65, 0) },
    { geo: new THREE.CylinderGeometry(2.62, 2.62, 0.14, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 8.45, 0) },
  ];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    towerParts.push({
      geo: new THREE.BoxGeometry(0.18, 0.78, 0.18),
      matrix: new THREE.Matrix4().makeTranslation(Math.cos(a) * 2.5, 8.06, Math.sin(a) * 2.5),
    });
  }
  root.add(new THREE.Mesh(mergePartGeometries(towerParts), new THREE.MeshStandardMaterial({ color: "#fff7ea", name: "mat_candy_tower" })));

  const domeProfile: ReadonlyArray<readonly [number, number]> = [
    [2.28, 10.35],
    [2.45, 10.62],
    [2.24, 11.25],
    [1.82, 11.95],
    [1.18, 12.62],
    [0.44, 13.12],
    [0.14, 13.55],
    [0.0, 14.05],
  ];
  const capGeo = mergePartGeometries([
    { geo: buildLatheProfileGeo(domeProfile, 12) },
    { geo: new THREE.CylinderGeometry(2.84, 2.94, 0.58, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 2.4, 0) },
    { geo: new THREE.CylinderGeometry(2.42, 2.52, 0.54, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 5.4, 0) },
    {
      geo: new THREE.CylinderGeometry(0.34, 0.68, 1.65, 10, 2),
      matrix: new THREE.Matrix4().makeTranslation(0, 9.25, 2.48).multiply(new THREE.Matrix4().makeRotationX(Math.PI * 0.5)),
    },
  ]);
  root.add(new THREE.Mesh(capGeo, new THREE.MeshStandardMaterial({ color: "#ff5b6e", name: "mat_candy_cap" })));

  const buildSailPair = (angles: readonly number[]): THREE.BufferGeometry => {
    const parts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
    const hubZ = 2.96;
    const hubY = 9.25;
    for (const rot of angles) {
      const bladeRoot = new THREE.Matrix4()
        .makeTranslation(0, hubY, hubZ)
        .multiply(new THREE.Matrix4().makeRotationZ(rot));
      parts.push({
        geo: new THREE.BoxGeometry(0.24, 5.3, 0.2),
        matrix: bladeRoot.clone().multiply(new THREE.Matrix4().makeTranslation(0, 2.75, 0)),
      });
      const slatSpecs: ReadonlyArray<readonly [number, number, number]> = [
        [1.55, 1.15, 0.85],
        [2.55, 1.38, 0.92],
        [3.6, 1.56, 0.96],
        [4.65, 1.32, 0.88],
      ];
      for (const [sy, sw, sh] of slatSpecs) {
        parts.push({
          geo: new THREE.BoxGeometry(sw, sh, 0.1),
          matrix: bladeRoot
            .clone()
            .multiply(new THREE.Matrix4().makeTranslation(sw * 0.48 + 0.08, sy, 0.08))
            .multiply(new THREE.Matrix4().makeRotationY(0.2)),
        });
      }
      parts.push({
        geo: new THREE.BoxGeometry(0.14, 4.1, 0.14),
        matrix: bladeRoot
          .clone()
          .multiply(new THREE.Matrix4().makeTranslation(1.32, 3.15, 0.16))
          .multiply(new THREE.Matrix4().makeRotationZ(-0.04)),
      });
    }
    return mergePartGeometries(parts);
  };
  root.add(
    new THREE.Mesh(
      buildSailPair([Math.PI * 0.25, Math.PI * 1.25]),
      new THREE.MeshStandardMaterial({ color: "#29c5f6", name: "mat_windmill_sail_cyan" }),
    ),
    new THREE.Mesh(
      buildSailPair([Math.PI * 0.75, Math.PI * 1.75]),
      new THREE.MeshStandardMaterial({ color: "#ffcf33", name: "mat_windmill_sail_gold" }),
    ),
  );

  const winGeo = mergePartGeometries([
    { geo: buildArchedPanelGeo(1.26, 1.55, 0.26, 8), matrix: new THREE.Matrix4().makeTranslation(0, 0.08, 3.06) },
    { geo: buildArchedPanelGeo(0.86, 0.75, 0.24, 8), matrix: new THREE.Matrix4().makeTranslation(0, 4.0, 2.66) },
    {
      geo: buildArchedPanelGeo(0.82, 0.7, 0.24, 8),
      matrix: new THREE.Matrix4().makeTranslation(2.42, 6.2, 0).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.5)),
    },
    {
      geo: buildArchedPanelGeo(0.82, 0.7, 0.24, 8),
      matrix: new THREE.Matrix4().makeTranslation(-2.42, 6.2, 0).multiply(new THREE.Matrix4().makeRotationY(-Math.PI * 0.5)),
    },
  ]);
  root.add(new THREE.Mesh(winGeo, new THREE.MeshStandardMaterial({ color: "#ffd972", name: "mat_cartoon_window" })));
  return root;
}

export function buildTrackBalloonClusterPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Track_Balloon_Cluster";

  const poleTop = new THREE.Vector3(0, 3.65, 0);
  const balloonSpecs: ReadonlyArray<{
    readonly pos: [number, number, number];
    readonly tilt: [number, number];
    readonly r: number;
    readonly h: number;
    readonly color: string;
    readonly matName: string;
  }> = [
    { pos: [-1.05, 6.45, 0.35], tilt: [0.08, 0.16], r: 1.02, h: 2.38, color: "#ffd82b", matName: "mat_balloon_yellow" },
    { pos: [0.22, 7.65, -0.22], tilt: [-0.05, -0.06], r: 1.18, h: 2.72, color: "#ff5768", matName: "mat_balloon_coral" },
    { pos: [1.08, 6.1, 0.45], tilt: [0.1, -0.18], r: 0.96, h: 2.24, color: "#22d3ee", matName: "mat_balloon_cyan" },
  ];

  const poleParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.CylinderGeometry(0.52, 0.76, 0.9, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, -0.35, 0) },
    { geo: new THREE.CylinderGeometry(0.36, 0.54, 0.32, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, 0.24, 0) },
    { geo: new THREE.CylinderGeometry(0.085, 0.14, 3.6, 8, 2), matrix: new THREE.Matrix4().makeTranslation(0, 1.9, 0) },
    { geo: new THREE.CylinderGeometry(0.24, 0.24, 0.16, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, 3.62, 0) },
  ];
  const upAxis = new THREE.Vector3(0, 1, 0);
  for (const b of balloonSpecs) {
    const target = new THREE.Vector3(b.pos[0], b.pos[1] + 0.08, b.pos[2]);
    const delta = target.clone().sub(poleTop);
    const len = delta.length();
    const mid = poleTop.clone().addScaledVector(delta, 0.5);
    const quat = new THREE.Quaternion().setFromUnitVectors(upAxis, delta.clone().normalize());
    const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
    poleParts.push({ geo: new THREE.CylinderGeometry(0.028, 0.032, len, 6, 1), matrix: m });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(poleParts),
      new THREE.MeshStandardMaterial({ color: "#f4f7fc", name: "mat_cartoon_trim" }),
    ),
  );

  for (const b of balloonSpecs) {
    const m = new THREE.Matrix4()
      .makeTranslation(b.pos[0], b.pos[1], b.pos[2])
      .multiply(new THREE.Matrix4().makeRotationX(b.tilt[0]))
      .multiply(new THREE.Matrix4().makeRotationZ(b.tilt[1]));
    const balloonGeo = mergePartGeometries([{ geo: buildSculptedBalloonGeo(b.r, b.h, 10), matrix: m }]);
    root.add(new THREE.Mesh(balloonGeo, new THREE.MeshStandardMaterial({ color: b.color, name: b.matName })));
  }
  return root;
}

export function buildCircuitGrandstandPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Circuit_Grandstand";

  const baseParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.BoxGeometry(12.8, 1.5, 6.4), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.BoxGeometry(12.6, 4.1, 0.42), matrix: new THREE.Matrix4().makeTranslation(0, 2.05, -2.85) },
    { geo: new THREE.BoxGeometry(0.42, 3.6, 5.9), matrix: new THREE.Matrix4().makeTranslation(-6.15, 1.8, 0) },
    { geo: new THREE.BoxGeometry(0.42, 3.6, 5.9), matrix: new THREE.Matrix4().makeTranslation(6.15, 1.8, 0) },
    { geo: new THREE.BoxGeometry(12.6, 0.85, 0.28), matrix: new THREE.Matrix4().makeTranslation(0, 0.42, 2.86) },
  ];
  for (let tier = 0; tier < 5; tier++) {
    const tz = 2.15 - tier * 1.05;
    const th = 0.62 + tier * 0.56;
    baseParts.push({
      geo: new THREE.BoxGeometry(11.9, th, 1.08),
      matrix: new THREE.Matrix4().makeTranslation(0, th * 0.5, tz),
    });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(baseParts),
      new THREE.MeshStandardMaterial({ color: "#f2f5fb", name: "mat_cartoon_stucco" }),
    ),
  );

  const blueSeats: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const goldSeats: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  for (let tier = 0; tier < 5; tier++) {
    const tz = 2.15 - tier * 1.05;
    const topY = 0.62 + tier * 0.56;
    const target = tier % 2 === 0 ? blueSeats : goldSeats;
    target.push(
      { geo: new THREE.BoxGeometry(11.5, 0.16, 0.56), matrix: new THREE.Matrix4().makeTranslation(0, topY + 0.12, tz + 0.1) },
      { geo: new THREE.BoxGeometry(11.5, 0.34, 0.12), matrix: new THREE.Matrix4().makeTranslation(0, topY + 0.34, tz - 0.18) },
    );
  }
  for (const dx of [-3.6, 0, 3.6]) {
    goldSeats.push({ geo: new THREE.BoxGeometry(0.18, 0.48, 4.9), matrix: new THREE.Matrix4().makeTranslation(dx, 2.25, 0.1) });
  }
  root.add(
    new THREE.Mesh(mergePartGeometries(blueSeats), new THREE.MeshStandardMaterial({ color: "#2e8bff", name: "mat_bleacher_blue" })),
    new THREE.Mesh(mergePartGeometries(goldSeats), new THREE.MeshStandardMaterial({ color: "#ffbe2e", name: "mat_bleacher_gold" })),
  );

  const steelParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.BoxGeometry(12.8, 0.24, 0.24), matrix: new THREE.Matrix4().makeTranslation(0, 5.75, -2.75) },
    { geo: new THREE.BoxGeometry(12.8, 0.22, 0.22), matrix: new THREE.Matrix4().makeTranslation(0, 6.45, 2.55) },
    { geo: new THREE.BoxGeometry(12.4, 0.12, 0.12), matrix: new THREE.Matrix4().makeTranslation(0, 1.38, 2.86) },
  ];
  for (const px of [-5.8, -1.95, 1.95, 5.8]) {
    steelParts.push(
      { geo: new THREE.CylinderGeometry(0.18, 0.22, 6.0, 8, 2), matrix: new THREE.Matrix4().makeTranslation(px, 3.0, -2.75) },
      {
        geo: new THREE.BoxGeometry(0.18, 0.22, 6.1),
        matrix: new THREE.Matrix4().makeTranslation(px, 6.12, -0.05).multiply(new THREE.Matrix4().makeRotationX(-0.13)),
      },
      {
        geo: new THREE.BoxGeometry(0.14, 2.6, 0.14),
        matrix: new THREE.Matrix4().makeTranslation(px, 5.0, -1.75).multiply(new THREE.Matrix4().makeRotationX(0.62)),
      },
    );
  }
  for (const hx of [-5.6, -2.8, 0, 2.8, 5.6]) {
    steelParts.push({ geo: new THREE.BoxGeometry(0.1, 0.62, 0.1), matrix: new THREE.Matrix4().makeTranslation(hx, 1.08, 2.86) });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(steelParts),
      new THREE.MeshStandardMaterial({ color: "#475575", name: "mat_rally_steel" }),
    ),
  );

  const redStrips: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const whiteStrips: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const stripCount = 7;
  const totalCanopyW = 13.4;
  const stripW = totalCanopyW / stripCount;
  for (let i = 0; i < stripCount; i++) {
    const sx = -totalCanopyW * 0.5 + (i + 0.5) * stripW;
    const list = i % 2 === 0 ? redStrips : whiteStrips;
    list.push(
      {
        geo: new THREE.BoxGeometry(stripW - 0.04, 0.2, 6.55),
        matrix: new THREE.Matrix4().makeTranslation(sx, 6.32, 0.02).multiply(new THREE.Matrix4().makeRotationX(-0.13)),
      },
      {
        geo: new THREE.BoxGeometry(stripW - 0.04, 0.56, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(sx, 6.42, 3.24),
      },
    );
  }
  root.add(
    new THREE.Mesh(mergePartGeometries(redStrips), new THREE.MeshStandardMaterial({ color: "#ff4757", name: "mat_canopy_red" })),
    new THREE.Mesh(mergePartGeometries(whiteStrips), new THREE.MeshStandardMaterial({ color: "#ffffff", name: "mat_canopy_white" })),
  );
  return root;
}

export function buildPuffyTreeClusterPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Puffy_Tree_Cluster";

  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.46, 0.72, 1.4, 9, 2), matrix: new THREE.Matrix4().makeTranslation(-0.35, -0.45, 0.1) },
    {
      geo: new THREE.CylinderGeometry(0.28, 0.52, 4.1, 9, 3),
      matrix: new THREE.Matrix4().makeTranslation(-0.35, 2.0, 0.1).multiply(new THREE.Matrix4().makeRotationZ(-0.05)),
    },
    {
      geo: new THREE.CylinderGeometry(0.16, 0.28, 2.1, 7, 2),
      matrix: new THREE.Matrix4().makeTranslation(-0.98, 3.7, 0.35).multiply(new THREE.Matrix4().makeRotationZ(0.46)),
    },
    {
      geo: new THREE.CylinderGeometry(0.16, 0.26, 1.9, 7, 2),
      matrix: new THREE.Matrix4().makeTranslation(0.25, 3.55, -0.25).multiply(new THREE.Matrix4().makeRotationZ(-0.42)),
    },
    { geo: new THREE.CylinderGeometry(0.32, 0.52, 1.2, 8, 1), matrix: new THREE.Matrix4().makeTranslation(1.55, -0.4, -0.55) },
    {
      geo: new THREE.CylinderGeometry(0.2, 0.36, 3.05, 8, 2),
      matrix: new THREE.Matrix4().makeTranslation(1.55, 1.5, -0.55).multiply(new THREE.Matrix4().makeRotationZ(0.08)),
    },
  ]);
  root.add(new THREE.Mesh(trunkGeo, new THREE.MeshStandardMaterial({ color: "#8a5a3c", name: "mat_puffy_bark" })));

  const mainCrownGeo = mergePartGeometries([
    { geo: buildPuffyFoliageLobeGeo(2.35, 2.55, 2.25, 10, 0.3), matrix: new THREE.Matrix4().makeTranslation(-0.4, 3.45, 0.1) },
    { geo: buildPuffyFoliageLobeGeo(1.75, 1.95, 1.7, 10, 1.4), matrix: new THREE.Matrix4().makeTranslation(-1.75, 3.65, 0.65) },
    { geo: buildPuffyFoliageLobeGeo(1.68, 1.88, 1.65, 10, 2.7), matrix: new THREE.Matrix4().makeTranslation(0.65, 3.5, -0.65) },
    { geo: buildPuffyFoliageLobeGeo(1.52, 1.75, 1.5, 9, 4.1), matrix: new THREE.Matrix4().makeTranslation(-0.95, 3.3, -1.1) },
    { geo: buildPuffyFoliageLobeGeo(1.62, 1.82, 1.58, 10, 0.9), matrix: new THREE.Matrix4().makeTranslation(1.68, 2.55, -0.55) },
    { geo: buildPuffyFoliageLobeGeo(1.22, 1.42, 1.18, 9, 3.2), matrix: new THREE.Matrix4().makeTranslation(2.45, 2.4, 0.1) },
  ]);
  root.add(new THREE.Mesh(mainCrownGeo, new THREE.MeshStandardMaterial({ color: "#34bd52", name: "mat_puffy_foliage" })));

  const brightTuftGeo = mergePartGeometries([
    { geo: buildPuffyFoliageLobeGeo(1.68, 1.75, 1.62, 10, 1.9), matrix: new THREE.Matrix4().makeTranslation(-0.32, 4.95, 0.18) },
    { geo: buildPuffyFoliageLobeGeo(1.18, 1.28, 1.15, 9, 3.8), matrix: new THREE.Matrix4().makeTranslation(1.65, 3.55, -0.45) },
  ]);
  root.add(new THREE.Mesh(brightTuftGeo, new THREE.MeshStandardMaterial({ color: "#64db58", name: "mat_puffy_foliage_bright" })));
  return root;
}

export function createDistantSkylineRingMesh(): { mesh: THREE.Mesh; texture: THREE.CanvasTexture | null } {
  let tex: THREE.CanvasTexture | null = null;
  if (typeof document !== "undefined") {
    const w = 1024;
    const h = 256;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    if (ctx) {
      const haze = ctx.createLinearGradient(0, h, 0, 0);
      haze.addColorStop(0, "rgba(14, 42, 72, 0.78)");
      haze.addColorStop(0.32, "rgba(26, 22, 54, 0.42)");
      haze.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = haze;
      ctx.fillRect(0, 0, w, h);

      const rng = createSeededRng(42);
      const drawLayer = (count: number, minH: number, maxH: number, fill: string, winAlpha: number) => {
        for (let i = 0; i < count; i++) {
          const bw = 12 + rng() * 32;
          const bh = minH + rng() * (maxH - minH);
          const bx = (i / count) * w + (rng() - 0.5) * 14;
          const by = h - bh;
          ctx.fillStyle = fill;
          ctx.fillRect(bx, by, bw, bh);
          for (let wy = by + 6; wy < h - 8; wy += 6) {
            if (rng() < 0.3) continue;
            for (let wx = bx + 2; wx < bx + bw - 4; wx += 5) {
              if (rng() < 0.65) continue;
              ctx.fillStyle = rng() < 0.55 ? `rgba(170,220,255,${winAlpha})` : `rgba(255,196,120,${winAlpha})`;
              ctx.fillRect(wx, wy, 2.2, 3.0);
            }
          }
        }
      };
      drawLayer(56, 70, 195, "#060c18", 0.36);
      drawLayer(44, 42, 132, "#091222", 0.56);
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.repeat.set(2, 1);
    }
  }
  const geo = new THREE.CylinderGeometry(350, 350, 145, 64, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    color: tex ? 0xffffff : 0x0b152a,
    map: tex,
    side: THREE.BackSide,
    transparent: true,
    opacity: tex ? 1.0 : 0.75,
    depthWrite: false,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "PressMakeDistantSkylineRing";
  mesh.position.y = 62;
  mesh.userData.pressmakeRole = "sky";
  return { mesh, texture: tex };
}

export function buildThemedPrefabMap(
  style: "coastal" | "urban-canyon" | "cartoon-circuit" | "custom",
): Record<string, THREE.Object3D> {
  if (style === "urban-canyon") {
    return {
      Tower_Glass_A: buildSculptedTowerPrefab("Tower_Glass_A", false),
      Tower_Cyber_B: buildSculptedTowerPrefab("Tower_Cyber_B", true),
    };
  }
  if (style === "cartoon-circuit") {
    return {
      Cartoon_Town_House: buildCartoonTownHousePrefab(),
      Candy_Windmill: buildCandyWindmillPrefab(),
      Track_Balloon_Cluster: buildTrackBalloonClusterPrefab(),
      Circuit_Grandstand: buildCircuitGrandstandPrefab(),
      Puffy_Tree_Cluster: buildPuffyTreeClusterPrefab(),
    };
  }
  if (style === "custom") {
    return {};
  }
  return {
    Mediterranean_Villa: buildSculptedVillaPrefab(),
    Pine_Cluster_A: buildSculptedPinePrefab(),
    Cypress_Tall_B: buildSculptedCypressPrefab(),
  };
}
