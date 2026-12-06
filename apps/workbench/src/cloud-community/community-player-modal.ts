import {
  buildPortalEmbedIframeAttributes,
  DEFAULT_PORTAL_ORIGIN,
  DEFAULT_SANDBOX_HOST_PATTERN,
  isAllowedCloudPlayUrl,
  isAllowedDesktopCloudCoverUrl,
  isValidReleaseId,
  type CloudCommunityReleaseCard,
  type CloudDesktopPortalOriginInfo,
  type CloudOriginConfigInput,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import type { I18nKey, I18nParams } from "../i18n.js";

export interface CloudCommunityEngagementPatch {
  readonly viewCount?: number;
  readonly likeCount?: number;
  readonly viewerHasLiked?: boolean;
}

export interface CloudCommunityPlayerModalOptions {
  readonly backdrop: HTMLElement | null;
  readonly bridge: Partial<PressMakeCloudDesktopBridge>;
  readonly t: (key: I18nKey, params?: I18nParams) => string;
  readonly formatQrSvgDataUrl?: (svg: string) => string;
  readonly copyText?: (text: string, label: string) => Promise<void> | void;
  readonly openExternalUrl?: (url: string) => Promise<void> | void;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly getSignedIn?: () => boolean;
  readonly onRequestAuth?: () => void;
  readonly onEngagementUpdated?: (
    releaseId: string,
    patch: CloudCommunityEngagementPatch,
  ) => void;
  readonly onClose?: () => void;
}

// ============================================================================
// Pure Formatting, Safe URL, Avatar, and Safe SVG DOM Helpers (Zero innerHTML)
// ============================================================================

const SVG_NS = "http://www.w3.org/2000/svg";

export interface SvgIconPathSpec {
  readonly tag: "path" | "circle" | "rect" | "polygon" | "line" | "polyline";
  readonly attrs: Readonly<Record<string, string>>;
}

export function createSvgIcon(params: {
  readonly size?: number;
  readonly viewBox?: string;
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: string;
  readonly paths: readonly SvgIconPathSpec[];
  readonly className?: string;
}): Element {
  const doc = document as Document & {
    createElementNS?: (ns: string, tag: string) => Element;
  };
  const makeNode = (tag: string): Element =>
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);

  const svg = makeNode("svg");
  const size = String(params.size ?? 14);
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("viewBox", params.viewBox ?? "0 0 24 24");
  svg.setAttribute("fill", params.fill ?? "none");
  svg.setAttribute("stroke", params.stroke ?? "currentColor");
  svg.setAttribute("stroke-width", params.strokeWidth ?? "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (params.className) {
    svg.setAttribute("class", params.className);
  }
  for (const spec of params.paths) {
    const child = makeNode(spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) {
      child.setAttribute(k, v);
    }
    svg.appendChild(child);
  }
  return svg;
}

export function createEyeIcon(size = 13): Element {
  return createSvgIcon({
    size,
    paths: [
      { tag: "path", attrs: { d: "M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" } },
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "2.8" } },
    ],
  });
}

export function createHeartIcon(filled: boolean, size = 13): Element {
  return createSvgIcon({
    size,
    fill: filled ? "currentColor" : "none",
    paths: [
      {
        tag: "path",
        attrs: {
          d: "M12 20.4l-1.35-1.23C5.6 14.6 2.5 11.78 2.5 8.3A4.8 4.8 0 0 1 7.3 3.5c1.74 0 3.41.81 4.7 2.13A6.23 6.23 0 0 1 16.7 3.5a4.8 4.8 0 0 1 4.8 4.8c0 3.48-3.1 6.3-8.15 10.88L12 20.4z",
        },
      },
    ],
  });
}

export function formatCompactCount(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "0";
  const n = Math.floor(value);
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

export function isSafeCommunityExternalUrl(
  raw: string | null | undefined,
  config?: CloudOriginConfigInput,
  releaseId?: string,
): boolean {
  if (typeof raw !== "string") return false;
  try {
    return isAllowedCloudPlayUrl(raw, config, releaseId);
  } catch {
    return false;
  }
}

export function buildCommunityReportUrl(
  playUrl: string | null | undefined,
  config?: CloudOriginConfigInput,
  releaseId?: string,
): string | null {
  if (!isSafeCommunityExternalUrl(playUrl, config, releaseId)) return null;
  const parsed = new URL(playUrl!);
  parsed.hash = "report";
  return parsed.toString();
}

const pendingLikes = new WeakMap<Partial<PressMakeCloudDesktopBridge>, Set<string>>();

export function lockCommunityLike(
  bridge: Partial<PressMakeCloudDesktopBridge>,
  releaseId: string,
): (() => void) | null {
  let pending = pendingLikes.get(bridge);
  if (!pending) {
    pending = new Set();
    pendingLikes.set(bridge, pending);
  }
  if (pending.has(releaseId)) return null;
  pending.add(releaseId);
  return () => pending.delete(releaseId);
}

export function isSafeDesktopCoverImageSrc(
  rawUrl: string | null | undefined,
  originConfig?: CloudOriginConfigInput,
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(trimmed)) return true;
  try {
    return isAllowedDesktopCloudCoverUrl(trimmed, originConfig);
  } catch {
    return false;
  }
}

const AVATAR_PALETTE = [
  "#2563eb",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#db2777",
  "#0891b2",
  "#4f46e5",
] as const;

export function getAuthorInitial(author: {
  readonly displayName?: string;
  readonly handle?: string;
}): string {
  const source = (author.displayName || author.handle || "").trim();
  if (!source) return "?";
  const first = Array.from(source)[0] ?? "?";
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

export function getAuthorAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]!;
}

export function isUnauthorizedCloudError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b401\b|UNAUTHORIZED|not\s+signed\s+in|sign\s*in\s+required|未登录|请先登录/i.test(msg);
}

export function defaultFormatQrSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// ============================================================================
// Pure Zero-Dependency ISO/IEC 18004 QR Code SVG Generator (ECC M, Versions 1..10)
// ============================================================================

interface QrVersionSpecM {
  readonly version: number;
  readonly totalDataCodewords: number;
  readonly ecPerBlock: number;
  readonly blocks: ReadonlyArray<readonly [count: number, dataWords: number]>;
  readonly alignment: readonly number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level M) + Annex E Alignment Coordinates
const QR_VERSIONS_M: readonly QrVersionSpecM[] = [
  { version: 1, totalDataCodewords: 16, ecPerBlock: 10, blocks: [[1, 16]], alignment: [] },
  { version: 2, totalDataCodewords: 28, ecPerBlock: 16, blocks: [[1, 28]], alignment: [6, 18] },
  { version: 3, totalDataCodewords: 44, ecPerBlock: 26, blocks: [[1, 44]], alignment: [6, 22] },
  { version: 4, totalDataCodewords: 64, ecPerBlock: 18, blocks: [[2, 32]], alignment: [6, 26] },
  { version: 5, totalDataCodewords: 86, ecPerBlock: 24, blocks: [[2, 43]], alignment: [6, 30] },
  { version: 6, totalDataCodewords: 108, ecPerBlock: 16, blocks: [[4, 27]], alignment: [6, 34] },
  { version: 7, totalDataCodewords: 124, ecPerBlock: 18, blocks: [[4, 31]], alignment: [6, 22, 38] },
  {
    version: 8,
    totalDataCodewords: 154,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    alignment: [6, 24, 42],
  },
  {
    version: 9,
    totalDataCodewords: 182,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    alignment: [6, 26, 46],
  },
  {
    version: 10,
    totalDataCodewords: 216,
    ecPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    alignment: [6, 28, 50],
  },
];

function qrGfMul(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  while (y > 0) {
    if (y & 1) result ^= x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
    y >>>= 1;
  }
  return result;
}

function qrRsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ qrGfMul(poly[j]!, root);
    }
    poly = next;
    root = qrGfMul(root, 2);
  }
  return poly;
}

function qrRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = qrRsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] = rem[j]! ^ qrGfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function qrEncodeFormatBitsM(mask: number): number {
  // ECC Level M indicator = 0b00
  const data = mask & 0x7;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function qrEncodeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function qrMaskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function qrPenaltyScore(modules: Uint8Array, size: number): number {
  let penalty = 0;
  const at = (r: number, c: number): number => modules[r * size + c]!;

  // Rule 1: Runs of >= 5 same-colored modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = at(r, 0);
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const color = at(r, c);
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = at(0, c);
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const color = at(r, c);
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns bordered by 4 light modules
  const hasPatternRow = (r: number, c: number): boolean =>
    (at(r, c) === 1 &&
      at(r, c + 1) === 0 &&
      at(r, c + 2) === 1 &&
      at(r, c + 3) === 1 &&
      at(r, c + 4) === 1 &&
      at(r, c + 5) === 0 &&
      at(r, c + 6) === 1 &&
      at(r, c + 7) === 0 &&
      at(r, c + 8) === 0 &&
      at(r, c + 9) === 0 &&
      at(r, c + 10) === 0) ||
    (at(r, c) === 0 &&
      at(r, c + 1) === 0 &&
      at(r, c + 2) === 0 &&
      at(r, c + 3) === 0 &&
      at(r, c + 4) === 1 &&
      at(r, c + 5) === 0 &&
      at(r, c + 6) === 1 &&
      at(r, c + 7) === 1 &&
      at(r, c + 8) === 1 &&
      at(r, c + 9) === 0 &&
      at(r, c + 10) === 1);

  const hasPatternCol = (r: number, c: number): boolean =>
    (at(r, c) === 1 &&
      at(r + 1, c) === 0 &&
      at(r + 2, c) === 1 &&
      at(r + 3, c) === 1 &&
      at(r + 4, c) === 1 &&
      at(r + 5, c) === 0 &&
      at(r + 6, c) === 1 &&
      at(r + 7, c) === 0 &&
      at(r + 8, c) === 0 &&
      at(r + 9, c) === 0 &&
      at(r + 10, c) === 0) ||
    (at(r, c) === 0 &&
      at(r + 1, c) === 0 &&
      at(r + 2, c) === 0 &&
      at(r + 3, c) === 0 &&
      at(r + 4, c) === 1 &&
      at(r + 5, c) === 0 &&
      at(r + 6, c) === 1 &&
      at(r + 7, c) === 1 &&
      at(r + 8, c) === 1 &&
      at(r + 9, c) === 0 &&
      at(r + 10, c) === 1);

  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (hasPatternRow(r, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (hasPatternCol(r, c)) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i]!;
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): { readonly size: number; readonly modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  const spec = QR_VERSIONS_M.find((v) => {
    const countBits = v.version >= 10 ? 16 : 8;
    const maxBytes = Math.floor((v.totalDataCodewords * 8 - 4 - countBits) / 8);
    return bytes.length <= maxBytes;
  });
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes)`);
  }

  // 1. Build bit stream: Byte mode (0100) + length + payload + terminator + pad bytes
  const bitBuf: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bitBuf.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.totalDataCodewords * 8;
  const termLen = Math.min(4, totalDataBits - bitBuf.length);
  pushBits(0, termLen);
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);

  const dataWords = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < bitBuf.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bitBuf[i * 8 + b]!;
    dataWords[i] = byte;
  }
  const padPattern = [0xec, 0x11];
  let padIdx = 0;
  for (let i = bitBuf.length / 8; i < spec.totalDataCodewords; i++) {
    dataWords[i] = padPattern[padIdx++ % 2]!;
  }

  // 2. Split into RS blocks & interleave
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataBlockLen = 0;
  for (const [count, len] of spec.blocks) {
    if (len > maxDataBlockLen) maxDataBlockLen = len;
    for (let i = 0; i < count; i++) {
      const slice = dataWords.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(qrRsRemainder(slice, spec.ecPerBlock));
    }
  }

  const codewords: number[] = [];
  for (let i = 0; i < maxDataBlockLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) codewords.push(blk[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) codewords.push(ec[i]!);
  }

  // 3. Place function patterns
  const size = 17 + 4 * spec.version;
  const baseModules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    baseModules[r * size + c] = dark ? 1 : 0;
    isFunction[r * size + c] = 1;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onOuterBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onOuterBorder || inInner));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const coords = spec.alignment;
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      const rCenter = coords[i]!;
      const cCenter = coords[j]!;
      const nearTopLeft = i === 0 && j === 0;
      const nearTopRight = i === 0 && j === coords.length - 1;
      const nearBottomLeft = i === coords.length - 1 && j === 0;
      if (nearTopLeft || nearTopRight || nearBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info cells + fixed dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(4 * spec.version + 9, 8, true);

  // Version info for Version >= 7
  if (spec.version >= 7) {
    const vBits = qrEncodeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(a, size - 11 + b, dark);
      setFunc(size - 11 + b, a, dark);
    }
  }

  // 4. Zigzag data placement
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunction[r * size + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        baseModules[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  // 5. Try all 8 masks and choose lowest penalty
  const writeFormat = (grid: Uint8Array, mask: number) => {
    const fmt = qrEncodeFormatBitsM(mask);
    const bit = (idx: number) => (fmt >>> idx) & 1;
    // Copy 1 around top-left finder
    for (let i = 0; i <= 5; i++) grid[8 * size + i] = bit(14 - i);
    grid[8 * size + 7] = bit(8);
    grid[8 * size + 8] = bit(7);
    grid[7 * size + 8] = bit(6);
    for (let i = 0; i <= 5; i++) grid[(5 - i) * size + 8] = bit(5 - i);
    // Copy 2 split bottom-left & top-right
    for (let i = 0; i <= 6; i++) grid[(size - 1 - i) * size + 8] = bit(14 - i);
    for (let i = 0; i <= 7; i++) grid[8 * size + (size - 8 + i)] = bit(7 - i);
  };

  let bestModules = baseModules;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r * size + c] && qrMaskMatches(mask, r, c)) {
          candidate[r * size + c] = candidate[r * size + c]! ^ 1;
        }
      }
    }
    writeFormat(candidate, mask);
    const score = qrPenaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }

  return { size, modules: bestModules };
}

export function renderPlayUrlQrSvg(url: string, quietZone = 3): string {
  const { size, modules } = encodeQrMatrix(url);
  const viewSize = size + quietZone * 2;
  const pathParts: string[] = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (modules[r * size + c] === 1) {
        const start = c;
        while (c < size && modules[r * size + c] === 1) c += 1;
        pathParts.push(`M${start + quietZone},${r + quietZone}h${c - start}v1h-${c - start}z`);
      } else {
        c += 1;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges"><rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/><path d="${pathParts.join("")}" fill="#111113"/></svg>`;
}

// ============================================================================
// Sandboxed Player Modal Controller
// ============================================================================

let viewNonceCounter = 0;

function createViewSessionNonce(): string {
  viewNonceCounter += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `pmv-${Date.now().toString(36)}-${viewNonceCounter}-${rand}`.slice(0, 48);
}

export class CloudCommunityPlayerModal {
  private opened = false;
  private openGeneration = 0;
  private currentCard: CloudCommunityReleaseCard | null = null;
  private cachedOriginInfo: CloudDesktopPortalOriginInfo | null = null;
  private activeIframe: HTMLIFrameElement | null = null;
  private loadingEl: HTMLElement | null = null;
  private stageEl: HTMLElement | null = null;
  private viewsValueEl: HTMLElement | null = null;
  private likeBtnEl: HTMLButtonElement | null = null;
  private qrBtnEl: HTMLButtonElement | null = null;
  private qrPopoverEl: HTMLElement | null = null;
  private qrOpen = false;
  private likeBusy = false;
  private readonly viewSessionNonce = createViewSessionNonce();
  private readonly onBackdropClick: (ev: MouseEvent) => void;

  constructor(private readonly opts: CloudCommunityPlayerModalOptions) {
    this.onBackdropClick = (ev: MouseEvent) => {
      if (ev.target === this.opts.backdrop) {
        this.close();
      }
    };
    this.opts.backdrop?.addEventListener("click", this.onBackdropClick as EventListener);
  }

  isOpen(): boolean {
    return this.opened;
  }

  getCurrentCard(): CloudCommunityReleaseCard | null {
    return this.currentCard;
  }

  getActiveIframe(): HTMLIFrameElement | null {
    return this.activeIframe;
  }

  setCachedOriginInfo(info: CloudDesktopPortalOriginInfo | null): void {
    this.cachedOriginInfo = info;
    if (this.qrPopoverEl && this.currentCard) this.populateQrPopover(this.qrPopoverEl, this.currentCard);
  }

  syncCardEngagement(releaseId: string, patch: CloudCommunityEngagementPatch): void {
    if (!this.opened || !this.currentCard || this.currentCard.releaseId !== releaseId) return;
    this.currentCard = {
      ...this.currentCard,
      ...(patch.viewCount !== undefined ? { viewCount: patch.viewCount } : {}),
      ...(patch.likeCount !== undefined ? { likeCount: patch.likeCount } : {}),
      ...(patch.viewerHasLiked !== undefined ? { viewerHasLiked: patch.viewerHasLiked } : {}),
    };
    this.updateMetricsDom();
  }

  open(card: CloudCommunityReleaseCard): void {
    const backdrop = this.opts.backdrop;
    if (!backdrop) return;

    // Tear down any previous iframe immediately before mounting the new game
    this.teardownIframe();

    const gen = ++this.openGeneration;
    this.opened = true;
    this.currentCard = { ...card };
    this.qrOpen = false;
    this.likeBusy = false;

    this.buildModalDom(this.currentCard);
    backdrop.classList.add("open");
    backdrop.setAttribute("aria-hidden", "false");

    if (!isValidReleaseId(card.releaseId)) {
      this.renderStageError(this.opts.t("pmCommunity.player.invalidRelease"));
      return;
    }

    if (this.cachedOriginInfo) {
      this.mountEmbedIframe(this.currentCard, this.cachedOriginInfo);
    } else if (typeof this.opts.bridge.cloudGetPortalOrigin === "function") {
      void this.opts.bridge
        .cloudGetPortalOrigin()
        .then((originInfo) => {
          if (gen !== this.openGeneration || !this.opened || !this.currentCard) return;
          this.setCachedOriginInfo(originInfo);
          this.mountEmbedIframe(this.currentCard, originInfo);
        })
        .catch(() => {
          if (gen !== this.openGeneration || !this.opened || !this.currentCard) return;
          this.mountEmbedIframe(this.currentCard, {
            portalOrigin: DEFAULT_PORTAL_ORIGIN,
            sandboxHostPattern: DEFAULT_SANDBOX_HOST_PATTERN,
            allowLocalhostHttp: false,
          });
        });
    } else {
      this.mountEmbedIframe(this.currentCard, {
        portalOrigin: DEFAULT_PORTAL_ORIGIN,
        sandboxHostPattern: DEFAULT_SANDBOX_HOST_PATTERN,
        allowLocalhostHttp: false,
      });
    }

    // Silently record view and sync updated count back to modal + gallery
    if (typeof this.opts.bridge.cloudRecordView === "function") {
      void this.opts.bridge
        .cloudRecordView({
          releaseId: card.releaseId,
          source: "desktop_embed",
          sessionNonce: this.viewSessionNonce,
        })
        .then((res) => {
          if (gen !== this.openGeneration || !this.opened || !this.currentCard) return;
          if (this.currentCard.releaseId !== card.releaseId) return;
          if (res && typeof res.viewCount === "number" && Number.isFinite(res.viewCount)) {
            const prevCount = this.currentCard.viewCount ?? 0;
            const nextCount = Math.max(prevCount, Math.floor(res.viewCount));
            this.currentCard = { ...this.currentCard, viewCount: nextCount };
            this.updateMetricsDom();
            if (res.counted || nextCount !== prevCount) {
              this.opts.onEngagementUpdated?.(card.releaseId, { viewCount: nextCount });
            }
          }
        })
        .catch(() => {
          // Silent failure: never disrupt gameplay if view recording fails
        });
    }
  }

  close(): void {
    const wasOpen = this.opened;
    this.openGeneration += 1;
    this.opened = false;
    this.currentCard = null;
    this.qrOpen = false;
    this.likeBusy = false;

    this.teardownIframe();

    this.loadingEl = null;
    this.stageEl = null;
    this.viewsValueEl = null;
    this.likeBtnEl = null;
    this.qrBtnEl = null;
    this.qrPopoverEl = null;

    const backdrop = this.opts.backdrop;
    if (backdrop) {
      backdrop.classList.remove("open");
      backdrop.setAttribute("aria-hidden", "true");
      backdrop.replaceChildren();
    }

    if (wasOpen) {
      this.opts.onClose?.();
    }
  }

  /** Re-renders static labels (e.g. after locale switch) without disrupting the active iframe. */
  render(): void {
    if (!this.opened || !this.currentCard) return;
    this.updateMetricsDom();
  }

  dispose(): void {
    this.close();
    this.opts.backdrop?.removeEventListener("click", this.onBackdropClick as EventListener);
  }

  private teardownIframe(): void {
    if (!this.activeIframe) return;
    const iframe = this.activeIframe;
    this.activeIframe = null;
    try {
      iframe.src = "about:blank";
    } catch {
      // ignore
    }
    try {
      iframe.remove();
    } catch {
      // fallback for minimal DOM test harnesses without remove()
    }
  }

  private buildModalDom(card: CloudCommunityReleaseCard): void {
    const backdrop = this.opts.backdrop;
    if (!backdrop) return;
    const t = this.opts.t;

    const dialog = document.createElement("div");
    dialog.className = "pm-community-player-dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", card.title);
    dialog.dataset.releaseId = card.releaseId;

    // Header
    const head = document.createElement("header");
    head.className = "pm-community-player-head";

    const titleCol = document.createElement("div");
    titleCol.className = "pm-community-player-title-col";

    const titleRow = document.createElement("div");
    titleRow.className = "pm-community-player-title-row";

    const h3 = document.createElement("h3");
    h3.className = "pm-community-player-title";
    h3.textContent = card.title;
    titleRow.appendChild(h3);

    const enginePill = document.createElement("span");
    enginePill.className = "pm-community-player-engine-pill";
    enginePill.textContent = card.engineId === "three-3d" ? "Three.js 3D" : "Phaser 2D";
    titleRow.appendChild(enginePill);

    titleCol.appendChild(titleRow);

    const authorRow = document.createElement("div");
    authorRow.className = "pm-community-player-author-row";

    const avatarNode = this.createAuthorBadgeNode(card);
    authorRow.appendChild(avatarNode);

    const authorName = document.createElement("span");
    authorName.textContent = card.author.displayName || card.author.handle;
    authorRow.appendChild(authorName);

    if (card.description) {
      const sep = document.createElement("span");
      sep.textContent = "·";
      authorRow.appendChild(sep);

      const descSpan = document.createElement("span");
      descSpan.className = "pm-community-player-desc";
      descSpan.textContent = card.description;
      descSpan.title = card.description;
      authorRow.appendChild(descSpan);
    }

    titleCol.appendChild(authorRow);
    head.appendChild(titleCol);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pm-community-player-close";
    closeBtn.dataset.communityPlayerAction = "close";
    closeBtn.title = t("pmCommunity.player.close");
    closeBtn.setAttribute("aria-label", t("pmCommunity.player.close"));
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => this.close());
    head.appendChild(closeBtn);

    dialog.appendChild(head);

    // 16:9 Theater Stage
    const stage = document.createElement("div");
    stage.className = "pm-community-player-stage";
    stage.dataset.communityPlayerStage = "true";

    const loading = document.createElement("div");
    loading.className = "pm-community-player-loading";
    const spinner = document.createElement("div");
    spinner.className = "pm-community-spinner";
    const loadingLabel = document.createElement("span");
    loadingLabel.textContent = t("pmCommunity.player.loading");
    loading.append(spinner, loadingLabel);
    stage.appendChild(loading);

    this.stageEl = stage;
    this.loadingEl = loading;
    dialog.appendChild(stage);

    // QR Code Floating Popover (initially hidden)
    const qrPopover = document.createElement("div");
    qrPopover.className = "pm-community-qr-popover hidden";
    qrPopover.dataset.communityPlayerQr = "popover";

    const qrHead = document.createElement("div");
    qrHead.className = "pm-community-qr-head";
    const qrTitle = document.createElement("span");
    qrTitle.textContent = t("pmCommunity.player.qrTitle");
    const qrClose = document.createElement("button");
    qrClose.type = "button";
    qrClose.className = "pm-community-player-close";
    qrClose.style.width = "22px";
    qrClose.style.height = "22px";
    qrClose.style.fontSize = "14px";
    qrClose.textContent = "×";
    qrClose.setAttribute("aria-label", t("pmCommunity.player.close"));
    qrClose.addEventListener("click", () => this.setQrOpen(false));
    qrHead.append(qrTitle, qrClose);
    qrPopover.appendChild(qrHead);

    this.populateQrPopover(qrPopover, card);

    this.qrPopoverEl = qrPopover;
    dialog.appendChild(qrPopover);

    // Footer Action Bar
    const footer = document.createElement("footer");
    footer.className = "pm-community-player-footer";

    const metrics = document.createElement("div");
    metrics.className = "pm-community-player-metrics";

    const viewsChip = document.createElement("span");
    viewsChip.className = "pm-community-player-views";
    viewsChip.dataset.communityPlayerViews = "true";
    viewsChip.appendChild(createEyeIcon(14));
    const viewsVal = document.createElement("span");
    viewsVal.dataset.communityPlayerViewsCount = "true";
    viewsChip.appendChild(viewsVal);
    this.viewsValueEl = viewsVal;
    metrics.appendChild(viewsChip);

    const likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = "pm-community-player-like-btn";
    likeBtn.dataset.communityPlayerAction = "like";
    likeBtn.addEventListener("click", () => void this.handleToggleLike());
    this.likeBtnEl = likeBtn;
    metrics.appendChild(likeBtn);

    footer.appendChild(metrics);

    const actions = document.createElement("div");
    actions.className = "pm-community-player-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "pm-community-btn";
    copyBtn.dataset.communityPlayerAction = "copy-link";
    copyBtn.appendChild(
      createSvgIcon({
        size: 13,
        paths: [
          { tag: "path", attrs: { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" } },
          { tag: "path", attrs: { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" } },
        ],
      }),
    );
    const copySpan = document.createElement("span");
    copySpan.textContent = t("pmCommunity.player.copyLink");
    copyBtn.appendChild(copySpan);
    copyBtn.addEventListener("click", () => this.handleCopyLink());
    actions.appendChild(copyBtn);

    const qrBtn = document.createElement("button");
    qrBtn.type = "button";
    qrBtn.className = "pm-community-btn";
    qrBtn.dataset.communityPlayerAction = "toggle-qr";
    qrBtn.setAttribute("aria-expanded", "false");
    qrBtn.appendChild(
      createSvgIcon({
        size: 13,
        paths: [
          { tag: "rect", attrs: { x: "3", y: "3", width: "7", height: "7", rx: "1" } },
          { tag: "rect", attrs: { x: "14", y: "3", width: "7", height: "7", rx: "1" } },
          { tag: "rect", attrs: { x: "3", y: "14", width: "7", height: "7", rx: "1" } },
          { tag: "path", attrs: { d: "M14 14h3v3h-3zM19 14h2v2M14 19h2v2M19 19h2v2" } },
        ],
      }),
    );
    const qrSpan = document.createElement("span");
    qrSpan.textContent = t("pmCommunity.player.qrBtn");
    qrBtn.appendChild(qrSpan);
    qrBtn.addEventListener("click", () => this.setQrOpen(!this.qrOpen));
    this.qrBtnEl = qrBtn;
    actions.appendChild(qrBtn);

    const openBrowserBtn = document.createElement("button");
    openBrowserBtn.type = "button";
    openBrowserBtn.className = "pm-community-btn";
    openBrowserBtn.dataset.communityPlayerAction = "open-browser";
    openBrowserBtn.appendChild(
      createSvgIcon({
        size: 13,
        paths: [
          { tag: "path", attrs: { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" } },
          { tag: "polyline", attrs: { points: "15 3 21 3 21 9" } },
          { tag: "line", attrs: { x1: "10", y1: "14", x2: "21", y2: "3" } },
        ],
      }),
    );
    const openSpan = document.createElement("span");
    openSpan.textContent = t("pmCommunity.player.openBrowser");
    openBrowserBtn.appendChild(openSpan);
    openBrowserBtn.addEventListener("click", () => this.handleOpenInBrowser());
    actions.appendChild(openBrowserBtn);

    const reportBtn = document.createElement("button");
    reportBtn.type = "button";
    reportBtn.className = "pm-community-btn is-ghost is-danger-subtle";
    reportBtn.dataset.communityPlayerAction = "report";
    reportBtn.appendChild(
      createSvgIcon({
        size: 13,
        paths: [
          { tag: "path", attrs: { d: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" } },
          { tag: "line", attrs: { x1: "4", y1: "22", x2: "4", y2: "15" } },
        ],
      }),
    );
    const reportSpan = document.createElement("span");
    reportSpan.textContent = t("pmCommunity.player.report");
    reportBtn.appendChild(reportSpan);
    reportBtn.addEventListener("click", () => this.handleReport());
    actions.appendChild(reportBtn);

    footer.appendChild(actions);
    dialog.appendChild(footer);

    backdrop.replaceChildren(dialog);
    this.updateMetricsDom();
  }

  private createAuthorBadgeNode(card: CloudCommunityReleaseCard): HTMLElement {
    const fallback = document.createElement("span");
    fallback.className = "pm-community-avatar-fallback";
    fallback.style.background = getAuthorAvatarColor(card.author.id || card.author.handle);
    fallback.textContent = getAuthorInitial(card.author);

    const avatarUrl = card.authorAvatarUrl ?? card.author.avatarUrl;
    const originConfig = this.cachedOriginInfo
      ? {
          portalOrigin: this.cachedOriginInfo.portalOrigin,
          sandboxHostPattern: this.cachedOriginInfo.sandboxHostPattern,
          allowLocalhostHttp: this.cachedOriginInfo.allowLocalhostHttp,
        }
      : undefined;

    if (isSafeDesktopCoverImageSrc(avatarUrl, originConfig)) {
      const img = document.createElement("img");
      img.className = "pm-community-avatar";
      img.alt = card.author.displayName || card.author.handle;
      img.src = avatarUrl!.trim();
      img.addEventListener("error", () => {
        img.replaceWith?.(fallback);
      });
      return img;
    }
    return fallback;
  }

  private mountEmbedIframe(
    card: CloudCommunityReleaseCard,
    originInfo: CloudDesktopPortalOriginInfo,
  ): void {
    const stage = this.stageEl;
    if (!stage || !this.opened) return;

    try {
      const attrs = buildPortalEmbedIframeAttributes({
        releaseId: card.releaseId,
        title: card.title,
        config: {
          portalOrigin: originInfo.portalOrigin,
          sandboxHostPattern: originInfo.sandboxHostPattern,
          allowLocalhostHttp: originInfo.allowLocalhostHttp,
        },
        loading: "eager",
      });

      const iframe = document.createElement("iframe");
      iframe.className = "pm-community-player-iframe";
      iframe.src = attrs.src;
      iframe.setAttribute("sandbox", attrs.sandbox);
      iframe.setAttribute("allow", attrs.allow);
      iframe.setAttribute("referrerpolicy", attrs.referrerpolicy);
      iframe.setAttribute("title", attrs.title);
      iframe.setAttribute("loading", attrs.loading);

      iframe.addEventListener("load", () => {
        if (this.activeIframe === iframe) this.loadingEl?.classList.add("is-hidden");
      });

      this.activeIframe = iframe;
      stage.appendChild(iframe);
    } catch {
      this.renderStageError(this.opts.t("pmCommunity.player.invalidRelease"));
    }
  }

  private renderStageError(message: string): void {
    if (!this.stageEl) return;
    this.loadingEl?.classList.add("is-hidden");
    const box = document.createElement("div");
    box.className = "pm-community-player-error";
    box.textContent = message;
    this.stageEl.appendChild(box);
  }

  private updateMetricsDom(): void {
    const card = this.currentCard;
    if (!card) return;
    const t = this.opts.t;

    if (this.viewsValueEl) {
      const rawViews = Math.max(0, Math.floor(card.viewCount ?? 0));
      this.viewsValueEl.textContent = formatCompactCount(rawViews);
      this.viewsValueEl.title = t("pmCommunity.metrics.viewsTitle", { count: rawViews });
    }

    if (this.likeBtnEl) {
      const liked = Boolean(card.viewerHasLiked);
      const rawLikes = Math.max(0, Math.floor(card.likeCount ?? 0));
      this.likeBtnEl.classList.toggle("is-liked", liked);
      this.likeBtnEl.setAttribute("aria-pressed", liked ? "true" : "false");
      this.likeBtnEl.disabled = this.likeBusy;
      this.likeBtnEl.title = liked
        ? t("pmCommunity.like.unlikeTitle")
        : t("pmCommunity.like.likeTitle");

      const countSpan = document.createElement("span");
      countSpan.textContent = formatCompactCount(rawLikes);
      const labelSpan = document.createElement("span");
      labelSpan.textContent = liked
        ? t("pmCommunity.player.likedLabel")
        : t("pmCommunity.player.likeLabel");
      this.likeBtnEl.replaceChildren(createHeartIcon(liked, 14), labelSpan, countSpan);
    }
  }

  private setQrOpen(next: boolean): void {
    this.qrOpen = next;
    this.qrPopoverEl?.classList.toggle("hidden", !next);
    this.qrBtnEl?.setAttribute("aria-expanded", next ? "true" : "false");
    this.qrBtnEl?.classList.toggle("is-active", next);
  }

  private getSafePlayUrl(card = this.currentCard): string | null {
    if (!card || !isSafeCommunityExternalUrl(card.playUrl, this.cachedOriginInfo ?? undefined, card.releaseId)) {
      return null;
    }
    return card.playUrl;
  }

  private populateQrPopover(popover: HTMLElement, card: CloudCommunityReleaseCard): void {
    popover.querySelector("[data-community-qr-content]")?.remove();
    const url = this.getSafePlayUrl(card);
    if (!url) return;
    const content = document.createElement("div");
    content.dataset.communityQrContent = "true";
    try {
      const qrImg = document.createElement("img");
      qrImg.className = "pm-community-qr-img";
      qrImg.alt = this.opts.t("pmCommunity.player.qrAlt");
      qrImg.src = (this.opts.formatQrSvgDataUrl ?? defaultFormatQrSvgDataUrl)(renderPlayUrlQrSvg(url));
      content.appendChild(qrImg);
    } catch {
      // Long links may exceed QR capacity. The URL remains available below.
    }
    const caption = document.createElement("p");
    caption.className = "pm-community-qr-caption";
    caption.textContent = this.opts.t("pmCommunity.player.qrHint");
    const link = document.createElement("div");
    link.className = "pm-community-qr-url";
    link.textContent = url;
    link.title = url;
    content.append(caption, link);
    popover.appendChild(content);
  }

  private async handleToggleLike(): Promise<void> {
    if (this.likeBusy || !this.opened || !this.currentCard) return;
    const t = this.opts.t;

    if (typeof this.opts.bridge.cloudToggleLike !== "function") {
      this.opts.showToast?.(t("pmCommunity.bridgeUnavailable"), 2800);
      return;
    }

    if (this.opts.getSignedIn && !this.opts.getSignedIn()) {
      this.opts.showToast?.(t("pmCommunity.like.signInRequired"), 3000);
      this.opts.onRequestAuth?.();
      return;
    }

    const gen = this.openGeneration;
    const releaseId = this.currentCard.releaseId;
    const unlock = lockCommunityLike(this.opts.bridge, releaseId);
    if (!unlock) return;
    const prevLiked = Boolean(this.currentCard.viewerHasLiked);
    const prevCount = Math.max(0, Math.floor(this.currentCard.likeCount ?? 0));
    const nextLiked = !prevLiked;
    const optimisticCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));

    this.likeBusy = true;
    this.currentCard = {
      ...this.currentCard,
      viewerHasLiked: nextLiked,
      likeCount: optimisticCount,
    };
    this.updateMetricsDom();
    this.opts.onEngagementUpdated?.(releaseId, {
      viewerHasLiked: nextLiked,
      likeCount: optimisticCount,
    });

    try {
      const res = await this.opts.bridge.cloudToggleLike({ releaseId, liked: nextLiked });
      if (gen !== this.openGeneration || !this.currentCard || this.currentCard.releaseId !== releaseId) {
        this.opts.onEngagementUpdated?.(releaseId, {
          viewerHasLiked: res.viewerHasLiked,
          likeCount: res.likeCount,
        });
        return;
      }
      this.currentCard = {
        ...this.currentCard,
        viewerHasLiked: res.viewerHasLiked,
        likeCount: res.likeCount,
      };
      this.opts.onEngagementUpdated?.(releaseId, {
        viewerHasLiked: res.viewerHasLiked,
        likeCount: res.likeCount,
      });
    } catch (err) {
      // Rollback optimistic like state on failure
      if (gen === this.openGeneration && this.currentCard && this.currentCard.releaseId === releaseId) {
        this.currentCard = {
          ...this.currentCard,
          viewerHasLiked: prevLiked,
          likeCount: prevCount,
        };
      }
      this.opts.onEngagementUpdated?.(releaseId, {
        viewerHasLiked: prevLiked,
        likeCount: prevCount,
      });
      if (gen !== this.openGeneration) return;
      if (isUnauthorizedCloudError(err)) {
        this.opts.showToast?.(t("pmCommunity.like.signInRequired"), 3000);
        this.opts.onRequestAuth?.();
      } else {
        this.opts.showToast?.(t("pmCommunity.like.failed"), 2800);
      }
    } finally {
      unlock();
      if (gen === this.openGeneration) {
        this.likeBusy = false;
        this.updateMetricsDom();
      } else if (this.currentCard?.releaseId === releaseId) {
        this.syncCardEngagement(releaseId, {});
      }
    }
  }

  private handleCopyLink(): void {
    const url = this.getSafePlayUrl();
    if (!url) return;
    const label = this.opts.t("pmCommunity.player.playUrlLabel");
    if (this.opts.copyText) {
      void this.opts.copyText(url, label);
      return;
    }
    const navClip = (
      globalThis as { navigator?: { clipboard?: { writeText?: (v: string) => Promise<void> } } }
    ).navigator?.clipboard;
    if (navClip && typeof navClip.writeText === "function") {
      void navClip.writeText(url).catch(() => {});
    }
    this.opts.showToast?.(this.opts.t("pmCommunity.player.copiedToast"), 2200);
  }

  private handleOpenInBrowser(): void {
    const url = this.getSafePlayUrl();
    if (!url) return;
    if (this.opts.openExternalUrl) {
      void this.opts.openExternalUrl(url);
      return;
    }
    this.handleCopyLink();
  }

  private handleReport(): void {
    const reportUrl = buildCommunityReportUrl(this.getSafePlayUrl(), this.cachedOriginInfo ?? undefined);
    if (!reportUrl) return;
    if (this.opts.openExternalUrl) {
      void this.opts.openExternalUrl(reportUrl);
      return;
    }
    this.handleCopyLink();
  }
}

export function createCloudCommunityPlayerModal(
  opts: CloudCommunityPlayerModalOptions,
): CloudCommunityPlayerModal {
  return new CloudCommunityPlayerModal(opts);
}
