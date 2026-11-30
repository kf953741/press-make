import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PromptQueueController,
  RetryAfterController,
  parseRetryAfterMs,
  type RetryAfterState,
} from "./prompt-queue.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("PromptQueueController", () => {
  it("enqueues prompts with attachments, selectedObject, and mode, retaining the head until start is confirmed", () => {
    const queue = new PromptQueueController({ now: () => 1_000 });
    const first = queue.enqueue({
      projectSessionId: "sess-a",
      prompt: "Make hero jump higher",
      mode: "execute",
      attachments: [
        { id: "att-1", name: "ref.png", mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
      ],
      selectedObject: { objectId: "hero-boat", kind: "player", label: "Boat", sceneId: "main" },
    });
    const second = queue.enqueue({
      projectSessionId: "sess-a",
      prompt: "Plan a boss wave",
      mode: "plan",
    });
    queue.enqueue({
      projectSessionId: "sess-b",
      prompt: "Other project task",
    });

    expect(queue.peek("sess-c")).toBeNull();

    // Reorder within sess-a
    expect(queue.moveUp(second.id)).toBe(true);
    expect(queue.list("sess-a").map((i) => i.id)).toEqual([second.id, first.id]);

    // Repeated dispatch checks leave the item visible until the host acknowledges start.
    const popped1 = queue.peek("sess-a");
    expect(popped1?.id).toBe(second.id);
    expect(popped1?.mode).toBe("plan");

    expect(queue.peek("sess-a")?.id).toBe(second.id);
    expect(queue.remove(second.id)).toBe(true);
    const popped2 = queue.peek("sess-a");
    expect(popped2?.id).toBe(first.id);
    expect(popped2?.selectedObject?.objectId).toBe("hero-boat");
    expect(popped2?.attachments).toHaveLength(1);

    expect(queue.remove(first.id)).toBe(true);

    // sess-b item remains untouched until explicitly drained or dropped
    expect(queue.size("sess-b")).toBe(1);
    expect(queue.dropOtherSessions("sess-a")).toBe(1);
    expect(queue.size()).toBe(0);
  });

  it("supports remove, reorder clamping, clear, and enforces per-session capacity", () => {
    const queue = new PromptQueueController({ maxItemsPerSession: 2 });
    const a = queue.enqueue({ projectSessionId: "s1", prompt: "one" });
    const b = queue.enqueue({ projectSessionId: "s1", prompt: "two" });
    expect(() => queue.enqueue({ projectSessionId: "s1", prompt: "three" })).toThrow(/limit/i);

    expect(queue.remove(a.id)).toBe(true);
    expect(queue.size("s1")).toBe(1);
    expect(queue.clear("s1")).toBe(1);
    expect(queue.remove(b.id)).toBe(false);
  });
});

describe("parseRetryAfterMs & RetryAfterController", () => {
  it("parses numeric seconds, HTTP-date, Headers, and error message formats", () => {
    const baseNow = Date.UTC(2026, 9, 21, 7, 27, 30); // 2026-10-21T07:27:30Z

    expect(parseRetryAfterMs("12", baseNow)).toBe(12_000);
    expect(parseRetryAfterMs(2.5, baseNow)).toBe(2_500);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT", baseNow)).toBe(30_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:20:00 GMT", baseNow)).toBe(0);

    const headers = new Headers({ "Retry-After": "45" });
    expect(parseRetryAfterMs(headers, baseNow)).toBe(45_000);
    expect(parseRetryAfterMs({ headers: { "RETRY-AFTER": "9" } }, baseNow)).toBe(9_000);

    expect(parseRetryAfterMs("HTTP 429 Too Many Requests. Retry-After: 18", baseNow)).toBe(18_000);
    expect(parseRetryAfterMs("Retry-After: 500 milliseconds", baseNow)).toBe(500);
    expect(parseRetryAfterMs("Retry-After: 1 millisecond", baseNow)).toBe(1);
    expect(parseRetryAfterMs("Retry-After: 250ms", baseNow)).toBe(250);
    expect(parseRetryAfterMs("500 milliseconds", baseNow)).toBe(500);
    expect(parseRetryAfterMs(new Headers({ "Retry-After": "500 milliseconds" }), baseNow)).toBe(500);
    expect(parseRetryAfterMs("Rate limited, please retry in 1500ms", baseNow)).toBe(1_500);
    expect(parseRetryAfterMs("Quota burst: try again in 2m", baseNow)).toBe(120_000);
    expect(parseRetryAfterMs("unrelated error text", baseNow)).toBeNull();
  });

  it("releases turn lease before waiting, ticks countdown, fires once, and supports cancellation", async () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    let leaseHeld = true;
    const ticks: RetryAfterState[] = [];
    const onReady = vi.fn();

    const ctrl = new RetryAfterController({
      tickIntervalMs: 500,
      maxAttempts: 2,
      now: () => nowMs,
      onTick: (s) => ticks.push(s),
    });

    const scheduled = ctrl.schedule({
      projectSessionId: "sess-1",
      delayMs: 1_500,
      attempt: 1,
      reason: "429 rate limit",
      releaseLease: () => {
        leaseHeld = false;
      },
      isTurnLeaseHeld: () => leaseHeld,
      onReady,
    });

    expect(scheduled).toBe(true);
    expect(leaseHeld).toBe(false);
    expect(ctrl.getState().holdsTurnLease).toBe(false);
    expect(ctrl.isWaiting()).toBe(true);

    nowMs += 500;
    await vi.advanceTimersByTimeAsync(500);
    expect(ctrl.getState().remainingMs).toBe(1_000);
    expect(onReady).not.toHaveBeenCalled();

    nowMs += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(ticks.every((t) => t.holdsTurnLease === false)).toBe(true);

    // Verify cancellation prevents retry firing
    const onCancelledReady = vi.fn();
    ctrl.schedule({
      projectSessionId: "sess-1",
      delayMs: 2_000,
      attempt: 2,
      onReady: onCancelledReady,
    });
    expect(ctrl.cancelIfSessionMismatch("sess-2")).toBe(true);
    nowMs += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onCancelledReady).not.toHaveBeenCalled();

    // Exceeding maxAttempts refuses to schedule
    expect(
      ctrl.schedule({
        projectSessionId: "sess-1",
        delayMs: 1_000,
        attempt: 3,
        onReady: vi.fn(),
      }),
    ).toBe(false);

    // Refuses to schedule if lease is still held
    expect(() =>
      ctrl.schedule({
        projectSessionId: "sess-1",
        delayMs: 1_000,
        attempt: 1,
        isTurnLeaseHeld: () => true,
        onReady: vi.fn(),
      }),
    ).toThrow(/lease/i);

    ctrl.dispose();
  });
});
