import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  SERVING_PROFILE_HEADERS,
  canonicalArtifactRoute,
  type BuiltArtifact,
} from "@pressmake/protocol";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";

export interface SealedArtifactServer {
  readonly baseUrl: string;
  readonly port: number;
  /** Returns any outbound proxy/CONNECT/upgrade requests rejected by this server. */
  getBlockedEgress(): string[];
  close(): Promise<void>;
}

const STRICT_OFFLINE_CSP =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; worker-src 'self' blob:; child-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

interface VerifiedCachedRoute {
  body: Buffer;
  contentType: string;
  bytes: number;
}

/**
 * Ephemeral `127.0.0.1` HTTP static server serving ONLY cryptographically verified,
 * pre-buffered immutable bytes declared in `artifact.manifest.files` with frozen
 * `SERVING_PROFILE_HEADERS`. Eliminates any TOCTOU window between verification and HTTP response.
 */
export async function startSealedArtifactServer(
  artifact: BuiltArtifact,
): Promise<SealedArtifactServer> {
  const verified = await verifyBuiltArtifactOnDisk(artifact);
  const routeTable = new Map<string, VerifiedCachedRoute>();

  for (const file of verified.canonicalManifest.files) {
    const absPath = path.join(verified.canonicalOutDir, file.path);
    const body = await readFile(absPath);
    if (body.byteLength !== file.bytes || sha256Hex(body) !== file.sha256Hex) {
      throw new Error(`Artifact byte verification failed while buffering ${file.path}`);
    }
    const route = canonicalArtifactRoute(file.path);
    routeTable.set(route, {
      body,
      contentType: file.contentType,
      bytes: body.byteLength,
    });
  }

  const entryRoute = canonicalArtifactRoute(verified.canonicalManifest.entry);
  const entryTarget = routeTable.get(entryRoute);
  if (!entryTarget) {
    throw new Error(`Manifest entry "${entryRoute}" missing from route table`);
  }
  routeTable.set("/", entryTarget);

  const profileHeaders = SERVING_PROFILE_HEADERS[verified.canonicalManifest.servingProfile];
  const blockedEgress: string[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      const rawUrl = req.url ?? "/";
      // Reject any HTTP forward-proxy absolute-URI requests (routed here by Chromium --proxy-server for non-same-origin targets!)
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) {
        blockedEgress.push(`Blocked proxied outbound HTTP request: ${req.method ?? "GET"} ${rawUrl}`);
        res.writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
          connection: "close",
        });
        res.end("Forbidden: external egress blocked");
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
      try {
        pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
      } catch {
        res.writeHead(400, {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": STRICT_OFFLINE_CSP,
        });
        res.end("Bad Request");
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
      const headers: Record<string, string> = {
        ...profileHeaders,
        "content-type": target.contentType,
        "content-length": String(target.bytes),
        "cache-control": "no-store",
        "content-security-policy": STRICT_OFFLINE_CSP,
      };

      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }

      res.writeHead(200, headers);
      res.end(target.body);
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
    blockedEgress.push(`Blocked proxied outbound CONNECT tunnel: ${req.url ?? "<unknown>"}`);
    socket.write(
      `HTTP/1.1 403 Forbidden\r\nContent-Security-Policy: ${STRICT_OFFLINE_CSP}\r\nConnection: close\r\n\r\n`,
    );
    socket.destroy();
  });

  // Deny ALL WebSocket / protocol upgrades (even same-port)
  server.on("upgrade", (req, socket) => {
    blockedEgress.push(`Blocked WebSocket/protocol upgrade: ${req.url ?? "<unknown>"}`);
    socket.write(
      `HTTP/1.1 403 Forbidden\r\nContent-Security-Policy: ${STRICT_OFFLINE_CSP}\r\nConnection: close\r\n\r\n`,
    );
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral 127.0.0.1 port");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    getBlockedEgress: () => [...blockedEgress],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
