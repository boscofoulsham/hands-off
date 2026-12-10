// Zod schemas shared by the trigger and outcome run files and the judge output, so each shape is defined once.
import { z } from "zod";

const usageSchema = z.object({ calls: z.number(), inputTokens: z.number(), outputTokens: z.number() });

/** Fields common to every run file. Outcome run files add judgeModel and runs. */
export const runMetaShape = {
  date: z.string(),
  model: z.string(),
  method: z.string(),
  seed: z.number(),
  notes: z.string().optional(),
  usage: usageSchema.optional(),
};

/** One judge verdict line (a blinded A/B answer for one rubric dimension). Unknown keys are rejected. */
export const verdictSchema = z.strictObject({
  taskId: z.string().min(1),
  run: z.number().int().positive(),
  dimension: z.string().min(1),
  winner: z.enum(["A", "B", "tie"]),
  passA: z.boolean(),
  passB: z.boolean(),
  rationale: z.string().optional(),
});

export const conditionSchema = z.enum(["with-skill", "without-skill"]);
