// `sim` commands: set up a session, make a call in it, list tools, and replay or render a recorded trace against
// its scenario. Runs directly (`node src/sim/cli.ts ...`) and is also what the session's `sim` wrapper executes.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { replay } from "./engine.ts";
import { render, requestOf } from "./render.ts";
import { callInSession, initSession } from "./session.ts";
import { type DecodedCall, decodeTrace } from "./trace.ts";
import type { EngineEvent } from "./types.ts";
import { loadScenario } from "./validate.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const USAGE = `usage:
  sim init --scenario <task dir> --session <dir>
  sim call --session <dir> <tool> ['<json args>']
  sim tools --session <dir>
  sim render --scenario <task dir> --trace <trace.jsonl>
  sim replay --scenario <task dir> --trace <trace.jsonl>`;

class UsageError extends Error {}

interface Parsed {
  flags: Map<string, string>;
  positionals: string[];
}

/** Flags come first; the first word that is not a flag ends them, so JSON arguments are never read as flags. */
function parseArgv(argv: readonly string[], allowed: readonly string[]): Parsed {
  const flags = new Map<string, string>();
  let i = 0;
  for (; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    if (!flag.startsWith("--")) break;
    const name = flag.slice(2);
    const value = argv[i + 1];
    if (!allowed.includes(name)) throw new UsageError(`unknown option ${flag}`);
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    if (flags.has(name)) throw new UsageError(`${flag} given twice`);
    flags.set(name, value);
  }
  return { flags, positionals: argv.slice(i) };
}

function need(p: Parsed, name: string): string {
  const v = p.flags.get(name);
  if (v === undefined) throw new UsageError(`missing --${name}`);
  return v;
}

function noPositionals(p: Parsed): void {
  if (p.positionals.length > 0) throw new UsageError(`unexpected argument ${p.positionals[0]}`);
}

function readTrace(file: string): DecodedCall[] {
  if (!existsSync(file)) throw new Error(`${file}: no such trace file`);
  return decodeTrace(readFileSync(file, "utf8"));
}

/** Replays a recorded trace and refuses it unless every recorded result and error flag replays exactly. */
function replayTrace(p: Parsed): { prompt: string; events: EngineEvent[] } {
  const taskDir = need(p, "scenario");
  const scenario = loadScenario(taskDir);
  const recorded = readTrace(need(p, "trace"));
  const events = replay(
    scenario,
    recorded.map((r) => r.call),
  );
  recorded.forEach((r, i) => {
    const e = events[i];
    if (!e || e.result !== r.result || e.error !== r.error) throw new Error(`call ${i} (${r.call.tool}): the recorded result differs from the replay, so the trace does not belong to this scenario or was edited`);
  });
  const task = parseYaml(readFileSync(join(taskDir, "task.yml"), "utf8")) as { prompt?: unknown };
  if (typeof task?.prompt !== "string") throw new Error(`${taskDir}/task.yml: no prompt`);
  return { prompt: task.prompt, events };
}

function out(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function run(command: string | undefined, rest: readonly string[]): number {
  if (command === "--help" || command === "-h" || command === "help") {
    out(USAGE);
    return 0;
  }
  if (command === "init") {
    const p = parseArgv(rest, ["scenario", "session"]);
    noPositionals(p);
    initSession({ taskDir: need(p, "scenario"), sessionDir: need(p, "session"), repoRoot: REPO_ROOT });
    out(`session ready: ${resolve(need(p, "session"))}`);
    return 0;
  }
  if (command === "call" || command === "tools") {
    const p = parseArgv(rest, ["session"]);
    const [tool, json, ...extra] = command === "tools" ? ["tools", ...p.positionals] : p.positionals;
    if (!tool) throw new UsageError("missing tool name (run ./sim tools to see them)");
    if (extra.length > 0 || (command === "tools" && json !== undefined)) throw new UsageError("too many arguments: put all tool arguments in one quoted JSON object");
    const r = callInSession(need(p, "session"), tool, json);
    out(r.output);
    return r.exitCode;
  }
  if (command === "render" || command === "replay") {
    const p = parseArgv(rest, ["scenario", "trace"]);
    noPositionals(p);
    const { prompt, events } = replayTrace(p);
    out(command === "render" ? render(requestOf(prompt), events) : JSON.stringify(events, null, 2));
    return 0;
  }
  throw new UsageError(command === undefined ? "missing command" : `unknown command ${command}`);
}

/** Exit codes: 0 ok, 1 the tool refused the call or a command failed, 2 bad usage. */
export async function simCommand(argv: string[]): Promise<number> {
  try {
    return run(argv[0], argv.slice(1));
  } catch (e) {
    const usage = e instanceof UsageError;
    process.stderr.write(`sim: ${(e as Error).message}\n${usage ? `${USAGE}\n` : ""}`);
    return usage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await simCommand(process.argv.slice(2));
}
