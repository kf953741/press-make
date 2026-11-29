/// <reference lib="dom" />

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { buildSingleFileHtmlFromEntries } from "./single-file-export.js";
import { resolveChromiumBinary } from "@pressmake/playtest";

it("opens standalone HTML directly from disk and resolves static and module-relative assets offline", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-file-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=", "base64");
  const { html } = buildSingleFileHtmlFromEntries(new Map<string, Buffer>([
    ["index.html", Buffer.from(`<!doctype html>
      <html><head>
      <!-- <link rel="stylesheet" href="missing.css"> -->
      <link data-label="label > value" rel=stylesheet href=assets/main.css>
      <style>#inline::after { content: '<link rel="stylesheet" href="assets/main.css">'; }</style>
      <script data-label="a > b">
        window.inlineMarkup = '<link rel="stylesheet" href="assets/main.css"><img src="assets/sprite.png">';
      </script>
      </head><body>
      <img id="static" src=assets/sprite.png>
      <div id="inline" style="background-image:url(assets/sprite.png)"></div>
      <div id="sheet"></div>
      <script>window.classicSawImage = document.querySelector("#static").src.startsWith("data:");</script>
      <script src="assets/classic.js"></script>
      <script type="module" src="assets/main.js"></script>
      </body></html>`)],
    ["assets/classic.js", Buffer.from('window.externalMarkup = "</script><!--unchanged-->";')],
    ["assets/main.js", Buffer.from(`
      const root = await fetch(new URL("/assets/data.json", location.href)).then((r) => r.json());
      const relative = await fetch(new URL("./data.json", import.meta.url)).then((r) => r.json());
      const sprite = new Image();
      sprite.src = new URL("./sprite.png", import.meta.url);
      await sprite.decode();
      window.result = { root, relative, width: sprite.naturalWidth, moduleUrl: import.meta.url };
    `)],
    ["assets/main.css", Buffer.from("#sheet { background-image: url('./sprite.png'); }")],
    ["assets/data.json", Buffer.from('{"ok":true}')],
    ["assets/sprite.png", png],
  ]));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const standalone = pathToFileURL(path.join(root, "game exported.html")).href;
    await writeFile(new URL(standalone), html, "utf8");
    const page = await browser.newPage({ offline: true });
    const errors: string[] = [];
    const failed: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("requestfailed", (request) => failed.push(request.url()));
    await page.goto(standalone);
    await page.waitForFunction(() => Boolean((window as unknown as { result?: unknown }).result), { timeout: 5000 });
    const result = await page.evaluate(() => {
      const globals = window as unknown as Record<string, unknown>;
      return {
        result: globals.result,
        inlineMarkup: globals.inlineMarkup,
        externalMarkup: globals.externalMarkup,
        classicSawImage: globals.classicSawImage,
        cssFromLink: getComputedStyle(document.querySelector("#sheet")!).backgroundImage,
        cssFromAttr: getComputedStyle(document.querySelector("#inline")!).backgroundImage,
        cssLiteral: getComputedStyle(document.querySelector("#inline")!, "::after").content,
        staticWidth: document.querySelector<HTMLImageElement>("#static")!.naturalWidth,
      };
    });
    expect(result).toMatchObject({
      result: { root: { ok: true }, relative: { ok: true }, width: 1, moduleUrl: new URL("./assets/main.js", standalone).href },
      inlineMarkup: '<link rel="stylesheet" href="assets/main.css"><img src="assets/sprite.png">',
      externalMarkup: "</script><!--unchanged-->",
      classicSawImage: true,
      cssFromLink: expect.stringContaining("data:image/png;base64,"),
      cssFromAttr: expect.stringContaining("data:image/png;base64,"),
      cssLiteral: expect.stringContaining("stylesheet"),
      staticWidth: 1,
    });
    expect(errors).toEqual([]);
    expect(failed).toEqual([]);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
