---
name: game-playtest-qa
description: In-turn functional Playtest & Deliverable Quality Gate verification methodology using pressmake_playtest_candidate, multi-frame inspection, and anti-graybox checks.
---

# Game Playtest & Deliverable Quality QA Standards

## 1. Dual-Tier Verification Loop
1. After implementing gameplay, UI, or art changes, call `pressmake_playtest_candidate` (and for Godot 4 projects, run `godot_run_headless` first). Do NOT launch a separate external Playwright browser.
2. Verify BOTH functional `gameplay_verified` AND Deliverable Quality criteria across up to 4 returned screenshots (`1280x720` desktop + `390x844` mobile):
   - **Visual Richness & Motion**: Distinct sky/ground hierarchy, rich palette contrast (not flat graybox), clear hero silhouette, and visible motion between playing and action frames.
   - **Real Backend Honesty**: Hardware GPU backend active where supported; never spoof hardware rendering when degraded.
   - **Animated Actor & Grounded Contact**: Active articulated bones (`animatedBoneDelta > 0`) and minimal foot-to-board slip (`footSlipMeters <= 0.14`).
   - **Persistent Surface & Contact Feedback**: World-space trails (`surfaceTrailPoints > 0`) and `ContactBus` events fire during carving/landings.
   - **Audio & Live Tuning Sensitivity**: Audio mixer reacts to speed/contacts and feel sliders (`turnGrip`, `carveSpeed`) measurably alter gameplay dynamics.
3. Limit critique/repair loops to 1–2 focused passes targeting the top 1–3 highest-impact defects.

## 2. Authoritative `window.__PRESSMAKE__` Contract & Non-Negotiable Invariants
- **Strict `phase` Enum**: `getSnapshot().phase` MUST strictly be one of `"menu" | "playing" | "paused" | "victory" | "gameover"`.
- **Strict Movement Telemetry**: `getSnapshot().metrics` MUST include finite numeric `playerX` and `playerY` (mapped from horizontal XZ plane in 3D games) plus quality telemetry metrics (`renderer`, `activeBoneCount`, `animatedBoneDelta`, `footSlipMeters`, `surfaceTrailPoints`, `contactEventsCount`, `audioActiveCues`).
- **Zero Console/Page Errors**: Zero uncaught exceptions, zero WebGL/WebGPU shader errors, zero 404s, zero external network requests.
- **Real Input Differential & Clean Restart**: Holding movement/boost inputs must diverge measurably from an identical cold-start idle run at the same tick and seed, and `restart()` must reset state cleanly with zero leaked velocity or timers.
- **Zero Horizontal Overflow**: `scrollWidth <= clientWidth` across both desktop (`1280x720`) and mobile (`390x844`).
