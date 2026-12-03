// Deterministic test mesh with four independent low corner nodes and an
// indexed deck. Does not depend on any shipped game, art kit or provider.
export function buildFourWheelGlb(grid = 2): Buffer {
  const body: number[] = [], bodyIndices: number[] = [];
  for (let row = 0; row <= grid; row++) for (let col = 0; col <= grid; col++) {
    body.push(-1 + col / grid * 2, 1.05, -1.35 + row / grid * 2.7);
    if (row < grid && col < grid) {
      const i = row * (grid + 1) + col;
      bodyIndices.push(i, i + grid + 1, i + 1, i + 1, i + grid + 1, i + grid + 2);
    }
  }
  const wheel = [-.5,-.5,-.5, .5,-.5,-.5, .5,.5,-.5, -.5,.5,-.5,
    -.5,-.5,.5, .5,-.5,.5, .5,.5,.5, -.5,.5,.5];
  const wheelIndices = [0,2,1,0,3,2, 4,5,6,4,6,7, 0,1,5,0,5,4,
    3,7,6,3,6,2, 1,2,6,1,6,5, 0,4,7,0,7,3];
  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number }[] = [];
  const accessors: { bufferView: number; type: string; count: number; componentType: number; min?: number[]; max?: number[] }[] = [];
  const add = (nums: number[], type: "VEC3" | "SCALAR", min?: number[], max?: number[]) => {
    const bytes = Buffer.alloc(nums.length * 4);
    nums.forEach((v, i) => type === "VEC3" ? bytes.writeFloatLE(v, i * 4) : bytes.writeUInt32LE(v, i * 4));
    const bufferView = bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length }) - 1;
    chunks.push(bytes); offset += bytes.length;
    return accessors.push({ bufferView, type, count: nums.length / (type === "VEC3" ? 3 : 1),
      componentType: type === "VEC3" ? 5126 : 5125,
      ...(min && max ? { min, max } : {}) }) - 1;
  };
  const deck = { attributes: { POSITION: add(body, "VEC3", [-1,1.05,-1.35], [1,1.05,1.35]) }, indices: add(bodyIndices, "SCALAR") };
  const roller = { attributes: { POSITION: add(wheel, "VEC3", [-.5,-.5,-.5], [.5,.5,.5]) }, indices: add(wheelIndices, "SCALAR") };
  const nodes = [{ name: "Platform", mesh: 0 },
    ...[["fl", -.92, -.99], ["fr", .92, -.99], ["rl", -.92, .99], ["rr", .92, .99]].map(([id, x, z]) => ({
      name: `wheel_${id}`, mesh: 1, translation: [x, .22, z], scale: [.28,.36,.43],
    }))];
  const text = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scene: 0,
    scenes: [{ nodes: [0,1,2,3,4] }], nodes, meshes: [{ primitives: [deck] }, { primitives: [roller] }],
    buffers: [{ byteLength: offset }], bufferViews, accessors }));
  const json = Buffer.concat([text, Buffer.alloc((4 - text.length % 4) % 4, 0x20)]);
  const bin = Buffer.concat(chunks);
  const header = Buffer.alloc(20);
  header.write("glTF"); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length); binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}
