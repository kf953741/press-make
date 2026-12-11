import { createContext, runInContext } from "node:vm";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  MOBILE_LANDSCAPE_VIEWPORT_PRESET,
  PlaytestEvidenceSchema,
  evaluatePromotionGate,
  sceneAuditMatchesFrame,
  summarizeSceneAudits,
  type GameSnapshot,
  type PlaytestProfile,
} from "@pressmake/protocol";
import { PLAY_SESSION_VIEWPORTS } from "./play-session.js";
import {
  replayControlDuration,
  replayExperience,
  runMobileGestureProbe,
  type ExtendedExperienceProbe,
} from "./experience-replay.js";
import {
  UI_LAYOUT_AUDIT_DEFAULTS,
  buildInPageUiLayoutAuditScript,
  evaluateUiLayoutAudit,
  type SafeAreaInsets,
} from "./ui-layout-audit.js";
import {
  evaluateDesktopRoundTimer,
  evaluateFighterHudResponse,
  evaluateFirstActionHintOverlap,
  evaluateGameControlEmojis,
  evaluateGenericPrimaryChrome,
  evaluateHumanoidActionRig,
  evaluateInGameSaasCardSlop,
  evaluateMobilePortraitFighterHeight,
  evaluateTitleFighterOcclusion,
  evaluateUiCraftAudit,
} from "./ui-craft-audit.js";
import { assessVisualCraft, evaluateDeliverableQuality, type ViewportQuality } from "./quality-gate.js";

const DIGEST = "b".repeat(64);

function encodePng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelAt(x, y);
      const p = rowOff + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function runMockDom(opts: {
  width: number;
  height: number;
  elements: Array<{
    tagName: string;
    id?: string;
    className?: string;
    text?: string;
    rect: { left: number; top: number; width: number; height: number };
    attrs?: Record<string, string>;
    style?: Record<string, string>;
  }>;
  injectedSafeAreaInsets?: SafeAreaInsets;
  runtimeUiLayout?: readonly Record<string, unknown>[];
}) {
  const nodes = opts.elements.map((spec, idx) => {
    const right = spec.rect.left + spec.rect.width;
    const bottom = spec.rect.top + spec.rect.height;
    return {
      tagName: spec.tagName,
      id: spec.id ?? "",
      className: spec.className ?? "",
      hidden: false,
      inert: false,
      parentElement: null,
      children: [],
      childNodes: spec.text ? [{ nodeType: 3, textContent: spec.text }] : [],
      textContent: spec.text ?? "",
      clientWidth: spec.rect.width,
      scrollWidth: spec.rect.width,
      clientHeight: spec.rect.height,
      scrollHeight: spec.rect.height,
      getBoundingClientRect: () => ({ ...spec.rect, right, bottom }),
      hasAttribute: (n: string) => Boolean(spec.attrs && n in spec.attrs),
      getAttribute: (n: string) => spec.attrs?.[n] ?? null,
      closest: () => null,
      contains: function (other: unknown) { return other === this; },
      _style: {
        display: "block",
        visibility: "visible",
        opacity: "1",
        overflowX: "visible",
        overflowY: "visible",
        textOverflow: "clip",
        touchAction: "auto",
        pointerEvents: "auto",
        backgroundColor: "rgba(20, 28, 44, 0.9)",
        backgroundImage: "none",
        borderTopWidth: "0px",
        borderRightWidth: "0px",
        borderBottomWidth: "0px",
        borderLeftWidth: "0px",
        ...(spec.style ?? {}),
      },
      _order: idx,
    };
  });

  const ctxObj: Record<string, unknown> = {
    innerWidth: opts.width,
    innerHeight: opts.height,
    visualViewport: { width: opts.width, height: opts.height, offsetLeft: 0, offsetTop: 0, scale: 1 },
    document: {
      documentElement: {
        tagName: "HTML",
        clientWidth: opts.width,
        clientHeight: opts.height,
        scrollWidth: opts.width,
        getAttribute: () => null,
        hasAttribute: () => false,
      },
      body: { scrollWidth: opts.width },
      fonts: { status: "loaded" },
      querySelectorAll: (sel: string) => (sel.includes("meta") ? [] : nodes),
      elementsFromPoint: (px: number, py: number) =>
        nodes.filter((n) => {
          const r = n.getBoundingClientRect();
          return px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
        }),
    },
    getComputedStyle: (el: (typeof nodes)[number]) => el._style,
    ...(opts.runtimeUiLayout ? { __PRESSMAKE_UI_LAYOUT__: opts.runtimeUiLayout } : {}),
  };
  ctxObj.globalThis = ctxObj;
  return runInContext(buildInPageUiLayoutAuditScript(opts.injectedSafeAreaInsets), createContext(ctxObj));
}

describe("Playtest Mobile Ergonomics Bug Fixes, Landscape Mobile & 5 Craft Redlines", () => {
  it("reproduces & fixes Bug 1: Canvas + Restart-only button NEVER earns touchErgonomics='passed'", () => {
    const raw = runMockDom({
      width: 390,
      height: 844,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      elements: [
        {
          tagName: "BUTTON",
          id: "btn-hud-restart",
          text: "重开",
          attrs: { "data-pm-control": "hud-restart" },
          rect: { left: 314, top: 58, width: 64, height: 44 },
        },
      ],
    });
    const report = evaluateUiLayoutAudit(raw, {
      viewport: "mobile",
      phase: "playing",
      tick: 30,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
    });
    expect(report?.dimensions?.touchErgonomics).toBe("unverified");
    expect(report?.dimensions?.touchErgonomics).not.toBe("passed");
  });

  it("reproduces & fixes Bug 2: 390x844 portrait with 8 gameplay buttons or dual persistent pads FAILS explicitly", () => {
    const eightButtons = Array.from({ length: 8 }, (_, i) => ({
      tagName: "BUTTON",
      id: `touch-btn-${i}`,
      text: `A${i}`,
      attrs: { "data-pm-control": `action-${i}` },
      rect: {
        left: i < 4 ? 16 + (i % 2) * 58 : 260 + (i % 2) * 58,
        top: 660 + Math.floor((i % 4) / 2) * 58,
        width: 48,
        height: 48,
      },
      style: { touchAction: "none" },
    }));
    const raw = runMockDom({
      width: 390,
      height: 844,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      elements: eightButtons,
    });
    const report = evaluateUiLayoutAudit(raw, {
      viewport: "mobile",
      phase: "playing",
      tick: 45,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
    });
    expect(report?.passed).toBe(false);
    expect(report?.dimensions?.touchErgonomics).toBe("failed");
    const codes = (report?.findings ?? []).map((f) => f.code);
    expect(codes).toContain("MOBILE_BUTTON_CAP_EXCEEDED");
    expect(codes).toContain("MOBILE_DUAL_PADS_IN_PORTRAIT");
    expect(report?.findings?.find((f) => f.code === "MOBILE_BUTTON_CAP_EXCEEDED")?.severity).toBe("blocking");

    // Legacy untagged templates (5 buttons or 2+2 portrait dual pads) warn without breaking backward compatibility
    const fiveLegacyButtons = Array.from({ length: 5 }, (_, i) => ({
      tagName: "BUTTON",
      id: `legacy-btn-${i}`,
      text: `B${i}`,
      attrs: { "data-pm-control": `legacy-${i}` },
      rect: { left: 16 + i * 58, top: 720, width: 48, height: 48 },
      style: { touchAction: "none" },
    }));
    const legacyFiveReport = evaluateUiLayoutAudit(
      runMockDom({
        width: 390,
        height: 844,
        injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
        elements: fiveLegacyButtons,
      }),
      {
        viewport: "mobile",
        phase: "playing",
        tick: 45,
        artifactDigestHex: DIGEST,
        injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      },
    );
    expect(legacyFiveReport?.passed).toBe(true);
    expect(legacyFiveReport?.findings).toContainEqual(
      expect.objectContaining({ code: "MOBILE_BUTTON_CAP_EXCEEDED", severity: "warning" }),
    );

    const legacyDualPadElements = [
      { tagName: "BUTTON", id: "left-a", text: "L1", attrs: { "data-pm-control": "left-a" }, rect: { left: 16, top: 710, width: 48, height: 48 }, style: { touchAction: "none" } },
      { tagName: "BUTTON", id: "left-b", text: "L2", attrs: { "data-pm-control": "left-b" }, rect: { left: 74, top: 710, width: 48, height: 48 }, style: { touchAction: "none" } },
      { tagName: "BUTTON", id: "right-a", text: "R1", attrs: { "data-pm-control": "right-a" }, rect: { left: 264, top: 710, width: 48, height: 48 }, style: { touchAction: "none" } },
      { tagName: "BUTTON", id: "right-b", text: "R2", attrs: { "data-pm-control": "right-b" }, rect: { left: 322, top: 710, width: 48, height: 48 }, style: { touchAction: "none" } },
    ];
    const legacyDualRaw = runMockDom({
      width: 390,
      height: 844,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      elements: legacyDualPadElements,
    });
    const legacyDualReport = evaluateUiLayoutAudit(legacyDualRaw, {
      viewport: "mobile",
      phase: "playing",
      tick: 45,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
    });
    expect(legacyDualReport?.passed).toBe(true);
    expect(legacyDualReport?.findings).toContainEqual(
      expect.objectContaining({ code: "MOBILE_DUAL_PADS_IN_PORTRAIT", severity: "warning" }),
    );

    // Modern/opted-in profiles (`mobileControlProfile` or `uiCraftProfile`) strictly BLOCK portrait dual pads and button caps!
    for (const optIn of [
      { mobileControlProfile: { paradigm: "one-thumb-gesture" as const, isFighting: true } },
      { uiCraftProfile: "fighting-ui-v1" as const },
    ]) {
      const strictReport = evaluateUiLayoutAudit(legacyDualRaw, {
        viewport: "mobile",
        phase: "playing",
        tick: 45,
        artifactDigestHex: DIGEST,
        injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
        ...optIn,
      });
      expect(strictReport?.passed).toBe(false);
      expect(strictReport?.dimensions?.touchErgonomics).toBe("failed");
      expect(strictReport?.findings).toContainEqual(
        expect.objectContaining({ code: "MOBILE_DUAL_PADS_IN_PORTRAIT", severity: "blocking" }),
      );
      expect(strictReport?.findings).toContainEqual(
        expect.objectContaining({ code: "MOBILE_BUTTON_CAP_EXCEEDED", severity: "blocking" }),
      );
    }
  });

  it("passes 390x844 portrait with 0 buttons + valid declared one-thumb-gesture zone + real touch probe verification", () => {
    const raw = runMockDom({
      width: 390,
      height: 844,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      elements: [
        {
          tagName: "DIV",
          id: "combat-hud",
          text: "ROUND 1 59",
          attrs: { "data-pm-hud": "combat-hud" },
          rect: { left: 20, top: 56, width: 350, height: 34 },
        },
      ],
      runtimeUiLayout: [
        {
          id: "one-thumb-gesture-surface",
          kind: "gesture-zone",
          paradigm: "one-thumb-gesture",
          actionIds: ["light-attack", "guard", "dash-heavy", "evade"],
          rectCss: [24, 520, 342, 260],
          visible: true,
        },
      ],
    });

    // Without real touch probe verification -> stays unverified (cannot self-certify!)
    const unprobed = evaluateUiLayoutAudit(raw, {
      viewport: "mobile",
      phase: "playing",
      tick: 60,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      mobileControlProfile: { paradigm: "one-thumb-gesture", isFighting: true, enforceStrictErgonomics: true },
    });
    expect(unprobed?.dimensions?.touchErgonomics).toBe("unverified");

    // With verified real touch probe -> PASSES cleanly!
    const verified = evaluateUiLayoutAudit(raw, {
      viewport: "mobile",
      phase: "playing",
      tick: 60,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphonePortraitSafeAreaInsets,
      mobileControlProfile: { paradigm: "one-thumb-gesture", isFighting: true, enforceStrictErgonomics: true },
      gameplayTouchProbe: { x: 195, y: 650, gameplayTarget: true },
    });
    expect(verified?.passed).toBe(true);
    expect(verified?.dimensions?.touchErgonomics).toBe("passed");
    expect(verified?.dimensions?.safeArea).toBe("passed");
  });

  it("supports mobile-landscape (844x390) preset, landscape cutout insets, and explicit tap/hold/swipe/cancel gesture probes", async () => {
    expect(MOBILE_LANDSCAPE_VIEWPORT_PRESET).toEqual({
      id: "mobile-landscape",
      width: 844,
      height: 390,
      isMobile: true,
      hasTouch: true,
    });
    expect(PLAY_SESSION_VIEWPORTS["mobile-landscape"]).toEqual(MOBILE_LANDSCAPE_VIEWPORT_PRESET);
    const frame = { tick: 32, sha256Hex: DIGEST };
    const sceneSummary = summarizeSceneAudits((["desktop", "mobile", "mobile-landscape"] as const).map(viewportId => ({
      viewportId, probeDetected: true, actionFrame: frame, worldLuminanceSpreadP95P10: 0.42,
      shadowMapEnabled: false, activeShadowLightCount: 0, visibleShadowCasterCount: 0, visibleShadowReceiverCount: 0,
      unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0, repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 0,
    })));
    expect(sceneSummary.viewports).toHaveLength(3);
    expect(sceneAuditMatchesFrame(sceneSummary.viewports[2], "mobile-landscape", frame)).toBe(true);
    expect(sceneAuditMatchesFrame(sceneSummary.viewports[2], "mobile", frame)).toBe(false);

    // Landscape layout audit with landscape cutout safe insets { top: 0, right: 47, bottom: 21, left: 47 }
    const rawLandscape = runMockDom({
      width: 844,
      height: 390,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphoneLandscapeSafeAreaInsets,
      elements: [
        {
          tagName: "BUTTON",
          id: "special-btn",
          text: "SP",
          attrs: { "data-pm-control": "special" },
          rect: { left: 720, top: 295, width: 56, height: 56 },
          style: { touchAction: "none" },
        },
      ],
      runtimeUiLayout: [
        { id: "split-left", kind: "gesture-zone", paradigm: "split-gesture-fighter", actionIds: ["guard", "evade"], rectCss: [56, 200, 350, 160], visible: true },
        { id: "split-right", kind: "gesture-zone", paradigm: "split-gesture-fighter", actionIds: ["light-attack", "heavy-attack"], rectCss: [438, 200, 350, 160], visible: true },
      ],
    });
    const landscapeAudit = evaluateUiLayoutAudit(rawLandscape, {
      viewport: "mobile-landscape",
      phase: "playing",
      tick: 50,
      artifactDigestHex: DIGEST,
      injectedSafeAreaInsets: UI_LAYOUT_AUDIT_DEFAULTS.iphoneLandscapeSafeAreaInsets,
      mobileControlProfile: { paradigm: "split-gesture-fighter", isFighting: true, enforceStrictErgonomics: true },
      gameplayTouchProbe: { x: 610, y: 265, gameplayTarget: true },
    });
    expect(landscapeAudit?.passed).toBe(true);
    expect(landscapeAudit?.viewport).toBe("mobile-landscape");
    expect(landscapeAudit?.safeRectCss).toEqual([47, 0, 750, 369]);
    expect(landscapeAudit?.dimensions?.touchErgonomics).toBe("passed");

    // Gesture probe replay: swipe + hold (>=160ms) + touchCancel (zero commit!)
    const dispatchedEvents: string[] = [];
    let strikeCount = 0;
    let guardCount = 0;
    let tick = 10;
    const makeDriver = (commitOnEnd: boolean) => ({
      send: async (_method: string, params: { type?: string }) => {
        dispatchedEvents.push(String(params.type));
        if (commitOnEnd && params.type === "touchEnd") {
          strikeCount += 1;
          guardCount += 1;
        }
        tick += 1;
      },
      evaluate: async () => ({ x: 600, y: 280 }),
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1,
        phase: "playing",
        sceneId: "duel",
        tick,
        seed: 7,
        metrics: { strikes: strikeCount, guards: guardCount },
        recentEvents: [],
        objects: [],
      }),
      pause: async () => {},
    });

    const swipeProbe = await runMobileGestureProbe(
      { gestureType: "swipe", zoneId: "split-right", actionId: "heavy-attack", from: { x: 0.65, y: 0.7 }, to: { x: 0.78, y: 0.7 }, durationMs: 120, steps: 6, expectMetricName: "strikes" },
      MOBILE_LANDSCAPE_VIEWPORT_PRESET,
      makeDriver(true),
    );
    expect(swipeProbe.stateChanged).toBe(true);
    expect(dispatchedEvents.filter((e) => e === "touchMove")).toHaveLength(6);

    const holdProbe = await runMobileGestureProbe(
      { gestureType: "hold", zoneId: "split-left", actionId: "guard", from: { x: 0.25, y: 0.7 }, holdMs: 180, expectMetricName: "guards" },
      MOBILE_LANDSCAPE_VIEWPORT_PRESET,
      makeDriver(true),
    );
    expect(holdProbe.stateChanged).toBe(true);

    // Cancelled touch dispatches touchCancel and commits ZERO gameplay action!
    const cancelProbe = await runMobileGestureProbe(
      {
        gestureType: "cancel", zoneId: "split-right", actionId: "heavy-attack", from: { x: 0.65, y: 0.7 },
        to: { x: 0.72, y: 0.7 }, expectMetricName: "strikes", expectNoCommit: true,
        readIdleSnapshot: (tick) => ({ schemaVersion: 1, seed: 7, tick, sceneId: "duel", phase: "playing", metrics: { strikes: 2 }, objects: [], recentEvents: [] }),
      },
      MOBILE_LANDSCAPE_VIEWPORT_PRESET,
      makeDriver(false),
    );
    expect(dispatchedEvents.at(-1)).toBe("touchCancel");
    expect(cancelProbe.stateChanged).toBe(false);
    expect(cancelProbe.committedOnBlockedOrCancelled).toBe(false);

    // ExtendedExperienceProbe resolves mobile-landscape cleanly
    const probe: ExtendedExperienceProbe = {
      action: "Landscape split strike",
      expected: "Strikes advance",
      metric: { name: "strikes", equals: strikeCount + 1 },
      desktop: [{ type: "key", code: "KeyJ" }],
      mobile: [{ type: "tap", at: { x: 0.5, y: 0.75 } }],
      "mobile-landscape": [{ type: "drag", from: { x: 0.6, y: 0.7 }, to: { x: 0.75, y: 0.7 }, durationMs: 96, steps: 4 }],
    };
    expect(replayControlDuration(probe, MOBILE_LANDSCAPE_VIEWPORT_PRESET)).toBeGreaterThan(0);
    const replayMsg = await replayExperience(probe, MOBILE_LANDSCAPE_VIEWPORT_PRESET, makeDriver(true), []);
    expect(replayMsg).toContain("Landscape split strike");
  });

  it("enforces all 5 deterministic UI craft redlines and avoids false positives on styled cyber blue + CJK + SVG icons", () => {
    // 1. Rev 6 emojis FAIL; CJK punctuation + SVG path icon + player name PASS
    const badEmoji = evaluateGameControlEmojis("mobile", "playing", [
      { target: "btn-attack", text: "⚔️ 出招", source: "control-text" },
      { target: "btn-guard", text: "🛡️ 格挡", source: "control-text" },
      { target: "btn-special", text: "🔥 必杀", source: "control-text" },
    ], "blocking");
    expect(badEmoji).toHaveLength(3);
    expect(badEmoji.every((f) => f.code === "GAME_CONTROL_EMOJI")).toBe(true);

    const goodText = evaluateGameControlEmojis("mobile", "playing", [
      { target: "btn-start", text: "「开始对战」· 1P", source: "control-text", hasSvgPathIcon: true },
      { target: "player-tag", text: "🔥龙魂剑客", source: "hud-badge", playerSuppliedName: true },
      { target: "sr-hint", text: "⚡隐藏说明", source: "control-text", visuallyHidden: true },
    ], "blocking");
    expect(goodText).toEqual([]);

    // 2. Rev 6 generic #2563eb blue pill FAILS; well-styled cyber-blue with clip-path + border + SVG icon PASSES
    const badChrome = evaluateGenericPrimaryChrome("desktop", "menu", [
      { target: "btn-start", backgroundColor: "#2563eb", borderRadius: "999px", borderWidthPx: 1, borderColor: "rgba(255,255,255,0.2)" },
    ], "blocking");
    expect(badChrome).toHaveLength(1);
    expect(badChrome[0]?.code).toBe("GENERIC_PRIMARY_CHROME");

    const goodCyberBlue = evaluateGenericPrimaryChrome("desktop", "menu", [
      {
        target: "btn-start",
        backgroundColor: "#2563eb",
        clipPath: "polygon(8px 0, 100% 0, 100% 100%, 0 100%)",
        borderWidthPx: 2,
        borderColor: "#22d3ee",
        hasSvgPathIcon: true,
      },
    ], "blocking");
    expect(goodCyberBlue).toEqual([]);

    // 3. Title overlay at 36% fighter coverage FAILS; transparent full-screen wrapper + 20% card PASSES
    const badOcclusion = evaluateTitleFighterOcclusion({
      viewportId: "mobile",
      fighters: [{ actorId: "hero-p1", rectCss: [100, 200, 100, 200] }],
      opaqueOverlays: [{ target: "title-card", rectCss: [100, 328, 100, 72], opacity: 0.9 }], // 72/200 = 36% > 35%
    }, "blocking");
    expect(badOcclusion.findings).toHaveLength(1);
    expect(badOcclusion.findings[0]?.code).toBe("TITLE_FIGHTER_OCCLUSION");

    const goodOcclusion = evaluateTitleFighterOcclusion({
      viewportId: "mobile",
      fighters: [{ actorId: "hero-p1", rectCss: [100, 200, 100, 200] }],
      opaqueOverlays: [
        { target: "root-wrapper", rectCss: [0, 0, 390, 844], isTransparentWrapper: true },
        { target: "title-head", rectCss: [16, 48, 120, 60], opacity: 0.95 },
      ],
    }, "blocking");
    expect(goodOcclusion.findings).toEqual([]);

    // 4. Delayed HP drain trail verified in BOTH geometry AND PNG ROI pixels; spoofed static PNG FAILS!
    const makeHpPng = (liveEnd: number, trailEnd: number) =>
      encodePng(100, 12, (x) => {
        if (x < liveEnd) return [217, 93, 57, 255]; // live HP fill
        if (x < trailEnd) return [243, 227, 179, 255]; // pale delayed trail
        return [16, 20, 26, 255]; // track background
      });
    const realHudTrace = evaluateFighterHudResponse({
      viewportId: "desktop",
      hasOpposingHpBars: true,
      hasOpposingPortraits: true,
      beforeHit: { tick: 10, currentWidthRatio: 1.0, trailWidthRatio: 1.0, pngBytes: makeHpPng(100, 100), hpBarRectPx: [0, 0, 100, 12] },
      holdFrame: { tick: 14, currentWidthRatio: 0.65, trailWidthRatio: 1.0, pngBytes: makeHpPng(65, 100), hpBarRectPx: [0, 0, 100, 12] },
      settledFrame: { tick: 36, currentWidthRatio: 0.65, trailWidthRatio: 0.65, pngBytes: makeHpPng(65, 65), hpBarRectPx: [0, 0, 100, 12] },
    }, "blocking");
    expect(realHudTrace).toEqual([]);

    const spoofedSamePng = makeHpPng(100, 100);
    const spoofedTrace = evaluateFighterHudResponse({
      viewportId: "desktop",
      hasOpposingHpBars: true,
      hasOpposingPortraits: true,
      beforeHit: { tick: 10, currentWidthRatio: 1.0, trailWidthRatio: 1.0, pngBytes: spoofedSamePng, hpBarRectPx: [0, 0, 100, 12] },
      holdFrame: { tick: 14, currentWidthRatio: 0.65, trailWidthRatio: 1.0, pngBytes: spoofedSamePng, hpBarRectPx: [0, 0, 100, 12] },
      settledFrame: { tick: 36, currentWidthRatio: 0.65, trailWidthRatio: 0.65, pngBytes: spoofedSamePng, hpBarRectPx: [0, 0, 100, 12] },
    }, "blocking");
    expect(spoofedTrace).toHaveLength(1);
    expect(spoofedTrace[0]?.code).toBe("FIGHTER_HUD_RESPONSE_MISSING");

    // 5. Moving statue (procedural-root) FAILS HUMANOID_ACTION_UNRIGGED; rigged fighter with simplifiedMotion PASSES!
    const statueFindings = evaluateHumanoidActionRig("desktop", "playing", [
      { actorId: "p1", role: "fighter", required: true, hasSkinBinding: false, activeSource: "procedural-root", maxBoneRotationDeltaDeg: 0, wristVsRootDisplacementMeters: 0 },
    ], "blocking");
    expect(statueFindings).toHaveLength(1);
    expect(statueFindings[0]?.code).toBe("HUMANOID_ACTION_UNRIGGED");

    const riggedFighterFindings = evaluateHumanoidActionRig("desktop", "playing", [
      { actorId: "p1", role: "fighter", required: true, hasSkinBinding: true, jointCount: 22, activeSource: "clip", simplifiedMotion: true, maxBoneRotationDeltaDeg: 42, wristVsRootDisplacementMeters: 0.45 },
    ], "blocking");
    expect(riggedFighterFindings).toEqual([]);
  });

  it("triggers fix_first (游戏界面待调整 / 游戏界面未核验) on fighting-ui-v1 while preserving 6-score arithmetic", () => {
    const profile: PlaytestProfile = {
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      uiCraftProfile: "fighting-ui-v1",
      viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
      bootTimeoutMs: 10_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 1,
      defaultSceneId: "arena",
    };

    const p1 = encodePng(64, 36, (x, y) => [((x * 7) % 240) + 10, ((y * 11) % 220) + 20, ((x + y) * 5) % 240, 255]);
    const p2 = encodePng(64, 36, (x, y) => [(((x + 15) * 9) % 240) + 10, (((y + 9) * 13) % 220) + 20, ((x * 3 + y) * 7) % 240, 255]);
    const quality = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "v1",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayVerified: true,
      frames: { playingPng: p1, actionPng: p2, playingViewport: "desktop", actionViewport: "desktop", playingTick: 10, actionTick: 30, inputExercised: true },
      runtime: { rendererBackend: "webgl2", lookPreset: "stylized-cel", postProcessActive: true, iblLoaded: true, heroAssetKind: "glb", foregroundBoxCityRatio: 0.05, renderCapabilityTier: "high-desktop", degraded: false },
    });

    const runWithBadUi: ViewportQuality = {
      viewport: "desktop",
      frames: { playingPng: p1, actionPng: p2, playingViewport: "desktop", actionViewport: "desktop", playingTick: 10, actionTick: 30, inputExercised: true },
      runtime: { rendererBackend: "webgl2", lookPreset: "stylized-cel", postProcessActive: true, iblLoaded: true, heroAssetKind: "glb", foregroundBoxCityRatio: 0.05, renderCapabilityTier: "high-desktop", degraded: false },
      capturedFrames: {
        playing: { path: "frames/quality-desktop-playing.png", sha256Hex: "1".repeat(64), tick: 10 },
        action: { path: "frames/quality-desktop-action.png", sha256Hex: "2".repeat(64), tick: 30 },
      },
      uiCraftViewport: {
        viewportId: "desktop",
        phase: "playing",
        textSamples: [{ target: "btn-strike", text: "⚔️", source: "control-text" }],
      },
    };

    const assessed = assessVisualCraft(profile, quality, [runWithBadUi]);
    expect(assessed?.uiCraft?.verdict).toBe("fix_first");
    expect(assessed?.uiCraft?.noticeZh).toBe("游戏界面待调整");
    const scores = Object.values(assessed!.subscores);
    expect(assessed?.score0to100).toBe(Math.round(scores.reduce((a, b) => a + b, 0) / scores.length));

    // Missing evidence case -> 游戏界面未核验
    const missingReport = evaluateUiCraftAudit({
      profile: "fighting-ui-v1",
      viewports: [],
      requiredViewports: ["desktop", "mobile"],
    });
    expect(missingReport.status).toBe("missing");
    expect(missingReport.verdict).toBe("fix_first");
    expect(missingReport.noticeZh).toBe("游戏界面未核验");

    // Promotion gate rejects fighting-ui-v1 when uiCraft failed
    const ev = PlaytestEvidenceSchema.parse({
      evidenceId: "ev-1",
      artifactDigestHex: DIGEST,
      testSuiteVersion: "v1",
      seed: 1,
      startSceneId: "arena",
      gameplayMode: "action",
      hookDetected: true,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: [{ browserName: "chromium", browserVersion: "1", gpuBackend: "metal", renderMode: "hardware", webgl2Available: true, viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720 }],
      assertions: [{ id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/d.png" }],
      contactSheetPaths: ["frames/d.png"],
      consoleErrors: [],
      pageErrors: [],
      durationMs: 1000,
      qualityAssessment: quality,
      uiCraft: missingReport,
      createdAt: new Date().toISOString(),
    });
    const gate = evaluatePromotionGate(ev, profile, {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "v1",
      seed: 1,
      startSceneId: "arena",
    });
    expect(gate.promotable).toBe(false);
    expect(gate.reasons.some((r) => r.includes("游戏界面未核验"))).toBe(true);
  });

  it("enforces architectural boundary: zero playwright-core dependency in core, agent, game-sdk, and three-runtime", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    for (const pkg of ["core", "agent", "game-sdk", "three-runtime"]) {
      const pkgJson = await readFile(path.join(repoRoot, "packages", pkg, "package.json"), "utf8");
      expect(pkgJson, pkg).not.toContain("playwright-core");
    }
  });

  it("Round 3 Lane C (ui-craft-v2): evaluates desktop round-timer anchor, mobile portrait fighter height, and first-action hint non-overlap deterministically", () => {
    const shotSha = "d".repeat(64);
    const frameRef = "frames/ui-craft-before-hit.png";

    // 1. Desktop centered timer anchor: 50% passes, ~40% fails, hidden/duplicate/blank/clipped/unpainted fail
    const timerPng = encodePng(128, 72, (x, y) => {
      if (x >= 60 && x <= 68 && y >= 2 && y <= 6) return [250, 240, 200, 255];
      return [24, 28, 42, 255];
    });
    const flatPng = encodePng(128, 72, () => [24, 28, 42, 255]);
    const centeredTimer = evaluateDesktopRoundTimer(
      {
        viewportId: "desktop",
        contentRectCss: [0, 0, 1280, 720],
        elements: [
          {
            rectCss: [600, 20, 80, 36], // centerX = 640 = 50%
            clippedRectCss: [600, 20, 80, 36],
            visible: true,
            clipped: false,
            hasVisibleContent: true,
            text: "99",
            opacity: 1,
          },
        ],
        tick: 12,
        screenshotRef: frameRef,
        pngBytes: timerPng,
        timerContentHiddenPng: flatPng,
        cssSize: [1280, 720],
      },
      "blocking",
    );
    expect(centeredTimer.measurement.status).toBe("pass");
    expect(centeredTimer.measurement.measuredValue).toBe(0);
    expect(centeredTimer.findings).toEqual([]);

    const offCenterTimer = evaluateDesktopRoundTimer(
      {
        viewportId: "desktop",
        contentRectCss: [0, 0, 1280, 720],
        elements: [
          {
            rectCss: [472, 20, 80, 36], // centerX = 512 = 40%
            clippedRectCss: [472, 20, 80, 36],
            visible: true,
            clipped: false,
            hasVisibleContent: true,
            text: "99",
            opacity: 1,
          },
        ],
        tick: 12,
        screenshotRef: frameRef,
      },
      "blocking",
    );
    expect(offCenterTimer.measurement.status).toBe("fail");
    expect(offCenterTimer.findings[0]?.code).toBe("ROUND_TIMER_OFF_CENTER");
    expect(offCenterTimer.findings[0]?.measuredValue).toBe(128);

    // Hidden, duplicate, blank, clipped, and unpainted timers all FAIL
    expect(
      evaluateDesktopRoundTimer({ viewportId: "desktop", contentRectCss: [0, 0, 1280, 720], elements: [] }, "blocking")
        .findings[0]?.code,
    ).toBe("ROUND_TIMER_OFF_CENTER");
    expect(
      evaluateDesktopRoundTimer(
        {
          viewportId: "desktop",
          contentRectCss: [0, 0, 1280, 720],
          elements: [
            { rectCss: [600, 20, 80, 36], clippedRectCss: [600, 20, 80, 36], visible: true, clipped: false, hasVisibleContent: true },
            { rectCss: [600, 20, 80, 36], clippedRectCss: [600, 20, 80, 36], visible: true, clipped: false, hasVisibleContent: true },
          ],
        },
        "blocking",
      ).findings[0]?.code,
    ).toBe("ROUND_TIMER_OFF_CENTER");
    expect(
      evaluateDesktopRoundTimer(
        {
          viewportId: "desktop",
          contentRectCss: [0, 0, 1280, 720],
          elements: [{ rectCss: [600, 20, 80, 36], clippedRectCss: [600, 20, 80, 36], visible: true, clipped: false, hasVisibleContent: false }],
        },
        "blocking",
      ).findings[0]?.code,
    ).toBe("ROUND_TIMER_OFF_CENTER");
    expect(
      evaluateDesktopRoundTimer(
        {
          viewportId: "desktop",
          contentRectCss: [0, 0, 1280, 720],
          elements: [{ rectCss: [600, -12, 80, 36], clippedRectCss: [600, 0, 80, 24], visible: true, clipped: true, hasVisibleContent: true }],
        },
        "blocking",
      ).findings[0]?.code,
    ).toBe("ROUND_TIMER_OFF_CENTER");
    expect(
      evaluateDesktopRoundTimer(
        {
          viewportId: "desktop",
          contentRectCss: [0, 0, 1280, 720],
          elements: [{ rectCss: [600, 20, 80, 36], clippedRectCss: [600, 20, 80, 36], visible: true, clipped: false, hasVisibleContent: true }],
          pngBytes: timerPng,
          timerContentHiddenPng: timerPng,
          cssSize: [1280, 720],
        },
        "blocking",
      ).findings[0]?.code,
    ).toBe("ROUND_TIMER_OFF_CENTER");

    // 2. Mobile portrait visible fighter height: ~24% passes, ~14% fails, hidden/blank/occluded fail
    const portraitPng = encodePng(78, 168, (x, y) => {
      if (x >= 16 && x <= 32 && y >= 60 && y <= 102) return [210, 130, 80, 255];
      if (x >= 46 && x <= 62 && y >= 60 && y <= 102) return [110, 170, 220, 255];
      return [28, 32, 46, 255];
    });
    const goodPortrait = evaluateMobilePortraitFighterHeight(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 390, 844],
        fighters: [
          { actorId: "hero", clippedBodyRectCss: [80, 300, 80, 205], source: "skinned-body", visible: true }, // 24.3%
          { actorId: "rival", clippedBodyRectCss: [230, 300, 80, 210], source: "skinned-body", visible: true }, // 24.9%
        ],
        tick: 12,
        screenshotRef: frameRef,
        pngBytes: portraitPng,
        cssSize: [390, 844],
      },
      "blocking",
    );
    expect(goodPortrait.measurement).toMatchObject({
      id: "mobile_portrait_fighter_height",
      status: "pass",
      actorId: "hero",
      tick: 12,
      screenshotRef: frameRef,
    });
    expect(goodPortrait.measurement.measuredValue).toBeGreaterThanOrEqual(0.24);
    expect(goodPortrait.findings).toEqual([]);

    const smallPortrait = evaluateMobilePortraitFighterHeight(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 390, 844],
        fighters: [
          { actorId: "hero", clippedBodyRectCss: [80, 350, 60, 118], source: "skinned-body", visible: true }, // 14.0%
          { actorId: "rival", clippedBodyRectCss: [230, 300, 80, 210], source: "skinned-body", visible: true },
        ],
        tick: 12,
        screenshotRef: frameRef,
        screenshotSha256Hex: shotSha,
      },
      "blocking",
    );
    expect(smallPortrait.measurement).toMatchObject({
      id: "mobile_portrait_fighter_height",
      status: "fail",
      actorId: "hero",
      screenshotRef: frameRef,
      screenshotSha256Hex: shotSha,
    });
    expect(smallPortrait.findings).toHaveLength(1);
    expect(smallPortrait.findings[0]).toMatchObject({
      code: "PORTRAIT_FIGHTER_TOO_SMALL",
      target: "hero",
      threshold: 0.2,
    });

    // Opaque DOM overlay covering lower half of hero drops visible height below 20% -> FAIL
    const occludedPortrait = evaluateMobilePortraitFighterHeight(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 390, 844],
        fighters: [{ actorId: "hero", clippedBodyRectCss: [80, 300, 80, 210], source: "skinned-body", visible: true }],
        opaqueOverlays: [{ target: "bottom-banner", rectCss: [0, 410, 390, 200], opacity: 0.95 }],
      },
      "blocking",
    );
    expect(occludedPortrait.measurement.status).toBe("fail");
    expect(occludedPortrait.findings[0]?.code).toBe("PORTRAIT_FIGHTER_TOO_SMALL");

    // Empty/flat canvas -> FAIL even if geometry claims 25%
    const flatPortraitPng = encodePng(78, 168, () => [20, 24, 34, 255]);
    const blankCanvasPortrait = evaluateMobilePortraitFighterHeight(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 390, 844],
        fighters: [{ actorId: "hero", clippedBodyRectCss: [80, 300, 80, 210], source: "skinned-body", visible: true }],
        pngBytes: flatPortraitPng,
        cssSize: [390, 844],
      },
      "blocking",
    );
    expect(blankCanvasPortrait.measurement.status).toBe("fail");

    // 3. First-action hint vs active fighter/focus non-overlap
    const clearHint = evaluateFirstActionHintOverlap(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 390, 844],
        hintFound: true,
        hintVisible: true,
        hintShapes: [
          { kind: "background", target: "hint", rectCss: [110, 620, 170, 44], opacity: 0.9 },
          { kind: "text", target: "hint", rectCss: [130, 632, 120, 20], opacity: 1 },
          { kind: "background", target: "wrapper", rectCss: [0, 0, 390, 844], isTransparentWrapper: true },
        ],
        focusRects: [{ actorId: "hero", rectCss: [80, 260, 100, 220] }],
      },
      "blocking",
    );
    expect(clearHint.measurement.status).toBe("pass");
    expect(clearHint.findings).toEqual([]);

    // 1px rounding touch is ignored -> PASS
    const onePxTouch = evaluateFirstActionHintOverlap(
      {
        viewportId: "mobile-landscape",
        contentRectCss: [0, 0, 844, 390],
        hintFound: true,
        hintVisible: true,
        hintShapes: [{ kind: "background", target: "hint", rectCss: [180, 289, 140, 40], opacity: 0.9 }],
        focusRects: [{ actorId: "hero", rectCss: [100, 140, 120, 150] }], // bottom=290 -> 1px touch
      },
      "blocking",
    );
    expect(onePxTouch.measurement.status).toBe("pass");

    // Ambiguous corner overlap resolved by same-tick hide-hint pixel diff (identical pixels in ROI -> PASS; painted pixels -> FAIL)
    const noHintPng = encodePng(80, 80, () => [40, 50, 70, 255]);
    const clearHintPng = encodePng(80, 80, (x, y) => (x >= 51 && x <= 60 && y >= 20 && y <= 45 ? [245, 220, 140, 255] : [40, 50, 70, 255]));
    const paintedHintPng = encodePng(80, 80, (x, y) => (x >= 20 && x <= 50 && y >= 20 && y <= 50 ? [245, 220, 140, 255] : [40, 50, 70, 255]));
    const resolvedClearByPixelDiff = evaluateFirstActionHintOverlap(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 80, 80],
        hintFound: true,
        hintVisible: true,
        hintShapes: [{ kind: "background", target: "hint", rectCss: [20, 20, 42, 30], opacity: 0.9 }],
        focusRects: [{ actorId: "hero", rectCss: [15, 15, 35, 35] }],
        compositedPng: clearHintPng,
        hintHiddenPng: noHintPng,
        cssSize: [80, 80],
      },
      "blocking",
    );
    expect(resolvedClearByPixelDiff.measurement.status).toBe("pass");

    const confirmedPaintedOverlap = evaluateFirstActionHintOverlap(
      {
        viewportId: "mobile",
        contentRectCss: [0, 0, 80, 80],
        hintFound: true,
        hintVisible: true,
        hintShapes: [{ kind: "background", target: "hint", rectCss: [20, 20, 30, 30], opacity: 0.9 }],
        focusRects: [{ actorId: "hero", rectCss: [15, 15, 35, 35] }],
        compositedPng: paintedHintPng,
        hintHiddenPng: noHintPng,
        cssSize: [80, 80],
      },
      "blocking",
    );
    expect(confirmedPaintedOverlap.measurement.status).toBe("fail");
    expect(confirmedPaintedOverlap.findings[0]?.code).toBe("FIRST_ACTION_HINT_OVERLAPS_FOCUS");

    // Missing early hint OR missing focus sample records "missing" (NEVER passes!)
    expect(
      evaluateFirstActionHintOverlap(
        {
          viewportId: "mobile",
          contentRectCss: [0, 0, 390, 844],
          hintFound: true,
          hintVisible: false,
          hintShapes: [],
          focusRects: [{ actorId: "hero", rectCss: [80, 260, 100, 220] }],
        },
        "blocking",
      ).measurement.status,
    ).toBe("missing");
    expect(
      evaluateFirstActionHintOverlap(
        {
          viewportId: "mobile-landscape",
          contentRectCss: [0, 0, 844, 390],
          hintFound: true,
          hintVisible: true,
          hintShapes: [{ kind: "text", target: "hint", rectCss: [300, 300, 120, 24], opacity: 1 }],
          focusRects: [],
        },
        "blocking",
      ).measurement.status,
    ).toBe("missing");

    // evaluateUiCraftAudit emits policyVersion="ui-craft-v2" with enumerated missing measurements
    const missingAudit = evaluateUiCraftAudit({
      profile: "fighting-ui-v1",
      artifactDigestHex: DIGEST,
      viewports: [{ viewportId: "desktop", phase: "playing", textSamples: [], primaryControls: [] }],
      requiredViewports: ["desktop"],
    });
    expect(missingAudit.policyVersion).toBe("ui-craft-v2");
    expect(missingAudit.viewports[0]?.measurements?.[0]).toMatchObject({
      id: "desktop_round_timer_center",
      status: "missing",
    });
  });

  it("detects IN_GAME_SAAS_CARD_SLOP on AI SaaS dark rounded wireframe cards and has zero false positives on 9-slice/painted-badge cards or frameless HUD", () => {
    // 1. Typical AI SaaS 3-choice upgrade cards: dark navy rounded box + 1px rgba(255,255,255,0.12) + 36px gray wireframe SVG box + white title/gray subtitle -> 100% caught
    const saasFindings = evaluateInGameSaasCardSlop(
      "desktop",
      "upgrade",
      [
        {
          target: "upgrade-card-1",
          kind: "upgrade",
          rectCss: [220, 180, 260, 150],
          backgroundColor: "rgba(15, 23, 42, 0.88)",
          backgroundImage: "none",
          borderImageSource: "none",
          borderRadiusPx: 16,
          borderWidthPx: 1,
          borderColor: "rgba(255, 255, 255, 0.12)",
          clipPath: "none",
          hasArtFrameTexture: false,
          hasPaintedBadgeImage: false,
          monochromeWireframeSvgCount: 1,
          hasWireframeIconBox: true,
          hasWhiteTitleMutedSubtitle: true,
          siblingCardCount: 3,
        },
        {
          target: "upgrade-card-2",
          kind: "choice",
          rectCss: [500, 180, 260, 150],
          backgroundColor: "rgba(17, 24, 39, 0.72)",
          backdropFilter: "blur(12px)",
          borderRadiusPx: 14,
          borderWidthPx: 1,
          borderColor: "rgba(148, 163, 184, 0.2)",
          hasWhiteTitleMutedSubtitle: true,
          siblingCardCount: 3,
        },
      ],
      "advisory",
      { tick: 120 },
    );
    expect(saasFindings).toHaveLength(2);
    expect(saasFindings[0]).toMatchObject({
      code: "IN_GAME_SAAS_CARD_SLOP",
      severity: "advisory",
      confidence: "confirmed",
      target: "upgrade-card-1",
      threshold: 0,
    });
    expect(saasFindings[0]?.message).toContain("generate_ui_skin");
    expect(saasFindings[0]?.message).toContain("border-image");
    expect(saasFindings[0]?.message).toContain("<img>");
    expect(saasFindings[1]?.code).toBe("IN_GAME_SAAS_CARD_SLOP");

    // 2. Art-backed 9-slice border-image, background-image url(), painted <img> badge, chamfered metallic diegetic card, and frameless top HUD -> ZERO false positives!
    const cleanCards = evaluateInGameSaasCardSlop(
      "desktop",
      "upgrade",
      [
        {
          target: "nine-slice-upgrade-card",
          kind: "upgrade",
          rectCss: [220, 180, 260, 150],
          backgroundColor: "rgba(15, 23, 42, 0.88)",
          borderImageSource: 'url("assets/ui/skin-frame.png")',
          borderRadiusPx: 16,
          borderWidthPx: 1,
          borderColor: "rgba(255, 255, 255, 0.12)",
          hasWhiteTitleMutedSubtitle: true,
          siblingCardCount: 3,
        },
        {
          target: "painted-plate-card",
          kind: "shop",
          rectCss: [500, 180, 260, 150],
          backgroundColor: "rgba(15, 23, 42, 0.88)",
          backgroundImage: 'url("assets/ui/card-plate.webp")',
          borderRadiusPx: 14,
          borderWidthPx: 1,
          borderColor: "rgba(255, 255, 255, 0.14)",
          siblingCardCount: 3,
        },
        {
          target: "painted-badge-card",
          kind: "reward",
          rectCss: [780, 180, 260, 150],
          backgroundColor: "rgba(15, 23, 42, 0.88)",
          borderRadiusPx: 14,
          borderWidthPx: 1,
          borderColor: "rgba(255, 255, 255, 0.12)",
          hasPaintedBadgeImage: true,
          hasWhiteTitleMutedSubtitle: true,
          siblingCardCount: 3,
        },
        {
          target: "chamfer-metal-card",
          kind: "upgrade",
          rectCss: [220, 360, 260, 150],
          backgroundColor: "rgba(31, 35, 44, 0.94)",
          clipPath: "polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px)",
          borderRadiusPx: 2,
          borderWidthPx: 2,
          borderColor: "#c8a96e",
          hasWhiteTitleMutedSubtitle: true,
          siblingCardCount: 3,
        },
        {
          target: "top-numeric-hud",
          kind: "panel",
          rectCss: [16, 12, 240, 64],
          backgroundColor: "rgba(15, 23, 42, 0.72)",
          backdropFilter: "blur(8px)",
          borderRadiusPx: 12,
          borderWidthPx: 1,
          borderColor: "rgba(255, 255, 255, 0.12)",
          isFramelessHud: true,
        },
      ],
      "blocking",
    );
    expect(cleanCards).toEqual([]);

    // 3. Visual craft assessment applies deterministic artCohesion deduction while keeping 6-score mean arithmetic intact
    const p1 = encodePng(64, 36, (x, y) => [((x * 7) % 240) + 10, ((y * 11) % 220) + 20, ((x + y) * 5) % 240, 255]);
    const p2 = encodePng(64, 36, (x, y) => [(((x + 15) * 9) % 240) + 10, (((y + 9) * 13) % 220) + 20, ((x * 3 + y) * 7) % 240, 255]);
    const profile: PlaytestProfile = {
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      uiCraftProfile: "advisory",
      viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
      bootTimeoutMs: 10_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 1,
      defaultSceneId: "arena",
    };
    const quality = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "v1",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayVerified: true,
      frames: { playingPng: p1, actionPng: p2, playingViewport: "desktop", actionViewport: "desktop", playingTick: 10, actionTick: 30, inputExercised: true },
      runtime: { rendererBackend: "webgl2", lookPreset: "stylized-cel", postProcessActive: true, iblLoaded: true, heroAssetKind: "glb", foregroundBoxCityRatio: 0.05, renderCapabilityTier: "high-desktop", degraded: false },
    });
    const baseRun: ViewportQuality = {
      viewport: "desktop",
      frames: { playingPng: p1, actionPng: p2, playingViewport: "desktop", actionViewport: "desktop", playingTick: 10, actionTick: 30, inputExercised: true },
      runtime: { rendererBackend: "webgl2", lookPreset: "stylized-cel", postProcessActive: true, iblLoaded: true, heroAssetKind: "glb", foregroundBoxCityRatio: 0.05, renderCapabilityTier: "high-desktop", degraded: false },
      capturedFrames: {
        playing: { path: "frames/quality-desktop-playing.png", sha256Hex: "1".repeat(64), tick: 10 },
        action: { path: "frames/quality-desktop-action.png", sha256Hex: "2".repeat(64), tick: 30 },
      },
      uiCraftViewport: { viewportId: "desktop", phase: "upgrade", cardSurfaces: [] },
    };
    const cleanAssessed = assessVisualCraft(profile, quality, [baseRun])!;
    const slopAssessed = assessVisualCraft(profile, quality, [
      {
        ...baseRun,
        uiCraftViewport: {
          viewportId: "desktop",
          phase: "upgrade",
          cardSurfaces: [
            {
              target: "upgrade-card-1",
              kind: "upgrade",
              rectCss: [220, 180, 260, 150],
              backgroundColor: "rgba(15, 23, 42, 0.88)",
              borderRadiusPx: 16,
              borderWidthPx: 1,
              borderColor: "rgba(255, 255, 255, 0.12)",
              monochromeWireframeSvgCount: 1,
              hasWireframeIconBox: true,
              hasWhiteTitleMutedSubtitle: true,
              siblingCardCount: 3,
            },
          ],
        },
      },
    ])!;
    expect(slopAssessed.uiCraft?.findings.map((f) => f.code)).toContain("IN_GAME_SAAS_CARD_SLOP");
    expect(slopAssessed.subscores.artCohesion).toBe(Math.max(0, cleanAssessed.subscores.artCohesion - 20));
    const slopScores = Object.values(slopAssessed.subscores);
    expect(slopAssessed.score0to100).toBe(Math.round(slopScores.reduce((a, b) => a + b, 0) / slopScores.length));
  });
});
