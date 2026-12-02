import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { aggregateCatalogueRiskMappings } from "./catalogueAggregation.js";
import {
  buildCatalogueDebugReport,
  isCatalogueDebugLoggingEnabled,
  safeCatalogueAgentError,
  writeCatalogueAgentDebugReport,
  type CatalogueAgentExecution,
} from "./catalogueDebugLog.js";
import type { CatalogRiskMatch } from "./riskCatalogMatch.service.js";

function row(riskId: string, affinityPercent: number): CatalogRiskMatch {
  return {
    riskId,
    title: riskId,
    description: `${riskId} description`,
    domain: "Safety",
    accuracyPercent: affinityPercent,
    affinityScore: affinityPercent,
    domainMatchPercent: 0,
    descriptionMatchPercent: 0,
    matchSummary: "",
  };
}

function agent(
  agentId: string,
  label: string,
  risks: Array<[string, number]>,
  extra: Partial<CatalogueAgentExecution> = {},
): CatalogueAgentExecution {
  return {
    agentId,
    label,
    status: "ok",
    durationMs: 5,
    error: null,
    matches: risks.map(([riskId, affinity]) => row(riskId, affinity)),
    ...extra,
  };
}

const exampleAgents = [
  agent("agent-1", "Blended accuracy", [
    ["Risk-1", 85],
    ["Risk-2", 80],
    ["Risk-3", 75],
    ["Risk-4", 90],
    ["Risk-5", 70],
  ]),
  agent("agent-2", "Description similarity", [
    ["Risk-1", 90],
    ["Risk-3", 85],
    ["Risk-4", 80],
    ["Risk-5", 75],
    ["Risk-6", 95],
  ]),
  agent("agent-3", "Evidence overlap", [
    ["Risk-1", 95],
    ["Risk-2", 70],
    ["Risk-3", 80],
    ["Risk-4", 85],
    ["Risk-5", 80],
  ]),
];

describe("catalogue debug logging", () => {
  it("is off by default and stays off in production and staging", () => {
    assert.equal(isCatalogueDebugLoggingEnabled({} as NodeJS.ProcessEnv), false);
    assert.equal(
      isCatalogueDebugLoggingEnabled({ CATALOGUE_DEBUG_LOGGING: "false" } as NodeJS.ProcessEnv),
      false,
    );
    assert.equal(
      isCatalogueDebugLoggingEnabled({
        NODE_ENV: "development",
        CATALOGUE_DEBUG_LOGGING: "true",
      } as NodeJS.ProcessEnv),
      true,
    );
    assert.equal(
      isCatalogueDebugLoggingEnabled({
        NODE_ENV: "production",
        CATALOGUE_DEBUG_LOGGING: "true",
      } as NodeJS.ProcessEnv),
      false,
    );
    assert.equal(
      isCatalogueDebugLoggingEnabled({
        NODE_ENV: "staging",
        CATALOGUE_DEBUG_LOGGING: "1",
      } as NodeJS.ProcessEnv),
      false,
    );
  });

  it("redacts secrets from agent errors", () => {
    assert.equal(
      safeCatalogueAgentError(new Error("connect postgres://user:secret@localhost/db")),
      "agent failed",
    );
    assert.equal(safeCatalogueAgentError(new Error("catalog timeout")), "catalog timeout");
  });

  it("reports averages, occurrence counts, and the same top five the pipeline saves", () => {
    const report = buildCatalogueDebugReport({
      articleUrl: "https://example.com/story",
      executionId: "42",
      executedAt: "2026-12-02T06:00:00.000Z",
      agents: exampleAgents,
    });
    const saved = aggregateCatalogueRiskMappings(exampleAgents);

    assert.equal(report.agents[0]?.highestAffinity?.riskId, "Risk-4");
    assert.equal(report.agents[1]?.highestAffinity?.riskId, "Risk-6");
    assert.equal(report.agents[2]?.highestAffinity?.affinityPercent, 95);
    const risk2 = report.uniqueRisks.find((risk) => risk.riskId === "Risk-2");
    assert.equal(risk2?.occurrenceCount, 2);
    assert.equal(risk2?.averageAffinityPercent, 75);
    assert.equal(risk2?.affinities.some((item) => item.affinityPercent === 0), false);
    assert.deepEqual(
      report.selectedTopFive.map((risk) => risk.riskId),
      saved.map((match) => match.riskId),
    );
    assert.equal(report.selectedTopFive.length, 5);
    assert.equal(report.uniqueRisks.some((risk) => risk.riskId === "Risk-5"), true);
    assert.equal(report.selectedTopFive.some((risk) => risk.riskId === "Risk-5"), false);
  });

  it("keeps every unique risk when fewer than five exist", () => {
    const agents = [
      agent("agent-1", "Blended accuracy", [["Risk-2", 80]]),
      agent("agent-2", "Description similarity", []),
      agent("agent-3", "Evidence overlap", [["Risk-2", 70]], { status: "ok" }),
    ];
    const report = buildCatalogueDebugReport({
      articleUrl: "https://example.com/short",
      executionId: "7",
      agents,
    });
    assert.deepEqual(
      report.selectedTopFive.map((risk) => risk.riskId),
      aggregateCatalogueRiskMappings(agents).map((match) => match.riskId),
    );
    assert.equal(report.selectedTopFive.length, 1);
    assert.equal(report.selectedTopFive[0]?.averageAffinityPercent, 75);
  });

  it("writes a JSON report only when logging is enabled, without changing the saved ranking", async () => {
    const report = buildCatalogueDebugReport({
      articleUrl: "https://example.com/story",
      executionId: "42",
      executedAt: "2026-12-02T06:00:00.000Z",
      agents: exampleAgents,
    });
    const before = aggregateCatalogueRiskMappings(exampleAgents).map((match) => ({
      riskId: match.riskId,
      average: match.averageAffinityPercent,
    }));
    const root = await mkdtemp(path.join(os.tmpdir(), "catalogue-agents-"));
    try {
      const skipped = await writeCatalogueAgentDebugReport(report, {
        enabled: false,
        logRoot: root,
      });
      assert.equal(skipped, null);
      assert.deepEqual(await readdir(root).catch(() => []), []);

      const written = await writeCatalogueAgentDebugReport(report, {
        enabled: true,
        logRoot: root,
      });
      const second = await writeCatalogueAgentDebugReport(report, {
        enabled: true,
        logRoot: root,
      });
      const third = await writeCatalogueAgentDebugReport(report, {
        enabled: true,
        logRoot: root,
      });
      assert.ok(written && second && third);
      assert.equal(written, second);
      assert.equal(second, third);
      assert.match(written, /catalogue-agents[\\/]article_42\.json$/);
      const parsed = JSON.parse(await readFile(written, "utf8")) as {
        articleUrl: string;
        executionId: string;
        "first run": typeof report;
        "second run": typeof report;
        "third run": typeof report;
      };
      assert.equal(parsed.articleUrl, "https://example.com/story");
      assert.equal(parsed.executionId, "42");
      assert.equal(parsed["first run"].runLabel, "first run");
      assert.equal(parsed["second run"].runLabel, "second run");
      assert.equal(parsed["third run"].runLabel, "third run");
      assert.equal(parsed["first run"].selectedTopFive.length, 5);
      assert.equal(parsed["first run"].agents[1]?.risks[0]?.riskId, "Risk-1");
      assert.deepEqual(await readdir(path.dirname(written)), ["article_42.json"]);
      assert.deepEqual(
        aggregateCatalogueRiskMappings(exampleAgents).map((match) => ({
          riskId: match.riskId,
          average: match.averageAffinityPercent,
        })),
        before,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
