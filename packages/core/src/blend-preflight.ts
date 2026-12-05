import { createGunzip, createZstdDecompress } from "node:zlib";
import { openVerifiedRegularFile } from "./sandbox.js";

const MAX_BLEND_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

/**
 * Blender releases predating library metadata inspection can only open standalone files safely.
 * Walk their on-disk block headers without opening the scene or following Library datablocks.
 */
export async function assertBlendHasNoLinkedLibraries(filePath: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const fh = await openVerifiedRegularFile(filePath);
  try {
    const magic = Buffer.alloc(4);
    if ((await fh.read(magic, 0, magic.length, 0)).bytesRead !== magic.length) {
      throw new Error("Truncated Blender file");
    }
    const input = fh.createReadStream({ autoClose: false, start: 0, ...(signal ? { signal } : {}) });
    const zstdMagic = magic.readUInt32LE();
    const decoder = magic[0] === 0x1f && magic[1] === 0x8b ? createGunzip()
      : zstdMagic === 0xfd2fb528 || (zstdMagic >>> 4) === 0x0184d2a5 ? createZstdDecompress()
        : undefined;
    if (decoder) input.on("error", (err) => decoder.destroy(err));
    const stream = decoder ? input.pipe(decoder) : input;
    try {
      const iterator = stream[Symbol.asyncIterator]();
      let chunk: Buffer = Buffer.alloc(0);
      let offset = 0;
      let totalDecompressedBytes = 0;
      const consume = async (size: number, output?: Buffer) => {
        totalDecompressedBytes += size;
        if (totalDecompressedBytes > MAX_BLEND_DECOMPRESSED_BYTES) {
          throw new Error("Blender file exceeded maximum decompressed preflight size limit");
        }
        let total = 0;
        while (total < size) {
          signal?.throwIfAborted();
          if (offset === chunk.length) {
            const next = await iterator.next();
            if (next.done) throw new Error("Truncated Blender file");
            chunk = next.value as Buffer;
            offset = 0;
          }
          const count = Math.min(size - total, chunk.length - offset);
          if (output) chunk.copy(output, total, offset, offset + count);
          offset += count;
          total += count;
        }
      };

      const header = Buffer.alloc(12);
      await consume(header.length, header);
      const prefix = header.toString("latin1");
      const largeBlocks = prefix === "BLENDER17-01";
      if (largeBlocks) {
        const tail = Buffer.alloc(5);
        await consume(tail.length, tail);
        if (!/^v\d{4}$/.test(tail.toString("latin1"))) throw new Error("Unsupported Blender file header");
      } else if (!/^BLENDER[-_][vV]\d{3}$/.test(prefix)) {
        throw new Error("Unsupported Blender file header");
      }

      const block = Buffer.alloc(largeBlocks ? 32 : prefix[7] === "-" ? 24 : 20);
      while (true) {
        await consume(4, block.subarray(0, 4));
        const code = block.toString("latin1", 0, 4);
        if (code === "ENDB") return;
        if (code === "LI\0\0" || code === "\0\0LI") {
          throw new Error("Blender cannot verify linked libraries before opening this file. Use Blender 5.2+ or localize its library data.");
        }
        await consume(block.length - 4, block.subarray(4));
        const bytes = largeBlocks ? Number(block.readBigInt64LE(16))
          : prefix[8] === "v" ? block.readInt32LE(4) : block.readInt32BE(4);
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid Blender block length");
        await consume(bytes);
      }
    } finally {
      stream.destroy();
      input.destroy();
    }
  } finally {
    await fh.close();
  }
}
