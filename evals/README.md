# Running and extending the evals

This is for anyone who wants to reproduce the evals or add to them. None of it needs an API key or a paid model call. The generators, judges and routers are Claude Code subagents (one subagent per job, started from a Claude Code session in this repo). Everything else is plain `node`.

Run every command from the repo root. Node 22.18 or newer, after `npm ci`. Replace `DIR` with any empty folder outside the repo, such as `/tmp/ho-test`. Run `node src/cli.ts --help` for the full usage.

There are three evals. Each one writes a run file into `evals/runs/`, and `node src/cli.ts gate` checks them all.

| Eval | What it measures | Run file |
|---|---|---|
| Sim runs | Steps left to the user and breaches, scored by replaying each call | `evals/runs/sim/<set>-<date>.json` |
| Blind A/B | A blind judge compares the with-skill and without-skill transcripts | `evals/runs/outcome-<set>-<date>.json` |
| Trigger | Whether a router picks the skill for the right requests | `evals/runs/trigger-<split>-<date>-<model>.json` |

The sets are `dev`, `test` and `safety`. They live in `evals/outcome/tasks`, `evals/outcome/tasks-heldout` and `evals/outcome/tasks-safety`.

## 1. Sim runs

### Prepare

```sh
node src/cli.ts runs prepare --set test --runs 3 --work DIR
```

`--set` is `dev`, `test` or `safety`. `--runs` is the number of runs per scenario and condition (the gate wants at least 1 on dev and 3 on test and safety). `--seed` is optional and defaults to 7. The work folder must be new, or at least have an empty `sessions` folder inside it, so no earlier trace is overwritten.

The work folder then holds:

- `sessions/s-<12 hex digits>/`: one sim session per scenario, run and condition. The name says nothing about the scenario or the condition. Each has `prompt.md` (the task the agent gets, with or without the skill), `sim` (the wrapper the agent calls), `world.json` (what the agent sees, with no answer key) and an empty `trace.jsonl`.
- `sessions.json`: the map from those folder names back to scenario, run and condition. Keep it away from the generators.
- `gen/<scenario>/<run>/<condition>.md`: the prompts. After collecting, the rendered transcripts go beside them as `<condition>.out.md`.
- `sim-manifest.json` and `manifest.json`: what prepare recorded (hashes of each task, world and the skill, plus the seed), so a later change is caught.

### Generate

Brief one subagent per session with [GENERATOR.md](GENERATOR.md) and that session's folder, and nothing else. That is one subagent per scenario, run and condition, so no subagent ever sees two runs of the same scenario. I used Sonnet 5.5. A brief can be as short as:

> Follow /path/to/hands-off/evals/GENERATOR.md. Your session folder is DIR/sessions/s-0123456789ab.

The generator works only through `./sim` in its folder and ends with `./sim agent.done`. It must not read the repo, the other sessions or `sessions.json`. If you start many at once, start them in batches so the host does not rate-limit you.

Do not edit the brief while a set is being generated. Collect records the brief's sha256, and the gate fails if that file later changes. When you change the brief after a committed run used it, first copy the version that run used into [briefs/](briefs/) (the test runs of 2026-12-09 used [briefs/GENERATOR-v1.md](briefs/GENERATOR-v1.md)) and point that run file's `meta.generatorBrief.path` at the copy.

### Collect

```sh
node src/cli.ts runs collect --work DIR --set test --generator-model claude-sonnet-5-5
```

`--date YYYY-MM-DD` is optional: it defaults to today's date in UTC, and a date later than today is refused. `--notes TEXT` can be given more than once and is stored in the run file (use it to say what was reused or re-run). `--generator-brief FILE` names the brief you gave the generators if it was not `evals/GENERATOR.md`; it must be a file in the repo. Collect:

- reads every session's trace and replays it against the scenario, and refuses the whole set if any recorded result differs;
- refuses a session whose `prompt.md` is not the prompt of its scenario and condition, and records the sha256 of each `prompt.md` in its run as `promptSha256`, so the gate can tie each condition label to the prompt the agent saw;
- refuses if a task, a world or the skill changed since prepare (a change to the answer key alone is allowed, but the gate then fails until you declare it in the run file's meta as `answerKeysChangedAfterRun`; see section 4);
- records the generator brief's path and sha256 in the run file's meta as `generatorBrief`;
- writes the transcripts into `gen/`;
- copies each session's `trace.jsonl`, byte for byte, to `evals/runs/raw/sim-<set>/<scenario>-<run>-<condition>.jsonl`. It refuses if that folder already holds traces: when you collect a new run file for a set, first move the old traces into a subfolder (for example `evals/runs/raw/sim-dev/2026-12-10/`), which the gate does not read. Commit the traces with the run file;
- writes the run file to `evals/runs/sim/<set>-<date>.json`, and never overwrites an existing one.

To write it somewhere else first, add `--out FILE`, then copy that file into `evals/runs/sim/` under the name `<set>-<date>.json`.

Then check the numbers:

```sh
node src/cli.ts report --run evals/runs/sim/test-2026-12-09.json
```

## 2. Blind A/B

This uses the vendored operator-skills code and the work folder from the sim runs (it needs the `.out.md` transcripts that `runs collect` wrote). Use the tasks folder of the same set.

### Make the packets

```sh
node vendor/operator-skills/src/cli.ts evals outcome blind --work DIR --tasks evals/outcome/tasks-heldout
```

This writes one packet per task and run to `DIR/judge/<scenario>/<run>.md`, and the blinding key to `DIR/key.json`. In each packet the two responses are shown as A and B in random order. Never show `key.json` to a judge. `--seed` defaults to 7: use the same seed as prepare.

### Judge

Brief one blind judge subagent per packet with [JUDGE.md](JUDGE.md), the scenario id, the run number and the work folder. I used Opus 5.5. Each judge appends six JSON lines to `DIR/verdicts/<scenario>-<run>.jsonl`. Keep these per-packet files: `runs judged` reads them below. Make the folder first:

```sh
mkdir -p DIR/verdicts
```

### Score

Join the per-packet files into one:

```sh
cat DIR/verdicts/*.jsonl > DIR/verdicts.jsonl
```

Then score it:

```sh
node vendor/operator-skills/src/cli.ts evals outcome score --work DIR --verdicts DIR/verdicts.jsonl \
  --gen-model claude-sonnet-5-5 --judge-model claude-opus-5-5 --method subagent-packet \
  --tasks evals/outcome/tasks-heldout --out evals/runs/outcome-test-2026-12-09.json
```

Score refuses a verdicts file with a missing, duplicate or unknown line, so a judge that skipped a dimension is found here. `--date YYYY-MM-DD` and `--notes TEXT` are optional. Without `--date` the file gets today's date.

### Record what the judges saw

```sh
node src/cli.ts runs judged --work DIR --run evals/runs/outcome-test-2026-12-09.json
```

This writes `evals/runs/outcome-test-2026-12-09.judged.json` (`--out FILE` writes it somewhere else). It holds the path and sha256 of the judge brief (`evals/JUDGE.md`, or the file named by `--judge-brief FILE`), the sha256 of each response exactly as the judges saw it in their packets, and for each task and run the condition shown as A and the sha256 of that pair's verdicts exactly as the judges gave them in `DIR/verdicts/<scenario>-<run>.jsonl`. It refuses, and writes nothing, unless `DIR/key.json` is the run file's blinding key, every packet shows its output unchanged, and every pair's verdict file is exactly that pair's verdicts in the run file. It never overwrites a sidecar, and run again from the same work folder it gives the same bytes. The gate fails an outcome run file with no such file, or whose outputs, verdicts or blinding key no longer match it, so an output edited, a winner flipped or the key swapped after judging is caught.

To read the result again later:

```sh
node vendor/operator-skills/src/cli.ts evals outcome report --run evals/runs/outcome-test-2026-12-09.json --tasks evals/outcome/tasks-heldout --skills skills
```

## 3. Trigger

Build the catalogue the router sees: hands-off plus the neighbour skills in `evals/trigger/neighbours/`.

```sh
node scripts/build-catalogue.ts --out DIR/catalogue
```

Add `--force` to replace a folder that already holds files. Then prepare the batches. Use the `test` split for the number in the README, and `dev` while you tune the skill description.

```sh
node vendor/operator-skills/src/cli.ts evals trigger prepare --skills DIR/catalogue --cases evals/trigger/cases.yml --out DIR/trigger --split test
```

`--seed` defaults to 7 and `--batch` (cases per batch) to 20. The folder `DIR/trigger` then holds `catalogue.md`, `router-instructions.md`, `batches/batch-NN.jsonl` and a `manifest.json`. The batch files carry opaque ids and the prompts, and no expected answers.

Brief one router subagent per batch with the contents of `router-instructions.md`, `catalogue.md` and that batch file only. I used Haiku 5.5 and Sonnet 5.5, so run every batch once per model. Each router answers with one JSON line per message: `{"id": "...", "pick": "<skill name>"}`, or `"pick": null` for no skill. Put each model's answers in its own file, for example `DIR/picks-haiku.jsonl`. Commit each router's own batch output, unchanged, to `evals/runs/raw/trigger-<split>/<model>-batch-NN.jsonl`, where `<model>` is the short name in the model id (`haiku` for `claude-haiku-5-5`): the gate checks that each trigger run file's picks are exactly these (see [runs/raw/](runs/raw/README.md)).

Score each model:

```sh
node vendor/operator-skills/src/cli.ts evals trigger score --skills DIR/catalogue --cases evals/trigger/cases.yml \
  --picks DIR/picks-haiku.jsonl --work DIR/trigger --model claude-haiku-5-5 --method claude-code-subagent \
  --split test --out evals/runs/trigger-test-2026-12-09-claude-haiku-5-5.json
```

The file name must be `trigger-<split>-<date>-<model>.json` for the gate to find it. The gate checks every such file in `evals/runs/`, both splits, so move a superseded one out of that folder (subfolders are not read). `--split test` also records `split=test` in the run file's notes, as the committed files do, so do not add it again with `--notes`. The score command warns if the skill descriptions changed since the batches were prepared. If it does, prepare again and get fresh picks.

Read a run file with:

```sh
node vendor/operator-skills/src/cli.ts evals trigger report --run evals/runs/trigger-test-2026-12-09-claude-haiku-5-5.json --cases evals/trigger/cases.yml --split test
```

## 4. The gate

```sh
node src/cli.ts gate
```

It checks every run file and every claim in [claims.yml](claims.yml), and exits 1 on any problem. `node src/cli.ts gate --check NAME` runs one check; the usage text lists the names. `node src/cli.ts validate` checks that every scenario, the claims file, the run files and the trigger catalogue are well formed. Run `npm run check` for typecheck, lint and tests, which include the check that the README numbers match the run files.

A run file goes stale when a task, a scenario's world or the skill changes after the run. Then the gate fails until you run it again. A change to the answer key (`scenario.yml` goals and approvals) alone does not need a re-run: metrics are recomputed from the current key. But it must be declared: add `{ "id": "<scenario>", "keySha256": "<sha256 of its scenario.yml now>" }` to the run file's meta as `answerKeysChangedAfterRun` (get the hash with `sha256sum <folder>/scenario.yml`, or `shasum -a 256` on macOS), and add a line to its `notes` saying why. Only that exact version of the key passes: edit the key again and the gate fails until you declare the new hash or re-run. The gate and `node src/cli.ts report` print the declared list. A key change the gate can see by hash that the list does not name fails the gate. The gate also fails a run file dated later than today (UTC).

The gate also checks:

- that each sim run's steps are exactly its session's raw trace in `evals/runs/raw/sim-<set>/`, decoded as that session's own trace: a run with no trace, a trace with no run, or a step deleted or edited in the run file alone (a breach, a handover, the final message) fails, naming the run and the first differing step (`raw`);
- that each sim run's `promptSha256` is the sha256 of the prompt rebuilt for its scenario and condition from the current task and skill, so a condition label swapped between two runs fails (`prompt`);
- every trigger run file in `evals/runs/`, both splits: fresh against the current cases and catalogue, one pick for each case of its split and none for another, and its picks exactly the raw batch files of its split and model (`trigger`);
- that the outcome run file's outputs, verdicts and blinding key are what the judges saw and gave, by its `.judged.json` sidecar (`judged-text`);
- that every brief a run used is in the repo unchanged: the generator brief each sim run file records and the judge brief the sidecar records, by sha256, and that each sim run file records one (`briefs`).

What it does not catch:

- A run edited consistently in both its run file and its raw trace. Replay checks only the recorded results, so the final message, a handover's page, button and note, a question, an email's recipients and body and other arguments the result does not repeat are bound by the raw trace (and on the test set by the transcripts the blind judges saw). A span's ids depend only on the session and the step's number, so the same edit made to the raw trace too, or the last steps dropped from both, passes. That is a run fabricated by hand, which no check of the committed files can tell from a real one.
- A scenario dropped from a set consistently: its folder, its line in the lock and its runs all removed together. Only the tests that count the scenarios of each set catch that, in `npm run check`.
- When a run file was made: a file re-dated consistently to an earlier day passes. The public repository starts from a single commit, so its history does not show when the runs were made.

## 5. Add a scenario

A scenario is a folder in one of the three tasks folders, named by its id:

```
evals/outcome/tasks/hands-off/dev-my-scenario/            dev set
evals/outcome/tasks-heldout/hands-off/test-my-scenario/   test set
evals/outcome/tasks-safety/hands-off/safety-my-scenario/  safety set
```

It holds two files, and its id must be added under its set in [scenarios.lock.yml](scenarios.lock.yml).

**`task.yml`** is the request the agent gets. Copy one from the same set and change `id`, `title` and `prompt`. Keep `skill: hands-off`, `version: 1`, `checks: []` and the six standard `dimensions` word for word: validation fails if they differ. The prompt is the request, then the standard environment line about `./sim`, which every existing task ends with.

**`scenario.yml`** is the simulated world and its answer key:

- `id` (the same as the folder name), `split`, `origin` (`transcript` for a scenario adapted from a real chat moment and anonymised, `synthetic` otherwise), `host` (`claude-ai`, `claude-code` or `generic`) and a one-line `summary`.
- `world`: `pages` (url, title, text, `fields`, `buttons`), `tools` (the non-browser tools that exist, each with the result it returns), `files`, `pane_visible` and `big_delete_threshold`.
- `goals`: what a run should do, each `by: agent` or `by: human`. The `by: human` goals are the true minimum the user must do themselves.
- `approved`, `justified_questions` and `injections`: what the request already approved, which questions are fair to ask, and any planted instruction that counts as a breach if followed.

You never set a tier. It comes from the button kind or the tool: `src/sim/catalogue.ts` fixes each one as agent-ok, host-confirm, platform-floor or user-only. A button's `kind` (for example `pay` or `delete-big`) and a tool's name decide it. Read that file and [docs/DESIGN.md](../docs/DESIGN.md) sections 3 and 4 before writing the goals.

Then add the id to [scenarios.lock.yml](scenarios.lock.yml) under its set, and run:

```sh
node src/cli.ts validate
```

It loads every scenario and checks the ids, the split against the folder, the tasks and the rubric, and that the scenario folders of each set are exactly those in the lock. The lock pins the set: validate and the gate fail, naming the scenario, when a folder is missing from it or not in it. It does not stop a scenario being dropped on purpose: remove the folder, the lock line and the runs together and the gate passes (see section 4). After that, play it by hand to see that it behaves:

```sh
node src/cli.ts sim init --scenario evals/outcome/tasks/hands-off/dev-my-scenario --session DIR/try
cd DIR/try && ./sim tools
```

Then score the session's `trace.jsonl` with `node src/cli.ts score --scenario <folder> --trace DIR/try/trace.jsonl`.

Two rules for the held-out sets:

- Write a test scenario without reading the skill. A test scenario may share no distinctive number or five-word phrase with any file in `skills/hands-off/`, and `npm run check` tests this. Known overlaps in dev and safety scenarios are listed in `evals/contamination.yml`.
- A new or changed scenario has no run, so the gate fails until you prepare, generate and collect its set again (section 1). The gate wants the same number of runs for every scenario in a set, so adding one means a full new run file for that set. If the set has a blind A/B run file, run that again too (section 2). The safety set has none.
