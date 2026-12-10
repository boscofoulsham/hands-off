// Packages skill folders as ZIP files for upload (for example to Claude.ai) and writes checksums.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createZip, type ZipEntry } from "./zip.ts";
import { findSkillDirs } from "../skill/parse.ts";

export interface DistZip {
  skill: string;
  path: string;
  bytes: number;
  files: number;
}

export interface DistResult {
  zips: DistZip[];
  /** Path of operator-skills-all.zip. */
  bundle: string;
  /** Path of SHA256SUMS. */
  sums: string;
}

export const BUNDLE_NAME = "operator-skills-all.zip";

function excluded(name: string): boolean {
  return name.startsWith(".") || name === "__pycache__";
}

/** Collect files of one skill folder, sorted by byte order of the path, as entries under `<skill>/`. */
function collect(skillDir: string, skill: string): ZipEntry[] {
  const out: ZipEntry[] = [];
  const walk = (abs: string, rel: string): void => {
    const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (excluded(name)) continue;
      const p = join(abs, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to package symlink: ${skill}/${r} (replace it with a real file or remove it)`);
      }
      if (st.isDirectory()) walk(p, r);
      else if (st.isFile()) out.push({ name: `${skill}/${r}`, data: readFileSync(p), mode: st.mode & 0o111 ? 0o755 : 0o644 });
    }
  };
  walk(skillDir, "");
  return out;
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function buildDist(skillsRoot: string, outDir: string): DistResult {
  const dirs = findSkillDirs(skillsRoot);
  if (dirs.length === 0) throw new Error(`no skill folders (folders holding SKILL.md) found under ${skillsRoot}`);
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });

  const zips: DistZip[] = [];
  const all: ZipEntry[] = [];
  const sumLines: { file: string; hash: string }[] = [];

  for (const dir of dirs) {
    const skill = dir.split(/[\\/]/).pop()!;
    const entries = collect(dir, skill);
    const buf = createZip(entries);
    const path = join(out, `${skill}.zip`);
    writeFileSync(path, buf);
    zips.push({ skill, path, bytes: buf.length, files: entries.length });
    sumLines.push({ file: `${skill}.zip`, hash: sha256(buf) });
    all.push(...entries);
  }

  const bundleBuf = createZip(all);
  const bundle = join(out, BUNDLE_NAME);
  writeFileSync(bundle, bundleBuf);
  sumLines.push({ file: BUNDLE_NAME, hash: sha256(bundleBuf) });

  sumLines.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const sums = join(out, "SHA256SUMS");
  writeFileSync(sums, sumLines.map((l) => `${l.hash}  ${l.file}\n`).join(""));

  return { zips, bundle, sums };
}
