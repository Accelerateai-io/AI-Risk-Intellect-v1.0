import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CatalogCacheRow } from "./riskCatalogMatch.service.js";
import { retrievalQuery, retrieveCatalogueCandidates } from "./catalogueProfiles.js";
import {
  applyCatalogueFirstLock,
  buildShortlistPrompt,
  catalogueLockedSelection,
  catalogueQuoteNotFoundLogFields,
  domainCheck,
  rankAffinity,
  referenceShortlistDiagnostic,
  isSupportedCatalogueModel,
  isCatalogueFirstEnabled,
  parseSelection,
  parseShortlist,
  quoteFoundInArticle,
  runCatalogueFirstMapping,
  selectCatalogMatches,
  validShortlistIds,
  type CatalogueInvoker,
} from "./catalogueFirst.service.js";

const rows: CatalogCacheRow[] = [
  {
    riskId: "RISK-1",
    riskTitle: "Bias",
    domains: "Discrimination and Toxicity",
    description: "Biased decisions harm a group.",
    executiveSummary: null,
    primaryRisk: "Technical",
    secondaryRisks: "Bias",
    embedding: null,
  },
  {
    riskId: "RISK-2",
    riskTitle: "Privacy",
    domains: "Privacy and Security",
    description: "Personal data leaks.",
    executiveSummary: null,
    primaryRisk: "Operational",
    secondaryRisks: "Privacy",
    embedding: null,
  },
  {
    riskId: "RISK-3",
    riskTitle: "Safety",
    domains: "AI System Safety, Failures, and Limitations",
    description: "The system fails open.",
    executiveSummary: null,
    primaryRisk: "Technical",
    secondaryRisks: "Safety",
    embedding: null,
  },
  {
    riskId: "RISK-4",
    riskTitle: "Misuse",
    domains: "Malicious Actors and Misuse",
    description: "The tool is misused.",
    executiveSummary: null,
    primaryRisk: "Business",
    secondaryRisks: "Misuse",
    embedding: null,
  },
];

const article = "The hiring model rejected qualified applicants from one neighborhood.";
const JOB_MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

function invokeQueue(answers: string[]): CatalogueInvoker {
  const pending = [...answers];
  return async () => ({
    text: pending.shift() ?? "",
    inputTokens: 10,
    outputTokens: 5,
    latencyMs: 4,
  });
}

function summaryJson(): string {
  return JSON.stringify({
    overview: "A hiring model rejected applicants from one neighborhood.",
    ai_technology: "hiring model",
    intended_purpose: "screen job applicants",
    actual_incident: "qualified applicants from one neighborhood were rejected",
    failure_mechanism: "the model treated neighborhood as a negative signal",
    affected_parties: "job applicants",
    actual_harm: "qualified people lost the chance of a job",
    risk_indicators: ["rejection", "neighborhood"],
    inferred_domain: "Discrimination and Toxicity",
    evidence_sentences: ["The hiring model rejected qualified applicants from one neighborhood."],
    claim_status: "reported_claim",
  });
}

function affinityJson(ids = ["RISK-1", "RISK-2", "RISK-3", "RISK-4"]): string {
  return JSON.stringify({
    rankings: ids.map((id, index) => ({
      risk_id: id,
      affinity_score: 90 - index * 10,
      incident_similarity: 4,
      failure_mechanism_similarity: 4,
      harm_similarity: 3,
      domain_relevance: 4,
      purpose_context: 4,
      explanation: `${id} matches the hiring rejection`,
    })),
  });
}

const FIVE = ["RISK-1", "RISK-2", "RISK-3", "RISK-4", "RISK-1"];

function pipeline(shortlistIds: string[], selection: string): CatalogueInvoker {
  return invokeQueue([
    summaryJson(),
    JSON.stringify({ risk_ids: shortlistIds }),
    affinityJson(),
    selection,
  ]);
}

function selectionJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    risk_id: "RISK-1",
    quote: "rejected qualified applicants",
    intent: "screening",
    likelihood: 3,
    impact: 4,
    own_domain: "Discrimination and Toxicity",
    reason: "same mechanism",
    ...overrides,
  });
}

describe("catalogue-first flag", () => {
  it("is off unless CATALOGUE_FIRST is explicitly enabled", () => {
    const saved = process.env.CATALOGUE_FIRST;
    delete process.env.CATALOGUE_FIRST;
    assert.equal(isCatalogueFirstEnabled(), false);
    process.env.CATALOGUE_FIRST = "false";
    assert.equal(isCatalogueFirstEnabled(), false);
    process.env.CATALOGUE_FIRST = "true";
    assert.equal(isCatalogueFirstEnabled(), true);
    if (saved === undefined) delete process.env.CATALOGUE_FIRST;
    else process.env.CATALOGUE_FIRST = saved;
  });

  it("accepts the job Haiku id and rejects a non-Bedrock id", () => {
    assert.equal(isSupportedCatalogueModel(JOB_MODEL), true);
    assert.equal(isSupportedCatalogueModel("gpt-5-mini"), false);
    assert.equal(isSupportedCatalogueModel(""), false);
  });
});

describe("selectCatalogMatches", () => {
  it("flag off uses the existing scorer and judge", async () => {
    let firstCalls = 0;
    let judgeCalls = 0;
    const result = await selectCatalogMatches({
      catalogueFirst: false,
      existing: async () => ["heuristic"],
      judge: async (matches) => {
        judgeCalls += 1;
        return matches.concat("judged");
      },
      first: async () => {
        firstCalls += 1;
        return ["first"];
      },
    });
    assert.deepEqual(result, ["heuristic", "judged"]);
    assert.equal(firstCalls, 0);
    assert.equal(judgeCalls, 1);
  });

  it("flag on is commented out and uses the existing scorer and judge", async () => {
    let existingCalls = 0;
    let judgeCalls = 0;
    let firstCalls = 0;
    const result = await selectCatalogMatches({
      catalogueFirst: true,
      existing: async () => {
        existingCalls += 1;
        return ["heuristic"];
      },
      judge: async (matches) => {
        judgeCalls += 1;
        return matches.concat("judged");
      },
      first: async () => {
        firstCalls += 1;
        return ["catalogue-first"];
      },
    });
    assert.deepEqual(result, ["heuristic", "judged"]);
    assert.equal(existingCalls, 1);
    assert.equal(judgeCalls, 1);
    assert.equal(firstCalls, 0);
  });
});

describe("shortlist validation", () => {
  const catalogueIds = new Set(rows.map((row) => row.riskId ?? ""));

  it("drops invalid ids", () => {
    assert.deepEqual(
      validShortlistIds(["RISK-1", "RISK-999", "RISK-1", "RISK-2"], catalogueIds),
      ["RISK-1", "RISK-2"],
    );
  });

  it("fewer than three valid ids is a weak shortlist", async () => {
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: invokeQueue([
        summaryJson(),
        JSON.stringify({ risk_ids: ["RISK-1", "NOPE", "ALSO-NOPE", "RISK-2", "GONE"] }),
      ]),
    });
    assert.equal(outcome.record.status, "needs_catalogue_review");
    assert.equal(outcome.record.reason, "weak_shortlist");
    assert.deepEqual(outcome.record.shortlistedIds, ["RISK-1", "RISK-2"]);
    assert.deepEqual(outcome.matches, []);
  });

  it("rejects a shortlist that is not five ids", () => {
    assert.equal(
      parseShortlist(JSON.stringify({ risk_ids: ["RISK-1"] }), catalogueIds),
      "invalid_output",
    );
  });
});

describe("final selection", () => {
  it("copies catalogue fields and keeps the quote", async () => {
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: pipeline(FIVE, selectionJson()),
    });
    assert.equal(outcome.record.status, "selected");
    assert.equal(outcome.record.selectedRiskId, "RISK-1");
    assert.equal(outcome.record.copied?.domains, "Discrimination and Toxicity");
    assert.equal(outcome.record.copied?.primaryRisk, "Technical");
    assert.equal(outcome.record.copied?.secondaryRisks, "Bias");
    assert.equal(outcome.record.domainCheck, "match");
    assert.equal(outcome.matches[0]?.selectionSource, "catalogue_first");
    assert.equal(outcome.matches[0]?.judgeVerdict, undefined);
    assert.equal(outcome.matches[0]?.riskId, "RISK-1");
    assert.equal(outcome.matches[0]?.selected, true);
    assert.equal(outcome.matches[0]?.affinityScore, 90);
    assert.equal(outcome.matches[0]?.accuracyPercent, 90);
    assert.equal(outcome.matches[0]?.domainMatchPercent, 80);
    assert.equal(outcome.matches[0]?.descriptionMatchPercent, 75);
    assert.deepEqual(
      outcome.matches.map((match) => match.riskId),
      ["RISK-1", "RISK-2", "RISK-3", "RISK-4"],
    );
    assert.equal(outcome.record.quote, "rejected qualified applicants");
    assert.equal(outcome.quoteNotFoundDiagnostic, null);
    assert.equal(
      quoteFoundInArticle(outcome.record.quote ?? "", article),
      true,
    );
  });

  it("rejects a selected id outside the shortlist", async () => {
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: pipeline(
        ["RISK-2", "RISK-3", "RISK-4", "RISK-2", "RISK-3"],
        selectionJson({ risk_id: "RISK-1" }),
      ),
    });
    assert.equal(outcome.record.reason, "unsupported_pick");
  });

  it("NONE stays in review and does not produce a catalogue match", async () => {
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: pipeline(FIVE, selectionJson({ risk_id: "NONE", quote: "" })),
    });
    assert.equal(outcome.record.status, "needs_catalogue_review");
    assert.equal(outcome.record.reason, "no_catalogue_match");
    assert.equal(outcome.matches.length, 4);
    assert.equal(outcome.matches.some((match) => match.selected), false);
  });

  it("rejects a quote that is not in the article", () => {
    assert.equal(quoteFoundInArticle("rejected qualified applicants", article), true);
    assert.equal(quoteFoundInArticle("this sentence is not in the article", article), false);
  });

  it("quote_not_found when the quote is missing from the article", async () => {
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: pipeline(FIVE, selectionJson({ quote: "invented quote" })),
    });
    assert.equal(outcome.record.status, "needs_catalogue_review");
    assert.equal(outcome.record.reason, "quote_not_found");
    assert.equal(outcome.record.selectedRiskId, null);
    assert.equal(outcome.record.quote, null);
    assert.equal(outcome.record.intent, null);
    assert.equal(outcome.record.likelihood, null);
    assert.equal(outcome.record.impact, null);
    assert.equal(outcome.record.domainCheck, null);
    assert.equal(outcome.matches.length, 4);
    assert.equal(outcome.matches.some((match) => match.selected), false);
    assert.equal(quoteFoundInArticle("a paraphrased hiring claim", article), false);
    const diagnostic = outcome.quoteNotFoundDiagnostic;
    assert.ok(diagnostic);
    assert.equal(diagnostic.attemptedSelectedRiskId, "RISK-1");
    assert.equal(diagnostic.quote, "invented quote");
    assert.equal(diagnostic.quoteFoundInArticle, false);
    assert.equal(diagnostic.modelId, JOB_MODEL);
    assert.deepEqual(
      catalogueQuoteNotFoundLogFields({
        diagnostic,
        riskRecordId: "18f33047-229b-4832-96ec-101c970b1096",
      }),
      {
        event: "catalogue_first_quote_not_found",
        riskRecordId: "18f33047-229b-4832-96ec-101c970b1096",
        modelId: JOB_MODEL,
        attemptedSelectedRiskId: "RISK-1",
        quote: "invented quote",
        quoteFoundInArticle: false,
      },
    );
  });

  it("invalid selection JSON is invalid_output", () => {
    assert.equal(parseSelection("not json"), "invalid_output");
  });

  it("retries a failed model call once", async () => {
    let calls = 0;
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: async () => {
        calls += 1;
        throw new Error("throttle");
      },
    });
    assert.equal(calls, 2);
    assert.equal(outcome.record.reason, "model_call_failed");
    assert.equal(outcome.record.modelId, JOB_MODEL);
  });

  it("sends the job model to every catalogue-first call", async () => {
    const seen: string[] = [];
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: async (call) => {
        seen.push(call.modelId);
        let text = summaryJson();
        if (call.system.startsWith("You shortlist")) {
          text = JSON.stringify({ risk_ids: FIVE });
        } else if (call.system.startsWith("You compare")) {
          text = affinityJson();
        } else if (call.system.startsWith("You select")) {
          text = selectionJson();
        }
        return { text, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
      },
    });
    assert.deepEqual(seen, [JOB_MODEL, JOB_MODEL, JOB_MODEL, JOB_MODEL]);
    assert.equal(outcome.record.modelId, JOB_MODEL);
    assert.equal(outcome.record.status, "selected");
    assert.equal(outcome.record.affinity?.[0]?.riskId, "RISK-1");
    assert.equal(outcome.record.contentSummary?.actualIncident.includes("neighborhood"), true);
  });

  it("does not call the model when the job model is not a Bedrock text model", async () => {
    let calls = 0;
    const outcome = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: "gpt-5-mini",
      loadRows: async () => rows,
      invoke: async () => {
        calls += 1;
        return { text: "", inputTokens: 0, outputTokens: 0, latencyMs: 0 };
      },
    });
    assert.equal(calls, 0);
    assert.equal(outcome.record.status, "needs_catalogue_review");
    assert.equal(outcome.record.reason, "model_unsupported");
    assert.deepEqual(outcome.matches, []);
  });
});

describe("applyCatalogueFirstLock", () => {
  it("copies catalogue fields and flags a domain mismatch without changing publication", () => {
    const extraction: Record<string, unknown> = {
      publication_status: "published",
      decision_reason: "VERIFIED",
      review_status: "approved",
      verifier_checks: { evidence_traceable: { pass: true } },
      risk: { domains: "Privacy and Security", primary_risk: "Business", secondary_risks: "Other" },
      catalogue_first: {
        enabled: true,
        status: "selected",
        reason: "selected",
        selectedRiskId: "RISK-1",
        shortlistedIds: ["RISK-1", "RISK-2", "RISK-3"],
        quote: "rejected qualified applicants",
        intent: "screening",
        likelihood: 3,
        impact: 4,
        ownDomain: "Privacy and Security",
        domainCheck: domainCheck("Privacy and Security", "Discrimination and Toxicity"),
        rationale: "same mechanism",
        copied: {
          domains: "Discrimination and Toxicity",
          primaryRisk: "Technical",
          secondaryRisks: "Bias",
        },
        contentSummary: null,
        affinity: null,
        referenceEvaluation: null,
        modelId: "sonnet",
      },
      risk_scoring: { likelihood: 1, impact: 1 },
    };
    applyCatalogueFirstLock(extraction);
    const risk = extraction.risk as { domains: string; primary_risk: string; secondary_risks: string };
    assert.equal(risk.domains, "Discrimination and Toxicity");
    assert.equal(risk.primary_risk, "Technical");
    assert.equal(risk.secondary_risks, "Bias");
    assert.equal(extraction.domain_check, "mismatch");
    assert.equal(extraction.publication_status, "published");
    assert.equal(extraction.decision_reason, "VERIFIED");
    assert.equal(extraction.review_status, "pending");
    assert.match(String(extraction.review_reason), /domain_mismatch/);
    assert.equal((extraction.risk_scoring as { likelihood: number }).likelihood, 3);
    assert.equal(
      (extraction.verifier_checks as { evidence_traceable: { pass: boolean } }).evidence_traceable.pass,
      true,
    );
  });

  it("holds quote_not_found with an empty mapping and pending review", () => {
    const extraction: Record<string, unknown> = {
      publication_status: "published",
      decision_reason: "VERIFIED",
      review_status: "approved",
      published_automatically: true,
      catalogue_first: {
        enabled: true,
        status: "needs_catalogue_review",
        reason: "quote_not_found",
        selectedRiskId: null,
        shortlistedIds: ["RISK-1", "RISK-2", "RISK-3"],
        quote: null,
        intent: null,
        likelihood: null,
        impact: null,
        ownDomain: null,
        domainCheck: null,
        copied: null,
        modelId: "sonnet",
      },
    };
    applyCatalogueFirstLock(extraction);
    const stored = extraction.catalogue_first as { selectedRiskId: null; quote: null };
    assert.equal(extraction.publication_status, "held");
    assert.equal(extraction.publication_decision, "hold");
    assert.equal(extraction.review_status, "pending");
    assert.equal(extraction.published_automatically, false);
    assert.equal(extraction.decision_reason, "quote_not_found");
    assert.equal(extraction.review_reason, "needs_catalogue_review: quote_not_found");
    assert.equal(stored.selectedRiskId, null);
    assert.equal(stored.quote, null);
  });

  it("holds NONE so the decision reason is not an AI-Q publish reason", () => {
    const extraction: Record<string, unknown> = {
      publication_status: "published",
      decision_reason: "VERIFIED",
      review_status: "approved",
      published_automatically: true,
      verifier_checks: { catalog_match: { pass: true } },
      catalogue_first: {
        enabled: true,
        status: "needs_catalogue_review",
        reason: "no_catalogue_match",
        selectedRiskId: null,
        shortlistedIds: ["RISK-1"],
        quote: null,
        intent: null,
        likelihood: null,
        impact: null,
        ownDomain: null,
        domainCheck: null,
        copied: null,
        modelId: "sonnet",
      },
    };
    applyCatalogueFirstLock(extraction);
    assert.equal(extraction.publication_status, "held");
    assert.equal(extraction.review_status, "pending");
    assert.equal(extraction.decision_reason, "no_catalogue_match");
    assert.equal(extraction.published_automatically, false);
    assert.equal(
      (extraction.verifier_checks as { catalog_match: { pass: boolean } }).catalog_match.pass,
      true,
    );
  });
});

describe("affinity and reference diagnostics", () => {
  it("ranks by affinity score and does not treat the score as a probability", () => {
    const ranked = rankAffinity(
      JSON.stringify({
        rankings: [
          {
            risk_id: "RISK-2",
            affinity_score: 40,
            incident_similarity: 2,
            failure_mechanism_similarity: 2,
            harm_similarity: 2,
            domain_relevance: 2,
            purpose_context: 2,
            explanation: "weaker",
          },
          {
            risk_id: "RISK-1",
            affinity_score: 80,
            incident_similarity: 5,
            failure_mechanism_similarity: 4,
            harm_similarity: 4,
            domain_relevance: 5,
            purpose_context: 4,
            explanation: "closer incident",
          },
        ],
      }),
      ["RISK-2", "RISK-1"],
    );
    assert.notEqual(ranked, "invalid_output");
    if (ranked === "invalid_output") return;
    assert.equal(ranked[0]?.riskId, "RISK-1");
    assert.equal(ranked[0]?.rank, 1);
    assert.equal(ranked[1]?.riskId, "RISK-2");
    assert.ok(ranked[0]!.affinityScore <= 100);
  });

  it("names a reference risk missing from the top five", () => {
    assert.deepEqual(referenceShortlistDiagnostic(["RISK-1", "RISK-2"], "RISK-9"), {
      expectedRiskId: "RISK-9",
      inTopFive: false,
      diagnostic: "expected_risk_not_in_shortlist",
    });
    assert.equal(referenceShortlistDiagnostic(["RISK-9"], "RISK-9")?.diagnostic, null);
  });

  it("puts the incident understanding ahead of the catalogue descriptions", () => {
    const prompt = buildShortlistPrompt(rows, {
      overview: "overview",
      aiTechnology: "model",
      intendedPurpose: "screen applicants",
      actualIncident: "neighborhood rejections",
      failureMechanism: "proxy bias",
      affectedParties: "applicants",
      actualHarm: "lost jobs",
      riskIndicators: ["rejection"],
      inferredDomain: "Discrimination and Toxicity",
      evidenceSentences: ["rejected qualified applicants"],
      claimStatus: "reported_claim",
    });
    assert.match(prompt, /neighborhood rejections/);
    assert.match(prompt, /Biased decisions harm a group/);
    assert.match(prompt, /RISK-1 \| Bias \| Discrimination and Toxicity/);
  });

  it("keeps the full description, including text past the old 320-character cut", () => {
    const marker = "misleading marketing claims about model capability";
    const long = `${"Capability wording ".repeat(30)}${marker}`;
    assert.ok(long.indexOf(marker) > 320);
    const prompt = buildShortlistPrompt(
      [{ ...rows[0], riskId: "RISK-841", description: long }],
      {
        overview: "overview",
        aiTechnology: "model",
        intendedPurpose: "clinical documentation",
        actualIncident: "marketed accuracy",
        failureMechanism: "misleading capability claim",
        affectedParties: "hospitals",
        actualHarm: "deceptive assurance",
        riskIndicators: ["hallucination"],
        inferredDomain: "Human-Computer Interaction",
        evidenceSentences: ["marketed a hallucination rate"],
        claimStatus: "confirmed_finding",
      },
    );
    assert.match(prompt, /misleading marketing claims about model capability/);
  });

  it("retrieves a capability-claim risk ahead of a hallucination risk when the mechanism differs", () => {
    const summary = {
      overview: "A hospital vendor marketed a clinical model with a stated hallucination rate.",
      aiTechnology: "clinical generative model",
      intendedPurpose: "support hospital documentation",
      actualIncident: "The vendor published a capability claim the investigation found deceptive.",
      failureMechanism: "misleading marketing of AI capability",
      affectedParties: "hospitals and patients",
      actualHarm: "purchasers relied on a false assurance",
      riskIndicators: ["hallucination rate"],
      evidenceSentences: ["The company marketed the hallucination rate as a capability guarantee."],
    };
    const query = retrievalQuery(summary);
    const hallucination: CatalogCacheRow = {
      ...rows[0],
      riskId: "RISK-1002",
      riskTitle: "Clinical hallucination",
      domains: "Misinformation",
      description: "Hallucination risk occurs when a clinical model generates false statements and accuracy falls.",
      embedding: null,
    };
    const capability: CatalogCacheRow = {
      ...rows[1],
      riskId: "RISK-841",
      riskTitle: "Capability misrepresentation",
      domains: "Human-Computer Interaction",
      description: `${"User expectation wording. ".repeat(40)}This includes misleading marketing claims and inadequate capability documentation.`,
      embedding: null,
    };
    const ranked = retrieveCatalogueCandidates({
      rows: [hallucination, capability],
      profiles: [],
      queryText: query.text,
      weights: query.weights,
      queryEmbedding: null,
      limit: 2,
    });
    assert.equal(ranked[0]?.riskId, "RISK-841");
  });

  it("logs the reference miss and still refuses a score of zero", async () => {
    const missed = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      expectedRiskId: "RISK-99",
      loadRows: async () => rows,
      invoke: pipeline(FIVE, selectionJson()),
    });
    assert.equal(missed.record.referenceEvaluation?.diagnostic, "expected_risk_not_in_shortlist");
    assert.equal(missed.record.status, "selected");

    const unscored = await runCatalogueFirstMapping({
      articleText: article,
      overview: "Hiring model",
      modelId: JOB_MODEL,
      loadRows: async () => rows,
      invoke: pipeline(FIVE, selectionJson({ likelihood: 0, impact: 4 })),
    });
    assert.equal(unscored.record.reason, "invalid_output");
    assert.equal(unscored.matches.length, 4);
    assert.equal(unscored.matches.some((match) => match.selected), false);
  });
});

describe("locked catalogue fields", () => {
  it("keeps the copied category when a later correction would replace it", async () => {
    const { applyPreSaveFieldValidation } = await import("./preSaveFieldValidation.js");
    const extraction: Record<string, unknown> = {
      risk: {
        risk_title: "Hiring rejection",
        description: "The hiring model rejected qualified applicants from one neighborhood.",
        domains: "Discrimination and Toxicity",
        primary_risk: "Technical",
        secondary_risks: "Bias",
        intent: "Accidental",
      },
      catalogue_first: {
        enabled: true,
        status: "selected",
        copied: {
          domains: "Discrimination and Toxicity",
          primaryRisk: "Technical",
          secondaryRisks: "Bias",
        },
        intent: "Accidental",
        likelihood: 3,
        impact: 4,
        rationale: "same mechanism",
      },
    };
    process.env.AIRI_KEYWORD_INTENT = "1"; // old keyword intent rule; off by default under taxonomy v2
    try {
      applyPreSaveFieldValidation(
        extraction,
        "The attacker deliberately used the hiring model to reject qualified applicants from one neighborhood.",
      );
    } finally {
      delete process.env.AIRI_KEYWORD_INTENT;
    }
    const risk = extraction.risk as { intent: string; primary_risk: string; domains: string };
    assert.equal(risk.intent, "Accidental");
    assert.equal(risk.primary_risk, "Technical");
    assert.equal(risk.domains, "Discrimination and Toxicity");
    assert.ok(catalogueLockedSelection(extraction));
    assert.match(String(extraction.review_reason), /catalogue_field_locked: intent/);
  });
});
