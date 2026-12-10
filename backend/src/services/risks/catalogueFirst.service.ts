import {
  BedrockRuntimeClient,
  ConverseCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";
import { logger } from "../../logger/logger.js";
import { isBedrockProviderModelId } from "../../utils/bedrockModelId.js";
import { embedText } from "../aws/bedrockEmbeddings.service.js";
import {
  buildCatalogueProfiles,
  formatProfileForPrompt,
  loadCatalogueProfiles,
  retrieveCatalogueCandidates,
  retrievalQuery,
  type CatalogueRiskProfile,
} from "./catalogueProfiles.js";
import {
  loadCatalogRows,
  type CatalogCacheRow,
  type CatalogRiskMatch,
} from "./riskCatalogMatch.service.js";
import { inferenceConfigFor } from "../../utils/modelSampling.js";

/**
 * Catalogue-first mapping. Off unless CATALOGUE_FIRST is true / 1 / on.
 * This path never calls findCatalogRiskMatches or the Haiku catalogue judge.
 */
export function isCatalogueFirstEnabled(): boolean {
  const raw = process.env.CATALOGUE_FIRST?.trim().toLowerCase() ?? "";
  return raw === "true" || raw === "1" || raw === "on";
}

// export const CATALOGUE_REASON_CODES = [
//   "model_unsupported",
//   "model_call_failed",
//   "invalid_output",
//   "weak_shortlist",
//   "unsupported_pick",
//   "quote_not_found",
//   "no_catalogue_match",
// ] as const;
//
// export type CatalogueReasonCode = (typeof CATALOGUE_REASON_CODES)[number];

export type CatalogueReasonCode =
  | "model_unsupported"
  | "model_call_failed"
  | "invalid_output"
  | "weak_shortlist"
  | "unsupported_pick"
  | "quote_not_found"
  | "no_catalogue_match";

export type CatalogueCopiedFields = {
  domains: string;
  primaryRisk: string;
  secondaryRisks: string;
};

export type ArticleContentSummary = {
  overview: string;
  aiTechnology: string;
  intendedPurpose: string;
  actualIncident: string;
  failureMechanism: string;
  affectedParties: string;
  actualHarm: string;
  riskIndicators: string[];
  inferredDomain: string;
  evidenceSentences: string[];
  claimStatus: "allegation" | "reported_claim" | "confirmed_finding" | "mixed" | "unknown";
};

export type AffinityDimensions = {
  incidentSimilarity: number;
  failureMechanismSimilarity: number;
  harmSimilarity: number;
  domainRelevance: number;
  purposeContext: number;
};

/** Ordinal model score. Not a calibrated probability. */
export type AffinityRanking = {
  riskId: string;
  affinityScore: number;
  dimensions: AffinityDimensions;
  explanation: string;
  rank: number;
};

export type ReferenceEvaluation = {
  expectedRiskId: string;
  inTopFive: boolean;
  diagnostic: "expected_risk_not_in_shortlist" | null;
};

export type CatalogueFirstRecord = {
  enabled: true;
  status: "selected" | "needs_catalogue_review";
  reason: CatalogueReasonCode | "selected";
  selectedRiskId: string | null;
  shortlistedIds: string[];
  quote: string | null;
  intent: string | null;
  likelihood: number | null;
  impact: number | null;
  rationale: string | null;
  ownDomain: string | null;
  domainCheck: "match" | "mismatch" | null;
  copied: CatalogueCopiedFields | null;
  contentSummary: ArticleContentSummary | null;
  affinity: AffinityRanking[] | null;
  referenceEvaluation: ReferenceEvaluation | null;
  modelId: string;
};

/** Failure-only. Never copied onto a selected catalogue match. */
export type CatalogueQuoteNotFoundDiagnostic = {
  reason: "quote_not_found";
  attemptedSelectedRiskId: string;
  quote: string;
  quoteFoundInArticle: false;
  modelId: string;
  intent: string;
  likelihood: number;
  impact: number;
  ownDomain: string;
};

export function catalogueQuoteNotFoundLogFields(input: {
  diagnostic: CatalogueQuoteNotFoundDiagnostic;
  riskRecordId: string;
}) {
  return {
    event: "catalogue_first_quote_not_found",
    riskRecordId: input.riskRecordId,
    modelId: input.diagnostic.modelId,
    attemptedSelectedRiskId: input.diagnostic.attemptedSelectedRiskId,
    quote: input.diagnostic.quote,
    quoteFoundInArticle: input.diagnostic.quoteFoundInArticle,
  };
}

export function logCatalogueQuoteNotFound(input: {
  diagnostic: CatalogueQuoteNotFoundDiagnostic;
  riskRecordId: string;
}): void {
  logger.info(
    "Catalogue-first quote_not_found",
    catalogueQuoteNotFoundLogFields(input),
  );
}

export type CatalogueInvokeResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

export type CatalogueInvoker = (input: {
  system: string;
  prompt: string;
  modelId: string;
  maxTokens: number;
}) => Promise<CatalogueInvokeResult>;

const claimStatusSchema = z.enum([
  "allegation",
  "reported_claim",
  "confirmed_finding",
  "mixed",
  "unknown",
]);

const summarySchema = z.object({
  overview: z.string(),
  ai_technology: z.string(),
  intended_purpose: z.string(),
  actual_incident: z.string(),
  failure_mechanism: z.string(),
  affected_parties: z.string(),
  actual_harm: z.string(),
  risk_indicators: z.array(z.string()),
  inferred_domain: z.string(),
  evidence_sentences: z.array(z.string()),
  claim_status: claimStatusSchema,
});

const shortlistSchema = z.object({
  risk_ids: z.array(z.string()).length(5),
});

const affinityItemSchema = z.object({
  risk_id: z.string(),
  affinity_score: z.number().int().min(0).max(100),
  incident_similarity: z.number().int().min(0).max(5),
  failure_mechanism_similarity: z.number().int().min(0).max(5),
  harm_similarity: z.number().int().min(0).max(5),
  domain_relevance: z.number().int().min(0).max(5),
  purpose_context: z.number().int().min(0).max(5),
  explanation: z.string(),
});

const affinitySchema = z.object({
  rankings: z.array(affinityItemSchema).min(1),
});

const selectionSchema = z.object({
  risk_id: z.string().min(1),
  quote: z.string(),
  intent: z.string(),
  likelihood: z.number().int().min(0).max(5),
  impact: z.number().int().min(0).max(5),
  own_domain: z.string(),
  reason: z.string(),
});

const UNDERSTANDING_SYSTEM = `You explain the incident in one article before any catalogue is chosen.
Distinguish allegation, reported claim, and confirmed finding. Do not write a generic keyword summary.
Name the underlying failure mechanism. A mentioned symptom such as hallucination, inaccuracy, or an error rate is not itself the mechanism when the article is about marketing, disclosure, governance, deployment, consent, or misuse.
Return ONLY JSON:
{"overview":"","ai_technology":"","intended_purpose":"","actual_incident":"","failure_mechanism":"","affected_parties":"","actual_harm":"","risk_indicators":[""],"inferred_domain":"","evidence_sentences":[""],"claim_status":"allegation|reported_claim|confirmed_finding|mixed|unknown"}
inferred_domain is the AI risk domain the article supports, never the publisher's website domain. Use a catalogue domain name when one fits. Do not invent a new catalogue domain.
evidence_sentences are copied from the article. Say what happened, how the AI system was involved, what failed, and what harm resulted.`;

const SHORTLIST_SYSTEM = `You shortlist five catalogue risks for one article.
The article understanding is the evidence. Each candidate includes its complete description, scope, causes, consequences, and boundaries.
Choose the risks whose definitions explain the incident. Compare the actual incident mechanism, the risk definition and scope, technical symptoms versus the underlying risk, organisational conduct, actual harm, and inclusion or exclusion boundaries.
A shared word, a similar title, or a domain label is not enough. Hallucination, inaccuracy, or an error rate can be a symptom of a different risk, such as a misleading capability claim.
Do not drop a risk because its catalogue domain uses different wording from the article. Do not invent ids.
Return ONLY JSON: {"risk_ids":["RISK-1","RISK-2","RISK-3","RISK-4","RISK-5"]}
Exactly five ids, copied verbatim from the candidates.`;

const AFFINITY_SYSTEM = `You compare each shortlisted catalogue risk with the article understanding and that risk's complete description.
For similar candidates, separate the incident mechanism, the definition and scope, technical symptoms versus the underlying risk, organisational conduct, actual harm, and the stated boundaries.
Score each dimension from 0 to 5: incident similarity, failure mechanism, actual harm, domain relevance, and AI purpose.
Domain relevance scores how well the catalogue domain fits the incident. Different domain wording is not an automatic zero.
affinity_score is an ordinal rank aid from 0 to 100. It is not a probability and it is not a reason to ignore a closer mechanism.
Return ONLY JSON:
{"rankings":[{"risk_id":"","affinity_score":0,"incident_similarity":0,"failure_mechanism_similarity":0,"harm_similarity":0,"domain_relevance":0,"purpose_context":0,"explanation":""}]}
Include every shortlisted id once. explanation is one sentence on why this risk does or does not explain the incident.`;

const SELECTION_SYSTEM = `You select one catalogue risk for an article, or none.
You receive the article text, the article understanding, and five shortlisted risks with their complete descriptions.
Compare contextual relevance and the conflicts between similar candidates. Select the risk that best explains the incident mechanism.
The highest affinity score is not enough. Do not select a risk only because it shares words with the article.
Return NONE when no candidate's definition, scope, and boundaries adequately match. Never force a selection.
Return ONLY JSON:
{"risk_id":"RISK-1 or NONE","quote":"exact span from the article","intent":"","likelihood":1,"impact":1,"own_domain":"","reason":""}
When risk_id is not NONE, likelihood and impact are integers from 1 to 5.
risk_id must be one of the shortlisted ids, or NONE.
quote must be copied from the article text, not from the summary or the catalogue.
own_domain is the AI risk domain the article supports, not the publisher domain. Use an existing catalogue domain name. The selected row's catalogue domain stays authoritative if your domain wording differs.
reason is the supporting rationale from the article.`;

export function parseModelJson(raw: string): unknown | null {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Keep ids that exist in the catalogue. Order is preserved. Duplicates drop. */
export function validShortlistIds(
  ids: string[],
  catalogueIds: Set<string>,
): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed) || !catalogueIds.has(trimmed)) continue;
    seen.add(trimmed);
    kept.push(trimmed);
  }
  return kept;
}

export function parseContentSummary(
  raw: string,
): ArticleContentSummary | "invalid_output" {
  const parsed = parseModelJson(raw);
  const result = summarySchema.safeParse(parsed);
  if (!result.success) return "invalid_output";
  const row = result.data;
  return {
    overview: row.overview.trim(),
    aiTechnology: row.ai_technology.trim(),
    intendedPurpose: row.intended_purpose.trim(),
    actualIncident: row.actual_incident.trim(),
    failureMechanism: row.failure_mechanism.trim(),
    affectedParties: row.affected_parties.trim(),
    actualHarm: row.actual_harm.trim(),
    riskIndicators: row.risk_indicators.map((item) => item.trim()).filter(Boolean),
    inferredDomain: row.inferred_domain.trim(),
    evidenceSentences: row.evidence_sentences.map((item) => item.trim()).filter(Boolean),
    claimStatus: row.claim_status,
  };
}

export function parseShortlist(
  raw: string,
  catalogueIds: Set<string>,
): { ids: string[] } | "invalid_output" {
  const parsed = parseModelJson(raw);
  const result = shortlistSchema.safeParse(parsed);
  if (!result.success) return "invalid_output";
  return { ids: validShortlistIds(result.data.risk_ids, catalogueIds) };
}

export function rankAffinity(
  raw: string,
  shortlistedIds: string[],
): AffinityRanking[] | "invalid_output" {
  const parsed = parseModelJson(raw);
  const result = affinitySchema.safeParse(parsed);
  if (!result.success) return "invalid_output";
  const byId = new Map<string, z.infer<typeof affinityItemSchema>>();
  for (const item of result.data.rankings) {
    const id = item.risk_id.trim();
    if (!shortlistedIds.includes(id) || byId.has(id)) continue;
    byId.set(id, item);
  }
  if (shortlistedIds.some((id) => !byId.has(id))) return "invalid_output";
  const ordered = [...shortlistedIds].sort((left, right) => {
    const score = (byId.get(right)?.affinity_score ?? 0) - (byId.get(left)?.affinity_score ?? 0);
    if (score !== 0) return score;
    return shortlistedIds.indexOf(left) - shortlistedIds.indexOf(right);
  });
  return ordered.map((id, index) => {
    const item = byId.get(id)!;
    return {
      riskId: id,
      affinityScore: item.affinity_score,
      dimensions: {
        incidentSimilarity: item.incident_similarity,
        failureMechanismSimilarity: item.failure_mechanism_similarity,
        harmSimilarity: item.harm_similarity,
        domainRelevance: item.domain_relevance,
        purposeContext: item.purpose_context,
      },
      explanation: item.explanation.trim(),
      rank: index + 1,
    };
  });
}

/** Diagnostic only. It does not replace the review reason. */
export function referenceShortlistDiagnostic(
  shortlistedIds: string[],
  expectedRiskId: string | null | undefined,
): ReferenceEvaluation | null {
  const expected = expectedRiskId?.trim() ?? "";
  if (!expected) return null;
  const inTopFive = shortlistedIds.includes(expected);
  return {
    expectedRiskId: expected,
    inTopFive,
    diagnostic: inTopFive ? null : "expected_risk_not_in_shortlist",
  };
}

export function parseSelection(raw: string): z.infer<typeof selectionSchema> | "invalid_output" {
  const parsed = parseModelJson(raw);
  const result = selectionSchema.safeParse(parsed);
  if (!result.success) return "invalid_output";
  return result.data;
}

export function quoteFoundInArticle(quote: string, articleText: string): boolean {
  const needle = quote.replace(/\s+/g, " ").trim();
  if (!needle) return false;
  const hay = articleText.replace(/\s+/g, " ");
  return hay.includes(needle);
}

export function domainCheck(
  ownDomain: string,
  catalogueDomain: string,
): "match" | "mismatch" {
  const own = ownDomain.trim().toLowerCase();
  const catalogue = catalogueDomain.trim().toLowerCase();
  if (!own || !catalogue) return "mismatch";
  return own === catalogue ? "match" : "mismatch";
}

function copiedFrom(row: CatalogCacheRow): CatalogueCopiedFields {
  return {
    domains: (row.domains ?? "").trim(),
    primaryRisk: (row.primaryRisk ?? "").trim(),
    secondaryRisks: (row.secondaryRisks ?? "").trim(),
  };
}

function dimensionPercent(score: number): number {
  return Math.round((score / 5) * 100);
}

/** Incident, failure, harm, and purpose similarity, as a 0–100 description score. */
function descriptionAffinityPercent(dimensions: AffinityDimensions): number {
  const mean =
    (dimensions.incidentSimilarity +
      dimensions.failureMechanismSimilarity +
      dimensions.harmSimilarity +
      dimensions.purposeContext) /
    4;
  return dimensionPercent(mean);
}

function matchFromRow(row: CatalogCacheRow, reason: string): CatalogRiskMatch {
  const description = (row.description ?? "").trim() || (row.riskTitle ?? "").trim();
  return {
    riskId: (row.riskId ?? "").trim(),
    title: (row.riskTitle ?? "").trim() || "Untitled catalog risk",
    description: description.slice(0, 600) || "No description available.",
    domain: (row.domains ?? "").trim() || "—",
    accuracyPercent: 0,
    domainMatchPercent: 0,
    descriptionMatchPercent: 0,
    matchSummary: reason.trim(),
    selectionSource: "catalogue_first",
  };
}

/** Ranked shortlist. Affinity is stored on the three match-score fields the UI already reads. */
export function matchesFromAffinity(
  rows: CatalogCacheRow[],
  affinity: AffinityRanking[],
  selectedRiskId: string | null,
): CatalogRiskMatch[] {
  const byId = catalogueIndex(rows);
  return [...affinity]
    .sort((left, right) => left.rank - right.rank)
    .flatMap((item) => {
      const row = byId.get(item.riskId);
      if (!row) return [];
      return [{
        ...matchFromRow(row, item.explanation),
        accuracyPercent: item.affinityScore,
        domainMatchPercent: dimensionPercent(item.dimensions.domainRelevance),
        descriptionMatchPercent: descriptionAffinityPercent(item.dimensions),
        affinityScore: item.affinityScore,
        affinityRank: item.rank,
        selected: selectedRiskId != null && item.riskId === selectedRiskId,
      }];
    });
}

function reviewRecord(
  reason: CatalogueReasonCode,
  modelId: string,
  shortlistedIds: string[] = [],
): CatalogueFirstRecord {
  return {
    enabled: true,
    status: "needs_catalogue_review",
    reason,
    selectedRiskId: null,
    shortlistedIds,
    quote: null,
    intent: null,
    likelihood: null,
    impact: null,
    rationale: null,
    ownDomain: null,
    domainCheck: null,
    copied: null,
    contentSummary: null,
    affinity: null,
    referenceEvaluation: null,
    modelId,
  };
}

function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  return (inputTokens * 3 + outputTokens * 15) / 1_000_000;
}

let client: BedrockRuntimeClient | null = null;

function bedrockClient(): BedrockRuntimeClient {
  if (!client) {
    client = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
    });
  }
  return client;
}

export const defaultCatalogueInvoker: CatalogueInvoker = async ({
  system,
  prompt,
  modelId,
  maxTokens,
}) => {
  const started = Date.now();
  const response = await bedrockClient().send(
    new ConverseCommand({
      modelId,
      system: [{ text: system }],
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: inferenceConfigFor(modelId, maxTokens, 0),
    }),
  );
  const block = response.output?.message?.content?.find(
    (item) => "text" in item && typeof item.text === "string",
  );
  const text = block && "text" in block ? block.text ?? "" : "";
  return {
    text,
    inputTokens: response.usage?.inputTokens ?? 0,
    outputTokens: response.usage?.outputTokens ?? 0,
    latencyMs: Date.now() - started,
  };
};

type CatalogueCallName = "understanding" | "shortlist" | "affinity" | "selection";

async function callModel(
  invoke: CatalogueInvoker,
  input: {
    system: string;
    prompt: string;
    modelId: string;
    call: CatalogueCallName;
    maxTokens: number;
  },
): Promise<CatalogueInvokeResult | "model_call_failed"> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await invoke(input);
      logger.info("Catalogue-first model call", {
        call: input.call,
        provider: "bedrock",
        modelId: input.modelId,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        estimatedCostUsd: estimateCostUsd(result.inputTokens, result.outputTokens),
        latencyMs: result.latencyMs,
      });
      return result;
    } catch (err) {
      lastError = err;
      logger.warn("Catalogue-first model call failed", {
        call: input.call,
        attempt,
        message: (err as Error)?.message,
      });
    }
  }
  const message = (lastError as Error)?.message ?? "unknown error";
  logger.warn("Catalogue-first model_call_failed", {
    call: input.call,
    message,
  });
  process.stdout.write(`[catalogue-first] ${input.call} failed: ${message}\n`);
  return "model_call_failed";
}

type CatalogueCallTrace = {
  call: CatalogueCallName;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
};

type TerminalRisk = { riskId: string; title: string; domain: string };

function writeCatalogueFirstTerminal(input: {
  modelId: string;
  risks: TerminalRisk[];
  affinity: AffinityRanking[] | null;
  selectedRiskId: string | null;
  quote: string | null;
  domainCheck: "match" | "mismatch" | null;
  intent: string | null;
  likelihood: number | null;
  impact: number | null;
  calls: CatalogueCallTrace[];
}): void {
  const blank = "—";
  const line = (label: string, value: string) =>
    `${label.padEnd(16)}${value}`;
  const callLine = (call: CatalogueCallTrace | undefined, name: string) => {
    if (!call || call.latencyMs == null) return line(name, blank);
    return line(
      name,
      `${call.latencyMs} ms    input ${call.inputTokens ?? 0}    output ${call.outputTokens ?? 0}`,
    );
  };
  const named = (name: CatalogueCallName) => input.calls.find((call) => call.call === name);
  const understanding = named("understanding");
  const shortlist = named("shortlist");
  const affinity = named("affinity");
  const selection = named("selection");
  const affinityById = new Map((input.affinity ?? []).map((item) => [item.riskId, item]));
  const topFive = (input.affinity?.length
    ? [...input.risks].sort(
        (left, right) =>
          (affinityById.get(left.riskId)?.rank ?? 99) - (affinityById.get(right.riskId)?.rank ?? 99),
      )
    : input.risks
  ).slice(0, 5);
  const riskLine = (risk: TerminalRisk) => {
    const score = affinityById.get(risk.riskId);
    const affinityText = score ? ` | affinity ${score.affinityScore}` : "";
    return `${risk.riskId} | ${risk.title || blank} | ${risk.domain || blank}${affinityText}`;
  };
  const selected = topFive.find((risk) => risk.riskId === input.selectedRiskId)
    ?? input.risks.find((risk) => risk.riskId === input.selectedRiskId);
  const text = [
    "[catalogue-first]",
    line("Model ID", input.modelId || blank),
    "Top five",
    ...(topFive.length
      ? topFive.map((risk, index) => {
          const marker = risk.riskId === input.selectedRiskId ? "  <- selected" : "";
          return `  ${index + 1}) ${riskLine(risk)}${marker}`;
        })
      : [`  ${blank}`]),
    line(
      "Selected risk",
      input.selectedRiskId ? (selected ? riskLine(selected) : input.selectedRiskId) : blank,
    ),
    line("Quote", input.quote?.trim() || blank),
    line("Domain check", input.domainCheck || blank),
    line("Intent", input.intent?.trim() || blank),
    line("Likelihood", input.likelihood == null ? blank : String(input.likelihood)),
    line("Impact", input.impact == null ? blank : String(input.impact)),
    line("Latency", "time taken by each call"),
    callLine(understanding, "  understanding"),
    callLine(shortlist, "  shortlist"),
    callLine(affinity, "  affinity"),
    callLine(selection, "  selection"),
    line("Tokens", "input and output counts"),
    line(
      "  understanding",
      understanding && understanding.inputTokens != null
        ? `input ${understanding.inputTokens}    output ${understanding.outputTokens ?? 0}`
        : blank,
    ),
    line(
      "  shortlist",
      shortlist && shortlist.inputTokens != null
        ? `input ${shortlist.inputTokens}    output ${shortlist.outputTokens ?? 0}`
        : blank,
    ),
    line(
      "  affinity",
      affinity && affinity.inputTokens != null
        ? `input ${affinity.inputTokens}    output ${affinity.outputTokens ?? 0}`
        : blank,
    ),
    line(
      "  selection",
      selection && selection.inputTokens != null
        ? `input ${selection.inputTokens}    output ${selection.outputTokens ?? 0}`
        : blank,
    ),
    "",
  ].join("\n");
  process.stdout.write(`${text}\n`);
}

function catalogueIndex(rows: CatalogCacheRow[]): Map<string, CatalogCacheRow> {
  const map = new Map<string, CatalogCacheRow>();
  for (const row of rows) {
    const id = (row.riskId ?? "").trim();
    if (id) map.set(id, row);
  }
  return map;
}

export function formatContentSummary(summary: ArticleContentSummary): string {
  return [
    `Overview: ${summary.overview}`,
    `AI technology: ${summary.aiTechnology}`,
    `Intended purpose: ${summary.intendedPurpose}`,
    `Actual incident: ${summary.actualIncident}`,
    `Failure mechanism: ${summary.failureMechanism}`,
    `Affected parties: ${summary.affectedParties}`,
    `Actual harm: ${summary.actualHarm}`,
    `Risk indicators: ${summary.riskIndicators.join("; ")}`,
    `Inferred AI risk domain: ${summary.inferredDomain}`,
    `Claim status: ${summary.claimStatus}`,
    `Evidence: ${summary.evidenceSentences.join(" | ")}`,
  ].join("\n");
}

export function buildUnderstandingPrompt(articleText: string, overview: string): string {
  return [
    "ARTICLE TEXT",
    articleText.slice(0, 12_000),
    "",
    "EXTRACTED RISK OVERVIEW",
    overview.trim(),
  ].join("\n");
}

function profilesForRows(
  rows: CatalogCacheRow[],
  profiles: CatalogueRiskProfile[],
): CatalogueRiskProfile[] {
  const source = profiles.length > 0 ? profiles : buildCatalogueProfiles(rows);
  const byId = new Map(source.map((profile) => [profile.riskId, profile]));
  return rows.flatMap((row) => {
    const profile = byId.get((row.riskId ?? "").trim());
    return profile ? [profile] : [];
  });
}

export function buildShortlistPrompt(
  rows: CatalogCacheRow[],
  summary: ArticleContentSummary,
  profiles: CatalogueRiskProfile[] = [],
): string {
  const lines = [
    "ARTICLE UNDERSTANDING",
    formatContentSummary(summary),
    "",
    "RETRIEVED CANDIDATES",
    "Each description below is complete. Do not treat a missing tail as absent.",
  ];
  for (const profile of profilesForRows(rows, profiles)) {
    lines.push(formatProfileForPrompt(profile), "");
  }
  return lines.join("\n");
}

export function buildAffinityPrompt(input: {
  summary: ArticleContentSummary;
  rows: CatalogCacheRow[];
  profiles?: CatalogueRiskProfile[];
}): string {
  const lines = ["ARTICLE UNDERSTANDING", formatContentSummary(input.summary), "", "CANDIDATES"];
  const profiles = profilesForRows(input.rows, input.profiles ?? []);
  if (profiles.length > 0) {
    profiles.forEach((profile, index) => {
      lines.push(`${index + 1})`, formatProfileForPrompt(profile), "");
    });
    return lines.join("\n");
  }
  input.rows.forEach((row, index) => {
    lines.push(
      `${index + 1}) risk_id=${(row.riskId ?? "").trim()}`,
      `Title: ${(row.riskTitle ?? "").trim()}`,
      `Domain: ${(row.domains ?? "").trim()}`,
      `Description: ${(row.description ?? "").trim()}`,
    );
  });
  return lines.join("\n");
}

export function buildSelectionPrompt(input: {
  articleText: string;
  summary: ArticleContentSummary;
  rows: CatalogCacheRow[];
  affinity: AffinityRanking[];
  profiles?: CatalogueRiskProfile[];
}): string {
  const affinityById = new Map(input.affinity.map((item) => [item.riskId, item]));
  const lines = [
    "ARTICLE TEXT",
    input.articleText.slice(0, 12_000),
    "",
    "ARTICLE UNDERSTANDING",
    formatContentSummary(input.summary),
    "",
    "ARTICLE OVERVIEW",
    input.summary.overview,
    "",
    "SHORTLIST",
  ];
  const profiles = profilesForRows(input.rows, input.profiles ?? []);
  const profileById = new Map(profiles.map((profile) => [profile.riskId, profile]));
  input.rows.forEach((row, index) => {
    const id = (row.riskId ?? "").trim();
    const ranked = affinityById.get(id);
    const profile = profileById.get(id);
    lines.push(
      profile
        ? `${index + 1})\n${formatProfileForPrompt(profile)}`
        : [
            `${index + 1}) risk_id=${id}`,
            `Title: ${(row.riskTitle ?? "").trim()}`,
            `Domain: ${(row.domains ?? "").trim()}`,
            `Description: ${(row.description ?? "").trim()}`,
            `Primary: ${(row.primaryRisk ?? "").trim()}`,
            `Secondary: ${(row.secondaryRisks ?? "").trim()}`,
          ].join("\n"),
      `Affinity score: ${ranked?.affinityScore ?? ""}`,
      `Affinity rank: ${ranked?.rank ?? ""}`,
      `Affinity explanation: ${ranked?.explanation ?? ""}`,
      `Dimensions: incident ${ranked?.dimensions.incidentSimilarity ?? ""} failure ${ranked?.dimensions.failureMechanismSimilarity ?? ""} harm ${ranked?.dimensions.harmSimilarity ?? ""} domain ${ranked?.dimensions.domainRelevance ?? ""} purpose ${ranked?.dimensions.purposeContext ?? ""}`,
    );
  });
  return lines.join("\n");
}

/**
 * The catalogue-first call is commented out.
 * The existing scorer and, when asked, the existing judge run for both flag values.
 */
export async function selectCatalogMatches<T>(input: {
  catalogueFirst: boolean;
  existing: () => Promise<T>;
  judge: (matches: T) => Promise<T>;
  first: () => Promise<T>;
}): Promise<T> {
  // Catalogue-first mapping is commented out. The existing scorer and judge
  // run whether or not CATALOGUE_FIRST is on.
  // if (input.catalogueFirst) {
  //   return input.first();
  // }
  void input.catalogueFirst;
  void input.first;
  const matches = await input.existing();
  return input.judge(matches);
}

/** True when the job model can be invoked with the Bedrock Converse API. */
export function isSupportedCatalogueModel(modelId: string | null | undefined): boolean {
  const trimmed = modelId?.trim() ?? "";
  return trimmed.length > 0 && isBedrockProviderModelId(trimmed);
}

function traceCall(
  calls: CatalogueCallTrace[],
  name: CatalogueCallName,
  result: CatalogueInvokeResult | "model_call_failed",
): void {
  calls.push(
    result === "model_call_failed"
      ? { call: name, latencyMs: null, inputTokens: null, outputTokens: null }
      : {
          call: name,
          latencyMs: result.latencyMs,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        },
  );
}

function logCatalogueTrace(record: CatalogueFirstRecord, calls: CatalogueCallTrace[]): void {
  const inputTokens = calls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0);
  const outputTokens = calls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0);
  const latencyMs = calls.reduce((sum, call) => sum + (call.latencyMs ?? 0), 0);
  logger.info("Catalogue-first trace", {
    contentSummary: record.contentSummary,
    inferredDomain: record.contentSummary?.inferredDomain ?? record.ownDomain,
    shortlistedIds: record.shortlistedIds,
    affinity: record.affinity,
    selectedRiskId: record.selectedRiskId,
    quote: record.quote,
    domainCheck: record.domainCheck,
    reason: record.reason,
    modelId: record.modelId,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
    latencyMs,
    referenceEvaluation: record.referenceEvaluation,
    calls,
  });
}

export async function runCatalogueFirstMapping(input: {
  articleText: string;
  overview: string;
  modelId: string;
  expectedRiskId?: string | null;
  loadRows?: () => Promise<CatalogCacheRow[]>;
  invoke?: CatalogueInvoker;
  embedSummary?: (text: string) => Promise<number[] | null>;
}): Promise<{
  record: CatalogueFirstRecord;
  matches: CatalogRiskMatch[];
  quoteNotFoundDiagnostic: CatalogueQuoteNotFoundDiagnostic | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    estimatedCostUsd: number;
  };
}> {
  const modelId = input.modelId.trim();
  const calls: CatalogueCallTrace[] = [];
  let quoteNotFoundDiagnostic: CatalogueQuoteNotFoundDiagnostic | null = null;
  let summary: ArticleContentSummary | null = null;
  let affinity: AffinityRanking[] | null = null;
  let listedRisks: TerminalRisk[] = [];
  const finish = (
    record: CatalogueFirstRecord,
    matches: CatalogRiskMatch[],
  ) => {
    const traced = {
      ...record,
      contentSummary: record.contentSummary ?? summary,
      affinity: record.affinity ?? affinity,
    };
    writeCatalogueFirstTerminal({
      modelId: traced.modelId,
      risks: listedRisks,
      affinity: traced.affinity,
      selectedRiskId: traced.selectedRiskId,
      quote: traced.quote,
      domainCheck: traced.domainCheck,
      intent: traced.intent,
      likelihood: traced.likelihood,
      impact: traced.impact,
      calls,
    });
    logCatalogueTrace(traced, calls);
    const inputTokens = calls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0);
    const outputTokens = calls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0);
    const latencyMs = calls.reduce((sum, call) => sum + (call.latencyMs ?? 0), 0);
    return {
      record: traced,
      matches,
      quoteNotFoundDiagnostic,
      usage: {
        inputTokens,
        outputTokens,
        latencyMs,
        estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
      },
    };
  };
  if (!isSupportedCatalogueModel(modelId)) {
    logger.warn("Catalogue-first model_unsupported", {
      provider: "unsupported",
      modelId: modelId || "(missing)",
      stage: "understanding",
    });
    return finish(reviewRecord("model_unsupported", modelId || "(missing)"), []);
  }
  const invoke = input.invoke ?? defaultCatalogueInvoker;
  const rows = await (input.loadRows ?? loadCatalogRows)();
  const byId = catalogueIndex(rows);

  const understandingCall = await callModel(invoke, {
    system: UNDERSTANDING_SYSTEM,
    prompt: buildUnderstandingPrompt(input.articleText, input.overview),
    modelId,
    call: "understanding",
    maxTokens: 1400,
  });
  traceCall(calls, "understanding", understandingCall);
  if (understandingCall === "model_call_failed") {
    return finish(reviewRecord("model_call_failed", modelId), []);
  }
  const parsedSummary = parseContentSummary(understandingCall.text);
  if (parsedSummary === "invalid_output") {
    logger.info("Catalogue-first invalid_output", { call: "understanding", stage: "understanding" });
    return finish(reviewRecord("invalid_output", modelId), []);
  }
  summary = parsedSummary;
  logger.info("Catalogue-first content summary", {
    stage: "understanding",
    inferredDomain: summary.inferredDomain,
    claimStatus: summary.claimStatus,
    overview: summary.overview,
  });

  const profileCache = await loadCatalogueProfiles(rows);
  const query = retrievalQuery(summary);
  const queryEmbedding = input.embedSummary
    ? await input.embedSummary(query.text)
    : rows.length >= 20
      ? await embedText(query.text)
      : null;
  const retrieved = retrieveCatalogueCandidates({
    rows,
    profiles: profileCache.profiles,
    queryText: query.text,
    weights: query.weights,
    queryEmbedding,
  });
  const retrievedIds = retrieved
    .map((row) => (row.riskId ?? "").trim())
    .filter(Boolean);

  const shortlistCall = await callModel(invoke, {
    system: SHORTLIST_SYSTEM,
    prompt: buildShortlistPrompt(retrieved, summary, profileCache.profiles),
    modelId,
    call: "shortlist",
    maxTokens: 400,
  });
  traceCall(calls, "shortlist", shortlistCall);
  if (shortlistCall === "model_call_failed") {
    return finish(reviewRecord("model_call_failed", modelId), []);
  }

  const shortlist = parseShortlist(shortlistCall.text, new Set(retrievedIds));
  if (shortlist === "invalid_output") {
    logger.info("Catalogue-first invalid_output", { call: "shortlist", stage: "shortlist" });
    return finish(reviewRecord("invalid_output", modelId), []);
  }
  const referenceEvaluation = referenceShortlistDiagnostic(
    shortlist.ids,
    input.expectedRiskId,
  );
  if (referenceEvaluation?.diagnostic) {
    logger.info("Catalogue-first reference evaluation", {
      stage: "shortlist",
      ...referenceEvaluation,
    });
  }
  const shortlistRisks = shortlist.ids.map((id) => {
    const row = byId.get(id);
    return {
      riskId: id,
      title: (row?.riskTitle ?? "").trim(),
      domain: (row?.domains ?? "").trim(),
    };
  });
  listedRisks = shortlistRisks;
  logger.info("Catalogue-first shortlist", {
    stage: "shortlist",
    shortlistedIds: shortlist.ids,
    risks: shortlistRisks,
    referenceEvaluation,
  });
  process.stdout.write(
    [
      `[catalogue-first] top ${shortlistRisks.length}`,
      ...shortlistRisks.map(
        (risk, index) =>
          `${index + 1}) ${risk.riskId} | ${risk.title || "—"} | ${risk.domain || "—"}`,
      ),
      "",
    ].join("\n"),
  );
  if (shortlist.ids.length < 3) {
    logger.info("Catalogue-first weak_shortlist", {
      stage: "shortlist",
      shortlistedIds: shortlist.ids,
    });
    return finish(
      {
        ...reviewRecord("weak_shortlist", modelId, shortlist.ids),
        referenceEvaluation,
      },
      [],
    );
  }

  const shortlistedRows = shortlist.ids
    .map((id) => byId.get(id))
    .filter((row): row is CatalogCacheRow => row != null);

  const affinityCall = await callModel(invoke, {
    system: AFFINITY_SYSTEM,
    prompt: buildAffinityPrompt({
      summary,
      rows: shortlistedRows,
      profiles: profileCache.profiles,
    }),
    modelId,
    call: "affinity",
    maxTokens: 4096,
  });
  traceCall(calls, "affinity", affinityCall);
  if (affinityCall === "model_call_failed") {
    return finish(
      {
        ...reviewRecord("model_call_failed", modelId, shortlist.ids),
        referenceEvaluation,
      },
      [],
    );
  }
  const ranked = rankAffinity(affinityCall.text, shortlist.ids);
  if (ranked === "invalid_output") {
    logger.info("Catalogue-first invalid_output", { call: "affinity", stage: "affinity" });
    return finish(
      {
        ...reviewRecord("invalid_output", modelId, shortlist.ids),
        referenceEvaluation,
      },
      [],
    );
  }
  affinity = ranked;
  const rankedMatches = matchesFromAffinity(shortlistedRows, ranked, null);
  logger.info("Catalogue-first affinity", {
    stage: "affinity",
    affinity: ranked.map((item) => ({
      riskId: item.riskId,
      affinityScore: item.affinityScore,
      rank: item.rank,
      explanation: item.explanation,
      dimensions: item.dimensions,
    })),
  });

  const selectionCall = await callModel(invoke, {
    system: SELECTION_SYSTEM,
    prompt: buildSelectionPrompt({
      articleText: input.articleText,
      summary,
      rows: shortlistedRows,
      affinity,
      profiles: profileCache.profiles,
    }),
    modelId,
    call: "selection",
    maxTokens: 1600,
  });
  traceCall(calls, "selection", selectionCall);
  if (selectionCall === "model_call_failed") {
    return finish(
      {
        ...reviewRecord("model_call_failed", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }

  const selection = parseSelection(selectionCall.text);
  if (selection === "invalid_output") {
    logger.info("Catalogue-first invalid_output", { call: "selection", stage: "selection" });
    return finish(
      {
        ...reviewRecord("invalid_output", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }

  if (selection.risk_id.trim().toUpperCase() === "NONE") {
    logger.info("Catalogue-first no_catalogue_match", {
      stage: "selection",
      shortlistedIds: shortlist.ids,
    });
    return finish(
      {
        ...reviewRecord("no_catalogue_match", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }

  const pickedId = selection.risk_id.trim();
  const picked = byId.get(pickedId);
  if (!picked || !shortlist.ids.includes(pickedId)) {
    logger.info("Catalogue-first unsupported_pick", { stage: "selection", riskId: selection.risk_id });
    return finish(
      {
        ...reviewRecord("unsupported_pick", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }
  if (selection.likelihood < 1 || selection.impact < 1) {
    logger.info("Catalogue-first invalid_output", { call: "selection", stage: "selection" });
    return finish(
      {
        ...reviewRecord("invalid_output", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }

  if (!quoteFoundInArticle(selection.quote, input.articleText)) {
    quoteNotFoundDiagnostic = {
      reason: "quote_not_found",
      attemptedSelectedRiskId: (picked.riskId ?? "").trim(),
      quote: selection.quote,
      quoteFoundInArticle: false,
      modelId,
      intent: selection.intent,
      likelihood: selection.likelihood,
      impact: selection.impact,
      ownDomain: summary.inferredDomain || selection.own_domain,
    };
    logger.info("Catalogue-first quote_not_found", { stage: "evidence" });
    return finish(
      {
        ...reviewRecord("quote_not_found", modelId, shortlist.ids),
        referenceEvaluation,
      },
      rankedMatches,
    );
  }

  const copied = copiedFrom(picked);
  const articleDomain = summary.inferredDomain || selection.own_domain;
  const check = domainCheck(articleDomain, copied.domains);
  const record: CatalogueFirstRecord = {
    enabled: true,
    status: "selected",
    reason: "selected",
    selectedRiskId: (picked.riskId ?? "").trim(),
    shortlistedIds: shortlist.ids,
    quote: selection.quote.trim(),
    intent: selection.intent,
    likelihood: selection.likelihood,
    impact: selection.impact,
    rationale: selection.reason,
    ownDomain: articleDomain,
    domainCheck: check,
    copied,
    contentSummary: summary,
    affinity,
    referenceEvaluation,
    modelId,
  };
  logger.info("Catalogue-first selection", {
    stage: "selection",
    shortlistedIds: shortlist.ids,
    selectedRiskId: record.selectedRiskId,
    quote: record.quote,
    domainCheck: check,
    reason: record.reason,
    rationale: record.rationale,
  });
  return finish(
    record,
    matchesFromAffinity(shortlistedRows, ranked, record.selectedRiskId),
  );
}

export function catalogueLockedSelection(
  extractionJson: Record<string, unknown>,
): {
  domains: string;
  primaryRisk: string;
  secondaryRisks: string;
  intent: string | null;
  likelihood: number | null;
  impact: number | null;
  rationale: string | null;
} | null {
  const record = extractionJson.catalogue_first as CatalogueFirstRecord | undefined;
  if (!record?.enabled || record.status !== "selected" || !record.copied) return null;
  return {
    domains: record.copied.domains,
    primaryRisk: record.copied.primaryRisk,
    secondaryRisks: record.copied.secondaryRisks,
    intent: record.intent,
    likelihood: record.likelihood,
    impact: record.impact,
    rationale: record.rationale,
  };
}

function appendReviewReason(extractionJson: Record<string, unknown>, reason: string): void {
  const current = String(extractionJson.review_reason ?? "").trim();
  if (current.includes(reason)) return;
  extractionJson.review_reason = current ? `${current} ${reason}` : reason;
  extractionJson.review_status = "pending";
}

/** A later check disagreed. The catalogue value stays. */
export function flagLockedFieldDisagreement(
  extractionJson: Record<string, unknown>,
  field: string,
): void {
  const prior = Array.isArray(extractionJson.catalogue_field_disagreements)
    ? (extractionJson.catalogue_field_disagreements as string[])
    : [];
  if (!prior.includes(field)) {
    extractionJson.catalogue_field_disagreements = [...prior, field];
  }
  appendReviewReason(extractionJson, `catalogue_field_locked: ${field}`);
}

/**
 * After fact checks, catalogue-first fields stay authoritative.
 * A review outcome is held and is not an AI-Q publication reason.
 * A domain mismatch is flagged for review and does not change publication status.
 * Later checks do not replace a selected catalogue id, domain, category, intent, or score.
 */
export function applyCatalogueFirstLock(
  extractionJson: Record<string, unknown>,
): CatalogueFirstRecord | null {
  const record = extractionJson.catalogue_first as CatalogueFirstRecord | undefined;
  if (!record?.enabled) return null;

  if (record.copied && record.status === "selected") {
    const risk = (extractionJson.risk ?? {}) as Record<string, unknown>;
    const scoring = (extractionJson.risk_scoring ?? {}) as Record<string, unknown>;
    risk.domains = record.copied.domains;
    risk.primary_risk = record.copied.primaryRisk;
    risk.secondary_risks = record.copied.secondaryRisks;
    if (record.intent != null) risk.intent = record.intent;
    if (record.likelihood != null) scoring.likelihood = record.likelihood;
    if (record.impact != null) scoring.impact = record.impact;
    if (
      record.likelihood != null &&
      record.impact != null &&
      record.likelihood >= 1 &&
      record.impact >= 1
    ) {
      scoring.severity_score = record.likelihood * record.impact;
    }
    if (record.rationale) scoring.selection_rationale = record.rationale;
    extractionJson.risk = risk;
    extractionJson.risk_scoring = scoring;
    extractionJson.domain_check = record.domainCheck;
    if (record.contentSummary) extractionJson.content_summary = record.contentSummary;
    if (record.domainCheck === "mismatch") {
      appendReviewReason(extractionJson, "domain_mismatch");
    }
  }

  if (record.status === "needs_catalogue_review") {
    extractionJson.publication_status = "held";
    extractionJson.publication_decision = "hold";
    extractionJson.review_status = "pending";
    extractionJson.published_automatically = false;
    extractionJson.decision_reason = record.reason;
    extractionJson.review_reason = `needs_catalogue_review: ${record.reason}`;
    extractionJson.domain_check = record.domainCheck;
    if (record.contentSummary) extractionJson.content_summary = record.contentSummary;
  }

  return record;
}
