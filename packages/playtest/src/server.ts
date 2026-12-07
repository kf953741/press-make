import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants as zlibConstants } from "node:zlib";
import {
  SERVING_PROFILE_HEADERS,
  assertSafeRelativePosixPath,
  canonicalArtifactRoute,
  type ArtifactManifest,
  type BuiltArtifact,
} from "@pressmake/protocol";
import { runBoundedParallel, verifyBuiltArtifactIdentity } from "@pressmake/protocol/node";

export interface SealedArtifactServer {
  readonly baseUrl: string;
  readonly port: number;
  readonly mode: "playtest" | "desktop-preview" | "lan-preview";
  /** Returns any outbound proxy/CONNECT/upgrade requests rejected by this server. */
  getBlockedEgress(): string[];
  artifactFilesUnchanged?(): Promise<boolean>;
  close(): Promise<void>;
}

export interface SealedArtifactServerOptions {
  /**
   * - `"playtest"` (default): locks `frame-ancestors 'none'` on ALL responses (Playtest harness).
   * - `"desktop-preview"`: allows ONLY the entry HTML document to be embedded by the exact
   *   `frameAncestorsOrigin` of the trusted Workbench window while keeping ALL outbound egress
   *   restrictions (`connect-src 'self' data: blob:`, proxy/CONNECT/upgrade 403) 100% locked!
   * - `"lan-preview"`: binds to LAN (`0.0.0.0` by default) for read-only mobile playtest over local Wi-Fi
   *   with strict `frame-ancestors 'none'`, zero bridge nonce, zero guard script, and zero proxy/upgrade.
   */
  mode?: "playtest" | "desktop-preview" | "lan-preview";
  /** Optional explicit bind host (`127.0.0.1` default for playtest/desktop-preview; `0.0.0.0` default for lan-preview). */
  bindHost?: "127.0.0.1" | "0.0.0.0";
  /** Exact Workbench origin allowed to frame the entry HTML in `"desktop-preview"` mode (e.g. `pressmake://workbench`). */
  frameAncestorsOrigin?: string;
  /** Per-mount random nonce served strictly on same-origin `/__pm_bridge_nonce` in `desktop-preview` mode only. */
  bridgeNonce?: string;
  /** Trusted Main-owned, project-scoped endpoint. Only desktop entry documents use it. */
  getGameServicesOrigin?: () => string | null;
  /** Optional deterministic preferred TCP port (falls back to ephemeral port 0 if unavailable). */
  preferredPort?: number;
  /** Optional unguessable session path token (`/s/<token>/...`) required on all requests (used for LAN preview). */
  sessionToken?: string;
  /** Keep the filesystem identities of the verified buffers for same-preview reuse. */
  trackArtifactChanges?: boolean;
  signal?: AbortSignal;
}

const BASE_CSP_NO_FRAME_ANCESTORS =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; worker-src 'self' blob:; child-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; form-action 'self'; base-uri 'none'";

const GODOT_WASM_CSP_NO_FRAME_ANCESTORS =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; child-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; form-action 'self'; base-uri 'none'";

const EXACT_ORIGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i;

function validateExactFrameAncestorsOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.includes(";") || /\s/.test(trimmed)) {
    throw new Error(`Invalid or wildcard frameAncestorsOrigin: ${JSON.stringify(origin)}`);
  }
  if (!EXACT_ORIGIN_RE.test(trimmed)) {
    throw new Error(`frameAncestorsOrigin must be an exact scheme://host[:port] origin: ${origin}`);
  }
  const parsed = new URL(trimmed);
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error(`frameAncestorsOrigin must not contain a path: ${origin}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`frameAncestorsOrigin must not contain query or hash: ${origin}`);
  }
  return trimmed;
}

const BROTLI_COMPRESS_MIN_BYTES = 512 * 1024;
const BROTLI_QUALITY = 5;
const VERIFY_BUFFER_CONCURRENCY = 8;
const VERIFY_CHUNK_BYTES = 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const compressBrotli = promisify(brotliCompress);
const decompressBrotli = promisify(brotliDecompress);

function fileFingerprint(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Verifies manifest identity, symlink-free exact file set on disk, and every file's byte length
 * and SHA-256 while buffering the exact verified bytes into memory in a SINGLE bounded-parallel
 * disk pass (eliminating the redundant double-read + double-hash on every playtest/preview start).
 */
async function verifyAndBufferArtifactSinglePass(
  artifact: BuiltArtifact,
  trackArtifactChanges: boolean,
  signal?: AbortSignal,
): Promise<{
  canonicalManifest: ArtifactManifest;
  routeTable: Map<string, VerifiedCachedRoute>;
  fingerprints: Map<string, string> | null;
}> {
  signal?.throwIfAborted();
  const identity = verifyBuiltArtifactIdentity(artifact);
  const canonicalOutDir = await realpath(artifact.outDir);
  const fingerprints = trackArtifactChanges ? new Map<string, string>() : null;
  if (fingerprints) {
    const root = await lstat(artifact.outDir, { bigint: true });
    if (!root.isDirectory()) throw new Error("Sealed artifact root must be a regular directory");
    fingerprints.set(artifact.outDir, fileFingerprint(root));
  }

  const diskFiles = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full, { bigint: true });
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside sealed artifact directory: ${full}`);
      }
      if (st.isDirectory()) {
        if (fingerprints) fingerprints.set(full, fileFingerprint(st));
        await walk(full);
      } else if (st.isFile()) {
        const rel = path.relative(canonicalOutDir, full).split(path.sep).join("/");
        assertSafeRelativePosixPath(rel);
        diskFiles.add(rel);
      } else {
        throw new Error(`Unsupported special file inside sealed artifact directory: ${full}`);
      }
    }
  };
  await walk(canonicalOutDir);

  if (diskFiles.size !== identity.canonicalManifest.files.length) {
    throw new Error(
      `Sealed artifact file count mismatch on disk: found ${diskFiles.size}, manifest declares ${identity.canonicalManifest.files.length}`,
    );
  }
  for (const entry of identity.canonicalManifest.files) {
    if (!diskFiles.has(entry.path)) {
      throw new Error(`Manifest file missing on disk: ${entry.path}`);
    }
  }

  const buffered = await runBoundedParallel(
    identity.canonicalManifest.files,
    VERIFY_BUFFER_CONCURRENCY,
    async (file) => {
      signal?.throwIfAborted();
      const full = path.join(canonicalOutDir, file.path);
      const lst = await lstat(full, { bigint: true });
      if (!lst.isFile() || lst.isSymbolicLink()) {
        throw new Error(`Manifest entry is not a regular file: ${file.path}`);
      }
      const expectedBytes = BigInt(file.bytes);
      if (lst.size !== expectedBytes) {
        throw new Error(
          `Artifact file size mismatch for ${file.path}: disk=${lst.size}, manifest=${file.bytes}`,
        );
      }

      const fh = await open(full, fsConstants.O_RDONLY | O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
      let body: Buffer;
      let actualHex: string;
      try {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
          throw new Error(`Manifest entry is not a regular file: ${file.path}`);
        }
        if (st.size !== expectedBytes) {
          throw new Error(
            `Artifact file size mismatch for ${file.path}: disk=${st.size}, manifest=${file.bytes}`,
          );
        }
        body = Buffer.allocUnsafe(file.bytes);
        const hash = createHash("sha256");
        let offset = 0;
        while (offset < file.bytes) {
          signal?.throwIfAborted();
          const toRead = Math.min(VERIFY_CHUNK_BYTES, file.bytes - offset);
          const { bytesRead } = await fh.read(body, offset, toRead, null);
          if (bytesRead === 0) {
            throw new Error(
              `Artifact file size mismatch for ${file.path}: disk=${offset}, manifest=${file.bytes}`,
            );
          }
          hash.update(body.subarray(offset, offset + bytesRead));
          offset += bytesRead;
        }
        const eofProbe = await fh.read(Buffer.allocUnsafe(1), 0, 1, null);
        if (eofProbe.bytesRead !== 0) {
          throw new Error(
            `Artifact file size mismatch for ${file.path}: disk=>${file.bytes}, manifest=${file.bytes}`,
          );
        }
        actualHex = hash.digest("hex");
        if (fingerprints) {
          const signature = fileFingerprint(st);
          if (signature !== fileFingerprint(await fh.stat({ bigint: true }))) {
            throw new Error(`Artifact file changed while verifying ${file.path}`);
          }
          fingerprints.set(full, signature);
        }
      } finally {
        await fh.close();
      }

      if (actualHex !== file.sha256Hex) {
        throw new Error(
          `Artifact file SHA-256 mismatch for ${file.path}: disk=${actualHex}, manifest=${file.sha256Hex}`,
        );
      }
      return {
        route: canonicalArtifactRoute(file.path),
        cached: {
          body,
          contentType: file.contentType,
          bytes: body.byteLength,
        } satisfies VerifiedCachedRoute,
      };
    },
    signal,
  );

  signal?.throwIfAborted();
  const routeTable = new Map<string, VerifiedCachedRoute>();
  for (const item of buffered) {
    routeTable.set(item.route, item.cached);
  }
  return {
    canonicalManifest: identity.canonicalManifest,
    routeTable,
    fingerprints,
  };
}

function clientAcceptsBrotli(rawHeader: string | string[] | undefined): boolean {
  if (!rawHeader) return false;
  const header = Array.isArray(rawHeader) ? rawHeader.join(",") : rawHeader;
  for (const part of header.split(",")) {
    const segments = part.trim().toLowerCase().split(";");
    if (segments[0]?.trim() !== "br") continue;
    const qParam = segments.slice(1).map((s) => s.trim()).find((s) => /^q\s*=/.test(s));
    if (!qParam) return true;
    const value = qParam.split("=")[1]?.trim() ?? "";
    if (/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) && Number(value) > 0) return true;
  }
  return false;
}

interface VerifiedCachedRoute {
  body: Buffer;
  contentType: string;
  bytes: number;
  brBody?: Promise<Buffer | undefined>;
}

async function getOrCompressBrotli(target: VerifiedCachedRoute, companionBr?: VerifiedCachedRoute): Promise<Buffer | undefined> {
  if (companionBr && target.bytes > 0) {
    try {
      const decoded = await decompressBrotli(companionBr.body, { maxOutputLength: target.bytes });
      if (decoded.equals(target.body)) return companionBr.body;
    } catch {
      // A companion can be malformed or represent different bytes.
    }
  }
  if (target.bytes < BROTLI_COMPRESS_MIN_BYTES) return undefined;
  return compressBrotli(target.body, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: target.bytes,
    },
  }).catch(() => undefined);
}

/**
 * Ephemeral `127.0.0.1` HTTP static server serving ONLY cryptographically verified,
 * pre-buffered immutable bytes declared in `artifact.manifest.files` with frozen
 * `SERVING_PROFILE_HEADERS`. Eliminates any TOCTOU window between verification and HTTP response.
 */
export async function startSealedArtifactServer(
  artifact: BuiltArtifact,
  options?: SealedArtifactServerOptions,
): Promise<SealedArtifactServer> {
  const { signal } = options ?? {};
  signal?.throwIfAborted();
  const mode = options?.mode ?? "playtest";
  const hasWasmAsset =
    artifact.manifest.engineId === "godot-4" ||
    artifact.manifest.engineId === "three-3d" ||
    artifact.manifest.files.some((file) => file.path.toLowerCase().endsWith(".wasm"));
  const baseCsp = hasWasmAsset
    ? GODOT_WASM_CSP_NO_FRAME_ANCESTORS
    : BASE_CSP_NO_FRAME_ANCESTORS;
  const STRICT_OFFLINE_CSP = `${baseCsp}; frame-ancestors 'none'`;
  let entryDocumentCsp = STRICT_OFFLINE_CSP;
  function getPreviewGameServices() {
    if (mode !== "desktop-preview" || options?.bindHost === "0.0.0.0") return null;
    const origin = options?.getGameServicesOrigin?.();
    const parsed = origin ? URL.parse(origin) : null;
    if (!parsed || parsed.origin !== origin || parsed.protocol !== "http:" ||
        parsed.hostname !== "127.0.0.1" || !parsed.port) return null;
    const wsOrigin = `ws://127.0.0.1:${parsed.port}`;
    return { httpUrl: parsed.origin, wsUrl: `${wsOrigin}/ws`, wsOrigin };
  }

  let bridgeMetaBody: Buffer | null = null;
  let safeDesktopParentOrigin: string | null = null;
  if (mode === "desktop-preview") {
    if (!options?.frameAncestorsOrigin) {
      throw new Error('desktop-preview mode requires an explicit "frameAncestorsOrigin"');
    }
    const safeOrigin = validateExactFrameAncestorsOrigin(options.frameAncestorsOrigin);
    safeDesktopParentOrigin = safeOrigin;
    entryDocumentCsp = `${baseCsp}; frame-ancestors ${safeOrigin}`;
    if (options.bridgeNonce && options.bridgeNonce.length >= 16) {
      bridgeMetaBody = Buffer.from(
        JSON.stringify({
          protocolVersion: 1,
          nonce: options.bridgeNonce,
          parentOrigin: safeOrigin,
        }),
        "utf8",
      );
    }
  }
  const bindHost = options?.bindHost ?? (mode === "lan-preview" ? "0.0.0.0" : "127.0.0.1");
  if (bindHost !== "127.0.0.1" && bindHost !== "0.0.0.0") {
    throw new Error(`Unsupported bindHost: ${String(bindHost)}`);
  }

  const { canonicalManifest, routeTable, fingerprints } = await verifyAndBufferArtifactSinglePass(
    artifact, options?.trackArtifactChanges === true, signal,
  );
  signal?.throwIfAborted();

  const PREVIEW_RUNTIME_GUARD_JS = Buffer.from(
    `(() => {
  const SAFE_PARENT_ORIGIN = ${JSON.stringify(safeDesktopParentOrigin ?? "")};
  const PREVIEW_NONCE = ${JSON.stringify(options?.bridgeNonce ?? "")};
  const ARTIFACT_DIGEST = ${JSON.stringify(artifact.artifactDigestHex)};
  function blocked() { throw new Error("WebRTC is blocked by Press Make offline sandbox"); }
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"]) {
    try {
      Object.defineProperty(window, name, {
        value: blocked,
        writable: false,
        configurable: false,
      });
    } catch {
      try { (window)[name] = blocked; } catch {}
    }
  }
  try {
    if (navigator && navigator.serviceWorker && typeof navigator.serviceWorker.register === "function") {
      Object.defineProperty(navigator.serviceWorker, "register", {
        value: () => Promise.reject(new Error("ServiceWorker is blocked by Press Make offline sandbox")),
        writable: false,
        configurable: false,
      });
    }
  } catch {}

  if (!SAFE_PARENT_ORIGIN) return;
  const MAX_LEN = 1200;
  const MAX_PER_SEC = 60;
  let windowStart = 0;
  let windowCount = 0;

  function truncate(str) {
    if (typeof str !== "string") return "";
    return str.length > MAX_LEN ? str.slice(0, MAX_LEN - 1) + "…" : str;
  }

  function safeSerialize(val) {
    if (val === null) return "null";
    if (val === undefined) return "undefined";
    const t = typeof val;
    if (t === "string") return val;
    if (t === "number" || t === "boolean" || t === "bigint") return String(val);
    if (val instanceof Error) {
      return val.message ? (val.name ? val.name + ": " + val.message : val.message) : String(val);
    }
    try {
      const seen = new WeakSet();
      const json = JSON.stringify(val, (_k, v) => {
        if (typeof v === "bigint") return String(v);
        if (v && typeof v === "object") {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      });
      return typeof json === "string" ? json : String(val);
    } catch {
      try { return String(val); } catch { return "[Unserializable]"; }
    }
  }

  function emitConsole(level, source, message, extra) {
    try {
      if (!window.parent || window.parent === window) return;
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        windowCount = 0;
      }
      if (windowCount >= MAX_PER_SEC) return;
      windowCount += 1;
      const payload = {
        type: "pm:preview:console",
        protocolVersion: 1,
        level,
        source,
        message: truncate(String(message || "")),
        timestamp: new Date(now).toISOString(),
      };
      if (extra && typeof extra.stack === "string" && extra.stack) payload.stack = truncate(extra.stack);
      if (extra && typeof extra.filename === "string" && extra.filename) payload.filename = truncate(extra.filename);
      if (extra && typeof extra.lineno === "number" && Number.isFinite(extra.lineno)) payload.lineno = extra.lineno;
      if (extra && typeof extra.colno === "number" && Number.isFinite(extra.colno)) payload.colno = extra.colno;
      window.parent.postMessage(payload, SAFE_PARENT_ORIGIN);
    } catch {}
  }

  for (const level of ["log", "info", "warn", "error"]) {
    try {
      const orig = console && typeof console[level] === "function" ? console[level].bind(console) : null;
      if (!orig) continue;
      console[level] = function (...args) {
        try {
          let stack;
          const parts = [];
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (!stack && a instanceof Error && typeof a.stack === "string") stack = a.stack;
            parts.push(safeSerialize(a));
          }
          emitConsole(level, "console", parts.join(" "), stack ? { stack } : undefined);
        } catch {}
        return orig(...args);
      };
    } catch {}
  }

  try {
    window.addEventListener("error", (ev) => {
      try {
        const err = ev && ev.error;
        const msg = (ev && ev.message) || (err ? safeSerialize(err) : "Uncaught error");
        emitConsole("error", "window_error", msg, {
          stack: err && typeof err.stack === "string" ? err.stack : undefined,
          filename: ev && typeof ev.filename === "string" ? ev.filename : undefined,
          lineno: ev && typeof ev.lineno === "number" ? ev.lineno : undefined,
          colno: ev && typeof ev.colno === "number" ? ev.colno : undefined,
        });
      } catch {}
    });
  } catch {}

  try {
    window.addEventListener("unhandledrejection", (ev) => {
      try {
        const reason = ev ? ev.reason : undefined;
        const msg = reason !== undefined ? safeSerialize(reason) : "Unhandled promise rejection";
        const stack = reason instanceof Error && typeof reason.stack === "string" ? reason.stack : undefined;
        emitConsole("error", "unhandled_rejection", msg, stack ? { stack } : undefined);
      } catch {}
    });
  } catch {}

  let pmMuted = false;
  let muteSeq = 0;
  let lastMuteAck = "";
  try {
    const searchParams = new URLSearchParams(window.location.search || "");
    pmMuted = searchParams.get("pm_muted") === "1";
  } catch {}

  const trackedAudioContexts = new Set();
  const suspendedByPreviewGuard = new WeakSet();
  const gamePausedContexts = new WeakSet();
  const hookedAudioPrototypes = new WeakSet();
  const origAudioMethods = new WeakMap();
  const trackedMediaElements = new Set();
  const mediaFinalizer = new FinalizationRegistry((ref) => trackedMediaElements.delete(ref));
  const gameMuted = new WeakMap();

  const mediaMutedDesc = (() => {
    try {
      return typeof HTMLMediaElement === "function"
        ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "muted")
        : undefined;
    } catch {
      return undefined;
    }
  })();

  function getNativeMediaMuted(el) {
    try {
      if (mediaMutedDesc && typeof mediaMutedDesc.get === "function") {
        return Boolean(mediaMutedDesc.get.call(el));
      }
      return Boolean(el.muted);
    } catch {
      return false;
    }
  }

  function setNativeMediaMuted(el, muted) {
    try {
      if (mediaMutedDesc && typeof mediaMutedDesc.set === "function") {
        mediaMutedDesc.set.call(el, Boolean(muted));
      } else {
        el.muted = Boolean(muted);
      }
    } catch {}
  }

  function applyMediaMute(el) {
    if (!el || typeof el !== "object") return;
    if (!gameMuted.has(el)) {
      const ref = new WeakRef(el);
      trackedMediaElements.add(ref);
      mediaFinalizer.register(el, ref);
      gameMuted.set(el, getNativeMediaMuted(el));
    }
    setNativeMediaMuted(el, pmMuted ? true : Boolean(gameMuted.get(el)));
  }

  function scanMediaElements(root) {
    try {
      if (!root) return;
      if (typeof HTMLMediaElement === "function" && root instanceof HTMLMediaElement) {
        applyMediaMute(root);
      }
      if (typeof root.querySelectorAll === "function") {
        const list = root.querySelectorAll("audio, video");
        for (let i = 0; i < list.length; i++) applyMediaMute(list[i]);
      }
    } catch {}
  }

  try {
    if (mediaMutedDesc && mediaMutedDesc.configurable && typeof mediaMutedDesc.get === "function" && typeof mediaMutedDesc.set === "function") {
      Object.defineProperty(HTMLMediaElement.prototype, "muted", {
        configurable: true,
        enumerable: mediaMutedDesc.enumerable !== false,
        get() {
          return gameMuted.has(this) ? gameMuted.get(this) : mediaMutedDesc.get.call(this);
        },
        set(val) {
          if (!gameMuted.has(this)) applyMediaMute(this);
          gameMuted.set(this, Boolean(val));
          mediaMutedDesc.set.call(this, pmMuted ? true : Boolean(val));
        },
      });
    }
  } catch {}

  try {
    if (typeof HTMLMediaElement === "function" && typeof HTMLMediaElement.prototype.play === "function") {
      const origMediaPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        try { applyMediaMute(this); } catch {}
        return origMediaPlay.apply(this, args);
      };
    }
  } catch {}

  try {
    if (typeof window.Audio === "function") {
      const OrigAudio = window.Audio;
      const WrappedAudio = new Proxy(OrigAudio, {
        construct(target, args, newTarget) {
          const el = Reflect.construct(target, args, newTarget);
          try { applyMediaMute(el); } catch {}
          return el;
        },
      });
      try {
        Object.defineProperty(window, "Audio", { value: WrappedAudio, writable: true, configurable: true });
      } catch {
        window.Audio = WrappedAudio;
      }
    }
  } catch {}

  function findOrigAudioMethods(ctx) {
    let proto = ctx && Object.getPrototypeOf(ctx);
    while (proto) {
      const methods = origAudioMethods.get(proto);
      if (methods) return methods;
      proto = Object.getPrototypeOf(proto);
    }
    return null;
  }

  function suspendByPreviewGuard(ctx) {
    try {
      if (!ctx || ctx.state === "closed") {
        trackedAudioContexts.delete(ctx);
        suspendedByPreviewGuard.delete(ctx);
        gamePausedContexts.delete(ctx);
        return null;
      }
      if (gamePausedContexts.has(ctx)) return null;
      if (ctx.state !== "running") return null;
      suspendedByPreviewGuard.add(ctx);
      const methods = findOrigAudioMethods(ctx);
      const origSuspend = methods && methods.suspend;
      if (typeof origSuspend === "function") {
        const p = origSuspend.call(ctx);
        if (p && typeof p.catch === "function") return p.catch(() => {});
      }
    } catch {}
    return null;
  }

  function resumeIfSuspendedByGuard(ctx) {
    try {
      if (!ctx || ctx.state === "closed") {
        trackedAudioContexts.delete(ctx);
        suspendedByPreviewGuard.delete(ctx);
        gamePausedContexts.delete(ctx);
        return null;
      }
      if (gamePausedContexts.has(ctx) || !suspendedByPreviewGuard.has(ctx)) {
        return null;
      }
      const methods = findOrigAudioMethods(ctx);
      const origResume = methods && methods.resume;
      if (typeof origResume === "function") {
        const p = origResume.call(ctx);
        if (p && typeof p.then === "function") {
          return p.then(
            () => {
              if (!pmMuted && ctx.state === "running") {
                suspendedByPreviewGuard.delete(ctx);
              }
            },
            () => {},
          );
        }
        if (!pmMuted && ctx.state === "running") {
          suspendedByPreviewGuard.delete(ctx);
        }
      }
    } catch {}
    return null;
  }

  function hookAudioContextPrototype(proto) {
    if (!proto || hookedAudioPrototypes.has(proto) || origAudioMethods.has(Object.getPrototypeOf(proto))) return;
    hookedAudioPrototypes.add(proto);
    const origResume = typeof proto.resume === "function" ? proto.resume : null;
    const origSuspend = typeof proto.suspend === "function" ? proto.suspend : null;
    const origClose = typeof proto.close === "function" ? proto.close : null;
    origAudioMethods.set(proto, { resume: origResume, suspend: origSuspend, close: origClose });

    if (origResume) {
      try {
        proto.resume = function (...args) {
          if (this.state === "closed") {
            suspendedByPreviewGuard.delete(this);
            return origResume.apply(this, args);
          }
          trackedAudioContexts.add(this);
          gamePausedContexts.delete(this);
          if (pmMuted) {
            suspendedByPreviewGuard.add(this);
            if (this.state === "running") {
              suspendByPreviewGuard(this);
            }
            return Promise.resolve();
          }
          suspendedByPreviewGuard.delete(this);
          return origResume.apply(this, args);
        };
      } catch {}
    }

    if (origSuspend) {
      try {
        proto.suspend = function (...args) {
          if (this.state === "closed") return origSuspend.apply(this, args);
          trackedAudioContexts.add(this);
          gamePausedContexts.add(this);
          suspendedByPreviewGuard.delete(this);
          return origSuspend.apply(this, args);
        };
      } catch {}
    }

    if (origClose) {
      try {
        proto.close = function (...args) {
          trackedAudioContexts.delete(this);
          gamePausedContexts.delete(this);
          suspendedByPreviewGuard.delete(this);
          return origClose.apply(this, args);
        };
      } catch {}
    }
  }

  function trackAudioContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (!findOrigAudioMethods(ctx)) {
      const proto = Object.getPrototypeOf(ctx);
      if (proto) hookAudioContextPrototype(proto);
    }
    trackedAudioContexts.add(ctx);
    try {
      if (typeof ctx.addEventListener === "function") {
        ctx.addEventListener("statechange", () => {
          if (ctx.state === "closed") {
            trackedAudioContexts.delete(ctx);
            suspendedByPreviewGuard.delete(ctx);
            gamePausedContexts.delete(ctx);
          } else if (pmMuted && ctx.state === "running") {
            suspendByPreviewGuard(ctx);
          } else if (!pmMuted && ctx.state === "running") {
            suspendedByPreviewGuard.delete(ctx);
            if (muteSeq > 0) postCurrentMuteAck(muteSeq);
          }
        });
      }
    } catch {}
    if (pmMuted && ctx.state === "running") {
      suspendByPreviewGuard(ctx);
    }
  }

  const wrappedAudioCtors = new WeakMap();
  for (const name of ["AudioContext", "webkitAudioContext"]) {
    try {
      const OrigCtor = window[name];
      if (typeof OrigCtor !== "function") continue;
      hookAudioContextPrototype(OrigCtor.prototype);
      let WrappedCtor = wrappedAudioCtors.get(OrigCtor);
      if (!WrappedCtor) {
        WrappedCtor = new Proxy(OrigCtor, {
          construct(target, args, newTarget) {
            const ctx = Reflect.construct(target, args, newTarget);
            trackAudioContext(ctx);
            return ctx;
          },
        });
        wrappedAudioCtors.set(OrigCtor, WrappedCtor);
      }
      try {
        Object.defineProperty(window, name, { value: WrappedCtor, writable: true, configurable: true });
      } catch {
        window[name] = WrappedCtor;
      }
    } catch {}
  }

  function postCurrentMuteAck(seq) {
    try {
      if (seq !== muteSeq || !SAFE_PARENT_ORIGIN || !PREVIEW_NONCE || !window.parent || window.parent === window) return;
      const awaitingGesture = !pmMuted && Array.from(trackedAudioContexts).some((ctx) =>
        ctx.state !== "running" && ctx.state !== "closed" &&
        suspendedByPreviewGuard.has(ctx) && !gamePausedContexts.has(ctx));
      const ackKey = seq + ":" + pmMuted + ":" + awaitingGesture;
      if (ackKey === lastMuteAck) return;
      lastMuteAck = ackKey;
      window.parent.postMessage(
        {
          type: "pm:preview:muteAck",
          protocolVersion: 1,
          nonce: PREVIEW_NONCE,
          requestSeq: seq,
          muted: pmMuted,
          awaitingGesture,
        },
        SAFE_PARENT_ORIGIN,
      );
    } catch {}
  }

  function setPreviewMuted(muted, mySeq) {
    pmMuted = Boolean(muted);
    muteSeq = mySeq;
    scanMediaElements(document);
    for (const ref of trackedMediaElements) {
      const el = ref.deref();
      if (!el) continue;
      try {
        setNativeMediaMuted(el, pmMuted ? true : Boolean(gameMuted.get(el)));
      } catch {}
    }
    const pendingOps = [];
    for (const ctx of Array.from(trackedAudioContexts)) {
      if (!ctx || ctx.state === "closed") {
        trackedAudioContexts.delete(ctx);
        suspendedByPreviewGuard.delete(ctx);
        gamePausedContexts.delete(ctx);
        continue;
      }
      if (pmMuted) {
        const op = suspendByPreviewGuard(ctx);
        if (op) pendingOps.push(op);
      } else if (suspendedByPreviewGuard.has(ctx) && !gamePausedContexts.has(ctx)) {
        const op = resumeIfSuspendedByGuard(ctx);
        if (op) pendingOps.push(op);
      }
    }

    const finalizeAck = () => postCurrentMuteAck(mySeq);

    if (pendingOps.length === 0) {
      finalizeAck();
      return;
    }
    const settleAll = Promise.allSettled(pendingOps);
    const boundedWait = new Promise((resolve) => setTimeout(resolve, 150));
    Promise.race([settleAll, boundedWait]).then(finalizeAck, finalizeAck);
  }

  function resumePreviewAudioOnGesture(event) {
    if (!event.isTrusted || pmMuted || muteSeq === 0) return;
    for (const ctx of trackedAudioContexts) resumeIfSuspendedByGuard(ctx);
  }

  document.addEventListener("pointerdown", resumePreviewAudioOnGesture, { capture: true, passive: true });
  document.addEventListener("keydown", resumePreviewAudioOnGesture, { capture: true, passive: true });

  try {
    if (typeof MutationObserver === "function") {
      const mediaObserver = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          for (let j = 0; j < added.length; j++) {
            scanMediaElements(added[j]);
          }
        }
      });
      mediaObserver.observe(document, { childList: true, subtree: true });
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => scanMediaElements(document), { once: true });
    } else {
      scanMediaElements(document);
    }
  } catch {}

  let checkingFrame = false;
  function checkPreviewFrame() {
    if (checkingFrame) return;
    checkingFrame = true;
    const stopAt = performance.now() + 8_000;
    const sample = document.createElement("canvas");
    sample.width = sample.height = 8;
    const context = sample.getContext("2d", { willReadFrequently: true });
    if (!context) { checkingFrame = false; return; }
    let hookReady = false;
    let checkingHook = false;
    function check() {
      if (performance.now() >= stopAt) { checkingFrame = false; return; }
      const hook = window.__PRESSMAKE__;
      if (!hookReady && !checkingHook && typeof hook?.getSnapshot === "function") {
        checkingHook = true;
        Promise.resolve().then(() => typeof hook.isReady === "function" ? hook.isReady() : true)
          .then((ready) => { hookReady = ready === true; }, () => {})
          .finally(() => { checkingHook = false; });
      }
      if (hookReady) {
        for (const canvas of document.querySelectorAll("canvas")) {
          const rect = canvas.getBoundingClientRect();
          if (rect.width < 16 || rect.height < 16 || !canvas.width || !canvas.height ||
              getComputedStyle(canvas).visibility !== "visible") continue;
          try {
            context.clearRect(0, 0, 8, 8);
            context.drawImage(canvas, 0, 0, 8, 8);
            const pixels = new Uint32Array(context.getImageData(0, 0, 8, 8).data.buffer);
            if (!pixels.some((pixel) => pixel !== pixels[0])) continue;
            checkingFrame = false;
            window.parent.postMessage({ type: "pm:preview:frameReady", protocolVersion: 1,
              nonce: PREVIEW_NONCE, artifactDigestHex: ARTIFACT_DIGEST }, SAFE_PARENT_ORIGIN);
            return;
          } catch {}
        }
      }
      requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  }

  try {
    window.addEventListener("message", (ev) => {
      try {
        if (!ev || !SAFE_PARENT_ORIGIN || !PREVIEW_NONCE || window.parent === window ||
            ev.origin !== SAFE_PARENT_ORIGIN || ev.source !== window.parent) return;
        const data = ev.data;
        if (!data || typeof data !== "object" || data.protocolVersion !== 1 || data.nonce !== PREVIEW_NONCE) return;
        if (data.type === "pm:preview:checkFrame") checkPreviewFrame();
        if (data.type === "pm:preview:setMuted" && typeof data.muted === "boolean" &&
            Number.isSafeInteger(data.requestSeq) && data.requestSeq > muteSeq) setPreviewMuted(data.muted, data.requestSeq);
      } catch {}
    });
  } catch {}
})();
`,
    "utf8",
  );

const PREVIEW_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), display-capture=()";

function injectPreviewRuntimeGuardHtml(rawHtml: Buffer): Buffer {
  const html = rawHtml.toString("utf8");
  const tag = `<script src="/__pm_preview_guard.js"></script>`;
  // Scan the document prologue. Once body content starts, the HTML parser has
  // created an implicit head and will ignore later head tags.
  const prologueToken = /[\t\n\f\r ]+|<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<!doctype(?=[\t\n\f\r >])[^>]*>|<(html|head)(?=[\t\n\f\r />])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy;
  prologueToken.lastIndex = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let token = prologueToken.exec(html); token; token = prologueToken.exec(html)) {
    if (token[1]?.toLowerCase() === "head") {
      const end = prologueToken.lastIndex;
      return Buffer.from(html.slice(0, end) + tag + html.slice(end), "utf8");
    }
  }
  return Buffer.from(tag + html, "utf8");
}

  const entryRoute = canonicalArtifactRoute(canonicalManifest.entry);
  const entryTarget = routeTable.get(entryRoute);
  if (!entryTarget) {
    throw new Error(`Manifest entry "${entryRoute}" missing from route table`);
  }
  if (mode === "desktop-preview") {
    const guardedBody = injectPreviewRuntimeGuardHtml(entryTarget.body);
    const guardedEntry: VerifiedCachedRoute = {
      body: guardedBody,
      contentType: entryTarget.contentType,
      bytes: guardedBody.byteLength,
    };
    routeTable.set(entryRoute, guardedEntry);
    routeTable.set("/", guardedEntry);
  } else {
    routeTable.set("/", entryTarget);
  }

  const sessionToken = options?.sessionToken?.trim();
  if (sessionToken !== undefined && !/^[a-f0-9]{16,64}$/i.test(sessionToken)) {
    throw new Error("Invalid sessionToken format");
  }
  const tokenPrefix = sessionToken ? `/s/${sessionToken}` : null;

  const profileHeaders = SERVING_PROFILE_HEADERS[canonicalManifest.servingProfile];
  const blockedEgress: string[] = [];

  const recordBlockedEgress = (message: string) => {
    if (blockedEgress.length < 80) blockedEgress.push(message.slice(0, 2048));
  };
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const rawUrl = req.url ?? "/";
      // Reject any HTTP forward-proxy absolute-URI requests (routed here by Chromium --proxy-server for non-same-origin targets!)
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) {
        recordBlockedEgress(`Blocked proxied outbound HTTP request: ${req.method ?? "GET"} ${rawUrl}`);
        res.writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
          connection: "close",
        });
        res.end("Forbidden: external egress blocked");
        return;
      }

      // Enforce browser-protocol ServiceWorker denial (`Service-Worker: script` header is set by Chromium on every SW script fetch)
      const swHeader = req.headers["service-worker"];
      const swHeaderVal = Array.isArray(swHeader) ? swHeader.join(",") : String(swHeader ?? "");
      if (swHeaderVal.toLowerCase() === "script") {
        recordBlockedEgress(`Blocked ServiceWorker script fetch: ${rawUrl}`);
        res.writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
          connection: "close",
        });
        res.end("Forbidden: ServiceWorker blocked in offline sandbox");
        return;
      }

      const method = req.method?.toUpperCase() ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
        });
        res.end("Method Not Allowed");
        return;
      }

      let pathname: string;
      let rawSearch = "";
      try {
        const parsedReqUrl = new URL(rawUrl, "http://127.0.0.1");
        pathname = parsedReqUrl.pathname;
        rawSearch = parsedReqUrl.search;
      } catch {
        res.writeHead(400, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
        });
        res.end("Bad Request");
        return;
      }

      if (tokenPrefix) {
        if (pathname === tokenPrefix) {
          res.writeHead(302, {
            location: `${tokenPrefix}/${rawSearch}`,
            "content-security-policy": STRICT_OFFLINE_CSP,
            "cache-control": "no-store",
          });
          res.end();
          return;
        }
        if (!pathname.startsWith(`${tokenPrefix}/`)) {
          res.writeHead(403, {
            "content-type": "text/plain; charset=utf-8",
            "content-security-policy": STRICT_OFFLINE_CSP,
            "cache-control": "no-store",
          });
          res.end("Forbidden: missing or expired preview session token");
          return;
        }
        pathname = pathname.slice(tokenPrefix.length) || "/";
      }

      if (pathname === "/__pm_preview_guard.js" && mode === "desktop-preview") {
        const services = getPreviewGameServices();
        const guardBody = services
          ? Buffer.concat([PREVIEW_RUNTIME_GUARD_JS, Buffer.from(
            `
Object.defineProperty(globalThis, "__PRESSMAKE_GAME_SERVICES__", { value: Object.freeze(${JSON.stringify({
              httpUrl: services.httpUrl,
              wsUrl: services.wsUrl,
            })}), writable: false, configurable: false });
`,
          )])
          : PREVIEW_RUNTIME_GUARD_JS;
        const headers: Record<string, string> = {
          ...profileHeaders,
          "content-type": "text/javascript; charset=utf-8",
          "content-length": String(guardBody.byteLength),
          "cache-control": "no-store",
          "content-security-policy": STRICT_OFFLINE_CSP,
        };
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? undefined : guardBody);
        return;
      }

      if (pathname === "/__pm_bridge_nonce" && mode === "desktop-preview" && bridgeMetaBody) {
        const headers: Record<string, string> = {
          ...profileHeaders,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(bridgeMetaBody.byteLength),
          "cache-control": "no-store",
          "content-security-policy": STRICT_OFFLINE_CSP,
        };
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? undefined : bridgeMetaBody);
        return;
      }

      const target = routeTable.get(pathname);
      if (!target) {
        if (pathname === "/favicon.ico") {
          res.writeHead(204, {
            ...profileHeaders,
            "content-security-policy": STRICT_OFFLINE_CSP,
            "cache-control": "no-store",
          });
          res.end();
          return;
        }
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
        });
        res.end("Not Found");
        return;
      }

      // Send strict offline CSP on ALL responses (HTML, JS workers, CSS, SVG, assets) — NEVER HTML-only!
      // In `desktop-preview` mode, ONLY the entry HTML document receives `frame-ancestors <workbenchOrigin>`;
      // every JS/CSS/asset/error response remains locked to `frame-ancestors 'none'`.
      const isEntryDocument = pathname === "/" || pathname === entryRoute;
      const services = isEntryDocument ? getPreviewGameServices() : null;
      const documentCsp = services
        ? entryDocumentCsp.replace("connect-src 'self' data: blob:;", `connect-src 'self' data: blob: ${services.httpUrl} ${services.wsOrigin};`)
        : entryDocumentCsp;
      const lowerPath = pathname.toLowerCase();
      const isBinary = lowerPath.endsWith(".wasm") || lowerPath.endsWith(".pck");
      const companionBr = isBinary ? routeTable.get(`${pathname}.br`) : undefined;
      const isCompressibleBinary = isBinary && (target.bytes >= BROTLI_COMPRESS_MIN_BYTES || Boolean(companionBr));
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
      const compressed = isCompressibleBinary && !rangeHeader && clientAcceptsBrotli(req.headers["accept-encoding"])
        ? await (target.brBody ??= getOrCompressBrotli(target, companionBr))
        : undefined;
      const responseBody = compressed ?? target.body;

      const headers: Record<string, string> = {
        ...profileHeaders,
        "content-type": target.contentType,
        "accept-ranges": "bytes",
        "content-length": String(responseBody.byteLength),
        "cache-control": "no-store",
        "content-security-policy": isEntryDocument ? documentCsp : STRICT_OFFLINE_CSP,
        ...(isCompressibleBinary ? { vary: "Accept-Encoding" } : {}),
        ...(compressed ? { "content-encoding": "br" } : {}),
        ...(mode === "desktop-preview" ? { "permissions-policy": PREVIEW_PERMISSIONS_POLICY } : {}),
      };

      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      if (rangeHeader) {
        const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
          const suffix = !rangeMatch[1];
          const start = suffix ? Math.max(0, target.bytes - Number(rangeMatch[2])) : Number(rangeMatch[1]);
          const end = suffix || !rangeMatch[2]
            ? target.bytes - 1
            : Math.min(Number(rangeMatch[2]), target.bytes - 1);
          if (start <= end && start < target.bytes) {
            const slice = target.body.subarray(start, end + 1);
            res.writeHead(206, {
              ...headers,
              "content-range": `bytes ${start}-${end}/${target.bytes}`,
              "content-length": String(slice.byteLength),
            });
            res.end(slice);
          } else {
            res.writeHead(416, {
              ...headers,
              "content-range": `bytes */${target.bytes}`,
              "content-length": "0",
            });
            res.end();
          }
          return;
        }
      }

      res.writeHead(200, headers);
      res.end(responseBody);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
        });
      }
      res.end("Internal Server Error");
    }
  });

  // Deny ALL HTTP CONNECT proxy tunnels (HTTPS / WSS / WebTransport / raw tunnels)
  server.on("connect", (req, socket) => {
    socket.on("error", () => {
      socket.destroy();
    });
    recordBlockedEgress(`Blocked proxied outbound CONNECT tunnel: ${req.url ?? "<unknown>"}`);
    if (!socket.destroyed) {
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Security-Policy: ${STRICT_OFFLINE_CSP}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
    }
  });

  // Deny ALL WebSocket / protocol upgrades (even same-port)
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => {
      socket.destroy();
    });
    recordBlockedEgress(`Blocked WebSocket/protocol upgrade: ${req.url ?? "<unknown>"}`);
    if (!socket.destroyed) {
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Security-Policy: ${STRICT_OFFLINE_CSP}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
    }
  });

  let closePromise: Promise<void> | undefined;
  const close = () => closePromise ??= new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections();
  });

  const preferredPort =
    typeof options?.preferredPort === "number" &&
    Number.isInteger(options.preferredPort) &&
    options.preferredPort >= 1024 &&
    options.preferredPort <= 65535
      ? options.preferredPort
      : 0;

  const listenOn = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, bindHost, () => {
        server.off("error", reject);
        resolve();
      });
    });

  signal?.throwIfAborted();
  try {
    await listenOn(preferredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (preferredPort !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
      signal?.throwIfAborted();
      await listenOn(0);
    } else {
      throw err;
    }
  }

  if (signal?.aborted) {
    await close().catch(() => {});
    signal.throwIfAborted();
  }

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    await close().catch(() => {});
    throw new Error(`Failed to bind ephemeral ${bindHost} port`);
  }

  return {
    baseUrl: tokenPrefix ? `http://127.0.0.1:${addr.port}${tokenPrefix}` : `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    mode,
    getBlockedEgress: () => [...blockedEgress],
    ...(fingerprints ? { artifactFilesUnchanged: async () => {
      if (closePromise) return false;
      try {
        const matches = await runBoundedParallel(
          [...fingerprints], VERIFY_BUFFER_CONCURRENCY,
          async ([file, signature]) => fileFingerprint(await lstat(file, { bigint: true })) === signature,
        );
        return matches.every(Boolean);
      } catch {
        return false;
      }
    } } : {}),
    close,
  };
}
