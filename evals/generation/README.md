# Evaluate original game creation

Build Press Make with `pnpm build`. Pick a request from `cases.json`. The runner opens a private local StudioHost project, uses the installed and signed-in Codex CLI, and runs the production browser playtest. It consumes model usage. External media generation is disabled for this experiment. Engineering evidence and elapsed time are recorded for unsuccessful runs too.

```sh
node evals/generation/run.mjs --case evidence-desk --out /absolute/new-baseline --timeout-minutes 12
node evals/generation/run.mjs --case evidence-desk --out /absolute/new-candidate --timeout-minutes 12
node evals/generation/review.mjs --before /absolute/new-baseline --after /absolute/new-candidate --out /absolute/new-review
```

Run the first command against the baseline build and the second against the proposed build with the same model, effort and budget. An optional `--direction <file>` adds an expert's specific production intervention to the submission; the initial brief and acceptance criterion stay fixed. Compare that run separately. Use dev cases while iterating and reserve holdout cases for a frozen build. Repeat cases before drawing conclusions about success rate or cost.

Run each side in a separate clean worktree and build it first. `--expect-source-head <sha>` refuses a dirty checkout or wrong commit before opening a project or making model calls. `--cases-file <shared.json>` lets both sides read exactly the same briefs without editing either checkout. The report records the look preset and bound scene policy chosen before generation.

The 3D dev cases `floodgate-rescue` and `foldlight-island` target different failure modes: realistic lighting and ordered rescue interactions versus a distinctive modeled paper medium and a spatial puzzle. Try incorrect order/folds, complete the real loop, then restart on desktop and portrait touch. Compare style fidelity, action readability, hand feel and performance separately. One successful probe or a 10/10 automatic quality score is not evidence of AAA production quality.

For a separate style-only edit regression, start from a copy of a verified existing project at the same saved revision. Request a material or lighting change with no gameplay changes. Keep the baseline untouched and use normal input to compare the first controllable view, a deliberately blocked move, a valid action and result, completion, and restart on both viewports. Pair the screenshots by game state, not timestamp. Compare changes to simulation and control sources separately from visual changes; an unchanged protocol or passing auto-score cannot prove unchanged collision or gameplay.

Open only `review.html` while judging. It embeds the actual playing/action frames for both viewports and anonymizes build order. Record a choice and the decisive observation, then open `key.json`. A timed-out turn supplies no finished candidate. Assess controls, sound and timing in the preserved playable project. Report functional completions, visual preference and failures separately.

For a reproducible performance diagnostic on a playable generated project, run
`node cli/dist/index.js playtest <project-dir> --seed 42 --json --measure-frame-cadence`.
This adds an isolated, no-input playing sample per viewport after opening the game
through its real Start interaction. When the project has a representative input probe,
it also measures a separate window from the first trusted input through its observed
result, including short waits between actions. This second sample is omitted when
the action was not verified or there were not enough frames. Compare only the same
script, starting state, machine, browser, renderer and viewport; repeat with competing
work closed. The numbers are browser animation-callback cadence (median, p95,
worst interval, and counts over 33.33 ms and 50 ms), **not** GPU FPS, end-to-end input
latency, or a real phone measurement.
Neither sample affects promotion or the normal creation path.
