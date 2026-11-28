import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { assertSafeRelativePosixPath, type BuiltArtifact } from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";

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
}

/**
 * Pure zero-dependency deterministic PKZIP builder (DEFLATE method 8 / STORE method 0).
 * Produces standard itch.io-compatible HTML5 ZIP archives with `index.html` at archive root,
 * POSIX `/` separators, deterministic DOS timestamps, and verified CRC-32 checksums.
 */
export function buildDeterministicZip(entries: readonly ZipFileInput[]): Buffer {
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
    centralHeader.writeUInt16LE(0x0314, 4); // Version made by (UNIX 2.0)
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
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External attrs (regular 0644 file)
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
 */
export function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let pos = 0;
  while (pos + 30 <= zipBuf.byteLength) {
    const sig = zipBuf.readUInt32LE(pos);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(pos + 8);
    const expectedCrc = zipBuf.readUInt32LE(pos + 14);
    const compSize = zipBuf.readUInt32LE(pos + 18);
    const uncompSize = zipBuf.readUInt32LE(pos + 22);
    const nameLen = zipBuf.readUInt16LE(pos + 26);
    const extraLen = zipBuf.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.byteLength) {
      throw new Error("Truncated ZIP local entry payload");
    }
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const safeName = assertSafeRelativePosixPath(name);
    const raw = zipBuf.subarray(dataStart, dataEnd);
    const data =
      method === 0
        ? Buffer.from(raw)
        : method === 8
          ? inflateRawSync(raw)
          : (() => {
              throw new Error(`Unsupported ZIP compression method ${method} for ${safeName}`);
            })();
    if (data.byteLength !== uncompSize) {
      throw new Error(`ZIP uncompressed size mismatch for ${safeName}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${safeName}`);
    }
    out.set(safeName, data);
    pos = dataEnd;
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

/**
 * Exports ONLY cryptographically verified files declared in a sealed CAS artifact manifest
 * to a standard itch.io HTML5 ZIP (`index.html` at archive root, relative POSIX paths).
 */
export async function exportSealedArtifactToZip(
  artifact: BuiltArtifact,
  outZipPath: string,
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
  const resolvedOut = path.resolve(outZipPath);
  const outDir = path.dirname(resolvedOut);
  await mkdir(outDir, { recursive: true });
  const tmpPath = path.join(outDir, `.pm-zip-${randomUUID()}.tmp`);
  try {
    const fh = await open(tmpPath, "w");
    try {
      await fh.writeFile(zipBuf);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, resolvedOut);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return {
    outZipPath: resolvedOut,
    artifactDigestHex: verified.artifactDigestHex,
    artifactDigestLabel: verified.artifactDigestLabel,
    fileCount: zipInputs.length,
    zipBytes: zipBuf.byteLength,
    zipSha256Hex: sha256Hex(zipBuf),
  };
}
