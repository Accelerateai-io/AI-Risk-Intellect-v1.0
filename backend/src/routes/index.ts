import { Router } from "express";
import { requireAuthOrApiKey } from "../middleware/requireAuthOrApiKey.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { markJobDoNotExecuteHandler } from "../controllers/jobs/jobs.controller.js";
import { authRouter } from "./auth.routes.js";
import { usersRouter } from "./users.routes.js";
import { adminRouter } from "./admin.routes.js";
import { articlesRouter } from "./articles.routes.js";
import { jobsRouter } from "./jobs.routes.js";
import { risksRouter } from "./risks.routes.js";
import { dashboardRouter } from "./dashboard.routes.js";
import { observabilityRouter } from "./observability.routes.js";
import { notificationsRouter } from "../notifications/notifications.routes.js";
import { internalRouter } from "./internal.routes.js";
import { apiKeysRouter } from "./apiKeys.routes.js";
import { webhooksRouter } from "./webhooks.routes.js";
import { evidenceRouter } from "./evidence.routes.js";
import { aiqEvidenceRouter } from "./aiqEvidence.routes.js";

export const apiRouter: Router = Router();

apiRouter.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

apiRouter.use("/internal", internalRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/users", usersRouter);
apiRouter.use("/admin", adminRouter);
apiRouter.use("/articles", articlesRouter);
apiRouter.post(
  "/jobs/:id/do-not-execute",
  requireAuthOrApiKey,
  asyncHandler(markJobDoNotExecuteHandler),
);
apiRouter.use("/jobs", jobsRouter);
apiRouter.use("/risks", risksRouter);
apiRouter.use("/dashboard", dashboardRouter);
apiRouter.use("/observability", observabilityRouter);
apiRouter.use("/notifications", notificationsRouter);
apiRouter.use("/keys", apiKeysRouter);
apiRouter.use("/webhooks", webhooksRouter);
apiRouter.use("/evidence", evidenceRouter);
apiRouter.use("/aiq-evidence", aiqEvidenceRouter);
