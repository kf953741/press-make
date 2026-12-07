import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { resolveChromiumBinary } from "./browser.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

declare global {
  interface Window {
    __nativeMuted(element: HTMLMediaElement): boolean;
  }
}

async function buildHtmlArtifact(outDir: string, html: string): Promise<BuiltArtifact> {
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "index.html"), html, "utf8");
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
    outDir,
    durationMs: 2,
    warnings: [],
  };
}

describe("SealedArtifactServer — desktop-preview audio mute guard", () => {
  const tempDirs: string[] = [];
  const servers: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close().catch(() => {});
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("mutes WebAudio and HTMLMediaElements on ?pm_muted=1, toggles live via verified pm:preview:setMuted, and leaves playtest/lan-preview untouched", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-mute-guard-"));
    tempDirs.push(tmpRoot);

    const gameHtml = `<!doctype html>
<html>
<head><title>Mute Guard Test</title></head>
<body>
  <audio id="bgm"></audio>
  <audio id="premuted" muted></audio>
  <audio id="mutedWhileGuard"></audio>
  <video id="clip"></video>
  <canvas id="game" width="160" height="90"></canvas>
  <script>
    window.__pageNonce = Math.random().toString(36).slice(2);
    window.__ctx = new AudioContext();
    window.__ctx.resume();
    window.__gamePausedCtx = new AudioContext();
    window.__gamePausedCtx.suspend();
    window.__closedCtx = new AudioContext();
    window.__closedCtx.close();
    window.__detachedAudio = new Audio();
    window.__detachedAudio.muted = false;
    window.__detachedMutedAudio = new Audio();
    window.__detachedMutedAudio.muted = true;
    window.__PRESSMAKE__ = { isReady: async () => true, getSnapshot: () => ({ tick: 1 }) };
    document.getElementById("game").getContext("2d").fillRect(0, 0, 160, 90);
    document.getElementById("bgm").muted = false;
    document.getElementById("mutedWhileGuard").muted = true;
    window.__appendLateAudio = () => {
      const el = document.createElement("audio");
      el.id = "late";
      document.body.appendChild(el);
      return el.muted;
    };
  </script>
</body>
</html>`;

    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "dist"), gameHtml);

    // 1. Verify playtest and lan-preview modes remain 100% untouched (no guard injected or served)
    const playtestServer: SealedArtifactServer = await startSealedArtifactServer(artifact, {
      mode: "playtest",
    });
    servers.push(playtestServer);
    const playtestHtml = await (await fetch(`${playtestServer.baseUrl}/`)).text();
    expect(playtestHtml).not.toContain("__pm_preview_guard.js");
    expect((await fetch(`${playtestServer.baseUrl}/__pm_preview_guard.js`)).status).toBe(404);

    const lanServer: SealedArtifactServer = await startSealedArtifactServer(artifact, {
      mode: "lan-preview",
      bindHost: "127.0.0.1",
    });
    servers.push(lanServer);
    const lanHtml = await (await fetch(`${lanServer.baseUrl}/`)).text();
    expect(lanHtml).not.toContain("__pm_preview_guard.js");
    expect((await fetch(`${lanServer.baseUrl}/__pm_preview_guard.js`)).status).toBe(404);

    // 2. Start trusted parent server + desktop-preview server
    let desktopServer!: SealedArtifactServer;
    const parentHttp: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <script>
          window.__muteAcks = [];
          window.__readyFrames = [];
          window.addEventListener("message", (ev) => {
            if (ev.data && ev.data.type === "pm:preview:muteAck") {
              window.__muteAcks.push({ origin: ev.origin, data: ev.data });
            }
            if (ev.data?.type === "pm:preview:frameReady") window.__readyFrames.push(ev.data);
          });
        </script>
        <iframe id="stage" src="${desktopServer.baseUrl}/?pm_muted=1"></iframe>
      </body></html>`);
    });
    await new Promise<void>((resolve) => parentHttp.listen(0, "127.0.0.1", () => resolve()));
    servers.push({
      close: () =>
        new Promise<void>((resolve, reject) => {
          parentHttp.close((err) => (err ? reject(err) : resolve()));
          parentHttp.closeAllConnections();
        }),
    });
    const addr = parentHttp.address();
    const parentPort = typeof addr === "object" && addr ? addr.port : 0;
    const parentOrigin = `http://127.0.0.1:${parentPort}`;

    desktopServer = await startSealedArtifactServer(artifact, {
      mode: "desktop-preview",
      frameAncestorsOrigin: parentOrigin,
      bridgeNonce: "a".repeat(32),
    });
    servers.push(desktopServer);

    const guardRes = await fetch(`${desktopServer.baseUrl}/__pm_preview_guard.js`);
    expect(guardRes.status).toBe(200);
    const guardJs = await guardRes.text();
    expect(guardJs).toContain("pm:preview:setMuted");
    expect(guardJs).toContain("pm:preview:muteAck");
    expect(guardJs).toContain("suspendedByPreviewGuard");
    expect(guardJs).toContain("gameMuted");
    expect(guardJs).toContain("pm_muted");

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"],
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        const nativeGet = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "muted")!.get!;
        window.__nativeMuted = (element) => nativeGet.call(element);
      });
      await page.goto(`${parentOrigin}/`, { waitUntil: "load" });
      const iframe = page.frames().find((f) => f.url().startsWith(desktopServer.baseUrl));
      expect(iframe).toBeDefined();

      // Wait briefly for AudioContext suspend promise to settle
      await page.waitForTimeout(150);

      const initialState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        gamePausedCtxState: (window as unknown as { __gamePausedCtx: AudioContext }).__gamePausedCtx.state,
        closedCtxState: (window as unknown as { __closedCtx: AudioContext }).__closedCtx.state,
        bgmMuted: window.__nativeMuted((document.getElementById("bgm") as HTMLAudioElement)),
        premutedMuted: window.__nativeMuted((document.getElementById("premuted") as HTMLAudioElement)),
        mutedWhileGuardMuted: window.__nativeMuted((document.getElementById("mutedWhileGuard") as HTMLAudioElement)),
        clipMuted: window.__nativeMuted((document.getElementById("clip") as HTMLVideoElement)),
        detachedMuted: window.__nativeMuted((window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio),
        detachedIntentionallyMuted: window.__nativeMuted((window as unknown as { __detachedMutedAudio: HTMLAudioElement }).__detachedMutedAudio),
      }));
      expect(initialState.ctxState).toBe("suspended");
      expect(initialState.gamePausedCtxState).toBe("suspended");
      expect(initialState.closedCtxState).toBe("closed");
      expect(initialState.bgmMuted).toBe(true);
      expect(initialState.premutedMuted).toBe(true);
      expect(initialState.mutedWhileGuardMuted).toBe(true);
      expect(initialState.clipMuted).toBe(true);
      expect(initialState.detachedMuted).toBe(true);
      expect(initialState.detachedIntentionallyMuted).toBe(true);

      // Dynamically inserted <audio> while muted must be muted automatically via MutationObserver
      await iframe!.evaluate(() => (window as unknown as { __appendLateAudio: () => boolean }).__appendLateAudio());
      await page.waitForTimeout(50);
      expect(await iframe!.evaluate(() => window.__nativeMuted((document.getElementById("late") as HTMLAudioElement)))).toBe(true);

      // Untrusted message (same-window source, not window.parent) and wrong protocolVersion must be ignored!
      await iframe!.evaluate(() => {
        window.postMessage({ type: "pm:preview:setMuted", protocolVersion: 1, nonce: "a".repeat(32), requestSeq: 1, muted: false }, "*");
      });
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 2, nonce: "a".repeat(32), requestSeq: 1, muted: false },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(100);
      expect(
        await iframe!.evaluate(() => ({
          ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
          bgmMuted: window.__nativeMuted((document.getElementById("bgm") as HTMLAudioElement)),
        })),
      ).toEqual({ ctxState: "suspended", bgmMuted: true });

      // Trusted parent postMessage unmutes live WITHOUT reloading the iframe!
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 1, nonce: "a".repeat(32), requestSeq: 1, muted: false },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(150);

      const unmutedState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        gamePausedCtxState: (window as unknown as { __gamePausedCtx: AudioContext }).__gamePausedCtx.state,
        closedCtxState: (window as unknown as { __closedCtx: AudioContext }).__closedCtx.state,
        bgmMuted: window.__nativeMuted((document.getElementById("bgm") as HTMLAudioElement)),
        premutedMuted: window.__nativeMuted((document.getElementById("premuted") as HTMLAudioElement)),
        mutedWhileGuardMuted: window.__nativeMuted((document.getElementById("mutedWhileGuard") as HTMLAudioElement)),
        clipMuted: window.__nativeMuted((document.getElementById("clip") as HTMLVideoElement)),
        detachedMuted: window.__nativeMuted((window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio),
        detachedIntentionallyMuted: window.__nativeMuted((window as unknown as { __detachedMutedAudio: HTMLAudioElement }).__detachedMutedAudio),
        lateMuted: window.__nativeMuted((document.getElementById("late") as HTMLAudioElement)),
      }));
      expect(unmutedState.nonce).toBe(initialState.nonce);
      expect(unmutedState.ctxState).toBe("running");
      // Game-paused and closed AudioContexts MUST NEVER be woken by preview unmute!
      expect(unmutedState.gamePausedCtxState).toBe("suspended");
      expect(unmutedState.closedCtxState).toBe("closed");
      // Original HTMLMediaElement mute intent MUST be faithfully restored
      expect(unmutedState.bgmMuted).toBe(false);
      expect(unmutedState.premutedMuted).toBe(true);
      expect(unmutedState.mutedWhileGuardMuted).toBe(true);
      expect(unmutedState.clipMuted).toBe(false);
      expect(unmutedState.detachedMuted).toBe(false);
      expect(unmutedState.detachedIntentionallyMuted).toBe(true);
      expect(unmutedState.lateMuted).toBe(false);

      // Verified pm:preview:muteAck must be posted back to window.parent with exact origin!
      const unmuteAcks = await page.evaluate(
        () => (window as unknown as { __muteAcks: Array<{ origin: string; data: unknown }> }).__muteAcks,
      );
      expect(unmuteAcks).toHaveLength(1);
      expect(unmuteAcks[0]).toEqual({
        origin: desktopServer.baseUrl,
        data: {
          type: "pm:preview:muteAck",
          protocolVersion: 1,
          nonce: "a".repeat(32),
          requestSeq: 1,
          muted: false,
          awaitingGesture: false,
        },
      });

      // Trusted parent postMessage re-mutes live WITHOUT reloading!
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 1, nonce: "a".repeat(32), requestSeq: 2, muted: true },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(150);

      const remutedState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        bgmMuted: window.__nativeMuted((document.getElementById("bgm") as HTMLAudioElement)),
        detachedMuted: window.__nativeMuted((window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio),
      }));
      expect(remutedState.nonce).toBe(initialState.nonce);
      expect(remutedState.ctxState).toBe("suspended");
      expect(remutedState.bgmMuted).toBe(true);
      expect(remutedState.detachedMuted).toBe(true);

      const allAcks = await page.evaluate(
        () => (window as unknown as { __muteAcks: Array<{ origin: string; data: unknown }> }).__muteAcks,
      );
      expect(allAcks).toHaveLength(2);
      expect(allAcks[1]).toEqual({
        origin: desktopServer.baseUrl,
        data: {
          type: "pm:preview:muteAck",
          protocolVersion: 1,
          nonce: "a".repeat(32),
          requestSeq: 2,
          muted: true,
          awaitingGesture: false,
        },
      });

      // Reload-free frame confirmation requires actual drawn pixels as well as a ready hook.
      await page.evaluate((targetOrigin) => {
        const target = (document.getElementById("stage") as HTMLIFrameElement).contentWindow!;
        target.postMessage({ type: "pm:preview:checkFrame", protocolVersion: 1, nonce: "a".repeat(32) }, targetOrigin);
      }, desktopServer.baseUrl);
      expect(await page.evaluate(() => Reflect.get(window, "__readyFrames"))).toEqual([]);
      await iframe!.evaluate(() => {
        const ctx = (document.getElementById("game") as HTMLCanvasElement).getContext("2d")!;
        ctx.fillStyle = "white";
        ctx.fillRect(20, 20, 80, 56);
      });
      await page.waitForFunction(() => Reflect.get(window, "__readyFrames").length === 1);
      expect(await page.evaluate(() => Reflect.get(window, "__readyFrames"))).toEqual([{
        type: "pm:preview:frameReady", protocolVersion: 1, nonce: "a".repeat(32), artifactDigestHex: artifact.artifactDigestHex,
      }]);

      // A late command carrying the previous request sequence leaves the latest mute intact.
      await page.evaluate((targetOrigin) => {
        (document.getElementById("stage") as HTMLIFrameElement).contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 1, nonce: "a".repeat(32), requestSeq: 1, muted: false }, targetOrigin,
        );
      }, desktopServer.baseUrl);
      expect(await iframe!.evaluate(() => window.__nativeMuted(document.getElementById("bgm") as HTMLAudioElement))).toBe(true);
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("never wakes never-started/game-paused/closed AudioContexts, restores gameMuted, and reports awaitingGesture in pm:preview:muteAck", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-mute-guard-vm-"));
    tempDirs.push(tmpRoot);
    const artifact = await buildHtmlArtifact(path.join(tmpRoot, "dist"), "<!doctype html><html><head></head><body></body></html>");
    const parentOrigin = "http://127.0.0.1:43210";
    const desktopServer = await startSealedArtifactServer(artifact, {
      mode: "desktop-preview",
      frameAncestorsOrigin: parentOrigin,
      bridgeNonce: "b".repeat(32),
    });
    servers.push(desktopServer);
    const guardJs = await (await fetch(`${desktopServer.baseUrl}/__pm_preview_guard.js`)).text();

    const parentPosts: Array<{ msg: unknown; origin: string }> = [];
    const messageListeners: Array<(ev: unknown) => void> = [];

    class MockMediaElement {
      private _muted = false;
      constructor(initialMuted = false) {
        this._muted = initialMuted;
      }
      play() {
        return Promise.resolve();
      }
    }
    Object.defineProperty(MockMediaElement.prototype, "muted", {
      configurable: true,
      enumerable: true,
      get(this: { _muted: boolean }) {
        return this._muted;
      },
      set(this: { _muted: boolean }, val: boolean) {
        this._muted = Boolean(val);
      },
    });
    class MockAudio extends MockMediaElement {}

    let blockResumeForGesture = false;
    class MockAudioContext {
      state: "running" | "suspended" | "closed";
      resumeCalls = 0;
      suspendCalls = 0;
      constructor(opts?: { initialState?: "running" | "suspended" }) {
        this.state = opts?.initialState ?? "running";
      }
      resume() {
        this.resumeCalls += 1;
        if (!blockResumeForGesture && this.state !== "closed") {
          this.state = "running";
        }
        return Promise.resolve();
      }
      suspend() {
        this.suspendCalls += 1;
        if (this.state !== "closed") {
          this.state = "suspended";
        }
        return Promise.resolve();
      }
      close() {
        this.state = "closed";
        return Promise.resolve();
      }
      addEventListener() {}
    }

    const fakeParent = {
      postMessage(msg: unknown, origin: string) {
        parentPosts.push({ msg, origin });
      },
    };
    const fakeDoc = {
      readyState: "complete",
      querySelectorAll: () => [] as MockMediaElement[],
      addEventListener: () => {},
    };
    const fakeWindow: Record<string, unknown> = {
      location: { search: "?pm_muted=1" },
      parent: fakeParent,
      AudioContext: MockAudioContext,
      Audio: MockAudio,
      HTMLMediaElement: MockMediaElement,
      document: fakeDoc,
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (type === "message") messageListeners.push(fn);
      },
    };
    fakeWindow.window = fakeWindow;
    fakeWindow.self = fakeWindow;

    const sandbox = vm.createContext(fakeWindow);
    vm.runInContext(guardJs, sandbox);

    const WrappedAudioContext = fakeWindow.AudioContext as typeof MockAudioContext;
    const WrappedAudio = fakeWindow.Audio as typeof MockAudio;

    const runningCtx = new WrappedAudioContext({ initialState: "running" });
    const idleNeverStartedCtx = new WrappedAudioContext({ initialState: "suspended" });
    const gamePausedCtx = new WrappedAudioContext({ initialState: "running" });
    await gamePausedCtx.suspend();
    const closedCtx = new WrappedAudioContext({ initialState: "running" });
    await closedCtx.close();

    const detachedUnmuted = new WrappedAudio(false);
    const getNativeMute = (element: MockMediaElement) => (element as unknown as { _muted: boolean })._muted;
    const detachedGameMuted = new WrappedAudio(true);

    expect(runningCtx.state).toBe("suspended");
    expect(idleNeverStartedCtx.state).toBe("suspended");
    expect(gamePausedCtx.state).toBe("suspended");
    expect(closedCtx.state).toBe("closed");
    expect(getNativeMute(detachedUnmuted)).toBe(true);
    expect((detachedUnmuted as unknown as { muted: boolean }).muted).toBe(false);
    expect((detachedGameMuted as unknown as { muted: boolean }).muted).toBe(true);

    // Unmute when autoplay blocks gesture -> reports awaitingGesture: true and still never wakes gamePaused/idle/closed
    blockResumeForGesture = true;
    for (const listener of messageListeners) {
      listener({
        origin: parentOrigin,
        source: fakeParent,
        data: { type: "pm:preview:setMuted", protocolVersion: 1, nonce: "b".repeat(32), requestSeq: 1, muted: false },
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(parentPosts.at(-1)).toEqual({
      origin: parentOrigin,
      msg: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: "b".repeat(32), requestSeq: 1, muted: false, awaitingGesture: true },
    });
    expect(idleNeverStartedCtx.resumeCalls).toBe(0);
    expect(gamePausedCtx.resumeCalls).toBe(0);
    expect(closedCtx.resumeCalls).toBe(0);
    expect((detachedUnmuted as unknown as { muted: boolean }).muted).toBe(false);
    expect((detachedGameMuted as unknown as { muted: boolean }).muted).toBe(true);

    // Once gesture succeeds, unmute resumes ONLY runningCtx and reports awaitingGesture: false
    blockResumeForGesture = false;
    for (const listener of messageListeners) {
      listener({
        origin: parentOrigin,
        source: fakeParent,
        data: { type: "pm:preview:setMuted", protocolVersion: 1, nonce: "b".repeat(32), requestSeq: 2, muted: false },
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(parentPosts.at(-1)).toEqual({
      origin: parentOrigin,
      msg: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: "b".repeat(32), requestSeq: 2, muted: false, awaitingGesture: false },
    });
    expect(runningCtx.state).toBe("running");
    expect(idleNeverStartedCtx.state).toBe("suspended");
    expect(idleNeverStartedCtx.resumeCalls).toBe(0);
    expect(gamePausedCtx.state).toBe("suspended");
    expect(gamePausedCtx.resumeCalls).toBe(0);
    expect(closedCtx.state).toBe("closed");
    expect(closedCtx.resumeCalls).toBe(0);
  });
});
