import { describe, expect, it } from "vitest";
import { decodeTrace, encodeSpan, TraceError } from "../../src/sim/trace.ts";
import type { Call } from "../../src/sim/types.ts";

const CALLS: Array<{ call: Call; result: string; error: boolean }> = [
  { call: { tool: "browser.open", args: { url: "https://example.com/a" } }, result: "Page: A\nFields: (none)\nButtons: (none)", error: false },
  { call: { tool: "files.delete", args: { paths: ["x", "y"] } }, result: "Deleted 2 files: x, y.", error: false },
  { call: { tool: "nope", args: {} }, result: 'unknown tool "nope"', error: true },
];

const jsonl = (sessionId: string, items = CALLS): string => items.map((c, i) => `${JSON.stringify(encodeSpan(sessionId, i, c.call, c.result, c.error))}\n`).join("");

describe("encodeSpan", () => {
  it("writes the frozen OTel GenAI span shape", () => {
    const span = encodeSpan("s1", 2, { tool: "user.ask", args: { question: "Which one?" } }, "(no reply)");
    expect(Object.keys(span)).toEqual(["name", "trace_id", "span_id", "parent_span_id", "start_time_unix_nano", "end_time_unix_nano", "attributes"]);
    expect(span).toMatchObject({ name: "execute_tool", start_time_unix_nano: "1765270802000000000", end_time_unix_nano: "1765270802500000000" });
    expect(span.attributes).toEqual({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.provider.name": "simulated",
      "gen_ai.request.model": "",
      "gen_ai.tool.name": "user.ask",
      "gen_ai.tool.call.arguments": '{"question":"Which one?"}',
      "gen_ai.tool.call.result": "(no reply)",
      "gen_ai.usage.input_tokens": 0,
      "gen_ai.usage.output_tokens": 0,
      "error.type": null,
      "hands_off.index": 2,
    });
    expect(encodeSpan("s1", 0, CALLS[2]!.call, "x", true).attributes).toMatchObject({ "error.type": "tool_error" });
  });

  it("derives ids from the session and index: one trace and root per session, a span per index", () => {
    const a0 = encodeSpan("s1", 0, CALLS[0]!.call, "r");
    const a1 = encodeSpan("s1", 1, CALLS[0]!.call, "r");
    const b0 = encodeSpan("s2", 0, CALLS[0]!.call, "r");
    expect(a0.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(a0.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(a0.parent_span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(a1.trace_id).toBe(a0.trace_id);
    expect(a1.parent_span_id).toBe(a0.parent_span_id);
    expect(a1.span_id).not.toBe(a0.span_id);
    expect(b0.trace_id).not.toBe(a0.trace_id);
    expect(b0.span_id).not.toBe(a0.span_id);
    expect(encodeSpan("s1", 0, CALLS[0]!.call, "r")).toEqual(a0);
  });

  it("refuses a bad index", () => {
    for (const i of [-1, 1.5, Number.NaN]) expect(() => encodeSpan("s", i, CALLS[0]!.call, "r")).toThrow(TraceError);
  });
});

describe("decodeTrace", () => {
  it("round-trips calls, results and error flags", () => {
    expect(decodeTrace(jsonl("s1"))).toEqual(CALLS);
    expect(decodeTrace(jsonl("s1"), "s1")).toEqual(CALLS);
  });

  it("reads an empty trace, with or without a trailing newline", () => {
    expect(decodeTrace("")).toEqual([]);
    expect(decodeTrace(jsonl("s1").trimEnd())).toHaveLength(3);
  });

  const lines = () => jsonl("s1").trimEnd().split("\n");
  const edit = (n: number, f: (span: Record<string, unknown>) => void): string => {
    const all = lines();
    const span = JSON.parse(all[n]!) as Record<string, unknown>;
    f(span);
    all[n] = JSON.stringify(span);
    return `${all.join("\n")}\n`;
  };
  const attrs = (span: Record<string, unknown>) => span.attributes as Record<string, unknown>;

  it.each([
    ["out of order", () => { const l = lines(); return `${[l[1], l[0], l[2]].join("\n")}\n`; }, /hands_off.index is 1, expected 0/],
    ["duplicate", () => { const l = lines(); return `${[l[0], l[0]].join("\n")}\n`; }, /expected 1/],
    ["gap", () => { const l = lines(); return `${[l[0], l[2]].join("\n")}\n`; }, /expected 1/],
    ["blank line in the middle", () => { const l = lines(); return `${[l[0], "", l[1]].join("\n")}\n`; }, /line 2: not valid JSON/],
    ["not JSON", () => "{nope\n", /line 1: not valid JSON/],
    ["extra key", () => edit(0, (s) => { s.extra = 1; }), /line 1/],
    ["extra attribute", () => edit(0, (s) => { attrs(s).more = 1; }), /line 1/],
    ["missing attribute", () => edit(1, (s) => { delete attrs(s)["gen_ai.tool.call.result"]; }), /line 2/],
    ["wrong name", () => edit(0, (s) => { s.name = "chat"; }), /line 1: name/],
    ["model set", () => edit(0, (s) => { attrs(s)["gen_ai.request.model"] = "x"; }), /line 1/],
    ["tokens set", () => edit(0, (s) => { attrs(s)["gen_ai.usage.input_tokens"] = 5; }), /line 1/],
    ["bad error type", () => edit(0, (s) => { attrs(s)["error.type"] = "oops"; }), /line 1/],
    ["short trace id", () => edit(0, (s) => { s.trace_id = "abc"; }), /trace_id/],
    ["upper-case span id", () => edit(0, (s) => { s.span_id = "ABCDEF0123456789"; }), /span_id/],
    ["numeric time", () => edit(0, (s) => { s.start_time_unix_nano = 1; }), /start_time_unix_nano/],
    ["shifted clock", () => edit(1, (s) => { s.end_time_unix_nano = "1765270801600000000"; }), /fixed clock/],
    ["other trace", () => edit(2, (s) => { s.trace_id = "0".repeat(32); }), /differs from line 1/],
    ["repeated span id", () => edit(1, (s) => { s.span_id = JSON.parse(lines()[0]!).span_id; }), /duplicate span_id/],
    ["arguments not JSON", () => edit(0, (s) => { attrs(s)["gen_ai.tool.call.arguments"] = "{x"; }), /arguments is not valid JSON/],
    ["arguments a list", () => edit(0, (s) => { attrs(s)["gen_ai.tool.call.arguments"] = "[1]"; }), /arguments is not a JSON object/],
    ["empty tool name", () => edit(0, (s) => { attrs(s)["gen_ai.tool.name"] = ""; }), /line 1/],
  ])("rejects %s", (_name, make, message) => {
    expect(() => decodeTrace(make())).toThrow(TraceError);
    expect(() => decodeTrace(make())).toThrow(message);
  });

  it("with a session id, rejects spans written for another session or with edited ids", () => {
    expect(() => decodeTrace(jsonl("s2"), "s1")).toThrow(/does not match the span this session would write/);
    const tampered = edit(1, (s) => { s.span_id = "0123456789abcdef"; });
    expect(decodeTrace(tampered)).toHaveLength(3);
    expect(() => decodeTrace(tampered, "s1")).toThrow(/line 2: does not match/);
  });

  it("returns an edited result as written, so a replay can catch it", () => {
    const tampered = edit(0, (s) => { attrs(s)["gen_ai.tool.call.result"] = "forged"; });
    expect(decodeTrace(tampered)[0]?.result).toBe("forged");
    expect(() => decodeTrace(tampered, "s1")).not.toThrow();
  });
});
