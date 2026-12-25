import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth.ts";
import { getPortfolio } from "../services/portfolio.service.ts";

const router = Router();

router.get("/", requireAuth, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const data = await getPortfolio(req.userId!);
  if (!data) return res.status(404).json({ status: "error", message: "Wallet not found" });
  return res.json({ status: "ok", data });
});

export default router;
