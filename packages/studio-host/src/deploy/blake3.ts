/**
 * Pure-TypeScript BLAKE3 256-bit cryptographic hash (zero external dependencies).
 * Matches the official BLAKE3 specification and Wrangler's Direct Upload asset hashing.
 */

const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const CHUNK_START = 1 << 0;
const CHUNK_END = 1 << 1;
const PARENT = 1 << 2;
const ROOT = 1 << 3;

const IV = Uint32Array.from([
  0x6a09e667,
  0xbb67ae85,
  0x3c6ef372,
  0xa54ff53a,
  0x510e527f,
  0x9b05688c,
  0x1f83d9ab,
  0x5be0cd19,
]);

const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8] as const;

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function g(
  state: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  mx: number,
  my: number,
): void {
  state[a] = (state[a]! + state[b]! + mx) >>> 0;
  state[d] = rotr32(state[d]! ^ state[a]!, 16);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotr32(state[b]! ^ state[c]!, 12);
  state[a] = (state[a]! + state[b]! + my) >>> 0;
  state[d] = rotr32(state[d]! ^ state[a]!, 8);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotr32(state[b]! ^ state[c]!, 7);
}

function round(state: Uint32Array, m: Uint32Array): void {
  // Columns
  g(state, 0, 4, 8, 12, m[0]!, m[1]!);
  g(state, 1, 5, 9, 13, m[2]!, m[3]!);
  g(state, 2, 6, 10, 14, m[4]!, m[5]!);
  g(state, 3, 7, 11, 15, m[6]!, m[7]!);
  // Diagonals
  g(state, 0, 5, 10, 15, m[8]!, m[9]!);
  g(state, 1, 6, 11, 12, m[10]!, m[11]!);
  g(state, 2, 7, 8, 13, m[12]!, m[13]!);
  g(state, 3, 4, 9, 14, m[14]!, m[15]!);
}

function permute(m: Uint32Array, scratch: Uint32Array): void {
  for (let i = 0; i < 16; i++) {
    scratch[i] = m[MSG_PERMUTATION[i]!]!;
  }
  m.set(scratch);
}

function compress(
  cv: Uint32Array,
  blockWords: Uint32Array,
  counter: bigint,
  blockLen: number,
  flags: number,
): Uint32Array {
  const state = new Uint32Array(16);
  for (let i = 0; i < 8; i++) state[i] = cv[i]!;
  state[8] = IV[0]!;
  state[9] = IV[1]!;
  state[10] = IV[2]!;
  state[11] = IV[3]!;
  state[12] = Number(counter & 0xffffffffn) >>> 0;
  state[13] = Number((counter >> 32n) & 0xffffffffn) >>> 0;
  state[14] = blockLen >>> 0;
  state[15] = flags >>> 0;

  const block = new Uint32Array(blockWords);
  const scratch = new Uint32Array(16);
  for (let r = 0; r < 7; r++) {
    round(state, block);
    if (r < 6) permute(block, scratch);
  }

  for (let i = 0; i < 8; i++) {
    state[i] = (state[i]! ^ state[i + 8]!) >>> 0;
    state[i + 8] = (state[i + 8]! ^ cv[i]!) >>> 0;
  }
  return state;
}

function wordsFromLittleEndianBytes(bytes: Uint8Array): Uint32Array {
  const words = new Uint32Array(16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 16; i++) {
    words[i] = view.getUint32(i * 4, true);
  }
  return words;
}

class Blake3Output {
  private readonly inputCv: Uint32Array;
  private readonly blockWords: Uint32Array;
  private readonly counter: bigint;
  private readonly blockLen: number;
  private readonly flags: number;

  constructor(
    inputCv: Uint32Array,
    blockWords: Uint32Array,
    counter: bigint,
    blockLen: number,
    flags: number,
  ) {
    this.inputCv = inputCv;
    this.blockWords = blockWords;
    this.counter = counter;
    this.blockLen = blockLen;
    this.flags = flags;
  }

  chainingValue(): Uint32Array {
    return compress(this.inputCv, this.blockWords, this.counter, this.blockLen, this.flags).slice(0, 8);
  }

  rootOutputBytes32(): Uint8Array {
    const words = compress(this.inputCv, this.blockWords, 0n, this.blockLen, this.flags | ROOT);
    const out = new Uint8Array(32);
    const view = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) {
      view.setUint32(i * 4, words[i]!, true);
    }
    return out;
  }
}

class ChunkState {
  private cv: Uint32Array;
  readonly chunkCounter: bigint;
  private readonly block = new Uint8Array(BLOCK_LEN);
  private blockLen = 0;
  private blocksCompressed = 0;
  private readonly flags: number;

  constructor(keyWords: Uint32Array, chunkCounter: bigint, flags: number) {
    this.cv = new Uint32Array(keyWords);
    this.chunkCounter = chunkCounter;
    this.flags = flags;
  }

  len(): number {
    return this.blocksCompressed * BLOCK_LEN + this.blockLen;
  }

  private startFlag(): number {
    return this.blocksCompressed === 0 ? CHUNK_START : 0;
  }

  update(input: Uint8Array): void {
    let offset = 0;
    while (offset < input.length) {
      if (this.blockLen === BLOCK_LEN) {
        const blockWords = wordsFromLittleEndianBytes(this.block);
        this.cv = compress(
          this.cv,
          blockWords,
          this.chunkCounter,
          BLOCK_LEN,
          this.flags | this.startFlag(),
        ).slice(0, 8);
        this.blocksCompressed++;
        this.block.fill(0);
        this.blockLen = 0;
      }
      const take = Math.min(BLOCK_LEN - this.blockLen, input.length - offset);
      this.block.set(input.subarray(offset, offset + take), this.blockLen);
      this.blockLen += take;
      offset += take;
    }
  }

  output(): Blake3Output {
    return new Blake3Output(
      new Uint32Array(this.cv),
      wordsFromLittleEndianBytes(this.block),
      this.chunkCounter,
      this.blockLen,
      this.flags | this.startFlag() | CHUNK_END,
    );
  }
}

function parentOutput(
  leftCv: Uint32Array,
  rightCv: Uint32Array,
  keyWords: Uint32Array,
  flags: number,
): Blake3Output {
  const blockWords = new Uint32Array(16);
  blockWords.set(leftCv, 0);
  blockWords.set(rightCv, 8);
  return new Blake3Output(keyWords, blockWords, 0n, BLOCK_LEN, PARENT | flags);
}

export function blake3Bytes(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let chunkState = new ChunkState(IV, 0n, 0);
  const cvStack: Uint32Array[] = [];

  const addChunkChainingValue = (newCv: Uint32Array, totalChunks: bigint): void => {
    let cv = newCv;
    let chunks = totalChunks;
    while ((chunks & 1n) === 0n) {
      const left = cvStack.pop();
      if (!left) break;
      cv = parentOutput(left, cv, IV, 0).chainingValue();
      chunks >>= 1n;
    }
    cvStack.push(cv);
  };

  let offset = 0;
  while (offset < bytes.length) {
    if (chunkState.len() === CHUNK_LEN) {
      const chunkCv = chunkState.output().chainingValue();
      const totalChunks = chunkState.chunkCounter + 1n;
      addChunkChainingValue(chunkCv, totalChunks);
      chunkState = new ChunkState(IV, totalChunks, 0);
    }
    const want = CHUNK_LEN - chunkState.len();
    const take = Math.min(want, bytes.length - offset);
    chunkState.update(bytes.subarray(offset, offset + take));
    offset += take;
  }

  let output = chunkState.output();
  for (let i = cvStack.length - 1; i >= 0; i--) {
    output = parentOutput(cvStack[i]!, output.chainingValue(), IV, 0);
  }
  return output.rootOutputBytes32();
}

export function blake3Hex(input: Uint8Array | string): string {
  const digest = blake3Bytes(input);
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Cloudflare Pages Direct Upload asset key hash matching Wrangler:
 * `blake3(base64(bytes) + extWithoutLeadingDot).slice(0, 32)`.
 */
export function cloudflarePagesAssetHash(bytes: Uint8Array, ext: string): string {
  const normalizedExt = ext.startsWith(".") ? ext.slice(1) : ext;
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  return blake3Hex(Buffer.from(`${base64}${normalizedExt}`, "utf8")).slice(0, 32);
}
