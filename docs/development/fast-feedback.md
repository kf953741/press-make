# Fast local feedback before full validation

This is the PressMake engineering loop, not the game-generation speed setting. Keep CI, packaging, installed-app smoke tests and shared-runtime checks intact.

## Before an edit: decide what evidence will prove the fix

Record the code base, affected package, a repro action and expected result. For a browser failure, record the exact saved artifact/simulation seed, viewport, controls, failure state, success state, restart, and screenshot if useful. Keep one owner per source area and one separate review/merge lane. Never share a writable worktree between independent agents.

## After an edit: get a first signal

```sh
node scripts/dev-check.mjs --base HEAD --plan
node scripts/dev-check.mjs --base HEAD --apply
```

Use `--base HEAD` for current uncommitted changes, or the agreed base commit for the whole feature. The planner reads committed, staged, unstaged and untracked paths. It returns `none`, `focused` or `full`. Start from an installed/built checkout for targeted tests that import workspace build outputs. A focused pass is a local first check, not an approval to merge. Only exact known standalone tools and the isolated Cloudflare adapter/select test were allowlisted initially; unknown, shared and structural changes go to `full`. Running full local checks requires the explicit `--apply --allow-full` flag and does not replace installer CI.

## Replay a frozen browser artifact

After building the repository toolchain:

```sh
node scripts/replay-receipt.mjs --receipt /absolute/closed-attempt/report.json
node scripts/replay-receipt.mjs --receipt /absolute/closed-attempt/report.json --run --out /absolute/existing-parent/new-replay-dir
```

The first command verifies the archive's binding without running a browser. The second verifies a committed gameplay receipt against the closed project ledger and file hashes, stages a read-only source copy of the artifact for the browser and writes fresh replay evidence only outside the archive. Default project path is the receipt's sibling `game` directory. Use `--project` for a separately archived location; use `--revision` only when needed to disambiguate a retained commit. A suite mismatch or open ledger is a guardrail, not a pass.

This goes directly to a known gameplay action without regenerating the game. It is useful for playback, browser QA and evidence-collection changes. A rendering/game runtime fix still needs the same original game sources **rebuilt with the candidate runtime**, then the original and candidate artifacts exercised under the same input; replaying the old digest alone cannot prove that the new code worked.

## Report useful numbers

Measure code-ready to first actionable feedback, code-ready to full acceptance, and accepted changes per day separately. Log warm versus cold and avoid concurrent compiler load during a performance measurement. Record human acceptance, regression escape and rollback as separate outcomes. A targeted suite may be faster because it intentionally excludes broad release checks; never label those two lanes equivalent coverage.
