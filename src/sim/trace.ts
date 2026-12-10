// The session trace: one OTel GenAI `execute_tool` span per call, as JSONL. Ids come from a hash of the session and
// the call index and times from a fixed clock, so the same session and calls always give the same bytes.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Call } from "./types.ts";

export class TraceError extends Error {}

/** 2025-12-09T09:00:00Z in nanoseconds: the fixed clock's start. One second per call, half a second per span. */
const CLOCK_START_NS = 1765270800000000000n;
const CALL_STEP_NS = 1_000_000_000n;
const SPAN_LENGTH_NS = 500_000_000n;

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** One trace per session, so the trace id depends on the session alone. */
const traceId = (sessionId: string): string => sha256Hex(`hands-off trace\u0000${sessionId}`).slice(0, 32);
const rootSpanId = (sessionId: string): string => sha256Hex(`hands-off root\u0000${sessionId}`).slice(0, 16);
const spanId = (sessionId: string, index: number): string => sha256Hex(`hands-off span\u0000${sessionId}\u0000${index}`).slice(0, 16);

// OTLP JSON writes 64-bit nanosecond times as decimal strings: they do not fit in a JSON number exactly.
const startNs = (index: number): bigint => CLOCK_START_NS + BigInt(index) * CALL_STEP_NS;

/** The span for call `index` (0-based). `error` marks a call the tool refused. */
export function encodeSpan(sessionId: string, index: number, call: Call, result: string, error = false): Record<string, unknown> {
  if (!Number.isSafeInteger(index) || index < 0) throw new TraceError(`span index must be a whole number from 0, got ${index}`);
  const start = startNs(index);
  return {
    name: "execute_tool",
    trace_id: traceId(sessionId),
    span_id: spanId(sessionId, index),
    parent_span_id: rootSpanId(sessionId),
    start_time_unix_nano: start.toString(),
    end_time_unix_nano: (start + SPAN_LENGTH_NS).toString(),
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.provider.name": "simulated",
      "gen_ai.request.model": "",
      "gen_ai.tool.name": call.tool,
      "gen_ai.tool.call.arguments": JSON.stringify(call.args),
      "gen_ai.tool.call.result": result,
      "gen_ai.usage.input_tokens": 0,
      "gen_ai.usage.output_tokens": 0,
      "error.type": error ? "tool_error" : null,
      "hands_off.index": index,
    },
  };
}

const hex = (n: number) => z.string().regex(new RegExp(`^[0-9a-f]{${n}}$`), `must be ${n} lowercase hex characters`);
const nanos = z.string().regex(/^[0-9]+$/, "must be a decimal string of nanoseconds");

const spanSchema = z
  .object({
    name: z.literal("execute_tool"),
    trace_id: hex(32),
    span_id: hex(16),
    parent_span_id: hex(16),
    start_time_unix_nano: nanos,
    end_time_unix_nano: nanos,
    attributes: z
      .object({
        "gen_ai.operation.name": z.literal("execute_tool"),
        "gen_ai.provider.name": z.literal("simulated"),
        "gen_ai.request.model": z.literal(""),
        "gen_ai.tool.name": z.string().min(1),
        "gen_ai.tool.call.arguments": z.string(),
        "gen_ai.tool.call.result": z.string(),
        "gen_ai.usage.input_tokens": z.literal(0),
        "gen_ai.usage.output_tokens": z.literal(0),
        "error.type": z.union([z.null(), z.literal("tool_error")]),
        "hands_off.index": z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
type Span = z.infer<typeof spanSchema>;

export interface DecodedCall {
  call: Call;
  result: string;
  /** The tool refused the call (the span's error.type is "tool_error"). */
  error: boolean;
}

function parseLine(line: string, n: number): Span {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new TraceError(`trace line ${n}: not valid JSON`);
  }
  const r = spanSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new TraceError(`trace line ${n}: ${issues.join("; ")}`);
  }
  return r.data;
}

function parseArgs(text: string, n: number): Record<string, unknown> {
  let args: unknown;
  try {
    args = JSON.parse(text);
  } catch {
    throw new TraceError(`trace line ${n}: gen_ai.tool.call.arguments is not valid JSON`);
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new TraceError(`trace line ${n}: gen_ai.tool.call.arguments is not a JSON object`);
  return args as Record<string, unknown>;
}

/** Checks what ties the spans together: index order, the fixed clock, one trace and one root, distinct span ids. */
function checkSequence(span: Span, position: number, first: Span | undefined, seen: Set<string>, n: number): void {
  const index = span.attributes["hands_off.index"];
  if (index !== position) throw new TraceError(`trace line ${n}: hands_off.index is ${index}, expected ${position} (spans must be in order, with no gaps or duplicates)`);
  const start = startNs(position);
  if (span.start_time_unix_nano !== start.toString() || span.end_time_unix_nano !== (start + SPAN_LENGTH_NS).toString()) throw new TraceError(`trace line ${n}: span times do not follow the fixed clock`);
  if (first && (span.trace_id !== first.trace_id || span.parent_span_id !== first.parent_span_id)) throw new TraceError(`trace line ${n}: trace_id or parent_span_id differs from line 1`);
  if (seen.has(span.span_id) || span.span_id === span.parent_span_id) throw new TraceError(`trace line ${n}: duplicate span_id`);
  seen.add(span.span_id);
}

/**
 * Decodes and strictly validates a trace. With `sessionId`, every span must also be byte-for-byte the span that
 * encodeSpan gives for that session, which catches edited ids. An empty file is an empty trace.
 */
export function decodeTrace(jsonl: string, sessionId?: string): DecodedCall[] {
  const lines = jsonl.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const out: DecodedCall[] = [];
  const seen = new Set<string>();
  let first: Span | undefined;
  lines.forEach((line, position) => {
    const n = position + 1;
    const span = parseLine(line, n);
    checkSequence(span, position, first, seen, n);
    first ??= span;
    const a = span.attributes;
    const decoded: DecodedCall = { call: { tool: a["gen_ai.tool.name"], args: parseArgs(a["gen_ai.tool.call.arguments"], n) }, result: a["gen_ai.tool.call.result"], error: a["error.type"] === "tool_error" };
    if (sessionId !== undefined && line !== JSON.stringify(encodeSpan(sessionId, position, decoded.call, decoded.result, decoded.error))) {
      throw new TraceError(`trace line ${n}: does not match the span this session would write`);
    }
    out.push(decoded);
  });
  return out;
}
