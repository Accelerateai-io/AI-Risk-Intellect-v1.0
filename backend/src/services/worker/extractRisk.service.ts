import { and, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { articles } from "../../schema/articles/articles.js";
import { risks } from "../../schema/risks/risks.js";
import {
  pythonExtractRisk,
  StubExtractionError,
  NoAiRiskError,
  type RiskExtractionObject,
} from "../../extraction/pythonBridge.js";
import {
  extractMatchSignalsFromExtraction,
  isDomainInTaxonomy,
  loadCatalogRows,
  mergeCatalogMatchesIntoExtraction,
  resolveCatalogDomain,
  type CatalogRiskMatch,
} from "../risks/riskCatalogMatch.service.js";
import { readUrlIngestCatalogue } from "./urlIngestCatalogue.js";
import { mapCatalogueRisks } from "../risks/catalogueMapping.service.js";
import { embedText } from "../aws/bedrockEmbeddings.service.js";
import {
  buildRiskEmbeddingText,
  upsertRiskEmbedding,
} from "../risks/riskEmbedding.service.js";
import {
  decisionCatalogPercent,
  isJudgeEnabled,
  judgeAndApplyVerdicts,
} from "../risks/riskMatchJudge.service.js";
import {
  applyCatalogueFirstLock,
  logCatalogueQuoteNotFound,
  runCatalogueFirstMapping,
  type CatalogueQuoteNotFoundDiagnostic,
} from "../risks/catalogueFirst.service.js";
import { recordObservabilityMetrics } from "../observability/observability.service.js";
import {
  notePythonResponded,
  notePythonSendStarted,
  noteRiskSaved,
  noteRiskSaveStarted,
} from "../jobs/jobPipelineTrace.js";
import { isCurrentJobAttempt } from "../jobs/jobTimeout.service.js";
import {
  blockingEvidenceReviewReasons,
  citationHintReasons,
  DOMAIN_REVIEW_REASON,
  DUPLICATE_RISK_REVIEW_REASON,
  evidenceReviewReasons,
  JUDGE_NO_MATCH_REVIEW_REASON,
  MISSING_JUSTIFICATION_REVIEW_REASON,
  NON_ENGLISH_REVIEW_REASON,
  resolveQualityScore100,
  verifierDecidesPublishEnabled,
} from "../risks/riskQuality.js";
import { findDuplicateRisk } from "../risks/riskDedup.service.js";
import { preserveReviewState } from "../risks/riskReviewState.js";
import { resolveRiskScoring } from "../risks/riskScoring.js";
import {
  detectTextLanguage,
  isEnglishLanguageCode,
} from "../../utils/languageDetect.js";
import { translateTextToEnglish } from "../../utils/translateTextToEnglish.js";
import {
  localizeArticleTitleForStorage,
  persistEnglishArticleTitle,
  resolveEnglishArticleTitle,
} from "../../services/articles/articleTitleLocalization.js";
import {
  isFactsV2Extraction,
  FACTS_V2_PIPELINE_VERSION,
  runFactsV2AssessmentCycle,
  appendEvidenceEntry,
  type RiskAssessment,
} from "../risks/workflowDecision.js";
import { pythonAssessRisk } from "../../extraction/pythonBridge.js";
import { applyPreSaveFieldValidation } from "../risks/preSaveFieldValidation.js";
import { withUsModelPrefix } from "../../utils/bedrockModelId.js";
import { retireExtractionForReprocess } from "../risks/riskRetirement.js";
import {
  isExecutionIntervalAbort,
  isProcessingFailureMessage,
} from "../risks/processingFailure.js";
import { persistProcessingFailureRisk } from "../risks/processingFailure.service.js";

export type ExtractRiskResult =
  | { outcome: "done"; riskId: string; created: boolean; modelName: string }
  | { outcome: "skipped"; reason: string };

export type RiskWriteMode =
  | "insert-new"
  | "reprocess-new"
  | "reextract-in-place"
  | "refresh-existing";

/**
 * Decide how a freshly extracted risk is persisted (B-3). force_reprocess
 * always bypasses dedup and inserts a NEW row (linked to the row it
 * supersedes when one exists); force_reextract rebuilds the existing row in
 * place; otherwise an existing row is refreshed and a missing one inserted.
 */
export function decideRiskWriteMode(input: {
  hasExisting: boolean;
  forceReprocess?: boolean;
  forceReextract?: boolean;
}): RiskWriteMode {
  if (input.forceReprocess) {
    return input.hasExisting ? "reprocess-new" : "insert-new";
  }
  if (input.hasExisting && input.forceReextract) return "reextract-in-place";
  if (input.hasExisting) return "refresh-existing";
  return "insert-new";
}

function appendReviewReason(
  extractionJson: Record<string, unknown>,
  reason: string,
): void {
  extractionJson.review_status = "pending";
  const existing = String(extractionJson.review_reason ?? "").trim();
  extractionJson.review_reason =
    existing && !existing.includes(reason) ? `${existing} ${reason}` : existing || reason;
}

const UNKNOWN_MODEL_KEY = "__unknown__";

/**
 * Version of the extraction/scoring pipeline stamped onto every persisted risk
 * (B-3). Lets a force-reprocess row be told apart from the older row it
 * supersedes and makes "which pipeline produced this risk" queryable. Bump when
 * the extraction/scoring behaviour changes.
 */
export const PIPELINE_VERSION = FACTS_V2_PIPELINE_VERSION;

export const MERGED_SKIP_MESSAGE = "merged with existing risk";

/** Normalize model id for comparison (case-insensitive, trimmed, with `us.` prefix). */
export function normalizeModelKey(modelName: string | null | undefined): string {
  const key = withUsModelPrefix(modelName ?? "").toLowerCase();
  return key || UNKNOWN_MODEL_KEY;
}

function displayModelName(modelName: string): string {
  return withUsModelPrefix(modelName);
}

/** Latest risk for an article, used as the supersedes link on reprocess. */
async function latestRiskIdForArticle(articleId: number): Promise<string | null> {
  const [row] = await db
    .select({ id: risks.id })
    .from(risks)
    .where(eq(risks.articleId, articleId))
    .orderBy(desc(risks.createdAt), desc(risks.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Take every earlier risk for this article off the published register.
 * Rows are updated, not deleted, so audit history remains.
 */
async function retirePriorArticleRisks(
  articleId: number,
  successorRiskId: string,
): Promise<string[]> {
  const prior = await db
    .select({
      id: risks.id,
      extractionJson: risks.extractionJson,
    })
    .from(risks)
    .where(and(eq(risks.articleId, articleId), ne(risks.id, successorRiskId)));

  const retiredAt = new Date().toISOString();
  const retiredIds: string[] = [];
  for (const row of prior) {
    await db
      .update(risks)
      .set({
        extractionJson: retireExtractionForReprocess(
          row.extractionJson,
          successorRiskId,
          retiredAt,
        ),
        updatedAt: new Date(),
      })
      .where(eq(risks.id, row.id));
    retiredIds.push(row.id);
  }
  return retiredIds;
}

async function findExistingRiskForArticleModel(
  articleId: number,
  modelKey: string,
): Promise<{
  id: string;
  modelName: string | null;
  qualityScore: number | null;
  extractionJson: unknown;
  likelihood: number | null;
} | null> {
  const rows = await db
    .select({
      id: risks.id,
      modelName: risks.modelName,
      qualityScore: risks.qualityScore,
      extractionJson: risks.extractionJson,
      likelihood: risks.likelihood,
    })
    .from(risks)
    .where(eq(risks.articleId, articleId));

  for (const row of rows) {
    if (normalizeModelKey(row.modelName) === modelKey) {
      return row;
    }
  }
  return null;
}

async function applyEnglishLocalizedFields(input: {
  riskTitle: string;
  articleTitle: string | null;
  articleText: string;
  extractionJson: Record<string, unknown>;
  resolvedModel: string;
}): Promise<{ riskTitle: string; articleTitle: string | null }> {
  let { riskTitle, articleTitle } = input;
  const originalRiskTitle = riskTitle.trim() || "Untitled risk";
  const translatedRiskTitle = await translateTextToEnglish(
    originalRiskTitle,
    input.resolvedModel,
  );
  if (translatedRiskTitle && translatedRiskTitle !== originalRiskTitle) {
    input.extractionJson.original_risk_title = originalRiskTitle;
    input.extractionJson.english_risk_title = translatedRiskTitle;
    riskTitle = translatedRiskTitle;
    const risk = input.extractionJson.risk;
    if (risk && typeof risk === "object" && !Array.isArray(risk)) {
      (risk as Record<string, unknown>).risk_title = translatedRiskTitle;
    }
  }

  const articleResolved = await resolveEnglishArticleTitle({
    title: articleTitle,
    rawText: input.articleText,
    cachedEnglishTitle:
      typeof input.extractionJson.english_article_title === "string"
        ? input.extractionJson.english_article_title
        : null,
  });
  if (articleResolved.title) {
    const originalArticleTitle = articleTitle?.trim() ?? "";
    if (
      articleResolved.translated &&
      originalArticleTitle &&
      articleResolved.title !== originalArticleTitle
    ) {
      input.extractionJson.original_article_title = originalArticleTitle;
      input.extractionJson.english_article_title = articleResolved.title;
    }
    articleTitle = articleResolved.title;
  }

  return { riskTitle, articleTitle };
}

async function catalogMatchesForKnownRiskIds(
  riskIds: string[],
): Promise<CatalogRiskMatch[]> {
  const rows = await loadCatalogRows();
  const byId = new Map(
    rows.flatMap((row) => {
      const riskId = (row.riskId ?? "").trim();
      return riskId ? [[riskId, row] as const] : [];
    }),
  );
  return riskIds.map((riskId, index) => {
    const row = byId.get(riskId);
    const affinity = Math.max(1, 100 - index);
    const description = (row?.description ?? row?.executiveSummary ?? "").trim();
    return {
      riskId,
      title: (row?.riskTitle ?? "").trim() || "Untitled catalog risk",
      description: description || "No description available.",
      domain: (row?.domains ?? "").trim() || "—",
      accuracyPercent: affinity,
      domainMatchPercent: 100,
      descriptionMatchPercent: affinity,
      matchSummary: "Matched from the extracted text risk ids.",
      affinityScore: affinity,
      affinityRank: index + 1,
      selected: index === 0,
      judgeVerdict: "match",
    };
  });
}

async function buildPersistedExtraction(input: {
  articleId: number;
  articleUrl?: string | null;
  articleText: string;
  articleTitle: string | null;
  result: Awaited<ReturnType<typeof pythonExtractRisk>>;
  resolvedModel: string;
  forceReprocess?: boolean;
}) {
  const risk = input.result.object.risk ?? {};
  let riskTitle = (risk.risk_title as string) || "Untitled risk";
  const rawDomain = String(risk.domains ?? "").trim();
  const description = String(risk.description ?? "").trim();
  const domainResolution = resolveCatalogDomain({
    llmDomain: rawDomain,
    title: riskTitle,
    description: description || riskTitle,
    articleText: input.articleText,
  });
  let domains = domainResolution.domain ?? (rawDomain || null);
  let inTaxonomy = isDomainInTaxonomy(domains ?? "");

  const matchSignals = extractMatchSignalsFromExtraction(input.result.object);
  const embeddingText = buildRiskEmbeddingText(
    riskTitle,
    description || riskTitle,
  );
  const riskEmbedding = await embedText(embeddingText);

  const factsV2 = isFactsV2Extraction(input.result.object);
  const catalogueFirst: {
    current: Awaited<ReturnType<typeof runCatalogueFirstMapping>> | null;
  } = { current: null };
  let quoteNotFoundDiagnostic: CatalogueQuoteNotFoundDiagnostic | null = null;
  const knownCatalogue = readUrlIngestCatalogue(input.articleId);
  // The URL ingest step already chose these risk ids. Do not search for different ones.
  const catalogMatches = knownCatalogue
    ? await catalogMatchesForKnownRiskIds(knownCatalogue.riskIds)
    : await mapCatalogueRisks({
        query: {
          domain: domains ?? "",
          title: riskTitle,
          description: description || riskTitle,
          primaryRisk: (risk.primary_risk as string) ?? undefined,
          secondaryRisk: (risk.secondary_risks as string) ?? undefined,
          riskType: String(risk.risk_type_detected ?? "").trim() || undefined,
          domainConfidence: domainResolution.confidence,
          keywordMatches: matchSignals.keywordMatches,
          evidenceExcerpts: matchSignals.evidenceExcerpts,
          riskEmbedding,
          evidenceStrengthScore: matchSignals.evidenceStrengthScore,
          limit: 5,
        },
        judge: async (matches) => {
          if (!isJudgeEnabled() || matches.length === 0) return matches;
          return judgeAndApplyVerdicts(matches, {
            title: riskTitle,
            description: description || riskTitle,
            domain: domains,
            primaryRisk: (risk.primary_risk as string) ?? null,
            secondaryRisk: (risk.secondary_risks as string) ?? null,
            keywordMatches: matchSignals.keywordMatches,
          });
        },
        debug: {
          articleUrl: input.articleUrl?.trim() ?? "",
          executionId: String(input.articleId),
        },
      });
  if (knownCatalogue) {
    console.log(
      "[catalogue] risk ids:",
      catalogMatches.map((match) => match.riskId).join(", ") || "(none)",
    );
    if (knownCatalogue.riskTitle.trim()) riskTitle = knownCatalogue.riskTitle.trim();
    if (knownCatalogue.domain.trim()) domains = knownCatalogue.domain.trim();
    if (knownCatalogue.primaryRisk.trim()) {
      (risk as Record<string, unknown>).primary_risk = knownCatalogue.primaryRisk.trim();
    }
    if (knownCatalogue.domain.trim()) {
      (risk as Record<string, unknown>).domains = knownCatalogue.domain.trim();
    }
    if (knownCatalogue.riskTitle.trim()) {
      (risk as Record<string, unknown>).risk_title = knownCatalogue.riskTitle.trim();
    }
    inTaxonomy = isDomainInTaxonomy(domains ?? "");
  }

  const extractionJson = mergeCatalogMatchesIntoExtraction(
    {
      ...(input.result.object as Record<string, unknown>),
      risk: {
        ...(risk as Record<string, unknown>),
        ...(domains ? { domains } : {}),
      },
      domain_resolution: {
        llm_domain: domainResolution.llmDomain,
        resolved_domain: domainResolution.domain,
        method: domainResolution.method,
        confidence: Math.round(domainResolution.confidence * 100),
        definition_scores: domainResolution.definitionScores
          .slice(0, 3)
          .map((score) => ({
            catalog_domain: score.catalogDomain,
            aiq_name: score.aiqName,
            score_percent: Math.round(score.score * 100),
            keyword_hits: score.keywordHits,
            matched_keywords: score.matchedKeywords.slice(0, 8),
          })),
      },
    },
    catalogMatches,
  );
  if (knownCatalogue?.picker) {
    extractionJson.picker_v9 = knownCatalogue.picker;
  }
  if (catalogueFirst.current) {
    extractionJson.catalogue_first = catalogueFirst.current.record;
    if (catalogueFirst.current.record.contentSummary) {
      extractionJson.content_summary = catalogueFirst.current.record.contentSummary;
    }
    const selected = catalogueFirst.current.record;
    const copied = selected.copied;
    if (copied && selected.status === "selected") {
      const locked = (extractionJson.risk ?? {}) as Record<string, unknown>;
      locked.domains = copied.domains;
      locked.primary_risk = copied.primaryRisk;
      locked.secondary_risks = copied.secondaryRisks;
      if (selected.intent) locked.intent = selected.intent;
      extractionJson.risk = locked;
      const scoring = (extractionJson.risk_scoring ?? {}) as Record<string, unknown>;
      if (selected.likelihood != null) scoring.likelihood = selected.likelihood;
      if (selected.impact != null) scoring.impact = selected.impact;
      if (selected.rationale) scoring.selection_rationale = selected.rationale;
      if (
        selected.likelihood != null &&
        selected.impact != null &&
        selected.likelihood >= 1 &&
        selected.impact >= 1
      ) {
        scoring.severity_score = selected.likelihood * selected.impact;
      }
      extractionJson.risk_scoring = scoring;
      domains = copied.domains || domains;
    }
  }

  // Stamp the pipeline version onto every persisted risk (B-3).
  extractionJson.pipeline_version = PIPELINE_VERSION;
  let semanticDuplicate: { riskId: string; articleId: number } | null = null;

  if (!factsV2 && !inTaxonomy) {
    extractionJson.review_status = "pending";
    extractionJson.review_reason = DOMAIN_REVIEW_REASON;
  }

  // Semantic near-duplicate check. Facts-v2 merges into the existing row
  // instead of inserting, and only when this run is not a force reprocess.
  if (riskEmbedding) {
    try {
      const duplicate = await findDuplicateRisk({
        embedding: riskEmbedding,
        domain: domains,
        excludeArticleId: input.articleId,
      });
      if (duplicate) {
        extractionJson.dedup = {
          duplicate_of_risk_id: duplicate.riskId,
          duplicate_of_article_id: duplicate.articleId,
          similarity: Math.round(duplicate.similarity * 1000) / 1000,
        };
        if (factsV2 && !input.forceReprocess) {
          semanticDuplicate = {
            riskId: duplicate.riskId,
            articleId: duplicate.articleId,
          };
        } else if (!factsV2) {
          appendReviewReason(extractionJson, DUPLICATE_RISK_REVIEW_REASON);
        }
      }
    } catch {
      // Dedup is advisory; a failed lookup must not fail extraction.
    }
  }

  if (!factsV2 && catalogMatches[0]?.judgeVerdict === "no_match") {
    appendReviewReason(extractionJson, JUDGE_NO_MATCH_REVIEW_REASON);
  }

  if (
    !factsV2 &&
    matchSignals.keywordMatches.length === 0 &&
    matchSignals.evidenceExcerpts.length === 0
  ) {
    appendReviewReason(extractionJson, MISSING_JUSTIFICATION_REVIEW_REASON);
  }

  // Evidence-discipline rules stay on the record as hints for facts-v2.
  // They are not a publication gate. Older rows keep the previous hold.
  const evidenceHints = evidenceReviewReasons(input.result.object);
  if (factsV2) {
    if (evidenceHints.length > 0) extractionJson.citation_hints = evidenceHints;
  } else if (verifierDecidesPublishEnabled()) {
    for (const reason of blockingEvidenceReviewReasons(extractionJson)) {
      appendReviewReason(extractionJson, reason);
    }
    const citationHints = citationHintReasons(extractionJson);
    if (citationHints.length > 0) {
      extractionJson.citation_hints = citationHints;
    }
  } else {
    for (const reason of evidenceHints) {
      appendReviewReason(extractionJson, reason);
    }
  }

  const sourceLanguage = await detectTextLanguage(input.articleText);
  if (sourceLanguage) {
    extractionJson.source_language = sourceLanguage;
  }
  let articleTitle = input.articleTitle;
  if (sourceLanguage && !isEnglishLanguageCode(sourceLanguage)) {
    extractionJson.is_non_english = true;
    extractionJson.review_status = "pending";
    const existingReason = String(extractionJson.review_reason ?? "").trim();
    extractionJson.review_reason = existingReason
      ? `${existingReason} ${NON_ENGLISH_REVIEW_REASON}`
      : NON_ENGLISH_REVIEW_REASON;
    const localized = await applyEnglishLocalizedFields({
      riskTitle,
      articleTitle: input.articleTitle,
      articleText: input.articleText,
      extractionJson,
      resolvedModel: input.resolvedModel,
    });
    riskTitle = localized.riskTitle;
    articleTitle = localized.articleTitle;
  }

  const scoring = resolveRiskScoring({
    likelihood: null,
    impact: null,
    extractionJson: input.result.object,
  });
  const selectedScore = catalogueFirst.current?.record;
  const useSelectedScore =
    selectedScore?.status === "selected" &&
    selectedScore.likelihood != null &&
    selectedScore.impact != null;
  extractionJson.risk_scoring = {
    likelihood: useSelectedScore ? selectedScore.likelihood : scoring.likelihood,
    likelihood_reasoning: scoring.likelihoodReasoning,
    impact: useSelectedScore ? selectedScore.impact : scoring.impact,
    impact_reasoning: scoring.impactReasoning,
    loss_categories: scoring.lossCategories,
    severity_score: useSelectedScore
      ? (selectedScore.likelihood ?? 0) * (selectedScore.impact ?? 0)
      : scoring.severityScore,
    severity_band: scoring.severityBand,
    ...(selectedScore?.rationale ? { selection_rationale: selectedScore.rationale } : {}),
  };
  const likelihood = useSelectedScore ? selectedScore.likelihood : scoring.likelihood;
  const impact = useSelectedScore ? selectedScore.impact : scoring.impact;
  const severityScore = useSelectedScore
    ? (selectedScore.likelihood ?? 0) * (selectedScore.impact ?? 0)
    : scoring.severityScore;
  const aiProductName =
    typeof risk.ai_product_name === "string" && risk.ai_product_name.trim()
      ? risk.ai_product_name.trim()
      : null;
  const aiProductVendor =
    aiProductName != null &&
    typeof risk.ai_product_vendor === "string" &&
    risk.ai_product_vendor.trim()
      ? risk.ai_product_vendor.trim()
      : null;

  return {
    riskTitle,
    articleTitle,
    domains,
    primaryRisk:
      catalogueFirst.current?.record.status === "selected"
        ? catalogueFirst.current.record.copied?.primaryRisk || null
        : ((risk.primary_risk as string) ?? null),
    secondaryRisk:
      catalogueFirst.current?.record.status === "selected"
        ? catalogueFirst.current.record.copied?.secondaryRisks || null
        : ((risk.secondary_risks as string) ?? null),
    sector: (risk.sector as string) ?? null,
    industry: (risk.industry as string) ?? null,
    intent:
      catalogueFirst.current?.record.status === "selected" &&
      catalogueFirst.current.record.intent
        ? catalogueFirst.current.record.intent
        : ((risk.intent as string) ?? null),
    qualityScore: qualityScoreFromObject(input.result.object),
    likelihood,
    impact,
    severityScore,
    severityBand: scoring.severityBand,
    aiProductName,
    aiProductVendor,
    extractionJson,
    modelName: input.resolvedModel,
    sourceFlag: input.result.sourceFlag,
    riskEmbedding,
    embeddingText,
    catalogCandidates: (catalogueFirst.current
      ? catalogMatches.filter((match) => match.selected)
      : catalogMatches
    ).slice(0, 5).map((match) =>
      match.selectionSource === "catalogue_first"
        ? {
            id: match.riskId,
            title: match.title,
            description: match.description,
          }
        : {
            id: match.riskId,
            title: match.title,
            description: match.description,
            percent: decisionCatalogPercent(match),
            judgeVerdict: match.judgeVerdict,
          },
    ),
    semanticDuplicate,
    quoteNotFoundDiagnostic,
  };
}

function logSavedQuoteNotFound(
  riskRecordId: string,
  persisted: { quoteNotFoundDiagnostic: CatalogueQuoteNotFoundDiagnostic | null },
): void {
  if (!persisted.quoteNotFoundDiagnostic) return;
  logCatalogueQuoteNotFound({
    diagnostic: persisted.quoteNotFoundDiagnostic,
    riskRecordId,
  });
}

function toRiskInsertValues(
  persisted: Awaited<ReturnType<typeof buildPersistedExtraction>>,
) {
  const {
    articleTitle: _articleTitle,
    riskEmbedding: _riskEmbedding,
    embeddingText: _embeddingText,
    catalogCandidates: _catalogCandidates,
    semanticDuplicate: _semanticDuplicate,
    quoteNotFoundDiagnostic: _quoteNotFoundDiagnostic,
    ...riskRow
  } = persisted;
  return riskRow;
}

async function persistRiskEmbedding(
  riskId: string,
  persisted: Awaited<ReturnType<typeof buildPersistedExtraction>>,
): Promise<void> {
  if (!persisted.riskEmbedding) return;
  try {
    await upsertRiskEmbedding({
      riskId,
      embedding: persisted.riskEmbedding,
      text: persisted.embeddingText,
    });
  } catch {
    // Embedding persistence must never fail the extraction pipeline.
  }
}

function qualityScoreFromObject(obj: RiskExtractionObject): number | null {
  return resolveQualityScore100({
    qualityScore: null,
    extractionJson: obj,
  });
}

async function persistTranslatedArticleTitle(
  articleId: number,
  _currentTitle: string | null,
  nextTitle: string | null | undefined,
): Promise<void> {
  await persistEnglishArticleTitle(articleId, nextTitle ?? null);
}

type PersistedExtraction = Awaited<ReturnType<typeof buildPersistedExtraction>>;

/**
 * Append one evidence pair onto an existing risk. The row lock keeps two
 * duplicate jobs from dropping each other's entry. Facts, score, and
 * publication status are not written.
 */
async function appendAdditionalEvidence(
  riskId: string,
  entry: { article_id: number; url: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ extractionJson: risks.extractionJson })
      .from(risks)
      .where(eq(risks.id, riskId))
      .limit(1)
      .for("update");
    if (!row) return;
    const ext = (row.extractionJson ?? {}) as Record<string, unknown>;
    const next = appendEvidenceEntry(ext.additional_evidence, entry);
    await tx
      .update(risks)
      .set({
        extractionJson: sql`jsonb_set(${risks.extractionJson}, '{additional_evidence}', ${JSON.stringify(next)}::jsonb, true)`,
        updatedAt: new Date(),
      })
      .where(eq(risks.id, riskId));
  });
}

/** Assessor plus decision for a facts-v2 row that this worker is about to store. */
async function assessFactsV2(
  persisted: PersistedExtraction,
  articleText: string,
  modelId: string,
  articleTitle?: string | null,
): Promise<void> {
  // The extractor sees the article title; the checker must see it too, or it
  // reports a figure from the headline as unsupported (N-03 / R-209).
  const title = (articleTitle ?? "").trim();
  const assessorSourceText = title ? `TITLE: ${title}\n\n${articleText}` : articleText;
  const factsV2 = isFactsV2Extraction(persisted.extractionJson);
  if (factsV2) {
    const meta = persisted.extractionJson._meta as
      | { defaulted_fields?: unknown }
      | undefined;
    await runFactsV2AssessmentCycle({
      extractionJson: persisted.extractionJson,
      sourceText: articleText,
      assessorSourceText,
      catalogCandidates: persisted.catalogCandidates,
      hints: {
        citation_hints: persisted.extractionJson.citation_hints ?? [],
        defaulted_fields: meta?.defaulted_fields ?? [],
      },
      assess: async (request) =>
        (await pythonAssessRisk({
          text: request.sourceText,
          record: request.record,
          modelId,
          catalogCandidates: request.catalogCandidates,
          hints: request.hints,
        })) as RiskAssessment,
    });
    persisted.qualityScore = null;
    const scoring = (persisted.extractionJson.risk_scoring ?? {}) as {
      severity_score?: unknown;
      likelihood?: unknown;
      impact?: unknown;
    };
    if (typeof scoring.severity_score === "number") {
      persisted.severityScore = scoring.severity_score;
    }
    if (typeof scoring.likelihood === "number") persisted.likelihood = scoring.likelihood;
    if (typeof scoring.impact === "number") persisted.impact = scoring.impact;
  }
  // Facts-v2 records were already validated inside the cycle, before the checks.
  if (!factsV2) applyPreSaveFieldValidation(persisted.extractionJson, articleText);
  const risk = (persisted.extractionJson.risk ?? {}) as Record<string, unknown>;
  if (typeof risk.risk_title === "string" && risk.risk_title.trim()) {
    persisted.riskTitle = risk.risk_title.trim();
  }
  if (typeof risk.domains === "string" && risk.domains.trim()) {
    persisted.domains = risk.domains;
  }
  if (typeof risk.primary_risk === "string") persisted.primaryRisk = risk.primary_risk;
  if (typeof risk.secondary_risks === "string") {
    persisted.secondaryRisk = risk.secondary_risks;
  }
  if (typeof risk.intent === "string") persisted.intent = risk.intent;
  const locked = applyCatalogueFirstLock(persisted.extractionJson);
  if (locked?.copied && locked.status === "selected") {
    persisted.domains = locked.copied.domains || persisted.domains;
    persisted.primaryRisk = locked.copied.primaryRisk;
    persisted.secondaryRisk = locked.copied.secondaryRisks;
    if (locked.intent) persisted.intent = locked.intent;
    if (locked.likelihood != null) persisted.likelihood = locked.likelihood;
    if (locked.impact != null) persisted.impact = locked.impact;
    if (
      locked.likelihood != null &&
      locked.impact != null &&
      locked.likelihood >= 1 &&
      locked.impact >= 1
    ) {
      persisted.severityScore = locked.likelihood * locked.impact;
    }
  }
}

/**
 * Run LLM risk extraction on ingested article text and persist `risks` row.
 * At most one risk per (article, model). Re-runs with the same model return the
 * existing risk without inserting a duplicate, unless `forceReextract` is set —
 * then the row is rebuilt in place with review state preserved
 * (see riskReviewState.ts).
 * Stub/fallback extractions return `skipped` (not persisted).
 */
export async function extractRiskForArticle(
  articleId: number,
  options?: {
    modelId?: string | null;
    forceReextract?: boolean;
    forceReprocess?: boolean;
    /** Set by the worker. A timed-out attempt must not insert a risk row. */
    attemptId?: number;
  },
): Promise<ExtractRiskResult> {
  const [article] = await db
    .select({
      id: articles.id,
      url: articles.url,
      title: articles.title,
      rawText: articles.rawText,
    })
    .from(articles)
    .where(eq(articles.id, articleId))
    .limit(1);

  if (!article) {
    return { outcome: "skipped", reason: "article not found" };
  }

  const text = article.rawText?.trim() ?? "";
  if (!text) {
    return { outcome: "skipped", reason: "no article text for extraction" };
  }

  try {
    notePythonSendStarted();
    const result = await pythonExtractRisk({
      text,
      title: article.title ?? "",
      url: article.url,
      ...(options?.modelId?.trim()
        ? { modelId: options.modelId.trim() }
        : {}),
    });

    notePythonResponded();
    if (
      options?.attemptId != null &&
      !isCurrentJobAttempt(options.attemptId)
    ) {
      return {
        outcome: "skipped",
        reason: "execution interval ended before the model finished",
      };
    }
    noteRiskSaveStarted();

    const resolvedModel = displayModelName(result.model);
    const modelKey = normalizeModelKey(resolvedModel);
    const existing = await findExistingRiskForArticleModel(articleId, modelKey);

    console.log(
      `[batch-worker] extracted url=${article.url} model=${resolvedModel} articleId=${articleId} created=${!existing}`,
    );

    await recordObservabilityMetrics({
      modelName: resolvedModel,
      url: article.url,
      wordCount:
        result.metrics.word_count > 0
          ? result.metrics.word_count
          : text.split(/\s+/).filter(Boolean).length,
      tokensGenerated: result.metrics.tokens_generated,
      durationMs: result.metrics.duration_ms,
    });

    const writeMode = decideRiskWriteMode({
      hasExisting: Boolean(existing),
      forceReprocess: options?.forceReprocess,
      forceReextract: options?.forceReextract,
    });

    // Force-reprocess (B-3): insert a NEW risk row linked to the latest prior
    // risk. Every earlier row stays for audit, but its publication status is
    // retired so only this new record can remain published.
    if (writeMode === "reprocess-new") {
      const persisted = await buildPersistedExtraction({
        articleId,
        articleText: text,
        articleUrl: article.url,
        articleTitle: article.title,
        result,
        resolvedModel,
        forceReprocess: true,
      });
      await assessFactsV2(persisted, text, resolvedModel, article.title);

      const supersededId =
        (await latestRiskIdForArticle(article.id)) ?? existing?.id ?? null;
      const [newRow] = await db
        .insert(risks)
        .values({
          articleId: article.id,
          ...toRiskInsertValues(persisted),
          ...(supersededId ? { supersedesId: supersededId } : {}),
        })
        .returning({ id: risks.id });

      const retiredIds = await retirePriorArticleRisks(article.id, newRow!.id);

      await persistRiskEmbedding(newRow!.id, persisted);
      await persistTranslatedArticleTitle(
        articleId,
        article.title,
        persisted.articleTitle,
      );

      await db
        .update(articles)
        .set({
          riskCount: sql`${articles.riskCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(articles.id, articleId));

      noteRiskSaved(newRow!.id);
      logSavedQuoteNotFound(newRow!.id, persisted);
      console.log(
        `[batch-worker] force-reprocess url=${article.url} articleId=${articleId} newRisk=${newRow!.id} supersedes=${supersededId ?? "none"} retired=${retiredIds.join(",") || "none"}`,
      );
      return {
        outcome: "done",
        riskId: newRow!.id,
        created: true,
        modelName: resolvedModel,
      };
    }

    if (existing && options?.forceReextract) {
      const persisted = await buildPersistedExtraction({
        articleId,
        articleText: text,
        articleUrl: article.url,
        articleTitle: article.title,
        result,
        resolvedModel,
        forceReprocess: options?.forceReprocess,
      });
      await assessFactsV2(persisted, text, resolvedModel, article.title);

      const preservedExtraction = preserveReviewState(
        (existing.extractionJson ?? {}) as Record<string, unknown>,
        persisted.extractionJson,
      );
      preservedExtraction._reextracted_at = new Date().toISOString();

      await db
        .update(risks)
        .set({
          ...toRiskInsertValues(persisted),
          extractionJson: preservedExtraction,
          updatedAt: new Date(),
        })
        .where(eq(risks.id, existing.id));

      await persistRiskEmbedding(existing.id, persisted);
      await persistTranslatedArticleTitle(
        articleId,
        article.title,
        persisted.articleTitle,
      );

      noteRiskSaved(existing.id);
      logSavedQuoteNotFound(existing.id, persisted);
      return {
        outcome: "done",
        riskId: existing.id,
        created: false,
        modelName: resolvedModel,
      };
    }

    if (existing) {
      const existingVersion = (
        existing.extractionJson as { pipeline_version?: unknown } | null
      )?.pipeline_version;
      if (existingVersion !== PIPELINE_VERSION) {
        noteRiskSaved(existing.id);
        return {
          outcome: "done",
          riskId: existing.id,
          created: false,
          modelName: resolvedModel,
        };
      }
      const persisted = await buildPersistedExtraction({
        articleId,
        articleText: text,
        articleUrl: article.url,
        articleTitle: article.title,
        result,
        resolvedModel,
        forceReprocess: options?.forceReprocess,
      });
      const shouldRefreshStoredScore =
        (existing.qualityScore == null || existing.qualityScore === 0) &&
        persisted.qualityScore != null &&
        persisted.qualityScore > 0;
      const shouldRefreshNonEnglish = Boolean(
        (persisted.extractionJson as { is_non_english?: boolean }).is_non_english,
      );
      // Backfill hook: rows analyzed before likelihood/impact scoring existed
      // get refreshed once a re-extraction produces scores.
      const shouldRefreshMissingScoring =
        existing.likelihood == null && persisted.likelihood != null;

      if (
        shouldRefreshStoredScore ||
        shouldRefreshNonEnglish ||
        shouldRefreshMissingScoring
      ) {
        await assessFactsV2(persisted, text, resolvedModel, article.title);
        await db
          .update(risks)
          .set({
            ...toRiskInsertValues(persisted),
            updatedAt: new Date(),
          })
          .where(eq(risks.id, existing.id));
      }

      await persistRiskEmbedding(existing.id, persisted);

      await persistTranslatedArticleTitle(
        articleId,
        article.title,
        persisted.articleTitle,
      );

      noteRiskSaved(existing.id);
      logSavedQuoteNotFound(existing.id, persisted);
      return {
        outcome: "done",
        riskId: existing.id,
        created: false,
        modelName: resolvedModel,
      };
    }

    const persisted = await buildPersistedExtraction({
      articleId,
      articleText: text,
      articleUrl: article.url,
      articleTitle: article.title,
      result,
      resolvedModel,
      forceReprocess: options?.forceReprocess,
    });

    if (persisted.semanticDuplicate) {
      await appendAdditionalEvidence(persisted.semanticDuplicate.riskId, {
        article_id: article.id,
        url: article.url,
      });
      console.log(
        `[batch-worker] merged url=${article.url} articleId=${articleId} into=${persisted.semanticDuplicate.riskId}`,
      );
      return { outcome: "skipped", reason: MERGED_SKIP_MESSAGE };
    }

    await assessFactsV2(persisted, text, resolvedModel, article.title);

    const supersededId = options?.forceReprocess
      ? await latestRiskIdForArticle(article.id)
      : null;
    const [row] = await db
      .insert(risks)
      .values({
        articleId: article.id,
        ...toRiskInsertValues(persisted),
        ...(supersededId ? { supersedesId: supersededId } : {}),
      })
      .returning({ id: risks.id });

    if (options?.forceReprocess) {
      const retiredIds = await retirePriorArticleRisks(article.id, row!.id);
      console.log(
        `[batch-worker] force-reprocess url=${article.url} articleId=${articleId} newRisk=${row!.id} supersedes=${supersededId ?? "none"} retired=${retiredIds.join(",") || "none"}`,
      );
    }

    await persistRiskEmbedding(row!.id, persisted);

    await persistTranslatedArticleTitle(
      articleId,
      article.title,
      persisted.articleTitle,
    );

    await db
      .update(articles)
      .set({
        riskCount: sql`${articles.riskCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(articles.id, articleId));

    noteRiskSaved(row!.id);
    logSavedQuoteNotFound(row!.id, persisted);
    return {
      outcome: "done",
      riskId: row!.id,
      created: true,
      modelName: resolvedModel,
    };
  } catch (err) {
    if (err instanceof NoAiRiskError) {
      // Python found no AI-relevant risk in the page (B-4). Do not insert a
      // risks row and do not bump articles.risk_count — the article simply
      // carries no AI risk.
      console.log(
        `[batch-worker] no AI risk url=${article.url} articleId=${articleId} — skipping insert`,
      );
      return { outcome: "skipped", reason: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (isExecutionIntervalAbort(message)) throw err;
    if (
      err instanceof StubExtractionError ||
      isProcessingFailureMessage(message)
    ) {
      const riskId = await persistProcessingFailureRisk(articleId, message);
      if (riskId) {
        noteRiskSaved(riskId);
        console.log(
          `[batch-worker] processing failed url=${article.url} articleId=${articleId} heldRisk=${riskId} reason=${message}`,
        );
        return {
          outcome: "done",
          riskId,
          created: true,
          modelName: "unknown",
        };
      }
    }
    throw err;
  }
}
