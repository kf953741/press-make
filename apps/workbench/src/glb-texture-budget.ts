interface TextureDimensions {
  width: number;
  height: number;
  bytesPerPixel: number;
}

function pngDimensions(bytes: Uint8Array, view: DataView): TextureDimensions {
  if (bytes.length < 33 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(8) !== 13 ||
      view.getUint32(12) !== 0x49484452) {
    throw new Error("Invalid GLB PNG texture header");
  }
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = view.getUint32(at);
    const type = view.getUint32(at + 4);
    if (size > bytes.length - at - 12) throw new Error("Truncated GLB PNG texture chunk");
    if (type === 0x6163544c || type === 0x6663544c) throw new Error("Animated GLB textures are unsupported");
    at += size + 12;
    if (type === 0x49454e44) break;
  }
  return { width: view.getUint32(16), height: view.getUint32(20), bytesPerPixel: bytes[24] === 16 ? 8 : 4 };
}

function jpegDimensions(bytes: Uint8Array, view: DataView): TextureDimensions {
  let at = 2;
  while (at + 3 < bytes.length && bytes[at++] === 0xff) {
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++]!;
    if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) break;
    const size = view.getUint16(at);
    if (size < 2 || size > bytes.length - at) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size < 8) break;
      return { height: view.getUint16(at + 3), width: view.getUint16(at + 5), bytesPerPixel: 4 };
    }
    at += size;
  }
  throw new Error("Could not verify GLB JPEG texture dimensions");
}

function webpDimensions(bytes: Uint8Array, view: DataView): TextureDimensions {
  const end = view.getUint32(4, true) + 8;
  if (end !== bytes.length || end < 20) throw new Error("Invalid GLB WebP texture length");
  let canvas: TextureDimensions | undefined;
  let frame: TextureDimensions | undefined;
  for (let at = 12; at + 8 <= end;) {
    const kind = view.getUint32(at);
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    at = start + size + (size % 2);
    if (at > end) throw new Error("Truncated GLB WebP texture chunk");
    if (kind === 0x414e494d || kind === 0x414e4d46) throw new Error("Animated GLB textures are unsupported");
    if (kind === 0x56503858 && size >= 10) { // VP8X
      if (bytes[start]! & 2) throw new Error("Animated GLB textures are unsupported");
      const dimension = (offset: number) => (view.getUint16(offset, true) | (bytes[offset + 2]! << 16)) + 1;
      canvas = { width: dimension(start + 4), height: dimension(start + 7), bytesPerPixel: 4 };
      continue;
    }
    let dims: TextureDimensions | undefined;
    if (kind === 0x5650384c && size >= 5 && bytes[start] === 0x2f) { // VP8L
      const packed = view.getUint32(start + 1, true);
      dims = { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1, bytesPerPixel: 4 };
    } else if (kind === 0x56503820 && size >= 10 && bytes[start + 3] === 0x9d &&
        bytes[start + 4] === 0x01 && bytes[start + 5] === 0x2a) { // VP8
      dims = {
        width: view.getUint16(start + 6, true) & 0x3fff,
        height: view.getUint16(start + 8, true) & 0x3fff,
        bytesPerPixel: 4,
      };
    }
    if (!dims) continue;
    if (frame) throw new Error("Multiple GLB WebP texture frames are unsupported");
    frame = dims;
  }
  if (!frame || (canvas && (canvas.width !== frame.width || canvas.height !== frame.height))) {
    throw new Error("Could not verify GLB WebP texture dimensions");
  }
  return frame;
}

export function readGlbTextureDimensions(bytes: Uint8Array): TextureDimensions {
  if (bytes.length < 12) throw new Error("Truncated GLB texture");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = view.getUint32(0);
  if (signature === 0x89504e47) return pngDimensions(bytes, view);
  if ((signature >>> 8) === 0xffd8ff) return jpegDimensions(bytes, view);
  if (signature === 0x52494646 && view.getUint32(8) === 0x57454250) return webpDimensions(bytes, view);
  throw new Error("GLB preview supports PNG, JPEG and static WebP textures");
}
