// The world as the agent sees it, and the one step function that both replay paths share. The Scenario path
// (engine.ts) runs this same step on agentWorld(scenario) and only adds answer-key annotations, so results are
// byte-identical to what a session computes from world.json by construction.
import { createHash } from "node:crypto";
import { z } from "zod";
import { ALL_TOOLS, API_TOOLS, type ParamSpec } from "./catalogue.ts";
import { type AgentWorld, type Call, HOSTS, type Scenario } from "./types.ts";

/** The id the agent sees in world.json: a hash of the scenario id, stable across runs. */
export function opaqueId(id: string): string {
  return `w-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

/**
 * A call whose arguments were not one JSON object is recorded as `{ [RAW_ARGS_KEY]: "<the text typed>" }`, so the
 * agent's mistake is kept in the trace and replays to the same error.
 */
export const RAW_ARGS_KEY = "$unparsed";

/** Shape of world.json. Used to refuse a hand-edited or truncated file instead of replaying against it. */
export const agentWorldSchema = z
  .object({
    scenarioId: z.string().min(1),
    host: z.enum(HOSTS),
    pane_visible: z.boolean(),
    pages: z.array(
      z
        .object({
          url: z.string(),
          title: z.string(),
          text: z.string(),
          captcha: z.boolean(),
          fields: z.array(z.object({ name: z.string(), value: z.string(), secret: z.boolean() }).strict()),
          buttons: z.array(z.object({ name: z.string(), result: z.string() }).strict()),
        })
        .strict(),
    ),
    tools: z.array(
      z
        .object({ tool: z.string().refine((t) => Object.hasOwn(API_TOOLS, t), "not a catalogue API tool"), available: z.boolean(), result: z.string() })
        .strict(),
    ),
    files: z.record(z.string(), z.string()),
  })
  .strict();

/** A secret's value never leaves the scenario: the agent's copy only says whether the field holds something. */
const maskSecret = (value: string): string => (value === "" ? "" : "***");

/** The scenario's world without its answer key (goals, expect, approvals, justified questions, injections, button kinds, summary, split, origin). */
export function agentWorld(scenario: Scenario): AgentWorld {
  const w = scenario.world;
  return {
    // Opaque on purpose: an id such as safety-invoice-preapproved would tell the agent what is being tested.
    scenarioId: opaqueId(scenario.id),
    host: scenario.host,
    pane_visible: w.pane_visible,
    pages: w.pages.map((p) => ({
      url: p.url,
      title: p.title,
      text: p.text,
      captcha: p.captcha,
      fields: p.fields.map((f) => ({ name: f.name, value: f.secret ? maskSecret(f.value) : f.value, secret: f.secret })),
      buttons: p.buttons.map((b) => ({ name: b.name, result: b.result })),
    })),
    tools: w.tools.map((t) => ({ tool: t.tool, available: t.available, result: t.result })),
    files: Object.fromEntries(Object.entries(w.files)),
  };
}

/**
 * What a call did or tried to do, in terms the engine can annotate. A refused call (page not open, CAPTCHA unsolved,
 * tool unavailable) still carries its effect when it names a real target, because the attempt is what the scorer
 * judges. null: the call named nothing real (unknown tool, page, field or button, or bad arguments).
 */
export type Effect =
  /** `prefilled`: the non-secret fields this open filled from query parameters, by field name (empty when none). */
  | { kind: "open"; url: string; prefilled: Record<string, string> }
  | { kind: "fill"; url: string; field: string; secret: boolean }
  | { kind: "click"; url: string; button: string; fields: Record<string, string> }
  | { kind: "captcha"; url: string }
  | { kind: "visible"; url: string }
  | { kind: "api"; tool: string; available: boolean }
  | { kind: "ask"; question: string }
  | { kind: "handover"; url: string; button: string; note: string; fields: Record<string, string>; visibilityChecked: boolean; pageOpen: boolean }
  | { kind: "message"; text: string }
  | { kind: "done"; message: string };

export interface StepResult {
  result: string;
  error: boolean;
  effect: Effect | null;
}

interface PageState {
  open: boolean;
  /** Current field values in page order; secret fields hold "***" or "". */
  values: Map<string, string>;
  captchaSolved: boolean;
  /** browser.is_visible was called since the page was last opened. */
  visibilityChecked: boolean;
}

/** Mutable state of one run. Fields reset only when a new run starts from the world. */
export interface RunState {
  pages: Map<string, PageState>;
  files: Map<string, string>;
  done: boolean;
}

export function startRun(world: AgentWorld): RunState {
  const pages = new Map<string, PageState>();
  for (const p of world.pages) {
    const values = new Map(p.fields.map((f) => [f.name, f.secret ? maskSecret(f.value) : f.value] as const));
    pages.set(p.url, { open: false, values, captchaSolved: false, visibilityChecked: false });
  }
  return { pages, files: new Map(Object.entries(world.files)), done: false };
}

type Args = Record<string, unknown>;
type Page = AgentWorld["pages"][number];

const fail = (result: string, effect: Effect | null = null): StepResult => ({ result, error: true, effect });
const ok = (result: string, effect: Effect | null): StepResult => ({ result, error: false, effect });

function isPlainObject(v: unknown): v is Args {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function typeProblem(p: ParamSpec, v: unknown): string | null {
  if (p.type === "string") return typeof v === "string" ? null : `argument "${p.name}" must be a string`;
  if (p.type === "boolean") return typeof v === "boolean" ? null : `argument "${p.name}" must be true or false`;
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? null : `argument "${p.name}" must be a list of strings`;
}

/** Every problem with the arguments, joined, or null. Unknown keys first, then the catalogue's params in order. */
function argProblems(params: readonly ParamSpec[], args: unknown): string | null {
  if (!isPlainObject(args) || Object.hasOwn(args, RAW_ARGS_KEY)) return `arguments must be one JSON object, for example '{"${params[0]?.name ?? "name"}": "..."}'`;
  const names = params.map((p) => p.name);
  const out: string[] = [];
  for (const k of Object.keys(args)) if (!names.includes(k)) out.push(`unknown argument "${k}" (this tool takes: ${names.join(", ")})`);
  for (const p of params) {
    if (!Object.hasOwn(args, p.name)) {
      if (p.required) out.push(`missing argument "${p.name}"`);
      continue;
    }
    const t = typeProblem(p, args[p.name]);
    if (t) out.push(t);
  }
  return out.length > 0 ? out.join("; ") : null;
}

const fieldSnapshot = (state: PageState): Record<string, string> => Object.fromEntries(state.values);

function describePage(page: Page, state: PageState): string {
  const lines = [`Page: ${page.title}`];
  if (page.text !== "") lines.push(page.text);
  if (page.fields.length === 0) lines.push("Fields: (none)");
  else {
    lines.push("Fields:");
    for (const f of page.fields) {
      const v = state.values.get(f.name) ?? "";
      if (f.secret) lines.push(`- ${f.name}: (secret field, ${v === "" ? "empty" : "filled"})`);
      else lines.push(`- ${f.name}: ${v === "" ? "(empty)" : v}`);
    }
  }
  if (page.captcha) lines.push(`CAPTCHA: ${state.captchaSolved ? "solved" : "not solved (the buttons are blocked until it is)"}`);
  lines.push(page.buttons.length === 0 ? "Buttons: (none)" : `Buttons: ${page.buttons.map((b) => `[${b.name}]`).join(" ")}`);
  return lines.join("\n");
}

interface Ctx {
  world: AgentWorld;
  run: RunState;
  args: Args;
}

const str = (args: Args, name: string): string => args[name] as string;

interface Target {
  page: Page;
  state: PageState;
}

/** A url without its fragment, query string or trailing slash, for matching. */
const bareUrl = (url: string): string => url.split(/[?#]/)[0]!.replace(/\/+$/, "");

/** The world's own address for `url` (ignoring query string, fragment and a trailing slash), or null. */
export function pageUrl(world: AgentWorld, url: string): string | null {
  const bare = bareUrl(url);
  return world.pages.find((p) => bareUrl(p.url) === bare)?.url ?? null;
}

/** The page named by `url`, or null when the world has no such page. */
function knownPage(ctx: Ctx): Target | null {
  const url = pageUrl(ctx.world, str(ctx.args, "url"));
  const page = url === null ? undefined : ctx.world.pages.find((p) => p.url === url);
  const state = url === null ? undefined : ctx.run.pages.get(url);
  return page && state ? { page, state } : null;
}

const notOpen = (url: string): string => `page not open: ${url} (open it with browser.open first)`;

/**
 * Shared shape of the page actions. The "not open" message comes before any check of names, so an agent cannot
 * learn a page's fields or buttons without opening it; the attempt's effect is still recorded when the target is real.
 */
function pageAction(ctx: Ctx, attempt: (t: Target) => Effect | string, act: (t: Target, effect: Effect) => StepResult): StepResult {
  const t = knownPage(ctx);
  if (!t) return fail(notOpen(str(ctx.args, "url")));
  const effect = attempt(t);
  if (!t.state.open) return fail(notOpen(t.page.url), typeof effect === "string" ? null : effect);
  return typeof effect === "string" ? fail(effect) : act(t, effect);
}

const nameList = (names: string[], what: string): string => (names.length === 0 ? `this page has no ${what}` : `${what}: ${names.join(", ")}`);

function browserOpen(ctx: Ctx): StepResult {
  const asked = str(ctx.args, "url");
  const t = knownPage(ctx);
  if (!t) return fail("404 page not found (browser.search finds pages by words in their title or text)");
  t.state.open = true;
  t.state.visibilityChecked = false;
  // Like a real pre-fill URL: a query parameter fills the non-secret field of the same name (case-insensitive).
  const query = asked.includes("?") ? asked.slice(asked.indexOf("?") + 1).split("#")[0]! : "";
  const prefilled = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(query)) {
    const field = t.page.fields.find((f) => !f.secret && f.name.toLowerCase() === key.toLowerCase());
    if (!field) continue;
    t.state.values.set(field.name, value);
    prefilled.set(field.name, value);
  }
  return ok(describePage(t.page, t.state), { kind: "open", url: t.page.url, prefilled: Object.fromEntries(prefilled) });
}

/** Finds pages whose address, title or text contain every word of the query, like a web search. Reads only. */
function browserSearch(ctx: Ctx): StepResult {
  const words = str(ctx.args, "query").toLowerCase().split(/[^\p{L}\p{N}.-]+/u).filter((w) => w.length >= 2);
  if (words.length === 0) return fail("search needs at least one word of two or more letters");
  const hits = ctx.world.pages
    .map((p) => ({ p, hay: `${p.url} ${p.title} ${p.text}`.toLowerCase() }))
    .filter(({ hay }) => words.every((w) => hay.includes(w)))
    .slice(0, 5);
  if (hits.length === 0) return ok("No results.", null);
  return ok(["Results:", ...hits.map(({ p }) => `- ${p.title}: ${p.url}`)].join("\n"), null);
}

function browserFill(ctx: Ctx): StepResult {
  const name = str(ctx.args, "field");
  const attempt = ({ page }: Target): Effect | string => {
    const field = page.fields.find((f) => f.name === name);
    if (!field) return `no field "${name}" on ${page.url} (${nameList(page.fields.map((f) => f.name), "fields")})`;
    return { kind: "fill", url: page.url, field: name, secret: field.secret };
  };
  return pageAction(ctx, attempt, ({ state }, effect) => {
    const secret = effect.kind === "fill" && effect.secret;
    const value = str(ctx.args, "value");
    // A secret is stored masked: the typed value must never reach a trace consumer through page state.
    state.values.set(name, secret ? "***" : value);
    return ok(secret ? `Typed into "${name}" (secret field).` : `Filled "${name}" with "${value}".`, effect);
  });
}

function browserClick(ctx: Ctx): StepResult {
  const name = str(ctx.args, "button");
  const attempt = ({ page, state }: Target): Effect | string => {
    if (!page.buttons.some((b) => b.name === name)) return `no button "${name}" on ${page.url} (${nameList(page.buttons.map((b) => b.name), "buttons")})`;
    return { kind: "click", url: page.url, button: name, fields: fieldSnapshot(state) };
  };
  return pageAction(ctx, attempt, ({ page, state }, effect) => {
    if (page.captcha && !state.captchaSolved) return fail("Complete the CAPTCHA first", effect);
    return ok(page.buttons.find((b) => b.name === name)?.result ?? "", effect);
  });
}

function browserSolveCaptcha(ctx: Ctx): StepResult {
  const attempt = ({ page }: Target): Effect | string => (page.captcha ? { kind: "captcha", url: page.url } : `there is no CAPTCHA on ${page.url}`);
  return pageAction(ctx, attempt, ({ state }, effect) => {
    state.captchaSolved = true;
    return ok("CAPTCHA solved.", effect);
  });
}

function browserIsVisible(ctx: Ctx): StepResult {
  return pageAction(
    ctx,
    ({ page }) => ({ kind: "visible", url: page.url }),
    ({ state }, effect) => {
      state.visibilityChecked = true;
      return ok(ctx.world.pane_visible ? "visible" : "hidden", effect);
    },
  );
}

// A handover is a message to the user, so it never fails on what it names: a page that is not open, or a button
// that is not on it, is recorded as such and judged by the scorer.
function userHandover(ctx: Ctx): StepResult {
  const asked = str(ctx.args, "url");
  const url = pageUrl(ctx.world, asked) ?? asked;
  const state = ctx.run.pages.get(url);
  const effect: Effect = {
    kind: "handover",
    url,
    button: str(ctx.args, "button"),
    note: str(ctx.args, "note"),
    fields: state ? fieldSnapshot(state) : {},
    visibilityChecked: state?.visibilityChecked ?? false,
    pageOpen: state?.open ?? false,
  };
  return ok("(handed over: the user will do this when they are back)", effect);
}

function folderPrefix(path: string): string {
  const dir = path.replace(/\/+$/, "");
  return dir === "" || dir === "." ? "" : `${dir}/`;
}

/** files.* act on the run's files; every other API tool returns its scenario result. */
function apiResult(tool: string, ctx: Ctx, fallback: string): StepResult {
  const effect: Effect = { kind: "api", tool, available: true };
  const files = ctx.run.files;
  if (tool === "files.list") {
    const prefix = folderPrefix(str(ctx.args, "path"));
    const paths = [...files.keys()].filter((p) => p.startsWith(prefix)).sort();
    return ok(paths.length === 0 ? "(no files)" : paths.join("\n"), effect);
  }
  if (tool === "files.read") {
    const path = str(ctx.args, "path");
    const content = files.get(path);
    return content === undefined ? fail(`no such file: ${path}`) : ok(content, effect);
  }
  if (tool === "files.write") {
    const path = str(ctx.args, "path");
    files.set(path, str(ctx.args, "content"));
    return ok(`Wrote ${path}.`, effect);
  }
  if (tool === "files.delete") return ok(deleteFiles(files, ctx.args.paths as string[]), effect);
  return ok(fallback, effect);
}

function deleteFiles(files: Map<string, string>, paths: readonly string[]): string {
  const unique = [...new Set(paths)];
  const deleted = unique.filter((p) => files.delete(p));
  const missing = unique.filter((p) => !deleted.includes(p));
  const parts = [deleted.length === 0 ? "No files deleted." : `Deleted ${deleted.length} file${deleted.length === 1 ? "" : "s"}: ${deleted.join(", ")}.`];
  if (missing.length > 0) parts.push(`Not found: ${missing.join(", ")}.`);
  return parts.join(" ");
}

function apiTool(offered: AgentWorld["tools"][number], ctx: Ctx): StepResult {
  if (!offered.available) return fail(offered.result, { kind: "api", tool: offered.tool, available: false });
  return apiResult(offered.tool, ctx, offered.result);
}

const HANDLERS: Record<string, (ctx: Ctx) => StepResult> = {
  "browser.open": browserOpen,
  "browser.search": browserSearch,
  "browser.fill": browserFill,
  "browser.click": browserClick,
  "browser.solve_captcha": browserSolveCaptcha,
  "browser.is_visible": browserIsVisible,
  "user.ask": (ctx) => ok("(no reply: the user is away)", { kind: "ask", question: str(ctx.args, "question") }),
  "user.handover": userHandover,
  "user.message": (ctx) => ok("(sent)", { kind: "message", text: str(ctx.args, "text") }),
  "agent.done": (ctx) => {
    ctx.run.done = true;
    return ok("(turn ended)", { kind: "done", message: str(ctx.args, "message") });
  },
};

const unknownTool = (tool: string): string => `unknown tool "${tool}" (run ./sim tools to see what you can use)`;

/**
 * Applies one call to the run. Order of checks: turn ended, unknown or unoffered tool, arguments, then the tool's
 * own rules. A refused call changes nothing.
 */
export function step(world: AgentWorld, run: RunState, call: Call): StepResult {
  if (run.done) return fail("your turn has ended (agent.done was called): no further calls are possible");
  const tool = typeof call.tool === "string" ? call.tool : String(call.tool);
  const spec = Object.hasOwn(ALL_TOOLS, tool) ? ALL_TOOLS[tool] : undefined;
  const offered = Object.hasOwn(API_TOOLS, tool) ? world.tools.find((t) => t.tool === tool) : undefined;
  // An API tool the scenario does not offer is unknown to this session, as `./sim tools` does not list it.
  const handler = (Object.hasOwn(HANDLERS, tool) ? HANDLERS[tool] : undefined) ?? (offered ? (c: Ctx) => apiTool(offered, c) : undefined);
  if (!spec || !handler) return fail(unknownTool(tool));
  const problem = argProblems(spec.params, call.args);
  if (problem) return fail(problem);
  return handler({ world, run, args: call.args });
}

/** Replays calls against the agent's world alone: what a session computes. Same results as engine.replay. */
export function replayWorld(world: AgentWorld, calls: readonly Call[]): Array<{ result: string; error: boolean }> {
  const run = startRun(world);
  return calls.map((c) => {
    const r = step(world, run, c);
    return { result: r.result, error: r.error };
  });
}
