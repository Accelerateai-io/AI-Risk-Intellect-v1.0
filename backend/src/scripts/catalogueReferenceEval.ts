/**
 * Reference check for catalogue-first matching.
 * Expected ids are evaluation labels only. They are not passed into the prompts.
 *
 *   npx tsx src/scripts/catalogueReferenceEval.ts
 */
import "../bootstrap.js";
import { eq } from "drizzle-orm";
import { db, pool } from "../database/db.js";
import { articles } from "../schema/articles/articles.js";
import { runCatalogueFirstMapping } from "../services/risks/catalogueFirst.service.js";

const CASES = [
  { row: "N-01", articleId: 40, expected: "RISK-760" },
  { row: "N-02", articleId: 41, expected: "RISK-911" },
  { row: "N-03", articleId: 42, expected: "RISK-263" },
  { row: "N-04", articleId: 43, expected: "RISK-841" },
  { row: "N-05", articleId: 44, expected: "RISK-82" },
  { row: "N-06", articleId: 45, expected: "RISK-891" },
];

const modelId = (process.env.BEDROCK_MODEL_ID || process.env.BEDROCK_MODEL || "").trim();

type Run = {
  row: string;
  expected: string;
  pass: number;
  textChars: number;
  selected: string | null;
  reason: string;
  shortlist: string[];
  inTopFive: boolean;
  selectedMatch: boolean;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
  top: string;
};

async function main(): Promise<void> {
  if (!modelId) throw new Error("BEDROCK_MODEL_ID is not set");
  const runs: Run[] = [];

  for (const item of CASES) {
    const [article] = await db
      .select({ title: articles.title, rawText: articles.rawText })
      .from(articles)
      .where(eq(articles.id, item.articleId))
      .limit(1);
    const text = (article?.rawText ?? "").trim();
    for (let pass = 1; pass <= 2; pass += 1) {
      if (!text) {
        runs.push({
          row: item.row,
          expected: item.expected,
          pass,
          textChars: 0,
          selected: null,
          reason: "missing_article_text",
          shortlist: [],
          inTopFive: false,
          selectedMatch: false,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: 0,
          estimatedCostUsd: 0,
          top: "",
        });
        continue;
      }
      const outcome = await runCatalogueFirstMapping({
        articleText: text,
        overview: article?.title ?? "",
        modelId,
        expectedRiskId: item.expected,
      });
      const shortlist = outcome.record.shortlistedIds;
      const selected = outcome.record.selectedRiskId;
      const top = (outcome.record.affinity ?? [])
        .slice()
        .sort((left, right) => left.rank - right.rank)
        .map((entry) => `${entry.rank}:${entry.riskId}:${entry.affinityScore}`)
        .join(" ");
      runs.push({
        row: item.row,
        expected: item.expected,
        pass,
        textChars: text.length,
        selected,
        reason: outcome.record.reason,
        shortlist,
        inTopFive: shortlist.includes(item.expected),
        selectedMatch: selected === item.expected,
        inputTokens: outcome.usage.inputTokens,
        outputTokens: outcome.usage.outputTokens,
        latencyMs: outcome.usage.latencyMs,
        estimatedCostUsd: outcome.usage.estimatedCostUsd,
        top,
      });
      console.log(
        `${item.row} pass ${pass} selected=${selected ?? "NONE"} reason=${outcome.record.reason} shortlist=${shortlist.join(",")} expected=${item.expected} inTopFive=${shortlist.includes(item.expected)}`,
      );
    }
  }

  const comparable = runs.filter((run) => run.reason !== "missing_article_text");
  const recall = comparable.filter((run) => run.inTopFive).length;
  const accuracy = comparable.filter((run) => run.selectedMatch).length;
  const byRow = new Map<string, Run[]>();
  for (const run of comparable) {
    const list = byRow.get(run.row) ?? [];
    list.push(run);
    byRow.set(run.row, list);
  }
  let consistent = 0;
  for (const list of byRow.values()) {
    if (list.length === 2 && list[0].selected === list[1].selected && list[0].shortlist.join() === list[1].shortlist.join()) {
      consistent += 1;
    }
  }
  const inputTokens = comparable.reduce((sum, run) => sum + run.inputTokens, 0);
  const outputTokens = comparable.reduce((sum, run) => sum + run.outputTokens, 0);
  const latencyMs = comparable.reduce((sum, run) => sum + run.latencyMs, 0);
  const cost = comparable.reduce((sum, run) => sum + run.estimatedCostUsd, 0);

  console.log("\n[catalogue-reference]");
  for (const run of runs) {
    console.log(
      `${run.row} pass ${run.pass} chars=${run.textChars} reason=${run.reason} selected=${run.selected ?? "NONE"} expected=${run.expected} inTopFive=${run.inTopFive} selectedMatch=${run.selectedMatch} ms=${run.latencyMs} in=${run.inputTokens} out=${run.outputTokens} usd=${run.estimatedCostUsd.toFixed(4)} ${run.top}`,
    );
  }
  console.log(
    `runs=${comparable.length} shortlistRecall=${recall}/${comparable.length} selectionAccuracy=${accuracy}/${comparable.length} consistentRows=${consistent}/${byRow.size} latencyMs=${latencyMs} inputTokens=${inputTokens} outputTokens=${outputTokens} estimatedCostUsd=${cost.toFixed(4)}`,
  );
  await pool.end();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await pool.end();
  process.exit(1);
});
