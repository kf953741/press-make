import { readFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { assertNoSymlinkPath } from "@pressmake/core";
import {
  inferArtifactContentType,
  type BuiltArtifact,
  type PlayableAdBudgetTier,
  type PlayableAdMode,
} from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { writeAtomicExportFile, type ExportDestinationOptions } from "./export-destination.js";

export const MAX_SINGLE_FILE_HTML_BYTES = 24 * 1024 * 1024;
export const PLAYABLE_AD_STRICT_GZIP_BYTES = 2 * 1024 * 1024;
export const PLAYABLE_AD_STANDARD_GZIP_BYTES = 5 * 1024 * 1024;

export function classifyPlayableAdBudget(gzipBytes: number): PlayableAdBudgetTier {
  if (gzipBytes <= PLAYABLE_AD_STRICT_GZIP_BYTES) return "ad_ready_2mb";
  if (gzipBytes <= PLAYABLE_AD_STANDARD_GZIP_BYTES) return "ad_ready_5mb";
  return "web_only";
}

export interface ExportSingleFileHtmlOptions extends ExportDestinationOptions {
  playableAdMode?: PlayableAdMode;
  ctaUrl?: string;
}

export interface ExportSingleFileHtmlResult {
  outHtmlPath: string;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  inlinedEntryCount: number;
  embeddedAssetCount: number;
  htmlBytes: number;
  gzipBytes: number;
  playableAdMode: PlayableAdMode;
  budgetTier: PlayableAdBudgetTier;
  htmlSha256Hex: string;
}

const SIZE_ERROR = "Single-file HTML exceeds the 24 MiB limit. Export as itch.io ZIP instead.";
const ASSET_SCHEME = "pm-singlefile-asset:";
const HYDRATE = "<script>globalThis.__pmSingleFileHydrate()</script>";

function resolveRel(fromEntry: string, rawRef: string): string | null {
  const clean = rawRef.trim().split(/[?#]/)[0] ?? "";
  if (!clean || /^[a-z][a-z\d+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return null;
  const normalized = decoded.startsWith("/")
    ? path.posix.normalize(decoded.replace(/^\/+/, ""))
    : path.posix.join(path.posix.dirname(fromEntry), decoded);
  return !normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")
    ? null : normalized;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

// Use HTML parser offsets so untouched markup and raw script/style text retain their exact bytes.
function attributes(tag: DefaultTreeAdapterTypes.Element, omit: readonly string[] = []): string {
  return tag.attrs
    .filter(({ name }) => !omit.includes(name))
    .map(({ name, prefix, value }) => ` ${prefix ? `${prefix}:` : ""}${name}="${escapeAttr(value)}"`)
    .join("");
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

// Tokenize CSS strings and comments before looking for URL functions. The only
// edits are URL tokens that resolve to files in the sealed artifact.
function rewriteCssAssets(css: string, asset: (ref: string) => string | null): string {
  const stringToken = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
  const urlToken = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/iy;
  const edits: string[] = [];
  let copied = 0;
  let bytes = Buffer.byteLength(css);
  for (let i = 0; i < css.length;) {
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (css[i] === '"' || css[i] === "'") {
      stringToken.lastIndex = i;
      if (!stringToken.exec(css)) break;
      i = stringToken.lastIndex;
    } else if ((css[i] === "u" || css[i] === "U") && !/[-\w]/.test(css[i - 1] ?? "")) {
      urlToken.lastIndex = i;
      const token = urlToken.exec(css);
      if (!token) {
        i++;
        continue;
      }
      const replacement = asset(token[1] ?? token[2] ?? token[3]!);
      if (replacement) {
        const tokenText = `url("${ASSET_SCHEME}${replacement}")`;
        bytes += Buffer.byteLength(tokenText) - Buffer.byteLength(token[0]);
        if (bytes > MAX_SINGLE_FILE_HTML_BYTES) throw new Error(SIZE_ERROR);
        edits.push(css.slice(copied, i), tokenText);
        copied = urlToken.lastIndex;
      }
      i = urlToken.lastIndex;
    } else {
      i++;
    }
  }
  if (copied === 0) return css;
  edits.push(css.slice(copied));
  return edits.join("");
}

function makeLoaderShim(assetJson: string, sheetsJson: string): string {
  return String.raw`<script data-pm-singlefile-shim="1">
(function(){
  var A=Object.fromEntries(${assetJson});
  var sheets=${sheetsJson};
  var cache=Object.create(null);
  var baseDir=new URL(".",window.location.href).href;
  var winDrive=/^file:\/\/\/[A-Za-z]:\//.exec(baseDir);
  var rootOrigin=winDrive?winDrive[0]:new URL("/",window.location.href).href;
  function urlText(u){
    return typeof u==="string"?u:u&&typeof u.url==="string"?u.url:u&&typeof u.href==="string"?u.href:"";
  }
  function lookup(s){
    var raw=s.split(/[?#]/)[0];
    try{raw=decodeURIComponent(raw);}catch(e){return null;}
    var segs=raw.replace(/\\/g,"/").split("/"),out=[];
    for(var i=0;i<segs.length;i++){
      var seg=segs[i];
      if(!seg||seg===".")continue;
      if(seg===".."){if(out.length>0)out.pop();else return null;}
      else out.push(seg);
    }
    var p=out.join("/");
    return Object.prototype.hasOwnProperty.call(A,p)?p:null;
  }
  function norm(u){
    var s=urlText(u);
    if(s.indexOf(baseDir)===0){var local=lookup(s.slice(baseDir.length));if(local)return local;}
    if(s.indexOf(rootOrigin)===0)return lookup(s.slice(rootOrigin.length));
    if(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)||s.indexOf("//")===0)return null;
    return lookup(s);
  }
  function toDataUrl(k){
    if(!cache[k])cache[k]="data:"+A[k][0]+";base64,"+A[k][1];
    return cache[k];
  }
  function assetUrl(input){
    var u=urlText(input),k=norm(u);
    if(!k)return null;
    var fragment=u.indexOf("#");
    return toDataUrl(k)+(fragment<0?"":u.slice(fragment));
  }
  function toBytes(k){
    var bin=atob(A[k][1]),out=new Uint8Array(bin.length);
    for(var i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);
    return out;
  }
  globalThis.__pmSingleFileModuleUrl=function(rel){return new URL(rel,baseDir).href;};
  var origFetch=window.fetch;
  if(origFetch){
    window.fetch=function(input){
      var u=urlText(input);
      if(/(?:^|[\/])__pm_bridge_nonce(?:[?#]|$)/.test(u)){
        return Promise.resolve(new Response("",{status:404}));
      }
      var k=norm(u);
      if(k){return Promise.resolve(new Response(toBytes(k),{status:200,headers:{"Content-Type":A[k][0]}}));}
      return origFetch.apply(this,arguments);
    };
  }
  function rewriteCss(v){
    if(typeof v!=="string")return v;
    return v.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi,function(m,a,b,c){
      var url=assetUrl(a||b||c||"");
      return url?'url("'+url+'")':m;
    });
  }
  function restoreCss(v){
    return v.replace(/url\("pm-singlefile-asset:([^"]+)"\)/g,function(m,ref){
      var url=assetUrl(ref);
      return url?'url("'+url+'")':m;
    });
  }
  var marker="data-pm-singlefile-";
  var restoreAttrs=["src","poster","style"];
  var marked="[data-pm-singlefile-sheet],[data-pm-singlefile-src],[data-pm-singlefile-poster],[data-pm-singlefile-style]";
  if(typeof document!=="undefined"){
    var setAttribute=Element.prototype.setAttribute;
    function restore(el){
      var sheet=el.getAttribute(marker+"sheet");
      if(sheet!==null){
        el.removeAttribute(marker+"sheet");
        el.textContent=restoreCss(sheets[Number(sheet)]);
      }
      restoreAttrs.forEach(function(attr){
        var val=el.getAttribute(marker+attr);
        if(val===null)return;
        el.removeAttribute(marker+attr);
        setAttribute.call(el,attr,attr==="style"?restoreCss(val):assetUrl(val)||val);
      });
    }
    globalThis.__pmSingleFileHydrate=function(){document.querySelectorAll(marked).forEach(restore);};
    var observer=new MutationObserver(function(records){
      for(var i=0;i<records.length;i++)records[i].addedNodes.forEach(function(node){
        if(node.nodeType!==1)return;
        if(node.matches(marked))restore(node);
        node.querySelectorAll(marked).forEach(restore);
      });
    });
    observer.observe(document,{childList:true,subtree:true});
    document.addEventListener("DOMContentLoaded",function(){
      observer.disconnect();
      globalThis.__pmSingleFileHydrate();
    },{once:true});
  }
  var styleProtos=[];
  if(typeof CSSStyleDeclaration!=="undefined"&&CSSStyleDeclaration.prototype)styleProtos.push(CSSStyleDeclaration.prototype);
  if(typeof CSSStyleProperties!=="undefined"&&CSSStyleProperties.prototype)styleProtos.push(CSSStyleProperties.prototype);
  styleProtos.forEach(function(sp){
    ["backgroundImage","background","cssText"].forEach(function(prop){
      var d=Object.getOwnPropertyDescriptor(sp,prop);
      if(d&&d.set){
        Object.defineProperty(sp,prop,{
          configurable:true,enumerable:d.enumerable,get:d.get,
          set:function(v){d.set.call(this,rewriteCss(v));}
        });
      }
    });
    var setPropDesc=Object.getOwnPropertyDescriptor(sp,"setProperty");
    if(setPropDesc&&typeof setPropDesc.value==="function"){
      var origCssSet=setPropDesc.value;
      sp.setProperty=function(p,v,pr){
        return origCssSet.call(this,p,rewriteCss(v),pr);
      };
    }
  });
  if(typeof HTMLElement!=="undefined"&&typeof Proxy!=="undefined"&&typeof WeakMap!=="undefined"){
    var styleDesc=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"style");
    if(styleDesc&&styleDesc.get){
      var styleProxyCache=new WeakMap();
      Object.defineProperty(HTMLElement.prototype,"style",{
        configurable:true,enumerable:styleDesc.enumerable,
        get:function(){
          var raw=styleDesc.get.call(this);
          if(!raw)return raw;
          var cached=styleProxyCache.get(raw);
          if(cached)return cached;
          var px=new Proxy(raw,{
            get:function(t,p){
              var v=Reflect.get(t,p,t);
              return typeof v==="function"?v.bind(t):v;
            },
            set:function(t,p,v){
              if(typeof v==="string"&&(p==="backgroundImage"||p==="background"||p==="cssText"||p==="maskImage"||p==="borderImageSource")){
                v=rewriteCss(v);
              }
              return Reflect.set(t,p,v,t);
            }
          });
          styleProxyCache.set(raw,px);
          return px;
        },
        set:styleDesc.set?function(v){styleDesc.set.call(this,typeof v==="string"?rewriteCss(v):v);}:undefined
      });
    }
  }
  if(typeof XMLHttpRequest!=="undefined"&&XMLHttpRequest.prototype){
    var origOpen=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(method,url){
      var u=typeof url==="string"?url:(url&&typeof url.href==="string"?url.href:String(url||""));
      var k=norm(u);
      if(k){arguments[1]=toDataUrl(k);}
      return origOpen.apply(this,arguments);
    };
  }
  function patchProp(proto,prop){
    if(!proto)return;
    var desc=Object.getOwnPropertyDescriptor(proto,prop);
    if(!desc||!desc.set)return;
    Object.defineProperty(proto,prop,{
      configurable:true,
      enumerable:desc.enumerable,
      get:desc.get,
      set:function(v){var url=assetUrl(v);desc.set.call(this,url||v);}
    });
  }
  if(typeof HTMLImageElement!=="undefined")patchProp(HTMLImageElement.prototype,"src");
  if(typeof HTMLMediaElement!=="undefined")patchProp(HTMLMediaElement.prototype,"src");
  if(typeof HTMLSourceElement!=="undefined")patchProp(HTMLSourceElement.prototype,"src");
  if(typeof window.Audio==="function"){
    var OrigAudio=window.Audio;
    window.Audio=function(src){
      src=assetUrl(src)||src;
      return arguments.length?new OrigAudio(src):new OrigAudio();
    };
    window.Audio.prototype=OrigAudio.prototype;
  }
  if(typeof Element!=="undefined"&&Element.prototype){
    var origSetAttr=Element.prototype.setAttribute;
    Element.prototype.setAttribute=function(name,val){
      if(typeof val==="string"){
        var lname=String(name||"").toLowerCase();
        if(lname==="src"||lname==="href"){
          val=assetUrl(val)||val;
        }else if(lname==="style"){
          val=rewriteCss(val);
        }
      }
      return origSetAttr.call(this,name,val);
    };
  }
})();
</script>`;
}

function validateOptionalCtaUrl(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512) {
    throw new Error("CTA URL exceeds maximum length of 512 characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("CTA URL must be a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Disallowed CTA URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (!/^https?:\/\/[^/\\\s?#]/i.test(trimmed)) {
    throw new Error("CTA URL must be a valid http:// or https:// URL");
  }
  return parsed.toString();
}

function makeMraidPlayableShim(defaultCtaUrl: string | undefined, hasSdkScript: boolean): string {
  const defaultUrlJson = scriptJson(defaultCtaUrl ?? "");
  return String.raw`<script>
(() => {
  const defaultUrl = ${defaultUrlJson};
  // MRAID containers that declare their environment supply this reserved script.
  // Preinjected SDKs and standalone/Meta/ExitApi hosts need no additional request.
  let sdkRequest = null;
  if (!${hasSdkScript} && globalThis.MRAID_ENV && !globalThis.mraid) {
    const script = document.createElement("script");
    script.src = "mraid.js";
    sdkRequest = new Promise((resolve) => {
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", resolve, { once: true });
    });
    sdkRequest.then(() => { sdkRequest = null; });
    document.head.appendChild(script);
  }
  const safeUrl = (u) => {
    if (typeof u !== "string" || !u.trim()) return defaultUrl;
    const candidate = u.trim();
    if (!/^https?:\/\/[^/\\\s?#]/i.test(candidate)) return "";
    try {
      return new URL(candidate).toString();
    } catch { return ""; }
  };
  const isLoading = (m) => typeof m?.getState === "function" && m.getState() === "loading";
  const open = (overrideUrl) => {
    if (sdkRequest) return false;
    const target = safeUrl(overrideUrl);
    try {
      const mraid = globalThis.mraid;
      if (target && typeof mraid?.open === "function") {
        if (isLoading(mraid)) return false;
        mraid.open(target);
        return true;
      }
      if (globalThis.FbPlayableAd && typeof globalThis.FbPlayableAd.onCTAClick === "function") {
        globalThis.FbPlayableAd.onCTAClick();
        return true;
      }
      if (globalThis.ExitApi && typeof globalThis.ExitApi.exit === "function") {
        globalThis.ExitApi.exit();
        return true;
      }
      if (target && typeof globalThis.open === "function") {
        globalThis.open(target, "_blank", "noopener,noreferrer");
        return true;
      }
    } catch {}
    return false;
  };
  const ready = (cb) => {
    if (typeof cb !== "function") return;
    if (sdkRequest) {
      sdkRequest.then(() => ready(cb));
      return;
    }
    const m = globalThis.mraid;
    if (!isLoading(m)) {
      cb();
      return;
    }
    let called = false;
    const onReady = () => {
      if (called) return;
      called = true;
      m.removeEventListener?.("ready", onReady);
      cb();
    };
    m.addEventListener?.("ready", onReady);
  };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({ mode: "mraid", defaultCtaUrl: defaultUrl, open, ready });

  const mountCta = () => {
    const cta = document.createElement("button");
    cta.id = "pressmake-playable-cta";
    cta.type = "button";
    cta.textContent = "Learn more";
    cta.disabled = true;
    Object.assign(cta.style, {
      position: "fixed",
      bottom: "max(88px, calc(env(safe-area-inset-bottom) + 76px))",
      right: "max(12px, env(safe-area-inset-right))",
      zIndex: "2147483647",
      minHeight: "44px",
      padding: "0 16px",
      borderRadius: "22px",
      border: "1px solid #334155",
      background: "#fff",
      color: "#0f172a",
      font: "600 15px/1.2 system-ui, sans-serif",
      cursor: "pointer",
      touchAction: "manipulation",
    });
    cta.addEventListener("click", (event) => {
      event.stopPropagation();
      cta.textContent = globalThis.PRESSMAKE_PLAYABLE_CTA.open() ? "Learn more" : "Link unavailable";
    });
    document.body.appendChild(cta);
    globalThis.PRESSMAKE_PLAYABLE_CTA.ready(() => { cta.disabled = false; });
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountCta, { once: true });
  } else {
    mountCta();
  }
})();
</script>`;
}

export function buildSingleFileHtmlFromEntries(
  entries: ReadonlyMap<string, Buffer>,
  opts?: { playableAdMode?: PlayableAdMode; ctaUrl?: string },
): {
  html: string;
  inlinedEntryCount: number;
  embeddedAssetCount: number;
  playableAdMode: PlayableAdMode;
} {
  const playableAdMode: PlayableAdMode = opts?.playableAdMode ?? "standard";
  const validatedCtaUrl = validateOptionalCtaUrl(opts?.ctaUrl);
  const indexBuf = entries.get("index.html");
  if (!indexBuf) throw new Error("Sealed artifact is missing root index.html");
  let rawBytes = 0;
  for (const [rel, data] of entries) {
    if (/\.(?:wasm|pck)$/i.test(rel)) {
      throw new Error("单文件 HTML 导出暂不支持包含 WASM / Godot .pck 的大型导出包，请使用「导出 itch.io ZIP」。");
    }
    rawBytes += data.byteLength;
    if (rawBytes > MAX_SINGLE_FILE_HTML_BYTES) throw new Error(SIZE_ERROR);
  }

  const source = indexBuf.toString("utf8");
  const document = parse(source, { sourceCodeLocationInfo: true });
  const inlined = new Set(["index.html"]);
  const sheets: string[] = [];
  const linkedSheets = new Map<string, number>();
  const referenced = new Set<string>();
  const edits: Array<{ start: number; end: number; value: string }> = [];
  let outputBytes = 0;
  let needsHydration = false;
  let hydrateAtEnd = false;
  let hasMraidSdkScript = false;
  let shimOffset = document.childNodes.find((node) => node.nodeName === "#documentType")
    ?.sourceCodeLocation?.endOffset ?? (source.startsWith("\uFEFF") ? 1 : 0);

  const reserve = (bytes: number) => {
    outputBytes += bytes;
    if (outputBytes > MAX_SINGLE_FILE_HTML_BYTES) throw new Error(SIZE_ERROR);
  };
  const edit = (start: number, end: number, value: string) => {
    reserve(Buffer.byteLength(value));
    edits.push({ start, end, value });
  };
  const asset = (from: string, ref: string): string | null => {
    const rel = resolveRel(from, ref);
    if (!rel || rel === "index.html" || !entries.has(rel)) return null;
    referenced.add(rel);
    const fragment = ref.indexOf("#");
    return rel + (fragment < 0 ? "" : encodeURI(ref.slice(fragment)));
  };
  const addSheet = (css: string) => {
    const id = sheets.length;
    if (id > 0) reserve(1);
    const encoded = scriptJson(css);
    reserve(Buffer.byteLength(encoded));
    sheets.push(encoded);
    needsHydration = hydrateAtEnd = true;
    return id;
  };

  const nodes: DefaultTreeAdapterTypes.Node[] = [document];
  const elements = new Map<number, DefaultTreeAdapterTypes.Element>();
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    if ("tagName" in node && node.sourceCodeLocation?.startTag) {
      elements.set(node.sourceCodeLocation.startTag.startOffset, node);
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) nodes.push(child);
    }
  }

  const scan = (node: DefaultTreeAdapterTypes.Element): void => {
    const tags = node.sourceCodeLocation!;
    const start = tags.startTag!;
    const end = tags.endTag;
    const get = (name: string) => node.attrs.find((attr) => attr.name === name)?.value;
    if (node.tagName === "head") shimOffset = start.endOffset;
    if (node.tagName === "script") {
      if (playableAdMode === "mraid" && resolveRel("index.html", get("src") ?? "") === "mraid.js") {
        hasMraidSdkScript = true;
      }
      if (needsHydration) {
        edit(start.startOffset, start.startOffset, HYDRATE);
        needsHydration = false;
      }
      const rel = resolveRel("index.html", get("src") ?? "");
      if (rel && entries.has(rel) && end) {
        inlined.add(rel);
        const isModule = get("type")?.trim().toLowerCase() === "module";
        const js = entries.get(rel)!.toString("utf8");
        const content = isModule
          ? `import.meta.url = globalThis.__pmSingleFileModuleUrl(${scriptJson(`./${rel}`)});\n${js}`
          : js;
        const keep = attributes(node, ["src", "integrity"]);
        const open = `<script${keep} data-pm-inlined="${escapeAttr(rel)}"`;
        // Data URLs preserve executable source when HTML raw text cannot contain
        // it safely, and keep the async/defer behavior of external classic scripts.
        if (/<(?:\/script(?=[\t\n\f\r />])|!--)/i.test(content) ||
            (!isModule && (get("async") !== undefined || get("defer") !== undefined))) {
          const size = 4 * Math.ceil(Buffer.byteLength(content) / 3);
          if (outputBytes + size > MAX_SINGLE_FILE_HTML_BYTES) throw new Error(SIZE_ERROR);
          const data = Buffer.from(content).toString("base64");
          edit(start.startOffset, end.endOffset, `${open} src="data:text/javascript;base64,${data}"></script>`);
        } else {
          edit(start.startOffset, end.endOffset, `${open}>\n${content}\n</script>`);
        }
      }
      return;
    }
    if (node.tagName === "style" && end) {
      const css = source.slice(start.endOffset, end.startOffset);
      const compiled = rewriteCssAssets(css, (ref) => asset("index.html", ref));
      if (css !== compiled) {
        const sheet = addSheet(compiled);
        edit(start.startOffset, end.endOffset, `<style${attributes(node)} data-pm-singlefile-sheet="${sheet}"></style>`);
      }
      return;
    }
    if (node.tagName === "link" && get("rel")?.toLowerCase().split(/\s+/).includes("stylesheet")) {
      const rel = resolveRel("index.html", get("href") ?? "");
      if (rel && entries.has(rel)) {
        inlined.add(rel);
        let sheet = linkedSheets.get(rel);
        if (sheet === undefined) {
          sheet = addSheet(rewriteCssAssets(entries.get(rel)!.toString("utf8"), (ref) => asset(rel, ref)));
          linkedSheets.set(rel, sheet);
        }
        needsHydration = hydrateAtEnd = true;
        const keep = ["media", "title", "nonce"]
          .map((name) => get(name) === undefined ? "" : ` ${name}="${escapeAttr(get(name)!)}"`).join("");
        edit(start.startOffset, start.endOffset,
          `<style data-pm-inlined="${escapeAttr(rel)}"${keep} data-pm-singlefile-sheet="${sheet}"></style>`);
        return;
      }
    }
    const markers: Record<string, string> = {};
    for (const name of ["src", "poster"]) {
      const rel = asset("index.html", get(name) ?? "");
      if (rel) markers[name] = rel;
    }
    const style = get("style");
    if (style) {
      const compiled = rewriteCssAssets(style, (ref) => asset("index.html", ref));
      if (compiled !== style) markers.style = compiled;
    }
    if (Object.keys(markers).length > 0) {
      needsHydration = hydrateAtEnd = true;
      const markerAttrs = Object.entries(markers)
        .map(([name, rel]) => ` data-pm-singlefile-${name}="${escapeAttr(rel)}"`).join("");
      const closing = source.slice(start.startOffset, start.endOffset).endsWith("/>") ? "/>" : ">";
      const tagName = node.namespaceURI === "http://www.w3.org/1999/xhtml"
        ? node.tagName : source.slice(start.startOffset + 1, start.endOffset).split(/[\s/>]/)[0];
      edit(start.startOffset, start.endOffset,
        `<${tagName}${attributes(node, Object.keys(markers))}${markerAttrs}${closing}`);
    }
  };
  for (const offset of [...elements.keys()].sort((a, b) => a - b)) scan(elements.get(offset)!);

  const assets: string[] = [];
  for (const [rel, data] of entries) {
    if (inlined.has(rel) && !referenced.has(rel)) continue;
    const mime = inferArtifactContentType(rel).split(";")[0]!;
    const prefix = `[${scriptJson(rel)},[${scriptJson(mime)},"`;
    const suffix = '"]]';
    reserve(Buffer.byteLength(prefix) + 4 * Math.ceil(data.byteLength / 3) + suffix.length + (assets.length > 0 ? 1 : 0));
    assets.push(prefix + data.toString("base64") + suffix);
  }

  // Count shim overhead separately. Asset and stylesheet bytes were checked
  // before encoding or adding each entry, so repeated URLs never expand the file.
  const mraidShim = playableAdMode === "mraid" ? `${makeMraidPlayableShim(validatedCtaUrl, hasMraidSdkScript)}\n` : "";
  reserve(Buffer.byteLength(makeLoaderShim("[]", "[]")) + 1 + Buffer.byteLength(mraidShim));
  edits.unshift({
    start: shimOffset, end: shimOffset,
    value: `${makeLoaderShim(`[${assets.join(",")}]`, `[${sheets.join(",")}]`)}\n${mraidShim}`,
  });
  if (hydrateAtEnd) edit(source.length, source.length, HYDRATE);
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end, value } of edits) {
    const unchanged = source.slice(cursor, start);
    reserve(Buffer.byteLength(unchanged));
    parts.push(unchanged, value);
    cursor = end;
  }
  const tail = source.slice(cursor);
  reserve(Buffer.byteLength(tail));
  parts.push(tail);
  return { html: parts.join(""), inlinedEntryCount: inlined.size, embeddedAssetCount: assets.length, playableAdMode };
}

export async function exportSealedArtifactToSingleHtml(
  artifact: BuiltArtifact,
  outHtmlPath: string,
  opts?: ExportSingleFileHtmlOptions,
): Promise<ExportSingleFileHtmlResult> {
  const verified = await verifyBuiltArtifactOnDisk(artifact);
  const entries = new Map<string, Buffer>();
  let totalRaw = 0;
  for (const file of verified.canonicalManifest.files) {
    opts?.signal?.throwIfAborted();
    totalRaw += file.bytes;
    if (totalRaw > MAX_SINGLE_FILE_HTML_BYTES) throw new Error(SIZE_ERROR);
    const absPath = path.join(verified.canonicalOutDir, file.path);
    await assertNoSymlinkPath(absPath, { leaf: "file" });
    const data = await readFile(absPath);
    if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
      throw new Error(`Artifact byte verification failed while packaging ${file.path}`);
    }
    entries.set(file.path, data);
  }

  const built = buildSingleFileHtmlFromEntries(entries, {
    ...(opts?.playableAdMode ? { playableAdMode: opts.playableAdMode } : {}),
    ...(opts?.ctaUrl ? { ctaUrl: opts.ctaUrl } : {}),
  });
  const htmlBuf = Buffer.from(built.html, "utf8");
  const gzipBytes = gzipSync(htmlBuf, { level: 9 }).byteLength;
  const resolvedOut = await writeAtomicExportFile(outHtmlPath, htmlBuf, opts);
  return {
    outHtmlPath: resolvedOut,
    artifactDigestHex: verified.artifactDigestHex,
    artifactDigestLabel: verified.artifactDigestLabel,
    inlinedEntryCount: built.inlinedEntryCount,
    embeddedAssetCount: built.embeddedAssetCount,
    htmlBytes: htmlBuf.byteLength,
    gzipBytes,
    playableAdMode: built.playableAdMode,
    budgetTier: classifyPlayableAdBudget(gzipBytes),
    htmlSha256Hex: sha256Hex(htmlBuf),
  };
}
