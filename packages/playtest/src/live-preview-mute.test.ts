import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { resolveChromiumBinary } from "./browser.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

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
  <video id="clip"></video>
  <script>
    window.__pageNonce = Math.random().toString(36).slice(2);
    window.__ctx = new AudioContext();
    window.__ctx.resume();
    window.__detachedAudio = new Audio();
    window.__detachedAudio.muted = false;
    document.getElementById("bgm").muted = false;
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
    expect(guardJs).toContain("pm_muted");

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"],
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.goto(`${parentOrigin}/`, { waitUntil: "load" });
      const iframe = page.frames().find((f) => f.url().startsWith(desktopServer.baseUrl));
      expect(iframe).toBeDefined();

      // Wait briefly for AudioContext suspend promise to settle
      await page.waitForTimeout(150);

      const initialState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        bgmMuted: (document.getElementById("bgm") as HTMLAudioElement).muted,
        premutedMuted: (document.getElementById("premuted") as HTMLAudioElement).muted,
        clipMuted: (document.getElementById("clip") as HTMLVideoElement).muted,
        detachedMuted: (window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio.muted,
      }));
      expect(initialState.ctxState).toBe("suspended");
      expect(initialState.bgmMuted).toBe(true);
      expect(initialState.premutedMuted).toBe(true);
      expect(initialState.clipMuted).toBe(true);
      expect(initialState.detachedMuted).toBe(true);

      // Dynamically inserted <audio> while muted must be muted automatically via MutationObserver
      await iframe!.evaluate(() => (window as unknown as { __appendLateAudio: () => boolean }).__appendLateAudio());
      await page.waitForTimeout(50);
      expect(await iframe!.evaluate(() => (document.getElementById("late") as HTMLAudioElement).muted)).toBe(true);

      // Untrusted message (same-window source, not window.parent) and wrong protocolVersion must be ignored!
      await iframe!.evaluate(() => {
        window.postMessage({ type: "pm:preview:setMuted", protocolVersion: 1, muted: false }, "*");
      });
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 2, muted: false },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(100);
      expect(
        await iframe!.evaluate(() => ({
          ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
          bgmMuted: (document.getElementById("bgm") as HTMLAudioElement).muted,
        })),
      ).toEqual({ ctxState: "suspended", bgmMuted: true });

      // Trusted parent postMessage unmutes live WITHOUT reloading the iframe!
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 1, muted: false },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(150);

      const unmutedState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        bgmMuted: (document.getElementById("bgm") as HTMLAudioElement).muted,
        premutedMuted: (document.getElementById("premuted") as HTMLAudioElement).muted,
        clipMuted: (document.getElementById("clip") as HTMLVideoElement).muted,
        detachedMuted: (window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio.muted,
        lateMuted: (document.getElementById("late") as HTMLAudioElement).muted,
      }));
      expect(unmutedState.nonce).toBe(initialState.nonce);
      expect(unmutedState.ctxState).toBe("running");
      expect(unmutedState.bgmMuted).toBe(false);
      expect(unmutedState.premutedMuted).toBe(true);
      expect(unmutedState.clipMuted).toBe(false);
      expect(unmutedState.detachedMuted).toBe(false);
      expect(unmutedState.lateMuted).toBe(false);

      // Trusted parent postMessage re-mutes live WITHOUT reloading!
      await page.evaluate((targetOrigin) => {
        const frame = document.getElementById("stage") as HTMLIFrameElement;
        frame.contentWindow!.postMessage(
          { type: "pm:preview:setMuted", protocolVersion: 1, muted: true },
          targetOrigin,
        );
      }, desktopServer.baseUrl);
      await page.waitForTimeout(150);

      const remutedState = await iframe!.evaluate(() => ({
        nonce: (window as unknown as { __pageNonce: string }).__pageNonce,
        ctxState: (window as unknown as { __ctx: AudioContext }).__ctx.state,
        bgmMuted: (document.getElementById("bgm") as HTMLAudioElement).muted,
        detachedMuted: (window as unknown as { __detachedAudio: HTMLAudioElement }).__detachedAudio.muted,
      }));
      expect(remutedState.nonce).toBe(initialState.nonce);
      expect(remutedState.ctxState).toBe("suspended");
      expect(remutedState.bgmMuted).toBe(true);
      expect(remutedState.detachedMuted).toBe(true);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
