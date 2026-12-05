// Deterministic 36-bone skinned humanoid test mesh (height 1.75m, >100 tris).
// Does not depend on any shipped game, art kit, or external provider.
const HUMANOID_36_JOINTS = [
  "root", "hips", "spine", "spine1", "spine2", "neck", "head",
  "shoulder_l", "upperarm_l", "lowerarm_l", "hand_l", "hand_item_l", "thumb_l", "index_l", "middle_l",
  "shoulder_r", "upperarm_r", "lowerarm_r", "hand_r", "hand_item_r", "thumb_r", "index_r", "middle_r",
  "thigh_l", "calf_l", "foot_l", "toe_l",
  "thigh_r", "calf_r", "foot_r", "toe_r",
  "eye_l", "eye_r", "jaw", "cape_01", "cape_02",
] as const;

export function buildSkinnedHumanoidGlb(radial = 12, rings = 6): Buffer {
  const positions: number[] = [];
  const indices: number[] = [];
  const joints0: number[] = [];
  const weights0: number[] = [];
  const height = 1.75;
  const radius = 0.25;

  for (let r = 0; r <= rings; r++) {
    const y = (r / rings) * height;
    for (let s = 0; s < radial; s++) {
      const a = (2 * Math.PI * s) / radial;
      positions.push(Math.cos(a) * radius, y, Math.sin(a) * radius);
      joints0.push(1, 0, 0, 0);
      weights0.push(1, 0, 0, 0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radial; s++) {
      const next = (s + 1) % radial;
      const a = r * radial + s;
      const b = r * radial + next;
      const c = (r + 1) * radial + s;
      const d = (r + 1) * radial + next;
      indices.push(a, c, b, b, c, d);
    }
  }

  const ibm: number[] = [];
  for (let i = 0; i < HUMANOID_36_JOINTS.length; i++) {
    ibm.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  }

  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [];
  const accessors: { bufferView: number; type: string; count: number; componentType: number; min?: number[]; max?: number[] }[] = [];

  const pushView = (raw: Buffer, target?: number) => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); offset += pad; }
    const bufferView = bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.length, ...(target ? { target } : {}) }) - 1;
    chunks.push(raw);
    offset += raw.length;
    return bufferView;
  };

  const posBuf = Buffer.from(new Float32Array(positions).buffer);
  const idxBuf = Buffer.from(new Uint16Array(indices).buffer);
  const jntBuf = Buffer.from(new Uint16Array(joints0).buffer);
  const wgtBuf = Buffer.from(new Float32Array(weights0).buffer);
  const ibmBuf = Buffer.from(new Float32Array(ibm).buffer);

  const vertCount = positions.length / 3;
  const posAcc = accessors.push({
    bufferView: pushView(posBuf, 34962),
    componentType: 5126, count: vertCount, type: "VEC3",
    min: [-radius, 0, -radius], max: [radius, height, radius],
  }) - 1;
  const idxAcc = accessors.push({
    bufferView: pushView(idxBuf, 34963),
    componentType: 5123, count: indices.length, type: "SCALAR",
  }) - 1;
  const jntAcc = accessors.push({
    bufferView: pushView(jntBuf, 34962),
    componentType: 5123, count: vertCount, type: "VEC4",
  }) - 1;
  const wgtAcc = accessors.push({
    bufferView: pushView(wgtBuf, 34962),
    componentType: 5126, count: vertCount, type: "VEC4",
  }) - 1;
  const ibmAcc = accessors.push({
    bufferView: pushView(ibmBuf),
    componentType: 5126, count: HUMANOID_36_JOINTS.length, type: "MAT4",
  }) - 1;

  const binPad = (4 - (offset % 4)) % 4;
  if (binPad) { chunks.push(Buffer.alloc(binPad)); offset += binPad; }
  const bin = Buffer.concat(chunks);

  const jointNodeIndices = HUMANOID_36_JOINTS.map((_, i) => i + 1);
  const nodes: Array<Record<string, unknown>> = [
    { name: "HumanoidHero", mesh: 0, skin: 0 },
    ...HUMANOID_36_JOINTS.map((name, i) => (
      i === 0 ? { name, children: jointNodeIndices.slice(1) } : { name }
    )),
  ];

  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes,
    meshes: [{
      name: "HumanoidHero",
      primitives: [{ attributes: { POSITION: posAcc, JOINTS_0: jntAcc, WEIGHTS_0: wgtAcc }, indices: idxAcc }],
    }],
    skins: [{
      name: "HumanoidRig",
      skeleton: 1,
      joints: jointNodeIndices,
      inverseBindMatrices: ibmAcc,
    }],
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const json = Buffer.concat([jsonRaw, Buffer.alloc((4 - (jsonRaw.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}
