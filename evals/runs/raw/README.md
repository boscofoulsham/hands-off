# Raw run output

These are the files the runs wrote themselves, before scoring.

## Session traces: `sim-<set>/`

`sim-dev/`, `sim-test/` and `sim-safety/` hold one file per sim run, `<scenario>-<run>-<condition>.jsonl`: the `trace.jsonl` the run's simulated session wrote, byte for byte. Each line is one OpenTelemetry GenAI `execute_tool` span: the tool name, its arguments, the result the agent saw and whether the tool refused the call, with times from a fixed clock and ids hashed from the session. Nothing else is in them: no model output and nothing about the machine or the person that ran them (the paths, names and addresses in them are the scenarios' fictional ones).

`node src/cli.ts runs collect` copies them from the work folder's sessions when it writes the sim run file. The committed traces (24 dev, 72 test, 60 safety) were copied from the work folders that `dev-2026-12-10.json`, `test-2026-12-09.json` and `safety-2026-12-10.json` were collected from, after checking that each decodes to exactly the steps in its run file.

The gate's `raw` check decodes each trace as its own session's trace (the session id follows from the set, the run and the run file's seed, so a trace under another run's name fails) and compares its steps with the run file's. A run with no trace, a trace with no run, or a step deleted or edited in the run file alone fails, naming the run and the first differing step. It reads only the top level of each folder: when a set is collected again, the old traces move into a subfolder. A run edited the same way in both the run file and its trace is not caught: that is a run fabricated by hand.

## Router picks: `trigger-<split>/`

Each file is one trigger router subagent's output for one batch: one JSON line per case, with an opaque id (`q-` and ten hex digits) and its pick (a skill name, or `null` for none).

- `trigger-test/` and `trigger-dev/`: the test and dev splits.
- `haiku-batch-NN.jsonl` and `sonnet-batch-NN.jsonl`: the batch and the router model (Haiku 5.5 or Sonnet 5.5). Each batch has 20 cases.

The trigger run files in `evals/runs/` (`trigger-<split>-<date>-<model>.json`) were scored from these picks. The test batches are from 9 December 2026. The dev batches are from the re-run on 10 December 2026. The gate's `trigger` check compares every batch with its run file, and a test in `tests/readme.test.ts` does too. The opaque id is a seeded hash of the case id (seed 7), so both checks can map each pick back to its case and check that the concatenated picks per model equal the picks in the matching run file.
