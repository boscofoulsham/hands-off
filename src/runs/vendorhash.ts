// The vendored operator-skills source must be exactly what SHA256SUMS lists: no file changed, missing or added.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const VENDOR_DIR = "vendor/operator-skills";

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

/** Problems with SHA256SUMS lines (bad format, a path listed twice) and the parsed sums. */
function parseSums(text: string): { sums: Map<string, string>; problems: string[] } {
  const sums = new Map<string, string>();
  const problems: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (!m) problems.push(`SHA256SUMS line ${i + 1} is not "<sha256>  <path>"`);
    else if (sums.has(m[2] as string)) problems.push(`SHA256SUMS lists ${m[2]} twice`);
    else sums.set(m[2] as string, m[1] as string);
  });
  return { sums, problems };
}

/** One problem per difference between vendor/operator-skills/src and its SHA256SUMS. Empty when they match exactly. */
export function vendorHashProblems(root: string): { problems: string[]; files: number } {
  const base = join(root, VENDOR_DIR);
  const sumsPath = join(base, "SHA256SUMS");
  if (!existsSync(sumsPath) || !existsSync(join(base, "src"))) return { problems: [`${VENDOR_DIR}/SHA256SUMS or ${VENDOR_DIR}/src is missing`], files: 0 };
  const { sums, problems } = parseSums(readFileSync(sumsPath, "utf8"));
  const actual = new Map(filesUnder(join(base, "src")).map((f) => [relative(base, f).split(sep).join("/"), createHash("sha256").update(readFileSync(f)).digest("hex")]));
  for (const [path, hash] of sums) {
    const now = actual.get(path);
    if (now === undefined) problems.push(`${path}: listed in SHA256SUMS but missing`);
    else if (now !== hash) problems.push(`${path}: changed (sha256 ${now}, SHA256SUMS says ${hash})`);
  }
  for (const path of actual.keys()) if (!sums.has(path)) problems.push(`${path}: not listed in SHA256SUMS`);
  return { problems, files: actual.size };
}
