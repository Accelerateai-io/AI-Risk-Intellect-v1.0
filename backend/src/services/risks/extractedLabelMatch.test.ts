import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  matchExtractedUrlRisk,
  parseListedChoice,
  parsePrimaryAndDomain,
  PRIMARY_DOMAIN_CHOICES,
  PRIMARY_RISK_CHOICES,
  primaryChoiceMatchesCatalog,
  strongestDescribedRiskId,
} from "./extractedLabelMatch.js";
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

describe("parseListedChoice", () => {
  it("reads the strongest primary risk and domain from model JSON", () => {
    assert.equal(
      parseListedChoice('{"primary_risk":"Operational"}', PRIMARY_RISK_CHOICES),
      "Operational",
    );
    assert.equal(
      parseListedChoice('{"domain":"AI System Safety, Failures, & Limitations"}', PRIMARY_DOMAIN_CHOICES),
      "AI System Safety, Failures, & Limitations",
    );
  });
});

describe("strongestDescribedRiskId", () => {
  it("keeps the model labels and picks the closest description", () => {
    const text = "Prompt injection exposes API keys after an agent reads a hidden instruction.";
    const rows = [
      row({
        riskId: "RISK-OTHER",
        description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
        primaryRisk: "Business Risks",
        domains: "Misinformation",
      }),
      row({
        riskId: "RISK-1",
        description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
        primaryRisk: "Technical Risks",
        domains: "Privacy and Security",
      }),
      row({
        riskId: "RISK-2",
        description: "Public backlash reduces customer trust and revenue.",
        primaryRisk: "Technical Risks",
        domains: "Privacy and Security",
      }),
    ];
    assert.equal(primaryChoiceMatchesCatalog("Technical", "Technical Risks"), true);
    assert.equal(
      strongestDescribedRiskId(text, "Technical", "Privacy & Security", rows),
      "RISK-1",
    );
  });
});

describe("parsePrimaryAndDomain", () => {
  it("reads both strongest labels from one model answer", () => {
    const parsed = parsePrimaryAndDomain(
      '{"primary_risk":"Technical","domain":"Privacy & Security"}',
    );
    assert.equal(parsed.primaryRisk, "Technical");
    assert.equal(parsed.domain, "Privacy & Security");
  });

  it("reads the primary risk domain from the incident classification answer", () => {
    const parsed = parsePrimaryAndDomain(
      '{"primary_risk":"Operational","primary_risk_domain":"Misinformation","secondary_risk_domains":[],"validation_result":"Pass"}',
    );
    assert.equal(parsed.primaryRisk, "Operational");
    assert.equal(parsed.domain, "Misinformation");
  });

  it("reads a taxonomy primary risk such as Technical Risk", () => {
    const parsed = parsePrimaryAndDomain(
      '{"primary_risk":"Technical Risk","secondary_risk":"Security Risk","primary_risk_domain":"Privacy & Security"}',
    );
    assert.equal(parsed.primaryRisk, "Technical");
    assert.equal(parsed.domain, "Privacy & Security");
  });
});

describe("matchExtractedUrlRisk", () => {
  it("sends the full extracted text once and keeps both labels", async () => {
    const text = "Prompt injection exposes API keys after an agent reads a hidden instruction.";
    let seen = "";
    const matched = await matchExtractedUrlRisk(text, {
      rows: [
        row({
          riskId: "RISK-1",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
        row({
          riskId: "RISK-2",
          description: "A scheduling delay in an office workflow.",
          primaryRisk: "Operational Risks",
          domains: "Human-Computer Interaction",
        }),
      ],
      complete: async (value) => {
        seen = value;
        return '{"primary_risk":"Technical","domain":"Privacy & Security"}';
      },
      completeAssessment: async (prompt) => {
        assert.match(prompt, /Prompt injection exposes API keys after an agent reads a hidden instruction/);
        assert.match(prompt, /Primary domain: Privacy & Security/);
        assert.match(prompt, /title=RISK-1/);
        assert.doesNotMatch(prompt, /title=RISK-2/);
        assert.match(prompt, /Do not assess by keywords/);
        return '{"risk_ids":["RISK-1"]}';
      },
      completeCheck: async (prompt) => {
        assert.match(prompt, /Prompt injection exposes API keys/);
        assert.match(prompt, /Primary risk: Technical/);
        assert.match(prompt, /Primary domain: Privacy & Security/);
        return '{"correct":true}';
      },
    });
    assert.equal(seen, text);
    assert.equal(matched.text, text);
    assert.equal(matched.initialPrimaryRisk, "Technical");
    assert.equal(matched.primaryRisk, "Technical");
    assert.equal(matched.domain, "Privacy & Security");
    assert.equal(matched.riskId, "RISK-1");
    assert.equal(matched.textCorrect, "correct");
  });

  it("retries from the primary risk and domain match until the text is correct", async () => {
    const text = "Prompt injection exposes API keys after an agent reads a hidden instruction.";
    const seen: string[] = [];
    const matched = await matchExtractedUrlRisk(text, {
      rows: [
        row({
          riskId: "RISK-1",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
        row({
          riskId: "RISK-1B",
          description: "Prompt injection exposes stored API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
      ],
      complete: async (value) => {
        seen.push(value);
        return '{"primary_risk":"Technical","domain":"Privacy & Security"}';
      },
      completeAssessment: async (prompt) => {
        assert.match(prompt, /Prompt injection exposes API keys after an agent reads a hidden instruction/);
        assert.match(prompt, /title=/);
        if (prompt.includes("risk_id=RISK-1\n")) return '{"risk_ids":["RISK-1"]}';
        return '{"risk_ids":["RISK-1B"]}';
      },
      completeCheck: async (prompt) => {
        if (prompt.includes("Risk id: RISK-1\n")) return '{"correct":false}';
        return '{"correct":true}';
      },
    });
    assert.equal(seen.length, 2);
    assert.match(seen[0], new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(seen[1], /Prompt injection exposes API keys/);
    assert.match(seen[1], /Do not repeat these risk ids: RISK-1/);
    assert.equal(matched.text, text);
    assert.equal(matched.initialPrimaryRisk, "Technical");
    assert.equal(matched.primaryRisk, "Technical");
    assert.equal(matched.domain, "Privacy & Security");
    assert.equal(matched.riskId, "RISK-1B");
    assert.equal(matched.textCorrect, "correct");
    assert.equal(matched.primaryRiskAssessment, "selected from title");
    assert.equal(matched.domainAssessment, "strongest");
    assert.equal(matched.riskIdAssessment, "strongest title");
  });

  it("keeps the contextual primary risk and domain and the assessed risk ids", async () => {
    const text = "Prompt injection exposes API keys after an agent reads a hidden instruction.";
    const matched = await matchExtractedUrlRisk(text, {
      rows: [
        row({
          riskId: "RISK-1",
          riskTitle: "Prompt injection leaks keys",
          description: "Prompt injection exposes API keys after an agent reads a hidden instruction.",
          primaryRisk: "Technical Risks",
          domains: "Privacy and Security",
        }),
        row({
          riskId: "RISK-BIZ",
          riskTitle: "Brand damage",
          description: "Public backlash reduces customer trust and revenue.",
          primaryRisk: "Business Risks",
          domains: "Misinformation",
        }),
      ],
      complete: async () => '{"primary_risk":"Business","primary_risk_domain":"Privacy & Security"}',
      completeCheck: async (prompt) => {
        assert.match(prompt, /Prompt injection exposes API keys after an agent reads a hidden instruction/);
        assert.match(prompt, /Primary risk: Technical/);
        return '{"correct":true}';
      },
      completeAssessment: async (prompt) => {
        assert.match(prompt, /Prompt injection exposes API keys after an agent reads a hidden instruction/);
        assert.match(prompt, /Primary domain: Privacy & Security/);
        assert.match(prompt, /title=Prompt injection leaks keys/);
        assert.doesNotMatch(prompt, /title=Brand damage/);
        assert.match(prompt, /Do not assess by keywords/);
        return '{"risk_ids":["RISK-1"]}';
      },
    });
    assert.equal(matched.text, text);
    assert.equal(matched.initialPrimaryRisk, "Business");
    assert.equal(matched.primaryRisk, "Technical");
    assert.equal(matched.domain, "Privacy & Security");
    assert.equal(matched.riskId, "RISK-1");
    assert.deepEqual(matched.riskIds, ["RISK-1"]);
  });
});
