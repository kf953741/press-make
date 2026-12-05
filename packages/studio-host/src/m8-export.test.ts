import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSingleFileHtmlFromEntries, MAX_SINGLE_FILE_HTML_BYTES } from "./single-file-export.js";
import { StudioHost } from "./host.js";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";

const publicationFault = vi.hoisted(() => ({ afterClose: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      if (typeof args[0] === "string" && path.basename(args[0]).startsWith(".pm-export-")) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          const inject = publicationFault.afterClose;
          publicationFault.afterClose = undefined;
          await inject?.();
        };
      }
      return handle;
    },
  };
});

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 120, 255, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-m8-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("@pressmake/studio-host M8 single-file offline HTML export", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    publicationFault.afterClose = undefined;
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("preserves inline raw-text and caches repeated HTML and CSS references once", () => {
    const inlineJs = `<script data-label="one > two">const markup = '<link rel="stylesheet" href="./style.css"><img src="./assets/bg.png">';</script>`;
    const comment = '<!-- <head><link rel="stylesheet" href="./style.css"><img src="./assets/bg.png"> -->';
    const image = Buffer.alloc(1024 * 1024, 0x9a);
    const index = '<!doctype html>' + comment + '<html><head>' +
      '<link rel=stylesheet href=./style.css>' + inlineJs +
      '</head><body>' + '<img src=./assets/bg.png>'.repeat(60) + '</body></html>';
    const entries = new Map<string, Buffer>([
      ["index.html", Buffer.from(index)],
      ["style.css", Buffer.from(`body { background: url("/assets/bg.png"); } .literal { content: 'url(assets/bg.png)'; }`)],
      ["assets/bg.png", image],
    ]);

    const res = buildSingleFileHtmlFromEntries(entries);
    expect(res.inlinedEntryCount).toBe(2);
    expect(res.embeddedAssetCount).toBe(1);
    expect(res.html).toContain(comment);
    expect(res.html).toContain(inlineJs);
    expect(res.html.indexOf("data-pm-singlefile-shim")).toBeGreaterThan(res.html.indexOf("<html><head>"));
    expect(res.html).toContain('pm-singlefile-asset:assets/bg.png');
    expect(res.html).toContain("content: 'url(assets/bg.png)';");
    expect(res.html.split(image.toString("base64"))).toHaveLength(2);
    expect(Buffer.byteLength(res.html)).toBeLessThan(2 * 1024 * 1024);
  });

  it("rejects the final HTML when encoding would put it over 24 MiB", () => {
    const entries = new Map<string, Buffer>([
      ["index.html", Buffer.from("<!doctype html><img src='./assets/big.png'>")],
      ["assets/big.png", Buffer.alloc(MAX_SINGLE_FILE_HTML_BYTES * 3 / 4)],
    ]);
    expect(() => buildSingleFileHtmlFromEntries(entries)).toThrow(/24 MiB/);
  });

  it.each(["file:///Users/test/Export/game.html", "file:///C:/Users/Test/Export/game.html"])(
    "resolves native URL objects against the virtual root and module path at %s",
    async (href) => {
      const { html } = buildSingleFileHtmlFromEntries(new Map([
        ["index.html", Buffer.from("<!doctype html><title>Offline</title>")],
        ["assets/data.json", Buffer.from('{"root":true}')],
        ["assets/subdir/relative.json", Buffer.from('{"module":true}')],
      ]));
      const shim = /<script data-pm-singlefile-shim="1">([\s\S]*?)<\/script>/.exec(html)![1]!;
      const originalFetch = vi.fn();
      const window = { location: { href }, fetch: originalFetch };
      const ctx = { window, URL, Response, atob } as {
        window: { fetch: (url: URL) => Promise<Response> };
        __pmSingleFileModuleUrl?: (rel: string) => string;
      };
      runInNewContext(shim, ctx);
      const root = await window.fetch(new URL("/assets/data.json", href));
      const bundle = ctx.__pmSingleFileModuleUrl!("./assets/subdir/main.js");
      const relative = await window.fetch(new URL("./relative.json", bundle));
      expect(await root.json()).toEqual({ root: true });
      expect(await relative.json()).toEqual({ module: true });
      expect(originalFetch).not.toHaveBeenCalled();
    },
  );

  it("rejects Godot .pck / .wasm artifacts with a clear Chinese guidance message", () => {
    const entries = new Map<string, Buffer>([
      ["index.html", Buffer.from("<!doctype html><html><body></body></html>", "utf8")],
      ["game.pck", Buffer.from("GDPC", "utf8")],
    ]);
    expect(() => buildSingleFileHtmlFromEntries(entries)).toThrow(/itch\.io ZIP/);
  });

  it("exports a real committed Phaser 2D revision into a verified standalone single-file HTML", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m8-html-"));
    dirs.push(root);
    const projectDir = path.join(root, "proj");
    const outHtml = path.join(root, "game-standalone.html");

    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const initial = await host.createProject({
        targetDir: projectDir,
        name: "M8 HTML Export Game",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: initial.project.projectId });
      expect(v1?.committed).toBe(true);
      const snap = await host.getProjectState();
      expect(snap.pointers.previewRev).toBe(1);

      const exported = await host.exportSingleFileHtml({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        revision: 1,
        outHtmlPath: outHtml,
      });
      const normalizeCanonicalPath = (targetPath: string) => {
        const canonical = realpathSync.native(targetPath);
        return process.platform === "win32" ? canonical.toLowerCase() : canonical;
      };
      expect(normalizeCanonicalPath(exported.outHtmlPath)).toBe(normalizeCanonicalPath(outHtml));
      expect(exported.htmlBytes).toBeGreaterThan(10_000);
      expect(exported.inlinedEntryCount).toBeGreaterThanOrEqual(2);
      const html = await readFile(outHtml, "utf8");
      expect(html).toContain("<!doctype html>");
      expect(html).not.toContain('src="./assets/main.js"');

      // Both exporters must reject linked destinations and re-check the parent
      // after the exclusive temp file has been written and synced.
      const outside = path.join(root, "outside");
      await mkdir(outside);
      const link = path.join(root, "linked");
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      const scope = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId, revision: 1 };
      for (const [ext, publish] of [
        ["html", (dest: string, authorizedRoot?: string) =>
          host.exportSingleFileHtml({ ...scope, outHtmlPath: dest }, authorizedRoot)],
        ["zip", (dest: string, authorizedRoot?: string) =>
          host.exportRevisionZip({ ...scope, outZipPath: dest }, authorizedRoot)],
      ] as const) {
        await expect(publish(path.join(link, `game.${ext}`))).rejects.toThrow(/symlink|junction/i);
        const authorizedRoot = path.join(projectDir, ".pressmake", "exports");
        const parent = path.join(authorizedRoot, ext);
        await mkdir(parent, { recursive: true });
        await expect(publish(path.join(root, `escape.${ext}`), authorizedRoot)).rejects.toThrow(/authorized export directory/);
        publicationFault.afterClose = async () => {
          const moved = `${parent}-moved`;
          await rename(parent, moved);
          await mkdir(parent);
          // A plain replacement directory has the same realpath spelling.
          const [tmp] = await readdir(moved);
          await writeFile(path.join(parent, tmp!), "unrelated temporary file");
        };
        await expect(publish(path.join(parent, `game.${ext}`), authorizedRoot)).rejects.toThrow(/changed during export/);
        const [stillThere] = await readdir(parent);
        expect(stillThere).toMatch(/^\.pm-export-.*\.tmp$/);
        expect(await readFile(path.join(parent, stillThere!), "utf8")).toBe("unrelated temporary file");
      }
      expect(await readdir(outside)).toEqual([]);

    } finally {
      await host.closeProject();
    }
  });
});
