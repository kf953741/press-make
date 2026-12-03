import { describe, expect, it, vi } from "vitest";
import { createCheckpointRetryNotice } from "./retry-notice.js";

describe("checkpoint retry notice", () => {
  it("announces context and keeps it across elapsed time until an actual retry", () => {
    vi.useFakeTimers();
    try {
      const host = { textContent: "", setAttribute: vi.fn() };
      const notice = createCheckpointRetryNotice(host);
      notice.show({ reason: "第 3 道门漏过", keptProgress: "已通过 2/6 保留", retryAction: "按住左或右重试" });
      vi.advanceTimersByTime(8_000);
      expect(host.setAttribute).toHaveBeenCalledWith("role", "status");
      expect(host.textContent).toBe("第 3 道门漏过 · 已通过 2/6 保留 · 按住左或右重试");
      notice.retryStarted();
      expect(host.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates the text when the active input changes and full restart clears stale status", () => {
    const host = { textContent: "", setAttribute: vi.fn() };
    const notice = createCheckpointRetryNotice(host);
    notice.show({ reason: "Not enough charge", retryAction: "Press E", keptProgress: "  " });
    expect(host.textContent).toBe("Not enough charge · Press E");
    notice.show({ reason: "Not enough charge", retryAction: "Tap Recharge" });
    expect(host.textContent).toBe("Not enough charge · Tap Recharge");
    notice.reset();
    expect(host.textContent).toBe("");
  });
});
