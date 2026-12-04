export type NumberedProse = {
  intro: string;
  points: string[];
};

const MARKER = /(?:^|\s)(?:\((\d{1,2})\)|(\d{1,2})[.)])\s+/g;

/** Split "(1) … (2) …" clauses into an intro plus bullet points. */
export function splitNumberedPoints(text: string): NumberedProse | null {
  const source = text.trim();
  if (!source) return null;

  const matches = [...source.matchAll(MARKER)];
  if (matches.length < 2) return null;

  const numbers = matches.map((match) => Number(match[1] ?? match[2]));
  const sequential = numbers.every((value, index) => index === 0 || value === numbers[index - 1] + 1);
  if (!sequential || numbers[0] < 1) return null;

  const intro = source.slice(0, matches[0].index ?? 0).trim();
  const points = matches.map((match, index) => {
    const start = (match.index ?? 0) + match[0].length;
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? source.length) : source.length;
    return source.slice(start, end).trim().replace(/[;\s]+$/, "");
  });

  if (points.some((point) => point.length === 0)) return null;
  return { intro, points };
}
