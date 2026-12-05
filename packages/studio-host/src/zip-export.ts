import { readFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { assertSafeRelativePosixPath, type BuiltArtifact } from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";

import { writeAtomicExportFile, type ExportDestinationOptions } from "./export-destination.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFileInput {
  /** Strictly validated relative POSIX path (e.g. `index.html`, `assets/main.js`). */
  path: string;
  data: Buffer;
  /** POSIX permissions for a regular file (defaults to 0644). */
  mode?: number;
}

/**
 * Pure zero-dependency deterministic PKZIP builder (DEFLATE method 8 / STORE method 0).
 * Produces standard itch.io-compatible HTML5 ZIP archives with `index.html` at archive root,
 * POSIX `/` separators, deterministic DOS timestamps, and verified CRC-32 checksums.
 */
export function buildDeterministicZip(entries: readonly ZipFileInput[]): Buffer {
  if (entries.length > 0xffff) throw new Error("ZIP supports at most 65,535 entries");
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  // Deterministic DOS date/time (2026-01-01 00:00:00) for reproducible exports
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of sorted) {
    const safePath = assertSafeRelativePosixPath(entry.path);
    const nameBytes = Buffer.from(safePath, "utf8");
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);

    const deflated = deflateRawSync(uncompressed, { level: 6 });
    const useDeflate = deflated.byteLength < uncompressed.byteLength;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : uncompressed;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // General purpose flag: UTF-8 filename
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(uncompressed.byteLength, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by (UNIX 2.0)
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(uncompressed.byteLength, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    const unixMode = 0o100000 | ((entry.mode ?? 0o644) & 0o777);
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38); // Unix external file attributes
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.byteLength + nameBytes.byteLength + payload.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Central dir disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Pure zero-dependency ZIP reader for verifying exported HTML5 bundles byte-for-byte.
 * Strictly validates End of Central Directory (EOCD), Central Directory records, entry count,
 * filenames, offsets, sizes, and CRC-32 consistency against every Local File Header!
 */
export function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  if (zipBuf.byteLength < 22) {
    throw new Error("Invalid ZIP archive: shorter than EOCD minimum (22 bytes)");
  }

  // Locate EOCD signature `0x06054b50` scanning backward within max comment window (65557 bytes)
  const minEocdOffset = Math.max(0, zipBuf.byteLength - 65557);
  let eocdPos = -1;
  for (let p = zipBuf.byteLength - 22; p >= minEocdOffset; p--) {
    if (zipBuf.readUInt32LE(p) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(p + 20);
      if (p + 22 + commentLen === zipBuf.byteLength) {
        eocdPos = p;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new Error("Invalid ZIP archive: missing or corrupted End of Central Directory (EOCD)");
  }

  const diskNum = zipBuf.readUInt16LE(eocdPos + 4);
  const cdStartDisk = zipBuf.readUInt16LE(eocdPos + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdPos + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);

  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error("Invalid or unsupported multi-disk ZIP archive");
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new Error(
      `ZIP Central Directory bounds mismatch (cdOffset=${cdOffset}, cdSize=${cdSize}, eocdPos=${eocdPos})`,
    );
  }

  const MAX_ZIP_TOTAL_EXTRACTED_BYTES = 512 * 1024 * 1024;
  const out = new Map<string, Buffer>();
  let cdPos = cdOffset;
  let parsedCentralCount = 0;
  let totalExtractedBytes = 0;

  while (cdPos < cdOffset + cdSize) {
    if (cdPos + 46 > cdOffset + cdSize) {
      throw new Error("Truncated ZIP Central Directory header");
    }
    if (zipBuf.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory signature at offset ${cdPos}`);
    }
    const cdFlags = zipBuf.readUInt16LE(cdPos + 8);
    const cdMethod = zipBuf.readUInt16LE(cdPos + 10);
    const cdCrc = zipBuf.readUInt32LE(cdPos + 16);
    const cdCompSize = zipBuf.readUInt32LE(cdPos + 20);
    const cdUncompSize = zipBuf.readUInt32LE(cdPos + 24);
    const cdNameLen = zipBuf.readUInt16LE(cdPos + 28);
    const cdExtraLen = zipBuf.readUInt16LE(cdPos + 30);
    const cdCommentLen = zipBuf.readUInt16LE(cdPos + 32);
    const localOffset = zipBuf.readUInt32LE(cdPos + 42);

    const cdNameStart = cdPos + 46;
    const cdNext = cdNameStart + cdNameLen + cdExtraLen + cdCommentLen;
    if (cdNext > cdOffset + cdSize) {
      throw new Error("Truncated ZIP Central Directory entry fields");
    }
    const cdName = zipBuf.subarray(cdNameStart, cdNameStart + cdNameLen).toString("utf8");
    const safeName = assertSafeRelativePosixPath(cdName);
    if (out.has(safeName)) {
      throw new Error(`Duplicate ZIP Central Directory entry: ${safeName}`);
    }
    // Only bit 11 (UTF-8 filename `0x0800`) is supported; reject encryption, data descriptors, etc.
    if ((cdFlags & ~0x0800) !== 0) {
      throw new Error(
        `Unsupported ZIP general purpose bit flags 0x${cdFlags.toString(16)} for ${safeName}`,
      );
    }

    // Validate matching Local File Header at exact `localOffset`
    if (localOffset + 30 > cdOffset) {
      throw new Error(`ZIP local header offset out of bounds for ${safeName}`);
    }
    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header signature for ${safeName}`);
    }
    const lhFlags = zipBuf.readUInt16LE(localOffset + 6);
    const lhMethod = zipBuf.readUInt16LE(localOffset + 8);
    const lhCrc = zipBuf.readUInt32LE(localOffset + 14);
    const lhCompSize = zipBuf.readUInt32LE(localOffset + 18);
    const lhUncompSize = zipBuf.readUInt32LE(localOffset + 22);
    const lhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const lhNameStart = localOffset + 30;
    const dataStart = lhNameStart + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + cdCompSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Truncated ZIP local entry payload for ${safeName}`);
    }
    const lhName = zipBuf.subarray(lhNameStart, lhNameStart + lhNameLen).toString("utf8");
    if (
      lhName !== cdName ||
      lhFlags !== cdFlags ||
      lhMethod !== cdMethod ||
      lhCrc !== cdCrc ||
      lhCompSize !== cdCompSize ||
      lhUncompSize !== cdUncompSize
    ) {
      throw new Error(`ZIP Local vs Central Directory header mismatch for ${safeName}`);
    }

    if (
      cdUncompSize > MAX_ZIP_TOTAL_EXTRACTED_BYTES ||
      totalExtractedBytes + cdUncompSize > MAX_ZIP_TOTAL_EXTRACTED_BYTES
    ) {
      throw new Error(
        `ZIP extracted payload exceeds maximum allowed size (${MAX_ZIP_TOTAL_EXTRACTED_BYTES} bytes) at ${safeName}`,
      );
    }

    const raw = zipBuf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (cdMethod === 0) {
      if (cdCompSize !== cdUncompSize) {
        throw new Error(`ZIP stored size mismatch for ${safeName}`);
      }
      data = Buffer.from(raw);
    } else if (cdMethod === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, cdUncompSize) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`ZIP entry ${safeName} exceeded declared uncompressed size (${cdUncompSize} bytes)`);
        }
        throw err;
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${cdMethod} for ${safeName}`);
    }
    if (data.byteLength !== cdUncompSize) {
      throw new Error(`ZIP uncompressed size mismatch for ${safeName}`);
    }
    if (crc32(data) !== cdCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${safeName}`);
    }

    totalExtractedBytes += data.byteLength;
    out.set(safeName, data);
    parsedCentralCount++;
    cdPos = cdNext;
  }

  if (parsedCentralCount !== totalEntries) {
    throw new Error(
      `ZIP Central Directory entry count mismatch (parsed=${parsedCentralCount}, eocd=${totalEntries})`,
    );
  }
  return out;
}

export interface ExportArtifactZipResult {
  outZipPath: string;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  fileCount: number;
  zipBytes: number;
  zipSha256Hex: string;
}

export interface ItchZipVerificationResult {
  fileCount: number;
  entry: string;
  referencedLocalAssets: string[];
}

function hasValidSrcsetDescriptors(descriptors: string[]): boolean {
  let hasWidth = false;
  let hasDensity = false;
  let hasHeight = false;
  for (const descriptor of descriptors) {
    if (/^\d+w$/.test(descriptor) && /[1-9]/.test(descriptor)) {
      if (hasWidth || hasDensity) return false;
      hasWidth = true;
    } else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(descriptor)) {
      const density = Number(descriptor.slice(0, -1));
      if (hasWidth || hasDensity || hasHeight || !Number.isFinite(density) || density < 0) return false;
      hasDensity = true;
    } else if (/^\d+h$/.test(descriptor) && /[1-9]/.test(descriptor)) {
      if (hasDensity || hasHeight) return false;
      hasHeight = true;
    } else {
      return false;
    }
  }
  return !hasHeight || hasWidth;
}

function* parseSrcsetUrls(value: string): IterableIterator<string> {
  // WHATWG's URL token ends at ASCII whitespace. Interior commas belong to the
  // URL, and trailing commas end a descriptor-free candidate.
  const separators = /[\t\n\f\r ,]*/y;
  const urlToken = /[^\t\n\f\r ]+/y;
  const descriptorTail = /(?:[^,(]|\([^)]*(?:\)|$))*/y;
  let position = 0;
  while (position < value.length) {
    separators.lastIndex = position;
    separators.exec(value);
    urlToken.lastIndex = separators.lastIndex;
    const url = urlToken.exec(value)?.[0];
    if (!url) return;
    position = urlToken.lastIndex;
    if (url.endsWith(",")) {
      yield url.replace(/,+$/, "");
      continue;
    }

    // Descriptors can contain parentheses. A comma inside them is not a separator.
    descriptorTail.lastIndex = position;
    const tail = descriptorTail.exec(value)?.[0] ?? "";
    position = descriptorTail.lastIndex;
    if (value[position] === ",") position++;
    if (hasValidSrcsetDescriptors(tail.match(/[^\t\n\f\r ]+/g) ?? [])) yield url;
  }
}

/**
 * Verifies an exported HTML5 ZIP is strictly self-contained and itch.io subdirectory-iframe compatible:
 * - Passes full PKZIP EOCD / Central Directory / Local Header / GP flags / CRC-32 validation
 * - Contains `index.html` at archive root
 * - Validates ALL `.html` files (quoted & unquoted `src`/`href`/`poster`/`data`, `srcset`, inline `<style>`)
 * - Validates ALL `.css` files (`url(...)` and `@import`)
 * - Validates static manifest `adoptedPath` references embedded in JS bundles
 * - Rejects root-absolute `/...`, mount-escaping `..`, external URLs, and missing or wrong-case entries!
 */
export function verifyItchHtml5Zip(zipBuf: Buffer): ItchZipVerificationResult {
  const entries = extractZipEntries(zipBuf);
  if (!entries.has("index.html")) {
    throw new Error("Exported HTML5 ZIP missing root index.html");
  }

  const referencedSet = new Set<string>();
  const validateRef = (rawRefInput: string, fromEntry: string, context: string) => {
    const rawRef = rawRefInput.trim();
    if (!rawRef || rawRef.startsWith("#") || /^(?:data|blob):/i.test(rawRef)) {
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawRef) || rawRef.startsWith("//")) {
      throw new Error(`Exported ${fromEntry} (${context}) contains forbidden external reference: "${rawRef}"`);
    }
    if (rawRef.startsWith("/") || rawRef.startsWith("\\")) {
      throw new Error(
        `Exported ${fromEntry} (${context}) uses root-absolute path "${rawRef}" (breaks itch.io subdirectory hosting; must be relative "./...")`,
      );
    }
    const stripped = rawRef.split(/[?#]/)[0]!;
    if (!stripped) return;
    let decoded: string;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      throw new Error(`Exported ${fromEntry} (${context}) has invalid percent-encoding: "${rawRef}"`);
    }
    if (decoded.includes("\\") || decoded.includes("\0")) {
      throw new Error(`Exported ${fromEntry} (${context}) contains forbidden path characters: "${rawRef}"`);
    }
    const baseDir = path.posix.dirname(fromEntry);
    const joined = baseDir === "." ? decoded : path.posix.join(baseDir, decoded);
    const normalized = path.posix.normalize(joined);
    if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
      throw new Error(`Exported ${fromEntry} (${context}) escapes ZIP mount root: "${rawRef}"`);
    }
    const safeRel = assertSafeRelativePosixPath(normalized);
    if (!entries.has(safeRel)) {
      throw new Error(`Exported ${fromEntry} (${context}) references missing or wrong-case ZIP entry: "${safeRel}"`);
    }
    referencedSet.add(safeRel);
  };

  const scanCss = (cssRaw: string, fromEntry: string) => {
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, "");
    const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;
    for (const m of css.matchAll(urlRe)) {
      validateRef(m[1] ?? m[2] ?? m[3] ?? "", fromEntry, "css url()");
    }
    const importRe = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;
    for (const m of css.matchAll(importRe)) {
      validateRef(m[1] ?? m[2] ?? "", fromEntry, "css @import");
    }
  };

  const scanHtml = (htmlRaw: string, fromEntry: string) => {
    const html = htmlRaw.replace(/<!--[\s\S]*?-->/g, "");
    const attrRe =
      /\b(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    for (const m of html.matchAll(attrRe)) {
      validateRef(m[1] ?? m[2] ?? m[3] ?? "", fromEntry, "html attribute");
    }
    const srcsetRe = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    for (const m of html.matchAll(srcsetRe)) {
      for (const urlPart of parseSrcsetUrls(m[1] ?? m[2] ?? m[3] ?? "")) {
        if (urlPart) validateRef(urlPart, fromEntry, "html srcset");
      }
    }
    const inlineStyleAttrRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    for (const m of html.matchAll(inlineStyleAttrRe)) {
      scanCss(m[1] ?? m[2] ?? "", fromEntry);
    }
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    for (const m of html.matchAll(styleRe)) {
      scanCss(m[1] ?? "", fromEntry);
    }
  };

  for (const [entryPath, data] of entries.entries()) {
    const lower = entryPath.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      scanHtml(data.toString("utf8"), entryPath);
    } else if (lower.endsWith(".css")) {
      scanCss(data.toString("utf8"), entryPath);
    } else if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
      const jsText = data.toString("utf8");
      const adoptedRe = /["']?adoptedPath["']?\s*:\s*["']([^"']+)["']/g;
      for (const m of jsText.matchAll(adoptedRe)) {
        validateRef(m[1] ?? "", "index.html", "js adoptedPath");
      }
      const staticAssetRe =
        /["'`](\.\/assets\/[A-Za-z0-9._/-]+\.(?:png|jpg|jpeg|webp|svg|gif|ogg|mp3|wav|json|css|js))["'`]/gi;
      for (const m of jsText.matchAll(staticAssetRe)) {
        validateRef(m[1] ?? "", "index.html", "js static asset");
      }
    }
  }

  return {
    fileCount: entries.size,
    entry: "index.html",
    referencedLocalAssets: [...referencedSet].sort(),
  };
}

/**
 * Exports ONLY cryptographically verified files declared in a sealed CAS artifact manifest
 * to a standard itch.io HTML5 ZIP (`index.html` at archive root, relative POSIX paths).
 */
export async function exportSealedArtifactToZip(
  artifact: BuiltArtifact,
  outZipPath: string,
  opts?: ExportDestinationOptions,
): Promise<ExportArtifactZipResult> {
  const verified = await verifyBuiltArtifactOnDisk(artifact);
  const zipInputs: ZipFileInput[] = [];

  for (const file of verified.canonicalManifest.files) {
    const absPath = path.join(verified.canonicalOutDir, file.path);
    const data = await readFile(absPath);
    if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
      throw new Error(`Artifact byte verification failed while packaging ${file.path}`);
    }
    zipInputs.push({ path: file.path, data });
  }

  if (!zipInputs.some((e) => e.path === verified.canonicalManifest.entry)) {
    throw new Error(`Sealed artifact missing entry "${verified.canonicalManifest.entry}"`);
  }

  const zipBuf = buildDeterministicZip(zipInputs);
  // Immediately verify ZIP integrity & itch.io relative subpath compatibility before writing!
  verifyItchHtml5Zip(zipBuf);

  const resolvedOut = await writeAtomicExportFile(outZipPath, zipBuf, opts);

  return {
    outZipPath: resolvedOut,
    artifactDigestHex: verified.artifactDigestHex,
    artifactDigestLabel: verified.artifactDigestLabel,
    fileCount: zipInputs.length,
    zipBytes: zipBuf.byteLength,
    zipSha256Hex: sha256Hex(zipBuf),
  };
}
