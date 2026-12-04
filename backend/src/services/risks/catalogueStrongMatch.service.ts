import { z } from "zod";
import {
  primaryAlignmentScore,
  secondaryAlignmentScore,
} from "../../config/riskTaxonomyMap.js";
import {
  loadCatalogRows,
  normalizeToCatalogDomain,
  type CatalogCacheRow,
} from "./riskCatalogMatch.service.js";

/** Primary category is 90% of the taxonomy match. Secondary class is 10%. */
export const PRIMARY_MATCH_WEIGHT = 0.9;
export const SECONDARY_MATCH_WEIGHT = 0.1;

/**
 * Exact primary alignment is 1, so an exact primary scores 90 even when the
 * secondary class is missing. A merely related primary cannot clear this.
 */
export const STRONG_MATCH_MIN_PERCENT = 80;

const SHORTLIST_LIMIT = 12;
const TOP_MATCHES = 5;

export type CatalogueStrongMatchInput = {
  domain: string;
  title: string;
  description: string;
  primaryRisk: string;
  secondaryRisk: string;
  intent?: string;
};

export type CatalogueStrongMatch = {
  riskId: string;
  title: string;
  domain: string;
  intent: string;
  description: string;
  primaryRisk: string;
  secondaryRisk: string;
  primaryPercent: number;
  secondaryPercent: number;
  domainPercent: number;
  intentPercent: number;
  descriptionPercent: number;
  titlePercent: number;
  /** 90% primary + 10% secondary. */
  matchPercent: number;
  reasoning: string;
};

const llmSchema = z.object({
  matches: z.array(
    z.object({
      risk_id: z.string().min(1),
      strong_match: z.boolean(),
      strength: z.number().min(0).max(100),
      reasoning: z.string(),
    }),
  ),
});

type ScoredRow = CatalogueStrongMatch;

function sameDomain(extracted: string, catalog: string): boolean {
  const left = normalizeToCatalogDomain(extracted) ?? extracted.trim();
  const right = normalizeToCatalogDomain(catalog) ?? catalog.trim();
  return left.length > 0 && left.toLowerCase() === right.toLowerCase();
}

function tokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4),
  );
}

function overlapPercent(left: string, right: string): number {
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) {
    if (b.has(word)) shared += 1;
  }
  return Math.round((shared / a.size) * 100);
}

function labelPercent(left: string, right: string): number {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 100;
  return overlapPercent(a, b);
}

/** Domain must agree. The percent is 90% primary alignment and 10% secondary. */
export function scoreCatalogueTaxonomy(
  extracted: { domain: string; primaryRisk: string; secondaryRisk: string },
  catalog: { domain: string; primaryRisk: string; secondaryRisk: string },
): { domainMatch: boolean; primaryPercent: number; secondaryPercent: number; matchPercent: number } {
  const domainMatch = sameDomain(extracted.domain, catalog.domain);
  const primaryPercent = Math.round(
    primaryAlignmentScore(extracted.primaryRisk, catalog.primaryRisk) * 100,
  );
  const secondaryPercent = Math.round(
    secondaryAlignmentScore(extracted.secondaryRisk, catalog.secondaryRisk) * 100,
  );
  const matchPercent = Math.round(
    PRIMARY_MATCH_WEIGHT * primaryPercent + SECONDARY_MATCH_WEIGHT * secondaryPercent,
  );
  return { domainMatch, primaryPercent, secondaryPercent, matchPercent };
}

/**
 * Primary is compared first and must be an exact match. Secondary is next.
 * Domain, intent, description, and title then separate those strongest rows.
 */
export function compareExtractedToCatalogue(
  extracted: CatalogueStrongMatchInput,
  catalog: {
    domain: string;
    primaryRisk: string;
    secondaryRisk: string;
    intent: string;
    description: string;
    title: string;
  },
): Omit<CatalogueStrongMatch, "riskId" | "reasoning"> {
  const taxonomy = scoreCatalogueTaxonomy(extracted, catalog);
  return {
    title: catalog.title,
    domain: catalog.domain,
    intent: catalog.intent,
    description: catalog.description,
    primaryRisk: catalog.primaryRisk,
    secondaryRisk: catalog.secondaryRisk,
    primaryPercent: taxonomy.primaryPercent,
    secondaryPercent: taxonomy.secondaryPercent,
    domainPercent: taxonomy.domainMatch ? 100 : 0,
    intentPercent: labelPercent(extracted.intent ?? "", catalog.intent),
    descriptionPercent: overlapPercent(extracted.description, catalog.description),
    titlePercent: overlapPercent(extracted.title, catalog.title),
    matchPercent: taxonomy.matchPercent,
  };
}

function rankStrongest(a: ScoredRow, b: ScoredRow): number {
  return (
    b.primaryPercent - a.primaryPercent ||
    b.secondaryPercent - a.secondaryPercent ||
    b.domainPercent - a.domainPercent ||
    b.intentPercent - a.intentPercent ||
    b.descriptionPercent - a.descriptionPercent ||
    b.titlePercent - a.titlePercent ||
    a.riskId.localeCompare(b.riskId)
  );
}

function scoreRow(input: CatalogueStrongMatchInput, row: CatalogCacheRow): ScoredRow | null {
  const riskId = (row.riskId ?? "").trim();
  if (!riskId) return null;
  const compared = compareExtractedToCatalogue(input, {
    domain: row.domains ?? "",
    primaryRisk: row.primaryRisk ?? "",
    secondaryRisk: row.secondaryRisks ?? "",
    intent: row.intent ?? "",
    description: [row.description, row.executiveSummary].filter(Boolean).join(" ").trim(),
    title: row.riskTitle ?? "",
  });
  if (compared.primaryPercent < 100) return null;
  return { ...compared, riskId, reasoning: "" };
}

// Catalogue mapping LLM commented out. The strongest catalogue row is chosen
// from risk_mappings scores, not from a model.
// const SYSTEM_PROMPT = `You compare one extracted AI risk with catalogue rows from risk_mappings.
//
// Compare primary risk first. Only an exact primary is a strong match. Then compare secondary risk. Then use domain, intent, description, and risk title to decide which of those rows are stronger. Return the strongest 5 risk ids. If fewer than 5 rows are real matches, return fewer. Do not invent a risk id.
//
// Return ONLY JSON:
// {"matches":[{"risk_id":"...","strong_match":true,"strength":0,"reasoning":"<=30 words"}]}
// Use each risk_id verbatim. Order from strongest to weakest. strength is 0-100.`;
//
// function buildUserPrompt(input: CatalogueStrongMatchInput, rows: ScoredRow[]): string { ... }
//
// let client: BedrockRuntimeClient | null = null;
// function getClient(): BedrockRuntimeClient { ... }

function parseLlmMatches(
  raw: string,
  allowed: Set<string>,
): Map<string, { strength: number; reasoning: string }> | null {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const result = llmSchema.safeParse(parsed);
  if (!result.success) return null;
  const kept = new Map<string, { strength: number; reasoning: string }>();
  for (const row of result.data.matches) {
    if (!row.strong_match || !allowed.has(row.risk_id) || kept.has(row.risk_id)) continue;
    kept.set(row.risk_id, {
      strength: Math.round(row.strength),
      reasoning: row.reasoning.trim(),
    });
    if (kept.size >= TOP_MATCHES) break;
  }
  return kept;
}

// Catalogue mapping LLM commented out.
// async function askModel(input: CatalogueStrongMatchInput, rows: ScoredRow[]): Promise<string> {
//   const response = await getClient().send(
//     new InvokeModelCommand({
//       modelId: JUDGE_MODEL_ID,
//       contentType: "application/json",
//       accept: "application/json",
//       body: JSON.stringify({
//         anthropic_version: "bedrock-2023-05-31",
//         max_tokens: 1200,
//         temperature: 0,
//         system: SYSTEM_PROMPT,
//         messages: [{ role: "user", content: buildUserPrompt(input, rows) }],
//       }),
//     }),
//   );
//   const decoded = JSON.parse(new TextDecoder().decode(response.body)) as {
//     content?: Array<{ text?: string }>;
//   };
//   return (decoded.content ?? [])
//     .map((block) => block.text ?? "")
//     .join("")
//     .trim();
// }

/**
 * Compare the extracted risk with risk_mappings. Primary must be the strongest
 * match, then secondary, then domain, intent, description, and title.
 * Returns at most five risk ids.
 */
export async function matchStrongCatalogueRisks(
  input: CatalogueStrongMatchInput,
  options?: {
    rows?: CatalogCacheRow[];
    complete?: (input: CatalogueStrongMatchInput, rows: ScoredRow[]) => Promise<string>;
  },
): Promise<CatalogueStrongMatch[]> {
  const domain = normalizeToCatalogDomain(input.domain) ?? input.domain.trim();
  if (!domain || !input.primaryRisk.trim()) return [];

  const catalog = options?.rows ?? (await loadCatalogRows());
  const exactPrimary = catalog
    .map((row) => scoreRow({ ...input, domain }, row))
    .filter((row): row is ScoredRow => row != null);
  if (exactPrimary.length === 0) return [];

  const sameDomain = exactPrimary.filter((row) => row.domainPercent === 100);
  const pool = (sameDomain.length > 0 ? sameDomain : exactPrimary).sort(rankStrongest);
  const shortlist = pool.slice(0, SHORTLIST_LIMIT);
  const top = shortlist.slice(0, TOP_MATCHES);

  // Catalogue mapping LLM commented out (`askModel`). Tests may still inject `complete`.
  const complete = options?.complete;
  let selected: Map<string, { strength: number; reasoning: string }> | null = null;
  if (complete) {
    try {
      selected = parseLlmMatches(
        await complete(input, shortlist),
        new Set(shortlist.map((row) => row.riskId)),
      );
    } catch {
      selected = null;
    }
  }

  const ordered =
    selected == null || selected.size === 0
      ? top
      : [
          ...top.filter((row) => selected.has(row.riskId)),
          ...top.filter((row) => !selected.has(row.riskId)),
        ].slice(0, TOP_MATCHES);

  return ordered
    .map((row) => ({
      ...row,
      reasoning:
        selected?.get(row.riskId)?.reasoning ??
        "Strongest primary match, then secondary, domain, intent, description, and title.",
    }))
    .sort((a, b) => {
      const left = selected?.get(a.riskId)?.strength;
      const right = selected?.get(b.riskId)?.strength;
      if (left != null && right != null && left !== right) return right - left;
      return rankStrongest(a, b);
    });
}

export type ExtractedTextCatalogueMatch = {
  /** The extracted text the primary risk, domain, and risk were scored against. */
  text: string;
  primaryRisk: string;
  domain: string;
  riskId: string;
};

function sameLabel(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sameMappedDomain(left: string, right: string): boolean {
  const a = normalizeToCatalogDomain(left) ?? left.trim();
  const b = normalizeToCatalogDomain(right) ?? right.trim();
  return a.length > 0 && a.toLowerCase() === b.toLowerCase();
}

const TEXT_MATCH_STOP = new Set([
  "about",
  "after",
  "also",
  "because",
  "been",
  "being",
  "from",
  "have",
  "into",
  "more",
  "other",
  "that",
  "their",
  "there",
  "these",
  "this",
  "through",
  "when",
  "which",
  "with",
  "would",
]);

/** Catalogue wording, without short or generic words. */
function catalogueTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4 && !TEXT_MATCH_STOP.has(word)),
  );
}

/**
 * Overlap of the catalogue row's own words with the extracted text.
 * shared² / catalogue size favors rows that both overlap a lot and are
 * mostly present in the article, so a short generic row does not win on
 * coverage alone.
 */
function textMatchScore(article: Set<string>, row: CatalogCacheRow): number {
  const catalog = catalogueTokens(
    [row.riskTitle, row.description, row.executiveSummary, row.technicalDescription]
      .filter(Boolean)
      .join(" "),
  );
  if (article.size === 0 || catalog.size === 0) return 0;
  let shared = 0;
  for (const word of catalog) {
    if (article.has(word)) shared += 1;
  }
  if (shared === 0) return 0;
  return (shared * shared) / catalog.size;
}

type TextScoredRisk = {
  riskId: string;
  primaryRisk: string;
  domain: string;
  score: number;
};

const LABEL_SAMPLE = 5;

/**
 * Strongest label from the extracted text. Only the closest catalogue rows
 * for each label count, so a large label does not win by size alone.
 */
function strongestLabel(
  ranked: TextScoredRisk[],
  labelOf: (row: TextScoredRisk) => string,
): string {
  const totals = new Map<string, { total: number; count: number }>();
  for (const row of ranked) {
    const label = labelOf(row);
    const current = totals.get(label) ?? { total: 0, count: 0 };
    if (current.count >= LABEL_SAMPLE) continue;
    current.total += row.score;
    current.count += 1;
    totals.set(label, current);
  }
  let best = "";
  let bestScore = -1;
  const rankedLabels = [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [label, score] of rankedLabels) {
    if (score.total > bestScore) {
      best = label;
      bestScore = score.total;
    }
  }
  return best;
}

/**
 * Score the full extracted text against risk_mappings.
 * Primary risk and domain are chosen separately from that text, then the
 * strongest risk id is the best row that still has both of those values.
 */
export async function matchExtractedTextToCatalogue(
  text: string,
  options?: { rows?: CatalogCacheRow[] },
): Promise<ExtractedTextCatalogueMatch | null> {
  const article = catalogueTokens(text);
  if (article.size === 0) return null;
  const catalog = options?.rows ?? (await loadCatalogRows());

  const ranked = catalog
    .map((row) => {
      const riskId = (row.riskId ?? "").trim();
      const primaryRisk = (row.primaryRisk ?? "").trim();
      const domain = (row.domains ?? "").trim();
      if (!riskId || !primaryRisk || !domain) return null;
      const score = textMatchScore(article, row);
      if (score <= 0) return null;
      return { riskId, primaryRisk, domain, score };
    })
    .filter((row): row is TextScoredRisk => row != null)
    .sort((a, b) => b.score - a.score || a.riskId.localeCompare(b.riskId));

  if (ranked.length === 0) return null;

  const primaryRisk = strongestLabel(ranked, (row) => row.primaryRisk);
  const domain = strongestLabel(ranked, (row) => normalizeToCatalogDomain(row.domain) ?? row.domain);
  const strongest = ranked.find(
    (row) =>
      sameLabel(row.primaryRisk, primaryRisk) &&
      sameMappedDomain(row.domain, domain),
  );

  return {
    text,
    primaryRisk,
    domain,
    riskId: strongest?.riskId ?? "",
  };
}
