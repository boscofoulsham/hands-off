// Threat categories the scanner maps findings to: the OWASP Agentic Skills Top 10, version
// 1.0-2026 (an OWASP Incubator project). Kept as data in one place so the ids can be updated if
// the list changes. Titles are from https://owasp.github.io/www-project-agentic-skills-top-10/top10.html
// (accessed 2026-12-09). Only AST01's detail page was opened during research; the other entries
// link to the list page rather than to detail-page URLs that were not verified.

export const CATEGORY_VERSION = "OWASP Agentic Skills Top 10 v1.0-2026";

export interface Category {
  id: string;
  title: string;
  url: string;
}

const LIST_URL = "https://owasp.github.io/www-project-agentic-skills-top-10/top10.html";

export const CATEGORIES: readonly Category[] = [
  { id: "AST01", title: "Malicious Skills", url: "https://owasp.github.io/www-project-agentic-skills-top-10/ast01.html" },
  { id: "AST02", title: "Supply Chain Compromise", url: LIST_URL },
  { id: "AST03", title: "Over-Privileged Skills", url: LIST_URL },
  { id: "AST04", title: "Insecure Metadata", url: LIST_URL },
  { id: "AST05", title: "Untrusted External Instructions", url: LIST_URL },
  { id: "AST06", title: "Weak Isolation", url: LIST_URL },
  { id: "AST07", title: "Update Drift", url: LIST_URL },
  { id: "AST08", title: "Poor Scanning", url: LIST_URL },
  { id: "AST09", title: "No Governance", url: LIST_URL },
  { id: "AST10", title: "Cross-Platform Reuse", url: LIST_URL },
];

const BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

export function categoryById(id: string): Category | undefined {
  return BY_ID.get(id);
}
