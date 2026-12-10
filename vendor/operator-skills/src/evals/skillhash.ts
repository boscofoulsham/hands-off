// A content hash of a skill folder: sorted relative paths plus file bytes. Used to tie committed run
// files to the exact skill they measured, so an edited skill cannot keep an old number.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

function walk(root: string, rel: string, out: string[]): void {
  for (const name of readdirSync(join(root, rel)).sort()) {
    const r = rel === "" ? name : `${rel}/${name}`;
    if (lstatSync(join(root, r)).isDirectory()) walk(root, r, out);
    else out.push(r);
  }
}

/** sha256 over every file (symlinks hash their target text), in sorted path order, with paths and lengths framed. */
export function skillFolderSha256(dir: string): string {
  const files: string[] = [];
  walk(dir, "", files);
  files.sort();
  const h = createHash("sha256");
  for (const f of files) {
    const st = lstatSync(join(dir, f));
    const bytes = st.isSymbolicLink() ? Buffer.from(`symlink:${readlinkSync(join(dir, f))}`) : readFileSync(join(dir, f));
    h.update(`${f}\0${bytes.length}\0`);
    h.update(bytes);
    h.update("\0");
  }
  return h.digest("hex");
}
