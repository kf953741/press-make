export * from "./humanoid-glb.fixture.js";
export * from "./humanoid-rig/test-fixtures.js";

export function withGlbFixtureDocument(glb: Buffer, transform: (doc: any, bin: Buffer) => void): Buffer {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString("utf8", 20, jsonEnd));
  const chunks = Buffer.from(glb.subarray(jsonEnd));
  transform(doc, chunks.subarray(8));
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(json.length + padding.length, 12);
  header.writeUInt32LE(20 + json.length + padding.length + chunks.length, 8);
  return Buffer.concat([header, json, padding, chunks]);
}
