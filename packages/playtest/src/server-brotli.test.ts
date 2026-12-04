import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { inferArtifactContentType, type BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { startSealedArtifactServer } from "./server.js";

function makeCompressibleBinary(sizeBytes: number, tag: string): Buffer {
  const pattern = Buffer.from(`GODOT_${tag}_BINARY_CHUNK_0123456789ABCDEF_`.repeat(24));
  const chunks: Buffer[] = [];
  let left = sizeBytes;
  while (left > 0) {
    const slice = left >= pattern.byteLength ? pattern : pattern.subarray(0, left);
    chunks.push(slice);
    left -= slice.byteLength;
  }
  return Buffer.concat(chunks);
}

function httpGetRaw(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("SealedArtifactServer transparent Brotli compression", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("transparently serves br-compressed .wasm/.pck (>=512 KiB) when Accept-Encoding: br, and raw bytes otherwise", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-server-brotli-"));
    dirs.push(tmpDir);

    const indexHtml = Buffer.from("<!doctype html><html><body><canvas></canvas></body></html>", "utf8");
    const mainJs = Buffer.from("console.log('godot');", "utf8");
    const largeWasm = makeCompressibleBinary(700 * 1024, "WASM");
    const largePck = makeCompressibleBinary(600 * 1024, "PCK");
    const smallWasm = makeCompressibleBinary(32 * 1024, "SMALL_WASM");
    const companionPck = makeCompressibleBinary(64 * 1024, "COMPANION_PCK");
    const companionPckBr = brotliCompressSync(companionPck, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    });

    const diskFiles: Array<[string, Buffer]> = [
      ["index.html", indexHtml],
      ["index.js", mainJs],
      ["game.wasm", largeWasm],
      ["game.pck", largePck],
      ["small.wasm", smallWasm],
      ["companion.pck", companionPck],
      ["companion.pck.br", companionPckBr],
      ["small.wasm.br", brotliCompressSync(largeWasm)],
      ["index.html.br", brotliCompressSync(indexHtml)],
    ];

    for (const [rel, buf] of diskFiles) {
      await writeFile(path.join(tmpDir, rel), buf);
    }

    const hashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "godot-4",
      entry: "index.html",
      servingProfile: "standard-static",
      files: diskFiles.map(([rel, buf]) => ({
        path: rel,
        bytes: buf.byteLength,
        sha256Hex: sha256Hex(buf),
        contentType: inferArtifactContentType(rel),
      })),
      totalBytes: diskFiles.reduce((acc, [, b]) => acc + b.byteLength, 0),
    });

    const artifact: BuiltArtifact = {
      manifest: hashed.canonicalManifest,
      artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel,
      outDir: tmpDir,
      durationMs: 1,
      warnings: [],
    };

    const server = await startSealedArtifactServer(artifact);
    try {
      // 1. With Accept-Encoding: br on large .wasm -> drastically smaller wire body, Content-Encoding: br, exact SHA on decompress
      const wasmBrRes = await httpGetRaw(`${server.baseUrl}/game.wasm`, { "accept-encoding": "gzip, deflate, br" });
      expect(wasmBrRes.status).toBe(200);
      expect(wasmBrRes.headers["content-encoding"]).toBe("br");
      expect(wasmBrRes.headers["vary"]?.toLowerCase()).toContain("accept-encoding");
      expect(wasmBrRes.headers["content-type"]).toBe("application/wasm");
      expect(wasmBrRes.headers["content-security-policy"]).toContain("'wasm-unsafe-eval'");
      expect(wasmBrRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(wasmBrRes.body.byteLength).toBeLessThan(largeWasm.byteLength * 0.25);
      expect(sha256Hex(brotliDecompressSync(wasmBrRes.body))).toBe(sha256Hex(largeWasm));

      // Repeat request reuses cached compressed buffer identically
      const wasmBrRes2 = await httpGetRaw(`${server.baseUrl}/game.wasm`, { "accept-encoding": "br" });
      expect(wasmBrRes2.status).toBe(200);
      expect(wasmBrRes2.body.equals(wasmBrRes.body)).toBe(true);

      // 2. Large .pck with Accept-Encoding: br
      const pckBrRes = await httpGetRaw(`${server.baseUrl}/game.pck`, { "accept-encoding": "br;q=1.0, gzip;q=0.5" });
      expect(pckBrRes.status).toBe(200);
      expect(pckBrRes.headers["content-encoding"]).toBe("br");
      expect(pckBrRes.body.byteLength).toBeLessThan(largePck.byteLength * 0.25);
      expect(sha256Hex(brotliDecompressSync(pckBrRes.body))).toBe(sha256Hex(largePck));

      // 3. Companion .br entry in manifest works even under 512 KiB threshold
      const compBrRes = await httpGetRaw(`${server.baseUrl}/companion.pck`, { "accept-encoding": "br" });
      expect(compBrRes.status).toBe(200);
      expect(compBrRes.headers["content-encoding"]).toBe("br");
      expect(compBrRes.body.equals(companionPckBr)).toBe(true);
      expect(sha256Hex(brotliDecompressSync(compBrRes.body))).toBe(sha256Hex(companionPck));

      // 4. Without Accept-Encoding: br (or br;q=0) -> serves original uncompressed bytes verbatim
      const wasmRawRes = await httpGetRaw(`${server.baseUrl}/game.wasm`, { "accept-encoding": "identity" });
      expect(wasmRawRes.status).toBe(200);
      expect(wasmRawRes.headers["content-encoding"]).toBeUndefined();
      expect(wasmRawRes.headers["vary"]?.toLowerCase()).toContain("accept-encoding");
      expect(wasmRawRes.body.byteLength).toBe(largeWasm.byteLength);
      expect(sha256Hex(wasmRawRes.body)).toBe(sha256Hex(largeWasm));

      const wasmZeroQRes = await httpGetRaw(`${server.baseUrl}/game.wasm`, { "accept-encoding": "br;q=0" });
      expect(wasmZeroQRes.headers["content-encoding"]).toBeUndefined();
      expect(wasmZeroQRes.body.byteLength).toBe(largeWasm.byteLength);

      // 5. HTTP Range request must bypass Brotli and return 206 raw slice
      const rangeRes = await httpGetRaw(`${server.baseUrl}/game.wasm`, {
        "accept-encoding": "br",
        range: "bytes=0-1023",
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers["content-encoding"]).toBeUndefined();
      expect(rangeRes.body.equals(largeWasm.subarray(0, 1024))).toBe(true);

      const suffix = await httpGetRaw(`${server.baseUrl}/game.wasm`, { range: "bytes=-32", "accept-encoding": "br" });
      expect(suffix.status).toBe(206);
      expect(suffix.headers["content-range"]).toBe(`bytes ${largeWasm.length - 32}-${largeWasm.length - 1}/${largeWasm.length}`);
      expect(suffix.body).toEqual(largeWasm.subarray(-32));
      const outside = await httpGetRaw(`${server.baseUrl}/game.wasm`, { range: `bytes=${largeWasm.length}-` });
      expect(outside.status).toBe(416);
      expect(outside.headers["content-range"]).toBe(`bytes */${largeWasm.length}`);
      const disabled = await httpGetRaw(`${server.baseUrl}/game.wasm`, { "accept-encoding": "br; q = 0" });
      expect(disabled.headers["content-encoding"]).toBeUndefined();
      const document = await httpGetRaw(`${server.baseUrl}/`, { "accept-encoding": "br" });
      expect(document.headers["content-encoding"]).toBeUndefined();
      expect(document.headers["content-security-policy"]).toContain("frame-ancestors");

      // 6. Small .wasm (< 512 KiB) and .js remain uncompressed even with Accept-Encoding: br
      const smallRes = await httpGetRaw(`${server.baseUrl}/small.wasm`, { "accept-encoding": "br" });
      expect(smallRes.headers["content-encoding"]).toBeUndefined();
      expect(smallRes.body.equals(smallWasm)).toBe(true);

      const jsRes = await httpGetRaw(`${server.baseUrl}/index.js`, { "accept-encoding": "br" });
      expect(jsRes.headers["content-encoding"]).toBeUndefined();
      expect(jsRes.body.equals(mainJs)).toBe(true);
    } finally {
      await server.close();
    }
  });
});
