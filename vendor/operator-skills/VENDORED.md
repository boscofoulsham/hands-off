# Vendored: operator-skills

| | |
|---|---|
| What | the `src/` folder of operator-skills, plus its `LICENSE` |
| Licence | MIT |
| Author | Bosco Foulsham |
| Source | https://github.com/boscofoulsham/operator-skills |
| Tag | v1.1.0 |
| Commit | 3f66e82388e70abf6256c41d881d6bc44c2f6e07 |

## Why it is vendored and not pinned

hands-off could list operator-skills as an npm git dependency, but that puts the code under `node_modules`, and Node refuses to type-strip `.ts` files there. The CLI is TypeScript, so it could not run from a dependency. A vendored copy runs with no build step, and the quick start needs no network.

## It is unmodified

`SHA256SUMS` holds the sha256 of every file under `src/`, with paths relative to this folder. `tests/vendor.test.ts` recomputes the hashes and fails, naming each file, if one is changed, missing or extra. Never edit anything under `src/`. A fix belongs upstream: change operator-skills, tag a release, then update this copy.

`package.json` is upstream's file at the same tag, copied unmodified because the vendored CLI reads its version from `../package.json`. It is not used to install anything.

## What hands-off uses

- skillcheck lint and scan (`src/lint`, `src/scan`, `src/skill`, `src/cli.ts`), run over `skills/` in CI with warnings failing.
- The trigger harness and the outcome harness in packet mode (`src/evals/trigger`, `src/evals/outcome`), where the model's work is done by subagents and the harness only prepares prompts, blinds outputs and scores.
- Freshness checks (`src/evals/freshness.ts`), input hashing (`src/evals/inputs.ts`) and skill hashing (`src/evals/skillhash.ts`), which make stale or incomplete runs fail.
- Contamination token extraction (`src/evals/contamination.ts`), used by `tests/contamination.test.ts`.
- Stats (`src/evals/outcome/stats.ts`): the seeded bootstrap and claim levels.

The vendored code also has an API mode that calls the Anthropic API (`src/evals/anthropic.ts`). It is part of the unmodified copy. hands-off never calls it and makes no paid API calls.

## How to update

1. Check out the new operator-skills tag.
2. Replace `src/` here with its `src/`, and copy its `LICENSE`.
3. From this folder, regenerate the sums: `find src -type f | sort | xargs sha256sum > SHA256SUMS`.
4. Update the tag and commit in this file.
5. Run `npm run check` and re-run any eval run files the change makes stale.
