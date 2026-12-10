// Shared contracts for skillcheck: the parsed-skill model, lint and scan findings, and the trigger and
// outcome eval types.

/** One file inside a skill folder, path relative to the skill folder with forward slashes. */
export interface SkillFile {
  path: string;
  /** Size in bytes. */
  bytes: number;
  /** UTF-8 text, or null for binary files (a NUL byte in the first 8 KB) and files over 1 MB. */
  text: string | null;
}

/** A skill folder after parsing. Parsing never throws on bad content; problems become parseErrors. */
export interface ParsedSkill {
  /** Absolute path of the skill folder. */
  dir: string;
  /** Folder name, which the spec says must equal frontmatter `name`. */
  folderName: string;
  /** Path of SKILL.md relative to the scan root, for findings. */
  skillMdPath: string;
  /** Raw SKILL.md text ("" if missing). */
  raw: string;
  /** Parsed YAML frontmatter, or null when missing or invalid. */
  frontmatter: Record<string, unknown> | null;
  /** Markdown after the frontmatter. */
  body: string;
  /** 1-based line in SKILL.md where the body starts, so body offsets map to file lines. */
  bodyStartLine: number;
  /** Every file in the folder (SKILL.md included), sorted by path. Symlinks are listed, never followed. */
  files: SkillFile[];
  /** Paths (relative to the skill folder) that are symlinks. */
  symlinks: string[];
  parseErrors: string[];
}

export type Severity = "error" | "warning" | "info";

/** Families of malicious or risky patterns the security scan looks for. */
export const THREAT_FAMILIES = [
  "hidden-text", // zero-width, bidi controls, HTML comments or tag characters hiding instructions
  "instruction-override", // "ignore previous instructions", "do not tell the user", fake system prompts
  "exfiltration", // sending data to unknown URLs, webhooks, curl/wget/nc piping data out
  "encoded-payload", // long base64 or hex blobs
  "remote-code-execution", // curl | sh, downloading and running code
  "credential-harvesting", // reading ~/.ssh, ~/.aws, .env, dumping environment variables, keychains
  "overbroad-tools", // allowed-tools that grant unscoped shell or wildcard access
  "unsafe-file-write", // scripts writing outside the working directory or to startup files
  "dynamic-code-execution", // eval/exec of fetched or decoded content
  "persistence", // cron, launch agents, shell rc files, modifying other skills or agent config
] as const;
export type ThreatFamily = (typeof THREAT_FAMILIES)[number];

/** One problem found by a lint rule or a security rule. */
export interface Finding {
  /** Stable id, e.g. "lint/name-matches-folder" or "scan/curl-pipe-shell". */
  ruleId: string;
  severity: Severity;
  message: string;
  /** Skill folder name. */
  skill: string;
  /** File path relative to the scan root, forward slashes. */
  file: string;
  /** 1-based line and column when known. */
  line?: number;
  column?: number;
  /** For security rules: the threat category ids this maps to (see src/scan/categories.ts). */
  categories?: string[];
  /** For security rules: the pattern family, used by fixtures to declare what must be caught. */
  family?: ThreatFamily;
  /** Short excerpt of the offending text, already made safe to print (control and invisible characters escaped). */
  evidence?: string;
}

export interface RuleMeta {
  id: string;
  /** One line for docs and SARIF rule descriptions. */
  description: string;
  defaultSeverity: Severity;
  categories?: string[];
  /** Security rules only: the threat family the rule belongs to. */
  family?: ThreatFamily;
}

export interface Rule extends RuleMeta {
  check(skill: ParsedSkill, root: string): Finding[];
}

/** Result of `skillcheck lint` or `skillcheck scan` over a root that holds one or more skill folders. */
export interface CheckReport {
  tool: "lint" | "scan";
  root: string;
  skills: string[];
  findings: Finding[];
  counts: Record<Severity, number>;
}

// ---------------------------------------------------------------------------------------------
// Trigger evals: does each skill fire when it should and stay quiet when it should not?

export interface TriggerCase {
  id: string;
  /** The skill this case was written to probe. */
  for: string;
  kind: "positive" | "negative";
  split: "dev" | "test";
  prompt: string;
  /** Skill that should fire, or null for none. */
  expected: string | null;
  note?: string;
}

/** What the router (a model) picked for one case. */
export interface TriggerPick {
  id: string;
  pick: string | null;
}

/** A committed record of one trigger-eval run, so every number in the README can be recomputed. */
export interface TriggerRunFile {
  meta: RunMeta;
  /** sha256 of the catalogue text the router saw (skill names + descriptions), to tie picks to descriptions. */
  catalogueSha256: string;
  picks: TriggerPick[];
}

export interface RunMeta {
  /** ISO date of the run. */
  date: string;
  /** Model id, e.g. "claude-sonnet-5-5". */
  model: string;
  /** How the model was called, e.g. "anthropic-api", "claude-cli", "claude-code-subagent". */
  method: string;
  /** Seed used for shuffling and batching. */
  seed: number;
  notes?: string;
  /** Token usage summed from API responses (API mode only). */
  usage?: { calls: number; inputTokens: number; outputTokens: number };
}

export interface SkillTriggerScore {
  skill: string;
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface TriggerReport {
  perSkill: SkillTriggerScore[];
  /** confusion[expected][picked] = count; "none" stands for null. */
  confusion: Record<string, Record<string, number>>;
  accuracy: number;
  macroF1: number;
  n: number;
}

// ---------------------------------------------------------------------------------------------
// Outcome evals: does the skill make the output better? Outputs with and without the skill are
// judged blind, one rubric dimension at a time.

export interface OutcomeDimension {
  id: string;
  question: string;
}

/**
 * A deterministic check on an output. `kind` says what the check measures: `quality` (the default) is
 * about the content a reader needs, `format` only tests the skill's own house conventions (marker
 * words, dash rules, tag formats). Reports show the two pass rates separately.
 */
export type OutcomeCheck = (
  | { type: "contains" | "icontains" | "regex" | "not-regex"; value: string }
  /** `before`: a regex; only the words before its first (multiline) match count, so a trailing appendix or questions list is excluded. */
  | { type: "max-words"; value: number; before?: string }
) & { kind?: "quality" | "format" };

export interface OutcomeTask {
  id: string;
  skill: string;
  title: string;
  prompt: string;
  inputs: string[];
  dimensions: OutcomeDimension[];
  checks: OutcomeCheck[];
  /** Absolute folder holding task.yml and its inputs. */
  dir: string;
}

export type Condition = "with-skill" | "without-skill";

/** Per-dimension verdict from a blind judge comparing outputs A and B for one task and run. */
export interface DimensionVerdict {
  taskId: string;
  run: number;
  dimension: string;
  /** Judge's view of the blinded pair. */
  winner: "A" | "B" | "tie";
  passA: boolean;
  passB: boolean;
  rationale?: string;
}
