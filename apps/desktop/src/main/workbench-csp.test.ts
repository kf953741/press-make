import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("Desktop Workbench CSP & Renderer MIME hygiene", () => {
  it("allows 'wasm-unsafe-eval' in script-src while strictly preserving connect-src 'none' and .wasm MIME", async () => {
    const src = await readFile(new URL("./index.ts", import.meta.url), "utf8");
    const cspBlock = src.match(/function buildDesktopWorkbenchCsp\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(cspBlock).toContain(`"script-src 'self' 'wasm-unsafe-eval'"`);
    expect(cspBlock).toContain(`"connect-src 'none'"`);
    expect(cspBlock).not.toContain("'unsafe-eval'");

    const mimeBlock = src.match(/const RENDERER_MIME:[\s\S]*?\n\};/)?.[0] ?? "";
    expect(mimeBlock).toContain(`".wasm": "application/wasm"`);
  });

  it("serves the on-demand VFX script and stylesheet under the Workbench origin", async () => {
    const [main, panel, index] = await Promise.all([
      readFile(new URL("./index.ts", import.meta.url), "utf8"),
      readFile(new URL("../../../workbench/src/workshop/vfx-preview-stage.ts", import.meta.url), "utf8"),
      readFile(new URL("../../../workbench/src/index.html", import.meta.url), "utf8"),
    ]);
    expect(main).toContain('".js": "text/javascript; charset=utf-8"');
    expect(main).toContain('".css": "text/css; charset=utf-8"');
    expect(main).toContain('"x-content-type-options": "nosniff"');
    expect(panel).toContain('VFX_WEBGL_BUNDLE_FILENAME = "vfx-webgl.js"');
    expect(panel).toContain('script.src = `./${VFX_WEBGL_BUNDLE_FILENAME}`');
    expect(index).toContain('href="./workshop/vfx-workshop.css"');
    expect(index).toContain('href="./live-growth/live-growth.css"');
    expect(index).not.toContain("vfx-webgl.js");
    expect(main).toContain("const candidate = path.resolve(canonicalRendererDir, rawRel);");
    expect(main).toContain("const rel = path.relative(canonicalRendererDir, candidate);");
  });
});
