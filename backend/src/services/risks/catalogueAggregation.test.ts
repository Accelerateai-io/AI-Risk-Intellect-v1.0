import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aggregateCatalogueRiskMappings } from "./catalogueAggregation.js";
import type { CatalogRiskMatch } from "./riskCatalogMatch.service.js";
import { parseCatalogMatchesFromExtraction } from "./riskCatalogMatch.service.js";

function row(
  riskId: string,
  affinityPercent: number,
  extra: Partial<CatalogRiskMatch> = {},
): CatalogRiskMatch {
  return {
    riskId,
    title: riskId,
    description: `${riskId} description`,
    domain: "Safety",
    accuracyPercent: affinityPercent,
    domainMatchPercent: 0,
    descriptionMatchPercent: 0,
    matchSummary: "",
    ...extra,
  };
}

function agent(agentId: string, risks: Array<[string, number]>) {
  return {
    agentId,
    matches: risks.map(([riskId, affinity]) => row(riskId, affinity)),
  };
}

describe("aggregateCatalogueRiskMappings", () => {
  it("averages only returned affinities and keeps the top five", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      agent("agent-1", [
        ["Risk-1", 85],
        ["Risk-2", 80],
        ["Risk-3", 75],
        ["Risk-4", 90],
        ["Risk-5", 70],
      ]),
      agent("agent-2", [
        ["Risk-1", 90],
        ["Risk-3", 85],
        ["Risk-4", 80],
        ["Risk-5", 75],
        ["Risk-6", 95],
      ]),
      agent("agent-3", [
        ["Risk-1", 95],
        ["Risk-2", 70],
        ["Risk-3", 80],
        ["Risk-4", 85],
        ["Risk-5", 80],
      ]),
    ]);

    assert.deepEqual(
      aggregated.map((match) => ({
        riskId: match.riskId,
        average: match.averageAffinityPercent,
        rank: match.affinityRank,
      })),
      [
        { riskId: "Risk-6", average: 95, rank: 1 },
        { riskId: "Risk-1", average: 90, rank: 2 },
        { riskId: "Risk-4", average: 85, rank: 3 },
        { riskId: "Risk-3", average: 80, rank: 4 },
        { riskId: "Risk-2", average: 75, rank: 5 },
      ],
    );
    assert.equal(aggregated.some((match) => match.riskId === "Risk-5"), false);
    assert.deepEqual(aggregated[1]?.agentAffinities, [
      { agentId: "agent-1", affinityPercent: 85 },
      { agentId: "agent-2", affinityPercent: 90 },
      { agentId: "agent-3", affinityPercent: 95 },
    ]);
    assert.deepEqual(aggregated[4]?.agentAffinities, [
      { agentId: "agent-1", affinityPercent: 80 },
      { agentId: "agent-3", affinityPercent: 70 },
    ]);
    assert.equal(aggregated[0]?.agentAffinities?.length, 1);
    assert.equal(aggregated[0]?.accuracyPercent, 95);
  });

  it("does not treat a missing agent as 0 percent", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      agent("agent-1", [["Risk-2", 80]]),
      agent("agent-2", [["Risk-9", 10]]),
      agent("agent-3", [["Risk-2", 70]]),
    ]);

    const risk2 = aggregated.find((match) => match.riskId === "Risk-2");
    assert.equal(risk2?.averageAffinityPercent, 75);
    assert.equal(risk2?.agentAffinities?.length, 2);
    assert.equal(
      risk2?.agentAffinities?.some((item) => item.affinityPercent === 0),
      false,
    );
  });

  it("breaks equal averages by catalogue risk id", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      agent("agent-1", [
        ["Risk-5", 70],
        ["Risk-2", 80],
      ]),
      agent("agent-2", [["Risk-5", 80]]),
      agent("agent-3", [
        ["Risk-5", 75],
        ["Risk-2", 70],
      ]),
    ]);

    assert.deepEqual(
      aggregated.map((match) => match.riskId),
      ["Risk-2", "Risk-5"],
    );
    assert.equal(aggregated[0]?.averageAffinityPercent, 75);
    assert.equal(aggregated[1]?.averageAffinityPercent, 75);
  });

  it("aggregates every returned row before applying the top-five limit", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      agent("agent-1", [
        ["Risk-A", 10],
        ["Risk-B", 10],
        ["Risk-C", 10],
        ["Risk-D", 10],
        ["Risk-E", 10],
      ]),
      agent("agent-2", [["Risk-F", 99]]),
    ]);

    assert.equal(aggregated[0]?.riskId, "Risk-F");
    assert.equal(aggregated.length, 5);
    assert.equal(aggregated.some((match) => match.riskId === "Risk-E"), false);
  });

  it("counts repeated returns from the same agent and keeps one catalogue card", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      {
        agentId: "agent-1",
        matches: [row("Risk-1", 80), row("Risk-1", 90, { title: "Stronger title" })],
      },
    ]);

    assert.equal(aggregated.length, 1);
    assert.equal(aggregated[0]?.averageAffinityPercent, 85);
    assert.equal(aggregated[0]?.title, "Stronger title");
    assert.equal(aggregated[0]?.agentAffinities?.length, 2);
  });

  it("uses affinityScore when it is present", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      {
        agentId: "agent-1",
        matches: [row("Risk-1", 10, { affinityScore: 88 })],
      },
    ]);
    assert.equal(aggregated[0]?.averageAffinityPercent, 88);
  });

  it("round-trips agent affinities through stored catalogue matches", () => {
    const aggregated = aggregateCatalogueRiskMappings([
      agent("agent-1", [["Risk-1", 85]]),
      agent("agent-2", [["Risk-1", 95]]),
    ]);
    const parsed = parseCatalogMatchesFromExtraction({ catalog_matches: aggregated });
    assert.equal(parsed?.[0]?.averageAffinityPercent, 90);
    assert.deepEqual(parsed?.[0]?.agentAffinities, [
      { agentId: "agent-1", affinityPercent: 85 },
      { agentId: "agent-2", affinityPercent: 95 },
    ]);
  });
});
