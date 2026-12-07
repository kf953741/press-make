import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GODOT_WEB_TEMPLATE_FILES, type GodotEnvironmentStatus } from "@pressmake/engine-godot-4";
import { DesktopGodotService } from "./godot-service.js";

function makeGodotStatus(executablePath: string, overrides: Partial<GodotEnvironmentStatus> = {}): GodotEnvironmentStatus {
  return {
    available: true,
    found: true,
    executablePath,
    version: "4.4.1",
    problem: null,
    webTemplatesInstalled: true,
    selfContained: false,
    details: "ready",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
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
    const entered = deferred<void>();
    const probeImpl = vi
      .fn<(override?: string) => Promise<GodotEnvironmentStatus>>()
      .mockImplementationOnce(() => { entered.resolve(); return slowOld; })
      .mockResolvedValueOnce(makeGodotStatus("/opt/godot-new"));

    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), {
      probeCacheTtlMs: 60_000,
      probeImpl,
    });

    try {
      const stalePromise = service.probeStatus();
      await entered.promise;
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

  it("retries rejected probes and keeps the forced result when an older probe finishes later", async () => {
    const entered = deferred<void>();
    const slow = deferred<GodotEnvironmentStatus>();
    const probeImpl = vi.fn<typeof import("@pressmake/engine-godot-4").probeGodotEnvironment>()
      .mockRejectedValueOnce(new Error("probe failed"))
      .mockImplementationOnce(() => { entered.resolve(); return slow.promise; })
      .mockResolvedValueOnce(makeGodotStatus("forced"));
    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), { probeImpl });
    try {
      await expect(service.probeStatus()).rejects.toThrow("probe failed");
      const older = service.probeStatus();
      await entered.promise;
      await expect(service.probeStatus(undefined, { force: true })).resolves.toMatchObject({ executablePath: "forced" });
      slow.resolve(makeGodotStatus("older"));
      await older;
      await expect(service.probeStatus()).resolves.toMatchObject({ executablePath: "forced" });
      expect(probeImpl).toHaveBeenCalledTimes(3);
    } finally {
      slow.resolve(makeGodotStatus("older"));
      await service.dispose();
    }
  });

  it("invalidates before TTL when template files are removed or restored", async () => {
    const templatesFolder = path.join(root, "templates");
    const populate = async () => {
      await mkdir(templatesFolder, { recursive: true });
      await Promise.all(GODOT_WEB_TEMPLATE_FILES.map((name) => writeFile(path.join(templatesFolder, name), "fixture")));
    };
    await populate();
    const installed = makeGodotStatus("godot", { templatesFolder });
    const probeImpl = vi.fn()
      .mockResolvedValueOnce(installed)
      .mockResolvedValueOnce({ ...installed, available: false, webTemplatesInstalled: false })
      .mockResolvedValueOnce(installed);
    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), { probeImpl, now: () => 0 });
    try {
      await expect(service.probeStatus()).resolves.toMatchObject({ webTemplatesInstalled: true });
      await service.probeStatus();
      expect(probeImpl).toHaveBeenCalledTimes(1);
      await rm(templatesFolder, { recursive: true });
      await expect(service.probeStatus()).resolves.toMatchObject({ webTemplatesInstalled: false });
      await service.probeStatus();
      expect(probeImpl).toHaveBeenCalledTimes(2);
      await populate();
      await expect(service.probeStatus()).resolves.toMatchObject({ webTemplatesInstalled: true });
      expect(probeImpl).toHaveBeenCalledTimes(3);
    } finally {
      await service.dispose();
    }
  });

  it("aborts an outstanding probe at disposal and refuses later probes", async () => {
    const entered = deferred<AbortSignal>();
    const slow = deferred<GodotEnvironmentStatus>();
    const probeImpl = vi.fn((_executable?: string | null, signal?: AbortSignal) => {
      entered.resolve(signal!);
      return slow.promise;
    });
    const service = new DesktopGodotService(path.join(root, "engine-settings.json"), { probeImpl });
    const probe = service.probeStatus();
    const signal = await entered.promise;
    await service.dispose();
    expect(signal.aborted).toBe(true);
    slow.resolve(makeGodotStatus("godot"));
    await expect(probe).rejects.toThrow("Godot service is shutting down");
    await expect(service.probeStatus()).rejects.toThrow("Godot service is shutting down");
    expect(probeImpl).toHaveBeenCalledOnce();
  });
});
