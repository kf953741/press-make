import path from "node:path";
import { Script } from "node:vm";
import { transformSync } from "esbuild";
import { gzipSync } from "node:zlib";
import { inferArtifactContentType } from "@pressmake/protocol";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { assertAdCssUrls, assertAdHtmlUrls, attribute, isJavaScriptTag } from "./ad-validation.js";
import { getExportTargetProfile } from "./profiles.js";

const ASSET_SCHEME = "pm-singlefile-asset:";
const HYDRATE = "<script>globalThis.__pmSingleFileHydrate()</script>";
const MAX_MOLOCO_BYTES = getExportTargetProfile("moloco").maxBytes;
const SIZE_ERROR = "Moloco single-file HTML exceeds the raw 5 MB upload limit.";

export interface ResolveMolocoNoXhrOptions {
  ctaUrl?: string;
}

export interface ResolveMolocoNoXhrResult {
  html: string;
  htmlBytes: number;
  gzipBytes: number;
  inlinedEntryCount: number;
  embeddedAssetCount: number;
  rewrittenXhrCount: number;
  rewrittenFetchCount: number;
}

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
    ? null
    : normalized;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function attributes(tag: DefaultTreeAdapterTypes.Element, omit: readonly string[] = []): string {
  return tag.attrs
    .filter(({ name }) => !omit.includes(name))
    .map(({ name, prefix, value }) => ` ${prefix ? `${prefix}:` : ""}${name}="${escapeAttr(value)}"`)
    .join("");
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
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

function rewriteCssAssets(css: string, asset: (ref: string) => string | null): string {
  const stringToken = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
  const urlToken = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/iy;
  const edits: string[] = [];
  let copied = 0;
  let bytes = Buffer.byteLength(css);
  for (let i = 0; i < css.length; ) {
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
        if (bytes > MAX_MOLOCO_BYTES) throw new Error(SIZE_ERROR);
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

const OFFLINE_GLOBALS: Record<string, string> = {
  XMLHttpRequest: "globalThis.__pmFakeXhrCtor",
  ActiveXObject: "globalThis.__pmFakeXhrCtor",
  fetch: "globalThis.__pmAssetFetch",
};

function offlineDefines(): Record<string, string> {
  const define = { ...OFFLINE_GLOBALS };
  for (const [name, replacement] of Object.entries(OFFLINE_GLOBALS)) {
    for (const root of ["window", "globalThis", "self"]) define[`${root}.${name}`] = replacement;
  }
  return define;
}

/** Rewrite only free browser globals. The parser preserves shadowed bindings and property keys. */
export function rewriteJsForMolocoNoXhr(source: string, modulePath?: string): {
  code: string;
  rewrittenXhrCount: number;
  rewrittenFetchCount: number;
} {
  const define = offlineDefines();
  if (modulePath !== undefined) {
    // esbuild replaces import.meta itself when converting a sealed module to a script.
    define["import.meta.url"] = "__pressmakeMolocoModuleUrl";
    source = `const __pressmakeMolocoModuleUrl = globalThis.__pmSingleFileModuleUrl(${scriptJson(modulePath)});
${source}`;
  }
  const { code } = transformSync(source, {
    define,
    target: "esnext",
    ...(modulePath !== undefined ? { format: "iife" as const } : {}),
    minifyWhitespace: true,
    legalComments: "none",
    logLevel: "silent",
  });
  new Script(code);
  return {
    code,
    rewrittenXhrCount: (code.match(/\b__pmFakeXhrCtor\b/g) ?? []).length,
    rewrittenFetchCount: (code.match(/\b__pmAssetFetch\b/g) ?? []).length,
  };
}

function makeMolocoLoaderShim(assetJson: string, sheetsJson: string): string {
  return String.raw`<script data-pm-moloco-shim="1">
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
  function decodeUtf8(bytes){
    if(typeof TextDecoder!=="undefined")return new TextDecoder("utf-8").decode(bytes);
    var s="";
    for(var i=0;i<bytes.length;i++)s+=String.fromCharCode(bytes[i]);
    return s;
  }
  var scheduleTask=typeof queueMicrotask==="function"
    ?queueMicrotask
    :function(fn){Promise.resolve().then(fn);};
  globalThis.__pmSingleFileModuleUrl=function(rel){return new URL(rel,baseDir).href;};
  function FakeAssetRequest(){
    this.readyState=0;
    this.status=0;
    this.statusText="";
    this.responseType="";
    this.response=null;
    this.responseText="";
    this.responseURL="";
    this.timeout=0;
    this.withCredentials=false;
    this.onload=null;
    this.onerror=null;
    this.onabort=null;
    this.onreadystatechange=null;
    this.onloadend=null;
    this.onprogress=null;
    this._key=null;
    this._mime=null;
    this._aborted=false;
    this._reqHeaders=Object.create(null);
    this._listeners=Object.create(null);
  }
  FakeAssetRequest.UNSENT=0;
  FakeAssetRequest.OPENED=1;
  FakeAssetRequest.HEADERS_RECEIVED=2;
  FakeAssetRequest.LOADING=3;
  FakeAssetRequest.DONE=4;
  FakeAssetRequest.prototype.UNSENT=0;
  FakeAssetRequest.prototype.OPENED=1;
  FakeAssetRequest.prototype.HEADERS_RECEIVED=2;
  FakeAssetRequest.prototype.LOADING=3;
  FakeAssetRequest.prototype.DONE=4;
  FakeAssetRequest.prototype._emit=function(type){
    var evt={type:type,target:this,currentTarget:this,lengthComputable:true,loaded:1,total:1};
    var handler=this["on"+type];
    if(typeof handler==="function"){try{handler.call(this,evt);}catch(e){}}
    var list=this._listeners[type];
    if(list){for(var i=0;i<list.length;i++){try{list[i].call(this,evt);}catch(e){}}}
  };
  FakeAssetRequest.prototype.addEventListener=function(type,fn){
    if(typeof fn!=="function")return;
    if(!this._listeners[type])this._listeners[type]=[];
    if(this._listeners[type].indexOf(fn)<0)this._listeners[type].push(fn);
  };
  FakeAssetRequest.prototype.removeEventListener=function(type,fn){
    var list=this._listeners[type];
    if(!list)return;
    var idx=list.indexOf(fn);
    if(idx>=0)list.splice(idx,1);
  };
  FakeAssetRequest.prototype.open=function(method,url){
    this._aborted=false;
    var u=urlText(url);
    this.responseURL=u;
    this._key=norm(u);
    this.readyState=1;
    this._emit("readystatechange");
  };
  FakeAssetRequest.prototype.setRequestHeader=function(k,v){
    this._reqHeaders[String(k||"").toLowerCase()]=String(v||"");
  };
  FakeAssetRequest.prototype.overrideMimeType=function(mime){
    this._mime=String(mime||"");
  };
  FakeAssetRequest.prototype.getResponseHeader=function(name){
    var lower=String(name||"").toLowerCase();
    if(lower==="content-type"&&this._key)return this._mime||A[this._key][0];
    return null;
  };
  FakeAssetRequest.prototype.getAllResponseHeaders=function(){
    if(!this._key)return "";
    return "content-type: "+(this._mime||A[this._key][0])+"\r\n";
  };
  FakeAssetRequest.prototype.abort=function(){
    this._aborted=true;
    this.status=0;
    this.readyState=4;
    this._emit("abort");
    this._emit("loadend");
  };
  FakeAssetRequest.prototype.send=function(){
    var self=this;
    scheduleTask(function(){
      if(self._aborted)return;
      var k=self._key;
      if(!k){
        self.status=404;
        self.statusText="Not Found";
        self.readyState=4;
        self._emit("readystatechange");
        self._emit("error");
        self._emit("loadend");
        return;
      }
      try{
        var bytes=toBytes(k);
        var mime=self._mime||A[k][0];
        if(self.responseType==="arraybuffer"){
          self.response=bytes.buffer;
        }else if(self.responseType==="blob"){
          self.response=new Blob([bytes],{type:mime});
        }else if(self.responseType==="json"){
          self.response=JSON.parse(decodeUtf8(bytes));
        }else{
          self.responseText=decodeUtf8(bytes);
          self.response=self.responseText;
        }
        self.status=200;
        self.statusText="OK";
        self.readyState=4;
        self._emit("readystatechange");
        self._emit("progress");
        self._emit("load");
        self._emit("loadend");
      }catch(e){
        self.status=500;
        self.statusText="Decode Error";
        self.readyState=4;
        self._emit("readystatechange");
        self._emit("error");
        self._emit("loadend");
      }
    });
  };
  globalThis.__pmFakeXhrCtor=FakeAssetRequest;
  globalThis.__pmFakeXhr=function(){return new FakeAssetRequest();};
  globalThis.__pmAssetFetch=function(input){
    var u=urlText(input);
    if(/(?:^|[\/])__pm_bridge_nonce(?:[?#]|$)/.test(u)){
      return Promise.resolve(new Response("",{status:404}));
    }
    var k=norm(u);
    if(k){
      return Promise.resolve(new Response(toBytes(k),{status:200,headers:{"Content-Type":A[k][0]}}));
    }
    return Promise.resolve(new Response("",{status:404}));
  };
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

function makeMolocoCtaShim(defaultCtaUrl: string | undefined): string {
  const defaultUrlJson = scriptJson(defaultCtaUrl ?? "");
  return String.raw`<script data-pm-moloco-cta="1">
(() => {
  const defaultUrl = ${defaultUrlJson};
  const open = () => {
    try {
      if (globalThis.FbPlayableAd && typeof globalThis.FbPlayableAd.onCTAClick === "function") {
        globalThis.FbPlayableAd.onCTAClick();
        return true;
      }
    } catch {}
    return false;
  };
  const ready = (cb) => {
    if (typeof cb === "function") cb();
  };
  globalThis.PRESSMAKE_PLAYABLE_CTA = Object.freeze({
    mode: "moloco",
    defaultCtaUrl: defaultUrl,
    open,
    ready,
  });
  const mountCta = () => {
    if (typeof document === "undefined" || !document.body) return;
    const cta = document.createElement("button");
    cta.id = "pressmake-playable-cta";
    cta.type = "button";
    cta.textContent = "Install";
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
      globalThis.PRESSMAKE_PLAYABLE_CTA.open();
    });
    document.body.appendChild(cta);
  };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountCta, { once: true });
    } else {
      mountCta();
    }
  }
})();
</script>`;
}

/**
 * Fail-closed static validator enforcing Moloco's zero-XHR, zero-fetch, zero-mraid.js,
 * zero-ActiveXObject, and zero-external-resource constraints.
 */
export function assertNoXhrOrNetworkCalls(html: string, allowedCtaUrl?: string): void {
  if (/mraid\.js/i.test(html)) {
    throw new Error("Moloco compliance violation: forbidden mraid.js reference found in output HTML");
  }
  assertAdHtmlUrls(html, {
    ...(allowedCtaUrl ? { allowedCta: allowedCtaUrl } : {}),
    checkScript(body, node) {
      if (attribute(node, "src") !== undefined) {
        throw new Error("Moloco compliance violation: all scripts must be inline");
      }
      new Script(body);
      const { code } = transformSync(body, {
        define: Object.fromEntries(Object.keys(offlineDefines()).map((name) => [name, "__pmDisallowedBrowserNetwork"])),
        minifySyntax: true,
        logLevel: "silent",
      });
      if (/\b__pmDisallowedBrowserNetwork\b|\bnavigator\s*\.\s*sendBeacon\s*\(/.test(code)) {
        throw new Error("Moloco compliance violation: browser network API in generated script");
      }
      if (attribute(node, "data-pm-moloco-shim") !== undefined) {
        const sheets = /var sheets=(\[[^\n]*\]);/.exec(body);
        if (!sheets?.[1]) throw new Error("Missing Moloco inline stylesheet manifest");
        for (const sheet of JSON.parse(sheets[1]) as string[]) assertAdCssUrls(sheet, "inlined stylesheet");
      }
    },
  });
}

/**
 * Builds a Moloco-compliant strict no-XHR single-file HTML playable ad from artifact entries.
 */
export function resolveMolocoNoXhrHtml(
  entries: ReadonlyMap<string, Buffer>,
  opts?: ResolveMolocoNoXhrOptions,
): ResolveMolocoNoXhrResult {
  const validatedCtaUrl = validateOptionalCtaUrl(opts?.ctaUrl);
  const indexBuf = entries.get("index.html");
  if (!indexBuf) throw new Error("Sealed artifact is missing root index.html");

  let rawBytes = 0;
  for (const [rel, data] of entries) {
    if (/\.(?:wasm|pck)$/i.test(rel)) {
      throw new Error("Moloco playable ad export does not support .wasm or .pck binaries");
    }
    rawBytes += data.byteLength;
    if (rawBytes > MAX_MOLOCO_BYTES) throw new Error(SIZE_ERROR);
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
  let rewrittenXhrCount = 0;
  let rewrittenFetchCount = 0;
  let shimOffset =
    document.childNodes.find((node) => node.nodeName === "#documentType")?.sourceCodeLocation
      ?.endOffset ?? (source.startsWith("\uFEFF") ? 1 : 0);

  const reserve = (bytes: number) => {
    outputBytes += bytes;
    if (outputBytes > MAX_MOLOCO_BYTES) throw new Error(SIZE_ERROR);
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

  const deferredScripts: string[] = [];
  let bodyEndOffset = source.length;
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
    if (node.tagName === "body" && end) bodyEndOffset = end.startOffset;
    if (node.tagName === "script") {
      const rawSrc = get("src") ?? "";
      if (/mraid\.js/i.test(rawSrc) && end) {
        edit(start.startOffset, end.endOffset, "");
        return;
      }
      if (!isJavaScriptTag(node)) return;
      if (needsHydration) {
        edit(start.startOffset, start.startOffset, HYDRATE);
        needsHydration = false;
      }
      const rel = resolveRel("index.html", rawSrc);
      if (rel && entries.has(rel) && end) {
        inlined.add(rel);
        const isModule = get("type")?.trim().toLowerCase() === "module";
        const js = entries.get(rel)!.toString("utf8");
        const rewritten = rewriteJsForMolocoNoXhr(js, isModule ? `./${rel}` : undefined);
        rewrittenXhrCount += rewritten.rewrittenXhrCount;
        rewrittenFetchCount += rewritten.rewrittenFetchCount;
        const keep = attributes(node, ["src", "integrity", "async", "defer"]);
        const replacement = `<script${keep} data-pm-inlined="${escapeAttr(rel)}">
${rewritten.code}
</script>`;
        if (!isModule && (get("async") !== undefined || get("defer") !== undefined)) {
          deferredScripts.push(replacement);
          edit(start.startOffset, end.endOffset, "");
        } else {
          edit(start.startOffset, end.endOffset, replacement);
        }
        return;
      }
      if (!rawSrc && end) {
        const inlineBody = source.slice(start.endOffset, end.startOffset);
        const rewritten = rewriteJsForMolocoNoXhr(inlineBody, get("type")?.trim().toLowerCase() === "module" ? "./index.html" : undefined);
        rewrittenXhrCount += rewritten.rewrittenXhrCount;
        rewrittenFetchCount += rewritten.rewrittenFetchCount;
        if (rewritten.code !== inlineBody) {
          edit(start.endOffset, end.startOffset, rewritten.code);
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
          .map((name) => (get(name) === undefined ? "" : ` ${name}="${escapeAttr(get(name)!)}"`))
          .join("");
        edit(
          start.startOffset,
          end ? end.endOffset : start.endOffset,
          `<style data-pm-inlined="${escapeAttr(rel)}"${keep} data-pm-singlefile-sheet="${sheet}"></style>`,
        );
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
        .map(([name, rel]) => ` data-pm-singlefile-${name}="${escapeAttr(rel)}"`)
        .join("");
      const closing = source.slice(start.startOffset, start.endOffset).endsWith("/>") ? "/>" : ">";
      const tagName =
        node.namespaceURI === "http://www.w3.org/1999/xhtml"
          ? node.tagName
          : (source.slice(start.startOffset + 1, start.endOffset).split(/[\s/>]/)[0] ?? node.tagName);
      edit(
        start.startOffset,
        start.endOffset,
        `<${tagName}${attributes(node, Object.keys(markers))}${markerAttrs}${closing}`,
      );
    }
  };

  for (const offset of [...elements.keys()].sort((a, b) => a - b)) {
    scan(elements.get(offset)!);
  }

  const assets: string[] = [];
  for (const [rel, data] of entries) {
    if (inlined.has(rel) && !referenced.has(rel)) continue;
    const mime = inferArtifactContentType(rel).split(";")[0]!;
    const prefix = `[${scriptJson(rel)},[${scriptJson(mime)},"`;
    const suffix = '"]]';
    reserve(
      Buffer.byteLength(prefix) +
        4 * Math.ceil(data.byteLength / 3) +
        suffix.length +
        (assets.length > 0 ? 1 : 0),
    );
    assets.push(prefix + data.toString("base64") + suffix);
  }

  const loaderShim = makeMolocoLoaderShim(`[${assets.join(",")}]`, `[${sheets.join(",")}]`);
  const ctaShim = makeMolocoCtaShim(validatedCtaUrl);
  reserve(Buffer.byteLength(loaderShim) + 1 + Buffer.byteLength(ctaShim) + 1);
  edits.unshift({
    start: shimOffset,
    end: shimOffset,
    value: `${loaderShim}\n${ctaShim}\n`,
  });
  if (hydrateAtEnd || deferredScripts.length) {
    edit(bodyEndOffset, bodyEndOffset, `${hydrateAtEnd ? HYDRATE : ""}${deferredScripts.join("\n")}`);
  }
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

  const html = parts.join("");
  assertNoXhrOrNetworkCalls(html, validatedCtaUrl);

  const htmlBuf = Buffer.from(html, "utf8");
  const gzipBytes = gzipSync(htmlBuf, { level: 9 }).byteLength;
  return {
    html,
    htmlBytes: htmlBuf.byteLength,
    gzipBytes,
    inlinedEntryCount: inlined.size,
    embeddedAssetCount: assets.length,
    rewrittenXhrCount,
    rewrittenFetchCount,
  };
}
