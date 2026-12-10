// Folder hygiene: symlinks, stray OS/editor files, files that look like secrets, and scripts that
// SKILL.md never mentions.

import type { Finding } from "../../types.ts";
import { BEST, SPEC, finding, relFile, type LintRule } from "../util.ts";

export const symlink: LintRule = {
  id: "lint/symlink",
  description: "Symbolic link inside the skill",
  defaultSeverity: "error",
  rationale:
    "Symlinks are not followed by skillcheck, are dropped or followed inconsistently by zip tools and platforms (Codex follows symlinked skill folders), and can point at files outside the skill such as ~/.ssh. Copy the file in instead.",
  source: SPEC,
  check(skill, root) {
    return skill.symlinks.map((p) => finding(this, skill, relFile(skill, root, p), "symbolic link in the skill; replace it with the real file"));
  },
};

const STRAY_BASENAME = /^(?:\.DS_Store|Thumbs\.db|ehthumbs\.db|desktop\.ini|\.directory|Icon\r|\._.+|.+~|.+\.(?:swp|swo|tmp|bak|orig|rej))$/;
const STRAY_DIR = /(?:^|\/)(?:__pycache__|node_modules|\.git|\.idea|\.vscode|\.pytest_cache|\.mypy_cache|\.venv|venv)\//;

export const strayFile: LintRule = {
  id: "lint/stray-file",
  description: "Stray OS, editor or build file (.DS_Store, __pycache__, *.swp, node_modules)",
  defaultSeverity: "info",
  rationale: "Junk files bloat the upload and can leak local paths or state; they are not part of the skill.",
  source: "skillcheck",
  check(skill, root) {
    const out: Finding[] = [];
    const reportedDirs = new Set<string>();
    for (const f of skill.files) {
      const dir = STRAY_DIR.exec(f.path);
      if (dir) {
        const d = f.path.slice(0, (dir.index ?? 0) + dir[0].length);
        if (!reportedDirs.has(d)) {
          reportedDirs.add(d);
          out.push(finding(this, skill, relFile(skill, root, d.replace(/\/$/, "")), `stray folder ${d} should not ship with the skill`));
        }
        continue;
      }
      const base = f.path.slice(f.path.lastIndexOf("/") + 1);
      if (STRAY_BASENAME.test(base) || /\.py[co]$/.test(base)) {
        out.push(finding(this, skill, relFile(skill, root, f.path), `stray file ${base} should not ship with the skill`));
      }
    }
    return out;
  },
};

const SENSITIVE =
  /^(?:\.env(?!\.(?:example|sample|template|dist)$)(?:\..+)?|.+\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\.json)?|service[-_]account.*\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|secrets?\.(?:json|ya?ml|toml))$/i;

export const sensitiveFile: LintRule = {
  id: "lint/sensitive-file",
  description: "File that looks like a secret (.env, private key, credentials.json)",
  defaultSeverity: "warning",
  rationale: "A skill is shared as a folder or zip; credentials inside it are published with it (Snyk: 10.9% of ClawHub skills had hard-coded keys). .env.example and similar templates are allowed.",
  source: "skillcheck",
  check(skill, root) {
    return skill.files
      .filter((f) => SENSITIVE.test(f.path.slice(f.path.lastIndexOf("/") + 1)))
      .map((f) => finding(this, skill, relFile(skill, root, f.path), `${f.path} looks like a secret or credential file; do not ship it`));
  },
};

export const scriptUnreferenced: LintRule = {
  id: "lint/script-unreferenced",
  description: "Script in scripts/ that SKILL.md never mentions",
  defaultSeverity: "info",
  rationale: "Best practices: make clear whether Claude should run a script or read it; a script SKILL.md never names is either dead weight or run by something else.",
  source: BEST,
  check(skill, root) {
    if (!skill.raw) return [];
    return skill.files
      .filter((f) => f.path.startsWith("scripts/") && !/(?:^|\/)(?:__init__\.py|README(?:\.md)?|\.gitkeep)$/.test(f.path))
      .filter((f) => !skill.raw.includes(f.path) && !skill.raw.includes(f.path.slice(f.path.lastIndexOf("/") + 1)))
      .map((f) => finding(this, skill, relFile(skill, root, f.path), `${f.path} is not mentioned in SKILL.md; say when to run it`));
  },
};

export const FILE_RULES: LintRule[] = [symlink, strayFile, sensitiveFile, scriptUnreferenced];
