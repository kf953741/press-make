import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

const templateRoot = new URL("../../engines/phaser-2d/templates/neon-survivor/", import.meta.url);

it("fits the Neon HUD in narrow viewports at late-game values", async () => {
  const [source, css, { executablePath }] = await Promise.all([
    readFile(new URL("index.html", templateRoot), "utf8"),
    readFile(new URL("src/style.css", templateRoot), "utf8"),
    resolveChromiumBinary(),
  ]);
  const hud = source.match(/<section id="hud"[\s\S]*?<\/section>/)?.[0];
  expect(hud).toBeTruthy();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    // Use actual markup and style, with no game script, networking, or gameplay simulation.
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div id="game-shell">${hud!.replaceAll(" hidden>", ">")}</div>`);
    await page.locator("#hud-wave").evaluate(node => { node.textContent = "波次 25 · Lv.52"; });
    await page.locator("#hud-score").evaluate(node => { node.textContent = "189420"; });
    await page.locator("#hud-hull").evaluate(node => { node.textContent = "♥♥♥♥♥♥"; });
    await page.locator("#hud-toast").evaluate(node => { node.textContent = "波次 25 开始！"; });
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const cells = await page.locator(".hud-pill, #btn-hud-restart, #hud-toast").evaluateAll(nodes =>
        nodes.map(node => {
          const r = node.getBoundingClientRect();
          return { top: r.top, left: r.left, bottom: r.bottom, right: r.right };
        }));
      expect(cells).toHaveLength(6);
      for (const [i, rect] of cells.entries()) {
        expect(rect.right - rect.left, `${width}px HUD item ${i} is visible`).toBeGreaterThan(20);
        expect(rect.left, `${width}px HUD item ${i} left edge`).toBeGreaterThanOrEqual(0);
        expect(rect.right, `${width}px HUD item ${i} right edge`).toBeLessThanOrEqual(width);
        for (const other of cells.slice(0, i)) {
          const overlap = other.right > rect.left && other.left < rect.right && other.bottom > rect.top && other.top < rect.bottom;
          expect(overlap, `${width}px HUD item ${i} overlaps another item`).toBe(false);
        }
      }
    }
  } finally {
    await browser.close();
  }
}, 20_000);
