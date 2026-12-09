---
name: racing-audio
description: Racing and F1 audio architecture for @pressmake/three-runtime/audio-bridge with pre-unlock byte preload, critical start-light rhythm waits, active-window loudness and engine ducking, seamless RPM engine loops, independent tire/wind buses, and truthful provider fallback.
triggers: [racing audio, f1 audio, motorsport audio, engine audio, engine loop, engine sound, rpm audio, tire screech, wind noise, drs audio, gear shift audio, start lights audio, 赛车音频, 赛车音效, 引擎声, 引擎音轨, 换挡音效, 起步红灯音效]
---

# three-3d-creator reference — Racing & F1 audio

Use for motorsport/driving games that combine looping RPM engine audio, tire/wind telemetry beds, timing-critical start lights, high-crest mechanical SFX (DRS, gear shifts), and optional BGM.

## A. Pre-unlock byte preload & critical start cues
- Construct `createThreeAudioBridge` from `@pressmake/three-runtime` (or `@pressmake/three-runtime/audio-bridge`) at scene init with `preloadBytes: true` (default in browsers) and `maxPreloadConcurrency: 4`.
- Same-origin audio bytes fetch **before** the first gesture without creating an `AudioContext` early. On the first trusted gesture (`onAudioUnlock`), `audio.unlock(audioCtx)` resumes and immediately decodes pre-cached bytes with zero duplicate network round-trips.
- Mark countdown/start/finish cues in `criticalSfxCues` (e.g. `["start_light", "lights_out", "finish"]`) and await `audio.whenReady(["start_light", "lights_out"], { timeoutMs: 250 })` before starting the start-light sequence.
- If a critical cue is still decoding when triggered, the bridge holds it within `criticalWaitWindowMs` (default `120 ms`), plays the real decoded asset if it lands in time, or falls back to a **type-matched** racing tone (`countdown_beep`, `lights_out`, `gear_shift`, `drs`, `kerb`, `finish`) and reports `asset_not_loaded`—never combat `"hit"`.

## B. Active-window loudness, true-peak guard & engine-bus ducking
- `loudnessBalancing: true` (default) analyzes each decoded `AudioBuffer` once using **active-window RMS (dBFS)** and cubic-interpolated true peak (explicitly active-window RMS dBFS, not BS.1770 LUFS).
- Mechanical racing cues (such as DRS at ~`-29.8 dB` or gear shifts at ~`-24.1 dB`) often have sharp transient peaks already near `0 dBFS`. Never push peaks past `0 dBFS`: the bridge caps positive gain at role true-peak headroom (`-1.5 dBFS`) plus a fast master limiter, and automatically ducks the continuous engine bus so high-crest cues remain crisp over full-throttle engine roar.
- Assign explicit roles via `cueRoles` when cue IDs are non-standard: `"sfx_ui"` (start lights), `"sfx_telemetry"` (DRS/shift/ERS), `"sfx_impact"` (kerb/collision), `"sfx_celebration"` (lap/finish), `"bgm"`.

## C. Loopable RPM engine layers, seamless crossfade & surface buses
- Provide recorded/generated engine loops in `engineLayers` with `referenceRpm`, optional `minRpm`/`maxRpm` bands for multi-layer crossfading, clamped `[minPlaybackRate, maxPlaybackRate]` (`0.55..1.85`), and `loopCrossfadeSec: 0.04` (equal-power overlap-add removes MP3 padding and loop-boundary pops).
- Keep BGM (`bgmGain`), engine (`engineGain`), tire scrub (`tireGain`), and wind/aero (`windGain`) on independent buses so BGM and engine never steal each other's source.
- Drive continuous telemetry inside `onFixedStep` via `audio.updateEngine(...)`. When no engine asset is decoded yet (or offline), a lightweight harmonic fallback engine runs and hands off seamlessly once assets decode.

```ts
import { createOriginalThreeGame, createThreeAudioBridge } from "@pressmake/three-runtime";

const audio = createThreeAudioBridge({
  bgmUrl: "assets/audio/bgm-race.mp3",
  bgmVolume: 0.24,
  engineVolume: 0.44,
  tireVolume: 0.28,
  windVolume: 0.22,
  preloadBytes: true,
  maxPreloadConcurrency: 4,
  criticalSfxCues: ["start_light", "lights_out", "finish"],
  criticalWaitWindowMs: 120,
  sfxUrls: {
    start_light: "assets/audio/sfx-start-light.mp3",
    lights_out: "assets/audio/sfx-lights-out.mp3",
    gear_shift: "assets/audio/sfx-gear-shift.mp3",
    drs: "assets/audio/sfx-drs.mp3",
    kerb: "assets/audio/sfx-kerb.mp3",
    finish: "assets/audio/sfx-finish.mp3",
  },
  cueRoles: {
    start_light: "sfx_ui",
    lights_out: "sfx_ui",
    gear_shift: "sfx_telemetry",
    drs: "sfx_telemetry",
    kerb: "sfx_impact",
    finish: "sfx_celebration",
  },
  engineLayers: [
    { id: "low", url: "assets/audio/engine-low.mp3", referenceRpm: 4800, minRpm: 1200, maxRpm: 8200, loopCrossfadeSec: 0.04 },
    { id: "high", url: "assets/audio/engine-high.mp3", referenceRpm: 11200, minRpm: 6800, maxRpm: 15500, loopCrossfadeSec: 0.04 },
  ],
  autoUnlockOnGesture: false,
});

const game = createOriginalThreeGame({
  container,
  title: "Grand Prix",
  onAudioUnlock(audioCtx) {
    void audio.unlock(audioCtx);
  },
  audioTelemetry: () => audio.getAudioTelemetry(),
  onReset() {
    audio.reset(); // stops engine/voices & pending critical cues, keeps decoded cache & mute state
  },
  onFixedStep(ctx, dt) {
    audio.updateEngine({
      rpm: car.rpm,
      throttle: car.throttle,
      gear: car.gear,
      speedNormalized: car.speed / car.maxSpeed,
      tireSlip: car.lateralSlip,
      grounded: car.grounded,
      drsActive: car.drsOpen,
    });
    void ctx; void dt;
  },
});
// On unmount: audio.dispose(); game.dispose();
```

## D. Provider truthfulness & fallback etiquette
- Keep user-selected external music models first; never silently mask ElevenLabs Music failures (`subscription_required`, `feature_not_available`, `insufficient_credits`, `quota_exceeded`, unknown HTTP 402) as Music success.
- If the user explicitly consents to a looping ElevenLabs SFX bed (`/v1/sound-generation` + `eleven_text_to_sound_v3` + `loop: true`), label it clearly as **「连续氛围声」** alongside the original failure diagnosis; persisted `builtin-preview` tracks always require explicit Workbench/user authorization.
- Verify `audio.getAudioProvenanceSnapshot()` reports `hasActualAsset`, per-cue `source`, `assetSha256`, and loudness metadata, and confirm `setMuted(true)` immediately silences master/engine/BGM/SFX and survives `reset()`.
