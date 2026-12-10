import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { assertAdminUser } from "../utils/isAdminUser.js";
import { HttpError } from "../utils/httpError.js";
import { runEvidenceExport } from "../services/evidence/evidenceExport.service.js";

/**
 * Read-only "AI-Q Evidence" view for signed-in AIRI users (staging): what AIRI would send and why,
 * and what the AI-Q side of the bridge holds. The bridge listens only inside the server; this
 * forwards a fixed set of GET calls with the bridge's token (EVIDENCE_BRIDGE_TOKEN), never the
 * user's input as a path. "Send now" (admins) runs AIRI's export and the bridge sync back to back.
 */
export const aiqEvidenceRouter: Router = Router();

const BRIDGE = () => (process.env.EVIDENCE_BRIDGE_URL?.trim() || "http://127.0.0.1:5080/api/v1/evidence").replace(/\/+$/, "");
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function bridge(path: string, method: "GET" | "POST" = "GET"): Promise<{ status: number; body: unknown }> {
  const token = process.env.EVIDENCE_BRIDGE_TOKEN?.trim();
  if (!token) return { status: 503, body: { error: "The AI-Q bridge is not connected on this server (EVIDENCE_BRIDGE_TOKEN not set)." } };
  try {
    const res = await fetch(`${BRIDGE()}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } catch {
    return { status: 503, body: { error: "The AI-Q bridge is not reachable." } };
  }
}

const forward = (path: (req: Request) => string) =>
  asyncHandler(async (req: Request, res: Response) => {
    const out = await bridge(path(req));
    res.status(out.status).json(out.body);
  });

const qs = (req: Request, keys: string[]) => {
  const p = new URLSearchParams();
  for (const k of keys) {
    const v = req.query[k];
    if (typeof v === "string" && v.trim()) p.set(k, v.trim().slice(0, 500));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
};

aiqEvidenceRouter.get("/health", requireAuth, forward(() => "/health"));
aiqEvidenceRouter.get("/crosscheck", requireAuth, forward(() => "/crosscheck"));
aiqEvidenceRouter.get("/quarantine", requireAuth, forward((req) => `/quarantine${req.query.all === "1" ? "?all=1" : ""}`));
aiqEvidenceRouter.get("/records", requireAuth, forward((req) => `/${qs(req, ["q", "risk_ids", "sectors", "published_after", "cursor", "limit"])}`));
aiqEvidenceRouter.get(
  "/records/:id/history",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!RECORD_ID.test(id)) throw HttpError.badRequest("record id must be a uuid");
    const out = await bridge(`/${id}/history`);
    res.status(out.status).json(out.body);
  }),
);

/** What AIRI would send right now and why (a dry run: nothing is written). */
aiqEvidenceRouter.get(
  "/plan",
  requireAuth,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await runEvidenceExport(new Date(), { dryRun: true }));
  }),
);

/** Admins: run AIRI's export now, then the bridge's sync, instead of waiting up to 15 + 15 minutes. */
aiqEvidenceRouter.post(
  "/send-now",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    assertAdminUser(req.user, "Only Admin users can send to AI-Q now.");
    const exported = await runEvidenceExport();
    const synced = await bridge("/sync/run", "POST");
    res.json({ exported, synced: synced.body });
  }),
);
