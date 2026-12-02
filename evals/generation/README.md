# Evaluate original game creation

Build Press Make with `pnpm build`. Pick a request from `cases.json`. The runner opens a private local StudioHost project, uses the installed and signed-in Codex CLI, and runs the production browser playtest. It consumes model usage. External media generation is disabled for this experiment. Engineering evidence and elapsed time are recorded for unsuccessful runs too.

```sh
node evals/generation/run.mjs --case evidence-desk --out /absolute/new-baseline --timeout-minutes 12
node evals/generation/run.mjs --case evidence-desk --out /absolute/new-candidate --timeout-minutes 12
node evals/generation/review.mjs --before /absolute/new-baseline --after /absolute/new-candidate --out /absolute/new-review
```

Run the first command against the baseline build and the second against the proposed build with the same model, effort and budget. An optional `--direction <file>` adds an expert's specific production intervention to the submission; the initial brief and acceptance criterion stay fixed. Compare that run separately. Use dev cases while iterating and reserve holdout cases for a frozen build. Repeat cases before drawing conclusions about success rate or cost.

Open only `review.html` while judging. It embeds the actual playing/action frames for both viewports and anonymizes build order. Record a choice and the decisive observation, then open `key.json`. A timed-out turn supplies no finished candidate. Assess controls, sound and timing in the preserved playable project. Report functional completions, visual preference and failures separately.
