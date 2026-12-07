import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { extractZipEntries } from "../zip-export.js";
import {
  EXPORT_TARGET_PROFILE_LIST,
  EXPORT_TARGET_PROFILES,
  GOOGLE_EXITAPI_URL,
  assertNoXhrOrNetworkCalls,
  buildDoubleClickLauncherFiles,
  buildExportTargetPackage,
  isQuarantinedExtensionTarget,
  listCoreExportTargetProfiles,
  listCoreExportTargets,
  listQuarantinedExtensionTargets,
  resolveMolocoNoXhrHtml,
  rewriteJsForMolocoNoXhr,
  type ExportTargetId,
} from "./index.js";

function makeSampleArtifactEntries(): Map<string, Buffer> {
  return new Map<string, Buffer>([
    [
      "index.html",
      Buffer.from(
        '<!doctype html><html><head><meta charset="utf-8"><title>Test Game</title><link rel="stylesheet" href="./assets/style.css"></head><body><canvas id="game"></canvas><script src="./assets/main.js"></script></body></html>',
        "utf8",
      ),
    ],
    [
      "assets/style.css",
      Buffer.from("body { margin: 0; background: url('./bg.png'); }", "utf8"),
    ],
    [
      "assets/main.js",
      Buffer.from('console.log("boot");', "utf8"),
    ],
    [
      "assets/bg.png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]),
    ],
    [
      "assets/config.json",
      Buffer.from(JSON.stringify({ speed: 1.5, title: "Sunlit" }), "utf8"),
    ],
  ]);
}

describe("export-targets/profiles", () => {
  it("registers all 15 versioned playable-ad, platform, and desktop profiles", () => {
    const expectedIds: ExportTargetId[] = [
      "mraid",
      "applovin",
      "unity-ads",
      "google-ads",
      "meta",
      "tiktok-pangle",
      "mintegral",
      "moloco",
      "liftoff",
      "itch-zip",
      "wechat-minigame",
      "douyin-minigame",
      "telegram-miniapp",
      "discord-activity",
      "desktop-launcher-zip",
    ];
    expect(EXPORT_TARGET_PROFILE_LIST).toHaveLength(15);
    expect(EXPORT_TARGET_PROFILE_LIST.map((p) => p.id).sort()).toEqual([...expectedIds].sort());
    for (const id of expectedIds) {
      const profile = EXPORT_TARGET_PROFILES[id];
      expect(profile.version).toBe("1.0.0");
      expect(profile.maxBytes).toBeGreaterThan(0);
    }
    expect(EXPORT_TARGET_PROFILES.meta.maxBytes).toBe(2 * 1024 * 1024);
    expect(EXPORT_TARGET_PROFILES.moloco.forbidXhr).toBe(true);
    expect(EXPORT_TARGET_PROFILES.moloco.forbidMraidTag).toBe(true);
  });

  it("packages all 15 export targets cleanly with compliance checks", async () => {
    const entries = makeSampleArtifactEntries();
    for (const profile of EXPORT_TARGET_PROFILE_LIST) {
      const selectedEntries = new Map(entries);
      if (profile.id === "google-ads") selectedEntries.delete("assets/config.json");
      const result = await buildExportTargetPackage({
        targetId: profile.id,
        entries: selectedEntries,
        engineId: "phaser-2d",
        title: "Sunlit Cove",
        ctaUrl: "https://example.com/install",
        orientation: "portrait",
      });
      expect(result.compliant, `${profile.id} failed checks: ${JSON.stringify(result.checks)}`).toBe(true);
      expect(result.format).toBe(profile.format);
      expect(result.bytes).toBeGreaterThan(0);
      expect(result.sha256Hex).toMatch(/^[0-9a-f]{64}$/);

      if (profile.format === "zip") {
        const extracted = extractZipEntries(result.data);
        for (const reqFile of profile.requiredManifestFiles) {
          expect(extracted.has(reqFile), `${profile.id} missing ${reqFile}`).toBe(true);
        }
      } else {
        expect(result.html).toBeTruthy();
      }
    }
  });
});

describe("export-targets/moloco", () => {
  it("rewrites Phaser XMLHttpRequest, ActiveXObject, and previewBridge fetch() cleanly and passes fail-closed assertions", async () => {
    const entries = makeSampleArtifactEntries();
    const license = "/*! MIT License\n * Copyright (c) 2026 Spellbound Labs\n */";
    entries.set(
      "index.html",
      Buffer.from(
        '<!doctype html><html><head><script src="mraid.js"></script><title>Moloco</title></head><body><script src="./assets/phaser-and-bridge.js"></script></body></html>',
        "utf8",
      ),
    );
    entries.set(
      "assets/phaser-and-bridge.js",
      Buffer.from(
        [
          license,
          "function phaserXhrLoader(url) {",
          "  var xhr = new XMLHttpRequest();",
          "  var legacy = typeof ActiveXObject !== 'undefined' ? new ActiveXObject('MSXML2.XMLHTTP') : null;",
          "  var supportsXhr = typeof window.XMLHttpRequest !== 'undefined';",
          "  xhr.open('GET', url, true);",
          "  xhr.responseType = 'json';",
          "  xhr.send();",
          "  return { xhr: xhr, legacy: legacy, supportsXhr: supportsXhr };",
          "}",
          "async function previewBridgeHandshake() {",
          "  const nonceRes = await fetch('./__pm_bridge_nonce', { method: 'POST' });",
          "  const cfgRes = await window.fetch('./assets/config.json');",
          "  return { nonceStatus: nonceRes.status, cfg: await cfgRes.json() };",
          "}",
        ].join("\n"),
        "utf8",
      ),
    );

    const res = await buildExportTargetPackage({
      targetId: "moloco",
      entries,
      ctaUrl: "https://example.com/moloco-install",
    });
    expect(res.compliant).toBe(true);
    const html = res.html!;
    expect(html).toContain(license);

    // Fail-closed static assertions required by Moloco
    expect(/\bXMLHttpRequest\b/.test(html)).toBe(false);
    expect(/\bfetch\s*\(/.test(html)).toBe(false);
    expect(/mraid\.js/i.test(html)).toBe(false);
    expect(/\bActiveXObject\b/.test(html)).toBe(false);
    expect(html).toContain("new globalThis.__pmFakeXhrCtor");
    expect(html).toContain("globalThis.__pmAssetFetch");
    expect(html).toContain("FbPlayableAd.onCTAClick");
    expect(() => assertNoXhrOrNetworkCalls(html, "https://example.com/moloco-install")).not.toThrow();

    // Verify the generated __pmFakeXhr and __pmAssetFetch work at runtime against inlined assets!
    const shimMatch = html.match(/<script data-pm-moloco-shim="1">([\s\S]*?)<\/script>/);
    expect(shimMatch).toBeTruthy();
    const sandbox: Record<string, unknown> = {
      window: { location: { href: "https://playable.invalid/index.html" } },
      URL,
      Response,
      Blob,
      Uint8Array,
      TextDecoder,
      Promise,
      atob,
      queueMicrotask,
      Object,
      Array,
      String,
      Number,
      JSON,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(shimMatch![1]!, sandbox);

    const fakeXhrFactory = sandbox.__pmFakeXhr as () => {
      open(method: string, url: string): void;
      send(): void;
      responseType: string;
      status: number;
      response: unknown;
      onload: (() => void) | null;
    };
    const assetFetch = sandbox.__pmAssetFetch as (u: string) => Promise<Response>;

    const loadedJson = await new Promise<unknown>((resolve, reject) => {
      const xhr = fakeXhrFactory();
      xhr.responseType = "json";
      xhr.onload = () => resolve(xhr.response);
      xhr.open("GET", "./assets/config.json");
      xhr.send();
      setTimeout(() => reject(new Error("XHR microtask timeout")), 1000);
    });
    expect(loadedJson).toEqual({ speed: 1.5, title: "Sunlit" });

    const nonceRes = await assetFetch("./__pm_bridge_nonce");
    expect(nonceRes.status).toBe(404);
    const cfgRes = await assetFetch("./assets/config.json");
    expect(cfgRes.status).toBe(200);
    expect(await cfgRes.json()).toEqual({ speed: 1.5, title: "Sunlit" });
  });

  it("preserves lexical bindings and parses scripts on strings, comments, regexes, methods, property keys, member access, and optional chaining", () => {
    const js = [
      'const msg = "a.fetch(b)";',
      "const single = 'new XMLHttpRequest()';",
      "const tpl = `prefix a.fetch(b) ${fetch('/cfg')} suffix`;",
      "// comment: fetch('/nope') new XMLHttpRequest()",
      "/* block: api?.fetch(1) XMLHttpRequest */",
      "const re = /a\\.fetch\\(b\\)|XMLHttpRequest/g;",
      "class S { fetch(x) { return x * 2; } async run(api) { return api?.fetch(3); } }",
      "const obj = { XMLHttpRequest: 42, fetch(v) { return v + 1; } };",
      "const propVal = obj.XMLHttpRequest;",
      "const optProp = obj?.XMLHttpRequest;",
      "const optCall = api?.fetch(9);",
      "const optGlobal = fetch?.('/opt');",
      "function bound(XMLHttpRequest, fetch) { return [new XMLHttpRequest().n, fetch()]; }",
      'const boundResult = (function() { let XMLHttpRequest = class { n = 9 }; return bound(XMLHttpRequest, () => "local"); })();',
      'const shadowed = (window) => new window.XMLHttpRequest().n;',
      'const shadowedResult = shadowed({ XMLHttpRequest: class { n = 12 } });',
    ].join("\n");

    const rewritten = rewriteJsForMolocoNoXhr(js);
    expect(() => new vm.Script(rewritten.code)).not.toThrow();
    const fetched: string[] = [];
    const ctx: Record<string, unknown> = {
      api: { fetch: (n: number) => n + 10 },
      __pmAssetFetch: (u: string) => {
        fetched.push(u);
        return `ok:${u}`;
      },
    };
    ctx.globalThis = ctx;
    const result = vm.runInNewContext(
      `${rewritten.code}\n({ msg, single, tpl, sVal: new S().fetch(5), objFetch: obj.fetch(4), propVal, optProp, optCall, optGlobal, boundResult, shadowedResult, reMatch: re.test("a.fetch(b)") })`,
      ctx,
    ) as Record<string, unknown>;
    expect(result.msg).toBe("a.fetch(b)");
    expect(result.single).toBe("new XMLHttpRequest()");
    expect(result.tpl).toBe("prefix a.fetch(b) ok:/cfg suffix");
    expect(result.sVal).toBe(10);
    expect(result.objFetch).toBe(5);
    expect(result.propVal).toBe(42);
    expect(result.optProp).toBe(42);
    expect(result.optCall).toBe(19);
    expect(result.optGlobal).toBe("ok:/opt");
    expect(result.reMatch).toBe(true);
    expect(result.boundResult).toEqual([9, "local"]);
    expect(result.shadowedResult).toBe(12);
    expect(fetched).toEqual(["/cfg", "/opt"]);
  });

  it("fails closed when assertNoXhrOrNetworkCalls sees raw XMLHttpRequest, fetch, fetch?.(), mraid.js, external scripts, or external CSS url()", () => {
    expect(() => assertNoXhrOrNetworkCalls("<script>new XMLHttpRequest()</script>")).toThrow(/network API/);
    expect(() => assertNoXhrOrNetworkCalls("<script>fetch('/api')</script>")).toThrow(/network API/);
    expect(() => assertNoXhrOrNetworkCalls("<script>fetch?.('/api')</script>")).toThrow(/network API/);
    expect(() => assertNoXhrOrNetworkCalls('<script src="mraid.js"></script>')).toThrow(/mraid\.js/);
    expect(() =>
      assertNoXhrOrNetworkCalls('<script src="https://cdn.example.com/tracker.js"></script>'),
    ).toThrow(/inline|external network reference/i);
    expect(() =>
      assertNoXhrOrNetworkCalls("<style>body { background: url(https://cdn.example.com/bg.png); }</style>"),
    ).toThrow(/external network reference/i);
    expect(() =>
      assertNoXhrOrNetworkCalls('<div style="background:url(\'https://cdn.example.com/bg.png\')"></div>'),
    ).toThrow(/external network reference/i);
    const entries = makeSampleArtifactEntries();
    entries.set("assets/style.css", Buffer.from("body { background: url('https://cdn.example.com/x.png'); }", "utf8"));
    expect(() => resolveMolocoNoXhrHtml(entries)).toThrow(/external network reference/i);
  });

  it.each([
    '<img srcset="logo.png 1x, //cdn.example.com/logo.png 2x">',
    '<video poster="https://cdn.example.com/poster.png"></video>',
    '<object data="data:text/html,example"></object>',
    '<embed src="example.svg">',
    '<img src="data:application/javascript,example">',
    '<style>video { background-image: url(data:text/javascript,example) }</style>',
    '<script type="module" src="data:text/javascript,example"></script>',
  ])("rejects unsafe final markup %s", (html) => {
    expect(() => assertNoXhrOrNetworkCalls(html)).toThrow();
  });

  it("rejects invalid JavaScript and raw HTML over the upload limit", () => {
    expect(() => assertNoXhrOrNetworkCalls("<script>function broken( {</script>")).toThrow();
    const entries = makeSampleArtifactEntries();
    const limit = EXPORT_TARGET_PROFILES.moloco.maxBytes;
    entries.set("index.html", Buffer.from(`<!doctype html><html><head></head><body>${"x".repeat(limit)}</body></html>`));
    expect(() => resolveMolocoNoXhrHtml(entries)).toThrow(/raw.*limit/i);
  });

  it("rejects .wasm and .pck files in resolveMolocoNoXhrHtml", () => {
    const entries = makeSampleArtifactEntries();
    entries.set("game.wasm", Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    expect(() => resolveMolocoNoXhrHtml(entries)).toThrow(/wasm|pck/i);
  });
});

describe("export-targets/playable-ad-networks", () => {
  it("places mraid.js strictly FIRST in <head> for AppLovin and Liftoff, and gates Liftoff on viewableChange without window.open", async () => {
    const entries = makeSampleArtifactEntries();
    const applovin = await buildExportTargetPackage({
      targetId: "applovin",
      entries,
      ctaUrl: "https://example.com/al",
    });
    expect(applovin.compliant).toBe(true);
    expect(applovin.html).toMatch(/<head>\s*<script src="mraid\.js"><\/script>/i);

    const liftoff = await buildExportTargetPackage({
      targetId: "liftoff",
      entries,
      ctaUrl: "https://example.com/lt",
    });
    expect(liftoff.compliant).toBe(true);
    expect(liftoff.html).toMatch(/<head>\s*<script src="mraid\.js"><\/script>/i);
    expect(liftoff.html).toContain("viewableChange");
    expect(liftoff.html).not.toMatch(/\b(?:window|globalThis)\.open\s*\(/);
  });

  it("packages Google App Campaigns ZIP with ExitApi, ad.orientation meta, and zero mraid.js", async () => {
    const entries = makeSampleArtifactEntries();
    entries.delete("assets/config.json");
    entries.set(
      "index.html",
      Buffer.from('<!doctype html><html><head><script src="mraid.js"></script></head><body></body></html>', "utf8"),
    );
    const google = await buildExportTargetPackage({
      targetId: "google-ads",
      entries,
      orientation: "landscape",
    });
    expect(google.compliant).toBe(true);
    const extracted = extractZipEntries(google.data);
    const html = extracted.get("index.html")!.toString("utf8");
    expect(html).toContain(GOOGLE_EXITAPI_URL);
    expect(html).toContain('<meta name="ad.orientation" content="landscape">');
    expect(html).toContain("ExitApi.exit");
    expect(/mraid\.js/i.test(html)).toBe(false);
  });

  it("packages TikTok / Pangle ZIP with config.json and window.openAppStore()", async () => {
    const entries = makeSampleArtifactEntries();
    const tiktok = await buildExportTargetPackage({
      targetId: "tiktok-pangle",
      entries,
      orientation: "landscape",
      languages: ["en", "ja"],
    });
    expect(tiktok.compliant).toBe(true);
    const extracted = extractZipEntries(tiktok.data);
    const config = JSON.parse(extracted.get("config.json")!.toString("utf8")) as {
      playable_orientation: number;
    };
    expect(config).toEqual({ playable_orientation: 2 });
    const html = extracted.get("index.html")!.toString("utf8");
    expect(html).toContain("window.openAppStore");
    expect(html).toContain("/playable/sdk/playable-sdk.js");
    expect(html).toContain("window.playableSDK.openAppStore");
    const responsive = await buildExportTargetPackage({ targetId: "tiktok-pangle", entries });
    expect(JSON.parse(extractZipEntries(responsive.data).get("config.json")!.toString())).toEqual({ playable_orientation: 0 });
    expect(/mraid\.js/i.test(html)).toBe(false);
  });

  it("packages Mintegral HTML with gameReady/gameEnd/gameRetry and window.install() hooks", async () => {
    const entries = makeSampleArtifactEntries();
    const mintegral = await buildExportTargetPackage({
      targetId: "mintegral",
      entries,
    });
    expect(mintegral.compliant).toBe(true);
    expect(mintegral.html).toContain("window.gameReady");
    expect(mintegral.html).toContain("window.gameEnd");
    expect(mintegral.html).toContain("window.gameRetry");
    expect(mintegral.html).toContain("window.install");
    expect(/mraid\.js/i.test(mintegral.html!)).toBe(false);
  });

  it("rejects mraid.js for Unity Ads and strips it for Meta", async () => {
    const entries = makeSampleArtifactEntries();
    entries.set(
      "index.html",
      Buffer.from('<!doctype html><html><head><script src="mraid.js"></script></head><body></body></html>', "utf8"),
    );
    await expect(buildExportTargetPackage({
      targetId: "unity-ads",
      entries,
      ctaUrl: "https://example.com/unity",
    })).rejects.toThrow(/mraid\.js/);

    const meta = await buildExportTargetPackage({
      targetId: "meta",
      entries,
    });
    expect(meta.compliant).toBe(true);
    expect(/mraid\.js/i.test(meta.html!)).toBe(false);
    expect(meta.html).toContain("FbPlayableAd.onCTAClick");
  });
});

describe("export-targets/launchers", () => {
  it("generates shell-escaped macOS/Windows/Linux loopback launchers impervious to title injection", () => {
    const adversarialTitle = "Sunlit's Cove; $(touch /tmp/pwn) `id` & calc.exe | %COMSPEC% !PATH!";
    const files = buildDoubleClickLauncherFiles({
      title: adversarialTitle,
      entryHtml: "index.html",
      portHint: 4321,
    });
    expect(files.map((f) => f.path)).toEqual([
      "Launch-macOS.command",
      "Launch-Windows.bat",
      "Launch-Linux.sh",
      "README-PLAY.txt",
    ]);

    const mac = files.find((f) => f.path === "Launch-macOS.command")!.data.toString("utf8");
    const linux = files.find((f) => f.path === "Launch-Linux.sh")!.data.toString("utf8");
    const win = files.find((f) => f.path === "Launch-Windows.bat")!.data.toString("utf8");

    expect(mac).toContain("127.0.0.1");
    expect(linux).toContain("127.0.0.1");
    expect(win).toContain("127.0.0.1");

    if (process.platform !== "win32") {
      execFileSync("bash", ["-n"], { input: mac });
      execFileSync("bash", ["-n"], { input: linux });
      const titleLine = mac.split("\n").find((l) => l.startsWith("GAME_TITLE="))!;
      const evaluated = execFileSync("bash", ["-c", `${titleLine}\nprintf "%s" "$GAME_TITLE"`], {
        encoding: "utf8",
      });
      expect(evaluated).toBe(adversarialTitle);
    }

    const winTitleLine = win.split("\r\n").find((l) => l.startsWith("title "))!;
    expect(winTitleLine).not.toMatch(/[%!^&|<>()"`;,=]/);

    expect(mac).toContain("full===root||full.startsWith(root+path.sep)");
    expect(mac).toContain("res.writeHead(400)");
    expect(mac).toContain("PORT_FILE=");
    expect(win).toContain("full===root||full.startsWith(root+path.sep)");
    expect(win).toContain("res.writeHead(400)");
    // Windows launcher must start server BEFORE launching browser (inside listening callback / after bind)
    expect(win).not.toMatch(/start "" "%URL%"\r\n\s*(?:py|python|node)/i);
    expect(win).toContain("srv.on('listening'");
    expect(win).toContain("ThreadingHTTPServer");

    expect(() => buildDoubleClickLauncherFiles({ title: "Ok", entryHtml: "../escape.html" })).toThrow();
    expect(() => buildDoubleClickLauncherFiles({ title: "Ok", portHint: 80 })).toThrow();
  });

  it("hardens Node fallback server against sibling-directory traversal, malformed %, and busy port hints", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "pm-launcher-test-"));
    const gameDir = path.join(parent, "game");
    const siblingDir = path.join(parent, "game-secrets");
    const portFile = path.join(parent, "bound.port");
    const blocker = net.createServer();
    let child: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(gameDir, { recursive: true });
      await mkdir(siblingDir, { recursive: true });
      await writeFile(path.join(gameDir, "index.html"), "<h1>OK</h1>", "utf8");
      await writeFile(path.join(siblingDir, "secret.txt"), "TOP-SECRET", "utf8");

      await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
      const busyPort = (blocker.address() as net.AddressInfo).port;

      const files = buildDoubleClickLauncherFiles({ title: "Demo", portHint: busyPort });
      const mac = files.find((f) => f.path === "Launch-macOS.command")!.data.toString("utf8");
      const nodeJsMatch = mac.match(/NODE_JS='([^']+)'/);
      expect(nodeJsMatch?.[1]).toBeTruthy();

      child = spawn(process.execPath, ["-e", nodeJsMatch![1]!, gameDir, String(busyPort), portFile], {
        stdio: "ignore",
      });

      let boundPort = 0;
      for (let i = 0; i < 60; i++) {
        try {
          const txt = (await readFile(portFile, "utf8")).trim();
          if (txt) {
            boundPort = Number(txt);
            break;
          }
        } catch {
          // wait for bind
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(boundPort).toBeGreaterThan(0);
      expect(boundPort).not.toBe(busyPort);

      const rawGet = (rawPath: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.get({ hostname: "127.0.0.1", port: boundPort, path: rawPath }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          });
          req.on("error", reject);
        });

      const okRes = await rawGet("/index.html");
      expect(okRes.status).toBe(200);
      expect(okRes.body).toBe("<h1>OK</h1>");

      // Sibling directory traversal (raw .. and encoded %2e%2e) must return 403
      expect((await rawGet("/../game-secrets/secret.txt")).status).toBe(403);
      expect((await rawGet("/%2e%2e/game-secrets/secret.txt")).status).toBe(403);

      // Malformed percent encoding must return 400 and NOT crash server
      expect((await rawGet("/%E0%A4%A")).status).toBe(400);

      expect((await rawGet("/index.html")).status).toBe(200);
    } finally {
      child?.kill();
      blocker.close();
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe("Wave 4 vendor runtime contracts", () => {
  it("dispatches Unity lifecycle events with MRAID ready and viewable changes", async () => {
    const unity = await buildExportTargetPackage({
      targetId: "unity-ads", entries: makeSampleArtifactEntries(), ctaUrl: "https://example.com/install",
    });
    expect(unity.html).toContain('type="application/x-pressmake-pending"');
    const calls: string[] = [];
    const mraidListeners = new Map<string, (visible?: boolean) => void>();
    const windowListeners = new Map<string, (event: object) => void>();
    const world: Record<string, unknown> = {
      URL, Event,
      document: { readyState: "complete", querySelectorAll: () => [], addEventListener() {} },
      window: {
        dispatchEvent: (event: Event) => calls.push(event.type),
        addEventListener: (name: string, fn: (event: object) => void) => windowListeners.set(name, fn),
      },
      mraid: {
        getState: () => "loading",
        isViewable: () => false,
        addEventListener: (name: string, fn: (visible?: boolean) => void) => mraidListeners.set(name, fn),
        open: (url: string) => calls.push(url),
      },
    };
    vm.runInNewContext(unity.html!.match(/<script data-pm-ad-shim="unity-ads">([^]*?)<\/script>/)![1]!, world);
    const cta = world.PRESSMAKE_PLAYABLE_CTA as { open(): boolean };
    expect(calls).toEqual([]);
    mraidListeners.get("ready")!();
    expect(calls).toEqual([]);
    mraidListeners.get("viewableChange")!(true);
    expect(calls).toEqual(["pressmake:game-start"]);
    expect(cta.open()).toBe(false);
    windowListeners.get("keydown")!({});
    expect(cta.open()).toBe(true);
    mraidListeners.get("viewableChange")!(false);
    expect(cta.open()).toBe(false);
    mraidListeners.get("viewableChange")!(true);
    expect(calls).toEqual(["pressmake:game-start", "https://example.com/install", "pressmake:game-pause", "pressmake:game-resume"]);
  });

  it("executes Google ExitApi and both TikTok SDK CTA forms", async () => {
    const entries = makeSampleArtifactEntries();
    entries.delete("assets/config.json");
    for (const id of ["google-ads", "tiktok-pangle"] as const) {
      const pkg = await buildExportTargetPackage({ entries, targetId: id });
      const html = extractZipEntries(pkg.data).get("index.html")!.toString();
      const body = html.match(new RegExp(`<script data-pm-ad-shim="${id}">([^]*?)</script>`))![1]!;
      const calls: string[] = [];
      const window = {
        playableSDK: { openAppStore: () => calls.push("sdk") } as { openAppStore(): unknown } | undefined,
        openAppStore: () => calls.push("fallback"),
      };
      const world: Record<string, unknown> = { window, ExitApi: { exit: () => calls.push("exit") } };
      vm.runInNewContext(body, world);
      const cta = world.PRESSMAKE_PLAYABLE_CTA as { open(): boolean };
      expect(cta.open()).toBe(true);
      if (id === "tiktok-pangle") {
        window.playableSDK = undefined;
        expect(cta.open()).toBe(true);
      }
      expect(calls).toEqual(id === "google-ads" ? ["exit"] : ["sdk", "fallback"]);
    }
  });

  it("rejects Google external assets, disallowed types, and mismatched MIME", async () => {
    for (const [name, payload, message] of [
      ["tracker.js", 'fetch("https://cdn.example.com/file")', /external network reference/i],
      ["setup.exe", "binary", /file type/i],
      ["assets/bg.png", "not png", /MIME/i],
      ["assets/remote.css", 'body { background: url(//cdn.example.com/image.png); }', /external network reference/i],
    ] as const) {
      const entries = makeSampleArtifactEntries();
      entries.delete("assets/config.json");
      entries.set(name, Buffer.from(payload));
      await expect(buildExportTargetPackage({ targetId: "google-ads", entries })).rejects.toThrow(message);
    }
  });

  it("rejects desktop launcher filenames that collide ignoring case", async () => {
    const entries = makeSampleArtifactEntries();
    entries.set("launch-macos.command", Buffer.from("existing asset"));
    await expect(buildExportTargetPackage({ targetId: "desktop-launcher-zip", entries })).rejects.toThrow(/collides/);
  });

  it("labels platform exports as scaffolds and wires native, Telegram, and Discord bootstraps", async () => {
    for (const targetId of ["wechat-minigame", "douyin-minigame", "telegram-miniapp", "discord-activity"] as const) {
      const pkg = await buildExportTargetPackage({ entries: makeSampleArtifactEntries(), targetId });
      expect(pkg.profile.outputKind).toBe("scaffold");
      expect(pkg.checks).toContainEqual(expect.objectContaining({ id: "platform_scaffold", status: "warn" }));
      const files = extractZipEntries(pkg.data);
      expect(files.has("README-PLATFORM.txt")).toBe(true);
      if (targetId === "telegram-miniapp") {
        const html = files.get("index.html")!.toString();
        expect(html).toContain('src="https://telegram.org/js/telegram-web-app.js"');
        expect(html).toContain("tg.ready()");
      } else if (targetId === "discord-activity") {
        expect(files.get("discord-sdk-bootstrap.js")!.toString()).toContain("await sdk.ready()");
      } else {
        expect(files.get("game.js")!.toString()).toContain("api.createCanvas()");
      }
    }
  });

  it("tiers default core_web targets separately from the 14 quarantined extensions with honest maturity labels (ADR-006)", () => {
    const coreTargets = listCoreExportTargets();
    expect(coreTargets.map((t) => t.id)).toEqual(["fixed-link-qr", "itch-zip", "single-file-html"]);
    for (const target of coreTargets) {
      expect(target.surfaceTier).toBe("core_web");
      expect(target.maturity).toBe("production");
    }

    const coreProfiles = listCoreExportTargetProfiles();
    expect(coreProfiles.map((p) => p.id)).toEqual(["itch-zip"]);

    const quarantined = listQuarantinedExtensionTargets();
    expect(quarantined).toHaveLength(14);
    expect(coreProfiles.length + quarantined.length).toBe(15);

    const adTargets = quarantined.filter((p) => p.category === "playable-ad");
    expect(adTargets).toHaveLength(9);
    for (const ad of adTargets) {
      expect(ad.surfaceTier).toBe("quarantined_extension");
      expect(ad.maturity).toBe("scaffold");
      expect(Object.isFrozen(ad)).toBe(true);
      expect(ad.quarantineReason).toContain("ADR-006");
      expect(isQuarantinedExtensionTarget(ad.id)).toBe(true);
    }

    for (const scaffoldId of [
      "wechat-minigame",
      "douyin-minigame",
      "telegram-miniapp",
      "discord-activity",
      "desktop-launcher-zip",
    ] as const) {
      const profile = EXPORT_TARGET_PROFILES[scaffoldId];
      expect(profile.surfaceTier).toBe("quarantined_extension");
      expect(profile.maturity).toBe("scaffold");
      expect(profile.quarantineReason).toContain("ADR-006");
      expect(isQuarantinedExtensionTarget(scaffoldId)).toBe(true);
    }

    expect(isQuarantinedExtensionTarget("itch-zip")).toBe(false);
    expect(EXPORT_TARGET_PROFILES["itch-zip"].surfaceTier).toBe("core_web");
    expect(EXPORT_TARGET_PROFILES["itch-zip"].maturity).toBe("production");
  });
});
