import type {
  CatalogueAgentAffinity,
  CatalogRiskMatch,
} from "./riskCatalogMatch.service.js";

/** Final catalogue mapping size. Applied only after every agent list is combined. */
export const CATALOGUE_AGGREGATE_LIMIT = 5;

/** One catalogue agent's full returned mapping list. */
export type CatalogueAgentResult = {
  agentId: string;
  matches: CatalogRiskMatch[];
};

type Occurrence = {
  agentId: string;
  affinityPercent: number;
  match: CatalogRiskMatch;
};

type RiskBucket = {
  riskId: string;
  occurrences: Occurrence[];
};

/**
 * Affinity the agent returned for this row.
 * `affinityScore` is the affinity field. Legacy rows store that percent on
 * `accuracyPercent` and leave `affinityScore` unset.
 */
export function catalogueAffinityPercent(match: CatalogRiskMatch): number | null {
  if (typeof match.affinityScore === "number" && Number.isFinite(match.affinityScore)) {
    return match.affinityScore;
  }
  if (typeof match.accuracyPercent === "number" && Number.isFinite(match.accuracyPercent)) {
    return match.accuracyPercent;
  }
  return null;
}

function compareRiskId(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true, sensitivity: "base" });
}

export type CatalogueRankedRisk = {
  riskId: string;
  riskName: string;
  affinities: CatalogueAgentAffinity[];
  occurrenceCount: number;
  averageAffinityPercent: number;
  rank: number;
  selected: boolean;
};

type RankedBucket = {
  bucket: RiskBucket;
  average: number;
  riskName: string;
};

function rankCatalogueBuckets(agents: CatalogueAgentResult[]): RankedBucket[] {
  const buckets = new Map<string, RiskBucket>();

  agents.forEach((agent, agentIndex) => {
    const agentId = agent.agentId.trim() || `agent-${agentIndex + 1}`;
    for (const match of agent.matches ?? []) {
      const riskId = match.riskId.trim();
      const affinityPercent = catalogueAffinityPercent(match);
      if (!riskId || affinityPercent == null) continue;
      const bucket = buckets.get(riskId) ?? { riskId, occurrences: [] };
      bucket.occurrences.push({ agentId, affinityPercent, match });
      buckets.set(riskId, bucket);
    }
  });

  return [...buckets.values()]
    .map((bucket) => {
      const sum = bucket.occurrences.reduce(
        (total, item) => total + item.affinityPercent,
        0,
      );
      const representative = bucket.occurrences.reduce((best, item) =>
        item.affinityPercent > best.affinityPercent ? item : best,
      );
      return {
        bucket,
        average: sum / bucket.occurrences.length,
        riskName: representative.match.title?.trim() || bucket.riskId,
      };
    })
    .sort((left, right) => {
      if (right.average !== left.average) return right.average - left.average;
      return compareRiskId(left.bucket.riskId, right.bucket.riskId);
    });
}

function aggregatedMatch(entry: RankedBucket, rank: number): CatalogRiskMatch {
  const representative = entry.bucket.occurrences.reduce((best, item) =>
    item.affinityPercent > best.affinityPercent ? item : best,
  );
  const agentAffinities: CatalogueAgentAffinity[] = entry.bucket.occurrences.map((item) => ({
    agentId: item.agentId,
    affinityPercent: item.affinityPercent,
  }));
  const rounded = Math.round(entry.average);
  const aggregated: CatalogRiskMatch = {
    ...representative.match,
    riskId: entry.bucket.riskId,
    accuracyPercent: rounded,
    affinityScore: rounded,
    affinityRank: rank,
    averageAffinityPercent: rounded,
    agentAffinities,
  };
  if (entry.bucket.occurrences.some((item) => item.match.selected === true)) {
    aggregated.selected = true;
  }
  return aggregated;
}

/**
 * Full ranking for every unique risk, plus which rows fall inside the top five.
 * The average uses only agents that returned the risk.
 */
export function inspectCatalogueAggregation(
  agents: CatalogueAgentResult[],
  limit = CATALOGUE_AGGREGATE_LIMIT,
): CatalogueRankedRisk[] {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : CATALOGUE_AGGREGATE_LIMIT;
  return rankCatalogueBuckets(agents).map((entry, index) => ({
    riskId: entry.bucket.riskId,
    riskName: entry.riskName,
    affinities: entry.bucket.occurrences.map((item) => ({
      agentId: item.agentId,
      affinityPercent: item.affinityPercent,
    })),
    occurrenceCount: entry.bucket.occurrences.length,
    averageAffinityPercent: Math.round(entry.average),
    rank: index + 1,
    selected: index < cap,
  }));
}

/**
 * Combine every agent's catalogue mappings, average affinity per unique risk,
 * and return the top five.
 *
 * A risk missing from an agent is left out of that risk's average. It is not
 * treated as 0%, and the denominator is the number of returned rows, not the
 * number of agents. Equal averages are ordered by catalogue risk id so the
 * ranking does not depend on which agent returned the row first.
 */
export function aggregateCatalogueRiskMappings(
  agents: CatalogueAgentResult[],
  limit = CATALOGUE_AGGREGATE_LIMIT,
): CatalogRiskMatch[] {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : CATALOGUE_AGGREGATE_LIMIT;
  return rankCatalogueBuckets(agents)
    .slice(0, cap)
    .map((entry, index) => aggregatedMatch(entry, index + 1));
}
