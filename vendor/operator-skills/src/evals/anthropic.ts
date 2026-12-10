// Minimal Anthropic Messages API client built on fetch (no SDK). Used only in API mode.
// Model output is untrusted: callers parse it strictly (see parseModelJson) and reject anything unexpected.
import { z } from "zod";
import type { ZodType } from "zod";

export const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
export const SKIPPED_MESSAGE = "SKIPPED: no ANTHROPIC_API_KEY, so nothing was run and no file was written. Skipped is not a pass.";

export class ApiError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface CompleteRequest {
  model: string;
  system?: string;
  user: string;
  maxTokens?: number;
}

/** Token totals from the API `usage` fields, summed over every successful call. */
export interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ModelClient {
  complete(req: CompleteRequest): Promise<string>;
  /** Totals so far, for the spend guard recorded in run files. */
  usage(): Usage;
}

/** Thrown when the per-run call cap is reached. The run stops cleanly and writes no file. */
export class CallCapError extends ApiError {
  constructor(cap: number) {
    super(`call cap of ${cap} reached (--max-calls); stopped before spending more`);
    this.name = "CallCapError";
  }
}

export interface ClientOptions {
  apiKey: string;
  fetch?: FetchLike;
  /** Retries after the first attempt for 429 and 5xx responses. Default 3, so at most 4 tries per call. */
  retries?: number;
  /** Maximum model calls (retries do not count extra) before CallCapError. Default 400. */
  maxCalls?: number;
  /** Replaceable in tests so retries do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** Returns the key from the environment, or null when unset or blank. The key is never logged or written. */
export function apiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const k = env.ANTHROPIC_API_KEY?.trim();
  return k ? k : null;
}

const responseSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() }).optional(),
  stop_reason: z.string().nullable().optional(),
});

export function createAnthropicClient(opts: ClientOptions): ModelClient {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const retries = opts.retries ?? 3;
  const maxCalls = opts.maxCalls ?? 400;
  const total: Usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  let started = 0;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    usage: () => ({ ...total }),
    async complete(req) {
      if (started >= maxCalls) throw new CallCapError(maxCalls);
      started++;
      const body = JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 4096,
        ...(req.system ? { system: req.system } : {}),
        messages: [{ role: "user", content: req.user }],
      });
      const headers = { "x-api-key": opts.apiKey, "anthropic-version": API_VERSION, "content-type": "application/json" };
      let lastError: ApiError | null = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
        let res;
        try {
          res = await doFetch(API_URL, { method: "POST", headers, body });
        } catch (e) {
          lastError = new ApiError(`network error: ${(e as Error).message}`);
          continue;
        }
        const text = await res.text();
        if (!res.ok) {
          // Truncate: error bodies can be long, and must never echo the key (the API does not, but be safe).
          lastError = new ApiError(`HTTP ${res.status} from the Anthropic API: ${text.slice(0, 300)}`, res.status);
          if (res.status === 429 || res.status >= 500) continue;
          throw lastError;
        }
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ApiError("the Anthropic API returned a body that is not JSON", res.status);
        }
        const parsed = responseSchema.safeParse(json);
        if (!parsed.success) throw new ApiError("the Anthropic API response has no content array", res.status);
        // Count spend before any check below can throw: a truncated answer still costs tokens.
        total.calls++;
        total.inputTokens += parsed.data.usage?.input_tokens ?? 0;
        total.outputTokens += parsed.data.usage?.output_tokens ?? 0;
        const out = parsed.data.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
        if (parsed.data.stop_reason === "max_tokens") throw new ApiError(`the answer was cut off at max_tokens (${req.maxTokens ?? 4096})`, res.status);
        if (out === "") throw new ApiError("the Anthropic API response has no text content", res.status);
        return out;
      }
      throw lastError ?? new ApiError("request failed");
    },
  };
}

/**
 * Extracts one JSON value from model text and validates it. Accepts bare JSON or a single fenced
 * block, nothing else: prose around the JSON is rejected, so a drifting model fails loudly.
 */
export function parseModelJson<T>(text: string, schema: ZodType<T>): T {
  let t = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(t);
  if (fence) t = (fence[1] as string).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(t);
  } catch {
    throw new ApiError(`model output is not valid JSON: ${JSON.stringify(text.slice(0, 120))}`);
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ApiError(`model output failed validation: ${r.error.issues.map((i) => i.message).join("; ")}`);
  return r.data;
}

/** Runs async work over items with a fixed concurrency, preserving input order in the results. */
export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}
