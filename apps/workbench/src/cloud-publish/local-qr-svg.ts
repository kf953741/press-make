/**
 * Offline zero-dependency ISO/IEC 18004 QR Code (Byte mode, EC Level M, Versions 1–12)
 * SVG renderer and strict `(canonicalUrl, qrSvg)` binding validator for Workbench Cloud Publish.
 *
 * Strictly offline (zero external QR APIs, $0 Cloudflare Free invariant), deterministic,
 * high-contrast `#000000` on `#ffffff` with standard 4-module quiet zone.
 */

export interface ValidatedCloudQrPair {
  readonly canonicalUrl: string;
  readonly qrSvg: string;
}

export interface LocalQrMatrix {
  readonly version: number;
  readonly size: number;
  readonly mask: number;
  readonly modules: readonly (readonly boolean[])[];
}

interface QrVersionEccM {
  readonly version: number;
  readonly totalCodewords: number;
  readonly dataCodewords: number;
  readonly ecCodewordsPerBlock: number;
  readonly group1Blocks: number;
  readonly group1DataCodewords: number;
  readonly group2Blocks: number;
  readonly group2DataCodewords: number;
  readonly alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 9 — Error Correction Level M (15% recovery), Versions 1–12 (up to 287 UTF-8 bytes)
const QR_VERSIONS_M: readonly QrVersionEccM[] = [
  { version: 1, totalCodewords: 26, dataCodewords: 16, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 16, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, dataCodewords: 28, ecCodewordsPerBlock: 16, group1Blocks: 1, group1DataCodewords: 28, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, dataCodewords: 44, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 44, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, dataCodewords: 64, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 32, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, dataCodewords: 86, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 43, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, dataCodewords: 108, ecCodewordsPerBlock: 16, group1Blocks: 4, group1DataCodewords: 27, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, dataCodewords: 124, ecCodewordsPerBlock: 18, group1Blocks: 4, group1DataCodewords: 31, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, dataCodewords: 154, ecCodewordsPerBlock: 22, group1Blocks: 2, group1DataCodewords: 38, group2Blocks: 2, group2DataCodewords: 39, alignmentCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, dataCodewords: 182, ecCodewordsPerBlock: 22, group1Blocks: 3, group1DataCodewords: 36, group2Blocks: 2, group2DataCodewords: 37, alignmentCenters: [6, 26, 46] },
  { version: 10, totalCodewords: 346, dataCodewords: 216, ecCodewordsPerBlock: 26, group1Blocks: 4, group1DataCodewords: 43, group2Blocks: 1, group2DataCodewords: 44, alignmentCenters: [6, 28, 50] },
  { version: 11, totalCodewords: 404, dataCodewords: 254, ecCodewordsPerBlock: 30, group1Blocks: 1, group1DataCodewords: 50, group2Blocks: 4, group2DataCodewords: 51, alignmentCenters: [6, 30, 54] },
  { version: 12, totalCodewords: 466, dataCodewords: 290, ecCodewordsPerBlock: 22, group1Blocks: 6, group1DataCodewords: 36, group2Blocks: 2, group2DataCodewords: 37, alignmentCenters: [6, 32, 58] },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let val = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = val;
    GF_LOG[val] = i;
    val <<= 1;
    if (val & 0x100) val ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function selectVersionForBytes(byteLength: number): QrVersionEccM {
  for (const spec of QR_VERSIONS_M) {
    const charCountBits = spec.version <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + charCountBits + byteLength * 8;
    if (totalBitsNeeded <= spec.dataCodewords * 8) {
      return spec;
    }
  }
  throw new Error(`QR payload length (${byteLength} bytes) exceeds offline Version 12 capacity`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionEccM): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  // Mode 0100 = Byte mode
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i]!, 8);
  }
  const capacityBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminatorLen);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }
  const out = new Uint8Array(spec.dataCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j]!;
    }
    out[idx++] = b;
  }
  let padToggle = 0;
  while (idx < spec.dataCodewords) {
    out[idx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: QrVersionEccM): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const block = data.subarray(offset, offset + spec.group1DataCodewords);
    offset += spec.group1DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const block = data.subarray(offset, offset + spec.group2DataCodewords);
    offset += spec.group2DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecCodewordsPerBlock));
  }
  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) result[pos++] = block[i]!;
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      result[pos++] = ec[i]!;
    }
  }
  return result;
}

function computeFormatBitsEccM(mask: number): number {
  // EC Level M = 00 (2 bits), followed by 3-bit mask
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return false;
  }
}

function scoreMaskPenalty(modules: boolean[][], size: number): number {
  let penalty = 0;

  // Rule 1: Adjacent modules in row/column of same color
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r]![c]!;
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns flanked by 4 light modules
  const p1 = [true, false, true, true, true, false, true, false, false, false, false];
  const p2 = [false, false, false, false, true, false, true, true, true, false, true];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k += 1) {
        const v = modules[r]![c + k]!;
        if (v !== p1[k]) m1 = false;
        if (v !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r <= size - 11; r += 1) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k += 1) {
        const v = modules[r + k]![c]!;
        if (v !== p1[k]) m1 = false;
        if (v !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) dark += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs((dark * 100) / total - 50) / 5);
  penalty += k * 10;

  return penalty;
}

function drawFormatInfo(modules: boolean[][], size: number, mask: number): void {
  const bits = computeFormatBitsEccM(mask);
  for (let i = 0; i <= 5; i += 1) {
    const bit = ((bits >>> i) & 1) === 1;
    modules[i]![8] = bit;
  }
  modules[7]![8] = ((bits >>> 6) & 1) === 1;
  modules[8]![8] = ((bits >>> 7) & 1) === 1;
  modules[8]![7] = ((bits >>> 8) & 1) === 1;
  for (let i = 9; i < 15; i += 1) {
    modules[8]![14 - i] = ((bits >>> i) & 1) === 1;
  }

  for (let i = 0; i < 8; i += 1) {
    modules[8]![size - 1 - i] = ((bits >>> i) & 1) === 1;
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i]![8] = ((bits >>> i) & 1) === 1;
  }
  modules[size - 8]![8] = true; // Dark module
}

export function encodeLocalQrMatrix(text: string): LocalQrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersionForBytes(bytes.length);
  const size = spec.version * 4 + 17;
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const codewords = interleaveCodewords(dataCodewords, spec);

  const baseModules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFunctionModule = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunctionModule(6, i, i % 2 === 0);
    setFunctionModule(i, 6, i % 2 === 0);
  }

  // Finder patterns + 1-module separators
  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunctionModule(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const cy = centers[i]!;
      const cx = centers[j]!;
      const inTopLeft = i === 0 && j === 0;
      const inTopRight = i === 0 && j === centers.length - 1;
      const inBottomLeft = i === centers.length - 1 && j === 0;
      if (inTopLeft || inTopRight || inBottomLeft) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunctionModule(cy + dy, cx + dx, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas (including dark module)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunctionModule(8, i, false);
      setFunctionModule(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(8, size - 1 - i, false);
    setFunctionModule(size - 1 - i, 8, false);
  }
  setFunctionModule(size - 8, 8, true);

  // Version info blocks (Version >= 7)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(a, b, bit);
      setFunctionModule(b, a, bit);
    }
  }

  // Place data + EC bits in standard upward/downward zigzag
  let bitIndex = 0;
  const totalDataBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalDataBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1;
        }
        baseModules[r]![c] = dark;
        bitIndex += 1;
      }
    }
  }

  // Evaluate all 8 masks and pick the lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : maskBit(mask, r, c) ? !val : val)),
    );
    drawFormatInfo(candidate, size, mask);
    const penalty = scoreMaskPenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    modules: bestModules,
  };
}

function canonicalizeSafeCloudQrUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("QR URL must not be empty or contain control characters");
  }
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error("QR URL must not contain embedded credentials");
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost")) {
      return parsed.toString();
    }
  }
  throw new Error(`Unsupported QR URL protocol: ${parsed.protocol}`);
}

/**
 * Deterministically renders an ISO-18004 QR SVG with a 4-module white quiet zone
 * and crisp black modules for any validated cloud share URL.
 */
export function renderLocalCloudQrSvg(rawUrl: string): string {
  const canonicalUrl = canonicalizeSafeCloudQrUrl(rawUrl);
  const qr = encodeLocalQrMatrix(canonicalUrl);
  const quietZone = 4;
  const total = qr.size + quietZone * 2;
  const pathParts: string[] = [];
  for (let r = 0; r < qr.size; r += 1) {
    const row = qr.modules[r]!;
    let c = 0;
    while (c < qr.size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < qr.size && row[c]) c += 1;
      const runLen = c - start;
      pathParts.push(`M${start + quietZone},${r + quietZone}h${runLen}v1h-${runLen}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${pathParts.join("")}" fill="#000000"/></svg>`;
}

/**
 * Resolves a validated `(canonicalUrl, qrSvg)` pair for a target share URL.
 * - NEVER accepts an explicit SVG if it matches `forbiddenOtherQrSvg` from a different URL
 *   (e.g., `/g/<releaseId>` when displaying `/p/<slug>`).
 * - Deterministically renders locally offline when no valid bound SVG is present.
 * - Returns `null` if local SVG rendering fails so the UI can show URL + retry without mismatch.
 */
export function resolveStrictCloudQrPair(params: {
  readonly canonicalUrl: string;
  readonly explicitQrSvg?: string | null;
  readonly forbiddenOtherUrl?: string | null;
  readonly forbiddenOtherQrSvg?: string | null;
  readonly renderQrSvg?: (canonicalUrl: string) => string;
}): ValidatedCloudQrPair | null {
  let canonicalUrl: string;
  try {
    canonicalUrl = canonicalizeSafeCloudQrUrl(params.canonicalUrl);
  } catch {
    return null;
  }

  let canonicalOtherUrl: string | null = null;
  if (params.forbiddenOtherUrl) {
    try {
      canonicalOtherUrl = canonicalizeSafeCloudQrUrl(params.forbiddenOtherUrl);
    } catch {
      canonicalOtherUrl = params.forbiddenOtherUrl.trim();
    }
  }
  const hasDistinctOtherUrl = Boolean(canonicalOtherUrl && canonicalOtherUrl !== canonicalUrl);
  const forbiddenSvg = hasDistinctOtherUrl ? params.forbiddenOtherQrSvg?.trim() || null : null;

  const explicit = params.explicitQrSvg?.trim();
  if (explicit && explicit.startsWith("<svg") && (!forbiddenSvg || explicit !== forbiddenSvg)) {
    return { canonicalUrl, qrSvg: explicit };
  }

  const render = params.renderQrSvg ?? renderLocalCloudQrSvg;
  try {
    const generated = render(canonicalUrl)?.trim();
    if (!generated || !generated.startsWith("<svg")) {
      return null;
    }
    if (forbiddenSvg && generated === forbiddenSvg) {
      return null;
    }
    return { canonicalUrl, qrSvg: generated };
  } catch {
    return null;
  }
}
