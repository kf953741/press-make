import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_FRAGMENTS = 64;
const DEFAULT_MAX_WS_FRAME_BYTES = 256 * 1024;
const DEFAULT_MAX_HTTP_BODY_BYTES = 128 * 1024;
const DEFAULT_MAX_SAVE_BYTES = 64 * 1024;
const DEFAULT_MAX_SAVE_KEYS = 32;
const DEFAULT_MAX_ROOMS_PER_PROJECT = 32;
const DEFAULT_MAX_PLAYERS_PER_ROOM = 16;
const DEFAULT_LEADERBOARD_RATE_LIMIT = 20;
const DEFAULT_LEADERBOARD_WINDOW_MS = 60_000;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type GameServiceErrorCode =
  | "not_configured"
  | "invalid_option"
  | "not_connected"
  | "conflict"
  | "quota_exceeded"
  | "rate_limited"
  | "unsupported"
  | "timeout"
  | "room_limit"
  | "connection_closed"
  | "cancelled"
  | "offline"
  | "unauthorized";

export interface GameServicesBrokerOptions {
  /** Directory for persistent SQLite database (defaults to in-memory SQLite when omitted). */
  storageDir?: string;
  maxRoomsPerProject?: number;
  maxPlayersPerRoom?: number;
  maxSaveBytes?: number;
  maxSaveKeys?: number;
  maxWsFrameBytes?: number;
  leaderboardRateLimitPerWindow?: number;
  leaderboardRateWindowMs?: number;
  now?: () => number;
}

export interface GameServicesStartInfo {
  host: "127.0.0.1";
  port: number;
  baseUrl: string;
  wsUrl: string;
}

export interface GameServicesProjectGrant {
  projectId: string;
  projectSessionId: string;
  token: string;
  baseUrl: string;
  wsUrl: string;
  grantedAt: number;
  grantGeneration: number;
}

export interface BrokerRoomPlayer {
  id: string;
  name: string;
  isHost: boolean;
  joinedAt: number;
  metadata?: Record<string, unknown>;
}

export interface BrokerRoomState {
  roomId: string;
  code: string;
  hostId: string;
  maxPlayers: number;
  createdAt: number;
  updatedAt: number;
  players: BrokerRoomPlayer[];
  metadata?: Record<string, unknown>;
}

export interface BrokerRoomMessage {
  id: string;
  roomId: string;
  fromPlayerId: string;
  type: string;
  payload: unknown;
  seq: number;
  sentAt: number;
  toPlayerId?: string;
}

export interface BrokerSaveRecord {
  key: string;
  value: unknown;
  version: number;
  updatedAt: number;
  byteLength: number;
}

export interface BrokerLeaderboardEntry {
  rank: number;
  playerId: string;
  playerName: string;
  score: number;
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

class BrokerServiceError extends Error {
  readonly code: GameServiceErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: GameServiceErrorCode,
    httpStatus: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BrokerServiceError";
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

interface InternalGrant {
  projectScope: string;
  projectSessionId: string;
  grantGeneration: number;
  tokenDigest: Buffer;
  previewOrigin: string | null;
}

interface InternalRoom {
  projectScope: string;
  state: BrokerRoomState;
  seq: number;
  members: Map<string, WsClientConnection>;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeTokenMatch(aDigest: Buffer, candidateToken: string): boolean {
  const bDigest = sha256Digest(candidateToken);
  if (aDigest.length !== bDigest.length) return false;
  return timingSafeEqual(aDigest, bDigest);
}

function assertNotSymlinkDir(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  let cur = path.parse(resolved).root;
  const parts = resolved.slice(cur.length).split(path.sep);
  for (const part of parts) {
    if (!part) continue;
    cur = path.join(cur, part);
    if (process.platform === "darwin" && (cur === "/var" || cur === "/tmp" || cur === "/etc")) {
      continue;
    }
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink path forbidden for GameServicesBroker storage: ${cur}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
}

/** Encodes an unmasked server-to-client RFC 6455 WebSocket frame. */
export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeWsCloseFrame(code: number, reason = ""): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

/** Computes RFC 6455 Sec-WebSocket-Accept header value from Sec-WebSocket-Key. */
export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash("sha1")
    .update(secWebSocketKey.trim() + WS_MAGIC_GUID, "latin1")
    .digest("base64");
}

class WsClientConnection {
  readonly id: string;
  readonly projectScope: string;
  readonly grantGeneration: number;
  readonly projectSessionId: string;
  readonly playerId: string;
  readonly playerName: string;
  currentRoomId: string | null = null;

  private readonly socket: Socket;
  private readonly maxFrameBytes: number;
  private readonly onTextMessage: (conn: WsClientConnection, text: string) => void;
  private readonly onDisconnected: (conn: WsClientConnection) => void;

  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private closed = false;

  constructor(
    socket: Socket,
    maxFrameBytes: number,
    meta: {
      projectScope: string;
      projectSessionId: string;
      grantGeneration: number;
      playerId: string;
      playerName: string;
    },
    onTextMessage: (conn: WsClientConnection, text: string) => void,
    onDisconnected: (conn: WsClientConnection) => void,
  ) {
    this.socket = socket;
    this.maxFrameBytes = maxFrameBytes;
    this.onTextMessage = onTextMessage;
    this.onDisconnected = onDisconnected;
    this.id = `ws_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.projectScope = meta.projectScope;
    this.grantGeneration = meta.grantGeneration;
    this.projectSessionId = meta.projectSessionId;
    this.playerId = meta.playerId;
    this.playerName = meta.playerName;

    socket.on("data", (chunk: Buffer) => {
      this.ingest(chunk);
    });
    socket.on("close", () => {
      this.markClosed();
    });
    socket.on("error", () => {
      this.markClosed();
    });
  }

  ingest(chunk: Buffer): void {
    if (this.closed || chunk.byteLength === 0) return;
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drainFrames();
  }

  sendJson(value: unknown): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    this.writeFrame(0x1, payload);
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    if (!this.socket.writable || this.socket.destroyed) return;
    if (this.socket.writableLength + payload.byteLength + 10 > 4 * this.maxFrameBytes) {
      this.close(1013, "Slow consumer");
      return;
    }
    this.socket.write(encodeWsFrame(opcode, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.end(encodeWsCloseFrame(code, reason));
        const timeout = setTimeout(() => this.socket.destroy(), 1000).unref();
        this.socket.once("close", () => clearTimeout(timeout));
      } else {
        this.socket.destroy();
      }
    } catch {
      this.socket.destroy();
    }
    this.onDisconnected(this);
  }

  destroy(): void {
    this.markClosed();
    this.socket.destroy();
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onDisconnected(this);
  }

  private drainFrames(): void {
    while (!this.closed) {
      if (this.buffer.byteLength < 2) return;
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0 || !masked) {
        this.close(1002, "Protocol error");
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this.close(1002, "Invalid control frame");
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.byteLength < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxFrameBytes)) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxFrameBytes) {
        this.close(1009, "Frame too large");
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this.buffer.byteLength < frameTotal) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, frameTotal);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }

      this.buffer =
        frameTotal === this.buffer.byteLength
          ? Buffer.alloc(0)
          : this.buffer.subarray(frameTotal);

      if (opcode === 0x8) {
        this.close(1000, "Normal closure");
        return;
      }
      if (opcode === 0x9) {
        this.writeFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.close(1002, "Unexpected new frame before continuation finished");
          return;
        }
        if (fin) {
          if (opcode === 0x1) {
            this.onTextMessage(this, payload.toString("utf8"));
          } else {
            this.close(1003, "Binary frames are unsupported");
            return;
          }
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.byteLength;
        }
      } else if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        this.fragBytes += payload.byteLength;
        if (this.fragBytes > this.maxFrameBytes || this.fragChunks.length >= MAX_WS_FRAGMENTS) {
          this.close(1009, "Fragmented message exceeds limits");
          return;
        }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          const origOpcode = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          if (origOpcode === 0x1) {
            this.onTextMessage(this, full.toString("utf8"));
          } else {
            this.close(1003, "Binary frames are unsupported");
            return;
          }
        }
      } else {
        this.close(1002, "Unknown opcode");
        return;
      }
    }
  }
}

export class GameServicesBroker {
  private readonly storageDir: string | undefined;
  private readonly maxRoomsPerProject: number;
  private readonly maxPlayersPerRoom: number;
  private readonly maxSaveBytes: number;
  private readonly maxSaveKeys: number;
  private readonly maxWsFrameBytes: number;
  private readonly leaderboardRateLimitPerWindow: number;
  private readonly leaderboardRateWindowMs: number;
  private readonly now: () => number;

  private server: Server | null = null;
  private db: DatabaseSync | null = null;
  private startInfo: GameServicesStartInfo | null = null;
  private startPromise: Promise<GameServicesStartInfo> | null = null;
  private stopPromise: Promise<void> | null = null;

  private grantGeneration = 0;
  private readonly grantsBySession = new Map<string, InternalGrant>();
  private readonly connections = new Set<WsClientConnection>();
  private readonly rooms = new Map<string, InternalRoom>();
  private readonly leaderboardSubmissions = new Map<string, number[]>();

  constructor(options?: GameServicesBrokerOptions) {
    this.storageDir = options?.storageDir;
    this.maxRoomsPerProject = options?.maxRoomsPerProject ?? DEFAULT_MAX_ROOMS_PER_PROJECT;
    this.maxPlayersPerRoom = options?.maxPlayersPerRoom ?? DEFAULT_MAX_PLAYERS_PER_ROOM;
    this.maxSaveBytes = options?.maxSaveBytes ?? DEFAULT_MAX_SAVE_BYTES;
    this.maxSaveKeys = options?.maxSaveKeys ?? DEFAULT_MAX_SAVE_KEYS;
    this.maxWsFrameBytes = options?.maxWsFrameBytes ?? DEFAULT_MAX_WS_FRAME_BYTES;
    this.leaderboardRateLimitPerWindow =
      options?.leaderboardRateLimitPerWindow ?? DEFAULT_LEADERBOARD_RATE_LIMIT;
    this.leaderboardRateWindowMs =
      options?.leaderboardRateWindowMs ?? DEFAULT_LEADERBOARD_WINDOW_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  get address(): GameServicesStartInfo | null {
    return this.startInfo;
  }

  async start(): Promise<GameServicesStartInfo> {
    if (this.stopPromise) {
      await this.stopPromise;
      return this.start();
    }
    if (this.startInfo) return this.startInfo;
    if (this.startPromise) return this.startPromise;
    const pending = (async (): Promise<GameServicesStartInfo> => {
      let openingServer: Server | undefined;
      try {
        this.initDatabase();
        const server = createServer((req, res) => {
          void this.handleHttpRequest(req, res);
        });
        openingServer = server;
        server.on("upgrade", (req, socket, head) => {
          this.handleUpgrade(req, socket as Socket, head);
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });

        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          throw new Error("GameServicesBroker failed to bind 127.0.0.1:0");
        }

        this.server = server;
        this.startInfo = {
          host: "127.0.0.1",
          port: addr.port,
          baseUrl: `http://127.0.0.1:${addr.port}`,
          wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
        };
        return this.startInfo;
      } catch (err) {
        try {
          openingServer?.close();
        } catch {
          // ignore
        }
        const db = this.db;
        this.db = null;
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
        throw err;
      }
    })();
    this.startPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.startPromise === pending) {
        this.startPromise = null;
      }
    }
  }

  stop(): Promise<void> {
    return this.stopPromise ??= this.stopServer().finally(() => { this.stopPromise = null; });
  }

  private async stopServer(): Promise<void> {
    if (this.startPromise) await this.startPromise.catch(() => {});
    for (const conn of [...this.connections]) {
      conn.close(1001, "Server shutting down");
      conn.destroy();
    }
    this.connections.clear();
    this.rooms.clear();
    this.grantsBySession.clear();
    this.leaderboardSubmissions.clear();

    const server = this.server;
    this.server = null;
    this.startInfo = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    const db = this.db;
    this.db = null;
    if (db) {
      db.close();
    }
  }

  grantProjectAccess(
    projectId: string,
    projectSessionId: string,
    opts?: { token?: string; projectScope?: string },
  ): GameServicesProjectGrant {
    if (!this.startInfo) {
      throw new BrokerServiceError("not_configured", 503, "Start GameServicesBroker before granting access");
    }
    const cleanProjectId = this.validateSafeId(projectId, "projectId");
    const cleanSessionId = this.validateSafeId(projectSessionId, "projectSessionId");
    const token = opts?.token?.trim() || randomBytes(32).toString("hex");
    if (token.length < 16) {
      throw new BrokerServiceError("invalid_option", 400, "Session token must be at least 16 characters");
    }
    const grantedAt = this.now();
    const grantGeneration = ++this.grantGeneration;
    this.revokeProjectAccess(cleanSessionId);
    this.grantsBySession.set(cleanSessionId, {
      projectScope: opts?.projectScope ?? cleanProjectId,
      projectSessionId: cleanSessionId,
      grantGeneration,
      tokenDigest: sha256Digest(token),
      previewOrigin: null,
    });
    return {
      projectId: cleanProjectId,
      projectSessionId: cleanSessionId,
      token,
      baseUrl: this.startInfo.baseUrl,
      wsUrl: this.startInfo.wsUrl,
      grantedAt,
      grantGeneration,
    };
  }

  setPreviewOrigin(projectSessionId: string, origin: string | null): void {
    const grant = this.grantsBySession.get(projectSessionId);
    if (grant) grant.previewOrigin = origin;
  }

  private assertGrantActive(grant: { projectSessionId: string; grantGeneration: number }): void {
    if (this.grantsBySession.get(grant.projectSessionId)?.grantGeneration !== grant.grantGeneration) {
      throw new BrokerServiceError("unauthorized", 401, "Project session access has been revoked");
    }
  }

  revokeProjectAccess(projectSessionId: string): boolean {
    const existed = this.grantsBySession.delete(projectSessionId);
    for (const conn of [...this.connections]) {
      if (conn.projectSessionId === projectSessionId) {
        conn.close(4001, "Project access revoked");
      }
    }
    return existed;
  }

  hasProjectAccess(projectSessionId: string): boolean {
    return this.grantsBySession.has(projectSessionId);
  }

  private initDatabase(): void {
    if (this.db) return;
    let dbPath = ":memory:";
    if (this.storageDir) {
      assertNotSymlinkDir(this.storageDir);
      mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
      assertNotSymlinkDir(this.storageDir);
      const dir = lstatSync(this.storageDir);
      if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) {
        throw new Error("GameServicesBroker requires a private storage directory owned by the current user");
      }
      if (process.platform !== "win32" && (dir.mode & 0o777) !== 0o700) {
        chmodSync(this.storageDir, 0o700);
      }
      dbPath = path.join(this.storageDir, "game-services.sqlite");
      for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        const file = lstatSync(filePath, { throwIfNoEntry: false });
        if (file && (!file.isFile() || file.nlink !== 1 || (process.getuid && file.uid !== process.getuid()))) {
          throw new Error(`Unsafe GameServicesBroker SQLite file: ${path.basename(filePath)}`);
        }
      }
    }
    const db = new DatabaseSync(dbPath);
    try {
      if (dbPath !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = FULL;");
        db.exec("PRAGMA busy_timeout = 5000;");
      }
      db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_saves (
        project_id TEXT NOT NULL,
        save_key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        PRIMARY KEY (project_id, save_key)
      );
      CREATE TABLE IF NOT EXISTS leaderboards (
        project_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        player_name TEXT NOT NULL,
        score REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        metadata_json TEXT,
        PRIMARY KEY (project_id, board_id, player_id)
      );
      CREATE INDEX IF NOT EXISTS idx_leaderboards_rank
        ON leaderboards (project_id, board_id, score DESC, updated_at ASC, player_id ASC);
      `);
      this.db = db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private authenticateToken(candidateToken: string | null): InternalGrant | null {
    if (!candidateToken) return null;
    let matched: InternalGrant | null = null;
    for (const grant of this.grantsBySession.values()) {
      if (constantTimeTokenMatch(grant.tokenDigest, candidateToken)) {
        matched = grant;
      }
    }
    return matched;
  }

  private extractBearerToken(req: IncomingMessage): string | null {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (m && m[1]) return m[1].trim();
    }
    return null;
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on("error", () => {
      socket.destroy();
    });
    const upgradeHeader = String(req.headers.upgrade ?? "").toLowerCase();
    const version = String(req.headers["sec-websocket-version"] ?? "");
    const key = String(req.headers["sec-websocket-key"] ?? "").trim();

    if (upgradeHeader !== "websocket" || version !== "13" || !key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = this.extractBearerToken(req) ?? url.searchParams.get("token");
    const grant = this.authenticateToken(token);
    if (!grant || (req.headers.origin && req.headers.origin !== grant.previewOrigin)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }

    const rawPlayerId = url.searchParams.get("playerId")?.trim();
    const playerId =
      rawPlayerId && SAFE_ID_RE.test(rawPlayerId)
        ? rawPlayerId
        : `player_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const playerName = (url.searchParams.get("playerName")?.trim() || "Player").slice(0, 48);

    const accept = computeWebSocketAccept(key);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const conn = new WsClientConnection(
      socket,
      this.maxWsFrameBytes,
      {
        projectScope: grant.projectScope,
        projectSessionId: grant.projectSessionId,
        grantGeneration: grant.grantGeneration,
        playerId,
        playerName,
      },
      (client, text) => this.handleWsMessage(client, text),
      (client) => this.handleWsDisconnect(client),
    );
    this.connections.add(conn);
    if (head.byteLength > 0) {
      conn.ingest(head);
    }
  }

  private handleWsDisconnect(conn: WsClientConnection): void {
    this.connections.delete(conn);
    if (conn.currentRoomId) {
      this.removeMemberFromRoom(conn, conn.currentRoomId);
    }
  }

  private handleWsMessage(conn: WsClientConnection, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      conn.sendJson({
        kind: "res",
        id: "",
        ok: false,
        error: { code: "invalid_option", message: "Malformed JSON frame" },
      });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as { kind?: unknown; id?: unknown; op?: unknown; payload?: unknown };
    if (frame.kind !== "req" || typeof frame.id !== "string" || typeof frame.op !== "string") return;

    const payload =
      frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
        ? (frame.payload as Record<string, unknown>)
        : {};

    if (this.grantsBySession.get(conn.projectSessionId)?.grantGeneration !== conn.grantGeneration) {
      conn.sendJson({
        kind: "res",
        id: frame.id,
        ok: false,
        error: { code: "unauthorized", message: "Project session access has been revoked" },
      });
      conn.close(4001, "Access revoked");
      return;
    }

    try {
      const data = this.dispatchWsOp(conn, frame.op, payload);
      conn.sendJson({ kind: "res", id: frame.id, ok: true, data });
    } catch (err) {
      if (err instanceof BrokerServiceError) {
        conn.sendJson({
          kind: "res",
          id: frame.id,
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        });
      } else {
        conn.sendJson({
          kind: "res",
          id: frame.id,
          ok: false,
          error: {
            code: "invalid_option",
            message: err instanceof Error ? err.message : "Unexpected broker error",
          },
        });
      }
    }
  }

  private dispatchWsOp(
    conn: WsClientConnection,
    op: string,
    payload: Record<string, unknown>,
  ): unknown {
    switch (op) {
      case "create_room":
        return this.opCreateRoom(conn, payload);
      case "join_room":
        return this.opJoinRoom(conn, payload);
      case "leave_room":
        return this.opLeaveRoom(conn);
      case "room_msg":
        return this.opRoomMessage(conn, payload);
      case "save_get":
        return { record: this.opSaveGet(conn.projectScope, String(payload.key ?? "")) };
      case "save_set": {
        if (payload.expectedVersion !== undefined && typeof payload.expectedVersion !== "number") {
          throw new BrokerServiceError(
            "invalid_option",
            400,
            "expectedVersion must be a non-negative safe integer",
          );
        }
        return {
          record: this.opSaveSet(
            conn.projectScope,
            String(payload.key ?? ""),
            payload.value,
            payload.expectedVersion,
          ),
        };
      }
      case "save_delete": {
        if (payload.expectedVersion !== undefined && typeof payload.expectedVersion !== "number") {
          throw new BrokerServiceError(
            "invalid_option",
            400,
            "expectedVersion must be a positive safe integer",
          );
        }
        return {
          deleted: this.opSaveDelete(
            conn.projectScope,
            String(payload.key ?? ""),
            payload.expectedVersion,
          ),
        };
      }
      case "save_list":
        return { keys: this.opSaveList(conn.projectScope) };
      case "lb_submit":
        return {
          entry: this.opLeaderboardSubmit(
            conn.projectScope,
            conn.projectSessionId,
            String(payload.boardId ?? ""),
            conn.playerId,
            typeof payload.playerName === "string" ? payload.playerName : conn.playerName,
            Number(payload.score),
            typeof payload.mode === "string" ? payload.mode : "best",
            payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
              ? (payload.metadata as Record<string, unknown>)
              : undefined,
          ),
        };
      case "lb_top":
        return {
          entries: this.opLeaderboardTop(
            conn.projectScope,
            String(payload.boardId ?? ""),
            typeof payload.limit === "number" ? payload.limit : 20,
          ),
        };
      case "lb_player":
        return {
          entry: this.opLeaderboardPlayer(
            conn.projectScope,
            String(payload.boardId ?? ""),
            typeof payload.playerId === "string" ? payload.playerId : conn.playerId,
          ),
        };
      default:
        throw new BrokerServiceError("unsupported", 400, `Unsupported operation "${op}"`);
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      this.sendHttpJson(res, 400, { error: { code: "invalid_option", message: "Invalid URL" } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      this.sendHttpJson(res, 200, { ok: true });
      return;
    }

    const origin = req.headers.origin;
    const allowedOrigin = origin && [...this.grantsBySession.values()].some((grant) => grant.previewOrigin === origin);
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      if (req.method === "OPTIONS" && url.pathname.startsWith("/v1/")) {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, PUT, DELETE, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
    }

    const token = this.extractBearerToken(req);
    const grant = this.authenticateToken(token);
    if (!grant || (origin && grant.previewOrigin !== origin)) {
      this.sendHttpJson(res, 401, {
        error: { code: "unauthorized", message: "Missing or invalid Bearer session token" },
      });
      return;
    }

    try {
      const segments = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
      if (segments[0] !== "v1") {
        this.sendHttpJson(res, 404, { error: { code: "unsupported", message: "Not found" } });
        return;
      }

      if (segments[1] === "saves" && segments.length === 2 && req.method === "GET") {
        this.sendHttpJson(res, 200, { keys: this.opSaveList(grant.projectScope) });
        return;
      }

      if (segments[1] === "saves" && segments.length === 3) {
        const key = segments[2]!;
        if (req.method === "GET") {
          this.sendHttpJson(res, 200, { record: this.opSaveGet(grant.projectScope, key) });
          return;
        }
        if (req.method === "PUT") {
          const body = await this.readJsonBody(req);
          if (body.expectedVersion !== undefined && typeof body.expectedVersion !== "number") {
            throw new BrokerServiceError(
              "invalid_option",
              400,
              "expectedVersion must be a non-negative safe integer",
            );
          }
          this.assertGrantActive(grant);
          const record = this.opSaveSet(grant.projectScope, key, body.value, body.expectedVersion);
          this.sendHttpJson(res, 200, { record });
          return;
        }
        if (req.method === "DELETE") {
          const evParam = url.searchParams.get("expectedVersion");
          let expectedVersion: number | undefined;
          if (evParam !== null) {
            const trimmed = evParam.trim();
            if (!/^[1-9]\d*$/.test(trimmed)) {
              throw new BrokerServiceError(
                "invalid_option",
                400,
                "expectedVersion must be a positive safe integer",
              );
            }
            const parsed = Number(trimmed);
            if (!Number.isSafeInteger(parsed) || parsed < 1) {
              throw new BrokerServiceError(
                "invalid_option",
                400,
                "expectedVersion must be a positive safe integer",
              );
            }
            expectedVersion = parsed;
          }
          this.assertGrantActive(grant);
          const deleted = this.opSaveDelete(grant.projectScope, key, expectedVersion);
          this.sendHttpJson(res, 200, { deleted });
          return;
        }
      }

      if (segments[1] === "leaderboards" && segments.length === 4 && segments[3] === "scores") {
        const boardId = segments[2]!;
        if (req.method === "GET") {
          const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 20;
          this.sendHttpJson(res, 200, { entries: this.opLeaderboardTop(grant.projectScope, boardId, limit) });
          return;
        }
        if (req.method === "POST") {
          const body = await this.readJsonBody(req);
          this.assertGrantActive(grant);
          const entry = this.opLeaderboardSubmit(
            grant.projectScope,
            grant.projectSessionId,
            boardId,
            String(body.playerId ?? "http-player"),
            typeof body.playerName === "string" ? body.playerName : "Player",
            Number(body.score),
            typeof body.mode === "string" ? body.mode : "best",
            body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
              ? (body.metadata as Record<string, unknown>)
              : undefined,
          );
          this.sendHttpJson(res, 200, { entry });
          return;
        }
      }

      this.sendHttpJson(res, 404, { error: { code: "unsupported", message: "Route not found" } });
    } catch (err) {
      if (err instanceof BrokerServiceError) {
        this.sendHttpJson(res, err.httpStatus, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        });
      } else {
        this.sendHttpJson(res, 400, {
          error: {
            code: "invalid_option",
            message: err instanceof Error ? err.message : "Bad request",
          },
        });
      }
    }
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > DEFAULT_MAX_HTTP_BODY_BYTES) {
        throw new BrokerServiceError("quota_exceeded", 413, "HTTP request body exceeds limit");
      }
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks, total).toString("utf8").trim();
    if (!text) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BrokerServiceError("invalid_option", 400, "Invalid JSON request body");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BrokerServiceError("invalid_option", 400, "JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
  }

  private sendHttpJson(res: ServerResponse, status: number, body: unknown): void {
    const buf = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(buf.byteLength),
      "Cache-Control": "no-store",
    });
    res.end(buf);
  }

  private opCreateRoom(conn: WsClientConnection, payload: Record<string, unknown>): BrokerRoomState {
    if (conn.currentRoomId) {
      this.removeMemberFromRoom(conn, conn.currentRoomId);
    }
    let projectRoomCount = 0;
    for (const room of this.rooms.values()) {
      if (room.projectScope === conn.projectScope) projectRoomCount++;
    }
    if (projectRoomCount >= this.maxRoomsPerProject) {
      throw new BrokerServiceError(
        "room_limit",
        429,
        `Project reached maximum active room limit (${this.maxRoomsPerProject})`,
      );
    }

    const maxPlayersRaw = payload.maxPlayers === undefined ? 4 : Number(payload.maxPlayers);
    if (!Number.isInteger(maxPlayersRaw) || maxPlayersRaw < 1 || maxPlayersRaw > this.maxPlayersPerRoom) {
      throw new BrokerServiceError(
        "invalid_option",
        400,
        `maxPlayers must be an integer between 1 and ${this.maxPlayersPerRoom}`,
      );
    }

    const nowMs = this.now();
    const roomId = `room_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const code = this.generateUniqueRoomCode();
    const playerName =
      typeof payload.playerName === "string" && payload.playerName.trim()
        ? payload.playerName.trim().slice(0, 48)
        : conn.playerName;

    const state: BrokerRoomState = {
      roomId,
      code,
      hostId: conn.playerId,
      maxPlayers: maxPlayersRaw,
      createdAt: nowMs,
      updatedAt: nowMs,
      players: [
        {
          id: conn.playerId,
          name: playerName,
          isHost: true,
          joinedAt: nowMs,
        },
      ],
      ...(payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
        ? { metadata: payload.metadata as Record<string, unknown> }
        : {}),
    };

    const internal: InternalRoom = {
      projectScope: conn.projectScope,
      state,
      seq: 0,
      members: new Map([[conn.id, conn]]),
    };
    this.rooms.set(roomId, internal);
    conn.currentRoomId = roomId;
    return this.cloneRoomState(state);
  }

  private opJoinRoom(conn: WsClientConnection, payload: Record<string, unknown>): BrokerRoomState {
    const roomId = typeof payload.roomId === "string" ? payload.roomId.trim() : "";
    const code = typeof payload.code === "string" ? payload.code.trim().toUpperCase() : "";
    if (!roomId && !code) {
      throw new BrokerServiceError("invalid_option", 400, "join_room requires roomId or code");
    }

    let target: InternalRoom | undefined;
    if (roomId) {
      const candidate = this.rooms.get(roomId);
      if (candidate && candidate.projectScope === conn.projectScope) target = candidate;
    } else {
      for (const candidate of this.rooms.values()) {
        if (candidate.projectScope === conn.projectScope && candidate.state.code === code) {
          target = candidate;
          break;
        }
      }
    }

    if (!target) {
      throw new BrokerServiceError("invalid_option", 404, "Room not found");
    }

    if (conn.currentRoomId && conn.currentRoomId !== target.state.roomId) {
      this.removeMemberFromRoom(conn, conn.currentRoomId);
    }

    if (!target.members.has(conn.id)) {
      const priorConnections: WsClientConnection[] = [];
      for (const member of target.members.values()) {
        if (member.playerId === conn.playerId && member.id !== conn.id) {
          priorConnections.push(member);
        }
      }
      const existingPlayer = target.state.players.find((p) => p.id === conn.playerId);
      if (!existingPlayer && target.state.players.length >= target.state.maxPlayers) {
        throw new BrokerServiceError("room_limit", 409, "Room is full");
      }
      const playerName =
        typeof payload.playerName === "string" && payload.playerName.trim()
          ? payload.playerName.trim().slice(0, 48)
          : conn.playerName;
      for (const prior of priorConnections) {
        target.members.delete(prior.id);
        if (prior.currentRoomId === target.state.roomId) {
          prior.currentRoomId = null;
        }
        prior.sendJson({
          kind: "event",
          event: "room_closed",
          payload: { roomId: target.state.roomId, reason: "replaced" },
        });
      }
      target.members.set(conn.id, conn);
      if (existingPlayer) {
        existingPlayer.name = playerName;
      } else {
        target.state.players.push({
          id: conn.playerId,
          name: playerName,
          isHost: false,
          joinedAt: this.now(),
        });
      }
      target.state.updatedAt = this.now();
      conn.currentRoomId = target.state.roomId;
      this.broadcastRoomState(target);
    }

    return this.cloneRoomState(target.state);
  }

  private opLeaveRoom(conn: WsClientConnection): { left: boolean } {
    if (!conn.currentRoomId) return { left: false };
    this.removeMemberFromRoom(conn, conn.currentRoomId);
    return { left: true };
  }

  private opRoomMessage(conn: WsClientConnection, payload: Record<string, unknown>): BrokerRoomMessage {
    const roomId = typeof payload.roomId === "string" ? payload.roomId : conn.currentRoomId;
    if (!roomId || conn.currentRoomId !== roomId) {
      throw new BrokerServiceError("not_connected", 400, "Client is not a member of the target room");
    }
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new BrokerServiceError("not_connected", 404, "Room not found");
    }
    const type = this.validateSafeId(String(payload.type ?? ""), "type");
    const toPlayerId = typeof payload.toPlayerId === "string" ? payload.toPlayerId.trim() : undefined;

    const msg: BrokerRoomMessage = {
      id: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      roomId,
      fromPlayerId: conn.playerId,
      type,
      payload: payload.payload === undefined ? null : payload.payload,
      seq: ++room.seq,
      sentAt: this.now(),
      ...(toPlayerId ? { toPlayerId } : {}),
    };

    for (const member of room.members.values()) {
      if (toPlayerId && member.playerId !== toPlayerId) continue;
      member.sendJson({ kind: "event", event: "room_message", payload: msg });
    }

    return msg;
  }

  private removeMemberFromRoom(conn: WsClientConnection, roomId: string): void {
    if (conn.currentRoomId === roomId) {
      conn.currentRoomId = null;
    }
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (!room.members.delete(conn.id)) return;
    let stillActiveForPlayer = false;
    for (const member of room.members.values()) {
      if (member.playerId === conn.playerId) {
        stillActiveForPlayer = true;
        break;
      }
    }
    if (stillActiveForPlayer) {
      return;
    }
    room.state.players = room.state.players.filter((p) => p.id !== conn.playerId);
    if (room.state.players.length === 0 || room.members.size === 0) {
      this.rooms.delete(roomId);
      return;
    }
    if (room.state.hostId === conn.playerId) {
      room.state.hostId = room.state.players[0]!.id;
      room.state.players[0]!.isHost = true;
    }
    room.state.updatedAt = this.now();
    this.broadcastRoomState(room);
  }

  private broadcastRoomState(room: InternalRoom): void {
    const snapshot = this.cloneRoomState(room.state);
    for (const member of room.members.values()) {
      member.sendJson({ kind: "event", event: "room_state", payload: snapshot });
    }
  }

  private cloneRoomState(state: BrokerRoomState): BrokerRoomState {
    return {
      ...state,
      players: state.players.map((p) => ({ ...p })),
      ...(state.metadata !== undefined ? { metadata: { ...state.metadata } } : {}),
    };
  }

  private generateUniqueRoomCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = randomBytes(6);
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!;
      }
      let duplicate = false;
      for (const room of this.rooms.values()) {
        if (room.state.code === code) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) return code;
    }
    throw new BrokerServiceError("room_limit", 503, "Unable to allocate unique room code");
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new BrokerServiceError("not_configured", 503, "GameServicesBroker is not running");
    }
    return this.db;
  }

  private validateSafeId(value: string, label: string): string {
    const trimmed = value.trim();
    if (!SAFE_ID_RE.test(trimmed)) {
      throw new BrokerServiceError(
        "invalid_option",
        400,
        `Invalid ${label}: must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}`,
      );
    }
    return trimmed;
  }

  private opSaveGet(projectId: string, rawKey: string): BrokerSaveRecord | null {
    const key = this.validateSafeId(rawKey, "key");
    const db = this.requireDb();
    const row = db
      .prepare(
        "SELECT save_key, value_json, version, updated_at, byte_length FROM cloud_saves WHERE project_id = ? AND save_key = ?",
      )
      .get(projectId, key) as
      | {
          save_key: string;
          value_json: string;
          version: number;
          updated_at: number;
          byte_length: number;
        }
      | undefined;
    if (!row) return null;
    return {
      key: row.save_key,
      value: JSON.parse(row.value_json) as unknown,
      version: row.version,
      updatedAt: row.updated_at,
      byteLength: row.byte_length,
    };
  }

  private opSaveSet(
    projectId: string,
    rawKey: string,
    value: unknown,
    expectedVersion: number | undefined,
  ): BrokerSaveRecord {
    const key = this.validateSafeId(rawKey, "key");
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    ) {
      throw new BrokerServiceError(
        "invalid_option",
        400,
        "expectedVersion must be a non-negative safe integer",
      );
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      throw new BrokerServiceError("invalid_option", 400, "Save value must be JSON-serializable");
    }
    if (serialized === undefined) {
      throw new BrokerServiceError("invalid_option", 400, "Save value cannot be undefined");
    }
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > this.maxSaveBytes) {
      throw new BrokerServiceError(
        "quota_exceeded",
        413,
        `Cloud save payload (${byteLength} bytes) exceeds ${this.maxSaveBytes}-byte cap`,
        { byteLength, maxBytes: this.maxSaveBytes },
      );
    }

    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare("SELECT version FROM cloud_saves WHERE project_id = ? AND save_key = ?")
        .get(projectId, key) as { version: number } | undefined;
      const actualVersion = existing?.version ?? 0;

      if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
        throw new BrokerServiceError(
          "conflict",
          409,
          `Cloud save conflict on "${key}": expected version ${expectedVersion}, found ${actualVersion}`,
          { key, expectedVersion, actualVersion },
        );
      }

      if (!existing) {
        const countRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM cloud_saves WHERE project_id = ?")
          .get(projectId) as { cnt: number };
        if (countRow.cnt >= this.maxSaveKeys) {
          throw new BrokerServiceError(
            "quota_exceeded",
            413,
            `Cloud save key cap (${this.maxSaveKeys}) exceeded`,
            { maxSaveKeys: this.maxSaveKeys },
          );
        }
      }

      const nextVersion = actualVersion + 1;
      const updatedAt = this.now();
      db.prepare(
        `INSERT INTO cloud_saves (project_id, save_key, value_json, version, updated_at, byte_length)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, save_key) DO UPDATE SET
           value_json = excluded.value_json,
           version = excluded.version,
           updated_at = excluded.updated_at,
           byte_length = excluded.byte_length`,
      ).run(projectId, key, serialized, nextVersion, updatedAt, byteLength);

      db.exec("COMMIT");
      return {
        key,
        value: JSON.parse(serialized) as unknown,
        version: nextVersion,
        updatedAt,
        byteLength,
      };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback if transaction was already closed.
      }
      throw err;
    }
  }

  private opSaveDelete(
    projectId: string,
    rawKey: string,
    expectedVersion: number | undefined,
  ): boolean {
    const key = this.validateSafeId(rawKey, "key");
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw new BrokerServiceError(
        "invalid_option",
        400,
        "expectedVersion must be a positive safe integer",
      );
    }
    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare("SELECT version FROM cloud_saves WHERE project_id = ? AND save_key = ?")
        .get(projectId, key) as { version: number } | undefined;
      const actualVersion = existing?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
        throw new BrokerServiceError(
          "conflict",
          409,
          `Delete conflict on "${key}": expected version ${expectedVersion}, found ${actualVersion}`,
          { key, expectedVersion, actualVersion },
        );
      }
      if (!existing) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare("DELETE FROM cloud_saves WHERE project_id = ? AND save_key = ?").run(projectId, key);
      db.exec("COMMIT");
      return true;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  private opSaveList(projectId: string): string[] {
    const db = this.requireDb();
    const rows = db
      .prepare("SELECT save_key FROM cloud_saves WHERE project_id = ? ORDER BY save_key ASC")
      .all(projectId) as Array<{ save_key: string }>;
    return rows.map((r) => r.save_key);
  }

  private opLeaderboardSubmit(
    projectId: string,
    projectSessionId: string,
    rawBoardId: string,
    rawPlayerId: string,
    rawPlayerName: string,
    score: number,
    mode: string,
    metadata: Record<string, unknown> | undefined,
  ): BrokerLeaderboardEntry {
    const boardId = this.validateSafeId(rawBoardId, "boardId");
    const playerId = this.validateSafeId(rawPlayerId, "playerId");
    if (!Number.isFinite(score)) {
      throw new BrokerServiceError("invalid_option", 400, "Leaderboard score must be a finite number");
    }
    if (mode !== "best" && mode !== "latest" && mode !== "increment") {
      throw new BrokerServiceError("invalid_option", 400, `Invalid leaderboard mode "${mode}"`);
    }

    const nowMs = this.now();
    const rateKey = `${projectSessionId}::${playerId}`;
    const windowStart = nowMs - this.leaderboardRateWindowMs;
    const recent = (this.leaderboardSubmissions.get(rateKey) ?? []).filter((ts) => ts > windowStart);
    if (recent.length >= this.leaderboardRateLimitPerWindow) {
      throw new BrokerServiceError(
        "rate_limited",
        429,
        `Leaderboard submission rate limit (${this.leaderboardRateLimitPerWindow} per ${this.leaderboardRateWindowMs}ms) exceeded`,
      );
    }
    recent.push(nowMs);
    this.leaderboardSubmissions.set(rateKey, recent);

    const playerName = (rawPlayerName.trim() || "Player").slice(0, 48);
    const db = this.requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare(
          "SELECT score, updated_at, metadata_json FROM leaderboards WHERE project_id = ? AND board_id = ? AND player_id = ?",
        )
        .get(projectId, boardId, playerId) as
        | { score: number; updated_at: number; metadata_json: string | null }
        | undefined;

      let nextScore = score;
      let updatedAt = nowMs;
      let metadataJson = metadata !== undefined ? JSON.stringify(metadata) : existing?.metadata_json ?? null;

      if (existing) {
        if (mode === "best") {
          if (score <= existing.score) {
            nextScore = existing.score;
            updatedAt = existing.updated_at;
          }
        } else if (mode === "increment") {
          nextScore = existing.score + score;
        }
      }

      db.prepare(
        `INSERT INTO leaderboards (project_id, board_id, player_id, player_name, score, updated_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, board_id, player_id) DO UPDATE SET
           player_name = excluded.player_name,
           score = excluded.score,
           updated_at = excluded.updated_at,
           metadata_json = excluded.metadata_json`,
      ).run(projectId, boardId, playerId, playerName, nextScore, updatedAt, metadataJson);

      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }

    const entry = this.opLeaderboardPlayer(projectId, boardId, playerId);
    if (!entry) {
      throw new BrokerServiceError("invalid_option", 500, "Failed to read submitted leaderboard entry");
    }
    return entry;
  }

  private opLeaderboardTop(
    projectId: string,
    rawBoardId: string,
    limit: number,
  ): BrokerLeaderboardEntry[] {
    const boardId = this.validateSafeId(rawBoardId, "boardId");
    const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT player_id, player_name, score, updated_at, metadata_json
         FROM leaderboards
         WHERE project_id = ? AND board_id = ?
         ORDER BY score DESC, updated_at ASC, player_id ASC
         LIMIT ?`,
      )
      .all(projectId, boardId, safeLimit) as Array<{
      player_id: string;
      player_name: string;
      score: number;
      updated_at: number;
      metadata_json: string | null;
    }>;

    return rows.map((row, idx) => ({
      rank: idx + 1,
      playerId: row.player_id,
      playerName: row.player_name,
      score: row.score,
      updatedAt: row.updated_at,
      ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> } : {}),
    }));
  }

  private opLeaderboardPlayer(
    projectId: string,
    rawBoardId: string,
    rawPlayerId: string,
  ): BrokerLeaderboardEntry | null {
    const boardId = this.validateSafeId(rawBoardId, "boardId");
    const playerId = this.validateSafeId(rawPlayerId, "playerId");
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT player_id, player_name, score, updated_at, metadata_json
         FROM leaderboards
         WHERE project_id = ? AND board_id = ? AND player_id = ?`,
      )
      .get(projectId, boardId, playerId) as
      | {
          player_id: string;
          player_name: string;
          score: number;
          updated_at: number;
          metadata_json: string | null;
        }
      | undefined;
    if (!row) return null;
    const rankRow = db
      .prepare(
        `SELECT COUNT(*) + 1 AS rank
         FROM leaderboards
         WHERE project_id = ? AND board_id = ?
           AND (
             score > ?
             OR (score = ? AND updated_at < ?)
             OR (score = ? AND updated_at = ? AND player_id < ?)
           )`,
      )
      .get(
        projectId,
        boardId,
        row.score,
        row.score,
        row.updated_at,
        row.score,
        row.updated_at,
        row.player_id,
      ) as { rank: number };
    return {
      rank: Number(rankRow.rank),
      playerId: row.player_id,
      playerName: row.player_name,
      score: row.score,
      updatedAt: row.updated_at,
      ...(row.metadata_json
        ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
        : {}),
    };
  }
}
