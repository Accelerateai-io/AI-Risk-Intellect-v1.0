import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cosineSimilarity } from "../aws/bedrockEmbeddings.service.js";
import type { CatalogCacheRow } from "./riskCatalogMatch.service.js";

export type RetrievalSummary = {
  overview: string;
  aiTechnology: string;
  intendedPurpose: string;
  actualIncident: string;
  failureMechanism: string;
  affectedParties: string;
  actualHarm: string;
  riskIndicators: string[];
  evidenceSentences: string[];
};

/**
 * Structured reading of one catalogue row. Built from the stored fields.
 * Regenerated only when the catalogue version changes.
 */
export type CatalogueRiskProfile = {
  riskId: string;
  title: string;
  domain: string;
  description: string;
  executiveSummary: string;
  technicalDescription: string;
  attackVector: string;
  observableIndicators: string;
  dataToIdentifyRisk: string;
  primaryRisk: string;
  secondaryRisks: string;
  scope: string;
  applicableScenarios: string;
  causes: string;
  consequences: string;
  boundaries: string;
  profileText: string;
};

export type CatalogueProfileCache = {
  version: string;
  profiles: CatalogueRiskProfile[];
};

const CACHE_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../data/catalogue-profiles.json",
);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "has", "have", "its", "not", "but", "can", "may", "into", "than", "when",
  "which", "their", "they", "them", "such", "also", "been", "being", "will",
  "would", "about", "through", "risk", "risks",
]);

let memory: CatalogueProfileCache | null = null;

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function matchingSentences(text: string, pattern: RegExp): string {
  return sentences(text).filter((sentence) => pattern.test(sentence)).join(" ");
}

export function catalogueVersion(rows: CatalogCacheRow[]): string {
  const parts = rows
    .map((row) =>
      [
        clean(row.riskId),
        clean(row.riskTitle),
        clean(row.domains),
        clean(row.description),
        clean(row.executiveSummary),
        clean(row.technicalDescription),
        clean(row.attackVector),
        clean(row.observableIndicators),
        clean(row.dataToIdentifyRisk),
        clean(row.primaryRisk),
        clean(row.secondaryRisks),
      ].join("\u001f"),
    )
    .sort();
  return createHash("sha256").update(parts.join("\u001e")).digest("hex");
}

export function buildCatalogueProfile(row: CatalogCacheRow): CatalogueRiskProfile | null {
  const riskId = clean(row.riskId);
  if (!riskId) return null;
  const description = clean(row.description);
  const executiveSummary = clean(row.executiveSummary);
  const technicalDescription = clean(row.technicalDescription);
  const attackVector = clean(row.attackVector);
  const observableIndicators = clean(row.observableIndicators);
  const dataToIdentifyRisk = clean(row.dataToIdentifyRisk);
  const full = [description, technicalDescription, executiveSummary].filter(Boolean).join(" ");
  const boundaries = matchingSentences(
    full,
    /\b(does not|do not|rather than|distinct from|excluding|except when|not merely|instead of|as opposed|other than)\b/i,
  );
  const profile: CatalogueRiskProfile = {
    riskId,
    title: clean(row.riskTitle),
    domain: clean(row.domains),
    description,
    executiveSummary,
    technicalDescription,
    attackVector,
    observableIndicators,
    dataToIdentifyRisk,
    primaryRisk: clean(row.primaryRisk),
    secondaryRisks: clean(row.secondaryRisks),
    scope: executiveSummary || sentences(description).slice(0, 2).join(" "),
    applicableScenarios: [observableIndicators, dataToIdentifyRisk].filter(Boolean).join(" "),
    causes: attackVector || matchingSentences(full, /\b(caused by|occurs when|arises|due to|because)\b/i),
    consequences: matchingSentences(
      full,
      /\b(harm|injury|loss|damage|mislead|over-?reli|penalty|liability|bias|breach|failure)\b/i,
    ),
    boundaries,
    profileText: "",
  };
  profile.profileText = [
    profile.title,
    profile.domain,
    profile.scope,
    profile.description,
    profile.technicalDescription,
    profile.causes,
    profile.consequences,
    profile.boundaries,
    profile.applicableScenarios,
    profile.primaryRisk,
    profile.secondaryRisks,
  ].filter(Boolean).join("\n");
  return profile;
}

export function buildCatalogueProfiles(rows: CatalogCacheRow[]): CatalogueRiskProfile[] {
  return rows.flatMap((row) => {
    const profile = buildCatalogueProfile(row);
    return profile ? [profile] : [];
  });
}

export async function loadCatalogueProfiles(rows: CatalogCacheRow[]): Promise<CatalogueProfileCache> {
  const version = catalogueVersion(rows);
  if (memory?.version === version) return memory;

  try {
    const raw = await readFile(CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw) as CatalogueProfileCache;
    if (parsed?.version === version && Array.isArray(parsed.profiles)) {
      memory = { version, profiles: parsed.profiles };
      return memory;
    }
  } catch {
    // Cache is absent or unreadable. Build it from the catalogue rows.
  }

  const profiles = buildCatalogueProfiles(rows);
  memory = { version, profiles };
  if (rows.length >= 20) {
    try {
      await mkdir(path.dirname(CACHE_FILE), { recursive: true });
      await writeFile(
        CACHE_FILE,
        JSON.stringify({ version, profiles }),
      );
    } catch {
      // The in-memory profiles still serve this process.
    }
  }
  return memory;
}

export function contentTokens(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return tokens.filter((token) => !STOP_WORDS.has(token));
}

export function catalogueTokenFrequency(profiles: CatalogueRiskProfile[]): Map<string, number> {
  const frequency = new Map<string, number>();
  for (const profile of profiles) {
    for (const token of new Set(contentTokens(profile.profileText))) {
      frequency.set(token, (frequency.get(token) ?? 0) + 1);
    }
  }
  return frequency;
}

function termWeight(
  token: string,
  weights: Map<string, number>,
  frequency: Map<string, number>,
  profileCount: number,
): number {
  const emphasis = weights.get(token) ?? 1;
  const documents = frequency.get(token) ?? 0;
  const specificity = Math.log((profileCount + 1) / (documents + 1)) + 1;
  return emphasis * specificity;
}

function coverage(
  queryTokens: string[],
  weights: Map<string, number>,
  doc: Set<string>,
  frequency: Map<string, number>,
  profileCount: number,
): number {
  let total = 0;
  let hit = 0;
  const seen = new Set<string>();
  for (const token of queryTokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    const weight = termWeight(token, weights, frequency, profileCount);
    total += weight;
    if (doc.has(token)) hit += weight;
  }
  return total === 0 ? 0 : hit / total;
}

export function retrievalQuery(summary: RetrievalSummary): {
  text: string;
  weights: Map<string, number>;
} {
  const parts = [
    { text: summary.failureMechanism, weight: 3 },
    { text: summary.actualIncident, weight: 3 },
    { text: summary.actualHarm, weight: 2 },
    { text: summary.intendedPurpose, weight: 2 },
    { text: summary.overview, weight: 1 },
    { text: summary.aiTechnology, weight: 1 },
    { text: summary.affectedParties, weight: 1 },
    { text: summary.riskIndicators.join(" "), weight: 1 },
    { text: summary.evidenceSentences.join(" "), weight: 1 },
  ];
  const weights = new Map<string, number>();
  for (const part of parts) {
    for (const token of contentTokens(part.text)) {
      weights.set(token, Math.max(weights.get(token) ?? 0, part.weight));
    }
  }
  return {
    text: parts.map((part) => part.text.trim()).filter(Boolean).join("\n"),
    weights,
  };
}

export const CATALOGUE_RETRIEVAL_POOL = 20;

/**
 * Semantic similarity against the stored catalogue embedding, plus lexical
 * overlap on the complete profile. Domain labels are not a filter.
 */
export function retrieveCatalogueCandidates(input: {
  rows: CatalogCacheRow[];
  profiles: CatalogueRiskProfile[];
  queryText: string;
  weights: Map<string, number>;
  queryEmbedding: number[] | null;
  limit?: number;
}): CatalogCacheRow[] {
  const limit = input.limit ?? CATALOGUE_RETRIEVAL_POOL;
  const byId = new Map(input.profiles.map((profile) => [profile.riskId, profile]));
  const queryTokens = contentTokens(input.queryText);
  const resolved = input.rows.flatMap((row) => {
    const riskId = clean(row.riskId);
    const profile = byId.get(riskId) ?? buildCatalogueProfile(row);
    return riskId && profile ? [{ row, profile, riskId }] : [];
  });
  const frequency = catalogueTokenFrequency(resolved.map((item) => item.profile));
  const profileCount = resolved.length;
  const ranked = resolved.map(({ row, profile, riskId }) => {
    const body = new Set(contentTokens(profile.profileText));
    const title = new Set(contentTokens(profile.title));
    const lexical = 0.15 * coverage(queryTokens, input.weights, title, frequency, profileCount)
      + 0.85 * coverage(queryTokens, input.weights, body, frequency, profileCount);
    const semantic = input.queryEmbedding
      && row.embedding
      && row.embedding.length === input.queryEmbedding.length
      ? cosineSimilarity(input.queryEmbedding, row.embedding)
      : null;
    const score = semantic == null ? lexical : (0.7 * Math.max(0, semantic)) + (0.3 * lexical);
    return { row, score, riskId };
  });
  ranked.sort((left, right) => right.score - left.score || left.riskId.localeCompare(right.riskId));
  return ranked.slice(0, limit).map((item) => item.row);
}

export function formatProfileForPrompt(profile: CatalogueRiskProfile): string {
  return [
    `${profile.riskId} | ${profile.title} | ${profile.domain}`,
    `Scope: ${profile.scope}`,
    `Description: ${profile.description}`,
    profile.technicalDescription ? `Technical description: ${profile.technicalDescription}` : "",
    profile.causes ? `Causes: ${profile.causes}` : "",
    profile.consequences ? `Consequences: ${profile.consequences}` : "",
    profile.boundaries ? `Boundaries: ${profile.boundaries}` : "",
    profile.applicableScenarios ? `Applicable scenarios: ${profile.applicableScenarios}` : "",
    `Primary: ${profile.primaryRisk}`,
    `Secondary: ${profile.secondaryRisks}`,
  ].filter(Boolean).join("\n");
}
