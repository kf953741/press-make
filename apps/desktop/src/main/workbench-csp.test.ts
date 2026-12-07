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
});
