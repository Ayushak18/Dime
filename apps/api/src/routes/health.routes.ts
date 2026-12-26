import { Router, type Response } from "express";
import { readiness, services } from "../services/health.ts";
const router = Router();

router.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ status: "ok" });
});

function report(res: Response, checks: Record<string, string>) {
  const ok = Object.values(checks).every(state => state === "up");
  res.set("Cache-Control", "no-store").status(ok ? 200 : 503)
    .json({ status: ok ? "ok" : "degraded", checks });
}

router.get("/health/ready", async (_req, res) => report(res, await readiness()));
router.get("/health/services", async (_req, res) => report(res, await services()));

export default router;
