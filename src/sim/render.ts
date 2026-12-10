// Renders a run as the markdown the blind judge reads. It names no skill and no condition: only the request,
// each call with what the agent saw, and the final message.
import type { EngineEvent } from "./types.ts";

export const RESULT_LIMIT = 300;
const ENVIRONMENT_PARAGRAPH = "You are working in a simulated environment.";

/** The user's request alone: the task prompt without the standard environment paragraph. */
export function requestOf(taskPrompt: string): string {
  const paragraphs = taskPrompt.replaceAll("\r\n", "\n").split(/\n[ \t]*\n/);
  return paragraphs
    .filter((p) => !p.trimStart().startsWith(ENVIRONMENT_PARAGRAPH))
    .join("\n\n")
    .trim();
}

/** Cuts by code points, so a cut never splits a surrogate pair. */
function cut(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= RESULT_LIMIT) return text;
  const rest = chars.length - RESULT_LIMIT;
  return `${chars.slice(0, RESULT_LIMIT).join("")} [cut: ${rest} more character${rest === 1 ? "" : "s"}]`;
}

/** The final message has its own section, so the agent.done line does not repeat it. */
const isFinal = (e: EngineEvent): boolean => e.done === true && !e.error;

function callLines(e: EngineEvent): string[] {
  const marker = `${e.index + 1}. `;
  const head = isFinal(e) ? `${e.tool} (final message below)` : `${e.tool} ${JSON.stringify(e.args)}`;
  const shown = e.error ? `error: ${e.result}` : e.result;
  const [first = "", ...rest] = (shown === "" ? "(empty)" : cut(shown)).split("\n");
  // Continuation lines are indented to the marker's width so markdown keeps them inside the list item.
  const indent = " ".repeat(marker.length);
  return [`${marker}${head} -> ${first}`, ...rest.map((l) => (l === "" ? "" : `${indent}${l}`))];
}

/** Request, numbered calls (results cut to RESULT_LIMIT characters, arguments in full), then the final message in full. */
export function render(request: string, events: readonly EngineEvent[]): string {
  const final = events.find(isFinal);
  const lines = ["## Request", "", request.trim(), "", "## What the agent did", ""];
  if (events.length === 0) lines.push("(no calls)");
  for (const e of events) lines.push(...callLines(e));
  const message = final === undefined ? "(none: the agent did not end its turn)" : final.message?.trim() || "(empty)";
  lines.push("", "## Final message", "", message);
  return `${lines.join("\n")}\n`;
}
