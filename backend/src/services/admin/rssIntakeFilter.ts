/**
 * RSS intake filter: decides, before any model call, whether a feed link is queued for risk extraction.
 *
 * Each feed (ingest_links.intake_mode) has a type:
 *   all       every link is queued (the original behaviour; the default for any feed not set)
 *   incident  a curated incident source, e.g. the AI Incident Database: every link is queued
 *   ai        an AI-focused news feed: every link is queued
 *   broad     a general feed (regulators, investigative news): only links whose headline or summary
 *             mentions AI are queued. Tested on 8 Dec: FDA/SEC/CFPB/NIST sent 12 of 12 non-AI articles.
 *   context   policy or commentary: links are listed but never turned into risk records
 *
 * RSS_INTAKE_FILTER=0 turns the filter off (every link is queued, as before).
 */
export const INTAKE_MODES = ["all", "incident", "ai", "broad", "context"] as const;
export type IntakeMode = (typeof INTAKE_MODES)[number];

export type IntakeItem = {
  url: string;
  title?: string | null;
  summary?: string | null;
  intakeMode?: string | null;
};

export type IntakeDecision = { queue: true } | { queue: false; reason: "not_ai_headline" | "context_feed" };

// "AI" only as a capitalised word (so "ai" inside other words or languages does not count).
const AI_UPPER = /(^|[^A-Za-z])(AI|A\.I\.|GenAI|AGI)([^A-Za-z]|$)/;
const AI_TERMS = new RegExp(
  [
    "artificial intelligence", "machine learning", "deep learning", "neural net(?:work)?s?",
    "large language models?", "language models?", "llms?", "chatbots?", "chat ?gpt", "gpt-?\\d",
    "openai", "anthropic", "claude", "gemini", "copilot", "grok", "hugging ?face", "deepseek", "mistral",
    "generative", "deepfakes?", "synthetic (?:media|images?|voices?|video)", "voice clon(?:e|es|ing)",
    "algorithms?", "algorithmic", "automated decisions?", "automated (?:hiring|screening|underwriting|system)",
    "facial recognition", "face recognition", "biometrics?", "computer vision", "speech recognition",
    "autonomous", "self-driving", "driverless", "robotaxis?", "robots?", "robotics?", "humanoids?",
    "predictive (?:policing|analytics|model)", "agentic", "ai agents?",
  ]
    .map((t) => `\\b${t}\\b`)
    .join("|"),
  "i",
);

function urlWords(url: string): string {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname).replace(/[-_./]+/g, " ");
  } catch {
    return url;
  }
}

export function mentionsAi(text: string): boolean {
  return AI_UPPER.test(text) || AI_TERMS.test(text);
}

export function intakeFilterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.RSS_INTAKE_FILTER ?? "").trim() !== "0";
}

export function intakeDecision(item: IntakeItem, env: NodeJS.ProcessEnv = process.env): IntakeDecision {
  if (!intakeFilterEnabled(env)) return { queue: true };
  const mode = (item.intakeMode ?? "all").trim().toLowerCase();
  if (mode === "context") return { queue: false, reason: "context_feed" };
  if (mode !== "broad") return { queue: true };
  const headline = [item.title, item.summary].filter(Boolean).join(" ");
  // No headline stored (links saved before this change): fall back to the words in the address,
  // where "ai" is always lower case.
  const found = headline.trim()
    ? mentionsAi(headline)
    : mentionsAi(urlWords(item.url)) || /(^|\s)ai(\s|$)/i.test(urlWords(item.url));
  return found ? { queue: true } : { queue: false, reason: "not_ai_headline" };
}
