import path from "node:path";
import { readFile } from "node:fs/promises";
import { chromium, type Page } from "playwright-core";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ExperienceProbeSchema, MOBILE_LANDSCAPE_VIEWPORT_PRESET, MOBILE_PORTRAIT_VIEWPORT_PRESET, type GameSnapshot, type PlaytestProfile } from "@pressmake/protocol";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_ARM_INPUT_DELIVERY_FN, IN_PAGE_READ_INPUT_DELIVERY_FN, type InputDeliveryBoundary } from "./core-assertions.js";
import { findDeclaredMobileGesture, replayExperience, runMobileGestureProbe } from "./experience-replay.js";
import { evaluateUiCraftAudit, IN_PAGE_COLLECT_UI_CRAFT_FN } from "./ui-craft-audit.js";
import { collectUiCraftFrames } from "./ui-craft-capture.js";
import { buildInPageUiLayoutAuditScript, defaultSafeAreaInsetsForViewport, evaluateUiLayoutAudit } from "./ui-layout-audit.js";

async function withChromium(test: (browser: Awaited<ReturnType<typeof chromium.launch>>) => Promise<void>) {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}), args: chromiumRenderingArgs(true, false) });
  try { await test(browser); }
  finally { await browser.close(); }
}

const readSnapshot = (page: Page) => page.evaluate<GameSnapshot>("window.__PRESSMAKE__.getSnapshot()");

describe("Browser-bound game UI evidence", () => {
  it("measures the SDK's zero-button layouts with trusted native touch at 390×844 and 844×390", async () => withChromium(async browser => {
    const sdk = path.resolve(import.meta.dirname, "../../game-sdk/src");
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    await page.route("http://game-ui.test/**", async route => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") {
        await route.fulfill({ contentType: "text/html", body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
          <style>html,body { margin:0; width:100%; height:100% } #game { position:relative; width:100%; height:100%; background:#25202a }</style>
          <main id="game"><canvas></canvas></main>` });
        return;
      }
      const source = await readFile(path.join(sdk, file.slice(1).replace(/\.js$/, ".ts")), "utf8");
      await route.fulfill({ contentType: "application/javascript", body: ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText });
    });
    await page.goto("http://game-ui.test/");
    await page.evaluate(`(async () => {
      const { mountMobileControls } = await import('/mobile-controls/controller.js');
      const { mountUniversalUiSurface } = await import('/ui-surface/primitives.js');
      const { createFirstActionHint } = await import('/ui-surface/first-action-hint.js');
      const container = document.querySelector('#game');
      const unsafeArt = {
        path: '/should-not-render.png', width: 64, height: 64, dpr: 2,
        insets: { top: 12, right: 12, bottom: 12, left: 12 },
        contentPadding: { top: 42, right: 42, bottom: 42, left: 42 },
        confidence: 'ornament-only', edgeMode: 'stretch',
      };
      const measureSkin = (skinBundle) => {
        const surface = mountUniversalUiSurface({ container, title: 'Ridge Duel', skinBundle });
        const start = surface.root.querySelector('#btn-start');
        start.focus();
        const startStyle = getComputedStyle(start);
        const startSize = start.getBoundingClientRect();
        const button = { width: startSize.width, height: startSize.height, outline: startStyle.outlineWidth,
          outlineStyle: startStyle.outlineStyle, color: startStyle.color, background: startStyle.backgroundColor };
        surface.update({ phase: 'paused' });
        const panel = surface.root.querySelector('.pm-ui-panel');
        const panelStyle = getComputedStyle(panel);
        const frame = { border: panelStyle.border, color: panelStyle.color, padding: panelStyle.padding,
          background: panelStyle.backgroundColor };
        const overlays = [...surface.root.querySelectorAll('.pm-ui-skin-layer')].map(layer => ({
          display: getComputedStyle(layer).display, backgroundImage: getComputedStyle(layer).backgroundImage,
        }));
        surface.unmount();
        return { button, frame, overlays };
      };
      window.skinSafety = {
        offline: measureSkin(),
        fallback: measureSkin({
          frameRenderMode: 'ornament-only',
          frame: { ...unsafeArt, role: 'frame', confidence: 'validated' },
          button: { ...unsafeArt, role: 'button' },
        }),
      };
      const hint = createFirstActionHint({ container, cues: [{ id: 'tip', actionId: 'light-attack', label: 'Tap to strike', motion: 'tap' }] });
      let phase = 'menu', tick = 0, strikes = 0, guards = 0, heavy = 0;
      const controls = mountMobileControls({ container, genre: 'fighter-duelist', firstActionHint: hint, isGameplayActive: () => phase === 'playing' });
      const setPhase = (next) => { phase = next; controls.setGameplayActive(next === 'playing'); ui.update({ phase: next }); };
      const ui = mountUniversalUiSurface({ container, title: 'Ridge Duel', firstActionHint: hint,
        onStart: () => setPhase('playing'), onResume: () => setPhase('playing'), onPause: () => setPhase('paused') });
      window.__PRESSMAKE__ = { getUiLayout: controls.getUiLayoutEntries,
        getSnapshot: () => ({ schemaVersion: 1, tick, seed: 1, sceneId: 'arena', phase, metrics: { strikes, guards, heavy }, recentEvents: [], objects: [] }) };
      window.fixedTick = () => { tick++; for (const action of controls.drainTickActions()) if (action.pressed) {
        if (action.actionId === 'light-attack') strikes++;
        if (action.actionId === 'guard') guards++;
        if (action.actionId === 'heavy-attack') heavy++;
      } };
      window.ui = ui; window.hint = hint; window.controls = controls;
    })()`);
    type SkinMeasurement = {
      button: { width: number; height: number; outline: string; outlineStyle: string };
      frame: Record<string, string>;
      overlays: { display: string; backgroundImage: string }[];
    };
    const { offline, fallback } = await page.evaluate<{ offline: SkinMeasurement; fallback: SkinMeasurement }>("window.skinSafety");
    expect(fallback.button).toEqual(offline.button);
    expect(fallback.frame).toEqual(offline.frame);
    expect(fallback.button.width).toBeGreaterThanOrEqual(44);
    expect(fallback.button.height).toBeGreaterThanOrEqual(44);
    expect(fallback.button).toMatchObject({ outline: "3px", outlineStyle: "solid" });
    expect(fallback.overlays).toEqual(Array.from({ length: 3 }, () => ({ display: "none", backgroundImage: "none" })));
    await page.locator("#btn-start").press("Enter");
    expect(await page.locator(".pm-first-action-hint").getAttribute("data-reduced-motion")).toBe("true");
    const cdp = await page.context().newCDPSession(page);
    const driver = {
      evaluate: (script: string) => page.evaluate(script),
      readSnapshot: () => readSnapshot(page),
      send: (...[method, params]: Parameters<import("./experience-replay.js").ReplayDriver["send"]>) => cdp.send(method, params),
      pause: async (ms: number) => { await page.waitForTimeout(ms); if (ms >= 60) await page.evaluate("fixedTick()"); },
    };
    for (const [view, paradigm] of [[MOBILE_PORTRAIT_VIEWPORT_PRESET, "one-thumb-gesture"], [MOBILE_LANDSCAPE_VIEWPORT_PRESET, "split-gesture-fighter"]] as const) {
      await page.setViewportSize({ width: view.width, height: view.height });
      await page.waitForFunction(
        ({ expected, width, height }) => {
          const el = document.querySelector("[data-pm-mobile-paradigm]");
          const rect = el?.getBoundingClientRect();
          return el?.getAttribute("data-pm-mobile-paradigm") === expected &&
            Math.round(rect?.width ?? 0) === width &&
            Math.round(rect?.height ?? 0) === height;
        },
        { expected: paradigm, width: view.width, height: view.height },
      );
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const gesture = await findDeclaredMobileGesture(view, driver);
      expect(gesture?.gestureType).toBe("tap");
      await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
      const probe = await runMobileGestureProbe({ ...gesture!, expectMetricName: "strikes" }, view, driver);
      const delivery = await page.evaluate<InputDeliveryBoundary>(IN_PAGE_READ_INPUT_DELIVERY_FN);
      expect(probe).toMatchObject({ viewportId: view.id, dispatched: true, stateChanged: true });
      expect(delivery.nativeTouch?.gameplayTarget).toBe(true);
      expect(await page.locator(".pm-mobile-arc-btn").count()).toBe(0);
      const insets = defaultSafeAreaInsetsForViewport(view.id)!;
      const raw = await page.evaluate(buildInPageUiLayoutAuditScript(insets));
      const policy = { viewport: view.id, phase: "playing", tick: 50, injectedSafeAreaInsets: insets, mobileControlProfile: { paradigm } } as const;
      expect(evaluateUiLayoutAudit(raw, policy)?.dimensions?.touchErgonomics).toBe("unverified");
      expect(evaluateUiLayoutAudit(raw, { ...policy, gameplayTouchProbe: delivery.nativeTouch! })?.dimensions?.touchErgonomics).toBe("passed");
      expect(evaluateUiLayoutAudit(raw, { ...policy, gameplayTouchProbe: { x: 5, y: 5, gameplayTarget: true } })?.dimensions?.touchErgonomics).toBe("unverified");
    }
    const guardHold = await runMobileGestureProbe({ gestureType: "hold", from: { x: 0.25, y: 0.74 }, expectMetricName: "guards" }, MOBILE_LANDSCAPE_VIEWPORT_PRESET, driver);
    const heavySwipe = await runMobileGestureProbe({ gestureType: "swipe", from: { x: 0.70, y: 0.74 }, to: { x: 0.81, y: 0.74 }, expectMetricName: "heavy" }, MOBILE_LANDSCAPE_VIEWPORT_PRESET, driver);
    const beforeCancel = await readSnapshot(page);
    const cancelled = await runMobileGestureProbe({ gestureType: "cancel", from: { x: 0.7, y: 0.74 }, to: { x: 0.81, y: 0.74 }, expectMetricName: "heavy", expectNoCommit: true,
      readIdleSnapshot: tick => ({ ...beforeCancel, tick }) }, MOBILE_LANDSCAPE_VIEWPORT_PRESET, driver);
    expect(guardHold.stateChanged).toBe(true);
    expect(heavySwipe.stateChanged).toBe(true);
    expect(cancelled.committedOnBlockedOrCancelled).toBe(false);
    expect(await page.locator(".pm-first-action-hint").isVisible()).toBe(false);
    await page.locator("#btn-pause").focus();
    await page.keyboard.press("Escape");
    expect(await page.locator(":focus").getAttribute("id")).toBe("btn-resume");
    await page.keyboard.press("Shift+Tab");
    expect(await page.locator(":focus").getAttribute("id")).toBe("btn-pause-restart");
    await page.locator("#btn-replay-hint").click();
    expect(await page.locator(":focus").getAttribute("id")).toBe("btn-pause");
    expect(await page.locator(".pm-first-action-hint").isVisible()).toBe(true);
    await page.evaluate("ui.setCleanCoverHidden(true)");
    expect(await page.locator(".pm-ui-root").isVisible()).toBe(false);
    await page.evaluate("ui.setCleanCoverHidden(false)");
    expect(await page.locator(".pm-ui-root").isVisible()).toBe(true);
    await cdp.detach();
  }));

  it("captures a deterministic combat trace and rejects hidden trail markers and opaque title overlap", async () => withChromium(async browser => {
    const viewport = { id: "desktop", width: 420, height: 300, hasTouch: false, isMobile: false } as const;
    const page = await browser.newPage({ viewport });
    await page.setContent(`<!doctype html><style>
      body { margin:0; font: 16px system-ui } canvas { position:fixed; inset:0 } [hidden]{display:none!important}
      button { position:absolute; left:12px; bottom:18px; color:white; background:#7d2621; padding:8px 16px; border:2px solid #ffd898; font:inherit }
      #cover { position:absolute; background:#d61f8c; left:145px; top:74px; width:60px; height:110px }
      #p1, #p2 { position:absolute; top:16px; width:120px; height:16px; background:#161823; }
      #p1 { left:8px } #p2 { right:8px }
      [data-pm-hp-fill], [data-pm-hp-trail] { position:absolute; top:0; bottom:0; left:0; }
      [data-pm-hp-fill] { background:#d95d39 } [data-pm-hp-trail] { background:#f1dd98 }
      [data-pm-fighter-portrait] { position:absolute; top:42px; width:20px; height:20px; }
      [data-pm-fighter-portrait=p1] { left:8px } [data-pm-fighter-portrait=p2] { right:8px } img { width:20px; height:20px; }
      [data-pm-hud="round-timer"] { position:absolute; top:14px; left:50%; transform:translateX(-50%); width:52px; height:24px; line-height:24px; text-align:center; color:#f6f2e8; background:#1b2030; border:1px solid #d7b26d; font-weight:700; }
    </style><canvas width="420" height="300"></canvas><div id="cover" hidden></div>
    <button type="button" data-pressmake-start>Start<span hidden>🔥</span></button>
    <aside hidden><div id="p1" data-pm-hp-bar="p1"></div><div data-pm-hud="round-timer">99</div><div id="p2" data-pm-hp-bar="p2">
      <div data-pm-hp-trail="p2"></div><div data-pm-hp-fill="p2"></div>
    </div><div data-pm-fighter-portrait="p1"><img></div><div data-pm-fighter-portrait="p2"><img></div></aside>`);
    await page.evaluate(`(() => {
      const $ = (sel) => document.querySelector(sel);
      const canvas = $('canvas'); const ctx = canvas.getContext('2d');
      ctx.fillStyle='#252b40'; ctx.fillRect(0,0,420,300);
      ctx.fillStyle='#6d8d7d'; ctx.fillRect(145,74,60,110);
      ctx.fillStyle='#f5a255'; ctx.fillRect(255,74,60,110);
      for (const img of document.querySelectorAll('img')) img.src=canvas.toDataURL();
      let tick = 0, hp = 100, trail = 100, damageTick = 0, phase = 'menu', attack = false;
      const render = () => {
        $('button').hidden = phase !== 'menu'; $('aside').hidden = phase !== 'playing';
        $('#cover').hidden = phase !== 'menu' || !window.testCover;
        $('[data-pm-hp-fill]').style.width = hp + '%'; $('[data-pm-hp-trail]').style.width = trail + '%';
      };
      const restart = (seed, play) => { tick = 0; hp = trail = 100; attack = false; phase = play ? 'playing' : 'menu'; render(); };
      $('button').onclick = () => restart(1, true);
      window.addEventListener('keydown', ev => { if (ev.isTrusted && ev.code === 'KeyJ') attack = true; });
      window.__PRESSMAKE__ = {
        setAutomaticStep() {}, restart,
        step(count) { for (let i = 0; i < count; i++) { tick++; if (attack) { hp = 62; damageTick = tick; attack = false; }
          if (hp < 100 && tick - damageTick >= 12) trail = hp; render(); } },
        getSnapshot() { return { schemaVersion: 1, tick, seed: 1, sceneId: 'arena', phase, metrics: { hp }, recentEvents: [], objects:
          ['hero','rival'].map((objectId, i) => ({ sceneId: 'arena', objectId, kind: 'fighter', label: objectId, screenBounds: { x:(145 + 110*i)/420, y:74/300, w:60/420, h:110/300 } })) }; },
      };
    })()`);
    const probe = ExperienceProbeSchema.parse({ action: "Strike", expected: "Defender takes damage", metric: { name: "hp", equals: 62 }, desktop: [{ type: "key", code: "KeyJ", holdMs: 50 }], mobile: [{ type: "tap", at: { x: 0.5, y: 0.7 } }] });
    const profile: PlaytestProfile = { engineId: "phaser-2d", defaultSceneId: "arena", defaultSeed: 1, requiresWebGL: false, requiresPressMakeHook: true,
      bootTimeoutMs: 1000, viewports: [viewport], mandatoryAssertions: [], experienceProbe: probe, uiCraftProfile: "fighting-ui-v1",
      fighterUiEvidence: { fighterIds: ["hero", "rival"], defenderHpMetric: "hp", defenderHudId: "p2" } };
    const cdp = await page.context().newCDPSession(page);
    const collect = async () => {
      const capture = await collectUiCraftFrames({ profile, viewport: "desktop", seed: 1, evaluate: script => page.evaluate(script),
        capture: () => page.screenshot(), startGameplay: () => page.locator("[data-pressmake-start]").click(), verifiedCombatInput: true,
        replayRepresentativeAction: async input => { await replayExperience(input, viewport, { send: (method, params) => cdp.send(method, params),
          evaluate: script => page.evaluate(script), readSnapshot: () => readSnapshot(page), pause: ms => page.waitForTimeout(ms) }, []); },
      });
      // Same-pass integrity: playingInput keeps pre-hit tick & SHA, NOT hold frame tick & SHA!
      const playingInput = capture.viewports.find(v => v.phase === "playing");
      const beforeFrame = capture.frames.find(f => f.role === "before-hit");
      const holdFrame = capture.frames.find(f => f.role === "hold");
      if (playingInput && beforeFrame && holdFrame) {
        expect(playingInput.tick).toBe(beforeFrame.tick);
        expect(playingInput.screenshotSha256Hex).toBe(beforeFrame.sha256Hex);
        expect(playingInput.tick).not.toBe(holdFrame.tick);
        expect(playingInput.fighterHudTrace?.holdFrame.tick).toBe(holdFrame.tick);
        expect(playingInput.fighterHudTrace?.holdFrame.screenshotSha256Hex).toBe(holdFrame.sha256Hex);
      }
      const refFor = (sha?: string) => {
        const f = capture.frames.find(item => item.sha256Hex === sha);
        return f ? `frames/${f.role}.png` : undefined;
      };
      const inputs = capture.viewports.map(view => {
        const timerRef = refFor(view.roundTimer?.screenshotSha256Hex);
        return {
          ...view,
          frames: capture.frames.filter(f => view.phase === "menu" ? f.role.startsWith("title") : !f.role.startsWith("title")).map(({ png: _image, ...frame }) => ({ ...frame, path: `frames/${frame.role}.png` })),
          ...(view.roundTimer ? { roundTimer: { ...view.roundTimer, ...(timerRef ? { screenshotRef: timerRef } : {}) } } : {}),
        };
      });
      return evaluateUiCraftAudit({ viewports: inputs, profile: "fighting-ui-v1", requiredViewports: ["desktop"] });
    };
    const clean = await collect();
    expect(clean).toMatchObject({ policyVersion: "ui-craft-v2", status: "measured", verdict: "pass", findings: [] });
    expect(clean.viewports.find(v => v.phase === "playing")?.measurements).toEqual([
      expect.objectContaining({ id: "desktop_round_timer_center", status: "pass" }),
    ]);

    // Move timer to ~40% of content width -> MUST fail ROUND_TIMER_OFF_CENTER!
    await page.evaluate(`document.querySelector('[data-pm-hud="round-timer"]').style.left = '40%'`);
    const offCenter = await collect();
    expect(offCenter.verdict).toBe("fix_first");
    expect(offCenter.findings.map(f => f.code)).toContain("ROUND_TIMER_OFF_CENTER");
    await page.evaluate(`document.querySelector('[data-pm-hud="round-timer"]').style.left = '50%'`);
    await page.evaluate(`(() => {
      const cover = document.createElement('div');
      cover.id = 'timer-cover';
      cover.style.cssText = 'position:absolute; inset:0 30% auto; height:52px; z-index:4; background:linear-gradient(90deg,#ade,#524)';
      document.body.append(cover);
    })()`);
    const obscuredTimer = await collect();
    expect(obscuredTimer.findings).toContainEqual(expect.objectContaining({
      code: "ROUND_TIMER_OFF_CENTER",
      message: expect.stringContaining("did not paint"),
    }));
    await page.evaluate(`document.querySelector('#timer-cover').remove()`);

    await page.evaluate(`document.querySelector('#cover').hidden = false; document.querySelector('#cover').style.background =
      'linear-gradient(rgba(244, 0, 198, 0.25), rgba(180, 20, 33, 0.25))'`);
    const translucent = await page.evaluate<{ opaqueOverlays: Array<{ target: string }> }>(IN_PAGE_COLLECT_UI_CRAFT_FN);
    expect(translucent.opaqueOverlays.some(overlay => overlay.target === "cover")).toBe(false);
    await page.evaluate("document.querySelector('#cover').style.removeProperty('background')");
    await page.evaluate("window.testCover = true; document.querySelector('[data-pm-hp-trail]').style.opacity = '0'");
    await page.addStyleTag({ content: `button { background:#2563eb; border:0 } button::after { content: '⚡' }` });
    const bad = await collect();
    expect(bad.verdict).toBe("fix_first");
    expect(bad.findings.map(finding => finding.code)).toEqual(expect.arrayContaining([
      "TITLE_FIGHTER_OCCLUSION", "FIGHTER_HUD_RESPONSE_MISSING", "GAME_CONTROL_EMOJI", "GENERIC_PRIMARY_CHROME",
    ]));
    await cdp.detach();
  }));

  it("measures real Three.js skinned fighter body height (excluding weapons/VFX/declared boxes) and mobile first-action hint non-overlap with single same-tick hide-hint pixel diff", async () => withChromium(async browser => {
    const root = path.resolve(import.meta.dirname, "../../three-runtime");
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.route("http://fighter-3d.test/**", async route => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") {
        await route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <script type="importmap">{"imports":{"three":"/three/three.module.js"}}</script>
            <style>
              html,body { margin:0; width:100%; height:100%; overflow:hidden; background:#1c2233; font:600 16px system-ui; }
              canvas { position:fixed; inset:0; }
              [hidden]{ display:none !important; }
              #btn-start { position:absolute; left:16px; bottom:24px; padding:10px 18px; background:#7d2621; color:#fff; border:2px solid #ffd898; }
              #p1,#p2 { position:absolute; top:14px; width:120px; height:14px; background:#161823; }
              #p1 { left:10px } #p2 { right:10px }
              [data-pm-hp-fill],[data-pm-hp-trail] { position:absolute; top:0; bottom:0; left:0; }
              [data-pm-hp-fill] { background:#d95d39 } [data-pm-hp-trail] { background:#f1dd98 }
              [data-pm-fighter-portrait] { position:absolute; top:34px; width:20px; height:20px; }
              [data-pm-fighter-portrait=p1] { left:10px } [data-pm-fighter-portrait=p2] { right:10px }
              [data-pm-fighter-portrait] img { width:20px; height:20px; }
              #hint { position:absolute; left:50%; top:78%; transform:translate(-50%,-50%); min-width:190px; text-align:center; padding:8px 14px; background:rgba(18,20,26,0.88); color:#f6f2e8; border:1px solid #c8a96e; pointer-events:none; }
              #occluder { position:absolute; left:0; right:0; top:45%; bottom:0; background:#12151f; }
            </style>
            <button id="btn-start" type="button" data-pressmake-start>Start Duel</button>
            <aside id="hud" hidden>
              <div id="p1" data-pm-hp-bar="p1"></div>
              <div id="p2" data-pm-hp-bar="p2"><div data-pm-hp-trail="p2"></div><div data-pm-hp-fill="p2"></div></div>
              <div data-pm-fighter-portrait="p1"><img></div><div data-pm-fighter-portrait="p2"><img></div>
              <div id="hint" data-pm-first-action-hint="true" data-cue-id="strike-cue">Tap to strike</div>
              <div id="occluder" hidden></div>
            </aside>`,
        });
        return;
      }
      const source = await readFile(path.join(root, "node_modules/three/build", path.basename(file)), "utf8");
      await route.fulfill({ contentType: "application/javascript", body: source });
    });
    await page.goto("http://fighter-3d.test/");
    await page.evaluate(`(async () => {
      const THREE = await import('three');
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      renderer.setPixelRatio(1);
      renderer.setSize(window.innerWidth, window.innerHeight);
      document.body.prepend(renderer.domElement);
      const scene = new THREE.Scene();
      scene.background = new THREE.Color('#232a3d');
      const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 100);
      camera.position.set(0, 1.4, 9.5);
      camera.lookAt(0, 0.9, 0);
      scene.add(new THREE.AmbientLight(0xffffff, 1.1));
      const dir = new THREE.DirectionalLight(0xfff1d6, 1.4);
      dir.position.set(3, 6, 4);
      scene.add(dir);

      const makeSkinnedFighter = (name, xPos, colorHex) => {
        const group = new THREE.Group();
        group.name = name;
        group.position.set(xPos, 0, 0);
        const geo = new THREE.BoxGeometry(0.6, 1.8, 0.4, 2, 12, 2);
        geo.translate(0, 0.9, 0);
        const pos = geo.attributes.position;
        const skinIndices = [];
        const skinWeights = [];
        for (let i = 0; i < pos.count; i++) {
          const y = pos.getY(i);
          const boneIdx = Math.min(11, Math.max(0, Math.floor((y / 1.8) * 11)));
          skinIndices.push(boneIdx, 0, 0, 0);
          skinWeights.push(1, 0, 0, 0);
        }
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
        const bones = [];
        let prev = null;
        for (let b = 0; b < 12; b++) {
          const bone = new THREE.Bone();
          bone.name = 'Bone_' + b;
          bone.position.y = b === 0 ? 0 : 0.15;
          if (prev) prev.add(bone);
          bones.push(bone);
          prev = bone;
        }
        const skeleton = new THREE.Skeleton(bones);
        const body = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: colorHex }));
        body.name = name + '_body';
        body.add(bones[0]);
        body.bind(skeleton);
        group.add(body);
        // Attach a giant tall Weapon_Sword (4.5m tall!) + additive VFX aura to verify they are EXCLUDED from body height!
        const sword = new THREE.Mesh(new THREE.BoxGeometry(0.12, 4.5, 0.12), new THREE.MeshStandardMaterial({ color: 0xffe066 }));
        sword.name = 'Weapon_Sword';
        sword.position.set(0.45, 2.25, 0);
        group.add(sword);
        const aura = new THREE.Mesh(
          new THREE.BoxGeometry(1.4, 3.6, 0.2),
          new THREE.MeshBasicMaterial({ color: 0x66e0ff, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false }),
        );
        aura.name = 'VFX_Aura_Glow';
        aura.position.set(0, 1.8, 0);
        group.add(aura);
        scene.add(group);
        return { group, bones, body };
      };
      const hero = makeSkinnedFighter('hero', -0.45, 0xd96b43);
      const rival = makeSkinnedFighter('rival', 0.45, 0x4b93c9);
      const barrier = new THREE.Mesh(new THREE.BoxGeometry(3, 2.4, 0.12), new THREE.MeshBasicMaterial({ color: 0x645959 }));
      barrier.position.set(0, 1.1, 0.8);
      scene.add(barrier);
      const thumb = document.createElement('canvas');
      thumb.width = 20; thumb.height = 20;
      const tctx = thumb.getContext('2d'); tctx.fillStyle = '#c8a96e'; tctx.fillRect(0, 0, 20, 20);
      for (const img of document.querySelectorAll('img')) img.src = thumb.toDataURL();

      let tick = 0, hp = 100, trail = 100, damageTick = 0, phase = 'menu', attack = false;
      const renderAll = () => {
        const w = window.innerWidth, h = window.innerHeight;
        renderer.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        document.querySelector('#btn-start').hidden = phase !== 'menu';
        document.querySelector('#hud').hidden = phase !== 'playing';
        barrier.visible = phase === 'playing' && Boolean(window.__pmCoverFighters);
        document.querySelector('[data-pm-hp-fill]').style.width = hp + '%';
        document.querySelector('[data-pm-hp-trail]').style.width = trail + '%';
        hero.bones[6].rotation.z = attack || damageTick > 0 ? 0.55 : 0;
        rival.bones[6].rotation.z = damageTick > 0 ? -0.45 : 0;
        renderer.render(scene, camera);
      };
      window.__pmTestSetCameraZ = (z) => { camera.position.z = z; renderAll(); };
      window.__PRESSMAKE_SCENE_PROBE__ = () => ({
        scene, camera, renderer,
        createAuditRenderTarget: (width, height) => new THREE.WebGLRenderTarget(width, height),
      });
      window.__pmGetGameplayAuditContext = (entry) => entry;
      const restart = (seed, play) => { tick = 0; hp = trail = 100; damageTick = 0; attack = false; phase = play ? 'playing' : 'menu'; renderAll(); };
      document.querySelector('#btn-start').onclick = () => restart(1, true);
      window.addEventListener('pointerdown', (ev) => { if (ev.isTrusted && phase === 'playing') attack = true; });
      window.addEventListener('touchstart', (ev) => { if (ev.isTrusted && phase === 'playing') attack = true; });
      window.__PRESSMAKE__ = {
        setAutomaticStep() {},
        restart,
        step(count) {
          for (let i = 0; i < count; i++) {
            tick++;
            if (attack) { hp = 62; damageTick = tick; attack = false; }
            if (hp < 100 && tick - damageTick >= 12) trail = hp;
            renderAll();
          }
        },
        getSnapshot() {
          // Intentionally report BOGUS oversized declared screenBounds (0.60 height) to prove 3D body check ignores declared boxes!
          return {
            schemaVersion: 1, tick, seed: 1, sceneId: 'arena', phase, metrics: { hp }, recentEvents: [],
            objects: [
              { sceneId: 'arena', objectId: 'hero', kind: 'fighter', label: 'hero', screenBounds: { x: 0.1, y: 0.2, w: 0.3, h: 0.6 } },
              { sceneId: 'arena', objectId: 'rival', kind: 'fighter', label: 'rival', screenBounds: { x: 0.6, y: 0.2, w: 0.3, h: 0.6 } },
            ],
          };
        },
      };
      renderAll();
    })()`);

    const probe = ExperienceProbeSchema.parse({
      action: "Tap strike", expected: "Defender takes damage", metric: { name: "hp", equals: 62 },
      desktop: [{ type: "key", code: "KeyJ", holdMs: 40 }],
      mobile: [{ type: "tap", at: { x: 0.5, y: 0.72 } }],
      "mobile-landscape": [{ type: "tap", at: { x: 0.7, y: 0.72 } }],
    });
    const profile: PlaytestProfile = {
      engineId: "three-3d", defaultSceneId: "arena", defaultSeed: 1, requiresWebGL: true, requiresPressMakeHook: true,
      bootTimeoutMs: 5000, viewports: [MOBILE_PORTRAIT_VIEWPORT_PRESET, MOBILE_LANDSCAPE_VIEWPORT_PRESET],
      mandatoryAssertions: [], experienceProbe: probe, uiCraftProfile: "fighting-ui-v1",
      fighterUiEvidence: { fighterIds: ["hero", "rival"], defenderHpMetric: "hp", defenderHudId: "p2" },
    };
    const cdp = await page.context().newCDPSession(page);
    const runFor = async (vp: typeof MOBILE_PORTRAIT_VIEWPORT_PRESET | typeof MOBILE_LANDSCAPE_VIEWPORT_PRESET) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.evaluate("window.__pmTestSetCameraZ(window.__pmCamZ ?? 9.5)");
      const capture = await collectUiCraftFrames({
        profile, viewport: vp.id, seed: 1,
        evaluate: script => page.evaluate(script),
        capture: () => page.screenshot(),
        startGameplay: () => page.locator("[data-pressmake-start]").click(),
        verifiedCombatInput: true,
        replayRepresentativeAction: async input => {
          await replayExperience(input, vp, {
            send: (method, params) => cdp.send(method, params),
            evaluate: script => page.evaluate(script),
            readSnapshot: () => readSnapshot(page),
            pause: ms => page.waitForTimeout(ms),
          }, []);
        },
      });
      const refFor = (sha?: string) => {
        const found = capture.frames.find(f => f.sha256Hex === sha);
        return found ? `frames/${found.role}.png` : undefined;
      };
      const inputs = capture.viewports.map(view => {
        const heightRef = refFor(view.portraitFighterHeight?.screenshotSha256Hex);
        const hintRef = refFor(view.firstActionHint?.screenshotSha256Hex);
        return {
          ...view,
          frames: capture.frames.filter(f => view.phase === "menu" ? f.role.startsWith("title") : !f.role.startsWith("title")).map(({ png: _p, ...f }) => ({ ...f, path: `frames/${f.role}.png` })),
          ...(view.portraitFighterHeight ? { portraitFighterHeight: { ...view.portraitFighterHeight, ...(heightRef ? { screenshotRef: heightRef } : {}) } } : {}),
          ...(view.firstActionHint ? { firstActionHint: { ...view.firstActionHint, ...(hintRef ? { screenshotRef: hintRef } : {}) } } : {}),
        };
      });
      const report = evaluateUiCraftAudit({ viewports: inputs, profile: "fighting-ui-v1", requiredViewports: [vp.id] });
      return { capture, report };
    };

    // 1. Mobile portrait at z=9.5 (~23% body height) + hint clear at 78% -> PASS with 0 before-hit-no-hint frames!
    await page.evaluate("window.__pmCamZ = 9.5");
    const portraitPass = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitPass.report).toMatchObject({ policyVersion: "ui-craft-v2", status: "measured", verdict: "pass", findings: [] });
    expect(portraitPass.capture.frames.filter(f => f.role === "before-hit-no-hint")).toHaveLength(0);
    const heightM = portraitPass.report.viewports.find(v => v.phase === "playing")?.measurements?.find(m => m.id === "mobile_portrait_fighter_height");
    expect(heightM?.status).toBe("pass");
    expect(heightM?.measuredValue).toBeGreaterThanOrEqual(0.20);
    expect(heightM?.measuredValue).toBeLessThan(0.32); // proves giant 4.5m Weapon_Sword & bogus 60% declared box were EXCLUDED!

    await page.evaluate("window.__pmCoverFighters = true");
    const portraitOccluded = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitOccluded.report.findings).toContainEqual(expect.objectContaining({
      code: "PORTRAIT_FIGHTER_TOO_SMALL",
      measuredValue: 0,
    }));
    expect(portraitOccluded.report.viewports.find(v => v.phase === "playing")?.measurements)
      .toContainEqual(expect.objectContaining({ id: "first_action_hint_non_overlap", status: "missing" }));
    await page.evaluate("window.__pmCoverFighters = false");

    await page.evaluate(`const occluder = document.querySelector('#occluder');
      occluder.style.cssText = 'top:70%; pointer-events:none'; occluder.hidden = false;`);
    const portraitHintCovered = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitHintCovered.capture.frames.filter(f => f.role === "before-hit-no-hint")).toHaveLength(1);
    expect(portraitHintCovered.report.viewports.find(v => v.phase === "playing")?.measurements)
      .toContainEqual(expect.objectContaining({ id: "first_action_hint_non_overlap", status: "missing" }));
    await page.evaluate("document.querySelector('#occluder').hidden = true");

    // 2. Pull camera back to z=16.5 (~13-14% body height) -> FAILS PORTRAIT_FIGHTER_TOO_SMALL despite giant weapon & declared box!
    await page.evaluate("window.__pmCamZ = 16.5");
    const portraitSmall = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitSmall.report.verdict).toBe("fix_first");
    expect(portraitSmall.report.findings.map(f => f.code)).toContain("PORTRAIT_FIGHTER_TOO_SMALL");
    const smallM = portraitSmall.report.viewports.find(v => v.phase === "playing")?.measurements?.find(m => m.id === "mobile_portrait_fighter_height");
    expect(smallM?.status).toBe("fail");
    expect(smallM?.actorId).toMatch(/^(hero|rival)$/);
    expect(smallM?.measuredValue).toBeLessThan(0.18);

    // 3. Restore camera z=9.5, move hint ON TOP of fighters (top=50%) -> triggers AT MOST ONE same-tick hide-hint capture & FAILS FIRST_ACTION_HINT_OVERLAPS_FOCUS!
    await page.evaluate("window.__pmCamZ = 9.5; document.querySelector('#hint').style.top = '50%'");
    const portraitOverlap = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitOverlap.capture.frames.filter(f => f.role === "before-hit-no-hint")).toHaveLength(1);
    expect(portraitOverlap.report.verdict).toBe("fix_first");
    expect(portraitOverlap.report.findings.map(f => f.code)).toContain("FIRST_ACTION_HINT_OVERLAPS_FOCUS");

    // 4. Hide early hint completely -> MUST record missing ("游戏界面未核验"), NEVER pass!
    await page.evaluate("document.querySelector('#hint').style.display = 'none'");
    const portraitMissingHint = await runFor(MOBILE_PORTRAIT_VIEWPORT_PRESET);
    expect(portraitMissingHint.report).toMatchObject({ status: "missing", verdict: "fix_first", noticeZh: "游戏界面未核验" });
    expect(
      portraitMissingHint.report.viewports.find(v => v.phase === "playing")?.measurements?.find(m => m.id === "first_action_hint_non_overlap")?.status,
    ).toBe("missing");

    // 5. Mobile landscape: restore hint clear at bottom (82%) -> PASS; overlapping at 50% -> FAIL!
    await page.evaluate("const h = document.querySelector('#hint'); h.style.display = ''; h.style.top = '86%'");
    const landscapePass = await runFor(MOBILE_LANDSCAPE_VIEWPORT_PRESET);
    expect(landscapePass.report).toMatchObject({ policyVersion: "ui-craft-v2", status: "measured", verdict: "pass", findings: [] });
    expect(landscapePass.capture.frames.filter(f => f.role === "before-hit-no-hint")).toHaveLength(0);

    await page.evaluate("document.querySelector('#hint').style.top = '50%'");
    const landscapeOverlap = await runFor(MOBILE_LANDSCAPE_VIEWPORT_PRESET);
    expect(landscapeOverlap.capture.frames.filter(f => f.role === "before-hit-no-hint")).toHaveLength(1);
    expect(landscapeOverlap.report.verdict).toBe("fix_first");
    expect(landscapeOverlap.report.findings.map(f => f.code)).toContain("FIRST_ACTION_HINT_OVERLAPS_FOCUS");

    await cdp.detach();
  }));

  it("reads a transparent offscreen Three portrait and restores the active cube face and DPR-adjusted viewport", async () => withChromium(async browser => {
    const root = path.resolve(import.meta.dirname, "../../three-runtime");
    const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
    await page.route("http://portrait.test/**", async route => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") {
        await route.fulfill({ contentType: "text/html", body: '<!doctype html><script type="importmap">{"imports":{"three":"/three/three.module.js"}}</script>' });
        return;
      }
      const three = file.startsWith("/three/");
      const source = await readFile(three ? path.join(root, "node_modules/three/build", path.basename(file)) : path.join(root, "src", file.slice(1).replace(/\.js$/, ".ts")), "utf8");
      await route.fulfill({ contentType: "application/javascript", body: three ? source : ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText });
    });
    await page.goto("http://portrait.test/");
    const result = await page.evaluate<{ before: Record<string, unknown>; after: Record<string, unknown> }>(`(async () => {
      const THREE = await import('three');
      const { captureActorPortrait } = await import('/ui-kits/portrait-capture.js');
      const renderer = new THREE.WebGLRenderer({ alpha: true });
      renderer.setPixelRatio(2); renderer.setSize(128, 128);
      document.body.appendChild(renderer.domElement);
      const cube = new THREE.WebGLCubeRenderTarget(64);
      renderer.setRenderTarget(cube, 3, 0); renderer.setViewport(2, 3, 22, 24);
      renderer.setScissor(3, 4, 17, 18); renderer.setScissorTest(true);
      renderer.setClearColor('#234567', 0.39); renderer.toneMapping = THREE.ACESFilmicToneMapping;
      const gl = renderer.getContext();
      const state = () => ({ target: renderer.getRenderTarget() === cube, face: renderer.getActiveCubeFace(),
        viewport: renderer.getCurrentViewport(new THREE.Vector4()).toArray(), scissor: [...gl.getParameter(gl.SCISSOR_BOX)],
        scissorTest: gl.isEnabled(gl.SCISSOR_TEST), clearAlpha: renderer.getClearAlpha(), toneMapping: renderer.toneMapping });
      const actor = new THREE.Group(), aim = new THREE.Object3D();
      aim.name = 'Socket_portraitAim'; aim.position.set(0, 1.35, 0); actor.add(aim);
      const geometry = new THREE.BoxGeometry(.65, 1.8, .48);
      const material = new THREE.MeshStandardMaterial({ color: 0xc77a33 });
      const body = new THREE.Mesh(geometry, material); body.position.y = .9; actor.add(body);
      let sharedDisposals = 0; geometry.addEventListener('dispose', () => sharedDisposals++); material.addEventListener('dispose', () => sharedDisposals++);
      const before = state(); const portrait = captureActorPortrait({ actor, renderer }); const after = state();
      const alpha = portrait.rgba.filter((_, i) => i % 4 === 3);
      renderer.setRenderTarget(null); cube.dispose(); renderer.dispose();
      return { before, after, source: portrait.source, sharedDisposals, hasClear: alpha.some(a => a === 0), hasSubject: alpha.some(a => a > 250) };
    })()`);
    expect(result).toMatchObject({ source: "head-socket", sharedDisposals: 0, hasClear: true, hasSubject: true });
    expect(result.after).toEqual(result.before);
  }));

  it("collects live DOM cardSurfaces in Chromium to flag AI SaaS upgrade cards and pass 9-slice/painted-badge cards + frameless HUD", async () => withChromium(async browser => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const artDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await page.setContent(`<!doctype html>
      <style>
        html,body { margin:0; width:100%; height:100%; background:#0a0f1c; font-family:system-ui; }
        .top-hud { position:fixed; top:12px; left:16px; padding:8px 16px; width:180px; height:60px; background:rgba(15,23,42,0.72); border:1px solid rgba(255,255,255,0.12); border-radius:14px; color:#fff; }
        .saas-row, .craft-row { display:flex; gap:16px; padding:96px 40px 16px; }
        .saas-card {
          width:260px; height:140px; padding:16px; text-align:left;
          background:rgba(15,23,42,0.88); border:1px solid rgba(255,255,255,0.12); border-radius:16px;
          color:#f8fafc; display:flex; flex-direction:column; gap:8px;
        }
        .saas-icon-box {
          width:36px; height:36px; border-radius:8px; background:rgba(255,255,255,0.08);
          border:1px solid rgba(255,255,255,0.12); display:flex; align-items:center; justify-content:center;
        }
        .saas-title { color:#ffffff; font-size:16px; font-weight:700; }
        .saas-desc { color:#94a3b8; font-size:13px; }
        .craft-card {
          position:relative; width:260px; height:140px; padding:16px; text-align:left;
          background:rgba(15,23,42,0.88); border:1px solid rgba(255,255,255,0.12); border-radius:16px;
          color:#f8fafc; display:flex; flex-direction:column; gap:8px;
        }
        .craft-card-skin {
          position:absolute; inset:0; pointer-events:none; border:12px solid transparent;
          border-image-source:url("${artDataUrl}"); border-image-slice:12 fill;
        }
      </style>
      <div class="top-hud" data-pm-hud="wave-score">WAVE 2 · 1,240</div>
      <div class="saas-row" id="saas-modal" role="dialog">
        <button id="saas-upgrade-1" class="upgrade-card saas-card" data-pm-card="upgrade">
          <span class="saas-icon-box"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>
          <span class="saas-title">极速充能</span>
          <span class="saas-desc">技能冷却缩短 20%</span>
        </button>
      </div>
      <div class="craft-row" id="craft-modal">
        <button id="craft-upgrade-1" class="upgrade-card craft-card" data-pm-card="upgrade">
          <div class="pm-ui-skin-layer craft-card-skin" data-pm-decorative="true"></div>
          <span class="saas-title">星门共振</span>
          <span class="saas-desc">光束贯穿并触发电弧</span>
        </button>
        <button id="craft-upgrade-2" class="upgrade-card craft-card" data-pm-card="upgrade">
          <img src="${artDataUrl}" width="44" height="44" alt="badge" />
          <span class="saas-title">陨铁护盾</span>
          <span class="saas-desc">护盾上限 +35</span>
        </button>
      </div>
    `);
    await page.waitForFunction(() => Array.from(document.querySelectorAll("img")).every((img) => img.complete && img.naturalWidth > 0));
    const collected = await page.evaluate<{
      probeDetected: boolean;
      cardSurfaces: Array<{ target: string; hasArtFrameTexture?: boolean; hasPaintedBadgeImage?: boolean; monochromeWireframeSvgCount?: number; hasWireframeIconBox?: boolean }>;
    }>(IN_PAGE_COLLECT_UI_CRAFT_FN);
    expect(collected.probeDetected).toBe(true);
    // Frameless top HUD with data-pm-hud is excluded from cardSurfaces
    expect(collected.cardSurfaces.some((c) => c.target === "wave-score")).toBe(false);
    expect(collected.cardSurfaces).toHaveLength(3);

    const report = evaluateUiCraftAudit({
      profile: "advisory",
      viewports: [{ viewportId: "desktop", phase: "upgrade", cardSurfaces: collected.cardSurfaces as never }],
    });
    expect(report.findings.map((f) => f.code)).toEqual(["IN_GAME_SAAS_CARD_SLOP"]);
    expect(report.findings[0]?.message).toContain("gray wireframe SVG icon box");
  }));
});
