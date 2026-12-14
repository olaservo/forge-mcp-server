import { readFileSync } from "node:fs";

/** The rules of a two-player draft in words: what `skills/forge-drafter/drafts/<variant>.md` says between its title and the next heading. */
export function draftRules(variant: string): string {
  const text = readFileSync(new URL(`../skills/forge-drafter/drafts/${variant}.md`, import.meta.url), "utf8");
  const rules = /^# .*\r?\n([\s\S]*?)(?:^## |(?![\s\S]))/m.exec(text)?.[1] ?? "";
  return rules.trim().replace(/\s+/g, " ");
}
