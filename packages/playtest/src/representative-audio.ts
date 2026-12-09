import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import type { DrainedTrajectory, InputDeliveryBoundary } from "./assertion-primitives.js";

export interface RepresentativeAudio {
  audioCueCount: number;
  audioPeakDelta: number;
  matchedTicks: number;
  hostAudioVerified?: boolean | undefined;
  hostAudioDiscrepancy?: string | undefined;
  hostAudioPeak?: number | undefined;
  hostAudioMaxRms?: number | undefined;
  hostAudioActiveTriggers?: number | undefined;
}

/** Attribute feedback to a verified gameplay action, not start music or background timers.
 * Used when generic movement lacks a cue (e.g. turning a handle or solving a puzzle).
 * Only compare live, unmuted samples against a separate no-input run at the same game ticks. */
export function observeRepresentativeAudio(input: {
  metric: NonNullable<ExperienceProbe["metric"]>;
  delivery: InputDeliveryBoundary | null;
  active: DrainedTrajectory;
  idle: DrainedTrajectory;
  hostAudio?: HostAudioObservation | undefined;
  idleHostAudio?: HostAudioObservation | undefined;
}): RepresentativeAudio | undefined {
  const start = input.delivery?.snapshot;
  const { name, equals } = input.metric;
  if (!start || start.phase !== "playing" || start.tick !== input.delivery?.tick ||
      typeof start.metrics[name] !== typeof equals || start.metrics[name] === equals ||
      input.active.violations.length || input.idle.violations.length) return;
  function read(s: GameSnapshot) {
    const { audioMuted, audioUnlocked, audioContextState, audioCueCount, audioOutputPeak } = s.metrics;
    if (s.phase !== "playing" && s.phase !== "cleared" && s.phase !== "failed") return;
    if (s.seed !== start!.seed || s.sceneId !== start!.sceneId || audioMuted !== false ||
        audioUnlocked !== true || audioContextState !== "running" ||
        typeof audioCueCount !== "number" || !Number.isSafeInteger(audioCueCount) || audioCueCount < 0 ||
        typeof audioOutputPeak !== "number" || !Number.isFinite(audioOutputPeak) ||
        audioOutputPeak < 0 || audioOutputPeak > 2) return;
    return { cues: audioCueCount, peak: audioOutputPeak };
  }
  const host = input.hostAudio;
  const hostMeasured = Boolean(
    host && host.contextsCreated > 0 && host.runningSamples >= HOST_AUDIO_MIN_RUNNING_SAMPLES &&
    host.renderedSeconds >= HOST_AUDIO_MIN_RENDERED_SECONDS,
  );
  const hostAudible = Boolean(hostMeasured && host && host.peak >= HOST_AUDIO_SILENCE_PEAK);
  const idle = new Map(input.idle.points.map(p => [p.tick, p.snapshot]));
  const idleStart = idle.get(start.tick);
  if (!idleStart || idleStart.phase !== "playing" ||
      typeof idleStart.metrics[name] !== typeof equals || idleStart.metrics[name] === equals) return;
  const baseline = read(start), idleBaseline = read(idleStart);
  if (!hostAudible && (!baseline || !idleBaseline)) return;
  let matchedTicks = 0, cueExcess = 0, peakExcess = 0, actionObserved = false, terminalActionObserved = false;
  let hostMatchedTicks = 0, hostActionObserved = false, hostTerminalActionObserved = false, explicitlyMuted = start.metrics.audioMuted === true;
  for (const point of input.active.points) {
    const isTerminalTransition = point.snapshot.phase === "cleared" || point.snapshot.phase === "failed";
    if (point.tick < start.tick || (point.tick === start.tick && !isTerminalTransition)) continue;
    const control = idle.get(point.tick);
    if (!control || control.phase !== "playing" || typeof control.metrics[name] !== typeof equals ||
        control.metrics[name] === equals) continue;
    if (point.snapshot.seed !== start.seed || point.snapshot.sceneId !== start.sceneId ||
        control.seed !== start.seed || control.sceneId !== start.sceneId) continue;
    if (point.snapshot.metrics.audioMuted === true) explicitlyMuted = true;
    hostMatchedTicks++;
    if (point.snapshot.metrics[name] === equals) {
      hostActionObserved = true;
      if (isTerminalTransition) hostTerminalActionObserved = true;
    }
    if (baseline && idleBaseline) {
      const a = read(point.snapshot), b = read(control);
      if (!a || !b || a.cues < baseline.cues || b.cues < idleBaseline.cues) continue;
      matchedTicks++;
      const cues = (a.cues - baseline.cues) - (b.cues - idleBaseline.cues);
      if (point.snapshot.metrics[name] === equals) {
        actionObserved = true;
        if (isTerminalTransition) terminalActionObserved = true;
        cueExcess = Math.max(cueExcess, cues);
      }
      if (cues > 0) {
        const idleRise = Math.max(0, b.peak - idleBaseline.peak);
        peakExcess = Math.max(peakExcess, (a.peak - baseline.peak) - idleRise);
      }
    }
  }
  const minHostMatchedTicks = hostTerminalActionObserved ? 1 : 2;
  if (hostAudible && host && !explicitlyMuted && hostActionObserved && hostMatchedTicks >= minHostMatchedTicks) {
    const hasIdleHost = Boolean(input.idleHostAudio);
    const idlePeak = input.idleHostAudio?.peak ?? 0;
    const idleTriggers = input.idleHostAudio?.activeTriggers ?? 0;
    const hostPeakDelta = hasIdleHost ? Math.max(0, host.peak - idlePeak) : host.peak;
    const hostCues = hasIdleHost
      ? Math.max(0, host.activeTriggers - idleTriggers)
      : Math.max(host.activeTriggers, cueExcess, 1);
    if (hostPeakDelta >= HOST_AUDIO_SILENCE_PEAK && hostCues > 0) {
      return {
        audioCueCount: hostCues,
        audioPeakDelta: Number(hostPeakDelta.toFixed(6)),
        matchedTicks: hostMatchedTicks,
        hostAudioVerified: true,
        hostAudioPeak: host.peak,
        hostAudioMaxRms: host.maxRms,
        hostAudioActiveTriggers: host.activeTriggers,
      };
    }
  }
  const minMatchedTicks = terminalActionObserved ? 1 : 2;
  if (!actionObserved || matchedTicks < minMatchedTicks || cueExcess <= 0 || peakExcess <= 0) return;
  const verdict = assessHostAudio({ audioCueCount: cueExcess, audioPeakDelta: peakExcess }, host);
  return {
    audioCueCount: cueExcess,
    audioPeakDelta: peakExcess,
    matchedTicks,
    ...(verdict.hostAudioVerified !== undefined ? { hostAudioVerified: verdict.hostAudioVerified } : {}),
    ...(verdict.discrepancy ? { hostAudioDiscrepancy: verdict.discrepancy } : {}),
    ...(hostMeasured && host ? {
      hostAudioPeak: host.peak,
      hostAudioMaxRms: host.maxRms,
      hostAudioActiveTriggers: host.activeTriggers,
    } : {}),
  };
}

/** Real output measured by the host's own AnalyserNode taps (never by game-reported metrics). */
export interface HostAudioObservation {
  /** AudioContexts the page created (or first connected to its destination). */
  contextsCreated: number;
  contextStates: string[];
  /** Node→destination connections tapped by the host analyser. */
  destinationConnections: number;
  /** Analyser reads taken while a context was running. */
  runningSamples: number;
  /** Seconds of audio-graph render time observed across running samples. */
  renderedSeconds: number;
  /** Max absolute waveform amplitude seen by the host analyser (0..1+). */
  peak: number;
  meanRms: number;
  maxRms: number;
  /** Silent→audible (peak >= 0.01) transitions, i.e. distinct audible cues heard by the host. */
  activeTriggers: number;
}

export const HOST_AUDIO_SILENCE_PEAK = 0.0005;
const HOST_AUDIO_MIN_RUNNING_SAMPLES = 4;
const HOST_AUDIO_MIN_RENDERED_SECONDS = 0.1;

/**
 * Installed with `addInitScript` before any game script runs. Transparently wraps the
 * AudioContext constructors and `AudioNode.prototype.connect`; every connection to a
 * context's destination is also fanned into a host-owned AnalyserNode (an automatic-pull
 * node, so the game's audible graph and timing stay untouched). Measures true RMS/peak
 * and audible trigger count, exposed read-only at `window.__PRESSMAKE_HOST_AUDIO_PROBE__`.
 */
export const IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN = String.raw`(() => {
  try {
    const w = window;
    if (w.__PRESSMAKE_HOST_AUDIO_PROBE__) return;
    const NodeCtor = w.AudioNode;
    const AnalyserCtor = w.AnalyserNode;
    const BaseCtor = w.BaseAudioContext || w.AudioContext || w.webkitAudioContext;
    if (!NodeCtor || !AnalyserCtor || !BaseCtor || typeof NodeCtor.prototype.connect !== "function") return;
    const origConnect = NodeCtor.prototype.connect;
    const origDisconnect = NodeCtor.prototype.disconnect;
    const origCreateAnalyser = BaseCtor.prototype.createAnalyser;
    const origRead = AnalyserCtor.prototype.getFloatTimeDomainData;
    const setIntervalRef = w.setInterval.bind(w);
    const records = [];
    let closedRenderedSeconds = 0;
    const tracked = new WeakMap();
    const stats = { contextsCreated: 0, destinationConnections: 0, runningSamples: 0, peak: 0, sumRms: 0, maxRms: 0, activeTriggers: 0 };
    const track = (ctx) => {
      if (!ctx || typeof ctx !== "object") return null;
      if (typeof w.OfflineAudioContext === "function" && ctx instanceof w.OfflineAudioContext) return null;
      const known = tracked.get(ctx);
      if (known) return known;
      if (records.length >= 16) return null;
      try {
        const analyser = origCreateAnalyser.call(ctx);
        analyser.fftSize = 2048;
        let peakAnalyser = null;
        let peakBuf = null;
        try {
          const wide = origCreateAnalyser.call(ctx);
          wide.fftSize = 32768;
          peakAnalyser = wide;
          peakBuf = new Float32Array(wide.fftSize);
        } catch {}
        const rec = { ctx, analyser, buf: new Float32Array(analyser.fftSize), peakAnalyser, peakBuf, firstTime: null, lastTime: null, audible: false };
        tracked.set(ctx, rec);
        records.push(rec);
        stats.contextsCreated++;
        return rec;
      } catch { return null; }
    };
    const wrapCtor = (Ctor) => new Proxy(Ctor, {
      construct(target, args, newTarget) {
        const ctx = Reflect.construct(target, args, newTarget);
        track(ctx);
        return ctx;
      },
    });
    const OrigAC = w.AudioContext;
    const OrigWebkitAC = w.webkitAudioContext;
    if (typeof OrigAC === "function") w.AudioContext = wrapCtor(OrigAC);
    if (typeof OrigWebkitAC === "function") {
      w.webkitAudioContext = OrigWebkitAC === OrigAC ? w.AudioContext : wrapCtor(OrigWebkitAC);
    }
    NodeCtor.prototype.connect = function (destination, output) {
      const result = origConnect.apply(this, arguments);
      try {
        const ctx = this && this.context;
        if (destination && ctx && destination === ctx.destination) {
          const rec = track(ctx);
          if (rec && this !== rec.analyser && this !== rec.peakAnalyser) {
            const outIdx = typeof output === "number" ? output : 0;
            origConnect.call(this, rec.analyser, outIdx);
            if (rec.peakAnalyser) {
              try { origConnect.call(this, rec.peakAnalyser, outIdx); } catch {}
            }
            stats.destinationConnections++;
          }
        }
      } catch {}
      return result;
    };
    NodeCtor.prototype.disconnect = function (destination, output) {
      const result = origDisconnect.apply(this, arguments);
      try {
        const ctx = this.context;
        const rec = tracked.get(ctx);
        if (rec && destination === ctx.destination) {
          if (typeof output === "number") {
            origDisconnect.call(this, rec.analyser, output);
            if (rec.peakAnalyser) { try { origDisconnect.call(this, rec.peakAnalyser, output); } catch {} }
          } else {
            origDisconnect.call(this, rec.analyser);
            if (rec.peakAnalyser) { try { origDisconnect.call(this, rec.peakAnalyser); } catch {} }
          }
        }
      } catch {}
      return result;
    };
    const duration = (rec) => rec.firstTime !== null && rec.lastTime !== null
      ? Math.max(0, rec.lastTime - rec.firstTime) : 0;
    const sample = () => {
      for (let index = records.length - 1; index >= 0; index--) {
        const rec = records[index];
        try {
          if (rec.ctx.state === "closed") {
            closedRenderedSeconds += duration(rec);
            records.splice(index, 1);
            continue;
          }
          if (rec.ctx.state !== "running") continue;
          const t = rec.ctx.currentTime;
          if (rec.firstTime === null) rec.firstTime = t;
          rec.lastTime = t;
          origRead.call(rec.analyser, rec.buf);
          let windowPeak = 0;
          let sq = 0;
          for (let i = 0; i < rec.buf.length; i++) {
            const v = rec.buf[i];
            const a = v < 0 ? -v : v;
            if (a > windowPeak) windowPeak = a;
            sq += v * v;
          }
          let peak = windowPeak;
          if (rec.peakAnalyser && rec.peakBuf) {
            try {
              origRead.call(rec.peakAnalyser, rec.peakBuf);
              for (let i = 0; i < rec.peakBuf.length; i++) {
                const v = rec.peakBuf[i];
                const a = v < 0 ? -v : v;
                if (a > peak) peak = a;
              }
            } catch {}
          }
          if (!Number.isFinite(peak) || !Number.isFinite(sq)) continue;
          const rms = Math.sqrt(sq / rec.buf.length);
          stats.runningSamples++;
          if (peak > stats.peak) stats.peak = peak;
          stats.sumRms += rms;
          if (rms > stats.maxRms) stats.maxRms = rms;
          const audible = windowPeak >= 0.005;
          if ((audible && !rec.audible) || (peak >= 0.005 && stats.activeTriggers === 0)) stats.activeTriggers++;
          rec.audible = audible;
        } catch {}
      }
    };
    setIntervalRef(sample, 25);
    const read = () => {
      sample();
      let renderedSeconds = closedRenderedSeconds;
      for (const rec of records) renderedSeconds += duration(rec);
      return {
        contextsCreated: stats.contextsCreated,
        contextStates: records.map((rec) => { try { return String(rec.ctx.state); } catch { return "unknown"; } }),
        destinationConnections: stats.destinationConnections,
        runningSamples: stats.runningSamples,
        renderedSeconds: Number(renderedSeconds.toFixed(4)),
        peak: Number(stats.peak.toFixed(6)),
        meanRms: stats.runningSamples ? Number((stats.sumRms / stats.runningSamples).toFixed(6)) : 0,
        maxRms: Number(stats.maxRms.toFixed(6)),
        activeTriggers: stats.activeTriggers,
      };
    };
    Object.defineProperty(w, "__PRESSMAKE_HOST_AUDIO_PROBE__", {
      value: Object.freeze({ read }), writable: false, configurable: false, enumerable: false,
    });
  } catch {}
})()`;

/** Reads the host probe; absent probes (Electron, older runners) return `undefined`. */
export const IN_PAGE_READ_HOST_AUDIO_PROBE_FN = "(() => { try { return window.__PRESSMAKE_HOST_AUDIO_PROBE__?.read?.() ?? null; } catch { return null; } })()";

export function parseHostAudioObservation(raw: unknown): HostAudioObservation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, max = Number.MAX_SAFE_INTEGER) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : undefined;
  const contextsCreated = num(r.contextsCreated), runningSamples = num(r.runningSamples), peak = num(r.peak, 16);
  if (contextsCreated === undefined || runningSamples === undefined || peak === undefined) return undefined;
  return {
    contextsCreated: Math.floor(contextsCreated),
    contextStates: Array.isArray(r.contextStates) ? r.contextStates.filter((s): s is string => typeof s === "string").slice(0, 16) : [],
    destinationConnections: Math.floor(num(r.destinationConnections) ?? 0),
    runningSamples: Math.floor(runningSamples),
    renderedSeconds: num(r.renderedSeconds) ?? 0,
    peak,
    meanRms: num(r.meanRms, 16) ?? 0,
    maxRms: num(r.maxRms, 16) ?? 0,
    activeTriggers: Math.floor(num(r.activeTriggers) ?? 0),
  };
}

export interface HostAudioVerdict {
  /** true = host heard real waveform; false = host proved a rendered graph stayed silent; undefined = not measurable. */
  hostAudioVerified?: boolean;
  /** Present only when the game claims audible feedback the host proved silent. */
  discrepancy?: string;
}

/**
 * Anti-self-attestation: game-reported audio metrics are only trusted when the host's own
 * analyser saw a waveform. Pages without an AudioContext (silent unit fixtures) or whose
 * graph never rendered stay unjudged instead of failing.
 */
export function assessHostAudio(
  claim: { audioCueCount?: number | undefined; audioPeakDelta?: number | undefined },
  host: HostAudioObservation | undefined,
): HostAudioVerdict {
  if (!host || host.contextsCreated === 0) return {};
  if (host.runningSamples < HOST_AUDIO_MIN_RUNNING_SAMPLES || host.renderedSeconds < HOST_AUDIO_MIN_RENDERED_SECONDS) return {};
  if (host.peak >= HOST_AUDIO_SILENCE_PEAK) return { hostAudioVerified: true };
  const cues = claim.audioCueCount ?? 0, peakDelta = claim.audioPeakDelta ?? 0;
  if (cues > 0 && peakDelta > 0.05) {
    return {
      hostAudioVerified: false,
      discrepancy: `game reported ${cues} cue(s) with peak change ${Number(peakDelta.toFixed(4))}, ` +
        `but the host AnalyserNode measured a silent output (peak=${host.peak} < ${HOST_AUDIO_SILENCE_PEAK} over ` +
        `${host.runningSamples} running samples, ${host.contextsCreated} AudioContext(s))`,
    };
  }
  return { hostAudioVerified: false };
}
