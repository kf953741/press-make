/// <reference lib="dom" />

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveChromiumBinary } from "@pressmake/playtest";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { exportSealedArtifactToSingleHtml } from "./single-file-export.js";

type TestWindow = typeof window & {
  sdkCalls: string[][];
  finishMraidLoading: () => void;
  PRESSMAKE_PLAYABLE_CTA?: { open(url?: string): boolean };
};

it("routes taps on exported MRAID HTML to ready SDKs and skips mraid.open without an HTTP(S) URL", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-mraid-cta-"));
  try {
    const outDir = path.join(root, "sealed");
    await mkdir(outDir);
    const html = Buffer.from('<!doctype html><html><head><title>Playable fixture</title></head><body><canvas></canvas></body></html>');
    await writeFile(path.join(outDir, "index.html"), html);
    const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      totalBytes: html.length,
      files: [{ path: "index.html", bytes: html.length, sha256Hex: sha256Hex(html), contentType: "text/html" }],
    });
    const artifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
    const target = "https://example.com/install";
    const standard = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "standard.html"));
    const withUrl = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "ad.html"), {
      playableAdMode: "mraid", ctaUrl: target,
    });
    const withoutUrl = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "ad-no-url.html"), {
      playableAdMode: "mraid",
    });
    await expect(exportSealedArtifactToSingleHtml(artifact, path.join(root, "bad-url.html"), {
      playableAdMode: "mraid", ctaUrl: "https:///example.com/install",
    })).rejects.toThrow(/valid http/);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
    try {
      for (const scenario of [
        { file: standard, sdk: "standard", expected: [] },
        { file: withUrl, sdk: "mraid", expected: [["mraid", target]] },
        { file: withUrl, sdk: "host", expected: [["mraid", target]] },
        { file: withoutUrl, sdk: "meta", expected: [["meta"]] },
        { file: withoutUrl, sdk: "exit", expected: [["exit"]] },
        { file: withoutUrl, sdk: "missing-url", expected: [] },
      ]) {
        const page = await browser.newPage({
          offline: scenario.sdk !== "host", hasTouch: true, viewport: { width: 390, height: 844 },
        });
        try {
          const errors: string[] = [];
          page.on("pageerror", (err) => errors.push(err.message));
          await page.addInitScript((sdk) => {
            const calls: string[][] = [];
            let state = sdk === "mraid" || sdk === "host" ? "loading" : "default";
            const ready = new Set<() => void>();
            const mraid = {
              getState: () => state,
              addEventListener: (name: string, cb: () => void) => { if (name === "ready") ready.add(cb); },
              removeEventListener: (_name: string, cb: () => void) => ready.delete(cb),
              open: (...args: string[]) => calls.push(["mraid", ...args]),
            };
            Object.assign(window, {
              sdkCalls: calls,
              finishMraidLoading: () => {
                state = "default";
                for (const done of ready) done();
              },
              ...(sdk === "host"
                ? { MRAID_ENV: { version: "3.0" }, installMraid: () => Object.assign(window, { mraid }) }
                : { mraid }),
              ...(sdk === "meta" ? { FbPlayableAd: { onCTAClick: (...args: string[]) => calls.push(["meta", ...args]) } } : {}),
              ...(sdk === "exit" ? { ExitApi: { exit: (...args: string[]) => calls.push(["exit", ...args]) } } : {}),
              open: (...args: string[]) => calls.push(["browser", ...args]),
            });
          }, scenario.sdk);
          let url = pathToFileURL(scenario.file.outHtmlPath).href;
          let sdkRequests = 0;
          if (scenario.sdk === "host") {
            url = "https://creative.fixture/ad.html";
            await page.route("**/*", async (route) => {
              if (route.request().url() === url) {
                return route.fulfill({ body: await readFile(scenario.file.outHtmlPath), contentType: "text/html" });
              }
              if (route.request().url() === "https://creative.fixture/mraid.js") {
                sdkRequests++;
                return route.fulfill({ body: "window.installMraid();", contentType: "application/javascript" });
              }
              return route.abort();
            });
          }
          await page.goto(url);
          const cta = page.locator("#pressmake-playable-cta");
          if (scenario.sdk === "standard") {
            expect(await cta.count()).toBe(0);
            expect(await page.evaluate(() => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA)).toBeUndefined();
          } else {
            expect(await cta.isVisible()).toBe(true);
            if (scenario.sdk === "mraid" || scenario.sdk === "host") {
              expect(await cta.isDisabled()).toBe(true);
              expect(await page.evaluate(() => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA!.open())).toBe(false);
              await page.evaluate(() => (window as TestWindow).finishMraidLoading());
            }
            expect(await cta.isEnabled()).toBe(true);
            await cta.tap();
            if (scenario.sdk === "missing-url") {
              expect(await cta.textContent()).toBe("Link unavailable");
            }
            if (scenario.sdk === "mraid" || scenario.sdk === "missing-url") {
              const outcomes = await page.evaluate(() =>
                ["javascript:alert(1)", "/relative", "https:example.com", "https:///example.com"]
                  .map((url) => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA!.open(url)),
              );
              expect(outcomes).toEqual([false, false, false, false]);
            }
          }
          expect(sdkRequests).toBe(scenario.sdk === "host" ? 1 : 0);
          expect(await page.evaluate(() => (window as TestWindow).sdkCalls)).toEqual(scenario.expected);
          expect(errors).toEqual([]);
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
