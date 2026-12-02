import {
  aggregateCatalogueRiskMappings,
  catalogueAffinityPercent,
} from "./catalogueAggregation.js";
import {
  ensureThreeEssences,
  proposeCatalogueEssences,
} from "./catalogueEssences.js";
import { embedText } from "../aws/bedrockEmbeddings.service.js";
import {
  buildCatalogueDebugReport,
  safeCatalogueAgentError,
  writeCatalogueAgentDebugReport,
  type CatalogueAgentExecution,
} from "./catalogueDebugLog.js";
import {
  findCatalogRiskMatches,
  type CatalogMatchInput,
  type CatalogRiskMatch,
} from "./riskCatalogMatch.service.js";

const AGENT_RESULT_LIMIT = 5;

/**
 * Each agent gets its own copy of the extracted risk and scores it the same way:
 * blended accuracy (embedding, evidence, taxonomy, and domain).
 * Nothing from another agent is included.
 */
function isolatedAgentQuery(query: CatalogMatchInput): CatalogMatchInput {
  return {
    ...query,
    keywordMatches: query.keywordMatches?.slice(),
    evidenceExcerpts: query.evidenceExcerpts?.slice(),
    riskEmbedding: query.riskEmbedding ? [...query.riskEmbedding] : query.riskEmbedding,
    limit: AGENT_RESULT_LIMIT,
    minAccuracyPercent: 0,
    affinitySignal: "blended",
  };
}

function copyAffinity(matches: CatalogRiskMatch[]): CatalogRiskMatch[] {
  return matches.map((match) => ({
    ...match,
    affinityScore: match.accuracyPercent,
  }));
}

/** Keep the selected-top-five affinity. The judge may adjust its own fields, not this percent. */
function keepSelectedAffinity(
  agreed: CatalogRiskMatch[],
  judged: CatalogRiskMatch[],
): CatalogRiskMatch[] {
  const byId = new Map(judged.map((match) => [match.riskId, match]));
  return agreed.map((match) => {
    const affinity = Math.round(
      match.averageAffinityPercent ?? match.affinityScore ?? match.accuracyPercent,
    );
    return {
      ...(byId.get(match.riskId) ?? match),
      accuracyPercent: affinity,
      affinityScore: affinity,
      averageAffinityPercent: affinity,
      affinityRank: match.affinityRank,
      agentAffinities: match.agentAffinities,
    };
  });
}

/** The strongest match in one agent's list is 100%. The rest are their share of it. */
function scaleAgentAffinitiesTo100(matches: CatalogRiskMatch[]): CatalogRiskMatch[] {
  let max = 0;
  for (const match of matches) {
    const percent = catalogueAffinityPercent(match) ?? 0;
    if (percent > max) max = percent;
  }
  if (max <= 0) return copyAffinity(matches);
  return matches.map((match) => {
    const percent = catalogueAffinityPercent(match) ?? 0;
    const scaled = Math.round((percent / max) * 100);
    return { ...match, accuracyPercent: scaled, affinityScore: scaled };
  });
}

async function runAgent(
  agentId: string,
  label: string,
  run: () => Promise<CatalogRiskMatch[]>,
): Promise<CatalogueAgentExecution> {
  const started = Date.now();
  try {
    const matches = await run();
    return {
      agentId,
      label,
      status: "ok",
      durationMs: Date.now() - started,
      error: null,
      matches,
    };
  } catch (err) {
    return {
      agentId,
      label,
      status: "error",
      durationMs: Date.now() - started,
      error: safeCatalogueAgentError(err),
      matches: [],
    };
  }
}

/**
 * Run three isolated catalogue agents on the same extracted risk. The extracted
 * understanding is split into three essences, and each agent scores with one
 * essence. Affinity is still combined per risk, then the optional judge runs once.
 */
export async function mapCatalogueRisks(input: {
  query: CatalogMatchInput;
  /** Three essences already written. When omitted, the model writes them. */
  essences?: string[];
  /** Replaces the essence call. Tests use this to avoid a model call. */
  proposeEssences?: (query: CatalogMatchInput) => Promise<string[]>;
  /** Replaces the embedding call. Tests use this to avoid a model call. */
  embed?: (text: string) => Promise<number[] | null>;
  /**
   * Optional replacement for the shared scorer. When set, every agent calls it
   * on its own; results are not copied from one agent to another.
   */
  selectBlended?: () => Promise<CatalogRiskMatch[]>;
  /** Replaces catalogue scoring for tests. Receives that agent's essence query. */
  score?: (query: CatalogMatchInput) => Promise<CatalogRiskMatch[]>;
  /** Applied once to the agreed top five, after the agents have scored. */
  judge?: (matches: CatalogRiskMatch[]) => Promise<CatalogRiskMatch[]>;
  debug?: { articleUrl: string; executionId: string } | null;
}): Promise<CatalogRiskMatch[]> {
  let proposed: string[] = [];
  if (!input.essences) {
    try {
      const propose = input.proposeEssences ?? proposeCatalogueEssences;
      proposed = await propose(input.query);
    } catch {
      proposed = [];
    }
  }
  const essences = ensureThreeEssences(input.essences ?? proposed, input.query);
  const embed = input.embed ?? embedText;

  const agents = await Promise.all(
    essences.map((essence, index) =>
      runAgent(`agent-${index + 1}`, essence, async () => {
        if (input.selectBlended) return scaleAgentAffinitiesTo100(await input.selectBlended());
        const score = input.score ?? findCatalogRiskMatches;
        const riskEmbedding = await embed(`${input.query.title} ${essence}`);
        return scaleAgentAffinitiesTo100(
          await score(
            isolatedAgentQuery({
              ...input.query,
              description: essence,
              domainContext: `${input.query.title} ${input.query.description}`.trim(),
              riskEmbedding: riskEmbedding ?? input.query.riskEmbedding,
            }),
          ),
        );
      }),
    ),
  );

  printAgentAffinities(agents);

  const agreed = aggregateCatalogueRiskMappings(agents);
  const judged = input.judge ? await input.judge(agreed) : agreed;
  const selected = keepSelectedAffinity(agreed, judged);
  if (input.debug) {
    const report = buildCatalogueDebugReport({
      articleUrl: input.debug.articleUrl,
      executionId: input.debug.executionId,
      agents,
    });
    await writeCatalogueAgentDebugReport(report);
  }
  return selected;
}

function printAgentAffinities(agents: CatalogueAgentExecution[]): void {
  const lines = ["[catalogue-agents]"];
  for (const agent of agents) {
    lines.push(`${agent.agentId} | ${agent.label}`);
    if (agent.matches.length === 0) {
      lines.push("  no risks");
      continue;
    }
    for (const match of agent.matches) {
      const affinity = catalogueAffinityPercent(match);
      lines.push(`  ${match.riskId} ${affinity ?? "—"}%`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}
