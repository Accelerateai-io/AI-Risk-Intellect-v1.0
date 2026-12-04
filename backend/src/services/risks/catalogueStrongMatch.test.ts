import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  matchExtractedTextToCatalogue,
  matchStrongCatalogueRisks,
  scoreCatalogueTaxonomy,
  STRONG_MATCH_MIN_PERCENT,
} from "./catalogueStrongMatch.service.js";
import type { CatalogCacheRow } from "./riskCatalogMatch.service.js";

function row(partial: Partial<CatalogCacheRow> & Pick<CatalogCacheRow, "riskId">): CatalogCacheRow {
  return {
    riskTitle: partial.riskId,
    domains: "Privacy and Security",
    description: "A catalogue description of the harm.",
    executiveSummary: null,
    primaryRisk: "Technical Risks",
    secondaryRisks: "Security Risk",
    embedding: null,
    ...partial,
  };
}

describe("scoreCatalogueTaxonomy", () => {
  it("weights an exact primary at 90 and the secondary at 10", () => {
    const scored = scoreCatalogueTaxonomy(
      {
        domain: "2. Privacy & Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        domain: "Privacy and Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
    );
    assert.equal(scored.domainMatch, true);
    assert.equal(scored.primaryPercent, 100);
    assert.equal(scored.secondaryPercent, 100);
    assert.equal(scored.matchPercent, 100);
  });

  it("stays strong on an exact primary when the secondary class differs", () => {
    const scored = scoreCatalogueTaxonomy(
      {
        domain: "Privacy and Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        domain: "Privacy and Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Strategic Risk",
      },
    );
    assert.equal(scored.matchPercent, 90);
    assert.ok(scored.matchPercent >= STRONG_MATCH_MIN_PERCENT);
  });

  it("rejects a different domain and a merely related primary", () => {
    const otherDomain = scoreCatalogueTaxonomy(
      {
        domain: "Privacy and Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        domain: "Misinformation",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
    );
    assert.equal(otherDomain.domainMatch, false);

    const relatedPrimary = scoreCatalogueTaxonomy(
      {
        domain: "Privacy and Security",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        domain: "Privacy and Security",
        primaryRisk: "Operational Risks",
        secondaryRisk: "Security Risk",
      },
    );
    assert.ok(relatedPrimary.matchPercent < STRONG_MATCH_MIN_PERCENT);
  });
});

describe("matchStrongCatalogueRisks", () => {
  const catalog = [
    row({ riskId: "RISK-1", riskTitle: "Prompt injection leaks keys", description: "Prompt injection exposes API keys." }),
    row({ riskId: "RISK-2", riskTitle: "Weak related control", secondaryRisks: "Strategic Risk" }),
    row({ riskId: "RISK-3", domains: "Misinformation", riskTitle: "False output" }),
    row({ riskId: "RISK-4", primaryRisk: "Business Risks", riskTitle: "Brand damage" }),
  ];

  it("keeps only the model-confirmed strong risk ids, at most five", async () => {
    const matches = await matchStrongCatalogueRisks(
      {
        domain: "Privacy and Security",
        title: "Prompt injection leaked API keys",
        description: "An agent exposed API keys after a prompt injection.",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        rows: catalog,
        complete: async () =>
          JSON.stringify({
            matches: [
              { risk_id: "RISK-2", strong_match: true, strength: 40, reasoning: "weaker" },
              { risk_id: "RISK-1", strong_match: true, strength: 96, reasoning: "same key leak" },
              { risk_id: "RISK-3", strong_match: true, strength: 99, reasoning: "wrong domain" },
              { risk_id: "RISK-9", strong_match: true, strength: 99, reasoning: "not in catalogue" },
            ],
          }),
      },
    );
    assert.deepEqual(
      matches.map((match) => match.riskId),
      ["RISK-1", "RISK-2"],
    );
    assert.equal(matches[0]?.matchPercent, 100);
    assert.equal(matches[1]?.matchPercent, 90);
  });

  it("returns the strongest primary matches when the model confirms none", async () => {
    const matches = await matchStrongCatalogueRisks(
      {
        domain: "Privacy and Security",
        title: "Prompt injection leaked API keys",
        description: "An agent exposed API keys after a prompt injection.",
        intent: "Malicious",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        rows: catalog,
        complete: async () => JSON.stringify({ matches: [] }),
      },
    );
    assert.deepEqual(
      matches.map((match) => match.riskId),
      ["RISK-1", "RISK-2"],
    );
    assert.ok(matches.every((match) => match.primaryPercent === 100));
    assert.ok(matches.length <= 5);
  });

  it("ranks the same primary by secondary, then domain, intent, description, and title", async () => {
    const matches = await matchStrongCatalogueRisks(
      {
        domain: "Privacy and Security",
        title: "Prompt injection leaked API keys",
        description: "Prompt injection exposes API keys from an agent.",
        intent: "Malicious",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Security Risk",
      },
      {
        rows: [
          row({
            riskId: "RISK-A",
            riskTitle: "Unrelated title",
            description: "Something else entirely about scheduling.",
            intent: "Accidental",
            secondaryRisks: "Strategic Risk",
          }),
          row({
            riskId: "RISK-B",
            riskTitle: "Prompt injection leaks keys",
            description: "Prompt injection exposes API keys.",
            intent: "Malicious",
          }),
        ],
        complete: async () => JSON.stringify({ matches: [] }),
      },
    );
    assert.deepEqual(
      matches.map((match) => match.riskId),
      ["RISK-B", "RISK-A"],
    );
  });
});

describe("matchExtractedTextToCatalogue", () => {
  it("takes primary risk and domain from the strongest text match", async () => {
    const matched = await matchExtractedTextToCatalogue(
      "Prompt injection exposes API keys after an agent reads a hidden instruction.",
      {
        rows: [
          row({
            riskId: "RISK-1",
            riskTitle: "Prompt injection leaks keys",
            description: "Prompt injection exposes API keys.",
            primaryRisk: "Technical Risks",
            domains: "Privacy and Security",
          }),
          row({
            riskId: "RISK-1B",
            riskTitle: "Another key leak",
            description: "Prompt injection exposes stored API keys from tools.",
            primaryRisk: "Technical Risks",
            domains: "Privacy & Security",
          }),
          row({
            riskId: "RISK-2",
            riskTitle: "Brand damage",
            description: "Public backlash reduces customer trust and revenue.",
            primaryRisk: "Business Risks",
            domains: "Socioeconomic and Environmental",
          }),
        ],
      },
    );
    assert.equal(
      matched?.text,
      "Prompt injection exposes API keys after an agent reads a hidden instruction.",
    );
    assert.equal(matched?.primaryRisk, "Technical Risks");
    assert.equal(matched?.domain, "Privacy and Security");
    assert.equal(matched?.riskId, "RISK-1");
  });

  it("keeps the chosen primary risk and domain when selecting the risk", async () => {
    const text =
      "Prompt injection exposes API keys after an agent reads a hidden instruction.";
    const matched = await matchExtractedTextToCatalogue(text, {
      rows: [
        row({
          riskId: "RISK-OTHER",
          riskTitle: "Prompt injection exposes API keys",
          description:
            "Prompt injection exposes API keys after an agent reads a hidden instruction during a false claim.",
          primaryRisk: "Business Risks",
          domains: "Misinformation",
        }),
        row({
          riskId: "RISK-A",
          riskTitle: "Prompt injection exposes API keys",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
        row({
          riskId: "RISK-B",
          riskTitle: "Prompt injection exposes stored keys",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
        row({
          riskId: "RISK-C",
          riskTitle: "Prompt injection exposes secret keys",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
      ],
    });
    assert.equal(matched?.text, text);
    assert.equal(matched?.primaryRisk, "Technical Risks");
    assert.equal(matched?.domain, "Privacy and Security");
    assert.equal(matched?.riskId, "RISK-A");
  });
});
