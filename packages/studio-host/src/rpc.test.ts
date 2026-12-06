import { describe, expect, it } from "vitest";
import {
  MAX_MANUAL_EDIT_BYTES,
  MAX_MANUAL_EDIT_FILES,
  MAX_MANUAL_EDIT_TOTAL_BYTES,
  SubmitManualFileEditRequestSchema,
} from "./rpc.js";

function makeManualEditRequest(edits: Array<{ path: string; content: string }>) {
  return {
    projectId: "pm-moba-test",
    expectedRevision: 1,
    expectedCasVersion: 2,
    edits,
  };
}

describe("SubmitManualFileEditRequestSchema multi-file & byte limits", () => {
  it("allows 20-file and up to 64-file atomic manual edits while rejecting empty and 65-file batches", () => {
    expect(MAX_MANUAL_EDIT_BYTES).toBe(1024 * 1024);
    expect(MAX_MANUAL_EDIT_FILES).toBe(64);
    expect(MAX_MANUAL_EDIT_TOTAL_BYTES).toBe(16 * 1024 * 1024);

    const empty = SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest([]));
    expect(empty.success).toBe(false);

    const twentyFiles = Array.from({ length: 20 }, (_, i) => ({
      path: `src/moba/module-${i + 1}.ts`,
      content: `export const moduleIndex = ${i + 1};\n`,
    }));
    expect(SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(twentyFiles)).success).toBe(true);

    const sixtyFourFiles = Array.from({ length: 64 }, (_, i) => ({
      path: `src/moba/part-${i + 1}.ts`,
      content: `export const part = ${i + 1};\n`,
    }));
    expect(SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(sixtyFourFiles)).success).toBe(true);

    const sixtyFiveFiles = Array.from({ length: 65 }, (_, i) => ({
      path: `src/moba/part-${i + 1}.ts`,
      content: `export const part = ${i + 1};\n`,
    }));
    const rejected65 = SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(sixtyFiveFiles));
    expect(rejected65.success).toBe(false);
  });

  it("strictly preserves per-file 1 MiB UTF-8, NUL-free text, and 16 MiB total batch byte guards", () => {
    // 1. Single file > 1 MiB (ASCII) -> rejected
    const over1MiBAscii = SubmitManualFileEditRequestSchema.safeParse(
      makeManualEditRequest([{ path: "src/big.ts", content: "a".repeat(MAX_MANUAL_EDIT_BYTES + 1) }]),
    );
    expect(over1MiBAscii.success).toBe(false);

    // 2. Single file <= 1M UTF-16 code units but > 1 MiB UTF-8 (3-byte CJK chars) -> rejected
    const over1MiBUtf8 = SubmitManualFileEditRequestSchema.safeParse(
      makeManualEditRequest([{ path: "src/cjk.ts", content: "王".repeat(Math.floor(MAX_MANUAL_EDIT_BYTES / 3) + 2) }]),
    );
    expect(over1MiBUtf8.success).toBe(false);

    // 3. NUL byte -> rejected
    const nulContent = SubmitManualFileEditRequestSchema.safeParse(
      makeManualEditRequest([{ path: "src/nul.ts", content: "abc\u0000def" }]),
    );
    expect(nulContent.success).toBe(false);

    // 4. Total batch == 16 MiB (16 x 1 MiB) -> accepted
    const exact16MiB = Array.from({ length: 16 }, (_, i) => ({
      path: `src/chunk-${i + 1}.txt`,
      content: "x".repeat(MAX_MANUAL_EDIT_BYTES),
    }));
    expect(SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(exact16MiB)).success).toBe(true);

    // 5. Total batch > 16 MiB (17 x 1 MiB, even though 17 <= 64 files) -> rejected!
    const over16MiB = Array.from({ length: 17 }, (_, i) => ({
      path: `src/chunk-${i + 1}.txt`,
      content: "x".repeat(MAX_MANUAL_EDIT_BYTES),
    }));
    const rejectedTotal = SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(over16MiB));
    expect(rejectedTotal.success).toBe(false);
    if (!rejectedTotal.success) {
      expect(rejectedTotal.error.issues.some((issue) => /16 MiB total UTF-8 byte limit/i.test(issue.message))).toBe(
        true,
      );
    }
  });

  it("accepts 16 MiB of astral UTF-8 text and rejects one extra byte across the batch", () => {
    const fullFile = "🙂".repeat(MAX_MANUAL_EDIT_BYTES / 4);
    const files = Array.from({ length: 16 }, (_, i) => ({ path: `src/file-${i}.txt`, content: fullFile }));
    expect(SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest(files)).success).toBe(true);
    const result = SubmitManualFileEditRequestSchema.safeParse(makeManualEditRequest([
      ...files,
      { path: "src/one-byte.txt", content: "a" },
    ]));
    expect(result).toMatchObject({ success: false, error: { issues: [expect.objectContaining({
      path: ["edits"], message: "Manual edit batch exceeds the 16 MiB total UTF-8 byte limit",
    })] } });
  });
});
