/**
 * The shared AI-Q taxonomy (v2), read from taxonomy/taxonomy_v2.json at the repo root: the same file
 * the extractor, the checker and the picker read, copied word for word from Asad's
 * "AI-Q Risk Taxonomy: Source of Truth (v2)". Code must not keep its own wording of these definitions.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type TaxonomyV2Domain = { n: number; name: string; one_line: string; definition: string; test: string; includes: string; excludes: string; examples: string };
export type TaxonomyV2 = { version: string; domains: TaxonomyV2Domain[]; tiebreaks: { close_call: string; choose: string; not: string; rule: string }[]; categories: { name: string; stored: string; definition: string; test: string }[] };

let cached: TaxonomyV2 | null = null;

export function taxonomyV2(): TaxonomyV2 {
  if (cached) return cached;
  // src/config and dist/config are both three levels below the repo root.
  const here = dirname(fileURLToPath(import.meta.url));
  const path = process.env.AIRI_TAXONOMY_PATH || resolve(here, "../../../taxonomy/taxonomy_v2.json");
  cached = JSON.parse(readFileSync(path, "utf8")) as TaxonomyV2;
  return cached;
}

export function renderDomainsForPrompt(): string {
  return taxonomyV2().domains.map((d) => `${d.n}. ${d.name}: ${d.definition} Test: ${d.test}`).join("\n");
}
