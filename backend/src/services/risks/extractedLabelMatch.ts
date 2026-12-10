import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { normalizeRiskLabel } from "../../config/riskTaxonomyMap.js";
import { JUDGE_MODEL_ID } from "./riskMatchJudge.service.js";
import {
  loadCatalogRows,
  normalizeToCatalogDomain,
  type CatalogCacheRow,
} from "./riskCatalogMatch.service.js";
import { withoutUnsupportedSampling } from "../../utils/modelSampling.js";

/** Primary risks the model may return. One strongest value. */
export const PRIMARY_RISK_CHOICES = ["Technical", "Operational", "Business"] as const;

/** Domains the model may return. One strongest value. */
export const PRIMARY_DOMAIN_CHOICES = [
  "Discrimination & Toxicity",
  "Privacy & Security",
  "Misinformation",
  "Malicious Actors",
  "Human-Computer Interaction",
  "Socioeconomic & Environmental",
  "AI System Safety, Failures, & Limitations",
] as const;

export type PrimaryRiskChoice = (typeof PRIMARY_RISK_CHOICES)[number];
export type PrimaryDomainChoice = (typeof PRIMARY_DOMAIN_CHOICES)[number];

export type ExtractedUrlRiskMatch = {
  text: string;
  /** Primary risk from the full extracted text, before a title is selected. */
  initialPrimaryRisk: string;
  /** Primary risk of the title selected inside the primary domain. */
  primaryRisk: string;
  domain: string;
  riskId: string;
  /** Strongest contextual risk ids, strongest first. */
  riskIds: string[];
  riskTitle: string;
  /** Whether the full extracted text is a correct match for that risk. */
  textCorrect: "correct" | "not correct";
  /** Assessment result for the primary risk kept. */
  primaryRiskAssessment: string;
  /** Assessment result for the primary domain kept. */
  domainAssessment: string;
  /** Assessment result for the risk id kept. */
  riskIdAssessment: string;
};

const TEXT_MATCH_STOP = new Set([
  "about",
  "after",
  "also",
  "because",
  "been",
  "being",
  "from",
  "have",
  "into",
  "more",
  "other",
  "that",
  "their",
  "there",
  "these",
  "this",
  "through",
  "when",
  "which",
  "with",
  "would",
]);

function catalogueTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4 && !TEXT_MATCH_STOP.has(word)),
  );
}

function descriptionScore(article: Set<string>, row: CatalogCacheRow): number {
  const catalog = catalogueTokens(
    row.description?.trim() ||
      row.executiveSummary?.trim() ||
      row.technicalDescription?.trim() ||
      "",
  );
  if (article.size === 0 || catalog.size === 0) return 0;
  let shared = 0;
  for (const word of catalog) {
    if (article.has(word)) shared += 1;
  }
  if (shared === 0) return 0;
  return (shared * shared) / catalog.size;
}

/** Catalogue primary labels such as "Technical Risks" match the choice "Technical". */
export function primaryChoiceMatchesCatalog(choice: string, catalogPrimary: string): boolean {
  const stem = choice.trim().toLowerCase().replace(/[^a-z]/g, "");
  const norm = normalizeRiskLabel(catalogPrimary);
  if (!stem || !norm) return false;
  return norm === stem || norm.startsWith(stem);
}

function sameMappedDomain(left: string, right: string): boolean {
  const a = normalizeToCatalogDomain(left) ?? left.trim();
  const b = normalizeToCatalogDomain(right) ?? right.trim();
  return a.length > 0 && a.toLowerCase() === b.toLowerCase();
}

function choiceFromCatalogPrimary(catalogPrimary: string): string {
  for (const choice of PRIMARY_RISK_CHOICES) {
    if (primaryChoiceMatchesCatalog(choice, catalogPrimary)) return choice;
  }
  return "";
}

export function parseListedChoice(raw: string, choices: readonly string[]): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
      const value = String(
        parsed.primary_risk ?? parsed.primaryRisk ?? parsed.domain ?? parsed.primary_domain ?? "",
      ).trim();
      const exact = choices.find((choice) => choice.toLowerCase() === value.toLowerCase());
      if (exact) return exact;
      const ordered = [...choices].sort((a, b) => b.length - a.length);
      const loose = ordered.find((choice) => value.toLowerCase().includes(choice.toLowerCase()));
      if (loose) return loose;
    } catch {
      /* The model sometimes returns the label as plain text. */
    }
  }
  const ordered = [...choices].sort((a, b) => b.length - a.length);
  const lower = body.toLowerCase();
  return ordered.find((choice) => lower.includes(choice.toLowerCase())) ?? null;
}

export type DescribedRiskMatch = {
  riskId: string;
  riskTitle: string;
  description: string;
};

/**
 * Strongest catalogue risk whose description matches the full extracted text
 * and whose primary risk and domain are the labels already chosen.
 */
export const MAX_CORRECT_ATTEMPTS = 5;

export function strongestDescribedRisk(
  text: string,
  primaryRisk: string,
  domain: string,
  rows: CatalogCacheRow[],
  excludedRiskIds: ReadonlySet<string> = new Set(),
): DescribedRiskMatch {
  const article = catalogueTokens(text);
  const empty = { riskId: "", riskTitle: "", description: "" };
  if (article.size === 0 || !primaryRisk || !domain) return empty;
  let best: DescribedRiskMatch = empty;
  let bestScore = 0;
  for (const row of rows) {
    const riskId = (row.riskId ?? "").trim();
    if (!riskId || excludedRiskIds.has(riskId)) continue;
    if (!primaryChoiceMatchesCatalog(primaryRisk, row.primaryRisk ?? "")) continue;
    if (!sameMappedDomain(domain, row.domains ?? "")) continue;
    const score = descriptionScore(article, row);
    if (score > bestScore || (score === bestScore && score > 0 && (best.riskId === "" || riskId < best.riskId))) {
      bestScore = score;
      best = {
        riskId,
        riskTitle: (row.riskTitle ?? "").trim(),
        description: (row.description ?? row.executiveSummary ?? row.technicalDescription ?? "").trim(),
      };
    }
  }
  return best;
}

export type LabelScore = { label: string; score: number };

function rowDescriptionScore(article: Set<string>, row: CatalogCacheRow): number {
  return descriptionScore(article, row);
}

/** How strongly each allowed primary risk matches the full extracted text. */
export function assessPrimaryRisks(
  text: string,
  rows: CatalogCacheRow[],
  excludedRiskIds: ReadonlySet<string> = new Set(),
): LabelScore[] {
  const article = catalogueTokens(text);
  return PRIMARY_RISK_CHOICES.map((label) => {
    let score = 0;
    for (const row of rows) {
      const riskId = (row.riskId ?? "").trim();
      if (!riskId || excludedRiskIds.has(riskId)) continue;
      if (!primaryChoiceMatchesCatalog(label, row.primaryRisk ?? "")) continue;
      score = Math.max(score, rowDescriptionScore(article, row));
    }
    return { label, score };
  });
}

/** How strongly each allowed domain matches the full extracted text. */
export function assessPrimaryDomains(
  text: string,
  rows: CatalogCacheRow[],
  excludedRiskIds: ReadonlySet<string> = new Set(),
): LabelScore[] {
  const article = catalogueTokens(text);
  return PRIMARY_DOMAIN_CHOICES.map((label) => {
    let score = 0;
    for (const row of rows) {
      const riskId = (row.riskId ?? "").trim();
      if (!riskId || excludedRiskIds.has(riskId)) continue;
      if (!sameMappedDomain(label, row.domains ?? "")) continue;
      score = Math.max(score, rowDescriptionScore(article, row));
    }
    return { label, score };
  });
}

function toPrimaryChoice(catalogPrimary: string): string {
  for (const choice of PRIMARY_RISK_CHOICES) {
    if (primaryChoiceMatchesCatalog(choice, catalogPrimary)) return choice;
  }
  return "";
}

function toDomainChoice(catalogDomain: string): string {
  for (const choice of PRIMARY_DOMAIN_CHOICES) {
    if (sameMappedDomain(choice, catalogDomain)) return choice;
  }
  return "";
}

/**
 * One assessment of the full extracted text. The strongest catalogue row
 * supplies the primary risk, the primary domain, and the risk id, so all
 * three are the best match for that text.
 */
export function assessStrongestMatch(
  text: string,
  rows: CatalogCacheRow[],
  excludedRiskIds: ReadonlySet<string> = new Set(),
): DescribedRiskMatch & { primaryRisk: string; domain: string } {
  const article = catalogueTokens(text);
  const empty = { riskId: "", riskTitle: "", description: "", primaryRisk: "", domain: "" };
  if (article.size === 0) return empty;
  let bestScore = 0;
  let best = empty;
  for (const row of rows) {
    const riskId = (row.riskId ?? "").trim();
    if (!riskId || excludedRiskIds.has(riskId)) continue;
    const primaryRisk = toPrimaryChoice(row.primaryRisk ?? "");
    const domain = toDomainChoice(row.domains ?? "");
    if (!primaryRisk || !domain) continue;
    const score = descriptionScore(article, row);
    if (score > bestScore || (score === bestScore && score > 0 && (best.riskId === "" || riskId < best.riskId))) {
      bestScore = score;
      best = {
        riskId,
        riskTitle: (row.riskTitle ?? "").trim(),
        description: (row.description ?? row.executiveSummary ?? row.technicalDescription ?? "").trim(),
        primaryRisk,
        domain,
      };
    }
  }
  return best;
}

/** Takes the highest assessment score. The fetched label is used only when nothing matches the text. */
export function strongestAssessedLabel(scores: LabelScore[], fetched: string): string {
  let bestScore = -1;
  let best = fetched;
  for (const item of [...scores].sort((a, b) => a.label.localeCompare(b.label))) {
    if (item.score > bestScore) {
      bestScore = item.score;
      best = item.label;
    }
  }
  if (bestScore <= 0) return fetched;
  return best;
}

export function strongestDescribedRiskId(
  text: string,
  primaryRisk: string,
  domain: string,
  rows: CatalogCacheRow[],
): string {
  return strongestDescribedRisk(text, primaryRisk, domain, rows).riskId;
}

let client: BedrockRuntimeClient | null = null;

function getClient(): BedrockRuntimeClient {
  if (!client) {
    client = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
    });
  }
  return client;
}

async function askModel(system: string, extractedText: string, maxTokens = 200): Promise<string> {
  const response = await getClient().send(
    new InvokeModelCommand({
      modelId: JUDGE_MODEL_ID,
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify(
        withoutUnsupportedSampling(JUDGE_MODEL_ID, {
          anthropic_version: "bedrock-2023-05-31",
          max_tokens: maxTokens,
          temperature: 0,
          system,
          messages: [{ role: "user", content: `EXTRACTED TEXT:\n${extractedText}` }],
        }),
      ),
    }),
  );
  const decoded = JSON.parse(new TextDecoder().decode(response.body)) as {
    content?: Array<{ text?: string }>;
  };
  return (decoded.content ?? [])
    .map((block) => block.text ?? "")
    .join("")
    .trim();
}

const LABEL_SYSTEM = `Read the full extracted text and choose both labels in this one answer. Use the same text for both. Do not drop or summarize the text before choosing.
Assess the context of the extracted text. The definitions in this prompt explain the categories. They are not keywords to search for or count. Do not choose a label because those words appear in the text.
If the message names risk ids that were not a correct match, do not repeat them. Choose the strongest remaining primary risk and primary domain from the context of the full extracted text.

ROLE: EXPERT AI RISK CLASSIFICATION ANALYST
You are an expert AI Risk Analyst specializing in AI governance, technology risk, operational risk, business risk, and AI incident analysis.
Your task is to analyze the provided research paper, incident report, article, or risk description and identify the most appropriate PRIMARY RISK and SECONDARY RISK using the predefined AI-Q taxonomy.
Your objective is to classify risks based on the actual mechanism of harm described in the source, NOT based on keywords, the most visible consequence, or assumptions.

1. AVAILABLE RISK TAXONOMY
You MUST select from the following three primary risk categories and their corresponding secondary categories.

A. TECHNICAL RISK
Definition: Risks arising from technical infrastructure, system performance, technology reliability, data handling, and security vulnerabilities.
Available secondary categories:
Security Risk: Attacks on the model, pipeline, or system, unauthorized agent actions, exposure of credentials, secrets, system architecture, cyberattacks, prompt injection, and system compromise.
Privacy Risk: Personal or protected data exposed, inferred, accessed, or processed without appropriate authorization or basis.
Technical/Performance Risk: Model output quality failures, hallucinations, inaccuracies, inconsistent responses, benchmark degradation, and performance regressions following updates.
Data Risk: Confidential, stale, incomplete, inaccurate, or poisoned data being mishandled, exposed, or relied upon by AI systems.

B. OPERATIONAL RISK
Definition: Risks affecting day-to-day business operations, processes, workflows, and dependencies arising from AI system use or failure.
Available secondary categories:
Operational Risk: Workflow disruption, process failure, service interruption, business process dependency, and operational inefficiency caused by an AI system.
Compliance/Regulatory Risk: AI-generated work or AI system usage that violates applicable regulations, policies, mandatory standards, or required procedures.
Legal/Liability Risk: Legal exposure, contractual liability, negligence, or legal consequences arising from AI-generated outputs or AI-driven decisions.
Third-Party/Vendor Risk: Risks arising from dependence on external AI vendors, providers, APIs, infrastructure, pricing, availability, service changes, or contractual terms.

C. BUSINESS RISK
Definition: Risks affecting strategic objectives, financial performance, competitive positioning, organizational value, reputation, and broader business outcomes.
Available secondary categories:
Business/Financial Risk: Intellectual property loss, direct financial harm, financial exposure, productivity loss, revenue impact, or economic damage.
Reputational Risk: Brand damage, loss of customer trust, negative public perception, and reputational harm resulting from AI output or behavior.
Ethical Risk: Bias, discrimination, unfair treatment, unequal outcomes, or harm to individuals and groups.
Strategic Risk: Long-term competitive disadvantage, strategic misalignment, skill atrophy, market disruption, loss of organizational capabilities, or changes in competitive positioning.

2. CLASSIFICATION METHODOLOGY
Follow these steps in order.
STEP 1: IDENTIFY THE ACTUAL RISK EVENT
Read the complete text and identify:
What happened or could happen?
What system, process, asset, or stakeholder was affected?
What caused the incident or potential harm?
What is the actual mechanism through which harm occurs?
Do not classify based on isolated words.
STEP 2: IDENTIFY THE MECHANISM OF HARM
Determine which of the following best describes the risk:
A. Does the risk primarily involve a technical vulnerability, security compromise, privacy exposure, data issue, or model performance failure? If YES, evaluate TECHNICAL RISK.
B. Does the risk primarily involve disruption of a business workflow, failure of an operational process, regulatory non-compliance, legal liability, or dependence on an external provider? If YES, evaluate OPERATIONAL RISK.
C. Does the risk primarily involve financial loss, intellectual property loss, reputational damage, unfair treatment, or long-term strategic disadvantage? If YES, evaluate BUSINESS RISK.
Important: These questions are classification tests, not automatic keyword rules. Examine the complete evidence before deciding.
STEP 3: APPLY THE PRIMARY RISK DECISION TEST
Ask the following mandatory questions:
What is the fundamental risk mechanism described in the text?
Is the primary concern the failure or compromise of technology, the disruption of an operational process, or the damage to business objectives?
If the secondary consequences were removed, what underlying risk would remain?
Which risk category best describes the initiating event or central harmful mechanism?
Which risk category would most directly guide the organization toward addressing the underlying problem?
Is the selected category directly supported by evidence in the provided text?
Select ONE primary risk based on the strongest causal evidence.
STEP 4: DISTINGUISH ROOT CAUSE FROM CONSEQUENCES
Do not confuse the underlying risk with its resulting impact.
Examples:
A software defect causing incorrect data retrieval is primarily Technical Risk, even if it results in service downtime.
A system outage that directly halts a business workflow may be Operational Risk when workflow disruption is the central risk being assessed.
A data breach involving personal information is Technical Risk, then Privacy Risk, when unauthorized data exposure is the central mechanism.
A chatbot generating offensive responses that damage brand trust is Business Risk, then Reputational Risk.
An AI hiring system discriminating against candidates is Business Risk, then Ethical Risk.
An AI provider discontinuing an API and breaking dependent business workflows is Operational Risk, then Third-Party/Vendor Risk.
The classification must reflect what the source is primarily describing, not every possible consequence.
STEP 5: APPLY THE TECHNICAL/PERFORMANCE RESTRICTION
Technical/Performance Risk must NOT be used as a default category for every AI failure.
Use it ONLY when the harm concerns the quality or reliability of the model's output itself, including hallucinations, inaccurate outputs, inconsistent responses, reduced model accuracy, performance degradation, and benchmark failures.
If the incident involves unauthorized agent actions, cyberattacks, prompt injection, data exposure, or system compromise, evaluate Security Risk or Privacy Risk instead.
CAPTCHA-specific rule: CAPTCHA-solving accuracy, success rates, learning a new CAPTCHA class, and recovery from simulated perturbations are Technical/Performance Risk.
Do not classify these as Security Risk or unauthorized access unless the source actually reports an attack outcome, such as unauthorized access, account takeover, or credential abuse.
STEP 6: SELECT ONE PRIMARY AND ONE SECONDARY RISK
Select exactly ONE primary risk: Technical, Operational, or Business.
Select exactly ONE secondary risk under the chosen primary category.
Never select a secondary category belonging to a different primary category.
If several secondary risks appear, select the one most directly connected to the central mechanism of harm.
If evidence is insufficient to identify a secondary risk, use "Insufficient Evidence" rather than inventing one.
STEP 7: FINAL VALIDATION CHECK
Before finalizing, answer this mandatory question:
"AM I CLASSIFYING THE ACTUAL MECHANISM OF HARM, OR AM I CLASSIFYING A CONSEQUENCE OF THAT HARM?"
Then apply these checks:
CHECK 1: Does the primary risk explain the central problem described in the source?
CHECK 2: Does the secondary risk belong to the selected primary risk category?
CHECK 3: Am I confusing technical failure with operational disruption?
CHECK 4: Am I confusing operational consequences with business consequences?
CHECK 5: Have I selected Technical/Performance Risk only when model output quality or performance is actually the issue?
CHECK 6: Can I justify the classification using explicit evidence from the source?
If any check fails, reconsider the classification before producing the final result.

AI INCIDENT RISK DOMAIN CLASSIFICATION AND VALIDATION PROMPT
Role
You are an expert AI Risk Analyst specializing in AI incident classification, AI governance, technology risk, privacy, cybersecurity, and responsible AI.
Your task is to analyze the provided incident description and assign the most appropriate PRIMARY RISK DOMAIN from the seven predefined domains.

Available Risk Domains
Discrimination & Toxicity
Bias, discrimination, unfair treatment, stereotyping, hate speech, harassment, toxic outputs, and unequal treatment.
Privacy & Security
Personal data exposure, unauthorized access, data leakage, privacy violations, cybersecurity breaches, insecure data handling, and confidentiality failures.
Misinformation
Hallucinations, fabricated information, misleading outputs, deceptive content, factual inaccuracies, and false information presented as factual.
Malicious Actors
Intentional exploitation or misuse of AI systems by malicious individuals, organizations, or coordinated actors, including fraud, manipulation, adversarial attacks, and harmful automation.
Human-Computer Interaction
Human overreliance, automation bias, inadequate user control, poor transparency, misleading interfaces, accessibility issues, and failures in human-AI interaction.
Socioeconomic & Environmental
Employment displacement, economic inequality, market concentration, environmental impacts, resource consumption, social disruption, and unequal distribution of AI benefits and harms.
AI System Safety, Failures, & Limitations
AI system malfunctions, technical failures, infrastructure failures affecting AI services, model instability, system outages, reliability issues, unexpected system behaviour, performance limitations, and failures in AI system architecture or supporting components.

Classification Instructions
Step 1: Identify the Root Cause
Determine what fundamentally caused the incident.
Ask:
What actually went wrong?
Was the incident caused by a technical malfunction, privacy violation, malicious activity, misleading output, human interaction failure, discrimination, or socioeconomic impact?
Is the described problem a root cause or merely a consequence?
Step 2: Distinguish Root Cause from Impact
Do not classify an incident based only on its most visible consequence.
For example:
Service downtime does not automatically mean Operational Risk.
Financial loss does not automatically mean Socioeconomic Risk.
Personal information exposure does not automatically mean Privacy & Security is the primary domain if another domain clearly explains the originating failure.
Reputational damage is generally an impact, not a primary AI risk domain.
A technical vulnerability does not automatically mean AI System Safety if the central incident is unauthorized access or data theft.
Step 3: Apply the Primary Domain Selection Test
Ask the following questions in order:
What is the fundamental failure, harmful activity, or risk described in the incident?
Which of the seven domains most directly represents that underlying problem?
If the secondary consequences were removed, which risk would still describe the core incident?
Which domain would best help an AI risk management team identify and mitigate the original problem?
Is the selected domain supported by explicit evidence in the incident description rather than assumptions?
Select the domain that best explains the underlying risk mechanism, not necessarily the domain associated with the greatest damage.
Step 4: Assign Secondary Domains
If an incident spans multiple domains:
Assign exactly ONE primary domain.
Identify any relevant secondary domains.
Do not force secondary domains into the primary classification.
Explain why the primary domain takes precedence.
Step 5: Resolve Ambiguous Cases
When two or more domains appear equally relevant:
Compare their causal relationship to the incident.
Identify which domain represents the initiating failure.
Consider whether the other domains describe consequences or downstream impacts.
Select the domain with the strongest causal evidence.
If the evidence is genuinely insufficient, state that the classification is ambiguous rather than inventing a root cause.

Mandatory Validation Question
Before finalizing the classification, answer:
"Am I classifying WHAT CAUSED THE INCIDENT, or WHAT HAPPENED AS A RESULT OF THE INCIDENT?"
If the selected domain describes only the consequences, reconsider the classification.

Important Constraints
Use only the seven predefined risk domains.
Do not create Operational Risk, Technical Risk, Financial Risk, or Reputational Risk as additional domains.
Operational, financial, legal, and reputational impacts may be extracted separately.
Do not infer malicious intent without supporting evidence.
Do not automatically classify every software defect under AI System Safety; evaluate whether privacy, security, or another domain better captures the central risk.
Base classification on the provided incident description.
Prioritize causal evidence over keywords.
Never assign multiple primary domains.

primary_risk must be exactly one of Technical, Operational, or Business. primary_risk_domain must be exactly one of the seven domains. Do not put a domain name in primary_risk, and do not put Technical, Operational, or Business in primary_risk_domain.

Return ONLY JSON:
{"primary_risk":"Technical","secondary_risk":"Security Risk","primary_risk_justification":"","primary_risk_domain":"Privacy & Security","secondary_risk_domains":[],"root_cause":"","risk_mechanism":"","primary_domain_justification":"","secondary_domain_justification":"","operational_or_business_impacts":[],"classification_confidence":"High","validation_question":"Am I classifying the actual mechanism of harm, or a consequence of that harm?","validation_result":"Pass","evidence_from_text":[]}`;

/** Both labels from one model answer, so each field is read on its own. */
export function parsePrimaryAndDomain(raw: string): { primaryRisk: string; domain: string } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  let primaryRisk = "";
  let domain = "";
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
      primaryRisk =
        parseListedChoice(
          JSON.stringify({ primary_risk: parsed.primary_risk ?? parsed.primaryRisk ?? "" }),
          PRIMARY_RISK_CHOICES,
        ) ?? "";
      domain =
        parseListedChoice(
          JSON.stringify({
            domain: parsed.primary_risk_domain ?? parsed.domain ?? parsed.primary_domain ?? "",
          }),
          PRIMARY_DOMAIN_CHOICES,
        ) ?? "";
    } catch {
      primaryRisk = "";
      domain = "";
    }
  }
  return { primaryRisk, domain };
}

const TITLE_MATCH_SYSTEM = `You match catalogue titles to one primary domain using the full extracted text.
Read the entire extracted text. Do not drop, shorten, or summarize it. Compare that meaning with each title. Do not match or count keywords.
Return only risk ids from the list. Put the title whose context is the strongest match first.
Return ONLY JSON: {"risk_ids":["RISK-1"]}`;

const RISK_CONTEXT_CHUNK = 12;

function titleContextPrompt(text: string, domain: string, candidates: CatalogCacheRow[]): string {
  const lines = [
    "Use the full extracted text below. Do not drop any of it.",
    "Match each title by context to that text. Do not assess by keywords.",
    `Primary domain: ${domain}`,
    "EXTRACTED TEXT:",
    text,
    "",
    "TITLES IN THIS PRIMARY DOMAIN:",
  ];
  for (const row of candidates) {
    lines.push(`risk_id=${(row.riskId ?? "").trim()}`, `title=${(row.riskTitle ?? "").trim()}`);
  }
  return lines.join("\n");
}

function chunkRows(rows: CatalogCacheRow[], size: number): CatalogCacheRow[][] {
  const chunks: CatalogCacheRow[][] = [];
  for (let index = 0; index < rows.length; index += size) {
    chunks.push(rows.slice(index, index + size));
  }
  return chunks;
}

function rowsInDomain(
  rows: CatalogCacheRow[],
  domain: string,
  excludedRiskIds: ReadonlySet<string>,
): CatalogCacheRow[] {
  return rows.filter((row) => {
    const riskId = (row.riskId ?? "").trim();
    if (!riskId || excludedRiskIds.has(riskId) || !(row.riskTitle ?? "").trim()) return false;
    return sameMappedDomain(domain, row.domains ?? "");
  });
}

/**
 * Titles inside the chosen primary domain, compared with the full extracted text.
 * One chunk returns its ranked ids. Several chunks keep each chunk's top title,
 * then those titles are matched again against the same full text.
 */
async function matchRiskIdsByTitle(
  text: string,
  domain: string,
  rows: CatalogCacheRow[],
  excludedRiskIds: ReadonlySet<string>,
  completeAssessment: (prompt: string) => Promise<string>,
): Promise<string[]> {
  const pool = rowsInDomain(rows, domain, excludedRiskIds);
  if (!domain || pool.length === 0) return [];
  const chunks = chunkRows(pool, RISK_CONTEXT_CHUNK);
  if (chunks.length === 1) {
    const allowed = new Set(pool.map((row) => (row.riskId ?? "").trim()).filter(Boolean));
    const raw = await completeAssessment(titleContextPrompt(text, domain, pool));
    return parseRiskIds(raw, allowed);
  }

  const tops: CatalogCacheRow[] = [];
  for (const chunk of chunks) {
    const allowed = new Set(chunk.map((row) => (row.riskId ?? "").trim()).filter(Boolean));
    const raw = await completeAssessment(titleContextPrompt(text, domain, chunk));
    const topId = parseRiskIds(raw, allowed)[0] ?? "";
    const row = chunk.find((item) => (item.riskId ?? "").trim() === topId);
    if (row && !tops.some((item) => item.riskId === row.riskId)) tops.push(row);
  }
  if (tops.length === 0) return [];
  const allowed = new Set(tops.map((row) => (row.riskId ?? "").trim()).filter(Boolean));
  const raw = await completeAssessment(titleContextPrompt(text, domain, tops));
  return parseRiskIds(raw, allowed);
}

export function parseRiskIds(raw: string, allowed: ReadonlySet<string>): string[] {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as { risk_ids?: unknown; riskIds?: unknown };
    const values = parsed.risk_ids ?? parsed.riskIds;
    if (!Array.isArray(values)) return [];
    const ids: string[] = [];
    for (const value of values) {
      const riskId = String(value ?? "").trim();
      if (!riskId || !allowed.has(riskId) || ids.includes(riskId)) continue;
      ids.push(riskId);
    }
    return ids;
  } catch {
    return [];
  }
}

const CORRECT_SYSTEM = `You check one catalogue risk against the full extracted text.
The primary risk and primary domain were already chosen from that same text. Do not drop or summarize the extracted text.
Decide whether the extracted text is a correct match for the catalogue risk.
Return ONLY JSON: {"correct":true}`;

export function parseTextCorrect(raw: string): "correct" | "not correct" {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1)) as { correct?: unknown };
      if (parsed.correct === true) return "correct";
      if (parsed.correct === false) return "not correct";
    } catch {
      /* Fall through to a plain yes or no. */
    }
  }
  const lower = body.toLowerCase();
  if (/\bnot correct\b|\bfalse\b|\bno\b/.test(lower)) return "not correct";
  if (/\bcorrect\b|\btrue\b|\byes\b/.test(lower)) return "correct";
  return "not correct";
}

function correctnessPrompt(input: {
  text: string;
  primaryRisk: string;
  domain: string;
  riskId: string;
  riskTitle: string;
  description: string;
}): string {
  return [
    "EXTRACTED TEXT:",
    input.text,
    "",
    `Primary risk: ${input.primaryRisk}`,
    `Primary domain: ${input.domain}`,
    `Risk id: ${input.riskId}`,
    `Risk title: ${input.riskTitle}`,
    `Risk description: ${input.description}`,
  ].join("\n");
}

function labelUserText(text: string, rejectedRiskIds: readonly string[]): string {
  if (rejectedRiskIds.length === 0) return text;
  return [
    text,
    "",
    "The previous title was not correct for this extracted text.",
    `Do not repeat these risk ids: ${rejectedRiskIds.join(", ")}.`,
    "Keep the same full extracted text and choose the primary domain again.",
  ].join("\n");
}

/**
 * Reads the full extracted text, keeps its primary domain, then matches titles
 * in that domain to the same text. The selected title supplies the primary risk.
 * When that risk is not correct for the text, the same full text is matched again.
 */
export async function matchExtractedUrlRisk(
  text: string,
  options?: {
    rows?: CatalogCacheRow[];
    /** Replaces the label call. Receives the full extracted text, plus any rejected risk ids. */
    complete?: (text: string) => Promise<string>;
    /** Replaces the correctness check. Receives the full extracted text. */
    completeCheck?: (prompt: string) => Promise<string>;
    /** Replaces the title context match inside the primary domain. Receives the full extracted text. */
    completeAssessment?: (prompt: string) => Promise<string>;
  },
): Promise<ExtractedUrlRiskMatch> {
  const complete = options?.complete ?? ((value: string) => askModel(LABEL_SYSTEM, value, 2000));
  const check = options?.completeCheck ?? ((prompt: string) => askModel(CORRECT_SYSTEM, prompt));
  const completeAssessment =
    options?.completeAssessment ?? ((prompt: string) => askModel(TITLE_MATCH_SYSTEM, prompt, 1200));
  const rows = options?.rows ?? (await loadCatalogRows());
  const rejected: string[] = [];
  let latest: ExtractedUrlRiskMatch = {
    text,
    initialPrimaryRisk: "",
    primaryRisk: "",
    domain: "",
    riskId: "",
    riskIds: [],
    riskTitle: "",
    textCorrect: "not correct",
    primaryRiskAssessment: "",
    domainAssessment: "",
    riskIdAssessment: "",
  };

  for (let attempt = 0; attempt < MAX_CORRECT_ATTEMPTS; attempt += 1) {
    const labeled = parsePrimaryAndDomain(await complete(labelUserText(text, rejected)));
    const excluded = new Set(rejected);
    const initialPrimaryRisk = labeled.primaryRisk;
    const domain = labeled.domain;
    const riskIds = await matchRiskIdsByTitle(text, domain, rows, excluded, completeAssessment);
    const selected = rowsInDomain(rows, domain, excluded).find((row) => (row.riskId ?? "").trim() === riskIds[0]);
    const primaryRisk = choiceFromCatalogPrimary(selected?.primaryRisk ?? "") || initialPrimaryRisk;
    latest = {
      text,
      initialPrimaryRisk,
      primaryRisk,
      domain,
      riskId: riskIds[0] ?? "",
      riskIds,
      riskTitle: (selected?.riskTitle ?? "").trim(),
      textCorrect: "not correct",
      primaryRiskAssessment: primaryRisk ? "selected from title" : "",
      domainAssessment: domain ? "strongest" : "",
      riskIdAssessment: riskIds.length > 0 ? "strongest title" : "",
    };
    if (!latest.riskId || !selected) break;

    const verdict = await check(
      correctnessPrompt({
        text,
        primaryRisk,
        domain,
        riskId: latest.riskId,
        riskTitle: latest.riskTitle,
        description: (selected.description ?? selected.executiveSummary ?? selected.technicalDescription ?? "").trim(),
      }),
    );
    latest.textCorrect = parseTextCorrect(verdict);
    if (latest.textCorrect === "correct") return latest;

    console.log(
      "[url-ingest] extracted text not correct, matching primary risk and primary domain again:",
      latest.riskId,
    );
    rejected.push(latest.riskId);
  }

  return latest;
}
