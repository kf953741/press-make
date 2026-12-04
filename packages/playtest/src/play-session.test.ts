import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { PlaytestSessionManager } from "./index.js";

function makeInteractiveTestHtml(opts: {
  exposeDebug?: boolean;
  externalLeak?: boolean;
  withAudio?: boolean;
} = {}): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #0e2438; color: #f8fafc; font-family: sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    .hud-btn { position: fixed; z-index: 10; min-width: 48px; min-height: 44px; padding: 10px 16px; border-radius: 8px; border: 1px solid #38bdf8; background: #0f172a; color: #fff; font-size: 14px; }
    #btn-start { left: 20px; top: 20px; }
    #btn-hud-restart { right: 16px; top: 16px; }
    #btn-upgrade-shield { left: 20px; top: 90px; }
    #touch-boost { right: 20px; bottom: 20px; }
    #hud-status { position: fixed; left: 20px; bottom: 20px; z-index: 9; padding: 6px 10px; background: rgba(15, 23, 42, 0.8); }
  </style>
</head>
<body>
  <canvas id="game" width="640" height="360"></canvas>
  <div id="hud-status">Menu</div>
  <button id="btn-start" class="hud-btn">Start</button>
  <button id="btn-hud-restart" class="hud-btn" hidden>Restart</button>
  <button id="btn-upgrade-shield" class="hud-btn" hidden>Shield Upgrade</button>
  <button id="touch-boost" class="hud-btn" data-touch="boost" hidden>Boost</button>
  <script>
    ${opts.externalLeak ? 'fetch("https://example.invalid/telemetry").catch(() => {});' : ""}
    const qs = new URLSearchParams(window.location.search);
    const initialSeed = Number.parseInt(qs.get("seed") ?? "0", 10) || 0;
    const initialScene = qs.get("scene") || "main";
    const canvas = document.getElementById("game");
    const ctx = canvas.getContext("2d");
    const btnStart = document.getElementById("btn-start");
    const btnRestart = document.getElementById("btn-hud-restart");
    const btnUpgrade = document.getElementById("btn-upgrade-shield");
    const btnBoost = document.getElementById("touch-boost");
    const hudStatus = document.getElementById("hud-status");

    let audioCtx = null;
    function triggerTone(freq) {
      ${
        opts.withAudio
          ? `try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq || 440;
        gain.gain.setValueAtTime(0.22, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.25);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        osc.stop(audioCtx.currentTime + 0.26);
      } catch {}`
          : ""
      }
    }

    const state = {
      phase: "menu",
      sceneId: initialScene,
      tick: 0,
      seed: initialSeed,
      level: 1,
      score: 0,
      playerX: 100,
      playerY: 180,
      dragCount: 0,
      dragDeltaX: 0,
      upgrades: 0,
      boosts: 0,
      recentEvents: [],
    };
    const keys = new Set();

    function syncUi() {
      btnStart.hidden = state.phase !== "menu";
      btnRestart.hidden = state.phase === "menu";
      btnUpgrade.hidden = state.phase !== "upgrade";
      btnBoost.hidden = state.phase !== "playing";
      hudStatus.textContent = "L" + state.level + " " + state.phase + " T" + state.tick;
    }

    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      state.recentEvents.push("start");
      triggerTone(523.25);
      syncUi();
    });

    btnRestart.addEventListener("click", () => {
      state.phase = "playing";
      state.tick = 0;
      state.level = 1;
      state.score = 0;
      state.playerX = 100;
      state.playerY = 180;
      state.upgrades = 0;
      state.boosts = 0;
      state.recentEvents.push("restart");
      syncUi();
    });

    btnUpgrade.addEventListener("click", () => {
      state.upgrades += 1;
      state.phase = "playing";
      state.recentEvents.push("upgrade_shield");
      triggerTone(659.25);
      syncUi();
    });

    btnBoost.addEventListener("click", () => {
      state.boosts += 1;
      state.playerX += 25;
      state.recentEvents.push("touch_boost");
      triggerTone(784);
      syncUi();
    });

    window.addEventListener("keydown", (e) => { keys.add(e.code); });
    window.addEventListener("keyup", (e) => { keys.delete(e.code); });

    let pointerStart = null;
    canvas.addEventListener("pointerdown", (e) => { pointerStart = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener("pointerup", (e) => {
      if (pointerStart) {
        state.dragCount += 1;
        state.dragDeltaX += Math.round(e.clientX - pointerStart.x);
        pointerStart = null;
      }
    });

    function renderFrame() {
      const w = canvas.width;
      const h = canvas.height;
      const pulse = (state.tick % 60) / 60;
      ctx.fillStyle = state.level >= 2 ? "#2b193d" : "#0e2438";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#38bdf8";
      ctx.fillRect(0, Math.round(h * 0.68), w, Math.round(h * 0.32));
      const boxX = (state.playerX + state.tick * 4) % (w - 40);
      const boxY = Math.round(state.playerY + Math.sin(pulse * Math.PI * 2) * 35);
      ctx.fillStyle = state.upgrades > 0 ? "#facc15" : "#f97316";
      ctx.fillRect(boxX, boxY, 44, 44);
    }

    function stepOnce(input) {
      state.tick += 1;
      if (keys.has("ArrowRight") || keys.has("KeyD") || (input && input.right)) {
        state.playerX += 6;
      }
      if (keys.has("ArrowLeft") || keys.has("KeyA") || (input && input.left)) {
        state.playerX -= 6;
      }
      if (state.phase === "playing") {
        state.score += 1;
      }
    }

    function loop() {
      if (state.phase === "playing") {
        stepOnce();
      }
      renderFrame();
      syncUi();
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      isReady: () => true,
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: state.sceneId,
          tick: state.tick,
          seed: state.seed,
          metrics: {
            level: state.level,
            score: state.score,
            playerX: state.playerX,
            playerY: state.playerY,
            dragCount: state.dragCount,
            dragDeltaX: state.dragDeltaX,
            upgrades: state.upgrades,
            boosts: state.boosts,
          },
          recentEvents: state.recentEvents.slice(-10),
          objects: [],
        };
      },
      ${
        opts.exposeDebug
          ? `debug: {
        reset(nextSeed) {
          if (typeof nextSeed === "number" && Number.isSafeInteger(nextSeed)) state.seed = nextSeed;
          state.phase = "playing";
          state.tick = 0;
          state.level = 1;
          state.score = 0;
          syncUi();
          return { ok: true };
        },
        setSeed(nextSeed) {
          state.seed = Number(nextSeed);
          return state.seed;
        },
        step(ticks, input) {
          const count = Math.max(1, Math.min(200, Number(ticks) || 1));
          for (let i = 0; i < count; i += 1) stepOnce(input);
          renderFrame();
          syncUi();
          return state.tick;
        },
        warp(target) {
          if (target && typeof target === "object") {
            if (typeof target.level === "number") state.level = target.level;
            if (typeof target.phase === "string") state.phase = target.phase;
          }
          state.recentEvents.push("debug_warp");
          renderFrame();
          syncUi();
          return { level: state.level, phase: state.phase };
        },
      },`
          : ""
      }
    };
  </script>
</body>
</html>`;
}

async function buildHtmlArtifact(dir: string, html: string): Promise<BuiltArtifact> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    files: [
      {
        path: "index.html",
        bytes,
        sha256Hex: sha256Hex(html),
        contentType: "text/html; charset=utf-8",
      },
    ],
    totalBytes: bytes,
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir: dir,
    durationMs: 5,
    warnings: [],
  };
}

describe("PlaytestSessionManager — interactive multi-turn Chromium QA", () => {
  let tmpRoot: string;
  const managers: PlaytestSessionManager[] = [];

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-play-session-test-"));
  });

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.closeAll().catch(() => {});
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("supports open -> act (click/key/drag/debug/viewport) -> inspect -> burst capture -> close in real Chromium", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-debug"),
      makeInteractiveTestHtml({ exposeDebug: true, withAudio: true }),
    );
    const manager = new PlaytestSessionManager({ maxSessions: 2 });
    managers.push(manager);

    const opened = await manager.open({
      artifact,
      viewport: "desktop",
      seed: 7,
      sceneId: "arena",
    });
    expect(opened.sessionId).toMatch(/^ps-/);
    expect(opened.viewport).toBe("desktop");
    expect(opened.consoleErrors).toEqual([]);
    expect(opened.pageErrors).toEqual([]);
    expect(opened.snapshot?.phase).toBe("menu");
    expect(opened.snapshot?.seed).toBe(7);
    expect(opened.snapshot?.sceneId).toBe("arena");
    expect(opened.interactiveElements.map((el) => el.selector)).toContain("#btn-start");
    expect(opened.interactiveElements.map((el) => el.selector)).not.toContain("#btn-hud-restart");

    // 1) Click Start by label, hold ArrowRight key, drag on canvas, and debug warp to level 2 upgrade
    const act1 = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", label: "Start" },
        { type: "key", code: "ArrowRight", holdMs: 240 },
        { type: "drag", fromX: 0.2, fromY: 0.5, toX: 0.65, toY: 0.5, steps: 6 },
        { type: "wait", ms: 120 },
        { type: "debug", command: "warp", level: 2, phase: "upgrade" },
      ],
    });
    expect(act1.actionResults.every((r) => r.ok)).toBe(true);
    expect(act1.actionResults.at(-1)?.debugSupported).toBe(true);
    expect(act1.snapshot?.phase).toBe("upgrade");
    expect(act1.snapshot?.metrics.level).toBe(2);
    expect(Number(act1.snapshot?.metrics.playerX)).toBeGreaterThan(100);
    expect(Number(act1.snapshot?.metrics.dragCount)).toBeGreaterThanOrEqual(1);
    expect(Number(act1.snapshot?.metrics.dragDeltaX)).toBeGreaterThan(100);
    expect(act1.interactiveElements.map((el) => el.selector)).toContain("#btn-upgrade-shield");

    // 2) Click upgrade button by selector, switch viewport to mobile, tap touch boost
    const act2 = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", selector: "#btn-upgrade-shield" },
        { type: "viewport", viewport: "mobile" },
        { type: "wait", ms: 80 },
        { type: "click", selector: "#touch-boost" },
      ],
    });
    expect(act2.actionResults.every((r) => r.ok)).toBe(true);
    expect(act2.viewport).toBe("mobile");
    expect(act2.snapshot?.phase).toBe("playing");
    expect(act2.snapshot?.metrics.upgrades).toBe(1);
    expect(act2.snapshot?.metrics.boosts).toBe(1);

    // 3) Inspect DOM layout audit + host audio probe
    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.viewport).toBe("mobile");
    expect(inspected.uiLayoutAudit?.probeDetected).toBe(true);
    expect(inspected.uiLayoutAudit?.passed).toBe(true);
    expect(inspected.hostAudio).toBeDefined();
    expect(inspected.hostAudio!.contextsCreated).toBeGreaterThanOrEqual(1);
    expect(inspected.hostAudio!.peak).toBeGreaterThan(0.005);

    // 4) Burst capture 3 frames and verify motion delta & visual metrics
    const captured = await manager.capture({
      sessionId: opened.sessionId,
      burstCount: 3,
      intervalMs: 140,
    });
    expect(captured.frames).toHaveLength(3);
    expect(Buffer.isBuffer(captured.buffer)).toBe(true);
    expect(captured.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(captured.visualMetrics.width).toBe(390);
    expect(captured.visualMetrics.height).toBe(844);
    expect(captured.visualMetrics.distinctColorBins).toBeGreaterThanOrEqual(3);
    expect(captured.motionDeltas).toHaveLength(2);
    expect(captured.motionDeltas.some((delta) => delta > 0)).toBe(true);

    // 5) Close and ensure idempotency + post-close guard
    const closed = await manager.close({ sessionId: opened.sessionId });
    expect(closed).toEqual({ sessionId: opened.sessionId, closed: true });
    expect(manager.listSessionIds()).toEqual([]);
    await expect(
      manager.act({ sessionId: opened.sessionId, actions: [{ type: "wait", ms: 50 }] }),
    ).rejects.toThrow(/unknown or closed/i);
    await expect(manager.close({ sessionId: opened.sessionId })).resolves.toEqual({
      sessionId: opened.sessionId,
      closed: false,
    });
  }, 45_000);

  it("returns debugSupported: false safely when __PRESSMAKE__.debug is absent and blocks outbound egress", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-nodebug"),
      makeInteractiveTestHtml({ exposeDebug: false, externalLeak: true }),
    );
    const manager = new PlaytestSessionManager();
    managers.push(manager);

    const opened = await manager.open({ artifact, viewport: "desktop" });
    expect(opened.consoleErrors.some((e) => /Blocked external|Content Security Policy|Refused to/i.test(e))).toBe(true);

    const actRes = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "debug", command: "warp", level: 3 },
        { type: "click", x: 0.04, y: 0.05 },
      ],
    });
    expect(actRes.actionResults[0]).toMatchObject({
      index: 0,
      type: "debug",
      ok: false,
      debugSupported: false,
    });
    expect(actRes.actionResults[1]?.ok).toBe(true);
  }, 30_000);

  it("aborts a pending debug hook and releases its Chromium and HTTP session", async () => {
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "pending-debug"), makeInteractiveTestHtml().replace(
      "</body>",
      '<script>window.__PRESSMAKE__.debug = { step: () => new Promise(() => {}) };</script></body>',
    ));
    const closed = vi.fn();
    const manager = new PlaytestSessionManager({ maxSessions: 1, onSessionClosed: closed });
    managers.push(manager);
    const opened = await manager.open({ artifact });
    const cancel = new AbortController();
    const action = manager.act({
      sessionId: opened.sessionId,
      actions: [{ type: "debug", command: "step" }],
      signal: cancel.signal,
    });
    const cancelled = expect(action).rejects.toMatchObject({ name: "AbortError" });
    await new Promise(resolve => setTimeout(resolve, 100));
    await expect(manager.open({ artifact })).rejects.toThrow(/currently busy/);
    cancel.abort();
    await cancelled;
    expect(manager.listSessionIds()).toEqual([]);
    expect(closed).toHaveBeenCalledExactlyOnceWith(opened.sessionId);
    await expect(fetch(opened.url)).rejects.toThrow();
  });

  it("enforces maxSessions LRU eviction, idle TTL pruning, and AbortSignal closeAll cleanup", async () => {
    const artifact = await buildHtmlArtifact(
      path.join(tmpRoot, "game-limits"),
      makeInteractiveTestHtml({ exposeDebug: true }),
    );
    let nowMs = 1_000_000;
    const closedEvents: string[] = [];
    const controller = new AbortController();
    const manager = new PlaytestSessionManager({
      maxSessions: 2,
      idleTtlMs: 5_000,
      now: () => nowMs,
      signal: controller.signal,
      onSessionClosed: (id) => closedEvents.push(id),
    });
    managers.push(manager);

    const s1 = await manager.open({ artifact });
    nowMs += 100;
    const s2 = await manager.open({ artifact });
    nowMs += 100;
    // Touch s1 so s2 becomes oldest idle
    await manager.act({ sessionId: s1.sessionId, actions: [{ type: "wait", ms: 20 }] });
    nowMs += 100;

    // Opening s3 should evict s2 (oldest idle)
    const s3 = await manager.open({ artifact });
    expect(closedEvents).toContain(s2.sessionId);
    expect(manager.listSessionIds()).toEqual([s1.sessionId, s3.sessionId]);

    // Advance past idleTtlMs for s1 & s3 -> pruneIdleSessions closes both
    nowMs += 6_000;
    const pruned = await manager.pruneIdleSessions();
    expect(pruned.sort()).toEqual([s1.sessionId, s3.sessionId].sort());
    expect(manager.listSessionIds()).toEqual([]);

    // Re-open and abort manager signal -> automatic closeAll
    const s4 = await manager.open({ artifact });
    expect(manager.listSessionIds()).toEqual([s4.sessionId]);
    controller.abort();
    await vi.waitFor(() => {
      expect(manager.listSessionIds()).toEqual([]);
    });
  }, 45_000);

  it("supports native mobile touch open + touch drag and inspects 3D sceneAudit when __PRESSMAKE_SCENE_PROBE__ is present", async () => {
    const mobileHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; touch-action: none; }
    #btn-start { position: fixed; left: 20px; top: 20px; min-width: 56px; min-height: 44px; z-index: 10; }
  </style>
</head>
<body>
  <canvas id="gl" width="390" height="844"></canvas>
  <button id="btn-start">Play</button>
  <script>
    const canvas = document.getElementById("gl");
    const gl = canvas.getContext("webgl2");
    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, "#version 300 es\\nin vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0); }");
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, "#version 300 es\\nprecision mediump float; out vec4 o; void main(){ o = vec4(0.2,0.7,0.9,1.0); }");
      gl.compileShader(fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5,-0.5, 0.5,-0.5, 0.0,0.5]), gl.STATIC_DRAW);
      gl.useProgram(prog);
      const loc = gl.getAttribLocation(prog, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.clearColor(0.08, 0.14, 0.24, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    const state = { phase: "menu", tick: 0, touchMoves: 0, touchedStart: false };
    const btn = document.getElementById("btn-start");
    btn.addEventListener("touchstart", () => { state.touchedStart = true; });
    btn.addEventListener("click", () => { state.phase = "playing"; btn.hidden = true; });
    canvas.addEventListener("touchmove", () => { state.touchMoves += 1; });

    const mesh = {
      type: "Mesh",
      isMesh: true,
      name: "HeroShip",
      visible: true,
      castShadow: true,
      receiveShadow: true,
      geometry: { type: "BoxGeometry", attributes: { position: { count: 24 } } },
      material: { type: "MeshStandardMaterial", isMeshStandardMaterial: true },
      children: [],
      parent: null,
    };
    const scene = { type: "Scene", visible: true, children: [mesh], parent: null };
    mesh.parent = scene;
    window.__PRESSMAKE_SCENE_PROBE__ = {
      scene,
      camera: { type: "PerspectiveCamera", isCamera: true, position: { x: 0, y: 2, z: 6 }, projectionMatrix: { elements: [1,0,0,0, 0,1,0,0, 0,0,-1,-1, 0,0,-0.2,0] }, matrixWorldInverse: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,-6,1] } },
      renderer: { domElement: canvas, shadowMap: { enabled: true }, getContext: () => gl },
    };
    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: "gl-stage",
          tick: state.tick,
          seed: 1,
          metrics: { touchMoves: state.touchMoves, touchedStart: state.touchedStart },
          recentEvents: [],
          objects: [],
        };
      },
    };
  </script>
</body>
</html>`;
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "game-mobile-gl"), mobileHtml);
    const manager = new PlaytestSessionManager();
    managers.push(manager);

    const opened = await manager.open({ artifact, viewport: "mobile", requiresWebGL: true });
    expect(opened.viewport).toBe("mobile");

    const acted = await manager.act({
      sessionId: opened.sessionId,
      actions: [
        { type: "click", selector: "#btn-start" },
        { type: "drag", fromX: 0.3, fromY: 0.7, toX: 0.7, toY: 0.4, steps: 5 },
      ],
    });
    expect(acted.actionResults.every((r) => r.ok)).toBe(true);
    expect(acted.snapshot?.phase).toBe("playing");
    expect(acted.snapshot?.metrics.touchedStart).toBe(true);
    expect(Number(acted.snapshot?.metrics.touchMoves)).toBeGreaterThanOrEqual(1);

    const inspected = await manager.inspect({ sessionId: opened.sessionId });
    expect(inspected.uiLayoutAudit?.probeDetected).toBe(true);
    expect(inspected.sceneAudit?.probeDetected).toBe(true);
    expect(inspected.sceneAudit?.viewportId).toBe("mobile");
    expect(inspected.sceneAudit?.visibleShadowCasterCount).toBe(1);
  }, 30_000);
});
