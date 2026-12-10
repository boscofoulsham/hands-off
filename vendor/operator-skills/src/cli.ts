#!/usr/bin/env node
// skillcheck: lint, security-scan, evaluate and package Agent Skills.
import process from "node:process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { CheckReport } from "./types.ts";

// Modules load on demand, so `skillcheck dist` never pays for the scanner and the eval harness
// never depends on lint.

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `skillcheck ${VERSION}: lint, scan, evaluate and package Agent Skills

Usage:
  skillcheck lint  <root> [--format text|json|sarif] [--fail-on error|warning|none]
  skillcheck scan  <root> [--format text|json|sarif] [--fail-on error|warning|none] [--allow-host <host>]...
  skillcheck check <root> [--format text|json|sarif] [--fail-on error|warning|none] [--allow-host <host>]...
                                                                     lint and scan together
  skillcheck evals <trigger|outcome> <subcommand> [options]          see evals/README.md
  skillcheck dist  [--skills skills] [--out dist]                     build installable zips

<root> is one skill folder (holding SKILL.md) or a folder of skill folders.
Unknown flags, flags given to the wrong command and extra arguments are usage errors.
Exit codes: 0 clean, 1 findings at or above --fail-on (default error), 2 usage or input error.`;

interface Flags {
  positional: string[];
  values: Map<string, string[]>;
  /** --help or -h was given. */
  help: boolean;
}

/** The flags (all taking a value) and the number of positional arguments each command accepts. */
const COMMAND_FLAGS: Record<string, { flags: readonly string[]; maxPositional: number }> = {
  lint: { flags: ["format", "fail-on"], maxPositional: 1 },
  scan: { flags: ["format", "fail-on", "allow-host"], maxPositional: 1 },
  check: { flags: ["format", "fail-on", "allow-host"], maxPositional: 1 },
  dist: { flags: ["skills", "out"], maxPositional: 0 },
};

/**
 * Strict flag parser: --name value, --name=value; repeated flags accumulate. A flag the command
 * does not take, an unexpected positional argument or a single-dash option is a usage error, so
 * a misspelt `--fial-on warning` fails loudly instead of silently running with the default.
 */
export function parseFlags(argv: string[], cmd: keyof typeof COMMAND_FLAGS): Flags {
  const spec = COMMAND_FLAGS[cmd] ?? { flags: [], maxPositional: 0 };
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (!spec.flags.includes(name)) {
        const other = Object.entries(COMMAND_FLAGS)
          .filter(([c, s]) => c !== cmd && s.flags.includes(name))
          .map(([c]) => c);
        throw new UsageError(other.length ? `${cmd} does not take --${name} (it belongs to ${other.join(", ")})` : `unknown flag --${name} for ${cmd}`);
      }
      let value: string;
      if (eq !== -1) value = arg.slice(eq + 1);
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) throw new UsageError(`--${name} needs a value`);
        value = next;
        i++;
      }
      values.set(name, [...(values.get(name) ?? []), value]);
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`unknown option ${arg} for ${cmd}`);
    } else {
      if (positional.length >= spec.maxPositional) throw new UsageError(`unexpected argument "${arg}" for ${cmd}`);
      positional.push(arg);
    }
  }
  return { positional, values, help };
}

class UsageError extends Error {}

function one(flags: Flags, name: string, allowed: readonly string[], fallback: string): string {
  const v = flags.values.get(name)?.at(-1) ?? fallback;
  if (!allowed.includes(v)) throw new UsageError(`--${name} must be one of ${allowed.join(", ")}`);
  return v;
}

async function runChecks(cmd: "lint" | "scan" | "check", argv: string[]): Promise<number> {
  const flags = parseFlags(argv, cmd);
  if (flags.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const root = flags.positional[0];
  if (!root) throw new UsageError(`${cmd} needs a folder`);
  const format = one(flags, "format", ["text", "json", "sarif"], "text");
  const failOn = one(flags, "fail-on", ["error", "warning", "none"], "error") as "error" | "warning" | "none";
  const allowHosts = flags.values.get("allow-host") ?? [];
  const { lintSkills, LINT_RULES } = await import("./lint/index.ts");
  const { scanSkills, SCAN_RULES } = await import("./scan/index.ts");
  const { toSarif } = await import("./sarif.ts");
  const { formatText, exitCodeFor } = await import("./report.ts");

  const reports: CheckReport[] = [];
  if (cmd !== "scan") reports.push(lintSkills(root));
  if (cmd !== "lint") reports.push(scanSkills(root, { allowHosts }));
  if (reports.some((r) => r.skills.length === 0)) {
    process.stderr.write(`skillcheck: no skills found under ${await safeForTerminal(root)}\n`);
    return 2;
  }

  if (format === "sarif") process.stdout.write(`${JSON.stringify(toSarif(reports, [...LINT_RULES, ...SCAN_RULES], VERSION), null, 2)}\n`);
  else if (format === "json") process.stdout.write(`${JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2)}\n`);
  else process.stdout.write(`${reports.map((r) => formatText(r, { color: Boolean(process.stdout.isTTY) }).trimEnd()).join("\n\n")}\n`);
  return exitCodeFor(reports, failOn);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "lint":
      case "scan":
      case "check":
        return await runChecks(cmd, rest);
      case "evals":
        return await (await import("./evals/cli.ts")).evalsCommand(rest);
      case "dist": {
        const flags = parseFlags(rest, "dist");
        if (flags.help) {
          process.stdout.write(`${HELP}\n`);
          return 0;
        }
        const skills = flags.values.get("skills")?.at(-1) ?? "skills";
        const out = flags.values.get("out")?.at(-1) ?? "dist";
        const { buildDist } = await import("./dist/index.ts");
        const result = buildDist(skills, out);
        for (const z of result.zips) process.stdout.write(`${z.path}  ${z.files} files, ${z.bytes} bytes\n`);
        process.stdout.write(`${result.bundle}\n${result.sums}\n`);
        return 0;
      }
      case "--version":
      case "-v":
        process.stdout.write(`${VERSION}\n`);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        process.stdout.write(`${HELP}\n`);
        return cmd === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    // Error messages can quote file paths and flag values, which a hostile skill or argument can
    // fill with terminal escape sequences: escape them like scanner evidence.
    if (e instanceof UsageError) {
      process.stderr.write(`skillcheck: ${await safeForTerminal(e.message)}\n\n${HELP}\n`);
      return 2;
    }
    process.stderr.write(`skillcheck: ${await safeForTerminal(e instanceof Error ? e.message : String(e))}\n`);
    return 2;
  }
}

/** Escape control, bidi and invisible characters (ESC, C1, zero-width...) before printing. */
async function safeForTerminal(s: string): Promise<string> {
  const { escapeUnsafe } = await import("./scan/text.ts");
  return escapeUnsafe(s, { keepNewlines: true });
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await main(process.argv.slice(2));
}
