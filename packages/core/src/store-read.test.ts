import { appendFile, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalCasStore, type VerifiedSourceSnapshot } from "./store.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
let root: string;
let source: VerifiedSourceSnapshot;
let blob: string;
const content = Buffer.from("intact source\n");

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pressmake-source-read-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "code.ts"), content);
  const store = new LocalCasStore(path.join(root, "cas"));
  await store.init();
  const { sourceRev } = await store.snapshotSource(workspace);
  source = await store.openSourceSnapshot(sourceRev);
  const digest = source.files[0]!.sha256Hex;
  blob = path.join(await actualFs.realpath(store.blobsDir), digest.slice(0, 2), digest);
  vi.mocked(open).mockClear();
});

afterEach(async () => {
  vi.mocked(open).mockReset().mockImplementation(actualFs.open);
  await rm(root, { recursive: true, force: true });
});

it("reads a bounded blob through one handle and returns the bytes hashed from that handle", async () => {
  const replacement = Buffer.alloc(content.length, 0x78);
  vi.mocked(open).mockImplementationOnce(async (filename, flags, mode) => {
    const handle = await actualFs.open(filename, flags, mode);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
      await rename(blob, `${blob}.old`);
      await writeFile(blob, replacement);
      return Reflect.apply(read, handle, args);
    });
    return handle;
  });
  await expect(source.readFile("code.ts", content.length)).resolves.toEqual(content);
  expect(open).toHaveBeenCalledTimes(1);
  await expect(source.readFile("code.ts", content.length)).rejects.toThrow(/integrity mismatch/);
});

it("rejects reads above the byte limit before opening and rejects growth after the handle is statted", async () => {
  await expect(source.readFile("code.ts", content.length - 1)).rejects.toThrow(/read limit/);
  expect(open).not.toHaveBeenCalled();
  const requestedLengths: number[] = [];
  vi.mocked(open).mockImplementationOnce(async (filename, flags, mode) => {
    const handle = await actualFs.open(filename, flags, mode);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
      requestedLengths.push(Number(Reflect.get(args, "2")));
      await appendFile(blob, Buffer.alloc(64 * 1024, 0x41));
      return Reflect.apply(read, handle, args);
    });
    return handle;
  });
  await expect(source.readFile("code.ts", content.length)).rejects.toThrow(/read limit/);
  expect(open).toHaveBeenCalledTimes(1);
  expect(requestedLengths).toEqual([content.length + 1]);
});
