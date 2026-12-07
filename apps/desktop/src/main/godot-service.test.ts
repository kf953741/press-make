import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GodotEnvironmentStatus } from "@pressmake/engine-godot-4";
import { DesktopGodotService } from "./godot-service.js";

function makeGodotStatus(executablePath: string, overrides: Partial<GodotEnvironmentStatus> = {}): GodotEnvironmentStatus {
  return {
    available: true,
    found: true,
    executablePath,
    version: "4.4.1",
    problem: null,
    webTemplatesInstalled: true,
    templatesFolder: "/tmp/godot-templates",
    selfContained: false,
    details: "ready",
    ...overrides,
  };
}

describe("DesktopGodotService — probe TTL cache, in-flight coalescing, & invalidation", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-service-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("caches probeStatus within TTL, coalesces concurrent in-flight probes, refreshes after TTL or force, and invalidates on saveGodotPath", async () => {
    let clock = 10_000;
    let resolveFirst!: (status: GodotEnvironmentStatus) => void;
    const firstProbe = new Promise<GodotEnvironmentStatus>((resolve) => {
      resolveFirst = resolve;
    });
    const probeImpl = vi
      .fn<() => Promise<GodotEnvironmentStatus>>()
      .mockReturnValueOnce(firstProbe)
      .mockResolvedValueOnce(makeGodotStatus("/opt/godot-forced"))
      .mockResolvedValueOnce(makeGodotStatus("/opt/godot-expired"))
      .mockResolvedValueOnce(makeGodotStatus("/opt/godot-saved"));

    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), {
      probeCacheTtlMs: 60_000,
      now: () => clock,
      probeImpl,
    });

    try {
      // 1. Two concurrent callers coalesce onto a single in-flight probe.
      const p1 = service.probeStatus();
      const p2 = service.probeStatus();
      resolveFirst(makeGodotStatus("/opt/godot-initial"));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.executablePath).toBe("/opt/godot-initial");
      expect(r2.executablePath).toBe("/opt/godot-initial");
      expect(probeImpl).toHaveBeenCalledTimes(1);

      // 2. Subsequent call within 60s TTL hits cache without re-spawning Godot.
      clock += 30_000;
      const r3 = await service.probeStatus();
      expect(r3.executablePath).toBe("/opt/godot-initial");
      expect(probeImpl).toHaveBeenCalledTimes(1);

      // 3. force: true bypasses cache and updates cached entry.
      const rForced = await service.probeStatus(undefined, { force: true });
      expect(rForced.executablePath).toBe("/opt/godot-forced");
      expect(probeImpl).toHaveBeenCalledTimes(2);

      // 4. Advancing past 60s TTL triggers a fresh probe.
      clock += 61_000;
      const rExpired = await service.probeStatus();
      expect(rExpired.executablePath).toBe("/opt/godot-expired");
      expect(probeImpl).toHaveBeenCalledTimes(3);

      // 5. saveGodotPath invalidates cache immediately.
      await service.saveGodotPath("/opt/godot-saved");
      const rSaved = await service.probeStatus();
      expect(rSaved.executablePath).toBe("/opt/godot-saved");
      expect(rSaved.configuredPath).toBe("/opt/godot-saved");
      expect(probeImpl).toHaveBeenCalledTimes(4);
    } finally {
      await service.dispose();
    }
  });

  it("prevents a slow pre-save in-flight probe from poisoning the cache after saveGodotPath", async () => {
    let resolveSlowOld!: (status: GodotEnvironmentStatus) => void;
    const slowOld = new Promise<GodotEnvironmentStatus>((resolve) => {
      resolveSlowOld = resolve;
    });
    const probeImpl = vi
      .fn<(override?: string) => Promise<GodotEnvironmentStatus>>()
      .mockReturnValueOnce(slowOld)
      .mockResolvedValueOnce(makeGodotStatus("/opt/godot-new"));

    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), {
      probeCacheTtlMs: 60_000,
      probeImpl,
    });

    try {
      const stalePromise = service.probeStatus();
      await Promise.resolve();
      await service.saveGodotPath("/opt/godot-new");
      resolveSlowOld(makeGodotStatus("/opt/godot-old"));
      await stalePromise;

      const fresh = await service.probeStatus();
      expect(fresh.executablePath).toBe("/opt/godot-new");
      expect(probeImpl).toHaveBeenCalledTimes(2);
    } finally {
      await service.dispose();
    }
  });
});
