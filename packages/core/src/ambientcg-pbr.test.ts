import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetsManifestSchema, AmbientCgMaterialManifestSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  AmbientCgSecurityError,
  assertAmbientCgDnsSafe,
  buildAmbientCgSearchUrl,
  classifyAmbientCgMapFilename,
  extractAmbientCgZip,
  fetchAmbientCgAsset,
  probeAmbientCgTextureBytes,
  searchAmbientCgAssets,
  validateAmbientCgUrl,
} from "./ambientcg-pbr.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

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

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number] = [128, 128, 255, 255]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize;
    raw[rowOff] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeValidExr(width: number, height: number): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x01312f76, 0); // OpenEXR magic
  header.writeUInt32LE(2, 4); // version 2
  const attrName = Buffer.from("dataWindow\0", "ascii");
  const attrType = Buffer.from("box2i\0", "ascii");
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeInt32LE(16, 0);
  const box = Buffer.alloc(16);
  box.writeInt32LE(0, 0);
  box.writeInt32LE(0, 4);
  box.writeInt32LE(width - 1, 8);
  box.writeInt32LE(height - 1, 12);
  const endAndPayload = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]);
  return Buffer.concat([header, attrName, attrType, sizeBuf, box, endAndPayload]);
}

function makeFakeValidHdr(width: number, height: number): Buffer {
  return Buffer.from(
    `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\nEXPOSURE=1.0\n\n-Y ${height} +X ${width}\n\x80\x80\x80\x80`,
    "latin1",
  );
}

interface RawZipSpec {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  unixMode?: number;
  versionMadeBy?: number;
  flags?: number;
  overrideUncompSize?: number;
  overrideRawPayload?: Buffer;
}

function buildTestZip(entries: readonly RawZipSpec[], opts?: { overrideTotalEntries?: number }): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0x0800;
    const checksum = crc32(entry.data);
    const payload =
      entry.overrideRawPayload ??
      (method === 8 ? deflateRawSync(entry.data, { level: 6 }) : entry.data);
    const uncompSize = entry.overrideUncompSize ?? entry.data.byteLength;
    const compSize = payload.byteLength;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x5c21, 12);
    lh.writeUInt32LE(checksum, 14);
    lh.writeUInt32LE(compSize, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nameBytes.byteLength, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBytes, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(entry.versionMadeBy ?? ((3 << 8) | 20), 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x5c21, 14);
    ch.writeUInt32LE(checksum, 16);
    ch.writeUInt32LE(compSize, 20);
    ch.writeUInt32LE(uncompSize, 24);
    ch.writeUInt16LE(nameBytes.byteLength, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    const mode = entry.unixMode ?? 0o100644;
    ch.writeUInt32LE((mode << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBytes);

    offset += lh.byteLength + nameBytes.byteLength + payload.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const count = opts?.overrideTotalEntries ?? entries.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("ambientcg-pbr: API query construction & response parsing", () => {
  it("constructs validated v3 API query URLs and parses material & HDRI responses", async () => {
    const urlStr = buildAmbientCgSearchUrl({
      query: "wet asphalt",
      type: "material",
      sort: "downloads",
      limit: 5,
      offset: 10,
    });
    const parsed = new URL(urlStr);
    expect(parsed.origin).toBe("https://ambientcg.com");
    expect(parsed.pathname).toBe("/api/v3/assets");
    expect(parsed.searchParams.get("q")).toBe("wet asphalt");
    expect(parsed.searchParams.get("type")).toBe("material");
    expect(parsed.searchParams.get("sort")).toBe("downloads");
    expect(parsed.searchParams.get("limit")).toBe("5");
    expect(parsed.searchParams.get("offset")).toBe("10");
    expect(parsed.searchParams.get("include")).toContain("downloads");
    expect(parsed.searchParams.get("include")).toContain("maps");

    const byIdsUrl = new URL(buildAmbientCgSearchUrl({ ids: ["Asphalt033", "EveningSkyHDRI049B"] }));
    expect(byIdsUrl.searchParams.get("id")).toBe("Asphalt033,EveningSkyHDRI049B");
    expect(byIdsUrl.searchParams.get("type")).toBeNull();

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const reqUrl = String(input);
      expect(reqUrl).toContain("https://ambientcg.com/api/v3/assets");
      return new Response(
        JSON.stringify({
          totalResults: 2,
          assets: [
            {
              id: "Asphalt033",
              type: "material",
              title: "Asphalt 033",
              url: "https://ambientcg.com/a/Asphalt033",
              tags: ["asphalt", "road", "urban"],
              maps: ["color", "normal", "roughness", "ambient-occlusion"],
              downloads: [
                {
                  attributes: "1K-JPG",
                  extension: "zip",
                  url: "https://ambientcg.com/get?file=Asphalt033_1K-JPG.zip",
                  size: 4_500_000,
                },
                {
                  attributes: "2K-JPG",
                  extension: "zip",
                  url: "https://ambientcg.com/get?file=Asphalt033_2K-JPG.zip",
                  size: 16_000_000,
                },
                {
                  // Malicious off-domain download injected into response must be filtered out
                  attributes: "1K-PNG",
                  extension: "zip",
                  url: "http://127.0.0.1/evil.zip",
                  size: 1000,
                },
              ],
            },
            {
              id: "EveningSkyHDRI049B",
              type: "hdri",
              title: "Evening Sky HDRI 049 B",
              url: "https://ambientcg.com/a/EveningSkyHDRI049B",
              tags: ["evening", "sunset", "hdri"],
              maps: [],
              downloads: [
                {
                  attributes: "1K",
                  extension: "zip",
                  url: "https://ambientcg.com/get?file=EveningSkyHDRI049B_1K.zip",
                  size: 2_558_998,
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await searchAmbientCgAssets({ query: "asphalt", limit: 10, fetchImpl });
    expect(result.totalResults).toBe(2);
    expect(result.assets).toHaveLength(2);
    expect(result.assets[0]).toMatchObject({
      id: "Asphalt033",
      title: "Asphalt 033",
      type: "material",
      license: "CC0-1.0",
      sourceUrl: "https://ambientcg.com/a/Asphalt033",
      tags: ["asphalt", "road", "urban"],
      maps: ["color", "normal", "roughness", "ambient-occlusion"],
    });
    expect(result.assets[0]!.downloads).toHaveLength(2);
    expect(result.assets[0]!.downloadsByResolution["1K"]?.[0]).toMatchObject({
      resolution: "1K",
      format: "JPG",
      sizeBytes: 4_500_000,
    });
    expect(result.assets[1]!.downloadsByResolution["1K"]?.[0]).toMatchObject({
      resolution: "1K",
      format: "EXR",
      extension: "zip",
    });
  });
});

describe("ambientcg-pbr: safe ZIP extraction, NormalGL priority, Zip Slip & Zip Bomb defense", () => {
  it("extracts valid PBR maps prioritizing NormalGL, ignores NormalDX & non-texture files, and supports HDRI EXR/HDR", () => {
    const colorPng = makeSolidPng(8, 8, [90, 95, 100, 255]);
    const normalGlPng = makeSolidPng(8, 8, [128, 128, 255, 255]);
    const normalDxPng = makeSolidPng(8, 8, [128, 127, 255, 255]);
    const roughPng = makeSolidPng(8, 8, [200, 200, 200, 255]);
    const aoPng = makeSolidPng(8, 8, [240, 240, 240, 255]);
    const metalPng = makeSolidPng(8, 8, [0, 0, 0, 255]);
    const dispPng = makeSolidPng(8, 8, [120, 120, 120, 255]);
    const opacityPng = makeSolidPng(8, 8, [255, 255, 255, 255]);

    expect(classifyAmbientCgMapFilename("Asphalt033_1K-PNG_NormalGL.png")).toBe("normalGL");
    expect(classifyAmbientCgMapFilename("Asphalt033_1K-PNG_NormalDX.png")).toBeNull();
    expect(classifyAmbientCgMapFilename("Asphalt033_1K-PNG.blend")).toBeNull();
    expect(classifyAmbientCgMapFilename("Asphalt033.png")).toBeNull();

    const zip = buildTestZip([
      { name: "Asphalt033_1K-PNG.usdc", data: Buffer.from("usdc-dummy"), method: 0 },
      { name: "Asphalt033_1K-PNG.blend", data: Buffer.from("BLENDER-dummy"), method: 0 },
      { name: "Asphalt033.png", data: colorPng, method: 0 },
      { name: "Asphalt033_1K-PNG_Color.png", data: colorPng, method: 8 },
      { name: "Asphalt033_1K-PNG_NormalDX.png", data: normalDxPng, method: 8 },
      { name: "Asphalt033_1K-PNG_NormalGL.png", data: normalGlPng, method: 0 },
      { name: "Asphalt033_1K-PNG_Roughness.png", data: roughPng, method: 8 },
      { name: "Asphalt033_1K-PNG_Metalness.png", data: metalPng, method: 8 },
      { name: "Asphalt033_1K-PNG_AmbientOcclusion.png", data: aoPng, method: 8 },
      { name: "Asphalt033_1K-PNG_Displacement.png", data: dispPng, method: 8 },
      { name: "Asphalt033_1K-PNG_Opacity.png", data: opacityPng, method: 8 },
    ]);

    const extracted = extractAmbientCgZip(zip);
    expect(extracted.map((m) => m.role)).toEqual([
      "color",
      "normalGL",
      "roughness",
      "metalness",
      "ambientOcclusion",
      "displacement",
      "opacity",
    ]);
    expect(extracted.some((m) => /NormalDX/i.test(m.filename))).toBe(false);
    expect(extracted.find((m) => m.role === "normalGL")?.sha256).toBe(sha256Hex(normalGlPng));

    const hdriZip = buildTestZip([
      { name: "EveningSkyHDRI049B_1K_HDR.exr", data: makeFakeValidExr(1024, 512), method: 0 },
      { name: "EveningSkyHDRI049B_1K_TONEMAPPED.jpg", data: Buffer.from("ignored"), method: 0 },
      { name: "EveningSkyHDRI049B_1K.blend", data: Buffer.from("ignored"), method: 0 },
    ]);
    const hdriExtracted = extractAmbientCgZip(hdriZip);
    expect(hdriExtracted).toHaveLength(1);
    expect(hdriExtracted[0]).toMatchObject({
      role: "environment",
      filename: "EveningSkyHDRI049B_1K_HDR.exr",
      width: 1024,
      height: 512,
    });

    const rgbeZip = buildTestZip([
      { name: "Sky_1K.hdr", data: makeFakeValidHdr(1024, 512), method: 8 },
    ]);
    const rgbeExtracted = extractAmbientCgZip(rgbeZip);
    expect(rgbeExtracted[0]).toMatchObject({
      role: "environment",
      filename: "Sky_1K.hdr",
      width: 1024,
      height: 512,
    });
  });

  it("blocks Zip Slip, UNIX symlinks, Zip Bombs, and oversized texture dimensions", () => {
    const samplePng = makeSolidPng(4, 4);

    // 1. Zip Slip paths (even on ignored filenames)
    for (const maliciousPath of [
      "../escape_Color.png",
      "nested/../../escape.txt",
      "/etc/passwd",
      "C:/windows/system32/evil_Color.png",
      "sub\\evil_Color.png",
    ]) {
      const evilZip = buildTestZip([
        { name: maliciousPath, data: samplePng },
        { name: "Asset_1K-PNG_Color.png", data: samplePng },
      ]);
      expect(() => extractAmbientCgZip(evilZip), maliciousPath).toThrow(AmbientCgSecurityError);
    }

    // 2. UNIX symlink entry (S_IFLNK = 0o120000)
    const symlinkZip = buildTestZip([
      { name: "Asset_1K-PNG_Color.png", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    expect(() => extractAmbientCgZip(symlinkZip)).toThrow(/symbolic link/i);

    // 3. Zip Bomb: declared uncompressed size exceeds limit
    const bigZeros = Buffer.alloc(64 * 1024, 0);
    const declaredBombZip = buildTestZip([
      { name: "Bomb_1K-PNG_Color.png", data: bigZeros, method: 8 },
    ]);
    expect(() =>
      extractAmbientCgZip(declaredBombZip, { maxTotalExtractedBytes: 16 * 1024 }),
    ).toThrow(/safety budget/i);

    // 4. Zip Bomb: lying header claims tiny uncompressed size while deflate stream expands much larger
    const lyingBombZip = buildTestZip([
      {
        name: "Bomb_1K-PNG_Color.png",
        data: samplePng,
        method: 8,
        overrideUncompSize: 16,
        overrideRawPayload: deflateRawSync(Buffer.alloc(32 * 1024, 0x41)),
      },
    ]);
    expect(() =>
      extractAmbientCgZip(lyingBombZip, { maxTotalExtractedBytes: 1024 * 1024 }),
    ).toThrow(/Zip Bomb|uncompressed/i);

    // 5. Too many entries
    const manyEntriesZip = buildTestZip([
      { name: "A_Color.png", data: samplePng },
      { name: "B_Roughness.png", data: samplePng },
      { name: "C_NormalGL.png", data: samplePng },
    ]);
    expect(() => extractAmbientCgZip(manyEntriesZip, { maxEntries: 2 })).toThrow(/entry count/i);

    // 6. Oversized texture exceeding 2048px default budget (PNG & EXR)
    const oversizedExr = makeFakeValidExr(4096, 2048);
    expect(() => probeAmbientCgTextureBytes("Big_4K.exr", oversizedExr, 2048)).toThrow(/texture budget/i);

    const oversizedExrZip = buildTestZip([
      { name: "Big_4K.exr", data: oversizedExr, method: 0 },
    ]);
    expect(() => extractAmbientCgZip(oversizedExrZip, { maxTextureDimension: 2048 })).toThrow(/texture budget/i);
  });
});

describe("ambientcg-pbr: URL allowlist & SSRF protections", () => {
  it("blocks non-HTTPS, credentials, IP literals, off-domain hosts, unsafe redirects, and private DNS", async () => {
    for (const badApiUrl of [
      "http://ambientcg.com/api/v3/assets",
      "https://user:pass@ambientcg.com/api/v3/assets",
      "https://ambientcg.com:8443/api/v3/assets",
      "https://127.0.0.1/api/v3/assets",
      "https://[::1]/api/v3/assets",
      "https://169.254.169.254/latest/meta-data/",
      "https://evil.example/api/v3/assets",
      "https://ambientcg.com.evil.example/api/v3/assets",
      "file:///etc/passwd",
    ]) {
      expect(() => validateAmbientCgUrl(badApiUrl, "api"), badApiUrl).toThrow(AmbientCgSecurityError);
    }

    expect(validateAmbientCgUrl("https://ambientcg.com/api/v3/assets?q=wood", "api").hostname).toBe("ambientcg.com");
    expect(
      validateAmbientCgUrl(
        "https://acg-download.struffelproductions.com/file/ambientCG-Web/download/Asphalt033/Asphalt033_1K-JPG.zip",
        "download",
      ).hostname,
    ).toBe("acg-download.struffelproductions.com");
    expect(() => validateAmbientCgUrl("https://evil.example/file.zip", "download")).toThrow(AmbientCgSecurityError);

    // DNS SSRF blocking
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "127.0.0.1", family: 4 }]),
    ).rejects.toThrow(AmbientCgSecurityError);
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "169.254.169.254", family: 4 }]),
    ).rejects.toThrow(AmbientCgSecurityError);
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "10.0.0.1", family: 4 }]),
    ).rejects.toThrow(AmbientCgSecurityError);
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "::1", family: 6 }]),
    ).rejects.toThrow(AmbientCgSecurityError);
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [
        { address: "104.26.10.1", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(AmbientCgSecurityError);

    // Public IP and pure TUN Fake-IP (for allowlisted HTTPS host) pass
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "104.26.10.1", family: 4 }]),
    ).resolves.toBeUndefined();
    await expect(
      assertAmbientCgDnsSafe("ambientcg.com", "api", async () => [{ address: "192.0.2.168", family: 4 }]),
    ).resolves.toBeUndefined();

    // Cross-protocol redirect downgrade blocked
    const downgradeFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://acg-download.struffelproductions.com/file.zip" },
      }),
    ) as unknown as typeof fetch;
    await expect(
      searchAmbientCgAssets({ query: "wood", fetchImpl: downgradeFetch }),
    ).rejects.toThrow(AmbientCgSecurityError);

    // Off-domain redirect blocked
    const offDomainFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/redirect" },
      }),
    ) as unknown as typeof fetch;
    await expect(
      searchAmbientCgAssets({ query: "wood", fetchImpl: offDomainFetch }),
    ).rejects.toThrow(AmbientCgSecurityError);
  });
});

describe("ambientcg-pbr: fetchAmbientCgAsset caching, workspace write & manifest provenance", () => {
  it("downloads through official redirect, writes material.json + assets.manifest.json, and hits cache with 0 network calls on second fetch", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-acg-test-"));
    tempDirs.push(tmpRoot);
    const cacheDir = path.join(tmpRoot, "cache");
    const workspaceDir = path.join(tmpRoot, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const colorPng = makeSolidPng(16, 16, [60, 62, 66, 255]);
    const normalGlPng = makeSolidPng(16, 16, [128, 128, 255, 255]);
    const normalDxPng = makeSolidPng(16, 16, [128, 120, 255, 255]);
    const roughPng = makeSolidPng(16, 16, [190, 190, 190, 255]);

    const zipBuf = buildTestZip([
      { name: "Asphalt033_1K-PNG_Color.png", data: colorPng },
      { name: "Asphalt033_1K-PNG_NormalGL.png", data: normalGlPng },
      { name: "Asphalt033_1K-PNG_NormalDX.png", data: normalDxPng },
      { name: "Asphalt033_1K-PNG_Roughness.png", data: roughPng },
      { name: "Asphalt033_1K-PNG.blend", data: Buffer.from("ignored") },
    ]);

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://ambientcg.com/api/v3/assets")) {
        return new Response(
          JSON.stringify({
            totalResults: 1,
            assets: [
              {
                id: "Asphalt033",
                type: "material",
                title: "Asphalt 033",
                url: "https://ambientcg.com/a/Asphalt033",
                tags: ["asphalt", "road"],
                maps: ["color", "normal", "roughness"],
                downloads: [
                  {
                    attributes: "1K-PNG",
                    extension: "zip",
                    url: "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip",
                    size: zipBuf.byteLength,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://ambientcg.com/get?file=Asphalt033_1K-PNG.zip") {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://acg-download.struffelproductions.com/file/ambientCG-Web/download/Asphalt033/Asphalt033_1K-PNG.zip",
          },
        });
      }
      if (
        url ===
        "https://acg-download.struffelproductions.com/file/ambientCG-Web/download/Asphalt033/Asphalt033_1K-PNG.zip"
      ) {
        return new Response(new Uint8Array(zipBuf), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const first = await fetchAmbientCgAsset({
      assetId: "Asphalt033",
      resolution: "1K",
      format: "PNG",
      cacheDir,
      workspaceDir,
      fetchImpl,
    });

    expect(first.cacheHit).toBe(false);
    expect(first.normalConvention).toBe("OpenGL");
    expect(first.license).toBe("CC0-1.0");
    expect(first.sourceUrl).toBe("https://ambientcg.com/a/Asphalt033");
    expect(first.outputDir).toBe("assets/textures/ambientcg/Asphalt033");
    expect(first.materialJsonPath).toBe("assets/textures/ambientcg/Asphalt033/material.json");
    expect(Object.keys(first.maps).sort()).toEqual(["color", "normalGL", "roughness"]);
    expect(first.sha256s.color).toBe(sha256Hex(colorPng));
    expect(first.sha256s.normalGL).toBe(sha256Hex(normalGlPng));
    expect(first.manifestUpdated).toBe(true);
    expect(first.creditsUpdated).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // API + 302 redirect + CDN zip

    // Verify workspace material.json
    const diskMaterial = AmbientCgMaterialManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, first.materialJsonPath!), "utf8")),
    );
    expect(diskMaterial.normalConvention).toBe("OpenGL");
    expect(diskMaterial.license).toBe("CC0-1.0");
    expect(diskMaterial.maps.normalGL).toBe("Asphalt033_1K-PNG_NormalGL.png");

    // Verify NormalDX was NOT written to workspace or cache
    await expect(
      readFile(path.join(workspaceDir, "assets/textures/ambientcg/Asphalt033/Asphalt033_1K-PNG_NormalDX.png")),
    ).rejects.toHaveProperty("code", "ENOENT");

    // Verify src/assets.manifest.json provenance
    const assetsManifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(workspaceDir, "src/assets.manifest.json"), "utf8")),
    );
    expect(assetsManifest.slots).toHaveLength(3);
    const colorSlot = assetsManifest.slots.find((s) => s.slotId === "ambientcg-asphalt033-color");
    expect(colorSlot).toMatchObject({
      kind: "background",
      adoptedPath: "assets/textures/ambientcg/Asphalt033/Asphalt033_1K-PNG_Color.png",
      adoptedHash: sha256Hex(colorPng),
      expectedWidth: 16,
      expectedHeight: 16,
      provenance: {
        source: "library-cc0",
        license: "CC0-1.0",
        provider: "ambientcg",
        sourceUrl: "https://ambientcg.com/a/Asphalt033",
      },
    });

    // Verify CREDITS.md
    const credits = await readFile(path.join(workspaceDir, "CREDITS.md"), "utf8");
    expect(credits).toContain("CC0-1.0");
    expect(credits).toContain("ambientcg:Asphalt033");
    expect(credits).toContain("ambientcg.com/a/Asphalt033");

    // Second fetch into a fresh workspace MUST hit cache with 0 network requests
    const workspace2 = path.join(tmpRoot, "workspace-2");
    await mkdir(workspace2, { recursive: true });
    const zeroNetworkFetch = vi.fn(async () => {
      throw new Error("Network must not be called on cache hit");
    }) as unknown as typeof fetch;

    const second = await fetchAmbientCgAsset({
      assetId: "Asphalt033",
      resolution: "1K",
      format: "PNG",
      cacheDir,
      workspaceDir: workspace2,
      fetchImpl: zeroNetworkFetch,
    });
    expect(second.cacheHit).toBe(true);
    expect(zeroNetworkFetch).not.toHaveBeenCalled();
    expect(second.sha256s).toEqual(first.sha256s);
    expect(await readFile(path.join(workspace2, second.workspaceMaps!.normalGL!))).toEqual(normalGlPng);

    // Corrupting a cached map file invalidates cache and triggers a clean re-fetch
    const cachedColorPath = path.join(cacheDir, "Asphalt033", "1K-PNG", "Asphalt033_1K-PNG_Color.png");
    await writeFile(cachedColorPath, Buffer.from("tampered-bytes"));
    const third = await fetchAmbientCgAsset({
      assetId: "Asphalt033",
      resolution: "1K",
      format: "PNG",
      cacheDir,
      fetchImpl,
    });
    expect(third.cacheHit).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(6);

    // Unsafe outputDir outside assets/ is rejected before any network call
    await expect(
      fetchAmbientCgAsset({
        assetId: "Asphalt033",
        resolution: "1K",
        format: "PNG",
        cacheDir,
        workspaceDir,
        outputDir: "src/textures",
        fetchImpl: zeroNetworkFetch,
      }),
    ).rejects.toThrow(/inside assets\//i);
  });

  it("fetches HDRI environment zip and caches it under 1K-EXR with 0-network reuse", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-acg-hdri-"));
    tempDirs.push(tmpRoot);
    const cacheDir = path.join(tmpRoot, "cache");
    const workspaceDir = path.join(tmpRoot, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const exrBytes = makeFakeValidExr(1024, 512);
    const hdriZip = buildTestZip([
      { name: "EveningSkyHDRI049B_1K_HDR.exr", data: exrBytes, method: 0 },
      { name: "EveningSkyHDRI049B_1K_TONEMAPPED.jpg", data: Buffer.from("skip"), method: 0 },
    ]);

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://ambientcg.com/api/v3/assets")) {
        return new Response(
          JSON.stringify({
            totalResults: 1,
            assets: [
              {
                id: "EveningSkyHDRI049B",
                type: "hdri",
                title: "Evening Sky HDRI 049 B",
                url: "https://ambientcg.com/a/EveningSkyHDRI049B",
                tags: ["evening", "sunset", "hdri"],
                maps: [],
                downloads: [
                  {
                    attributes: "1K",
                    extension: "zip",
                    url: "https://ambientcg.com/get?file=EveningSkyHDRI049B_1K.zip",
                    size: hdriZip.byteLength,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(new Uint8Array(hdriZip), {
        status: 200,
        headers: { "content-type": "application/zip" },
      });
    }) as unknown as typeof fetch;

    const first = await fetchAmbientCgAsset({
      assetId: "EveningSkyHDRI049B",
      resolution: "1K",
      cacheDir,
      workspaceDir,
      fetchImpl,
    });
    expect(first.cacheHit).toBe(false);
    expect(first.type).toBe("hdri");
    expect(first.format).toBe("EXR");
    expect(first.outputDir).toBe("assets/hdri/ambientcg/EveningSkyHDRI049B");
    expect(first.maps.environment).toBe("EveningSkyHDRI049B_1K_HDR.exr");
    expect(first.dimensions.environment).toEqual({ width: 1024, height: 512 });

    const zeroNet = vi.fn(async () => {
      throw new Error("should not call network");
    }) as unknown as typeof fetch;
    const second = await fetchAmbientCgAsset({
      assetId: "EveningSkyHDRI049B",
      resolution: "1K",
      cacheDir,
      fetchImpl: zeroNet,
    });
    expect(second.cacheHit).toBe(true);
    expect(zeroNet).not.toHaveBeenCalled();
  });

  it.runIf(process.env.PRESSMAKE_LIVE_AMBIENTCG_SMOKE === "1")(
    "live smoke: searches ambientCG v3 and fetches a real 1K-JPG PBR material with cache hit",
    async () => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-acg-live-"));
      tempDirs.push(tmpRoot);
      const cacheDir = path.join(tmpRoot, "cache");
      const workspaceDir = path.join(tmpRoot, "workspace");
      await mkdir(workspaceDir, { recursive: true });

      const search = await searchAmbientCgAssets({ query: "wood", type: "material", limit: 3 });
      expect(search.assets.length).toBeGreaterThan(0);
      const chosen = search.assets.find((a) => a.downloads.some((d) => d.attributes === "1K-JPG")) ?? search.assets[0]!;

      const first = await fetchAmbientCgAsset({
        assetId: chosen.id,
        resolution: "1K",
        format: "JPG",
        cacheDir,
        workspaceDir,
      });
      expect(first.cacheHit).toBe(false);
      expect(first.normalConvention).toBe("OpenGL");
      expect(first.license).toBe("CC0-1.0");
      expect(first.maps.color).toBeTruthy();
      expect(first.maps.normalGL).toBeTruthy();
      expect(first.maps.roughness).toBeTruthy();

      const second = await fetchAmbientCgAsset({
        assetId: chosen.id,
        resolution: "1K",
        format: "JPG",
        cacheDir,
        fetchImpl: async () => {
          throw new Error("Cache miss on second call");
        },
      });
      expect(second.cacheHit).toBe(true);
      expect(second.sha256s).toEqual(first.sha256s);
    },
    60_000,
  );
});
