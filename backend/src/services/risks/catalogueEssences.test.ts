import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapCatalogueRisks } from "./catalogueMapping.service.js";
import {
  ensureThreeEssences,
  parseEssenceProposal,
} from "./catalogueEssences.js";
import type { CatalogRiskMatch } from "./riskCatalogMatch.service.js";

function match(riskId: string, affinity: number): CatalogRiskMatch {
  return {
    riskId,
    title: riskId,
    description: riskId,
    domain: "Safety",
    accuracyPercent: affinity,
    domainMatchPercent: 0,
    descriptionMatchPercent: 0,
    matchSummary: "",
  };
}

describe("catalogue essences", () => {
  it("keeps three different essences", () => {
    const essences = ensureThreeEssences(
      [
        "Employees pasted source code into a public chatbot.",
        "Employees pasted source code into a public chatbot.",
        "The company lost control of confidential code.",
      ],
      {
        title: "Samsung leak",
        description: "Workers exposed trade secrets through ChatGPT.",
        riskType: "Data Leakage",
      },
    );
    assert.deepEqual(essences, [
      "Employees pasted source code into a public chatbot.",
      "The company lost control of confidential code.",
      "Workers exposed trade secrets through ChatGPT.",
    ]);
  });

  it("reads three essences from the model JSON", () => {
    const essences = parseEssenceProposal(
      '{"essences":["Code left the company.","A chatbot stored secrets.","Staff bypassed policy."]}',
    );
    assert.equal(essences.length, 3);
  });

  it("sends one essence to each agent and still returns one affinity list", async () => {
    const seen: string[] = [];
    const selected = await mapCatalogueRisks({
      query: {
        domain: "Safety",
        title: "Samsung leak",
        description: "Workers pasted confidential source code into a chatbot.",
        primaryRisk: "Technical Risks",
        secondaryRisk: "Data Risk",
        riskEmbedding: [1, 0],
      },
      essences: [
        "Confidential source code was pasted into a chatbot.",
        "Staff bypassed the company data policy.",
        "The disclosure can damage trust in the company.",
      ],
      embed: async (text) => [text.length, 0],
      score: async (query) => {
        seen.push(query.description);
        if (query.description.startsWith("Confidential")) {
          return [match("RISK-1", 40), match("RISK-2", 20)];
        }
        return [match("RISK-1", 10)];
      },
    });

    assert.deepEqual(seen, [
      "Confidential source code was pasted into a chatbot.",
      "Staff bypassed the company data policy.",
      "The disclosure can damage trust in the company.",
    ]);
    assert.equal(selected[0]?.riskId, "RISK-1");
    assert.equal(selected[0]?.accuracyPercent, 100);
    assert.equal(selected[0]?.agentAffinities?.length, 3);
    assert.equal(selected.find((item) => item.riskId === "RISK-2")?.accuracyPercent, 50);
  });
});