/** Risk ids already chosen while reading the extracted URL text. */
export type UrlIngestCatalogue = {
  riskIds: string[];
  primaryRisk: string;
  domain: string;
  riskTitle: string;
};

const pending = new Map<number, UrlIngestCatalogue>();

export function rememberUrlIngestCatalogue(
  articleId: number,
  value: UrlIngestCatalogue,
): void {
  const riskIds = [...new Set(value.riskIds.map((id) => id.trim()).filter(Boolean))];
  if (riskIds.length === 0) return;
  pending.set(articleId, { ...value, riskIds });
}

/** Kept until the risk row is saved, including a retry in this process. */
export function readUrlIngestCatalogue(articleId: number): UrlIngestCatalogue | null {
  return pending.get(articleId) ?? null;
}
