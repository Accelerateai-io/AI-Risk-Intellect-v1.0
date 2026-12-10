import { abandonEmptyArticleShell } from "../../ingestion/articleShellDedup.js";
import { extractTitleFromHtml } from "../../ingestion/extractText.js";
import {
  detectBotBlockPage,
  getExcludedNonAiTopicSkipReason,
  looksLikeSoft404,
  SkipIngest,
} from "../../ingestion/filters.js";
import {
  ArticleDuplicateError,
  applyIngestToArticle,
  checkArticleDedupExcluding,
  type DedupeReason,
} from "../../ingestion/persist.js";
import {
  pythonIngestHtml,
  pythonIngestPdf,
} from "../../ingestion/pythonBridge.js";
// import { pythonExtractRisk } from "../../extraction/pythonBridge.js";
// import { matchStrongCatalogueRisks } from "../risks/catalogueStrongMatch.service.js";
import { matchExtractedUrlRisk } from "../risks/extractedLabelMatch.js";
import { rememberUrlIngestCatalogue } from "./urlIngestCatalogue.js";
import { fetchViaReader, readerFallbackEnabled } from "./readerFallback.js";
import {
  fetchPageContentDetailed,
  formatPageFetchSkipReason,
  validateUrl,
  UrlFetchError,
} from "../../utils/fetchUtils.js";
import { parseArxivAbsId, resolveArxivSource } from "../../ingestion/arxiv.js";
import {
  extractionQuarantineReason,
  readExtractionQuality,
} from "../../ingestion/extractionQuality.js";
import { recordQuarantine, releaseQuarantine } from "../../ingestion/quarantine.js";
import { researchSourceSkipReason } from "../../ingestion/researchSources.js";
import { getJobRunSignal } from "../jobs/jobTimeout.service.js";
import {
  noteFeedStored,
  noteFeedStoreStarted,
  noteWebsiteExtractCompleted,
  noteWebsiteExtractStarted,
  noteWebsiteFetchStarted,
} from "../jobs/jobPipelineTrace.js";

export type ProcessUrlSuccess = {
  outcome: "done";
  articleId: number;
  title: string | null;
};

export type ProcessUrlSkipped = {
  outcome: "skipped";
  reason: string;
};

export type ProcessUrlResult = ProcessUrlSuccess | ProcessUrlSkipped;

/**
 * Port of `process_url_to_db` — fetch, extract, dedupe, persist on existing article.
 *
 * Terminal outcomes for the worker:
 * - `done` — content stored on article
 * - `skipped` — dedupe, fetch failed, soft-404, not AI-related, etc.
 * - `error` — thrown to caller for exception handling
 */
/**
 * DEBUG: after text extraction, one model call reads that full text and
 * returns the strongest primary risk and primary domain together.
 * Those labels are matched to the same extracted text to choose the risk,
 * then the full text is checked and printed as correct or not correct.
 * Those risk ids are the catalogue match. A second catalogue search stays off.
 */
/** Our v9 picker, run as a local service (picker_v9/service.py). Used only when AIRI_PICKER=v9. */
async function pickWithV9(text: string): Promise<{
  riskIds: string[];
  primaryRisk: string;
  domain: string;
  riskTitle: string;
  picker: Record<string, unknown>;
}> {
  const base = process.env.PICKER_URL?.trim() || "http://127.0.0.1:5070";
  const res = await fetch(`${base}/pick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`picker ${res.status}: ${String(body.error ?? "")}`);
  const picked = String(body.picked_risk_id ?? "");
  const finalists = Array.isArray(body.finalists) ? body.finalists.map(String) : [];
  const isNone = !picked || picked === "NONE";
  console.log("[picker-v9] pick:", picked || "(none)", "| decision:", body.decision, "| reasons:", body.review_reasons);
  return {
    riskIds: isNone ? [] : [picked, ...finalists.filter((id) => id !== picked)],
    primaryRisk: String(body.primary_risk ?? ""),
    domain: String(body.mit_domain ?? ""),
    riskTitle: String(body.risk_title ?? ""),
    picker: body,
  };
}

async function extractRiskAndStop(value: {
  url: string;
  title: string;
  text: string;
  details?: unknown;
  quality: unknown;
}): Promise<{
  riskIds: string[];
  primaryRisk: string;
  domain: string;
  riskTitle: string;
  picker?: Record<string, unknown>;
} | null> {
  if (process.env.AIRI_PICKER?.trim() === "v9") {
    try {
      return await pickWithV9(value.text);
    } catch (err) {
      console.log("[picker-v9] failed:", err instanceof Error ? err.message : String(err));
      return {
        riskIds: [],
        primaryRisk: "",
        domain: "",
        riskTitle: "",
        picker: { decision: "REVIEW", review_reasons: [`the picker failed (${(err instanceof Error ? err.message : String(err)).slice(0, 160)}); held for a person`] },
      };
    }
  }
  // Secondary-risk mapping LLM commented out.
  // const result = await pythonExtractRisk({
  //   text: value.text,
  //   title: value.title,
  //   url: value.url,
  // });

  // Catalogue mapping LLM commented out.
  // const matches = await matchStrongCatalogueRisks({
  //   domain: String(risk.domains ?? ""),
  //   title: String(risk.risk_title ?? value.title),
  //   description: String(risk.description ?? ""),
  //   primaryRisk: String(risk.primary_risk ?? ""),
  //   secondaryRisk: String(risk.secondary_risks ?? ""),
  //   intent: String(risk.intent ?? ""),
  // });

  let found: {
    riskIds: string[];
    primaryRisk: string;
    domain: string;
    riskTitle: string;
  } | null = null;
  try {
    const matched = await matchExtractedUrlRisk(value.text);
    console.log("[url-ingest] extracted text:", matched.text);
    console.log("[url-ingest] initial primary risk:", matched.initialPrimaryRisk);
    console.log("[url-ingest] primary risk after selection:", matched.primaryRisk);
    console.log("[url-ingest] primary domain:", matched.domain);
    console.log("[url-ingest] primary risk assessment:", matched.primaryRiskAssessment || "(none)");
    console.log("[url-ingest] primary domain assessment:", matched.domainAssessment || "(none)");
    console.log("[url-ingest] risk id:", matched.riskId || "(none)");
    console.log("[url-ingest] risk ids:", matched.riskIds.join(", ") || "(none)");
    console.log("[url-ingest] risk id assessment:", matched.riskIdAssessment || "(none)");
    console.log("[url-ingest] risk:", matched.riskTitle || "(none)");
    console.log("[url-ingest] extracted text correct:", matched.textCorrect);
    const riskIds = matched.riskId
      ? [matched.riskId, ...matched.riskIds.filter((id) => id !== matched.riskId)]
      : matched.riskIds;
    if (riskIds.length > 0) {
      found = {
        riskIds,
        primaryRisk: matched.primaryRisk,
        domain: matched.domain,
        riskTitle: matched.riskTitle,
      };
    }
  } catch (err) {
    console.log("[url-ingest] extracted text:", value.text);
    console.log("[url-ingest] initial primary risk:");
    console.log("[url-ingest] primary risk after selection:");
    console.log("[url-ingest] primary domain:");
    console.log("[url-ingest] primary risk assessment: (none)");
    console.log("[url-ingest] primary domain assessment: (none)");
    console.log("[url-ingest] risk id: (none)");
    console.log("[url-ingest] risk ids: (none)");
    console.log("[url-ingest] risk id assessment: (none)");
    console.log("[url-ingest] risk: (none)");
    console.log("[url-ingest] extracted text correct: not correct");
    console.log(
      "[url-ingest] label match failed:",
      err instanceof Error ? err.message : String(err),
    );
  }

  // A second catalogue search would choose different risk ids. The ids above are kept.
  // try {
  //   const result = await pythonExtractRisk({
  //     text: value.text,
  //     title: value.title,
  //     url: value.url,
  //   });
  //   const risk = result.object.risk ?? {};
  //   await matchStrongCatalogueRisks({
  //     domain: String(risk.domains ?? ""),
  //     title: String(risk.risk_title ?? value.title),
  //     description: String(risk.description ?? ""),
  //     primaryRisk: String(risk.primary_risk ?? ""),
  //     secondaryRisk: String(risk.secondary_risks ?? ""),
  //     intent: String(risk.intent ?? ""),
  //   });
  // } catch {
  //   // Catalogue failure does not change the url-ingest logs. Ingest continues.
  // }

  // return { outcome: "skipped", reason: "stopped after catalogue match" };
  return found;
}

function dedupeSkipReason(
  canonicalArticleId: number,
  reason: DedupeReason,
): string {
  const why =
    reason === "content"
      ? "same extracted text as that article"
      : "this URL is already stored on that article";
  return `dedupe hit → article ${canonicalArticleId} (${why})`;
}

async function skipForDedup(
  articleId: number,
  canonicalArticleId: number,
  reason: DedupeReason,
  jobId?: number,
): Promise<ProcessUrlSkipped> {
  if (jobId != null && canonicalArticleId !== articleId) {
    await abandonEmptyArticleShell({
      jobId,
      shellArticleId: articleId,
      canonicalArticleId,
    });
  }
  return {
    outcome: "skipped",
    reason: dedupeSkipReason(canonicalArticleId, reason),
  };
}

export async function processUrlToDb(
  url: string,
  articleId: number,
  options?: { title?: string; jobId?: number },
): Promise<ProcessUrlResult> {
  try {
    await validateUrl(url);
  } catch (err) {
    const msg =
      err instanceof UrlFetchError ? err.message : "URL validation failed";
    return { outcome: "skipped", reason: msg };
  }

  // Research papers are out of scope (25 Nov 2026): skip before any fetch or
  // LLM call, whichever way the URL arrived (feed, manual job, rerun).
  const researchSkip = researchSourceSkipReason(url);
  if (researchSkip) {
    return { outcome: "skipped", reason: researchSkip };
  }

  const signal = getJobRunSignal();
  noteWebsiteFetchStarted();

  // BUG-09: arxiv.org/abs pages are HTML, so fetching them ingests the abstract
  // as if it were the paper. Rewrite to the version-less PDF and send it down
  // the existing PDF path. Withdrawn sources (current PDF 404s, or the abstract
  // page's submission history is marked withdrawn) are skipped (not ingested)
  // with reason "Source withdrawn by authors" rather than falling back to an
  // older version.
  // Titles fall back to "Untitled", never the raw URL (titles). For arXiv the
  // /abs/ page is rewritten to a PDF (title-less), so capture the real title
  // from the abstract HTML's <title>/citation_title before the rewrite.
  const UNTITLED = "Untitled";
  let fetched: Awaited<ReturnType<typeof fetchPageContentDetailed>>;
  let usedReader = false;
  let arxivTitle = "";
  const arxivId = parseArxivAbsId(url);
  if (arxivId) {
    const resolution = await resolveArxivSource({
      id: arxivId,
      fetchAbsHtml: async (absUrl) => {
        const r = await fetchPageContentDetailed(absUrl, 30_000, signal);
        if (r.ok && r.page.kind === "html") {
          if (!arxivTitle) arxivTitle = extractTitleFromHtml(r.page.html);
          return { ok: true, html: r.page.html };
        }
        return { ok: false };
      },
      fetchPdf: async (pdfUrl) => {
        const r = await fetchPageContentDetailed(pdfUrl, 30_000, signal);
        if (r.ok && r.page.kind === "pdf") {
          return { ok: true, bytes: r.page.bytes };
        }
        const statusMatch = !r.ok ? /HTTP (\d+)/.exec(r.reason) : null;
        return { ok: false, status: statusMatch ? Number(statusMatch[1]) : 0 };
      },
    });
    if (resolution.kind === "withdrawn") {
      // Skipped (not ingested): the withdrawn paper is not stored as a valid
      // source; the skip reason is "Source withdrawn by authors".
      return { outcome: "skipped", reason: resolution.reason };
    }
    if (resolution.kind === "fetch_failed") {
      return { outcome: "skipped", reason: resolution.reason };
    }
    fetched = {
      ok: true,
      page: { kind: "pdf", bytes: resolution.bytes, title: arxivTitle },
    };
  } else {
    fetched = await fetchPageContentDetailed(url, 30_000, signal);
    // Backup: when our server is blocked (bot protection, 403/406/429) try a public reader service.
    if (
      readerFallbackEnabled() &&
      (!fetched.ok || (fetched.page.kind === "html" && detectBotBlockPage(fetched.page.html)))
    ) {
      const viaReader = await fetchViaReader(url, signal);
      if (viaReader) {
        fetched = { ok: true, page: viaReader };
        usedReader = true;
      }
    }
  }
  if (!fetched.ok) {
    const reason = formatPageFetchSkipReason(fetched.reason);
    await recordQuarantine({
      url,
      title: options?.title,
      reason,
      status: "fetch_quarantine",
      responseMeta: { reason: fetched.reason },
    });
    return { outcome: "skipped", reason };
  }

  const page = fetched.page;
  const title = options?.title?.trim() || page.title?.trim() || arxivTitle || "";

  try {
    if (page.kind === "pdf") {
      let result;
      try {
        noteWebsiteExtractStarted();
        result = await pythonIngestPdf(page.bytes, {
          url,
          title,
          skipAiCheck: true,
        });
      } catch (err) {
        if (err instanceof SkipIngest) {
          return { outcome: "skipped", reason: err.message };
        }
        throw err;
      }

      noteWebsiteExtractCompleted(result.text.trim().length);

      const pdfQuality = readExtractionQuality(result.details);
      const pdfQualityReason = extractionQuarantineReason(pdfQuality);
      if (pdfQualityReason) {
        await recordQuarantine({
          url,
          title,
          extractedText: result.text,
          qualityScore: pdfQuality?.score ?? null,
          validation: pdfQuality,
          reason: pdfQualityReason,
          sourceType: "pdf",
          status: "extraction_quarantine",
        });
      }

      // return extractRiskAndStop({
      //   url,
      //   title: result.title || title,
      //   text: result.text,
      //   details: result.details,
      //   quality: pdfQuality,
      // });
      const urlCatalogue = await extractRiskAndStop({
        url,
        title: result.title || title,
        text: result.text,
        details: result.details,
        quality: pdfQuality,
      });
      if (urlCatalogue) rememberUrlIngestCatalogue(articleId, urlCatalogue);

      // With AIRI_PICKER=v9 our picker decides AI vs not-AI; India's keyword topic gate stays off.
      const excludedAfterExtract = process.env.AIRI_PICKER?.trim() === "v9" ? null : getExcludedNonAiTopicSkipReason({
        url,
        title: result.title || title,
        text: result.text,
      });
      if (excludedAfterExtract) {
        return { outcome: "skipped", reason: excludedAfterExtract };
      }

      const dup = await checkArticleDedupExcluding(
        { url, text: result.text },
        articleId,
      );
      if (dup) {
        return skipForDedup(articleId, dup.article.id, dup.reason, options?.jobId);
      }

      noteFeedStoreStarted();
      await releaseQuarantine(url);
      const article = await applyIngestToArticle(articleId, {
        text: result.text,
        html: null,
        url,
        // Title precedence: manual (caller-supplied) -> arXiv abstract title ->
        // PDF-extracted title -> Untitled. Previously the PDF title won over the
        // manual/arXiv title. (titles review)
        title:
          options?.title?.trim() ||
          arxivTitle.trim() ||
          result.title?.trim() ||
          UNTITLED,
      });
      noteFeedStored(result.text.trim().length);

      return {
        outcome: "done",
        articleId: article.id,
        title: article.title,
      };
    }

    let html = page.html;
    if (!html.trim()) {
      return { outcome: "skipped", reason: "empty html" };
    }

    const botBlockBeforeExtract = detectBotBlockPage(html);
    if (botBlockBeforeExtract) {
      return { outcome: "skipped", reason: botBlockBeforeExtract };
    }

    // Title precedence: manual (caller-supplied) -> page/arXiv meta title ->
    // re-extracted <title>. Manual must win over the scraped title. (titles review)
    const pageTitle =
      options?.title?.trim() || page.title?.trim() || extractTitleFromHtml(html) || "";
    const minTextBytes = 200;

    let text: string;
    let htmlDetails: unknown;
    try {
      noteWebsiteExtractStarted();
      const extracted = await pythonIngestHtml(html, {
        url,
        title: pageTitle,
        skipAiCheck: true,
      });
      text = extracted.text;
      htmlDetails = extracted.details;
    } catch (err) {
      if (!(err instanceof SkipIngest)) throw err;
      // Backup: page too thin or a block page after extraction -> try the reader once.
      const viaReader = !usedReader && readerFallbackEnabled() ? await fetchViaReader(url, signal) : null;
      if (!viaReader) {
        return { outcome: "skipped", reason: err.message };
      }
      try {
        const extracted = await pythonIngestHtml(viaReader.html, {
          url,
          title: pageTitle || viaReader.title,
          skipAiCheck: true,
        });
        text = extracted.text;
        htmlDetails = extracted.details;
        html = viaReader.html;
        usedReader = true;
      } catch (err2) {
        if (err2 instanceof SkipIngest) {
          return { outcome: "skipped", reason: err.message };
        }
        throw err2;
      }
    }
    // Backup: the page came through but with almost no article text (e.g. a script shell of ~70 words) -> try the reader once
    // and keep whichever text is longer.
    const wordsOf = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;
    if (!usedReader && readerFallbackEnabled() && wordsOf(text) < 150) {
      const viaReader = await fetchViaReader(url, signal);
      if (viaReader) {
        try {
          const extracted = await pythonIngestHtml(viaReader.html, { url, title: pageTitle || viaReader.title, skipAiCheck: true });
          if (wordsOf(extracted.text) > wordsOf(text)) {
            console.log(`[fetch] thin page (${wordsOf(text)} words); reader gave ${wordsOf(extracted.text)} words url=${url}`);
            text = extracted.text;
            htmlDetails = extracted.details;
            html = viaReader.html;
            usedReader = true;
          }
        } catch {
          // keep the original text
        }
      }
    }

    noteWebsiteExtractCompleted(text.trim().length);

    const htmlQuality = readExtractionQuality(htmlDetails);
    const htmlQualityReason = extractionQuarantineReason(htmlQuality);
    if (htmlQualityReason) {
      await recordQuarantine({
        url,
        title: pageTitle,
        extractedText: text,
        qualityScore: htmlQuality?.score ?? null,
        validation: htmlQuality,
        reason: htmlQualityReason,
        sourceType: "html",
        status: "extraction_quarantine",
      });
    }

    // return extractRiskAndStop({
    //   url,
    //   title: pageTitle,
    //   text,
    //   details: htmlDetails,
    //   quality: htmlQuality,
    // });
    const urlCatalogue = await extractRiskAndStop({
      url,
      title: pageTitle,
      text,
      details: htmlDetails,
      quality: htmlQuality,
    });
    if (urlCatalogue) rememberUrlIngestCatalogue(articleId, urlCatalogue);

    // With AIRI_PICKER=v9 our picker decides AI vs not-AI; India's keyword topic gate stays off.
    const excludedAfterExtract = process.env.AIRI_PICKER?.trim() === "v9" ? null : getExcludedNonAiTopicSkipReason({
      url,
      title: pageTitle,
      text,
    });
    if (excludedAfterExtract) {
      return { outcome: "skipped", reason: excludedAfterExtract };
    }

    if (
      looksLikeSoft404(html, 200, {
        extractedText: text,
        minTextBytes,
      })
    ) {
      const botBlockAfterExtract = detectBotBlockPage(html, {
        extractedText: text,
      });
      return {
        outcome: "skipped",
        reason: botBlockAfterExtract ?? "soft-404 or too little text",
      };
    }

    const dup = await checkArticleDedupExcluding({ url, text }, articleId);
    if (dup) {
      return skipForDedup(articleId, dup.article.id, dup.reason, options?.jobId);
    }

    noteFeedStoreStarted();
    await releaseQuarantine(url);
    const article = await applyIngestToArticle(articleId, {
      text,
      html,
      url,
      title: pageTitle || UNTITLED,
    });
    noteFeedStored(text.trim().length);

    return {
      outcome: "done",
      articleId: article.id,
      title: article.title,
    };
  } catch (err) {
    if (err instanceof SkipIngest) {
      return { outcome: "skipped", reason: err.message };
    }
    if (err instanceof ArticleDuplicateError) {
      return skipForDedup(articleId, err.article.id, err.reason, options?.jobId);
    }
    throw err;
  }
}
