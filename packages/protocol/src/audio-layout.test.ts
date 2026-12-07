import { describe, expect, it } from "vitest";
import { probeAudioAsset } from "./audio-layout.js";

function oggPage(granule: number, flag: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(28);
  header.write("OggS");
  header[5] = flag;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(123, 14);
  header[26] = 1;
  header[27] = payload.length;
  return Buffer.concat([header, payload]);
}

function mp4Box(name: string, ...payload: Buffer[]): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.reduce((size, bytes) => size + bytes.length, 0));
  header.write(name, 4);
  return Buffer.concat([header, ...payload]);
}

describe("provider audio format inspection", () => {
  it("checks Ogg audio identification and reports the Opus sample count", () => {
    const opus = Buffer.alloc(19);
    opus.write("OpusHead");
    opus[8] = 1;
    opus[9] = 1;
    opus.writeUInt16LE(312, 10);
    const bytes = Buffer.concat([oggPage(0, 2, opus), oggPage(48312, 4, Buffer.from([1]))]);
    expect(probeAudioAsset(bytes)).toMatchObject({ mediaType: "audio/ogg", sampleRate: 48000, durationSec: 1 });
    expect(probeAudioAsset(bytes.subarray(0, -1))).toBeUndefined();
  });

  it("checks FLAC stream information and requires the start of an audio frame", () => {
    const stream = Buffer.alloc(42);
    stream.write("fLaC");
    stream[4] = 0x80;
    stream.writeUIntBE(34, 5, 3);
    stream.writeBigUInt64BE((44100n << 44n) + 44100n, 18);
    expect(probeAudioAsset(Buffer.concat([stream, Buffer.from([0xff, 0xf8, 0, 0])])))
      .toMatchObject({ mediaType: "audio/flac", sampleRate: 44100, durationSec: 1 });
    expect(probeAudioAsset(stream)).toBeUndefined();
  });

  it("distinguishes an M4A sound track from a video container or a bare file type box", () => {
    const brand = mp4Box("ftyp", Buffer.from("M4A \x00\x00\x00\x00", "latin1"));
    const timing = Buffer.alloc(24);
    timing.writeUInt32BE(44100, 12);
    timing.writeUInt32BE(88200, 16);
    const handler = Buffer.alloc(24);
    handler.write("soun", 8);
    const media = () => mp4Box("moov", mp4Box("trak", mp4Box("mdia", mp4Box("mdhd", timing), mp4Box("hdlr", handler))));
    const samples = mp4Box("mdat", Buffer.from([1, 2, 3]));
    expect(probeAudioAsset(Buffer.concat([brand, media(), samples])))
      .toMatchObject({ mediaType: "audio/mp4", sampleRate: 44100, durationSec: 2 });
    handler.write("vide", 8);
    expect(probeAudioAsset(Buffer.concat([brand, media(), samples]))).toBeUndefined();
    expect(probeAudioAsset(brand)).toBeUndefined();
  });

  it("requires sound data beyond a WAV or ID3 signature", () => {
    const wavHeader = Buffer.alloc(44);
    wavHeader.write("RIFF");
    wavHeader.writeUInt32LE(36, 4);
    wavHeader.write("WAVE", 8);
    const id3WithoutFrames = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 0]), Buffer.alloc(512)]);
    expect(probeAudioAsset(wavHeader)).toBeUndefined();
    expect(probeAudioAsset(id3WithoutFrames)).toBeUndefined();
  });

  it("counts MP3 samples across variable bitrates and excludes the metadata frame", () => {
    const low = Buffer.alloc(208);
    low.set([0xff, 0xfb, 0x50, 0xc0]);
    const high = Buffer.alloc(417);
    high.set([0xff, 0xfb, 0x90, 0xc0]);
    const info = Buffer.from(low);
    info.write("Xing", 21);
    const bytes = Buffer.concat([info, high, low, high]);
    expect(probeAudioAsset(bytes)).toMatchObject({
      mediaType: "audio/mpeg", sampleRate: 44100, durationSec: 3 * 1152 / 44100,
    });
  });
});
