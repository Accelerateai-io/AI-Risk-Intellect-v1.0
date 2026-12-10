/**
 * Backup fetch through a public reader service (Jina Reader), used only when our own
 * fetch is blocked (bot protection, 403/406/429) or returns too little text.
 * Only the public article URL is sent. On by default when AIRI_PICKER=v9; set
 * FETCH_READER_FALLBACK=0 to turn it off.
 */
const READER_BASE = process.env.FETCH_READER_URL?.trim() || "https://r.jina.ai/";
const MIN_READER_CHARS = 500;
const BLOCK_RE =
  /just a moment|attention required|verify you are human|access denied|enable javascript and cookies|are you a robot|captcha|request blocked|403 forbidden/i;

export function readerFallbackEnabled(): boolean {
  if (process.env.FETCH_READER_FALLBACK?.trim() === "0") return false;
  return process.env.AIRI_PICKER?.trim() === "v9" || process.env.FETCH_READER_FALLBACK?.trim() === "1";
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Reader markdown -> simple article HTML, so the normal extraction path can run unchanged. */
export function readerMarkdownToHtml(title: string, markdown: string): string {
  const cleaned = markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*https?:\/\/\S+\s*$/gm, "");
  const blocks = cleaned
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map((b) => {
      const h = /^#{1,6}\s+(.*)$/.exec(b);
      if (h && !b.includes("\n")) return `<h2>${escapeHtml(h[1])}</h2>`;
      return `<p>${escapeHtml(b.replace(/^[*-]\s+/gm, "").replace(/\s*\n\s*/g, " "))}</p>`;
    });
  const t = escapeHtml(title);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title></head><body><article><h1>${t}</h1>${blocks.join("\n")}</article></body></html>`;
}

export async function fetchViaReader(
  url: string,
  jobSignal?: AbortSignal,
): Promise<{ kind: "html"; html: string; title: string } | null> {
  try {
    const timeout = AbortSignal.timeout(45_000);
    const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
    const signal = jobSignal && anyFn ? anyFn([jobSignal, timeout]) : timeout;
    const res = await fetch(`${READER_BASE}${url}`, {
      headers: { Accept: "text/plain", "X-Return-Format": "markdown" },
      signal,
    });
    if (!res.ok) {
      console.log(`[fetch] reader fallback HTTP ${res.status} url=${url}`);
      return null;
    }
    const body = await res.text();
    const title = (/^Title:\s*(.*)$/m.exec(body)?.[1] ?? "").trim();
    const marker = body.indexOf("Markdown Content:");
    const content = (marker >= 0 ? body.slice(marker + "Markdown Content:".length) : body).trim();
    // A block page is short; only short replies are checked for block wording, so a real article about CAPTCHAs is kept.
    if (content.length < MIN_READER_CHARS || (content.length < 3000 && BLOCK_RE.test(`${title}\n${content}`))) {
      console.log(`[fetch] reader fallback gave no usable article url=${url} chars=${content.length}`);
      return null;
    }
    console.log(`[fetch] reader fallback used url=${url} chars=${content.length}`);
    return { kind: "html", html: readerMarkdownToHtml(title, content), title };
  } catch (err) {
    console.log(`[fetch] reader fallback failed url=${url}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
