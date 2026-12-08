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
    </style><canvas width="420" height="300"></canvas><div id="cover" hidden></div>
    <button type="button" data-pressmake-start>Start<span hidden>🔥</span></button>
    <aside hidden><div id="p1" data-pm-hp-bar="p1"></div><div id="p2" data-pm-hp-bar="p2">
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
      const inputs = capture.viewports.map(view => ({ ...view, frames: capture.frames.map(({ png: _image, ...frame }) => ({ ...frame, path: `frames/${frame.role}.png` })) }));
      return evaluateUiCraftAudit({ viewports: inputs, profile: "fighting-ui-v1", requiredViewports: ["desktop"] });
    };
    const clean = await collect();
    expect(clean).toMatchObject({ status: "measured", verdict: "pass", findings: [] });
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
});
