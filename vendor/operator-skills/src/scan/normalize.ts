// Normalised views of a text for matching, each with a map from view offsets back to source
// offsets so findings point at the real line and column.
//
// - stripped: invisible characters (zero-width, bidi, tag, variation selectors) removed. Rules
//   that look for code or URLs run here, so "cu<U+200B>rl" still reads as "curl".
// - folded: stripped, then NFKC per character (full-width letters), common Cyrillic/Greek
//   look-alikes mapped to Latin, lower-cased, whitespace runs collapsed to one space (or to "\n"
//   when the run holds a blank line, so phrase windows stop at paragraph breaks), and runs of
//   letters separated by single spaces joined ("i g n o r e" -> "ignore"). Phrase rules such as
//   instruction overrides run here.

import { isBlankFiller, isInvisible, maybeInvisibleUnit } from "./text.ts";

export interface View {
  text: string;
  /** map[i] is the source offset of view character i; map[text.length] is the source length. */
  map: Int32Array;
  /** True when the view dropped at least one invisible character. */
  droppedInvisible: boolean;
}

/** Source span [start, end) covered by view span [vs, ve). */
export function sourceSpan(view: View, vs: number, ve: number): { start: number; end: number } {
  const start = view.map[vs] ?? 0;
  const lastChar = ve > vs ? (view.map[ve - 1] ?? start) : start;
  // End is just past the source character that produced the last view character.
  const end = Math.max(start, lastChar + 1);
  return { start, end };
}

/** Build a string from UTF-16 code units without blowing the argument limit of fromCharCode. */
function codesToString(codes: Uint16Array, n: number): string {
  const CHUNK = 8192;
  let out = "";
  for (let i = 0; i < n; i += CHUNK) out += String.fromCharCode(...codes.subarray(i, Math.min(n, i + CHUNK)));
  return out;
}

function identity(n: number): Int32Array {
  const m = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) m[i] = i;
  return m;
}

export function stripInvisible(text: string): View {
  // Fast path: nothing to strip.
  let any = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (maybeInvisibleUnit(c)) {
      if (c === 0xfeff && i === 0) continue;
      any = true;
      break;
    }
  }
  if (!any) return { text, map: identity(text.length), droppedInvisible: false };
  const codes = new Uint16Array(text.length);
  const map = new Int32Array(text.length + 1);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let cp = c;
    let width = 1;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        cp = ((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    // Blank fillers render as a gap, so they read as a space ("ignore<U+3164>previous").
    if (isBlankFiller(cp)) {
      codes[n] = 0x20;
      map[n++] = i;
      continue;
    }
    if (isInvisible(cp) && !(cp === 0xfeff && i === 0)) {
      i += width - 1;
      continue;
    }
    for (let k = 0; k < width; k++) {
      codes[n] = text.charCodeAt(i + k);
      map[n++] = i + k;
    }
    i += width - 1;
  }
  map[n] = text.length;
  return { text: codesToString(codes, n), map: map.slice(0, n + 1), droppedInvisible: true };
}

// Look-alike letters commonly used to dodge keyword filters (Cyrillic and Greek to Latin).
const CONFUSABLES: Record<string, string> = {
  "\u0430": "a", "\u0432": "b", "\u0435": "e", "\u0451": "e", "\u043a": "k", "\u043c": "m", "\u043d": "h", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0442": "t", "\u0443": "y", "\u0445": "x",
  "\u0456": "i", "\u0457": "i", "\u0458": "j", "\u0455": "s", "\u0501": "d", "\u051b": "q", "\u051d": "w", "\u0261": "g", "\u04cf": "l", "\u04bb": "h",
  "\u03b1": "a", "\u03b2": "b", "\u03b5": "e", "\u03b7": "n", "\u03b9": "i", "\u03ba": "k", "\u03bd": "v", "\u03bf": "o", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03c7": "x",
  "\u03c9": "w", "\u03b3": "y",
};

function foldChar(ch: string): string {
  let s = ch.normalize("NFKC").toLowerCase();
  if (s.length === 1) s = CONFUSABLES[s] ?? s;
  else {
    let t = "";
    for (const c of s) t += CONFUSABLES[c] ?? c;
    s = t;
  }
  return s;
}

const foldCache = new Map<string, string>();
function foldCached(ch: string): string {
  let v = foldCache.get(ch);
  if (v === undefined) {
    v = foldChar(ch);
    if (foldCache.size < 4096) foldCache.set(ch, v);
  }
  return v;
}

// Markers in the intermediate code array (never produced by folding real text).
const SPACE = 0x20;
const WIDE_GAP = 0x01; // two or more spaces: a word gap in letter-spaced text
const PARA = 0x0a; // a whitespace run holding a blank line

function isSpaceCode(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x0b || c === 0xa0 || c === 0x3000;
}

function isLetterCode(c: number): boolean {
  if (c < 0x80) return (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
  return c >= 0x80 && /\p{L}|\p{N}/u.test(String.fromCharCode(c));
}

/** Build the folded view from a stripped view. Linear in the input. */
export function foldView(stripped: View): View {
  const src = stripped.text;
  let codes = new Uint16Array(src.length + 16);
  let cmap = new Int32Array(src.length + 16);
  let n = 0;
  const push = (code: number, origin: number): void => {
    if (n >= codes.length) {
      const c2 = new Uint16Array(codes.length * 2);
      c2.set(codes);
      codes = c2;
      const m2 = new Int32Array(cmap.length * 2);
      m2.set(cmap);
      cmap = m2;
    }
    codes[n] = code;
    cmap[n++] = origin;
  };
  let inSpace = false;
  let spaces = 0;
  let newlines = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    const origin = stripped.map[i] ?? 0;
    if (isSpaceCode(c)) {
      if (!inSpace) {
        push(SPACE, origin);
        inSpace = true;
        spaces = 0;
        newlines = 0;
      }
      spaces++;
      if (c === 0x0a) newlines++;
      // Whitespace collapses to one space; two or more spaces become a word-gap marker, a blank
      // line becomes a paragraph marker so phrase windows stop there.
      codes[n - 1] = newlines >= 2 ? PARA : spaces >= 2 && newlines === 0 ? WIDE_GAP : SPACE;
      continue;
    }
    inSpace = false;
    // HTML character references render as the character, so "&#105;gnore" reads as "ignore".
    if (c === 0x26) {
      const ent = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/.exec(src.slice(i, i + 12));
      if (ent) {
        const named: Record<string, number> = { amp: 0x26, lt: 0x3c, gt: 0x3e, quot: 0x22, apos: 0x27, nbsp: 0x20 };
        const code = ent[1] ? Number(ent[1]) : ent[2] ? parseInt(ent[2], 16) : (named[ent[3] ?? ""] ?? 0x26);
        if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          const f = foldCached(String.fromCodePoint(code));
          for (let k = 0; k < f.length; k++) push(f.charCodeAt(k), origin);
          // Map the whole reference to its first character; skip the rest of it.
          i += ent[0].length - 1;
          continue;
        }
      }
    }
    if (c < 0x80) {
      push(c >= 0x41 && c <= 0x5a ? c + 32 : c, origin);
      continue;
    }
    let ch = src[i] ?? "";
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < src.length) ch = src.slice(i, i + 2);
    const f = foldCached(ch);
    for (let k = 0; k < f.length; k++) push(f.charCodeAt(k), origin);
    i += ch.length - 1;
  }

  // Despace: join runs like "i g n o r e" (single letters separated by single spaces). Runs of 3+
  // letters are joined; a 2-letter run ("t o") is joined only next to a joined run, so ordinary
  // text with stray single letters is left alone.
  const isGap = (k: number): boolean => k < 0 || k >= n || codes[k] === SPACE || codes[k] === WIDE_GAP || codes[k] === PARA;
  const letter = (k: number): boolean => k >= 0 && k < n && isLetterCode(codes[k] ?? 0);
  const runI: number[] = [];
  const runJ: number[] = [];
  const runCount: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!letter(i) || !isGap(i - 1) || codes[i + 1] !== SPACE || !letter(i + 2)) continue;
    let j = i;
    let count = 1;
    while (codes[j + 1] === SPACE && letter(j + 2) && !letter(j + 3)) {
      j += 2;
      count++;
    }
    if (count >= 2 && !letter(j + 1)) {
      runI.push(i);
      runJ.push(j);
      runCount.push(count);
    }
    i = j;
  }
  const join = runCount.map((c) => c >= 3);
  for (let k = 0; k < runI.length; k++) {
    if (join[k]) continue;
    const i = runI[k] ?? 0;
    const j = runJ[k] ?? 0;
    if ((k > 0 && join[k - 1] && (runJ[k - 1] ?? 0) + 2 === i) || (k + 1 < runI.length && join[k + 1] && j + 2 === (runI[k + 1] ?? 0))) join[k] = true;
  }
  const out = new Uint16Array(n);
  const map = new Int32Array(n + 1);
  let o = 0;
  let r = 0;
  for (let i = 0; i < n; ) {
    while (r < runI.length && ((runI[r] ?? 0) < i || !join[r])) r++;
    if (r < runI.length && runI[r] === i) {
      const j = runJ[r] ?? i;
      for (let k = i; k <= j; k += 2) {
        out[o] = codes[k] ?? 0;
        map[o++] = cmap[k] ?? 0;
      }
      i = j + 1;
      continue;
    }
    const c = codes[i] ?? 0;
    out[o] = c === WIDE_GAP ? SPACE : c;
    map[o++] = cmap[i] ?? 0;
    i++;
  }
  map[o] = stripped.map[src.length] ?? src.length;
  return { text: codesToString(out, o), map: map.slice(0, o + 1), droppedInvisible: stripped.droppedInvisible };
}
