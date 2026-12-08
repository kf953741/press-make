---
name: playable-ad-9x16
description: "9:16 vertical mobile playable-ad craft: instant 3-second hook, one-thumb drag steering, bold numeric gates/affordances, and lightweight offline HTML hygiene."
---

# 9:16 Portrait & Playable Ad Craft

## Instant First-3-Second Hook
- Design for `390x844` (`9:16`) portrait screens first: keep core action in the upper 70% sightline and place one-thumb drag / tap zones comfortably in the lower 28% thumb arc.
- Use bold, instantly legible visual affordances (`+5`, `x2`, `-3`, glowing lane gates, bright target markers) readable without reading paragraphs of tutorial text.
- Deliver a mini emotional payoff within 5-10 seconds (squad multiplication, combo surge, or boss clash) and a snappy restart/CTA flow.

## Offline Playable Bundle Hygiene
- Keep total bundled output lean (target `<= 2 MiB` gzipped for strict ad networks, `<= 5 MiB` maximum). Use compact sprites and procedural WebAudio/WAV synth via `pressmake_audio` (`action: "procedural"`). On the legacy surface use `pressmake_generate_audio` for the same WAV synthesis.
- Never load external CDNs, remote fonts, or third-party scripts; all assets must resolve cleanly from relative `./assets/` paths so single-file offline HTML export works identically under `file://` and MRAID containers.
- Clear active pointer/drag state cleanly on `pointercancel`, `pointerup`, `blur`, and restart so mobile touch gestures never stick.
