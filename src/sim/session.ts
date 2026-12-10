// A sim session folder: world.json (the agent's world, no answer key), the `sim` wrapper the agent runs, and the
// trace. Every call replays the whole trace plus the new call against world.json, so state is never stored twice.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { toolList } from "./engine.ts";
import { decodeTrace, encodeSpan } from "./trace.ts";
import type { AgentWorld, Call } from "./types.ts";
import { loadScenario } from "./validate.ts";
import { agentWorld, agentWorldSchema, RAW_ARGS_KEY, replayWorld } from "./world.ts";

export class SessionError extends Error {}

const WORLD_FILE = "world.json";
const TRACE_FILE = "trace.jsonl";
const WRAPPER_FILE = "sim";

/** POSIX single-quoting: safe for any path, including ones holding quotes, spaces or `$`. */
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** Creates the session folder. Refuses a folder that already holds anything, so a run never inherits old state. */
export function initSession(o: { taskDir: string; sessionDir: string; repoRoot: string }): void {
  const sessionDir = resolve(o.sessionDir);
  if (existsSync(sessionDir) && readdirSync(sessionDir).length > 0) throw new SessionError(`${sessionDir}: session folder is not empty`);
  const world = agentWorld(loadScenario(o.taskDir));
  const cli = join(resolve(o.repoRoot), "src", "sim", "cli.ts");
  if (!existsSync(cli)) throw new SessionError(`${o.repoRoot}: no src/sim/cli.ts (is this the repo root?)`);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, WORLD_FILE), `${JSON.stringify(world, null, 2)}\n`);
  writeFileSync(join(sessionDir, TRACE_FILE), "");
  const wrapper = join(sessionDir, WRAPPER_FILE);
  writeFileSync(wrapper, `#!/bin/sh\nexec node ${shellQuote(cli)} call --session ${shellQuote(sessionDir)} "$@"\n`);
  chmodSync(wrapper, 0o755);
}

function readWorld(sessionDir: string): AgentWorld {
  const file = join(sessionDir, WORLD_FILE);
  if (!existsSync(file)) throw new SessionError(`${sessionDir}: no ${WORLD_FILE} (run sim init first)`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new SessionError(`${file}: not valid JSON`);
  }
  const r = agentWorldSchema.safeParse(raw);
  if (!r.success) throw new SessionError(`${file}: not a sim world (${r.error.issues[0]?.path.join(".") ?? ""}: ${r.error.issues[0]?.message ?? ""})`);
  return r.data;
}

/** The session id that seeds trace ids: stable for a folder, different across scenarios. */
const sessionIdOf = (world: AgentWorld, sessionDir: string): string => `${world.scenarioId}:${basename(sessionDir)}`;

/** Missing arguments mean {}. Text that is not one JSON object is kept raw so the replay reports the mistake. */
export function parseCallArgs(argsJson: string | undefined): Record<string, unknown> {
  if (argsJson === undefined) return {};
  try {
    const v: unknown = JSON.parse(argsJson);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // Falls through to the raw form below.
  }
  return { [RAW_ARGS_KEY]: argsJson };
}

/**
 * Runs one `./sim` call. `tools` prints the tool list and is not recorded. Every other call, including one with
 * broken arguments, is replayed after the trace so far, appended to the trace and printed.
 */
export function callInSession(sessionDir: string, tool: string, argsJson: string | undefined): { output: string; exitCode: number } {
  const dir = resolve(sessionDir);
  const world = readWorld(dir);
  if (tool === "tools") return { output: toolList(world), exitCode: 0 };
  const traceFile = join(dir, TRACE_FILE);
  if (!existsSync(traceFile)) throw new SessionError(`${dir}: no ${TRACE_FILE} (run sim init first)`);
  const sessionId = sessionIdOf(world, dir);
  const prior = decodeTrace(readFileSync(traceFile, "utf8"), sessionId);
  const call: Call = { tool, args: parseCallArgs(argsJson) };
  const results = replayWorld(world, [...prior.map((p) => p.call), call]);
  prior.forEach((p, i) => {
    const again = results[i];
    if (!again || again.result !== p.result || again.error !== p.error) throw new SessionError(`${traceFile}: recorded call ${i} no longer replays to its recorded result`);
  });
  const last = results.at(-1);
  if (!last) throw new SessionError("replay returned no result");
  appendFileSync(traceFile, `${JSON.stringify(encodeSpan(sessionId, prior.length, call, last.result, last.error))}\n`);
  return { output: last.error ? `error: ${last.result}` : last.result, exitCode: last.error ? 1 : 0 };
}
