import { describe, expect, it, vi } from "vitest";
import { BackgroundMediaJobManager, mediaJobKey } from "./media-background-jobs.js";

type TestOutcome =
  | { outcome: "completed"; value: string }
  | { outcome: "pending"; jobId: string; provider: string; model: string; providerJobId?: string; progressPct?: number; elapsedMs: number }
  | { outcome: "failed"; errorMessage: string };

describe("BackgroundMediaJobManager", () => {
  it("settles every queued waiter on shutdown and shares the account limit across media kinds", async () => {
    const manager = new BackgroundMediaJobManager({ maxPerAccountConcurrent: 1 });
    let started!: () => void;
    const startedWork = new Promise<void>((resolve) => { started = resolve; });
    const makePending = (snap: import("./media-background-jobs.js").BackgroundMediaJobSnapshot): TestOutcome => ({ outcome: "pending", ...snap });
    const first = manager.runOrAttach<TestOutcome>({
      key: "first", projectId: "shutdown", kind: "image", operationId: "first", provider: "same", model: "img",
      start: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        started();
      }),
      makePending,
    });
    await startedWork;
    const dispatchQueued = vi.fn(async () => ({ outcome: "completed", value: "unexpected" }) as const);
    const second = manager.runOrAttach<TestOutcome>({
      key: "second", projectId: "shutdown", kind: "speech", operationId: "second", provider: "same", model: "tts",
      start: dispatchQueued, makePending,
    });
    const waits = Promise.allSettled([first, second]);
    await Promise.resolve();
    expect(dispatchQueued).not.toHaveBeenCalled();
    const shutdown = manager.disposeAll();
    expect(manager.disposeAll()).toBe(shutdown);
    await shutdown;
    expect(await waits).toEqual([
      { status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) },
      { status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) },
    ]);
    expect(dispatchQueued).not.toHaveBeenCalled();
  });

  it("redacts provider identifiers from detached progress and notices and rejects invalid timer budgets", async () => {
    const manager = new BackgroundMediaJobManager();
    const ready = vi.fn();
    manager.subscribe(ready);
    try {
      const params = {
        key: "notice", projectId: "notice-project", kind: "model3d" as const, operationId: "notice",
        provider: "models", model: "textured", providerJobId: "https://example.test/signed?private=fixture-signature",
        start: async () => ({ outcome: "failed" as const, errorMessage: "Cannot read https://example.test/signed?private=fixture-signature" }),
        makePending: (snap: import("./media-background-jobs.js").BackgroundMediaJobSnapshot): TestOutcome => ({ outcome: "pending", ...snap }),
      };
      await expect(manager.runOrAttach<TestOutcome>({ ...params, waitBudgetMs: Infinity })).rejects.toThrow(/wait budget/);
      expect(manager.size).toBe(0);
      const accepted = await manager.runOrAttach<TestOutcome>({ ...params, waitBudgetMs: 0 });
      expect(accepted).not.toHaveProperty("providerJobId");
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      expect(JSON.stringify(ready.mock.calls)).not.toContain("fixture-signature");
    } finally {
      await manager.disposeAll();
    }
  });

  it("returns completed immediately when a fast job finishes within waitBudgetMs", async () => {
    const manager = new BackgroundMediaJobManager();
    try {
      const start = vi.fn(async () => ({ outcome: "completed" as const, value: "fast-glb" }));
      const key = mediaJobKey("proj-1", "model3d", "op-fast");
      const res = await manager.runOrAttach<TestOutcome>({
        key,
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-fast",
        provider: "voxa3d",
        model: "textured",
        waitBudgetMs: 1_000,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      expect(res).toEqual({ outcome: "completed", value: "fast-glb" });
      expect(start).toHaveBeenCalledTimes(1);
      expect(manager.size).toBe(0);
    } finally {
      await manager.disposeAll();
    }
  });

  it("returns pending with progressPct for async-progress providers without aborting the detached job, then attaches cleanly", async () => {
    const manager = new BackgroundMediaJobManager();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let bgAborted = false;
    const start = vi.fn(async ({ signal, update }: { signal: AbortSignal; update: (p: { providerJobId?: string; progressPct?: number }) => void }) => {
      signal.addEventListener("abort", () => {
        bgAborted = true;
      });
      update({ providerJobId: "remote-task-42", progressPct: 45 });
      await gate;
      return { outcome: "completed" as const, value: "textured-glb" };
    });

    try {
      const key = mediaJobKey("proj-1", "model3d", "op-async");
      const first = await manager.runOrAttach<TestOutcome>({
        key,
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-async",
        provider: "voxa3d",
        model: "textured",
        waitBudgetMs: 40,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });

      expect(first).toMatchObject({
        outcome: "pending",
        provider: "voxa3d",
        model: "textured",
        providerJobId: "remote-task-42",
        progressPct: 45,
      });
      if (first.outcome === "pending") {
        expect(first.elapsedMs).toBeGreaterThanOrEqual(20);
      }
      expect(bgAborted).toBe(false);
      expect(manager.has(key)).toBe(true);

      // Re-attaching while still running deduplicates without re-invoking start
      setTimeout(() => release(), 25);
      const second = await manager.attachIfActive<TestOutcome>(key, {
        waitBudgetMs: 1_000,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      expect(second).toEqual({ found: true, result: { outcome: "completed", value: "textured-glb" } });
      expect(start).toHaveBeenCalledTimes(1);
      expect(manager.size).toBe(0);
    } finally {
      release();
      await manager.disposeAll();
    }
  });

  it("supports provider-agnostic synchronous blocking generators with zero progress updates or remote IDs", async () => {
    const manager = new BackgroundMediaJobManager();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = vi.fn(async () => {
      // Simulates a black-box synchronous HTTP/local inference call that never reports progress or task IDs
      await gate;
      return { outcome: "completed" as const, value: "blocking-http-glb" };
    });

    try {
      const key = mediaJobKey("proj-1", "model3d", "op-sync-blackbox");
      const first = await manager.runOrAttach<TestOutcome>({
        key,
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-sync-blackbox",
        provider: "future-sync-3d",
        model: "v1",
        waitBudgetMs: 35,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      expect(first).toMatchObject({
        outcome: "pending",
        jobId: key,
        provider: "future-sync-3d",
        model: "v1",
      });
      if (first.outcome === "pending") {
        expect(first.providerJobId).toBeUndefined();
        expect(first.progressPct).toBeUndefined();
        expect(first.elapsedMs).toBeGreaterThanOrEqual(15);
      }

      // Calling runOrAttach again with the same key attaches to the live blocking promise
      setTimeout(() => release(), 20);
      const second = await manager.runOrAttach<TestOutcome>({
        key,
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-sync-blackbox",
        provider: "future-sync-3d",
        model: "v1",
        waitBudgetMs: 1_000,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      expect(second).toEqual({ outcome: "completed", value: "blocking-http-glb" });
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await manager.disposeAll();
    }
  });

  it("respects caller waitSignal abort without killing detached work, and aborts all active jobs cleanly on disposeAll", async () => {
    const manager = new BackgroundMediaJobManager();
    let bgSignal!: AbortSignal;
    const start = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<TestOutcome>((_resolve, reject) => {
          bgSignal = signal;
          signal.addEventListener("abort", () => reject(new Error("disposed")), { once: true });
        }),
    );

    const key = mediaJobKey("proj-1", "model3d", "op-abort");
    const callerAbort = new AbortController();
    setTimeout(() => callerAbort.abort(new Error("caller-cancelled")), 25);

    await expect(
      manager.runOrAttach<TestOutcome>({
        key,
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-abort",
        provider: "voxa3d",
        model: "textured",
        waitBudgetMs: 2_000,
        waitSignal: callerAbort.signal,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      }),
    ).rejects.toThrow("caller-cancelled");

    // Detached job survives caller wait abort until manager.disposeAll()
    expect(bgSignal.aborted).toBe(false);
    expect(manager.has(key)).toBe(true);

    await manager.disposeAll();
    expect(bgSignal.aborted).toBe(true);
    expect(manager.size).toBe(0);
  });

  it("never starts work when waitSignal is already aborted before runOrAttach", async () => {
    const manager = new BackgroundMediaJobManager();
    const start = vi.fn(async () => ({ outcome: "completed" as const, value: "should-not-run" }));
    const aborted = new AbortController();
    aborted.abort(new Error("already-aborted"));
    try {
      await expect(
        manager.runOrAttach<TestOutcome>({
          key: "job-aborted-preflight",
          projectId: "proj-1",
          kind: "image",
          operationId: "op-aborted",
          provider: "openai",
          model: "gpt-image-1",
          waitBudgetMs: 0,
          waitSignal: aborted.signal,
          start,
          makePending: (snap) => ({ outcome: "pending", ...snap }),
        }),
      ).rejects.toThrow("already-aborted");
      expect(start).not.toHaveBeenCalled();
      expect(manager.size).toBe(0);
    } finally {
      await manager.disposeAll();
    }
  });

  it("returns immediately on waitBudgetMs: 0 even if start runs synchronous CPU work", async () => {
    const manager = new BackgroundMediaJobManager();
    let release!: () => void;
    const doneGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = vi.fn(async () => {
      // Simulate synchronous blocking work inside start()
      const end = Date.now() + 55;
      while (Date.now() < end) {
        // spin
      }
      await doneGate;
      return { outcome: "completed" as const, value: "cpu-heavy" };
    });
    try {
      const t0 = Date.now();
      const res = await manager.runOrAttach<TestOutcome>({
        key: "job-zero-wait-cpu",
        projectId: "proj-1",
        kind: "model3d",
        operationId: "op-zero-wait",
        provider: "voxa3d",
        model: "textured",
        waitBudgetMs: 0,
        start,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      const elapsed = Date.now() - t0;
      expect(res).toMatchObject({ outcome: "pending", jobId: "job-zero-wait-cpu" });
      expect(elapsed).toBeLessThan(35);
      release();
      const collected = await manager.attachIfActive<TestOutcome>("job-zero-wait-cpu", {
        waitBudgetMs: 2_000,
        makePending: (snap) => ({ outcome: "pending", ...snap }),
      });
      expect(collected).toEqual({ found: true, result: { outcome: "completed", value: "cpu-heavy" } });
    } finally {
      release();
      await manager.disposeAll();
    }
  });

  it("enforces bounded per-account and global concurrency limits and delivers scoped ready notices without duplicates", async () => {
    const manager = new BackgroundMediaJobManager({ maxGlobalConcurrent: 3, maxPerAccountConcurrent: 2 });
    const receivedNotices: Array<{ jobId: string; projectId: string; outcome: string }> = [];
    const unsub = manager.subscribe((notice) => {
      receivedNotices.push({ jobId: notice.jobId, projectId: notice.projectId, outcome: notice.outcome });
    });
    let active = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];
    try {
      for (let i = 0; i < 4; i++) {
        const res = await manager.runOrAttach<TestOutcome>({
          key: `job-conc-${i}`,
          projectId: "proj-c",
          kind: "image",
          operationId: `op-conc-${i}`,
          provider: "openai",
          providerAccountId: "acct-shared",
          model: "gpt-image-1",
          outputPath: `assets/img-${i}.png`,
          noticeScope: i < 2 ? "turn-A" : "turn-B",
          waitBudgetMs: 0,
          start: async () => {
            active += 1;
            peakActive = Math.max(peakActive, active);
            await new Promise<void>((resolve) => resolvers.push(resolve));
            active -= 1;
            return { outcome: "completed" as const, value: `v-${i}` };
          },
          makePending: (snap) => ({ outcome: "pending", ...snap }),
        });
        expect(res.outcome).toBe("pending");
      }

      // Allow macrotask kick-off to acquire slots
      await new Promise((r) => setTimeout(r, 25));
      expect(active).toBe(2);
      expect(peakActive).toBe(2);

      // Release all queued jobs as they become active
      while (manager.size > 0) {
        const next = resolvers.shift();
        if (next) next();
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(peakActive).toBeLessThanOrEqual(2);
      expect(receivedNotices).toHaveLength(4);

      // Scope A drains only turn-A's 2 notices, and draining again returns empty
      const drainedA = manager.drainNotices({ projectId: "proj-c", noticeScope: "turn-A" });
      expect(drainedA.map((n) => n.jobId).sort()).toEqual(["job-conc-0", "job-conc-1"]);
      expect(manager.drainNotices({ projectId: "proj-c", noticeScope: "turn-A" })).toEqual([]);

      // Acknowledge job-conc-2 before draining turn-B
      manager.acknowledgeNotice("proj-c", "job-conc-2");
      const drainedB = manager.drainNotices({ projectId: "proj-c", noticeScope: "turn-B" });
      expect(drainedB.map((n) => n.jobId)).toEqual(["job-conc-3"]);
    } finally {
      unsub();
      for (const resolve of resolvers.splice(0)) resolve();
      await manager.disposeAll();
    }
  });

  it("propagates completed outcome mediaType onto MediaJobReadyNotice even when custom classifyOutcome omits it", async () => {
    const manager = new BackgroundMediaJobManager();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      type Mp3Outcome =
        | { outcome: "completed"; mediaType: string }
        | ({ outcome: "pending" } & import("./media-background-jobs.js").BackgroundMediaJobSnapshot);
      const pending = await manager.runOrAttach<Mp3Outcome>({
        key: "job-mp3-notice",
        projectId: "proj-mp3",
        kind: "sfx",
        operationId: "op-mp3-1",
        provider: "elevenlabs",
        model: "sound_generation",
        outputPath: "assets/audio/boost.wav",
        waitBudgetMs: 0,
        start: async () => {
          await gate;
          return { outcome: "completed", mediaType: "audio/mpeg" };
        },
        makePending: (snap) => ({ outcome: "pending", ...snap }),
        classifyOutcome: (res) => (res.outcome === "completed" ? { outcome: "completed" } : null),
      });
      expect(pending.outcome).toBe("pending");
      finish();
      await new Promise((r) => setTimeout(r, 25));
      const notices = manager.drainNotices({ projectId: "proj-mp3" });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        operationId: "op-mp3-1",
        outputPath: "assets/audio/boost.wav",
        mediaType: "audio/mpeg",
        outcome: "completed",
      });
    } finally {
      finish();
      await manager.disposeAll();
    }
  });
});
