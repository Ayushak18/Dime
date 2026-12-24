import { Router } from "express";
import { getAllStocks, getPriceHistory } from "../services/stock.service.ts";

const router = Router();

router.get("/stocks", async (_req, res) => {
  const stocks = await getAllStocks();
  res.json({ status: "ok", data: stocks });
});

router.get("/stocks/history", async (req, res) => {
  const minutes = req.query.minutes ?? "60";
  if (typeof minutes !== "string" || !["5", "15", "60"].includes(minutes)) {
    return res.status(400).json({ status: "error", message: "Choose 5, 15 or 60 minutes" });
  }
  res.json({ status: "ok", data: await getPriceHistory(Number(minutes)) });
});

export default router;
