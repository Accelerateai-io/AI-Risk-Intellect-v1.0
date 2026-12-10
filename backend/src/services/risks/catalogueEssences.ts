import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";
import { JUDGE_MODEL_ID } from "./riskMatchJudge.service.js";
import type { CatalogMatchInput } from "./riskCatalogMatch.service.js";
import { withoutUnsupportedSampling } from "../../utils/modelSampling.js";

const essenceSchema = z.object({
  essences: z.array(z.string().min(1)).min(1),
});

function cleanEssence(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 400);
}

/**
 * Keep three different readings of the extracted risk.
 * The model's essences come first. The extracted description fills any gap.
 */
export function ensureThreeEssences(
  proposed: string[],
  extracted: { title: string; description: string; riskType?: string },
): string[] {
  const chosen: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const essence = cleanEssence(value);
    if (!essence || chosen.length >= 3) return;
    const key = essence.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    chosen.push(essence);
  };

  for (const essence of proposed) push(essence);
  push(extracted.description);
  push(`${extracted.title}. ${extracted.riskType ?? ""}`.trim());
  push(extracted.title);
  return chosen.slice(0, 3);
}

export function parseEssenceProposal(raw: string): string[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  const result = essenceSchema.safeParse(parsed);
  if (!result.success) return [];
  return result.data.essences;
}

const SYSTEM_PROMPT = `You read one extracted AI risk and write exactly three essences.
An essence is one sentence: what this incident is about, from a different angle.
The three essences must describe different aspects. Do not repeat the same sentence.
Return ONLY JSON: {"essences":["...","...","..."]}`;

let client: BedrockRuntimeClient | null = null;

function getClient(): BedrockRuntimeClient {
  if (!client) {
    client = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
    });
  }
  return client;
}

/** Turn the extracted understanding into three essences, one for each agent. */
export async function proposeCatalogueEssences(
  query: CatalogMatchInput,
): Promise<string[]> {
  const response = await getClient().send(
    new InvokeModelCommand({
      modelId: JUDGE_MODEL_ID,
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify(withoutUnsupportedSampling(JUDGE_MODEL_ID, {
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: 500,
        temperature: 0,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              "EXTRACTED RISK",
              `Title: ${query.title}`,
              `Description: ${query.description}`,
              `Detected type: ${query.riskType ?? "unknown"}`,
              `Current type: ${query.primaryRisk ?? "unknown"} / ${query.secondaryRisk ?? "unknown"}`,
            ].join("\n"),
          },
        ],
      })),
    }),
  );
  const decoded = JSON.parse(new TextDecoder().decode(response.body)) as {
    content?: Array<{ text?: string }>;
  };
  const text = (decoded.content ?? []).map((block) => block.text ?? "").join("");
  return ensureThreeEssences(parseEssenceProposal(text), query);
}
