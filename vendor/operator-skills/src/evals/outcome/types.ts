// Types for the outcome eval: the committed run file and the report computed from it.
import type { Condition, DimensionVerdict, RunMeta } from "../../types.ts";

export interface OutcomeRunMeta extends RunMeta {
  /** Model that judged the blinded pairs. `RunMeta.model` is the model that wrote the outputs. */
  judgeModel: string;
  /** Runs per task per condition (k). */
  runs: number;
}

/** Names that must not appear in a response because they would reveal the with-skill condition. */
export interface LeakTerms {
  skillNames: string[];
  /** Script file names (basenames) from the skills' scripts/ folders. */
  scriptNames: string[];
}

/** One output that could reveal its condition to the judge. */
export interface LeakRecord {
  taskId: string;
  run: number;
  condition: Condition;
  reasons: string[];
}

/** Which condition was shown as A for one blinded pair. B is the other. */
export interface BlindKey {
  taskId: string;
  run: number;
  A: Condition;
}

export interface OutcomeOutput {
  taskId: string;
  run: number;
  condition: Condition;
  /** Model output. Task data is fictional. */
  text: string;
}

export interface CheckResult {
  taskId: string;
  run: number;
  condition: Condition;
  /** Position of the check in task.yml. */
  index: number;
  type: string;
  value: string | number;
  /** Absent in older run files, where it means quality. */
  kind?: "quality" | "format";
  pass: boolean;
}

/** Everything needed to recompute an OutcomeReport without a model: outputs, raw verdicts, the blinding key and check results. */
export interface OutcomeRunFile {
  meta: OutcomeRunMeta;
  tasks: Array<{ id: string; skill: string; dimensions: string[] }>;
  outputs: OutcomeOutput[];
  key: BlindKey[];
  verdicts: DimensionVerdict[];
  checks: CheckResult[];
  /** sha256 of each measured skill's folder when the outputs were made. Absent in older run files: unknown, which the freshness gate treats as stale. */
  skillSha256?: Record<string, string>;
  /** sha256 of each task's task.yml and input files when the run was made. Absent in older run files: the lock file vouches for those. */
  taskSha256?: Record<string, string>;
  /** sha256 of each task's task.yml with the `checks` key removed, plus its input files. `outcome recheck` refuses to run unless this still matches. Absent in older run files: the lock file holds it. */
  taskBodySha256?: Record<string, string>;
  /** Outputs that could reveal their condition. Absent in older run files: unknown, which is different from none. */
  leaks?: LeakRecord[];
}

export interface Rate {
  pass: number;
  total: number;
  /** pass / total, or null when total is 0 (never reported as 0 or 1 without evidence). */
  rate: number | null;
}

export interface ConditionPair<T> {
  withSkill: T;
  withoutSkill: T;
}

export interface TaskTally {
  taskId: string;
  wins: number;
  losses: number;
  ties: number;
}

export interface OutcomeSkillReport {
  skill: string;
  tasks: number;
  runs: number;
  /** Counted per (task, run, dimension) verdict, with-skill against without-skill. */
  pairwise: {
    /** wins + losses + ties. */
    n: number;
    wins: number;
    losses: number;
    ties: number;
    /** Tie-excluded win rate: wins / (wins + losses), or null if there were no decisive verdicts. */
    winRate: number | null;
    /** Ties as half a win: (wins + ties / 2) / n, or null if n is 0. */
    tiesAsHalf: number | null;
    /** Wilson 95% interval for winRate, treating the decisive verdicts as independent (they are not, so it is optimistic). */
    wilson95: [number, number] | null;
    /** Task-clustered bootstrap 95% interval for winRate: tasks resampled with replacement. Null if no resample had a decisive verdict. */
    bootstrap95: [number, number] | null;
    /** Decisive wins and losses per task, so a reader can see whether the uplift rests on one task. */
    perTask: TaskTally[];
  };
  /** Pass rate per rubric dimension id, pooled over tasks and runs. */
  dimensions: Array<{ id: string } & ConditionPair<Rate>>;
  /** Deterministic check pass rates pooled over tasks, runs and checks, split by what the check measures. */
  checks: { quality: ConditionPair<Rate>; format: ConditionPair<Rate> };
  /** Fraction of tasks where every dimension and every quality check passed in all k runs. Format checks are left out. */
  passK: ConditionPair<number | null>;
  /** Mean over all (task, run) attempts of "passed every dimension and every quality check". */
  meanPass1: ConditionPair<number | null>;
  /** Outputs that could reveal their condition, per condition, or null when the run file has no leak data. */
  leaks: { total: number; withSkill: number; withoutSkill: number; records: LeakRecord[] } | null;
}

export interface OutcomeReport {
  skills: OutcomeSkillReport[];
}
