import type { RevisionEvidenceResponse } from "./types.js";

const MAX_EVIDENCE_CACHE_BYTES = 32 * 1024 * 1024;

function estimateEvidenceBytes(payload: RevisionEvidenceResponse): number {
  // Budget up to two bytes per JS string character, including the base64 data URLs.
  let bytes = 256 + 2 * JSON.stringify([payload.revision, payload.evidence]).length;
  for (const { name, dataUrl } of payload.frames) {
    bytes += 64 + 2 * (name.length + dataUrl.length);
  }
  return bytes;
}

interface EvidenceCacheEntry {
  sessionId: string;
  revision: number;
  payload: RevisionEvidenceResponse;
  bytes: number;
}

export class RevisionEvidenceCache {
  private readonly entries = new Map<string, EvidenceCacheEntry>();
  private readonly inFlight = new Map<string, Promise<RevisionEvidenceResponse | null>>();
  private bytes = 0;

  constructor(
    private readonly onEvicted: (entries: ReadonlyArray<Pick<EvidenceCacheEntry, "sessionId" | "revision">>) => void,
    private readonly maxBytes = MAX_EVIDENCE_CACHE_BYTES,
  ) {}

  get(sessionId: string, revision: number): RevisionEvidenceResponse | undefined {
    return this.entries.get(`${sessionId}:${revision}`)?.payload;
  }

  load(
    sessionId: string,
    revision: number,
    read: () => Promise<RevisionEvidenceResponse>,
  ): Promise<RevisionEvidenceResponse | null> {
    const key = `${sessionId}:${revision}`;
    const cached = this.entries.get(key);
    if (cached) return Promise.resolve(cached.payload);
    const inFlight = this.inFlight.get(key);
    if (inFlight) return inFlight;

    const pending = Promise.resolve().then(async () => {
      if (this.inFlight.get(key) !== pending) return null;
      const payload = await read();
      if (this.inFlight.get(key) !== pending) return null;
      const bytes = estimateEvidenceBytes(payload);
      if (bytes <= this.maxBytes) {
        this.entries.set(key, { sessionId, revision, payload, bytes });
        this.bytes += bytes;
        const evicted: EvidenceCacheEntry[] = [];
        for (const [oldestKey, oldest] of this.entries) {
          if (this.bytes <= this.maxBytes) break;
          this.entries.delete(oldestKey);
          this.bytes -= oldest.bytes;
          evicted.push(oldest);
        }
        if (evicted.length > 0) this.onEvicted(evicted);
      }
      return payload;
    }).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.bytes = 0;
  }
}

export function evidenceFrameViewport(name: string): "desktop" | "mobile" | undefined {
  const match = /(?:^|[^a-z0-9])(desktop|mobile)(?=$|[^a-z0-9])/i.exec(name);
  if (match) return match[1]!.toLowerCase() === "desktop" ? "desktop" : "mobile";
  return undefined;
}

const FRAME_PHASE_LABELS: ReadonlyMap<string, string> = new Map([
  ["menu", "菜单"],
  ["playing", "游戏中"],
  ["input", "输入"],
  ["action", "动作"],
  ["restart", "重开"],
  ["restarted", "重开"],
]);

export function evidenceFrameLabel(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "");
  const viewport = evidenceFrameViewport(stem);
  const viewportLabel = viewport === "desktop" ? "桌面" : viewport === "mobile" ? "手机" : undefined;
  if (viewportLabel && stem.endsWith("-before-input")) return viewportLabel + " · 操作前";
  for (const token of stem.toLowerCase().split(/[^a-z0-9]+/)) {
    const phase = FRAME_PHASE_LABELS.get(token);
    if (phase) return viewportLabel ? `${viewportLabel} · ${phase}` : phase;
  }
  return viewportLabel ?? stem;
}

/** A menu, restart or poster cannot substitute for the scene the player actually interacts with. */
export function selectPlayableEvidenceFrames(frames: RevisionEvidenceResponse["frames"]) {
  return (["desktop", "mobile"] as const).flatMap(viewport => {
    const pick = (phase: string) => frames.find(f => f.name.endsWith(viewport + "-" + phase + ".png"));
    return [pick("before-input") ?? pick("playing"), pick("action")].flatMap(f => f ? [f] : []);
  });
}
