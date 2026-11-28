import { describe, expect, it, vi } from "vitest";
import {
  PreviewBridgeClient,
  clientPointToNormalizedStageCoords,
  shouldSubmitComposerKeydown,
} from "./bridge-client.js";
import { createGodotStatusRequestGate } from "./godot-status.js";
import { formatRollbackTiming, measureFirstInteractiveMs } from "./rollback-feedback.js";
import { SingleStageController } from "./stage-controller.js";
import type { PreviewSessionInfo, StageProjectionSnapshot } from "./types.js";

const preview: PreviewSessionInfo = {
  projectSessionId: "session",
  baseUrl: "http://127.0.0.1:45678",
  origin: "http://127.0.0.1:45678",
  revision: 1,
  isPrebuiltSample: false,
  artifactDigestHex: "digest",
  artifactDigestLabel: "digest-label",
  bridgeNonce: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
  frameAncestorsOrigin: "pressmake://workbench",
  seed: 42,
  sceneId: "cove-main",
};

it("ignores a late Godot probe or stale generation after applying the newer save", async () => {
  const request = createGodotStatusRequestGate();
  const apply = vi.fn();
  let resolveProbe!: (status: { generation: number; configuredPath: string }) => void;
  const probe = new Promise<{ generation: number; configuredPath: string }>((resolve) => {
    resolveProbe = resolve;
  });
  const previous = request(() => probe, apply);
  const latest = { generation: 2, configuredPath: "/new/godot" };
  expect(await request(async () => latest, apply)).toBe(latest);
  resolveProbe({ generation: 1, configuredPath: "/old/godot" });
  expect(await previous).toBeNull();
  expect(await request(async () => ({ generation: 1, configuredPath: "/old/godot" }), apply)).toBeNull();
  expect(apply.mock.calls).toEqual([[latest]]);
});

describe("@pressmake/workbench — DPI coordinate mapping, IME safety & MessageChannel bridge client", () => {
  it("maps CSS pointer coordinates consistently across 100%, 125%, and 150% DPI viewport rects", () => {
    const rects = [
      { label: "100%", left: 312, top: 74, width: 1024, height: 576 },
      { label: "125%", left: 249.6, top: 59.2, width: 819.2, height: 460.8 },
      { label: "150%", left: 208, top: 49.333, width: 682.667, height: 384 },
    ];
    for (const rect of rects) {
      const center = clientPointToNormalizedStageCoords(
        rect,
        rect.left + rect.width * 0.5,
        rect.top + rect.height * 0.72,
      );
      expect(center.inside).toBe(true);
      expect(center.normX).toBeCloseTo(0.5, 4);
      expect(center.normY).toBeCloseTo(0.72, 4);
    }

    const outside = clientPointToNormalizedStageCoords(
      { left: 100, top: 100, width: 400, height: 300 },
      50,
      450,
    );
    expect(outside.inside).toBe(false);
    expect(outside.normX).toBe(0);
    expect(outside.normY).toBe(1);

    const invalid = clientPointToNormalizedStageCoords(
      { left: 0, top: 0, width: 0, height: 300 },
      10,
      10,
    );
    expect(invalid.inside).toBe(false);
  });

  it("blocks premature Enter submit during CJK IME composition and Shift+Enter", () => {
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: true,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 229,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        imeComposingState: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: true,
        isComposing: false,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerKeydown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        imeComposingState: false,
      }),
    ).toBe(true);
  });

  it("completes MessageChannel handshake on exact nonce, supports tune/pick/restart/teardown, and degrades to legacy on mismatch", async () => {
    const validNonce = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    const expectedOrigin = "http://127.0.0.1:45678";
    const client = new PreviewBridgeClient();

    // Mock iframe contentWindow honoring exact nonce & origin
    const fakeIframeWindow = {
      postMessage(data: Record<string, unknown>, targetOrigin: string, transfer?: MessagePort[]) {
        if (targetOrigin !== expectedOrigin) return;
        if (data.type !== "pm:bridge:connect" || data.nonce !== validNonce || !transfer?.[0]) return;
        const port = transfer[0];
        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>;
          if (msg.type === "pm:bridge:tune") {
            port.postMessage({
              type: "pm:bridge:tuned",
              reqId: msg.reqId,
              appliedKeys: Object.keys((msg.patch as Record<string, unknown>) ?? {}),
              tuning: { turnRate: 4.2, boostMultiplier: 2.0 },
            });
          } else if (msg.type === "pm:bridge:pick") {
            port.postMessage({
              type: "pm:bridge:picked",
              reqId: msg.reqId,
              normX: msg.normX,
              normY: msg.normY,
              object: {
                objectId: "hero-sailboat",
                label: "主角帆船",
                kind: "player",
                screenBounds: { x: 0.46, y: 0.65, w: 0.08, h: 0.1 },
              },
            });
          } else if (msg.type === "pm:bridge:restart") {
            port.postMessage(
              msg.seed === -999
                ? { type: "pm:bridge:restarted", reqId: msg.reqId }
                : {
                    type: "pm:bridge:restarted",
                    reqId: msg.reqId,
                    seed: msg.seed ?? 42,
                    sceneId: "cove-main",
                    phase: "playing",
                    tick: 0,
                  },
            );
          } else if (msg.type === "pm:bridge:teardown") {
            port.postMessage({ type: "pm:bridge:torn_down", reqId: msg.reqId });
            port.close();
          }
        };
        port.start();
        port.postMessage({
          type: "pm:bridge:ready",
          protocolVersion: 1,
          nonce: validNonce,
          sceneId: "cove-main",
          seed: 42,
          phase: "menu",
          tuning: { turnRate: 3.1, boostMultiplier: 1.65 },
        });
      },
    } as unknown as Window;

    // 1. Wrong nonce MUST degrade cleanly to legacy without throwing
    const wrongRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: "wrong-nonce-1111111111111111",
      timeoutMs: 220,
      maxAttempts: 2,
    });
    expect(wrongRes.mode).toBe("legacy");
    expect(client.getMode()).toBe("legacy");

    // 2. Valid nonce connects cleanly & executes RPCs with strict response validation
    const okRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 600,
      maxAttempts: 3,
    });
    expect(okRes.mode).toBe("connected");
    expect(client.getMode()).toBe("connected");

    const tuned = await client.tune({ turnRate: 4.2, boostMultiplier: 2.0 });
    expect(tuned?.appliedKeys).toEqual(["turnRate", "boostMultiplier"]);

    const picked = await client.pick(0.5, 0.7);
    expect(picked?.objectId).toBe("hero-sailboat");

    expect(await client.restart(42, true)).toBe(true);
    // P1-5 regression: incomplete `restarted` reply missing seed/sceneId/phase/tick MUST return false!
    expect(await client.restart(-999, true)).toBe(false);

    // P1-1 regression: immediate teardown acknowledgement resolves well under the 350ms timeout!
    const tdStart = Date.now();
    await client.teardown();
    expect(Date.now() - tdStart).toBeLessThan(150);
    expect(client.getMode()).toBe("disconnected");

    // 3. P1-1 regression: a superseded/timed-out stale handshake MUST NOT disconnect a newer active connection!
    const slowSilentWindow = {
      postMessage() {
        // never responds (simulates slow legacy iframe)
      },
    } as unknown as Window;
    const staleAttempt = client.connect({
      targetWindow: slowSilentWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 260,
      maxAttempts: 2,
    });
    const freshRes = await client.connect({
      targetWindow: fakeIframeWindow,
      targetOrigin: expectedOrigin,
      nonce: validNonce,
      timeoutMs: 600,
      maxAttempts: 3,
    });
    const staleRes = await staleAttempt;
    expect(staleRes.mode).toBe("superseded");
    expect(freshRes.mode).toBe("connected");
    expect(client.getMode()).toBe("connected");
    const tunedAfterStaleTimeout = await client.tune({ turnRate: 4.0 });
    expect(tunedAfterStaleTimeout?.appliedKeys).toEqual(["turnRate"]);
    await client.teardown();
  });

  it("rejects invalid RPC inputs and malformed pick, tune, select, and restart replies", async () => {
    const client = new PreviewBridgeClient();
    const requests: Record<string, unknown>[] = [];
    let reply: Record<string, unknown> = {};
    const targetWindow = {
      postMessage(_: unknown, _origin: string, [port]: [MessagePort]) {
        port.onmessage = ({ data }) => {
          if (data.type === "pm:bridge:teardown") {
            port.postMessage({ type: "pm:bridge:torn_down", reqId: data.reqId });
            port.close();
            return;
          }
          requests.push(data);
          port.postMessage({ ...reply, reqId: data.reqId });
        };
        port.start();
        port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: preview.bridgeNonce });
      },
    } as unknown as Window;
    try {
      await expect(client.connect({
        targetWindow,
        targetOrigin: preview.origin,
        nonce: preview.bridgeNonce,
        tuningSpecs: [{
          key: "turnRate", label: "Turn", type: "number", category: "feel",
          min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1,
        }],
      })).resolves.toMatchObject({ mode: "connected" });

      expect(await client.pick(NaN, 0.7)).toBeNull();
      expect(await client.pick(0.5, 1.1)).toBeNull();
      expect(await client.tune({ turnRate: Infinity })).toBeNull();
      expect(await client.tune({ turnRate: 9 })).toBeNull();
      expect(await client.select(" ")).toBeNull();
      expect(await client.restart(NaN)).toBe(false);
      expect(await client.restart(42, "yes" as never)).toBe(false);
      expect(requests).toHaveLength(0);

      const hit = {
        objectId: "hero-sailboat", label: "Boat", kind: "player",
        screenBounds: { x: 0.46, y: 0.65, w: 0.08, h: 0.1 },
      };
      for (const normX of [NaN, Infinity, -0.1, 0.8]) {
        reply = { type: "pm:bridge:picked", normX, normY: 0.7, object: hit };
        expect(await client.pick(0.5, 0.7)).toBeNull();
      }
      reply = { type: "pm:bridge:picked", normX: 0.5, normY: 0.7, object: hit };
      expect(await client.pick(0.5, 0.7)).toEqual(hit);

      for (const tuning of [
        { turnRate: NaN }, { turnRate: Infinity }, { turnRate: 9 },
        { turnRate: 4.17 }, { turnRate: { value: 4.2 } }, [], new Map(), {},
      ]) {
        reply = { type: "pm:bridge:tuned", appliedKeys: ["turnRate"], tuning };
        expect(await client.tune({ turnRate: 4.2 })).toBeNull();
      }
      reply = { type: "pm:bridge:tuned", appliedKeys: ["turnRate"], tuning: { turnRate: 4.2 } };
      expect(await client.tune({ turnRate: 4.15 })).toEqual({
        appliedKeys: ["turnRate"], tuning: { turnRate: 4.2 },
      });

      reply = { type: "pm:bridge:selected", selectedObjectId: "" };
      expect(await client.select(hit.objectId)).toBeNull();
      reply = { type: "pm:bridge:selected", selectedObjectId: "other" };
      expect(await client.select(hit.objectId)).toBeNull();
      reply = { type: "pm:bridge:selected", selectedObjectId: hit.objectId };
      expect(await client.select(hit.objectId)).toBe(hit.objectId);

      const restarted = { type: "pm:bridge:restarted", seed: 42, sceneId: "cove-main", phase: "playing", tick: 0 };
      for (const overrides of [
        { phase: "" }, { phase: "unknown" }, { tick: -1 }, { tick: 0.5 }, { tick: Infinity }, { seed: 43 },
      ]) {
        reply = { ...restarted, ...overrides };
        expect(await client.restart(42)).toBe(false);
      }
      reply = restarted;
      expect(await client.restart(42)).toBe(true);
    } finally {
      await client.teardown();
    }
  });
});

describe("@pressmake/workbench preview mount and rollback", () => {
  it("rechecks the stage after asynchronous freeze capture before navigating or committing B", async () => {
    const stage = new SingleStageController();
    const iframe = Object.assign(new EventTarget(), { src: "about:blank" });
    let finishCapture!: (dataUrl: string) => void;
    const capture = new Promise<string>((resolve) => { finishCapture = resolve; });
    const visible = vi.fn(() => true);
    const mount = stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview,
      canMount: visible,
      captureFreezeFrame: true,
      captureRect: () => capture,
      onFreezeFrame: vi.fn(),
      abState: {
        active: true, showing: "B", revA: 1, revB: 2, seed: 42,
        sceneId: "cove-main", displayedConfigValues: { turnRate: 4.2 },
      },
    });
    visible.mockReturnValue(false);
    finishCapture("data:image/png;base64,AA==");
    await expect(mount).resolves.toMatchObject({ mounted: false });
    expect(iframe.src).toBe("about:blank");
    expect(stage.getCurrentPreview()).toBeNull();
    expect(stage.getAbState()).toBeNull();
  });

  it("unloads an in-flight target when its Game tab is hidden during navigation", async () => {
    const stage = new SingleStageController();
    const controller = new AbortController();
    let onNavigate!: () => void;
    const navigated = new Promise<void>((resolve) => { onNavigate = resolve; });
    let src = "about:blank";
    const iframe = Object.defineProperty(new EventTarget(), "src", {
      get: () => src,
      set: (url: string) => {
        src = url;
        if (src !== "about:blank") onNavigate();
      },
    });
    const mounted = stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview,
      enableBridge: false,
      signal: controller.signal,
    });
    await navigated;
    controller.abort();
    expect(src).toBe("about:blank");
    await expect(mounted).resolves.toMatchObject({ mounted: false });
    iframe.dispatchEvent(new Event("load"));
    expect(stage.getCurrentPreview()).toBeNull();
  });

  it("reports first-frame timing only after a live projection with visible objects", async () => {
    vi.useFakeTimers();
    const hostTiming = { sqlCommitMs: 8, totalMs: 20 };
    const projection: StageProjectionSnapshot = {
      sceneId: preview.sceneId,
      seed: preview.seed,
      phase: "menu", tick: 0, score: 0, ringsPassed: 0, totalRings: 4,
      hull: 3, maxHull: 3, boostCharge: 1, selectedObjectId: null,
      viewport: { cssWidth: 800, cssHeight: 450, dpr: 2 },
      objects: [],
    };
    try {
      const zeroProjection = measureFirstInteractiveMs(async () => preview, () => projection);
      await vi.advanceTimersByTimeAsync(800);
      const timeoutMs = await zeroProjection;
      expect(timeoutMs).toBeNull();
      expect(formatRollbackTiming(hostTiming, timeoutMs)).toBe(
        "SQL 8ms · 宿主回退总计 20ms（未收到实时投影，未确认首帧可操作）",
      );
      expect(await measureFirstInteractiveMs(async () => preview, () => undefined)).toBeNull();

      const readProjection = vi.fn(() => projection);
      const pending = measureFirstInteractiveMs(async () => preview, readProjection);
      await vi.advanceTimersByTimeAsync(40);
      readProjection.mockReturnValue({
        ...projection,
        objects: [{ objectId: "boat", label: "Boat", kind: "player", screenBounds: { x: 0.4, y: 0.5, w: 0.1, h: 0.1 } }],
      });
      await vi.advanceTimersByTimeAsync(40);
      expect(formatRollbackTiming(hostTiming, await pending)).toMatch(/首帧可操作 \d+ms$/);
    } finally {
      vi.useRealTimers();
    }
  });
});
