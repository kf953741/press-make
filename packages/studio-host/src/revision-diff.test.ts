import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalCasStore, type VerifiedSourceSnapshot } from "@pressmake/core";
import { RevisionCodeDiffSchema } from "@pressmake/protocol";
import { expect, it, vi } from "vitest";
import { computeRevisionFileDiff, computeUnifiedTextDiff, diffSourceSnapshots } from "./revision-diff.js";

it("diffs two nearby changes surrounded by thousands of unchanged lines exactly", () => {
  const before = Array.from({ length: 2_105 }, (_, i) => `const value${i} = ${i};`);
  const after = [...before];
  after[1_000] = "const jump = 24;";
  after[1_002] = "const boost = 32;";
  const diff = computeUnifiedTextDiff(before.join("\n") + "\n", after.join("\n") + "\n");
  expect(diff).toMatchObject({ addedLines: 2, removedLines: 2, truncated: false });
  expect(diff.lines.filter((line) => line.kind === "add")).toEqual([
    { kind: "add", newLine: 1_001, text: after[1_000] },
    { kind: "add", newLine: 1_003, text: after[1_002] },
  ]);
  expect(diff.lines.length).toBeLessThan(20);
});

it("shows both sides of a replacement above the LCS limit and flags its approximate counts", () => {
  const oldText = Array.from({ length: 1_002 }, (_, i) => `old-${i}\n`).join("");
  const newText = Array.from({ length: 1_002 }, (_, i) => `new-${i}\n`).join("");
  const diff = computeUnifiedTextDiff(oldText, newText, { maxOutputLines: 13 });
  expect(diff).toMatchObject({ addedLines: 1_002, removedLines: 1_002, truncated: true, approximate: true });
  expect(diff.lines.filter((line) => line.kind === "del")).toHaveLength(6);
  expect(diff.lines.filter((line) => line.kind === "add")).toHaveLength(6);
  expect(diff.lines).toContainEqual({ kind: "add", text: "new-0", newLine: 1 });
  expect(diff.lines).toContainEqual({ kind: "del", text: "old-0", oldLine: 1 });
});

it.each([
  ["alpha\nomega", "alpha\nomega\n", "del"],
  ["alpha\nomega\n", "alpha\nomega", "add"],
] as const)("detects EOF newline changes in both directions (%j to %j)", (before, after, side) => {
  const result = computeUnifiedTextDiff(before, after);
  expect(result).toMatchObject({ addedLines: 1, removedLines: 1, truncated: false });
  expect(result.lines.filter((line) => line.noNewlineAtEnd)).toEqual([
    { kind: side, text: "omega", ...(side === "del" ? { oldLine: 2 } : { newLine: 2 }), noNewlineAtEnd: true },
  ]);
});

it("opens each source manifest once, reads only changed text blobs, and classifies GLTF and invalid UTF-8", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-revision-diff-"));
  try {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const store = new LocalCasStore(path.join(root, "cas"));
    await store.init();
    await writeFile(path.join(workspace, "model.gltf"), '{"asset":{"version":"2.0"}}\n');
    await writeFile(path.join(workspace, "model.glb"), "glTF binary\n");
    await writeFile(path.join(workspace, "invalid.ts"), Buffer.from([0x80, 0x0a]));
    await writeFile(path.join(workspace, "unchanged.ts"), "untouched\n");
    const before = (await store.snapshotSource(workspace)).sourceRev;
    await writeFile(path.join(workspace, "model.gltf"), '{"asset":{"version":"2.0"},"scene":0}\n');
    await writeFile(path.join(workspace, "model.glb"), "glTF replaced\n");
    await writeFile(path.join(workspace, "invalid.ts"), Buffer.from([0x81, 0x0a]));
    const after = (await store.snapshotSource(workspace)).sourceRev;

    const open = store.openSourceSnapshot.bind(store);
    const reads: string[] = [];
    const snapshots = vi.spyOn(store, "openSourceSnapshot").mockImplementation(async (sourceRev) => {
      const source = await open(sourceRev);
      return {
        ...source,
        readFile: (file, maxBytes) => {
          reads.push(file);
          return source.readFile(file, maxBytes);
        },
      };
    });
    const wholeSnapshot = vi.spyOn(store, "verifySealedSource");
    const result = RevisionCodeDiffSchema.parse(await computeRevisionFileDiff(store, before, after));
    expect(snapshots.mock.calls).toEqual([[after], [before]]);
    expect(wholeSnapshot).not.toHaveBeenCalled();
    expect(reads.sort()).toEqual(["invalid.ts", "invalid.ts", "model.gltf", "model.gltf"]);
    expect(result.files).toEqual([
      expect.objectContaining({ path: "invalid.ts", isBinary: true, lines: [] }),
      expect.objectContaining({ path: "model.glb", isBinary: true, lines: [] }),
      expect.objectContaining({ path: "model.gltf", isBinary: false, addedLines: 1, removedLines: 1 }),
    ]);
    snapshots.mockClear();
    reads.length = 0;
    await expect(computeRevisionFileDiff(store, after, after)).resolves.toMatchObject({ filesChanged: 0 });
    expect(snapshots.mock.calls).toEqual([[after]]);
    expect(reads).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["byte budget", "line budget"])("enforces the full serialized %s across every changed file", async (budget) => {
  const line = budget === "byte budget" ? "\x01\u5927".repeat(400) : "new";
  const content = Buffer.from(`${line}\n`.repeat(150));
  const files = Array.from({ length: 65 }, (_, i) => ({ path: `file-${i}.ts`, sha256Hex: "a".repeat(64), bytes: content.length }));
  const target: VerifiedSourceSnapshot = { files, readFile: async () => content };
  const result = await diffSourceSnapshots(null, target);
  const lines = result.files.flatMap((file) => file.lines);
  expect(result).toMatchObject({ filesChanged: 65, truncatedFiles: true });
  expect(result.files.length).toBeLessThanOrEqual(60);
  expect(result.files.some((file) => file.truncated)).toBe(true);
  expect(lines.length).toBeGreaterThan(10);
  expect(lines.length).toBeLessThanOrEqual(1_200);
  expect(Math.max(...lines.map((entry) => Buffer.byteLength(entry.text)))).toBeLessThanOrEqual(1_024);
  const serializedBytes = Buffer.byteLength(JSON.stringify(result));
  expect(serializedBytes).toBeLessThanOrEqual(512 * 1024);
  if (budget === "byte budget") expect(serializedBytes).toBeGreaterThan(500 * 1024);
  else expect(lines).toHaveLength(1_200);
});
