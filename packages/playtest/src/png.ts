import { crc32, inflateSync } from "node:zlib";

export function decodeStandardPngRgba(
  png: Buffer,
): { width: number; height: number; pixels: Uint8Array; channels: number } {
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  if (png.length < 45 || !png.subarray(0, 8).equals(signature)) {
    throw new Error("Invalid PNG screenshot signature");
  }
  let width = 0;
  let height = 0;
  let channels = 0;
  let ended = false;
  let idatClosed = false;
  const idats: Buffer[] = [];
  let pos = 8;
  while (pos < png.length) {
    if (png.length - pos < 12) throw new Error("Truncated PNG chunk");
    const len = png.readUInt32BE(pos);
    const end = pos + 12 + len;
    if (end > png.length) throw new Error("Truncated PNG chunk payload");
    const type = png.toString("ascii", pos + 4, pos + 8);
    const data = png.subarray(pos + 8, end - 4);
    if (crc32(png.subarray(pos + 4, end - 4)) !== png.readUInt32BE(end - 4)) {
      throw new Error(`Invalid PNG ${type} checksum`);
    }
    if (pos === 8 && type !== "IHDR") throw new Error("PNG must begin with IHDR");
    if (type === "IHDR") {
      if (pos !== 8 || len !== 13) throw new Error("Invalid PNG IHDR");
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const colorType = data[9];
      if (width === 0 || height === 0 || data[8] !== 8 ||
          (colorType !== 2 && colorType !== 6) || data[10] || data[11] || data[12]) {
        throw new Error("Unsupported screenshot PNG IHDR");
      }
      channels = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") {
      if (idatClosed) throw new Error("PNG IDAT chunks must be contiguous");
      idats.push(data);
    } else if (type === "IEND") {
      if (len !== 0 || end !== png.length) throw new Error("Invalid PNG IEND");
      ended = true;
      break;
    } else if (idats.length > 0) {
      idatClosed = true;
    }
    pos = end;
  }

  if (!ended || !idats.some((chunk) => chunk.length > 0)) {
    throw new Error("Incomplete PNG: requires IDAT and IEND");
  }
  const stride = width * channels;
  const decodedLength = (stride + 1) * height;
  if (decodedLength > 64 * 1024 * 1024) throw new Error("Screenshot PNG exceeds decoded size limit");
  const inflated = inflateSync(Buffer.concat(idats), { maxOutputLength: decodedLength });
  if (inflated.length !== decodedLength) throw new Error("Invalid PNG scanline length");
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = inflated[srcRow]!;
    if (filter > 4) throw new Error("Invalid PNG scanline filter");
    const dstRow = y * stride;
    for (let i = 0; i < stride; i++) {
      const raw = inflated[srcRow + 1 + i]!;
      const a = i >= channels ? pixels[dstRow + i - channels]! : 0;
      const b = y > 0 ? pixels[dstRow - stride + i]! : 0;
      const c = y > 0 && i >= channels ? pixels[dstRow - stride + i - channels]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (raw + pr) & 0xff;
      }
      pixels[dstRow + i] = val;
    }
  }
  return { width, height, pixels, channels };
}
