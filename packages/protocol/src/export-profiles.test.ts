import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CORE_WEB_EXPORT_TARGETS,
  EXPORT_TARGET_PROFILES,
  EXPORT_TARGET_PROFILE_LIST,
  getExportTargetProfile,
  isExportTargetId,
  isQuarantinedExtensionTarget,
  listCoreExportTargetProfiles,
  listCoreExportTargets,
  listQuarantinedExtensionTargets,
} from "./export-profiles.js";
import {
  MAX_DRACO_INPUT_BYTES,
  MAX_DRACO_OUTPUT_BYTES,
  MAX_DRACO_TRIANGLES,
  MAX_DRACO_VERTICES,
  boundDracoWasmMemory,
  forgetDracoBorrowedHandle,
  isBoundedDracoInput,
} from "./draco-limits.js";

describe("@pressmake/protocol — export-profiles & draco-limits", () => {
  it("keeps export-profiles.ts and draco-limits.ts browser-safe with zero node:* or three imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const file of ["export-profiles.ts", "draco-limits.ts"]) {
      const src = await readFile(path.join(dir, file), "utf8");
      expect(src).not.toMatch(/from\s+["'](?:node:|three\b|@pressmake\/three-runtime)/);
    }
  });

  it("exposes all 15 frozen export profiles with canonical surfaceTier and maturity", () => {
    expect(EXPORT_TARGET_PROFILE_LIST).toHaveLength(15);
    expect(Object.isFrozen(EXPORT_TARGET_PROFILES)).toBe(true);
    expect(Object.isFrozen(EXPORT_TARGET_PROFILE_LIST)).toBe(true);
    expect(listCoreExportTargets()).toBe(CORE_WEB_EXPORT_TARGETS);
    expect(CORE_WEB_EXPORT_TARGETS).toHaveLength(3);

    const coreProfiles = listCoreExportTargetProfiles();
    const quarantined = listQuarantinedExtensionTargets();
    expect(coreProfiles.map((p) => p.id)).toEqual(["itch-zip"]);
    const { id, label, format, surfaceTier, maturity, supportedEngines } = getExportTargetProfile("itch-zip");
    expect(CORE_WEB_EXPORT_TARGETS.find((target) => target.profileId === id)).toMatchObject({
      id, label, format, surfaceTier, maturity, supportedEngines,
    });
    expect(quarantined).toHaveLength(14);
    expect(isQuarantinedExtensionTarget("itch-zip")).toBe(false);
    expect(isQuarantinedExtensionTarget("mraid")).toBe(true);
    expect(isExportTargetId("moloco")).toBe(true);
    expect(isExportTargetId("nonexistent")).toBe(false);
    expect(getExportTargetProfile("meta").maxBytes).toBe(2 * 1024 * 1024);
  });

  it("enforces Draco input and memory bounds", () => {
    expect(MAX_DRACO_INPUT_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_DRACO_OUTPUT_BYTES).toBe(96 * 1024 * 1024);
    expect(MAX_DRACO_VERTICES).toBe(2_000_000);
    expect(MAX_DRACO_TRIANGLES).toBe(2_000_000);

    expect(isBoundedDracoInput(new Uint8Array([68, 82, 65, 67, 79, 0, 0, 0, 0, 0, 0]))).toBe(true);
    expect(isBoundedDracoInput(new Uint8Array([68, 82, 65, 67, 79]))).toBe(false);
    expect(isBoundedDracoInput(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))).toBe(false);

    // Memory section declaring min=16, max=65536 (0x10000 -> LEB128 0x80 0x80 0x04) gets clamped to 4096 (0x1000 -> 0x80 0x20)
    const wasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x06, 0x01, 0x01, 0x10, 0x80, 0x80, 0x04,
    ]);
    const bounded = boundDracoWasmMemory(wasm);
    expect(Array.from(bounded)).toEqual([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x05, 0x01, 0x01, 0x10, 0x80, 0x20,
    ]);
  });

  it("forgets only the cached wrapper for a borrowed handle", () => {
    const cls = {};
    const handle = { ptr: 7, __class__: cls };
    const cache = { 0: { ptr: 0 }, 7: handle, 8: { ptr: 8 } };
    const module = { getCache: vi.fn(() => cache), destroy: vi.fn() };
    forgetDracoBorrowedHandle(module, { ptr: 0, __class__: cls });
    forgetDracoBorrowedHandle(module, { ptr: 7 });
    forgetDracoBorrowedHandle({}, handle);
    expect(module.getCache).not.toHaveBeenCalled();
    expect(cache[7]).toBe(handle);

    forgetDracoBorrowedHandle(module, handle);
    expect(module.getCache).toHaveBeenCalledExactlyOnceWith(cls);
    expect(cache).toEqual({ 0: { ptr: 0 }, 8: { ptr: 8 } });
    expect(module.destroy).not.toHaveBeenCalled();
  });
});
