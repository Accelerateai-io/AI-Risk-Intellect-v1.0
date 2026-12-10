/**
 * Which models accept sampling settings (temperature, top_p, top_k).
 * Bedrock rejects them for the Claude 5 family ("temperature is deprecated for this model").
 * Every Bedrock call builds its settings through these helpers, so the rule lives in one place.
 * BEDROCK_NO_SAMPLING_MODELS (a regular expression) adds more model families without a code change.
 */
const DEFAULT_PATTERN = "claude-(?:sonnet|opus|haiku)-5|claude-fable";
const SAMPLING_KEYS = ["temperature", "top_p", "top_k", "topP", "topK"];

function pattern(): RegExp {
  const extra = process.env.BEDROCK_NO_SAMPLING_MODELS?.trim();
  return new RegExp(extra ? `${DEFAULT_PATTERN}|${extra}` : DEFAULT_PATTERN, "i");
}

export function acceptsSampling(modelId: string | undefined | null): boolean {
  return !pattern().test(modelId ?? "");
}

/** Converse API inferenceConfig; temperature is left out for models that reject it. */
export function inferenceConfigFor(
  modelId: string | undefined | null,
  maxTokens: number,
  temperature?: number,
): { maxTokens: number; temperature?: number } {
  return temperature !== undefined && acceptsSampling(modelId) ? { maxTokens, temperature } : { maxTokens };
}

/** Invoke API body without sampling settings for models that reject them. */
export function withoutUnsupportedSampling<T extends Record<string, unknown>>(
  modelId: string | undefined | null,
  body: T,
): T {
  if (acceptsSampling(modelId)) return body;
  const copy: Record<string, unknown> = { ...body };
  for (const k of SAMPLING_KEYS) delete copy[k];
  return copy as T;
}
