// Skill folders that are symbolic links. findSkillDirs skips them silently (it uses lstat), but
// some agents follow symlinked skill folders, so lint and scan report them instead.

import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** Names of direct children of `root` that are symlinks to directories (none if root is a skill). */
export function symlinkedSkillFolders(root: string): string[] {
  const abs = resolve(root);
  try {
    if (!existsSync(abs) || !statSync(abs).isDirectory() || existsSync(join(abs, "SKILL.md"))) return [];
    const out: string[] = [];
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith(".")) continue;
      const p = join(abs, name);
      try {
        if (!lstatSync(p).isSymbolicLink()) continue;
        // A dangling link or a link to a file is reported too: the platform may resolve it differently.
        let isDir = true;
        try {
          isDir = statSync(p).isDirectory();
        } catch {
          isDir = true;
        }
        if (isDir) out.push(name);
      } catch {
        // Entry vanished while listing; ignore.
      }
    }
    return out;
  } catch {
    return [];
  }
}
