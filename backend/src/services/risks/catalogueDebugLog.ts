import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  catalogueAffinityPercent,
  inspectCatalogueAggregation,
  type CatalogueAgentResult,
} from "./catalogueAggregation.js";
import type { CatalogRiskMatch } from "./riskCatalogMatch.service.js";

export type CatalogueAgentExecution = CatalogueAgentResult & {
  label: string;
  status: "ok" | "error";
  durationMs: number;
  error: string | null;
};

export type CatalogueDebugReport = {
  articleUrl: string;
  executionId: string;
  executedAt: string;
  /** 1 for the first saved run of this article. Later runs increment. */
  run?: number;
  /** "1st", "2nd", "3rd", and so on. */
  runLabel?: string;
  agents: Array<{
    agentId: string;
    label: string;
    status: "ok" | "error";
    durationMs: number;
    error: string | null;
    highestAffinity: {
      riskId: string;
      riskName: string;
      affinityPercent: number;
    } | null;
    risks: Array<{
      riskId: string;
      riskName: string;
      affinityPercent: number;
    }>;
  }>;
  uniqueRisks: Array<{
    riskId: string;
    riskName: string;
    occurrenceCount: number;
    affinities: Array<{ agentId: string; affinityPercent: number }>;
    averageAffinityPercent: number;
    rank: number;
  }>;
  selectedTopFive: Array<{
    riskId: string;
    riskName: string;
    occurrenceCount: number;
    affinities: Array<{ agentId: string; affinityPercent: number }>;
    averageAffinityPercent: number;
    rank: number;
  }>;
};

const SECRET_PATTERN = /password|secret|api[_-]?key|token|postgres:\/\/|amazonaws|credential/i;

export function isCatalogueDebugLoggingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  if (nodeEnv === "production" || nodeEnv === "staging") return false;
  const raw = (env.CATALOGUE_DEBUG_LOGGING ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "on";
}

export function safeCatalogueAgentError(err: unknown): string {
  const message = err instanceof Error ? err.message : "agent failed";
  if (!message.trim() || SECRET_PATTERN.test(message)) return "agent failed";
  return message.slice(0, 300);
}

function highestAffinity(matches: CatalogRiskMatch[]) {
  let best: { riskId: string; riskName: string; affinityPercent: number } | null = null;
  for (const match of matches) {
    const affinityPercent = catalogueAffinityPercent(match);
    const riskId = match.riskId.trim();
    if (!riskId || affinityPercent == null) continue;
    if (!best || affinityPercent > best.affinityPercent) {
      best = {
        riskId,
        riskName: match.title?.trim() || riskId,
        affinityPercent,
      };
    }
  }
  return best;
}

/** Observational snapshot. Does not rank or select catalogue mappings. */
export function buildCatalogueDebugReport(input: {
  articleUrl: string;
  executionId: string;
  executedAt?: string;
  agents: CatalogueAgentExecution[];
}): CatalogueDebugReport {
  const ranked = inspectCatalogueAggregation(
    input.agents.map((agent) => ({ agentId: agent.agentId, matches: agent.matches })),
  );
  const uniqueRisks = ranked.map((risk) => ({
    riskId: risk.riskId,
    riskName: risk.riskName,
    occurrenceCount: risk.occurrenceCount,
    affinities: risk.affinities,
    averageAffinityPercent: risk.averageAffinityPercent,
    rank: risk.rank,
  }));
  return {
    articleUrl: input.articleUrl,
    executionId: input.executionId,
    executedAt: input.executedAt ?? new Date().toISOString(),
    agents: input.agents.map((agent) => ({
      agentId: agent.agentId,
      label: agent.label,
      status: agent.status,
      durationMs: agent.durationMs,
      error: agent.error,
      highestAffinity: highestAffinity(agent.matches),
      risks: agent.matches.flatMap((match) => {
        const affinityPercent = catalogueAffinityPercent(match);
        const riskId = match.riskId.trim();
        if (!riskId || affinityPercent == null) return [];
        return [{
          riskId,
          riskName: match.title?.trim() || riskId,
          affinityPercent,
        }];
      }),
    })),
    uniqueRisks,
    selectedTopFive: uniqueRisks.filter((risk) =>
      ranked.some((item) => item.riskId === risk.riskId && item.selected),
    ),
  };
}

export function formatCatalogueDebugReport(report: CatalogueDebugReport): string {
  const lines = [
    "[catalogue-agents]",
    `url: ${report.articleUrl || "—"}`,
    `execution: ${report.executionId}`,
    `run: ${report.runLabel ?? "—"}`,
    `at: ${report.executedAt}`,
    "",
  ];
  for (const agent of report.agents) {
    lines.push(
      `${agent.agentId} (${agent.label}) status=${agent.status} durationMs=${agent.durationMs}`,
    );
    if (agent.error) lines.push(`  error: ${agent.error}`);
    if (agent.highestAffinity) {
      lines.push(
        `  highest: ${agent.highestAffinity.riskId} | ${agent.highestAffinity.riskName} | ${agent.highestAffinity.affinityPercent}%`,
      );
    }
    for (const risk of agent.risks) {
      lines.push(`  - ${risk.riskId} | ${risk.riskName} | ${risk.affinityPercent}%`);
    }
    lines.push("");
  }
  lines.push("unique risks");
  for (const risk of report.uniqueRisks) {
    const affinities = risk.affinities
      .map((item) => `${item.agentId} ${item.affinityPercent}%`)
      .join(", ");
    lines.push(
      `  ${risk.rank}. ${risk.riskId} | ${risk.riskName} | matched ${risk.occurrenceCount} | ${Math.round(risk.averageAffinityPercent)}% | ${affinities}`,
    );
  }
  lines.push("");
  lines.push("selected top five");
  for (const risk of report.selectedTopFive) {
    lines.push(
      `  ${risk.rank}. ${risk.riskId} | ${risk.riskName} | ${Math.round(risk.averageAffinityPercent)}%`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function catalogueLogRoot(): string {
  const configured = process.env.LOG_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../logs");
}

function safeExecutionId(executionId: string): string {
  const cleaned = executionId.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned || "unknown";
}

const RUN_WORDS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];

/** Key used inside the one JSON file for this URL, such as "first run". */
export function catalogueRunKey(run: number): string {
  const value = Math.max(1, Math.floor(run));
  const word = RUN_WORDS[value - 1];
  if (word) return `${word} run`;
  const mod100 = value % 100;
  const suffix = mod100 >= 11 && mod100 <= 13
    ? "th"
    : value % 10 === 1
      ? "st"
      : value % 10 === 2
        ? "nd"
        : value % 10 === 3
          ? "rd"
          : "th";
  return `${value}${suffix} run`;
}

function runNumberFromKey(key: string): number {
  const word = RUN_WORDS.indexOf(key.replace(/ run$/, ""));
  if (word >= 0) return word + 1;
  const ordinal = /^(\d+)(?:st|nd|rd|th) run$/.exec(key);
  if (!ordinal) return 0;
  const run = Number(ordinal[1]);
  return Number.isFinite(run) ? run : 0;
}

async function readUrlLog(filePath: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // The file is created on the first run.
  }
  return {};
}

function nextRunNumber(log: Record<string, unknown>): number {
  let highest = 0;
  for (const key of Object.keys(log)) {
    highest = Math.max(highest, runNumberFromKey(key));
  }
  return highest + 1;
}

/**
 * Write the debug JSON file and print the same report.
 * No-ops unless local debug logging is enabled. Never throws.
 */
export async function writeCatalogueAgentDebugReport(
  report: CatalogueDebugReport,
  options?: { enabled?: boolean; logRoot?: string },
): Promise<string | null> {
  const enabled = options?.enabled ?? isCatalogueDebugLoggingEnabled();
  if (!enabled) return null;
  const root = options?.logRoot ?? catalogueLogRoot();
  const directory = path.join(root, "catalogue-agents");
  const filePath = path.join(directory, `article_${safeExecutionId(report.executionId)}.json`);
  let stored = report;
  let log: Record<string, unknown> = {};
  try {
    log = await readUrlLog(filePath);
    const run = nextRunNumber(log);
    const runLabel = catalogueRunKey(run);
    stored = { ...report, run, runLabel };
    const previousRuns = Object.fromEntries(
      Object.entries(log).filter(([key]) => runNumberFromKey(key) > 0),
    );
    log = {
      articleUrl: report.articleUrl,
      executionId: report.executionId,
      ...previousRuns,
      [runLabel]: stored,
    };
  } catch {
    stored = { ...report, run: 1, runLabel: "first run" };
    log = {
      articleUrl: report.articleUrl,
      executionId: report.executionId,
      "first run": stored,
    };
  }
  process.stdout.write(formatCatalogueDebugReport(stored));
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(filePath, `${JSON.stringify(log, null, 2)}\n`, "utf8");
    return filePath;
  } catch (err) {
    const message = safeCatalogueAgentError(err);
    process.stdout.write(`[catalogue-agents] debug file was not written: ${message}\n`);
    return null;
  }
}
