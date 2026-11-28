import { describe, expect, it } from "vitest";
import {
  PreviewBridgeClient,
  clientPointToNormalizedStageCoords,
  shouldSubmitComposerKeydown,
} from "./bridge-client.js";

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
});
